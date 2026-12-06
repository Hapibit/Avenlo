/** 参考 dsh-pet 的画框默认宽度和人物占画框的宽度比例。 */
export const DEFAULT_PET_SIZE_PX = 462
const DEFAULT_SIZE_PERCENT = 20
const BODY_WIDTH_RATIO = 240 / 640

/**
 * 按画框像素宽度和人物占屏宽百分比计算实际画框宽度；视口不可用时保留像素宽度。
 * @param sizePx 画框的像素上限。
 * @param sizePercent 人物宽度占屏幕宽度的百分比，缺省为 20。
 * @param viewportWidthPx 屏幕可用宽度，单位为 CSS 像素。
 * @returns 计算后的画框宽度，未取整。
 */
export function resolvePetSizePx(sizePx: number, sizePercent: number | undefined, viewportWidthPx: number): number {
  const percent = sizePercent ?? DEFAULT_SIZE_PERCENT
  if (!Number.isFinite(percent) || percent < 1 || !Number.isFinite(viewportWidthPx) || viewportWidthPx <= 0) return sizePx
  return Math.min(sizePx, viewportWidthPx * percent / 100 / BODY_WIDTH_RATIO)
}
