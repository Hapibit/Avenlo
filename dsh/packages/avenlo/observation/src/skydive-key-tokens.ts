/**
 * Single-source keyboard-token unwrapping and canonicalization shared across Win32 `SendInput`
 * (`win32-fast-keyboard.ts`), browser URI guards (`skydive-structural-guards.ts`), and the
 * address-bar line buffer (`skydive-address-bar-buffer.ts`).
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-key-tokens
 */

/**
 * Canonical alias map covering every key-token form accepted by Win32 `SendInput`
 * (`win32-fast-keyboard.ts`) and cross-platform CUA drivers (after unbracing `{...}`
 * and stripping `[\s_-]+` separators).
 */
const CANONICAL_KEY_TOKEN_ALIASES: Readonly<Record<string, string>> = {
  // Modifiers
  ctrl: 'ctrl',
  control: 'ctrl',
  ctl: 'ctrl',
  lctrl: 'ctrl',
  rctrl: 'ctrl',
  lcontrol: 'ctrl',
  rcontrol: 'ctrl',
  leftctrl: 'ctrl',
  rightctrl: 'ctrl',
  leftcontrol: 'ctrl',
  rightcontrol: 'ctrl',
  controlleft: 'ctrl',
  controlright: 'ctrl',
  shift: 'shift',
  lshift: 'shift',
  rshift: 'shift',
  leftshift: 'shift',
  rightshift: 'shift',
  shiftleft: 'shift',
  shiftright: 'shift',
  alt: 'alt',
  menu: 'alt',
  option: 'alt',
  opt: 'alt',
  altgr: 'alt',
  lalt: 'alt',
  ralt: 'alt',
  leftalt: 'alt',
  rightalt: 'alt',
  altleft: 'alt',
  altright: 'alt',
  lmenu: 'alt',
  rmenu: 'alt',
  leftmenu: 'alt',
  rightmenu: 'alt',
  loption: 'alt',
  roption: 'alt',
  leftoption: 'alt',
  rightoption: 'alt',
  win: 'meta',
  windows: 'meta',
  lwin: 'meta',
  rwin: 'meta',
  leftwin: 'meta',
  rightwin: 'meta',
  leftwindows: 'meta',
  rightwindows: 'meta',
  meta: 'meta',
  lmeta: 'meta',
  rmeta: 'meta',
  leftmeta: 'meta',
  rightmeta: 'meta',
  metaleft: 'meta',
  metaright: 'meta',
  osleft: 'meta',
  osright: 'meta',
  super: 'meta',
  lsuper: 'meta',
  rsuper: 'meta',
  leftsuper: 'meta',
  rightsuper: 'meta',
  cmd: 'meta',
  command: 'meta',
  lcmd: 'meta',
  rcmd: 'meta',
  leftcmd: 'meta',
  rightcmd: 'meta',
  lcommand: 'meta',
  rcommand: 'meta',
  leftcommand: 'meta',
  rightcommand: 'meta',
  // Navigation & control keys
  arrowleft: 'left',
  left: 'left',
  arrowright: 'right',
  right: 'right',
  arrowup: 'up',
  up: 'up',
  arrowdown: 'down',
  down: 'down',
  home: 'home',
  end: 'end',
  pageup: 'pageup',
  pgup: 'pageup',
  pagedown: 'pagedown',
  pgdn: 'pagedown',
  pgdown: 'pagedown',
  backspace: 'backspace',
  back: 'backspace',
  bksp: 'backspace',
  bs: 'backspace',
  delete: 'delete',
  del: 'delete',
  insert: 'insert',
  ins: 'insert',
  enter: 'enter',
  return: 'enter',
  ret: 'enter',
  cr: 'enter',
  escape: 'escape',
  esc: 'escape',
  tab: 'tab',
  space: 'space',
  spacebar: 'space',
  // Named & OEM punctuation keys
  colon: ':',
  semicolon: ';',
  oem1: ';',
  slash: '/',
  forwardslash: '/',
  divide: '/',
  kpdivide: '/',
  numpaddivide: '/',
  oem2: '/',
  backslash: '\\',
  oem5: '\\',
  period: '.',
  dot: '.',
  decimal: '.',
  kpdecimal: '.',
  numpaddecimal: '.',
  oemperiod: '.',
  minus: '-',
  dash: '-',
  hyphen: '-',
  subtract: '-',
  kpsubtract: '-',
  numpadsubtract: '-',
  oemminus: '-',
  underscore: '_',
  plus: '+',
  add: '+',
  kpadd: '+',
  numpadadd: '+',
  oemplus: '=',
  equal: '=',
  equals: '=',
  percent: '%',
  question: '?',
  questionmark: '?',
  ampersand: '&',
  hash: '#',
  numbersign: '#',
  comma: ',',
  oemcomma: ',',
  at: '@',
  tilde: '~',
  exclam: '!',
  exclamation: '!',
  quote: '\'',
  apostrophe: '\'',
  oem7: '\'',
  quotedbl: '"',
  doublequote: '"',
  grave: '`',
  backquote: '`',
  oem3: '`',
  less: '<',
  lt: '<',
  greater: '>',
  gt: '>',
  bracketleft: '[',
  lbracket: '[',
  oem4: '[',
  bracketright: ']',
  rbracket: ']',
  oem6: ']',
  parenleft: '(',
  lparen: '(',
  parenright: ')',
  rparen: ')',
}

const SHIFT_CHAR_MAP: Readonly<Record<string, string>> = {
  ';': ':',
  ':': ':',
  '/': '?',
  '\\': '|',
  '.': '>',
  ',': '<',
  '-': '_',
  '=': '+',
  '+': '+',
  '1': '!',
  '2': '@',
  '3': '#',
  '4': '$',
  '5': '%',
  '6': '^',
  '7': '&',
  '8': '*',
  '9': '(',
  '0': ')',
  '\'': '"',
  '`': '~',
  '[': '{',
  ']': '}',
  space: ' ',
}

/**
 * Unwrap outer `{...}` braces and surrounding whitespace from a raw keyboard token while
 * preserving a literal single space (`' '`). Shared by `resolveWin32VirtualKey` and
 * {@link canonicalizeKeyboardToken} so dispatch and guard parsing never diverge.
 * @param rawKey - Raw keyboard key token from a tool, voice reflex, or worker payload.
 * @returns Unwrapped token preserving case, `' '` for literal space, or `''` when blank.
 */
export function unwrapKeyboardToken(rawKey: string): string {
  if (rawKey === ' ') return ' '
  const trimmed = rawKey.trim()
  if (trimmed.length === 0) return ''
  return trimmed.length > 2 && trimmed.startsWith('{') && trimmed.endsWith('}')
    ? trimmed.slice(1, -1).trim()
    : trimmed
}

/**
 * Canonicalize a single raw keyboard key token into a stable lowercase identifier consistent
 * with Win32 `SendInput` (`win32-fast-keyboard.ts`) and cross-platform CUA drivers:
 * unwraps `{...}` braces, strips whitespace/underscore/hyphen separators for named tokens,
 * and collapses left/right modifier and edit/punctuation aliases (`LCtrl` -> `ctrl`,
 * `{Shift}` -> `shift`, `bksp`/`bs` -> `backspace`, `{Home}` -> `home`, `{;}` -> `;`, etc.).
 * @param rawKey - Raw keyboard key token from a tool or worker payload.
 * @returns Canonical lowercase token, or `''` when `rawKey` is blank.
 */
export function canonicalizeKeyboardToken(rawKey: string): string {
  if (rawKey === ' ') return 'space'
  const unbraced = unwrapKeyboardToken(rawKey)
  if (unbraced.length === 0) return ''
  if (unbraced === ' ') return 'space'
  if (unbraced.length === 1) return unbraced.toLowerCase()
  const compact = unbraced.toLowerCase().replace(/[\s_-]+/gu, '')
  if (compact.length === 0) return unbraced.toLowerCase()
  const aliased = CANONICAL_KEY_TOKEN_ALIASES[compact]
  if (aliased !== undefined) return aliased
  const keyMatch = /^key([a-z])$/u.exec(compact)
  if (keyMatch?.[1] !== undefined) return keyMatch[1]
  const digitMatch = /^(?:digit|numpad|kp)([0-9])$/u.exec(compact)
  if (digitMatch?.[1] !== undefined) return digitMatch[1]
  return compact
}

/**
 * Canonicalize an array of keyboard chord tokens using {@link canonicalizeKeyboardToken},
 * dropping blank or non-string entries.
 * @param keys - Optional array of raw key tokens.
 * @returns Array of non-empty canonical key tokens.
 */
export function normalizeKeyList(keys: readonly string[] | undefined): string[] {
  if (!Array.isArray(keys)) return []
  const out: string[] = []
  for (const key of keys) {
    if (typeof key !== 'string') continue
    const token = canonicalizeKeyboardToken(key)
    if (token.length > 0) out.push(token)
  }
  return out
}

/**
 * Return `true` when `token` is one of the four canonical modifier tokens (`ctrl`, `meta`, `shift`, `alt`).
 * @param token - Canonicalized keyboard token.
 * @returns `true` if `token` is a modifier key.
 */
export function isCanonicalModifierToken(token: string): boolean {
  return token === 'ctrl' || token === 'meta' || token === 'shift' || token === 'alt'
}

/**
 * Return `true` when a hotkey chord contains multiple non-modifier keys (e.g. `["j","a","v","a"]`
 * or `["Ctrl","z","x"]`), which Win32 `SendInput` emits as multiple sequential `WM_CHAR` / keydown
 * events and must therefore fail closed in a browser address bar.
 * @param actionKind - Atomic keyboard action kind.
 * @param keys - Raw key chord tokens, if any.
 * @returns `true` if the action is a hotkey with more than one non-modifier key.
 */
export function isMultiNonModifierHotkey(actionKind: string, keys?: readonly string[]): boolean {
  if (actionKind !== 'hotkey') return false
  const nonMods = normalizeKeyList(keys).filter(k => !isCanonicalModifierToken(k))
  return nonMods.length > 1
}

/**
 * Return `true` when a hotkey chord performs Undo or Redo (`Ctrl+Z`, `Ctrl+Shift+Z`, `Ctrl+Y`,
 * `Cmd+Z`, `Cmd+Shift+Z`, `Cmd+Y`, or Windows `Alt+Backspace`), which must fail closed in a
 * browser address bar because undo history can desynchronize the tracked line buffer and
 * restore/synthesize a dangerous URI.
 * @param actionKind - Atomic keyboard action kind.
 * @param keys - Raw key chord tokens, if any.
 * @returns `true` if the action represents an undo or redo shortcut.
 */
export function isAddressBarUndoRedoHotkey(actionKind: string, keys?: readonly string[]): boolean {
  if (actionKind !== 'hotkey') return false
  const norm = normalizeKeyList(keys)
  if (norm.length < 2) return false
  const hasCtrlOrMeta = norm.includes('ctrl') || norm.includes('meta')
  const hasShift = norm.includes('shift')
  const hasAlt = norm.includes('alt')
  const nonMods = norm.filter(k => !isCanonicalModifierToken(k))
  if (nonMods.length === 0) return false
  if (hasCtrlOrMeta && !hasAlt && (nonMods.includes('z') || (!hasShift && nonMods.includes('y')))) {
    return true
  }
  return hasAlt && !hasCtrlOrMeta && nonMods.includes('backspace')
}

/**
 * Resolve a single-key token (named punctuation, space, or single character) into the printable
 * character it inserts, or `undefined` for non-printable control/navigation keys.
 * @param rawKey - Raw keyboard key token.
 * @returns Single printable character or `undefined`.
 */
export function resolveNamedOrSingleKeyChar(rawKey: string): string | undefined {
  const token = canonicalizeKeyboardToken(rawKey)
  if (token.length === 0) return undefined
  if (token === 'space') return ' '
  if (token.length === 1) return token
  return undefined
}

/**
 * Resolve a Shift-only hotkey chord (e.g. `Shift+;`, `{Shift}+{;}`, `LShift+oem_1`, `Shift+a`)
 * into the shifted printable character it inserts, or `undefined` when not a pure Shift-char chord.
 * @param keys - Raw key chord tokens.
 * @returns Shifted printable character or `undefined`.
 */
export function resolveShiftHotkeyChar(keys?: readonly string[]): string | undefined {
  const norm = normalizeKeyList(keys)
  if (norm.length < 2) return undefined
  const hasShift = norm.includes('shift')
  if (!hasShift || norm.includes('ctrl') || norm.includes('meta') || norm.includes('alt')) {
    return undefined
  }
  const nonShiftKeys = norm.filter(k => k !== 'shift')
  if (nonShiftKeys.length !== 1) return undefined
  const target = nonShiftKeys[0]
  if (target === undefined) return undefined
  const mapped = SHIFT_CHAR_MAP[target]
  if (mapped !== undefined) return mapped
  if (/^[a-z]$/u.test(target)) return target.toUpperCase()
  return undefined
}
