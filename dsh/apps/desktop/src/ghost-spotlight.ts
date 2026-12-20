/**
 * Click-through Ghost Spotlight overlay window (`dsh-app://pet/spotlight.html`) with
 * Win32 `WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE` enforcement via `loadWin32Koffi()`,
 * mixed-DPI multi-monitor bounding box placement via `convertPhysicalRectToDip`, pure-coordinate
 * bullseye + click ripple + dry-run preview rendering, and Host `ObservationUiRemote` CoDrive / R2 bridge.
 */
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { BrowserWindow, screen, type Rectangle } from 'electron'
import WebSocket, { type RawData } from 'ws'
import {
  parseRemoteStreamServerMessage,
  REMOTE_EVENT_RESULT_ENDPOINT,
  REMOTE_EVENT_STREAM_ENDPOINT,
  REMOTE_STREAM_MUX_PATH,
} from '@deepseek-ai/dsh-api-gateway/stream-protocol'
import { excludeWindowFromCapture } from './capture-exclusion.ts'
import {
  convertPhysicalRectToDip,
  loadWin32Koffi,
  type PhysicalToDipScreenApi,
} from './pet-window.ts'
import {
  reportDesktopMainFallback,
  runDesktopTeardown,
  type PetCoDriveHudEvent,
  type PetR2ConfirmPayload,
  type PetR2DecisionEvent,
} from './pet-ipc.ts'
import {
  SPOTLIGHT_DOCUMENT_URL, SPOTLIGHT_IDLE_DISPOSE_DELAY_MS, SPOTLIGHT_UPDATE_CHANNEL,
  buildPointTargetRect, buildR2PreviewCacheKey, extractPendingR2Question, hasValidR2PreviewImage,
  isPlainRecord, isRemoteEventDownlinkFrame, isSameSpotlightViewState, isValidSpotlightRect,
  normalizeGhostSpotlightTarget, parseCoDriveFrame, parseHostRpcEnvelopeValue,
  parseSettingsCornerFailSafe, resolveOverlayWindowLayout, resolveR2DecisionAnswerLabel,
  toCoDrivePausedHudText, toHostCoDriveInterruptReason, type GhostSpotlightPhase,
  type GhostSpotlightTarget, type GhostSpotlightViewState, type PendingR2RemoteEvent,
} from './ghost-spotlight-protocol.ts'
import {
  applySpotlightWin32Styles,
  computeSpotlightPhysicalBounds,
  positionSpotlightWin32,
  type SpotlightWindowLike,
} from './ghost-spotlight-win32.ts'
import type { WmInputInterruptEvent, WmInputLeaseHandle } from './wm-input-lease.ts'
import type { Takeover } from './skydive-protocol.ts'

export * from './ghost-spotlight-protocol.ts'
export {
  GWL_EXSTYLE,
  WS_EX_NOACTIVATE,
  WS_EX_TOOLWINDOW,
  WS_EX_TRANSPARENT,
  applySpotlightWin32Styles,
  computeSpotlightDipBounds,
  computeSpotlightPhysicalBounds,
  type SpotlightWebContentsLike,
  type SpotlightWindowLike,
} from './ghost-spotlight-win32.ts'

export interface GhostSpotlightOptions {
  readonly onPointerChange?: (sessionId: string | undefined) => void
  readonly documentUrl?: string
  readonly loadKoffi?: typeof loadWin32Koffi
  readonly createWindow?: (options: Electron.BrowserWindowConstructorOptions) => SpotlightWindowLike
  readonly screenApi?: PhysicalToDipScreenApi
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly idleDisposeDelayMs?: number
}

export interface GhostSpotlightHandle {
  prepare?(): void
  show(target: GhostSpotlightTarget): boolean
  pause(reason?: string): boolean
  hide(completedSession?: string): boolean
  isVisible(): boolean
  hasWindow?(): boolean
  getBounds(): Rectangle | null
  dispose(): void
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
  let rippleSeq = 0
  let lastBounds: Rectangle | null = null
  let lastPushedViewState: GhostSpotlightViewState | undefined
  let idleDisposeTimer: ReturnType<typeof setTimeout> | undefined
  let annotationTimer: ReturnType<typeof setTimeout> | undefined
  let pointerSession: string | undefined
  let pointerTimer: ReturnType<typeof setTimeout> | undefined
  const clearAnnotationTimer = (): void => {
    if (annotationTimer === undefined) return
    clearTimeout(annotationTimer)
    annotationTimer = undefined
  }
  const clearPointer = (): void => {
    clearTimeout(pointerTimer)
    pointerTimer = undefined
    if (!pointerSession) return
    pointerSession = undefined
    options.onPointerChange?.(undefined)
  }
  let pendingViewState: GhostSpotlightViewState = {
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
    lastPushedViewState = undefined
    if (!active.isDestroyed()) {
      runDesktopTeardown('spotlight-idle-destroy', () => {
        active.destroy()
      })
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

  const armPointerTimer = (): void => {
    clearTimeout(pointerTimer)
    pointerTimer = setTimeout(() => { hideInternal('paused') }, 520)
    pointerTimer.unref()
  }

  const pushViewState = (): void => {
    if (disposed || win === undefined || win.isDestroyed() || !loaded) return
    if (isSameSpotlightViewState(lastPushedViewState, pendingViewState)) return
    lastPushedViewState = pendingViewState
    const contents = win.webContents
    if (typeof contents.send === 'function') {
      const sendIpc = contents.send.bind(contents)
      runDesktopTeardown('spotlight-push-ipc', () => {
        sendIpc(SPOTLIGHT_UPDATE_CHANNEL, pendingViewState)
      })
    } else if (typeof contents.executeJavaScript === 'function') {
      void contents.executeJavaScript(`window.__dshSpotlightUpdate?.(${JSON.stringify(pendingViewState)})`).catch((error: unknown) => {
        reportDesktopMainFallback('spotlight-push-js', error, true)
      })
    }
  }

  const ensureWindow = (): SpotlightWindowLike | undefined => {
    if (disposed) return undefined
    if (win !== undefined && !win.isDestroyed()) return win

    loaded = false
    shownForCurrentLoad = false
    lastPushedViewState = undefined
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
        preload: fileURLToPath(new URL('./preload-spotlight.cjs', import.meta.url)),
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
    excludeWindowFromCapture(created, { platform, arch, ...(hasExplicitLoader ? { loadKoffi: loadKoffiFn } : {}) })

    const preventNavigation = (event: { preventDefault(): void }): void => {
      event.preventDefault()
    }
    const resetWindowState = (targetWin: SpotlightWindowLike): void => {
      if (win !== targetWin) return
      clearPointer(); clearAnnotationTimer(); clearIdleDisposeTimer()
      win = undefined; loaded = false; shownForCurrentLoad = false; lastPushedViewState = undefined; visible = false
    }
    const markLoaded = (): void => {
      if (disposed || win !== created || created.isDestroyed()) return
      loaded = true
      if (!visible) return
      pushViewState()
      if (!shownForCurrentLoad) {
        shownForCurrentLoad = true
        created.showInactive?.()
        if (pointerSession) { armPointerTimer(); options.onPointerChange?.(pointerSession) }
      }
    }
    const contents = created.webContents
    contents.on('will-navigate', preventNavigation)
    contents.on('will-frame-navigate', preventNavigation)
    contents.on('will-redirect', preventNavigation)
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('did-finish-load', markLoaded)

    created.once('closed', () => { resetWindowState(created) })

    win = created
    void created.loadURL(documentUrl).then(markLoaded).catch((error: unknown) => {
      console.warn('[ghost-spotlight] failed to load spotlight URL:', error instanceof Error ? error.message : String(error))
      resetWindowState(created)
      if (!created.isDestroyed()) created.destroy()
    })
    return created
  }

  const hideInternal = (phase: GhostSpotlightPhase, label?: string): boolean => {
    clearPointer()
    clearAnnotationTimer()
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
    prepare(): void {
      if (disposed || visible || win) return
      ensureWindow()
      armIdleDisposeTimer()
    },
    show(target: GhostSpotlightTarget): boolean {
      if (disposed) return false
      const normalized = normalizeGhostSpotlightTarget(target)
      if (normalized === null) {
        return hideInternal(target.phase, target.label)
      }
      clearIdleDisposeTimer()
      const windowRef = ensureWindow()
      if (windowRef === undefined || windowRef.isDestroyed()) return false
      const confirmedSession = normalized.phase === 'spotlight' && normalized.mode === 'live'
        && normalized.isPointOnly && normalized.point ? target.confirmedPointerSession : undefined
      if (confirmedSession !== pointerSession) clearPointer()

      const dipWin = typeof BrowserWindow === 'function' && windowRef instanceof BrowserWindow ? windowRef : null
      const fp = normalized.annotation?.fromPoint
      const spannedRect = fp === undefined ? normalized.rect : {
        x: Math.min(normalized.rect.x, fp.x - 16),
        y: Math.min(normalized.rect.y, fp.y - 16),
        w: Math.max(1, Math.max(normalized.rect.x + normalized.rect.w, fp.x + 16) - Math.min(normalized.rect.x, fp.x - 16)),
        h: Math.max(1, Math.max(normalized.rect.y + normalized.rect.h, fp.y + 16) - Math.min(normalized.rect.y, fp.y - 16)),
      }
      const dipTarget = convertPhysicalRectToDip(
        { left: spannedRect.x, top: spannedRect.y, right: spannedRect.x + spannedRect.w, bottom: spannedRect.y + spannedRect.h },
        screenApi, dipWin,
      )
      const scaleX = spannedRect.w > 0 ? dipTarget.width / spannedRect.w : 0
      const scaleY = spannedRect.h > 0 ? dipTarget.height / spannedRect.h : 0
      const uniformScale = scaleX > 0 && Math.abs(scaleX - scaleY) < 1e-3
      const toDipPoint = (pt: { readonly x: number; readonly y: number }) => {
        if (uniformScale && pt.x >= spannedRect.x && pt.x <= spannedRect.x + spannedRect.w
          && pt.y >= spannedRect.y && pt.y <= spannedRect.y + spannedRect.h) {
          return { x: dipTarget.x + (pt.x - spannedRect.x) * scaleX, y: dipTarget.y + (pt.y - spannedRect.y) * scaleY }
        }
        const converted = convertPhysicalRectToDip({ left: pt.x, top: pt.y, right: pt.x, bottom: pt.y }, screenApi, dipWin)
        return { x: converted.x, y: converted.y }
      }
      const dipPoint = normalized.point === undefined ? undefined : toDipPoint(normalized.point)
      const layout = resolveOverlayWindowLayout(dipTarget, dipPoint, normalized)
      lastBounds = layout.dipBounds
      const physicalBounds = computeSpotlightPhysicalBounds(spannedRect, layout.dipBounds, screenApi, dipWin, dipTarget)
      const positionedViaWin32 = platform === 'win32'
        && positionSpotlightWin32(windowRef, physicalBounds, loadKoffiFn, platform, arch, hasExplicitLoader)
      if (!positionedViaWin32 && typeof windowRef.setBounds === 'function') {
        windowRef.setBounds(layout.dipBounds)
      }
      if (!positionedViaWin32 && typeof windowRef.setAlwaysOnTop === 'function') {
        windowRef.setAlwaysOnTop(true, platform === 'darwin' ? 'floating' : 'screen-saver')
      }
      visible = true
      if (normalized.ripple) {
        rippleSeq += 1
      }
      const localAnnotation = normalized.annotation === undefined || fp === undefined
        ? normalized.annotation
        : (() => {
          const dipFrom = toDipPoint(fp)
          return {
            ...normalized.annotation,
            fromPoint: {
              x: Math.max(4, Math.min(layout.dipBounds.width - 4, Math.round(dipFrom.x - layout.dipBounds.x))),
              y: Math.max(4, Math.min(layout.dipBounds.height - 4, Math.round(dipFrom.y - layout.dipBounds.y))),
            },
          }
        })()
      pendingViewState = {
        visible: true,
        ...(confirmedSession ? { pointerConfirmed: true } : {}),
        phase: normalized.phase,
        mode: normalized.mode,
        frame: layout.frame,
        ...(normalized.label === undefined ? {} : { label: normalized.label }),
        ...(layout.localPoint === undefined ? {} : { point: layout.localPoint }),
        ...(normalized.ripple ? { ripple: true, rippleSeq } : {}),
        ...(localAnnotation === undefined ? {} : { annotation: localAnnotation }),
      }
      clearAnnotationTimer()
      if (localAnnotation !== undefined && !confirmedSession) {
        annotationTimer = setTimeout(() => { hideInternal('paused') }, localAnnotation.durationMs ?? 5_500)
        annotationTimer.unref()
      }
      if (confirmedSession) pointerSession = confirmedSession
      if (loaded) {
        pushViewState()
        if (!shownForCurrentLoad) {
          shownForCurrentLoad = true
          if (typeof windowRef.showInactive === 'function') {
            windowRef.showInactive()
          }
        }
        if (confirmedSession) {
          armPointerTimer()
          options.onPointerChange?.(confirmedSession)
        }
      }
      return true
    },

    pause(reason?: string): boolean {
      return hideInternal('paused', reason)
    },

    hide(completedSession?: string): boolean {
      // A normal end-of-step frame may arrive before the compositor has painted the readback.
      if (completedSession && completedSession === pointerSession) return true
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
      clearAnnotationTimer()
      clearPointer()
      visible = false
      shownForCurrentLoad = false
      clearIdleDisposeTimer()
      const active = win
      win = undefined
      loaded = false
      lastPushedViewState = undefined
      if (active !== undefined && !active.isDestroyed()) {
        runDesktopTeardown('spotlight-dispose-destroy', () => {
          active.destroy()
        })
      }
    },
  }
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
  readonly onTakeoverChange?: (status: Takeover) => void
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
  yieldPendingR2ToWeb(): Promise<void>
  dispose(): void
}

function rawDataToUtf8(data: RawData): string {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return Buffer.from(data).toString('utf8')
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

  const screenMod: unknown = screen
  let cachedDisplayBounds: Rectangle[] | undefined
  const invalidateDisplayBounds = (): void => { cachedDisplayBounds = undefined }
  let detachDisplayListeners: (() => void) | undefined
  if (
    typeof screenMod === 'object'
    && screenMod !== null
    && typeof Reflect.get(screenMod, 'getAllDisplays') === 'function'
    && typeof Reflect.get(screenMod, 'getCursorScreenPoint') === 'function'
  ) {
    if (typeof Reflect.get(screenMod, 'on') === 'function' && typeof Reflect.get(screenMod, 'removeListener') === 'function') {
      screen.on('display-added', invalidateDisplayBounds)
      screen.on('display-removed', invalidateDisplayBounds)
      screen.on('display-metrics-changed', invalidateDisplayBounds)
      detachDisplayListeners = () => {
        screen.removeListener('display-added', invalidateDisplayBounds)
        screen.removeListener('display-removed', invalidateDisplayBounds)
        screen.removeListener('display-metrics-changed', invalidateDisplayBounds)
      }
    }
    wmInputLease.configureFailSafe?.({
      virtualScreenBounds: () => (cachedDisplayBounds ??= screen.getAllDisplays().map(display => display.bounds)),
      getCursorPos: () => screen.getCursorScreenPoint(),
    })
  }

  let disposed = false
  let connectedHostUrl: string | undefined
  let connectedCookie: string | undefined
  let socket: CoDriveMuxSocket | undefined
  let socketOpen = false
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let reconnectAttempts = 0
  let eventClientId: string | undefined
  let lastCoDriveSessionId = ''
  const watchedR2Sessions = new Set<string>()
  const pendingR2ByEventId = new Map<string, PendingR2RemoteEvent>()
  const deliveredR2PreviewsByToken = new Map<string, Record<string, unknown>>()
  const r2StreamWaiters = new Map<string, Set<() => void>>()
  interface PendingInterrupt {
    readonly sessionId: string
    readonly reason: 'wm_input' | 'esc' | 'panic'
    readonly takeoverId: string | undefined
    readonly requestId: string
    readonly hudText: string
    readonly localReleased: boolean
    readonly abort: AbortController
    readonly unavailable?: true
    timer?: ReturnType<typeof setTimeout>
    fallbackStarted?: boolean
    confirmed?: boolean
  }
  const pendingWsInterrupts = new Map<string, PendingInterrupt>()
  interface CoDriveLeaseState {
    readonly attempt: number
    readonly sessionId: string
    readonly takeoverId: string
    confirmed: boolean
    spotlightActive: boolean
  }
  let leaseAttemptSeq = 0
  let activeLease: CoDriveLeaseState | undefined
  let latestInterrupt: PendingInterrupt | undefined
  const clearLease = (): void => {
    leaseAttemptSeq += 1
    activeLease = undefined
  }
  const isConfirmedLease = (sessionId: string, takeoverId: string): boolean =>
    activeLease !== undefined && activeLease.confirmed && activeLease.sessionId === sessionId && activeLease.takeoverId === takeoverId

  const rememberStreamR2Preview = (sessionId: string, token: string, preview: Record<string, unknown>): void => {
    if (sessionId.length === 0 || token.length === 0 || !hasValidR2PreviewImage(preview)) return
    const key = buildR2PreviewCacheKey(sessionId, token)
    if (!deliveredR2PreviewsByToken.has(key) && deliveredR2PreviewsByToken.size >= 16) {
      const oldest = deliveredR2PreviewsByToken.keys().next().value
      if (oldest !== undefined) deliveredR2PreviewsByToken.delete(oldest)
    }
    deliveredR2PreviewsByToken.set(key, preview)
    const waiters = r2StreamWaiters.get(key)
    if (waiters !== undefined) {
      r2StreamWaiters.delete(key)
      for (const wake of [...waiters]) wake()
    }
  }

  const waitForR2StreamPreview = (sessionId: string, token: string, timeoutMs: number): Promise<void> => {
    const key = buildR2PreviewCacheKey(sessionId, token)
    if (deliveredR2PreviewsByToken.has(key) || timeoutMs <= 0) return Promise.resolve()
    return new Promise((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const set = r2StreamWaiters.get(key)
        if (set !== undefined) {
          set.delete(finish)
          if (set.size === 0) r2StreamWaiters.delete(key)
        }
        resolve()
      }
      const timer = setTimeout(() => { finish() }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      let waiters = r2StreamWaiters.get(key)
      if (waiters === undefined) {
        waiters = new Set()
        r2StreamWaiters.set(key, waiters)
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
    socket !== undefined && socketOpen && (socket.readyState === undefined || socket.readyState === WebSocket.OPEN)
  const clearReconnectTimer = (): void => { if (reconnectTimer !== undefined) { clearTimeout(reconnectTimer); reconnectTimer = undefined } }

  const invokeHostRpc = async (
    method: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    if (connectedHostUrl === undefined || connectedCookie === undefined) return undefined
    const origin = new URL(connectedHostUrl).origin
    const rpcId = randomUUID()
    const response = await fetchFn(new URL(`/api/${method}`, origin).href, {
      method: 'POST',
      ...(signal ? { signal } : {}),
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
    return parseHostRpcEnvelopeValue(envelope, rpcId)
  }

  const interruptInput = (p: PendingInterrupt) => ({
    sessionId: p.sessionId, reason: p.reason,
    ...(p.takeoverId ? { takeoverId: p.takeoverId, requestId: p.requestId } : {}),
  })

  const finishInterrupt = (streamId: string, receipt?: unknown): void => {
    const pending = pendingWsInterrupts.get(streamId)
    if (!pending) return
    pendingWsInterrupts.delete(streamId)
    clearTimeout(pending.timer)
    pending.abort.abort()
    if (disposed || latestInterrupt !== pending) return
    const confirmed = isPlainRecord(receipt) && receipt.interrupted === true
      && (!pending.takeoverId || (receipt.takeoverId === pending.takeoverId && receipt.requestId === pending.requestId))
      && (receipt.releasedModifiers === true || (receipt.modifierStatus === 'not_needed' && pending.localReleased))
    if (confirmed) pending.confirmed = true
    if ((confirmed || pending.reason === 'panic') && activeLease !== undefined && activeLease.takeoverId === pending.takeoverId && activeLease.sessionId === pending.sessionId) {
      clearLease()
    }
    options.onTakeoverChange?.(pending.unavailable ? 'unavailable' : (confirmed ? 'idle' : 'unconfirmed'))
    const hudText = confirmed ? pending.hudText : '未确认停止，请按停止键并检查键鼠。'
    spotlight.pause(hudText)
    pet.publishCoDrive({ active: false, sessionId: pending.sessionId, phase: 'paused', reason: pending.reason, hudText })
  }

  // The same lease and request ID travel over both transports. A late reply cannot
  // overwrite a newer task, and a delayed retry cannot stop that newer task.
  const fallbackInterrupt = (streamId: string): void => {
    const pending = pendingWsInterrupts.get(streamId)
    if (!pending || pending.fallbackStarted) return
    pending.fallbackStarted = true
    clearTimeout(pending.timer)
    pending.timer = setTimeout(() => { finishInterrupt(streamId) }, 2500)
    pending.timer.unref()
    void invokeHostRpc('avenloObservation/interruptCoDrive', { input: interruptInput(pending) }, pending.abort.signal)
      .then((result) => { finishInterrupt(streamId, result) }, () => { finishInterrupt(streamId) })
  }

  const requestInterrupt = (event: WmInputInterruptEvent, preserveUnavailable = false): void => {
    const hostReason = toHostCoDriveInterruptReason(event.reason)
    if (disposed || (hostReason !== 'panic' && activeLease && event.sessionId !== activeLease.sessionId)) return
    const pending: PendingInterrupt = {
      sessionId: event.sessionId, takeoverId: activeLease?.takeoverId, requestId: randomUUID(), abort: new AbortController(),
      reason: hostReason, hudText: toCoDrivePausedHudText(event.reason),
      localReleased: event.releasedModifiers, ...(preserveUnavailable ? { unavailable: true } : {}),
    }
    latestInterrupt = pending
    const streamId = `interrupt:${pending.requestId}`
    if (pendingWsInterrupts.size >= 32) {
      const oldest = pendingWsInterrupts.keys().next().value
      if (oldest) finishInterrupt(oldest)
    }
    pendingWsInterrupts.set(streamId, pending)
    options.onTakeoverChange?.(preserveUnavailable ? 'unavailable' : 'stopping')
    const hudText = '正在接管，等待停止确认…'
    spotlight.pause(hudText)
    pet.publishCoDrive({ active: false, sessionId: event.sessionId, phase: 'paused', reason: event.reason, hudText })
    if (!isMuxSocketOpen() || !socket) {
      fallbackInterrupt(streamId)
      return
    }
    pending.timer = setTimeout(() => { fallbackInterrupt(streamId) }, 350)
    pending.timer.unref()
    try {
      socket.send(JSON.stringify({
        type: 'open', streamId, endpoint: 'avenloObservation/coDriveInterruptStream',
        payload: { args: { input: interruptInput(pending) } },
      }))
    } catch {
      fallbackInterrupt(streamId)
    }
  }

  const armTakeover = (sessionId: string, takeoverId: string, active: boolean): void => {
    if (latestInterrupt !== undefined && !latestInterrupt.confirmed && latestInterrupt.sessionId === sessionId) return
    if (activeLease?.sessionId === sessionId && activeLease.takeoverId === takeoverId) {
      activeLease.spotlightActive = active
      if (!active && !latestInterrupt) wmInputLease.pauseLease?.()
      return
    }
    if (spotlight.isVisible()) spotlight.hide()
    wmInputLease.stopLease()
    const lease: CoDriveLeaseState = { attempt: ++leaseAttemptSeq, sessionId, takeoverId, confirmed: false, spotlightActive: active }
    activeLease = lease
    latestInterrupt = undefined
    const unavailable = () => {
      if (disposed || activeLease !== lease || latestInterrupt) return
      const releasedModifiers = wmInputLease.releaseModifiers()
      wmInputLease.stopLease()
      requestInterrupt({ sessionId, reason: 'esc', elapsedMs: 0, releasedModifiers }, true)
    }
    if (!wmInputLease.startLease(sessionId)) { unavailable(); return }
    if (!active) wmInputLease.pauseLease?.()
    void invokeHostRpc('avenloObservation/confirmCoDriveLease', {
      input: { sessionId, takeoverId },
    }, AbortSignal.timeout(2000)).then((ack) => {
      if (disposed || activeLease !== lease || latestInterrupt) return
      if (!isPlainRecord(ack) || ack.armed !== true) { unavailable(); return }
      lease.confirmed = true
      if (lease.spotlightActive) options.onTakeoverChange?.('watching')
    }, unavailable)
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
    if (trimmed.length === 0 || trimmed.startsWith('avenlo-skydive-') || watchedR2Sessions.has(trimmed) || socket === undefined) return
    if (watchedR2Sessions.size >= 8) {
      const oldest = watchedR2Sessions.values().next().value
      if (oldest !== undefined) {
        watchedR2Sessions.delete(oldest)
        const targetSocket = socket
        runDesktopTeardown('spotlight-ws-evict-cancel', () => {
          targetSocket.send(JSON.stringify({ type: 'cancel', streamId: `r2:${oldest}` }))
        })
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
    const frame = parseCoDriveFrame(raw)
    if (frame === null) return

    const isDryRunPreview = frame.phase === 'spotlight'
      && ((frame.mode === 'dry_run' && !frame.ripple) || frame.annotation !== undefined)
    const isNonTakeoverFrame = frame.active && (frame.phase === 'background' || isDryRunPreview)
    if (frame.sessionId.length > 0) {
      if (!isNonTakeoverFrame || activeLease === undefined || activeLease.sessionId === frame.sessionId) {
        lastCoDriveSessionId = frame.sessionId
      }
      ensureWatchingR2Session(frame.sessionId)
    }
    if (!frame.active && frame.reason === 'speculation_aborted') {
      if (activeLease === undefined) {
        spotlight.hide(frame.sessionId || undefined)
        if (frame.sessionId.length > 0) {
          pet.publishCoDrive({ active: false, sessionId: frame.sessionId, phase: 'paused' })
        }
      }
      return
    }
    if (!isNonTakeoverFrame && frame.takeoverId && frame.sessionId && (frame.active || frame.reason === undefined)) {
      const spotlightActive = frame.active && frame.phase === 'spotlight' && !isDryRunPreview
      armTakeover(frame.sessionId, frame.takeoverId, spotlightActive)
      if (latestInterrupt) return
      if (!frame.active) {
        spotlight.hide(frame.reason === undefined ? frame.sessionId : undefined)
        pet.publishCoDrive({ active: false, sessionId: frame.sessionId, phase: 'paused' })
        return
      }
    } else if (!isNonTakeoverFrame) {
      clearLease()
      if (frame.active) {
        if (latestInterrupt !== undefined && !latestInterrupt.confirmed && latestInterrupt.sessionId === frame.sessionId) return
        latestInterrupt = undefined
      }
    }
    if (frame.active && frame.phase === 'spotlight') {
      if (isDryRunPreview && (frame.targetRect !== undefined || frame.point !== undefined)) {
        spotlight.show({
          ...(frame.targetRect === undefined ? {} : { rect: frame.targetRect }),
          ...(frame.point === undefined ? {} : { point: frame.point }),
          ...(frame.label === undefined ? {} : { label: frame.label }),
          phase: 'spotlight',
          mode: 'dry_run',
          ripple: frame.ripple,
          ...(frame.annotation === undefined ? {} : { annotation: frame.annotation }),
        })
        if (frame.annotation === undefined) {
          const gazeRect = frame.targetRect ?? (frame.point !== undefined ? buildPointTargetRect(frame.point) : undefined)
          pet.publishCoDrive({
            active: true,
            sessionId: frame.sessionId,
            phase: 'spotlight',
            ...(gazeRect === undefined ? {} : { targetRect: gazeRect }),
            ...(frame.label === undefined ? {} : { label: frame.label }),
          })
        }
        return
      }
      const armed = frame.sessionId.length > 0 && wmInputLease.startLease(frame.sessionId)
      if (!armed) options.onTakeoverChange?.('unavailable')
      else if (frame.takeoverId === undefined || isConfirmedLease(frame.sessionId, frame.takeoverId)) options.onTakeoverChange?.('watching')
      const windowsPointer = process.platform === 'win32' && frame.mode === 'live'
        && frame.sessionId.startsWith('avenlo-skydive-')
      if (windowsPointer && frame.pointerConfirmed && armed && frame.point) {
        spotlight.show({
          confirmedPointerSession: frame.sessionId, point: frame.point,
          phase: 'spotlight', mode: 'live', ripple: frame.ripple,
        })
      } else if (windowsPointer) {
        // The first frame precedes authorization and dispatch. Warm up without indicating a hit.
        spotlight.hide()
        if (armed && (frame.targetRect || frame.point)) spotlight.prepare?.()
      } else if (frame.targetRect !== undefined || frame.point !== undefined) {
        spotlight.show({
          ...(frame.targetRect === undefined ? {} : { rect: frame.targetRect }),
          ...(frame.point === undefined ? {} : { point: frame.point }),
          ...(frame.label === undefined ? {} : { label: frame.label }),
          phase: 'spotlight',
          mode: frame.mode,
          ripple: frame.ripple,
        })
      } else {
        spotlight.hide()
      }
      const gazeRect = frame.targetRect ?? (frame.point !== undefined ? buildPointTargetRect(frame.point) : undefined)
      pet.publishCoDrive({
        active: true,
        sessionId: frame.sessionId,
        phase: 'spotlight',
        ...(gazeRect === undefined ? {} : { targetRect: gazeRect }),
        ...(frame.label === undefined ? {} : { label: frame.label }),
      })
      return
    }

    if (frame.active && frame.phase === 'background') {
      wmInputLease.stopLease()
      clearLease()
      options.onTakeoverChange?.('background')
      spotlight.hide()
      pet.publishCoDrive({
        active: true,
        sessionId: frame.sessionId,
        phase: 'background',
        ...(frame.targetRect === undefined ? {} : { targetRect: frame.targetRect }),
        ...(frame.label === undefined ? {} : { label: frame.label }),
      })
      return
    }

    const terminalPause = frame.sessionId.length === 0
      || frame.reason === 'panic' || frame.reason === 'disabled' || frame.reason === 'turn_end' || frame.reason === 'double_escape' || frame.reason === 'corner_slam'
    if (!terminalPause && wmInputLease.pauseLease !== undefined) wmInputLease.pauseLease()
    else wmInputLease.stopLease()
    if (!latestInterrupt) options.onTakeoverChange?.('idle')
    spotlight.hide()
    if (latestInterrupt) return
    const interruptedByUser = frame.reason === 'wm_input'
      || frame.reason === 'esc'
      || frame.reason === 'human_input'
      || frame.reason === 'escape'
      || frame.reason === 'double_escape'
      || frame.reason === 'corner_slam'
    pet.publishCoDrive({
      active: false,
      sessionId: frame.sessionId,
      phase: 'paused',
      ...(frame.reason === undefined ? {} : { reason: frame.reason }),
      ...(interruptedByUser ? { hudText: toCoDrivePausedHudText(frame.reason) } : {}),
    })
  }

  const yieldPendingR2 = (pending: PendingR2RemoteEvent): void => {
    pendingR2ByEventId.delete(pending.eventId)
    deliveredR2PreviewsByToken.delete(buildR2PreviewCacheKey(pending.agentId, pending.token))
    void sendEventResult(pending.eventId, { kind: 'next' })
  }

  const presentPreviewPayload = (
    preview: Record<string, unknown>,
    pending: PendingR2RemoteEvent,
  ): void => {
    const { token, agentId: sessionId } = pending
    if (pendingR2ByEventId.get(pending.eventId) !== pending) return
    if (preview.token !== token || preview.sessionId !== sessionId) { yieldPendingR2(pending); return }
    const actionSummary = typeof preview.actionSummary === 'string'
      ? preview.actionSummary
      : pending.actionSummary
    const targetLabel = typeof preview.targetLabel === 'string'
      ? preview.targetLabel
      : pending.targetLabel
    const pngBase64 = hasValidR2PreviewImage(preview) && typeof preview.pngBase64 === 'string'
      ? preview.pngBase64
      : undefined
    const bounds = isValidSpotlightRect(preview.bounds) ? preview.bounds : undefined
    const snippet = typeof preview.ocrOrUiaSnippet === 'string' ? preview.ocrOrUiaSnippet : undefined

    pet.publishCoDrive({
      active: true,
      sessionId,
      phase: 'escalate_prompt',
      ...(bounds === undefined ? {} : { targetRect: bounds }),
      label: actionSummary,
    })
    if (!pet.isVisible()) { yieldPendingR2(pending); return }
    const onceOpt = pending.options.find(opt => /一次|\bonce\b/iu.test(opt.label))?.label
    const sessionOpt = pending.options.find(opt => /会话|\bsession\b/iu.test(opt.label))?.label
    const denyOpt = pending.options.find(opt => /拒绝|\b(?:deny|reject|cancel|decline)\b|don['’]t\s+allow/iu.test(opt.label))?.label
    const presented = pet.presentR2Confirm({
      token,
      eventId: pending.eventId,
      sessionId,
      actionSummary,
      targetLabel,
      detail: snippet ?? pending.detail,
      ...(pngBase64 === undefined ? {} : { previewDataUrl: `data:image/png;base64,${pngBase64}` }),
      ...(onceOpt === undefined ? {} : { approveOnceLabel: onceOpt }),
      ...(sessionOpt === undefined ? {} : { approveSessionLabel: sessionOpt }),
      ...(denyOpt === undefined ? {} : { denyLabel: denyOpt }),
    })
    if (!presented) yieldPendingR2(pending)
  }

  const handleR2StreamFrame = (sessionId: string, raw: unknown): void => {
    if (sessionId.trim().startsWith('avenlo-skydive-')) return
    if (raw === null) {
      if (pendingR2ByEventId.size === 0) {
        deliveredR2PreviewsByToken.clear()
        pet.presentR2Confirm(null)
      }
      return
    }
    if (!isPlainRecord(raw) || raw.sessionId !== sessionId) return
    const token = typeof raw.token === 'string' ? raw.token : ''
    rememberStreamR2Preview(sessionId, token, raw)
    const matchingPending = [...pendingR2ByEventId.values()].find(item => item.token === token && item.agentId === sessionId)
    if (matchingPending) presentPreviewPayload(raw, matchingPending)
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
        const key = buildR2PreviewCacheKey(removed.agentId, removed.token)
        deliveredR2PreviewsByToken.delete(key)
        const waiters = r2StreamWaiters.get(key)
        if (waiters !== undefined) {
          for (const wake of [...waiters]) wake()
        }
        pet.presentR2Confirm(null)
      }
      return
    }
    if (raw.type !== 'waterfall' || raw.event !== 'user-questions/request') return
    if (typeof raw.agentId === 'string' && raw.agentId.trim().startsWith('avenlo-skydive-')) {
      await sendEventResult(raw.eventId, { kind: 'next' })
      return
    }
    const pending = extractPendingR2Question(raw)
    if (pending === null || !pet.isVisible() || pendingR2ByEventId.size > 0) {
      await sendEventResult(raw.eventId, { kind: 'next' })
      return
    }
    pendingR2ByEventId.set(raw.eventId, pending)
    ensureWatchingR2Session(raw.agentId)
    pet.publishCoDrive({
      active: true,
      sessionId: raw.agentId,
      phase: 'escalate_prompt',
      label: pending.actionSummary,
    })

    const cacheKey = buildR2PreviewCacheKey(raw.agentId, pending.token)
    let streamPreview = deliveredR2PreviewsByToken.get(cacheKey)
    if (streamPreview === undefined && isMuxSocketOpen() && watchedR2Sessions.has(raw.agentId)) {
      await waitForR2StreamPreview(raw.agentId, pending.token, r2StreamDedupWaitMs)
      streamPreview = deliveredR2PreviewsByToken.get(cacheKey)
    }

    if (!pendingR2ByEventId.has(raw.eventId)) return
    if (streamPreview !== undefined) {
      presentPreviewPayload(streamPreview, pending)
      return
    }

    const preview = await invokeHostRpc('avenloObservation/getR2Preview', {
      sessionId: raw.agentId,
      token: pending.token,
    }).catch(() => undefined)

    if (!pendingR2ByEventId.has(raw.eventId)) return
    const lateStreamPreview = deliveredR2PreviewsByToken.get(cacheKey)
    if (lateStreamPreview !== undefined) {
      presentPreviewPayload(lateStreamPreview, pending)
    } else if (isPlainRecord(preview)) {
      presentPreviewPayload(preview, pending)
    } else {
      presentPreviewPayload({
        token: pending.token,
        sessionId: raw.agentId,
        actionSummary: pending.actionSummary,
        targetLabel: pending.targetLabel,
      }, pending)
    }
  }

  const teardownSocket = (): void => {
    if (spotlight.isVisible()) spotlight.hide()
    clearReconnectTimer()
    socketOpen = false
    eventClientId = undefined
    watchedR2Sessions.clear()
    pendingR2ByEventId.clear()
    deliveredR2PreviewsByToken.clear()
    for (const streamId of [...pendingWsInterrupts.keys()]) finishInterrupt(streamId)
    latestInterrupt = undefined
    wmInputLease.stopLease()
    clearLease()
    clearR2StreamWaiters()
    const current = socket
    socket = undefined
    if (current !== undefined) {
      runDesktopTeardown('spotlight-ws-close', () => {
        current.close()
      })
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
      reconnectAttempts = 0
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
      ws.send(JSON.stringify({
        type: 'open',
        streamId: 'settings',
        endpoint: 'avenloObservation/watchSettings',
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
      if (frame.streamId.startsWith('interrupt:')) {
        if (frame.type === 'item') finishInterrupt(frame.streamId, frame.value)
        else fallbackInterrupt(frame.streamId)
        return
      }
      if (frame.type === 'error' || frame.type === 'end') {
        if (frame.streamId.startsWith('r2:')) watchedR2Sessions.delete(frame.streamId.slice(3))
        if (frame.streamId === 'codrive') {
          // An ended cursor stream cannot keep a visible marker or an input lease alive.
          scheduleReconnect()
          runDesktopTeardown('spotlight-stream-close', () => { ws.close() })
        }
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
      if (frame.streamId === 'settings') {
        const cornerFailSafe = parseSettingsCornerFailSafe(frame.value)
        if (cornerFailSafe !== undefined) wmInputLease.configureFailSafe?.({ cornerFailSafe })
        return
      }
      if (frame.streamId.startsWith('r2:')) {
        handleR2StreamFrame(frame.streamId.slice(3), frame.value)
      }
    })

    const scheduleReconnect = (): void => {
      if (socket !== ws || disposed || connectedHostUrl === undefined || reconnectTimer !== undefined) return
      spotlight.hide()
      socket = undefined
      socketOpen = false
      eventClientId = undefined
      watchedR2Sessions.clear()
      const takeoverSessionId = activeLease?.sessionId ?? lastCoDriveSessionId
      const hasTakeover = activeLease !== undefined && !latestInterrupt
      const releasedModifiers = hasTakeover ? wmInputLease.releaseModifiers() : false
      wmInputLease.stopLease()
      if (hasTakeover) {
        requestInterrupt({ sessionId: takeoverSessionId, reason: 'esc', elapsedMs: 0, releasedModifiers })
      }
      clearLease()
      for (const streamId of pendingWsInterrupts.keys()) fallbackInterrupt(streamId)
      clearR2StreamWaiters()
      const maxDelay = Math.max(reconnectDelayMs, 30_000)
      const baseDelay = Math.min(maxDelay, reconnectDelayMs * 2 ** reconnectAttempts)
      reconnectAttempts = Math.min(reconnectAttempts + 1, 10)
      const delayMs = Math.round(baseDelay * (0.8 + Math.random() * 0.4))
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined
        openMuxSocket()
      }, delayMs)
      reconnectTimer.unref()
    }

    ws.on('error', scheduleReconnect)
    ws.on('close', scheduleReconnect)
  }

  return {
    connect(hostUrl: string, hostCookie: string): void {
      if (disposed) return
      const hadLease = activeLease !== undefined
      teardownSocket()
      if (hadLease) options.onTakeoverChange?.('idle')
      reconnectAttempts = 0
      connectedHostUrl = hostUrl
      connectedCookie = hostCookie
      openMuxSocket()
    },

    disconnect(): void {
      reconnectAttempts = 0
      connectedHostUrl = undefined
      connectedCookie = undefined
      teardownSocket()
      options.onTakeoverChange?.('idle')
      spotlight.hide()
      pet.presentR2Confirm(null)
    },

    handleWmInputInterrupt: requestInterrupt,

    async handleR2Decision(decision: PetR2DecisionEvent): Promise<void> {
      const targetPending = decision.eventId !== undefined ? pendingR2ByEventId.get(decision.eventId)
        : [...pendingR2ByEventId.values()].find(item => item.token === decision.token && item.agentId === decision.sessionId)
      if (!targetPending || targetPending.agentId !== decision.sessionId || targetPending.token !== decision.token) {
        if (pendingR2ByEventId.size === 0) pet.presentR2Confirm(null)
        return
      }
      pet.presentR2Confirm(null)
      pendingR2ByEventId.delete(targetPending.eventId)
      deliveredR2PreviewsByToken.delete(buildR2PreviewCacheKey(targetPending.agentId, targetPending.token))

      const selectedLabel = resolveR2DecisionAnswerLabel(targetPending.options, decision.decision)

      await sendEventResult(targetPending.eventId, {
        kind: 'result',
        value: {
          answers: [{ id: targetPending.questionId, selected: [selectedLabel] }],
        },
      })
    },

    async yieldPendingR2ToWeb(): Promise<void> {
      if (pendingR2ByEventId.size === 0) return
      const pendingList = [...pendingR2ByEventId.values()]
      pendingR2ByEventId.clear()
      deliveredR2PreviewsByToken.clear()
      clearR2StreamWaiters()
      pet.presentR2Confirm(null)
      await Promise.all(pendingList.map(item => sendEventResult(item.eventId, { kind: 'next' })))
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      detachDisplayListeners?.()
      detachDisplayListeners = undefined
      cachedDisplayBounds = undefined
      connectedHostUrl = undefined
      connectedCookie = undefined
      teardownSocket()
      wmInputLease.dispose()
      spotlight.dispose()
    },
  }
}
