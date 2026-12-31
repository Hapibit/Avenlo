/**
 * 纯几何多屏工作区并集裁剪、16:9 身体盒垂直偏置、视口滞回与跨屏视线计算。
 * 无 DOM/Node/Electron 运行时依赖，供主进程 `pet-window.ts` 与渲染端运动模块共享。
 */
import type { Rect } from './types.ts'

export const PET_VIDEO_ASPECT = 16 / 9
/** 16:9 视频画面内的默认身体命中区比例（与 `pet-document-layout.ts` `bodyHitRect` 对齐：200/640 × 50/360 起，240/640 × 285/360 宽高）。 */
export const BODY_HIT_INSETS = {
  left: 200 / 640,
  width: 240 / 640,
  top: 50 / 360,
  height: 285 / 360,
} as const
export const WORK_AREA_SEAM_TOLERANCE = 2
export const VIEWPORT_HORIZONTAL_MARGIN = 700
export const VIEWPORT_VERTICAL_MARGIN = 480
/** Windows fractional DPI (125%/150%/175%) rounds physical px back to DIP with ±1–3px variance. */
export const VIEWPORT_DPI_TOLERANCE = 3

export interface PetHomeConfig {
  readonly anchor: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
  readonly offsetX: number
  readonly offsetY: number
}

export interface WorkAreaDisplayLike {
  readonly bounds?: Rect
  readonly workArea: Rect
}

export interface WorkAreaScreenApi {
  getDisplayMatching(rect: Rect): WorkAreaDisplayLike
  getAllDisplays?: () => readonly WorkAreaDisplayLike[]
}

export function assertIntBounds(bounds: Rect): void {
  if (![bounds.x, bounds.y, bounds.width, bounds.height].every(
    value => Number.isInteger(value) && Math.abs(value) <= 0x7fffffff,
  ) || bounds.width <= 0 || bounds.height <= 0) {
    throw new TypeError('Pet window bounds must be finite integer DIP coordinates with positive size')
  }
}

export const rectsIntersect = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y

export const rectsEqualArea = (a: Rect, b: Rect): boolean =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height

export const rectContainsPoint = (rect: Rect, x: number, y: number): boolean =>
  x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height

/** 16:9 视频在逻辑方盒内的上下透明留白高度（DIP），与渲染端 `bodyBox().offsetY` 对齐。 */
export function bodyVerticalInset(width: number, height: number): number {
  const bodyHeight = Math.min(height, width / PET_VIDEO_ASPECT)
  return Math.max(0, Math.round((height - bodyHeight) / 2))
}

export function clampBoundsToArea(rect: Rect, area: Rect): Rect {
  const offsetY = bodyVerticalInset(rect.width, rect.height)
  const minX = area.x
  const maxX = Math.max(minX, area.x + area.width - rect.width)
  const minY = area.y - offsetY
  const maxY = Math.max(minY, area.y + area.height - rect.height + offsetY)
  return {
    x: Math.max(minX, Math.min(rect.x, maxX)),
    y: Math.max(minY, Math.min(rect.y, maxY)),
    width: rect.width,
    height: rect.height,
  }
}

export function collectActiveWorkAreas(
  screenApi: Pick<WorkAreaScreenApi, 'getAllDisplays'>,
  fallbackArea: Rect,
): Rect[] {
  const raw = typeof screenApi.getAllDisplays === 'function' ? screenApi.getAllDisplays() : []
  const areas: Rect[] = []
  for (const display of raw) {
    const area = display.workArea
    if (area.width > 0 && area.height > 0) areas.push(area)
  }
  if (areas.length === 0) return [fallbackArea]
  if (!areas.some(area => rectsEqualArea(area, fallbackArea))) areas.push(fallbackArea)
  return areas
}

export function buildWorkAreaUnionRects(areas: readonly Rect[], width: number, bodyHeight: number): Rect[] {
  const valid = areas.filter(area => area.width > 0 && area.height > 0)
  if (valid.length <= 1) return valid
  const rects: Rect[] = [...valid]

  const byX = [...valid].sort((a, b) => a.x - b.x)
  for (let i = 0; i < byX.length; i += 1) {
    const first = byX[i]
    if (first === undefined) continue
    const left = first.x
    let right = first.x + first.width
    let top = first.y
    let bottom = first.y + first.height
    for (let j = i + 1; j < byX.length; j += 1) {
      const next = byX[j]
      if (next === undefined) continue
      if (next.x > right + WORK_AREA_SEAM_TOLERANCE) break
      if (next.x + next.width <= right) continue
      const nextTop = Math.max(top, next.y)
      const nextBottom = Math.min(bottom, next.y + next.height)
      if (nextBottom - nextTop < bodyHeight) continue
      right = next.x + next.width
      top = nextTop
      bottom = nextBottom
      rects.push({ x: left, y: top, width: right - left, height: bottom - top })
    }
  }

  const byY = [...valid].sort((a, b) => a.y - b.y)
  for (let i = 0; i < byY.length; i += 1) {
    const first = byY[i]
    if (first === undefined) continue
    const top = first.y
    let bottom = first.y + first.height
    let left = first.x
    let right = first.x + first.width
    for (let j = i + 1; j < byY.length; j += 1) {
      const next = byY[j]
      if (next === undefined) continue
      if (next.y > bottom + WORK_AREA_SEAM_TOLERANCE) break
      if (next.y + next.height <= bottom) continue
      const nextLeft = Math.max(left, next.x)
      const nextRight = Math.min(right, next.x + next.width)
      if (nextRight - nextLeft < width) continue
      bottom = next.y + next.height
      left = nextLeft
      right = nextRight
      rects.push({ x: left, y: top, width: right - left, height: bottom - top })
    }
  }
  return rects
}

export function clampBoundsToWorkAreaUnion(
  rect: Rect,
  areas: readonly Rect[],
  fallbackArea: Rect,
): { bounds: Rect; area: Rect } {
  const offsetY = bodyVerticalInset(rect.width, rect.height)
  const bodyHeight = Math.max(1, rect.height - offsetY * 2)
  const candidates = buildWorkAreaUnionRects(areas, rect.width, bodyHeight)
  const initialCandidate = candidates[0] ?? fallbackArea
  let bestBounds = clampBoundsToArea(rect, initialCandidate)
  let bestDistSq = (bestBounds.x - rect.x) ** 2 + (bestBounds.y - rect.y) ** 2
  for (let i = 1; i < candidates.length && bestDistSq > 0; i += 1) {
    const candidate = candidates[i]
    if (candidate === undefined) continue
    const clamped = clampBoundsToArea(rect, candidate)
    const distSq = (clamped.x - rect.x) ** 2 + (clamped.y - rect.y) ** 2
    if (distSq < bestDistSq) {
      bestBounds = clamped
      bestDistSq = distSq
    }
  }
  const cx = bestBounds.x + bestBounds.width / 2
  const cy = bestBounds.y + offsetY + bodyHeight / 2
  let ownerArea = areas[0] ?? fallbackArea
  let ownerDistSq = Infinity
  for (const area of areas) {
    const dx = Math.max(area.x - cx, 0, cx - (area.x + area.width))
    const dy = Math.max(area.y - cy, 0, cy - (area.y + area.height))
    const distSq = dx * dx + dy * dy
    if (distSq < ownerDistSq) {
      ownerDistSq = distSq
      ownerArea = area
    }
  }
  return { bounds: bestBounds, area: ownerArea }
}

export function resolveTargetWorkArea(
  rect: Rect,
  screenApi: WorkAreaScreenApi,
  probeSize?: { width: number; height: number },
): Rect {
  const probeWidth = probeSize === undefined ? rect.width : probeSize.width
  const probeHeight = probeSize === undefined ? rect.height : probeSize.height
  const offsetY = bodyVerticalInset(probeWidth, probeHeight)
  const probe: Rect = {
    x: rect.x,
    y: rect.y + offsetY,
    width: probeWidth,
    height: Math.max(1, probeHeight - offsetY * 2),
  }
  const matched = screenApi.getDisplayMatching(probe)
  const matchedBox = matched.bounds ?? matched.workArea
  if (!rectsIntersect(probe, matchedBox)) {
    const displays = typeof screenApi.getAllDisplays === 'function' ? screenApi.getAllDisplays() : []
    if (displays.length > 1) {
      const cx = probe.x + probe.width / 2
      const cy = probe.y + probe.height / 2
      let nearest = displays[0]
      let bestDistSq = Infinity
      for (const display of displays) {
        const box = display.bounds ?? display.workArea
        const dx = Math.max(box.x - cx, 0, cx - (box.x + box.width))
        const dy = Math.max(box.y - cy, 0, cy - (box.y + box.height))
        const distSq = dx * dx + dy * dy
        if (distSq < bestDistSq) {
          bestDistSq = distSq
          nearest = display
        }
      }
      if (nearest !== undefined) {
        const box = nearest.bounds ?? nearest.workArea
        return screenApi.getDisplayMatching({
          x: Math.round(box.x + box.width / 2),
          y: Math.round(box.y + box.height / 2),
          width: 1,
          height: 1,
        }).workArea
      }
    }
  }
  return matched.workArea
}

export function computeEffectiveBounds(
  bounds: Rect,
  sizePercent: number | undefined,
  screenApi: WorkAreaScreenApi,
  targetArea?: Rect,
): Rect {
  assertIntBounds(bounds)
  if (sizePercent === undefined) return { ...bounds }
  const area = targetArea ?? resolveTargetWorkArea(bounds, screenApi)
  assertIntBounds(area)
  if (!Number.isFinite(sizePercent) || sizePercent < 1 || sizePercent > 100) {
    throw new TypeError('invalid pet size percent')
  }
  const percentWidth = area.width * sizePercent / 100 / (240 / 640)
  const scale = Math.min(1, area.width / bounds.width, percentWidth / bounds.width)
  return {
    ...bounds,
    width: Math.max(1, Math.round(bounds.width * scale)),
    height: Math.max(1, Math.min(area.height, Math.round(bounds.height * scale))),
  }
}

export function constrainPetBounds(
  requested: Rect,
  sizePercent: number | undefined,
  home: PetHomeConfig | undefined,
  screenApi: WorkAreaScreenApi,
  targetArea?: Rect,
): Rect {
  const area = targetArea ?? resolveTargetWorkArea(requested, screenApi)
  const bounds = computeEffectiveBounds(requested, sizePercent, screenApi, area)
  const width = Math.min(bounds.width, area.width)
  const height = Math.min(bounds.height, area.height)
  let { x, y } = bounds
  if (home !== undefined) {
    const right = home.anchor === 'top-right' || home.anchor === 'bottom-right'
    const bottom = home.anchor === 'bottom-left' || home.anchor === 'bottom-right'
    x = right ? area.x + area.width - width - home.offsetX : area.x + home.offsetX
    y = bottom ? area.y + area.height - height - home.offsetY : area.y + home.offsetY
  }
  return clampBoundsToArea({ x, y, width, height }, area)
}

export function viewportSizeForBounds(bounds: Rect, area: Rect): { width: number; height: number } {
  return {
    width: Math.min(bounds.width + VIEWPORT_HORIZONTAL_MARGIN * 2, Math.max(area.width, bounds.width)),
    height: Math.min(bounds.height + VIEWPORT_VERTICAL_MARGIN * 2, Math.max(area.height, bounds.height)),
  }
}

/** 透明余量贴合目标工作区且不超出显示器尺寸，按身体盒垂直偏置对齐任务栏/顶边，避免无谓全屏平移。 */
export function computeViewportForBounds(
  bounds: Rect,
  screenApi: WorkAreaScreenApi,
  targetArea?: Rect,
): Rect {
  assertIntBounds(bounds)
  const area = targetArea ?? resolveTargetWorkArea(bounds, screenApi)
  assertIntBounds(area)
  const { width, height } = viewportSizeForBounds(bounds, area)
  const offsetY = bodyVerticalInset(bounds.width, bounds.height)
  const bodyTop = bounds.y + offsetY
  const bodyHeight = Math.max(1, bounds.height - offsetY * 2)
  const position = (start: number, size: number, windowSize: number, areaStart: number, areaSize: number, margin: number): number => {
    const opposite = areaStart + areaSize - windowSize
    const fitted = Math.max(Math.min(areaStart, opposite), Math.min(start - margin, Math.max(areaStart, opposite)))
    return Math.max(start + size - windowSize, Math.min(fitted, start))
  }
  const viewport = {
    x: position(bounds.x, bounds.width, width, area.x, area.width, VIEWPORT_HORIZONTAL_MARGIN),
    y: position(bodyTop, bodyHeight, height, area.y, area.height, VIEWPORT_VERTICAL_MARGIN),
    width,
    height,
  }
  assertIntBounds(viewport)
  return viewport
}

export function evaluateViewportKeep(
  currentViewport: Rect,
  effective: Rect,
  area: Rect,
  lastViewportTarget: { width: number; height: number },
  allowHysteresis: boolean,
): { keepViewport: boolean; sameSize: boolean } {
  const expectedSize = viewportSizeForBounds(effective, area)
  const sizeTolerance = expectedSize.width === lastViewportTarget.width && expectedSize.height === lastViewportTarget.height
    ? VIEWPORT_DPI_TOLERANCE : 0
  const sameSize = Math.abs(currentViewport.width - expectedSize.width) <= sizeTolerance
    && Math.abs(currentViewport.height - expectedSize.height) <= sizeTolerance
  const offsetY = bodyVerticalInset(effective.width, effective.height)
  const bodyTop = effective.y + offsetY
  const bodyBottom = effective.y + effective.height - offsetY
  const padX = Math.min(48, Math.max(0, Math.floor((currentViewport.width - effective.width) / 4)))
  const padY = Math.min(48, Math.max(0, Math.floor((currentViewport.height - Math.max(1, bodyBottom - bodyTop)) / 4)))
  const leftPad = currentViewport.x > area.x + VIEWPORT_DPI_TOLERANCE ? padX : 0
  const rightPad = currentViewport.x + currentViewport.width < area.x + area.width - VIEWPORT_DPI_TOLERANCE ? padX : 0
  const topPad = currentViewport.y > area.y + VIEWPORT_DPI_TOLERANCE ? padY : 0
  const bottomPad = currentViewport.y + currentViewport.height < area.y + area.height - VIEWPORT_DPI_TOLERANCE ? padY : 0
  const keepViewport = allowHysteresis && sameSize
    && effective.x >= currentViewport.x + leftPad
    && effective.x + effective.width <= currentViewport.x + currentViewport.width - rightPad
    && bodyTop >= currentViewport.y + topPad
    && bodyBottom <= currentViewport.y + currentViewport.height - bottomPad
  return { keepViewport, sameSize }
}

const round4 = (value: number): number => Math.round(value * 10_000) / 10_000

export function computeCursorGaze(cursor: { x: number; y: number }, bounds: Rect): { nx: number; ny: number } {
  const dx = cursor.x - (bounds.x + bounds.width / 2)
  const dy = cursor.y - (bounds.y + bounds.height / 2)
  const dist = Math.hypot(dx, dy)
  const refSpan = Math.max(180, Math.max(bounds.width, bounds.height) * 1.4)
  if (dist <= 0.5) return { nx: 0, ny: 0 }
  const baseMag = Math.min(1, dist / refSpan)
  const farFalloff = dist > refSpan * 2 ? Math.max(0.38, 1 / (1 + (dist / refSpan - 2) * 0.16)) : 1
  const scale = (baseMag * farFalloff) / dist
  return {
    nx: round4(Math.max(-1, Math.min(1, dx * scale))),
    ny: round4(Math.max(-1, Math.min(1, dy * scale))),
  }
}
