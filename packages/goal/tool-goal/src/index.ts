/**
 * Model-facing `get_goal`, `create_goal`, and `update_goal` tools over the
 * persisted same-session goal domain.
 * @module @deepseek-ai/dsh-tool-goal
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import { GoalId } from '@deepseek-ai/dsh-goal'
import type { GoalRef, GoalView } from '@deepseek-ai/dsh-goal'
import { boundContextSummary, createUserMessage, HarnessError } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'tool-goal': { kind: 'tool-goal' } & ContextFormed
  }
}

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { GenericCallView } from '@deepseek-ai/dsh-tools'
import {
  completionAuthority,
  goalToolExecution,
  requireDirectHuman,
} from './authority.ts'
import { renderWrapupContext } from './wrapup.ts'

export const name = 'tool-goal'
export const inject = ['agents', 'goals', 'tools', 'systemPrompt', 'sessionProjections']

/** Model policy and hard lower bounds for goal-state updates. */
export interface Config {
  /** Minimum admitted goal rounds before the model may self-report `blocked`. */
  blockedAfterConsecutiveRounds?: number
}

/** Schemastery config for the goal-tool policy. */
export const Config: z<Config> = z.object({
  blockedAfterConsecutiveRounds: z.number().step(1).min(1).default(3),
})

/** Fully materialized tool policy. */
interface ResolvedConfig {
  readonly blockedAfterConsecutiveRounds: number
}

type UpdateAction = 'edit' | 'pause' | 'resume' | 'complete' | 'blocked' | 'continue' | 'yield' | 'wait'

const UPDATE_ACTIONS: UpdateAction[] = ['edit', 'pause', 'resume', 'complete', 'blocked', 'continue', 'yield', 'wait']

const CREATE_DESCRIPTION =
  'Create a persisted goal that keeps this session working across automatic continuation rounds. '
  + 'Consider it when the direct human request calls for automatic continuation across rounds, '
  + 'even if the user did not say "goal". A long or multi-step request alone does not require a goal; '
  + 'ordinary learning, investigation, and delegation can be handled directly.'

const GET_DESCRIPTION = 'Read the current session goal, including the id and revision that update_goal requires.'

/** Canonical goal-tool output, matching the existing compact Native JSON. */
type GoalToolValue =
  | { goal: null }
  | {
    goal: {
      id: string
      revision: number
      objective: string
      phase: GoalView['phase']
      roundsStarted: number
      maxGoalRounds: number
      blockedReason?: { code: string; message: string }
    }
    activation: GoalView['activation']
  }

const GOAL_VALUE_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        goal: { type: 'null', required: true },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        goal: {
          type: 'object',
          additionalProperties: false,
          required: true,
          properties: {
            id: { type: 'string', required: true },
            revision: { type: 'integer', required: true },
            objective: { type: 'string', required: true },
            phase: { type: 'string', required: true, enum: ['active', 'paused', 'blocked', 'complete'] },
            roundsStarted: { type: 'integer', required: true },
            maxGoalRounds: { type: 'integer', required: true },
            blockedReason: {
              type: 'object',
              additionalProperties: false,
              properties: {
                code: { type: 'string', required: true },
                message: { type: 'string', required: true },
              },
            },
          },
        },
        activation: { type: 'string', required: true, enum: ['armed', 'disarmed'] },
      },
    },
  ],
} as const

/** Render policy guidance with its deployment-selected blocked threshold. */
function guidance(blockedAfter: number): string {
  return 'create_goal may infer goal intent from a direct human request only when the request calls for automatic cross-round continuation; ordinary multi-step requests, investigation, or delegation do not need a goal. '
    + 'Resume or fork disarms an active goal; read get_goal first if available before continuing or acting on it, and never resume an unrelated goal or raise max_goal_rounds without explicit user approval. '
    + 'paused goals cannot be resumed with update_goal — direct the user to a goal resume control when rounds remain. '
    + `Mark complete only when the objective is genuinely achieved; mark autonomous blocked only after the same condition persists for at least ${blockedAfter} consecutive goal rounds (threshold skipped on explicit human request). `
    + 'Before an automatic round ends with authorized work remaining, call get_goal and submit update_goal(continue|yield|wait, decision_round=roundsStarted); an undecided goal disarms automatically and held unverified input needs owner Web approval or the UI control.'
}

/** Validate config even when apply is called directly outside Loader normalization. */
function resolveConfig(config: Config): ResolvedConfig {
  const blockedAfter = config.blockedAfterConsecutiveRounds ?? 3
  if (!Number.isSafeInteger(blockedAfter) || blockedAfter < 1) {
    throw new TypeError('blockedAfterConsecutiveRounds must be a positive safe integer')
  }
  return { blockedAfterConsecutiveRounds: blockedAfter }
}

/** Whether optional text is meaningful rather than a strict-schema empty filler. */
function hasText(value: string | undefined): value is string {
  return value !== undefined && value !== ''
}

/** Whether an optional round cap is meaningful rather than a strict-schema zero filler. */
function hasRoundCap(value: number | undefined): value is number {
  return value !== undefined && value !== 0
}

/** Build the exact compare-and-set ref from model arguments. */
function goalRef(goalId: string, revision: number): GoalRef {
  if (goalId.length === 0 || goalId !== goalId.trim()
    || !Number.isSafeInteger(revision) || revision < 1) {
    throw new HarnessError(
      'goal_id must be non-empty and revision must be a positive safe integer',
      'GOAL_TOOL_INVALID_UPDATE',
    )
  }
  return { id: GoalId(goalId), revision }
}

/** Stable compact model result; activation is an observation, not replay state. */
function goalValue(goal: GoalView | undefined): GoalToolValue {
  if (goal === undefined) return { goal: null }
  return {
    goal: {
      id: goal.id,
      revision: goal.revision,
      objective: goal.objective,
      phase: goal.phase,
      roundsStarted: goal.roundsStarted,
      maxGoalRounds: goal.maxGoalRounds,
      ...goal.blockedReason === undefined ? {} : {
        blockedReason: { code: goal.blockedReason.code, message: goal.blockedReason.message },
      },
    },
    activation: goal.activation,
  }
}

/** Reusable canonical output declaration for all three goal controls. */
const GOAL_OUTPUT = {
  schema: GOAL_VALUE_SCHEMA,
  render: (_args: unknown, value: GoalToolValue) => [{ type: 'text' as const, text: JSON.stringify(value) }],
}

/** Generic, args-only pending presentation shared by the goal tools. */
function present(title: string, kind: 'read' | 'other', rawInput?: unknown): GenericCallView {
  return { card: 'generic', title, kind, ...rawInput === undefined ? {} : { rawInput } }
}

/** Register the three Codex-shaped goal tools and their shared policy section. */
export function apply(ctx: Context, config: Config): void {
  const resolved = resolveConfig(config)
  ctx.systemPrompt.section({
    name: 'tool:goal',
    order: ctx.systemPrompt.getSectionOrder('TOOL_GOAL'),
    text: guidance(resolved.blockedAfterConsecutiveRounds),
  })

  ctx.tools.register(defineTool({
    name: 'get_goal',
    description: GET_DESCRIPTION,
    parameters: {},
    planAccess: 'read',
    output: GOAL_OUTPUT,
    execute(_args, exec) {
      const execution = goalToolExecution(ctx, exec)
      return Promise.resolve(goalValue(ctx.goals.get(execution.agent)))
    },
    presentCall: () => present('Read current goal', 'read'),
  }))

  ctx.tools.register(defineTool({
    name: 'create_goal',
    description: CREATE_DESCRIPTION,
    parameters: {
      objective: {
        type: 'string',
        required: true,
        description: 'The concrete completion objective inferred from the direct human request.',
      },
      max_goal_rounds: {
        type: 'number',
        description: 'Optional positive safe-integer limit on automatic continuation rounds.',
      },
    },
    output: GOAL_OUTPUT,
    execute(args, exec) {
      const execution = goalToolExecution(ctx, exec)
      const current = ctx.goals.get(execution.agent)
      requireDirectHuman(ctx, execution, current === undefined ? null : { id: current.id, revision: current.revision })
      exec.signal.throwIfAborted()
      const goal = ctx.goals.withDirectPromptMutation(execution.agent, execution.openTurnStartSeq,
        current === undefined ? null : current, () => ctx.goals.create(execution.agent, {
          objective: args.objective,
          ...args.max_goal_rounds === undefined ? {} : { maxGoalRounds: args.max_goal_rounds },
        }))
      return Promise.resolve(goalValue(goal))
    },
    presentCall: args => present('Create goal', 'other', args.objective),
  }))

  ctx.tools.register(defineTool({
    name: 'update_goal',
    description: 'Update the current goal.',
    parameters: {
      goal_id: { type: 'string', required: true, description: 'Exact id returned by get_goal.' },
      revision: { type: 'number', required: true, description: 'Exact positive revision returned by get_goal.' },
      action: {
        type: 'string',
        required: true,
        enum: UPDATE_ACTIONS,
        description: 'edit, pause, and resume require a direct top-level human request. resume can rearm an active-but-disarmed '
          + 'or blocked goal only while the round cap has remaining capacity; a paused goal must be resumed by the user '
          + 'through an available goal control. complete and blocked are also allowed during an automatic continuation '
          + 'of this goal; the minimum round count applies only to autonomous blocked calls. continue, yield, and wait '
          + 'decide only the current continuation boundary and require decision_round.',
      },
      objective: { type: 'string', description: 'Replacement objective; valid only with action edit.' },
      max_goal_rounds: { type: 'number', description: 'Replacement cap; valid only with action edit.' },
      decision_round: { type: 'integer', description: 'For continue, yield, or wait: the current roundsStarted value from get_goal.' },
      blocked_reason: {
        type: 'string',
        description: 'Required only with action blocked: the concrete condition blocking progress. For an automatic goal round, describe the condition that persisted for the required consecutive rounds.',
      },
    },
    output: GOAL_OUTPUT,
    async execute(args, exec) {
      const execution = goalToolExecution(ctx, exec)
      const ref = goalRef(args.goal_id, args.revision)
      const replacements = {
        ...hasText(args.objective) ? { objective: args.objective } : {},
        ...hasRoundCap(args.max_goal_rounds) ? { maxGoalRounds: args.max_goal_rounds } : {},
      }
      if (args.action === 'continue' || args.action === 'yield' || args.action === 'wait') {
        if (args.decision_round === undefined || !Number.isSafeInteger(args.decision_round) || args.decision_round < 0
          || hasText(args.objective) || hasRoundCap(args.max_goal_rounds) || hasText(args.blocked_reason)) {
          throw new HarnessError(
            'continue, yield, and wait require a non-negative decision_round and no replacement or blocker fields',
            'GOAL_TOOL_INVALID_UPDATE',
          )
        }
        const decision = await agentEvents(ctx, execution.agent).serial('goal/decision', {
          ref,
          round: args.decision_round,
          turnStartSeq: execution.openTurnStartSeq,
          action: args.action,
        })
        if (decision === undefined) {
          throw new HarnessError('goal continuation driver is unavailable', 'GOAL_DECISION_UNAVAILABLE')
        }
        if (!decision.accepted) throw new HarnessError(decision.reason, 'GOAL_DECISION_REJECTED')
        return goalValue(ctx.goals.get(execution.agent))
      }
      if (args.action === 'edit') {
        requireDirectHuman(ctx, execution, ref)
        if (hasText(args.blocked_reason)) {
          throw new HarnessError('blocked_reason is valid only with action blocked', 'GOAL_TOOL_INVALID_UPDATE')
        }
        exec.signal.throwIfAborted()
        const goal = ctx.goals.withDirectPromptMutation(execution.agent, execution.openTurnStartSeq, ref,
          () => ctx.goals.edit(execution.agent, ref, replacements))
        return Promise.resolve(goalValue(goal))
      }
      if (args.action === 'pause' || args.action === 'resume') {
        requireDirectHuman(ctx, execution, ref)
        if (hasText(args.objective) || hasRoundCap(args.max_goal_rounds) || hasText(args.blocked_reason)) {
          throw new HarnessError(
            'objective and max_goal_rounds are valid only with action edit; blocked_reason is valid only with action blocked',
            'GOAL_TOOL_INVALID_UPDATE',
          )
        }
        const current = ctx.goals.get(execution.agent)
        exec.signal.throwIfAborted()
        if (args.action === 'resume' && current?.id === ref.id && current.revision === ref.revision
          && current.phase === 'paused') {
          throw new HarnessError(
            'the model cannot resume a paused goal; the user must resume it',
            'GOAL_TOOL_RESUME_PAUSED',
          )
        }
        if (args.action === 'resume') {
          const check = await agentEvents(ctx, execution.agent).serial('goal/model-resume', {
            ref, turnStartSeq: execution.openTurnStartSeq, signal: exec.signal,
          })
          if (check?.kind === 'rejected') throw new HarnessError(check.reason, 'GOAL_DECISION_PENDING')
          if (check?.kind === 'resumed') return goalValue(check.goal)
          throw new HarnessError('goal continuation driver is unavailable', 'GOAL_DECISION_UNAVAILABLE')
        }
        const goal = ctx.goals.withDirectPromptMutation(execution.agent, execution.openTurnStartSeq, ref,
          () => ctx.goals.pause(execution.agent, ref))
        return Promise.resolve(goalValue(goal))
      }
      const authority = completionAuthority(ctx, execution)
      if (hasText(args.objective) || hasRoundCap(args.max_goal_rounds)) {
        throw new HarnessError(
          'objective and max_goal_rounds are valid only with action edit',
          'GOAL_TOOL_INVALID_UPDATE',
        )
      }
      if (args.action === 'complete' && hasText(args.blocked_reason)) {
        throw new HarnessError('blocked_reason is valid only with action blocked', 'GOAL_TOOL_INVALID_UPDATE')
      }
      if (args.action === 'blocked'
        && (args.blocked_reason === undefined || args.blocked_reason.trim().length === 0)) {
        throw new HarnessError('blocked_reason is required with action blocked', 'GOAL_TOOL_INVALID_UPDATE')
      }
      if (args.action === 'blocked' && authority.kind === 'goal-round'
        && authority.goal.roundsStarted < resolved.blockedAfterConsecutiveRounds) {
        throw new HarnessError(
          `blocked requires at least ${resolved.blockedAfterConsecutiveRounds} consecutive goal rounds; `
          + `current round is ${authority.goal.roundsStarted}`,
          'GOAL_TOOL_BLOCK_THRESHOLD',
        )
      }
      let goal: GoalView
      if (authority.kind === 'direct-human') {
        exec.signal.throwIfAborted()
        goal = ctx.goals.withDirectPromptMutation(execution.agent, execution.openTurnStartSeq, ref,
          () => args.action === 'complete'
            ? ctx.goals.complete(execution.agent, ref)
            : ctx.goals.block(execution.agent, ref, { code: 'model-reported', message: args.blocked_reason as string }))
      } else {
        const result = await agentEvents(ctx, execution.agent).serial('goal/round-authority', {
          ref,
          round: authority.goal.roundsStarted,
          turnStartSeq: execution.openTurnStartSeq,
          action: args.action,
          signal: exec.signal,
          ...args.action === 'blocked' ? { blockedReason: args.blocked_reason as string } : {},
        })
        if (result === undefined) throw new HarnessError('goal continuation driver is unavailable', 'GOAL_DECISION_UNAVAILABLE')
        if (!result.accepted) throw new HarnessError(result.reason, 'GOAL_TOOL_AUTHORITY_REQUIRED')
        goal = result.goal
      }
      if (authority.kind === 'goal-round') {
        exec.deferContext(createUserMessage({
          content: args.action === 'complete'
            ? renderWrapupContext(goal.objective)
            : renderWrapupContext(goal.objective, args.blocked_reason as string),
          source: {
            kind: 'tool-goal',
            form: 'notice',
            summary: boundContextSummary(`${args.action as string}: ${goal.objective}`),
          },
        }))
      }
      return Promise.resolve(goalValue(goal))
    },
    presentCall: args => present(
      `${args.action === 'blocked' ? 'Mark' : args.action.charAt(0).toUpperCase() + args.action.slice(1)} goal`,
      'other',
      hasText(args.blocked_reason)
        ? args.blocked_reason
        : hasText(args.objective)
          ? args.objective
          : hasRoundCap(args.max_goal_rounds) ? args.max_goal_rounds : args.goal_id,
    ),
  }))
}
