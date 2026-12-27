/**
 * Avenlo 单一权威 `node:sqlite` 数据库内核（`avenlo-core.sqlite`）。
 * 统一托管 Memory、Companion、Pet 与统一因果承诺（`commitments`）全部持久化表、
 * 跨领域物理级联触发器、有界 WAL 连接池（LRU 上限 8 + `unref()` 空闲释放 + `statSync` 文件身份校验）、
 * 可嵌套 `BEGIN IMMEDIATE` 事务（内层自动降级 `SAVEPOINT`）与跨领域事件总线。
 */
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { initAvenloCoreSchema } from './core-db-schema.ts'
import { touchLruMap } from './internal-helpers.ts'

export { initAvenloCoreSchema } from './core-db-schema.ts'

/** 统一核心数据库默认文件名。 */
export const CORE_DB_FILENAME = 'avenlo-core.sqlite'
/** 进程级核心 SQLite 连接池允许同时打开的最大句柄数。 */
export const MAX_OPEN_CORE_DB_HANDLES = 8
/** 单个池化核心 SQLite 句柄的默认空闲自动关闭阈值（毫秒）。 */
export const DEFAULT_CORE_DB_IDLE_CLOSE_MS = 15_000
const MAX_CACHED_STATEMENTS_PER_HANDLE = 96
const READ_STAT_CACHE_TTL_MS = 250
const MAX_READ_STAT_CACHE_ENTRIES = 64
const NON_WINDOWS_MMAP_SIZE_BYTES = 134_217_728
const DEFAULT_IDLE_VACUUM_PAGES = 200

/** 跨领域变更广播支持的领域名。 */
export type AvenloCoreDomain = 'memory' | 'companion' | 'pet' | 'commitments' | (string & {})

/** 跨领域变更通知事件载荷。 */
export interface AvenloCoreDomainEvent {
  readonly domain: AvenloCoreDomain
  readonly detail?: Record<string, unknown>
}

/** 跨领域变更监听回调类型。 */
export type AvenloCoreDomainListener = (event: AvenloCoreDomainEvent) => void

/** 进程级核心 SQLite 句柄池与预编译语句缓存统计快照。 */
export interface CoreDbPoolStats {
  readonly openHandles: number
  readonly maxOpenHandles: number
  readonly totalOpens: number
  readonly handleHits: number
  readonly handleMisses: number
  readonly statementCacheHits: number
  readonly statementCacheMisses: number
  readonly cachedStatements: number
  readonly explicitCloses: number
  readonly lruEvictions: number
  readonly idleEvictions: number
  readonly identityEvictions: number
}

interface FileIdentity {
  readonly dev: bigint
  readonly ino: bigint
  readonly birthtimeNs: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
}

interface PooledCoreDbHandle {
  readonly key: string
  readonly filePath: string
  readonly db: DatabaseSync
  readonly readOnly: boolean
  readonly statements: Map<string, StatementSync>
  schemaInitialized: boolean
  txDepth: number
  savepointSeq: number
  identity: FileIdentity
  idleTimer: ReturnType<typeof setTimeout> | undefined
  idleCloseMs: number
}

type DisposeReason = 'explicit' | 'lru' | 'idle' | 'identity' | 'upgrade' | 'error'

const coreDbPool = new Map<string, PooledCoreDbHandle>()
const localWriteSeqByPath = new Map<string, number>()
const readStatCache = new Map<string, { readonly identity: FileIdentity; readonly checkedAtMs: number }>()

function invalidateReadStatCache(key?: string): void {
  if (key === undefined) readStatCache.clear()
  else readStatCache.delete(key)
}

function isInsideDir(targetPath: string, baseDir: string): boolean {
  const rel = relative(resolve(baseDir), resolve(targetPath))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function isInMemorySqlitePath(filePath: string): boolean {
  const trimmed = filePath.trim().toLowerCase()
  if (trimmed.length === 0 || trimmed === ':memory:') return true
  if (trimmed.startsWith('file::memory:')) return true
  return trimmed.startsWith('file:') && /[?&]mode=memory(?:&|$)/iu.test(trimmed)
}

function resolveWithRealpathFallback(targetPath: string): string {
  const resolved = resolve(targetPath)
  const suffix: string[] = []
  let cursor = resolved
  while (!existsSync(cursor)) {
    const parent = dirname(cursor)
    if (parent === cursor) return resolved
    suffix.unshift(relative(parent, cursor))
    cursor = parent
  }
  try {
    const realBase = realpathSync(cursor)
    return suffix.length === 0 ? realBase : join(realBase, ...suffix)
  } catch {
    return resolved
  }
}

/** 判断指定 SQLite 路径是否应强制禁用 `mmap_size`（Windows、空路径、内存库 URI 或临时目录及其真实路径）。 */
export function shouldDisableSqliteMmap(filePath: string): boolean {
  if (process.platform === 'win32' || isInMemorySqlitePath(filePath)) return true
  const tmp = tmpdir()
  if (isInsideDir(filePath, tmp)) return true
  const realTmp = resolveWithRealpathFallback(tmp)
  const realTarget = resolveWithRealpathFallback(filePath)
  return isInsideDir(realTarget, realTmp) || isInsideDir(realTarget, tmp) || isInsideDir(filePath, realTmp)
}

function applyMmapPragma(db: DatabaseSync, filePath: string): void {
  if (shouldDisableSqliteMmap(filePath)) {
    db.exec('PRAGMA mmap_size = 0;')
    return
  }
  try {
    db.exec(`PRAGMA mmap_size = ${String(NON_WINDOWS_MMAP_SIZE_BYTES)};`)
  } catch (error: unknown) {
    console.warn('[avenlo-core-db] mmap_size fallback to 0:', error)
    db.exec('PRAGMA mmap_size = 0;')
  }
}

function bumpLocalWriteSeq(key: string): void {
  localWriteSeqByPath.set(key, (localWriteSeqByPath.get(key) ?? 0) + 1)
  invalidateReadStatCache(key)
}
const coreDbCounters = {
  totalOpens: 0,
  handleHits: 0,
  handleMisses: 0,
  statementCacheHits: 0,
  statementCacheMisses: 0,
  explicitCloses: 0,
  lruEvictions: 0,
  idleEvictions: 0,
  identityEvictions: 0,
}

let exitHookRegistered = false

/**
 * 解析核心 SQLite 数据库绝对路径：以 `.sqlite` 结尾时直接使用该路径，否则视为目录并拼接 `avenlo-core.sqlite`。
 * @param targetPath - 数据库文件路径或所在目录路径。
 * @returns 规范化后的绝对 SQLite 文件路径。
 */
export function resolveCoreDbPath(targetPath: string): string {
  const resolved = resolve(targetPath)
  return resolved.toLowerCase().endsWith('.sqlite') ? resolved : join(resolved, CORE_DB_FILENAME)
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
    console.warn('[avenlo-core-db] close warning:', error)
  }
}

function readFileIdentity(filePath: string): FileIdentity | undefined {
  try {
    const st = statSync(filePath, { bigint: true })
    if (!st.isFile()) return undefined
    return {
      dev: st.dev,
      ino: st.ino,
      birthtimeNs: st.birthtimeNs,
      size: st.size,
      mtimeNs: st.mtimeNs,
    }
  } catch {
    return undefined
  }
}

function readFileIdentityCached(key: string, filePath: string): FileIdentity | undefined {
  const cached = readStatCache.get(key)
  const now = Date.now()
  if (cached !== undefined && now - cached.checkedAtMs < READ_STAT_CACHE_TTL_MS) {
    return cached.identity
  }
  const identity = readFileIdentity(filePath)
  if (identity === undefined) {
    readStatCache.delete(key)
    return undefined
  }
  touchLruMap(readStatCache, key, { identity, checkedAtMs: now }, MAX_READ_STAT_CACHE_ENTRIES)
  return identity
}

function sameIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev
    && a.ino === b.ino
    && a.birthtimeNs === b.birthtimeNs
    && a.size === b.size
    && a.mtimeNs === b.mtimeNs
}

function refreshHandleIdentity(handle: PooledCoreDbHandle): void {
  const next = readFileIdentity(handle.filePath)
  if (next !== undefined) handle.identity = next
}

function clearIdleTimer(handle: PooledCoreDbHandle): void {
  if (handle.idleTimer !== undefined) {
    clearTimeout(handle.idleTimer)
    handle.idleTimer = undefined
  }
}

function disposeHandle(handle: PooledCoreDbHandle, reason: DisposeReason): void {
  clearIdleTimer(handle)
  invalidateReadStatCache(handle.key)
  if (coreDbPool.get(handle.key) === handle) coreDbPool.delete(handle.key)
  handle.statements.clear()
  closeSqliteSafely(handle.db)
  if (reason === 'explicit') coreDbCounters.explicitCloses += 1
  else if (reason === 'lru') coreDbCounters.lruEvictions += 1
  else if (reason === 'idle') coreDbCounters.idleEvictions += 1
  else if (reason === 'identity') coreDbCounters.identityEvictions += 1
}

function scheduleIdleClose(handle: PooledCoreDbHandle, idleCloseMs: number): void {
  clearIdleTimer(handle)
  if (handle.txDepth > 0) return
  const boundedMs = Math.max(10, Math.trunc(idleCloseMs))
  handle.idleCloseMs = boundedMs
  const timer = setTimeout(() => {
    const current = coreDbPool.get(handle.key)
    if (current === handle && current.txDepth === 0) disposeHandle(handle, 'idle')
  }, boundedMs)
  timer.unref()
  handle.idleTimer = timer
}

function ensureExitHook(): void {
  if (exitHookRegistered) return
  exitHookRegistered = true
  process.once('exit', () => {
    closeAllCoreDbs()
  })
}

/** 检查当前 SQLite 连接中是否存在指定数据表（纯只读，避免触发 `no such table` 异常淘汰连接）。 */
export function hasSqliteTable(prepare: (sql: string) => StatementSync, tableName: string): boolean {
  return prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName) !== undefined
}

function prepareCached(handle: PooledCoreDbHandle, sql: string): StatementSync {
  const existing = handle.statements.get(sql)
  if (existing !== undefined) {
    touchLruMap(handle.statements, sql, existing, MAX_CACHED_STATEMENTS_PER_HANDLE)
    coreDbCounters.statementCacheHits += 1
    return existing
  }
  const compiled = handle.db.prepare(sql)
  coreDbCounters.statementCacheMisses += 1
  touchLruMap(handle.statements, sql, compiled, MAX_CACHED_STATEMENTS_PER_HANDLE)
  return compiled
}

function applyCommonPragmas(db: DatabaseSync, filePath: string): void {
  db.exec('PRAGMA busy_timeout = 5000;')
  db.exec('PRAGMA cache_size = -32000;')
  db.exec('PRAGMA temp_store = MEMORY;')
  applyMmapPragma(db, filePath)
}

function applyWritablePragmas(db: DatabaseSync, filePath: string): void {
  applyCommonPragmas(db, filePath)
  db.exec('PRAGMA foreign_keys = ON;')
  const pageCountRow = db.prepare('PRAGMA page_count').get() as { page_count?: number } | undefined
  if ((pageCountRow?.page_count ?? 0) === 0) {
    db.exec('PRAGMA auto_vacuum = INCREMENTAL;')
  }
  try {
    db.exec('PRAGMA journal_mode = WAL;')
  } catch (error: unknown) {
    if (!(error instanceof Error && /wal|lock|busy|readonly|disk|not supported/iu.test(error.message))) {
      throw error
    }
  }
  db.exec('PRAGMA wal_autocheckpoint = 1000;')
  db.exec('PRAGMA synchronous = NORMAL;')
}

function openFreshPooledHandle(
  key: string,
  filePath: string,
  mode: 'readonly' | 'write-existing' | 'write-create',
  idleCloseMs: number,
  onError?: (error: unknown) => void,
): PooledCoreDbHandle | undefined {
  let db: DatabaseSync | undefined
  try {
    if (mode === 'readonly') {
      db = new DatabaseSync(filePath, { readOnly: true, timeout: 5000 })
      applyCommonPragmas(db, filePath)
    } else {
      if (mode === 'write-create') mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
      db = new DatabaseSync(filePath, { timeout: 5000 })
      applyWritablePragmas(db, filePath)
      initAvenloCoreSchema(db)
    }
    const identity = readFileIdentity(filePath)
    if (identity === undefined) {
      closeSqliteSafely(db)
      return undefined
    }
    while (coreDbPool.size >= MAX_OPEN_CORE_DB_HANDLES) {
      const candidate = [...coreDbPool.values()].find(item => item.txDepth === 0)
      if (candidate === undefined) break
      disposeHandle(candidate, 'lru')
    }
    ensureExitHook()
    const handle: PooledCoreDbHandle = {
      key,
      filePath,
      db,
      readOnly: mode === 'readonly',
      statements: new Map(),
      schemaInitialized: mode !== 'readonly',
      txDepth: 0,
      savepointSeq: 0,
      identity,
      idleTimer: undefined,
      idleCloseMs,
    }
    coreDbCounters.handleMisses += 1
    coreDbCounters.totalOpens += 1
    coreDbPool.set(key, handle)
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
  mode: 'readonly' | 'write-existing' | 'write-create',
  idleCloseMs: number,
  onError?: (error: unknown) => void,
  useReadStatCache = false,
): PooledCoreDbHandle | undefined {
  const resolvedPath = resolve(filePath)
  const key = canonicalDbKey(resolvedPath)
  if (mode !== 'readonly') invalidateReadStatCache(key)
  const existing = coreDbPool.get(key)
  if (existing !== undefined) {
    if (existing.txDepth > 0) {
      coreDbCounters.handleHits += 1
      return existing
    }
    const currentIdentity = mode === 'readonly' && useReadStatCache
      ? readFileIdentityCached(key, resolvedPath)
      : readFileIdentity(resolvedPath)
    if (currentIdentity === undefined || !sameIdentity(existing.identity, currentIdentity)) {
      disposeHandle(existing, 'identity')
    } else if (mode !== 'readonly' && existing.readOnly) {
      disposeHandle(existing, 'upgrade')
    } else {
      coreDbPool.delete(key)
      coreDbPool.set(key, existing)
      coreDbCounters.handleHits += 1
      scheduleIdleClose(existing, idleCloseMs)
      return existing
    }
  }
  if (mode !== 'write-create' && !existsSync(resolvedPath)) return undefined
  return openFreshPooledHandle(key, resolvedPath, mode, idleCloseMs, onError)
}

/**
 * 若磁盘文件被外部删除或替换，立即淘汰池化旧句柄（绕过读路径 stat TTL 缓存）。
 * @param targetPath - 数据库文件路径或所在目录。
 * @returns 磁盘上存在有效数据库文件时返回 `true`。
 */
export function evictCoreDbIfMissing(targetPath: string): boolean {
  const filePath = resolveCoreDbPath(targetPath)
  const key = canonicalDbKey(filePath)
  invalidateReadStatCache(key)
  const existing = coreDbPool.get(key)
  const identity = readFileIdentity(filePath)
  if (identity === undefined) {
    if (existing !== undefined && existing.txDepth === 0) disposeHandle(existing, 'identity')
    return false
  }
  if (existing !== undefined && existing.txDepth === 0 && !sameIdentity(existing.identity, identity)) {
    disposeHandle(existing, 'identity')
  }
  return true
}

/**
 * 同步关闭指定路径对应的核心 SQLite 连接池句柄并清空预编译语句缓存。
 * @param targetPath - 数据库文件路径或目录路径；省略时关闭全部句柄。
 * @returns 是否找到并关闭了至少一个句柄。
 */
export function closeCoreDb(targetPath?: string): boolean {
  if (targetPath === undefined) return closeAllCoreDbs() > 0
  const filePath = resolveCoreDbPath(targetPath)
  const key = canonicalDbKey(filePath)
  invalidateReadStatCache(key)
  const handle = coreDbPool.get(key)
  if (handle === undefined) return false
  disposeHandle(handle, 'explicit')
  return true
}

/**
 * 同步关闭进程内所有已打开的核心 SQLite 句柄。
 * @returns 实际关闭的句柄数量。
 */
export function closeAllCoreDbs(): number {
  invalidateReadStatCache()
  const handles = [...coreDbPool.values()]
  for (const handle of handles) disposeHandle(handle, 'explicit')
  return handles.length
}

/**
 * 返回核心 SQLite 连接池与预编译语句缓存的只读运行统计快照。
 * @returns 连接池运行统计。
 */
export function getCoreDbPoolStats(): CoreDbPoolStats {
  let cachedStatements = 0
  for (const handle of coreDbPool.values()) cachedStatements += handle.statements.size
  return {
    openHandles: coreDbPool.size,
    maxOpenHandles: MAX_OPEN_CORE_DB_HANDLES,
    totalOpens: coreDbCounters.totalOpens,
    handleHits: coreDbCounters.handleHits,
    handleMisses: coreDbCounters.handleMisses,
    statementCacheHits: coreDbCounters.statementCacheHits,
    statementCacheMisses: coreDbCounters.statementCacheMisses,
    cachedStatements,
    explicitCloses: coreDbCounters.explicitCloses,
    lruEvictions: coreDbCounters.lruEvictions,
    idleEvictions: coreDbCounters.idleEvictions,
    identityEvictions: coreDbCounters.identityEvictions,
  }
}

/**
 * 跨包共享的 Avenlo 核心 SQLite 服务门面（`ctx.avenloCoreDb`）。
 * 封装有界 WAL 连接、可嵌套 `BEGIN IMMEDIATE` 事务、只读零落盘查询及跨领域变更广播。
 */
export class AvenloCoreDbService {
  readonly dbPath: string
  private readonly idleCloseMs: number
  private readonly domainListeners = new Set<AvenloCoreDomainListener>()
  private closed = false

  constructor(targetPath: string, options?: { readonly idleCloseMs?: number }) {
    this.dbPath = resolveCoreDbPath(targetPath)
    const req = options?.idleCloseMs
    this.idleCloseMs = req !== undefined && Number.isFinite(req) && req >= 10
      ? Math.trunc(req)
      : DEFAULT_CORE_DB_IDLE_CLOSE_MS
  }

  /**
   * 返回当前实例是否已被关闭。
   * @returns 实例已调用 `close()` 时返回 `true`。
   */
  isClosed(): boolean { return this.closed }

  /** 获取已初始化全部表结构的可写 `DatabaseSync` 连接句柄。 */
  get db(): DatabaseSync {
    if (this.closed) throw new Error('avenlo-core-db: database service is closed')
    let openError: unknown
    const handle = acquirePooledHandle(this.dbPath, 'write-create', this.idleCloseMs, (err) => { openError = err })
    if (handle === undefined) {
      throw openError instanceof Error ? openError : new Error(`avenlo-core-db: failed to open ${this.dbPath}`)
    }
    bumpLocalWriteSeq(handle.key)
    return handle.db
  }

  /**
   * 编译或命中当前句柄的预编译 `StatementSync` 缓存。
   * @param sql - 待编译的 SQLite 语句文本。
   * @returns 可复用的预编译语句句柄。
   */
  prepare(sql: string): StatementSync {
    if (this.closed) throw new Error('avenlo-core-db: database service is closed')
    let openError: unknown
    const handle = acquirePooledHandle(this.dbPath, 'write-create', this.idleCloseMs, (err) => { openError = err })
    if (handle === undefined) {
      throw openError instanceof Error ? openError : new Error(`avenlo-core-db: failed to open ${this.dbPath}`)
    }
    bumpLocalWriteSeq(handle.key)
    return prepareCached(handle, sql)
  }

  private withDbInternal<T>(
    mode: 'readonly' | 'write-existing' | 'write-create',
    fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T,
    onError: ((error: unknown) => void) | undefined,
    useReadStatCache: boolean,
  ): T | undefined {
    if (this.closed) return undefined
    let handle: PooledCoreDbHandle | undefined
    const openFailure: { hasError: boolean; error?: unknown } = { hasError: false }
    try {
      handle = acquirePooledHandle(this.dbPath, mode, this.idleCloseMs, (err) => {
        openFailure.hasError = true
        openFailure.error = err
      }, useReadStatCache)
      if (handle === undefined) {
        if (openFailure.hasError) onError?.(openFailure.error)
        return undefined
      }
      const active = handle
      clearIdleTimer(active)
      const result = fn(active.db, sql => prepareCached(active, sql))
      if (mode !== 'readonly' && active.txDepth === 0) {
        bumpLocalWriteSeq(active.key)
        refreshHandleIdentity(active)
      }
      if (this.isClosed() && active.txDepth === 0 && coreDbPool.get(active.key) === active) {
        disposeHandle(active, 'explicit')
      } else if (coreDbPool.get(active.key) === active && active.txDepth === 0) {
        scheduleIdleClose(active, this.idleCloseMs)
      }
      return result
    } catch (error: unknown) {
      onError?.(error)
      if (handle !== undefined && handle.txDepth === 0 && coreDbPool.get(handle.key) === handle) {
        disposeHandle(handle, 'error')
      }
      return undefined
    }
  }

  /**
   * 在受控句柄上执行读写或纯只读回调（`readonly` / `write-existing` 在文件缺失时零落盘返回 `undefined`）。
   * @param mode - 句柄访问模式。
   * @param fn - 数据库操作回调。
   * @param onError - 可选异常回调。
   * @returns 回调返回值，或缺失/异常时的 `undefined`。
   */
  withDb<T>(
    mode: 'readonly' | 'write-existing' | 'write-create',
    fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T,
    onError?: (error: unknown) => void,
  ): T | undefined {
    return this.withDbInternal(mode, fn, onError, false)
  }

  /**
   * 纯只读查询辅助：数据库文件尚未创建时零落盘直接返回 `fallback`（带 250ms 读路径 stat TTL 缓存）。
   * @param fn - 只读查询回调。
   * @param fallback - 文件不存在或查询降级时的回退值。
   * @returns 查询结果或回退值。
   */
  withRead<T>(fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T, fallback: T): T {
    if (this.closed) return fallback
    const key = canonicalDbKey(this.dbPath)
    const identity = readFileIdentityCached(key, this.dbPath)
    if (identity === undefined) {
      const existing = coreDbPool.get(key)
      if (existing !== undefined && existing.txDepth === 0) disposeHandle(existing, 'identity')
      return fallback
    }
    const result = this.withDbInternal('readonly', fn, undefined, true)
    return result === undefined ? fallback : result
  }

  /**
   * 在单个 `BEGIN IMMEDIATE` 事务中原子执行回调（嵌套调用自动使用 `SAVEPOINT` 保持可组合原子性）。
   * @param fn - 事务体内执行的同步数据库操作。
   * @returns 事务回调的返回值。
   */
  withImmediateTx<T>(fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T): T {
    if (this.closed) throw new Error('avenlo-core-db: database service is closed')
    let openError: unknown
    const handle = acquirePooledHandle(this.dbPath, 'write-create', this.idleCloseMs, (err) => { openError = err })
    if (handle === undefined) {
      throw openError instanceof Error ? openError : new Error(`avenlo-core-db: failed to open ${this.dbPath}`)
    }
    clearIdleTimer(handle)
    const nested = handle.txDepth > 0
    const spName = nested ? `sp_avenlo_${String(++handle.savepointSeq)}` : ''
    handle.db.exec(nested ? `SAVEPOINT ${spName}` : 'BEGIN IMMEDIATE')
    handle.txDepth += 1
    try {
      const value = fn(handle.db, sql => prepareCached(handle, sql))
      handle.db.exec(nested ? `RELEASE SAVEPOINT ${spName}` : 'COMMIT')
      handle.txDepth -= 1
      if (handle.txDepth === 0) {
        bumpLocalWriteSeq(handle.key)
        refreshHandleIdentity(handle)
        if (this.isClosed() && coreDbPool.get(handle.key) === handle) disposeHandle(handle, 'explicit')
        else if (coreDbPool.get(handle.key) === handle) scheduleIdleClose(handle, this.idleCloseMs)
      }
      return value
    } catch (error: unknown) {
      handle.txDepth = Math.max(0, handle.txDepth - 1)
      try {
        handle.db.exec(nested ? `ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName}` : 'ROLLBACK')
      } catch (rollbackError: unknown) {
        if (!(rollbackError instanceof Error && /no transaction|no such savepoint/iu.test(rollbackError.message))) {
          console.warn('[avenlo-core-db] rollback warning:', rollbackError)
        }
      }
      if (handle.txDepth === 0 && coreDbPool.get(handle.key) === handle) {
        refreshHandleIdentity(handle)
        scheduleIdleClose(handle, this.idleCloseMs)
      }
      throw error
    }
  }

  /**
   * 对既有数据库执行纯 WAL 恢复（不建表、不改 schema），用于只读打开命中脏 WAL 时自愈。
   * @returns WAL 恢复并完成只读探活时返回 `true`。
   */
  recoverWalForRead(): boolean {
    if (this.closed || !existsSync(this.dbPath)) return false
    const existing = coreDbPool.get(canonicalDbKey(this.dbPath))
    if (existing !== undefined && existing.txDepth > 0) return false
    closeCoreDb(this.dbPath)
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(this.dbPath, { timeout: 5000 })
      db.exec('PRAGMA busy_timeout = 5000;')
      db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()
      return true
    } catch {
      return false
    } finally {
      if (db !== undefined) closeSqliteSafely(db)
    }
  }

  /**
   * 执行 WAL 检查点并刷新池化句柄身份。
   * @param mode - SQLite `wal_checkpoint` 模式，默认为 `'PASSIVE'`。
   * @returns 检查点成功执行时返回 `true`。
   */
  checkpointWal(mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' = 'PASSIVE'): boolean {
    if (this.closed) return false
    return this.withDb('write-existing', (db) => {
      db.exec(`PRAGMA wal_checkpoint(${mode})`)
      return true
    }) ?? false
  }

  /**
   * 在空闲窗口安全执行 `PRAGMA optimize`、`PRAGMA wal_checkpoint(PASSIVE)` 与增量页回收。
   * 增量回收前强制 `PRAGMA mmap_size = 0`，避免 Windows NTFS 或内存映射冲突。
   * @param options - 可选维护配置（`vacuumPages` 指定增量回收页数上限，默认 200）。
   * @returns 各项维护步骤是否执行成功。
   */
  runIdleMaintenance(options?: { readonly vacuumPages?: number }): {
    readonly optimized: boolean
    readonly checkpointed: boolean
    readonly vacuumed: boolean
  } {
    const empty = { optimized: false, checkpointed: false, vacuumed: false }
    if (this.closed || !existsSync(this.dbPath)) return empty
    const reqPages = options?.vacuumPages
    const vacuumPages = reqPages !== undefined && Number.isFinite(reqPages)
      ? Math.max(0, Math.trunc(reqPages))
      : DEFAULT_IDLE_VACUUM_PAGES
    return this.withDb('write-existing', (db) => {
      let optimized = false
      let checkpointed = false
      let vacuumed = false
      try {
        db.exec('PRAGMA optimize;')
        optimized = true
      } catch (error: unknown) {
        console.warn('[avenlo-core-db] PRAGMA optimize warning:', error)
      }
      try {
        db.exec('PRAGMA wal_checkpoint(PASSIVE);')
        checkpointed = true
      } catch (error: unknown) {
        console.warn('[avenlo-core-db] wal_checkpoint(PASSIVE) warning:', error)
      }
      if (vacuumPages > 0) {
        try {
          db.exec('PRAGMA mmap_size = 0;')
          db.exec(`PRAGMA incremental_vacuum(${String(vacuumPages)});`)
          vacuumed = true
        } catch (error: unknown) {
          console.warn('[avenlo-core-db] incremental_vacuum warning:', error)
        } finally {
          applyMmapPragma(db, this.dbPath)
        }
      }
      return { optimized, checkpointed, vacuumed }
    }) ?? empty
  }

  /**
   * 读取 SQLite 跨连接自动递增的 `PRAGMA data_version`（库缺失时零落盘返回 `0`）。
   * @returns 当前连接可见的数据版本号。
   */
  getSqliteDataVersion(): number {
    return this.withRead((_db, prepare) => {
      const row = prepare('PRAGMA data_version').get() as { data_version?: number } | undefined
      return typeof row?.data_version === 'number' ? row.data_version : 0
    }, 0)
  }

  /**
   * 读取当前进程内该核心库路径的单调写入/重开代次序号，供同进程多实例配合 `data_version` 做 O(1) 快跳。
   * @returns 进程内单调递增代次序号。
   */
  getLocalWriteSeq(): number {
    return localWriteSeqByPath.get(canonicalDbKey(this.dbPath)) ?? 0
  }

  /**
   * 绕过 250ms 读路径 stat TTL 缓存校验磁盘文件身份；若磁盘文件缺失或身份变化，立即清空 stat 缓存并淘汰陈旧池化句柄。
   * @returns 实际淘汰了陈旧池化句柄时返回 `true`。
   */
  evictIfFileReplaced(): boolean {
    if (this.closed) return false
    const key = canonicalDbKey(this.dbPath)
    const before = coreDbPool.get(key)
    invalidateReadStatCache(key)
    evictCoreDbIfMissing(this.dbPath)
    return before !== undefined && coreDbPool.get(key) !== before
  }

  /**
   * 向进程内同库跨领域监听者广播领域状态变更（异常隔离）。
   * @param domain - 发生变更的核心领域名。
   * @param detail - 可选的附加变更详情载荷。
   */
  notifyDomainChanged(domain: AvenloCoreDomain, detail?: Record<string, unknown>): void {
    const event: AvenloCoreDomainEvent = detail === undefined ? { domain } : { domain, detail }
    for (const listener of [...this.domainListeners]) {
      try {
        listener(event)
      } catch (error: unknown) {
        console.warn(`[avenlo-core-db] domain listener error (${domain}):`, error)
      }
    }
  }

  /**
   * 订阅进程内跨领域变更事件，返回幂等退订函数。
   * @param listener - 领域变更回调。
   * @returns 调用后解除订阅的幂等清理函数。
   */
  subscribeDomainChanged(listener: AvenloCoreDomainListener): () => void {
    this.domainListeners.add(listener)
    return () => { this.domainListeners.delete(listener) }
  }

  /** 释放当前服务绑定的池化连接并清空订阅者。 */
  close(): void {
    this.closed = true
    this.domainListeners.clear()
    closeCoreDb(this.dbPath)
  }
}

/**
 * 打开绑定至指定目录或 `.sqlite` 路径的 `AvenloCoreDbService`（惰性建库，兼容 Plan 只读模式）。
 * @param targetPath - 数据库文件路径或所在目录路径。
 * @param options - 可选空闲自动关闭毫秒数。
 * @returns 核心数据库服务实例。
 */
export function openCoreDb(targetPath: string, options?: { readonly idleCloseMs?: number }): AvenloCoreDbService {
  return new AvenloCoreDbService(targetPath, options)
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    avenloCoreDb: AvenloCoreDbService
  }
}
