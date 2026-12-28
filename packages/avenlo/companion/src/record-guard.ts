/**
 * 搭子模块零依赖基础对象结构守卫叶模块（严格客户端安全）。
 * 供 `service-contracts.ts` 与 `shared.ts` 共享以彻底切断二者之间的运行时循环依赖。
 */

/**
 * 判断未知值是否为非空、非数组的键值对象。
 * @param value - 待检测的未知值。
 * @returns 值为普通键值对象时返回 `true`。
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 过滤对象中值为 `undefined` 的键，适配 `exactOptionalPropertyTypes` 严格可选属性约束。
 * @param source - 原始键值对象。
 * @returns 仅保留已定义键的新对象。
 */
export function pickDefined<T extends Record<string, unknown>>(source: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) result[key] = value
  }
  return result as { [K in keyof T]?: Exclude<T[K], undefined> }
}

/** 将本地时间戳格式化为 `YYYY-MM-DD`。 */
export function localDay(epochMs = Date.now()): string {
  const date = new Date(epochMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${String(date.getFullYear()).padStart(4, '0')}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 稳定的 FNV-1a 32 位无符号哈希，供日程模板与场景轮换复用。 */
export function fnv1aHash(text: string): number {
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

/** 解析 `HH:MM` 时钟为距当日零点的分钟数；非法时返回 `null`。 */
export function parseClockMinutes(clock: string, allow24 = false): number | null {
  const match = /^(\d{1,2}):(\d{2})$/u.exec(clock.trim())
  if (match === null) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || minutes > 59 || hours > 24) return null
  if (hours === 24 && (!allow24 || minutes !== 0)) return null
  return hours * 60 + minutes
}

/** 将距当日零点的分钟数格式化为 `HH:MM`（自动钳制到 `00:00`–`24:00`）。 */
export function formatMinutesClock(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(24 * 60, Math.round(totalMinutes)))
  const hh = Math.floor(clamped / 60)
  const mm = clamped % 60
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
}

/** 将小数小时钳制并按半小时/分钟格式输出为 `HH:MM`（支持 `00:00`–`24:00`）。 */
export function formatHalfHourClock(hour: number): string {
  const clamped = Math.max(0, Math.min(24, Math.round(hour * 2) / 2))
  return formatMinutesClock(clamped * 60)
}

/** 判断未知值是否为有效的非负 Unix 毫秒时间戳。 */
export function isTimestampMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && Number.isFinite(new Date(value).getTime())
}

/**
 * 裁剪未知值为去除首尾空白且按码点限制长度的字符串。
 * @param value - 原始输入值。
 * @param maxChars - 最大 Unicode 码点数。
 * @param fallback - 输入非字符串或为空时的默认值。
 * @returns 安全裁剪后的文本。
 */
export function clipBoundedText(value: unknown, maxChars: number, fallback = ''): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  if (!trimmed) return fallback
  return Array.from(trimmed).slice(0, maxChars).join('')
}
