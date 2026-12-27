import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { registerAsrStreamRoute } from '../src/asr-stream-route.ts'
import { LiveCallRegistry } from '../src/controller.ts'
import { LIVE_ASR_STREAM_PATH, LIVE_AUDIO_PATH, LIVE_CALLS_PATH, LIVE_SETTINGS_PATH, LIVE_STATUS_PATH } from '../src/ids.ts'
import { registerLiveVoiceRoutes } from '../src/routes.ts'
import { clearProviderConfigCache } from '../src/settings.ts'
import { createFakeAliyunProvider, createTestAgent } from './test-doubles.ts'

describe('voice routes with real WebServer and HostConnectionService peer admission', () => {
  const roots: Context[] = []
  let home: string
  let previousHome: string | undefined
  let previousDashscopeKey: string | undefined
  let previousAiDashscopeKey: string | undefined
  let previousQwenKey: string | undefined

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'avenlo-voice-web-admission-'))
    previousHome = process.env.DSH_HOME
    previousDashscopeKey = process.env.DASHSCOPE_API_KEY
    previousAiDashscopeKey = process.env.AI_DASHSCOPE_API_KEY
    previousQwenKey = process.env.QWEN_API_KEY
    process.env.DSH_HOME = home
    delete process.env.DASHSCOPE_API_KEY
    delete process.env.AI_DASHSCOPE_API_KEY
    delete process.env.QWEN_API_KEY
    clearProviderConfigCache()
  })

  afterEach(async () => {
    for (const root of roots.splice(0)) await root.fiber.dispose()
    clearProviderConfigCache()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousDashscopeKey === undefined) delete process.env.DASHSCOPE_API_KEY
    else process.env.DASHSCOPE_API_KEY = previousDashscopeKey
    if (previousAiDashscopeKey === undefined) delete process.env.AI_DASHSCOPE_API_KEY
    else process.env.AI_DASHSCOPE_API_KEY = previousAiDashscopeKey
    if (previousQwenKey === undefined) delete process.env.QWEN_API_KEY
    else process.env.QWEN_API_KEY = previousQwenKey
    await rm(home, { recursive: true, force: true })
  })

  async function mountRealVoiceHost(options: {
    readonly registry?: LiveCallRegistry
  } = {}) {
    const ctx = new Context()
    roots.push(ctx)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    const connection = ctx.plugin(Connection)
    await connection.await()
    const registry = options.registry ?? (() => {
      const { agent } = createTestAgent('real-web-session')
      const { provider } = createFakeAliyunProvider()
      return new LiveCallRegistry(() => agent, { ctx, aliyun: provider })
    })()
    await ctx.plugin({
      name: 'avenlo-voice-test-mount',
      apply(pluginCtx) {
        registerLiveVoiceRoutes(pluginCtx, registry)
        registerAsrStreamRoute(pluginCtx)
      },
    }).await()
    return { ctx, origin: ctx.webServer.getOrigin(), registry }
  }

  it('serves GET /plugins/avenlo-voice/settings and /status with HTTP 200 in keyless mode without throwing connection:authentication inject errors', async () => {
    const { ctx, origin } = await mountRealVoiceHost()
    const ownerPeer = ctx.connection.createPeer({ principal: { kind: 'owner' } })
    const authenticate = vi.fn(() => ownerPeer)
    ctx.connection.authentication.register({ authenticate })

    const settingsRes = await fetch(`${origin}${LIVE_SETTINGS_PATH}`)
    expect(settingsRes.status).toBe(200)
    const settingsJson = await settingsRes.json() as Record<string, unknown>
    expect(settingsJson).toMatchObject({
      provider: 'aliyun',
      hasKey: false,
      ready: false,
      errorCode: 'API_KEY_REQUIRED',
    })

    const statusRes = await fetch(`${origin}${LIVE_STATUS_PATH}?dial=1`)
    expect(statusRes.status).toBe(200)
    const statusJson = await statusRes.json() as Record<string, unknown>
    expect(statusJson).toMatchObject({
      ready: false,
    })
    expect(authenticate).toHaveBeenCalledTimes(2)
  })

  function createNonOwnerPeer(ctx: Context, kind: string): ReturnType<Context['connection']['createPeer']> {
    const peer = ctx.connection.createPeer({ principal: { kind: 'owner' } })
    Object.defineProperty(peer, 'principal', { value: Object.freeze({ kind }), enumerable: true })
    return peer
  }

  it('rejects unauthenticated requests with 401 and non-owner peers with 403', async () => {
    const { ctx, origin } = await mountRealVoiceHost()

    const unauth = await fetch(`${origin}${LIVE_SETTINGS_PATH}`)
    expect(unauth.status).toBe(401)

    const guestPeer = createNonOwnerPeer(ctx, 'guest')
    ctx.connection.authentication.register({ authenticate: () => guestPeer })
    const forbidden = await fetch(`${origin}${LIVE_SETTINGS_PATH}`)
    expect(forbidden.status).toBe(403)
  })

  it('rejects a disposed/aborted owner peer with 401', async () => {
    const { ctx, origin } = await mountRealVoiceHost()
    const revokedPeer = ctx.connection.createPeer({ principal: { kind: 'owner' } })
    await revokedPeer.dispose()
    ctx.connection.authentication.register({ authenticate: () => revokedPeer })
    const res = await fetch(`${origin}${LIVE_SETTINGS_PATH}`)
    expect(res.status).toBe(401)
  })

  it('resumes a cold root session via POST /plugins/avenlo-voice/calls using the WebServer-admitted owner peer', async () => {
    const { agent } = createTestAgent('cold-real-web-session')
    const { provider } = createFakeAliyunProvider()
    const hostCtx = new Context()
    roots.push(hostCtx)
    const agentsKey: string = 'agents'
    const controllerKey: string = 'sessionController'
    const resume = vi.fn(async () => ({ agent }))
    hostCtx.provide(agentsKey, { list: () => [agent] })
    hostCtx.provide(controllerKey, { resolveAgent: resume })
    const registry = new LiveCallRegistry(() => undefined, { ctx: hostCtx, aliyun: provider })

    const { ctx, origin } = await mountRealVoiceHost({ registry })
    const ownerPeer = ctx.connection.createPeer({ principal: { kind: 'owner' } })
    ctx.connection.authentication.register({ authenticate: () => ownerPeer })

    try {
      const response = await fetch(`${origin}${LIVE_CALLS_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: agent.session.id }),
      })
      expect(response.status).toBe(200)
      expect(resume).toHaveBeenCalledWith(agent.session.id)
    } finally {
      await registry.closeAll()
    }
  })

  it('refuses to resume a cold root session via POST /plugins/avenlo-voice/calls when ownerPeer is disposed before canResume runs', async () => {
    const { agent } = createTestAgent('cold-revoked-peer-session')
    const { provider } = createFakeAliyunProvider()
    const hostCtx = new Context()
    roots.push(hostCtx)
    const agentsKey: string = 'agents'
    const controllerKey: string = 'sessionController'
    const resume = vi.fn(async () => ({ agent }))
    hostCtx.provide(agentsKey, { list: () => [agent] })
    hostCtx.provide(controllerKey, { resolveAgent: resume })
    const registry = new LiveCallRegistry(() => undefined, { ctx: hostCtx, aliyun: provider })

    const { ctx, origin } = await mountRealVoiceHost({ registry })
    const ownerPeer = ctx.connection.createPeer({ principal: { kind: 'owner' } })
    ctx.connection.authentication.register({ authenticate: () => ownerPeer })

    const originalStart = registry.start.bind(registry)
    let canResumeBeforeRevoke: boolean | undefined
    let canResumeAfterRevoke: boolean | undefined
    vi.spyOn(registry, 'start').mockImplementation(async (input) => {
      canResumeBeforeRevoke = input.canResume?.()
      await ownerPeer.dispose()
      canResumeAfterRevoke = input.canResume?.()
      return originalStart(input)
    })

    try {
      const response = await fetch(`${origin}${LIVE_CALLS_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: agent.session.id }),
      })
      expect(canResumeBeforeRevoke).toBe(true)
      expect(canResumeAfterRevoke).toBe(false)
      expect(response.status).toBe(409)
      expect(resume).not.toHaveBeenCalled()
    } finally {
      await registry.closeAll()
    }
  })

  it('uses WebServer-admitted peer on /audio and /asr-stream WebSocket upgrades without re-calling connection.admit', async () => {
    const { ctx, origin } = await mountRealVoiceHost()
    const ownerPeer = ctx.connection.createPeer({ principal: { kind: 'owner' } })
    ctx.connection.authentication.register({ authenticate: () => ownerPeer })
    const wsOrigin = origin.replace(/^http:/u, 'ws:')

    // Missing callToken on /audio should cleanly return 400 JSON (not crash on Cordis inject).
    const audioStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`${wsOrigin}${LIVE_AUDIO_PATH}`)
      ws.once('unexpected-response', (_req, res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      ws.once('open', () => {
        ws.close()
        resolve(101)
      })
      ws.once('error', reject)
    })
    expect(audioStatus).toBe(400)

    // /asr-stream should upgrade cleanly for an authenticated owner peer.
    const asrOpened = await new Promise<boolean>((resolve, reject) => {
      const ws = new WebSocket(`${wsOrigin}${LIVE_ASR_STREAM_PATH}`)
      ws.once('open', () => {
        ws.close()
        resolve(true)
      })
      ws.once('unexpected-response', (_req, res) => {
        res.resume()
        resolve(false)
      })
      ws.once('error', reject)
    })
    expect(asrOpened).toBe(true)
  })
})
