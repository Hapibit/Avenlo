/**
 * Pet 领域对单一权威数据库 `avenlo-core.sqlite` 的连接客户端：
 * - 当宿主已挂载 `ctx.avenloCoreDb` 时直接零拷贝复用；
 * - 独立运行时使用有界 `node:sqlite` WAL 连接池、`statSync` 文件身份校验、
 *   `SAVEPOINT` 嵌套事务、`unref()` 空闲释放、跨实例同路径事件广播与幂等 DDL 建表。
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
export const PET_CORE_DB_FILENAME = 'avenlo-core.sqlite'
const MAX_OPEN_PET_DB_HANDLES = 8
const DEFAULT_PET_DB_IDLE_CLOSE_MS = 15_000
const MAX_CACHED_STATEMENTS = 96

/** Filesystem identity and snapshot metadata used for external SQLite file-replacement detection. */
export interface PetCoreDbFileIdentity {
  readonly dev: bigint
  readonly ino: bigint
  readonly birthtimeNs: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
}

/**
 * Opaque SQLite version stamp combining connection `data_version`, process-local write sequence,
 * handle open generation, and file identity.
 */
export interface PetCoreDbVersionStamp {
  readonly source: 'pool' | 'port'
  readonly dataVersion: number
  readonly localSeq: number
  readonly openSeq: number
  readonly fileIdentity?: PetCoreDbFileIdentity | undefined
}

/**
 * 与 `packages/avenlo/memory/src/core-db-schema.ts` 逐列一致的 Pet 及共享因果承诺表幂等 DDL，
 * 并附带 `pet_organized_entries` 的 4 条高频查询索引。
 */
export const PET_CORE_SCHEMA_SQL = `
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

CREATE TABLE IF NOT EXISTS pet_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  revision INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pet_leases (
  lease_key TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pet_proactive_feedback (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  payload_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pet_organized_entries (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  source_path TEXT NOT NULL,
  dest_path TEXT NOT NULL,
  category TEXT NOT NULL,
  file_name TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT,
  organized_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  undone_at INTEGER,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_pet_organized_at ON pet_organized_entries(organized_at DESC);
CREATE INDEX IF NOT EXISTS idx_pet_organized_status_at ON pet_organized_entries(status, organized_at DESC);
CREATE INDEX IF NOT EXISTS idx_pet_organized_category_at ON pet_organized_entries(category, organized_at DESC);
CREATE INDEX IF NOT EXISTS idx_pet_organized_batch_status ON pet_organized_entries(batch_id, status, organized_at DESC);
`

/**
 * 解析 Pet 核心 SQLite 数据库绝对路径：
 * - 以 `.sqlite` 结尾时直接返回规范绝对路径；
 * - 否则视为目录并拼接 `avenlo-core.sqlite`（不兼容旧 `.json` 路径）。
 * @param targetPath - 数据库文件路径或目录路径。
 * @returns 规范化绝对 `.sqlite` 文件路径。
 */
export function resolvePetCoreDbPath(targetPath: string): string {
  const resolved = resolve(targetPath)
  return resolved.endsWith('.sqlite') ? resolved : join(resolved, PET_CORE_DB_FILENAME)
}

type FileIdentity = PetCoreDbFileIdentity

interface PooledDbHandle {
  readonly key: string
  readonly filePath: string
  readonly db: DatabaseSync
  readonly readOnly: boolean
  readonly openSeq: number
  readonly dataVersionStmt: StatementSync
  readonly statements: Map<string, StatementSync>
  txDepth: number
  savepointSeq: number
  identity: FileIdentity
  idleTimer: ReturnType<typeof setTimeout> | undefined
  idleCloseMs: number
  lastUsedAt: number
}

const petDbPool = new Map<string, PooledDbHandle>()
const sharedPathListeners = new Map<string, Set<AvenloCoreDomainListener>>()
const pathOpQueues = new Map<string, Promise<unknown>>()
const localWriteSeqByPath = new Map<string, number>()
let nextHandleOpenSeq = 1
let exitHookRegistered = false

function bumpLocalWriteSeq(key: string): void {
  localWriteSeqByPath.set(key, (localWriteSeqByPath.get(key) ?? 0) + 1)
}

interface LocalWriteSeqCapable {
  getLocalWriteSeq(): number
}

function hasLocalWriteSeq(port: AvenloCoreDbPort): port is AvenloCoreDbPort & LocalWriteSeqCapable {
  return 'getLocalWriteSeq' in port && typeof port.getLocalWriteSeq === 'function'
}

function readPortLocalWriteSeq(port: AvenloCoreDbPort): number | undefined {
  if (!hasLocalWriteSeq(port)) return undefined
  const seq = port.getLocalWriteSeq()
  return Number.isFinite(seq) ? seq : undefined
}

interface FileReplaceEvictCapable {
  evictIfFileReplaced(): boolean
}

function hasFileReplaceEvict(port: AvenloCoreDbPort): port is AvenloCoreDbPort & FileReplaceEvictCapable {
  return 'evictIfFileReplaced' in port && typeof port.evictIfFileReplaced === 'function'
}

function evictPortIfFileReplaced(port: AvenloCoreDbPort): boolean {
  if (!hasFileReplaceEvict(port)) return false
  return port.evictIfFileReplaced()
}

function canonicalDbKey(filePath: string): string {
  const resolved = resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function closeSqliteSafely(db: DatabaseSync): void {
  try {
    db.close()
  } catch (error: unknown) {
    if (error instanceof Error && /not open|closed/iu.test(error.message)) return
    console.warn('[avenlo-pet-db] close warning:', error)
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
}

function sameFileSnapshot(a: FileIdentity, b: FileIdentity): boolean {
  return sameIdentity(a, b)
    && a.size === b.size
    && a.mtimeNs === b.mtimeNs
}

const EXPECTED_STAMP_SQLITE_ERROR = /not open|closed|no such table/iu

function readHandleDataVersion(
  handle: PooledDbHandle,
  context: 'captureVersionStamp' | 'isVersionStampCurrent',
): number {
  try {
    const row = handle.dataVersionStmt.get() as { data_version?: number } | undefined
    return typeof row?.data_version === 'number' ? row.data_version : 0
  } catch (error: unknown) {
    if (!(error instanceof Error && EXPECTED_STAMP_SQLITE_ERROR.test(error.message))) {
      process.emitWarning(`avenlo-pet-db: ${context} data_version failed: ${String(error)}`)
    }
    return 0
  }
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
  bumpLocalWriteSeq(handle.key)
  if (petDbPool.get(handle.key) === handle) petDbPool.delete(handle.key)
  handle.statements.clear()
  closeSqliteSafely(handle.db)
}

function armIdleTimer(handle: PooledDbHandle, delayMs: number): void {
  const timer = setTimeout(() => {
    handle.idleTimer = undefined
    const current = petDbPool.get(handle.key)
    if (current !== handle || current.txDepth > 0) return
    const elapsed = Date.now() - handle.lastUsedAt
    if (elapsed >= handle.idleCloseMs) {
      disposeHandle(handle)
    } else {
      armIdleTimer(handle, Math.max(10, handle.idleCloseMs - elapsed))
    }
  }, Math.max(10, Math.trunc(delayMs)))
  timer.unref()
  handle.idleTimer = timer
}

function scheduleIdleClose(handle: PooledDbHandle, idleCloseMs: number): void {
  handle.lastUsedAt = Date.now()
  if (handle.txDepth > 0) return
  const boundedMs = Math.max(10, Math.trunc(idleCloseMs))
  handle.idleCloseMs = boundedMs
  if (handle.idleTimer === undefined) {
    armIdleTimer(handle, boundedMs)
  }
}

function ensureExitHook(): void {
  if (exitHookRegistered) return
  exitHookRegistered = true
  process.once('exit', () => {
    closeAllPetCoreDbs()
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
      db = new DatabaseSync(filePath, { readOnly: true, timeout: 5000 })
      db.exec('PRAGMA busy_timeout = 5000;')
      db.exec('PRAGMA temp_store = MEMORY;')
    } else {
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
      db = new DatabaseSync(filePath, { timeout: 5000 })
      applyWritablePragmas(db)
      db.exec(PET_CORE_SCHEMA_SQL)
    }
    const identity = readFileIdentity(filePath)
    if (identity === undefined) {
      closeSqliteSafely(db)
      return undefined
    }
    while (petDbPool.size >= MAX_OPEN_PET_DB_HANDLES) {
      const candidate = [...petDbPool.values()].find(item => item.txDepth === 0)
      if (candidate === undefined) break
      disposeHandle(candidate)
    }
    ensureExitHook()
    const handle: PooledDbHandle = {
      key,
      filePath,
      db,
      readOnly: mode === 'readonly',
      openSeq: nextHandleOpenSeq++,
      dataVersionStmt: db.prepare('PRAGMA data_version'),
      statements: new Map(),
      txDepth: 0,
      savepointSeq: 0,
      identity,
      idleTimer: undefined,
      idleCloseMs,
      lastUsedAt: Date.now(),
    }
    petDbPool.set(key, handle)
    bumpLocalWriteSeq(key)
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
  const existing = petDbPool.get(key)
  if (existing !== undefined) {
    if (existing.txDepth > 0) return existing
    const currentIdentity = readFileIdentity(resolvedPath)
    if (currentIdentity === undefined || !sameIdentity(existing.identity, currentIdentity)) {
      disposeHandle(existing)
    } else if (mode !== 'readonly' && existing.readOnly) {
      disposeHandle(existing)
    } else {
      petDbPool.delete(key)
      petDbPool.set(key, existing)
      scheduleIdleClose(existing, idleCloseMs)
      return existing
    }
  }
  if (mode === 'readonly' && !existsSync(resolvedPath)) return undefined
  return openFreshHandle(key, resolvedPath, mode, idleCloseMs, onError)
}

function emitPathDomainChanged(pathKey: string, event: AvenloCoreDomainEvent): void {
  const listeners = sharedPathListeners.get(pathKey)
  if (listeners === undefined) return
  for (const listener of [...listeners]) {
    try {
      listener(event)
    } catch (error: unknown) {
      console.warn(`[avenlo-pet-db] domain listener error (${event.domain}):`, error)
    }
  }
}

/** 同步关闭指定路径对应的 Pet 独立池化连接（释放 Windows 文件锁）。 */
export function closePetCoreDb(targetPath?: string): boolean {
  if (targetPath === undefined) return closeAllPetCoreDbs() > 0
  const filePath = resolvePetCoreDbPath(targetPath)
  const handle = petDbPool.get(canonicalDbKey(filePath))
  if (handle === undefined) return false
  disposeHandle(handle)
  return true
}

/** 同步关闭进程内全部 Pet 独立池化连接。 */
export function closeAllPetCoreDbs(): number {
  const handles = [...petDbPool.values()]
  for (const handle of handles) disposeHandle(handle)
  return handles.length
}

/**
 * 在同一规范 `dbPath` 维度串行化异步多步事务（例如素材加载 + SQLite 原子提交），
 * 防止同进程多个 `PetStore` 实例交错竞争。
 */
export function runSerializedForPetDb<T>(
  dbPath: string,
  signal: AbortSignal | undefined,
  task: () => Promise<T> | T,
  scope = 'pet-state',
): Promise<T> {
  signal?.throwIfAborted()
  const key = `${canonicalDbKey(dbPath)}::${scope}`
  const previous = pathOpQueues.get(key) ?? Promise.resolve()
  const waitPrevious = signal === undefined
    ? previous
    : new Promise<void>((resolveWait, rejectWait) => {
      const onAbort = (): void => {
        rejectWait(signal.reason instanceof Error ? signal.reason : new Error('pet: operation aborted'))
      }
      if (signal.aborted) { onAbort(); return }
      signal.addEventListener('abort', onAbort, { once: true })
      void previous.finally(() => {
        signal.removeEventListener('abort', onAbort)
        if (!signal.aborted) resolveWait()
      })
    })
  const run = waitPrevious.then(() => {
    signal?.throwIfAborted()
    return task()
  })
  const tail = previous.then(
    () => (signal?.aborted ? undefined : run.then(() => undefined, () => undefined)),
    () => (signal?.aborted ? undefined : run.then(() => undefined, () => undefined)),
  )
  pathOpQueues.set(key, tail)
  void tail.finally(() => {
    if (pathOpQueues.get(key) === tail) pathOpQueues.delete(key)
  })
  return run
}

/**
 * Pet 统一核心数据库访问包装：
 * 若传入宿主 `AvenloCoreDbPort` 则直接委托（且 `close()` 不误关宿主连接），
 * 否则在规范路径上管理独立 `node:sqlite` WAL 连接池并幂等建表。
 */
export class PetCoreDb implements AvenloCoreDbPort {
  readonly dbPath: string
  private readonly pathKey: string
  private port: AvenloCoreDbPort | undefined
  private readonly idleCloseMs: number
  private readonly activeListeners = new Map<AvenloCoreDomainListener, () => void>()
  private schemaEnsuredOnPort = false
  private portTxDepth = 0
  private closed = false

  constructor(
    targetPathOrPort: string | AvenloCoreDbPort,
    options?: { readonly idleCloseMs?: number },
  ) {
    if (isAvenloCoreDbPort(targetPathOrPort)) {
      this.port = targetPathOrPort
      this.dbPath = targetPathOrPort.dbPath
      this.idleCloseMs = DEFAULT_PET_DB_IDLE_CLOSE_MS
    } else {
      this.port = undefined
      this.dbPath = resolvePetCoreDbPath(targetPathOrPort)
      const req = options?.idleCloseMs
      this.idleCloseMs = req !== undefined && Number.isFinite(req) && req >= 10
        ? Math.trunc(req)
        : DEFAULT_PET_DB_IDLE_CLOSE_MS
    }
    this.pathKey = canonicalDbKey(this.dbPath)
  }

  /** 是否委托外部注入的宿主 `avenloCoreDb` 服务。 */
  isSharedPort(): boolean { return this.port !== undefined }

  /** 动态绑定后挂载的宿主 `avenloCoreDb`（校验路径一致、释放临时独立句柄并迁移监听）。 */
  attachExternalPort(port: AvenloCoreDbPort): boolean {
    if (this.closed || this.portTxDepth > 0 || canonicalDbKey(port.dbPath) !== this.pathKey) return false
    if (this.port === port) return true
    const existing = petDbPool.get(this.pathKey)
    if (existing !== undefined && existing.txDepth > 0) return false
    if (existing !== undefined) disposeHandle(existing)
    for (const [listener, oldUnsub] of [...this.activeListeners]) {
      oldUnsub()
      this.activeListeners.set(listener, port.subscribeDomainChanged(listener))
    }
    this.port = port
    this.schemaEnsuredOnPort = false
    bumpLocalWriteSeq(this.pathKey)
    return true
  }

  /** 解绑先前挂载的宿主 `avenloCoreDb`（保留监听集合并回迁至本地路径总线）。 */
  detachExternalPort(port: AvenloCoreDbPort): void {
    if (this.port !== port) return
    this.port = undefined
    this.schemaEnsuredOnPort = false
    bumpLocalWriteSeq(this.pathKey)
    for (const [listener, oldUnsub] of [...this.activeListeners]) {
      oldUnsub()
      if (!this.closed) this.activeListeners.set(listener, this.subscribeLocalPathListener(listener))
    }
    if (this.closed) this.activeListeners.clear()
  }

  isClosed(): boolean { return this.closed }

  /** 纯只读查询（库缺失时零落盘返回 `fallback`）。 */
  withRead<T>(fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T, fallback: T): T {
    if (this.closed) return fallback
    if (this.port !== undefined) return this.port.withRead(fn, fallback)
    if (!petDbPool.has(this.pathKey) && !existsSync(this.dbPath)) return fallback
    let handle: PooledDbHandle | undefined
    try {
      handle = acquirePooledHandle(this.dbPath, 'readonly', this.idleCloseMs)
      if (handle === undefined) return fallback
      const active = handle
      const result = fn(active.db, sql => prepareCached(active, sql))
      if (petDbPool.get(active.key) === active && active.txDepth === 0) {
        if (this.isClosed()) disposeHandle(active)
        else scheduleIdleClose(active, this.idleCloseMs)
      }
      return result
    } catch (error: unknown) {
      if (handle !== undefined && handle.txDepth === 0 && petDbPool.get(handle.key) === handle) disposeHandle(handle)
      if (error instanceof Error && /no such table/iu.test(error.message)) return fallback
      throw error
    }
  }

  /** 在单个 `BEGIN IMMEDIATE` 事务内原子执行回调（嵌套自动降级为 `SAVEPOINT`）。 */
  withImmediateTx<T>(fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T): T {
    if (this.closed) throw new Error('pet-core-db: database client is closed')
    if (this.port !== undefined) {
      const activePort = this.port
      const needsSchema = !this.schemaEnsuredOnPort
      this.portTxDepth += 1
      try {
        const result = activePort.withImmediateTx((db, prepare) => {
          if (needsSchema) db.exec(PET_CORE_SCHEMA_SQL)
          return fn(db, prepare)
        })
        if (needsSchema && this.portTxDepth === 1 && this.port === activePort) this.schemaEnsuredOnPort = true
        return result
      } finally {
        this.portTxDepth = Math.max(0, this.portTxDepth - 1)
      }
    }
    let openError: unknown
    const handle = acquirePooledHandle(this.dbPath, 'write-create', this.idleCloseMs, (err) => { openError = err })
    if (handle === undefined) {
      throw openError instanceof Error ? openError : new Error(`pet-core-db: failed to open ${this.dbPath}`)
    }
    const nested = handle.txDepth > 0
    const spName = nested ? `sp_pet_${String(++handle.savepointSeq)}` : ''
    handle.db.exec(nested ? `SAVEPOINT ${spName}` : 'BEGIN IMMEDIATE')
    handle.txDepth += 1
    try {
      const value = fn(handle.db, sql => prepareCached(handle, sql))
      handle.db.exec(nested ? `RELEASE SAVEPOINT ${spName}` : 'COMMIT')
      handle.txDepth -= 1
      if (handle.txDepth === 0) {
        bumpLocalWriteSeq(handle.key)
        refreshHandleIdentity(handle)
        if (this.isClosed() && petDbPool.get(handle.key) === handle) disposeHandle(handle)
        else if (petDbPool.get(handle.key) === handle) scheduleIdleClose(handle, this.idleCloseMs)
      }
      return value
    } catch (error: unknown) {
      handle.txDepth = Math.max(0, handle.txDepth - 1)
      try {
        handle.db.exec(nested ? `ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName}` : 'ROLLBACK')
      } catch (rollbackError: unknown) {
        if (!(rollbackError instanceof Error && /no transaction|no such savepoint/iu.test(rollbackError.message))) {
          console.warn('[avenlo-pet-db] rollback warning:', rollbackError)
        }
      }
      if (handle.txDepth === 0 && petDbPool.get(handle.key) === handle) {
        refreshHandleIdentity(handle)
        scheduleIdleClose(handle, this.idleCloseMs)
      }
      throw error
    }
  }

  /** 读取 SQLite 跨连接递增的 `PRAGMA data_version`。 */
  getSqliteDataVersion(): number {
    if (this.closed) return 0
    if (this.port !== undefined) return this.port.getSqliteDataVersion()
    return this.withRead((_db, prepare) => {
      const row = prepare('PRAGMA data_version').get() as { data_version?: number } | undefined
      return typeof row?.data_version === 'number' ? row.data_version : 0
    }, 0)
  }

  /** 捕获当前连接可见的 SQLite 版本指纹（用于 `PetStore` 热点只读路径免 `SELECT payload_json` 与 `JSON.parse` 快跳）。 */
  captureVersionStamp(): PetCoreDbVersionStamp | undefined {
    if (this.closed) return undefined
    if (this.port !== undefined) {
      const localSeqBefore = readPortLocalWriteSeq(this.port)
      if (localSeqBefore === undefined) return undefined
      const fileIdentityBefore = readFileIdentity(this.dbPath)
      if (fileIdentityBefore === undefined) return undefined
      const dataVersion = this.port.getSqliteDataVersion()
      if (dataVersion <= 0) return undefined
      const localSeqAfter = readPortLocalWriteSeq(this.port)
      if (localSeqAfter === undefined || localSeqAfter !== localSeqBefore) return undefined
      const fileIdentityAfter = readFileIdentity(this.dbPath)
      if (fileIdentityAfter === undefined || !sameFileSnapshot(fileIdentityBefore, fileIdentityAfter)) return undefined
      return { source: 'port', dataVersion, localSeq: localSeqAfter, openSeq: 0, fileIdentity: fileIdentityAfter }
    }
    const handle = petDbPool.get(this.pathKey) ?? acquirePooledHandle(this.dbPath, 'readonly', this.idleCloseMs)
    if (handle === undefined) return undefined
    const dataVersion = readHandleDataVersion(handle, 'captureVersionStamp')
    if (dataVersion <= 0) return undefined
    return {
      source: 'pool',
      dataVersion,
      localSeq: localWriteSeqByPath.get(this.pathKey) ?? 0,
      openSeq: handle.openSeq,
    }
  }

  /**
   * 校验 SQLite 数据库自上次 `stamp` 以来是否未发生任何进程内提交、句柄替换、外部文件替换或跨进程写入。
   * 跨进程写入会使 SQLite 立即递增 `PRAGMA data_version`，进程内写入立即递增 `localWriteSeq`。
   */
  isVersionStampCurrent(stamp: PetCoreDbVersionStamp): boolean {
    if (this.closed) return false
    if (this.port !== undefined) {
      if (stamp.source !== 'port' || stamp.fileIdentity === undefined) return false
      const localSeqBefore = readPortLocalWriteSeq(this.port)
      if (localSeqBefore === undefined) return false
      if (localSeqBefore !== stamp.localSeq) {
        evictPortIfFileReplaced(this.port)
        return false
      }
      const currentIdentity = readFileIdentity(this.dbPath)
      if (currentIdentity === undefined || !sameFileSnapshot(stamp.fileIdentity, currentIdentity)) {
        evictPortIfFileReplaced(this.port)
        return false
      }
      const dataVersion = this.port.getSqliteDataVersion()
      if (dataVersion <= 0 || dataVersion !== stamp.dataVersion) return false
      const localSeqAfter = readPortLocalWriteSeq(this.port)
      return localSeqAfter !== undefined && localSeqAfter === stamp.localSeq
    }
    if (stamp.source !== 'pool') return false
    const handle = petDbPool.get(this.pathKey)
    if (handle === undefined || handle.openSeq !== stamp.openSeq) return false
    if ((localWriteSeqByPath.get(this.pathKey) ?? 0) !== stamp.localSeq) return false
    if (handle.txDepth === 0) {
      const currentIdentity = readFileIdentity(this.dbPath)
      if (currentIdentity === undefined || !sameFileSnapshot(handle.identity, currentIdentity)) {
        disposeHandle(handle)
        return false
      }
    }
    const dataVersion = readHandleDataVersion(handle, 'isVersionStampCurrent')
    if (dataVersion <= 0) return false
    handle.lastUsedAt = Date.now()
    return dataVersion === stamp.dataVersion
  }

  /** 广播领域状态变更事件（同时同步给同路径池化实例与宿主 `avenloCoreDb`）。 */
  notifyDomainChanged(domain: AvenloCoreDomain, detail?: Record<string, unknown>): void {
    if (this.closed) return
    const event: AvenloCoreDomainEvent = detail === undefined ? { domain } : { domain, detail }
    if (this.port !== undefined) {
      this.port.notifyDomainChanged(domain, detail)
      return
    }
    emitPathDomainChanged(this.pathKey, event)
  }

  private subscribeLocalPathListener(listener: AvenloCoreDomainListener): () => void {
    let set = sharedPathListeners.get(this.pathKey)
    if (set === undefined) {
      set = new Set()
      sharedPathListeners.set(this.pathKey, set)
    }
    set.add(listener)
    return (): void => {
      const current = sharedPathListeners.get(this.pathKey)
      if (current === undefined) return
      current.delete(listener)
      if (current.size === 0) sharedPathListeners.delete(this.pathKey)
    }
  }

  /** 订阅同库跨领域变更事件，返回退订函数。 */
  subscribeDomainChanged(listener: AvenloCoreDomainListener): () => void {
    if (this.closed) return () => {}
    const prev = this.activeListeners.get(listener)
    if (prev !== undefined) prev()
    const unsub = this.port !== undefined
      ? this.port.subscribeDomainChanged(listener)
      : this.subscribeLocalPathListener(listener)
    this.activeListeners.set(listener, unsub)
    return () => {
      const current = this.activeListeners.get(listener)
      if (current !== undefined) {
        this.activeListeners.delete(listener)
        current()
      }
    }
  }

  /** 仅当独立打开连接时关闭池化句柄；外部注入的共享 `avenloCoreDb` 由宿主拥有者负责关闭。 */
  close(): void {
    this.closed = true
    for (const unsub of [...this.activeListeners.values()]) unsub()
    this.activeListeners.clear()
    if (this.port !== undefined) return
    closePetCoreDb(this.dbPath)
  }
}

/** 创建或复用 {@link PetCoreDb} 实例。 */
export function openPetCoreDb(
  targetPathOrDb: string | AvenloCoreDbPort | PetCoreDb,
  options?: { readonly idleCloseMs?: number },
): PetCoreDb {
  if (targetPathOrDb instanceof PetCoreDb) return targetPathOrDb
  return new PetCoreDb(targetPathOrDb, options)
}
