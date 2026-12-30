/**
 * Avenlo 跨包共享的纯类型守卫与边界安全工具（零外部依赖）。
 */

const WINDOWS_DEVICE_PREFIX_RE = /^(?:[\\/]{2}[?.][\\/]|[\\/][?]{2}[\\/]|\\[?][\\/])/u

/**
 * 判断未知值是否为非空、非数组的普通键值对象。
 * @param value - 待检测的未知值。
 * @returns 值为普通键值对象时返回 `true`。
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 按最大 UTF-16 码元长度安全截断字符串，绝不在高低代理对之间劈裂产生孤立代理码元。
 * @param value - 原始输入字符串。
 * @param maxCodeUnits - 允许保留的最大 UTF-16 码元数（`NaN` 或非正数返回空串）。
 * @returns 截断后保证 UTF-16 良构的字符串。
 */
export function sliceUtf16Safe(value: string, maxCodeUnits: number): string {
  if (!Number.isFinite(maxCodeUnits)) {
    return maxCodeUnits === Number.POSITIVE_INFINITY ? value : ''
  }
  const limit = Math.trunc(maxCodeUnits)
  if (limit <= 0) return ''
  if (value.length <= limit) return value
  let end = limit
  const lastCode = value.charCodeAt(end - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1
  }
  return value.slice(0, end)
}

/**
 * 判断路径是否以被禁用的 Windows NT/Win32 设备前缀开头（拦截 `\??\`、`/??/`、`\\?\`、`\\.\` 与 `\?\`）。
 * @param rawPath - 待检查的路径字符串。
 * @returns 命中任一被禁用设备前缀时返回 `true`。
 */
export function hasBlockedWindowsDevicePrefix(rawPath: string): boolean {
  return WINDOWS_DEVICE_PREFIX_RE.test(rawPath.trimStart())
}
