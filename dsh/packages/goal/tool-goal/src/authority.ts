/** Execution-time authority checks for the model-facing goal tools. */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GoalRef, GoalView } from '@deepseek-ai/dsh-goal'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { SessionSeq } from '@deepseek-ai/dsh-session'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-session-projection'

/** The calling agent plus the open-turn start seq used for authority checks. */
export interface GoalToolExecution {
  readonly agent: Agent
  readonly openTurnStartSeq: SessionSeq
}

/** An admitted Web prompt or a goal round requiring the driver's terminal check. */
export type GoalToolAuthority =
  | { readonly kind: 'direct-human' }
  | { readonly kind: 'goal-round'; readonly goal: GoalView }

/** Throw one structured tool-policy failure. */
function reject(message: string, code = 'GOAL_TOOL_AUTHORITY_REQUIRED'): never {
  throw new HarnessError(message, code)
}

/** Resolve the current open-turn start seq from the incremental turn boundary projection. */
function openTurnStartSeq(
  ctx: Context,
  agent: Agent,
): SessionSeq {
  const boundary = ctx.sessionProjections.stateOf(agent.session, 'turnBoundary')
  if (boundary === undefined || boundary.openTurnStartSeq === null) {
    reject('goal tools require an open model turn', 'GOAL_TOOL_DRIVER_REQUIRED')
  }
  return boundary.openTurnStartSeq
}

/**
 * Resolve and authenticate the calling agent and its driver boundary.
 * @param ctx - Context carrying the live agent registry.
 * @param exec - Tool execution metadata supplied by the registry.
 * @returns The authenticated agent and open-turn boundary.
 */
export function goalToolExecution(ctx: Context, exec: ToolRunContext): GoalToolExecution {
  const agent = exec.agent
  if (agent === undefined) {
    return reject('goal tools require a calling agent', 'GOAL_TOOL_AGENT_REQUIRED')
  }
  if (ctx.agents.get(agent.id) !== agent || agent.status !== 'running'
    || ctx.agents.currentInitiator() !== agent) {
    return reject(
      'goal tools require the exact live calling agent inside its active driver',
      'GOAL_TOOL_DRIVER_REQUIRED',
    )
  }
  return { agent, openTurnStartSeq: openTurnStartSeq(ctx, agent) }
}

/**
 * Whether the current root-agent turn contains an exact admitted owner direct human prompt.
 */
function hasDirectHumanInput(ctx: Context, execution: GoalToolExecution, ref: GoalRef | null): boolean {
  if (!ctx.agents.roots().includes(execution.agent)) return false
  return ctx.goals.findDirectPromptAdmission(execution.agent, execution.openTurnStartSeq, ref) !== undefined
}

/**
 * Require an admitted owner direct human prompt for one exact Goal state.
 * @param ctx - Context carrying the live agent graph.
 * @param execution - Authenticated current tool execution.
 * @param ref - exact current goal revision, or null before creation.
 */
export function requireDirectHuman(ctx: Context, execution: GoalToolExecution, ref: GoalRef | null): void {
  if (hasDirectHumanInput(ctx, execution, ref)) return
  reject('this goal operation requires an admitted owner direct human prompt on a top-level agent')
}

/**
 * Resolve an admitted direct human prompt or a Goal candidate for the driver's terminal check.
 * @param ctx - Context carrying live agents and goal state.
 * @param execution - Authenticated current tool execution.
 * @returns The direct human authority or Goal candidate.
 */
export function completionAuthority(ctx: Context, execution: GoalToolExecution): GoalToolAuthority {
  const goal = ctx.goals.get(execution.agent)
  if (goal !== undefined) {
    const ref = { id: goal.id, revision: goal.revision }
    if (hasDirectHumanInput(ctx, execution, ref)) return { kind: 'direct-human' }
    return { kind: 'goal-round', goal }
  }
  return reject('complete and blocked require a direct human turn or the current goal round')
}
