/**
 * Episodic SQLite 4.0 受控常驻 WAL 连接池、预编译 StatementSync 缓存与 FTS5 中英双语分词助手。
 * 对齐 `runtime-db.ts` 的句柄卫生规范：按规范路径键控 LRU（上限 8）+ `unref()` 空闲关闭 +
 * `statSync` 文件身份校验 + 首次建表标记 + 损坏库 `try/catch` 降级 + 显式关闭零残留 `EBUSY`。
 */
import { existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { reportMemoryUnexpectedFallback } from './ops-log.ts'

export const MAX_OPEN_EPISODIC_DB_HANDLES = 8
export const DEFAULT_EPISODIC_DB_IDLE_CLOSE_MS = 15_000
const MAX_CACHED_STATEMENTS = 32
const EPISODIC_FILENAME = 'episodic.sqlite'

export const EPISODIC_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS episodic_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS episodic_events (
  id TEXT PRIMARY KEY,
  occurred_at TEXT NOT NULL,
  occurred_ms INTEGER NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  workspace_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  summary_hash TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  memory_ids_json TEXT NOT NULL DEFAULT '[]',
  scene TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_episodic_occurred ON episodic_events(occurred_ms DESC);
CREATE INDEX IF NOT EXISTS idx_episodic_ws_occurred ON episodic_events(workspace_id, occurred_ms DESC);
CREATE INDEX IF NOT EXISTS idx_episodic_session_occurred ON episodic_events(session_id, occurred_ms DESC);
CREATE INDEX IF NOT EXISTS idx_episodic_summary_hash ON episodic_events(summary_hash, occurred_ms DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS episodic_events_fts USING fts5(event_id UNINDEXED, content);
`

interface FileIdentity {
  readonly dev: bigint
  readonly ino: bigint
  readonly birthtimeNs: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
}

export interface PooledEpisodicDbHandle {
  readonly key: string
  readonly filePath: string
  readonly db: DatabaseSync
  readonly readOnly: boolean
  readonly statements: Map<string, StatementSync>
  schemaInitialized: boolean
  identity: FileIdentity
  idleTimer: ReturnType<typeof setTimeout> | undefined
  idleCloseMs: number
  writesSincePrune: number
}

const episodicDbPool = new Map<string, PooledEpisodicDbHandle>()
let episodicExitHookRegistered = false

export function resolveEpisodicDbPath(dirOrDbPath: string): string {
  return dirOrDbPath.endsWith('.sqlite') ? resolve(dirOrDbPath) : resolve(join(dirOrDbPath, EPISODIC_FILENAME))
}

function canonicalDbKey(filePath: string): string {
  const resolved = resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function closeSqliteSafely(db: DatabaseSync, context: string): void {
  try {
    db.close()
  } catch (error: unknown) {
    if (error instanceof Error && /not open|closed/iu.test(error.message)) return
    reportMemoryUnexpectedFallback(`episodic-db ${context}`, error)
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
  } catch (error: unknown) {
    reportMemoryUnexpectedFallback('episodic-db readFileIdentity', error, 'fs')
    return undefined
  }
}

function sameIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs
    && a.size === b.size && a.mtimeNs === b.mtimeNs
}

function clearIdleTimer(handle: PooledEpisodicDbHandle): void {
  if (handle.idleTimer !== undefined) {
    clearTimeout(handle.idleTimer)
    handle.idleTimer = undefined
  }
}

function scheduleIdleClose(handle: PooledEpisodicDbHandle): void {
  clearIdleTimer(handle)
  if (handle.idleCloseMs <= 0) return
  const timer = setTimeout(() => {
    const current = episodicDbPool.get(handle.key)
    if (current === handle) disposeHandle(handle)
  }, handle.idleCloseMs)
  timer.unref()
  handle.idleTimer = timer
}

function disposeHandle(handle: PooledEpisodicDbHandle): void {
  clearIdleTimer(handle)
  handle.statements.clear()
  if (episodicDbPool.get(handle.key) === handle) episodicDbPool.delete(handle.key)
  closeSqliteSafely(handle.db, 'disposeHandle')
}

function registerExitCleanup(): void {
  if (episodicExitHookRegistered) return
  episodicExitHookRegistered = true
  process.once('exit', () => {
    closeAllEpisodicTimelineDbs()
  })
}

function isSqliteCorruptionError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const errcode = 'errcode' in error ? error.errcode : undefined
  if (errcode === 11 || errcode === 26) return true
  const msg = error instanceof Error ? error.message : ''
  return /\bSQLITE_(?:CORRUPT|NOTADB)\b|file is not a database|database disk image is malformed/iu.test(msg)
}

function quarantineCorruptEpisodicDb(filePath: string, error: unknown): void {
  const key = canonicalDbKey(filePath)
  const existing = episodicDbPool.get(key)
  if (existing !== undefined) disposeHandle(existing)
  const ts = `${Date.now()}-${Math.floor(Math.random() * 10_000)}`
  let primaryTarget: string | undefined
  for (const suffix of ['', '-wal', '-shm']) {
    const src = `${filePath}${suffix}`
    if (!existsSync(src)) continue
    const dest = `${filePath}.corrupt-${ts}${suffix}`
    try {
      renameSync(src, dest)
      if (suffix === '') primaryTarget = dest
    } catch (renameError: unknown) {
      reportMemoryUnexpectedFallback(`episodic-db quarantine ${suffix || 'main'}`, renameError, 'fs')
    }
  }
  console.warn(`memory: quarantined corrupt episodic.sqlite to ${primaryTarget ?? `${filePath}.corrupt-${ts}`}; rebuilding empty database`, error)
}

function ensurePooledHandle(
  filePath: string,
  mode: 'readonly' | 'write-existing' | 'write-create',
): PooledEpisodicDbHandle | undefined {
  const key = canonicalDbKey(filePath)
  const needsWritable = mode !== 'readonly'
  let handle = episodicDbPool.get(key)

  if (handle !== undefined) {
    const diskId = existsSync(filePath) ? readFileIdentity(filePath) : undefined
    if (diskId === undefined || !sameIdentity(handle.identity, diskId) || (needsWritable && handle.readOnly)) {
      disposeHandle(handle)
      handle = undefined
    }
  }

  if (handle === undefined) {
    if (!existsSync(filePath) && mode !== 'write-create') return undefined
    if (mode === 'write-create') {
      mkdirSync(dirname(filePath), { recursive: true })
    }
    while (episodicDbPool.size >= MAX_OPEN_EPISODIC_DB_HANDLES) {
      const oldest = episodicDbPool.values().next().value
      if (oldest === undefined) break
      disposeHandle(oldest)
    }
    const db = new DatabaseSync(filePath, needsWritable ? {} : { readOnly: true })
    try {
      if (needsWritable) {
        try {
          db.exec('PRAGMA journal_mode = WAL;')
        } catch (walError: unknown) {
          if (isSqliteCorruptionError(walError)) throw walError
          reportMemoryUnexpectedFallback('episodic-db WAL pragma fallback', walError, 'fs')
        }
        db.exec('PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;')
      } else {
        db.exec('PRAGMA busy_timeout = 5000;')
      }
      const initialId = readFileIdentity(filePath) ?? { dev: 0n, ino: 0n, birthtimeNs: 0n, size: 0n, mtimeNs: 0n }
      handle = {
        key,
        filePath,
        db,
        readOnly: !needsWritable,
        statements: new Map(),
        schemaInitialized: false,
        identity: initialId,
        idleTimer: undefined,
        idleCloseMs: DEFAULT_EPISODIC_DB_IDLE_CLOSE_MS,
        writesSincePrune: 0,
      }
      episodicDbPool.set(key, handle)
      registerExitCleanup()
    } catch (error: unknown) {
      closeSqliteSafely(db, 'open-init')
      throw error
    }
  } else {
    // LRU touch
    episodicDbPool.delete(key)
    episodicDbPool.set(key, handle)
  }

  if (needsWritable && !handle.schemaInitialized) {
    try {
      handle.db.exec(EPISODIC_SCHEMA_SQL)
      backfillFtsIfNeeded(handle.db)
      handle.schemaInitialized = true
      const latestId = readFileIdentity(filePath)
      if (latestId !== undefined) handle.identity = latestId
    } catch (error: unknown) {
      disposeHandle(handle)
      throw error
    }
  }
  return handle
}

function backfillFtsIfNeeded(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    const marker = db.prepare("SELECT value FROM episodic_meta WHERE key = 'fts_version'").get() as { value?: string } | undefined
    if (marker?.value === '4') {
      db.exec('COMMIT')
      return
    }
    const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM episodic_events').get() as { cnt?: number } | undefined
    const eventCount = countRow?.cnt ?? 0
    if (eventCount > 0) {
      const ftsCountRow = db.prepare('SELECT COUNT(*) AS cnt FROM episodic_events_fts').get() as { cnt?: number } | undefined
      const ftsCount = ftsCountRow?.cnt ?? 0
      const existingIds = ftsCount > 0
        ? new Set((db.prepare('SELECT event_id FROM episodic_events_fts').all() as Array<{ event_id: string }>).map(r => r.event_id))
        : new Set<string>()
      const rows = db.prepare('SELECT id, summary, tags_json, scene FROM episodic_events').all() as Array<{
        id: string
        summary: string
        tags_json: string
        scene: string
      }>
      const insertFts = db.prepare('INSERT INTO episodic_events_fts (event_id, content) VALUES (?, ?)')
      for (const row of rows) {
        if (existingIds.has(row.id)) continue
        insertFts.run(row.id, buildEpisodicFtsDocument(row.summary, row.tags_json, row.scene))
      }
    }
    db.prepare("INSERT OR REPLACE INTO episodic_meta (key, value) VALUES ('fts_version', '4')").run()
    db.exec('COMMIT')
  } catch (error: unknown) {
    try {
      db.exec('ROLLBACK')
    } catch (rollbackError: unknown) {
      if (!(rollbackError instanceof Error && /no transaction/iu.test(rollbackError.message))) {
        reportMemoryUnexpectedFallback('episodic-db backfillFtsIfNeeded rollback', rollbackError)
      }
    }
    throw error
  }
}

export function getCachedStatement(handle: PooledEpisodicDbHandle, sql: string): StatementSync {
  const existing = handle.statements.get(sql)
  if (existing !== undefined) {
    handle.statements.delete(sql)
    handle.statements.set(sql, existing)
    return existing
  }
  const stmt = handle.db.prepare(sql)
  handle.statements.set(sql, stmt)
  while (handle.statements.size > MAX_CACHED_STATEMENTS) {
    const oldestSql = handle.statements.keys().next().value
    if (oldestSql === undefined) break
    handle.statements.delete(oldestSql)
  }
  return stmt
}

export function withEpisodicDb<T>(
  filePath: string,
  mode: 'readonly' | 'write-existing' | 'write-create',
  fallback: T,
  fn: (handle: PooledEpisodicDbHandle, prepare: (sql: string) => StatementSync) => T,
): T {
  let handle: PooledEpisodicDbHandle | undefined
  try {
    handle = ensurePooledHandle(filePath, mode)
    if (handle === undefined) return fallback
    const activeHandle = handle
    clearIdleTimer(activeHandle)
    const out = fn(activeHandle, sql => getCachedStatement(activeHandle, sql))
    if (!activeHandle.readOnly) {
      const latestId = readFileIdentity(filePath)
      if (latestId !== undefined) activeHandle.identity = latestId
    }
    scheduleIdleClose(activeHandle)
    return out
  } catch (error: unknown) {
    if (handle !== undefined) disposeHandle(handle)
    if (mode !== 'readonly' && isSqliteCorruptionError(error)) {
      quarantineCorruptEpisodicDb(filePath, error)
      try {
        const rebuilt = ensurePooledHandle(filePath, 'write-create')
        if (rebuilt === undefined) return fallback
        handle = rebuilt
        clearIdleTimer(rebuilt)
        const out = fn(rebuilt, sql => getCachedStatement(rebuilt, sql))
        const latestId = readFileIdentity(filePath)
        if (latestId !== undefined) rebuilt.identity = latestId
        scheduleIdleClose(rebuilt)
        return out
      } catch (retryError: unknown) {
        reportMemoryUnexpectedFallback(`episodic-db ${mode} retry`, retryError)
        if (handle !== undefined) disposeHandle(handle)
        return fallback
      }
    }
    reportMemoryUnexpectedFallback(`episodic-db ${mode}`, error)
    return fallback
  }
}

/** 释放指定目录或数据库路径对应的常驻 WAL 连接句柄（供测试与 Store.close() 同步释放）。 */
export function closeEpisodicTimelineDb(dirOrDbPath?: string): void {
  if (dirOrDbPath === undefined) {
    closeAllEpisodicTimelineDbs()
    return
  }
  const targetKey = canonicalDbKey(resolveEpisodicDbPath(dirOrDbPath))
  const handle = episodicDbPool.get(targetKey)
  if (handle !== undefined) disposeHandle(handle)
}

/** 清空并关闭全部 Episodic SQLite 连接池句柄。 */
export function closeAllEpisodicTimelineDbs(): void {
  for (const handle of [...episodicDbPool.values()]) {
    disposeHandle(handle)
  }
}

/** 返回当前 Episodic SQLite 连接池统计信息（用于基准测试与句柄验证）。 */
export function getEpisodicDbPoolStats(): { readonly openHandles: number } {
  return { openHandles: episodicDbPool.size }
}

const SYMBOL_ALIAS_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![a-z0-9_])c\+\+(?![a-z0-9_+])/giu, 'c__plus__plus'],
  [/(?<![a-z0-9_])c#(?![a-z0-9_#])/giu, 'c__sharp'],
  [/(?<![a-z0-9_])f#(?![a-z0-9_#])/giu, 'f__sharp'],
  [/(?<![a-z0-9_])\.net(?![a-z0-9_])/giu, 'dotnet'],
]

const UNINDEXED_SEGMENT_RE = /(?:[+#/:=*]|^[a-z]$)/iu

/** 中英文双语 2-gram + 词元 + 符号词特征分词，供 FTS5 索引与检索对齐。 */
export function tokenizeForEpisodicFts(text: string): string[] {
  const norm = text.normalize('NFKC').toLowerCase()
  const terms = new Set<string>()
  for (const [pattern, alias] of SYMBOL_ALIAS_PATTERNS) {
    if (pattern.test(norm)) terms.add(alias)
    pattern.lastIndex = 0
  }
  for (const word of norm.match(/[a-z0-9._@-]{2,}/gu) ?? []) {
    terms.add(word)
  }
  for (const span of norm.match(/[\p{Script=Han}]+/gu) ?? []) {
    if (span.length === 1) {
      terms.add(span)
      continue
    }
    if (span.length <= 4) terms.add(span)
    for (let i = 0; i <= span.length - 2; i += 1) {
      terms.add(span.slice(i, i + 2))
    }
  }
  return [...terms].slice(0, 128)
}

/** 检测查询中是否包含未稳定入 FTS5 词元的非空白词段（如 `C++`/`C#`/单字符符号），需走精确 `LIKE` 校验。 */
export function hasUnindexedEpisodicTerms(rawQuery: string): boolean {
  const norm = rawQuery.normalize('NFKC').trim()
  if (norm.length === 0) return false
  for (const seg of norm.split(/\s+/u)) {
    if (seg.length === 0) continue
    if (UNINDEXED_SEGMENT_RE.test(seg)) return true
  }
  return false
}

/** 将一条情景记录的摘要、标签和场景拼成 FTS5 索引词元文本。 */
export function buildEpisodicFtsDocument(summary: string, tagsOrJson: readonly string[] | string, scene: string): string {
  const tagsText = typeof tagsOrJson === 'string' ? tagsOrJson : tagsOrJson.join(' ')
  return tokenizeForEpisodicFts(`${summary} ${tagsText} ${scene}`).join(' ')
}

/** 构造安全的 FTS5 `MATCH` 表达式（逐词双引号转义，永不因特殊字符报错）。 */
export function buildSafeFtsMatchQuery(queryText: string): string | undefined {
  const terms = tokenizeForEpisodicFts(queryText).slice(0, 12)
  if (terms.length === 0) return undefined
  return terms.map(term => `"${term.replaceAll('"', '""')}"`).join(' AND ')
}

/** 转义 SQL `LIKE` 通配符 `%`、`_`、`\`（配合 `ESCAPE '\'`）。 */
export function escapeSqlLikePattern(term: string): string {
  return term.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
}
