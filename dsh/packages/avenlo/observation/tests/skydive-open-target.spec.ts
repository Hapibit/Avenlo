import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLocalObservationBackend } from '../src/backend.ts'
import type { CuaWorkerClient } from '../src/backend-cua-worker.ts'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import { ObservationConsentManager } from '../src/consent.ts'
import { createCuaWorkerDispatcher } from '../src/cua-worker-entry.ts'
import { InFlightControlRedirector } from '../src/in-flight-redirect.ts'
import { SkydiveCapabilityService } from '../src/skydive-capability.ts'
import { FastInputDispatcher } from '../src/skydive-fast-input.ts'
import { SkydiveInputVerificationService } from '../src/skydive-input-verify.ts'
import { normalizeTargetName, runSkydiveNamedTarget, type SkydiveNamedTargetDeps } from '../src/skydive-open-target.ts'
import type { SkydiveThreePlaneRuntime } from '../src/skydive-three-plane.ts'
import { SkydiveTraceWriter } from '../src/skydive-trace.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { ObservationGuardStore } from '../src/tools-verify.ts'
import type { ObservationAtomicAction, ObservedWindow, UiElementNode } from '../src/types.ts'
import { isGlobalShellHotkey } from '../src/win32-focus.ts'

afterEach(() => {
  vi.useRealTimers()
})

function makeNode(overrides: Partial<UiElementNode> & { readonly id: string; readonly name: string }): UiElementNode {
  const bounds = overrides.bounds ?? { x: 100, y: 200, w: 80, h: 40 }
  return {
    role: 'Button',
    bounds,
    center: { x: Math.round(bounds.x + bounds.w / 2), y: Math.round(bounds.y + bounds.h / 2) },
    enabled: true,
    ...overrides,
  }
}

function makeFixture(options: {
  readonly windowsSequence?: readonly (readonly ObservedWindow[])[]
  readonly treeSequence?: readonly (readonly UiElementNode[])[]
  readonly bringToFrontOk?: boolean
  readonly isPaused?: boolean | (() => boolean)
  readonly capExpiresAt?: number
  readonly capMissing?: boolean
  readonly dispatchResults?: ReadonlyArray<
    | { readonly status: 'input_ack' }
    | { readonly status: 'fast_path_unavailable'; readonly reason: string }
    | { readonly status: 'failed'; readonly reason: string; readonly preInputFailed?: true }
  >
} = {}) {
  const actions: ObservationAtomicAction[] = []
  const bringToFrontCalls: Array<{ readonly pid: number; readonly windowId: string }> = []
  let winIdx = 0
  let treeIdx = 0
  let dispatchIdx = 0
  const ctrl = new AbortController()
  const traceEvents: unknown[] = []
  const trace = new SkydiveTraceWriter({ onDebug: (ev) => { traceEvents.push(ev) } })
  const fakeCap = {
    leaseId: 'lease-1',
    targetLabel: 'screen',
    targetKey: 'screen',
    target: { pid: 0 },
    perceptionGeneration: 1,
    securityGeneration: 1,
    expiresAt: options.capExpiresAt ?? Date.now() + 30_000,
  }
  const dispatchFast = vi.fn(async (env: { readonly action: ObservationAtomicAction }) => {
    actions.push(env.action)
    const scripted = options.dispatchResults?.[dispatchIdx]
    dispatchIdx += 1
    if (scripted?.status === 'fast_path_unavailable') {
      return {
        status: 'fast_path_unavailable' as const,
        requestId: 'req-1',
        leaseId: 'lease-1',
        reason: scripted.reason,
        timings: { fast_dispatch_received_at: 1, capability_check_start_at: 1, capability_check_end_at: 2 },
      }
    }
    if (scripted?.status === 'failed') {
      return {
        status: 'failed' as const,
        requestId: 'req-1',
        leaseId: 'lease-1',
        reason: scripted.reason,
        ...(scripted.preInputFailed ? { preInputFailed: true as const } : {}),
        timings: { fast_dispatch_received_at: 1, capability_check_start_at: 1, capability_check_end_at: 2 },
      }
    }
    return {
      status: 'input_ack' as const,
      requestId: 'req-1',
      leaseId: 'lease-1',
      performed: env.action.kind,
      deliveredAt: 10,
      verified: false,
      timings: { fast_dispatch_received_at: 1, native_dispatch_start_at: 2, native_input_ack_at: 10 },
    }
  })
  const getCap = vi.fn(() => (options.capMissing ? undefined : fakeCap))
  const prepareCap = vi.fn(() => (options.capMissing ? undefined : fakeCap))
  const preparePointVerified = vi.fn(async () => ({ ok: true as const, capability: fakeCap }))
  const threePlane = {
    capabilities: {
      get: getCap,
      prepare: prepareCap,
      preparePointVerified,
    },
    fastInput: { dispatchFast },
  } as unknown as SkydiveThreePlaneRuntime

  const backend = {
    listWindows: vi.fn(async () => {
      const seq = options.windowsSequence ?? [[]]
      const cur = seq[Math.min(winIdx, seq.length - 1)] ?? []
      winIdx += 1
      return [...cur]
    }),
    inspectScreen: vi.fn(async () => {
      const seq = options.treeSequence ?? [[]]
      const elements = seq[Math.min(treeIdx, seq.length - 1)] ?? []
      treeIdx += 1
      return {
        target: 'screen',
        uiTree: {
          windowTitle: 'Desktop',
          processName: 'explorer.exe',
          pid: 1,
          windowId: '10',
          coordinateSpace: 'screen' as const,
          truncated: false,
          visitedCount: elements.length,
          elapsedMs: 5,
          elements,
        },
      }
    }),
    bringToFront: vi.fn(async (win: { readonly pid: number; readonly windowId: string }) => {
      bringToFrontCalls.push(win)
      return options.bringToFrontOk ?? true
    }),
    performExtendedAction: Object.assign(vi.fn(async () => ({ performed: 'click' })), { verifiedPointer: true }),
  }

  const deps: SkydiveNamedTargetDeps = {
    threePlane,
    consent: {
      getControlSignal: () => ctrl.signal,
      hasSessionGrant: () => true,
      grantTarget: vi.fn(() => true),
    },
    resolveBackend: () => backend,
    trace,
    getCaptureStore: () => undefined,
    isPaused: () => (typeof options.isPaused === 'function' ? options.isPaused() : options.isPaused === true),
  }
  return { deps, actions, bringToFrontCalls, dispatchFast, backend, getCap, prepareCap, preparePointVerified }
}

describe('skydive-open-target', () => {
  it('brings running alias app window to front with zero input dispatches', async () => {
    vi.useFakeTimers()
    const chromeBg: ObservedWindow = { id: 100, processName: 'chrome.exe', title: 'New Tab', windowId: '500', isForeground: false }
    const chromeFg: ObservedWindow = { ...chromeBg, isForeground: true }
    const fx = makeFixture({ windowsSequence: [[chromeBg], [chromeFg]] })

    const promise = runSkydiveNamedTarget(fx.deps, SessionId('s1'), { kind: 'open', name: '谷歌浏览器' })
    await vi.runAllTimersAsync()
    const res = await promise

    expect(res).toEqual({ handled: true })
    expect(fx.bringToFrontCalls).toEqual([{ pid: 100, windowId: '500' }])
    expect(fx.actions).toHaveLength(0)
  })

  it('clicks a strictly unique current-screen element at its physical center', async () => {
    const btn = makeNode({ id: 'e3', name: '确认', bounds: { x: 400, y: 300, w: 100, h: 40 } })
    const fx = makeFixture({ treeSequence: [[btn]] })

    const res = await runSkydiveNamedTarget(fx.deps, SessionId('s1'), { kind: 'click', name: '确认' })

    expect(res).toMatchObject({ handled: true })
    expect(fx.actions).toEqual([{ kind: 'click', target: 'screen', x: 450, y: 320, button: 'left', coordinateSpace: 'screen' }])
  })

  it('returns target_ambiguous with zero dispatches when multiple elements match', async () => {
    const b1 = makeNode({ id: 'e1', name: '确认' })
    const b2 = makeNode({ id: 'e2', name: '确认', bounds: { x: 300, y: 200, w: 80, h: 40 } })
    const fx = makeFixture({ treeSequence: [[b1, b2]] })

    const res = await runSkydiveNamedTarget(fx.deps, SessionId('s1'), { kind: 'click', name: '确认' })

    expect(res).toEqual({ handled: false, reason: 'target_ambiguous' })
    expect(fx.actions).toHaveLength(0)
  })

  it('returns target_not_found with zero dispatches for unknown non-alias names', async () => {
    const fx = makeFixture({ treeSequence: [[makeNode({ id: 'e1', name: '取消' })]] })

    const res = await runSkydiveNamedTarget(fx.deps, SessionId('s1'), { kind: 'click', name: '不存在按钮' })

    expect(res).toEqual({ handled: false, reason: 'target_not_found' })
    expect(fx.actions).toHaveLength(0)
  })

  it('minimizes via Win+D, double-clicks desktop ListItem icon, and confirms foreground arrival', async () => {
    vi.useFakeTimers()
    const antigravity: ObservedWindow = { id: 200, processName: 'Antigravity.exe', title: 'Workspace', windowId: '600', isForeground: true }
    const chromeFg: ObservedWindow = { id: 300, processName: 'chrome.exe', title: 'Google Chrome', windowId: '700', isForeground: true }
    const desktopIcon = makeNode({ id: 'e5', role: 'ListItem', name: 'Google Chrome', bounds: { x: 20, y: 400, w: 72, h: 80 } })
    const fx = makeFixture({
      windowsSequence: [[antigravity], [antigravity], [chromeFg]],
      treeSequence: [[], [desktopIcon]],
    })

    const promise = runSkydiveNamedTarget(fx.deps, SessionId('s1'), { kind: 'open', name: '谷歌浏览器' })
    await vi.runAllTimersAsync()
    const res = await promise

    expect(res).toEqual({ handled: true })
    expect(fx.actions.map(a => a.kind)).toEqual(['hotkey', 'double_click'])
    expect(fx.actions[0]).toEqual({ kind: 'hotkey', target: 'screen', keys: ['Win', 'd'] })
    expect(fx.actions[1]).toEqual({ kind: 'double_click', target: 'screen', x: 56, y: 440, button: 'left', coordinateSpace: 'screen' })
  })

  it('falls back to Start menu search after verifying Start foreground and returns unconfirmed_input if target never appears', async () => {
    vi.useFakeTimers()
    const other: ObservedWindow = { id: 200, processName: 'Antigravity.exe', title: 'Workspace', windowId: '600', isForeground: true }
    const startMenu: ObservedWindow = { id: 210, processName: 'SearchHost.exe', title: 'Search', windowId: '610', isForeground: true }
    const fx = makeFixture({
      windowsSequence: [[other], [other], [startMenu], [startMenu], [other]],
      treeSequence: [[], []],
    })

    const promise = runSkydiveNamedTarget(fx.deps, SessionId('s1'), { kind: 'open', name: 'chrome' })
    await vi.runAllTimersAsync()
    const res = await promise

    expect(res).toEqual({ handled: false, reason: 'unconfirmed_input' })
    expect(fx.actions).toEqual([
      { kind: 'hotkey', target: 'screen', keys: ['Win', 'd'] },
      { kind: 'hotkey', target: 'screen', keys: ['Win'] },
      { kind: 'type_text', target: 'screen', text: 'chrome' },
      { kind: 'press_key', target: 'screen', key: 'Enter' },
    ])
  })

  it('never matches password or disabled elements', async () => {
    const pwd = makeNode({ id: 'e1', name: '确认', isPassword: true })
    const dis = makeNode({ id: 'e2', name: '确认', enabled: false })
    const fx = makeFixture({ treeSequence: [[pwd, dis]] })

    const res = await runSkydiveNamedTarget(fx.deps, SessionId('s1'), { kind: 'click', name: '确认' })

    expect(res).toEqual({ handled: false, reason: 'target_not_found' })
    expect(fx.actions).toHaveLength(0)
  })

  it('runs real FastInputDispatcher + createLocalObservationBackend validation for all named-target actions', async () => {
    const sid = SessionId('real-dispatch-s1')
    const ctx = new Context()
    const states = new ObservationStateRegistry(ctx)
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const redirector = new InFlightControlRedirector()
    const consent = new ObservationConsentManager(ctx, { canControl: () => true })
    consent.grantTarget(sid, 'control', 'screen')

    let winIdx = 0
    let treeIdx = 0
    const actCalls: Array<Readonly<Record<string, unknown>>> = []
    const antigravity = {
      windowId: '600', pid: 200, appName: 'Antigravity', exePath: '', title: 'Workspace', isForeground: true,
    }
    const searchHost = {
      windowId: '610', pid: 210, appName: 'SearchHost', exePath: '', title: 'Search', isForeground: true,
    }
    const chromeWin = {
      windowId: '700', pid: 300, appName: 'chrome', exePath: '', title: 'New Tab', isForeground: true,
    }
    let winSeq: ReadonlyArray<ReadonlyArray<typeof antigravity>> = [[antigravity]]
    let treeSeq: ReadonlyArray<ReadonlyArray<{
      elementIndex: string
      role: string
      label: string
      frame: { x: number; y: number; width: number; height: number }
      enabled: boolean
    }>> = [
      [{ elementIndex: '0', role: 'Button', label: '确认', frame: { x: 100, y: 120, width: 80, height: 36 }, enabled: true }],
    ]
    const fakeWorker = {
      listWindows: vi.fn(async () => {
        const cur = winSeq[Math.min(winIdx, winSeq.length - 1)] ?? []
        winIdx += 1
        return { windows: cur.map(w => ({ ...w, bounds: { x: 0, y: 0, width: 1280, height: 720 }, isOnScreen: true })) }
      }),
      getWindowState: vi.fn(async () => {
        const cur = treeSeq[Math.min(treeIdx, treeSeq.length - 1)] ?? []
        treeIdx += 1
        return {
          pid: 200, windowId: '600', appName: 'Antigravity', windowTitle: 'Workspace',
          truncated: false, elementsComplete: true, elements: [...cur],
          windowBounds: { x: 0, y: 0, width: 1280, height: 720 }, images: [],
        }
      }),
      act: vi.fn(async (params: Readonly<Record<string, unknown>>) => {
        actCalls.push(params)
        return { performed: String(params.kind), fastKeyboard: true, fastMouse: true }
      }),
      dispose: vi.fn(() => {}),
    } as unknown as CuaWorkerClient

    const backend = createLocalObservationBackend({ platform: 'win32', enableControl: true, workerClient: fakeWorker })
    const capabilities = new SkydiveCapabilityService({
      consent, states,
      getCaptureStore: () => captureStore,
      getGuardStore: () => guardStore,
      resolveBackend: () => backend,
      getTakeoverLease: () => ({ leaseId: 'lease-real', armed: true, required: true, listenersConnected: true }),
      isHeld: () => false,
      isUnavailable: () => false,
      skipSecurityUiCoverage: true,
      signal: new AbortController().signal,
    })
    const verification = new SkydiveInputVerificationService({
      ctx, resolveBackend: () => backend, getCaptureStore: () => captureStore, getGuardStore: () => guardStore,
    })
    const fastInput = new FastInputDispatcher({
      capabilities, verification, consent, redirector,
      getCaptureStore: () => captureStore,
      getGuardStore: () => guardStore,
      resolveBackend: () => backend,
      isHeld: () => false,
      isUnavailable: () => false,
      platform: 'win32',
    })
    const deps: SkydiveNamedTargetDeps = {
      threePlane: { capabilities, verification, fastInput } as unknown as SkydiveThreePlaneRuntime,
      consent,
      resolveBackend: () => backend,
      trace: new SkydiveTraceWriter({}),
      getCaptureStore: () => captureStore,
    }
    vi.useFakeTimers()
    try {
      // 1. click -> real precondition check + worker act
      expect(await runSkydiveNamedTarget(deps, sid, { kind: 'click', name: '确认' })).toEqual({ handled: true, fastKeyboard: true })
      // 2. O3 Win+D -> O4 hotkey(['Win']) -> type_text -> press_key('Enter')
      winIdx = 0
      treeIdx = 0
      winSeq = [
        [antigravity], [antigravity], [antigravity], [antigravity], [searchHost], [searchHost], [chromeWin],
      ]
      treeSeq = [[], []]
      const o4Promise = runSkydiveNamedTarget(deps, sid, { kind: 'open', name: 'chrome' })
      await vi.runAllTimersAsync()
      expect(await o4Promise).toEqual({ handled: true })
      // 3. O3 Win+D -> double_click desktop icon
      winIdx = 0
      treeIdx = 0
      winSeq = [[antigravity], [antigravity], [antigravity], [antigravity], [chromeWin]]
      treeSeq = [
        [],
        [{ elementIndex: '0', role: 'ListItem', label: 'Google Chrome', frame: { x: 20, y: 400, width: 72, height: 80 }, enabled: true }],
      ]
      const o3Promise = runSkydiveNamedTarget(deps, sid, { kind: 'open', name: 'chrome' })
      await vi.runAllTimersAsync()
      expect(await o3Promise).toEqual({ handled: true })
      expect(actCalls.map(c => c.kind)).toEqual([
        'click', 'hotkey', 'hotkey', 'type_text', 'press_key', 'hotkey', 'double_click',
      ])
      expect(actCalls[1]?.keys).toEqual(['Win', 'd'])
      expect(actCalls[2]?.keys).toEqual(['Win'])
      expect(actCalls[3]?.text).toBe('chrome')
      expect(actCalls[4]?.key).toBe('Enter')
    } finally {
      fastInput.dispose()
      verification.dispose()
      capabilities.dispose()
      redirector.dispose()
      consent.dispose()
      await states.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('never returns a delegable reason once OS input was sent (Win+D -> ambiguous / capability_expired)', async () => {
    vi.useFakeTimers()
    const other: ObservedWindow = { id: 200, processName: 'Antigravity.exe', title: 'Workspace', windowId: '600', isForeground: true }
    const icon1 = makeNode({ id: 'e1', role: 'ListItem', name: 'Google Chrome' })
    const icon2 = makeNode({ id: 'e2', role: 'ListItem', name: 'Chrome', bounds: { x: 200, y: 200, w: 72, h: 80 } })
    const fxAmbig = makeFixture({ windowsSequence: [[other]], treeSequence: [[], [icon1, icon2]] })
    const p1 = runSkydiveNamedTarget(fxAmbig.deps, SessionId('s1'), { kind: 'open', name: 'chrome' })
    await vi.runAllTimersAsync()
    expect(await p1).toEqual({ handled: false, reason: 'unconfirmed_input' })

    const startMenu: ObservedWindow = { id: 210, processName: 'SearchHost.exe', title: 'Search', windowId: '610', isForeground: true }
    const fxExp = makeFixture({
      windowsSequence: [[other], [other], [startMenu]],
      treeSequence: [[], []],
      dispatchResults: [{ status: 'input_ack' }, { status: 'fast_path_unavailable', reason: 'capability_expired' }],
    })
    const p2 = runSkydiveNamedTarget(fxExp.deps, SessionId('s1'), { kind: 'open', name: 'chrome' })
    await vi.runAllTimersAsync()
    expect(await p2).toEqual({ handled: false, reason: 'unconfirmed_input' })
  })

  it('passes pointer coordinates to preparePointVerified on cold start and refreshes expiring capabilities', async () => {
    const btn = makeNode({ id: 'e3', name: '确认', bounds: { x: 400, y: 300, w: 100, h: 40 } })
    const fxCold = makeFixture({ treeSequence: [[btn]], capMissing: true })
    await runSkydiveNamedTarget(fxCold.deps, SessionId('s1'), { kind: 'click', name: '确认' })
    expect(fxCold.preparePointVerified).toHaveBeenCalledWith(
      SessionId('s1'),
      { targetLabel: 'screen', actionKind: 'click', point: { x: 450, y: 320 } },
      expect.any(AbortSignal),
    )

    const fxExp = makeFixture({ treeSequence: [[btn]], capExpiresAt: Date.now() + 500 })
    expect(await runSkydiveNamedTarget(fxExp.deps, SessionId('s1'), { kind: 'click', name: '确认' })).toMatchObject({ handled: true })
    expect(fxExp.prepareCap).toHaveBeenCalledWith(SessionId('s1'), { targetLabel: 'screen' })
  })

  it('aborts mid-sleep on interrupt or pause->resume without sending trailing keys and cleans up plan', async () => {
    vi.useFakeTimers()
    const other: ObservedWindow = { id: 200, processName: 'Antigravity.exe', title: 'Workspace', windowId: '600', isForeground: true }
    const startMenu: ObservedWindow = { id: 210, processName: 'SearchHost.exe', title: 'Search', windowId: '610', isForeground: true }

    let fireInterrupt: (() => void) | undefined
    const unsubscribe = vi.fn()
    const planDone = vi.fn()
    const planCtrl = new AbortController()
    const fxInt = makeFixture({ windowsSequence: [[other], [other], [startMenu], [startMenu]], treeSequence: [[], []] })
    const depsInt: SkydiveNamedTargetDeps = {
      ...fxInt.deps,
      beginPlan: () => ({ signal: planCtrl.signal, done: planDone }),
      subscribeInterrupt: (_sid, listener) => {
        fireInterrupt = listener
        return unsubscribe
      },
    }
    const pInt = runSkydiveNamedTarget(depsInt, SessionId('s1'), { kind: 'open', name: 'chrome' })
    await vi.advanceTimersByTimeAsync(350)
    fireInterrupt?.()
    await vi.runAllTimersAsync()
    expect(await pInt).toEqual({ handled: false, reason: 'control_stopped' })
    expect(fxInt.actions.some(a => a.kind === 'press_key' && a.key === 'Enter')).toBe(false)
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(planDone).toHaveBeenCalledTimes(1)

    let paused = false
    const fxPause = makeFixture({
      windowsSequence: [[other], [other], [startMenu], [startMenu]],
      treeSequence: [[], []],
      isPaused: () => paused,
    })
    const pPause = runSkydiveNamedTarget(fxPause.deps, SessionId('s1'), { kind: 'open', name: 'chrome' })
    await vi.advanceTimersByTimeAsync(250)
    paused = true
    await vi.advanceTimersByTimeAsync(100)
    paused = false
    await vi.runAllTimersAsync()
    expect(await pPause).toEqual({ handled: false, reason: 'control_stopped' })
    expect(fxPause.actions.some(a => a.kind === 'press_key' && a.key === 'Enter')).toBe(false)
  })

  it('retries bringToFront once and returns unconfirmed_input without spawning a duplicate instance', async () => {
    vi.useFakeTimers()
    const chromeBg: ObservedWindow = { id: 100, processName: 'chrome.exe', title: 'New Tab', windowId: '500', isForeground: false }
    const fx = makeFixture({ windowsSequence: [[chromeBg]], bringToFrontOk: false })

    const promise = runSkydiveNamedTarget(fx.deps, SessionId('s1'), { kind: 'open', name: '谷歌浏览器' })
    await vi.runAllTimersAsync()
    const res = await promise

    expect(res).toEqual({ handled: false, reason: 'unconfirmed_input' })
    expect(fx.bringToFrontCalls).toHaveLength(2)
    expect(fx.actions).toHaveLength(0)
  })

  it('aborts O4 when Start never gains foreground or loses focus before Enter', async () => {
    vi.useFakeTimers()
    const other: ObservedWindow = { id: 200, processName: 'Antigravity.exe', title: 'Workspace', windowId: '600', isForeground: true }
    const startMenu: ObservedWindow = { id: 210, processName: 'SearchHost.exe', title: 'Search', windowId: '610', isForeground: true }

    const fxNoStart = makeFixture({ windowsSequence: [[other]], treeSequence: [[], []] })
    const p1 = runSkydiveNamedTarget(fxNoStart.deps, SessionId('s1'), { kind: 'open', name: 'chrome' })
    await vi.runAllTimersAsync()
    expect(await p1).toEqual({ handled: false, reason: 'unconfirmed_input' })
    expect(fxNoStart.actions).toEqual([
      { kind: 'hotkey', target: 'screen', keys: ['Win', 'd'] },
      { kind: 'hotkey', target: 'screen', keys: ['Win'] },
    ])

    const fxLostFocus = makeFixture({
      windowsSequence: [[other], [other], [startMenu], [other]],
      treeSequence: [[], []],
    })
    const p2 = runSkydiveNamedTarget(fxLostFocus.deps, SessionId('s1'), { kind: 'open', name: 'chrome' })
    await vi.runAllTimersAsync()
    expect(await p2).toEqual({ handled: false, reason: 'unconfirmed_input' })
    expect(fxLostFocus.actions).toEqual([
      { kind: 'hotkey', target: 'screen', keys: ['Win', 'd'] },
      { kind: 'hotkey', target: 'screen', keys: ['Win'] },
      { kind: 'type_text', target: 'screen', text: 'chrome' },
    ])
  })

  it('verifies Settings via SystemSettings or ApplicationFrameHost title instead of blind success', async () => {
    vi.useFakeTimers()
    const chromeSettings: ObservedWindow = { id: 10, processName: 'chrome.exe', title: '设置', windowId: '1', isForeground: true }
    const startMenu: ObservedWindow = { id: 20, processName: 'SearchHost.exe', title: 'Search', windowId: '2', isForeground: true }
    const settingsFrame: ObservedWindow = {
      id: 30, processName: 'ApplicationFrameHost.exe', title: '设置', windowId: '3', isForeground: true,
    }

    const fxOk = makeFixture({
      windowsSequence: [[chromeSettings], [chromeSettings], [startMenu], [startMenu], [settingsFrame]],
      treeSequence: [[], []],
    })
    const pOk = runSkydiveNamedTarget(fxOk.deps, SessionId('s1'), { kind: 'open', name: '设置' })
    await vi.runAllTimersAsync()
    expect(await pOk).toEqual({ handled: true })
    expect(fxOk.actions).toHaveLength(4)

    const fxMissing = makeFixture({
      windowsSequence: [[chromeSettings], [chromeSettings], [startMenu], [startMenu], [chromeSettings]],
      treeSequence: [[], []],
    })
    const pMiss = runSkydiveNamedTarget(fxMissing.deps, SessionId('s1'), { kind: 'open', name: '设置' })
    await vi.runAllTimersAsync()
    expect(await pMiss).toEqual({ handled: false, reason: 'unconfirmed_input' })
  })

  it('skips AVENLO_DESKTOP_PID windows and does not treat untitled explorer.exe as desktop', async () => {
    vi.useFakeTimers()
    const prevPid = process.env.AVENLO_DESKTOP_PID
    process.env.AVENLO_DESKTOP_PID = '4321'
    try {
      const avenloHost: ObservedWindow = { id: 4321, processName: 'electron.exe', title: '设置', windowId: '41', isForeground: true }
      const untitledExplorer: ObservedWindow = { id: 500, processName: 'explorer.exe', title: '', windowId: '50', isForeground: true }
      const startMenu: ObservedWindow = { id: 210, processName: 'SearchHost.exe', title: 'Search', windowId: '61', isForeground: true }
      const settingsApp: ObservedWindow = { id: 600, processName: 'SystemSettings.exe', title: 'Settings', windowId: '70', isForeground: true }
      const fx = makeFixture({
        windowsSequence: [[avenloHost], [untitledExplorer], [startMenu], [startMenu], [settingsApp]],
        treeSequence: [[], []],
      })
      const promise = runSkydiveNamedTarget(fx.deps, SessionId('s1'), { kind: 'open', name: 'settings' })
      await vi.runAllTimersAsync()
      expect(await promise).toEqual({ handled: true })
      expect(fx.actions[0]).toEqual({ kind: 'hotkey', target: 'screen', keys: ['Win', 'd'] })
    } finally {
      if (prevPid === undefined) delete process.env.AVENLO_DESKTOP_PID
      else process.env.AVENLO_DESKTOP_PID = prevPid
    }
  })

  it('restricts O2 matching to interactive roles and preserves +/# in normalizeTargetName', async () => {
    const staticText = makeNode({ id: 'e1', role: 'Text', name: '确认' })
    const groupNode = makeNode({ id: 'e2', role: 'Group', name: '确认' })
    const fx = makeFixture({ treeSequence: [[staticText, groupNode]] })

    expect(await runSkydiveNamedTarget(fx.deps, SessionId('s1'), { kind: 'click', name: '确认' }))
      .toEqual({ handled: false, reason: 'target_not_found' })
    expect(fx.actions).toHaveLength(0)

    expect(normalizeTargetName('C++')).toBe('c++')
    expect(normalizeTargetName('C#')).toBe('c#')
    expect(normalizeTargetName('C')).toBe('c')
    expect(normalizeTargetName('C++ - 快捷方式')).toBe('c++')
    expect(new Set([normalizeTargetName('C++'), normalizeTargetName('C#'), normalizeTargetName('C')]).size).toBe(3)
  })

  it('awaits waitTakeoverReady before dispatchFast on cold start and delegates cleanly on timeout', async () => {
    const btn = makeNode({ id: 'e3', name: '确认', bounds: { x: 400, y: 300, w: 100, h: 40 } })
    const fxOk = makeFixture({ treeSequence: [[btn]] })
    const waitOk = vi.fn(async () => true)
    const okRes = await runSkydiveNamedTarget({ ...fxOk.deps, waitTakeoverReady: waitOk }, SessionId('s1'), { kind: 'click', name: '确认' })
    expect(okRes).toMatchObject({ handled: true })
    expect(waitOk).toHaveBeenCalledTimes(1)

    const fxFail = makeFixture({ treeSequence: [[btn]] })
    const waitFail = vi.fn(async () => false)
    const failRes = await runSkydiveNamedTarget({ ...fxFail.deps, waitTakeoverReady: waitFail }, SessionId('s1'), { kind: 'click', name: '确认' })
    expect(failRes).toEqual({ handled: false, reason: 'lease_not_armed' })
    expect(fxFail.actions).toHaveLength(0)
  })

  it('allows global Shell hotkeys (Win / Win+D) when Avenlo is foreground while blocking regular keys with focus_lost', async () => {
    expect(isGlobalShellHotkey('hotkey', ['Win'])).toBe(true)
    expect(isGlobalShellHotkey('hotkey', ['Win', 'd'])).toBe(true)
    expect(isGlobalShellHotkey('hotkey', ['Ctrl', 'd'])).toBe(false)
    expect(isGlobalShellHotkey('hotkey', ['Win', 'r'])).toBe(false)
    expect(isGlobalShellHotkey('press_key', ['Win'])).toBe(false)

    const prevPid = process.env.AVENLO_DESKTOP_PID
    process.env.AVENLO_DESKTOP_PID = '7777'
    const sentInputs: number[] = []
    try {
      const dispatcher = createCuaWorkerDispatcher({
        focusApi: {
          getForegroundWindow: () => 0x1234n,
          getWindowPid: () => 7777,
          getWindowThreadId: () => 1,
          getCurrentThreadId: () => 2,
          setForegroundWindow: () => false,
          bringWindowToTop: () => false,
          attachThreadInput: () => false,
          readExe: () => 'C:\\Program Files\\Avenlo\\Avenlo.exe',
          readTitle: () => 'Avenlo',
        },
        pointerOwner: () => ({ windowId: 0x1234n, pid: 7777, foreground: 0x1234n, exePath: 'Avenlo.exe', title: 'Avenlo' }),
        isSecureDesktopActive: () => false,
        win32KeyboardFfi: {
          sendInput: (count: number) => { sentInputs.push(count); return count },
        },
      })
      const winD = await dispatcher.dispatch({
        id: 'w1', op: 'act', params: { kind: 'hotkey', keys: ['Win', 'd'], deliveryMode: 'foreground', skydivePointer: true },
      })
      expect(winD).toMatchObject({ performed: 'hotkey', fastKeyboard: true })
      const winOnly = await dispatcher.dispatch({
        id: 'w2', op: 'act', params: { kind: 'hotkey', keys: ['Win'], deliveryMode: 'foreground', skydivePointer: true },
      })
      expect(winOnly).toMatchObject({ performed: 'hotkey', fastKeyboard: true })
      expect(sentInputs.length).toBe(2)

      await expect(dispatcher.dispatch({
        id: 'w3', op: 'act', params: { kind: 'hotkey', keys: ['Ctrl', 'c'], deliveryMode: 'foreground', skydivePointer: true },
      })).rejects.toThrow(/focus_lost/u)
      await dispatcher.dispose()
    } finally {
      if (prevPid === undefined) delete process.env.AVENLO_DESKTOP_PID
      else process.env.AVENLO_DESKTOP_PID = prevPid
    }
  })

  it('ranks main titled window and UWP ApplicationFrameHost first in O1 and rolls back mutatedOs on preInputFailed', async () => {
    vi.useFakeTimers()
    const weixinHelper: ObservedWindow = { id: 20976, processName: 'Weixin.exe', title: 'Weixin', windowId: '9896666', isForeground: false }
    const weixinMedia: ObservedWindow = { id: 20976, processName: 'Weixin.exe', title: '图片和视频', windowId: '1704306', isForeground: false }
    const weixinMain: ObservedWindow = { id: 20976, processName: 'Weixin.exe', title: '微信', windowId: '133140', isForeground: false }
    const weixinMainFg: ObservedWindow = { ...weixinMain, isForeground: true }
    const fxWeixin = makeFixture({
      windowsSequence: [[weixinHelper, weixinMedia, weixinMain], [weixinHelper, weixinMedia, weixinMainFg]],
      bringToFrontOk: true,
    })
    const pWeixin = runSkydiveNamedTarget(fxWeixin.deps, SessionId('s1'), { kind: 'open', name: '微信' })
    await vi.runAllTimersAsync()
    expect(await pWeixin).toEqual({ handled: true })
    expect(fxWeixin.bringToFrontCalls).toEqual([{ pid: 20976, windowId: '133140' }])

    const settingsCore: ObservedWindow = { id: 31032, processName: 'SystemSettings.exe', title: '设置', windowId: '591444', isForeground: false }
    const settingsHost: ObservedWindow = { id: 29812, processName: 'ApplicationFrameHost.exe', title: '设置', windowId: '330776', isForeground: false }
    const settingsHostFg: ObservedWindow = { ...settingsHost, isForeground: true }
    const fxSettings = makeFixture({
      windowsSequence: [[settingsCore, settingsHost], [settingsCore, settingsHostFg]],
      bringToFrontOk: true,
    })
    const pSettings = runSkydiveNamedTarget(fxSettings.deps, SessionId('s1'), { kind: 'open', name: '设置' })
    await vi.runAllTimersAsync()
    expect(await pSettings).toEqual({ handled: true })
    expect(fxSettings.bringToFrontCalls).toEqual([{ pid: 29812, windowId: '330776' }])

    // Pre-input failure on the first action rolls back mutatedOs so voice can delegate instead of deadlocking.
    const btn = makeNode({ id: 'e9', name: '确定' })
    const fxPreFail = makeFixture({
      treeSequence: [[btn]],
      dispatchResults: [{ status: 'failed', reason: 'focus_lost: {}', preInputFailed: true }],
    })
    expect(await runSkydiveNamedTarget(fxPreFail.deps, SessionId('s1'), { kind: 'click', name: '确定' }))
      .toEqual({ handled: false, reason: 'requires_control_review' })
  })
})
