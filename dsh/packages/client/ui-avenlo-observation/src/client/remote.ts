/** Type-safe client adapter over the generated `avenloObservation` Remote namespace. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-avenlo-observation/remote'
import type { ObservationSettingsView, ObservationUiStatus } from '@deepseek-ai/dsh-avenlo-observation/types'
import type { RemoteResult, RemoteStreamHandle } from '@deepseek-ai/dsh-typert-protocol'

/** Mounted `remote.avenloObservation` namespace type. */
export type ObservationRemoteNamespace = Context['remote']['avenloObservation']

/** Optional L0 local ambient-sight status fields projected alongside session observation grants. */
export interface ObservationAmbientStatusFields {
  /** `true` when 0-token local L0 ambient sight is enabled by the owner. */
  readonly ambientEnabled?: boolean | undefined
  /** Sanitized foreground activity category observed locally without screenshots or tokens. */
  readonly ambientCategory?: string | undefined
  /** `true` when L0 ambient sight automatically paused inside a privacy or fullscreen blind zone. */
  readonly ambientPaused?: boolean | undefined
}

/** Combined session observation/control grant status and optional L0 ambient sight state. */
export type ObservationCapsuleStatus = ObservationUiStatus & ObservationAmbientStatusFields

/** Injected Remote callbacks supplied to {@link ObservationCapsule}. */
export interface ObservationCapsuleInjected {
  /** Query current observation/control consent status for `sessionId`. */
  readonly status: (sessionId: string, signal?: AbortSignal) => Promise<ObservationCapsuleStatus>
  /** Subscribe to live observation/control status updates for `sessionId`. */
  readonly watch: (sessionId: string, signal?: AbortSignal) => RemoteStreamHandle<ObservationCapsuleStatus, never>
  /** Immediately clear all session grants and `avenlo-observation` `pluginState` for `sessionId`. */
  readonly revoke: (sessionId: string, signal?: AbortSignal) => Promise<ObservationCapsuleStatus>
  /** Optional toggle for 0-token local L0 ambient sight when supported by the Host Remote. */
  readonly setAmbientEnabled?: ((enabled: boolean, signal?: AbortSignal) => Promise<ObservationCapsuleStatus>) | undefined
}

/** Injected Remote callbacks supplied to {@link ObservationSettingsPage}. */
export interface ObservationSettingsInjected {
  /** Read global computer observation/control settings and active session counts. */
  readonly getSettings: (signal?: AbortSignal) => Promise<ObservationSettingsView>
  /** Optional real-time stream pushing updated settings, ambient pause state, and session counts. */
  readonly watchSettings?: ((signal?: AbortSignal) => RemoteStreamHandle<ObservationSettingsView, never>) | undefined
  /** Hot-toggle global desktop mouse/keyboard control (`false` immediately revokes all active control grants). */
  readonly setControlEnabled: (enabled: boolean, signal?: AbortSignal) => Promise<ObservationSettingsView>
  /** Optional toggle for desktop awareness when supported by the Host Remote. */
  readonly setAmbientEnabled?: ((enabled: boolean, signal?: AbortSignal) => Promise<ObservationCapsuleStatus>) | undefined
  /** Immediately revoke all observe and control grants across every session. */
  readonly revokeAllGlobal: (signal?: AbortSignal) => Promise<ObservationSettingsView>
  /** Optional listener invoked when the Host connection resets so settings refresh automatically. */
  readonly subscribeReset?: ((listener: () => void) => () => void) | undefined
}

/**
 * Unwrap a `RemoteResult`, throwing the remote `Error` when `ok` is `false`.
 * @param pending - Promise returned by a generated Typert Remote method.
 * @returns Resolved value when `ok` is `true`.
 */
export async function unwrapObservationRemote<T>(pending: Promise<RemoteResult<T>>): Promise<T> {
  const reply = await pending
  if (!reply.ok) throw reply.error
  return reply.value
}
