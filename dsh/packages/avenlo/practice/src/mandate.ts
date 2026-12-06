/**
 * Cross-domain `PolicyRevision` tracking and three-stage subagent `TaskMandate`
 * monotonic tool guard (`initial`, `dispatch`, `output`) for `@deepseek-ai/dsh-avenlo-practice`.
 *
 * All cross-domain signals are consumed via read-only Cordis events without
 * touching other plugins' `pluginState` domains.
 *
 * @module @deepseek-ai/dsh-avenlo-practice/mandate
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ToolGuard } from '@deepseek-ai/dsh-tools'
import { recordSubagentLineage, resolveOwningRootLineage } from './tools.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Broadcast after a root Session's practice boundary (`protect`, `relax`, `grantAllowPath`, or `clear`) commits.
     * @param payload - Read-only root Session identity whose practice boundary changed.
     * @mode emit
     */
    'avenlo/practice-boundary-changed'(payload: { readonly sessionId: string }): void
    /**
     * Broadcast when a Session's computer-observation consent changes.
     * @param payload - Read-only observation consent metadata.
     * @mode emit
     */
    'avenlo/observation-consent-changed'(payload: {
      readonly sessionId: string
      readonly controlGeneration: number
      readonly reason: string
    }): void
    /**
     * Broadcast when workspace or global knowledge-base revision advances.
     * @param payload - Read-only knowledge revision metadata.
     * @mode emit
     */
    'avenlo/knowledge-revision-changed'(payload: {
      readonly workspaceId?: string
      readonly libraryId?: string
      readonly reason: string
    }): void
    /**
     * Broadcast global panic silence so active subagent mandates recheck immediately.
     * @param silent - Effective global panic silence flag.
     * @mode emit
     */
    'avenlo/panic-silent'(silent: boolean): void
    /**
     * Broadcast explicit companion silence toggle changes committed by the owner.
     * @param silent - Effective explicit silence flag.
     * @mode emit
     */
    'avenlo/silent-changed'(silent: boolean): void
  }
}

/** Policy domains tracked in a root Session's revision vector. */
export type PolicyRevisionDomain = 'practice' | 'observation' | 'knowledge' | 'silent'

/** Immutable 4-domain policy revision vector snapshotted for a root Session. */
export interface PolicyRevisionVector {
  /** Monotonic revision counter for the root Session's practice boundary. */
  readonly practice: number
  /** Monotonic revision counter for computer-observation consent. */
  readonly observation: number
  /** Monotonic revision counter for global/workspace knowledge-base changes. */
  readonly knowledge: number
  /** Monotonic revision counter for global silent / panic-silent toggles. */
  readonly silent: number
}

/** Immutable mandate issued when a subagent is created, binding it to the root Session's revision snapshot. */
export interface TaskMandate {
  /** Unique identifier of this issued subagent mandate. */
  readonly mandateId: string
  /** Owning root Session identifier that governs this subagent. */
  readonly rootSessionId: SessionId
  /** Frozen 4-domain revision vector observed at subagent creation time. */
  readonly revisionSnapshot: PolicyRevisionVector
  /** ISO-8601 UTC timestamp when this mandate was issued. */
  readonly createdAt: string
}

/** Structured escalation payload matching `AttentionGateService.raiseEscalation` (`AttentionEscalationInput`). */
export interface AttentionGateEscalationRecord {
  readonly id?: string
  readonly sessionId: string
  readonly kind: 'mandate-stale'
  readonly dedupeKey: string
  readonly title: string
  readonly detail: string
  readonly severity: 'info' | 'warning' | 'critical'
  readonly createdAt: number
  readonly metadata: {
    readonly source: 'avenlo-practice'
    readonly subagentSessionId: string
    readonly mandateId: string
    readonly toolName: string
    readonly staleDomains: readonly PolicyRevisionDomain[]
  }
}

/** Optional Host attention-gate service shape probed without a hard dependency. */
export interface OptionalAttentionGateService {
  raiseEscalation?(item: AttentionGateEscalationRecord): unknown
}

const DOMAIN_LABELS_ZH: Readonly<Record<PolicyRevisionDomain, string>> = {
  practice: '实践边界 (practice)',
  observation: '屏幕观察授权 (observation)',
  knowledge: '知识库修订 (knowledge)',
  silent: '静默/防社死状态 (silent)',
}

const OBSERVE_TOOL_PREFIX = 'avenlo_observe_'
const KNOWLEDGE_TOOL_PREFIX = 'avenlo_kb_'

function normalizeSessionKey(sessionId: string | undefined): string | undefined {
  if (typeof sessionId !== 'string') return undefined
  const trimmed = sessionId.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Tracks monotonic 4-domain `PolicyRevisionVector` counters indexed by `rootSessionId`
 * (plus global `knowledge`, `silent`, and global-fallback `observation` revisions)
 * strictly from read-only Cordis events.
 */
export class PolicyRevisionTracker {
  private readonly practiceRevisions = new Map<string, number>()
  private readonly observationRevisions = new Map<string, number>()
  private readonly issuedMandateSessions = new Set<string>()
  private readonly disposedMandateSessions = new Set<string>()
  private globalObservationRevision = 0
  private globalKnowledgeRevision = 0
  private globalSilentRevision = 0

  /**
   * Mark `rootSessionId` as having issued a subagent TaskMandate so disposal keeps its vector stale.
   * @param rootSessionId - Governing root Session identifier.
   */
  noteMandateIssued(rootSessionId: SessionId | string): void {
    const key = normalizeSessionKey(rootSessionId)
    if (key !== undefined) this.issuedMandateSessions.add(key)
  }

  /**
   * Increment the `practice` revision counter for `sessionId`.
   * @param sessionId - Root Session whose practice boundary committed a change.
   * @returns Updated `practice` revision for `sessionId` (or `0` when `sessionId` is empty).
   */
  bumpPractice(sessionId: string | undefined): number {
    const key = normalizeSessionKey(sessionId)
    if (key === undefined) return 0
    const next = (this.practiceRevisions.get(key) ?? 0) + 1
    this.practiceRevisions.set(key, next)
    return next
  }

  /**
   * Increment the `observation` revision counter for `sessionId`, or globally when omitted.
   * @param sessionId - Optional root Session whose observation consent changed.
   * @returns Updated effective `observation` revision.
   */
  bumpObservation(sessionId?: string): number {
    const key = normalizeSessionKey(sessionId)
    if (key === undefined) {
      this.globalObservationRevision += 1
      return this.globalObservationRevision
    }
    const next = (this.observationRevisions.get(key) ?? 0) + 1
    this.observationRevisions.set(key, next)
    return next + this.globalObservationRevision
  }

  /**
   * Increment the global/workspace `knowledge` revision counter.
   * @returns Updated `knowledge` revision.
   */
  bumpKnowledge(): number {
    this.globalKnowledgeRevision += 1
    return this.globalKnowledgeRevision
  }

  /**
   * Increment the global `silent` revision counter.
   * @returns Updated `silent` revision.
   */
  bumpSilent(): number {
    this.globalSilentRevision += 1
    return this.globalSilentRevision
  }

  /**
   * Release per-session revision entries when a root Session is disposed.
   * @param sessionId - Disposed root Session identifier.
   */
  deleteSession(sessionId: string | undefined): void {
    const key = normalizeSessionKey(sessionId)
    if (key === undefined) return
    this.practiceRevisions.delete(key)
    this.observationRevisions.delete(key)
    if (this.issuedMandateSessions.delete(key)) {
      this.disposedMandateSessions.add(key)
      if (this.disposedMandateSessions.size > 4096) {
        const oldest = this.disposedMandateSessions.values().next().value
        if (oldest !== undefined) this.disposedMandateSessions.delete(oldest)
      }
    }
  }

  /**
   * Clear disposed-session tombstone when a historical root Session is reopened.
   * @param sessionId - Reopened root Session identifier.
   */
  reopenSession(sessionId: string | undefined): void {
    const key = normalizeSessionKey(sessionId)
    if (key !== undefined) {
      this.disposedMandateSessions.delete(key)
    }
  }

  /**
   * Read an immutable 4-domain `PolicyRevisionVector` snapshot for `rootSessionId`.
   * @param rootSessionId - Governing root Session identifier.
   * @returns Frozen revision vector for the root Session.
   */
  snapshot(rootSessionId: SessionId | string): PolicyRevisionVector {
    const key = String(rootSessionId)
    if (this.disposedMandateSessions.has(key)) {
      return Object.freeze({
        practice: Number.MAX_SAFE_INTEGER,
        observation: Number.MAX_SAFE_INTEGER,
        knowledge: Number.MAX_SAFE_INTEGER,
        silent: Number.MAX_SAFE_INTEGER,
      })
    }
    return Object.freeze({
      practice: this.practiceRevisions.get(key) ?? 0,
      observation: (this.observationRevisions.get(key) ?? 0) + this.globalObservationRevision,
      knowledge: this.globalKnowledgeRevision,
      silent: this.globalSilentRevision,
    })
  }

  /**
   * Bind read-only Cordis event listeners on `ctx` to advance revision counters safely.
   * @param ctx - Host plugin fiber context.
   * @returns Disposer detaching all registered listeners.
   */
  bindEvents(ctx: Context): () => void {
    const disposers: Array<() => void> = [
      ctx.on('avenlo/practice-boundary-changed', (payload) => {
        this.bumpPractice(payload.sessionId)
      }, { global: true }),
      ctx.on('avenlo/observation-consent-changed', (payload) => {
        this.bumpObservation(payload.sessionId)
      }, { global: true }),
      ctx.on('avenlo/knowledge-revision-changed', () => {
        this.bumpKnowledge()
      }, { global: true }),
      ctx.on('avenlo/panic-silent', () => {
        this.bumpSilent()
      }, { global: true }),
      ctx.on('avenlo/silent-changed', () => {
        this.bumpSilent()
      }, { global: true }),
    ]
    return () => {
      for (const dispose of disposers) {
        dispose()
      }
    }
  }

  /** Clear all tracked revision counters on plugin unload. */
  dispose(): void {
    this.practiceRevisions.clear()
    this.observationRevisions.clear()
    this.issuedMandateSessions.clear()
    this.disposedMandateSessions.clear()
    this.globalObservationRevision = 0
    this.globalKnowledgeRevision = 0
    this.globalSilentRevision = 0
  }
}

/**
 * Issues and stores immutable `TaskMandate` records for subagent Sessions.
 */
export class TaskMandateRegistry {
  private readonly mandates = new Map<SessionId, TaskMandate>()

  /**
   * Construct a subagent mandate registry.
   * @param ctx - Host plugin context used to resolve owning root Sessions.
   * @param revisions - Cross-domain policy revision tracker.
   */
  constructor(
    private readonly ctx: Context,
    private readonly revisions: PolicyRevisionTracker,
  ) {}

  /**
   * Issue and store an immutable `TaskMandate` when `agent` is a subagent (`origin === 'subagent'`).
   * @param agent - Newly created or discovered Agent.
   * @returns Issued `TaskMandate`, or `undefined` when `agent` is not a subagent.
   */
  issueForSubagent(agent: Agent): TaskMandate | undefined {
    if (agent.session.header.origin !== 'subagent') return undefined
    recordSubagentLineage(this.ctx, agent.session)
    const lineage = resolveOwningRootLineage(this.ctx, agent)
    if (!lineage.verified) return undefined
    const rootSessionId = lineage.rootSessionId
    this.revisions.noteMandateIssued(rootSessionId)
    const mandate: TaskMandate = Object.freeze({
      mandateId: randomUUID(),
      rootSessionId,
      revisionSnapshot: this.revisions.snapshot(rootSessionId),
      createdAt: new Date().toISOString(),
    })
    this.mandates.set(agent.session.id, mandate)
    return mandate
  }

  /**
   * Look up the immutable `TaskMandate` bound to `subagentSessionId`.
   * @param subagentSessionId - Subagent Session identifier.
   * @returns Stored `TaskMandate`, or `undefined` when not tracked.
   */
  get(subagentSessionId: SessionId): TaskMandate | undefined {
    return this.mandates.get(subagentSessionId)
  }

  /**
   * Remove the mandate entry for a disposed subagent Session.
   * @param subagentSessionId - Subagent Session identifier.
   */
  delete(subagentSessionId: SessionId): void {
    this.mandates.delete(subagentSessionId)
  }

  /** Clear all stored subagent mandates on plugin unload. */
  clear(): void {
    this.mandates.clear()
  }
}

/**
 * Determine which policy domains relevant to `toolName` have advanced beyond `mandate.revisionSnapshot`.
 * Always checks `practice` and `silent`; checks `observation` for `avenlo_observe_*` tools
 * and `knowledge` for `avenlo_kb_*` tools.
 * @param toolName - Invoked tool name.
 * @param mandate - Immutable mandate issued to the calling subagent.
 * @param current - Current 4-domain revision vector of `mandate.rootSessionId`.
 * @returns Ordered list of stale policy domains (empty when the mandate is still valid).
 */
export function findStaleMandateDomains(
  toolName: string,
  mandate: TaskMandate,
  current: PolicyRevisionVector,
): PolicyRevisionDomain[] {
  const checked: PolicyRevisionDomain[] = ['practice', 'silent']
  if (toolName.startsWith(OBSERVE_TOOL_PREFIX)) {
    checked.push('observation')
  }
  if (toolName.startsWith(KNOWLEDGE_TOOL_PREFIX)) {
    checked.push('knowledge')
  }
  return checked.filter(domain => current[domain] > mandate.revisionSnapshot[domain])
}

function formatMandateDenialMessage(
  toolName: string,
  mandate: TaskMandate,
  staleDomains: readonly PolicyRevisionDomain[],
  locale?: 'zh' | 'en',
): string {
  const effectiveLocale = locale ?? (process.env.DSH_LOCALE?.toLowerCase().startsWith('en') ? 'en' : 'zh')
  if (effectiveLocale === 'en') {
    return `Subagent TaskMandate (${mandate.mandateId}) expired before executing "${toolName}" because `
      + `root policy domain(s) [${staleDomains.join(', ')}] changed after delegation. `
      + 'Please re-verify authorization in the main session and start a new delegated task.'
  }
  const labels = staleDomains.map(domain => DOMAIN_LABELS_ZH[domain]).join('、')
  return `子代理委托凭证 TaskMandate（${mandate.mandateId}）已过期，已阻断工具 "${toolName}"：`
    + `主会话策略域【${labels}】在委托后发生变更。请返回主会话重新核验授权后再重新发起委托。`
}

function formatMandateEscalationTitle(toolName: string, locale?: 'zh' | 'en'): string {
  const effectiveLocale = locale ?? (process.env.DSH_LOCALE?.toLowerCase().startsWith('en') ? 'en' : 'zh')
  if (effectiveLocale === 'en') {
    return `Subagent TaskMandate expired: blocked "${toolName}"`
  }
  return `子代理委托凭证已过期：已阻断工具 "${toolName}"`
}

function formatMissingMandateDenialMessage(
  toolName: string,
  subagentSessionId: SessionId,
  locale?: 'zh' | 'en',
): string {
  const effectiveLocale = locale ?? (process.env.DSH_LOCALE?.toLowerCase().startsWith('en') ? 'en' : 'zh')
  if (effectiveLocale === 'en') {
    return `Subagent session "${String(subagentSessionId)}" is missing a valid TaskMandate before executing "${toolName}". `
      + 'Please re-verify authorization in the main session and start a new delegated task.'
  }
  return `子代理会话（${String(subagentSessionId)}）缺少有效的委托凭证 TaskMandate，已阻断工具 "${toolName}"。`
    + '请返回主会话重新核验授权后再重新发起委托。'
}

function getOptionalService(ctx: object, serviceName: string): unknown {
  const getter: unknown = Reflect.get(ctx, 'get')
  if (typeof getter !== 'function') return undefined
  return Reflect.apply(getter, ctx, [serviceName])
}

function notifyAttentionGateEscalation(ctx: Context, record: AttentionGateEscalationRecord): void {
  try {
    const gate = getOptionalService(ctx, 'avenloAttentionGate')
    if (typeof gate !== 'object' || gate === null) return
    const service = gate as OptionalAttentionGateService
    if (typeof service.raiseEscalation !== 'function') return
    const result = service.raiseEscalation(record)
    if (result instanceof Promise) {
      void result.catch(() => undefined)
    }
  } catch {
    // Optional attention-gate escalation must never break monotonic guard denial.
  }
}

/**
 * Create the monotonic three-stage `ToolGuard` verifying that a calling subagent's
 * `TaskMandate` has not gone stale across `practice`, `silent`, `observation`, and `knowledge`.
 * Fails closed whenever a subagent lacks a valid `TaskMandate` or its owning root lineage cannot be verified.
 * Intended to be registered with `{ recheckAtDispatch: true, recheckBeforeOutput: true }`.
 * @param ctx - Host plugin context.
 * @param revisions - Cross-domain policy revision tracker.
 * @param mandates - Subagent `TaskMandate` registry.
 * @param locale - Optional guard denial message locale (`'zh'` default or `'en'`).
 * @returns Monotonic `ToolGuard` denying missing or stale subagent tool invocations while leaving root sessions untouched.
 */
export function createMandateToolGuard(
  ctx: Context,
  revisions: PolicyRevisionTracker,
  mandates: TaskMandateRegistry,
  locale?: 'zh' | 'en',
): ToolGuard {
  const reportedExecutions = new WeakSet<object>()
  return (exec) => {
    const caller = exec.agent
    if (caller === undefined || caller.session.header.origin !== 'subagent') {
      return undefined
    }
    const mandate = mandates.get(caller.session.id)
    if (mandate === undefined) {
      const reason = formatMissingMandateDenialMessage(exec.name, caller.session.id, locale)
      if (!reportedExecutions.has(exec)) {
        reportedExecutions.add(exec)
        const lineage = resolveOwningRootLineage(ctx, caller)
        notifyAttentionGateEscalation(ctx, {
          sessionId: String(lineage.rootSessionId),
          kind: 'mandate-stale',
          dedupeKey: `mandate-missing:${String(caller.session.id)}:${exec.name}`,
          title: formatMandateEscalationTitle(exec.name, locale),
          detail: reason,
          severity: 'warning',
          createdAt: Date.now(),
          metadata: {
            source: 'avenlo-practice',
            subagentSessionId: String(caller.session.id),
            mandateId: 'missing',
            toolName: exec.name,
            staleDomains: ['practice'],
          },
        })
      }
      return reason
    }
    const current = revisions.snapshot(mandate.rootSessionId)
    const staleDomains = findStaleMandateDomains(exec.name, mandate, current)
    if (staleDomains.length === 0) {
      return undefined
    }
    const reason = formatMandateDenialMessage(exec.name, mandate, staleDomains, locale)
    if (!reportedExecutions.has(exec)) {
      reportedExecutions.add(exec)
      notifyAttentionGateEscalation(ctx, {
        sessionId: String(mandate.rootSessionId),
        kind: 'mandate-stale',
        dedupeKey: `mandate:${mandate.mandateId}:${exec.name}`,
        title: formatMandateEscalationTitle(exec.name, locale),
        detail: reason,
        severity: 'warning',
        createdAt: Date.now(),
        metadata: {
          source: 'avenlo-practice',
          subagentSessionId: String(caller.session.id),
          mandateId: mandate.mandateId,
          toolName: exec.name,
          staleDomains,
        },
      })
    }
    return reason
  }
}
