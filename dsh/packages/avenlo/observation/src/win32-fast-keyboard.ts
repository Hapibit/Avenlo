/**
 * Win32 `user32.SendInput(INPUT_KEYBOARD)` fast keyboard engine for foreground
 * single-key and atomic hotkey dispatch. Uses exact x64 40-byte /
 * x86 28-byte `INPUT`/`KEYBDINPUT` binary layouts stamped with {@link AVENLO_INPUT_MARKER}
 * (`0x41564E4Cn`, ASCII `'AVNL'`) and injectable FFI seams for deterministic offline tests.
 * @module @deepseek-ai/dsh-avenlo-observation/src/win32-fast-keyboard
 */
import { setImmediate as yieldForInput } from 'node:timers/promises'
import {
  ensureWin32PerMonitorDpiAwareness,
  loadWin32KoffiModule,
  type LoadWin32KoffiOptions,
} from './cua-driver-loader.ts'
import { ObservationError, toAbortedObservationError } from './types.ts'
import { waitWithAbortSignal } from './ui-tree-utils.ts'
import { WIN32_INPUT_SIZE_X64, WIN32_INPUT_SIZE_X86 } from './win32-fast-mouse.ts'

/** Win32 `INPUT.type` discriminator for keyboard input (`INPUT_KEYBOARD = 1`). */
export const WIN32_INPUT_KEYBOARD = 1
/** Win32 `KEYEVENTF_EXTENDEDKEY` flag required for arrow, Insert/Delete/Home/End/PageUp/PageDown, and Win keys. */
export const KEYEVENTF_EXTENDEDKEY = 0x0001
/** Win32 `KEYEVENTF_KEYUP` flag signaling key release. */
export const KEYEVENTF_KEYUP = 0x0002
/** Win32 `KEYEVENTF_UNICODE` flag injecting a UTF-16 code unit via `wScan` with `wVk = 0`. */
export const KEYEVENTF_UNICODE = 0x0004
/** Fixed 32-bit `dwExtraInfo` fingerprint (`'AVNL'`) stamping Avenlo-synthesized Win32 inputs. */
export const AVENLO_INPUT_MARKER = 0x4156_4e4cn

/** Single keyboard event descriptor encoded into a Win32 `KEYBDINPUT` struct. */
export interface Win32KeyboardEventSpec {
  readonly vk: number
  readonly scan?: number
  readonly dwFlags: number
  readonly time?: number
  readonly dwExtraInfo?: bigint | number
}

/** Decoded Win32 `KEYBDINPUT` slot for structural layout verification in unit tests. */
export interface DecodedWin32KeyboardInput {
  readonly type: number
  readonly vk: number
  readonly scan: number
  readonly dwFlags: number
  readonly time: number
  readonly dwExtraInfo: bigint
}

/** Minimal injectable Win32 keyboard `SendInput` FFI surface. */
export interface Win32KeyboardFfi {
  readonly sendInput: (count: number, buffer: Uint8Array, structSize: number) => number
  readonly pointerSize?: 4 | 8
  readonly mapVirtualKey?: (vk: number, mapType: number) => number
}

/** Resolved Win32 virtual key code and extended-key bit. */
export interface ResolvedWin32VirtualKey {
  readonly vk: number
  readonly extended: boolean
}

const NAMED_VIRTUAL_KEYS: Readonly<Record<string, ResolvedWin32VirtualKey>> = {
  arrowup: { vk: 0x26, extended: true },
  up: { vk: 0x26, extended: true },
  arrowdown: { vk: 0x28, extended: true },
  down: { vk: 0x28, extended: true },
  arrowleft: { vk: 0x25, extended: true },
  left: { vk: 0x25, extended: true },
  arrowright: { vk: 0x27, extended: true },
  right: { vk: 0x27, extended: true },
  enter: { vk: 0x0d, extended: false },
  return: { vk: 0x0d, extended: false },
  space: { vk: 0x20, extended: false },
  ' ': { vk: 0x20, extended: false },
  escape: { vk: 0x1b, extended: false },
  esc: { vk: 0x1b, extended: false },
  tab: { vk: 0x09, extended: false },
  backspace: { vk: 0x08, extended: false },
  bksp: { vk: 0x08, extended: false },
  bs: { vk: 0x08, extended: false },
  delete: { vk: 0x2e, extended: true },
  del: { vk: 0x2e, extended: true },
  insert: { vk: 0x2d, extended: true },
  ins: { vk: 0x2d, extended: true },
  home: { vk: 0x24, extended: true },
  end: { vk: 0x23, extended: true },
  pageup: { vk: 0x21, extended: true },
  pgup: { vk: 0x21, extended: true },
  pagedown: { vk: 0x22, extended: true },
  pgdn: { vk: 0x22, extended: true },
  ctrl: { vk: 0x11, extended: false },
  control: { vk: 0x11, extended: false },
  lctrl: { vk: 0xa2, extended: false },
  rctrl: { vk: 0xa3, extended: true },
  shift: { vk: 0x10, extended: false },
  lshift: { vk: 0xa0, extended: false },
  rshift: { vk: 0xa1, extended: false },
  alt: { vk: 0x12, extended: false },
  menu: { vk: 0x12, extended: false },
  lalt: { vk: 0xa4, extended: false },
  ralt: { vk: 0xa5, extended: true },
  win: { vk: 0x5b, extended: true },
  windows: { vk: 0x5b, extended: true },
  meta: { vk: 0x5b, extended: true },
  super: { vk: 0x5b, extended: true },
  lwin: { vk: 0x5b, extended: true },
  rwin: { vk: 0x5c, extended: true },
  f1: { vk: 0x70, extended: false },
  f2: { vk: 0x71, extended: false },
  f3: { vk: 0x72, extended: false },
  f4: { vk: 0x73, extended: false },
  f5: { vk: 0x74, extended: false },
  f6: { vk: 0x75, extended: false },
  f7: { vk: 0x76, extended: false },
  f8: { vk: 0x77, extended: false },
  f9: { vk: 0x78, extended: false },
  f10: { vk: 0x79, extended: false },
  f11: { vk: 0x7a, extended: false },
  f12: { vk: 0x7b, extended: false },
  f13: { vk: 0x7c, extended: false },
  f14: { vk: 0x7d, extended: false },
  f15: { vk: 0x7e, extended: false },
  f16: { vk: 0x7f, extended: false },
  '=': { vk: 0xbb, extended: false },
  '+': { vk: 0xbb, extended: false },
  plus: { vk: 0xbb, extended: false },
  equal: { vk: 0xbb, extended: false },
  equals: { vk: 0xbb, extended: false },
  '-': { vk: 0xbd, extended: false },
  minus: { vk: 0xbd, extended: false },
  ',': { vk: 0xbc, extended: false },
  comma: { vk: 0xbc, extended: false },
  '.': { vk: 0xbe, extended: false },
  period: { vk: 0xbe, extended: false },
  '/': { vk: 0xbf, extended: false },
  slash: { vk: 0xbf, extended: false },
  ';': { vk: 0xba, extended: false },
  semicolon: { vk: 0xba, extended: false },
  '\'': { vk: 0xde, extended: false },
  quote: { vk: 0xde, extended: false },
  '[': { vk: 0xdb, extended: false },
  ']': { vk: 0xdd, extended: false },
  '\\': { vk: 0xdc, extended: false },
  '`': { vk: 0xc0, extended: false },
}

/**
 * Resolve a normalized key name (e.g. `'ArrowUp'`, `'Up'`, `'Enter'`, `' '`, `'{ENTER}'`, `'Ctrl'`, `'a'`, `'F5'`)
 * to its Win32 Virtual-Key code and extended-key flag, or `undefined` if unsupported.
 * @param rawKey - Key name string from tool parameters or voice reflex commands.
 * @returns Resolved `{ vk, extended }` or `undefined` when caller should fall back to CUA driver.
 */
export function resolveWin32VirtualKey(rawKey: string): ResolvedWin32VirtualKey | undefined {
  if (rawKey === ' ') return { vk: 0x20, extended: false }
  const trimmed = rawKey.trim()
  if (trimmed.length === 0) return undefined
  const unbraced = trimmed.length > 2 && trimmed.startsWith('{') && trimmed.endsWith('}')
    ? trimmed.slice(1, -1).trim()
    : trimmed
  if (unbraced.length === 0) return undefined
  const lower = unbraced.toLowerCase().replace(/[\s_-]+/gu, '')
  const named = NAMED_VIRTUAL_KEYS[lower] ?? NAMED_VIRTUAL_KEYS[unbraced.toLowerCase()]
  if (named !== undefined) return named
  if (unbraced.length === 1) {
    const upper = unbraced.toUpperCase()
    const code = upper.charCodeAt(0)
    if ((code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a)) {
      return { vk: code, extended: false }
    }
  }
  return undefined
}

/**
 * Encode keyboard events into ABI-exact Win32 `INPUT[]` memory (`40` bytes on x64, `28` bytes on x86).
 * @param events - Ordered key-down / key-up descriptors.
 * @param pointerSize - Target pointer width (`8` for Win64 x64 default, `4` for Win32 x86).
 * @returns Contiguous binary buffer suitable for `user32.SendInput`.
 */
export function encodeWin32KeyboardInputs(
  events: readonly Win32KeyboardEventSpec[],
  pointerSize: 4 | 8 = 8,
): Buffer {
  const inputSize = pointerSize === 8 ? WIN32_INPUT_SIZE_X64 : WIN32_INPUT_SIZE_X86
  const unionOffset = pointerSize === 8 ? 8 : 4
  const extraOffset = pointerSize === 8 ? 24 : 16
  const buf = Buffer.alloc(events.length * inputSize)

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]
    if (ev === undefined) continue
    const base = i * inputSize
    buf.writeUInt32LE(WIN32_INPUT_KEYBOARD, base)
    buf.writeUInt16LE(ev.vk & 0xffff, base + unionOffset)
    buf.writeUInt16LE((ev.scan ?? 0) & 0xffff, base + unionOffset + 2)
    buf.writeUInt32LE((Math.trunc(ev.dwFlags)) >>> 0, base + unionOffset + 4)
    buf.writeUInt32LE((Math.trunc(ev.time ?? 0)) >>> 0, base + unionOffset + 8)
    const extra = typeof ev.dwExtraInfo === 'bigint'
      ? ev.dwExtraInfo
      : BigInt(Math.trunc(ev.dwExtraInfo ?? Number(AVENLO_INPUT_MARKER)))
    if (pointerSize === 8) {
      buf.writeBigUInt64LE(BigInt.asUintN(64, extra), base + extraOffset)
    } else {
      buf.writeUInt32LE(Number(BigInt.asUintN(32, extra)), base + extraOffset)
    }
  }
  return buf
}

/**
 * Decode a single `INPUT` (`INPUT_KEYBOARD`) slot at `index` from a `SendInput` buffer.
 * @param buffer - Raw `INPUT[]` buffer produced by {@link encodeWin32KeyboardInputs}.
 * @param index - Zero-based slot index (default `0`).
 * @param pointerSize - Target pointer width (`8` for x64, `4` for x86).
 * @returns Decoded binary fields for testing and diagnostics.
 */
export function decodeWin32KeyboardInput(
  buffer: Uint8Array,
  index = 0,
  pointerSize: 4 | 8 = 8,
): DecodedWin32KeyboardInput {
  const inputSize = pointerSize === 8 ? WIN32_INPUT_SIZE_X64 : WIN32_INPUT_SIZE_X86
  const unionOffset = pointerSize === 8 ? 8 : 4
  const extraOffset = pointerSize === 8 ? 24 : 16
  const base = Math.max(0, Math.trunc(index)) * inputSize
  if (base + inputSize > buffer.byteLength) {
    throw new RangeError(`Buffer too small to decode KEYBDINPUT[${String(index)}] (${String(buffer.byteLength)} bytes)`)
  }
  const view = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  return {
    type: view.readUInt32LE(base),
    vk: view.readUInt16LE(base + unionOffset),
    scan: view.readUInt16LE(base + unionOffset + 2),
    dwFlags: view.readUInt32LE(base + unionOffset + 4),
    time: view.readUInt32LE(base + unionOffset + 8),
    dwExtraInfo: pointerSize === 8
      ? view.readBigUInt64LE(base + extraOffset)
      : BigInt(view.readUInt32LE(base + extraOffset)),
  }
}

let cachedKeyboardFfi: Win32KeyboardFfi | null | undefined

/**
 * Bind `user32.dll` `SendInput` for zero-subprocess Windows keyboard injection.
 * @param options - Optional koffi loader and platform overrides for tests.
 * @returns Bound {@link Win32KeyboardFfi} or `null` on non-Windows / missing `koffi`.
 */
export function createWin32KeyboardFfi(
  options: LoadWin32KoffiOptions & { readonly platform?: NodeJS.Platform } = {},
): Win32KeyboardFfi | null {
  const isDefault = options.platform === undefined && options.directRequire === undefined && options.startDir === undefined
  if (isDefault && cachedKeyboardFfi !== undefined) return cachedKeyboardFfi
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    if (isDefault) cachedKeyboardFfi = null
    return null
  }
  const koffi = loadWin32KoffiModule(options)
  if (koffi === null) {
    if (isDefault) cachedKeyboardFfi = null
    return null
  }
  try {
    const user32 = koffi.load('user32.dll')
    ensureWin32PerMonitorDpiAwareness(user32)
    const rawSendInput = user32.func('SendInput', 'uint32', ['uint32', 'uint8*', 'int'])
    const rawMapVirtualKey = user32.func('MapVirtualKeyW', 'uint32', ['uint32', 'uint32'])
    const pointerSize: 4 | 8 = process.arch === 'ia32' ? 4 : 8
    const ffi: Win32KeyboardFfi = {
      pointerSize,
      sendInput: (count, buffer, structSize) => Number(rawSendInput(count, buffer, structSize)),
      mapVirtualKey: (vk, mapType) => Number(rawMapVirtualKey(vk, mapType)),
    }
    if (isDefault) cachedKeyboardFfi = ffi
    return ffi
  } catch (error: unknown) {
    console.warn('win32-fast-keyboard: failed to bind SendInput:', error instanceof Error ? error.message : String(error))
    if (isDefault) cachedKeyboardFfi = null
    return null
  }
}

/**
 * Dispatch one foreground key tap (down + up atomically in one `SendInput` call) in `< 1 ms`.
 * @param keyName - Key name (e.g. `'ArrowUp'`, `'Left'`, `'Enter'`).
 * @param ffi - Optional injected {@link Win32KeyboardFfi}; auto-resolves on Windows when omitted.
 * @returns `true` when the key was mapped and delivered by Win32 `SendInput`, otherwise `false`.
 */
function resolveHardwareScanCode(ffi: Win32KeyboardFfi, vk: number): number {
  return ffi.mapVirtualKey ? (ffi.mapVirtualKey(vk, 0) & 0xff) : 0
}

export function dispatchWin32FastKey(keyName: string, ffi?: Win32KeyboardFfi | null): boolean {
  const resolved = resolveWin32VirtualKey(keyName)
  if (resolved === undefined) return false
  const activeFfi = ffi === undefined ? createWin32KeyboardFfi() : ffi
  if (activeFfi === null) return false
  const pointerSize: 4 | 8 = activeFfi.pointerSize ?? (process.arch === 'ia32' ? 4 : 8)
  const structSize = pointerSize === 8 ? WIN32_INPUT_SIZE_X64 : WIN32_INPUT_SIZE_X86
  const extFlag = resolved.extended ? KEYEVENTF_EXTENDEDKEY : 0
  const scan = resolveHardwareScanCode(activeFfi, resolved.vk)
  const buf = encodeWin32KeyboardInputs([
    { vk: resolved.vk, scan, dwFlags: extFlag, dwExtraInfo: AVENLO_INPUT_MARKER },
    { vk: resolved.vk, scan, dwFlags: extFlag | KEYEVENTF_KEYUP, dwExtraInfo: AVENLO_INPUT_MARKER },
  ], pointerSize)
  return sendKeySequence(activeFfi, 2, buf, structSize)
}

/** A partially sent chord cannot be safely replayed by a fallback driver. Release only the keys still held. */
function sendKeySequence(ffi: Win32KeyboardFfi, count: number, buf: Buffer, size: number): boolean {
  const sent = ffi.sendInput(count, buf, size)
  if (sent === count) return true
  if (sent === 0) return false
  const held = Math.min(sent, count - sent)
  if (held > 0) ffi.sendInput(held, buf.subarray((count - held) * size), size)
  throw new ObservationError('CONTROL_DENIED', '按键序列仅部分送达，已阻止自动重放。请检查前台窗口。')
}

/**
 * Dispatch an atomic foreground hotkey chord (press all keys in order, release in reverse order
 * inside one `SendInput` call) in `< 1 ms`.
 * @param keys - Ordered key names (1–5 keys, e.g. `['Ctrl', 'Z']`).
 * @param ffi - Optional injected {@link Win32KeyboardFfi}; auto-resolves on Windows when omitted.
 * @returns `true` when every key resolved and `SendInput` delivered the full sequence.
 */
export function dispatchWin32FastHotkey(keys: readonly string[], ffi?: Win32KeyboardFfi | null): boolean {
  if (keys.length === 0 || keys.length > 5) return false
  const resolvedList: ResolvedWin32VirtualKey[] = []
  for (const rawKey of keys) {
    const mapped = resolveWin32VirtualKey(rawKey)
    if (mapped === undefined) return false
    resolvedList.push(mapped)
  }
  const activeFfi = ffi === undefined ? createWin32KeyboardFfi() : ffi
  if (activeFfi === null) return false
  const pointerSize: 4 | 8 = activeFfi.pointerSize ?? (process.arch === 'ia32' ? 4 : 8)
  const structSize = pointerSize === 8 ? WIN32_INPUT_SIZE_X64 : WIN32_INPUT_SIZE_X86
  const events: Win32KeyboardEventSpec[] = []
  for (const item of resolvedList) {
    events.push({
      vk: item.vk,
      scan: resolveHardwareScanCode(activeFfi, item.vk),
      dwFlags: item.extended ? KEYEVENTF_EXTENDEDKEY : 0,
      dwExtraInfo: AVENLO_INPUT_MARKER,
    })
  }
  for (let i = resolvedList.length - 1; i >= 0; i -= 1) {
    const item = resolvedList[i]
    if (item === undefined) continue
    events.push({
      vk: item.vk,
      scan: resolveHardwareScanCode(activeFfi, item.vk),
      dwFlags: (item.extended ? KEYEVENTF_EXTENDEDKEY : 0) | KEYEVENTF_KEYUP,
      dwExtraInfo: AVENLO_INPUT_MARKER,
    })
  }
  const buf = encodeWin32KeyboardInputs(events, pointerSize)
  return sendKeySequence(activeFfi, events.length, buf, structSize)
}

const TIMED_SINGLE_KEY_DWELL_MS = 4
const TIMED_CHORD_DWELL_MS = 8

async function dispatchWin32TimedKeys(
  keys: readonly ResolvedWin32VirtualKey[],
  ffi: Win32KeyboardFfi,
  signal?: AbortSignal,
): Promise<boolean> {
  const pointerSize: 4 | 8 = ffi.pointerSize ?? (process.arch === 'ia32' ? 4 : 8)
  const structSize = pointerSize === 8 ? WIN32_INPUT_SIZE_X64 : WIN32_INPUT_SIZE_X86
  const downEvents: Win32KeyboardEventSpec[] = keys.map(item => ({
    vk: item.vk,
    scan: resolveHardwareScanCode(ffi, item.vk),
    dwFlags: item.extended ? KEYEVENTF_EXTENDEDKEY : 0,
    dwExtraInfo: AVENLO_INPUT_MARKER,
  }))
  const upEvents: Win32KeyboardEventSpec[] = [...keys].reverse().map(item => ({
    vk: item.vk,
    scan: resolveHardwareScanCode(ffi, item.vk),
    dwFlags: (item.extended ? KEYEVENTF_EXTENDEDKEY : 0) | KEYEVENTF_KEYUP,
    dwExtraInfo: AVENLO_INPUT_MARKER,
  }))
  const downBuf = encodeWin32KeyboardInputs(downEvents, pointerSize)
  const upBuf = encodeWin32KeyboardInputs(upEvents, pointerSize)
  const sentDown = ffi.sendInput(downEvents.length, downBuf, structSize)
  if (sentDown === 0) return false
  if (sentDown < downEvents.length) {
    const partialUp = encodeWin32KeyboardInputs(upEvents.slice(upEvents.length - sentDown), pointerSize)
    ffi.sendInput(sentDown, partialUp, structSize)
    throw new ObservationError('CONTROL_DENIED', '按键序列仅部分送达，已阻止自动重放。请检查前台窗口。')
  }
  const dwellMs = keys.length === 1 ? TIMED_SINGLE_KEY_DWELL_MS : TIMED_CHORD_DWELL_MS
  try {
    if (signal !== undefined) {
      await waitWithAbortSignal(dwellMs, signal)
    } else {
      await new Promise<void>((resolve) => { setTimeout(resolve, dwellMs) })
    }
  } finally {
    ffi.sendInput(upEvents.length, upBuf, structSize)
  }
  return true
}

/** Cap uninterrupted UTF-16 input in both the native and driver paths. */
export const FOREGROUND_TEXT_CHUNK_UNITS = 32
const UNICODE_TYPE_CHUNK_EVENTS = FOREGROUND_TEXT_CHUNK_UNITS * 2

/**
 * Encode foreground Unicode text into Win32 `SendInput` keyboard events using `KEYEVENTF_UNICODE`
 * for UTF-16 BMP & surrogate pairs, mapping `\r\n` / `\r` / `\n` to `VK_RETURN` and `\t` to `VK_TAB`.
 * Rejects disallowed ASCII control characters and unpaired UTF-16 surrogates (`null`).
 * @param text - Text payload to inject.
 * @returns Encoded keyboard event sequence, or `null` when disallowed control characters or lone surrogates appear.
 */
export function encodeWin32UnicodeTextEvents(
  text: string,
  mapVirtualKey?: (vk: number, mapType: number) => number,
): readonly Win32KeyboardEventSpec[] | null {
  const events: Win32KeyboardEventSpec[] = []
  const enterScan = mapVirtualKey ? (mapVirtualKey(0x0d, 0) & 0xff) : 0
  const tabScan = mapVirtualKey ? (mapVirtualKey(0x09, 0) & 0xff) : 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code === 0x0d) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 0x0a) i += 1
      events.push({ vk: 0x0d, scan: enterScan, dwFlags: 0, dwExtraInfo: AVENLO_INPUT_MARKER })
      events.push({ vk: 0x0d, scan: enterScan, dwFlags: KEYEVENTF_KEYUP, dwExtraInfo: AVENLO_INPUT_MARKER })
      continue
    }
    if (code === 0x0a) {
      events.push({ vk: 0x0d, scan: enterScan, dwFlags: 0, dwExtraInfo: AVENLO_INPUT_MARKER })
      events.push({ vk: 0x0d, scan: enterScan, dwFlags: KEYEVENTF_KEYUP, dwExtraInfo: AVENLO_INPUT_MARKER })
      continue
    }
    if (code === 0x09) {
      events.push({ vk: 0x09, scan: tabScan, dwFlags: 0, dwExtraInfo: AVENLO_INPUT_MARKER })
      events.push({ vk: 0x09, scan: tabScan, dwFlags: KEYEVENTF_KEYUP, dwExtraInfo: AVENLO_INPUT_MARKER })
      continue
    }
    if (code < 0x20 || code === 0x7f) return null
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = i + 1 < text.length ? text.charCodeAt(i + 1) : -1
      if (low < 0xdc00 || low > 0xdfff) return null
      i += 1
      events.push({ vk: 0, scan: code, dwFlags: KEYEVENTF_UNICODE, dwExtraInfo: AVENLO_INPUT_MARKER })
      events.push({ vk: 0, scan: code, dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, dwExtraInfo: AVENLO_INPUT_MARKER })
      events.push({ vk: 0, scan: low, dwFlags: KEYEVENTF_UNICODE, dwExtraInfo: AVENLO_INPUT_MARKER })
      events.push({ vk: 0, scan: low, dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, dwExtraInfo: AVENLO_INPUT_MARKER })
      continue
    }
    if (code >= 0xdc00 && code <= 0xdfff) return null
    events.push({ vk: 0, scan: code, dwFlags: KEYEVENTF_UNICODE, dwExtraInfo: AVENLO_INPUT_MARKER })
    events.push({ vk: 0, scan: code, dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, dwExtraInfo: AVENLO_INPUT_MARKER })
  }
  return events
}

/**
 * Type Unicode text immediately into the Windows foreground via chunked `user32.SendInput` (`KEYEVENTF_UNICODE`).
 * Let the worker consume pending abort messages and verify the foreground between chunks.
 * Fails closed with `ObservationError('CONTROL_DENIED', ...)` if `SendInput` fails after any events have already been
 * injected, preventing duplicate typing via driver fallback.
 * @param text - String to type.
 * @param ffi - Optional injected {@link Win32KeyboardFfi}.
 * @param signal - Optional cancellation signal checked before each chunk.
 * @param recheckForeground - Revalidate the initial target after yielding to the event loop.
 * @returns `true` if `SendInput` dispatched every event, or `false` when keyboard FFI is unavailable or fails before injecting any event.
 */
export async function dispatchWin32FastTypeText(
  text: string,
  ffi: Win32KeyboardFfi | null = createWin32KeyboardFfi(),
  signal?: AbortSignal,
  recheckForeground?: () => void,
): Promise<boolean> {
  if (signal?.aborted) throw toAbortedObservationError(signal.reason)
  if (ffi === null) return false
  const events = encodeWin32UnicodeTextEvents(text, ffi.mapVirtualKey)
  if (events === null) {
    throw new ObservationError('INVALID_ACTION', 'observation: type_text 包含不受支持的控制字符或无效 UTF-16 代理对')
  }
  if (events.length === 0) return true
  const pointerSize = ffi.pointerSize ?? (process.arch === 'ia32' ? 4 : 8)
  const structSize = pointerSize === 8 ? WIN32_INPUT_SIZE_X64 : WIN32_INPUT_SIZE_X86
  for (let offset = 0; offset < events.length;) {
    if (offset > 0) await yieldForInput()
    if (signal?.aborted) throw toAbortedObservationError(signal.reason)
    if (offset > 0) recheckForeground?.()
    let end = Math.min(events.length, offset + UNICODE_TYPE_CHUNK_EVENTS)
    // Each UTF-16 unit emits down/up. Never split a surrogate pair across a cancellation point.
    const lastScan = events[end - 1]?.scan
    if (lastScan !== undefined && lastScan >= 0xd800 && lastScan <= 0xdbff) end -= 2
    const chunk = events.slice(offset, end)
    const buf = encodeWin32KeyboardInputs(chunk, pointerSize)
    const sent = ffi.sendInput(chunk.length, buf, structSize)
    if (sent !== chunk.length) {
      if (offset > 0 || sent > 0) {
        throw new ObservationError(
          'CONTROL_DENIED',
          'observation: Win32 type_text SendInput 部分注入后失败，已阻断回退以避免重复输入',
        )
      }
      return false
    }
    offset = end
  }
  return true
}

/**
 * Attempt Win32 foreground keyboard dispatch for `press_key`, `hotkey`, or `type_text`
 * worker params. Returns a structured receipt on hit, or `undefined` to fall back to `@trycua/cua-driver`.
 * @param actionKind - Worker action discriminator (`'press_key'`, `'hotkey'`, or `'type_text'`).
 * @param params - Normalized worker act payload.
 * @param ffi - Resolved {@link Win32KeyboardFfi} or `null`.
 * @param signal - Optional cancellation signal for chunked `type_text`.
 * @param recheckForeground - Verify focus ownership before continuing a long text entry.
 * @returns Fast-keyboard receipt or `undefined`.
 */
export async function tryDispatchWin32FastKeyAction(
  actionKind: string,
  params: Readonly<Record<string, unknown>>,
  ffi: Win32KeyboardFfi | null,
  signal?: AbortSignal,
  recheckForeground?: () => void,
): Promise<Record<string, unknown> | undefined> {
  if (signal?.aborted) throw toAbortedObservationError(signal.reason)
  if (ffi === null) return undefined
  if (actionKind === 'press_key') {
    const key = typeof params.key === 'string' ? params.key : ''
    if (ffi.mapVirtualKey !== undefined) {
      const resolved = resolveWin32VirtualKey(key)
      if (resolved === undefined || !await dispatchWin32TimedKeys([resolved], ffi, signal)) return undefined
      return { performed: 'press_key', key, deliveryMode: 'foreground', fastKeyboard: true }
    }
    if (!dispatchWin32FastKey(key, ffi)) return undefined
    return { performed: 'press_key', key, deliveryMode: 'foreground', fastKeyboard: true }
  }
  if (actionKind === 'hotkey') {
    const keys = Array.isArray(params.keys) ? params.keys.filter((k): k is string => typeof k === 'string') : []
    if (ffi.mapVirtualKey !== undefined) {
      if (keys.length === 0 || keys.length > 5) return undefined
      const resolvedList: ResolvedWin32VirtualKey[] = []
      for (const rawKey of keys) {
        const mapped = resolveWin32VirtualKey(rawKey)
        if (mapped === undefined) return undefined
        resolvedList.push(mapped)
      }
      if (!await dispatchWin32TimedKeys(resolvedList, ffi, signal)) return undefined
      return { performed: 'hotkey', deliveryMode: 'foreground', fastKeyboard: true }
    }
    if (!dispatchWin32FastHotkey(keys, ffi)) return undefined
    return { performed: 'hotkey', deliveryMode: 'foreground', fastKeyboard: true }
  }
  if (actionKind === 'type_text') {
    const text = typeof params.text === 'string' ? params.text : undefined
    if (text === undefined || !await dispatchWin32FastTypeText(text, ffi, signal, recheckForeground)) return undefined
    return { performed: 'type_text', length: text.length, deliveryMode: 'foreground', fastKeyboard: true }
  }
  return undefined
}
