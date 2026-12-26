/**
 * Strictly validated `https://` browser URL launcher for Tier-2 R1 `open_url` control actions.
 * Uses Win32 `shell32.dll` `ShellExecuteW` directly via `koffi` on Windows (zero `cmd.exe` /
 * `powershell.exe` subprocesses and zero shell-injection surface), with `open` / `xdg-open`
 * fallbacks on macOS / Linux.
 * @module @deepseek-ai/dsh-avenlo-observation/src/open-url-launcher
 */
import { execFile } from 'node:child_process'
import { isIP } from 'node:net'
import { loadWin32KoffiModule } from './cua-driver-loader.ts'
import { ObservationError } from './types.ts'
import type { ObservationActionScalar } from './types.ts'

const MAX_URL_LENGTH = 2_048
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u
const SW_SHOWNORMAL = 1

/** Optional dependency overrides for deterministic unit testing of {@link openHttpsUrlInDefaultBrowser}. */
export interface OpenHttpsUrlOptions {
  readonly platform?: NodeJS.Platform
  readonly launcher?: (validatedHref: string) => Promise<boolean> | boolean
}

let cachedShellExecuteW: ((href: string) => boolean) | null | undefined

function isPrivateIpv4Nums(a: number, b: number): boolean {
  return (
    a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19))
  )
}

function isEmbeddedIpv4WordPrivate(hiWord: number, loWord: number): boolean {
  return isPrivateIpv4Nums((hiWord >>> 8) & 0xff, hiWord & 0xff) || (hiWord === 0 && loWord <= 1)
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  if (isIP(ip) !== 4) return null
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 0]
}

function parseIpv6Side(part: string, allowTrailingIpv4: boolean): number[] | null {
  if (!part) return []
  const tokens = part.split(':')
  const words: number[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i] ?? ''
    if (tok.includes('.')) {
      if (!allowTrailingIpv4 || i !== tokens.length - 1) return null
      const v4 = parseIpv4Octets(tok)
      if (!v4) return null
      words.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3])
      continue
    }
    if (!/^[0-9a-f]{1,4}$/iu.test(tok)) return null
    words.push(Number.parseInt(tok, 16))
  }
  return words
}

function parseIpv6Hextets(ip: string): readonly number[] | null {
  const halves = ip.split('::')
  if (halves.length > 2) return null
  if (halves.length === 1) {
    const words = parseIpv6Side(halves[0] ?? '', true)
    return words && words.length === 8 ? words : null
  }
  const left = parseIpv6Side(halves[0] ?? '', false)
  const right = parseIpv6Side(halves[1] ?? '', true)
  if (!left || !right || left.length + right.length >= 8) return null
  const zeros = Array.from<number>({ length: 8 - left.length - right.length }).fill(0)
  return [...left, ...zeros, ...right]
}

function isDisallowedIpv6(ip: string): boolean {
  const h = parseIpv6Hextets(ip)
  if (!h) return true
  const [h0 = 0, h1 = 0, h2 = 0, h3 = 0, h4 = 0, h5 = 0, h6 = 0, h7 = 0] = h
  const prefix96Zero = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0
  // ::/128, ::1/128, and all IPv4-compatible addresses in ::/96 (including ::127.0.0.1).
  if (prefix96Zero && h5 === 0) return true
  // ::ffff:0:0/96 IPv4-mapped addresses.
  if (prefix96Zero && h5 === 0xffff) return isEmbeddedIpv4WordPrivate(h6, h7)
  // ::ffff:0:0:0/96 IPv4-translated addresses (RFC 2765).
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
    return isEmbeddedIpv4WordPrivate(h6, h7)
  }
  // 64:ff9b::/96 well-known NAT64 and 64:ff9b:1::/48 local-use NAT64.
  if (h0 === 0x0064 && h1 === 0xff9b) {
    if (h2 === 0x0001) return true
    if (h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true
  }
  // 100::/64 discard-only prefix.
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true
  // 2001::/32 Teredo, 2001:10::/28 ORCHID, 2001:20::/28 ORCHIDv2, 2001:db8::/32 documentation.
  if (h0 === 0x2001) {
    if (h1 === 0x0000 || h1 === 0x0db8) return true
    if ((h1 & 0xfff0) === 0x0010 || (h1 & 0xfff0) === 0x0020) return true
  }
  // 2002::/16 6to4 prefix.
  if (h0 === 0x2002) return true
  // fc00::/7 ULA, fe80::/10 link-local, fec0::/10 site-local, ff00::/8 multicast.
  return (h0 & 0xfe00) === 0xfc00
    || (h0 & 0xffc0) === 0xfe80
    || (h0 & 0xffc0) === 0xfec0
    || (h0 & 0xff00) === 0xff00
}

function isDisallowedHost(hostname: string): boolean {
  const trimmed = hostname.trim().toLowerCase()
  const bracketed = trimmed.startsWith('[') && trimmed.endsWith(']')
  const unbracketed = bracketed ? trimmed.slice(1, -1) : trimmed
  const withoutZone = unbracketed.split('%')[0] ?? ''
  const bare = withoutZone.replace(/\.+$/u, '')
  if (bare.length === 0) return true
  if (
    bare === 'localhost'
    || bare.endsWith('.localhost')
    || bare.endsWith('.local')
    || bare.endsWith('.internal')
  ) {
    return true
  }
  const ipKind = isIP(bare)
  if (ipKind === 4) {
    const v4 = parseIpv4Octets(bare)
    return !v4 || isPrivateIpv4Nums(v4[0], v4[1])
  }
  if (ipKind === 6) return isDisallowedIpv6(bare)
  if (bracketed || bare.includes(':')) return true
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
