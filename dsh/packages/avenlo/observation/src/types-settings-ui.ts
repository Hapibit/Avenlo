/**
 * Ambient activity categories, R2 confirmation preview, and owner-facing observation settings/status
 * contracts extracted from `@deepseek-ai/dsh-avenlo-observation/src/types`.
 *
 * @module @deepseek-ai/dsh-avenlo-observation/src/types-settings-ui
 */

import type { FastMousePoint, MouseSpeedProfile } from './types-fast-control.ts'

/** Supported visual annotation shapes rendered by the click-through desktop overlay. */
export type SkydiveAnnotationShape = 'circle' | 'arrow' | 'box' | 'step_pin'

/** High-contrast visual accent token for on-screen coach annotations. */
export type SkydiveAnnotationAccent = 'sky' | 'amber' | 'emerald' | 'rose'

/** Click-through visual annotation payload riding over `CoDriveEvent` into Ghost Spotlight. */
export interface CoDriveAnnotation {
  readonly shape: SkydiveAnnotationShape
  readonly accent: SkydiveAnnotationAccent
  readonly stepNumber?: number
  readonly note?: string
  readonly fromPoint?: FastMousePoint
  readonly durationMs?: number
}

/** Coarse, privacy-safe desktop activity category emitted by L0 ambient sensing (never raw private titles). */
export type AmbientActivityCategory =
  | 'coding'
  | 'terminal'
  | 'browser'
  | 'video'
  | 'docs'
  | 'chat'
  | 'meeting'
  | 'game'
  | 'other'
  | 'idle'
  | 'blind'
  | 'dnd'

/** Reason why L0 ambient sensing entered a blinded or do-not-disturb state. */
export type AmbientPauseReason =
  | 'disabled'
  | 'privacy-vault'
  | 'privacy-title'
  | 'display-affinity'
  | 'dnd-fullscreen'
  | 'meeting'
  | 'panic-silent'

/** Ephemeral RAM-only highlighted screenshot preview attached to R2 confirmation prompts. */
export interface R2ConfirmationPreview {
  readonly token: string
  readonly sessionId: string
  readonly actionSummary: string
  readonly targetLabel: string
  readonly windowId?: string
  readonly pid?: number
  readonly exePath?: string
  readonly controlName?: string
  readonly bounds?: {
    readonly x: number
    readonly y: number
    readonly w: number
    readonly h: number
  }
  readonly ocrOrUiaSnippet?: string
  readonly pngBase64?: string
  readonly expiresAt: number
}

/** Owner-facing global computer observation and Tier-2 control settings view exposed via `ObservationUiRemote`. */
export interface ObservationSettingsView {
  /** Whether Tier-2 desktop mouse/keyboard control (`avenlo_observe_act`) is globally enabled. */
  readonly enableControl: boolean
  /** Whether L0 zero-token local ambient foreground rhythm sensing is enabled. */
  readonly ambientEnabled: boolean
  /** Current coarse privacy-filtered L0 foreground activity category. */
  readonly ambientCategory: AmbientActivityCategory
  /** `true` when L0 ambient sensing is disabled, blinded by privacy rules, or paused for fullscreen/meeting DND. */
  readonly ambientPaused: boolean
  /** Count of root sessions currently holding active Tier-1 `observe` grants or in-flight leases. */
  readonly activeObserveSessions: number
  /** Count of root sessions currently holding active Tier-2 `control` grants or in-flight leases. */
  readonly activeControlSessions: number
  /** Optional HTTP/OpenAI-vision-compatible Vision Grounder sidecar endpoint URL. */
  readonly groundingEndpoint?: string
  /** Optional model identifier forwarded to the Vision Grounder sidecar. */
  readonly groundingModel?: string
  /** Optional preference enabling Ghost Spotlight / Desktop Pet Co-Driving lease. */
  readonly coDriveEnabled?: boolean
  /** Optional preference enabling Ghost Spotlight visual target highlight overlay. */
  readonly spotlightEnabled?: boolean
  /** Optional preferred mouse speed profile (`'instant' | 'fast' | 'natural'`). */
  readonly mouseSpeed?: MouseSpeedProfile
  /** Optional default dry-run toggle for pointer hardware dispatch. */
  readonly dryRunDefault?: boolean
  /** Optional corner-slam fail-safe toggle. */
  readonly cornerFailSafe?: boolean
}

/** Compatibility alias for {@link ObservationSettingsView}. */
export type ObservationSettingsSnapshot = ObservationSettingsView

/** Partial fast-control & kill-switch preferences update accepted by `ObservationUiRemote.setFastControlSettings`. */
export interface FastControlSettingsPatch {
  /** Preferred mouse speed profile (`'instant' | 'fast' | 'natural'`). */
  readonly mouseSpeed?: MouseSpeedProfile
  /** Default dry-run mode suppressing physical pointer/key dispatch in favor of Spotlight preview. */
  readonly dryRunDefault?: boolean
  /** Virtual-screen corner-slam fail-safe toggle. */
  readonly cornerFailSafe?: boolean
}

/** Partial feature settings update accepted by `ObservationUiRemote.setFeatureSettings`. */
export interface ObservationFeatureSettingsPatch {
  /** Optional HTTP/OpenAI-vision-compatible Vision Grounder sidecar endpoint URL (empty string clears). */
  readonly groundingEndpoint?: string
  /** Optional model identifier forwarded to the Vision Grounder sidecar (empty string clears). */
  readonly groundingModel?: string
  /** Optional preference enabling Ghost Spotlight / Desktop Pet Co-Driving lease. */
  readonly coDriveEnabled?: boolean
  /** Optional preference enabling Ghost Spotlight visual target highlight overlay. */
  readonly spotlightEnabled?: boolean
  /** Optional preferred mouse speed profile (`'instant' | 'fast' | 'natural'`). */
  readonly mouseSpeed?: MouseSpeedProfile
  /** Optional default dry-run toggle for pointer hardware dispatch. */
  readonly dryRunDefault?: boolean
  /** Optional corner-slam fail-safe toggle. */
  readonly cornerFailSafe?: boolean
}

/** Live session privacy and consent summary exposed to the owner's header capsule via `ObservationUiRemote`. */
export interface ObservationUiStatus {
  /** `true` whenever the session holds active `observe` or `control` grants (session-scoped or in-flight). */
  readonly active: boolean
  /** Human-readable target labels with active `observe` consent in this session. */
  readonly observeTargets: readonly string[]
  /** Human-readable target labels with active `control` consent in this session. */
  readonly controlTargets: readonly string[]
  /** Most recently inspected or authorized target label, or `null` when idle. */
  readonly lastTarget: string | null
  /** ISO-8601 UTC timestamp of the latest observation snapshot in this session, or `null` when cleared. */
  readonly updatedAt: string | null
  /** Whether L0 zero-token ambient foreground rhythm sensing is enabled. */
  readonly ambientEnabled?: boolean
  /** Current coarse foreground category (`'blind'` / `'dnd'` when privacy or fullscreen pause is active). */
  readonly ambientCategory?: string
  /** `true` when ambient sensing is paused by privacy blacklist, `DisplayAffinity`, fullscreen DND, or panic-silent. */
  readonly ambientPaused?: boolean
  /** `true` when continuous active-session live screen vision streaming is running for this session. */
  readonly liveVisionActive?: boolean
  /** `true` while a desktop input action or CoDrive batch is actively executing in this session. */
  readonly inFlightControl?: boolean
}
