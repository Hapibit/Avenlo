import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, StatementSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkerTaskAbortedError } from '../src/shared/abort.ts'
import { cosine, normalizeVector } from '../src/shared/vector.ts'
import { canonicalDbPathKey } from '../src/raglite/doc-block-cache.ts'
import {
  closeRagliteDatabases,
  executeRagliteCheckRevision,
  executeRagliteRemove,
  executeRagliteReplace,
  executeRagliteSearch,
  getRagliteVectorCacheStats,
  invalidateRagliteVectorCache,
  ragliteVectorCacheStats,
  type RagliteEncodedSegment,
  type RagliteRevisionRef,
} from '../src/raglite/sqlite-index.ts'
import type { KnowledgeChunk } from '../src/types.ts'

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function makeDoc(
  name: string,
  tag: string,
  chunks: readonly KnowledgeChunk[],
): RagliteRevisionRef & { readonly format: 'text'; readonly chunks: readonly KnowledgeChunk[] } {
  return {
    path: `.avenlo/knowledge/${name}.md`,
    sha256: sha256(`${name}:${tag}`),
    format: 'text',
    chunks,
  }
}

function makeBasisVector(dimensions: number, hotIndex: number, bias = 0.05): number[] {
  return Array.from({ length: dimensions }, (_, idx) => (idx === hotIndex % dimensions ? 1 : bias * ((idx + 1) / dimensions)))
}

function referenceCosine(rawDocVector: readonly number[], rawQueryVector: readonly number[]): number {
  const docArr = Float32Array.from(rawDocVector)
  const queryArr = Float32Array.from(rawQueryVector)
  if (!normalizeVector(docArr) || !normalizeVector(queryArr)) return 0
  return cosine(docArr, queryArr)
}

describe('RAGLite incremental dense vector matrix & prepared statement caching', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'raglite-inc-cache-'))
  })

  afterEach(async () => {
    closeRagliteDatabases()
    await rm(tempDir, { recursive: true, force: true })
  })

  it('reuses per-handle prepared statements on hot queries/writes and clears them on close', () => {
    const dbPath = join(tempDir, 'stmt-cache', 'raglite-sqlite-v1.sqlite')
    const docA = makeDoc('doc-a', 'v1', [{ text: 'quantum routing baseline clause' }])
    const docB = makeDoc('doc-b', 'v1', [{ text: 'telemetry retention window' }])

    // Initial write + search warms the statement cache.
    executeRagliteReplace({
      dbPath,
      source: docA,
      vectorModel: 'embed-v1',
      segments: [{ chunkIndex: 0, segmentIndex: 0, vector: [1, 0, 0, 0] }],
    })
    executeRagliteReplace({
      dbPath,
      source: docB,
      vectorModel: 'embed-v1',
      segments: [{ chunkIndex: 0, segmentIndex: 0, vector: [0, 1, 0, 0] }],
    })
    // Warm the update-existing-doc statement path too.
    executeRagliteReplace({
      dbPath,
      source: { ...docB, chunks: [{ text: 'telemetry retention updated window' }] },
      vectorModel: 'embed-v1',
      segments: [{ chunkIndex: 0, segmentIndex: 0, vector: [0, 1, 0, 0] }],
    })
    executeRagliteSearch({
      dbPath,
      query: 'quantum',
      active: [docA, docB],
      limit: 2,
      embedding: { modelKey: 'embed-v1', vector: [1, 0, 0, 0] },
    })

    const warmedStats = getRagliteVectorCacheStats(dbPath)
    expect(warmedStats.preparedStatements).toBeGreaterThan(0)
    expect(warmedStats.preparedStatements).toBeLessThanOrEqual(64)

    const prepareSpy = vi.spyOn(DatabaseSync.prototype, 'prepare')
    try {
      // Repeated search and in-place replace must hit cached StatementSync instances with 0 new db.prepare() calls.
      for (let i = 0; i < 5; i++) {
        const res = executeRagliteSearch({
          dbPath,
          query: 'quantum',
          active: [docA, docB],
          limit: 2,
          embedding: { modelKey: 'embed-v1', vector: [1, 0, 0, 0] },
        })
        expect(res.hits[0]?.path).toBe(docA.path)
      }
      executeRagliteReplace({
        dbPath,
        source: { ...docB, chunks: [{ text: 'telemetry retention revised window' }] },
        vectorModel: 'embed-v1',
        segments: [{ chunkIndex: 0, segmentIndex: 0, vector: [0, 0, 1, 0] }],
      })
      expect(prepareSpy).not.toHaveBeenCalled()
    } finally {
      prepareSpy.mockRestore()
    }

    closeRagliteDatabases(dbPath)
    const afterClose = getRagliteVectorCacheStats(dbPath)
    expect(afterClose.preparedStatements).toBe(0)
    expect(afterClose.entries).toBe(0)
    expect(afterClose.totalBytes).toBe(0)

    // Reopening after close works cleanly without referencing closed statements.
    const reopened = executeRagliteSearch({
      dbPath,
      query: 'quantum',
      active: [docA, docB],
      limit: 2,
      embedding: { modelKey: 'embed-v1', vector: [1, 0, 0, 0] },
    })
    expect(reopened.hits[0]?.path).toBe(docA.path)
    expect(getRagliteVectorCacheStats(dbPath).preparedStatements).toBeGreaterThan(0)
  })

  it('populates vector matrix cache once and incrementally patches/deletes a single doc without full-table BLOB reload', () => {
    const dbPath = join(tempDir, 'incremental', 'raglite-sqlite-v1.sqlite')
    const dimensions = 8
    const docs = Array.from({ length: 12 }, (_, idx) =>
      makeDoc(`doc-${idx}`, 'v1', [
        { text: `document number ${idx} alpha section` },
        { text: `document number ${idx} beta section` },
      ]),
    )

    for (const [idx, doc] of docs.entries()) {
      executeRagliteReplace({
        dbPath,
        source: doc,
        vectorModel: 'dense-8d',
        segments: [
          { chunkIndex: 0, segmentIndex: 0, vector: makeBasisVector(dimensions, idx, 0.01) },
          { chunkIndex: 1, segmentIndex: 0, vector: makeBasisVector(dimensions, idx + 1, 0.02) },
        ],
      })
    }

    // Cache stays cold before the first vector search.
    expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({
      entries: 0,
      docCount: 0,
      vectorCount: 0,
      totalBytes: 0,
      fullLoads: 0,
    })

    // First search populates the cache once (12 docs * 2 segments = 24 vectors * 8 floats * 4 bytes = 768 bytes).
    const first = executeRagliteSearch({
      dbPath,
      query: 'unmatched_lexical_probe_xyz',
      active: docs,
      limit: 5,
      embedding: { modelKey: 'dense-8d', vector: makeBasisVector(dimensions, 0, 0) },
    })
    expect(first.retrievalMode).toBe('vector')
    expect(first.hits.length).toBeGreaterThan(0)
    expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({
      entries: 1,
      docCount: 12,
      vectorCount: 24,
      totalBytes: 24 * dimensions * 4,
      fullLoads: 1,
      cacheHits: 0,
      incrementalUpdates: 0,
      incrementalRemovals: 0,
      fullInvalidations: 0,
    })

    const iterateSpy = vi.spyOn(StatementSync.prototype, 'iterate')
    try {
      // Second search must hit memory cache directly with 0 SQLite BLOB scans.
      executeRagliteSearch({
        dbPath,
        query: 'unmatched_lexical_probe_xyz',
        active: docs,
        limit: 5,
        embedding: { modelKey: 'dense-8d', vector: makeBasisVector(dimensions, 3, 0) },
      })
      expect(iterateSpy).not.toHaveBeenCalled()
      expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({
        fullLoads: 1,
        cacheHits: 1,
      })

      // 1) Upsert ONE brand-new document (doc-12) with unique direction [0,0,0,0,0,0,0,10].
      const docNew = makeDoc('doc-12', 'v1', [{ text: 'brand new incremental document' }])
      const sharpVector = [0, 0, 0, 0, 0, 0, 0, 1]
      executeRagliteReplace({
        dbPath,
        source: docNew,
        vectorModel: 'dense-8d',
        segments: [{ chunkIndex: 0, segmentIndex: 0, vector: sharpVector }],
      })
      expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({
        entries: 1,
        docCount: 13,
        vectorCount: 25,
        totalBytes: 25 * dimensions * 4,
        fullLoads: 1,
        incrementalUpdates: 1,
        fullInvalidations: 0,
      })

      const afterUpsert = executeRagliteSearch({
        dbPath,
        query: 'unmatched_lexical_probe_xyz',
        active: [...docs, docNew],
        limit: 3,
        embedding: { modelKey: 'dense-8d', vector: sharpVector },
      })
      expect(afterUpsert.hits[0]?.path).toBe(docNew.path)
      expect(iterateSpy).not.toHaveBeenCalled()
      expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({
        fullLoads: 1,
        cacheHits: 2,
      })

      // 2) Replace ONE existing document (doc-2) in place with a different segment count (3 segments) & vector direction.
      const targetDoc = docs[2]
      expect(targetDoc).toBeDefined()
      if (targetDoc === undefined) return
      const replacedVector = [0, 0, 0, 0, 1, 0, 0, 0]
      executeRagliteReplace({
        dbPath,
        source: {
          ...targetDoc,
          chunks: [
            { text: 'replaced doc-2 chunk 0' },
            { text: 'replaced doc-2 chunk 1' },
            { text: 'replaced doc-2 chunk 2' },
          ],
        },
        vectorModel: 'dense-8d',
        segments: [
          { chunkIndex: 0, segmentIndex: 0, vector: replacedVector },
          { chunkIndex: 1, segmentIndex: 0, vector: [0.5, 0.5, 0, 0, 0, 0, 0, 0] },
          { chunkIndex: 2, segmentIndex: 0, vector: [0, 0.5, 0.5, 0, 0, 0, 0, 0] },
        ],
      })
      expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({
        entries: 1,
        docCount: 13,
        vectorCount: 26, // 25 - 2 + 3
        totalBytes: 26 * dimensions * 4,
        fullLoads: 1,
        incrementalUpdates: 2,
        fullInvalidations: 0,
      })

      const afterInPlaceReplace = executeRagliteSearch({
        dbPath,
        query: 'unmatched_lexical_probe_xyz',
        active: [...docs, docNew],
        limit: 3,
        embedding: { modelKey: 'dense-8d', vector: replacedVector },
      })
      expect(afterInPlaceReplace.hits[0]?.path).toBe(targetDoc.path)
      expect(afterInPlaceReplace.hits[0]?.snippet).toBe('replaced doc-2 chunk 0')
      expect(iterateSpy).not.toHaveBeenCalled()
      expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({
        fullLoads: 1,
        cacheHits: 3,
      })

      // 3) Replace ONE existing document (doc-4) with lexical-only chunks (no vectors): deletes ONLY doc-4's block.
      const lexicalOnlyDoc = docs[4]
      expect(lexicalOnlyDoc).toBeDefined()
      if (lexicalOnlyDoc === undefined) return
      executeRagliteReplace({
        dbPath,
        source: { ...lexicalOnlyDoc, chunks: [{ text: 'doc-4 lexical fallback without embeddings' }] },
      })
      expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({
        entries: 1,
        docCount: 12,
        vectorCount: 24, // 26 - 2
        totalBytes: 24 * dimensions * 4,
        fullLoads: 1,
        incrementalRemovals: 1,
        fullInvalidations: 0,
      })

      const lexicalOnlyCheck = executeRagliteSearch({
        dbPath,
        query: 'zzz_unmatched_probe_xyz',
        active: [lexicalOnlyDoc],
        limit: 3,
        embedding: { modelKey: 'dense-8d', vector: makeBasisVector(dimensions, 4, 0) },
      })
      expect(lexicalOnlyCheck.hits).toEqual([])
      expect(lexicalOnlyCheck.retrievalMode).toBe('lexical')
      expect(iterateSpy).not.toHaveBeenCalled()

      // Lexical BM25F search still finds doc-4 even after its dense vector block was removed.
      const lexicalFallbackHit = executeRagliteSearch({
        dbPath,
        query: 'fallback',
        active: [lexicalOnlyDoc],
        limit: 3,
        embedding: { modelKey: 'dense-8d', vector: makeBasisVector(dimensions, 4, 0) },
      })
      expect(lexicalFallbackHit.hits.map(hit => hit.path)).toEqual([lexicalOnlyDoc.path])
      expect(lexicalFallbackHit.retrievalMode).toBe('lexical')
      expect(iterateSpy).not.toHaveBeenCalled()

      // 4) Remove ONE document (doc-5) completely: O(1) delete from cache, untouched docs stay cached.
      const removedDoc = docs[5]
      expect(removedDoc).toBeDefined()
      if (removedDoc === undefined) return
      executeRagliteRemove({ dbPath, path: removedDoc.path, sha256: removedDoc.sha256 })
      expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({
        entries: 1,
        docCount: 11,
        vectorCount: 22, // 24 - 2
        totalBytes: 22 * dimensions * 4,
        fullLoads: 1,
        incrementalRemovals: 2,
        fullInvalidations: 0,
      })

      const afterDelete = executeRagliteSearch({
        dbPath,
        query: 'unmatched_lexical_probe_xyz',
        active: [...docs, docNew],
        limit: 15,
        embedding: { modelKey: 'dense-8d', vector: makeBasisVector(dimensions, 5, 0) },
      })
      expect(afterDelete.hits.some(hit => hit.path === removedDoc.path)).toBe(false)
      expect(iterateSpy).not.toHaveBeenCalled()
      expect(getRagliteVectorCacheStats(dbPath).fullLoads).toBe(1)

      // 5) Removing all remaining documents drops the empty matrix entry cleanly.
      for (const doc of [...docs, docNew]) {
        if (doc.path === removedDoc.path) continue
        executeRagliteRemove({ dbPath, path: doc.path, sha256: doc.sha256 })
      }
      expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({
        entries: 0,
        docCount: 0,
        vectorCount: 0,
        totalBytes: 0,
        fullLoads: 1,
        fullInvalidations: 0,
      })
      expect(ragliteVectorCacheStats(dbPath)).toEqual({ entries: 0, totalBytes: 0 })
    } finally {
      iterateSpy.mockRestore()
    }
  })

  it('matches cold uncached search results, ranking, and RRF scores bit-for-bit after incremental upsert, replace, and delete', () => {
    const dbPath = join(tempDir, 'bit-parity', 'raglite-sqlite-v1.sqlite')
    const dimensions = 12
    const active: RagliteRevisionRef[] = []
    const vectorsByPath = new Map<string, readonly (readonly number[])[]>()

    const makeIrrationalVector = (seed: number): number[] =>
      Array.from({ length: dimensions }, (_, d) => Math.sin((seed + 1) * (d + 1.37)) + 0.15 * Math.cos(seed * 0.73 + d))

    // Seed 14 initial multi-chunk documents.
    for (let i = 0; i < 14; i++) {
      const doc = makeDoc(`corpus-${i}`, 'v1', [
        { section: `Section ${i}`, text: `policy clause ${i} travel allowance reimbursement rules` },
        { section: `Appendix ${i}`, text: `supplementary note ${i} typhoon reschedule exception` },
      ])
      const v0 = makeIrrationalVector(i * 3 + 1)
      const v1 = makeIrrationalVector(i * 3 + 2)
      const v2 = makeIrrationalVector(i * 3 + 3)
      const segments: readonly RagliteEncodedSegment[] = [
        { chunkIndex: 0, segmentIndex: 0, vector: v0 },
        { chunkIndex: 0, segmentIndex: 1, vector: v1 },
        { chunkIndex: 1, segmentIndex: 0, vector: v2 },
      ]
      executeRagliteReplace({ dbPath, source: doc, vectorModel: 'parity-model', segments })
      active.push({ path: doc.path, sha256: doc.sha256 })
      vectorsByPath.set(doc.path, [v0, v1, v2])
    }

    const queryVectorA = makeIrrationalVector(42)
    const queryVectorB = makeIrrationalVector(99)

    // Warm the cache once.
    executeRagliteSearch({
      dbPath,
      query: 'travel allowance',
      active,
      limit: 10,
      embedding: { modelKey: 'parity-model', vector: queryVectorA },
    })
    expect(getRagliteVectorCacheStats(dbPath).fullLoads).toBe(1)

    // Incremental upsert of 2 brand-new docs.
    for (let j = 14; j < 16; j++) {
      const doc = makeDoc(`corpus-${j}`, 'v1', [
        { section: `Section ${j}`, text: `new policy clause ${j} travel allowance limits` },
      ])
      const v0 = makeIrrationalVector(j * 5 + 7)
      const v1 = makeIrrationalVector(j * 5 + 11)
      executeRagliteReplace({
        dbPath,
        source: doc,
        vectorModel: 'parity-model',
        segments: [
          { chunkIndex: 0, segmentIndex: 0, vector: v0 },
          { chunkIndex: 0, segmentIndex: 1, vector: v1 },
        ],
      })
      active.push({ path: doc.path, sha256: doc.sha256 })
      vectorsByPath.set(doc.path, [v0, v1])
    }

    // Incremental in-place replace of doc 2 (same chunks, new vectors) and doc 5 (changed chunks & segment count).
    const rev2 = active[2]
    const rev5 = active[5]
    const rev8 = active[8]
    const rev11 = active[11]
    if (rev2 === undefined || rev5 === undefined || rev8 === undefined || rev11 === undefined) {
      throw new Error('Expected seeded revisions to exist')
    }

    const newVec2 = makeIrrationalVector(777)
    executeRagliteReplace({
      dbPath,
      source: {
        ...rev2,
        format: 'text',
        chunks: [
          { section: 'Section 2', text: 'policy clause 2 travel allowance reimbursement rules' },
          { section: 'Appendix 2', text: 'supplementary note 2 typhoon reschedule exception' },
        ],
      },
      vectorModel: 'parity-model',
      segments: [{ chunkIndex: 0, segmentIndex: 0, vector: newVec2 }],
    })
    vectorsByPath.set(rev2.path, [newVec2])

    const newVec5a = makeIrrationalVector(888)
    const newVec5b = makeIrrationalVector(889)
    executeRagliteReplace({
      dbPath,
      source: {
        ...rev5,
        format: 'text',
        chunks: [{ section: 'Revised 5', text: 'revised travel allowance exception clause 5' }],
      },
      vectorModel: 'parity-model',
      segments: [
        { chunkIndex: 0, segmentIndex: 0, vector: newVec5a },
        { chunkIndex: 0, segmentIndex: 1, vector: newVec5b },
      ],
    })
    vectorsByPath.set(rev5.path, [newVec5a, newVec5b])

    // Incremental removal of 2 docs (doc 8 and doc 11).
    executeRagliteRemove({ dbPath, path: rev8.path, sha256: rev8.sha256 })
    executeRagliteRemove({ dbPath, path: rev11.path, sha256: rev11.sha256 })
    vectorsByPath.delete(rev8.path)
    vectorsByPath.delete(rev11.path)
    const remainingActive = active.filter(rev => rev.path !== rev8.path && rev.path !== rev11.path)

    // Still ZERO extra full loads after all incremental upserts, replaces, and deletes!
    expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({
      fullLoads: 1,
      incrementalUpdates: 4,
      incrementalRemovals: 2,
      fullInvalidations: 0,
    })

    // Run both vector-only and hybrid searches on the incrementally patched warm cache.
    const warmVectorOnly = executeRagliteSearch({
      dbPath,
      query: 'unmatched_token_parity_check',
      active: remainingActive,
      limit: 12,
      includeCandidates: true,
      embedding: { modelKey: 'parity-model', vector: queryVectorA },
    })
    const warmHybrid = executeRagliteSearch({
      dbPath,
      query: 'travel allowance exception',
      active: remainingActive,
      limit: 12,
      includeCandidates: true,
      embedding: { modelKey: 'parity-model', vector: queryVectorB },
    })
    expect(getRagliteVectorCacheStats(dbPath).fullLoads).toBe(1)

    // Verify top vector-only hit matches direct reference cosine scoring bit-for-bit.
    const expectedTopDoc = [...vectorsByPath.entries()]
      .map(([path, vecs]) => ({
        path,
        bestCosine: Math.max(...vecs.map(vec => referenceCosine(vec, queryVectorA))),
      }))
      .filter(item => item.bestCosine > 0)
      .sort((a, b) => b.bestCosine - a.bestCosine)[0]
    expect(expectedTopDoc).toBeDefined()
    expect(warmVectorOnly.hits[0]?.path).toBe(expectedTopDoc?.path)

    // Now force a full cold reload via invalidateRagliteVectorCache and verify bit-for-bit parity.
    invalidateRagliteVectorCache(dbPath)
    expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({
      entries: 0,
      totalBytes: 0,
      fullInvalidations: 1,
    })

    const coldVectorOnly = executeRagliteSearch({
      dbPath,
      query: 'unmatched_token_parity_check',
      active: remainingActive,
      limit: 12,
      includeCandidates: true,
      embedding: { modelKey: 'parity-model', vector: queryVectorA },
    })
    const coldHybrid = executeRagliteSearch({
      dbPath,
      query: 'travel allowance exception',
      active: remainingActive,
      limit: 12,
      includeCandidates: true,
      embedding: { modelKey: 'parity-model', vector: queryVectorB },
    })
    expect(getRagliteVectorCacheStats(dbPath).fullLoads).toBe(2)

    expect(warmVectorOnly).toEqual(coldVectorOnly)
    expect(warmHybrid).toEqual(coldHybrid)
  })

  it('safely resets the cache when embedding model or vector dimensions change', () => {
    const dbPath = join(tempDir, 'model-dim-reset', 'raglite-sqlite-v1.sqlite')
    const doc1 = makeDoc('doc-1', 'v1', [{ text: 'first specification' }])
    const doc2 = makeDoc('doc-2', 'v1', [{ text: 'second specification' }])
    const doc3 = makeDoc('doc-3', 'v1', [{ text: 'third specification' }])

    for (const [idx, doc] of [doc1, doc2, doc3].entries()) {
      executeRagliteReplace({
        dbPath,
        source: doc,
        vectorModel: 'model-alpha',
        segments: [{ chunkIndex: 0, segmentIndex: 0, vector: makeBasisVector(4, idx, 0) }],
      })
    }

    // Warm cache with (model-alpha, dim 4).
    executeRagliteSearch({
      dbPath,
      query: 'unmatched_probe',
      active: [doc1, doc2, doc3],
      limit: 3,
      embedding: { modelKey: 'model-alpha', vector: [1, 0, 0, 0] },
    })
    expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({
      entries: 1,
      docCount: 3,
      vectorCount: 3,
      totalBytes: 3 * 4 * 4,
      fullLoads: 1,
      fullInvalidations: 0,
    })

    // Case 1: Embedding model changes from model-alpha -> model-beta (same dim 4). Cache must reset!
    executeRagliteReplace({
      dbPath,
      source: doc1,
      vectorModel: 'model-beta',
      segments: [{ chunkIndex: 0, segmentIndex: 0, vector: [0, 0, 0, 1] }],
    })
    expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({
      entries: 0,
      docCount: 0,
      vectorCount: 0,
      totalBytes: 0,
      fullInvalidations: 1,
    })

    const betaSearch = executeRagliteSearch({
      dbPath,
      query: 'unmatched_probe',
      active: [doc1, doc2, doc3],
      limit: 3,
      embedding: { modelKey: 'model-beta', vector: [0, 0, 0, 1] },
    })
    expect(betaSearch.hits.map(hit => hit.path)).toEqual([doc1.path])
    expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({
      entries: 1,
      docCount: 1,
      vectorCount: 1,
      totalBytes: 4 * 4,
      fullLoads: 2,
    })

    // Adding a second doc with the SAME new model (model-beta, dim 4) patches incrementally!
    executeRagliteReplace({
      dbPath,
      source: doc2,
      vectorModel: 'model-beta',
      segments: [{ chunkIndex: 0, segmentIndex: 0, vector: [0, 0, 1, 0] }],
    })
    expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({
      entries: 1,
      docCount: 2,
      vectorCount: 2,
      totalBytes: 2 * 4 * 4,
      fullLoads: 2,
      incrementalUpdates: 1,
      fullInvalidations: 1,
    })

    // Case 2: Vector dimensions change under the SAME model name (dim 4 -> dim 8). Cache must reset!
    executeRagliteReplace({
      dbPath,
      source: doc1,
      vectorModel: 'model-beta',
      segments: [{ chunkIndex: 0, segmentIndex: 0, vector: [0, 0, 0, 0, 0, 0, 1, 0] }],
    })
    expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({
      entries: 0,
      docCount: 0,
      vectorCount: 0,
      totalBytes: 0,
      fullInvalidations: 2,
    })

    const dim8Search = executeRagliteSearch({
      dbPath,
      query: 'unmatched_probe',
      active: [doc1, doc2, doc3],
      limit: 3,
      embedding: { modelKey: 'model-beta', vector: [0, 0, 0, 0, 0, 0, 1, 0] },
    })
    expect(dim8Search.hits.map(hit => hit.path)).toEqual([doc1.path])
    expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({
      entries: 1,
      docCount: 1,
      vectorCount: 1,
      totalBytes: 8 * 4,
      fullLoads: 3,
    })
  })

  it('evicts cached matrix cleanly if incremental growth exceeds MAX_VECTOR_CACHE_BYTES and falls back to streaming scan', () => {
    const dbPath = join(tempDir, 'cap-eviction', 'raglite-sqlite-v1.sqlite')
    const dimensions = 4096 // 16 KB per vector; 2048 vectors = 32 MB exactly.
    const unitVector = Array.from({ length: dimensions }, (_, d) => (d === 0 ? 1 : 0))
    const altVector = Array.from({ length: dimensions }, (_, d) => (d === 1 ? 1 : 0))

    const docLargeA = makeDoc('large-a', 'v1', [{ text: 'large matrix fixture a' }])
    executeRagliteReplace({
      dbPath,
      source: docLargeA,
      vectorModel: 'huge-4k',
      segments: Array.from({ length: 1_900 }, (_, segmentIndex) => ({
        chunkIndex: 0,
        segmentIndex,
        vector: unitVector,
      })),
    })

    // 1900 * 4096 * 4 = 31,129,600 bytes (< 32 MiB) -> cached.
    executeRagliteSearch({
      dbPath,
      query: 'unmatched_probe',
      active: [docLargeA],
      limit: 1,
      embedding: { modelKey: 'huge-4k', vector: unitVector },
    })
    expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({
      entries: 1,
      docCount: 1,
      vectorCount: 1_900,
      totalBytes: 1_900 * dimensions * 4,
      fullLoads: 1,
    })

    // Adding 200 more 4096-dim vectors pushes total to 2100 * 16 KB = 34,406,400 bytes (> 32 MiB).
    const docLargeB = makeDoc('large-b', 'v1', [{ text: 'large matrix fixture b' }])
    executeRagliteReplace({
      dbPath,
      source: docLargeB,
      vectorModel: 'huge-4k',
      segments: Array.from({ length: 200 }, (_, segmentIndex) => ({
        chunkIndex: 0,
        segmentIndex,
        vector: altVector,
      })),
    })
    expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({
      entries: 0,
      docCount: 0,
      vectorCount: 0,
      totalBytes: 0,
      fullInvalidations: 1,
    })

    // Streaming fallback still returns accurate dense results without exceeding MAX_VECTOR_CACHE_BYTES.
    const streamed = executeRagliteSearch({
      dbPath,
      query: 'unmatched_probe',
      active: [docLargeA, docLargeB],
      limit: 2,
      embedding: { modelKey: 'huge-4k', vector: altVector },
    })
    expect(streamed.retrievalMode).toBe('vector')
    expect(streamed.hits.map(hit => hit.path)).toEqual([docLargeB.path])
    expect(getRagliteVectorCacheStats(dbPath).totalBytes).toBe(0)
  })

  it('survives cooperative abort on cached statements and releases all Windows SQLite file handles cleanly on close', async () => {
    const isolatedDir = await mkdtemp(join(tmpdir(), 'raglite-win-close-'))
    const dbPath = join(isolatedDir, 'raglite-sqlite-v1.sqlite')
    const doc = makeDoc('win-lock-doc', 'v1', [{ text: 'windows sqlite handle release test' }])
    const segments = Array.from({ length: 600 }, (_, segmentIndex) => ({
      chunkIndex: 0,
      segmentIndex,
      vector: [1, segmentIndex % 5, 0, 0],
    }))

    executeRagliteReplace({
      dbPath,
      source: doc,
      vectorModel: 'win-model',
      segments,
    })

    // Cooperative abort mid-iterate() during cold load must reset the cached StatementSync cursor cleanly.
    const midIterateCancel = new SharedArrayBuffer(4)
    const iterateSpy = vi.spyOn(StatementSync.prototype, 'iterate')
    iterateSpy.mockImplementationOnce(function (this: StatementSync, ...args) {
      iterateSpy.mockRestore()
      const iter = this.iterate(...args)
      let yielded = 0
      const wrapped: NodeJS.Iterator<Record<string, null | number | bigint | string | NodeJS.NonSharedUint8Array>> = {
        next() {
          yielded += 1
          if (yielded === 513) {
            Atomics.store(new Int32Array(midIterateCancel), 0, 1)
          }
          return iter.next()
        },
        return(value?: unknown) {
          return iter.return !== undefined ? iter.return(value) : { done: true, value: undefined }
        },
        [Symbol.iterator]() {
          return this
        },
      }
      return wrapped
    })
    try {
      expect(() => executeRagliteSearch({
        dbPath,
        query: 'handle release',
        active: [doc],
        limit: 2,
        embedding: { modelKey: 'win-model', vector: [1, 0, 0, 0] },
        cancelBuffer: midIterateCancel,
      })).toThrow(WorkerTaskAbortedError)
    } finally {
      iterateSpy.mockRestore()
    }

    // Reusing the SAME cached StatementSync after mid-iterate abort must load cleanly and populate cache.
    const initial = executeRagliteSearch({
      dbPath,
      query: 'handle release',
      active: [doc],
      limit: 2,
      embedding: { modelKey: 'win-model', vector: [1, 0, 0, 0] },
    })
    expect(initial.hits).toHaveLength(1)
    expect(getRagliteVectorCacheStats(dbPath).preparedStatements).toBeGreaterThan(0)
    expect(getRagliteVectorCacheStats(dbPath).fullLoads).toBe(1)

    // Cooperative abort on warm cache must not corrupt cached statements or drop the cache.
    const cancelBuffer = new SharedArrayBuffer(4)
    Atomics.store(new Int32Array(cancelBuffer), 0, 1)
    expect(() => executeRagliteSearch({
      dbPath,
      query: 'handle release',
      active: [doc],
      limit: 2,
      embedding: { modelKey: 'win-model', vector: [1, 0, 0, 0] },
      cancelBuffer,
    })).toThrow(WorkerTaskAbortedError)

    const recovered = executeRagliteSearch({
      dbPath,
      query: 'handle release',
      active: [doc],
      limit: 2,
      embedding: { modelKey: 'win-model', vector: [1, 0, 0, 0] },
    })
    expect(recovered.hits).toHaveLength(1)
    expect(getRagliteVectorCacheStats(dbPath).fullLoads).toBe(1)

    // Closing DB must clear statements & vector cache and release every file lock so rm() succeeds without EBUSY or force.
    closeRagliteDatabases(dbPath)
    expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({
      entries: 0,
      docCount: 0,
      vectorCount: 0,
      totalBytes: 0,
      preparedStatements: 0,
    })
    await expect(rm(isolatedDir, { recursive: true })).resolves.toBeUndefined()
  })

  it('never drops SQL fallback candidates when chunkCache evicts via 16MB FIFO or rejects a >16MB single chunk', () => {
    const dbPath = join(tempDir, 'chunk-cache-eviction', 'raglite-sqlite-v1.sqlite')
    // 200-char repeating word -> ~401-char hex token -> ~2,412 estimatedBytes per token; 2,000 tokens ≈ 4.8 MB/chunk.
    const fillerWord = 'k'.repeat(200)
    const mediumPad = `${fillerWord} `.repeat(2_000)
    const docs = Array.from({ length: 5 }, (_, idx) =>
      makeDoc(`fifo-doc-${idx}`, 'v1', [
        { section: `Sec ${idx}`, text: `needle_fifo_p1_alpha token_${idx} ${mediumPad}` },
      ]),
    )
    for (const doc of docs) {
      executeRagliteReplace({ dbPath, source: doc })
    }

    // 5 chunks * ~4.8MB ≈ 24MB > 16MB MAX_CHUNK_CACHE_BYTES:
    // ensureCorpusIndex aborts at ~3rd chunk (corpusOversized=true) and SQL fallback fetches remaining chunks,
    // triggering FIFO eviction in chunkCache; query-local Map must retain and score all 5 candidates.
    const fifoRes = executeRagliteSearch({
      dbPath,
      query: 'needle_fifo_p1_alpha',
      active: docs,
      limit: 10,
    })
    expect(fifoRes.hits.map(hit => hit.path).sort()).toEqual(docs.map(d => d.path).sort())

    // Single chunk > 16MB (7,500 * 2,412 ≈ 18.1 MB): storeChunkInCache refuses insertion completely,
    // yet query-local Map must still score and return it.
    const hugePad = `${fillerWord} `.repeat(7_500)
    const hugeDoc = makeDoc('oversize-single-doc', 'v1', [
      { section: 'Oversize', text: `zxq_oversize_uniq_beta ${hugePad}` },
    ])
    executeRagliteReplace({ dbPath, source: hugeDoc })
    const hugeRes = executeRagliteSearch({
      dbPath,
      query: 'zxq_oversize_uniq_beta',
      active: [...docs, hugeDoc],
      limit: 5,
    })
    expect(hugeRes.hits.map(hit => hit.path)).toEqual([hugeDoc.path])
  })

  it('aligns corpusIndex parent-section neighbor traversal direction (ASC LIMIT 1) with SQL fallback', () => {
    const smallDbPath = join(tempDir, 'parent-asc-corpus', 'raglite-sqlite-v1.sqlite')
    const oversizedDbPath = join(tempDir, 'parent-asc-sql', 'raglite-sqlite-v1.sqlite')
    const doc = makeDoc('hierarchy-doc', 'v1', [
      {
        section: 'Chapter 1',
        startLine: 1,
        endLine: 2,
        text: 'Intro earliest section chunk zero.',
      },
      {
        section: 'Chapter 1',
        startLine: 3,
        endLine: 4,
        text: 'Middle section chunk one.',
      },
      {
        section: 'Chapter 1 > Subsection A',
        startLine: 10,
        endLine: 11,
        text: 'Detail clause zxq_anchor_987.',
      },
    ])

    executeRagliteReplace({ dbPath: smallDbPath, source: doc })
    executeRagliteReplace({ dbPath: oversizedDbPath, source: doc })
    const fillerWord = 'z'.repeat(200)
    const hugeDoc = makeDoc('force-sql-fallback', 'v1', [
      { section: 'Filler', text: `unrelated_filler_token ${`${fillerWord} `.repeat(7_500)}` },
    ])
    executeRagliteReplace({ dbPath: oversizedDbPath, source: hugeDoc })

    const corpusRes = executeRagliteSearch({
      dbPath: smallDbPath,
      query: 'zxq_anchor_987',
      active: [doc],
      limit: 5,
    })
    const sqlRes = executeRagliteSearch({
      dbPath: oversizedDbPath,
      query: 'zxq_anchor_987',
      active: [doc, hugeDoc],
      limit: 5,
    })

    expect(corpusRes.supportingHits).toHaveLength(1)
    expect(corpusRes.supportingHits?.[0]?.snippet).toContain('Intro earliest section chunk zero.')
    expect(sqlRes.supportingHits).toEqual(corpusRes.supportingHits)
  })

  it('unifies SQLite handles, vector caches, and invalidation across different path casings on Windows', () => {
    const baseDbPath = join(tempDir, 'CaseCasingDir', 'RagLite-Index.sqlite')
    const flippedDbPath = process.platform === 'win32'
      ? join(tempDir.toLowerCase(), 'casecasingdir', 'raglite-index.sqlite')
      : baseDbPath
    if (process.platform === 'win32') {
      expect(baseDbPath).not.toBe(flippedDbPath)
      expect(canonicalDbPathKey(baseDbPath)).toBe(canonicalDbPathKey(flippedDbPath))
    }

    const doc = makeDoc('win-case-doc', 'v1', [
      { section: 'Intro', text: 'Windows path casing normalization prevents split RAGLite handles and caches.' },
    ])
    const dims = 8
    const vec = makeBasisVector(dims, 1)
    executeRagliteReplace({
      dbPath: baseDbPath,
      source: doc,
      vectorModel: 'case-model',
      segments: [{ chunkIndex: 0, segmentIndex: 0, vector: vec }],
    })

    // First search populates cache under baseDbPath
    const res1 = executeRagliteSearch({
      dbPath: baseDbPath,
      query: 'normalization',
      active: [doc],
      limit: 5,
      embedding: { modelKey: 'case-model', vector: vec },
    })
    expect(res1.hits).toHaveLength(1)
    expect(getRagliteVectorCacheStats(baseDbPath).fullLoads).toBe(1)

    // Second search via flipped casing MUST hit the same handle & vector cache (0 extra fullLoads, 1 cacheHit)
    const res2 = executeRagliteSearch({
      dbPath: flippedDbPath,
      query: 'normalization',
      active: [doc],
      limit: 5,
      embedding: { modelKey: 'case-model', vector: vec },
    })
    expect(res2.hits).toHaveLength(1)
    const statsFromFlipped = getRagliteVectorCacheStats(flippedDbPath)
    expect(statsFromFlipped).toMatchObject({
      entries: 1,
      docCount: 1,
      fullLoads: 1,
      cacheHits: 1,
      fullInvalidations: 0,
    })
    expect(statsFromFlipped.preparedStatements).toBeGreaterThan(0)

    // Remove via flipped casing updates the exact same cache entry
    executeRagliteRemove({ dbPath: flippedDbPath, path: doc.path, sha256: doc.sha256 })
    expect(getRagliteVectorCacheStats(baseDbPath)).toMatchObject({
      entries: 0,
      docCount: 0,
      incrementalRemovals: 1,
    })

    // Closing via flipped casing closes the handle opened under baseDbPath
    closeRagliteDatabases(flippedDbPath)
    expect(getRagliteVectorCacheStats(baseDbPath).preparedStatements).toBe(0)
  })

  it('Wave 3: skips out-of-range chunkIndex embeddings before INSERT and honors busy_timeout before schema header reads', async () => {
    const dbPath = join(tempDir, 'wave3-sqlite', 'raglite-sqlite-v1.sqlite')
    const doc = makeDoc('bounds', 'v1', [{ text: 'single valid chunk' }])
    executeRagliteReplace({
      dbPath,
      source: doc,
      vectorModel: 'embed-v1',
      segments: [
        { chunkIndex: -1, segmentIndex: 0, vector: [0, 1, 0, 0] },
        { chunkIndex: 1.5, segmentIndex: 0, vector: [0, 0, 1, 0] },
        { chunkIndex: 99, segmentIndex: 0, vector: [0, 0, 0, 1] },
        { chunkIndex: 0, segmentIndex: 0, vector: [1, 0, 0, 0] },
      ],
    })
    const inspect = new DatabaseSync(dbPath)
    try {
      const row = inspect.prepare('SELECT COUNT(*) AS count FROM raglite_embeddings').get() as { count: number }
      expect(row.count).toBe(1)
    } finally {
      inspect.close()
    }
    const search = executeRagliteSearch({
      dbPath,
      query: 'single',
      active: [doc],
      limit: 5,
      embedding: { modelKey: 'embed-v1', vector: [1, 0, 0, 0] },
    })
    expect(search.hits).toHaveLength(1)
    expect(getRagliteVectorCacheStats(dbPath).docCount).toBe(1)

    // Close cached handle so reopening runs ensureRagliteSchema while another connection holds EXCLUSIVE lock.
    closeRagliteDatabases(dbPath)
    let readyResolve: (() => void) | undefined
    const ready = new Promise<void>((resolve) => { readyResolve = resolve })
    const worker = new Worker(
      `const { parentPort, workerData } = require('node:worker_threads');
       import('node:sqlite').then(({ DatabaseSync }) => {
         const locker = new DatabaseSync(workerData.dbPath);
         locker.exec('BEGIN EXCLUSIVE;');
         parentPort.postMessage('locked');
         setTimeout(() => {
           locker.exec('COMMIT;');
           locker.close();
         }, 200);
       }).catch((err) => { parentPort.postMessage({ error: String(err) }); });`,
      { eval: true, workerData: { dbPath } },
    )
    const workerExit = new Promise<number>((resolve, reject) => {
      worker.once('exit', resolve)
      worker.once('error', reject)
    })
    worker.once('message', (msg) => {
      if (msg === 'locked') readyResolve?.()
    })
    try {
      await ready
      const status = executeRagliteCheckRevision({
        dbPath,
        path: doc.path,
        sha256: doc.sha256,
        vectorModel: 'embed-v1',
        expectedSegments: 1,
      })
      expect(status.hasChunks).toBe(true)
      expect(status.hasVectors).toBe(true)
    } finally {
      await workerExit
    }
  })
})
