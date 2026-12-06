/**
 * Host-side vocabulary of the goal domain: live views, durable change
 * payloads, message attribution, replay folds, and the scoped `goal/changed`
 * event. Kept separate from ./types.ts (the pure client-safe outlet) because
 * these declarations pull dsh-agent, dsh-llm, and cordis into the program —
 * the one-program-per-side layout forbids that on client aggregates.
 * @module @deepseek-ai/dsh-goal
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionSeq, UserMessage } from '@deepseek-ai/dsh-session'
import type { GoalId, GoalRef, GoalSnapshot, GoalView } from './types.ts'

/** Goal state-changing verbs recorded in the durable source change. */
export type GoalOperation =
  | 'create'
  | 'edit'
  | 'pause'
  | 'resume'
  | 'complete'
  | 'block'
  | 'clear'

/** Full-snapshot goal mutation committed by a durable `goal/change` event. */
export interface GoalSnapshotChangeMeta {
  readonly kind: 'goal/change'
  readonly version: 1
  readonly operation: Exclude<GoalOperation, 'clear'>
  readonly goal: GoalSnapshot
  readonly roundsStarted: number
  readonly createdAt: number
  readonly updatedAt: number
}

/** Tombstone retained when the current goal is cleared. */
export interface GoalClearChangeMeta {
  readonly kind: 'goal/change'
  readonly version: 1
  readonly operation: 'clear'
  readonly cleared: GoalRef
  readonly clearedAt: number
}

/** Durable change union carried by the goal domain's own session event. */
export type GoalChangeMeta = GoalSnapshotChangeMeta | GoalClearChangeMeta

/** Message attribution for admitted continuation rounds. */
export interface GoalMessageSource {
  readonly kind: 'goal'
  readonly goalId: GoalId
  readonly revision: number
  /** Positive admitted continuation round. */
  readonly round: number
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    goal: GoalMessageSource
  }
}

/** Committed user message observed within a currently open turn. */
export interface GoalOpenTurnMessage {
  readonly seq: SessionSeq
  readonly message: UserMessage
}

/** Currently open turn tracked for incremental prompt admission verification. */
export interface GoalOpenTurn {
  readonly turn: number
  readonly startSeq: SessionSeq
  readonly messages: readonly GoalOpenTurnMessage[]
}

/** Host-only incremental state tracking open turns and their committed user messages. */
export interface GoalTurnProjectionState {
  readonly openTurns: readonly GoalOpenTurn[]
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    goalTurn: GoalTurnProjectionState
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Complete post-mutation goal state or clear tombstone.
     */
    'goal/change': GoalChangeMeta
  }
}

/** Pure replay fold of durable goal facts. */
export interface FoldedGoal {
  /** Current goal, absent after a clear or before the first create. */
  readonly goal?: GoalSnapshot
  /** Highest admitted round for the current goal. */
  readonly roundsStarted: number
  /** Current goal creation time, absent without a current goal. */
  readonly createdAt?: number
  /** Current goal mutation time, absent without a current goal. */
  readonly updatedAt?: number
  /** Latest mutation ref, including a clear tombstone. */
  readonly lastRef?: GoalRef
}

/** Live notification after one durable goal mutation commits. */
export interface GoalChanged {
  readonly operation: GoalOperation
  readonly ref: GoalRef
  /** Absent for a clear tombstone. */
  readonly goal?: GoalView
}

/** The model's decision for the current same-session continuation boundary. */
export type GoalDecisionAction = 'continue' | 'yield' | 'wait'

/** The driver's admission result for a requested continuation decision. */
export type GoalDecisionResult =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason: string }

/** Direct human prompt admission channels whose prompts may authorize owner goal operations. */
export type GoalDirectPromptChannel = 'web' | 'headless' | 'acp' | 'sdk' | 'voice'

/** Non-browser local host prompt channels admitted through {@link GoalService.openHostPromptAdmission}. */
export type GoalHostPromptChannel = Exclude<GoalDirectPromptChannel, 'web'>

/** A staged direct prompt proof, owned by its exact enqueue attempt. */
export interface GoalWebPromptTicket {
  /** Commit an unchanged, still-admitted prompt; a revoked ticket stays revoked. */
  commit(): void
  /** Revoke this exact ticket, including a previously committed proof. */
  revoke(): void
}

/** One owner-authorized direct prompt invocation's in-process admission capability. */
export interface GoalWebPromptAdmission {
  /**
   * Stage one exact prompt before its enqueue, once per invocation.
   * @param agent - exact live root agent addressed by the invocation.
   * @param message - immutable message created for the invocation.
   * @returns A ticket to commit or revoke after the enqueue transaction.
   */
  stage(agent: Agent, message: UserMessage): GoalWebPromptTicket
}

/** Stable error codes for rejected goal reads and mutations. */
export type GoalErrorCode =
  | 'GOAL_AGENT_NOT_LIVE'
  | 'GOAL_NOT_FOUND'
  | 'GOAL_ALREADY_EXISTS'
  | 'GOAL_STALE_REVISION'
  | 'GOAL_INVALID_OBJECTIVE'
  | 'GOAL_INVALID_MAX_ROUNDS'
  | 'GOAL_INVALID_BLOCK_REASON'
  | 'GOAL_INVALID_EDIT'
  | 'GOAL_INVALID_TRANSITION'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Goal mutation accepted by one live agent. The matching `goal/change`
     * session event has already committed. Listener failures are contained.
     * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only that agent.
     * @param payload.agent - agent whose session owns the goal.
     * @param payload.change - fresh current projection or clear tombstone.
     * @mode emit
     */
    'goal/changed'(this: import('@deepseek-ai/dsh-scope').Scoped<Agent>, payload: { agent: Agent; change: GoalChanged }): void
    /**
     * Ask the live goal driver to decide the exact current continuation boundary.
     * @param payload.agent - exact live owner of the goal.
     * @param payload.ref - goal identity and revision presented by the caller.
     * @param payload.round - latest admitted goal round.
     * @param payload.turnStartSeq - current model turn's committed start.
     * @param payload.action - whether to continue, yield, or wait.
     * @returns The driver's admission result, or undefined when no driver serves the agent.
     * @mode serial
     */
    'goal/decision'(this: import('@deepseek-ai/dsh-scope').Scoped<Agent>, payload: {
      agent: Agent
      ref: GoalRef
      round: number
      turnStartSeq: SessionSeq
      action: GoalDecisionAction
    }): GoalDecisionResult | undefined
    /**
     * Complete or block a goal only while the exact driver round remains admitted.
     * @param payload.agent - exact live owner of the goal.
     * @param payload.ref - current goal identity and revision.
     * @param payload.round - admitted positive round.
     * @param payload.turnStartSeq - current model turn's committed start.
     * @param payload.action - requested terminal transition.
     * @param payload.blockedReason - concrete condition when blocking.
     * @param payload.signal - cancellation of the originating model tool call.
     * @returns The committed view or a refusal; undefined means no driver is available.
     * @mode serial
     */
    'goal/round-authority'(this: import('@deepseek-ai/dsh-scope').Scoped<Agent>, payload: {
      agent: Agent
      ref: GoalRef
      round: number
      turnStartSeq: SessionSeq
      action: 'complete' | 'blocked'
      blockedReason?: string
      signal: AbortSignal
    }):
      | { readonly accepted: true; readonly goal: GoalView }
      | { readonly accepted: false; readonly reason: string }
      | Promise<{ readonly accepted: true; readonly goal: GoalView } | { readonly accepted: false; readonly reason: string } | undefined>
      | undefined
    /**
     * Verify whether an autonomous goal round's claimed completion passes objective checks before committing.
     * @param payload.agent - exact live owner of the goal.
     * @param payload.ref - current goal identity and revision being completed.
     * @param payload.round - admitted positive round requesting completion.
     * @param payload.turnStartSeq - current model turn's committed start.
     * @param payload.signal - combined cancellation signal across tool call and driver unload.
     * @returns `{ passed: false, reason }` to reject completion, or `{ passed: true }` / `undefined` to continue remaining verifiers.
     * @mode serial
     */
    'goal/verify-completion'(this: import('@deepseek-ai/dsh-scope').Scoped<Agent>, payload: {
      agent: Agent
      ref: GoalRef
      round: number
      turnStartSeq: SessionSeq
      signal: AbortSignal
    }):
      | { readonly passed: true }
      | { readonly passed: false; readonly reason: string }
      | Promise<{ readonly passed: true } | { readonly passed: false; readonly reason: string } | undefined | void>
      | undefined
      | void
    /**
     * Resolve a model-origin resume while a driver-owned decision is pending.
     * @param payload.agent - exact live owner of the goal.
     * @param payload.ref - goal identity and revision presented by the caller.
     * @param payload.turnStartSeq - current model turn's committed start.
     * @param payload.signal - cancellation of the originating model tool call.
     * @returns A resumed goal or a refusal; undefined means no driver is available.
     * @mode serial
     */
    'goal/model-resume'(this: import('@deepseek-ai/dsh-scope').Scoped<Agent>, payload: {
      agent: Agent
      ref: GoalRef
      turnStartSeq: SessionSeq
      signal: AbortSignal
    }): { readonly kind: 'resumed'; readonly goal: GoalView } | { readonly kind: 'rejected'; readonly reason: string } | undefined
  }
}
