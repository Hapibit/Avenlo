// The summary ladder, pure part, ported from ThoughtDAG's ladder-core (MIT,
// Xia Chen). One plaque carries four nested texts that stay legible at every
// zoom; the canvas font shrinks as the text grows, and a level takes over
// once its text is big enough on screen.

/** Font-size tiers for labels at each graph zoom level. */
export const LEVEL_FONT = [72, 48, 30, 22] as const // canvas 空间字号，由深到浅
/** 某一级文本在屏幕上达到该像素数后接管铭牌。 */
export const HANDOFF_PX = 15
/** 向更深一级切换前额外要求的屏幕像素，避免边界来回抖动。 */
export const HANDOFF_HYST = 1.2

/** LEVEL_FONT 的下标，按字面量遍历，避免 `number` 索引在严格模式下多出 undefined。 */
const LEVELS = [0, 1, 2, 3] as const

/**
 * Pick the deepest level whose fontSize × zoom ≥ HANDOFF_PX, with 1.2px upward hysteresis.
 *
 * A deeper level must clear HANDOFF_PX + HANDOFF_HYST before it takes over;
 * the current level holds until its text falls below HANDOFF_PX − HANDOFF_HYST.
 * Non-positive zoom selects the deepest level.
 *
 * @param zoom 画布缩放（React Flow transform[2]）
 * @param previous 上一次选中的层级，首次调用传 0；滞回依赖它
 * @returns LEVEL_FONT 的下标：0 是最短文本，3 是最长文本
 */
export function pickLevel(zoom: number, previous: number): number {
  if (zoom <= 0) return LEVELS.length - 1
  let best = 0
  for (const level of LEVELS) {
    const px = LEVEL_FONT[level] * zoom
    let need = HANDOFF_PX
    if (level > previous) need += HANDOFF_HYST
    else if (level === previous) need -= HANDOFF_HYST
    if (px >= need) best = level
  }
  return best
}
