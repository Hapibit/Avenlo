/**
 * Cross-device proactive delivery bridge connecting `avenlo-pet` proactive notice producers
 * (`InnerStateNoticeScheduler`, `FlowBreakTracker`, `ProactiveEngine`) to host `avenloAttentionArbiter`
 * (`dispatchProactiveDelivery`).
 *
 * Architectural note:
 * `AttentionArbiter.registerProactiveDeliveryChannel` stores remote channels (such as `avenlo-qq`)
 * in a single-slot insertion-ordered lookup (`deliveryChannels.values().next().value`) that owns
 * `qq_delivery_leases` deduplication. The desktop pet bubble handler is passed as the `desktopDeliver`
 * callback to `arbiter.dispatchProactiveDelivery(request, desktopDeliver)`, ensuring `avenlo-pet`
 * never shadows `avenlo-qq` regardless of Cordis plugin load order while guaranteeing zero duplicate
 * desktop bubbles when AFK routing sends a QQ DM.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { wrapAttentionGateService, type AmbientAttentionGate } from './ambient-replan-dispatcher.ts'
import {
  readAttentionArbiterPort,
  type ProactiveDeliveryRequest,
  type ProactiveDeliveryRouteResult,
  type ProactiveDeliverySurface,
} from './service-contracts.ts'
import { localDayKey, pickDefined } from './shared.ts'
import type { PetSilentNoticeOptions } from './store-text-helpers.ts'

/** Proactive notice producer identifiers routed through the cross-device delivery bridge. */
export type PetProactiveSource = 'inner-state' | 'proactive-engine' | 'flow-break'

/** Input payload for dispatching one eligible proactive notice across desktop pet and QQ surfaces. */
export interface PetProactiveDeliveryInput {
  readonly source: PetProactiveSource
  readonly category: string
  readonly sessionId: SessionId | null
  readonly text: string
  readonly ttlMs: number
  readonly options?: PetSilentNoticeOptions
  readonly eventKey?: string
  readonly nowMs?: number
  readonly afkDurationMs?: number
  readonly hasActiveVoiceCall?: boolean
  /** When true (e.g. AFK check-in with `idleMs >= 2m`), forbid desktop bubble fallback so only remote delivery may fire. */
  readonly awayOnly?: boolean
}

/** Normalized cross-device proactive delivery outcome returned by {@link PetProactiveDeliveryBridge}. */
export interface PetProactiveDeliveryOutcome {
  readonly delivered: boolean
  readonly surface: ProactiveDeliverySurface
  readonly eventKey: string
  /** True when `avenloAttentionArbiter.dispatchProactiveDelivery` handled arbitration and ambient emission recording. */
  readonly viaArbiter: boolean
  readonly reason?: string
}

/** Bridge interface routing eligible proactive notices through `avenloAttentionArbiter` with safe absent-arbiter fallback. */
export interface PetProactiveDeliveryBridge {
  /** Dispatch one proactive notice through `avenloAttentionArbiter` (or direct desktop bubble fallback when arbiter is unmounted). */
  deliver(input: PetProactiveDeliveryInput): Promise<PetProactiveDeliveryOutcome>
  /** Attach an explicit arbiter gate (e.g. from `ctx.inject(['avenloAttentionArbiter'], ...)`). Returns idempotent detach callback. */
  attachArbiter(arbiter: AmbientAttentionGate): () => void
  /** Whether an `avenloAttentionArbiter` supporting `dispatchProactiveDelivery` is currently mounted. */
  hasMountedArbiter(): boolean
  /** Whether the mounted arbiter currently has a registered remote delivery channel (e.g. `avenlo-qq`). */
  hasRemoteDeliveryChannel(): boolean
  /** Dispose bridge state and prevent late callbacks after plugin teardown. */
  dispose(): void
}

/** Configuration options for {@link createPetProactiveDeliveryBridge}. */
export interface PetProactiveDeliveryBridgeOptions {
  /** Optional Cordis context used to read `avenloAttentionArbiter` and log non-fatal dispatch failures. */
  readonly ctx?: Context
  /** Optional explicit arbiter resolver (useful for unit tests without a full Cordis host). */
  readonly resolveArbiter?: () => AmbientAttentionGate | undefined
  /** Desktop pet bubble delivery sink (`store.pushSilentNotice`). */
  readonly pushDesktopBubble: (
    sessionId: SessionId | null,
    text: string,
    ttlMs: number,
    options?: PetSilentNoticeOptions,
  ) => boolean
  /** Optional reader returning the latest desktop idle duration in milliseconds from `avenloDesktopPulse`. */
  readonly readDesktopIdleMs?: (nowMs: number) => number | undefined
  /** Optional predicate reporting whether a live voice call is currently active. */
  readonly hasActiveVoiceCall?: () => boolean
  /** Optional clock provider returning epoch milliseconds (defaults to `Date.now`). */
  readonly now?: () => number
  /** Optional abort predicate preventing stale async deliveries after plugin shutdown. */
  readonly isAborted?: () => boolean
  /** Bounded timeout in milliseconds for `dispatchProactiveDelivery` (default `30_000`). */
  readonly dispatchTimeoutMs?: number
}

const DEFAULT_DELIVERY_DISPATCH_TIMEOUT_MS = 30_000

const DAILY_EVENT_CATEGORIES = new Set([
  'diary',
  'daily-first-open',
  'next-day-digest',
  'next-day-continuation',
])
const DEFAULT_EVENT_BUCKET_MS = 10 * 60_000

/**
 * Derive a deterministic lease deduplication key for a proactive notice.
 * Daily/diary events key by local calendar day; periodic care/check-in nudges key by 10-minute bucket.
 */
export function buildProactiveEventKey(input: {
  readonly source: PetProactiveSource
  readonly category: string
  readonly sessionId: string | null
  readonly eventKey?: string | undefined
  readonly nowMs: number
}): string {
  const explicit = input.eventKey?.trim()
  if (explicit !== undefined && explicit.length > 0) return explicit
  const cleanCategory = input.category.trim() || 'proactive'
  const scope = input.sessionId?.trim() || 'global'
  if (DAILY_EVENT_CATEGORIES.has(cleanCategory)) {
    return `pet:${input.source}:${cleanCategory}:${scope}:${localDayKey(input.nowMs)}`
  }
  const bucket = Math.floor(Math.max(0, input.nowMs) / DEFAULT_EVENT_BUCKET_MS)
  return `pet:${input.source}:${cleanCategory}:${scope}:${String(bucket)}`
}

/**
 * Create the cross-device proactive delivery bridge for `avenlo-pet`.
 * Routes through `avenloAttentionArbiter.dispatchProactiveDelivery` whenever mounted,
 * and falls back to `pushDesktopBubble` strictly when the arbiter is absent.
 */
export function createPetProactiveDeliveryBridge(
  options: PetProactiveDeliveryBridgeOptions,
): PetProactiveDeliveryBridge {
  const now = options.now ?? Date.now
  const rawTimeout = options.dispatchTimeoutMs
  const dispatchTimeoutMs = rawTimeout !== undefined && Number.isFinite(rawTimeout) && rawTimeout > 0
    ? rawTimeout
    : DEFAULT_DELIVERY_DISPATCH_TIMEOUT_MS
  const inFlightKeys = new Set<string>()
  let attachedArbiter: AmbientAttentionGate | undefined
  let disposed = false

  const isInactive = (): boolean => disposed || options.isAborted?.() === true

  const resolveActiveArbiter = (): AmbientAttentionGate | undefined => {
    if (attachedArbiter?.dispatchProactiveDelivery !== undefined) return attachedArbiter
    const explicit = options.resolveArbiter?.()
    if (explicit?.dispatchProactiveDelivery !== undefined) return explicit
    const fromCtx = wrapAttentionGateService(readAttentionArbiterPort(options.ctx))
    return fromCtx?.dispatchProactiveDelivery !== undefined ? fromCtx : undefined
  }

  const resolveAfkMinutes = (
    arbiter: AmbientAttentionGate,
    explicitAfkDurationMs: number | undefined,
    nowMs: number,
  ): number | undefined => {
    if (explicitAfkDurationMs !== undefined && Number.isFinite(explicitAfkDurationMs)) {
      return Math.max(0, Math.floor(explicitAfkDurationMs / 60_000))
    }
    const focus = arbiter.getFocusLevel?.(nowMs)
    if (focus === 'L1_ACTIVE_CHAT') return 0
    const arbiterAfkMs = arbiter.afkDurationMs?.(nowMs) ?? 0
    const rawPulseIdleMs = options.readDesktopIdleMs?.(nowMs)
    const pulseIdleMs = rawPulseIdleMs !== undefined && Number.isFinite(rawPulseIdleMs) && rawPulseIdleMs > 0
      ? rawPulseIdleMs
      : 0
    const effectiveAfkMs = Math.max(arbiterAfkMs, pulseIdleMs)
    return effectiveAfkMs > 0 ? Math.floor(effectiveAfkMs / 60_000) : undefined
  }

  return {
    attachArbiter(arbiter: AmbientAttentionGate): () => void {
      if (disposed) return () => {}
      attachedArbiter = arbiter
      return () => {
        if (attachedArbiter === arbiter) attachedArbiter = undefined
      }
    },

    hasMountedArbiter(): boolean {
      return !isInactive() && resolveActiveArbiter() !== undefined
    },

    hasRemoteDeliveryChannel(): boolean {
      return !isInactive() && resolveActiveArbiter()?.hasRemoteDeliveryChannel?.() === true
    },

    async deliver(input: PetProactiveDeliveryInput): Promise<PetProactiveDeliveryOutcome> {
      const nowMs = input.nowMs ?? now()
      const eventKey = buildProactiveEventKey({
        source: input.source,
        category: input.category,
        sessionId: input.sessionId,
        eventKey: input.eventKey,
        nowMs,
      })
      if (isInactive()) {
        return { delivered: false, surface: 'suppressed', eventKey, viaArbiter: false, reason: 'disposed' }
      }
      const trimmedText = input.text.trim()
      if (trimmedText.length === 0) {
        return { delivered: false, surface: 'suppressed', eventKey, viaArbiter: false, reason: 'empty_text' }
      }

      const arbiter = resolveActiveArbiter()
      if (input.awayOnly === true && (arbiter?.dispatchProactiveDelivery === undefined || arbiter.hasRemoteDeliveryChannel?.() !== true)) {
        return {
          delivered: false,
          surface: 'suppressed',
          eventKey,
          viaArbiter: arbiter !== undefined,
          reason: 'away_remote_channel_unavailable',
        }
      }
      if (arbiter?.dispatchProactiveDelivery === undefined) {
        const ok = options.pushDesktopBubble(input.sessionId, input.text, input.ttlMs, input.options)
        return {
          delivered: ok,
          surface: ok ? 'desktop_pet' : 'suppressed',
          eventKey,
          viaArbiter: false,
          ...(ok ? {} : { reason: 'desktop_delivery_rejected' }),
        }
      }

      if (inFlightKeys.has(eventKey)) {
        return { delivered: false, surface: 'suppressed', eventKey, viaArbiter: true, reason: 'delivery_in_flight' }
      }
      inFlightKeys.add(eventKey)
      let dispatchTimer: ReturnType<typeof setTimeout> | undefined
      try {
        const afkMinutes = resolveAfkMinutes(arbiter, input.afkDurationMs, nowMs)
        const hasActiveVoiceCall = input.hasActiveVoiceCall ?? options.hasActiveVoiceCall?.()
        const request: ProactiveDeliveryRequest = {
          eventKey,
          category: input.category,
          text: input.text,
          nowMs,
          ...pickDefined({ afkMinutes, hasActiveVoiceCall }),
        }
        let timedOut = false
        const dispatchPromise = Promise.resolve().then(async () => {
          if (arbiter.dispatchProactiveDelivery === undefined) {
            throw new Error('proactive delivery arbiter detached')
          }
          return arbiter.dispatchProactiveDelivery(request, () => {
            if (isInactive() || timedOut || input.awayOnly === true) return false
            return options.pushDesktopBubble(input.sessionId, input.text, input.ttlMs, input.options)
          })
        })
        const route = await new Promise<ProactiveDeliveryRouteResult>((resolve, reject) => {
          dispatchTimer = setTimeout(() => {
            timedOut = true
            reject(new Error(`proactive delivery timed out after ${String(dispatchTimeoutMs)}ms`))
          }, dispatchTimeoutMs)
          dispatchTimer.unref()
          void dispatchPromise.then(
            (value) => { if (!timedOut) resolve(value) },
            (error: unknown) => {
              if (!timedOut) reject(error instanceof Error ? error : new Error(String(error), { cause: error }))
              else options.ctx?.logger.warn('pet: late proactive delivery rejection after timeout for %s', eventKey)
            },
          )
        })
        return {
          delivered: route.delivered,
          surface: route.surface,
          eventKey: route.eventKey,
          viaArbiter: true,
          ...pickDefined({ reason: route.reason }),
        }
      } catch (error: unknown) {
        const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        options.ctx?.logger.warn('pet: proactive delivery arbitration failed for %s (%s)', eventKey, detail)
        return { delivered: false, surface: 'suppressed', eventKey, viaArbiter: true, reason: 'arbiter_dispatch_error' }
      } finally {
        if (dispatchTimer !== undefined) clearTimeout(dispatchTimer)
        inFlightKeys.delete(eventKey)
      }
    },

    dispose(): void {
      disposed = true
      attachedArbiter = undefined
      inFlightKeys.clear()
    },
  }
}
