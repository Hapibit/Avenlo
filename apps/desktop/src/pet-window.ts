/**
 * Avenlo 桌宠的独立 Electron 窗口。
 * 选择性改编 PC2005-cloud/dsh-pet 的 runtime/electron-helper/main/windows.js
 * （Copyright (c) 2026 PC2005-cloud，MIT；原许可保留于 dsh-plugins/dsh-pet/dsh-pet/LICENSE）。
 * 不加载 helper 入口，不改变应用的 GPU、DPI、身份或退出策略。
 */
import { isAbsolute } from 'node:path'
import { BrowserWindow, screen, type Rectangle } from 'electron'
import type { PetDesktopDisplay, PetDesktopHome, PetDesktopLayout, PetDesktopMessage, PetRendererInputState } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { excludeWindowFromCapture } from './capture-exclusion.ts'
import { applyWin32ToolWindowStyle } from './ghost-spotlight-win32.ts'
import { PET_IPC, reportDesktopMainFallback, runDesktopTeardown } from './pet-ipc.ts'
import {
  convertPhysicalRectToDip, createExternalDragButtonProbe, createSystemWin32ForegroundProbe,
  doesForegroundWindowOverlap, readNativeWindowHandle, type ForegroundWindowInfo,
} from './pet-window-win32.ts'
import { loadWin32Koffi } from './win32-koffi.ts'
import {
  assertIntBounds, BODY_HIT_INSETS, bodyVerticalInset, clampBoundsToArea, clampBoundsToWorkAreaUnion,
  collectActiveWorkAreas, computeCursorGaze, computeEffectiveBounds, computeViewportForBounds,
  constrainPetBounds, evaluateViewportKeep, rectContainsPoint, rectsEqualArea, resolveTargetWorkArea,
  VIEWPORT_DPI_TOLERANCE,
} from './client/pet-motion/work-area.ts'

export {
  convertPhysicalRectToDip, createWin32ForegroundProbe, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
  type ForegroundWindowInfo, type PhysicalToDipScreenApi, type Win32ForegroundApi,
} from './pet-window-win32.ts'
export { loadWin32Koffi } from './win32-koffi.ts'

/** 仅由桌面装配根传入的本地入口及 DIP 几何。 */
export interface PetWindowOptions {
  documentUrl: string
  preloadPath: string
  bounds: Rectangle
  sizePercent?: number
  home?: PetDesktopHome
  /** 已保存的实际盒仅用于首开选屏，尺寸仍由bounds及sizePercent决定。 */
  displayHint?: Rectangle
  /** 可选 Win32 前景窗口守护开关；启用后当活动前景窗口与桌宠重叠时柔和让出置顶。 */
  windowSupervisor?: boolean
  /** 从前景守护重叠判定中排除的 Win32 HWND（如 Avenlo 自身主窗口）。 */
  isExcludedForegroundHandle?: (hwnd: bigint) => boolean
  /** 跨屏指针视线遥测回调；仅由装配桥在可见且非拖拽/非最小化时转发给渲染端。 */
  onCursorGaze?: (gaze: { nx: number; ny: number }) => void
  /** 原生窗口被系统异步移动或缩放时回调最新的内容视口矩形。 */
  onViewportChange?: (viewport: Rectangle) => void
  /** 主进程看门狗或输入抑制强制解除拖拽时回调，通知渲染端同步清理拖拽态。 */
  onDragCancel?: () => void
}

/** 渲染器当前命中与输入占用状态；字段由所属窗口桥校验。 */
export type PetWindowInputState = PetRendererInputState

/** 每个句柄只拥有自己创建的窗口，关闭后不可操作后继窗口。 */
export interface PetWindowHandle {
  readonly window: BrowserWindow
  /** 本地文档加载结果；失败时销毁窗口并保留原错误，调用方须处理拒绝。 */
  readonly ready: Promise<void>
  /** 请求显示；就绪后使用 showInactive，不抢当前应用焦点。 */
  show(): boolean
  /** 隐藏但保留文档；阻止迟到的加载事件重新显示。 */
  hide(): boolean
  /** 正常关闭，可被 Electron close 监听器取消。 */
  close(): boolean
  /** 强制销毁，忽略 close 取消。 */
  destroy(): boolean
  /** 幂等释放本工厂的监听并销毁其窗口；不移除调用方的监听。 */
  dispose(): void
  /** 修改逻辑宠物锚点，扩展后的原生窗口不改变锚点位置；无效矩形抛错。 */
  setBounds(bounds: Rectangle): boolean
  /** 应用用户配置的锚点，尺寸限制在所在显示器工作区内。 */
  configureBounds(bounds: Rectangle, sizePercent?: number, home?: PetDesktopHome): boolean
  /** 返回逻辑宠物锚点和当前原生内容区，均为屏幕 DIP。 */
  getLayout(): PetDesktopLayout
  /** 读取主进程当前 DIP 光标屏幕坐标，供跨异 DPI 屏拖拽使用。 */
  getCursorScreenPoint?(): { x: number; y: number }
  /** 透明区穿透；拖拽期间保留全窗输入。 */
  setInputState(state: PetWindowInputState): boolean
  /** 锁定到当前显示器工作区；关闭后允许跨屏包络。 */
  setLockScreen(locked: boolean): boolean
  /** 全屏抑制时暂时让出置顶层级并暂停 60ms 光标轮询。 */
  setFullscreenSuppressed(suppressed: boolean): boolean
  /** 启用或关闭前景窗口守护；启用时若前景应用遮挡/重叠则暂停周期性置顶重申并柔和让出。 */
  setWindowSupervisor?(enabled: boolean): boolean
  /** Skydive 活跃期进入被动穿透模式：锁定穿透、暂停置顶重申与前景守护，并禁止抢占焦点。 */
  setSkydivePassive(passive: boolean): boolean
  /** 紧急隐藏（panic-hide）期间释放穿透与焦点热区并暂停命中轮询，解除后恢复。 */
  setPanicHidden?(hidden: boolean): boolean
  /** 睡眠或静默态下抑制跨屏光标视线 IPC 转发。 */
  setGazeSuppressed?(suppressed: boolean): boolean
  /** 按需开启或关闭系统截屏与录屏排除；仅在 Skydive 活跃或被动穿透期间启用。 */
  setCaptureExcluded?(excluded: boolean): boolean
  /** 系统锁屏/休眠/RDP 解锁或 GPU 进程重建后恢复视口缓存、光标轮询、命中检测与置顶层级。 */
  reconcileAfterResume?(): boolean
}

/**
 * 身体命中区兜底与 `pet-document-layout.ts` 的 `bodyHitRect` 共享 `BODY_HIT_INSETS`
 * （16:9 视频内 200/640 × 50/360 起，240/640 × 285/360 宽高）。
 * 透明边距继续穿透，避免与渲染端 pointerenter/pointerleave 状态来回打架。
 */
const EXTERNAL_DRAG_MAGNET_MARGIN = 20
const EXTERNAL_DRAG_LEASE_MS = 1000
const POINTER_INTERVAL_MS = 60
const OVERLAY_OUTSIDE_MS = 120
const OVERLAY_CORRIDOR_MAX_SPAN = 16
const TOPMOST_REASSERT_MS = 5000
const WINDOW_SUPERVISOR_POLL_MS = 250
const DRAG_WATCHDOG_INTERVAL_MS = 150
const DRAG_WATCHDOG_RELEASE_TICKS = 2
/** Hard inactivity ceiling (ms) when native drag-button probing is unavailable (macOS/Linux or missing koffi). */
const DRAG_WATCHDOG_UNKNOWN_MAX_IDLE_MS = 4_000
const POINTER_TICK_WARN_THROTTLE_MS = 30_000

let cachedWin32ButtonProbe: (() => boolean) | null | undefined
let customExternalDragProbe: (() => boolean | undefined) | undefined

let cachedWin32ForegroundProbe: ((w: BrowserWindow, ex?: (hwnd: bigint) => boolean) => ForegroundWindowInfo | null) | null | undefined
let customForegroundWindowProbe: (() => ForegroundWindowInfo | null) | undefined

/** 注入或清除外拖鼠标按键探测钩子（仅供确定性单测验证磁吸穿透恢复与拖拽释放看门狗，生产默认走 Win32 GetAsyncKeyState）。 */
export function setExternalDragButtonProbeForTest(probe?: () => boolean | undefined): void {
  customExternalDragProbe = probe
}

/** 注入或清除 Win32 前景窗口探测钩子（仅供确定性单测验证 window-supervisor 柔和让位）。 */
export function setForegroundWindowProbeForTest(probe?: () => ForegroundWindowInfo | null): void {
  customForegroundWindowProbe = probe
}

function readForegroundWindowInfo(
  selfWindow: BrowserWindow,
  isExcludedHandle?: (hwnd: bigint) => boolean,
): ForegroundWindowInfo | null {
  if (customForegroundWindowProbe !== undefined) {
    const info = customForegroundWindowProbe()
    if (info !== null && info.hwnd !== undefined && isExcludedHandle?.(info.hwnd) === true) {
      return { isSelf: true, rect: { x: 0, y: 0, width: 0, height: 0 }, isZoomed: false, title: '' }
    }
    return info
  }
  if (process.env.VITEST !== undefined || process.platform !== 'win32') return null
  if (cachedWin32ForegroundProbe === undefined) {
    try {
      cachedWin32ForegroundProbe = createSystemWin32ForegroundProbe(
        loadWin32Koffi,
        (physical, win) => convertPhysicalRectToDip(physical, screen, win),
        readNativeWindowHandle,
      )
    } catch {
      cachedWin32ForegroundProbe = null
    }
  }
  if (cachedWin32ForegroundProbe === null) return null
  try {
    return cachedWin32ForegroundProbe(selfWindow, isExcludedHandle)
  } catch {
    return null
  }
}

function readExternalDragButtonDown(): boolean | undefined {
  if (customExternalDragProbe !== undefined) {
    try { return customExternalDragProbe() } catch (error: unknown) {
      reportDesktopMainFallback('pet-window-button-probe', error, true); return undefined
    }
  }
  if (process.env.VITEST !== undefined || process.platform !== 'win32') return undefined
  if (cachedWin32ButtonProbe === undefined) {
    try { cachedWin32ButtonProbe = createExternalDragButtonProbe(loadWin32Koffi) }
    catch (error: unknown) { reportDesktopMainFallback('pet-window-button-probe-init', error, true); cachedWin32ButtonProbe = null }
  }
  if (cachedWin32ButtonProbe === null) return undefined
  try { return cachedWin32ButtonProbe() } catch (error: unknown) {
    reportDesktopMainFallback('pet-window-button-probe', error, true); return undefined
  }
}

function isExternalDragButtonDown(): boolean { return readExternalDragButtonDown() === true }

interface ScheduledPointerWindow {
  readonly ownerSetInterval: typeof setInterval
  readonly shouldSchedule: () => boolean
  readonly canTick: () => boolean
  readonly tick: () => void
}

const activePointerWindows = new Set<ScheduledPointerWindow>()
let sharedPointerTimer: ReturnType<typeof setInterval> | undefined
let sharedTimerSetInterval: typeof setInterval | undefined
let sharedTimerClearInterval: typeof clearInterval | undefined
let lastPointerTickWarnMs = Number.NEGATIVE_INFINITY

function warnThrottledPointerTickError(scope: string, error: unknown): void {
  const now = Date.now()
  if (now >= lastPointerTickWarnMs && now - lastPointerTickWarnMs < POINTER_TICK_WARN_THROTTLE_MS) return
  lastPointerTickWarnMs = now
  console.warn(`pet: ${scope} failed`, error instanceof Error ? error.name : typeof error)
}

function stopSharedTimer(clearFn: typeof clearInterval | undefined): void {
  if (sharedPointerTimer === undefined) return
  const timer = sharedPointerTimer
  sharedPointerTimer = undefined
  sharedTimerSetInterval = undefined
  sharedTimerClearInterval = undefined
  if (clearFn !== undefined) {
    runDesktopTeardown('pet-window-stale-timer-clear', () => { clearFn(timer) })
  }
}

function reconcileSharedPointerTimer(skipEntry?: ScheduledPointerWindow): void {
  const currentSetInterval = globalThis.setInterval
  const currentClearInterval = globalThis.clearInterval
  if (sharedPointerTimer !== undefined && sharedTimerSetInterval !== currentSetInterval) {
    stopSharedTimer(sharedTimerClearInterval)
  }
  for (const entry of [...activePointerWindows]) {
    if (entry.ownerSetInterval !== currentSetInterval || (entry !== skipEntry && !entry.shouldSchedule())) {
      activePointerWindows.delete(entry)
    }
  }
  if (activePointerWindows.size === 0) {
    stopSharedTimer(sharedTimerClearInterval ?? currentClearInterval)
    return
  }
  if (sharedPointerTimer !== undefined) return
  sharedTimerSetInterval = currentSetInterval
  sharedTimerClearInterval = currentClearInterval
  const timer = currentSetInterval(() => {
    for (const entry of [...activePointerWindows]) {
      if (!entry.shouldSchedule()) {
        activePointerWindows.delete(entry)
        continue
      }
      try {
        if (!entry.canTick()) continue
        entry.tick()
      } catch (error: unknown) {
        warnThrottledPointerTickError('pointer tick', error)
      }
      if (!entry.shouldSchedule()) activePointerWindows.delete(entry)
    }
    if (activePointerWindows.size === 0) reconcileSharedPointerTimer()
  }, POINTER_INTERVAL_MS)
  ;(timer as { unref?: () => void }).unref?.()
  sharedPointerTimer = timer
}

/** 渲染端物理需要的逐屏几何，供渲染端按 workArea 反弹、按 bounds 判断屏缝。 */
export function petDisplayLayout(): PetDesktopDisplay[] {
  return screen.getAllDisplays().map(display => ({
    bounds: { ...display.bounds },
    workArea: { ...display.workArea },
  }))
}

/**
 * 创建一个受限桌宠窗口；装配根负责 sender 校验和接线。
 * @throws 文档不是固定本地入口、preload 不是绝对路径或几何无效时，在创建窗口前抛错。
 */
export function createPetWindow(options: PetWindowOptions): PetWindowHandle {
  if (options.documentUrl !== 'dsh-app://pet/index.html') {
    throw new TypeError('Pet window requires the trusted dsh-app://pet/index.html document')
  }
  if (!isAbsolute(options.preloadPath) || options.preloadPath.includes('\0')) {
    throw new TypeError('Pet window preload must be an absolute local path')
  }
  let sizePercent = options.sizePercent
  if (options.displayHint !== undefined) assertIntBounds(options.displayHint)
  const initialArea = options.displayHint === undefined
    ? resolveTargetWorkArea(options.bounds, screen)
    : screen.getDisplayMatching(options.displayHint).workArea
  let bounds = constrainPetBounds(options.bounds, sizePercent, options.home, screen, initialArea)
  const initialViewport = computeViewportForBounds(bounds, screen, initialArea)
  let lastViewportTarget = { width: initialViewport.width, height: initialViewport.height }
  const window = new BrowserWindow({
    ...initialViewport,
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    focusable: false,
    webPreferences: {
      preload: options.preloadPath,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      backgroundThrottling: false,
      spellcheck: false,
    },
  })
  let disposed = false
  let allowNativeClose = false
  let wantsVisible = true
  let lockScreen = false
  let fullscreenSuppressed = false
  let skydivePassive = false
  let panicHidden = false
  let gazeSuppressed = false
  const inputSuppressed = (): boolean => skydivePassive || panicHidden
  const isMinimized = (): boolean => typeof window.isMinimized === 'function' && window.isMinimized()
  let captureExcluded = false
  let windowSupervisorEnabled = options.windowSupervisor === true
  let windowSupervisorYielded = false
  let loaded = false
  let inputState: PetWindowInputState = { interactive: false, dragging: false, menuOpen: false }
  let mouseIgnored: boolean | undefined
  let focusable = false
  const alive = (): boolean => !disposed && !window.isDestroyed()
  let lastTopmostAssertMs = 0
  let lastSupervisorPollMs = 0

  const reassertTopmost = (): void => {
    if (!alive() || fullscreenSuppressed || inputSuppressed() || windowSupervisorYielded) return
    window.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'screen-saver')
    lastTopmostAssertMs = Date.now()
  }

  const restoreSupervisorTopmost = (): void => {
    if (!windowSupervisorYielded) return
    windowSupervisorYielded = false
    if (!fullscreenSuppressed && !inputSuppressed() && window.isVisible()) reassertTopmost()
  }

  const syncWindowSupervisor = (force = false): boolean => {
    if (!alive() || inputSuppressed()) return windowSupervisorYielded
    const canEvaluate = windowSupervisorEnabled && wantsVisible && !fullscreenSuppressed
      && window.isVisible() && !inputState.dragging && !inputState.menuOpen && inputState.panelOpen !== true
    if (!canEvaluate) {
      restoreSupervisorTopmost()
      return false
    }
    const now = Date.now()
    if (!force && now - lastSupervisorPollMs >= 0 && now - lastSupervisorPollMs < WINDOW_SUPERVISOR_POLL_MS) {
      return windowSupervisorYielded
    }
    lastSupervisorPollMs = now
    if (doesForegroundWindowOverlap(readForegroundWindowInfo(window, options.isExcludedForegroundHandle), bounds)) {
      if (!windowSupervisorYielded) {
        windowSupervisorYielded = true
        if (typeof window.setAlwaysOnTop === 'function') window.setAlwaysOnTop(false)
      }
      return true
    }
    restoreSupervisorTopmost()
    return false
  }
  applyWin32ToolWindowStyle(window)
  reassertTopmost()

  const applyInput = (interactive: boolean): void => {
    if (!alive() || mouseIgnored === !interactive) return
    mouseIgnored = !interactive
    window.setIgnoreMouseEvents(!interactive, { forward: true })
  }

  const syncFocusable = (needsFocus: boolean): void => {
    if (needsFocus === focusable) return
    focusable = needsFocus
    if (typeof window.setFocusable === 'function') window.setFocusable(needsFocus)
    if (!needsFocus && window.isVisible()) reassertTopmost()
  }

  let overlayOutsideSince: number | undefined
  let overlayCancelled: 'none' | 'menu' | 'all' = 'none'
  let externalDragStartedAt: number | undefined
  let externalDragTimedOut = false
  let lastCursorScreen: { x: number; y: number } | undefined
  let lastEmittedGaze: { nx: number; ny: number } | undefined

  const emitCursorGazeIfMoved = (cursor: { x: number; y: number }, minimized: boolean): void => {
    const onGaze = options.onCursorGaze
    if (onGaze === undefined || !Number.isFinite(cursor.x) || !Number.isFinite(cursor.y)) return
    if (!wantsVisible || !window.isVisible() || inputState.dragging || minimized
      || fullscreenSuppressed || inputSuppressed() || gazeSuppressed) {
      lastCursorScreen = { x: cursor.x, y: cursor.y }
      lastEmittedGaze = undefined
      return
    }
    if (lastCursorScreen === undefined) {
      lastCursorScreen = { x: cursor.x, y: cursor.y }
      return
    }
    if (Math.hypot(cursor.x - lastCursorScreen.x, cursor.y - lastCursorScreen.y) < 3) return
    lastCursorScreen = { x: cursor.x, y: cursor.y }
    const { nx, ny } = computeCursorGaze(cursor, bounds)
    if (lastEmittedGaze !== undefined && Math.abs(nx - lastEmittedGaze.nx) < 0.005 && Math.abs(ny - lastEmittedGaze.ny) < 0.005) return
    lastEmittedGaze = { nx, ny }
    onGaze({ nx, ny })
  }

  const cancelOverlay = (includePanel = false): void => {
    const hasOverlay = inputState.menuOpen || (includePanel && inputState.panelOpen === true)
    const alreadyCancelled = includePanel ? overlayCancelled === 'all' : overlayCancelled !== 'none'
    if (alreadyCancelled || !hasOverlay || !alive()) return
    overlayCancelled = includePanel ? 'all' : 'menu'
    const message: PetDesktopMessage = includePanel ? { type: 'overlay-cancel', includePanel: true } : { type: 'overlay-cancel' }
    runDesktopTeardown('pet-window-overlay-cancel', () => {
      window.webContents.send(PET_IPC.message, message)
    })
  }

  const rectsEqual = (a: Rectangle | undefined, b: Rectangle): boolean => (
    a !== undefined && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
  )
  let cachedViewport: Rectangle | undefined
  let lastNotifiedViewport: Rectangle = { ...initialViewport }
  let applyingBounds = false
  let inputSyncRevision = 0
  let lastSyncedInputRevision = -1
  let lastPolledCursorX = Number.NaN
  let lastPolledCursorY = Number.NaN
  const invalidateViewport = (): void => {
    cachedViewport = undefined
    inputSyncRevision += 1
  }
  const readCachedViewport = (): Rectangle => {
    if (cachedViewport === undefined) {
      cachedViewport = window.getContentBounds()
      lastNotifiedViewport = cachedViewport
    }
    return cachedViewport
  }
  const onNativeGeometryChange = (): void => {
    const previous = cachedViewport ?? lastNotifiedViewport
    invalidateViewport()
    if (applyingBounds || !alive()) return
    const next = readCachedViewport()
    if (rectsEqual(previous, next)) return
    lastNotifiedViewport = next
    options.onViewportChange?.({ ...next })
  }

  const syncInput = (minimizedOverride?: boolean): void => {
    if (!alive()) return
    if (inputSuppressed()) {
      externalDragStartedAt = undefined; externalDragTimedOut = false; overlayOutsideSince = undefined
      applyInput(false)
      return
    }
    if (inputState.dragging) {
      lastPolledCursorX = Number.NaN; lastPolledCursorY = Number.NaN
      externalDragStartedAt = undefined; externalDragTimedOut = false
      overlayOutsideSince = undefined; lastCursorScreen = undefined; lastEmittedGaze = undefined
      applyInput(true)
      return
    }
    const cursor = screen.getCursorScreenPoint()
    const cursorMoved = cursor.x !== lastPolledCursorX || cursor.y !== lastPolledCursorY
    if (!cursorMoved && lastSyncedInputRevision === inputSyncRevision && !inputState.menuOpen && externalDragStartedAt === undefined) return
    const viewport = readCachedViewport()
    const localX = cursor.x - viewport.x
    const localY = cursor.y - viewport.y
    const hasRegions = inputState.body !== undefined || inputState.rects !== undefined
    const hasBody = !hasRegions || inputState.body !== undefined
    const videoOffsetY = bodyVerticalInset(bounds.width, bounds.height)
    const videoHeight = Math.max(1, bounds.height - videoOffsetY * 2)
    const bodyLeft = inputState.body !== undefined ? inputState.body.x : bounds.x + bounds.width * BODY_HIT_INSETS.left
    const bodyRight = inputState.body !== undefined
      ? inputState.body.x + inputState.body.width
      : bounds.x + bounds.width * (BODY_HIT_INSETS.left + BODY_HIT_INSETS.width)
    const bodyTop = inputState.body !== undefined ? inputState.body.y : bounds.y + videoOffsetY + videoHeight * BODY_HIT_INSETS.top
    const bodyBottom = inputState.body !== undefined
      ? inputState.body.y + inputState.body.height
      : bounds.y + videoOffsetY + videoHeight * (BODY_HIT_INSETS.top + BODY_HIT_INSETS.height)
    const probeX = inputState.body !== undefined ? localX : cursor.x
    const probeY = inputState.body !== undefined ? localY : cursor.y
    const bodyHit = hasBody && probeX >= bodyLeft && probeX < bodyRight && probeY >= bodyTop && probeY < bodyBottom
    const regionHit = bodyHit || (inputState.rects?.some(rectangle => rectContainsPoint(rectangle, localX, localY)) ?? false)
    const baseAccepts = hasRegions ? regionHit : inputState.interactive || inputState.menuOpen || bodyHit
    const overlayHit = inputState.overlayRects?.some(rectangle => rectContainsPoint(rectangle, localX, localY)) ?? false
    const corridorHit = inputState.menuOpen && (inputState.overlayRects?.some(
      rectangle => (rectangle.width <= OVERLAY_CORRIDOR_MAX_SPAN || rectangle.height <= OVERLAY_CORRIDOR_MAX_SPAN)
        && rectContainsPoint(rectangle, localX, localY),
    ) ?? false)

    let externalDragAccepts = false
    const inMagnetZone = hasBody && probeX >= bodyLeft - EXTERNAL_DRAG_MAGNET_MARGIN
      && probeX < bodyRight + EXTERNAL_DRAG_MAGNET_MARGIN
      && probeY >= bodyTop - EXTERNAL_DRAG_MAGNET_MARGIN
      && probeY < bodyBottom + EXTERNAL_DRAG_MAGNET_MARGIN
    const buttonDown = inMagnetZone && (cursorMoved || externalDragStartedAt !== undefined) && isExternalDragButtonDown()
    lastPolledCursorX = cursor.x
    lastPolledCursorY = cursor.y
    lastSyncedInputRevision = inputSyncRevision
    if (!buttonDown) {
      externalDragStartedAt = undefined
      externalDragTimedOut = false
    } else if (!baseAccepts && !corridorHit && !externalDragTimedOut) {
      const now = Date.now()
      externalDragStartedAt ??= now
      if (now - externalDragStartedAt < EXTERNAL_DRAG_LEASE_MS) externalDragAccepts = true
      else externalDragTimedOut = true
    }

    applyInput(baseAccepts || externalDragAccepts || corridorHit)
    emitCursorGazeIfMoved(cursor, minimizedOverride ?? isMinimized())

    if (!inputState.menuOpen || !window.isVisible()) {
      overlayOutsideSince = undefined
      return
    }
    const inside = hasRegions || inputState.overlayRects !== undefined
      ? regionHit || overlayHit : rectContainsPoint(viewport, cursor.x, cursor.y)
    if (inside) overlayOutsideSince = undefined
    else if (overlayOutsideSince === undefined) overlayOutsideSince = Date.now()
    else if (Date.now() - overlayOutsideSince >= OVERLAY_OUTSIDE_MS) cancelOverlay()
  }

  const pointerEntry: ScheduledPointerWindow = {
    ownerSetInterval: globalThis.setInterval,
    shouldSchedule: () => alive() && wantsVisible && !fullscreenSuppressed && !inputSuppressed() && (loaded || window.isVisible()),
    canTick: () => window.isVisible() && !isMinimized(),
    tick: () => {
      syncInput(false)
      const yielded = syncWindowSupervisor()
      const elapsed = Date.now() - lastTopmostAssertMs
      if (alive() && wantsVisible && !fullscreenSuppressed && !inputSuppressed() && !yielded && window.isVisible()
        && (elapsed < 0 || elapsed >= TOPMOST_REASSERT_MS)) {
        reassertTopmost()
      }
    },
  }
  const syncPointerSchedule = (scheduledOverride?: boolean): void => {
    if (scheduledOverride ?? pointerEntry.shouldSchedule()) activePointerWindows.add(pointerEntry)
    else activePointerWindows.delete(pointerEntry)
    reconcileSharedPointerTimer(pointerEntry)
  }
  let dragWatchdogTimer: ReturnType<typeof setInterval> | undefined
  let dragReleasedTicks = 0
  let lastDragActivityAt = 0
  const stopDragWatchdog = (): void => {
    dragReleasedTicks = 0
    if (dragWatchdogTimer === undefined) return
    const timer = dragWatchdogTimer
    dragWatchdogTimer = undefined
    clearInterval(timer)
  }
  const startDragWatchdog = (): void => {
    if (dragWatchdogTimer !== undefined || !alive()) return
    dragReleasedTicks = 0
    lastDragActivityAt = Date.now()
    const timer = setInterval(() => {
      if (!alive() || !inputState.dragging) { stopDragWatchdog(); return }
      const down = readExternalDragButtonDown()
      if (down === true) { dragReleasedTicks = 0; return }
      if (down === undefined) {
        dragReleasedTicks = 0
        if (Date.now() - lastDragActivityAt < DRAG_WATCHDOG_UNKNOWN_MAX_IDLE_MS) return
      } else {
        dragReleasedTicks += 1
        if (dragReleasedTicks < DRAG_WATCHDOG_RELEASE_TICKS) return
      }
      stopDragWatchdog()
      inputState = { ...inputState, dragging: false, interactive: false }
      inputSyncRevision += 1
      options.onDragCancel?.()
      syncWindowSupervisor(true)
      syncPointerSchedule()
      syncInput()
    }, DRAG_WATCHDOG_INTERVAL_MS)
    ;(timer as { unref?: () => void }).unref?.()
    dragWatchdogTimer = timer
  }
  const onScheduleEvent = (): void => { syncPointerSchedule() }
  const visibilityRequested = (): boolean => wantsVisible
  const showIfReady = (): void => {
    const minimized = isMinimized()
    if (alive() && loaded && wantsVisible && (!window.isVisible() || minimized)) {
      if (minimized && typeof window.restore === 'function') window.restore()
      window.showInactive()
      const scheduled = pointerEntry.shouldSchedule()
      const canTick = scheduled && pointerEntry.canTick()
      syncPointerSchedule(scheduled)
      syncInput(canTick ? false : undefined)
      if (alive() && visibilityRequested() && window.isVisible()) reassertTopmost()
    }
  }
  const onReady = (): void => { loaded = true; showIfReady() }
  const onBlur = (): void => { cancelOverlay() }
  const onClose = (event: { preventDefault(): void }): void => {
    if (allowNativeClose || disposed) return
    event.preventDefault()
    cancelOverlay(true)
  }
  const preventNavigation = (event: { preventDefault(): void }): void => { event.preventDefault() }
  const petContents = window.webContents
  const onShow = (): void => { invalidateViewport(); syncPointerSchedule() }
  const onRestore = (): void => { invalidateViewport(); syncPointerSchedule(); syncInput() }

  const cleanup = (): void => {
    if (disposed) return
    disposed = true
    wantsVisible = false
    stopDragWatchdog()
    activePointerWindows.delete(pointerEntry)
    reconcileSharedPointerTimer()
    if (!window.isDestroyed()) {
      runDesktopTeardown('pet-window-unbind', () => {
        window.removeListener('ready-to-show', onReady)
        window.removeListener('show', onShow)
        window.removeListener('hide', onScheduleEvent)
        window.removeListener('minimize', onScheduleEvent)
        window.removeListener('restore', onRestore)
        window.removeListener('move', onNativeGeometryChange)
        window.removeListener('resize', onNativeGeometryChange)
        window.removeListener('blur', onBlur)
        window.removeListener('close', onClose)
        window.removeListener('closed', cleanup)
      })
    }
    if (!window.isDestroyed() && (typeof petContents.isDestroyed !== 'function' || !petContents.isDestroyed())) {
      runDesktopTeardown('pet-window-contents-unbind', () => {
        petContents.removeListener('will-navigate', preventNavigation)
        petContents.removeListener('will-frame-navigate', preventNavigation)
        petContents.removeListener('will-redirect', preventNavigation)
      })
    }
  }

  window.once('ready-to-show', onReady)
  window.on('show', onShow)
  window.on('hide', onScheduleEvent)
  window.on('minimize', onScheduleEvent)
  window.on('restore', onRestore)
  window.on('move', onNativeGeometryChange)
  window.on('resize', onNativeGeometryChange)
  window.on('blur', onBlur)
  window.on('close', onClose)
  window.once('closed', cleanup)
  petContents.on('will-navigate', preventNavigation)
  petContents.on('will-frame-navigate', preventNavigation)
  petContents.on('will-redirect', preventNavigation)
  petContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.setIgnoreMouseEvents(true, { forward: true })
  mouseIgnored = true
  const ready = window.loadURL(options.documentUrl).then(() => {
    loaded = true
    showIfReady()
  }).catch((error: unknown) => {
    cleanup()
    if (!window.isDestroyed()) window.destroy()
    throw error
  })

  const applyBounds = (effective: Rectangle, targetArea?: Rectangle, allowHysteresis = true): boolean => {
    if (!alive()) return false
    assertIntBounds(effective)
    const currentViewport = readCachedViewport()
    const area = targetArea ?? resolveTargetWorkArea(effective, screen)
    assertIntBounds(area)
    const { keepViewport, sameSize } = evaluateViewportKeep(currentViewport, effective, area, lastViewportTarget, allowHysteresis)
    if (!keepViewport) {
      const viewport = computeViewportForBounds(effective, screen, area)
      const posTolerance = allowHysteresis && sameSize ? VIEWPORT_DPI_TOLERANCE : 0
      const samePos = Math.abs(currentViewport.x - viewport.x) <= posTolerance
        && Math.abs(currentViewport.y - viewport.y) <= posTolerance
      if (!samePos || !sameSize) {
        applyingBounds = true
        try {
          if (sameSize && typeof window.setPosition === 'function') window.setPosition(viewport.x, viewport.y)
          else window.setBounds(viewport)
          if (typeof window.getContentBounds === 'function') {
            const applied = window.getContentBounds()
            if (Math.abs(applied.x - viewport.x) > VIEWPORT_DPI_TOLERANCE
              || Math.abs(applied.y - viewport.y) > VIEWPORT_DPI_TOLERANCE
              || Math.abs(applied.width - viewport.width) > VIEWPORT_DPI_TOLERANCE
              || Math.abs(applied.height - viewport.height) > VIEWPORT_DPI_TOLERANCE) window.setBounds(viewport)
          }
          lastViewportTarget = { width: viewport.width, height: viewport.height }
          invalidateViewport()
          lastNotifiedViewport = readCachedViewport()
        } finally {
          applyingBounds = false
        }
      }
    }
    const boundsChanged = bounds.x !== effective.x || bounds.y !== effective.y
      || bounds.width !== effective.width || bounds.height !== effective.height
    bounds = effective
    if (boundsChanged && !inputState.dragging) inputSyncRevision += 1
    syncInput()
    return true
  }

  const runWindowAction = (fn: () => void): boolean => {
    if (!alive()) return false
    fn()
    syncPointerSchedule()
    return true
  }

  const syncInputSuppression = (wasSuppressed: boolean): void => {
    const suppressed = inputSuppressed()
    if (suppressed === wasSuppressed) return
    if (suppressed) {
      stopDragWatchdog()
      if (inputState.dragging) { inputState = { ...inputState, dragging: false }; options.onDragCancel?.() }
      if (inputState.menuOpen || inputState.panelOpen === true) { overlayCancelled = 'none'; cancelOverlay(true) }
      syncFocusable(false)
      externalDragStartedAt = undefined; externalDragTimedOut = false; overlayOutsideSince = undefined
      lastCursorScreen = undefined; lastEmittedGaze = undefined
      applyInput(false); syncPointerSchedule()
    } else {
      overlayCancelled = 'none'; syncFocusable(inputState.menuOpen || inputState.panelOpen === true)
      inputSyncRevision += 1; syncPointerSchedule()
      if (window.isVisible()) { syncInput(); if (!syncWindowSupervisor(true)) reassertTopmost() }
    }
  }

  return {
    window,
    ready,
    show: () => runWindowAction(() => { wantsVisible = true; showIfReady() }),
    hide: () => runWindowAction(() => { wantsVisible = false; window.hide() }),
    close: () => runWindowAction(() => { allowNativeClose = true; try { window.close() } finally { allowNativeClose = false } }),
    destroy: () => runWindowAction(() => { allowNativeClose = true; try { window.destroy() } finally { allowNativeClose = false } }),
    dispose: () => {
      if (disposed) return
      cleanup()
      if (!window.isDestroyed()) window.destroy()
    },
    setBounds: (nextBounds) => {
      if (!alive()) return false
      assertIntBounds(nextBounds)
      if (inputState.dragging) lastDragActivityAt = Date.now()
      if (lockScreen) {
        const lockedArea = resolveTargetWorkArea(bounds, screen)
        const effective = computeEffectiveBounds(nextBounds, sizePercent, screen, lockedArea)
        return applyBounds(clampBoundsToArea(effective, lockedArea), lockedArea)
      }
      const area = resolveTargetWorkArea(nextBounds, screen, { width: bounds.width, height: bounds.height })
      const effective = computeEffectiveBounds(nextBounds, sizePercent, screen, area)
      const clampedInArea = clampBoundsToArea(effective, area)
      if (clampedInArea.x === effective.x && clampedInArea.y === effective.y) {
        return applyBounds(effective, area)
      }
      const areas = collectActiveWorkAreas(screen, area)
      const clamped = clampBoundsToWorkAreaUnion(effective, areas, area)
      let finalBounds = clamped.bounds
      const finalArea = clamped.area
      if (sizePercent !== undefined && !rectsEqualArea(finalArea, area)) {
        const resized = computeEffectiveBounds({ ...nextBounds, x: finalBounds.x, y: finalBounds.y }, sizePercent, screen, finalArea)
        finalBounds = clampBoundsToArea(resized, finalArea)
      }
      return applyBounds(finalBounds, finalArea)
    },
    configureBounds: (nextBounds, nextSizePercent, home) => {
      if (!alive()) return false
      const nextPercent = nextSizePercent ?? sizePercent
      const area = resolveTargetWorkArea(nextBounds, screen, { width: bounds.width, height: bounds.height })
      const next = constrainPetBounds(nextBounds, nextPercent, home, screen, area)
      sizePercent = nextPercent
      const applied = applyBounds(next, area, false)
      if (applied && window.isVisible()) reassertTopmost()
      return applied
    },
    getLayout: () => ({ bounds: { ...bounds }, viewport: { ...readCachedViewport() } }),
    getCursorScreenPoint: () => {
      const point = screen.getCursorScreenPoint()
      return { x: Math.round(point.x), y: Math.round(point.y) }
    },
    setLockScreen: (locked) => {
      if (!alive() || typeof locked !== 'boolean') return false
      lockScreen = locked
      syncPointerSchedule()
      syncInput()
      if (window.isVisible()) reassertTopmost()
      return true
    },
    setFullscreenSuppressed: (suppressed) => {
      if (!alive() || typeof suppressed !== 'boolean') return false
      if (fullscreenSuppressed === suppressed) return true
      fullscreenSuppressed = suppressed
      if (suppressed) {
        stopDragWatchdog()
        if (inputState.dragging) {
          inputState = { ...inputState, dragging: false, interactive: false }
          inputSyncRevision += 1
          options.onDragCancel?.()
        }
        externalDragStartedAt = undefined; externalDragTimedOut = false; overlayOutsideSince = undefined
        lastCursorScreen = undefined; lastEmittedGaze = undefined
        cancelOverlay()
        if (typeof window.setAlwaysOnTop === 'function') window.setAlwaysOnTop(false)
        applyInput(false)
        syncPointerSchedule()
      } else {
        inputSyncRevision += 1
        const scheduled = pointerEntry.shouldSchedule()
        const canTick = scheduled && pointerEntry.canTick()
        syncPointerSchedule(scheduled)
        if (window.isVisible()) {
          syncInput(canTick ? false : undefined)
          if (!syncWindowSupervisor(true)) reassertTopmost()
        }
      }
      return true
    },
    setWindowSupervisor: (enabled) => {
      if (!alive() || typeof enabled !== 'boolean') return false
      windowSupervisorEnabled = enabled
      if (!enabled) restoreSupervisorTopmost()
      else syncWindowSupervisor(true)
      return true
    },
    setSkydivePassive: (passive) => {
      if (!alive() || typeof passive !== 'boolean') return false
      const was = inputSuppressed(); skydivePassive = passive; syncInputSuppression(was); return true
    },
    setPanicHidden: (hidden) => {
      if (!alive() || typeof hidden !== 'boolean') return false
      const was = inputSuppressed(); panicHidden = hidden; syncInputSuppression(was); return true
    },
    setGazeSuppressed: (suppressed) => {
      if (!alive() || typeof suppressed !== 'boolean') return false
      gazeSuppressed = suppressed
      if (suppressed) lastEmittedGaze = undefined
      return true
    },
    setCaptureExcluded: (excluded) => {
      if (!alive() || typeof excluded !== 'boolean') return false
      if (captureExcluded === excluded) return true
      const applied = excludeWindowFromCapture(window, { enabled: excluded })
      if (applied) captureExcluded = excluded
      return applied
    },
    reconcileAfterResume: () => {
      if (!alive()) return false
      invalidateViewport()
      lastPolledCursorX = Number.NaN
      lastPolledCursorY = Number.NaN
      lastTopmostAssertMs = 0
      if (wantsVisible && loaded) {
        if (isMinimized() && typeof window.restore === 'function') window.restore()
        if (!window.isVisible()) window.showInactive()
      }
      syncPointerSchedule()
      if (wantsVisible && window.isVisible()) {
        try {
          syncInput()
        } catch (error: unknown) {
          console.warn('pet: resume input sync failed', error instanceof Error ? error.name : typeof error)
        }
        if (!syncWindowSupervisor(true)) reassertTopmost()
      }
      return true
    },
    setInputState: (state) => {
      if (!alive()) return false
      if (![state.interactive, state.dragging, state.menuOpen].every(value => typeof value === 'boolean')
        || (state.panelOpen !== undefined && typeof state.panelOpen !== 'boolean')) {
        throw new TypeError('Pet window interaction flags must be booleans')
      }
      const wasOverlay = inputState.menuOpen
      const wasPanel = inputState.panelOpen === true
      const wasDragging = inputState.dragging
      const openedEditor = state.panelOpen === true && !wasPanel
      const supervisorStateChanged = state.dragging !== wasDragging
        || state.menuOpen !== wasOverlay
        || (state.panelOpen === true) !== wasPanel
      inputState = { ...state }
      inputSyncRevision += 1
      if (state.dragging && !inputSuppressed()) {
        lastDragActivityAt = Date.now()
        startDragWatchdog()
      } else stopDragWatchdog()
      if (state.menuOpen !== wasOverlay) { overlayOutsideSince = undefined; overlayCancelled = 'none' }
      else if ((state.panelOpen === true) !== wasPanel) { overlayCancelled = 'none' }
      if (supervisorStateChanged) syncWindowSupervisor(true)
      syncFocusable(!inputSuppressed() && (state.menuOpen || state.panelOpen === true))
      if (!inputSuppressed() && (openedEditor || (state.menuOpen && !wasOverlay)) && typeof window.focus === 'function') window.focus()
      syncPointerSchedule()
      syncInput()
      return true
    },
  }
}
