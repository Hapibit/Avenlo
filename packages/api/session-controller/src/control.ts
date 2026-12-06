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

function readPlanModeSeam(ctx: Context): PlanModeServiceSeam | undefined {
  const getter = ctx as { get(name: string): unknown }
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
  const planMode = readPlanModeSeam(ctx)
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
  private boundPlanMode: PlanModeServiceSeam | undefined
  private disposePlanSubscription: (() => void) | undefined

  /** @param ctx - Host context carrying live Agent and projection services. */
  constructor(private readonly ctx: Context) {
    this.ensurePlanSubscription()
    ctx.sessionProjections.onChanged((session, key, value, seq) => {
      this.ensurePlanSubscription()
      const keyName: string = key
      if (keyName === 'plan' && isPlanProjectionShape(value)) {
        const agent = this.ctx.get('agents')?.get(session.id)
        const planMode = readPlanModeSeam(this.ctx)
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
        this.refreshDerivedPlanProjections()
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
    ctx.on('agent/created', () => {
      this.ensurePlanSubscription()
      this.refreshDerivedPlanProjections()
      this.refreshSubagentActivity()
      return undefined
    })
    ctx.on('agent/disposed', () => {
      this.ensurePlanSubscription()
      this.refreshDerivedPlanProjections()
      this.refreshSubagentActivity()
    })
    ctx.on('agent/status', () => {
      this.refreshSubagentActivity()
    })
    ctx.on('subagent/start', () => {
      this.refreshSubagentActivity()
    }, { global: true })
    ctx.on('subagent/end', () => {
      this.refreshSubagentActivity()
    }, { global: true })
    ctx.on('session/event', (_session, event) => {
      const eventType: string = event.type
      if (eventType === 'plan/mode' || eventType === 'command/done' || eventType === 'turn/end') {
        this.ensurePlanSubscription()
        this.refreshDerivedPlanProjections()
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
      this.disposePlanSubscription?.()
      this.disposePlanSubscription = undefined
      this.boundPlanMode = undefined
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
    const queue = new ControlQueue()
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
    const current = readPlanModeSeam(this.ctx)
    if (current === this.boundPlanMode) return
    this.disposePlanSubscription?.()
    this.disposePlanSubscription = undefined
    this.boundPlanMode = current
    if (typeof current?.subscribe === 'function') {
      this.disposePlanSubscription = current.subscribe(() => {
        this.refreshDerivedPlanProjections()
      })
    }
  }

  private refreshDerivedPlanProjections(): void {
    if (this.streams.size === 0) return
    const planMode = readPlanModeSeam(this.ctx)
    if (typeof planMode?.effectiveProjection !== 'function') return
    const sessions = this.ctx.get('sessions')?.list()
    if (sessions === undefined) return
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

  private refreshSubagentActivity(): void {
    if (this.streams.size === 0) return
    if (this.ctx.get('subagents') === undefined) return
    const sessions = this.ctx.get('sessions')?.list()
    if (sessions === undefined) return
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
    for (const session of sessions) {
      const snapshot = enrichLiveProjectionSnapshot(
        this.ctx,
        session,
        this.ctx.sessionProjections.snapshot(session),
      )
      const plan = (snapshot.values as Readonly<Record<string, unknown>>).plan
      if (isPlanProjectionShape(plan) && !this.lastPlanFrames.has(session.id)) {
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

class ControlQueue {
  private readonly buffer = new Deque<SessionControlFrame>()
  private wake: (() => void) | undefined
  private done = false

  push(frame: SessionControlFrame): void {
    if (this.done) return
    this.buffer.pushBack(frame)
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

  async *iterate(signal: AbortSignal): AsyncIterable<SessionControlFrame> {
    const onAbort = (): void => { this.end() }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      while (!this.done && !signal.aborted) {
        const frame = this.buffer.popFront()
        if (frame !== undefined) {
          yield frame
          continue
        }
        await new Promise<void>((resolve) => { this.wake = resolve })
      }
      while (this.buffer.size > 0 && !signal.aborted) yield this.buffer.popFront() as SessionControlFrame
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.end()
    }
  }
}
