import { afterEach, expect, it, vi } from 'vitest'
import {
  BAILIAN_BEIJING_EMBEDDINGS_URL,
  BAILIAN_SINGAPORE_EMBEDDINGS_URL,
  EMBEDDING_BATCH_LIMIT,
  embedTextsDetailed,
  isOfficialBailianEmbeddingEndpoint,
  resolveEmbeddingsEndpoint,
} from '../src/embedding.ts'

afterEach(() => { vi.unstubAllGlobals() })

it('does not make a request until the reference embedder is configured', async () => {
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch)
  expect(await embedTextsDetailed({ baseUrl: '', model: '' }, ['synthetic note'])).toEqual({ vectors: null, reason: 'config-incomplete:baseUrl' })
  expect(fetch).not.toHaveBeenCalled()
})

it('uses Mneme compatible endpoint normalization and the configured model with finite vectors', async () => {
  const fetch = vi.fn(async () => new Response(JSON.stringify({ data: [{ embedding: [.25, -.5, 1] }] }), { status: 200 }))
  vi.stubGlobal('fetch', fetch)
  expect(await embedTextsDetailed({ baseUrl: 'http://127.0.0.1:1234/v1/', model: 'test-model', apiKey: 'synthetic-key' }, ['synthetic note'])).toEqual({ vectors: [[.25, -.5, 1]], reason: null })
  expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:1234/v1/embeddings', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ model: 'test-model', input: ['synthetic note'] }),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer synthetic-key' },
  }))
})

it('keeps a full embeddings endpoint and permits an explicitly configured unauthenticated local service', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    new Response(JSON.stringify({ data: [{ embedding: [1, 0] }] }), { status: 200 }))
  vi.stubGlobal('fetch', fetch)
  expect((await embedTextsDetailed({ baseUrl: 'http://localhost:1234/v1/embeddings', model: 'local' }, ['note'])).vectors?.[0]).toEqual([1, 0])
  expect(fetch.mock.calls[0]![0]).toBe('http://localhost:1234/v1/embeddings')
  expect(fetch.mock.calls[0]![1].headers).not.toHaveProperty('Authorization')
})

it('rejects malformed vectors and never returns an upstream error body containing private input', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('synthetic-private-body', { status: 401 })))
  expect(await embedTextsDetailed({ baseUrl: 'http://localhost/v1', model: 'local' }, ['synthetic-private-body'])).toEqual({ vectors: null, reason: 'http-401' })
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: [{ embedding: [1, null] }] }), { status: 200 })))
  expect(await embedTextsDetailed({ baseUrl: 'http://localhost/v1', model: 'local' }, ['note'])).toEqual({ vectors: null, reason: 'response-no-vector' })
})

it('rejects oversize text instead of silently embedding a truncated prefix', async () => {
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch)
  expect(await embedTextsDetailed({ baseUrl: 'http://localhost/v1', model: 'local' }, ['字'.repeat(8001)])).toEqual({ vectors: null, reason: 'input-too-long' })
  expect(fetch).not.toHaveBeenCalled()
})

it('preserves caller cancellation instead of treating a stopped operation as keyword fallback', async () => {
  const controller = new AbortController()
  vi.stubGlobal('fetch', vi.fn(async (_url: string, request: RequestInit) => {
    controller.abort(new Error('test cancelled'))
    request.signal!.throwIfAborted()
    return new Response()
  }))
  await expect(embedTextsDetailed({ baseUrl: 'http://localhost/v1', model: 'local' }, ['note'], controller.signal)).rejects.toThrow('test cancelled')
})

it('sends up to 16 texts via embedTextsDetailed, reorders by index, and validates dimensions and finite numbers', async () => {
  expect(EMBEDDING_BATCH_LIMIT).toBe(16)
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(typeof init.body === 'string' ? init.body : '') as { model: string; input: string[]; dimensions?: number }
    expect(Array.isArray(body.input)).toBe(true)
    expect(body.dimensions).toBe(2)
    return new Response(JSON.stringify({
      data: [
        { index: 2, embedding: [0, 1] },
        { index: 0, embedding: [1, 0] },
        { index: 1, embedding: [0.6, 0.8] },
      ],
    }), { status: 200 })
  })
  vi.stubGlobal('fetch', fetch)

  const res = await embedTextsDetailed(
    { baseUrl: 'http://127.0.0.1:1234/v1', model: 'batch-model', dimensions: 2 },
    ['first', 'second', 'third'],
  )
  expect(res).toEqual({
    vectors: [[1, 0], [0.6, 0.8], [0, 1]],
    reason: null,
  })
  expect(fetch).toHaveBeenCalledTimes(1)

  // Empty batch returns immediately with zero network calls.
  fetch.mockClear()
  expect(await embedTextsDetailed({ baseUrl: 'http://127.0.0.1:1234/v1', model: 'batch-model' }, [])).toEqual({
    vectors: [],
    reason: null,
  })
  expect(fetch).not.toHaveBeenCalled()

  // Rejects > 16 batch without network call.
  const oversizeBatch = Array.from({ length: 17 }, (_, i) => `item-${i}`)
  expect(await embedTextsDetailed({ baseUrl: 'http://127.0.0.1:1234/v1', model: 'batch-model' }, oversizeBatch)).toEqual({
    vectors: null,
    reason: 'batch-too-large',
  })
  expect(fetch).not.toHaveBeenCalled()

  // Rejects mismatched data length, duplicate index, non-finite numbers, or dimension mismatch.
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }), { status: 200 })))
  expect(await embedTextsDetailed({ baseUrl: 'http://127.0.0.1:1234/v1', model: 'batch-model' }, ['a', 'b'])).toEqual({
    vectors: null,
    reason: 'response-no-vector',
  })

  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    data: [{ index: 0, embedding: [1, 0] }, { index: 0, embedding: [0, 1] }],
  }), { status: 200 })))
  expect(await embedTextsDetailed({ baseUrl: 'http://127.0.0.1:1234/v1', model: 'batch-model' }, ['a', 'b'])).toEqual({
    vectors: null,
    reason: 'response-no-vector',
  })

  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    data: [{ index: 0, embedding: [1, 0] }, { index: 1, embedding: [1, 0, 0] }],
  }), { status: 200 })))
  expect(await embedTextsDetailed({ baseUrl: 'http://127.0.0.1:1234/v1', model: 'batch-model', dimensions: 2 }, ['a', 'b'])).toEqual({
    vectors: null,
    reason: 'dimension-mismatch',
  })
})

it('normalizes and validates both Beijing and Singapore Alibaba Cloud Bailian official endpoints', async () => {
  expect(resolveEmbeddingsEndpoint('https://dashscope.aliyuncs.com')).toBe(BAILIAN_BEIJING_EMBEDDINGS_URL)
  expect(resolveEmbeddingsEndpoint('https://dashscope.aliyuncs.com/compatible-mode/v1/')).toBe(BAILIAN_BEIJING_EMBEDDINGS_URL)
  expect(resolveEmbeddingsEndpoint('https://dashscope-intl.aliyuncs.com')).toBe(BAILIAN_SINGAPORE_EMBEDDINGS_URL)
  expect(resolveEmbeddingsEndpoint('https://dashscope-intl.aliyuncs.com/compatible-mode/v1')).toBe(BAILIAN_SINGAPORE_EMBEDDINGS_URL)
  expect(resolveEmbeddingsEndpoint('https://ws-alpha.cn-beijing.maas.aliyuncs.com')).toBe(
    'https://ws-alpha.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/embeddings',
  )
  expect(resolveEmbeddingsEndpoint('https://ws-beta.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1')).toBe(
    'https://ws-beta.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/embeddings',
  )

  expect(isOfficialBailianEmbeddingEndpoint('https://dashscope.aliyuncs.com')).toBe(true)
  expect(isOfficialBailianEmbeddingEndpoint('https://dashscope-intl.aliyuncs.com/compatible-mode/v1')).toBe(true)
  expect(isOfficialBailianEmbeddingEndpoint('https://ws-1.ap-southeast-1.maas.aliyuncs.com')).toBe(true)
  expect(isOfficialBailianEmbeddingEndpoint('http://dashscope.aliyuncs.com/compatible-mode/v1')).toBe(false)
  expect(isOfficialBailianEmbeddingEndpoint('https://evil.aliyuncs.com/compatible-mode/v1')).toBe(false)
  expect(isOfficialBailianEmbeddingEndpoint('http://127.0.0.1:1234/v1')).toBe(false)

  expect(() => resolveEmbeddingsEndpoint('http://dashscope.aliyuncs.com/compatible-mode/v1')).toThrow(/invalid embedding endpoint/)
  expect(() => resolveEmbeddingsEndpoint('https://dashscope-intl.aliyuncs.com:8443/compatible-mode/v1')).toThrow(/invalid embedding endpoint/)
  expect(() => resolveEmbeddingsEndpoint('https://spoofed.aliyuncs.com/compatible-mode/v1')).toThrow(/invalid embedding endpoint/)

  const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ data: [{ index: 0, embedding: [0.5, 0.5] }] }), { status: 200 }))
  vi.stubGlobal('fetch', fetchSpy)
  const sgResult = await embedTextsDetailed(
    { baseUrl: 'https://dashscope-intl.aliyuncs.com', model: 'text-embedding-v4', apiKey: 'synthetic-sg-key' },
    ['新加坡百炼混合检索测试'],
  )
  expect(sgResult).toEqual({ vectors: [[0.5, 0.5]], reason: null })
  expect(fetchSpy).toHaveBeenCalledWith(
    BAILIAN_SINGAPORE_EMBEDDINGS_URL,
    expect.objectContaining({ method: 'POST' }),
  )
})
