/**
 * `avenlo-core.sqlite` Memory 领域按行增量持久化 DAO：
 * - 单条记忆新增/更新/遗忘仅写受影响行（消除全表 JSON 序列化写放大）；
 * - 使用 `INSERT ... ON CONFLICT(id) DO UPDATE` 精确触发 `trg_memories_cascade_persona_evidence_update` 物理级联；
 * - 统一在 `memory_meta` 维护 `doc_rev` 与 `commit_seq` 跨进程水位线，零文件锁、零 `.json` 伴生文件。
 */
import { existsSync } from 'node:fs'
import type { StatementSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { AvenloCoreDbService } from './core-db.ts'
import {
  parseApprovalRecord,
  parseMemoryDraft,
  parseMemoryEvolution,
  parseMemoryRecord,
  parseRecentNote,
  type MemoryDocument,
  type RecentDocument,
} from './durable.ts'
import { emptyPreferences, parsePreferenceEntry, type MemoryPreferencesDocument } from './preferences.ts'
import { emptyMemories, emptyRecent } from './store-policy.ts'
import type { ApprovalRecord, MemoryDraft, MemoryEvolution, MemoryId, MemoryPreference, MemoryRecord, RecentNote } from './types.ts'

/** 从 `avenlo-core.sqlite` 加载的完整记忆领域快照与水位线。 */
export interface LoadedCoreMemoryState {
  readonly memories: MemoryDocument
  readonly recent: RecentDocument
  readonly preferences: MemoryPreferencesDocument
  readonly commitSeq: number
  readonly docRev: number
}

/** 轻量跨进程水位线探针结果。 */
export interface CoreMemoryWatermarks {
  readonly commitSeq: number
  readonly docRev: number
  readonly sqliteDataVersion: number
}

function scopeIdOf(record: Pick<MemoryRecord, 'scope'>): string | null {
  if (record.scope.kind === 'workspace') return String(record.scope.workspaceId)
  if (record.scope.kind === 'session') return String(record.scope.sessionId)
  return null
}

function recentScopeColumns(note: RecentNote): { readonly scopeKind: string; readonly scopeId: string | null } {
  if (note.workspaceId !== undefined) return { scopeKind: 'workspace', scopeId: note.workspaceId }
  return { scopeKind: 'session', scopeId: String(note.source.sessionId) }
}

/** 在当前 SQLite 语句上下文读取 `memory_meta.doc_rev`（未初始化时为 `0`）。 */
export function readMemoryDocRevFromStmt(prepare: (sql: string) => StatementSync): number {
  const row = prepare("SELECT value FROM memory_meta WHERE key = 'doc_rev'").get() as { value?: string } | undefined
  if (typeof row?.value !== 'string') return 0
  const parsed = Number(row.value)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

/** 在当前 `BEGIN IMMEDIATE` 事务中原子递增 `memory_meta.doc_rev` 并返回最新修订号。 */
export function bumpMemoryDocRevInTx(prepare: (sql: string) => StatementSync): number {
  const next = readMemoryDocRevFromStmt(prepare) + 1
  prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('doc_rev', ?)").run(String(next))
  return next
}

/** 在已有 SQLite 连接上读取全部 Memory 领域表并严格校验反序列化。 */
export function loadCoreMemoryStateFromStmt(prepare: (sql: string) => StatementSync): LoadedCoreMemoryState {
  const hasMemories = prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memories'").get()
  if (hasMemories === undefined) {
    return {
      memories: emptyMemories(),
      recent: emptyRecent(),
      preferences: emptyPreferences(),
      commitSeq: 0,
      docRev: 0,
    }
  }
  const metaRows = prepare(
    "SELECT key, value FROM memory_meta WHERE key IN ('cautious', 'commit_seq', 'doc_rev')",
  ).all() as { key?: string; value?: string }[]
  const metaMap = new Map<string, string>()
  for (const row of metaRows) {
    if (typeof row.key === 'string' && typeof row.value === 'string') metaMap.set(row.key, row.value)
  }
  const cautious = metaMap.get('cautious') === '1'
  const rawCommitSeq = Number(metaMap.get('commit_seq') ?? '0')
  const commitSeq = Number.isSafeInteger(rawCommitSeq) && rawCommitSeq >= 0 ? rawCommitSeq : 0
  const rawDocRev = Number(metaMap.get('doc_rev') ?? '0')
  const docRev = Number.isSafeInteger(rawDocRev) && rawDocRev >= 0 ? rawDocRev : 0

  const recordRows = prepare('SELECT payload_json FROM memories ORDER BY rowid ASC').all() as { payload_json: string }[]
  const draftRows = prepare('SELECT payload_json FROM memory_drafts ORDER BY rowid ASC').all() as { payload_json: string }[]
  const approvalRows = prepare('SELECT payload_json FROM memory_approvals ORDER BY rowid ASC').all() as { payload_json: string }[]
  const evolutionRows = prepare('SELECT payload_json FROM memory_evolutions ORDER BY rowid ASC').all() as { payload_json: string }[]
  const recentRows = prepare('SELECT payload_json FROM memory_recent_notes ORDER BY rowid ASC').all() as { payload_json: string }[]
  const prefRows = prepare('SELECT payload_json FROM memory_preferences ORDER BY rowid ASC').all() as { payload_json: string }[]

  const records: MemoryRecord[] = recordRows.map(r => parseMemoryRecord(JSON.parse(r.payload_json)))
  const drafts: MemoryDraft[] = draftRows.map(r => parseMemoryDraft(JSON.parse(r.payload_json)))
  const approvals: ApprovalRecord[] = approvalRows.map(r => parseApprovalRecord(JSON.parse(r.payload_json)))
  const evolutions: MemoryEvolution[] = evolutionRows.map(r => parseMemoryEvolution(JSON.parse(r.payload_json)))
  const notes: RecentNote[] = recentRows.map(r => parseRecentNote(JSON.parse(r.payload_json)))
  const prefItems: MemoryPreference[] = prefRows.map(r => parsePreferenceEntry(JSON.parse(r.payload_json)))

  const allIds = [...drafts, ...records].map(item => item.id)
  if (new Set(allIds).size !== allIds.length) throw new Error('memory: duplicate durable identity')

  return {
    memories: { format: 2, drafts, records, approvals, evolutions, cautious },
    recent: { format: 1, notes },
    preferences: { version: 1, items: prefItems },
    commitSeq,
    docRev,
  }
}

/**
 * 首次加载或全量同步 Memory 领域状态：
 * - 数据库文件尚未创建时零落盘返回空状态；
 * - 文件存在但损坏或校验失败时严格上抛（Fail-Closed，绝不当作空库覆盖）。
 */
export function loadCoreMemoryState(coreDb: AvenloCoreDbService): LoadedCoreMemoryState {
  if (!existsSync(coreDb.dbPath)) {
    return {
      memories: emptyMemories(),
      recent: emptyRecent(),
      preferences: emptyPreferences(),
      commitSeq: 0,
      docRev: 0,
    }
  }
  let capturedError: unknown
  const loaded = coreDb.withDb(
    'readonly',
    (_db, prepare) => loadCoreMemoryStateFromStmt(prepare),
    (err) => { capturedError = err },
  )
  if (capturedError !== undefined) {
    throw capturedError instanceof Error ? capturedError : new Error('memory: failed to load core memory state', { cause: capturedError })
  }
  if (loaded === undefined) throw new Error(`memory: failed to open core database at ${coreDb.dbPath}`)
  return loaded
}

/** 构造可安全变更的工作区内存副本，异常回滚时绝不污染已提交快照。 */
export function cloneWorkingMemoryDocument(doc: MemoryDocument, cloneRecords: boolean): MemoryDocument {
  return {
    format: doc.format,
    cautious: doc.cautious,
    drafts: doc.drafts.map(d => ({ ...d })),
    records: cloneRecords ? doc.records.map(r => ({ ...r })) : [...doc.records],
    approvals: [...doc.approvals],
    evolutions: [...doc.evolutions],
  }
}

/** 构造可安全变更的近期要点工作副本。 */
export function cloneWorkingRecent(doc: RecentDocument): RecentDocument {
  return { format: 1, notes: doc.notes.map(n => ({ ...n, shadowedSeqs: [...n.shadowedSeqs] })) }
}

/** 构造可安全变更的偏好设置工作副本。 */
export function cloneWorkingPreferences(doc: MemoryPreferencesDocument): MemoryPreferencesDocument {
  return { version: 1, items: doc.items.map(item => ({ ...item })) }
}

/** 纯只读探测跨进程水位线（库缺失时零落盘返回全 0）。 */
export function readCoreMemoryWatermarks(coreDb: AvenloCoreDbService): CoreMemoryWatermarks {
  return coreDb.withRead((_db, prepare) => {
    const dvRow = prepare('PRAGMA data_version').get() as { data_version?: number } | undefined
    const sqliteDataVersion = typeof dvRow?.data_version === 'number' ? dvRow.data_version : 0
    const hasMeta = prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_meta'").get()
    if (hasMeta === undefined) return { commitSeq: 0, docRev: 0, sqliteDataVersion }
    const rows = prepare("SELECT key, value FROM memory_meta WHERE key IN ('commit_seq', 'doc_rev')")
      .all() as { key?: string; value?: string }[]
    let commitSeq = 0
    let docRev = 0
    for (const row of rows) {
      const n = Number(row.value)
      if (!Number.isSafeInteger(n) || n < 0) continue
      if (row.key === 'commit_seq') commitSeq = n
      else if (row.key === 'doc_rev') docRev = n
    }
    return { commitSeq, docRev, sqliteDataVersion }
  }, { commitSeq: 0, docRev: 0, sqliteDataVersion: 0 })
}

/** 单行增量 UPSERT 记忆记录（精确触发 `AFTER UPDATE OF status ON memories` 物理级联触发器）。 */
export function upsertMemoryRecordInTx(prepare: (sql: string) => StatementSync, row: MemoryRecord): void {
  prepare(`
    INSERT INTO memories (
      id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      status = excluded.status,
      category = excluded.category,
      kind = excluded.kind,
      scope_kind = excluded.scope_kind,
      scope_id = excluded.scope_id,
      text = excluded.text,
      serial_no = excluded.serial_no,
      valid_from = excluded.valid_from,
      valid_to = excluded.valid_to,
      updated_at = excluded.updated_at,
      payload_json = excluded.payload_json
  `).run(
    row.id,
    row.status,
    row.category,
    row.kind ?? 'profile',
    row.scope.kind,
    scopeIdOf(row),
    row.text,
    row.serialNo ?? null,
    row.validFrom ?? null,
    row.validTo ?? null,
    row.lastUsedAt || row.createdAt,
    JSON.stringify(row),
  )
}

function diffAndSyncKeyedTable<T extends { readonly id: string }>(params: {
  readonly before: readonly T[]
  readonly next: readonly T[]
  readonly upsert: (item: T) => void
  readonly remove: (id: string) => void
}): number {
  const beforeById = new Map<string, T>()
  for (const item of params.before) beforeById.set(item.id, item)
  const nextIds = new Set<string>()
  let writes = 0
  for (const item of params.next) {
    nextIds.add(item.id)
    const prev = beforeById.get(item.id)
    if (prev === undefined || (prev !== item && !isDeepStrictEqual(prev, item))) {
      params.upsert(item)
      writes += 1
    }
  }
  for (const prevId of beforeById.keys()) {
    if (!nextIds.has(prevId)) {
      params.remove(prevId)
      writes += 1
    }
  }
  return writes
}

/**
 * 在已有 `BEGIN IMMEDIATE` 事务内按行增量持久化 `MemoryDocument` 变更：
 * 仅对新增/变更/删除的 `memories`、`memory_drafts`、`memory_approvals`、`memory_evolutions` 行执行 SQL，
 * 并递增 `memory_meta.doc_rev`。
 */
export function commitMemoryDocumentDiffInTx(
  prepare: (sql: string) => StatementSync,
  before: MemoryDocument,
  next: MemoryDocument,
): { readonly writtenRows: number; readonly docRev: number } {
  let writtenRows = 0
  const deleteMemory = prepare('DELETE FROM memories WHERE id = ?')
  writtenRows += diffAndSyncKeyedTable({
    before: before.records,
    next: next.records,
    upsert: (row) => { upsertMemoryRecordInTx(prepare, row) },
    remove: (id) => { deleteMemory.run(id) },
  })

  const upsertDraft = prepare(`
    INSERT INTO memory_drafts (id, created_at, payload_json) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET created_at = excluded.created_at, payload_json = excluded.payload_json
  `)
  const deleteDraft = prepare('DELETE FROM memory_drafts WHERE id = ?')
  writtenRows += diffAndSyncKeyedTable({
    before: before.drafts,
    next: next.drafts,
    upsert: (row) => { upsertDraft.run(row.id, row.createdAt, JSON.stringify(row)) },
    remove: (id) => { deleteDraft.run(id) },
  })

  const upsertApproval = prepare(`
    INSERT INTO memory_approvals (id, created_at, payload_json) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET created_at = excluded.created_at, payload_json = excluded.payload_json
  `)
  const deleteApproval = prepare('DELETE FROM memory_approvals WHERE id = ?')
  writtenRows += diffAndSyncKeyedTable({
    before: before.approvals,
    next: next.approvals,
    upsert: (row) => { upsertApproval.run(row.id, row.at, JSON.stringify(row)) },
    remove: (id) => { deleteApproval.run(id) },
  })

  const upsertEvolution = prepare(`
    INSERT INTO memory_evolutions (id, created_at, payload_json) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET created_at = excluded.created_at, payload_json = excluded.payload_json
  `)
  const deleteEvolution = prepare('DELETE FROM memory_evolutions WHERE id = ?')
  writtenRows += diffAndSyncKeyedTable({
    before: before.evolutions,
    next: next.evolutions,
    upsert: (row) => { upsertEvolution.run(row.id, row.at, JSON.stringify(row)) },
    remove: (id) => { deleteEvolution.run(id) },
  })

  if (before.cautious !== next.cautious) {
    prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('cautious', ?)").run(next.cautious ? '1' : '0')
    writtenRows += 1
  }

  const docRev = writtenRows > 0 ? bumpMemoryDocRevInTx(prepare) : readMemoryDocRevFromStmt(prepare)
  return { writtenRows, docRev }
}

/** 在已有 `BEGIN IMMEDIATE` 事务内按行增量更新 `memory_recent_notes` 表。 */
export function commitRecentNotesDiffInTx(
  prepare: (sql: string) => StatementSync,
  beforeNotes: readonly RecentNote[],
  nextNotes: readonly RecentNote[],
): { readonly writtenRows: number; readonly docRev: number } {
  const upsertNote = prepare(`
    INSERT INTO memory_recent_notes (id, scope_kind, scope_id, shared, updated_at, payload_json)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      scope_kind = excluded.scope_kind,
      scope_id = excluded.scope_id,
      shared = excluded.shared,
      updated_at = excluded.updated_at,
      payload_json = excluded.payload_json
  `)
  const deleteNote = prepare('DELETE FROM memory_recent_notes WHERE id = ?')
  const writtenRows = diffAndSyncKeyedTable({
    before: beforeNotes,
    next: nextNotes,
    upsert: (note) => {
      const scope = recentScopeColumns(note)
      upsertNote.run(note.id, scope.scopeKind, scope.scopeId, note.sharing === 'shared' ? 1 : 0, note.at, JSON.stringify(note))
    },
    remove: (id) => { deleteNote.run(id) },
  })
  const docRev = writtenRows > 0 ? bumpMemoryDocRevInTx(prepare) : readMemoryDocRevFromStmt(prepare)
  return { writtenRows, docRev }
}

/** 在已有 `BEGIN IMMEDIATE` 事务内单行 UPSERT 一条置顶/重要度偏好并推进 `doc_rev`。 */
export function upsertPreferenceInTx(
  prepare: (sql: string) => StatementSync,
  pref: MemoryPreference,
): number {
  prepare(`
    INSERT INTO memory_preferences (fact_id, updated_at, payload_json)
    VALUES (?, ?, ?)
    ON CONFLICT(fact_id) DO UPDATE SET
      updated_at = excluded.updated_at,
      payload_json = excluded.payload_json
  `).run(pref.factId, pref.updatedAt, JSON.stringify(pref))
  return bumpMemoryDocRevInTx(prepare)
}

/** 在已有 `BEGIN IMMEDIATE` 事务内仅更新指定记忆记录的使用统计列与载荷（供脏用量回写）。 */
export function updateMemoryRecordsUsageInTx(
  prepare: (sql: string) => StatementSync,
  records: readonly MemoryRecord[],
  updatedIds: ReadonlySet<MemoryId>,
): number {
  if (updatedIds.size === 0) return readMemoryDocRevFromStmt(prepare)
  for (const row of records) {
    if (updatedIds.has(row.id)) upsertMemoryRecordInTx(prepare, row)
  }
  return bumpMemoryDocRevInTx(prepare)
}
