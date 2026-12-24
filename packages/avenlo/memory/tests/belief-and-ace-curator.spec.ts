import { describe, expect, it } from 'vitest'
import {
  computeBeliefConfidence,
  computeBeliefRecallMultiplier,
  createInitialBeliefState,
  updateBeliefState,
} from '../src/belief-engine.ts'
import {
  curateAceDeltaMerge,
  distillContrastiveStrategy,
  extractHighSignalAnchors,
} from '../src/ace-curator.ts'
import { parseBeliefState } from '../src/durable.ts'
import { buildAutonomousRecoveryProposal } from '../src/experience.ts'
import { SessionId } from '@deepseek-ai/dsh-session'

describe('Hindsight 4th-network 0-LLM Bayesian evolving belief engine', () => {
  it('starts neutral/calibrated, rises on verified support, and refines via counterexample condition_split', () => {
    const neutral = computeBeliefConfidence(0, 0)
    expect(neutral).toBe(0.5)

    const tentative = createInitialBeliefState({ trustTier: 'T2_CONSOLIDATED', kind: 'pitfall' })
    expect(tentative.confidence).toBe(0.6)
    expect(computeBeliefRecallMultiplier(undefined)).toBe(1)

    const reinforced = updateBeliefState(
      updateBeliefState(tentative, 'support', { weight: 1.5 }),
      'support',
      { weight: 1.5 },
    )
    expect(reinforced.confidence).toBeGreaterThan(0.74)
    expect(computeBeliefRecallMultiplier(reinforced)).toBeGreaterThan(1.1)

    const conditioned = updateBeliefState(reinforced, 'condition_split', {
      condition: 'applies only to TypeScript monorepos, not Rust crates',
    })
    expect(conditioned.conditions).toEqual(['applies only to TypeScript monorepos, not Rust crates'])

    // Repeated refutations drop confidence below reverify threshold and reduce recall weight.
    let refuted = tentative
    for (let i = 0; i < 6; i += 1) {
      refuted = updateBeliefState(refuted, 'refute', { weight: 1.5 })
    }
    expect(refuted.confidence).toBeLessThan(0.28)
    expect(refuted.refutingEvidence).toBeGreaterThanOrEqual(3)
    expect(computeBeliefRecallMultiplier(refuted)).toBeLessThan(0.8)

    // Strict schema round-trip validation via parseBeliefState.
    expect(parseBeliefState(conditioned)).toEqual(conditioned)
    expect(() => parseBeliefState({ confidence: 1.5, supportingEvidence: 1, refutingEvidence: 0 })).toThrow()
  })

  it('rejects secrets inside counterexample belief conditions', () => {
    const next = updateBeliefState(undefined, 'condition_split', {
      condition: 'only when token is sk-1234567890abcdef1234567890abcdef',
    })
    expect(next.conditions).toBeUndefined()
  })
})

describe('ACE anti-collapse delta curator and MaTTS contrastive strategy distillation', () => {
  it('prevents Brevity Bias and Context Collapse by preserving dropped file paths, error codes, flags, and exceptions', () => {
    const records = [
      {
        text: '认证刷新在 packages/auth/session.ts 处理，超时阈值 <= 500ms，严禁跳过 --strict-verify 校验。',
      },
      {
        text: '遇到 ERR_SESSION_EXPIRED 报错时必须先刷新签名，除非处于离线只读测试模式。',
      },
    ]
    const anchors = extractHighSignalAnchors(`${records[0]!.text} ${records[1]!.text}`)
    expect(anchors).toContain('packages/auth/session.ts')
    expect(anchors).toContain('ERR_SESSION_EXPIRED')
    expect(anchors).toContain('--strict-verify')

    // Simulate a lossy/over-brief merge suggestion that dropped critical technical anchors & exception clause.
    const lossySummary = '认证刷新需要注意超时和会话过期问题。'
    const curated = curateAceDeltaMerge(records, lossySummary)
    expect(curated.collapsePrevented).toBe(true)
    expect(curated.mergedText).toContain('packages/auth/session.ts')
    expect(curated.mergedText).toContain('ERR_SESSION_EXPIRED')
    expect(curated.mergedText).toContain('--strict-verify')
    expect(curated.mergedText).toContain('除非处于离线只读测试模式')
    expect(curated.deltaOps.some(op => op.kind === 'add_clause')).toBe(true)
    expect(curated.deltaOps.some(op => op.kind === 'split_condition')).toBe(true)

    // Secret-bearing clauses are never appended into curated merges.
    const secretCurated = curateAceDeltaMerge(
      [{ text: '服务入口在 packages/app/main.ts，私钥 sk-1234567890abcdef1234567890abcdef 严禁提交。' }],
      '服务入口需要检查。',
    )
    expect(secretCurated.mergedText).toContain('packages/app/main.ts')
    expect(secretCurated.mergedText).not.toContain('sk-1234567890abcdef')
  })

  it('distills failed-vs-succeeded traces into MaTTS contrastive strategy and attaches beliefState on autonomous recovery', () => {
    const strategy = distillContrastiveStrategy({
      failedTools: ['edit'],
      succeededTool: 'read',
      failedReason: 'FS_EDIT_NOT_FOUND due to CRLF indentation mismatch',
      winningApproach: 'read exact target line range before patching',
      scopeHint: 'Windows CRLF TypeScript files',
      verificationPassed: true,
    })
    expect(strategy).toBeDefined()
    expect(strategy?.whyFailed).toContain('FS_EDIT_NOT_FOUND')
    expect(strategy?.whatWorked).toContain('read')
    expect(strategy?.proceduralSkill.outcome).toBe('failure_recovery')
    expect(strategy?.beliefState.confidence).toBeGreaterThan(0.6)
    expect(strategy?.beliefState.conditions).toEqual(['Windows CRLF TypeScript files'])

    const planned = buildAutonomousRecoveryProposal({
      candidate: {
        id: '1:2:3',
        callId: 'c2',
        toolName: 'grep',
        text: 'recovered',
        seqs: [1, 2, 3],
        recoveredFromTools: ['bash'],
        stepSequence: ['bash', 'grep'],
      },
      view: { sessionId: SessionId('sess-matts') },
      existingDrafts: [],
      existingActiveRecords: [],
    })
    expect(planned?.proposal.beliefState?.confidence).toBe(0.6)
    expect(planned?.proposal.beliefState?.supportingEvidence).toBe(1)
  })

  it('truncates UTF-8 merged text in O(n) without splitting UTF-16 surrogate pairs', () => {
    const boundaryEmoji = `${'a'.repeat(4094)}😀${'b'.repeat(20)}`
    const clipped = curateAceDeltaMerge([], boundaryEmoji, 4096)
    expect(Buffer.byteLength(clipped.mergedText, 'utf8')).toBeLessThanOrEqual(4096)
    expect(clipped.mergedText.length).toBe(4094)

    const exactEmoji = `${'a'.repeat(4092)}😀`
    expect(curateAceDeltaMerge([], exactEmoji, 4096).mergedText).toBe(exactEmoji)
    expect(Buffer.byteLength(curateAceDeltaMerge([], '中😀'.repeat(10000), 4096).mergedText, 'utf8')).toBeLessThanOrEqual(4096)
  })
})
