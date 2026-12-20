/**
 * Pure face-neutral types for Tier-1 named UIA/OCR direct clicks and Tier-2 single-brain Omni fast actions.
 * Kept free of host-only `@deepseek-ai/dsh-session` imports so client packages sharing `types.ts` stay isolated.
 * @module @deepseek-ai/dsh-avenlo-observation/src/types-skydive-direct
 */
import type { FastMousePoint } from './types-fast-control.ts'

/** Zero-LLM atomic named-button click request resolved locally from cached Windows UIA / WinRT OCR. */
export interface SkydiveReflexTargetRequest {
  readonly kind: 'click_target'
  readonly targetLabel: string
  readonly button?: 'left' | 'right'
  readonly doubleClick?: boolean
}

/** Single-brain realtime multimodal fast action emitted directly by a live video+audio model (e.g. Bailian WebRTC). */
export type SkydiveOmniFastActionRequest =
  | {
    readonly action: 'click' | 'double_click' | 'right_click'
    readonly x: number
    readonly y: number
    readonly targetName?: string
  }
  | {
    readonly action: 'scroll'
    readonly deltaY: number
  }
  | {
    readonly action: 'annotate'
    readonly x: number
    readonly y: number
    readonly annotationShape?: 'circle' | 'arrow' | 'box' | 'step_pin'
    readonly annotationNote?: string
    readonly annotationStep?: number
    readonly annotationAccent?: 'sky' | 'amber' | 'emerald' | 'rose'
    readonly fromX?: number
    readonly fromY?: number
  }
  | {
    readonly action: 'press_key'
    readonly key: string
  }
  | {
    readonly action: 'hotkey'
    readonly keys: readonly string[]
  }
  | {
    readonly action: 'drag'
    readonly x: number
    readonly y: number
    readonly toX: number
    readonly toY: number
  }
  | {
    readonly action: 'wait'
    readonly waitMs?: number
  }
  | {
    readonly action: 'type_text'
    readonly text: string
  }

/** Outcome of attempting a Tier-1 UIA/OCR direct click or Tier-2 Omni single-brain fast action. */
export interface SkydiveDirectActionResult {
  readonly handled: boolean
  /** `true` strictly when NO OS input was dispatched and callers may safely fall back to full planning. */
  readonly delegate?: boolean
  readonly performed?: string
  readonly snappedTo?: string
  readonly point?: FastMousePoint
  readonly reason?: string
  readonly inputDelivered?: boolean
  readonly observeOnly?: boolean
  readonly observedCursor?: FastMousePoint
  readonly uiChanged?: boolean
  readonly verificationSource?: string
  readonly activeWindow?: string
  readonly focusChanged?: boolean
}

/** Optional dispatch flags controlling bounded post-action observation for multi-step Omni tasks. */
export interface SkydiveOmniDispatchOptions {
  readonly awaitObservation?: boolean
  readonly observationTimeoutMs?: number
}

/** Structural attachment reference returned by {@link DesktopPulseService.captureSkydiveInitialFrame}. */
export interface SkydiveInitialFrameAttachment {
  readonly attachmentId: string
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  readonly bytes: number
  readonly width?: number
  readonly height?: number
  readonly name?: string
}

/** Fresh main-screen screenshot attached directly to a Skydive voice handoff message on Turn 1. */
export interface SkydiveInitialFrameResult {
  readonly attachment: SkydiveInitialFrameAttachment
  readonly target: 'screen'
  readonly width?: number
  readonly height?: number
  readonly activeWindow?: { readonly processName: string; readonly title: string }
  readonly captureMs: number
}

/** Input payload for single-hop direct Skydive streaming execution bypassing outer Agent Turn #1. */
export interface SkydiveDirectStreamInput {
  readonly utterance: string
  readonly messageId: string
  readonly initialFrame?: SkydiveInitialFrameResult
  readonly recentContext?: string
}

/** Outcome of attempting direct Skydive streaming execution for a voice utterance. */
export interface SkydiveDirectStreamResult {
  readonly handled: boolean
  readonly spokenSummary?: string
  readonly reason?: string
  readonly verifiedChange?: boolean
}

/** Read-only partial-ASR speculative pre-hover request (zero OS clicks/keys/physical cursor moves). */
export interface SkydiveSpeculativeHoverRequest {
  readonly utteranceId: string
  readonly targetLabel: string
  readonly button?: 'left' | 'right'
  readonly doubleClick?: boolean
}

/** Outcome of evaluating a partial-ASR speculative pre-hover against cached UIA/OCR perception. */
export interface SkydiveSpeculativeHoverResult {
  readonly armed: boolean
  readonly deduplicated?: boolean
  readonly label?: string
  readonly point?: FastMousePoint
  readonly reason?: string
}
