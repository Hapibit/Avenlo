import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import type { Workspace, WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  DEFAULT_EMBEDDING_PROBE_TIMEOUT_MS,
  MAX_EMBEDDING_PROBE_TIMEOUT_MS,
  normalizeEmbeddingProbeEndpoint,
  redactEmbeddingProbeSecrets,
  testEmbeddingConnection,
} from '../src/embedding-probe.ts'
import type { EmbeddingProbeFetch } from '../src/embedding-probe.ts'
import * as raglitePlugin from '../src/raglite.ts'

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('embedding connection probe', () => {
  it('normalizes bare origins and /v1 base URLs while preserving explicit /embeddings paths', () => {
    expect(DEFAULT_EMBEDDING_PROBE_TIMEOUT_MS).toBe(8_000)
    expect(MAX_EMBEDDING_PROBE_TIMEOUT_MS).toBe(8_000)

    expect(normalizeEmbeddingProbeEndpoint('http://127.0.0.1:11434')).toBe('http://127.0.0.1:11434/v1/embeddings')
    expect(normalizeEmbeddingProbeEndpoint('http://127.0.0.1:11434/')).toBe('http://127.0.0.1:11434/v1/embeddings')
    expect(normalizeEmbeddingProbeEndpoint('http://localhost:1234/v1')).toBe('http://localhost:1234/v1/embeddings')
    expect(normalizeEmbeddingProbeEndpoint('HTTP://LOCALHOST:1234/v1')).toBe('http://localhost:1234/v1/embeddings')
    expect(normalizeEmbeddingProbeEndpoint('http://[::1]/v1')).toBe('http://[::1]/v1/embeddings')
    expect(normalizeEmbeddingProbeEndpoint('http://[::1]:8080/v1/')).toBe('http://[::1]:8080/v1/embeddings')
    expect(normalizeEmbeddingProbeEndpoint('https://api.openai.com')).toBe('https://api.openai.com/v1/embeddings')
    expect(normalizeEmbeddingProbeEndpoint('https://api.openai.com/v1')).toBe('https://api.openai.com/v1/embeddings')
    expect(normalizeEmbeddingProbeEndpoint('https://dashscope.aliyuncs.com/compatible-mode/v1')).toBe(
      'https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings',
    )
    expect(normalizeEmbeddingProbeEndpoint('https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings')).toBe(
      'https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings',
    )
    expect(normalizeEmbeddingProbeEndpoint('https://dashscope-intl.aliyuncs.com/compatible-mode/v1/embeddings/')).toBe(
      'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/embeddings',
    )
    expect(normalizeEmbeddingProbeEndpoint('http://127.0.0.1:9000/custom/embeddings')).toBe(
      'http://127.0.0.1:9000/custom/embeddings',
    )
  })

  it('rejects non-loopback HTTP, credentials, queries, fragments, non-HTTP schemes, and control chars without calling fetch', async () => {
    const fetchSpy = vi.fn<EmbeddingProbeFetch>(async () => jsonResponse({ data: [{ embedding: [0.1, 0.2] }] }))

    const invalidEndpoints = [
      '',
      '   ',
      'http://api.openai.com/v1',
      'http://dashscope.aliyuncs.com/compatible-mode/v1/embeddings',
      'http://192.168.1.25:11434/v1',
      'http://0.0.0.0:11434/v1',
      'http://169.254.169.254/latest/meta-data',
      'http://localhost.evil.example:11434/v1',
      'http://[::ffff:127.0.0.1]:11434/v1',
      'http://0x7f000001',
      'http://0x7f000001:11434/v1',
      'http://127.1',
      'http://127.1:11434/v1',
      'http://0177.0.0.1',
      'http://0177.0.0.1:11434/v1',
      'http://2130706433:11434/v1',
      'http://127.0.0.1.:11434/v1',
      'http://[0:0:0:0:0:0:0:1]:8080/v1',
      'http://[::0:1]:8080/v1',
      'https://user:pass@api.openai.com/v1/embeddings',
      'http://token@127.0.0.1:11434/v1/embeddings',
      'http://@localhost:11434/v1',
      'https://api.openai.com/v1/embeddings?api_key=secret',
      'https://api.openai.com/v1/embeddings#section',
      'http://127.0.0.1:11434/v1\\evil',
      'http://127.0.0.1:11434/v1\r\nX-Inject: 1',
      'http://127.0.0.1:11434/v1\0null',
      'file:///etc/passwd',
      'ftp://127.0.0.1:11434/v1',
      'not-a-url',
    ]

    for (const endpoint of invalidEndpoints) {
      expect(() => normalizeEmbeddingProbeEndpoint(endpoint), endpoint).toThrow()
      const result = await testEmbeddingConnection({ endpoint, model: 'bge-m3' }, { fetch: fetchSpy })
      expect(result.ok, endpoint).toBe(false)
      if (!result.ok) {
        expect(result.error.length, endpoint).toBeGreaterThan(0)
        expect(result.latencyMs, endpoint).toBe(0)
      }
    }

    const emptyModel = await testEmbeddingConnection(
      { endpoint: 'http://127.0.0.1:11434', model: '   ' },
      { fetch: fetchSpy },
    )
    expect(emptyModel.ok).toBe(false)

    const badKey = await testEmbeddingConnection(
      { endpoint: 'https://api.openai.com/v1', model: 'text-embedding-3-small', apiKey: 'sk-bad\r\nheader' },
      { fetch: fetchSpy },
    )
    expect(badKey.ok).toBe(false)
    if (!badKey.ok) {
      expect(badKey.error).not.toContain('sk-bad')
    }

    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('sends POST { model, input: ["Avenlo"] } with strict fetch options and returns dimensions and latency', async () => {
    const calls: Array<{ readonly url: string; readonly init?: RequestInit | undefined }> = []
    const mockFetch: EmbeddingProbeFetch = async (url, init) => {
      calls.push(init === undefined ? { url } : { url, init })
      return jsonResponse({
        object: 'list',
        data: [{ index: 0, embedding: [0.1, -0.25, 0.75, 0.5] }],
      })
    }

    const localResult = await testEmbeddingConnection(
      { endpoint: 'http://127.0.0.1:11434', model: '  nomic-embed-text  ' },
      { fetch: mockFetch },
    )
    expect(localResult.ok).toBe(true)
    if (localResult.ok) {
      expect(localResult.dimensions).toBe(4)
      expect(localResult.latencyMs).toBeGreaterThanOrEqual(0)
      expect(localResult.endpoint).toBe('http://127.0.0.1:11434/v1/embeddings')
      expect(localResult.model).toBe('nomic-embed-text')
    }

    const localCall = calls[0]
    expect(localCall?.url).toBe('http://127.0.0.1:11434/v1/embeddings')
    expect(localCall?.init?.method).toBe('POST')
    expect(localCall?.init?.redirect).toBe('error')
    expect(localCall?.init?.credentials).toBe('omit')
    expect(localCall?.init?.signal).toBeInstanceOf(AbortSignal)
    expect(localCall?.init?.body).toBe(JSON.stringify({ model: 'nomic-embed-text', input: ['Avenlo'] }))
    const localHeaders = new Headers(localCall?.init?.headers)
    expect(localHeaders.get('content-type')).toBe('application/json')
    expect(localHeaders.get('authorization')).toBeNull()

    const remoteResult = await testEmbeddingConnection(
      {
        endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings',
        model: 'text-embedding-v4',
        apiKey: '  sk-test-token-12345  ',
      },
      { fetch: mockFetch },
    )
    expect(remoteResult.ok).toBe(true)
    const remoteHeaders = new Headers(calls[1]?.init?.headers)
    expect(remoteHeaders.get('authorization')).toBe('Bearer sk-test-token-12345')
  })

  it('rejects empty, malformed, or non-finite embedding vectors cleanly', async () => {
    const malformedPayloads: readonly unknown[] = [
      null,
      {},
      { data: [] },
      { data: [{}] },
      { data: [{ embedding: [] }] },
      { data: [{ embedding: ['0.1', '0.2'] }] },
      { data: [{ embedding: [0.1, Number.NaN] }] },
      { data: [{ embedding: [0.1, Number.POSITIVE_INFINITY] }] },
    ]

    for (const payload of malformedPayloads) {
      const mockFetch: EmbeddingProbeFetch = async () => ({
        ok: true,
        status: 200,
        json: async () => payload,
      })
      const result = await testEmbeddingConnection(
        { endpoint: 'http://127.0.0.1:11434/v1/embeddings', model: 'bge-m3' },
        { fetch: mockFetch },
      )
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toMatch(/data\[0\]\.embedding/u)
      }
    }
  })

  it('enforces bounded timeout, propagates caller abort, and redacts API secrets from all error strings', async () => {
    const secret = 'tok-very-secret-value-98765'
    expect(redactEmbeddingProbeSecrets(`Failed with Bearer ${secret} and sk-abcdef123456`, secret)).toBe(
      'Failed with Bearer [REDACTED] and [REDACTED]',
    )

    const http401Fetch: EmbeddingProbeFetch = async () =>
      jsonResponse({ error: { message: `Invalid auth Bearer ${secret} (${secret})` } }, 401)

    const httpFailure = await testEmbeddingConnection(
      { endpoint: 'https://api.example.com/v1', model: 'embed-v1', apiKey: secret },
      { fetch: http401Fetch },
    )
    expect(httpFailure.ok).toBe(false)
    if (!httpFailure.ok) {
      expect(httpFailure.error).toContain('HTTP 401')
      expect(httpFailure.error).not.toContain(secret)
      expect(httpFailure.error).toContain('[REDACTED]')
    }

    const throwingFetch: EmbeddingProbeFetch = async () => {
      throw new Error(`network failure for Bearer ${secret} and sk-leak999999`)
    }
    const networkFailure = await testEmbeddingConnection(
      { endpoint: 'https://api.example.com/v1', model: 'embed-v1', apiKey: secret },
      { fetch: throwingFetch },
    )
    expect(networkFailure.ok).toBe(false)
    if (!networkFailure.ok) {
      expect(networkFailure.error).not.toContain(secret)
      expect(networkFailure.error).not.toContain('sk-leak999999')
    }

    const hungFetch: EmbeddingProbeFetch = async () => new Promise(() => undefined)
    const timedOut = await testEmbeddingConnection(
      { endpoint: 'http://127.0.0.1:11434/v1/embeddings', model: 'bge-m3' },
      { timeoutMs: 25, fetch: hungFetch },
    )
    expect(timedOut.ok).toBe(false)
    if (!timedOut.ok) {
      expect(timedOut.error).toMatch(/超时/u)
    }

    const caller = new AbortController()
    caller.abort(new Error('probe cancelled by user'))
    await expect(
      testEmbeddingConnection(
        { endpoint: 'http://127.0.0.1:11434/v1/embeddings', model: 'bge-m3' },
        { signal: caller.signal, fetch: hungFetch },
      ),
    ).rejects.toThrow('probe cancelled by user')
  })

  it('exposes owner-guarded @Remote testEmbeddingConnection and resolves stored Bailian keys safely', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-embed-probe-remote-')))
    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      await rm(base, { recursive: true, force: true })
    })
    vi.stubEnv('DSH_HOME', join(base, 'home'))
    vi.stubEnv('DASHSCOPE_API_KEY', '')

    let storedBailianKey: string | undefined = 'sk-stored-bailian-key-777'
    const readRecord = vi.fn(async () =>
      storedBailianKey === undefined
        ? undefined
        : { kind: 'api-key' as const, key: storedBailianKey },
    )
    const resolveRef = vi.fn(async () => undefined)
    ctx.provide('credentials', {
      readRecord,
      resolve: resolveRef,
    } as Pick<CredentialProvider, 'readRecord' | 'resolve'> as Context['credentials'])

    ctx.provide('workspaceRegistry', {
      list: (): Workspace[] => [],
      get: (_id: WorkspaceId) => undefined,
    } as Context['workspaceRegistry'])
    await ctx.plugin((scope) => {
      new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
    }).await()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(raglitePlugin, { embeddingMode: 'lexical' }).await()

    const observedAuthHeaders: Array<string | null> = []
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const headers = new Headers(init?.headers)
      observedAuthHeaders.push(headers.get('authorization'))
      return jsonResponse({
        data: [{ index: 0, embedding: Array.from({ length: 1024 }, () => 0.01) }],
      })
    })

    const makeInvocation = (principalKind: 'owner' | 'guest'): RemoteInvocation => {
      const sig = new AbortController().signal
      return {
        request: { namespace: 'avenloKnowledge', method: 'testEmbeddingConnection', args: {} },
        service: 'avenloKnowledgeUi',
        peer: {
          id: `embed-probe-${principalKind}` as PeerId,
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
      guestUi.testEmbeddingConnection(
        { endpoint: 'http://127.0.0.1:11434', model: 'bge-m3' },
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toThrow(/拥有者/u)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(readRecord).not.toHaveBeenCalled()

    // Refuse to leak stored Bailian key to a non-DashScope host.
    const wrongBailianHost = await ownerUi.testEmbeddingConnection(
      { provider: 'bailian', endpoint: 'https://evil.example.com/v1/embeddings', model: 'text-embedding-v4' },
      AbortSignal.timeout(5_000),
    )
    expect(wrongBailianHost.ok).toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(readRecord).not.toHaveBeenCalled()

    // Official DashScope host resolves stored key when apiKey is omitted.
    const bailianOk = await ownerUi.testEmbeddingConnection(
      {
        provider: 'bailian',
        endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings',
        model: 'text-embedding-v4',
      },
      AbortSignal.timeout(5_000),
    )
    expect(bailianOk.ok).toBe(true)
    if (bailianOk.ok) {
      expect(bailianOk.dimensions).toBe(1024)
      expect(bailianOk.endpoint).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings')
    }
    expect(observedAuthHeaders).toEqual(['Bearer sk-stored-bailian-key-777'])

    // Missing Bailian key fails fast without calling fetch.
    storedBailianKey = undefined
    const missingBailianKey = await ownerUi.testEmbeddingConnection(
      {
        provider: 'bailian',
        endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings',
        model: 'text-embedding-v4',
      },
      AbortSignal.timeout(5_000),
    )
    expect(missingBailianKey.ok).toBe(false)
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    // Local loopback probe works without any API key.
    const localOk = await ownerUi.testEmbeddingConnection(
      { provider: 'local', endpoint: 'http://127.0.0.1:11434', model: 'nomic-embed-text' },
      AbortSignal.timeout(5_000),
    )
    expect(localOk.ok).toBe(true)
    expect(observedAuthHeaders).toEqual(['Bearer sk-stored-bailian-key-777', null])
  })
})
