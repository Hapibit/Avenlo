/**
 * Same-session goal domain: event-sourced state, compare-and-set mutations,
 * and process-local continuation activation.
 * @module @deepseek-ai/dsh-goal
 */

import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import type { ZodType } from 'zod'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { freezeMessage } from '@deepseek-ai/dsh-llm'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionId, SessionLogOffset, UserMessage } from '@deepseek-ai/dsh-session'
import { TypertRemoteService, Remote } from '@deepseek-ai/dsh-typert-protocol'
import type { RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-api-gateway'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-jobs'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import {
  applyGoalEvent,
  goalChangeRef,
} from './fold.ts'
import type { GoalFoldState } from './fold.ts'
import {
  GOAL_CHANGE_VERSION,
  GoalError,
  GoalId,
} from './runtime.ts'
import type {
  CreateGoalRequest,
  CreateGoalResult,
  EditGoalRequest,
  GoalActivation,
  GoalBlockReason,
  GoalPhase,
  GoalProjection,
  GoalProjectionState,
  GoalRef,
  GoalSnapshot,
  GoalView,
} from './types.ts'
import type {
  GoalChangeMeta,
  GoalChanged,
  GoalClearChangeMeta,
  GoalDirectPromptChannel,
  GoalHostPromptChannel,
  GoalOpenTurn,
  GoalOperation,
  GoalSnapshotChangeMeta,
  GoalTurnProjectionState,
  GoalWebPromptAdmission,
  GoalWebPromptTicket,
} from './domain.ts'

// The pure payload outlet (./types.ts, ONE home of the `goal` projection-key
// declaration) re-exported onto the package root keeps the module edge in
// the emitted index.d.ts, so aggregate programs consuming the declarations
// still receive the SessionProjectionStateMap merge.
export type * from './types.ts'
export type * from './domain.ts'
export { GOAL_CHANGE_VERSION, GoalError, GoalId } from './runtime.ts'
export { decodeGoalChange, foldGoal, goalChangeRef } from './fold.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    goals: GoalService
  }
}

/** Wire payload schema of the `goal` projection (current goal or pre-create/cleared null). */
const goalProjectionSchema: ZodType<GoalProjection | null> = zod.union([
  zod.object({
    goal: zod.object({
      id: zod.string().min(1),
      revision: zod.number().int().positive(),
      objective: zod.string().min(1),
      phase: zod.union([zod.literal('active'), zod.literal('paused'), zod.literal('blocked'), zod.literal('complete')]),
      blockedReason: zod.object({ code: zod.string(), message: zod.string() }).optional(),
      maxGoalRounds: zod.number().int().positive(),
    }),
    roundsStarted: zod.number().int().nonnegative(),
    createdAt: zod.number(),
    updatedAt: zod.number(),
  }),
  zod.null(),
]) as ZodType<GoalProjection | null>

const goalProjectionStateSchema: ZodType<GoalProjectionState> = zod.object({
  current: goalProjectionSchema,
  seenGoalIds: zod.array(zod.custom<GoalProjectionState['seenGoalIds'][number]>(
    (value): value is GoalProjectionState['seenGoalIds'][number] => typeof value === 'string' && value.length > 0,
  )).refine(
    ids => new Set(ids).size === ids.length,
    { message: 'seen goal ids must be unique' },
  ),
  lastGoalChangeSeq: zod.custom<SessionSeq>(
    (value): value is SessionSeq => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
  ).nullable(),
  goalChangeCount: zod.number().int().nonnegative(),
  failure: zod.string().min(1).nullable(),
}).strict().superRefine((state, context) => {
  if ((state.lastGoalChangeSeq === null) !== (state.goalChangeCount === 0)) {
    context.addIssue({
      code: 'custom',
      message: 'lastGoalChangeSeq and goalChangeCount must agree on whether a goal change occurred',
    })
  }
  if (state.current === null) return
  if (state.goalChangeCount === 0) {
    context.addIssue({ code: 'custom', message: 'current goal requires at least one committed goal change' })
  }
  if (!state.seenGoalIds.includes(state.current.goal.id)) {
    context.addIssue({ code: 'custom', message: 'current goal id must be retained among seen goal ids' })
  }
  if (state.current.updatedAt < state.current.createdAt) {
    context.addIssue({ code: 'custom', message: 'current goal update cannot precede its creation' })
  }
  if (state.current.roundsStarted > state.current.goal.maxGoalRounds) {
    context.addIssue({ code: 'custom', message: 'current goal rounds cannot exceed its configured limit' })
  }
})

/** Build strict fold state from one checkpoint-safe projection state. */
function goalFoldState(state: GoalProjectionState): GoalFoldState {
  return {
    goal: state.current?.goal,
    roundsStarted: state.current?.roundsStarted ?? 0,
    createdAt: state.current?.createdAt,
    updatedAt: state.current?.updatedAt,
    lastRef: undefined,
    seenGoalIds: new Set(state.seenGoalIds),
  }
}

/** Convert strict fold state into checkpoint-safe projection state. */
function goalProjectionState(
  state: GoalFoldState,
  lastGoalChangeSeq: SessionSeq | null,
  goalChangeCount: number,
): GoalProjectionState {
  let current: GoalProjection | null = null
  if (state.goal !== undefined) {
    const { createdAt, updatedAt } = state
    if (createdAt === undefined || updatedAt === undefined) {
      throw new Error('current goal fold lacks timestamps')
    }
    current = {
      goal: state.goal,
      roundsStarted: state.roundsStarted,
      createdAt,
      updatedAt,
    }
  }
  return {
    current,
    seenGoalIds: [...state.seenGoalIds],
    lastGoalChangeSeq,
    goalChangeCount,
    failure: null,
  }
}

/**
 * Fold durable goal events through the strict replay rules without throwing
 * from the projection registry's event drive. The first invalid owned event
 * is retained in `failure`; host goal access rejects that state while the
 * client view remains at the last valid goal.
 * @param state - the projection covering all prior events.
 * @param event - the next committed session event.
 * @returns the next projection (same reference when the event is unrelated).
 */
export function applyGoalProjection(state: GoalProjectionState, event: SessionEvent): GoalProjectionState {
  if (state.failure !== null) return state
  if (event.type !== 'goal/change'
    && (event.type !== 'user/message' || event.data.source.kind !== 'goal')) return state
  const folded = goalFoldState(state)
  try {
    applyGoalEvent(folded, event)
    return goalProjectionState(
      folded,
      event.type === 'goal/change' ? event.seq : state.lastGoalChangeSeq,
      event.type === 'goal/change' ? state.goalChangeCount + 1 : state.goalChangeCount,
    )
  } catch (error: unknown) {
    /* v8 ignore next -- the strict goal fold throws Error instances. */
    const message = error instanceof Error ? error.message : String(error)
    return { ...state, failure: `goal replay failed at session event ${event.seq}: ${message}` }
  }
}

/** Strict host goal state with the existing cropped client value. */
export const goalProjectionDefinition = {
  key: 'goal',
  stateSchema: goalProjectionStateSchema,
  init: (): GoalProjectionState => ({
    current: null,
    seenGoalIds: [],
    lastGoalChangeSeq: null,
    goalChangeCount: 0,
    failure: null,
  }),
  apply: applyGoalProjection,
  wire: { viewSchema: goalProjectionSchema, view: state => state.current },
  stateVersion: 7,
} satisfies ProjectionDefinition<'goal', GoalProjectionState>

const goalOpenTurnMessageSchema = zod.object({
  seq: zod.number().int().nonnegative().transform(SessionSeq),
  message: zod.custom<UserMessage>(
    value => typeof value === 'object' && value !== null && !Array.isArray(value)
      && 'id' in value && typeof value.id === 'string' && value.id.length > 0
      && 'role' in value && value.role === 'user'
      && 'source' in value && typeof value.source === 'object' && value.source !== null,
  ),
}).strict()

const goalTurnProjectionStateSchema: ZodType<GoalTurnProjectionState> = zod.object({
  openTurns: zod.array(zod.object({
    turn: zod.number().int().nonnegative(),
    startSeq: zod.number().int().nonnegative().transform(SessionSeq),
    messages: zod.array(goalOpenTurnMessageSchema),
  }).strict()),
}).strict()

/**
 * Incrementally track currently open turns and their committed user messages
 * so prompt-admission checks never copy or rescan full session history.
 * @param state - previous open-turn projection state.
 * @param event - next committed session event.
 * @returns the next projection state (same reference when unrelated).
 */
export function applyGoalTurnProjection(state: GoalTurnProjectionState, event: SessionEvent): GoalTurnProjectionState {
  if (event.type === 'turn/start') {
    const remaining = state.openTurns.filter(entry => entry.turn !== event.data.turn)
    return {
      openTurns: [...remaining, { turn: event.data.turn, startSeq: event.seq, messages: [] }],
    }
  }
  if (event.type === 'user/message') {
    if (state.openTurns.length === 0) return state
    const entry = { seq: event.seq, message: event.data }
    return {
      openTurns: state.openTurns.map(turn => ({
        ...turn,
        messages: [...turn.messages, entry],
      })),
    }
  }
  if (event.type === 'turn/end') {
    if (!state.openTurns.some(entry => entry.turn === event.data.turn)) return state
    return {
      openTurns: state.openTurns.filter(entry => entry.turn !== event.data.turn),
    }
  }
  return state
}

/** Host-only incremental open-turn projection for O(1) prompt admission checks. */
export const goalTurnProjectionDefinition = {
  key: 'goalTurn',
  stateSchema: goalTurnProjectionStateSchema,
  init: (): GoalTurnProjectionState => ({ openTurns: [] }),
  apply: applyGoalTurnProjection,
  stateVersion: 1,
} satisfies ProjectionDefinition<'goalTurn', GoalTurnProjectionState>

/** Deployment defaults for goal creation. */
export interface Config {
  /** Total rounds used when a create request omits its own cap. */
  defaultMaxGoalRounds?: number
}

/** Resolved defaults. */
export interface ResolvedConfig {
  /** Validated positive safe-integer default round cap. */
  defaultMaxGoalRounds: number
}

/** Process-local activation state crossing the synchronous append boundary. */
interface GoalRuntimeState {
  activation: GoalActivation
  pendingActivation: {
    readonly offset: SessionLogOffset
    readonly activation: GoalActivation
  } | undefined
}

interface DirectPromptRecord {
  readonly channel: GoalDirectPromptChannel
  readonly requestId?: string
  readonly message: UserMessage
  readonly session: Session
  ref: GoalRef | null
  phase: GoalPhase | null
  goalChangeSeq: SessionSeq | undefined
  inserted: boolean
  committed: boolean
  claimedTurn: number | undefined
  restoring: boolean
}

interface GoalInputRecord {
  readonly order: number
  /** The exact producer-authenticated occurrence, when this input is work feedback. */
  feedback?: UserMessage
  readonly claimedTurn?: number
  committedFeedbackSeq?: SessionSeq
  awaitingFeedbackInsertion?: boolean
}

interface WorkFeedbackRecord {
  readonly message: UserMessage
  readonly session: Session
  /** A reentrant claim was authenticated before the original inserted notification. */
  insertionPending: boolean
  inserted: boolean
  committed: boolean
  claimedTurn: number | undefined
  restoring: boolean
}

interface GoalInputTracker {
  order: number
  untrustedVersion: number
  turn: number | undefined
  readonly pending: Map<MessageId, GoalInputRecord>
  readonly claimed: Map<MessageId, GoalInputRecord>
}

/** Validated create input with every deployment default materialized. */
interface ResolvedCreateGoal {
  readonly objective: string
  readonly maxGoalRounds: number
}

/** Validate a caller-visible positive safe-integer round cap. */
function resolveMaxGoalRounds(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new GoalError('maxGoalRounds must be a positive safe integer', 'GOAL_INVALID_MAX_ROUNDS')
  }
  return value
}

/** Validate and normalize an objective at the domain boundary. */
function resolveObjective(value: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new GoalError('goal objective must be a non-empty string', 'GOAL_INVALID_OBJECTIVE')
  }
  return value.trim()
}

/** Materialize deployment defaults and validate one create request. */
function resolveCreateGoal(request: CreateGoalRequest, defaultMaxGoalRounds: number): ResolvedCreateGoal {
  return {
    objective: resolveObjective(request.objective),
    maxGoalRounds: resolveMaxGoalRounds(request.maxGoalRounds ?? defaultMaxGoalRounds),
  }
}

/** Validate and detach one policy-owned blocker explanation. */
function resolveBlockReason(reason: unknown): GoalBlockReason {
  const record = typeof reason === 'object' && reason !== null && !Array.isArray(reason)
    ? reason as Record<string, unknown>
    : undefined
  const code = record?.['code']
  const message = record?.['message']
  if (typeof code !== 'string' || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(code)
    || typeof message !== 'string' || message.trim().length === 0) {
    throw new GoalError(
      'goal block reason requires a lower-kebab-case code and a non-empty message',
      'GOAL_INVALID_BLOCK_REASON',
    )
  }
  return { code, message: message.trim() }
}

/** Recognize the Loop-owned source from the merge-extensible source vocabulary. */
function isRuntimeContextSource(source: { readonly kind: string }): boolean {
  return source.kind === 'runtime-context'
}

/** Validate per-channel source constraints for non-browser local host prompts. */
function isValidHostPromptSource(channel: GoalHostPromptChannel, source: UserMessage['source']): boolean {
  if (source.kind !== 'user') return false
  if ('rpcId' in source || 'principal' in source) return false
  if (channel === 'voice') {
    return 'form' in source && source.form === 'voice-final'
      && 'callToken' in source && typeof source.callToken === 'string' && source.callToken.trim().length > 0
      && 'transcriptId' in source && typeof source.transcriptId === 'string' && source.transcriptId.trim().length > 0
  }
  return true
}

/** Runtime channel validation for untyped callers of host admission. */
function isGoalHostPromptChannel(value: string): value is GoalHostPromptChannel {
  return value === 'headless' || value === 'acp' || value === 'sdk' || value === 'voice'
}

/** Goal service (`ctx.goals`) backed exclusively by the owning session log. */
export class GoalService extends TypertRemoteService {
  static inject = ['agents', 'sessionProjections']

  static Config: z<Config> = z.object({
    defaultMaxGoalRounds: z.number().default(256),
  })

  private readonly resolved: ResolvedConfig
  private readonly runtimeStates = new WeakMap<Session, GoalRuntimeState>()
  private readonly directPrompts = new WeakMap<Agent, Map<MessageId, DirectPromptRecord>>()
  private readonly seenWorkFeedback = new WeakMap<Agent, Set<MessageId>>()
  private readonly workFeedback = new WeakMap<Agent, Map<MessageId, WorkFeedbackRecord>>()
  private readonly goalInputs = new WeakMap<Agent, GoalInputTracker>()
  private readonly webInvocations = new WeakSet<object>()
  private webAdmissionsActive = true

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'goals')
    this.resolved = {
      defaultMaxGoalRounds: resolveMaxGoalRounds(config.defaultMaxGoalRounds ?? 256),
    }
    ctx.effect(() => () => { this.webAdmissionsActive = false }, 'goal Web prompt admissions')
    ctx.on('agent/created', ({ agent }) => {
      this.setActivation(agent.session, 'disarmed')
    })
    ctx.on('agent/disposed', ({ agent }) => {
      this.directPrompts.delete(agent)
      this.workFeedback.delete(agent)
      this.seenWorkFeedback.delete(agent)
      this.goalInputs.delete(agent)
    })
    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      this.admitWorkFeedback(agent, message)
      const record = this.directPrompts.get(agent)?.get(message.id)
      const feedback = this.workFeedback.get(agent)?.get(message.id)
      const input = this.goalInputTracker(agent)
      const earlyClaim = input.claimed.get(message.id)
      if (feedback === undefined && earlyClaim?.awaitingFeedbackInsertion === true
        && earlyClaim.claimedTurn === input.turn && isDeepStrictEqual(earlyClaim.feedback, message)
        && this.producerOwnsWorkFeedback(agent, message)) {
        earlyClaim.awaitingFeedbackInsertion = false
        return
      }
      const webRestoring = record?.restoring === true
      const feedbackRestoring = feedback?.restoring === true
      const earlyInsertion = feedback?.insertionPending === true
      if (record !== undefined) {
        if (!isDeepStrictEqual(record.message, message)) {
          this.forgetDirectPrompt(agent, message.id, record)
        } else if (!record.inserted) {
          record.inserted = true
        } else if (record.restoring && this.isUnadmittedClaim(agent, record)) {
          record.restoring = false
          record.claimedTurn = undefined
        } else {
          this.forgetDirectPrompt(agent, message.id, record)
        }
      }
      if (feedback !== undefined) {
        if (!isDeepStrictEqual(feedback.message, message)) {
          this.forgetWorkFeedback(agent, message.id, feedback)
        } else if (feedback.insertionPending) {
          if (this.producerOwnsWorkFeedback(agent, message)) feedback.insertionPending = false
          else this.forgetWorkFeedback(agent, message.id, feedback)
        } else if (!feedback.inserted) {
          feedback.inserted = true
        } else if (feedback.restoring && this.isUnadmittedClaim(agent, feedback)) {
          feedback.restoring = false
          feedback.claimedTurn = undefined
        } else {
          this.forgetWorkFeedback(agent, message.id, feedback)
        }
      }
      if (earlyInsertion && earlyClaim?.awaitingFeedbackInsertion === true
        && earlyClaim.claimedTurn === input.turn && isDeepStrictEqual(earlyClaim.feedback, message)) {
        earlyClaim.awaitingFeedbackInsertion = false
        if (!this.isWorkFeedback(agent, message)) {
          delete earlyClaim.feedback
          input.untrustedVersion += 1
        }
        return
      }
      if (feedback !== undefined && earlyInsertion) this.forgetWorkFeedback(agent, message.id, feedback)
      const authenticFeedback = !earlyInsertion && this.isWorkFeedback(agent, message)
      const restored = (webRestoring && this.directPrompts.get(agent)?.get(message.id) === record)
        || (feedbackRestoring && this.workFeedback.get(agent)?.get(message.id) === feedback)
        ? input.claimed.get(message.id) : undefined
      input.pending.set(message.id, {
        order: restored?.order ?? ++input.order,
        ...authenticFeedback ? { feedback: freezeMessage(message) } : {},
      })
      if (!authenticFeedback && restored === undefined) input.untrustedVersion += 1
    })
    ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
      this.admitWorkFeedback(agent, message, true)
      const input = this.goalInputTracker(agent)
      if (input.turn !== turn) {
        input.turn = turn
        input.claimed.clear()
      }
      const pending = input.pending.get(message.id)
      input.pending.delete(message.id)
      const record = this.directPrompts.get(agent)?.get(message.id)
      if (record !== undefined) {
        if (!record.inserted || record.claimedTurn !== undefined || !isDeepStrictEqual(record.message, message)) {
          this.forgetDirectPrompt(agent, message.id, record)
        } else {
          record.claimedTurn = turn
        }
      }
      const feedback = this.workFeedback.get(agent)?.get(message.id)
      if (feedback !== undefined) {
        if (!feedback.inserted || feedback.claimedTurn !== undefined || !isDeepStrictEqual(feedback.message, message)) {
          this.forgetWorkFeedback(agent, message.id, feedback)
        } else {
          feedback.claimedTurn = turn
        }
      }
      const authenticFeedback = feedback?.claimedTurn === turn && this.isWorkFeedback(agent, message)
      input.claimed.set(message.id, {
        order: pending?.order ?? ++input.order,
        ...authenticFeedback ? {
          feedback: freezeMessage(message), claimedTurn: turn,
          awaitingFeedbackInsertion: feedback.insertionPending,
        } : {},
      })
      if (pending === undefined && !authenticFeedback) input.untrustedVersion += 1
    })
    ctx.on('agent/inbox/discarded', ({ agent, message }) => {
      this.goalInputs.get(agent)?.pending.delete(message.id)
      const record = this.directPrompts.get(agent)?.get(message.id)
      if (record !== undefined) this.forgetDirectPrompt(agent, message.id, record)
      const feedback = this.workFeedback.get(agent)?.get(message.id)
      if (feedback !== undefined) this.forgetWorkFeedback(agent, message.id, feedback)
    })
    ctx.sessionProjections.register(goalProjectionDefinition)
    ctx.sessionProjections.register(goalTurnProjectionDefinition)
    ctx.on('session/event', (session, event) => {
      if (event.type === 'user/message') {
        const agent = this.ctx.agents.get(session.id)
        const feedback = agent === undefined ? undefined : this.workFeedback.get(agent)?.get(event.data.id)
        if (agent?.session === session && feedback !== undefined) {
          const input = this.goalInputs.get(agent)
          const claim = input?.claimed.get(event.data.id)
          if (claim?.feedback !== undefined && claim.claimedTurn === feedback.claimedTurn
            && claim.claimedTurn === input?.turn && claim.committedFeedbackSeq === undefined
            && isDeepStrictEqual(claim.feedback, event.data)) claim.committedFeedbackSeq = event.seq
          else if (claim !== undefined) delete claim.feedback
          this.forgetWorkFeedback(agent, event.data.id, feedback)
        }
      }
      if (event.type === 'turn/end') {
        const agent = this.ctx.agents.get(session.id)
        if (agent?.session === session) {
          for (const [id, record] of this.directPrompts.get(agent) ?? []) {
            if (record.claimedTurn === event.data.turn) this.forgetDirectPrompt(agent, id, record)
          }
          for (const [id, feedback] of this.workFeedback.get(agent) ?? []) {
            if (feedback.claimedTurn === event.data.turn) this.forgetWorkFeedback(agent, id, feedback)
          }
          const input = this.goalInputs.get(agent)
          if (input?.turn === event.data.turn) {
            input.turn = undefined
            input.claimed.clear()
          }
        }
      }
      if (event.type !== 'goal/change') return
      const runtime = this.runtimeState(session)
      const activation = runtime.pendingActivation !== undefined
        && SessionSeq(runtime.pendingActivation.offset) === event.seq
        ? runtime.pendingActivation.activation
        : 'disarmed'
      this.setActivation(session, activation)
    })
  }

  private goalInputTracker(agent: Agent): GoalInputTracker {
    let input = this.goalInputs.get(agent)
    if (input === undefined) {
      input = { order: 0, untrustedVersion: 0, turn: undefined, pending: new Map(), claimed: new Map() }
      this.goalInputs.set(agent, input)
    }
    return input
  }

  /**
   * Open a one-shot in-process proof for an owner-authorized Web prompt invocation.
   * This is not a Remote operation; other callers receive no admission capability.
   * @param sessionId - session named by the validated Remote request.
   * @param requestId - request identity named by that request.
   * @returns A capability to stage its exact message, or undefined outside the permitted invocation.
   */
  openWebPromptAdmission(sessionId: SessionId, requestId: string): GoalWebPromptAdmission | undefined {
    const invocation = this.ctx.invocation
    if (!this.webAdmissionsActive || invocation === undefined
      || !this.hasActiveGatewayInvocation(invocation)
      || invocation.service !== 'sessionController'
      || invocation.request.namespace !== 'session' || invocation.request.method !== 'prompt'
      || invocation.signal.aborted || invocation.peer.signal.aborted
      || this.webInvocations.has(invocation)) return undefined
    const principalKind: string = invocation.peer.principal.kind
    if (principalKind !== 'owner') return undefined
    const request = invocation.request.args['request']
    if (typeof request !== 'object' || request === null || Array.isArray(request)
      || !('sessionId' in request) || request.sessionId !== sessionId
      || !('requestId' in request) || request.requestId !== requestId) return undefined
    this.webInvocations.add(invocation)
    let staged = false
    const activeGateway = () => !invocation.signal.aborted && !invocation.peer.signal.aborted
      && this.hasActiveGatewayInvocation(invocation)
    return {
      stage: (agent, message): GoalWebPromptTicket => {
        if (staged) return { commit() {}, revoke() {} }
        staged = true
        return this.stageDirectPrompt(
          'web', sessionId, agent, message,
          candidate => candidate.source.kind === 'user' && 'rpcId' in candidate.source && candidate.source.rpcId === requestId,
          activeGateway,
          activeGateway,
          requestId,
        )
      },
    }
  }

  /**
   * Open a one-shot in-process proof for a non-browser local host human prompt.
   * This is not a Remote operation and refuses Remote invocations and nested agent initiators.
   * @param channel - trusted local host channel issuing the prompt.
   * @param sessionId - target root session identity.
   * @returns A capability to stage one exact prompt message, or undefined when unauthorized.
   */
  openHostPromptAdmission(channel: GoalHostPromptChannel, sessionId: SessionId): GoalWebPromptAdmission | undefined {
    if (!this.webAdmissionsActive || !isGoalHostPromptChannel(channel)
      || typeof sessionId !== 'string' || sessionId.length === 0
      || this.ctx.invocation !== undefined || this.ctx.agents.currentInitiator() !== undefined) {
      return undefined
    }
    let staged = false
    const directLocalContext = () => this.ctx.invocation === undefined && this.ctx.agents.currentInitiator() === undefined
    return {
      stage: (agent, message): GoalWebPromptTicket => {
        if (staged) return { commit() {}, revoke() {} }
        staged = true
        return this.stageDirectPrompt(
          channel, sessionId, agent, message,
          candidate => isValidHostPromptSource(channel, candidate.source),
          directLocalContext,
          directLocalContext,
        )
      },
    }
  }

  private stageDirectPrompt(
    channel: GoalDirectPromptChannel,
    sessionId: SessionId,
    agent: Agent,
    message: UserMessage,
    validMessage: (candidate: UserMessage) => boolean,
    canStage: () => boolean,
    canCommit: () => boolean,
    requestId?: string,
  ): GoalWebPromptTicket {
    const unavailable = (): GoalWebPromptTicket => ({ commit() {}, revoke() {} })
    let current: GoalProjection | null
    let snapshot: UserMessage
    try {
      if (!this.webAdmissionsActive || this.ctx.agents.get(agent.id) !== agent
        || !this.ctx.agents.roots().includes(agent) || agent.id !== sessionId || agent.session.id !== sessionId
        || !canStage() || !validMessage(message)) {
        return unavailable()
      }
      current = this.state(agent.session)
      snapshot = freezeMessage(message)
    } catch (error: unknown) {
      this.ctx.logger.warn(`goal: ${channel} prompt proof unavailable (${error instanceof Error ? error.name : 'unknown error'})`)
      return unavailable()
    }
    if (snapshot.id !== message.id || !validMessage(snapshot)) return unavailable()
    let records = this.directPrompts.get(agent)
    if (records === undefined) {
      records = new Map()
      this.directPrompts.set(agent, records)
    }
    if ((requestId !== undefined && [...records.values()].some(record => record.requestId === requestId))
      || records.has(snapshot.id)) {
      return unavailable()
    }
    const record: DirectPromptRecord = {
      channel,
      ...(requestId === undefined ? {} : { requestId }),
      message: snapshot, session: agent.session,
      ref: current === null ? null : { id: current.goal.id, revision: current.goal.revision },
      phase: current?.goal.phase ?? null,
      goalChangeSeq: this.latestGoalChangeSeq(agent.session),
      inserted: false, committed: false, claimedTurn: undefined, restoring: false,
    }
    records.set(snapshot.id, record)
    const revoke = (): void => {
      this.forgetDirectPrompt(agent, snapshot.id, record)
    }
    // Enqueue and commit are synchronous; a forgotten staged ticket must not persist.
    queueMicrotask(() => { if (!record.committed) revoke() })
    return {
      commit: () => {
        if (this.directPrompts.get(agent)?.get(snapshot.id) !== record || !record.inserted
          || !this.webAdmissionsActive || !canCommit()
          || this.ctx.agents.get(agent.id) !== agent || agent.session !== record.session) {
          revoke()
          return
        }
        record.committed = true
      },
      revoke,
    }
  }

  private hasActiveGatewayInvocation(invocation: RemoteInvocation): boolean {
    try {
      return this.ctx.get('typertGateway')?.isActiveBrowserInvocation(invocation) === true
    } catch (error: unknown) {
      this.ctx.logger.warn(`goal: Gateway admission unavailable (${error instanceof Error ? error.name : 'unknown error'})`)
      return false
    }
  }

  /** Ask the producer to validate the exact committed inbox event message. */
  private producerOwnsWorkFeedback(agent: Agent, message: UserMessage): boolean {
    try {
      return this.ctx.get('subagents')?.isDeliveringWorkFeedback(agent, message) === true
        || this.ctx.get('jobs')?.isDeliveringWorkFeedback(agent, message) === true
    } catch (error: unknown) {
      this.ctx.logger.warn(`goal: work producer unavailable (${error instanceof Error ? error.name : 'unknown error'})`)
      return false
    }
  }

  /** Bind feedback only inside the producer's synchronous delivery window. */
  private admitWorkFeedback(agent: Agent, message: UserMessage, claimedBeforeInsertion = false): void {
    if (!this.webAdmissionsActive || this.ctx.agents.get(agent.id) !== agent
      || agent.session.id !== agent.id || this.workFeedback.get(agent)?.has(message.id)
      || this.seenWorkFeedback.get(agent)?.has(message.id)) return
    try {
      if (!this.producerOwnsWorkFeedback(agent, message)) return
      const snapshot = freezeMessage(message)
      let records = this.workFeedback.get(agent)
      if (records === undefined) {
        records = new Map()
        this.workFeedback.set(agent, records)
      }
      let seen = this.seenWorkFeedback.get(agent)
      if (seen === undefined) {
        seen = new Set()
        this.seenWorkFeedback.set(agent, seen)
      }
      seen.add(message.id)
      records.set(message.id, {
        message: snapshot, session: agent.session, inserted: claimedBeforeInsertion, insertionPending: claimedBeforeInsertion,
        committed: true, claimedTurn: undefined, restoring: false,
      })
    } catch (error: unknown) {
      this.ctx.logger.warn(`goal: work feedback proof unavailable (${error instanceof Error ? error.name : 'unknown error'})`)
    }
  }

  /**
   * Check one unchanged feedback message without granting human authority.
   * @param agent - exact live recipient.
   * @param message - inbox message being classified.
   * @returns Whether the owning producer admitted this message in this process.
   */
  isWorkFeedback(agent: Agent, message: UserMessage): boolean {
    const record = this.workFeedback.get(agent)?.get(message.id)
    if (record === undefined || !this.webAdmissionsActive || this.ctx.agents.get(agent.id) !== agent
      || agent.session !== record.session || !record.inserted || !record.committed) return false
    try {
      return isDeepStrictEqual(record.message, message)
    } catch {
      return false
    }
  }

  /**
   * Preserve a producer-owned feedback proof only across an unadmitted restore.
   * @param agent - exact live owner of the claimed message.
   * @param message - unchanged message returned by the claim.
   * @param restore - synchronous reinsertion into the owner's inbox.
   */
  withWorkFeedbackRestore(agent: Agent, message: UserMessage, restore: () => void): void {
    const record = this.workFeedback.get(agent)?.get(message.id)
    if (record === undefined) {
      restore()
      return
    }
    if (record.restoring || !isDeepStrictEqual(record.message, message) || !this.isUnadmittedClaim(agent, record)) {
      this.forgetWorkFeedback(agent, message.id, record)
      restore()
      return
    }
    record.restoring = true
    let succeeded = false
    try {
      restore()
      succeeded = true
    } finally {
      record.restoring = false
      if (!succeeded) this.forgetWorkFeedback(agent, message.id, record)
    }
  }

  private forgetWorkFeedback(agent: Agent, messageId: MessageId, record: WorkFeedbackRecord): void {
    const records = this.workFeedback.get(agent)
    if (records?.get(messageId) !== record) return
    records.delete(messageId)
    if (records.size === 0) this.workFeedback.delete(agent)
  }

  /**
   * Preserve an unadmitted Web prompt only across the driver's synchronous restore.
   * @param agent - exact live owner of the claimed message.
   * @param message - unchanged message returned by the claim.
   * @param restore - operation that reinserts that message into the owner's inbox.
   */
  withWebPromptRestore(agent: Agent, message: UserMessage, restore: () => void): void {
    this.withPromptRestore(agent, message, restore, true)
  }

  /**
   * Preserve an unadmitted direct human prompt only across a synchronous restore.
   * @param agent - exact live owner of the claimed message.
   * @param message - unchanged message returned by the claim.
   * @param restore - operation that reinserts that message into the owner's inbox.
   */
  withDirectPromptRestore(agent: Agent, message: UserMessage, restore: () => void): void {
    this.withPromptRestore(agent, message, restore, false)
  }

  private withPromptRestore(agent: Agent, message: UserMessage, restore: () => void, webOnly: boolean): void {
    const record = this.directPrompts.get(agent)?.get(message.id)
    if (record === undefined) {
      restore()
      return
    }
    if ((webOnly && record.channel !== 'web')
      || record.restoring || !isDeepStrictEqual(record.message, message) || !this.isUnadmittedClaim(agent, record)) {
      this.forgetDirectPrompt(agent, message.id, record)
      restore()
      return
    }
    record.restoring = true
    let succeeded = false
    try {
      restore()
      succeeded = true
    } finally {
      record.restoring = false
      if (!succeeded) this.forgetDirectPrompt(agent, message.id, record)
    }
  }

  /** Read one open turn by turn number from the incremental host-only turn projection. */
  private openTurnByNumber(session: Session, turn: number): GoalOpenTurn | undefined {
    return this.ctx.sessionProjections.stateOf(session, 'goalTurn')?.openTurns.find(entry => entry.turn === turn)
  }

  /** Read one open turn by start seq from the incremental host-only turn projection. */
  private openTurnByStartSeq(session: Session, startSeq: SessionSeq): GoalOpenTurn | undefined {
    return this.ctx.sessionProjections.stateOf(session, 'goalTurn')?.openTurns.find(entry => entry.startSeq === startSeq)
  }

  /** Check committed open-turn state too, since event listeners can synchronously reenter. */
  private isUnadmittedClaim(agent: Agent, record: DirectPromptRecord | WorkFeedbackRecord): boolean {
    if (!this.webAdmissionsActive || this.ctx.agents.get(agent.id) !== agent || agent.status !== 'running'
      || agent.session !== record.session || !record.inserted || record.claimedTurn === undefined) return false
    const openTurn = this.openTurnByNumber(record.session, record.claimedTurn)
    if (openTurn === undefined) return false
    return !openTurn.messages.some(entry => entry.message.id === record.message.id)
  }

  /**
   * Check whether one unchanged Web prompt was admitted in the currently open turn.
   * @param agent - exact live root agent.
   * @param messageId - identity of the prompt being checked.
   * @param turnStartSeq - start of the current model turn.
   * @param ref - exact goal revision, or null when no goal was current.
   * @returns Whether this process retained a matching committed Web admission.
   */
  hasWebPromptAdmission(agent: Agent, messageId: MessageId, turnStartSeq: SessionSeq, ref: GoalRef | null): boolean {
    return this.hasPromptAdmission(agent, messageId, turnStartSeq, ref, true)
  }

  /**
   * Check whether one unchanged direct human prompt was admitted in the currently open turn.
   * @param agent - exact live root agent.
   * @param messageId - identity of the prompt being checked.
   * @param turnStartSeq - start of the current model turn.
   * @param ref - exact goal revision, or null when no goal was current.
   * @returns Whether this process retained a matching committed direct human admission.
   */
  hasDirectPromptAdmission(agent: Agent, messageId: MessageId, turnStartSeq: SessionSeq, ref: GoalRef | null): boolean {
    return this.hasPromptAdmission(agent, messageId, turnStartSeq, ref, false)
  }

  /**
   * Find the latest direct human prompt admitted in the currently open turn.
   * @param agent - exact live root agent.
   * @param turnStartSeq - start of the current model turn.
   * @param ref - exact goal revision, or null when no goal was current.
   * @returns The admitted prompt message id, or undefined when none qualifies.
   */
  findDirectPromptAdmission(agent: Agent, turnStartSeq: SessionSeq, ref: GoalRef | null): MessageId | undefined {
    const openTurn = this.openTurnByStartSeq(agent.session, turnStartSeq)
    if (openTurn === undefined) return undefined
    for (let index = openTurn.messages.length - 1; index >= 0; index -= 1) {
      const entry = openTurn.messages[index]
      if (entry !== undefined && this.hasDirectPromptAdmission(agent, entry.message.id, turnStartSeq, ref)) {
        return entry.message.id
      }
    }
    return undefined
  }

  private hasPromptAdmission(
    agent: Agent,
    messageId: MessageId,
    turnStartSeq: SessionSeq,
    ref: GoalRef | null,
    webOnly: boolean,
  ): boolean {
    if (!this.webAdmissionsActive || this.ctx.agents.get(agent.id) !== agent || agent.status !== 'running'
      || !this.ctx.agents.roots().includes(agent)) return false
    const record = this.directPrompts.get(agent)?.get(messageId)
    if (record === undefined || (webOnly && record.channel !== 'web')
      || !record.committed || record.claimedTurn === undefined || agent.session !== record.session) return false
    const refsMatch = record.ref === null
      ? ref === null
      : ref !== null && record.ref.id === ref.id && record.ref.revision === ref.revision
    if (!refsMatch) return false
    let projection: GoalProjectionState
    try {
      projection = this.goalProjectionState(agent.session)
    } catch (error: unknown) {
      this.ctx.logger.warn(`goal: ${record.channel} prompt proof could not read the Goal (${error instanceof Error ? error.name : 'unknown error'})`)
      return false
    }
    const current = projection.current
    if ((projection.lastGoalChangeSeq ?? undefined) !== record.goalChangeSeq
      || (ref === null ? current !== null : current === null || current.goal.id !== ref.id
        || current.goal.revision !== ref.revision || current.goal.phase !== record.phase)) return false
    const openTurn = this.openTurnByStartSeq(agent.session, turnStartSeq)
    if (openTurn === undefined || openTurn.turn !== record.claimedTurn) return false
    const inputs = this.goalInputs.get(agent)
    if (inputs?.turn !== record.claimedTurn) return false
    const claimedInput = inputs.claimed.get(messageId)
    if (claimedInput === undefined || [...inputs.pending.values()].some(pending =>
      pending.order > claimedInput.order
      && (pending.feedback === undefined || !this.isWorkFeedback(agent, pending.feedback)))) return false
    let admittedSeq: SessionSeq | undefined
    let lastUnclaimedSeq: SessionSeq | undefined
    let newest: { readonly id: MessageId; readonly order: number } | undefined
    const seen = new Set<MessageId>()
    for (const { seq, message } of openTurn.messages) {
      const claimed = inputs.claimed.get(message.id)
      if (claimed !== undefined && !seen.has(message.id)) {
        seen.add(message.id)
        const feedback = claimed.feedback !== undefined && claimed.claimedTurn === record.claimedTurn
          && claimed.committedFeedbackSeq === seq && isDeepStrictEqual(claimed.feedback, message)
        if (!feedback && (newest === undefined || newest.order < claimed.order)) newest = { id: message.id, order: claimed.order }
        if (message.id === messageId && isDeepStrictEqual(message, record.message)) admittedSeq = seq
      } else if (claimed !== undefined || !isRuntimeContextSource(message.source)) {
        // Loop replaces every runtime-context source with its own projection before appending it.
        lastUnclaimedSeq = seq
      }
    }
    return admittedSeq !== undefined && newest?.id === messageId
      && (lastUnclaimedSeq === undefined || lastUnclaimedSeq < admittedSeq)
  }

  /**
   * Retain one verified Web request across its own synchronous Goal mutation.
   * Unrelated Goal changes or new input invalidate continuation authority.
   * @param agent - exact live request owner.
   * @param turnStartSeq - current model turn's start.
   * @param ref - exact Goal state before this operation, or null before creation.
   * @param mutate - one synchronous Goal operation returning its committed view.
   * @returns The operation's confirmed view; failed revalidation never retains the proof.
   * @throws GoalError when a concurrent Goal mutation makes the operation result stale.
   */
  withWebPromptMutation(agent: Agent, turnStartSeq: SessionSeq, ref: GoalRef | null, mutate: () => GoalView): GoalView {
    return this.withPromptMutation(agent, turnStartSeq, ref, mutate, true)
  }

  /**
   * Retain one verified direct human prompt across its own synchronous Goal mutation.
   * Unrelated Goal changes or new input invalidate continuation authority.
   * @param agent - exact live request owner.
   * @param turnStartSeq - current model turn's start.
   * @param ref - exact Goal state before this operation, or null before creation.
   * @param mutate - one synchronous Goal operation returning its committed view.
   * @returns The operation's confirmed view; failed revalidation never retains the proof.
   * @throws GoalError when a concurrent Goal mutation makes the operation result stale.
   */
  withDirectPromptMutation(agent: Agent, turnStartSeq: SessionSeq, ref: GoalRef | null, mutate: () => GoalView): GoalView {
    return this.withPromptMutation(agent, turnStartSeq, ref, mutate, false)
  }

  private withPromptMutation(
    agent: Agent,
    turnStartSeq: SessionSeq,
    ref: GoalRef | null,
    mutate: () => GoalView,
    webOnly: boolean,
  ): GoalView {
    const entry = [...(this.directPrompts.get(agent) ?? [])].find(([id]) =>
      this.hasPromptAdmission(agent, id, turnStartSeq, ref, webOnly))
    if (entry === undefined) {
      throw new GoalError(
        webOnly ? 'Goal mutation requires the current admitted Web request' : 'Goal mutation requires the current admitted direct human request',
        'GOAL_INVALID_TRANSITION',
      )
    }
    const [id, record] = entry
    const offset = agent.session.seq
    const beforeGoalChangeCount = this.goalProjectionState(agent.session).goalChangeCount
    const inputVersion = this.goalInputTracker(agent).untrustedVersion
    const result = mutate()
    if (!isDeepStrictEqual(this.get(agent), result)) {
      this.forgetDirectPrompt(agent, id, record)
      throw new GoalError('Goal changed during the requested mutation; read the current Goal before continuing', 'GOAL_STALE_REVISION')
    }
    const after = this.goalProjectionState(agent.session)
    if (this.directPrompts.get(agent)?.get(id) !== record || inputVersion !== this.goalInputTracker(agent).untrustedVersion
      || after.goalChangeCount !== beforeGoalChangeCount + 1
      || after.lastGoalChangeSeq === null || after.lastGoalChangeSeq < offset
      || after.current === null
      || after.current.goal.id !== result.id || after.current.goal.revision !== result.revision) {
      this.forgetDirectPrompt(agent, id, record)
      return result
    }
    record.ref = { id: result.id, revision: result.revision }
    record.phase = result.phase
    record.goalChangeSeq = after.lastGoalChangeSeq
    if (!this.hasPromptAdmission(agent, id, turnStartSeq, record.ref, webOnly)) this.forgetDirectPrompt(agent, id, record)
    return result
  }

  /** Anchor an admission even across an empty-goal create/clear cycle. */
  private latestGoalChangeSeq(session: Session): SessionSeq | undefined {
    return this.goalProjectionState(session).lastGoalChangeSeq ?? undefined
  }

  private forgetDirectPrompt(agent: Agent, messageId: MessageId, record: DirectPromptRecord): void {
    const records = this.directPrompts.get(agent)
    if (records?.get(messageId) !== record) return
    records.delete(messageId)
    if (records.size === 0) this.directPrompts.delete(agent)
  }

  /**
   * Read the current goal for one exact live agent.
   * @param agent - owning live agent.
   * @returns a fresh view or `undefined` when no goal is current.
   * @throws {@link GoalError} when the agent is not the registry's live instance.
   */
  @Remote('get')
  get(agent: Agent): GoalView | undefined {
    this.assertLive(agent)
    return this.view(this.state(agent.session), this.runtimeState(agent.session))
  }

  /**
   * Remove process-local continuation authority without changing durable goal
   * phase or revision. Lifecycle owners use this before unloading a driver;
   * a later human-authorized {@link resume} records the new activation edge.
   * @param agent - owning live agent.
   * @returns a fresh disarmed view, or `undefined` when no goal is current.
   */
  disarm(agent: Agent): GoalView | undefined {
    this.assertLive(agent)
    this.setActivation(agent.session, 'disarmed')
    const runtime = this.runtimeState(agent.session)
    return this.view(this.state(agent.session), runtime)
  }

  /**
   * Create and arm a goal. A completed goal may be replaced; every other
   * current phase must be cleared or resumed instead.
   * @param agent - owning live agent.
   * @param request - objective and optional round cap.
   * @returns the created live view.
   */
  create(agent: Agent, request: CreateGoalRequest): GoalView {
    const spec = resolveCreateGoal(request, this.resolved.defaultMaxGoalRounds)
    const [state, runtime] = this.prepareMutation(agent)
    const current = state?.goal
    if (current !== undefined && current.phase !== 'complete') {
      throw new GoalError(`goal "${current.id}" already exists with phase "${current.phase}"`, 'GOAL_ALREADY_EXISTS')
    }
    const now = Date.now()
    const goal: GoalSnapshot = {
      id: GoalId(`goal-${randomUUID()}`),
      revision: 1,
      objective: spec.objective,
      phase: 'active',
      maxGoalRounds: spec.maxGoalRounds,
    }
    return this.commitSnapshot(agent, runtime, 'create', goal, 0, now, now, 'armed')
  }

  /**
   * Edit objective and/or round cap without changing phase.
   * @param agent - owning live agent.
   * @param ref - expected current revision.
   * @param request - at least one replacement field.
   * @returns the edited view.
   */
  @Remote('edit')
  edit(agent: Agent, ref: GoalRef, request: EditGoalRequest): GoalView {
    const [state, runtime] = this.prepareMutation(agent)
    const currentState = this.expectCurrent(state, ref)
    const current = currentState.goal
    if (request.objective === undefined && request.maxGoalRounds === undefined) {
      throw new GoalError('goal edit requires objective and/or maxGoalRounds', 'GOAL_INVALID_EDIT')
    }
    const goal: GoalSnapshot = {
      ...current,
      revision: current.revision + 1,
      ...request.objective === undefined ? {} : { objective: resolveObjective(request.objective) },
      ...request.maxGoalRounds === undefined ? {} : { maxGoalRounds: resolveMaxGoalRounds(request.maxGoalRounds) },
    }
    return this.commitCurrent(agent, currentState, runtime, 'edit', goal, runtime.activation)
  }

  /**
   * Pause an active goal and disarm automatic continuation.
   * @param agent - owning live agent.
   * @param ref - expected current revision.
   * @returns the paused view.
   */
  @Remote('pause')
  pause(agent: Agent, ref: GoalRef): GoalView {
    return this.transition(agent, ref, 'pause', ['active'], 'paused', 'disarmed')
  }

  /**
   * Resume and arm a stopped goal, or rearm an active goal after a
   * session-start edge, while its round budget still has capacity.
   * @param agent - owning live agent.
   * @param ref - expected current revision.
   * @returns the active view.
   */
  @Remote('resume')
  resume(agent: Agent, ref: GoalRef): GoalView {
    const [state, runtime] = this.prepareMutation(agent)
    const currentState = this.expectCurrent(state, ref)
    const current = currentState.goal
    const resumable: readonly GoalPhase[] = ['active', 'paused', 'blocked']
    if (!resumable.includes(current.phase)) {
      throw this.transitionError(current, 'resume', resumable)
    }
    if (current.phase === 'active' && runtime.activation === 'armed') {
      throw new GoalError(`goal "${current.id}" is already active and armed`, 'GOAL_INVALID_TRANSITION')
    }
    if (currentState.roundsStarted >= current.maxGoalRounds) {
      throw new GoalError(
        `goal "${current.id}" exhausted ${current.maxGoalRounds} goal rounds; increase maxGoalRounds before resuming`,
        'GOAL_INVALID_TRANSITION',
      )
    }
    return this.commitCurrent(agent, currentState, runtime, 'resume', this.withPhase(current, 'active'), 'armed')
  }

  /**
   * Mark a current non-complete goal complete and disarm it.
   * @param agent - owning live agent.
   * @param ref - expected current revision.
   * @returns the completed view.
   */
  @Remote('complete')
  complete(agent: Agent, ref: GoalRef): GoalView {
    return this.transition(
      agent,
      ref,
      'complete',
      ['active', 'paused', 'blocked'],
      'complete',
      'disarmed',
    )
  }

  /**
   * Mark an active goal blocked and disarm it.
   * @param agent - owning live agent.
   * @param ref - expected current revision.
   * @param reason - policy-owned stable code and human-readable explanation.
   * @returns the blocked view with its durable reason.
   */
  block(agent: Agent, ref: GoalRef, reason: GoalBlockReason): GoalView {
    const [state, runtime] = this.prepareMutation(agent)
    const currentState = this.expectCurrent(state, ref)
    const current = currentState.goal
    if (current.phase !== 'active') {
      throw this.transitionError(current, 'block', ['active'])
    }
    return this.commitCurrent(
      agent,
      currentState,
      runtime,
      'block',
      { ...this.withPhase(current, 'blocked'), blockedReason: resolveBlockReason(reason) },
      'disarmed',
    )
  }

  /**
   * Clear the current goal while retaining a durable tombstone and history.
   * @param agent - owning live agent.
   * @param ref - expected current revision.
   * @returns the tombstone ref whose revision is one past the cleared snapshot.
   */
  @Remote('clear')
  clear(agent: Agent, ref: GoalRef): GoalRef {
    const [state, runtime] = this.prepareMutation(agent)
    const currentState = this.expectCurrent(state, ref)
    const current = currentState.goal
    const tombstone: GoalRef = { id: current.id, revision: current.revision + 1 }
    const change: GoalClearChangeMeta = {
      kind: 'goal/change',
      version: GOAL_CHANGE_VERSION,
      operation: 'clear',
      cleared: tombstone,
      clearedAt: this.nextMutationTime(currentState),
    }
    this.commit(agent, runtime, change, 'disarmed')
    return { ...tombstone }
  }

  /** Resolve the durable and process-local state used by a mutation. */
  private prepareMutation(agent: Agent): readonly [GoalProjection | null, GoalRuntimeState] {
    this.assertLive(agent)
    return [this.state(agent.session), this.runtimeState(agent.session)]
  }

  /** Reject stale or missing current-state refs. */
  private expectCurrent(state: GoalProjection | null, ref: GoalRef): GoalProjection {
    if (state === null) throw new GoalError('no current goal', 'GOAL_NOT_FOUND')
    const current = state.goal
    if (ref.id !== current.id || ref.revision !== current.revision) {
      throw new GoalError(
        `stale goal ref "${ref.id}" revision ${ref.revision}; current is "${current.id}" revision ${current.revision}`,
        'GOAL_STALE_REVISION',
      )
    }
    return state
  }

  /** Enforce exact live-agent identity rather than trusting a matching id. */
  private assertLive(agent: Agent): void {
    if (this.ctx.agents.get(agent.id) !== agent) {
      throw new GoalError(`agent "${agent.id}" is not live in this registry`, 'GOAL_AGENT_NOT_LIVE')
    }
  }

  /** Read the validated durable projection state maintained by the registry. */
  private goalProjectionState(session: Session): GoalProjectionState {
    const state = this.ctx.sessionProjections.stateOf(session, 'goal')
    if (state === undefined) throw new Error('goal projection is not registered')
    if (state.failure !== null) throw new Error(state.failure)
    return state
  }

  /** Read the current durable projection maintained by the registry. */
  private state(session: Session): GoalProjection | null {
    return this.goalProjectionState(session).current
  }

  /** Return the process-local activation state, initially disarmed. */
  private runtimeState(session: Session): GoalRuntimeState {
    let runtime = this.runtimeStates.get(session)
    if (runtime !== undefined) return runtime
    runtime = {
      activation: 'disarmed',
      pendingActivation: undefined,
    }
    this.runtimeStates.set(session, runtime)
    return runtime
  }

  /** Publish one process-local activation edge when it actually changes. */
  private setActivation(session: Session, activation: GoalActivation): void {
    const runtime = this.runtimeState(session)
    if (runtime.activation === activation) return
    runtime.activation = activation
    const state = this.ctx.sessionProjections.stateOf(session, 'goal')
    /* v8 ignore next -- static inject requires the projection registry before this service activates. */
    if (state === undefined) return
    if (state.failure !== null) return
    const goal = this.view(state.current, runtime)
    this.ctx.emit('goal/activation-changed', {
      sessionId: session.id,
      ...goal === undefined ? {} : {
        goal: {
          id: goal.id,
          revision: goal.revision,
          activation: goal.activation,
        },
      },
    })
  }

  /** Build a new revision with one replacement phase. */
  private withPhase(current: GoalSnapshot, phase: GoalPhase): GoalSnapshot {
    return {
      id: current.id,
      revision: current.revision + 1,
      objective: current.objective,
      phase,
      maxGoalRounds: current.maxGoalRounds,
    }
  }

  /** Shared validated phase transition. */
  private transition(
    agent: Agent,
    ref: GoalRef,
    operation: Exclude<GoalOperation, 'create' | 'edit' | 'clear'>,
    allowed: readonly GoalPhase[],
    phase: GoalPhase,
    activation: GoalActivation,
  ): GoalView {
    const [state, runtime] = this.prepareMutation(agent)
    const currentState = this.expectCurrent(state, ref)
    const current = currentState.goal
    if (!allowed.includes(current.phase)) throw this.transitionError(current, operation, allowed)
    return this.commitCurrent(agent, currentState, runtime, operation, this.withPhase(current, phase), activation)
  }

  /** Render a stable invalid-transition error. */
  private transitionError(current: GoalSnapshot, operation: GoalOperation, allowed: readonly GoalPhase[]): GoalError {
    return new GoalError(
      `cannot ${operation} goal "${current.id}" from phase "${current.phase}"; expected ${allowed.join(' or ')}`,
      'GOAL_INVALID_TRANSITION',
    )
  }

  /** Commit a mutation that retains the current goal's derived counters/times. */
  private commitCurrent(
    agent: Agent,
    state: GoalProjection,
    runtime: GoalRuntimeState,
    operation: Exclude<GoalOperation, 'create' | 'clear'>,
    goal: GoalSnapshot,
    activation: GoalActivation,
  ): GoalView {
    return this.commitSnapshot(
      agent,
      runtime,
      operation,
      goal,
      state.roundsStarted,
      state.createdAt,
      this.nextMutationTime(state),
      activation,
    )
  }

  /** Clamp a current goal's next timestamp across backward wall-clock movement. */
  private nextMutationTime(state: GoalProjection): number {
    return Math.max(Date.now(), state.updatedAt)
  }

  /** Build and commit one full-snapshot mutation. */
  private commitSnapshot(
    agent: Agent,
    runtime: GoalRuntimeState,
    operation: Exclude<GoalOperation, 'clear'>,
    goal: GoalSnapshot,
    roundsStarted: number,
    createdAt: number,
    updatedAt: number,
    activation: GoalActivation,
  ): GoalView {
    const change: GoalSnapshotChangeMeta = {
      kind: 'goal/change',
      version: GOAL_CHANGE_VERSION,
      operation,
      goal,
      roundsStarted,
      createdAt,
      updatedAt,
    }
    this.commit(agent, runtime, change, activation)
    return {
      ...goal,
      roundsStarted,
      createdAt,
      updatedAt,
      activation: runtime.activation,
    }
  }

  /** Commit one mutation into the goal log and live event stream. */
  private commit(agent: Agent, runtime: GoalRuntimeState, change: GoalChangeMeta, activation: GoalActivation): void {
    const ref = goalChangeRef(change)
    runtime.pendingActivation = { offset: agent.session.seq, activation }
    try {
      const event = agent.session.append('goal/change', change)
      /* v8 ignore next -- Session.append returns the event committed at the pre-append seq. */
      if (SessionSeq(runtime.pendingActivation.offset) === event.seq) runtime.activation = activation
    } finally {
      runtime.pendingActivation = undefined
    }
    const goal = this.view(this.state(agent.session), runtime)
    const notification: GoalChanged = {
      operation: change.operation,
      ref: { ...ref },
      ...goal === undefined ? {} : { goal },
    }
    agentEvents(this.ctx, agent).emit('goal/changed', { change: notification })
  }

  /** Build a detached current view. */
  private view(state: GoalProjection | null, runtime: GoalRuntimeState): GoalView | undefined {
    if (state === null) return undefined
    return {
      ...state.goal,
      roundsStarted: state.roundsStarted,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      activation: runtime.activation,
    }
  }

  /**
   * Create one Goal through the remote boundary.
   * @param agent - exact live Agent resolved from the wire identity.
   * @param request - objective and optional round cap.
   * @returns the created Goal identity.
   */
  @Remote('create')
  remoteExportCreate(agent: Agent, request: CreateGoalRequest): CreateGoalResult {
    const view = this.create(agent, request)
    return { ref: { id: view.id, revision: view.revision } }
  }
}

export default GoalService
