/** Win32 PowerShell script builders, key/coordinate normalizers, and output JSON parsers for desktop observation. */
import type { ScreenScope } from './screen-target.ts'
import { ObservationError } from './types.ts'
import type {
  CaptureGeometry,
  HotkeyVirtualKey,
  ObservedWindow,
  RawForegroundSenseSample,
  RawWatchThumbnailSample,
  UiElementNode,
  UiTreeSnapshot,
} from './types.ts'

/** Default maximum number of visible windows returned per enumeration. */
export const DEFAULT_WINDOW_LIMIT = 30
/** Default timeout in milliseconds for Windows PowerShell PNG screenshot capture. */
export const DEFAULT_SCREENSHOT_TIMEOUT_MS = 8000
/** Default maximum pixel width or height used for standard-detail screenshots. */
export const DEFAULT_STANDARD_SCREENSHOT_DIMENSION = 1568
/** Maximum pixel width or height allowed for captured PNG screenshots before proportional downscaling. */
export const MAX_SCREENSHOT_DIMENSION = 4096
/** Maximum PNG byte size accepted from local screenshot capture (10 MiB). */
export const MAX_SCREENSHOT_PNG_BYTES = 10 * 1024 * 1024
/** Hard ceiling on UI Automation elements returned per snapshot. */
export const MAX_UI_TREE_ELEMENTS = 60
/** Hard ceiling on UI Automation nodes visited per BFS walk. */
export const MAX_UI_TREE_VISITED = 400
/** Maximum BFS depth walked from the consented window handle. */
export const MAX_UI_TREE_DEPTH = 6
/** Hard STA thread join timeout in milliseconds isolating UI Automation hangs. */
export const UI_TREE_TIMEOUT_MS = 2500

const MAX_RAW_SCREENSHOT_PIXELS = 64 * 1024 * 1024
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const

/**
 * Narrow an unknown value to a non-null, non-array plain object record.
 * @param value - Candidate decoded JSON value.
 * @returns `true` when `value` is a key-value object.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasPngSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_MAGIC.length) return false
  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) return false
  }
  return true
}

const SEND_KEY_MODIFIERS = new Map<string, string>([
  ['ctrl', '^'],
  ['control', '^'],
  ['alt', '%'],
  ['shift', '+'],
])

const SEND_KEY_NAMED = new Map<string, string>([
  ['enter', '{ENTER}'],
  ['return', '{ENTER}'],
  ['esc', '{ESC}'],
  ['escape', '{ESC}'],
  ['tab', '{TAB}'],
  ['backspace', '{BACKSPACE}'],
  ['bksp', '{BACKSPACE}'],
  ['bs', '{BACKSPACE}'],
  ['space', ' '],
  ['spacebar', ' '],
  ['delete', '{DELETE}'],
  ['del', '{DELETE}'],
  ['insert', '{INSERT}'],
  ['ins', '{INSERT}'],
  ['home', '{HOME}'],
  ['end', '{END}'],
  ['pageup', '{PGUP}'],
  ['pgup', '{PGUP}'],
  ['pagedown', '{PGDN}'],
  ['pgdn', '{PGDN}'],
  ['up', '{UP}'],
  ['arrowup', '{UP}'],
  ['down', '{DOWN}'],
  ['arrowdown', '{DOWN}'],
  ['left', '{LEFT}'],
  ['arrowleft', '{LEFT}'],
  ['right', '{RIGHT}'],
  ['arrowright', '{RIGHT}'],
  ['capslock', '{CAPSLOCK}'],
  ['numlock', '{NUMLOCK}'],
  ['scrolllock', '{SCROLLLOCK}'],
  ['printscreen', '{PRTSC}'],
  ['prtsc', '{PRTSC}'],
  ['help', '{HELP}'],
])

/**
 * Translate human-readable key names and `+`-separated chords (for example `'Enter'` or `'Ctrl+S'`)
 * into Windows Forms `SendKeys` syntax while preserving already-braced `SendKeys` tokens.
 * @param key - Raw key label or chord supplied by `avenlo_observe_act`.
 * @returns Normalized string accepted by `System.Windows.Forms.SendKeys.SendWait`.
 */
const MAX_SEND_KEY_REPEAT = 10

function validateBracedSendKey(braced: string): string {
  const inner = braced.slice(1, -1).trim()
  if (inner.length === 0) {
    throw new ObservationError('INVALID_ACTION', 'observation: SendKeys 花括号按键序列不能为空')
  }
  const parts = inner.split(/\s+/u)
  if (parts.length === 1) {
    return `{${parts[0]}}`
  }
  if (parts.length !== 2 || !/^[+-]?\d+$/u.test(parts[1] ?? '')) {
    throw new ObservationError('INVALID_ACTION', `observation: SendKeys 按键序列格式无效 "${braced}"`)
  }
  const repeat = Number(parts[1])
  if (!Number.isSafeInteger(repeat) || repeat < 1 || repeat > MAX_SEND_KEY_REPEAT) {
    throw new ObservationError(
      'INVALID_ACTION',
      `observation: SendKeys 按键重复次数必须在 1..${String(MAX_SEND_KEY_REPEAT)} 之间，收到 ${String(parts[1])}`,
    )
  }
  return `{${parts[0]} ${String(repeat)}}`
}

/**
 * Normalize a human-readable key or chord string into a validated Windows `SendKeys` sequence.
 * Rejects unsupported control characters, unknown named keys, or out-of-range repeat counts.
 * @param key - Raw key name or modifier chord (e.g. `'Enter'`, `'Ctrl+S'`, `'{TAB 2}'`).
 * @returns Escaped `SendKeys` expression safe to pass to Win32 key dispatch.
 */
export function normalizeWindowsSendKey(key: string): string {
  if (key === ' ') return ' '
  const trimmed = key.trim()
  if (trimmed.length === 0) return ''
  const topBracedMatch = /^([+^%]*)(\{[^}]+\})$/u.exec(trimmed)
  if (topBracedMatch !== null) {
    const [, modPrefix = '', braced = ''] = topBracedMatch
    return `${modPrefix}${validateBracedSendKey(braced)}`
  }
  let remaining = trimmed
  let prefix = ''
  while (true) {
    const plusIdx = remaining.indexOf('+')
    if (plusIdx <= 0) break
    const candidate = remaining.slice(0, plusIdx).trim().toLowerCase()
    const mod = SEND_KEY_MODIFIERS.get(candidate)
    if (mod === undefined) break
    prefix += mod
    remaining = remaining.slice(plusIdx + 1).trim()
  }
  if (remaining.length === 0) return ''
  if (/^\{[^}]+\}$/u.test(remaining)) {
    return `${prefix}${validateBracedSendKey(remaining)}`
  }
  const lower = remaining.toLowerCase()
  const named = SEND_KEY_NAMED.get(lower)
  if (named !== undefined) {
    return `${prefix}${named}`
  }
  const fnMatch = /^f([1-9]|1[0-6])$/u.exec(lower)
  if (fnMatch !== null) {
    return `${prefix}{F${fnMatch[1]}}`
  }
  if (/^[+^%~(){}[\]]$/u.test(remaining)) {
    return `${prefix}{${remaining}}`
  }
  const normalized = prefix.length > 0 && /^[A-Z]$/u.test(remaining)
    ? remaining.toLowerCase()
    : remaining.replace(/[+^%~(){}[\]]/gu, ch => `{${ch}}`)
  return `${prefix}${normalized}`
}

const HOTKEY_NAMED_VKS = new Map<string, HotkeyVirtualKey>([
  ['ctrl', { vk: 0x11, extended: false }],
  ['control', { vk: 0x11, extended: false }],
  ['lctrl', { vk: 0x11, extended: false }],
  ['rctrl', { vk: 0xa3, extended: true }],
  ['shift', { vk: 0x10, extended: false }],
  ['lshift', { vk: 0x10, extended: false }],
  ['rshift', { vk: 0xa1, extended: false }],
  ['alt', { vk: 0x12, extended: false }],
  ['menu', { vk: 0x12, extended: false }],
  ['option', { vk: 0x12, extended: false }],
  ['lalt', { vk: 0x12, extended: false }],
  ['ralt', { vk: 0xa5, extended: true }],
  ['win', { vk: 0x5b, extended: true }],
  ['windows', { vk: 0x5b, extended: true }],
  ['meta', { vk: 0x5b, extended: true }],
  ['super', { vk: 0x5b, extended: true }],
  ['cmd', { vk: 0x5b, extended: true }],
  ['lwin', { vk: 0x5b, extended: true }],
  ['rwin', { vk: 0x5c, extended: true }],
  ['enter', { vk: 0x0d, extended: false }],
  ['return', { vk: 0x0d, extended: false }],
  ['tab', { vk: 0x09, extended: false }],
  ['esc', { vk: 0x1b, extended: false }],
  ['escape', { vk: 0x1b, extended: false }],
  ['space', { vk: 0x20, extended: false }],
  ['spacebar', { vk: 0x20, extended: false }],
  ['backspace', { vk: 0x08, extended: false }],
  ['bksp', { vk: 0x08, extended: false }],
  ['bs', { vk: 0x08, extended: false }],
  ['insert', { vk: 0x2d, extended: true }],
  ['ins', { vk: 0x2d, extended: true }],
  ['delete', { vk: 0x2e, extended: true }],
  ['del', { vk: 0x2e, extended: true }],
  ['home', { vk: 0x24, extended: true }],
  ['end', { vk: 0x23, extended: true }],
  ['pgup', { vk: 0x21, extended: true }],
  ['pageup', { vk: 0x21, extended: true }],
  ['pgdn', { vk: 0x22, extended: true }],
  ['pagedown', { vk: 0x22, extended: true }],
  ['left', { vk: 0x25, extended: true }],
  ['arrowleft', { vk: 0x25, extended: true }],
  ['up', { vk: 0x26, extended: true }],
  ['arrowup', { vk: 0x26, extended: true }],
  ['right', { vk: 0x27, extended: true }],
  ['arrowright', { vk: 0x27, extended: true }],
  ['down', { vk: 0x28, extended: true }],
  ['arrowdown', { vk: 0x28, extended: true }],
  ['plus', { vk: 0xbb, extended: false }],
  ['=', { vk: 0xbb, extended: false }],
  ['+', { vk: 0xbb, extended: false }],
  ['minus', { vk: 0xbd, extended: false }],
  ['-', { vk: 0xbd, extended: false }],
  [',', { vk: 0xbc, extended: false }],
  ['.', { vk: 0xbe, extended: false }],
  ['/', { vk: 0xbf, extended: false }],
  [';', { vk: 0xba, extended: false }],
  ["'", { vk: 0xde, extended: false }],
  ['[', { vk: 0xdb, extended: false }],
  [']', { vk: 0xdd, extended: false }],
  ['\\', { vk: 0xdc, extended: false }],
  ['`', { vk: 0xc0, extended: false }],
])

const SINGLE_PRESS_ALLOWED_BRACED = new Set<string>([
  'ENTER', 'ESC', 'TAB', 'BACKSPACE', 'BS', 'BKSP', 'DELETE', 'DEL', 'INSERT', 'INS',
  'HOME', 'END', 'PGUP', 'PGDN', 'UP', 'DOWN', 'LEFT', 'RIGHT',
  'CAPSLOCK', 'NUMLOCK', 'SCROLLLOCK', 'PRTSC', 'HELP',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8',
  'F9', 'F10', 'F11', 'F12', 'F13', 'F14', 'F15', 'F16',
  '+', '^', '%', '~', '(', ')', '{', '}', '[', ']',
])

const FORBIDDEN_SINGLE_PRESS_NAMES = new Set<string>([
  'win', 'windows', 'meta', 'super', 'cmd', 'lwin', 'rwin',
  'ctrl', 'control', 'lctrl', 'rctrl', 'alt', 'menu', 'option', 'lalt', 'ralt', 'shift', 'lshift', 'rshift',
])

/**
 * Strictly validate and normalize a single-key input for `press_key` into Windows `SendKeys` syntax.
 * Rejects modifier chords (such as `Ctrl+S`, `Alt+Tab`, `^{TAB}`, `%{F4}`), arbitrary multi-character text,
 * system shell/Win keys, unknown key names, and out-of-range brace repeat counts.
 * @param key - Raw single key label supplied by `avenlo_observe_act(action="press_key")`.
 * @returns Escaped single-key `SendKeys` expression safe for Win32 key dispatch.
 */
export function normalizeSinglePressKey(key: string): string {
  if (key === ' ') return ' '
  const trimmed = key.trim()
  if (trimmed.length === 0) {
    throw new ObservationError('INVALID_ACTION', 'observation: press_key 动作必须提供非空单键名称')
  }
  if (/[\p{Cc}]/u.test(trimmed)) {
    throw new ObservationError('INVALID_ACTION', 'observation: press_key 不能包含控制字符')
  }
  const lower = trimmed.toLowerCase()
  if (FORBIDDEN_SINGLE_PRESS_NAMES.has(lower)) {
    throw new ObservationError('INVALID_ACTION', `observation: press_key 不允许单独发送修饰键或系统键 "${trimmed}"`)
  }
  if (/^\{[^}]+\}$/u.test(trimmed)) {
    const validated = validateBracedSendKey(trimmed)
    const tokenName = validated.slice(1, -1).split(/\s+/u)[0]?.toUpperCase() ?? ''
    if (!SINGLE_PRESS_ALLOWED_BRACED.has(tokenName)) {
      throw new ObservationError('INVALID_ACTION', `observation: press_key 不支持的花括号按键 "${trimmed}"`)
    }
    return validated
  }
  if (/^[+^%~].+/u.test(trimmed)) {
    throw new ObservationError('INVALID_ACTION', `observation: press_key 禁止使用 SendKeys 修饰符组合 "${trimmed}"`)
  }
  if (trimmed.length > 1 && trimmed.includes('+')) {
    throw new ObservationError('INVALID_ACTION', `observation: press_key 仅支持单键，组合键请使用 hotkey（收到 "${trimmed}"）`)
  }
  const named = SEND_KEY_NAMED.get(lower)
  if (named !== undefined) {
    return named
  }
  const fnMatch = /^f([1-9]|1[0-6])$/u.exec(lower)
  if (fnMatch !== null) {
    return `{F${fnMatch[1]}}`
  }
  const codepoints = Array.from(trimmed)
  if (codepoints.length === 1) {
    const ch = codepoints[0] ?? ''
    if (/^[+^%~(){}[\]]$/u.test(ch)) {
      return `{${ch}}`
    }
    return ch
  }
  throw new ObservationError(
    'INVALID_ACTION',
    `observation: press_key 仅接受合法单键，禁止多字符文本或修饰符组合 "${trimmed}"（文本输入请使用 type_text，组合键请使用 hotkey）`,
  )
}

/**
 * Reject window-switching and OS shell hotkeys when operating under window-scoped control
 * (`target` is a specific window rather than a screen scope).
 * Blocks `Win`/`LWin`/`RWin` chords, `Alt+Tab`, `Alt+Esc`, `Alt+F4`, `Alt+Space`,
 * `Ctrl+Esc` (including `Ctrl+Shift+Esc`), and `Ctrl+Alt+Delete`.
 * @param keys - Normalized virtual-key chord descriptors from {@link normalizeHotkeyVirtualKeys}.
 */
export function assertWindowScopedHotkeyAllowed(keys: readonly HotkeyVirtualKey[]): void {
  const vks = new Set(keys.map(item => item.vk))
  const hasWin = vks.has(0x5b) || vks.has(0x5c)
  const hasAlt = vks.has(0x12) || vks.has(0xa5)
  const hasCtrl = vks.has(0x11) || vks.has(0xa3)
  if (hasWin) {
    throw new ObservationError('INVALID_ACTION', 'observation: 窗口级控制禁止发送 Win/系统壳层热键')
  }
  if (hasAlt && (vks.has(0x09) || vks.has(0x1b) || vks.has(0x73) || vks.has(0x20))) {
    throw new ObservationError('INVALID_ACTION', 'observation: 窗口级控制禁止发送切窗或窗口系统菜单热键（Alt+Tab/Esc/F4/Space）')
  }
  if (hasCtrl && vks.has(0x1b)) {
    throw new ObservationError('INVALID_ACTION', 'observation: 窗口级控制禁止发送系统壳层热键（Ctrl+Esc / Ctrl+Shift+Esc）')
  }
  if (hasCtrl && hasAlt && vks.has(0x2e)) {
    throw new ObservationError('INVALID_ACTION', 'observation: 窗口级控制禁止发送安全注意序列热键（Ctrl+Alt+Delete）')
  }
}

/**
 * Normalize a 1–5 key chord into Win32 virtual-key descriptors for single-call atomic `SendInput` dispatch.
 * @param keys - Ordered chord keys (for example `['Ctrl', 'Shift', 'S']`).
 * @returns Validated `{ vk, extended }` array in press order.
 */
export function normalizeHotkeyVirtualKeys(keys: readonly string[]): HotkeyVirtualKey[] {
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 5) {
    throw new ObservationError('INVALID_ACTION', 'observation: hotkey 动作必须提供 1 到 5 个按键数组')
  }
  const resolved: HotkeyVirtualKey[] = []
  const seenVks = new Set<number>()
  for (const rawKey of keys) {
    if (typeof rawKey !== 'string') {
      throw new ObservationError('INVALID_ACTION', 'observation: hotkey 按键名称必须是字符串')
    }
    const trimmed = rawKey.trim()
    if (trimmed.length === 0) {
      throw new ObservationError('INVALID_ACTION', 'observation: hotkey 按键名称不能为空')
    }
    const lower = trimmed.toLowerCase()
    let entry = HOTKEY_NAMED_VKS.get(lower)
    if (entry === undefined) {
      if (/^[a-z]$/u.test(lower)) {
        entry = { vk: lower.toUpperCase().charCodeAt(0), extended: false }
      } else if (/^[0-9]$/u.test(lower)) {
        entry = { vk: lower.charCodeAt(0), extended: false }
      } else {
        const fnMatch = /^f([1-9]|1[0-6])$/u.exec(lower)
        if (fnMatch !== null) {
          entry = { vk: 0x70 + Number(fnMatch[1]) - 1, extended: false }
        }
      }
    }
    if (entry === undefined) {
      throw new ObservationError('INVALID_ACTION', `observation: 不支持的 hotkey 按键 "${trimmed}"`)
    }
    if (seenVks.has(entry.vk)) {
      throw new ObservationError('INVALID_ACTION', `observation: hotkey 包含重复按键 "${trimmed}"`)
    }
    seenVks.add(entry.vk)
    resolved.push(entry)
  }
  return resolved
}

/**
 * Map `'image'` PNG pixel coordinates back into physical `'screen'` desktop coordinates using cached {@link CaptureGeometry}.
 * Rejects out-of-bounds image coordinates and clamps the mapped pixel strictly within the captured crop rectangle.
 * @param x - Horizontal pixel coordinate in `[0, geometry.outputWidth]`.
 * @param y - Vertical pixel coordinate in `[0, geometry.outputHeight]`.
 * @param geometry - Screenshot crop and downscale geometry recorded at capture time.
 * @returns Physical desktop `{ x, y }` coordinates ready for Win32 cursor dispatch.
 */
export function mapImageCoordsToScreen(
  x: number,
  y: number,
  geometry: CaptureGeometry,
): { readonly x: number; readonly y: number } {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new ObservationError('INVALID_ACTION', 'observation: 图像坐标 x 和 y 必须是有限数值')
  }
  if (
    !Number.isFinite(geometry.outputWidth)
    || geometry.outputWidth <= 0
    || !Number.isFinite(geometry.outputHeight)
    || geometry.outputHeight <= 0
    || !Number.isFinite(geometry.cropWidth)
    || geometry.cropWidth <= 0
    || !Number.isFinite(geometry.cropHeight)
    || geometry.cropHeight <= 0
    || !Number.isFinite(geometry.captureLeft)
    || !Number.isFinite(geometry.captureTop)
  ) {
    throw new ObservationError('INVALID_ACTION', 'observation: 缓存的截图几何元数据无效')
  }
  if (x < 0 || x > geometry.outputWidth || y < 0 || y > geometry.outputHeight) {
    throw new ObservationError(
      'INVALID_ACTION',
      `observation: 图像坐标 (${String(x)}, ${String(y)}) 超出截图尺寸范围`
        + ` [0..${String(geometry.outputWidth)}, 0..${String(geometry.outputHeight)}]`,
    )
  }
  const rawX = Math.round(geometry.captureLeft + (x * geometry.cropWidth) / geometry.outputWidth)
  const rawY = Math.round(geometry.captureTop + (y * geometry.cropHeight) / geometry.outputHeight)
  const maxScreenX = geometry.captureLeft + Math.max(0, Math.trunc(geometry.cropWidth) - 1)
  const maxScreenY = geometry.captureTop + Math.max(0, Math.trunc(geometry.cropHeight) - 1)
  return {
    x: Math.min(maxScreenX, Math.max(Math.trunc(geometry.captureLeft), rawX)),
    y: Math.min(maxScreenY, Math.max(Math.trunc(geometry.captureTop), rawY)),
  }
}

function sanitizeUiText(raw: unknown, maxCodepoints: number): string {
  if (typeof raw !== 'string') return ''
  const cleaned = raw.replace(/[\r\n\t]+/gu, ' ').replace(/\p{Cc}/gu, '').trim()
  const codepoints = Array.from(cleaned)
  if (codepoints.length <= maxCodepoints) return cleaned
  return codepoints.slice(0, Math.max(0, maxCodepoints)).join('')
}

const SECRET_BEARER_RE = /\b(?:bearer|basic)\s+[a-z0-9._~+/=-]{4,}/giu
const SECRET_TOKEN_RE = new RegExp(
  '\\b(?:'
    + 'sk-[A-Za-z0-9_-]{6,}'
    + '|gh[pousr]_[A-Za-z0-9]{12,}'
    + '|github_pat_[A-Za-z0-9_]{12,}'
    + '|AKIA[0-9A-Z]{12,}'
    + '|xox[baprs]-[A-Za-z0-9-]{8,}'
    + '|AIza[0-9A-Za-z_-]{16,}'
    + '|eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}'
    + ')\\b',
  'gu',
)
const SECRET_KV_RE = new RegExp(
  '(?:[a-z0-9_.-]*'
    + '(?:api[_-]?key|secret|token|password|passwd|pwd|credential|access[_-]?key|private[_-]?key)'
    + '[a-z0-9_.-]*)'
    + '\\s*[:=]\\s*(?:"[^"]*"|\'[^\']*\'|[^\\s,;]+)',
  'giu',
)

function scrubUiSecretValue(value: string): string {
  return value
    .replace(SECRET_KV_RE, '[REDACTED]')
    .replace(SECRET_BEARER_RE, '[REDACTED]')
    .replace(SECRET_TOKEN_RE, '[REDACTED]')
}

/**
 * Parse, sanitize, and bound raw UI Automation JSON emitted by PowerShell into a safe {@link UiTreeSnapshot}.
 * Enforces `<= 60` elements, strips Unicode control characters, drops `value` whenever `isPassword` is `true`,
 * and scrubs obvious bearer tokens, API keys, and password assignments from `value`.
 * @param raw - Raw UTF-8 JSON stdout returned by the UIA PowerShell query.
 * @returns Validated, secret-scrubbed {@link UiTreeSnapshot}.
 */
export function parsePowerShellUiTreeJson(raw: string): UiTreeSnapshot {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return {
      windowTitle: '',
      processName: '',
      pid: 0,
      coordinateSpace: 'screen',
      truncated: false,
      visitedCount: 0,
      elapsedMs: 0,
      elements: [],
      omittedReason: 'empty_uia_output',
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return {
      windowTitle: '',
      processName: '',
      pid: 0,
      coordinateSpace: 'screen',
      truncated: false,
      visitedCount: 0,
      elapsedMs: 0,
      elements: [],
      omittedReason: 'invalid_uia_json',
    }
  }
  if (!isPlainObject(parsed)) {
    return {
      windowTitle: '',
      processName: '',
      pid: 0,
      coordinateSpace: 'screen',
      truncated: false,
      visitedCount: 0,
      elapsedMs: 0,
      elements: [],
      omittedReason: 'invalid_uia_payload',
    }
  }
  const windowTitle = sanitizeUiText(parsed.windowTitle, 160)
  const processName = sanitizeUiText(parsed.processName, 80)
  const pid = typeof parsed.pid === 'number' && Number.isSafeInteger(parsed.pid) && parsed.pid >= 0
    ? parsed.pid
    : 0
  const visitedCount = typeof parsed.visitedCount === 'number' && Number.isFinite(parsed.visitedCount) && parsed.visitedCount >= 0
    ? Math.trunc(parsed.visitedCount)
    : 0
  const elapsedMs = typeof parsed.elapsedMs === 'number' && Number.isFinite(parsed.elapsedMs) && parsed.elapsedMs >= 0
    ? Math.trunc(parsed.elapsedMs)
    : 0
  if (parsed.ok === false) {
    const reason = sanitizeUiText(parsed.omittedReason ?? parsed.error, 160) || 'uia_unavailable'
    return {
      windowTitle,
      processName,
      pid,
      coordinateSpace: 'screen',
      truncated: parsed.truncated === true,
      visitedCount,
      elapsedMs,
      elements: [],
      omittedReason: reason,
    }
  }
  const rawElements = Array.isArray(parsed.elements) ? parsed.elements : []
  const elements: UiElementNode[] = []
  let cappedByParser = false
  for (const candidate of rawElements) {
    if (!isPlainObject(candidate)) continue
    const rawBounds = isPlainObject(candidate.bounds) ? candidate.bounds : undefined
    if (rawBounds === undefined) continue
    const bx = rawBounds.x
    const by = rawBounds.y
    const bw = rawBounds.w
    const bh = rawBounds.h
    if (
      typeof bx !== 'number'
      || !Number.isFinite(bx)
      || typeof by !== 'number'
      || !Number.isFinite(by)
      || typeof bw !== 'number'
      || !Number.isFinite(bw)
      || bw < 2
      || typeof bh !== 'number'
      || !Number.isFinite(bh)
      || bh < 2
    ) {
      continue
    }
    if (elements.length >= MAX_UI_TREE_ELEMENTS) {
      cappedByParser = true
      break
    }
    const rx = Math.round(bx)
    const ry = Math.round(by)
    const rw = Math.round(bw)
    const rh = Math.round(bh)
    const rawCenter = isPlainObject(candidate.center) ? candidate.center : undefined
    const cx = rawCenter !== undefined && typeof rawCenter.x === 'number' && Number.isFinite(rawCenter.x)
      ? Math.round(rawCenter.x)
      : rx + Math.floor(rw / 2)
    const cy = rawCenter !== undefined && typeof rawCenter.y === 'number' && Number.isFinite(rawCenter.y)
      ? Math.round(rawCenter.y)
      : ry + Math.floor(rh / 2)
    const isPassword = candidate.isPassword === true
    const id = sanitizeUiText(candidate.id, 32) || `e${String(elements.length + 1)}`
    const role = sanitizeUiText(candidate.role, 64).toLowerCase() || 'control'
    const name = sanitizeUiText(candidate.name, 120)
    const enabled = candidate.enabled !== false
    let scrubbedValue: string | undefined
    if (!isPassword && typeof candidate.value === 'string') {
      const sanitizedVal = sanitizeUiText(scrubUiSecretValue(candidate.value), 120)
      if (sanitizedVal.length > 0) {
        scrubbedValue = sanitizedVal
      }
    }
    elements.push({
      id,
      role,
      name,
      ...(scrubbedValue === undefined ? {} : { value: scrubbedValue }),
      bounds: { x: rx, y: ry, w: rw, h: rh },
      center: { x: cx, y: cy },
      enabled,
      ...(isPassword ? { isPassword: true } : {}),
    })
  }
  const omittedReason = sanitizeUiText(parsed.omittedReason, 160)
  return {
    windowTitle,
    processName,
    pid,
    coordinateSpace: 'screen',
    truncated: parsed.truncated === true || cappedByParser,
    visitedCount,
    elapsedMs,
    elements,
    ...(omittedReason.length === 0 ? {} : { omittedReason }),
  }
}

/**
 * Build the strictly read-only PowerShell command enumerating visible window titles.
 * @param limit - Positive integer cap on returned windows (default 30).
 * @param scope - Optional display scope. Omit it to match an explicitly consented window across displays.
 * @returns PowerShell command string passed to `-Command`.
 */
export function buildPowerShellWindowQuery(limit: number = DEFAULT_WINDOW_LIMIT, scope?: ScreenScope): string {
  const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit)))
  const displayFilter = scope?.kind === 'primary'
    ? '([System.Windows.Forms.Screen]::FromHandle($_.MainWindowHandle)).Primary'
    : scope?.kind === 'monitor'
      ? '([System.Windows.Forms.Screen]::FromHandle($_.MainWindowHandle)).DeviceName'
        + `.EndsWith('DISPLAY${String(scope.number)}', [StringComparison]::OrdinalIgnoreCase)`
      : ''
  const filter = displayFilter.length === 0 ? '' : ` -and $_.MainWindowHandle -ne [IntPtr]::Zero -and ${displayFilter}`
  return [
    '$ErrorActionPreference = "Stop"',
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    ...(filter.length === 0 ? [] : ['Add-Type -AssemblyName System.Windows.Forms']),
    `Get-Process | Where-Object { $_.MainWindowTitle${filter} }`
      + ` | Select-Object -First ${String(safeLimit)} Id,ProcessName,MainWindowTitle | ConvertTo-Json -Compress`,
  ].join('\n')
}

const CAPTURE_WIN32_HEADERS = [
  'using System;',
  'using System.Collections.Generic;',
  'using System.Diagnostics;',
  'using System.Globalization;',
  'using System.Runtime.InteropServices;',
  'using System.Text;',
  'using System.Threading;',
]

const UIA_EXTRA_HEADERS = [
  'using System.Windows;',
  'using System.Windows.Automation;',
]

const CAPTURE_WIN32_BODY = [
  'public static class AvenloWin32Capture {',
  '  public const uint PW_RENDERFULLCONTENT = 2;',
  '  public const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;',
  '  public const uint INPUT_MOUSE = 0;',
  '  public const uint INPUT_KEYBOARD = 1;',
  '  public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;',
  '  public const uint MOUSEEVENTF_LEFTUP = 0x0004;',
  '  public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;',
  '  public const uint MOUSEEVENTF_RIGHTUP = 0x0010;',
  '  public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;',
  '  public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;',
  '  public const uint MOUSEEVENTF_WHEEL = 0x0800;',
  '  public const uint MOUSEEVENTF_HWHEEL = 0x01000;',
  '  public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;',
  '  public const uint KEYEVENTF_KEYUP = 0x0002;',
  '  public const uint KEYEVENTF_UNICODE = 0x0004;',
  '  public const ushort VK_TAB = 0x09;',
  '  public const ushort VK_RETURN = 0x0D;',
  '  public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;',
  '  public const uint TOKEN_QUERY = 0x0008;',
  '  public const int TokenElevation = 20;',
  '  public const int ERROR_ACCESS_DENIED = 5;',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  public struct POINT { public int X; public int Y; }',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  public struct MOUSEINPUT {',
  '    public int dx; public int dy; public uint mouseData;',
  '    public uint dwFlags; public uint time; public IntPtr dwExtraInfo;',
  '  }',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  public struct KEYBDINPUT {',
  '    public ushort wVk; public ushort wScan; public uint dwFlags;',
  '    public uint time; public IntPtr dwExtraInfo;',
  '  }',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }',
  '  [StructLayout(LayoutKind.Explicit)]',
  '  public struct INPUTUNION {',
  '    [FieldOffset(0)] public MOUSEINPUT mi;',
  '    [FieldOffset(0)] public KEYBDINPUT ki;',
  '    [FieldOffset(0)] public HARDWAREINPUT hi;',
  '  }',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  public struct INPUT { public uint type; public INPUTUNION U; }',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }',
  '  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);',
  '  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();',
  '  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);',
  '  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);',
  '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
  '  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);',
  '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint ownerPid);',
  '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
  '  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);',
  '  public const uint GA_ROOT = 2;',
  '  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);',
  '  [DllImport("user32.dll")] public static extern bool GetWindowDisplayAffinity(IntPtr hWnd, out uint dwAffinity);',
  '  [DllImport("shell32.dll")] public static extern int SHQueryUserNotificationState(out int pquns);',
  '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
  '  public static extern bool QueryFullProcessImageName(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref int lpdwSize);',
  '  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT pt);',
  '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);',
  '  [DllImport("user32.dll", CharSet = CharSet.Unicode)]',
  '  public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);',
  '  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);',
  '  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint cButtons, UIntPtr dwExtraInfo);',
  '  [DllImport("user32.dll", SetLastError = true)]',
  '  public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);',
  '  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attr, out RECT rect, int size);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);',
  '  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr hObject);',
  '  [DllImport("advapi32.dll", SetLastError = true)]',
  '  public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);',
  '  [DllImport("advapi32.dll", SetLastError = true)]',
  '  public static extern bool GetTokenInformation(',
  '    IntPtr TokenHandle, int TokenInformationClass, out int TokenInformation, int TokenInformationLength, out int ReturnLength);',
  '  public static void EnableDpi() {',
  '    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch (EntryPointNotFoundException) {}',
  '    SetProcessDPIAware();',
  '  }',
  '  public static string ReadWindowTitle(IntPtr hWnd) {',
  '    if (hWnd == IntPtr.Zero) return "";',
  '    int len = GetWindowTextLength(hWnd);',
  '    if (len <= 0) return "";',
  '    StringBuilder sb = new StringBuilder(len + 2);',
  '    int copied = GetWindowText(hWnd, sb, sb.Capacity);',
  '    return copied > 0 ? sb.ToString(0, copied) : "";',
  '  }',
  '  public static bool IsProcessElevated(uint pid) {',
  '    if (pid == 0) return false;',
  '    IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);',
  '    if (hProc == IntPtr.Zero) {',
  '      return Marshal.GetLastWin32Error() == ERROR_ACCESS_DENIED;',
  '    }',
  '    try {',
  '      IntPtr hTok = IntPtr.Zero;',
  '      if (!OpenProcessToken(hProc, TOKEN_QUERY, out hTok)) {',
  '        return Marshal.GetLastWin32Error() == ERROR_ACCESS_DENIED;',
  '      }',
  '      try {',
  '        int elevation = 0;',
  '        int retLen = 0;',
  '        if (!GetTokenInformation(hTok, TokenElevation, out elevation, 4, out retLen)) {',
  '          return Marshal.GetLastWin32Error() == ERROR_ACCESS_DENIED;',
  '        }',
  '        return elevation != 0;',
  '      } finally {',
  '        if (hTok != IntPtr.Zero) CloseHandle(hTok);',
  '      }',
  '    } finally {',
  '      CloseHandle(hProc);',
  '    }',
  '  }',
  '  public static void AssertHwndNotElevated(IntPtr hWnd) {',
  '    if (hWnd == IntPtr.Zero) return;',
  '    uint pid = 0;',
  '    GetWindowThreadProcessId(hWnd, out pid);',
  '    if (pid != 0 && IsProcessElevated(pid)) {',
  '      throw new InvalidOperationException("目标窗口处于管理员提权模式（UIPI 阻止输入注入）");',
  '    }',
  '  }',
  '  public static void AssertForegroundNotElevated() {',
  '    AssertHwndNotElevated(GetForegroundWindow());',
  '  }',
  '  public static void AssertPointNotElevated(int x, int y) {',
  '    POINT pt = new POINT(); pt.X = x; pt.Y = y;',
  '    AssertHwndNotElevated(WindowFromPoint(pt));',
  '    AssertForegroundNotElevated();',
  '  }',
  '  public static string SanitizeWindowTitle(string raw) {',
  '    if (string.IsNullOrEmpty(raw)) return "";',
  '    StringBuilder sb = new StringBuilder(Math.Min(raw.Length, 176));',
  '    bool prevSpace = false;',
  '    for (int i = 0; i < raw.Length; i++) {',
  '      char c = raw[i];',
  '      if (c == \'\\r\' || c == \'\\n\' || c == \'\\t\') {',
  '        if (!prevSpace && sb.Length > 0) { sb.Append(\' \'); prevSpace = true; }',
  '        continue;',
  '      }',
  '      if (c < 0x20 || c == 0x7f || char.IsControl(c)) continue;',
  '      sb.Append(c);',
  '      prevSpace = (c == \' \');',
  '    }',
  '    string trimmed = sb.ToString().Trim();',
  '    if (trimmed.Length <= 160) return trimmed;',
  '    int cut = 160;',
  '    if (char.IsHighSurrogate(trimmed[cut - 1])) cut--;',
  '    return cut > 0 ? trimmed.Substring(0, cut) : "";',
  '  }',
  '  public static void AssertHwndMatches(IntPtr hWnd, uint expectedPid, string expectedTitle, string expectedProc) {',
  '    if (hWnd == IntPtr.Zero || !IsWindowVisible(hWnd) || IsIconic(hWnd)) {',
  '      throw new InvalidOperationException("已授权控制目标窗口不可见或已最小化");',
  '    }',
  '    uint pid = 0;',
  '    GetWindowThreadProcessId(hWnd, out pid);',
  '    if (pid == 0 || pid != expectedPid) {',
  '      throw new InvalidOperationException("当前窗口进程与已授权目标不匹配");',
  '    }',
  '    string actualProc = "";',
  '    try { actualProc = Process.GetProcessById((int)pid).ProcessName.Trim(); } catch {}',
  '    if (!string.IsNullOrEmpty(expectedProc) && !string.Equals(actualProc, expectedProc.Trim(), StringComparison.OrdinalIgnoreCase)) {',
  '      throw new InvalidOperationException("当前窗口程序与已授权目标不匹配");',
  '    }',
  '    if (!string.IsNullOrEmpty(expectedTitle)) {',
  '      string actualTitle = SanitizeWindowTitle(ReadWindowTitle(hWnd));',
  '      string normExpected = SanitizeWindowTitle(expectedTitle);',
  '      if (!string.Equals(actualTitle, normExpected, StringComparison.Ordinal)) {',
  '        throw new InvalidOperationException("当前窗口标题与已授权目标不匹配");',
  '      }',
  '    }',
  '    AssertHwndNotElevated(hWnd);',
  '  }',
  '  public static void AssertForegroundMatches(uint expectedPid, string expectedTitle, string expectedProc) {',
  '    AssertHwndMatches(GetForegroundWindow(), expectedPid, expectedTitle, expectedProc);',
  '  }',
  '  public static void AssertPointMatches(int x, int y, uint expectedPid, string expectedTitle, string expectedProc) {',
  '    POINT pt = new POINT(); pt.X = x; pt.Y = y;',
  '    IntPtr hit = WindowFromPoint(pt);',
  '    IntPtr root = hit != IntPtr.Zero ? GetAncestor(hit, GA_ROOT) : IntPtr.Zero;',
  '    AssertHwndMatches(root != IntPtr.Zero ? root : hit, expectedPid, expectedTitle, expectedProc);',
  '  }',
  '  private static INPUT MakeMouseFlags(uint flags, uint mouseData) {',
  '    INPUT inp = new INPUT();',
  '    inp.type = INPUT_MOUSE;',
  '    inp.U.mi.dwFlags = flags;',
  '    inp.U.mi.mouseData = mouseData;',
  '    return inp;',
  '  }',
  '  private static INPUT MakeVkInput(ushort vk, bool keyUp, bool extended) {',
  '    INPUT inp = new INPUT();',
  '    inp.type = INPUT_KEYBOARD;',
  '    inp.U.ki.wVk = vk;',
  '    uint flags = extended ? KEYEVENTF_EXTENDEDKEY : 0u;',
  '    if (keyUp) flags |= KEYEVENTF_KEYUP;',
  '    inp.U.ki.dwFlags = flags;',
  '    return inp;',
  '  }',
  '  private static INPUT MakeUnicodeInput(ushort codeUnit, bool keyUp) {',
  '    INPUT inp = new INPUT();',
  '    inp.type = INPUT_KEYBOARD;',
  '    inp.U.ki.wVk = 0;',
  '    inp.U.ki.wScan = codeUnit;',
  '    inp.U.ki.dwFlags = keyUp ? (KEYEVENTF_UNICODE | KEYEVENTF_KEYUP) : KEYEVENTF_UNICODE;',
  '    return inp;',
  '  }',
  '  private static void DispatchInputs(INPUT[] inputs) {',
  '    if (inputs == null || inputs.Length == 0) return;',
  '    int cbSize = Marshal.SizeOf(typeof(INPUT));',
  '    uint sent = SendInput((uint)inputs.Length, inputs, cbSize);',
  '    if (sent != (uint)inputs.Length) {',
  '      throw new InvalidOperationException("SendInput 注入事件数不完整 (" + sent + "/" + inputs.Length + ")，可能被 UIPI 拦截");',
  '    }',
  '  }',
  '  public static void SendMouseClick(int x, int y, string button, bool doubleClick) {',
  '    AssertPointNotElevated(x, y);',
  '    if (!SetCursorPos(x, y)) throw new InvalidOperationException("无法移动鼠标坐标");',
  '    uint down = button == "right" ? MOUSEEVENTF_RIGHTDOWN : (button == "middle" ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_LEFTDOWN);',
  '    uint up = button == "right" ? MOUSEEVENTF_RIGHTUP : (button == "middle" ? MOUSEEVENTF_MIDDLEUP : MOUSEEVENTF_LEFTUP);',
  '    if (doubleClick) {',
  '      INPUT[] seq = new INPUT[4];',
  '      seq[0] = MakeMouseFlags(down, 0); seq[1] = MakeMouseFlags(up, 0);',
  '      seq[2] = MakeMouseFlags(down, 0); seq[3] = MakeMouseFlags(up, 0);',
  '      DispatchInputs(seq);',
  '    } else {',
  '      INPUT[] seq = new INPUT[2];',
  '      seq[0] = MakeMouseFlags(down, 0); seq[1] = MakeMouseFlags(up, 0);',
  '      DispatchInputs(seq);',
  '    }',
  '  }',
  '  public static void SendMouseScroll(bool moveCursor, int x, int y, double deltaX, double deltaY) {',
  '    if (moveCursor) {',
  '      AssertPointNotElevated(x, y);',
  '      if (!SetCursorPos(x, y)) throw new InvalidOperationException("无法移动鼠标坐标");',
  '    } else {',
  '      AssertForegroundNotElevated();',
  '    }',
  '    List<INPUT> list = new List<INPUT>(2);',
  '    int wheelY = (int)Math.Round(deltaY * 120.0);',
  '    int wheelX = (int)Math.Round(deltaX * 120.0);',
  '    if (wheelY != 0) list.Add(MakeMouseFlags(MOUSEEVENTF_WHEEL, unchecked((uint)wheelY)));',
  '    if (wheelX != 0) list.Add(MakeMouseFlags(MOUSEEVENTF_HWHEEL, unchecked((uint)wheelX)));',
  '    if (list.Count > 0) DispatchInputs(list.ToArray());',
  '  }',
  '  public static void SendUnicodeText(string text) {',
  '    if (string.IsNullOrEmpty(text)) return;',
  '    AssertForegroundNotElevated();',
  '    List<INPUT> batch = new List<INPUT>(128);',
  '    for (int i = 0; i < text.Length; i++) {',
  '      char ch = text[i];',
  '      if (ch == \'\\r\') {',
  '        if (i + 1 < text.Length && text[i + 1] == \'\\n\') i++;',
  '        batch.Add(MakeVkInput(VK_RETURN, false, false));',
  '        batch.Add(MakeVkInput(VK_RETURN, true, false));',
  '      } else if (ch == \'\\n\') {',
  '        batch.Add(MakeVkInput(VK_RETURN, false, false));',
  '        batch.Add(MakeVkInput(VK_RETURN, true, false));',
  '      } else if (ch == \'\\t\') {',
  '        batch.Add(MakeVkInput(VK_TAB, false, false));',
  '        batch.Add(MakeVkInput(VK_TAB, true, false));',
  '      } else if (char.IsHighSurrogate(ch) && i + 1 < text.Length && char.IsLowSurrogate(text[i + 1])) {',
  '        ushort hi = (ushort)ch;',
  '        ushort lo = (ushort)text[i + 1];',
  '        batch.Add(MakeUnicodeInput(hi, false));',
  '        batch.Add(MakeUnicodeInput(lo, false));',
  '        batch.Add(MakeUnicodeInput(lo, true));',
  '        batch.Add(MakeUnicodeInput(hi, true));',
  '        i++;',
  '      } else {',
  '        ushort unit = (ushort)ch;',
  '        batch.Add(MakeUnicodeInput(unit, false));',
  '        batch.Add(MakeUnicodeInput(unit, true));',
  '      }',
  '      if (batch.Count >= 120) {',
  '        DispatchInputs(batch.ToArray());',
  '        batch.Clear();',
  '      }',
  '    }',
  '    if (batch.Count > 0) DispatchInputs(batch.ToArray());',
  '  }',
  '  public static void SendHotkey(ushort[] vks, bool[] extendedFlags) {',
  '    if (vks == null || vks.Length == 0 || extendedFlags == null || extendedFlags.Length != vks.Length) {',
  '      throw new ArgumentException("无效的组合键序列");',
  '    }',
  '    AssertForegroundNotElevated();',
  '    int n = vks.Length;',
  '    INPUT[] inputs = new INPUT[n * 2];',
  '    for (int i = 0; i < n; i++) {',
  '      inputs[i] = MakeVkInput(vks[i], false, extendedFlags[i]);',
  '    }',
  '    for (int i = 0; i < n; i++) {',
  '      int rev = n - 1 - i;',
  '      inputs[n + i] = MakeVkInput(vks[rev], true, extendedFlags[rev]);',
  '    }',
  '    int cbSize = Marshal.SizeOf(typeof(INPUT));',
  '    uint sent = SendInput((uint)inputs.Length, inputs, cbSize);',
  '    if (sent != (uint)inputs.Length) {',
  '      throw new InvalidOperationException("SendInput 组合键原子注入失败 (" + sent + "/" + inputs.Length + ")");',
  '    }',
  '  }',
  '  private static void AppendSenseJsonStr(StringBuilder sb, string val) {',
  '    sb.Append(\'"\');',
  '    if (!string.IsNullOrEmpty(val)) {',
  '      int cap = Math.Min(val.Length, 160);',
  '      for (int i = 0; i < cap; i++) {',
  '        char c = val[i];',
  '        if (c == \'"\') sb.Append("\\\\\\"");',
  '        else if (c == \'\\\\\') sb.Append("\\\\\\\\");',
  '        else if (c == \'\\r\' || c == \'\\n\' || c == \'\\t\') sb.Append(\' \');',
  '        else if (c >= 0x20 && c != 0x7f) sb.Append(c);',
  '      }',
  '    }',
  '    sb.Append(\'"\');',
  '  }',
  '  public static string SenseForegroundJson() {',
  '    LASTINPUTINFO lii = new LASTINPUTINFO();',
  '    lii.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));',
  '    uint idleMs = 0;',
  '    if (GetLastInputInfo(ref lii)) {',
  '      idleMs = unchecked((uint)Environment.TickCount - lii.dwTime);',
  '    }',
  '    int quns = 5;',
  '    try { int hr = SHQueryUserNotificationState(out quns); if (hr != 0) quns = 5; } catch { quns = 5; }',
  '    IntPtr hwnd = GetForegroundWindow();',
  '    uint pid = 0;',
  '    uint affinity = 0;',
  '    string procName = "";',
  '    string title = "";',
  '    if (hwnd != IntPtr.Zero) {',
  '      try { GetWindowDisplayAffinity(hwnd, out affinity); } catch { affinity = 0; }',
  '      GetWindowThreadProcessId(hwnd, out pid);',
  '      title = ReadWindowTitle(hwnd);',
  '      if (pid != 0) {',
  '        IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);',
  '        if (hProc != IntPtr.Zero) {',
  '          try {',
  '            StringBuilder exeSb = new StringBuilder(520);',
  '            int cap = exeSb.Capacity;',
  '            if (QueryFullProcessImageName(hProc, 0, exeSb, ref cap) && cap > 0) {',
  '              string full = exeSb.ToString(0, cap);',
  '              int slash = Math.Max(full.LastIndexOf(\'\\\\\'), full.LastIndexOf(\'/\'));',
  '              string baseName = slash >= 0 && slash + 1 < full.Length ? full.Substring(slash + 1) : full;',
  '              if (baseName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) {',
  '                baseName = baseName.Substring(0, baseName.Length - 4);',
  '              }',
  '              procName = baseName;',
  '            }',
  '          } finally { CloseHandle(hProc); }',
  '        }',
  '      }',
  '    }',
  '    CultureInfo inv = CultureInfo.InvariantCulture;',
  '    StringBuilder outSb = new StringBuilder(256);',
  '    outSb.Append("{\\"ok\\":true,\\"pid\\":").Append(pid.ToString(inv));',
  '    outSb.Append(",\\"processName\\":"); AppendSenseJsonStr(outSb, procName);',
  '    outSb.Append(",\\"title\\":"); AppendSenseJsonStr(outSb, title);',
  '    outSb.Append(",\\"idleMs\\":").Append(idleMs.ToString(inv));',
  '    outSb.Append(",\\"displayAffinity\\":").Append(affinity.ToString(inv));',
  '    outSb.Append(",\\"notificationState\\":").Append(quns.ToString(inv)).Append(\'}\');',
  '    return outSb.ToString();',
  '  }',
  '}',
]

const UIA_HELPER_BODY = [
  'public static class AvenloUiaHelper {',
  '  public const int MaxDepth = 6;',
  '  public const int MaxVisited = 400;',
  '  public const int MaxElements = 60;',
  '  public const int TimeoutMs = 2500;',
  '  private struct QueueNode { public AutomationElement Element; public int Depth; }',
  '  private sealed class ElemData {',
  '    public string Id; public string Role; public string Name; public string Value;',
  '    public int X; public int Y; public int W; public int H; public int CX; public int CY;',
  '    public bool Enabled; public bool IsPassword;',
  '  }',
  '  private sealed class WalkResult {',
  '    public List<ElemData> Elements = new List<ElemData>();',
  '    public int Visited; public bool Truncated;',
  '  }',
  '  public static string SanitizeText(string raw, int maxLen) {',
  '    if (string.IsNullOrEmpty(raw)) return "";',
  '    StringBuilder sb = new StringBuilder(Math.Min(raw.Length, maxLen + 16));',
  '    bool prevSpace = false;',
  '    for (int i = 0; i < raw.Length; i++) {',
  '      char c = raw[i];',
  '      if (c == \'\\r\' || c == \'\\n\' || c == \'\\t\') {',
  '        if (!prevSpace && sb.Length > 0) { sb.Append(\' \'); prevSpace = true; }',
  '        continue;',
  '      }',
  '      if (c < 0x20 || c == 0x7f || char.IsControl(c)) continue;',
  '      sb.Append(c);',
  '      prevSpace = (c == \' \');',
  '    }',
  '    string trimmed = sb.ToString().Trim();',
  '    if (trimmed.Length <= maxLen) return trimmed;',
  '    int cut = maxLen;',
  '    if (char.IsHighSurrogate(trimmed[cut - 1])) cut--;',
  '    return cut > 0 ? trimmed.Substring(0, cut) : "";',
  '  }',
  '  private static string NormalizeRole(ControlType ct) {',
  '    if (ct == null || string.IsNullOrEmpty(ct.ProgrammaticName)) return "control";',
  '    string name = ct.ProgrammaticName;',
  '    int dot = name.LastIndexOf(\'.\');',
  '    if (dot >= 0 && dot + 1 < name.Length) name = name.Substring(dot + 1);',
  '    return name.ToLowerInvariant();',
  '  }',
  '  private static void AppendJsonStr(StringBuilder sb, string val) {',
  '    sb.Append(\'"\');',
  '    if (!string.IsNullOrEmpty(val)) {',
  '      for (int i = 0; i < val.Length; i++) {',
  '        char c = val[i];',
  '        if (c == \'"\') sb.Append("\\\\\\"");',
  '        else if (c == \'\\\\\') sb.Append("\\\\\\\\");',
  '        else if (c < 0x20) sb.AppendFormat(CultureInfo.InvariantCulture, "\\\\u{0:x4}", (int)c);',
  '        else sb.Append(c);',
  '      }',
  '    }',
  '    sb.Append(\'"\');',
  '  }',
  '  private static string BuildJson(',
  '    string winTitle, string procName, uint pid, bool truncated, int visited, int elapsedMs,',
  '    List<ElemData> elems, string omittedReason) {',
  '    CultureInfo inv = CultureInfo.InvariantCulture;',
  '    StringBuilder sb = new StringBuilder(1024);',
  '    sb.Append("{\\"ok\\":true,\\"windowTitle\\":"); AppendJsonStr(sb, winTitle);',
  '    sb.Append(",\\"processName\\":"); AppendJsonStr(sb, procName);',
  '    sb.Append(",\\"pid\\":").Append(pid.ToString(inv));',
  '    sb.Append(",\\"coordinateSpace\\":\\"screen\\"");',
  '    sb.Append(",\\"truncated\\":").Append(truncated ? "true" : "false");',
  '    sb.Append(",\\"visitedCount\\":").Append(visited.ToString(inv));',
  '    sb.Append(",\\"elapsedMs\\":").Append(elapsedMs.ToString(inv));',
  '    if (!string.IsNullOrEmpty(omittedReason)) {',
  '      sb.Append(",\\"omittedReason\\":"); AppendJsonStr(sb, omittedReason);',
  '    }',
  '    sb.Append(",\\"elements\\":[");',
  '    if (elems != null) {',
  '      for (int i = 0; i < elems.Count; i++) {',
  '        if (i > 0) sb.Append(\',\');',
  '        ElemData e = elems[i];',
  '        sb.Append("{\\"id\\":"); AppendJsonStr(sb, e.Id);',
  '        sb.Append(",\\"role\\":"); AppendJsonStr(sb, e.Role);',
  '        sb.Append(",\\"name\\":"); AppendJsonStr(sb, e.Name);',
  '        if (!e.IsPassword && !string.IsNullOrEmpty(e.Value)) {',
  '          sb.Append(",\\"value\\":"); AppendJsonStr(sb, e.Value);',
  '        }',
  '        sb.AppendFormat(inv, ",\\"bounds\\":{{\\"x\\":{0},\\"y\\":{1},\\"w\\":{2},\\"h\\":{3}}}", e.X, e.Y, e.W, e.H);',
  '        sb.AppendFormat(inv, ",\\"center\\":{{\\"x\\":{0},\\"y\\":{1}}}", e.CX, e.CY);',
  '        sb.Append(",\\"enabled\\":").Append(e.Enabled ? "true" : "false");',
  '        if (e.IsPassword) sb.Append(",\\"isPassword\\":true");',
  '        sb.Append(\'}\');',
  '      }',
  '    }',
  '    sb.Append("]}");',
  '    return sb.ToString();',
  '  }',
  '  private static WalkResult WalkHwndBfs(IntPtr hwnd, Stopwatch budgetSw) {',
  '    WalkResult res = new WalkResult();',
  '    AutomationElement root = AutomationElement.FromHandle(hwnd);',
  '    if (root == null) return res;',
  '    TreeWalker walker = TreeWalker.ControlViewWalker;',
  '    Queue<QueueNode> queue = new Queue<QueueNode>();',
  '    try {',
  '      AutomationElement first = walker.GetFirstChild(root);',
  '      while (first != null) {',
  '        QueueNode qn = new QueueNode(); qn.Element = first; qn.Depth = 1;',
  '        queue.Enqueue(qn);',
  '        if (budgetSw.ElapsedMilliseconds >= 2200 || queue.Count >= MaxVisited) { res.Truncated = true; break; }',
  '        first = walker.GetNextSibling(first);',
  '      }',
  '    } catch (ElementNotAvailableException) {} catch (UnauthorizedAccessException) {} catch (COMException) {}',
  '    while (queue.Count > 0) {',
  '      if (budgetSw.ElapsedMilliseconds >= 2200) { res.Truncated = true; break; }',
  '      if (res.Visited >= MaxVisited) { res.Truncated = true; break; }',
  '      QueueNode curNode = queue.Dequeue();',
  '      res.Visited++;',
  '      AutomationElement el = curNode.Element;',
  '      bool canWalkChildren = curNode.Depth < MaxDepth;',
  '      try {',
  '        AutomationElement.AutomationElementInformation cur = el.Current;',
  '        bool isPassword = cur.IsPassword;',
  '        string role = NormalizeRole(cur.ControlType);',
  '        string name = SanitizeText(cur.Name, 120);',
  '        string val = null;',
  '        if (!isPassword) {',
  '          object patObj = null;',
  '          if (el.TryGetCurrentPattern(ValuePattern.Pattern, out patObj)) {',
  '            ValuePattern vp = patObj as ValuePattern;',
  '            if (vp != null) val = SanitizeText(vp.Current.Value, 120);',
  '          }',
  '        }',
  '        if (!cur.IsOffscreen) {',
  '          Rect rect = cur.BoundingRectangle;',
  '          bool validRect = !double.IsInfinity(rect.Width) && !double.IsInfinity(rect.Height)',
  '            && !double.IsNaN(rect.Width) && !double.IsNaN(rect.Height)',
  '            && rect.Width >= 2.0 && rect.Height >= 2.0;',
  '          bool anonContainer = (role == "pane" || role == "group" || role == "custom")',
  '            && string.IsNullOrEmpty(name) && string.IsNullOrEmpty(val) && !isPassword && !cur.IsKeyboardFocusable;',
  '          if (validRect && !anonContainer) {',
  '            if (res.Elements.Count >= MaxElements) { res.Truncated = true; break; }',
  '            ElemData item = new ElemData();',
  '            item.Id = "e" + (res.Elements.Count + 1).ToString(CultureInfo.InvariantCulture);',
  '            item.Role = role; item.Name = name; item.Value = val;',
  '            item.X = (int)Math.Round(rect.Left); item.Y = (int)Math.Round(rect.Top);',
  '            item.W = Math.Max(2, (int)Math.Round(rect.Width)); item.H = Math.Max(2, (int)Math.Round(rect.Height));',
  '            item.CX = item.X + (item.W / 2); item.CY = item.Y + (item.H / 2);',
  '            item.Enabled = cur.IsEnabled; item.IsPassword = isPassword;',
  '            res.Elements.Add(item);',
  '          }',
  '        }',
  '      } catch (ElementNotAvailableException) {',
  '        canWalkChildren = false;',
  '      } catch (UnauthorizedAccessException) {',
  '        canWalkChildren = false;',
  '      } catch (COMException) {',
  '        canWalkChildren = false;',
  '      } catch (InvalidOperationException) {',
  '        canWalkChildren = false;',
  '      }',
  '      if (canWalkChildren) {',
  '        try {',
  '          AutomationElement child = walker.GetFirstChild(el);',
  '          while (child != null) {',
  '            QueueNode cNode = new QueueNode(); cNode.Element = child; cNode.Depth = curNode.Depth + 1;',
  '            queue.Enqueue(cNode);',
  '            if (budgetSw.ElapsedMilliseconds >= 2200 || (res.Visited + queue.Count) > MaxVisited * 2) break;',
  '            child = walker.GetNextSibling(child);',
  '          }',
  '        } catch (ElementNotAvailableException) {} catch (UnauthorizedAccessException) {} catch (COMException) {}',
  '      }',
  '    }',
  '    return res;',
  '  }',
  '  public static string InspectWindow(IntPtr hwnd, uint expectedPid, string expectedTitle, string expectedProc) {',
  '    if (hwnd == IntPtr.Zero || !AvenloWin32Capture.IsWindowVisible(hwnd) || AvenloWin32Capture.IsIconic(hwnd)) {',
  '      return BuildJson("", "", 0, false, 0, 0, null, "window_not_visible");',
  '    }',
  '    uint beforePid = 0;',
  '    AvenloWin32Capture.GetWindowThreadProcessId(hwnd, out beforePid);',
  '    if (beforePid == 0 || (expectedPid != 0 && beforePid != expectedPid)) {',
  '      return BuildJson("", "", beforePid, false, 0, 0, null, "window_pid_mismatch");',
  '    }',
  '    string beforeTitle = SanitizeText(AvenloWin32Capture.ReadWindowTitle(hwnd), 160);',
  '    string beforeProc = "";',
  '    try { beforeProc = SanitizeText(Process.GetProcessById((int)beforePid).ProcessName, 80); } catch {}',
  '    if (!string.IsNullOrEmpty(expectedTitle)',
  '      && !string.Equals(beforeTitle, SanitizeText(expectedTitle, 160), StringComparison.Ordinal)) {',
  '      return BuildJson(beforeTitle, beforeProc, beforePid, false, 0, 0, null, "window_title_changed");',
  '    }',
  '    if (!string.IsNullOrEmpty(expectedProc) && !string.Equals(beforeProc, expectedProc.Trim(), StringComparison.OrdinalIgnoreCase)) {',
  '      return BuildJson(beforeTitle, beforeProc, beforePid, false, 0, 0, null, "window_process_changed");',
  '    }',
  '    WalkResult walkOut = null;',
  '    Exception walkErr = null;',
  '    Stopwatch sw = Stopwatch.StartNew();',
  '    Thread thread = new Thread(delegate() {',
  '      try { walkOut = WalkHwndBfs(hwnd, sw); } catch (Exception ex) { walkErr = ex; }',
  '    });',
  '    thread.IsBackground = true;',
  '    thread.SetApartmentState(ApartmentState.STA);',
  '    thread.Start();',
  '    bool joined = thread.Join(2500);',
  '    sw.Stop();',
  '    int elapsed = (int)sw.ElapsedMilliseconds;',
  '    if (!joined) {',
  '      return BuildJson(beforeTitle, beforeProc, beforePid, true, 0, elapsed, null, "uia_timeout");',
  '    }',
  '    if (walkErr != null || walkOut == null) {',
  '      string errReason = walkErr != null ? SanitizeText(walkErr.Message, 120) : "uia_failed";',
  '      return BuildJson(beforeTitle, beforeProc, beforePid, false, 0, elapsed, null, errReason);',
  '    }',
  '    uint afterPid = 0;',
  '    AvenloWin32Capture.GetWindowThreadProcessId(hwnd, out afterPid);',
  '    string afterTitle = SanitizeText(AvenloWin32Capture.ReadWindowTitle(hwnd), 160);',
  '    if (afterPid != beforePid || !AvenloWin32Capture.IsWindowVisible(hwnd) || AvenloWin32Capture.IsIconic(hwnd)',
  '      || !string.Equals(afterTitle, beforeTitle, StringComparison.Ordinal)) {',
  '      return BuildJson(beforeTitle, beforeProc, beforePid, false, walkOut.Visited, elapsed, null, "window_changed");',
  '    }',
  '    return BuildJson(beforeTitle, beforeProc, beforePid, walkOut.Truncated, walkOut.Visited, elapsed, walkOut.Elements, null);',
  '  }',
  '}',
]

const CAPTURE_WIN32 = [
  '  if (-not ("AvenloWin32Capture" -as [type])) {',
  "    Add-Type -TypeDefinition @'",
  ...CAPTURE_WIN32_HEADERS,
  ...CAPTURE_WIN32_BODY,
  "'@",
  '  }',
  '  [AvenloWin32Capture]::EnableDpi()',
]

const BOOTSTRAP_WIN32_AND_UIA = [
  'Add-Type -AssemblyName System.Drawing',
  'Add-Type -AssemblyName System.Windows.Forms',
  'Add-Type -AssemblyName UIAutomationClient',
  'Add-Type -AssemblyName UIAutomationTypes',
  'Add-Type -AssemblyName WindowsBase',
  'if (-not ("AvenloUiaHelper" -as [type])) {',
  '  $avenloRefs = @(',
  '    "System.dll",',
  '    "System.Core.dll",',
  '    [System.Windows.Automation.AutomationElement].Assembly.Location,',
  '    [System.Windows.Automation.ControlType].Assembly.Location,',
  '    [System.Windows.Rect].Assembly.Location',
  '  )',
  "  Add-Type -TypeDefinition @'",
  ...CAPTURE_WIN32_HEADERS,
  ...UIA_EXTRA_HEADERS,
  ...CAPTURE_WIN32_BODY,
  ...UIA_HELPER_BODY,
  "'@ -ReferencedAssemblies $avenloRefs",
  '}',
  '[AvenloWin32Capture]::EnableDpi()',
]

function screenBounds(scope: ScreenScope): string[] {
  if (scope.kind === 'all') return ['  $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen']
  const select = scope.kind === 'primary'
    ? '  $screen = [System.Windows.Forms.Screen]::PrimaryScreen'
    : '  $screen = [System.Windows.Forms.Screen]::AllScreens | Where-Object { '
      + `$_.DeviceName.EndsWith('DISPLAY${String(scope.number)}', [StringComparison]::OrdinalIgnoreCase)`
      + ' } | Select-Object -First 1'
  return [
    select,
    '  if ($null -eq $screen) { throw "指定屏幕不可用" }',
    '  $bounds = $screen.Bounds',
  ]
}

function windowBounds(targetPid: number, window: Pick<ObservedWindow, 'title' | 'processName'> | undefined): string[] {
  const expected = window === undefined ? undefined : Buffer.from(JSON.stringify(window), 'utf8').toString('base64')
  return [
    `  $targetPid = ${String(targetPid)}`,
    ...(expected === undefined ? [] : [
      `  $identity = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${expected}')) | ConvertFrom-Json`,
    ]),
    '  $proc = Get-Process -Id $targetPid -ErrorAction Stop',
    ...(expected === undefined ? [] : [
      '  if ($proc.MainWindowTitle.Trim() -cne $identity.title'
        + ' -or $proc.ProcessName.Trim() -ine $identity.processName) { throw "已授权窗口已变化" }',
    ]),
    '  $hwnd = $proc.MainWindowHandle',
    '  if ($hwnd -eq [IntPtr]::Zero -or -not [AvenloWin32Capture]::IsWindowVisible($hwnd)'
      + ' -or [AvenloWin32Capture]::IsIconic($hwnd)) { throw "目标窗口不可见或已最小化" }',
    '  $rect = New-Object AvenloWin32Capture+RECT',
    '  if (-not [AvenloWin32Capture]::GetWindowRect($hwnd, [ref]$rect)) { throw "无法读取目标窗口坐标" }',
    '  $bounds = [Drawing.Rectangle]::FromLTRB($rect.Left, $rect.Top, $rect.Right, $rect.Bottom)',
  ]
}

const CAPTURE_WINDOW = [
  '      $hdc = $graphics.GetHdc()',
  '      try {',
  '        if (-not [AvenloWin32Capture]::PrintWindow($hwnd, $hdc, [AvenloWin32Capture]::PW_RENDERFULLCONTENT))'
    + ' { throw "应用不支持独立窗口截图" }',
  '      } finally { $graphics.ReleaseHdc($hdc) }',
  '      [uint32]$ownerPid = 0',
  '      [void][AvenloWin32Capture]::GetWindowThreadProcessId($hwnd, [ref]$ownerPid)',
  '      if ($ownerPid -ne $targetPid -or -not [AvenloWin32Capture]::IsWindowVisible($hwnd)'
    + ' -or [AvenloWin32Capture]::IsIconic($hwnd)) { throw "目标窗口已变化" }',
]

const VISIBLE_WINDOW_CROP = [
  '    $extended = New-Object AvenloWin32Capture+RECT',
  '    if ([AvenloWin32Capture]::DwmGetWindowAttribute('
    + '$hwnd, [AvenloWin32Capture]::DWMWA_EXTENDED_FRAME_BOUNDS, [ref]$extended, 16) -eq 0) {',
  '      $visible = [Drawing.Rectangle]::FromLTRB($extended.Left, $extended.Top, $extended.Right, $extended.Bottom)',
  '      $visible = [Drawing.Rectangle]::Intersect($visible, $bounds)',
  '      if ($visible.Width -le 0 -or $visible.Height -le 0) { throw "目标窗口没有可见边界" }',
  '      $crop = [Drawing.Rectangle]::new(($visible.Left - $left), ($visible.Top - $top), $visible.Width, $visible.Height)',
  '    }',
]

/**
 * Build a DPI-aware, in-memory PNG capture command. A consented window uses its own drawing surface through
 * PrintWindow, with DWM clipping. A consented screen uses its explicit desktop rectangle.
 * @param targetPid - Optional process id owning a target window, which takes precedence over a screen scope.
 * @param maxDimension - Maximum width or height of the emitted image (64–4096).
 * @param scope - Explicit desktop rectangle, which defaults to the primary screen.
 * @param window - Optional expected identity rechecked before and after capture.
 * @returns PowerShell command string passed to `-Command`.
 */
export function buildPowerShellScreenshotQuery(
  targetPid?: number,
  maxDimension: number = MAX_SCREENSHOT_DIMENSION,
  scope: ScreenScope = { kind: 'primary', label: 'screen' },
  window?: Pick<ObservedWindow, 'title' | 'processName'>,
): string {
  const safeMaxDim = Math.min(MAX_SCREENSHOT_DIMENSION, Math.max(64, Math.trunc(maxDimension)))
  if (targetPid !== undefined && (!Number.isSafeInteger(targetPid) || targetPid < 1 || targetPid > 0xffffffff)) {
    throw new ObservationError('INVALID_TARGET', 'observation: 窗口进程 ID 无效')
  }

  return [
    '$ErrorActionPreference = "Stop"',
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    'try {',
    '  Add-Type -AssemblyName System.Drawing',
    ...(targetPid === undefined ? ['  Add-Type -AssemblyName System.Windows.Forms'] : []),
    ...CAPTURE_WIN32,
    ...(targetPid === undefined ? screenBounds(scope) : windowBounds(targetPid, window)),
    `  $maxDim = ${String(safeMaxDim)}`,
    '  $left = $bounds.X; $top = $bounds.Y; $width = $bounds.Width; $height = $bounds.Height',
    `  if ($width -le 0 -or $height -le 0 -or [long]$width * [long]$height -gt ${String(MAX_RAW_SCREENSHOT_PIXELS)})`
      + ' { throw "捕获区域尺寸超过保护上限" }',
    '  $rawBmp = [Drawing.Bitmap]::new($width, $height, [Drawing.Imaging.PixelFormat]::Format24bppRgb)',
    '  $outBmp = $rawBmp',
    '  try {',
    '    $graphics = [Drawing.Graphics]::FromImage($rawBmp)',
    '    try {',
    ...(targetPid === undefined
      ? ['      $graphics.CopyFromScreen($left, $top, 0, 0, $bounds.Size, [Drawing.CopyPixelOperation]::SourceCopy)']
      : CAPTURE_WINDOW),
    '    } finally { $graphics.Dispose() }',
    ...(targetPid !== undefined && window !== undefined ? [
      '    $proc.Refresh()',
      '    if ($proc.MainWindowHandle -ne $hwnd -or $proc.MainWindowTitle.Trim() -cne $identity.title) { throw "已授权窗口已变化" }',
    ] : []),
    '    $crop = [Drawing.Rectangle]::new(0, 0, $width, $height)',
    ...(targetPid === undefined ? [] : VISIBLE_WINDOW_CROP),
    '    $outW = $crop.Width; $outH = $crop.Height',
    '    if ($outW -gt $maxDim -or $outH -gt $maxDim) {',
    '      $scale = [Math]::Min($maxDim / [double]$outW, $maxDim / [double]$outH)',
    '      $outW = [Math]::Max(1, [int][Math]::Round($outW * $scale))',
    '      $outH = [Math]::Max(1, [int][Math]::Round($outH * $scale))',
    '    }',
    '    if ($crop.X -ne 0 -or $crop.Y -ne 0 -or $outW -ne $width -or $outH -ne $height) {',
    '      $outBmp = [Drawing.Bitmap]::new($outW, $outH, [Drawing.Imaging.PixelFormat]::Format24bppRgb)',
    '      $scaledGraphics = [Drawing.Graphics]::FromImage($outBmp)',
    '      try {',
    '        $scaledGraphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBilinear',
    '        $destination = [Drawing.Rectangle]::new(0, 0, $outW, $outH)',
    '        $scaledGraphics.DrawImage($rawBmp, $destination, $crop, [Drawing.GraphicsUnit]::Pixel)',
    '      } finally { $scaledGraphics.Dispose() }',
    '    }',
    '    $stream = [IO.MemoryStream]::new()',
    '    try {',
    '      $outBmp.Save($stream, [Drawing.Imaging.ImageFormat]::Png)',
    '      $capLeft = $left + $crop.X; $capTop = $top + $crop.Y',
    '      $shotPayload = @{ ok = $true; width = $outW; height = $outH;',
    '        captureLeft = $capLeft; captureTop = $capTop; cropWidth = $crop.Width; cropHeight = $crop.Height;',
    ...(targetPid === undefined ? [] : ['        pid = [int64]$targetPid; hwnd = [int64]$hwnd.ToInt64();']),
    '        pngBase64 = [Convert]::ToBase64String($stream.ToArray()) }',
    '      $shotPayload | ConvertTo-Json -Compress',
    '    } finally { $stream.Dispose() }',
    '  } finally {',
    '    if (-not [object]::ReferenceEquals($outBmp, $rawBmp)) { $outBmp.Dispose() }',
    '    $rawBmp.Dispose()',
    '  }',
    '} catch {',
    '  @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress',
    '}',
  ].join('\n')
}

/**
 * Build a standalone read-only Windows UI Automation tree query confined to a consented window or screen scope.
 * @param targetPid - Optional process ID of an explicitly consented target window.
 * @param scope - Explicit desktop scope (`primary`, `all`, or numbered `monitor`).
 * @param window - Optional expected window title and process identity rechecked before and after traversal.
 * @returns PowerShell command string passed to `-Command`.
 */
export function buildPowerShellUiTreeQuery(
  targetPid?: number,
  scope: ScreenScope = { kind: 'primary', label: 'screen' },
  window?: Pick<ObservedWindow, 'title' | 'processName'>,
): string {
  if (targetPid !== undefined && (!Number.isSafeInteger(targetPid) || targetPid < 1 || targetPid > 0xffffffff)) {
    throw new ObservationError('INVALID_TARGET', 'observation: 窗口进程 ID 无效')
  }
  const expected = window === undefined ? undefined : Buffer.from(JSON.stringify(window), 'utf8').toString('base64')
  return [
    '$ErrorActionPreference = "Stop"',
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    'try {',
    ...BOOTSTRAP_WIN32_AND_UIA.map(line => `  ${line}`),
    ...(targetPid !== undefined
      ? [
        `  $targetPid = [uint32]${String(targetPid)}`,
        '  $proc = Get-Process -Id ([int]$targetPid) -ErrorAction Stop',
        '  $hwnd = $proc.MainWindowHandle',
        ...(expected === undefined
          ? ['  $expTitle = ""; $expProc = ""']
          : [
            `  $identity = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${expected}')) | ConvertFrom-Json`,
            '  $expTitle = [string]$identity.title; $expProc = [string]$identity.processName',
          ]),
        '  [AvenloUiaHelper]::InspectWindow($hwnd, $targetPid, $expTitle, $expProc)',
      ]
      : [
        '  $hwnd = [AvenloWin32Capture]::GetForegroundWindow()',
        '  if ($hwnd -eq [IntPtr]::Zero) {',
        '    @{ ok = $false; omittedReason = "foreground_window_unavailable" } | ConvertTo-Json -Compress',
        '  } else {',
        ...(scope.kind === 'primary'
          ? [
            '    $inScope = ([System.Windows.Forms.Screen]::FromHandle($hwnd)).Primary',
          ]
          : scope.kind === 'monitor'
            ? [
              '    $inScope = ([System.Windows.Forms.Screen]::FromHandle($hwnd)).DeviceName'
                + `.EndsWith('DISPLAY${String(scope.number)}', [StringComparison]::OrdinalIgnoreCase)`,
            ]
            : ['    $inScope = $true']),
        '    if (-not $inScope) {',
        '      @{ ok = $false; omittedReason = "foreground_window_outside_consented_screen" } | ConvertTo-Json -Compress',
        '    } else {',
        '      [uint32]$fgPid = 0',
        '      [void][AvenloWin32Capture]::GetWindowThreadProcessId($hwnd, [ref]$fgPid)',
        '      [AvenloUiaHelper]::InspectWindow($hwnd, $fgPid, "", "")',
        '    }',
        '  }',
      ]),
    '} catch {',
    '  @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress',
    '}',
  ].join('\n')
}

/**
 * Build the one-time bootstrap script executed by {@link PersistentPowerShellHost}.
 * Compiles `AvenloWin32Capture` and `AvenloUiaHelper` in a single `Add-Type -TypeDefinition` block,
 * then processes newline-delimited JSON requests (`windows`, `screen`, `uia`, `act`) over `stdin`/`stdout`.
 * @returns PowerShell bootstrap script passed to `-Command`.
 */
export function buildPersistentPowerShellBootstrapScript(): string {
  return [
    '$ErrorActionPreference = "Stop"',
    '[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)',
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    ...BOOTSTRAP_WIN32_AND_UIA,
    'function Invoke-AvenloWindows($req) {',
    '  $limit = [Math]::Min(100, [Math]::Max(1, [int]$req.limit))',
    '  $scopeKind = [string]$req.scopeKind',
    '  $monitorNum = if ($null -ne $req.monitorNumber) { [int]$req.monitorNumber } else { 0 }',
    '  $procs = Get-Process | Where-Object {',
    '    if (-not $_.MainWindowTitle) { return $false }',
    '    if ($scopeKind -eq "primary") {',
    '      return $_.MainWindowHandle -ne [IntPtr]::Zero -and ([System.Windows.Forms.Screen]::FromHandle($_.MainWindowHandle)).Primary',
    '    }',
    '    if ($scopeKind -eq "monitor") {',
    '      return $_.MainWindowHandle -ne [IntPtr]::Zero'
      + ' -and ([System.Windows.Forms.Screen]::FromHandle($_.MainWindowHandle)).DeviceName'
      + '.EndsWith("DISPLAY$monitorNum", [StringComparison]::OrdinalIgnoreCase)',
    '    }',
    '    return $true',
    '  } | Select-Object -First $limit Id,ProcessName,MainWindowTitle',
    '  $raw = if ($null -eq $procs) { "" } else { [string]($procs | ConvertTo-Json -Compress) }',
    '  return @{ stdout = $raw }',
    '}',
    'function Invoke-AvenloScreen($req) {',
    '  try {',
    '    $maxDim = [Math]::Min(4096, [Math]::Max(64, [int]$req.maxDimension))',
    '    $hasPid = $null -ne $req.targetPid',
    '    if ($hasPid) {',
    '      $targetPid = [int64]$req.targetPid',
    '      $proc = Get-Process -Id $targetPid -ErrorAction Stop',
    '      if ($null -ne $req.window) {',
    '        if ($proc.MainWindowTitle.Trim() -cne [string]$req.window.title'
      + ' -or $proc.ProcessName.Trim() -ine [string]$req.window.processName) { throw "已授权窗口已变化" }',
    '      }',
    '      $hwnd = $proc.MainWindowHandle',
    '      if ($hwnd -eq [IntPtr]::Zero -or -not [AvenloWin32Capture]::IsWindowVisible($hwnd)'
      + ' -or [AvenloWin32Capture]::IsIconic($hwnd)) { throw "目标窗口不可见或已最小化" }',
    '      $rect = New-Object AvenloWin32Capture+RECT',
    '      if (-not [AvenloWin32Capture]::GetWindowRect($hwnd, [ref]$rect)) { throw "无法读取目标窗口坐标" }',
    '      $bounds = [Drawing.Rectangle]::FromLTRB($rect.Left, $rect.Top, $rect.Right, $rect.Bottom)',
    '    } else {',
    '      $scopeKind = [string]$req.scopeKind',
    '      if ($scopeKind -eq "all") {',
    '        $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen',
    '      } elseif ($scopeKind -eq "monitor") {',
    '        $monitorNum = [int]$req.monitorNumber',
    '        $screen = [System.Windows.Forms.Screen]::AllScreens | Where-Object {'
      + ' $_.DeviceName.EndsWith("DISPLAY$monitorNum", [StringComparison]::OrdinalIgnoreCase)'
      + ' } | Select-Object -First 1',
    '        if ($null -eq $screen) { throw "指定屏幕不可用" }',
    '        $bounds = $screen.Bounds',
    '      } else {',
    '        $screen = [System.Windows.Forms.Screen]::PrimaryScreen',
    '        if ($null -eq $screen) { throw "指定屏幕不可用" }',
    '        $bounds = $screen.Bounds',
    '      }',
    '    }',
    '    $left = $bounds.X; $top = $bounds.Y; $width = $bounds.Width; $height = $bounds.Height',
    `    if ($width -le 0 -or $height -le 0 -or [long]$width * [long]$height -gt ${String(MAX_RAW_SCREENSHOT_PIXELS)})`
      + ' { throw "捕获区域尺寸超过保护上限" }',
    '    $rawBmp = [Drawing.Bitmap]::new($width, $height, [Drawing.Imaging.PixelFormat]::Format24bppRgb)',
    '    $outBmp = $rawBmp',
    '    try {',
    '      $graphics = [Drawing.Graphics]::FromImage($rawBmp)',
    '      try {',
    '        if ($hasPid) {',
    ...CAPTURE_WINDOW.map(line => `    ${line}`),
    '        } else {',
    '          $graphics.CopyFromScreen($left, $top, 0, 0, $bounds.Size, [Drawing.CopyPixelOperation]::SourceCopy)',
    '        }',
    '      } finally { $graphics.Dispose() }',
    '      if ($hasPid -and $null -ne $req.window) {',
    '        $proc.Refresh()',
    '        if ($proc.MainWindowHandle -ne $hwnd'
      + ' -or $proc.MainWindowTitle.Trim() -cne [string]$req.window.title) { throw "已授权窗口已变化" }',
    '      }',
    '      $crop = [Drawing.Rectangle]::new(0, 0, $width, $height)',
    '      if ($hasPid) {',
    ...VISIBLE_WINDOW_CROP.map(line => `    ${line}`),
    '      }',
    '      $outW = $crop.Width; $outH = $crop.Height',
    '      if ($outW -gt $maxDim -or $outH -gt $maxDim) {',
    '        $scale = [Math]::Min($maxDim / [double]$outW, $maxDim / [double]$outH)',
    '        $outW = [Math]::Max(1, [int][Math]::Round($outW * $scale))',
    '        $outH = [Math]::Max(1, [int][Math]::Round($outH * $scale))',
    '      }',
    '      if ($crop.X -ne 0 -or $crop.Y -ne 0 -or $outW -ne $width -or $outH -ne $height) {',
    '        $outBmp = [Drawing.Bitmap]::new($outW, $outH, [Drawing.Imaging.PixelFormat]::Format24bppRgb)',
    '        $scaledGraphics = [Drawing.Graphics]::FromImage($outBmp)',
    '        try {',
    '          $scaledGraphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBilinear',
    '          $destination = [Drawing.Rectangle]::new(0, 0, $outW, $outH)',
    '          $scaledGraphics.DrawImage($rawBmp, $destination, $crop, [Drawing.GraphicsUnit]::Pixel)',
    '        } finally { $scaledGraphics.Dispose() }',
    '      }',
    '      $stream = [IO.MemoryStream]::new()',
    '      try {',
    '        $outBmp.Save($stream, [Drawing.Imaging.ImageFormat]::Png)',
    '        $capLeft = $left + $crop.X; $capTop = $top + $crop.Y',
    '        $shotMap = @{ ok = $true; width = $outW; height = $outH;',
    '          captureLeft = $capLeft; captureTop = $capTop; cropWidth = $crop.Width; cropHeight = $crop.Height;',
    '          pngBase64 = [Convert]::ToBase64String($stream.ToArray()) }',
    '        if ($hasPid) { $shotMap.pid = [int64]$targetPid; $shotMap.hwnd = [int64]$hwnd.ToInt64() }',
    '        $shot = $shotMap | ConvertTo-Json -Compress',
    '        return @{ stdout = [string]$shot }',
    '      } finally { $stream.Dispose() }',
    '    } finally {',
    '      if (-not [object]::ReferenceEquals($outBmp, $rawBmp)) { $outBmp.Dispose() }',
    '      $rawBmp.Dispose()',
    '    }',
    '  } catch {',
    '    $failed = @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress',
    '    return @{ stdout = [string]$failed }',
    '  }',
    '}',
    'function Invoke-AvenloUia($req) {',
    '  try {',
    '    if ($null -ne $req.targetPid) {',
    '      $targetPid = [uint32]$req.targetPid',
    '      $proc = Get-Process -Id ([int]$targetPid) -ErrorAction Stop',
    '      $hwnd = $proc.MainWindowHandle',
    '      $expTitle = if ($null -ne $req.window) { [string]$req.window.title } else { "" }',
    '      $expProc = if ($null -ne $req.window) { [string]$req.window.processName } else { "" }',
    '      $raw = [AvenloUiaHelper]::InspectWindow($hwnd, $targetPid, $expTitle, $expProc)',
    '      return @{ stdout = [string]$raw }',
    '    }',
    '    $hwnd = [AvenloWin32Capture]::GetForegroundWindow()',
    '    if ($hwnd -eq [IntPtr]::Zero) {',
    '      $empty = @{ ok = $false; omittedReason = "foreground_window_unavailable" } | ConvertTo-Json -Compress',
    '      return @{ stdout = [string]$empty }',
    '    }',
    '    $scopeKind = [string]$req.scopeKind',
    '    $inScope = $true',
    '    if ($scopeKind -eq "primary") {',
    '      $inScope = ([System.Windows.Forms.Screen]::FromHandle($hwnd)).Primary',
    '    } elseif ($scopeKind -eq "monitor") {',
    '      $monitorNum = [int]$req.monitorNumber',
    '      $inScope = ([System.Windows.Forms.Screen]::FromHandle($hwnd)).DeviceName'
      + '.EndsWith("DISPLAY$monitorNum", [StringComparison]::OrdinalIgnoreCase)',
    '    }',
    '    if (-not $inScope) {',
    '      $outScope = @{ ok = $false; omittedReason = "foreground_window_outside_consented_screen" } | ConvertTo-Json -Compress',
    '      return @{ stdout = [string]$outScope }',
    '    }',
    '    [uint32]$fgPid = 0',
    '    [void][AvenloWin32Capture]::GetWindowThreadProcessId($hwnd, [ref]$fgPid)',
    '    $raw = [AvenloUiaHelper]::InspectWindow($hwnd, $fgPid, "", "")',
    '    return @{ stdout = [string]$raw }',
    '  } catch {',
    '    $failed = @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress',
    '    return @{ stdout = [string]$failed }',
    '  }',
    '}',
    'function Invoke-AvenloAct($req) {',
    '  $act = $req.action',
    '  $kind = [string]$act.kind',
    '  $hasTargetPid = $null -ne $req.targetPid',
    '  $targetPid = if ($hasTargetPid) { [uint32]$req.targetPid } else { [uint32]0 }',
    '  $expTitle = if ($hasTargetPid -and $null -ne $req.window) { [string]$req.window.title } else { "" }',
    '  $expProc = if ($hasTargetPid -and $null -ne $req.window) { [string]$req.window.processName } else { "" }',
    '  if ($kind -eq "click") {',
    '    $x = [int][Math]::Round([double]$act.x); $y = [int][Math]::Round([double]$act.y)',
    '    if ($hasTargetPid) { [AvenloWin32Capture]::AssertPointMatches($x, $y, $targetPid, $expTitle, $expProc) }',
    '    else { if ($null -eq [System.Windows.Forms.Screen]::PrimaryScreen -or -not [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Contains($x, $y)) { throw "控制坐标超出已授权主屏幕范围" } }',
    '    $btn = if ([string]::IsNullOrEmpty([string]$act.button)) { "left" } else { [string]$act.button }',
    '    [AvenloWin32Capture]::SendMouseClick($x, $y, $btn, $false)',
    '    return @{ receipt = @{ performed = "click"; x = $x; y = $y; button = $btn } }',
    '  }',
    '  if ($kind -eq "double_click") {',
    '    $x = [int][Math]::Round([double]$act.x); $y = [int][Math]::Round([double]$act.y)',
    '    if ($hasTargetPid) { [AvenloWin32Capture]::AssertPointMatches($x, $y, $targetPid, $expTitle, $expProc) }',
    '    else { if ($null -eq [System.Windows.Forms.Screen]::PrimaryScreen -or -not [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Contains($x, $y)) { throw "控制坐标超出已授权主屏幕范围" } }',
    '    $btn = if ([string]::IsNullOrEmpty([string]$act.button)) { "left" } else { [string]$act.button }',
    '    [AvenloWin32Capture]::SendMouseClick($x, $y, $btn, $true)',
    '    return @{ receipt = @{ performed = "double_click"; x = $x; y = $y; button = $btn } }',
    '  }',
    '  if ($kind -eq "scroll") {',
    '    $hasCoords = ($null -ne $act.x) -and ($null -ne $act.y)',
    '    $sx = if ($hasCoords) { [int][Math]::Round([double]$act.x) } else { 0 }',
    '    $sy = if ($hasCoords) { [int][Math]::Round([double]$act.y) } else { 0 }',
    '    if ($hasTargetPid) {',
    '      if ($hasCoords) { [AvenloWin32Capture]::AssertPointMatches($sx, $sy, $targetPid, $expTitle, $expProc) }',
    '      else { [AvenloWin32Capture]::AssertForegroundMatches($targetPid, $expTitle, $expProc) }',
    '    } elseif ($hasCoords) {',
    '      if ($null -eq [System.Windows.Forms.Screen]::PrimaryScreen -or -not [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Contains($sx, $sy)) { throw "控制坐标超出已授权主屏幕范围" }',
    '    } else {',
    '      $fgScroll = [AvenloWin32Capture]::GetForegroundWindow()',
    '      if ($fgScroll -eq [IntPtr]::Zero -or -not ([System.Windows.Forms.Screen]::FromHandle($fgScroll)).Primary) { throw "当前前台窗口不在已授权主屏幕范围内" }',
    '    }',
    '    $dx = if ($null -ne $act.deltaX) { [double]$act.deltaX } else { 0.0 }',
    '    $dy = if ($null -ne $act.deltaY) { [double]$act.deltaY } else { 0.0 }',
    '    [AvenloWin32Capture]::SendMouseScroll($hasCoords, $sx, $sy, $dx, $dy)',
    '    return @{ receipt = @{ performed = "scroll"; deltaX = $dx; deltaY = $dy } }',
    '  }',
    '  if ($kind -eq "type_text") {',
    '    if ($hasTargetPid) { [AvenloWin32Capture]::AssertForegroundMatches($targetPid, $expTitle, $expProc) }',
    '    else {',
    '      $fgType = [AvenloWin32Capture]::GetForegroundWindow()',
    '      if ($fgType -eq [IntPtr]::Zero -or -not ([System.Windows.Forms.Screen]::FromHandle($fgType)).Primary) { throw "当前前台窗口不在已授权主屏幕范围内" }',
    '    }',
    '    [AvenloWin32Capture]::SendUnicodeText([string]$act.text)',
    '    return @{ receipt = @{ performed = "type_text" } }',
    '  }',
    '  if ($kind -eq "press_key") {',
    '    if ($hasTargetPid) { [AvenloWin32Capture]::AssertForegroundMatches($targetPid, $expTitle, $expProc) }',
    '    else {',
    '      $fgKey = [AvenloWin32Capture]::GetForegroundWindow()',
    '      if ($fgKey -eq [IntPtr]::Zero -or -not ([System.Windows.Forms.Screen]::FromHandle($fgKey)).Primary) { throw "当前前台窗口不在已授权主屏幕范围内" }',
    '    }',
    '    [AvenloWin32Capture]::AssertForegroundNotElevated()',
    '    $sendKey = if ([string]::IsNullOrEmpty([string]$act.sendKey)) {'
      + ' ([string]$act.key) -replace "([+^%~(){}\\[\\]])", \'{$1}\' } else { [string]$act.sendKey }',
    '    if ([string]::IsNullOrEmpty($sendKey) -or ($sendKey -match "^[+^%]") -or (-not ($sendKey -match "^\\{[^}]+\\}$" -or $sendKey.Length -eq 1))) { throw "press_key 仅允许单个合法按键序列" }',
    '    [System.Windows.Forms.SendKeys]::SendWait($sendKey)',
    '    return @{ receipt = @{ performed = "press_key"; key = [string]$act.key } }',
    '  }',
    '  if ($kind -eq "hotkey") {',
    '    if ($hasTargetPid) { [AvenloWin32Capture]::AssertForegroundMatches($targetPid, $expTitle, $expProc) }',
    '    else {',
    '      $fgHot = [AvenloWin32Capture]::GetForegroundWindow()',
    '      if ($fgHot -eq [IntPtr]::Zero -or -not ([System.Windows.Forms.Screen]::FromHandle($fgHot)).Primary) { throw "当前前台窗口不在已授权主屏幕范围内" }',
    '    }',
    '    $vkItems = @($act.hotkeyVks)',
    '    if ($vkItems.Count -lt 1) { throw "hotkey 缺少按键序列" }',
    '    $vks = New-Object uint16[] $vkItems.Count',
    '    $exts = New-Object bool[] $vkItems.Count',
    '    for ($i = 0; $i -lt $vkItems.Count; $i++) {',
    '      $vks[$i] = [uint16]$vkItems[$i].vk',
    '      $exts[$i] = [bool]$vkItems[$i].extended',
    '    }',
    '    if ($hasTargetPid) {',
    '      $hasWin = ($vks -contains [uint16]0x5B) -or ($vks -contains [uint16]0x5C)',
    '      $hasAlt = ($vks -contains [uint16]0x12) -or ($vks -contains [uint16]0xA5)',
    '      $hasCtrl = ($vks -contains [uint16]0x11) -or ($vks -contains [uint16]0xA3)',
    '      if ($hasWin -or ($hasAlt -and (($vks -contains [uint16]0x09) -or ($vks -contains [uint16]0x1B) -or ($vks -contains [uint16]0x73) -or ($vks -contains [uint16]0x20))) -or ($hasCtrl -and ($vks -contains [uint16]0x1B)) -or ($hasCtrl -and $hasAlt -and ($vks -contains [uint16]0x2E))) {',
    '        throw "窗口级控制禁止发送切窗或系统壳层热键"',
    '      }',
    '    }',
    '    [AvenloWin32Capture]::SendHotkey($vks, $exts)',
    '    return @{ receipt = @{ performed = "hotkey" } }',
    '  }',
    '  throw "不支持的控制动作: $kind"',
    '}',
    'function Invoke-AvenloSense($req) {',
    '  $raw = [AvenloWin32Capture]::SenseForegroundJson()',
    '  return @{ stdout = [string]$raw }',
    '}',
    'function Invoke-AvenloWatchThumb($req) {',
    '  try {',
    '    $includeFrame = [bool]$req.includeFrame',
    '    $hasPid = $null -ne $req.targetPid',
    '    if ($hasPid) {',
    '      $targetPid = [int64]$req.targetPid',
    '      $proc = Get-Process -Id $targetPid -ErrorAction Stop',
    '      if ($null -ne $req.window) {',
    '        if ($proc.MainWindowTitle.Trim() -cne [string]$req.window.title'
      + ' -or $proc.ProcessName.Trim() -ine [string]$req.window.processName) { throw "已授权窗口已变化" }',
    '      }',
    '      $hwnd = $proc.MainWindowHandle',
    '      if ($hwnd -eq [IntPtr]::Zero -or -not [AvenloWin32Capture]::IsWindowVisible($hwnd)'
      + ' -or [AvenloWin32Capture]::IsIconic($hwnd)) { throw "目标窗口不可见或已最小化" }',
    '      $rect = New-Object AvenloWin32Capture+RECT',
    '      if (-not [AvenloWin32Capture]::GetWindowRect($hwnd, [ref]$rect)) { throw "无法读取目标窗口坐标" }',
    '      $bounds = [Drawing.Rectangle]::FromLTRB($rect.Left, $rect.Top, $rect.Right, $rect.Bottom)',
    '    } else {',
    '      $scopeKind = [string]$req.scopeKind',
    '      if ($scopeKind -eq "all") {',
    '        $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen',
    '      } elseif ($scopeKind -eq "monitor") {',
    '        $monitorNum = [int]$req.monitorNumber',
    '        $screen = [System.Windows.Forms.Screen]::AllScreens | Where-Object {'
      + ' $_.DeviceName.EndsWith("DISPLAY$monitorNum", [StringComparison]::OrdinalIgnoreCase)'
      + ' } | Select-Object -First 1',
    '        if ($null -eq $screen) { throw "指定屏幕不可用" }',
    '        $bounds = $screen.Bounds',
    '      } else {',
    '        $screen = [System.Windows.Forms.Screen]::PrimaryScreen',
    '        if ($null -eq $screen) { throw "指定屏幕不可用" }',
    '        $bounds = $screen.Bounds',
    '      }',
    '    }',
    '    $left = $bounds.X; $top = $bounds.Y; $width = $bounds.Width; $height = $bounds.Height',
    `    if ($width -le 0 -or $height -le 0 -or [long]$width * [long]$height -gt ${String(MAX_RAW_SCREENSHOT_PIXELS)}) { throw "捕获区域超限" }`,
    '    $rawBmp = [Drawing.Bitmap]::new($width, $height, [Drawing.Imaging.PixelFormat]::Format24bppRgb)',
    '    try {',
    '      $g = [Drawing.Graphics]::FromImage($rawBmp)',
    '      try {',
    '        if ($hasPid) {',
    ...CAPTURE_WINDOW.map(line => `    ${line}`),
    '        } else {',
    '          $g.CopyFromScreen($left, $top, 0, 0, $bounds.Size, [Drawing.CopyPixelOperation]::SourceCopy)',
    '        }',
    '      } finally { $g.Dispose() }',
    '      if ($hasPid -and $null -ne $req.window) {',
    '        $proc.Refresh()',
    '        if ($proc.MainWindowHandle -ne $hwnd'
      + ' -or $proc.MainWindowTitle.Trim() -cne [string]$req.window.title) { throw "已授权窗口已变化" }',
    '      }',
    '      $crop = [Drawing.Rectangle]::new(0, 0, $width, $height)',
    '      if ($hasPid) {',
    ...VISIBLE_WINDOW_CROP.map(line => `    ${line}`),
    '      }',
    '      $thumb = [Drawing.Bitmap]::new(64, 36, [Drawing.Imaging.PixelFormat]::Format24bppRgb)',
    '      $lumaBytes = New-Object byte[] 2304',
    '      try {',
    '        $tg = [Drawing.Graphics]::FromImage($thumb)',
    '        try {',
    '          $tg.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::Bilinear',
    '          $tg.DrawImage($rawBmp, [Drawing.Rectangle]::new(0, 0, 64, 36), $crop, [Drawing.GraphicsUnit]::Pixel)',
    '        } finally { $tg.Dispose() }',
    '        $rect = [Drawing.Rectangle]::new(0, 0, 64, 36)',
    '        $bd = $thumb.LockBits($rect, [Drawing.Imaging.ImageLockMode]::ReadOnly, [Drawing.Imaging.PixelFormat]::Format24bppRgb)',
    '        try {',
    '          $stride = [Math]::Abs($bd.Stride)',
    '          $rgbBytes = New-Object byte[] ($stride * 36)',
    '          [System.Runtime.InteropServices.Marshal]::Copy($bd.Scan0, $rgbBytes, 0, $rgbBytes.Length)',
    '          $idx = 0',
    '          for ($y = 0; $y -lt 36; $y++) {',
    '            $rowOffset = $y * $stride',
    '            for ($x = 0; $x -lt 64; $x++) {',
    '              $px = $rowOffset + $x * 3',
    '              $b = [int]$rgbBytes[$px]',
    '              $g = [int]$rgbBytes[$px + 1]',
    '              $r = [int]$rgbBytes[$px + 2]',
    '              $lumaBytes[$idx] = [byte][Math]::Min(255, (($r * 77 + $g * 150 + $b * 29) -shr 8))',
    '              $idx++',
    '            }',
    '          }',
    '        } finally { $thumb.UnlockBits($bd) }',
    '      } finally { $thumb.Dispose() }',
    '      $payload = @{ ok = $true; lumaBase64 = [Convert]::ToBase64String($lumaBytes) }',
    '      if ($includeFrame) {',
    '        $maxDim = 1280',
    '        $outW = $crop.Width; $outH = $crop.Height',
    '        if ($outW -gt $maxDim -or $outH -gt $maxDim) {',
    '          $scale = [Math]::Min($maxDim / [double]$outW, $maxDim / [double]$outH)',
    '          $outW = [Math]::Max(1, [int][Math]::Round($outW * $scale))',
    '          $outH = [Math]::Max(1, [int][Math]::Round($outH * $scale))',
    '        }',
    '        $frameBmp = [Drawing.Bitmap]::new($outW, $outH, [Drawing.Imaging.PixelFormat]::Format24bppRgb)',
    '        try {',
    '          $fg = [Drawing.Graphics]::FromImage($frameBmp)',
    '          try {',
    '            $fg.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBilinear',
    '            $fg.DrawImage($rawBmp, [Drawing.Rectangle]::new(0, 0, $outW, $outH), $crop, [Drawing.GraphicsUnit]::Pixel)',
    '          } finally { $fg.Dispose() }',
    '          $ms = [IO.MemoryStream]::new()',
    '          try {',
    '            $frameBmp.Save($ms, [Drawing.Imaging.ImageFormat]::Png)',
    '            $payload.pngBase64 = [Convert]::ToBase64String($ms.ToArray())',
    '            $payload.width = $outW; $payload.height = $outH',
    '          } finally { $ms.Dispose() }',
    '        } finally { $frameBmp.Dispose() }',
    '      }',
    '      return @{ stdout = [string]($payload | ConvertTo-Json -Compress) }',
    '    } finally { $rawBmp.Dispose() }',
    '  } catch {',
    '    $failed = @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress',
    '    return @{ stdout = [string]$failed }',
    '  }',
    '}',
    'while ($null -ne ($line = [Console]::In.ReadLine())) {',
    '  if ([string]::IsNullOrWhiteSpace($line)) { continue }',
    '  $reqId = ""',
    '  try {',
    '    $req = $line | ConvertFrom-Json',
    '    $reqId = [string]$req.id',
    '    $op = [string]$req.op',
    '    if ($op -eq "windows") {',
    '      $res = Invoke-AvenloWindows $req',
    '      $outLine = @{ id = $reqId; ok = $true; stdout = $res.stdout } | ConvertTo-Json -Compress',
    '    } elseif ($op -eq "sense") {',
    '      $res = Invoke-AvenloSense $req',
    '      $outLine = @{ id = $reqId; ok = $true; stdout = $res.stdout } | ConvertTo-Json -Compress',
    '    } elseif ($op -eq "watch_thumb") {',
    '      $res = Invoke-AvenloWatchThumb $req',
    '      $outLine = @{ id = $reqId; ok = $true; stdout = $res.stdout } | ConvertTo-Json -Compress',
    '    } elseif ($op -eq "screen") {',
    '      $res = Invoke-AvenloScreen $req',
    '      $outLine = @{ id = $reqId; ok = $true; stdout = $res.stdout } | ConvertTo-Json -Compress',
    '    } elseif ($op -eq "uia") {',
    '      $res = Invoke-AvenloUia $req',
    '      $outLine = @{ id = $reqId; ok = $true; stdout = $res.stdout } | ConvertTo-Json -Compress',
    '    } elseif ($op -eq "act") {',
    '      $res = Invoke-AvenloAct $req',
    '      $outLine = @{ id = $reqId; ok = $true; receipt = $res.receipt } | ConvertTo-Json -Compress',
    '    } else {',
    '      throw "未知指令: $op"',
    '    }',
    '    [Console]::Out.WriteLine($outLine)',
    '    [Console]::Out.Flush()',
    '  } catch {',
    '    $errLine = @{ id = $reqId; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress',
    '    [Console]::Out.WriteLine($errLine)',
    '    [Console]::Out.Flush()',
    '  }',
    '}',
  ].join('\n')
}

/** Parsed outcome of {@link parsePowerShellScreenshotJson}. */
export type ParsedPowerShellScreenshot =
  | {
    readonly ok: true
    readonly pngBytes: Uint8Array
    readonly width: number
    readonly height: number
    readonly geometry?: CaptureGeometry
  }
  | {
    readonly ok: false
    readonly reason: string
  }

/**
 * Parse and validate Base64 PNG output emitted by {@link buildPowerShellScreenshotQuery}.
 * Rejects non-JSON, error envelopes, oversized dimensions/bytes, or invalid PNG headers without throwing.
 * Attaches {@link CaptureGeometry} when crop/origin fields are present while remaining compatible with legacy payloads.
 * @param stdout - Raw UTF-8 stdout from PowerShell.
 * @param maxDimension - Maximum allowed pixel width or height (default 4096).
 * @returns Validated PNG bytes + dimensions (+ optional geometry), or a structured fallback reason.
 */
export function parsePowerShellScreenshotJson(
  stdout: string,
  maxDimension: number = MAX_SCREENSHOT_DIMENSION,
): ParsedPowerShellScreenshot {
  const trimmed = stdout.trim()
  if (trimmed.length === 0) {
    return { ok: false, reason: '截图子进程返回空输出' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { ok: false, reason: '截图子进程输出不是合法 JSON' }
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, reason: '截图输出结构无效' }
  }
  if (parsed.ok === false) {
    const errText = typeof parsed.error === 'string' && parsed.error.trim().length > 0
      ? parsed.error.trim()
      : '当前桌面会话不支持屏幕捕获'
    return { ok: false, reason: errText }
  }
  if (parsed.ok !== true) {
    return { ok: false, reason: '未包含有效的截图状态标记' }
  }

  const width = parsed.width
  const height = parsed.height
  const pngBase64 = parsed.pngBase64
  const safeMax = Math.min(MAX_SCREENSHOT_DIMENSION, Math.max(64, Math.trunc(maxDimension)))

  if (
    typeof width !== 'number'
    || !Number.isInteger(width)
    || width < 1
    || width > safeMax
    || typeof height !== 'number'
    || !Number.isInteger(height)
    || height < 1
    || height > safeMax
  ) {
    return { ok: false, reason: `截图尺寸超出保护范围 (${String(width)}x${String(height)})` }
  }

  if (typeof pngBase64 !== 'string' || pngBase64.trim().length === 0) {
    return { ok: false, reason: '截图 Base64 数据为空' }
  }

  const cleanBase64 = pngBase64.replace(/\s+/gu, '')
  if (!/^[A-Za-z0-9+/]+=*$/u.test(cleanBase64)) {
    return { ok: false, reason: '截图 Base64 编码格式损坏' }
  }

  const decoded = new Uint8Array(Buffer.from(cleanBase64, 'base64'))
  if (decoded.byteLength === 0 || decoded.byteLength > MAX_SCREENSHOT_PNG_BYTES) {
    return { ok: false, reason: `截图 PNG 体积超出上限 (${String(decoded.byteLength)} 字节)` }
  }
  if (!hasPngSignature(decoded)) {
    return { ok: false, reason: '解码数据不是合法的 PNG 图像头' }
  }

  const captureLeft = parsed.captureLeft
  const captureTop = parsed.captureTop
  const cropWidth = parsed.cropWidth
  const cropHeight = parsed.cropHeight
  let geometry: CaptureGeometry | undefined
  if (
    typeof captureLeft === 'number'
    && Number.isSafeInteger(captureLeft)
    && typeof captureTop === 'number'
    && Number.isSafeInteger(captureTop)
    && typeof cropWidth === 'number'
    && Number.isSafeInteger(cropWidth)
    && cropWidth >= 1
    && typeof cropHeight === 'number'
    && Number.isSafeInteger(cropHeight)
    && cropHeight >= 1
  ) {
    const pid = typeof parsed.pid === 'number' && Number.isSafeInteger(parsed.pid) && parsed.pid >= 1
      ? parsed.pid
      : undefined
    const hwnd = typeof parsed.hwnd === 'number' && Number.isSafeInteger(parsed.hwnd) && parsed.hwnd !== 0
      ? parsed.hwnd
      : undefined
    const capturedAt = typeof parsed.capturedAt === 'string' && parsed.capturedAt.trim().length > 0
      ? parsed.capturedAt.trim()
      : new Date().toISOString()
    geometry = {
      captureLeft,
      captureTop,
      cropWidth,
      cropHeight,
      outputWidth: width,
      outputHeight: height,
      capturedAt,
      ...(pid === undefined ? {} : { pid }),
      ...(hwnd === undefined ? {} : { hwnd }),
    }
  }

  return {
    ok: true,
    pngBytes: decoded,
    width,
    height,
    ...(geometry === undefined ? {} : { geometry }),
  }
}

/**
 * Parse `ConvertTo-Json -Compress` output (empty string, single object, or array) into validated {@link ObservedWindow} entries.
 * @param stdout - Raw UTF-8 stdout returned by PowerShell.
 * @returns Validated visible windows with non-empty titles.
 */
export function parsePowerShellWindowsJson(stdout: string): ObservedWindow[] {
  const trimmed = stdout.trim()
  if (trimmed.length === 0) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (error: unknown) {
    throw new ObservationError('BACKEND_FAILED', 'observation: 无法解析本地窗口列表 JSON 输出', { cause: error })
  }
  const rows = Array.isArray(parsed) ? parsed : isPlainObject(parsed) ? [parsed] : []
  const windows: ObservedWindow[] = []
  for (const row of rows) {
    if (!isPlainObject(row)) continue
    const id = row.Id
    const processName = row.ProcessName
    const title = row.MainWindowTitle
    if (
      typeof id === 'number'
      && Number.isSafeInteger(id)
      && typeof processName === 'string'
      && typeof title === 'string'
      && title.trim().length > 0
    ) {
      windows.push({
        id,
        processName: processName.trim(),
        title: title.trim(),
      })
    }
  }
  return windows
}

/**
 * Parse raw JSON emitted by `op: 'sense'` into a {@link RawForegroundSenseSample}.
 * @param stdout - Raw JSON stdout from `Invoke-AvenloSense`.
 * @returns Validated sample or `null` when malformed.
 */
export function parsePowerShellSenseJson(stdout: string): RawForegroundSenseSample | null {
  const trimmed = stdout.trim()
  if (trimmed.length === 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!isPlainObject(parsed) || parsed.ok !== true) return null
  const pid = typeof parsed.pid === 'number' && Number.isFinite(parsed.pid) && parsed.pid >= 0
    ? Math.trunc(parsed.pid)
    : 0
  const processName = typeof parsed.processName === 'string' ? sanitizeUiText(parsed.processName, 80) : ''
  const title = typeof parsed.title === 'string' ? sanitizeUiText(parsed.title, 160) : ''
  const idleMs = typeof parsed.idleMs === 'number' && Number.isFinite(parsed.idleMs) && parsed.idleMs >= 0
    ? Math.trunc(parsed.idleMs)
    : 0
  const displayAffinity = typeof parsed.displayAffinity === 'number' && Number.isFinite(parsed.displayAffinity)
    ? Math.trunc(parsed.displayAffinity)
    : 0
  const notificationState = typeof parsed.notificationState === 'number' && Number.isFinite(parsed.notificationState)
    ? Math.trunc(parsed.notificationState)
    : 5
  return {
    pid,
    processName,
    title,
    idleMs,
    displayAffinity,
    notificationState,
  }
}

/**
 * Parse raw JSON emitted by `op: 'watch_thumb'` into a {@link RawWatchThumbnailSample}.
 * @param stdout - Raw JSON stdout from `Invoke-AvenloWatchThumb`.
 * @param fallbackTarget - Consented target label associated with this probe.
 * @returns Decoded `64x36` luma array (+ optional PNG bytes) or `null` when invalid.
 */
export function parsePowerShellWatchThumbJson(
  stdout: string,
  fallbackTarget = 'screen',
): RawWatchThumbnailSample | null {
  const trimmed = stdout.trim()
  if (trimmed.length === 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!isPlainObject(parsed) || parsed.ok !== true || typeof parsed.lumaBase64 !== 'string') {
    return null
  }
  const lumaBytes = new Uint8Array(Buffer.from(parsed.lumaBase64.replace(/\s+/gu, ''), 'base64'))
  if (lumaBytes.byteLength !== 64 * 36) return null
  if (typeof parsed.pngBase64 === 'string' && parsed.pngBase64.trim().length > 0) {
    const pngBytes = new Uint8Array(Buffer.from(parsed.pngBase64.replace(/\s+/gu, ''), 'base64'))
    if (pngBytes.byteLength > 0 && pngBytes.byteLength <= MAX_SCREENSHOT_PNG_BYTES && hasPngSignature(pngBytes)) {
      const width = typeof parsed.width === 'number' && Number.isInteger(parsed.width) && parsed.width > 0
        ? parsed.width
        : 1280
      const height = typeof parsed.height === 'number' && Number.isInteger(parsed.height) && parsed.height > 0
        ? parsed.height
        : 720
      return {
        target: fallbackTarget,
        luma64x36: lumaBytes,
        pngBytes,
        width,
        height,
      }
    }
  }
  return {
    target: fallbackTarget,
    luma64x36: lumaBytes,
  }
}
