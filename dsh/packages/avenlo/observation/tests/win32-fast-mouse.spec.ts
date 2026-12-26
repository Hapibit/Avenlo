import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildMouseClickInputSpecs,
  createCuaDriver,
  CuaWorkerClient,
  decodeWin32MouseInput,
  encodeWin32MouseInputs,
  executeFastMouseBatch,
  executeFastMouseStep,
  KillSwitchCoordinator,
  loadWin32FastMouseFfi,
  MOUSEEVENTF_ABSOLUTE,
  MOUSEEVENTF_HWHEEL,
  MOUSEEVENTF_LEFTDOWN,
  MOUSEEVENTF_LEFTUP,
  MOUSEEVENTF_MOVE,
  MOUSEEVENTF_RIGHTDOWN,
  MOUSEEVENTF_RIGHTUP,
  MOUSEEVENTF_VIRTUALDESK,
  MOUSEEVENTF_WHEEL,
  normalizeVirtualDesktopCoord,
  ObservationError,
  ObservationSettingsStore,
  parseObservationSettingsJson,
  planMouseTrajectory,
  resolveFastControlSettings,
  WIN32_INPUT_MOUSE,
  WIN32_INPUT_SIZE_X64,
  WIN32_INPUT_SIZE_X86,
  WIN32_WHEEL_DELTA,
  type CuaDriverModule,
  type FastMousePoint,
  type FastMouseStep,
  type VirtualScreenBounds,
  type Win32MouseFfi,
} from './_test-barrel.ts'
import {
  ensureWin32PerMonitorDpiAwareness,
  WIN32_DPI_AWARENESS_CONTEXT_PER_MONITOR_V2,
} from '../src/cua-driver-loader.ts'
import { serializeAtomicActionParams } from '../src/internal-utils.ts'
import { createCuaWorkerDispatcher } from '../src/cua-worker-entry.ts'

interface RecordedSendInputCall {
  readonly count: number
  readonly cbSize: number
  readonly events: ReturnType<typeof decodeWin32MouseInput>[]
}

function createMockWin32MouseFfi(options: {
  readonly bounds?: VirtualScreenBounds
  readonly initialCursor?: FastMousePoint
  readonly returnShortCountOnCall?: number
  readonly onSendInput?: (callIndex: number, events: ReturnType<typeof decodeWin32MouseInput>[]) => void
} = {}): {
  readonly ffi: Win32MouseFfi
  readonly calls: RecordedSendInputCall[]
  setCursorPos: (pos: FastMousePoint) => void
  setEscapeDown: (down: boolean) => void
} {
  const bounds = options.bounds ?? { left: 0, top: 0, width: 1920, height: 1080 }
  let cursorPos: FastMousePoint = options.initialCursor ?? { x: 100, y: 100 }
  let escDown = false
  const calls: RecordedSendInputCall[] = []

  const ffi: Win32MouseFfi = {
    pointerSize: 8,
    getVirtualScreenBounds: () => bounds,
    getCursorPos: () => ({ ...cursorPos }),
    getAsyncKeyState: vk => (vk === 0x1b && escDown ? 0x8000 : 0),
    sendInput: (count, buffer, cbSize) => {
      const events: ReturnType<typeof decodeWin32MouseInput>[] = []
      for (let i = 0; i < count; i += 1) {
        const decoded = decodeWin32MouseInput(buffer, i, 8)
        events.push(decoded)
        if ((decoded.dwFlags & MOUSEEVENTF_ABSOLUTE) !== 0) {
          const px = bounds.left + Math.round((decoded.dx * Math.max(1, bounds.width - 1)) / 65535)
          const py = bounds.top + Math.round((decoded.dy * Math.max(1, bounds.height - 1)) / 65535)
          cursorPos = { x: px, y: py }
        }
      }
      const callIdx = calls.length
      calls.push({ count, cbSize, events })
      options.onSendInput?.(callIdx, events)
      if (options.returnShortCountOnCall === callIdx) {
        return 0
      }
      return count
    },
  }

  return {
    ffi,
    calls,
    setCursorPos: (pos) => {
      cursorPos = pos
    },
    setEscapeDown: (down) => {
      escDown = down
    },
  }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

describe('Win32 Fast Mouse Engine (SendInput binary layout, virtual desktop, trajectories & worker integration)', () => {
  it('encodes exact 40-byte x64 and 28-byte x86 INPUT / MOUSEINPUT binary layout without misalignment', () => {
    const buf64 = encodeWin32MouseInputs([
      {
        dx: -1234,
        dy: 65535,
        mouseData: -WIN32_WHEEL_DELTA,
        dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_WHEEL,
        time: 424242,
        dwExtraInfo: 0x0102030405060708n,
      },
      {
        dx: 32768,
        dy: 16384,
        mouseData: 0,
        dwFlags: MOUSEEVENTF_LEFTDOWN,
        time: 99,
        dwExtraInfo: 77,
      },
    ], 8)

    expect(WIN32_INPUT_SIZE_X64).toBe(40)
    expect(buf64.byteLength).toBe(80)

    // Verify slot 0 raw byte offsets directly against Win32 x64 ABI.
    expect(buf64.readUInt32LE(0)).toBe(WIN32_INPUT_MOUSE)
    expect(buf64.readUInt32LE(4)).toBe(0) // 4B alignment padding before union
    expect(buf64.readInt32LE(8)).toBe(-1234)
    expect(buf64.readInt32LE(12)).toBe(65535)
    expect(buf64.readInt32LE(16)).toBe(-120)
    expect(buf64.readUInt32LE(20)).toBe(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_WHEEL)
    expect(buf64.readUInt32LE(24)).toBe(424242)
    expect(buf64.readUInt32LE(28)).toBe(0) // 4B alignment padding before dwExtraInfo
    expect(buf64.readBigUInt64LE(32)).toBe(0x0102030405060708n)

    const decoded0 = decodeWin32MouseInput(buf64, 0, 8)
    expect(decoded0).toEqual({
      type: WIN32_INPUT_MOUSE,
      dx: -1234,
      dy: 65535,
      mouseData: (-120) >>> 0,
      dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_WHEEL,
      time: 424242,
      dwExtraInfo: 0x0102030405060708n,
    })

    const decoded1 = decodeWin32MouseInput(buf64, 1, 8)
    expect(decoded1).toEqual({
      type: WIN32_INPUT_MOUSE,
      dx: 32768,
      dy: 16384,
      mouseData: 0,
      dwFlags: MOUSEEVENTF_LEFTDOWN,
      time: 99,
      dwExtraInfo: 77n,
    })

    // Also verify 32-bit x86 28-byte layout.
    const buf32 = encodeWin32MouseInputs([
      { dx: 123, dy: 456, mouseData: 120, dwFlags: MOUSEEVENTF_RIGHTUP, time: 15, dwExtraInfo: 0x11223344 },
    ], 4)
    expect(WIN32_INPUT_SIZE_X86).toBe(28)
    expect(buf32.byteLength).toBe(28)
    expect(decodeWin32MouseInput(buf32, 0, 4)).toEqual({
      type: WIN32_INPUT_MOUSE,
      dx: 123,
      dy: 456,
      mouseData: 120,
      dwFlags: MOUSEEVENTF_RIGHTUP,
      time: 15,
      dwExtraInfo: 0x11223344n,
    })
  })

  it('normalizes multi-monitor virtual desktop coordinates including negative offsets to 0..65535', () => {
    const primary: VirtualScreenBounds = { left: 0, top: 0, width: 1920, height: 1080 }
    expect(normalizeVirtualDesktopCoord(0, 0, primary)).toEqual({
      dx: 0,
      dy: 0,
      clampedX: 0,
      clampedY: 0,
      flags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
    })
    expect(normalizeVirtualDesktopCoord(1919, 1079, primary)).toEqual({
      dx: 65535,
      dy: 65535,
      clampedX: 1919,
      clampedY: 1079,
      flags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
    })

    const multiMonitor: VirtualScreenBounds = { left: -1920, top: -360, width: 3840, height: 1440 }
    const topLeft = normalizeVirtualDesktopCoord(-1920, -360, multiMonitor)
    expect(topLeft.dx).toBe(0)
    expect(topLeft.dy).toBe(0)

    const bottomRight = normalizeVirtualDesktopCoord(1919, 1079, multiMonitor)
    expect(bottomRight.dx).toBe(65535)
    expect(bottomRight.dy).toBe(65535)

    // Origin (0,0) on secondary-left setup sits ~50% across X and 25% down Y.
    const origin = normalizeVirtualDesktopCoord(0, 0, multiMonitor)
    expect(origin.dx).toBeGreaterThan(32_700)
    expect(origin.dx).toBeLessThan(32_850)
    expect(origin.dy).toBeGreaterThan(16_300)
    expect(origin.dy).toBeLessThan(16_500)

    // Out-of-bounds clamping prevents negative/overflow values in SendInput.
    const clamped = normalizeVirtualDesktopCoord(-5000, 9000, multiMonitor)
    expect(clamped.dx).toBe(0)
    expect(clamped.dy).toBe(65535)
    expect(clamped.clampedX).toBe(-1920)
    expect(clamped.clampedY).toBe(1079)
  })

  it('plans instant, fast (4-6 steps <=35ms), and natural (10-14 steps ~95ms) mouse trajectories', () => {
    const from: FastMousePoint = { x: 100, y: 120 }
    const to: FastMousePoint = { x: 900, y: 620 }

    const instant = planMouseTrajectory(from, to, 'instant')
    expect(instant).toEqual([{ x: 900, y: 620, stepDelayMs: 0 }])

    const fast = planMouseTrajectory(from, to, 'fast')
    expect(fast.length).toBeGreaterThanOrEqual(4)
    expect(fast.length).toBeLessThanOrEqual(6)
    expect(fast.at(-1)).toMatchObject({ x: 900, y: 620 })
    const fastDelay = fast.reduce((sum, wp) => sum + wp.stepDelayMs, 0)
    expect(fastDelay).toBeGreaterThan(0)
    expect(fastDelay).toBeLessThanOrEqual(35)

    const natural = planMouseTrajectory(from, to, 'natural')
    expect(natural.length).toBeGreaterThanOrEqual(10)
    expect(natural.length).toBeLessThanOrEqual(14)
    expect(natural.at(-1)).toMatchObject({ x: 900, y: 620 })
    const naturalDelay = natural.reduce((sum, wp) => sum + wp.stepDelayMs, 0)
    expect(naturalDelay).toBeGreaterThanOrEqual(80)
    expect(naturalDelay).toBeLessThanOrEqual(140)
  })

  it('packs instant click/double_click/triple_click/right_click/scroll into single SendInput calls and supports dryRun', async () => {
    const mock = createMockWin32MouseFfi()

    // Left click = 1 SendInput call with [MOVE, LEFTDOWN, LEFTUP]
    const clickRes = await executeFastMouseStep(
      { kind: 'click', x: 500, y: 300 },
      mock.ffi,
      { speedProfile: 'instant' },
    )
    expect(clickRes).toMatchObject({ executedSteps: 1, totalSteps: 1, aborted: false, dispatchedEvents: 3 })
    expect(mock.calls).toHaveLength(1)
    expect(mock.calls[0]?.cbSize).toBe(40)
    expect(mock.calls[0]?.events.map(e => e.dwFlags)).toEqual([
      MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
      MOUSEEVENTF_LEFTDOWN,
      MOUSEEVENTF_LEFTUP,
    ])

    // Right click = 1 SendInput call with [MOVE, RIGHTDOWN, RIGHTUP]
    await executeFastMouseStep({ kind: 'right_click', x: 640, y: 360 }, mock.ffi, { speedProfile: 'instant' })
    expect(mock.calls).toHaveLength(2)
    expect(mock.calls[1]?.events.map(e => e.dwFlags)).toEqual([
      MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
      MOUSEEVENTF_RIGHTDOWN,
      MOUSEEVENTF_RIGHTUP,
    ])

    // Double & triple click pack 5 and 7 INPUT events in 1 SendInput call each.
    const dblSpecs = buildMouseClickInputSpecs(300, 400, 'left', 2, { left: 0, top: 0, width: 1920, height: 1080 })
    expect(dblSpecs).toHaveLength(5)
    await executeFastMouseStep({ kind: 'triple_click', x: 300, y: 400 }, mock.ffi, { speedProfile: 'instant' })
    expect(mock.calls[2]?.count).toBe(7)

    // Scroll with coordinates packs MOVE + WHEEL/HWHEEL into 1 call.
    await executeFastMouseStep(
      { kind: 'scroll', x: 700, y: 500, deltaY: -2 },
      mock.ffi,
      { speedProfile: 'instant' },
    )
    expect(mock.calls[3]?.events.map(e => e.dwFlags)).toEqual([
      MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
      MOUSEEVENTF_WHEEL,
    ])
    expect(mock.calls[3]?.events[1]?.mouseData).toBe((-240) >>> 0)

    await executeFastMouseStep(
      { kind: 'scroll', direction: 'right', amount: 3 },
      mock.ffi,
      { speedProfile: 'instant' },
    )
    expect(mock.calls[4]?.events[0]?.dwFlags).toBe(MOUSEEVENTF_HWHEEL)
    expect(mock.calls[4]?.events[0]?.mouseData).toBe(360)

    // dryRun suppresses all SendInput calls.
    const callsBeforeDry = mock.calls.length
    const dryRes = await executeFastMouseBatch(
      [{ kind: 'click', x: 100, y: 100 }, { kind: 'drag', x: 100, y: 100, toX: 200, toY: 200 }],
      mock.ffi,
      { speedProfile: 'instant', dryRun: true },
    )
    expect(dryRes.executedSteps).toBe(2)
    expect(dryRes.dispatchedEvents).toBe(0)
    expect(mock.calls).toHaveLength(callsBeforeDry)
  })

  it('benchmarks instant executeFastMouseBatch throughput and reports [WIN32_FAST_MOUSE_BENCH]', async () => {
    const mock = createMockWin32MouseFfi()
    const steps: FastMouseStep[] = Array.from({ length: 100 }, (_, idx) => ({
      kind: 'click',
      x: 120 + (idx % 20) * 40,
      y: 120 + Math.floor(idx / 20) * 40,
    }))

    const start = performance.now()
    const result = await executeFastMouseBatch(steps, mock.ffi, { speedProfile: 'instant' })
    const wallMs = Number((performance.now() - start).toFixed(3))
    const stepsPerSec = Math.round((result.executedSteps / Math.max(0.001, wallMs)) * 1000)

    console.info(
      `[WIN32_FAST_MOUSE_BENCH] steps=${String(result.executedSteps)} events=${String(result.dispatchedEvents)} engineMs=${String(result.elapsedMs)} wallMs=${String(wallMs)} throughput=${String(stepsPerSec)} steps/s`,
    )

    expect(result.aborted).toBe(false)
    expect(result.executedSteps).toBe(100)
    expect(result.dispatchedEvents).toBe(300)
    expect(mock.calls).toHaveLength(100)
    expect(wallMs).toBeLessThan(200)
  })

  it('releases held mouse buttons immediately when aborted or kill-switched mid-drag', async () => {
    const abortCtrl = new AbortController()
    const mock = createMockWin32MouseFfi({
      initialCursor: { x: 200, y: 200 },
      onSendInput: (_idx, events) => {
        if (events.some(e => (e.dwFlags & MOUSEEVENTF_LEFTDOWN) !== 0)) {
          abortCtrl.abort(new Error('operator panic'))
        }
      },
    })

    const res = await executeFastMouseBatch(
      [{ kind: 'drag', x: 200, y: 200, toX: 800, toY: 600 }],
      mock.ffi,
      {
        speedProfile: 'fast',
        signal: abortCtrl.signal,
        sleepMs: async () => {},
      },
    )

    expect(res.aborted).toBe(true)
    expect(res.abortReason).toBe('manual_abort')
    expect(res.executedSteps).toBe(0)
    const lastCall = mock.calls.at(-1)
    expect(lastCall?.events.some(e => (e.dwFlags & MOUSEEVENTF_LEFTUP) !== 0)).toBe(true)

    // Mouse SendInput packets default dwExtraInfo to AVENLO_INPUT_MARKER so WM_INPUT filters AI self-input.
    const ks = new KillSwitchCoordinator({ virtualBounds: { left: 0, top: 0, width: 1920, height: 1080 } })
    const dragMock = createMockWin32MouseFfi({ initialCursor: { x: 300, y: 300 } })
    const ksRes = await executeFastMouseBatch(
      [{ kind: 'drag', x: 300, y: 300, toX: 600, toY: 600, button: 'right' }],
      dragMock.ffi,
      { speedProfile: 'instant', killSwitch: ks },
    )
    expect(ksRes.aborted).toBe(false)
    expect(dragMock.calls.every(c => c.events.every(e => e.dwExtraInfo === 0x4156_4e4cn))).toBe(true)

    // Short SendInput (UIPI / desktop locked) fails loudly with CONTROL_DENIED.
    const uipiMock = createMockWin32MouseFfi({ returnShortCountOnCall: 0 })
    await expect(
      executeFastMouseStep({ kind: 'click', x: 300, y: 300 }, uipiMock.ffi),
    ).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
  })

  it('wires fast mouse fast-path & batch_act merging in cua-worker-entry, fixes invoke_element/set_value delivery_mode, and validates settings', async () => {
    const mock = createMockWin32MouseFfi({ initialCursor: { x: 100, y: 100 } })
    const callToolLog: Array<{ readonly name: string; readonly payload: Record<string, unknown> }> = []
    const driverClickSpy = vi.fn(async () => ({ effect: 0, route: 0 }))

    const fakeMod: CuaDriverModule = {
      CuaDriver: {
        create: () => ({
          isAvailable: () => true,
          metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
          listToolsJson: async () => '{"tools":[]}',
          listWindows: async () => ({ windows: [] }),
          getWindowState: async input => ({ pid: input.pid, windowId: input.windowId, images: [] }),
          click: driverClickSpy,
          drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          pressKey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          callTool: async (name, args) => {
            callToolLog.push({ name, payload: JSON.parse(args) as Record<string, unknown> })
            return { text: 'ok', rawJson: '{}', isError: false }
          },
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
    }

    const dispatcher = createCuaWorkerDispatcher({
      win32MouseFfi: mock.ffi,
      fastMousePlatform: 'win32',
      isPidElevated: pid => pid === 7777,
      loadCuaDriver: async () => fakeMod,
    })
    cleanups.push(async () => { await dispatcher.dispose() })

    // 1. Foreground coordinate click takes win32-fast-mouse without touching CuaDriver.click!
    const actRes = await dispatcher.dispatch({
      id: 'fm-act-1',
      op: 'act',
      params: { kind: 'click', pid: 2020, windowId: '5002', x: 420, y: 260, deliveryMode: 'foreground', mouseSpeed: 'instant' },
    })
    expect(actRes).toMatchObject({ performed: 'click', deliveryMode: 'foreground', fastMouse: true, x: 420, y: 260 })
    expect(driverClickSpy).not.toHaveBeenCalled()
    expect(mock.calls).toHaveLength(1)

    // 2. elementToken foreground click bypasses fast mouse and routes to CuaDriver!
    await dispatcher.dispatch({
      id: 'fm-act-tok',
      op: 'act',
      params: { kind: 'click', pid: 2020, windowId: '5002', x: 420, y: 260, elementToken: 'tok-1', deliveryMode: 'foreground' },
    })
    expect(driverClickSpy).toHaveBeenCalledTimes(1)

    // 3. fastMouse: false forces fallback to CuaDriver even for foreground coordinate clicks.
    await dispatcher.dispatch({
      id: 'fm-act-off',
      op: 'act',
      params: { kind: 'click', pid: 2020, windowId: '5002', x: 420, y: 260, deliveryMode: 'foreground', fastMouse: false },
    })
    expect(driverClickSpy).toHaveBeenCalledTimes(2)

    // 4. batch_act merges contiguous foreground mouse steps into one SendInput batch, while running press_key via driver.
    const callsBeforeBatch = mock.calls.length
    const batchRes = await dispatcher.dispatch({
      id: 'fm-batch-1',
      op: 'batch_act',
      params: {
        pid: 2020,
        windowId: '5002',
        deliveryMode: 'foreground',
        mouseSpeed: 'instant',
        steps: [
          { kind: 'hover', x: 300, y: 300 },
          { kind: 'click', x: 320, y: 320 },
          { kind: 'scroll', x: 320, y: 320, deltaY: -1 },
          { kind: 'press_key', key: 'Enter' },
        ],
      },
    })
    expect(batchRes).toMatchObject({ batchSucceeded: true, totalSteps: 4, completedCount: 4 })
    expect(mock.calls.length - callsBeforeBatch).toBe(3) // 3 merged steps executed cleanly

    // 5. invoke_element & set_value now forward delivery_mode cleanly to callTool.
    await dispatcher.dispatch({
      id: 'fix-inv',
      op: 'act',
      params: { kind: 'invoke_element', pid: 2020, windowId: '5002', name: 'Save', deliveryMode: 'foreground' },
    })
    await dispatcher.dispatch({
      id: 'fix-val',
      op: 'act',
      params: { kind: 'set_value', pid: 2020, windowId: '5002', name: 'Box', text: 'ok', deliveryMode: 'background' },
    })
    expect(callToolLog.find(c => c.name === 'invoke_element')?.payload).toMatchObject({ delivery_mode: 'foreground' })
    expect(callToolLog.find(c => c.name === 'set_value')?.payload).toMatchObject({ delivery_mode: 'background', value: 'ok' })

    // 6. fast_mouse_batch enforces UIPI elevation check and executes macro via CuaWorkerClient.
    await expect(
      dispatcher.dispatch({
        id: 'fm-uipi',
        op: 'fast_mouse_batch',
        params: { pid: 7777, steps: [{ kind: 'click', x: 100, y: 100 }] },
      }),
    ).rejects.toMatchObject({ code: 'CONTROL_DENIED' })

    const client = new CuaWorkerClient({ loadCuaDriver: async () => fakeMod })
    cleanups.push(async () => { client.dispose() })
    expect(typeof createCuaDriver).toBe('function')
    expect(ObservationError).toBeTypeOf('function')

    // 7. Settings store compatibility, strict validation & defaults.
    const tmpDir = await mkdtemp(join(tmpdir(), 'avenlo-fast-settings-'))
    cleanups.push(async () => rm(tmpDir, { recursive: true, force: true }))
    const store = new ObservationSettingsStore({ dshHome: tmpDir })

    expect(resolveFastControlSettings(undefined)).toEqual({
      mouseSpeed: 'instant',
      dryRunDefault: false,
      cornerFailSafe: true,
    })

    const saved = await store.update({ mouseSpeed: 'natural', dryRunDefault: true, cornerFailSafe: false })
    expect(saved).toEqual({
      format: 1,
      enableControl: false,
      ambientEnabled: false,
      mouseSpeed: 'natural',
      dryRunDefault: true,
      cornerFailSafe: false,
    })
    expect(resolveFastControlSettings(await new ObservationSettingsStore({ dshHome: tmpDir }).load())).toEqual({
      mouseSpeed: 'natural',
      dryRunDefault: true,
      cornerFailSafe: false,
    })

    expect(parseObservationSettingsJson(JSON.stringify({
      format: 1,
      enableControl: true,
      ambientEnabled: false,
      mouseSpeed: 'warp-speed',
    }))).toBeNull()
    await writeFile(
      store.filePath(),
      JSON.stringify({ format: 1, enableControl: true, ambientEnabled: true, cornerFailSafe: 'nope' }),
      'utf8',
    )
    expect((await store.load()).enableControl).toBe(false)

    // 8. Verify loadWin32FastMouseFfi gracefully rejects/returns null when koffi fails or wraps fake koffi cleanly.
    const loadedNull = loadWin32FastMouseFfi({
      directRequire: () => ({}),
      startDir: tmpDir,
    })
    expect(loadedNull).toBeNull()
  })

  it('promotes Win32 PMv2 DPI awareness, avoids (0,0) corner slam on coordinate-free scroll, emits diagonal wheels, and tracks partial batch UIPI index', async () => {
    // 1. Per-Monitor DPI Awareness v2 invocation + legacy fallback.
    const dpiCalls: Array<{ readonly fn: string; readonly args: readonly unknown[] }> = []
    expect(ensureWin32PerMonitorDpiAwareness({
      func: name => (...args: unknown[]) => {
        dpiCalls.push({ fn: name, args })
        return 1
      },
    }, { bypassCache: true })).toBe(true)
    expect(dpiCalls).toEqual([
      { fn: 'SetProcessDpiAwarenessContext', args: [WIN32_DPI_AWARENESS_CONTEXT_PER_MONITOR_V2] },
    ])

    const fallbackCalls: string[] = []
    expect(ensureWin32PerMonitorDpiAwareness({
      func: name => () => {
        fallbackCalls.push(name)
        if (name === 'SetProcessDpiAwarenessContext') throw new Error('missing on legacy OS')
        return 1
      },
    }, { bypassCache: true })).toBe(true)
    expect(fallbackCalls).toEqual(['SetProcessDpiAwarenessContext', 'SetProcessDPIAware'])

    // 2. Coordinate-free scroll must NOT inject (0,0) or warp/trip corner_slam, and diagonal scroll emits both WHEEL + HWHEEL.
    const serializedScroll = serializeAtomicActionParams({ kind: 'scroll', target: 'screen', deltaX: 2, deltaY: -3 })
    expect(serializedScroll).toEqual({ kind: 'scroll', deltaX: 2, deltaY: -3 })
    expect('x' in serializedScroll).toBe(false)
    expect('y' in serializedScroll).toBe(false)

    const mock = createMockWin32MouseFfi({ initialCursor: { x: 640, y: 480 } })
    const scrollRes = await executeFastMouseBatch(
      [
        { kind: 'scroll', deltaX: 2, deltaY: -3 },
        { kind: 'scroll', deltaY: -1 },
      ],
      mock.ffi,
      { speedProfile: 'instant', cornerFailSafe: true },
    )
    expect(scrollRes.aborted).toBe(false)
    expect(scrollRes.executedSteps).toBe(2)
    expect(scrollRes.finalPos).toEqual({ x: 640, y: 480 })
    const firstCallEvents = mock.calls[0]?.events ?? []
    expect(firstCallEvents).toHaveLength(2)
    expect(firstCallEvents[0]?.dwFlags).toBe(MOUSEEVENTF_WHEEL)
    expect(firstCallEvents[1]?.dwFlags).toBe(MOUSEEVENTF_HWHEEL)
    expect(firstCallEvents.some(ev => (ev.dwFlags & MOUSEEVENTF_MOVE) !== 0)).toBe(false)

    // 3. Partial fastSteps UIPI SendInput failure in batch_act preserves completed step 0 and blames step 1.
    const partialMock = createMockWin32MouseFfi({ initialCursor: { x: 500, y: 500 }, returnShortCountOnCall: 1 })
    const dispatcher = createCuaWorkerDispatcher({
      win32MouseFfi: partialMock.ffi,
      fastMousePlatform: 'win32',
    })
    cleanups.push(async () => { await dispatcher.dispose() })
    const partialRes = await dispatcher.dispatch({
      id: 'fm-partial-uipi',
      op: 'batch_act',
      params: {
        deliveryMode: 'foreground',
        mouseSpeed: 'instant',
        steps: [
          { kind: 'hover', x: 300, y: 300 },
          { kind: 'click', x: 320, y: 320 },
        ],
      },
    })
    expect(partialRes).toMatchObject({
      batchSucceeded: false,
      completedCount: 1,
      failedStep: { stepIndex: 1, action: 'click', code: 'CONTROL_DENIED' },
    })

    // 4. Coord-less scroll enforces GetForegroundWindow() check (assertHit(undefined)) before cursor hit check.
    const hitPoints: Array<FastMousePoint | undefined> = []
    const blockedScrollMock = createMockWin32MouseFfi({ initialCursor: { x: 640, y: 480 } })
    await expect(
      executeFastMouseBatch(
        [{ kind: 'scroll', deltaY: -3 }],
        blockedScrollMock.ffi,
        {
          speedProfile: 'instant',
          assertHit: (pt) => {
            hitPoints.push(pt)
            if (pt === undefined) {
              throw new ObservationError('CONTROL_DENIED', 'foreground command surface blocked')
            }
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(hitPoints).toEqual([undefined])
    expect(blockedScrollMock.calls).toHaveLength(0)

    const allowedPoints: Array<FastMousePoint | undefined> = []
    const allowedScrollRes = await executeFastMouseBatch(
      [{ kind: 'scroll', deltaY: -2 }],
      blockedScrollMock.ffi,
      {
        speedProfile: 'instant',
        assertHit: (pt) => { allowedPoints.push(pt) },
      },
    )
    expect(allowedScrollRes.aborted).toBe(false)
    expect(allowedPoints).toEqual([undefined, { x: 640, y: 480 }])
  })

  it('uses double-snapped SetCursorPos and pure button SendInput with dwell on mixed-DPI multi-monitor clicks', async () => {
    const bounds: VirtualScreenBounds = { left: -2560, top: 0, width: 5120, height: 1600 }
    let cursorPos: FastMousePoint = { x: 1200, y: 600 }
    const setCursorCalls: Array<{ x: number; y: number }> = []
    const sendCalls: Array<ReturnType<typeof decodeWin32MouseInput>[]> = []
    const sleeps: number[] = []
    let firstJump = true

    const mixedDpiFfi: Win32MouseFfi = {
      pointerSize: 8,
      getVirtualScreenBounds: () => bounds,
      getCursorPos: () => ({ ...cursorPos }),
      getAsyncKeyState: () => 0,
      setCursorPos: (x, y) => {
        setCursorCalls.push({ x, y })
        if (firstJump) {
          // Simulate Windows 10/11 mixed-DPI boundary clamping on the 1st SetCursorPos across 125% -> 150% monitors.
          firstJump = false
          cursorPos = { x: x + 88, y }
        } else {
          cursorPos = { x, y }
        }
        return true
      },
      sendInput: (count, buffer) => {
        const events: ReturnType<typeof decodeWin32MouseInput>[] = []
        for (let i = 0; i < count; i += 1) {
          events.push(decodeWin32MouseInput(buffer, i, 8))
        }
        sendCalls.push(events)
        return count
      },
    }

    const res = await executeFastMouseStep(
      { kind: 'click', x: -1888, y: 460 },
      mixedDpiFfi,
      {
        speedProfile: 'instant',
        sleepMs: async (ms) => { sleeps.push(ms) },
      },
    )

    expect(res.aborted).toBe(false)
    expect(res.finalPos).toEqual({ x: -1888, y: 460 })
    // Re-snapped once after cross-DPI drift.
    expect(setCursorCalls).toEqual([{ x: -1888, y: 460 }, { x: -1888, y: 460 }])
    // Skips redundant quantized MOVE|ABSOLUTE|VIRTUALDESK after double-snapped SetCursorPos; emits pure LEFTDOWN/LEFTUP with 12ms dwell.
    expect(sendCalls).toHaveLength(2)
    expect(sendCalls[0]?.[0]).toMatchObject({ dx: 0, dy: 0, dwFlags: MOUSEEVENTF_LEFTDOWN })
    expect(sendCalls[1]?.[0]).toMatchObject({ dx: 0, dy: 0, dwFlags: MOUSEEVENTF_LEFTUP })
    expect(sleeps).toEqual([6, 12])
  })

  it('treats zero-delta scroll without direction as a strict no-op without fabricating MOUSEEVENTF_HWHEEL', async () => {
    const mock = createMockWin32MouseFfi({ initialCursor: { x: 640, y: 480 } })
    const res = await executeFastMouseBatch(
      [
        { kind: 'scroll', deltaX: 0, deltaY: 0 },
        { kind: 'scroll' },
        { kind: 'scroll', x: 500, y: 400, deltaX: 0, deltaY: 0 },
      ],
      mock.ffi,
      { speedProfile: 'instant' },
    )
    expect(res).toMatchObject({
      executedSteps: 3,
      totalSteps: 3,
      aborted: false,
      dispatchedEvents: 0,
    })
    expect(mock.calls).toHaveLength(0)
  })

  it('fails closed with CONTROL_DENIED when GetCursorPos returns null in either instant-mode assertHit branch', async () => {
    // Branch 1: instant mode with SetCursorPos (positioned === true) where GetCursorPos returns null after dwell.
    let readCount = 0
    let cursorPos: FastMousePoint = { x: 100, y: 100 }
    const branch1Sent: number[] = []
    const branch1Ffi: Win32MouseFfi = {
      pointerSize: 8,
      getVirtualScreenBounds: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
      getCursorPos: () => {
        readCount += 1
        // 1: initialCursor, 2: syncCursorToPhysicalPos verification, 3+: null (e.g. secure desktop / lock screen)
        return readCount <= 2 ? { ...cursorPos } : null
      },
      setCursorPos: (x, y) => { cursorPos = { x, y }; return true },
      sendInput: (count, buf) => {
        for (let i = 0; i < count; i += 1) branch1Sent.push(decodeWin32MouseInput(buf, i, 8).dwFlags)
        return count
      },
    }
    const hitSpy1 = vi.fn()
    await expect(
      executeFastMouseBatch(
        [{ kind: 'click', x: 320, y: 240 }],
        branch1Ffi,
        { speedProfile: 'instant', sleepMs: async () => {}, assertHit: hitSpy1 },
      ),
    ).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(branch1Sent).toEqual([])
    expect(hitSpy1).toHaveBeenCalledTimes(1)

    // Branch 2: instant mode without SetCursorPos (positioned === false) with onBeforeClickDown where GetCursorPos returns null.
    const branch2Sent: number[] = []
    const branch2Ffi: Win32MouseFfi = {
      pointerSize: 8,
      getVirtualScreenBounds: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
      getCursorPos: () => null,
      sendInput: (count, buf) => {
        for (let i = 0; i < count; i += 1) branch2Sent.push(decodeWin32MouseInput(buf, i, 8).dwFlags)
        return count
      },
    }
    const hitSpy2 = vi.fn()
    const beforeClickSpy = vi.fn()
    await expect(
      executeFastMouseBatch(
        [{ kind: 'click', x: 320, y: 240 }],
        branch2Ffi,
        {
          speedProfile: 'instant',
          sleepMs: async () => {},
          assertHit: hitSpy2,
          onBeforeClickDown: beforeClickSpy,
        },
      ),
    ).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(beforeClickSpy).not.toHaveBeenCalled()
    expect(branch2Sent.some(f => (f & MOUSEEVENTF_LEFTDOWN) !== 0)).toBe(false)
    expect(hitSpy2).toHaveBeenCalledTimes(1)
  })

  it('rejects >1px post-dwell cursor drift in instant mode and passes actual cursor pos to onBeforeClickDown when positioned is false', async () => {
    // 1. positioned === true: cursor shifts >1px during 6ms dwell onto another control in the same window/PID
    //    (assertHit itself succeeds for that window, yet executeFastMouseBatch MUST reject with CONTROL_DENIED).
    let cursor1: FastMousePoint = { x: 100, y: 100 }
    const sent1: number[] = []
    const beforeClick1 = vi.fn()
    const ffi1: Win32MouseFfi = {
      pointerSize: 8,
      getVirtualScreenBounds: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
      getCursorPos: () => ({ ...cursor1 }),
      setCursorPos: (x, y) => { cursor1 = { x, y }; return true },
      sendInput: (count, buf) => {
        for (let i = 0; i < count; i += 1) sent1.push(decodeWin32MouseInput(buf, i, 8).dwFlags)
        return count
      },
    }
    await expect(
      executeFastMouseBatch(
        [{ kind: 'click', x: 320, y: 240 }],
        ffi1,
        {
          speedProfile: 'instant',
          sleepMs: async () => {
            // Simulate user/OS nudging cursor 25px onto another button during the 6ms settle.
            cursor1 = { x: 345, y: 240 }
          },
          assertHit: () => {},
          onBeforeClickDown: beforeClick1,
        },
      ),
    ).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(beforeClick1).not.toHaveBeenCalled()
    expect(sent1).toEqual([])

    // 2. positioned === false (no setCursorPos) with onBeforeClickDown:
    //    (a) when actual lands within 1px (321, 240), onBeforeClickDown receives actual (not planned 320, 240).
    let cursor2: FastMousePoint = { x: 100, y: 100 }
    const beforeClick2 = vi.fn()
    const ffi2: Win32MouseFfi = {
      pointerSize: 8,
      getVirtualScreenBounds: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
      getCursorPos: () => ({ ...cursor2 }),
      sendInput: (count, buf) => {
        for (let i = 0; i < count; i += 1) {
          const ev = decodeWin32MouseInput(buf, i, 8)
          if ((ev.dwFlags & MOUSEEVENTF_ABSOLUTE) !== 0) {
            cursor2 = { x: 321, y: 240 }
          }
        }
        return count
      },
    }
    const okRes = await executeFastMouseBatch(
      [{ kind: 'click', x: 320, y: 240 }],
      ffi2,
      {
        speedProfile: 'instant',
        sleepMs: async () => {},
        assertHit: () => {},
        onBeforeClickDown: beforeClick2,
      },
    )
    expect(okRes.aborted).toBe(false)
    expect(beforeClick2).toHaveBeenCalledTimes(1)
    expect(beforeClick2).toHaveBeenCalledWith({ x: 321, y: 240 })

    //    (b) when actual shifts >1px during 6ms dwell with assertHit, throws CONTROL_DENIED before onBeforeClickDown / LEFTDOWN.
    let cursor3: FastMousePoint = { x: 100, y: 100 }
    const sent3: number[] = []
    const beforeClick3 = vi.fn()
    const ffi3: Win32MouseFfi = {
      pointerSize: 8,
      getVirtualScreenBounds: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
      getCursorPos: () => ({ ...cursor3 }),
      sendInput: (count, buf) => {
        for (let i = 0; i < count; i += 1) {
          const ev = decodeWin32MouseInput(buf, i, 8)
          sent3.push(ev.dwFlags)
          if ((ev.dwFlags & MOUSEEVENTF_ABSOLUTE) !== 0) {
            cursor3 = { x: 320, y: 240 }
          }
        }
        return count
      },
    }
    await expect(
      executeFastMouseBatch(
        [{ kind: 'click', x: 320, y: 240 }],
        ffi3,
        {
          speedProfile: 'instant',
          sleepMs: async () => {
            cursor3 = { x: 345, y: 240 }
          },
          assertHit: () => {},
          onBeforeClickDown: beforeClick3,
        },
      ),
    ).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(beforeClick3).not.toHaveBeenCalled()
    expect(sent3.some(f => (f & MOUSEEVENTF_LEFTDOWN) !== 0)).toBe(false)
  })

  it('trips physical kill-switch on corner_slam and human_mouse_takeover, releasing held buttons and aborting remaining steps', async () => {
    // 1. corner_slam at entry aborts immediately before any SendInput when cornerFailSafe is enabled.
    const entryCornerMock = createMockWin32MouseFfi({ initialCursor: { x: 1919, y: 0 } })
    const entryCornerRes = await executeFastMouseBatch(
      [{ kind: 'click', x: 500, y: 400 }],
      entryCornerMock.ffi,
      { speedProfile: 'instant', cornerFailSafe: true },
    )
    expect(entryCornerRes).toMatchObject({
      aborted: true,
      abortReason: 'corner_slam',
      executedSteps: 0,
      totalSteps: 1,
      dispatchedEvents: 0,
    })
    expect(entryCornerMock.calls).toHaveLength(0)

    // With cornerFailSafe disabled, starting in a corner does NOT trip corner_slam.
    const disabledCornerRes = await executeFastMouseBatch(
      [{ kind: 'click', x: 500, y: 400 }],
      entryCornerMock.ffi,
      { speedProfile: 'instant', cornerFailSafe: false },
    )
    expect(disabledCornerRes.aborted).toBe(false)
    expect(disabledCornerRes.executedSteps).toBe(1)

    // 2. corner_slam mid-drag releases held LEFT button immediately and aborts subsequent steps.
    let slamInjected = false
    const slamMock = createMockWin32MouseFfi({
      initialCursor: { x: 300, y: 300 },
      onSendInput: (_idx, events) => {
        if (!slamInjected && events.some(e => (e.dwFlags & MOUSEEVENTF_LEFTDOWN) !== 0)) {
          slamInjected = true
          slamMock.setCursorPos({ x: 0, y: 0 })
        }
      },
    })
    const slamRes = await executeFastMouseBatch(
      [
        { kind: 'drag', x: 300, y: 300, toX: 700, toY: 500, button: 'left' },
        { kind: 'click', x: 800, y: 500 },
      ],
      slamMock.ffi,
      { speedProfile: 'instant', cornerFailSafe: true, sleepMs: async () => {} },
    )
    expect(slamRes).toMatchObject({
      aborted: true,
      abortReason: 'corner_slam',
      executedSteps: 0,
      totalSteps: 2,
      finalPos: { x: 0, y: 0 },
    })
    expect(slamMock.calls.at(-1)?.events.some(e => (e.dwFlags & MOUSEEVENTF_LEFTUP) !== 0)).toBe(true)

    // 3. human_mouse_takeover (>= 36px away from expectedAiPos) mid-drag releases held RIGHT button and aborts remaining steps.
    let takeoverInjected = false
    const takeoverMock = createMockWin32MouseFfi({
      initialCursor: { x: 400, y: 400 },
      onSendInput: (_idx, events) => {
        if (!takeoverInjected && events.some(e => (e.dwFlags & MOUSEEVENTF_RIGHTDOWN) !== 0)) {
          takeoverInjected = true
          // Human yanks mouse 40px away (>= 36px threshold) from AI's drag origin (400, 400).
          takeoverMock.setCursorPos({ x: 440, y: 400 })
        }
      },
    })
    const takeoverRes = await executeFastMouseBatch(
      [
        { kind: 'drag', x: 400, y: 400, toX: 700, toY: 500, button: 'right' },
        { kind: 'click', x: 900, y: 500 },
      ],
      takeoverMock.ffi,
      { speedProfile: 'instant', sleepMs: async () => {} },
    )
    expect(takeoverRes).toMatchObject({
      aborted: true,
      abortReason: 'human_mouse_takeover',
      executedSteps: 0,
      totalSteps: 2,
      finalPos: { x: 440, y: 400 },
    })
    expect(takeoverMock.calls.at(-1)?.events.some(e => (e.dwFlags & MOUSEEVENTF_RIGHTUP) !== 0)).toBe(true)

    // 4. Pre-move cursor far from step 0 target does NOT falsely trip human_mouse_takeover (expectedAiPos is undefined before AI moves),
    //    and <36px jitter after AI moves does NOT trip human_mouse_takeover.
    const jitterMock = createMockWin32MouseFfi({
      initialCursor: { x: 100, y: 100 },
      onSendInput: (idx) => {
        if (idx === 0) jitterMock.setCursorPos({ x: 635, y: 400 }) // 35px from (600, 400) -> below 36px threshold
      },
    })
    const jitterRes = await executeFastMouseBatch(
      [
        { kind: 'click', x: 600, y: 400 },
        { kind: 'click', x: 650, y: 420 },
      ],
      jitterMock.ffi,
      { speedProfile: 'instant' },
    )
    expect(jitterRes.aborted).toBe(false)
    expect(jitterRes.executedSteps).toBe(2)
  })
})
