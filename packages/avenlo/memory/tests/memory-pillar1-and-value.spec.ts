import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { createBM25ScoredIndex } from '../src/bm25.ts'
import { shouldConcatPriorUserTurns, shouldDropWeakNonPersonalRecall } from '../src/index-prestep-hook.ts'
import { recallOwnerGlobalMemories, type OwnerGlobalRecallStore } from '../src/owner-global-recall.ts'
import { budgetDynamicPreStepBlocks } from '../src/prestep-token-budget.ts'
import { MemoryRuntimeDb } from '../src/runtime-db.ts'
import {
  computeStableContextParts,
  renderCoreContextFromRecords,
  renderRelevantContextDetailedFromHits,
} from '../src/store-context.ts'
import { MAX_STAGE1_TOPIC_BOOST, rerankWithExactTopicAndMemrl } from '../src/store-recall-bm25.ts'
import { MemoryUsageTracker } from '../src/store-usage.ts'
import type { MemoryId, MemoryPreference, MemoryRecord } from '../src/types.ts'

const DAY_MS = 86_400_000
const BASE_ISO = '2026-10-01T00:00:00.000Z'
const BASE_MS = Date.parse(BASE_ISO)
const ORIGIN_SESSION = SessionId('sess-pillar1-origin')
const READER_SESSION = SessionId('sess-pillar1-reader')
const WORKSPACE_A = WorkspaceId('ws-pillar1-a')

const mid = (raw: string): MemoryId => brandString<MemoryId>(raw)

function makeRecord(id: string, text: string, overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  const memId = mid(id)
  return {
    id: memId,
    factId: mid(`fact-${id}`),
    text,
    category: 'user_fact',
    scope: { kind: 'global' },
    status: 'active',
    createdAt: BASE_ISO,
    lastUsedAt: BASE_ISO,
    useCount: 1,
    approvedBy: 'direct',
    source: { sessionId: ORIGIN_SESSION, seqs: [1], detail: 'test', nature: 'reported' },
    ...overrides,
  }
}

const cleanups: (() => void)[] = []

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.()
  }
})

describe('Pillar-1 retrieval/ranking/abstention & Pillar-5 utility decay/core feedback', () => {
  it('matches multi-char Han synonyms (dp <-> 动态规划) in both directions in BM25', () => {
    const docs = [
      { id: 'han-doc', content: '背包问题可以用动态规划转移方程求解' },
      { id: 'abbr-doc', content: 'Solve knapsack with dp state transition table' },
      { id: 'noise-doc', content: '今天中午准备去吃牛肉拉面' },
    ]
    const search = createBM25ScoredIndex(docs)

    const byAbbr = search('dp')
    expect(byAbbr.map(r => r.document.id)).toContain('han-doc')
    expect(byAbbr.map(r => r.document.id)).toContain('abbr-doc')
    expect(byAbbr.map(r => r.document.id)).not.toContain('noise-doc')

    const byHan = search('动态规划')
    expect(byHan.map(r => r.document.id)).toContain('han-doc')
    expect(byHan.map(r => r.document.id)).toContain('abbr-doc')
    expect(byHan.map(r => r.document.id)).not.toContain('noise-doc')
  })

  it('filters stopwords/substrings, supports CJK bigrams, and caps topicBoost in rerankWithExactTopicAndMemrl', () => {
    const tracker = new MemoryUsageTracker()

    // Stopword "to" must NOT match substring inside topic "storage"
    const recStorage = makeRecord('r-storage', 'object cache config', { topic: 'storage' })
    const recPlain = makeRecord('r-plain', 'object cache config')
    const stopwordReranked = rerankWithExactTopicAndMemrl(
      [
        { record: recPlain, baseScore: 2.0 },
        { record: recStorage, baseScore: 2.0 },
      ],
      'how to check config',
      tracker,
      BASE_MS,
    )
    expect(stopwordReranked[0]?.score).toBe(stopwordReranked[1]?.score)

    // Chinese query must boost matching CJK topic/tags via bigram matching
    const recMath = makeRecord('r-math', '换元法容易漏掉绝对值', { topic: '高数与微积分', tags: ['错题'] })
    const recOther = makeRecord('r-other', '换元法容易漏掉绝对值', { topic: '日常随笔' })
    const cjkReranked = rerankWithExactTopicAndMemrl(
      [
        { record: recOther, baseScore: 2.0 },
        { record: recMath, baseScore: 2.0 },
      ],
      '高数错题怎么复习',
      tracker,
      BASE_MS,
    )
    expect(cjkReranked[0]?.record.id).toBe(recMath.id)
    expect((cjkReranked[0]?.score ?? 0) - (cjkReranked[1]?.score ?? 0)).toBeGreaterThan(0.1)

    // Multi-term topicBoost must be capped at MAX_STAGE1_TOPIC_BOOST (0.30)
    const recManyTags = makeRecord('r-tags', 'generic note', {
      topic: 'alpha beta gamma delta epsilon',
      tags: ['zeta', 'eta', 'theta'],
    })
    const recBaseline = makeRecord('r-base', 'generic note')
    const cappedReranked = rerankWithExactTopicAndMemrl(
      [
        { record: recBaseline, baseScore: 2.0 },
        { record: recManyTags, baseScore: 2.0 },
      ],
      'alpha beta gamma delta epsilon zeta eta theta',
      tracker,
      BASE_MS,
    )
    const topBoostRatio = ((cappedReranked[0]?.score ?? 0) - 2.0) / 2.0
    expect(topBoostRatio).toBeLessThanOrEqual(MAX_STAGE1_TOPIC_BOOST + 1e-6)
  })

  it('pre-computes topEligibleLexicalScore as Math.max across eligible hits before noise cutoff and normalization', () => {
    const pinnedLowLex = makeRecord('pinned-low', '低词法但高偏置置顶记忆条目一')
    const unpinnedHighLex = makeRecord('unpinned-high', '高词法精确命中主记录条目二')
    const weakTail = makeRecord('weak-tail', '应该被最大词法分比例过滤掉的弱尾条目三')

    const result = renderRelevantContextDetailedFromHits({
      sessionId: READER_SESSION,
      visible: new Set(),
      effective: [pinnedLowLex, unpinnedHighLex, weakTail],
      preferences: new Map([[pinnedLowLex.factId, { factId: pinnedLowLex.factId, pinned: true, importance: 5, updatedAt: BASE_ISO }]]),
      // score-sorted: pinnedLowLex appears first with higher boosted score (6.0),
      // but unpinnedHighLex has higher raw lexicalScore (5.0 vs 2.2).
      // With lexicalNoiseRatio = 0.4, minEligibleLexical = max(0.35, 5.0 * 0.4) = 2.0,
      // so weakTail (1.5) MUST be filtered out (previously 2.2 * 0.4 = 0.88 let it leak in!).
      scoredHits: [
        { id: pinnedLowLex.id, score: 6.0, lexicalScore: 2.2 },
        { id: unpinnedHighLex.id, score: 5.0, lexicalScore: 5.0 },
        { id: weakTail.id, score: 1.5, lexicalScore: 1.5 },
      ],
      expandWithPpr: () => new Map(),
      effectiveEbbinghausScore: () => 1,
      beliefMultiplierOf: () => 1,
      lexicalNoiseRatio: 0.4,
      pprMinScore: 0.2,
      excludeIds: new Set(),
      budget: 2048,
      limit: 5,
      now: BASE_MS,
    })

    expect(result.topRawLexicalScore).toBe(5.0)
    expect(result.ids).toContain(unpinnedHighLex.id)
    expect(result.ids).toContain(pinnedLowLex.id)
    expect(result.ids).not.toContain(weakTail.id)
    expect(result.ids[0]).toBe(unpinnedHighLex.id)
  })

  it('persists last_utility_update_at across restart without resetting 30-day decay on passive reads', () => {
    const dir = mkdtempSync(join(tmpdir(), 'avenlo-pillar5-utility-'))
    const runtimeDb = new MemoryRuntimeDb(dir)
    cleanups.push(() => {
      runtimeDb.close()
      rmSync(dir, { recursive: true, force: true })
    })

    const id = mid('card-decay-30d')
    const rec = makeRecord('card-decay-30d', '持久化效用衰减测试条目')
    const oldIso = new Date(BASE_MS - 30 * DAY_MS).toISOString()
    const nowIso = new Date(BASE_MS).toISOString()

    // Simulate feedback recorded 30 days ago
    const tracker = new MemoryUsageTracker()
    tracker.recordRetrievalFeedback(runtimeDb, { kind: 'hit_helpful', recordIds: [id], at: oldIso })
    tracker.recordRetrievalFeedback(runtimeDb, { kind: 'hit_helpful', recordIds: [id], at: oldIso })
    tracker.recordRetrievalFeedback(runtimeDb, { kind: 'hit_helpful', recordIds: [id], at: oldIso })
    tracker.recordRetrievalFeedback(runtimeDb, { kind: 'hit_helpful', recordIds: [id], at: oldIso })
    expect(tracker.utilityScoreOf(id)).toBe(2.0)

    // Passive retrieval read at nowIso MUST update lastRetrievedAt but NOT reset lastUtilityUpdateAt
    tracker.recordDerivedUsage(runtimeDb, [rec], nowIso)
    const persistedRow = runtimeDb.loadRetrievalStats([id]).get(id)
    expect(persistedRow?.lastRetrievedAt).toBe(nowIso)
    expect(persistedRow?.lastUtilityUpdateAt).toBe(oldIso)

    // Rehydrate fresh tracker (simulating process restart)
    const restarted = new MemoryUsageTracker()
    restarted.hydrateFromRuntimeDb(runtimeDb)
    expect(restarted.utilityScoreOf(id)).toBe(2.0)
    // After 30 days (1 half-life), decayed score should be ~1.0 (NOT reset to 2.0 by passive read!)
    const decayed = restarted.utilityScoreOf(id, BASE_MS)
    expect(decayed).toBeGreaterThan(0.95)
    expect(decayed).toBeLessThan(1.05)
  })

  it('gates priorUserTexts concatenation on anaphora/ellipsis and drops weak non-personal single-bigram noise', () => {
    // Personal-fact queries never concatenate Turn-1
    expect(shouldConcatPriorUserTurns('我住在哪个城市？', 2)).toBe(false)
    expect(shouldConcatPriorUserTurns('我叫什么名字', 2)).toBe(false)
    // Long standalone queries without anaphora never concatenate Turn-1
    expect(shouldConcatPriorUserTurns('帮我排查一下 React 项目的打包性能瓶颈和依赖冲突', 2)).toBe(false)
    // Anaphora or short non-personal ellipsis DO concatenate prior context
    expect(shouldConcatPriorUserTurns('那它为什么还是报错？', 1)).toBe(true)
    expect(shouldConcatPriorUserTurns('换成另一个方案试试', 1)).toBe(true)
    expect(shouldConcatPriorUserTurns('怎么优化？', 1)).toBe(true)
    expect(shouldConcatPriorUserTurns('它怎么修', 0)).toBe(false)

    // Weak non-personal single-bigram collision ("开发票" vs "React 开发") is dropped
    const reactRec = makeRecord('react-dev', '项目使用 React 开发后台管理前端页面')
    expect(shouldDropWeakNonPersonalRecall({
      latestUserText: '请问公司报销怎么开发票',
      shouldAskPersonalFact: false,
      topRawLexicalScore: 0.65,
      directHits: [reactRec],
    })).toBe(true)

    // Exact structured entity overlap ("React") is preserved even when lexical score is moderate
    expect(shouldDropWeakNonPersonalRecall({
      latestUserText: 'React 页面渲染卡顿怎么办',
      shouldAskPersonalFact: false,
      topRawLexicalScore: 0.65,
      directHits: [reactRec],
    })).toBe(false)

    // Strong semantic score (>= 0.45) is preserved
    expect(shouldDropWeakNonPersonalRecall({
      latestUserText: '请问公司报销怎么开发票',
      shouldAskPersonalFact: false,
      topRawLexicalScore: 0.2,
      topSemanticScore: 0.72,
      directHits: [reactRec],
    })).toBe(false)

    // Safety constraint hub hit (dining/allergy) is preserved even with low lexical score
    const allergyRec = makeRecord('allergy', '用户对花生和坚果严重过敏', { reusableKind: 'constraint' })
    expect(shouldDropWeakNonPersonalRecall({
      latestUserText: '今晚请客聚餐点什么菜',
      shouldAskPersonalFact: false,
      topRawLexicalScore: 0.5,
      directHits: [allergyRec],
    })).toBe(false)
  })

  it('circuit-breaks strongly refuted non-pinned records from <core_memory> while keeping pinned and healthy records', () => {
    const refutedByCount = makeRecord('refuted-count', '过时的构建假设：项目还在用 Gulp 打包', {
      beliefState: { confidence: 0.3333, supportingEvidence: 0, refutingEvidence: 2 },
    })
    const refutedByMult = makeRecord('refuted-mult', '低置信信念记录：旧接口需要手动刷新 Token', {
      beliefState: { confidence: 0.12, supportingEvidence: 0, refutingEvidence: 1 },
    })
    const pinnedRefuted = makeRecord('pinned-refuted', '用户置顶保留的重要规则记录', {
      beliefState: { confidence: 0.2, supportingEvidence: 0, refutingEvidence: 4 },
    })
    const healthy = makeRecord('healthy', '项目统一使用 pnpm 和 Vitest 运行测试', {
      beliefState: { confidence: 0.75, supportingEvidence: 4, refutingEvidence: 0 },
    })
    const prefs: MemoryPreference[] = [
      { factId: pinnedRefuted.factId, pinned: true, importance: 5, updatedAt: BASE_ISO },
    ]

    const rendered = renderCoreContextFromRecords({
      approvedRecords: [refutedByCount, refutedByMult, pinnedRefuted, healthy],
      preferences: prefs,
      maxBytesCap: 4096,
      sessionId: READER_SESSION,
      visible: new Set(),
      now: BASE_MS,
    })

    expect(rendered.ids.has(refutedByCount.id)).toBe(false)
    expect(rendered.ids.has(refutedByMult.id)).toBe(false)
    expect(rendered.ids.has(pinnedRefuted.id)).toBe(true)
    expect(rendered.ids.has(healthy.id)).toBe(true)
  })

  it('preserves epistemic safety gates ahead of studyDueBlock and recalledBlock tail under tight token budget', () => {
    const recalledLines = Array.from({ length: 12 }, (_, i) =>
      `- 第 ${String(i + 1)} 条较长的背景召回记忆内容，用于撑满动态注入令牌预算窗口并测试尾部裁剪行为`,
    )
    const recalledBlock = `<recalled_memory>\n${recalledLines.join('\n')}\n</recalled_memory>`
    const studyDueBlock = '<study_review_due>\n- 高数微积分换元法到期复习题一\n- 线代特征值到期复习题二\n</study_review_due>'
    const clarifyBlock = '<memory_conflict_clarify>\n检索到两条冲突记忆，请先向用户确认现状。\n</memory_conflict_clarify>'
    const reminderBlock = '<prospective_reminder>\n1. [topic_mention/once] 普通前瞻提醒事项\n</prospective_reminder>'
    const v3Block = `${reminderBlock}\n${clarifyBlock}`

    const budgeted = budgetDynamicPreStepBlocks({
      coreUpdateBlock: '',
      recalledBlock,
      studyDueBlock,
      v3Block,
      maxTurnTokens: 260,
    })

    expect(budgeted.trimmed).toBe(true)
    expect(budgeted.totalTokens).toBeLessThanOrEqual(260)
    expect(budgeted.v3Block).toContain('<memory_conflict_clarify>')
  })

  it('prevents workspace/session records from starving recallOwnerGlobalMemories and runs fallback match without options', () => {
    const workspaceNoise = Array.from({ length: 30 }, (_, i) =>
      makeRecord(`ws-${String(i)}`, `工作区噪声记录 ${String(i)} 咖啡配置`, {
        scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      }),
    )
    const globalTarget = makeRecord('global-coffee', '主人平时最喜欢喝冰美式咖啡', {
      scope: { kind: 'global' },
    })
    const globalOther = makeRecord('global-other', '主人每周三晚上去游泳', {
      scope: { kind: 'global' },
    })

    const mockStore: OwnerGlobalRecallStore = {
      syncIfStaleOnDiskSyncReadOnly: () => false,
      search: (_q, _cat, limit = 20) => workspaceNoise.slice(0, limit),
      listApprovedByPriority: (_view, limit = 50) => [...workspaceNoise, globalOther, globalTarget].slice(0, limit),
    }

    const recalled = recallOwnerGlobalMemories(mockStore, '美式咖啡', 1)
    expect(recalled).toHaveLength(1)
    expect(recalled[0]?.id).toBe(globalTarget.id)
  })

  it('tracks keptInvalidationIds accurately when invalidationBlock is truncated under tight budget and prevents stable-context double-drop', () => {
    const invIds = [mid('inv-1'), mid('inv-2'), mid('inv-3'), mid('inv-4')] as const
    const invalidationBlock = '<memory_invalidation>\n以下先前注入 <core_memory> 的条目已被撤销或更正，请勿继续沿用：'
      + `${invIds.map((id, i) => `${id}(已更正为：「第 ${String(i + 1)} 条非常长的新版本说明用于撑满单轮动态预算」)`).join('；')}\n</memory_invalidation>`
    const budgeted = budgetDynamicPreStepBlocks<MemoryId>({
      invalidationBlock,
      invalidationIds: invIds,
      coreUpdateBlock: '',
      recalledBlock: '',
      maxTurnTokens: 110,
    })
    expect(budgeted.trimmed).toBe(true)
    expect(budgeted.keptInvalidationIds.length).toBeGreaterThan(0)
    expect(budgeted.keptInvalidationIds.length).toBeLessThan(invIds.length)
    for (const keptId of budgeted.keptInvalidationIds) {
      expect(budgeted.invalidationBlock).toContain(keptId)
    }

    // P1-2: a fact present in both core and recent that only fits under full maxBytes (not reserved core budget)
    // must survive in at least one of <recent_memory> or <core_memory>, never dropped from both!
    const coreA = makeRecord('core-a', '核心偏好甲：平时习惯在咖啡里加一点燕麦奶并且不加糖浆')
    const coreB = makeRecord('core-b', '核心偏好乙：周末经常去西湖边骑行二十公里并记录心率')
    const stable = computeStableContextParts({
      maxBytes: 420,
      renderCore: budget => renderCoreContextFromRecords({
        approvedRecords: [coreA, coreB],
        preferences: [],
        sessionId: READER_SESSION,
        visible: new Set<number>(),
        maxBytesCap: budget,
      }),
      renderRecent: (_budget, excludeTexts) => {
        const lines = [coreA.text, coreB.text].filter(text => !excludeTexts?.has(text))
        return lines.length > 0 ? `<recent_memory>\n${lines.map(l => `- ${l}`).join('\n')}\n</recent_memory>` : ''
      },
    })
    expect(stable.text).toContain('核心偏好甲')
    expect(stable.text).toContain('核心偏好乙')
  })
})
