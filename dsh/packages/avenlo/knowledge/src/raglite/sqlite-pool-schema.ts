/**
 * Pooled `node:sqlite` connection lifecycle, prepared statement LRU, pragma tuning, and schema migrations for RAGLite.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/sqlite-pool-schema
 */

import { mkdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, resolve, sep } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { reportKnowledgeUnexpectedFallback } from '../events.ts'
import { WorkerTaskAbortedError } from '../shared/abort.ts'
import { canonicalDbPathKey } from './doc-block-cache.ts'
import {
  clearDocIdCache,
  encodePathTokens,
  encodeRagliteIndexTokens,
  encodeSectionTokens,
  lruGet,
  lruSet,
} from './query-encoding.ts'
import {
  CHUNK_DOC_JOIN,
  type OpenRagliteDatabase,
  RAGLITE_APP_ID,
  RAGLITE_SCHEMA_VERSION,
  RagliteSchemaError,
  type RagliteSqlitePragmas,
} from './sqlite-types.ts'

const MAX_OPEN_RAGLITE_DBS = 16
const MAX_PREPARED_STATEMENTS_PER_DB = 64
const RAGLITE_SQLITE_CACHE_SIZE_KB = -32000
const RAGLITE_SQLITE_WAL_AUTOCHECKPOINT = 1000
const RAGLITE_SQLITE_POSIX_MMAP_BYTES = 64 * 1024 * 1024

const CREATE_FTS_V2_SQL = `
  CREATE VIRTUAL TABLE IF NOT EXISTS raglite_chunks_fts USING fts5(
    path_tokens, section_tokens, search_tokens,
    content='raglite_chunks', content_rowid='rowid', tokenize='unicode61', detail='column'
  );
  CREATE TRIGGER IF NOT EXISTS raglite_chunks_ai AFTER INSERT ON raglite_chunks BEGIN
    INSERT INTO raglite_chunks_fts(rowid, path_tokens, section_tokens, search_tokens)
      VALUES (new.rowid, new.path_tokens, new.section_tokens, new.search_tokens);
  END;
  CREATE TRIGGER IF NOT EXISTS raglite_chunks_ad AFTER DELETE ON raglite_chunks BEGIN
    INSERT INTO raglite_chunks_fts(raglite_chunks_fts, rowid, path_tokens, section_tokens, search_tokens)
      VALUES ('delete', old.rowid, old.path_tokens, old.section_tokens, old.search_tokens);
  END;
`

const openDatabases = new Map<string, OpenRagliteDatabase>()
const databaseStatementCaches = new WeakMap<DatabaseSync, Map<string, StatementSync>>()
const dbCloseHooks = new Set<(dbPath?: string) => void>()

/**
 * Register a listener invoked whenever one or all RAGLite SQLite handles are discarded or closed.
 * @param listener - Callback receiving a database path to invalidate, or `undefined` for all databases.
 */
export function registerRagliteDbCloseHook(listener: (dbPath?: string) => void): void {
  dbCloseHooks.add(listener)
}

function notifyDbCloseHooks(dbPath?: string): void {
  for (const hook of dbCloseHooks) hook(dbPath)
}

/**
 * Prepare or retrieve a cached `StatementSync` from the per-connection LRU statement cache.
 * @param db - Open SQLite connection.
 * @param sql - Parameterized SQL statement text.
 * @returns Prepared `StatementSync` ready for execution.
 */
export function prepareCached(db: DatabaseSync, sql: string): StatementSync {
  const cache = databaseStatementCaches.get(db)
  if (cache === undefined) return db.prepare(sql)
  const existing = lruGet(cache, sql)
  if (existing !== undefined) return existing
  const stmt = db.prepare(sql)
  lruSet(cache, sql, stmt, MAX_PREPARED_STATEMENTS_PER_DB)
  return stmt
}

/**
 * Read SQLite's monotonic `PRAGMA data_version` counter for detecting external writers.
 * @param db - Open SQLite connection.
 * @returns Current integer `data_version` or `0` when unavailable.
 */
export function readSqliteDataVersion(db: DatabaseSync): number {
  const row = prepareCached(db, 'PRAGMA data_version').get()
  return typeof row?.data_version === 'number' ? row.data_version : 0
}

/**
 * Look up an active pooled RAGLite database handle by canonicalized path key.
 * @param resolvedPath - Canonicalized database path key.
 * @returns Open handle metadata, or `undefined` if not currently pooled.
 */
export function getOpenRagliteHandle(resolvedPath: string): OpenRagliteDatabase | undefined {
  return openDatabases.get(resolvedPath)
}

/**
 * Check whether a canonicalized database path currently has an open pooled SQLite connection.
 * @param resolvedPath - Canonicalized database path key.
 * @returns `true` when the database is currently open in the worker pool.
 */
export function hasOpenRagliteDb(resolvedPath: string): boolean {
  return openDatabases.has(resolvedPath)
}

/**
 * Count prepared statements retained across open SQLite connections, optionally filtered to one path.
 * @param targetPath - Optional canonicalized database path key.
 * @returns Total cached `StatementSync` count across matching open handles.
 */
export function countOpenPreparedStatements(targetPath?: string): number {
  let preparedStatements = 0
  for (const [path, handle] of openDatabases) {
    if (targetPath === undefined || path === targetPath) preparedStatements += handle.statements.size
  }
  return preparedStatements
}

/**
 * Read the local worker mutation sequence number for a pooled database path.
 * @param resolvedPath - Canonicalized database path key.
 * @returns Current mutation sequence number (`0` when not pooled).
 */
export function getDbMutationSeq(resolvedPath: string): number {
  return openDatabases.get(resolvedPath)?.mutationSeq ?? 0
}

/**
 * Clear in-handle snapshot metadata and optionally reset the decoded chunk cache after a commit.
 * @param resolvedPath - Canonicalized database path key.
 * @param resetChunks - Whether chunk contents changed and require clearing `chunkCache`.
 */
export function resetDbCaches(resolvedPath: string, resetChunks: boolean): void {
  const handle = openDatabases.get(resolvedPath)
  if (handle === undefined) return
  handle.snapshotMeta = undefined
  if (resetChunks) handle.chunkCache = undefined
}

/**
 * Advance and return the worker-local mutation sequence counter for a pooled database path.
 * @param resolvedPath - Canonicalized database path key.
 * @returns Incremented mutation sequence number, or `0` when the database is not pooled.
 */
export function bumpDbMutationSeq(resolvedPath: string): number {
  const handle = openDatabases.get(resolvedPath)
  if (handle === undefined) return 0
  handle.mutationSeq += 1
  return handle.mutationSeq
}

function closeDbQuietly(db: DatabaseSync): void {
  try {
    db.close()
  } catch (error: unknown) {
    if (error instanceof Error && /not open|closed/iu.test(error.message)) return
    reportKnowledgeUnexpectedFallback('raglite-sqlite-close', error, undefined, true)
  }
}

/**
 * Roll back an open SQLite transaction if one is active, logging unexpected failures.
 * @param db - Open SQLite connection.
 */
export function rollbackQuietly(db: DatabaseSync): void {
  try {
    db.exec('ROLLBACK')
  } catch (error: unknown) {
    if (error instanceof Error && /no transaction/iu.test(error.message)) return
    reportKnowledgeUnexpectedFallback('raglite-sqlite-rollback', error, undefined, true)
  }
}

function disposeOpenRagliteHandle(handle: OpenRagliteDatabase): void {
  handle.snapshotMeta = undefined
  handle.chunkCache = undefined
  handle.statements.clear()
  databaseStatementCaches.delete(handle.db)
  closeDbQuietly(handle.db)
}

function discardRagliteDb(dbPath: string): void {
  notifyDbCloseHooks(dbPath)
  const key = canonicalDbPathKey(dbPath)
  const handle = openDatabases.get(key)
  if (handle === undefined) return
  openDatabases.delete(key)
  disposeOpenRagliteHandle(handle)
}

function migrateRagliteSchemaV1ToV2(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(`
      DROP TRIGGER IF EXISTS raglite_chunks_ai;
      DROP TRIGGER IF EXISTS raglite_chunks_ad;
      DROP TRIGGER IF EXISTS raglite_chunks_au;
      DROP TABLE IF EXISTS raglite_chunks_fts;
    `)
    const existingColumns = new Set(
      db.prepare('PRAGMA table_info(raglite_chunks)').all().flatMap(col => (typeof col.name === 'string' ? [col.name] : [])),
    )
    if (!existingColumns.has('path_tokens')) db.exec("ALTER TABLE raglite_chunks ADD COLUMN path_tokens TEXT NOT NULL DEFAULT '';")
    if (!existingColumns.has('section_tokens')) db.exec("ALTER TABLE raglite_chunks ADD COLUMN section_tokens TEXT NOT NULL DEFAULT '';")
    if (!existingColumns.has('table_header')) db.exec('ALTER TABLE raglite_chunks ADD COLUMN table_header TEXT;')
    db.exec(CREATE_FTS_V2_SQL)
    db.exec(`PRAGMA application_id = ${RAGLITE_APP_ID}; PRAGMA user_version = 2;`)
    db.exec('COMMIT')
  } catch (error) {
    rollbackQuietly(db)
    throw error
  }
}

function migrateRagliteSchemaV2ToV3(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    const storedRows = db.prepare(`SELECT c.rowid, d.path, c.section, c.table_header, c.body ${CHUNK_DOC_JOIN}`).all()
    const backfillStmt = db.prepare('UPDATE raglite_chunks SET path_tokens = ?, section_tokens = ?, search_tokens = ? WHERE rowid = ?')
    const pathTokenCache = new Map<string, string>()
    for (const row of storedRows) {
      if (typeof row.rowid !== 'number' || typeof row.path !== 'string' || typeof row.body !== 'string') continue
      let pathTokens = pathTokenCache.get(row.path)
      if (pathTokens === undefined) {
        pathTokens = encodePathTokens(row.path)
        pathTokenCache.set(row.path, pathTokens)
      }
      const section = typeof row.section === 'string' ? row.section : null
      const tableHeader = typeof row.table_header === 'string' ? row.table_header : null
      backfillStmt.run(pathTokens, encodeSectionTokens(section, tableHeader), encodeRagliteIndexTokens(row.body), row.rowid)
    }
    db.exec("INSERT INTO raglite_chunks_fts(raglite_chunks_fts) VALUES('rebuild');")
    db.exec(`PRAGMA application_id = ${RAGLITE_APP_ID}; PRAGMA user_version = ${RAGLITE_SCHEMA_VERSION};`)
    db.exec('COMMIT')
  } catch (error) {
    rollbackQuietly(db)
    throw error
  }
}

function isTempOrMemorySqlitePath(dbPath: string, platform: NodeJS.Platform): boolean {
  const trimmed = dbPath.trim()
  if (trimmed.length === 0 || trimmed === ':memory:' || /^file::memory:/iu.test(trimmed)) return true
  const resolved = resolve(trimmed)
  const tempRoot = resolve(tmpdir())
  const normPath = platform === 'win32' ? resolved.toLowerCase() : resolved
  const normTemp = platform === 'win32' ? tempRoot.toLowerCase() : tempRoot
  return normPath === normTemp || normPath.startsWith(`${normTemp}${sep}`)
}

/**
 * Compute the safe SQLite `PRAGMA mmap_size` byte budget for a RAGLite database path.
 * Forces `0` on Windows (`win32`) and temporary or in-memory databases; returns a bounded 64 MiB limit
 * only on non-Windows persistent databases.
 * @param dbPath - Resolved SQLite database file path.
 * @param platform - Target OS platform (defaults to `process.platform`).
 * @returns Non-negative byte size passed to `PRAGMA mmap_size`.
 */
export function resolveRagliteSqliteMmapSize(
  dbPath: string,
  platform: NodeJS.Platform = process.platform,
): number {
  if (platform === 'win32' || isTempOrMemorySqlitePath(dbPath, platform)) return 0
  return RAGLITE_SQLITE_POSIX_MMAP_BYTES
}

function ensureRagliteSchema(db: DatabaseSync, dbPath: string): void {
  db.exec('PRAGMA busy_timeout = 5000;')
  const rawAppId = db.prepare('PRAGMA application_id').get()?.application_id
  const rawVersion = db.prepare('PRAGMA user_version').get()?.user_version
  const appId = typeof rawAppId === 'number' ? rawAppId : Number(rawAppId ?? 0)
  const version = typeof rawVersion === 'number' ? rawVersion : Number(rawVersion ?? 0)

  if (!Number.isSafeInteger(appId) || !Number.isSafeInteger(version) || version < 0) {
    throw new RagliteSchemaError('knowledge: SQLite 数据库头部版本信息非法，拒绝打开或修改。')
  }
  if (appId !== 0 && appId !== RAGLITE_APP_ID) {
    throw new RagliteSchemaError(`knowledge: 拒绝打开非 RAGLite 异源 SQLite 数据库（application_id=0x${(appId >>> 0).toString(16)}）。`)
  }
  if (appId === 0) {
    if (version !== 0) {
      throw new RagliteSchemaError(`knowledge: 拒绝打开带未知 user_version=${String(version)} 的非 RAGLite SQLite 数据库。`)
    }
    if (db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get() !== undefined) {
      throw new RagliteSchemaError('knowledge: 拒绝向非空异源 SQLite 数据库混入 RAGLite 表结构。')
    }
  } else if (version > RAGLITE_SCHEMA_VERSION) {
    throw new RagliteSchemaError(
      `knowledge: RAGLite 数据库版本 v${String(version)} 高于当前运行时支持的 v${String(RAGLITE_SCHEMA_VERSION)}，拒绝打开或降级。`,
    )
  } else if (version === 0 && db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get() !== undefined) {
    throw new RagliteSchemaError('knowledge: RAGLite 数据库缺失有效 schema user_version，拒绝覆盖既有对象。')
  }

  const mmapSize = resolveRagliteSqliteMmapSize(dbPath)
  db.exec(`
    PRAGMA synchronous = NORMAL;
    PRAGMA cache_size = ${RAGLITE_SQLITE_CACHE_SIZE_KB};
    PRAGMA temp_store = MEMORY;
    PRAGMA wal_autocheckpoint = ${RAGLITE_SQLITE_WAL_AUTOCHECKPOINT};
    PRAGMA mmap_size = ${mmapSize};
  `)
  if (appId === RAGLITE_APP_ID && version === RAGLITE_SCHEMA_VERSION) return
  db.exec('PRAGMA journal_mode = WAL;')

  let currentVersion = version
  if (appId === RAGLITE_APP_ID && currentVersion === 1) {
    migrateRagliteSchemaV1ToV2(db)
    currentVersion = 2
  }
  if (appId === RAGLITE_APP_ID && currentVersion === 2) {
    migrateRagliteSchemaV2ToV3(db)
    return
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS raglite_documents (
      doc_id TEXT PRIMARY KEY, path TEXT NOT NULL, sha256 TEXT NOT NULL, format TEXT NOT NULL,
      chunk_hash TEXT NOT NULL, UNIQUE (path, sha256)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS raglite_chunks (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT, chunk_id TEXT NOT NULL UNIQUE, doc_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL, section TEXT, table_header TEXT, body TEXT NOT NULL,
      page INTEGER, start_line INTEGER, end_line INTEGER,
      path_tokens TEXT NOT NULL DEFAULT '', section_tokens TEXT NOT NULL DEFAULT '', search_tokens TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS raglite_chunks_doc_idx ON raglite_chunks(doc_id, chunk_index);
    ${CREATE_FTS_V2_SQL}
    CREATE TABLE IF NOT EXISTS raglite_embeddings (
      chunk_id TEXT NOT NULL, segment_index INTEGER NOT NULL, model_key TEXT NOT NULL,
      dimensions INTEGER NOT NULL, vector BLOB NOT NULL, PRIMARY KEY (chunk_id, segment_index)
    ) WITHOUT ROWID, STRICT;
    CREATE INDEX IF NOT EXISTS raglite_embeddings_model_idx ON raglite_embeddings(model_key, dimensions);
    PRAGMA application_id = ${RAGLITE_APP_ID};
    PRAGMA user_version = ${RAGLITE_SCHEMA_VERSION};
  `)
}

function openRagliteDb(dbPath: string): DatabaseSync {
  const filePath = resolve(dbPath)
  const key = canonicalDbPathKey(filePath)
  const existing = openDatabases.get(key)
  if (existing !== undefined) {
    const stats = statSync(filePath, { bigint: true, throwIfNoEntry: false })
    const replaced = stats === undefined
      || (stats.ino !== 0n && existing.fileIno !== 0n && (stats.dev !== existing.fileDev || stats.ino !== existing.fileIno))
    if (!replaced) {
      lruGet(openDatabases, key)
      return existing.db
    }
    discardRagliteDb(filePath)
  }
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(filePath, { timeout: 5000 })
  try {
    ensureRagliteSchema(db, filePath)
  } catch (error) {
    closeDbQuietly(db)
    throw error
  }
  for (const [oldestKey] of [...openDatabases.entries()]) {
    if (openDatabases.size < MAX_OPEN_RAGLITE_DBS) break
    discardRagliteDb(oldestKey)
  }
  const statements = new Map<string, StatementSync>()
  const stats = statSync(filePath, { bigint: true, throwIfNoEntry: false })
  openDatabases.set(key, { db, statements, mutationSeq: 0, fileDev: stats?.dev ?? 0n, fileIno: stats?.ino ?? 0n })
  databaseStatementCaches.set(db, statements)
  return db
}

/**
 * Close and clear cached SQLite handles, prepared statements, and vector matrices held by the RAGLite worker thread.
 * @param dbPath - Optional specific database path to close; omitted closes all cached databases.
 */
export function closeRagliteDatabases(dbPath?: string): void {
  if (dbPath !== undefined) {
    discardRagliteDb(dbPath)
    return
  }
  notifyDbCloseHooks(undefined)
  clearDocIdCache()
  for (const [key, handle] of [...openDatabases.entries()]) {
    openDatabases.delete(key)
    disposeOpenRagliteHandle(handle)
  }
}

/**
 * Execute a callback against a pooled RAGLite SQLite connection, discarding the handle on non-abort failures.
 * @param dbPath - Target SQLite database file path.
 * @param run - Synchronous callback receiving the validated SQLite connection.
 * @returns Callback result.
 */
export function withRagliteDb<T>(dbPath: string, run: (db: DatabaseSync) => T): T {
  const db = openRagliteDb(dbPath)
  try {
    return run(db)
  } catch (error) {
    if (!(error instanceof WorkerTaskAbortedError)) discardRagliteDb(dbPath)
    throw error
  }
}

/**
 * Open (or reuse) a RAGLite SQLite connection and read its active performance PRAGMA settings.
 * @param dbPath - Path to the RAGLite SQLite database file.
 * @returns Active `cache_size`, `temp_store`, `wal_autocheckpoint`, and `mmap_size` pragma values.
 */
export function inspectRagliteSqlitePragmas(dbPath: string): RagliteSqlitePragmas {
  return withRagliteDb(dbPath, (db) => {
    const cacheSize = Number(db.prepare('PRAGMA cache_size').get()?.cache_size ?? 0)
    const tempStore = Number(db.prepare('PRAGMA temp_store').get()?.temp_store ?? 0)
    const walAutocheckpoint = Number(db.prepare('PRAGMA wal_autocheckpoint').get()?.wal_autocheckpoint ?? 0)
    const mmapSize = Number(db.prepare('PRAGMA mmap_size').get()?.mmap_size ?? 0)
    return { cacheSize, tempStore, walAutocheckpoint, mmapSize }
  })
}
