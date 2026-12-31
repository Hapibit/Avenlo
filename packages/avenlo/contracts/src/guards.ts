/**
 * Avenlo 跨包共享的纯类型守卫与边界安全工具（零外部依赖）。
 */

const WINDOWS_DEVICE_PREFIX_RE = /^(?:[\\/]{2}[?.][\\/]|[\\/]{1,2}[?]{2}[\\/]|\\[?][\\/])/u
const WINDOWS_DRIVE_PREFIX_RE = /^[a-zA-Z]:/u
const URI_SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u
const DEFAULT_STUDY_PATH_MAX_CHARS = 240

function hasControlCharOrLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
      continue
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true
  }
  return false
}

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

/**
 * 校验学习/资料相对路径安全性：阻断空路径、控制字符（含 NUL）、孤立 UTF-16 代理、超长路径、
 * Windows NT/Win32 设备前缀、前导斜杠、盘符、URI scheme 与 `..` 穿越段。
 * @param rawPath - 待校验路径字符串。
 * @param maxChars - 允许的最大 UTF-16 码元长度（默认 `240`；超长直接拒绝，不截断）。
 * @returns 属于安全工作区相对路径时返回 `true`。
 */
export function isSafeRelativeStudyPath(rawPath: string, maxChars: number = DEFAULT_STUDY_PATH_MAX_CHARS): boolean {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0 || trimmed.length > maxChars || hasControlCharOrLoneSurrogate(rawPath)) return false
  if (hasBlockedWindowsDevicePrefix(trimmed)) return false
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return false
  if (WINDOWS_DRIVE_PREFIX_RE.test(trimmed) || URI_SCHEME_PREFIX_RE.test(trimmed)) return false
  return trimmed.split(/[\\/]+/u).every(segment => segment !== '..')
}
