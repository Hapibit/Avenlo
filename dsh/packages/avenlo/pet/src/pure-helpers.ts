/** Pure, runtime-agnostic helpers shared across Host and Client pet modules (zero Node imports). */

/** Return `true` when `value` is a non-null, non-array plain object record. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Return a shallow object containing only keys whose values are not `undefined`. */
export function pickDefined<T extends Record<string, unknown>>(
  source: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) result[key] = value
  }
  return result as { [K in keyof T]?: Exclude<T[K], undefined> }
}

/** Return `true` when `value` contains any ASCII control characters (`0x00..0x1f` or `0x7f`). */
export function hasAsciiControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/** Replace ASCII control characters (`0x00`–`0x1f`, `0x7f`) with spaces for single-line display. */
export function stripAsciiControls(value: string): string {
  let out = ''
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    out += code <= 0x1f || code === 0x7f ? ' ' : ch
  }
  return out
}

/** Strip ASCII control characters, collapse whitespace runs, and trim surrounding whitespace. */
export function collapseWhitespace(value: string): string {
  return stripAsciiControls(value).replace(/\s+/gu, ' ').trim()
}
