import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SEMANTIC_QUERY_CACHE_MAX_ENTRIES,
  DEFAULT_SEMANTIC_QUERY_CACHE_TTL_MS,
  dotNormalizedFloat32Vectors,
  normalizeUnitFloat32Vector,
  SemanticIndex,
  type SemanticCandidate,
} from '../src/semantic.ts'
import type { VectorCacheLike } from '../src/runtime-db.ts'

function referenceCosineFloat64(a: readonly number[], b: readonly number[]): number {
  let scaleA = 0
  let scaleB = 0
  for (let i = 0; i < a.length; i += 1) {
    scaleA = Math.max(scaleA, Math.abs(a[i]!))
    scaleB = Math.max(scaleB, Math.abs(b[i]!))
  }
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]! / scaleA
    const y = b[i]! / scaleB
    dot += x * y
    na += x * x
    nb += y * y
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void; readonly reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('SemanticIndex Float32Array normalization and query embedding cache', () => {
  it('matches exact reference cosine similarity across normal, high-dim, and extreme-magnitude scale-safe vectors', () => {
    const pairs: ReadonlyArray<readonly [readonly number[], readonly number[]]> = [
      [[1, 0, 0], [0.8, 0.6, 0]],
      [[3, -4, 12], [-6, 8, 5]],
      [[1e308, 1.5e308, -1.2e308], [1.4e308, -1e308, 0.5e308]],
      [[1e-308, 2e-308, -1.5e-308], [1.5e-308, 3e-308, -0.5e-308]],
      [[5e-324, 1e-323], [1e-323, 5e-324]],
      [
        Array.from({ length: 384 }, (_, i) => Math.sin(i * 0.37) * 10),
        Array.from({ length: 384 }, (_, i) => Math.cos(i * 0.21) * 10),
      ],
    ]

    for (const [left, right] of pairs) {
      const unitLeft = normalizeUnitFloat32Vector(left)
      const unitRight = normalizeUnitFloat32Vector(right)
      expect(unitLeft).toBeInstanceOf(Float32Array)
      expect(unitRight).toBeInstanceOf(Float32Array)
      const fastScore = dotNormalizedFloat32Vectors(unitLeft!, unitRight!)
      const refScore = referenceCosineFloat64(left, right)
      expect(Math.abs(fastScore - refScore)).toBeLessThan(1e-5)
    }

    // Invalid inputs return undefined.
    const sparse = new Array<number>(2)
    sparse[0] = 1
    expect(normalizeUnitFloat32Vector([])).toBeUndefined()
    expect(normalizeUnitFloat32Vector([0, 0, 0])).toBeUndefined()
    expect(normalizeUnitFloat32Vector([Number.NaN, 1])).toBeUndefined()
    expect(normalizeUnitFloat32Vector([Number.POSITIVE_INFINITY, 1])).toBeUndefined()
    expect(normalizeUnitFloat32Vector(sparse)).toBeUndefined()
    expect(Number.isNaN(dotNormalizedFloat32Vectors(new Float32Array([1, 0]), new Float32Array([1, 0, 0])))).toBe(true)
  })

  it('ranks candidates accurately with extreme magnitudes while persisting original un-normalized vectors to VectorCache', async () => {
    const savedRaw = new Map<string, readonly number[]>()
    const cache: VectorCacheLike = {
      load: () => new Map(),
      saveEmbeddings(entries) {
        for (const entry of entries) savedRaw.set(entry.id, [...entry.vector])
        return true
      },
      saveEmbedding(id, _revision, _fingerprint, vector) {
        savedRaw.set(id, [...vector])
        return true
      },
      deleteEmbedding(id) {
        savedRaw.delete(id)
      },
      resetModel() {
        savedRaw.clear()
      },
      close() {},
    }

    const rawVectors: Record<string, number[]> = {
      'best': [3e200, 4e200, 0],
      'mid': [2e200, 1e200, 2e200],
      'low': [-1e200, 3e200, 0],
      'query': [6e-200, 8e-200, 0],
    }
    const candidates: SemanticCandidate[] = [
      { id: 'low', revision: 'r1', text: 'low' },
      { id: 'mid', revision: 'r1', text: 'mid' },
      { id: 'best', revision: 'r1', text: 'best' },
    ]
    const index = new SemanticIndex(cache)
    const getRawVector = (key: string): number[] => {
      const vec = rawVectors[key]
      if (vec === undefined) throw new Error(`missing raw vector: ${key}`)
      return vec
    }

    // Omitting maxNewEmbeddings under readOnly: true defaults to query-only (<= 1 embedding; 0 cold candidate embeddings).
    const defaultReadOnlyTexts: string[] = []
    const defaultReadOnlyRes = await index.recall(candidates, 'query', {
      fingerprint: 'fp-extreme',
      embedBatch: async (texts) => {
        defaultReadOnlyTexts.push(...texts)
        return texts.map(t => getRawVector(t))
      },
      limit: 3,
      keywordIds: [],
      signal: new AbortController().signal,
      isCurrent: () => true,
      readOnly: true,
      minSimilarity: -1,
    })
    expect(defaultReadOnlyTexts.length).toBeLessThanOrEqual(1)
    expect(defaultReadOnlyRes).toMatchObject({ mode: 'keyword', reason: 'index-incomplete', embedded: 0, missing: 3 })
    expect(savedRaw.size).toBe(0)

    // Explicit maxNewEmbeddings: 32 under readOnly: true defers persistence while keeping raw vectors for faithful flush.
    const readOnlyRes = await index.recall(candidates, 'query', {
      fingerprint: 'fp-extreme',
      embedBatch: async texts => texts.map(t => getRawVector(t)),
      limit: 3,
      keywordIds: [],
      signal: new AbortController().signal,
      isCurrent: () => true,
      readOnly: true,
      maxNewEmbeddings: 32,
      minSimilarity: -1,
    })
    expect(readOnlyRes.mode).toBe('hybrid')
    expect(readOnlyRes.ids).toEqual(['best', 'mid', 'low'])
    expect(savedRaw.size).toBe(0)

    // Subsequent writable recall flushes the EXACT original upstream vectors (not unit-normalized copies).
    const writeRes = await index.recall(candidates, 'query', {
      fingerprint: 'fp-extreme',
      embedBatch: async texts => texts.map(t => getRawVector(t)),
      limit: 3,
      keywordIds: [],
      signal: new AbortController().signal,
      isCurrent: () => true,
      minSimilarity: -1,
    })
    expect(writeRes.ids).toEqual(['best', 'mid', 'low'])
    expect(savedRaw.get('best')).toEqual([3e200, 4e200, 0])
    expect(savedRaw.get('mid')).toEqual([2e200, 1e200, 2e200])
    expect(savedRaw.get('low')).toEqual([-1e200, 3e200, 0])
  })

  it('serves repeated queries from LRU cache with 0 duplicate upstream calls and clears on fingerprint switch or clear()', async () => {
    expect(DEFAULT_SEMANTIC_QUERY_CACHE_MAX_ENTRIES).toBe(128)
    expect(DEFAULT_SEMANTIC_QUERY_CACHE_TTL_MS).toBe(10 * 60_000)

    let now = 10_000
    const index = new SemanticIndex(undefined, {
      queryCacheMaxEntries: 2,
      queryCacheTtlMs: 5_000,
      now: () => now,
    })
    const candidates: SemanticCandidate[] = [
      { id: 'a', revision: '1', text: 'doc-a' },
      { id: 'b', revision: '1', text: 'doc-b' },
    ]
    const queryCalls: string[] = []
    const embedBatch = async (texts: readonly string[], _signal: AbortSignal, meta?: { readonly purpose: 'candidates' | 'query' }) => {
      if (meta?.purpose === 'query') queryCalls.push(...texts)
      return texts.map(t => (t === 'doc-a' || t.includes('alpha') ? [1, 0] : [0, 1]))
    }
    const baseOpts = {
      fingerprint: 'fp-1',
      embedBatch,
      limit: 5,
      keywordIds: [] as string[],
      isCurrent: () => true,
    }

    // Call 1 warms candidates + query 'alpha'
    const first = await index.recall(candidates, 'alpha', { ...baseOpts, signal: new AbortController().signal })
    expect(first.ids).toEqual(['a'])
    expect(queryCalls).toEqual(['alpha'])

    // Call 2 (exact repeat) & Call 3 (normalized whitespace repeat) hit query cache -> 0 upstream query calls!
    const second = await index.recall(candidates, 'alpha', { ...baseOpts, signal: new AbortController().signal })
    const third = await index.recall(candidates, '  alpha  ', { ...baseOpts, signal: new AbortController().signal })
    expect(second.ids).toEqual(['a'])
    expect(third.ids).toEqual(['a'])
    expect(queryCalls).toEqual(['alpha'])

    // Fill second LRU slot ('beta'), refresh 'alpha', then insert 'gamma' -> evicts 'beta'.
    await index.recall(candidates, 'beta', { ...baseOpts, signal: new AbortController().signal })
    await index.recall(candidates, 'alpha', { ...baseOpts, signal: new AbortController().signal })
    await index.recall(candidates, 'gamma', { ...baseOpts, signal: new AbortController().signal })
    expect(queryCalls).toEqual(['alpha', 'beta', 'gamma'])

    // 'alpha' is still cached; 'beta' was evicted and re-embeds.
    await index.recall(candidates, 'alpha', { ...baseOpts, signal: new AbortController().signal })
    expect(queryCalls).toEqual(['alpha', 'beta', 'gamma'])
    await index.recall(candidates, 'beta', { ...baseOpts, signal: new AbortController().signal })
    expect(queryCalls).toEqual(['alpha', 'beta', 'gamma', 'beta'])

    // TTL expiration invalidates cached query.
    now += 5_001
    await index.recall(candidates, 'beta', { ...baseOpts, signal: new AbortController().signal })
    expect(queryCalls).toEqual(['alpha', 'beta', 'gamma', 'beta', 'beta'])

    // SemanticIndex.clear() clears both candidate and query caches.
    index.clear()
    await index.recall(candidates, 'beta', { ...baseOpts, signal: new AbortController().signal })
    expect(queryCalls).toEqual(['alpha', 'beta', 'gamma', 'beta', 'beta', 'beta'])

    // Fingerprint switch clears query cache immediately.
    await index.recall(candidates, 'beta', { ...baseOpts, fingerprint: 'fp-2', signal: new AbortController().signal })
    expect(queryCalls).toEqual(['alpha', 'beta', 'gamma', 'beta', 'beta', 'beta', 'beta'])
  })

  it('coalesces concurrent identical recall queries and isolates per-caller AbortSignal cancellations', async () => {
    const index = new SemanticIndex()
    const candidates: SemanticCandidate[] = [{ id: 'a', revision: '1', text: 'doc-a' }]

    // Pre-warm candidate so concurrent recalls hit the query phase together.
    await index.warm(candidates, {
      fingerprint: 'fp-coal',
      embedBatch: async texts => texts.map(() => [1, 0]),
      signal: new AbortController().signal,
      isCurrent: () => true,
    })

    let queryCalls = 0
    let observedSignal: AbortSignal | undefined
    const gate = deferred<number[][]>()

    const embedBatch = async (_texts: readonly string[], signal: AbortSignal) => {
      queryCalls += 1
      observedSignal = signal
      return gate.promise
    }

    const ctrlA = new AbortController()
    const ctrlB = new AbortController()
    const callA = index.recall(candidates, 'shared question', {
      fingerprint: 'fp-coal',
      embedBatch,
      limit: 5,
      keywordIds: [],
      signal: ctrlA.signal,
      isCurrent: () => true,
    })
    const callB = index.recall(candidates, 'shared question', {
      fingerprint: 'fp-coal',
      embedBatch,
      limit: 5,
      keywordIds: [],
      signal: ctrlB.signal,
      isCurrent: () => true,
    })

    expect(queryCalls).toBe(1)

    // Aborting caller A rejects only A; shared upstream signal stays active for B!
    const reasonA = new Error('caller A stopped')
    ctrlA.abort(reasonA)
    await expect(callA).rejects.toBe(reasonA)
    expect(observedSignal?.aborted).toBe(false)

    gate.resolve([[1, 0]])
    const resB = await callB
    expect(resB.mode).toBe('hybrid')
    expect(resB.ids).toEqual(['a'])

    // Repeat after coalesced completion hits cache with 0 additional calls.
    const resC = await index.recall(candidates, 'shared question', {
      fingerprint: 'fp-coal',
      embedBatch,
      limit: 5,
      keywordIds: [],
      signal: new AbortController().signal,
      isCurrent: () => true,
    })
    expect(resC.ids).toEqual(['a'])
    expect(queryCalls).toBe(1)

    // When ALL concurrent waiters abort, underlying fetch aborts and nothing is cached.
    let secondSignal: AbortSignal | undefined
    const gate2 = deferred<number[][]>()
    const embedBatch2 = async (_texts: readonly string[], signal: AbortSignal) => {
      queryCalls += 1
      secondSignal = signal
      return gate2.promise
    }
    const ctrl1 = new AbortController()
    const ctrl2 = new AbortController()
    const p1 = index.recall(candidates, 'abort-both', {
      fingerprint: 'fp-coal',
      embedBatch: embedBatch2,
      limit: 5,
      keywordIds: [],
      signal: ctrl1.signal,
      isCurrent: () => true,
    })
    const p2 = index.recall(candidates, 'abort-both', {
      fingerprint: 'fp-coal',
      embedBatch: embedBatch2,
      limit: 5,
      keywordIds: [],
      signal: ctrl2.signal,
      isCurrent: () => true,
    })
    expect(queryCalls).toBe(2)

    ctrl1.abort(new Error('first abort'))
    await expect(p1).rejects.toThrow('first abort')
    expect(secondSignal?.aborted).toBe(false)

    ctrl2.abort(new Error('second abort'))
    await expect(p2).rejects.toThrow('second abort')
    expect(secondSignal?.aborted).toBe(true)

    gate2.resolve([[1, 0]])
    await Promise.resolve()

    const afterAbort = await index.recall(candidates, 'abort-both', {
      fingerprint: 'fp-coal',
      embedBatch: async () => {
        queryCalls += 1
        return [[1, 0]]
      },
      limit: 5,
      keywordIds: [],
      signal: new AbortController().signal,
      isCurrent: () => true,
    })
    expect(afterAbort.mode).toBe('hybrid')
    expect(queryCalls).toBe(3)
  })

  it('preserves maxNewEmbeddings budget semantics and never caches failed or invalid query vectors', async () => {
    const index = new SemanticIndex()
    const candidates: SemanticCandidate[] = [{ id: 'a', revision: '1', text: 'doc-a' }]
    const calls: string[] = []
    let failNextQuery = false
    const embed = async (text: string): Promise<number[]> => {
      calls.push(text)
      if (text === 'budget-q' && failNextQuery) {
        failNextQuery = false
        throw new Error('transient error')
      }
      return [1, 0]
    }
    const opts = {
      fingerprint: 'fp-budget',
      embed,
      limit: 5,
      keywordIds: ['a'],
      maxNewEmbeddings: 1,
      signal: new AbortController().signal,
      isCurrent: () => true,
    }

    // Budget=1: embeds candidate 'doc-a', exhausts budget before query.
    const step1 = await index.recall(candidates, 'budget-q', opts)
    expect(step1).toMatchObject({ mode: 'keyword', reason: 'embedding-budget-exhausted', embedded: 1, complete: true })
    expect(calls).toEqual(['doc-a'])

    // Transient failure on query must NOT be cached.
    failNextQuery = true
    const step2 = await index.recall(candidates, 'budget-q', opts)
    expect(step2).toMatchObject({ mode: 'keyword', reason: 'embedding-failed' })
    expect(calls).toEqual(['doc-a', 'budget-q'])

    // Retry succeeds and caches 'budget-q'.
    const step3 = await index.recall(candidates, 'budget-q', opts)
    expect(step3).toMatchObject({ mode: 'hybrid', ids: ['a'] })
    expect(calls).toEqual(['doc-a', 'budget-q', 'budget-q'])

    // Subsequent call serves 'budget-q' from cache with 0 upstream calls!
    const step4 = await index.recall(candidates, 'budget-q', opts)
    expect(step4).toMatchObject({ mode: 'hybrid', ids: ['a'] })
    expect(calls).toEqual(['doc-a', 'budget-q', 'budget-q'])
  })

  it('actively aborts detached in-flight query AbortControllers on clear() and fingerprint switch with zero unhandled rejections', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      const index = new SemanticIndex()
      const candidates: SemanticCandidate[] = [{ id: 'a', revision: '1', text: 'doc-a' }]

      await index.warm(candidates, {
        fingerprint: 'fp-clear-1',
        embedBatch: async texts => texts.map(() => [1, 0]),
        signal: new AbortController().signal,
        isCurrent: () => true,
      })

      // Case 1: Explicit clear() aborts an abort-aware in-flight detached query immediately.
      let observedSignal1: AbortSignal | undefined
      const started1 = deferred<undefined>()
      const embedAbortAware = async (_texts: readonly string[], signal: AbortSignal): Promise<number[][]> => {
        observedSignal1 = signal
        started1.resolve(undefined)
        return await new Promise<number[][]>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            const reason: unknown = signal.reason
            reject(reason instanceof Error ? reason : new DOMException('aborted', 'AbortError'))
          }, { once: true })
        })
      }

      const call1 = index.recall(candidates, 'in-flight-clear-query', {
        fingerprint: 'fp-clear-1',
        embedBatch: embedAbortAware,
        limit: 5,
        keywordIds: ['a'],
        signal: new AbortController().signal,
        isCurrent: () => true,
      })
      await started1.promise
      expect(observedSignal1?.aborted).toBe(false)

      index.clear()
      expect(observedSignal1?.aborted).toBe(true)
      expect(observedSignal1?.reason).toBeInstanceOf(DOMException)
      expect((observedSignal1?.reason as DOMException).name).toBe('AbortError')
      expect((observedSignal1?.reason as DOMException).message).toContain('Semantic index cleared')

      const res1 = await call1
      expect(res1).toMatchObject({ mode: 'keyword', reason: 'index-incomplete', ids: ['a'] })

      // Case 2: Fingerprint switch also aborts stubborn signal-ignoring in-flight queries and falls back cleanly.
      await index.warm(candidates, {
        fingerprint: 'fp-old',
        embedBatch: async texts => texts.map(() => [1, 0]),
        signal: new AbortController().signal,
        isCurrent: () => true,
      })

      let observedOldSignal: AbortSignal | undefined
      const startedOld = deferred<undefined>()
      const stubbornGate = deferred<number[][]>()
      const embedStubborn = async (_texts: readonly string[], signal: AbortSignal): Promise<number[][]> => {
        observedOldSignal = signal
        startedOld.resolve(undefined)
        return stubbornGate.promise
      }

      const oldRecall = index.recall(candidates, 'abandoned-fingerprint-query', {
        fingerprint: 'fp-old',
        embedBatch: embedStubborn,
        limit: 5,
        keywordIds: ['a'],
        signal: new AbortController().signal,
        isCurrent: () => true,
      })
      await startedOld.promise
      expect(observedOldSignal?.aborted).toBe(false)

      const newRecall = await index.recall(candidates, 'fresh-fingerprint-query', {
        fingerprint: 'fp-new',
        embedBatch: async texts => texts.map(() => [1, 0]),
        limit: 5,
        keywordIds: ['a'],
        signal: new AbortController().signal,
        isCurrent: () => true,
      })
      expect(newRecall).toMatchObject({ mode: 'hybrid', ids: ['a'] })
      expect(observedOldSignal?.aborted).toBe(true)
      expect((observedOldSignal?.reason as DOMException).name).toBe('AbortError')

      // Old recall resolves cleanly without waiting on stubbornGate.
      const oldResult = await oldRecall
      expect(oldResult).toMatchObject({ mode: 'keyword', reason: 'index-incomplete', ids: ['a'] })

      // Rejecting the abandoned upstream promise later MUST NOT emit an unhandledRejection.
      stubbornGate.reject(new Error('late upstream socket reset'))
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('fails closed on cloud warm() when both budgetLedger and reserveBudget are omitted or when reserveBudget throws', async () => {
    const index = new SemanticIndex()
    const candidates: SemanticCandidate[] = [
      { id: 'c1', revision: '1', text: 'cloud warm candidate one' },
      { id: 'c2', revision: '1', text: 'cloud warm candidate two' },
    ]
    let upstreamCalls = 0
    const embedBatch = async (texts: readonly string[]) => {
      upstreamCalls += 1
      return texts.map(() => [1, 0])
    }

    // 1. Cloud provider without budgetLedger or reserveBudget MUST fail closed (0 warmed, 0 upstream calls).
    const noBudgetWarmed = await index.warm(candidates, {
      fingerprint: 'fp-cloud-fail-closed',
      embedBatch,
      signal: new AbortController().signal,
      isCurrent: () => true,
      isCloudProvider: true,
    })
    expect(noBudgetWarmed).toBe(0)
    expect(upstreamCalls).toBe(0)

    // 2. Throwing reserveBudget hook MUST also fail closed (0 warmed, 0 upstream calls).
    const throwingHookWarmed = await index.warm(candidates, {
      fingerprint: 'fp-cloud-fail-closed',
      embedBatch,
      signal: new AbortController().signal,
      isCurrent: () => true,
      isCloudProvider: true,
      reserveBudget: () => {
        throw new Error('budget store unavailable')
      },
    })
    expect(throwingHookWarmed).toBe(0)
    expect(upstreamCalls).toBe(0)

    // 3. Explicit allowing reserveBudget proceeds normally.
    const allowedWarmed = await index.warm(candidates, {
      fingerprint: 'fp-cloud-fail-closed',
      embedBatch,
      signal: new AbortController().signal,
      isCurrent: () => true,
      isCloudProvider: true,
      reserveBudget: () => true,
    })
    expect(allowedWarmed).toBe(2)
    expect(upstreamCalls).toBe(1)
  })
})
