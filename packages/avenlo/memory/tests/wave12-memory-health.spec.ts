import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { buildSafeMergeProposalText, inspectMemoryHealth } from '../src/memory-health.ts'
import type {
  MemoryId,
  MemoryPreference,
  MemoryRecord,
  MemorySessionSource,
  MemoryTopicBucketSummary,
} from '../src/types.ts'

const DAY_MS = 86_400_000
const BASE_NOW = Date.parse('2026-08-01T12:00:00.000Z')
const SESSION_A = SessionId('sess-w12-a')
const SESSION_B = SessionId('sess-w12-b')
const WORKSPACE_A = WorkspaceId('ws-w12-a')
const WORKSPACE_B = WorkspaceId('ws-w12-b')

const mid = (raw: string): MemoryId => brandString<MemoryId>(raw)

function makeSessionSource(overrides: Partial<MemorySessionSource> = {}): MemorySessionSource {
  return {
    sessionId: SESSION_A,
    seqs: [1],
    detail: '用户原话',
    nature: 'reported',
    ...overrides,
  }
}

function makeRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  const id = overrides.id ?? mid('rec-default')
  const createdAt = overrides.createdAt ?? new Date(BASE_NOW - 2 * DAY_MS).toISOString()
  return {
    id,
    factId: overrides.factId ?? id,
    category: 'user_fact',
    text: '用户喜欢喝手冲黑咖啡',
    scope: { kind: 'global' },
    source: makeSessionSource(),
    status: 'active',
    createdAt,
    lastUsedAt: overrides.lastUsedAt ?? createdAt,
    useCount: 0,
    approvedBy: 'direct',
    ...overrides,
  }
}

function makePref(factId: MemoryId, pinned: boolean, importance = 50): MemoryPreference {
  return {
    factId,
    pinned,
    importance,
    updatedAt: new Date(BASE_NOW).toISOString(),
  }
}

describe('wave12 memory-health: empty store & baseline', () => {
  it('returns score 100, healthy grade, and zero issues for an empty store', () => {
    const report = inspectMemoryHealth({
      records: [],
      preferences: [],
      nowMs: BASE_NOW,
    })

    expect(report.generatedAt).toBe(new Date(BASE_NOW).toISOString())
    expect(report.score).toBe(100)
    expect(Number.isInteger(report.score)).toBe(true)
    expect(report.grade).toBe('healthy')
    expect(report.summary).toEqual({
      activeCount: 0,
      coreCoveredCount: 0,
      indexedOverflowCount: 0,
      topicBucketCount: 0,
      duplicateClusterCount: 0,
      contradictionCount: 0,
      attentionCount: 0,
      rotCandidateCount: 0,
    })
    expect(report.duplicates).toEqual([])
    expect(report.contradictions).toEqual([])
    expect(report.needsAttention).toEqual([])
    expect(report.rotCandidates).toEqual([])
    expect(report.topicBuckets).toEqual([])
  })

  it('tracks active/core/overflow counts and supports external topicBuckets passthrough', () => {
    const r1 = makeRecord({ id: mid('t-1'), text: '用户住在杭州西湖区', domain: 'daily', kind: 'profile' })
    const r2 = makeRecord({ id: mid('t-2'), text: '高数二重积分容易漏掉雅可比行列式', domain: 'study', kind: 'mistake', topic: '微积分' })
    const r3 = makeRecord({
      id: mid('t-3'),
      text: '已掌握的旧错题：链式求导',
      domain: 'study',
      kind: 'mistake',
      topic: '微积分',
      mastery: 'mastered',
    })
    const expired = makeRecord({
      id: mid('t-expired'),
      text: '今天下午临时开会',
      expiresAt: new Date(BASE_NOW - 1000).toISOString(),
    })

    const computed = inspectMemoryHealth({
      records: [r1, r2, r3, expired],
      preferences: [],
      coreIds: new Set([r1.id]),
      nowMs: BASE_NOW,
    })

    expect(computed.score).toBe(100)
    expect(computed.grade).toBe('healthy')
    expect(computed.summary.activeCount).toBe(3)
    expect(computed.summary.coreCoveredCount).toBe(1)
    expect(computed.summary.indexedOverflowCount).toBe(2)
    expect(computed.topicBuckets.map(b => b.bucket)).toEqual(['daily/profile', 'study/微积分'])

    const injectedBuckets: readonly MemoryTopicBucketSummary[] = [
      { bucket: 'custom/auth', domain: 'project', count: 2, coreCount: 1, hint: 'oauth, jwt' },
    ]
    const passthrough = inspectMemoryHealth({
      records: [r1, r2],
      preferences: [],
      topicBuckets: injectedBuckets,
      nowMs: BASE_NOW,
    })
    expect(passthrough.topicBuckets).toEqual(injectedBuckets)
    expect(passthrough.summary.topicBucketCount).toBe(1)
    expect(passthrough.summary.coreCoveredCount).toBe(1)
  })
})

describe('wave12 memory-health: duplicates & buildSafeMergeProposalText', () => {
  it('clusters exact and near-duplicate records, selecting canonical by pinned > trustTier > createdAt', () => {
    const oldPinned = makeRecord({
      id: mid('dup-old-pinned'),
      text: '用户喜欢喝冰美式咖啡',
      trustTier: 'T2_CONSOLIDATED',
      createdAt: new Date(BASE_NOW - 10 * DAY_MS).toISOString(),
    })
    const newerOwner = makeRecord({
      id: mid('dup-newer-owner'),
      text: '我偏好喝冰美式咖啡。',
      trustTier: 'T0_OWNER',
      createdAt: new Date(BASE_NOW - 1 * DAY_MS).toISOString(),
    })
    const nearDup = makeRecord({
      id: mid('dup-near'),
      text: '用户喜欢喝冰美式咖啡，少冰',
      trustTier: 'T1_CONFIRMED',
      createdAt: new Date(BASE_NOW - 3 * DAY_MS).toISOString(),
    })
    const differentScope = makeRecord({
      id: mid('dup-other-ws'),
      text: '用户喜欢喝冰美式咖啡',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
    })

    const report = inspectMemoryHealth({
      records: [newerOwner, oldPinned, nearDup, differentScope],
      preferences: [makePref(oldPinned.factId, true)],
      nowMs: BASE_NOW,
    })

    expect(report.summary.duplicateClusterCount).toBe(1)
    expect(report.duplicates).toHaveLength(1)
    const cluster = report.duplicates[0]!
    expect(cluster.canonicalId).toBe(oldPinned.id)
    expect(cluster.memberIds).toEqual([oldPinned.id, newerOwner.id, nearDup.id])
    expect(cluster.reason).toBe('exact')
    expect(cluster.similarity).toBe(1)
    expect(cluster.suggestedMergedText).toContain('用户喜欢喝冰美式咖啡')
    expect(cluster.suggestedMergedText).toContain('少冰')
    expect(cluster.memberIds).not.toContain(differentScope.id)
  })

  it('prefers higher trustTier (T0_OWNER > T1_CONFIRMED > T2_CONSOLIDATED > T3_UNTRUSTED) when unpinned', () => {
    const untrusted = makeRecord({
      id: mid('trust-t3'),
      text: '项目统一使用 pnpm 作为包管理器',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      trustTier: 'T3_UNTRUSTED',
      createdAt: new Date(BASE_NOW - 1 * DAY_MS).toISOString(),
    })
    const owner = makeRecord({
      id: mid('trust-t0'),
      text: '项目统一使用 pnpm 包管理器',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      trustTier: 'T0_OWNER',
      createdAt: new Date(BASE_NOW - 5 * DAY_MS).toISOString(),
    })

    const report = inspectMemoryHealth({
      records: [untrusted, owner],
      preferences: [],
      nowMs: BASE_NOW,
    })

    expect(report.duplicates).toHaveLength(1)
    expect(report.duplicates[0]!.canonicalId).toBe(owner.id)
    expect(report.duplicates[0]!.reason).toBe('near-duplicate')
  })

  it('detects same-slot moderate-overlap duplicates with reason slot', () => {
    const a = makeRecord({
      id: mid('slot-dup-a'),
      text: '项目包管理器统一使用 pnpm',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      createdAt: new Date(BASE_NOW - 4 * DAY_MS).toISOString(),
    })
    const b = makeRecord({
      id: mid('slot-dup-b'),
      text: '本项目统一使用 pnpm 作为包管理器',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      createdAt: new Date(BASE_NOW - 2 * DAY_MS).toISOString(),
    })

    const report = inspectMemoryHealth({
      records: [a, b],
      preferences: [],
      nowMs: BASE_NOW,
    })

    expect(report.contradictions).toHaveLength(0)
    expect(report.duplicates).toHaveLength(1)
    expect(report.duplicates[0]!.reason).toBe('slot')
  })

  it('buildSafeMergeProposalText strips XML, deduplicates clauses, enforces 4096 UTF-8 bytes, and refuses secrets', () => {
    const canonical = makeRecord({
      id: mid('m-1'),
      text: '<core_memory>Always use TypeScript strict mode</core_memory>',
      trustTier: 'T0_OWNER',
      createdAt: new Date(BASE_NOW - 1 * DAY_MS).toISOString(),
    })
    const redundant = makeRecord({
      id: mid('m-2'),
      text: 'Always use TypeScript strict mode.',
      trustTier: 'T1_CONFIRMED',
      createdAt: new Date(BASE_NOW - 2 * DAY_MS).toISOString(),
    })
    const additive = makeRecord({
      id: mid('m-3'),
      text: 'Always use TypeScript strict mode; avoid any type casts in host packages',
      trustTier: 'T1_CONFIRMED',
      createdAt: new Date(BASE_NOW - 3 * DAY_MS).toISOString(),
    })

    const merged = buildSafeMergeProposalText([redundant, additive, canonical])
    expect(merged).not.toContain('<core_memory>')
    expect(merged).not.toContain('</core_memory>')
    expect(merged).toBe('Always use TypeScript strict mode; avoid any type casts in host packages')

    // UTF-8 byte boundary enforcement with multi-byte CJK characters (3 bytes each)
    const huge = makeRecord({
      id: mid('m-huge'),
      text: '测'.repeat(2000),
    })
    const bounded = buildSafeMergeProposalText([huge])
    expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(4096)
    expect(bounded.length).toBeGreaterThan(1000)

    // Secret rejection invariant
    const secretRec = makeRecord({
      id: mid('m-secret'),
      text: 'My OpenAI api key is sk-live1234567890abcdef',
    })
    expect(() => buildSafeMergeProposalText([secretRec])).toThrow(/拒绝保存/)
  })
})

describe('wave12 memory-health: slot & bilingual polarity contradictions', () => {
  it('flags slot-conflict for project:pkg-manager pnpm vs yarn without misclassifying as duplicate', () => {
    const older = makeRecord({
      id: mid('pkg-pnpm'),
      text: '项目统一使用 pnpm 作为包管理器',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      createdAt: new Date(BASE_NOW - 10 * DAY_MS).toISOString(),
    })
    const newer = makeRecord({
      id: mid('pkg-yarn'),
      text: '项目统一使用 yarn 作为包管理器',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      createdAt: new Date(BASE_NOW - 2 * DAY_MS).toISOString(),
    })
    const otherWorkspace = makeRecord({
      id: mid('pkg-other-ws'),
      text: '项目统一使用 bun 作为包管理器',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_B },
      createdAt: new Date(BASE_NOW - 1 * DAY_MS).toISOString(),
    })

    const report = inspectMemoryHealth({
      records: [newer, older, otherWorkspace],
      preferences: [],
      nowMs: BASE_NOW,
    })

    expect(report.duplicates).toHaveLength(0)
    expect(report.contradictions).toHaveLength(1)
    const conflict = report.contradictions[0]!
    expect(conflict.reason).toBe('slot-conflict')
    expect(conflict.signal).toBe('project:pkg-manager')
    expect(conflict.olderId).toBe(older.id)
    expect(conflict.newerId).toBe(newer.id)
  })

  it('does NOT flag cross-scope global vs workspace slot or polarity divergence as contradictions', () => {
    const globalRec = makeRecord({
      id: mid('port-global'),
      text: '前端开发端口固定为 3000',
      domain: 'project',
      scope: { kind: 'global' },
      createdAt: new Date(BASE_NOW - 8 * DAY_MS).toISOString(),
    })
    const wsRec = makeRecord({
      id: mid('port-ws'),
      text: '前端开发端口固定为 5173',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      createdAt: new Date(BASE_NOW - 1 * DAY_MS).toISOString(),
    })
    const globalPol = makeRecord({
      id: mid('pol-global'),
      text: 'always prefer C++ systems libraries',
      domain: 'project',
      scope: { kind: 'global' },
      createdAt: new Date(BASE_NOW - 6 * DAY_MS).toISOString(),
    })
    const wsPol = makeRecord({
      id: mid('pol-ws'),
      text: 'never use C++ systems libraries in this Rust service',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      createdAt: new Date(BASE_NOW - 1 * DAY_MS).toISOString(),
    })

    const report = inspectMemoryHealth({
      records: [globalRec, wsRec, globalPol, wsPol],
      preferences: [],
      nowMs: BASE_NOW,
    })

    expect(report.contradictions).toHaveLength(0)
  })

  it('detects Chinese and English polarity-conflict while avoiding false positives on unrelated or contrast-pivot records', () => {
    const zhPos = makeRecord({
      id: mid('zh-coffee-pos'),
      text: '喜欢喝拿铁咖啡',
      domain: 'daily',
      topic: '饮食',
      createdAt: new Date(BASE_NOW - 20 * DAY_MS).toISOString(),
    })
    const zhNeg = makeRecord({
      id: mid('zh-coffee-neg'),
      text: '最近戒咖啡不喝拿铁咖啡了',
      domain: 'daily',
      topic: '饮食',
      createdAt: new Date(BASE_NOW - 2 * DAY_MS).toISOString(),
    })
    const unrelatedFood = makeRecord({
      id: mid('zh-cilantro-neg'),
      text: '讨厌吃香菜',
      domain: 'daily',
      topic: '饮食',
      createdAt: new Date(BASE_NOW - 5 * DAY_MS).toISOString(),
    })

    const enPos = makeRecord({
      id: mid('en-strict-pos'),
      text: 'always use strict mode',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      createdAt: new Date(BASE_NOW - 15 * DAY_MS).toISOString(),
    })
    const enNeg = makeRecord({
      id: mid('en-strict-neg'),
      text: 'avoid strict mode',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      createdAt: new Date(BASE_NOW - 1 * DAY_MS).toISOString(),
    })

    // Identical contrast pivots on both records must NOT trigger polarity-conflict
    const pivotA = makeRecord({
      id: mid('pivot-a'),
      text: '不要用 webpack，统一使用 vite 构建前端',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_B },
      createdAt: new Date(BASE_NOW - 6 * DAY_MS).toISOString(),
    })
    const pivotB = makeRecord({
      id: mid('pivot-b'),
      text: '避免使用 webpack，优先使用 vite 打包并启用 HMR',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_B },
      createdAt: new Date(BASE_NOW - 3 * DAY_MS).toISOString(),
    })

    const report = inspectMemoryHealth({
      records: [zhPos, zhNeg, unrelatedFood, enPos, enNeg, pivotA, pivotB],
      preferences: [],
      nowMs: BASE_NOW,
    })

    expect(report.contradictions).toHaveLength(2)

    const zhConflict = report.contradictions.find(
      c => c.olderId === zhPos.id && c.newerId === zhNeg.id,
    )
    expect(zhConflict).toBeDefined()
    expect(zhConflict!.reason).toBe('polarity-conflict')
    expect(zhConflict!.signal.length).toBeGreaterThan(0)

    const enConflict = report.contradictions.find(
      c => c.olderId === enPos.id && c.newerId === enNeg.id,
    )
    expect(enConflict).toBeDefined()
    expect(enConflict!.reason).toBe('polarity-conflict')
    expect(enConflict!.signal).toMatch(/strict|mode/i)
  })

  it('extracts clean full-phrase Chinese conflict keywords without broken 2-char CJK fragments', () => {
    const coffeeLike = makeRecord({
      id: mid('coffee-like'),
      text: '平时很喜欢喝冰美式和拿铁咖啡',
      domain: 'daily',
      createdAt: new Date(BASE_NOW - 2 * DAY_MS).toISOString(),
    })
    const coffeeQuit = makeRecord({
      id: mid('coffee-quit'),
      text: '最近医生建议戒咖啡，已经不喝冰美式和拿铁了',
      domain: 'daily',
      createdAt: new Date(BASE_NOW - 1 * DAY_MS).toISOString(),
    })
    const report = inspectMemoryHealth({
      records: [coffeeLike, coffeeQuit],
      preferences: [],
      nowMs: BASE_NOW,
    })
    expect(report.contradictions).toHaveLength(1)
    expect(report.contradictions[0]!.signal).toBe('冰美式, 拿铁')
  })

  it('skips secret-bearing legacy duplicate clusters without throwing and avoids false polarity on 警戒/戒指', () => {
    const legacySecretA = makeRecord({
      id: mid('sec-a'),
      text: 'legacy note containing sk-1234567890abcdefghijklmno token for old test',
      domain: 'project',
    })
    const legacySecretB = makeRecord({
      id: mid('sec-b'),
      text: 'legacy note containing sk-1234567890abcdefghijklmno token for old test',
      domain: 'project',
    })
    const cleanA = makeRecord({
      id: mid('guard-a'),
      text: '喜欢分析系统警戒阈值配置与监控指标',
      domain: 'project',
    })
    const cleanB = makeRecord({
      id: mid('guard-b'),
      text: '项目文档记录了系统警戒阈值配置和告警规则',
      domain: 'project',
    })

    const report = inspectMemoryHealth({
      records: [legacySecretA, legacySecretB, cleanA, cleanB],
      preferences: [],
      nowMs: BASE_NOW,
    })

    expect(report.duplicates).toHaveLength(0)
    expect(report.contradictions).toHaveLength(0)
    expect(report.score).toBe(100)
  })
})

describe('wave12 memory-health: attention items, rot candidates & score grading', () => {
  it('surfaces stale_suspect and needs_reverify sorted newest createdAt first', () => {
    const olderStale = makeRecord({
      id: mid('att-stale'),
      text: '旧的接口地址可能已经迁移',
      status: 'stale_suspect',
      domain: 'project',
      createdAt: new Date(BASE_NOW - 12 * DAY_MS).toISOString(),
    })
    const newerReverify = makeRecord({
      id: mid('att-reverify'),
      text: '来自多父节点的合并结论待复核',
      status: 'needs_reverify',
      domain: 'study',
      createdAt: new Date(BASE_NOW - 1 * DAY_MS).toISOString(),
    })
    const deletedRec = makeRecord({
      id: mid('att-deleted'),
      text: '已删除记录不应出现',
      status: 'deleted',
    })

    const report = inspectMemoryHealth({
      records: [olderStale, newerReverify, deletedRec],
      preferences: [],
      nowMs: BASE_NOW,
    })

    expect(report.summary.attentionCount).toBe(2)
    expect(report.summary.activeCount).toBe(0)
    expect(report.needsAttention.map(item => item.id)).toEqual([newerReverify.id, olderStale.id])
    expect(report.needsAttention[0]!.status).toBe('needs_reverify')
    expect(report.needsAttention[1]!.status).toBe('stale_suspect')
  })

  it('flags old decayed and stale-session records while exempting pinned, invariant, and mastered records', () => {
    const longIdleIso = new Date(BASE_NOW - 160 * DAY_MS).toISOString()
    const sessionIdleIso = new Date(BASE_NOW - 35 * DAY_MS).toISOString()

    const lowRetention = makeRecord({
      id: mid('rot-low'),
      text: '很久以前随口提过想买一把机械键盘',
      domain: 'daily',
      createdAt: longIdleIso,
      lastUsedAt: longIdleIso,
      useCount: 0,
    })
    const staleSession = makeRecord({
      id: mid('rot-session'),
      text: '聊天里随手记下的周末电影候选片单',
      domain: 'daily',
      scope: { kind: 'session', sessionId: SESSION_B },
      createdAt: sessionIdleIso,
      lastUsedAt: sessionIdleIso,
      useCount: 0,
    })
    const pinnedExempt = makeRecord({
      id: mid('exempt-pinned'),
      text: '置顶的长期生活偏好记忆',
      domain: 'daily',
      createdAt: longIdleIso,
      lastUsedAt: longIdleIso,
      useCount: 0,
    })
    const feedbackExempt = makeRecord({
      id: mid('exempt-feedback'),
      text: '回复时尽量精简不要堆砌废话',
      domain: 'daily',
      kind: 'feedback',
      createdAt: longIdleIso,
      lastUsedAt: longIdleIso,
      useCount: 0,
    })
    const projectExempt = makeRecord({
      id: mid('exempt-project'),
      text: '数据库迁移必须采用 expand-contract 策略',
      domain: 'project',
      kind: 'convention',
      createdAt: longIdleIso,
      lastUsedAt: longIdleIso,
      useCount: 0,
    })
    const masteredExempt = makeRecord({
      id: mid('exempt-mastered'),
      text: '旧的临时目标已经完成',
      domain: 'daily',
      mastery: 'mastered',
      createdAt: longIdleIso,
      lastUsedAt: longIdleIso,
      useCount: 0,
    })
    const resolvedExempt = makeRecord({
      id: mid('exempt-resolved'),
      text: '旧的行程已经结束',
      domain: 'daily',
      mastery: 'resolved',
      createdAt: longIdleIso,
      lastUsedAt: longIdleIso,
      useCount: 0,
    })
    const frequentExempt = makeRecord({
      id: mid('exempt-used'),
      text: '常被命中的日常习惯',
      domain: 'daily',
      createdAt: longIdleIso,
      lastUsedAt: longIdleIso,
      useCount: 3,
    })

    const records = [
      lowRetention,
      staleSession,
      pinnedExempt,
      feedbackExempt,
      projectExempt,
      masteredExempt,
      resolvedExempt,
      frequentExempt,
    ]
    const snapshot = structuredClone(records)

    const report = inspectMemoryHealth({
      records,
      preferences: [makePref(pinnedExempt.factId, true)],
      nowMs: BASE_NOW,
    })

    expect(records).toEqual(snapshot)
    expect(report.summary.rotCandidateCount).toBe(2)
    expect(report.rotCandidates.map(item => item.id)).toEqual([lowRetention.id, staleSession.id])
    expect(report.rotCandidates[0]!.reason).toBe('low-retention')
    expect(report.rotCandidates[0]!.retention).toBeLessThan(0.28)
    expect(report.rotCandidates[0]!.idleDays).toBe(160)
    expect(report.rotCandidates[1]!.reason).toBe('stale-session')
    expect(report.rotCandidates[1]!.idleDays).toBe(35)
  })

  it('computes bounded score deductions, grades, custom isValid filtering, and output caps', () => {
    const oldIso = new Date(BASE_NOW - 180 * DAY_MS).toISOString()
    const records: MemoryRecord[] = [
      // 3 slot conflicts -> 30 deduction cap
      makeRecord({ id: mid('c1a'), text: '项目统一使用 pnpm', domain: 'project', createdAt: new Date(BASE_NOW - 5 * DAY_MS).toISOString() }),
      makeRecord({ id: mid('c1b'), text: '项目统一使用 yarn', domain: 'project', createdAt: new Date(BASE_NOW - 4 * DAY_MS).toISOString() }),
      makeRecord({ id: mid('c2a'), text: '数据库选型使用 postgres', domain: 'project', createdAt: new Date(BASE_NOW - 5 * DAY_MS).toISOString() }),
      makeRecord({ id: mid('c2b'), text: '数据库选型使用 mysql', domain: 'project', createdAt: new Date(BASE_NOW - 4 * DAY_MS).toISOString() }),
      makeRecord({ id: mid('c3a'), text: '单测统一用 vitest', domain: 'project', createdAt: new Date(BASE_NOW - 5 * DAY_MS).toISOString() }),
      makeRecord({ id: mid('c3b'), text: '单测统一用 jest', domain: 'project', createdAt: new Date(BASE_NOW - 4 * DAY_MS).toISOString() }),
      // 2 attention items -> 12 deduction
      makeRecord({ id: mid('a1'), text: '待核验记录 1', status: 'needs_reverify' }),
      makeRecord({ id: mid('a2'), text: '疑似陈旧记录 2', status: 'stale_suspect' }),
      // 2 rot items -> 6 deduction
      makeRecord({ id: mid('r1'), text: '去年夏天去青海湖旅游拍过星空照片', domain: 'daily', createdAt: oldIso, lastUsedAt: oldIso, useCount: 0 }),
      makeRecord({ id: mid('r2'), text: '以前在书店随手翻过一本关于帆船的杂志', domain: 'daily', createdAt: oldIso, lastUsedAt: oldIso, useCount: 0 }),
      // Filtered out by custom isValid
      makeRecord({ id: mid('invalid-by-cb'), text: '被自定义有效性回调屏蔽的记录', domain: 'daily', createdAt: oldIso, lastUsedAt: oldIso }),
    ]

    const report = inspectMemoryHealth({
      records,
      preferences: [],
      isValid: id => id !== mid('invalid-by-cb') && id !== mid('a1') && id !== mid('a2'),
      nowMs: BASE_NOW,
      maxContradictions: 2,
      maxAttention: 1,
      maxRot: 1,
    })

    // 100 - min(30, 3*12) - 0 - min(25, 2*6) - min(20, 2*3) = 100 - 30 - 12 - 6 = 52 => rot_risk
    expect(report.summary.contradictionCount).toBe(3)
    expect(report.summary.attentionCount).toBe(2)
    expect(report.summary.rotCandidateCount).toBe(2)
    expect(report.score).toBe(52)
    expect(report.grade).toBe('rot_risk')
    expect(report.contradictions).toHaveLength(2)
    expect(report.needsAttention).toHaveLength(1)
    expect(report.rotCandidates).toHaveLength(1)

    // Attention grade check: 1 contradiction (12) + 2 attention (12) = 76 => 'attention'
    const midReport = inspectMemoryHealth({
      records: [records[0]!, records[1]!, records[6]!, records[7]!],
      preferences: [],
      nowMs: BASE_NOW,
    })
    expect(midReport.score).toBe(76)
    expect(midReport.grade).toBe('attention')
  })
})

describe('wave13c memory-health: inverted-index exact equivalence & scale', () => {
  it('matches exact clusters, contradictions, attention, rot, score, and grade on a rich mixed corpus', () => {
    const longIdleIso = new Date(BASE_NOW - 160 * DAY_MS).toISOString()
    const staleSessionIso = new Date(BASE_NOW - 35 * DAY_MS).toISOString()

    // 1. Exact duplicate triple + attached near-duplicate (must merge into 1 exact cluster of 4)
    const exactPinned = makeRecord({
      id: mid('eq-exact-pinned'),
      text: '用户喜欢喝冷萃乌龙茶',
      domain: 'daily',
      trustTier: 'T2_CONSOLIDATED',
      createdAt: new Date(BASE_NOW - 12 * DAY_MS).toISOString(),
    })
    const exactSecond = makeRecord({
      id: mid('eq-exact-2'),
      text: '我偏好喝冷萃乌龙茶。',
      domain: 'daily',
      trustTier: 'T0_OWNER',
      createdAt: new Date(BASE_NOW - 2 * DAY_MS).toISOString(),
    })
    const exactThird = makeRecord({
      id: mid('eq-exact-3'),
      text: '用户喜欢喝冷萃乌龙茶！',
      domain: 'daily',
      trustTier: 'T1_CONFIRMED',
      createdAt: new Date(BASE_NOW - 4 * DAY_MS).toISOString(),
    })
    const exactAttachedNear = makeRecord({
      id: mid('eq-exact-near'),
      text: '用户喜欢喝冷萃乌龙茶，无糖',
      domain: 'daily',
      trustTier: 'T1_CONFIRMED',
      createdAt: new Date(BASE_NOW - 3 * DAY_MS).toISOString(),
    })
    // Same text in different workspace must NOT join the global cluster
    const exactOtherScope = makeRecord({
      id: mid('eq-exact-other-ws'),
      text: '用户喜欢喝冷萃乌龙茶',
      domain: 'daily',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
    })

    // 2. Near-duplicate on same slot (jaccard >= 0.72 must choose reason 'near-duplicate', NOT 'slot')
    const nearSlotA = makeRecord({
      id: mid('eq-near-slot-a'),
      text: '项目统一使用 pnpm 作为包管理器',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      trustTier: 'T0_OWNER',
      createdAt: new Date(BASE_NOW - 6 * DAY_MS).toISOString(),
    })
    const nearSlotB = makeRecord({
      id: mid('eq-near-slot-b'),
      text: '项目统一使用 pnpm 包管理器',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      trustTier: 'T1_CONFIRMED',
      createdAt: new Date(BASE_NOW - 1 * DAY_MS).toISOString(),
    })

    // 3. Moderate-overlap same-slot duplicate (0.55 <= jaccard < 0.72 -> reason 'slot')
    const slotDupA = makeRecord({
      id: mid('eq-slot-dup-a'),
      text: '项目包管理器统一使用 bun',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_B },
      createdAt: new Date(BASE_NOW - 5 * DAY_MS).toISOString(),
    })
    const slotDupB = makeRecord({
      id: mid('eq-slot-dup-b'),
      text: '本项目统一使用 bun 作为包管理器',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_B },
      createdAt: new Date(BASE_NOW - 2 * DAY_MS).toISOString(),
    })

    // 4. Cross-scope global vs workspace (never contradicts) + same-scope workspace slot-conflict
    const slotConflictGlobal = makeRecord({
      id: mid('eq-slot-conf-global'),
      text: '前端开发端口固定为 3000',
      domain: 'project',
      scope: { kind: 'global' },
      createdAt: new Date(BASE_NOW - 10 * DAY_MS).toISOString(),
    })
    const slotConflictWsOld = makeRecord({
      id: mid('eq-slot-conf-ws-old'),
      text: '前端开发端口固定为 4173',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      createdAt: new Date(BASE_NOW - 9 * DAY_MS).toISOString(),
    })
    const slotConflictWs = makeRecord({
      id: mid('eq-slot-conf-ws'),
      text: '前端开发端口固定为 5173',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      createdAt: new Date(BASE_NOW - 1 * DAY_MS).toISOString(),
    })

    // 5. Polarity conflicts in a large bucket (A * B > 64) to exercise inverted-index path:
    //    - ZH token-overlap conflict
    //    - EN token-overlap conflict
    //    - Entity-only conflict (low token Jaccard < 0.32, shared tech entity)
    //    - Mixed-polarity contrast conflict (-1 vs +1 cross-clause)
    //    - 10 affirmative + 10 negative unrelated distractors (total A * B > 144 > 64)
    const zhPolAff = makeRecord({
      id: mid('eq-pol-zh-aff'),
      text: '喜欢吃抹茶提拉米苏',
      domain: 'daily',
      createdAt: new Date(BASE_NOW - 14 * DAY_MS).toISOString(),
    })
    const zhPolNeg = makeRecord({
      id: mid('eq-pol-zh-neg'),
      text: '最近戒糖不吃抹茶提拉米苏了',
      domain: 'daily',
      createdAt: new Date(BASE_NOW - 2 * DAY_MS).toISOString(),
    })
    const enPolAff = makeRecord({
      id: mid('eq-pol-en-aff'),
      text: 'always use strict mode lint check rule',
      domain: 'daily',
      scope: { kind: 'global' },
      createdAt: new Date(BASE_NOW - 11 * DAY_MS).toISOString(),
    })
    const enPolNeg = makeRecord({
      id: mid('eq-pol-en-neg'),
      text: 'never use strict mode lint check rule',
      domain: 'daily',
      scope: { kind: 'global' },
      createdAt: new Date(BASE_NOW - 1 * DAY_MS).toISOString(),
    })
    // High-Jaccard (>= 0.72) same-scope polarity conflict: must NOT be absorbed into duplicate cluster
    const highJaccardPolAff = makeRecord({
      id: mid('eq-pol-hi-aff'),
      text: 'always enable strict audit trace guard check',
      domain: 'daily',
      scope: { kind: 'global' },
      createdAt: new Date(BASE_NOW - 13 * DAY_MS).toISOString(),
    })
    const highJaccardPolNeg = makeRecord({
      id: mid('eq-pol-hi-neg'),
      text: 'never enable strict audit trace guard check',
      domain: 'daily',
      scope: { kind: 'global' },
      createdAt: new Date(BASE_NOW - 1 * DAY_MS).toISOString(),
    })
    const entityPolAff = makeRecord({
      id: mid('eq-pol-entity-aff'),
      text: 'always deploy isolated staging containers orchestrating kubernetes clusters smoothly',
      domain: 'daily',
      scope: { kind: 'global' },
      createdAt: new Date(BASE_NOW - 10 * DAY_MS).toISOString(),
    })
    const entityPolNeg = makeRecord({
      id: mid('eq-pol-entity-neg'),
      text: 'avoid kubernetes',
      domain: 'daily',
      scope: { kind: 'global' },
      createdAt: new Date(BASE_NOW - 3 * DAY_MS).toISOString(),
    })
    const mixedPolA = makeRecord({
      id: mid('eq-pol-mixed-a'),
      text: '不要用 elasticsearch，优先使用 meilisearch',
      domain: 'daily',
      scope: { kind: 'global' },
      createdAt: new Date(BASE_NOW - 8 * DAY_MS).toISOString(),
    })
    const mixedPolB = makeRecord({
      id: mid('eq-pol-mixed-b'),
      text: '喜欢使用 elasticsearch，避免使用 meilisearch',
      domain: 'daily',
      scope: { kind: 'global' },
      createdAt: new Date(BASE_NOW - 2 * DAY_MS).toISOString(),
    })

    const polarityDistractors: MemoryRecord[] = []
    for (let k = 0; k < 10; k += 1) {
      polarityDistractors.push(
        makeRecord({
          id: mid(`eq-dist-aff-${k}`),
          text: `prefers catalog${k} quartz${k} ledger${k} horizon${k} delta${k}`,
          domain: 'daily',
          createdAt: new Date(BASE_NOW - 7 * DAY_MS).toISOString(),
        }),
        makeRecord({
          id: mid(`eq-dist-neg-${k}`),
          text: `avoids legacy${k} cobalt${k} timber${k} archive${k} sigma${k}`,
          domain: 'daily',
          createdAt: new Date(BASE_NOW - 6 * DAY_MS).toISOString(),
        }),
      )
    }

    // 6. Attention, rot, and exempted records
    const attnReverify = makeRecord({
      id: mid('eq-attn-reverify'),
      text: '待复核的多来源综合结论',
      status: 'needs_reverify',
      domain: 'study',
      createdAt: new Date(BASE_NOW - 1 * DAY_MS).toISOString(),
    })
    const attnStale = makeRecord({
      id: mid('eq-attn-stale'),
      text: '疑似过期的部署域名记录',
      status: 'stale_suspect',
      domain: 'project',
      createdAt: new Date(BASE_NOW - 5 * DAY_MS).toISOString(),
    })
    const rotLow = makeRecord({
      id: mid('eq-rot-low'),
      text: '早年随口提过想学尤克里里指弹曲谱',
      domain: 'daily',
      createdAt: longIdleIso,
      lastUsedAt: longIdleIso,
      useCount: 0,
    })
    const rotSession = makeRecord({
      id: mid('eq-rot-session'),
      text: '临时会话记录的周末露营装备清单',
      domain: 'daily',
      scope: { kind: 'session', sessionId: SESSION_B },
      createdAt: staleSessionIso,
      lastUsedAt: staleSessionIso,
      useCount: 0,
    })
    const pinnedExempt = makeRecord({
      id: mid('eq-pinned-exempt'),
      text: '长期置顶的健康体检年度提醒习惯',
      domain: 'daily',
      createdAt: longIdleIso,
      lastUsedAt: longIdleIso,
      useCount: 0,
    })
    const masteredExempt = makeRecord({
      id: mid('eq-mastered-exempt'),
      text: '已掌握的傅里叶级数收敛判定题型',
      domain: 'study',
      mastery: 'mastered',
      createdAt: longIdleIso,
      lastUsedAt: longIdleIso,
      useCount: 0,
    })

    const records: MemoryRecord[] = [
      exactSecond,
      exactPinned,
      exactThird,
      exactAttachedNear,
      exactOtherScope,
      nearSlotB,
      nearSlotA,
      slotDupA,
      slotDupB,
      slotConflictGlobal,
      slotConflictWsOld,
      slotConflictWs,
      zhPolAff,
      zhPolNeg,
      enPolAff,
      enPolNeg,
      highJaccardPolAff,
      highJaccardPolNeg,
      entityPolAff,
      entityPolNeg,
      mixedPolA,
      mixedPolB,
      ...polarityDistractors,
      attnStale,
      attnReverify,
      rotLow,
      rotSession,
      pinnedExempt,
      masteredExempt,
    ]
    const preferences: MemoryPreference[] = [
      makePref(exactPinned.factId, true),
      makePref(pinnedExempt.factId, true),
    ]

    const report = inspectMemoryHealth({
      records,
      preferences,
      nowMs: BASE_NOW,
      maxDuplicates: 20,
      maxContradictions: 20,
      maxAttention: 20,
      maxRot: 20,
    })

    // Duplicates: 3 clusters (exact 4-member, near-duplicate 2-member, slot 2-member)
    expect(report.summary.duplicateClusterCount).toBe(3)
    expect(report.duplicates.map(c => ({
      key: c.key,
      canonicalId: c.canonicalId,
      memberIds: c.memberIds,
      reason: c.reason,
    }))).toEqual([
      {
        key: `dup:${exactPinned.id}`,
        canonicalId: exactPinned.id,
        memberIds: [exactPinned.id, exactSecond.id, exactAttachedNear.id, exactThird.id],
        reason: 'exact',
      },
      {
        key: `dup:${nearSlotA.id}`,
        canonicalId: nearSlotA.id,
        memberIds: [nearSlotA.id, nearSlotB.id],
        reason: 'near-duplicate',
      },
      {
        key: `dup:${slotDupB.id}`,
        canonicalId: slotDupB.id,
        memberIds: [slotDupB.id, slotDupA.id],
        reason: 'slot',
      },
    ])
    expect(report.duplicates[0]!.similarity).toBe(1)
    expect(report.duplicates[1]!.similarity).toBeGreaterThanOrEqual(0.72)
    expect(report.duplicates[2]!.similarity).toBeGreaterThanOrEqual(0.55)
    expect(report.duplicates[2]!.similarity).toBeLessThan(0.72)

    // Contradictions: 1 slot-conflict + 5 polarity-conflicts (ZH, EN, high-Jaccard EN, entity-only, mixed-polarity)
    expect(report.summary.contradictionCount).toBe(6)
    expect(report.contradictions.map(c => ({
      olderId: c.olderId,
      newerId: c.newerId,
      reason: c.reason,
    }))).toEqual([
      { olderId: slotConflictWsOld.id, newerId: slotConflictWs.id, reason: 'slot-conflict' },
      { olderId: enPolAff.id, newerId: enPolNeg.id, reason: 'polarity-conflict' },
      { olderId: entityPolAff.id, newerId: entityPolNeg.id, reason: 'polarity-conflict' },
      { olderId: highJaccardPolAff.id, newerId: highJaccardPolNeg.id, reason: 'polarity-conflict' },
      { olderId: mixedPolA.id, newerId: mixedPolB.id, reason: 'polarity-conflict' },
      { olderId: zhPolAff.id, newerId: zhPolNeg.id, reason: 'polarity-conflict' },
    ])
    expect(report.contradictions[0]!.signal).toBe('project:port:frontend')
    expect(report.contradictions[2]!.signal).toContain('kubernetes')

    // Attention & Rot
    expect(report.summary.attentionCount).toBe(2)
    expect(report.needsAttention.map(a => a.id)).toEqual([attnReverify.id, attnStale.id])
    expect(report.summary.rotCandidateCount).toBe(2)
    expect(report.rotCandidates.map(r => ({ id: r.id, reason: r.reason }))).toEqual([
      { id: rotLow.id, reason: 'low-retention' },
      { id: rotSession.id, reason: 'stale-session' },
    ])

    // Score & Grade:
    // 100 - min(30, 6*12) - min(25, 3*7) - min(25, 2*6) - min(20, 2*3)
    // = 100 - 30 - 21 - 12 - 6 = 31 => 'rot_risk'
    expect(report.summary.activeCount).toBe(records.length - 2)
    expect(report.score).toBe(31)
    expect(report.grade).toBe('rot_risk')

    // Input-order invariance for all detection results across reversed record order
    const reversedReport = inspectMemoryHealth({
      records: [...records].reverse(),
      preferences,
      nowMs: BASE_NOW,
      maxDuplicates: 20,
      maxContradictions: 20,
      maxAttention: 20,
      maxRot: 20,
    })
    expect(reversedReport.score).toBe(report.score)
    expect(reversedReport.grade).toBe(report.grade)
    expect(reversedReport.summary).toEqual(report.summary)
    expect(reversedReport.duplicates).toEqual(report.duplicates)
    expect(reversedReport.contradictions).toEqual(report.contradictions)
    expect(reversedReport.needsAttention).toEqual(report.needsAttention)
    expect(reversedReport.rotCandidates).toEqual(report.rotCandidates)
  })

  it('detects all injected defects accurately across 1,000 active memories in < 1500ms', () => {
    const records: MemoryRecord[] = []
    const domains = ['daily', 'project', 'study'] as const
    const prefixes = ['memo', 'note', 'fact', 'rule', 'hint', 'spec', 'plan', 'item'] as const

    // 1. 740 unique neutral memories in the SAME global + user_fact bucket (stresses duplicate inverted index)
    for (let i = 0; i < 740; i += 1) {
      const domain = domains[i % domains.length]!
      const pfx = prefixes[i % prefixes.length]!
      records.push(makeRecord({
        id: mid(`scale-neutral-${i}`),
        text: `record ${pfx}${i} shard${i} beacon${i} folio${i} token${i}`,
        domain,
        scope: { kind: 'global' },
        createdAt: new Date(BASE_NOW - ((i % 20) + 1) * DAY_MS).toISOString(),
      }))
    }

    // 2. 122 affirmative + 122 negative polarity records in the SAME user_fact + daily bucket (14,884 pairs > 64)
    //    Includes 1 shared cohort token per 20 items (jaccard = 1/11 < 0.32) to verify candidate rejection too.
    for (let i = 0; i < 122; i += 1) {
      const cohort = `cohort${i % 20}`
      records.push(makeRecord({
        id: mid(`scale-aff-${i}`),
        text: `prefers ${cohort} amber${i} cedar${i} prism${i} orbit${i} maple${i}`,
        domain: 'daily',
        scope: { kind: 'global' },
        createdAt: new Date(BASE_NOW - 10 * DAY_MS).toISOString(),
      }))
      records.push(makeRecord({
        id: mid(`scale-neg-${i}`),
        text: `avoids ${cohort} flint${i} ivory${i} vapor${i} slate${i} birch${i}`,
        domain: 'daily',
        scope: { kind: 'global' },
        createdAt: new Date(BASE_NOW - 5 * DAY_MS).toISOString(),
      }))
    }

    // 3. Inject 16 defect records at spread positions (total = 740 + 244 + 16 = 1,000 active memories)
    const injExactA = makeRecord({
      id: mid('inj-exact-a'),
      text: '用户喜欢在早晨喝手冲耶加雪菲咖啡',
      domain: 'daily',
      trustTier: 'T0_OWNER',
      createdAt: new Date(BASE_NOW - 15 * DAY_MS).toISOString(),
    })
    const injExactB = makeRecord({
      id: mid('inj-exact-b'),
      text: '我偏好在早晨喝手冲耶加雪菲咖啡。',
      domain: 'daily',
      trustTier: 'T1_CONFIRMED',
      createdAt: new Date(BASE_NOW - 3 * DAY_MS).toISOString(),
    })
    const injExactC = makeRecord({
      id: mid('inj-exact-c'),
      text: '用户喜欢在早晨喝手冲耶加雪菲咖啡！',
      domain: 'daily',
      trustTier: 'T2_CONSOLIDATED',
      createdAt: new Date(BASE_NOW - 2 * DAY_MS).toISOString(),
    })

    const injNearA = makeRecord({
      id: mid('inj-near-a'),
      text: 'Always run strict schema validation before writing migration snapshots',
      domain: 'project',
      trustTier: 'T0_OWNER',
      createdAt: new Date(BASE_NOW - 12 * DAY_MS).toISOString(),
    })
    const injNearB = makeRecord({
      id: mid('inj-near-b'),
      text: 'Always run strict schema validation before writing migration snapshots locally',
      domain: 'project',
      trustTier: 'T1_CONFIRMED',
      createdAt: new Date(BASE_NOW - 4 * DAY_MS).toISOString(),
    })

    const injSlotDupA = makeRecord({
      id: mid('inj-slot-dup-a'),
      text: '项目包管理器统一使用 pnpm',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_B },
      createdAt: new Date(BASE_NOW - 9 * DAY_MS).toISOString(),
    })
    const injSlotDupB = makeRecord({
      id: mid('inj-slot-dup-b'),
      text: '本项目统一使用 pnpm 作为包管理器',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_B },
      createdAt: new Date(BASE_NOW - 2 * DAY_MS).toISOString(),
    })

    const injSlotConfA = makeRecord({
      id: mid('inj-slot-conf-a'),
      text: '项目统一使用 pnpm 作为包管理器',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      createdAt: new Date(BASE_NOW - 14 * DAY_MS).toISOString(),
    })
    const injSlotConfB = makeRecord({
      id: mid('inj-slot-conf-b'),
      text: '项目统一使用 yarn 作为包管理器',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      createdAt: new Date(BASE_NOW - 1 * DAY_MS).toISOString(),
    })

    const injPolZhA = makeRecord({
      id: mid('inj-pol-zh-a'),
      text: '喜欢吃焦糖布丁甜点',
      domain: 'daily',
      createdAt: new Date(BASE_NOW - 18 * DAY_MS).toISOString(),
    })
    const injPolZhB = makeRecord({
      id: mid('inj-pol-zh-b'),
      text: '最近戒糖不吃焦糖布丁甜点了',
      domain: 'daily',
      createdAt: new Date(BASE_NOW - 2 * DAY_MS).toISOString(),
    })

    const injPolEnA = makeRecord({
      id: mid('inj-pol-en-a'),
      text: 'always use deterministic snapshots',
      domain: 'daily',
      createdAt: new Date(BASE_NOW - 16 * DAY_MS).toISOString(),
    })
    const injPolEnB = makeRecord({
      id: mid('inj-pol-en-b'),
      text: 'never use deterministic snapshots',
      domain: 'daily',
      createdAt: new Date(BASE_NOW - 1 * DAY_MS).toISOString(),
    })

    const injPolEntityA = makeRecord({
      id: mid('inj-pol-entity-a'),
      text: 'always maintain distributed inmemory caching clusters backed by redis replication',
      domain: 'daily',
      createdAt: new Date(BASE_NOW - 13 * DAY_MS).toISOString(),
    })
    const injPolEntityB = makeRecord({
      id: mid('inj-pol-entity-b'),
      text: 'avoid redis',
      domain: 'daily',
      createdAt: new Date(BASE_NOW - 2 * DAY_MS).toISOString(),
    })

    const injFillerLast = makeRecord({
      id: mid('scale-neutral-tail'),
      text: 'record sentinel999 zenith999 nebula999 canyon999',
      domain: 'study',
      createdAt: new Date(BASE_NOW - 1 * DAY_MS).toISOString(),
    })

    // Interleave injected records across start, middle, and end of the 1,000-record corpus
    records.splice(5, 0, injExactA, injPolZhA, injSlotConfA)
    records.splice(250, 0, injNearA, injPolEnA, injSlotDupA, injPolEntityA)
    records.splice(600, 0, injExactB, injSlotConfB, injPolZhB)
    records.push(injExactC, injNearB, injSlotDupB, injPolEnB, injPolEntityB, injFillerLast)

    expect(records).toHaveLength(1000)

    const startMs = performance.now()
    const report = inspectMemoryHealth({
      records,
      preferences: [],
      nowMs: BASE_NOW,
      maxDuplicates: 20,
      maxContradictions: 20,
    })
    const elapsedMs = performance.now() - startMs

    expect(report.summary.activeCount).toBe(1000)
    expect(elapsedMs).toBeLessThan(1500)

    // Exactly the 3 injected duplicate clusters
    expect(report.summary.duplicateClusterCount).toBe(3)
    expect(report.duplicates.map(c => ({
      canonicalId: c.canonicalId,
      memberIds: c.memberIds,
      reason: c.reason,
    }))).toEqual([
      {
        canonicalId: injExactA.id,
        memberIds: [injExactA.id, injExactB.id, injExactC.id],
        reason: 'exact',
      },
      {
        canonicalId: injNearA.id,
        memberIds: [injNearA.id, injNearB.id],
        reason: 'near-duplicate',
      },
      {
        canonicalId: injSlotDupB.id,
        memberIds: [injSlotDupB.id, injSlotDupA.id],
        reason: 'slot',
      },
    ])

    // Exactly the 4 injected contradictions (1 slot-conflict + 3 polarity-conflicts)
    expect(report.summary.contradictionCount).toBe(4)
    expect(report.contradictions.map(c => ({
      olderId: c.olderId,
      newerId: c.newerId,
      reason: c.reason,
    }))).toEqual([
      { olderId: injSlotConfA.id, newerId: injSlotConfB.id, reason: 'slot-conflict' },
      { olderId: injPolEnA.id, newerId: injPolEnB.id, reason: 'polarity-conflict' },
      { olderId: injPolEntityA.id, newerId: injPolEntityB.id, reason: 'polarity-conflict' },
      { olderId: injPolZhA.id, newerId: injPolZhB.id, reason: 'polarity-conflict' },
    ])
  })
})
