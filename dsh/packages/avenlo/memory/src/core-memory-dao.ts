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
  readonly tombstonesRev: number
  readonly prospectiveRev: number
  readonly sqliteDataVersion: number
  readonly localWriteSeq: number
  readonly fastSkipped?: boolean
}

/** `readCoreMemoryWatermarks` 可选的已知水位线快跳提示。 */
export interface KnownCoreMemoryWatermarks {
  readonly commitSeq: number
  readonly docRev: number
  readonly tombstonesRev: number
  readonly prospectiveRev: number
  readonly sqliteDataVersion: number
  readonly localWriteSeq: number
}

function scopeIdOf(record: Pick<MemoryRecord, 'scope'>): string | null {
  if (record.scope.kind === 'workspace') return String(record.scope.workspaceId)
  if (record.scope.kind === 'session') return String(record.scope.sessionId)
  return null
}

function recentScopeColumns(note: RecentNote): { readonly scopeKind: string; readonly scopeId: string | null } {
  if (note.sharing !== 'shared') return { scopeKind: 'session', scopeId: String(note.source.sessionId) }
  if (note.workspaceId !== undefined) return { scopeKind: 'workspace', scopeId: note.workspaceId }
  return { scopeKind: 'global', scopeId: null }
}

/** 在当前 SQLite 语句上下文读取 `memory_meta.doc_rev`（未初始化时为 `0`）。 */
export function readMemoryDocRevFromStmt(prepare: (sql: string) => StatementSync): number {
  const row = prepare("SELECT value FROM memory_meta WHERE key = 'doc_rev'").get() as { value?: string } | undefined
  if (typeof row?.value !== 'string') return 0
  const parsed = Number(row.value)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

/** 在当前事务语句上下文读取 `memory_meta` 核心领域修订水位（`doc_rev` 与 `commit_seq`）。 */
export function readMemoryCoreRevsFromStmt(
  prepare: (sql: string) => StatementSync,
): { readonly docRev: number; readonly commitSeq: number } {
  const rows = prepare("SELECT key, value FROM memory_meta WHERE key IN ('doc_rev', 'commit_seq')")
    .all() as { key?: string; value?: string }[]
  let docRev = 0
  let commitSeq = 0
  for (const row of rows) {
    const parsed = Number(row.value)
    if (!Number.isSafeInteger(parsed) || parsed < 0) continue
    if (row.key === 'doc_rev') docRev = parsed
    else if (row.key === 'commit_seq') commitSeq = parsed
  }
  return { docRev, commitSeq }
}

/** 在当前 `BEGIN IMMEDIATE` 事务中原子递增 `memory_meta.doc_rev` 并返回最新修订号。 */
export function bumpMemoryDocRevInTx(prepare: (sql: string) => StatementSync): number {
  const next = readMemoryDocRevFromStmt(prepare) + 1
  prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('doc_rev', ?)").run(String(next))
  return next
}

function emptyCoreMemoryState(): LoadedCoreMemoryState {
  return {
    memories: emptyMemories(),
    recent: emptyRecent(),
    preferences: emptyPreferences(),
    commitSeq: 0,
    docRev: 0,
  }
}

const REQUIRED_MEMORY_TABLES = [
  'memories',
  'memory_meta',
  'memory_drafts',
  'memory_approvals',
  'memory_evolutions',
  'memory_recent_notes',
  'memory_preferences',
  'memory_cues',
  'memory_tombstones',
  'memory_ripple_dismissals',
  'memory_ops',
] as const

const REQUIRED_MEMORY_TABLES_SQL = REQUIRED_MEMORY_TABLES.map(name => `'${name}'`).join(', ')

/** 在已有 SQLite 连接上读取全部 Memory 领域表并严格校验反序列化。 */
export function loadCoreMemoryStateFromStmt(prepare: (sql: string) => StatementSync): LoadedCoreMemoryState {
  const tableRows = prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${REQUIRED_MEMORY_TABLES_SQL})`,
  ).all() as { name?: string }[]
  const tables = new Set(tableRows.map(row => row.name).filter((name): name is string => typeof name === 'string'))
  if (tables.size === 0) return emptyCoreMemoryState()
  const hasMemories = tables.has('memories')
  if (tables.size === 1 && hasMemories) {
    // Companion standalone client pre-creates an empty `memories` table for cascade triggers
    // before Memory initializes its full schema.
    if (prepare('SELECT 1 FROM memories LIMIT 1').get() === undefined) return emptyCoreMemoryState()
    throw new Error('memory: core database contains memories rows without memory_meta table')
  }
  for (const required of REQUIRED_MEMORY_TABLES) {
    if (!tables.has(required)) throw new Error(`memory: core database is missing ${required} table`)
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

function isRecoverableReadonlyOpenError(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof SyntaxError || error.message.startsWith('memory:')) return false
  const errstr = (error as { errstr?: unknown }).errstr
  const detail = typeof errstr === 'string' ? `${error.message} ${errstr}` : error.message
  if (/not a database|malformed|corrupt|no such table/iu.test(detail)) return false
  return /readonly|busy|locked|unable to open|wal|shm/iu.test(detail)
}

/**
 * 首次加载或全量同步 Memory 领域状态：
 * - 数据库文件尚未创建时零落盘返回空状态；
 * - 命中脏 WAL / 短暂锁竞争导致只读打开失败时执行一次无建表 WAL 恢复后重试；
 * - 文件存在但损坏或校验失败时严格上抛（Fail-Closed，绝不当作空库覆盖）。
 */
export function loadCoreMemoryState(
  coreDb: AvenloCoreDbService,
  options?: { readonly allowRecovery?: boolean },
): LoadedCoreMemoryState {
  if (!existsSync(coreDb.dbPath)) return emptyCoreMemoryState()
  const allowRecovery = options?.allowRecovery ?? true
  let capturedError: unknown
  const loaded = coreDb.withDb(
    'readonly',
    (_db, prepare) => loadCoreMemoryStateFromStmt(prepare),
    (err) => { capturedError = err },
  )
  if (loaded !== undefined && capturedError === undefined) return loaded
  if (allowRecovery && loaded === undefined && isRecoverableReadonlyOpenError(capturedError) && coreDb.recoverWalForRead()) {
    let retryError: unknown
    const retried = coreDb.withDb(
      'readonly',
      (_db, prepare) => loadCoreMemoryStateFromStmt(prepare),
      (err) => { retryError = err },
    )
    if (retried !== undefined && retryError === undefined) return retried
    capturedError = retryError ?? capturedError
  }
  if (capturedError !== undefined) {
    throw capturedError instanceof Error ? capturedError : new Error('memory: failed to load core memory state', { cause: capturedError })
  }
  throw new Error(`memory: failed to open core database at ${coreDb.dbPath}`)
}

function hasMemoriesTable(prepare: (sql: string) => StatementSync): boolean {
  return prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memories'").get() !== undefined
}

/**
 * 按主键 ID 从 `avenlo-core.sqlite` 按需读取单条记忆记录（含已退役/冷层历史行，不加载整表）。
 * @param coreDb - 共享核心 SQLite 服务实例。
 * @param id - 目标记忆记录 ID。
 * @returns 校验反序列化后的记忆记录；不存在时返回 `undefined`。
 */
export function loadMemoryRecordById(coreDb: AvenloCoreDbService, id: MemoryId): MemoryRecord | undefined {
  if (!existsSync(coreDb.dbPath)) return undefined
  return coreDb.withRead((_db, prepare) => {
    if (!hasMemoriesTable(prepare)) return undefined
    const row = prepare('SELECT payload_json FROM memories WHERE id = ? LIMIT 1').get(id) as { payload_json?: string } | undefined
    return typeof row?.payload_json === 'string' ? parseMemoryRecord(JSON.parse(row.payload_json)) : undefined
  }, undefined)
}

/**
 * 按 `factId` 从 `avenlo-core.sqlite` 按需读取同一事实演进链下的全部记忆记录（含冷层退役版本）。
 * @param coreDb - 共享核心 SQLite 服务实例。
 * @param factId - 目标事实标识。
 * @returns 按插入顺序排列的同事实记忆记录列表；库缺失时返回空数组。
 */
export function loadMemoryRecordsByFactId(coreDb: AvenloCoreDbService, factId: MemoryId): MemoryRecord[] {
  if (!existsSync(coreDb.dbPath)) return []
  return coreDb.withRead((_db, prepare) => {
    if (!hasMemoriesTable(prepare)) return []
    const rows = prepare("SELECT payload_json FROM memories WHERE json_extract(payload_json, '$.factId') = ? ORDER BY rowid ASC")
      .all(factId) as { payload_json: string }[]
    return rows.map(r => parseMemoryRecord(JSON.parse(r.payload_json)))
  }, [])
}

/**
 * 按状态集合从 `avenlo-core.sqlite` 按需加载指定生命周期层的记忆记录（命中 `idx_memories_status_scope` 索引）。
 * @param coreDb - 共享核心 SQLite 服务实例。
 * @param statuses - 待筛选的记忆状态列表（空列表时零查询直接返回空数组）。
 * @returns 符合状态的记忆记录数组。
 */
export function loadMemoryRecordsByStatuses(coreDb: AvenloCoreDbService, statuses: readonly MemoryRecord['status'][]): MemoryRecord[] {
  if (statuses.length === 0 || !existsSync(coreDb.dbPath)) return []
  const unique = [...new Set(statuses)]
  const placeholders = unique.map(() => '?').join(', ')
  return coreDb.withRead((_db, prepare) => {
    if (!hasMemoriesTable(prepare)) return []
    const rows = prepare(`SELECT payload_json FROM memories WHERE status IN (${placeholders}) ORDER BY rowid ASC`)
      .all(...unique) as { payload_json: string }[]
    return rows.map(r => parseMemoryRecord(JSON.parse(r.payload_json)))
  }, [])
}

/** `memory_ops` 审计日志表默认保留的最新行数上限。 */
export const DEFAULT_MAX_MEMORY_OPS = 10_000
/** `slot_history` 槽位跃迁表按 `(scope_key, slot_key)` 默认保留的最新行数上限。 */
export const DEFAULT_MAX_SLOT_HISTORY_PER_SLOT = 50
/** {@link pruneBoundedAuditTablesInTx} 的裁剪结果统计。 */
export interface PruneAuditTablesResult { readonly prunedMemoryOps: number; readonly prunedSlotHistory: number }

/**
 * 在已有 `BEGIN IMMEDIATE` 事务内对 `memory_ops`（默认最新 10,000 行）与 `slot_history`（每槽位默认最新 50 行）执行有界裁剪。
 * @param prepare - 当前 SQLite 事务内的语句预编译函数。
 * @param options - 可选行数上限覆盖配置。
 * @returns 本次实际裁剪删除的 `memory_ops` 与 `slot_history` 行数。
 */
export function pruneBoundedAuditTablesInTx(
  prepare: (sql: string) => StatementSync,
  options?: { readonly maxMemoryOps?: number; readonly maxSlotHistoryPerSlot?: number },
): PruneAuditTablesResult {
  const maxOps = options?.maxMemoryOps !== undefined && Number.isFinite(options.maxMemoryOps)
    ? Math.max(0, Math.trunc(options.maxMemoryOps)) : DEFAULT_MAX_MEMORY_OPS
  const maxSlot = options?.maxSlotHistoryPerSlot !== undefined && Number.isFinite(options.maxSlotHistoryPerSlot)
    ? Math.max(0, Math.trunc(options.maxSlotHistoryPerSlot)) : DEFAULT_MAX_SLOT_HISTORY_PER_SLOT
  const existing = new Set(
    (prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('memory_ops', 'slot_history')")
      .all() as { name?: string }[]).map(r => r.name).filter((n): n is string => typeof n === 'string'),
  )
  let prunedMemoryOps = 0, prunedSlotHistory = 0
  if (existing.has('memory_ops')) {
    const cnt = (prepare('SELECT COUNT(*) AS cnt FROM memory_ops').get() as { cnt?: number } | undefined)?.cnt ?? 0
    if (cnt > maxOps) {
      if (maxOps === 0) prunedMemoryOps = Number(prepare('DELETE FROM memory_ops').run().changes)
      else {
        const cut = prepare('SELECT seq FROM memory_ops ORDER BY seq DESC LIMIT 1 OFFSET ?').get(maxOps - 1) as { seq?: number } | undefined
        if (typeof cut?.seq === 'number') prunedMemoryOps = Number(prepare('DELETE FROM memory_ops WHERE seq < ?').run(cut.seq).changes)
      }
    }
  }
  if (existing.has('slot_history')) {
    const cnt = (prepare('SELECT COUNT(*) AS cnt FROM slot_history').get() as { cnt?: number } | undefined)?.cnt ?? 0
    if (cnt > maxSlot) {
      if (maxSlot === 0) prunedSlotHistory = Number(prepare('DELETE FROM slot_history').run().changes)
      else {
        const groups = prepare('SELECT scope_key, slot_key FROM slot_history GROUP BY scope_key, slot_key HAVING COUNT(*) > ?')
          .all(maxSlot) as { scope_key?: string; slot_key?: string }[]
        if (groups.length > 0) {
          const selectCut = prepare('SELECT id FROM slot_history WHERE scope_key = ? AND slot_key = ? ORDER BY id DESC LIMIT 1 OFFSET ?')
          const delOlder = prepare('DELETE FROM slot_history WHERE scope_key = ? AND slot_key = ? AND id < ?')
          for (const g of groups) {
            if (typeof g.scope_key !== 'string' || typeof g.slot_key !== 'string') continue
            const cut = selectCut.get(g.scope_key, g.slot_key, maxSlot - 1) as { id?: number } | undefined
            if (typeof cut?.id === 'number') prunedSlotHistory += Number(delOlder.run(g.scope_key, g.slot_key, cut.id).changes)
          }
        }
      }
    }
  }
  return { prunedMemoryOps, prunedSlotHistory }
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

/**
 * 纯只读探测跨进程水位线（库缺失时零落盘返回全 0）。
 * 当传入 `known` 且 `PRAGMA data_version` 与进程内 `localWriteSeq` 均未变化时直接 O(1) 快跳，免读 `memory_meta`。
 */
export function readCoreMemoryWatermarks(
  coreDb: AvenloCoreDbService,
  known?: KnownCoreMemoryWatermarks,
): CoreMemoryWatermarks {
  const fallback: CoreMemoryWatermarks = {
    commitSeq: 0, docRev: 0, tombstonesRev: 0, prospectiveRev: 0, sqliteDataVersion: 0, localWriteSeq: coreDb.getLocalWriteSeq(),
  }
  return coreDb.withRead((_db, prepare) => {
    const localWriteSeq = coreDb.getLocalWriteSeq()
    const dvRow = prepare('PRAGMA data_version').get() as { data_version?: number } | undefined
    const sqliteDataVersion = typeof dvRow?.data_version === 'number' ? dvRow.data_version : 0
    if (
      known !== undefined
      && sqliteDataVersion !== 0
      && sqliteDataVersion === known.sqliteDataVersion
      && localWriteSeq === known.localWriteSeq
    ) {
      return {
        commitSeq: known.commitSeq,
        docRev: known.docRev,
        tombstonesRev: known.tombstonesRev,
        prospectiveRev: known.prospectiveRev,
        sqliteDataVersion,
        localWriteSeq,
        fastSkipped: true,
      }
    }
    const hasMeta = prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_meta'").get()
    if (hasMeta === undefined) {
      return { commitSeq: 0, docRev: 0, tombstonesRev: 0, prospectiveRev: 0, sqliteDataVersion, localWriteSeq }
    }
    const rows = prepare(
      "SELECT key, value FROM memory_meta WHERE key IN ('commit_seq', 'doc_rev', 'tombstones_rev', 'prospective_rev')",
    ).all() as { key?: string; value?: string }[]
    let commitSeq = 0
    let docRev = 0
    let tombstonesRev = 0
    let prospectiveRev = 0
    for (const row of rows) {
      const n = Number(row.value)
      if (!Number.isSafeInteger(n) || n < 0) continue
      if (row.key === 'commit_seq') commitSeq = n
      else if (row.key === 'doc_rev') docRev = n
      else if (row.key === 'tombstones_rev') tombstonesRev = n
      else if (row.key === 'prospective_rev') prospectiveRev = n
    }
    return { commitSeq, docRev, tombstonesRev, prospectiveRev, sqliteDataVersion, localWriteSeq }
  }, fallback)
}

/** 单行增量 UPSERT 记忆记录（精确触发 `AFTER UPDATE OF status ON memories` 物理级联触发器）。 */
export function upsertMemoryRecordInTx(prepare: (sql: string) => StatementSync, row: MemoryRecord): void {
  prepare(`INSERT INTO memories (
    id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    status=excluded.status, category=excluded.category, kind=excluded.kind, scope_kind=excluded.scope_kind,
    scope_id=excluded.scope_id, text=excluded.text, serial_no=excluded.serial_no, valid_from=excluded.valid_from,
    valid_to=excluded.valid_to, updated_at=excluded.updated_at, payload_json=excluded.payload_json`).run(
    row.id, row.status, row.category, row.kind ?? 'profile', row.scope.kind, scopeIdOf(row), row.text,
    row.serialNo ?? null, row.validFrom ?? null, row.validTo ?? null, row.lastUsedAt || row.createdAt, JSON.stringify(row),
  )
}

function sameOptionalDeep(a: unknown, b: unknown): boolean {
  return a === b || (a !== undefined && b !== undefined && isDeepStrictEqual(a, b))
}

const MEMORY_RECORD_EXHAUSTIVE_CHECK = {
  id: true, factId: true, text: true, status: true, category: true, domain: true, kind: true, topic: true, mastery: true,
  createdAt: true, lastUsedAt: true, useCount: true, approvedBy: true, replaces: true, supersededBy: true, invalidatedBy: true,
  expiresAt: true, validFrom: true, validTo: true, serialNo: true, txId: true, bodyRef: true, bodySha256: true,
  contextCondition: true, trustTier: true, tier: true, transferability: true, artifactRef: true, slotKey: true, scene: true,
  occurredFrom: true, occurredTo: true, reusableKind: true, reuseCount: true, valueScore: true, conflictGroupId: true,
  evolutionIntent: true, draftReason: true, effectClosureHash: true, supersededAt: true, scope: true, source: true,
  sourceIds: true, tags: true, globs: true, facets: true, anchoredPaths: true, derivedFrom: true, historyFrom: true,
  merge: true, conflictPeerIds: true, fsrs: true, proceduralSkill: true, beliefState: true,
} as const satisfies Record<keyof MemoryRecord, true>
void MEMORY_RECORD_EXHAUSTIVE_CHECK

/**
 * 单态零分配比较两条记忆记录除 `useCount`/`lastUsedAt` 之外的全部内容字段。
 * @param a - 变更前的记忆记录。
 * @param b - 变更后的记忆记录。
 * @returns 内容字段完全一致时返回 `true`。
 */
export function sameMemoryRecordContent(a: MemoryRecord, b: MemoryRecord): boolean {
  if (a === b) return true
  if (
    a.id !== b.id || a.factId !== b.factId || a.text !== b.text || a.status !== b.status || a.category !== b.category
    || a.domain !== b.domain || a.kind !== b.kind || a.topic !== b.topic || a.mastery !== b.mastery || a.createdAt !== b.createdAt
    || a.approvedBy !== b.approvedBy || a.replaces !== b.replaces || a.supersededBy !== b.supersededBy
    || a.invalidatedBy !== b.invalidatedBy || a.expiresAt !== b.expiresAt || a.validFrom !== b.validFrom || a.validTo !== b.validTo
    || a.serialNo !== b.serialNo || a.txId !== b.txId || a.bodyRef !== b.bodyRef || a.bodySha256 !== b.bodySha256
    || a.contextCondition !== b.contextCondition || a.trustTier !== b.trustTier || a.tier !== b.tier
    || a.transferability !== b.transferability || a.artifactRef !== b.artifactRef || a.slotKey !== b.slotKey || a.scene !== b.scene
    || a.occurredFrom !== b.occurredFrom || a.occurredTo !== b.occurredTo || a.reusableKind !== b.reusableKind
    || a.reuseCount !== b.reuseCount || a.valueScore !== b.valueScore || a.conflictGroupId !== b.conflictGroupId
    || a.evolutionIntent !== b.evolutionIntent || a.draftReason !== b.draftReason || a.effectClosureHash !== b.effectClosureHash
    || a.supersededAt !== b.supersededAt
  ) return false
  return sameOptionalDeep(a.scope, b.scope) && sameOptionalDeep(a.source, b.source) && sameOptionalDeep(a.sourceIds, b.sourceIds)
    && sameOptionalDeep(a.tags, b.tags) && sameOptionalDeep(a.globs, b.globs) && sameOptionalDeep(a.facets, b.facets)
    && sameOptionalDeep(a.anchoredPaths, b.anchoredPaths) && sameOptionalDeep(a.derivedFrom, b.derivedFrom)
    && sameOptionalDeep(a.historyFrom, b.historyFrom) && sameOptionalDeep(a.merge, b.merge)
    && sameOptionalDeep(a.conflictPeerIds, b.conflictPeerIds) && sameOptionalDeep(a.fsrs, b.fsrs)
    && sameOptionalDeep(a.proceduralSkill, b.proceduralSkill) && sameOptionalDeep(a.beliefState, b.beliefState)
}

/**
 * 单态零分配比较两条记忆记录的全部字段（含 `useCount` 与 `lastUsedAt`）。
 * @param a - 变更前的记忆记录。
 * @param b - 变更后的记忆记录。
 * @returns 所有字段均一致时返回 `true`。
 */
export function sameMemoryRecord(a: MemoryRecord, b: MemoryRecord): boolean {
  return a === b || (a.useCount === b.useCount && a.lastUsedAt === b.lastUsedAt && sameMemoryRecordContent(a, b))
}

/** {@link reconcileWorkingRecords} 单次扫描产出的显式脏记录 ID 与显式删除 ID 集合。 */
export interface ReconciledRecordDiff {
  readonly dirtyIds: Set<MemoryId>
  readonly deletedIds: Set<MemoryId>
  readonly dirtyRecords: MemoryRecord[]
  readonly changed: boolean
}

/**
 * 单次扫描将未变工作副本恢复为 `before` 原引用（恢复 O(1) 引用快跳），并精确产出显式脏 ID 与显式删除 ID 集合。
 * @param before - 变更前的不可变记忆记录快照数组。
 * @param next - 变更后的工作副本记录数组（未变更元素会被原地回指为 `before` 引用）。
 * @param beforeById - 可选已构建的 `before` 按 ID 索引映射，用于跳过重复建表。
 * @returns 包含脏 ID 集合、显式删除 ID 集合、脏记录数组与是否有变更标记的结构化差异结果。
 */
export function reconcileWorkingRecords(
  before: readonly MemoryRecord[],
  next: MemoryRecord[],
  beforeById?: ReadonlyMap<MemoryId, MemoryRecord>,
): ReconciledRecordDiff {
  const dirtyIds = new Set<MemoryId>(), deletedIds = new Set<MemoryId>(), dirtyRecords: MemoryRecord[] = []
  let lazyBeforeMap: ReadonlyMap<MemoryId, MemoryRecord> | undefined = beforeById
  const lookupBefore = (id: MemoryId): MemoryRecord | undefined => {
    if (lazyBeforeMap === undefined) {
      const built = new Map<MemoryId, MemoryRecord>()
      for (const item of before) built.set(item.id, item)
      lazyBeforeMap = built
    }
    return lazyBeforeMap.get(id)
  }
  let matchedAtSamePosition = 0
  for (let i = 0; i < next.length; i += 1) {
    const row = next[i]
    if (row === undefined) continue
    const posPrev = i < before.length ? before[i] : undefined
    if (posPrev !== undefined && posPrev.id === row.id) {
      matchedAtSamePosition += 1
      if (posPrev === row) continue
      if (sameMemoryRecord(posPrev, row)) { next[i] = posPrev; continue }
      dirtyIds.add(row.id); dirtyRecords.push(row)
      continue
    }
    const prev = lookupBefore(row.id)
    if (prev === undefined) { dirtyIds.add(row.id); dirtyRecords.push(row) }
    else if (prev === row) continue
    else if (sameMemoryRecord(prev, row)) next[i] = prev
    else { dirtyIds.add(row.id); dirtyRecords.push(row) }
  }
  if (matchedAtSamePosition < before.length) {
    const nextIds = new Set<MemoryId>()
    for (const row of next) nextIds.add(row.id)
    for (const prev of before) { if (!nextIds.has(prev.id)) deletedIds.add(prev.id) }
  }
  return { dirtyIds, deletedIds, dirtyRecords, changed: dirtyIds.size > 0 || deletedIds.size > 0 }
}

/** {@link commitMemoryDocumentDiffInTx} 可选的显式脏 ID 与显式删除 ID 增量提交参数（零按缺席误删）。 */
export interface CommitMemoryDocumentDiffOptions {
  readonly dirtyRecordIds?: ReadonlySet<MemoryId>
  readonly deletedRecordIds?: ReadonlySet<MemoryId>
  readonly beforeById?: ReadonlyMap<MemoryId, MemoryRecord>
}

function fastEqualPlainRecord(a: object, b: object): boolean {
  if (a === b) return true
  const aRec = a as Record<string, unknown>, bRec = b as Record<string, unknown>
  const keysA = Object.keys(aRec), keysB = Object.keys(bRec)
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i]
    if (key === undefined || !(key in bRec)) return false
    const av = aRec[key], bv = bRec[key]
    if (av === bv) continue
    if (av === null || bv === null || typeof av !== 'object' || typeof bv !== 'object' || !isDeepStrictEqual(av, bv)) return false
  }
  return true
}

function diffAndSyncKeyedTable<T extends { readonly id: string }>(params: {
  readonly before: readonly T[]
  readonly next: readonly T[]
  readonly upsert: (item: T) => void
  readonly remove: (id: string) => void
}): number {
  const { before, next } = params
  if (before === next) return 0
  const sharedLen = Math.min(before.length, next.length)
  const unmatchedBefore: T[] = [], unmatchedNext: T[] = []
  for (let i = 0; i < sharedLen; i += 1) {
    const prev = before[i], item = next[i]
    if (prev === item) continue
    if (prev !== undefined) unmatchedBefore.push(prev)
    if (item !== undefined) unmatchedNext.push(item)
  }
  for (let i = sharedLen; i < before.length; i += 1) { const p = before[i]; if (p !== undefined) unmatchedBefore.push(p) }
  for (let i = sharedLen; i < next.length; i += 1) { const item = next[i]; if (item !== undefined) unmatchedNext.push(item) }
  if (unmatchedBefore.length === 0 && unmatchedNext.length === 0) return 0
  if (unmatchedBefore.length === 0) {
    for (const item of unmatchedNext) params.upsert(item)
    return unmatchedNext.length
  }
  const beforeById = new Map<string, T>()
  for (const item of unmatchedBefore) beforeById.set(item.id, item)
  const nextIds = new Set<string>()
  let writes = 0
  for (const item of unmatchedNext) {
    nextIds.add(item.id)
    const prev = beforeById.get(item.id)
    if (prev === undefined || !fastEqualPlainRecord(prev, item)) { params.upsert(item); writes += 1 }
  }
  for (const prevId of beforeById.keys()) { if (!nextIds.has(prevId)) { params.remove(prevId); writes += 1 } }
  return writes
}

const RETIRED_MEMORY_STATUSES: ReadonlySet<MemoryRecord['status']> = new Set([
  'deleted',
  'invalidated',
  'superseded',
  'expired',
])

const QQ_SCOPED_CONTENT_MAX_UTF16 = 2_000

function sliceUtf16Safe(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text
  let end = maxUnits
  if (end > 0) {
    const last = text.charCodeAt(end - 1)
    if (last >= 0xd800 && last <= 0xdbff) end -= 1
  }
  return text.slice(0, end)
}

function resolveEligibleQqReplacement(
  retiredRow: MemoryRecord,
  nextById: ReadonlyMap<MemoryId, MemoryRecord>,
): MemoryRecord | undefined {
  const initialTargetId = retiredRow.status === 'superseded'
    ? retiredRow.supersededBy
    : retiredRow.status === 'invalidated'
      ? retiredRow.invalidatedBy
      : undefined
  if (initialTargetId === undefined || initialTargetId === retiredRow.id) return undefined
  let current = nextById.get(initialTargetId)
  if (current === undefined) return undefined
  if (retiredRow.status === 'invalidated') {
    const isDirectReplacement = current.replaces === retiredRow.id
      || current.historyFrom?.includes(retiredRow.id) === true
      || current.factId === retiredRow.factId
    if (!isDirectReplacement) return undefined
  }
  const visited = new Set<MemoryId>([retiredRow.id])
  while (current !== undefined && current.status === 'superseded' && current.supersededBy !== undefined) {
    if (visited.has(current.id)) return undefined
    visited.add(current.id)
    current = nextById.get(current.supersededBy)
  }
  if (current === undefined || current.status !== 'active') return undefined
  if (current.scope.kind !== 'global' || current.category === 'ai_background' || current.source.nature === 'fictional') {
    return undefined
  }
  return current
}

/**
 * 电脑侧遗忘、失效、更正或合并记忆落盘时，在同一 `BEGIN IMMEDIATE` 事务内联动清理或更新
 * `qq_core_memory_bridge` / `qq_scoped_memories`（及可选 `qq_persona_evidence_links`），
 * 彻底消除桌面已删/已改而 QQ 仍召回旧事实的幽灵回忆与分裂脑。
 * 库中无 QQ 桥接表或本次事务无状态退役变化时零开销 no-op。
 */
export function syncQqBridgeForMemoryChangesInTx(
  prepare: (sql: string) => StatementSync,
  beforeRecords: readonly MemoryRecord[],
  nextRecords: readonly MemoryRecord[],
  options?: CommitMemoryDocumentDiffOptions,
): { readonly deletedCount: number; readonly updatedCount: number } {
  const retiredRows: MemoryRecord[] = []
  const removedIds: MemoryId[] = []
  let nextById: Map<MemoryId, MemoryRecord> | undefined
  if (options?.dirtyRecordIds !== undefined) {
    let beforeLookup = options.beforeById
    const getBefore = (id: MemoryId): MemoryRecord | undefined => {
      if (beforeLookup === undefined) {
        const built = new Map<MemoryId, MemoryRecord>()
        for (const row of beforeRecords) built.set(row.id, row)
        beforeLookup = built
      }
      return beforeLookup.get(id)
    }
    if (options.dirtyRecordIds.size > 0) {
      for (const row of nextRecords) {
        if (!options.dirtyRecordIds.has(row.id) || !RETIRED_MEMORY_STATUSES.has(row.status)) continue
        const prev = getBefore(row.id)
        if (prev !== undefined && prev.status !== row.status) retiredRows.push(row)
      }
    }
    if (options.deletedRecordIds !== undefined) {
      for (const id of options.deletedRecordIds) removedIds.push(id)
    }
  } else {
    const sharedLen = Math.min(beforeRecords.length, nextRecords.length)
    let hasUnmatchedBefore = beforeRecords.length > sharedLen
    for (let i = 0; i < sharedLen && !hasUnmatchedBefore; i += 1) {
      if (beforeRecords[i] !== nextRecords[i]) hasUnmatchedBefore = true
    }
    if (!hasUnmatchedBefore) return { deletedCount: 0, updatedCount: 0 }
    const beforeById = new Map<MemoryId, MemoryRecord>()
    for (const row of beforeRecords) beforeById.set(row.id, row)
    nextById = new Map<MemoryId, MemoryRecord>()
    for (const row of nextRecords) nextById.set(row.id, row)
    for (const row of nextRecords) {
      if (!RETIRED_MEMORY_STATUSES.has(row.status)) continue
      const prev = beforeById.get(row.id)
      if (prev !== undefined && prev.status !== row.status) retiredRows.push(row)
    }
    for (const prev of beforeRecords) {
      if (!nextById.has(prev.id)) removedIds.push(prev.id)
    }
  }
  if (retiredRows.length === 0 && removedIds.length === 0) {
    return { deletedCount: 0, updatedCount: 0 }
  }
  if (nextById === undefined) {
    nextById = new Map<MemoryId, MemoryRecord>()
    for (const row of nextRecords) nextById.set(row.id, row)
  }

  const qqTableRows = prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('qq_core_memory_bridge', 'qq_scoped_memories', 'qq_persona_evidence_links')",
  ).all() as { name?: string }[]
  const qqTables = new Set(qqTableRows.map(r => r.name).filter((n): n is string => typeof n === 'string'))
  if (!qqTables.has('qq_core_memory_bridge') || !qqTables.has('qq_scoped_memories')) {
    return { deletedCount: 0, updatedCount: 0 }
  }

  const selectBridge = prepare('SELECT qq_memory_id FROM qq_core_memory_bridge WHERE core_memory_id = ?')
  const deleteBridge = prepare('DELETE FROM qq_core_memory_bridge WHERE qq_memory_id = ?')
  const deleteScoped = prepare('DELETE FROM qq_scoped_memories WHERE id = ?')
  const deleteEvidence = qqTables.has('qq_persona_evidence_links')
    ? prepare('DELETE FROM qq_persona_evidence_links WHERE memory_id = ?')
    : undefined
  const updateScoped = prepare('UPDATE qq_scoped_memories SET content = ? WHERE id = ?')
  const updateBridge = prepare('UPDATE qq_core_memory_bridge SET core_memory_id = ? WHERE qq_memory_id = ?')

  let deletedCount = 0
  let updatedCount = 0
  const removeQqRow = (qqMemoryId: number): void => {
    deleteEvidence?.run(qqMemoryId)
    deleteScoped.run(qqMemoryId)
    deleteBridge.run(qqMemoryId)
    deletedCount += 1
  }

  for (const retired of retiredRows) {
    const bridge = selectBridge.get(retired.id) as { qq_memory_id?: number } | undefined
    if (bridge === undefined || typeof bridge.qq_memory_id !== 'number') continue
    const qqMemoryId = bridge.qq_memory_id
    const replacement = resolveEligibleQqReplacement(retired, nextById)
    if (replacement === undefined) {
      removeQqRow(qqMemoryId)
      continue
    }
    const nextContent = sliceUtf16Safe(replacement.text.trim(), QQ_SCOPED_CONTENT_MAX_UTF16).trim()
    if (nextContent.length === 0) {
      removeQqRow(qqMemoryId)
      continue
    }
    const existingReplacementBridge = selectBridge.get(replacement.id) as { qq_memory_id?: number } | undefined
    if (existingReplacementBridge !== undefined && typeof existingReplacementBridge.qq_memory_id === 'number') {
      if (existingReplacementBridge.qq_memory_id !== qqMemoryId) {
        updateScoped.run(nextContent, existingReplacementBridge.qq_memory_id)
        removeQqRow(qqMemoryId)
      } else {
        updateScoped.run(nextContent, qqMemoryId)
      }
      updatedCount += 1
    } else {
      updateScoped.run(nextContent, qqMemoryId)
      updateBridge.run(replacement.id, qqMemoryId)
      updatedCount += 1
    }
  }

  for (const removedId of removedIds) {
    const bridge = selectBridge.get(removedId) as { qq_memory_id?: number } | undefined
    if (bridge !== undefined && typeof bridge.qq_memory_id === 'number') {
      removeQqRow(bridge.qq_memory_id)
    }
  }

  return { deletedCount, updatedCount }
}

/**
 * 在已有 `BEGIN IMMEDIATE` 事务内按行增量持久化 `MemoryDocument` 变更：
 * - 当传入 `options.dirtyRecordIds` 时仅显式 UPSERT 脏记录 ID 并仅显式删除 `options.deletedRecordIds`（零按缺席误删）；
 * - 同步联动清理/更正 `qq_core_memory_bridge` / `qq_scoped_memories`，并递增 `memory_meta.doc_rev`。
 * @param prepare - 当前 SQLite 事务内的语句预编译函数。
 * @param before - 变更前的记忆文档快照。
 * @param next - 变更后的记忆文档快照。
 * @param options - 可选显式脏 ID 与显式删除 ID 集合（跳过全表遍历与按缺席删除）。
 * @returns 本次写入行数与最新 `doc_rev`。
 */
export function commitMemoryDocumentDiffInTx(
  prepare: (sql: string) => StatementSync,
  before: MemoryDocument,
  next: MemoryDocument,
  options?: CommitMemoryDocumentDiffOptions,
): { readonly writtenRows: number; readonly docRev: number } {
  let writtenRows = 0
  if (options?.dirtyRecordIds !== undefined) {
    if (options.dirtyRecordIds.size > 0) {
      for (const row of next.records) {
        if (options.dirtyRecordIds.has(row.id)) {
          upsertMemoryRecordInTx(prepare, row)
          writtenRows += 1
        }
      }
    }
    if (options.deletedRecordIds !== undefined && options.deletedRecordIds.size > 0) {
      const deleteMemory = prepare('DELETE FROM memories WHERE id = ?')
      for (const id of options.deletedRecordIds) {
        deleteMemory.run(id)
        writtenRows += 1
      }
    }
  } else {
    const deleteMemory = prepare('DELETE FROM memories WHERE id = ?')
    writtenRows += diffAndSyncKeyedTable({
      before: before.records,
      next: next.records,
      upsert: (row) => { upsertMemoryRecordInTx(prepare, row) },
      remove: (id) => { deleteMemory.run(id) },
    })
  }
  syncQqBridgeForMemoryChangesInTx(prepare, before.records, next.records, options)

  const upsertDraft = prepare('INSERT INTO memory_drafts (id, created_at, payload_json) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET created_at = excluded.created_at, payload_json = excluded.payload_json')
  const deleteDraft = prepare('DELETE FROM memory_drafts WHERE id = ?')
  writtenRows += diffAndSyncKeyedTable({
    before: before.drafts, next: next.drafts,
    upsert: (row) => { upsertDraft.run(row.id, row.createdAt, JSON.stringify(row)) },
    remove: (id) => { deleteDraft.run(id) },
  })
  const upsertApproval = prepare('INSERT INTO memory_approvals (id, created_at, payload_json) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET created_at = excluded.created_at, payload_json = excluded.payload_json')
  const deleteApproval = prepare('DELETE FROM memory_approvals WHERE id = ?')
  writtenRows += diffAndSyncKeyedTable({
    before: before.approvals, next: next.approvals,
    upsert: (row) => { upsertApproval.run(row.id, row.at, JSON.stringify(row)) },
    remove: (id) => { deleteApproval.run(id) },
  })
  const upsertEvolution = prepare('INSERT INTO memory_evolutions (id, created_at, payload_json) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET created_at = excluded.created_at, payload_json = excluded.payload_json')
  const deleteEvolution = prepare('DELETE FROM memory_evolutions WHERE id = ?')
  writtenRows += diffAndSyncKeyedTable({
    before: before.evolutions, next: next.evolutions,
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
  const upsertNote = prepare(
    'INSERT INTO memory_recent_notes (id, scope_kind, scope_id, shared, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?) '
    + 'ON CONFLICT(id) DO UPDATE SET scope_kind=excluded.scope_kind, scope_id=excluded.scope_id, '
    + 'shared=excluded.shared, updated_at=excluded.updated_at, payload_json=excluded.payload_json',
  )
  const deleteNote = prepare('DELETE FROM memory_recent_notes WHERE id = ?')
  const writtenRows = diffAndSyncKeyedTable({
    before: beforeNotes, next: nextNotes,
    upsert: (note) => {
      const s = recentScopeColumns(note)
      upsertNote.run(note.id, s.scopeKind, s.scopeId, note.sharing === 'shared' ? 1 : 0, note.at, JSON.stringify(note))
    },
    remove: (id) => { deleteNote.run(id) },
  })
  return { writtenRows, docRev: writtenRows > 0 ? bumpMemoryDocRevInTx(prepare) : readMemoryDocRevFromStmt(prepare) }
}

/** 在已有 `BEGIN IMMEDIATE` 事务内单行 UPSERT 一条置顶/重要度偏好并推进 `doc_rev`。 */
export function upsertPreferenceInTx(prepare: (sql: string) => StatementSync, pref: MemoryPreference): number {
  prepare(
    'INSERT INTO memory_preferences (fact_id, updated_at, payload_json) VALUES (?, ?, ?) '
    + 'ON CONFLICT(fact_id) DO UPDATE SET updated_at = excluded.updated_at, payload_json = excluded.payload_json',
  ).run(pref.factId, pref.updatedAt, JSON.stringify(pref))
  return bumpMemoryDocRevInTx(prepare)
}

/** 在已有 `BEGIN IMMEDIATE` 事务内仅更新指定记忆记录的使用统计列与载荷（供脏用量回写）。 */
export function updateMemoryRecordsUsageInTx(
  prepare: (sql: string) => StatementSync,
  records: readonly MemoryRecord[],
  updatedIds: ReadonlySet<MemoryId>,
): number {
  if (updatedIds.size === 0) return readMemoryDocRevFromStmt(prepare)
  for (const row of records) { if (updatedIds.has(row.id)) upsertMemoryRecordInTx(prepare, row) }
  return bumpMemoryDocRevInTx(prepare)
}
