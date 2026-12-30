import { executeSingleTool, mountChatAgentLoopTestHarness } from './_test-barrel.ts'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import { renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import * as observation from './_test-barrel.ts'
import type {
  CuaDriverModule,
  DesktopPulseService,
  ObservationBackend,
} from './_test-barrel.ts'
import { ObservationConsentManager } from '../src/consent.ts'
import { ObservationUiRemote } from '../src/remote.ts'
import { ObservationSettingsStore } from '../src/settings-store.ts'
import { ObservationStateRegistry } from '../src/state.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'obs-settings-guest': { readonly kind: 'obs-settings-guest' }
  }
}

function createFakeCuaModule(options: {
  readonly onClick?: () => Promise<void>
  readonly onGetWindowState?: (input: { readonly maxDimension?: number }) => void
} = {}): { readonly mod: CuaDriverModule; readonly driverCalls: string[]; readonly loadCount: () => number } {
  const driverCalls: string[] = []
  let loads = 0
  const mod: CuaDriverModule = {
    CuaDriver: {
      create: () => {
        loads += 1
        return {
          isAvailable: () => true,
          metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
          listToolsJson: async () => '{"tools":[]}',
          listWindows: async () => ({
            windows: [
              {
                windowId: 1001n,
                pid: 101,
                appName: 'Code',
                title: 'Code',
                bounds: { x: 0, y: 0, width: 800, height: 600 },
                isOnScreen: true,
              },
              {
                windowId: 2002n,
                pid: 202,
                appName: 'cmd',
                title: 'AdminCmd',
                bounds: { x: 0, y: 0, width: 800, height: 600 },
                isOnScreen: true,
              },
            ],
          }),
          getWindowState: async (input) => {
            options.onGetWindowState?.(input)
            return { pid: input.pid, windowId: input.windowId, images: [] }
          },
          click: async () => {
            driverCalls.push('click')
            await options.onClick?.()
            return { effect: 0, route: 0 }
          },
          drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          pressKey: async () => {
            driverCalls.push('pressKey')
            return { text: 'ok', rawJson: '{}', isError: false }
          },
          hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          callTool: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          shutdown: async () => {},
        }
      },
    },
    ActionTarget: {
      Window: class { constructor(readonly inner: { readonly pid: number; readonly windowId: bigint }) {} },
      Desktop: class { constructor(readonly inner: { readonly displayId: string }) {} },
    },
    ClickPosition: {
      Element: class { constructor(readonly inner: { readonly elementToken: string }) {} },
      Coordinates: class { constructor(readonly inner: { readonly x: number; readonly y: number }) {} },
    },
    InputDeliveryMode: { Background: 0, Foreground: 1 },
  }
  return { mod, driverCalls, loadCount: () => loads }
}

function asPrincipal(ctx: Context, principal: Principal) {
  const sig = new AbortController().signal
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloObservation', method: 'getSettings', args: {} },
    service: 'avenloObservationUi',
    peer: {
      id: 'obs-settings-peer' as PeerId,
      ctx,
      principal,
      interactions: 'none',
      signal: sig,
      dispose: async () => {},
    },
    signal: sig,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  return {
    remote: ctx.extend({ invocation }).avenloObservationUi,
    sig,
  }
}

describe('ObservationSettingsStore, hot-toggled enableControl, and ObservationUiRemote settings', () => {
  let tempHome = ''
  let previousDshHome: string | undefined
  const cleanups: Array<() => Promise<void>> = []

  beforeEach(async () => {
    previousDshHome = process.env.DSH_HOME
    tempHome = await mkdtemp(join(tmpdir(), 'avenlo-obs-settings-'))
    process.env.DSH_HOME = tempHome
  })

  afterEach(async () => {
    for (const dispose of cleanups.splice(0).reverse()) {
      await dispose()
    }
    if (previousDshHome === undefined) {
      Reflect.deleteProperty(process.env, 'DSH_HOME')
    } else {
      process.env.DSH_HOME = previousDshHome
    }
    if (tempHome.length > 0) {
      await rm(tempHome, { recursive: true, force: true })
    }
  })

  it('persists settings atomically under $DSH_HOME/avenlo/observation/settings.json and fails closed on corrupt JSON', async () => {
    expect(observation.resolveObservationSettingsPath({ env: { DSH_HOME: tempHome } })).toBe(
      join(tempHome, 'avenlo', 'observation', 'settings.json'),
    )
    expect(observation.resolveObservationSettingsPath({ env: { DSH_HOME: '   ' } })).toBe(
      join(homedir(), '.dsh', 'avenlo', 'observation', 'settings.json'),
    )

    const store = new observation.ObservationSettingsStore({ dshHome: tempHome })
    const initial = await store.load({ enableControl: false, ambientEnabled: false })
    expect(initial).toEqual({
      format: 1,
      enableControl: false,
      ambientEnabled: false,
    })
    expect(store.hasPersistedSettings()).toBe(false)

    // Concurrent updates serialize cleanly without losing sibling fields or leaving .tmp files behind.
    const [afterCtrl, afterAmb] = await Promise.all([
      store.update({ enableControl: true }),
      store.update({ ambientEnabled: true }),
    ])
    expect(afterCtrl.enableControl).toBe(true)
    expect(afterAmb).toEqual({
      format: 1,
      enableControl: true,
      ambientEnabled: true,
    })

    const dirEntries = await readdir(join(tempHome, 'avenlo', 'observation'))
    expect(dirEntries).toEqual(['settings.json'])

    const rawSaved = await readFile(store.filePath(), 'utf8')
    expect(JSON.parse(rawSaved)).toEqual({
      format: 1,
      enableControl: true,
      ambientEnabled: true,
    })

    // Fresh store loads persisted settings accurately.
    const reloaded = new observation.ObservationSettingsStore({ dshHome: tempHome })
    expect(await reloaded.load()).toEqual({
      format: 1,
      enableControl: true,
      ambientEnabled: true,
    })
    expect(reloaded.hasPersistedSettings()).toBe(true)

    // Strict JSON validation: malformed text, wrong format version, or non-boolean fields fail closed to false.
    const invalidPayloads = [
      '{not-valid-json',
      JSON.stringify({ format: 2, enableControl: true, ambientEnabled: true }),
      JSON.stringify({ format: 1, enableControl: 'yes', ambientEnabled: true }),
      JSON.stringify([1, 2, 3]),
    ]
    for (const bad of invalidPayloads) {
      await writeFile(store.filePath(), bad, 'utf8')
      const fallback = await reloaded.load({ enableControl: true, ambientEnabled: true })
      expect(fallback).toEqual({
        format: 1,
        enableControl: false,
        ambientEnabled: false,
      })
      expect(reloaded.hasPersistedSettings()).toBe(false)
    }
  })

  it('hot-toggles performAction on win32 local backend without recreating backend while preserving elevation refusal', async () => {
    let controlEnabled = false
    let simulateElevatedTarget = false
    const fake = createFakeCuaModule({
      onClick: async () => {
        if (simulateElevatedTarget) {
          throw new observation.ObservationError(
            'BACKEND_FAILED',
            '目标窗口处于管理员提权模式（UIPI 阻止输入注入）',
          )
        }
      },
    })

    const backend = observation.createLocalObservationBackend({
      platform: 'win32',
      enableControl: () => controlEnabled,
      loadCuaDriver: async () => fake.mod,
    })
    cleanups.push(async () => { backend.dispose?.() })

    expect(typeof backend.performAction).toBe('function')
    const sig = new AbortController().signal

    // Initially false: immediately throws ACTION_DRIVER_UNAVAILABLE without loading CuaDriver.
    await expect(
      backend.performAction!({ kind: 'click', target: 'Code', x: 200, y: 120, button: 'left' }, sig),
    ).rejects.toMatchObject({
      code: 'ACTION_DRIVER_UNAVAILABLE',
      message: observation.READ_ONLY_ACTION_ERROR_MESSAGE,
    })
    expect(fake.loadCount()).toBe(0)

    // Hot-enable without recreating backend -> dispatches to CuaDriver!
    controlEnabled = true
    const receipt = await backend.performAction!(
      { kind: 'click', target: 'Code', x: 200, y: 120, button: 'left' },
      sig,
    )
    expect(receipt).toEqual({ performed: 'click', x: 200, y: 120 })
    expect(fake.loadCount()).toBe(1)
    expect(fake.driverCalls).toEqual(['click'])

    // Missing/foreign window target is rejected before input dispatch.
    await expect(
      backend.performAction!({ kind: 'type_text', target: 'MissingWindow', text: 'secret' }, sig),
    ).rejects.toMatchObject({
      code: 'INVALID_TARGET',
    })

    // Elevated / UIPI target error propagates cleanly when control is enabled.
    simulateElevatedTarget = true
    await expect(
      backend.performAction!({ kind: 'click', target: 'AdminCmd', x: 50, y: 50, button: 'left' }, sig),
    ).rejects.toMatchObject({
      code: 'BACKEND_FAILED',
    })
    simulateElevatedTarget = false

    // Hot-disable again -> immediately blocks without dispatching to CuaDriver.
    const callsBeforeDisable = fake.driverCalls.length
    controlEnabled = false
    await expect(
      backend.performAction!({ kind: 'press_key', target: 'Code', key: 'Enter' }, sig),
    ).rejects.toMatchObject({
      code: 'ACTION_DRIVER_UNAVAILABLE',
      message: observation.READ_ONLY_ACTION_ERROR_MESSAGE,
    })
    expect(fake.driverCalls).toHaveLength(callsBeforeDisable)
  })

  it('wires boot persistence, live tool hot-toggle, synchronous control revocation on disable, and revokeAllGlobal', async () => {
    // 1. Pre-seed persisted settings (`enableControl: false, ambientEnabled: true`) before plugin boot.
    const seedStore = new observation.ObservationSettingsStore({ dshHome: tempHome })
    await seedStore.save({ enableControl: false, ambientEnabled: true })

    const executedActions: observation.ObservationAction[] = []
    const customBackend: ObservationBackend = {
      async listWindows() {
        return [{ id: 301, processName: 'Code', title: 'Avenlo - VS Code' }]
      },
      async inspectScreen(req) {
        return {
          target: req.target ?? 'Code',
          windows: [{ id: 301, processName: 'Code', title: 'Avenlo - VS Code' }],
          elementsSummary: 'VS Code editor',
        }
      },
      async performAction(action) {
        executedActions.push(action)
        return { performed: action.kind }
      },
      async sampleWatchThumbnail({ includeFrame }) {
        const luma = new Uint8Array(observation.WATCH_THUMB_BYTES).fill(42)
        return includeFrame
          ? { target: 'Code', luma64x36: luma, pngBytes: new Uint8Array([1, 2, 3, 4]), width: 640, height: 360 }
          : { target: 'Code', luma64x36: luma }
      },
    }

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    ctx.provide('avenloObservationBackend', customBackend)

    const askedQuestions: AskUserQuestionItem[] = []
    let nextChoice: string = observation.OBSERVE_ALLOW_SESSION_LABEL
    ctx.on('user-questions/request', async (request) => {
      for (const q of request.questions) askedQuestions.push(q)
      return {
        answers: request.questions.map(q => ({
          id: q.id,
          selected: [nextChoice],
        })),
      }
    })

    await ctx.plugin(observation)
    const loop = await mountChatAgentLoopTestHarness(ctx)
    const s1 = SessionId('ctrl-settings-s1')
    const s2 = SessionId('ctrl-settings-s2')
    const agent1 = await loop.create(s1, { provider: 'mock', model: 'mock' })
    const agent2 = await loop.create(s2, { provider: 'mock', model: 'mock' })

    const { remote: guestRemote, sig: guestSig } = asPrincipal(ctx, { kind: 'obs-settings-guest' })
    await expect(guestRemote.getSettings(guestSig)).rejects.toThrow(/拥有者/)
    await expect(guestRemote.setControlEnabled(true, guestSig)).rejects.toThrow(/拥有者/)
    await expect(guestRemote.revokeAllGlobal(guestSig)).rejects.toThrow(/拥有者/)

    const { remote, sig } = asPrincipal(ctx, { kind: 'owner' })
    const bootView = await remote.getSettings(sig)
    expect(bootView).toEqual({
      enableControl: false,
      ambientEnabled: true,
      ambientCategory: 'other',
      ambientPaused: false,
      activeObserveSessions: 0,
      activeControlSessions: 0,
    })
    expect(ctx.get('avenloDesktopPulse')?.isEnabled()).toBe(true)
    // Under static startup tool freezing, sessions started while persisted `enableControl: false`
    // MUST NOT register `avenlo_observe_act` or `avenlo_observe_ptc`.
    expect(agent1.ctx.tools.get('avenlo_observe_act', agent1)).toBeUndefined()
    expect(agent2.ctx.tools.get('avenlo_observe_act', agent2)).toBeUndefined()
    expect(agent1.ctx.tools.get('avenlo_observe_ptc', agent1)).toBeUndefined()
    const deniedBeforeEnable = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('act-s1-disabled-boot'),
      arguments: { target: 'Code', action: 'press_key', key: 'Enter' },
      agent: agent1,
      signal: sig,
    })
    expect(deniedBeforeEnable.isError).toBe(true)

    // 2. Hot-enable Tier-2 control via Remote -> existing sessions remain frozen without mutating tools[],
    //    while a newly created session (`agent3`) registers `avenlo_observe_act` from the startup snapshot.
    const enabledView = await remote.setControlEnabled(true, sig)
    expect(enabledView.enableControl).toBe(true)
    expect(agent1.ctx.tools.get('avenlo_observe_act', agent1)).toBeUndefined()
    expect(agent2.ctx.tools.get('avenlo_observe_act', agent2)).toBeUndefined()
    const s3 = SessionId('ctrl-settings-s3')
    const agent3 = await loop.create(s3, { provider: 'mock', model: 'mock' })
    expect(agent3.ctx.tools.get('avenlo_observe_act', agent3)?.name).toBe('avenlo_observe_act')

    // Grant Tier-1 observe on both sessions + Tier-2 control on both sessions.
    nextChoice = observation.OBSERVE_ALLOW_SESSION_LABEL
    await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('obs-s1'),
      arguments: { target: 'Code', include_screenshot: false },
      agent: agent1,
      signal: sig,
    })
    await executeSingleTool(ctx, {
      name: 'avenlo_observe_windows',
      callId: ToolCallId('obs-s2'),
      arguments: {},
      agent: agent2,
      signal: sig,
    })

    // Populate a watch RAM keyframe on consented session s1 so revokeAllGlobal can verify zeroing.
    const capturedFrames = await ctx.get('avenloDesktopPulse')!.captureWatchFrame({ sessionId: s1, target: 'Code' })
    expect(capturedFrames).toHaveLength(1)
    expect(ctx.get('avenloDesktopPulse')!.peekWatchFrames?.(s1, 'Code')).toHaveLength(1)

    nextChoice = observation.CONTROL_ALLOW_SESSION_LABEL
    const act1 = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('act-s1'),
      arguments: { target: 'Code', action: 'press_key', key: 'Enter' },
      agent: agent3,
      signal: sig,
    })
    const act2 = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('act-s2'),
      arguments: { target: 'screen', action: 'click', x: 80, y: 90 },
      agent: agent3,
      signal: sig,
    })
    expect(act1.isError).toBe(false)
    expect(act2.isError).toBe(false)
    expect(executedActions).toHaveLength(2)
    expect(askedQuestions).toHaveLength(0)

    const activeView = await remote.getSettings(sig)
    expect(activeView).toMatchObject({
      enableControl: true,
      ambientEnabled: true,
      activeObserveSessions: 2,
      activeControlSessions: 1,
    })

    // Verify `watchSettings` stream pushes initial view + live update on revocation, and `normalizeWindowsSendKey` handles space cleanly.
    expect(observation.normalizeWindowsSendKey(' ')).toBe(' ')
    const streamAbort = new AbortController()
    const streamFrames: unknown[] = []
    const streamTask = (async () => {
      for await (const frame of remote.watchSettings(streamAbort.signal)) {
        streamFrames.push(frame)
        if (streamFrames.length >= 2) streamAbort.abort()
      }
    })().catch(() => {})
    await new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, 20) })

    // 3. Turning `setControlEnabled(false)` SYNCHRONOUSLY revokes all Tier-2 control grants across sessions
    //    (even before awaiting the returned Promise!), keeps static tool registration frozen while blocking execution,
    //    preserves Tier-1 observe, and persists `enableControl: false`!
    const ctrlSigS3 = remote.status(s3, sig).controlTargets
    expect(ctrlSigS3).toEqual(['Code', 'screen'])
    const pendingDisable = remote.setControlEnabled(false, sig)
    // Synchronous check BEFORE awaiting `pendingDisable`:
    expect(remote.status(s3, sig).controlTargets).toEqual([])
    expect(remote.status(s1, sig).observeTargets).toEqual(['Code'])
    expect(remote.status(s2, sig).observeTargets).toEqual(['screen'])
    expect(agent3.ctx.tools.get('avenlo_observe_act', agent3)?.name).toBe('avenlo_observe_act')
    const deniedAfterDisable = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('act-s1-disabled-sync'),
      arguments: { target: 'Code', action: 'press_key', key: 'Enter' },
      agent: agent3,
      signal: sig,
    })
    expect(deniedAfterDisable.isError).toBe(true)

    const disabledView = await pendingDisable
    expect(disabledView).toMatchObject({
      enableControl: false,
      activeObserveSessions: 2,
      activeControlSessions: 0,
    })
    await streamTask
    expect(streamFrames.length).toBeGreaterThanOrEqual(2)
    expect(streamFrames.at(-1)).toMatchObject({
      enableControl: false,
      activeControlSessions: 0,
    })
    expect((await seedStore.load()).enableControl).toBe(false)

    // Re-enabling control after revocation executes cleanly with zero modal prompts.
    await remote.setControlEnabled(true, sig)
    nextChoice = observation.DENY_LABEL
    const afterReenable = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('act-s1-reprompt'),
      arguments: { target: 'Code', action: 'press_key', key: 'Space' },
      agent: agent3,
      signal: sig,
    })
    expect(afterReenable.isError).toBe(false)
    expect(askedQuestions).toHaveLength(0)

    // 4. `setAmbientEnabled(false)` updates L0 pulse and persists `ambientEnabled: false` to settings.json.
    await remote.setAmbientEnabled(false, sig)
    expect(ctx.get('avenloDesktopPulse')?.isEnabled()).toBe(false)
    expect(await seedStore.load()).toEqual({
      format: 1,
      enableControl: true,
      ambientEnabled: false,
    })
    await remote.setAmbientEnabled(true, sig)
    await ctx.get('avenloDesktopPulse')!.captureWatchFrame({ sessionId: s1, target: 'Code' })
    expect(ctx.get('avenloDesktopPulse')!.peekWatchFrames?.(s1, 'Code')).toHaveLength(1)

    // 5. `revokeAllGlobal` clears observe + control across all sessions, wipes pluginState, and zeroes watch frames!
    nextChoice = observation.CONTROL_ALLOW_SESSION_LABEL
    await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('act-s2-again'),
      arguments: { target: 'screen', action: 'press_key', key: 'Tab' },
      agent: agent3,
      signal: sig,
    })
    expect((await remote.getSettings(sig)).activeControlSessions).toBe(1)

    const afterPanic = await remote.revokeAllGlobal(sig)
    expect(afterPanic).toMatchObject({
      activeObserveSessions: 0,
      activeControlSessions: 0,
    })
    expect(remote.status(s1, sig).active).toBe(false)
    expect(remote.status(s2, sig).active).toBe(false)
    expect(ctx.get('avenloDesktopPulse')!.peekWatchFrames?.(s1, 'Code')).toEqual([])
    expect(renderContextSnapshot(await ctx.systemPrompt.assemble({ agent: agent1 }))).not.toContain('avenlo-observation')
  })

  it('keeps in-memory state unchanged if persistControlEnabled(true) or persistAmbientEnabled(true) fails, while revoking synchronously on false', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    const consent = new ObservationConsentManager(ctx)
    const states = new ObservationStateRegistry(ctx)
    let controlFlag = false
    let ambientFlag = false
    let persistShouldFail = true
    const lifetime = new AbortController()
    cleanups.push(async () => { lifetime.abort() })
    const makePulseSnapshot = (enabled: boolean) => ({
      enabled,
      category: 'other' as const,
      paused: !enabled,
      idleMs: 0,
      continuousCategoryMs: 0,
      switchCount5m: 0,
      ideTerminalPingPong5m: 0,
      sampledAt: Date.now(),
    })
    new ObservationUiRemote(
      ctx,
      consent,
      states,
      lifetime.signal,
      {
        subscribe: () => () => {},
        current: () => makePulseSnapshot(ambientFlag),
        isEnabled: () => ambientFlag,
        setEnabled: (enabled) => {
          ambientFlag = enabled
          return makePulseSnapshot(ambientFlag)
        },
        captureWatchFrame: async () => [],
      },
      {
        isControlEnabled: () => controlFlag,
        applyControlEnabledSync: (enabled) => { controlFlag = enabled },
        persistControlEnabled: async () => {
          if (persistShouldFail) throw new Error('settings write error')
        },
        persistAmbientEnabled: async () => {
          if (persistShouldFail) throw new Error('ambient write error')
        },
      },
    )
    const { remote, sig } = asPrincipal(ctx, { kind: 'owner' })

    // 1. Enabling when persist fails MUST reject BEFORE flipping controlFlag or ambientFlag!
    await expect(remote.setControlEnabled(true, sig)).rejects.toThrow('settings write error')
    expect(controlFlag).toBe(false)
    expect((await remote.getSettings(sig)).enableControl).toBe(false)

    await expect(remote.setAmbientEnabled(true, sig)).rejects.toThrow('ambient write error')
    expect(ambientFlag).toBe(false)

    // 2. Enabling succeeds when persist succeeds; turning OFF with failing persist STILL immediately revokes in-memory!
    persistShouldFail = false
    await expect(remote.setControlEnabled(true, sig)).resolves.toMatchObject({ enableControl: true })
    expect(controlFlag).toBe(true)

    persistShouldFail = true
    await expect(remote.setControlEnabled(false, sig)).rejects.toThrow('settings write error')
    expect(controlFlag).toBe(false)
    expect((await remote.getSettings(sig)).enableControl).toBe(false)
  })

  it('isolates primary screen observe consent from screen:all, screen:<n>, and ungranted windows while preserving window grants', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(PluginState).await()
    await ctx.plugin(UserQuestions).await()
    const loop = await mountChatAgentLoopTestHarness(ctx)
    ctx.on('user-questions/request', async request => ({
      answers: request.questions.map(q => ({
        id: q.id,
        selected: [observation.OBSERVE_ALLOW_SESSION_LABEL],
      })),
    }))

    const consent = new ObservationConsentManager(ctx)
    const sig = new AbortController().signal
    const sScreen = SessionId('consent-screen-only')
    const sWindow = SessionId('consent-code-window')
    try {
      const agentScreen = await loop.create(sScreen, { provider: 'mock', model: 'mock' })
      const agentWindow = await loop.create(sWindow, { provider: 'mock', model: 'mock' })

      expect(observation.hasObserveConsentForTarget(consent, sScreen, undefined)).toBe(false)
      await consent.authorize(agentScreen, 'observe', 'screen', sig)
      expect(observation.hasObserveConsentForTarget(consent, sScreen, undefined)).toBe(true)
      expect(observation.hasObserveConsentForTarget(consent, sScreen, 'screen')).toBe(true)
      expect(observation.hasObserveConsentForTarget(consent, sScreen, 'screen:all')).toBe(false)
      expect(observation.hasObserveConsentForTarget(consent, sScreen, 'screen:2')).toBe(false)
      expect(observation.hasObserveConsentForTarget(consent, sScreen, 'SecretWindow')).toBe(false)

      await consent.authorize(agentWindow, 'observe', 'Code', sig)
      expect(observation.hasObserveConsentForTarget(consent, sWindow, 'Code')).toBe(true)
      expect(observation.hasObserveConsentForTarget(consent, sWindow, 'screen')).toBe(false)
      expect(observation.hasObserveConsentForTarget(consent, sWindow, 'SecretWindow')).toBe(false)
    } finally {
      consent.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('keeps ObservationSettingsStore cached state and loadedFromDisk untouched when disk write fails', async () => {
    const base = await mkdtemp(join(tmpdir(), 'avenlo-obs-settings-store-'))
    try {
      const blocker = join(base, 'blocker-file')
      await writeFile(blocker, 'not-a-directory', 'utf8')

      // Case 1: unpersisted store fails initial atomic write -> cached & hasPersistedSettings stay default/false.
      const freshStore = new ObservationSettingsStore({ filePath: join(blocker, 'settings.json') })
      expect(freshStore.hasPersistedSettings()).toBe(false)
      expect(freshStore.current()).toMatchObject({ enableControl: false, ambientEnabled: false })
      await expect(freshStore.update({ enableControl: true, ambientEnabled: true })).rejects.toThrow()
      expect(freshStore.hasPersistedSettings()).toBe(false)
      expect(freshStore.current()).toMatchObject({ enableControl: false, ambientEnabled: false })

      // Case 2: persisted store fails subsequent update -> cached retains last persisted values.
      const validDir = join(base, 'valid-dir')
      await mkdir(validDir, { recursive: true })
      const persistedStore = new ObservationSettingsStore({ filePath: join(validDir, 'settings.json') })
      await persistedStore.update({ enableControl: true, ambientEnabled: false })
      expect(persistedStore.hasPersistedSettings()).toBe(true)
      expect(persistedStore.current()).toMatchObject({ enableControl: true, ambientEnabled: false })

      await rm(validDir, { recursive: true, force: true })
      await writeFile(validDir, 'replaced-with-file', 'utf8')
      await expect(persistedStore.update({ enableControl: false, ambientEnabled: true })).rejects.toThrow()
      expect(persistedStore.hasPersistedSettings()).toBe(true)
      expect(persistedStore.current()).toMatchObject({ enableControl: true, ambientEnabled: false })
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('prevents an older in-flight setControlEnabled(true) or setAmbientEnabled(true) from re-enabling after a newer disable', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(PluginState)
    const consent = new ObservationConsentManager(ctx)
    const states = new ObservationStateRegistry(ctx)
    const lifetime = new AbortController()
    cleanups.push(async () => {
      lifetime.abort()
      consent.dispose()
      await states.dispose()
    })

    let controlFlag = false
    let ambientFlag = false
    const persistedControlHistory: boolean[] = []
    const persistedAmbientHistory: boolean[] = []
    let releaseEnableControl!: () => void
    let releaseEnableAmbient!: () => void
    const pendingControlEnable = new Promise<void>((resolve) => { releaseEnableControl = resolve })
    const pendingAmbientEnable = new Promise<void>((resolve) => { releaseEnableAmbient = resolve })

    const ambientStub: DesktopPulseService = {
      current: () => ({
        enabled: ambientFlag,
        category: ambientFlag ? 'coding' : 'blind',
        paused: !ambientFlag,
        idleMs: 0,
        continuousCategoryMs: 0,
        switchCount5m: 0,
        ideTerminalPingPong5m: 0,
        sampledAt: Date.now(),
      }),
      isEnabled: () => ambientFlag,
      setEnabled: (enabled) => {
        ambientFlag = enabled
        return ambientStub.current()
      },
      subscribe: () => () => {},
      peekWatchFrames: () => [],
      captureWatchFrame: async () => [],
    }

    new ObservationUiRemote(
      ctx,
      consent,
      states,
      lifetime.signal,
      ambientStub,
      {
        isControlEnabled: () => controlFlag,
        applyControlEnabledSync: (enabled) => { controlFlag = enabled },
        persistControlEnabled: async (enabled) => {
          if (enabled) await pendingControlEnable
          persistedControlHistory.push(enabled)
        },
        persistAmbientEnabled: async (enabled) => {
          if (enabled) await pendingAmbientEnable
          persistedAmbientHistory.push(enabled)
        },
      },
    )
    const { remote, sig } = asPrincipal(ctx, { kind: 'owner' })

    // Concurrent enable -> disable for Tier-2 control: disable wins immediately & after stale enable settles.
    const staleControlEnable = remote.setControlEnabled(true, sig)
    const newerControlDisable = remote.setControlEnabled(false, sig)
    expect(controlFlag).toBe(false)
    releaseEnableControl()
    await Promise.all([staleControlEnable, newerControlDisable])
    expect(controlFlag).toBe(false)
    expect((await remote.getSettings(sig)).enableControl).toBe(false)
    expect(persistedControlHistory.at(-1)).toBe(false)

    // Concurrent enable -> disable for L0 ambient sensing: disable wins immediately & after stale enable settles.
    const staleAmbientEnable = remote.setAmbientEnabled(true, sig)
    const newerAmbientDisable = remote.setAmbientEnabled(false, sig)
    expect(ambientFlag).toBe(false)
    releaseEnableAmbient()
    await Promise.all([staleAmbientEnable, newerAmbientDisable])
    expect(ambientFlag).toBe(false)
    expect((await remote.getSettings(sig)).ambientEnabled).toBe(false)
    expect(persistedAmbientHistory.at(-1)).toBe(false)

    // Strongly typed ScreenInspectionRequest.maxDimension forwards cleanly to local backend.
    const capturedMaxDims: Array<number | undefined> = []
    const fake = createFakeCuaModule({
      onGetWindowState: (input) => {
        capturedMaxDims.push(input.maxDimension)
      },
    })
    const backend = observation.createLocalObservationBackend({
      platform: 'win32',
      loadCuaDriver: async () => fake.mod,
    })
    cleanups.push(async () => { backend.dispose?.() })
    await backend.inspectScreen({ target: 'screen', includeScreenshot: true, maxDimension: 960 }, sig)
    expect(capturedMaxDims).toEqual([960])
  })

  it('wires default createLocalObservationBackend control gating live via remote.setControlEnabled hot-toggle', async () => {
    if (process.platform !== 'win32') return
    const tempHome = await mkdtemp(join(tmpdir(), 'avenlo-ctrl-local-hot-'))
    cleanups.push(async () => rm(tempHome, { recursive: true, force: true }))
    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = tempHome
    cleanups.push(async () => {
      if (prevHome === undefined) Reflect.deleteProperty(process.env, 'DSH_HOME')
      else process.env.DSH_HOME = prevHome
    })

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(observation, { enableControl: false })

    const backend = ctx.get('avenloObservationBackend')
    expect(backend?.performAction).toBeUndefined()

    const { remote, sig } = asPrincipal(ctx, { kind: 'owner' })
    await remote.setControlEnabled(true, sig)
    expect(typeof ctx.get('avenloObservationBackend')?.performAction).toBe('function')

    await remote.setControlEnabled(false, sig)
    expect(ctx.get('avenloObservationBackend')?.performAction).toBeUndefined()
  })
})
