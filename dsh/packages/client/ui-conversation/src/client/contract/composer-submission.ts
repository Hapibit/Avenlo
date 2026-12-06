/** Composer submission modes and their shared delivery policy. */

import type { BusyEnterBehavior } from '../../submission-settings.ts'

export type { BusyEnterBehavior } from '../../submission-settings.ts'

/** Delivery mode requested for one ordinary composer message. */
export type InputSubmitMode = BusyEnterBehavior

/** Keyboard gesture whose delivery mode the submission policy resolves. */
export type ComposerSubmitGesture = 'enter' | 'accelerated'

/**
 * Resolve the delivery mode used by the editor and composer controls. Plain
 * Enter and the Send button use the same gesture. AgentLoop handles delivery
 * if the steer window closes before the request arrives.
 * @param preferred - live busy-Enter preference.
 * @param running - whether the addressed agent is busy.
 * @param gesture - plain Enter or the Cmd/Ctrl-accelerated chord.
 * @param steeringAvailable - whether the session transport supports steering.
 * @returns Queue outside steer-capable busy state, the preferred mode for Enter, or its opposite for accelerated Enter.
 */
export function resolveSubmitMode(
  preferred: BusyEnterBehavior,
  running: boolean,
  gesture: ComposerSubmitGesture,
  steeringAvailable: boolean,
): InputSubmitMode {
  if (!running || !steeringAvailable) return 'queue'
  if (gesture === 'enter') return preferred
  return preferred === 'queue' ? 'steer' : 'queue'
}

/** Session facts captured when a message submission starts, before asynchronous command arbitration. */
export interface MessageSubmissionState {
  readonly sessionId?: import('@deepseek-ai/dsh-session/types').SessionId
  readonly model?: { readonly provider: string; readonly name: string; readonly effort?: string }
  readonly runMode: 'default' | 'plan' | 'goal'
  readonly running: boolean
  /** Whether the Session is still blank, so this message is its first. */
  readonly newSession: boolean
  /** Agent preset id the Session records, when known. */
  readonly agentPreset?: string
}

/** Immutable occurrence and delivery intent carried by one composer attempt. */
export interface MessageSubmission {
  readonly timestamp: number
  readonly source?: 'click' | 'enter'
  readonly mode: InputSubmitMode
  readonly state?: MessageSubmissionState
}
