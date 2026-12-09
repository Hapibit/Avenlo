/** Win32 key/hotkey validation and normalization, image-to-screen coordinate mapping, UI text scrubbing, and UIA tree parsing. */
import type { ScreenScope } from './screen-target.ts'
import { ObservationError } from './types.ts'
import type {
  CaptureGeometry,
  FocusedElementProbe,
  HotkeyVirtualKey,
  ObservedWindow,
  UiAutomationPatternName,
  UiElementNode,
  UiTreeSnapshot,
} from './types.ts'
import { BOOTSTRAP_WIN32_AND_UIA } from './win32-ps-bootstrap.ts'

/** Hard ceiling on UI Automation elements returned per snapshot. */
export const MAX_UI_TREE_ELEMENTS = 60
/** Hard ceiling on UI Automation nodes visited per BFS walk. */
export const MAX_UI_TREE_VISITED = 400
/** Maximum BFS depth walked from the consented window handle. */
export const MAX_UI_TREE_DEPTH = 6
/** Hard STA thread join timeout in milliseconds isolating UI Automation hangs. */
export const UI_TREE_TIMEOUT_MS = 2500
/** Maximum Unicode code points retained for UI Automation identifiers (`automationId`, `name`). */
export const MAX_UI_IDENTIFIER_CODEPOINTS = 120
/** Whitelisted UI Automation control pattern names surfaced on {@link UiElementNode.patterns}. */
export const ALLOWED_UIA_PATTERNS: readonly UiAutomationPatternName[] = [
  'Invoke',
  'Toggle',
  'SelectionItem',
  'ExpandCollapse',
  'Value',
] as const

const UIA_PATTERN_CANONICAL = new Map<string, UiAutomationPatternName>([
  ['invoke', 'Invoke'],
  ['invokepattern', 'Invoke'],
  ['toggle', 'Toggle'],
  ['togglepattern', 'Toggle'],
  ['selectionitem', 'SelectionItem'],
  ['selectionitempattern', 'SelectionItem'],
  ['expandcollapse', 'ExpandCollapse'],
  ['expandcollapsepattern', 'ExpandCollapse'],
  ['value', 'Value'],
  ['valuepattern', 'Value'],
])

function sanitizeUiPatterns(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const seen = new Set<UiAutomationPatternName>()
  const out: UiAutomationPatternName[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const key = sanitizeUiText(item, 48).replace(/[^a-z]/giu, '').toLowerCase()
    const canonical = UIA_PATTERN_CANONICAL.get(key)
    if (canonical !== undefined && !seen.has(canonical)) {
      seen.add(canonical)
      out.push(canonical)
    }
  }
  return out.length > 0 ? out : undefined
}

/**
 * Narrow an unknown value to a non-null, non-array plain object record.
 * @param value - Candidate decoded JSON value.
 * @returns `true` when `value` is a key-value object.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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

/**
 * Collapse control characters and whitespace from raw UI text and bound its length by Unicode code points.
 * @param raw - Candidate text emitted by Win32 window or UI Automation queries.
 * @param maxCodepoints - Maximum number of Unicode code points retained.
 * @returns Trimmed, single-line sanitized string.
 */
export function sanitizeUiText(raw: unknown, maxCodepoints: number): string {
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

/** Scrub obvious bearer tokens, API keys, and inline secret assignments from UIA text or action receipts. */
export function scrubUiSecretValue(value: string): string {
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
  const windowTitle = typeof parsed.windowTitle === 'string'
    ? sanitizeUiText(scrubUiSecretValue(parsed.windowTitle), 160)
    : ''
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
    const name = typeof candidate.name === 'string'
      ? sanitizeUiText(scrubUiSecretValue(candidate.name), MAX_UI_IDENTIFIER_CODEPOINTS)
      : ''
    const enabled = candidate.enabled !== false
    let automationId: string | undefined
    if (typeof candidate.automationId === 'string') {
      const sanitizedAutoId = sanitizeUiText(scrubUiSecretValue(candidate.automationId), MAX_UI_IDENTIFIER_CODEPOINTS)
      if (sanitizedAutoId.length > 0) {
        automationId = sanitizedAutoId
      }
    }
    const patterns = sanitizeUiPatterns(candidate.patterns)
    let scrubbedValue: string | undefined
    if (!isPassword && typeof candidate.value === 'string') {
      const sanitizedVal = sanitizeUiText(scrubUiSecretValue(candidate.value), MAX_UI_IDENTIFIER_CODEPOINTS)
      if (sanitizedVal.length > 0) {
        scrubbedValue = sanitizedVal
      }
    }
    elements.push({
      id,
      role,
      name,
      ...(automationId === undefined ? {} : { automationId }),
      ...(patterns === undefined ? {} : { patterns }),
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
 * Parse and sanitize lightweight foreground window + UIA focused element JSON emitted by `op: 'focus_probe'`.
 * Never retains raw secrets or password field contents.
 * @param raw - Raw UTF-8 JSON stdout returned by the focus probe helper.
 * @returns Sanitized {@link FocusedElementProbe}, or `null` when unavailable or invalid.
 */
export function parsePowerShellFocusProbeJson(raw: string): FocusedElementProbe | null {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!isPlainObject(parsed) || parsed.ok === false) return null
  const activeWindow = typeof parsed.activeWindow === 'string'
    ? sanitizeUiText(scrubUiSecretValue(parsed.activeWindow), 160)
    : ''
  const focusedElement = typeof parsed.focusedElement === 'string'
    ? sanitizeUiText(scrubUiSecretValue(parsed.focusedElement), 160)
    : ''
  if (activeWindow.length === 0 && focusedElement.length === 0) {
    return null
  }
  return {
    ...(activeWindow.length === 0 ? {} : { activeWindow }),
    ...(focusedElement.length === 0 ? {} : { focusedElement }),
  }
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
