import { afterEach, describe, expect, it, vi } from 'vitest'
import { LIVE_LOCAL_DISCOVERY_PATH, LIVE_LOCAL_DISCOVERY_ROUTE } from '../src/ids.js'
import {
  classifyLocalVoiceModels,
  DEFAULT_LOCAL_VOICE_DISCOVERY_TIMEOUT_MS,
  DEFAULT_LOCAL_VOICE_TARGETS,
  discoverLocalVoiceEndpoints,
  LOCAL_VOICE_ONNX_PRESETS,
  MAX_LOCAL_VOICE_DISCOVERY_TIMEOUT_MS,
  MIN_LOCAL_VOICE_DISCOVERY_TIMEOUT_MS,
  parseLocalDiscoveryQuery,
  parseLoopbackVoiceBaseUrl,
  runLocalVoiceDiscovery,
  type LocalVoiceDiscoveryFetch,
  type LocalVoiceDiscoveryResponse,
} from '../src/local-voice-discovery.js'
import { registerLiveVoiceRoutes } from '../src/routes.js'
import { createHttpExchange, createTestRegistry, mountRouteRegistry } from './test-doubles.ts'

function jsonResponse(payload: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('local speech server loopback auto-discovery', () => {
  it('enforces canonical literal loopback authority only and rejects SSRF bypasses before fetch', async () => {
    expect(parseLoopbackVoiceBaseUrl('http://127.0.0.1:8000/v1')).toBe('http://127.0.0.1:8000/v1')
    expect(parseLoopbackVoiceBaseUrl('http://127.0.0.1:8000/v1/')).toBe('http://127.0.0.1:8000/v1')
    expect(parseLoopbackVoiceBaseUrl('http://127.0.0.1:8000/v1/models')).toBe('http://127.0.0.1:8000/v1')
    expect(parseLoopbackVoiceBaseUrl('http://127.0.0.1:8000')).toBe('http://127.0.0.1:8000/v1')
    expect(parseLoopbackVoiceBaseUrl('http://localhost:8880/v1')).toBe('http://localhost:8880/v1')
    expect(parseLoopbackVoiceBaseUrl('http://[::1]:8080/v1')).toBe('http://[::1]:8080/v1')
    expect(parseLoopbackVoiceBaseUrl('https://127.0.0.1:8443/v1')).toBe('https://127.0.0.1:8443/v1')

    const rejectedUrls = [
      '',
      '   ',
      'https://api.openai.com/v1',
      'http://evil.test:8000/v1',
      'http://127.0.0.1.evil.test:8000/v1',
      'http://localhost.evil.test:8000/v1',
      'http://localhost.:8000/v1',
      'http://127.1:8000/v1',
      'http://127.0.0.2:8000/v1',
      'http://0.0.0.0:8000/v1',
      'http://2130706433:8000/v1',
      'http://0x7f000001:8000/v1',
      'http://[0:0:0:0:0:0:0:1]:8000/v1',
      'http://[::ffff:127.0.0.1]:8000/v1',
      'http://user:pass@127.0.0.1:8000/v1',
      'http://user@127.0.0.1:8000/v1',
      'http://127.0.0.1:8000/v1?token=secret',
      'http://127.0.0.1:8000/v1#fragment',
      'http://127.0.0.1:8000\\v1',
      'file:///etc/passwd',
      'ftp://127.0.0.1:8000/v1',
      'http://127.0.0.1:8000/v1\nX-Injected: 1',
    ]

    const spyFetch = vi.fn<LocalVoiceDiscoveryFetch>()
    for (const badUrl of rejectedUrls) {
      expect(parseLoopbackVoiceBaseUrl(badUrl), badUrl).toBeUndefined()
      await expect(
        discoverLocalVoiceEndpoints({
          targets: [{ baseUrl: badUrl }],
          fetch: spyFetch,
        }),
      ).rejects.toThrow(/本机环回/u)
    }
    expect(spyFetch).not.toHaveBeenCalled()
  })

  it('classifies Whisper, Kokoro, LocalAI, OpenedAI Speech, and filters non-speech models cleanly', () => {
    const speaches = classifyLocalVoiceModels([
      'whisper-1',
      'Systran/faster-whisper-large-v3',
      'FunAudioLLM/SenseVoiceSmall',
      'paraformer-zh',
      'speaches-ai/Kokoro-82M-v1.0-ONNX',
      'tts-1',
      'gpt-4o',
      'bge-m3',
      'qwen3:8b',
      'BAAI/bge-reranker-v2-m3',
    ])
    expect(speaches.asrModels).toEqual([
      'Systran/faster-whisper-large-v3',
      'FunAudioLLM/SenseVoiceSmall',
      'paraformer-zh',
      'whisper-1',
    ])
    expect(speaches.recommendedAsrModel).toBe('Systran/faster-whisper-large-v3')
    expect(speaches.ttsModels).toEqual([
      'speaches-ai/Kokoro-82M-v1.0-ONNX',
      'tts-1',
    ])
    expect(speaches.recommendedTtsModel).toBe('speaches-ai/Kokoro-82M-v1.0-ONNX')

    const kokoro = classifyLocalVoiceModels(['tts-1-hd', 'tts-1', 'kokoro'])
    expect(kokoro.asrModels).toEqual([])
    expect(kokoro.recommendedAsrModel).toBeUndefined()
    expect(kokoro.ttsModels).toEqual(['kokoro', 'tts-1', 'tts-1-hd'])
    expect(kokoro.recommendedTtsModel).toBe('kokoro')

    const localAi = classifyLocalVoiceModels([
      'llama-3.2-3b-instruct',
      'whisper-1',
      'piper-en-us-lessac',
      'speech-to-text-v1',
      'gpt-4o-mini-transcribe',
      'my-stt-zh',
      'qwen-asr-v2',
    ])
    expect(localAi.asrModels).toEqual([
      'whisper-1',
      'gpt-4o-mini-transcribe',
      'speech-to-text-v1',
      'my-stt-zh',
      'qwen-asr-v2',
    ])
    expect(localAi.ttsModels).toEqual(['piper-en-us-lessac'])
    expect(localAi.recommendedAsrModel).toBe('whisper-1')
    expect(localAi.recommendedTtsModel).toBe('piper-en-us-lessac')

    const openedAi = classifyLocalVoiceModels([
      'openedai-speech',
      'suno/bark-small',
      'xtts-v2',
      'f5-tts-zh',
      'fish-speech-1.5',
      'cosyvoice-300m',
    ])
    expect(openedAi.asrModels).toEqual([])
    expect(openedAi.ttsModels).toEqual([
      'cosyvoice-300m',
      'fish-speech-1.5',
      'f5-tts-zh',
      'xtts-v2',
      'suno/bark-small',
      'openedai-speech',
    ])
    expect(openedAi.recommendedTtsModel).toBe('cosyvoice-300m')
  })

  it('probes default loopback targets with credentials omit, redirect error, and deduplicates candidates', async () => {
    expect(DEFAULT_LOCAL_VOICE_DISCOVERY_TIMEOUT_MS).toBe(1_500)
    expect(DEFAULT_LOCAL_VOICE_TARGETS.map(item => item.baseUrl)).toEqual([
      'http://127.0.0.1:8000/v1',
      'http://127.0.0.1:8880/v1',
      'http://127.0.0.1:8080/v1',
      'http://127.0.0.1:5050/v1',
    ])

    const seenCalls: Array<{ readonly url: string; readonly init?: RequestInit }> = []
    const mockFetch: LocalVoiceDiscoveryFetch = async (url, init) => {
      seenCalls.push(init === undefined ? { url } : { url, init })
      if (url === 'http://127.0.0.1:8000/v1/models') {
        return jsonResponse({
          object: 'list',
          data: [
            { id: 'Systran/faster-whisper-large-v3' },
            { id: 'speaches-ai/Kokoro-82M-v1.0-ONNX' },
          ],
        })
      }
      if (url === 'http://127.0.0.1:8880/v1/models') {
        return jsonResponse({
          object: 'list',
          data: [{ id: 'kokoro' }, { id: 'tts-1' }],
        })
      }
      if (url === 'http://127.0.0.1:8080/v1/models') {
        return jsonResponse({
          object: 'list',
          data: [{ id: 'qwen3:8b' }, { id: 'bge-m3' }],
        })
      }
      throw new Error('connect ECONNREFUSED 127.0.0.1:5050')
    }

    const result = await discoverLocalVoiceEndpoints({ fetch: mockFetch })

    expect(seenCalls).toHaveLength(4)
    for (const call of seenCalls) {
      expect(call.init?.method).toBe('GET')
      expect(call.init?.credentials).toBe('omit')
      expect(call.init?.redirect).toBe('error')
      expect(call.init?.signal).toBeInstanceOf(AbortSignal)
    }

    expect(result.candidates).toEqual([
      {
        baseUrl: 'http://127.0.0.1:8000/v1',
        label: 'Speaches / Faster-Whisper',
        asrModels: ['Systran/faster-whisper-large-v3'],
        ttsModels: ['speaches-ai/Kokoro-82M-v1.0-ONNX'],
        recommendedAsrModel: 'Systran/faster-whisper-large-v3',
        recommendedTtsModel: 'speaches-ai/Kokoro-82M-v1.0-ONNX',
      },
      {
        baseUrl: 'http://127.0.0.1:8880/v1',
        label: 'Kokoro-FastAPI',
        asrModels: [],
        ttsModels: ['kokoro', 'tts-1'],
        recommendedTtsModel: 'kokoro',
      },
    ])
    expect(result.outcomes[2]).toEqual({
      status: 'reachable-no-speech-model',
      baseUrl: 'http://127.0.0.1:8080/v1',
      label: 'LocalAI / whisper.cpp',
      discoveredModels: ['qwen3:8b', 'bge-m3'],
    })
    expect(result.outcomes[3]).toMatchObject({
      status: 'unreachable',
      baseUrl: 'http://127.0.0.1:5050/v1',
      label: 'OpenedAI Speech',
    })

    // Duplicate targets normalizing to the same baseUrl deduplicate cleanly.
    const deduped = await discoverLocalVoiceEndpoints({
      targets: [
        { baseUrl: 'http://127.0.0.1:8000/v1', label: 'Primary Speaches' },
        { baseUrl: 'http://127.0.0.1:8000/v1/', label: 'Duplicate Speaches' },
      ],
      fetch: mockFetch,
    })
    expect(deduped.candidates).toHaveLength(1)
    expect(deduped.candidates[0]?.label).toBe('Primary Speaches')
  })

  it('bounds probe timeouts and rejects oversized JSON responses without failing healthy targets', async () => {
    const oversizedPayload = JSON.stringify({
      data: [{ id: `whisper-${'a'.repeat(400)}` }, { id: 'x'.repeat(2_048) }],
    })
    const mockFetch: LocalVoiceDiscoveryFetch = async (url, init) => {
      if (url === 'http://127.0.0.1:8000/v1/models') {
        return new Promise<LocalVoiceDiscoveryResponse>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('aborted'))
          }, { once: true })
        })
      }
      if (url === 'http://127.0.0.1:8880/v1/models') {
        return new Response(oversizedPayload, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === 'http://127.0.0.1:8080/v1/models') {
        return new Response('{"data":[]}', {
          status: 200,
          headers: { 'content-type': 'application/json', 'content-length': '999999' },
        })
      }
      return jsonResponse({ data: [{ id: 'whisper-1' }, { id: 'piper-en' }] })
    }

    const result = await discoverLocalVoiceEndpoints({
      timeoutMs: 40,
      maxResponseBytes: 256,
      fetch: mockFetch,
    })

    expect(result.outcomes[0]).toEqual({
      status: 'unreachable',
      baseUrl: 'http://127.0.0.1:8000/v1',
      label: 'Speaches / Faster-Whisper',
      reason: 'Timed out after 40ms',
    })
    const secondOutcome = result.outcomes[1]
    expect(secondOutcome).toMatchObject({
      status: 'unreachable',
      baseUrl: 'http://127.0.0.1:8880/v1',
    })
    expect(secondOutcome?.status === 'unreachable' ? secondOutcome.reason : '').toMatch(/exceeded 256 bytes/u)
    const thirdOutcome = result.outcomes[2]
    expect(thirdOutcome).toMatchObject({
      status: 'unreachable',
      baseUrl: 'http://127.0.0.1:8080/v1',
    })
    expect(thirdOutcome?.status === 'unreachable' ? thirdOutcome.reason : '').toMatch(/exceeded 256 bytes/u)
    expect(result.candidates).toEqual([
      {
        baseUrl: 'http://127.0.0.1:5050/v1',
        label: 'OpenedAI Speech',
        asrModels: ['whisper-1'],
        ttsModels: ['piper-en'],
        recommendedAsrModel: 'whisper-1',
        recommendedTtsModel: 'piper-en',
      },
    ])
  })

  it('exposes owner-guarded GET /plugins/avenlo-voice/local-discovery and relative client route', async () => {
    expect(LIVE_LOCAL_DISCOVERY_PATH).toBe('/plugins/avenlo-voice/local-discovery')
    expect(LIVE_LOCAL_DISCOVERY_ROUTE).toBe('plugins/avenlo-voice/local-discovery')

    const discoverLocalVoice = vi.fn(async () => ({
      candidates: [
        {
          baseUrl: 'http://127.0.0.1:8000/v1',
          label: 'Speaches / Faster-Whisper',
          asrModels: ['Systran/faster-whisper-large-v3'],
          ttsModels: ['speaches-ai/Kokoro-82M-v1.0-ONNX'],
          recommendedAsrModel: 'Systran/faster-whisper-large-v3',
          recommendedTtsModel: 'speaches-ai/Kokoro-82M-v1.0-ONNX',
        },
      ],
      outcomes: [],
    }))

    // 1. Non-owner principal is rejected with 403 before running discovery.
    const guestMounted = await mountRouteRegistry(createTestRegistry(), (pluginCtx, registry) => {
      const connectionKey: string = 'connection'
      pluginCtx.provide(connectionKey, { admit: () => ({ peer: { principal: { kind: 'guest' } } }) })
      registerLiveVoiceRoutes(pluginCtx, registry, { discoverLocalVoice })
    }, { defaultAdmission: false })
    try {
      const guestHandler = guestMounted.routes.get(LIVE_LOCAL_DISCOVERY_PATH)
      expect(guestHandler).toBeDefined()
      const guestExchange = createHttpExchange({ method: 'GET' })
      await guestHandler?.(guestExchange.req, guestExchange.res)
      expect(guestExchange.writeHead).toHaveBeenCalledWith(403, expect.anything())
      expect(discoverLocalVoice).not.toHaveBeenCalled()
    } finally {
      await guestMounted.fiber.dispose()
    }

    // 2. Owner admission: rejects non-GET (405) and cross-site (403), succeeds on same-origin GET (200).
    const mounted = await mountRouteRegistry(createTestRegistry(), (pluginCtx, registry) => {
      registerLiveVoiceRoutes(pluginCtx, registry, { discoverLocalVoice })
    })
    try {
      const handler = mounted.routes.get(LIVE_LOCAL_DISCOVERY_PATH)
      expect(handler).toBeDefined()

      const postExchange = createHttpExchange({ method: 'POST' })
      await handler?.(postExchange.req, postExchange.res)
      expect(postExchange.writeHead).toHaveBeenCalledWith(405, expect.anything())

      const crossSiteExchange = createHttpExchange({
        method: 'GET',
        headers: { 'sec-fetch-site': 'cross-site' },
      })
      await handler?.(crossSiteExchange.req, crossSiteExchange.res)
      expect(crossSiteExchange.writeHead).toHaveBeenCalledWith(403, expect.anything())
      expect(discoverLocalVoice).not.toHaveBeenCalled()

      const okExchange = createHttpExchange({ method: 'GET' })
      await handler?.(okExchange.req, okExchange.res)
      expect(okExchange.writeHead).toHaveBeenCalledWith(200, expect.anything())
      expect(discoverLocalVoice).toHaveBeenCalledOnce()
      const payload = JSON.parse(okExchange.bodyText()) as {
        candidates: Array<{ baseUrl: string; recommendedAsrModel?: string; recommendedTtsModel?: string }>
      }
      expect(payload.candidates).toHaveLength(1)
      expect(payload.candidates[0]).toMatchObject({
        baseUrl: 'http://127.0.0.1:8000/v1',
        recommendedAsrModel: 'Systran/faster-whisper-large-v3',
        recommendedTtsModel: 'speaches-ai/Kokoro-82M-v1.0-ONNX',
        capabilityTags: ['fast-local-asr', 'natural-local-tts'],
      })

      // 3. Route validates & bounds timeoutMs, toggles LOCAL_VOICE_ONNX_PRESETS when includeOnnx is set,
      // handles client abort without HTTP 500, and returns 500 on unexpected internal errors.
      expect(parseLocalDiscoveryQuery(undefined)).toEqual({ ok: true, includeOnnx: false })
      expect(parseLocalDiscoveryQuery('/plugins/avenlo-voice/local-discovery?timeoutMs=&includeOnnx=')).toEqual({ ok: true, includeOnnx: false })
      expect(parseLocalDiscoveryQuery('/plugins/avenlo-voice/local-discovery?timeoutMs=25&includeOnnx=false')).toEqual({
        ok: true,
        timeoutMs: MIN_LOCAL_VOICE_DISCOVERY_TIMEOUT_MS,
        includeOnnx: false,
      })
      expect(parseLocalDiscoveryQuery('/plugins/avenlo-voice/local-discovery?timeoutMs=999999&includeOnnx=0')).toEqual({
        ok: true,
        timeoutMs: MAX_LOCAL_VOICE_DISCOVERY_TIMEOUT_MS,
        includeOnnx: false,
      })
      expect(parseLocalDiscoveryQuery('/plugins/avenlo-voice/local-discovery?timeoutMs=90071992547409920').ok).toBe(false)

      const invalidTimeout = createHttpExchange({ method: 'GET' })
      invalidTimeout.req.url = `${LIVE_LOCAL_DISCOVERY_PATH}?timeoutMs=nope`
      await handler?.(invalidTimeout.req, invalidTimeout.res)
      expect(invalidTimeout.writeHead).toHaveBeenCalledWith(400, expect.anything())

      const invalidOnnx = createHttpExchange({ method: 'GET' })
      invalidOnnx.req.url = `${LIVE_LOCAL_DISCOVERY_PATH}?includeOnnx=maybe`
      await handler?.(invalidOnnx.req, invalidOnnx.res)
      expect(invalidOnnx.writeHead).toHaveBeenCalledWith(400, expect.anything())

      const onnxExchange = createHttpExchange({ method: 'GET' })
      onnxExchange.req.url = `${LIVE_LOCAL_DISCOVERY_PATH}?timeoutMs=900&includeOnnx=1`
      await handler?.(onnxExchange.req, onnxExchange.res)
      expect(onnxExchange.writeHead).toHaveBeenCalledWith(200, expect.anything())
      expect(discoverLocalVoice).toHaveBeenLastCalledWith(expect.objectContaining({
        timeoutMs: 900,
        includeCapabilityTags: true,
        targets: LOCAL_VOICE_ONNX_PRESETS,
      }))

      // Default runLocalVoiceDiscovery targets REAL discoverLocalVoiceEndpoints when omitted (aborted early by caller signal).
      const preAborted = new AbortController()
      preAborted.abort(new Error('pre-aborted'))
      await expect(runLocalVoiceDiscovery({ ok: true, includeOnnx: true }, preAborted.signal)).rejects.toThrow('pre-aborted')
    } finally {
      await mounted.fiber.dispose()
    }

    // 4. Aborted client disconnects do not write HTTP 500; unexpected failures still return 500.
    const abortingMounted = await mountRouteRegistry(createTestRegistry(), (pluginCtx, registry) => {
      registerLiveVoiceRoutes(pluginCtx, registry, {
        discoverLocalVoice: async opts => new Promise((_resolve, reject) => {
          const toAbortErr = (reason: unknown): Error => (reason instanceof Error ? reason : new Error('aborted'))
          if (opts?.signal?.aborted) { reject(toAbortErr(opts.signal.reason)); return }
          opts?.signal?.addEventListener('abort', () => { reject(toAbortErr(opts.signal?.reason)) }, { once: true })
        }),
      })
    })
    try {
      const handler = abortingMounted.routes.get(LIVE_LOCAL_DISCOVERY_PATH)
      const abortExchange = createHttpExchange({ method: 'GET' })
      abortExchange.req.url = LIVE_LOCAL_DISCOVERY_PATH
      const pending = handler?.(abortExchange.req, abortExchange.res)
      abortExchange.req.emit('aborted')
      await pending
      expect(abortExchange.writeHead).not.toHaveBeenCalled()
    } finally {
      await abortingMounted.fiber.dispose()
    }

    const failingMounted = await mountRouteRegistry(createTestRegistry(), (pluginCtx, registry) => {
      registerLiveVoiceRoutes(pluginCtx, registry, {
        discoverLocalVoice: async () => { throw new Error('unexpected discovery crash') },
      })
    })
    try {
      const handler = failingMounted.routes.get(LIVE_LOCAL_DISCOVERY_PATH)
      const failExchange = createHttpExchange({ method: 'GET' })
      failExchange.req.url = LIVE_LOCAL_DISCOVERY_PATH
      await handler?.(failExchange.req, failExchange.res)
      expect(failExchange.writeHead).toHaveBeenCalledWith(500, expect.anything())
    } finally {
      await failingMounted.fiber.dispose()
    }
  })
})
