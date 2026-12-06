/**
 * Pure types of the plan domain: the ONE home of the `plan` projection-key
 * declaration, free of this package's host-side value imports (cordis,
 * dsh-tools, dsh-agent). Two namespace projections serve it — `./types` for
 * host consumers and `./client` for client aggregates — with zero content
 * duplication.
 *
 * @module @deepseek-ai/dsh-plan-mode/types
 */

import type { CommandId } from '@deepseek-ai/dsh-commands/brand'

/**
 * The plan projection's wire value. `active` is the logged state in force
 * (the last own `plan/mode`, inactive before the first); `pending` is true while
 * a logged `/plan` selection targets a state other than `active`, has not
 * failed through its paired `command/done`, and no later `plan/mode` event has
 * recorded that state. When a live Agent is bound, `effectiveActive` and
 * `inheritedActive` expose runtime-owned restriction from live parent sessions
 * without writing synthetic events to child session logs. Capability absence
 * (plan-mode not composed) is the key's absence, never a value.
 */
export interface PlanProjection {
  /** Own logged plan mode for this session. */
  active: boolean
  /** Whether an own selection targets the opposite of `active`. */
  pending: boolean
  /** Effective plan target (`(pending ? !active : active) || inheritedActive === true`) when live. */
  effectiveActive?: boolean | undefined
  /** True while a live owning parent session restricts this session to plan mode. */
  inheritedActive?: boolean | undefined
}

/** Host state used to derive {@link PlanProjection}. */
export interface PlanUnitState {
  /** Logged plan mode. */
  active: boolean
  /** The selection's target mode; null when no selection is outstanding. */
  wanted: boolean | null
  /** The latest plan command awaiting its paired settlement. */
  running: { commandId: CommandId; wanted: boolean } | null
  /** Active state recorded by the latest `request/header`, or null. */
  activeAtLastHeader: boolean | null
  /** Fork-inherited prefix length (`inheritedEventCount`); events below this seq came from the seed. */
  ownFromSeq?: number | undefined
  /** Whether seed-prefix plan events (`seq < ownFromSeq`) are excluded from `active` (`origin === 'subagent'`). */
  ignoreSeedPrefix?: boolean | undefined
  /** Own logged `plan/mode` state folded strictly from own events (`seq >= ownFromSeq`). */
  ownActive?: boolean | undefined
  /** Own `/plan` selection target folded strictly from own events (`seq >= ownFromSeq`). */
  ownWanted?: boolean | null | undefined
  /** Own running `/plan` command folded strictly from own events (`seq >= ownFromSeq`). */
  ownRunning?: { commandId: CommandId; wanted: boolean } | null | undefined
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    /** Host plan-mode fold state. */
    plan: PlanUnitState
  }
  interface SessionProjectionMap {
    /** Plan collaboration state folded from the plan command lifecycle and `plan/mode` events. */
    plan: PlanProjection
  }
}
