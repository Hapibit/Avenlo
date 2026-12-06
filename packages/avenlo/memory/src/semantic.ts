/**
 * 移植 slow-stack/mneme d9947ec 的 service.js:523、838–880 和
 * vector-index.js 指纹/维度/失效语义。Copyright (c) 2026 Modusensus, MIT；
 * 完整许可见 THIRD_PARTY_NOTICES.md。
 */
import { EMBEDDING_BATCH_LIMIT, embedTextsDetailed, type EmbeddingConfig } from './embedding.ts'
import type { VectorCacheLike } from './vector-cache.ts'

/** 已由调用方筛选范围和有效性的记忆快照；revision 必须随正文变更。 */
export interface SemanticCandidate { id: string; revision: string; text: string }
/** embedded/missing 只统计本次仍可见的候选；complete 表示候选索引覆盖完整。 */
export interface SemanticRecall {
  mode: 'hybrid' | 'hybrid-partial' | 'keyword'
  reason?: string
  ids: string[]
  /** 纯向量通道命中排序（不含词法重复计分，供部分云端授权场景执行单次通道归一化 RRF）。 */
  vectorIds?: string[]
  embedded: number
  missing: number
  complete: boolean
}

/** Batch metadata passed from {@link SemanticIndex.recall} so scope guards align 1-to-1 with batch items. */
export interface SemanticBatchMeta {
  /** Embedding batch purpose distinguishing candidate indexing from query vectorization. */
  readonly purpose: 'candidates' | 'query'
  /** Candidate IDs ordered identically to the `texts` batch when `purpose === 'candidates'`. */
  readonly candidateIds?: readonly string[]
}

/** 向量召回最低余弦相似度阈值；低于此阈值的条目的向量不参与 RRF 排序。 */
export const MIN_COSINE_SIMILARITY = 0.25

interface RecallOptions {
  fingerprint: string
  embed?: (text: string, signal: AbortSignal) => Promise<number[]>
  embedBatch?: (texts: readonly string[], signal: AbortSignal, meta?: SemanticBatchMeta) => Promise<number[][]>
  embeddingConfig?: EmbeddingConfig
  limit: number
  keywordIds: readonly string[]
  signal: AbortSignal
  isCurrent: (id: string, revision: string) => boolean
  readOnly?: boolean
  maxNewEmbeddings?: number
  minSimilarity?: number
  includeVectorIds?: boolean
}

interface Entry { revision: string; fingerprint: string; vector: number[]; persisted: boolean }
interface Pending { revision: string; valid: boolean }

function validVector(vector: number[]): boolean {
  if (!Array.isArray(vector) || vector.length === 0) return false
  let nonzero = false
  for (const value of vector) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return false
    if (value !== 0) nonzero = true
  }
  return nonzero
}

// 与原件相同的 dot/(norm(a)*norm(b))；先缩放以避免有限数平方溢出或下溢。
function cosineVec(a: number[], b: number[]): number {
  let scaleA = 0, scaleB = 0
  for (const [index, value] of a.entries()) {
    const other = b[index]
    if (other === undefined) return NaN
    scaleA = Math.max(scaleA, Math.abs(value))
    scaleB = Math.max(scaleB, Math.abs(other))
  }
  let dot = 0, na = 0, nb = 0
  for (const [index, value] of a.entries()) {
    const other = b[index]
    if (other === undefined) return NaN
    const x = value / scaleA, y = other / scaleB
    dot += x * y
    na += x * x
    nb += y * y
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError'
}

async function runAbortably<T>(work: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  const cancelled = Promise.withResolvers<never>()
  const onAbort = (): void => {
    const reason: unknown = signal.reason
    cancelled.reject(reason instanceof Error ? reason : new DOMException('Memory embedding stopped', 'AbortError'))
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    const pending = (async () => { signal.throwIfAborted(); return work(signal) })()
    return await Promise.race([pending, cancelled.promise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** 由 MemoryStore 持有、可在冷启动后重建的派生向量索引。 */
export class SemanticIndex {
  private readonly entries = new Map<string, Entry>()
  private readonly pending = new Map<string, Set<Pending>>()
  private fingerprint: string | undefined
  private dimension: number | undefined
  private generation = 0

  constructor(private readonly cache?: VectorCacheLike) {}

  /**
   * 对已授权且当前有效的全部候选进行余弦排名，与调用方的词法结果按 Mneme RRF 融合。
   * @param candidates - 已按当前范围过滤的快照；同一 id 只能代表一个当前版本。
   * @param query - 本次查询；空白查询不调用嵌入服务。
   * @param options - 明确的模型指纹、可取消嵌入函数、当前性校验和结果上限。
   * 默认最多调用 32 次嵌入，包含查询；缓存仅覆盖部分当前候选时以已有向量计算余弦排名，
   * 与全量词法结果按 RRF 融合（返回 hybrid-partial），本次成功生成的有效候选向量可供下次复用
   * 并渐进补齐至全量 hybrid，不启动后台回填。
   * @returns 混合结果或带静态失败类别的词法降级；不会包含输入或上游错误正文。
   * @throws 参数越界、调用方取消或嵌入函数主动取消时抛出；取消不会转为词法降级。
   */
  async recall(candidates: readonly SemanticCandidate[], query: string, options: RecallOptions): Promise<SemanticRecall> {
    const { fingerprint, embed, embedBatch, embeddingConfig, limit, signal, isCurrent } = options
    signal.throwIfAborted()
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('memory: search limit must be 1–20')
    if (!fingerprint.trim()) throw new Error('memory: embedding fingerprint must not be empty')
    const budget = options.maxNewEmbeddings ?? 32
    if (!Number.isSafeInteger(budget) || budget < 0) throw new Error('memory: invalid embedding budget')
    const batchRunner: ((texts: readonly string[], abortSignal: AbortSignal, meta?: SemanticBatchMeta) => Promise<number[][]>) | undefined =
      embedBatch ?? (embeddingConfig === undefined
        ? undefined
        : async (texts, abortSignal) => {
          const outcome = await embedTextsDetailed(embeddingConfig, texts, abortSignal)
          if (outcome.vectors === null) throw new Error(outcome.reason ?? 'embedding-failed')
          return outcome.vectors
        })
    if (batchRunner === undefined && embed === undefined) {
      throw new Error('memory: recall requires an embedding provider')
    }
    if (this.fingerprint !== fingerprint) {
      this.clear()
      this.fingerprint = fingerprint
    }
    const generation = this.generation
    const active = () => this.generation === generation && this.fingerprint === fingerprint
    const seen = new Set<string>()
    const snapshot = candidates.filter((candidate) => {
      if (seen.has(candidate.id)) return false
      seen.add(candidate.id)
      return true
    }).map(candidate => ({ ...candidate }))
    const keywordIds = [...options.keywordIds]

    const visible = (): SemanticCandidate[] => snapshot.filter((candidate) => {
      if (isCurrent(candidate.id, candidate.revision)) return true
      const entry = this.entries.get(candidate.id)
      if (entry?.revision === candidate.revision && entry.fingerprint === fingerprint) this.entries.delete(candidate.id)
      return false
    })
    const coverage = (rows: readonly SemanticCandidate[]) => {
      const embedded = active() ? rows.filter((candidate) => {
        const entry = this.entries.get(candidate.id)
        return entry?.revision === candidate.revision && entry.fingerprint === fingerprint
          && entry.vector.length === this.dimension
      }).length : 0
      const missing = rows.length - embedded
      return { embedded, missing, complete: missing === 0 }
    }
    const keyword = (reason: string, includeIds = true): SemanticRecall => {
      signal.throwIfAborted()
      const rows = visible()
      const eligible = new Map(rows.map(candidate => [candidate.id, candidate]))
      const ids: string[] = []
      const added = new Set<string>()
      if (includeIds) for (const id of keywordIds) {
        const candidate = eligible.get(id)
        if (candidate && !added.has(id) && isCurrent(id, candidate.revision)) {
          ids.push(id)
          added.add(id)
          if (ids.length === limit) break
        }
      }
      return { mode: 'keyword', reason, ids, ...coverage(rows) }
    }

    if (!query.trim()) return keyword('empty-query', false)
    const initial = visible()
    if (initial.length === 0) return keyword('no-candidates')
    const missing = initial.filter((candidate) => {
      const entry = this.entries.get(candidate.id)
      return entry?.revision !== candidate.revision || entry.fingerprint !== fingerprint
    })
    const cached = this.cache?.load(missing, fingerprint)
    if (cached !== undefined) for (const candidate of missing) {
      const vector = cached.get(candidate.id)
      if (vector === undefined || (this.dimension !== undefined && this.dimension !== vector.length)) continue
      this.dimension = vector.length
      this.entries.set(candidate.id, { revision: candidate.revision, fingerprint, vector, persisted: true })
    }

    // 留一个配额给查询；只有 1 次配额时先推进一条候选，下次再查询。
    const candidateBudget = budget === 0 ? 0 : Math.max(1, budget - 1)
    let attempts = 0
    if (batchRunner !== undefined) {
      const unpersisted: { entry: Entry; id: string; revision: string; vector: readonly number[] }[] = []
      const unembedded: SemanticCandidate[] = []
      for (const candidate of snapshot) {
        if (!active()) return keyword('index-incomplete')
        if (!isCurrent(candidate.id, candidate.revision)) continue
        const existing = this.entries.get(candidate.id)
        if (existing && (existing.revision !== candidate.revision || existing.fingerprint !== fingerprint)) {
          this.entries.delete(candidate.id)
        }
        for (const pending of this.pending.get(candidate.id) ?? []) {
          if (pending.revision !== candidate.revision) pending.valid = false
        }
        const current = this.entries.get(candidate.id)
        if (current !== undefined) {
          if (!current.persisted && !options.readOnly && this.cache !== undefined) {
            unpersisted.push({ entry: current, id: candidate.id, revision: candidate.revision, vector: current.vector })
          }
          continue
        }
        if (unembedded.length < candidateBudget) {
          unembedded.push(candidate)
        }
      }
      if (unpersisted.length > 0 && this.cache !== undefined) {
        const saved = this.cache.saveEmbeddings(
          unpersisted.map(({ id, revision, vector }) => ({ id, revision, vector })),
          fingerprint,
        )
        if (saved) {
          for (const item of unpersisted) item.entry.persisted = true
        }
      }

      for (let offset = 0; offset < unembedded.length; offset += EMBEDDING_BATCH_LIMIT) {
        if (!active()) return keyword('index-incomplete')
        const slice = unembedded.slice(offset, offset + EMBEDDING_BATCH_LIMIT)
        const activeBatch: { candidate: SemanticCandidate; pending: Pending; siblings: Set<Pending> }[] = []
        for (const candidate of slice) {
          if (!isCurrent(candidate.id, candidate.revision)) continue
          const pending: Pending = { revision: candidate.revision, valid: true }
          const siblings = this.pending.get(candidate.id) ?? new Set<Pending>()
          siblings.add(pending)
          this.pending.set(candidate.id, siblings)
          activeBatch.push({ candidate, pending, siblings })
        }
        if (activeBatch.length === 0) continue
        attempts += activeBatch.length
        let vectors: number[][]
        try {
          vectors = await runAbortably(
            abortSignal => batchRunner(
              activeBatch.map(item => item.candidate.text),
              abortSignal,
              { purpose: 'candidates', candidateIds: activeBatch.map(item => item.candidate.id) },
            ),
            signal,
          )
        } catch (error) {
          signal.throwIfAborted()
          if (isAbortError(error)) throw new DOMException('Embedding canceled', 'AbortError')
          return keyword('index-incomplete')
        } finally {
          for (const { candidate, pending, siblings } of activeBatch) {
            siblings.delete(pending)
            if (siblings.size === 0 && this.pending.get(candidate.id) === siblings) {
              this.pending.delete(candidate.id)
            }
          }
        }
        signal.throwIfAborted()
        if (!active() || vectors.length !== activeBatch.length) return keyword('index-incomplete')
        const accepted: { id: string; revision: string; vector: number[] }[] = []
        for (const [idx, { candidate, pending }] of activeBatch.entries()) {
          const vector = vectors[idx]
          if (vector === undefined || !validVector(vector)) return keyword('index-incomplete')
          if (!pending.valid || !isCurrent(candidate.id, candidate.revision)) continue
          if (this.dimension !== undefined && this.dimension !== vector.length) {
            this.clear()
            this.fingerprint = fingerprint
            if (!options.readOnly) this.cache?.resetModel(fingerprint)
            return keyword('index-incomplete')
          }
          this.dimension = vector.length
          accepted.push({ id: candidate.id, revision: candidate.revision, vector: [...vector] })
        }
        const persisted = !options.readOnly
          && accepted.length > 0
          && (this.cache?.saveEmbeddings(accepted, fingerprint) ?? false)
        for (const item of accepted) {
          this.entries.set(item.id, { revision: item.revision, fingerprint, vector: item.vector, persisted })
        }
      }
    } else if (embed !== undefined) {
      for (const candidate of snapshot) {
        if (!active()) return keyword('index-incomplete')
        if (!isCurrent(candidate.id, candidate.revision)) continue
        const existing = this.entries.get(candidate.id)
        if (existing && (existing.revision !== candidate.revision || existing.fingerprint !== fingerprint)) {
          this.entries.delete(candidate.id)
        }
        for (const pending of this.pending.get(candidate.id) ?? []) {
          if (pending.revision !== candidate.revision) pending.valid = false
        }
        const current = this.entries.get(candidate.id)
        if (current !== undefined) {
          if (!current.persisted && !options.readOnly && this.cache !== undefined) {
            current.persisted = this.cache.saveEmbedding(candidate.id, candidate.revision, fingerprint, current.vector)
          }
          continue
        }
        if (attempts >= candidateBudget) break
        const pending: Pending = { revision: candidate.revision, valid: true }
        const siblings = this.pending.get(candidate.id) ?? new Set<Pending>()
        siblings.add(pending)
        this.pending.set(candidate.id, siblings)
        let vector: number[]
        attempts++
        try {
          vector = await runAbortably(abortSignal => embed(candidate.text, abortSignal), signal)
        } catch (error) {
          signal.throwIfAborted()
          if (isAbortError(error)) throw new DOMException('Embedding canceled', 'AbortError')
          return keyword('index-incomplete')
        } finally {
          siblings.delete(pending)
          if (siblings.size === 0 && this.pending.get(candidate.id) === siblings) this.pending.delete(candidate.id)
        }
        signal.throwIfAborted()
        if (!active()) return keyword('index-incomplete')
        if (!pending.valid || !isCurrent(candidate.id, candidate.revision)) continue
        if (!validVector(vector)) return keyword('index-incomplete')
        if (this.dimension !== undefined && this.dimension !== vector.length) {
          this.clear()
          this.fingerprint = fingerprint
          if (!options.readOnly) this.cache?.resetModel(fingerprint)
          return keyword('index-incomplete')
        }
        this.dimension = vector.length
        const persisted = !options.readOnly && (this.cache?.saveEmbedding(candidate.id, candidate.revision, fingerprint, vector) ?? false)
        this.entries.set(candidate.id, { revision: candidate.revision, fingerprint, vector: [...vector], persisted })
      }
    }

    let rows = visible()
    if (rows.length === 0) return keyword('no-candidates')
    if (coverage(rows).embedded === 0) return keyword('index-incomplete')
    if (budget > 0 && attempts >= budget) return keyword('embedding-budget-exhausted')
    let queryVector: number[]
    try {
      if (batchRunner !== undefined) {
        const queryBatch = await runAbortably(
          abortSignal => batchRunner([query], abortSignal, { purpose: 'query' }),
          signal,
        )
        const firstVec = queryBatch[0]
        if (queryBatch.length !== 1 || firstVec === undefined) throw new Error('response-no-vector')
        queryVector = firstVec
      } else if (embed !== undefined) {
        const embedQuery = embed
        queryVector = await runAbortably(abortSignal => embedQuery(query, abortSignal), signal)
      } else {
        throw new Error('memory: recall requires an embedding provider')
      }
    } catch (error) {
      signal.throwIfAborted()
      if (isAbortError(error)) throw new DOMException('Embedding canceled', 'AbortError')
      return keyword('embedding-failed')
    }
    signal.throwIfAborted()
    if (!active()) return keyword('index-incomplete')
    rows = visible()
    if (rows.length === 0) return keyword('no-candidates')
    if (coverage(rows).embedded === 0) return keyword('index-incomplete')
    if (!validVector(queryVector)) return keyword('invalid-vector')
    if (queryVector.length !== this.dimension) {
      this.clear()
      this.fingerprint = fingerprint
      if (!options.readOnly) this.cache?.resetModel(fingerprint)
      return keyword('dimension-mismatch')
    }

    const eligible = new Set(rows.map(candidate => candidate.id))
    const keywordRank = [...new Set(keywordIds.filter(id => eligible.has(id)))]
    const vectorCandidates: { id: string; vector: number[] }[] = []
    for (const candidate of rows) {
      const entry = this.entries.get(candidate.id)
      if (
        entry !== undefined
        && entry.revision === candidate.revision
        && entry.fingerprint === fingerprint
        && entry.vector.length === this.dimension
      ) {
        vectorCandidates.push({ id: candidate.id, vector: entry.vector })
      }
    }
    const threshold = options.minSimilarity ?? MIN_COSINE_SIMILARITY
    const vectorRank = vectorCandidates
      .map(entry => ({ id: entry.id, score: cosineVec(queryVector, entry.vector) }))
      .filter(row => Number.isFinite(row.score) && row.score >= threshold)
      .sort((a, b) => b.score - a.score)
      .map(row => row.id)
    // 原件 fuseRecall 的 k=60、关键词先入表以及稳定同分顺序。
    const scores = new Map<string, number>()
    const addList = (list: readonly string[]) => {
      list.forEach((id, rank) => {
        scores.set(id, (scores.get(id) ?? 0) + 1 / (60 + rank + 1))
      })
    }
    addList(keywordRank)
    addList(vectorRank)
    const byId = new Map(rows.map(candidate => [candidate.id, candidate]))
    const ids = [...scores.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => id)
      .filter((id) => {
        const candidate = byId.get(id)
        return candidate !== undefined && isCurrent(id, candidate.revision)
      })
      .slice(0, limit)
    const currentCoverage = coverage(rows)
    return {
      mode: currentCoverage.complete ? 'hybrid' : 'hybrid-partial',
      ids,
      ...(options.includeVectorIds ? { vectorIds: vectorRank } : {}),
      ...currentCoverage,
    }
  }

  /**
   * 后台非阻塞预热未缓存的活跃记忆向量并直接写入持久化 `VectorCache`，
   * 使后续 `pre-step`（`readOnly: true`）只需嵌入 1 条查询向量即可秒级完成混合召回。
   */
  async warm(
    candidates: readonly SemanticCandidate[],
    options: {
      readonly fingerprint: string
      readonly embedBatch: (texts: readonly string[], signal: AbortSignal, meta?: SemanticBatchMeta) => Promise<number[][]>
      readonly signal: AbortSignal
      readonly isCurrent: (id: string, revision: string) => boolean
      readonly maxNewEmbeddings?: number
    },
  ): Promise<number> {
    const { fingerprint, embedBatch, signal, isCurrent } = options
    signal.throwIfAborted()
    if (!fingerprint.trim() || candidates.length === 0) return 0
    if (this.fingerprint !== fingerprint) {
      this.clear()
      this.fingerprint = fingerprint
    }
    const generation = this.generation
    const active = () => this.generation === generation && this.fingerprint === fingerprint
    const budget = Math.max(0, options.maxNewEmbeddings ?? 32)
    if (budget === 0) return 0

    const liveCandidates = candidates.filter(c => isCurrent(c.id, c.revision))
    if (liveCandidates.length === 0) return 0
    const missingInMem = liveCandidates.filter((c) => {
      const entry = this.entries.get(c.id)
      return entry?.revision !== c.revision || entry.fingerprint !== fingerprint
    })
    const cached = this.cache?.load(missingInMem, fingerprint)
    if (cached !== undefined) {
      for (const c of missingInMem) {
        const vec = cached.get(c.id)
        if (vec === undefined || (this.dimension !== undefined && this.dimension !== vec.length)) continue
        this.dimension = vec.length
        this.entries.set(c.id, { revision: c.revision, fingerprint, vector: vec, persisted: true })
      }
    }
    const toEmbed = liveCandidates.filter((c) => {
      const entry = this.entries.get(c.id)
      return entry === undefined || entry.revision !== c.revision || entry.fingerprint !== fingerprint
    }).slice(0, budget)
    if (toEmbed.length === 0) return 0

    let warmed = 0
    for (let offset = 0; offset < toEmbed.length; offset += EMBEDDING_BATCH_LIMIT) {
      if (!active() || signal.aborted) break
      const slice = toEmbed.slice(offset, offset + EMBEDDING_BATCH_LIMIT).filter(c => isCurrent(c.id, c.revision))
      if (slice.length === 0) continue
      let vectors: number[][]
      try {
        vectors = await runAbortably(
          abortSignal => embedBatch(
            slice.map(c => c.text),
            abortSignal,
            { purpose: 'candidates', candidateIds: slice.map(c => c.id) },
          ),
          signal,
        )
      } catch {
        break
      }
      if (!active() || vectors.length !== slice.length) break
      const accepted: { id: string; revision: string; vector: number[] }[] = []
      for (const [idx, c] of slice.entries()) {
        const vec = vectors[idx]
        if (vec === undefined || !validVector(vec) || !isCurrent(c.id, c.revision)) continue
        if (this.dimension !== undefined && this.dimension !== vec.length) {
          this.clear()
          this.fingerprint = fingerprint
          this.cache?.resetModel(fingerprint)
          return warmed
        }
        this.dimension = vec.length
        accepted.push({ id: c.id, revision: c.revision, vector: [...vec] })
      }
      if (accepted.length > 0) {
        const persisted = this.cache?.saveEmbeddings(accepted, fingerprint) ?? false
        for (const item of accepted) {
          this.entries.set(item.id, { revision: item.revision, fingerprint, vector: item.vector, persisted })
        }
        warmed += accepted.length
      }
    }
    return warmed
  }

  /**
   * 删除一条派生向量，并阻止该条正在等待的旧嵌入结果回填。
   * @param id - 待失效的记忆版本身份。
   * @param options - `memoryOnly: true` 时仅淘汰进程内缓存，不触发底层 SQLite 磁盘写入（保障只读/Plan 模式零写盘）。
   */
  invalidate(id: string, options?: { readonly memoryOnly?: boolean }): void {
    this.entries.delete(id)
    if (options?.memoryOnly !== true) {
      this.cache?.deleteEmbedding(id)
    }
    for (const pending of this.pending.get(id) ?? []) pending.valid = false
    this.pending.delete(id)
  }

  /** 丢弃全部派生向量并使所有正在等待的旧结果失效。 */
  clear(): void {
    this.generation++
    this.entries.clear()
    for (const pending of this.pending.values()) for (const item of pending) item.valid = false
    this.pending.clear()
    this.fingerprint = undefined
    this.dimension = undefined
  }

  /** 关闭底层常驻 SQLite 向量缓存连接并清空内存索引。 */
  close(): void {
    this.clear()
    this.cache?.close()
  }
}
