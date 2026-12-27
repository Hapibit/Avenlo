/**
 * 移植 slow-stack/mneme d9947ec 的 service.js:523、838–880 和
 * vector-index.js 指纹/维度/失效语义。Copyright (c) 2026 Modusensus, MIT；
 * 完整许可见 THIRD_PARTY_NOTICES.md。
 */
import { type BudgetLedger, estimateMemoryTokenCount, reserveBackgroundExtraCall } from './budget-ledger.ts'
import { memoryId } from './durable.ts'
import { EMBEDDING_BATCH_LIMIT, embedTextsDetailed, type EmbeddingConfig } from './embedding.ts'
import { isAbortError, pickDefined, touchLruMap, touchLruSet } from './internal-helpers.ts'
import type { VectorCacheLike } from './runtime-db.ts'
import type { MemoryId } from './types.ts'

/** 已由调用方筛选范围和有效性的记忆快照；revision 必须随正文变更。 */
export interface SemanticCandidate { id: string; revision: string; text: string }
/** embedded/missing 只统计本次仍可见的候选；complete 表示候选索引覆盖完整。 */
export interface SemanticRecall {
  mode: 'hybrid' | 'hybrid-partial' | 'keyword'
  reason?: string
  ids: string[]
  /** 融合后的真实第一阶段候选得分（供下游单阶段 MemRL 保留真实分差）。 */
  scores?: Record<string, number>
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

/** 语义查询向量 LRU 缓存默认容量上限。 */
export const DEFAULT_SEMANTIC_QUERY_CACHE_MAX_ENTRIES = 128

/** 语义查询向量 LRU 缓存默认过期时间（10 分钟）。 */
export const DEFAULT_SEMANTIC_QUERY_CACHE_TTL_MS = 10 * 60_000

const MAX_SEMANTIC_CACHED_QUERY_CHARS = 8_192
const MAX_PENDING_BACKFILL_IDS = 512

/** {@link SemanticIndex.warm} 后台向量预热与云端预算门控配置。 */
export interface SemanticWarmOptions {
  readonly fingerprint: string
  readonly embedBatch: (texts: readonly string[], signal: AbortSignal, meta?: SemanticBatchMeta) => Promise<number[][]>
  readonly signal: AbortSignal
  readonly isCurrent: (id: string, revision: string) => boolean
  readonly maxNewEmbeddings?: number
  readonly isCloudProvider?: boolean
  readonly budgetLedger?: BudgetLedger
  readonly budgetWindow?: string
  readonly reserveBudget?: (estimatedTokens: number, batchSize: number) => boolean
}

/** 可选的 {@link SemanticIndex} 查询缓存配置，便于测试注入时钟与容量上限。 */
export interface SemanticIndexOptions {
  /** 查询向量 LRU 缓存最大条目数（默认 `128`）。 */
  readonly queryCacheMaxEntries?: number
  /** 查询向量缓存有效期（毫秒，默认 `600_000`）。 */
  readonly queryCacheTtlMs?: number
  /** 返回当前毫秒时间戳的时钟函数（默认 `Date.now`）。 */
  readonly now?: () => number
}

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
  includeScores?: boolean
}

interface Entry {
  revision: string
  fingerprint: string
  vector: Float32Array
  persisted: boolean
  rawVector?: readonly number[] | undefined
}

interface Pending { revision: string; valid: boolean }

interface CachedQueryEntry {
  readonly vector: Float32Array
  readonly expiresAt: number
}

interface InFlightSemanticQuery {
  readonly key: string
  readonly generation: number
  readonly controller: AbortController
  promise: Promise<Float32Array | undefined>
  waiters: number
  settled: boolean
}

/**
 * 以缩放安全的 L2 归一化将有限非零向量压缩为单位长度 `Float32Array`，
 * 避免极端量级（如 `1e308` 或 `1e-308`）平方溢出或下溢，同时将常驻向量内存降至原来的 1/2–1/4。
 * @param vector - 上游嵌入服务或持久化缓存返回的原始浮点向量。
 * @returns 单位长度 `Float32Array`；若为空、稀疏、全零或包含非有限值则返回 `undefined`。
 */
export function normalizeUnitFloat32Vector(vector: readonly number[]): Float32Array | undefined {
  if (!Array.isArray(vector) || vector.length === 0) return undefined
  const nums: readonly number[] = vector
  let scale = 0
  for (let index = 0; index < nums.length; index += 1) {
    if (!(index in nums)) return undefined
    const value = nums[index]
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
    const abs = Math.abs(value)
    if (abs > scale) scale = abs
  }
  if (scale === 0 || !Number.isFinite(scale)) return undefined
  let sumSq = 0
  for (let index = 0; index < nums.length; index += 1) {
    const scaled = (nums[index] ?? 0) / scale
    sumSq += scaled * scaled
  }
  const scaledNorm = Math.sqrt(sumSq)
  if (scaledNorm === 0 || !Number.isFinite(scaledNorm)) return undefined
  const unit = new Float32Array(nums.length)
  let nonZero = false
  for (let index = 0; index < nums.length; index += 1) {
    const normalized = ((nums[index] ?? 0) / scale) / scaledNorm
    if (!Number.isFinite(normalized)) return undefined
    unit[index] = normalized
    if (unit[index] !== 0) nonZero = true
  }
  return nonZero ? unit : undefined
}

/**
 * 对两个已预归一化的单位长度 `Float32Array` 执行紧凑点积以计算余弦相似度。
 * @param a - 预归一化查询向量。
 * @param b - 预归一化候选向量。
 * @returns 余弦相似度，维度不一致时返回 `NaN`。
 */
export function dotNormalizedFloat32Vectors(a: Float32Array, b: Float32Array): number {
  const len = a.length
  if (len !== b.length) return Number.NaN
  let dot = 0
  for (let index = 0; index < len; index += 1) {
    dot += (a[index] ?? 0) * (b[index] ?? 0)
  }
  return dot
}

const SEMANTIC_EXACT_IDENT_RE = new RegExp([
  String.raw`(?:[A-Z]{2,}[_-][A-Z0-9_-]{1,24}`,
  String.raw`|\bv?\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?\b`,
  String.raw`|[A-Za-z0-9_.-]+\.(?:json|ts|tsx|js|jsx|yml|yaml|toml|md|sql|rs|go|py)`,
  String.raw`|` + '`[^`]{2,40}`' + String.raw``,
  String.raw`|第[一二三四五六七八九十百千万\d]+[章节条款项])`,
].join(''), 'gu')

const BACKTICK_TRIM_RE = /^`|`$/gu
const REGEX_ESCAPE_RE = /[.*+?^${}()|[\]\\]/gu
const ASCII_EXACT_IDENT_RE = /^[a-z0-9_.-]+$/u
const MAX_COMPILED_IDENT_REGEXES = 256
const compiledIdentRegexCache = new Map<string, RegExp>()

function extractSemanticExactIdents(query: string): string[] {
  const matches = query.normalize('NFKC').match(SEMANTIC_EXACT_IDENT_RE) ?? []
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of matches) {
    const clean = raw.replace(BACKTICK_TRIM_RE, '').trim().toLowerCase()
    if (clean.length < 2 || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

function escapeSemanticRegex(raw: string): string {
  return raw.replace(REGEX_ESCAPE_RE, '\\$&')
}

function compileExactSemanticIdentMatcher(ident: string): RegExp | undefined {
  if (!ASCII_EXACT_IDENT_RE.test(ident)) return undefined
  const cached = compiledIdentRegexCache.get(ident)
  if (cached !== undefined) {
    compiledIdentRegexCache.delete(ident)
    compiledIdentRegexCache.set(ident, cached)
    return cached
  }
  const compiled = new RegExp(`(?<![a-z0-9_-])${escapeSemanticRegex(ident)}(?![a-z0-9_-])`, 'u')
  if (compiledIdentRegexCache.size >= MAX_COMPILED_IDENT_REGEXES) {
    const oldest = compiledIdentRegexCache.keys().next().value
    if (oldest !== undefined) compiledIdentRegexCache.delete(oldest)
  }
  compiledIdentRegexCache.set(ident, compiled)
  return compiled
}

function containsExactSemanticIdent(textLower: string, ident: string, precompiled?: RegExp): boolean {
  const re = precompiled ?? compileExactSemanticIdentMatcher(ident)
  return re !== undefined ? re.test(textLower) : textLower.includes(ident)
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
    void pending.catch((error: unknown) => { if (!signal.aborted && !isAbortError(error)) console.warn('[avenlo-memory] semantic embedding task failed:', error instanceof Error ? error.name : typeof error) })
    return await Promise.race([pending, cancelled.promise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** 由 MemoryStore 持有、可在冷启动后重建的派生向量索引。 */
export class SemanticIndex {
  private readonly entries = new Map<string, Entry>()
  private readonly pending = new Map<string, Set<Pending>>()
  private readonly pendingBackfillIds = new Set<string>()
  private readonly queryCache = new Map<string, CachedQueryEntry>()
  private readonly inFlightQueries = new Map<string, InFlightSemanticQuery>()
  private readonly queryCacheMaxEntries: number
  private readonly queryCacheTtlMs: number
  private readonly now: () => number
  private fingerprint: string | undefined
  private dimension: number | undefined
  private generation = 0

  constructor(private readonly cache?: VectorCacheLike, options: SemanticIndexOptions = {}) {
    this.queryCacheMaxEntries = Math.max(1, Math.trunc(options.queryCacheMaxEntries ?? DEFAULT_SEMANTIC_QUERY_CACHE_MAX_ENTRIES))
    this.queryCacheTtlMs = Math.max(1, Math.trunc(options.queryCacheTtlMs ?? DEFAULT_SEMANTIC_QUERY_CACHE_TTL_MS))
    this.now = options.now ?? Date.now
  }

  private putQueryCache(key: string, vector: Float32Array): void {
    touchLruMap(this.queryCache, key, { vector, expiresAt: this.now() + this.queryCacheTtlMs }, this.queryCacheMaxEntries)
  }

  private hydrateMissingFromCache(candidates: readonly SemanticCandidate[], fingerprint: string): void {
    const missing = candidates.filter((c) => {
      const entry = this.entries.get(c.id)
      return entry?.revision !== c.revision || entry.fingerprint !== fingerprint
    })
    const cached = this.cache?.load(missing, fingerprint)
    if (cached === undefined) return
    for (const c of missing) {
      const vec = cached.get(c.id)
      if (vec === undefined || (this.dimension !== undefined && this.dimension !== vec.length)) continue
      const unit = normalizeUnitFloat32Vector(vec)
      if (unit === undefined) continue
      this.dimension = unit.length
      this.entries.set(c.id, { revision: c.revision, fingerprint, vector: unit, persisted: true })
      this.pendingBackfillIds.delete(c.id)
    }
  }

  private resetOnDimensionMismatch(fingerprint: string, resetStore: boolean): void {
    this.clear()
    this.fingerprint = fingerprint
    if (resetStore) this.cache?.resetModel(fingerprint)
  }

  private commitAcceptedVectors(
    accepted: readonly { id: string; revision: string; rawVector: number[]; unit: Float32Array }[],
    fingerprint: string,
    allowPersist: boolean,
  ): void {
    const persisted = allowPersist && accepted.length > 0 && (this.cache?.saveEmbeddings(
      accepted.map(({ id, revision, rawVector }) => ({ id, revision, vector: rawVector })),
      fingerprint,
    ) ?? false)
    for (const item of accepted) {
      this.entries.set(item.id, {
        revision: item.revision,
        fingerprint,
        vector: item.unit,
        persisted,
        ...pickDefined({ rawVector: !persisted && this.cache !== undefined ? item.rawVector : undefined }),
      })
      this.pendingBackfillIds.delete(item.id)
    }
  }

  private recordPendingBackfillId(id: string): void {
    touchLruSet(this.pendingBackfillIds, id, MAX_PENDING_BACKFILL_IDS)
  }

  /**
   * 返回因只读查询预算限制延后到 L2 空闲阶段异步回填的缺失向量记忆 ID 有界快照。
   * @returns 待回填向量的记忆 ID 只读数组。
   */
  getPendingBackfillIds(): readonly MemoryId[] {
    return [...this.pendingBackfillIds].map(id => memoryId(id))
  }

  private async resolveQueryVector(
    fingerprint: string,
    query: string,
    generation: number,
    fetchRaw: (abortSignal: AbortSignal) => Promise<number[]>,
    signal: AbortSignal,
  ): Promise<Float32Array | undefined> {
    signal.throwIfAborted()
    const normalizedQuery = query.trim()
    if (normalizedQuery.length > MAX_SEMANTIC_CACHED_QUERY_CHARS) {
      const raw = await runAbortably(fetchRaw, signal)
      return normalizeUnitFloat32Vector(raw)
    }

    const cacheKey = `${fingerprint}\0${normalizedQuery}`
    const cached = this.queryCache.get(cacheKey)
    if (cached !== undefined) {
      if (this.now() < cached.expiresAt) {
        touchLruMap(this.queryCache, cacheKey, cached, this.queryCacheMaxEntries)
        return cached.vector
      }
      this.queryCache.delete(cacheKey)
    }

    let flight = this.inFlightQueries.get(cacheKey)
    if (flight === undefined || flight.generation !== generation) {
      const controller = new AbortController()
      const created: InFlightSemanticQuery = {
        key: cacheKey,
        generation,
        controller,
        promise: Promise.resolve(undefined),
        waiters: 0,
        settled: false,
      }
      const promise = (async (): Promise<Float32Array | undefined> => {
        try {
          const raw = await runAbortably(fetchRaw, controller.signal)
          const unit = normalizeUnitFloat32Vector(raw)
          if (
            unit !== undefined
            && !controller.signal.aborted
            && this.generation === generation
            && this.fingerprint === fingerprint
            && (this.dimension === undefined || unit.length === this.dimension)
          ) {
            this.putQueryCache(cacheKey, unit)
          }
          return unit
        } finally {
          created.settled = true
          if (this.inFlightQueries.get(cacheKey) === created) {
            this.inFlightQueries.delete(cacheKey)
          }
        }
      })()
      void promise.catch((error: unknown) => { if (!controller.signal.aborted && !isAbortError(error)) console.warn('[avenlo-memory] semantic query vectorization failed:', error instanceof Error ? error.name : typeof error) })
      created.promise = promise
      flight = created
      this.inFlightQueries.set(cacheKey, flight)
    }

    const activeFlight = flight
    activeFlight.waiters += 1
    return await new Promise<Float32Array | undefined>((resolve, reject) => {
      let done = false
      const releaseWaiter = (abortReason?: unknown): void => {
        if (done) return
        done = true
        signal.removeEventListener('abort', onAbort)
        activeFlight.waiters -= 1
        if (activeFlight.waiters === 0 && !activeFlight.settled) {
          if (this.inFlightQueries.get(activeFlight.key) === activeFlight) {
            this.inFlightQueries.delete(activeFlight.key)
          }
          if (!activeFlight.controller.signal.aborted) {
            activeFlight.controller.abort(abortReason)
          }
        }
      }
      const onAbort = (): void => {
        const reason: unknown = signal.reason
        const rejection = reason instanceof Error ? reason : new DOMException('Memory embedding stopped', 'AbortError')
        releaseWaiter(rejection)
        reject(rejection)
      }
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      activeFlight.promise.then(
        (unit) => {
          if (done) return
          releaseWaiter()
          resolve(unit)
        },
        (error: unknown) => {
          if (done) return
          releaseWaiter()
          reject(error instanceof Error ? error : new Error(String(error)))
        },
      )
    })
  }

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
    const defaultBudget = options.readOnly === true ? 1 : 32
    const budget = options.maxNewEmbeddings ?? defaultBudget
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
    this.hydrateMissingFromCache(initial, fingerprint)

    // 只读预步骤默认仅允许查询向量（candidateBudget=0），避免同步阻塞计算 30+ 候选向量；缺失候选记入待回填队列。
    // 非只读模式留一个配额给查询；显式仅 1 次配额时先推进一条候选，下次再查询。
    let candidateBudget: number
    if (options.readOnly === true) {
      candidateBudget = Math.max(0, budget - 1)
    } else if (budget === 0) {
      candidateBudget = 0
    } else {
      candidateBudget = Math.max(1, budget - 1)
    }
    let attempts = 0
    let newCandidatesEmbedded = 0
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
          this.pendingBackfillIds.delete(candidate.id)
          if (!current.persisted && !options.readOnly && this.cache !== undefined) {
            unpersisted.push({
              entry: current, id: candidate.id, revision: candidate.revision,
              vector: current.rawVector ?? Array.from(current.vector),
            })
          }
          continue
        }
        if (unembedded.length < candidateBudget) {
          unembedded.push(candidate)
        } else {
          this.recordPendingBackfillId(candidate.id)
        }
      }
      if (unpersisted.length > 0 && this.cache !== undefined) {
        const saved = this.cache.saveEmbeddings(
          unpersisted.map(({ id, revision, vector }) => ({ id, revision, vector })),
          fingerprint,
        )
        if (saved) {
          for (const item of unpersisted) {
            item.entry.persisted = true
            item.entry.rawVector = undefined
          }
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
        const accepted: { id: string; revision: string; rawVector: number[]; unit: Float32Array }[] = []
        for (const [idx, { candidate, pending }] of activeBatch.entries()) {
          const vector = vectors[idx]
          const unit = vector === undefined ? undefined : normalizeUnitFloat32Vector(vector)
          if (vector === undefined || unit === undefined) return keyword('index-incomplete')
          if (!pending.valid || !isCurrent(candidate.id, candidate.revision)) continue
          if (this.dimension !== undefined && this.dimension !== unit.length) {
            this.resetOnDimensionMismatch(fingerprint, !options.readOnly)
            return keyword('index-incomplete')
          }
          this.dimension = unit.length
          accepted.push({ id: candidate.id, revision: candidate.revision, rawVector: [...vector], unit })
        }
        this.commitAcceptedVectors(accepted, fingerprint, !options.readOnly)
        newCandidatesEmbedded += accepted.length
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
          this.pendingBackfillIds.delete(candidate.id)
          if (!current.persisted && !options.readOnly && this.cache !== undefined) {
            current.persisted = this.cache.saveEmbedding(
              candidate.id, candidate.revision, fingerprint, current.rawVector ?? Array.from(current.vector),
            )
            if (current.persisted) current.rawVector = undefined
          }
          continue
        }
        if (attempts >= candidateBudget) {
          this.recordPendingBackfillId(candidate.id)
          continue
        }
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
        const unit = normalizeUnitFloat32Vector(vector)
        if (unit === undefined) return keyword('index-incomplete')
        if (this.dimension !== undefined && this.dimension !== unit.length) {
          this.resetOnDimensionMismatch(fingerprint, !options.readOnly)
          return keyword('index-incomplete')
        }
        this.dimension = unit.length
        const persisted = !options.readOnly && (this.cache?.saveEmbedding(candidate.id, candidate.revision, fingerprint, vector) ?? false)
        this.entries.set(candidate.id, {
          revision: candidate.revision, fingerprint, vector: unit, persisted,
          ...pickDefined({ rawVector: !persisted && this.cache !== undefined ? [...vector] : undefined }),
        })
        this.pendingBackfillIds.delete(candidate.id)
        newCandidatesEmbedded += 1
      }
    }

    let rows = visible()
    if (rows.length === 0) return keyword('no-candidates')
    if (coverage(rows).embedded === 0) return keyword('index-incomplete')
    if (budget > 0 && attempts >= budget) return keyword('embedding-budget-exhausted')
    if (newCandidatesEmbedded > 0) {
      // Newly embedded or revised candidates refresh steady-state query vectors while preserving in-flight coalescing.
      this.queryCache.clear()
    }
    let queryUnit: Float32Array | undefined
    try {
      const fetchQuery = async (abortSignal: AbortSignal): Promise<number[]> => {
        if (batchRunner !== undefined) {
          const queryBatch = await batchRunner([query], abortSignal, { purpose: 'query' })
          const firstVec = queryBatch[0]
          if (queryBatch.length !== 1 || firstVec === undefined) throw new Error('response-no-vector')
          return firstVec
        }
        if (embed !== undefined) {
          return await embed(query, abortSignal)
        }
        throw new Error('memory: recall requires an embedding provider')
      }
      queryUnit = await this.resolveQueryVector(fingerprint, query, generation, fetchQuery, signal)
    } catch (error) {
      signal.throwIfAborted()
      if (!active()) return keyword('index-incomplete')
      if (isAbortError(error)) throw new DOMException('Embedding canceled', 'AbortError')
      return keyword('embedding-failed')
    }
    signal.throwIfAborted()
    if (!active()) return keyword('index-incomplete')
    rows = visible()
    if (rows.length === 0) return keyword('no-candidates')
    if (coverage(rows).embedded === 0) return keyword('index-incomplete')
    if (queryUnit === undefined) return keyword('invalid-vector')
    if (queryUnit.length !== this.dimension) {
      this.resetOnDimensionMismatch(fingerprint, !options.readOnly)
      return keyword('dimension-mismatch')
    }

    const eligible = new Set(rows.map(candidate => candidate.id))
    const keywordRank = [...new Set(keywordIds.filter(id => eligible.has(id)))]
    const keywordSet = new Set(keywordRank)
    const vectorCandidates: { id: string; vector: Float32Array }[] = []
    for (const candidate of rows) {
      const entry = this.entries.get(candidate.id)
      if (
        entry !== undefined && entry.revision === candidate.revision
        && entry.fingerprint === fingerprint && entry.vector.length === this.dimension
      ) {
        vectorCandidates.push({ id: candidate.id, vector: entry.vector })
      }
    }
    const threshold = options.minSimilarity ?? MIN_COSINE_SIMILARITY
    const activeQueryUnit = queryUnit
    const scoredVectorRows = vectorCandidates
      .map(entry => ({ id: entry.id, score: dotNormalizedFloat32Vectors(activeQueryUnit, entry.vector) }))
      .filter(row => Number.isFinite(row.score) && row.score >= threshold)
      .sort((a, b) => b.score - a.score)
    const topCosine = scoredVectorRows[0]?.score ?? 0
    const semanticOnlyFloor = options.minSimilarity === undefined && topCosine >= 0.65
      ? Math.max(threshold, topCosine * 0.50, topCosine - 0.42)
      : threshold
    const vectorRank = scoredVectorRows
      .filter(row => keywordSet.has(row.id) || row.score >= semanticOnlyFloor)
      .map(row => row.id)

    const exactIdents = extractSemanticExactIdents(query)
    const exactMatchers = exactIdents.map(ident => ({ ident, re: compileExactSemanticIdentMatcher(ident) }))
    const hasExactIdents = exactMatchers.length > 0
    const keywordWeight = hasExactIdents ? 1.45 : 1.0
    const vectorWeight = hasExactIdents ? 0.85 : 1.0

    // 原件 fuseRecall 的 k=60、关键词先入表以及稳定同分顺序。
    const scores = new Map<string, number>()
    const addList = (list: readonly string[], weight: number) => {
      list.forEach((id, rank) => {
        scores.set(id, (scores.get(id) ?? 0) + weight / (60 + rank + 1))
      })
    }
    addList(keywordRank, keywordWeight)
    addList(vectorRank, vectorWeight)
    const byId = new Map(rows.map(candidate => [candidate.id, candidate]))
    if (hasExactIdents) {
      for (const [id, currentScore] of scores.entries()) {
        const candidate = byId.get(id)
        if (candidate === undefined) continue
        const textLower = candidate.text.normalize('NFKC').toLowerCase()
        let hits = 0
        for (const { ident, re } of exactMatchers) {
          if (containsExactSemanticIdent(textLower, ident, re)) hits += 1
        }
        if (hits > 0) {
          scores.set(id, currentScore + 0.025 * (hits / exactMatchers.length))
        }
      }
    }
    const scoredEntries = [...scores.entries()]
      .sort((a, b) => b[1] - a[1])
      .filter(([id]) => {
        const candidate = byId.get(id)
        return candidate !== undefined && isCurrent(id, candidate.revision)
      })
      .slice(0, limit)
    const ids = scoredEntries.map(([id]) => id)
    const scoreRecord: Record<string, number> = {}
    for (const [id, score] of scoredEntries) scoreRecord[id] = score
    const currentCoverage = coverage(rows)
    return {
      mode: currentCoverage.complete ? 'hybrid' : 'hybrid-partial',
      ids,
      ...pickDefined({
        vectorIds: options.includeVectorIds ? vectorRank : undefined,
        scores: options.includeScores ? scoreRecord : undefined,
      }),
      ...currentCoverage,
    }
  }

  private reserveWarmCloudBudget(slice: readonly SemanticCandidate[], options: SemanticWarmOptions): boolean {
    if (options.isCloudProvider === false) return true
    const hasHook = options.reserveBudget !== undefined
    const hasLedger = options.budgetLedger !== undefined
    if (options.isCloudProvider === true && !hasHook && !hasLedger) return false
    if (!hasHook && !hasLedger) return true
    let estimatedTokens = 0
    for (const item of slice) estimatedTokens += estimateMemoryTokenCount(item.text)
    const safeTokens = Math.max(1, estimatedTokens)
    try {
      if (options.reserveBudget !== undefined) return options.reserveBudget(safeTokens, slice.length)
      if (options.budgetLedger === undefined) return false
      return reserveBackgroundExtraCall({
        ledger: options.budgetLedger, estimatedCost: safeTokens, ...pickDefined({ window: options.budgetWindow }),
      }).allowed
    } catch {
      return false
    }
  }

  /**
   * 后台非阻塞预热未缓存的活跃记忆向量并写入持久化 `VectorCache`，支持云端预算门控。
   * @param candidates - 待检查或预热向量的活跃记忆候选列表。
   * @param options - 嵌入指纹、批量嵌入函数、中止信号、现行检查回调及预算门控配置。
   * @returns 本次新嵌入并写入缓存的向量条数。
   */
  async warm(candidates: readonly SemanticCandidate[], options: SemanticWarmOptions): Promise<number> {
    const { fingerprint, embedBatch, signal, isCurrent } = options
    signal.throwIfAborted()
    if (!fingerprint.trim() || candidates.length === 0) return 0
    if (this.fingerprint !== fingerprint) { this.clear(); this.fingerprint = fingerprint }
    const generation = this.generation
    const active = () => this.generation === generation && this.fingerprint === fingerprint
    const budget = Math.max(0, options.maxNewEmbeddings ?? 32)
    if (budget === 0) return 0

    const liveCandidates = candidates.filter(c => isCurrent(c.id, c.revision))
    if (liveCandidates.length === 0) return 0
    this.hydrateMissingFromCache(liveCandidates, fingerprint)
    const toEmbed = liveCandidates.filter((c) => {
      const entry = this.entries.get(c.id)
      return entry === undefined || entry.revision !== c.revision || entry.fingerprint !== fingerprint
    }).slice(0, budget)
    if (toEmbed.length === 0) return 0

    let warmed = 0
    for (let offset = 0; offset < toEmbed.length; offset += EMBEDDING_BATCH_LIMIT) {
      if (!active() || signal.aborted) break
      const slice = toEmbed.slice(offset, offset + EMBEDDING_BATCH_LIMIT).filter(c => isCurrent(c.id, c.revision))
      if (slice.length === 0 || !this.reserveWarmCloudBudget(slice, options)) break
      let vectors: number[][]
      try {
        vectors = await runAbortably(
          abortSignal => embedBatch(slice.map(c => c.text), abortSignal, { purpose: 'candidates', candidateIds: slice.map(c => c.id) }),
          signal,
        )
      } catch { break }
      if (!active() || vectors.length !== slice.length) break
      const accepted: { id: string; revision: string; rawVector: number[]; unit: Float32Array }[] = []
      for (const [idx, c] of slice.entries()) {
        const vec = vectors[idx]
        const unit = vec === undefined ? undefined : normalizeUnitFloat32Vector(vec)
        if (vec === undefined || unit === undefined || !isCurrent(c.id, c.revision)) continue
        if (this.dimension !== undefined && this.dimension !== unit.length) {
          this.resetOnDimensionMismatch(fingerprint, true)
          return warmed
        }
        this.dimension = unit.length
        accepted.push({ id: c.id, revision: c.revision, rawVector: [...vec], unit })
      }
      if (accepted.length > 0) { this.commitAcceptedVectors(accepted, fingerprint, true); warmed += accepted.length }
    }
    return warmed
  }

  /**
   * 删除一条派生向量，并阻止该条正在等待的旧嵌入结果回填。
   * @param id - 待失效的记忆版本身份。
   * @param options - `memoryOnly: true` 时仅淘汰进程内缓存，不触发底层 SQLite 磁盘写入。
   */
  invalidate(id: string, options?: { readonly memoryOnly?: boolean }): void {
    this.entries.delete(id)
    this.pendingBackfillIds.delete(id)
    if (options?.memoryOnly !== true) this.cache?.deleteEmbedding(id)
    for (const pending of this.pending.get(id) ?? []) pending.valid = false
    this.pending.delete(id)
  }

  /** 丢弃全部派生向量、主动中止所有在途独立查询控制器并使旧结果失效。 */
  clear(): void {
    this.generation++
    this.entries.clear()
    this.pendingBackfillIds.clear()
    this.queryCache.clear()
    for (const pending of this.pending.values()) for (const item of pending) item.valid = false
    this.pending.clear()
    this.fingerprint = undefined
    this.dimension = undefined
    const clearReason = new DOMException('Semantic index cleared', 'AbortError')
    for (const flight of [...this.inFlightQueries.values()]) {
      if (!flight.settled && !flight.controller.signal.aborted) flight.controller.abort(clearReason)
    }
    this.inFlightQueries.clear()
  }

  /** 关闭底层常驻 SQLite 向量缓存连接并清空内存索引。 */
  close(): void { this.clear(); this.cache?.close() }
}
