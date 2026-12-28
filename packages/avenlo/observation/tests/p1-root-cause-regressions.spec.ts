/**
 * Root-cause regression tests for P1 observation fixes:
 * - #1: `batch_act` `sameGuardKey` splits heterogeneous `dryRun`, `cornerFailSafe`, and resolved `mouseSpeed` steps
 * - #2: `watchCoDrive` transient disconnect/reconnect preserves unsettled `lease.ready` so `waitCoDriveReady` wakes
 * - #5: `executeCoDriveInterrupt` retires takeover whenever `!softYielded` (soft-yield false/throw fallback)
 * - #6: `interruptCoDrive` never permanently caches `modifierStatus: 'unconfirmed'` or rejected attempts
 * - #10: `release_modifiers` drains aborted `SERIAL_CONTROL_OPS` before OS release and re-checks `signal.aborted` before key/mouse down
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { ObservationConsentManager } from '../src/consent.ts'
import { createCuaWorkerDispatcher } from '../src/cua-worker-entry.ts'
import { ObservationUiRemote } from '../src/remote.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import type { Win32MouseFfi } from '../src/types-fast-control.ts'
import { decodeWin32KeyboardInput, tryDispatchWin32FastKeyAction } from '../src/win32-fast-keyboard.ts'
import {
  decodeWin32MouseInput,
  executeFastMouseBatch,
  MOUSEEVENTF_LEFTDOWN,
} from '../src/win32-fast-mouse.ts'

function makeOwnerInvocation(ctx: Context, signal: AbortSignal): RemoteInvocation {
  const emptyUplink = <In>(): AsyncIterable<In> => ({
    [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
  })
  return {
    request: { namespace: 'avenloObservation', method: 'watchCoDrive', args: {} },
    service: 'avenloObservationUi',
    peer: {
      id: 'owner-peer-p1' as PeerId,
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

function makeMockMouseFfi(initial = { x: 400, y: 400 }): {
  ffi: Win32MouseFfi
  cursor: { x: number; y: number }
  sendCalls: Array<{ readonly count: number; readonly events: ReturnType<typeof decodeWin32MouseInput>[] }>
  setCursorCalls: Array<{ readonly x: number; readonly y: number }>
} {
  const cursor = { ...initial }
  const sendCalls: Array<{ readonly count: number; readonly events: ReturnType<typeof decodeWin32MouseInput>[] }> = []
  const setCursorCalls: Array<{ readonly x: number; readonly y: number }> = []
  const ffi: Win32MouseFfi = {
    pointerSize: 8,
    getVirtualScreenBounds: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
    getCursorPos: () => ({ ...cursor }),
    setCursorPos: (x, y) => {
      cursor.x = x
      cursor.y = y
      setCursorCalls.push({ x, y })
      return true
    },
    sendInput: (count, buffer) => {
      const events: ReturnType<typeof decodeWin32MouseInput>[] = []
      for (let i = 0; i < count; i += 1) {
        events.push(decodeWin32MouseInput(buffer, i, 8))
      }
      sendCalls.push({ count, events })
      return count
    },
    getAsyncKeyState: () => 0,
  }
  return { ffi, cursor, sendCalls, setCursorCalls }
}

describe('Observation P1 Root-Cause Regressions (#1, #2, #5, #6, #10)', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('#1: batch_act never merges dryRun, cornerFailSafe, or resolved mouseSpeed across guard boundaries', async () => {
    const mock = makeMockMouseFfi({ x: 300, y: 300 })
    const dispatcher = createCuaWorkerDispatcher({
      win32MouseFfi: mock.ffi,
      fastMousePlatform: 'win32',
    })
    cleanups.push(() => dispatcher.dispose())

    // 1a. Live step followed by dryRun: true step must NOT dispatch hardware events for step 1.
    const liveThenDry = await dispatcher.dispatch({
      id: 'batch-live-dry',
      op: 'batch_act',
      params: {
        deliveryMode: 'foreground',
        mouseSpeed: 'instant',
        dryRun: false,
        steps: [
          { kind: 'click', x: 500, y: 400 },
          { kind: 'click', x: 900, y: 700, dryRun: true },
        ],
      },
    })
    expect(liveThenDry).toMatchObject({ batchSucceeded: true, completedCount: 2 })
    expect(mock.setCursorCalls).toEqual([{ x: 500, y: 400 }])
    const downEvents = mock.sendCalls.flatMap(call => call.events).filter(ev => (ev.dwFlags & MOUSEEVENTF_LEFTDOWN) !== 0)
    expect(downEvents).toHaveLength(1)

    // 1b. dryRun: true step followed by dryRun: false step must dispatch ONLY step 1.
    mock.sendCalls.length = 0
    mock.setCursorCalls.length = 0
    const dryThenLive = await dispatcher.dispatch({
      id: 'batch-dry-live',
      op: 'batch_act',
      params: {
        deliveryMode: 'foreground',
        mouseSpeed: 'instant',
        dryRun: true,
        steps: [
          { kind: 'click', x: 250, y: 250 },
          { kind: 'click', x: 620, y: 520, dryRun: false },
        ],
      },
    })
    expect(dryThenLive).toMatchObject({ batchSucceeded: true, completedCount: 2 })
    expect(mock.setCursorCalls).toEqual([{ x: 620, y: 520 }])
    const downEvents2 = mock.sendCalls.flatMap(call => call.events).filter(ev => (ev.dwFlags & MOUSEEVENTF_LEFTDOWN) !== 0)
    expect(downEvents2).toHaveLength(1)

    // 1c. cornerFailSafe true -> false splits batches so step 0 trips corner fail-safe while step with cornerFailSafe: false runs cleanly.
    mock.sendCalls.length = 0
    mock.setCursorCalls.length = 0
    mock.cursor.x = 0
    mock.cursor.y = 0
    const cornerSplit = await dispatcher.dispatch({
      id: 'batch-corner-split',
      op: 'batch_act',
      params: {
        deliveryMode: 'foreground',
        mouseSpeed: 'instant',
        cornerFailSafe: false,
        steps: [
          { kind: 'move', x: 1, y: 1 },
          { kind: 'move', x: 400, y: 400, cornerFailSafe: true },
        ],
      },
    })
    expect(cornerSplit).toMatchObject({
      batchSucceeded: false,
      completedCount: 1,
      failedStep: { stepIndex: 1, code: 'ABORTED' },
    })

    // 1d. Resolved mouseSpeed change splits batch (instant = 1 SetCursorPos; fast = multi-waypoint SetCursorPos).
    mock.sendCalls.length = 0
    mock.setCursorCalls.length = 0
    mock.cursor.x = 100
    mock.cursor.y = 100
    const speedSplit = await dispatcher.dispatch({
      id: 'batch-speed-split',
      op: 'batch_act',
      params: {
        deliveryMode: 'foreground',
        mouseSpeed: 'instant',
        steps: [
          { kind: 'move', x: 200, y: 200 },
          { kind: 'move', x: 900, y: 700, speedProfile: 'fast' },
        ],
      },
    })
    expect(speedSplit).toMatchObject({ batchSucceeded: true, completedCount: 2 })
    expect(mock.setCursorCalls[0]).toEqual({ x: 200, y: 200 })
    expect(mock.setCursorCalls.length).toBeGreaterThan(2)
    expect(mock.setCursorCalls.at(-1)).toEqual({ x: 900, y: 700 })
  })

  it('#2: watchCoDrive transient disconnect/reconnect preserves unsettled lease.ready so waitCoDriveReady wakes cleanly', async () => {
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
      { takeoverReadyTimeoutMs: 500 },
    )

    // First desktop subscriber connects.
    const watch1Abort = new AbortController()
    const stream1 = remote.watchCoDrive(watch1Abort.signal)[Symbol.asyncIterator]()
    await stream1.next()

    const sid = SessionId('reconnect-waiter-sess')
    remote.beginCoDriveSession(sid)
    const initialFrame = await stream1.next()
    const takeoverId = initialFrame.done ? undefined : initialFrame.value.takeoverId
    expect(takeoverId).toBeTruthy()

    // Caller starts awaiting readiness before desktop confirms.
    const waiter1 = remote.waitCoDriveReady(sid, sig)

    // Transient WS disconnect before confirmCoDriveLease arrives.
    watch1Abort.abort()
    await stream1.return?.()

    // Desktop reconnects within grace window and confirms the same takeover lease.
    const watch2Abort = new AbortController()
    const stream2 = remote.watchCoDrive(watch2Abort.signal)[Symbol.asyncIterator]()
    cleanups.push(async () => {
      watch2Abort.abort()
      await stream2.return?.()
    })
    const reconnectedFrame = await stream2.next()
    expect(reconnectedFrame.done ? undefined : reconnectedFrame.value.takeoverId).toBe(takeoverId)
    expect(remote.confirmCoDriveLease({ sessionId: sid, takeoverId: takeoverId! }, sig)).toEqual({ armed: true })

    // Original in-flight waiter MUST resolve immediately instead of timing out on an orphaned promise.
    await expect(waiter1).resolves.toBeUndefined()

    // Also verify post-armed disconnect -> waiter starts -> second transient disconnect -> reconnect -> confirm wakes cleanly!
    watch2Abort.abort()
    await stream2.return?.()
    const waiter2 = remote.waitCoDriveReady(sid, sig)
    const watch3Abort = new AbortController()
    const stream3 = remote.watchCoDrive(watch3Abort.signal)[Symbol.asyncIterator]()
    await stream3.next()
    watch3Abort.abort()
    await stream3.return?.()
    const watch4Abort = new AbortController()
    const stream4 = remote.watchCoDrive(watch4Abort.signal)[Symbol.asyncIterator]()
    cleanups.push(async () => {
      watch4Abort.abort()
      await stream4.return?.()
    })
    await stream4.next()
    expect(remote.confirmCoDriveLease({ sessionId: sid, takeoverId: takeoverId! }, sig)).toEqual({ armed: true })
    await expect(waiter2).resolves.toBeUndefined()
  })

  it('#5: executeCoDriveInterrupt retires takeover when softYield falls back to hard revoke (returns false or throws)', async () => {
    for (const mode of ['returns_false', 'throws'] as const) {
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
        {
          shouldSoftYieldCoDrive: () => true,
          onCoDriveSoftYield: () => {
            if (mode === 'throws') throw new Error('soft yield failed')
            return false
          },
          onCoDriveInterrupt: () => 'not_needed',
        },
      )

      const watchAbort = new AbortController()
      const stream = remote.watchCoDrive(watchAbort.signal)[Symbol.asyncIterator]()
      cleanups.push(async () => {
        watchAbort.abort()
        await stream.return?.()
      })
      await stream.next()

      const sid = SessionId(`soft-yield-fallback-${mode}`)
      consent.grantTarget(sid, 'control', 'Notepad')
      remote.beginCoDriveSession(sid)
      const frame = await stream.next()
      const takeoverId = frame.done ? undefined : frame.value.takeoverId
      expect(takeoverId).toBeTruthy()
      expect(remote.confirmCoDriveLease({ sessionId: sid, takeoverId: takeoverId! }, sig)).toEqual({ armed: true })
      expect(remote.getActiveTakeoverLease(sid).leaseId).toBe(takeoverId)

      const receipt = await remote.interruptCoDrive({
        sessionId: sid,
        reason: 'wm_input',
        takeoverId: takeoverId!,
        requestId: `req-${mode}`,
      }, sig)
      expect(receipt).toMatchObject({ interrupted: true, modifierStatus: 'not_needed' })
      expect(receipt.softYielded).toBeUndefined()
      expect(consent.activeTargets(sid, 'control')).toHaveLength(0)
      expect(remote.getActiveTakeoverLease(sid).leaseId).toBeUndefined()
      await expect(remote.waitCoDriveReady(sid, sig)).rejects.toThrow(/桌面接管未就绪/)

      const pausedFrame = await stream.next()
      expect(pausedFrame.done ? undefined : pausedFrame.value.takeoverId).toBeUndefined()
    }
  })

  it('#6: interruptCoDrive retries unconfirmed/rejected modifier release without permanently caching unconfirmed receipts', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(PluginState)
    const states = new ObservationStateRegistry(ctx)
    cleanups.push(() => states.dispose())
    const consent = new ObservationConsentManager(ctx)
    cleanups.push(() => { consent.dispose() })

    let attempt = 0
    const onCoDriveInterrupt = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) return false
      return true
    })
    const sig = new AbortController().signal
    const remote = new ObservationUiRemote(
      ctx.extend({ invocation: makeOwnerInvocation(ctx, sig) }),
      consent,
      states,
      sig,
      undefined,
      { onCoDriveInterrupt },
    )

    const watchAbort = new AbortController()
    const stream = remote.watchCoDrive(watchAbort.signal)[Symbol.asyncIterator]()
    cleanups.push(async () => {
      watchAbort.abort()
      await stream.return?.()
    })
    await stream.next()

    const sid = SessionId('retry-unconfirmed-sess')
    remote.beginCoDriveSession(sid)
    const frame = await stream.next()
    const takeoverId = frame.done ? undefined : frame.value.takeoverId
    expect(takeoverId).toBeTruthy()
    expect(remote.confirmCoDriveLease({ sessionId: sid, takeoverId: takeoverId! }, sig)).toEqual({ armed: true })

    // Attempt 1: modifier release fails -> returns unconfirmed and MUST NOT pin unconfirmed in cache.
    const first = await remote.interruptCoDrive({
      sessionId: sid,
      reason: 'wm_input',
      takeoverId: takeoverId!,
      requestId: 'req-retry-1',
    }, sig)
    expect(first).toMatchObject({ interrupted: true, releasedModifiers: false, modifierStatus: 'unconfirmed' })
    expect(onCoDriveInterrupt).toHaveBeenCalledTimes(1)

    // Attempt 2 (transport retry with identical key): MUST re-run modifier release and succeed!
    const second = await remote.interruptCoDrive({
      sessionId: sid,
      reason: 'wm_input',
      takeoverId: takeoverId!,
      requestId: 'req-retry-1',
    }, sig)
    expect(second).toMatchObject({ interrupted: true, releasedModifiers: true, modifierStatus: 'confirmed' })
    expect(onCoDriveInterrupt).toHaveBeenCalledTimes(2)

    // Attempt 3: confirmed receipt IS cached, so no redundant modifier release occurs.
    const third = await remote.interruptCoDrive({
      sessionId: sid,
      reason: 'wm_input',
      takeoverId: takeoverId!,
      requestId: 'req-retry-1',
    }, sig)
    expect(third).toEqual(second)
    expect(onCoDriveInterrupt).toHaveBeenCalledTimes(2)

    // Stale retry for a superseded lease after a new takeover starts MUST be rejected with interrupted: false.
    remote.beginCoDriveSession(SessionId('retry-new-task-sess'))
    const stale = await remote.interruptCoDrive({
      sessionId: sid,
      reason: 'wm_input',
      takeoverId: takeoverId!,
      requestId: 'req-retry-stale',
    }, sig)
    expect(stale).toMatchObject({ interrupted: false, modifierStatus: 'unconfirmed' })
  })

  it('#10: release_modifiers waits for aborted SERIAL_CONTROL_OPS before OS release and blocks post-abort key/mouse-down injection', async () => {
    // 10a. Serial control op (act hotkey) unwinding 20ms after abort -> releaseOsModifiers runs strictly AFTER settlement.
    const events: string[] = []
    const opStarted = Promise.withResolvers<undefined>()
    const opUnwind = Promise.withResolvers<undefined>()
    const makeFakeMod = () => ({
      CuaDriver: {
        create: () => ({
          isAvailable: () => true,
          metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
          listToolsJson: async () => JSON.stringify([]),
          listWindows: async () => ({ windows: [] }),
          getWindowState: async () => ({ pid: 1, windowId: 1n, images: [] }),
          click: async () => ({ effect: 0, route: 0 }),
          drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          pressKey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          hotkey: async (_input: unknown, opts?: { readonly signal: AbortSignal }) => {
            events.push('hotkey_started')
            opStarted.resolve(undefined)
            await opUnwind.promise
            events.push('hotkey_unwound')
            if (opts?.signal.aborted) {
              throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error('aborted')
            }
            return { text: 'ok', rawJson: '{}', isError: false }
          },
          scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          callTool: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          shutdown: async () => {},
        }),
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
    })

    const dispatcher = createCuaWorkerDispatcher({
      loadCuaDriver: async () => makeFakeMod(),
      releaseOsModifiers: () => {
        events.push('release_os')
        return true
      },
      releaseModifiersDrainTimeoutMs: 250,
    })
    cleanups.push(() => dispatcher.dispose())

    const pendingKeyAct = dispatcher.dispatch({
      id: 'serial-hotkey-1',
      op: 'act',
      params: { kind: 'hotkey', keys: ['Ctrl', 'C'], deliveryMode: 'background', pid: 123, windowId: '500' },
    })
    await opStarted.promise

    const relPromise = dispatcher.dispatch({ id: 'rel-serial-1', op: 'release_modifiers', params: {} })
    setTimeout(() => { opUnwind.resolve(undefined) }, 20)

    const relResult = await relPromise
    expect(relResult).toMatchObject({ released: true, osReleased: true, abortedCount: 1 })
    await expect(pendingKeyAct).rejects.toMatchObject({ code: 'ABORTED' })
    expect(events.indexOf('hotkey_unwound')).toBeGreaterThan(-1)
    expect(events.indexOf('hotkey_unwound')).toBeLessThan(events.indexOf('release_os'))

    // 10b. Hung serial op exceeding drain deadline returns within bounded time AND triggers post-settle cleanup release.
    const hungStarted = Promise.withResolvers<undefined>()
    const hungRelease = Promise.withResolvers<undefined>()
    let hungReleaseCount = 0
    const hungDispatcher = createCuaWorkerDispatcher({
      loadCuaDriver: async () => ({
        ...makeFakeMod(),
        CuaDriver: {
          create: () => ({
            ...makeFakeMod().CuaDriver.create(),
            hotkey: async (_input: unknown, opts?: { readonly signal: AbortSignal }) => {
              hungStarted.resolve(undefined)
              await hungRelease.promise
              if (opts?.signal.aborted) throw new Error('late abort')
              return { text: 'ok', rawJson: '{}', isError: false }
            },
          }),
        },
      }),
      releaseOsModifiers: () => {
        hungReleaseCount += 1
        return true
      },
      queryBrowserFocus: () => ({
        processName: 'notepad.exe',
        isAddressBarFocused: false,
        windowKey: '0x500',
      }),
      releaseModifiersDrainTimeoutMs: 25,
    })
    cleanups.push(() => hungDispatcher.dispose())

    const hungAct = hungDispatcher.dispatch({
      id: 'serial-hung-1',
      op: 'act',
      params: { kind: 'hotkey', keys: ['Ctrl', 'Z'], deliveryMode: 'background', pid: 123, windowId: '500' },
    })
    await hungStarted.promise
    const hungRel = await hungDispatcher.dispatch({ id: 'rel-hung-1', op: 'release_modifiers', params: {} })
    expect(hungRel).toMatchObject({ released: true, osReleased: true, abortedCount: 1 })
    expect(hungReleaseCount).toBe(1)
    hungRelease.resolve(undefined)
    await expect(hungAct).rejects.toThrow()
    await vi.waitFor(() => { expect(hungReleaseCount).toBe(2) })

    // 10c. Win32 fast mouse re-checks signal.aborted right after onBeforeClickDown before mouse-down SendInput.
    const mouseMock = makeMockMouseFfi({ x: 300, y: 300 })
    const mouseAbort = new AbortController()
    const mouseRes = await executeFastMouseBatch(
      [{ kind: 'click', x: 500, y: 400 }],
      mouseMock.ffi,
      {
        speedProfile: 'instant',
        signal: mouseAbort.signal,
        sleepMs: async () => {},
        onBeforeClickDown: async () => {
          mouseAbort.abort(new Error('aborted during pre-click hook'))
        },
      },
    )
    expect(mouseRes.aborted).toBe(true)
    const clickDowns = mouseMock.sendCalls
      .flatMap(call => call.events)
      .filter(ev => (ev.dwFlags & MOUSEEVENTF_LEFTDOWN) !== 0)
    expect(clickDowns).toHaveLength(0)

    // 10d. Win32 fast keyboard rejects immediately before key-down when signal is already aborted.
    const decodedKeys: ReturnType<typeof decodeWin32KeyboardInput>[] = []
    const abortedSignal = AbortSignal.abort(new Error('pre-aborted key'))
    await expect(tryDispatchWin32FastKeyAction(
      'hotkey',
      { keys: ['Ctrl', 'V'] },
      {
        pointerSize: 8,
        mapVirtualKey: () => 0x11,
        sendInput: (count, buf) => {
          for (let i = 0; i < count; i += 1) decodedKeys.push(decodeWin32KeyboardInput(buf, i, 8))
          return count
        },
      },
      abortedSignal,
    )).rejects.toMatchObject({ code: 'ABORTED' })
    expect(decodedKeys).toHaveLength(0)
  })
})
