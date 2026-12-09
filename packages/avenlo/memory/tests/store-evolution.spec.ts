import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { MemoryDocument } from '../src/durable.ts'
import { computeEbbinghausScore as reExportedComputeEbbinghausScore } from '../src/store.ts'
import {
  applyEvolution,
  boundedText,
  closureRootsOf,
  computeDraftEffectClosureHash,
  computeEbbinghausScore,
  conflictsWith,
  ebbinghausHalfLifeDays,
  effectiveRecordDomain,
  hasExpiredActiveRecord,
  invalidate,
  isInvariantRecord,
  isSessionSource,
  ledgerIssues,
  requireFound,
  resolveEvolution,
  sameObservedEvent,
  uniqueIds,
  validPreferenceUpdate,
  validateReferences,
} from '../src/store-evolution.ts'
import type {
  MemoryDraft,
  MemoryEvolution,
  MemoryId,
  MemoryKind,
  MemoryProposal,
  MemoryRecord,
  MemoryScope,
  MemorySessionSource,
  MemoryView,
} from '../src/types.ts'

const DAY_MS = 86_400_000
const BASE_NOW = Date.parse('2026-06-01T00:00:00.000Z')
const SESSION_A = SessionId('sess-a')
const SESSION_B = SessionId('sess-b')
const WORKSPACE_A = WorkspaceId('ws-a')
const WORKSPACE_B = WorkspaceId('ws-b')
const VIEW_A: MemoryView = { sessionId: SESSION_A, workspaceId: WORKSPACE_A }
const VIEW_B: MemoryView = { sessionId: SESSION_B, workspaceId: WORKSPACE_B }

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
  const id = overrides.id ?? mid('rec-1')
  const iso = new Date(BASE_NOW).toISOString()
  return {
    id,
    factId: overrides.factId ?? id,
    category: 'user_fact',
    text: '用户喜欢喝黑咖啡',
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

function makeDraft(overrides: Partial<MemoryDraft> = {}): MemoryDraft {
  return {
    id: mid('draft-1'),
    category: 'user_fact',
    text: '用户喜欢喝拿铁',
    scope: { kind: 'global' },
    source: makeSessionSource(),
    createdAt: new Date(BASE_NOW).toISOString(),
    ...overrides,
  }
}

describe('store-evolution: Ebbinghaus retention & expiry', () => {
  it('re-exports computeEbbinghausScore identically from store.ts', () => {
    expect(reExportedComputeEbbinghausScore).toBe(computeEbbinghausScore)
  })

  it('exempts pinned, project/study domains, and invariant kinds from time decay', () => {
    const oldIso = new Date(BASE_NOW - 365 * DAY_MS).toISOString()
    const base = makeRecord({ createdAt: oldIso, lastUsedAt: oldIso, useCount: 0 })

    // Non-invariant daily record decays significantly over 365 days
    expect(isInvariantRecord(base)).toBe(false)
    expect(ebbinghausHalfLifeDays(base)).toBe(90)
    expect(computeEbbinghausScore(base, false, BASE_NOW)).toBeCloseTo(Math.exp(-365 / 90), 6)

    // Pinned exemption
    expect(computeEbbinghausScore(base, true, BASE_NOW)).toBe(1)

    // Domain exemptions
    expect(computeEbbinghausScore({ ...base, domain: 'project' }, false, BASE_NOW)).toBe(1)
    expect(computeEbbinghausScore({ ...base, domain: 'study' }, false, BASE_NOW)).toBe(1)

    // Kind exemptions
    const invariantKinds: readonly MemoryKind[] = [
      'feedback',
      'decision',
      'convention',
      'pitfall',
      'mistake',
      'weak_concept',
      'template',
    ]
    for (const kind of invariantKinds) {
      const rec = { ...base, kind }
      expect(isInvariantRecord(rec)).toBe(true)
      expect(computeEbbinghausScore(rec, false, BASE_NOW)).toBe(1)
    }
  })

  it('applies 7-day temporary decay, 30-day shared_experience half-life with 1.2x boost, and useCount scaling', () => {
    const sevenDaysAgo = new Date(BASE_NOW - 7 * DAY_MS).toISOString()
    const tempByExpiry = makeRecord({
      text: '本周临时值班安排',
      expiresAt: new Date(BASE_NOW + 3 * DAY_MS).toISOString(),
      createdAt: sevenDaysAgo,
      lastUsedAt: sevenDaysAgo,
    })
    const tempByText = makeRecord({
      text: '明天下午三点开会',
      createdAt: sevenDaysAgo,
      lastUsedAt: sevenDaysAgo,
    })
    expect(ebbinghausHalfLifeDays(tempByExpiry)).toBe(7)
    expect(ebbinghausHalfLifeDays(tempByText)).toBe(7)
    expect(computeEbbinghausScore(tempByExpiry, false, BASE_NOW)).toBeCloseTo(Math.exp(-1), 6)

    const durable = makeRecord({
      text: '用户常住上海',
      createdAt: sevenDaysAgo,
      lastUsedAt: sevenDaysAgo,
    })
    expect(computeEbbinghausScore(tempByExpiry, false, BASE_NOW)).toBeLessThan(
      computeEbbinghausScore(durable, false, BASE_NOW),
    )

    const shared = makeRecord({
      category: 'shared_experience',
      text: '上次一起排查完红黑树旋转问题',
      createdAt: new Date(BASE_NOW).toISOString(),
      lastUsedAt: new Date(BASE_NOW).toISOString(),
      useCount: 3,
    })
    expect(ebbinghausHalfLifeDays(shared)).toBe(30)
    const expectedShared = 1 * (1 + 0.3 * Math.log1p(3)) * 1.2
    expect(computeEbbinghausScore(shared, false, BASE_NOW)).toBeCloseTo(expectedShared, 6)
  })

  it('detects active expired records while ignoring future or non-active records', () => {
    const pastIso = new Date(BASE_NOW - 1000).toISOString()
    const futureIso = new Date(BASE_NOW + 1000).toISOString()

    expect(hasExpiredActiveRecord(makeDoc({
      records: [
        makeRecord({ id: mid('r-future'), expiresAt: futureIso }),
        makeRecord({ id: mid('r-deleted'), status: 'deleted', expiresAt: pastIso }),
      ],
    }), BASE_NOW)).toBe(false)

    expect(hasExpiredActiveRecord(makeDoc({
      records: [
        makeRecord({ id: mid('r-expired'), status: 'active', expiresAt: pastIso }),
      ],
    }), BASE_NOW)).toBe(true)
  })
})

describe('store-evolution: ledger integrity & validation helpers', () => {
  it('returns no issues for a healthy ledger', () => {
    const oldRec = makeRecord({ id: mid('r-1'), status: 'superseded', supersededBy: mid('r-2') })
    const newRec = makeRecord({ id: mid('r-2'), factId: mid('r-1'), status: 'active', text: '用户现住南京' })
    const evo: MemoryEvolution = {
      id: 'evo-1',
      at: new Date(BASE_NOW).toISOString(),
      kind: 'replace',
      oldIds: [oldRec.id],
      newIds: [newRec.id],
      summary: '更正为：用户现住南京',
      before: [oldRec],
      guards: [oldRec],
    }
    expect(ledgerIssues(makeDoc({
      records: [oldRec, newRec],
      drafts: [makeDraft({ id: mid('d-1') })],
      evolutions: [evo],
    }))).toEqual([])
  })

  it('detects duplicate IDs, dangling evolution/undo references, and active superseded/invalidated anomalies', () => {
    const dupRecId = mid('r-dup')
    const dupDraftId = mid('d-dup')
    const validRec = makeRecord({
      id: mid('r-bad-active'),
      status: 'active',
      supersededBy: mid('r-ghost-sup'),
      invalidatedBy: mid('r-ghost-inv'),
    })
    const ghostGuard = makeRecord({ id: mid('r-missing-guard') })
    const evo1: MemoryEvolution = {
      id: 'evo-dup',
      at: new Date(BASE_NOW).toISOString(),
      kind: 'replace',
      oldIds: [mid('r-missing-old')],
      newIds: [mid('r-missing-new')],
      summary: 'dangling refs',
      before: [],
      guards: [ghostGuard],
      undoOf: 'evo-missing-undo',
    }
    const { undoOf: _omittedUndoOf, ...evo1Base } = evo1
    const evo2: MemoryEvolution = {
      ...evo1Base,
      oldIds: [],
      newIds: [],
      guards: [],
    }
    const issues = ledgerIssues(makeDoc({
      records: [
        makeRecord({ id: dupRecId }),
        makeRecord({ id: dupRecId }),
        validRec,
      ],
      drafts: [
        makeDraft({ id: dupDraftId }),
        makeDraft({ id: dupDraftId }),
      ],
      evolutions: [evo1, evo2],
    }))

    expect(issues).toContain(`记录 ID 重复：${dupRecId}（2 次）`)
    expect(issues).toContain(`草稿 ID 重复：${dupDraftId}（2 次）`)
    expect(issues).toContain('演化 ID 重复：evo-dup（2 次）')
    expect(issues).toContain(`演化 evo-dup 的 oldIds 引用了不存在的记录：${mid('r-missing-old')}`)
    expect(issues).toContain(`演化 evo-dup 的 newIds 引用了不存在的记录：${mid('r-missing-new')}`)
    expect(issues).toContain(`演化 evo-dup 的 guards 引用了不存在的记录：${mid('r-missing-guard')}`)
    expect(issues).toContain('演化 evo-dup 的 undoOf 指向不存在的演化：evo-missing-undo')
    expect(issues).toContain(`active 记录 ${validRec.id} 带有 supersededBy 标记：${mid('r-ghost-sup')}`)
    expect(issues).toContain(`active 记录 ${validRec.id} 带有 invalidatedBy 标记：${mid('r-ghost-inv')}`)
  })

  it('validates boundedText, validPreferenceUpdate, validateReferences, closure hash, and shared pure helpers', () => {
    expect(() => { boundedText('   ', 32, 'memory text') }).toThrow('memory: memory text exceeds UTF-8 byte limit or is empty')
    expect(() => { boundedText('你好世界', 6, 'memory text') }).toThrow('memory: memory text exceeds UTF-8 byte limit or is empty')
    expect(() => { boundedText('你好', 6, 'memory text') }).not.toThrow()

    expect(validPreferenceUpdate({ pinned: true })).toBe(true)
    expect(validPreferenceUpdate({ importance: 0.8 })).toBe(true)
    expect(validPreferenceUpdate({})).toBe(false)
    expect(validPreferenceUpdate({ pinned: 'yes' })).toBe(false)
    expect(validPreferenceUpdate({ pinned: true, extra: 1 })).toBe(false)
    expect(validPreferenceUpdate(null)).toBe(false)

    expect(uniqueIds(mid('a'))).toEqual([mid('a')])
    expect(() => uniqueIds([])).toThrow('memory: expected 1–64 distinct ids')
    expect(() => uniqueIds([mid('a'), mid('a')])).toThrow('memory: expected 1–64 distinct ids')
    expect(requireFound('ok', 'missing')).toBe('ok')
    expect(() => { requireFound(undefined, 'missing') }).toThrow('missing')

    const observedA = makeSessionSource({ nature: 'observed', seqs: [1, 2, 3, 4] })
    const observedSameTail = makeSessionSource({ nature: 'observed', seqs: [9, 2, 3, 4] })
    const observedDiffTail = makeSessionSource({ nature: 'observed', seqs: [2, 3, 5] })
    expect(isSessionSource(observedA)).toBe(true)
    expect(isSessionSource({ kind: 'owner-ui', operationId: 'op-1', detail: 'ui', nature: 'reported' })).toBe(false)
    expect(sameObservedEvent(observedA, observedSameTail)).toBe(true)
    expect(sameObservedEvent(observedA, observedDiffTail)).toBe(false)

    expect(effectiveRecordDomain({
      text: '普通日常习惯',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      source: { detail: '用户原话' },
    })).toBe('project')
    expect(effectiveRecordDomain({
      domain: 'daily',
      text: '动态规划状态转移方程错题',
      source: { detail: '复习' },
    })).toBe('daily')

    const parent = makeRecord({ id: mid('p-1'), factId: mid('p-1'), text: '用户在上海工作' })
    const child = makeRecord({ id: mid('c-1'), factId: mid('c-1'), text: '用户通勤坐地铁', derivedFrom: [parent.id] })
    const doc = makeDoc({ records: [parent, child] })

    const selfDepProposal: MemoryProposal = {
      category: 'user_fact',
      text: '用户在杭州工作',
      source: makeSessionSource(),
      replaces: parent.id,
      derivedFrom: [child.id],
    }
    expect(() => { validateReferences(doc, selfDepProposal) }).toThrow(
      'memory: replacement cannot depend on the fact it would invalidate',
    )

    const roots = closureRootsOf({
      replaces: parent.id,
      merge: [parent.id, child.id],
      conflictPeerIds: [child.id],
    })
    expect(roots).toEqual([parent.id, child.id])

    const hashWithChild = computeDraftEffectClosureHash(doc, {
      category: 'user_fact',
      text: '用户在杭州工作',
      replaces: parent.id,
    }, { kind: 'global' })
    const hashWithoutChild = computeDraftEffectClosureHash(makeDoc({ records: [parent] }), {
      category: 'user_fact',
      text: '用户在杭州工作',
      replaces: parent.id,
    }, { kind: 'global' })
    expect(hashWithChild).not.toBe(hashWithoutChild)
  })
})

describe('store-evolution: deterministic evolution engine', () => {
  it('resolveEvolution resolves single replaces, multi merge, explicit targets, and view visibility', () => {
    const scope: MemoryScope = { kind: 'global' }
    const existing1 = makeRecord({ id: mid('r-city-1'), text: '用户住在上海', scope })
    const existing2 = makeRecord({ id: mid('r-city-2'), text: '用户住在杭州', scope })
    const privateSession = makeRecord({
      id: mid('r-priv'),
      text: '用户住在成都',
      scope: { kind: 'session', sessionId: SESSION_B },
    })

    const input: MemoryProposal = {
      category: 'user_fact',
      text: '用户现在住在北京',
      source: makeSessionSource(),
    }

    // Single matching target -> replaces
    const singleResolved = resolveEvolution(makeDoc({ records: [existing1] }), input, scope, VIEW_A)
    expect(singleResolved.replaces).toBe(existing1.id)
    expect(singleResolved.merge).toBeUndefined()

    // Multiple matching targets -> merge
    const mergeResolved = resolveEvolution(makeDoc({ records: [existing1, existing2] }), input, scope, VIEW_A)
    expect(mergeResolved.merge).toEqual([existing1.id, existing2.id])
    expect(mergeResolved.replaces).toBeUndefined()

    // Explicit replaces is preserved without re-scanning
    const explicit = resolveEvolution(
      makeDoc({ records: [existing1, existing2] }),
      { ...input, replaces: existing1.id },
      scope,
      VIEW_A,
    )
    expect(explicit.replaces).toBe(existing1.id)
    expect(explicit.merge).toBeUndefined()

    // Session-scoped target hidden from VIEW_A unless owner=true
    const sessionScope: MemoryScope = { kind: 'session', sessionId: SESSION_B }
    const hiddenResolved = resolveEvolution(makeDoc({ records: [privateSession] }), input, sessionScope, VIEW_A, false)
    expect(hiddenResolved.replaces).toBeUndefined()
    const ownerResolved = resolveEvolution(makeDoc({ records: [privateSession] }), input, sessionScope, VIEW_A, true)
    expect(ownerResolved.replaces).toBe(privateSession.id)
  })

  it('conflictsWith enforces semantic/slot match, observed event isolation, and scope co-visibility', () => {
    const baseRec = makeRecord({
      id: mid('r-lang'),
      text: '我主要用 Rust 写代码',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      source: makeSessionSource({ nature: 'reported' }),
    })

    // Same fact slot + same workspace -> conflict
    expect(conflictsWith(
      baseRec,
      { category: 'user_fact', text: '我主要用 TypeScript 写代码', source: makeSessionSource() },
      { kind: 'workspace', workspaceId: WORKSPACE_A },
      VIEW_A,
    )).toBe(true)

    // Different category -> no conflict
    expect(conflictsWith(
      baseRec,
      { category: 'shared_experience', text: '我主要用 TypeScript 写代码', source: makeSessionSource() },
      { kind: 'workspace', workspaceId: WORKSPACE_A },
      VIEW_A,
    )).toBe(false)

    // Disjoint workspaces without overlap -> no conflict; with overlap -> conflict
    const wsBScope: MemoryScope = { kind: 'workspace', workspaceId: WORKSPACE_B }
    expect(conflictsWith(
      baseRec,
      { category: 'user_fact', text: '我主要用 TypeScript 写代码', source: makeSessionSource() },
      wsBScope,
      VIEW_B,
    )).toBe(false)

    // Cross-kind overlap callback (workspace vs session)
    const sessBScope: MemoryScope = { kind: 'session', sessionId: SESSION_B }
    expect(conflictsWith(
      baseRec,
      { category: 'user_fact', text: '我主要用 TypeScript 写代码', source: makeSessionSource() },
      sessBScope,
      VIEW_B,
      () => true,
    )).toBe(true)

    // Distinct observed events do not conflict; identical observed events do conflict
    const observedRec = makeRecord({
      id: mid('r-obs'),
      text: '用户住在上海',
      source: makeSessionSource({ nature: 'observed', seqs: [1, 2, 3] }),
    })
    expect(conflictsWith(
      observedRec,
      {
        category: 'user_fact',
        text: '用户住在南京',
        source: makeSessionSource({ nature: 'observed', seqs: [4, 5, 6] }),
      },
      { kind: 'global' },
      VIEW_A,
    )).toBe(false)
    expect(conflictsWith(
      observedRec,
      {
        category: 'user_fact',
        text: '用户住在南京',
        source: makeSessionSource({ nature: 'observed', seqs: [1, 2, 3] }),
      },
      { kind: 'global' },
      VIEW_A,
    )).toBe(true)
  })

  it('applyEvolution handles fresh insert (with FSRS init), replacement with cascading invalidation, and merge', () => {
    // Fresh study weak record initializes FSRS state
    const doc = makeDoc()
    const studyDraft = makeDraft({
      id: mid('d-study'),
      text: '动态规划状态转移方程边界条件总容易漏掉零状态',
      domain: 'study',
      kind: 'mistake',
      mastery: 'weak',
    })
    const inserted = applyEvolution(doc, studyDraft, 'direct', VIEW_A)
    expect(inserted.status).toBe('active')
    expect(inserted.factId).toBe(studyDraft.id)
    expect(inserted.useCount).toBe(0)
    expect(inserted.bodySha256).toBeTruthy()
    expect(inserted.bodyRef).toBeTruthy()
    expect(inserted.fsrs).toBeDefined()
    expect(doc.evolutions).toHaveLength(0)

    // Replacement supersedes old record, invalidates derived child, preserves factId, records replace audit
    const cityOld = makeRecord({ id: mid('r-old'), factId: mid('fact-city'), text: '用户住在上海' })
    const cityChild = makeRecord({
      id: mid('r-child'),
      factId: mid('fact-commute'),
      text: '用户上下班坐上海地铁二号线',
      derivedFrom: [cityOld.id],
    })
    const replaceDoc = makeDoc({ records: [cityOld, cityChild] })
    const replaceDraft = makeDraft({
      id: mid('d-new-city'),
      text: '用户住在南京',
      replaces: cityOld.id,
    })
    const replaced = applyEvolution(replaceDoc, replaceDraft, 'review-1', VIEW_A)
    expect(replaced.factId).toBe(cityOld.factId)
    expect(replaced.replaces).toBe(cityOld.id)
    expect(replaced.historyFrom).toEqual([cityOld.id])
    expect(cityOld.status).toBe('superseded')
    expect(cityOld.supersededBy).toBe(replaceDraft.id)
    expect(cityOld.validTo).toBeDefined()
    expect(cityChild.status).toBe('invalidated')
    expect(cityChild.invalidatedBy).toBe(replaceDraft.id)
    expect(replaceDoc.evolutions).toHaveLength(1)
    expect(replaceDoc.evolutions[0]?.kind).toBe('replace')

    // Multi-target merge supersedes both targets and records merge audit
    const m1 = makeRecord({ id: mid('r-m1'), factId: mid('f-m1'), text: '用户住在上海' })
    const m2 = makeRecord({ id: mid('r-m2'), factId: mid('f-m2'), text: '用户住在杭州' })
    const mergeDoc = makeDoc({ records: [m1, m2] })
    const merged = applyEvolution(mergeDoc, makeDraft({
      id: mid('d-merge'),
      text: '用户现定居深圳',
      merge: [m1.id, m2.id],
    }), 'owner-ui', VIEW_A)
    expect(merged.factId).toBe(m1.factId)
    expect(merged.historyFrom).toEqual([m1.id, m2.id])
    expect(m1.status).toBe('superseded')
    expect(m2.status).toBe('superseded')
    expect(mergeDoc.evolutions[0]?.kind).toBe('merge')
  })

  it('applyEvolution rejects out-of-scope drafts, invalid merges, session->workspace derivation, and unresolved conflicts', () => {
    // Out-of-scope draft when !owner
    expect(() => applyEvolution(
      makeDoc(),
      makeDraft({ scope: { kind: 'session', sessionId: SESSION_B } }),
      'direct',
      VIEW_A,
      false,
    )).toThrow('memory: 提交时草稿不再属于当前可见范围。')

    // Invalid merge targets (< 2)
    const r1 = makeRecord({ id: mid('r-1') })
    expect(() => applyEvolution(
      makeDoc({ records: [r1] }),
      makeDraft({ merge: [r1.id] }),
      'direct',
      VIEW_A,
    )).toThrow('memory: invalid merge targets')

    // Session-derived record cannot spread to workspace
    const sessParent = makeRecord({
      id: mid('r-sess'),
      scope: { kind: 'session', sessionId: SESSION_A },
      text: '本轮临时上下文事实',
    })
    expect(() => applyEvolution(
      makeDoc({ records: [sessParent] }),
      makeDraft({
        id: mid('d-ws'),
        scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
        text: '项目约定派生记录',
        derivedFrom: [sessParent.id],
      }),
      'direct',
      VIEW_A,
    )).toThrow('memory: session 派生不能扩散到 workspace。')

    // Unresolved conflict with existing active record
    const existing = makeRecord({ id: mid('r-city'), text: '用户住在上海' })
    expect(() => applyEvolution(
      makeDoc({ records: [existing] }),
      makeDraft({ id: mid('d-conflict'), text: '用户住在广州' }),
      'direct',
      VIEW_A,
    )).toThrow('memory: 当前现状或本批结果存在冲突，请重新选择或创建草稿。')
  })

  it('invalidate marks target deleted, cascades invalidated to dependents, and rejects unknown id', () => {
    const root = makeRecord({ id: mid('r-root'), factId: mid('f-root'), text: '根事实' })
    const derived = makeRecord({ id: mid('r-derived'), factId: mid('f-derived'), text: '派生事实', derivedFrom: [root.id] })
    const doc = makeDoc({ records: [root, derived] })

    invalidate(doc, root.id)
    expect(root.status).toBe('deleted')
    expect(root.invalidatedBy).toBe(root.id)
    expect(derived.status).toBe('invalidated')
    expect(derived.invalidatedBy).toBe(root.id)

    expect(() => { invalidate(doc, mid('r-nonexistent')) }).toThrow('memory: unknown fact')
  })
})
