/**
 * Sentence-boundary segmentation, canonical chunk hashing, and atomic SQLite document CRUD operations for RAGLite.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/sqlite-crud
 */

import type { DatabaseSync } from 'node:sqlite'
import { pickDefined } from '../shared/utils.ts'
import {
  createFloat32Scratch,
  decodeBlobIntoFloat32,
  encodeFloat32Vector,
  type Float32Scratch,
} from '../shared/vector.ts'
import type { KnowledgeChunk } from '../types.ts'
import { canonicalDbPathKey } from './doc-block-cache.ts'
import {
  encodePathTokens,
  encodeRagliteIndexTokens,
  encodeSectionTokens,
  resolveDocId,
  sha256Text,
} from './query-encoding.ts'
import {
  hasSq8VectorCacheForDb,
  removeDocFromSq8Cache,
  upsertDocInSq8Cache,
} from './sq8-vector-cache.ts'
import {
  bumpDbMutationSeq,
  prepareCached,
  readSqliteDataVersion,
  resetDbCaches,
  rollbackQuietly,
  withRagliteDb,
} from './sqlite-pool-schema.ts'
import {
  CHUNK_DOC_JOIN,
  type CommittedEncodedSegment,
  type RagliteCheckRevisionResult,
  type RagliteCheckRevisionWorkerRequest,
  type RagliteReadChunksWorkerRequest,
  type RagliteReadSliceResult,
  type RagliteReadSliceWorkerRequest,
  type RagliteRemoveWorkerRequest,
  type RagliteReplaceWorkerRequest,
} from './sqlite-types.ts'
import { removeDocFromVectorCache, upsertDocInVectorCache } from './sqlite-vector-cache.ts'

const SQL_SELECT_DOC_CHUNK_HASH = 'SELECT chunk_hash FROM raglite_documents WHERE doc_id = ?'
const SQL_DELETE_EMBEDDINGS_BY_DOC =
  'DELETE FROM raglite_embeddings WHERE chunk_id IN (SELECT chunk_id FROM raglite_chunks WHERE doc_id = ?)'
const SQL_DELETE_CHUNKS_BY_DOC = 'DELETE FROM raglite_chunks WHERE doc_id = ?'
const SQL_UPDATE_DOC = 'UPDATE raglite_documents SET format = ?, chunk_hash = ? WHERE doc_id = ?'
const SQL_INSERT_DOC = 'INSERT INTO raglite_documents (doc_id, path, sha256, format, chunk_hash) VALUES (?, ?, ?, ?, ?)'
const SQL_INSERT_CHUNK =
  'INSERT INTO raglite_chunks (chunk_id, doc_id, chunk_index, section, table_header, body, page, start_line, end_line, '
  + 'path_tokens, section_tokens, search_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
const SQL_INSERT_EMBEDDING =
  'INSERT INTO raglite_embeddings (chunk_id, segment_index, model_key, dimensions, vector) VALUES (?, ?, ?, ?, ?)'
const SQL_SELECT_DOC_ID_BY_REV = 'SELECT doc_id FROM raglite_documents WHERE path = ? AND sha256 = ?'
const SQL_DELETE_DOC = 'DELETE FROM raglite_documents WHERE doc_id = ?'
const SQL_SELECT_VECTOR_CHUNK_COUNT =
  'SELECT COUNT(DISTINCT e.chunk_id) AS chunk_count FROM raglite_embeddings e '
  + 'JOIN raglite_chunks c ON c.chunk_id = e.chunk_id WHERE c.doc_id = ? AND e.model_key = ?'
const SQL_SELECT_SHA_DONOR_DOCS = 'SELECT doc_id, chunk_hash, format, path FROM raglite_documents WHERE sha256 = ?'
const SQL_SELECT_DONOR_EMBEDDINGS =
  'SELECT c.chunk_index, e.segment_index, e.dimensions, e.vector FROM raglite_embeddings e '
  + 'JOIN raglite_chunks c ON c.chunk_id = e.chunk_id WHERE c.doc_id = ? AND e.model_key = ? ORDER BY c.chunk_index ASC, e.segment_index ASC'
const SQL_SELECT_DOC_CHUNKS =
  'SELECT section, table_header, body, page, start_line, end_line FROM raglite_chunks WHERE doc_id = ? ORDER BY chunk_index ASC'
const SQL_SELECT_CHUNKS_BY_PAGE = 'SELECT body, page FROM raglite_chunks WHERE doc_id = ? AND page = ? ORDER BY chunk_index ASC'
const SQL_SELECT_CHUNKS_OVERLAPPING_RANGE =
  `SELECT d.format, c.section, c.table_header, c.body, c.start_line, c.end_line ${CHUNK_DOC_JOIN} `
  + 'WHERE c.doc_id = ? AND (? IS NULL OR c.section = ?) AND c.start_line IS NOT NULL AND c.end_line IS NOT NULL '
  + 'AND c.start_line <= ? AND c.end_line >= ? ORDER BY c.chunk_index ASC'
const SQL_SELECT_CHUNK_ROWIDS_BY_DOC = 'SELECT chunk_id, rowid AS chunk_rowid FROM raglite_chunks WHERE doc_id = ?'

/**
 * Deterministically split long text into `<= 512` character sentence-aligned segments for dense embedding.
 * @param text - Extracted chunk text.
 * @returns Non-empty segments preserving exact substring text.
 */
export function segmentRagliteText(text: string): string[] {
  const chars = Array.from(text)
  const n = chars.length
  const minLen = 128
  const maxLen = 512
  if (n <= maxLen) return text.trim().length > 0 ? [text] : []
  const firstValid = minLen - 1
  const lastValid = n - minLen - 1
  if (lastValid < firstValid) return [text]

  const threshold = 0.25
  const scores = chars.map((ch, idx) => {
    if ('。！？!?；;\n'.includes(ch)) return 0.55 - threshold
    const next = chars[idx + 1]
    if (ch === '.' && next !== undefined && /\s/u.test(next)) return 0.5 - threshold
    if (/\s/u.test(ch)) return 0.15 - threshold
    return -threshold
  })

  const dp = new Float64Array(n).fill(Number.NEGATIVE_INFINITY)
  const back = new Int32Array(n).fill(-1)
  const dqScores: number[] = []
  const dqIndices: number[] = []
  let dqHead = 0

  for (let i = firstValid; i <= lastValid; i += 1) {
    const j = i - minLen
    const dpJ = j >= firstValid ? (dp[j] ?? Number.NEGATIVE_INFINITY) : Number.NEGATIVE_INFINITY
    if (Number.isFinite(dpJ)) {
      while (dqScores.length > dqHead && (dqScores[dqScores.length - 1] ?? Number.NEGATIVE_INFINITY) <= dpJ) {
        dqScores.pop()
        dqIndices.pop()
      }
      dqScores.push(dpJ)
      dqIndices.push(j)
    }
    while (dqIndices.length > dqHead && (dqIndices[dqHead] ?? 0) < i - maxLen) dqHead += 1
    const scoreI = scores[i] ?? -threshold
    if (i + 1 <= maxLen) dp[i] = scoreI
    const bestWindow = dqScores[dqHead]
    const bestIndex = dqIndices[dqHead]
    if (dqScores.length > dqHead && bestWindow !== undefined && bestIndex !== undefined
      && bestWindow + scoreI > (dp[i] ?? Number.NEGATIVE_INFINITY)) {
      dp[i] = bestWindow + scoreI
      back[i] = bestIndex
    }
  }

  let bestScore = Number.NEGATIVE_INFINITY
  let bestLast = -1
  for (let i = Math.max(firstValid, n - maxLen - 1); i <= lastValid; i += 1) {
    const candidate = dp[i] ?? Number.NEGATIVE_INFINITY
    if (candidate > bestScore) {
      bestScore = candidate
      bestLast = i
    }
  }
  if (bestLast === -1) {
    const fallback: string[] = []
    for (let offset = 0; offset < n; offset += maxLen) {
      const part = chars.slice(offset, offset + maxLen).join('')
      if (part.trim().length > 0) fallback.push(part)
    }
    return fallback
  }

  const boundaries: number[] = []
  for (let pos = bestLast; pos >= 0; pos = back[pos] ?? -1) boundaries.push(pos + 1)
  boundaries.reverse()
  const cuts = [0, ...boundaries, n]
  const segments: string[] = []
  for (let idx = 0; idx + 1 < cuts.length; idx += 1) {
    const slice = chars.slice(cuts[idx] ?? 0, cuts[idx + 1] ?? n).join('')
    if (slice.trim().length > 0) segments.push(slice)
  }
  return segments
}

/**
 * Compute a canonical, key-order-independent SHA-256 digest of the persisted RAGLite chunk fields.
 * @param chunks - Extracted or SQLite-restored document chunks.
 * @returns Hex-encoded SHA-256 digest stable across parser and SQLite round-trips.
 */
export function computeRagliteChunkHash(chunks: readonly KnowledgeChunk[]): string {
  return sha256Text(JSON.stringify(chunks.map(c => [
    c.text, c.section ?? null, c.tableHeader ?? null, c.page ?? null, c.startLine ?? null, c.endLine ?? null,
  ])))
}

/**
 * Execute an atomic RAGLite document replacement inside the worker thread.
 * @param request - Target SQLite path, parsed source chunks, and optional dense segment vectors.
 * @returns Whether dense segment vectors were committed in this transaction.
 */
export function executeRagliteReplace(request: RagliteReplaceWorkerRequest): { readonly committedVectors: boolean } {
  const { dbPath, source, vectorModel, segments, reuseShaVectors } = request
  const resolvedPath = canonicalDbPathKey(dbPath)
  return withRagliteDb(dbPath, (db) => {
    const docId = resolveDocId(source.path, source.sha256)
    const chunkHash = computeRagliteChunkHash(source.chunks)
    db.exec('BEGIN IMMEDIATE')
    try {
      let chunksReplaced = false
      let embeddingsCleared = false
      const existing = prepareCached(db, SQL_SELECT_DOC_CHUNK_HASH).get(docId)
      if (existing === undefined || existing.chunk_hash !== chunkHash) {
        chunksReplaced = true
        if (existing !== undefined) {
          prepareCached(db, SQL_DELETE_EMBEDDINGS_BY_DOC).run(docId)
          embeddingsCleared = true
          prepareCached(db, SQL_DELETE_CHUNKS_BY_DOC).run(docId)
          prepareCached(db, SQL_UPDATE_DOC).run(source.format, chunkHash, docId)
        } else {
          prepareCached(db, SQL_INSERT_DOC).run(docId, source.path, source.sha256, source.format, chunkHash)
        }
        const pathTokens = encodePathTokens(source.path)
        const insertChunk = prepareCached(db, SQL_INSERT_CHUNK)
        for (const [index, chunk] of source.chunks.entries()) {
          insertChunk.run(
            sha256Text(`${docId}-${index}`),
            docId,
            index,
            chunk.section ?? null,
            chunk.tableHeader ?? null,
            chunk.text,
            chunk.page ?? null,
            chunk.startLine ?? null,
            chunk.endLine ?? null,
            pathTokens,
            encodeSectionTokens(chunk.section, chunk.tableHeader),
            encodeRagliteIndexTokens(chunk.text),
          )
        }
      }

      const encodedSegments: CommittedEncodedSegment[] = []
      const chunkCount = source.chunks.length
      if (vectorModel !== undefined && segments !== undefined && segments.length > 0) {
        prepareCached(db, SQL_DELETE_EMBEDDINGS_BY_DOC).run(docId)
        embeddingsCleared = true
        const insertVec = prepareCached(db, SQL_INSERT_EMBEDDING)
        for (const seg of segments) {
          const encoded = encodeFloat32Vector(seg.vector)
          if (encoded === null) continue
          const validChunkIndex = Number.isInteger(seg.chunkIndex) && seg.chunkIndex >= 0 && seg.chunkIndex < chunkCount
          if (!validChunkIndex) continue
          const chunkId = sha256Text(`${docId}-${seg.chunkIndex}`)
          insertVec.run(chunkId, seg.segmentIndex, vectorModel, encoded.dimensions, encoded.bytes)
          encodedSegments.push({
            chunkId,
            vector: encoded.vector,
            dimensions: encoded.dimensions,
            validChunkIndex,
          })
        }
      } else if (vectorModel !== undefined && reuseShaVectors === true && chunkCount > 0) {
        const donor = prepareCached(db, SQL_SELECT_SHA_DONOR_DOCS).all(source.sha256)
          .find(row => typeof row.doc_id === 'string' && row.doc_id !== docId && row.chunk_hash === chunkHash)
        if (donor !== undefined && typeof donor.doc_id === 'string') {
          const donorVecs = prepareCached(db, SQL_SELECT_DONOR_EMBEDDINGS).all(donor.doc_id, vectorModel)
          if (donorVecs.length > 0 && new Set(donorVecs.map(v => v.chunk_index)).size === chunkCount) {
            prepareCached(db, SQL_DELETE_EMBEDDINGS_BY_DOC).run(docId)
            embeddingsCleared = true
            const insertVec = prepareCached(db, SQL_INSERT_EMBEDDING)
            const scratch = new Map<number, Float32Scratch>()
            for (const row of donorVecs) {
              if (typeof row.chunk_index !== 'number' || typeof row.segment_index !== 'number'
                || typeof row.dimensions !== 'number' || !(row.vector instanceof Uint8Array)) continue
              const validChunkIndex = Number.isInteger(row.chunk_index) && row.chunk_index >= 0 && row.chunk_index < chunkCount
              if (!validChunkIndex) continue
              const chunkId = sha256Text(`${docId}-${row.chunk_index}`)
              insertVec.run(chunkId, row.segment_index, vectorModel, row.dimensions, row.vector)
              let pair = scratch.get(row.dimensions)
              if (pair === undefined) {
                pair = createFloat32Scratch(row.dimensions)
                scratch.set(row.dimensions, pair)
              }
              const decoded = new Float32Array(row.dimensions)
              decodeBlobIntoFloat32(row.vector, decoded, 0, row.dimensions, pair.bytes, pair.floats)
              encodedSegments.push({
                chunkId,
                vector: decoded,
                dimensions: row.dimensions,
                validChunkIndex,
              })
            }
          }
        }
      }

      db.exec('COMMIT')
      resetDbCaches(resolvedPath, chunksReplaced)
      const committedVectors = encodedSegments.length > 0
      const currentDataVersion = readSqliteDataVersion(db)
      if (chunksReplaced || committedVectors || embeddingsCleared) {
        const nextSeq = bumpDbMutationSeq(resolvedPath)
        if (vectorModel !== undefined && committedVectors) {
          upsertDocInVectorCache(dbPath, docId, vectorModel, encodedSegments, currentDataVersion, nextSeq)
          if (hasSq8VectorCacheForDb(resolvedPath)) {
            const rowIdByChunkId = new Map<string, number>()
            for (const row of prepareCached(db, SQL_SELECT_CHUNK_ROWIDS_BY_DOC).all(docId)) {
              if (typeof row.chunk_id === 'string' && typeof row.chunk_rowid === 'number') {
                rowIdByChunkId.set(row.chunk_id, row.chunk_rowid)
              }
            }
            upsertDocInSq8Cache(
              dbPath,
              docId,
              vectorModel,
              encodedSegments.map(seg => ({ ...seg, chunkRowId: rowIdByChunkId.get(seg.chunkId) ?? 0 })),
              currentDataVersion,
              nextSeq,
            )
          }
        } else if (embeddingsCleared) {
          removeDocFromVectorCache(dbPath, docId, currentDataVersion, nextSeq)
          removeDocFromSq8Cache(dbPath, docId, currentDataVersion, nextSeq)
        }
      }
      return { committedVectors }
    } catch (error) {
      rollbackQuietly(db)
      throw error
    }
  })
}

/**
 * Remove a revoked document revision and its chunks/vectors inside the worker thread.
 * @param request - Target SQLite path and revoked revision identity.
 * @returns Null completion marker for worker IPC.
 */
export function executeRagliteRemove(request: RagliteRemoveWorkerRequest): null {
  const { dbPath, path, sha256 } = request
  const resolvedPath = canonicalDbPathKey(dbPath)
  return withRagliteDb(dbPath, (db) => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const row = prepareCached(db, SQL_SELECT_DOC_ID_BY_REV).get(path, sha256)
      const removedDocId = row !== undefined && typeof row.doc_id === 'string' ? row.doc_id : undefined
      if (removedDocId !== undefined) {
        prepareCached(db, SQL_DELETE_EMBEDDINGS_BY_DOC).run(removedDocId)
        prepareCached(db, SQL_DELETE_CHUNKS_BY_DOC).run(removedDocId)
        prepareCached(db, SQL_DELETE_DOC).run(removedDocId)
      }
      db.exec('COMMIT')
      if (removedDocId !== undefined) {
        resetDbCaches(resolvedPath, true)
        const nextDataVersion = readSqliteDataVersion(db)
        const nextSeq = bumpDbMutationSeq(resolvedPath)
        removeDocFromVectorCache(dbPath, removedDocId, nextDataVersion, nextSeq)
        removeDocFromSq8Cache(dbPath, removedDocId, nextDataVersion, nextSeq)
      }
      return null
    } catch (error) {
      rollbackQuietly(db)
      throw error
    }
  })
}

function hasDocVectors(db: DatabaseSync, docId: string, modelKey: string, expectedSegments: number | undefined): boolean {
  const row = prepareCached(db, SQL_SELECT_VECTOR_CHUNK_COUNT).get(docId, modelKey)
  const count = typeof row?.chunk_count === 'number' ? row.chunk_count : 0
  return expectedSegments !== undefined ? count === expectedSegments : count > 0
}

/**
 * Inspect whether chunks and dense embeddings for `(path, sha256)` or another matching SHA donor are persisted.
 * @param request - Target database path, revision identity, optional chunk hash, and vector model.
 * @returns Existence flags enabling zero-reparse and zero-reembed incremental ingestion.
 */
export function executeRagliteCheckRevision(request: RagliteCheckRevisionWorkerRequest): RagliteCheckRevisionResult {
  const { dbPath, path, sha256, chunkHash, vectorModel, expectedSegments, allowShaVectorReuse } = request
  return withRagliteDb(dbPath, (db) => {
    db.exec('BEGIN')
    try {
      const docId = resolveDocId(path, sha256)
      const existing = prepareCached(db, SQL_SELECT_DOC_CHUNK_HASH).get(docId)
      const hasChunks = existing !== undefined && typeof existing.chunk_hash === 'string'
        && (chunkHash === undefined || existing.chunk_hash === chunkHash)
      const hasVectors = hasChunks && vectorModel !== undefined && hasDocVectors(db, docId, vectorModel, expectedSegments)
      let hasReusableShaVectors = false
      if (!hasVectors && vectorModel !== undefined && allowShaVectorReuse === true && chunkHash !== undefined) {
        for (const donor of prepareCached(db, SQL_SELECT_SHA_DONOR_DOCS).all(sha256)) {
          if (typeof donor.doc_id === 'string' && donor.doc_id !== docId && donor.chunk_hash === chunkHash
            && hasDocVectors(db, donor.doc_id, vectorModel, expectedSegments)) {
            hasReusableShaVectors = true
            break
          }
        }
      }
      return { hasChunks, hasVectors, hasReusableShaVectors }
    } finally {
      rollbackQuietly(db)
    }
  })
}

/**
 * Load persisted chunks for an exact `(path, sha256)` revision or another indexed revision sharing identical content SHA-256.
 * @param request - Target database path, logical path, SHA-256 digest, and optional format/markdown constraints.
 * @returns Cached chunks in ordinal order, or `null` when unavailable.
 */
export function executeRagliteReadChunks(request: RagliteReadChunksWorkerRequest): readonly KnowledgeChunk[] | null {
  const { dbPath, path, sha256, format, markdownPath } = request
  return withRagliteDb(dbPath, (db) => {
    db.exec('BEGIN')
    try {
      const exactDocId = resolveDocId(path, sha256)
      let targetDocId: string | undefined
      if (prepareCached(db, SQL_SELECT_DOC_CHUNK_HASH).get(exactDocId) !== undefined) {
        targetDocId = exactDocId
      } else {
        const donor = prepareCached(db, SQL_SELECT_SHA_DONOR_DOCS).all(sha256).find(row =>
          typeof row.doc_id === 'string' && typeof row.path === 'string'
          && (format === undefined || row.format === format)
          && (format !== 'text' || markdownPath === undefined || /\.(?:md|markdown|mdx)$/iu.test(row.path) === markdownPath))
        if (donor !== undefined && typeof donor.doc_id === 'string') targetDocId = donor.doc_id
      }
      if (targetDocId === undefined) return null
      const rows = prepareCached(db, SQL_SELECT_DOC_CHUNKS).all(targetDocId)
      if (rows.length === 0) return null
      const chunks: KnowledgeChunk[] = []
      for (const row of rows) {
        if (typeof row.body !== 'string') return null
        chunks.push({
          text: row.body,
          ...pickDefined({
            section: typeof row.section === 'string' ? row.section : undefined,
            tableHeader: typeof row.table_header === 'string' ? row.table_header : undefined,
            page: typeof row.page === 'number' ? row.page : undefined,
            startLine: typeof row.start_line === 'number' ? row.start_line : undefined,
            endLine: typeof row.end_line === 'number' ? row.end_line : undefined,
          }),
        })
      }
      return chunks
    } finally {
      rollbackQuietly(db)
    }
  })
}

/**
 * Resolve an exact single-chunk citation slice directly from SQLite without re-parsing the original package.
 * Falls back cleanly (`{ hit: false }`) whenever overlapping or partial ranges require original-file slicing.
 * @param request - Target database path, revision identity, and requested page or line range.
 * @returns Cached chunk slice payload or `{ hit: false }`.
 */
export function executeRagliteReadSlice(request: RagliteReadSliceWorkerRequest): RagliteReadSliceResult {
  const { dbPath, path, sha256, page, sheet, startLine, endLine } = request
  return withRagliteDb(dbPath, (db) => {
    db.exec('BEGIN')
    try {
      const docId = resolveDocId(path, sha256)
      if (page !== undefined && startLine === undefined && endLine === undefined && sheet === undefined) {
        const rows = prepareCached(db, SQL_SELECT_CHUNKS_BY_PAGE).all(docId, page)
        if (rows.length === 1 && typeof rows[0]?.body === 'string' && rows[0].body.length > 0) {
          return { hit: true, page, content: rows[0].body }
        }
        return { hit: false }
      }
      if (startLine !== undefined && endLine !== undefined && page === undefined) {
        const targetSheet = sheet ?? null
        const rows = prepareCached(db, SQL_SELECT_CHUNKS_OVERLAPPING_RANGE).all(docId, targetSheet, targetSheet, endLine, startLine)
        const only = rows.length === 1 ? rows[0] : undefined
        if (only !== undefined && typeof only.body === 'string' && only.format !== 'text'
          && only.start_line === startLine && only.end_line === endLine) {
          return {
            hit: true,
            startLine,
            endLine,
            content: only.body,
            ...pickDefined({ sheet: typeof only.section === 'string' && sheet !== undefined ? only.section : undefined }),
          }
        }
      }
      return { hit: false }
    } finally {
      rollbackQuietly(db)
    }
  })
}
