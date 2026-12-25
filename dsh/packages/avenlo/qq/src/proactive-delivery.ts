/**
 * Hardened `qq_owner_dm` proactive delivery routing and `avenloAttentionArbiter` lifecycle attachment.
 * Guarantees deduplicated registration across immediate/late `ctx.inject` & HMR, honest structured
 * skip/failure reasons (disconnected, unbound owner, silent latch, disposed), and safe lease cleanup.
 *
 * @module packages/avenlo/qq/src/proactive-delivery.ts
 */

import type { QqMemoryAdapter } from './memory-lens.ts'
import type { QqOneBotClient } from './onebot-client.ts'
import type {
  AttentionFocusState,
  DshHostContextLike,
  LoggerLike,
  QqDeliveryTarget,
} from './types.ts'

/** Input accepted by `deliverProactiveNudge`. */
export interface ProactiveNudgeInput {
  readonly eventKey: string
  readonly category: string
  readonly text: string
  readonly focusState?: AttentionFocusState | undefined
  readonly afkMinutes?: number | undefined
  readonly hasActiveVoiceCall?: boolean | undefined
  readonly nowMs?: number | undefined
}

/** Structured outcome returned by `deliverProactiveNudge`. */
export interface ProactiveNudgeResult {
  readonly delivered: boolean
  readonly surface: 'desktop_pet' | 'qq_owner_dm' | 'suppressed'
  readonly eventKey: string
  readonly reason?: string | undefined
}

/** Dependencies injected into `createQqProactiveDeliveryController`. */
export interface QqProactiveDeliveryDeps {
  readonly memory: QqMemoryAdapter
  readonly getClient: () => QqOneBotClient | null
  readonly getActiveDeliveryTarget: () => QqDeliveryTarget
  readonly isSilentLatchActive: () => boolean
  readonly isDisposed: () => boolean
  readonly getArbiterFromCtx: () => DshHostContextLike['avenloAttentionArbiter']
  readonly getVoicePresence: () => DshHostContextLike['avenloVoicePresence']
  readonly nowMs: () => number
  readonly log?: LoggerLike | undefined
}

/** Controller managing `qq_owner_dm` proactive nudges and `avenloAttentionArbiter` registrations. */
export interface QqProactiveDeliveryController {
  getActiveArbiter(): DshHostContextLike['avenloAttentionArbiter']
  getFocusState(): AttentionFocusState
  deliverProactiveNudge(input: ProactiveNudgeInput): Promise<ProactiveNudgeResult>
  attachAttentionArbiter(arbiter: NonNullable<DshHostContextLike['avenloAttentionArbiter']>): () => void
  dispose(): void
}

/**
 * Create the proactive QQ DM delivery and `avenloAttentionArbiter` registration controller.
 * @param deps - Runtime getters, memory adapter, clock, and logger.
 * @returns Stateful proactive delivery controller.
 */
export function createQqProactiveDeliveryController(
  deps: QqProactiveDeliveryDeps,
): QqProactiveDeliveryController {
  const { memory, nowMs, log } = deps
  const arbiterDisposers = new Set<() => void>()
  const attachedArbiters = new WeakMap<object, () => void>()
  let attachedArbiter: NonNullable<DshHostContextLike['avenloAttentionArbiter']> | null = null

  const getActiveArbiter = (): DshHostContextLike['avenloAttentionArbiter'] => (
    attachedArbiter ?? deps.getArbiterFromCtx()
  )

  const getFocusState = (): AttentionFocusState => {
    const voicePresence = deps.getVoicePresence()
    if (voicePresence?.hasActiveCall()) return 'DND_OR_CALL'
    const arbiter = getActiveArbiter()
    return arbiter ? arbiter.getFocusLevel(nowMs()) : 'L1_ACTIVE_CHAT'
  }

  const deliverProactiveNudge = async (input: ProactiveNudgeInput): Promise<ProactiveNudgeResult> => {
    const ts = input.nowMs ?? nowMs()
    if (deps.isDisposed()) {
      return { delivered: false, surface: 'suppressed', eventKey: input.eventKey, reason: 'runtime_disposed' }
    }
    if (!input.eventKey.trim()) {
      return { delivered: false, surface: 'suppressed', eventKey: input.eventKey, reason: 'empty_event_key' }
    }
    if (!input.text.trim()) {
      return { delivered: false, surface: 'suppressed', eventKey: input.eventKey, reason: 'empty_message_text' }
    }
    if (deps.isSilentLatchActive() || deps.getActiveDeliveryTarget() === 'silent') {
      return { delivered: false, surface: 'suppressed', eventKey: input.eventKey, reason: 'silent_latch_active' }
    }
    const arbiter = getActiveArbiter()
    const voicePresence = deps.getVoicePresence()
    const focusState = input.focusState ?? getFocusState()
    const afkMinutes = input.afkMinutes ?? Math.floor((arbiter?.afkDurationMs?.(ts) ?? 0) / 60_000)
    const hasActiveVoiceCall = input.hasActiveVoiceCall ?? (voicePresence?.hasActiveCall() ?? false)
    const decision = memory.routeProactiveDelivery({
      eventKey: input.eventKey,
      focusState,
      afkMinutes,
      hasActiveVoiceCall,
      preferredTarget: deps.getActiveDeliveryTarget(),
      nowMs: ts,
    })
    if (decision.action === 'suppress') {
      return { delivered: false, surface: 'suppressed', eventKey: input.eventKey, reason: decision.reason }
    }
    if (decision.action === 'desktop_pet') {
      return { delivered: false, surface: 'desktop_pet', eventKey: input.eventKey, reason: 'routed_to_desktop_pet' }
    }
    const ownerQq = memory.getVerifiedOwnerQqId()
    const activeClient = deps.getClient()
    if (!ownerQq || !activeClient || activeClient.status !== 'connected') {
      memory.releaseFailedLease(input.eventKey)
      return {
        delivered: false,
        surface: 'suppressed',
        eventKey: input.eventKey,
        reason: !ownerQq ? 'missing_verified_owner' : 'gateway_disconnected',
      }
    }
    try {
      await activeClient.sendPrivateMsg(ownerQq, [{ type: 'text', data: { text: input.text } }])
      memory.acknowledgeLease(input.eventKey, nowMs())
      return { delivered: true, surface: 'qq_owner_dm', eventKey: input.eventKey }
    } catch (err) {
      memory.releaseFailedLease(input.eventKey)
      log?.warn?.(`[avenlo-qq] proactive QQ nudge failed: ${err instanceof Error ? err.message : String(err)}`)
      return { delivered: false, surface: 'suppressed', eventKey: input.eventKey, reason: 'qq_send_failed' }
    }
  }

  const attachAttentionArbiter = (
    arbiter: NonNullable<DshHostContextLike['avenloAttentionArbiter']>,
  ): (() => void) => {
    if (deps.isDisposed() || !arbiter.registerProactiveDeliveryChannel) return () => {}
    const existing = attachedArbiters.get(arbiter)
    if (existing) return existing
    let unregister: () => void
    try {
      unregister = arbiter.registerProactiveDeliveryChannel({
        id: 'avenlo-qq',
        routeAndDeliver: input => deliverProactiveNudge(input),
        confirmDesktopDelivery: (eventKey, delivered, atMs) => {
          if (deps.isDisposed()) return
          if (delivered) memory.acknowledgeLease(eventKey, atMs ?? nowMs())
          else memory.releaseFailedLease(eventKey)
        },
      })
    } catch (err) {
      log?.warn?.(`[avenlo-qq] registerProactiveDeliveryChannel failed: ${err instanceof Error ? err.message : String(err)}`)
      return () => {}
    }
    attachedArbiter = arbiter
    let cleaned = false
    const disposeAttachment = (): void => {
      if (cleaned) return
      cleaned = true
      arbiterDisposers.delete(disposeAttachment)
      attachedArbiters.delete(arbiter)
      if (attachedArbiter === arbiter) attachedArbiter = null
      try {
        unregister()
      } catch (err) {
        log?.warn?.(`[avenlo-qq] unregister proactive delivery channel warning: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    arbiterDisposers.add(disposeAttachment)
    attachedArbiters.set(arbiter, disposeAttachment)
    return disposeAttachment
  }

  return {
    getActiveArbiter,
    getFocusState,
    deliverProactiveNudge,
    attachAttentionArbiter,
    dispose: () => {
      for (const disposeAttachment of [...arbiterDisposers]) disposeAttachment()
      arbiterDisposers.clear()
      attachedArbiter = null
    },
  }
}

/** Cordis injection callback scope providing `get` and `effect`. */
export interface OptionalArbiterScope {
  get(key: string): unknown
  effect(fn: () => () => void): void
}

/** Cordis context surface exposing `inject(['service'], cb)`. */
export interface OptionalArbiterInjector {
  inject(deps: readonly string[], callback: (scope: OptionalArbiterScope) => void): unknown
}

/** Check whether a Cordis context exposes `ctx.inject(['service'], cb)` for late service attachment. */
export function isOptionalArbiterInjector(value: object): value is OptionalArbiterInjector {
  const fn: unknown = Reflect.get(value, 'inject')
  return typeof fn === 'function'
}

/** Type guard verifying an unknown service matches `avenloAttentionArbiter`. */
export function isAttentionArbiterLike(
  value: unknown,
): value is NonNullable<DshHostContextLike['avenloAttentionArbiter']> {
  return typeof value === 'object'
    && value !== null
    && 'getFocusLevel' in value
    && typeof value.getFocusLevel === 'function'
}
