/**
 * ProactiveEngine helper bridge handling meme selection, deferred candidate queueing under
 * deep flow / active typing, and replanned queue dispatch into `ProactiveEngine`.
 */
import { z } from 'zod'
import type { PetBubbleAction } from './desktop.ts'
import {
  buildAmbientContextFingerprint,
  buildLiveAmbientContext,
  dispatchReplannedAmbientQueue,
  enqueueDeferredAmbient,
  isDeepFlowPulse,
  isRetryableProactiveFailure,
  parseQueuedBubbleMetadata,
  requeuePreservingMetadata,
  type AmbientAttentionGate,
  type AmbientCandidate,
  type AmbientPulseContextSlice,
} from './ambient-replan-dispatcher.ts'
import { MEME_DESCRIPTIONS } from './meme-descriptions.ts'
import { pickDefined } from './shared.ts'
import type { PetNoticeActionHint } from './types.ts'
import type { ProactiveFeedbackOutcome } from './inner-state-notices.ts'
import type { PetProactiveDeliveryInput, PetProactiveDeliveryOutcome } from './proactive-delivery-bridge.ts'

/**
 * 统一事件驱动唤醒控制器：优先向宿主 `AttentionArbiter.registerWakeupTask` 注册合并唤醒任务，
 * 通过显式状态字段 `nextWakeupDueAt` 保证到期时 `due <= nowMs` 真实触发，并在触发前后推进下一次时刻防止 `0ms` 空转；
 * 独立单测缺少仲裁器时复用同一状态机挂单次 `setTimeout().unref()`，彻底消除盲 `setInterval` 空转。
 */
export class EventDrivenWakeupController {
  private wakeupUnregister: (() => void) | undefined
  private standaloneTimer: ReturnType<typeof setTimeout> | undefined
  private nextWakeupDueAt: number | null = null
  private pendingEarlierAt: number | null = null
  private inDue = false
  private disposed = false

  constructor(
    private readonly taskId: string,
    private readonly intervalMs: number,
    private readonly now: () => number,
    private readonly resolveGate: () => AmbientAttentionGate | undefined,
    private readonly computeTargetDueAt: (nowMs: number) => number | null,
    private readonly onDue: (nowMs: number) => void | Promise<void>,
  ) {}

  private clearStandaloneTimerOnly(): void {
    if (this.standaloneTimer === undefined) return
    clearTimeout(this.standaloneTimer)
    this.standaloneTimer = undefined
  }

  private resolveDueAt(nowMs: number): number | null {
    if (this.disposed || this.intervalMs <= 0) {
      this.nextWakeupDueAt = null
      return null
    }
    const target = this.computeTargetDueAt(nowMs)
    if (target === null || !Number.isFinite(target)) {
      this.nextWakeupDueAt = null
      return null
    }
    if (this.nextWakeupDueAt === null) {
      this.nextWakeupDueAt = target
    }
    return this.nextWakeupDueAt
  }

  private isDisposed(): boolean {
    return this.disposed
  }

  private takePendingEarlier(): number | null {
    const requested = this.pendingEarlierAt
    this.pendingEarlierAt = null
    return requested
  }

  private async handleDue(firedAt: number): Promise<void> {
    if (this.disposed || this.intervalMs <= 0) return
    const baseNow = Number.isFinite(firedAt) ? firedAt : this.now()
    this.inDue = true
    this.pendingEarlierAt = null
    this.nextWakeupDueAt = baseNow + this.intervalMs
    try {
      await this.onDue(baseNow)
    } finally {
      this.inDue = false
      const requestedEarlier = this.takePendingEarlier()
      if (this.isDisposed() || this.intervalMs <= 0) {
        this.nextWakeupDueAt = null
      } else {
        const afterMs = Math.max(baseNow, this.now())
        const target = this.computeTargetDueAt(afterMs)
        if (target === null || !Number.isFinite(target)) {
          this.nextWakeupDueAt = null
        } else {
          const nextAt = Math.max(afterMs + this.intervalMs, target)
          this.nextWakeupDueAt = requestedEarlier !== null && requestedEarlier > afterMs
            ? Math.min(nextAt, requestedEarlier)
            : nextAt
        }
      }
    }
  }

  /** 读取当前已排定的下一次唤醒时刻（仅供诊断与单测观测）。 */
  nextDueAt(): number | null {
    return this.nextWakeupDueAt
  }

  /** 请求不晚于 `targetAt` 的提前唤醒（例如回合结束或待结算事件），自动取较早值。 */
  requestEarlier(targetAt: number): void {
    if (this.disposed || this.intervalMs <= 0 || !Number.isFinite(targetAt)) return
    if (this.inDue) {
      this.pendingEarlierAt = this.pendingEarlierAt === null ? targetAt : Math.min(this.pendingEarlierAt, targetAt)
      return
    }
    this.nextWakeupDueAt = this.nextWakeupDueAt === null ? targetAt : Math.min(this.nextWakeupDueAt, targetAt)
    this.sync()
  }

  clearStandalone(): void {
    this.clearStandaloneTimerOnly()
    this.nextWakeupDueAt = null
    this.pendingEarlierAt = null
    this.resolveGate()?.rescheduleWakeups?.(this.now())
  }

  private armStandalone(nowMs = this.now()): void {
    this.clearStandaloneTimerOnly()
    if (this.disposed || this.intervalMs <= 0) return
    const dueAt = this.resolveDueAt(nowMs)
    if (dueAt === null) return
    const delayMs = Math.max(1, Math.min(2_147_483_647, Math.ceil(dueAt - nowMs)))
    const timer = setTimeout(() => {
      if (this.standaloneTimer === timer) this.standaloneTimer = undefined
      if (this.disposed) return
      const firedAt = this.now()
      const currentDue = this.resolveDueAt(firedAt)
      if (currentDue === null) return
      if (currentDue > firedAt) {
        this.armStandalone(firedAt)
        return
      }
      void this.handleDue(firedAt)
        .catch((error: unknown) => {
          console.warn('pet: proactive wakeup tick failed:', error)
        })
        .finally(() => {
          if (!this.disposed && this.wakeupUnregister === undefined) this.armStandalone()
        })
    }, delayMs)
    timer.unref()
    this.standaloneTimer = timer
  }

  /** 注册或刷新仲裁器合并唤醒（或独立单次定时器）。 */
  sync(): void {
    if (this.disposed || this.intervalMs <= 0) return
    const nowMs = this.now()
    if (!this.inDue) {
      const target = this.computeTargetDueAt(nowMs)
      if (target === null || !Number.isFinite(target)) {
        this.nextWakeupDueAt = null
      } else {
        this.nextWakeupDueAt = this.nextWakeupDueAt === null ? target : Math.min(this.nextWakeupDueAt, target)
      }
    }
    const gate = this.resolveGate()
    if (gate?.registerWakeupTask !== undefined) {
      this.clearStandaloneTimerOnly()
      if (this.wakeupUnregister === undefined) {
        this.wakeupUnregister = gate.registerWakeupTask(
          this.taskId,
          t => this.resolveDueAt(t),
          t => this.handleDue(t),
        )
      } else {
        gate.rescheduleWakeups?.(nowMs)
      }
      return
    }
    this.armStandalone(nowMs)
  }

  /** 解除当前仲裁器合并唤醒租约（例如仲裁器重载卸载时），按需回退独立单次定时器保持活跃。 */
  detachWakeupSchedule(armStandaloneFallback = true): void {
    this.wakeupUnregister?.()
    this.wakeupUnregister = undefined
    if (armStandaloneFallback && !this.disposed && this.intervalMs > 0) this.armStandalone(this.now())
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.nextWakeupDueAt = null
    this.pendingEarlierAt = null
    this.clearStandaloneTimerOnly()
    this.wakeupUnregister?.()
    this.wakeupUnregister = undefined
  }
}

const WAKEUP_RECHECK_INTERVAL_MS = 60_000

/** Race `promise` against `signal` aborting so hung auxiliary streams cannot stall callers forever. */
export function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    const reason: unknown = signal.reason
    return Promise.reject(reason instanceof Error ? reason : new Error('aborted', { cause: reason }))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      const reason: unknown = signal.reason
      reject(reason instanceof Error ? reason : new Error('aborted', { cause: reason }))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error instanceof Error ? error : new Error(String(error), { cause: error }))
      },
    )
  })
}

/** 计算主动开聊引擎下次有意义的事件驱动唤醒时刻（`null` 表示无需唤醒）。 */
export function computeProactiveWakeupAt(params: {
  readonly nowMs: number
  readonly intervalMs: number
  readonly inactive: boolean
  readonly temporarilySuspended?: boolean
  readonly enabled: boolean
  readonly lastUserInteractionAt: number
  readonly lastCheckinAt: number
  readonly neglectedThresholdMs: number
  readonly checkinGapMs: number
  readonly pendingNoticeExpiryAt?: number
  readonly immediateCheckPending?: boolean
}): number | null {
  if (params.inactive || params.intervalMs <= 0) return null
  if (params.temporarilySuspended === true) {
    return params.nowMs + Math.max(params.intervalMs, WAKEUP_RECHECK_INTERVAL_MS)
  }
  const candidates: number[] = [params.lastUserInteractionAt + params.neglectedThresholdMs]
  if (params.pendingNoticeExpiryAt !== undefined) candidates.push(params.pendingNoticeExpiryAt)
  if (params.enabled) candidates.push(Math.max(params.lastCheckinAt + params.checkinGapMs, params.lastUserInteractionAt + 90_000))
  if (params.immediateCheckPending === true) candidates.push(params.nowMs + params.intervalMs)
  return Math.max(params.nowMs + params.intervalMs, Math.min(...candidates))
}

export interface StoredLocalCalibration {
  cooldownMultiplier: number
  consecutiveNegative: number
  positiveStreak: number
  replied: number
  dismissed: number
  ignored: number
  silencedAfter: number
  lastFeedbackAt?: number
}

const MIN_FEEDBACK_MULTIPLIER = 0.65
const MAX_FEEDBACK_MULTIPLIER = 4.0

export function roundFeedbackMultiplier(value: number): number {
  const clamped = Math.max(MIN_FEEDBACK_MULTIPLIER, Math.min(MAX_FEEDBACK_MULTIPLIER, value))
  return Math.round(clamped * 1000) / 1000
}

export const FEEDBACK_OUTCOME_RULES: Readonly<Record<ProactiveFeedbackOutcome, {
  readonly counter: 'replied' | 'dismissed' | 'ignored' | 'silencedAfter'
  readonly negDelta: number
  readonly factor: number
  readonly resetNeg?: boolean
}>> = {
  replied: { counter: 'replied', negDelta: 0, factor: 0.85, resetNeg: true },
  dismissed: { counter: 'dismissed', negDelta: 1, factor: 1.5 },
  ignored: { counter: 'ignored', negDelta: 1, factor: 1.2 },
  silenced_after: { counter: 'silencedAfter', negDelta: 2, factor: 2.0 },
}

export function emptyCalibration(): StoredLocalCalibration {
  return { cooldownMultiplier: 1, consecutiveNegative: 0, positiveStreak: 0, replied: 0, dismissed: 0, ignored: 0, silencedAfter: 0 }
}

export function estimateProactiveTokens(text: string, tierBMaxTokens = 512): number {
  const chars = Array.from(text).length
  return Math.max(16, Math.min(tierBMaxTokens + 64, Math.ceil(chars * 0.85) + 48))
}

export function inferProactiveKindFromNoticeId(noticeId: string | undefined): string | undefined {
  const clean = noticeId?.trim()
  if (!clean || !clean.startsWith('proactive-')) return undefined
  const withoutPrefix = clean.startsWith('proactive-tierb-')
    ? clean.slice('proactive-tierb-'.length)
    : clean.slice('proactive-'.length)
  const withoutUuid = withoutPrefix.replace(/-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, '')
  return withoutUuid.length > 0 && withoutUuid !== withoutPrefix ? withoutUuid : undefined
}

const PROACTIVE_MEME_BY_KIND: Readonly<Record<string, string>> = {
  'late-night-grind': '压力一只大肥鱼',
  'late-night-anger': '压力一只大肥鱼',
  'neglected-3h': '吃白饭的大肥鱼',
  'ide-stuck': '黎曼猜想没证明喵',
  'video-tease': '就一碗',
  'video-after-work': '就一碗',
  'idle-rest': '就一碗',
  'first-open': 'Ciallo',
  'welcome-back': 'Ciallo',
  'next-day-digest': 'Ciallo',
  'ambient-checkin': 'Ciallo',
}

/** Pick a valid meme asset name associated with a proactive notice kind. */
/** Parse persisted Pro-Memory feedback state JSON into a validated v1 snapshot, or `undefined` if malformed. */
const ProactiveFeedbackFileSchema = z.object({
  version: z.literal(1),
  calibration: z.array(z.unknown()),
  retiredIntentIds: z.array(z.unknown()),
})

const FeedbackCalibrationItemSchema = z.object({
  kind: z.string(),
  cooldownMultiplier: z.number(),
  consecutiveNegative: z.number().catch(0),
  positiveStreak: z.number().catch(0),
  replied: z.number().catch(0),
  dismissed: z.number().catch(0),
  ignored: z.number().catch(0),
  silencedAfter: z.number().catch(0),
  lastFeedbackAt: z.number().optional().catch(undefined),
})

export function parseProactiveFeedbackStateJson(
  rawJson: string,
): import('./proactive-engine.ts').ProactiveFeedbackState | undefined {
  const doc = ProactiveFeedbackFileSchema.safeParse(JSON.parse(rawJson))
  if (!doc.success) return undefined
  const calibration = doc.data.calibration
    .map(item => FeedbackCalibrationItemSchema.safeParse(item))
    .filter(parsed => parsed.success)
    .map(parsed => pickDefined({ ...parsed.data })) as import('./proactive-engine.ts').ProactiveCalibrationSnapshot[]
  const retiredIntentIds = doc.data.retiredIntentIds.filter((entry): entry is string => typeof entry === 'string')
  return { version: 1, calibration, retiredIntentIds }
}

/** Populate local calibration & retired-intent collections from a persisted v1 feedback snapshot. */
export function hydrateLocalFeedbackMaps(
  state: import('./proactive-engine.ts').ProactiveFeedbackState,
  localCalibrationByKind: Map<string, StoredLocalCalibration>,
  retiredIntentIds: Set<string>,
): void {
  const version: number = state.version
  if (version !== 1) return
  for (const snap of state.calibration) {
    const cleanKind = snap.kind.trim()
    if (!cleanKind || localCalibrationByKind.has(cleanKind)) continue
    localCalibrationByKind.set(cleanKind, {
      cooldownMultiplier: roundFeedbackMultiplier(snap.cooldownMultiplier),
      consecutiveNegative: Math.max(0, Math.trunc(snap.consecutiveNegative)),
      positiveStreak: Math.max(0, Math.trunc(snap.positiveStreak)),
      replied: Math.max(0, Math.trunc(snap.replied)),
      dismissed: Math.max(0, Math.trunc(snap.dismissed)),
      ignored: Math.max(0, Math.trunc(snap.ignored)),
      silencedAfter: Math.max(0, Math.trunc(snap.silencedAfter)),
      ...pickDefined({ lastFeedbackAt: Number.isFinite(snap.lastFeedbackAt) ? snap.lastFeedbackAt : undefined }),
    })
    if (localCalibrationByKind.size >= 64) break
  }
  for (const rawId of state.retiredIntentIds) {
    const clean = rawId.trim()
    if (!clean) continue
    retiredIntentIds.add(clean)
    if (retiredIntentIds.size >= 64) break
  }
}

export function pickProactiveMemeImage(kind: string): string | undefined {
  const candidate = PROACTIVE_MEME_BY_KIND[kind] ?? '可爱'
  return Object.hasOwn(MEME_DESCRIPTIONS, candidate) ? candidate : undefined
}

/** Enqueue a boundary-gated proactive companion candidate into `AttentionGate` during active focus/typing. */
export function enqueueProactiveDeferredCandidate(params: {
  readonly gate: AmbientAttentionGate | undefined
  readonly kind: string
  readonly sessionId: string | null
  readonly text: string
  readonly actions: readonly PetBubbleAction[]
  readonly actionHint: PetNoticeActionHint
  readonly imageName?: string | undefined
  readonly noticeTtlMs: number
  readonly queueTtlMs: number
  readonly pulse: AmbientPulseContextSlice | undefined
  readonly nowMs: number
}): AmbientCandidate | undefined {
  const { gate, kind, sessionId, text, actions, actionHint, imageName, noticeTtlMs, queueTtlMs, pulse, nowMs } = params
  if (gate?.enqueueAmbient === undefined) return undefined
  const contextFingerprint = buildAmbientContextFingerprint(pulse, sessionId)
  const payload: Record<string, unknown> = {
    source: 'proactive',
    kind,
    actions,
    actionHint,
    ttlMs: noticeTtlMs,
    ...pickDefined({ imageName }),
  }
  return enqueueDeferredAmbient(gate, {
    category: kind,
    dedupeKey: `proactive:${kind}`,
    sessionId,
    text,
    ttlMs: queueTtlMs,
    createdAt: nowMs,
    requireWorkflowBoundary: true,
    presentationMode: isDeepFlowPulse(pulse) ? 'peripheral-glow' : 'bubble',
    ...pickDefined({ contextFingerprint }),
    payload,
  })
}

/** Input descriptor for dispatching replanned proactive/untagged ambient candidates. */
export interface RunProactiveReplannerInput {
  readonly gate: AmbientAttentionGate | undefined
  readonly pulse: AmbientPulseContextSlice | undefined
  readonly defaultSessionId: string | null
  readonly allRootsIdle: boolean
  readonly atWorkflowBoundary: boolean
  readonly nowMs: number
  readonly recentlyDispatchedKeys: Map<string, number>
  readonly defaultNoticeTtlMs: number
  readonly policy: { readonly minGapMs: number; readonly healthyDailyCap: number; readonly kindCooldownMs: number }
  readonly proactivity: number | undefined
  readonly isSilent: boolean
  readonly isPanicSilent: boolean
  readonly hasActiveCall: boolean
  readonly isDisposed: boolean
  readonly isPaused: boolean
  readonly isFocusSilent: boolean
  readonly canEmitKind: (kind: string, nowMs: number) => boolean
  readonly pushNotice: (
    sessionId: string | null,
    text: string,
    ttlMs: number,
    options: {
      noticeId?: string
      actions?: readonly PetBubbleAction[]
      priority?: 'normal' | 'interactive'
      actionHint?: PetNoticeActionHint
      imageName?: string
    },
  ) => boolean
  readonly deliverNotice?: (input: PetProactiveDeliveryInput) => Promise<PetProactiveDeliveryOutcome>
  /** Shared single-flight ref preventing concurrent multi-candidate async delivery bursts. */
  readonly pendingDeliveryRef?: { current: Promise<void> | undefined }
  /** Optional clock provider used when checking candidate expiry on async rollback (defaults to `Date.now`). */
  readonly now?: () => number
  /** Optional live check preventing rollback requeue after silence/dispose engages. */
  readonly isBlockedNow?: () => boolean
  readonly recordEmitted: (
    noticeId: string,
    kind: string,
    nowMs: number,
    opts?: { readonly skipArbiterRecord?: boolean; readonly trackDesktopFeedback?: boolean },
  ) => void
  readonly resolveActionHint: (kind: string) => PetNoticeActionHint
}

/** Replan proactive/shared candidates in `AttentionGate` at ticks or boundaries and genuinely dispatch cleared items. */
export function runProactiveAmbientReplan(input: RunProactiveReplannerInput): number {
  const { gate, nowMs, policy } = input
  if (input.isDisposed || input.isFocusSilent || input.isSilent || input.isPanicSilent || input.hasActiveCall || input.isPaused) {
    return 0
  }
  if (!input.allRootsIdle || gate?.replanAmbient === undefined) return 0
  const outcome = dispatchReplannedAmbientQueue({
    gate,
    liveContext: buildLiveAmbientContext({
      pulse: input.pulse,
      sessionId: input.defaultSessionId,
      allRootsIdle: input.allRootsIdle,
      atWorkflowBoundary: input.atWorkflowBoundary,
      nowMs,
    }),
    nowMs,
    recentlyDispatchedKeys: input.recentlyDispatchedKeys,
    acceptCandidate: (candidate) => {
      const source = parseQueuedBubbleMetadata(candidate).source
      return source === 'proactive' || source === undefined
    },
    shouldDropBlocked: () => input.isDisposed || input.isFocusSilent || input.isSilent || input.isPanicSilent || input.hasActiveCall,
    emitOptionsForCandidate: () => ({
      silent: input.isSilent,
      panicSilent: input.isPanicSilent,
      hasActiveCall: input.hasActiveCall,
      ...pickDefined({ proactivity: input.proactivity }),
      minProactivity: 20,
      minGapMs: policy.minGapMs,
      maxDailyNotices: policy.healthyDailyCap,
      categoryCooldownMs: policy.kindCooldownMs,
    }),
    canEmitCandidate: candidate => input.canEmitKind(candidate.category, nowMs),
    emitCandidate: (candidate, resolvedMode, isGlow) => {
      const meta = parseQueuedBubbleMetadata(candidate)
      const kind = meta.kind ?? candidate.category
      const noticeId = `proactive-${kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      const targetSid = candidate.sessionId ?? input.defaultSessionId
      const imageName = meta.imageName ?? pickProactiveMemeImage(kind)
      const noticeOpts = {
        noticeId,
        priority: resolvedMode === 'peripheral-glow' || isGlow ? 'normal' as const : (meta.priority ?? 'interactive' as const),
        actionHint: meta.actionHint ?? input.resolveActionHint(kind),
        ...pickDefined({ actions: meta.actions, imageName }),
      }
      const ttlMs = meta.ttlMs ?? input.defaultNoticeTtlMs
      if (input.deliverNotice !== undefined) {
        const inFlightRef = input.pendingDeliveryRef
        if (inFlightRef !== undefined && inFlightRef.current !== undefined) return false
        const dedupeKey = candidate.dedupeKey || candidate.id
        const rollbackFailed = (reason?: string): void => {
          input.recentlyDispatchedKeys.delete(dedupeKey)
          const blockedNow = input.isBlockedNow?.() ?? (input.isDisposed || input.isFocusSilent
            || input.isSilent || input.isPanicSilent || input.hasActiveCall)
          const currentNow = input.now?.() ?? Date.now()
          if (!blockedNow && isRetryableProactiveFailure(reason) && candidate.expiresAt > currentNow) {
            requeuePreservingMetadata(gate, candidate)
          }
        }
        const task = input.deliverNotice({
          source: 'proactive-engine',
          category: kind,
          sessionId: targetSid as import('@deepseek-ai/dsh-session/types').SessionId | null,
          text: candidate.text,
          ttlMs,
          options: noticeOpts,
          nowMs,
        }).then((result) => {
          if (result.delivered) {
            if (!input.isDisposed && input.isBlockedNow?.() !== true) {
              input.recordEmitted(noticeId, kind, nowMs, {
                skipArbiterRecord: result.viaArbiter,
                trackDesktopFeedback: result.surface === 'desktop_pet',
              })
            }
            return
          }
          rollbackFailed(result.reason)
        }).catch((error: unknown) => {
          console.warn('pet: replan proactive delivery failed:', error instanceof Error ? error.message : String(error))
          rollbackFailed('arbiter_dispatch_error')
        }).finally(() => {
          if (inFlightRef !== undefined && inFlightRef.current === task) inFlightRef.current = undefined
        })
        if (inFlightRef !== undefined) inFlightRef.current = task
        return true
      }
      const ok = input.pushNotice(targetSid, candidate.text, ttlMs, noticeOpts)
      if (!ok) return false
      input.recordEmitted(noticeId, kind, nowMs)
      return true
    },
  })
  return outcome.delivered
}
