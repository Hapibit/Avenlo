/** Two-tier (`observe` vs `control`) per-session consent manager backed by `ctx.userQuestions`. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { UserQuestionError, type AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions'
import {
  CONTROL_ALLOW_ONCE_LABEL,
  CONTROL_ALLOW_SESSION_LABEL,
  DENY_LABEL,
  OBSERVE_ALLOW_ONCE_LABEL,
  OBSERVE_ALLOW_SESSION_LABEL,
  ObservationError,
} from './types.ts'
import type { ConsentTier } from './types.ts'
import { emitObservationConsentChanged } from './events.ts'
import { collapseTargetWhitespace, parseScreenScope, parseWindowTargetSelector } from './screen-target.ts'

/** Normalized target descriptor pairing a canonical lookup key with a human-readable label. */
export interface NormalizedObservationTarget {
  /** Canonical grant key for one screen scope or one normalized window. */
  readonly key: string
  /** Display label shown in consent questions and snapshots. */
  readonly label: string
}

/**
 * Normalize a raw target argument into a canonical grant key and display label.
 * Supports explicit screen scopes (`screen`, `screen:all`, `screen:<n>`) and validated window selectors
 * (`pid:<id>`, `process:<name>`, `title:<exact>`, or >= 2-char token-bounded queries without wildcards).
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
  if (!agents.roots().includes(caller)) {
    throw new ObservationError('SUBAGENT_DENIED', 'observation: 委托子任务无权发起桌面观察或控制操作，请交由主会话处理')
  }
  return caller
}

/** Callbacks notified when observation consent changes or is cleared. */
export interface ConsentCallbacks {
  /** Invoked when Tier 1 (`observe`) is denied or session grants are cleared so `pluginState` stays synchronized. */
  readonly onObserveCleared?: (sessionId: SessionId) => void
  /** Invoked whenever active grants or in-flight leases change for a session. */
  readonly onStateChanged?: (sessionId: SessionId) => void
}

/**
 * Enforces strict separation between Tier 1 (`observe`) and Tier 2 (`control`) consent per root `SessionId` and target.
 * Having `observe` permission never authorizes `control`.
 */
export class ObservationConsentManager {
  private readonly observeGrants = new Map<SessionId, Map<string, string>>()
  private readonly controlGrants = new Map<SessionId, Map<string, string>>()
  private readonly inFlightObserve = new Map<SessionId, Map<symbol, string>>()
  private readonly inFlightControl = new Map<SessionId, Map<symbol, string>>()
  private readonly controlGenerations = new Map<SessionId, number>()
  private readonly sessionAborts = new Map<SessionId, AbortController>()
  private readonly controlAborts = new Map<SessionId, AbortController>()
  private readonly listeners = new Map<SessionId, Set<() => void>>()
  private readonly anyListeners = new Set<() => void>()
  private readonly queues = new Map<string, Promise<void>>()
  private readonly lifetime = new AbortController()

  /**
   * Create a consent manager bound to the Host context.
   * @param ctx - Host plugin context used to resolve `agents` and `userQuestions`.
   * @param callbacks - Optional revocation and state-change hooks.
   */
  constructor(
    private readonly ctx: Context,
    private readonly callbacks: ConsentCallbacks = {},
  ) {}

  /**
   * Read the monotonic revocation counter for Tier 2 `control` grants on a root session.
   * Incremented whenever session grants are cleared or `turn/end` (`aborted`) revokes control grants.
   * @param sessionId - Root session identity.
   * @returns Non-negative generation integer.
   */
  controlGeneration(sessionId: SessionId): number {
    return this.controlGenerations.get(sessionId) ?? 0
  }

  /**
   * Return the session-scoped `AbortSignal` that aborts immediately when `revokeSession` or `dispose` runs.
   * @param sessionId - Root session identity.
   * @returns Live `AbortSignal` bound to the session's active observation/control lifecycle.
   */
  getSessionSignal(sessionId: SessionId): AbortSignal {
    if (this.lifetime.signal.aborted) {
      return this.lifetime.signal
    }
    let ctrl = this.sessionAborts.get(sessionId)
    if (ctrl === undefined || ctrl.signal.aborted) {
      ctrl = new AbortController()
      this.sessionAborts.set(sessionId, ctrl)
    }
    return ctrl.signal
  }

  /**
   * Return the control-scoped `AbortSignal` that aborts immediately on `revokeControlSession`, `revokeSession`, or `dispose`.
   * @param sessionId - Root session identity.
   * @returns Live `AbortSignal` bound to the session's active Tier 2 control lifecycle.
   */
  getControlSignal(sessionId: SessionId): AbortSignal {
    if (this.lifetime.signal.aborted) {
      return this.lifetime.signal
    }
    let ctrl = this.controlAborts.get(sessionId)
    if (ctrl === undefined || ctrl.signal.aborted) {
      ctrl = new AbortController()
      this.controlAborts.set(sessionId, ctrl)
    }
    return ctrl.signal
  }

  /**
   * Authorize one `observe` or `control` operation for a live root Agent and target.
   * @param agent - Calling Agent (must be a live root Agent).
   * @param tier - Required consent tier (`'observe'` or `'control'`).
   * @param rawTarget - Optional target window/application or `'screen'`.
   * @param signal - Calling tool cancellation signal.
   * @returns Normalized target descriptor once consent is verified or granted.
   */
  async authorize(
    agent: Agent,
    tier: ConsentTier,
    rawTarget: string | undefined,
    signal: AbortSignal,
  ): Promise<NormalizedObservationTarget> {
    assertLiveRootAgent(this.ctx, agent)
    const target = normalizeObservationTarget(rawTarget)
    const screen = parseScreenScope(target.label)
    if (tier === 'control' && screen !== undefined && screen.kind !== 'primary') {
      throw new ObservationError('INVALID_ACTION', 'observation: 全部屏幕和编号屏幕仅支持只读观察')
    }
    const signals = tier === 'control'
      ? [this.lifetime.signal, this.getSessionSignal(agent.session.id), this.getControlSignal(agent.session.id), signal]
      : [this.lifetime.signal, this.getSessionSignal(agent.session.id), signal]
    const combined = AbortSignal.any(signals)
    combined.throwIfAborted()

    const queueKey = `${agent.session.id}:${tier}:${target.key}`
    await this.runSerially(queueKey, async () => {
      combined.throwIfAborted()
      assertLiveRootAgent(this.ctx, agent)
      const grants = tier === 'observe' ? this.observeGrants : this.controlGrants
      if (grants.get(agent.session.id)?.has(target.key) === true) return

      const questions = this.ctx.get('userQuestions')
      if (questions === undefined) {
        throw new ObservationError(
          'CONSENT_UNAVAILABLE',
          'observation: 当前运行环境缺少用户问答服务（userQuestions），已默认拒绝访问',
        )
      }

      const questionId = tier === 'observe' ? 'avenlo-observe-consent' : 'avenlo-control-consent'
      const targetDesc = screen === undefined
        ? `目标窗口「${target.label}」`
        : screen.kind === 'primary'
          ? '主屏幕'
          : screen.kind === 'all'
            ? '全部屏幕'
            : `屏幕 ${String(screen.number)}`
      const questionItem = tier === 'observe'
        ? {
          id: questionId,
          question: `是否允许 Avenlo 只读观察${targetDesc}？`,
          detail: `范围：仅限读取可见窗口标题、界面摘要或截图（只读“眼睛”权限），绝不授予鼠标点击或键盘输入控制权。目标：${target.label}`,
          options: [
            { label: OBSERVE_ALLOW_SESSION_LABEL },
            { label: OBSERVE_ALLOW_ONCE_LABEL },
            { label: DENY_LABEL },
          ],
        }
        : {
          id: questionId,
          question: `警告：是否允许 Avenlo 对${targetDesc}执行键鼠控制操作？`,
          detail: `此操作属于高风险输入控制（点击、输入文本或按键），已有只读观察权限不会自动授权输入控制。目标：${target.label}`,
          options: [
            { label: CONTROL_ALLOW_ONCE_LABEL },
            { label: CONTROL_ALLOW_SESSION_LABEL },
            { label: DENY_LABEL },
          ],
        }

      let answerBatch: AskUserQuestionAnswer
      try {
        answerBatch = await questions.ask({
          agent,
          signal: combined,
          questions: [questionItem],
        })
      } catch (error: unknown) {
        if (error instanceof UserQuestionError) {
          if (error.code === 'DELEGATED_CALLER') {
            throw new ObservationError('SUBAGENT_DENIED', 'observation: 委托子任务无权发起桌面授权确认', { cause: error })
          }
          if (error.code === 'NO_PROVIDER') {
            throw new ObservationError('CONSENT_UNAVAILABLE', 'observation: 没有可用的用户问答接收端，已默认拒绝', { cause: error })
          }
          if (error.code === 'ASK_CANCELLED') {
            this.handleDenial(agent.session.id, tier, target)
          }
        }
        throw error
      }

      combined.throwIfAborted()
      const answer = answerBatch.answers.find(item => item.id === questionId)
      const chosen = answer !== undefined && !answer.custom?.trim() && answer.selected.length === 1
        ? answer.selected[0]
        : undefined

      if (tier === 'observe') {
        if (chosen === OBSERVE_ALLOW_SESSION_LABEL) {
          this.recordGrant(this.observeGrants, agent.session.id, target)
          this.notify(agent.session.id)
          this.emitConsentChanged(agent.session.id, 'observe-granted')
          return
        }
        if (chosen === OBSERVE_ALLOW_ONCE_LABEL) {
          this.emitConsentChanged(agent.session.id, 'observe-granted-once')
          return
        }
        this.handleDenial(agent.session.id, 'observe', target)
      } else {
        if (chosen === CONTROL_ALLOW_SESSION_LABEL) {
          this.recordGrant(this.controlGrants, agent.session.id, target)
          this.notify(agent.session.id)
          this.emitConsentChanged(agent.session.id, 'control-granted')
          return
        }
        if (chosen === CONTROL_ALLOW_ONCE_LABEL) {
          this.emitConsentChanged(agent.session.id, 'control-granted-once')
          return
        }
        this.handleDenial(agent.session.id, 'control', target)
      }
    })

    return target
  }

  /**
   * Track an active in-flight operation for a session so one-shot (`Allow once`) operations
   * also surface on the privacy capsule while running.
   * @param sessionId - Root session identity.
   * @param tier - Active consent tier.
   * @param targetLabel - Normalized target display label.
   * @returns Idempotent release function invoked when the operation finishes.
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
   * @param sessionId - Root session identity.
   * @param tier - Consent tier (`'observe'` or `'control'`).
   * @returns Sorted list of active target labels.
   */
  activeTargets(sessionId: SessionId, tier: ConsentTier): string[] {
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
   * Revoke all Tier 2 `control` grants and pending control prompts for a root session (e.g. on `turn/end` `aborted`),
   * while preserving read-only `observe` grants.
   * @param sessionId - Root session whose high-risk control grants are revoked.
   */
  revokeControlSession(sessionId: SessionId): void {
    this.bumpControlGeneration(sessionId)
    const ctrlAbort = this.controlAborts.get(sessionId)
    this.controlAborts.delete(sessionId)
    ctrlAbort?.abort(new ObservationError('CONTROL_DENIED', 'observation: 当前轮次已中止，临时控制授权已收回'))
    const hadControl = this.controlGrants.delete(sessionId)
    const hadLease = this.inFlightControl.delete(sessionId)
    if (hadControl || hadLease || ctrlAbort !== undefined) {
      this.notify(sessionId)
    }
    this.emitConsentChanged(sessionId, 'control-revoked')
  }

  /**
   * Immediately revoke all Tier 2 `control` grants and pending control prompts across every tracked session,
   * while preserving Tier 1 read-only `observe` grants.
   * @returns Distinct session identifiers whose `control` state was cleared.
   */
  revokeAllControlSessions(): readonly SessionId[] {
    const ids = new Set<SessionId>([
      ...this.controlGrants.keys(),
      ...this.inFlightControl.keys(),
      ...this.controlAborts.keys(),
    ])
    for (const id of ids) {
      this.revokeControlSession(id)
    }
    return [...ids]
  }

  /**
   * Revoke all `observe` and `control` grants owned by a root session, abort pending prompts, and notify state cleanup.
   * @param sessionId - Root session whose grants are cleared.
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
    this.inFlightObserve.delete(sessionId)
    this.inFlightControl.delete(sessionId)
    this.callbacks.onObserveCleared?.(sessionId)
    this.notify(sessionId)
    this.emitConsentChanged(sessionId, 'session-revoked')
  }

  /**
   * Immediately revoke all `observe` and `control` grants across every tracked root session
   * (including background sessions) and abort any in-flight permission prompts.
   * @returns Distinct session identifiers whose observation or control state was cleared.
   */
  revokeAllSessions(): readonly SessionId[] {
    const ids = new Set<SessionId>([
      ...this.observeGrants.keys(),
      ...this.controlGrants.keys(),
      ...this.inFlightObserve.keys(),
      ...this.inFlightControl.keys(),
      ...this.sessionAborts.keys(),
      ...this.controlAborts.keys(),
      ...this.listeners.keys(),
    ])
    for (const id of ids) {
      this.revokeSession(id)
    }
    return [...ids]
  }

  /**
   * Subscribe to consent or lease changes for a specific root session.
   * @param sessionId - Root session identity.
   * @param listener - Zero-arg notification callback.
   * @returns Unsubscribe disposer.
   */
  subscribe(sessionId: SessionId, listener: () => void): () => void {
    const set = this.listeners.get(sessionId) ?? new Set<() => void>()
    set.add(listener)
    this.listeners.set(sessionId, set)
    return () => {
      const current = this.listeners.get(sessionId)
      if (current === undefined) return
      current.delete(listener)
      if (current.size === 0) this.listeners.delete(sessionId)
    }
  }

  /**
   * Subscribe to consent or lease changes across any root session.
   * @param listener - Zero-arg notification callback.
   * @returns Unsubscribe disposer.
   */
  subscribeAny(listener: () => void): () => void {
    this.anyListeners.add(listener)
    return () => {
      this.anyListeners.delete(listener)
    }
  }

  /**
   * Notify subscribers of an external snapshot update on `sessionId`.
   * @param sessionId - Root session identity.
   */
  notify(sessionId: SessionId): void {
    this.callbacks.onStateChanged?.(sessionId)
    const set = this.listeners.get(sessionId)
    if (set !== undefined) {
      for (const listener of [...set]) {
        listener()
      }
    }
    for (const listener of [...this.anyListeners]) {
      listener()
    }
  }

  /**
   * Check whether a root session currently holds a saved session-level grant for the given tier and target.
   * @param sessionId - Root session identity.
   * @param tier - Consent tier (`'observe'` or `'control'`).
   * @param rawTarget - Target label or `'screen'`.
   * @returns Whether a session-scoped grant is active.
   */
  hasSessionGrant(sessionId: SessionId, tier: ConsentTier, rawTarget?: string): boolean {
    const target = normalizeObservationTarget(rawTarget)
    const grants = tier === 'observe' ? this.observeGrants : this.controlGrants
    return grants.get(sessionId)?.has(target.key) === true
  }

  /**
   * Abort pending consent prompts and clear all in-memory grants on plugin unload.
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
    this.inFlightObserve.clear()
    this.inFlightControl.clear()
    this.listeners.clear()
    this.anyListeners.clear()
    this.queues.clear()
  }

  private bumpControlGeneration(sessionId: SessionId): void {
    this.controlGenerations.set(sessionId, (this.controlGenerations.get(sessionId) ?? 0) + 1)
  }

  private emitConsentChanged(sessionId: SessionId, reason: string): void {
    emitObservationConsentChanged(this.ctx, {
      sessionId,
      controlGeneration: this.controlGeneration(sessionId),
      reason,
    })
  }

  private recordGrant(
    map: Map<SessionId, Map<string, string>>,
    sessionId: SessionId,
    target: NormalizedObservationTarget,
  ): void {
    const sessionMap = map.get(sessionId) ?? new Map<string, string>()
    sessionMap.set(target.key, target.label)
    map.set(sessionId, sessionMap)
  }

  private handleDenial(sessionId: SessionId, tier: ConsentTier, target: NormalizedObservationTarget): never {
    if (tier === 'observe') {
      const existing = this.observeGrants.get(sessionId)
      existing?.delete(target.key)
      if (existing === undefined || existing.size === 0) {
        this.observeGrants.delete(sessionId)
        this.callbacks.onObserveCleared?.(sessionId)
      }
      this.notify(sessionId)
      this.emitConsentChanged(sessionId, 'observe-denied')
      throw new ObservationError('OBSERVE_DENIED', `observation: 用户拒绝了对「${target.label}」的只读观察请求`)
    }
    const existingControl = this.controlGrants.get(sessionId)
    existingControl?.delete(target.key)
    if (existingControl?.size === 0) {
      this.controlGrants.delete(sessionId)
    }
    this.notify(sessionId)
    this.emitConsentChanged(sessionId, 'control-denied')
    throw new ObservationError('CONTROL_DENIED', `observation: 用户拒绝了对「${target.label}」的键鼠控制操作请求`)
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
