import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket as WsSocket } from 'ws'
import { Context } from '@deepseek-ai/cordis'
import { AliyunVoiceProvider } from '../src/aliyun/client.ts'
import { renderMemoryContext } from '../src/companion-context.ts'
import { LiveCallRegistry } from '../src/controller.ts'
import { LIVE_SETTINGS_PATH, LIVE_VOICES_PATH } from '../src/ids.ts'
import type { LiveClientMessage } from '../src/protocol.ts'
import { renderLiveInstructions } from '../src/prompts.ts'
import { registerLiveVoiceRoutes } from '../src/routes.ts'
import {
  ALIYUN_CREDENTIAL_KEY,
  mutateStoredProviderConfig,
  readStoredProviderConfig,
  writeProviderConfig,
} from '../src/settings.ts'
import {
  createFakeAliyunProvider,
  createHttpExchange,
  createTestAgent,
  mountRouteRegistry,
} from './test-doubles.ts'

let home: string
let previousHome: string | undefined
const cleanups: (() => Promise<void>)[] = []

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'avenlo-voice-lock-events-'))
  previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  await rm(home, { recursive: true, force: true })
})

async function createMockRealtimeServer() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>((resolve, reject) => {
    wss.once('listening', resolve)
    wss.once('error', reject)
  })
  const frames: Record<string, unknown>[] = []
  let activeSocket: WsSocket | undefined
  wss.on('connection', (socket) => {
    activeSocket = socket
    socket.send(JSON.stringify({ type: 'session.created', session: { id: 'srv-live-1' } }))
    socket.on('message', (raw, isBinary) => {
      if (isBinary) return
      const bytes = Buffer.isBuffer(raw) ? raw : Buffer.concat(Array.isArray(raw) ? raw : [Buffer.from(raw)])
      let frame: Record<string, unknown>
      try {
        frame = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>
      } catch {
        return
      }
      frames.push(frame)
      if (frame.type === 'session.update') {
        socket.send(JSON.stringify({ type: 'session.updated', session: { id: 'srv-live-1' } }))
      }
    })
  })
  const address = wss.address()
  if (address === null || typeof address === 'string') throw new Error('expected numeric ws port')
  cleanups.push(async () => {
    activeSocket?.terminate()
    await new Promise<void>((resolve) => { wss.close(() => { resolve() }) })
  })
  return {
    wsUrl: `ws://127.0.0.1:${String(address.port)}`,
    frames,
  }
}

describe('voice atomic settings lock and memory instruction refresh', () => {
  it('serializes concurrent mutateStoredProviderConfig updates and preserves concurrent PUT /settings + POST /voices fields', async () => {
    await Promise.all([
      mutateStoredProviderConfig(async (draft) => {
        await new Promise<void>(resolve => setTimeout(resolve, 25))
        draft.region = 'singapore'
      }),
      mutateStoredProviderConfig(current => ({
        ...current,
        transportMode: 'asr-tts',
      })),
      mutateStoredProviderConfig((draft) => {
        draft.workspaceId = 'ws-concurrent-1'
      }),
    ])

    expect(await readStoredProviderConfig()).toMatchObject({
      region: 'singapore',
      transportMode: 'asr-tts',
      workspaceId: 'ws-concurrent-1',
    })

    await writeProviderConfig({
      region: 'beijing',
      baseUrl: 'https://dashscope.aliyuncs.com',
    })
    let releaseEnrollment!: () => void
    const enrollmentStarted = new Promise<void>((resolveStarted) => {
      vi.stubGlobal('fetch', vi.fn(async () => {
        resolveStarted()
        await new Promise<void>((resolve) => { releaseEnrollment = resolve })
        return new Response(JSON.stringify({
          output: { voice: 'qwen-omni-vc-atomic-1', target_model: 'qwen3.8-omni-flash-realtime' },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }))
    })

    const mounted = await mountRouteRegistry(undefined, registerLiveVoiceRoutes)
    cleanups.push(() => mounted.fiber.dispose())
    const credKey: string = 'credentials'
    mounted.ctx.provide(credKey, {
      resolve: async () => undefined,
      readRecord: async (key: string) => key === String(ALIYUN_CREDENTIAL_KEY)
        ? { kind: 'api-key', key: 'sk-route-atomic' }
        : undefined,
      modifyRecord: async (_key: string, fn: (c: unknown) => Promise<unknown>) => fn(undefined),
    })

    const voicesHandler = mounted.routes.get(LIVE_VOICES_PATH)
    const settingsHandler = mounted.routes.get(LIVE_SETTINGS_PATH)
    expect(voicesHandler).toBeDefined()
    expect(settingsHandler).toBeDefined()

    const voicesExchange = createHttpExchange({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        consent: true,
        name: '并发克隆音色',
        mime: 'audio/wav',
        data: Buffer.from('wav-sample').toString('base64'),
      }),
    })
    const voicesTask = Promise.resolve(voicesHandler!(voicesExchange.req, voicesExchange.res))
    await enrollmentStarted

    const settingsExchange = createHttpExchange({
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        transportMode: 'asr-tts',
        workspaceId: 'ws-route-merged',
      }),
    })
    await settingsHandler!(settingsExchange.req, settingsExchange.res)
    expect(settingsExchange.res.statusCode).toBe(200)

    releaseEnrollment()
    await voicesTask
    expect(voicesExchange.res.statusCode).toBe(200)

    const finalStored = await readStoredProviderConfig()
    expect(finalStored.transportMode).toBe('asr-tts')
    expect(finalStored.workspaceId).toBe('ws-route-merged')
    expect(finalStored.voiceId).toBe('qwen-omni-vc-atomic-1')
    expect(finalStored.customVoices).toContainEqual({
      id: 'qwen-omni-vc-atomic-1',
      name: '并发克隆音色',
      targetModel: 'qwen3.8-omni-flash-realtime',
    })
  })

  it('refreshes Omni instructions via session.update on memory change only when ready and !sessionOwned', async () => {
    let memorySummary = '初始记忆：喜欢绿茶'
    const hostCtx = new Context()
    cleanups.push(() => hostCtx.fiber.dispose())
    const memoryKey: string = 'avenloMemoryContext'
    hostCtx.provide(memoryKey, {
      renderForSession: () => memorySummary,
    })

    const omniAgent = createTestAgent('omni-mem-session')
    const ownedAgent = createTestAgent('owned-mem-session')
    const omniSent: LiveClientMessage[] = []
    const ownedSent: LiveClientMessage[] = []

    const omniFake = createFakeAliyunProvider({
      sessionOwned: false,
      onSend: (msg) => { omniSent.push(msg as LiveClientMessage) },
    })
    const ownedFake = createFakeAliyunProvider({
      sessionOwned: true,
      onConnect: (events) => {
        events.onEvent({ type: 'session.started', session: { id: 'owned-1' } })
      },
      onSend: (msg) => { ownedSent.push(msg as LiveClientMessage) },
    })

    const buildInstructions = (sessionId: string) => renderLiveInstructions('', {
      memory: renderMemoryContext(hostCtx, sessionId),
    })

    const omniRegistry = new LiveCallRegistry(() => omniAgent.agent, {
      ctx: hostCtx,
      aliyun: omniFake.provider,
      instructions: buildInstructions,
    })
    const ownedRegistry = new LiveCallRegistry(() => ownedAgent.agent, {
      ctx: hostCtx,
      aliyun: ownedFake.provider,
      instructions: buildInstructions,
    })

    const omniCall = await omniRegistry.start({ sessionId: 'omni-mem-session' })
    const ownedCall = await ownedRegistry.start({ sessionId: 'owned-mem-session' })
    cleanups.push(async () => {
      await omniCall.close()
      await ownedCall.close()
    })

    // Before Omni session is ready, refreshMemoryInstructions must NOT send premature session.update.
    memorySummary = '更新记忆一：未就绪不发送'
    await omniRegistry.refreshMemoryInstructions()
    await ownedRegistry.refreshMemoryInstructions()
    expect(omniSent).toEqual([])
    expect(ownedSent).toEqual([])

    // Once Omni session is ready, refreshMemoryInstructions sends session.update while sessionOwned skips.
    omniFake.getEvents()?.onEvent({ type: 'session.started', session: { id: 'omni-ready-1' } })
    memorySummary = '更新记忆二：改喝乌龙茶'
    await omniRegistry.refreshMemoryInstructions()
    await ownedRegistry.refreshMemoryInstructions()

    await vi.waitFor(() => {
      expect(omniSent).toHaveLength(1)
    })
    const firstSent = omniSent[0] as { type?: string; session?: { instructions?: string } } | undefined
    expect(firstSent?.type).toBe('session.update')
    expect(firstSent?.session?.instructions).toContain('更新记忆二：改喝乌龙茶')
    expect(ownedSent).toEqual([])

    // Verify AliyunVoiceProvider translates LiveClientMessage session.update into wire session.update frame.
    const wsServer = await createMockRealtimeServer()
    const realOmni = new AliyunVoiceProvider(async () => ({
      baseUrl: wsServer.wsUrl,
      apiKey: 'sk-omni-wire',
      model: 'qwen3.8-omni-flash-realtime',
      voiceId: 'Chelsie',
    }), { allowLoopback: true })
    const wireRegistry = new LiveCallRegistry(() => omniAgent.agent, {
      ctx: hostCtx,
      aliyun: realOmni,
      instructions: buildInstructions,
    })
    const wireCall = await wireRegistry.start({ sessionId: 'omni-mem-session' })
    cleanups.push(() => wireCall.close())

    expect(wsServer.frames.filter(frame => frame.type === 'session.update')).toHaveLength(1)
    memorySummary = '更新记忆三：百炼实时线帧已刷新'
    await wireRegistry.refreshMemoryInstructions()
    await vi.waitFor(() => {
      const updates = wsServer.frames.filter(frame => frame.type === 'session.update')
      expect(updates).toHaveLength(2)
      expect(JSON.stringify(updates[1])).toContain('更新记忆三：百炼实时线帧已刷新')
    })
  })
})
