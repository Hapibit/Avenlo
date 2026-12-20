/**
 * TypeScript port of Freefall's LineParser, parse_line and grid_to_px (MIT).
 * Copyright (c) 2026 Freefall contributors.
 * https://github.com/walidboulanouar/freefall/blob/8fc22dd0255aebf05d1aa777dd2920ebdcdd472a/src/freefall/commands.py
 * Avenlo accepts only the foreground subset. Prose and unknown commands stop the stream.
 */
import { norm1000ToPixel } from './capture-geometry-utils.ts'
import { ObservationError } from './types.ts'
import { MAX_BATCH_STEPS, MAX_SCREENSHOT_DIMENSION, MAX_WAIT_DURATION_MS, MIN_WAIT_DURATION_MS } from './ui-tree-utils.ts'

const GRID = 1000
const MAX_LINE = 4096
export const MAX_SKYDIVE_PLAN_CHARS = 16_384
const MAX_TEXT = 2000
// Freefall clients/core/src/plan.rs uses 40 screenshot pixels per line, three lines per Windows notch.
const NOTCH = 120
const SINGLE = /^(?:enter|esc|space|tab|backspace|home|end|pageup|pagedown|up|down|left|right)$/u
const CHORD = /^(?:ctrl\+(?:a|l|f|s|t|enter|tab|shift\+tab)|shift\+tab)$/u

export const SKYDIVE_LINE_GRAMMAR = [
  '只输出命令，每行一条，不要说明、代码围栏或编号。budget.actions 是剩余动作数。坐标为当前图像左上原点的 0–1000 整数网格。',
  'click X Y | rclick X Y | double X Y | move X Y | drag X1 Y1 X2 Y2 | scroll X Y DX DY。滚动量用 120 像素的整数倍，正值向右、向下，单轴最多 1200。',
  '若输入包含 anchors（[id, role, name, cx, cy]），点击控件时优先直接对齐对应锚点的 (cx, cy) 以实现像素级精准命中。',
  '点击输入框后紧跟同一框的 type 与 press Enter / Ctrl+Enter 可连续输出，无需等待刷新。',
  'press KEY。仅限 Enter Esc Space Tab Backspace Home End PageUp PageDown Up Down Left Right 或 Ctrl+A/L/F/S/T/Enter/Tab、Ctrl+Shift+Tab、Shift+Tab。',
  `type "单行文本" 使用 JSON 双引号，最多 ${MAX_TEXT} 字符。禁止命令行、脚本和剪贴板。wait MS 至少 ${MIN_WAIT_DURATION_MS} 毫秒，累计不超过 budget.waitMs。`,
  '需要新画面时单独一行 refresh，结束时单独一行 done。两者都终止本次输出。禁止重复点击、重复提交或猜测下一屏。',
].join('\n')

export type SkydiveCommand =
  | { kind: 'action'; input: Readonly<Record<string, unknown>> }
  | { kind: 'done' }
  | { kind: 'refresh' }

function invalid(reason: string): never {
  throw new ObservationError('INVALID_ACTION', 'Skydive 指令流已停止：' + reason)
}

/** A fresh screenshot never renews the utterance's action or wait allowance. */
export function skydiveLineBudget(completed: readonly Readonly<Record<string, unknown>>[]) {
  const actions = MAX_BATCH_STEPS - completed.length
  if (actions < 0) invalid('动作数量超限')
  let waitMs = MAX_WAIT_DURATION_MS
  for (const step of completed) {
    if (step.action !== 'wait') continue
    const ms = step.duration_ms
    if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < MIN_WAIT_DURATION_MS || ms > waitMs) invalid('等待时间超限')
    waitMs -= ms
  }
  return { actions, waitMs }
}

/** Freefall norm1000 maps the inclusive endpoint through the last grid cell, not the far edge. */
function gridToPixel(value: number, size: number): number {
  if (value > GRID) invalid('坐标超出图像范围')
  return norm1000ToPixel(value, size)
}

const BLOCKED_EXECUTABLE_EXTENSIONS = /\.(?:exe|com|bat|cmd)$/iu
const BLOCKED_PATH_EXECUTABLE_RE = /\.(?:exe|com|bat|cmd)(?:$|[\\/\s;&|:`",'><()])/iu
const ENV_PREFIX_RE = /^%[a-z_][a-z0-9_]*%(?:$|[\\/\s;&|:`",'><()])/iu
const PATH_PREFIX_RE = new RegExp(
  '^(?:\\\\\\\\\\?\\\\(?:[a-z]:[\\\\/])?|\\\\\\\\[^\\\\/\\s]+[\\\\/][^\\\\/\\s]+[\\\\/]|'
  + '\\/\\/[^\\\\/\\s]+\\/[^\\\\/\\s]+\\/|[a-z]:[\\\\/]|[\\\\/]|(?:\\.\\.?)[\\\\/])',
  'iu',
)
const CLI_INVOCATION_REST_RE = /^(?:[;&|:`><(),]|\/[a-z?]|-[a-z?]|\s+(?:[;&|:`><(),]|\/[a-z?]|-[a-z?]))/iu
const LOLBINS = new Set([
  'cmd', 'powershell', 'powershell_ise', 'pwsh', 'wscript', 'cscript', 'mshta',
  'bash', 'wsl', 'mintty', 'wt', 'conhost', 'openconsole', 'windowsterminal',
  'explorer', 'rundll32', 'regedit', 'certutil', 'python', 'node',
])
const STANDALONE_EXEC_BINS = new Set([
  'cmd', 'powershell_ise', 'windowsterminal', 'openconsole', 'conhost',
  'rundll32', 'regedit', 'certutil', 'mshta', 'wscript', 'cscript',
])

function hasBlockedUriScheme(text: string): boolean {
  return /^(?:javascript|vbscript|devtools|ms-settings|ms-powershell)\s*:/iu.test(text)
    || /^file\s*:\/\//iu.test(text)
    || /^data\s*:[^\s]*(?:;base64|,)/iu.test(text)
    || /^data\s*:\s*(?:text|application|image|audio|video|font|model|multipart)\//iu.test(text)
    || /^shell\s*:::/iu.test(text)
}

function isCommandInvocation(candidate: string): boolean {
  if (!candidate) return false
  if (ENV_PREFIX_RE.test(candidate)) return true
  const pathPrefixMatch = PATH_PREFIX_RE.exec(candidate)
  if (pathPrefixMatch !== null) {
    const prefix = pathPrefixMatch[0]
    const tail = candidate.slice(prefix.length)
    const pathHead = prefix + (tail.split(/(?:\s+[-/]|[;&|:`><(),])/u, 1)[0] ?? '')
    if (BLOCKED_PATH_EXECUTABLE_RE.test(pathHead)) return true
    const basename = pathHead.trimEnd().split(/[\\/]/u).pop()?.toLowerCase() ?? ''
    return LOLBINS.has(basename)
  }
  const sepIndex = candidate.search(/[\s/;&|:`><(),]/u)
  const token = (sepIndex >= 0 ? candidate.slice(0, sepIndex) : candidate).toLowerCase()
  const rest = sepIndex >= 0 ? candidate.slice(sepIndex) : ''
  if (BLOCKED_EXECUTABLE_EXTENSIONS.test(token)) return true
  if (!LOLBINS.has(token)) return false
  if (STANDALONE_EXEC_BINS.has(token) && rest === '') return true
  if (token === 'rundll32' && /^\s+[^\s]+,/u.test(rest)) return true
  return CLI_INVOCATION_REST_RE.test(rest)
}

function isExecutableInput(value: string): boolean {
  const normalized = value.normalize('NFKC').replace(/\p{Cf}/gu, '').trim()
  if (!normalized) return false
  const stripped = normalized.replace(/^[\s"'&|;]+/u, '')
  if (hasBlockedUriScheme(stripped)) return true
  // Strip embedded/outer quotes so obfuscations like `"cmd".exe`, `cmd."exe"`, and `cmd" /c` resolve to one token.
  const unquoted = stripped.replace(/["']/gu, '')
  if (isCommandInvocation(unquoted)) return true
  const launcherMatch = /^(?:start|env)\s+(.+)$/iu.exec(unquoted)
  return launcherMatch !== null && isCommandInvocation(launcherMatch[1]?.trimStart() ?? '')
}

function parseText(raw: string): string {
  if (!raw.startsWith('"')) invalid('需要 JSON 双引号文本')
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    // Never echo a provider's potentially sensitive input or JSON error into the tool result.
    invalid('文本转义或引号无效')
  }
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_TEXT
    || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(value)) invalid('需要有效的单行纯文本')
  if (isExecutableInput(value)) invalid('不允许可执行输入')
  return value
}

/** Create one parser per request and exhaust feed() for each delta before reading the next. */
export class SkydiveLineParser {
  private buffer = ''
  private total = 0
  private count = 0
  private waited = 0
  private terminal = false
  private closed = false
  private readonly seen = new Set<string>()
  private readonly budget: ReturnType<typeof skydiveLineBudget>

  constructor(
    private readonly width: number,
    private readonly height: number,
    completed: readonly Readonly<Record<string, unknown>>[] = [],
  ) {
    if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= MAX_SCREENSHOT_DIMENSION)) invalid('缺少有效的图像尺寸')
    this.budget = skydiveLineBudget(completed)
  }

  /** A newline commits a complete command, even when CR and LF arrive in different chunks. */
  *feed(delta: string): Iterable<SkydiveCommand> {
    if (this.closed) invalid('无法继续已结束的输出')
    this.closed = true
    this.total += delta.length
    if (this.total > MAX_SKYDIVE_PLAN_CHARS) invalid('输出过长')
    // Scan only new characters. A long type command may arrive one token at a time.
    let start = 0
    for (let end = delta.indexOf('\n'); end >= 0; end = delta.indexOf('\n', start)) {
      const line = this.buffer + delta.slice(start, end)
      this.buffer = ''
      start = end + 1
      const command = this.parse(line.endsWith('\r') ? line.slice(0, -1) : line)
      if (command) yield command
    }
    const suffix = delta.slice(start)
    if (this.terminal && suffix.trim()) invalid('终止指令后仍有内容')
    this.buffer += suffix
    if (this.buffer.length > MAX_LINE && (this.buffer.length !== MAX_LINE + 1 || !this.buffer.endsWith('\r'))) invalid('单行过长')
    this.closed = false
  }

  /** Flush the final line only after a successful model stop. Never call on interruption or truncation. */
  *finish(): Iterable<SkydiveCommand> {
    if (this.closed) invalid('输出已结束')
    this.closed = true
    const command = this.parse(this.buffer)
    this.buffer = ''
    if (command) yield command
    if (!this.count && !this.terminal) invalid('没有可用指令')
  }

  private parse(raw: string): SkydiveCommand | undefined {
    if (raw.length > MAX_LINE || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(raw)) invalid('行长或控制字符无效')
    const line = raw.trim()
    if (!line) return
    if (this.terminal) invalid('终止指令后仍有内容')
    if (line === 'done' || line === 'refresh') {
      this.terminal = true
      return { kind: line }
    }
    if (++this.count > this.budget.actions) invalid('动作数量超限')
    // Never split quoted dictation. Retain one extra argument to reject overfull scroll commands.
    const [verb, ...args] = line.startsWith('type ') ? ['type'] : line.split(/ +/u, 6)
    let input: Record<string, unknown>
    let unique: string | undefined
    if (verb === 'type') {
      const text = parseText(line.slice(4).trimStart())
      input = { action: 'type_text', text }
      unique = 'type:' + text
    } else if (verb === 'press' && args.length === 1) {
      const key = (args[0] ?? '').toLowerCase().replace(/^control\+/u, 'ctrl+')
        .replace(/^return$/u, 'enter').replace(/^escape$/u, 'esc').replace(/^arrow(?=up|down|left|right)/u, '')
      if (SINGLE.test(key)) input = { action: 'press_key', key }
      else if (CHORD.test(key)) input = { action: 'hotkey', keys: key.split('+') }
      else invalid('不支持的按键')
      if (key === 'enter' || key === 'space' || key === 'backspace' || key.includes('+')) unique = 'press:' + key
    } else if (verb === 'wait' && args.length === 1 && /^\d{1,4}$/u.test(args[0] ?? '')) {
      const ms = Number(args[0])
      this.waited += ms
      if (ms < MIN_WAIT_DURATION_MS || this.waited > this.budget.waitMs) invalid('等待时间超限')
      input = { action: 'wait', duration_ms: ms }
    } else if (verb === 'click' || verb === 'rclick' || verb === 'double' || verb === 'move' || verb === 'drag' || verb === 'scroll') {
      const expectedArgs = verb === 'scroll' || verb === 'drag' ? 4 : 2
      if (args.length !== expectedArgs || !args.every((v, i) =>
        (i < 2 || verb === 'drag' ? /^\d{1,4}$/u : /^-?\d{1,4}$/u).test(v))) invalid('坐标或滚动参数无效')
      const x = gridToPixel(Number(args[0]), this.width)
      const y = gridToPixel(Number(args[1]), this.height)
      const action = verb === 'double' ? 'double_click' : verb === 'move' ? 'hover' : verb === 'rclick' ? 'click' : verb
      input = { action, x, y, coordinate_space: 'image', ...(verb === 'rclick' ? { button: 'right' } : {}) }
      if (verb === 'drag') {
        input.to_x = gridToPixel(Number(args[2]), this.width)
        input.to_y = gridToPixel(Number(args[3]), this.height)
        unique = `drag:${String(x)},${String(y)}->${String(input.to_x)},${String(input.to_y)}`
      } else if (verb === 'scroll') {
        const dx = Number(args[2]) / NOTCH
        const dy = -Number(args[3]) / NOTCH
        if ((!dx && !dy) || ![dx, dy].every(n => Number.isInteger(n) && Math.abs(n) <= 10)) invalid('滚动量无效')
        // Omit a stationary axis, including -0, to preserve lossless JSON tool inputs.
        if (dx !== 0) input.delta_x = dx
        if (dy !== 0) input.delta_y = dy
      } else if (verb !== 'move') unique = `${verb === 'rclick' ? 'rclick' : 'click'}:${String(x)},${String(y)}`
    } else invalid('不支持的指令')
    if (unique) {
      if (this.seen.has(unique)) invalid('重复动作')
      this.seen.add(unique)
    }
    return { kind: 'action', input }
  }
}
