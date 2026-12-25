import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindowConstructorOptions, Rectangle } from 'electron'
import {
  CODRIVE_CORNER_SLAM_HUD_TEXT,
  CODRIVE_DOUBLE_ESC_HUD_TEXT,
  SPOTLIGHT_DOCUMENT_URL,
  SPOTLIGHT_LABELED_MIN_WINDOW_WIDTH,
  SPOTLIGHT_PADDING_TOP,
  SPOTLIGHT_PADDING_X,
  createGhostSpotlight,
  createObservationCoDriveBridge,
  shouldPetBeSkydivePassive,
  type CoDriveControlState,
  type CoDriveMuxSocket,
  type SpotlightWindowLike,
} from '../src/ghost-spotlight.ts'
import {
  buildPointTargetRect,
  formatSpotlightLabel,
  normalizeGhostSpotlightTarget,
  parseCoDriveFrame,
  resolveOverlayWindowLayout,
  toCoDrivePausedHudText,
  toHostCoDriveInterruptReason,
} from '../src/ghost-spotlight-protocol.ts'
import {
  RIM_TYPEKEYBOARD,
  RIM_TYPEMOUSE,
  VK_ESCAPE,
  createDesktopKillSwitchState,
  createWmInputLease,
  type DesktopKillSwitchReason,
  type WmInputInterruptEvent,
} from '../src/wm-input-lease.ts'
import type { PetCoDriveHudEvent } from '../src/pet-ipc.ts'

function makeRawMouseBuffer(hDevice: bigint, pointerSize: 4 | 8 = 8): Buffer {
  const hdrSize = pointerSize === 8 ? 24 : 16
  const buf = Buffer.alloc(hdrSize + 24)
  buf.writeUInt32LE(RIM_TYPEMOUSE, 0)
  buf.writeUInt32LE(buf.byteLength, 4)
  if (pointerSize === 8) buf.writeBigUInt64LE(hDevice, 8)
  else buf.writeUInt32LE(Number(hDevice & 0xffffffffn), 8)
  return buf
}

function makeRawKeyboardBuffer(hDevice: bigint, vKey: number, flags = 0, pointerSize: 4 | 8 = 8): Buffer {
  const hdrSize = pointerSize === 8 ? 24 : 16
  const buf = Buffer.alloc(hdrSize + 16)
  buf.writeUInt32LE(RIM_TYPEKEYBOARD, 0)
  buf.writeUInt32LE(buf.byteLength, 4)
  if (pointerSize === 8) buf.writeBigUInt64LE(hDevice, 8)
  else buf.writeUInt32LE(Number(hDevice & 0xffffffffn), 8)
  buf.writeUInt16LE(flags, hdrSize + 2)
  buf.writeUInt16LE(vKey, hdrSize + 6)
  return buf
}

class FakeSpotlightWindow extends EventEmitter implements SpotlightWindowLike {
  destroyed = false
  visible = false
  bounds: Rectangle = { x: 0, y: 0, width: 240, height: 120 }
  readonly executedScripts: string[] = []
  readonly nativeHandle = Buffer.alloc(8)

  constructor(readonly ctorOptions: BrowserWindowConstructorOptions) {
    super()
    this.nativeHandle.writeBigUInt64LE(0x22334n, 0)
  }

  readonly webContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: vi.fn(),
    executeJavaScript: vi.fn(async (code: string) => {
      this.executedScripts.push(code)
    }),
  })

  getNativeWindowHandle = (): Buffer => this.nativeHandle
  setIgnoreMouseEvents = vi.fn()
  setAlwaysOnTop = vi.fn()
  setBounds = vi.fn((next: Rectangle) => { this.bounds = { ...next } })
  getBounds = (): Rectangle => ({ ...this.bounds })
  showInactive = vi.fn(() => { this.visible = true })
  hide = vi.fn(() => { this.visible = false })
  destroy = vi.fn(() => {
    this.destroyed = true
    this.visible = false
    this.emit('closed')
  })
  isDestroyed = (): boolean => this.destroyed
  loadURL = vi.fn(async (_url: string) => {
    this.webContents.emit('did-finish-load')
  })
}

class FakeMuxSocket extends EventEmitter implements CoDriveMuxSocket {
  readonly sent: string[] = []
  closed = false

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {
    this.closed = true
    this.emit('close')
  }
}

function parseLastPushedViewState(win: FakeSpotlightWindow): Record<string, unknown> {
  const rawCall = win.executedScripts.at(-1)
  expect(rawCall).toBeDefined()
  const prefix = 'window.__dshSpotlightUpdate?.('
  expect(rawCall!.startsWith(prefix)).toBe(true)
  expect(rawCall!.endsWith(')')).toBe(true)
  return JSON.parse(rawCall!.slice(prefix.length, -1)) as Record<string, unknown>
}

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('Ghost Spotlight Skydive protocol, pure-coordinate bullseye, dry-run & fail-safe', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('normalizes coordinate-only targets with bullseye rect, ripple, and dry_run labels', () => {
    expect(buildPointTargetRect({ x: 640, y: 360 })).toEqual({ x: 616, y: 336, w: 48, h: 48 })
    expect(() => buildPointTargetRect({ x: Number.NaN, y: 10 })).toThrow(RangeError)
    expect(() => buildPointTargetRect({ x: 10, y: 10 }, 0)).toThrow(RangeError)

    const livePointOnly = normalizeGhostSpotlightTarget({
      point: { x: 640, y: 360 },
      ripple: true,
      phase: 'spotlight',
    })
    expect(livePointOnly).toEqual({
      rect: { x: 616, y: 336, w: 48, h: 48 },
      point: { x: 640, y: 360 },
      isPointOnly: true,
      phase: 'spotlight',
      mode: 'live',
      ripple: true,
      label: '点击 (640, 360)',
    })

    const dryRunPointOnly = normalizeGhostSpotlightTarget({
      point: { x: 640, y: 360 },
      mode: 'dry_run',
      phase: 'spotlight',
    })
    expect(dryRunPointOnly).toEqual({
      rect: { x: 616, y: 336, w: 48, h: 48 },
      point: { x: 640, y: 360 },
      isPointOnly: true,
      phase: 'spotlight',
      mode: 'dry_run',
      ripple: false,
      label: '预演：点击 (640, 360)',
    })

    expect(formatSpotlightLabel({ label: '预演：已存在前缀', mode: 'dry_run' })).toBe('预演：已存在前缀')
    expect(formatSpotlightLabel({ label: '点击「确认」', mode: 'dry_run' })).toBe('预演：点击「确认」')
    expect(formatSpotlightLabel({ mode: 'dry_run' })).toBe('预演：目标区域')

    // Invalid rect without point still returns null; invalid rect WITH valid point recovers via bullseye rect.
    expect(normalizeGhostSpotlightTarget({ rect: { x: 0, y: 0, w: 0, h: 20 }, phase: 'spotlight' })).toBeNull()
    expect(normalizeGhostSpotlightTarget({
      rect: { x: 0, y: 0, w: 0, h: 20 },
      point: { x: 100, y: 200 },
      phase: 'spotlight',
    })).toMatchObject({
      rect: { x: 76, y: 176, w: 48, h: 48 },
      point: { x: 100, y: 200 },
      isPointOnly: true,
    })

    // Element bounds + click coordinate keeps element rect while preserving bullseye point.
    const rectWithPoint = normalizeGhostSpotlightTarget({
      rect: { x: 400, y: 300, w: 120, h: 40 },
      point: { x: 460, y: 320 },
      ripple: true,
      phase: 'spotlight',
    })
    expect(rectWithPoint).toMatchObject({
      rect: { x: 400, y: 300, w: 120, h: 40 },
      point: { x: 460, y: 320 },
      isPointOnly: false,
      ripple: true,
    })

    const layout = resolveOverlayWindowLayout(
      { x: 616, y: 336, width: 48, height: 48 },
      { x: 640, y: 360 },
      dryRunPointOnly!,
    )
    expect(layout.dipBounds).toEqual({
      x: 616 - SPOTLIGHT_PADDING_X,
      y: 336 - SPOTLIGHT_PADDING_TOP,
      width: SPOTLIGHT_LABELED_MIN_WINDOW_WIDTH,
      height: 48 + SPOTLIGHT_PADDING_TOP + 12,
    })
    expect(layout.frame).toEqual({ x: SPOTLIGHT_PADDING_X, y: SPOTLIGHT_PADDING_TOP, w: 48, h: 48 })
    expect(layout.localPoint).toEqual({ x: SPOTLIGHT_PADDING_X + 24, y: SPOTLIGHT_PADDING_TOP + 24 })

    const parsedFrame = parseCoDriveFrame({
      active: true,
      sessionId: 'sess-skydive',
      phase: 'spotlight',
      screenCoords: { x: 640, y: 360 },
      mode: 'dry_run',
      ripple: true,
      label: '点击 (640, 360)',
    })
    expect(parsedFrame).toEqual({
      active: true,
      sessionId: 'sess-skydive',
      phase: 'spotlight',
      point: { x: 640, y: 360 },
      mode: 'dry_run',
      ripple: true,
      label: '点击 (640, 360)',
    })
    expect(parseCoDriveFrame({
      active: true,
      sessionId: 'sess-node',
      phase: 'spotlight',
      elementNode: { bounds: { x: 10, y: 20, w: 100, h: 30 } },
    })).toMatchObject({
      targetRect: { x: 10, y: 20, w: 100, h: 30 },
      mode: 'live',
      ripple: false,
    })
  })

  it('keeps Ghost Spotlight visible for pure-coordinate clicks, increments rippleSeq, and bridges watchCoDrive dry_run frames', async () => {
    const windows: FakeSpotlightWindow[] = []
    const spotlight = createGhostSpotlight({
      platform: 'linux',
      createWindow: (opts) => {
        const win = new FakeSpotlightWindow(opts)
        windows.push(win)
        return win
      },
      screenApi: {
        // 200% DPI secondary monitor at x >= 1920
        screenToDipPoint: pt => ({
          x: pt.x >= 1920 ? 1920 + (pt.x - 1920) / 2 : pt.x,
          y: pt.x >= 1920 ? pt.y / 2 : pt.y,
        }),
      },
    })

    // Coordinate-only dry_run click must NOT hide overlay; it renders dashed frame + bullseye + label.
    expect(spotlight.show({
      point: { x: 640, y: 360 },
      mode: 'dry_run',
      ripple: true,
      phase: 'spotlight',
    })).toBe(true)

    expect(windows).toHaveLength(1)
    const win = windows[0]!
    expect(win.loadURL).toHaveBeenCalledWith(SPOTLIGHT_DOCUMENT_URL)
    expect(spotlight.isVisible()).toBe(true)
    expect(win.hide).not.toHaveBeenCalled()
    expect(win.showInactive).toHaveBeenCalledTimes(1)
    expect(spotlight.getBounds()).toEqual({
      x: 616 - SPOTLIGHT_PADDING_X,
      y: 336 - SPOTLIGHT_PADDING_TOP,
      width: SPOTLIGHT_LABELED_MIN_WINDOW_WIDTH,
      height: 92,
    })
    expect(parseLastPushedViewState(win)).toEqual({
      visible: true,
      phase: 'spotlight',
      mode: 'dry_run',
      frame: { x: 12, y: 32, w: 48, h: 48 },
      label: '预演：点击 (640, 360)',
      point: { x: 36, y: 56 },
      ripple: true,
      rippleSeq: 1,
    })

    // Second click at identical coordinates increments rippleSeq so CSS click ripple replays cleanly.
    expect(spotlight.show({
      point: { x: 640, y: 360 },
      mode: 'live',
      ripple: true,
      phase: 'spotlight',
    })).toBe(true)
    expect(parseLastPushedViewState(win)).toEqual({
      visible: true,
      phase: 'spotlight',
      mode: 'live',
      frame: { x: 12, y: 32, w: 48, h: 48 },
      label: '点击 (640, 360)',
      point: { x: 36, y: 56 },
      ripple: true,
      rippleSeq: 2,
    })

    // Mixed-DPI coordinate-only click on 200% secondary display converts frame & bullseye to DIPs.
    expect(spotlight.show({
      point: { x: 2560, y: 400 },
      ripple: true,
      phase: 'spotlight',
    })).toBe(true)
    expect(parseLastPushedViewState(win)).toEqual({
      visible: true,
      phase: 'spotlight',
      mode: 'live',
      frame: { x: 12, y: 32, w: 24, h: 24 },
      label: '点击 (2560, 400)',
      point: { x: 24, y: 44 },
      ripple: true,
      rippleSeq: 3,
    })

    // Bridge watchCoDrive frame with point-only payload keeps spotlight visible and updates Pet gaze.
    const fakeSockets: FakeMuxSocket[] = []
    const publishedCoDrive: PetCoDriveHudEvent[] = []
    const takeover: string[] = []
    const lease = createWmInputLease({
      onInterrupt: () => {},
      registerHook: () => () => {},
    })
    const bridge = createObservationCoDriveBridge({
      spotlight,
      wmInputLease: lease,
      fetchFn: async (_input, init) => {
        const bodyText = typeof init?.body === 'string' ? init.body : '{}'
        const req = JSON.parse(bodyText) as { rpcId?: string }
        return new Response(JSON.stringify({
          type: 'server-response',
          rpcId: req.rpcId,
          result: { ok: true, value: { armed: true } },
        }), { status: 200 })
      },
      onTakeoverChange: (status) => { takeover.push(status) },
      pet: {
        isVisible: () => true,
        publishCoDrive: (ev) => {
          publishedCoDrive.push(ev)
          return true
        },
      },
      createSocket: () => {
        const s = new FakeMuxSocket()
        fakeSockets.push(s)
        return s
      },
    })

    bridge.connect('http://127.0.0.1:4123/?token=abc', 'dsh=cookie')
    const sock = fakeSockets[0]!
    sock.emit('open')
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'codrive',
      value: {
        active: true,
        sessionId: 'sess-skydive-1',
        phase: 'spotlight',
        point: { x: 640, y: 360 },
        mode: 'dry_run',
        ripple: true,
      },
    }))
    expect(lease.isActive()).toBe(true)
    expect(spotlight.isVisible()).toBe(true)
    expect(parseLastPushedViewState(win)).toMatchObject({
      visible: true,
      mode: 'dry_run',
      label: '预演：点击 (640, 360)',
      ripple: true,
    })
    expect(publishedCoDrive.at(-1)).toMatchObject({
      active: true,
      sessionId: 'sess-skydive-1',
      phase: 'spotlight',
      targetRect: { x: 616, y: 336, w: 48, h: 48 },
    })
    // Empty/missing takeoverId MUST NOT falsely advertise 'watching' takeover state.
    expect(takeover.at(-1)).toBeUndefined()
    // Once a real takeoverId is present on an armed lease, takeover reports 'watching'.
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'codrive',
      value: {
        active: true,
        sessionId: 'sess-skydive-1',
        takeoverId: 'tk-dry-run-1',
        phase: 'spotlight',
        point: { x: 640, y: 360 },
        mode: 'dry_run',
        ripple: true,
      },
    }))
    await vi.waitFor(() => { expect(takeover.at(-1)).toBe('watching') })
    lease.dispose()
    for (const phase of ['spotlight', 'background']) {
      sock.emit('message', JSON.stringify({
        type: 'item', streamId: 'codrive',
        value: { active: true, sessionId: 'sess-skydive-1', phase, point: { x: 640, y: 360 } },
      }))
    }
    expect(takeover.slice(-2)).toEqual(['unavailable', 'background'])

    bridge.dispose()
  })

  it('evaluates double-Esc (<600ms), timeout reset, active-lease single Esc, and 4px Corner Slam in createDesktopKillSwitchState', () => {
    expect(() => createDesktopKillSwitchState({ doubleEscWindowMs: 0 })).toThrow(RangeError)
    expect(() => createDesktopKillSwitchState({ cornerMarginPx: -1 })).toThrow(RangeError)

    const ks = createDesktopKillSwitchState({
      doubleEscWindowMs: 600,
      cornerMarginPx: 4,
      screenBounds: [
        { x: 0, y: 0, width: 1920, height: 1080 },
        { x: -1280, y: 0, width: 1280, height: 1080 },
      ],
    })

    // Global double-Esc (< 600ms) works even when no lease is active.
    expect(ks.recordEscape(1000, false)).toBeNull()
    expect(ks.recordEscape(1599, false)).toBe('double_escape')
    expect(ks.lastReason()).toBe('double_escape')

    // Consuming double-Esc resets window so the next press starts a new cycle.
    expect(ks.recordEscape(1700, false)).toBeNull()
    // Exact 600ms boundary (>= 600ms) times out and resets window rather than firing.
    expect(ks.recordEscape(2300, false)).toBeNull()
    expect(ks.recordEscape(2750, false)).toBe('double_escape')

    // Active spotlight lease still aborts immediately on single Esc, and a rapid follow-up Esc escalates.
    ks.reset()
    expect(ks.recordEscape(3000, true)).toBe('escape')
    expect(ks.lastReason()).toBe('escape')
    expect(ks.recordEscape(3250, false)).toBe('double_escape')
    expect(ks.lastReason()).toBe('double_escape')

    // Corner Slam <= 4px on all 4 corners of primary and secondary displays.
    const triggerPoints = [
      { x: 0, y: 0 },
      { x: 4, y: 4 },
      { x: 1916, y: 0 },
      { x: 1920, y: 4 },
      { x: 0, y: 1076 },
      { x: 4, y: 1080 },
      { x: 1916, y: 1076 },
      { x: 1919, y: 1079 },
      { x: -1278, y: 2 },
      { x: -2, y: 1078 },
    ]
    for (const pt of triggerPoints) {
      expect(ks.checkCursorPosition(pt)).toBe('corner_slam')
      expect(ks.lastReason()).toBe('corner_slam')
    }

    const safePoints = [
      { x: 5, y: 4 },
      { x: 4, y: 5 },
      { x: 1915, y: 4 },
      { x: 1916, y: 1075 },
      { x: 960, y: 2 },
      { x: 960, y: 540 },
      { x: -1285, y: 0 },
    ]
    for (const pt of safePoints) {
      expect(ks.checkCursorPosition(pt)).toBeNull()
    }

    // Disabling cornerFailSafe suppresses corner triggers while keeping toggleable control.
    ks.setCornerFailSafe(false)
    expect(ks.isCornerFailSafeEnabled()).toBe(false)
    expect(ks.checkCursorPosition({ x: 0, y: 0 })).toBeNull()
    ks.setCornerFailSafe(true)
    expect(ks.checkCursorPosition({ x: 0, y: 0 })).toBe('corner_slam')
  })

  it('triggers <10ms SendInput modifier release, records exact interrupt reasons, and maps Host panic over bridge', async () => {
    const interrupts: WmInputInterruptEvent[] = []
    const killSwitchReasons: DesktopKillSwitchReason[] = []
    const releaseSpy = vi.fn(() => true)
    let cursorPos = { x: 500, y: 500 }

    const lease = createWmInputLease({
      onInterrupt: (ev) => { interrupts.push(ev) },
      onKillSwitch: (reason) => { killSwitchReasons.push(reason) },
      releaseInputHook: releaseSpy,
      registerHook: () => () => {},
      cornerFailSafe: true,
      cornerMarginPx: 4,
      doubleEscWindowMs: 600,
      virtualScreenBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      getCursorPos: () => cursorPos,
      cornerPollIntervalMs: 0,
    })

    // 1. Physical mouse input records 'human_input' with wire reason 'wm_input' and skips releaseModifiers.
    expect(lease.startLease('sess-1')).toBe(true)
    expect(lease.handleRawInputBufferForTest(makeRawMouseBuffer(0x101n), 100)).toBe(true)
    expect(interrupts.at(-1)?.reason).toBe('wm_input')
    expect(lease.lastInterruptReason()).toBe('human_input')
    expect(releaseSpy).toHaveBeenCalledTimes(0)

    // 2. Hardware single Esc during active lease records 'escape', and follow-up Esc <600ms fires 'double_escape'.
    expect(lease.startLease('sess-2')).toBe(true)
    expect(lease.handleRawInputBufferForTest(makeRawKeyboardBuffer(0x99n, VK_ESCAPE, 0), 1000)).toBe(true)
    expect(interrupts.at(-1)?.reason).toBe('esc')
    expect(lease.lastInterruptReason()).toBe('escape')
    expect(lease.isActive()).toBe(false)

    expect(lease.handleRawInputBufferForTest(makeRawKeyboardBuffer(0x99n, VK_ESCAPE, 0), 1400)).toBe(true)
    expect(interrupts.at(-1)?.reason).toBe('double_escape')
    expect(lease.lastInterruptReason()).toBe('double_escape')
    expect(releaseSpy).toHaveBeenCalledTimes(2)

    // 3. Corner Slam via synthetic SendInput mouse move into (2, 2) triggers 'corner_slam' & SendInput release.
    expect(lease.startLease('sess-3')).toBe(true)
    cursorPos = { x: 2, y: 2 }
    expect(lease.handleRawInputBufferForTest(makeRawMouseBuffer(0x101n), 2000)).toBe(true)
    expect(interrupts.at(-1)?.reason).toBe('corner_slam')
    expect(lease.lastInterruptReason()).toBe('corner_slam')
    expect(interrupts.at(-1)?.elapsedMs).toBeLessThan(10)
    expect(releaseSpy).toHaveBeenCalledTimes(3)

    // 4. Direct cursor probe also triggers Corner Slam when active, and ignores non-corner coordinates.
    cursorPos = { x: 800, y: 600 }
    expect(lease.startLease('sess-4')).toBe(true)
    expect(lease.checkCursorPositionForTest({ x: 800, y: 600 })).toBe(false)
    expect(lease.checkCursorPositionForTest({ x: 1919, y: 1079 })).toBe(true)
    expect(lease.lastInterruptReason()).toBe('corner_slam')
    expect(killSwitchReasons).toEqual(['human_input', 'escape', 'double_escape', 'corner_slam', 'corner_slam'])

    // 5. Bridge translates double_escape & corner_slam to Host 'panic' while preserving precise HUD copy.
    const fakeSockets: FakeMuxSocket[] = []
    const publishedCoDrive: PetCoDriveHudEvent[] = []
    const spotlight = createGhostSpotlight({
      platform: 'linux',
      createWindow: opts => new FakeSpotlightWindow(opts),
      screenApi: { screenToDipPoint: pt => pt },
    })
    const bridge = createObservationCoDriveBridge({
      spotlight,
      wmInputLease: lease,
      pet: {
        isVisible: () => true,
        publishCoDrive: (ev) => {
          publishedCoDrive.push(ev)
          return true
        },
      },
      createSocket: () => {
        const s = new FakeMuxSocket()
        fakeSockets.push(s)
        return s
      },
    })
    bridge.connect('http://127.0.0.1:4123/?token=abc', 'dsh=cookie')
    const sock = fakeSockets[0]!
    sock.emit('open')

    bridge.handleWmInputInterrupt({
      sessionId: 'sess-5',
      reason: 'double_escape',
      elapsedMs: 0.4,
      releasedModifiers: true,
    })
    bridge.handleWmInputInterrupt({
      sessionId: 'sess-5',
      reason: 'corner_slam',
      elapsedMs: 0.3,
      releasedModifiers: true,
    })
    await flushMicrotasks()

    const interruptFrames = sock.sent
      .map(raw => JSON.parse(raw) as Record<string, unknown>)
      .filter(msg => msg.endpoint === 'avenloObservation/coDriveInterruptStream')
    expect(interruptFrames).toHaveLength(2)
    expect(interruptFrames[0]).toMatchObject({
      payload: { args: { input: { sessionId: 'sess-5', reason: 'panic' } } },
    })
    expect(interruptFrames[1]).toMatchObject({
      payload: { args: { input: { sessionId: 'sess-5', reason: 'panic' } } },
    })
    expect(publishedCoDrive.at(-2)).toMatchObject({
      reason: 'double_escape',
      hudText: '正在接管，等待停止确认…',
    })
    expect(publishedCoDrive.at(-1)).toMatchObject({
      reason: 'corner_slam',
      hudText: '正在接管，等待停止确认…',
    })
    expect(toCoDrivePausedHudText('double_escape')).toBe(CODRIVE_DOUBLE_ESC_HUD_TEXT)
    expect(toCoDrivePausedHudText('corner_slam')).toBe(CODRIVE_CORNER_SLAM_HUD_TEXT)
    expect(toHostCoDriveInterruptReason('double_escape')).toBe('panic')
    expect(toHostCoDriveInterruptReason('corner_slam')).toBe('panic')
    expect(toHostCoDriveInterruptReason('esc')).toBe('esc')
    expect(toHostCoDriveInterruptReason('wm_input')).toBe('wm_input')

    // 6. Active corner poll timer fires Corner Slam and stops cleanly on dispose.
    vi.useFakeTimers()
    let polledCursor = { x: 500, y: 500 }
    const pollInterrupts: WmInputInterruptEvent[] = []
    const pollLease = createWmInputLease({
      onInterrupt: (ev) => { pollInterrupts.push(ev) },
      releaseInputHook: () => true,
      registerHook: () => () => {},
      cornerFailSafe: true,
      virtualScreenBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      getCursorPos: () => polledCursor,
      cornerPollIntervalMs: 25,
    })
    expect(pollLease.startLease('sess-poll')).toBe(true)
    vi.advanceTimersByTime(50)
    expect(pollInterrupts).toHaveLength(0)
    polledCursor = { x: 0, y: 1079 }
    vi.advanceTimersByTime(25)
    expect(pollInterrupts).toHaveLength(1)
    expect(pollInterrupts[0]?.reason).toBe('corner_slam')
    expect(pollLease.isActive()).toBe(false)

    pollLease.dispose()
    bridge.dispose()

    // 7. CoDrive bridge opens watchSettings stream and dynamically syncs cornerFailSafe into wmInputLease.
    vi.useRealTimers()
    let liveCursor = { x: 0, y: 0 }
    const syncInterrupts: WmInputInterruptEvent[] = []
    const syncLease = createWmInputLease({
      onInterrupt: (ev) => { syncInterrupts.push(ev) },
      releaseInputHook: () => true,
      registerHook: () => () => {},
      cornerFailSafe: true,
      virtualScreenBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      getCursorPos: () => liveCursor,
      cornerPollIntervalMs: 0,
    })
    const syncSockets: FakeMuxSocket[] = []
    const syncSpotlight = createGhostSpotlight({
      platform: 'linux',
      createWindow: opts => new FakeSpotlightWindow(opts),
    })
    const syncBridge = createObservationCoDriveBridge({
      spotlight: syncSpotlight,
      wmInputLease: syncLease,
      pet: { isVisible: () => true, publishCoDrive: () => true },
      createSocket: () => {
        const s = new FakeMuxSocket()
        syncSockets.push(s)
        return s
      },
    })
    syncBridge.connect('http://127.0.0.1:41999', 'sid=sync')
    const syncSock = syncSockets[0]!
    syncSock.emit('open')

    const openEndpoints = syncSock.sent.map(raw => (JSON.parse(raw) as Record<string, unknown>).endpoint)
    expect(openEndpoints).toContain('avenloObservation/watchSettings')

    expect(syncLease.startLease('sess-sync')).toBe(true)
    // Disable cornerFailSafe live via watchSettings -> corner cursor does NOT trigger corner_slam.
    syncSock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'settings',
      value: { cornerFailSafe: false },
    }))
    expect(syncLease.checkCursorPositionForTest(liveCursor)).toBe(false)
    expect(syncInterrupts).toHaveLength(0)

    // Re-enable cornerFailSafe live via watchSettings -> corner cursor immediately triggers corner_slam.
    syncSock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'settings',
      value: { cornerFailSafe: true },
    }))
    liveCursor = { x: 1919, y: 1079 }
    expect(syncLease.checkCursorPositionForTest(liveCursor)).toBe(true)
    expect(syncInterrupts).toHaveLength(1)
    expect(syncInterrupts[0]?.reason).toBe('corner_slam')

    syncLease.dispose()
    syncSpotlight.dispose()
    syncBridge.dispose()
  })

  it('preserves Double-Esc fail-safe between Skydive actions (phase: paused) and disarms cleanly on turn_end', async () => {
    const interrupts: WmInputInterruptEvent[] = []
    let hookArmed = false
    let hookCb: ((buf: Uint8Array) => void) | undefined
    const lease = createWmInputLease({
      onInterrupt: (ev) => {
        interrupts.push(ev)
        bridge.handleWmInputInterrupt(ev)
      },
      releaseInputHook: () => true,
      registerHook: (cb) => {
        hookArmed = true
        hookCb = cb
        return () => {
          hookArmed = false
          hookCb = undefined
        }
      },
      doubleEscWindowMs: 600,
      cornerPollIntervalMs: 0,
    })

    const sockets: FakeMuxSocket[] = []
    const spotlight = createGhostSpotlight({
      platform: 'linux',
      createWindow: opts => new FakeSpotlightWindow(opts),
      screenApi: { screenToDipPoint: pt => pt },
    })
    const bridge = createObservationCoDriveBridge({
      spotlight,
      wmInputLease: lease,
      pet: { isVisible: () => true, publishCoDrive: () => true },
      fetchFn: async () => new Response(null, { status: 503 }),
      createSocket: () => {
        const s = new FakeMuxSocket()
        sockets.push(s)
        return s
      },
    })
    bridge.connect('http://127.0.0.1:41999', 'sid=esc-pause')
    const sock = sockets[0]!
    sock.emit('open')
    const codriveSub = sock.sent.map(raw => JSON.parse(raw) as Record<string, unknown>).find(m => m.endpoint === 'avenloObservation/watchCoDrive')!

    // Active spotlight -> paused between actions (reason omitted): lease pauses, Esc hook stays armed!
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: codriveSub.streamId,
      value: { active: true, sessionId: 'sess-pause-esc', phase: 'spotlight', point: { x: 100, y: 100 } },
    }))
    expect(lease.isActive()).toBe(true)
    expect(hookArmed).toBe(true)

    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: codriveSub.streamId,
      value: { active: false, sessionId: 'sess-pause-esc', phase: 'paused' },
    }))
    expect(lease.isActive()).toBe(false)
    expect(hookArmed).toBe(true)

    // Hardware double-Esc between actions while paused triggers double_escape & Host 'panic'.
    expect(lease.handleRawInputBufferForTest(makeRawKeyboardBuffer(0x99n, VK_ESCAPE, 0), 1000)).toBe(false)
    expect(lease.handleRawInputBufferForTest(makeRawKeyboardBuffer(0x99n, VK_ESCAPE, 0), 1300)).toBe(true)
    expect(interrupts.at(-1)).toMatchObject({ sessionId: 'sess-pause-esc', reason: 'double_escape' })
    const sentPanic = sock.sent
      .map(raw => JSON.parse(raw) as Record<string, unknown>)
      .filter(msg => msg.endpoint === 'avenloObservation/coDriveInterruptStream')
    expect(sentPanic.at(-1)).toMatchObject({
      payload: { args: { input: { sessionId: 'sess-pause-esc', reason: 'panic' } } },
    })

    // Between actions while paused, ordinary human input stays unblocked (only double-Esc stays armed);
    // once an active spotlight action resumes, ordinary human input immediately triggers wm_input takeover.
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: codriveSub.streamId,
      value: { active: false, sessionId: 'sess-gap', phase: 'paused', takeoverId: 'task-gap' },
    }))
    expect(lease.isActive()).toBe(false)
    expect(lease.activeSessionId()).toBeNull()
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: codriveSub.streamId,
      value: { active: true, sessionId: 'sess-gap', phase: 'spotlight', point: { x: 240, y: 240 }, takeoverId: 'task-gap' },
    }))
    expect(lease.activeSessionId()).toBe('sess-gap')
    expect(lease.isActive()).toBe(true)
    expect(lease.handleRawInputBufferForTest(makeRawKeyboardBuffer(1n, 0x41, 0), 1600)).toBe(true)
    expect(interrupts.at(-1)).toMatchObject({ reason: 'wm_input', sessionId: 'sess-gap' })

    // Re-arm and exit turn via reason='turn_end' -> disarms hook cleanly.
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: codriveSub.streamId,
      value: { active: true, sessionId: 'sess-end', phase: 'spotlight', point: { x: 200, y: 200 } },
    }))
    expect(hookArmed).toBe(true)
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: codriveSub.streamId,
      value: { active: false, sessionId: 'sess-end', phase: 'paused', reason: 'turn_end' },
    }))
    expect(hookArmed).toBe(false)
    expect(hookCb).toBeUndefined()
    expect(lease.handleRawInputBufferForTest(makeRawKeyboardBuffer(0n, VK_ESCAPE, 0), 2000)).toBe(false)
    expect(lease.handleRawInputBufferForTest(makeRawKeyboardBuffer(0n, VK_ESCAPE, 0), 2200)).toBe(false)

    lease.dispose()
    spotlight.dispose()
    bridge.dispose()
  })

  it('P1-10: coach annotation frame with takeoverId never arms wmInputLease mouse takeover', () => {
    const interrupts: WmInputInterruptEvent[] = []
    const lease = createWmInputLease({
      onInterrupt: (ev) => { interrupts.push(ev) },
      releaseInputHook: () => true,
      registerHook: () => () => {},
      cornerPollIntervalMs: 0,
    })
    const sockets: FakeMuxSocket[] = []
    const spotlight = createGhostSpotlight({
      platform: 'linux',
      createWindow: opts => new FakeSpotlightWindow(opts),
      screenApi: { screenToDipPoint: pt => pt },
    })
    const bridge = createObservationCoDriveBridge({
      spotlight,
      wmInputLease: lease,
      pet: { isVisible: () => true, publishCoDrive: () => true },
      createSocket: () => {
        const s = new FakeMuxSocket()
        sockets.push(s)
        return s
      },
    })
    bridge.connect('http://127.0.0.1:41999', 'sid=coach-annotate')
    const sock = sockets[0]!
    sock.emit('open')
    const codriveSub = sock.sent.map(raw => JSON.parse(raw) as Record<string, unknown>).find(m => m.endpoint === 'avenloObservation/watchCoDrive')!

    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: codriveSub.streamId,
      value: {
        active: true,
        sessionId: 'avenlo-skydive-coach-1',
        phase: 'spotlight',
        takeoverId: 'task-coach-1',
        point: { x: 320, y: 240 },
        annotation: { shape: 'circle', note: '点这里', accent: 'sky' },
      },
    }))
    expect(lease.isActive()).toBe(false)
    expect(interrupts).toHaveLength(0)

    lease.dispose()
    spotlight.dispose()
    bridge.dispose()
  })

  it('prefers structured IPC send over executeJavaScript, deduplicates view state, converts uniform-DPI points once, and skips idle corner bounds queries', () => {
    const send = vi.fn()
    const executeJavaScript = vi.fn(async () => {})
    const screenToDipPoint = vi.fn((pt: { x: number; y: number }) => ({ x: pt.x / 2, y: pt.y / 2 }))
    const spotlight = createGhostSpotlight({
      platform: 'linux',
      createWindow: (opts) => {
        const win = new FakeSpotlightWindow(opts)
        Object.assign(win.webContents, { send, executeJavaScript })
        return win
      },
      screenApi: { screenToDipPoint },
    })

    const target = {
      point: { x: 600, y: 400 },
      phase: 'spotlight' as const,
      mode: 'dry_run' as const,
      annotation: { shape: 'arrow' as const, accent: 'sky' as const, fromPoint: { x: 520, y: 340 } },
    }
    expect(spotlight.show(target)).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith('spotlight:update', expect.objectContaining({ visible: true, mode: 'dry_run' }))
    expect(executeJavaScript).not.toHaveBeenCalled()
    // Single convertPhysicalRectToDip(spannedRect) => 2 screenToDipPoint corner calls (topLeft + bottomRight).
    expect(screenToDipPoint).toHaveBeenCalledTimes(2)

    expect(spotlight.show(target)).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
    spotlight.dispose()

    vi.useFakeTimers()
    const virtualScreenBounds = vi.fn(() => [{ x: 0, y: 0, width: 1920, height: 1080 }])
    let cursor = { x: 500, y: 500 }
    const lease = createWmInputLease({
      onInterrupt: () => {},
      releaseInputHook: () => true,
      registerHook: () => () => {},
      cornerFailSafe: true,
      virtualScreenBounds,
      getCursorPos: () => cursor,
      cornerPollIntervalMs: 25,
    })
    expect(lease.startLease('sess-idle-poll')).toBe(true)
    const afterStart = virtualScreenBounds.mock.calls.length
    vi.advanceTimersByTime(25)
    expect(virtualScreenBounds).toHaveBeenCalledTimes(afterStart + 1)
    vi.advanceTimersByTime(100)
    expect(virtualScreenBounds).toHaveBeenCalledTimes(afterStart + 1)
    cursor = { x: 600, y: 500 }
    vi.advanceTimersByTime(25)
    expect(virtualScreenBounds).toHaveBeenCalledTimes(afterStart + 2)
    lease.dispose()
  })

  it('P1-5: cleans up failed loadURL window, defers 520ms pointerTimer until loaded, stops lease on reconnect, and interrupts activeLease.sessionId despite cross-session annotations', async () => {
    vi.useFakeTimers()
    // 1. loadURL failure destroys dead window and clears isVisible().
    let failedWin!: FakeSpotlightWindow
    const failSpotlight = createGhostSpotlight({
      platform: 'linux',
      createWindow: (opts) => {
        const win = new FakeSpotlightWindow(opts)
        win.loadURL = vi.fn(async () => { throw new Error('load_failed') })
        failedWin = win
        return win
      },
      screenApi: { screenToDipPoint: pt => pt },
    })
    expect(failSpotlight.show({ point: { x: 200, y: 200 }, phase: 'spotlight', mode: 'live' })).toBe(true)
    await Promise.resolve()
    await Promise.resolve()
    expect(failedWin.destroy).toHaveBeenCalled()
    expect(failSpotlight.isVisible()).toBe(false)
    failSpotlight.dispose()

    // 2. 520ms pointerTimer does NOT fire before did-finish-load; fires 520ms AFTER loaded.
    let resolveLoad!: () => void
    const deferredSpotlight = createGhostSpotlight({
      platform: 'linux',
      createWindow: (opts) => {
        const win = new FakeSpotlightWindow(opts)
        win.loadURL = vi.fn(() => new Promise<void>((resolve) => { resolveLoad = resolve }))
        return win
      },
      screenApi: { screenToDipPoint: pt => pt },
    })
    expect(deferredSpotlight.show({
      confirmedPointerSession: 'sess-ptr',
      point: { x: 300, y: 300 },
      phase: 'spotlight',
      mode: 'live',
      ripple: true,
    })).toBe(true)
    vi.advanceTimersByTime(600)
    expect(deferredSpotlight.isVisible()).toBe(true)
    resolveLoad()
    await Promise.resolve()
    await Promise.resolve()
    expect(deferredSpotlight.isVisible()).toBe(true)
    vi.advanceTimersByTime(525)
    expect(deferredSpotlight.isVisible()).toBe(false)
    deferredSpotlight.dispose()

    // 3. Cross-session annotation does NOT clobber activeLease.sessionId on reconnect interrupt,
    //    and bridge.connect() stops prior wmInputLease.
    const lease = createWmInputLease({
      onInterrupt: () => {},
      releaseInputHook: () => true,
      registerHook: () => () => {},
      cornerPollIntervalMs: 0,
    })
    const stopLeaseSpy = vi.spyOn(lease, 'stopLease')
    const takeoverStates: string[] = []
    const fetchInterrupts: Array<Record<string, unknown>> = []
    const sockets: FakeMuxSocket[] = []
    const spotlight = createGhostSpotlight({
      platform: 'linux',
      createWindow: opts => new FakeSpotlightWindow(opts),
      screenApi: { screenToDipPoint: pt => pt },
    })
    const bridge = createObservationCoDriveBridge({
      spotlight,
      wmInputLease: lease,
      onTakeoverChange: (next) => { takeoverStates.push(next) },
      pet: { isVisible: () => true, publishCoDrive: () => true },
      createSocket: () => {
        const s = new FakeMuxSocket()
        sockets.push(s)
        return s
      },
      fetchFn: async (url, init) => {
        const href = url
        type RpcBody = { rpcId?: string; payload?: { args?: { input?: Record<string, unknown> } } }
        const parsed = typeof init?.body === 'string' ? JSON.parse(init.body) as RpcBody : {}
        if (href.includes('confirmCoDriveLease')) {
          return new Response(JSON.stringify({ type: 'server-response', rpcId: parsed.rpcId, payload: { value: { armed: true } } }), { status: 200 })
        }
        if (href.includes('interruptCoDrive') && parsed.payload?.args?.input) {
          fetchInterrupts.push(parsed.payload.args.input)
        }
        return new Response(JSON.stringify({ type: 'server-response', rpcId: parsed.rpcId, payload: { value: { interrupted: true } } }), { status: 200 })
      },
    })
    bridge.connect('http://127.0.0.1:41999', 'sid=rc-1')
    const sock1 = sockets[0]!
    sock1.emit('open')
    const codriveSub = sock1.sent.map(raw => JSON.parse(raw) as Record<string, unknown>).find(m => m.endpoint === 'avenloObservation/watchCoDrive')!
    // Arm takeover for session A
    sock1.emit('message', JSON.stringify({
      type: 'item',
      streamId: codriveSub.streamId,
      value: { active: true, sessionId: 'sess-owner-A', phase: 'spotlight', takeoverId: 'tk-A', point: { x: 100, y: 100 } },
    }))
    // Cross-session annotation arrives for session B
    sock1.emit('message', JSON.stringify({
      type: 'item',
      streamId: codriveSub.streamId,
      value: {
        active: true, sessionId: 'sess-other-B', phase: 'spotlight',
        point: { x: 200, y: 200 }, annotation: { shape: 'circle', note: 'hint', accent: 'sky' },
      },
    }))
    // Reconnect drop must stop local lease without fabricating an esc interrupt (kernel owns WS_LOST).
    sock1.emit('close')
    await Promise.resolve()
    await Promise.resolve()
    expect(stopLeaseSpy).toHaveBeenCalled()
    expect(fetchInterrupts).toHaveLength(0)

    // Re-calling connect() while a lease is armed must stop wmInputLease AND emit onTakeoverChange('idle').
    vi.advanceTimersByTime(35_000)
    expect(sockets.length).toBeGreaterThanOrEqual(2)
    const sock2 = sockets.at(-1)!
    sock2.emit('open')
    const codriveSub2 = sock2.sent.map(raw => JSON.parse(raw) as Record<string, unknown>).find(m => m.endpoint === 'avenloObservation/watchCoDrive')!
    sock2.emit('message', JSON.stringify({
      type: 'item',
      streamId: codriveSub2.streamId,
      value: { active: true, sessionId: 'sess-owner-C', phase: 'spotlight', takeoverId: 'tk-C', point: { x: 120, y: 120 } },
    }))
    await Promise.resolve()
    await Promise.resolve()
    const stopsBeforeConnect = stopLeaseSpy.mock.calls.length
    takeoverStates.length = 0
    bridge.connect('http://127.0.0.1:41999', 'sid=rc-2')
    expect(stopLeaseSpy.mock.calls.length).toBeGreaterThan(stopsBeforeConnect)
    expect(takeoverStates).toContain('idle')

    lease.dispose()
    spotlight.dispose()
    bridge.dispose()
  })

  it('renders dry_run speculative pre-hover spotlight frames WITHOUT arming WM_INPUT hardware mouse takeover lease', () => {
    const lease = createWmInputLease({ onInterrupt: () => {}, platform: 'linux' })
    const startLeaseSpy = vi.spyOn(lease, 'startLease')
    const sockets: FakeMuxSocket[] = []
    const spotlight = createGhostSpotlight({
      platform: 'linux',
      createWindow: opts => new FakeSpotlightWindow(opts),
      screenApi: { screenToDipPoint: pt => pt },
    })
    const bridge = createObservationCoDriveBridge({
      spotlight,
      wmInputLease: lease,
      pet: { isVisible: () => true, publishCoDrive: () => true },
      createSocket: () => {
        const s = new FakeMuxSocket()
        sockets.push(s)
        return s
      },
      fetchFn: async () => new Response('{}', { status: 200 }),
    })
    bridge.connect('http://127.0.0.1:41999', 'sid=dry-spec-1')
    const sock = sockets[0]!
    sock.emit('open')
    const codriveSub = sock.sent.map(raw => JSON.parse(raw) as Record<string, unknown>).find(m => m.endpoint === 'avenloObservation/watchCoDrive')!
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: codriveSub.streamId,
      value: {
        active: true,
        sessionId: 'sess-speculative',
        phase: 'spotlight',
        mode: 'dry_run',
        ripple: false,
        point: { x: 640, y: 420 },
        label: '设置',
      },
    }))
    expect(spotlight.isVisible()).toBe(true)
    expect(startLeaseSpy).not.toHaveBeenCalled()

    lease.dispose()
    spotlight.dispose()
    bridge.dispose()
  })

  it('P1-5: shouldPetBeSkydivePassive pins click-through truth table and resets executing state on CoDrive disconnect', () => {
    const matrix: ReadonlyArray<readonly [CoDriveControlState | undefined, boolean]> = [
      [undefined, false],
      ['off', false],
      ['idle', false],
      ['executing', true],
      ['paused', false],
      ['revoked', false],
    ]
    for (const [controlState, expected] of matrix) {
      expect(
        shouldPetBeSkydivePassive(controlState),
        `controlState=${String(controlState)}`,
      ).toBe(expected)
    }

    // Disconnect / stream end / WS close while 'executing' must release controlState so pet & bar never stick passive.
    for (const trigger of ['close', 'stream_end', 'disconnect'] as const) {
      const states: CoDriveControlState[] = []
      const sockets: FakeMuxSocket[] = []
      const spotlight = createGhostSpotlight({
        platform: 'linux',
        createWindow: opts => new FakeSpotlightWindow(opts),
        screenApi: { screenToDipPoint: pt => pt },
      })
      const lease = createWmInputLease({
        onInterrupt: () => {},
        registerHook: () => () => {},
      })
      const bridge = createObservationCoDriveBridge({
        spotlight,
        wmInputLease: lease,
        onControlStateChange: (s) => { states.push(s) },
        pet: { isVisible: () => true, publishCoDrive: () => true },
        createSocket: () => {
          const s = new FakeMuxSocket()
          sockets.push(s)
          return s
        },
      })
      bridge.connect('http://127.0.0.1:41999', 'sid=dc')
      const sock = sockets[0]!
      sock.emit('open')
      sock.emit('message', JSON.stringify({
        type: 'item',
        streamId: 'codrive',
        value: { active: true, sessionId: 'sess-dc', phase: 'spotlight', controlState: 'executing', point: { x: 100, y: 100 } },
      }))
      expect(states.at(-1)).toBe('executing')
      expect(shouldPetBeSkydivePassive(states.at(-1))).toBe(true)

      if (trigger === 'close') sock.emit('close')
      else if (trigger === 'stream_end') sock.emit('message', JSON.stringify({ type: 'end', streamId: 'codrive' }))
      else bridge.disconnect()

      expect(shouldPetBeSkydivePassive(states.at(-1)), trigger).toBe(false)
      expect(states.at(-1), trigger).toBe(trigger === 'disconnect' ? 'idle' : 'paused')
      bridge.dispose()
      spotlight.dispose()
      lease.dispose()
    }
  })

  it('P1-2: resets stale executing controlState to idle on terminal panic/disabled/turn_end frames when controlState is omitted', () => {
    for (const reason of ['panic', 'disabled', 'turn_end'] as const) {
      const states: CoDriveControlState[] = []
      const sockets: FakeMuxSocket[] = []
      const spotlight = createGhostSpotlight({
        platform: 'linux',
        createWindow: opts => new FakeSpotlightWindow(opts),
        screenApi: { screenToDipPoint: pt => pt },
      })
      const lease = createWmInputLease({
        onInterrupt: () => {},
        registerHook: () => () => {},
      })
      const bridge = createObservationCoDriveBridge({
        spotlight,
        wmInputLease: lease,
        onControlStateChange: (s) => { states.push(s) },
        pet: { isVisible: () => true, publishCoDrive: () => true },
        createSocket: () => {
          const s = new FakeMuxSocket()
          sockets.push(s)
          return s
        },
      })
      try {
        bridge.connect('http://127.0.0.1:41999', `sid=term-${reason}`)
        const sock = sockets[0]!
        sock.emit('open')
        sock.emit('message', JSON.stringify({
          type: 'item',
          streamId: 'codrive',
          value: { active: true, sessionId: `sess-${reason}`, phase: 'spotlight', controlState: 'executing', point: { x: 100, y: 100 } },
        }))
        expect(states).toEqual(['executing'])

        // Terminal frame with omitted controlState must reset stale 'executing' to 'idle'.
        sock.emit('message', JSON.stringify({
          type: 'item',
          streamId: 'codrive',
          value: { active: false, sessionId: `sess-${reason}`, phase: 'paused', reason },
        }))
        expect(states, reason).toEqual(['executing', 'idle'])

        // Terminal frame while already non-executing ('paused') must not emit a spurious 'idle'.
        sock.emit('message', JSON.stringify({
          type: 'item',
          streamId: 'codrive',
          value: { active: false, sessionId: `sess-${reason}`, phase: 'paused', controlState: 'paused' },
        }))
        sock.emit('message', JSON.stringify({
          type: 'item',
          streamId: 'codrive',
          value: { active: false, sessionId: `sess-${reason}`, phase: 'paused', reason },
        }))
        expect(states, `${reason}-paused`).toEqual(['executing', 'idle', 'paused'])

        // Explicit controlState on a terminal frame takes precedence over implicit 'idle'.
        sock.emit('message', JSON.stringify({
          type: 'item',
          streamId: 'codrive',
          value: { active: true, sessionId: `sess-${reason}`, phase: 'spotlight', controlState: 'executing', point: { x: 100, y: 100 } },
        }))
        sock.emit('message', JSON.stringify({
          type: 'item',
          streamId: 'codrive',
          value: { active: false, sessionId: `sess-${reason}`, phase: 'paused', reason, controlState: 'revoked' },
        }))
        expect(states, `${reason}-explicit`).toEqual(['executing', 'idle', 'paused', 'executing', 'revoked'])
      } finally {
        bridge.dispose()
        spotlight.dispose()
        lease.dispose()
      }
    }
  })

  it('destroys and recreates spotlight window on render-process-gone/preload-error and skips pushes to destroyed webContents', async () => {
    const created: Array<FakeSpotlightWindow & { webContents: FakeSpotlightWindow['webContents'] & { isDestroyed?: () => boolean } }> = []
    let contentsDestroyed = false
    const spotlight = createGhostSpotlight({
      platform: 'linux',
      createWindow: (opts) => {
        const win = new FakeSpotlightWindow(opts) as FakeSpotlightWindow & {
          webContents: FakeSpotlightWindow['webContents'] & { isDestroyed?: () => boolean }
        }
        win.webContents.isDestroyed = () => contentsDestroyed
        created.push(win)
        return win
      },
      screenApi: { screenToDipPoint: pt => pt },
    })

    expect(spotlight.show({ point: { x: 100, y: 100 }, phase: 'spotlight', mode: 'live' })).toBe(true)
    await flushMicrotasks()
    expect(created).toHaveLength(1)
    expect(spotlight.hasWindow?.()).toBe(true)

    // render-process-gone destroys the dead window and clears state so show() recreates a fresh one.
    created[0]!.webContents.emit('render-process-gone', {}, { reason: 'crashed' })
    expect(created[0]!.destroy).toHaveBeenCalledOnce()
    expect(spotlight.hasWindow?.()).toBe(false)
    expect(spotlight.isVisible()).toBe(false)

    expect(spotlight.show({ point: { x: 140, y: 140 }, phase: 'spotlight', mode: 'live' })).toBe(true)
    await flushMicrotasks()
    expect(created).toHaveLength(2)

    // preload-error also destroys and resets the window reference.
    created[1]!.webContents.emit('preload-error', {}, '/preload.cjs', new Error('boom'))
    expect(created[1]!.destroy).toHaveBeenCalledOnce()
    expect(spotlight.hasWindow?.()).toBe(false)

    // Destroyed webContents must not receive executeJavaScript/send calls even if window isn't destroyed yet.
    expect(spotlight.show({ point: { x: 180, y: 180 }, phase: 'spotlight', mode: 'live' })).toBe(true)
    await flushMicrotasks()
    expect(created).toHaveLength(3)
    created[2]!.webContents.executeJavaScript.mockClear()
    contentsDestroyed = true
    expect(spotlight.show({ point: { x: 220, y: 220 }, phase: 'spotlight', mode: 'live' })).toBe(true)
    expect(created[2]!.webContents.executeJavaScript).not.toHaveBeenCalled()
    spotlight.dispose()
  })
})
