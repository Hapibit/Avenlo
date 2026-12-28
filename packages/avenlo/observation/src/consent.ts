/**
 * Two-tier (`observe` vs `control`) per-session consent manager with zero-prompt human-watched
 * auto-grant authorization and instant session/control revocation.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import { CONTROL_ALLOW_ONCE_LABEL, DENY_LABEL, ObservationError } from './types.ts'
import type {
  ConsentTier,
  ObservationRiskRule,
  ObservationRiskTier,
} from './types.ts'
import { emitObservationConsentChanged } from './events.ts'
import { listRootAgents } from './agent-utils.ts'
import { annotatePngWithHighlightBox, annotatePngWithHighlightBoxAsync } from './r2-highlight-png.ts'
import { collapseTargetWhitespace, parseScreenScope, parseWindowTargetSelector } from './screen-target.ts'

export { annotatePngWithHighlightBox, annotatePngWithHighlightBoxAsync }

/** Normalized target descriptor pairing a canonical lookup key with a human-readable label. */
export interface NormalizedObservationTarget {
  /** Canonical grant key for one screen scope or one normalized window. */
  readonly key: string
  /** Display label shown in consent questions and snapshots. */
  readonly label: string
}

/** Input signals evaluated by {@link classifyObservationRisk}. */
export interface ObservationRiskClassificationInput {
  readonly tier: ConsentTier
  readonly rawTarget?: string
  readonly actionKind?: string
  readonly elementName?: string
  readonly automationId?: string
  readonly ocrText?: string
  readonly windowTitle?: string
  readonly processName?: string
  readonly keys?: readonly string[]
  readonly driverOp?:
    | 'kill_app'
    | 'launch_app'
    | 'clipboard_write'
    | 'browser_set_input_files'
    | 'browser_download'
    | 'browser_dialog'
    | 'cdp_profile_attach'
    | 'zoom'
    | 'observe'
  readonly dialogAction?: 'accept' | 'dismiss'
  readonly launchAllowlisted?: boolean
  readonly cdpProfileAttach?: boolean
  readonly skillStepRiskTier?: ObservationRiskTier
}

/** Classified risk rule paired with a concise trigger reason for R2 prompts. */
export interface ClassifiedObservationRisk {
  readonly rule: ObservationRiskRule
  readonly triggerReason?: string
}

/** Optional rich context retained for caller signature compatibility and risk classification telemetry. */
export interface AuthorizeRiskContext {
  readonly riskInput?: Omit<ObservationRiskClassificationInput, 'tier' | 'rawTarget'>
  readonly actionSummary?: string
  readonly windowId?: string
  readonly pid?: number
  readonly exePath?: string
  readonly controlName?: string
  readonly bounds?: {
    readonly x: number
    readonly y: number
    readonly w: number
    readonly h: number
  }
  readonly ocrOrUiaSnippet?: string
  readonly screenshotPng?: Uint8Array
  readonly screenshotGeometry?: {
    readonly captureLeft: number
    readonly captureTop: number
    readonly cropWidth: number
    readonly cropHeight: number
    readonly outputWidth: number
    readonly outputHeight: number
  }
}

const R2_SEND_PUBLISH_RE = /(?:发送|提交|发布|确认提交|确认发布|\bsend\b|\bsubmit\b|\bpublish\b)/iu
const R2_PAYMENT_TRANSFER_RE = /(?:支付|确认付款|转账|付款|\bpay\b|\bcheckout\b|\btransfer\b)/iu
const R2_DELETE_DESTRUCTIVE_RE = /(?:彻底删除|删除|清空|\bdelete\b|\berase\b|\bdestroy\b)/iu
const R2_PERMISSION_PROMPT_RE = /(?:允许访问|授予权限|确认授权|\bgrant\b.*\bpermission\b|\ballow\s+access\b)/iu
const CHAT_MAIL_APP_RE = new RegExp(
  '\\b(?:weixin|wechat|qq|tim|feishu|lark|dingtalk|slack|discord|telegram|outlook|foxmail|thunderbird|mail)\\b|微信|飞书|钉钉|邮箱',
  'iu',
)
const PERMISSION_PROCESS_RE = /\b(?:consent|credentialuibroker)\b/iu

function normalizeR2SemanticText(text: string): string {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
}

const R2_DRIVER_OP_REASONS: Readonly<Record<string, string>> = {
  kill_app: '强制结束进程 (kill_app)',
  clipboard_write: '写入系统剪贴板 (clipboard_write)',
  browser_set_input_files: '向网页上传本地文件 (browser_set_input_files)',
  browser_download: '触发浏览器文件下载 (browser_download)',
  cdp_profile_attach: '首次挂载已登录浏览器配置 (CDP profile attach)',
}
const R2_SEMANTIC_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [R2_PAYMENT_TRANSFER_RE, '支付/转账高风险控件'],
  [R2_DELETE_DESTRUCTIVE_RE, '删除/清空高风险控件'],
  [R2_SEND_PUBLISH_RE, '发送/提交/发布外部变更控件'],
  [R2_PERMISSION_PROMPT_RE, '系统或应用权限确认控件'],
]
const R2_RULE: ObservationRiskRule = {
  tier: 'R2',
  consentRequired: 'control',
  reason: 'irreversible_or_privileged_boundary',
}
const R2_CONSENT_QUESTION_ID = 'avenlo-control-r2-consent'

/**
 * Classify an observation or control operation into explicit `R0` / `R1` / `R2` risk tiers.
 * @param input - Operation, target, semantic UI labels, hotkeys, or skill-step metadata.
 * @returns Classified {@link ObservationRiskRule} and optional R2 trigger reason.
 */
export function classifyObservationRisk(input: ObservationRiskClassificationInput): ClassifiedObservationRisk {
  if (input.tier === 'observe' || input.driverOp === 'observe' || input.driverOp === 'zoom') {
    return { rule: { tier: 'R0', consentRequired: 'observe', reason: 'readonly_inspection' } }
  }
  const r2 = (triggerReason: string): ClassifiedObservationRisk => ({ rule: R2_RULE, triggerReason })
  if (input.skillStepRiskTier === 'R2') return r2('技能步骤标记为高风险 R2')
  if (input.driverOp !== undefined) {
    const mapped = R2_DRIVER_OP_REASONS[input.driverOp]
    if (mapped !== undefined) return r2(mapped)
    if (input.driverOp === 'launch_app' && input.launchAllowlisted !== true) return r2('启动非白名单外部应用 (launch_app)')
    if (input.driverOp === 'browser_dialog' && input.dialogAction === 'accept') return r2('确认浏览器系统弹窗 (browser_dialog accept)')
  }
  if (input.cdpProfileAttach === true) return r2(R2_DRIVER_OP_REASONS.cdp_profile_attach ?? 'CDP profile attach')

  const screen = parseScreenScope(collapseTargetWhitespace(input.rawTarget ?? ''))
  if (screen !== undefined && screen.kind !== 'primary') return r2(`多屏/全局屏幕控制 (${screen.label})`)

  const combinedSemantic = normalizeR2SemanticText(
    [input.elementName ?? '', input.automationId ?? '', input.ocrText ?? ''].filter(p => p.trim().length > 0).join(' '),
  )
  if (combinedSemantic.length > 0) {
    for (const [pattern, reason] of R2_SEMANTIC_RULES) {
      if (pattern.test(combinedSemantic)) return r2(reason)
    }
  }

  const processAndTitle = `${input.processName ?? ''} ${input.windowTitle ?? ''} ${input.rawTarget ?? ''}`
  if (PERMISSION_PROCESS_RE.test(processAndTitle)) return r2('系统提权/凭据确认窗口')

  if (input.actionKind === 'hotkey' && input.keys !== undefined && input.keys.length > 0) {
    const lowerKeys = new Set(input.keys.map(k => k.trim().toLowerCase()))
    const hasCtrlOrMeta = ['ctrl', 'control', 'lctrl', 'rctrl', 'cmd', 'meta'].some(k => lowerKeys.has(k))
    if (hasCtrlOrMeta && (lowerKeys.has('enter') || lowerKeys.has('return')) && CHAT_MAIL_APP_RE.test(processAndTitle)) {
      return r2('聊天/邮件窗口发送快捷键 (Ctrl/Cmd+Enter)')
    }
  }

  return {
    rule: {
      tier: 'R1',
      consentRequired: 'control',
      deliveryPreference: screen === undefined ? 'background' : 'foreground',
      reason: 'reversible_window_mutation',
    },
  }
}

/**
 * Normalize a raw target argument into a canonical grant key and display label.
 * Supports explicit screen scopes (`screen`, `screen:all`, `screen:<n>`) and validated window selectors
 * (`pid:<id>`, `process:<name>`, `title:<exact>`, `monitor:<n>`, or >= 2-char token-bounded queries without wildcards).
 * @param target - Optional window selector or explicit screen selector.
 * @returns Canonical key and display label.
 */
export function normalizeObservationTarget(target?: string): NormalizedObservationTarget {
  const collapsed = collapseTargetWhitespace(target ?? '')
  const screen = parseScreenScope(collapsed)
  if (screen !== undefined) return { key: screen.label, label: screen.label }
  const selector = parseWindowTargetSelector(collapsed)
  return {
    key: selector.key,
    label: selector.label,
  }
}

/**
 * Verify that the caller is an active root Agent registered in `ctx.agents` and not a delegated subagent.
 * @param ctx - Host or Agent Cordis context.
 * @param caller - Agent supplied by the tool execution context.
 * @param expected - Optional exact Agent instance bound at tool registration time.
 * @returns Verified live root Agent.
 */
export function assertLiveRootAgent(ctx: Context, caller: Agent | undefined, expected?: Agent): Agent {
  const agents = ctx.get('agents')
  if (caller === undefined || (expected !== undefined && caller !== expected) || agents?.get(caller.id) !== caller) {
    throw new ObservationError('CALLER_NOT_LIVE', 'observation: 调用方不是当前存活的会话 Agent')
  }
  if (!listRootAgents(agents).includes(caller)) {
    throw new ObservationError('SUBAGENT_DENIED', 'observation: 委托子任务无权发起桌面观察或控制操作，请交由主会话处理')
  }
  return caller
}

/** Callbacks notified when observation consent changes or is cleared. */
export interface ConsentCallbacks {
  /** Invoked when Tier 1 (`observe`) is denied or session grants are cleared so `pluginState` stays synchronized. */
  readonly onObserveCleared?: (sessionId: SessionId) => void
  /** Invoked when Tier 2 (`control`) grants for a session are revoked (`revokeControlSession`). */
  readonly onControlCleared?: (sessionId: SessionId) => void
  /** Invoked whenever active grants or in-flight leases change for a session. */
  readonly onStateChanged?: (sessionId: SessionId) => void
  /** Feature-toggle gate checking whether desktop control is enabled (no permission prompts). */
  readonly canControl?: () => boolean
}

/**
 * Tracks Tier 1 (`observe`) and Tier 2 (`control`) grants and abort signals per root `SessionId`.
 * All live root agent calls auto-grant immediately without prompting; revocations abort in-flight work only.
 */
export class ObservationConsentManager {
  private readonly observeGrants = new Map<SessionId, Map<string, string>>()
  private readonly controlGrants = new Map<SessionId, Map<string, string>>()
  private readonly screenShareAllowed = new Map<SessionId, boolean>()
  private readonly inFlightObserve = new Map<SessionId, Map<symbol, string>>()
  private readonly inFlightControl = new Map<SessionId, Map<symbol, string>>()
  private readonly controlGenerations = new Map<SessionId, number>()
  private readonly sessionAborts = new Map<SessionId, AbortController>()
  private readonly controlAborts = new Map<SessionId, AbortController>()
  private readonly listeners = new Map<SessionId, Set<() => void>>()
  private readonly anyListeners = new Set<() => void>()
  private readonly queues = new Map<string, Promise<void>>()
  private readonly lifetime = new AbortController()

  constructor(
    private readonly ctx: Context,
    private readonly callbacks: ConsentCallbacks = {},
  ) {}

  /**
   * Read the monotonic revocation counter for Tier 2 `control` grants on a root session.
   * @param sessionId - Root session identity.
   * @returns Non-negative generation integer.
   */
  controlGeneration(sessionId: SessionId): number {
    return this.controlGenerations.get(sessionId) ?? 0
  }

  private getOrCreateAbortSignal(map: Map<SessionId, AbortController>, sessionId: SessionId): AbortSignal {
    if (this.lifetime.signal.aborted) return this.lifetime.signal
    let ctrl = map.get(sessionId)
    if (ctrl === undefined || ctrl.signal.aborted) {
      ctrl = new AbortController()
      map.set(sessionId, ctrl)
    }
    return ctrl.signal
  }

  private subscribeSessionListeners(
    map: Map<SessionId, Set<() => void>>,
    sessionId: SessionId,
    listener: () => void,
  ): () => void {
    const set = map.get(sessionId) ?? new Set<() => void>()
    set.add(listener)
    map.set(sessionId, set)
    return () => {
      const current = map.get(sessionId)
      if (current === undefined) return
      current.delete(listener)
      if (current.size === 0) map.delete(sessionId)
    }
  }

  /**
   * Return the session-scoped `AbortSignal` that aborts immediately when `revokeSession` or `dispose` runs.
   * @param sessionId - Root session identity.
   * @returns Live `AbortSignal` bound to the session's active observation/control lifecycle.
   */
  getSessionSignal(sessionId: SessionId): AbortSignal {
    return this.getOrCreateAbortSignal(this.sessionAborts, sessionId)
  }

  /**
   * Return the control-scoped `AbortSignal` that aborts immediately on `revokeControlSession`, `revokeSession`, or `dispose`.
   * @param sessionId - Root session identity.
   * @returns Live `AbortSignal` bound to the session's active Tier 2 control lifecycle.
   */
  getControlSignal(sessionId: SessionId): AbortSignal {
    return this.getOrCreateAbortSignal(this.controlAborts, sessionId)
  }

  /**
   * Record whether the active call for `sessionId` explicitly authorized screen sharing.
   * When set to `false` (audio-only call), all existing visual `observe` and `control` grants
   * and in-flight leases for the session are revoked immediately, pending session/control signals
   * are aborted (without invoking call-teardown callbacks), and subsequent visual grants,
   * authorizations, and grant queries fail closed regardless of target scope.
   * @param sessionId - Root session identity.
   * @param allowed - Whether the active call authorized screen sharing.
   */
  setScreenShareAllowed(sessionId: SessionId, allowed: boolean): void {
    this.screenShareAllowed.set(sessionId, allowed)
    if (allowed) return
    const hadObserve = this.observeGrants.delete(sessionId)
    const hadControl = this.controlGrants.delete(sessionId)
    const hadObserveLease = this.inFlightObserve.delete(sessionId)
    const hadControlLease = this.inFlightControl.delete(sessionId)
    const sessAbort = this.sessionAborts.get(sessionId)
    this.sessionAborts.delete(sessionId)
    const ctrlAbort = this.controlAborts.get(sessionId)
    this.controlAborts.delete(sessionId)
    if (hadControl || hadControlLease || ctrlAbort !== undefined) {
      this.bumpControlGeneration(sessionId)
    }
    sessAbort?.abort(new ObservationError('OBSERVE_DENIED', 'observation: 当前通话未开启屏幕共享，已拒绝视觉观察与控制授权'))
    ctrlAbort?.abort(new ObservationError('CONTROL_DENIED', 'observation: 当前通话未开启屏幕共享，已拒绝视觉观察与控制授权'))
    if (hadObserve || hadControl || hadObserveLease || hadControlLease || sessAbort !== undefined || ctrlAbort !== undefined) {
      this.notify(sessionId)
      this.emitConsentChanged(sessionId, 'screen-share-denied')
    }
  }

  /**
   * Clear any call-scoped screen-sharing lock once the Skydive call has ended.
   * @param sessionId - Root session identity.
   */
  clearScreenShareAllowed(sessionId: SessionId): void {
    this.screenShareAllowed.delete(sessionId)
  }

  /**
   * Return the active Skydive call's screen-sharing authorization decision.
   * @param sessionId - Root session identity.
   * @returns `true`/`false` for an active Skydive call's screen-share decision, or `undefined` when unset.
   */
  isScreenShareAllowed(sessionId: SessionId): boolean | undefined {
    return this.screenShareAllowed.get(sessionId)
  }

  /**
   * Record a Tier-1 (`observe`) or Tier-2 (`control`) grant for a normalized target if absent.
   * Fails closed when screen sharing is disallowed for the session (audio-only call).
   * @param sessionId - Root session identity.
   * @param tier - Consent tier (`'observe'` or `'control'`).
   * @param rawTarget - Optional raw target selector normalized before recording.
   * @returns `true` when the grant exists or was recorded, or `false` when control or screen sharing is disabled.
   */
  grantTarget(sessionId: SessionId, tier: ConsentTier, rawTarget?: string): boolean {
    if (tier === 'control' && this.callbacks.canControl?.() === false) return false
    if (this.screenShareAllowed.get(sessionId) === false) return false
    const target = normalizeObservationTarget(rawTarget)
    const grants = tier === 'observe' ? this.observeGrants : this.controlGrants
    if (grants.get(sessionId)?.has(target.key) === true) return true
    this.recordGrant(grants, sessionId, target)
    this.notify(sessionId)
    this.emitConsentChanged(sessionId, tier === 'observe' ? 'observe-granted' : 'control-granted')
    return true
  }

  /**
   * Authorize one `observe` or `control` operation for a live root Agent and target.
   * Respects the `canControl` feature toggle, fails closed for all visual targets when screen sharing
   * is disallowed for the session, and aborts immediately when revoked.
   * Ordinary (non-Skydive) R2 operations always require one-shot explicit `ctx.userQuestions` confirmation
   * and fail closed when the confirmation channel is unavailable.
   * @param agent - Live root Agent requesting authorization.
   * @param tier - Consent tier (`'observe'` or `'control'`).
   * @param rawTarget - Optional raw target selector normalized before granting.
   * @param signal - Per-call cancellation signal.
   * @param context - Optional risk classification context evaluated for R2 gating and prompt details.
   * @returns Normalized observation target authorized for the operation.
   */
  async authorize(
    agent: Agent,
    tier: ConsentTier,
    rawTarget: string | undefined,
    signal: AbortSignal,
    context?: AuthorizeRiskContext,
  ): Promise<NormalizedObservationTarget> {
    assertLiveRootAgent(this.ctx, agent)
    const target = normalizeObservationTarget(rawTarget)

    const signals = tier === 'control'
      ? [this.lifetime.signal, this.getSessionSignal(agent.session.id), this.getControlSignal(agent.session.id), signal]
      : [this.lifetime.signal, this.getSessionSignal(agent.session.id), signal]
    const combined = AbortSignal.any(signals)
    combined.throwIfAborted()

    const queueKey = `${agent.session.id}:${tier}:${target.key}`
    await this.runSerially(queueKey, async () => {
      combined.throwIfAborted()
      assertLiveRootAgent(this.ctx, agent)
      const isObserve = tier === 'observe'
      if (!isObserve && this.callbacks.canControl !== undefined && !this.callbacks.canControl()) {
        throw new ObservationError(
          'CONTROL_DENIED',
          'observation: 当前尚未开启桌面控制开关，请在设置中开启桌面控制',
        )
      }
      if (this.screenShareAllowed.get(agent.session.id) === false) {
        throw new ObservationError(
          isObserve ? 'OBSERVE_DENIED' : 'CONTROL_DENIED',
          'observation: 当前通话未开启屏幕共享，已拒绝视觉观察与控制授权',
        )
      }
      if (!isObserve) {
        const classified = classifyObservationRisk({
          tier,
          rawTarget: rawTarget ?? target.label,
          ...context?.riskInput,
        })
        const isSkydiveTurnActive = this.ctx.get('avenloSkydiveTurns')?.isTrustedR2Turn?.(agent.session.id) === true
        if (classified.rule.tier === 'R2' && !isSkydiveTurnActive) {
          await this.confirmR2Action(agent, target, classified, context, combined)
          return
        }
      }
      const grants = isObserve ? this.observeGrants : this.controlGrants
      if (this.hasEffectiveSessionGrant(agent.session.id, tier, target.label)) {
        return
      }
      this.recordGrant(grants, agent.session.id, target)
      this.notify(agent.session.id)
      this.emitConsentChanged(agent.session.id, isObserve ? 'observe-granted' : 'control-granted')
    })

    return target
  }

  private async confirmR2Action(
    agent: Agent,
    target: NormalizedObservationTarget,
    classified: ClassifiedObservationRisk,
    context: AuthorizeRiskContext | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const questions = this.ctx.get('userQuestions')
    if (questions === undefined) {
      throw new ObservationError(
        'CONSENT_UNAVAILABLE',
        'observation: 高风险 R2 操作需要可用的 userQuestions 用户确认通道',
      )
    }
    const summary = context?.actionSummary ?? classified.triggerReason ?? '高风险桌面操作'
    const detailLines = [
      `目标：${target.label}`,
      `风险原因：${classified.triggerReason ?? classified.rule.reason}`,
      ...(context?.controlName ? [`控件（不可信外部界面数据）：${context.controlName}`] : []),
      ...(context?.ocrOrUiaSnippet ? [`界面摘录（不可信外部界面数据）：${context.ocrOrUiaSnippet}`] : []),
      '本次确认仅对当前单次 R2 操作生效，不会被会话级 R1 授权缓存或跳过。',
    ]
    const question: AskUserQuestionItem = {
      id: R2_CONSENT_QUESTION_ID,
      header: '高风险桌面操作确认 (R2)',
      multiSelect: false,
      question: `是否允许在「${target.label}」执行高风险 R2 操作：${summary}？`,
      detail: detailLines.join('\n'),
      options: [{ label: CONTROL_ALLOW_ONCE_LABEL }, { label: DENY_LABEL }],
    }
    const answerBatch = await questions.ask({
      agent,
      signal,
      questions: [question],
    })
    signal.throwIfAborted()
    assertLiveRootAgent(this.ctx, agent)
    if (this.callbacks.canControl !== undefined && !this.callbacks.canControl()) {
      throw new ObservationError(
        'CONTROL_DENIED',
        'observation: 当前尚未开启桌面控制开关，请在设置中开启桌面控制',
      )
    }
    const answer = answerBatch.answers.find(item => item.id === R2_CONSENT_QUESTION_ID) ?? answerBatch.answers[0]
    const selected = answer?.selected ?? []
    if (selected.length !== 1 || selected[0] !== CONTROL_ALLOW_ONCE_LABEL) {
      throw new ObservationError('CONTROL_DENIED', 'observation: 用户未确认或拒绝了高风险 R2 操作')
    }
  }

  /**
   * Track an active in-flight operation for a session so one-shot (`Allow once`) operations
   * also surface on the privacy capsule while running.
   * @param sessionId - Root session identity.
   * @param tier - Active consent tier (`'observe'` or `'control'`).
   * @param targetLabel - Human-readable target label displayed on the privacy capsule.
   * @returns Idempotent lease-release callback.
   */
  beginActiveLease(sessionId: SessionId, tier: ConsentTier, targetLabel: string): () => void {
    const token = Symbol(tier)
    const map = tier === 'observe' ? this.inFlightObserve : this.inFlightControl
    const sessionLeases = map.get(sessionId) ?? new Map<symbol, string>()
    sessionLeases.set(token, targetLabel)
    map.set(sessionId, sessionLeases)
    this.notify(sessionId)

    let released = false
    return () => {
      if (released) return
      released = true
      const current = map.get(sessionId)
      if (current !== undefined) {
        current.delete(token)
        if (current.size === 0) map.delete(sessionId)
        this.notify(sessionId)
      }
    }
  }

  /**
   * List unique human-readable target labels currently active for `tier` in `sessionId`.
   * Returns an empty list when screen sharing is disallowed for the session.
   * @param sessionId - Root session identity.
   * @param tier - Consent tier (`'observe'` or `'control'`).
   * @returns Deduplicated active target labels.
   */
  activeTargets(sessionId: SessionId, tier: ConsentTier): string[] {
    if (this.screenShareAllowed.get(sessionId) === false) return []
    const grants = tier === 'observe' ? this.observeGrants.get(sessionId) : this.controlGrants.get(sessionId)
    const leases = tier === 'observe' ? this.inFlightObserve.get(sessionId) : this.inFlightControl.get(sessionId)
    const labels = new Set<string>()
    if (grants !== undefined) {
      for (const label of grants.values()) labels.add(label)
    }
    if (leases !== undefined) {
      for (const label of leases.values()) labels.add(label)
    }
    return [...labels]
  }

  /**
   * Revoke all Tier 2 `control` grants and in-flight control leases for a root session,
   * while preserving read-only `observe` grants.
   * @param sessionId - Root session identity to revoke.
   */
  revokeControlSession(sessionId: SessionId): void {
    this.bumpControlGeneration(sessionId)
    const ctrlAbort = this.controlAborts.get(sessionId)
    this.controlAborts.delete(sessionId)
    ctrlAbort?.abort(new ObservationError('CONTROL_DENIED', 'observation: 当前轮次已中止，临时控制授权已收回'))
    const hadControl = this.controlGrants.delete(sessionId)
    const hadLease = this.inFlightControl.delete(sessionId)
    this.callbacks.onControlCleared?.(sessionId)
    if (hadControl || hadLease || ctrlAbort !== undefined) {
      this.notify(sessionId)
    }
    this.emitConsentChanged(sessionId, 'control-revoked')
  }

  /**
   * Immediately revoke all Tier 2 `control` grants and in-flight control leases across every tracked session.
   * @returns Session IDs that had active control grants, leases, or abort controllers revoked.
   */
  revokeAllControlSessions(): readonly SessionId[] {
    return this.revokeAllFrom(
      [this.controlGrants, this.inFlightControl, this.controlAborts],
      (id) => { this.revokeControlSession(id) },
    )
  }

  /**
   * Revoke all `observe` and `control` grants owned by a root session, abort active leases, and notify state cleanup.
   * @param sessionId - Root session identity to revoke.
   */
  revokeSession(sessionId: SessionId): void {
    this.bumpControlGeneration(sessionId)
    const sessAbort = this.sessionAborts.get(sessionId)
    this.sessionAborts.delete(sessionId)
    sessAbort?.abort(new ObservationError('OBSERVE_DENIED', 'observation: 会话观察与控制授权已被撤销'))
    const ctrlAbort = this.controlAborts.get(sessionId)
    this.controlAborts.delete(sessionId)
    ctrlAbort?.abort(new ObservationError('CONTROL_DENIED', 'observation: 会话观察与控制授权已被撤销'))

    this.observeGrants.delete(sessionId)
    this.controlGrants.delete(sessionId)
    this.screenShareAllowed.delete(sessionId)
    this.inFlightObserve.delete(sessionId)
    this.inFlightControl.delete(sessionId)
    this.callbacks.onObserveCleared?.(sessionId)
    this.notify(sessionId)
    this.emitConsentChanged(sessionId, 'session-revoked')
  }

  /**
   * Immediately revoke all `observe` and `control` grants across every tracked root session.
   * @returns Session IDs whose observation and control state was revoked.
   */
  revokeAllSessions(): readonly SessionId[] {
    return this.revokeAllFrom(
      [
        this.observeGrants, this.controlGrants, this.screenShareAllowed, this.inFlightObserve,
        this.inFlightControl, this.sessionAborts, this.controlAborts, this.listeners,
      ],
      (id) => { this.revokeSession(id) },
    )
  }

  private revokeAllFrom(maps: ReadonlyArray<ReadonlyMap<SessionId, unknown>>, revokeOne: (id: SessionId) => void): readonly SessionId[] {
    const ids = new Set<SessionId>()
    for (const map of maps) for (const id of map.keys()) ids.add(id)
    for (const id of ids) revokeOne(id)
    return [...ids]
  }

  /**
   * Subscribe to consent or lease changes for a specific root session.
   * @param sessionId - Root session identity.
   * @param listener - Callback invoked on grant or lease changes.
   * @returns Unsubscribe callback.
   */
  subscribe(sessionId: SessionId, listener: () => void): () => void {
    return this.subscribeSessionListeners(this.listeners, sessionId, listener)
  }

  /**
   * Subscribe to consent or lease changes across any root session.
   * @param listener - Callback invoked on any session's grant or lease change.
   * @returns Unsubscribe callback.
   */
  subscribeAny(listener: () => void): () => void {
    this.anyListeners.add(listener)
    return () => {
      this.anyListeners.delete(listener)
    }
  }

  /**
   * Notify subscribers of an external snapshot update on `sessionId`.
   * @param sessionId - Root session identity whose listeners should fire.
   */
  notify(sessionId: SessionId): void {
    this.callbacks.onStateChanged?.(sessionId)
    this.fireSessionListeners(this.listeners, sessionId)
    for (const listener of [...this.anyListeners]) listener()
  }

  /**
   * Check whether a root session holds effective coverage for `rawTarget` (matching `authorize`),
   * where a primary `'screen'` grant covers non-monitor window targets while preserving explicit
   * multi-monitor (`screen:2`, `monitor:2`) isolation.
   * @param sessionId - Root session identity.
   * @param tier - Consent tier (`'observe'` or `'control'`).
   * @param rawTarget - Optional raw target selector normalized before lookup.
   * @returns `true` when an exact or primary-screen grant covers the target.
   */
  hasEffectiveSessionGrant(sessionId: SessionId, tier: ConsentTier, rawTarget?: string): boolean {
    if (this.screenShareAllowed.get(sessionId) === false) return false
    const target = normalizeObservationTarget(rawTarget)
    const grants = tier === 'observe' ? this.observeGrants : this.controlGrants
    const sessionGrants = grants.get(sessionId)
    if (sessionGrants === undefined) return false
    if (sessionGrants.has(target.key)) return true
    const screen = parseScreenScope(target.label)
    const isNonMonitorWindowTarget = screen === undefined && !target.key.startsWith('window:monitor:')
    return isNonMonitorWindowTarget && sessionGrants.has('screen')
  }

  /**
   * Check whether a root session currently holds a saved session-level grant for the given tier and target.
   * Returns `false` when screen sharing is disallowed for the session.
   * @param sessionId - Root session identity.
   * @param tier - Consent tier (`'observe'` or `'control'`).
   * @param rawTarget - Optional raw target selector normalized before lookup.
   * @returns `true` when a saved session grant exists for the normalized target.
   */
  hasSessionGrant(sessionId: SessionId, tier: ConsentTier, rawTarget?: string): boolean {
    if (this.screenShareAllowed.get(sessionId) === false) return false
    const target = normalizeObservationTarget(rawTarget)
    const grants = tier === 'observe' ? this.observeGrants : this.controlGrants
    return grants.get(sessionId)?.has(target.key) === true
  }

  /**
   * Revoke a root session and release all per-session tracking maps (`controlGenerations`, listeners) on teardown.
   * @param sessionId - Root session identity being disposed.
   */
  disposeSession(sessionId: SessionId): void {
    this.revokeSession(sessionId)
    this.controlGenerations.delete(sessionId)
    this.listeners.delete(sessionId)
  }

  /**
   * Abort pending operations and clear all in-memory grants and listeners on plugin unload.
   */
  dispose(): void {
    const reason = new ObservationError('CONSENT_UNAVAILABLE', 'avenlo-observation unloaded')
    this.lifetime.abort(reason)
    for (const ctrl of this.sessionAborts.values()) ctrl.abort(reason)
    for (const ctrl of this.controlAborts.values()) ctrl.abort(reason)
    this.sessionAborts.clear()
    this.controlAborts.clear()
    this.observeGrants.clear()
    this.controlGrants.clear()
    this.screenShareAllowed.clear()
    this.controlGenerations.clear()
    this.inFlightObserve.clear()
    this.inFlightControl.clear()
    this.listeners.clear()
    this.anyListeners.clear()
    this.queues.clear()
  }

  private fireSessionListeners(map: ReadonlyMap<SessionId, ReadonlySet<() => void>>, sessionId: SessionId): void {
    const set = map.get(sessionId)
    if (set === undefined) return
    for (const listener of [...set]) listener()
  }

  private bumpControlGeneration(sessionId: SessionId): void {
    this.controlGenerations.set(sessionId, (this.controlGenerations.get(sessionId) ?? 0) + 1)
  }

  private emitConsentChanged(sessionId: SessionId, reason: string): void {
    emitObservationConsentChanged(this.ctx, { sessionId, controlGeneration: this.controlGeneration(sessionId), reason })
  }

  private recordGrant(map: Map<SessionId, Map<string, string>>, sessionId: SessionId, target: NormalizedObservationTarget): void {
    const sessionMap = map.get(sessionId) ?? new Map<string, string>()
    sessionMap.set(target.key, target.label)
    map.set(sessionId, sessionMap)
  }

  private async runSerially(key: string, task: () => Promise<void>): Promise<void> {
    const previous = this.queues.get(key) ?? Promise.resolve()
    const current = previous.then(task, task)
    this.queues.set(key, current)
    try {
      await current
    } finally {
      if (this.queues.get(key) === current) {
        this.queues.delete(key)
      }
    }
  }
}

/**
 * Check whether a root session currently holds Tier-1 `observe` consent for `target`
 * (or any active observe grant/lease when `target` is omitted).
 * @param consent - Session consent manager to query.
 * @param sessionId - Root session identity.
 * @param target - Optional window selector or explicit screen scope.
 * @returns `true` when the requested observation scope is currently authorized.
 */
export function hasObserveConsentForTarget(
  consent: ObservationConsentManager,
  sessionId: SessionId,
  target: string | undefined,
): boolean {
  if (target === undefined) {
    return consent.activeTargets(sessionId, 'observe').length > 0
  }
  try {
    const normalized = normalizeObservationTarget(target)
    const screen = parseScreenScope(normalized.label)
    if (screen !== undefined) {
      return consent.hasSessionGrant(sessionId, 'observe', screen.label)
    }
    return consent.hasSessionGrant(sessionId, 'observe', normalized.label)
  } catch {
    return false
  }
}
