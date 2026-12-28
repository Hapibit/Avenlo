import { expect, it } from 'vitest'
import type { SemanticCandidate, SemanticIndex } from '../src/semantic.ts'

type Options = Parameters<SemanticIndex['recall']>[2]

function options(overrides: Partial<Options> = {}): Options {
  return {
    fingerprint: 'model-a', embed: async () => [1, 0], limit: 20, keywordIds: [],
    signal: new AbortController().signal, isCurrent: () => true, ...overrides,
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

it('fuses all visible cosine ranks with keyword ranks using Mneme RRF', async () => {
  const { SemanticIndex } = await import('../src/semantic.ts')
  const vectors: Record<string, number[]> = {
    query: [1, 0], red: [1, 0], green: [0.8, 0.6], blue: [0, 1],
  }
  const result = await new SemanticIndex().recall([
    { id: 'red', revision: '1', text: 'red' },
    { id: 'green', revision: '1', text: 'green' },
    { id: 'blue', revision: '1', text: 'blue' },
  ], 'query', {
    fingerprint: 'model-a', embed: async text => vectors[text]!, limit: 3,
    keywordIds: ['blue'], signal: new AbortController().signal, isCurrent: () => true,
  })
  expect(result).toEqual({ mode: 'hybrid', ids: ['blue', 'red', 'green'], embedded: 3, missing: 0, complete: true })
})

it('limits ranking to current supplied candidates, even if an excluded vector was cached first', async () => {
  const { SemanticIndex } = await import('../src/semantic.ts')
  const index = new SemanticIndex()
  const hidden = { id: 'hidden', revision: '1', text: 'hidden' }
  const shown = { id: 'shown', revision: '1', text: 'shown' }
  const embed = async (text: string) => text === 'shown' ? [0.6, 0.8] : [1, 0]
  await index.recall([hidden, shown], 'query', options({ embed }))
  const result = await index.recall([shown], 'query', options({ embed, limit: 1, keywordIds: ['hidden'] }))
  expect(result).toEqual({ mode: 'hybrid', ids: ['shown'], embedded: 1, missing: 0, complete: true })
})

it('deduplicates and filters keyword ranks before stable RRF tie breaking', async () => {
  const { SemanticIndex } = await import('../src/semantic.ts')
  const index = new SemanticIndex()
  const candidates = [
    { id: 'a', revision: '1', text: 'a' },
    { id: 'b', revision: '1', text: 'b' },
  ]
  const result = await index.recall(candidates, 'query', options({ keywordIds: ['outside', 'b', 'b', 'a'] }))
  expect(result.ids).toEqual(['b', 'a'])
})

it('rebuilds vectors after a same-dimension fingerprint change', async () => {
  const { SemanticIndex } = await import('../src/semantic.ts')
  const index = new SemanticIndex()
  const candidates = [
    { id: 'a', revision: '1', text: 'a' },
    { id: 'b', revision: '1', text: 'b' },
  ]
  const oldEmbed = async (text: string) => text === 'b' ? [0.6, 0.8] : [1, 0]
  let newCandidateEmbeddings = 0
  const newEmbed = async (text: string) => {
    if (text !== 'query') newCandidateEmbeddings++
    return text === 'a' ? [0.6, 0.8] : [1, 0]
  }
  expect((await index.recall(candidates, 'query', options({ embed: oldEmbed }))).ids).toEqual(['a', 'b'])
  expect((await index.recall(candidates, 'query', options({ fingerprint: 'model-b', embed: newEmbed }))).ids).toEqual(['b', 'a'])
  expect(newCandidateEmbeddings).toBe(2)
})

it('replaces a cached vector when the content revision changes', async () => {
  const { SemanticIndex } = await import('../src/semantic.ts')
  const index = new SemanticIndex()
  const sent: string[] = []
  const embed = async (text: string) => { sent.push(text); return [1, 0] }
  await index.recall([{ id: 'a', revision: '1', text: 'old' }], 'query', options({ embed }))
  await index.recall([{ id: 'a', revision: '2', text: 'new' }], 'query', options({ embed }))
  expect(sent).toEqual(['old', 'query', 'new', 'query'])
})

it('does not cache or return a row revoked while its embedding is pending', async () => {
  const { SemanticIndex } = await import('../src/semantic.ts')
  const index = new SemanticIndex()
  const pending = deferred<number[]>()
  const started = deferred<undefined>()
  const candidate = { id: 'a', revision: '1', text: 'private' }
  let current = true
  let count = 0
  const embed = async (text: string) => {
    if (text !== 'private') return [1, 0]
    count++
    if (count > 1) return [1, 0]
    started.resolve(undefined)
    return pending.promise
  }
  const opts = options({ embed, keywordIds: ['a'], isCurrent: () => current })
  const first = index.recall([candidate], 'query', opts)
  await started.promise
  current = false
  pending.resolve([1, 0])
  expect((await first).ids).toEqual([])
  current = true
  expect((await index.recall([candidate], 'query', opts)).mode).toBe('hybrid')
  expect(count).toBe(2)
})

it('does not delay sending a checked candidate into a later revoked microtask', async () => {
  const { SemanticIndex } = await import('../src/semantic.ts')
  let current = true, sentAfterRevocation = false
  queueMicrotask(() => { current = false })
  await new SemanticIndex().recall([{ id: 'a', revision: '1', text: 'a' }], 'query', options({
    isCurrent: () => current,
    embed: async () => { if (!current) sentAfterRevocation = true; return [1, 0] },
  }))
  expect(sentAfterRevocation).toBe(false)
})

it.each(['invalidate', 'clear'] as const)('%s fences an in-flight result even when the caller still considers it current', async (operation) => {
  const { SemanticIndex } = await import('../src/semantic.ts')
  const index = new SemanticIndex()
  const pending = deferred<number[]>()
  const started = deferred<undefined>()
  const candidate = { id: 'a', revision: '1', text: 'a' }
  let count = 0
  const embed = async (text: string) => {
    if (text !== 'a') return [1, 0]
    count++
    if (count > 1) return [1, 0]
    started.resolve(undefined)
    return pending.promise
  }
  const opts = options({ embed, keywordIds: ['a'] })
  const first = index.recall([candidate], 'query', opts)
  await started.promise
  if (operation === 'invalidate') index.invalidate('a')
  else index.clear()
  pending.resolve([1, 0])
  expect((await first).mode).toBe('keyword')
  expect((await index.recall([candidate], 'query', opts)).mode).toBe('hybrid')
  expect(count).toBe(2)
})

it('does not let an old fingerprint overwrite a newer in-flight index', async () => {
  const { SemanticIndex } = await import('../src/semantic.ts')
  const index = new SemanticIndex()
  const pending = deferred<number[]>()
  const started = deferred<undefined>()
  const candidate = { id: 'a', revision: '1', text: 'a' }
  const oldEmbed = async (text: string) => {
    if (text === 'a') { started.resolve(undefined); return pending.promise }
    return [1, 0]
  }
  let newCandidates = 0
  const newEmbed = async (text: string) => { if (text === 'a') newCandidates++; return [0, 1] }
  const oldRun = index.recall([candidate], 'query', options({ embed: oldEmbed }))
  await started.promise
  expect((await index.recall([candidate], 'query', options({ fingerprint: 'model-b', embed: newEmbed }))).mode).toBe('hybrid')
  pending.resolve([1, 0])
  expect((await oldRun).mode).toBe('keyword')
  expect((await index.recall([candidate], 'query', options({ fingerprint: 'model-b', embed: newEmbed }))).mode).toBe('hybrid')
  expect(newCandidates).toBe(1)
})

it('runs hybrid-partial RRF within budget and upgrades to hybrid once the visible index is complete', async () => {
  const { SemanticIndex } = await import('../src/semantic.ts')
  const index = new SemanticIndex()
  const candidates: SemanticCandidate[] = Array.from(
    { length: 40 },
    (_, id) => ({ id: String(id), revision: '1', text: `row-${id}` }),
  )
  const calls: string[] = []
  const embed = async (text: string) => {
    calls.push(text)
    if (text === 'query') return [1, 0]
    return text === 'row-5' ? [1, 0] : [0.6, 0.8]
  }
  const opts = options({ embed, keywordIds: ['39', '5'], limit: 3 })
  const first = await index.recall(candidates, 'query', opts)
  expect(first).toEqual({
    mode: 'hybrid-partial',
    ids: ['5', '39', '0'],
    embedded: 31,
    missing: 9,
    complete: false,
  })
  expect(calls).toHaveLength(32)
  expect(calls.at(-1)).toBe('query')

  const second = await index.recall(candidates, 'query', opts)
  expect(second).toMatchObject({ mode: 'hybrid', embedded: 40, missing: 0, complete: true })
  expect(calls).toHaveLength(42)
  expect(calls.at(-1)).toBe('query')
})

it('makes progress with a one-call budget while counting the query as an embedding', async () => {
  const { SemanticIndex } = await import('../src/semantic.ts')
  const index = new SemanticIndex()
  const calls: string[] = []
  const opts = options({ maxNewEmbeddings: 1, embed: async (text) => { calls.push(text); return [1, 0] }, keywordIds: ['a'] })
  const candidates = [{ id: 'a', revision: '1', text: 'a' }]
  expect(await index.recall(candidates, 'query', opts)).toEqual({
    mode: 'keyword', reason: 'embedding-budget-exhausted', ids: ['a'], embedded: 1, missing: 0, complete: true,
  })
  expect(calls).toEqual(['a'])
  expect((await index.recall(candidates, 'query', opts)).mode).toBe('hybrid')
  expect(calls).toEqual(['a', 'query'])
})

it.each([{ vector: [] }, { vector: [0, 0] }, { vector: [Number.NaN, 1] }, { vector: [Number.POSITIVE_INFINITY, 1] }])('falls back for an invalid candidate vector %#', async ({ vector }) => {
  const { SemanticIndex } = await import('../src/semantic.ts')
  const index = new SemanticIndex()
  const result = await index.recall([{ id: 'a', revision: '1', text: 'a' }], 'query', options({
    embed: async () => vector, keywordIds: ['a'],
  }))
  expect(result).toEqual({ mode: 'keyword', reason: 'index-incomplete', ids: ['a'], embedded: 0, missing: 1, complete: false })
})

it('rejects a sparse vector instead of treating its missing element as finite', async () => {
  const { SemanticIndex } = await import('../src/semantic.ts')
  const sparse = new Array<number>(2)
  sparse[0] = 1
  const result = await new SemanticIndex().recall([{ id: 'a', revision: '1', text: 'a' }], 'query', options({
    embed: async text => text === 'a' ? sparse : [1, 0], keywordIds: ['a'],
  }))
  expect(result).toEqual({ mode: 'keyword', reason: 'index-incomplete', ids: ['a'], embedded: 0, missing: 1, complete: false })
})

it('never mixes candidate vectors with inconsistent dimensions', async () => {
  const { SemanticIndex } = await import('../src/semantic.ts')
  const index = new SemanticIndex()
  const candidates = [{ id: 'a', revision: '1', text: 'a' }, { id: 'b', revision: '1', text: 'b' }]
  const result = await index.recall(candidates, 'query', options({
    embed: async text => text === 'b' ? [1, 0, 0] : [1, 0], keywordIds: ['b'],
  }))
  expect(result.mode).toBe('keyword')
  expect(result.reason).toBe('index-incomplete')
  expect(result.missing).toBeGreaterThan(0)
  expect((await index.recall(candidates, 'query', options())).mode).toBe('hybrid')
})

it('invalidates cached candidate dimensions when the query dimension changes', async () => {
  const { SemanticIndex } = await import('../src/semantic.ts')
  const index = new SemanticIndex()
  const candidates = [{ id: 'a', revision: '1', text: 'a' }]
  let candidateCalls = 0
  const embed = async (text: string) => {
    if (text === 'a') { candidateCalls++; return [1, 0] }
    return [1, 0, 0]
  }
  const first = await index.recall(candidates, 'query', options({ embed, keywordIds: ['a'] }))
  expect(first.mode).toBe('keyword')
  expect(first.reason).toBe('dimension-mismatch')
  expect(first.complete).toBe(false)
  await index.recall(candidates, 'query', options({ embed }))
  expect(candidateCalls).toBe(2)
})

it('reports upstream failure without exposing the input or upstream error', async () => {
  const { SemanticIndex } = await import('../src/semantic.ts')
  const index = new SemanticIndex()
  const result = await index.recall([{ id: 'a', revision: '1', text: 'private-note' }], 'private-query', options({
    embed: async (text) => { if (text === 'private-query') throw new Error('private-upstream-error'); return [1, 0] },
    keywordIds: ['a'],
  }))
  expect(result.mode).toBe('keyword')
  expect(result.reason).toBe('embedding-failed')
  expect(JSON.stringify(result)).not.toContain('private')
})

it('propagates caller cancellation even when a pending embedder ignores the signal', async () => {
  const { SemanticIndex } = await import('../src/semantic.ts')
  const index = new SemanticIndex()
  const pending = deferred<number[]>()
  const started = deferred<undefined>()
  const controller = new AbortController()
  const promise = index.recall([{ id: 'a', revision: '1', text: 'a' }], 'query', options({
    signal: controller.signal, embed: async () => { started.resolve(undefined); return pending.promise },
  }))
  await started.promise
  controller.abort(new Error('cancelled by caller'))
  pending.resolve([1, 0])
  await expect(promise).rejects.toThrow('cancelled by caller')
})

it('stops waiting promptly after cancellation even if the embedder never responds', async () => {
  const { SemanticIndex } = await import('../src/semantic.ts')
  const pending = deferred<number[]>()
  const started = deferred<undefined>()
  const controller = new AbortController()
  const recall = new SemanticIndex().recall([{ id: 'a', revision: '1', text: 'a' }], 'query', options({
    signal: controller.signal, embed: async () => { started.resolve(undefined); return pending.promise },
  }))
  await started.promise
  controller.abort(new Error('cancelled by caller'))
  const observed = await Promise.race([
    recall.then(() => 'completed', (error: unknown) => error instanceof Error ? error.message : 'other error'),
    new Promise<string>(resolve => setTimeout(() =>{  resolve('timed out') }, 100)),
  ])
  pending.resolve([1, 0])
  await expect(recall).rejects.toThrow('cancelled by caller')
  expect(observed).toBe('cancelled by caller')
})

it('drops cached entries and excludes a candidate revoked during query embedding', async () => {
  const { SemanticIndex } = await import('../src/semantic.ts')
  const index = new SemanticIndex()
  const pending = deferred<number[]>()
  const started = deferred<undefined>()
  const candidate = { id: 'a', revision: '1', text: 'a' }
  let current = true, candidateCalls = 0
  const embed = async (text: string) => {
    if (text === 'a') { candidateCalls++; return [1, 0] }
    if (candidateCalls === 1) { started.resolve(undefined); return pending.promise }
    return [1, 0]
  }
  const opts = options({ embed, keywordIds: ['a'], isCurrent: () => current })
  const first = index.recall([candidate], 'query', opts)
  await started.promise
  current = false
  pending.resolve([1, 0])
  expect((await first).ids).toEqual([])
  current = true
  expect((await index.recall([candidate], 'query', opts)).mode).toBe('hybrid')
  expect(candidateCalls).toBe(2)
})

it('supports extreme finite nonzero vectors without overflowing cosine ranking', async () => {
  const { SemanticIndex } = await import('../src/semantic.ts')
  const candidates = [{ id: 'opposite', revision: '1', text: 'opposite' }, { id: 'same', revision: '1', text: 'same' }]
  const result = await new SemanticIndex().recall(candidates, 'query', options({
    minSimilarity: -1,
    embed: async text => text === 'opposite' ? [-1e308, 0] : [1e308, 0],
  }))
  expect(result.mode).toBe('hybrid')
  expect(result.ids).toEqual(['same', 'opposite'])
})

it.each([0, 21, 1.5])('rejects a result limit outside integer 1–20: %s', async (limit) => {
  const { SemanticIndex } = await import('../src/semantic.ts')
  await expect(new SemanticIndex().recall([], 'query', options({ limit }))).rejects.toThrow('memory: search limit must be 1–20')
})

it('batches candidate embeddings in chunks of 16 via embedTextsDetailed and persists through resident WAL VectorCache', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const nodePath = await import('node:path')
  const { vi } = await import('vitest')
  const { SemanticIndex } = await import('../src/semantic.ts')
  const { closeCoreDb } = await import('../src/core-db.ts')
  const { createRuntimeVectorCache, MemoryRuntimeDb } = await import('../src/runtime-db.ts')

  const dir = await mkdtemp(nodePath.join(tmpdir(), 'avenlo-semantic-batch-'))
  const db = new MemoryRuntimeDb(dir)
  const cache = createRuntimeVectorCache(db)
  const index = new SemanticIndex(cache)
  const batchSizes: number[] = []

  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(typeof init.body === 'string' ? init.body : '') as { input: string[] }
    batchSizes.push(body.input.length)
    const data = body.input.map((text, idx) => ({
      index: idx,
      embedding: text === 'row-20' || text === 'target-query' ? [1, 0] : [0, 1],
    }))
    return new Response(JSON.stringify({ data }), { status: 200 })
  })
  vi.stubGlobal('fetch', fetchMock)

  try {
    const candidates: SemanticCandidate[] = Array.from(
      { length: 35 },
      (_, i) => ({ id: `id-${i}`, revision: 'r1', text: `row-${i}` }),
    )
    const embeddingConfig = { baseUrl: 'http://127.0.0.1:19999/v1', model: 'batch-embed', dimensions: 2 }
    const first = await index.recall(candidates, 'target-query', {
      fingerprint: 'fp-batch',
      embeddingConfig,
      limit: 3,
      keywordIds: [],
      signal: new AbortController().signal,
      isCurrent: () => true,
    })
    expect(first).toMatchObject({
      mode: 'hybrid-partial',
      embedded: 31,
      missing: 4,
      complete: false,
    })
    expect(first.ids[0]).toBe('id-20')
    // 31 candidates chunked into 16 + 15, plus 1 query batch = 3 HTTP requests!
    expect(batchSizes).toEqual([16, 15, 1])

    batchSizes.length = 0
    const second = await index.recall(candidates, 'target-query', {
      fingerprint: 'fp-batch',
      embeddingConfig,
      limit: 3,
      keywordIds: [],
      signal: new AbortController().signal,
      isCurrent: () => true,
    })
    expect(second).toMatchObject({
      mode: 'hybrid',
      embedded: 35,
      missing: 0,
      complete: true,
    })
    // Remaining 4 candidates in 1 batch + 1 query = 2 HTTP requests!
    expect(batchSizes).toEqual([4, 1])

    // Cold reopen from the resident WAL SQLite file loads all 35 vectors without re-embedding candidates.
    index.close()
    db.close()
    const reopenedDb = new MemoryRuntimeDb(dir)
    const reopenedCache = createRuntimeVectorCache(reopenedDb)
    const reopenedIndex = new SemanticIndex(reopenedCache)
    batchSizes.length = 0
    const third = await reopenedIndex.recall(candidates, 'target-query', {
      fingerprint: 'fp-batch',
      embeddingConfig,
      limit: 3,
      keywordIds: [],
      signal: new AbortController().signal,
      isCurrent: () => true,
    })
    expect(third.mode).toBe('hybrid')
    expect(batchSizes).toEqual([1])
    reopenedIndex.close()
    reopenedDb.close()
    expect(reopenedCache.saveEmbeddings([{ id: 'after-close', revision: 'r1', vector: [1, 0] }], 'fp-batch')).toBe(false)
  } finally {
    index.close()
    db.close()
    closeCoreDb(dir)
    vi.unstubAllGlobals()
    await rm(dir, { recursive: true, force: true })
  }
})

it('filters cosine similarities below MIN_COSINE_SIMILARITY (0.25) and avoids polluting useCount/lastUsedAt on zero hits', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const nodePath = await import('node:path')
  const { vi } = await import('vitest')
  const { SessionId } = await import('@deepseek-ai/dsh-session')
  const { MIN_COSINE_SIMILARITY, SemanticIndex } = await import('../src/semantic.ts')
  const { MemoryStore } = await import('../src/store.ts')

  expect(MIN_COSINE_SIMILARITY).toBe(0.25)

  const index = new SemanticIndex()
  const lowVector = [0.05, Math.sqrt(1 - 0.05 * 0.05)]
  const negVector = [-0.5, 0.866]
  const highVector = [0.9, 0.435]
  const lowOnly = await index.recall(
    [
      { id: 'low', revision: '1', text: 'low' },
      { id: 'neg', revision: '1', text: 'neg' },
    ],
    'query',
    options({
      embed: async text => text === 'query' ? [1, 0] : text === 'low' ? lowVector : negVector,
    }),
  )
  expect(lowOnly.mode).toBe('hybrid')
  expect(lowOnly.ids).toEqual([])

  const mixed = await index.recall(
    [
      { id: 'low', revision: '1', text: 'low' },
      { id: 'neg', revision: '1', text: 'neg' },
      { id: 'high', revision: '1', text: 'high' },
    ],
    'query',
    options({
      embed: async text => text === 'query' ? [1, 0] : text === 'low' ? lowVector : text === 'neg' ? negVector : highVector,
    }),
  )
  expect(mixed.ids).toEqual(['high'])

  const dir = await mkdtemp(nodePath.join(tmpdir(), 'avenlo-semantic-threshold-'))
  try {
    const view = { sessionId: SessionId('threshold-s1') }
    const store = await MemoryStore.open(dir, {
      embedding: { baseUrl: 'http://127.0.0.1:19999/v1', model: 'threshold-model', dimensions: 2 },
    })
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as { input: string | string[] }
      const inputs = Array.isArray(body.input) ? body.input : [body.input]
      return new Response(JSON.stringify({
        data: inputs.map((text, idx) => ({
          index: idx,
          embedding: text === '无关查询' ? [1, 0] : lowVector,
        })),
      }), { status: 200 })
    }))
    try {
      const created = (await store.remember({
        category: 'user_fact',
        text: '平时习惯喝黑咖啡',
        scope: { kind: 'global' },
        source: { sessionId: view.sessionId, seqs: [1], detail: '原话', nature: 'reported' },
      }, view)).record!
      expect(created.useCount).toBe(0)

      const recalled = await store.recallDetailed('无关查询', view)
      expect(recalled.mode).toBe('hybrid')
      expect(recalled.records).toEqual([])

      const after = store.get(created.id, view)!
      expect(after.useCount).toBe(0)
      expect(after.lastUsedAt).toBe(created.lastUsedAt)
    } finally {
      store.close()
      vi.unstubAllGlobals()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
