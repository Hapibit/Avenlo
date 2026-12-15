/**
 * Native CDP browser lane provider (`browser_*` tools) backed by `@trycua/cua-driver`
 * with explicit `R2` confirmation on first logged-in Chromium profile attach,
 * `browser_set_input_files`, `browser_download`, and `browser_dialog` (`accept`).
 * @module @deepseek-ai/dsh-avenlo-observation/src/browser-lane
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ExtendedObservationBackend } from './backend.ts'
import { classifyObservationRisk } from './consent.ts'
import type { AuthorizeRiskContext, ObservationConsentManager, ObservationRiskClassificationInput } from './consent.ts'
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
    const currentGen = consent !== undefined && request.sessionId !== undefined
      ? consent.controlGeneration(SessionId(request.sessionId))
      : (consent !== undefined && agent !== undefined ? consent.controlGeneration(agent.session.id) : 0)

    let profileAttachHandled = false
    if (isProfileAttach) {
      const priorGen = this.confirmedProfileSessions.get(sessionKey)
      if (priorGen !== currentGen) {
        if (consent !== undefined && agent !== undefined) {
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
          this.confirmedProfileSessions.set(sessionKey, currentGen)
          profileAttachHandled = true
        } else if (this.options.onR2Confirm !== undefined) {
          const approved = await this.options.onR2Confirm(request, '首次挂载已登录 Chromium 配置 (CDP profile attach)')
          if (!approved) {
            throw new ObservationError('CONTROL_DENIED', 'observation: 用户拒绝了首次挂载已登录浏览器配置请求')
          }
          this.confirmedProfileSessions.set(sessionKey, currentGen)
          profileAttachHandled = true
        } else {
          return {
            ok: false,
            requiresProfileConsent: true,
            error: 'observation: 首次挂载已登录 Chromium 配置需要用户 R2 显式确认',
          }
        }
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

      if (consent !== undefined && agent !== undefined) {
        await consent.authorize(agent, 'control', targetLabel, signal, {
          riskInput: {
            ...semanticRiskInput,
            ...(driverOp !== undefined ? { driverOp } : {}),
            ...(driverOp === 'browser_dialog' ? { dialogAction: 'accept' as const } : {}),
          },
          actionSummary,
          ...(ocrTextCandidate.length > 0 ? { ocrOrUiaSnippet: sanitizeUiText(ocrTextCandidate, 120) } : {}),
        })
      } else if (this.options.onR2Confirm !== undefined) {
        const approved = await this.options.onR2Confirm(request, actionSummary)
        if (!approved) {
          throw new ObservationError('CONTROL_DENIED', `observation: 用户拒绝了高风险浏览器操作「${actionSummary}」`)
        }
      } else {
        throw new ObservationError(
          'CONSENT_UNAVAILABLE',
          `observation: 执行高风险浏览器操作「${request.toolName}」需要可用的用户 R2 确认服务`,
        )
      }
    } else if (!profileAttachHandled) {
      if (consent === undefined || agent === undefined) {
        throw new ObservationError(
          'CONSENT_UNAVAILABLE',
          `observation: 执行浏览器操作「${request.toolName}」需要可用的会话授权服务`,
        )
      }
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
  page(
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    opts?: { readonly sessionId?: string },
  ): Promise<BrowserLaneResult> {
    return this.execute({ toolName: 'page', args, ...opts }, signal)
  }

  /**
   * Read semantic DOM/accessibility state of the active browser page (`get_browser_state`).
   * @param args - Tool arguments passed to `get_browser_state`.
   * @param signal - Per-call cancellation signal.
   * @param opts - Optional session scope override.
   * @returns Normalized browser lane execution result.
   */
  getBrowserState(
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    opts?: { readonly sessionId?: string },
  ): Promise<BrowserLaneResult> {
    return this.execute({ toolName: 'get_browser_state', args, ...opts }, signal)
  }

  /**
   * Prepare/attach a browser session (`browser_prepare`).
   * @param args - Tool arguments passed to `browser_prepare`.
   * @param signal - Per-call cancellation signal.
   * @param opts - Optional session scope override.
   * @returns Normalized browser lane execution result.
   */
  prepare(
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    opts?: { readonly sessionId?: string },
  ): Promise<BrowserLaneResult> {
    return this.execute({ toolName: 'browser_prepare', args, ...opts }, signal)
  }

  /**
   * Navigate to a URL (`browser_navigate`).
   * @param args - Tool arguments passed to `browser_navigate`.
   * @param signal - Per-call cancellation signal.
   * @param opts - Optional session scope override.
   * @returns Normalized browser lane execution result.
   */
  navigate(
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    opts?: { readonly sessionId?: string },
  ): Promise<BrowserLaneResult> {
    return this.execute({ toolName: 'browser_navigate', args, ...opts }, signal)
  }

  /**
   * Click a DOM target or selector (`browser_click`).
   * @param args - Tool arguments passed to `browser_click`.
   * @param signal - Per-call cancellation signal.
   * @param opts - Optional session scope override.
   * @returns Normalized browser lane execution result.
   */
  click(
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    opts?: { readonly sessionId?: string },
  ): Promise<BrowserLaneResult> {
    return this.execute({ toolName: 'browser_click', args, ...opts }, signal)
  }

  /**
   * Type into a DOM input (`browser_type`).
   * @param args - Tool arguments passed to `browser_type`.
   * @param signal - Per-call cancellation signal.
   * @param opts - Optional session scope override.
   * @returns Normalized browser lane execution result.
   */
  type(
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    opts?: { readonly sessionId?: string },
  ): Promise<BrowserLaneResult> {
    return this.execute({ toolName: 'browser_type', args, ...opts }, signal)
  }

  /**
   * Handle a browser JS dialog (`browser_dialog`). `accept` enforces R2 confirmation.
   * @param args - Tool arguments passed to `browser_dialog`.
   * @param signal - Per-call cancellation signal.
   * @param opts - Optional session scope override.
   * @returns Normalized browser lane execution result.
   */
  dialog(
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    opts?: { readonly sessionId?: string },
  ): Promise<BrowserLaneResult> {
    return this.execute({ toolName: 'browser_dialog', args, ...opts }, signal)
  }

  /**
   * Upload local file(s) to a file input (`browser_set_input_files`). Enforces R2 confirmation.
   * @param args - Tool arguments passed to `browser_set_input_files`.
   * @param signal - Per-call cancellation signal.
   * @param opts - Optional session scope override.
   * @returns Normalized browser lane execution result.
   */
  setInputFiles(
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    opts?: { readonly sessionId?: string },
  ): Promise<BrowserLaneResult> {
    return this.execute({ toolName: 'browser_set_input_files', args, ...opts }, signal)
  }

  /**
   * Trigger or wait for a browser file download (`browser_download`). Enforces R2 confirmation.
   * @param args - Tool arguments passed to `browser_download`.
   * @param signal - Per-call cancellation signal.
   * @param opts - Optional session scope override.
   * @returns Normalized browser lane execution result.
   */
  download(
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    opts?: { readonly sessionId?: string },
  ): Promise<BrowserLaneResult> {
    return this.execute({ toolName: 'browser_download', args, ...opts }, signal)
  }

  /**
   * Execute low-level browser pointer coordinates (`browser_pointer`).
   * @param args - Tool arguments passed to `browser_pointer`.
   * @param signal - Per-call cancellation signal.
   * @param opts - Optional session scope override.
   * @returns Normalized browser lane execution result.
   */
  pointer(
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    opts?: { readonly sessionId?: string },
  ): Promise<BrowserLaneResult> {
    return this.execute({ toolName: 'browser_pointer', args, ...opts }, signal)
  }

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
    const roots = agents.roots()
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
