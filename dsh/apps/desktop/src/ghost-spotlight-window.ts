/**
 * Click-through Ghost Spotlight overlay window controller (`dsh-app://pet/spotlight.html`) with
 * Win32 `WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE` enforcement, mixed-DPI
 * bounding-box placement, and monotonic-clock 2,500 ms `dry_run` preview TTL auto-hide.
 */
import { fileURLToPath } from 'node:url'
import { BrowserWindow, screen, type Rectangle } from 'electron'
import { excludeWindowFromCapture } from './capture-exclusion.ts'
import {
  convertPhysicalRectToDip,
  loadWin32Koffi,
  type PhysicalToDipScreenApi,
} from './pet-window.ts'
import { reportDesktopMainFallback, runDesktopTeardown } from './pet-ipc.ts'
import {
  SPOTLIGHT_DOCUMENT_URL,
  SPOTLIGHT_DRY_RUN_PREVIEW_TTL_MS,
  SPOTLIGHT_IDLE_DISPOSE_DELAY_MS,
  SPOTLIGHT_UPDATE_CHANNEL,
  isSameSpotlightViewState,
  normalizeGhostSpotlightTarget,
  resolveOverlayWindowLayout,
  type GhostSpotlightPhase,
  type GhostSpotlightTarget,
  type GhostSpotlightViewState,
} from './ghost-spotlight-protocol.ts'
import {
  applySpotlightWin32Styles,
  computeSpotlightPhysicalBounds,
  positionSpotlightWin32,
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
  readonly monotonicNow?: () => number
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

const isSameRectangle = (a: Rectangle | null, b: Rectangle): boolean =>
  a !== null && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height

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
  const monoNow = options.monotonicNow ?? (() => performance.now())
  const createWin: (options: Electron.BrowserWindowConstructorOptions) => SpotlightWindowLike =
    options.createWindow ?? (ctorOpts => new BrowserWindow(ctorOpts))

  let win: SpotlightWindowLike | undefined
  let disposed = false
  let visible = false
  let loaded = false
  let shownForCurrentLoad = false
  let win32StylesApplied = false
  let rippleSeq = 0
  let lastBounds: Rectangle | null = null
  let lastAppliedPhysicalBounds: Rectangle | null = null
  let lastAppliedDipBounds: Rectangle | null = null
  let lastPushedViewState: GhostSpotlightViewState | undefined
  let idleDisposeTimer: ReturnType<typeof setTimeout> | undefined
  let annotationTimer: ReturnType<typeof setTimeout> | undefined
  let dryRunTimer: ReturnType<typeof setTimeout> | undefined
  let dryRunDeadlineMono: number | undefined
  let pointerSession: string | undefined
  let pointerTimer: ReturnType<typeof setTimeout> | undefined
  const clearAnnotationTimer = (): void => {
    if (annotationTimer !== undefined) { clearTimeout(annotationTimer); annotationTimer = undefined }
  }
  const clearDryRunTimer = (): void => {
    if (dryRunTimer !== undefined) { clearTimeout(dryRunTimer); dryRunTimer = undefined }
    dryRunDeadlineMono = undefined
  }
  const armDryRunTtlTimer = (): void => {
    clearDryRunTimer()
    const deadline = monoNow() + SPOTLIGHT_DRY_RUN_PREVIEW_TTL_MS
    dryRunDeadlineMono = deadline
    const tick = (): void => {
      dryRunTimer = undefined
      if (disposed || !visible || dryRunDeadlineMono !== deadline) return
      const remaining = deadline - monoNow()
      if (remaining > 5) {
        dryRunTimer = setTimeout(tick, Math.ceil(remaining))
        dryRunTimer.unref()
        return
      }
      hideInternal('paused')
    }
    dryRunTimer = setTimeout(tick, SPOTLIGHT_DRY_RUN_PREVIEW_TTL_MS)
    dryRunTimer.unref()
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
    win32StylesApplied = false
    lastAppliedPhysicalBounds = null
    lastAppliedDipBounds = null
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
    const contents = win.webContents
    if (typeof contents.isDestroyed === 'function' && contents.isDestroyed()) return
    if (isSameSpotlightViewState(lastPushedViewState, pendingViewState)) return
    lastPushedViewState = pendingViewState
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
    lastAppliedPhysicalBounds = null
    lastAppliedDipBounds = null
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
    win32StylesApplied = applySpotlightWin32Styles(created, loadKoffiFn, platform, arch, hasExplicitLoader)
    if (!win32StylesApplied && platform === 'win32' && (hasExplicitLoader || process.env.VITEST === undefined)) {
      reportDesktopMainFallback('spotlight-win32-exstyle-unapplied', new Error('Win32 overlay extended styles not applied'), true)
    }
    excludeWindowFromCapture(created, { platform, arch, ...(hasExplicitLoader ? { loadKoffi: loadKoffiFn } : {}) })

    const preventNavigation = (event: { preventDefault(): void }): void => {
      event.preventDefault()
    }
    const resetWindowState = (targetWin: SpotlightWindowLike): void => {
      if (win !== targetWin) return
      clearPointer(); clearAnnotationTimer(); clearDryRunTimer(); clearIdleDisposeTimer()
      win = undefined
      loaded = false
      shownForCurrentLoad = false
      win32StylesApplied = false
      lastAppliedPhysicalBounds = null
      lastAppliedDipBounds = null
      lastPushedViewState = undefined
      visible = false
    }
    const teardownFailedWindow = (): void => {
      resetWindowState(created)
      if (!created.isDestroyed()) {
        runDesktopTeardown('spotlight-failed-destroy', () => {
          created.destroy()
        })
      }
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
    contents.on('render-process-gone', teardownFailedWindow)
    contents.on('preload-error', teardownFailedWindow)

    created.once('closed', () => { resetWindowState(created) })

    win = created
    void created.loadURL(documentUrl).then(markLoaded).catch((error: unknown) => {
      console.warn('[ghost-spotlight] failed to load spotlight URL:', error instanceof Error ? error.message : String(error))
      teardownFailedWindow()
    })
    return created
  }

  const hideInternal = (phase: GhostSpotlightPhase, label?: string): boolean => {
    clearPointer()
    clearAnnotationTimer()
    clearDryRunTimer()
    visible = false
    shownForCurrentLoad = false
    lastAppliedPhysicalBounds = null
    lastAppliedDipBounds = null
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
      const boundsUnchanged = visible
        && (platform !== 'win32' || win32StylesApplied)
        && (platform === 'win32'
          ? isSameRectangle(lastAppliedPhysicalBounds, physicalBounds)
          : isSameRectangle(lastAppliedDipBounds, layout.dipBounds))
      if (!boundsUnchanged) {
        const positionedViaWin32 = platform === 'win32'
          && positionSpotlightWin32(windowRef, physicalBounds, loadKoffiFn, platform, arch, hasExplicitLoader)
        let usedFallbackPlacement = false
        if (!positionedViaWin32 && typeof windowRef.setBounds === 'function') {
          windowRef.setBounds(layout.dipBounds)
          usedFallbackPlacement = true
        }
        if (!positionedViaWin32 && typeof windowRef.setAlwaysOnTop === 'function') {
          windowRef.setAlwaysOnTop(true, platform === 'darwin' ? 'floating' : 'screen-saver')
          usedFallbackPlacement = true
        }
        if (platform === 'win32' && (usedFallbackPlacement || !win32StylesApplied)) {
          win32StylesApplied = applySpotlightWin32Styles(windowRef, loadKoffiFn, platform, arch, hasExplicitLoader)
        }
        if (positionedViaWin32) {
          lastAppliedPhysicalBounds = physicalBounds
          lastAppliedDipBounds = layout.dipBounds
        } else if (usedFallbackPlacement) {
          lastAppliedPhysicalBounds = null
          lastAppliedDipBounds = layout.dipBounds
        } else {
          lastAppliedPhysicalBounds = null
          lastAppliedDipBounds = null
        }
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
      clearDryRunTimer()
      if (localAnnotation !== undefined && !confirmedSession) {
        annotationTimer = setTimeout(() => { hideInternal('paused') }, localAnnotation.durationMs ?? 5_500)
        annotationTimer.unref()
      } else if (normalized.mode === 'dry_run' && !confirmedSession) {
        armDryRunTtlTimer()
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
      clearDryRunTimer()
      clearPointer()
      visible = false
      shownForCurrentLoad = false
      clearIdleDisposeTimer()
      const active = win
      win = undefined
      loaded = false
      lastAppliedPhysicalBounds = null
      lastAppliedDipBounds = null
      lastPushedViewState = undefined
      if (active !== undefined && !active.isDestroyed()) {
        runDesktopTeardown('spotlight-dispose-destroy', () => {
          active.destroy()
        })
      }
    },
  }
}
