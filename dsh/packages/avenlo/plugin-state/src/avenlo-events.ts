/**
 * Single-owner Cordis event declarations shared across Avenlo Host plugins.
 * Centralizing cross-package events here guarantees every event key has exactly one
 * declaration in `Events`, preventing duplicate method-overload merges across packages.
 */
import type { Context } from '@deepseek-ai/cordis'

/** High-resolution monotonic timestamps recorded across one Skydive fast-path action lifecycle. */
export interface AvenloSkydiveDispatchTimings {
  readonly fast_dispatch_received_at: number
  readonly capability_check_start_at: number
  readonly capability_check_end_at: number
  readonly native_dispatch_start_at?: number
  readonly native_input_ack_at?: number
  verification_start_at?: number
  verification_done_at?: number
}

/** In-process correlation payload emitted when foreground Skydive input is acknowledged. */
export interface AvenloSkydiveInputAckEvent {
  readonly sessionId: string
  readonly callId: string
  readonly requestId?: string
  readonly source?: 'voice-reflex' | 'omni' | 'model-tool'
  readonly at: number
  readonly timings?: AvenloSkydiveDispatchTimings
}

/** Ordered lifecycle stages recorded for every Skydive utterance and action. */
export type AvenloSkydiveTraceStage =
  | 'speech_stopped'
  | 'asr_final'
  | 'route'
  | 'model_request'
  | 'model_first_token'
  | 'tool_call'
  | 'input_dispatch'
  | 'input_ack'
  | 'fg_before'
  | 'fg_after'
  | 'verify_result'
  | 'turn_end'

/** Desensitized Skydive trace event shared between `avenlo-observation` and `avenlo-voice`. */
export interface AvenloSkydiveTraceEvent {
  readonly traceId: string
  readonly sessionId?: string
  readonly callId?: string
  readonly turn?: number
  readonly stage: AvenloSkydiveTraceStage
  readonly ts: number
  readonly route?: 'local_reflex' | 'agent'
  readonly reason?: string
  readonly action?: string
  readonly durationMs?: number
  readonly captureMs?: number
  readonly pid?: number
  readonly hwnd?: string
  readonly exe?: string
  readonly fgChanged?: boolean
  readonly outcome?: 'succeeded' | 'interrupted' | 'failed' | 'focus_lost' | 'paused'
  readonly verifyStatus?: 'changed' | 'unchanged' | 'unknown'
  readonly detail?: string
}

/** Payload emitted by `@deepseek-ai/dsh-avenlo-memory` on `'avenlo/memory-changed'`. */
export interface AvenloMemoryChangedEvent {
  readonly kind: 'forget' | 'correct' | 'undo' | 'revert'
  readonly affectedIds?: readonly string[]
}

/** Payload emitted by `@deepseek-ai/dsh-avenlo-memory` on `'avenlo/memory-updated'`. */
export interface AvenloMemoryUpdatedEvent {
  readonly kind: 'remember' | 'approve' | 'preference'
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Broadcast global panic silence so active voice calls, pet notices, and computer observation revoke immediately.
     * @param silent - Effective global panic silence flag (`true` when panic mute engages).
     * @mode emit
     */
    'avenlo/panic-silent'(silent: boolean): void
    /**
     * Broadcast explicit companion silence toggle changes committed by the owner.
     * @param silent - Effective explicit silence flag (`true` when muted, `false` when unmuted).
     * @mode emit
     */
    'avenlo/silent-changed'(silent: boolean): void
    /**
     * Broadcast when an opt-in scheduled companion diary or dayplan commits cleanly.
     * @param info - Committed root Session identity and generated artifact kind.
     * @mode emit
     */
    'avenlo/companion-life-generated'(info: { sessionId: string; kind: 'diary' | 'dayplan' }): void
    /**
     * Broadcast after committed companion persona, mood, growth, vibe, vitals, or learning updates.
     * @param detail - Updated domain kind (`persona` | `mood` | `growth` | `vibe` | `vitals` | `learning`).
     * @mode emit
     */
    'avenlo/companion-updated'(detail: { readonly kind: string }): void
    /**
     * The first foreground input in a Skydive tool call was acknowledged by the backend.
     * @param payload - In-process correlation only. No coordinates, text or window data.
     * @mode emit
     */
    'avenlo/skydive-input-ack'(payload: {
      readonly sessionId: string
      readonly callId: string
      readonly requestId?: string
      readonly source?: 'voice-reflex' | 'omni' | 'model-tool'
      readonly at: number
      readonly timings?: {
        readonly fast_dispatch_received_at: number
        readonly capability_check_start_at: number
        readonly capability_check_end_at: number
        readonly native_dispatch_start_at?: number
        readonly native_input_ack_at?: number
        verification_start_at?: number
        verification_done_at?: number
      }
    }): void
    /**
     * Structured desensitized Skydive trace event shared across `avenlo-observation` and `avenlo-voice`.
     * @param payload - Desensitized lifecycle timing, route, focus, and verification metadata.
     * @mode emit
     */
    'avenlo/skydive-trace'(payload: {
      readonly traceId: string
      readonly sessionId?: string
      readonly callId?: string
      readonly turn?: number
      readonly stage:
        | 'speech_stopped'
        | 'asr_final'
        | 'route'
        | 'model_request'
        | 'model_first_token'
        | 'tool_call'
        | 'input_dispatch'
        | 'input_ack'
        | 'fg_before'
        | 'fg_after'
        | 'verify_result'
        | 'turn_end'
      readonly ts: number
      readonly route?: 'local_reflex' | 'agent'
      readonly reason?: string
      readonly action?: string
      readonly durationMs?: number
      readonly captureMs?: number
      readonly pid?: number
      readonly hwnd?: string
      readonly exe?: string
      readonly fgChanged?: boolean
      readonly outcome?: 'succeeded' | 'interrupted' | 'failed' | 'focus_lost' | 'paused'
      readonly verifyStatus?: 'changed' | 'unchanged' | 'unknown'
      readonly detail?: string
    }): void
  }
}

type DynamicEventOnFn = (
  event: string,
  listener: (...args: unknown[]) => void,
  options?: { global?: boolean },
) => () => boolean

function subscribeDynamicEvent(
  ctx: Context,
  eventName: string,
  listener: (...args: unknown[]) => void,
  options?: { global?: boolean },
): () => boolean {
  const rawOn: unknown = Reflect.get(ctx, 'on')
  if (typeof rawOn !== 'function') return () => false
  const register = rawOn as DynamicEventOnFn
  return register.call(ctx, eventName, listener, options)
}

/**
 * Subscribe to `'avenlo/memory-changed'` (owned by `@deepseek-ai/dsh-avenlo-memory`) without
 * re-declaring the event on Cordis `Events`.
 * @param ctx - Host Cordis context.
 * @param listener - Callback receiving committed memory invalidation metadata.
 * @param options - Optional Cordis event options (e.g. `{ global: true }`).
 * @returns Disposer detaching the listener.
 */
export function subscribeAvenloMemoryChanged(
  ctx: Context,
  listener: (detail: AvenloMemoryChangedEvent) => void,
  options?: { global?: boolean },
): () => boolean {
  return subscribeDynamicEvent(
    ctx,
    'avenlo/memory-changed',
    (detail) => { listener(detail as AvenloMemoryChangedEvent) },
    options,
  )
}

/**
 * Subscribe to `'avenlo/memory-updated'` (owned by `@deepseek-ai/dsh-avenlo-memory`) without
 * re-declaring the event on Cordis `Events`.
 * @param ctx - Host Cordis context.
 * @param listener - Callback receiving committed memory update metadata.
 * @param options - Optional Cordis event options (e.g. `{ global: true }`).
 * @returns Disposer detaching the listener.
 */
export function subscribeAvenloMemoryUpdated(
  ctx: Context,
  listener: (detail: AvenloMemoryUpdatedEvent) => void,
  options?: { global?: boolean },
): () => boolean {
  return subscribeDynamicEvent(
    ctx,
    'avenlo/memory-updated',
    (detail) => { listener(detail as AvenloMemoryUpdatedEvent) },
    options,
  )
}
