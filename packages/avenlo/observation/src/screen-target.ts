import { ObservationError } from './types.ts'

/** Explicit, non-interchangeable display capture scopes. */
export type ScreenScope =
  | { readonly kind: 'primary'; readonly label: 'screen' }
  | { readonly kind: 'all'; readonly label: 'screen:all' }
  | { readonly kind: 'monitor'; readonly label: `screen:${number}`; readonly number: number }

/** Validated structured or token-bounded window target selector. */
export type WindowTargetSelector =
  | { readonly kind: 'pid'; readonly pid: number; readonly key: `window:pid:${number}`; readonly label: `pid:${number}` }
  | {
    readonly kind: 'process'
    readonly processName: string
    readonly key: `window:process:${string}`
    readonly label: `process:${string}`
  }
  | { readonly kind: 'title'; readonly title: string; readonly key: `window:title:${string}`; readonly label: `title:${string}` }
  | {
    readonly kind: 'monitor'
    readonly monitorNumber: number
    readonly key: `window:monitor:${number}`
    readonly label: `monitor:${number}`
  }
  | { readonly kind: 'fallback'; readonly query: string; readonly key: `window:${string}`; readonly label: string }

const MAX_WIN32_PID = 0xffffffff

/**
 * Collapse consecutive whitespace into single spaces and trim outer whitespace.
 * @param value - Raw text value.
 * @returns Normalized single-space string.
 */
export function collapseTargetWhitespace(value: string): string {
  return value.trim().replace(/\s+/gu, ' ')
}

/**
 * Normalize a process name for case-insensitive comparison while stripping an optional trailing `.exe` suffix.
 * @param processName - Candidate or queried process name.
 * @returns Lowercase canonical process identifier.
 */
export function normalizeProcessKey(processName: string): string {
  const lowered = collapseTargetWhitespace(processName).toLowerCase()
  return lowered.endsWith('.exe') ? lowered.slice(0, -4) : lowered
}

/**
 * Resolve an explicit display selector independently from window-title matching.
 * @param target - Target argument or empty string for the existing primary-screen default.
 * @returns The canonical screen scope, or undefined for an ordinary window selector.
 * @throws ObservationError when a reserved screen selector is malformed.
 */
export function parseScreenScope(target: string): ScreenScope | undefined {
  const label = target.trim().toLowerCase()
  if (label === '' || label === 'screen') return { kind: 'primary', label: 'screen' }
  if (label === 'screen:all') return { kind: 'all', label: 'screen:all' }
  if (!label.startsWith('screen:')) return undefined
  const match = /^screen:([1-9][0-9]{0,3})$/u.exec(label)
  const number = Number(match?.[1])
  if (!Number.isInteger(number)) {
    throw new ObservationError('INVALID_TARGET', 'observation: 请用 screen、screen:all 或 screen:2 等屏幕编号指定屏幕')
  }
  return { kind: 'monitor', label: `screen:${number}`, number }
}

function assertNoWildcards(value: string): void {
  if (value.includes('*') || value.includes('?')) {
    throw new ObservationError('INVALID_TARGET', 'observation: 窗口目标禁止使用通配符 * 或 ?')
  }
}

function assertMinTargetLength(value: string, fieldLabel: string): void {
  if (Array.from(value).length < 2) {
    throw new ObservationError('INVALID_TARGET', `observation: ${fieldLabel}过短（至少需要 2 个字符）`)
  }
}

const BILINGUAL_SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['微信', 'wechat', 'weixin', 'wechatappex'],
  ['企业微信', 'wxwork', 'wecom'],
  ['钉钉', 'dingtalk'],
  ['飞书', 'feishu', 'lark'],
  ['记事本', 'notepad'],
  ['资源管理器', '文件资源管理器', 'explorer'],
  ['设置', '系统设置', 'systemsettings'],
]

const BILINGUAL_CATEGORY_ALIASES: Readonly<Record<string, readonly string[]>> = {
  浏览器: ['浏览器', 'chrome', 'msedge', 'firefox'],
}

/**
 * Expand a normalized lowercase window/process query with common Chinese/English Windows app aliases
 * (e.g., `微信` <-> `wechat`/`weixin`/`wechatappex`, `浏览器` -> `chrome`/`msedge`/`firefox`).
 */
export function expandBilingualTargetAliases(raw: string): readonly string[] {
  const key = normalizeProcessKey(raw)
  const category = BILINGUAL_CATEGORY_ALIASES[key]
  if (category !== undefined) return category
  for (const group of BILINGUAL_SYNONYM_GROUPS) {
    if (group.includes(key)) return group
  }
  return [key]
}

/**
 * Parse and validate a non-screen window target selector (`pid:<id>`, `process:<name>`, `title:<exact>`, or fallback query).
 * Rejects wildcard characters (`*`, `?`) and overly broad selectors shorter than 2 characters.
 * @param rawTarget - Non-screen raw window target string.
 * @returns Validated {@link WindowTargetSelector}.
 * @throws ObservationError with code `INVALID_TARGET` when the selector is malformed or overly broad.
 */
export function parseWindowTargetSelector(rawTarget: string): WindowTargetSelector {
  const collapsed = collapseTargetWhitespace(rawTarget)
  assertNoWildcards(collapsed)
  const lowered = collapsed.toLowerCase()

  if (lowered.startsWith('pid:')) {
    const rawPid = collapsed.slice(4).trim()
    if (!/^[1-9][0-9]{0,9}$/u.test(rawPid)) {
      throw new ObservationError('INVALID_TARGET', 'observation: pid:<id> 必须提供有效的正整数进程 ID')
    }
    const pid = Number(rawPid)
    if (!Number.isSafeInteger(pid) || pid < 1 || pid > MAX_WIN32_PID) {
      throw new ObservationError('INVALID_TARGET', 'observation: pid:<id> 超出有效进程 ID 范围')
    }
    return {
      kind: 'pid',
      pid,
      key: `window:pid:${pid}`,
      label: `pid:${pid}`,
    }
  }

  if (lowered.startsWith('process:')) {
    const rawProcess = collapseTargetWhitespace(collapsed.slice(8))
    const canonicalProcess = normalizeProcessKey(rawProcess)
    assertMinTargetLength(canonicalProcess, 'process:<name> 进程名')
    return {
      kind: 'process',
      processName: rawProcess,
      key: `window:process:${canonicalProcess}`,
      label: `process:${rawProcess}`,
    }
  }

  if (lowered.startsWith('title:')) {
    const exactTitle = collapseTargetWhitespace(collapsed.slice(6))
    assertMinTargetLength(exactTitle, 'title:<exact> 窗口标题')
    return {
      kind: 'title',
      title: exactTitle,
      key: `window:title:${exactTitle.toLowerCase()}`,
      label: `title:${exactTitle}`,
    }
  }

  if (lowered.startsWith('monitor:')) {
    const rawMonitor = lowered.slice(8).trim()
    const match = /^([1-9][0-9]{0,3})$/u.exec(rawMonitor)
    const monitorNumber = Number(match?.[1])
    if (!Number.isInteger(monitorNumber)) {
      throw new ObservationError('INVALID_TARGET', 'observation: monitor:<n> 必须提供有效的正整数显示器编号')
    }
    return {
      kind: 'monitor',
      monitorNumber,
      key: `window:monitor:${monitorNumber}`,
      label: `monitor:${monitorNumber}`,
    }
  }

  assertMinTargetLength(collapsed, '窗口目标')
  return {
    kind: 'fallback',
    query: collapsed,
    key: `window:${lowered}`,
    label: collapsed,
  }
}
