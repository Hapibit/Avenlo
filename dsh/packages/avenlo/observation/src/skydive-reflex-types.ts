/**
 * Skydive voice reflex and continuous play-control contract types shared across
 * observation dispatch, desktop pulse, and voice adapters.
 */

/** Speed gear governing batching, cadence, and terse speech during Skydive continuous play. */
export type SkydiveSpeedGear = 'normal' | 'fast' | 'turbo'

/** Meta play-control commands handled locally by the Skydive continuous driver. */
export type SkydivePlayControlAction = 'pause' | 'faster' | 'slower' | 'resume' | 'stop'

/** Direct local voice reflex key/scroll/named-target request dispatched when Tier-2 desktop control is already granted. */
export interface SkydiveReflexKeyRequest {
  readonly kind: 'key' | 'hotkey' | 'scroll' | 'open' | 'click'
  readonly key?: string
  readonly keys?: readonly string[]
  readonly deltaY?: number
  readonly name?: string
  readonly traceId?: string
}

/** Result of attempting a Tier-2-gated local voice reflex keystroke or named target action. */
export interface SkydiveReflexKeyResult {
  readonly handled: boolean
  readonly fastKeyboard?: boolean
  readonly verified?: boolean
  readonly reason?: string
}

/** Result of handling a Skydive continuous play-control command. */
export interface SkydivePlayControlResult {
  readonly handled: boolean
  readonly phase: 'idle' | 'running' | 'paused_for_human' | 'stalled' | 'completed'
  readonly gear: SkydiveSpeedGear
  readonly spokenAck?: string
}
