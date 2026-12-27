/** Type-safe client adapter over the generated `avenloObservation` Remote namespace. */
import type { SkydiveDesktopBridge, SkydiveMediaState } from './skydive-desktop.ts'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-avenlo-observation/remote'
import type {
  DesktopSkillRecipeView,
  ObservationSettingsView,
  ObservationUiStatus,
} from '@deepseek-ai/dsh-avenlo-observation/types'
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

/** Optional live screen vision and in-flight CoDrive fields projected alongside session observation grants. */
export interface ObservationCoPilotStatusFields {
  /** `true` when continuous active-session live screen vision streaming is running for this session. */
  readonly liveVisionActive?: boolean | undefined
  /** `true` while a desktop input action or CoDrive batch is actively executing in this session. */
  readonly inFlightControl?: boolean | undefined
  /** Optional live media stream state reported alongside active session observation flags. */
  readonly mediaState?: SkydiveMediaState | undefined
}

/** Combined session observation/control grant status, L0 ambient sight state, and live Co-Pilot flags. */
export type ObservationSessionStatus =
  ObservationUiStatus & ObservationAmbientStatusFields & ObservationCoPilotStatusFields

/** Session-scoped observation Remote callbacks shared by {@link SkydiveLauncherInjected} and {@link ObservationSettingsInjected}. */
export interface ObservationSessionActions {
  /** Query current observation/control consent status for `sessionId`. */
  readonly status: (sessionId: string, signal?: AbortSignal) => Promise<ObservationSessionStatus>
  /** Subscribe to live observation/control status updates for `sessionId`. */
  readonly watch: (sessionId: string, signal?: AbortSignal) => RemoteStreamHandle<ObservationSessionStatus, never>
  /** Immediately clear all session grants and `avenlo-observation` `pluginState` for `sessionId`. */
  readonly revoke: (sessionId: string, signal?: AbortSignal) => Promise<ObservationSessionStatus>
  /** Optional toggle for 0-token local L0 ambient sight when supported by the Host Remote. */
  readonly setAmbientEnabled?: ((enabled: boolean, signal?: AbortSignal) => Promise<ObservationSessionStatus>) | undefined
}

/** Optional reactive voice bridge surfaced to {@link SkydiveLauncher} when `avenlo-voice` is mounted. */
export interface SkydiveVoiceBridge {
  /** Read the current voice call phase for the active session. */
  readonly getPhase: () => 'idle' | 'connecting' | 'listening' | 'working' | 'speaking' | 'muted' | 'error'
  /** Machine-readable dial failure. Raw provider messages stay in the voice client. */
  readonly errorCode?: () => string | undefined
  /** Subscribe to the control call phase and normalized input/output level (0–1). */
  readonly subscribe: (
    listener: (phase: 'idle' | 'connecting' | 'listening' | 'working' | 'speaking' | 'muted' | 'error', level?: number) => void,
  ) => () => void
  /** Only a deliberate open or retry can start the realtime connection. */
  readonly connect: (expectedId?: string) => void | 'no-session' | 'unavailable' | 'busy'
  readonly toggleMute: (sessionId: string) => void
  readonly mute: (sessionId: string) => void
  /** Release the microphone and await confirmation for the current call. */
  readonly stop: (sessionId?: string) => void | Promise<void>
}

export interface SkydiveTarget {
  readonly id: string
  readonly running: boolean
}

/** Injected Remote, session, and optional voice callbacks supplied to {@link SkydiveLauncher}. */
export interface SkydiveLauncherInjected {
  /** Read current global desktop control toggle state. */
  readonly getSettings: (signal?: AbortSignal) => Promise<ObservationSettingsView>
  /** Optional real-time stream syncing `enableControl` changes made in Settings or other tabs. */
  readonly watchSettings?: ((signal?: AbortSignal) => RemoteStreamHandle<ObservationSettingsView, never>) | undefined
  /** Hot-toggle global desktop mouse/keyboard control (`false` immediately revokes all active control grants). */
  readonly setControlEnabled: (enabled: boolean, signal?: AbortSignal) => Promise<ObservationSettingsView>
  /** Optional listener invoked when the Host connection resets so toggle state refreshes automatically. */
  readonly subscribeReset?: ((listener: () => void) => () => void) | undefined
  /** Immediately revoke all observe and control grants across every session. */
  readonly revokeAllGlobal: (signal?: AbortSignal) => Promise<ObservationSettingsView>
  /** Open a separate controller root before enabling any input. */
  readonly prepareControl?: (id: string, signal: AbortSignal) => Promise<void>
  /** Release a controller root after its input and voice activity have stopped. */
  readonly releaseControl?: (id: string) => void
  readonly detachControl?: (id: string) => Promise<void>
  /** Surface the owning app only for an actual outstanding control question. */
  readonly watchControlQuestion?: (sessionId: string, notify: (pending: boolean) => void) => () => void
  /** Subscribe to changes of the control session and its running state. */
  readonly watchTarget?: (listener: (target: SkydiveTarget) => void) => () => void
  /** Live text only, scoped to the current control session. No history replay. */
  readonly watchPreview?: (sessionId: string, listener: (text: string) => void) => () => void
  readonly watchAccess?: ObservationSessionActions['watch']
  readonly desktop?: SkydiveDesktopBridge | undefined
  /** Subscribe to resolved theme dark-mode state from `ctx.theme` for desktop satellite sync. */
  readonly watchDarkTheme?: ((listener: (dark: boolean) => void) => () => void) | undefined
  readonly stopTask?: (sessionId: string, signal?: AbortSignal) => Promise<void>
  /** Optional voice co-pilot bridge when `avenlo-voice` is mounted in the client runtime. */
  readonly voice?: SkydiveVoiceBridge | undefined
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
  readonly setAmbientEnabled?: ((enabled: boolean, signal?: AbortSignal) => Promise<ObservationSessionStatus>) | undefined
  /** Immediately revoke all observe and control grants across every session. */
  readonly revokeAllGlobal: (signal?: AbortSignal) => Promise<ObservationSettingsView>
  /** Optional listener invoked when the Host connection resets so settings refresh automatically. */
  readonly subscribeReset?: ((listener: () => void) => () => void) | undefined
  /** Optional owner Remote call listing saved desktop automation skill recipes. */
  readonly listDesktopSkills?: ((signal?: AbortSignal) => Promise<readonly DesktopSkillRecipeView[]>) | undefined
  /** Optional owner Remote call reading one saved desktop automation skill recipe by ID. */
  readonly getDesktopSkill?: ((skillId: string, signal?: AbortSignal) => Promise<DesktopSkillRecipeView | null>) | undefined
  /** Optional owner Remote call deleting one saved desktop automation skill recipe by ID. */
  readonly deleteDesktopSkill?: ((
    skillId: string,
    signal?: AbortSignal,
  ) => Promise<{ readonly deleted: boolean; readonly skillId: string }>) | undefined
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
