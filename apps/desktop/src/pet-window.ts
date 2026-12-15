/**
 * Avenlo 桌宠的独立 Electron 窗口。
 * 选择性改编 PC2005-cloud/dsh-pet 的 runtime/electron-helper/main/windows.js
 * （Copyright (c) 2026 PC2005-cloud，MIT；原许可保留于 dsh-plugins/dsh-pet/dsh-pet/LICENSE）。
 * 不加载 helper 入口，不改变应用的 GPU、DPI、身份或退出策略。
 */
import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import { BrowserWindow, screen, type Rectangle } from 'electron'
import type { PetDesktopDisplay, PetDesktopHome, PetDesktopLayout, PetDesktopMessage, PetRendererInputState } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { PET_IPC } from './pet-ipc.ts'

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
  /** 跨屏指针视线遥测回调；仅由装配桥在可见且非拖拽/非最小化时转发给渲染端。 */
  onCursorGaze?: (gaze: { nx: number; ny: number }) => void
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
  /** 透明区穿透；拖拽期间保留全窗输入。 */
  setInputState(state: PetWindowInputState): boolean
  /** 锁定到当前显示器工作区；关闭后允许跨屏包络。 */
  setLockScreen(locked: boolean): boolean
  /** 全屏抑制时暂时让出置顶层级并暂停 60ms 光标轮询。 */
  setFullscreenSuppressed(suppressed: boolean): boolean
  /** 启用或关闭前景窗口守护；启用时若前景应用遮挡/重叠则暂停周期性置顶重申并柔和让出。 */
  setWindowSupervisor?(enabled: boolean): boolean
}

/**
 * 身体命中区与 `pet.css` 的 `.pet-body` 保持一致：
 * left/right 24%、top 8%、bottom 10%。兜底只覆盖真正可点击的身体区域，
 * 透明边距继续穿透，避免与渲染端 pointerenter/pointerleave 状态来回打架。
 */
const BODY_LEFT = 0.24
const BODY_RIGHT = 0.76
const BODY_TOP = 0.08
const BODY_BOTTOM = 0.9
const VIEWPORT_HORIZONTAL_MARGIN = 700
const VIEWPORT_VERTICAL_MARGIN = 480
const EXTERNAL_DRAG_MAGNET_MARGIN = 20
const EXTERNAL_DRAG_LEASE_MS = 1000
const POINTER_INTERVAL_MS = 60
const OVERLAY_OUTSIDE_MS = 120
const TOPMOST_REASSERT_MS = 5000

const VK_LBUTTON = 0x01
let cachedWin32ButtonProbe: (() => boolean) | null | undefined
let customExternalDragProbe: (() => boolean) | undefined

export interface ForegroundWindowInfo {
  readonly isSelf?: boolean
  readonly rect: Rectangle
  readonly isZoomed: boolean
  readonly title: string
}

let cachedWin32ForegroundProbe: ((selfWindow: BrowserWindow) => ForegroundWindowInfo | null) | null | undefined
let customForegroundWindowProbe: (() => ForegroundWindowInfo | null) | undefined

interface Win32KoffiLibrary {
  func(sig: string): (...args: never[]) => unknown
}

interface Win32KoffiModule {
  load(lib: string): Win32KoffiLibrary
  address?(value: unknown): bigint
}

function isWin32KoffiModule(value: unknown): value is Win32KoffiModule {
  return typeof value === 'object' && value !== null && typeof Reflect.get(value, 'load') === 'function'
}

/**
 * 解析 Windows 物理鼠标按键探测所需的 `koffi` 模块。
 * 开发态优先从当前模块路径解析；打包后的主进程位于 `app.asar/lib/main.js`，
 * 其 `app.asar/node_modules` 仅打包 `dependencies`，故回退到内置运行时 `../dsh/package.json`。
 * @param moduleUrl 当前模块 URL，默认 `import.meta.url`。
 * @param requireFactory `createRequire` 工厂，默认 Node `createRequire`。
 * @returns 已加载的 `koffi` 模块。
 */
export function loadWin32Koffi(
  moduleUrl: string = import.meta.url,
  requireFactory: (from: string | URL) => (id: string) => unknown = createRequire,
): Win32KoffiModule {
  try {
    const localMod = requireFactory(moduleUrl)('koffi')
    if (!isWin32KoffiModule(localMod)) throw new TypeError('invalid koffi module')
    return localMod
  } catch (localError: unknown) {
    const bundledDshManifest = new URL('../dsh/package.json', moduleUrl)
    try {
      const bundledMod = requireFactory(bundledDshManifest)('koffi')
      if (!isWin32KoffiModule(bundledMod)) throw new TypeError('invalid koffi module')
      return bundledMod
    } catch {
      throw localError
    }
  }
}

/**
 * 注入或清除外拖鼠标按键探测钩子（仅供确定性单测验证磁吸穿透恢复，生产默认走 Win32 GetAsyncKeyState）。
 * @param probe 自定义左键按下探测函数；传 `undefined` 恢复默认。
 */
export function setExternalDragButtonProbeForTest(probe?: () => boolean): void {
  customExternalDragProbe = probe
}

/**
 * 注入或清除 Win32 前景窗口探测钩子（仅供确定性单测验证 window-supervisor 柔和让位）。
 * @param probe 自定义前景窗口探测函数；传 `undefined` 恢复默认。
 */
export function setForegroundWindowProbeForTest(probe?: () => ForegroundWindowInfo | null): void {
  customForegroundWindowProbe = probe
}

function readSelfWindowHandle(window: BrowserWindow): bigint | undefined {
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
 * Minimal Electron `screen` DPI conversion surface used to map Win32 physical pixel rects into DIPs.
 */
export interface PhysicalToDipScreenApi {
  readonly screenToDipPoint?: (point: { x: number; y: number }) => { x: number; y: number }
  readonly screenToDipRect?: (window: BrowserWindow | null, rect: Rectangle) => Rectangle
}

function isFinitePoint(value: unknown): value is { x: number; y: number } {
  return value !== null
    && typeof value === 'object'
    && 'x' in value
    && 'y' in value
    && typeof value.x === 'number'
    && typeof value.y === 'number'
    && Number.isFinite(value.x)
    && Number.isFinite(value.y)
}

function isFiniteRect(value: unknown): value is Rectangle {
  return value !== null
    && typeof value === 'object'
    && 'x' in value
    && 'y' in value
    && 'width' in value
    && 'height' in value
    && typeof value.x === 'number'
    && typeof value.y === 'number'
    && typeof value.width === 'number'
    && typeof value.height === 'number'
    && Number.isFinite(value.x)
    && Number.isFinite(value.y)
    && Number.isFinite(value.width)
    && Number.isFinite(value.height)
}

/**
 * Convert a Win32 physical-pixel bounding box `(left, top, right, bottom)` into Electron DIP coordinates.
 * Prefers per-corner `screenToDipPoint` so mixed-DPI multi-monitor foreground windows use the scale factor
 * of the monitor they actually occupy instead of the primary monitor, falling back to `screenToDipRect(win, rect)`.
 * @param physical - Physical pixel edges from `GetWindowRect`.
 * @param screenApi - Electron `screen` (or test double) providing DPI helpers.
 * @param win - Owning pet `BrowserWindow` used if only `screenToDipRect` is available.
 * @returns Converted DIP rectangle, or the physical fallback rectangle if DPI APIs are unavailable.
 */
export function convertPhysicalRectToDip(
  physical: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number },
  screenApi: PhysicalToDipScreenApi,
  win: BrowserWindow | null,
): Rectangle {
  const rect: Rectangle = {
    x: physical.left,
    y: physical.top,
    width: Math.max(0, physical.right - physical.left),
    height: Math.max(0, physical.bottom - physical.top),
  }
  if (typeof screenApi.screenToDipPoint === 'function') {
    try {
      const topLeft: unknown = screenApi.screenToDipPoint({ x: physical.left, y: physical.top })
      const bottomRight: unknown = screenApi.screenToDipPoint({ x: physical.right, y: physical.bottom })
      if (isFinitePoint(topLeft) && isFinitePoint(bottomRight)) {
        return {
          x: topLeft.x,
          y: topLeft.y,
          width: Math.max(0, bottomRight.x - topLeft.x),
          height: Math.max(0, bottomRight.y - topLeft.y),
        }
      }
    } catch { /* Fall through to screenToDipRect when point conversion is unavailable. */ }
  }
  if (typeof screenApi.screenToDipRect === 'function') {
    try {
      const converted: unknown = screenApi.screenToDipRect(win, rect)
      if (isFiniteRect(converted)) {
        return { x: converted.x, y: converted.y, width: converted.width, height: converted.height }
      }
    } catch { /* Keep physical rect fallback when DPI conversion is unavailable. */ }
  }
  return rect
}

function readForegroundWindowInfo(selfWindow: BrowserWindow): ForegroundWindowInfo | null {
  if (customForegroundWindowProbe !== undefined) return customForegroundWindowProbe()
  if (process.env.VITEST !== undefined || process.platform !== 'win32') return null
  if (cachedWin32ForegroundProbe === undefined) {
    try {
      const koffi = loadWin32Koffi()
      const user32 = koffi.load('user32.dll')
      const getForegroundWindow = user32.func('void * __stdcall GetForegroundWindow()')
      const getWindowRect = user32.func('bool __stdcall GetWindowRect(void *hWnd, _Out_ int32_t *lpRect)') as (
        hwnd: unknown,
        rect: Int32Array,
      ) => boolean
      const isZoomed = user32.func('bool __stdcall IsZoomed(void *hWnd)') as (hwnd: unknown) => boolean
      const getWindowTextW = user32.func(
        'int __stdcall GetWindowTextW(void *hWnd, _Out_ uint16_t *lpString, int nMaxCount)',
      ) as (hwnd: unknown, buf: Uint16Array, maxCount: number) => number
      const addressFn = typeof koffi.address === 'function' ? koffi.address.bind(koffi) : undefined
      cachedWin32ForegroundProbe = (win: BrowserWindow): ForegroundWindowInfo | null => {
        const hwnd = getForegroundWindow()
        if (hwnd === null || hwnd === undefined) return null
        if (addressFn !== undefined) {
          const selfHandle = readSelfWindowHandle(win)
          if (selfHandle !== undefined && selfHandle !== 0n && addressFn(hwnd) === selfHandle) {
            return { isSelf: true, rect: { x: 0, y: 0, width: 0, height: 0 }, isZoomed: false, title: '' }
          }
        }
        const rectBuf = new Int32Array(4)
        if (!getWindowRect(hwnd, rectBuf)) return null
        const left = rectBuf[0] ?? 0
        const top = rectBuf[1] ?? 0
        const right = rectBuf[2] ?? 0
        const bottom = rectBuf[3] ?? 0
        const rect = convertPhysicalRectToDip({ left, top, right, bottom }, screen, win)
        const textBuf = new Uint16Array(256)
        const textLen = Math.max(0, Math.min(255, getWindowTextW(hwnd, textBuf, 256)))
        let title = ''
        for (let i = 0; i < textLen; i++) {
          title += String.fromCharCode(textBuf[i] ?? 0)
        }
        return {
          rect,
          isZoomed: isZoomed(hwnd),
          title,
        }
      }
    } catch {
      cachedWin32ForegroundProbe = null
    }
  }
  if (cachedWin32ForegroundProbe === null) return null
  try {
    return cachedWin32ForegroundProbe(selfWindow)
  } catch {
    return null
  }
}

function doesForegroundWindowOverlap(info: ForegroundWindowInfo | null, petBounds: Rectangle): boolean {
  if (info === null || info.isSelf === true) return false
  if (info.rect.width <= 0 || info.rect.height <= 0) return false
  const trimmedTitle = info.title.trim()
  if (trimmedTitle === '' || trimmedTitle === 'Program Manager') return false
  return info.rect.x < petBounds.x + petBounds.width
    && info.rect.x + info.rect.width > petBounds.x
    && info.rect.y < petBounds.y + petBounds.height
    && info.rect.y + info.rect.height > petBounds.y
}

function isExternalDragButtonDown(): boolean {
  if (customExternalDragProbe !== undefined) return customExternalDragProbe()
  // 单测环境默认不读取宿主机真实物理鼠标按键，确保透明边距测试确定性。
  if (process.env.VITEST !== undefined || process.platform !== 'win32') return false
  if (cachedWin32ButtonProbe === undefined) {
    try {
      const koffi = loadWin32Koffi()
      const user32 = koffi.load('user32.dll')
      const getAsyncKeyState = user32.func('short __stdcall GetAsyncKeyState(int vKey)') as (vKey: number) => number
      cachedWin32ButtonProbe = () => (getAsyncKeyState(VK_LBUTTON) & 0x8000) !== 0
    } catch (_probeErr) {
      // 非 Windows 或 koffi 不可用时保持关闭，不影响普通点击。
      cachedWin32ButtonProbe = null
    }
  }
  if (cachedWin32ButtonProbe === null) return false
  try {
    return cachedWin32ButtonProbe()
  } catch (_callErr) {
    // FFI 瞬时调用失败时回退未按下。
    return false
  }
}

interface ScheduledPointerWindow {
  readonly ownerSetInterval: typeof setInterval
  readonly isEligible: () => boolean
  readonly tick: () => void
}

const activePointerWindows = new Set<ScheduledPointerWindow>()
let sharedPointerTimer: ReturnType<typeof setInterval> | undefined
let sharedTimerSetInterval: typeof setInterval | undefined
let sharedTimerClearInterval: typeof clearInterval | undefined

function reconcileSharedPointerTimer(): void {
  const currentSetInterval = globalThis.setInterval
  const currentClearInterval = globalThis.clearInterval
  if (sharedPointerTimer !== undefined && sharedTimerSetInterval !== currentSetInterval) {
    const staleTimer = sharedPointerTimer
    const staleClear = sharedTimerClearInterval
    sharedPointerTimer = undefined
    sharedTimerSetInterval = undefined
    sharedTimerClearInterval = undefined
    if (staleClear !== undefined) {
      try { staleClear(staleTimer) } catch (_clearErr) { /* Timer belonged to a reset fake-timer clock. */ }
    }
  }
  for (const entry of [...activePointerWindows]) {
    if (entry.ownerSetInterval !== currentSetInterval || !entry.isEligible()) {
      activePointerWindows.delete(entry)
    }
  }
  if (activePointerWindows.size === 0) {
    if (sharedPointerTimer !== undefined) {
      const running = sharedPointerTimer
      const clearFn = sharedTimerClearInterval ?? currentClearInterval
      sharedPointerTimer = undefined
      sharedTimerSetInterval = undefined
      sharedTimerClearInterval = undefined
      clearFn(running)
    }
    return
  }
  if (sharedPointerTimer !== undefined) return
  sharedTimerSetInterval = currentSetInterval
  sharedTimerClearInterval = currentClearInterval
  const timer = currentSetInterval(() => {
    for (const entry of [...activePointerWindows]) {
      if (!entry.isEligible()) {
        activePointerWindows.delete(entry)
        continue
      }
      entry.tick()
      if (!entry.isEligible()) {
        activePointerWindows.delete(entry)
      }
    }
    if (activePointerWindows.size === 0) {
      reconcileSharedPointerTimer()
    }
  }, POINTER_INTERVAL_MS)
  // 不让兜底定时器单独维持事件循环；测试替身没有 unref 时保持可用。
  ;(timer as { unref?: () => void }).unref?.()
  sharedPointerTimer = timer
}

function assertBounds(bounds: Rectangle): void {
  if (![bounds.x, bounds.y, bounds.width, bounds.height].every(
    value => Number.isInteger(value) && Math.abs(value) <= 0x7fffffff,
  ) || bounds.width <= 0 || bounds.height <= 0) {
    throw new TypeError('Pet window bounds must be finite integer DIP coordinates with positive size')
  }
}

function rectsIntersect(a: Rectangle, b: Rectangle): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
}

function resolveTargetWorkArea(rect: Rectangle, probeSize?: { width: number; height: number }): Rectangle {
  const probe = probeSize === undefined
    ? rect
    : { x: rect.x, y: rect.y, width: probeSize.width, height: probeSize.height }
  const matched = screen.getDisplayMatching(probe)
  const displays = typeof screen.getAllDisplays === 'function' ? screen.getAllDisplays() : []
  if (displays.length > 1) {
    const matchedBox = (matched as { bounds?: Rectangle }).bounds ?? matched.workArea
    if (!rectsIntersect(probe, matchedBox)) {
      const cx = probe.x + probe.width / 2
      const cy = probe.y + probe.height / 2
      let nearest = displays[0]
      let bestDistSq = Infinity
      for (const display of displays) {
        const box = (display as { bounds?: Rectangle }).bounds ?? display.workArea
        const dx = Math.max(box.x - cx, 0, cx - (box.x + box.width))
        const dy = Math.max(box.y - cy, 0, cy - (box.y + box.height))
        const distSq = dx * dx + dy * dy
        if (distSq < bestDistSq) {
          bestDistSq = distSq
          nearest = display
        }
      }
      if (nearest !== undefined) {
        const nearestBox = (nearest as { bounds?: Rectangle }).bounds ?? nearest.workArea
        return screen.getDisplayMatching({
          x: Math.round(nearestBox.x + nearestBox.width / 2),
          y: Math.round(nearestBox.y + nearestBox.height / 2),
          width: 1,
          height: 1,
        }).workArea
      }
    }
  }
  return matched.workArea
}

function effectiveBounds(bounds: Rectangle, sizePercent: number | undefined, targetArea?: Rectangle): Rectangle {
  assertBounds(bounds)
  if (sizePercent === undefined) return { ...bounds }
  const area = targetArea ?? resolveTargetWorkArea(bounds)
  assertBounds(area)
  if (!Number.isFinite(sizePercent) || sizePercent < 1 || sizePercent > 100) {
    throw new TypeError('invalid pet size percent')
  }
  const percentWidth = area.width * sizePercent / 100 / (240 / 640)
  const scale = Math.min(1, area.width / bounds.width, percentWidth / bounds.width)
  return { ...bounds, width: Math.max(1, Math.round(bounds.width * scale)),
    height: Math.max(1, Math.min(area.height, Math.round(bounds.height * scale))) }
}

function constrainBounds(requested: Rectangle, sizePercent: number | undefined, home?: PetDesktopHome, targetArea?: Rectangle): Rectangle {
  const area = targetArea ?? resolveTargetWorkArea(requested)
  const bounds = effectiveBounds(requested, sizePercent, area)
  const width = Math.min(bounds.width, area.width), height = Math.min(bounds.height, area.height)
  let { x, y } = bounds
  if (home !== undefined) {
    const right = home.anchor === 'top-right' || home.anchor === 'bottom-right'
    const bottom = home.anchor === 'bottom-left' || home.anchor === 'bottom-right'
    x = right ? area.x + area.width - width - home.offsetX : area.x + home.offsetX
    y = bottom ? area.y + area.height - height - home.offsetY : area.y + home.offsetY
  }
  return {
    x: Math.max(area.x, Math.min(x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(y, area.y + area.height - height)),
    width,
    height,
  }
}

/** 透明余量可探出屏幕；屏幕内尽量容纳完整工作区，同时保证宠物锚点处于内容区。 */
function viewportFor(bounds: Rectangle, targetArea?: Rectangle): Rectangle {
  assertBounds(bounds)
  const area = targetArea ?? resolveTargetWorkArea(bounds)
  assertBounds(area)
  const width = bounds.width + VIEWPORT_HORIZONTAL_MARGIN * 2
  const height = bounds.height + VIEWPORT_VERTICAL_MARGIN * 2
  const position = (start: number, size: number, windowSize: number, areaStart: number, areaSize: number, margin: number): number => {
    const opposite = areaStart + areaSize - windowSize
    const fitted = Math.max(Math.min(areaStart, opposite), Math.min(start - margin, Math.max(areaStart, opposite)))
    return Math.max(start + size - windowSize, Math.min(fitted, start))
  }
  const viewport = {
    x: position(bounds.x, bounds.width, width, area.x, area.width, VIEWPORT_HORIZONTAL_MARGIN),
    y: position(bounds.y, bounds.height, height, area.y, area.height, VIEWPORT_VERTICAL_MARGIN),
    width,
    height,
  }
  assertBounds(viewport)
  return viewport
}

/**
 * 渲染端物理需要的逐屏几何。
 * 窗口本体是透明的，角色视频盒比窗口小；配件让渲染端按 workArea 反弹、按 bounds 判断屏缝。
 */
export function petDisplayLayout(): PetDesktopDisplay[] {
  return screen.getAllDisplays().map(display => ({
    bounds: { ...display.bounds },
    workArea: { ...display.workArea },
  }))
}

/**
 * 创建一个受限桌宠窗口；装配根负责 sender 校验和接线。
 * @param options 受信的静态桌宠文档、绝对 preload 路径及初始几何。
 * @returns 只操作本次创建窗口的生命周期句柄。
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
  if (options.displayHint !== undefined) assertBounds(options.displayHint)
  const initialArea = options.displayHint === undefined
    ? resolveTargetWorkArea(options.bounds)
    : screen.getDisplayMatching(options.displayHint).workArea
  let bounds = constrainBounds(options.bounds, sizePercent, options.home, initialArea)
  const window = new BrowserWindow({
    ...viewportFor(bounds, initialArea),
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    resizable: false,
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
  let wantsVisible = true
  let fullscreenSuppressed = false
  let windowSupervisorEnabled = options.windowSupervisor === true
  let windowSupervisorYielded = false
  const visibilityRequested = (): boolean => wantsVisible
  let loaded = false
  let inputState: PetWindowInputState = { interactive: false, dragging: false, menuOpen: false }
  // 最近一次写入原生窗口的“忽略鼠标”值；必须与 setIgnoreMouseEvents 的实参同极性，
  // 否则 applyInput(true) 会被错误地当成重复状态而跳过，窗口再也无法接收点击。
  let mouseIgnored: boolean | undefined
  let focusable = false
  const alive = (): boolean => !disposed && !window.isDestroyed()
  const WINDOW_SUPERVISOR_POLL_MS = 250
  let lastTopmostAssertMs = 0
  let lastSupervisorPollMs = 0
  const reassertTopmost = (): void => {
    if (!alive() || fullscreenSuppressed || windowSupervisorYielded) return
    // Windows 复用原件的 screen-saver 层级；macOS 保留普通悬浮层，给更高层窗口让位。
    window.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'screen-saver')
    lastTopmostAssertMs = Date.now()
  }
  const syncWindowSupervisor = (force = false): boolean => {
    if (!alive()) return false
    const canEvaluate = windowSupervisorEnabled
      && wantsVisible
      && !fullscreenSuppressed
      && window.isVisible()
      && !inputState.dragging
      && !inputState.menuOpen
      && inputState.panelOpen !== true
    if (!canEvaluate) {
      if (windowSupervisorYielded) {
        windowSupervisorYielded = false
        if (!fullscreenSuppressed && window.isVisible()) reassertTopmost()
      }
      return false
    }
    const now = Date.now()
    if (!force && now - lastSupervisorPollMs >= 0 && now - lastSupervisorPollMs < WINDOW_SUPERVISOR_POLL_MS) {
      return windowSupervisorYielded
    }
    lastSupervisorPollMs = now
    const fgInfo = readForegroundWindowInfo(window)
    const shouldYield = doesForegroundWindowOverlap(fgInfo, bounds)
    if (shouldYield) {
      if (!windowSupervisorYielded) {
        windowSupervisorYielded = true
        if (typeof window.setAlwaysOnTop === 'function') window.setAlwaysOnTop(false)
      }
      return true
    }
    if (windowSupervisorYielded) {
      windowSupervisorYielded = false
      if (!fullscreenSuppressed && window.isVisible()) reassertTopmost()
    }
    return false
  }
  reassertTopmost()
  const applyInput = (interactive: boolean): void => {
    if (!alive() || mouseIgnored === !interactive) return
    mouseIgnored = !interactive
    window.setIgnoreMouseEvents(!interactive, { forward: true })
  }
  const contains = (rectangle: Rectangle, x: number, y: number): boolean => x >= rectangle.x && x < rectangle.x + rectangle.width
    && y >= rectangle.y && y < rectangle.y + rectangle.height
  let overlayOutsideSince: number | undefined
  let overlayCancelled = false
  let externalDragStartedAt: number | undefined
  let externalDragTimedOut = false
  let lastCursorScreen: { x: number; y: number } | undefined
  let lastEmittedGaze: { nx: number; ny: number } | undefined
  const round4 = (value: number): number => Math.round(value * 10_000) / 10_000
  const emitCursorGazeIfMoved = (cursor: { x: number; y: number }): void => {
    const onGaze = options.onCursorGaze
    if (onGaze === undefined) return
    if (!Number.isFinite(cursor.x) || !Number.isFinite(cursor.y)) return
    const minimized = typeof window.isMinimized === 'function' && window.isMinimized()
    if (!wantsVisible || !window.isVisible() || inputState.dragging || minimized || fullscreenSuppressed) {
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
    const petCx = bounds.x + bounds.width / 2
    const petCy = bounds.y + bounds.height / 2
    const dx = cursor.x - petCx
    const dy = cursor.y - petCy
    const dist = Math.hypot(dx, dy)
    const refSpan = Math.max(180, Math.max(bounds.width, bounds.height) * 1.4)
    let nx = 0
    let ny = 0
    if (dist > 0.5) {
      const baseMag = Math.min(1, dist / refSpan)
      const farFalloff = dist > refSpan * 2 ? Math.max(0.38, 1 / (1 + (dist / refSpan - 2) * 0.16)) : 1
      const scale = (baseMag * farFalloff) / dist
      nx = round4(Math.max(-1, Math.min(1, dx * scale)))
      ny = round4(Math.max(-1, Math.min(1, dy * scale)))
    }
    if (
      lastEmittedGaze !== undefined
      && Math.abs(nx - lastEmittedGaze.nx) < 0.005
      && Math.abs(ny - lastEmittedGaze.ny) < 0.005
    ) {
      return
    }
    lastEmittedGaze = { nx, ny }
    onGaze({ nx, ny })
  }
  const cancelOverlay = (): void => {
    if (overlayCancelled || !inputState.menuOpen || !alive()) return
    overlayCancelled = true
    try { window.webContents.send(PET_IPC.message, { type: 'overlay-cancel' } satisfies PetDesktopMessage) } catch { /* 窗口正在关闭。 */ }
  }
  let cachedViewport: Rectangle | undefined
  let inputSyncRevision = 0
  let lastSyncedInputRevision = -1
  let lastPolledCursorX = Number.NaN
  let lastPolledCursorY = Number.NaN
  let lastPolledInMagnetZone = false
  const invalidateViewport = (): void => {
    cachedViewport = undefined
    inputSyncRevision += 1
  }
  const readCachedViewport = (): Rectangle => {
    if (cachedViewport === undefined) {
      cachedViewport = window.getContentBounds()
    }
    return cachedViewport
  }
  // 真实光标兜底既用于移动后恢复身体命中，也用于外拖磁吸接收 drop 与浮层外的透明区域穿透。
  const syncInput = (): void => {
    if (!alive()) return
    const cursor = screen.getCursorScreenPoint()
    if (
      cursor.x === lastPolledCursorX
      && cursor.y === lastPolledCursorY
      && lastSyncedInputRevision === inputSyncRevision
      && !inputState.menuOpen
      && externalDragStartedAt === undefined
      && !lastPolledInMagnetZone
    ) {
      return
    }
    const viewport = readCachedViewport()
    const localX = cursor.x - viewport.x
    const localY = cursor.y - viewport.y
    const hasRegions = inputState.body !== undefined || inputState.rects !== undefined
    const bodyHit = inputState.body === undefined
      ? cursor.x >= bounds.x + bounds.width * BODY_LEFT && cursor.x < bounds.x + bounds.width * BODY_RIGHT
        && cursor.y >= bounds.y + bounds.height * BODY_TOP && cursor.y < bounds.y + bounds.height * BODY_BOTTOM
      : contains(inputState.body, localX, localY)
    const regionHit = bodyHit || (inputState.rects?.some(rectangle => contains(rectangle, localX, localY)) ?? false)
    const baseAccepts = inputState.dragging || (hasRegions ? regionHit : inputState.interactive || inputState.menuOpen || bodyHit)

    // 外拖磁吸圈：当物理左键按住外部文件进入角色主体 +20px 范围时临时解除穿透以接收 dragenter/drop，移出/松手/超时立即恢复穿透。
    let externalDragAccepts = false
    const inMagnetZone = inputState.body !== undefined
      ? localX >= inputState.body.x - EXTERNAL_DRAG_MAGNET_MARGIN
        && localX < inputState.body.x + inputState.body.width + EXTERNAL_DRAG_MAGNET_MARGIN
        && localY >= inputState.body.y - EXTERNAL_DRAG_MAGNET_MARGIN
        && localY < inputState.body.y + inputState.body.height + EXTERNAL_DRAG_MAGNET_MARGIN
      : cursor.x >= bounds.x + bounds.width * BODY_LEFT - EXTERNAL_DRAG_MAGNET_MARGIN
        && cursor.x < bounds.x + bounds.width * BODY_RIGHT + EXTERNAL_DRAG_MAGNET_MARGIN
        && cursor.y >= bounds.y + bounds.height * BODY_TOP - EXTERNAL_DRAG_MAGNET_MARGIN
        && cursor.y < bounds.y + bounds.height * BODY_BOTTOM + EXTERNAL_DRAG_MAGNET_MARGIN
    const buttonDown = inMagnetZone && !inputState.dragging && isExternalDragButtonDown()
    lastPolledCursorX = cursor.x
    lastPolledCursorY = cursor.y
    lastSyncedInputRevision = inputSyncRevision
    lastPolledInMagnetZone = inMagnetZone
    if (!buttonDown) {
      externalDragStartedAt = undefined
      externalDragTimedOut = false
    } else if (!baseAccepts && !externalDragTimedOut) {
      const now = Date.now()
      externalDragStartedAt ??= now
      if (now - externalDragStartedAt < EXTERNAL_DRAG_LEASE_MS) {
        externalDragAccepts = true
      } else {
        externalDragTimedOut = true
      }
    }

    const acceptsInput = baseAccepts || externalDragAccepts
    applyInput(acceptsInput)
    emitCursorGazeIfMoved(cursor)

    if (!inputState.menuOpen || inputState.dragging || !window.isVisible()) {
      overlayOutsideSince = undefined
      return
    }
    // 连接间隙只保活浮层，不计入鼠标命中。旧调用未提供任何区域时仍以整个窗口为范围。
    const overlayHit = inputState.overlayRects?.some(rectangle => contains(rectangle, localX, localY)) ?? false
    const inside = hasRegions || inputState.overlayRects !== undefined
      ? regionHit || overlayHit : contains(viewport, cursor.x, cursor.y)
    if (inside) overlayOutsideSince = undefined
    else if (overlayOutsideSince === undefined) overlayOutsideSince = Date.now()
    else if (Date.now() - overlayOutsideSince >= OVERLAY_OUTSIDE_MS) cancelOverlay()
  }
  const pointerEntry: ScheduledPointerWindow = {
    ownerSetInterval: globalThis.setInterval,
    isEligible: () => alive() && wantsVisible && !fullscreenSuppressed && window.isVisible(),
    tick: () => {
      syncInput()
      const yielded = syncWindowSupervisor()
      // 置顶标志仍为 true 也不能证明窗口位于置顶带；沿用原件的低频重申策略。
      const elapsed = Date.now() - lastTopmostAssertMs
      if (
        alive()
        && visibilityRequested()
        && !fullscreenSuppressed
        && !yielded
        && window.isVisible()
        && (elapsed < 0 || elapsed >= TOPMOST_REASSERT_MS)
      ) {
        reassertTopmost()
      }
    },
  }
  const syncPointerSchedule = (): void => {
    if (pointerEntry.isEligible()) activePointerWindows.add(pointerEntry)
    else activePointerWindows.delete(pointerEntry)
    reconcileSharedPointerTimer()
  }
  const showIfReady = (): void => {
    if (alive() && loaded && wantsVisible && !window.isVisible()) {
      window.showInactive()
      syncPointerSchedule()
      // 显示后再按光标位置校正一次，隐藏期间不运行兜底。
      syncInput()
      // 部分窗口管理器在显示或输入模式更新后重排层级；此处重申不抢焦点。
      if (alive() && visibilityRequested() && window.isVisible()) reassertTopmost()
    }
  }
  const onReady = (): void => { loaded = true; showIfReady() }
  const onBlur = (): void => { cancelOverlay() }
  const preventNavigation = (event: { preventDefault(): void }): void => { event.preventDefault() }
  const petContents = window.webContents
  const onShow = (): void => {
    invalidateViewport()
    syncPointerSchedule()
  }
  const cleanup = (): void => {
    if (disposed) return
    disposed = true
    wantsVisible = false
    activePointerWindows.delete(pointerEntry)
    reconcileSharedPointerTimer()
    if (!window.isDestroyed()) {
      try {
        window.removeListener('ready-to-show', onReady)
        window.removeListener('show', onShow)
        window.removeListener('hide', syncPointerSchedule)
        window.removeListener('move', invalidateViewport)
        window.removeListener('resize', invalidateViewport)
        window.removeListener('blur', onBlur)
        window.removeListener('closed', cleanup)
      } catch { /* Window already destroyed. */ }
    }
    if (!window.isDestroyed() && (typeof petContents.isDestroyed !== 'function' || !petContents.isDestroyed())) {
      try {
        petContents.removeListener('will-navigate', preventNavigation)
        petContents.removeListener('will-frame-navigate', preventNavigation)
        petContents.removeListener('will-redirect', preventNavigation)
      } catch { /* WebContents already destroyed. */ }
    }
  }
  window.once('ready-to-show', onReady)
  window.on('show', onShow)
  window.on('hide', syncPointerSchedule)
  window.on('move', invalidateViewport)
  window.on('resize', invalidateViewport)
  window.on('blur', onBlur)
  window.once('closed', cleanup)
  petContents.on('will-navigate', preventNavigation)
  petContents.on('will-frame-navigate', preventNavigation)
  petContents.on('will-redirect', preventNavigation)
  petContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.setIgnoreMouseEvents(true, { forward: true })
  mouseIgnored = true
  const ready = window.loadURL(options.documentUrl).then(() => {
    // loadURL 完成也能显示，不依赖定时器或特定平台的 ready-to-show 时序。
    loaded = true
    showIfReady()
  }).catch((error: unknown) => {
    cleanup()
    if (!window.isDestroyed()) window.destroy()
    throw error
  })
  const applyBounds = (effective: Rectangle, targetArea?: Rectangle): boolean => {
    if (!alive()) return false
    const viewport = viewportFor(effective, targetArea)
    window.setBounds(viewport)
    // Windows 跨 DPI 移动时单次 setBounds 可能沿用旧显示器缩放比，若读回不一致则同帧重申一次。
    if (typeof window.getBounds === 'function') {
      const applied = window.getBounds()
      if (
        applied.x !== viewport.x
        || applied.y !== viewport.y
        || applied.width !== viewport.width
        || applied.height !== viewport.height
      ) {
        window.setBounds(viewport)
      }
    }
    bounds = effective
    invalidateViewport()
    syncPointerSchedule()
    syncInput()
    return true
  }
  const setBounds = (nextBounds: Rectangle): boolean => {
    if (!alive()) return false
    // 用当前实际画面尺寸匹配目标屏，避免很大的配置宽度横跨副屏而误选主屏。
    const area = resolveTargetWorkArea(nextBounds, { width: bounds.width, height: bounds.height })
    return applyBounds(effectiveBounds(nextBounds, sizePercent, area), area)
  }
  return {
    window,
    ready,
    show() {
      if (!alive()) return false
      wantsVisible = true
      showIfReady()
      syncPointerSchedule()
      return true
    },
    hide() {
      if (!alive()) return false
      wantsVisible = false
      window.hide()
      syncPointerSchedule()
      return true
    },
    close() {
      if (!alive()) return false
      window.close()
      syncPointerSchedule()
      return true
    },
    destroy() {
      if (!alive()) return false
      window.destroy()
      syncPointerSchedule()
      return true
    },
    dispose() {
      if (disposed) return
      cleanup()
      if (!window.isDestroyed()) window.destroy()
    },
    setBounds,
    configureBounds(nextBounds, nextSizePercent, home) {
      if (!alive()) return false
      const nextPercent = nextSizePercent ?? sizePercent
      const area = resolveTargetWorkArea(nextBounds, { width: bounds.width, height: bounds.height })
      const next = constrainBounds(nextBounds, nextPercent, home, area)
      sizePercent = nextPercent
      const applied = applyBounds(next, area)
      if (applied && window.isVisible()) reassertTopmost()
      return applied
    },
    getLayout() {
      return { bounds: { ...bounds }, viewport: { ...window.getContentBounds() } }
    },
    setLockScreen(locked) {
      if (!alive() || typeof locked !== 'boolean') return false
      // 锁定语义由渲染端飞行边界执行（release 时锁定所在屏）；
      // 这里不重夹窗口，避免把透明余量算成越界而打断飞行。
      syncPointerSchedule()
      syncInput()
      if (window.isVisible()) reassertTopmost()
      return true
    },
    setFullscreenSuppressed(suppressed) {
      if (!alive() || typeof suppressed !== 'boolean') return false
      if (fullscreenSuppressed === suppressed) return true
      fullscreenSuppressed = suppressed
      if (suppressed) {
        if (typeof window.setAlwaysOnTop === 'function') window.setAlwaysOnTop(false)
        syncPointerSchedule()
      } else {
        syncPointerSchedule()
        if (window.isVisible()) {
          syncInput()
          if (!syncWindowSupervisor(true)) reassertTopmost()
        }
      }
      return true
    },
    setWindowSupervisor(enabled) {
      if (!alive() || typeof enabled !== 'boolean') return false
      windowSupervisorEnabled = enabled
      if (!enabled) {
        if (windowSupervisorYielded) {
          windowSupervisorYielded = false
          if (!fullscreenSuppressed && window.isVisible()) reassertTopmost()
        }
      } else {
        syncWindowSupervisor(true)
      }
      return true
    },
    setInputState(state) {
      if (!alive()) return false
      if (![state.interactive, state.dragging, state.menuOpen].every(value => typeof value === 'boolean')
        || (state.panelOpen !== undefined && typeof state.panelOpen !== 'boolean')) {
        throw new TypeError('Pet window interaction flags must be booleans')
      }
      const wasOverlay = inputState.menuOpen
      const openedEditor = state.panelOpen === true && inputState.panelOpen !== true
      inputState = { ...state }
      inputSyncRevision += 1
      if (state.menuOpen !== wasOverlay) { overlayOutsideSince = undefined; overlayCancelled = false }
      const needsFocus = state.menuOpen || state.panelOpen === true
      if (needsFocus !== focusable) {
        focusable = needsFocus
        if (typeof window.setFocusable === 'function') window.setFocusable(needsFocus)
      }
      // 菜单和编辑面板都可获得焦点，只有菜单服从原生失焦和移出取消。
      if ((openedEditor || (state.menuOpen && !wasOverlay)) && typeof window.focus === 'function') window.focus()
      syncPointerSchedule()
      // 拖拽释放等场景会报告全假，但光标仍在身体上；按光标位置重新判定而不是直接穿透。
      syncInput()
      return true
    },
  }
}
