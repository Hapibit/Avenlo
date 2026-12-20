/**
 * Strictly validated `https://` browser URL launcher for Tier-2 R1 `open_url` control actions.
 * Uses Win32 `shell32.dll` `ShellExecuteW` directly via `koffi` on Windows (zero `cmd.exe` /
 * `powershell.exe` subprocesses and zero shell-injection surface), with `open` / `xdg-open`
 * fallbacks on macOS / Linux.
 * @module @deepseek-ai/dsh-avenlo-observation/src/open-url-launcher
 */
import { execFile } from 'node:child_process'
import { loadWin32KoffiModule } from './cua-driver-loader.ts'
import { ObservationError } from './types.ts'
import type { ObservationActionScalar } from './types.ts'

const MAX_URL_LENGTH = 2_048
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u
const PRIVATE_IPV4_RE = /^(?:127\.|10\.|169\.254\.|192\.168\.|0\.|172\.(?:1[6-9]|2\d|3[01])\.)/u
const SW_SHOWNORMAL = 1

/** Optional dependency overrides for deterministic unit testing of {@link openHttpsUrlInDefaultBrowser}. */
export interface OpenHttpsUrlOptions {
  readonly platform?: NodeJS.Platform
  readonly launcher?: (validatedHref: string) => Promise<boolean> | boolean
}

let cachedShellExecuteW: ((href: string) => boolean) | null | undefined

function isDisallowedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/gu, '')
  if (lower.length === 0) return true
  if (lower === 'localhost' || lower === '::1' || lower === '::' || lower.endsWith('.local') || lower.endsWith('.internal')) {
    return true
  }
  if (PRIVATE_IPV4_RE.test(lower)) return true
  if (/^(?:fc|fd|fe80:)/iu.test(lower)) return true
  return false
}

/**
 * Strictly validate that `rawUrl` is a public `https://` URL without embedded credentials,
 * control characters, or loopback/private-network hosts.
 * @param rawUrl - Candidate URL string provided by the model or user.
 * @returns Parsed and validated {@link URL}.
 * @throws {ObservationError} with code `INVALID_ACTION` when unsafe or malformed.
 */
export function validateSafeHttpsUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_URL_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    throw new ObservationError('INVALID_ACTION', 'observation: open_url 需要长度不超过 2048 且不含控制字符的 https:// 网址')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch (error: unknown) {
    throw new ObservationError('INVALID_ACTION', 'observation: open_url 网址格式无效，请提供完整 https:// 链接', { cause: error })
  }
  if (parsed.protocol !== 'https:') {
    throw new ObservationError('INVALID_ACTION', `observation: open_url 仅允许安全的 https:// 协议，已拒绝 "${parsed.protocol}"`)
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new ObservationError('INVALID_ACTION', 'observation: open_url 禁止在网址中嵌入账号或密码')
  }
  if (isDisallowedHost(parsed.hostname)) {
    throw new ObservationError('INVALID_ACTION', `observation: open_url 禁止访问本机回环或内网地址 "${parsed.hostname}"`)
  }
  return parsed
}

function resolveWin32ShellExecute(): ((href: string) => boolean) | null {
  if (cachedShellExecuteW !== undefined) return cachedShellExecuteW
  const koffi = loadWin32KoffiModule()
  if (koffi === null) {
    cachedShellExecuteW = null
    return null
  }
  try {
    const shell32 = koffi.load('shell32.dll')
    const rawFn = shell32.func(
      'ShellExecuteW',
      'uintptr_t',
      ['uintptr_t', 'str16', 'str16', 'str16', 'str16', 'int'],
    )
    cachedShellExecuteW = (href: string): boolean => {
      const result = rawFn(0, 'open', href, null, null, SW_SHOWNORMAL)
      const numeric = typeof result === 'bigint' || typeof result === 'number' ? Number(result) : Number.NaN
      return Number.isFinite(numeric) && numeric > 32
    }
    return cachedShellExecuteW
  } catch (error: unknown) {
    console.warn('open-url-launcher: ShellExecuteW unavailable:', error instanceof Error ? error.message : String(error))
    cachedShellExecuteW = null
    return null
  }
}

function launchPosixExternal(cmd: 'open' | 'xdg-open', href: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = execFile(cmd, [href], { windowsHide: true }, (error) => {
      resolve(error === null)
    })
    child.unref()
  })
}

/**
 * Launch a strictly validated public `https://` URL in the user's default desktop browser.
 * Never spawns `cmd.exe` or `powershell.exe` on Windows.
 * @param rawUrl - Candidate `https://` URL.
 * @param options - Optional platform/launcher overrides for unit tests.
 * @returns Structured action receipt recording the launched URL.
 */
export async function openHttpsUrlInDefaultBrowser(
  rawUrl: string,
  options: OpenHttpsUrlOptions = {},
): Promise<Readonly<Record<string, ObservationActionScalar>>> {
  const validated = validateSafeHttpsUrl(rawUrl)
  const href = validated.toString()
  const platform = options.platform ?? process.platform

  let launched = false
  if (options.launcher !== undefined) {
    launched = await options.launcher(href)
  } else if (platform === 'win32') {
    const shellExec = resolveWin32ShellExecute()
    if (shellExec !== null) {
      launched = shellExec(href)
    } else {
      launched = await new Promise<boolean>((resolve) => {
        const child = execFile('rundll32.exe', ['url.dll,FileProtocolHandler', href], { windowsHide: true }, (error) => {
          resolve(error === null)
        })
        child.unref()
      })
    }
  } else if (platform === 'darwin') {
    launched = await launchPosixExternal('open', href)
  } else {
    launched = await launchPosixExternal('xdg-open', href)
  }

  if (!launched) {
    throw new ObservationError('BACKEND_FAILED', `observation: 无法通过系统默认浏览器打开网址 ${href}`)
  }
  return {
    performed: 'open_url',
    url: href,
    launched: true,
  }
}
