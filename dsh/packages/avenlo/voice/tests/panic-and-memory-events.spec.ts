import type { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LiveCallRegistry } from '../src/controller.ts'
import { LIVE_CALLS_PATH } from '../src/ids.ts'
import * as liveVoicePlugin from '../src/index.ts'
import { ALIYUN_CREDENTIAL_KEY, writeProviderConfig } from '../src/settings.ts'
import { createHttpExchange, createTestAgent, provideOwnerAdmission } from './test-doubles.ts'

interface FakeWsSocket extends EventEmitter {
  readonly url: string
  readyState: number
  sent: (string | Buffer)[]
  closed: boolean
}

function readOmniSessionUpdates(
  socket: Pick<FakeWsSocket, 'sent'>,
): { type?: string; session?: { instructions?: string } }[] {
  return socket.sent
    .filter((item): item is string => typeof item === 'string')
    .map(raw => JSON.parse(raw) as { type?: string; session?: { instructions?: string } })
    .filter(frame => frame.type === 'session.update')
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
    readyState = MockWebSocket.OPEN
    sent: (string | Buffer)[] = []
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
      this.sent.push(data)
      if (typeof data === 'string') {
        const parsed = JSON.parse(data) as {
          type?: string
          header?: { action?: string; task_id?: string }
        }
        if (parsed.header?.action === 'run-task' && parsed.header.task_id) {
          const taskId = parsed.header.task_id
          queueMicrotask(() => {
            if (!this.closed) {
              this.emit(
                'message',
                Buffer.from(JSON.stringify({ header: { task_id: taskId, event: 'task-started' }, payload: {} })),
                false,
              )
            }
          })
        } else if (parsed.type === 'session.update') {
          queueMicrotask(() => {
            if (!this.closed) {
              this.emit('message', Buffer.from(JSON.stringify({ type: 'session.updated', session: { id: 'omni-1' } })), false)
            }
          })
        }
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
const cleanups: (() => Promise<void>)[] = []

beforeEach(async () => {
  sockets.length = 0
  home = await mkdtemp(join(tmpdir(), 'avenlo-voice-plugin-events-'))
  previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
})

afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  await rm(home, { recursive: true, force: true })
})

describe('avenlo-voice Cordis event listeners in index.ts', () => {
  it('wires avenlo/panic-silent and avenlo/memory-changed to LiveCallRegistry across plugin fibers', async () => {
    await writeProviderConfig({
      transportMode: 'asr-tts',
      baseUrl: 'https://dashscope.aliyuncs.com',
    })

    const { agent } = createTestAgent('panic-voice-session')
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
    const agentsKey: string = 'agents'
    rootCtx.provide(agentsKey, { roots: () => [agent] })
    const commandsKey: string = 'commands'
    rootCtx.provide(commandsKey, { register: () => () => {} })
    const sessionsKey: string = 'sessions'
    rootCtx.provide(sessionsKey, {})
    const credKey: string = 'credentials'
    rootCtx.provide(credKey, {
      resolve: async () => undefined,
      readRecord: async (key: string) => key === String(ALIYUN_CREDENTIAL_KEY)
        ? { kind: 'api-key', key: 'sk-panic-test' }
        : undefined,
    })

    const refreshSpy = vi.spyOn(LiveCallRegistry.prototype, 'refreshMemoryInstructions')
    await rootCtx.plugin(liveVoicePlugin)

    const callsHandler = routes.get(LIVE_CALLS_PATH)
    if (!callsHandler) throw new Error('expected calls handler')
    const dial = createHttpExchange({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'panic-voice-session' }),
    })
    await callsHandler(dial.req as never, dial.res as never)
    expect(dial.res.statusCode).toBe(200)
    expect(rootCtx.avenloVoicePresence.hasActiveCall('panic-voice-session')).toBe(true)
    expect(sockets).toHaveLength(1)
    expect(sockets[0]?.closed).toBe(false)

    // Emit memory-changed from sibling fiber -> triggers registry.refreshMemoryInstructions()
    let emitMemoryChanged: (() => void) | undefined
    let emitPanicSilent: ((silent: boolean) => void) | undefined
    await rootCtx.plugin({
      name: 'sibling-event-emitter',
      apply(subCtx) {
        emitMemoryChanged = () => { subCtx.emit('avenlo/memory-changed', { kind: 'approved' }) }
        emitPanicSilent = (silent) => { subCtx.emit('avenlo/panic-silent', silent) }
      },
    })

    emitMemoryChanged?.()
    expect(refreshSpy).toHaveBeenCalledTimes(1)

    // silent === false keeps the active call open
    emitPanicSilent?.(false)
    await Promise.resolve()
    expect(rootCtx.avenloVoicePresence.hasActiveCall('panic-voice-session')).toBe(true)

    // silent === true immediately closes all active calls and transport sockets
    emitPanicSilent?.(true)
    await vi.waitFor(() => {
      expect(rootCtx.avenloVoicePresence.hasActiveCall()).toBe(false)
      expect(rootCtx.avenloVoicePresence.activeCallCount()).toBe(0)
      expect(sockets[0]?.closed).toBe(true)
    })
  })

  it('routes transportMode=omni to full-duplex AliyunVoiceProvider (transcriptionOnly=false) and refreshes session.update', async () => {
    await writeProviderConfig({
      transportMode: 'omni',
      workspaceId: 'ws-duplex',
      region: 'beijing',
      voiceId: 'Serena',
    })

    const { agent } = createTestAgent('omni-duplex-session')
    const rootCtx = new Context()
    cleanups.push(() => rootCtx.fiber.dispose())
    provideOwnerAdmission(rootCtx)

    let currentMemory = '- [user_fact] 偏好极简暗色主题'
    const memoryKey: string = 'avenloMemoryContext'
    rootCtx.provide(memoryKey, {
      renderForSession: () => currentMemory,
    })

    const routes = new Map<string, (req: never, res: never) => void | Promise<void>>()
    const webServerKey: string = 'webServer'
    rootCtx.provide(webServerKey, {
      register: (route: { path: string; handler: (req: never, res: never) => void | Promise<void> }) => {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    })
    const agentsKey: string = 'agents'
    rootCtx.provide(agentsKey, { roots: () => [agent] })
    const commandsKey: string = 'commands'
    rootCtx.provide(commandsKey, { register: () => () => {} })
    const sessionsKey: string = 'sessions'
    rootCtx.provide(sessionsKey, {})
    const credKey: string = 'credentials'
    rootCtx.provide(credKey, {
      resolve: async () => undefined,
      readRecord: async (key: string) => key === String(ALIYUN_CREDENTIAL_KEY)
        ? { kind: 'api-key', key: 'sk-omni-test' }
        : undefined,
    })

    await rootCtx.plugin(liveVoicePlugin)
    const callsHandler = routes.get(LIVE_CALLS_PATH)
    if (!callsHandler) throw new Error('expected omni calls handler')

    const dial = createHttpExchange({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'omni-duplex-session' }),
    })
    await callsHandler(dial.req as never, dial.res as never)
    expect(dial.res.statusCode).toBe(200)
    expect(JSON.parse(dial.bodyText())).toMatchObject({ voice: 'Serena', transport: 'aliyun-websocket' })
    expect(sockets).toHaveLength(1)
    const omniSocket = sockets[0]
    if (!omniSocket) throw new Error('expected omni socket')
    expect(omniSocket.url).toContain('/api-ws/v1/realtime')

    const updates = () => omniSocket.sent
      .filter((item): item is string => typeof item === 'string')
      .map(raw => JSON.parse(raw) as {
        type?: string
        session?: {
          modalities?: string[]
          voice?: string
          instructions?: string
          tools?: Array<{ function?: { name?: string } }>
        }
      })
      .filter(frame => frame.type === 'session.update')

    expect(updates()).toHaveLength(1)
    expect(updates()[0]?.session).toMatchObject({
      modalities: ['text', 'audio'],
      voice: 'Serena',
    })
    expect(updates()[0]?.session?.instructions).toContain('偏好极简暗色主题')
    expect(updates()[0]?.session?.tools?.[0]?.function?.name).toBe('voice_delegate_task')

    // Update memory and emit avenlo/memory-changed -> active Omni session receives updated instructions.
    currentMemory = '- [user_fact] 新增确认事实：常用端口 9100'
    rootCtx.emit('avenlo/memory-changed', { kind: 'approved' })
    await vi.waitFor(() => {
      expect(updates()).toHaveLength(2)
    })
    expect(updates()[1]?.session?.instructions).toContain('常用端口 9100')
    expect(updates()[1]?.session?.modalities).toEqual(['text', 'audio'])
    expect(updates()[1]?.session?.voice).toBe('Serena')
  })

  it('syncs avenlo/companion-updated and avenlo/companion-life-generated to active Omni instructions and cleans verified ASR on session/disposed', async () => {
    await writeProviderConfig({
      transportMode: 'omni',
      workspaceId: 'ws-companion-sync',
      region: 'beijing',
      voiceId: 'Serena',
    })

    const { agent, followup } = createTestAgent('omni-companion-sync')
    const rootCtx = new Context()
    cleanups.push(() => rootCtx.fiber.dispose())
    provideOwnerAdmission(rootCtx)

    let companionMood = '温柔平静'
    let companionPersona = '爱猫的资深程序员'
    const companionKey: string = 'avenloCompanion'
    rootCtx.provide(companionKey, {
      snapshot: () => ({
        persona: { name: '小橘', description: companionPersona },
        mood: { label: companionMood },
      }),
      silent: () => false,
    })

    const routes = new Map<string, (req: never, res: never) => void | Promise<void>>()
    const webServerKey: string = 'webServer'
    rootCtx.provide(webServerKey, {
      register: (route: { path: string; handler: (req: never, res: never) => void | Promise<void> }) => {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    })
    const agentsKey: string = 'agents'
    rootCtx.provide(agentsKey, { roots: () => [agent] })
    const commandsKey: string = 'commands'
    rootCtx.provide(commandsKey, { register: () => () => {} })
    const sessionsKey: string = 'sessions'
    rootCtx.provide(sessionsKey, {})
    const credKey: string = 'credentials'
    rootCtx.provide(credKey, {
      resolve: async () => undefined,
      readRecord: async (key: string) => key === String(ALIYUN_CREDENTIAL_KEY)
        ? { kind: 'api-key', key: 'sk-omni-companion-test' }
        : undefined,
    })

    await rootCtx.plugin(liveVoicePlugin)
    const callsHandler = routes.get(LIVE_CALLS_PATH)
    if (!callsHandler) throw new Error('expected omni calls handler')

    const dial = createHttpExchange({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'omni-companion-sync' }),
    })
    await callsHandler(dial.req as never, dial.res as never)
    expect(dial.res.statusCode).toBe(200)
    const omniSocket = sockets[0]
    if (!omniSocket) throw new Error('expected omni socket')

    expect(readOmniSessionUpdates(omniSocket)).toHaveLength(1)
    expect(readOmniSessionUpdates(omniSocket)[0]?.session?.instructions).toContain('温柔平静')

    // 1. P2-15: avenlo/companion-updated refreshes active Omni session instructions
    companionMood = '开心雀跃'
    companionPersona = '毒舌但护短的代码搭子'
    rootCtx.emit('avenlo/companion-updated', { kind: 'persona' })
    await vi.waitFor(() => {
      expect(readOmniSessionUpdates(omniSocket)).toHaveLength(2)
    })
    expect(readOmniSessionUpdates(omniSocket)[1]?.session?.instructions).toContain('开心雀跃')
    expect(readOmniSessionUpdates(omniSocket)[1]?.session?.instructions).toContain('毒舌但护短的代码搭子')

    // 2. P2-15: avenlo/companion-life-generated also refreshes active Omni session instructions
    companionMood = '睡前松弛'
    rootCtx.emit('avenlo/companion-life-generated', { sessionId: 'omni-companion-sync', kind: 'diary' })
    await vi.waitFor(() => {
      expect(readOmniSessionUpdates(omniSocket)).toHaveLength(3)
    })
    expect(readOmniSessionUpdates(omniSocket)[2]?.session?.instructions).toContain('睡前松弛')

    // 3. P0-4B: ASR delegation remains readable after call closes, and is cleared on session/disposed
    omniSocket.emit(
      'message',
      Buffer.from(JSON.stringify({
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: 'asr-post-hangup-1',
        transcript: '帮我查一下今天的日志',
      })),
      false,
    )
    await vi.waitFor(() => {
      expect(followup).toHaveBeenCalledTimes(1)
    })
    const delegatedMsg = followup.mock.calls[0]?.[0]
    if (!delegatedMsg) throw new Error('expected delegated message')
    const msgId = String(delegatedMsg.id)
    expect(rootCtx.avenloVoicePresence.verifiedAsrTextForMessage?.('omni-companion-sync', msgId))
      .toBe('帮我查一下今天的日志')

    // Hang up the call -> verified ASR MUST still be retrievable for post-call memory consolidation
    const callToken = (JSON.parse(dial.bodyText()) as { callToken: string }).callToken
    const closeHandler = routes.get(`${LIVE_CALLS_PATH}/${callToken}`)
    if (closeHandler) {
      const closeReq = createHttpExchange({ method: 'DELETE' })
      await closeHandler(closeReq.req as never, closeReq.res as never)
    } else {
      rootCtx.emit('avenlo/panic-silent', true)
      await vi.waitFor(() => { expect(rootCtx.avenloVoicePresence.hasActiveCall()).toBe(false) })
    }
    expect(rootCtx.avenloVoicePresence.verifiedAsrTextForMessage?.('omni-companion-sync', msgId))
      .toBe('帮我查一下今天的日志')

    // session/disposed releases the retained ASR entry
    rootCtx.emit('session/disposed', agent.session)
    expect(rootCtx.avenloVoicePresence.verifiedAsrTextForMessage?.('omni-companion-sync', msgId)).toBeUndefined()
  })

  it('debounces and refreshes active Omni instructions on vitals, teaching-style, and learning companion-updated reasons', async () => {
    await writeProviderConfig({
      transportMode: 'omni',
      workspaceId: 'ws-companion-reasons',
      region: 'beijing',
      voiceId: 'Serena',
    })

    const { agent } = createTestAgent('omni-companion-reasons')
    const rootCtx = new Context()
    cleanups.push(() => rootCtx.fiber.dispose())
    provideOwnerAdmission(rootCtx)

    let vitalsLabel = '状态良好'
    let teachingStyle = 'balanced'
    const learningState: {
      signal?: { kind: 'explored' | 'aha' | 'confused'; topic: string; detail?: string }
    } = {}
    const companionKey: string = 'avenloCompanion'
    rootCtx.provide(companionKey, {
      snapshotFor: () => ({
        persona: { name: '小橘', style: { playfulness: 60 } },
        vitals: { label: vitalsLabel },
      }),
      teachingStyle: () => teachingStyle,
      learningSignalFor: (sessionId: string) => (sessionId === 'omni-companion-reasons' ? learningState.signal : undefined),
      silent: () => false,
    })

    const routes = new Map<string, (req: never, res: never) => void | Promise<void>>()
    const webServerKey: string = 'webServer'
    rootCtx.provide(webServerKey, {
      register: (route: { path: string; handler: (req: never, res: never) => void | Promise<void> }) => {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    })
    const agentsKey: string = 'agents'
    rootCtx.provide(agentsKey, { roots: () => [agent] })
    const commandsKey: string = 'commands'
    rootCtx.provide(commandsKey, { register: () => () => {} })
    const sessionsKey: string = 'sessions'
    rootCtx.provide(sessionsKey, {})
    const credKey: string = 'credentials'
    rootCtx.provide(credKey, {
      resolve: async () => undefined,
      readRecord: async (key: string) => key === String(ALIYUN_CREDENTIAL_KEY)
        ? { kind: 'api-key', key: 'sk-omni-reasons-test' }
        : undefined,
    })

    await rootCtx.plugin(liveVoicePlugin)
    const callsHandler = routes.get(LIVE_CALLS_PATH)
    if (!callsHandler) throw new Error('expected omni calls handler')

    const dial = createHttpExchange({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'omni-companion-reasons' }),
    })
    await callsHandler(dial.req as never, dial.res as never)
    expect(dial.res.statusCode).toBe(200)
    const omniSocket = sockets[0]
    if (!omniSocket) throw new Error('expected omni socket')

    expect(readOmniSessionUpdates(omniSocket)).toHaveLength(1)
    expect(readOmniSessionUpdates(omniSocket)[0]?.session?.instructions).toContain('状态良好')

    // Burst vitals + teaching-style + learning events -> debounced into a single session.update with all latest fields
    vitalsLabel = '有点犯困'
    rootCtx.emit('avenlo/companion-updated', { kind: 'vitals' })
    teachingStyle = 'concise-direct'
    rootCtx.emit('avenlo/companion-updated', { kind: 'teaching-style' })
    learningState.signal = { kind: 'confused', topic: '红黑树旋转', detail: '左旋后父指针没看懂' }
    rootCtx.emit('avenlo/companion-updated', { kind: 'learning' })

    await vi.waitFor(() => {
      expect(readOmniSessionUpdates(omniSocket)).toHaveLength(2)
    })
    const refreshed = readOmniSessionUpdates(omniSocket)[1]?.session?.instructions ?? ''
    expect(refreshed).toContain('有点犯困')
    expect(refreshed).toContain('Teaching style: concise-direct')
    expect(refreshed).toContain('Learning (confused): 红黑树旋转 — 左旋后父指针没看懂')
  })
})
