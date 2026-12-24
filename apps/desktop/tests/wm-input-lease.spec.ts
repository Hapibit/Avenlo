import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindowConstructorOptions, Rectangle } from 'electron'
import {
  CODRIVE_PAUSED_HUD_TEXT,
  GWL_EXSTYLE,
  SPOTLIGHT_DOCUMENT_URL,
  SPOTLIGHT_IDLE_DISPOSE_DELAY_MS,
  SPOTLIGHT_PADDING_BOTTOM,
  SPOTLIGHT_PADDING_TOP,
  SPOTLIGHT_PADDING_X,
  WS_EX_NOACTIVATE,
  WS_EX_TOOLWINDOW,
  WS_EX_TRANSPARENT,
  computeSpotlightDipBounds,
  createGhostSpotlight,
  createObservationCoDriveBridge,
  type CoDriveMuxSocket,
  type SpotlightWindowLike,
} from '../src/ghost-spotlight.ts'
import { applyNonActivatingWin32OverlayStyles, applyWin32ToolWindowStyle } from '../src/ghost-spotlight-win32.ts'
import {
  DEFAULT_MOUSE_DEADZONE_WINDOW_MS,
  HWND_MESSAGE,
  MODIFIER_VIRTUAL_KEYS,
  RID_INPUT,
  RIDEV_INPUTSINK,
  RIDEV_REMOVE,
  RIM_TYPEKEYBOARD,
  RIM_TYPEMOUSE,
  VK_ESCAPE,
  buildModifierReleaseInputs,
  buildRawInputDeviceBuffer,
  createWmInputLease,
  parseRawInputBuffer,
  stepMouseDeadzone,
  type WmInputInterruptEvent,
} from '../src/wm-input-lease.ts'
import { PET_IPC, type PetCoDriveHudEvent, type PetR2ConfirmPayload } from '../src/pet-ipc.ts'

function makeRawMouseBuffer(hDevice: bigint, pointerSize: 4 | 8 = 8): Buffer {
  const hdrSize = pointerSize === 8 ? 24 : 16
  const buf = Buffer.alloc(hdrSize + 24)
  buf.writeUInt32LE(RIM_TYPEMOUSE, 0)
  buf.writeUInt32LE(buf.byteLength, 4)
  if (pointerSize === 8) {
    buf.writeBigUInt64LE(hDevice, 8)
  } else {
    buf.writeUInt32LE(Number(hDevice & 0xffffffffn), 8)
  }
  return buf
}

function makeRawKeyboardBuffer(hDevice: bigint, vKey: number, flags = 0, pointerSize: 4 | 8 = 8): Buffer {
  const hdrSize = pointerSize === 8 ? 24 : 16
  const buf = Buffer.alloc(hdrSize + 16)
  buf.writeUInt32LE(RIM_TYPEKEYBOARD, 0)
  buf.writeUInt32LE(buf.byteLength, 4)
  if (pointerSize === 8) {
    buf.writeBigUInt64LE(hDevice, 8)
  } else {
    buf.writeUInt32LE(Number(hDevice & 0xffffffffn), 8)
  }
  buf.writeUInt16LE(flags, hdrSize + 2)
  buf.writeUInt16LE(vKey, hdrSize + 6)
  return buf
}

class FakeSpotlightWindow extends EventEmitter implements SpotlightWindowLike {
  destroyed = false
  visible = false
  bounds: Rectangle = { x: 0, y: 0, width: 240, height: 120 }
  readonly ignoredCalls: boolean[] = []
  readonly topmostCalls: Array<{ readonly flag: boolean; readonly level: string | undefined }> = []
  readonly executedScripts: string[] = []
  readonly loadedUrls: string[] = []
  readonly nativeHandle = Buffer.alloc(8)

  constructor(readonly ctorOptions: BrowserWindowConstructorOptions) {
    super()
    this.nativeHandle.writeBigUInt64LE(0x12345n, 0)
  }

  readonly webContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: vi.fn(),
    executeJavaScript: vi.fn(async (code: string) => {
      this.executedScripts.push(code)
    }),
  })

  getNativeWindowHandle = (): Buffer => this.nativeHandle
  setIgnoreMouseEvents = vi.fn((ignore: boolean) => { this.ignoredCalls.push(ignore) })
  setAlwaysOnTop = vi.fn((flag: boolean, level?: string) => { this.topmostCalls.push({ flag, level }) })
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
  loadURL = vi.fn(async (url: string) => {
    this.loadedUrls.push(url)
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

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('WM_INPUT hardware lease and Ghost Spotlight host runtime', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('discriminates physical hardware hDevice !== 0 vs SendInput hDevice === 0, triggers VK_ESCAPE stop in <10ms, and enforces zero keylogging', () => {
    // Zero-keylogging classification contract: arbitrary keys (e.g. 'A' = 0x41) never expose key values
    const alphaRaw = parseRawInputBuffer(makeRawKeyboardBuffer(0x99n, 0x41), 8)
    expect(alphaRaw).toEqual({ dwType: RIM_TYPEKEYBOARD, hDevice: 0x99n, isEscapeKey: false })
    expect(Object.keys(alphaRaw!)).toEqual(['dwType', 'hDevice', 'isEscapeKey'])

    const escRaw = parseRawInputBuffer(makeRawKeyboardBuffer(0x99n, VK_ESCAPE), 8)
    expect(escRaw).toEqual({ dwType: RIM_TYPEKEYBOARD, hDevice: 0x99n, isEscapeKey: true })

    let registeredCallback: ((buf: Uint8Array) => void) | undefined
    let hookActive = false
    const releaseSpy = vi.fn(() => true)
    const interrupts: WmInputInterruptEvent[] = []

    const lease = createWmInputLease({
      onInterrupt: (event) => { interrupts.push(event) },
      releaseInputHook: releaseSpy,
      registerHook: (cb) => {
        hookActive = true
        registeredCallback = cb
        return () => {
          hookActive = false
          registeredCallback = undefined
        }
      },
    })

    // Before startLease, WM_INPUT hook must NOT be active
    expect(hookActive).toBe(false)
    expect(lease.isActive()).toBe(false)

    // Activate lease for Tier-2 control session
    expect(lease.startLease('sess-co-1')).toBe(true)
    expect(hookActive).toBe(true)
    expect(lease.isActive()).toBe(true)
    expect(lease.activeSessionId()).toBe('sess-co-1')

    // AI SendInput (hDevice === 0n) for mouse & non-Esc keyboard MUST NOT self-interrupt
    expect(lease.handleRawInputBufferForTest(makeRawMouseBuffer(0n))).toBe(false)
    expect(lease.handleRawInputBufferForTest(makeRawKeyboardBuffer(0n, 0x41))).toBe(false)
    expect(interrupts).toHaveLength(0)
    expect(hookActive).toBe(true)
    expect(releaseSpy).not.toHaveBeenCalled()

    // Real physical mouse input (hDevice !== 0n) interrupts synchronously in <10ms & tears down hook
    const startMs = performance.now()
    registeredCallback!(makeRawMouseBuffer(0x1001n))
    const totalMs = performance.now() - startMs

    expect(totalMs).toBeLessThan(10)
    expect(hookActive).toBe(false)
    expect(lease.isActive()).toBe(false)
    // Human wm_input takeover MUST NOT call releaseModifiers() to disturb the human's own key/mouse press.
    expect(releaseSpy).not.toHaveBeenCalled()
    expect(interrupts).toHaveLength(1)
    expect(interrupts[0]!.elapsedMs).toBeGreaterThanOrEqual(0)
    expect(interrupts[0]!.elapsedMs).toBeLessThan(10)
    expect(interrupts[0]).toStrictEqual({
      sessionId: 'sess-co-1',
      reason: 'wm_input',
      elapsedMs: interrupts[0]!.elapsedMs,
      releasedModifiers: true,
    })

    // Re-arm lease and verify VK_ESCAPE keeps custom hook alive for 600ms double_escape escalation
    expect(lease.startLease('sess-co-2')).toBe(true)
    expect(hookActive).toBe(true)
    registeredCallback!(makeRawKeyboardBuffer(0x99n, VK_ESCAPE, 0))
    expect(hookActive).toBe(true)
    expect(lease.isActive()).toBe(false)
    expect(releaseSpy).toHaveBeenCalledTimes(1)
    expect(interrupts).toHaveLength(2)
    expect(interrupts[1]!.elapsedMs).toBeGreaterThanOrEqual(0)
    expect(interrupts[1]!.elapsedMs).toBeLessThan(10)
    expect(interrupts[1]).toStrictEqual({
      sessionId: 'sess-co-2',
      reason: 'esc',
      elapsedMs: interrupts[1]!.elapsedMs,
      releasedModifiers: true,
    })

    // Second Esc within 600ms fires double_escape and tears down the custom hook
    registeredCallback!(makeRawKeyboardBuffer(0x99n, VK_ESCAPE, 0))
    expect(hookActive).toBe(false)
    expect(releaseSpy).toHaveBeenCalledTimes(2)
    expect(interrupts).toHaveLength(3)
    expect(interrupts[2]).toMatchObject({
      sessionId: 'sess-co-2',
      reason: 'double_escape',
      releasedModifiers: true,
    })

    // Clean stopLease when no interrupt occurred
    expect(lease.startLease('sess-co-3')).toBe(true)
    expect(hookActive).toBe(true)
    lease.stopLease()
    expect(hookActive).toBe(false)
    expect(interrupts).toHaveLength(3)

    lease.dispose()
  })

  it('builds held-only Win32 SendInput key-up packets with ZERO phantom mouse-up events and invokes Win32 RAWINPUT APIs via loadWin32Koffi', async () => {
    const inputsBuf = buildModifierReleaseInputs(8)
    expect(inputsBuf.byteLength).toBe(MODIFIER_VIRTUAL_KEYS.length * 40)

    const extendedKeys = new Set<number>([0xa3, 0xa5, 0x5b, 0x5c])
    const decodedVks: number[] = []
    for (let i = 0; i < MODIFIER_VIRTUAL_KEYS.length; i += 1) {
      const base = i * 40
      expect(inputsBuf.readUInt32LE(base)).toBe(1) // INPUT_KEYBOARD only (never INPUT_MOUSE)
      const vk = inputsBuf.readUInt16LE(base + 8)
      decodedVks.push(vk)
      const flags = inputsBuf.readUInt32LE(base + 12)
      const expectedFlags = 0x0002 | (extendedKeys.has(vk) ? 0x0001 : 0)
      expect(flags).toBe(expectedFlags)
    }
    expect(decodedVks).toEqual([...MODIFIER_VIRTUAL_KEYS])

    const regDeviceBuf = buildRawInputDeviceBuffer(0xabcdefn, false, 8)
    expect(regDeviceBuf.readUInt16LE(2)).toBe(0x02) // Mouse
    expect(regDeviceBuf.readUInt32LE(4)).toBe(RIDEV_INPUTSINK)
    expect(regDeviceBuf.readBigUInt64LE(8)).toBe(0xabcdefn)
    expect(regDeviceBuf.readUInt16LE(18)).toBe(0x06) // Keyboard
    expect(regDeviceBuf.readUInt32LE(20)).toBe(RIDEV_INPUTSINK)
    expect(regDeviceBuf.readBigUInt64LE(24)).toBe(0xabcdefn)

    const unregDeviceBuf = buildRawInputDeviceBuffer(0n, true, 8)
    expect(unregDeviceBuf.readUInt32LE(4)).toBe(RIDEV_REMOVE)
    expect(unregDeviceBuf.readBigUInt64LE(8)).toBe(0n)

    // Verify full koffi lifecycle wiring without bare `import 'koffi'`
    const registerRawInputDevicesSpy = vi.fn((_devices: Uint8Array, _count: number, _cbSize: number) => true)
    const createWindowExWSpy = vi.fn((...args: unknown[]) => {
      expect(args[8]).toBe(HWND_MESSAGE)
      return 0x5555n
    })
    const destroyWindowSpy = vi.fn(() => true)
    const unregisterClassSpy = vi.fn(() => true)
    const unregisterCbSpy = vi.fn()
    const sendInputSpy = vi.fn((count: number, _buf: Uint8Array, _cbSize: number) => count)
    const heldModifiers = new Set<number>()

    const fakeKoffi = {
      load: (dll: string) => ({
        func: (sig: string) => {
          if (dll === 'kernel32.dll' && sig.includes('GetModuleHandleW')) return () => 0x7000n
          if (sig.includes('DefWindowProcW')) return () => 0n
          if (sig.includes('RegisterClassExW')) return () => 42
          if (sig.includes('CreateWindowExW')) return createWindowExWSpy
          if (sig.includes('DestroyWindow')) return destroyWindowSpy
          if (sig.includes('UnregisterClassW')) return unregisterClassSpy
          if (sig.includes('RegisterRawInputDevices')) return registerRawInputDevicesSpy
          if (sig.includes('GetRawInputData')) return () => 0
          if (sig.includes('GetAsyncKeyState')) return (vk: number) => (heldModifiers.has(vk) ? 0x8000 : 0)
          if (sig.includes('SendInput')) return sendInputSpy
          return () => 0
        },
      }),
      address: (value: unknown) => (typeof value === 'bigint' ? value : 0x8000n),
      proto: () => ({}),
      pointer: () => ({}),
      register: () => ({ id: 'cb-1' }),
      unregister: unregisterCbSpy,
    }

    const lease = createWmInputLease({
      platform: 'win32',
      arch: 'x64',
      loadKoffi: () => fakeKoffi,
      onInterrupt: () => {},
    })

    expect(lease.startLease('win32-sess')).toBe(true)
    expect(registerRawInputDevicesSpy).toHaveBeenCalledTimes(1)

    // When no modifier is held, releaseModifiers() returns true WITHOUT calling SendInput.
    expect(lease.releaseModifiers()).toBe(true)
    expect(sendInputSpy).not.toHaveBeenCalled()

    // When ONLY VK_LCONTROL (0xa2) and VK_RWIN (0x5c) are held, SendInput receives ONLY those 2 key-up entries (ZERO mouse-up).
    heldModifiers.add(0xa2)
    heldModifiers.add(0x5c)
    expect(lease.releaseModifiers()).toBe(true)
    expect(sendInputSpy).toHaveBeenCalledTimes(1)
    expect(sendInputSpy).toHaveBeenCalledWith(2, expect.any(Buffer), 40)
    const sentBuf = sendInputSpy.mock.calls[0]![1] as Buffer
    expect(sentBuf.readUInt32LE(0)).toBe(1)
    expect(sentBuf.readUInt16LE(8)).toBe(0xa2)
    expect(sentBuf.readUInt32LE(12)).toBe(0x0002)
    expect(sentBuf.readUInt32LE(40)).toBe(1)
    expect(sentBuf.readUInt16LE(48)).toBe(0x5c)
    expect(sentBuf.readUInt32LE(52)).toBe(0x0003)

    // Short SendInput returns false.
    sendInputSpy.mockReturnValueOnce(1)
    expect(lease.releaseModifiers()).toBe(false)

    // Human wm_input takeover does NOT emit SendInput even when human is holding a modifier.
    sendInputSpy.mockClear()
    expect(lease.handleRawInputBufferForTest(makeRawMouseBuffer(0x2001n))).toBe(true)
    expect(sendInputSpy).not.toHaveBeenCalled()

    // Fallback when GetAsyncKeyState cannot bind: NEVER blind-fires VK_LWIN/VK_RWIN/VK_MENU/mouse-up.
    const fallbackSendSpy = vi.fn((count: number, _buf: Uint8Array, _cbSize: number) => count)
    const fallbackLease = createWmInputLease({
      platform: 'win32',
      arch: 'x64',
      onInterrupt: () => {},
      loadKoffi: () => ({
        load: () => ({
          func: (sig: string) => {
            if (sig.includes('GetAsyncKeyState')) throw new Error('missing GetAsyncKeyState')
            if (sig.includes('SendInput')) return fallbackSendSpy
            return () => 0
          },
        }),
        address: (value: unknown) => (typeof value === 'bigint' ? value : 0x8000n),
        proto: () => ({}),
        pointer: () => ({}),
        register: () => ({ id: 'cb-fb' }),
        unregister: () => {},
      }),
    })
    expect(fallbackLease.releaseModifiers()).toBe(true)
    expect(fallbackSendSpy).toHaveBeenCalledTimes(1)
    const fbCount = fallbackSendSpy.mock.calls[0]![0]
    const fbBuf = fallbackSendSpy.mock.calls[0]![1] as Buffer
    const fbVks: number[] = []
    for (let i = 0; i < fbCount; i += 1) {
      expect(fbBuf.readUInt32LE(i * 40)).toBe(1) // INPUT_KEYBOARD only
      fbVks.push(fbBuf.readUInt16LE(i * 40 + 8))
    }
    for (const forbiddenVk of [0x12, 0xa4, 0xa5, 0x5b, 0x5c]) {
      expect(fbVks).not.toContain(forbiddenVk)
    }
    fallbackLease.dispose()

    lease.stopLease()
    expect(registerRawInputDevicesSpy).toHaveBeenCalledTimes(2)
    expect(createWindowExWSpy).toHaveBeenCalledTimes(1)
    // Persistent HWND_MESSAGE remains alive across stopLease() (RIDEV_REMOVE only).
    expect(destroyWindowSpy).toHaveBeenCalledTimes(0)
    expect(unregisterClassSpy).toHaveBeenCalledTimes(0)
    expect(unregisterCbSpy).toHaveBeenCalledTimes(0)

    // Re-arming reuses the existing HWND_MESSAGE without recreating the Win32 window.
    expect(lease.startLease('win32-sess-2')).toBe(true)
    expect(createWindowExWSpy).toHaveBeenCalledTimes(1)
    expect(registerRawInputDevicesSpy).toHaveBeenCalledTimes(3)

    // Only dispose() tears down the persistent window, class, and koffi callback.
    lease.dispose()
    expect(registerRawInputDevicesSpy).toHaveBeenCalledTimes(4)
    expect(destroyWindowSpy).toHaveBeenCalledTimes(1)
    expect(unregisterClassSpy).toHaveBeenCalledTimes(1)
    expect(unregisterCbSpy).toHaveBeenCalledTimes(1)

    // startLease returns false with activeSession === null when RegisterRawInputDevices fails.
    let regShouldFail = true
    const failInterruptSpy = vi.fn()
    let failWndProc: ((hwnd: bigint, msg: number, wParam: bigint, lParam: bigint) => bigint) | undefined
    const epochLease = createWmInputLease({
      platform: 'win32',
      arch: 'x64',
      onInterrupt: failInterruptSpy,
      loadKoffi: () => ({
        load: () => ({
          func: (sig: string) => {
            if (sig.includes('GetModuleHandleW')) return () => 0x1000n
            if (sig.includes('RegisterClassExW')) return () => 42
            if (sig.includes('CreateWindowExW')) return () => 0x7777n
            if (sig.includes('DefWindowProcW')) return () => 0n
            if (sig.includes('RegisterRawInputDevices')) return () => !regShouldFail
            if (sig.includes('GetRawInputData')) {
              return (_hRaw: bigint, _cmd: number, outBuf: Buffer, pcbSize: Uint32Array) => {
                const pkt = makeRawMouseBuffer(0x909n)
                pkt.copy(outBuf, 0)
                pcbSize[0] = pkt.byteLength
                return pkt.byteLength
              }
            }
            return () => 0
          },
        }),
        address: (v: unknown) => (typeof v === 'bigint' ? v : 0x9000n),
        proto: () => ({}),
        pointer: () => ({}),
        register: (fn: (hwnd: bigint, msg: number, wParam: bigint, lParam: bigint) => bigint) => {
          failWndProc = fn
          return { id: 'cb-epoch' }
        },
        unregister: () => {},
      }),
    })
    expect(epochLease.startLease('sess-fail-reg')).toBe(false)
    expect(epochLease.isActive()).toBe(false)
    expect(epochLease.activeSessionId()).toBeNull()

    // Atomic leaseEpoch fencing: stopLease() -> startLease(newSession) before microtask drain does NOT interrupt newSession.
    regShouldFail = false
    expect(epochLease.startLease('sess-old')).toBe(true)
    failWndProc!(0x7777n, 0x00ff, 0n, 9n)
    epochLease.stopLease()
    expect(epochLease.startLease('sess-new')).toBe(true)
    await Promise.resolve()
    expect(failInterruptSpy).not.toHaveBeenCalled()
    expect(epochLease.isActive()).toBe(true)
    expect(epochLease.activeSessionId()).toBe('sess-new')
    epochLease.dispose()
  })

  it('creates click-through Ghost Spotlight with mixed-DPI convertPhysicalRectToDip bounds and Win32 extended styles', () => {
    const fakeWindows: FakeSpotlightWindow[] = []
    let writtenExStyle = 0n
    const setWindowPosSpy = vi.fn(() => true)

    const spotlight = createGhostSpotlight({
      platform: 'win32',
      arch: 'x64',
      loadKoffi: () => ({
        load: () => ({
          func: (sig: string) => {
            if (sig.includes('GetWindowLongPtrW')) return () => 0x00000008n // WS_EX_TOPMOST
            if (sig.includes('SetWindowLongPtrW')) {
              return (_hwnd: bigint, index: number, val: bigint) => {
                expect(index).toBe(GWL_EXSTYLE)
                writtenExStyle = val
                return 0n
              }
            }
            if (sig.includes('SetWindowPos')) return setWindowPosSpy
            return () => 0
          },
        }),
      }),
      createWindow: (opts) => {
        const win = new FakeSpotlightWindow(opts)
        fakeWindows.push(win)
        return win
      },
      screenApi: {
        // Simulate 200% DPI secondary monitor at x >= 1920
        screenToDipPoint: pt => ({
          x: pt.x >= 1920 ? 1920 + (pt.x - 1920) / 2 : pt.x,
          y: pt.x >= 1920 ? pt.y / 2 : pt.y,
        }),
      },
    })

    expect(() => createGhostSpotlight({ documentUrl: 'https://evil.example/spotlight.html' })).toThrow(/spotlight\.html/)

    // Lazy creation: no BrowserWindow created until show()
    expect(fakeWindows).toHaveLength(0)

    const mixedDipBounds = computeSpotlightDipBounds(
      { x: 2120, y: 200, w: 300, h: 100 },
      { screenToDipPoint: pt => ({ x: 1920 + (pt.x - 1920) / 2, y: pt.y / 2 }) },
      null,
    )
    expect(mixedDipBounds).toEqual({
      x: 2020 - SPOTLIGHT_PADDING_X,
      y: 100 - SPOTLIGHT_PADDING_TOP,
      width: 150 + SPOTLIGHT_PADDING_X * 2,
      height: 50 + SPOTLIGHT_PADDING_TOP + SPOTLIGHT_PADDING_BOTTOM,
    })

    expect(spotlight.show({
      rect: { x: 2120, y: 200, w: 300, h: 100 },
      label: '点击「发送」',
      phase: 'spotlight',
    })).toBe(true)

    expect(fakeWindows).toHaveLength(1)
    const win = fakeWindows[0]!
    expect(win.ctorOptions.transparent).toBe(true)
    expect(win.ctorOptions.frame).toBe(false)
    expect(win.ctorOptions.alwaysOnTop).toBe(true)
    expect(win.ctorOptions.focusable).toBe(false)
    expect(win.ctorOptions.skipTaskbar).toBe(true)
    expect(win.loadedUrls).toEqual([SPOTLIGHT_DOCUMENT_URL])
    expect(win.ignoredCalls).toContain(true)
    expect(writtenExStyle & BigInt(WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)).toBe(
      BigInt(WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE),
    )
    expect(setWindowPosSpy).toHaveBeenCalledTimes(2)
    expect(setWindowPosSpy.mock.calls[1]).toEqual([
      0x12345n,
      -1n,
      2096,
      136,
      348,
      188,
      0x0010,
    ])
    expect(win.setBounds).not.toHaveBeenCalled()
    expect(spotlight.getBounds()).toEqual(mixedDipBounds)
    expect(win.showInactive).toHaveBeenCalledTimes(1)
    expect(spotlight.isVisible()).toBe(true)

    spotlight.pause(CODRIVE_PAUSED_HUD_TEXT)
    expect(spotlight.isVisible()).toBe(false)

    // Verify synthetic hDevice===0 or AVENLO_INPUT_MARKER packets never trip Esc or corner slam,
    // while real hardware double-Esc still fires panic.
    let cb: ((buf: Uint8Array) => void) | undefined
    const interrupts: WmInputInterruptEvent[] = []
    const filterLease = createWmInputLease({
      onInterrupt: (ev) => { interrupts.push(ev) },
      releaseInputHook: () => true,
      registerHook: (fn) => { cb = fn; return () => { cb = undefined } },
      getCursorPos: () => ({ x: 0, y: 0 }),
      virtualScreenBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      cornerPollIntervalMs: 0,
    })
    filterLease.startLease('sess-filter')
    const synthEsc = makeRawKeyboardBuffer(0n, VK_ESCAPE)
    const markedEsc = makeRawKeyboardBuffer(0x99n, VK_ESCAPE)
    markedEsc.writeUInt32LE(0x4156_4e4c, 24 + 12)
    const markedCornerMouse = makeRawMouseBuffer(0x99n)
    markedCornerMouse.writeUInt32LE(0x4156_4e4c, 24 + 20)
    expect(cb && filterLease.handleRawInputBufferForTest(synthEsc, 100)).toBe(false)
    expect(filterLease.handleRawInputBufferForTest(markedEsc, 150)).toBe(false)
    expect(filterLease.handleRawInputBufferForTest(markedCornerMouse, 200)).toBe(false)
    expect(interrupts).toHaveLength(0)
    expect(filterLease.handleRawInputBufferForTest(makeRawKeyboardBuffer(0x99n, VK_ESCAPE), 1000)).toBe(true)
    expect(filterLease.handleRawInputBufferForTest(makeRawKeyboardBuffer(0x99n, VK_ESCAPE), 1200)).toBe(true)
    expect(interrupts.at(-1)?.reason).toBe('double_escape')
    filterLease.dispose()

    // Corner poll must NOT trip when starting with cursor already in a corner or right after synthetic mouse input.
    vi.useFakeTimers()
    let pollPos = { x: 0, y: 0 }
    const cornerInterrupts: WmInputInterruptEvent[] = []
    const cornerLease = createWmInputLease({
      onInterrupt: (ev) => { cornerInterrupts.push(ev) },
      releaseInputHook: () => true,
      registerHook: () => () => {},
      getCursorPos: () => pollPos,
      virtualScreenBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      cornerFailSafe: true,
      cornerPollIntervalMs: 25,
    })
    expect(cornerLease.startLease('sess-corner-guard')).toBe(true)
    vi.advanceTimersByTime(100)
    expect(cornerInterrupts).toHaveLength(0)
    cornerLease.handleRawInputBufferForTest(markedCornerMouse, 100)
    pollPos = { x: 1919, y: 1079 }
    vi.advanceTimersByTime(50)
    expect(cornerInterrupts).toHaveLength(0)
    cornerLease.dispose()
    vi.useRealTimers()

    // Verify applyNonActivatingWin32OverlayStyles clears WS_EX_TRANSPARENT when clickThrough: false.
    let styleWord = BigInt(WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)
    const fakeOverlayKoffi = {
      load: () => ({
        func: (sig: string) => {
          if (sig.includes('GetWindowLongPtrW')) return () => styleWord
          if (sig.includes('SetWindowLongPtrW')) return (_h: bigint, _i: number, v: bigint) => { styleWord = v; return v }
          return () => true
        },
      }),
    }
    expect(applyNonActivatingWin32OverlayStyles(win, { clickThrough: false, loadKoffi: () => fakeOverlayKoffi as never, platform: 'win32', arch: 'x64' })).toBe(true)
    expect((styleWord & BigInt(WS_EX_TRANSPARENT))).toBe(0n)
    expect((styleWord & BigInt(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE))).toBe(BigInt(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE))
    expect(win.visible).toBe(false)

    // When positionSpotlightWin32 fails (SetWindowPos returns false), fallback setBounds/setAlwaysOnTop re-applies Win32 overlay styles.
    setWindowPosSpy.mockReturnValueOnce(false)
    const callsBeforeFallback = setWindowPosSpy.mock.calls.length
    expect(spotlight.show({
      rect: { x: 2120, y: 200, w: 300, h: 100 },
      label: '回退定位',
      phase: 'spotlight',
    })).toBe(true)
    expect(win.setBounds).toHaveBeenCalled()
    expect(setWindowPosSpy.mock.calls.length).toBe(callsBeforeFallback + 2)

    spotlight.dispose()
    expect(win.destroyed).toBe(true)
  })

  it('bridges watchCoDrive, <10ms wm_input interrupt, and R2 preview/settlement over ObservationUiRemote & $events', async () => {
    const fakeSockets: FakeMuxSocket[] = []
    const fetchCalls: Array<{ readonly url: string; readonly body: Record<string, unknown> }> = []
    const publishedCoDrive: PetCoDriveHudEvent[] = []
    const presentedR2: Array<PetR2ConfirmPayload | null> = []

    const spotlight = createGhostSpotlight({
      platform: 'linux',
      createWindow: opts => new FakeSpotlightWindow(opts),
      screenApi: { screenToDipPoint: pt => pt },
    })

    let triggerRawInput!: (buf: Uint8Array) => void
    const bridgeHolder: { current?: ReturnType<typeof createObservationCoDriveBridge> } = {}
    const wmInputLease = createWmInputLease({
      onInterrupt: (event) => { bridgeHolder.current?.handleWmInputInterrupt(event) },
      releaseInputHook: () => true,
      registerHook: (cb) => {
        triggerRawInput = cb
        return () => {}
      },
    })

    let petVisible = true
    const bridgeRef = createObservationCoDriveBridge({
      spotlight,
      wmInputLease,
      pet: {
        isVisible: () => petVisible,
        publishCoDrive: (event) => {
          publishedCoDrive.push(event)
          return true
        },
        presentR2Confirm: (payload) => {
          presentedR2.push(payload)
          return true
        },
      },
      createSocket: () => {
        const s = new FakeMuxSocket()
        fakeSockets.push(s)
        return s
      },
      fetchFn: async (input, init) => {
        const rawBody = typeof init?.body === 'string' ? init.body : '{}'
        const body = JSON.parse(rawBody) as Record<string, unknown>
        fetchCalls.push({ url: input, body })
        if (input.endsWith('/api/avenloObservation/getR2Preview')) {
          return new Response(JSON.stringify({
            type: 'server-response',
            rpcId: body.rpcId,
            result: {
              ok: true,
              value: {
                token: 'tok-r2-1',
                sessionId: 'sess-1',
                actionSummary: '点击「发送」',
                targetLabel: 'WeChat',
                bounds: { x: 400, y: 300, w: 80, h: 32 },
                ocrOrUiaSnippet: '发送',
                pngBase64: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]), Buffer.from('IHDRfake-png-bytes')]).toString('base64'),
                expiresAt: Date.now() + 60_000,
              },
            },
          }))
        }
        return new Response(JSON.stringify({
          type: 'server-response',
          rpcId: body.rpcId,
          result: { ok: true, value: { interrupted: true, elapsedMs: 1, releasedModifiers: true } },
        }))
      },
    })
    bridgeHolder.current = bridgeRef

    bridgeRef.connect('http://127.0.0.1:4123/?token=abc', 'dsh=cookie')
    const sock = fakeSockets[0]!
    sock.emit('open')
    expect(sock.sent).toHaveLength(3)
    expect(JSON.parse(sock.sent[0]!)).toMatchObject({ endpoint: 'avenloObservation/watchCoDrive' })
    expect(JSON.parse(sock.sent[1]!)).toMatchObject({ endpoint: '$events' })
    expect(JSON.parse(sock.sent[2]!)).toMatchObject({ endpoint: 'avenloObservation/watchSettings' })

    // 1. CoDrive spotlight frame activates lease + shows spotlight + updates Pet HUD
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'codrive',
      value: {
        active: true,
        sessionId: 'sess-1',
        phase: 'spotlight',
        targetRect: { x: 400, y: 300, w: 80, h: 32 },
        label: '点击确定',
      },
    }))
    expect(wmInputLease.isActive()).toBe(true)
    expect(spotlight.isVisible()).toBe(true)
    expect(publishedCoDrive.at(-1)).toMatchObject({ active: true, sessionId: 'sess-1', phase: 'spotlight' })

    // 2. Physical input immediately shows a pending state until the Host acknowledges the takeover,
    // and dispatches interruptCoDrive over the open WS mux socket (zero HTTP round-trip).
    triggerRawInput(makeRawMouseBuffer(0x200n))
    await flushMicrotasks()
    expect(wmInputLease.isActive()).toBe(false)
    expect(spotlight.isVisible()).toBe(false)
    expect(publishedCoDrive.at(-1)).toMatchObject({
      active: false,
      sessionId: 'sess-1',
      phase: 'paused',
      reason: 'wm_input',
      hudText: '正在接管，等待停止确认…',
    })
    const wsInterruptFrame = sock.sent
      .map(raw => JSON.parse(raw) as Record<string, unknown>)
      .find(msg => msg.endpoint === 'avenloObservation/coDriveInterruptStream')
    expect(wsInterruptFrame).toMatchObject({
      type: 'open',
      endpoint: 'avenloObservation/coDriveInterruptStream',
      payload: {
        args: {
          input: { sessionId: 'sess-1', reason: 'wm_input' },
        },
      },
    })
    expect(fetchCalls.filter(call => call.url.endsWith('/api/avenloObservation/interruptCoDrive'))).toHaveLength(0)

    // 2b. If the WS mux socket returns an error frame for the interrupt stream or is closed, fall back to HTTP RPC.
    sock.emit('message', JSON.stringify({
      type: 'error',
      streamId: String(wsInterruptFrame!.streamId),
      error: { code: 'INTERNAL_ERROR', message: 'mux unavailable', details: {} },
    }))
    await vi.waitFor(() => {
      expect(publishedCoDrive.at(-1)).toMatchObject({ hudText: CODRIVE_PAUSED_HUD_TEXT })
    })
    const fallbackInterruptCalls = fetchCalls.filter(call => call.url.endsWith('/api/avenloObservation/interruptCoDrive'))
    expect(fallbackInterruptCalls).toHaveLength(1)
    expect((fallbackInterruptCalls[0]!.body.payload as { args: unknown }).args).toEqual({
      input: { sessionId: 'sess-1', reason: 'wm_input' },
    })

    // 3. $events R2 confirmation prompt fetches preview and presents R2 card on Pet HUD, then settles on decision
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'events',
      value: { type: 'ready', clientId: 'client-r2-1' },
    }))
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'events',
      value: {
        type: 'waterfall',
        event: 'user-questions/request',
        eventId: 'ev-r2-1',
        agentId: 'sess-1',
        request: {
          questions: [{
            id: 'avenlo-control-r2-consent',
            question: '高风险确认（R2）：是否允许执行「发送」？',
            detail: '风险原因：发送按钮 [r2-preview:tok-r2-1]',
            options: [{ label: '仅此一次允许' }, { label: '本会话内允许' }, { label: '拒绝' }],
          }],
        },
      },
    }))
    const expectedPngBase64 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]), Buffer.from('IHDRfake-png-bytes')]).toString('base64')
    await vi.waitFor(() => {
      expect(presentedR2.at(-1)).toMatchObject({
        token: 'tok-r2-1',
        eventId: 'ev-r2-1',
        sessionId: 'sess-1',
        actionSummary: '点击「发送」',
        previewDataUrl: `data:image/png;base64,${expectedPngBase64}`,
      })
    })
    expect(publishedCoDrive.at(-1)).toMatchObject({ active: true, phase: 'escalate_prompt' })

    // Settle Host $events/result via handleR2Decision
    await bridgeRef.handleR2Decision({
      token: 'tok-r2-1',
      eventId: 'ev-r2-1',
      sessionId: 'sess-1',
      decision: 'allow-once',
    })
    const resultCall = fetchCalls.find(call => call.url.endsWith('/api/$events/result'))
    expect(resultCall).toBeDefined()
    expect((resultCall!.body.payload as { args: unknown }).args).toEqual({
      clientId: 'client-r2-1',
      eventId: 'ev-r2-1',
      outcome: {
        kind: 'result',
        value: {
          answers: [{ id: 'avenlo-control-r2-consent', selected: ['仅此一次允许'] }],
        },
      },
    })

    // Verify PET_IPC channel names exist
    expect(PET_IPC.coDrive).toBe('dsh:pet:co-drive')
    expect(PET_IPC.r2Confirm).toBe('dsh:pet:r2-confirm')
    expect(PET_IPC.r2Decision).toBe('dsh:pet:r2-decision')

    // 4. Streamed `r2:` preview frame deduplicates getR2Preview HTTP lookup, and handleR2Decision supports allow-session & deny.
    const validPngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const previewCountBeforeStream = fetchCalls.filter(c => c.url.endsWith('/api/avenloObservation/getR2Preview')).length
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'r2:sess-1',
      value: {
        token: 'tok-r2-stream',
        sessionId: 'sess-1',
        actionSummary: '批量删除草稿',
        targetLabel: 'Mail',
        bounds: { x: 100, y: 120, w: 60, h: 28 },
        ocrOrUiaSnippet: '删除',
        pngBase64: validPngBytes.toString('base64'),
        expiresAt: Date.now() + 60_000,
      },
    }))
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'events',
      value: {
        type: 'waterfall',
        event: 'user-questions/request',
        eventId: 'ev-r2-stream',
        agentId: 'sess-1',
        request: {
          questions: [{
            id: 'avenlo-control-r2-consent',
            question: '高风险确认（R2）：是否允许批量删除？',
            detail: '风险原因：删除 [r2-preview:tok-r2-stream]',
            options: [{ label: '仅此一次允许' }, { label: '本会话内允许' }, { label: '拒绝' }],
          }],
        },
      },
    }))
    await flushMicrotasks()
    expect(fetchCalls.filter(c => c.url.endsWith('/api/avenloObservation/getR2Preview'))).toHaveLength(
      previewCountBeforeStream,
    )
    await bridgeRef.handleR2Decision({
      token: 'tok-r2-stream',
      eventId: 'ev-r2-stream',
      sessionId: 'sess-1',
      decision: 'allow-session',
    })
    const allowSessionCall = fetchCalls.filter(c => c.url.endsWith('/api/$events/result')).at(-1)
    expect((allowSessionCall!.body.payload as { args: unknown }).args).toEqual({
      clientId: 'client-r2-1',
      eventId: 'ev-r2-stream',
      outcome: {
        kind: 'result',
        value: {
          answers: [{ id: 'avenlo-control-r2-consent', selected: ['本会话内允许'] }],
        },
      },
    })

    // 5. deny decision routes exact '拒绝' label.
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'events',
      value: {
        type: 'waterfall',
        event: 'user-questions/request',
        eventId: 'ev-r2-deny',
        agentId: 'sess-1',
        request: {
          questions: [{
            id: 'avenlo-control-r2-consent',
            question: '确认提交？',
            detail: '[r2-preview:tok-r2-1]',
            options: [{ label: '仅此一次允许' }, { label: '本会话内允许' }, { label: '拒绝' }],
          }],
        },
      },
    }))
    await vi.waitFor(() => {
      expect(presentedR2.at(-1)?.eventId).toBe('ev-r2-deny')
    })
    await bridgeRef.handleR2Decision({
      token: 'tok-r2-1',
      eventId: 'ev-r2-deny',
      sessionId: 'sess-1',
      decision: 'deny',
    })
    const denyCall = fetchCalls.filter(c => c.url.endsWith('/api/$events/result')).at(-1)
    expect((denyCall!.body.payload as { args: unknown }).args).toEqual({
      clientId: 'client-r2-1',
      eventId: 'ev-r2-deny',
      outcome: {
        kind: 'result',
        value: {
          answers: [{ id: 'avenlo-control-r2-consent', selected: ['拒绝'] }],
        },
      },
    })

    // 6. When pet.isVisible() === false, user-questions/request bypasses Pet card and resolves immediately with { kind: 'next' }.
    const presentedCountBeforeHidden = presentedR2.length
    petVisible = false
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'events',
      value: {
        type: 'waterfall',
        event: 'user-questions/request',
        eventId: 'ev-r2-hidden',
        agentId: 'sess-1',
        request: {
          questions: [{
            id: 'avenlo-control-r2-consent',
            question: '隐藏态确认',
            detail: '[r2-preview:tok-r2-hidden]',
            options: [{ label: '仅此一次允许' }, { label: '拒绝' }],
          }],
        },
      },
    }))
    await flushMicrotasks()
    expect(presentedR2).toHaveLength(presentedCountBeforeHidden)
    const hiddenCall = fetchCalls.filter(c => c.url.endsWith('/api/$events/result')).at(-1)
    expect((hiddenCall!.body.payload as { args: unknown }).args).toEqual({
      clientId: 'client-r2-1',
      eventId: 'ev-r2-hidden',
      outcome: { kind: 'next' },
    })
    petVisible = true

    // 7. CoDrive phase: 'background' drops WM_INPUT lease & hides spotlight cleanly.
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'codrive',
      value: {
        active: true,
        sessionId: 'sess-1',
        phase: 'spotlight',
        targetRect: { x: 100, y: 100, w: 40, h: 20 },
      },
    }))
    expect(wmInputLease.isActive()).toBe(true)
    expect(spotlight.isVisible()).toBe(true)
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'codrive',
      value: {
        active: true,
        sessionId: 'sess-1',
        phase: 'background',
      },
    }))
    expect(wmInputLease.isActive()).toBe(false)
    expect(spotlight.isVisible()).toBe(false)
    expect(publishedCoDrive.at(-1)).toMatchObject({ active: true, sessionId: 'sess-1', phase: 'background' })

    // 8. disconnect() closes socket, stops lease, hides spotlight, and clears R2 modal via presentR2Confirm(null).
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'codrive',
      value: {
        active: true,
        sessionId: 'sess-1',
        phase: 'spotlight',
        targetRect: { x: 100, y: 100, w: 40, h: 20 },
      },
    }))
    expect(wmInputLease.isActive()).toBe(true)
    bridgeRef.disconnect()
    expect(sock.closed).toBe(true)
    expect(wmInputLease.isActive()).toBe(false)
    expect(spotlight.isVisible()).toBe(false)
    expect(presentedR2.at(-1)).toBeNull()

    bridgeRef.dispose()
  })

  it('defers dispose cleanup until DefWindowProcW finishes, handles 128B GetRawInputData fast-path + resize, and falls back to HTTP when WS mux is closed', async () => {
    let capturedWndProc: ((hwnd: unknown, msg: number, wParam: bigint, lParam: bigint) => bigint) | undefined
    const callOrder: string[] = []
    const getRawSizes: number[] = []
    let rawMode: 'fast128' | 'resize256' | 'oversized8192' | 'syntheticMouse' | 'syntheticKeyA' | 'escDown' | 'escUp' = 'fast128'
    let disposeInsideDefWindowProc = false
    const onDisposeRef: { fn?: () => void } = {}

    const fakeKoffi = {
      load: (dll: string) => ({
        func: (sig: string) => {
          if (dll === 'kernel32.dll' && sig.includes('GetModuleHandleW')) return () => 0x7000n
          if (sig.includes('DefWindowProcW')) {
            return () => {
              callOrder.push('DefWindowProcW:start')
              if (disposeInsideDefWindowProc) {
                onDisposeRef.fn?.()
                callOrder.push('DefWindowProcW:after-dispose-call')
              }
              return 0n
            }
          }
          if (sig.includes('RegisterClassExW')) return () => 42
          if (sig.includes('CreateWindowExW')) return () => 0x6666n
          if (sig.includes('DestroyWindow')) {
            return () => {
              callOrder.push('DestroyWindow')
              return true
            }
          }
          if (sig.includes('UnregisterClassW')) {
            return () => {
              callOrder.push('UnregisterClassW')
              return true
            }
          }
          if (sig.includes('RegisterRawInputDevices')) {
            return (devices: Uint8Array) => {
              const flags = Buffer.from(devices.buffer, devices.byteOffset, devices.byteLength).readUInt32LE(4)
              callOrder.push(flags === RIDEV_REMOVE ? 'RIDEV_REMOVE' : 'RIDEV_INPUTSINK')
              return true
            }
          }
          if (sig.includes('GetRawInputData')) {
            return (_hRaw: bigint, uiCommand: number, pData: Uint8Array | null, pcbSize: Uint32Array) => {
              expect(uiCommand).toBe(RID_INPUT)
              getRawSizes.push(pData === null ? 0 : pData.byteLength)
              if (rawMode === 'fast128') {
                const pkt = makeRawMouseBuffer(0x333n)
                pData!.set(pkt, 0)
                pcbSize[0] = pkt.byteLength
                return pkt.byteLength
              }
              if (rawMode === 'resize256') {
                if (pData!.byteLength < 256) {
                  pcbSize[0] = 256
                  return 0xffffffff
                }
                const pkt = makeRawMouseBuffer(0x444n)
                pData!.set(pkt, 0)
                pcbSize[0] = 256
                return 256
              }
              if (rawMode === 'syntheticMouse') {
                const pkt = makeRawMouseBuffer(0n)
                pData!.set(pkt, 0)
                pcbSize[0] = pkt.byteLength
                return pkt.byteLength
              }
              if (rawMode === 'syntheticKeyA') {
                const pkt = makeRawKeyboardBuffer(0n, 0x41, 0)
                pData!.set(pkt, 0)
                pcbSize[0] = pkt.byteLength
                return pkt.byteLength
              }
              if (rawMode === 'escUp') {
                const pkt = makeRawKeyboardBuffer(0n, VK_ESCAPE, 1)
                pData!.set(pkt, 0)
                pcbSize[0] = pkt.byteLength
                return pkt.byteLength
              }
              if (rawMode === 'escDown') {
                const pkt = makeRawKeyboardBuffer(0x99n, VK_ESCAPE, 0)
                pData!.set(pkt, 0)
                pcbSize[0] = pkt.byteLength
                return pkt.byteLength
              }
              pcbSize[0] = 8192
              return 0xffffffff
            }
          }
          if (sig.includes('SendInput')) return (count: number) => count
          return () => 0
        },
      }),
      address: (value: unknown) => (typeof value === 'bigint' ? value : 0x8000n),
      proto: () => ({}),
      pointer: () => ({}),
      register: (cb: (hwnd: unknown, msg: number, wParam: bigint, lParam: bigint) => bigint) => {
        capturedWndProc = cb
        return { id: 'cb-reentrant' }
      },
      unregister: () => {
        callOrder.push('koffi.unregister')
      },
    }

    const interrupts: WmInputInterruptEvent[] = []
    const leaseRef = createWmInputLease({
      platform: 'win32',
      arch: 'x64',
      loadKoffi: () => fakeKoffi,
      onInterrupt: (ev) => {
        callOrder.push(`onInterrupt:${ev.reason}`)
        interrupts.push(ev)
      },
    })
    onDisposeRef.fn = () => { leaseRef.dispose() }

    // 1. 128B fast-path completes in a single GetRawInputData call, DefWindowProcW runs BEFORE RIDEV_REMOVE.
    expect(leaseRef.startLease('reentrant-1')).toBe(true)
    expect(capturedWndProc).toBeTypeOf('function')
    capturedWndProc!(0x6666n, 0x00ff, 0n, 1n)
    expect(getRawSizes).toEqual([128])
    await flushMicrotasks()
    expect(interrupts).toHaveLength(1)
    expect(interrupts[0]?.reason).toBe('wm_input')
    expect(callOrder.indexOf('DefWindowProcW:start')).toBeLessThan(callOrder.indexOf('RIDEV_REMOVE'))

    // 2. Non-WM_INPUT messages, synthetic SendInput (hDevice=0n), RI_KEY_BREAK Esc, and oversized RAWINPUT do not interrupt.
    expect(leaseRef.startLease('reentrant-2')).toBe(true)
    getRawSizes.length = 0
    capturedWndProc!(0x6666n, 0x0010, 0n, 0n) // WM_CLOSE !== WM_INPUT
    expect(getRawSizes).toEqual([])
    expect(interrupts).toHaveLength(1)

    for (const ignoredMode of ['syntheticMouse', 'syntheticKeyA', 'escUp'] as const) {
      rawMode = ignoredMode
      getRawSizes.length = 0
      capturedWndProc!(0x6666n, 0x00ff, 0n, 2n)
      await flushMicrotasks()
      expect(getRawSizes).toEqual([128])
      expect(interrupts).toHaveLength(1)
      expect(leaseRef.isActive()).toBe(true)
    }

    // VK_ESCAPE key-down (flags=0) even with hDevice=0n interrupts WndProc with reason='esc'.
    rawMode = 'escDown'
    getRawSizes.length = 0
    capturedWndProc!(0x6666n, 0x00ff, 0n, 2n)
    await flushMicrotasks()
    expect(interrupts).toHaveLength(2)
    expect(interrupts[1]?.reason).toBe('esc')
    expect(leaseRef.isActive()).toBe(false)

    // Oversized RAWINPUT (> 4096B) is ignored safely without throwing or interrupting.
    rawMode = 'oversized8192'
    getRawSizes.length = 0
    expect(leaseRef.startLease('reentrant-2b')).toBe(true)
    capturedWndProc!(0x6666n, 0x00ff, 0n, 2n)
    expect(getRawSizes).toEqual([128])
    await flushMicrotasks()
    expect(interrupts).toHaveLength(2)
    expect(leaseRef.isActive()).toBe(true)

    // 3. Resize path (0xffffffff -> pcbSize=256) re-queries GetRawInputData with 256B and interrupts cleanly,
    // AND calling dispose() inside DefWindowProcW defers DestroyWindow/UnregisterClassW/koffi.unregister until WndProc returns!
    rawMode = 'resize256'
    getRawSizes.length = 0
    callOrder.length = 0
    disposeInsideDefWindowProc = true
    capturedWndProc!(0x6666n, 0x00ff, 0n, 3n)
    expect(getRawSizes).toEqual([128, 256])
    // Immediately on WndProc return, DestroyWindow must NOT have run synchronously inside WndProc!
    expect(callOrder).not.toContain('DestroyWindow')
    expect(callOrder).toContain('DefWindowProcW:after-dispose-call')
    await flushMicrotasks()
    expect(callOrder.indexOf('DefWindowProcW:after-dispose-call')).toBeLessThan(callOrder.indexOf('DestroyWindow'))
    expect(callOrder).toContain('UnregisterClassW')
    expect(callOrder).toContain('koffi.unregister')

    // 4. Closed WS mux socket falls back directly to HTTP /api/avenloObservation/interruptCoDrive.
    const httpInterrupts: unknown[] = []
    const spotlight = createGhostSpotlight({
      platform: 'linux',
      createWindow: opts => new FakeSpotlightWindow(opts),
      screenApi: { screenToDipPoint: pt => pt },
    })
    const dummyLease = createWmInputLease({
      onInterrupt: () => {},
      registerHook: () => () => {},
    })
    const closedBridge = createObservationCoDriveBridge({
      spotlight,
      wmInputLease: dummyLease,
      pet: {
        isVisible: () => true,
        publishCoDrive: () => true,
        presentR2Confirm: () => true,
      },
      createSocket: () => new FakeMuxSocket(),
      fetchFn: async (input, init) => {
        if (input.endsWith('/api/avenloObservation/interruptCoDrive')) {
          const rawBody = typeof init?.body === 'string' ? init.body : '{}'
          httpInterrupts.push(JSON.parse(rawBody))
        }
        return new Response(JSON.stringify({ type: 'server-response', rpcId: '', result: { ok: true, value: {} } }))
      },
    })
    closedBridge.connect('http://127.0.0.1:4123/?token=abc', 'dsh=cookie')
    // Notice: socket 'open' never emitted -> must fall back immediately to HTTP RPC.
    closedBridge.handleWmInputInterrupt({
      sessionId: 'sess-closed',
      reason: 'esc',
      elapsedMs: 0.4,
      releasedModifiers: true,
    })
    await flushMicrotasks()
    expect(httpInterrupts).toHaveLength(1)
    expect((httpInterrupts[0] as { payload: { args: unknown } }).payload.args).toEqual({
      input: { sessionId: 'sess-closed', reason: 'esc' },
    })
    closedBridge.dispose()
  })

  it('withholds Ghost Spotlight showInactive until did-finish-load and disposes idle window after 30s delay', () => {
    vi.useFakeTimers()
    try {
      const windows: FakeSpotlightWindow[] = []
      const spotlight = createGhostSpotlight({
        platform: 'linux',
        idleDisposeDelayMs: SPOTLIGHT_IDLE_DISPOSE_DELAY_MS,
        createWindow: (opts) => {
          const win = new FakeSpotlightWindow(opts)
          win.loadURL = vi.fn(async (url: string) => {
            win.loadedUrls.push(url)
            // Intentionally defer did-finish-load to test readiness gating.
          })
          windows.push(win)
          return win
        },
        screenApi: { screenToDipPoint: pt => pt },
      })

      expect(SPOTLIGHT_IDLE_DISPOSE_DELAY_MS).toBe(30_000)
      expect(spotlight.show({ rect: { x: 10, y: 20, w: 100, h: 40 }, phase: 'spotlight' })).toBe(true)
      const win = windows[0]!
      // Before did-finish-load fires, showInactive MUST NOT be called.
      expect(win.showInactive).not.toHaveBeenCalled()
      win.webContents.emit('did-finish-load')
      expect(win.showInactive).toHaveBeenCalledTimes(1)

      // Hide arms 30s idle dispose timer; re-showing at 29,999ms cancels disposal and keeps same window.
      spotlight.hide()
      expect(spotlight.hasWindow?.()).toBe(true)
      vi.advanceTimersByTime(SPOTLIGHT_IDLE_DISPOSE_DELAY_MS - 1)
      expect(win.destroyed).toBe(false)
      expect(spotlight.show({ rect: { x: 20, y: 30, w: 80, h: 30 }, phase: 'spotlight' })).toBe(true)
      vi.advanceTimersByTime(SPOTLIGHT_IDLE_DISPOSE_DELAY_MS + 100)
      expect(win.destroyed).toBe(false)

      // Hiding and letting full 30s elapse destroys the idle BrowserWindow to reclaim RAM.
      spotlight.pause(CODRIVE_PAUSED_HUD_TEXT)
      vi.advanceTimersByTime(SPOTLIGHT_IDLE_DISPOSE_DELAY_MS - 1)
      expect(win.destroyed).toBe(false)
      vi.advanceTimersByTime(1)
      expect(win.destroyed).toBe(true)
      expect(spotlight.hasWindow?.()).toBe(false)
      spotlight.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps Win32 WndProc Esc / double-Esc armed across pauseLease() and 1st Esc, disarming cleanly on stopLease()', async () => {
    let fakeNow = 1000
    let wndProc: ((hwnd: unknown, msg: number, wParam: bigint, lParam: bigint) => bigint) | undefined
    let rawMode: 'esc' | 'mouse' = 'esc'
    let unregCalls = 0
    const interrupts: WmInputInterruptEvent[] = []
    const flushMicrotasks = async (): Promise<void> => {
      await Promise.resolve()
      await Promise.resolve()
    }

    const fakeKoffi = {
      load: () => ({
        func: (sig: string) => {
          if (sig.includes('GetModuleHandleW')) return () => 0x1000n
          if (sig.includes('RegisterClassExW')) return () => 1
          if (sig.includes('CreateWindowExW')) return () => 0x5555n
          if (sig.includes('DefWindowProcW')) return () => 0n
          if (sig.includes('RegisterRawInputDevices')) {
            return (buf: Uint8Array) => {
              const flags = Buffer.from(buf).readUInt32LE(4)
              if ((flags & 0x00000001) !== 0) unregCalls += 1 // RIDEV_REMOVE
              return true
            }
          }
          if (sig.includes('GetRawInputData')) {
            return (_h: bigint, _cmd: number, pData: Uint8Array | null, pcbSize: Uint32Array) => {
              const pkt = rawMode === 'esc' ? makeRawKeyboardBuffer(0x22n, VK_ESCAPE, 0) : makeRawMouseBuffer(0x22n)
              if (pData === null) {
                pcbSize[0] = pkt.byteLength
                return 0
              }
              pData.set(pkt, 0)
              pcbSize[0] = pkt.byteLength
              return pkt.byteLength
            }
          }
          if (sig.includes('SendInput')) return (count: number) => count
          return () => 0
        },
      }),
      address: (v: unknown) => (typeof v === 'bigint' ? v : 0x8000n),
      proto: () => ({}),
      pointer: () => ({}),
      register: (cb: (hwnd: unknown, msg: number, wParam: bigint, lParam: bigint) => bigint) => {
        wndProc = cb
        return { id: 'cb-double-esc' }
      },
      unregister: () => {},
    }

    const lease = createWmInputLease({
      platform: 'win32',
      arch: 'x64',
      doubleEscWindowMs: 600,
      now: () => fakeNow,
      loadKoffi: () => fakeKoffi,
      onInterrupt: (ev) => { interrupts.push(ev) },
    })

    // 1. After 1st Esc during active lease, WM_INPUT stays armed so 2nd Esc < 600ms triggers double_escape + RIDEV_REMOVE.
    expect(lease.startLease('win32-s1')).toBe(true)
    rawMode = 'esc'
    wndProc!(0x5555n, 0x00ff, 0n, 1n)
    await flushMicrotasks()
    expect(interrupts).toHaveLength(1)
    expect(interrupts[0]?.reason).toBe('esc')
    expect(lease.isActive()).toBe(false)
    expect(unregCalls).toBe(0)

    fakeNow = 1250
    wndProc!(0x5555n, 0x00ff, 0n, 2n)
    await flushMicrotasks()
    expect(interrupts).toHaveLength(2)
    expect(interrupts[1]?.reason).toBe('double_escape')
    expect(unregCalls).toBe(1)

    // 2. Across pauseLease() (between Skydive actions): mouse input is ignored, but Double-Esc < 600ms fires double_escape!
    expect(lease.startLease('win32-s2')).toBe(true)
    lease.pauseLease?.()
    expect(lease.isActive()).toBe(false)
    rawMode = 'mouse'
    wndProc!(0x5555n, 0x00ff, 0n, 3n)
    await flushMicrotasks()
    expect(interrupts).toHaveLength(2)

    rawMode = 'esc'
    fakeNow = 2000
    wndProc!(0x5555n, 0x00ff, 0n, 4n)
    await flushMicrotasks()
    expect(interrupts).toHaveLength(2) // 1st Esc while paused primes detector without spurious interrupt
    fakeNow = 2300
    wndProc!(0x5555n, 0x00ff, 0n, 5n)
    await flushMicrotasks()
    expect(interrupts).toHaveLength(3)
    expect(interrupts[2]).toMatchObject({ sessionId: 'win32-s2', reason: 'double_escape' })
    expect(unregCalls).toBe(2)

    // 3. Explicit stopLease() disarms Esc watch completely.
    expect(lease.startLease('win32-s3')).toBe(true)
    lease.stopLease()
    expect(unregCalls).toBe(3)
    fakeNow = 3000
    wndProc!(0x5555n, 0x00ff, 0n, 6n)
    fakeNow = 3200
    wndProc!(0x5555n, 0x00ff, 0n, 7n)
    await flushMicrotasks()
    expect(interrupts).toHaveLength(3)

    lease.dispose()
  })

  it('keeps Skydive paused takeover in Esc-only mode so mouse movement before first control action does not kill takeover', async () => {
    const fakeSockets: FakeMuxSocket[] = []
    const fetchCalls: Array<{ readonly url: string; readonly body: Record<string, unknown> }> = []
    const interrupts: WmInputInterruptEvent[] = []
    let hookArmed = false

    const spotlight = createGhostSpotlight({
      platform: 'linux',
      createWindow: opts => new FakeSpotlightWindow(opts),
      screenApi: { screenToDipPoint: pt => pt },
    })

    const bridgeHolder: { current?: ReturnType<typeof createObservationCoDriveBridge> } = {}
    const wmInputLease = createWmInputLease({
      onInterrupt: (event) => {
        interrupts.push(event)
        bridgeHolder.current?.handleWmInputInterrupt(event)
      },
      releaseInputHook: () => true,
      registerHook: () => {
        hookArmed = true
        return () => {
          hookArmed = false
        }
      },
      doubleEscWindowMs: 600,
    })

    const bridge = createObservationCoDriveBridge({
      spotlight,
      wmInputLease,
      pet: {
        isVisible: () => true,
        publishCoDrive: () => true,
        presentR2Confirm: () => true,
      },
      createSocket: () => {
        const s = new FakeMuxSocket()
        fakeSockets.push(s)
        return s
      },
      fetchFn: async (input, init) => {
        const rawBody = typeof init?.body === 'string' ? init.body : '{}'
        const body = JSON.parse(rawBody) as Record<string, unknown>
        fetchCalls.push({ url: input, body })
        if (input.endsWith('/api/avenloObservation/confirmCoDriveLease')) {
          return new Response(JSON.stringify({
            type: 'server-response',
            rpcId: body.rpcId,
            result: { ok: true, value: { armed: true } },
          }))
        }
        return new Response(JSON.stringify({
          type: 'server-response',
          rpcId: body.rpcId,
          result: { ok: true, value: { interrupted: true, elapsedMs: 1, releasedModifiers: true } },
        }))
      },
    })
    bridgeHolder.current = bridge

    bridge.connect('http://127.0.0.1:4123/?token=abc', 'dsh=cookie')
    const sock = fakeSockets[0]!
    sock.emit('open')

    // 1. Initial Skydive paused frame arms Esc-only watch & confirms lease with Host without arming mouse preemption.
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'codrive',
      value: { active: false, sessionId: 'avenlo-skydive-p04', phase: 'paused', takeoverId: 'tk-p04' },
    }))
    expect(hookArmed).toBe(true)
    expect(wmInputLease.isActive()).toBe(false)
    await vi.waitFor(() => {
      expect(fetchCalls.some(c => c.url.endsWith('/api/avenloObservation/confirmCoDriveLease'))).toBe(true)
    })

    // Physical mouse movement while model is thinking (paused) must NOT kill takeover before first action.
    expect(wmInputLease.handleRawInputBufferForTest(makeRawMouseBuffer(0x201n), 1000)).toBe(false)
    expect(interrupts).toHaveLength(0)
    expect(
      sock.sent.filter(raw => (JSON.parse(raw) as Record<string, unknown>).endpoint === 'avenloObservation/coDriveInterruptStream'),
    ).toHaveLength(0)

    // 2. Entering active spotlight phase upgrades to full WM_INPUT lease, and returning to paused drops back to Esc-only.
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'codrive',
      value: {
        active: true,
        sessionId: 'avenlo-skydive-p04',
        phase: 'spotlight',
        takeoverId: 'tk-p04',
        point: { x: 400, y: 300 },
      },
    }))
    expect(wmInputLease.isActive()).toBe(true)

    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'codrive',
      value: { active: false, sessionId: 'avenlo-skydive-p04', phase: 'paused', takeoverId: 'tk-p04' },
    }))
    expect(wmInputLease.isActive()).toBe(false)
    expect(wmInputLease.handleRawInputBufferForTest(makeRawMouseBuffer(0x202n), 1100)).toBe(false)
    expect(interrupts).toHaveLength(0)

    // 3. Re-entering spotlight enables physical mouse preemption cleanly with the active takeoverId.
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'codrive',
      value: {
        active: true,
        sessionId: 'avenlo-skydive-p04',
        phase: 'spotlight',
        takeoverId: 'tk-p04',
        point: { x: 420, y: 310 },
      },
    }))
    expect(wmInputLease.isActive()).toBe(true)
    expect(wmInputLease.handleRawInputBufferForTest(makeRawMouseBuffer(0x203n), 1200)).toBe(true)
    expect(interrupts).toHaveLength(1)
    expect(interrupts[0]).toMatchObject({ sessionId: 'avenlo-skydive-p04', reason: 'wm_input' })
    const interruptFrames = sock.sent
      .map(raw => JSON.parse(raw) as Record<string, unknown>)
      .filter(msg => msg.endpoint === 'avenloObservation/coDriveInterruptStream')
    expect(interruptFrames).toHaveLength(1)
    expect(interruptFrames[0]).toMatchObject({
      payload: { args: { input: { sessionId: 'avenlo-skydive-p04', reason: 'wm_input', takeoverId: 'tk-p04' } } },
    })

    // 4. Double-Esc still interrupts during paused takeover.
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'codrive',
      value: { active: false, sessionId: 'avenlo-skydive-p04b', phase: 'paused', takeoverId: 'tk-p04b' },
    }))
    expect(wmInputLease.isActive()).toBe(false)
    expect(wmInputLease.handleRawInputBufferForTest(makeRawKeyboardBuffer(0x99n, VK_ESCAPE, 0), 2000)).toBe(false)
    expect(wmInputLease.handleRawInputBufferForTest(makeRawKeyboardBuffer(0x99n, VK_ESCAPE, 0), 2250)).toBe(true)
    expect(interrupts.at(-1)).toMatchObject({ sessionId: 'avenlo-skydive-p04b', reason: 'double_escape' })

    bridge.dispose()
  })

  it('W-1: decays isolated sensor micro-jitter outside 140ms window while tripping immediately on deliberate human burst motion or button clicks', () => {
    const makeMouseDelta = (dx: number, dy: number, buttonFlags = 0): Buffer => {
      const buf = makeRawMouseBuffer(0x707n, 8)
      buf.writeUInt16LE(buttonFlags, 24 + 4)
      buf.writeInt32LE(dx, 24 + 12)
      buf.writeInt32LE(dy, 24 + 16)
      return buf
    }
    const interrupts: WmInputInterruptEvent[] = []
    const lease = createWmInputLease({
      mouseDeadzonePx: 16,
      mouseDeadzoneWindowMs: DEFAULT_MOUSE_DEADZONE_WINDOW_MS,
      releaseInputHook: () => true,
      registerHook: () => () => {},
      onInterrupt: (ev) => { interrupts.push(ev) },
    })
    expect(lease.startLease('sess-deadzone')).toBe(true)

    // Ten isolated 3px desk vibrations spaced 250ms apart (> 140ms decay window) never accumulate to 16px.
    for (let i = 0; i < 10; i += 1) {
      expect(lease.handleRawInputBufferForTest(makeMouseDelta(2, 1), 1000 + i * 250)).toBe(false)
    }
    expect(interrupts).toHaveLength(0)
    expect(lease.isActive()).toBe(true)

    // pauseLease -> startLease also clears any partial in-window motion.
    expect(lease.handleRawInputBufferForTest(makeMouseDelta(10, 0), 5000)).toBe(false)
    lease.pauseLease?.()
    expect(lease.startLease('sess-deadzone')).toBe(true)
    expect(lease.handleRawInputBufferForTest(makeMouseDelta(10, 0), 5020)).toBe(false)
    expect(interrupts).toHaveLength(0)

    // Deliberate human burst (10px + 8px = 18px >= 16px within 20ms) trips immediately!
    expect(lease.handleRawInputBufferForTest(makeMouseDelta(8, 0), 5040)).toBe(true)
    expect(interrupts).toHaveLength(1)
    expect(interrupts[0]).toMatchObject({ sessionId: 'sess-deadzone', reason: 'wm_input' })

    // Hardware mouse button click (dx=0, dy=0, buttonFlags=0x0001) bypasses deadzone and trips immediately!
    expect(lease.startLease('sess-btn')).toBe(true)
    expect(lease.handleRawInputBufferForTest(makeMouseDelta(0, 0, 0x0001), 6000)).toBe(true)
    expect(interrupts).toHaveLength(2)

    expect(stepMouseDeadzone(null, 5, 5, 100, 16, 140)).toEqual({
      tripped: false,
      next: { sumDx: 5, sumDy: 5, accumulatedPx: Math.hypot(5, 5), windowStartMs: 100, updatedAtMs: 100 },
    })

    // 1000Hz-8000Hz ±1px micro-jitter cancels out in Euclidean displacement over 200 packets within 50ms.
    let jitterState = null
    for (let i = 0; i < 200; i += 1) {
      const dx = i % 2 === 0 ? 1 : -1
      const dy = i % 2 === 0 ? -1 : 1
      const step = stepMouseDeadzone(jitterState, dx, dy, 2000 + Math.floor(i / 4), 16, 140)
      expect(step.tripped).toBe(false)
      jitterState = step.next
    }
    expect(jitterState?.accumulatedPx).toBeLessThan(2)

    // Fixed-window 140ms epoch cap resets slow sub-threshold drift once nowMs - windowStartMs > 140ms.
    let driftState = null
    for (let i = 0; i < 14; i += 1) {
      const step = stepMouseDeadzone(driftState, 1, 0, 3000 + i * 10, 16, 140)
      expect(step.tripped).toBe(false)
      driftState = step.next
    }
    const afterEpochReset = stepMouseDeadzone(driftState, 1, 0, 3150, 16, 140)
    expect(afterEpochReset.tripped).toBe(false)
    expect(afterEpochReset.next?.windowStartMs).toBe(3150)
    expect(afterEpochReset.next?.sumDx).toBe(1)

    // Deliberate diagonal Euclidean burst (12, 12) -> hypot 16.97 >= 16 trips immediately.
    expect(stepMouseDeadzone(null, 12, 12, 4000, 16, 140)).toEqual({ tripped: true, next: null })

    // Adversarial L4 Fix (S1-F3): NaN delta or NaN timestamp MUST fail-safe immediately (`tripped: true, next: null`)
    // rather than poisoning `accumulatedPx` with NaN and swallowing subsequent deliberate human takeover!
    const afterValid = stepMouseDeadzone(null, 4, 3, 1000, 16, 140)
    expect(afterValid.tripped).toBe(false)
    expect(stepMouseDeadzone(afterValid.next, Number.NaN, 0, 1020, 16, 140)).toEqual({
      tripped: true,
      next: null,
    })
    expect(stepMouseDeadzone(afterValid.next, 2, 2, Number.NaN, 16, 140)).toEqual({
      tripped: true,
      next: null,
    })
    lease.dispose()
  })

  it('C-5: resets double-Escape timer when starting a different session after single Escape interrupted the prior session', () => {
    const killReasons: Array<{ readonly sessionId: string; readonly reason: string }> = []
    let fakeNow = 1000
    const lease = createWmInputLease({
      platform: 'win32',
      doubleEscWindowMs: 600,
      now: () => fakeNow,
      releaseInputHook: () => true,
      registerHook: () => () => {},
      onInterrupt: () => {},
      onKillSwitch: (reason, event) => {
        killReasons.push({ sessionId: event.sessionId, reason })
      },
    })

    // Cross-session: Esc in sess-A -> startLease('sess-B') within 600ms -> single Esc in sess-B must be 'escape'
    expect(lease.startLease('sess-A')).toBe(true)
    expect(lease.handleRawInputBufferForTest(makeRawKeyboardBuffer(0x99n, VK_ESCAPE, 0), fakeNow)).toBe(true)
    expect(killReasons.at(-1)).toEqual({ sessionId: 'sess-A', reason: 'escape' })

    fakeNow = 1200
    expect(lease.startLease('sess-B')).toBe(true)
    expect(lease.handleRawInputBufferForTest(makeRawKeyboardBuffer(0x99n, VK_ESCAPE, 0), fakeNow)).toBe(true)
    expect(killReasons.at(-1)).toEqual({ sessionId: 'sess-B', reason: 'escape' })

    // Same-session: follow-up Esc within 600ms in sess-B still escalates to 'double_escape'
    fakeNow = 1400
    expect(lease.handleRawInputBufferForTest(makeRawKeyboardBuffer(0x99n, VK_ESCAPE, 0), fakeNow)).toBe(true)
    expect(killReasons.at(-1)).toEqual({ sessionId: 'sess-B', reason: 'double_escape' })

    lease.dispose()
  })

  it('P1-B: requires recent physical WM_INPUT before corner_slam polling when rawInputRegistered is true even with injected getCursorPos', () => {
    vi.useFakeTimers()
    let pollPos = { x: 500, y: 500 }
    const interrupts: WmInputInterruptEvent[] = []
    const fakeKoffi = {
      load: (dll: string) => ({
        func: (sig: string) => {
          if (dll === 'kernel32.dll' && sig.includes('GetModuleHandleW')) return () => 0x7000n
          if (sig.includes('DefWindowProcW')) return () => 0n
          if (sig.includes('RegisterClassExW')) return () => 42
          if (sig.includes('CreateWindowExW')) return () => 0x5555n
          if (sig.includes('DestroyWindow')) return () => true
          if (sig.includes('UnregisterClassW')) return () => true
          if (sig.includes('RegisterRawInputDevices')) return () => true
          if (sig.includes('GetRawInputData')) return () => 0
          if (sig.includes('SendInput')) return (count: number) => count
          return () => 0
        },
      }),
      address: (value: unknown) => (typeof value === 'bigint' ? value : 0x8000n),
      proto: () => ({}),
      pointer: () => ({}),
      register: () => ({ id: 'cb-p1b' }),
      unregister: () => {},
    }
    const lease = createWmInputLease({
      platform: 'win32',
      arch: 'x64',
      loadKoffi: () => fakeKoffi,
      getCursorPos: () => pollPos,
      virtualScreenBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      cornerFailSafe: true,
      cornerPollIntervalMs: 25,
      mouseDeadzonePx: 16,
      onInterrupt: (ev) => { interrupts.push(ev) },
    })
    try {
      expect(lease.startLease('sess-p1b')).toBe(true)

      // 1. Instant SetCursorPos to (0, 0) without any WM_INPUT packet must NOT trip corner_slam.
      pollPos = { x: 0, y: 0 }
      vi.advanceTimersByTime(100)
      expect(interrupts).toHaveLength(0)
      expect(lease.isActive()).toBe(true)

      // 2. Return cursor to (500, 500) so the poll records the non-corner baseline.
      pollPos = { x: 500, y: 500 }
      vi.advanceTimersByTime(25)
      expect(interrupts).toHaveLength(0)

      // 3. Sub-deadzone physical WM_INPUT mouse packet sets lastHumanMouseAt while keeping the lease active;
      // moving cursor to (0, 0) and advancing the poll timer now fires corner_slam.
      const humanMousePkt = makeRawMouseBuffer(0x1001n, 8)
      humanMousePkt.writeInt32LE(2, 24 + 12)
      expect(lease.handleRawInputBufferForTest(humanMousePkt)).toBe(false)
      expect(lease.isActive()).toBe(true)
      pollPos = { x: 0, y: 0 }
      vi.advanceTimersByTime(25)
      expect(interrupts).toHaveLength(1)
      expect(interrupts[0]).toMatchObject({ sessionId: 'sess-p1b', reason: 'corner_slam' })
      expect(lease.isActive()).toBe(false)
    } finally {
      lease.dispose()
      vi.useRealTimers()
    }
  })

  it('P2-10: upgrades rapid double-Esc arriving within a single Win32 WndProc tick to double_escape', async () => {
    const interrupts: WmInputInterruptEvent[] = []
    let wndProc: ((hwnd: bigint, msg: number, wParam: bigint, lParam: bigint) => bigint) | undefined
    let fakeNow = 2000
    const escPkt = makeRawKeyboardBuffer(0x99n, VK_ESCAPE, 0, 8)
    const fakeKoffi = {
      load: (dll: string) => ({
        func: (sig: string) => {
          if (dll === 'kernel32.dll' && sig.includes('GetModuleHandleW')) return () => 0x7000n
          if (sig.includes('DefWindowProcW')) return () => 0n
          if (sig.includes('RegisterClassExW')) return () => 42
          if (sig.includes('CreateWindowExW')) return () => 0x8888n
          if (sig.includes('DestroyWindow')) return () => true
          if (sig.includes('UnregisterClassW')) return () => true
          if (sig.includes('RegisterRawInputDevices')) return () => true
          if (sig.includes('GetRawInputData')) {
            return (_hRaw: bigint, _cmd: number, outBuf: Buffer, pcbSize: Uint32Array) => {
              escPkt.copy(outBuf, 0)
              pcbSize[0] = escPkt.byteLength
              return escPkt.byteLength
            }
          }
          if (sig.includes('SendInput')) return (count: number) => count
          return () => 0
        },
      }),
      address: (value: unknown) => (typeof value === 'bigint' ? value : 0x8000n),
      proto: () => ({}),
      pointer: () => ({}),
      register: (fn: (hwnd: bigint, msg: number, wParam: bigint, lParam: bigint) => bigint) => {
        wndProc = fn
        return { id: 'cb-p210' }
      },
      unregister: () => {},
    }
    const lease = createWmInputLease({
      platform: 'win32',
      arch: 'x64',
      doubleEscWindowMs: 600,
      now: () => fakeNow,
      loadKoffi: () => fakeKoffi,
      onInterrupt: (ev) => { interrupts.push(ev) },
    })
    try {
      expect(lease.startLease('sess-p210')).toBe(true)
      expect(wndProc).toBeDefined()
      // Two hardware Esc WM_INPUT messages delivered synchronously in the same Win32 tick (before microtask drain).
      wndProc!(0x8888n, 0x00ff, 0n, 1n)
      fakeNow = 2050
      wndProc!(0x8888n, 0x00ff, 0n, 2n)
      await flushMicrotasks()
      expect(interrupts.map(ev => ev.reason)).toEqual(['esc', 'double_escape'])
      expect(lease.isActive()).toBe(false)
    } finally {
      lease.dispose()
    }
  })

  it('P0-4: applyWin32ToolWindowStyle ORs only WS_EX_TOOLWINDOW without touching WS_EX_NOACTIVATE, WS_EX_TRANSPARENT, or WS_EX_LAYERED', () => {
    const WS_EX_LAYERED = 0x00080000n
    const win = new FakeSpotlightWindow({})
    let styleWord = WS_EX_LAYERED | 0x00000008n
    const setWindowPosSpy = vi.fn(() => true)
    const setWindowLongSpy = vi.fn((_hwnd: bigint, index: number, value: bigint) => {
      expect(index).toBe(GWL_EXSTYLE)
      styleWord = value
      return value
    })
    const fakeKoffi = {
      load: () => ({
        func: (sig: string) => {
          if (sig.includes('GetWindowLongPtrW')) return () => styleWord
          if (sig.includes('SetWindowLongPtrW')) return setWindowLongSpy
          if (sig.includes('SetWindowPos')) return setWindowPosSpy
          return () => 0
        },
      }),
    }

    expect(applyWin32ToolWindowStyle(win, {
      loadKoffi: () => fakeKoffi as never,
      platform: 'win32',
      arch: 'x64',
    })).toBe(true)
    expect(styleWord).toBe(WS_EX_LAYERED | 0x00000008n | BigInt(WS_EX_TOOLWINDOW))
    expect(styleWord & BigInt(WS_EX_NOACTIVATE)).toBe(0n)
    expect(styleWord & BigInt(WS_EX_TRANSPARENT)).toBe(0n)
    expect(styleWord & WS_EX_LAYERED).toBe(WS_EX_LAYERED)
    expect(setWindowPosSpy).toHaveBeenCalledWith(
      0x12345n,
      0n,
      0,
      0,
      0,
      0,
      0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0020,
    )
  })
})
