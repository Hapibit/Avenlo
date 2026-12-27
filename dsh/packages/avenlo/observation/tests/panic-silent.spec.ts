import { executeSingleTool, mountChatAgentLoopTestHarness } from './_test-barrel.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import * as observation from './_test-barrel.ts'
import type { ObservationBackend } from '../src/types.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.unstubAllEnvs()
})

function ownerRemote(ctx: Context) {
  const sig = new AbortController().signal
  const principal: Principal = { kind: 'owner' }
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloObservation', method: 'status', args: {} },
    service: 'avenloObservationUi',
    peer: { id: 'obs-panic-peer' as PeerId, ctx, principal, interactions: 'none', signal: sig, dispose: async () => {} },
    signal: sig,
    uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  }
  return { remote: ctx.extend({ invocation }).avenloObservationUi, sig }
}

it('revokes all active observe and control grants across sessions when avenlo/panic-silent(true) fires', async () => {
  const home = await mkdtemp(join(tmpdir(), 'avenlo-obs-panic-grants-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  vi.stubEnv('DSH_HOME', home)
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(PluginState)
  await ctx.plugin(UserQuestions)
  ctx.on('user-questions/request', async request => ({
    answers: request.questions.map((question) => {
      const sessionOpt = question.options?.find(opt =>
        opt.label === observation.OBSERVE_ALLOW_SESSION_LABEL
        || opt.label === observation.CONTROL_ALLOW_SESSION_LABEL)
      return {
        id: question.id,
        selected: [sessionOpt?.label ?? question.options?.[0]?.label ?? observation.DENY_LABEL],
      }
    }),
  }))

  const backend: ObservationBackend = {
    async listWindows() {
      return [{ id: 101, processName: 'Code', title: 'Avenlo - VS Code' }]
    },
    async inspectScreen(req) {
      return {
        target: req.target ?? 'screen',
        windows: [{ id: 101, processName: 'Code', title: 'Avenlo - VS Code' }],
      }
    },
    async performAction(action) {
      return { kind: action.kind }
    },
  }
  ctx.provide('avenloObservationBackend', backend)

  await ctx.plugin(observation, { enableControl: true })
  const loop = await mountChatAgentLoopTestHarness(ctx)
  const s1 = SessionId('obs-panic-s1')
  const s2 = SessionId('obs-panic-s2')
  const agent1 = await loop.create(s1, { provider: 'mock', model: 'mock' })
  const agent2 = await loop.create(s2, { provider: 'mock', model: 'mock' })

  const callSig = new AbortController().signal
  const obsRes = await executeSingleTool(ctx, {
    name: 'avenlo_observe_windows',
    callId: ToolCallId('call-obs-1'),
    arguments: {},
    agent: agent1,
    signal: callSig,
  })
  expect(obsRes.isError).toBe(false)

  const ctrlRes = await executeSingleTool(ctx, {
    name: 'avenlo_observe_act',
    callId: ToolCallId('call-ctrl-2'),
    arguments: { target: 'screen', action: 'click', x: 100, y: 100 },
    agent: agent2,
    signal: callSig,
  })
  expect(ctrlRes.isError).toBe(false)

  const { remote, sig } = ownerRemote(ctx)
  expect(remote.status(s1, sig).active).toBe(true)
  expect(remote.status(s2, sig).active).toBe(true)
  expect(remote.status(s2, sig).controlTargets).toContain('screen')

  // Emitting silent=false preserves active grants.
  ctx.emit('avenlo/panic-silent', false)
  expect(remote.status(s1, sig).active).toBe(true)
  expect(remote.status(s2, sig).active).toBe(true)

  // Emitting silent=true from a sibling plugin fiber immediately revokes all observe and control grants.
  let emitPanic!: () => void
  await ctx.plugin({
    name: 'sibling-panic-source',
    apply(subCtx) {
      emitPanic = () => { subCtx.emit('avenlo/panic-silent', true) }
    },
  })
  emitPanic()

  expect(remote.status(s1, sig).active).toBe(false)
  expect(remote.status(s1, sig).observeTargets).toEqual([])
  expect(remote.status(s2, sig).active).toBe(false)
  expect(remote.status(s2, sig).controlTargets).toEqual([])

  // P0-3A: avenlo/silent-changed(false) lifts panic lockout without auto-restoring revoked grants, allowing fresh grants to work again.
  ctx.emit('avenlo/silent-changed', false)
  expect(remote.status(s1, sig).active).toBe(false)
  expect(remote.status(s2, sig).active).toBe(false)
  const freshCtrlRes = await executeSingleTool(ctx, {
    name: 'avenlo_observe_act',
    callId: ToolCallId('call-ctrl-after-unmute'),
    arguments: { target: 'screen', action: 'click', x: 100, y: 100 },
    agent: agent2,
    signal: callSig,
  })
  expect(freshCtrlRes.isError).toBe(false)
  expect(remote.status(s2, sig).controlTargets).toContain('screen')
})

it('pauses ambient sensing on avenlo/silent-changed(true) and recovers after panic-silent via avenlo/silent-changed(false)', async () => {
  const home = await mkdtemp(join(tmpdir(), 'avenlo-obs-silent-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  vi.stubEnv('DSH_HOME', home)
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(PluginState)
  await ctx.plugin(UserQuestions)

  let senseCalls = 0
  const backend: ObservationBackend = {
    async listWindows() {
      return [{ id: 201, processName: 'Code', title: 'Avenlo - VS Code', focused: true }]
    },
    async inspectScreen(req) {
      return {
        target: req.target ?? 'screen',
        windows: [{ id: 201, processName: 'Code', title: 'Avenlo - VS Code', focused: true }],
      }
    },
    async senseForeground() {
      senseCalls += 1
      return {
        pid: 201,
        processName: 'code.exe',
        title: 'index.ts - VS Code',
        displayAffinity: 0,
        notificationState: 5,
        idleMs: 120,
      }
    },
  }
  ctx.provide('avenloObservationBackend', backend)
  await ctx.plugin(observation, { ambientEnabled: true, ambientIntervalMs: 60_000 })

  const pulse = ctx.get('avenloDesktopPulse')
  expect(pulse).toBeDefined()
  await vi.waitFor(() => {
    expect(pulse?.current().paused).toBe(false)
    expect(pulse?.current().category).toBe('coding')
  })
  const callsAfterStart = senseCalls

  // 1. Normal silent mode (avenlo/silent-changed(true)) immediately pauses ambient sensing.
  ctx.emit('avenlo/silent-changed', true)
  expect(pulse?.current().paused).toBe(true)
  expect(pulse?.current().pauseReason).toBe('panic-silent')

  // 2. Lifting normal silence re-polls senseForeground and restores active coding pulse.
  ctx.emit('avenlo/silent-changed', false)
  await vi.waitFor(() => {
    expect(senseCalls).toBeGreaterThan(callsAfterStart)
    expect(pulse?.current().paused).toBe(false)
    expect(pulse?.current().category).toBe('coding')
  })
  const callsAfterNormalResume = senseCalls

  // 3. P0-3A: Both avenlo/silent-changed(false) and avenlo/panic-silent(false) clear panicSilentActive and resume ambient sensing.
  ctx.emit('avenlo/panic-silent', true)
  expect(pulse?.current().paused).toBe(true)
  expect(pulse?.current().pauseReason).toBe('panic-silent')
  ctx.emit('avenlo/silent-changed', false)
  await vi.waitFor(() => {
    expect(senseCalls).toBeGreaterThan(callsAfterNormalResume)
    expect(pulse?.current().paused).toBe(false)
    expect(pulse?.current().category).toBe('coding')
  })
  const callsAfterSilentChangedRecovery = senseCalls

  ctx.emit('avenlo/panic-silent', true)
  expect(pulse?.current().paused).toBe(true)
  ctx.emit('avenlo/panic-silent', false)
  await vi.waitFor(() => {
    expect(senseCalls).toBeGreaterThan(callsAfterSilentChangedRecovery)
    expect(pulse?.current().paused).toBe(false)
    expect(pulse?.current().category).toBe('coding')
  })
})

it('does not wipe active Skydive live-vision buffers on normal avenlo/silent-changed(true)', async () => {
  const home = await mkdtemp(join(tmpdir(), 'avenlo-obs-silent-live-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  vi.stubEnv('DSH_HOME', home)
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(PluginState)
  await ctx.plugin(UserQuestions)
  ctx.on('user-questions/request', async request => ({
    answers: request.questions.map(question => ({
      id: question.id,
      selected: [question.options?.find(opt => opt.label === observation.OBSERVE_ALLOW_SESSION_LABEL)?.label ?? observation.DENY_LABEL],
    })),
  }))

  const backend: ObservationBackend = {
    async listWindows() {
      return [{ id: 301, processName: 'msedge.exe', title: '2048', windowId: '77', isForeground: true }]
    },
    async inspectScreen(req) {
      return {
        target: req.target ?? 'screen',
        windows: [{ id: 301, processName: 'msedge.exe', title: '2048', windowId: '77', isForeground: true }],
        activeWindow: { id: 301, processName: 'msedge.exe', title: '2048', windowId: '77', isForeground: true },
        screenshotPng: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        screenshotWidth: 1280,
        screenshotHeight: 720,
      }
    },
  }
  ctx.provide('avenloObservationBackend', backend)
  await ctx.plugin(observation, { ambientEnabled: true, ambientIntervalMs: 60_000 })
  const loop = await mountChatAgentLoopTestHarness(ctx)
  const sid = SessionId('obs-normal-silent-live-vision')
  const agent = await loop.create(sid, { provider: 'mock', model: 'mock' })

  const obsRes = await executeSingleTool(ctx, {
    name: 'avenlo_observe_screen',
    callId: ToolCallId('silent-live-obs'),
    arguments: { target: 'screen', include_screenshot: false, include_ui_tree: false },
    agent,
    signal: new AbortController().signal,
  })
  expect(obsRes.isError).toBe(false)

  const pulse = ctx.get('avenloDesktopPulse')!
  expect(pulse.isLiveVisionActive?.(sid)).toBe(true)
  const framesBefore = await pulse.captureWatchFrame({ sessionId: sid, target: 'screen' })
  expect(framesBefore).toHaveLength(1)

  // Normal silent-changed(true) pauses L0 ambient ONLY and keeps active Skydive live-vision buffers intact.
  ctx.emit('avenlo/silent-changed', true)
  expect(pulse.current().paused).toBe(true)
  expect(pulse.isLiveVisionActive?.(sid)).toBe(true)
  expect(pulse.peekWatchFrames?.(sid, 'screen')).toHaveLength(1)
  // The local watch buffer survives ordinary silence, but screen scopes cannot enter voice.
  expect(pulse.peekLiveFrame?.(sid)).toBeUndefined()

  // Genuine panic-silent(true) immediately zero-wipes live-vision buffers and revokes consent.
  ctx.emit('avenlo/panic-silent', true)
  expect(pulse.isLiveVisionActive?.(sid)).toBe(false)
  expect(pulse.peekWatchFrames?.(sid, 'screen')).toEqual([])
  expect(pulse.peekLiveFrame?.(sid)).toBeUndefined()
})
