import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import type { Workspace, WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  DEFAULT_LOCAL_EMBEDDING_DISCOVERY_TIMEOUT_MS,
  DEFAULT_LOCAL_EMBEDDING_TARGETS,
  discoverLocalEmbeddingEndpoints,
  isLikelyEmbeddingModel,
  rankEmbeddingModels,
} from '../src/index.ts'
import type { LocalEmbeddingDiscoveryFetch, LocalEmbeddingProbeTarget } from '../src/index.ts'
import { resolveLocalEmbeddingConfig } from '../src/local-embedding.ts'
import * as raglitePlugin from '../src/raglite.ts'

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('local embedding loopback auto-discovery', () => {
  it('classifies embedding models accurately while excluding chat and rerank models', () => {
    const positiveModels = [
      'bge-m3:latest',
      'BAAI/bge-m3',
      'hf.co/BAAI/bge-m3-GGUF:Q8_0',
      'qwen3-embedding:0.6b',
      'Qwen/Qwen3-Embedding-4B',
      'qwen3.7-text-embedding',
      'nomic-embed-text:latest',
      'text-embedding-nomic-embed-text-v1.5',
      'mxbai-embed-large:latest',
      'snowflake-arctic-embed:latest',
      'snowflake-arctic-embed2:latest',
      'BAAI/bge-large-zh-v1.5',
      'BAAI/bge-small-en-v1.5',
      'Alibaba-NLP/gte-Qwen2-1.5B-instruct',
      'intfloat/multilingual-e5-large-instruct',
      'all-minilm:l6-v2',
      'sentence-transformers/all-MiniLM-L6-v2',
      'jina-embeddings-v3',
      'text-embedding-3-small',
    ]
    for (const model of positiveModels) {
      expect(isLikelyEmbeddingModel(model), model).toBe(true)
    }

    const negativeModels = [
      '',
      '   ',
      'qwen3:8b',
      'qwen2.5-coder:7b',
      'deepseek-r1:14b',
      'llama3.2:latest',
      'gpt-4o-mini',
      'glm-4-9b-chat',
      'BAAI/bge-reranker-v2-m3',
      'qwen3-rerank',
      'dengcao/Qwen3-Reranker-4B:Q8_0',
      'gte-rerank-v2',
      'mxbai-rerank-large-v1',
      'jina-reranker-v2-base-multilingual',
      'chat-embed-router',
      'bigtech-7b',
      'code5-7b',
    ]
    for (const model of negativeModels) {
      expect(isLikelyEmbeddingModel(model), model).toBe(false)
    }
  })

  it('ranks embedding models deterministically across all priority tiers', () => {
    const unsorted = [
      'custom-embed-v1',
      'all-minilm:latest',
      'intfloat/e5-large-v2',
      'Alibaba-NLP/gte-multilingual-base',
      'BAAI/bge-small-zh-v1.5',
      'BAAI/bge-large-zh-v1.5',
      'snowflake-arctic-embed2:latest',
      'mxbai-embed-large:latest',
      'nomic-embed-text:latest',
      'qwen3-embedding:0.6b',
      'bge-m3:latest',
      'bge-m3:latest',
      'qwen3:8b',
      'BAAI/bge-reranker-v2-m3',
    ]

    expect(rankEmbeddingModels(unsorted)).toEqual([
      'bge-m3:latest',
      'qwen3-embedding:0.6b',
      'nomic-embed-text:latest',
      'mxbai-embed-large:latest',
      'snowflake-arctic-embed2:latest',
      'BAAI/bge-large-zh-v1.5',
      'BAAI/bge-small-zh-v1.5',
      'Alibaba-NLP/gte-multilingual-base',
      'intfloat/e5-large-v2',
      'all-minilm:latest',
      'custom-embed-v1',
    ])
  })

  it('discovers and ranks Ollama /api/tags and LM Studio /v1/models on default loopback targets', async () => {
    expect(DEFAULT_LOCAL_EMBEDDING_DISCOVERY_TIMEOUT_MS).toBe(1_500)
    expect(DEFAULT_LOCAL_EMBEDDING_TARGETS).toEqual([
      { runtime: 'ollama', baseUrl: 'http://127.0.0.1:11434' },
      { runtime: 'lmstudio', baseUrl: 'http://127.0.0.1:1234' },
    ])

    const calls: Array<{ readonly url: string; readonly init?: RequestInit | undefined }> = []
    const mockFetch: LocalEmbeddingDiscoveryFetch = async (url, init) => {
      calls.push(init === undefined ? { url } : { url, init })
      if (url === 'http://127.0.0.1:11434/api/tags') {
        return jsonResponse({
          models: [
            { name: 'qwen3:8b' },
            { name: 'all-minilm:latest' },
            { model: 'nomic-embed-text:latest' },
            { name: 'BAAI/bge-reranker-v2-m3' },
          ],
        })
      }
      if (url === 'http://127.0.0.1:1234/v1/models') {
        return jsonResponse({
          object: 'list',
          data: [
            { id: 'llama-3.2-3b-instruct', object: 'model' },
            { id: 'text-embedding-bge-m3', object: 'model' },
            { id: 'text-embedding-qwen3-embedding-0.6b', object: 'model' },
          ],
        })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }

    const result = await discoverLocalEmbeddingEndpoints({ fetch: mockFetch })

    expect(calls).toHaveLength(2)
    for (const call of calls) {
      expect(call.init?.method).toBe('GET')
      expect(call.init?.redirect).toBe('error')
      expect(call.init?.credentials).toBe('omit')
      expect(call.init?.signal).toBeInstanceOf(AbortSignal)
      const headers = new Headers(call.init?.headers)
      expect(headers.get('authorization')).toBeNull()
      expect(headers.get('cookie')).toBeNull()
    }

    expect(result.outcomes).toEqual([
      {
        status: 'ready',
        runtime: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
        endpoint: 'http://127.0.0.1:11434/v1/embeddings',
        models: [
          {
            runtime: 'ollama',
            endpoint: 'http://127.0.0.1:11434/v1/embeddings',
            model: 'nomic-embed-text:latest',
            displayName: 'nomic-embed-text:latest (Ollama)',
          },
          {
            runtime: 'ollama',
            endpoint: 'http://127.0.0.1:11434/v1/embeddings',
            model: 'all-minilm:latest',
            displayName: 'all-minilm:latest (Ollama)',
          },
        ],
      },
      {
        status: 'ready',
        runtime: 'lmstudio',
        baseUrl: 'http://127.0.0.1:1234',
        endpoint: 'http://127.0.0.1:1234/v1/embeddings',
        models: [
          {
            runtime: 'lmstudio',
            endpoint: 'http://127.0.0.1:1234/v1/embeddings',
            model: 'text-embedding-bge-m3',
            displayName: 'text-embedding-bge-m3 (LM Studio)',
          },
          {
            runtime: 'lmstudio',
            endpoint: 'http://127.0.0.1:1234/v1/embeddings',
            model: 'text-embedding-qwen3-embedding-0.6b',
            displayName: 'text-embedding-qwen3-embedding-0.6b (LM Studio)',
          },
        ],
      },
    ])

    // Cross-runtime candidates are ranked by embedding priority (`bge-m3` > `qwen3-embedding` > `nomic-embed-text` > `all-minilm`).
    expect(result.candidates.map(candidate => `${candidate.runtime}:${candidate.model}`)).toEqual([
      'lmstudio:text-embedding-bge-m3',
      'lmstudio:text-embedding-qwen3-embedding-0.6b',
      'ollama:nomic-embed-text:latest',
      'ollama:all-minilm:latest',
    ])

    // Every candidate is directly compatible with `resolveLocalEmbeddingConfig`.
    for (const candidate of result.candidates) {
      expect(resolveLocalEmbeddingConfig({
        endpoint: candidate.endpoint,
        model: candidate.model,
      })).toEqual({
        endpoint: candidate.endpoint,
        model: candidate.model,
      })
    }
  })

  it('reports reachable-no-embedding-model when servers respond without embedding models', async () => {
    const mockFetch: LocalEmbeddingDiscoveryFetch = async (url) => {
      if (url === 'http://127.0.0.1:11434/api/tags') {
        return jsonResponse({
          models: [
            { name: 'qwen3:8b' },
            { name: 'BAAI/bge-reranker-v2-m3' },
          ],
        })
      }
      if (url === 'http://127.0.0.1:1234/v1/models') {
        return jsonResponse({ object: 'list', data: [] })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }

    const result = await discoverLocalEmbeddingEndpoints({ fetch: mockFetch })

    expect(result.candidates).toEqual([])
    expect(result.outcomes).toEqual([
      {
        status: 'reachable-no-embedding-model',
        runtime: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
        endpoint: 'http://127.0.0.1:11434/v1/embeddings',
        discoveredModels: ['qwen3:8b', 'BAAI/bge-reranker-v2-m3'],
      },
      {
        status: 'reachable-no-embedding-model',
        runtime: 'lmstudio',
        baseUrl: 'http://127.0.0.1:1234',
        endpoint: 'http://127.0.0.1:1234/v1/embeddings',
        discoveredModels: [],
      },
    ])
  })

  it('handles timeouts, connection errors, HTTP errors, and invalid payloads without blocking healthy targets', async () => {
    const cancelledBody = vi.fn(async () => undefined)
    const mockFetch: LocalEmbeddingDiscoveryFetch = async (url, init) => {
      if (url === 'http://127.0.0.1:11434/api/tags') {
        // Simulate a hung server that only unblocks when aborted (or timed out).
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const reason: unknown = init.signal?.reason
            reject(reason instanceof Error ? reason : new Error('aborted'))
          }, { once: true })
        })
      }
      if (url === 'http://127.0.0.1:1234/v1/models') {
        return jsonResponse({
          object: 'list',
          data: [{ id: 'bge-m3' }],
        })
      }
      if (url === 'http://localhost:8080/v1/models') {
        throw new TypeError('fetch failed: ECONNREFUSED')
      }
      if (url === 'http://[::1]:8081/v1/models') {
        const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
          cancel() {
            void cancelledBody()
          },
        })
        return new Response(body, { status: 503 })
      }
      if (url === 'http://127.0.0.1:8082/v1/models') {
        return jsonResponse({ unexpected: true })
      }
      if (url === 'http://127.0.0.1:8083/v1/models') {
        // Simulate a hung promise that ignores `init.signal` altogether.
        return new Promise<Response>(() => undefined)
      }
      throw new Error(`Unexpected URL: ${url}`)
    }

    const targets: readonly LocalEmbeddingProbeTarget[] = [
      { runtime: 'ollama', baseUrl: 'http://127.0.0.1:11434' },
      { runtime: 'lmstudio', baseUrl: 'http://127.0.0.1:1234' },
      { runtime: 'openai-compatible', baseUrl: 'http://localhost:8080/v1' },
      { runtime: 'openai-compatible', baseUrl: 'http://[::1]:8081/' },
      { runtime: 'openai-compatible', baseUrl: 'http://127.0.0.1:8082' },
      { runtime: 'openai-compatible', baseUrl: 'http://127.0.0.1:8083' },
    ]

    const result = await discoverLocalEmbeddingEndpoints({
      targets,
      timeoutMs: 30,
      fetch: mockFetch,
    })

    expect(result.outcomes[0]).toMatchObject({
      status: 'unreachable',
      runtime: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
    })
    expect(result.outcomes[0]?.status === 'unreachable' ? result.outcomes[0].reason : '').toMatch(/Timed out/u)

    expect(result.outcomes[1]).toEqual({
      status: 'ready',
      runtime: 'lmstudio',
      baseUrl: 'http://127.0.0.1:1234',
      endpoint: 'http://127.0.0.1:1234/v1/embeddings',
      models: [
        {
          runtime: 'lmstudio',
          endpoint: 'http://127.0.0.1:1234/v1/embeddings',
          model: 'bge-m3',
          displayName: 'bge-m3 (LM Studio)',
        },
      ],
    })

    expect(result.outcomes[2]).toEqual({
      status: 'unreachable',
      runtime: 'openai-compatible',
      baseUrl: 'http://localhost:8080/v1',
      reason: 'fetch failed: ECONNREFUSED',
    })

    expect(result.outcomes[3]).toEqual({
      status: 'unreachable',
      runtime: 'openai-compatible',
      baseUrl: 'http://[::1]:8081',
      reason: 'HTTP 503',
    })
    expect(cancelledBody).toHaveBeenCalledTimes(1)

    expect(result.outcomes[4]).toEqual({
      status: 'unreachable',
      runtime: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:8082',
      reason: 'Invalid /v1/models response payload',
    })

    expect(result.outcomes[5]).toMatchObject({
      status: 'unreachable',
      runtime: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:8083',
    })
    expect(result.outcomes[5]?.status === 'unreachable' ? result.outcomes[5].reason : '').toMatch(/Timed out/u)

    expect(result.candidates).toHaveLength(1)
    expect(result.candidates[0]?.model).toBe('bge-m3')
  })

  it('normalizes custom localhost and IPv6 loopback URLs and avoids duplicate /v1 segments', async () => {
    const probedUrls: string[] = []
    const mockFetch: LocalEmbeddingDiscoveryFetch = async (url) => {
      probedUrls.push(url)
      if (url.endsWith('/api/tags')) {
        return jsonResponse({ models: [{ name: 'bge-m3:latest' }] })
      }
      return jsonResponse({ data: [{ id: 'qwen3-embedding:0.6b' }] })
    }

    const result = await discoverLocalEmbeddingEndpoints({
      targets: [
        { runtime: 'ollama', baseUrl: 'http://localhost:11434/v1/embeddings' },
        { runtime: 'openai-compatible', baseUrl: 'http://[::1]:8080/v1/' },
        { runtime: 'openai-compatible', baseUrl: 'http://127.0.0.1:9090/custom/v1/embeddings' },
      ],
      fetch: mockFetch,
    })

    expect(probedUrls).toEqual([
      'http://localhost:11434/api/tags',
      'http://[::1]:8080/v1/models',
      'http://127.0.0.1:9090/custom/v1/models',
    ])

    expect(result.outcomes.map(outcome => (outcome.status === 'ready' ? outcome.endpoint : null))).toEqual([
      'http://localhost:11434/v1/embeddings',
      'http://[::1]:8080/v1/embeddings',
      'http://127.0.0.1:9090/custom/v1/embeddings',
    ])

    for (const candidate of result.candidates) {
      expect(resolveLocalEmbeddingConfig({
        endpoint: candidate.endpoint,
        model: candidate.model,
      })).toEqual({
        endpoint: candidate.endpoint,
        model: candidate.model,
      })
    }
  })

  it('rejects non-loopback hosts, embedded credentials, query/hash URLs, and invalid timeouts before calling fetch', async () => {
    const fetchSpy = vi.fn<LocalEmbeddingDiscoveryFetch>(async () => jsonResponse({ data: [] }))

    const rejectedBaseUrls = [
      'https://api.openai.com/v1',
      'http://example.com:11434',
      'http://localhost.evil.com:11434',
      'http://127.0.0.1.nip.io:11434',
      'http://192.168.1.10:11434',
      'http://169.254.169.254/latest/meta-data',
      'http://0.0.0.0:11434',
      'http://[::ffff:127.0.0.1]:11434',
      'http://0x7f000001:11434',
      'http://127.1:11434',
      'http://127.0.1:11434',
      'http://0177.0.0.1:11434',
      'http://2130706433:11434',
      'http://[0:0:0:0:0:0:0:1]:11434',
      'http://[::0001]:11434',
      'https://0x7f000001:11434',
      'https://127.1:11434',
      'http://localhost.:11434',
      'http://127.0.0.1\r\n:11434',
      'file:///etc/passwd',
      'ftp://127.0.0.1:11434',
      'http://user:pass@127.0.0.1:11434',
      'http://token@localhost:1234',
      'http://@127.0.0.1:11434',
      'http://127.0.0.1:11434?key=secret',
      'http://127.0.0.1:11434#fragment',
      'http://127.0.0.1:11434\\evil',
      'not-a-url',
    ]

    for (const baseUrl of rejectedBaseUrls) {
      await expect(
        discoverLocalEmbeddingEndpoints({
          targets: [{ runtime: 'openai-compatible', baseUrl }],
          fetch: fetchSpy,
        }),
        baseUrl,
      ).rejects.toThrow(/本机环回/u)
    }

    await expect(
      discoverLocalEmbeddingEndpoints({ timeoutMs: 0, fetch: fetchSpy }),
    ).rejects.toThrow(/超时时间/u)
    await expect(
      discoverLocalEmbeddingEndpoints({ timeoutMs: Number.NaN, fetch: fetchSpy }),
    ).rejects.toThrow(/超时时间/u)

    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('propagates caller AbortSignal cancellation and never touches pluginState', async () => {
    const controller = new AbortController()
    controller.abort(new Error('cancelled by caller'))
    const fetchSpy = vi.fn<LocalEmbeddingDiscoveryFetch>(async () => jsonResponse({ data: [] }))

    await expect(
      discoverLocalEmbeddingEndpoints({ signal: controller.signal, fetch: fetchSpy }),
    ).rejects.toThrow('cancelled by caller')
    expect(fetchSpy).not.toHaveBeenCalled()

    const sourceText = await readFile(new URL('../src/local-embedding-discovery.ts', import.meta.url), 'utf8')
    expect(sourceText).not.toContain('pluginState')
    expect(sourceText).not.toContain('dsh-plugin-state')
  })

  it('exposes Owner-only @Remote discoverLocalEmbeddings and rejects non-owner principals before probing', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-embed-remote-')))
    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      await rm(base, { recursive: true, force: true })
    })
    vi.stubEnv('DSH_HOME', join(base, 'home'))
    ctx.provide('workspaceRegistry', {
      list: (): Workspace[] => [],
      get: (_id: WorkspaceId) => undefined,
    } as Context['workspaceRegistry'])
    await ctx.plugin((scope) => {
      new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
    }).await()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(raglitePlugin, { embeddingMode: 'lexical' }).await()

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === 'http://127.0.0.1:11434/api/tags') {
        return jsonResponse({
          models: [
            { name: 'qwen3:8b' },
            { name: 'nomic-embed-text:latest' },
          ],
        })
      }
      if (url === 'http://127.0.0.1:1234/v1/models') {
        return jsonResponse({
          object: 'list',
          data: [{ id: 'llama-3.2-3b-instruct' }],
        })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const makeInvocation = (principalKind: 'owner' | 'guest'): RemoteInvocation => {
      const sig = new AbortController().signal
      return {
        request: { namespace: 'avenloKnowledge', method: 'discoverLocalEmbeddings', args: {} },
        service: 'avenloKnowledgeUi',
        peer: {
          id: `embed-discovery-${principalKind}` as PeerId,
          ctx,
          principal: principalKind === 'owner' ? { kind: 'owner' } : ({ kind: 'guest' } as never),
          interactions: 'none',
          signal: sig,
          dispose: async () => {},
        },
        signal: sig,
        uplink: <In>(): AsyncIterable<In> => ({
          [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
        }),
      }
    }

    const ownerUi = ctx.extend({ invocation: makeInvocation('owner') }).avenloKnowledgeUi
    const guestUi = ctx.extend({ invocation: makeInvocation('guest') }).avenloKnowledgeUi

    await expect(
      guestUi.discoverLocalEmbeddings(AbortSignal.timeout(5_000)),
    ).rejects.toThrow(/拥有者/u)
    expect(fetchSpy).not.toHaveBeenCalled()

    const aborted = new AbortController()
    aborted.abort(new Error('cancelled-before-start'))
    await expect(
      ownerUi.discoverLocalEmbeddings(aborted.signal),
    ).rejects.toThrow('cancelled-before-start')
    expect(fetchSpy).not.toHaveBeenCalled()

    const outcomes = await ownerUi.discoverLocalEmbeddings(AbortSignal.timeout(5_000))
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(outcomes).toEqual([
      {
        status: 'ready',
        runtime: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
        endpoint: 'http://127.0.0.1:11434/v1/embeddings',
        models: [
          {
            runtime: 'ollama',
            endpoint: 'http://127.0.0.1:11434/v1/embeddings',
            model: 'nomic-embed-text:latest',
            displayName: 'nomic-embed-text:latest (Ollama)',
          },
        ],
      },
      {
        status: 'reachable-no-embedding-model',
        runtime: 'lmstudio',
        baseUrl: 'http://127.0.0.1:1234',
        endpoint: 'http://127.0.0.1:1234/v1/embeddings',
        discoveredModels: ['llama-3.2-3b-instruct'],
      },
    ])
  })
})
