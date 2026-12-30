import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session/types'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { experienceCandidates } from '../src/experience.ts'
import {
  applyRetrievalFeedback,
  computeAdoptedMemoryIds,
  computeBayesianReliabilityMultiplier,
  DEFAULT_MEMO_HARNESS_KNOBS,
  defaultMemoHarnessState,
  resolveHarnessKnobsForDomain,
} from '../src/retrieval-harness.ts'
import { MemoryStore } from '../src/store.ts'

describe('Avenlo Offline Harness Evaluation & Ablation Benchmark (Mini Meta-Harness)', () => {
  it('Benchmark 1: extracts error-to-recovery procedural chains without leaking private tool payloads', () => {
    const time = 1_766_000_000_000
    const failId = ToolCallId('tc-fail-1')
    const okId = ToolCallId('tc-ok-2')
    const events: SessionEvent[] = [
      { seq: SessionSeq(0), time, type: 'turn/start', data: { turn: 1 } },
      {
        seq: SessionSeq(1),
        time,
        type: 'user/message',
        surfaceOp: 'append',
        data: createUserMessage({
          source: { kind: 'user', rpcId: 'u-1' },
          content: [{ type: 'text', text: '修复构建报错' }],
        }),
      },
      { seq: SessionSeq(2), time, type: 'tool/call', data: { turn: 1, step: 1, callId: failId, name: 'edit_file', arguments: '{"secret":"DO_NOT_LEAK"}' } },
      {
        seq: SessionSeq(3),
        time,
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          message: createToolResultMessage({ callId: failId, content: [{ type: 'text', text: 'SECRET_ERR_BODY' }], isError: true }),
        },
      },
      { seq: SessionSeq(4), time, type: 'tool/call', data: { turn: 1, step: 2, callId: okId, name: 'read_and_patch', arguments: '{"secret":"DO_NOT_LEAK_2"}' } },
      {
        seq: SessionSeq(5),
        time,
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 2,
          message: createToolResultMessage({ callId: okId, content: [{ type: 'text', text: 'patched ok' }], isError: false }),
        },
      },
      { seq: SessionSeq(6), time, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]

    const candidates = experienceCandidates(events, 0, 10)
    expect(candidates).toHaveLength(1)
    expect(candidates[0]?.recoveredFromTools).toEqual(['edit_file'])
    expect(candidates[0]?.stepSequence).toEqual(['edit_file', 'read_and_patch'])
    expect(candidates[0]?.text).toContain('此前 edit_file 报错后调整策略恢复')
    expect(JSON.stringify(candidates)).not.toContain('DO_NOT_LEAK')
    expect(JSON.stringify(candidates)).not.toContain('SECRET_ERR_BODY')
  })

  it('Benchmark 2: attributes genuine adoption vs ignored distractors, calibrates domains independently, and flags flaky procedures in Auto-Dream', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-harness-eval-'))
    try {
      const store = await MemoryStore.open(dir)
      const ws = WorkspaceId('ws-bench')
      const sess = SessionId('sess-bench')
      const view = { sessionId: sess, workspaceId: ws }

      const proven = await store.remember({
        text: 'Windows PowerShell 5.1 脚本禁止使用 && 连接命令，统一用分号分隔并检查 $LASTEXITCODE',
        category: 'shared_experience',
        domain: 'project',
        kind: 'pitfall',
        topic: 'powershell',
        tags: ['powershell', 'LASTEXITCODE'],
        scope: { kind: 'workspace', workspaceId: ws },
        source: { kind: 'owner-ui', operationId: 'eval-1', nature: 'reported', detail: 'owner' },
      }, view)
      const flaky = await store.remember({
        text: '每次修改样式后都直接重装 node_modules 依赖',
        category: 'shared_experience',
        domain: 'project',
        kind: 'experience',
        topic: 'deps',
        tags: ['node_modules'],
        scope: { kind: 'workspace', workspaceId: ws },
        source: { kind: 'owner-ui', operationId: 'eval-2', nature: 'reported', detail: 'owner' },
      }, view)
      const distractor = await store.remember({
        text: '周末早上喜欢手冲浅烘耶加雪菲咖啡',
        category: 'user_fact',
        domain: 'daily',
        kind: 'profile',
        topic: '咖啡',
        tags: ['耶加雪菲'],
        scope: { kind: 'global' },
        source: { kind: 'owner-ui', operationId: 'eval-3', nature: 'reported', detail: 'owner' },
      }, view)

      if (proven.record === undefined || flaky.record === undefined || distractor.record === undefined) {
        throw new Error('expected saved benchmark records')
      }
      const provenRec = proven.record
      const flakyRec = flaky.record
      const distractorRec = distractor.record

      // 1. True adoption attribution separates used pitfall from ignored coffee distractor
      const attribution = computeAdoptedMemoryIds(
        '好的，我在 Windows PowerShell 5.1 命令里已改用分号分隔，并在每步后检查 $LASTEXITCODE。',
        ['{"command":"tsc -b; if ($LASTEXITCODE -ne 0) { exit 1 }"}'],
        [provenRec, distractorRec],
      )
      expect(attribution.adoptedIds).toEqual([provenRec.id])
      expect(attribution.unadoptedIds).toEqual([distractorRec.id])

      // 2. Per-domain isolated feedback stats: noisy daily feedback does not pollute project stats, while knobs stay stable!
      let harnessState = defaultMemoHarnessState('2026-12-09T00:00:00.000Z')
      for (let i = 0; i < 4; i += 1) {
        harnessState = applyRetrievalFeedback(harnessState, { kind: 'noise_dismissed', domain: 'daily' })
      }
      for (let i = 0; i < 4; i += 1) {
        harnessState = applyRetrievalFeedback(harnessState, { kind: 'miss_followup_search', domain: 'project' })
      }
      const dailyKnobs = resolveHarnessKnobsForDomain(harnessState, 'daily')
      const projectKnobs = resolveHarnessKnobsForDomain(harnessState, 'project')
      expect(dailyKnobs).toEqual(DEFAULT_MEMO_HARNESS_KNOBS)
      expect(projectKnobs).toEqual(DEFAULT_MEMO_HARNESS_KNOBS)
      expect(harnessState.domainStats?.daily?.noise).toBe(4)
      expect(harnessState.domainStats?.daily?.misses).toBe(0)
      expect(harnessState.domainStats?.project?.misses).toBe(4)
      expect(harnessState.domainStats?.project?.noise).toBe(0)

      // 3. Bayesian reliability multiplier centers at exact 1.0, lifts proven skills, and demotes flaky ones
      const neutralMult = computeBayesianReliabilityMultiplier({ helpful: 0, noise: 0, corrections: 0 })
      const provenMult = computeBayesianReliabilityMultiplier({ helpful: 8, noise: 0, corrections: 0 })
      const flakyMult = computeBayesianReliabilityMultiplier({ helpful: 0, noise: 4, corrections: 2 })
      expect(neutralMult).toBe(1)
      expect(provenMult).toBeGreaterThan(1.2)
      expect(flakyMult).toBeLessThan(0.85)

      // 4. Repeated dismissals on flaky procedure surface it in Auto-Dream sleep-time hygiene audit
      for (let i = 0; i < 4; i += 1) {
        store.recordRetrievalFeedback({
          kind: 'noise_dismissed',
          domain: 'project',
          recordIds: [flakyRec.id],
        })
      }
      store.recordRetrievalFeedback({
        kind: 'hit_helpful',
        domain: 'project',
        recordIds: [provenRec.id],
      })
      const dream = await store.runDreamHygiene({ view })
      expect(dream.flakyProceduralIds).toContain(flakyRec.id)
      expect(dream.flakyProceduralIds ?? []).not.toContain(provenRec.id)

      const scorecard = {
        benchmark: 'avenlo-harness-eval-v1',
        adoptionPrecision: attribution.adoptedIds.length === 1 && attribution.unadoptedIds.length === 1 ? 1.0 : 0.0,
        domainStatsIsolated: harnessState.domainStats?.daily?.noise === 4 && harnessState.domainStats?.project?.misses === 4,
        bayesianSpread: Number((provenMult - flakyMult).toFixed(4)),
        flakyProceduralDetected: dream.flakyProceduralIds?.length ?? 0,
      }
      expect(scorecard.adoptionPrecision).toBe(1)
      expect(scorecard.domainStatsIsolated).toBe(true)
      expect(scorecard.bayesianSpread).toBeGreaterThan(0.35)
      expect(scorecard.flakyProceduralDetected).toBe(1)
      store.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
