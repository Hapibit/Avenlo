/**
 * Plan mode is logged per-agent collaboration state: while active, a
 * deployment-owned guidance section is included in each model request, and
 * `exit_plan_mode` presents the completed plan for user review. A guard denies
 * unproven tool effects while planning; sandbox and approval policy remain
 * independent. `/plan off` lets a user leave directly.
 *
 * The `plan` projection folds the session log, so resume and fork restore the
 * state. User selections remain pending until the next accepted in-turn
 * pre-step. The service includes the selected state in the proposed step
 * assembly, then appends `plan/mode` from `agent/pre-step` only when the step
 * is accepted. Same-step request retries reuse their assembly.
 *
 * The exit tool remains registered while inactive. PTC agents temporarily
 * expose native tools during planning so the model can ask and review safely.
 *
 * See packages/plan/plan-mode/README.md.
 *
 * @module @deepseek-ai/dsh-plan-mode
 */

import { Context, FiberState, Service, symbols } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { z as zod } from 'zod'
import type { ZodType } from 'zod'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import type { Session, SessionHeader, SessionLogOffset, UserMessage } from '@deepseek-ai/dsh-session'
import { defineTool, isPlanningDelegation } from '@deepseek-ai/dsh-tools'
import { UserQuestionError, type AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions'
import type { CommandDefinitionId, CommandId } from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-working-directory'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { AssembleContext } from '@deepseek-ai/dsh-system-prompt'
import type { PlanProjection, PlanUnitState } from './types.ts'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'plan-mode': { kind: 'plan-mode' } & ContextFormed
  }
}
export type * from './types.ts'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Whether plan mode is in force from this point on: log-only, non-surface,
     * whole-value replace. The last `plan/mode` wins; a log with none folds to
     * inactive through the projection unit's fold.
     */
    'plan/mode': { active: boolean }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    planMode: PlanModeController
  }
}

/**
 * The model-facing exit tool's name. It stays registered while plan mode is
 * inactive so the request tool catalog is stable across transitions.
 */
export const EXIT_PLAN_MODE = 'exit_plan_mode'

/** Deployment-owned plan guidance. */
export interface PlanModeConfig {
  /** Guidance rendered as the `plan:policy` prompt section while plan mode is active. */
  section: string
}

/** The review question's id, echoed in the answer this tool reads. */
const REVIEW_ID = 'plan-review'

/** The review question's approve option label. */
const APPROVE_LABEL = 'Approve'

/** The review question's keep-planning option label. */
const KEEP_PLANNING_LABEL = 'Keep planning'

interface PlanIntent { active: boolean; narrate: boolean }
interface PlanCandidate {
  intent: PlanIntent | undefined
  active: boolean
  restricted: boolean
  conflict: boolean
}

/** Optional preset lookup for the Plan service actually bound to one Agent. */
interface PlanPresetLookup {
  serviceFor(agent: Agent, name: 'planMode'): PlanModeController | undefined
}

/**
 * Optional Goal service restore wrappers so rejected claimed inputs preserve
 * admission proofs without a hard dependency on `@deepseek-ai/dsh-goal`.
 */
interface GoalRestoreLookup {
  withDirectPromptRestore?(agent: Agent, message: UserMessage, restore: () => void): void
  withWebPromptRestore?(agent: Agent, message: UserMessage, restore: () => void): void
  withWorkFeedbackRestore?(agent: Agent, message: UserMessage, restore: () => void): void
}

interface GoalLookupContext {
  get(name: 'goals'): GoalRestoreLookup | undefined
}

function lookupGoals(ctx: GoalLookupContext): GoalRestoreLookup | undefined {
  return ctx.get('goals')
}

/** Recognize a Goal-domain message source without depending on `@deepseek-ai/dsh-goal`. */
function isGoalSource(source: { readonly kind: string }): boolean {
  return source.kind === 'goal'
}

/** Restore claimed non-goal messages in reverse order so `inbox.nextStep` preserves their original batch sequence. */
function restoreClaimed(ctx: Context, agent: Agent, messages: readonly UserMessage[]): void {
  const inbox = (agent as Partial<Agent>).inbox
  if (inbox === undefined) return
  const goals = lookupGoals(ctx)
  for (const message of messages.toReversed()) {
    if (isGoalSource(message.source)) continue
    if (inbox.nextStep.some(candidate => candidate.id === message.id)
      || inbox.nextTurn.some(candidate => candidate.id === message.id)) continue
    const restoreWithFeedback = (): void => {
      if (goals?.withWorkFeedbackRestore !== undefined) {
        goals.withWorkFeedbackRestore(agent, message, () => { inbox.prepend('next-step', message) })
        return
      }
      inbox.prepend('next-step', message)
    }
    if (goals?.withDirectPromptRestore !== undefined) {
      goals.withDirectPromptRestore(agent, message, restoreWithFeedback)
    } else if (goals?.withWebPromptRestore !== undefined) {
      goals.withWebPromptRestore(agent, message, restoreWithFeedback)
    } else {
      restoreWithFeedback()
    }
  }
}

const EXIT_DESCRIPTION
  = 'Use only in plan mode. Present your plan for the user\'s review and, on approval, leave plan mode. '
  + 'The user may approve (carry out the plan from your next step) or keep '
  + 'planning — their feedback comes back in the tool result; revise and present again.'

/** The plan's first markdown heading (any level), or `undefined` when it has none. */
function firstHeading(plan: string): string | undefined {
  for (const line of plan.split('\n')) {
    const match = /^#{1,6}\s+(.+?)\s*$/.exec(line)
    if (match) return match[1]
  }
  return undefined
}

/**
 * Validate deployment-owned plan guidance. Missing, blank, non-string, or
 * unknown fields fail at plugin load rather than being ignored.
 *
 * @param config Raw plugin config.
 * @returns A detached validated config.
 */
export function resolveConfig(config: PlanModeConfig): PlanModeConfig {
  const section = (config as Partial<PlanModeConfig>).section
  if (typeof section !== 'string') {
    throw new Error('PlanModeConfig needs a string `section`')
  }
  if (section.trim() === '') {
    throw new Error('PlanModeConfig needs a non-empty `section`')
  }
  const unknown = Object.keys(config).filter(key => key !== 'section')
  if (unknown.length > 0) {
    throw new Error(`PlanModeConfig has unknown key(s) ${unknown.join(', ')} — config is { section }`)
  }
  return { section }
}

const commandIdSchema: ZodType<CommandId> = zod.custom<CommandId>(
  (value): value is CommandId => typeof value === 'string',
)

const runningPlanCommandSchema = zod.object({
  commandId: commandIdSchema,
  wanted: zod.boolean(),
}).strict()

const planUnitStateSchema: ZodType<PlanUnitState> = zod.object({
  active: zod.boolean(),
  wanted: zod.boolean().nullable(),
  running: runningPlanCommandSchema.nullable(),
  activeAtLastHeader: zod.boolean().nullable(),
  ownFromSeq: zod.number().int().nonnegative().optional(),
  ignoreSeedPrefix: zod.boolean().optional(),
  ownActive: zod.boolean().optional(),
  ownWanted: zod.boolean().nullable().optional(),
  ownRunning: runningPlanCommandSchema.nullable().optional(),
}).strict()

/** Wire payload schema of the `plan` projection. */
const planProjectionSchema: ZodType<PlanProjection> = zod.object({
  active: zod.boolean(),
  pending: zod.boolean(),
  effectiveActive: zod.boolean().optional(),
  inheritedActive: zod.boolean().optional(),
})

/** Projection of logged plan selections and committed mode. */
export const planProjectionDefinition = {
  key: 'plan',
  stateVersion: 4,
  stateSchema: planUnitStateSchema,
  init: (header?: SessionHeader, inheritedEventCount?: SessionLogOffset): PlanUnitState => {
    const ownFromSeq = Number(inheritedEventCount ?? 0)
    const ignoreSeedPrefix = header?.origin === 'subagent' && ownFromSeq > 0
    return {
      active: false,
      wanted: null,
      running: null,
      activeAtLastHeader: null,
      ownFromSeq,
      ignoreSeedPrefix,
      ownActive: false,
      ownWanted: null,
      ownRunning: null,
    }
  },
  apply: (state, event) => {
    const ownFromSeq = state.ownFromSeq ?? 0
    const isOwnEvent = event.seq >= ownFromSeq
    const skipSeedEvent = state.ignoreSeedPrefix === true && !isOwnEvent

    if (event.type === 'command/run' && event.data.name === 'plan') {
      if (event.data.args === undefined || skipSeedEvent) return state
      const wanted = event.data.args.trim() !== 'off'
      const entry = { commandId: event.data.commandId, wanted }
      return {
        ...state,
        running: entry,
        ...(isOwnEvent ? { ownRunning: entry } : {}),
      }
    }
    if (event.type === 'command/done') {
      const matchesAll = !skipSeedEvent && event.data.commandId === state.running?.commandId
      const matchesOwn = isOwnEvent && event.data.commandId === state.ownRunning?.commandId
      if (!matchesAll && !matchesOwn) return state
      const ownActive = state.ownActive ?? false
      return {
        ...state,
        ...(matchesAll && state.running !== null
          ? {
            wanted: event.data.kind === 'success' && state.running.wanted !== state.active
              ? state.running.wanted
              : null,
            running: null,
          }
          : {}),
        ...(matchesOwn && state.ownRunning !== undefined && state.ownRunning !== null
          ? {
            ownWanted: event.data.kind === 'success' && state.ownRunning.wanted !== ownActive
              ? state.ownRunning.wanted
              : null,
            ownRunning: null,
          }
          : {}),
      }
    }
    if (event.type === 'plan/mode') {
      if (skipSeedEvent) return state
      return {
        ...state,
        active: event.data.active,
        wanted: null,
        ...(isOwnEvent ? { ownActive: event.data.active, ownWanted: null } : {}),
      }
    }
    if (event.type === 'request/header') {
      return { ...state, activeAtLastHeader: state.active }
    }
    return state
  },
  wire: {
    viewSchema: planProjectionSchema,
    view: (state) => {
      const wanted = state.running?.wanted ?? state.wanted
      return { active: state.active, pending: wanted !== null && wanted !== state.active }
    },
  },
} satisfies ProjectionDefinition<'plan', PlanUnitState>

/**
 * `ctx.planMode`: owns logged plan state, applies and narrates selected state at step start,
 * the `plan:policy` section, the `/plan` command, and the stable exit tool.
 * Client carriers expose the projection's cropped `{ active, pending }` view.
 */
export class PlanModeController extends Service {
  static inject = ['tools', 'systemPrompt', 'sessionProjections']

  /** Validated deployment-owned guidance. */
  private readonly section: string

  /**
   * Latest selection per session awaiting the next accepted in-turn pre-step.
   * `narrate` is true for user selections and false for the exit tool, whose
   * result already narrates the transition.
   */
  private readonly pendingIntents = new WeakMap<Session, PlanIntent>()
  private readonly candidates = new WeakMap<AssembleContext, PlanCandidate>()
  private readonly admissions = new WeakMap<AbortSignal, Map<Agent, PlanCandidate>>()
  private readonly selections = new WeakMap<Session, object>()

  /** Agent-owned native surfaces used while PTC cannot prove its program read-only. */
  private readonly nativeSurfaces = new Map<Agent, { dispose?: () => void; released: boolean }>()
  /** Synchronous notification may re-enter set() while a surface is changing. */
  private readonly transitions = new Map<Agent, boolean>()
  /** Subscribers notified whenever runtime-derived plan state may change across owned sessions. */
  private readonly runtimeListeners = new Set<() => void>()

  constructor(ctx: Context, config: PlanModeConfig = { section: '' }) {
    super(ctx, 'planMode')
    this.section = resolveConfig(config).section
    let disposed = false
    // A pending entry is already restrictive. A pending exit remains
    // restrictive until the accepted step commits the logged transition.
    const unscoped = ctx.root.extend({ [Context.isolate]: ctx[Context.isolate] })
    const policyTools = unscoped.get('tools')
    if (policyTools === undefined) throw new Error('plan-mode requires its ToolRuntime for planning restrictions')
    ctx.effect(() => policyTools.guard((exec, definition) => {
      if (exec.agent === undefined) return undefined
      if (!this.isRestricted(exec.agent)) return undefined
      policyTools.markReadOnly(exec)
      const access = typeof definition?.planAccess === 'function'
        ? definition.planAccess(exec.arguments)
        : definition?.planAccess
      if (access === 'read' || access === 'interaction'
        || (access === 'delegation' && definition !== undefined && isPlanningDelegation(definition))) return undefined
      return `tool "${exec.name}" is not proven read-only or an allowed interaction in plan mode`
    }, { recheckAtDispatch: true, recheckBeforeOutput: true }), 'dsh-plan-mode: inherited tool guard')
    ctx.on('tools/post-execute', (exec, _result, next) => {
      if (exec.agent !== undefined) {
        if (this.isRestricted(exec.agent)) ctx.tools.markReadOnly(exec)
      }
      return next()
    }, { prepend: true })
    ctx.on('working-directory/auto-change-denied', (agent) => {
      return this.isRestricted(agent)
        ? 'automatic working-directory recovery is disabled in plan mode; choose an available directory or leave plan mode'
        : undefined
    })
    // Presentation changes belong before provider collection, after the prior
    // step's durable boundary. A concurrent preview must never change the
    // tool mode of a request whose step is still executing.
    ctx.on('system-prompt/pre-assemble', (context) => {
      const agent = context.agent
      if (agent === undefined || context.scope !== agent || context.readonly === true) return
      const boundary = ctx.sessionProjections.stateOf(agent.session, 'turnBoundary')
      if (boundary === undefined) throw new Error('plan-mode requires the turnBoundary session projection')
      if (boundary.openTurnStartSeq !== null && boundary.lastStepBoundary?.kind === 'start'
        && boundary.lastStepBoundary.seq > boundary.openTurnStartSeq) return
      const candidate: PlanCandidate = {
        intent: this.pendingIntents.get(agent.session),
        active: this.ownActive(agent),
        restricted: this.restrictedForAssembly(agent),
        conflict: false,
      }
      this.candidates.set(context, candidate)
      if (context.signal !== undefined) {
        let admissions = this.admissions.get(context.signal)
        if (admissions === undefined) this.admissions.set(context.signal, admissions = new Map<Agent, PlanCandidate>())
        const previous = admissions.get(agent)
        if (previous !== undefined) previous.conflict = candidate.conflict = true
        admissions.set(agent, candidate)
      }
      if (candidate.restricted) this.ensureNativeSurface(agent)
      else this.releaseNativeSurface(agent)
    })
    ctx.on('agent/created', ({ agent }) => {
      if (this.isRestricted(agent)) this.ensureNativeSurface(agent)
      this.notifyRuntimeChange()
      return undefined
    })
    ctx.on('agent/turn-stopping', ({ agent }) => {
      if (!this.isRestricted(agent)) this.releaseNativeSurface(agent)
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status !== 'idle') return
      if (this.isRestricted(agent)) this.ensureNativeSurface(agent)
      else this.releaseNativeSurface(agent)
    })
    ctx.on('agent/disposed', ({ agent }) => {
      this.releaseNativeSurface(agent)
      this.notifyRuntimeChange()
    })
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'turn/end' || (event.data.reason.kind !== 'aborted' && event.data.reason.kind !== 'error')) return
      const pending = this.pendingIntents.get(session)
      const cleared = pending?.active === false && !pending.narrate
      if (cleared) this.pendingIntents.delete(session)
      this.selections.set(session, {})
      if (cleared) this.notifyRuntimeChange()
    })
    // Pre-step is outside Session.append publication, so it can append the
    // log-only mode event inside an open turn without re-entering the session.
    // A failed append rejects admission and remains pending for a later step.
    ctx.on('agent/pre-step', async (
      { agent, messages, signal },
      next,
    ): Promise<PreStepDecision> => {
      const decision = await next()
      const admissions = this.admissions.get(signal)
      const candidate = admissions?.get(agent)
      admissions?.delete(agent)
      if (decision.kind === 'reject' || signal.aborted) return decision
      const pending = this.pendingIntents.get(agent.session)
      if (candidate !== undefined && (candidate.conflict || candidate.intent !== pending
        || candidate.active !== this.ownActive(agent)
        || candidate.restricted !== this.restrictedForAssembly(agent))) {
        restoreClaimed(ctx, agent, messages)
        return { kind: 'reject' }
      }
      if (pending === undefined) return decision
      const narration = this.narration(agent.session, pending.active)
      try {
        this.onBoundary(agent)
      } catch (error) {
        ctx.logger.warn('dsh-plan-mode: failed to append selected plan mode at step start: %o', error)
        restoreClaimed(ctx, agent, messages)
        return { kind: 'reject' }
      }
      if (candidate !== undefined && candidate.restricted !== this.isRestricted(agent)) {
        restoreClaimed(ctx, agent, messages)
        return { kind: 'reject' }
      }
      return !pending.narrate || narration === undefined
        ? decision
        : { ...decision, messages: [...decision.messages, narration] }
    }, { prepend: true })
    ctx.effect(() => () => {
      disposed = true
      for (const agent of this.nativeSurfaces.keys()) this.releaseNativeSurface(agent)
    }, 'dsh-plan-mode: close service lifetime')

    ctx.systemPrompt.section({
      name: 'plan:policy',
      order: ctx.systemPrompt.getSectionOrder('PLAN_POLICY'),
      text: (context) => {
        if (context.agent === undefined) return ''
        return (this.candidates.get(context)?.restricted ?? this.isRestricted(context.agent)) ? this.section : ''
      },
    })

    ctx.sessionProjections.register(planProjectionDefinition)

    // The command child activates only when a command registry is composed.
    ctx.inject(['commands'], (commandCtx) => {
      commandCtx.commands.register({
        definitionId: brandString<CommandDefinitionId>('@deepseek-ai/dsh-plan-mode'),
        name: 'plan',
        description: 'Enter or leave plan mode',
        input: { hint: '[off|message]', attachments: true },
        handler: ({ agent, rawInput, attachments }) => {
          const message = rawInput.trim()
          if (message === 'off' && attachments.length > 0) {
            return { kind: 'error', text: 'Attachments cannot accompany /plan off.' }
          }
          if (message === 'off') {
            switch (this.set(agent, false)) {
              case 'committed':
                return { kind: 'success', text: 'Plan mode off.' }
              case 'queued':
                return { kind: 'success', text: 'Leaving plan mode (applies from the next step).' }
              case 'cancelled':
                return { kind: 'success', text: 'Plan mode entry cancelled.' }
              case 'noop': {
                // Repeat the queued wording only while this session's own exit
                // still awaits the next accepted pre-step; never confuse a fork's
                // inherited seed prefix with an uncommitted exit.
                const pending = this.pendingIntents.get(agent.session)
                if (pending?.active === false && this.ownActive(agent)) {
                  return { kind: 'success', text: 'Leaving plan mode (applies from the next step).' }
                }
                if (this.hasRestrictedOwner(agent)) {
                  return {
                    kind: 'error',
                    text: 'Plan mode is inherited from an owning parent session; use /plan off in the parent session.',
                  }
                }
                return { kind: 'success', text: 'Plan mode is already inactive.' }
              }
            }
          }
          const outcome = this.set(agent, true)
          if (message !== '' || attachments.length > 0) {
            agent.steer(createUserMessage({
              content: [
                ...attachments,
                ...(message === '' ? [] : [{ type: 'text' as const, text: message }]),
              ],
              source: { kind: 'user' },
            }))
          }
          return {
            kind: 'success',
            text: outcome === 'committed'
              ? 'Plan mode on. Use /plan off to leave.'
              : 'Entering plan mode (applies from the next step). Use /plan off to leave.',
          }
        },
      })
    })

    ctx.tools.register(defineTool({
      name: EXIT_PLAN_MODE,
      description: EXIT_DESCRIPTION,
      planAccess: 'interaction',
      parameters: {
        plan: { type: 'string', required: true, description: 'The complete plan, as markdown, starting with a # heading that names it.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            approved: { type: 'boolean', required: true },
          },
        },
        render: (_args, { approved }) => [{
          type: 'text',
          text: approved
            ? 'Plan approved — plan mode exited; carry out the plan starting with your next step.'
            : 'The user dismissed the plan review to reply in their own words; plan mode remains active.',
        }],
      },
      execute: async (args, exec) => {
        const agent = exec.agent
        if (agent === undefined) throw new Error(`${EXIT_PLAN_MODE} requires a calling agent (no session to switch)`)
        if (!this.ownActive(agent)) {
          throw new Error(`${EXIT_PLAN_MODE} is only available in plan mode`)
        }
        if (!/^#\s+\S/.test(args.plan.trim())) {
          throw new Error(`${EXIT_PLAN_MODE} requires a non-empty markdown plan starting with a # heading`)
        }
        const interaction = ctx.get('userQuestions')
        if (interaction === undefined) {
          throw new Error('no user-questions channel is available to review the plan; ask the user to switch the session mode instead')
        }
        let answer: AskUserQuestionAnswer
        const selection = this.selections.get(agent.session)
        try {
          answer = await interaction.ask({
            questions: [{
              id: REVIEW_ID,
              header: 'Plan review',
              question: 'Approve this plan and leave plan mode?',
              detail: args.plan,
              options: [
                { label: APPROVE_LABEL, description: 'Leave plan mode; the plan is carried out from the next step.' },
                { label: KEEP_PLANNING_LABEL, description: 'Stay in plan mode; feedback goes back to the model.' },
              ],
              // Presentation only: a capable UI renders the plan as a review
              // decision instead of a generic question, and answers with one of
              // the labels above either way.
              intent: { kind: 'plan-review', approve: APPROVE_LABEL, callId: exec.callId },
            }],
            agent,
            signal: exec.signal,
          })
        } catch (cause: unknown) {
          // A dismissed review is not a failed one: the user took the turn back
          // to say something the two options do not cover, so the turn ends
          // here instead of spending a model request on waiting. An abort (turn
          // cancel, provider teardown) keeps its own failure.
          if (cause instanceof UserQuestionError && cause.code === 'ASK_CANCELLED') {
            exec.concludeTurn()
            return { approved: false }
          }
          throw cause
        }
        // A review may outlive this plugin fiber. Without its pre-step listener,
        // an approved selection could never be appended, so fail and keep planning.
        if (disposed) {
          throw new Error('the plan-mode service was reloaded while the plan was under review; present the plan again')
        }
        exec.signal.throwIfAborted()
        if (this.selections.get(agent.session) !== selection) {
          throw new Error('plan mode was selected again while the plan was under review; present the plan again')
        }
        const reviewItems = answer.answers.filter(entry => entry.id === REVIEW_ID)
        const item = reviewItems.length === 1 ? reviewItems[0] : undefined
        if (item?.selected.length !== 1 || item.selected[0] !== APPROVE_LABEL || item.custom !== undefined) {
          const feedback = item?.custom ?? ''
          throw new Error(feedback === ''
            ? 'The user chose to keep planning; revise the plan and present it again.'
            : `The user chose to keep planning; their feedback: ${feedback}`)
        }
        // Keep plan guidance for the rest of this assistant tool batch. The
        // silent selection commits only after the next candidate is accepted.
        this.pendingIntents.set(agent.session, { active: false, narrate: false })
        this.notifyRuntimeChange()
        return { approved: true }
      },
      presentCall: args => ({
        card: 'generic',
        title: firstHeading(args.plan) ?? 'Plan',
        kind: 'other',
        content: [{ type: 'text', text: args.plan }],
      }),
      presentResult: (_args, result) => ({
        card: 'generic',
        title: 'Plan review',
        content: result.content,
      }),
    }))
  }

  private hasOpenTurn(session: Session): boolean {
    const state = this.ctx.sessionProjections.stateOf(session, 'turnBoundary')
    if (state === undefined) throw new Error('plan-mode requires the turnBoundary session projection')
    return state.openTurnStartSeq !== null
  }

  private loggedActiveAtLastHeader(session: Session): boolean | undefined {
    return this.planState(session).activeAtLastHeader ?? undefined
  }

  /** Read the required plan projection state or fail at the first service access. */
  private planState(session: Session): PlanUnitState {
    const state = this.ctx.sessionProjections.stateOf(session, 'plan')
    if (state === undefined) throw new Error('plan-mode requires the plan session projection')
    return state
  }

  /**
   * Read the logged plan state and any selected state awaiting the next
   * accepted in-turn pre-step.
   *
   * @param agent The agent to read.
   * @returns Current logged state plus a pending selection, when present.
   */
  get(agent: Agent): { active: boolean; pending?: boolean } {
    const active = this.ownActive(agent)
    const pending = this.pendingIntents.get(agent.session)
    return pending === undefined ? { active } : { active, pending: pending.active }
  }

  /**
   * Whether this Agent or an exact live runtime owner is in or entering plan mode.
   * @param agent The agent whose plan-mode restriction is read.
   * @returns Whether this agent or an exact live runtime owner in its chain is in or entering plan mode.
   */
  isRestricted(agent: Agent): boolean {
    return this.restricted(agent, false)
  }

  /** A proposed exit affects assembly only; dispatch remains restricted until commit. */
  private restrictedForAssembly(agent: Agent): boolean {
    return this.restricted(agent, true)
  }

  private restricted(agent: Agent, proposed: boolean): boolean {
    const agents = this.ctx.get('agents')
    const seen = new Set<Agent>()
    let current = agent
    while (!seen.has(current)) {
      if (agents !== undefined && agents.get(current.id) !== current) return false
      seen.add(current)
      const plan = this.effectivePlan(current)
      const state = plan?.get(current)
      if (state !== undefined
        && (proposed && current === agent ? (state.pending ?? state.active) : (state.active || state.pending === true))) return true
      const childId: Agent['id'] = current.id
      const parent: Agent | undefined = agents?.list().find(owner => agents.isOwnedBy(childId, owner))
      if (parent === undefined) return false
      current = parent
    }
    return false
  }

  /** Read the Plan owner of this exact Agent, including an isolated preset service. */
  private effectivePlan(agent: Agent): PlanModeController | undefined {
    const configured: unknown = agent.ctx.get('agentPresets')
    const presets = configured !== null && typeof configured === 'object' && 'serviceFor' in configured
      && typeof configured.serviceFor === 'function' ? configured as PlanPresetLookup : undefined
    const selected = presets?.serviceFor(agent, 'planMode') ?? agent.ctx.get('planMode')
    if (selected === undefined) return undefined
    const reflected: unknown = Reflect.get(selected, symbols.original)
    const original = (reflected ?? selected) as PlanModeController
    return original.ctx.fiber.state === FiberState.ACTIVE ? original : undefined
  }

  /**
   * Subscribe to runtime plan-mode transitions (parent mode switches, pending-intent
   * changes, and agent ownership creation/disposal) so control streams can push
   * derived child updates without fabricating child session events.
   *
   * @param listener - Zero-argument callback invoked synchronously after transitions.
   * @returns Unsubscribe callback.
   */
  subscribe(listener: () => void): () => void {
    this.runtimeListeners.add(listener)
    return () => {
      this.runtimeListeners.delete(listener)
    }
  }

  private notifyRuntimeChange(): void {
    for (const listener of [...this.runtimeListeners]) {
      try {
        listener()
      } catch (error) {
        this.ctx.logger.warn('dsh-plan-mode: runtime listener failed: %o', error)
      }
    }
  }

  /**
   * Whether a live runtime owner ancestor (`agents.isOwnedBy`) of `agent` is
   * currently in or entering plan mode.
   *
   * @param agent - The agent whose live owning lineage is checked.
   * @returns `true` when any live owner above `agent` restricts it to plan mode.
   */
  hasRestrictedOwner(agent: Agent): boolean {
    const agents = this.ctx.get('agents')
    if (agents === undefined || agents.get(agent.id) !== agent) return false
    const childId: Agent['id'] = agent.id
    const parent: Agent | undefined = agents.list().find(owner => agents.isOwnedBy(childId, owner))
    if (parent === undefined) return false
    return this.restricted(parent, false)
  }

  /**
   * Compute the live wire projection for `agent`, combining its own logged/pending
   * plan mode with any runtime-inherited restriction from live owning parent sessions
   * without mutating or fabricating events in `agent.session`.
   *
   * @param agent - Live Agent whose effective plan projection is computed.
   * @param base - Optional already-read wire projection from `sessionProjections`.
   * @returns Enriched {@link PlanProjection} carrying `effectiveActive` and `inheritedActive`.
   */
  effectiveProjection(agent: Agent, base?: PlanProjection): PlanProjection {
    const state = this.planState(agent.session)
    const ignoreSeed = this.isOwnedOrSubagentFork(agent)
    const active = ignoreSeed ? (state.ownActive ?? false) : (base?.active ?? state.active)
    const pendingIntent = this.pendingIntents.get(agent.session)
    const ownWanted = ignoreSeed
      ? (state.ownRunning?.wanted ?? state.ownWanted ?? null)
      : (state.running?.wanted ?? state.wanted)
    const loggedPending = base !== undefined && !ignoreSeed
      ? base.pending
      : (ownWanted !== null && ownWanted !== active)
    const pending = pendingIntent !== undefined ? pendingIntent.active !== active : loggedPending
    const inheritedActive = this.hasRestrictedOwner(agent)
    const ownTarget = pending ? !active : active
    const effectiveActive = ownTarget || inheritedActive
    return {
      active,
      pending,
      effectiveActive,
      inheritedActive,
    }
  }

  /**
   * Whether this Agent's session carries a fork-inherited prefix that belongs to a
   * subagent or a live owning parent (`!session.isOwnSeq(seq)` for `seq < inheritedEventCount`).
   */
  private isOwnedOrSubagentFork(agent: Agent): boolean {
    if (agent.session.inheritedEventCount === 0) return false
    if (agent.session.header.origin === 'subagent') return true
    const agents = this.ctx.get('agents')
    return Boolean(agents?.list().some(owner => agents.isOwnedBy(agent.id, owner)))
  }

  /** Owned forks inherit their owner's restriction, while their own selections remain independent. */
  private ownActive(agent: Agent): boolean {
    const state = this.planState(agent.session)
    if (!this.isOwnedOrSubagentFork(agent)) return state.active
    return state.ownActive ?? false
  }

  /** Switch only the exact agent to native tools; its scope owns the override. */
  private ensureNativeSurface(agent: Agent): void {
    if (this.nativeSurfaces.has(agent) || this.ctx.tools.get('run_code', agent) === undefined) return
    const surface: { dispose?: () => void; released: boolean } = { released: false }
    this.nativeSurfaces.set(agent, surface)
    try {
      const dispose = agent.ctx.tools.presentAs('native')
      if (surface.released) dispose()
      else surface.dispose = dispose
    } catch (error) {
      if (this.nativeSurfaces.get(agent) === surface) this.nativeSurfaces.delete(agent)
      throw error
    }
  }

  /** Restore the agent's existing presentation after the current step is finished. */
  private releaseNativeSurface(agent: Agent): void {
    const surface = this.nativeSurfaces.get(agent)
    if (surface === undefined) return
    this.nativeSurfaces.delete(agent)
    surface.released = true
    surface.dispose?.()
  }

  /**
   * Select whether plan mode should be active. Between turns the method
   * appends the change immediately because no in-turn pre-step will run until
   * another prompt starts a turn. The open-turn fold is the idle signal:
   * agent status stays `running` through post-turn checkpointing, when no
   * further in-turn pre-step runs. During an open turn the selection remains
   * pending until the next accepted in-turn pre-step. Repeated selection of
   * the current or already-pending state is a no-op.
   *
   * @param agent The agent to switch.
   * @param active Whether plan mode should be active.
   * @returns what happened: `committed` (logged now), `queued` (awaiting the
   * next accepted in-turn pre-step), `cancelled` (an opposite pending selection
   * was cleared; the logged state already matches), or `noop` (already in that
   * state).
   */
  set(agent: Agent, active: boolean): 'committed' | 'queued' | 'cancelled' | 'noop' {
    this.selections.set(agent.session, {})
    const transition = this.transitions.get(agent)
    if (transition !== undefined) {
      if (transition === active) return 'noop'
      throw new Error('plan-mode transition is already in progress')
    }
    this.transitions.set(agent, active)
    let outcome: 'committed' | 'queued' | 'cancelled' | 'noop' = 'noop'
    try {
      outcome = this.setDuringTransition(agent, active)
      return outcome
    } finally {
      this.transitions.delete(agent)
      if (outcome !== 'noop') this.notifyRuntimeChange()
    }
  }

  private setDuringTransition(agent: Agent, active: boolean): 'committed' | 'queued' | 'cancelled' | 'noop' {
    const session = agent.session
    const pending = this.pendingIntents.get(session)
    const target = pending?.active ?? this.ownActive(agent)
    if (active === target) return 'noop'
    if (this.hasOpenTurn(session)) {
      this.pendingIntents.set(session, { active, narrate: true })
      return this.ownActive(agent) === active ? 'cancelled' : 'queued'
    }
    // No open turn: commit now. Delete only after append succeeds so a
    // failed durable write leaves the selection retryable, not dropped.
    if (active === this.ownActive(agent)) {
      this.pendingIntents.delete(session)
      if (active) this.ensureNativeSurface(agent)
      else this.releaseNativeSurface(agent)
      return 'cancelled'
    }
    const hadNativeSurface = this.nativeSurfaces.has(agent)
    if (active) this.ensureNativeSurface(agent)
    try {
      session.append('plan/mode', { active })
    } catch (error) {
      if (!hadNativeSurface) this.releaseNativeSurface(agent)
      throw error
    }
    this.pendingIntents.delete(session)
    if (!active) this.releaseNativeSurface(agent)
    const narration = this.narration(session, active)
    if (narration !== undefined) agent.inject(narration)
    return 'committed'
  }

  /** Commit the selection represented by the accepted candidate assembly. */
  private onBoundary(agent: Agent): void {
    const session = agent.session
    const pending = this.pendingIntents.get(session)
    if (pending === undefined) return
    const target = pending.active
    if (target === this.ownActive(agent)) {
      this.pendingIntents.delete(session)
      this.notifyRuntimeChange()
      return
    }
    session.append('plan/mode', { active: target })
    // Delete only after append succeeds so a later accepted in-turn pre-step
    // can retry a failed durable write.
    if (this.pendingIntents.get(session) === pending) this.pendingIntents.delete(session)
    this.notifyRuntimeChange()
  }

  /** Build a user-switch notice when the last logged header described the other mode. */
  private narration(session: Session, target: boolean): UserMessage | undefined {
    const told = this.loggedActiveAtLastHeader(session)
    if (told === undefined || told === target) return
    const text = target
      ? 'The user switched this session to plan mode.'
      : 'The user switched this session back to the default mode.'
    return createUserMessage({
      content: [{ type: 'text', text }],
      // The narration is already one sentence, so it is its own summary.
      source: { kind: 'plan-mode', form: 'notice', summary: text },
    })
  }
}

export default PlanModeController
