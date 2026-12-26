/**
 * Cursor- and selection-aware single-line address-bar buffer and keyboard/hotkey evaluator
 * for Layer 3 split-chunk, word-delete, cut, undo/redo, and cursor-editing dangerous browser URI defense.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-address-bar-buffer
 */
import {
  canonicalizeKeyboardToken,
  isAddressBarUndoRedoHotkey,
  isCanonicalModifierToken,
  isMultiNonModifierHotkey,
  normalizeKeyList,
  resolveNamedOrSingleKeyChar,
  resolveShiftHotkeyChar,
} from './skydive-key-tokens.ts'

export { canonicalizeKeyboardToken, isAddressBarUndoRedoHotkey, isMultiNonModifierHotkey, normalizeKeyList }

const MAX_ADDRESS_BAR_BUFFER_CHARS = 512

const LINE_RESET_KEYS: ReadonlySet<string> = new Set(['enter', 'escape', 'tab'])

const WORD_CHAR_RE = /[\p{L}\p{N}_]/u

/** Deterministic buffer step verdict. */
export type AddressBarBufferVerdict =
  | { readonly blocked: false }
  | {
    readonly blocked: true
    readonly reason: 'dangerous_uri_blocked'
    readonly detail: string
  }

/**
 * Instance-owned cursor- and selection-aware single-line buffer tracking consecutive keyboard
 * chunks, selection ranges (`[selectionAnchor, cursorPos]`), word deletions, cuts, and
 * cursor-editing keys in a browser address bar so split-chunk or editing sequences cannot
 * evade URI filtering.
 */
export class BrowserAddressBarBuffer {
  private activeWindowKey = ''
  private lineBuffer = ''
  private shadowSetValue = ''
  private selectionAnchor = 0
  private cursorPos = 0

  private ensureWindow(windowKey: string): void {
    if (this.activeWindowKey !== windowKey) {
      this.activeWindowKey = windowKey
      this.lineBuffer = ''
      this.shadowSetValue = ''
      this.selectionAnchor = 0
      this.cursorPos = 0
    }
  }

  private hasSelection(): boolean {
    return this.selectionAnchor !== this.cursorPos
  }

  private selectionRange(): readonly [number, number] {
    return this.selectionAnchor <= this.cursorPos
      ? [this.selectionAnchor, this.cursorPos]
      : [this.cursorPos, this.selectionAnchor]
  }

  private clampToLimit(text: string, cursor: number): { readonly text: string; readonly cursor: number } {
    if (text.length <= MAX_ADDRESS_BAR_BUFFER_CHARS) {
      return { text, cursor: Math.max(0, Math.min(text.length, cursor)) }
    }
    if (cursor <= MAX_ADDRESS_BAR_BUFFER_CHARS / 2) {
      return {
        text: text.slice(0, MAX_ADDRESS_BAR_BUFFER_CHARS),
        cursor: Math.max(0, cursor),
      }
    }
    const excess = text.length - MAX_ADDRESS_BAR_BUFFER_CHARS
    return {
      text: text.slice(excess),
      cursor: Math.max(0, Math.min(MAX_ADDRESS_BAR_BUFFER_CHARS, cursor - excess)),
    }
  }

  private findWordBoundaryLeft(from: number): number {
    let pos = from
    while (pos > 0 && /\s/u.test(this.lineBuffer.charAt(pos - 1))) pos -= 1
    if (pos === 0) return 0
    if (WORD_CHAR_RE.test(this.lineBuffer.charAt(pos - 1))) {
      while (pos > 0 && WORD_CHAR_RE.test(this.lineBuffer.charAt(pos - 1))) pos -= 1
    } else {
      while (
        pos > 0
        && !/\s/u.test(this.lineBuffer.charAt(pos - 1))
        && !WORD_CHAR_RE.test(this.lineBuffer.charAt(pos - 1))
      ) {
        pos -= 1
      }
    }
    return pos
  }

  private findWordBoundaryRight(from: number): number {
    let pos = from
    const len = this.lineBuffer.length
    if (pos >= len) return len
    if (/\s/u.test(this.lineBuffer.charAt(pos))) {
      while (pos < len && /\s/u.test(this.lineBuffer.charAt(pos))) pos += 1
      return pos
    }
    if (WORD_CHAR_RE.test(this.lineBuffer.charAt(pos))) {
      while (pos < len && WORD_CHAR_RE.test(this.lineBuffer.charAt(pos))) pos += 1
    } else {
      while (
        pos < len
        && !/\s/u.test(this.lineBuffer.charAt(pos))
        && !WORD_CHAR_RE.test(this.lineBuffer.charAt(pos))
      ) {
        pos += 1
      }
    }
    while (pos < len && /\s/u.test(this.lineBuffer.charAt(pos))) pos += 1
    return pos
  }

  /**
   * Clear buffered characters and collapse selection (e.g. on focus loss, click, Enter, Escape, Tab).
   * @param windowKey - Optional active window key to associate with the reset buffer.
   */
  reset(windowKey?: string): void {
    this.activeWindowKey = windowKey ?? ''
    this.lineBuffer = ''
    this.shadowSetValue = ''
    this.selectionAnchor = 0
    this.cursorPos = 0
  }

  /**
   * Select the entire buffered line (`Ctrl+A` / `Cmd+A`) as `[0, lineBuffer.length]`.
   * @param windowKey - Stable key identifying the focused browser window.
   */
  selectAll(windowKey: string): void {
    this.ensureWindow(windowKey)
    this.selectionAnchor = 0
    this.cursorPos = this.lineBuffer.length
  }

  /**
   * Move the tracked caret to index `0` (`Home`, or `Shift+Home` when `extendSelection` is `true`).
   * @param windowKey - Stable key identifying the focused browser window.
   * @param extendSelection - Keep `selectionAnchor` fixed to extend selection when `true`.
   */
  moveHome(windowKey: string, extendSelection = false): void {
    this.ensureWindow(windowKey)
    this.cursorPos = 0
    if (!extendSelection) this.selectionAnchor = 0
  }

  /**
   * Move the tracked caret to the end of the line (`End`, or `Shift+End` when `extendSelection` is `true`).
   * @param windowKey - Stable key identifying the focused browser window.
   * @param extendSelection - Keep `selectionAnchor` fixed to extend selection when `true`.
   */
  moveEnd(windowKey: string, extendSelection = false): void {
    this.ensureWindow(windowKey)
    this.cursorPos = this.lineBuffer.length
    if (!extendSelection) this.selectionAnchor = this.cursorPos
  }

  /**
   * Move the tracked caret one character left (`Left` / `Shift+Left`), collapsing an active
   * selection to its start when `extendSelection` is `false`.
   * @param windowKey - Stable key identifying the focused browser window.
   * @param extendSelection - Extend selection instead of collapsing when `true`.
   */
  moveLeft(windowKey: string, extendSelection = false): void {
    this.ensureWindow(windowKey)
    if (!extendSelection && this.hasSelection()) {
      const [start] = this.selectionRange()
      this.cursorPos = start
      this.selectionAnchor = start
      return
    }
    if (this.cursorPos > 0) this.cursorPos -= 1
    if (!extendSelection) this.selectionAnchor = this.cursorPos
  }

  /**
   * Move the tracked caret one character right (`Right` / `Shift+Right`), collapsing an active
   * selection to its end when `extendSelection` is `false`.
   * @param windowKey - Stable key identifying the focused browser window.
   * @param extendSelection - Extend selection instead of collapsing when `true`.
   */
  moveRight(windowKey: string, extendSelection = false): void {
    this.ensureWindow(windowKey)
    if (!extendSelection && this.hasSelection()) {
      const [, end] = this.selectionRange()
      this.cursorPos = end
      this.selectionAnchor = end
      return
    }
    if (this.cursorPos < this.lineBuffer.length) this.cursorPos += 1
    if (!extendSelection) this.selectionAnchor = this.cursorPos
  }

  /**
   * Move the tracked caret backward across one word (`Ctrl+Left` / `Ctrl+Shift+Left`).
   * @param windowKey - Stable key identifying the focused browser window.
   * @param extendSelection - Keep `selectionAnchor` fixed to extend selection when `true`.
   */
  moveWordLeft(windowKey: string, extendSelection = false): void {
    this.ensureWindow(windowKey)
    this.cursorPos = this.findWordBoundaryLeft(this.cursorPos)
    if (!extendSelection) this.selectionAnchor = this.cursorPos
  }

  /**
   * Move the tracked caret forward across one word (`Ctrl+Right` / `Ctrl+Shift+Right`).
   * @param windowKey - Stable key identifying the focused browser window.
   * @param extendSelection - Keep `selectionAnchor` fixed to extend selection when `true`.
   */
  moveWordRight(windowKey: string, extendSelection = false): void {
    this.ensureWindow(windowKey)
    this.cursorPos = this.findWordBoundaryRight(this.cursorPos)
    if (!extendSelection) this.selectionAnchor = this.cursorPos
  }

  /**
   * Preview the resulting line if Backspace were applied at the current caret/selection without mutating state.
   * @param windowKey - Stable key identifying the focused browser window.
   * @returns Previewed buffer line after a single backspace.
   */
  previewBackspace(windowKey: string): string {
    if (this.activeWindowKey !== windowKey) return ''
    if (this.hasSelection()) {
      const [start, end] = this.selectionRange()
      return this.lineBuffer.slice(0, start) + this.lineBuffer.slice(end)
    }
    if (this.cursorPos <= 0) return this.lineBuffer
    return this.lineBuffer.slice(0, this.cursorPos - 1) + this.lineBuffer.slice(this.cursorPos)
  }

  /**
   * Remove the active selection or the character immediately before the caret on Backspace.
   * @param windowKey - Stable key identifying the focused browser window.
   */
  backspace(windowKey: string): void {
    this.ensureWindow(windowKey)
    if (this.hasSelection()) {
      const [start, end] = this.selectionRange()
      this.lineBuffer = this.lineBuffer.slice(0, start) + this.lineBuffer.slice(end)
      this.cursorPos = start
      this.selectionAnchor = start
      return
    }
    if (this.cursorPos > 0) {
      this.lineBuffer = this.lineBuffer.slice(0, this.cursorPos - 1) + this.lineBuffer.slice(this.cursorPos)
      this.cursorPos -= 1
      this.selectionAnchor = this.cursorPos
    }
  }

  /**
   * Preview the resulting line if Delete were applied at the current caret/selection without mutating state.
   * @param windowKey - Stable key identifying the focused browser window.
   * @returns Previewed buffer line after a single forward delete.
   */
  previewDeleteForward(windowKey: string): string {
    if (this.activeWindowKey !== windowKey) return ''
    if (this.hasSelection()) {
      const [start, end] = this.selectionRange()
      return this.lineBuffer.slice(0, start) + this.lineBuffer.slice(end)
    }
    if (this.cursorPos >= this.lineBuffer.length) return this.lineBuffer
    return this.lineBuffer.slice(0, this.cursorPos) + this.lineBuffer.slice(this.cursorPos + 1)
  }

  /**
   * Remove the active selection or the character immediately after the caret on Delete.
   * @param windowKey - Stable key identifying the focused browser window.
   */
  deleteForward(windowKey: string): void {
    this.ensureWindow(windowKey)
    if (this.hasSelection()) {
      const [start, end] = this.selectionRange()
      this.lineBuffer = this.lineBuffer.slice(0, start) + this.lineBuffer.slice(end)
      this.cursorPos = start
      this.selectionAnchor = start
      return
    }
    if (this.cursorPos < this.lineBuffer.length) {
      this.lineBuffer = this.lineBuffer.slice(0, this.cursorPos) + this.lineBuffer.slice(this.cursorPos + 1)
      this.selectionAnchor = this.cursorPos
    }
  }

  /**
   * Preview the resulting line if `Ctrl+Backspace` (delete word left, or active selection) were applied.
   * @param windowKey - Stable key identifying the focused browser window.
   * @returns Previewed buffer line after deleting one word left.
   */
  previewDeleteWordBackward(windowKey: string): string {
    if (this.activeWindowKey !== windowKey) return ''
    if (this.hasSelection()) {
      const [start, end] = this.selectionRange()
      return this.lineBuffer.slice(0, start) + this.lineBuffer.slice(end)
    }
    if (this.cursorPos <= 0) return this.lineBuffer
    const target = this.findWordBoundaryLeft(this.cursorPos)
    return this.lineBuffer.slice(0, target) + this.lineBuffer.slice(this.cursorPos)
  }

  /**
   * Return candidate post-`Ctrl+Backspace` lines across Chromium/Windows word-segmentation
   * variants (including whitespace-only deletion before a caret) for fail-closed URI screening.
   * @param windowKey - Stable key identifying the focused browser window.
   * @returns Non-empty list of candidate lines to check against dangerous URI patterns.
   */
  previewDeleteWordBackwardCandidates(windowKey: string): readonly string[] {
    const primary = this.previewDeleteWordBackward(windowKey)
    if (this.activeWindowKey !== windowKey || this.hasSelection() || this.cursorPos <= 0) {
      return [primary]
    }
    const candidates = [primary]
    let wsPos = this.cursorPos
    while (wsPos > 0 && /\s/u.test(this.lineBuffer.charAt(wsPos - 1))) wsPos -= 1
    if (wsPos < this.cursorPos) {
      const wsOnly = this.lineBuffer.slice(0, wsPos) + this.lineBuffer.slice(this.cursorPos)
      if (wsOnly !== primary) candidates.push(wsOnly)
    }
    return candidates
  }

  /**
   * Apply `Ctrl+Backspace`, deleting the active selection or the word immediately before the caret.
   * @param windowKey - Stable key identifying the focused browser window.
   */
  deleteWordBackward(windowKey: string): void {
    this.ensureWindow(windowKey)
    if (this.hasSelection()) {
      this.backspace(windowKey)
      return
    }
    if (this.cursorPos <= 0) return
    const target = this.findWordBoundaryLeft(this.cursorPos)
    this.lineBuffer = this.lineBuffer.slice(0, target) + this.lineBuffer.slice(this.cursorPos)
    this.cursorPos = target
    this.selectionAnchor = target
  }

  /**
   * Preview the resulting line if `Ctrl+Delete` (delete word right, or active selection) were applied.
   * @param windowKey - Stable key identifying the focused browser window.
   * @returns Previewed buffer line after deleting one word right.
   */
  previewDeleteWordForward(windowKey: string): string {
    if (this.activeWindowKey !== windowKey) return ''
    if (this.hasSelection()) {
      const [start, end] = this.selectionRange()
      return this.lineBuffer.slice(0, start) + this.lineBuffer.slice(end)
    }
    if (this.cursorPos >= this.lineBuffer.length) return this.lineBuffer
    const target = this.findWordBoundaryRight(this.cursorPos)
    return this.lineBuffer.slice(0, this.cursorPos) + this.lineBuffer.slice(target)
  }

  /**
   * Return candidate post-`Ctrl+Delete` lines across Chromium/Windows word-segmentation
   * variants (including whitespace-plus-next-word deletion) for fail-closed URI screening.
   * @param windowKey - Stable key identifying the focused browser window.
   * @returns Non-empty list of candidate lines to check against dangerous URI patterns.
   */
  previewDeleteWordForwardCandidates(windowKey: string): readonly string[] {
    const primary = this.previewDeleteWordForward(windowKey)
    if (this.activeWindowKey !== windowKey || this.hasSelection() || this.cursorPos >= this.lineBuffer.length) {
      return [primary]
    }
    const candidates = [primary]
    if (/\s/u.test(this.lineBuffer.charAt(this.cursorPos))) {
      const afterWs = this.findWordBoundaryRight(this.cursorPos)
      const afterNextWord = this.findWordBoundaryRight(afterWs)
      const combined = this.lineBuffer.slice(0, this.cursorPos) + this.lineBuffer.slice(afterNextWord)
      if (combined !== primary) candidates.push(combined)
    }
    return candidates
  }

  /**
   * Apply `Ctrl+Delete`, deleting the active selection or the word immediately after the caret.
   * @param windowKey - Stable key identifying the focused browser window.
   */
  deleteWordForward(windowKey: string): void {
    this.ensureWindow(windowKey)
    if (this.hasSelection()) {
      this.deleteForward(windowKey)
      return
    }
    if (this.cursorPos >= this.lineBuffer.length) return
    const target = this.findWordBoundaryRight(this.cursorPos)
    this.lineBuffer = this.lineBuffer.slice(0, this.cursorPos) + this.lineBuffer.slice(target)
    this.selectionAnchor = this.cursorPos
  }

  /**
   * Preview the resulting line if Cut (`Ctrl+X` / `Shift+Delete`) were applied to the active selection.
   * @param windowKey - Stable key identifying the focused browser window.
   * @returns Previewed buffer line after cutting the active selection (unchanged when collapsed).
   */
  previewCut(windowKey: string): string {
    if (this.activeWindowKey !== windowKey) return ''
    if (!this.hasSelection()) return this.lineBuffer
    const [start, end] = this.selectionRange()
    return this.lineBuffer.slice(0, start) + this.lineBuffer.slice(end)
  }

  /**
   * Apply Cut (`Ctrl+X` / `Shift+Delete`), removing the active selection range if non-empty.
   * @param windowKey - Stable key identifying the focused browser window.
   */
  cut(windowKey: string): void {
    this.ensureWindow(windowKey)
    if (!this.hasSelection()) return
    const [start, end] = this.selectionRange()
    this.lineBuffer = this.lineBuffer.slice(0, start) + this.lineBuffer.slice(end)
    this.cursorPos = start
    this.selectionAnchor = start
  }

  /**
   * Preview the reassembled single-line buffer if `chunk` replaced the active selection / inserted
   * at the current caret without mutating state.
   * @param windowKey - Stable key identifying the focused browser window.
   * @param chunk - Incoming text chunk to test against the current line buffer.
   * @returns Reassembled candidate line.
   */
  preview(windowKey: string, chunk: string): string {
    if (this.activeWindowKey !== windowKey) return chunk
    const [start, end] = this.selectionRange()
    return this.lineBuffer.slice(0, start) + chunk + this.lineBuffer.slice(end)
  }

  /**
   * Commit an allowed chunk replacing the active selection or inserting at the current caret
   * (resetting across embedded line breaks).
   * @param windowKey - Stable key identifying the focused browser window.
   * @param chunk - Allowed text chunk to insert into the line buffer.
   */
  commit(windowKey: string, chunk: string): void {
    this.ensureWindow(windowKey)
    const lastBreak = Math.max(chunk.lastIndexOf('\n'), chunk.lastIndexOf('\r'))
    if (lastBreak >= 0) {
      const afterBreak = chunk.slice(lastBreak + 1)
      const clamped = this.clampToLimit(afterBreak, afterBreak.length)
      this.lineBuffer = clamped.text
      this.shadowSetValue = ''
      this.cursorPos = clamped.cursor
      this.selectionAnchor = clamped.cursor
      return
    }
    const [start, end] = this.selectionRange()
    const next = this.lineBuffer.slice(0, start) + chunk + this.lineBuffer.slice(end)
    const clamped = this.clampToLimit(next, start + chunk.length)
    this.lineBuffer = clamped.text
    if (this.shadowSetValue.length > 0) {
      const nextShadow = this.cursorPos === 0 ? chunk + this.shadowSetValue : this.shadowSetValue + chunk
      this.shadowSetValue = this.clampToLimit(nextShadow, nextShadow.length).text
    }
    this.cursorPos = clamped.cursor
    this.selectionAnchor = clamped.cursor
  }

  /**
   * Preview all candidate single-line buffers if `chunk` were inserted at the current caret
   * (including any tracked non-destructive `set_value` shadow) without mutating state.
   * @param windowKey - Stable key identifying the focused browser window.
   * @param chunk - Incoming text chunk to test against tracked buffers.
   * @returns Candidate line strings to classify for dangerous URI synthesis.
   */
  previewCandidates(windowKey: string, chunk: string): readonly string[] {
    const primary = this.preview(windowKey, chunk)
    if (this.activeWindowKey !== windowKey || this.shadowSetValue.length === 0) {
      return [primary]
    }
    const firstBreakMatch = /[\r\n]/u.exec(chunk)
    const headSegment = firstBreakMatch === null ? chunk : chunk.slice(0, firstBreakMatch.index)
    const shadowAppend = this.clampToLimit(this.shadowSetValue + headSegment, this.shadowSetValue.length + headSegment.length).text
    const candidates: string[] = [primary, shadowAppend]
    if (this.cursorPos === 0) {
      candidates.push(this.clampToLimit(headSegment + this.shadowSetValue, headSegment.length).text)
    }
    if (firstBreakMatch !== null) {
      const trailing = chunk.slice(firstBreakMatch.index + 1)
      if (trailing.length > 0) candidates.push(trailing)
    }
    return candidates
  }

  /**
   * Record a `set_value` payload without ever wiping an already non-empty live address-bar buffer.
   * When the live buffer is empty and `value` is non-empty, populates the line buffer directly;
   * otherwise preserves `lineBuffer` and updates the secondary shadow when `value` is non-empty.
   * @param windowKey - Stable key identifying the focused browser window.
   * @param value - Value written by a `set_value` action.
   */
  recordSetValue(windowKey: string, value: string): void {
    this.ensureWindow(windowKey)
    const lastBreak = Math.max(value.lastIndexOf('\n'), value.lastIndexOf('\r'))
    const text = lastBreak >= 0 ? value.slice(lastBreak + 1) : value
    if (text.length === 0) return
    if (this.lineBuffer.length === 0) {
      this.replace(windowKey, text)
      return
    }
    this.shadowSetValue = this.clampToLimit(text, text.length).text
  }

  /**
   * Replace the full line buffer (for example after UIA `set_value`), placing the caret at the end.
   * @param windowKey - Stable key identifying the focused browser window.
   * @param value - New line content written to the input control.
   */
  replace(windowKey: string, value: string): void {
    this.ensureWindow(windowKey)
    const lastBreak = Math.max(value.lastIndexOf('\n'), value.lastIndexOf('\r'))
    const text = lastBreak >= 0 ? value.slice(lastBreak + 1) : value
    const clamped = this.clampToLimit(text, text.length)
    this.lineBuffer = clamped.text
    this.shadowSetValue = ''
    this.cursorPos = clamped.cursor
    this.selectionAnchor = clamped.cursor
  }

  /**
   * Current buffered line text (for deterministic inspection in tests).
   * @returns Current single-line buffer contents.
   */
  current(): string {
    return this.lineBuffer
  }
}

const EDIT_SYNTHESIS_BLOCKED: AddressBarBufferVerdict = {
  blocked: true,
  reason: 'dangerous_uri_blocked',
  detail: 'observation: 已拦截浏览器地址栏编辑拼接危险 URI 输入 (dangerous_uri_blocked)',
}

const CHUNK_SYNTHESIS_BLOCKED: AddressBarBufferVerdict = {
  blocked: true,
  reason: 'dangerous_uri_blocked',
  detail: 'observation: 已拦截浏览器地址栏分片拼接危险 URI 输入 (dangerous_uri_blocked)',
}

const UNDO_REDO_BLOCKED: AddressBarBufferVerdict = {
  blocked: true,
  reason: 'dangerous_uri_blocked',
  detail: 'observation: 已拦截浏览器地址栏撤销/重做快捷键，防止绕过危险 URI 缓冲检查 (dangerous_uri_blocked)',
}

const UNVERIFIED_HOTKEY_BLOCKED: AddressBarBufferVerdict = {
  blocked: true,
  reason: 'dangerous_uri_blocked',
  detail: 'observation: 已拦截浏览器地址栏未建模组合快捷键，防止编辑脱敏绕过危险 URI 检查 (dangerous_uri_blocked)',
}

const SAFE_BROWSER_PRESERVE_CTRL_KEYS: ReadonlySet<string> = new Set([
  't',
  'r',
  'tab',
  'f',
  's',
  'p',
])

function applySinglePressKeyToBuffer(
  addressBarBuffer: BrowserAddressBarBuffer,
  windowKey: string,
  rawKey: string,
  isDangerousUri: (text: string) => boolean,
  isFocusHotkey: (actionKind: string, keys?: readonly string[]) => boolean,
): AddressBarBufferVerdict {
  const token = canonicalizeKeyboardToken(rawKey)
  if (token.length === 0) return { blocked: false }
  if (isFocusHotkey('press_key', [rawKey])) {
    addressBarBuffer.selectAll(windowKey)
    return { blocked: false }
  }
  if (LINE_RESET_KEYS.has(token)) {
    addressBarBuffer.reset(windowKey)
    return { blocked: false }
  }
  if (token === 'backspace') {
    if (isDangerousUri(addressBarBuffer.previewBackspace(windowKey))) return EDIT_SYNTHESIS_BLOCKED
    addressBarBuffer.backspace(windowKey)
    return { blocked: false }
  }
  if (token === 'delete') {
    if (isDangerousUri(addressBarBuffer.previewDeleteForward(windowKey))) return EDIT_SYNTHESIS_BLOCKED
    addressBarBuffer.deleteForward(windowKey)
    return { blocked: false }
  }
  if (token === 'home') {
    addressBarBuffer.moveHome(windowKey)
    return { blocked: false }
  }
  if (token === 'end') {
    addressBarBuffer.moveEnd(windowKey)
    return { blocked: false }
  }
  if (token === 'left') {
    addressBarBuffer.moveLeft(windowKey)
    return { blocked: false }
  }
  if (token === 'right') {
    addressBarBuffer.moveRight(windowKey)
    return { blocked: false }
  }
  const ch = resolveNamedOrSingleKeyChar(rawKey)
  if (ch !== undefined) {
    if (addressBarBuffer.previewCandidates(windowKey, ch).some(isDangerousUri)) return CHUNK_SYNTHESIS_BLOCKED
    addressBarBuffer.commit(windowKey, ch)
  }
  return { blocked: false }
}

/**
 * Evaluate and apply a single keyboard/value action against `addressBarBuffer` (Layer 3).
 * @param input - Action kind, payload, window key, stateful buffer, and classifier callbacks.
 * @returns Blocking verdict if the action is forbidden undo/redo or synthesizes a dangerous URI.
 */
export function applyAddressBarBufferStep(input: {
  readonly actionKind: string
  readonly text?: string | undefined
  readonly key?: string | undefined
  readonly keys?: readonly string[] | undefined
  readonly windowKey: string
  readonly addressBarBuffer: BrowserAddressBarBuffer
  readonly isDangerousUri: (text: string) => boolean
  readonly isFocusHotkey: (actionKind: string, keys?: readonly string[]) => boolean
  readonly deferClipboardPasteToFocusGuard?: boolean | undefined
  readonly platform?: NodeJS.Platform | undefined
}): AddressBarBufferVerdict {
  const {
    actionKind,
    text,
    key,
    keys,
    windowKey,
    addressBarBuffer,
    isDangerousUri,
    isFocusHotkey,
    deferClipboardPasteToFocusGuard,
    platform,
  } = input
  const isDarwin = (platform ?? process.platform) === 'darwin'
  if (actionKind === 'click' || actionKind === 'right_click' || actionKind === 'double_click'
    || actionKind === 'triple_click' || actionKind === 'bring_to_front') {
    addressBarBuffer.reset(windowKey)
    return { blocked: false }
  }
  if (actionKind === 'press_key' && typeof key === 'string') {
    return applySinglePressKeyToBuffer(addressBarBuffer, windowKey, key, isDangerousUri, isFocusHotkey)
  }
  if (actionKind === 'type_text' && typeof text === 'string' && text.length > 0) {
    if (addressBarBuffer.previewCandidates(windowKey, text).some(isDangerousUri)) return CHUNK_SYNTHESIS_BLOCKED
    addressBarBuffer.commit(windowKey, text)
    return { blocked: false }
  }
  if (actionKind === 'set_value' && typeof text === 'string') {
    if (text.length > 0 && isDangerousUri(text)) {
      return {
        blocked: true,
        reason: 'dangerous_uri_blocked',
        detail: 'observation: 已拦截向浏览器前台输入危险 URI 协议 (dangerous_uri_blocked)',
      }
    }
    addressBarBuffer.recordSetValue(windowKey, text)
    return { blocked: false }
  }
  if (actionKind === 'hotkey') {
    if (isFocusHotkey(actionKind, keys)) {
      addressBarBuffer.selectAll(windowKey)
      return { blocked: false }
    }
    if (isAddressBarUndoRedoHotkey(actionKind, keys)) {
      return UNDO_REDO_BLOCKED
    }
    const norm = normalizeKeyList(keys)
    if (norm.length === 0) return { blocked: false }
    if (norm.length === 1 && norm[0] !== undefined) {
      return applySinglePressKeyToBuffer(addressBarBuffer, windowKey, norm[0], isDangerousUri, isFocusHotkey)
    }
    const hasCtrl = norm.includes('ctrl')
    const hasMeta = norm.includes('meta')
    const hasCtrlOrMeta = hasCtrl || hasMeta
    const hasPrimaryMod = isDarwin ? (hasMeta && !hasCtrl) : (hasCtrl && !hasMeta)
    const hasShift = norm.includes('shift')
    const hasAlt = norm.includes('alt')
    const nonMods = norm.filter(k => !isCanonicalModifierToken(k))
    if (nonMods.length === 0) return { blocked: false }
    if (nonMods.length > 1) return UNVERIFIED_HOTKEY_BLOCKED
    const mainKey = nonMods[0]
    if (mainKey === undefined) return UNVERIFIED_HOTKEY_BLOCKED

    // 1. Explicitly modeled address-bar editing shortcuts (allowlist, OS-gated)
    if (hasPrimaryMod && !hasAlt && !hasShift && mainKey === 'a') {
      addressBarBuffer.selectAll(windowKey)
      return { blocked: false }
    }
    if ((hasPrimaryMod && !hasAlt && !hasShift && mainKey === 'x')
      || (hasShift && !hasCtrlOrMeta && !hasAlt && mainKey === 'delete')) {
      if (isDangerousUri(addressBarBuffer.previewCut(windowKey))) return EDIT_SYNTHESIS_BLOCKED
      addressBarBuffer.cut(windowKey)
      return { blocked: false }
    }
    if (hasShift && !hasCtrlOrMeta && !hasAlt && mainKey === 'backspace') {
      if (isDangerousUri(addressBarBuffer.previewBackspace(windowKey))) return EDIT_SYNTHESIS_BLOCKED
      addressBarBuffer.backspace(windowKey)
      return { blocked: false }
    }
    if (!isDarwin && hasCtrl && !hasMeta && !hasAlt && !hasShift && mainKey === 'backspace') {
      if (addressBarBuffer.previewDeleteWordBackwardCandidates(windowKey).some(isDangerousUri)) {
        return EDIT_SYNTHESIS_BLOCKED
      }
      addressBarBuffer.deleteWordBackward(windowKey)
      return { blocked: false }
    }
    if (!isDarwin && hasCtrl && !hasMeta && !hasAlt && !hasShift && mainKey === 'delete') {
      if (addressBarBuffer.previewDeleteWordForwardCandidates(windowKey).some(isDangerousUri)) {
        return EDIT_SYNTHESIS_BLOCKED
      }
      addressBarBuffer.deleteWordForward(windowKey)
      return { blocked: false }
    }
    if (!hasAlt && (hasCtrlOrMeta || hasShift)) {
      if (mainKey === 'home' && (!hasMeta || isDarwin)) {
        addressBarBuffer.moveHome(windowKey, hasShift)
        return { blocked: false }
      }
      if (mainKey === 'end' && (!hasMeta || isDarwin)) {
        addressBarBuffer.moveEnd(windowKey, hasShift)
        return { blocked: false }
      }
      if (hasShift && !hasCtrlOrMeta && (mainKey === 'up' || mainKey === 'pageup')) {
        addressBarBuffer.moveHome(windowKey, true)
        return { blocked: false }
      }
      if (hasShift && !hasCtrlOrMeta && (mainKey === 'down' || mainKey === 'pagedown')) {
        addressBarBuffer.moveEnd(windowKey, true)
        return { blocked: false }
      }
      if (mainKey === 'left') {
        if (isDarwin && hasMeta && !hasCtrl) addressBarBuffer.moveHome(windowKey, hasShift)
        else if (!isDarwin && hasCtrl && !hasMeta) addressBarBuffer.moveWordLeft(windowKey, hasShift)
        else if (hasShift && !hasCtrlOrMeta) addressBarBuffer.moveLeft(windowKey, true)
        else return UNVERIFIED_HOTKEY_BLOCKED
        return { blocked: false }
      }
      if (mainKey === 'right') {
        if (isDarwin && hasMeta && !hasCtrl) addressBarBuffer.moveEnd(windowKey, hasShift)
        else if (!isDarwin && hasCtrl && !hasMeta) addressBarBuffer.moveWordRight(windowKey, hasShift)
        else if (hasShift && !hasCtrlOrMeta) addressBarBuffer.moveRight(windowKey, true)
        else return UNVERIFIED_HOTKEY_BLOCKED
        return { blocked: false }
      }
    }
    const shiftChar = resolveShiftHotkeyChar(keys)
    if (shiftChar !== undefined) {
      if (addressBarBuffer.previewCandidates(windowKey, shiftChar).some(isDangerousUri)) return CHUNK_SYNTHESIS_BLOCKED
      addressBarBuffer.commit(windowKey, shiftChar)
      return { blocked: false }
    }

    // 2. Read-only copy & safe browser navigation / window shortcuts (NEVER wipe addressBarBuffer on non-submitting keys)
    if ((hasPrimaryMod && !hasAlt && !hasShift && mainKey === 'c')
      || (!isDarwin && hasCtrl && !hasMeta && !hasAlt && !hasShift && mainKey === 'insert')) {
      return { blocked: false }
    }
    if (deferClipboardPasteToFocusGuard === true
      && ((hasPrimaryMod && !hasAlt && !hasShift && mainKey === 'v')
        || (hasShift && !hasCtrlOrMeta && !hasAlt && mainKey === 'insert'))) {
      return { blocked: false }
    }
    if ((hasShift && !hasCtrlOrMeta && !hasAlt && mainKey === 'enter')
      || (hasPrimaryMod && !hasAlt && !hasShift && mainKey === 'enter')) {
      addressBarBuffer.reset(windowKey)
      return { blocked: false }
    }
    if (hasPrimaryMod && !hasAlt && SAFE_BROWSER_PRESERVE_CTRL_KEYS.has(mainKey)) {
      if (!hasShift || mainKey === 'r' || mainKey === 'tab') {
        return { blocked: false }
      }
    }
    if (hasAlt && !hasCtrlOrMeta && !hasShift && (mainKey === 'left' || mainKey === 'right')) {
      return { blocked: false }
    }
    if (!isDarwin && hasMeta && !hasCtrl && !hasAlt && !hasShift && (mainKey === 'd' || mainKey === 'up' || mainKey === 'down')) {
      return { blocked: false }
    }

    // 3. Default fail-closed for any unmodeled modifier shortcut (e.g. Win+Left on Win32, Ctrl+Shift+Backspace/Delete)
    return UNVERIFIED_HOTKEY_BLOCKED
  }
  return { blocked: false }
}
