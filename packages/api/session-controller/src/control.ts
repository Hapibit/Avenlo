/** Live Session projection state with reconnect baselines. */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Deque } from '@deepseek-ai/dsh-deque'
import type {
  Session, SessionId, SessionSeqCursor,
} from '@deepseek-ai/dsh-session'
import type { ProjectionSnapshot } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-subagent'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type {
  SessionControlBaseline,
  SessionControlFrame,
  SessionProjectionBaseline,
  SessionProjectionValues,
} from './types.ts'

interface LivePlanProjectionShape {
  readonly active: boolean
  readonly pending: boolean
  readonly effectiveActive?: boolean
  readonly inheritedActive?: boolean
}

interface PlanModeServiceSeam {
  effectiveProjection?(agent: Agent, base?: LivePlanProjectionShape): LivePlanProjectionShape
  subscribe?(listener: () => void): () => void
}

interface PlanFrameWatermark {
  readonly seq: SessionSeqCursor
  readonly revision: number
  readonly value: LivePlanProjectionShape
}

const DEFAULT_CONTROL_COALESCE_THRESHOLD = 32
const DEFAULT_CONTROL_HIGH_WATER_MARK = 512

/** Options tuning backpressure and per-key coalescing on {@link SessionControlController} streams. */
export interface SessionControlOptions {
  /** Queue depth at or above which frames sharing a key coalesce in-place (default: 32). */
  readonly coalesceThreshold?: number
  /** Hard queue cap per control stream; oldest frames drop when distinct keys exceed it (default: 512). */
  readonly highWaterMark?: number
}

function isPlanProjectionShape(value: unknown): value is LivePlanProjectionShape {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.active === 'boolean' && typeof record.pending === 'boolean'
}

function planProjectionsEqual(a: LivePlanProjectionShape, b: LivePlanProjectionShape): boolean {
  return a.active === b.active
    && a.pending === b.pending
    && a.effectiveActive === b.effectiveActive
    && a.inheritedActive === b.inheritedActive
}

function normalizePlanProjection(plan: LivePlanProjectionShape): {
  active: boolean
  pending: boolean
  effectiveActive?: boolean
  inheritedActive?: boolean
} {
  return {
    active: plan.active,
    pending: plan.pending,
    ...(plan.effectiveActive === undefined ? {} : { effectiveActive: plan.effectiveActive }),
    ...(plan.inheritedActive === undefined ? {} : { inheritedActive: plan.inheritedActive }),
  }
}

function planProjectionToJson(plan: LivePlanProjectionShape): JsonValue {
  return normalizePlanProjection(plan)
}

function readPlanModeSeam(ctx: Context, agent?: Agent): PlanModeServiceSeam | undefined {
  const getter = ctx as { get(name: string): unknown }
  if (agent !== undefined) {
    const presets = getter.get('agentPresets') as { serviceFor?: (a: Agent, name: string) => unknown } | undefined
    if (typeof presets?.serviceFor === 'function') {
      const scoped = presets.serviceFor(agent, 'planMode')
      return typeof scoped === 'object' && scoped !== null ? scoped : undefined
    }
  }
  const candidate = getter.get('planMode')
  if (typeof candidate !== 'object' || candidate === null) return undefined
  return candidate
}

/**
 * Enrich a Session projection snapshot with live runtime-derived `plan` fields
 * (`effectiveActive` and `inheritedActive`) when a live Agent and `planMode`
 * service are bound, without mutating or appending synthetic child log events.
 *
 * @param ctx - Host context carrying optional `agents` and `planMode` services.
 * @param session - Live attached Session owning `snapshot`.
 * @param snapshot - Projection snapshot read from `sessionProjections`.
 * @returns Snapshot with runtime-enriched `plan` value when applicable.
 */
export function enrichLiveProjectionSnapshot(
  ctx: Context,
  session: Session,
  snapshot: ProjectionSnapshot,
): ProjectionSnapshot {
  const rawPlan = (snapshot.values as Readonly<Record<string, unknown>>).plan
  if (!isPlanProjectionShape(rawPlan)) return snapshot
  const agent = ctx.get('agents')?.get(session.id)
  const planMode = readPlanModeSeam(ctx, agent)
  if (agent === undefined || agent.session !== session || typeof planMode?.effectiveProjection !== 'function') {
    return snapshot
  }
  const enriched = planMode.effectiveProjection(agent, rawPlan)
  if (planProjectionsEqual(rawPlan, enriched)) return snapshot
  const values: ProjectionSnapshot['values'] & { plan?: ReturnType<typeof normalizePlanProjection> } = {
    ...snapshot.values,
    plan: normalizePlanProjection(enriched),
  }
  return {
    asOfSeq: snapshot.asOfSeq,
    values,
  }
}

/**
 * Read the number of actively progressing owned background subagents for a live
 * attached Session (`0` when cold, unowned, or all children settled/parked).
 *
 * @param ctx - Host context carrying optional `agents` and `subagents` services.
 * @param session - Live attached Session.
 * @returns Non-negative active subagent count.
 */
export function activeSubagentCountFor(ctx: Context, session: Session): number {
  const agent = ctx.get('agents')?.get(session.id)
  if (agent === undefined || agent.session !== session) return 0
  return ctx.get('subagents')?.activeDescendantCount(agent) ?? 0
}

/** Owns the Host-wide Session control stream. */
export class SessionControlController {
  private readonly streams = new Set<ControlQueue>()
  private readonly lastPlanFrames = new Map<SessionId, PlanFrameWatermark>()
  private readonly lastSubagentCounts = new Map<SessionId, number>()
  private readonly planSubscriptions = new Map<PlanModeServiceSeam, () => void>()
  private readonly queueOptions: { readonly coalesceThreshold: number; readonly highWaterMark: number }

  /**
   * @param ctx - Host context carrying live Agent and projection services.
   * @param options - Optional queue coalescing threshold and high-watermark tuning.
   */
  constructor(private readonly ctx: Context, options: SessionControlOptions = {}) {
    const coalesceThreshold = Math.max(1, Math.trunc(options.coalesceThreshold ?? DEFAULT_CONTROL_COALESCE_THRESHOLD))
    const highWaterMark = Math.max(coalesceThreshold, Math.trunc(options.highWaterMark ?? DEFAULT_CONTROL_HIGH_WATER_MARK))
    this.queueOptions = { coalesceThreshold, highWaterMark }
    this.ensurePlanSubscription()
    ctx.sessionProjections.onChanged((session, key, value, seq) => {
      this.ensurePlanSubscription()
      const keyName: string = key
      if (keyName === 'plan' && isPlanProjectionShape(value)) {
        const agent = this.ctx.get('agents')?.get(session.id)
        const planMode = readPlanModeSeam(this.ctx, agent)
        const effective = agent !== undefined && agent.session === session && typeof planMode?.effectiveProjection === 'function'
          ? planMode.effectiveProjection(agent, value)
          : value
        const prev = this.lastPlanFrames.get(session.id)
        const revision = prev !== undefined && prev.seq === seq ? prev.revision + 1 : 0
        this.lastPlanFrames.set(session.id, { seq, revision, value: effective })
        this.broadcast({
          type: 'projection',
          sessionId: session.id,
          key,
          value: planProjectionToJson(effective),
          seq,
          ...(revision > 0 ? { revision } : {}),
        })
        this.refreshDerivedPlanProjections(this.liveDescendantSessions(session))
        return
      }
      this.broadcast({
        type: 'projection',
        sessionId: session.id,
        key,
        value: value as JsonValue,
        seq,
      })
    })
    ctx.on('agent/created', ({ agent }) => {
      this.ensurePlanSubscription()
      this.refreshDerivedPlanProjections(this.lineageWithLiveDescendants(agent.session))
      this.refreshSubagentActivity(this.ancestorSessions(agent.session))
      return undefined
    })
    ctx.on('agent/disposed', ({ agent }) => {
      this.ensurePlanSubscription()
      this.refreshDerivedPlanProjections(this.lineageWithLiveDescendants(agent.session))
      this.refreshSubagentActivity(this.ancestorSessions(agent.session))
    })
    ctx.on('agent/status', ({ agent }) => {
      this.refreshSubagentActivity(this.ancestorSessions(agent.session))
    })
    ctx.on('subagent/start', (info) => {
      this.refreshSubagentActivity(this.targetsForSubagentEdge(info.id))
    }, { global: true })
    ctx.on('subagent/end', (info) => {
      this.refreshSubagentActivity(this.targetsForSubagentEdge(info.id))
    }, { global: true })
    ctx.on('session/event', (session, event) => {
      const eventType: string = event.type
      if (eventType === 'plan/mode' || eventType === 'command/done' || eventType === 'turn/end') {
        this.ensurePlanSubscription()
        this.refreshDerivedPlanProjections(this.lineageWithLiveDescendants(session))
      }
    }, { global: true })
    ctx.on('session/disposed', (session) => {
      this.lastPlanFrames.delete(session.id)
      if ((this.lastSubagentCounts.get(session.id) ?? 0) > 0) {
        this.lastSubagentCounts.delete(session.id)
        this.broadcast({
          type: 'subagent-activity',
          sessionId: session.id,
          activeSubagentCount: 0,
        })
      } else {
        this.lastSubagentCounts.delete(session.id)
      }
    })
    ctx.effect(() => () => {
      for (const dispose of this.planSubscriptions.values()) dispose()
      this.planSubscriptions.clear()
      for (const stream of this.streams) stream.end()
      this.streams.clear()
    }, 'session-controller.control')
  }

  /**
   * Open one generation of Host-wide live control state.
   * @param signal - Remote stream cancellation.
   * @returns one complete baseline followed by live replacement frames.
   */
  async *control(signal: AbortSignal): AsyncIterable<SessionControlFrame> {
    signal.throwIfAborted()
    this.ensurePlanSubscription()
    const queue = new ControlQueue(this.queueOptions)
    this.streams.add(queue)
    try {
      yield { type: 'baseline', value: this.baseline() }
      yield* queue.iterate(signal)
    } finally {
      this.streams.delete(queue)
      queue.end()
    }
  }

  private ensurePlanSubscription(): void {
    const activeSeams = new Set<PlanModeServiceSeam>()
    const rootSeam = readPlanModeSeam(this.ctx)
    if (rootSeam !== undefined) activeSeams.add(rootSeam)
    const agents = this.ctx.get('agents')?.list() ?? []
    for (const agent of agents) {
      const scoped = readPlanModeSeam(this.ctx, agent)
      if (scoped !== undefined) activeSeams.add(scoped)
    }
    for (const [seam, dispose] of [...this.planSubscriptions.entries()]) {
      if (!activeSeams.has(seam)) {
        dispose()
        this.planSubscriptions.delete(seam)
      }
    }
    for (const seam of activeSeams) {
      if (this.planSubscriptions.has(seam) || typeof seam.subscribe !== 'function') continue
      this.planSubscriptions.set(seam, seam.subscribe(() => {
        this.refreshDerivedPlanProjections()
      }))
    }
  }

  /** Walk durable parentSession links upward to collect `[session, ...ancestors]`. */
  private ancestorSessions(start: Session): Session[] {
    const out: Session[] = []
    const visited = new Set<SessionId>()
    const sessions = this.ctx.get('sessions')
    let cur: Session | undefined = start
    while (cur !== undefined && !visited.has(cur.id)) {
      visited.add(cur.id)
      out.push(cur)
      const parentId: SessionId | undefined = cur.header.parentSession
      cur = parentId === undefined ? undefined : sessions?.get(parentId)
    }
    return out
  }

  /** Collect attached live descendant sessions owned by `root` (breadth-first over live agents). */
  private liveDescendantSessions(root: Session): Session[] {
    const agents = this.ctx.get('agents')
    if (agents === undefined) return []
    const live = agents.list()
    if (live.length === 0) return []
    const rootAgent = agents.get(root.id)
    const visitedIds = new Set<SessionId>([root.id])
    const queue: { readonly id: SessionId; readonly agent: Agent | undefined }[] = [{
      id: root.id,
      agent: rootAgent !== undefined && rootAgent.session === root ? rootAgent : undefined,
    }]
    const descendants: Session[] = []
    while (queue.length > 0) {
      const current = queue.shift()
      if (current === undefined) break
      for (const candidate of live) {
        if (visitedIds.has(candidate.id)) continue
        const matchesParentHeader = candidate.session.header.parentSession === current.id
        const matchesOwner = current.agent !== undefined && agents.isOwnedBy(candidate.id, current.agent)
        if (matchesParentHeader || matchesOwner) {
          visitedIds.add(candidate.id)
          descendants.push(candidate.session)
          queue.push({ id: candidate.id, agent: candidate })
        }
      }
    }
    return descendants
  }

  /** Target `[session]` plus its live descendant sessions. */
  private lineageWithLiveDescendants(session: Session): Session[] {
    return [session, ...this.liveDescendantSessions(session)]
  }

  /** Resolve attached ancestor lineage for a child id, falling back to active-count candidates for external runs. */
  private targetsForSubagentEdge(childId: SessionId): Session[] | undefined {
    const childSession = this.ctx.get('sessions')?.get(childId)
    if (childSession !== undefined) {
      return this.ancestorSessions(childSession)
    }
    return undefined
  }

  /** Collect all sessions capable of holding live derived plan state without scanning unrelated cold sessions. */
  private defaultPlanRefreshTargets(): Session[] {
    const out = new Map<SessionId, Session>()
    const agents = this.ctx.get('agents')
    if (agents !== undefined) {
      for (const agent of agents.list()) out.set(agent.id, agent.session)
    }
    const sessions = this.ctx.get('sessions')
    if (sessions !== undefined) {
      for (const id of this.lastPlanFrames.keys()) {
        if (out.has(id)) continue
        const session = sessions.get(id)
        if (session !== undefined) out.set(id, session)
      }
    }
    return [...out.values()]
  }

  /** Collect all sessions capable of having non-zero or clearing subagent counts without scanning cold sessions. */
  private defaultSubagentRefreshTargets(): Session[] {
    const out = new Map<SessionId, Session>()
    const agents = this.ctx.get('agents')
    if (agents !== undefined) {
      for (const agent of agents.list()) out.set(agent.id, agent.session)
    }
    const sessions = this.ctx.get('sessions')
    if (sessions !== undefined) {
      for (const id of this.lastSubagentCounts.keys()) {
        if (out.has(id)) continue
        const session = sessions.get(id)
        if (session !== undefined) out.set(id, session)
      }
    }
    return [...out.values()]
  }

  private refreshDerivedPlanProjections(targets?: readonly Session[]): void {
    if (this.streams.size === 0) return
    const sessions = targets ?? this.defaultPlanRefreshTargets()
    for (const session of sessions) {
      const baseSnapshot = this.ctx.sessionProjections.cachedSnapshot(session)
        ?? (session.firstLiveSeq === 0 || session.header.origin === 'subagent'
          ? this.ctx.sessionProjections.snapshot(session)
          : undefined)
      if (baseSnapshot === undefined) continue
      const snapshot = enrichLiveProjectionSnapshot(
        this.ctx,
        session,
        baseSnapshot,
      )
      const plan = (snapshot.values as Readonly<Record<string, unknown>>).plan
      if (!isPlanProjectionShape(plan)) continue
      const prev = this.lastPlanFrames.get(session.id)
      if (prev !== undefined && prev.seq === snapshot.asOfSeq && planProjectionsEqual(prev.value, plan)) {
        continue
      }
      const revision = prev !== undefined && prev.seq === snapshot.asOfSeq ? prev.revision + 1 : 0
      this.lastPlanFrames.set(session.id, { seq: snapshot.asOfSeq, revision, value: plan })
      this.broadcast({
        type: 'projection',
        sessionId: session.id,
        key: 'plan',
        value: planProjectionToJson(plan),
        seq: snapshot.asOfSeq,
        ...(revision > 0 ? { revision } : {}),
      })
    }
  }

  private refreshSubagentActivity(targets?: readonly Session[]): void {
    if (this.streams.size === 0) return
    if (this.ctx.get('subagents') === undefined) return
    const sessions = targets ?? this.defaultSubagentRefreshTargets()
    for (const session of sessions) {
      const nextCount = activeSubagentCountFor(this.ctx, session)
      const prevCount = this.lastSubagentCounts.get(session.id) ?? 0
      if (nextCount === prevCount) continue
      if (nextCount > 0) this.lastSubagentCounts.set(session.id, nextCount)
      else this.lastSubagentCounts.delete(session.id)
      this.broadcast({
        type: 'subagent-activity',
        sessionId: session.id,
        activeSubagentCount: nextCount,
      })
    }
  }

  private baseline(): SessionControlBaseline {
    const sessions = this.ctx.sessions.list()
    const activeSubagentCounts = this.subagentBaseline(sessions)
    return {
      projections: this.projectionBaseline(sessions),
      ...(activeSubagentCounts === undefined ? {} : { activeSubagentCounts }),
    }
  }

  private projectionBaseline(
    sessions: readonly Session[],
  ): Readonly<Record<SessionId, SessionProjectionBaseline>> {
    const blocks = Object.create(null) as Record<SessionId, SessionProjectionBaseline>
    const agents = this.ctx.get('agents')
    for (const session of sessions) {
      const snapshot = enrichLiveProjectionSnapshot(
        this.ctx,
        session,
        this.ctx.sessionProjections.snapshot(session),
      )
      const plan = (snapshot.values as Readonly<Record<string, unknown>>).plan
      const hasLiveAgent = agents?.get(session.id)?.session === session
      if (
        isPlanProjectionShape(plan)
        && !this.lastPlanFrames.has(session.id)
        && (hasLiveAgent || plan.effectiveActive === true || plan.inheritedActive === true)
      ) {
        this.lastPlanFrames.set(session.id, { seq: snapshot.asOfSeq, revision: 0, value: plan })
      }
      blocks[session.id] = {
        asOfSeq: snapshot.asOfSeq,
        // Every projection definition validates its value before snapshot publication.
        values: snapshot.values as SessionProjectionValues,
      }
    }
    return blocks
  }

  private subagentBaseline(
    sessions: readonly Session[],
  ): Readonly<Record<SessionId, number>> | undefined {
    const counts = Object.create(null) as Record<SessionId, number>
    let hasPositive = false
    for (const session of sessions) {
      const count = activeSubagentCountFor(this.ctx, session)
      if (count > 0) {
        counts[session.id] = count
        this.lastSubagentCounts.set(session.id, count)
        hasPositive = true
      } else {
        this.lastSubagentCounts.delete(session.id)
      }
    }
    return hasPositive ? counts : undefined
  }

  private broadcast(frame: SessionControlFrame): void {
    for (const stream of this.streams) stream.push(frame)
  }
}

interface QueuedControlSlot {
  frame: SessionControlFrame
  readonly coalesceKey: string
}

function controlFrameCoalesceKey(frame: SessionControlFrame): string {
  switch (frame.type) {
    case 'projection':
      return `p\u0000${frame.sessionId}\u0000${frame.key}`
    case 'subagent-activity':
      return `s\u0000${frame.sessionId}`
    case 'baseline':
      return 'b'
  }
}

function shouldSupersedeControlFrame(prev: SessionControlFrame, next: SessionControlFrame): boolean {
  if (prev.type === 'projection' && next.type === 'projection') {
    if (next.seq > prev.seq) return true
    if (next.seq < prev.seq) return false
    return (next.revision ?? 0) >= (prev.revision ?? 0)
  }
  return true
}

class ControlQueue {
  private readonly buffer = new Deque<QueuedControlSlot>()
  private readonly latestSlots = new Map<string, QueuedControlSlot>()
  private readonly coalesceThreshold: number
  private readonly highWaterMark: number
  private wake: (() => void) | undefined
  private done = false

  constructor(options: { readonly coalesceThreshold: number; readonly highWaterMark: number }) {
    this.coalesceThreshold = options.coalesceThreshold
    this.highWaterMark = options.highWaterMark
  }

  push(frame: SessionControlFrame): void {
    if (this.done) return
    const key = controlFrameCoalesceKey(frame)
    if (this.buffer.size >= this.coalesceThreshold) {
      const existing = this.latestSlots.get(key)
      if (existing !== undefined) {
        if (shouldSupersedeControlFrame(existing.frame, frame)) {
          existing.frame = frame
        }
        return
      }
    }
    while (this.buffer.size >= this.highWaterMark) {
      const dropped = this.buffer.popFront()
      if (dropped === undefined) break
      if (this.latestSlots.get(dropped.coalesceKey) === dropped) {
        this.latestSlots.delete(dropped.coalesceKey)
      }
    }
    const slot: QueuedControlSlot = { frame, coalesceKey: key }
    this.buffer.pushBack(slot)
    this.latestSlots.set(key, slot)
    const wake = this.wake
    this.wake = undefined
    wake?.()
  }

  end(): void {
    if (this.done) return
    this.done = true
    const wake = this.wake
    this.wake = undefined
    wake?.()
  }

  private dequeue(): SessionControlFrame | undefined {
    const slot = this.buffer.popFront()
    if (slot === undefined) return undefined
    if (this.latestSlots.get(slot.coalesceKey) === slot) {
      this.latestSlots.delete(slot.coalesceKey)
    }
    return slot.frame
  }

  async *iterate(signal: AbortSignal): AsyncIterable<SessionControlFrame> {
    const onAbort = (): void => { this.end() }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      while (!this.done && !signal.aborted) {
        const frame = this.dequeue()
        if (frame !== undefined) {
          yield frame
          continue
        }
        await new Promise<void>((resolve) => { this.wake = resolve })
      }
      while (this.buffer.size > 0 && !signal.aborted) {
        const frame = this.dequeue()
        if (frame !== undefined) yield frame
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.end()
    }
  }
}
