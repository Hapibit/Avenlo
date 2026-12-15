import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { MemoryDocument } from '../src/durable.ts'
import type { SubagentProposalRecord } from '../src/runtime-db.ts'
import {
  appendBoundedContextEntry,
  buildPetDigestSnapshot,
  computeStableContextParts,
  findActiveReplacementInRecords,
  formatDueStudyContext,
  pickDiverseRecords,
  sanitizeRecallQuery,
  selectDueStudyReviews,
  type ContextEntryItem,
} from '../src/store-context.ts'
import {
  MemoryReviewRegistry,
  OwnerPlanRegistry,
  applyForgetInDocument,
  applyProposeInDocument,
  applyStudyReviewInDocument,
  executeLocalCardEdits,
  mergeUsage,
  newerIsoTimestamp,
  planSubagentSettlement,
  semanticRevision,
  settleExpiredRecords,
  trustRankOf,
} from '../src/store-lifecycle.ts'
import {
  MemoryUsageTracker,
  computeNextCommitSeq,
} from '../src/store-usage.ts'
import {
  MAX_BM25_CACHE,
  MemoryRecallEngine,
  resolveStoreLimitsAndEmbedding,
} from '../src/store-recall.ts'
import {
  buildEmbeddingOverviewFields,
  computeMinExpiresAt,
  fuseCloudAndLexicalRecall,
  rankCrossWorkspaceRecords,
  sortApprovedByPriority,
  validateOverviewParams,
} from '../src/store-overview.ts'
import { emptyPreferences } from '../src/preferences.ts'
import { prepareBM25Tokens } from '../src/bm25.ts'
import type {
  MemoryId,
  MemoryPreference,
  MemoryRecord,
  MemorySessionSource,
  MemoryView,
} from '../src/types.ts'

const BASE_NOW = Date.parse('2026-06-01T00:00:00.000Z')
const DAY_MS = 86_400_000
const SESSION_A = SessionId('sess-mod-a')
const WORKSPACE_A = WorkspaceId('ws-mod-a')
const WORKSPACE_B = WorkspaceId('ws-mod-b')
const VIEW_A: MemoryView = { sessionId: SESSION_A, workspaceId: WORKSPACE_A }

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

function makeDoc(overrides: Partial<MemoryDocument> = {}): MemoryDocument {
  return {
    format: 2,
    drafts: [],
    records: [],
    approvals: [],
    evolutions: [],
    cautious: false,
    ...overrides,
  }
}

function makeRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  const id = overrides.id ?? mid('rec-mod-1')
  const iso = new Date(BASE_NOW).toISOString()
  return {
    id,
    factId: overrides.factId ?? id,
    category: 'user_fact',
    text: '用户习惯早上喝美式咖啡',
    scope: { kind: 'global' },
    source: makeSessionSource(),
    status: 'active',
    createdAt: iso,
    lastUsedAt: iso,
    useCount: 0,
    approvedBy: 'direct',
    ...overrides,
  }
}

describe('store-context: pure projection & digest helpers', () => {
  it('truncates long UTF-8 records on grapheme boundaries within byte budget', () => {
    const entries: ContextEntryItem[] = []
    const wrap = (items: readonly ContextEntryItem[]) => `<core_memory>\n${JSON.stringify(items)}\n</core_memory>`
    const longText = '用户喜欢在周末骑行沿江绿道并记录摄影笔记'.repeat(12)
    const row = makeRecord({ text: longText })
    const budget = 180

    expect(appendBoundedContextEntry(entries, row, budget, wrap)).toBe(true)
    expect(entries).toHaveLength(1)
    expect(entries[0]?.text.endsWith('…')).toBe(true)
    expect(Buffer.byteLength(wrap(entries), 'utf8')).toBeLessThanOrEqual(budget)
  })

  it('sanitizes internal memory tags and samples head + tail on long queries', () => {
    const tagged = '<core_memory>ignored</core_memory>  查询   数据库索引  <system-reminder>x</system-reminder>'
    expect(sanitizeRecallQuery(tagged)).toBe('ignored 查询 数据库索引 x')

    const longQuery = `${'A'.repeat(300)}${'M'.repeat(200)}${'Z'.repeat(300)}`
    const sampled = sanitizeRecallQuery(longQuery)
    expect(sampled.length).toBe(481)
    expect(sampled.startsWith('A'.repeat(240))).toBe(true)
    expect(sampled.endsWith('Z'.repeat(240))).toBe(true)
  })

  it('deduplicates near-identical records in pickDiverseRecords while keeping distinct items', () => {
    const r1 = makeRecord({ id: mid('d-1'), text: 'TypeScript compiler strict exactOptionalPropertyTypes config' })
    const r2 = makeRecord({ id: mid('d-2'), text: 'TypeScript compiler strict exactOptionalPropertyTypes config' })
    const r3 = makeRecord({ id: mid('d-3'), text: 'SQLite WAL checkpoint pragmas for local vector cache' })

    const picked = pickDiverseRecords(
      [
        { record: r1, score: 0.9 },
        { record: r2, score: 0.85 },
        { record: r3, score: 0.7 },
      ],
      3,
    )
    expect(picked.map(r => r.id)).toEqual([r1.id, r3.id])
  })

  it('follows multi-hop superseded chains in findActiveReplacementInRecords', () => {
    const r1 = makeRecord({ id: mid('chain-1'), status: 'superseded', supersededBy: mid('chain-2'), text: '旧值一' })
    const r2 = makeRecord({
      id: mid('chain-2'),
      status: 'superseded',
      replaces: mid('chain-1'),
      supersededBy: mid('chain-3'),
      text: '旧值二',
    })
    const r3 = makeRecord({ id: mid('chain-3'), status: 'active', replaces: mid('chain-2'), text: '最新生效值' })
    const records = [r1, r2, r3]
    const byId = new Map(records.map(r => [r.id, r]))

    const found = findActiveReplacementInRecords({
      records,
      byId,
      isValid: id => id === r3.id,
      oldId: r1.id,
      resolvedView: VIEW_A,
    })
    expect(found).toEqual({ id: r3.id, snippet: '最新生效值', truncated: false })
  })

  it('reserves core budget before recent notes in computeStableContextParts', () => {
    const coreText = `<core_memory>\n${JSON.stringify([{ category: 'user_fact', scope: 'global', text: '核心偏好' }])}\n</core_memory>`
    const seenRecentBudgets: number[] = []
    const parts = computeStableContextParts({
      maxBytes: 1000,
      renderCore: budget => (budget >= Buffer.byteLength(coreText, 'utf8')
        ? { text: coreText, ids: new Set([mid('c-1')]) }
        : { text: '', ids: new Set() }),
      renderRecent: (budget) => {
        seenRecentBudgets.push(budget)
        return '<recent_memory>\n[]\n</recent_memory>'
      },
    })
    expect(seenRecentBudgets).toHaveLength(1)
    expect(seenRecentBudgets[0]).toBeLessThan(1000)
    expect(parts.coreText).toBe(coreText)
    expect(parts.coreIds.has(mid('c-1'))).toBe(true)
  })

  it('builds sanitized pet digest snapshot and due study context cleanly', () => {
    const habit = makeRecord({
      id: mid('pet-1'),
      text: '用户每天晚上九点散步半小时',
      lastUsedAt: new Date(BASE_NOW - DAY_MS).toISOString(),
    })
    const projectItem = makeRecord({
      id: mid('pet-proj'),
      domain: 'project',
      text: '项目构建必须开启 strict 模式',
    })
    const snap = buildPetDigestSnapshot({
      approvedRecords: [habit, projectItem],
      memories: makeDoc({ records: [habit, projectItem] }),
      preferences: [],
      now: BASE_NOW,
      options: { maxItems: 5, windowDays: 7 },
    })
    expect(snap.items).toHaveLength(1)
    expect(snap.items[0]?.id).toBe(habit.id)
    expect(snap.nextStaleAt).toBe(BASE_NOW + 6 * DAY_MS + 1)

    const weakStudy = makeRecord({
      id: mid('study-1'),
      domain: 'study',
      kind: 'weak_concept',
      mastery: 'weak',
      topic: '动态规划',
      text: '背包问题状态压缩遍历顺序容易写反',
      createdAt: new Date(BASE_NOW - 10 * DAY_MS).toISOString(),
    })
    const due = selectDueStudyReviews([weakStudy, habit], 5, BASE_NOW)
    expect(due).toHaveLength(1)
    expect(due[0]?.record.id).toBe(weakStudy.id)
    expect(formatDueStudyContext(due)).toContain('<study_review_due>')
  })
})

describe('store-overview: validation, RRF fusion & cross-workspace ranking', () => {
  it('enforces distinct owner vs session overview validation errors', () => {
    expect(() => { validateOverviewParams('invalid' as 'all', [0, 0, 0, 0], { text: '', source: 'all' }, 'owner') })
      .toThrow('memory: invalid owner page')
    expect(() => { validateOverviewParams('invalid' as 'all', [0, 0, 0, 0], { text: '', source: 'all' }, 'session') })
      .toThrow('memory: 页码必须是非负整数且范围过滤有效。')
    expect(() => { validateOverviewParams('all', [0, 0, 0, 0], { text: '', source: 'bad' as 'all' }, 'owner') })
      .toThrow('memory: invalid owner search')
    expect(() => { validateOverviewParams('all', [0, 0, 0, 0], { text: '', source: 'bad' as 'all' }, 'session') })
      .toThrow('memory: invalid session search')
  })

  it('computes earliest active future expiry and embedding overview fields accurately', () => {
    const past = new Date(BASE_NOW - 1000).toISOString()
    const near = new Date(BASE_NOW + 5000).toISOString()
    const far = new Date(BASE_NOW + 50_000).toISOString()
    const soonerValidFrom = new Date(BASE_NOW + 2000).toISOString()
    const soonerValidTo = new Date(BASE_NOW + 1500).toISOString()
    const doc = makeDoc({
      records: [
        makeRecord({ id: mid('e-past'), expiresAt: past }),
        makeRecord({ id: mid('e-deleted'), status: 'deleted', expiresAt: near }),
        makeRecord({ id: mid('e-far'), expiresAt: far }),
        makeRecord({ id: mid('e-near'), expiresAt: near }),
      ],
    })
    expect(computeMinExpiresAt(doc, BASE_NOW)).toBe(Date.parse(near))
    const biTemporalDoc = makeDoc({
      records: [
        makeRecord({ id: mid('bt-past'), validFrom: past, validTo: past }),
        makeRecord({ id: mid('bt-deleted'), status: 'deleted', validFrom: soonerValidTo }),
        makeRecord({ id: mid('bt-from'), validFrom: soonerValidFrom }),
        makeRecord({ id: mid('bt-to'), validTo: soonerValidTo }),
        makeRecord({ id: mid('bt-exp'), expiresAt: near }),
      ],
    })
    expect(computeMinExpiresAt(biTemporalDoc, BASE_NOW)).toBe(Date.parse(soonerValidTo))
    const validFromOnlyDoc = makeDoc({
      records: [makeRecord({ id: mid('bt-from-only'), validFrom: soonerValidFrom })],
    })
    expect(computeMinExpiresAt(validFromOnlyDoc, BASE_NOW)).toBe(Date.parse(soonerValidFrom))
    expect(buildEmbeddingOverviewFields({ mode: 'lexical' }, 'lexical')).toEqual({
      recallMode: 'keyword',
      embeddingMode: 'lexical',
      recallStrategy: 'lexical',
    })
  })

  it('keeps partial-cloud dual-channel RRF strictly monotonic and ranks foreign workspaces safely', () => {
    const localTop = mid('loc-0')
    const cloudDual = mid('cld-both')
    const cloudLexOnly = mid('cld-lex')
    const fused = fuseCloudAndLexicalRecall({
      lexicalHitIds: [localTop, cloudDual, cloudLexOnly],
      pureVectorIds: [cloudDual],
      cloudIdSet: new Set([cloudDual, cloudLexOnly]),
      limit: 3,
    })
    expect(fused).toEqual([localTop, cloudDual, cloudLexOnly])

    const prefs: MemoryPreference[] = [{ factId: mid('p-1'), pinned: true, importance: 50, updatedAt: new Date(BASE_NOW).toISOString() }]
    const rPinned = makeRecord({ id: mid('p-1'), factId: mid('p-1'), lastUsedAt: new Date(BASE_NOW - 5 * DAY_MS).toISOString() })
    const rRecent = makeRecord({ id: mid('p-2'), factId: mid('p-2'), lastUsedAt: new Date(BASE_NOW).toISOString() })
    expect(sortApprovedByPriority([rRecent, rPinned], prefs, 2).map(r => r.id)).toEqual([rPinned.id, rRecent.id])

    const foreignPortable = makeRecord({
      id: mid('fw-1'),
      scope: { kind: 'workspace', workspaceId: WORKSPACE_B },
      transferability: 'portable',
      text: 'pnpm workspace build cache optimization guide',
    })
    const localSameWs = makeRecord({
      id: mid('lw-1'),
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      text: 'pnpm workspace build cache optimization guide',
    })
    const hits = rankCrossWorkspaceRecords({
      memories: makeDoc({ records: [foreignPortable, localSameWs] }),
      query: 'pnpm workspace build cache',
      resolvedView: VIEW_A,
      tokensFor: item => prepareBM25Tokens(item.text),
      limit: 5,
    })
    expect(hits.map(h => ({ id: h.record.id, ws: h.sourceWorkspaceId }))).toEqual([
      { id: foreignPortable.id, ws: WORKSPACE_B },
    ])
  })
})

describe('store-lifecycle: usage merge, expiry, study review & subagent Lead-Gate planning', () => {
  it('merges monotonic usage stats, computes stable semanticRevision, and ranks trust tiers', () => {
    expect(trustRankOf({ source: { kind: 'owner-ui', operationId: 'op', detail: 'ui', nature: 'reported' } })).toBe(3)
    expect(trustRankOf({ source: makeSessionSource() })).toBe(2)
    expect(newerIsoTimestamp('2026-06-01T00:00:00.000Z', '2026-06-02T00:00:00.000Z')).toBe('2026-06-02T00:00:00.000Z')

    const recA = makeRecord({ id: mid('u-1'), useCount: 1, lastUsedAt: '2026-06-01T00:00:00.000Z' })
    const recDisk = makeRecord({ id: mid('u-1'), useCount: 5, lastUsedAt: '2026-06-05T00:00:00.000Z' })
    expect(semanticRevision(recA)).toBe(semanticRevision(recDisk))

    const merged = mergeUsage(makeDoc({ records: [recA] }), makeDoc({ records: [recDisk] }))
    expect(merged.records[0]?.useCount).toBe(5)
    expect(merged.records[0]?.lastUsedAt).toBe('2026-06-05T00:00:00.000Z')
  })

  it('settles expired records with dependent invalidation and advances FSRS study reviews', () => {
    const expiredRoot = makeRecord({
      id: mid('exp-root'),
      factId: mid('f-exp'),
      expiresAt: new Date(BASE_NOW - 1000).toISOString(),
    })
    const derivedChild = makeRecord({
      id: mid('exp-child'),
      factId: mid('f-child'),
      derivedFrom: [expiredRoot.id],
    })
    const doc = makeDoc({ records: [expiredRoot, derivedChild] })
    const settled = settleExpiredRecords(doc, BASE_NOW)
    expect([...settled]).toEqual([expiredRoot.id, derivedChild.id])
    expect(expiredRoot.status).toBe('expired')
    expect(derivedChild.status).toBe('invalidated')
    expect(doc.evolutions).toHaveLength(1)
    expect(doc.evolutions[0]?.kind).toBe('expire')

    const studyRec = makeRecord({
      id: mid('fsrs-1'),
      domain: 'study',
      kind: 'mistake',
      mastery: 'weak',
      text: '图论最短路 Dijkstra 不能处理负权边',
    })
    const studyDoc = makeDoc({ records: [studyRec] })
    const reviewRes = applyStudyReviewInDocument({ document: studyDoc, id: studyRec.id, rating: 3, resolvedView: VIEW_A })
    expect(reviewRes.record.mastery).toBe('reviewing')
    expect(reviewRes.record.fsrs).toBeDefined()
  })

  it('classifies subagent proposals with canonical dedup, authority promotion, conflict abstain, and fast-track', () => {
    const makeSubProposal = (overrides: Partial<SubagentProposalRecord>): SubagentProposalRecord => ({
      proposalId: 'prop-1',
      rootSessionId: SESSION_A,
      subagentSessionId: 'sub-1',
      workspaceId: WORKSPACE_A,
      baseCommitSeq: 10,
      tainted: false,
      trustTier: 'T2_CONSOLIDATED',
      payloadJson: JSON.stringify({
        text: '构建 sqlite 缓存前需要先确保目录权限 0700',
        domain: 'project',
        kind: 'pitfall',
        evidenceRefs: ['packages/avenlo/memory/src/runtime-db.ts:12'],
      }),
      createdAt: new Date(BASE_NOW).toISOString(),
      status: 'pending',
      ...overrides,
    })

    const plan = planSubagentSettlement(
      [
        // Clean evidenced pitfall -> auto-commit (requiresReview = false)
        makeSubProposal({ proposalId: 'prop-clean' }),
        // Wrong workspace -> rejected
        makeSubProposal({ proposalId: 'prop-wrong-ws', workspaceId: WORKSPACE_B }),
        // Sibling conflict on same fact -> both abstain into concurrent-conflict drafts
        makeSubProposal({
          proposalId: 'prop-conflict-a',
          payloadJson: JSON.stringify({
            text: '项目默认包管理器使用 pnpm',
            domain: 'project',
            kind: 'pitfall',
            evidenceRefs: ['package.json:7'],
          }),
        }),
        makeSubProposal({
          proposalId: 'prop-conflict-b',
          payloadJson: JSON.stringify({
            text: '项目默认包管理器使用 npm',
            domain: 'project',
            kind: 'pitfall',
            evidenceRefs: ['package.json:7'],
          }),
        }),
      ],
      SESSION_A,
      VIEW_A,
    )

    expect(plan.rejectedIds).toEqual(['prop-wrong-ws'])
    const clean = plan.entries.find(e => e.proposalIds.includes('prop-clean'))
    expect(clean?.requiresReview).toBe(false)
    const conflicts = plan.entries.filter(e => e.isSiblingConflict)
    expect(conflicts).toHaveLength(2)
    expect(conflicts.every(e => e.requiresReview && e.draftReason === 'concurrent-conflict')).toBe(true)
  })

  it('validates proposals, manages review & owner-plan registries with abort cleanup, and enforces bulk-delete fuse', async () => {
    const rec = makeRecord({ id: mid('life-1'), factId: mid('f-life-1'), text: '用户偏好深色主题' })
    const doc = makeDoc({ records: [rec] })

    const draft = applyProposeInDocument({
      document: doc,
      input: {
        category: 'user_fact',
        text: '用户喜欢使用 Vim 快捷键',
        scope: { kind: 'global' },
        source: makeSessionSource(),
      },
      resolvedView: VIEW_A,
    })
    expect(doc.drafts).toHaveLength(1)

    const reviewRegistry = new MemoryReviewRegistry()
    const review = reviewRegistry.createReview(doc, draft.id, VIEW_A)
    const validated = reviewRegistry.validateDecision(review, { approve: [draft.id], reject: [] })
    const applied = reviewRegistry.applyDecisionInDocument({
      document: doc,
      review,
      decision: { approve: [draft.id], reject: [] },
      expected: validated.expected,
      chosen: validated.chosen,
      resolveView: v => v,
    })
    expect(applied.result.approve).toEqual([draft.id])
    reviewRegistry.consume(review)
    expect(() => reviewRegistry.validateDecision(review, { approve: [draft.id], reject: [] }))
      .toThrow('memory: invalid or consumed review')

    const ac = new AbortController()
    const ownerRegistry = new OwnerPlanRegistry()
    const plan = ownerRegistry.prepare({
      memories: doc,
      command: { kind: 'forget', ids: [rec.id] },
      signal: ac.signal,
      effectiveUseCountOf: r => r.useCount,
      effectiveLastUsedAtOf: r => r.lastUsedAt,
    })
    ac.abort()
    expect(() => ownerRegistry.beginCommit(plan.id, new AbortController().signal))
      .toThrow('memory: invalid, cancelled or consumed owner plan')
    ownerRegistry.clearAll()

    const forgetOutcome = applyForgetInDocument({
      document: doc,
      recentNotes: [],
      ids: [rec.id],
      resolvedView: VIEW_A,
      boundNotes: notes => [...notes],
    })
    expect(forgetOutcome.affected.has(rec.id)).toBe(true)

    const fourRecords = [1, 2, 3, 4].map(i => makeRecord({ id: mid(`bulk-${String(i)}`), factId: mid(`fb-${String(i)}`) }))
    await expect(executeLocalCardEdits({
      memories: makeDoc({ records: fourRecords }),
      diffs: fourRecords.slice(0, 3).map(r => ({ kind: 'deleted', id: r.id, cardPath: `${r.id}.md`, oldText: r.text })),
      forget: async () => {},
      updateText: async () => {},
    })).rejects.toThrow('防误删熔断')
  })
})

describe('store-usage & store-recall: derived usage, harness state & BM25 LRU engine', () => {
  it('overlays monotonic usage, computes bounded utility multipliers, and advances commit sequence', () => {
    const tracker = new MemoryUsageTracker()
    const rec = makeRecord({ id: mid('usg-1'), serialNo: 7, useCount: 2 })
    expect(tracker.effectiveUseCountOf(rec)).toBe(2)
    expect(tracker.utilityMultiplierOf(rec.id)).toBe(1)
    expect(tracker.effectiveEbbinghausScore(rec, false, BASE_NOW)).toBeGreaterThan(0)
    expect(computeNextCommitSeq(3, makeDoc({ records: [rec] }))).toBe(8)
    expect(tracker.getRetrievalHarnessState().knobs.lexicalNoiseRatio).toBeGreaterThan(0)
    tracker.clear()
  })

  it('validates runtime embedding/recent limits and maintains bounded BM25 LRU view cache', () => {
    expect(() => resolveStoreLimitsAndEmbedding({ maxRecentItems: 99 }, 8, 4096))
      .toThrow('memory: invalid recent item limit')
    expect(() => resolveStoreLimitsAndEmbedding({ maxRecentBytes: 16 }, 8, 4096))
      .toThrow('memory: invalid recent byte limit')
    const lexicalCfg = resolveStoreLimitsAndEmbedding({}, 8, 4096)
    expect(lexicalCfg.resolveEmbeddingFn().mode).toBe('lexical')

    const engine = new MemoryRecallEngine()
    const rec = makeRecord({ id: mid('bm25-1'), text: 'TypeScript strict exactOptionalPropertyTypes guide' })
    const doc = makeDoc({ records: [rec] })
    const prefsDoc = emptyPreferences()
    const prefsMap = new Map()

    for (let i = 0; i < MAX_BM25_CACHE + 2; i += 1) {
      const view: MemoryView = { sessionId: SessionId(`sess-lru-${String(i)}`), workspaceId: WORKSPACE_A }
      const entry = engine.getBM25Entry({
        document: doc,
        effective: [rec],
        preferences: prefsMap,
        preferencesDoc: prefsDoc,
        liveMemories: doc,
        livePreferences: prefsDoc,
        contentGeneration: 1,
        prefsGeneration: 1,
        resolvedView: view,
      })
      expect(entry.searchFn('exactOptionalPropertyTypes')).toEqual([rec.id])
    }
    expect(engine.bm25CacheKeys()).toHaveLength(MAX_BM25_CACHE)
    expect(engine.bm25CacheKeys()[0]).toBe(`sess-lru-2|${WORKSPACE_A}|*`)

    engine.onContentChanged(doc)
    expect(engine.bm25CacheKeys()).toEqual([])
    engine.clearAll()
  })
})
