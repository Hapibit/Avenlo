import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it } from 'vitest'
import { closeCoreDb, openCoreDb, resolveCoreDbPath } from '../src/core-db.ts'
import { initAvenloCoreSchema } from '../src/core-db-schema.ts'
import {
  bumpMemoryDocRevInTx,
  COLD_MEMORY_RAM_WINDOW,
  commitMemoryDocumentDiffInTx,
  DEFAULT_MAX_MEMORY_APPROVALS,
  DEFAULT_MAX_MEMORY_EVOLUTIONS,
  loadCoreMemoryState,
  loadMemoryRecordById,
  loadMemoryRecordsByFactId,
  loadMemoryRecordsByStatuses,
  pruneBoundedAuditTablesInTx,
  reconcileWorkingRecords,
  upsertMemoryRecordInTx,
} from '../src/core-memory-dao.ts'
import { memoryId, type MemoryDocument } from '../src/durable.ts'
import { MAX_INDEX_BUCKETS, renderMemoryIndexBlock } from '../src/memory-index-dir.ts'
import { emptyPreferences } from '../src/preferences.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { planSubagentSettlement } from '../src/store-lifecycle.ts'
import { StorePersistenceEngine } from '../src/store-persistence.ts'
import { emptyRecent, RevisionObserverHub, WorkspaceLivenessCoordinator } from '../src/store-policy.ts'
import { MemoryStore } from '../src/store.ts'
import type { MemoryRecord, MemoryView } from '../src/types.ts'
import { buildTargetScopedWriteGate, captureWriteGateSnapshot, computeSlotRevs, validateWriteGateSnapshot } from '../src/write-gate.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const TEST_SESSION = SessionId('dirty-diff-session')
const TEST_WORKSPACE = WorkspaceId('dirty-diff-ws')

async function makeTempDir(prefix = 'avenlo-dirty-diff-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeRuntimeDb(dir)
    closeCoreDb(resolveCoreDbPath(dir))
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

function makeRecord(index: number, overrides?: Partial<MemoryRecord>): MemoryRecord {
  const id = overrides?.id ?? memoryId(`rec_dd_${String(index).padStart(4, '0')}`)
  const ts = new Date(Date.UTC(2026, 6, 1 + (index % 20), index % 24, index % 60, 0)).toISOString()
  return {
    id,
    factId: overrides?.factId ?? id,
    category: overrides?.category ?? 'user_fact',
    domain: overrides?.domain ?? 'project',
    kind: overrides?.kind ?? 'decision',
    topic: overrides?.topic ?? `topic-${String(index % 10)}`,
    text: overrides?.text ?? `Deterministic record #${String(index)} uses strict WAL settings.`,
    scope: overrides?.scope ?? { kind: 'workspace', workspaceId: TEST_WORKSPACE },
    source: overrides?.source ?? {
      sessionId: TEST_SESSION,
      seqs: [index + 1],
      detail: `seed-${String(index)}`,
      nature: 'reported',
    },
    status: overrides?.status ?? 'active',
    approvedBy: overrides?.approvedBy ?? 'direct',
    createdAt: overrides?.createdAt ?? ts,
    lastUsedAt: overrides?.lastUsedAt ?? ts,
    useCount: overrides?.useCount ?? 0,
    serialNo: overrides?.serialNo ?? index + 1,
    validFrom: overrides?.validFrom ?? ts,
    ...(overrides?.txId !== undefined ? { txId: overrides.txId } : {}),
    ...(overrides?.validTo !== undefined ? { validTo: overrides.validTo } : {}),
    ...(overrides?.supersededBy !== undefined ? { supersededBy: overrides.supersededBy } : {}),
    ...(overrides?.replaces !== undefined ? { replaces: overrides.replaces } : {}),
  }
}

describe('Opt R4 explicit dirty-ID SQLite diffing, audit pruning, cold lookups, and index sentinel', () => {
  it('updates only 1 dirty row in a 500-record SQLite store without disturbing or deleting the other 499 rows', async () => {
    const dir = await makeTempDir()
    const dbPath = resolveCoreDbPath(dir)
    const seedRecords = Array.from({ length: 500 }, (_, i) => makeRecord(i))
    const seedDb = openCoreDb(dbPath)
    seedDb.withImmediateTx((_db, prepare) => {
      for (const rec of seedRecords) upsertMemoryRecordInTx(prepare, rec)
      prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('commit_seq', '500')").run()
      bumpMemoryDocRevInTx(prepare)
    })

    // 1. Direct DAO explicit dirty-ID diff: mutate 1 record out of 500, verify writtenRows === 1
    const beforeDoc: MemoryDocument = {
      format: 2, cautious: false, drafts: [], records: seedRecords, approvals: [], evolutions: [],
    }
    const target = seedRecords[250]
    if (target === undefined) throw new Error('expected target record at index 250')
    const workingRecords = seedRecords.map(r => ({ ...r }))
    const mutatedRow = workingRecords[250]
    if (mutatedRow === undefined) throw new Error('expected working record at index 250')
    mutatedRow.text = 'Updated single target record #250 with explicit dirty-ID diffing.'

    const diff = reconcileWorkingRecords(beforeDoc.records, workingRecords)
    expect(diff.changed).toBe(true)
    expect([...diff.dirtyIds]).toEqual([target.id])
    expect(diff.deletedIds.size).toBe(0)
    // All 499 untouched working slots must restore exact reference identity to beforeDoc.records
    for (let i = 0; i < seedRecords.length; i += 1) {
      if (i === 250) expect(workingRecords[i]).not.toBe(seedRecords[i])
      else expect(workingRecords[i]).toBe(seedRecords[i])
    }

    const nextDoc: MemoryDocument = { ...beforeDoc, records: workingRecords }
    const txOut = seedDb.withImmediateTx((_db, prepare) => commitMemoryDocumentDiffInTx(prepare, beforeDoc, nextDoc, {
      dirtyRecordIds: diff.dirtyIds,
      deletedRecordIds: diff.deletedIds,
    }))
    expect(txOut.writtenRows).toBe(1)

    // 2. Zero delete-by-absence safety invariant: partial record list + explicit dirtyRecordIds NEVER deletes absent rows
    const partialTarget: MemoryRecord = { ...mutatedRow, text: 'Partial-view update #250 preserves all 499 absent rows.' }
    const partialNextDoc: MemoryDocument = { ...beforeDoc, records: [partialTarget] }
    const partialOut = seedDb.withImmediateTx((_db, prepare) => commitMemoryDocumentDiffInTx(prepare, nextDoc, partialNextDoc, {
      dirtyRecordIds: new Set([partialTarget.id]),
      deletedRecordIds: new Set(),
    }))
    expect(partialOut.writtenRows).toBe(1)

    const persistedAfterPartial = loadCoreMemoryState(seedDb)
    expect(persistedAfterPartial.memories.records).toHaveLength(500)
    expect(persistedAfterPartial.memories.records.find(r => r.id === partialTarget.id)?.text).toBe(partialTarget.text)
    expect(persistedAfterPartial.memories.records.find(r => r.id === seedRecords[0]?.id)?.text).toBe(seedRecords[0]?.text)
    expect(persistedAfterPartial.memories.records.find(r => r.id === seedRecords[499]?.id)?.text).toBe(seedRecords[499]?.text)
    closeCoreDb(dbPath)

    // 3. End-to-end MemoryStore.remember into the 500-record store writes 1 new row while keeping all 500 rows intact
    const store = await MemoryStore.open(dir)
    const view: MemoryView = { sessionId: TEST_SESSION, workspaceId: TEST_WORKSPACE }
    const written = await store.remember({
      scope: { kind: 'workspace', workspaceId: TEST_WORKSPACE },
      category: 'user_fact',
      kind: 'decision',
      topic: 'dirty-diff-e2e',
      text: 'Brand new record #501 appended cleanly alongside 500 existing records.',
      source: { sessionId: TEST_SESSION, seqs: [900], detail: 'e2e', nature: 'reported' },
    }, view)
    expect(written.state).toBe('active')
    const addedId = written.record?.id
    expect(addedId).toBeDefined()
    if (written.record?.bodyRef !== undefined) {
      const cardAbs = join(dir, 'files', written.record.bodyRef)
      expect(existsSync(cardAbs)).toBe(true)
      // Removing exported markdown card leaves authoritative SQLite rows untouched
      await unlink(cardAbs)
      expect(existsSync(cardAbs)).toBe(false)
      const persistedCheck = openCoreDb(dbPath)
      const reloaded = loadCoreMemoryState(persistedCheck)
      expect(reloaded.memories.records).toHaveLength(501)
      expect(reloaded.memories.records.find(r => r.id === addedId)?.text).toContain('#501')
      expect(reloaded.memories.records.find(r => r.id === partialTarget.id)?.text).toBe(partialTarget.text)
    }
    store.close()
  })

  it('prunes memory_ops and slot_history cleanly to configured bounded ceilings while leaving small tables untouched', async () => {
    const dir = await makeTempDir('avenlo-audit-prune-')
    const dbPath = resolveCoreDbPath(dir)
    const coreDb = openCoreDb(dbPath)

    coreDb.withImmediateTx((_db, prepare) => {
      const insOp = prepare('INSERT INTO memory_ops (tx_id, commit_seq, at, payload_json) VALUES (?, ?, ?, ?)')
      for (let i = 1; i <= 15; i += 1) {
        insOp.run(`tx_${String(i)}`, i, `2026-07-01T00:00:${String(i).padStart(2, '0')}.000Z`, JSON.stringify({ commitSeq: i }))
      }
      const insSlot = prepare('INSERT INTO slot_history (scope_key, slot_key, value_hash, at_ms) VALUES (?, ?, ?, ?)')
      for (let i = 1; i <= 12; i += 1) {
        insSlot.run('ws:a', 'project:port', `h_a_${String(i)}`, 1000 + i)
      }
      for (let i = 1; i <= 2; i += 1) {
        insSlot.run('ws:a', 'project:pkg', `h_b_${String(i)}`, 2000 + i)
      }
    })

    // Ceilings above current counts -> zero-delete no-op
    const noop = coreDb.withImmediateTx((_db, prepare) =>
      pruneBoundedAuditTablesInTx(prepare, { maxMemoryOps: 50, maxSlotHistoryPerSlot: 20 }),
    )
    expect(noop).toEqual({ prunedMemoryOps: 0, prunedSlotHistory: 0 })

    // Prune to 5 newest memory_ops and 3 newest slot_history per (scope_key, slot_key)
    const pruned = coreDb.withImmediateTx((_db, prepare) =>
      pruneBoundedAuditTablesInTx(prepare, { maxMemoryOps: 5, maxSlotHistoryPerSlot: 3 }),
    )
    expect(pruned).toEqual({ prunedMemoryOps: 10, prunedSlotHistory: 9 })

    const remaining = coreDb.withRead((_db, prepare) => ({
      opSeqs: (prepare('SELECT commit_seq FROM memory_ops ORDER BY seq ASC').all() as { commit_seq: number }[]).map(r => r.commit_seq),
      slotA: (prepare("SELECT value_hash FROM slot_history WHERE slot_key = 'project:port' ORDER BY id ASC")
        .all() as { value_hash: string }[]).map(r => r.value_hash),
      slotB: (prepare("SELECT value_hash FROM slot_history WHERE slot_key = 'project:pkg' ORDER BY id ASC")
        .all() as { value_hash: string }[]).map(r => r.value_hash),
    }), { opSeqs: [], slotA: [], slotB: [] })

    expect(remaining.opSeqs).toEqual([11, 12, 13, 14, 15])
    expect(remaining.slotA).toEqual(['h_a_10', 'h_a_11', 'h_a_12'])
    expect(remaining.slotB).toEqual(['h_b_1', 'h_b_2'])
  })

  it('retrieves retired and superseded cold rows via loadMemoryRecordById, loadMemoryRecordsByFactId, and loadMemoryRecordsByStatuses', async () => {
    const dir = await makeTempDir('avenlo-cold-lookup-')
    const dbPath = resolveCoreDbPath(dir)
    const coreDb = openCoreDb(dbPath)
    const sharedFactId = memoryId('fact_chain_001')
    const supersededRow = makeRecord(1, {
      id: memoryId('rec_cold_superseded'),
      factId: sharedFactId,
      status: 'superseded',
      supersededBy: memoryId('rec_hot_active'),
      validTo: '2026-07-02T00:00:00.000Z',
      text: 'Old port was 3000 before migration.',
    })
    const activeRow = makeRecord(2, {
      id: memoryId('rec_hot_active'),
      factId: sharedFactId,
      replaces: supersededRow.id,
      status: 'active',
      text: 'Current dev server port is 4173.',
    })
    const deletedRow = makeRecord(3, {
      id: memoryId('rec_cold_deleted'),
      status: 'deleted',
      text: 'Deleted temporary reminder.',
    })
    const expiredRow = makeRecord(4, {
      id: memoryId('rec_cold_expired'),
      status: 'expired',
      text: 'Expired weekend schedule note.',
    })

    coreDb.withImmediateTx((_db, prepare) => {
      for (const row of [supersededRow, activeRow, deletedRow, expiredRow]) upsertMemoryRecordInTx(prepare, row)
      bumpMemoryDocRevInTx(prepare)
    })

    const byId = loadMemoryRecordById(coreDb, supersededRow.id)
    expect(byId?.id).toBe(supersededRow.id)
    expect(byId?.status).toBe('superseded')
    expect(loadMemoryRecordById(coreDb, memoryId('non_existent_id'))).toBeUndefined()

    const byFact = loadMemoryRecordsByFactId(coreDb, sharedFactId)
    expect(byFact.map(r => r.id)).toEqual([supersededRow.id, activeRow.id])
    expect(loadMemoryRecordsByFactId(coreDb, memoryId('missing_fact'))).toEqual([])

    const coldRetired = loadMemoryRecordsByStatuses(coreDb, ['superseded', 'deleted'])
    expect(coldRetired.map(r => r.id)).toEqual([supersededRow.id, deletedRow.id])
    expect(loadMemoryRecordsByStatuses(coreDb, [])).toEqual([])
  })

  it('emits an explicit omittedBuckets sentinel in renderMemoryIndexBlock when topic buckets exceed the display limit', () => {
    const records: MemoryRecord[] = Array.from({ length: MAX_INDEX_BUCKETS + 3 }, (_, i) => makeRecord(i, {
      id: memoryId(`rec_idx_${String(i).padStart(2, '0')}`),
      domain: 'project',
      topic: `module-${String(i).padStart(2, '0')}`,
      text: `Module ${String(i)} convention note for index rendering.`,
    }))

    const rendered = renderMemoryIndexBlock({
      approvedRecords: records,
      coreIds: new Set(),
      maxBytes: 4096,
    })
    expect(rendered).toContain('<memory_index>')
    expect(Buffer.byteLength(rendered, 'utf8')).toBeLessThanOrEqual(4096)

    const match = /<memory_index>\n([\s\S]*?)\n<\/memory_index>/u.exec(rendered)
    expect(match?.[1]).toBeDefined()
    const parsed = JSON.parse(match?.[1] ?? '[]') as { bucket?: string; omittedBuckets?: number; hint?: string }[]
    const bucketEntries = parsed.filter(entry => typeof entry.bucket === 'string')
    const sentinel = parsed.find(entry => typeof entry.omittedBuckets === 'number')
    expect(bucketEntries).toHaveLength(MAX_INDEX_BUCKETS)
    expect(sentinel?.omittedBuckets).toBe(3)
    expect(sentinel?.hint).toContain('avenlo_memory_search')

    // Within display limit and generous budget -> no omittedBuckets sentinel emitted
    const smallRendered = renderMemoryIndexBlock({
      approvedRecords: records.slice(0, 4),
      coreIds: new Set(),
      maxBytes: 4096,
    })
    const smallMatch = /<memory_index>\n([\s\S]*?)\n<\/memory_index>/u.exec(smallRendered)
    const smallParsed = JSON.parse(smallMatch?.[1] ?? '[]') as { omittedBuckets?: number }[]
    expect(smallParsed.some(entry => entry.omittedBuckets !== undefined)).toBe(false)

    // Tight budget truncates displayed buckets and reports exact omitted count within byte ceiling
    const tightBudget = 320
    const tightRendered = renderMemoryIndexBlock({
      approvedRecords: records,
      coreIds: new Set(),
      maxBytes: tightBudget,
    })
    expect(Buffer.byteLength(tightRendered, 'utf8')).toBeLessThanOrEqual(tightBudget)
    const tightMatch = /<memory_index>\n([\s\S]*?)\n<\/memory_index>/u.exec(tightRendered)
    const tightParsed = JSON.parse(tightMatch?.[1] ?? '[]') as { bucket?: string; omittedBuckets?: number }[]
    const tightBuckets = tightParsed.filter(entry => typeof entry.bucket === 'string')
    const tightSentinel = tightParsed.find(entry => typeof entry.omittedBuckets === 'number')
    expect(tightSentinel?.omittedBuckets).toBe(records.length - tightBuckets.length)
  })

  it('preserves original serialNo and txId when mutate() reloads after cross-process SQLite advance', async () => {
    const dir = await makeTempDir('avenlo-cross-proc-beforebyid-')
    const dbPath = resolveCoreDbPath(dir)
    const coreDb = openCoreDb(dbPath)
    const recA = makeRecord(1, {
      id: memoryId('rec_cross_a'),
      serialNo: 10,
      txId: 'tx_original_a',
      text: 'Original fact A before cross-process advance.',
    })
    const recB = makeRecord(2, {
      id: memoryId('rec_cross_b'),
      serialNo: 20,
      txId: 'tx_other_proc_b',
      text: 'Fact B written by another process.',
    })
    coreDb.withImmediateTx((_db, prepare) => {
      upsertMemoryRecordInTx(prepare, recA)
      prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('commit_seq', '10')").run()
      bumpMemoryDocRevInTx(prepare)
    })
    const initial = loadCoreMemoryState(coreDb)
    const engine = new StorePersistenceEngine({
      dbPath,
      cardsExportDir: dir,
      coreDb,
      memories: initial.memories,
      recent: initial.recent,
      preferences: initial.preferences,
      docRev: initial.docRev,
      commitSeq: initial.commitSeq,
      limits: { maxRecentItems: 8, maxRecentBytes: 4096 },
      liveness: new WorkspaceLivenessCoordinator(),
      revisionHub: new RevisionObserverHub(),
    })
    try {
      // Warm usageOverlaySyncedOnce so subsequent mutate() takes the fast-path branch
      await engine.mutate((doc) => { doc.cautious = true })
      // Simulate another process writing recB and advancing docRev + commit_seq in SQLite
      coreDb.withImmediateTx((_db, prepare) => {
        upsertMemoryRecordInTx(prepare, recB)
        prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('commit_seq', '20')").run()
        bumpMemoryDocRevInTx(prepare)
      })
      // Now mutate existing recA on the stale instance: beforeById must be populated on reload!
      await engine.mutate((doc) => {
        const target = doc.records.find(r => r.id === recA.id)
        if (target !== undefined) target.text = 'Updated text on existing fact A after cross-process advance.'
      })
      const persistedA = loadMemoryRecordById(coreDb, recA.id)
      expect(persistedA?.text).toBe('Updated text on existing fact A after cross-process advance.')
      expect(persistedA?.serialNo).toBe(10)
      expect(persistedA?.txId).toBe('tx_original_a')
    } finally {
      engine.close()
    }
  })

  it('wires runtimeDb and usageTracker as beliefRecorder into MemoryV3Companion so 1-hop ripple refutations update in-memory overlay and survive flush', async () => {
    const dir = await makeTempDir('avenlo-ripple-belief-wire-')
    const dbPath = resolveCoreDbPath(dir)
    const coreDb = openCoreDb(dbPath)
    const engine = new StorePersistenceEngine({
      dbPath,
      cardsExportDir: dir,
      coreDb,
      memories: { format: 2, cautious: false, drafts: [], records: [], approvals: [], evolutions: [] },
      recent: emptyRecent(),
      preferences: emptyPreferences(),
      docRev: 1,
      commitSeq: 1,
      limits: { maxRecentItems: 8, maxRecentBytes: 4096 },
      liveness: new WorkspaceLivenessCoordinator(),
      revisionHub: new RevisionObserverHub(),
    })
    try {
      const oldAnchor = makeRecord(1, {
        id: memoryId('rec_ripple_old'),
        status: 'superseded',
        text: '平时爱吃花生日料和坚果甜点',
      })
      const newFact = makeRecord(2, {
        id: memoryId('rec_ripple_new'),
        replaces: oldAnchor.id,
        status: 'active',
        text: '新查出对花生严重过敏',
      })
      const dependent: MemoryRecord = {
        ...makeRecord(3, {
          id: memoryId('rec_ripple_dep'),
          status: 'active',
          text: '每周五常点招牌花生酱拌面',
        }),
        derivedFrom: [oldAnchor.id],
      }
      engine.v3.onRecordsCommitted([newFact], [oldAnchor], [newFact, dependent])
      const inMemoryBelief = engine.usageTracker.effectiveBeliefOf(dependent)
      expect(inMemoryBelief).toBeDefined()
      expect(inMemoryBelief?.refutingEvidence).toBeGreaterThan(0)
      expect(inMemoryBelief?.confidence).toBeLessThan(0.5)
      expect(engine.usageTracker.beliefMultiplierOf(dependent)).toBeLessThan(1)
      await engine.flushDirtyUsageStats()
      const persistedBelief = engine.runtimeDb.loadBeliefStates([dependent.id]).get(dependent.id)
      expect(persistedBelief?.refutingEvidence).toBeGreaterThan(0)
      expect(engine.usageTracker.effectiveBeliefOf(dependent)?.refutingEvidence).toBeGreaterThan(0)
    } finally {
      engine.close()
    }
  })

  it('detects lower-serial active sibling deletion in WriteGateSnapshot.slotRevs', () => {
    const lowRec = makeRecord(1, {
      id: memoryId('rec_slot_low'),
      serialNo: 3,
      text: '我平时使用 VS Code 作为代码编辑器',
    })
    const highRec = makeRecord(2, {
      id: memoryId('rec_slot_high'),
      serialNo: 10,
      text: 'I prefer Neovim as my code editor',
    })
    // Single-record slot preserves maxSerial compatibility
    expect(computeSlotRevs([highRec], ['user::editor'])).toEqual({ 'user::editor': 10 })
    // Multi-record slot encodes both maxSerial and count
    const baseSnap = captureWriteGateSnapshot(10, 1)
    const gate = buildTargetScopedWriteGate(baseSnap, [lowRec, highRec], [], ['user::editor'])
    expect(gate.slotRevs?.['user::editor']).not.toBe(10)
    // Deleting lower-serial sibling (lowRec) MUST be caught as rev-drift even though highRec still has serialNo 10
    const afterDeleteLow = validateWriteGateSnapshot(gate, {
      actualRev: 10,
      actualPolicyEpoch: 1,
      records: [highRec],
    })
    expect(afterDeleteLow.ok).toBe(false)
    if (!afterDeleteLow.ok) {
      expect(afterDeleteLow.stale.state).toBe('stale')
      expect(afterDeleteLow.stale.reason).toBe('rev-drift')
    }
  })

  it('exposes getVisibleRecordIncludingHistorical for active and superseded records while hiding deleted/forgotten/drafts', async () => {
    const dir = await makeTempDir('avenlo-historical-get-')
    const store = await MemoryStore.open(dir)
    const view: MemoryView = { sessionId: TEST_SESSION, workspaceId: TEST_WORKSPACE }
    try {
      const first = await store.remember({
        scope: { kind: 'workspace', workspaceId: TEST_WORKSPACE },
        category: 'user_fact',
        kind: 'decision',
        text: 'Initial project bundler was Webpack.',
        source: { sessionId: TEST_SESSION, seqs: [1], detail: 'h1', nature: 'reported' },
      }, view)
      const oldId = first.record?.id
      expect(oldId).toBeDefined()
      if (oldId === undefined) throw new Error('expected initial record id')
      const replaced = await store.correct({
        scope: { kind: 'workspace', workspaceId: TEST_WORKSPACE },
        category: 'user_fact',
        kind: 'decision',
        replaces: oldId,
        text: 'Project bundler migrated to Vite.',
        source: { sessionId: TEST_SESSION, seqs: [2], detail: 'h2', nature: 'reported' },
      }, view)
      const activeId = replaced.record?.id
      expect(activeId).toBeDefined()
      const toForget = await store.remember({
        scope: { kind: 'workspace', workspaceId: TEST_WORKSPACE },
        category: 'user_fact',
        kind: 'decision',
        text: 'Temporary sprint note to forget.',
        source: { sessionId: TEST_SESSION, seqs: [3], detail: 'h3', nature: 'reported' },
      }, view)
      const forgottenId = toForget.record?.id
      expect(forgottenId).toBeDefined()
      if (forgottenId !== undefined) await store.forget(forgottenId, undefined, undefined, view)
      const draft = await store.propose({
        scope: { kind: 'workspace', workspaceId: TEST_WORKSPACE },
        category: 'user_fact',
        kind: 'decision',
        text: 'Unapproved draft note.',
        source: { sessionId: TEST_SESSION, seqs: [4], detail: 'h4', nature: 'reported' },
      }, undefined, view)

      if (activeId !== undefined) expect(store.getVisibleRecordIncludingHistorical(activeId, view)?.status).toBe('active')
      expect(store.get(oldId, view)).toBeUndefined()
      expect(store.getVisibleRecordIncludingHistorical(oldId, view)?.status).toBe('superseded')
      if (forgottenId !== undefined) expect(store.getVisibleRecordIncludingHistorical(forgottenId, view)).toBeUndefined()
      expect(store.getVisibleRecordIncludingHistorical(draft.id, view)).toBeUndefined()
    } finally {
      store.close()
    }
  })

  it('bounds cold rows in working RAM, preserves disk-only cold rows across mutations, and queries cold rows via indexed fact_id', async () => {
    const dir = await makeTempDir('avenlo-hot-cold-tier-')
    const dbPath = resolveCoreDbPath(dir)
    const coreDb = openCoreDb(dbPath)
    const totalCold = COLD_MEMORY_RAM_WINDOW + 500
    const totalActive = 50
    const oldestColdId = memoryId('rec_cold_disk_only_0000')
    const oldestColdFactId = memoryId('fact_cold_disk_only_0000')
    const baseMs = Date.UTC(2025, 0, 1, 0, 0, 0)

    coreDb.withImmediateTx((_db, prepare) => {
      for (let i = 0; i < totalCold; i += 1) {
        const ts = new Date(baseMs + i * 60_000).toISOString()
        const status: MemoryRecord['status'] = i === 0
          ? 'superseded'
          : (['superseded', 'deleted', 'expired', 'invalidated'] as const)[i % 4] ?? 'superseded'
        const rec = makeRecord(i, {
          id: i === 0 ? oldestColdId : memoryId(`rec_cold_${String(i).padStart(4, '0')}`),
          factId: i === 0 ? oldestColdFactId : memoryId(`fact_cold_${String(i).padStart(4, '0')}`),
          status,
          createdAt: ts,
          lastUsedAt: ts,
          validFrom: ts,
          validTo: ts,
          text: `Archived cold history entry #${String(i)}`,
        })
        upsertMemoryRecordInTx(prepare, rec)
      }
      for (let i = 0; i < totalActive; i += 1) {
        const ts = new Date(baseMs + (totalCold + i) * 60_000).toISOString()
        const rec = makeRecord(totalCold + i, {
          id: memoryId(`rec_hot_${String(i).padStart(4, '0')}`),
          factId: memoryId(`fact_hot_${String(i).padStart(4, '0')}`),
          status: 'active',
          createdAt: ts,
          lastUsedAt: ts,
          validFrom: ts,
          text: `Active hot record #${String(i)} in working RAM`,
        })
        upsertMemoryRecordInTx(prepare, rec)
      }
      prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('commit_seq', ?)").run(String(totalCold + totalActive))
      bumpMemoryDocRevInTx(prepare)
    })

    // (a) Working RAM stays bounded to hot + COLD_MEMORY_RAM_WINDOW (does NOT load all 1,500 cold rows)
    const loaded = loadCoreMemoryState(coreDb)
    expect(loaded.hasDiskOnlyColdRows).toBe(true)
    expect(loaded.memories.records).toHaveLength(totalActive + COLD_MEMORY_RAM_WINDOW)
    expect(loaded.memories.records.some(r => r.id === oldestColdId)).toBe(false)

    // Verify EXPLAIN QUERY PLAN uses idx_memories_fact_id (O(log N), zero full-table scan)
    const planDetails = coreDb.withRead((_db, prepare) =>
      (prepare('EXPLAIN QUERY PLAN SELECT rowid, payload_json FROM memories WHERE fact_id = ? ORDER BY rowid ASC')
        .all(oldestColdFactId) as { detail?: string }[]).map(row => row.detail ?? ''), [])
    expect(planDetails.some(detail => detail.includes('idx_memories_fact_id'))).toBe(true)
    expect(planDetails.some(detail => detail.startsWith('SCAN memories'))).toBe(false)

    // Verify per-status cold-window query uses idx_memories_status_updated with zero full-table SCAN
    const coldPlanDetails = coreDb.withRead((_db, prepare) =>
      (prepare('EXPLAIN QUERY PLAN SELECT rowid, updated_at, payload_json FROM memories WHERE status = ? ORDER BY updated_at DESC LIMIT ?')
        .all('superseded', COLD_MEMORY_RAM_WINDOW + 1) as { detail?: string }[]).map(row => row.detail ?? ''), [])
    expect(coldPlanDetails.some(detail => detail.includes('SEARCH memories USING INDEX idx_memories_status_updated'))).toBe(true)
    expect(coldPlanDetails.some(detail => detail.startsWith('SCAN memories'))).toBe(false)

    // (b) Mutating active records in MemoryStore NEVER deletes disk-only cold rows in SQLite
    const store = await MemoryStore.open(dir)
    const view: MemoryView = { sessionId: TEST_SESSION, workspaceId: TEST_WORKSPACE }
    try {
      expect(store.listApproved(view)).toHaveLength(totalActive)
      const added = await store.remember({
        scope: { kind: 'workspace', workspaceId: TEST_WORKSPACE },
        category: 'user_fact',
        kind: 'decision',
        text: 'New hot record appended while 500 cold rows stay disk-only.',
        source: { sessionId: TEST_SESSION, seqs: [9001], detail: 'hot-cold', nature: 'reported' },
      }, view)
      expect(added.state).toBe('active')

      const diskCount = coreDb.withRead((_db, prepare) =>
        (prepare('SELECT COUNT(*) AS cnt FROM memories').get() as { cnt?: number } | undefined)?.cnt ?? 0, 0)
      expect(diskCount).toBe(totalCold + totalActive + 1)

      // (c) Transparent indexed SQLite lookup retrieves disk-only cold rows
      expect(store.get(oldestColdId, view)).toBeUndefined()
      expect(store.getVisibleRecordIncludingHistorical(oldestColdId, view)?.id).toBe(oldestColdId)
      expect(loadMemoryRecordById(coreDb, oldestColdId)?.status).toBe('superseded')
      expect(loadMemoryRecordsByFactId(coreDb, oldestColdFactId).map(r => r.id)).toEqual([oldestColdId])
      expect(store.history(view).some(r => r.id === oldestColdId)).toBe(true)
    } finally {
      store.close()
    }

    // Legacy DB without fact_id column upgrades idempotently and backfills fact_id
    const legacyDir = await makeTempDir('avenlo-legacy-factid-')
    const legacyPath = resolveCoreDbPath(legacyDir)
    const legacyDb = new DatabaseSync(legacyPath)
    const legacyRec = makeRecord(7, { id: memoryId('rec_leg_1'), factId: memoryId('fact_leg_1') })
    legacyDb.exec(`
      CREATE TABLE memories (
        id TEXT PRIMARY KEY, status TEXT NOT NULL, category TEXT NOT NULL, kind TEXT NOT NULL,
        scope_kind TEXT NOT NULL, scope_id TEXT, text TEXT NOT NULL, serial_no INTEGER,
        valid_from TEXT, valid_to TEXT, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL
      );
    `)
    legacyDb.prepare(
      'INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(legacyRec.id, legacyRec.status, legacyRec.category, legacyRec.kind ?? 'decision', 'workspace', String(TEST_WORKSPACE), legacyRec.text, 1, null, null, legacyRec.createdAt, JSON.stringify(legacyRec))
    initAvenloCoreSchema(legacyDb)
    const backfilled = legacyDb.prepare('SELECT fact_id FROM memories WHERE id = ?').get(legacyRec.id) as { fact_id?: string } | undefined
    expect(backfilled?.fact_id).toBe(legacyRec.factId)
    legacyDb.close()
  })

  it('bounds memory_evolutions and memory_approvals in both SQLite and in-memory document parity', async () => {
    const dir = await makeTempDir('avenlo-audit-evo-cap-')
    const dbPath = resolveCoreDbPath(dir)
    const coreDb = openCoreDb(dbPath)
    const overEvoCount = DEFAULT_MAX_MEMORY_EVOLUTIONS + 25
    const overAppCount = DEFAULT_MAX_MEMORY_APPROVALS + 20

    const beforeDoc: MemoryDocument = { format: 2, cautious: false, drafts: [], records: [], approvals: [], evolutions: [] }
    const nextDoc: MemoryDocument = {
      format: 2,
      cautious: false,
      drafts: [],
      records: [],
      approvals: Array.from({ length: overAppCount }, (_, i) => ({
        id: `app_${String(i).padStart(4, '0')}`,
        at: `2026-07-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
        drafts: [],
        approve: [],
        reject: [],
      })),
      evolutions: Array.from({ length: overEvoCount }, (_, i) => ({
        id: `evo_${String(i).padStart(4, '0')}`,
        kind: 'replace' as const,
        at: `2026-07-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
        oldIds: [],
        newIds: [],
        before: [],
        guards: [],
        summary: `evo-${String(i)}`,
      })),
    }

    coreDb.withImmediateTx((_db, prepare) => commitMemoryDocumentDiffInTx(prepare, beforeDoc, nextDoc, { dirtyRecordIds: new Set() }))
    expect(nextDoc.evolutions).toHaveLength(DEFAULT_MAX_MEMORY_EVOLUTIONS)
    expect(nextDoc.approvals).toHaveLength(DEFAULT_MAX_MEMORY_APPROVALS)
    expect(nextDoc.evolutions[0]?.id).toBe('evo_0025')
    expect(nextDoc.approvals[0]?.id).toBe('app_0020')

    const reloaded = loadCoreMemoryState(coreDb)
    expect(reloaded.memories.evolutions).toHaveLength(DEFAULT_MAX_MEMORY_EVOLUTIONS)
    expect(reloaded.memories.approvals).toHaveLength(DEFAULT_MAX_MEMORY_APPROVALS)
    expect(reloaded.memories.evolutions[0]?.id).toBe('evo_0025')
    expect(reloaded.memories.approvals[0]?.id).toBe('app_0020')

    const customPruned = coreDb.withImmediateTx((_db, prepare) =>
      pruneBoundedAuditTablesInTx(prepare, { maxMemoryEvolutions: 10, maxMemoryApprovals: 8 }),
    )
    expect(customPruned.prunedMemoryEvolutions).toBe(DEFAULT_MAX_MEMORY_EVOLUTIONS - 10)
    expect(customPruned.prunedMemoryApprovals).toBe(DEFAULT_MAX_MEMORY_APPROVALS - 8)
  })

  it('detects bilingual sibling conflicts in planSubagentSettlement and runs cooperative idle short-term expiration', async () => {
    const view: MemoryView = { sessionId: TEST_SESSION, workspaceId: TEST_WORKSPACE }
    const plan = planSubagentSettlement([
      {
        proposalId: 'sp_zh_city',
        rootSessionId: TEST_SESSION,
        subagentSessionId: 'sub-zh',
        workspaceId: TEST_WORKSPACE,
        baseCommitSeq: 1,
        trustTier: 'T2_CONSOLIDATED',
        tainted: false,
        status: 'pending',
        payloadJson: JSON.stringify({ text: '我住在上海', category: 'user_fact', domain: 'daily', kind: 'profile', evidenceRefs: ['a.md'] }),
        createdAt: '2026-07-01T00:00:00.000Z',
      },
      {
        proposalId: 'sp_en_city',
        rootSessionId: TEST_SESSION,
        subagentSessionId: 'sub-en',
        workspaceId: TEST_WORKSPACE,
        baseCommitSeq: 1,
        trustTier: 'T2_CONSOLIDATED',
        tainted: false,
        status: 'pending',
        payloadJson: JSON.stringify({ text: 'I live in Beijing', category: 'user_fact', domain: 'daily', kind: 'profile', evidenceRefs: ['b.md'] }),
        createdAt: '2026-07-01T00:00:01.000Z',
      },
    ], TEST_SESSION, view)

    expect(plan.rejectedIds).toEqual([])
    expect(plan.entries).toHaveLength(2)
    expect(plan.entries.every(entry => entry.isSiblingConflict && entry.requiresReview && entry.draftReason === 'concurrent-conflict')).toBe(true)

    // Cooperative idle expiration flags stale zero-reuse short_term records while preserving T0_OWNER records
    const dir = await makeTempDir('avenlo-idle-expire-')
    const dbPath = resolveCoreDbPath(dir)
    const coreDb = openCoreDb(dbPath)
    const oldTs = '2025-01-01T00:00:00.000Z'
    const expirableId = memoryId('rec_short_expired')
    const ownerImmortalId = memoryId('rec_owner_immortal')
    coreDb.withImmediateTx((_db, prepare) => {
      upsertMemoryRecordInTx(prepare, {
        ...makeRecord(1, {
          id: expirableId,
          status: 'active',
          domain: 'daily',
          kind: 'profile',
          useCount: 0,
          createdAt: oldTs,
          lastUsedAt: oldTs,
          validFrom: oldTs,
          text: '临时今天下午去取快递',
        }),
        tier: 'short_term',
        reusableKind: 'ephemeral',
        trustTier: 'T2_CONSOLIDATED',
        reuseCount: 0,
      })
      upsertMemoryRecordInTx(prepare, {
        ...makeRecord(2, {
          id: ownerImmortalId,
          status: 'active',
          domain: 'daily',
          kind: 'profile',
          useCount: 0,
          createdAt: oldTs,
          lastUsedAt: oldTs,
          validFrom: oldTs,
          text: '核心主人指令永不过期',
        }),
        tier: 'short_term',
        reusableKind: 'ephemeral',
        trustTier: 'T0_OWNER',
        reuseCount: 0,
      })
      prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('commit_seq', '2')").run()
      bumpMemoryDocRevInTx(prepare)
    })

    const store = await MemoryStore.open(dir)
    try {
      const summary = await store.runIdleTick({ maxL1Ms: 500 })
      expect(summary.ranL1).toContain('short-term-expiration')
      expect(store.get(expirableId, view)).toBeUndefined()
      expect(store.getForgettable(expirableId, view)?.status).toBe('stale_suspect')
      expect(store.get(ownerImmortalId, view)?.status).toBe('active')
    } finally {
      store.close()
    }
  })
})
