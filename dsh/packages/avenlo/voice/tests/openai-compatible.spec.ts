import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as liveVoicePlugin from '../src/index.ts'
import { LIVE_VOICES_PREVIEW_PATH } from '../src/ids.ts'
import * as localSapi from '../src/local-sapi-tts.ts'
import {
  decodeOpenAiSpeechAudio,
  DEFAULT_OPENAI_PREVIEW_TEXT,
  encodePcm16ToWav,
  OpenAiCompatibleSessionVoiceProvider,
  synthesizeOpenAiCompatibleSpeech,
  transcribeOpenAiCompatible,
} from '../src/provider/openai-compatible.ts'
import { registerLiveVoiceRoutes } from '../src/routes.ts'
import {
  ALIYUN_CREDENTIAL_KEY,
  deleteOpenAiCompatibleKey,
  isOpenAiCompatibleLoopbackUrl,
  OPENAI_COMPATIBLE_CREDENTIAL_KEY,
  openAiCompatibleConfigError,
  parseOpenAiCompatibleBaseUrl,
  readOpenAiCompatibleKey,
  readStoredProviderConfig,
  selectLiveProviderKindFor,
  storeAliyunKey,
  storeOpenAiCompatibleKey,
  writeProviderConfig,
} from '../src/settings.ts'
import { createHttpExchange, createTestAgent, createTestRegistry, mountRouteRegistry, provideOwnerAdmission } from './test-doubles.ts'

function createTonePcm16(samples: number, amplitude = 4_000): Buffer {
  const buf = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i += 1) {
    const sample = Math.round(Math.sin((i / 16) * Math.PI * 2) * amplitude)
    buf.writeInt16LE(sample, i * 2)
  }
  return buf
}

function createStereoWav16k(frames: number): Buffer {
  const dataBytes = frames * 2 * 2
  const wav = Buffer.alloc(44 + dataBytes)
  wav.write('RIFF', 0, 'ascii')
  wav.writeUInt32LE(36 + dataBytes, 4)
  wav.write('WAVE', 8, 'ascii')
  wav.write('fmt ', 12, 'ascii')
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(2, 22)
  wav.writeUInt32LE(16_000, 24)
  wav.writeUInt32LE(16_000 * 4, 28)
  wav.writeUInt16LE(4, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36, 'ascii')
  wav.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < frames; i += 1) {
    wav.writeInt16LE(1_200, 44 + i * 4)
    wav.writeInt16LE(2_000, 44 + i * 4 + 2)
  }
  return wav
}

function createCredentialContext(keys: Map<string, string>): Context {
  const ctx = new Context()
  const keyService: string = 'credentials'
  ctx.provide(keyService, {
    resolve: async () => undefined,
    readRecord: async (key: string) => {
      const value = keys.get(key)
      return value === undefined ? undefined : { kind: 'api-key' as const, key: value }
    },
    modifyRecord: async (key: string, mutate: (cur: unknown) => Promise<{ kind: 'api-key'; key: string }>) => {
      const next = await mutate(undefined)
      keys.set(key, next.key)
      return next
    },
    deleteRecord: async (key: string) => {
      keys.delete(key)
    },
  })
  return ctx
}

describe('OpenAI-compatible voice provider & settings', () => {
  let home: string
  let prevHome: string | undefined
  const cleanups: (() => Promise<void> | void)[] = []

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'avenlo-voice-openai-'))
    prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    for (const dispose of cleanups.splice(0).reverse()) {
      await dispose()
    }
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  })

  describe('URL SSRF & loopback validation', () => {
    it('accepts https remote URLs and http loopback URLs while normalizing trailing slashes', () => {
      expect(parseOpenAiCompatibleBaseUrl('https://api.openai.com/v1///')).toBe('https://api.openai.com/v1')
      expect(parseOpenAiCompatibleBaseUrl('https://speech.example.com/')).toBe('https://speech.example.com')
      expect(parseOpenAiCompatibleBaseUrl('http://127.0.0.1:8000/v1/')).toBe('http://127.0.0.1:8000/v1')
      expect(parseOpenAiCompatibleBaseUrl('http://LOCALHOST:8880/v1/')).toBe('http://localhost:8880/v1')
      expect(parseOpenAiCompatibleBaseUrl('http://[::1]:8000/v1/')).toBe('http://[::1]:8000/v1')

      expect(isOpenAiCompatibleLoopbackUrl('http://127.0.0.1:8000/v1')).toBe(true)
      expect(isOpenAiCompatibleLoopbackUrl('http://localhost:8000/v1')).toBe(true)
      expect(isOpenAiCompatibleLoopbackUrl('http://[::1]:8000/v1')).toBe(true)
      expect(isOpenAiCompatibleLoopbackUrl('https://api.openai.com/v1')).toBe(false)
    })

    it('rejects non-loopback http, embedded credentials, query strings, fragments, non-http schemes, and control chars', () => {
      const invalidUrls = [
        '',
        '   ',
        'http://api.openai.com/v1',
        'http://169.254.169.254/latest/meta-data',
        'http://10.0.0.5:8000/v1',
        'http://localhost.evil.test:8000/v1',
        'http://127.0.0.2:8000/v1',
        'http://2130706433:8000/v1',
        'http://0x7f000001:8000/v1',
        'https://user:pass@api.openai.com/v1',
        'http://@127.0.0.1:8000/v1',
        'https://api.openai.com/v1?key=secret',
        'https://api.openai.com/v1?',
        'https://api.openai.com/v1#frag',
        'ws://127.0.0.1:8000/v1',
        'wss://api.openai.com/v1',
        'file:///etc/passwd',
        'ftp://127.0.0.1/v1',
        'http://127.0.0.1:8000/v1\r\nX-Injected: 1',
        'https://api.openai.com/v1\u0000',
        'https://api.openai.com/v1 extra',
      ]
      for (const candidate of invalidUrls) {
        expect(parseOpenAiCompatibleBaseUrl(candidate), candidate).toBeUndefined()
      }
    })

    it('makes API key optional for loopback endpoints and required for remote https endpoints', () => {
      expect(openAiCompatibleConfigError({
        baseUrl: 'http://127.0.0.1:8000/v1',
        asrModel: 'whisper-1',
        ttsModel: 'tts-1',
        ttsVoice: 'alloy',
        speechRate: 1,
      })).toBeUndefined()

      expect(openAiCompatibleConfigError({
        baseUrl: 'http://[::1]:8000/v1',
        asrModel: 'whisper-1',
        ttsModel: 'tts-1',
        ttsVoice: 'alloy',
        speechRate: 1,
      })).toBeUndefined()

      const remoteNoKey = openAiCompatibleConfigError({
        baseUrl: 'https://api.openai.com/v1',
        asrModel: 'whisper-1',
        ttsModel: 'tts-1',
        ttsVoice: 'alloy',
        speechRate: 1,
      })
      expect(remoteNoKey?.code).toBe('API_KEY_REQUIRED')

      expect(openAiCompatibleConfigError({
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-remote-valid',
        asrModel: 'whisper-1',
        ttsModel: 'tts-1',
        ttsVoice: 'alloy',
        speechRate: 1,
      })).toBeUndefined()
    })

    it('isolates OpenAI-compatible credentials from Aliyun credentials', async () => {
      const keys = new Map<string, string>()
      const ctx = createCredentialContext(keys)
      expect(String(OPENAI_COMPATIBLE_CREDENTIAL_KEY)).toBe('avenlo-voice/openai-compatible')
      expect(String(OPENAI_COMPATIBLE_CREDENTIAL_KEY)).not.toBe(String(ALIYUN_CREDENTIAL_KEY))

      expect(await storeAliyunKey(ctx, 'sk-aliyun-secret')).toBe(true)
      expect(await storeOpenAiCompatibleKey(ctx, 'sk-openai-secret')).toBe(true)
      expect(keys.get(String(ALIYUN_CREDENTIAL_KEY))).toBe('sk-aliyun-secret')
      expect(await readOpenAiCompatibleKey(ctx)).toBe('sk-openai-secret')

      expect(await deleteOpenAiCompatibleKey(ctx)).toBe(true)
      expect(await readOpenAiCompatibleKey(ctx)).toBeUndefined()
      expect(keys.get(String(ALIYUN_CREDENTIAL_KEY))).toBe('sk-aliyun-secret')
    })
  })

  describe('encodePcm16ToWav & audio decoding', () => {
    it('wraps 16 kHz mono PCM16 into a valid 44-byte RIFF WAV header', () => {
      const pcm = createTonePcm16(320)
      const wav = encodePcm16ToWav(pcm)
      expect(wav.length).toBe(44 + pcm.length)
      expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF')
      expect(wav.readUInt32LE(4)).toBe(36 + pcm.length)
      expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE')
      expect(wav.subarray(12, 16).toString('ascii')).toBe('fmt ')
      expect(wav.readUInt32LE(16)).toBe(16)
      expect(wav.readUInt16LE(20)).toBe(1)
      expect(wav.readUInt16LE(22)).toBe(1)
      expect(wav.readUInt32LE(24)).toBe(16_000)
      expect(wav.readUInt32LE(28)).toBe(32_000)
      expect(wav.readUInt16LE(32)).toBe(2)
      expect(wav.readUInt16LE(34)).toBe(16)
      expect(wav.subarray(36, 40).toString('ascii')).toBe('data')
      expect(wav.readUInt32LE(40)).toBe(pcm.length)
      expect(wav.subarray(44).equals(pcm)).toBe(true)

      expect(() => encodePcm16ToWav(Buffer.alloc(3))).toThrow()
      expect(() => encodePcm16ToWav(Buffer.alloc(4), 0)).toThrow()
    })

    it('strips 24 kHz mono WAV headers and resamples stereo 16 kHz WAV to 24 kHz mono PCM16', () => {
      const pcm24 = createTonePcm16(480)
      const wav24 = encodePcm16ToWav(pcm24, 24_000)
      expect(decodeOpenAiSpeechAudio(wav24, 'audio/wav').equals(pcm24)).toBe(true)

      const wav16Stereo = createStereoWav16k(160)
      const converted = decodeOpenAiSpeechAudio(wav16Stereo, 'audio/wav')
      expect(converted.length).toBe(240 * 2)
      expect(converted.readInt16LE(10)).toBeGreaterThan(1_400)
      expect(converted.readInt16LE(10)).toBeLessThan(1_800)

      expect(() => decodeOpenAiSpeechAudio(Buffer.from('{"error":"bad"}'), 'application/json')).toThrow()
    })
  })

  describe('HTTP ASR & TTS engines', () => {
    it('posts WAV multipart FormData to /audio/transcriptions with redirect:error and optional auth', async () => {
      const calls: Array<{ url: string; init: RequestInit | undefined }> = []
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        calls.push({ url, init })
        return new Response(JSON.stringify({ text: '  你好，本地语音识别测试  ' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      })

      const pcm = createTonePcm16(1_600)
      const localTranscript = await transcribeOpenAiCompatible(
        {
          baseUrl: 'http://127.0.0.1:8000/v1/',
          asrModel: 'Systran/faster-whisper-small',
          fetchImpl: fetchMock as typeof fetch,
        },
        pcm,
        new AbortController().signal,
      )
      expect(localTranscript).toBe('你好，本地语音识别测试')
      expect(calls).toHaveLength(1)
      expect(calls[0]?.url).toBe('http://127.0.0.1:8000/v1/audio/transcriptions')
      expect(calls[0]?.init?.redirect).toBe('error')
      expect((calls[0]?.init?.headers as Record<string, string>)?.authorization).toBeUndefined()
      const form = calls[0]?.init?.body
      expect(form).toBeInstanceOf(FormData)
      expect((form as FormData).get('model')).toBe('Systran/faster-whisper-small')
      const uploaded = (form as FormData).get('file')
      expect(uploaded).toBeInstanceOf(Blob)
      const wavHeader = Buffer.from(await (uploaded as Blob).arrayBuffer()).subarray(0, 4).toString('ascii')
      expect(wavHeader).toBe('RIFF')

      // Remote HTTPS includes Bearer token.
      await transcribeOpenAiCompatible(
        {
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-remote-secret-value',
          fetchImpl: fetchMock as typeof fetch,
        },
        pcm,
        new AbortController().signal,
      )
      expect((calls[1]?.init?.headers as Record<string, string>)?.authorization).toBe('Bearer sk-remote-secret-value')
    })

    it('rejects unsafe URLs before fetch, redacts secrets on errors, and honors cancellation for ASR and TTS', async () => {
      const fetchNever = vi.fn()
      await expect(transcribeOpenAiCompatible(
        { baseUrl: 'http://evil.example.com/v1', apiKey: 'sk-top-secret-1234', fetchImpl: fetchNever as typeof fetch },
        createTonePcm16(320),
        new AbortController().signal,
      )).rejects.toThrow()
      await expect(synthesizeOpenAiCompatibleSpeech(
        { baseUrl: 'https://user:pass@api.example.com/v1', apiKey: 'sk-top-secret-1234', fetchImpl: fetchNever as typeof fetch },
        'hello',
        new AbortController().signal,
      )).rejects.toThrow()
      expect(fetchNever).not.toHaveBeenCalled()

      // Secret redaction on 401 and network errors.
      const secret = 'sk-ultra-secret-token-xyz'
      const failingFetch = vi.fn(async () => new Response(`bad key ${secret}`, { status: 401 }))
      await expect(transcribeOpenAiCompatible(
        { baseUrl: 'https://api.example.com/v1', apiKey: secret, fetchImpl: failingFetch as typeof fetch },
        createTonePcm16(320),
        new AbortController().signal,
      )).rejects.toSatisfy((err: Error) => !err.message.includes(secret) && /API key/i.test(err.message))

      const networkThrow = vi.fn(async () => { throw new Error(`redirect failed Bearer ${secret}`) })
      await expect(synthesizeOpenAiCompatibleSpeech(
        { baseUrl: 'https://api.example.com/v1', apiKey: secret, fetchImpl: networkThrow as typeof fetch },
        'hello world',
        new AbortController().signal,
      )).rejects.toSatisfy((err: Error) => !err.message.includes(secret))

      // Immediate abort propagation.
      const abort = new AbortController()
      let observedSignal: AbortSignal | undefined
      const slowFetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
        observedSignal = init?.signal ?? undefined
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
        })
      })
      const pending = synthesizeOpenAiCompatibleSpeech(
        { baseUrl: 'http://127.0.0.1:8000/v1', fetchImpl: slowFetch as typeof fetch },
        'cancel me',
        abort.signal,
      )
      abort.abort()
      await expect(pending).rejects.toThrow()
      expect(observedSignal?.aborted).toBe(true)
    })

    it('synthesizes 24 kHz PCM16 and transparently unwraps RIFF WAV responses from /audio/speech', async () => {
      const rawPcm = createTonePcm16(480)
      const payloads: Array<Record<string, unknown>> = []
      const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        payloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        expect(init?.redirect).toBe('error')
        if (payloads.length === 1) {
          return new Response(new Uint8Array(rawPcm), {
            status: 200,
            headers: { 'content-type': 'audio/pcm' },
          })
        }
        const wav = encodePcm16ToWav(rawPcm, 24_000)
        return new Response(new Uint8Array(wav), {
          status: 200,
          headers: { 'content-type': 'audio/wav' },
        })
      })

      const pcmDirect = await synthesizeOpenAiCompatibleSpeech(
        {
          baseUrl: 'http://127.0.0.1:8880/v1',
          ttsModel: 'kokoro',
          ttsVoice: 'af_heart',
          speechRate: 1.15,
          fetchImpl: fetchMock as typeof fetch,
        },
        '测试语音合成',
        new AbortController().signal,
      )
      expect(pcmDirect.equals(rawPcm)).toBe(true)
      expect(payloads[0]).toEqual({
        model: 'kokoro',
        input: '测试语音合成',
        voice: 'af_heart',
        response_format: 'pcm',
        speed: 1.15,
      })

      const pcmFromWav = await synthesizeOpenAiCompatibleSpeech(
        {
          baseUrl: 'http://127.0.0.1:8880/v1',
          fetchImpl: fetchMock as typeof fetch,
        },
        'WAV 回退测试',
        new AbortController().signal,
      )
      expect(pcmFromWav.equals(rawPcm)).toBe(true)
    })
  })

  describe('OpenAiCompatibleSessionVoiceProvider round-trip & cancellation', () => {
    it('detects speech via RMS VAD, emits transcript, streams TTS chunks, and aborts immediately on cancel/close', async () => {
      const ttsPcm = createTonePcm16(240)
      let inFlightTtsSignal: AbortSignal | undefined
      let hangNextTts = false

      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/audio/transcriptions')) {
          return new Response(JSON.stringify({ text: '帮我查一下今天天气' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url.endsWith('/audio/speech')) {
          if (hangNextTts) {
            inFlightTtsSignal = init?.signal ?? undefined
            return await new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => { reject(new Error('cancelled')) }, { once: true })
            })
          }
          return new Response(new Uint8Array(ttsPcm), {
            status: 200,
            headers: { 'content-type': 'audio/pcm' },
          })
        }
        return new Response('not found', { status: 404 })
      })

      const provider = new OpenAiCompatibleSessionVoiceProvider({
        resolveConfig: () => ({
          baseUrl: 'http://127.0.0.1:8000/v1',
          asrModel: 'whisper-1',
          ttsModel: 'tts-1',
          ttsVoice: 'alloy',
          speechRate: 1,
        }),
        fetchImpl: fetchMock as typeof fetch,
        silenceCommitMs: 120,
        ttsChunkBytes: 160,
      })

      expect(provider.kind).toBe('openai-compatible')
      expect(provider.sessionOwned).toBe(true)
      const status = await provider.status()
      expect(status).toMatchObject({
        kind: 'openai-compatible',
        ready: true,
        baseUrl: 'http://127.0.0.1:8000/v1',
        voiceId: 'alloy',
      })

      const serverEvents: unknown[] = []
      const stoppedIds: (string | undefined)[] = []
      const finals: Array<{ id: string; text: string }> = []
      const audioChunks: Array<{ bytes: number; responseId?: string }> = []
      const finishedIds: string[] = []

      const session = await provider.start(
        {
          sessionId: 'sess-1',
          realtimeSessionId: 'call-oai-1',
          voice: 'alloy',
          instructions: '',
          signal: new AbortController().signal,
        },
        {
          onEvent: (event) => { serverEvents.push(event) },
          onClose: () => {},
          onSpeechStopped: (itemId) => { stoppedIds.push(itemId) },
          onFinalTranscript: (id, text) => { finals.push({ id, text }) },
          onAudio: (pcm, responseId) => {
            audioChunks.push({ bytes: pcm.length, ...(responseId === undefined ? {} : { responseId }) })
          },
          onSpeechFinished: (responseId) => { finishedIds.push(responseId) },
        },
      )

      expect(session.kind).toBe('openai-compatible')
      expect(session.transport).toBe('aliyun-websocket')
      expect(session.sessionOwned).toBe(true)

      await session.connect()
      expect(serverEvents).toContainEqual({ type: 'session.started', session: { id: 'call-oai-1' } })

      // Stream speech followed by silence tail (>120ms = 3,840 bytes at 16kHz PCM16).
      await session.sendAudio(createTonePcm16(1_280, 4_000))
      await session.sendAudio(Buffer.alloc(4_480))
      await vi.waitFor(() => { expect(finals).toHaveLength(1) })
      expect(stoppedIds).toEqual(['oai-asr-1'])
      expect(finals[0]).toEqual({ id: 'oai-asr-1', text: '帮我查一下今天天气' })
      expect(serverEvents).toContainEqual({ type: 'user.speech.started', itemId: 'oai-asr-1' })

      // PTT flush (10,240 zero bytes) also commits immediately.
      await session.sendAudio(createTonePcm16(640, 3_500))
      await session.sendAudio(Buffer.alloc(10_240))
      await vi.waitFor(() => { expect(finals).toHaveLength(2) })

      // Speak multi-segment and finish.
      await session.speakSegment!('今天晴天。', 'resp-1', { finish: false })
      expect(finishedIds).toEqual([])
      expect(audioChunks.reduce((sum, item) => sum + item.bytes, 0)).toBe(ttsPcm.length)
      expect(audioChunks.every(item => item.responseId === 'resp-1')).toBe(true)
      await session.finishSpeech!('resp-1')
      expect(finishedIds).toEqual(['resp-1'])

      // Cancel in-flight TTS immediately aborts the HTTP fetch.
      hangNextTts = true
      const slowSpeak = session.speak!('马上取消这段', 'resp-cancel')
      await vi.waitFor(() => { expect(inFlightTtsSignal).toBeDefined() })
      await session.cancelSpeech()
      expect(inFlightTtsSignal?.aborted).toBe(true)
      await expect(slowSpeak).rejects.toThrow(/cancelled/i)
      expect(finishedIds).toEqual(['resp-1'])

      await session.send({ type: 'session.close' })
      await expect(session.sendAudio(createTonePcm16(320))).rejects.toThrow()
    })
  })

  describe('HTTP routes (/settings & /status) and plugin wiring', () => {
    it('switches providers via /settings and reflects readiness in /status without mixing credentials', async () => {
      const keys = new Map<string, string>([[String(ALIYUN_CREDENTIAL_KEY), 'sk-aliyun-keep-me']])
      const { ctx, routes } = await mountRouteRegistry(createTestRegistry(), registerLiveVoiceRoutes)
      cleanups.push(() => ctx.fiber.dispose())
      const credService: string = 'credentials'
      ctx.provide(credService, {
        resolve: async () => undefined,
        readRecord: async (key: string) => {
          const val = keys.get(key)
          return val === undefined ? undefined : { kind: 'api-key' as const, key: val }
        },
        modifyRecord: async (key: string, mutate: (cur: unknown) => Promise<{ kind: 'api-key'; key: string }>) => {
          const next = await mutate(undefined)
          keys.set(key, next.key)
          return next
        },
        deleteRecord: async (key: string) => {
          keys.delete(key)
        },
      })

      const settingsHandler = [...routes.entries()].find(([path]) => path.endsWith('/settings'))?.[1]
      const statusHandler = [...routes.entries()].find(([path]) => path.endsWith('/status'))?.[1]
      if (!settingsHandler || !statusHandler) throw new Error('missing settings/status routes')

      const putSettings = async (body: object) => {
        const ex = createHttpExchange({ method: 'PUT', body: JSON.stringify(body) })
        await settingsHandler(ex.req, ex.res)
        return ex
      }
      const getStatus = async () => {
        const ex = createHttpExchange({ method: 'GET' })
        await statusHandler(ex.req, ex.res)
        return ex
      }

      // 1. Reject unsafe OpenAI baseUrl cleanly without writing config.
      const badUrl = await putSettings({ provider: 'openai-compatible', openaiBaseUrl: 'http://evil.test/v1' })
      expect(badUrl.writeHead.mock.calls[0]?.[0]).toBe(400)

      // 2. Switch to local keyless loopback server -> ready: true, transport stays aliyun-websocket.
      const localSave = await putSettings({
        provider: 'openai-compatible',
        openaiBaseUrl: 'http://127.0.0.1:8000/v1/',
        openaiAsrModel: 'faster-whisper',
        openaiTtsModel: 'kokoro',
        openaiTtsVoice: 'af_heart',
      })
      expect(localSave.writeHead.mock.calls[0]?.[0]).toBe(200)
      expect(JSON.parse(localSave.bodyText())).toMatchObject({
        provider: 'openai-compatible',
        openaiBaseUrl: 'http://127.0.0.1:8000/v1',
        openaiAsrModel: 'faster-whisper',
        openaiTtsModel: 'kokoro',
        openaiTtsVoice: 'af_heart',
        openaiHasKey: false,
        ready: true,
      })
      expect(await selectLiveProviderKindFor(ctx)).toBe('openai-compatible')

      const localStatus = JSON.parse((await getStatus()).bodyText()) as Record<string, unknown>
      expect(localStatus).toMatchObject({
        ready: true,
        transport: 'aliyun-websocket',
        voiceId: 'af_heart',
        defaultVoice: 'af_heart',
        provider: expect.objectContaining({
          kind: 'openai-compatible',
          ready: true,
          baseUrl: 'http://127.0.0.1:8000/v1',
          voiceId: 'af_heart',
        }),
      })

      // 3. Remote HTTPS without key -> ready: false + API_KEY_REQUIRED; saving key stores under openai-compatible only.
      const remoteNoKey = await putSettings({
        provider: 'openai-compatible',
        openaiBaseUrl: 'https://api.example.com/v1',
      })
      expect(remoteNoKey.writeHead.mock.calls[0]?.[0]).toBe(200)
      expect(JSON.parse(remoteNoKey.bodyText())).toMatchObject({
        ready: false,
        errorCode: 'API_KEY_REQUIRED',
      })

      const remoteWithKey = await putSettings({
        provider: 'openai-compatible',
        openaiApiKey: 'sk-openai-secret-9876',
      })
      expect(remoteWithKey.writeHead.mock.calls[0]?.[0]).toBe(200)
      expect(remoteWithKey.bodyText()).not.toContain('sk-openai-secret-9876')
      expect(JSON.parse(remoteWithKey.bodyText())).toMatchObject({
        ready: true,
        openaiHasKey: true,
        openaiKeyHint: '9876',
      })
      expect(keys.get(String(OPENAI_COMPATIBLE_CREDENTIAL_KEY))).toBe('sk-openai-secret-9876')
      expect(keys.get(String(ALIYUN_CREDENTIAL_KEY))).toBe('sk-aliyun-keep-me')

      // 4. Clear OpenAI key without touching Aliyun key.
      const cleared = await putSettings({ clearOpenaiApiKey: true })
      expect(cleared.writeHead.mock.calls[0]?.[0]).toBe(200)
      expect(JSON.parse(cleared.bodyText())).toMatchObject({
        openaiHasKey: false,
        ready: false,
        errorCode: 'API_KEY_REQUIRED',
      })
      expect(keys.has(String(OPENAI_COMPATIBLE_CREDENTIAL_KEY))).toBe(false)
      expect(keys.get(String(ALIYUN_CREDENTIAL_KEY))).toBe('sk-aliyun-keep-me')

      // 5. Switch back to Aliyun and confirm Aliyun remains intact.
      const backToAliyun = await putSettings({ provider: 'aliyun' })
      expect(backToAliyun.writeHead.mock.calls[0]?.[0]).toBe(200)
      expect(JSON.parse(backToAliyun.bodyText())).toMatchObject({
        provider: 'aliyun',
        hasKey: true,
        ready: true,
      })
      expect((await readStoredProviderConfig()).provider).toBe('aliyun')
    })

    it('routes avenloVoiceAsr, avenloReminderSpeech (with local SAPI fallback), and live dial to OpenAI-compatible provider', async () => {
      await writeProviderConfig({
        provider: 'openai-compatible',
        openaiBaseUrl: 'http://127.0.0.1:8000/v1',
        openaiAsrModel: 'whisper-1',
        openaiTtsModel: 'tts-1',
        openaiTtsVoice: 'alloy',
      })

      const ttsPcm = createTonePcm16(240)
      let failTts = false
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/audio/transcriptions')) {
          return new Response(JSON.stringify({ text: '本机转写成功' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url.endsWith('/audio/speech')) {
          if (failTts) return new Response('unavailable', { status: 503 })
          return new Response(new Uint8Array(ttsPcm), {
            status: 200,
            headers: { 'content-type': 'audio/pcm' },
          })
        }
        return new Response('not found', { status: 404 })
      })
      vi.stubGlobal('fetch', fetchMock)

      const routes = new Map<string, (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void | Promise<void>>()
      const { agent } = createTestAgent('sess-oai')
      const ctx = new Context()
      cleanups.push(() => ctx.fiber.dispose())
      provideOwnerAdmission(ctx)
      const webServerKey: string = 'webServer'
      ctx.provide(webServerKey, {
        register: (route: { path: string; handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void | Promise<void> }) => {
          routes.set(route.path, route.handler)
          return () => { routes.delete(route.path) }
        },
        registerUpgrade: () => () => {},
      })
      ctx.provide('agents', { roots: () => [agent] })
      ctx.provide('commands', { register: () => () => {} })
      ctx.provide('sessions', {})
      ctx.provide('credentials', {
        resolve: async () => undefined,
        readRecord: async () => undefined,
      })
      await ctx.plugin(liveVoicePlugin)

      // 1. avenloVoiceAsr.transcribe routes to OpenAI-compatible HTTP ASR.
      const text = await ctx.avenloVoiceAsr.transcribe(createTonePcm16(640), new AbortController().signal)
      expect(text).toBe('本机转写成功')

      // 2. avenloReminderSpeech.synthesize & synthesizeStream route to OpenAI-compatible HTTP TTS.
      const synth = await ctx.avenloReminderSpeech.synthesize('喝口水休息一下', new AbortController().signal)
      expect(synth.equals(ttsPcm)).toBe(true)

      const streamChunks: Buffer[] = []
      for await (const chunk of ctx.avenloReminderSpeech.synthesizeStream!('新的提醒播报', new AbortController().signal)) {
        streamChunks.push(chunk)
      }
      expect(Buffer.concat(streamChunks).equals(ttsPcm)).toBe(true)

      // 3. When OpenAI-compatible TTS fails on win32, local Windows SAPI fallback still triggers cleanly.
      failTts = true
      const sapiFallbackBuf = Buffer.from([9, 8, 7, 6])
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
      const sapiSpy = vi.spyOn(localSapi, 'synthesizeWindowsLocalSpeech').mockResolvedValue(sapiFallbackBuf)
      const fallbackAudio = await ctx.avenloReminderSpeech.synthesize('回退本地播报测试', new AbortController().signal)
      expect(fallbackAudio.equals(sapiFallbackBuf)).toBe(true)
      expect(sapiSpy).toHaveBeenCalledOnce()

      // 4. Live dial via POST /calls starts an OpenAI-compatible session-owned call on aliyun-websocket transport.
      const callsHandler = [...routes.entries()].find(([path]) => path.endsWith('/calls'))?.[1]
      const stopHandler = [...routes.entries()].find(([path]) => path.endsWith('/stop'))?.[1]
      if (!callsHandler || !stopHandler) throw new Error('missing calls/stop route')
      const dial = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({ sessionId: 'sess-oai' }),
      })
      await callsHandler(dial.req, dial.res)
      expect(dial.writeHead.mock.calls[0]?.[0]).toBe(200)
      const dialBody = JSON.parse(dial.bodyText()) as { transport: string; callToken: string; voice: string }
      expect(dialBody.transport).toBe('aliyun-websocket')
      expect(dialBody.voice).toBe('alloy')
      expect(ctx.avenloVoicePresence.hasActiveCall('sess-oai')).toBe(true)

      const stop = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({ callToken: dialBody.callToken }),
      })
      await stopHandler(stop.req, stop.res)
      expect(stop.writeHead.mock.calls[0]?.[0]).toBe(200)
      expect(ctx.avenloVoicePresence.hasActiveCall('sess-oai')).toBe(false)
    })
  })

  describe('POST /voices/preview for openai-compatible', () => {
    it('synthesizes RIFF WAV preview with latency header for keyless loopback drafts and saved config', async () => {
      const keys = new Map<string, string>([[String(ALIYUN_CREDENTIAL_KEY), 'sk-aliyun-only-secret']])
      const { ctx, routes } = await mountRouteRegistry(createTestRegistry(), registerLiveVoiceRoutes)
      cleanups.push(() => ctx.fiber.dispose())
      const credService: string = 'credentials'
      ctx.provide(credService, {
        resolve: async () => undefined,
        readRecord: async (key: string) => {
          const val = keys.get(key)
          return val === undefined ? undefined : { kind: 'api-key' as const, key: val }
        },
        modifyRecord: async (key: string, mutate: (cur: unknown) => Promise<{ kind: 'api-key'; key: string }>) => {
          const next = await mutate(undefined)
          keys.set(key, next.key)
          return next
        },
        deleteRecord: async (key: string) => { keys.delete(key) },
      })

      const previewHandler = routes.get(LIVE_VOICES_PREVIEW_PATH)
      if (!previewHandler) throw new Error('missing preview route')

      const samplePcm = createTonePcm16(480)
      const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown>; redirect: RequestRedirect | undefined }> = []
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const headers = new Headers(init?.headers)
        const parsedBody = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
        requests.push({ url, headers, body: parsedBody, redirect: init?.redirect })
        return new Response(new Uint8Array(samplePcm), {
          status: 200,
          headers: { 'content-type': 'audio/pcm' },
        })
      })
      vi.stubGlobal('fetch', fetchMock)

      // 1. Explicit draft override on keyless loopback URL while saved provider is still default (aliyun).
      const draftExchange = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({
          provider: 'openai-compatible',
          baseUrl: 'http://127.0.0.1:8000/v1/',
          ttsModel: 'kokoro',
          ttsVoice: 'af_heart',
          speechRate: 1.25,
        }),
      })
      await previewHandler(draftExchange.req, draftExchange.res)
      expect(draftExchange.writeHead.mock.calls[0]?.[0]).toBe(200)
      const draftHeaders = draftExchange.writeHead.mock.calls[0]?.[1] as Record<string, string>
      expect(draftHeaders['content-type']).toBe('audio/wav')
      expect(draftHeaders['cache-control']).toBe('no-store')
      expect(draftHeaders['x-content-type-options']).toBe('nosniff')
      expect(draftHeaders['x-avenlo-voice-latency-ms']).toMatch(/^\d+$/u)

      const wav = draftExchange.bodyBuffer()
      expect(wav.length).toBe(44 + samplePcm.length)
      expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF')
      expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE')
      expect(wav.readUInt16LE(22)).toBe(1)
      expect(wav.readUInt32LE(24)).toBe(24_000)
      expect(wav.readUInt16LE(34)).toBe(16)
      expect(wav.subarray(44).equals(samplePcm)).toBe(true)

      expect(DEFAULT_OPENAI_PREVIEW_TEXT).toBe('你好，这是本机兼容语音测试。')
      expect(requests).toHaveLength(1)
      expect(requests[0]?.url).toBe('http://127.0.0.1:8000/v1/audio/speech')
      expect(requests[0]?.headers.get('authorization')).toBeNull()
      expect(requests[0]?.redirect).toBe('error')
      expect(requests[0]?.body).toEqual({
        model: 'kokoro',
        input: DEFAULT_OPENAI_PREVIEW_TEXT.normalize('NFKC'),
        voice: 'af_heart',
        response_format: 'pcm',
        speed: 1.25,
      })

      // 2. Saved provider = openai-compatible without explicit provider in body uses saved config + custom text.
      await writeProviderConfig({
        provider: 'openai-compatible',
        openaiBaseUrl: 'http://localhost:8080/v1',
        openaiTtsModel: 'tts-local',
        openaiTtsVoice: 'nova',
      })
      const savedExchange = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({ text: '自定义试听短句' }),
      })
      await previewHandler(savedExchange.req, savedExchange.res)
      expect(savedExchange.writeHead.mock.calls[0]?.[0]).toBe(200)
      expect(requests[1]?.url).toBe('http://localhost:8080/v1/audio/speech')
      expect(requests[1]?.body).toMatchObject({
        model: 'tts-local',
        voice: 'nova',
        input: '自定义试听短句',
      })
    })

    it('rejects remote HTTPS without OpenAI key (isolated from Aliyun key) and accepts saved or draft keys', async () => {
      const keys = new Map<string, string>([[String(ALIYUN_CREDENTIAL_KEY), 'sk-aliyun-secret-must-not-leak']])
      const { ctx, routes } = await mountRouteRegistry(createTestRegistry(), registerLiveVoiceRoutes)
      cleanups.push(() => ctx.fiber.dispose())
      const credService: string = 'credentials'
      ctx.provide(credService, {
        resolve: async () => undefined,
        readRecord: async (key: string) => {
          const val = keys.get(key)
          return val === undefined ? undefined : { kind: 'api-key' as const, key: val }
        },
        modifyRecord: async (key: string, mutate: (cur: unknown) => Promise<{ kind: 'api-key'; key: string }>) => {
          const next = await mutate(undefined)
          keys.set(key, next.key)
          return next
        },
        deleteRecord: async (key: string) => { keys.delete(key) },
      })

      const previewHandler = routes.get(LIVE_VOICES_PREVIEW_PATH)
      if (!previewHandler) throw new Error('missing preview route')

      const authHeaders: Array<string | null> = []
      const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        authHeaders.push(new Headers(init?.headers).get('authorization'))
        return new Response(new Uint8Array(createTonePcm16(240)), {
          status: 200,
          headers: { 'content-type': 'audio/pcm' },
        })
      })
      vi.stubGlobal('fetch', fetchMock)

      // Missing OpenAI key on remote HTTPS -> 400 API_KEY_REQUIRED without touching fetch or Aliyun key.
      const missingKey = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({
          provider: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
        }),
      })
      await previewHandler(missingKey.req, missingKey.res)
      expect(missingKey.writeHead.mock.calls[0]?.[0]).toBe(400)
      expect(JSON.parse(missingKey.bodyText())).toMatchObject({
        error: 'API_KEY_REQUIRED',
        code: 'API_KEY_REQUIRED',
      })
      expect(fetchMock).not.toHaveBeenCalled()

      // Saved OPENAI_COMPATIBLE_CREDENTIAL_KEY is used when apiKey is omitted from draft body.
      keys.set(String(OPENAI_COMPATIBLE_CREDENTIAL_KEY), 'sk-saved-openai-key')
      const withSavedKey = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({
          provider: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
        }),
      })
      await previewHandler(withSavedKey.req, withSavedKey.res)
      expect(withSavedKey.writeHead.mock.calls[0]?.[0]).toBe(200)
      expect(authHeaders[0]).toBe('Bearer sk-saved-openai-key')

      // Explicit draft apiKey overrides saved key for testing before saving.
      const withDraftKey = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({
          provider: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-draft-override-key',
        }),
      })
      await previewHandler(withDraftKey.req, withDraftKey.res)
      expect(withDraftKey.writeHead.mock.calls[0]?.[0]).toBe(200)
      expect(authHeaders[1]).toBe('Bearer sk-draft-override-key')
    })

    it('rejects SSRF and malformed URLs before fetch and redacts upstream failures & secrets', async () => {
      const { ctx, routes } = await mountRouteRegistry(createTestRegistry(), registerLiveVoiceRoutes)
      cleanups.push(() => ctx.fiber.dispose())
      const credService: string = 'credentials'
      ctx.provide(credService, {
        resolve: async () => undefined,
        readRecord: async () => undefined,
      })

      const previewHandler = routes.get(LIVE_VOICES_PREVIEW_PATH)
      if (!previewHandler) throw new Error('missing preview route')

      const fetchMock = vi.fn<typeof fetch>()
      vi.stubGlobal('fetch', fetchMock)

      for (const unsafeUrl of [
        '',
        'http://evil.test/v1',
        'http://169.254.169.254/latest/meta-data',
        'http://127.0.0.1.evil.test/v1',
        'https://user:pass@api.example.com/v1',
        'https://api.example.com/v1?token=leak',
        'https://api.example.com/v1#frag',
        'file:///etc/passwd',
      ]) {
        const exchange = createHttpExchange({
          method: 'POST',
          body: JSON.stringify({
            provider: 'openai-compatible',
            baseUrl: unsafeUrl,
          }),
        })
        await previewHandler(exchange.req, exchange.res)
        expect(exchange.writeHead.mock.calls[0]?.[0]).toBe(400)
        expect(JSON.parse(exchange.bodyText())).toMatchObject({
          error: 'INVALID_BASE_URL',
          code: 'INVALID_BASE_URL',
        })
      }
      expect(fetchMock).not.toHaveBeenCalled()

      // Upstream 500 with sensitive response body must return 502 and never echo secret or body.
      const secretKey = 'sk-preview-secret-778899'
      fetchMock.mockResolvedValueOnce(
        new Response(`upstream crash with Bearer ${secretKey} and internal stack`, { status: 500 }),
      )
      const upstream500 = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({
          provider: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
          apiKey: secretKey,
        }),
      })
      await previewHandler(upstream500.req, upstream500.res)
      expect(upstream500.writeHead.mock.calls[0]?.[0]).toBe(502)
      expect(upstream500.bodyText()).not.toContain(secretKey)
      expect(upstream500.bodyText()).not.toContain('internal stack')
      expect(JSON.parse(upstream500.bodyText())).toMatchObject({
        error: 'PREVIEW_FAILED',
        upstreamStatus: 500,
      })

      // Upstream 401 maps to redacted 502 API_KEY_INVALID without echoing key.
      fetchMock.mockResolvedValueOnce(
        new Response(`Invalid api key: ${secretKey}`, { status: 401 }),
      )
      const upstream401 = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({
          provider: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
          apiKey: secretKey,
        }),
      })
      await previewHandler(upstream401.req, upstream401.res)
      expect(upstream401.writeHead.mock.calls[0]?.[0]).toBe(502)
      expect(upstream401.bodyText()).not.toContain(secretKey)
      expect(JSON.parse(upstream401.bodyText())).toMatchObject({
        error: 'API_KEY_INVALID',
        code: 'API_KEY_INVALID',
        upstreamStatus: 401,
      })

      // Network error carrying secret in Error message is fully redacted.
      fetchMock.mockRejectedValueOnce(new Error(`ECONNREFUSED Bearer ${secretKey}`))
      const networkErr = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({
          provider: 'openai-compatible',
          baseUrl: 'http://127.0.0.1:8000/v1',
          apiKey: secretKey,
        }),
      })
      await previewHandler(networkErr.req, networkErr.res)
      expect(networkErr.writeHead.mock.calls[0]?.[0]).toBe(502)
      expect(networkErr.bodyText()).not.toContain(secretKey)
      expect(JSON.parse(networkErr.bodyText())).toMatchObject({
        error: 'PREVIEW_FAILED',
      })
    })
  })
})
