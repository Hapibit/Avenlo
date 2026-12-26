import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  closeRagliteDatabases,
  dotProduct4Way,
  executeRagliteReplace,
  executeRagliteSearch,
  getRagliteVectorCacheStats,
  invalidateRagliteVectorCache,
  selectDiverseRagliteHits,
  TopKMinHeap,
  type RagliteChunkDiversityMeta,
  type RagliteEncodedSegment,
  type RagliteRevisionRef,
} from '../src/raglite/sqlite-index.ts'
import {
  collectCorpusLexicalHits,
  evaluateCorpusAndExpression,
  parseAndFtsExpr,
  type CorpusLexicalChunk,
} from '../src/raglite/corpus-and-expr.ts'
import type { KnowledgeChunk } from '../src/types.ts'

const VECTOR_MODEL = 'synthetic-256d-v1'
const VECTOR_DIM = 256

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function normalizeVector(values: number[]): number[] {
  let normSq = 0
  for (const value of values) {
    normSq += value * value
  }
  const norm = Math.sqrt(normSq)
  if (norm === 0) return values
  return values.map(value => value / norm)
}

function makeSeededVector(seed: number, dimensions: number, peakChannel?: number, peakWeight = 0): number[] {
  const vec = new Array<number>(dimensions)
  let state = (seed >>> 0) || 1
  for (let i = 0; i < dimensions; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    vec[i] = ((state / 0xffffffff) * 2 - 1) * 0.12
  }
  if (peakChannel !== undefined && peakChannel >= 0 && peakChannel < dimensions) {
    vec[peakChannel] = (vec[peakChannel] ?? 0) + peakWeight
  }
  return normalizeVector(vec)
}

function makeBasisVector(channel: number, dimensions: number): number[] {
  const vec = new Array<number>(dimensions).fill(0)
  vec[channel % dimensions] = 1
  return vec
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))
  return sorted[index] ?? 0
}

describe('RAGLite large-corpus vector engine and diversity ranking', () => {
  let tempDir: string
  let dbPath: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'avenlo-kb-large-corpus-'))
    dbPath = join(tempDir, 'raglite.sqlite')
  })

  afterEach(async () => {
    closeRagliteDatabases(dbPath)
    invalidateRagliteVectorCache(dbPath)
    vi.restoreAllMocks()
    await rm(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
  })

  it('keeps dotProduct4Way numerically equivalent to naive float32 dot product across odd and unrolled dimensions', () => {
    for (const dims of [1, 3, 4, 7, 15, 64, 256, 259]) {
      const offset = 5
      const matrix = new Float32Array(offset + dims + 3)
      const query = new Float32Array(dims)
      for (let i = 0; i < dims; i += 1) {
        matrix[offset + i] = Math.sin((i + 1) * 0.37)
        query[i] = Math.cos((i + 1) * 0.23)
      }
      let naive = 0
      for (let i = 0; i < dims; i += 1) {
        naive += (matrix[offset + i] ?? 0) * (query[i] ?? 0)
      }
      const actual = dotProduct4Way(matrix, offset, query, dims)
      expect(Math.abs(actual - naive)).toBeLessThan(1e-5)
    }

    const small = new Float32Array([1, 2, 3])
    expect(dotProduct4Way(small, -1, small, 3)).toBe(0)
    expect(dotProduct4Way(small, 1, small, 3)).toBe(0)
    expect(dotProduct4Way(small, 0, small, 0)).toBe(0)
  })

  it('keeps TopKMinHeap identical to full sort with deterministic tie-breaking and duplicate max-score deduplication', () => {
    const capacity = 12
    const heap = new TopKMinHeap(capacity)
    const exactBest = new Map<string, number>()

    const inputs: Array<readonly [string, number]> = [
      ['chunk-z', 0.5],
      ['chunk-a', 0.5],
      ['chunk-m', 0.5],
      ['chunk-neg', -0.2],
      ['chunk-zero', 0],
      ['chunk-nan', Number.NaN],
      ['chunk-inf', Number.POSITIVE_INFINITY],
    ]

    let state = 42
    for (let i = 0; i < 400; i += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      const id = `doc-${String(state % 90).padStart(3, '0')}`
      const quantizedScore = ((state >>> 16) % 25 + 1) / 25
      inputs.push([id, quantizedScore])
    }

    for (const [chunkId, score] of inputs) {
      heap.push(chunkId, score)
      if (score > 0 && Number.isFinite(score)) {
        const prev = exactBest.get(chunkId)
        if (prev === undefined || score > prev) {
          exactBest.set(chunkId, score)
        }
      }
    }

    const expected = [...exactBest.entries()]
      .map(([chunkId, score]) => ({ chunkId, score }))
      .sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId))
      .slice(0, capacity)

    expect(heap.toSortedDescending()).toEqual(expected)

    const merged = new TopKMinHeap(6)
    heap.drainInto(merged)
    expect(merged.toSortedDescending()).toEqual(expected.slice(0, 6))
  })

  it('blocks single-document spam in multi-doc retrieval while preserving single-doc exemption and same-doc MMR diversity', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const socketConnectSpy = vi.spyOn(net.Socket.prototype, 'connect')
    const topicDim = 12
    const queryVec = makeBasisVector(topicDim, VECTOR_DIM)

    const longChunks: KnowledgeChunk[] = []
    const longSegments: RagliteEncodedSegment[] = []
    for (let i = 0; i < 30; i += 1) {
      longChunks.push({
        section: `报销制度细则 第 ${i + 1} 条`,
        startLine: i * 4 + 1,
        endLine: i * 4 + 4,
        text: `标准报销审批额度与财务审批流程说明（常规条目 ${i + 1}）：员工差旅补贴标准与发票核验须经部门主管初审和财务复核。编号 STD-${String(i + 1).padStart(2, '0')}。`,
      })
      longSegments.push({
        chunkIndex: i,
        segmentIndex: 0,
        vector: makeSeededVector(1000 + i, VECTOR_DIM, topicDim, 2.2 - i * 0.01),
      })
    }

    const vipExceptionText =
      '重要例外条款（VIP 客户专项）：当涉及战略大客户紧急接待时，报销审批额度与财务审批流程豁免常规三日提前申请，允许事后 48 小时内由 VP 补签核销。'
    const overseasExceptionText =
      '海外突发例外条款：跨境差旅遇到航班熔断或使领馆应急改签，报销审批额度与财务审批流程自动上浮 150%，免除常规酒店星级上限校验。'
    const auditExceptionText =
      '专项审计例外条款：外部安全合规专项检查期间，报销审批额度与财务审批流程直通 CFO 绿色通道并在 24 小时内完成加急付款。'

    const longPath = '.avenlo/knowledge/mega-handbook.md'
    const vipPath = '.avenlo/knowledge/vip-exception.md'
    const overseasPath = '.avenlo/knowledge/overseas-exception.md'
    const auditPath = '.avenlo/knowledge/audit-exception.md'

    const longRev: RagliteRevisionRef = { path: longPath, sha256: sha256('mega-handbook-v1') }
    const vipRev: RagliteRevisionRef = { path: vipPath, sha256: sha256(vipExceptionText) }
    const overseasRev: RagliteRevisionRef = { path: overseasPath, sha256: sha256(overseasExceptionText) }
    const auditRev: RagliteRevisionRef = { path: auditPath, sha256: sha256(auditExceptionText) }

    executeRagliteReplace({
      dbPath,
      source: { ...longRev, format: 'text', chunks: longChunks },
      vectorModel: VECTOR_MODEL,
      segments: longSegments,
    })
    executeRagliteReplace({
      dbPath,
      source: {
        ...vipRev,
        format: 'text',
        chunks: [{ section: 'VIP 专项例外', startLine: 1, endLine: 3, text: vipExceptionText }],
      },
      vectorModel: VECTOR_MODEL,
      segments: [{ chunkIndex: 0, segmentIndex: 0, vector: makeSeededVector(2001, VECTOR_DIM, topicDim, 1.45) }],
    })
    executeRagliteReplace({
      dbPath,
      source: {
        ...overseasRev,
        format: 'text',
        chunks: [{ section: '海外突发例外', startLine: 1, endLine: 3, text: overseasExceptionText }],
      },
      vectorModel: VECTOR_MODEL,
      segments: [{ chunkIndex: 0, segmentIndex: 0, vector: makeSeededVector(2002, VECTOR_DIM, topicDim, 1.42) }],
    })
    executeRagliteReplace({
      dbPath,
      source: {
        ...auditRev,
        format: 'text',
        chunks: [{ section: '专项审计例外', startLine: 1, endLine: 3, text: auditExceptionText }],
      },
      vectorModel: VECTOR_MODEL,
      segments: [{ chunkIndex: 0, segmentIndex: 0, vector: makeSeededVector(2003, VECTOR_DIM, topicDim, 1.4) }],
    })

    const query = '报销审批额度 财务审批流程'

    // With 30-chunk spam handbook + 3 short exception docs, per-doc cap (3) strictly bounds spam at limit=6 and limit=5.
    const fourDocActive = [longRev, vipRev, overseasRev, auditRev]
    for (const limit of [6, 5]) {
      const cap = Math.max(2, Math.ceil(limit * 0.5))
      const lexical = executeRagliteSearch({ dbPath, query, active: fourDocActive, limit })
      expect(lexical.hits.length).toBe(limit)
      expect(lexical.hits.filter(hit => hit.path === longPath).length).toBeLessThanOrEqual(cap)
      expect(lexical.hits.some(hit => hit.path === vipPath)).toBe(true)
      expect(lexical.hits.some(hit => hit.path === overseasPath)).toBe(true)

      const hybrid = executeRagliteSearch({
        dbPath,
        query,
        active: fourDocActive,
        limit,
        embedding: { modelKey: VECTOR_MODEL, vector: queryVec },
      })
      expect(hybrid.retrievalMode).toBe('hybrid')
      expect(hybrid.hits.length).toBe(limit)
      expect(hybrid.hits.filter(hit => hit.path === longPath).length).toBeLessThanOrEqual(cap)
      expect(hybrid.hits.some(hit => hit.path === vipPath)).toBe(true)
      expect(hybrid.hits.some(hit => hit.path === overseasPath)).toBe(true)
    }

    // With 30-chunk spam handbook + 2 short exception docs (only 2 non-spam chunks total),
    // both short docs are still stably recalled in Top-6 and remaining slots cleanly backfill to 6.
    const threeDocActive = [longRev, vipRev, overseasRev]
    const threeDocHybrid = executeRagliteSearch({
      dbPath,
      query,
      active: threeDocActive,
      limit: 6,
      embedding: { modelKey: VECTOR_MODEL, vector: queryVec },
    })
    expect(threeDocHybrid.hits.length).toBe(6)
    expect(threeDocHybrid.hits.some(hit => hit.path === vipPath)).toBe(true)
    expect(threeDocHybrid.hits.some(hit => hit.path === overseasPath)).toBe(true)
    expect(threeDocHybrid.hits.filter(hit => hit.path === longPath).length).toBe(4)

    // Backfill guarantee: when only 1 short doc (1 chunk) + 1 long doc are active and limit=6,
    // no slots are wasted after exhausting the short doc.
    const twoDocBackfill = executeRagliteSearch({
      dbPath,
      query,
      active: [longRev, vipRev],
      limit: 6,
      embedding: { modelKey: VECTOR_MODEL, vector: queryVec },
    })
    expect(twoDocBackfill.hits.length).toBe(6)
    expect(twoDocBackfill.hits.some(hit => hit.path === vipPath)).toBe(true)

    // Single-document exemption: when searching only the long handbook, return all 6 slots.
    const singleDoc = executeRagliteSearch({
      dbPath,
      query,
      active: [longRev],
      limit: 6,
      embedding: { modelKey: VECTOR_MODEL, vector: queryVec },
    })
    expect(singleDoc.hits.length).toBe(6)
    expect(singleDoc.hits.every(hit => hit.path === longPath)).toBe(true)

    // Same-document Token Jaccard MMR: near-duplicate overlapping window (>80% Jaccard) is demoted below a distinct chunk.
    const meta = new Map<string, RagliteChunkDiversityMeta>([
      ['c1', { docId: 'doc-A', body: '分布式事务补偿机制在网关超时后自动触发幂等重试并记录审计流水' }],
      ['c2', { docId: 'doc-A', body: '分布式事务补偿机制在网关超时后自动触发幂等重试并记录审计流水信息' }],
      ['c3', { docId: 'doc-A', body: '熔断降级阈值配置与死信队列人工介入排障步骤清单' }],
    ])
    const diversified = selectDiverseRagliteHits(
      [
        { chunkId: 'c1', score: 0.95 },
        { chunkId: 'c2', score: 0.90 },
        { chunkId: 'c3', score: 0.78 },
      ],
      2,
      1,
      meta,
    )
    expect(diversified.map(item => item.chunkId)).toEqual(['c1', 'c3'])
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(socketConnectSpy).not.toHaveBeenCalled()
  })

  it('maintains 100% Recall@5, determinism, cancellation safety, and <40ms steady-state p95 across 10,000 dense 256-dim chunks', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const socketConnectSpy = vi.spyOn(net.Socket.prototype, 'connect')
    const docCount = 50
    const chunksPerDoc = 200
    const totalChunks = docCount * chunksPerDoc
    const active: RagliteRevisionRef[] = []

    interface TargetQuery {
      readonly docPath: string
      readonly needleToken: string
      readonly query: string
      readonly queryVector: number[]
    }

    const targets: TargetQuery[] = []

    for (let docIdx = 0; docIdx < docCount; docIdx += 1) {
      const docPath = `.avenlo/knowledge/corpus-doc-${String(docIdx).padStart(2, '0')}.md`
      const chunks: KnowledgeChunk[] = []
      const segments: RagliteEncodedSegment[] = []
      const hasTarget = docIdx < 25
      const targetChunkOrdinal = (docIdx * 7 + 31) % chunksPerDoc
      const targetChannel = docIdx * 9 + 3
      const needleToken = `XK_TARGET_${String(docIdx).padStart(2, '0')}`

      for (let chunkIdx = 0; chunkIdx < chunksPerDoc; chunkIdx += 1) {
        const isTarget = hasTarget && chunkIdx === targetChunkOrdinal
        if (isTarget) {
          chunks.push({
            section: `Subsystem ${docIdx} Spec`,
            startLine: chunkIdx * 3 + 1,
            endLine: chunkIdx * 3 + 3,
            text: `Authoritative production invariant ${needleToken}: partition rebalance quorum requires monotonic epoch token validation before committing WAL checkpoint.`,
          })
          segments.push({
            chunkIndex: chunkIdx,
            segmentIndex: 0,
            vector: makeSeededVector(900_000 + docIdx, VECTOR_DIM, targetChannel, 4.5),
          })
        } else {
          const backgroundChannel = (docIdx * 5 + chunkIdx) % VECTOR_DIM
          const safeChannel = backgroundChannel === targetChannel ? (backgroundChannel + 1) % VECTOR_DIM : backgroundChannel
          chunks.push({
            section: `Archive Section ${chunkIdx % 10}`,
            startLine: chunkIdx * 3 + 1,
            endLine: chunkIdx * 3 + 3,
            text: `Routine operational telemetry log entry doc=${docIdx} block=${chunkIdx}: steady-state worker heartbeat and periodic compaction sweep completed without anomaly.`,
          })
          segments.push({
            chunkIndex: chunkIdx,
            segmentIndex: 0,
            vector: makeSeededVector(docIdx * 10_000 + chunkIdx + 1, VECTOR_DIM, safeChannel, 0.35),
          })
        }
      }

      const rev: RagliteRevisionRef = {
        path: docPath,
        sha256: sha256(`corpus-doc-${docIdx}-v1`),
      }
      active.push(rev)

      const committed = executeRagliteReplace({
        dbPath,
        source: { ...rev, format: 'text', chunks },
        vectorModel: VECTOR_MODEL,
        segments,
      })
      expect(committed.committedVectors).toBe(true)

      if (hasTarget) {
        targets.push({
          docPath,
          needleToken,
          query: `production invariant ${needleToken} epoch WAL checkpoint`,
          queryVector: makeBasisVector(targetChannel, VECTOR_DIM),
        })
      }
    }

    expect(active.length * chunksPerDoc).toBe(totalChunks)

    // Warm up resident SQLite connection + contiguous Float32Array vector matrix cache.
    const warmup = executeRagliteSearch({
      dbPath,
      query: 'warmup routine heartbeat',
      active,
      limit: 5,
      embedding: { modelKey: VECTOR_MODEL, vector: makeBasisVector(0, VECTOR_DIM) },
    })
    expect(warmup.retrievalMode).toBe('hybrid')

    const statsBefore = getRagliteVectorCacheStats(dbPath)
    expect(statsBefore.entries).toBeGreaterThanOrEqual(1)
    expect(statsBefore.totalBytes).toBeGreaterThanOrEqual(totalChunks * VECTOR_DIM * 4)

    const latenciesMs: number[] = []
    let recall1Hits = 0
    let recall5Hits = 0
    let mrr5Sum = 0

    for (const target of targets) {
      const startedAt = performance.now()
      const result = executeRagliteSearch({
        dbPath,
        query: target.query,
        active,
        limit: 5,
        embedding: { modelKey: VECTOR_MODEL, vector: target.queryVector },
      })
      latenciesMs.push(performance.now() - startedAt)

      expect(result.retrievalMode).toBe('hybrid')
      const rankIdx = result.hits.findIndex(
        hit => hit.path === target.docPath && hit.snippet.includes(target.needleToken),
      )
      expect(rankIdx).toBeGreaterThanOrEqual(0)
      if (rankIdx === 0) recall1Hits += 1
      if (rankIdx >= 0 && rankIdx < 5) {
        recall5Hits += 1
        mrr5Sum += 1 / (rankIdx + 1)
      }
    }

    const statsAfter = getRagliteVectorCacheStats(dbPath)
    expect(statsAfter.cacheHits).toBeGreaterThan(statsBefore.cacheHits)

    // Determinism across repeated runs
    const sample = targets[0]!
    const runA = executeRagliteSearch({
      dbPath,
      query: sample.query,
      active,
      limit: 5,
      embedding: { modelKey: VECTOR_MODEL, vector: sample.queryVector },
    })
    const runB = executeRagliteSearch({
      dbPath,
      query: sample.query,
      active,
      limit: 5,
      embedding: { modelKey: VECTOR_MODEL, vector: sample.queryVector },
    })
    expect(runA.hits).toEqual(runB.hits)

    // Cancellation token must abort cleanly
    const cancelBuffer = new SharedArrayBuffer(4)
    const cancelView = new Int32Array(cancelBuffer)
    Atomics.store(cancelView, 0, 1)
    expect(() =>
      executeRagliteSearch({
        dbPath,
        query: sample.query,
        active,
        limit: 5,
        embedding: { modelKey: VECTOR_MODEL, vector: sample.queryVector },
        cancelBuffer,
      }),
    ).toThrow(/已取消|aborted|cancel/i)

    const p50Ms = Number(percentile(latenciesMs, 0.5).toFixed(3))
    const p95Ms = Number(percentile(latenciesMs, 0.95).toFixed(3))
    const recall1 = Number((recall1Hits / targets.length).toFixed(4))
    const recall5 = Number((recall5Hits / targets.length).toFixed(4))
    const mrr5 = Number((mrr5Sum / targets.length).toFixed(4))

    console.info(
      '[LARGE_CORPUS_METRICS] ' + JSON.stringify({
        totalChunks,
        dimensions: VECTOR_DIM,
        queries: targets.length,
        recall1,
        recall5,
        mrr5,
        p50Ms,
        p95Ms,
        cacheEntries: statsAfter.entries,
        cacheHits: statsAfter.cacheHits,
        cacheBytes: statsAfter.totalBytes,
      }),
    )

    expect(recall5).toBe(1)
    expect(recall1).toBe(1)
    expect(mrr5).toBe(1)
    expect(p95Ms).toBeLessThan(40)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(socketConnectSpy).not.toHaveBeenCalled()
  }, 60_000)

  it('does not skip SQL fallback Tier-2 recall when a single spam doc saturates >16 AND hits', () => {
    const fillerPath = '.avenlo/knowledge/background-padding.md'
    const spamPath = '.avenlo/knowledge/spam-and-hits.md'
    const tier2Path = '.avenlo/knowledge/tier2-only-target.md'

    // Exceed MAX_LEXICAL_CORPUS_CHUNKS (4096) so executeRagliteSearch takes the SQL FTS fallback branch.
    const fillerChunks: KnowledgeChunk[] = Array.from({ length: 4100 }, (_, index) => ({
      section: `Filler ${Math.floor(index / 100)}`,
      startLine: index + 1,
      endLine: index + 1,
      text: `Background archive block ${index} for steady corpus size verification.`,
    }))
    const spamChunks: KnowledgeChunk[] = Array.from({ length: 24 }, (_, index) => ({
      section: `Spam Clause ${index + 1}`,
      startLine: index + 1,
      endLine: index + 1,
      text: `Repeated alpha_beta gamma specification notice item ${index + 1}.`,
    }))
    const tier2Chunks: KnowledgeChunk[] = [
      {
        section: 'Tier2 Subpart Target',
        startLine: 1,
        endLine: 3,
        text: 'Authoritative alpha fallback procedure for degraded transport recovery.',
      },
    ]

    const fillerRev: RagliteRevisionRef = { path: fillerPath, sha256: sha256('sql-fallback-filler') }
    const spamRev: RagliteRevisionRef = { path: spamPath, sha256: sha256('sql-fallback-spam') }
    const tier2Rev: RagliteRevisionRef = { path: tier2Path, sha256: sha256('sql-fallback-tier2') }

    executeRagliteReplace({
      dbPath,
      source: { ...fillerRev, format: 'text', chunks: fillerChunks },
    })
    executeRagliteReplace({
      dbPath,
      source: { ...spamRev, format: 'text', chunks: spamChunks },
    })
    executeRagliteReplace({
      dbPath,
      source: { ...tier2Rev, format: 'text', chunks: tier2Chunks },
    })

    const result = executeRagliteSearch({
      dbPath,
      query: 'alpha_beta gamma',
      active: [spamRev, tier2Rev],
      limit: 6,
    })

    expect(result.retrievalMode).toBe('lexical')
    expect(result.hits.length).toBe(6)
    expect(result.hits.some(hit => hit.path === tier2Path && hit.snippet.includes('alpha fallback procedure'))).toBe(true)
  })

  it('evaluates andFtsExpr AST accurately and applies Tier-2 cutoff/per-doc guard in <=4096-chunk corpusIndex', () => {
    expect(parseAndFtsExpr('')).toBeUndefined()
    expect(parseAndFtsExpr('AND t_alpha')).toBeUndefined()
    expect(parseAndFtsExpr('(t_alpha AND')).toBeUndefined()

    interface MockChunk {
      readonly id: string
      readonly active: boolean
      readonly tokens: ReadonlySet<string>
    }
    const c1: MockChunk = { id: 'c1', active: true, tokens: new Set(['t_alpha', 't_gamma']) }
    const c2: MockChunk = { id: 'c2', active: false, tokens: new Set(['t_beta', 't_gamma']) }
    const c3: MockChunk = { id: 'c3', active: true, tokens: new Set(['t_beta']) }
    const postings = new Map<string, readonly MockChunk[]>([
      ['t_alpha', [c1]],
      ['t_beta', [c2, c3]],
      ['t_gamma', [c1, c2]],
    ])
    const evaluated = evaluateCorpusAndExpression(
      '(t_alpha OR t_beta) AND t_gamma',
      postings,
      chunk => chunk.active,
      (chunk, tok) => chunk.tokens.has(tok),
    )
    expect(evaluated.matches.map(chunk => chunk.id)).toEqual(['c1'])
    expect(evaluated.terms.toSorted()).toEqual(['t_alpha', 't_beta', 't_gamma'])

    // Direct collectCorpusLexicalHits verification: evaluates andFtsExpr FIRST, populates exact andHitCount,
    // seeds AND hits before Tier-1 noise, and stops before scanning Tier-2 when andHitCount >= 16.
    const seededChunks: CorpusLexicalChunk[] = Array.from({ length: 16 }, (_, index) => ({
      rid: 1000 + index,
      row: { docId: `doc-and-${index}` },
      pathStats: { dl: 0, tf: new Map() },
      sectionStats: { dl: 0, tf: new Map() },
      bodyStats: { dl: 2, tf: new Map([['t_alpha', 1], ['t_beta', 1]]) },
    }))
    const tier2NoiseChunk: CorpusLexicalChunk = {
      rid: 2000,
      row: { docId: 'doc-tier2-noise' },
      pathStats: { dl: 0, tf: new Map() },
      sectionStats: { dl: 0, tf: new Map() },
      bodyStats: { dl: 2, tf: new Map([['t_subword', 1]]) },
    }
    const noiseSingleTermChunks: CorpusLexicalChunk[] = Array.from({ length: 260 }, (_, index) => ({
      rid: 100 + index,
      row: { docId: `doc-noise-${index}` },
      pathStats: { dl: 0, tf: new Map() },
      sectionStats: { dl: 0, tf: new Map() },
      bodyStats: { dl: 1, tf: new Map([['t_alpha', 1]]) },
    }))
    const corpusPostings = new Map<string, readonly CorpusLexicalChunk[]>([
      ['t_alpha', [...noiseSingleTermChunks, ...seededChunks]],
      ['t_beta', seededChunks],
      ['t_subword', [tier2NoiseChunk]],
    ])
    const byRid = new Map<number, CorpusLexicalChunk>(
      [...noiseSingleTermChunks, ...seededChunks, tier2NoiseChunk].map(chunk => [chunk.rid, chunk]),
    )
    const recordedOrder: number[] = []
    const ftsHits: Array<{ readonly rid: number; readonly ftsBm25: number }> = []
    let capturedAndHitCount = -1
    const collected = collectCorpusLexicalHits({
      corpusIndex: { totalChunks: byRid.size, avgTotalDl: 2, postings: corpusPostings },
      chunkByRid: byRid,
      allDocsActive: true,
      activeDocIds: new Set(),
      andFtsExpr: 't_alpha AND t_beta',
      tier1Keys: ['t_alpha', 't_beta'],
      tier2Keys: ['t_subword'],
      tier1Limit: 256,
      recordFtsHit: (rid, ftsBm25) => {
        if (!recordedOrder.includes(rid)) {
          recordedOrder.push(rid)
          ftsHits.push({ rid, ftsBm25 })
        }
      },
      setAndHitCount: (count) => { capturedAndHitCount = count },
      shouldScanTier2: () => capturedAndHitCount < 16,
      ftsHits,
    })
    expect(capturedAndHitCount).toBe(16)
    expect(recordedOrder.slice(0, 16)).toEqual(seededChunks.map(chunk => chunk.rid))
    expect(recordedOrder).not.toContain(tier2NoiseChunk.rid)
    expect(collected).toHaveLength(256)
    for (const chunk of seededChunks) {
      expect(collected.slice(0, 16).some(hit => hit.rid === chunk.rid)).toBe(true)
    }

    // 1) Multi-doc >=16 AND hits within <=4096 corpusIndex trigger Tier-2 cutoff just like SQL FTS5.
    const multiDocTargetRevs: RagliteRevisionRef[] = []
    for (let index = 0; index < 16; index += 1) {
      const docPath = `.avenlo/knowledge/and-cutoff-${index}.md`
      const rev: RagliteRevisionRef = { path: docPath, sha256: sha256(`and-cutoff-${index}`) }
      multiDocTargetRevs.push(rev)
      executeRagliteReplace({
        dbPath,
        source: {
          ...rev,
          format: 'text',
          chunks: [{
            section: `Spec ${index}`,
            startLine: 1,
            endLine: 2,
            text: `Authoritative alpha_beta gamma clause number ${index}.`,
          }],
        },
      })
    }
    const tier2OnlyPath = '.avenlo/knowledge/inmem-tier2-only.md'
    const tier2OnlyRev: RagliteRevisionRef = { path: tier2OnlyPath, sha256: sha256('inmem-tier2-only') }
    executeRagliteReplace({
      dbPath,
      source: {
        ...tier2OnlyRev,
        format: 'text',
        chunks: [{
          section: 'Fallback Only',
          startLine: 1,
          endLine: 2,
          text: 'General alpha fallback notice for degraded transport recovery.',
        }],
      },
    })

    const cutoffResult = executeRagliteSearch({
      dbPath,
      query: 'alpha_beta gamma',
      active: [...multiDocTargetRevs, tier2OnlyRev],
      limit: 6,
    })
    expect(cutoffResult.retrievalMode).toBe('lexical')
    expect(cutoffResult.hits.length).toBe(6)
    expect(cutoffResult.hits.every(hit => hit.path !== tier2OnlyPath)).toBe(true)

    // 2) Single-doc >16 AND spam within <=4096 corpusIndex still scans Tier-2 via per-doc cap.
    const singleSpamPath = '.avenlo/knowledge/inmem-single-spam.md'
    const singleSpamRev: RagliteRevisionRef = { path: singleSpamPath, sha256: sha256('inmem-single-spam') }
    executeRagliteReplace({
      dbPath,
      source: {
        ...singleSpamRev,
        format: 'text',
        chunks: Array.from({ length: 24 }, (_, index) => ({
          section: `Spam ${index + 1}`,
          startLine: index + 1,
          endLine: index + 1,
          text: `Repeated alpha_beta gamma compliance item ${index + 1}.`,
        })),
      },
    })
    const singleSpamResult = executeRagliteSearch({
      dbPath,
      query: 'alpha_beta gamma',
      active: [singleSpamRev, tier2OnlyRev],
      limit: 6,
    })
    expect(singleSpamResult.retrievalMode).toBe('lexical')
    expect(singleSpamResult.hits.some(hit => hit.path === tier2OnlyPath)).toBe(true)
  })
})
