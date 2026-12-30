/**
 * Regression suite for Pillar-2 (admission, extraction, dedup) and Pillar-4 (conflict, ripple,
 * compartment bypass, P1 workspace firewall, and source-path code grounding).
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it } from 'vitest'
import { extractAssertionSnippet } from '../src/authority.ts'
import { MemoryCodeLivenessChecker } from '../src/code-grounding.ts'
import {
  classifyTurnCompartment,
  evaluateCompartmentForPassiveRecall,
  isUserCorrectionOrDissatisfaction,
} from '../src/confirmation-policy.ts'
import { classifyUserCue } from '../src/cues.ts'
import { memoryId } from '../src/durable.ts'
import { evaluateMemoryAdmission } from '../src/memory-admission.ts'
import { evaluateSlotFirewall, resolveActiveSlotProfile } from '../src/slot-firewall.ts'
import { assertNonOwnerNotLowSignalNoise } from '../src/store-governance-write.ts'
import { evaluateEpistemicRecallState } from '../src/tombstone-abstention.ts'
import type { MemoryRecord } from '../src/types.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function makeRecord(overrides: Partial<MemoryRecord> & { readonly id: MemoryRecord['id']; readonly text: string }): MemoryRecord {
  return {
    factId: overrides.factId ?? overrides.id,
    category: overrides.category ?? 'user_fact',
    scope: overrides.scope ?? { kind: 'global' },
    source: overrides.source ?? {
      sessionId: SessionId('sess-pillar2-4'),
      seqs: [1],
      detail: 'unit-test',
      nature: 'reported',
    },
    createdAt: overrides.createdAt ?? '2026-03-01T00:00:00.000Z',
    lastUsedAt: overrides.lastUsedAt ?? '2026-03-01T00:00:00.000Z',
    useCount: overrides.useCount ?? 0,
    status: overrides.status ?? 'active',
    approvedBy: overrides.approvedBy ?? 'direct',
    ...overrides,
  }
}

describe('Pillar-2: assertion extraction, cue capture, admission & dedup', () => {
  it('retains declarative clauses before comma-attached questions and up to 3 segments while dropping pure questions', () => {
    expect(extractAssertionSnippet('我对海鲜过敏，今晚吃什么好？')).toBe('我对海鲜过敏')
    expect(extractAssertionSnippet('今晚吃什么？')).toBe('')
    expect(extractAssertionSnippet('我叫林默，住在上海，周末去哪里玩？')).toBe('我叫林默，住在上海')

    const threeSentence = '我叫林默。目前在上海做后端开发。本项目统一用 pnpm 管理依赖。'
    const snippet = extractAssertionSnippet(threeSentence)
    expect(snippet).toContain('我叫林默')
    expect(snippet).toContain('本项目统一用 pnpm 管理依赖')
    expect(snippet.length).toBeLessThanOrEqual(240)
  })

  it('captures identity, natural facts, and project-decision cues while filtering bare mood filler', () => {
    expect(classifyUserCue('我叫林默，英文名是 Leo')?.snippet).toBe('我叫林默，英文名是 Leo')
    expect(classifyUserCue('这个项目后端用 Go，数据库是 PostgreSQL')?.snippet).toContain('PostgreSQL')
    expect(classifyUserCue('本项目统一用 pnpm，严禁使用 npm')?.snippet).toContain('pnpm')
    expect(classifyUserCue('My name is Alex and we use PostgreSQL in this project')?.snippet).toContain('Alex')
    expect(classifyUserCue('我对海鲜过敏，今晚吃什么好？')?.snippet).toBe('我对海鲜过敏')

    expect(classifyUserCue('好累')).toBeUndefined()
    expect(classifyUserCue('太棒了')).toBeUndefined()
    expect(classifyUserCue('awesome')).toBeUndefined()
    expect(classifyUserCue('I am so tired after staying up late')?.kind).toBe('experience')
  })

  it('preserves CJK refinements instead of collapsing them into reinforce_existing and normalizes tech aliases', () => {
    const existingPnpm = makeRecord({
      id: memoryId('rec-pnpm-base'),
      text: '本项目统一使用 pnpm 管理依赖',
      scope: { kind: 'workspace', workspaceId: WorkspaceId('ws-alpha') },
      domain: 'project',
      kind: 'convention',
    })
    const cjkRefinement = evaluateMemoryAdmission(
      {
        text: '本项目统一使用 pnpm 管理依赖并开启严格锁文件校验',
        category: 'user_fact',
        scope: { kind: 'workspace', workspaceId: WorkspaceId('ws-alpha') },
        domain: 'project',
        kind: 'convention',
        trustTier: 'T1_CONFIRMED',
      },
      [existingPnpm],
    )
    expect(cjkRefinement.decision).not.toBe('reinforce_existing')
    expect(cjkRefinement.decision).toBe('admit_long_term')

    const existingTs = makeRecord({
      id: memoryId('rec-ts'),
      text: '喜欢 TypeScript',
    })
    const aliasMatch = evaluateMemoryAdmission(
      { text: '喜欢 TS', category: 'user_fact', trustTier: 'T2_CONSOLIDATED' },
      [existingTs],
    )
    expect(aliasMatch.decision).toBe('reinforce_existing')
    expect(aliasMatch.matchedRecordId).toBe(existingTs.id)
  })

  it('enforces exact scope & category matching in filterActiveScoped and blocks LLM tool-call filler', () => {
    const globalFact = makeRecord({
      id: memoryId('rec-global-fact'),
      category: 'user_fact',
      scope: { kind: 'global' },
      text: '统一使用 pnpm 管理依赖',
    })
    const wsAiBackground = makeRecord({
      id: memoryId('rec-ws-ai-bg'),
      category: 'ai_background',
      scope: { kind: 'workspace', workspaceId: WorkspaceId('ws-1') },
      text: '统一使用 pnpm 管理依赖',
    })
    const wsUserFact = evaluateMemoryAdmission(
      {
        text: '统一使用 pnpm 管理依赖',
        category: 'user_fact',
        scope: { kind: 'workspace', workspaceId: WorkspaceId('ws-1') },
        trustTier: 'T1_CONFIRMED',
      },
      [globalFact, wsAiBackground],
    )
    expect(wsUserFact.decision).toBe('admit_long_term')
    expect(wsUserFact.matchedRecordId).toBeUndefined()

    const llmFiller = evaluateMemoryAdmission(
      { text: '好的，谢谢你', trustTier: 'T0_OWNER', sourceKind: 'session' },
      [],
    )
    expect(llmFiller.decision).toBe('discard_noise')

    const llmEnglishFiller = evaluateMemoryAdmission(
      { text: 'no problem', trustTier: 'T0_OWNER', sourceKind: 'session' },
      [],
    )
    expect(llmEnglishFiller.decision).toBe('discard_noise')

    const ownerUiFiller = evaluateMemoryAdmission(
      { text: '好的', trustTier: 'T0_OWNER', sourceKind: 'owner-ui' },
      [],
    )
    expect(ownerUiFiller.decision).toBe('admit_long_term')

    expect(() => {
      assertNonOwnerNotLowSignalNoise({
        proposal: {
          category: 'user_fact',
          text: '好的，谢谢你',
          trustTier: 'T0_OWNER',
          source: { kind: 'session', sessionId: SessionId('s1'), seqs: [1], detail: 'tool', nature: 'reported' },
        },
        owner: false,
        confirmed: true,
      })
    }).toThrow(/低价值寒暄/)

    expect(() => {
      assertNonOwnerNotLowSignalNoise({
        proposal: {
          category: 'user_fact',
          text: '好的',
          trustTier: 'T0_OWNER',
          source: { kind: 'owner-ui', operationId: 'op-1', detail: 'ui', nature: 'reported' },
        },
        owner: true,
        confirmed: true,
      })
    }).not.toThrow()
  })

  it('admits durable consolidated preferences and verified constraints to long_term', () => {
    const coffeePref = evaluateMemoryAdmission(
      { text: '用户喜欢喝手冲黑咖啡', trustTier: 'T2_CONSOLIDATED', reusableKind: 'preference' },
      [],
    )
    expect(coffeePref.decision).toBe('admit_long_term')

    const goConstraint = evaluateMemoryAdmission(
      { text: '用 Go', trustTier: 'T2_CONSOLIDATED', reusableKind: 'constraint' },
      [],
    )
    expect(goConstraint.decision).toBe('admit_long_term')

    const goDirect = evaluateMemoryAdmission(
      { text: '用 Go', trustTier: 'T2_CONSOLIDATED', evidence: { direct: true } },
      [],
    )
    expect(goDirect.decision).toBe('admit_long_term')
  })
})

describe('Pillar-4: compartment survival, corrections, ripple, coexistence, firewall & code grounding', () => {
  it('routes dining/personal turns to relational and preserves personal facts, allergies, and semantic hits in technical turns', () => {
    expect(classifyTurnCompartment('项目组今晚聚餐点菜吃什么？我有什么忌口过敏吗？', { hasWorkspace: true }))
      .toBe('relational')
    expect(classifyTurnCompartment('你知道我叫什么名字、住在哪吗？', { hasWorkspace: true }))
      .toBe('relational')

    const allergyRec = makeRecord({
      id: memoryId('rec-allergy'),
      domain: 'daily',
      kind: 'profile',
      text: '对海鲜严重过敏',
    })
    const nameRec = makeRecord({
      id: memoryId('rec-name'),
      domain: 'daily',
      kind: 'profile',
      text: '用户本名林默',
    })
    const fictionalRec = makeRecord({
      id: memoryId('rec-fictional'),
      domain: 'daily',
      kind: 'life',
      text: '在故事里主角住在火星',
      source: { sessionId: SessionId('s1'), seqs: [2], detail: 'story', nature: 'fictional' },
    })

    expect(evaluateCompartmentForPassiveRecall({
      compartment: 'technical',
      record: allergyRec,
      query: '重构构建脚本',
      queryEntities: new Set(),
      bypassSafetyConstraint: true,
    })).toEqual({ eligible: true, multiplier: 1.0 })

    expect(evaluateCompartmentForPassiveRecall({
      compartment: 'technical',
      record: nameRec,
      query: '帮我修这个编译错误',
      queryEntities: new Set(),
      bypassPersonalFact: true,
    })).toEqual({ eligible: true, multiplier: 1.0 })

    expect(evaluateCompartmentForPassiveRecall({
      compartment: 'technical',
      record: nameRec,
      query: '帮我修这个编译错误',
      queryEntities: new Set(),
      semanticScore: 0.72,
    })).toEqual({ eligible: true, multiplier: 1.0 })

    expect(evaluateCompartmentForPassiveRecall({
      compartment: 'technical',
      record: fictionalRec,
      query: '帮我修这个编译错误',
      queryEntities: new Set(),
      bypassPersonalFact: true,
      semanticScore: 0.9,
    })).toEqual({ eligible: false, multiplier: 1 })
  })

  it('detects direct Chinese corrections cleanly', () => {
    expect(isUserCorrectionOrDissatisfaction('不是，我现在不喝咖啡了')).toBe(true)
    expect(isUserCorrectionOrDissatisfaction('不对，我早就搬到杭州了')).toBe(true)
    expect(isUserCorrectionOrDissatisfaction('错了，我早就不是用 npm 了')).toBe(true)
    expect(isUserCorrectionOrDissatisfaction('其实我不吃辣')).toBe(true)
  })

  it('exempts conditional coexistence from CONFLICTING_EVIDENCE while flagging true contradictions', () => {
    const likeCoffee = makeRecord({
      id: memoryId('rec-coffee-like'),
      topic: '咖啡',
      text: '喜欢喝咖啡',
    })
    const noNightCoffee = makeRecord({
      id: memoryId('rec-coffee-night'),
      topic: '咖啡',
      text: '晚上不喝咖啡',
    })
    const conditionalEval = evaluateEpistemicRecallState('我喜欢喝咖啡吗', [likeCoffee, noNightCoffee], [])
    expect(conditionalEval.status).toBe('GROUNDED_HIGH')

    const morningCond = makeRecord({
      id: memoryId('rec-cond-a'),
      topic: '咖啡',
      text: '喜欢喝黑咖啡',
      beliefState: { confidence: 0.85, supportingEvidence: 3, refutingEvidence: 0, conditions: ['morning'] },
    })
    const eveningCond = makeRecord({
      id: memoryId('rec-cond-b'),
      topic: '咖啡',
      text: '不喜欢喝黑咖啡',
      beliefState: { confidence: 0.85, supportingEvidence: 3, refutingEvidence: 0, conditions: ['evening'] },
    })
    expect(evaluateEpistemicRecallState('我喝黑咖啡吗', [morningCond, eveningCond], []).status)
      .toBe('GROUNDED_HIGH')

    const dislikeCoffee = makeRecord({
      id: memoryId('rec-coffee-dislike'),
      topic: '咖啡',
      text: '不喜欢喝咖啡',
    })
    expect(evaluateEpistemicRecallState('我喜欢喝咖啡吗', [likeCoffee, dislikeCoffee], []).status)
      .toBe('CONFLICTING_EVIDENCE')
  })

  it('suppresses stale workspace tech-stack memories against P1 live manifests and detects source-path drift despite live package.json', () => {
    const wsRoot = makeTempDir('avenlo-pillar4-p1-')
    writeFileSync(
      join(wsRoot, 'package.json'),
      JSON.stringify({ packageManager: 'bun@1.2.0', dependencies: { vue: '^3.5.0' } }),
      'utf8',
    )
    const profile = resolveActiveSlotProfile({ workspaceRoot: wsRoot })
    const wsId = WorkspaceId('ws-bun-vue')

    const staleWorkspaceMem = makeRecord({
      id: memoryId('rec-stale-ws'),
      scope: { kind: 'workspace', workspaceId: wsId },
      domain: 'project',
      kind: 'convention',
      text: '本项目用 npm 和 react',
    })
    const suppressed = evaluateSlotFirewall(staleWorkspaceMem, profile)
    expect(suppressed.action).toBe('suppress')

    const freshWorkspaceMem = makeRecord({
      id: memoryId('rec-fresh-ws'),
      scope: { kind: 'workspace', workspaceId: wsId },
      domain: 'project',
      kind: 'convention',
      text: '本项目用 bun 和 vue',
    })
    expect(evaluateSlotFirewall(freshWorkspaceMem, profile).action).toBe('allow')

    mkdirSync(join(wsRoot, 'src'), { recursive: true })
    const checker = new MemoryCodeLivenessChecker()
    const driftedWithManifest = makeRecord({
      id: memoryId('rec-drift-src'),
      scope: { kind: 'workspace', workspaceId: wsId },
      text: '入口逻辑位于 src/removed-entry.ts，并在 package.json 配置构建脚本',
      anchoredPaths: ['src/removed-entry.ts', 'package.json'],
    })
    expect(checker.checkRecord(driftedWithManifest, wsRoot)).toEqual({
      state: 'drifted',
      missingPaths: ['src/removed-entry.ts'],
    })
  })
})
