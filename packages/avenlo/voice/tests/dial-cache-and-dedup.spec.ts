import type { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { invalidateAliyunTtsVoiceCache } from '../src/aliyun/voices.js'
import { LIVE_CALLS_PATH, LIVE_SETTINGS_PATH, LIVE_VOICES_PATH } from '../src/ids.js'
import * as liveVoicePlugin from '../src/index.ts'
import { ALIYUN_CREDENTIAL_KEY, readStoredProviderConfig, writeProviderConfig } from '../src/settings.js'
import { createHttpExchange, createTestAgent, provideOwnerAdmission } from './test-doubles.ts'

interface FakeWsSocket extends EventEmitter {
  readonly url: string
  sessionUpdate?: unknown
  readyState: number
  closed: boolean
}

const sockets = vi.hoisted(() => [] as FakeWsSocket[])
vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events')
  class MockWebSocket extends EventEmitter implements FakeWsSocket {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSING = 2
    static readonly CLOSED = 3

    readonly url: string
    sessionUpdate?: unknown
    readyState = MockWebSocket.OPEN
    closed = false

    constructor(url = '') {
      super()
      this.url = url
      sockets.push(this)
      queueMicrotask(() => {
        if (this.closed) return
        this.emit('open')
        if (this.url.includes('/realtime')) {
          this.emit('message', Buffer.from(JSON.stringify({ type: 'session.created', session: { id: 'omni-1' } })), false)
        }
      })
    }

    send(data: string | Buffer): void {
      if (typeof data !== 'string') return
      const parsed = JSON.parse(data) as { type?: string; header?: { action?: string; task_id?: string } }
      if (parsed.header?.action === 'run-task' && parsed.header.task_id) {
        const taskId = parsed.header.task_id
        queueMicrotask(() => {
          if (!this.closed) {
            this.emit('message', Buffer.from(JSON.stringify({ header: { task_id: taskId, event: 'task-started' }, payload: {} })), false)
          }
        })
      } else if (parsed.type === 'session.update') {
        this.sessionUpdate = parsed
        queueMicrotask(() => {
          if (!this.closed) {
            this.emit('message', Buffer.from(JSON.stringify({ type: 'session.updated', session: { id: 'omni-1' } })), false)
          }
        })
      }
    }

    close(): void {
      this.closed = true
      this.readyState = MockWebSocket.CLOSED
      this.emit('close', 1000)
    }

    terminate(): void {
      this.close()
    }
  }

  class MockWebSocketServer {
    readonly clients = new Set<{ terminate(): void }>()
    handleUpgrade(): void {}
    close(cb?: () => void): void { cb?.() }
  }

  return {
    default: MockWebSocket,
    WebSocket: MockWebSocket,
    WebSocketServer: MockWebSocketServer,
  }
})

let home: string
let previousHome: string | undefined
const cleanups: Array<() => Promise<void>> = []

beforeEach(async () => {
  sockets.length = 0
  invalidateAliyunTtsVoiceCache()
  home = await mkdtemp(join(tmpdir(), 'avenlo-voice-dial-dedup-'))
  previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  invalidateAliyunTtsVoiceCache()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  await rm(home, { recursive: true, force: true })
})

describe('single-dial config/credential dedup, instruction skip, and TTS OK status cache', () => {
  it('reads credentials once per dial, skips Omni instructions on asr-tts, caches OK TTS voice checks, and invalidates on settings/voice updates', async () => {
    await writeProviderConfig({
      transportMode: 'asr-tts',
      baseUrl: 'https://dashscope.aliyuncs.com',
      ttsVoiceId: 'cosyvoice-v3-flash-cached-v1',
      customVoices: [{ id: 'cosyvoice-v3-flash-cached-v1', name: '缓存测试音色', targetModel: 'cosyvoice-v3-flash' }],
    })

    const fetchSpy = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { input?: { action?: string } } : {}
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('customization') && body.input?.action === 'create_voice') {
        return new Response(JSON.stringify({
          output: { voice_id: 'cosyvoice-v3-flash-new-v2', target_model: 'cosyvoice-v3-flash' },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({
        output: { voice_id: 'cosyvoice-v3-flash-cached-v1', target_model: 'cosyvoice-v3-flash', status: 'OK' },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchSpy)

    const { agent } = createTestAgent('dial-dedup-session')
    const rootCtx = new Context()
    cleanups.push(() => rootCtx.fiber.dispose())
    provideOwnerAdmission(rootCtx)

    const routes = new Map<string, (req: never, res: never) => void | Promise<void>>()
    const webServerKey: string = 'webServer'
    rootCtx.provide(webServerKey, {
      register: (route: { path: string; handler: (req: never, res: never) => void | Promise<void> }) => {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    })
    const memorySpy = vi.fn(() => '<memory>- [user_fact] test</memory>')
    const memoryKey: string = 'avenloMemoryContext'
    rootCtx.provide(memoryKey, { renderForSession: memorySpy })
    const agentsKey: string = 'agents'
    rootCtx.provide(agentsKey, { roots: () => [agent] })
    const commandsKey: string = 'commands'
    rootCtx.provide(commandsKey, { register: () => () => {} })
    const sessionsKey: string = 'sessions'
    rootCtx.provide(sessionsKey, {})

    const readRecordSpy = vi.fn(async (key: string) => (key === String(ALIYUN_CREDENTIAL_KEY)
      ? { kind: 'api-key', key: 'sk-dedup-test' }
      : undefined))
    const credKey: string = 'credentials'
    rootCtx.provide(credKey, {
      resolve: async () => undefined,
      readRecord: readRecordSpy,
    })

    await rootCtx.plugin(liveVoicePlugin)
    await new Promise(resolve => setTimeout(resolve, 10))
    readRecordSpy.mockClear()

    const callsHandler = routes.get(LIVE_CALLS_PATH)
    const settingsHandler = routes.get(LIVE_SETTINGS_PATH)
    const voicesHandler = routes.get(LIVE_VOICES_PATH)
    if (!callsHandler || !settingsHandler || !voicesHandler) throw new Error('expected routes')

    // 1. First asr-tts dial: 1 credential read, 0 memory instruction builds, 1 voice query fetch.
    const dial1 = createHttpExchange({ method: 'POST', body: JSON.stringify({ sessionId: 'dial-dedup-session' }) })
    await callsHandler(dial1.req as never, dial1.res as never)
    expect(dial1.res.statusCode).toBe(200)
    expect(readRecordSpy).toHaveBeenCalledTimes(1)
    expect(memorySpy).not.toHaveBeenCalled()
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    // 2. Second asr-tts dial hits the 5-min OK cache -> still only 1 fetch call total!
    readRecordSpy.mockClear()
    const dial2 = createHttpExchange({ method: 'POST', body: JSON.stringify({ sessionId: 'dial-dedup-session' }) })
    await callsHandler(dial2.req as never, dial2.res as never)
    expect(dial2.res.statusCode).toBe(200)
    expect(readRecordSpy).toHaveBeenCalledTimes(1)
    expect(memorySpy).not.toHaveBeenCalled()
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    // 3. PUT /settings invalidates the OK cache -> next dial re-queries fetch!
    const settingsPut = createHttpExchange({ method: 'PUT', body: JSON.stringify({ region: 'beijing' }) })
    await settingsHandler(settingsPut.req as never, settingsPut.res as never)
    expect(settingsPut.res.statusCode).toBe(200)

    const dial3 = createHttpExchange({ method: 'POST', body: JSON.stringify({ sessionId: 'dial-dedup-session' }) })
    await callsHandler(dial3.req as never, dial3.res as never)
    expect(dial3.res.statusCode).toBe(200)
    expect(fetchSpy).toHaveBeenCalledTimes(2)

    // 4. POST /voices invalidates cache for updated/enrolled voiceId; switching to omni builds instructions once.
    const createVoice = createHttpExchange({
      method: 'POST',
      body: JSON.stringify({
        ttsKind: 'clone',
        consent: true,
        prefix: 'cachetest',
        mime: 'audio/wav',
        data: Buffer.from('wav').toString('base64'),
      }),
    })
    await voicesHandler(createVoice.req as never, createVoice.res as never)
    expect(createVoice.res.statusCode).toBe(200)

    // Skydive uses native audio and tool calls, even when regular voice defaults to independent ASR.
    const dial = async (fields: Record<string, unknown>) => {
      const tx = createHttpExchange({ method: 'POST', body: JSON.stringify({ sessionId: 'dial-dedup-session', ...fields }) })
      await callsHandler(tx.req as never, tx.res as never)
      return tx
    }
    const unscoped = await dial({ shareScreen: true })
    expect(unscoped.res.statusCode).toBe(400)
    const malformed = await dial({ skydive: true, shareScreen: 'false' })
    expect(malformed.res.statusCode).toBe(400)
    const config = await readStoredProviderConfig()
    await writeProviderConfig({ ...config, provider: 'openai-compatible' })
    const blocked = await dial({ skydive: true })
    expect(JSON.parse(blocked.bodyText())).toMatchObject({ code: 'SKYDIVE_REALTIME_REQUIRED' })
    await writeProviderConfig({ ...config, workspaceId: 'ws-omni-dedup', transportMode: 'asr-tts' })
    const sky = await dial({ skydive: true, voice: 'Tina' })
    expect(sky.res.statusCode).toBe(200)
    expect(JSON.parse(sky.bodyText())).toMatchObject({ skydive: true, shareScreen: false })
    expect(sockets.at(-1)?.sessionUpdate).toMatchObject({
      session: {
        modalities: ['text', 'audio'],
        tools: [
          { function: { name: 'voice_delegate_task' } },
          { function: { name: 'desktop_quick_action' } },
          { function: { name: 'voice_end_call' } },
        ],
      },
    })
    expect((await readStoredProviderConfig()).transportMode).toBe('asr-tts')
    const normal = await dial({})
    expect(normal.res.statusCode).toBe(200)
    expect(JSON.parse(normal.bodyText())).not.toHaveProperty('skydive')
    expect(sockets.at(-1)?.sessionUpdate).toBeUndefined()

    const omniSwitch = createHttpExchange({
      method: 'PUT',
      body: JSON.stringify({ transportMode: 'omni', workspaceId: 'ws-omni-dedup' }),
    })
    await settingsHandler(omniSwitch.req as never, omniSwitch.res as never)
    expect(omniSwitch.res.statusCode).toBe(200)

    readRecordSpy.mockClear()
    memorySpy.mockClear()
    const omniDial = createHttpExchange({ method: 'POST', body: JSON.stringify({ sessionId: 'dial-dedup-session' }) })
    await callsHandler(omniDial.req as never, omniDial.res as never)
    expect(omniDial.res.statusCode).toBe(200)
    expect(readRecordSpy).toHaveBeenCalledTimes(1)
    expect(memorySpy).toHaveBeenCalledTimes(1)
  })
})
