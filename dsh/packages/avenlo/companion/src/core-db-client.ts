/**
 * Companion 领域对单一权威数据库 `avenlo-core.sqlite` 的连接客户端：
 * - 当宿主已挂载 `ctx.avenloCoreDb` 时直接零拷贝复用；
 * - 独立运行时（如单测或无 `memory` 插件）使用有界 `node:sqlite` WAL 连接池、
 *   `statSync` 文件身份校验、`SAVEPOINT` 嵌套事务、`unref()` 空闲释放与幂等 DDL 建表。
 */
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type {
  AvenloCoreDbPort,
  AvenloCoreDomain,
  AvenloCoreDomainEvent,
  AvenloCoreDomainListener,
} from './service-contracts.ts'
import { isAvenloCoreDbPort } from './service-contracts.ts'

/** 统一核心数据库默认文件名。 */
export const COMPANION_CORE_DB_FILENAME = 'avenlo-core.sqlite'
const MAX_OPEN_COMPANION_DB_HANDLES = 8
const DEFAULT_COMPANION_DB_IDLE_CLOSE_MS = 15_000
const MAX_CACHED_STATEMENTS = 96

/**
 * 与 `packages/avenlo/memory/src/core-db-schema.ts` 逐列一致的幂等建表、索引与物理级联触发器 DDL。
 */
export const COMPANION_CORE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS core_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS commitments (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('todo', 'promise', 'prospective')),
  status TEXT NOT NULL CHECK (status IN ('open', 'done', 'cancelled', 'snoozed', 'expired')),
  text TEXT NOT NULL,
  normalized_key TEXT NOT NULL,
  source TEXT NOT NULL,
  session_id TEXT,
  workspace_id TEXT,
  due_at INTEGER,
  snooze_until INTEGER,
  last_reminded_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  resolved_at INTEGER,
  utterance_started_at INTEGER,
  meta_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_commitments_kind_status ON commitments(kind, status, due_at);
CREATE INDEX IF NOT EXISTS idx_commitments_norm ON commitments(normalized_key, status);

CREATE TABLE IF NOT EXISTS commitment_tombstones (
  id TEXT PRIMARY KEY,
  commitment_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  normalized_key TEXT NOT NULL,
  text TEXT NOT NULL,
  resolved_at INTEGER NOT NULL,
  reason TEXT NOT NULL,
  source TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_commitment_tombstones_norm ON commitment_tombstones(normalized_key, resolved_at DESC);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  category TEXT NOT NULL,
  kind TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  scope_id TEXT,
  text TEXT NOT NULL,
  serial_no INTEGER,
  valid_from TEXT,
  valid_to TEXT,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memories_status_scope ON memories(status, scope_kind, scope_id);
CREATE INDEX IF NOT EXISTS idx_memories_updated ON memories(updated_at);

CREATE TABLE IF NOT EXISTS companion_kv (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS persona_insights (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  source TEXT NOT NULL,
  weight REAL NOT NULL,
  pinned INTEGER NOT NULL,
  enabled INTEGER NOT NULL,
  has_memory_evidence INTEGER NOT NULL DEFAULT 0,
  evidence_status TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS persona_insight_evidence (
  insight_id TEXT NOT NULL REFERENCES persona_insights(id) ON DELETE CASCADE,
  memory_id TEXT NOT NULL,
  PRIMARY KEY (insight_id, memory_id)
);
CREATE INDEX IF NOT EXISTS idx_persona_insight_evidence_mem ON persona_insight_evidence(memory_id);

CREATE TRIGGER IF NOT EXISTS trg_memories_cascade_persona_evidence_update
AFTER UPDATE OF status ON memories
WHEN NEW.status IN ('deleted', 'invalidated')
BEGIN
  DELETE FROM persona_insight_evidence WHERE memory_id = NEW.id;
  DELETE FROM persona_insights
  WHERE id IN (
    SELECT pi.id FROM persona_insights pi
    WHERE pi.has_memory_evidence = 1
      AND NOT EXISTS (SELECT 1 FROM persona_insight_evidence e WHERE e.insight_id = pi.id)
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_memories_cascade_persona_evidence_delete
AFTER DELETE ON memories
BEGIN
  DELETE FROM persona_insight_evidence WHERE memory_id = OLD.id;
  DELETE FROM persona_insights
  WHERE id IN (
    SELECT pi.id FROM persona_insights pi
    WHERE pi.has_memory_evidence = 1
      AND NOT EXISTS (SELECT 1 FROM persona_insight_evidence e WHERE e.insight_id = pi.id)
  );
END;

CREATE TABLE IF NOT EXISTS companion_diary (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS companion_reviews (
  period_key TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS companion_dayplans (
  date TEXT PRIMARY KEY,
  updated_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS companion_rhythm_days (
  day TEXT PRIMARY KEY,
  weekday INTEGER NOT NULL,
  hours_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`

/**
 * 解析 Companion 核心 SQLite 数据库绝对路径：
 * - 以 `.sqlite` 结尾时直接返回规范绝对路径；
 * - 否则视为目录并拼接 `avenlo-core.sqlite`（不兼容旧 `.json` 路径）。
 * @param targetPath - 数据库文件路径或目录路径。
 * @returns 规范化绝对 `.sqlite` 文件路径。
 */
export function resolveCompanionCoreDbPath(targetPath: string): string {
  const resolved = resolve(targetPath)
  return resolved.endsWith('.sqlite') ? resolved : join(resolved, COMPANION_CORE_DB_FILENAME)
}

interface FileIdentity {
  readonly dev: bigint
  readonly ino: bigint
  readonly birthtimeNs: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
}

interface PooledDbHandle {
  readonly key: string
  readonly filePath: string
  readonly db: DatabaseSync
  readonly readOnly: boolean
  readonly openSeq: number
  readonly statements: Map<string, StatementSync>
  txDepth: number
  savepointSeq: number
  identity: FileIdentity
  idleTimer: ReturnType<typeof setTimeout> | undefined
  idleCloseMs: number
}

const companionDbPool = new Map<string, PooledDbHandle>()
let nextHandleOpenSeq = 0
let exitHookRegistered = false

function canonicalDbKey(filePath: string): string {
  const resolved = resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function closeSqliteSafely(db: DatabaseSync): void {
  try {
    db.close()
  } catch (error: unknown) {
    if (error instanceof Error && /not open|closed/iu.test(error.message)) return
    console.warn('[avenlo-companion-db] close warning:', error)
  }
}

function readFileIdentity(filePath: string): FileIdentity | undefined {
  try {
    const st = statSync(filePath, { bigint: true })
    if (!st.isFile()) return undefined
    return { dev: st.dev, ino: st.ino, birthtimeNs: st.birthtimeNs, size: st.size, mtimeNs: st.mtimeNs }
  } catch {
    return undefined
  }
}

function sameIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev
    && a.ino === b.ino
    && a.birthtimeNs === b.birthtimeNs
    && a.size === b.size
    && a.mtimeNs === b.mtimeNs
}

function refreshHandleIdentity(handle: PooledDbHandle): void {
  const next = readFileIdentity(handle.filePath)
  if (next !== undefined) handle.identity = next
}

function clearIdleTimer(handle: PooledDbHandle): void {
  if (handle.idleTimer !== undefined) {
    clearTimeout(handle.idleTimer)
    handle.idleTimer = undefined
  }
}

function disposeHandle(handle: PooledDbHandle): void {
  clearIdleTimer(handle)
  if (companionDbPool.get(handle.key) === handle) companionDbPool.delete(handle.key)
  handle.statements.clear()
  closeSqliteSafely(handle.db)
}

function scheduleIdleClose(handle: PooledDbHandle, idleCloseMs: number): void {
  clearIdleTimer(handle)
  if (handle.txDepth > 0) return
  const boundedMs = Math.max(10, Math.trunc(idleCloseMs))
  handle.idleCloseMs = boundedMs
  const timer = setTimeout(() => {
    const current = companionDbPool.get(handle.key)
    if (current === handle && current.txDepth === 0) disposeHandle(handle)
  }, boundedMs)
  timer.unref()
  handle.idleTimer = timer
}

function ensureExitHook(): void {
  if (exitHookRegistered) return
  exitHookRegistered = true
  process.once('exit', () => {
    closeAllCompanionCoreDbs()
  })
}

function prepareCached(handle: PooledDbHandle, sql: string): StatementSync {
  const existing = handle.statements.get(sql)
  if (existing !== undefined) {
    handle.statements.delete(sql)
    handle.statements.set(sql, existing)
    return existing
  }
  const compiled = handle.db.prepare(sql)
  handle.statements.set(sql, compiled)
  while (handle.statements.size > MAX_CACHED_STATEMENTS) {
    const oldest = handle.statements.keys().next()
    if (oldest.done) break
    handle.statements.delete(oldest.value)
  }
  return compiled
}

function applyWritablePragmas(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec('PRAGMA busy_timeout = 5000;')
  db.exec('PRAGMA temp_store = MEMORY;')
  try {
    db.exec('PRAGMA journal_mode = WAL;')
  } catch (error: unknown) {
    if (!(error instanceof Error && /wal|lock|busy|readonly|disk|not supported/iu.test(error.message))) {
      throw error
    }
  }
  db.exec('PRAGMA synchronous = NORMAL;')
}

function openFreshHandle(
  key: string,
  filePath: string,
  mode: 'readonly' | 'write-create',
  idleCloseMs: number,
  onError?: (error: unknown) => void,
): PooledDbHandle | undefined {
  let db: DatabaseSync | undefined
  try {
    if (mode === 'readonly') {
      db = new DatabaseSync(filePath, { readOnly: true })
      db.exec('PRAGMA busy_timeout = 5000;')
      db.exec('PRAGMA temp_store = MEMORY;')
    } else {
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
      db = new DatabaseSync(filePath)
      applyWritablePragmas(db)
      db.exec(COMPANION_CORE_SCHEMA_SQL)
    }
    const identity = readFileIdentity(filePath)
    if (identity === undefined) {
      closeSqliteSafely(db)
      return undefined
    }
    while (companionDbPool.size >= MAX_OPEN_COMPANION_DB_HANDLES) {
      const candidate = [...companionDbPool.values()].find(item => item.txDepth === 0)
      if (candidate === undefined) break
      disposeHandle(candidate)
    }
    ensureExitHook()
    const handle: PooledDbHandle = {
      key,
      filePath,
      db,
      readOnly: mode === 'readonly',
      openSeq: ++nextHandleOpenSeq,
      statements: new Map(),
      txDepth: 0,
      savepointSeq: 0,
      identity,
      idleTimer: undefined,
      idleCloseMs,
    }
    companionDbPool.set(key, handle)
    scheduleIdleClose(handle, idleCloseMs)
    return handle
  } catch (error: unknown) {
    onError?.(error)
    if (db !== undefined) closeSqliteSafely(db)
    return undefined
  }
}

function acquirePooledHandle(
  filePath: string,
  mode: 'readonly' | 'write-create',
  idleCloseMs: number,
  onError?: (error: unknown) => void,
): PooledDbHandle | undefined {
  const resolvedPath = resolve(filePath)
  const key = canonicalDbKey(resolvedPath)
  const existing = companionDbPool.get(key)
  if (existing !== undefined) {
    if (existing.txDepth > 0) return existing
    const currentIdentity = readFileIdentity(resolvedPath)
    if (currentIdentity === undefined || !sameIdentity(existing.identity, currentIdentity)) {
      disposeHandle(existing)
    } else if (mode !== 'readonly' && existing.readOnly) {
      disposeHandle(existing)
    } else {
      companionDbPool.delete(key)
      companionDbPool.set(key, existing)
      scheduleIdleClose(existing, idleCloseMs)
      return existing
    }
  }
  if (mode === 'readonly' && !existsSync(resolvedPath)) return undefined
  return openFreshHandle(key, resolvedPath, mode, idleCloseMs, onError)
}

/** 同步关闭指定路径对应的 Companion 独立池化连接（释放 Windows 文件锁）。 */
export function closeCompanionCoreDb(targetPath?: string): boolean {
  if (targetPath === undefined) return closeAllCompanionCoreDbs() > 0
  const filePath = resolveCompanionCoreDbPath(targetPath)
  const handle = companionDbPool.get(canonicalDbKey(filePath))
  if (handle === undefined) return false
  disposeHandle(handle)
  return true
}

/** 同步关闭进程内全部 Companion 独立池化连接。 */
export function closeAllCompanionCoreDbs(): number {
  const handles = [...companionDbPool.values()]
  for (const handle of handles) disposeHandle(handle)
  return handles.length
}

/**
 * Companion 统一核心数据库访问包装：
 * 若传入宿主 `AvenloCoreDbPort` 则直接委托（且 `close()` 不误关宿主连接），
 * 否则在规范路径上管理独立 `node:sqlite` WAL 连接池并幂等建表。
 */
export class CompanionCoreDb implements AvenloCoreDbPort {
  readonly dbPath: string
  private readonly port: AvenloCoreDbPort | undefined
  private readonly idleCloseMs: number
  private readonly domainListeners = new Set<AvenloCoreDomainListener>()
  private localCommitSeq = 0
  private closed = false

  constructor(
    targetPathOrPort: string | AvenloCoreDbPort,
    options?: { readonly idleCloseMs?: number },
  ) {
    if (isAvenloCoreDbPort(targetPathOrPort)) {
      this.port = targetPathOrPort
      this.dbPath = targetPathOrPort.dbPath
      this.idleCloseMs = DEFAULT_COMPANION_DB_IDLE_CLOSE_MS
    } else {
      this.port = undefined
      this.dbPath = resolveCompanionCoreDbPath(targetPathOrPort)
      const req = options?.idleCloseMs
      this.idleCloseMs = req !== undefined && Number.isFinite(req) && req >= 10
        ? Math.trunc(req)
        : DEFAULT_COMPANION_DB_IDLE_CLOSE_MS
    }
  }

  /** 是否委托外部注入的宿主 `avenloCoreDb` 服务。 */
  isSharedPort(): boolean { return this.port !== undefined }

  isClosed(): boolean { return this.closed }

  /** 纯只读查询（库缺失时零落盘返回 `fallback`）。 */
  withRead<T>(fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T, fallback: T): T {
    if (this.port !== undefined) return this.port.withRead(fn, fallback)
    if (this.closed || !existsSync(this.dbPath)) return fallback
    let handle: PooledDbHandle | undefined
    try {
      handle = acquirePooledHandle(this.dbPath, 'readonly', this.idleCloseMs)
      if (handle === undefined) return fallback
      const active = handle
      clearIdleTimer(active)
      const result = fn(active.db, sql => prepareCached(active, sql))
      if (companionDbPool.get(active.key) === active && active.txDepth === 0) {
        if (this.isClosed()) disposeHandle(active)
        else scheduleIdleClose(active, this.idleCloseMs)
      }
      return result
    } catch (error: unknown) {
      if (handle !== undefined && handle.txDepth === 0 && companionDbPool.get(handle.key) === handle) disposeHandle(handle)
      if (error instanceof Error && /no such table/iu.test(error.message)) return fallback
      throw error
    }
  }

  /** 在单个 `BEGIN IMMEDIATE` 事务内原子执行回调（嵌套自动降级为 `SAVEPOINT`）。 */
  withImmediateTx<T>(fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T): T {
    if (this.port !== undefined) {
      const value = this.port.withImmediateTx(fn)
      this.localCommitSeq += 1
      return value
    }
    if (this.closed) throw new Error('companion-core-db: database client is closed')
    let openError: unknown
    const handle = acquirePooledHandle(this.dbPath, 'write-create', this.idleCloseMs, (err) => { openError = err })
    if (handle === undefined) {
      throw openError instanceof Error ? openError : new Error(`companion-core-db: failed to open ${this.dbPath}`)
    }
    clearIdleTimer(handle)
    const nested = handle.txDepth > 0
    const spName = nested ? `sp_comp_${String(++handle.savepointSeq)}` : ''
    handle.db.exec(nested ? `SAVEPOINT ${spName}` : 'BEGIN IMMEDIATE')
    handle.txDepth += 1
    try {
      const value = fn(handle.db, sql => prepareCached(handle, sql))
      handle.db.exec(nested ? `RELEASE SAVEPOINT ${spName}` : 'COMMIT')
      handle.txDepth -= 1
      if (!nested) this.localCommitSeq += 1
      if (handle.txDepth === 0) {
        refreshHandleIdentity(handle)
        if (this.isClosed() && companionDbPool.get(handle.key) === handle) disposeHandle(handle)
        else if (companionDbPool.get(handle.key) === handle) scheduleIdleClose(handle, this.idleCloseMs)
      }
      return value
    } catch (error: unknown) {
      handle.txDepth = Math.max(0, handle.txDepth - 1)
      try {
        handle.db.exec(nested ? `ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName}` : 'ROLLBACK')
      } catch (rollbackError: unknown) {
        if (!(rollbackError instanceof Error && /no transaction|no such savepoint/iu.test(rollbackError.message))) {
          console.warn('[avenlo-companion-db] rollback warning:', rollbackError)
        }
      }
      if (handle.txDepth === 0 && companionDbPool.get(handle.key) === handle) {
        refreshHandleIdentity(handle)
        scheduleIdleClose(handle, this.idleCloseMs)
      }
      throw error
    }
  }

  /** 读取 SQLite 跨连接递增的 `PRAGMA data_version`。 */
  getSqliteDataVersion(): number {
    if (this.port !== undefined) return this.port.getSqliteDataVersion()
    return this.withRead((_db, prepare) => {
      const row = prepare('PRAGMA data_version').get() as { data_version?: number } | undefined
      return typeof row?.data_version === 'number' ? row.data_version : 0
    }, 0)
  }

  /** 读取包含跨连接 `PRAGMA data_version`、句柄代数与本客户端提交序号的变更指纹。 */
  getChangeStamp(): string {
    if (this.port !== undefined) {
      return `p:${String(this.port.getSqliteDataVersion())}:${String(this.localCommitSeq)}`
    }
    const key = canonicalDbKey(resolve(this.dbPath))
    return this.withRead((_db, prepare) => {
      const row = prepare('PRAGMA data_version').get() as { data_version?: number } | undefined
      const dv = typeof row?.data_version === 'number' ? row.data_version : 0
      const openSeq = companionDbPool.get(key)?.openSeq ?? 0
      return `s:${String(openSeq)}:${String(dv)}:${String(this.localCommitSeq)}`
    }, `none:${String(this.localCommitSeq)}`)
  }

  /** 广播领域状态变更事件。 */
  notifyDomainChanged(domain: AvenloCoreDomain, detail?: Record<string, unknown>): void {
    if (this.port !== undefined) { this.port.notifyDomainChanged(domain, detail); return }
    const event: AvenloCoreDomainEvent = detail === undefined ? { domain } : { domain, detail }
    for (const listener of [...this.domainListeners]) {
      try { listener(event) } catch (error: unknown) {
        console.warn(`[avenlo-companion-db] domain listener error (${domain}):`, error)
      }
    }
  }

  /** 订阅同库跨领域变更事件，返回退订函数。 */
  subscribeDomainChanged(listener: AvenloCoreDomainListener): () => void {
    if (this.port !== undefined) return this.port.subscribeDomainChanged(listener)
    this.domainListeners.add(listener)
    return () => { this.domainListeners.delete(listener) }
  }

  /** 读取 `companion_kv` 原始 JSON 文本（不存在时返回 `undefined`）。 */
  readKvRaw(key: string): string | undefined {
    return this.withRead((_db, prepare) => {
      const row = prepare('SELECT value_json FROM companion_kv WHERE key = ?').get(key) as { value_json?: unknown } | undefined
      return typeof row?.value_json === 'string' ? row.value_json : undefined
    }, undefined)
  }

  /** 在当前事务或独立事务中写入 `companion_kv`（使用 `ON CONFLICT DO UPDATE`）。 */
  writeKvRaw(key: string, valueJson: string, now = Date.now()): void {
    this.withImmediateTx((_db, prepare) => {
      prepare(
        'INSERT INTO companion_kv (key, value_json, updated_at) VALUES (?, ?, ?) '
        + 'ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
      ).run(key, valueJson, now)
    })
  }

  /** 仅当独立打开连接时关闭池化句柄；外部注入的共享 `avenloCoreDb` 由宿主拥有者负责关闭。 */
  close(): void {
    if (this.port !== undefined) return
    this.closed = true; this.domainListeners.clear(); closeCompanionCoreDb(this.dbPath)
  }
}

/** 创建或复用 {@link CompanionCoreDb} 实例。 */
export function openCompanionCoreDb(
  targetPathOrDb: string | AvenloCoreDbPort | CompanionCoreDb,
  options?: { readonly idleCloseMs?: number },
): CompanionCoreDb {
  if (targetPathOrDb instanceof CompanionCoreDb) return targetPathOrDb
  return new CompanionCoreDb(targetPathOrDb, options)
}
