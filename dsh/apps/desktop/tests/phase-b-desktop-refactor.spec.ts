import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'

const mockDisplays = vi.hoisted(() => [
  { id: 1001, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
  { id: 2002, bounds: { x: 1920, y: 0, width: 2560, height: 1440 }, scaleFactor: 1.5 },
])

vi.mock('electron', () => ({
  BrowserWindow: function FakeBrowserWindow() {},
  systemPreferences: { getMediaAccessStatus: () => 'granted', askForMediaAccess: async () => true },
  screen: {
    getAllDisplays: () => mockDisplays,
    getPrimaryDisplay: () => mockDisplays[0],
    getCursorScreenPoint: () => ({ x: 500, y: 500 }),
    getDisplayNearestPoint: () => mockDisplays[0],
    dipToScreenRect: (_win: null, rect: { x: number; y: number; width: number; height: number }) => ({
      x: Math.round(rect.x * (rect.x >= 1920 ? 1.5 : 1)),
      y: rect.y,
      width: Math.round(rect.width * (rect.x >= 1920 ? 1.5 : 1)),
      height: Math.round(rect.height * (rect.x >= 1920 ? 1.5 : 1)),
    }),
  },
}))

import {
  createGhostSpotlight,
  createObservationCoDriveBridge,
  parseCoDriveFrame,
  SPOTLIGHT_DRY_RUN_PREVIEW_TTL_MS,
} from '../src/ghost-spotlight.ts'
import {
  installDisplayMediaPermissions,
  resolveViewportForDisplaySource,
  type WebRtcStreamViewport,
} from '../src/microphone-permissions.ts'

afterEach(() => {
  vi.useRealTimers()
})

describe('Phase B Desktop Refactor (P0-MM-1, P0-SEC-2, P1-SPOT-1)', () => {
  it('P0-MM-1: resolves immutable WebRtcStreamViewport on getDisplayMedia with null display_id safety and monotonic captureEpoch', async () => {
    const fakeScreen = {
      getAllDisplays: () => mockDisplays as never,
      getPrimaryDisplay: () => mockDisplays[0] as never,
      dipToScreenRect: (_win: null, rect: { x: number; y: number; width: number; height: number }) => ({
        x: Math.round(rect.x * (rect.x >= 1920 ? 1.5 : 1)),
        y: rect.y,
        width: Math.round(rect.width * (rect.x >= 1920 ? 1.5 : 1)),
        height: Math.round(rect.height * (rect.x >= 1920 ? 1.5 : 1)),
      }),
    }

    // Direct resolution handles null/empty display_id gracefully by falling back to primary display
    const nullDisplayId: unknown = null
    const nullDisplayVp = resolveViewportForDisplaySource(
      { id: 'screen:0:0', display_id: nullDisplayId as string },
      1,
      fakeScreen,
    )
    expect(nullDisplayVp).toEqual({
      displayId: '1001',
      physicalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      logicalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      dpiScale: 1,
      captureEpoch: 1,
    })

    // Full display media handler emits monotonic captureEpoch via onViewportBound
    let handler: ((req: { frame: { url: string; top: unknown } }, cb: (res: unknown) => void) => void) | undefined
    const fakeSession = {
      setDisplayMediaRequestHandler: (fn: typeof handler) => { handler = fn },
    }
    const frame: { url: string; top: unknown } = { url: 'dsh-app://app/', top: null }
    frame.top = frame
    const bound: WebRtcStreamViewport[] = []
    installDisplayMediaPermissions(
      fakeSession as never,
      () => ({ mainFrame: frame } as never),
      async () => [
        { id: 'screen:1:0', display_id: '2002', name: 'Display 2', thumbnail: {} as never, appIcon: null as never },
        { id: 'screen:0:0', display_id: '1001', name: 'Display 1', thumbnail: {} as never, appIcon: null as never },
      ],
      () => '2002',
      (vp) => { bound.push(vp) },
    )

    const granted1 = await new Promise<unknown>((resolve) => { handler?.({ frame, videoRequested: true } as never, resolve) })
    expect(granted1).toMatchObject({ video: { id: 'screen:1:0', display_id: '2002' } })
    const granted2 = await new Promise<unknown>((resolve) => { handler?.({ frame, videoRequested: true } as never, resolve) })
    expect(granted2).toMatchObject({ video: { id: 'screen:1:0', display_id: '2002' } })

    expect(bound).toHaveLength(2)
    expect(bound[0]?.displayId).toBe('2002')
    expect(bound[0]?.captureEpoch).toBe(1)
    expect(bound[1]?.captureEpoch).toBe(2)
  })

  it('P0-SEC-2 & P1-SPOT-1: gates real UUID sessions via requireConfirmedPointer, prevents double startLease, clears paused speculation_aborted reticle, and enforces 2500ms dry_run TTL', async () => {
    vi.useFakeTimers()

    // 1. Protocol parses explicit requireConfirmedPointer
    const uuidSession = 'f47ac10b-58cc-4372-a567-0e02b2c3d479'
    const parsed = parseCoDriveFrame({
      active: true,
      sessionId: uuidSession,
      takeoverId: 'tk-uuid-1',
      phase: 'spotlight',
      point: { x: 400, y: 300 },
      mode: 'live',
      requireConfirmedPointer: true,
    })
    expect(parsed?.requireConfirmedPointer).toBe(true)

    // 2. Monotonic-clock 2,500 ms dry_run preview TTL auto-hides hanging preview
    let monoNow = 1_000
    let visible = false
    const createdWin = {
      isDestroyed: () => false,
      isVisible: () => visible,
      loadURL: vi.fn(async () => {}),
      setIgnoreMouseEvents: vi.fn(),
      setAlwaysOnTop: vi.fn(),
      setVisibleOnAllWorkspaces: vi.fn(),
      setBounds: vi.fn(),
      showInactive: vi.fn(() => { visible = true }),
      hide: vi.fn(() => { visible = false }),
      destroy: vi.fn(),
      once: vi.fn(),
      getNativeWindowHandle: () => Buffer.alloc(8),
      webContents: {
        isDestroyed: () => false,
        isLoadingMainFrame: () => false,
        send: vi.fn(),
        on: vi.fn(),
        once: vi.fn(),
        setWindowOpenHandler: vi.fn(),
      },
    }
    const spotlight = createGhostSpotlight({
      platform: 'linux',
      createWindow: () => createdWin,
      monotonicNow: () => monoNow,
    })
    spotlight.show({
      phase: 'spotlight',
      mode: 'dry_run',
      point: { x: 500, y: 400 },
      label: '预演',
    })
    expect(spotlight.isVisible()).toBe(true)
    monoNow += SPOTLIGHT_DRY_RUN_PREVIEW_TTL_MS - 100
    vi.advanceTimersByTime(SPOTLIGHT_DRY_RUN_PREVIEW_TTL_MS - 100)
    expect(spotlight.isVisible()).toBe(true)
    monoNow += 150
    vi.advanceTimersByTime(150)
    expect(spotlight.isVisible()).toBe(false)
    spotlight.dispose()
    vi.useRealTimers()

    // 3. CoDrive bridge: real UUID with requireConfirmedPointer gates Win32 spotlight on pointerConfirmed,
    //    never double-calls startLease, and clears paused speculation_aborted reticle cleanly
    const sockets: Array<EventEmitter & { readyState: number; close: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn> }> = []
    let leaseActive = false
    const startLease = vi.fn(() => { leaseActive = true; return true })
    const pauseLease = vi.fn(() => { leaseActive = false })
    const stopLease = vi.fn(() => { leaseActive = false })
    const show = vi.fn(() => true)
    const hide = vi.fn(() => true)
    const pause = vi.fn(() => true)
    const prepare = vi.fn()
    const takeoverStates: string[] = []
    const bridge = createObservationCoDriveBridge({
      spotlight: { prepare, show, hide, pause, isVisible: () => true, getBounds: () => null, dispose: vi.fn() },
      wmInputLease: {
        startLease,
        pauseLease,
        stopLease,
        releaseModifiers: () => false,
        isActive: () => leaseActive,
        activeSessionId: () => (leaseActive ? uuidSession : null),
        lastInterruptReason: () => null,
        handleRawInputBufferForTest: () => false,
        checkCursorPositionForTest: () => false,
        dispose: vi.fn(),
      },
      fetchFn: async (_input, init) => {
        const bodyText = typeof init?.body === 'string' ? init.body : '{}'
        const req = JSON.parse(bodyText) as { rpcId?: string }
        return new Response(JSON.stringify({
          type: 'server-response',
          rpcId: req.rpcId,
          result: { ok: true, value: { armed: true } },
        }), { status: 200 })
      },
      onTakeoverChange: (state) => { takeoverStates.push(state) },
      pet: {
        isVisible: () => true,
        publishCoDrive: () => true,
        presentR2Confirm: () => true,
      },
      createSocket: () => {
        const s = Object.assign(new EventEmitter(), { readyState: 1, close: vi.fn(), send: vi.fn() })
        sockets.push(s)
        return s
      },
    })

    bridge.connect('http://127.0.0.1:4123/?token=t', 'dsh=c')
    const sock = sockets[0]!
    sock.emit('open')

    // Frame 0: initial beginCoDriveSession paused frame on real UUID opens r2:<uuid>;
    // once requireConfirmedPointer: true arrives on Frame 1, the bridge MUST cancel r2:<uuid>!
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'codrive',
      value: { active: false, sessionId: uuidSession, takeoverId: 'tk-uuid-1', phase: 'paused' },
    }))
    expect(sock.send).toHaveBeenCalledWith(expect.stringContaining(`"streamId":"r2:${uuidSession}"`))
    expect(startLease).toHaveBeenCalledTimes(1)
    sock.send.mockClear()

    // Frame 1: real UUID + requireConfirmedPointer: true resumes paused lease ONCE, cancels r2 stream, and hides unconfirmed spotlight
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'codrive',
      value: {
        active: true,
        sessionId: uuidSession,
        takeoverId: 'tk-uuid-1',
        phase: 'spotlight',
        mode: 'live',
        requireConfirmedPointer: true,
        point: { x: 300, y: 300 },
      },
    }))
    await vi.waitFor(() => { expect(takeoverStates.at(-1)).toBe('watching') })
    expect(sock.send).toHaveBeenCalledWith(JSON.stringify({ type: 'cancel', streamId: `r2:${uuidSession}` }))
    expect(startLease).toHaveBeenCalledTimes(2)
    if (process.platform === 'win32') {
      expect(show).not.toHaveBeenCalled()
      expect(hide).toHaveBeenCalled()
    }

    // Frame 2: WITH pointerConfirmed: true shows confirmed pointer on real UUID session and does NOT double-call startLease
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'codrive',
      value: {
        active: true,
        sessionId: uuidSession,
        takeoverId: 'tk-uuid-1',
        phase: 'spotlight',
        mode: 'live',
        requireConfirmedPointer: true,
        pointerConfirmed: true,
        point: { x: 300, y: 300 },
      },
    }))
    expect(startLease).toHaveBeenCalledTimes(2)
    expect(show).toHaveBeenCalledWith(expect.objectContaining({
      point: { x: 300, y: 300 },
      mode: 'live',
      ...(process.platform === 'win32' ? { confirmedPointerSession: uuidSession } : {}),
    }))

    // Pause lease -> arm dry_run preview -> emit speculation_aborted -> reticle MUST hide!
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'codrive',
      value: { active: false, sessionId: uuidSession, takeoverId: 'tk-uuid-1', phase: 'paused' },
    }))
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'codrive',
      value: { active: true, sessionId: uuidSession, phase: 'spotlight', mode: 'dry_run', ripple: false, point: { x: 400, y: 400 } },
    }))
    hide.mockClear()
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'codrive',
      value: { active: false, sessionId: uuidSession, phase: 'paused', reason: 'speculation_aborted' },
    }))
    expect(hide).toHaveBeenCalledTimes(1)
    bridge.dispose()
  })
})
