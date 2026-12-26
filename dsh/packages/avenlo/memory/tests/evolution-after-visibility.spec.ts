import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { MemoryDocument } from '../src/durable.ts'
import {
  buildOwnerOverview,
  buildSessionOverview,
  buildVisibleEvolutions,
  type EmbeddingOverviewFields,
} from '../src/store-overview.ts'
import type {
  MemoryEvolution,
  MemoryId,
  MemoryRecord,
  MemorySessionSource,
  MemoryView,
} from '../src/types.ts'

const BASE_ISO = '2026-06-10T08:00:00.000Z'
const LATER_ISO = '2026-06-10T09:00:00.000Z'
const SESSION_A = SessionId('sess-evo-after-a')
const SESSION_B = SessionId('sess-evo-after-b')
const WORKSPACE_A = WorkspaceId('ws-evo-after-a')
const WORKSPACE_B = WorkspaceId('ws-evo-after-b')

const VIEW_A: MemoryView = { sessionId: SESSION_A, workspaceId: WORKSPACE_A }
const VIEW_B: MemoryView = { sessionId: SESSION_B, workspaceId: WORKSPACE_A }
const VIEW_OTHER_WS: MemoryView = { sessionId: SESSION_B, workspaceId: WORKSPACE_B }

const EMBEDDING_FIELDS: EmbeddingOverviewFields = {
  recallMode: 'keyword',
  embeddingMode: 'lexical',
  recallStrategy: 'lexical',
}

const DEFAULT_QUERY = { text: '', source: 'all' as const }
const mid = (raw: string): MemoryId => brandString<MemoryId>(raw)

function makeSource(sessionId = SESSION_A, detail = '用户原话'): MemorySessionSource {
  return {
    sessionId,
    seqs: [1],
    detail,
    nature: 'reported',
  }
}

function makeRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  const id = overrides.id ?? mid('rec-1')
  return {
    id,
    factId: overrides.factId ?? id,
    category: 'user_fact',
    text: '用户平时喝美式咖啡',
    scope: { kind: 'global' },
    source: makeSource(),
    status: 'active',
    createdAt: BASE_ISO,
    lastUsedAt: BASE_ISO,
    useCount: 0,
    approvedBy: 'direct',
    ...overrides,
  }
}

function makeDoc(records: MemoryRecord[], evolutions: MemoryEvolution[]): MemoryDocument {
  return {
    format: 2,
    drafts: [],
    records,
    approvals: [],
    evolutions,
    cautious: false,
  }
}

describe('MemoryEvolutionView.after visibility and filtering', () => {
  it('populates entry.after with full evolved records for replace and merge in buildOwnerOverview and buildVisibleEvolutions', () => {
    const oldReplace = makeRecord({
      id: mid('rep-old'),
      text: '用户偏好绿茶',
      status: 'superseded',
      supersededBy: mid('rep-new'),
    })
    const newReplace = makeRecord({
      id: mid('rep-new'),
      factId: oldReplace.factId,
      text: '用户改喝乌龙茶',
      replaces: oldReplace.id,
      historyFrom: [oldReplace.id],
      createdAt: LATER_ISO,
      lastUsedAt: LATER_ISO,
    })

    const mergeOld1 = makeRecord({
      id: mid('m-old-1'),
      text: '本周准备技术报告',
      status: 'superseded',
      supersededBy: mid('m-new'),
    })
    const mergeOld2 = makeRecord({
      id: mid('m-old-2'),
      text: '本周准备演示文稿',
      status: 'superseded',
      supersededBy: mid('m-new'),
    })
    const mergeNew = makeRecord({
      id: mid('m-new'),
      factId: mergeOld1.factId,
      text: '本周合并准备技术报告与演示文稿',
      merge: [mergeOld1.id, mergeOld2.id],
      historyFrom: [mergeOld1.id, mergeOld2.id],
      createdAt: LATER_ISO,
      lastUsedAt: LATER_ISO,
    })

    const expiredOld = makeRecord({
      id: mid('exp-old'),
      text: '今晚临时提醒',
      status: 'expired',
    })

    const replaceEvo: MemoryEvolution = {
      id: 'evo-replace',
      at: LATER_ISO,
      kind: 'replace',
      oldIds: [oldReplace.id],
      newIds: [newReplace.id],
      summary: '更正为：用户改喝乌龙茶',
      before: [{ ...oldReplace, status: 'active' }],
      guards: [oldReplace],
    }
    const mergeEvo: MemoryEvolution = {
      id: 'evo-merge',
      at: LATER_ISO,
      kind: 'merge',
      oldIds: [mergeOld1.id, mergeOld2.id],
      newIds: [mergeNew.id],
      summary: '合并为：本周合并准备技术报告与演示文稿',
      before: [
        { ...mergeOld1, status: 'active' },
        { ...mergeOld2, status: 'active' },
      ],
      guards: [mergeOld1, mergeOld2],
    }
    const expireEvo: MemoryEvolution = {
      id: 'evo-expire',
      at: LATER_ISO,
      kind: 'expire',
      oldIds: [expiredOld.id],
      newIds: [],
      summary: '到期归档',
      before: [{ ...expiredOld, status: 'active' }],
      guards: [expiredOld],
    }

    const doc = makeDoc(
      [oldReplace, newReplace, mergeOld1, mergeOld2, mergeNew, expiredOld],
      [replaceEvo, mergeEvo, expireEvo],
    )

    const ownerOverview = buildOwnerOverview({
      directory: 'D:\\mock\\memory',
      memories: doc,
      preferences: [],
      recent: [],
      embeddingFields: EMBEDDING_FIELDS,
      overlayUsage: rec => (rec.id === newReplace.id ? { ...rec, useCount: 7 } : rec),
      filter: 'all',
      pendingPage: 0,
      approvedPage: 0,
      historyPage: 0,
      evolutionPage: 0,
      query: DEFAULT_QUERY,
    })

    const ownerReplace = ownerOverview.evolutions.find(e => e.id === 'evo-replace')
    const ownerMerge = ownerOverview.evolutions.find(e => e.id === 'evo-merge')
    const ownerExpire = ownerOverview.evolutions.find(e => e.id === 'evo-expire')

    expect(ownerReplace?.after).toHaveLength(1)
    expect(ownerReplace?.after?.[0]).toMatchObject({
      id: newReplace.id,
      text: '用户改喝乌龙茶',
      useCount: 7,
    })
    expect(ownerMerge?.after).toHaveLength(1)
    expect(ownerMerge?.after?.[0]).toMatchObject({
      id: mergeNew.id,
      text: '本周合并准备技术报告与演示文稿',
    })
    expect(ownerExpire?.after).toEqual([])

    const visibleEvolutions = buildVisibleEvolutions(doc, VIEW_A)
    expect(visibleEvolutions.find(e => e.id === 'evo-replace')?.after?.map(r => r.id)).toEqual([newReplace.id])
    expect(visibleEvolutions.find(e => e.id === 'evo-replace')?.after?.[0]?.text).toBe('用户改喝乌龙茶')
    expect(visibleEvolutions.find(e => e.id === 'evo-merge')?.after?.map(r => r.id)).toEqual([mergeNew.id])
    expect(visibleEvolutions.find(e => e.id === 'evo-expire')?.after).toEqual([])
  })

  it('strictly excludes private and other-session records from entry.after in session-scoped views', () => {
    const privateBefore = makeRecord({
      id: mid('priv-before'),
      text: '会话A私密原话',
      scope: { kind: 'session', sessionId: SESSION_A },
      status: 'superseded',
      supersededBy: mid('priv-after'),
    })
    const privateAfter = makeRecord({
      id: mid('priv-after'),
      factId: privateBefore.factId,
      text: '会话A私密更正',
      scope: { kind: 'session', sessionId: SESSION_A },
      replaces: privateBefore.id,
      historyFrom: [privateBefore.id],
    })

    const wsOld = makeRecord({
      id: mid('ws-old'),
      text: '工作区A旧规范',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      status: 'superseded',
      supersededBy: mid('ws-new'),
    })
    const wsNew = makeRecord({
      id: mid('ws-new'),
      factId: wsOld.factId,
      text: '工作区A新规范',
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
      replaces: wsOld.id,
      historyFrom: [wsOld.id],
    })

    const globalOld = makeRecord({
      id: mid('glob-old'),
      text: '全局旧约定',
      scope: { kind: 'global' },
      status: 'superseded',
    })
    const globalNew = makeRecord({
      id: mid('glob-new'),
      factId: globalOld.factId,
      text: '全局新约定',
      scope: { kind: 'global' },
      replaces: globalOld.id,
    })
    const sessionASidecar = makeRecord({
      id: mid('sess-a-sidecar'),
      text: '仅会话A可见的伴生记录',
      scope: { kind: 'session', sessionId: SESSION_A },
    })

    const elevatedBefore = makeRecord({
      id: mid('elev-priv-old'),
      text: '会话A私有角色设定',
      scope: { kind: 'session', sessionId: SESSION_A },
      status: 'superseded',
      supersededBy: mid('elev-glob-new'),
    })
    const elevatedRestored = makeRecord({
      id: mid('elev-priv-undo'),
      factId: elevatedBefore.factId,
      text: '会话A撤销恢复设定',
      scope: { kind: 'session', sessionId: SESSION_A },
    })
    const elevatedAfter = makeRecord({
      id: mid('elev-glob-new'),
      factId: elevatedBefore.factId,
      text: '公开升格后的新设定',
      scope: { kind: 'global' },
      status: 'invalidated',
      replaces: elevatedBefore.id,
      historyFrom: [elevatedBefore.id],
      invalidatedBy: elevatedRestored.id,
    })

    const privateEvo: MemoryEvolution = {
      id: 'evo-private-only',
      at: LATER_ISO,
      kind: 'replace',
      oldIds: [privateBefore.id],
      newIds: [privateAfter.id],
      summary: '私有更正',
      before: [{ ...privateBefore, status: 'active' }],
      guards: [privateBefore],
    }
    const wsEvo: MemoryEvolution = {
      id: 'evo-ws-a',
      at: LATER_ISO,
      kind: 'replace',
      oldIds: [wsOld.id],
      newIds: [wsNew.id],
      summary: '工作区更正',
      before: [{ ...wsOld, status: 'active' }],
      guards: [wsOld],
    }
    const mixedEvo: MemoryEvolution = {
      id: 'evo-mixed',
      at: LATER_ISO,
      kind: 'merge',
      oldIds: [globalOld.id],
      newIds: [globalNew.id, sessionASidecar.id],
      summary: '混合范围演化',
      before: [{ ...globalOld, status: 'active' }],
      guards: [globalOld],
    }
    const elevatedEvo: MemoryEvolution = {
      id: 'evo-elevated',
      at: LATER_ISO,
      kind: 'replace',
      oldIds: [elevatedBefore.id],
      newIds: [elevatedAfter.id],
      summary: '升格为公开设定',
      before: [{ ...elevatedBefore, status: 'active' }],
      guards: [elevatedBefore],
    }

    const doc = makeDoc(
      [
        privateBefore, privateAfter,
        wsOld, wsNew,
        globalOld, globalNew, sessionASidecar,
        elevatedBefore, elevatedAfter, elevatedRestored,
      ],
      [privateEvo, wsEvo, mixedEvo, elevatedEvo],
    )

    // Session A sees all its own private/workspace/global after records.
    const visibleForA = buildVisibleEvolutions(doc, VIEW_A)
    expect(visibleForA.find(e => e.id === 'evo-private-only')?.after?.map(r => r.id)).toEqual([privateAfter.id])
    expect(visibleForA.find(e => e.id === 'evo-mixed')?.after?.map(r => r.id)).toEqual([globalNew.id, sessionASidecar.id])

    // Session B (same workspace, different session) MUST NOT see any session-A private record or ID.
    const visibleForB = buildVisibleEvolutions(doc, VIEW_B)
    expect(visibleForB.some(e => e.id === 'evo-private-only')).toBe(false)
    expect(visibleForB.find(e => e.id === 'evo-mixed')?.newIds).toEqual([globalNew.id])
    expect(visibleForB.find(e => e.id === 'evo-mixed')?.after?.map(r => r.id)).toEqual([globalNew.id])

    const elevatedForB = visibleForB.find(e => e.id === 'evo-elevated')
    expect(elevatedForB?.after?.map(r => r.id)).toEqual([elevatedAfter.id])
    expect(elevatedForB?.after?.[0]?.text).toBe('公开升格后的新设定')
    const serializedForB = JSON.stringify(visibleForB)
    expect(serializedForB).not.toContain(privateAfter.id)
    expect(serializedForB).not.toContain(privateAfter.text)
    expect(serializedForB).not.toContain(sessionASidecar.id)
    expect(serializedForB).not.toContain(sessionASidecar.text)
    expect(serializedForB).not.toContain(elevatedBefore.id)
    expect(serializedForB).not.toContain(elevatedRestored.id)

    // Session overview in a different workspace excludes both session-A and workspace-A records.
    const overviewOtherWs = buildSessionOverview({
      memories: doc,
      preferences: [],
      recent: [],
      embeddingFields: EMBEDDING_FIELDS,
      overlayUsage: rec => rec,
      resolvedView: VIEW_OTHER_WS,
      filter: 'all',
      pendingPage: 0,
      approvedPage: 0,
      historyPage: 0,
      evolutionPage: 0,
      query: DEFAULT_QUERY,
    })
    expect(overviewOtherWs.evolutions.some(e => e.id === 'evo-private-only')).toBe(false)
    expect(overviewOtherWs.evolutions.some(e => e.id === 'evo-ws-a')).toBe(false)
    expect(overviewOtherWs.evolutions.find(e => e.id === 'evo-mixed')?.after?.map(r => r.id)).toEqual([globalNew.id])
    expect(JSON.stringify(overviewOtherWs.evolutions)).not.toContain(wsNew.text)
    expect(JSON.stringify(overviewOtherWs.evolutions)).not.toContain(sessionASidecar.text)
    expect(JSON.stringify(overviewOtherWs.evolutions)).not.toContain(elevatedBefore.id)
  })

  it('matches buildOwnerOverview search and category filter against text or category present only in entry.after', () => {
    const oldRec = makeRecord({
      id: mid('search-old'),
      category: 'user_fact',
      text: '旧编辑器偏好是 Sublime',
      status: 'superseded',
      supersededBy: mid('search-new'),
    })
    const newRec = makeRecord({
      id: mid('search-new'),
      factId: oldRec.factId,
      category: 'shared_experience',
      text: '团队已统一迁移至 Helix-Unique-Token-9842 工作流',
      replaces: oldRec.id,
      historyFrom: [oldRec.id],
    })
    const unrelatedOld = makeRecord({
      id: mid('other-old'),
      category: 'user_fact',
      text: '喜欢喝拿铁',
      status: 'superseded',
      supersededBy: mid('other-new'),
    })
    const unrelatedNew = makeRecord({
      id: mid('other-new'),
      factId: unrelatedOld.factId,
      category: 'user_fact',
      text: '喜欢喝冰美式',
      replaces: unrelatedOld.id,
    })

    const targetEvo: MemoryEvolution = {
      id: 'evo-after-only-match',
      at: LATER_ISO,
      kind: 'replace',
      oldIds: [oldRec.id],
      newIds: [newRec.id],
      summary: '已完成编辑器演进记录',
      before: [{ ...oldRec, status: 'active' }],
      guards: [oldRec],
    }
    const unrelatedEvo: MemoryEvolution = {
      id: 'evo-unrelated',
      at: LATER_ISO,
      kind: 'replace',
      oldIds: [unrelatedOld.id],
      newIds: [unrelatedNew.id],
      summary: '饮品偏好更新',
      before: [{ ...unrelatedOld, status: 'active' }],
      guards: [unrelatedOld],
    }

    const doc = makeDoc([oldRec, newRec, unrelatedOld, unrelatedNew], [targetEvo, unrelatedEvo])

    const byAfterText = buildOwnerOverview({
      directory: 'D:\\mock\\memory',
      memories: doc,
      preferences: [],
      recent: [],
      embeddingFields: EMBEDDING_FIELDS,
      overlayUsage: rec => rec,
      filter: 'all',
      pendingPage: 0,
      approvedPage: 0,
      historyPage: 0,
      evolutionPage: 0,
      query: { text: 'Helix-Unique-Token-9842', source: 'all' },
    })

    expect(byAfterText.evolutions.map(e => e.id)).toEqual(['evo-after-only-match'])
    expect(byAfterText.evolutions[0]?.after?.map(r => r.id)).toEqual([newRec.id])

    const byAfterCategory = buildOwnerOverview({
      directory: 'D:\\mock\\memory',
      memories: doc,
      preferences: [],
      recent: [],
      embeddingFields: EMBEDDING_FIELDS,
      overlayUsage: rec => rec,
      filter: 'all',
      pendingPage: 0,
      approvedPage: 0,
      historyPage: 0,
      evolutionPage: 0,
      query: { text: '', source: 'all', category: 'shared_experience' },
    })

    expect(byAfterCategory.evolutions.map(e => e.id)).toEqual(['evo-after-only-match'])
  })

  it('redacts hidden other-session record IDs from visible before and guards entries in session-scoped views', () => {
    const hiddenS2 = makeRecord({
      id: mid('s2-hidden-private'),
      text: '仅会话A可见的隐藏记录',
      scope: { kind: 'session', sessionId: SESSION_A },
    })
    const visiblePeer = makeRecord({
      id: mid('glob-visible-peer'),
      text: '全局公开参考记录',
      scope: { kind: 'global' },
    })
    const beforeSnapshot = makeRecord({
      id: mid('glob-before-linked'),
      text: '全局原记录',
      scope: { kind: 'global' },
      status: 'active',
      replaces: hiddenS2.id,
      sourceIds: [hiddenS2.id, visiblePeer.id],
      conflictPeerIds: [hiddenS2.id],
    })
    const guardSnapshot = makeRecord({
      ...beforeSnapshot,
      status: 'superseded',
      supersededBy: hiddenS2.id,
    })
    const afterRec = makeRecord({
      id: mid('glob-after-linked'),
      factId: beforeSnapshot.factId,
      text: '全局更正后记录',
      scope: { kind: 'global' },
      replaces: beforeSnapshot.id,
      historyFrom: [beforeSnapshot.id],
    })
    const evo: MemoryEvolution = {
      id: 'evo-before-guards-redact',
      at: LATER_ISO,
      kind: 'replace',
      oldIds: [beforeSnapshot.id],
      newIds: [afterRec.id],
      summary: '更正全局记录',
      before: [beforeSnapshot],
      guards: [guardSnapshot],
    }

    const doc = makeDoc([hiddenS2, visiblePeer, guardSnapshot, afterRec], [evo])

    const visibleForB = buildVisibleEvolutions(doc, VIEW_B)
    const entryForB = visibleForB.find(e => e.id === 'evo-before-guards-redact')
    expect(entryForB?.before).toHaveLength(1)
    expect(entryForB?.guards).toHaveLength(1)
    expect(entryForB?.before[0]?.replaces).toBeUndefined()
    expect(entryForB?.before[0]?.sourceIds).toEqual([visiblePeer.id])
    expect(entryForB?.before[0]?.conflictPeerIds).toBeUndefined()
    expect(entryForB?.guards[0]?.supersededBy).toBeUndefined()
    expect(entryForB?.guards[0]?.replaces).toBeUndefined()
    expect(entryForB?.guards[0]?.sourceIds).toEqual([visiblePeer.id])
    expect(entryForB?.guards[0]?.conflictPeerIds).toBeUndefined()
    expect(JSON.stringify(entryForB)).not.toContain(hiddenS2.id)

    const sessionOverviewB = buildSessionOverview({
      memories: doc,
      preferences: [],
      recent: [],
      embeddingFields: EMBEDDING_FIELDS,
      overlayUsage: rec => rec,
      resolvedView: VIEW_B,
      filter: 'all',
      pendingPage: 0,
      approvedPage: 0,
      historyPage: 0,
      evolutionPage: 0,
      query: DEFAULT_QUERY,
    })
    const overviewEntryB = sessionOverviewB.evolutions.find(e => e.id === 'evo-before-guards-redact')
    expect(overviewEntryB?.before[0]?.replaces).toBeUndefined()
    expect(overviewEntryB?.guards[0]?.supersededBy).toBeUndefined()
    expect(JSON.stringify(overviewEntryB)).not.toContain(hiddenS2.id)

    // Session A (where hiddenS2 is visible) and owner overview retain full lineage links.
    const entryForA = buildVisibleEvolutions(doc, VIEW_A).find(e => e.id === 'evo-before-guards-redact')
    expect(entryForA?.before[0]?.replaces).toBe(hiddenS2.id)
    expect(entryForA?.guards[0]?.supersededBy).toBe(hiddenS2.id)
  })
})
