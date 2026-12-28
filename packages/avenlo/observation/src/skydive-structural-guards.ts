/**
 * Zero-popup structural injection guards for human-supervised Skydive execution:
 * - Blocks dangerous browser URI schemes (`javascript:`, `vbscript:`, `data:`, `file:`,
 *   `blob:`, `filesystem:`, `about:`, `view-source:`, `devtools://`, and Chromium/Firefox/Safari
 *   internal/extension schemes) with case, whitespace, NFKC, control/zero-width, and percent-decoding defense.
 * - Fails closed when foreground process identity or browser address-bar focus metadata is unknown.
 * - Blocks clipboard paste (`Ctrl+V` / `Shift+Insert`) and cursor-aware split-chunk reassembly
 *   (including punctuation keys/hotkeys, `Home`/`Arrow`/`Delete`/`BackSpace`, and `set_value`)
 *   whenever address-bar focus is not explicitly confirmed `false`.
 * - Wraps external OCR/UIA desktop strings with explicit untrusted-data delimiters.
 * Never shows modal/R2 popups; enforces silent deterministic guards only.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-structural-guards
 */
import {
  applyAddressBarBufferStep,
  BrowserAddressBarBuffer,
  canonicalizeKeyboardToken,
  isAddressBarUndoRedoHotkey,
  isMultiNonModifierHotkey,
  normalizeKeyList,
} from './skydive-address-bar-buffer.ts'

export {
  BrowserAddressBarBuffer,
  canonicalizeKeyboardToken,
  isAddressBarUndoRedoHotkey,
  normalizeKeyList,
}

const CHROMIUM_BROWSER_PROCESS_RE = /^(?:chrome|msedge|edge|chromium|brave|vivaldi|opera|arc|comet)(?:\.exe)?$/iu

/**
 * Return `true` when `processName` / `exePath` denotes an attachable Chromium-family browser.
 * @param processName - Foreground process name, if known.
 * @param exePath - Full executable path, if known.
 * @returns `true` if the process matches a Chromium-family browser executable.
 */
export function isChromiumBrowserProcess(processName?: string, exePath?: string): boolean {
  const proc = (processName ?? '').trim()
  if (proc.length > 0 && CHROMIUM_BROWSER_PROCESS_RE.test(proc)) return true
  const path = (exePath ?? '').trim()
  if (path.length === 0) return false
  const slashIdx = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'))
  const base = slashIdx >= 0 ? path.slice(slashIdx + 1) : path
  return CHROMIUM_BROWSER_PROCESS_RE.test(base)
}

/** Opening delimiter wrapping external untrusted OCR/UIA desktop text passed to models. */
export const UNTRUSTED_DESKTOP_DATA_OPEN = '<untrusted_desktop_data>'
/** Closing delimiter wrapping external untrusted OCR/UIA desktop text passed to models. */
export const UNTRUSTED_DESKTOP_DATA_CLOSE = '</untrusted_desktop_data>'

const OTHER_BROWSER_PROCESS_RE = new RegExp(
  '^(?:firefox|waterfox|librewolf|safari|iexplore|360chrome|360se|'
  + 'qqbrowser|sogouexplorer|ucbrowser|quark|maxthon|tor)(?:\\.exe)?$',
  'iu',
)
const BROWSER_TITLE_RE = new RegExp(
  '(?:\\b(?:google\\s+chrome|microsoft\\s+edge|mozilla\\s+firefox|brave|vivaldi|opera|chromium|arc)\\b|'
  + '夸克浏览器|360安全浏览器|QQ浏览器)\\s*$',
  'iu',
)
const DANGEROUS_URI_SCHEME_RE = new RegExp(
  '(?:^|[\\s"\'`(\\[<,=])(?:'
  + 'javascript\\s*:'
  + '|vbscript\\s*:'
  + '|data\\s*:'
  + '|file\\s*:'
  + '|blob\\s*:'
  + '|filesystem\\s*:'
  + '|about\\s*:'
  + '|view-source\\s*:'
  + '|devtools\\s*:'
  + '|chrome-untrusted\\s*:'
  + '|chrome-extension\\s*:'
  + '|moz-extension\\s*:'
  + '|safari-extension\\s*:'
  + '|safari-web-extension\\s*:'
  + '|(?:chrome|edge|brave|vivaldi|opera|arc|extension)\\s*:\\s*(?:\\/|\\\\)'
  + ')',
  'iu',
)

const ADDRESS_BAR_AUTOMATION_ID_RE =
  /(?:omnibox|addressbar|address_bar|address\s*edit|urlbar|locationbar|view_id_omnibox)/iu
const ADDRESS_BAR_NAME_RE = new RegExp(
  '(?:address\\s+and\\s+search\\s+bar|address\\s*bar|search\\s+or\\s+enter\\s+(?:web\\s+)?address'
  + '|url\\s*bar|location\\s*bar|地址和搜索栏|地址栏|搜索或输入网址)',
  'iu',
)
const ADDRESS_BAR_CONTROL_TYPES: ReadonlySet<string> = new Set(['edit', 'combobox', 'textbox', 'searchbox', ''])

/** Foreground window and optional UIA address-bar focus metadata used by browser URI guards. */
export interface BrowserForegroundFocusInfo {
  readonly processName?: string | undefined
  readonly exePath?: string | undefined
  readonly windowTitle?: string | undefined
  /**
   * `true` when focus metadata confirms the browser address/omnibox is focused;
   * `false` when focus metadata confirms a non-address-bar control;
   * `undefined` when focus metadata cannot be queried (fail-closed for dangerous URIs).
   */
  readonly isAddressBarFocused?: boolean | undefined
  /** Stable window key (`hwnd` or `pid:process`) scoping the single-line reassembly buffer. */
  readonly windowKey?: string | undefined
}

/** Deterministic verdict emitted by {@link evaluateBrowserKeyboardGuard}. */
export type BrowserKeyboardGuardResult =
  | { readonly blocked: false }
  | {
    readonly blocked: true
    readonly reason: 'dangerous_uri_blocked'
    readonly detail: string
  }

/**
 * Return `true` when at least one foreground process/window identifier is non-empty.
 * When `false`, the foreground target is unknown and URI guards must fail closed.
 * @param processName - Foreground process name, if known.
 * @param exePath - Full executable path, if known.
 * @param windowTitle - Foreground window title, if known.
 * @returns `true` if any foreground process or window identity field is non-empty.
 */
export function hasKnownForegroundProcess(
  processName?: string,
  exePath?: string,
  windowTitle?: string,
): boolean {
  return (processName ?? '').trim().length > 0
    || (exePath ?? '').trim().length > 0
    || (windowTitle ?? '').trim().length > 0
}

/**
 * Return `true` when the active foreground process/window is a web browser.
 * @param processName - Foreground process name, if known.
 * @param exePath - Full executable path, if known.
 * @param windowTitle - Foreground window title, if known.
 * @returns `true` if the process, path, or window title identifies a web browser.
 */
export function isBrowserForegroundProcess(
  processName?: string,
  exePath?: string,
  windowTitle?: string,
): boolean {
  if (isChromiumBrowserProcess(processName, exePath)) return true
  const proc = (processName ?? '').trim()
  if (proc.length > 0 && OTHER_BROWSER_PROCESS_RE.test(proc)) return true
  const path = (exePath ?? '').trim()
  if (path.length > 0) {
    const slashIdx = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'))
    const base = slashIdx >= 0 ? path.slice(slashIdx + 1) : path
    if (OTHER_BROWSER_PROCESS_RE.test(base)) return true
  }
  const title = (windowTitle ?? '').trim()
  return title.length > 0 && BROWSER_TITLE_RE.test(title)
}

function isInvisibleOrControlCode(code: number): boolean {
  return code < 0x20
    || code === 0x7f
    || code === 0x00ad
    || code === 0x034f
    || code === 0x061c
    || code === 0x180e
    || (code >= 0x200b && code <= 0x200f)
    || (code >= 0x202a && code <= 0x202e)
    || (code >= 0x2060 && code <= 0x206f)
    || code === 0xfeff
}

function stripControlAndZeroWidthChars(text: string, preserveLineBreaksAsSpace = false): string {
  const normalized = text.normalize('NFKC')
  let out = ''
  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i)
    if (preserveLineBreaksAsSpace && (code === 0x09 || code === 0x0a || code === 0x0d)) {
      out += ' '
      continue
    }
    if (isInvisibleOrControlCode(code)) continue
    out += normalized.charAt(i)
  }
  return out.trim()
}

function decodePercentSequencesSafely(text: string): string {
  let current = text
  for (let pass = 0; pass < 3; pass += 1) {
    const next = current.replace(/%(?:[0-9a-fA-F]{2})+/gu, (match) => {
      try {
        return decodeURIComponent(match)
      } catch {
        return match.replace(/%([0-9a-fA-F]{2})/gu, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
      }
    })
    if (next === current) break
    current = next
  }
  return current
}

/**
 * Return `true` when `text` contains a dangerous browser URI scheme (`javascript:`, `vbscript:`,
 * `data:`, `file:`, `blob:`, `filesystem:`, `about:`, `view-source:`, `devtools://`, or
 * browser-internal/extension schemes) that must never be typed or dispatched into a browser.
 * Resistant to case, whitespace, NFKC width, embedded control/zero-width/bidi characters,
 * and percent-encoding obfuscation.
 * @param text - Candidate keyboard, URL, or text payload.
 * @returns `true` if a dangerous browser URI scheme is detected.
 */
export function isDangerousBrowserUriInput(text: string): boolean {
  if (text.length === 0) return false
  const stripped = stripControlAndZeroWidthChars(text, false)
  if (stripped.length > 0 && DANGEROUS_URI_SCHEME_RE.test(stripped)) return true
  const hasLineBreak = /[\r\n\t]/u.test(text)
  const lineSeparated = hasLineBreak ? stripControlAndZeroWidthChars(text, true) : stripped
  if (hasLineBreak && lineSeparated.length > 0 && DANGEROUS_URI_SCHEME_RE.test(lineSeparated)) return true
  if (stripped.includes('%') || (hasLineBreak && lineSeparated.includes('%'))) {
    const decodedRaw = decodePercentSequencesSafely(stripped)
    const decodedStripped = stripControlAndZeroWidthChars(decodedRaw, false)
    if (decodedStripped.length > 0 && DANGEROUS_URI_SCHEME_RE.test(decodedStripped)) return true
    if (hasLineBreak) {
      const decodedLineSep = stripControlAndZeroWidthChars(decodePercentSequencesSafely(lineSeparated), true)
      if (decodedLineSep.length > 0 && DANGEROUS_URI_SCHEME_RE.test(decodedLineSep)) return true
    } else if (/[\r\n\t]/u.test(decodedRaw)) {
      const decodedLineSep = stripControlAndZeroWidthChars(decodedRaw, true)
      if (decodedLineSep.length > 0 && DANGEROUS_URI_SCHEME_RE.test(decodedLineSep)) return true
    }
  }
  return false
}

/**
 * Recursively scan a structured tool payload (strings, arrays, plain objects) for any dangerous browser URI.
 * Fails closed (`true`) when nesting exceeds the recursion depth cap.
 * @param value - Unknown structured argument payload.
 * @param depth - Internal recursion depth cap.
 * @returns `true` when any nested string triggers {@link isDangerousBrowserUriInput} or depth exceeds 16.
 */
export function containsDangerousBrowserUriInValue(value: unknown, depth = 0): boolean {
  if (depth > 16) return true
  if (value === null || value === undefined) return false
  if (typeof value === 'string') return isDangerousBrowserUriInput(value)
  if (Array.isArray(value)) {
    return value.some(item => containsDangerousBrowserUriInValue(item, depth + 1))
  }
  if (typeof value === 'object') {
    for (const entry of Object.values(value)) {
      if (containsDangerousBrowserUriInValue(entry, depth + 1)) return true
    }
  }
  return false
}

/**
 * Classify a UIA focused-element probe into browser address-bar focus tri-state:
 * `true` (known address bar), `false` (confirmed non-address-bar control), or `undefined` (unknown).
 * @param probe - UIA focused-element metadata, or null/undefined when unavailable.
 * @returns `true` for an address bar, `false` for another known control, or `undefined` if unknown.
 */
export function isAddressBarControlFocus(probe: {
  readonly controlType?: string | undefined
  readonly role?: string | undefined
  readonly name?: string | undefined
  readonly automationId?: string | undefined
} | null | undefined): boolean | undefined {
  if (probe === null || probe === undefined) return undefined
  const autoId = (probe.automationId ?? '').trim()
  const name = (probe.name ?? '').trim()
  const rawRole = (probe.controlType ?? probe.role ?? '').trim().toLowerCase().replace(/^controltype\./u, '')
  if (autoId.length === 0 && name.length === 0 && rawRole.length === 0) return undefined
  if (autoId.length > 0 && ADDRESS_BAR_AUTOMATION_ID_RE.test(autoId)) return true
  if (name.length > 0 && ADDRESS_BAR_NAME_RE.test(name) && (rawRole.length === 0 || ADDRESS_BAR_CONTROL_TYPES.has(rawRole))) {
    return true
  }
  return false
}

/**
 * Return `true` when a hotkey chord performs a clipboard paste (`Ctrl+V`, `Ctrl+Shift+V`, `Shift+Insert`, `Cmd+V`),
 * canonicalizing braced, left/right, and separator variants via {@link normalizeKeyList}.
 * @param actionKind - Atomic keyboard action kind.
 * @param keys - Key chord tokens, if any.
 * @returns `true` if the action represents a clipboard paste shortcut.
 */
export function isClipboardPasteHotkey(actionKind: string, keys?: readonly string[]): boolean {
  if (actionKind !== 'hotkey') return false
  const norm = normalizeKeyList(keys)
  if (norm.length < 2) return false
  const hasCtrlOrMeta = norm.includes('ctrl') || norm.includes('meta')
  const hasShift = norm.includes('shift')
  if (hasCtrlOrMeta && norm.includes('v')) return true
  if (hasShift && norm.includes('insert')) return true
  return false
}

/**
 * Return `true` when a hotkey chord focuses a browser's address bar (`Ctrl+L`, `Alt+D`, `F6`, `Cmd+L`),
 * canonicalizing braced, left/right, and separator variants via {@link normalizeKeyList}.
 * @param actionKind - Atomic keyboard action kind.
 * @param keys - Key or chord tokens, if any.
 * @returns `true` if the action focuses the browser address bar.
 */
export function isAddressBarFocusHotkey(actionKind: string, keys?: readonly string[]): boolean {
  if (actionKind === 'press_key') {
    return normalizeKeyList(keys)[0] === 'f6'
  }
  if (actionKind !== 'hotkey') return false
  const norm = normalizeKeyList(keys)
  if (norm.length === 1 && norm[0] === 'f6') return true
  if (norm.length !== 2) return false
  const hasCtrlOrMeta = norm.includes('ctrl') || norm.includes('meta')
  const hasAlt = norm.includes('alt')
  return (hasCtrlOrMeta && norm.includes('l')) || (hasAlt && norm.includes('d'))
}

/**
 * Evaluate and apply a single keyboard or value action against `addressBarBuffer` (Layer 3),
 * tracking punctuation keys/hotkeys, cursor-editing keys, and `set_value` replacements.
 * @param input - Action kind, payload, window scope key, and stateful line buffer.
 * @returns Blocking verdict if the resulting line synthesizes a dangerous browser URI.
 */
export function evaluateAddressBarBufferAction(input: {
  readonly actionKind: string
  readonly text?: string | undefined
  readonly key?: string | undefined
  readonly keys?: readonly string[] | undefined
  readonly windowKey: string
  readonly addressBarBuffer: BrowserAddressBarBuffer
  readonly deferClipboardPasteToFocusGuard?: boolean | undefined
  readonly platform?: NodeJS.Platform | undefined
}): BrowserKeyboardGuardResult {
  return applyAddressBarBufferStep({
    ...input,
    isDangerousUri: isDangerousBrowserUriInput,
    isFocusHotkey: isAddressBarFocusHotkey,
  })
}

/**
 * Evaluate the 3-layer browser dangerous-URI keyboard guard (fail-closed on unknown foreground or focus):
 * 1. Direct dangerous URI blocking on any browser or unknown foreground window.
 * 2. Clipboard paste (`Ctrl+V` / `Shift+Insert`) blocking whenever address-bar focus is not confirmed `false`.
 * 3. Cursor-aware split-chunk reassembly blocking (`chro` + `me://settings`, `Home` prepend, `Shift+;`,
 *    named punctuation keys, `set_value`) whenever address-bar focus is not confirmed `false`.
 * @param input - Keyboard action payload, foreground browser focus metadata, and optional line buffer.
 * @returns Guard verdict indicating whether the action is allowed or blocked.
 */
export function evaluateBrowserKeyboardGuard(input: {
  readonly actionKind: string
  readonly text?: string | undefined
  readonly key?: string | undefined
  readonly keys?: readonly string[] | undefined
  readonly focus: BrowserForegroundFocusInfo | undefined
  readonly addressBarBuffer?: BrowserAddressBarBuffer | undefined
  readonly platform?: NodeJS.Platform | undefined
}): BrowserKeyboardGuardResult {
  const { actionKind, text, key, keys, focus, addressBarBuffer, platform } = input
  const isConfirmedNonBrowser = focus !== undefined
    && hasKnownForegroundProcess(focus.processName, focus.exePath, focus.windowTitle)
    && !isBrowserForegroundProcess(focus.processName, focus.exePath, focus.windowTitle)
  if (isConfirmedNonBrowser) {
    return { blocked: false }
  }

  const windowKey = focus?.windowKey ?? `${focus?.processName ?? ''}:${focus?.exePath ?? ''}:${focus?.windowTitle ?? ''}`

  if ((actionKind === 'type_text' || actionKind === 'set_value') && typeof text === 'string' && text.length > 0) {
    if (isDangerousBrowserUriInput(text)) {
      return {
        blocked: true,
        reason: 'dangerous_uri_blocked',
        detail: 'observation: 已拦截向浏览器前台输入危险 URI 协议 (dangerous_uri_blocked)',
      }
    }
  }

  // Fail closed when address-bar focus is true OR unknown (undefined); only skip Layers 2 & 3 when explicitly confirmed false.
  if (focus?.isAddressBarFocused === false) {
    return { blocked: false }
  }

  if (isClipboardPasteHotkey(actionKind, keys)) {
    return {
      blocked: true,
      reason: 'dangerous_uri_blocked',
      detail: 'observation: 已拦截浏览器地址栏剪贴板粘贴快捷键，防止绕过危险 URI 检查 (dangerous_uri_blocked)',
    }
  }

  if (isAddressBarUndoRedoHotkey(actionKind, keys)) {
    return {
      blocked: true,
      reason: 'dangerous_uri_blocked',
      detail: 'observation: 已拦截浏览器地址栏撤销/重做快捷键，防止绕过危险 URI 缓冲检查 (dangerous_uri_blocked)',
    }
  }

  if (isMultiNonModifierHotkey(actionKind, keys)) {
    return {
      blocked: true,
      reason: 'dangerous_uri_blocked',
      detail: 'observation: 已拦截浏览器地址栏多字符组合 hotkey，防止绕过危险 URI 缓冲检查 (dangerous_uri_blocked)',
    }
  }

  if (addressBarBuffer !== undefined) {
    return evaluateAddressBarBufferAction({
      actionKind,
      text,
      key,
      keys,
      windowKey,
      addressBarBuffer,
      platform,
    })
  }

  return { blocked: false }
}

/**
 * Wrap untrusted external OCR/UIA desktop strings inside explicit data delimiters,
 * escaping any embedded closing tags so adversarial screen text cannot break out.
 * @param rawText - Raw desktop OCR or UIA text to frame.
 * @returns Delimited string safe to embed in model prompts.
 */
export function wrapUntrustedDesktopData(rawText: string): string {
  const escaped = rawText.replace(
    /<\/?\s*untrusted_desktop_data\b[^>]*>/giu,
    match => match.replace(/</gu, '&lt;').replace(/>/gu, '&gt;'),
  )
  return `${UNTRUSTED_DESKTOP_DATA_OPEN}${escaped}${UNTRUSTED_DESKTOP_DATA_CLOSE}`
}
