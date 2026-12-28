/**
 * Pure PowerShell-free UI tree, coordinate-mapping, key/hotkey validation,
 * secret redaction, and snapshot parsing utilities for `@deepseek-ai/dsh-avenlo-observation`.
 */
import { ObservationError, toAbortedObservationError } from './types.ts'
import type {
  CaptureGeometry,
  FocusedElementProbe,
  HotkeyVirtualKey,
  ObservedWindow,
  RawForegroundSenseSample,
  RawWatchThumbnailSample,
  UiAutomationPatternName,
  UiElementNode,
  UiTreeSnapshot,
} from './types.ts'

/** Default maximum number of visible windows returned per enumeration. */
export const DEFAULT_WINDOW_LIMIT = 30
/** Default timeout in milliseconds for PNG screenshot capture. */
export const DEFAULT_SCREENSHOT_TIMEOUT_MS = 8000
/** Default maximum pixel width or height used for standard-detail screenshots. */
export const DEFAULT_STANDARD_SCREENSHOT_DIMENSION = 1568
/** Adaptive default maximum pixel width or height when `include_ui_tree=true` and `detail` is omitted. */
export const DEFAULT_UI_TREE_SCREENSHOT_DIMENSION = 1024
/** Supported raster image MIME types for observation screenshots. */
export type SupportedScreenshotMediaType = 'image/png' | 'image/jpeg' | 'image/webp'
/** Maximum pixel width or height allowed for captured PNG screenshots before proportional downscaling. */
export const MAX_SCREENSHOT_DIMENSION = 4096
/** Maximum PNG byte size accepted from local screenshot capture (10 MiB). */
export const MAX_SCREENSHOT_PNG_BYTES = 10 * 1024 * 1024
/** Default idle recycle timeout in milliseconds for resident worker processes. */
export const DEFAULT_PERSISTENT_IDLE_MS = 60_000

/** Hard ceiling on UI Automation elements returned per snapshot. */
export const MAX_UI_TREE_ELEMENTS = 90
/** Hard ceiling on UI Automation nodes visited per BFS walk. */
export const MAX_UI_TREE_VISITED = 1200
/** Maximum BFS depth walked from the consented window handle. */
export const MAX_UI_TREE_DEPTH = 14
/** Hard timeout in milliseconds isolating UI Automation hangs. */
export const UI_TREE_TIMEOUT_MS = 2500
/** Maximum Unicode code points retained for UI Automation identifiers (`automationId`, `name`). */
export const MAX_UI_IDENTIFIER_CODEPOINTS = 120
/** Maximum Unicode code points accepted for `ui_query` element filtering. */
export const MAX_UI_QUERY_CODEPOINTS = 80
/** Minimum bounded `wait` duration in milliseconds. */
export const MIN_WAIT_DURATION_MS = 50
/** Maximum bounded `wait` duration in milliseconds. */
export const MAX_WAIT_DURATION_MS = 5000
/** Maximum number of atomic sub-actions permitted inside a `batch` action. */
export const MAX_BATCH_STEPS = 6

/** Whitelisted UI Automation control pattern names surfaced on {@link UiElementNode.patterns}. */
export const ALLOWED_UIA_PATTERNS: readonly UiAutomationPatternName[] = [
  'Invoke',
  'Toggle',
  'SelectionItem',
  'ExpandCollapse',
  'Value',
] as const

/** Compact Set-of-Mark bounding box descriptor attached to screenshot annotations. */
export interface SomAnnotationElement {
  /** Compact element ID label (e.g. `'e1'`). */
  readonly id: string
  /** Physical desktop bounding rectangle in screen pixels. */
  readonly bounds: {
    readonly x: number
    readonly y: number
    readonly w: number
    readonly h: number
  }
}

/** Parsed outcome of {@link parseScreenshotJson} (and legacy alias {@link parsePowerShellScreenshotJson}). */
export type ParsedScreenshotEnvelope =
  | {
    readonly ok: true
    readonly pngBytes: Uint8Array
    readonly width: number
    readonly height: number
    readonly geometry?: CaptureGeometry
    readonly somAnnotated?: boolean
  }
  | {
    readonly ok: false
    readonly reason: string
  }

/** Compatibility type alias retained for callers importing `ParsedPowerShellScreenshot`. */
export type ParsedPowerShellScreenshot = ParsedScreenshotEnvelope

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
const JPEG_MAGIC = [0xff, 0xd8, 0xff] as const
const RIFF_MAGIC = [0x52, 0x49, 0x46, 0x46] as const
const WEBP_MAGIC = [0x57, 0x45, 0x42, 0x50] as const

function hasPngSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_MAGIC.length) return false
  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) return false
  }
  return true
}

function hasJpegSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < JPEG_MAGIC.length) return false
  for (let i = 0; i < JPEG_MAGIC.length; i += 1) {
    if (bytes[i] !== JPEG_MAGIC[i]) return false
  }
  return true
}

function hasWebpSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false
  for (let i = 0; i < RIFF_MAGIC.length; i += 1) {
    if (bytes[i] !== RIFF_MAGIC[i]) return false
  }
  for (let i = 0; i < WEBP_MAGIC.length; i += 1) {
    if (bytes[8 + i] !== WEBP_MAGIC[i]) return false
  }
  return true
}

/**
 * Inspect magic bytes of an image buffer and return its MIME type when PNG, JPEG, or WebP.
 * @param bytes - Encoded image buffer.
 * @returns Detected {@link SupportedScreenshotMediaType}, or `undefined` if unrecognized.
 */
export function detectImageMediaType(bytes: Uint8Array): SupportedScreenshotMediaType | undefined {
  if (hasPngSignature(bytes)) return 'image/png'
  if (hasJpegSignature(bytes)) return 'image/jpeg'
  if (hasWebpSignature(bytes)) return 'image/webp'
  return undefined
}

/**
 * Validate raw encoded screenshot bytes (PNG, JPEG, or WebP) and pixel dimensions without JSON serialization.
 * @param bytes - Encoded image bytes.
 * @param width - Reported pixel width.
 * @param height - Reported pixel height.
 * @param maxDimension - Maximum allowed pixel width or height (default 4096).
 * @returns Validated media type and integer dimensions, or structured error reason.
 */
export function validateImageBuffer(
  bytes: Uint8Array,
  width: number,
  height: number,
  maxDimension: number = MAX_SCREENSHOT_DIMENSION,
):
  | { readonly ok: true; readonly mediaType: SupportedScreenshotMediaType; readonly width: number; readonly height: number }
  | { readonly ok: false; readonly reason: string } {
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
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_SCREENSHOT_PNG_BYTES) {
    return { ok: false, reason: `截图体积超出上限 (${String(bytes.byteLength)} 字节)` }
  }
  const mediaType = detectImageMediaType(bytes)
  if (mediaType === undefined) {
    return { ok: false, reason: '解码数据不是合法的 PNG/JPEG/WebP 图像头' }
  }
  return { ok: true, mediaType, width, height }
}

/** Input accepted by {@link decodeBase64Screenshot} for direct binary screenshot validation. */
export interface DirectBase64ScreenshotInput {
  readonly ok?: boolean
  readonly error?: string
  readonly width: unknown
  readonly height: unknown
  readonly imageBase64: unknown
  readonly captureLeft?: unknown
  readonly captureTop?: unknown
  readonly cropWidth?: unknown
  readonly cropHeight?: unknown
  readonly pid?: unknown
  readonly hwnd?: unknown
  readonly capturedAt?: unknown
  readonly somAnnotated?: unknown
}

/**
 * Decode and validate a direct Base64 screenshot object without going through `JSON.stringify` / `JSON.parse`.
 * @param input - Structured image envelope returned by a worker or native driver.
 * @param maxDimension - Maximum allowed pixel width or height (default 4096).
 * @returns Validated bytes + dimensions (+ optional geometry), or a structured fallback reason.
 */
export function decodeBase64Screenshot(
  input: DirectBase64ScreenshotInput,
  maxDimension: number = MAX_SCREENSHOT_DIMENSION,
): ParsedScreenshotEnvelope {
  if (input.ok === false) {
    const errText = typeof input.error === 'string' && input.error.trim().length > 0
      ? input.error.trim()
      : '当前桌面会话不支持屏幕捕获'
    return { ok: false, reason: errText }
  }

  const width = input.width
  const height = input.height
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

  const raw = input.imageBase64
  if (typeof raw !== 'string' || raw.length === 0) {
    return { ok: false, reason: '截图 Base64 数据为空' }
  }
  let buf: Buffer | undefined
  if ((raw.length & 3) === 0 && Buffer.byteLength(raw, 'utf8') === raw.length && !raw.includes('-') && !raw.includes('_')) {
    let pad = 0
    if (raw.charCodeAt(raw.length - 1) === 0x3d) pad = raw.charCodeAt(raw.length - 2) === 0x3d ? 2 : 1
    const candidate = Buffer.from(raw, 'base64')
    if (candidate.byteLength === (raw.length / 4) * 3 - pad) buf = candidate
  }
  if (buf === undefined) {
    const cleanBase64 = raw.replace(/\s+/gu, '')
    if (cleanBase64.length === 0) return { ok: false, reason: '截图 Base64 数据为空' }
    if (!/^[A-Za-z0-9+/]+=*$/u.test(cleanBase64)) return { ok: false, reason: '截图 Base64 编码格式损坏' }
    buf = Buffer.from(cleanBase64, 'base64')
  }
  const decoded = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  const validated = validateImageBuffer(decoded, width, height, safeMax)
  if (!validated.ok) {
    return { ok: false, reason: validated.reason }
  }

  const captureLeft = input.captureLeft
  const captureTop = input.captureTop
  const cropWidth = input.cropWidth
  const cropHeight = input.cropHeight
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
    const pid = typeof input.pid === 'number' && Number.isSafeInteger(input.pid) && input.pid >= 1
      ? input.pid
      : undefined
    const hwnd = typeof input.hwnd === 'number' && Number.isSafeInteger(input.hwnd) && input.hwnd !== 0
      ? input.hwnd
      : undefined
    const capturedAt = typeof input.capturedAt === 'string' && input.capturedAt.trim().length > 0
      ? input.capturedAt.trim()
      : new Date().toISOString()
    geometry = {
      captureLeft,
      captureTop,
      cropWidth,
      cropHeight,
      outputWidth: validated.width,
      outputHeight: validated.height,
      capturedAt,
      ...(pid === undefined ? {} : { pid }),
      ...(hwnd === undefined ? {} : { hwnd }),
    }
  }

  return {
    ok: true,
    pngBytes: decoded,
    width: validated.width,
    height: validated.height,
    ...(geometry === undefined ? {} : { geometry }),
    ...(input.somAnnotated === true ? { somAnnotated: true } : {}),
  }
}

/**
 * Throw a classified `ABORTED` {@link ObservationError} if `signal` has been aborted.
 * @param signal - Per-request cancellation signal.
 */
export function assertSignalNotAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw toAbortedObservationError(signal.reason)
  }
}

/**
 * Pause asynchronously for `durationMs` milliseconds while immediately aborting with `ABORTED`
 * whenever `signal` fires.
 * @param durationMs - Bounded wait duration in milliseconds.
 * @param signal - Cancellation signal aborting the timer immediately.
 */
export function waitWithAbortSignal(durationMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(toAbortedObservationError(signal.reason))
  }
  const safeMs = Math.max(0, Math.trunc(durationMs))
  if (safeMs === 0) {
    return Promise.resolve()
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(toAbortedObservationError(signal.reason))
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, safeMs)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Narrow an unknown value to a non-null, non-array plain object record.
 * @param value - Candidate decoded JSON value.
 * @returns `true` when `value` is a key-value object.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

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

const SEND_KEY_MODIFIERS = new Map<string, string>([
  ['ctrl', '^'],
  ['control', '^'],
  ['alt', '%'],
  ['shift', '+'],
])

const SEND_KEY_NAMED = new Map<string, string>([
  ['enter', '{ENTER}'], ['return', '{ENTER}'], ['esc', '{ESC}'], ['escape', '{ESC}'], ['tab', '{TAB}'],
  ['backspace', '{BACKSPACE}'], ['bksp', '{BACKSPACE}'], ['bs', '{BACKSPACE}'], ['space', ' '], ['spacebar', ' '],
  ['delete', '{DELETE}'], ['del', '{DELETE}'], ['insert', '{INSERT}'], ['ins', '{INSERT}'],
  ['home', '{HOME}'], ['end', '{END}'], ['pageup', '{PGUP}'], ['pgup', '{PGUP}'], ['pagedown', '{PGDN}'], ['pgdn', '{PGDN}'],
  ['up', '{UP}'], ['arrowup', '{UP}'], ['down', '{DOWN}'], ['arrowdown', '{DOWN}'],
  ['left', '{LEFT}'], ['arrowleft', '{LEFT}'], ['right', '{RIGHT}'], ['arrowright', '{RIGHT}'],
  ['capslock', '{CAPSLOCK}'], ['numlock', '{NUMLOCK}'], ['scrolllock', '{SCROLLLOCK}'],
  ['printscreen', '{PRTSC}'], ['prtsc', '{PRTSC}'], ['help', '{HELP}'],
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
 * Normalize a human-readable key or chord string into a validated key expression.
 * Rejects unsupported control characters, unknown named keys, or out-of-range repeat counts.
 * @param key - Raw key name or modifier chord (e.g. `'Enter'`, `'Ctrl+S'`, `'{TAB 2}'`).
 * @returns Normalized key expression.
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
  ['ctrl', { vk: 0x11, extended: false }], ['control', { vk: 0x11, extended: false }], ['lctrl', { vk: 0x11, extended: false }], ['rctrl', { vk: 0xa3, extended: true }],
  ['shift', { vk: 0x10, extended: false }], ['lshift', { vk: 0x10, extended: false }], ['rshift', { vk: 0xa1, extended: false }],
  ['alt', { vk: 0x12, extended: false }], ['menu', { vk: 0x12, extended: false }], ['option', { vk: 0x12, extended: false }], ['lalt', { vk: 0x12, extended: false }], ['ralt', { vk: 0xa5, extended: true }],
  ['win', { vk: 0x5b, extended: true }], ['windows', { vk: 0x5b, extended: true }], ['meta', { vk: 0x5b, extended: true }], ['super', { vk: 0x5b, extended: true }], ['cmd', { vk: 0x5b, extended: true }], ['lwin', { vk: 0x5b, extended: true }], ['rwin', { vk: 0x5c, extended: true }],
  ['enter', { vk: 0x0d, extended: false }], ['return', { vk: 0x0d, extended: false }], ['tab', { vk: 0x09, extended: false }],
  ['esc', { vk: 0x1b, extended: false }], ['escape', { vk: 0x1b, extended: false }],
  ['space', { vk: 0x20, extended: false }], ['spacebar', { vk: 0x20, extended: false }],
  ['backspace', { vk: 0x08, extended: false }], ['bksp', { vk: 0x08, extended: false }], ['bs', { vk: 0x08, extended: false }],
  ['insert', { vk: 0x2d, extended: true }], ['ins', { vk: 0x2d, extended: true }],
  ['delete', { vk: 0x2e, extended: true }], ['del', { vk: 0x2e, extended: true }],
  ['home', { vk: 0x24, extended: true }], ['end', { vk: 0x23, extended: true }],
  ['pgup', { vk: 0x21, extended: true }], ['pageup', { vk: 0x21, extended: true }],
  ['pgdn', { vk: 0x22, extended: true }], ['pagedown', { vk: 0x22, extended: true }],
  ['left', { vk: 0x25, extended: true }], ['arrowleft', { vk: 0x25, extended: true }],
  ['up', { vk: 0x26, extended: true }], ['arrowup', { vk: 0x26, extended: true }],
  ['right', { vk: 0x27, extended: true }], ['arrowright', { vk: 0x27, extended: true }],
  ['down', { vk: 0x28, extended: true }], ['arrowdown', { vk: 0x28, extended: true }],
  ['plus', { vk: 0xbb, extended: false }], ['=', { vk: 0xbb, extended: false }], ['+', { vk: 0xbb, extended: false }],
  ['minus', { vk: 0xbd, extended: false }], ['-', { vk: 0xbd, extended: false }],
  [',', { vk: 0xbc, extended: false }], ['.', { vk: 0xbe, extended: false }], ['/', { vk: 0xbf, extended: false }],
  [';', { vk: 0xba, extended: false }], ["'", { vk: 0xde, extended: false }], ['[', { vk: 0xdb, extended: false }],
  [']', { vk: 0xdd, extended: false }], ['\\', { vk: 0xdc, extended: false }], ['`', { vk: 0xc0, extended: false }],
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

const CANONICAL_PRESS_KEYS = [
  'Enter', 'Escape', 'Tab', 'Backspace', 'Space', 'Delete', 'Insert', 'Home', 'End',
  'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'CapsLock', 'NumLock', 'ScrollLock', 'PrintScreen', 'Help',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12', 'F13', 'F14', 'F15', 'F16',
] as const
const PRESS_KEY_SUMMARY = 'Enter/Escape/Tab/Space/Backspace/Delete/PageUp/PageDown/Arrow*/F1–F16'
const SEND_KEY_TO_CANONICAL = new Map<string, string>([
  ['{ENTER}', 'Enter'], ['{ESC}', 'Escape'], ['{TAB}', 'Tab'], ['{BACKSPACE}', 'Backspace'], [' ', 'Space'],
  ['{DELETE}', 'Delete'], ['{INSERT}', 'Insert'], ['{HOME}', 'Home'], ['{END}', 'End'],
  ['{PGUP}', 'PageUp'], ['{PGDN}', 'PageDown'], ['{UP}', 'ArrowUp'], ['{DOWN}', 'ArrowDown'],
  ['{LEFT}', 'ArrowLeft'], ['{RIGHT}', 'ArrowRight'], ['{CAPSLOCK}', 'CapsLock'],
  ['{NUMLOCK}', 'NumLock'], ['{SCROLLLOCK}', 'ScrollLock'], ['{PRTSC}', 'PrintScreen'], ['{HELP}', 'Help'],
])

function keyEditDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i += 1) {
    const curr = [i]
    for (let j = 1; j <= b.length; j += 1) {
      curr[j] = a[i - 1] === b[j - 1] ? (prev[j - 1] ?? 0) : 1 + Math.min(prev[j] ?? 0, curr[j - 1] ?? 0, prev[j - 1] ?? 0)
    }
    prev = curr
  }
  return prev[b.length] ?? Math.max(a.length, b.length)
}

function formatClosePressKeyHint(raw: string): string {
  const norm = raw.replace(/[{}[\]\s_-]+/gu, '').toLowerCase()
  const ranked: Array<{ readonly key: string; readonly score: number }> = []
  const direct = SEND_KEY_NAMED.get(norm)
  const directCanonical = direct === undefined ? undefined : SEND_KEY_TO_CANONICAL.get(direct)
  if (directCanonical !== undefined) ranked.push({ key: directCanonical, score: 0 })
  for (const key of CANONICAL_PRESS_KEYS) {
    if (key === directCanonical) continue
    const kl = key.toLowerCase()
    if (norm.length >= 2 && (kl.startsWith(norm) || norm.startsWith(kl) || kl.includes(norm) || norm.includes(kl))) {
      ranked.push({ key, score: 1 })
    } else if (norm.length >= 3) {
      const d = keyEditDistance(norm, kl)
      if (d <= 2) ranked.push({ key, score: 1 + d })
    }
  }
  ranked.sort((a, b) => a.score - b.score || Math.abs(a.key.length - norm.length) - Math.abs(b.key.length - norm.length))
  const close = ranked.slice(0, 4).map(r => r.key)
  return close.length > 0 ? `相近可用单键：${close.join(', ')}；常用：${PRESS_KEY_SUMMARY}` : `常用单键：${PRESS_KEY_SUMMARY}`
}

/**
 * Strictly validate and normalize a single-key input for `press_key`.
 * Rejects modifier chords (such as `Ctrl+S`, `Alt+Tab`, `^{TAB}`, `%{F4}`), arbitrary multi-character text,
 * system shell/Win keys, unknown key names, and out-of-range brace repeat counts.
 * @param key - Raw single key label supplied by `avenlo_observe_act(action="press_key")`.
 * @returns Escaped single-key expression safe for key dispatch.
 */
export function normalizeSinglePressKey(key: string): string {
  if (key === ' ') return ' '
  const trimmed = key.trim()
  if (trimmed.length === 0) {
    throw new ObservationError('INVALID_ACTION', `observation: press_key 动作必须提供非空单键名称（常用单键：${PRESS_KEY_SUMMARY}）`)
  }
  if (/[\p{Cc}]/u.test(trimmed)) {
    throw new ObservationError('INVALID_ACTION', 'observation: press_key 不能包含控制字符')
  }
  const lower = trimmed.toLowerCase()
  if (FORBIDDEN_SINGLE_PRESS_NAMES.has(lower)) {
    throw new ObservationError('INVALID_ACTION', `observation: press_key 不允许单独发送修饰键或系统键 "${trimmed}"（组合键请使用 hotkey；常用单键：${PRESS_KEY_SUMMARY}）`)
  }
  if (/^\{[^}]+\}$/u.test(trimmed)) {
    const validated = validateBracedSendKey(trimmed)
    const tokenName = validated.slice(1, -1).split(/\s+/u)[0]?.toUpperCase() ?? ''
    if (!SINGLE_PRESS_ALLOWED_BRACED.has(tokenName)) {
      throw new ObservationError('INVALID_ACTION', `observation: press_key 不支持的花括号按键 "${trimmed}"（${formatClosePressKeyHint(tokenName)}）`)
    }
    return validated
  }
  if (/^[+^%~].+/u.test(trimmed)) {
    throw new ObservationError('INVALID_ACTION', `observation: press_key 禁止使用 SendKeys 修饰符组合 "${trimmed}"（组合键请使用 hotkey；常用单键：${PRESS_KEY_SUMMARY}）`)
  }
  if (trimmed.length > 1 && trimmed.includes('+')) {
    throw new ObservationError('INVALID_ACTION', `observation: press_key 仅支持单键，组合键请使用 hotkey（收到 "${trimmed}"；常用单键：${PRESS_KEY_SUMMARY}）`)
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
    `observation: press_key 仅接受合法单键，禁止多字符文本或修饰符组合 "${trimmed}"（文本输入请使用 type_text，组合键请使用 hotkey；${formatClosePressKeyHint(trimmed)}）`,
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
 * Normalize a 1–5 key chord into Win32 virtual-key descriptors for single-call atomic hotkey dispatch.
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
 * @returns Physical desktop `{ x, y }` coordinates ready for cursor dispatch.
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
 * @param raw - Candidate text emitted by window or UI Automation queries.
 * @param maxCodepoints - Maximum number of Unicode code points retained.
 * @returns Trimmed, single-line sanitized string.
 */
export function sanitizeUiText(raw: unknown, maxCodepoints: number): string {
  if (typeof raw !== 'string') return ''
  let hasCtrl = false
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw.charCodeAt(i)
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) { hasCtrl = true; break }
  }
  const cleaned = hasCtrl ? raw.replace(/[\r\n\t]+/gu, ' ').replace(/\p{Cc}/gu, '').trim() : raw.trim()
  if (cleaned.length <= maxCodepoints) return cleaned
  const codepoints = Array.from(cleaned)
  return codepoints.length <= maxCodepoints ? cleaned : codepoints.slice(0, Math.max(0, maxCodepoints)).join('')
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

/**
 * Scrub obvious bearer tokens, API keys, and inline secret assignments from UIA text or action receipts.
 * @param value - Raw text captured from desktop UI elements or diagnostic fields.
 * @returns Redacted string with secret patterns replaced by `[REDACTED]`.
 */
export function scrubUiSecretValue(value: string): string {
  if (value.length < 5) return value
  let out = value.includes(':') || value.includes('=') ? value.replace(SECRET_KV_RE, '[REDACTED]') : value
  if (out.length >= 10) out = out.replace(SECRET_BEARER_RE, '[REDACTED]')
  return out.length >= 9 ? out.replace(SECRET_TOKEN_RE, '[REDACTED]') : out
}

/**
 * Sanitize and bound an in-memory UI Automation object into a safe {@link UiTreeSnapshot} without JSON round-trip.
 * Enforces `<= MAX_UI_TREE_ELEMENTS` elements, strips Unicode control characters, drops `value` whenever
 * `isPassword` is `true`, and scrubs obvious bearer tokens, API keys, and password assignments from `value`.
 * @param parsed - Raw object returned by a UIA snapshot producer.
 * @returns Validated, secret-scrubbed {@link UiTreeSnapshot}.
 */
export function sanitizeUiTreeSnapshot(parsed: unknown): UiTreeSnapshot {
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
  const windowId = typeof parsed.windowId === 'string' && parsed.windowId.trim().length > 0
    ? sanitizeUiText(parsed.windowId, 32)
    : undefined
  const snapshotId = typeof parsed.snapshotId === 'string' && parsed.snapshotId.trim().length > 0
    ? sanitizeUiText(parsed.snapshotId, 64)
    : undefined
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
      ...(windowId === undefined ? {} : { windowId }),
      ...(snapshotId === undefined ? {} : { snapshotId }),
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
    const elementToken = typeof candidate.elementToken === 'string' && candidate.elementToken.trim().length > 0
      ? sanitizeUiText(candidate.elementToken, 96)
      : undefined
    const elementSnapshotId = typeof candidate.snapshotId === 'string' && candidate.snapshotId.trim().length > 0
      ? sanitizeUiText(candidate.snapshotId, 64)
      : undefined
    const depth = typeof candidate.depth === 'number' && Number.isFinite(candidate.depth) && candidate.depth >= 0 ? Math.trunc(candidate.depth) : undefined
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
      ...(candidate.isFocused === true || candidate.focused === true ? { isFocused: true } : {}),
      ...(elementToken === undefined ? {} : { elementToken }),
      ...(elementSnapshotId === undefined ? {} : { snapshotId: elementSnapshotId }),
      ...(depth === undefined ? {} : { depth }),
      ...(candidate.inWebContent === true ? { inWebContent: true } : {}),
    })
  }
  const omittedReason = sanitizeUiText(parsed.omittedReason, 160)
  return {
    windowTitle,
    processName,
    pid,
    ...(windowId === undefined ? {} : { windowId }),
    ...(snapshotId === undefined ? {} : { snapshotId }),
    coordinateSpace: 'screen',
    truncated: parsed.truncated === true || cappedByParser,
    visitedCount,
    elapsedMs,
    elements,
    ...(omittedReason.length === 0 ? {} : { omittedReason }),
  }
}

function parseTrimmedJson(raw: string): { readonly empty: true } | { readonly invalid: true } | { readonly value: unknown } {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return { empty: true }
  try {
    return { value: JSON.parse(trimmed) }
  } catch {
    return { invalid: true }
  }
}

function parseOkJsonRecord(raw: string, allowMissingOk = false): Record<string, unknown> | null {
  const res = parseTrimmedJson(raw)
  if (!('value' in res) || !isPlainObject(res.value)) return null
  if (allowMissingOk ? res.value.ok === false : res.value.ok !== true) return null
  return res.value
}

/**
 * Parse, sanitize, and bound raw UI Automation JSON into a safe {@link UiTreeSnapshot}.
 * Enforces `<= MAX_UI_TREE_ELEMENTS` elements, strips Unicode control characters, drops `value` whenever
 * `isPassword` is `true`, and scrubs obvious bearer tokens, API keys, and password assignments from `value`.
 * @param raw - Raw UTF-8 JSON returned by a UIA snapshot producer.
 * @returns Validated, secret-scrubbed {@link UiTreeSnapshot}.
 */
export function parsePowerShellUiTreeJson(raw: string): UiTreeSnapshot {
  const res = parseTrimmedJson(raw)
  if (!('value' in res)) {
    return {
      windowTitle: '',
      processName: '',
      pid: 0,
      coordinateSpace: 'screen',
      truncated: false,
      visitedCount: 0,
      elapsedMs: 0,
      elements: [],
      omittedReason: 'empty' in res ? 'empty_uia_output' : 'invalid_uia_json',
    }
  }
  return sanitizeUiTreeSnapshot(res.value)
}

/**
 * Parse and validate Base64 PNG output envelope into validated PNG bytes + optional {@link CaptureGeometry}.
 * Rejects non-JSON, error envelopes, oversized dimensions/bytes, or invalid PNG headers without throwing.
 * @param stdout - Raw UTF-8 JSON envelope.
 * @param maxDimension - Maximum allowed pixel width or height (default 4096).
 * @returns Validated PNG bytes + dimensions (+ optional geometry), or a structured fallback reason.
 */
export function parseScreenshotJson(
  stdout: string,
  maxDimension: number = MAX_SCREENSHOT_DIMENSION,
): ParsedScreenshotEnvelope {
  const res = parseTrimmedJson(stdout)
  if ('empty' in res) return { ok: false, reason: '截图子进程返回空输出' }
  if ('invalid' in res) return { ok: false, reason: '截图子进程输出不是合法 JSON' }
  const parsed = res.value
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
  return decodeBase64Screenshot(
    {
      ok: parsed.ok,
      ...(typeof parsed.error === 'string' ? { error: parsed.error } : {}),
      width: parsed.width,
      height: parsed.height,
      imageBase64: parsed.pngBase64,
      captureLeft: parsed.captureLeft,
      captureTop: parsed.captureTop,
      cropWidth: parsed.cropWidth,
      cropHeight: parsed.cropHeight,
      pid: parsed.pid,
      hwnd: parsed.hwnd,
      capturedAt: parsed.capturedAt,
      somAnnotated: parsed.somAnnotated,
    },
    maxDimension,
  )
}

/** Compatibility alias for {@link parseScreenshotJson}. */
export const parsePowerShellScreenshotJson = parseScreenshotJson

/**
 * Parse raw JSON window rows into validated {@link ObservedWindow} entries.
 * @param stdout - Raw UTF-8 JSON payload.
 * @returns Validated visible windows with non-empty titles.
 */
export function parseWindowsJson(stdout: string): ObservedWindow[] {
  const res = parseTrimmedJson(stdout)
  if ('empty' in res) return []
  if ('invalid' in res) {
    throw new ObservationError('BACKEND_FAILED', 'observation: 无法解析本地窗口列表 JSON 输出')
  }
  const parsed = res.value
  const rows = Array.isArray(parsed) ? parsed : isPlainObject(parsed) ? [parsed] : []
  const windows: ObservedWindow[] = []
  for (const row of rows) {
    if (!isPlainObject(row)) continue
    const id = row.Id ?? row.pid ?? row.id
    const processName = row.ProcessName ?? row.appName ?? row.processName
    const title = row.MainWindowTitle ?? row.title
    if (
      typeof id === 'number'
      && Number.isSafeInteger(id)
      && typeof processName === 'string'
      && typeof title === 'string'
      && title.trim().length > 0
    ) {
      windows.push({ id, processName: processName.trim(), title: title.trim() })
    }
  }
  return windows
}

/** Compatibility alias for {@link parseWindowsJson}. */
export const parsePowerShellWindowsJson = parseWindowsJson

/**
 * Parse raw JSON foreground sense payload into a {@link RawForegroundSenseSample}.
 * @param stdout - Raw JSON payload.
 * @returns Validated sample or `null` when malformed.
 */
export function parseSenseJson(stdout: string): RawForegroundSenseSample | null {
  const parsed = parseOkJsonRecord(stdout)
  if (parsed === null) return null
  const intOr = (val: unknown, fallback: number, minZero = false): number => (
    typeof val === 'number' && Number.isFinite(val) && (!minZero || val >= 0) ? Math.trunc(val) : fallback
  )
  return {
    pid: intOr(parsed.pid, 0, true),
    processName: typeof parsed.processName === 'string' ? sanitizeUiText(parsed.processName, 80) : '',
    title: typeof parsed.title === 'string' ? sanitizeUiText(parsed.title, 160) : '',
    idleMs: intOr(parsed.idleMs, 0, true),
    displayAffinity: intOr(parsed.displayAffinity, 0),
    notificationState: intOr(parsed.notificationState, 5),
  }
}

/** Compatibility alias for {@link parseSenseJson}. */
export const parsePowerShellSenseJson = parseSenseJson

/**
 * Parse raw JSON watch-thumbnail payload into a {@link RawWatchThumbnailSample}.
 * @param stdout - Raw JSON payload.
 * @param fallbackTarget - Consented target label associated with this probe.
 * @returns Decoded `64x36` luma array (+ optional PNG bytes) or `null` when invalid.
 */
export function parseWatchThumbJson(
  stdout: string,
  fallbackTarget = 'screen',
): RawWatchThumbnailSample | null {
  const parsed = parseOkJsonRecord(stdout)
  if (parsed === null || typeof parsed.lumaBase64 !== 'string') return null
  const lumaBytes = new Uint8Array(Buffer.from(parsed.lumaBase64.replace(/\s+/gu, ''), 'base64'))
  if (lumaBytes.byteLength !== 64 * 36) return null
  if (typeof parsed.pngBase64 === 'string' && parsed.pngBase64.trim().length > 0) {
    const pngBytes = new Uint8Array(Buffer.from(parsed.pngBase64.replace(/\s+/gu, ''), 'base64'))
    if (pngBytes.byteLength > 0 && pngBytes.byteLength <= MAX_SCREENSHOT_PNG_BYTES && detectImageMediaType(pngBytes) !== undefined) {
      return {
        target: fallbackTarget,
        luma64x36: lumaBytes,
        pngBytes,
        width: typeof parsed.width === 'number' && Number.isInteger(parsed.width) && parsed.width > 0 ? parsed.width : 1280,
        height: typeof parsed.height === 'number' && Number.isInteger(parsed.height) && parsed.height > 0 ? parsed.height : 720,
      }
    }
  }
  return { target: fallbackTarget, luma64x36: lumaBytes }
}

/** Compatibility alias for {@link parseWatchThumbJson}. */
export const parsePowerShellWatchThumbJson = parseWatchThumbJson

/**
 * Parse and sanitize lightweight foreground window + UIA focused element JSON.
 * Never retains raw secrets or password field contents.
 * @param raw - Raw UTF-8 JSON returned by the focus probe helper.
 * @returns Sanitized {@link FocusedElementProbe}, or `null` when unavailable or invalid.
 */
export function parseFocusProbeJson(raw: string): FocusedElementProbe | null {
  const parsed = parseOkJsonRecord(raw, true)
  if (parsed === null) return null
  const activeWindow = typeof parsed.activeWindow === 'string' ? sanitizeUiText(scrubUiSecretValue(parsed.activeWindow), 160) : ''
  const focusedElement = typeof parsed.focusedElement === 'string' ? sanitizeUiText(scrubUiSecretValue(parsed.focusedElement), 160) : ''
  const isPassword = parsed.isPassword === true
  if (activeWindow.length === 0 && focusedElement.length === 0 && !isPassword) return null
  const probe: { activeWindow?: string; focusedElement?: string; isPassword?: boolean } = {}
  if (activeWindow.length > 0) probe.activeWindow = activeWindow
  if (focusedElement.length > 0) probe.focusedElement = focusedElement
  if (isPassword) probe.isPassword = true
  return probe
}

/** Compatibility alias for {@link parseFocusProbeJson}. */
export const parsePowerShellFocusProbeJson = parseFocusProbeJson

const INTERACTIVE_UI_ROLES = new Set<string>([
  'button',
  'edit',
  'combobox',
  'checkbox',
  'radiobutton',
  'menuitem',
  'tabitem',
  'listitem',
  'treeitem',
  'hyperlink',
  'slider',
  'document',
  'spinner',
  'splitbutton',
  'dataitem',
  'calendar',
])

/**
 * Validate and normalize an optional `ui_query` element filter string (`<= 80` code points, no control chars).
 * @param raw - Raw `ui_query` argument.
 * @returns Trimmed filter query, or `undefined` when omitted or blank.
 */
export function sanitizeUiQuery(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') {
    throw new ObservationError('INVALID_ACTION', 'observation: ui_query 参数必须是字符串')
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  if (/[\p{Cc}]/u.test(trimmed)) {
    throw new ObservationError('INVALID_ACTION', 'observation: ui_query 不能包含控制字符')
  }
  if (Array.from(trimmed).length > MAX_UI_QUERY_CODEPOINTS) {
    throw new ObservationError(
      'INVALID_ACTION',
      `observation: ui_query 长度不能超过 ${String(MAX_UI_QUERY_CODEPOINTS)} 个字符`,
    )
  }
  return trimmed
}

/**
 * Return `true` when `element` matches all whitespace-separated lowercase tokens in `uiQuery`.
 * Password fields never match on `value`.
 * @param element - Sanitized UI Automation element node.
 * @param uiQuery - Validated non-empty filter query.
 * @returns Whether `element` satisfies `uiQuery`.
 */
export function matchesUiQuery(element: UiElementNode, uiQuery: string): boolean {
  const tokens = uiQuery.trim().toLowerCase().split(/\s+/u).filter(token => token.length > 0)
  if (tokens.length === 0) return true
  const haystack = [
    element.role,
    element.name,
    element.automationId ?? '',
    ...(element.patterns ?? []),
    element.isPassword ? '' : (element.value ?? ''),
  ].join(' ').toLowerCase()
  return tokens.every(token => haystack.includes(token))
}

function isInteractiveUiElement(element: UiElementNode): boolean {
  return (
    INTERACTIVE_UI_ROLES.has(element.role)
    || (element.patterns !== undefined && element.patterns.length > 0)
    || element.isPassword === true
  )
}

/**
 * Filter a {@link UiTreeSnapshot} using `uiQuery`, prioritizing interactive controls and bounding to
 * {@link MAX_UI_TREE_ELEMENTS}.
 * @param snapshot - Sanitized UIA snapshot.
 * @param uiQuery - Validated keyword/role query.
 * @returns Filtered {@link UiTreeSnapshot}.
 */
export function filterUiTreeByQuery(snapshot: UiTreeSnapshot, uiQuery: string): UiTreeSnapshot {
  return buildFilteredUiTree(snapshot.elements, snapshot, uiQuery)
}

/**
 * Filter an uncapped {@link UiElementNode} list by optional `uiQuery` BEFORE enforcing
 * {@link MAX_UI_TREE_ELEMENTS}, preventing relevant controls beyond element #90 from being silently dropped.
 * @param rawElements - All sanitized UI elements collected up to driver traversal cap.
 * @param metadata - Header metadata for the resulting {@link UiTreeSnapshot}.
 * @param uiQuery - Optional validated filter query.
 * @returns Bounded {@link UiTreeSnapshot} with interactive matches prioritized.
 */
export function buildFilteredUiTree(
  rawElements: readonly UiElementNode[],
  metadata: Omit<UiTreeSnapshot, 'elements'>,
  uiQuery?: string,
): UiTreeSnapshot {
  const normalizedQuery = uiQuery?.trim()
  let ordered: readonly UiElementNode[] = rawElements
  if (normalizedQuery !== undefined && normalizedQuery.length > 0) {
    const matched = rawElements.filter(el => matchesUiQuery(el, normalizedQuery))
    const interactive: UiElementNode[] = []
    const secondary: UiElementNode[] = []
    for (const el of matched) {
      if (isInteractiveUiElement(el)) interactive.push(el)
      else secondary.push(el)
    }
    ordered = [...interactive, ...secondary]
  }
  const capped = ordered.length > MAX_UI_TREE_ELEMENTS
  const elements = ordered.slice(0, MAX_UI_TREE_ELEMENTS)
  return {
    ...metadata,
    truncated: metadata.truncated || capped,
    elements,
  }
}

const EXPECTED_OBS_FS_OR_PROC_CODES = new Set([
  'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EBUSY', 'ESRCH', 'ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND',
  'ERR_STREAM_DESTROYED', 'EPIPE', 'ERR_IPC_CHANNEL_CLOSED',
])

/**
 * Report unexpected errors during observation fallback paths on stderr (never stdout)
 * while allowing expected OS, JSON parse, abort, or capability-probe rejections cleanly.
 */
export function reportObservationUnexpectedFallback(
  scope: string,
  error: unknown,
  allowed?: 'fs' | 'json' | 'process' | 'child-stream' | 'module' | 'policy',
): void {
  if (error instanceof DOMException && error.name === 'AbortError') return
  if (error instanceof Error && error.name === 'AbortError') return
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
  if (
    (allowed === 'fs' || allowed === 'process' || allowed === 'child-stream' || allowed === 'module')
    && code !== undefined
    && EXPECTED_OBS_FS_OR_PROC_CODES.has(code)
  ) {
    return
  }
  if (allowed === 'json' && error instanceof SyntaxError) return
  if (allowed === 'policy' && error instanceof Error && !(error instanceof TypeError) && !(error instanceof ReferenceError)) return
  console.warn(`[avenlo-observation] ${scope}:`, error)
}
