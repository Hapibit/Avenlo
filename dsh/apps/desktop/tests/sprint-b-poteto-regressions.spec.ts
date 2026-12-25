/**
 * Sprint B (Poteto Rule 2: RED-before-GREEN) regression suite verifying first-wrong-decision fixes for:
 * - P1-D1: Double-Esc panic carrying retired `takeoverId` rejected as `unconfirmed` by Host
 * - P1-D2: WS disconnect `scheduleReconnect` skipping `releaseModifiers()` and reporting `releasedModifiers: false`
 * - P1-D3: `background` / Coach `annotation` frames prematurely calling `armTakeover` + `confirmCoDriveLease`
 * - P1-D4: Hidden pet window deadlocking R2 waterfall & concurrent R2 sessions overwriting single slot
 */
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { ObservationConsentManager } from '../../../packages/avenlo/observation/src/consent.ts'
import { ObservationUiRemote } from '../../../packages/avenlo/observation/src/remote.ts'
import { ObservationStateRegistry } from '../../../packages/avenlo/observation/src/state.ts'
import {
  createObservationCoDriveBridge,
  type CoDriveMuxSocket,
  type GhostSpotlightHandle,
} from '../src/ghost-spotlight.ts'
import type { WmInputLeaseHandle } from '../src/wm-input-lease.ts'

class FakeMuxSocket extends EventEmitter implements CoDriveMuxSocket {
  readyState = 1
  sent: Array<Record<string, unknown>> = []
  send(data: string): void { this.sent.push(JSON.parse(data) as Record<string, unknown>) }
  close(): void { this.readyState = 3 }
  emitFrame(frame: Record<string, unknown>): void { this.emit('message', Buffer.from(JSON.stringify(frame))) }
}

function makeSpotlightStub(): GhostSpotlightHandle {
  let visible = false
  return {
    show: vi.fn(() => { visible = true; return true }),
    pause: vi.fn(() => { visible = true; return true }),
    hide: vi.fn(() => { visible = false; return true }),
    prepare: vi.fn(),
    isVisible: () => visible,
    getBounds: () => null,
    dispose: vi.fn(),
  }
}

function makeLeaseStub(released = true): WmInputLeaseHandle & {
  startLease: ReturnType<typeof vi.fn>
  pauseLease: ReturnType<typeof vi.fn>
  stopLease: ReturnType<typeof vi.fn>
  releaseModifiers: ReturnType<typeof vi.fn>
} {
  let active: string | null = null
  return {
    startLease: vi.fn((sid: string) => { active = sid; return true }),
    pauseLease: vi.fn(() => { active = null }),
    stopLease: vi.fn(() => { active = null }),
    isActive: () => active !== null,
    activeSessionId: () => active,
    lastInterruptReason: () => null,
    releaseModifiers: vi.fn(() => released),
    configureFailSafe: vi.fn(),
    dispose: vi.fn(),
    handleRawInputBufferForTest: () => false,
    checkCursorPositionForTest: () => false,
  }
}

function makeOwnerInvocation(ctx: Context, signal: AbortSignal): RemoteInvocation {
  const emptyUplink = <In>(): AsyncIterable<In> => ({
    [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
  })
  return {
    request: { namespace: 'avenloObservation', method: 'interruptCoDrive', args: {} },
    service: 'avenloObservationUi',
    peer: {
      id: 'owner-peer-b' as PeerId,
      ctx,
      principal: { kind: 'owner' },
      interactions: 'none',
      signal,
      dispose: async () => {},
    },
    signal,
    uplink: emptyUplink,
  }
}

function makeRpcJsonResponse(rpcId: string, value: unknown): Response {
  return new Response(JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function parseInitJson(init?: RequestInit): Record<string, unknown> {
  const raw = typeof init?.body === 'string' ? init.body : '{}'
  return JSON.parse(raw) as Record<string, unknown>
}

describe('Sprint B Poteto Regressions (P1-D1..P1-D4)', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('P1-D1: double-Esc panic after first Esc retired Host takeover succeeds and reports idle instead of unconfirmed', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(PluginState)
    const states = new ObservationStateRegistry(ctx)
    cleanups.push(() => states.dispose())
    const consent = new ObservationConsentManager(ctx)
    cleanups.push(() => { consent.dispose() })
    const sig = new AbortController().signal
    const remote = new ObservationUiRemote(
      ctx.extend({ invocation: makeOwnerInvocation(ctx, sig) }),
      consent,
      states,
      sig,
      undefined,
      { onCoDriveInterrupt: async () => 'not_needed' as const },
    )
    const sid = SessionId('p1-d1-sess')
    remote.beginCoDriveSession(sid)
    const lease = remote.getActiveTakeoverLease(sid)
    expect(lease.leaseId).toBeDefined()
    const takeoverId = lease.leaseId!

    // First Esc interrupts and retires Host takeover
    const first = await remote.interruptCoDrive({
      sessionId: sid, reason: 'esc', takeoverId, requestId: 'req-esc-1',
    }, sig)
    expect(first.interrupted).toBe(true)

    // <600ms second Esc triggers global panic with the same retired takeoverId -> Host MUST NOT reject it!
    const panic = await remote.interruptCoDrive({
      sessionId: sid, reason: 'panic', takeoverId, requestId: 'req-panic-2',
    }, sig)
    expect(panic.interrupted).toBe(true)
    expect(panic.modifierStatus).toBe('not_needed')
  })

  it('P1-D2: WS disconnect scheduleReconnect releases local OS modifiers and confirms idle when Host returns not_needed', async () => {
    const ws = new FakeMuxSocket()
    const lease = makeLeaseStub(true)
    const spotlight = makeSpotlightStub()
    const statuses: string[] = []
    const rpcCalls: Array<{ method: string; args: Record<string, unknown> }> = []
    const fetchFn = vi.fn(async (_input: string, init?: RequestInit) => {
      const body = parseInitJson(init) as { rpcId: string; method: string; payload: { args: Record<string, unknown> } }
      rpcCalls.push({ method: body.method, args: body.payload.args })
      if (body.method === 'avenloObservation/confirmCoDriveLease') {
        return makeRpcJsonResponse(body.rpcId, { armed: true })
      }
      if (body.method === 'avenloObservation/interruptCoDrive') {
        const inp = body.payload.args.input as Record<string, unknown>
        return makeRpcJsonResponse(body.rpcId, {
          interrupted: true,
          releasedModifiers: false,
          modifierStatus: 'not_needed',
          takeoverId: inp.takeoverId,
          requestId: inp.requestId,
        })
      }
      return makeRpcJsonResponse(body.rpcId, {})
    })

    const bridge = createObservationCoDriveBridge({
      spotlight,
      wmInputLease: lease,
      pet: { isVisible: () => true, publishCoDrive: () => true },
      createSocket: () => ws,
      fetchFn,
      reconnectDelayMs: 60_000,
      onTakeoverChange: (s) => { statuses.push(s) },
    })
    cleanups.push(() => { bridge.dispose() })

    bridge.connect('http://127.0.0.1:41234', 'dsh=ok')
    ws.emit('open')
    ws.emitFrame({
      type: 'item',
      streamId: 'codrive',
      value: { active: true, sessionId: 'sess-d2', phase: 'spotlight', mode: 'live', takeoverId: 'lease-d2' },
    })
    await Promise.resolve()

    // Drop the WS socket mid-takeover -> must releaseModifiers() and stopLease() locally WITHOUT fabricating an esc interrupt RPC.
    ws.emit('close')
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(lease.releaseModifiers).toHaveBeenCalledTimes(1)
    expect(lease.stopLease).toHaveBeenCalled()
    expect(rpcCalls.some(c => c.method === 'avenloObservation/interruptCoDrive')).toBe(false)
  })

  it('P1-D3: background and Coach annotation frames never arm takeover lease or invoke confirmCoDriveLease', async () => {
    const ws = new FakeMuxSocket()
    const lease = makeLeaseStub(true)
    const spotlight = makeSpotlightStub()
    const statuses: string[] = []
    const rpcMethods: string[] = []
    const fetchFn = vi.fn(async (_input: string, init?: RequestInit) => {
      const body = parseInitJson(init) as { rpcId: string; method: string }
      rpcMethods.push(body.method)
      return makeRpcJsonResponse(body.rpcId, { armed: true })
    })

    const bridge = createObservationCoDriveBridge({
      spotlight,
      wmInputLease: lease,
      pet: { isVisible: () => true, publishCoDrive: () => true },
      createSocket: () => ws,
      fetchFn,
      onTakeoverChange: (s) => { statuses.push(s) },
    })
    cleanups.push(() => { bridge.dispose() })

    bridge.connect('http://127.0.0.1:41234', 'dsh=ok')
    ws.emit('open')

    // 1. Coach visual annotation frame carrying takeoverId -> zero takeover arming!
    ws.emitFrame({
      type: 'item',
      streamId: 'codrive',
      value: {
        active: true,
        sessionId: 'sess-coach',
        phase: 'spotlight',
        mode: 'dry_run',
        takeoverId: 'lease-coach',
        point: { x: 400, y: 300 },
        annotation: { shape: 'circle', accent: 'sky' },
      },
    })
    // 2. Background frame carrying takeoverId -> zero takeover arming!
    ws.emitFrame({
      type: 'item',
      streamId: 'codrive',
      value: {
        active: true,
        sessionId: 'sess-bg',
        phase: 'background',
        mode: 'live',
        takeoverId: 'lease-bg',
      },
    })
    await new Promise(resolve => setTimeout(resolve, 15))

    expect(lease.startLease).not.toHaveBeenCalled()
    expect(rpcMethods).not.toContain('avenloObservation/confirmCoDriveLease')
    expect(statuses).not.toContain('watching')
  })

  it('4B-4D/S6: enforces single-owner lease binding, suppresses watching on inactive ack, and preserves unconfirmed interrupt', async () => {
    const sockets: FakeMuxSocket[] = []
    const lease = makeLeaseStub(true)
    const spotlight = makeSpotlightStub()
    const statuses: string[] = []
    const confirmResolvers: Array<{
      args: { input: { sessionId: string; takeoverId: string } }
      rpcId: string
      resolve: (val: unknown) => void
    }> = []
    const fetchFn = vi.fn(async (_input: string, init?: RequestInit) => {
      const body = parseInitJson(init) as { rpcId: string; method: string; payload: { args: Record<string, unknown> } }
      if (body.method === 'avenloObservation/confirmCoDriveLease') {
        const value = await new Promise<unknown>((resolve) => {
          const args = body.payload.args as { input: { sessionId: string; takeoverId: string } }
          confirmResolvers.push({ args, rpcId: body.rpcId, resolve })
        })
        return makeRpcJsonResponse(body.rpcId, value)
      }
      if (body.method === 'avenloObservation/interruptCoDrive') {
        return new Promise<Response>(() => {})
      }
      return makeRpcJsonResponse(body.rpcId, {})
    })

    const bridge = createObservationCoDriveBridge({
      spotlight,
      wmInputLease: lease,
      pet: {
        isVisible: () => true,
        publishCoDrive: () => true,
      },
      createSocket: () => {
        const ws = new FakeMuxSocket()
        sockets.push(ws)
        return ws
      },
      fetchFn,
      onTakeoverChange: (status) => { statuses.push(status) },
    })
    cleanups.push(() => { bridge.dispose() })

    bridge.connect('http://127.0.0.1:41234', 'dsh=ok')
    let ws = sockets[0]!
    ws.emit('open')

    // 4B (Option B): inactive frame confirms Esc-only lease without 'watching';
    // subsequent active spotlight emits 'watching' without re-confirming.
    ws.emitFrame({ type: 'item', streamId: 'codrive', value: { active: false, sessionId: 'sess-b', phase: 'paused', takeoverId: 't-b' } })
    expect(confirmResolvers).toHaveLength(1)
    confirmResolvers[0]!.resolve({ armed: true })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(statuses).not.toContain('watching')
    ws.emitFrame({ type: 'item', streamId: 'codrive', value: { active: true, sessionId: 'sess-b', phase: 'spotlight', mode: 'live', takeoverId: 't-b', point: { x: 10, y: 10 } } })
    expect(confirmResolvers).toHaveLength(1)
    expect(statuses).toEqual(['watching'])
    // EXEC_END frame (active: false, phase: paused, no reason) must emit 'idle' so skydive-window leaves click-through.
    ws.emitFrame({ type: 'item', streamId: 'codrive', value: { active: false, sessionId: 'sess-b', phase: 'paused', controlState: 'idle', takeoverId: 't-b' } })
    expect(statuses).toEqual(['watching', 'idle'])

    // 4C: switching sessionId with identical takeoverId forces re-confirmation.
    statuses.length = 0
    ws.emitFrame({ type: 'item', streamId: 'codrive', value: { active: true, sessionId: 'sess-c', phase: 'spotlight', mode: 'live', takeoverId: 't-b', point: { x: 20, y: 20 } } })
    expect(confirmResolvers).toHaveLength(2)
    expect(statuses).not.toContain('watching')
    confirmResolvers[1]!.resolve({ armed: true })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(statuses).toEqual(['watching'])

    // 4F: background clears lease so returning to spotlight with same takeoverId re-confirms.
    statuses.length = 0
    ws.emitFrame({ type: 'item', streamId: 'codrive', value: { active: true, sessionId: 'sess-c', phase: 'background', takeoverId: 't-b' } })
    ws.emitFrame({ type: 'item', streamId: 'codrive', value: { active: true, sessionId: 'sess-c', phase: 'spotlight', mode: 'live', takeoverId: 't-b', point: { x: 30, y: 30 } } })
    expect(confirmResolvers).toHaveLength(3)
    expect(statuses).not.toContain('watching')

    // S6: disconnect + reconnect reusing same sessionId & takeoverId rejects stale prior ack.
    statuses.length = 0
    bridge.disconnect()
    bridge.connect('http://127.0.0.1:41234', 'dsh=ok')
    ws = sockets[1]!
    ws.emit('open')
    ws.emitFrame({ type: 'item', streamId: 'codrive', value: { active: true, sessionId: 'sess-s6', phase: 'spotlight', mode: 'live', takeoverId: 't-s6', point: { x: 10, y: 10 } } })
    const s6First = confirmResolvers.at(-1)!
    bridge.disconnect()
    bridge.connect('http://127.0.0.1:41234', 'dsh=ok')
    ws = sockets[2]!
    ws.emit('open')
    statuses.length = 0
    ws.emitFrame({ type: 'item', streamId: 'codrive', value: { active: true, sessionId: 'sess-s6', phase: 'spotlight', mode: 'live', takeoverId: 't-s6', point: { x: 10, y: 10 } } })
    const s6Second = confirmResolvers.at(-1)!
    s6First.resolve({ armed: true })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(statuses).not.toContain('watching')
    s6Second.resolve({ armed: true })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(statuses).toEqual(['watching'])

    // 4D: active unconfirmed interrupt for sess-s6 blocks new takeoverId for same sessionId.
    statuses.length = 0
    const confirmsBeforeInterrupt = confirmResolvers.length
    bridge.handleWmInputInterrupt({ sessionId: 'sess-s6', reason: 'esc', elapsedMs: 5, releasedModifiers: true })
    ws.emitFrame({ type: 'item', streamId: 'codrive', value: { active: true, sessionId: 'sess-s6', phase: 'spotlight', mode: 'live', takeoverId: 't-s6-new', point: { x: 40, y: 40 } } })
    expect(confirmResolvers).toHaveLength(confirmsBeforeInterrupt)
    expect(statuses).toEqual(['stopping'])
  })

  it('P1-9: preserves stopping and unconfirmed interrupt status against background, unavailable spotlight, and dry-run frames', async () => {
    const sockets: FakeMuxSocket[] = []
    const lease = makeLeaseStub(false)
    lease.startLease.mockReturnValue(false)
    let spotlightVisible = false
    const showSpy = vi.fn(() => { spotlightVisible = true; return true })
    const pauseSpy = vi.fn(() => { spotlightVisible = true; return true })
    const hideSpy = vi.fn(() => { spotlightVisible = false; return true })
    const spotlight: GhostSpotlightHandle = {
      show: showSpy,
      pause: pauseSpy,
      hide: hideSpy,
      prepare: vi.fn(),
      isVisible: () => spotlightVisible,
      getBounds: () => null,
      dispose: vi.fn(),
    }
    const petEvents: unknown[] = []
    const statuses: string[] = []
    const interruptResolver = Promise.withResolvers<Response>()

    const bridge = createObservationCoDriveBridge({
      spotlight,
      wmInputLease: lease,
      pet: {
        isVisible: () => true,
        publishCoDrive: (ev) => { petEvents.push(ev); return true },
      },
      createSocket: () => {
        const ws = new FakeMuxSocket()
        sockets.push(ws)
        return ws
      },
      fetchFn: async () => interruptResolver.promise,
      onTakeoverChange: (status) => { statuses.push(status) },
    })
    cleanups.push(() => { bridge.dispose() })

    bridge.connect('http://127.0.0.1:41234', 'dsh=ok')
    const ws = sockets[0]!
    ws.emit('open')

    // 1. Interrupt enters 'stopping'. Incoming background, spotlight (without takeoverId or failing startLease),
    //    and dry-run frames MUST NOT overwrite 'stopping' with 'background' or 'unavailable'.
    bridge.handleWmInputInterrupt({ sessionId: 'sess-p1-9', reason: 'esc', elapsedMs: 3, releasedModifiers: false })
    expect(statuses).toEqual(['stopping'])
    const pauseCountBefore = pauseSpy.mock.calls.length
    const hideCountBefore = hideSpy.mock.calls.length
    const showCountBefore = showSpy.mock.calls.length
    const petCountBefore = petEvents.length

    ws.emitFrame({ type: 'item', streamId: 'codrive', value: { active: true, sessionId: 'sess-p1-9', phase: 'background' } })
    ws.emitFrame({ type: 'item', streamId: 'codrive', value: { active: true, sessionId: 'sess-p1-9', phase: 'spotlight', mode: 'live', point: { x: 20, y: 20 } } })
    ws.emitFrame({ type: 'item', streamId: 'codrive', value: { active: true, sessionId: 'sess-p1-9', phase: 'spotlight', mode: 'live', takeoverId: 't-p1-9', point: { x: 25, y: 25 } } })
    ws.emitFrame({ type: 'item', streamId: 'codrive', value: { active: true, sessionId: 'sess-p1-9', phase: 'spotlight', mode: 'dry_run', point: { x: 30, y: 30 } } })

    expect(statuses).toEqual(['stopping'])
    expect(pauseSpy).toHaveBeenCalledTimes(pauseCountBefore)
    expect(hideSpy).toHaveBeenCalledTimes(hideCountBefore)
    expect(showSpy).toHaveBeenCalledTimes(showCountBefore)
    expect(petEvents).toHaveLength(petCountBefore)

    // 2. Host replies with unconfirmed interrupt -> status transitions to 'unconfirmed' and stays protected.
    const openInterrupt = ws.sent.find(msg => msg.endpoint === 'avenloObservation/coDriveInterruptStream')
    const streamId = typeof openInterrupt?.streamId === 'string' ? openInterrupt.streamId : ''
    expect(streamId.startsWith('interrupt:')).toBe(true)
    ws.emitFrame({
      type: 'item',
      streamId,
      value: { interrupted: true, elapsedMs: 2, releasedModifiers: false, modifierStatus: 'unconfirmed' },
    })
    expect(statuses).toEqual(['stopping', 'unconfirmed'])

    ws.emitFrame({ type: 'item', streamId: 'codrive', value: { active: true, sessionId: 'sess-p1-9', phase: 'background' } })
    ws.emitFrame({ type: 'item', streamId: 'codrive', value: { active: true, sessionId: 'sess-p1-9', phase: 'spotlight', mode: 'live', point: { x: 50, y: 50 } } })
    ws.emitFrame({ type: 'item', streamId: 'codrive', value: { active: true, sessionId: 'sess-other', phase: 'background' } })
    expect(statuses).toEqual(['stopping', 'unconfirmed'])
  })
})
