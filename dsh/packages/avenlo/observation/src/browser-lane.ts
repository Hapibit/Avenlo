/**
 * Native CDP browser lane provider (`browser_*` tools) backed by `@trycua/cua-driver`
 * with explicit `R2` confirmation on first logged-in Chromium profile attach,
 * `browser_set_input_files`, `browser_download`, and `browser_dialog` (`accept`).
 * @module @deepseek-ai/dsh-avenlo-observation/src/browser-lane
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { ExtendedObservationBackend } from './backend.ts'
import { classifyObservationRisk } from './consent.ts'
import type { AuthorizeRiskContext, ObservationConsentManager, ObservationRiskClassificationInput } from './consent.ts'
import { listRootAgents } from './agent-utils.ts'
import { isDangerousBrowserUriInput } from './skydive-structural-guards.ts'
import { ObservationError, toAbortedObservationError } from './types.ts'
import type { BrowserLaneProvider, BrowserLaneRequest, BrowserLaneResult } from './types.ts'
import { isPlainObject, sanitizeUiText, scrubUiSecretValue } from './ui-tree-utils.ts'
import { assertSignalNotAborted } from './ui-tree-utils.ts'

/** Complete set of CDP browser tool names dispatched through {@link CdpBrowserLaneProvider}. */
export const CDP_BROWSER_TOOL_NAMES: ReadonlySet<BrowserLaneRequest['toolName']> = new Set([
  'page',
  'get_browser_state',
  'browser_prepare',
  'browser_navigate',
  'browser_click',
  'browser_type',
  'browser_dialog',
  'browser_set_input_files',
  'browser_download',
  'browser_pointer',
])

const hasNonEmptyTrimmedStr = (obj: Readonly<Record<string, unknown>>, key: string): boolean =>
  typeof obj[key] === 'string' && obj[key].trim().length > 0
const hasNonEmptyRawStr = (obj: Readonly<Record<string, unknown>>, key: string): boolean =>
  typeof obj[key] === 'string' && obj[key].length > 0
const hasFiniteNumericArg = (obj: Readonly<Record<string, unknown>>, key: string): boolean =>
  typeof obj[key] === 'number' && Number.isFinite(obj[key])

/** Validate per-`tool_name` required sub-arguments for `avenlo_browser_act`, reporting exact required keys on failure. */
export function assertBrowserActRequiredArgs(toolName: string, args: Readonly<Record<string, unknown>>): void {
  switch (toolName) {
    case 'browser_navigate':
      if (!hasNonEmptyTrimmedStr(args, 'url')) {
        throw new ToolArgsError(['observation (avenlo_browser_act): browser_navigate 缺少必填参数 args.url（例如 {"url":"https://example.com"}）'])
      }
      return
    case 'browser_click':
      if (
        !hasNonEmptyTrimmedStr(args, 'selector')
        && !hasNonEmptyTrimmedStr(args, 'element_token')
        && !hasNonEmptyTrimmedStr(args, 'elementToken')
        && !(hasFiniteNumericArg(args, 'x') && hasFiniteNumericArg(args, 'y'))
      ) {
        throw new ToolArgsError(['observation (avenlo_browser_act): browser_click 缺少必填定位参数 args.selector 或 args.x + args.y（例如 {"selector":"#submit"} 或 {"x":200,"y":300}）'])
      }
      return
    case 'browser_type':
      if (!hasNonEmptyRawStr(args, 'text') && !hasNonEmptyRawStr(args, 'value')) {
        throw new ToolArgsError(['observation (avenlo_browser_act): browser_type 缺少必填参数 args.text（通常配合 args.selector，例如 {"selector":"#search","text":"关键词"}）'])
      }
      return
    case 'browser_dialog':
      if (!hasNonEmptyTrimmedStr(args, 'action') && typeof args.accept !== 'boolean') {
        throw new ToolArgsError(['observation (avenlo_browser_act): browser_dialog 缺少必填参数 args.action（"accept" 或 "dismiss"，可选 args.promptText）'])
      }
      return
    case 'browser_set_input_files': {
      const hasSelector = hasNonEmptyTrimmedStr(args, 'selector')
      const hasFiles = Array.isArray(args.files) && args.files.length > 0
        && args.files.every(f => typeof f === 'string' && f.trim().length > 0)
      if (!hasSelector || !hasFiles) {
        const missing = [...(!hasSelector ? ['args.selector'] : []), ...(!hasFiles ? ['args.files (非空字符串数组)'] : [])]
        throw new ToolArgsError([`observation (avenlo_browser_act): browser_set_input_files 缺少必填参数 ${missing.join(' 与 ')}（例如 {"selector":"input[type=file]","files":["C:\\\\path\\\\file.pdf"]}）`])
      }
      return
    }
    case 'browser_download':
      if (!hasNonEmptyTrimmedStr(args, 'url') && !hasNonEmptyTrimmedStr(args, 'selector')) {
        throw new ToolArgsError(['observation (avenlo_browser_act): browser_download 缺少必填参数 args.url 或 args.selector'])
      }
      return
    case 'browser_pointer':
      if (!hasFiniteNumericArg(args, 'x') || !hasFiniteNumericArg(args, 'y')) {
        throw new ToolArgsError(['observation (avenlo_browser_act): browser_pointer 缺少必填数值参数 args.x 与 args.y（可选 args.action）'])
      }
      return
    default:
      return
  }
}

const PROFILE_ATTACH_ARG_KEYS = [
  'userDataDir',
  'user_data_dir',
  'profilePath',
  'profile_path',
  'profile',
  'cdpUrl',
  'cdp_url',
  'debuggerAddress',
  'debugger_address',
  'port',
] as const

const DEFAULT_CHROMIUM_USER_DATA_DIR_RE = new RegExp(
  '(?:(?:%localappdata%|[\\\\/]appdata[\\\\/]local)[\\\\/](?:google[\\\\/]chrome|microsoft[\\\\/]edge|chromium|bravesoftware[\\\\/]brave-browser)[\\\\/]user data(?:[\\\\/](?:default|profile\\s+\\d+))?'
  + '|[\\\\/]library[\\\\/]application support[\\\\/](?:google[\\\\/]chrome|microsoft edge|chromium|bravesoftware[\\\\/]brave-browser)(?:[\\\\/](?:default|profile\\s+\\d+))?'
  + '|[\\\\/]\\.config[\\\\/](?:google-chrome|chromium|microsoft-edge|bravesoftware[\\\\/]brave-browser)(?:[\\\\/](?:default|profile\\s+\\d+))?)[\\\\/]?$',
  'iu',
)

/**
 * Return `true` when `dirPath` points at the OS default Chromium/Edge/Brave `User Data` directory,
 * where Chrome 136+ ignores `--remote-debugging-port` for security hardening.
 * @param dirPath - Candidate Chromium user-data directory path.
 * @returns `true` when `dirPath` matches an OS default browser profile path.
 */
export function isDefaultChromiumUserDataDir(dirPath: string): boolean {
  const normalized = dirPath.trim().replace(/^["']+|["']+$/gu, '')
  if (normalized.length === 0) return false
  return DEFAULT_CHROMIUM_USER_DATA_DIR_RE.test(normalized)
}

/**
 * Validate Chrome 136+ CDP launch arguments: rejects launching `--remote-debugging-port`
 * against the OS default Chromium `User Data` directory so callers fall back cleanly without hanging.
 * @param args - Raw browser launch argument bag (`userDataDir`, `launchArgs`, `remoteDebuggingPort`, etc.).
 * @returns Human-readable validation error message, or `undefined` when launch arguments are valid.
 */
export function validateChrome136UserDataDir(args: Readonly<Record<string, unknown>>): string | undefined {
  const candidates: string[] = []
  for (const key of ['userDataDir', 'user_data_dir', 'profilePath', 'profile_path'] as const) {
    const val = args[key]
    if (typeof val === 'string' && val.trim().length > 0) candidates.push(val.trim())
  }
  const rawLaunchArgs: readonly unknown[] = Array.isArray(args.launchArgs)
    ? args.launchArgs
    : (Array.isArray(args.args) ? args.args : [])
  let hasRemoteDebugPortFlag = args.remoteDebuggingPort !== undefined || args.remote_debugging_port !== undefined
  for (let i = 0; i < rawLaunchArgs.length; i += 1) {
    const item: unknown = rawLaunchArgs[i]
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (/^--remote-debugging-port(?:=|$)/iu.test(trimmed)) hasRemoteDebugPortFlag = true
    const m = /^--user-data-dir=(.+)$/iu.exec(trimmed)
    if (m?.[1]) {
      candidates.push(m[1])
    } else if (/^--user-data-dir$/iu.test(trimmed)) {
      const nextVal: unknown = rawLaunchArgs[i + 1]
      if (typeof nextVal === 'string' && nextVal.trim().length > 0) {
        candidates.push(nextVal.trim())
        i += 1
      }
    }
  }
  for (const dir of candidates) {
    if (isDefaultChromiumUserDataDir(dir)) {
      return 'observation: Chrome 136+ 禁止在默认 User Data 目录启用远程调试端口，请提供独立的非默认 --user-data-dir 目录。'
    }
  }
  if (hasRemoteDebugPortFlag && candidates.length === 0) {
    return 'observation: Chrome 136+ 启用 --remote-debugging-port 时必须显式指定非默认 --user-data-dir 目录。'
  }
  return undefined
}

/** Options configuring {@link CdpBrowserLaneProvider} and {@link createBrowserLaneProvider}. */
export interface BrowserLaneProviderOptions {
  /** Optional provider identifier (defaults to `'cdp-browser-lane'`). */
  readonly id?: string
  /** Optional Cordis host context used to resolve live root Agents when `resolveAgent` is omitted. */
  readonly ctx?: Context
  /** Optional consent manager enforcing Tier-1/Tier-2 and R2 confirmation via `ctx.userQuestions`. */
  readonly consent?: ObservationConsentManager
  /** Resolver returning the active backend exposing `browserTool`. */
  readonly resolveBackend: () => Pick<ExtendedObservationBackend, 'browserTool'> | undefined
  /** Optional resolver mapping `sessionId` to a live root Agent for `ctx.userQuestions` prompts. */
  readonly resolveAgent?: (sessionId?: string) => Agent | undefined
  /** Optional standalone R2 confirmation callback when `consent` is not mounted. */
  readonly onR2Confirm?: (request: BrowserLaneRequest, reason: string) => Promise<boolean>
}

function scrubUnknownValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return undefined
  if (typeof value === 'string') {
    return scrubUiSecretValue(value)
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return value
  }
  if (Array.isArray(value)) {
    return value.map(item => scrubUnknownValue(item, depth + 1))
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      const scrubbed = scrubUnknownValue(v, depth + 1)
      if (scrubbed !== undefined) {
        out[k] = scrubbed
      }
    }
    return out
  }
  return undefined
}

function assertAllowedBrowserUrl(toolName: string, rawUrl: unknown): void {
  if (typeof rawUrl !== 'string') {
    throw new ObservationError('CONTROL_DENIED', `observation: ${toolName} 仅允许合法的 http/https URL`)
  }
  const trimmed = rawUrl.trim()
  if (trimmed.length === 0 || isDangerousBrowserUriInput(rawUrl) || isDangerousBrowserUriInput(trimmed)) {
    throw new ObservationError('CONTROL_DENIED', `observation: ${toolName} 拒绝危险或非法 URL`)
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new ObservationError('CONTROL_DENIED', `observation: ${toolName} 仅允许合法的 http/https URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ObservationError('CONTROL_DENIED', `observation: ${toolName} 仅允许 http/https 协议，已拒绝 "${parsed.protocol}"`)
  }
}

function isNonEmptyArg(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0
  if (typeof value === 'number') return Number.isFinite(value) && value > 0
  return false
}

/**
 * Determine whether a CDP browser request attaches to an existing/logged-in Chromium profile.
 * @param request - Candidate CDP browser request.
 * @returns `true` when the call attaches to a persistent or existing browser profile.
 */
function isExistingProfileAttachRequest(request: BrowserLaneRequest): boolean {
  const args = request.args
  for (const key of PROFILE_ATTACH_ARG_KEYS) {
    if (isNonEmptyArg(args[key])) {
      return true
    }
  }
  if (args.attachExisting === true || args.existingProfile === true || args.attach === true) {
    return true
  }
  if (typeof args.mode === 'string' && args.mode.trim().toLowerCase() === 'attach') {
    return true
  }
  if (request.toolName === 'browser_prepare') {
    const isEphemeral = args.ephemeral === true || args.incognito === true
    if (!isEphemeral) {
      return true
    }
  }
  return false
}

/**
 * Determine whether a `browser_dialog` request accepts (confirms) a browser modal dialog.
 * @param args - Arguments passed to `browser_dialog`.
 * @returns `true` when the dialog is being accepted rather than dismissed.
 */
function isBrowserDialogAccept(args: Readonly<Record<string, unknown>>): boolean {
  const rawAction = typeof args.action === 'string' ? args.action.trim().toLowerCase() : undefined
  if (rawAction === 'dismiss' || rawAction === 'cancel' || rawAction === 'close') {
    return false
  }
  if (args.dismiss === true || args.accept === false) {
    return false
  }
  if (rawAction === 'accept' || args.accept === true) {
    return true
  }
  return true
}

function resolveBrowserTargetLabel(args: Readonly<Record<string, unknown>>): string {
  const rawTarget = typeof args.target === 'string' && args.target.trim().length > 0
    ? args.target.trim()
    : 'process:chrome'
  return sanitizeUiText(rawTarget, 120) || 'process:chrome'
}

/**
 * CDP browser lane provider wrapping `@trycua/cua-driver`'s `browser_*` tools
 * behind Avenlo's two-tier consent and R2 hard-stop confirmation gates.
 */
export class CdpBrowserLaneProvider implements BrowserLaneProvider {
  readonly id: string
  private readonly confirmedProfileSessions = new Map<string, number>()

  constructor(private readonly options: BrowserLaneProviderOptions) {
    this.id = options.id ?? 'cdp-browser-lane'
  }

  /**
   * Return `true` strictly when `sessionId` already holds an R2-confirmed CDP profile attachment
   * matching its active `controlGeneration` (`0 ms`, zero IPC, zero R2 modal popups).
   */
  isProfileConfirmed(sessionId?: string): boolean {
    const trimmed = sessionId?.trim()
    const sessionKey = trimmed || '__default__'
    const priorGen = this.confirmedProfileSessions.get(sessionKey)
    if (priorGen === undefined) return false
    const consent = this.options.consent
    if (consent !== undefined && trimmed) {
      return priorGen === consent.controlGeneration(SessionId(trimmed))
    }
    const agent = this.resolveAgent(sessionId)
    const currentGen = consent !== undefined && agent !== undefined
      ? consent.controlGeneration(agent.session.id)
      : 0
    return priorGen === currentGen
  }

  /**
   * Execute one CDP browser tool call (`page`, `get_browser_state`, `browser_*`),
   * enforcing R2 confirmation for first-time profile attachment, file uploads,
   * downloads, and dialog acceptance.
   * @param request - Validated CDP browser request.
   * @param signal - Per-call cancellation signal.
   * @returns Structured browser lane result (strictly RAM-only, secret-scrubbed).
   */
  async execute(request: BrowserLaneRequest, signal: AbortSignal): Promise<BrowserLaneResult> {
    if (signal.aborted) {
      throw toAbortedObservationError(signal.reason)
    }
    if (!CDP_BROWSER_TOOL_NAMES.has(request.toolName)) {
      throw new ObservationError('INVALID_ACTION', `observation: 不支持的浏览器 CDP 工具 "${request.toolName}"`)
    }
    if (request.toolName === 'browser_prepare') {
      const chrome136Error = validateChrome136UserDataDir(request.args)
      if (chrome136Error !== undefined) {
        return { ok: false, error: chrome136Error }
      }
    }
    if (request.toolName === 'browser_navigate') {
      assertAllowedBrowserUrl('browser_navigate', request.args.url)
    } else if ((request.toolName === 'page' || request.toolName === 'browser_download') && request.args.url !== undefined) {
      assertAllowedBrowserUrl(request.toolName, request.args.url)
    }

    const sessionKey = request.sessionId?.trim() || '__default__'
    const targetLabel = resolveBrowserTargetLabel(request.args)
    const isProfileAttach = isExistingProfileAttachRequest(request)
    const isReadOnly = request.toolName === 'get_browser_state'
    const isDialogAccept = request.toolName === 'browser_dialog' && isBrowserDialogAccept(request.args)
    const isR2Op =
      request.toolName === 'browser_set_input_files'
      || request.toolName === 'browser_download'
      || isDialogAccept

    const rawSelector = typeof request.args.selector === 'string' ? request.args.selector : undefined
    const rawText = typeof request.args.text === 'string'
      ? request.args.text
      : (typeof request.args.value === 'string' ? request.args.value : undefined)
    const rawLabel = typeof request.args.label === 'string'
      ? request.args.label
      : (typeof request.args.name === 'string' ? request.args.name : undefined)
    const rawUrl = typeof request.args.url === 'string' ? request.args.url : undefined
    const rawKeys = Array.isArray(request.args.keys)
      ? request.args.keys.filter((k): k is string => typeof k === 'string')
      : (typeof request.args.key === 'string' ? [request.args.key] : undefined)
    const elementNameCandidate = rawLabel ?? rawSelector
    const ocrTextCandidate = [rawText, rawUrl]
      .filter((v): v is string => v !== undefined && v.trim().length > 0)
      .join(' ')

    const semanticRiskInput: ObservationRiskClassificationInput = {
      tier: isReadOnly ? 'observe' : 'control',
      rawTarget: targetLabel,
      ...(isReadOnly ? { driverOp: 'observe' as const } : { actionKind: request.toolName }),
      ...(elementNameCandidate !== undefined ? { elementName: elementNameCandidate } : {}),
      ...(rawSelector !== undefined ? { automationId: rawSelector } : {}),
      ...(ocrTextCandidate.length > 0 ? { ocrText: ocrTextCandidate } : {}),
      ...(rawKeys !== undefined && rawKeys.length > 0 ? { keys: rawKeys } : {}),
    }
    const semanticRisk = classifyObservationRisk(semanticRiskInput)
    const isSemanticR2 = !isReadOnly && semanticRisk.rule.tier === 'R2'

    const agent = this.resolveAgent(request.sessionId)
    const consent = this.options.consent
    if (consent === undefined || agent === undefined) {
      throw new ObservationError('CONSENT_UNAVAILABLE', 'observation: 浏览器操作缺少可用的 consent 授权管理器或宿主会话 Agent')
    }
    const trimmedSessionId = request.sessionId?.trim()
    const genSessionId = trimmedSessionId ? SessionId(trimmedSessionId) : agent.session.id
    const currentGen = consent.controlGeneration(genSessionId)

    let profileAttachHandled = false
    let pendingProfileConfirm = false
    if (isProfileAttach) {
      const priorGen = this.confirmedProfileSessions.get(sessionKey)
      if (priorGen !== currentGen) {
        const urlHint = typeof request.args.url === 'string' ? request.args.url : undefined
        const profileHint = typeof request.args.profile === 'string'
          ? request.args.profile
          : (typeof request.args.userDataDir === 'string' ? request.args.userDataDir : undefined)
        const riskCtx: AuthorizeRiskContext = {
          riskInput: { driverOp: 'cdp_profile_attach', cdpProfileAttach: true },
          actionSummary: '首次挂载已登录 Chromium 配置 (CDP)',
          ...(profileHint !== undefined || urlHint !== undefined
            ? { ocrOrUiaSnippet: sanitizeUiText(profileHint ?? urlHint ?? '', 120) }
            : {}),
        }
        await consent.authorize(agent, 'control', targetLabel, signal, riskCtx)
        pendingProfileConfirm = true
        profileAttachHandled = true
      }
    }

    if (isR2Op || isSemanticR2) {
      const driverOp = request.toolName === 'browser_set_input_files'
        ? 'browser_set_input_files'
        : request.toolName === 'browser_download'
          ? 'browser_download'
          : (isDialogAccept ? 'browser_dialog' : undefined)
      const actionSummary = request.toolName === 'browser_set_input_files'
        ? '向网页上传本地文件 (browser_set_input_files)'
        : request.toolName === 'browser_download'
          ? '触发浏览器文件下载 (browser_download)'
          : (isDialogAccept
            ? '确认浏览器弹窗 (browser_dialog accept)'
            : `${request.toolName}: ${semanticRisk.triggerReason ?? '高风险语义操作'}`)

      await consent.authorize(agent, 'control', targetLabel, signal, {
        riskInput: {
          ...semanticRiskInput,
          ...(driverOp !== undefined ? { driverOp } : {}),
          ...(driverOp === 'browser_dialog' ? { dialogAction: 'accept' as const } : {}),
        },
        actionSummary,
        ...(ocrTextCandidate.length > 0 ? { ocrOrUiaSnippet: sanitizeUiText(ocrTextCandidate, 120) } : {}),
      })
    } else if (!profileAttachHandled) {
      await consent.authorize(
        agent,
        isReadOnly ? 'observe' : 'control',
        targetLabel,
        signal,
        {
          riskInput: semanticRiskInput,
          actionSummary: request.toolName,
        },
      )
    }

    assertSignalNotAborted(signal)

    const backend = this.options.resolveBackend()
    if (backend?.browserTool === undefined) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: 当前后端未挂载 CDP browserTool 驱动')
    }

    const toolRes = await backend.browserTool(request.toolName, request.args, signal)
    assertSignalNotAborted(signal)

    const scrubbedText = scrubUiSecretValue(toolRes.text)
    const scrubbedData = isPlainObject(toolRes.parsed)
      ? (scrubUnknownValue(toolRes.parsed) as Readonly<Record<string, unknown>>)
      : undefined

    if (toolRes.isError) {
      return {
        ok: false,
        text: scrubbedText,
        ...(scrubbedData === undefined ? {} : { data: scrubbedData }),
        error: scrubbedText || `CDP browser tool ${request.toolName} failed`,
      }
    }

    if (pendingProfileConfirm && consent.controlGeneration(genSessionId) === currentGen) {
      this.confirmedProfileSessions.set(sessionKey, currentGen)
    }

    return {
      ok: true,
      text: scrubbedText,
      ...(scrubbedData === undefined ? {} : { data: scrubbedData }),
    }
  }

  /**
   * Inspect or switch browser pages (`page`).
   * @param args - Tool arguments passed to `page`.
   * @param signal - Per-call cancellation signal.
   * @param opts - Optional session scope override.
   * @returns Normalized browser lane execution result.
   */
  private readonly call = (
    toolName: BrowserLaneRequest['toolName'],
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    opts?: { readonly sessionId?: string },
  ): Promise<BrowserLaneResult> => this.execute({ toolName, args, ...opts }, signal)

  /** Execute `page` command in the browser lane. */
  page = (a: Readonly<Record<string, unknown>>, s: AbortSignal, o?: { readonly sessionId?: string }) => this.call('page', a, s, o)
  /** Read DOM/accessibility state (`get_browser_state`). */
  getBrowserState = (a: Readonly<Record<string, unknown>>, s: AbortSignal, o?: { readonly sessionId?: string }) =>
    this.call('get_browser_state', a, s, o)
  /** Prepare/attach browser session (`browser_prepare`). */
  prepare = (a: Readonly<Record<string, unknown>>, s: AbortSignal, o?: { readonly sessionId?: string }) => this.call('browser_prepare', a, s, o)
  /** Navigate to a URL (`browser_navigate`). */
  navigate = (a: Readonly<Record<string, unknown>>, s: AbortSignal, o?: { readonly sessionId?: string }) => this.call('browser_navigate', a, s, o)
  /** Click DOM target or selector (`browser_click`). */
  click = (a: Readonly<Record<string, unknown>>, s: AbortSignal, o?: { readonly sessionId?: string }) => this.call('browser_click', a, s, o)
  /** Type into a DOM input (`browser_type`). */
  type = (a: Readonly<Record<string, unknown>>, s: AbortSignal, o?: { readonly sessionId?: string }) => this.call('browser_type', a, s, o)
  /** Handle a JS dialog (`browser_dialog`; `accept` enforces R2 confirmation). */
  dialog = (a: Readonly<Record<string, unknown>>, s: AbortSignal, o?: { readonly sessionId?: string }) => this.call('browser_dialog', a, s, o)
  /** Upload file(s) (`browser_set_input_files`; enforces R2 confirmation). */
  setInputFiles = (a: Readonly<Record<string, unknown>>, s: AbortSignal, o?: { readonly sessionId?: string }) =>
    this.call('browser_set_input_files', a, s, o)
  /** Trigger or wait for download (`browser_download`; enforces R2 confirmation). */
  download = (a: Readonly<Record<string, unknown>>, s: AbortSignal, o?: { readonly sessionId?: string }) => this.call('browser_download', a, s, o)
  /** Execute pointer coordinates (`browser_pointer`). */
  pointer = (a: Readonly<Record<string, unknown>>, s: AbortSignal, o?: { readonly sessionId?: string }) => this.call('browser_pointer', a, s, o)

  /**
   * Clear cached profile attach confirmations (for example on session revocation or dispose).
   * @param sessionId - Root session identity whose cached attach approvals should be cleared.
   */
  clearSession(sessionId: string): void {
    this.confirmedProfileSessions.delete(sessionId)
  }

  dispose(): void {
    this.confirmedProfileSessions.clear()
  }

  private resolveAgent(sessionId?: string): Agent | undefined {
    const direct = this.options.resolveAgent?.(sessionId)
    if (direct !== undefined) return direct
    const agents = this.options.ctx?.get('agents')
    if (agents === undefined) return undefined
    const roots = listRootAgents(agents)
    if (sessionId !== undefined && sessionId.trim().length > 0) {
      return roots.find(root => root.session.id === sessionId)
    }
    return roots[0]
  }
}

/**
 * Create a {@link CdpBrowserLaneProvider} instance implementing {@link BrowserLaneProvider}.
 * @param options - Backend resolver, consent manager, and optional test confirmation hooks.
 * @returns Configured CDP browser lane provider.
 */
export function createBrowserLaneProvider(options: BrowserLaneProviderOptions): CdpBrowserLaneProvider {
  return new CdpBrowserLaneProvider(options)
}
