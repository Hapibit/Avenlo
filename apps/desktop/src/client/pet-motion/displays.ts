/**
 * 多显示器几何：把「桌面」建模为工作区矩形的并集，而不是它们的外接矩形。
 * 摆放不规则时会留下大片不属于任何屏的空洞（实测右倒 T 型双屏近四分之一面积），
 * 以外接矩形为边界会把宠物放进用户看不见的地方。
 * 坐标系由调用方决定，本文件不假定原点在 0；浏览器半侧 overlay 只有一块屏，退化为单矩形。
 * @module dsh-pet/src/shared/displays
 */
import type { Rect } from './types.ts'

/** 矩形右缘（不含）。 */
export const rectRight = (r: Rect): number => r.x + r.width
/** 矩形下缘（不含）。 */
export const rectBottom = (r: Rect): number => r.y + r.height

/** 点是否落在矩形内（右/下缘不含）：相邻两屏缝隙为 0 时，点归左/上那块。 */
export const pointInRect = (r: Rect, x: number, y: number): boolean =>
  x >= r.x && x < rectRight(r) && y >= r.y && y < rectBottom(r)

/** 点被哪块屏覆盖；无则 null。重叠时取列表中第一块（与 Chromium「先发现者优先」一致）。 */
export const rectAtPoint = (rects: Rect[], x: number, y: number): Rect | null => {
  for (const r of rects) if (pointInRect(r, x, y)) return r
  return null
}

/** 同 rectAtPoint，返回下标（−1 = 无覆盖）；抛掷要用下标记住当前所在屏。 */
export const indexAtPoint = (rects: Rect[], x: number, y: number): number => rects.findIndex(rect => pointInRect(rect, x, y))

/** 点到矩形的最短距离平方（点在矩形内为 0）。 */
export const distToRectSq = (r: Rect, x: number, y: number): number => {
  const dx = Math.max(r.x - x, 0, x - rectRight(r))
  const dy = Math.max(r.y - y, 0, y - rectBottom(r))
  return dx * dx + dy * dy
}

/** 离点最近的屏下标；空列表返回 −1。用于宠物落在空洞或屏幕被拔掉后归位。 */
export const nearestIndex = (rects: Rect[], x: number, y: number): number => {
  let best = -1
  let bestD = Infinity
  for (const [i, rect] of rects.entries()) {
    const d = distToRectSq(rect, x, y)
    if (d < bestD) {
      bestD = d
      best = i
    }
  }
  return best
}

/** 把点夹进指定矩形（右/下缘留 1px，保证结果仍满足 pointInRect）。 */
export const clampPointInRect = (r: Rect, x: number, y: number): { x: number; y: number } => ({
  x: Math.min(Math.max(x, r.x), rectRight(r) - 1),
  y: Math.min(Math.max(y, r.y), rectBottom(r) - 1),
})

/** 并集面积（各屏不重叠时等于面积和；重叠会重复计，仅作诊断）。 */
export const regionArea = (rects: Rect[]): number => rects.reduce((s, r) => s + r.width * r.height, 0)
