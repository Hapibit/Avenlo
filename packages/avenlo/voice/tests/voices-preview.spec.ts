import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { scanSlotFiles, slotRegistrations } from '../../../../scripts/slot-walk.ts'

const transport = vi.hoisted(() => ({
  ttsCalls: 0,
  ttsVoice: '',
  ttsThrow: undefined as Error | undefined,
  omniCalls: 0,
  omniFrames: [] as Record<string, unknown>[],
  omniAudioDeltaBase64: Buffer.from([1, 2, 3, 4]).toString('base64'),
  omniFailMessage: undefined as string | undefined,
}))

vi.mock('../src/aliyun/tts.js', () => ({
  createAliyunTts: vi.fn((options: {
    voice: string
    onAudio: (chunk: Buffer) => void
    onFinished?: () => void
  }) => {
    transport.ttsCalls += 1
    transport.ttsVoice = options.voice
    if (transport.ttsThrow !== undefined) throw transport.ttsThrow
    return {
      speak: () => {},
      finish: () => {
        queueMicrotask(() => {
          options.onAudio(Buffer.from([0x10, 0x20, 0x30, 0x40]))
          options.onFinished?.()
        })
      },
      close: async () => {},
    }
  }),
}))

vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events')
  class FakeWs extends EventEmitter {
    static readonly OPEN = 1
    static readonly CONNECTING = 0
    static readonly CLOSED = 3
    readyState = FakeWs.CONNECTING
    constructor() {
      super()
      transport.omniCalls += 1
      queueMicrotask(() => {
        this.readyState = FakeWs.OPEN
        this.emit('open')
        this.emit('message', JSON.stringify({ type: 'session.created' }))
      })
    }
    send(raw: string): void {
      const frame = JSON.parse(raw) as Record<string, unknown>
      transport.omniFrames.push(frame)
      if (frame.type === 'session.update') {
        queueMicrotask(() => {
          this.emit('message', JSON.stringify({ type: 'session.updated' }))
        })
      } else if (frame.type === 'response.create') {
        queueMicrotask(() => {
          if (transport.omniFailMessage !== undefined) {
            this.emit('message', JSON.stringify({ type: 'error', error: { message: transport.omniFailMessage } }))
            return
          }
          this.emit('message', JSON.stringify({ type: 'response.audio.delta', delta: transport.omniAudioDeltaBase64 }))
          this.emit('message', JSON.stringify({ type: 'response.done' }))
        })
      }
    }
    close(): void {
      this.readyState = FakeWs.CLOSED
      this.emit('close')
    }
    terminate(): void {
      this.readyState = FakeWs.CLOSED
      this.emit('close')
    }
  }
  class FakeWebSocketServer extends EventEmitter {
    clients = new Set()
    close(): void {}
  }
  return { default: FakeWs, WebSocketServer: FakeWebSocketServer }
})

import { LIVE_CALLS_PATH, LIVE_SETTINGS_PATH, LIVE_STATUS_PATH, LIVE_VOICES_PREVIEW_PATH } from '../src/ids.js'
import { LiveCallRegistry } from '../src/controller.js'
import { registerLiveVoiceRoutes } from '../src/routes.js'
import { ALIYUN_CREDENTIAL_KEY, readStoredProviderConfig, writeProviderConfig } from '../src/settings.js'
import { QWEN_OMNI_DEFAULT_VOICE, QWEN_OMNI_VOICES } from '../src/aliyun/voices-catalog.js'
import { resolveAliyunConfig, type AliyunConfig } from '../src/aliyun/config.js'
import { generateOrReadVoicePreview, MAX_PREVIEW_CACHE_FILES, type PreviewKind } from '../src/aliyun/preview.js'
import { encodePcm16ToWav } from '../src/host-utils.js'
import { resolveLiveVoice } from '../src/voices.js'
import { createFakeAliyunProvider, createHttpExchange, createTestAgent, provideOwnerAdmission } from './test-doubles.ts'

let home: string
let previousHome: string | undefined
let previousEnvKey: string | undefined
let previousAiEnvKey: string | undefined
let previousQwenEnvKey: string | undefined

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'avenlo-voice-preview-'))
  previousHome = process.env.DSH_HOME
  previousEnvKey = process.env.DASHSCOPE_API_KEY
  previousAiEnvKey = process.env.AI_DASHSCOPE_API_KEY
  previousQwenEnvKey = process.env.QWEN_API_KEY
  process.env.DSH_HOME = home
  delete process.env.DASHSCOPE_API_KEY
  delete process.env.AI_DASHSCOPE_API_KEY
  delete process.env.QWEN_API_KEY
  transport.ttsCalls = 0
  transport.ttsVoice = ''
  transport.ttsThrow = undefined
  transport.omniCalls = 0
  transport.omniFrames = []
  transport.omniFailMessage = undefined
})

afterEach(async () => {
  vi.unstubAllGlobals()
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  if (previousEnvKey === undefined) delete process.env.DASHSCOPE_API_KEY
  else process.env.DASHSCOPE_API_KEY = previousEnvKey
  if (previousAiEnvKey === undefined) delete process.env.AI_DASHSCOPE_API_KEY
  else process.env.AI_DASHSCOPE_API_KEY = previousAiEnvKey
  if (previousQwenEnvKey === undefined) delete process.env.QWEN_API_KEY
  else process.env.QWEN_API_KEY = previousQwenEnvKey
  await rm(home, { recursive: true, force: true })
})

async function setupRoutes(storedKey?: string, namedKey?: string) {
  const keys = new Map<string, string>()
  if (storedKey !== undefined) keys.set(String(ALIYUN_CREDENTIAL_KEY), storedKey)
  const routes = new Map<string, (req: ReturnType<typeof createHttpExchange>['req'], res: ReturnType<typeof createHttpExchange>['res']) => void | Promise<void>>()
  const ctx = new Context()
  provideOwnerAdmission(ctx)
  const credentialsKey: string = 'credentials'
  ctx.provide(credentialsKey, {
    resolve: async (ref: string) => ref === 'DASHSCOPE_API_KEY' && namedKey !== undefined
      ? { value: namedKey, source: 'file' }
      : undefined,
    readRecord: async (key: string) => {
      const value = keys.get(key)
      return value === undefined ? undefined : { kind: 'api-key', key: value }
    },
    modifyRecord: async (key: string, mutate: (current: unknown) => Promise<{ kind: 'api-key'; key: string }>) => {
      const next = await mutate(undefined)
      keys.set(key, next.key)
      return next
    },
    deleteRecord: async (key: string) => { keys.delete(key) },
  })
  const webServerKey: string = 'webServer'
  ctx.provide(webServerKey, {
    register: (route: { path: string; handler: (req: ReturnType<typeof createHttpExchange>['req'], res: ReturnType<typeof createHttpExchange>['res']) => void | Promise<void> }) => {
      routes.set(route.path, route.handler)
      return () => { routes.delete(route.path) }
    },
    registerUpgrade: () => () => {},
  })
  const { agent } = createTestAgent()
  const { provider } = createFakeAliyunProvider()
  const registry = new LiveCallRegistry(() => agent, { aliyun: provider })
  await ctx.plugin({
    apply(pluginCtx) {
      registerLiveVoiceRoutes(pluginCtx, registry)
    },
  })
  await new Promise<void>(resolve => setImmediate(resolve))
  return { ctx, routes, registry }
}

const previewScope = resolveAliyunConfig({
  DASHSCOPE_API_KEY: 'synthetic-original-key', DASHSCOPE_WORKSPACE_ID: 'preview-one',
  DASHSCOPE_REGION: 'beijing', ALIYUN_REALTIME_MODEL: 'qwen3.8-omni-flash-realtime',
})

it.each<{ field: string; kind: PreviewKind; config: AliyunConfig }>([
  { field: 'inference endpoint', kind: 'tts', config: { ...previewScope, inferenceBaseUrl: previewScope.baseUrl } },
  { field: 'Omni endpoint', kind: 'omni', config: { ...previewScope, baseUrl: 'https://preview-other.cn-beijing.maas.aliyuncs.com' } },
  { field: 'region', kind: 'tts', config: { ...previewScope, region: 'singapore' } },
  { field: 'workspace', kind: 'tts', config: { ...previewScope, workspaceId: 'preview-other' } },
  { field: 'Omni model', kind: 'omni', config: { ...previewScope, model: 'qwen3-omni-flash-realtime' } },
  { field: 'credential', kind: 'omni', config: { ...previewScope, apiKey: 'synthetic-rotated-key' } },
])('does not reuse a clone preview when the effective $field changes', async ({ kind, config }) => {
  const request = { kind, voiceId: 'synthetic-clone-same-id' }
  const wav = encodePcm16ToWav(Buffer.from([1, 2, 3, 4]), 24_000)
  const original = vi.fn(async () => wav)
  const denied = new Error('The new workspace does not own the clone')
  await expect(generateOrReadVoicePreview(previewScope, request, { [kind]: original })).resolves.toEqual(wav)
  await expect(generateOrReadVoicePreview({ ...previewScope }, request, { [kind]: original })).resolves.toEqual(wav)
  expect(original).toHaveBeenCalledTimes(1)
  await expect(generateOrReadVoicePreview(config, request, { [kind]: async () => { throw denied } })).rejects.toThrow(denied)
})

it('regenerates auditions when the route falls back to a rotated environment credential', async () => {
  const { ctx, routes } = await setupRoutes()
  const invoke = async () => {
    const exchange = createHttpExchange({ method: 'POST', body: JSON.stringify({ kind: 'tts', voiceId: 'longanyang' }) })
    await routes.get(LIVE_VOICES_PREVIEW_PATH)?.(exchange.req, exchange.res)
    expect(exchange.writeHead.mock.calls[0]?.[0]).toBe(200)
    return exchange
  }
  try {
    process.env.DASHSCOPE_API_KEY = 'synthetic-environment-first'
    await invoke()
    await invoke()
    expect(transport.ttsCalls).toBe(1)
    process.env.DASHSCOPE_API_KEY = 'synthetic-environment-second'
    const rotated = await invoke()
    expect(transport.ttsCalls).toBe(2)
    expect(rotated.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'cache-control': 'no-store' }))
  } finally {
    await ctx.fiber.dispose()
  }
})

it('keeps the same per-home cache identity when first auditions run concurrently', async () => {
  const tts = vi.fn(async () => encodePcm16ToWav(Buffer.from([1, 2, 3, 4]), 24_000))
  const first = { kind: 'tts', voiceId: 'longanyang' } as const
  const other = { kind: 'tts', voiceId: 'longanhuan' } as const
  await Promise.all([first, other].map(request => generateOrReadVoicePreview(previewScope, request, { tts })))
  const root = join(home, 'avenlo-voice', 'previews')
  expect((await readdir(root)).sort()).toEqual(['.cache-key-v1', 'tts'])
  expect((await readFile(join(root, '.cache-key-v1'))).length).toBe(32)
  expect(await readdir(join(root, 'tts'))).toHaveLength(2)
  await Promise.all([first, other].map(request => generateOrReadVoicePreview(previewScope, request, { tts })))
  expect(tts).toHaveBeenCalledTimes(2)
})

it('can still synthesize an audition when the cache key metadata is invalid', async () => {
  const root = join(home, 'avenlo-voice', 'previews')
  await mkdir(root, { recursive: true })
  await writeFile(join(root, '.cache-key-v1'), Buffer.alloc(33))
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const wav = encodePcm16ToWav(Buffer.from([1, 2, 3, 4]), 24_000)
  try {
    await expect(generateOrReadVoicePreview(previewScope, { kind: 'tts', voiceId: 'longanyang' }, {
      tts: async () => wav,
    })).resolves.toEqual(wav)
    expect(warn).toHaveBeenCalledWith('[avenlo-voice] preview cache unavailable')
    expect(await readdir(root)).toEqual(['.cache-key-v1'])
  } finally {
    warn.mockRestore()
  }
})

async function readSinglePreview(kind: PreviewKind): Promise<Buffer> {
  const dir = join(home, 'avenlo-voice', 'previews', kind)
  const names = await readdir(dir)
  expect(names).toHaveLength(1)
  expect(names[0]).toMatch(/^[\da-f]{64}\.wav$/u)
  return readFile(join(dir, names[0]!))
}

describe('POST /plugins/avenlo-voice/voices/preview and C2/D1 route guarantees', () => {
  it('reports the shared named credential as ready without exposing its value', async () => {
    const { ctx, routes } = await setupRoutes(undefined, 'synthetic-shared-model-key')
    try {
      const exchange = createHttpExchange({ method: 'GET' })
      await routes.get(LIVE_STATUS_PATH)!(exchange.req, exchange.res)
      expect(exchange.writeHead.mock.calls[0]?.[0]).toBe(200)
      expect(JSON.parse(exchange.bodyText())).toMatchObject({ ready: true, provider: { hasKey: true } })
      expect(exchange.bodyText()).not.toContain('synthetic-shared-model-key')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('uses Classic as the effective Singapore narration voice while preserving saved preferences', async () => {
    const { ctx, routes } = await setupRoutes('synthetic')
    const status = async () => {
      const exchange = createHttpExchange({ method: 'GET' })
      await routes.get(LIVE_STATUS_PATH)?.(exchange.req, exchange.res)
      return JSON.parse(exchange.bodyText()) as { voiceId: string; defaultVoice: string }
    }
    try {
      await writeProviderConfig({ region: 'singapore', transportMode: 'asr-tts' })
      expect(await status()).toMatchObject({ voiceId: 'longanhuan', defaultVoice: 'longanhuan' })
      await writeProviderConfig({ region: 'singapore', transportMode: 'asr-tts', ttsVoiceId: 'longanhuan_v3' })
      expect(await status()).toMatchObject({ voiceId: 'longanhuan' })
      expect((await readStoredProviderConfig()).ttsVoiceId).toBe('longanhuan_v3')
      await writeProviderConfig({ region: 'beijing', transportMode: 'asr-tts', ttsVoiceId: 'longanhuan_v3' })
      expect(await status()).toMatchObject({ voiceId: 'longanhuan_v3' })
      await writeProviderConfig({ region: 'singapore', transportMode: 'asr-tts', ttsVoiceId: 'longanyang' })
      expect(await status()).toMatchObject({ voiceId: 'longanyang' })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects the Beijing-only Singapore selection and preview before cache or provider work', async () => {
    await writeProviderConfig({ region: 'singapore', transportMode: 'asr-tts' })
    const cache = join(home, 'avenlo-voice', 'previews', 'tts')
    await mkdir(cache, { recursive: true })
    await writeFile(join(cache, 'longanhuan_v3.wav'), Buffer.alloc(64))
    const { ctx, routes } = await setupRoutes('synthetic')
    try {
      const update = createHttpExchange({ method: 'PUT', body: JSON.stringify({ ttsVoiceId: 'longanhuan_v3' }) })
      await routes.get(LIVE_SETTINGS_PATH)?.(update.req, update.res)
      const preview = createHttpExchange({ method: 'POST', body: JSON.stringify({ kind: 'tts', voiceId: 'longanhuan_v3' }) })
      await routes.get(LIVE_VOICES_PREVIEW_PATH)?.(preview.req, preview.res)
      expect(update.writeHead.mock.calls[0]?.[0]).toBe(400)
      expect(update.bodyText()).toContain('VOICE_UNAVAILABLE')
      expect((await readStoredProviderConfig()).ttsVoiceId).toBeUndefined()
      expect(preview.writeHead.mock.calls[0]?.[0]).toBe(400)
      expect(preview.bodyText()).toContain('VOICE_UNAVAILABLE')
      expect(transport.ttsCalls).toBe(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reports missing workspace before attempting Qwen 3.8 Omni synthesis', async () => {
    const { ctx, routes } = await setupRoutes('synthetic')
    try {
      const exchange = createHttpExchange({ method: 'POST', body: JSON.stringify({ kind: 'omni', voiceId: QWEN_OMNI_DEFAULT_VOICE }) })
      await routes.get(LIVE_VOICES_PREVIEW_PATH)?.(exchange.req, exchange.res)
      expect(exchange.writeHead).toHaveBeenCalledWith(400, expect.anything())
      expect(exchange.bodyText()).toContain('WORKSPACE_ID_REQUIRED')
      expect(transport.omniCalls).toBe(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('validates kind and voiceId path traversal and rejects missing API key with API_KEY_REQUIRED', async () => {
    const { ctx, routes } = await setupRoutes()
    const preview = routes.get(LIVE_VOICES_PREVIEW_PATH)
    if (!preview) throw new Error('missing preview route')
    try {
      for (const badBody of [
        { kind: 'bad', voiceId: 'Tina' },
        { kind: 'tts', voiceId: '' },
        { kind: 'tts', voiceId: '../secret' },
        { kind: 'omni', voiceId: 'sub/dir' },
        { kind: 'omni', voiceId: 'sub\\dir' },
      ]) {
        const exchange = createHttpExchange({ method: 'POST', body: JSON.stringify(badBody) })
        await preview(exchange.req, exchange.res)
        expect(exchange.writeHead.mock.calls[0]?.[0]).toBe(400)
      }

      const missingKey = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({ kind: 'tts', voiceId: 'longanhuan_v3' }),
      })
      await preview(missingKey.req, missingKey.res)
      expect(missingKey.writeHead.mock.calls[0]?.[0]).toBe(400)
      expect(JSON.parse(missingKey.bodyText())).toMatchObject({ error: 'API_KEY_REQUIRED' })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('synthesizes TTS WAV preview and serves subsequent hits from atomic disk cache', async () => {
    const { ctx, routes } = await setupRoutes('sk-preview-test')
    const preview = routes.get(LIVE_VOICES_PREVIEW_PATH)!
    try {
      const first = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({ kind: 'tts', voiceId: 'longanyang' }),
      })
      await preview(first.req, first.res)
      expect(first.writeHead.mock.calls[0]?.[0]).toBe(200)
      expect(transport.ttsCalls).toBe(1)
      expect(transport.ttsVoice).toBe('longanyang')

      const wav = await readSinglePreview('tts')
      expect(wav.length).toBeGreaterThan(44)
      expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF')
      expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE')

      const second = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({ kind: 'tts', voiceId: 'longanyang' }),
      })
      await preview(second.req, second.res)
      expect(second.writeHead.mock.calls[0]?.[0]).toBe(200)
      expect(transport.ttsCalls).toBe(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('synthesizes Omni text-only WS preview without microphone audio and caches to disk', async () => {
    await writeProviderConfig({ workspaceId: 'ws-test' })
    const { ctx, routes } = await setupRoutes('sk-preview-omni')
    const preview = routes.get(LIVE_VOICES_PREVIEW_PATH)!
    try {
      const first = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({ kind: 'omni', voiceId: 'Serena' }),
      })
      await preview(first.req, first.res)
      expect(first.writeHead.mock.calls[0]?.[0]).toBe(200)
      expect(transport.omniCalls).toBe(1)
      expect(transport.omniFrames[0]).toMatchObject({
        type: 'session.update',
        session: { voice: 'Serena', turn_detection: null, input_audio_transcription: null },
      })
      expect(transport.omniFrames[0]?.session).not.toHaveProperty('tools')
      expect(transport.omniFrames.some(f => f.type === 'conversation.item.create')).toBe(true)
      expect(transport.omniFrames.some(f => f.type === 'response.create')).toBe(true)

      const cached = await readSinglePreview('omni')
      expect(cached.subarray(0, 4).toString('ascii')).toBe('RIFF')

      const second = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({ kind: 'omni', voiceId: 'Serena' }),
      })
      await preview(second.req, second.res)
      expect(second.writeHead.mock.calls[0]?.[0]).toBe(200)
      expect(transport.omniCalls).toBe(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each([
    { configured: false, errorCode: 'API_KEY_REQUIRED' },
    { configured: true, errorCode: 'WORKSPACE_ID_REQUIRED' },
  ])('checks local Omni readiness independently of ASR/TTS and reports $errorCode', async ({ configured, errorCode }) => {
    const { ctx, routes } = await setupRoutes(undefined, configured ? 'synthetic-preflight' : undefined)
    const read = async (query = '?skydive=1') => {
      const exchange = createHttpExchange({ method: 'GET' })
      exchange.req.url = LIVE_STATUS_PATH + query
      await routes.get(LIVE_STATUS_PATH)!(exchange.req, exchange.res)
      expect(exchange.writeHead.mock.calls[0]?.[0]).toBe(200)
      return JSON.parse(exchange.bodyText()) as Record<string, unknown>
    }
    try {
      await writeProviderConfig({ transportMode: 'asr-tts', model: 'qwen3.8-omni-flash-realtime' })
      expect((await read('')).ready).toBe(configured)
      const status = await read()
      expect(status).toMatchObject({
        skydive: true, ready: false, webrtc: false, voices: [], defaultVoice: 'Tina',
        provider: { kind: 'aliyun', ready: false, errorCode },
      })
      const provider = status.provider as Record<string, unknown>
      expect(typeof provider.error).toBe('string')
      expect(Object.keys(provider).sort()).toEqual(['error', 'errorCode', 'kind', 'ready'])
      if (configured) {
        await writeProviderConfig({ transportMode: 'asr-tts', workspaceId: 'ws-private-fixture' })
        expect(await read()).toEqual({
          skydive: true, ready: true, webrtc: false, voices: [], defaultVoice: 'Tina', provider: { kind: 'aliyun', ready: true },
        })
      }
      await writeProviderConfig({ provider: 'openai-compatible' })
      expect(await read()).toMatchObject({ skydive: true, provider: { kind: 'openai-compatible' } })
      expect((await read()).provider).not.toMatchObject({ errorCode: 'SKYDIVE_REALTIME_REQUIRED' })
      expect(transport.omniCalls + transport.ttsCalls).toBe(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects legacy non-qwen3.8 models without a workspace on ?skydive=1 and exposes all 4 static client slot registrations', async () => {
    const { ctx, routes } = await setupRoutes(undefined, 'synthetic-legacy-skydive')
    try {
      await writeProviderConfig({
        provider: 'aliyun',
        transportMode: 'omni',
        model: 'qwen3-omni-flash-realtime',
        baseUrl: 'https://dashscope.aliyuncs.com',
      })
      const exchange = createHttpExchange({ method: 'GET' })
      exchange.req.url = `${LIVE_STATUS_PATH}?skydive=1`
      await routes.get(LIVE_STATUS_PATH)!(exchange.req, exchange.res)
      expect(exchange.writeHead.mock.calls[0]?.[0]).toBe(200)
      expect(JSON.parse(exchange.bodyText())).toMatchObject({
        skydive: true,
        ready: false,
        provider: { kind: 'aliyun', ready: false, errorCode: 'WORKSPACE_ID_REQUIRED' },
      })
    } finally {
      await ctx.fiber.dispose()
    }

    const dshRoot = resolve(import.meta.dirname, '../../../..')
    const scanned = scanSlotFiles(dshRoot, ['packages/avenlo/voice/src/client/index.tsx'])
    expect(scanned).toHaveLength(1)
    const regs = slotRegistrations(scanned[0]!)
    expect(regs.map(r => ({ key: r.key, component: r.component, id: r.id, entryKey: r.entryKey }))).toEqual([
      { key: 'settings.section.icon', component: 'VoiceSectionIcon', id: 'avenlo-voice', entryKey: undefined },
      { key: 'settings.section', component: 'LiveVoiceSettings', id: 'avenlo-voice', entryKey: undefined },
      { key: 'conversation.input.right', component: 'LiveChip', id: 'live', entryKey: undefined },
      { key: 'conversation.chat.commandview', component: 'LiveSay', id: undefined, entryKey: 'avenlo-voice' },
      { key: 'conversation.chat.commandview', component: 'LiveHear', id: undefined, entryKey: 'avenlo-voice-hear' },
    ])
  })

  it('reports explicit mute only, not zero proactivity, on the live status route', async () => {
    const { ctx, routes } = await setupRoutes('sk-status-silent')
    let muted = false
    const companionKey: string = 'avenloCompanion'
    ctx.provide(companionKey, {
      snapshot: () => ({ silent: muted, proactivity: 0 }),
      silent: () => muted,
      proactivity: () => 0,
    })
    const readSilent = async (): Promise<boolean> => {
      const exchange = createHttpExchange({ method: 'GET' })
      await routes.get(LIVE_STATUS_PATH)!(exchange.req, exchange.res)
      expect(exchange.writeHead.mock.calls[0]?.[0]).toBe(200)
      return (JSON.parse(exchange.bodyText()) as { silent: boolean }).silent
    }
    try {
      expect(await readSilent()).toBe(false)
      muted = true
      expect(await readSilent()).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('aligns status/calls voice to Aliyun voices (never sol) and triggers zero external Codex warmup requests', async () => {
    const fetchSpy = vi.fn(async () => new Response())
    vi.stubGlobal('fetch', fetchSpy)
    expect(resolveLiveVoice(undefined)).toBe(QWEN_OMNI_DEFAULT_VOICE)
    expect(resolveLiveVoice('sol')).toBe('Tina')
    for (const curated of ['Tina', 'Momo', 'Qiao', 'Serena', 'Raymond', 'Ryan']) {
      expect(QWEN_OMNI_VOICES.some(v => v.value === curated)).toBe(true)
    }

    await writeProviderConfig({ transportMode: 'omni', voiceId: 'Serena', workspaceId: 'ws-test' })
    const { ctx, routes } = await setupRoutes('sk-status-test')
    try {
      const statusExchange = createHttpExchange({ method: 'GET' })
      await routes.get(LIVE_STATUS_PATH)!(statusExchange.req, statusExchange.res)
      expect(statusExchange.writeHead.mock.calls[0]?.[0]).toBe(200)
      const body = JSON.parse(statusExchange.bodyText()) as {
        voiceId: string
        defaultVoice: string
        provider: { kind: string; voiceId: string }
        transport: string
      }
      expect(body.transport).toBe('aliyun-websocket')
      expect(body.provider.kind).toBe('aliyun')
      expect(body.voiceId).toBe('Serena')
      expect(body.defaultVoice).toBe('Tina')
      expect(body.provider.voiceId).toBe('Serena')
      const settingsExchange = createHttpExchange({ method: 'GET' })
      await routes.get(LIVE_SETTINGS_PATH)!(settingsExchange.req, settingsExchange.res)
      expect(JSON.parse(settingsExchange.bodyText())).toMatchObject({ transportMode: 'omni', voiceId: 'Serena' })
      expect(fetchSpy).not.toHaveBeenCalled()

      await writeProviderConfig({ transportMode: 'asr-tts', ttsVoiceId: 'longanyang', workspaceId: 'ws-test' })
      const ttsStatusExchange = createHttpExchange({ method: 'GET' })
      await routes.get(LIVE_STATUS_PATH)!(ttsStatusExchange.req, ttsStatusExchange.res)
      const ttsBody = JSON.parse(ttsStatusExchange.bodyText()) as { voiceId: string; defaultVoice: string }
      expect(ttsBody.voiceId).toBe('longanyang')
      expect(ttsBody.defaultVoice).toBe('longanyang')

      const callExchange = createHttpExchange({ method: 'POST', body: JSON.stringify({ sessionId: 'fixture-session' }) })
      await routes.get(LIVE_CALLS_PATH)!(callExchange.req, callExchange.res)
      expect(callExchange.writeHead.mock.calls[0]?.[0]).toBe(200)
      expect(JSON.parse(callExchange.bodyText())).toMatchObject({
        transport: 'aliyun-websocket',
        voice: 'Tina',
        audioPath: 'plugins/avenlo-voice/audio',
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('requires a workspace for Qwen 3.8 Omni and reports ASR+TTS ready on the shared DashScope host', async () => {
    vi.stubEnv('DASHSCOPE_WORKSPACE_ID', undefined)
    vi.stubEnv('ALIYUN_WORKSPACE_ID', undefined)
    const { ctx, routes } = await setupRoutes('sk-status-fixture')
    const status = routes.get(LIVE_STATUS_PATH)!
    const getStatus = async (): Promise<unknown> => {
      const exchange = createHttpExchange({ method: 'GET' })
      await status(exchange.req, exchange.res)
      expect(exchange.writeHead.mock.calls[0]?.[0]).toBe(200)
      return JSON.parse(exchange.bodyText())
    }
    const baseUrl = 'https://dashscope.aliyuncs.com'
    try {
      expect(await getStatus()).toMatchObject({ ready: true, voiceId: 'longanhuan_v3' })
      await writeProviderConfig({ baseUrl, model: 'qwen3.8-omni-flash-realtime', transportMode: 'omni' })
      expect(await getStatus()).toMatchObject({
        ready: false,
        provider: { error: 'Qwen3.8 realtime needs the Model Studio workspace ID.' },
      })
      await writeProviderConfig({ baseUrl, transportMode: 'asr-tts', ttsVoiceId: 'longanyang' })
      expect(await getStatus()).toMatchObject({
        ready: true,
        voiceId: 'longanyang',
        provider: { ready: true, baseUrl, model: 'cosyvoice-v3-flash' },
      })
    } finally {
      vi.unstubAllEnvs()
      await ctx.fiber.dispose()
    }
  })

  it('rejects unlisted voiceId on preview while permitting enrolled custom voices, and enforces cache file cap', async () => {
    await writeProviderConfig({
      workspaceId: 'ws-test',
      customVoices: [{ id: 'cosyvoice-v3-flash-custom01', name: 'MyCustom', targetModel: 'cosyvoice-v3-flash' }],
    })
    const { ctx, routes } = await setupRoutes('sk-preview-allowlist')
    const preview = routes.get(LIVE_VOICES_PREVIEW_PATH)!
    try {
      const unknown = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({ kind: 'omni', voiceId: 'arbitrary-unlisted-voice' }),
      })
      await preview(unknown.req, unknown.res)
      expect(unknown.writeHead.mock.calls[0]?.[0]).toBe(400)
      expect(JSON.parse(unknown.bodyText())).toMatchObject({ error: 'INVALID_VOICE_ID' })
      expect(transport.omniCalls).toBe(0)

      const customOk = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({ kind: 'tts', voiceId: 'cosyvoice-v3-flash-custom01' }),
      })
      await preview(customOk.req, customOk.res)
      expect(customOk.writeHead.mock.calls[0]?.[0]).toBe(200)
      expect(transport.ttsCalls).toBe(1)

      const cacheDir = join(home, 'avenlo-voice', 'previews', 'tts')
      await mkdir(cacheDir, { recursive: true })
      const baseTime = Date.now() - 200_000
      for (let idx = 0; idx < MAX_PREVIEW_CACHE_FILES; idx += 1) {
        const f = join(cacheDir, `old-${String(idx).padStart(3, '0')}.wav`)
        await writeFile(f, Buffer.alloc(64, 1))
        const mtime = new Date(baseTime + idx * 1000)
        await utimes(f, mtime, mtime)
      }
      const newest = encodePcm16ToWav(Buffer.from([4, 3, 2, 1]), 24_000)
      await generateOrReadVoicePreview(
        { apiKey: 'sk-preview-allowlist', baseUrl: 'https://dashscope.aliyuncs.com', model: 'qwen3.8-omni-flash-realtime' },
        { kind: 'tts', voiceId: 'longanhuan_v3' },
        { tts: async () => newest },
      )
      const after = (await readdir(cacheDir)).filter(name => name.endsWith('.wav'))
      expect(after.length).toBeLessThanOrEqual(MAX_PREVIEW_CACHE_FILES)
      expect(after.filter(name => /^[\da-f]{64}\.wav$/u.test(name))).toHaveLength(2)
      expect(after).not.toContain('old-000.wav')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('A10 regression: settles cleanly, clears and unrefs preview timeout when createAliyunTts throws synchronously', async () => {
    transport.ttsThrow = new Error('sync ws init failed')
    let unrefCalled = false
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout')
    const realSetTimeout = globalThis.setTimeout
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
    ) => {
      const handle = realSetTimeout(fn, ms)
      const origUnref = handle.unref.bind(handle)
      handle.unref = () => {
        unrefCalled = true
        return origUnref()
      }
      return handle
    }) as typeof setTimeout)

    try {
      await expect(
        generateOrReadVoicePreview(previewScope, { kind: 'tts', voiceId: 'longanyang' }),
      ).rejects.toMatchObject({ status: 502, code: 'PREVIEW_FAILED', message: 'Could not start TTS preview' })
      expect(unrefCalled).toBe(true)
      expect(clearSpy).toHaveBeenCalled()
    } finally {
      setTimeoutSpy.mockRestore()
      clearSpy.mockRestore()
    }
  })
})
