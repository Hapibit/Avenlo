import { executeSingleTool, mountChatAgentLoopTestHarness } from './_test-barrel.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { describe, expect, it, vi } from 'vitest'
import * as observation from './_test-barrel.ts'
import { ObservationConsentManager } from '../src/consent.ts'
import { ObservationUiRemote } from '../src/remote.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import {
  SkydiveControlKernel,
  transitionSkydiveState,
  WS_RESTORE_WINDOW_MS,
  type SkydiveControlEvent,
  type SkydiveControlState,
} from '../src/skydive-control-kernel.ts'
import { sameCoDriveEventFrame } from '../src/remote-helpers.ts'
import type { CoDriveEvent, ObservationBackend } from '../src/types.ts'

const ALL_STATES: readonly SkydiveControlState[] = ['off', 'idle', 'executing', 'paused', 'revoked']
const ALL_EVENTS: readonly SkydiveControlEvent[] = [
  { type: 'CALL_START' },
  { type: 'HANGUP' },
  { type: 'CONTROL_OFF' },
  { type: 'PANIC' },
  { type: 'ESC_DOUBLE' },
  { type: 'HW_TAKEOVER' },
  { type: 'ESC_SINGLE' },
  { type: 'USER_PAUSE' },
  { type: 'USER_RESUME' },
  { type: 'EXEC_BEGIN' },
  { type: 'EXEC_END' },
  { type: 'WS_LOST' },
  { type: 'WS_RESTORED' },
]

describe('SkydiveControlKernel exhaustive transition matrix', () => {
  it('handles every (state x event) combination deterministically', () => {
    for (const state of ALL_STATES) {
      for (const event of ALL_EVENTS) {
        const next = transitionSkydiveState({ state }, event, 1_000)
        expect(ALL_STATES).toContain(next.state)
        if (event.type === 'CONTROL_OFF') expect(next.state).toBe('off')
        if (event.type === 'HANGUP' || event.type === 'PANIC' || event.type === 'ESC_DOUBLE') {
          expect(next.state).toBe(state === 'off' ? 'off' : 'revoked')
        }
        if (event.type === 'HW_TAKEOVER' || event.type === 'ESC_SINGLE' || event.type === 'USER_PAUSE') {
          expect(next.state).toBe(state === 'off' || state === 'revoked' ? state : 'paused')
        }
        if (event.type === 'CALL_START') expect(next.state).toBe(state === 'off' ? 'off' : 'idle')
        if (event.type === 'USER_RESUME') expect(next.state).toBe(state === 'paused' ? 'idle' : state)
        if (event.type === 'EXEC_BEGIN') expect(next.state).toBe(state === 'idle' ? 'executing' : state)
        if (event.type === 'EXEC_END') expect(next.state).toBe(state === 'executing' ? 'idle' : state)
        if (event.type === 'WS_LOST') expect(next.state).toBe(state === 'idle' || state === 'executing' ? 'paused' : state)
      }
    }
  })

  it('restores prior active state within 15000ms on WS_RESTORED and stays paused after timeout', () => {
    expect(WS_RESTORE_WINDOW_MS).toBe(15_000)
    const kernel = new SkydiveControlKernel()
    const sid = SessionId('kernel-ws')
    kernel.send(sid, { type: 'CALL_START' }, 100)
    kernel.send(sid, { type: 'EXEC_BEGIN' }, 110)
    expect(kernel.stateOf(sid)).toBe('executing')

    kernel.send(sid, { type: 'WS_LOST' }, 1_000)
    expect(kernel.stateOf(sid)).toBe('paused')
    kernel.send(sid, { type: 'WS_RESTORED' }, 1_000 + WS_RESTORE_WINDOW_MS)
    expect(kernel.stateOf(sid)).toBe('executing')

    kernel.send(sid, { type: 'WS_LOST' }, 5_000)
    kernel.send(sid, { type: 'WS_RESTORED' }, 5_000 + WS_RESTORE_WINDOW_MS + 1)
    expect(kernel.stateOf(sid)).toBe('paused')
  })

  it('never revokes on HW_TAKEOVER/ESC_SINGLE and notifies subscribers on speedGear and state changes', () => {
    const kernel = new SkydiveControlKernel()
    const sid = SessionId('kernel-sub')
    const seen: string[] = []
    const unsub = kernel.subscribe((_s, snap) => { seen.push(`${snap.state}:${snap.speedGear}`) })
    kernel.send(sid, { type: 'CALL_START' })
    kernel.send(sid, { type: 'HW_TAKEOVER' })
    expect(kernel.isPaused(sid)).toBe(true)
    expect(kernel.canExecute(sid)).toBe(false)
    kernel.setSpeedGear(sid, 'fast')
    kernel.send(sid, { type: 'USER_RESUME' })
    expect(kernel.canExecute(sid)).toBe(true)
    kernel.send(sid, { type: 'PANIC' })
    expect(kernel.stateOf(sid)).toBe('revoked')
    unsub()
    expect(seen).toEqual(['paused:normal', 'paused:fast', 'idle:fast', 'revoked:fast'])
  })

  it('sendAll pauses active sessions on WS_LOST and restores executing within 15000ms on WS_RESTORED', () => {
    const kernel = new SkydiveControlKernel()
    const s1 = SessionId('ws-s1')
    kernel.send(s1, { type: 'CALL_START' }, 100)
    kernel.send(s1, { type: 'EXEC_BEGIN' }, 110)
    kernel.sendAll({ type: 'WS_LOST' }, 1_000)
    expect(kernel.stateOf(s1)).toBe('paused')
    kernel.sendAll({ type: 'WS_RESTORED' }, 1_000 + WS_RESTORE_WINDOW_MS)
    expect(kernel.stateOf(s1)).toBe('executing')
    kernel.sendAll({ type: 'WS_LOST' }, 5_000)
    kernel.sendAll({ type: 'WS_RESTORED' }, 5_000 + WS_RESTORE_WINDOW_MS + 1)
    expect(kernel.stateOf(s1)).toBe('paused')
  })

  it('clears prevActiveState to idle when EXEC_END arrives during WS_LOST pause so WS_RESTORED lands in idle', () => {
    const kernel = new SkydiveControlKernel()
    const sid = SessionId('kernel-ws-exec-end')
    kernel.send(sid, { type: 'CALL_START' }, 100)
    kernel.send(sid, { type: 'EXEC_BEGIN' }, 110)
    kernel.send(sid, { type: 'WS_LOST' }, 1_000)
    expect(kernel.snapshot(sid)).toMatchObject({ state: 'paused', prevActiveState: 'executing' })

    kernel.send(sid, { type: 'EXEC_END' }, 1_100)
    expect(kernel.snapshot(sid)).toMatchObject({ state: 'paused', prevActiveState: 'idle' })

    kernel.send(sid, { type: 'WS_RESTORED' }, 1_000 + WS_RESTORE_WINDOW_MS)
    expect(kernel.stateOf(sid)).toBe('idle')

    kernel.send(sid, { type: 'EXEC_BEGIN' }, 3_000)
    kernel.send(sid, { type: 'WS_LOST' }, 4_000)
    kernel.send(sid, { type: 'EXEC_END' }, 4_100)
    kernel.send(sid, { type: 'WS_RESTORED' }, 4_000 + WS_RESTORE_WINDOW_MS + 1)
    expect(kernel.stateOf(sid)).toBe('paused')
  })

  it('keeps read-only queries pure without allocating entries in the kernel map', () => {
    const kernel = new SkydiveControlKernel()
    const sid = SessionId('kernel-pure-read')
    expect(kernel.stateOf(sid)).toBe('idle')
    expect(kernel.canExecute(sid)).toBe(true)
    expect(kernel.isPaused(sid)).toBe(false)
    expect(kernel.speedGearOf(sid)).toBe('normal')
    expect(kernel.snapshot(sid)).toEqual({ state: 'idle', speedGear: 'normal' })
    expect(kernel.sessionIds()).toEqual([])

    kernel.setGlobalEnabled(false)
    expect(kernel.stateOf(sid)).toBe('off')
    expect(kernel.canExecute(sid)).toBe(false)
    expect(kernel.snapshot(sid)).toEqual({ state: 'off', speedGear: 'normal' })
    expect(kernel.sessionIds()).toEqual([])
  })

  it('panicSessions transitions tracked and supplied sessions to revoked without deleting them', () => {
    const kernel = new SkydiveControlKernel()
    const active = SessionId('kernel-panic-active')
    const trackedOnly = SessionId('kernel-panic-tracked')
    kernel.send(active, { type: 'CALL_START' }, 100)
    kernel.send(active, { type: 'EXEC_BEGIN' }, 110)

    kernel.panicSessions([trackedOnly], 200)
    expect(kernel.sessionIds().sort()).toEqual([active, trackedOnly].sort())
    expect(kernel.stateOf(active)).toBe('revoked')
    expect(kernel.canExecute(active)).toBe(false)
    expect(kernel.stateOf(trackedOnly)).toBe('revoked')
    expect(kernel.canExecute(trackedOnly)).toBe(false)

    const offKernel = new SkydiveControlKernel()
    const offSid = SessionId('kernel-panic-off')
    offKernel.setGlobalEnabled(false)
    offKernel.panicSessions([offSid], 300)
    expect(offKernel.stateOf(offSid)).toBe('off')
    expect(offKernel.canExecute(offSid)).toBe(false)
  })
})

describe('sameCoDriveEventFrame controlState deduplication', () => {
  it('returns false when only controlState differs across idle, paused, revoked, and off', () => {
    const base: CoDriveEvent = { active: false, sessionId: 's1', phase: 'paused', controlState: 'idle' }
    expect(sameCoDriveEventFrame(base, { ...base })).toBe(true)
    for (const next of ['paused', 'revoked', 'off'] as const) {
      expect(sameCoDriveEventFrame(base, { ...base, controlState: next })).toBe(false)
    }
    expect(sameCoDriveEventFrame({ ...base, controlState: 'paused' }, { ...base, controlState: 'revoked' })).toBe(false)
    expect(sameCoDriveEventFrame({ ...base, controlState: 'revoked' }, { ...base, controlState: 'off' })).toBe(false)
  })
})

describe('P1-2 observation CoDrive controlState exit transition guarantees', () => {
  it('never drops non-takeover executing exit transitions when takeover switches and tracks overlapping executing sessions', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    const lifetime = new AbortController()
    const consent = new ObservationConsentManager(ctx)
    const states = new ObservationStateRegistry(ctx, 8192)
    const ui = new ObservationUiRemote(ctx, consent, states, lifetime.signal)
    const sig = new AbortController()
    const principal: Principal = { kind: 'owner' }
    const invocation: RemoteInvocation = {
      request: { namespace: 'avenloObservation', method: 'watchCoDrive', args: {} },
      service: 'avenloObservationUi',
      peer: { id: 'codrive-p1-2-peer' as PeerId, ctx, principal, interactions: 'none', signal: sig.signal, dispose: async () => {} },
      signal: sig.signal,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    }
    const ownerUi = ctx.extend({ invocation }).avenloObservationUi
    const frames: CoDriveEvent[] = []
    const reader = (async () => {
      for await (const frame of ownerUi.watchCoDrive(sig.signal)) frames.push(frame)
    })()

    try {
      await vi.waitFor(() => { expect(frames.length).toBeGreaterThanOrEqual(1) })
      const sessA = SessionId('sess-a')
      const sessB = SessionId('sess-b')
      ui.beginCoDriveSession(sessA)
      ui.publishCoDriveState({ active: true, sessionId: sessA, phase: 'spotlight', controlState: 'executing' })
      await vi.waitFor(() => { expect(frames.at(-1)?.controlState).toBe('executing') })

      // Switch takeover to sessB while sessA is still executing.
      ui.beginCoDriveSession(sessB)
      await vi.waitFor(() => { expect(frames.at(-1)?.sessionId).toBe(sessB) })
      const leaseB = frames.at(-1)?.takeoverId
      expect(leaseB).toBeTruthy()
      expect(frames.at(-1)?.controlState).toBe('executing')

      // sessB also enters executing; sessA exiting must keep executing until sessB ends.
      ui.publishCoDriveState({ active: true, sessionId: sessB, phase: 'spotlight', controlState: 'executing' })
      ui.publishCoDriveState({ active: false, sessionId: sessA, phase: 'paused', controlState: 'idle' })
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(frames.at(-1)?.controlState).toBe('executing')

      // Last executing session (sessB) exits -> idle emitted cleanly.
      ui.publishCoDriveState({ active: false, sessionId: sessB, phase: 'paused', controlState: 'idle' })
      await vi.waitFor(() => { expect(frames.at(-1)?.controlState).toBe('idle') })

      // Non-takeover session A enters & exits executing while takeover remains on sessB -> exit transition MUST reach subscriber.
      ui.publishCoDriveState({ active: true, sessionId: sessA, phase: 'spotlight', controlState: 'executing' })
      await vi.waitFor(() => { expect(frames.at(-1)?.controlState).toBe('executing') })
      ui.publishCoDriveState({ active: false, sessionId: sessA, phase: 'paused', controlState: 'revoked' })
      await vi.waitFor(() => { expect(frames.at(-1)?.controlState).toBe('revoked') })
      expect(frames.at(-1)?.takeoverId).toBe(leaseB)
    } finally {
      sig.abort()
      await reader.catch(() => undefined)
      lifetime.abort()
      consent.dispose()
      await states.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('always includes controlState when spotlightEnabled is false and on global disabled/panic events with empty sessionId', async () => {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-obs-p1-2-'))
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    const streamAbort = new AbortController()
    let reader: Promise<void> | undefined
    try {
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
      await ctx.plugin(PluginState)
      await ctx.plugin(UserQuestions)
      ctx.on('user-questions/request', async request => ({
        answers: request.questions.map(question => ({
          id: question.id,
          selected: [question.options?.find(opt => opt.label === observation.CONTROL_ALLOW_SESSION_LABEL)?.label ?? observation.DENY_LABEL],
        })),
      }))
      const backend: ObservationBackend = {
        async listWindows() { return [{ id: 1, processName: 'Code', title: 'Editor', isForeground: true }] },
        async inspectScreen(req) {
          return { target: req.target ?? 'screen', windows: [{ id: 1, processName: 'Code', title: 'Editor', isForeground: true }] }
        },
        async performAction(action) { return { kind: action.kind } },
      }
      ctx.provide('avenloObservationBackend', backend)
      await ctx.plugin(observation, { enableControl: true })
      const loop = await mountChatAgentLoopTestHarness(ctx)
      const sid = SessionId('obs-p1-2-spotlight')
      const agent = await loop.create(sid, { provider: 'mock', model: 'mock' })
      const sig = new AbortController().signal
      const invocation: RemoteInvocation = {
        request: { namespace: 'avenloObservation', method: 'watchCoDrive', args: {} },
        service: 'avenloObservationUi',
        peer: { id: 'p1-2-owner' as PeerId, ctx, principal: { kind: 'owner' }, interactions: 'none', signal: sig, dispose: async () => {} },
        signal: sig,
        uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
      }
      const remote = ctx.extend({ invocation }).avenloObservationUi
      const frames: CoDriveEvent[] = []
      reader = (async () => {
        for await (const frame of remote.watchCoDrive(streamAbort.signal)) frames.push(frame)
      })()
      await vi.waitFor(() => { expect(frames.length).toBeGreaterThanOrEqual(1) })

      // 1. spotlightEnabled: false strips point/targetRect/ripple while STILL including controlState.
      await remote.setFeatureSettings({ spotlightEnabled: false }, sig)
      const beforeAct = frames.length
      await executeSingleTool(ctx, {
        name: 'avenlo_observe_act',
        callId: ToolCallId('p1-2-act'),
        arguments: { target: 'screen', action: 'click', x: 50, y: 60, dryRun: true },
        agent,
        signal: sig,
      })
      await vi.waitFor(() => { expect(frames.length).toBeGreaterThan(beforeAct) })
      const actFrames = frames.slice(beforeAct)
      expect(actFrames.every(f => f.point === undefined && f.targetRect === undefined && f.ripple === undefined)).toBe(true)
      expect(actFrames.some(f => f.controlState !== undefined)).toBe(true)

      // 2. coDriveEnabled: false emits disabled frame (sessionId: '') WITH controlState: 'off'.
      const beforeDisable = frames.length
      await remote.setFeatureSettings({ coDriveEnabled: false }, sig)
      await vi.waitFor(() => {
        expect(frames.slice(beforeDisable).some(f => f.reason === 'disabled' && f.controlState === 'off')).toBe(true)
      })

      // 3. avenlo/panic-silent(true) emits panic frame (sessionId: '') WITH controlState: 'revoked'.
      const beforePanic = frames.length
      ctx.emit('avenlo/panic-silent', true)
      await vi.waitFor(() => {
        expect(frames.slice(beforePanic).some(f => f.reason === 'panic' && f.controlState === 'revoked')).toBe(true)
      })
    } finally {
      streamAbort.abort()
      await reader?.catch(() => undefined)
      await ctx.fiber.dispose()
      vi.unstubAllEnvs()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('P1-1: endCoDriveSession clears executingSessions, stamps idle on turn_end, and emits idle on multi-session early return', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    const lifetime = new AbortController()
    const consent = new ObservationConsentManager(ctx)
    const states = new ObservationStateRegistry(ctx, 8192)
    const ui = new ObservationUiRemote(ctx, consent, states, lifetime.signal)
    const sig = new AbortController()
    const principal: Principal = { kind: 'owner' }
    const invocation: RemoteInvocation = {
      request: { namespace: 'avenloObservation', method: 'watchCoDrive', args: {} },
      service: 'avenloObservationUi',
      peer: { id: 'codrive-p1-1-peer' as PeerId, ctx, principal, interactions: 'none', signal: sig.signal, dispose: async () => {} },
      signal: sig.signal,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    }
    const ownerUi = ctx.extend({ invocation }).avenloObservationUi
    const frames: CoDriveEvent[] = []
    const reader = (async () => {
      for await (const frame of ownerUi.watchCoDrive(sig.signal)) frames.push(frame)
    })()

    try {
      await vi.waitFor(() => { expect(frames.length).toBeGreaterThanOrEqual(1) })
      const sessA = SessionId('end-sess-a')
      const sessB = SessionId('end-sess-b')

      // 1. Single-session endCoDriveSession while executing -> must clear executingSessions and stamp controlState: 'idle' on turn_end.
      ui.beginCoDriveSession(sessA)
      ui.publishCoDriveState({ active: true, sessionId: sessA, phase: 'spotlight', controlState: 'executing' })
      await vi.waitFor(() => { expect(frames.at(-1)?.controlState).toBe('executing') })

      ui.endCoDriveSession(sessA)
      await vi.waitFor(() => {
        expect(frames.at(-1)).toMatchObject({
          active: false,
          sessionId: sessA,
          phase: 'paused',
          reason: 'turn_end',
          controlState: 'idle',
        })
      })

      // 2. Multi-session early-return: sessA is sole executing session while sessB owns coDriveState.
      // Calling endCoDriveSession(sessA) must still unwedge controlState to 'idle'.
      ui.beginCoDriveSession(sessA)
      ui.publishCoDriveState({ active: true, sessionId: sessA, phase: 'spotlight', controlState: 'executing' })
      await vi.waitFor(() => { expect(frames.at(-1)?.controlState).toBe('executing') })

      ui.beginCoDriveSession(sessB)
      await vi.waitFor(() => { expect(frames.at(-1)?.sessionId).toBe(sessB) })
      const leaseB = frames.at(-1)?.takeoverId
      expect(leaseB).toBeTruthy()
      expect(frames.at(-1)?.controlState).toBe('executing')

      ui.endCoDriveSession(sessA)
      await vi.waitFor(() => {
        expect(frames.at(-1)?.sessionId).toBe(sessB)
        expect(frames.at(-1)?.takeoverId).toBe(leaseB)
        expect(frames.at(-1)?.controlState).toBe('idle')
      })

      // 3. Overlapping executing sessions: ending sessA while sessB is still executing preserves 'executing' until sessB ends.
      ui.publishCoDriveState({ active: true, sessionId: sessA, phase: 'spotlight', controlState: 'executing' })
      ui.publishCoDriveState({ active: true, sessionId: sessB, phase: 'spotlight', controlState: 'executing' })
      await vi.waitFor(() => { expect(frames.at(-1)?.controlState).toBe('executing') })

      ui.endCoDriveSession(sessA)
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(frames.at(-1)?.controlState).toBe('executing')

      ui.endCoDriveSession(sessB)
      await vi.waitFor(() => {
        expect(frames.at(-1)).toMatchObject({
          active: false,
          sessionId: sessB,
          phase: 'paused',
          reason: 'turn_end',
          controlState: 'idle',
        })
      })
    } finally {
      sig.abort()
      await reader.catch(() => undefined)
      lifetime.abort()
      consent.dispose()
      await states.dispose()
      await ctx.fiber.dispose()
    }
  })
})
