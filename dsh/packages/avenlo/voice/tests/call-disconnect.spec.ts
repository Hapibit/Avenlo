import { createServer, request } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LiveCallRegistry, type LiveCallHandle } from '../src/controller.ts'
import { registerLiveVoiceRoutes } from '../src/routes.ts'
import { createFakeAliyunProvider, createTestAgent, createTestRegistry, mountRouteRegistry } from './test-doubles.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0)) await close() })
async function fixture() {
  const started = deferred<undefined>()
  const complete = deferred<LiveCallHandle>()
  const handled = deferred<undefined>()
  const disconnected = deferred<undefined>()
  const close = vi.fn(async () => {})
  const realRegistry = createTestRegistry()
  const fakeRegistry = Object.assign(realRegistry, {
    start: vi.fn(() => { started.resolve(undefined); return complete.promise }),
    get: vi.fn(() => undefined),
    isStopConfirmed: vi.fn(() => false),
  })
  const { ctx, routes } = await mountRouteRegistry(fakeRegistry, registerLiveVoiceRoutes)
  const server = createServer((req, res) => {
    res.on('close', () => { disconnected.resolve(undefined) })
    void Promise.resolve()
      .then(() => routes.get(req.url ?? '')!(req, res))
      .catch((error: unknown) => { res.destroy(error instanceof Error ? error : new Error('fixture route failed')) })
      .finally(() => { handled.resolve(undefined) })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => { resolve() }))
    await ctx.fiber.dispose()
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('No local test port')
  const call: LiveCallHandle = {
    callToken: 'fixture-token',
    callId: 'fixture-call',
    voice: 'Tina',
    sessionId: 'fixture-session',
    transport: 'aliyun-websocket',
    subscribe: () => () => {},
    cancelSpeech: async () => {},
    close,
  }
  return { port: address.port, started, complete, handled, disconnected, close, fakeRegistry, call }
}

describe('unclaimed HTTP call responses cannot leave orphaned calls', () => {
  it('voice-confirm marks a known completed close in the strict response', async () => {
    const f = await fixture()
    f.fakeRegistry.isStopConfirmed.mockReturnValue(true)
    const response = await fetch(`http://127.0.0.1:${f.port}/plugins/avenlo-voice/stop`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ callToken: 'fixture-token', requireConfirmation: true }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ stopped: true, confirmation: 'provider-close-v1' })
  })
  it('voice-confirm does not claim an unknown stop was confirmed while preserving legacy response', async () => {
    const f = await fixture()
    const stop = (requireConfirmation: boolean) => fetch(`http://127.0.0.1:${f.port}/plugins/avenlo-voice/stop`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ callToken: 'unknown-call', ...(requireConfirmation ? { requireConfirmation: true } : {}) }),
    })
    const strict = await stop(true)
    expect(strict.status).toBe(409)
    const legacy = await stop(false)
    expect(legacy.status).toBe(200)
    expect(await legacy.json()).toEqual({ stopped: true })
  })
  it('closes the exact late call when the browser disconnects during call start', async () => {
    const f = await fixture()
    const req = request({ host: '127.0.0.1', port: f.port, path: '/plugins/avenlo-voice/calls', method: 'POST' })
    req.on('error', () => {})
    req.end(JSON.stringify({ sessionId: 'fixture-session' }))
    await f.started.promise
    req.destroy()
    await f.disconnected.promise
    f.complete.resolve(f.call)
    await f.handled.promise
    expect(f.close).toHaveBeenCalledOnce()
  })

  it('does not close a successfully delivered call on normal HTTP completion', async () => {
    const f = await fixture()
    const response = fetch(`http://127.0.0.1:${f.port}/plugins/avenlo-voice/calls`, {
      method: 'POST', body: JSON.stringify({ sessionId: 'fixture-session' }),
    })
    await f.started.promise
    f.complete.resolve(f.call)
    expect(await (await response).json()).toMatchObject({ callToken: 'fixture-token' })
    await f.disconnected.promise
    expect(f.close).not.toHaveBeenCalled()
  })

  it('closes active session call via LIVE_STOP_PATH sessionId reconciliation and keeps confirmedStops consistent', async () => {
    const target = createTestAgent('session-close-target')
    const providerClose = vi.fn(async () => {})
    const { provider } = createFakeAliyunProvider({ onClose: providerClose })
    const registry = new LiveCallRegistry(
      sid => (sid === 'session-close-target' ? target.agent : undefined),
      { aliyun: provider },
    )
    const { ctx, routes } = await mountRouteRegistry(registry, registerLiveVoiceRoutes)
    const server = createServer((req, res) => {
      void routes.get(req.url ?? '')?.(req, res)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanup.push(async () => {
      await registry.closeAll()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => { resolve() }))
      await ctx.fiber.dispose()
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No local test port')

    const call = await registry.start({ sessionId: 'session-close-target' })
    expect(registry.hasActiveCall('session-close-target')).toBe(true)
    expect(registry.isStopConfirmed(call.callToken)).toBe(false)

    const missingId = await fetch(`http://127.0.0.1:${address.port}/plugins/avenlo-voice/stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requireConfirmation: true }),
    })
    expect(missingId.status).toBe(400)

    const reconcile = await fetch(`http://127.0.0.1:${address.port}/plugins/avenlo-voice/stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'session-close-target', requireConfirmation: true }),
    })
    expect(reconcile.status).toBe(200)
    expect(await reconcile.json()).toEqual({ stopped: true, confirmation: 'provider-close-v1' })
    expect(providerClose).toHaveBeenCalledOnce()
    expect(registry.hasActiveCall('session-close-target')).toBe(false)
    expect(registry.isStopConfirmed(call.callToken)).toBe(true)
  })
})
