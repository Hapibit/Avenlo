/**
 * Click-through Ghost Spotlight overlay window (`dsh-app://pet/spotlight.html`) with
 * Win32 `WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE` enforcement via `loadWin32Koffi()`,
 * mixed-DPI multi-monitor bounding box placement via `convertPhysicalRectToDip`, and Host
 * `ObservationUiRemote` CoDrive / R2 synchronization bridge.
 */
import { randomUUID } from 'node:crypto'
import { BrowserWindow, screen, type Rectangle } from 'electron'
import WebSocket, { type RawData } from 'ws'
import {
  parseRemoteStreamServerMessage,
  REMOTE_EVENT_RESULT_ENDPOINT,
  REMOTE_EVENT_STREAM_ENDPOINT,
  REMOTE_STREAM_MUX_PATH,
} from '@deepseek-ai/dsh-api-gateway/stream-protocol'
import {
  convertPhysicalRectToDip,
  loadWin32Koffi,
  type PhysicalToDipScreenApi,
} from './pet-window.ts'
import type {
  PetCoDriveHudEvent,
  PetR2ConfirmPayload,
  PetR2DecisionEvent,
} from './pet-ipc.ts'
import type { WmInputInterruptEvent, WmInputInterruptReason, WmInputLeaseHandle } from './wm-input-lease.ts'

export const SPOTLIGHT_DOCUMENT_URL = 'dsh-app://pet/spotlight.html'
export const SPOTLIGHT_PADDING_X = 12
export const SPOTLIGHT_PADDING_TOP = 32
export const SPOTLIGHT_PADDING_BOTTOM = 12
export const SPOTLIGHT_MIN_WIDTH = 36
export const SPOTLIGHT_MIN_HEIGHT = 48
export const SPOTLIGHT_IDLE_DISPOSE_DELAY_MS = 30_000
export const CODRIVE_PAUSED_HUD_TEXT = '已暂停操作，鼠标交还给你'

export const GWL_EXSTYLE = -20
export const WS_EX_TRANSPARENT = 0x00000020
export const WS_EX_TOOLWINDOW = 0x00000080
export const WS_EX_NOACTIVATE = 0x08000000
const HWND_TOPMOST = -1n
const SWP_NOSIZE = 0x0001
const SWP_NOMOVE = 0x0002
const SWP_NOZORDER = 0x0004
const SWP_NOACTIVATE = 0x0010
const SWP_FRAMECHANGED = 0x0020

export interface GhostSpotlightTarget {
  readonly rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
  readonly label?: string
  readonly phase: 'spotlight' | 'paused'
}

export interface SpotlightWebContentsLike {
  on(event: 'will-navigate' | 'will-frame-navigate' | 'will-redirect', listener: (event: { preventDefault(): void }) => void): unknown
  on(event: 'did-finish-load', listener: () => void): unknown
  setWindowOpenHandler(handler: () => { action: 'deny' }): void
  send?(channel: string, ...args: unknown[]): void
  executeJavaScript?(code: string): Promise<unknown>
}

export interface SpotlightWindowLike {
  readonly webContents: SpotlightWebContentsLike
  getNativeWindowHandle?(): Buffer
  setIgnoreMouseEvents?(ignore: boolean): void
  setAlwaysOnTop?(flag: boolean, level?: 'floating' | 'screen-saver'): void
  setBounds?(bounds: Rectangle): void
  getBounds?(): Rectangle
  showInactive?(): void
  hide(): void
  destroy(): void
  isDestroyed(): boolean
  loadURL(url: string): Promise<void>
  once(event: 'closed', listener: () => void): unknown
}

export interface GhostSpotlightOptions {
  readonly documentUrl?: string
  readonly loadKoffi?: typeof loadWin32Koffi
  readonly createWindow?: (options: Electron.BrowserWindowConstructorOptions) => SpotlightWindowLike
  readonly screenApi?: PhysicalToDipScreenApi
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly idleDisposeDelayMs?: number
}

export interface GhostSpotlightHandle {
  show(target: GhostSpotlightTarget): boolean
  pause(reason?: string): boolean
  hide(): boolean
  isVisible(): boolean
  hasWindow?(): boolean
  getBounds(): Rectangle | null
  dispose(): void
}

interface Win32StyleApi {
  readonly getWindowLongPtr: (hwnd: bigint, index: number) => bigint | number
  readonly setWindowLongPtr: (hwnd: bigint, index: number, value: bigint | number) => bigint | number
  readonly setWindowPos: (
    hwnd: bigint,
    after: bigint,
    x: number,
    y: number,
    cx: number,
    cy: number,
    flags: number,
  ) => boolean
}

let cachedStyleApi: Win32StyleApi | null | undefined

function resolveWin32StyleApi(
  loadKoffiFn: typeof loadWin32Koffi,
  platform: NodeJS.Platform,
  arch: string,
  hasExplicitLoader: boolean,
): Win32StyleApi | null {
  if (platform !== 'win32') return null
  if (!hasExplicitLoader && process.env.VITEST !== undefined) return null
  if (!hasExplicitLoader && cachedStyleApi !== undefined) return cachedStyleApi
  try {
    const koffi = loadKoffiFn()
    const user32 = koffi.load('user32.dll')
    const is32Bit = arch === 'ia32'
    const getName = is32Bit ? 'GetWindowLongW' : 'GetWindowLongPtrW'
    const setName = is32Bit ? 'SetWindowLongW' : 'SetWindowLongPtrW'
    const valType = is32Bit ? 'int32' : 'intptr'
    const api: Win32StyleApi = {
      getWindowLongPtr: user32.func(`${valType} __stdcall ${getName}(intptr hWnd, int32 nIndex)`) as (
        hwnd: bigint,
        index: number,
      ) => bigint | number,
      setWindowLongPtr: user32.func(`${valType} __stdcall ${setName}(intptr hWnd, int32 nIndex, ${valType} dwNewLong)`) as (
        hwnd: bigint,
        index: number,
        value: bigint | number,
      ) => bigint | number,
      setWindowPos: user32.func(
        'bool __stdcall SetWindowPos(intptr hWnd, intptr hWndInsertAfter, int32 X, int32 Y, int32 cx, int32 cy, uint32 uFlags)',
      ) as Win32StyleApi['setWindowPos'],
    }
    if (!hasExplicitLoader) cachedStyleApi = api
    return api
  } catch {
    if (!hasExplicitLoader) cachedStyleApi = null
    return null
  }
}

function readWindowHandleBigInt(window: SpotlightWindowLike): bigint | undefined {
  if (typeof window.getNativeWindowHandle !== 'function') return undefined
  try {
    const buf = window.getNativeWindowHandle()
    if (!Buffer.isBuffer(buf)) return undefined
    if (buf.byteLength >= 8) return buf.readBigUInt64LE(0)
    if (buf.byteLength >= 4) return BigInt(buf.readUInt32LE(0))
  } catch {
    return undefined
  }
  return undefined
}

/**
 * Apply Win32 `WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE` to a Spotlight HWND
 * via `loadWin32Koffi()`.
 */
export function applySpotlightWin32Styles(
  window: SpotlightWindowLike,
  loadKoffiFn: typeof loadWin32Koffi = loadWin32Koffi,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  hasExplicitLoader = false,
): boolean {
  const api = resolveWin32StyleApi(loadKoffiFn, platform, arch, hasExplicitLoader)
  if (api === null) return false
  const hwnd = readWindowHandleBigInt(window)
  if (hwnd === undefined || hwnd === 0n) return false
  try {
    const currentRaw = api.getWindowLongPtr(hwnd, GWL_EXSTYLE)
    const current = typeof currentRaw === 'bigint' ? currentRaw : BigInt(currentRaw)
    const desired = current | BigInt(WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)
    api.setWindowLongPtr(hwnd, GWL_EXSTYLE, arch === 'ia32' ? Number(desired & 0xffffffffn) : desired)
    api.setWindowPos(
      hwnd,
      0n,
      0,
      0,
      0,
      0,
      SWP_NOSIZE | SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
    )
    return true
  } catch {
    return false
  }
}

/**
 * Compute mixed-DPI DIP window bounds around a physical-pixel target rect, adding
 * padding for the animated spotlight frame and top action label pill.
 */
export function computeSpotlightDipBounds(
  physicalRect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
  screenApi: PhysicalToDipScreenApi,
  win: BrowserWindow | null,
): Rectangle {
  const safeW = Math.max(1, Math.round(physicalRect.w))
  const safeH = Math.max(1, Math.round(physicalRect.h))
  const safeX = Math.round(physicalRect.x)
  const safeY = Math.round(physicalRect.y)
  const dipTarget = convertPhysicalRectToDip(
    {
      left: safeX,
      top: safeY,
      right: safeX + safeW,
      bottom: safeY + safeH,
    },
    screenApi,
    win,
  )
  return {
    x: Math.round(dipTarget.x - SPOTLIGHT_PADDING_X),
    y: Math.round(dipTarget.y - SPOTLIGHT_PADDING_TOP),
    width: Math.max(SPOTLIGHT_MIN_WIDTH, Math.round(dipTarget.width + SPOTLIGHT_PADDING_X * 2)),
    height: Math.max(SPOTLIGHT_MIN_HEIGHT, Math.round(dipTarget.height + SPOTLIGHT_PADDING_TOP + SPOTLIGHT_PADDING_BOTTOM)),
  }
}

/**
 * Compute atomic Win32 physical-pixel window bounds around a physical-pixel target rect
 * so `SetWindowPos` avoids Electron's mixed-DPI DIP double-`setBounds` bounce.
 */
export function computeSpotlightPhysicalBounds(
  physicalRect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
  dipBounds: Rectangle,
  screenApi: PhysicalToDipScreenApi & {
    readonly dipToScreenPoint?: (point: { x: number; y: number }) => { x: number; y: number }
  },
  win: BrowserWindow | null,
): Rectangle {
  if (typeof screenApi.dipToScreenPoint === 'function') {
    try {
      const topLeft = screenApi.dipToScreenPoint({ x: dipBounds.x, y: dipBounds.y })
      const bottomRight = screenApi.dipToScreenPoint({
        x: dipBounds.x + dipBounds.width,
        y: dipBounds.y + dipBounds.height,
      })
      if (
        Number.isFinite(topLeft.x)
        && Number.isFinite(topLeft.y)
        && Number.isFinite(bottomRight.x)
        && Number.isFinite(bottomRight.y)
      ) {
        return {
          x: Math.round(topLeft.x),
          y: Math.round(topLeft.y),
          width: Math.max(1, Math.round(bottomRight.x - topLeft.x)),
          height: Math.max(1, Math.round(bottomRight.y - topLeft.y)),
        }
      }
    } catch { /* Fall back to ratio derivation when dipToScreenPoint is unavailable. */ }
  }
  const safeW = Math.max(1, Math.round(physicalRect.w))
  const safeH = Math.max(1, Math.round(physicalRect.h))
  const safeX = Math.round(physicalRect.x)
  const safeY = Math.round(physicalRect.y)
  const dipTarget = convertPhysicalRectToDip(
    { left: safeX, top: safeY, right: safeX + safeW, bottom: safeY + safeH },
    screenApi,
    win,
  )
  const scaleX = dipTarget.width > 0 ? safeW / dipTarget.width : 1
  const scaleY = dipTarget.height > 0 ? safeH / dipTarget.height : 1
  const padX = Math.round(SPOTLIGHT_PADDING_X * scaleX)
  const padTop = Math.round(SPOTLIGHT_PADDING_TOP * scaleY)
  const padBottom = Math.round(SPOTLIGHT_PADDING_BOTTOM * scaleY)
  return {
    x: safeX - padX,
    y: safeY - padTop,
    width: Math.max(Math.round(SPOTLIGHT_MIN_WIDTH * scaleX), safeW + padX * 2),
    height: Math.max(Math.round(SPOTLIGHT_MIN_HEIGHT * scaleY), safeH + padTop + padBottom),
  }
}

function positionSpotlightWin32(
  window: SpotlightWindowLike,
  physicalBounds: Rectangle,
  loadKoffiFn: typeof loadWin32Koffi,
  platform: NodeJS.Platform,
  arch: string,
  hasExplicitLoader: boolean,
): boolean {
  const api = resolveWin32StyleApi(loadKoffiFn, platform, arch, hasExplicitLoader)
  if (api === null) return false
  const hwnd = readWindowHandleBigInt(window)
  if (hwnd === undefined || hwnd === 0n) return false
  try {
    return api.setWindowPos(
      hwnd,
      HWND_TOPMOST,
      physicalBounds.x,
      physicalBounds.y,
      physicalBounds.width,
      physicalBounds.height,
      SWP_NOACTIVATE,
    )
  } catch {
    return false
  }
}

/**
 * Create a lazy, non-focusable, click-through Ghost Spotlight window controller.
 */
export function createGhostSpotlight(options: GhostSpotlightOptions = {}): GhostSpotlightHandle {
  const documentUrl = options.documentUrl ?? SPOTLIGHT_DOCUMENT_URL
  if (documentUrl !== SPOTLIGHT_DOCUMENT_URL) {
    throw new TypeError(`Ghost spotlight requires trusted ${SPOTLIGHT_DOCUMENT_URL} document`)
  }
  const idleDisposeDelayMs = options.idleDisposeDelayMs ?? SPOTLIGHT_IDLE_DISPOSE_DELAY_MS
  if (!Number.isFinite(idleDisposeDelayMs) || idleDisposeDelayMs < 0) {
    throw new RangeError('Ghost spotlight idleDisposeDelayMs must be a non-negative finite number')
  }
  const loadKoffiFn = options.loadKoffi ?? loadWin32Koffi
  const hasExplicitLoader = options.loadKoffi !== undefined
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const screenApi = options.screenApi ?? screen
  const createWin: (options: Electron.BrowserWindowConstructorOptions) => SpotlightWindowLike =
    options.createWindow ?? (ctorOpts => new BrowserWindow(ctorOpts))

  let win: SpotlightWindowLike | undefined
  let disposed = false
  let visible = false
  let loaded = false
  let shownForCurrentLoad = false
  let lastBounds: Rectangle | null = null
  let lastPushedViewStateKey: string | undefined
  let idleDisposeTimer: ReturnType<typeof setTimeout> | undefined
  let pendingViewState: { readonly visible: boolean; readonly phase: 'spotlight' | 'paused'; readonly label?: string } = {
    visible: false,
    phase: 'paused',
  }

  const clearIdleDisposeTimer = (): void => {
    if (idleDisposeTimer === undefined) return
    clearTimeout(idleDisposeTimer)
    idleDisposeTimer = undefined
  }

  const destroyIdleWindow = (): void => {
    clearIdleDisposeTimer()
    if (disposed || visible) return
    const active = win
    if (active === undefined) return
    win = undefined
    loaded = false
    shownForCurrentLoad = false
    lastPushedViewStateKey = undefined
    if (!active.isDestroyed()) {
      try { active.destroy() } catch { /* Ignore idle window teardown race. */ }
    }
  }

  const armIdleDisposeTimer = (): void => {
    clearIdleDisposeTimer()
    if (disposed || visible || win === undefined || win.isDestroyed()) return
    const timer = setTimeout(() => {
      if (idleDisposeTimer !== timer) return
      idleDisposeTimer = undefined
      destroyIdleWindow()
    }, idleDisposeDelayMs)
    if (typeof timer.unref === 'function') timer.unref()
    idleDisposeTimer = timer
  }

  const pushViewState = (): void => {
    if (disposed || win === undefined || win.isDestroyed() || !loaded) return
    const payload = JSON.stringify(pendingViewState)
    if (payload === lastPushedViewStateKey) return
    lastPushedViewStateKey = payload
    const contents = win.webContents
    if (typeof contents.executeJavaScript === 'function') {
      void contents.executeJavaScript(`window.__dshSpotlightUpdate?.(${payload})`).catch(() => undefined)
    } else if (typeof contents.send === 'function') {
      try { contents.send('spotlight:update', pendingViewState) } catch { /* Ignore closed webContents. */ }
    }
  }

  const ensureWindow = (): SpotlightWindowLike | undefined => {
    if (disposed) return undefined
    if (win !== undefined && !win.isDestroyed()) return win

    loaded = false
    shownForCurrentLoad = false
    lastPushedViewStateKey = undefined
    const created = createWin({
      x: 0,
      y: 0,
      width: 240,
      height: 120,
      transparent: true,
      backgroundColor: '#00000000',
      frame: false,
      alwaysOnTop: true,
      focusable: false,
      skipTaskbar: true,
      show: false,
      resizable: false,
      hasShadow: false,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        webviewTag: false,
        backgroundThrottling: false,
        spellcheck: false,
      },
    })

    if (typeof created.setIgnoreMouseEvents === 'function') {
      created.setIgnoreMouseEvents(true)
    }
    if (typeof created.setAlwaysOnTop === 'function') {
      created.setAlwaysOnTop(true, platform === 'darwin' ? 'floating' : 'screen-saver')
    }
    applySpotlightWin32Styles(created, loadKoffiFn, platform, arch, hasExplicitLoader)

    const preventNavigation = (event: { preventDefault(): void }): void => {
      event.preventDefault()
    }
    const markLoaded = (): void => {
      if (disposed || win !== created || created.isDestroyed()) return
      loaded = true
      pushViewState()
      if (visible && !shownForCurrentLoad) {
        shownForCurrentLoad = true
        if (typeof created.showInactive === 'function') {
          created.showInactive()
        }
      }
    }
    const contents = created.webContents
    contents.on('will-navigate', preventNavigation)
    contents.on('will-frame-navigate', preventNavigation)
    contents.on('will-redirect', preventNavigation)
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('did-finish-load', markLoaded)

    created.once('closed', () => {
      if (win === created) {
        clearIdleDisposeTimer()
        win = undefined
        loaded = false
        shownForCurrentLoad = false
        lastPushedViewStateKey = undefined
        visible = false
      }
    })

    win = created
    void created.loadURL(documentUrl).then(markLoaded).catch(() => undefined)
    return created
  }

  const hideInternal = (phase: 'spotlight' | 'paused', label?: string): boolean => {
    visible = false
    shownForCurrentLoad = false
    pendingViewState = { visible: false, phase, ...(label === undefined ? {} : { label }) }
    if (disposed || win === undefined || win.isDestroyed()) {
      clearIdleDisposeTimer()
      return false
    }
    pushViewState()
    win.hide()
    armIdleDisposeTimer()
    return true
  }

  return {
    show(target: GhostSpotlightTarget): boolean {
      if (disposed) return false
      if (!Number.isFinite(target.rect.w) || !Number.isFinite(target.rect.h) || target.rect.w <= 0 || target.rect.h <= 0) {
        return hideInternal(target.phase, target.label)
      }
      clearIdleDisposeTimer()
      const windowRef = ensureWindow()
      if (windowRef === undefined || windowRef.isDestroyed()) return false

      const dipWin = typeof BrowserWindow === 'function' && windowRef instanceof BrowserWindow ? windowRef : null
      const dipBounds = computeSpotlightDipBounds(target.rect, screenApi, dipWin)
      lastBounds = dipBounds
      const physicalBounds = computeSpotlightPhysicalBounds(target.rect, dipBounds, screenApi, dipWin)
      const positionedViaWin32 = platform === 'win32'
        && positionSpotlightWin32(windowRef, physicalBounds, loadKoffiFn, platform, arch, hasExplicitLoader)
      if (!positionedViaWin32 && typeof windowRef.setBounds === 'function') {
        windowRef.setBounds(dipBounds)
      }
      if (typeof windowRef.setIgnoreMouseEvents === 'function') {
        windowRef.setIgnoreMouseEvents(true)
      }
      if (!positionedViaWin32 && typeof windowRef.setAlwaysOnTop === 'function') {
        windowRef.setAlwaysOnTop(true, platform === 'darwin' ? 'floating' : 'screen-saver')
      }
      visible = true
      pendingViewState = {
        visible: true,
        phase: target.phase,
        ...(target.label === undefined ? {} : { label: target.label }),
      }
      if (loaded) {
        pushViewState()
        shownForCurrentLoad = true
        if (typeof windowRef.showInactive === 'function') {
          windowRef.showInactive()
        }
      }
      return true
    },

    pause(reason?: string): boolean {
      return hideInternal('paused', reason)
    },

    hide(): boolean {
      return hideInternal('paused')
    },

    isVisible(): boolean {
      return !disposed && visible && win !== undefined && !win.isDestroyed()
    },

    hasWindow(): boolean {
      return !disposed && win !== undefined && !win.isDestroyed()
    },

    getBounds(): Rectangle | null {
      return lastBounds === null ? null : { ...lastBounds }
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      visible = false
      shownForCurrentLoad = false
      clearIdleDisposeTimer()
      const active = win
      win = undefined
      loaded = false
      lastPushedViewStateKey = undefined
      if (active !== undefined && !active.isDestroyed()) {
        try { active.destroy() } catch { /* Ignore teardown race. */ }
      }
    },
  }
}

interface PendingR2RemoteEvent {
  readonly eventId: string
  readonly agentId: string
  readonly questionId: string
  readonly token: string
  readonly actionSummary: string
  readonly targetLabel: string
  readonly detail: string
  readonly options: ReadonlyArray<{ readonly label: string }>
}

export interface CoDrivePetBridgeTarget {
  isVisible(): boolean
  publishCoDrive(event: PetCoDriveHudEvent): boolean
  presentR2Confirm(payload: PetR2ConfirmPayload | null): boolean
}

export interface CoDriveMuxSocket {
  readonly readyState?: number
  send(data: string): void
  close(): void
  on(event: 'open' | 'close', listener: () => void): this
  on(event: 'message', listener: (data: RawData) => void): this
  on(event: 'error', listener: (error: Error) => void): this
}

export interface ObservationCoDriveBridgeOptions {
  readonly spotlight: GhostSpotlightHandle
  readonly wmInputLease: WmInputLeaseHandle
  readonly pet: CoDrivePetBridgeTarget
  readonly createSocket?: (url: string, cookie: string) => CoDriveMuxSocket
  readonly fetchFn?: (input: string, init?: RequestInit) => Promise<Response>
  readonly reconnectDelayMs?: number
  readonly r2StreamDedupWaitMs?: number
}

export interface ObservationCoDriveBridge {
  connect(hostUrl: string, hostCookie: string): void
  disconnect(): void
  handleWmInputInterrupt(event: WmInputInterruptEvent): void
  handleR2Decision(decision: PetR2DecisionEvent): Promise<void>
  dispose(): void
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function rawDataToUtf8(data: RawData): string {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return Buffer.from(data).toString('utf8')
}

function isValidR2Bounds(value: unknown): value is { readonly x: number; readonly y: number; readonly w: number; readonly h: number } {
  if (!isPlainRecord(value)) return false
  return typeof value.x === 'number' && Number.isFinite(value.x)
    && typeof value.y === 'number' && Number.isFinite(value.y)
    && typeof value.w === 'number' && Number.isFinite(value.w) && value.w > 0
    && typeof value.h === 'number' && Number.isFinite(value.h) && value.h > 0
}

function parseR2PreviewToken(detail: string | undefined): string | undefined {
  if (detail === undefined) return undefined
  const match = /\[r2-preview:([^\]]+)\]/u.exec(detail)
  return match?.[1]?.trim() || undefined
}

function isRemoteEventDownlinkFrame(value: unknown): value is
  | { readonly type: 'ready'; readonly clientId: string }
  | { readonly type: 'emit'; readonly event: string; readonly args: readonly unknown[] }
  | {
    readonly type: 'waterfall'
    readonly event: string
    readonly eventId: string
    readonly agentId: string
    readonly request: Readonly<Record<string, unknown>>
  }
  | { readonly type: 'cancel'; readonly eventId: string } {
  return isPlainRecord(value) && typeof value.type === 'string'
}

/**
 * Bridge Host `ObservationUiRemote` (`watchCoDrive`, `watchR2Prompt`, `getR2Preview`, `interruptCoDrive`)
 * and `$events` R2 confirmations into Electron's Ghost Spotlight, `WM_INPUT` hardware lease, and Pet HUD.
 */
export function createObservationCoDriveBridge(options: ObservationCoDriveBridgeOptions): ObservationCoDriveBridge {
  const { spotlight, wmInputLease, pet } = options
  const createSocket = options.createSocket ?? ((url, cookie) => new WebSocket(url, { headers: { cookie } }))
  const fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init))
  const reconnectDelayMs = options.reconnectDelayMs ?? 2_000
  const r2StreamDedupWaitMs = options.r2StreamDedupWaitMs ?? 80

  let disposed = false
  let connectedHostUrl: string | undefined
  let connectedCookie: string | undefined
  let socket: CoDriveMuxSocket | undefined
  let socketOpen = false
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let eventClientId: string | undefined
  let lastCoDriveSessionId = ''
  const watchedR2Sessions = new Set<string>()
  const pendingR2ByEventId = new Map<string, PendingR2RemoteEvent>()
  const deliveredR2PreviewsByToken = new Map<string, Record<string, unknown>>()
  const r2StreamWaiters = new Map<string, Set<() => void>>()
  const pendingWsInterrupts = new Map<string, { readonly sessionId: string; readonly reason: WmInputInterruptReason }>()

  const hasValidPreviewImage = (preview: Record<string, unknown>): boolean =>
    typeof preview.pngBase64 === 'string'
    && preview.pngBase64.length > 0
    && /^[A-Za-z0-9+/=]+$/u.test(preview.pngBase64)

  const rememberStreamR2Preview = (token: string, preview: Record<string, unknown>): void => {
    if (token.length === 0 || !hasValidPreviewImage(preview)) return
    if (!deliveredR2PreviewsByToken.has(token) && deliveredR2PreviewsByToken.size >= 16) {
      const oldest = deliveredR2PreviewsByToken.keys().next().value
      if (oldest !== undefined) deliveredR2PreviewsByToken.delete(oldest)
    }
    deliveredR2PreviewsByToken.set(token, preview)
    const waiters = r2StreamWaiters.get(token)
    if (waiters !== undefined) {
      r2StreamWaiters.delete(token)
      for (const wake of [...waiters]) wake()
    }
  }

  const waitForR2StreamPreview = (token: string, eventId: string, timeoutMs: number): Promise<void> => {
    if (deliveredR2PreviewsByToken.has(token) || timeoutMs <= 0) return Promise.resolve()
    return new Promise((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const set = r2StreamWaiters.get(token)
        if (set !== undefined) {
          set.delete(finish)
          if (set.size === 0) r2StreamWaiters.delete(token)
        }
        resolve()
      }
      const timer = setTimeout(() => {
        if (!pendingR2ByEventId.has(eventId)) {
          finish()
          return
        }
        finish()
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      let waiters = r2StreamWaiters.get(token)
      if (waiters === undefined) {
        waiters = new Set()
        r2StreamWaiters.set(token, waiters)
      }
      waiters.add(finish)
    })
  }

  const clearR2StreamWaiters = (): void => {
    for (const waiters of [...r2StreamWaiters.values()]) {
      for (const wake of [...waiters]) wake()
    }
    r2StreamWaiters.clear()
  }

  const isMuxSocketOpen = (): boolean =>
    socket !== undefined
    && socketOpen
    && (socket.readyState === undefined || socket.readyState === WebSocket.OPEN)

  const invokeInterruptHttpFallback = (sessionId: string, reason: WmInputInterruptReason): void => {
    void invokeHostRpc('avenloObservation/interruptCoDrive', {
      input: { sessionId, reason },
    }).catch(() => undefined)
  }

  const clearReconnectTimer = (): void => {
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
  }

  const invokeHostRpc = async (
    method: string,
    args: Record<string, unknown>,
  ): Promise<unknown> => {
    if (connectedHostUrl === undefined || connectedCookie === undefined) return undefined
    const origin = new URL(connectedHostUrl).origin
    const rpcId = randomUUID()
    const response = await fetchFn(new URL(`/api/${method}`, origin).href, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        cookie: connectedCookie,
      },
      body: JSON.stringify({
        type: 'client-request',
        rpcId,
        method,
        payload: { args },
      }),
    })
    if (!response.ok) return undefined
    const envelope: unknown = await response.json()
    if (
      !isPlainRecord(envelope)
      || envelope.type !== 'server-response'
      || envelope.rpcId !== rpcId
      || !isPlainRecord(envelope.result)
      || envelope.result.ok !== true
    ) {
      return undefined
    }
    return envelope.result.value
  }

  const sendEventResult = async (
    eventId: string,
    outcome: { readonly kind: 'next' } | { readonly kind: 'result'; readonly value: unknown },
  ): Promise<void> => {
    if (eventClientId === undefined || connectedHostUrl === undefined || connectedCookie === undefined) return
    await invokeHostRpc(REMOTE_EVENT_RESULT_ENDPOINT, {
      clientId: eventClientId,
      eventId,
      outcome,
    }).catch(() => undefined)
  }

  const ensureWatchingR2Session = (sessionId: string): void => {
    const trimmed = sessionId.trim()
    if (trimmed.length === 0 || watchedR2Sessions.has(trimmed) || socket === undefined) return
    if (watchedR2Sessions.size >= 8) {
      const oldest = watchedR2Sessions.values().next().value
      if (oldest !== undefined) {
        watchedR2Sessions.delete(oldest)
        try {
          socket.send(JSON.stringify({ type: 'cancel', streamId: `r2:${oldest}` }))
        } catch { /* Ignore closed socket during stream eviction. */ }
      }
    }
    watchedR2Sessions.add(trimmed)
    try {
      socket.send(JSON.stringify({
        type: 'open',
        streamId: `r2:${trimmed}`,
        endpoint: 'avenloObservation/watchR2Prompt',
        payload: { args: { sessionId: trimmed } },
      }))
    } catch {
      watchedR2Sessions.delete(trimmed)
    }
  }

  const handleCoDriveFrame = (raw: unknown): void => {
    if (!isPlainRecord(raw)) return
    const active = raw.active === true
    const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : ''
    const phase = raw.phase === 'background' || raw.phase === 'spotlight' || raw.phase === 'paused'
      ? raw.phase
      : 'paused'
    const label = typeof raw.label === 'string' ? raw.label : undefined
    const reason = typeof raw.reason === 'string' ? raw.reason : undefined
    const targetRect = isValidR2Bounds(raw.targetRect) ? raw.targetRect : undefined

    if (sessionId.length > 0) {
      lastCoDriveSessionId = sessionId
      ensureWatchingR2Session(sessionId)
    }

    if (active && phase === 'spotlight') {
      if (sessionId.length > 0) wmInputLease.startLease(sessionId)
      if (targetRect !== undefined) {
        spotlight.show({
          rect: targetRect,
          ...(label === undefined ? {} : { label }),
          phase: 'spotlight',
        })
      } else {
        spotlight.hide()
      }
      pet.publishCoDrive({
        active: true,
        sessionId,
        phase: 'spotlight',
        ...(targetRect === undefined ? {} : { targetRect }),
        ...(label === undefined ? {} : { label }),
      })
      return
    }

    if (active && phase === 'background') {
      wmInputLease.stopLease()
      spotlight.hide()
      pet.publishCoDrive({
        active: true,
        sessionId,
        phase: 'background',
        ...(targetRect === undefined ? {} : { targetRect }),
        ...(label === undefined ? {} : { label }),
      })
      return
    }

    wmInputLease.stopLease()
    spotlight.hide()
    const interruptedByUser = reason === 'wm_input' || reason === 'esc'
    pet.publishCoDrive({
      active: false,
      sessionId,
      phase: 'paused',
      ...(reason === undefined ? {} : { reason }),
      ...(interruptedByUser ? { hudText: CODRIVE_PAUSED_HUD_TEXT } : {}),
    })
  }

  const presentPreviewPayload = (
    preview: Record<string, unknown>,
    pending?: PendingR2RemoteEvent,
  ): void => {
    const token = typeof preview.token === 'string' ? preview.token : (pending?.token ?? '')
    const sessionId = typeof preview.sessionId === 'string' ? preview.sessionId : (pending?.agentId ?? '')
    if (token.length === 0 || sessionId.length === 0) return
    const actionSummary = typeof preview.actionSummary === 'string'
      ? preview.actionSummary
      : (pending?.actionSummary ?? '高风险 R2 操作确认')
    const targetLabel = typeof preview.targetLabel === 'string'
      ? preview.targetLabel
      : (pending?.targetLabel ?? '')
    const pngBase64 = typeof preview.pngBase64 === 'string' && /^[A-Za-z0-9+/=]+$/u.test(preview.pngBase64)
      ? preview.pngBase64
      : undefined
    const bounds = isValidR2Bounds(preview.bounds) ? preview.bounds : undefined
    const snippet = typeof preview.ocrOrUiaSnippet === 'string' ? preview.ocrOrUiaSnippet : undefined

    pet.publishCoDrive({
      active: true,
      sessionId,
      phase: 'escalate_prompt',
      ...(bounds === undefined ? {} : { targetRect: bounds }),
      label: actionSummary,
    })
    pet.presentR2Confirm({
      token,
      ...(pending === undefined ? {} : { eventId: pending.eventId }),
      sessionId,
      actionSummary,
      targetLabel,
      ...(snippet !== undefined ? { detail: snippet } : pending?.detail !== undefined ? { detail: pending.detail } : {}),
      ...(pngBase64 === undefined ? {} : { previewDataUrl: `data:image/png;base64,${pngBase64}` }),
      ...(pending?.options[0]?.label === undefined ? {} : { approveOnceLabel: pending.options[0].label }),
      ...(pending?.options[1]?.label === undefined ? {} : { approveSessionLabel: pending.options[1].label }),
      ...(pending?.options[2]?.label === undefined ? {} : { denyLabel: pending.options[2].label }),
    })
  }

  const handleR2StreamFrame = (raw: unknown): void => {
    if (raw === null) {
      if (pendingR2ByEventId.size === 0) {
        deliveredR2PreviewsByToken.clear()
        pet.presentR2Confirm(null)
      }
      return
    }
    if (!isPlainRecord(raw)) return
    const token = typeof raw.token === 'string' ? raw.token : ''
    rememberStreamR2Preview(token, raw)
    const matchingPending = [...pendingR2ByEventId.values()].find(item => item.token === token)
    presentPreviewPayload(raw, matchingPending)
  }

  const handleRemoteEventFrame = async (raw: unknown): Promise<void> => {
    if (!isRemoteEventDownlinkFrame(raw)) return
    if (raw.type === 'ready') {
      eventClientId = typeof raw.clientId === 'string' ? raw.clientId : undefined
      return
    }
    if (raw.type === 'cancel') {
      const removed = pendingR2ByEventId.get(raw.eventId)
      pendingR2ByEventId.delete(raw.eventId)
      if (removed !== undefined) {
        deliveredR2PreviewsByToken.delete(removed.token)
        const waiters = r2StreamWaiters.get(removed.token)
        if (waiters !== undefined) {
          for (const wake of [...waiters]) wake()
        }
        pet.presentR2Confirm(null)
      }
      return
    }
    if (raw.type !== 'waterfall' || raw.event !== 'user-questions/request') return
    const rawQuestions = raw.request.questions
    const questions = Array.isArray(rawQuestions) ? rawQuestions : []
    const r2Question = questions.find(
      (item): item is Record<string, unknown> => isPlainRecord(item) && item.id === 'avenlo-control-r2-consent',
    )
    if (r2Question === undefined) {
      await sendEventResult(raw.eventId, { kind: 'next' })
      return
    }
    if (!pet.isVisible()) {
      await sendEventResult(raw.eventId, { kind: 'next' })
      return
    }

    const questionText = typeof r2Question.question === 'string' ? r2Question.question : '高风险 R2 操作确认'
    const detail = typeof r2Question.detail === 'string' ? r2Question.detail : ''
    const token = parseR2PreviewToken(detail) ?? raw.eventId
    const optionsList: Array<{ readonly label: string }> = Array.isArray(r2Question.options)
      ? r2Question.options.flatMap(opt => (
        isPlainRecord(opt) && typeof opt.label === 'string' ? [{ label: opt.label }] : []
      ))
      : []

    const pending: PendingR2RemoteEvent = {
      eventId: raw.eventId,
      agentId: raw.agentId,
      questionId: 'avenlo-control-r2-consent',
      token,
      actionSummary: questionText,
      targetLabel: '',
      detail: detail.replace(/\s*\[r2-preview:[^\]]+\]/gu, '').trim(),
      options: optionsList,
    }
    pendingR2ByEventId.set(raw.eventId, pending)
    ensureWatchingR2Session(raw.agentId)
    pet.publishCoDrive({
      active: true,
      sessionId: raw.agentId,
      phase: 'escalate_prompt',
      label: questionText,
    })

    let streamPreview = deliveredR2PreviewsByToken.get(token)
    if (streamPreview === undefined && isMuxSocketOpen() && watchedR2Sessions.has(raw.agentId)) {
      await waitForR2StreamPreview(token, raw.eventId, r2StreamDedupWaitMs)
      streamPreview = deliveredR2PreviewsByToken.get(token)
    }

    if (!pendingR2ByEventId.has(raw.eventId)) return
    if (streamPreview !== undefined) {
      presentPreviewPayload(streamPreview, pending)
      return
    }

    let preview = await invokeHostRpc('avenloObservation/getR2Preview', {
      sessionId: raw.agentId,
      token,
    }).catch(() => undefined)
    if (!isPlainRecord(preview) && lastCoDriveSessionId.length > 0 && lastCoDriveSessionId !== raw.agentId) {
      preview = await invokeHostRpc('avenloObservation/getR2Preview', {
        sessionId: lastCoDriveSessionId,
        token,
      }).catch(() => undefined)
    }

    if (!pendingR2ByEventId.has(raw.eventId)) return
    const lateStreamPreview = deliveredR2PreviewsByToken.get(token)
    if (lateStreamPreview !== undefined) {
      presentPreviewPayload(lateStreamPreview, pending)
    } else if (isPlainRecord(preview)) {
      presentPreviewPayload(preview, pending)
    } else {
      presentPreviewPayload({
        token,
        sessionId: raw.agentId,
        actionSummary: pending.actionSummary,
        targetLabel: pending.targetLabel,
      }, pending)
    }
  }

  const teardownSocket = (): void => {
    clearReconnectTimer()
    socketOpen = false
    eventClientId = undefined
    watchedR2Sessions.clear()
    pendingR2ByEventId.clear()
    deliveredR2PreviewsByToken.clear()
    pendingWsInterrupts.clear()
    clearR2StreamWaiters()
    const current = socket
    socket = undefined
    if (current !== undefined) {
      try { current.close() } catch { /* Ignore closed socket. */ }
    }
  }

  const openMuxSocket = (): void => {
    if (disposed || connectedHostUrl === undefined || connectedCookie === undefined) return
    clearReconnectTimer()
    const origin = new URL(connectedHostUrl).origin
    const wsUrl = `${origin.replace(/^http/u, 'ws')}${REMOTE_STREAM_MUX_PATH}`
    const ws = createSocket(wsUrl, connectedCookie)
    socket = ws
    socketOpen = ws.readyState === WebSocket.OPEN

    ws.on('open', () => {
      if (socket !== ws || disposed) return
      socketOpen = true
      ws.send(JSON.stringify({
        type: 'open',
        streamId: 'codrive',
        endpoint: 'avenloObservation/watchCoDrive',
        payload: { args: {} },
      }))
      ws.send(JSON.stringify({
        type: 'open',
        streamId: 'events',
        endpoint: REMOTE_EVENT_STREAM_ENDPOINT,
        payload: { args: {} },
      }))
    })

    ws.on('message', (rawData) => {
      if (socket !== ws || disposed) return
      let frame: ReturnType<typeof parseRemoteStreamServerMessage>
      try {
        frame = parseRemoteStreamServerMessage(rawDataToUtf8(rawData))
      } catch {
        return
      }
      if (frame.type === 'error') {
        if (frame.streamId.startsWith('interrupt:')) {
          const pending = pendingWsInterrupts.get(frame.streamId)
          pendingWsInterrupts.delete(frame.streamId)
          if (pending !== undefined) {
            invokeInterruptHttpFallback(pending.sessionId, pending.reason)
          }
        }
        return
      }
      if (frame.type === 'end') {
        if (frame.streamId.startsWith('interrupt:')) {
          pendingWsInterrupts.delete(frame.streamId)
        }
        return
      }
      if (frame.streamId.startsWith('interrupt:')) {
        pendingWsInterrupts.delete(frame.streamId)
        return
      }
      if (frame.streamId === 'codrive') {
        handleCoDriveFrame(frame.value)
        return
      }
      if (frame.streamId === 'events') {
        void handleRemoteEventFrame(frame.value)
        return
      }
      if (frame.streamId.startsWith('r2:')) {
        handleR2StreamFrame(frame.value)
      }
    })

    const scheduleReconnect = (): void => {
      if (socket !== ws || disposed || connectedHostUrl === undefined || reconnectTimer !== undefined) return
      socket = undefined
      socketOpen = false
      eventClientId = undefined
      watchedR2Sessions.clear()
      pendingWsInterrupts.clear()
      clearR2StreamWaiters()
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined
        openMuxSocket()
      }, reconnectDelayMs)
      reconnectTimer.unref()
    }

    ws.on('error', () => {
      scheduleReconnect()
    })
    ws.on('close', () => {
      scheduleReconnect()
    })
  }

  return {
    connect(hostUrl: string, hostCookie: string): void {
      if (disposed) return
      teardownSocket()
      connectedHostUrl = hostUrl
      connectedCookie = hostCookie
      openMuxSocket()
    },

    disconnect(): void {
      connectedHostUrl = undefined
      connectedCookie = undefined
      teardownSocket()
      wmInputLease.stopLease()
      spotlight.hide()
      pet.presentR2Confirm(null)
    },

    handleWmInputInterrupt(event: WmInputInterruptEvent): void {
      spotlight.pause(CODRIVE_PAUSED_HUD_TEXT)
      pet.publishCoDrive({
        active: false,
        sessionId: event.sessionId,
        phase: 'paused',
        reason: event.reason,
        hudText: CODRIVE_PAUSED_HUD_TEXT,
      })
      if (isMuxSocketOpen() && socket !== undefined) {
        const streamId = `interrupt:${randomUUID()}`
        if (pendingWsInterrupts.size >= 32) {
          const oldest = pendingWsInterrupts.keys().next().value
          if (oldest !== undefined) pendingWsInterrupts.delete(oldest)
        }
        pendingWsInterrupts.set(streamId, { sessionId: event.sessionId, reason: event.reason })
        try {
          socket.send(JSON.stringify({
            type: 'open',
            streamId,
            endpoint: 'avenloObservation/coDriveInterruptStream',
            payload: {
              args: {
                input: {
                  sessionId: event.sessionId,
                  reason: event.reason,
                },
              },
            },
          }))
          return
        } catch {
          pendingWsInterrupts.delete(streamId)
        }
      }
      invokeInterruptHttpFallback(event.sessionId, event.reason)
    },

    async handleR2Decision(decision: PetR2DecisionEvent): Promise<void> {
      const targetPending = (decision.eventId !== undefined ? pendingR2ByEventId.get(decision.eventId) : undefined)
        ?? [...pendingR2ByEventId.values()].find(item => item.token === decision.token)
      pet.presentR2Confirm(null)
      if (targetPending === undefined) return
      pendingR2ByEventId.delete(targetPending.eventId)
      deliveredR2PreviewsByToken.delete(targetPending.token)

      const selectedLabel = decision.decision === 'allow-once'
        ? (targetPending.options.find(opt => opt.label.includes('一次'))?.label ?? targetPending.options[0]?.label ?? '仅此一次允许')
        : decision.decision === 'allow-session'
          ? (targetPending.options.find(opt => opt.label.includes('会话'))?.label ?? targetPending.options[1]?.label ?? '本会话内允许')
          : (targetPending.options.find(opt => opt.label.includes('拒绝'))?.label ?? targetPending.options.at(-1)?.label ?? '拒绝')

      await sendEventResult(targetPending.eventId, {
        kind: 'result',
        value: {
          answers: [{ id: targetPending.questionId, selected: [selectedLabel] }],
        },
      })
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      connectedHostUrl = undefined
      connectedCookie = undefined
      teardownSocket()
      wmInputLease.dispose()
      spotlight.dispose()
    },
  }
}
