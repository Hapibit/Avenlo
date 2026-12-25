/**
 * Cross-domain `PolicyRevision` tracking and three-stage subagent `TaskMandate`
 * monotonic tool guard (`initial`, `dispatch`, `output`) for `@deepseek-ai/dsh-avenlo-practice`.
 *
 * @module @deepseek-ai/dsh-avenlo-practice/mandate
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ToolGuard } from '@deepseek-ai/dsh-tools'
import { addBoundedSet } from './shared.ts'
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
     * Desktop observation or control consent changed.
     * @mode emit
     * @param payload - Session, current control generation and change reason.
     */
    'avenlo/observation-consent-changed'(payload: { readonly sessionId: string; readonly controlGeneration: number; readonly reason: string }): void
    /**
     * Broadcast when workspace or global knowledge-base revision advances.
     * @param payload - Read-only knowledge revision metadata.
     * @mode emit
     */
    'avenlo/knowledge-revision-changed'(payload: { readonly workspaceId?: string; readonly libraryId?: string; readonly reason: string }): void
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

export type PolicyRevisionDomain = 'practice' | 'observation' | 'knowledge' | 'silent'

export interface PolicyRevisionVector {
  readonly practice: number
  readonly observation: number
  readonly knowledge: number
  readonly silent: number
}

export interface TaskMandate {
  readonly mandateId: string
  readonly rootSessionId: SessionId
  readonly revisionSnapshot: PolicyRevisionVector
  readonly createdAt: string
}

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

export interface OptionalAttentionGateService {
  raiseEscalation?(item: AttentionGateEscalationRecord): unknown
}

const DOMAIN_LABELS_ZH: Readonly<Record<PolicyRevisionDomain, string>> = {
  practice: '实践边界 (practice)',
  observation: '屏幕观察授权 (observation)',
  knowledge: '知识库修订 (knowledge)',
  silent: '静默/防社死状态 (silent)',
}

const normalizeKey = (id: string | undefined): string | undefined => (typeof id === 'string' && id.trim().length > 0 ? id.trim() : undefined)
const isEn = (locale?: 'zh' | 'en'): boolean => (locale ?? (process.env.DSH_LOCALE?.toLowerCase().startsWith('en') ? 'en' : 'zh')) === 'en'

/** Tracks monotonic 4-domain `PolicyRevisionVector` counters indexed by `rootSessionId`. */
export class PolicyRevisionTracker {
  private readonly practiceRevisions = new Map<string, number>()
  private readonly observationRevisions = new Map<string, number>()
  private readonly issuedMandateSessions = new Set<string>()
  private readonly disposedMandateSessions = new Set<string>()
  private readonly mandateRevokers = new Set<WeakRef<{ revokeForRoot(rootSessionId: string): number }>>()
  private globalObservationRevision = 0
  private globalKnowledgeRevision = 0
  private globalSilentRevision = 0

  registerMandateRevoker(revoker: { revokeForRoot(rootSessionId: string): number }): void {
    this.mandateRevokers.add(new WeakRef(revoker))
  }

  noteMandateIssued(rootSessionId: SessionId | string): void {
    const key = normalizeKey(rootSessionId)
    if (key !== undefined) this.issuedMandateSessions.add(key)
  }

  private bumpMap(map: Map<string, number>, sessionId: string | undefined): number {
    const key = normalizeKey(sessionId)
    if (key === undefined) return 0
    const next = (map.get(key) ?? 0) + 1
    map.set(key, next)
    return next
  }

  bumpPractice(sessionId: string | undefined): number {
    return this.bumpMap(this.practiceRevisions, sessionId)
  }

  bumpObservation(sessionId?: string): number {
    const key = normalizeKey(sessionId)
    if (key === undefined) return (this.globalObservationRevision += 1)
    return this.bumpMap(this.observationRevisions, key) + this.globalObservationRevision
  }

  bumpKnowledge(): number { return (this.globalKnowledgeRevision += 1) }
  bumpSilent(): number { return (this.globalSilentRevision += 1) }

  deleteSession(sessionId: string | undefined): void {
    const key = normalizeKey(sessionId)
    if (key === undefined) return
    this.practiceRevisions.delete(key)
    this.observationRevisions.delete(key)
    for (const ref of this.mandateRevokers) {
      const target = ref.deref()
      if (target === undefined) this.mandateRevokers.delete(ref)
      else target.revokeForRoot(key)
    }
    if (this.issuedMandateSessions.delete(key)) addBoundedSet(this.disposedMandateSessions, 4096, key)
  }

  reopenSession(sessionId: string | undefined): void {
    const key = normalizeKey(sessionId)
    if (key !== undefined) this.disposedMandateSessions.delete(key)
  }

  isDisposed(sessionId: SessionId | string | undefined): boolean {
    const key = normalizeKey(sessionId === undefined ? undefined : String(sessionId))
    return key !== undefined && this.disposedMandateSessions.has(key)
  }

  snapshot(rootSessionId: SessionId | string): PolicyRevisionVector {
    const key = normalizeKey(String(rootSessionId))
    if (key !== undefined && this.disposedMandateSessions.has(key)) {
      return Object.freeze({
        practice: Number.MAX_SAFE_INTEGER,
        observation: Number.MAX_SAFE_INTEGER,
        knowledge: Number.MAX_SAFE_INTEGER,
        silent: Number.MAX_SAFE_INTEGER,
      })
    }
    return Object.freeze({
      practice: key === undefined ? 0 : (this.practiceRevisions.get(key) ?? 0),
      observation: (key === undefined ? 0 : (this.observationRevisions.get(key) ?? 0)) + this.globalObservationRevision,
      knowledge: this.globalKnowledgeRevision,
      silent: this.globalSilentRevision,
    })
  }

  bindEvents(ctx: Context): () => void {
    const disposers = [
      ctx.on('avenlo/practice-boundary-changed', (p) => { this.bumpPractice(p.sessionId) }, { global: true }),
      ctx.on('avenlo/observation-consent-changed', (p) => { this.bumpObservation(p.sessionId) }, { global: true }),
      ctx.on('avenlo/knowledge-revision-changed', () => { this.bumpKnowledge() }, { global: true }),
      ctx.on('avenlo/panic-silent', () => { this.bumpSilent() }, { global: true }),
      ctx.on('avenlo/silent-changed', () => { this.bumpSilent() }, { global: true }),
    ]
    return () => { for (const dispose of disposers) dispose() }
  }

  dispose(): void {
    this.practiceRevisions.clear()
    this.observationRevisions.clear()
    this.issuedMandateSessions.clear()
    this.disposedMandateSessions.clear()
    this.mandateRevokers.clear()
    this.globalObservationRevision = 0
    this.globalKnowledgeRevision = 0
    this.globalSilentRevision = 0
  }
}

/** Issues and stores immutable `TaskMandate` records for subagent Sessions. */
export class TaskMandateRegistry {
  private readonly mandates = new Map<SessionId, TaskMandate>()

  constructor(private readonly ctx: Context, private readonly revisions: PolicyRevisionTracker) {
    this.revisions.registerMandateRevoker(this)
  }

  issueForSubagent(agent: Agent): TaskMandate | undefined {
    if (agent.session.header.origin !== 'subagent') return undefined
    recordSubagentLineage(this.ctx, agent.session)
    const lineage = resolveOwningRootLineage(this.ctx, agent)
    if (!lineage.verified) return undefined
    const rootSessionId = lineage.rootSessionId
    if (this.revisions.isDisposed(rootSessionId)) return undefined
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

  get(subagentSessionId: SessionId): TaskMandate | undefined { return this.mandates.get(subagentSessionId) }
  delete(subagentSessionId: SessionId): void { this.mandates.delete(subagentSessionId) }
  /** Explicitly revoke and delete all subagent mandates owned by a disposed root session. */
  revokeForRoot(rootSessionId: SessionId | string): number {
    const key = normalizeKey(String(rootSessionId))
    if (key === undefined) return 0
    let removed = 0
    for (const [subagentSessionId, mandate] of this.mandates) {
      if (normalizeKey(String(mandate.rootSessionId)) === key) {
        this.mandates.delete(subagentSessionId)
        removed += 1
      }
    }
    return removed
  }
  clear(): void { this.mandates.clear() }
}

/** Determine which policy domains relevant to `toolName` have advanced beyond `mandate.revisionSnapshot`. */
export function findStaleMandateDomains(toolName: string, mandate: TaskMandate, current: PolicyRevisionVector): PolicyRevisionDomain[] {
  const checked: PolicyRevisionDomain[] = ['practice', 'silent']
  if (toolName.startsWith('avenlo_observe_') || toolName.startsWith('avenlo_browser_')) checked.push('observation')
  if (toolName.startsWith('avenlo_kb_')) checked.push('knowledge')
  return checked.filter(domain =>
    current[domain] >= Number.MAX_SAFE_INTEGER || current[domain] > mandate.revisionSnapshot[domain],
  )
}

interface ContextServiceReader {
  get(name: string): unknown
}

function isContextServiceReader(value: unknown): value is ContextServiceReader {
  return typeof value === 'object' && value !== null && 'get' in value && typeof value.get === 'function'
}

function isOptionalAttentionGateService(value: unknown): value is OptionalAttentionGateService {
  return typeof value === 'object' && value !== null && 'raiseEscalation' in value && typeof value.raiseEscalation === 'function'
}

function notifyAttentionGateEscalation(ctx: Context, record: AttentionGateEscalationRecord): void {
  const logger = Reflect.get(ctx, 'logger') as { debug?: (msg: string, ...args: unknown[]) => void } | undefined
  const logError = (scope: string, error: unknown): void => {
    logger?.debug?.('practice: optional attention-gate escalation %s (%s)', scope, error instanceof Error ? error.name : typeof error)
  }
  try {
    const rawCtx: unknown = ctx
    if (!isContextServiceReader(rawCtx)) return
    const gate: unknown = rawCtx.get('avenloAttentionArbiter') ?? rawCtx.get('avenloAttentionGate')
    if (!isOptionalAttentionGateService(gate)) return
    const result = gate.raiseEscalation?.(record)
    if (result instanceof Promise) void result.catch((error: unknown) => { logError('rejected', error) })
  } catch (error: unknown) {
    // Optional attention-gate escalation must never break monotonic guard denial.
    logError('threw', error)
  }
}

/** Create the monotonic three-stage `ToolGuard` verifying subagent `TaskMandate` freshness. */
export function createMandateToolGuard(
  ctx: Context, revisions: PolicyRevisionTracker, mandates: TaskMandateRegistry, locale?: 'zh' | 'en',
): ToolGuard {
  const reportedExecutions = new WeakSet<object>()
  const en = isEn(locale)
  const escalateOnce = (
    exec: object, sessionId: string, subagentSessionId: string, mandateId: string,
    toolName: string, detail: string, staleDomains: readonly PolicyRevisionDomain[], dedupeKey: string,
  ): string => {
    if (!reportedExecutions.has(exec)) {
      reportedExecutions.add(exec)
      notifyAttentionGateEscalation(ctx, {
        sessionId,
        kind: 'mandate-stale',
        dedupeKey,
        title: en ? `Subagent TaskMandate expired: blocked "${toolName}"` : `子代理委托凭证已过期：已阻断工具 "${toolName}"`,
        detail,
        severity: 'warning',
        createdAt: Date.now(),
        metadata: { source: 'avenlo-practice', subagentSessionId, mandateId, toolName, staleDomains },
      })
    }
    return detail
  }

  return (exec) => {
    const caller = exec.agent
    if (caller === undefined || caller.session.header.origin !== 'subagent') return undefined
    const mandate = mandates.get(caller.session.id)
    if (mandate === undefined) {
      const reason = en
        ? `Subagent session "${String(caller.session.id)}" is missing a valid TaskMandate before executing "${exec.name}". Please re-verify authorization in the main session and start a new delegated task.`
        : `子代理会话（${String(caller.session.id)}）缺少有效的委托凭证 TaskMandate，已阻断工具 "${exec.name}"。请返回主会话重新核验授权后再重新发起委托。`
      const lineage = resolveOwningRootLineage(ctx, caller)
      return escalateOnce(
        exec, String(lineage.rootSessionId), String(caller.session.id), 'missing',
        exec.name, reason, ['practice'], `mandate-missing:${String(caller.session.id)}:${exec.name}`,
      )
    }
    const staleDomains = findStaleMandateDomains(exec.name, mandate, revisions.snapshot(mandate.rootSessionId))
    if (staleDomains.length === 0) return undefined
    const reason = en
      ? `Subagent TaskMandate (${mandate.mandateId}) expired before executing "${exec.name}" because root policy domain(s) [${staleDomains.join(', ')}] changed after delegation. Please re-verify authorization in the main session and start a new delegated task.`
      : `子代理委托凭证 TaskMandate（${mandate.mandateId}）已过期，已阻断工具 "${exec.name}"：主会话策略域【${staleDomains.map(d => DOMAIN_LABELS_ZH[d]).join('、')}】在委托后发生变更。请返回主会话重新核验授权后再重新发起委托。`
    return escalateOnce(
      exec, String(mandate.rootSessionId), String(caller.session.id), mandate.mandateId,
      exec.name, reason, staleDomains, `mandate:${mandate.mandateId}:${exec.name}`,
    )
  }
}
