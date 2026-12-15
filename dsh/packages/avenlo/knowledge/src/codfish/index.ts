/**
 * Avenlo transaction, resident worker pool, and source identity adapter for
 * CodfishYao/dsh-knowledge-base-local 1.2.6, commit
 * e98ccfc3ff9113f2dc686ff6eeec408331c466ee (MIT).
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/codfish/index
 */

import { existsSync, statSync } from 'node:fs'
import { resolve as resolvePath, sep as nativeSep } from 'node:path'
import { basename, extname } from 'node:path/posix'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import type {
  RagliteCheckRevisionResult,
  RagliteCheckRevisionWorkerRequest,
  RagliteNeighborsWorkerRequest,
  RagliteReadChunksWorkerRequest,
  RagliteReadSliceResult,
  RagliteReadSliceWorkerRequest,
  RagliteRemoveWorkerRequest,
  RagliteReplaceWorkerRequest,
  RagliteSearchWorkerRequest,
  RagliteWorkerSearchResult,
} from '../raglite/sqlite-index.ts'
import type { KnowledgeChunk, KnowledgeIndexDocument, KnowledgeSearchHit } from '../types.ts'
import {
  getCodfishCorpusCacheStats,
  invalidateCodfishCorpusCache,
  rankCodfishChunks,
  throwIfWorkerAborted,
  WorkerTaskAbortedError,
} from './search.ts'
import { normalizeVector, termFrequency, terms } from './tokenize.ts'

export { WorkerTaskAbortedError } from './search.ts'

const APPLICATION_ID = 0x41564346
const SCHEMA_VERSION = 2
const ENGINE = 'CodfishYao/dsh-knowledge-base-local@1.2.6'
const MAX_RESIDENT_WORKERS = 4
const WORKER_IDLE_TIMEOUT_MS = 15_000
const MAX_OPEN_READ_DBS = 16
const MAX_STATEMENTS_PER_DB = 32

interface CodfishFileSignature {
  readonly dev: bigint
  readonly ino: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
}

interface OpenCodfishReadDatabase {
  readonly db: DatabaseSync
  readonly statements: Map<string, StatementSync>
  signature?: CodfishFileSignature | undefined
}

const openCodfishReadDatabases = new Map<string, OpenCodfishReadDatabase>()
let codfishDbOpenCount = 0

function readCodfishFileSignature(indexPath: string): CodfishFileSignature | undefined {
  const stats = statSync(indexPath, { bigint: true, throwIfNoEntry: false })
  if (stats === undefined) return undefined
  return {
    dev: stats.dev,
    ino: stats.ino,
    size: stats.size,
    mtimeNs: stats.mtimeNs,
    ctimeNs: stats.ctimeNs,
  }
}

function sameFileSignature(a: CodfishFileSignature | undefined, b: CodfishFileSignature | undefined): boolean {
  if (a === undefined || b === undefined) return false
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

function prepareCodfishCached(db: DatabaseSync, statements: Map<string, StatementSync>, sql: string): StatementSync {
  const cached = statements.get(sql)
  if (cached !== undefined) {
    statements.delete(sql)
    statements.set(sql, cached)
    return cached
  }
  const stmt = db.prepare(sql)
  if (statements.size >= MAX_STATEMENTS_PER_DB) {
    const oldestSql = statements.keys().next().value
    if (oldestSql !== undefined) statements.delete(oldestSql)
  }
  statements.set(sql, stmt)
  return stmt
}

function disposeCodfishReadHandle(handle: OpenCodfishReadDatabase): void {
  handle.statements.clear()
  try {
    handle.db.close()
  } catch {
    // Handle might already be closed or invalidated.
  }
}

function discardCodfishDb(indexPath: string): void {
  const resolved = resolvePath(indexPath)
  invalidateCodfishCorpusCache(resolved)
  const existing = openCodfishReadDatabases.get(resolved)
  if (existing === undefined) return
  openCodfishReadDatabases.delete(resolved)
  disposeCodfishReadHandle(existing)
}

/**
 * Close and release cached read-only Codfish SQLite handles, prepared statements, and parsed corpus caches.
 * @param indexPath - Optional database path to close; omitted closes all retained handles.
 */
export function closeCodfishDatabases(indexPath?: string): void {
  if (indexPath !== undefined) {
    discardCodfishDb(indexPath)
    return
  }
  invalidateCodfishCorpusCache()
  for (const [key, handle] of [...openCodfishReadDatabases.entries()]) {
    openCodfishReadDatabases.delete(key)
    disposeCodfishReadHandle(handle)
  }
}

/**
 * Snapshot read-only Codfish handle pool, statement cache, and parsed corpus cache telemetry.
 * @param indexPath - Optional database path filter.
 * @returns Handle pool, statement cache, and corpus cache counters.
 */
export function getCodfishCacheStats(indexPath?: string): {
  readonly openHandles: number
  readonly preparedStatements: number
  readonly dbOpens: number
  readonly corpusEntries: number
  readonly corpusChunks: number
  readonly corpusBytes: number
  readonly corpusLoads: number
  readonly corpusHits: number
  readonly corpusInvalidations: number
} {
  const corpusStats = getCodfishCorpusCacheStats(indexPath)
  if (indexPath === undefined) {
    let preparedStatements = 0
    for (const handle of openCodfishReadDatabases.values()) {
      preparedStatements += handle.statements.size
    }
    return {
      openHandles: openCodfishReadDatabases.size,
      preparedStatements,
      dbOpens: codfishDbOpenCount,
      ...corpusStats,
    }
  }
  const resolved = resolvePath(indexPath)
  const handle = openCodfishReadDatabases.get(resolved)
  return {
    openHandles: handle === undefined ? 0 : 1,
    preparedStatements: handle?.statements.size ?? 0,
    dbOpens: codfishDbOpenCount,
    ...corpusStats,
  }
}

function openCodfishReadDb(indexPath: string): OpenCodfishReadDatabase {
  const resolved = resolvePath(indexPath)
  const currentSig = readCodfishFileSignature(resolved)
  const existing = openCodfishReadDatabases.get(resolved)
  if (existing !== undefined) {
    if (sameFileSignature(existing.signature, currentSig)) {
      openCodfishReadDatabases.delete(resolved)
      openCodfishReadDatabases.set(resolved, existing)
      return existing
    }
    discardCodfishDb(resolved)
  }

  const db = new DatabaseSync(resolved, { readOnly: true })
  codfishDbOpenCount += 1
  try {
    db.exec('PRAGMA busy_timeout = 5000;')
  } catch (error) {
    try {
      db.close()
    } catch {
      // Ignore secondary cleanup error.
    }
    throw error
  }
  for (const [oldestKey, oldestHandle] of [...openCodfishReadDatabases.entries()]) {
    if (openCodfishReadDatabases.size < MAX_OPEN_READ_DBS) break
    openCodfishReadDatabases.delete(oldestKey)
    invalidateCodfishCorpusCache(oldestKey)
    disposeCodfishReadHandle(oldestHandle)
  }
  const handle: OpenCodfishReadDatabase = {
    db,
    statements: new Map(),
    signature: readCodfishFileSignature(resolved) ?? currentSig,
  }
  openCodfishReadDatabases.set(resolved, handle)
  return handle
}

function withCodfishReadDb<T>(
  indexPath: string,
  cancelBuffer: SharedArrayBuffer | undefined,
  run: (
    db: DatabaseSync,
    prepare: (sql: string) => StatementSync,
    dataVersion: number,
  ) => T,
): T {
  throwIfWorkerAborted(cancelBuffer)
  const resolved = resolvePath(indexPath)
  const handle = openCodfishReadDb(resolved)
  const prepare = (sql: string): StatementSync => prepareCodfishCached(handle.db, handle.statements, sql)
  try {
    handle.db.exec('BEGIN')
    try {
      const dvRow = prepare('PRAGMA data_version').get()
      const dataVersion = typeof dvRow?.data_version === 'number' ? dvRow.data_version : 0
      return run(handle.db, prepare, dataVersion)
    } finally {
      try {
        handle.db.exec('ROLLBACK')
      } catch {
        // Ignore rollback failure if connection is already closing or invalid.
      }
    }
  } catch (error) {
    if (!(error instanceof WorkerTaskAbortedError)) {
      discardCodfishDb(resolved)
    }
    if (error instanceof Error && 'errcode' in error && (error.errcode === 11 || error.errcode === 26)) {
      throw new CodfishIndexIdentityError({ cause: error })
    }
    throw error
  }
}

/** An index whose engine, schema version, or workspace identity could not be accepted. */
export class CodfishIndexIdentityError extends Error {
  constructor(options?: ErrorOptions) {
    super('knowledge: Codfish 工作区索引版本或归属不匹配。', options)
    this.name = 'CodfishIndexIdentityError'
  }
}

function hasCodfishSchema(
  db: DatabaseSync,
  prepare: (sql: string) => StatementSync = sql => db.prepare(sql),
): boolean {
  try {
    const appId = prepare('PRAGMA application_id').get()?.application_id
    const version = prepare('PRAGMA user_version').get()?.user_version
    if (appId === APPLICATION_ID && (version === 1 || version === SCHEMA_VERSION)) return true
    if (appId === 0 && version === 0
      && prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get() === undefined) return false
  } catch (error) {
    if (error instanceof Error && 'errcode' in error && (error.errcode === 11 || error.errcode === 26)) {
      throw new CodfishIndexIdentityError({ cause: error })
    }
    throw error
  }
  throw new CodfishIndexIdentityError()
}

function createCodfishTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE codfish_index_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      engine TEXT NOT NULL,
      workspace_key TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      snapshot_json TEXT NOT NULL,
      embedding_model TEXT
    ) STRICT;
    CREATE TABLE codfish_chunks (
      workspace_key TEXT NOT NULL,
      source_path TEXT NOT NULL,
      chunk_number INTEGER NOT NULL,
      source_sha TEXT NOT NULL,
      title TEXT NOT NULL,
      heading TEXT NOT NULL,
      body TEXT NOT NULL,
      raw_text TEXT,
      term_frequency TEXT NOT NULL CHECK (json_valid(term_frequency)),
      unique_terms INTEGER NOT NULL,
      model_vector BLOB,
      PRIMARY KEY (workspace_key, source_path, chunk_number)
    ) WITHOUT ROWID, STRICT;
    CREATE TABLE codfish_document_frequency (
      workspace_key TEXT NOT NULL,
      term TEXT NOT NULL,
      document_count INTEGER NOT NULL CHECK (document_count >= 0),
      PRIMARY KEY (workspace_key, term)
    ) WITHOUT ROWID, STRICT;
    CREATE TRIGGER codfish_add_terms AFTER INSERT ON codfish_chunks BEGIN
      INSERT INTO codfish_document_frequency (workspace_key, term, document_count)
        SELECT new.workspace_key, key, 1 FROM json_each(new.term_frequency) WHERE true
        ON CONFLICT (workspace_key, term) DO UPDATE SET document_count = document_count + 1;
    END;
    CREATE TRIGGER codfish_remove_terms AFTER DELETE ON codfish_chunks BEGIN
      UPDATE codfish_document_frequency SET document_count = document_count - 1
        WHERE workspace_key = old.workspace_key AND term IN (SELECT key FROM json_each(old.term_frequency));
      DELETE FROM codfish_document_frequency WHERE workspace_key = old.workspace_key AND document_count = 0
        AND term IN (SELECT key FROM json_each(old.term_frequency));
    END;
    PRAGMA application_id = ${APPLICATION_ID};
    PRAGMA user_version = ${SCHEMA_VERSION};
  `)
}

interface WorkspaceState {
  readonly workspaceKey: string
  readonly revision: number
  readonly embeddingModel: string | null
  readonly schemaVersion: number
}

function readWorkspace(
  db: DatabaseSync,
  expectedWorkspaceHash?: string,
  prepare: (sql: string) => StatementSync = sql => db.prepare(sql),
): WorkspaceState | undefined {
  if (!hasCodfishSchema(db, prepare)) return undefined
  const versionRaw = prepare('PRAGMA user_version').get()?.user_version
  const schemaVersion = typeof versionRaw === 'number' ? versionRaw : 1
  const row = prepare('SELECT engine, workspace_key, revision, embedding_model FROM codfish_index_state WHERE id = 1').get()
  if (row?.engine !== ENGINE || typeof row.workspace_key !== 'string' || typeof row.revision !== 'number'
    || (row.embedding_model !== null && typeof row.embedding_model !== 'string')) throw new CodfishIndexIdentityError()
  if (expectedWorkspaceHash !== undefined && row.workspace_key !== expectedWorkspaceHash) throw new CodfishIndexIdentityError()
  return { workspaceKey: row.workspace_key, revision: row.revision, embeddingModel: row.embedding_model, schemaVersion }
}

function compactSnapshotJson(document: KnowledgeIndexDocument): string {
  const compactFiles: Record<string, KnowledgeIndexDocument['files'][string]> = {}
  for (const [filePath, entry] of Object.entries(document.files)) {
    if (entry.status === 'indexed' && entry.chunks.length > 0) {
      compactFiles[filePath] = {
        ...entry,
        chunks: entry.chunks.map(chunk => ({
          ...(chunk.page === undefined ? {} : { page: chunk.page }),
          ...(chunk.section === undefined ? {} : { section: chunk.section }),
          ...(chunk.tableHeader === undefined ? {} : { tableHeader: chunk.tableHeader }),
          ...(chunk.startLine === undefined ? {} : { startLine: chunk.startLine }),
          ...(chunk.endLine === undefined ? {} : { endLine: chunk.endLine }),
          text: '',
        })),
      }
    } else {
      compactFiles[filePath] = entry
    }
  }
  return JSON.stringify({ ...document, files: compactFiles, __compactText: true })
}

function hydrateCompactSnapshotJson(
  workspaceKey: string,
  rawSnapshotJson: string,
  prepare: (sql: string) => StatementSync,
): string {
  if (!rawSnapshotJson.includes('"__compactText":true')) {
    return rawSnapshotJson
  }
  const parsed: unknown = JSON.parse(rawSnapshotJson)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return rawSnapshotJson
  }
  const obj = parsed as Record<string, unknown>
  if (obj['__compactText'] !== true || typeof obj['files'] !== 'object' || obj['files'] === null) {
    return rawSnapshotJson
  }
  const files = obj['files'] as Record<string, { chunks?: { text?: string }[] }>
  const rows = prepare(
    'SELECT source_path, chunk_number, raw_text FROM codfish_chunks WHERE workspace_key = ? AND raw_text IS NOT NULL',
  ).iterate(workspaceKey)
  for (const row of rows) {
    if (typeof row.source_path !== 'string' || typeof row.chunk_number !== 'number' || typeof row.raw_text !== 'string') continue
    const entry = files[row.source_path]
    const chunk = entry?.chunks?.[row.chunk_number]
    if (chunk !== undefined) {
      chunk.text = row.raw_text
    }
  }
  Reflect.deleteProperty(obj, '__compactText')
  return JSON.stringify(obj)
}

/** Identifies the Avenlo snapshot published alongside Codfish term and vector data. */
export interface CommittedKnowledgeSnapshot {
  readonly generation: number
  readonly document: string
}

/** Worker payload for reading the committed workspace snapshot without blocking the Host main thread. */
export interface CodfishReadSnapshotWorkerRequest {
  readonly indexPath: string
  readonly expectedGeneration?: number
  readonly expectedWorkspaceHash?: string
  readonly cancelBuffer?: SharedArrayBuffer
}

/** Compact worker reply avoiding structured-cloning unchanged snapshot JSON documents. */
export type CodfishReadSnapshotWorkerResult =
  | { readonly status: 'missing' }
  | { readonly status: 'unchanged' }
  | { readonly status: 'snapshot'; readonly snapshot: CommittedKnowledgeSnapshot }

/** Worker payload for listing workspace paths with missing model vectors in a committed generation. */
export interface CodfishMissingEmbeddingsWorkerRequest {
  readonly indexPath: string
  readonly workspaceHash: string
  readonly generation: number
  readonly modelKey: string
  readonly cancelBuffer?: SharedArrayBuffer
}

/**
 * Read the workspace snapshot and its revision inside a single read transaction for worker or sync callers.
 * @param request - Target SQLite path, optional cached generation, owner hash, and cooperative cancellation slot.
 * @returns Missing, unchanged, or newly loaded snapshot payload.
 */
export function readCommittedSnapshotWorker(
  request: CodfishReadSnapshotWorkerRequest,
): CodfishReadSnapshotWorkerResult {
  const { indexPath, expectedGeneration, expectedWorkspaceHash, cancelBuffer } = request
  return withCodfishReadDb(indexPath, cancelBuffer, (db, prepare) => {
    const state = readWorkspace(db, expectedWorkspaceHash, prepare)
    if (state === undefined) return { status: 'missing' }
    if (expectedGeneration !== undefined && expectedGeneration === state.revision) {
      return { status: 'unchanged' }
    }
    throwIfWorkerAborted(cancelBuffer)
    const rawDoc = prepare('SELECT snapshot_json FROM codfish_index_state WHERE id = 1').get()?.snapshot_json
    if (typeof rawDoc !== 'string') throw new Error('knowledge: Codfish 工作区索引快照缺失。')
    const document = hydrateCompactSnapshotJson(state.workspaceKey, rawDoc, prepare)
    return { status: 'snapshot', snapshot: { generation: state.revision, document } }
  })
}

/**
 * Read the workspace snapshot and its revision in a single read transaction.
 * @param indexPath - Existing Codfish workspace SQLite file.
 * @param cached - Previously read snapshot for this index, reused when its revision is current.
 * @param expectedWorkspaceHash - Required workspace owner when provided, checked before reusing a revision or reading source text.
 * @returns The snapshot of the published generation, or undefined before the first publish.
 */
export function readCommittedSnapshot(
  indexPath: string,
  cached?: CommittedKnowledgeSnapshot,
  expectedWorkspaceHash?: string,
): CommittedKnowledgeSnapshot | undefined {
  const result = readCommittedSnapshotWorker({
    indexPath,
    ...(cached === undefined ? {} : { expectedGeneration: cached.generation }),
    ...(expectedWorkspaceHash === undefined ? {} : { expectedWorkspaceHash }),
  })
  switch (result.status) {
    case 'missing':
      return undefined
    case 'unchanged':
      return cached
    case 'snapshot':
      return result.snapshot
  }
}

/**
 * Read the workspace snapshot on the resident SQLite worker without cloning unchanged `snapshot_json` payloads.
 * @param indexPath - Existing Codfish workspace SQLite file.
 * @param cached - Previously read snapshot for this index, reused when its revision is current.
 * @param expectedWorkspaceHash - Required workspace owner when provided.
 * @param signal - Optional cancellation signal.
 * @returns The snapshot of the published generation, or undefined before the first publish.
 */
export async function readCommittedSnapshotAsync(
  indexPath: string,
  cached?: CommittedKnowledgeSnapshot,
  expectedWorkspaceHash?: string,
  signal?: AbortSignal,
): Promise<CommittedKnowledgeSnapshot | undefined> {
  const result = await runSqliteWorkerTask(
    indexPath,
    {
      kind: 'codfish-read-snapshot',
      request: {
        indexPath,
        ...(cached === undefined ? {} : { expectedGeneration: cached.generation }),
        ...(expectedWorkspaceHash === undefined ? {} : { expectedWorkspaceHash }),
      },
    },
    signal === undefined ? undefined : { signal },
  )
  switch (result.status) {
    case 'missing':
      return undefined
    case 'unchanged':
      return cached
    case 'snapshot':
      return result.snapshot
  }
}

/**
 * List sources that still need model vectors in the checked workspace generation.
 * @param indexPath - Existing Codfish workspace SQLite file.
 * @param workspaceHash - Required workspace owner.
 * @param generation - Required committed revision.
 * @param modelKey - Model whose vectors are being retried.
 * @param cancelBuffer - Optional shared 4-byte cancellation slot checked during SQLite iteration.
 * @returns Source paths with at least one missing vector.
 */
export function pathsMissingEmbeddings(
  indexPath: string,
  workspaceHash: string,
  generation: number,
  modelKey: string,
  cancelBuffer?: SharedArrayBuffer,
): readonly string[] {
  return withCodfishReadDb(indexPath, cancelBuffer, (db, prepare) => {
    const state = readWorkspace(db, workspaceHash, prepare)
    if (state?.revision !== generation || state.embeddingModel !== modelKey) return []
    throwIfWorkerAborted(cancelBuffer)
    const rows = prepare(`
      SELECT DISTINCT source_path FROM codfish_chunks
      WHERE workspace_key = ? AND model_vector IS NULL ORDER BY source_path
    `).iterate(workspaceHash)
    const missing: string[] = []
    let scanned = 0
    for (const row of rows) {
      if (scanned > 0 && scanned % 64 === 0) throwIfWorkerAborted(cancelBuffer)
      scanned += 1
      if (typeof row.source_path !== 'string') throw new CodfishIndexIdentityError()
      missing.push(row.source_path)
    }
    return missing
  })
}

/**
 * List sources that still need model vectors in the checked workspace generation on the resident SQLite worker.
 * @param indexPath - Existing Codfish workspace SQLite file.
 * @param workspaceHash - Required workspace owner.
 * @param generation - Required committed revision.
 * @param modelKey - Model whose vectors are being retried.
 * @param signal - Optional cancellation signal.
 * @returns Source paths with at least one missing vector.
 */
export async function pathsMissingEmbeddingsAsync(
  indexPath: string,
  workspaceHash: string,
  generation: number,
  modelKey: string,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  return await runSqliteWorkerTask(
    indexPath,
    {
      kind: 'codfish-missing-embeddings',
      request: { indexPath, workspaceHash, generation, modelKey },
    },
    signal === undefined ? undefined : { signal },
  )
}

function encodeModelVector(vector: readonly number[] | undefined): Uint8Array | null {
  if (vector === undefined || vector.length === 0 || vector.length > 4096) return null
  const values = Float32Array.from(vector)
  if (!normalizeVector(values)) return null
  const encoded = Buffer.allocUnsafe(Float32Array.BYTES_PER_ELEMENT * values.length)
  for (const [index, value] of values.entries()) encoded.writeFloatLE(value, index * Float32Array.BYTES_PER_ELEMENT)
  return encoded
}

// Codfish embedding.js::buildDocumentIndex. Retain its term frequencies over
// chunk.vectorText. Derive the hash from these terms and the committed DF at query time.
function buildChunkIndex(chunk: KnowledgeChunk, vector: readonly number[] | undefined) {
  const heading = [chunk.section, chunk.tableHeader]
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .join('\n')
    .normalize('NFKC')
    .toLowerCase()
  const body = chunk.text.normalize('NFKC').toLowerCase()
  const tf = termFrequency(terms(heading ? `${heading}\n${body}` : body))
  return {
    heading,
    body,
    frequencies: JSON.stringify(Object.fromEntries(tf)),
    uniqueTerms: tf.size,
    modelVector: encodeModelVector(vector),
  }
}

/** Identifies the private knowledge SQLite worker bootstrap and requests. */
export const PUBLICATION_WORKER_PURPOSE = 'avenlo-codfish-index-publication'

/** One snapshot publication sent from the Host to its dedicated worker. */
export interface PublicationRequest {
  readonly purpose: typeof PUBLICATION_WORKER_PURPOSE
  readonly indexPath: string
  readonly document: KnowledgeIndexDocument
  readonly changedPaths: readonly string[]
  readonly embeddings: ReadonlyMap<string, readonly (readonly number[])[]>
  readonly authorizedVectorReusePaths?: readonly string[]
  readonly expectedGeneration: number | null | undefined
}

/** Worker payload for ranking Codfish chunks without blocking the Host main thread. */
export interface CodfishSearchWorkerRequest {
  readonly indexPath: string
  readonly query: string
  readonly generation: number
  readonly limit: number
  readonly pathPrefix?: string
  readonly queryVector?: readonly number[]
  readonly expectedWorkspaceHash?: string
  readonly cancelBuffer?: SharedArrayBuffer
}

/** Discriminated task payloads accepted by the resident SQLite worker. */
export type SqliteWorkerTaskPayload =
  | { readonly kind: 'codfish-publish'; readonly request: PublicationRequest }
  | { readonly kind: 'codfish-search'; readonly request: CodfishSearchWorkerRequest }
  | { readonly kind: 'codfish-read-snapshot'; readonly request: CodfishReadSnapshotWorkerRequest }
  | { readonly kind: 'codfish-missing-embeddings'; readonly request: CodfishMissingEmbeddingsWorkerRequest }
  | { readonly kind: 'raglite-replace'; readonly request: RagliteReplaceWorkerRequest }
  | { readonly kind: 'raglite-search'; readonly request: RagliteSearchWorkerRequest }
  | { readonly kind: 'raglite-neighbors'; readonly request: RagliteNeighborsWorkerRequest }
  | { readonly kind: 'raglite-remove'; readonly request: RagliteRemoveWorkerRequest }
  | { readonly kind: 'raglite-check-revision'; readonly request: RagliteCheckRevisionWorkerRequest }
  | { readonly kind: 'raglite-read-chunks'; readonly request: RagliteReadChunksWorkerRequest }
  | { readonly kind: 'raglite-read-slice'; readonly request: RagliteReadSliceWorkerRequest }

/** Envelope sent from Host to resident worker thread. */
type SqliteWorkerRequestMessage =
  | ({ readonly id: number } & SqliteWorkerTaskPayload)
  | { readonly type: 'decision'; readonly id: number; readonly allow: boolean }
  | { readonly type: 'close' }

/** Envelope sent from resident worker thread back to Host. */
export type SqliteWorkerReplyMessage =
  | { readonly type: 'validate'; readonly id: number }
  | { readonly type: 'result'; readonly id: number; readonly ok: true; readonly value: unknown }
  | {
    readonly type: 'result'
    readonly id: number
    readonly ok: false
    readonly error: Error
    readonly identity: boolean
    readonly aborted?: boolean
    readonly errcode?: number
    readonly causeErrcode?: number
    readonly code?: string
  }

/** Result payload returned for each resident SQLite worker task discriminant. */
export interface SqliteWorkerTaskResultMap {
  'codfish-publish': { readonly status: 'committed' | 'denied' }
  'codfish-search': CodfishSearchResult
  'codfish-read-snapshot': CodfishReadSnapshotWorkerResult
  'codfish-missing-embeddings': readonly string[]
  'raglite-replace': { readonly committedVectors: boolean }
  'raglite-search': RagliteWorkerSearchResult
  'raglite-neighbors': readonly KnowledgeSearchHit[]
  'raglite-remove': null
  'raglite-check-revision': RagliteCheckRevisionResult
  'raglite-read-chunks': readonly KnowledgeChunk[] | null
  'raglite-read-slice': RagliteReadSliceResult
}

function publicationEntry(): URL {
  if (!import.meta.url.endsWith('.ts')) {
    const bundledUrl = new URL('./lib/index-worker.js', import.meta.resolve('@deepseek-ai/dsh-avenlo-knowledge/package.json'))
    const bundledPath = fileURLToPath(bundledUrl)
    const marker = `${nativeSep}app.asar${nativeSep}`
    const markerIndex = bundledPath.indexOf(marker)
    if (markerIndex !== -1) {
      const prefix = bundledPath.slice(0, markerIndex)
      const suffix = bundledPath.slice(markerIndex + marker.length - 1)
      const unpackedPath = `${prefix}${nativeSep}app.asar.unpacked${suffix}`
      if (existsSync(unpackedPath)) return pathToFileURL(unpackedPath)
    }
    return bundledUrl
  }
  const bootstrap = [
    `import { register } from ${JSON.stringify(import.meta.resolve('tsx/esm/api'))}`,
    'register()',
    `await import(${JSON.stringify(new URL('./index-worker.ts', import.meta.url).href)})`,
  ].join('\n')
  return new URL(`data:text/javascript,${encodeURIComponent(bootstrap)}`)
}

function isWorkerReply(value: unknown): value is SqliteWorkerReplyMessage {
  if (typeof value !== 'object' || value === null || !('type' in value) || !('id' in value) || typeof value.id !== 'number') {
    return false
  }
  if (value.type === 'validate') return true
  if (value.type !== 'result' || !('ok' in value) || typeof value.ok !== 'boolean') return false
  if (value.ok) return 'value' in value
  if (!('error' in value) || !(value.error instanceof Error) || !('identity' in value) || typeof value.identity !== 'boolean') {
    return false
  }
  if ('aborted' in value && value.aborted !== undefined && typeof value.aborted !== 'boolean') return false
  if ('errcode' in value && value.errcode !== undefined && typeof value.errcode !== 'number') return false
  if ('causeErrcode' in value && value.causeErrcode !== undefined && typeof value.causeErrcode !== 'number') return false
  if ('code' in value && value.code !== undefined && typeof value.code !== 'string') return false
  return true
}

function reconstructWorkerError(
  raw: Extract<SqliteWorkerReplyMessage, { readonly type: 'result'; readonly ok: false }>,
): Error {
  if (raw.aborted === true) {
    return new WorkerTaskAbortedError(raw.error.message)
  }
  if (raw.identity) {
    const cause = raw.causeErrcode === undefined
      ? raw.error
      : Object.assign(raw.error, { errcode: raw.causeErrcode })
    return new CodfishIndexIdentityError({ cause })
  }
  if (raw.errcode !== undefined) Object.assign(raw.error, { errcode: raw.errcode })
  if (raw.code !== undefined) Object.assign(raw.error, { code: raw.code })
  return raw.error
}

function isCancellableReadKind(
  kind: SqliteWorkerTaskPayload['kind'],
): kind is 'raglite-search' | 'raglite-neighbors' | 'codfish-search' | 'codfish-read-snapshot' | 'codfish-missing-embeddings' {
  return kind === 'raglite-search'
    || kind === 'raglite-neighbors'
    || kind === 'codfish-search'
    || kind === 'codfish-read-snapshot'
    || kind === 'codfish-missing-embeddings'
}

function withCancelBuffer(
  payload: SqliteWorkerTaskPayload,
  cancelBuffer: SharedArrayBuffer | undefined,
): SqliteWorkerTaskPayload {
  if (cancelBuffer === undefined) return payload
  switch (payload.kind) {
    case 'raglite-search':
      return { kind: payload.kind, request: { ...payload.request, cancelBuffer } }
    case 'raglite-neighbors':
      return { kind: payload.kind, request: { ...payload.request, cancelBuffer } }
    case 'codfish-search':
      return { kind: payload.kind, request: { ...payload.request, cancelBuffer } }
    case 'codfish-read-snapshot':
      return { kind: payload.kind, request: { ...payload.request, cancelBuffer } }
    case 'codfish-missing-embeddings':
      return { kind: payload.kind, request: { ...payload.request, cancelBuffer } }
    case 'codfish-publish':
    case 'raglite-replace':
    case 'raglite-remove':
    case 'raglite-check-revision':
    case 'raglite-read-chunks':
    case 'raglite-read-slice':
      return payload
  }
}

interface InflightTask {
  readonly id: number
  readonly onValidate?: () => Promise<void>
  deniedReason?: Error
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: Error) => void
}

class ResidentSqliteWorker {
  private thread: Worker | null = null
  private queue: Promise<void> = Promise.resolve()
  private activeCount = 0
  private nextId = 1
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private inflight: InflightTask | null = null
  private disposed = false
  private terminating: Promise<void> | null = null

  constructor(
    private readonly key: string,
    private readonly onDisposed: (key: string, instance: ResidentSqliteWorker) => void,
  ) {}

  get isDisposed(): boolean {
    return this.disposed
  }

  get isIdle(): boolean {
    return this.activeCount === 0
  }

  get hasThread(): boolean {
    return this.thread !== null
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private scheduleIdleRecycle(): void {
    this.clearIdleTimer()
    this.thread?.unref()
    this.idleTimer = setTimeout(() => {
      void this.dispose()
    }, WORKER_IDLE_TIMEOUT_MS)
    this.idleTimer.unref()
  }

  private ensureThread(): Worker {
    if (this.thread !== null) return this.thread
    const workerEnv: Record<string, string> = {}
    for (const key of ['TEMP', 'TMP', 'TMPDIR', 'LOCALAPPDATA', 'SystemRoot', 'SYSTEMROOT', 'WINDIR'] as const) {
      const value = process.env[key]
      if (typeof value === 'string' && value.length > 0) workerEnv[key] = value
    }
    const worker = new Worker(publicationEntry(), {
      workerData: { purpose: PUBLICATION_WORKER_PURPOSE },
      execArgv: [],
      env: workerEnv,
    })
    worker.on('message', (raw: unknown) => {
      if (!isWorkerReply(raw)) return
      const current = this.inflight
      if (current === null || current.id !== raw.id) return
      if (raw.type === 'validate') {
        const check = current.onValidate
        if (check === undefined) {
          worker.postMessage({ type: 'decision', id: raw.id, allow: true } satisfies SqliteWorkerRequestMessage)
          return
        }
        void Promise.resolve().then(check).then(
          () => {
            if (this.thread === worker) {
              worker.postMessage({ type: 'decision', id: raw.id, allow: true } satisfies SqliteWorkerRequestMessage)
            }
          },
          (reason: unknown) => {
            current.deniedReason = reason instanceof Error
              ? reason
              : new Error('knowledge: Codfish 索引写入未获授权。', { cause: reason })
            if (this.thread === worker) {
              worker.postMessage({ type: 'decision', id: raw.id, allow: false } satisfies SqliteWorkerRequestMessage)
            }
          },
        )
        return
      }
      this.inflight = null
      if (!raw.ok) {
        current.reject(reconstructWorkerError(raw))
        return
      }
      if (typeof raw.value === 'object' && raw.value !== null && 'status' in raw.value && raw.value.status === 'denied') {
        current.reject(current.deniedReason ?? new Error('knowledge: Codfish 索引写入未获授权。'))
        return
      }
      current.resolve(raw.value)
    })
    worker.once('error', (error) => {
      if (this.thread === worker) this.thread = null
      const current = this.inflight
      if (current !== null) {
        this.inflight = null
        current.reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
    worker.once('exit', (code) => {
      if (this.thread === worker) this.thread = null
      const current = this.inflight
      if (current !== null) {
        this.inflight = null
        current.reject(new Error(`knowledge: Codfish 索引写入进程退出（${code}）。`))
      }
    })
    this.thread = worker
    return worker
  }

  enqueue<K extends SqliteWorkerTaskPayload['kind']>(
    payload: Extract<SqliteWorkerTaskPayload, { readonly kind: K }>,
    options?: { readonly onValidate?: () => Promise<void>; readonly signal?: AbortSignal },
  ): Promise<SqliteWorkerTaskResultMap[K]> {
    options?.signal?.throwIfAborted()
    if (this.disposed) {
      return Promise.reject(new Error('knowledge: SQLite 工作线程已释放。'))
    }
    this.clearIdleTimer()
    this.activeCount += 1
    return new Promise<SqliteWorkerTaskResultMap[K]>((resolveCaller, rejectCaller) => {
      let callerSettled = false
      let onAbort: (() => void) | undefined
      const cleanupAbort = () => {
        if (onAbort !== undefined && options?.signal !== undefined) {
          options.signal.removeEventListener('abort', onAbort)
          onAbort = undefined
        }
      }
      const settleResolve = (value: SqliteWorkerTaskResultMap[K]) => {
        cleanupAbort()
        if (callerSettled) return
        callerSettled = true
        resolveCaller(value)
      }
      const settleReject = (error: unknown) => {
        cleanupAbort()
        if (callerSettled) return
        callerSettled = true
        rejectCaller(error instanceof Error ? error : new Error(String(error)))
      }
      let cancelBuffer: SharedArrayBuffer | undefined
      if (options?.signal !== undefined && payload.kind !== 'codfish-publish') {
        const { signal } = options
        let cancelView: Int32Array | undefined
        if (isCancellableReadKind(payload.kind)) {
          cancelBuffer = new SharedArrayBuffer(4)
          cancelView = new Int32Array(cancelBuffer)
          if (signal.aborted) Atomics.store(cancelView, 0, 1)
        }
        onAbort = () => {
          if (cancelView !== undefined) Atomics.store(cancelView, 0, 1)
          const reason: unknown = signal.reason
          settleReject(reason instanceof Error ? reason : new DOMException('Operation cancelled.', 'AbortError'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      const dispatchedPayload = withCancelBuffer(payload, cancelBuffer)
      const workerTask = this.queue.then(async () => {
        if (this.disposed) {
          throw new Error('knowledge: SQLite 工作线程已释放。')
        }
        options?.signal?.throwIfAborted()
        const id = this.nextId
        this.nextId += 1
        const worker = this.ensureThread()
        worker.ref()
        return await new Promise<SqliteWorkerTaskResultMap[K]>((resolve, reject) => {
          const entry: InflightTask = {
            id,
            ...(options?.onValidate === undefined ? {} : { onValidate: options.onValidate }),
            resolve: (value) => { resolve(value as SqliteWorkerTaskResultMap[K]) },
            reject,
          }
          this.inflight = entry
          try {
            worker.postMessage({ id, ...dispatchedPayload } satisfies SqliteWorkerRequestMessage)
          } catch (postError) {
            if (this.inflight === entry) this.inflight = null
            reject(postError instanceof Error ? postError : new Error(String(postError)))
          }
        })
      }).then(
        settleResolve,
        settleReject,
      ).finally(() => {
        this.activeCount -= 1
        if (this.activeCount === 0) {
          if (this.disposed) {
            void this.terminateThread()
          } else {
            evictOverflowIdleWorkers()
            this.scheduleIdleRecycle()
          }
        }
      })
      this.queue = workerTask.then(() => undefined, () => undefined)
    })
  }

  private terminateThread(): Promise<void> {
    this.clearIdleTimer()
    if (this.terminating !== null) return this.terminating
    const worker = this.thread
    this.thread = null
    if (worker === null) return Promise.resolve()
    this.terminating = new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        worker.off('exit', done)
        resolve()
      }
      const timer = setTimeout(() => {
        void worker.terminate().catch(() => 0).finally(done)
      }, 1_000)
      timer.unref()
      worker.once('exit', done)
      try {
        worker.postMessage({ type: 'close' } satisfies SqliteWorkerRequestMessage)
      } catch {
        void worker.terminate().catch(() => 0).finally(done)
      }
    }).finally(() => {
      this.terminating = null
    })
    return this.terminating
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      await this.queue
      await this.terminateThread()
      return
    }
    this.disposed = true
    this.clearIdleTimer()
    this.onDisposed(this.key, this)
    await this.queue
    await this.terminateThread()
  }
}

const residentWorkers = new Map<string, ResidentSqliteWorker>()
const disposingWorkers = new Map<string, Promise<void>>()

function trackDispose(key: string, worker: ResidentSqliteWorker): Promise<void> {
  const existing = disposingWorkers.get(key)
  const run = (existing ?? Promise.resolve()).then(() => worker.dispose()).finally(() => {
    if (disposingWorkers.get(key) === run) {
      disposingWorkers.delete(key)
    }
  })
  disposingWorkers.set(key, run)
  return run
}

function evictOverflowIdleWorkers(): void {
  if (residentWorkers.size <= MAX_RESIDENT_WORKERS) return
  for (const [key, worker] of residentWorkers.entries()) {
    if (residentWorkers.size <= MAX_RESIDENT_WORKERS) break
    if (!worker.isIdle) continue
    residentWorkers.delete(key)
    void trackDispose(key, worker)
  }
}

/**
 * Execute one serialized SQLite worker task on the resident worker assigned to `dbPath`.
 * @param dbPath - Target workspace SQLite database path.
 * @param payload - Discriminated task request sent to the resident worker.
 * @param options - Optional pre-commit validation callback and cooperative cancellation signal.
 * @returns Task result produced by the worker thread.
 */
export function runSqliteWorkerTask<K extends SqliteWorkerTaskPayload['kind']>(
  dbPath: string,
  payload: Extract<SqliteWorkerTaskPayload, { readonly kind: K }>,
  options?: { readonly onValidate?: () => Promise<void>; readonly signal?: AbortSignal },
): Promise<SqliteWorkerTaskResultMap[K]> {
  options?.signal?.throwIfAborted()
  const key = resolvePath(dbPath)
  const dispatch = (): Promise<SqliteWorkerTaskResultMap[K]> => {
    options?.signal?.throwIfAborted()
    let worker = residentWorkers.get(key)
    if (worker === undefined || worker.isDisposed) {
      worker = new ResidentSqliteWorker(key, (closedKey, instance) => {
        if (residentWorkers.get(closedKey) === instance) residentWorkers.delete(closedKey)
      })
      residentWorkers.set(key, worker)
      evictOverflowIdleWorkers()
    } else {
      residentWorkers.delete(key)
      residentWorkers.set(key, worker)
    }
    return worker.enqueue(payload, options)
  }
  if (!disposingWorkers.has(key)) return dispatch()
  return (async () => {
    while (true) {
      const pendingDispose = disposingWorkers.get(key)
      if (pendingDispose === undefined) break
      if (options?.signal === undefined) {
        await pendingDispose
      } else {
        const { signal } = options
        await new Promise<void>((resolve, reject) => {
          const onAbort = (): void => {
            const reason: unknown = signal.reason
            reject(reason instanceof Error ? reason : new DOMException('Operation cancelled.', 'AbortError'))
          }
          if (signal.aborted) {
            onAbort()
            return
          }
          signal.addEventListener('abort', onAbort, { once: true })
          void pendingDispose.finally(() => {
            signal.removeEventListener('abort', onAbort)
            resolve()
          })
        })
      }
      options?.signal?.throwIfAborted()
    }
    return dispatch()
  })()
}

/**
 * Dispose and terminate the resident SQLite worker associated with `dbPath`, if present.
 * @param dbPath - Target workspace SQLite database path.
 */
export async function disposeKnowledgeWorker(dbPath: string): Promise<void> {
  const key = resolvePath(dbPath)
  const worker = residentWorkers.get(key)
  if (worker !== undefined) {
    residentWorkers.delete(key)
    await trackDispose(key, worker)
    return
  }
  const inFlight = disposingWorkers.get(key)
  if (inFlight !== undefined) {
    await inFlight
  }
}

/**
 * Dispose and terminate every resident SQLite worker in the current Host process.
 */
export async function disposeAllKnowledgeWorkers(): Promise<void> {
  const active = [...residentWorkers.entries()]
  residentWorkers.clear()
  const pending = [
    ...disposingWorkers.values(),
    ...active.map(([key, worker]) => trackDispose(key, worker)),
  ]
  await Promise.allSettled(pending)
}

/**
 * Count live resident worker threads currently retained in the pool.
 * @returns Number of active worker threads.
 */
export function activeKnowledgeWorkerCount(): number {
  let count = 0
  for (const worker of residentWorkers.values()) {
    if (!worker.isDisposed && worker.hasThread) count += 1
  }
  return count
}

/**
 * Publish Codfish chunk frequencies, corpus statistics, vectors, and the Avenlo snapshot as one generation.
 * @param indexPath - Dedicated workspace Codfish file.
 * @param document - Complete workspace metadata; changed chunk rows refer to this snapshot's source SHA.
 * @param changedPaths - Source paths to replace or delete. The first publication indexes all sources.
 * @param embeddings - Prepared vectors from the generation's expressly configured local model, when present.
 * @param beforeCommit - Authorization and liveness check. Rejection rolls back the whole generation.
 * @param expectedGeneration - Prior revision, null for first publication, or undefined to omit the revision check.
 * @param authorizedVectorReusePaths - Optional normalized paths authorized to reuse previously committed embeddings.
 */
export async function publishKnowledgeSnapshot(
  indexPath: string,
  document: KnowledgeIndexDocument,
  changedPaths: readonly string[],
  embeddings: ReadonlyMap<string, readonly (readonly number[])[]>,
  beforeCommit: () => Promise<void>,
  expectedGeneration?: number | null,
  authorizedVectorReusePaths?: readonly string[],
): Promise<void> {
  const request: PublicationRequest = {
    purpose: PUBLICATION_WORKER_PURPOSE,
    indexPath,
    document,
    changedPaths,
    embeddings,
    ...(authorizedVectorReusePaths === undefined || authorizedVectorReusePaths.length === 0
      ? {}
      : { authorizedVectorReusePaths }),
    expectedGeneration,
  }
  await runSqliteWorkerTask(indexPath, { kind: 'codfish-publish', request }, { onValidate: beforeCommit })
}

/**
 * Apply one Codfish generation in the worker's SQLite transaction.
 * @param request - Validated Host request and workspace revision inputs.
 * @param allowCommit - Host's current authority decision after all uncommitted writes.
 * @returns Whether the transaction committed before its database closed.
 */
export async function writeWorkspaceSnapshot(
  request: PublicationRequest,
  allowCommit: () => Promise<boolean>,
): Promise<boolean> {
  const { indexPath, document, changedPaths, embeddings, expectedGeneration } = request
  discardCodfishDb(indexPath)
  const db = new DatabaseSync(indexPath)
  try {
    if (!hasCodfishSchema(db)) db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE')
    const state = readWorkspace(db)
    const workspaceKey = document.workspaceHash
    const embeddingModel = document.embeddingModel ?? null
    if (state !== undefined && state.workspaceKey !== workspaceKey) throw new Error('knowledge: Codfish 工作区索引归属不匹配。')
    if (expectedGeneration !== undefined && expectedGeneration !== (state?.revision ?? null)) {
      throw new Error('knowledge: Codfish 工作区索引已由其他操作更新，请重试。')
    }
    if (state === undefined) {
      createCodfishTables(db)
    } else if (state.schemaVersion === 1) {
      db.exec('ALTER TABLE codfish_chunks ADD COLUMN raw_text TEXT;')
      const backfillStmt = db.prepare(
        'UPDATE codfish_chunks SET raw_text = ? WHERE workspace_key = ? AND source_path = ? AND chunk_number = ? AND raw_text IS NULL',
      )
      for (const [filePath, entry] of Object.entries(document.files)) {
        if (entry.status !== 'indexed') continue
        for (const [index, source] of entry.chunks.entries()) {
          backfillStmt.run(source.text, workspaceKey, filePath, index)
        }
      }
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`)
    }
    if (state !== undefined && state.embeddingModel !== embeddingModel) {
      db.prepare('UPDATE codfish_chunks SET model_vector = NULL WHERE workspace_key = ? AND model_vector IS NOT NULL')
        .run(workspaceKey)
    }
    const authorizedReuseSet = new Set(request.authorizedVectorReusePaths ?? [])
    const existingVectorsBySha = new Map<string, Map<number, Uint8Array>>()
    const selectShaVectors = db.prepare(`
      SELECT chunk_number, model_vector FROM codfish_chunks
      WHERE workspace_key = ? AND source_sha = ? AND model_vector IS NOT NULL
      ORDER BY chunk_number
    `)
    const remove = db.prepare('DELETE FROM codfish_chunks WHERE workspace_key = ? AND source_path = ?')
    const insert = db.prepare(`
      INSERT INTO codfish_chunks (workspace_key, source_path, chunk_number, source_sha,
        title, heading, body, raw_text, term_frequency, unique_terms, model_vector)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const paths = state === undefined ? Object.keys(document.files) : changedPaths
    for (const path of paths) {
      const entry = Object.hasOwn(document.files, path) ? document.files[path] : undefined
      let cachedShaVecs: Map<number, Uint8Array> | undefined
      if (
        entry?.status === 'indexed'
        && embeddingModel !== null
        && (state === undefined || state.embeddingModel === embeddingModel)
        && !embeddings.has(path)
        && authorizedReuseSet.has(path)
      ) {
        cachedShaVecs = existingVectorsBySha.get(entry.sha256)
        if (cachedShaVecs === undefined) {
          cachedShaVecs = new Map<number, Uint8Array>()
          for (const row of selectShaVectors.iterate(workspaceKey, entry.sha256)) {
            if (typeof row.chunk_number === 'number' && row.model_vector instanceof Uint8Array) {
              cachedShaVecs.set(row.chunk_number, new Uint8Array(row.model_vector))
            }
          }
          existingVectorsBySha.set(entry.sha256, cachedShaVecs)
        }
      }
      remove.run(workspaceKey, path)
      if (entry?.status !== 'indexed') continue
      const title = basename(path, extname(path)).normalize('NFKC').toLowerCase()
      const vectors = embeddingModel === null ? undefined : embeddings.get(path)
      const canCloneShaVecs = vectors === undefined
        && cachedShaVecs !== undefined
        && cachedShaVecs.size === entry.chunks.length
      for (const [index, source] of entry.chunks.entries()) {
        const chunk = buildChunkIndex(source, vectors?.[index])
        const modelVector = canCloneShaVecs && cachedShaVecs !== undefined
          ? (cachedShaVecs.get(index) ?? null)
          : chunk.modelVector
        insert.run(workspaceKey, path, index, entry.sha256, title, chunk.heading, chunk.body,
          source.text, chunk.frequencies, chunk.uniqueTerms, modelVector)
      }
    }
    db.prepare(`
      INSERT INTO codfish_index_state (id, engine, workspace_key, revision, snapshot_json, embedding_model)
      VALUES (1, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET revision = excluded.revision,
        snapshot_json = excluded.snapshot_json, embedding_model = excluded.embedding_model
    `).run(ENGINE, workspaceKey, (state?.revision ?? 0) + 1, compactSnapshotJson(document), embeddingModel)
    if (!await allowCommit()) return false
    db.exec('COMMIT')
    invalidateCodfishCorpusCache(indexPath)
    return true
  } finally {
    // Closing rolls back any still-active transaction, including rejected authorization.
    db.close()
  }
}

/** A ranked candidate tied to the source path, SHA, and index within the published file. */
export interface SqliteKnowledgeHit {
  readonly path: string
  readonly sha256: string
  readonly index: number
  readonly score: number
}

/** Count and ranked candidates from one generation, including the lanes that produced matches. */
export interface CodfishSearchResult {
  readonly hits: readonly SqliteKnowledgeHit[]
  readonly total: number
  readonly retrievalMode: 'lexical' | 'vector' | 'hybrid'
}

/**
 * Rank eligible source chunks synchronously with Codfish lexical weighting and optional model vectors.
 * @param indexPath - Existing Codfish workspace SQLite file.
 * @param query - Free-text search query.
 * @param generation - Required committed workspace generation.
 * @param limit - Maximum number of ranked hits to return.
 * @param pathPrefix - Optional confined file or directory prefix.
 * @param queryVector - Optional query vector from the configured model.
 * @param expectedWorkspaceHash - Optional workspace hash checked against the committed state.
 * @param cancelBuffer - Optional shared 4-byte cancellation slot checked during SQLite iteration.
 * @returns Ranked candidates, total matches, and retrieval mode.
 */
export function searchCodfishIndex(
  indexPath: string,
  query: string,
  generation: number,
  limit: number,
  pathPrefix?: string,
  queryVector?: readonly number[],
  expectedWorkspaceHash?: string,
  cancelBuffer?: SharedArrayBuffer,
): CodfishSearchResult {
  throwIfWorkerAborted(cancelBuffer)
  const normalized = query.trim().normalize('NFKC').toLowerCase()
  const eligible = normalized.length > 0 && limit > 0 && Number.isSafeInteger(limit)
  if (!eligible && expectedWorkspaceHash === undefined) return { hits: [], total: 0, retrievalMode: 'lexical' }
  return withCodfishReadDb(indexPath, cancelBuffer, (db, prepare, dataVersion) => {
    const state = readWorkspace(db, expectedWorkspaceHash, prepare)
    if (!eligible || state?.revision !== generation) return { hits: [], total: 0, retrievalMode: 'lexical' }
    const vectors = state.embeddingModel === null ? undefined : queryVector
    return rankCodfishChunks(db, state.workspaceKey, normalized, limit, pathPrefix, vectors, cancelBuffer, {
      indexPath,
      revision: state.revision,
      dataVersion,
      prepare,
    })
  })
}

/**
 * Offload Codfish workspace chunk ranking to the resident SQLite worker so Host search avoids main-thread `DatabaseSync` I/O.
 * @param indexPath - Existing Codfish workspace SQLite file.
 * @param query - Free-text search query.
 * @param generation - Required committed workspace generation.
 * @param limit - Maximum number of ranked hits to return.
 * @param pathPrefix - Optional confined file or directory prefix.
 * @param queryVector - Optional query vector from the configured model.
 * @param expectedWorkspaceHash - Optional workspace hash checked against the committed state.
 * @param signal - Optional cooperative cancellation signal.
 * @returns Ranked candidates, total matches, and retrieval mode.
 */
export async function searchCodfishIndexAsync(
  indexPath: string,
  query: string,
  generation: number,
  limit: number,
  pathPrefix?: string,
  queryVector?: readonly number[],
  expectedWorkspaceHash?: string,
  signal?: AbortSignal,
): Promise<CodfishSearchResult> {
  const normalized = query.trim().normalize('NFKC').toLowerCase()
  const eligible = normalized.length > 0 && limit > 0 && Number.isSafeInteger(limit)
  if (!eligible && expectedWorkspaceHash === undefined) return { hits: [], total: 0, retrievalMode: 'lexical' }
  return await runSqliteWorkerTask(
    indexPath,
    {
      kind: 'codfish-search',
      request: {
        indexPath,
        query,
        generation,
        limit,
        ...(pathPrefix === undefined ? {} : { pathPrefix }),
        ...(queryVector === undefined ? {} : { queryVector }),
        ...(expectedWorkspaceHash === undefined ? {} : { expectedWorkspaceHash }),
      },
    },
    signal === undefined ? undefined : { signal },
  )
}
