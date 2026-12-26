import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import { Config } from '../src/host.ts'
import { createBailianEmbeddingProvider, readBailianEmbeddingKey } from '../src/bailian-embedding.ts'

const vector = (number: number) => Array.from({ length: 1024 }, () => number)

describe('Bailian embedding', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('batches documents and restores response index order at the official regional endpoint', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, request) => {
      if (typeof request?.body !== 'string') throw new Error('Expected fixture JSON body')
      const parsed: unknown = JSON.parse(request.body)
      if (parsed === null || typeof parsed !== 'object' || !('model' in parsed) || !('input' in parsed)
        || typeof parsed.model !== 'string' || !Array.isArray(parsed.input)) throw new Error('Expected fixture input')
      const { model } = parsed
      const input: readonly unknown[] = parsed.input
      const data = input.map((text, index) => ({ index, embedding: vector(Number(text)) })).reverse()
      return Response.json({ model, data })
    })
    vi.stubGlobal('fetch', fetch)
    const readKey = vi.fn(async () => 'synthetic-key').mockResolvedValueOnce('synthetic-key-before-rotation')
    const model = 'text-embedding-v4'
    const provider = createBailianEmbeddingProvider({ region: 'singapore', model }, readKey)
    const result = await provider.embed(Array.from({ length: 11 }, (_, index) => String(index + 1)))
    expect(result.map(row => row[0])).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch).toHaveBeenNthCalledWith(1, 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/embeddings', expect.objectContaining({
      method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer synthetic-key-before-rotation', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'], dimensions: 1024, encoding_format: 'float' }),
    }))
    expect(fetch).toHaveBeenNthCalledWith(2, 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/embeddings', expect.objectContaining({
      headers: { Authorization: 'Bearer synthetic-key', 'Content-Type': 'application/json' },
    }))
    expect(provider.modelKey).toContain(model)
    expect(provider.modelKey).toContain('1024')
    expect(provider.modelKey).not.toBe(createBailianEmbeddingProvider({ region: 'beijing', model }, readKey).modelKey)
  })

  it.each([
    ['wrong model', { model: 'text-embedding-v3', data: [{ index: 0, embedding: vector(1) }] }],
    ['wrong dimension', { model: 'text-embedding-v4', data: [{ index: 0, embedding: [1, 2] }] }],
    ['duplicate row', { model: 'text-embedding-v4', data: [{ index: 0, embedding: vector(1) }, { index: 0, embedding: vector(2) }] }],
    ['zero vector', { model: 'text-embedding-v4', data: [{ index: 0, embedding: vector(0) }] }],
  ])('rejects %s without publishing a partial set', async (_label, response) => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(response)))
    const provider = createBailianEmbeddingProvider({ region: 'beijing', model: 'text-embedding-v4' }, async () => 'synthetic-key')
    await expect(provider.embed(response.data.map(() => 'fixture'))).rejects.toThrow(/百炼.*响应/u)
  })

  it('avoids sending text when the saved key is unavailable or the operation is already cancelled', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const readKey = vi.fn(async () => undefined)
    const provider = createBailianEmbeddingProvider({ region: 'beijing', model: 'text-embedding-v4' }, readKey)
    await expect(provider.embed(['fixture'])).rejects.toThrow(/百炼.*密钥/u)
    const cancelled = new AbortController()
    cancelled.abort()
    await expect(provider.embed(['fixture'], cancelled.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(readKey).toHaveBeenCalledTimes(1)
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(['revoked', 'cancelled'] as const)('stops after the first batch when access is %s', async (state) => {
    const signal = new AbortController()
    const model = 'text-embedding-v4'
    const readKey = vi.fn<() => Promise<string | undefined>>(async () => { throw new Error('synthetic workspace access revoked') })
      .mockResolvedValueOnce('synthetic-key')
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, request) => {
      if (typeof request?.body !== 'string') throw new Error('Expected fixture JSON body')
      const parsed: unknown = JSON.parse(request.body)
      if (parsed === null || typeof parsed !== 'object' || !('input' in parsed) || !Array.isArray(parsed.input)) {
        throw new Error('Expected fixture input')
      }
      if (state === 'cancelled') signal.abort()
      return Response.json({ model, data: parsed.input.map((_, index) => ({ index, embedding: vector(1) })) })
    })
    vi.stubGlobal('fetch', fetch)
    const provider = createBailianEmbeddingProvider({ region: 'beijing', model }, readKey)
    const pending = provider.embed(Array.from({ length: 11 }, (_, index) => `synthetic document segment ${index}`), signal.signal)

    if (state === 'revoked') {
      await expect(pending).rejects.toThrow('synthetic workspace access revoked')
      expect(readKey).toHaveBeenCalledTimes(2)
    } else {
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      expect(readKey).toHaveBeenCalledTimes(1)
    }
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('rejects a model unavailable in the selected region and arbitrary regions', () => {
    const key = async () => 'synthetic-key'
    expect(() => {
      Reflect.apply(createBailianEmbeddingProvider, undefined, [{ region: 'singapore', model: 'qwen3.7-text-embedding-flash' }, key])
    }).toThrow(/百炼.*模型/u)
    expect(() => {
      Reflect.apply(Config, undefined, [{
        embeddingMode: 'bailian',
        bailianEmbedding: { region: 'https://example.invalid', model: 'text-embedding-v4', workspaceIds: ['fixture'] },
      }])
    }).toThrow()
    expect(Config({}).embeddingMode.get()).toBeUndefined()
  })

  it('prefers the active and legacy voice records, then the Models reference and environment', async () => {
    const environment = { DASHSCOPE_API_KEY: 'synthetic-environment' }
    const readRecord = vi.fn<CredentialProvider['readRecord']>()
    readRecord.mockResolvedValueOnce({ kind: 'api-key', key: 'synthetic-current' })
    const resolve = vi.fn<CredentialProvider['resolve']>()
    await expect(readBailianEmbeddingKey({ readRecord, resolve }, environment)).resolves.toBe('synthetic-current')
    expect(readRecord.mock.calls).toEqual([['avenlo-voice/aliyun']])
    expect(resolve).not.toHaveBeenCalled()
    readRecord.mockClear()
    readRecord.mockRejectedValueOnce(new Error('synthetic store error'))
      .mockResolvedValueOnce({ kind: 'api-key', key: 'synthetic-legacy' })
    await expect(readBailianEmbeddingKey({ readRecord, resolve }, environment)).resolves.toBe('synthetic-legacy')
    expect(readRecord.mock.calls).toEqual([['avenlo-voice/aliyun'], ['dsh-livevoice/aliyun']])
    resolve.mockResolvedValueOnce({ value: 'synthetic-model-setting', source: 'stored' })
    await expect(readBailianEmbeddingKey({ readRecord, resolve }, environment)).resolves.toBe('synthetic-model-setting')
    expect(resolve).toHaveBeenCalledExactlyOnceWith('DASHSCOPE_API_KEY')
    await expect(readBailianEmbeddingKey({ readRecord, resolve }, environment)).resolves.toBe('synthetic-environment')
  })
})
