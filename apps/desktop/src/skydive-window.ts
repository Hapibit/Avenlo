/** One isolated, always-on-top controller per primary application document. */
import { BrowserWindow, globalShortcut, ipcMain, nativeTheme, screen, type IpcMainInvokeEvent, type Rectangle } from 'electron'
import { excludeWindowFromCapture } from './capture-exclusion.ts'
import type { CoDriveControlState } from './ghost-spotlight-protocol.ts'
import { applyNonActivatingWin32OverlayStyles } from './ghost-spotlight-win32.ts'
import { SKYDIVE_IPC, SKYDIVE_URL, skydiveAction, skydiveState, type SkydiveAction, type SkydiveState, type SkydiveViewState, type Takeover } from './skydive-protocol.ts'

const SHORTCUT = 'CommandOrControl+Shift+Space'
const READY_TIMEOUT = 10_000
const CLOSE_FALLBACK_HIDE_MS = 2_500
const VOICE_LEVEL_COALESCE_MS = 16
const SKYDIVE_HOVER_IPC = 'dsh:skydive:hover'

function isSameSkydiveViewExceptVoiceLevel(a: SkydiveViewState, b: SkydiveViewState): boolean {
  return a.enabled === b.enabled
    && a.sessionId === b.sessionId
    && a.caption === b.caption
    && a.questionPending === b.questionPending
    && a.running === b.running
    && a.voicePhase === b.voicePhase
    && a.feedback === b.feedback
    && a.feedbackKind === b.feedbackKind
    && a.busy === b.busy
    && a.controlling === b.controlling
    && a.liveVision === b.liveVision
    && a.mediaState === b.mediaState
    && a.locale === b.locale
    && a.dark === b.dark
    && a.pointerAway === b.pointerAway
    && a.takeover === b.takeover
    && a.shortcut === b.shortcut
}

function isSameSkydiveViewState(a: SkydiveViewState | undefined, b: SkydiveViewState): boolean {
  return a !== undefined
    && a.voiceLevel === b.voiceLevel
    && isSameSkydiveViewExceptVoiceLevel(a, b)
}

/** Keep the draggable voice pill and its wider live captions within the work area. */
export function skydiveBounds(work: Rectangle, previous?: Rectangle): Rectangle {
  const width = Math.min(work.width, 420)
  const height = Math.min(work.height, 116)
  const x = previous?.x ?? Math.round(work.x + (work.width - width) / 2)
  const y = previous?.y ?? (work.y + work.height - height - 12)
  return {
    x: Math.min(Math.max(work.x, x), work.x + work.width - width),
    y: Math.min(Math.max(work.y, y), work.y + work.height - height),
    width, height,
  }
}

interface Options {
  readonly preload: string
  readonly primary: () => BrowserWindow | undefined
  readonly assertProductSender: (event: IpcMainInvokeEvent) => void
  readonly blocked: () => boolean
  readonly locale: () => 'zh' | 'en'
  readonly onActiveChange?: (active: boolean) => void
}

export interface SkydiveDesktop {
  isActive(): boolean
  pointer(sessionId: string | undefined): void
  takeover(status: Takeover): void
  setControlState(state: CoDriveControlState): void
  suspend(): void
  dispose(): void
}

export function installSkydiveWindow(options: Options): SkydiveDesktop {
  let disposed = false
  let shortcut = false
  let owner: BrowserWindow | undefined
  let bar: BrowserWindow | undefined
  let state: SkydiveState | undefined
  let takeover: Takeover = 'idle'
  let controlState: CoDriveControlState | undefined
  let pointerSession: string | undefined
  let ready = false
  let pendingDelivered = false
  let readyDelivered = false
  let unavailable = false
  let suspended = false
  let captureExcluded = false
  let clickThrough = false
  let hoveringControls = false
  let lastReportedActive = false
  let timeout: ReturnType<typeof setTimeout> | undefined
  let closeFallbackTimer: ReturnType<typeof setTimeout> | undefined
  let voiceLevelTimer: ReturnType<typeof setTimeout> | undefined

  const clearCloseFallbackTimer = (): void => {
    if (closeFallbackTimer !== undefined) {
      clearTimeout(closeFallbackTimer)
      closeFallbackTimer = undefined
    }
  }
  let pendingVoiceLevelView: SkydiveViewState | undefined
  let lastSentView: SkydiveViewState | undefined
  let unregisterOwner: (() => void) | undefined
  let lastHotkeyAt = -Infinity

  const clearVoiceLevelTimer = (): void => {
    if (voiceLevelTimer !== undefined) {
      clearTimeout(voiceLevelTimer)
      voiceLevelTimer = undefined
    }
    pendingVoiceLevelView = undefined
  }

  const isActive = (): boolean => !disposed && !suspended && !unavailable && state?.enabled === true
  const syncActiveState = (): void => {
    const active = isActive()
    if (active === lastReportedActive) return
    lastReportedActive = active
    options.onActiveChange?.(active)
  }

  const deliver = (action: SkydiveAction): boolean => {
    if (disposed || !owner || owner !== options.primary() || owner.isDestroyed()) return false
    const contents = owner.webContents
    if (contents.isDestroyed() || !contents.mainFrame.url.startsWith('dsh-app://app/')) return false
    contents.send(SKYDIVE_IPC.action, action)
    return true
  }

  const unregister = (): void => {
    if (!shortcut) return
    shortcut = false
    try { globalShortcut.unregister(SHORTCUT) } catch (error) {
      console.warn('Desktop control shortcut cleanup failed', error instanceof Error ? error.name : typeof error)
    }
  }
  const suspendNow = (): void => {
    if (disposed || !state?.enabled) return
    suspended = true
    clearCloseFallbackTimer()
    clearVoiceLevelTimer()
    lastSentView = undefined
    pointerSession = undefined
    controlState = undefined
    hoveringControls = false
    syncCaptureExclusion(false)
    if (bar && !bar.isDestroyed()) bar.hide()
    syncActiveState()
    deliver({ type: 'emergency' })
  }

  const resetWindow = (): void => {
    clearTimeout(timeout)
    timeout = undefined
    clearCloseFallbackTimer()
    clearVoiceLevelTimer()
    lastSentView = undefined
    const current = bar
    bar = undefined
    ready = false
    pendingDelivered = false
    readyDelivered = false
    captureExcluded = false
    clickThrough = false
    hoveringControls = false
    if (current && !current.isDestroyed()) current.destroy()
  }
  const resetOwner = (): void => {
    unregisterOwner?.()
    unregisterOwner = undefined
    owner = undefined
    state = undefined
    pointerSession = undefined
    takeover = 'idle'
    controlState = undefined
    hoveringControls = false
    unavailable = false
    suspended = false
    unregister()
    resetWindow()
    syncActiveState()
  }
  const ensureShortcut = (): void => {
    if (shortcut || disposed) return
    try {
      shortcut = globalShortcut.register(SHORTCUT, () => {
        const now = performance.now()
        const repeat = now - lastHotkeyAt < 500
        lastHotkeyAt = now
        if (!repeat && shortcut && !options.blocked()) deliver({ type: 'toggle' })
      })
    } catch (error) {
      console.warn('Desktop control shortcut unavailable', error instanceof Error ? error.name : typeof error)
    }
  }
  const fail = (window: BrowserWindow | undefined): void => {
    if (bar !== window) return
    unavailable = true
    resetWindow()
    unregister()
    syncActiveState()
    deliver({ type: 'unavailable' })
  }
  const ensureOwner = (primary: BrowserWindow): void => {
    if (owner === primary) return
    if (owner !== undefined) resetOwner()
    owner = primary
    const contents = primary.webContents
    const navigation = (
      e: Electron.Event<Partial<Electron.WebContentsDidStartNavigationEventParams>>, _url?: string, same?: boolean, main?: boolean,
    ): void => {
      if ((e.isMainFrame ?? main) && !(e.isSameDocument ?? same)) resetOwner()
    }
    contents.on('did-start-navigation', navigation)
    contents.on('render-process-gone', resetOwner)
    primary.on('closed', resetOwner)
    unregisterOwner = () => {
      primary.removeListener('closed', resetOwner)
      contents.removeListener('did-start-navigation', navigation)
      contents.removeListener('render-process-gone', resetOwner)
    }
    ensureShortcut()
  }

  const reposition = (): void => {
    if (!bar || bar.isDestroyed()) return
    const current = bar.getBounds()
    bar.setBounds(skydiveBounds(screen.getDisplayMatching(current).workArea, current))
    applyNonActivatingWin32OverlayStyles(bar, { clickThrough })
  }
  const syncCaptureExclusion = (shouldExclude: boolean): void => {
    if (!bar || bar.isDestroyed() || captureExcluded === shouldExclude) return
    if (excludeWindowFromCapture(bar, { enabled: shouldExclude })) captureExcluded = shouldExclude
  }
  const syncClickThrough = (): void => {
    if (!bar || bar.isDestroyed() || typeof bar.setIgnoreMouseEvents !== 'function') return
    const shouldIgnore = pointerSession !== undefined
      || (!hoveringControls && (
        controlState === 'executing'
        || takeover === 'watching'
        || state?.controlling === true
      ))
    if (clickThrough === shouldIgnore) return
    clickThrough = shouldIgnore
    if (shouldIgnore) bar.setIgnoreMouseEvents(true, { forward: true })
    else bar.setIgnoreMouseEvents(false)
    applyNonActivatingWin32OverlayStyles(bar, { clickThrough: shouldIgnore })
  }
  const publish = (): void => {
    if (!bar || bar.isDestroyed() || !ready || !state) return
    if (!state.enabled || suspended || options.blocked()) {
      clearCloseFallbackTimer()
      clearVoiceLevelTimer()
      if (pendingDelivered && !readyDelivered) {
        pendingDelivered = false
        readyDelivered = true
        deliver({ type: 'ready' })
      }
      syncCaptureExclusion(false)
      if (bar.isVisible()) {
        lastSentView = undefined
        bar.hide()
      }
      return
    }
    if (bar.webContents.mainFrame.url !== SKYDIVE_URL) { fail(bar); return }
    syncCaptureExclusion(true)
    syncClickThrough()
    const justShown = !bar.isVisible()
    if (justShown) {
      reposition()
      bar.showInactive()
      applyNonActivatingWin32OverlayStyles(bar, { clickThrough })
    }
    if (!readyDelivered) {
      readyDelivered = true
      pendingDelivered = false
      deliver({ type: 'ready' })
    }
    const nextView: SkydiveViewState = {
      ...state,
      dark: state.dark ?? nativeTheme.shouldUseDarkColors,
      locale: state.locale ?? options.locale(),
      pointerAway: state.sessionId === pointerSession,
      shortcut,
      takeover,
    }
    if (!justShown && isSameSkydiveViewState(lastSentView, nextView)) {
      clearVoiceLevelTimer()
      return
    }
    if (!justShown && lastSentView !== undefined && isSameSkydiveViewExceptVoiceLevel(lastSentView, nextView)) {
      pendingVoiceLevelView = nextView
      if (voiceLevelTimer === undefined) {
        voiceLevelTimer = setTimeout(() => {
          voiceLevelTimer = undefined
          const queued = pendingVoiceLevelView
          pendingVoiceLevelView = undefined
          if (!queued || disposed || !bar || bar.isDestroyed() || !ready || !bar.isVisible()) return
          if (isSameSkydiveViewState(lastSentView, queued)) return
          lastSentView = queued
          bar.webContents.send(SKYDIVE_IPC.view, queued)
        }, VOICE_LEVEL_COALESCE_MS)
        if (typeof voiceLevelTimer.unref === 'function') voiceLevelTimer.unref()
      }
      return
    }
    clearVoiceLevelTimer()
    lastSentView = nextView
    bar.webContents.send(SKYDIVE_IPC.view, nextView)
  }
  const createBar = (): void => {
    const monitor = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    const window = new BrowserWindow({
      ...skydiveBounds(monitor.workArea),
      title: 'Avenlo · Skydive',
      show: false, frame: false, transparent: true, type: process.platform === 'darwin' ? 'panel' : 'normal',
      ...(process.platform === 'win32' ? { focusable: false } : {}),
      alwaysOnTop: true, hasShadow: false, resizable: false, maximizable: false,
      fullscreenable: false, minimizable: false, skipTaskbar: true, autoHideMenuBar: true,
      webPreferences: {
        preload: options.preload, sandbox: true, contextIsolation: true, nodeIntegration: false,
        webSecurity: true, webviewTag: false, spellcheck: false,
      },
    })
    bar = window
    window.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'screen-saver')
    applyNonActivatingWin32OverlayStyles(window, { clickThrough: false })
    if (process.platform === 'darwin') window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
    const contents = window.webContents
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-navigate', (event) => { event.preventDefault() })
    contents.on('will-attach-webview', (event) => { event.preventDefault() })
    contents.on('preload-error', () => { fail(window) })
    contents.on('render-process-gone', () => { fail(window) })
    window.on('close', (event) => {
      if (window !== bar || disposed || options.blocked()) {
        clearCloseFallbackTimer()
        clearVoiceLevelTimer()
        return
      }
      event.preventDefault()
      if (!deliver({ type: 'exit' })) {
        fail(window)
        return
      }
      clearCloseFallbackTimer()
      closeFallbackTimer = setTimeout(() => {
        closeFallbackTimer = undefined
        if (disposed || window !== bar || window.isDestroyed()) return
        suspendNow()
      }, CLOSE_FALLBACK_HIDE_MS)
      if (typeof closeFallbackTimer.unref === 'function') closeFallbackTimer.unref()
    })
    window.once('closed', () => { fail(window) })
    timeout = setTimeout(() => { fail(window) }, READY_TIMEOUT)
    timeout.unref()
    void window.loadURL(SKYDIVE_URL).catch(() => { fail(window) })
  }
  function assertSatellite(event: IpcMainInvokeEvent): void {
    if (disposed || !bar || bar.isDestroyed() || event.sender !== bar.webContents || !event.senderFrame
      || event.senderFrame !== bar.webContents.mainFrame || event.senderFrame.url !== SKYDIVE_URL) {
      throw new Error('Rejected desktop control window sender')
    }
  }

  ipcMain.handle(SKYDIVE_IPC.sync, (event, raw: unknown) => {
    options.assertProductSender(event)
    const primary = options.primary()
    const next = skydiveState(raw)
    if (disposed || !primary || primary.isDestroyed()) return { available: false, shortcut: false }
    ensureOwner(primary)
    const showQuestion = next.questionPending && (!state?.questionPending || next.sessionId !== state.sessionId)
    const wasEnabled = state?.enabled === true
    const prevSessionId = state?.sessionId
    state = next
    const sessionSwitchedWhileEnabled = wasEnabled && next.sessionId !== prevSessionId
    if (!next.enabled) {
      unavailable = false
    }
    if (!next.enabled || sessionSwitchedWhileEnabled) {
      takeover = 'idle'
      controlState = undefined
      hoveringControls = false
    }
    if (!next.enabled || !wasEnabled || next.sessionId !== prevSessionId) {
      suspended = false
    }
    syncActiveState()
    if (showQuestion && !next.enabled && !options.blocked()) {
      if (primary.isMinimized()) primary.restore()
      primary.show()
      primary.focus()
    }
    if (unavailable) return { available: false, shortcut: false }
    if (!shortcut) ensureShortcut()
    if (!next.enabled || next.sessionId !== pointerSession) pointerSession = undefined
    try {
      if (next.enabled && !suspended && !options.blocked() && !bar) createBar()
      if (next.enabled && !suspended && !options.blocked() && bar && !ready && !pendingDelivered) {
        pendingDelivered = true
        deliver({ type: 'pending' })
      }
      publish()
    } catch (error) {
      console.warn('Desktop control window unavailable', error instanceof Error ? error.name : typeof error)
      fail(bar)
    }
    return { available: !unavailable, shortcut }
  })
  ipcMain.handle(SKYDIVE_IPC.ready, (event) => {
    assertSatellite(event)
    clearTimeout(timeout)
    timeout = undefined
    ready = true
    publish()
  })
  ipcMain.handle(SKYDIVE_IPC.input, (event, raw: unknown) => {
    assertSatellite(event)
    if (!state || !ready || !bar?.isVisible()) return false
    const action = skydiveAction(raw, state)
    if (!action || options.blocked()) return false
    return deliver(action)
  })
  ipcMain.handle(SKYDIVE_HOVER_IPC, (event, hovering: unknown) => {
    assertSatellite(event)
    if (typeof hovering !== 'boolean' || disposed || !bar || !ready || !bar.isVisible()) return false
    if (hoveringControls === hovering) return true
    hoveringControls = hovering
    syncClickThrough()
    return true
  })
  screen.on('display-removed', reposition)
  screen.on('display-metrics-changed', reposition)
  return {
    isActive,
    pointer(sessionId) {
      if (disposed || !state?.enabled || (sessionId && sessionId !== state.sessionId) || pointerSession === sessionId) return
      pointerSession = sessionId
      syncClickThrough()
      if (bar?.isVisible()) publish()
    },
    takeover(next) {
      if (takeover === next || disposed) return
      takeover = next
      syncClickThrough()
      if (bar?.isVisible()) publish()
    },
    setControlState(next) {
      if (controlState === next || disposed) return
      controlState = next
      syncClickThrough()
    },
    suspend() {
      suspendNow()
    },
    dispose() {
      if (disposed) return
      disposed = true
      resetOwner()
      screen.removeListener('display-removed', reposition)
      screen.removeListener('display-metrics-changed', reposition)
      ipcMain.removeHandler(SKYDIVE_IPC.sync)
      ipcMain.removeHandler(SKYDIVE_IPC.ready)
      ipcMain.removeHandler(SKYDIVE_IPC.input)
      ipcMain.removeHandler(SKYDIVE_HOVER_IPC)
    },
  }
}
