/**
 * Bridge & boundary-replanner dispatcher connecting host `avenloAttentionArbiter` / `avenloAttentionGate`
 * (`enqueueAmbient` / `drainAmbient` / `replanAmbient` / focus & wakeup arbiter APIs) with Pet's
 * proactive, flow-break, and inner-state notice channels.
 */
import type { PetBubbleAction } from './desktop.ts'
import {
  isAttentionArbiterServicePort,
  type AmbientGateEvaluation,
  type AttentionArbiterServicePort,
  type AttentionFocusLevel,
  type BackgroundLlmBudgetSnapshot,
  type BackgroundLlmPermitDecision,
  type BackgroundLlmPermitRequest,
  type FocusSignalInput,
  type ProactiveDeliveryRequest,
  type ProactiveDeliveryRouteResult,
  type ProactiveDeliverySurface,
} from './service-contracts.ts'
import { finiteNumber, isRecord, lruSet, pickDefined } from './shared.ts'
import type { PetNoticeActionHint } from './types.ts'

const DEFAULT_REPLAN_DEDUPE_WINDOW_MS = 60_000
const MAX_REPLAN_DEDUPE_ENTRIES = 128

/** User response outcome recorded against proactive ambient notices for cooldown self-calibration. */
export type ProactiveFeedbackOutcome = 'replied' | 'dismissed' | 'ignored' | 'silenced_after'

/** Presentation channel hint for non-intrusive ambient nudges. */
export type AmbientPresentationMode = 'peripheral-glow' | 'bubble'

/** Options accepted by `AttentionGate.canEmitAmbient`. */
export interface AmbientEmitOptions {
  readonly silent?: boolean
  readonly panicSilent?: boolean
  readonly hasActiveCall?: boolean
  readonly proactivity?: number | undefined
  readonly minProactivity?: number
  readonly minGapMs?: number
  readonly maxDailyNotices?: number
  readonly categoryCooldownMs?: number
  readonly bypassCategoryCooldown?: boolean
}

/** Candidate input accepted by `AttentionGate.enqueueAmbient`. */
export interface AmbientCandidateInput {
  readonly id?: string
  readonly category: string
  readonly dedupeKey?: string
  readonly sessionId?: string | null
  readonly text: string
  readonly ttlMs?: number
  readonly createdAt?: number
  readonly expiresAt?: number
  readonly contextFingerprint?: string
  readonly requireWorkflowBoundary?: boolean
  readonly presentationMode?: AmbientPresentationMode
  readonly payload?: Record<string, unknown>
}

/** Normalized candidate stored inside the host `AttentionGate` ambient queue. */
export interface AmbientCandidate {
  readonly id: string
  readonly category: string
  readonly dedupeKey: string
  readonly sessionId: string | null
  readonly text: string
  readonly createdAt: number
  readonly expiresAt: number
  readonly contextFingerprint?: string
  readonly requireWorkflowBoundary?: boolean
  readonly presentationMode?: AmbientPresentationMode
  readonly payload?: Record<string, unknown>
}

/** Live user/activity context evaluated when replanning queued ambient nudges. */
export interface AmbientLiveContext {
  readonly fingerprint?: string
  readonly inDeepFlow?: boolean
  readonly atWorkflowBoundary?: boolean
  readonly preferPeripheralGlow?: boolean
  readonly nowMs?: number
}

/** Per-candidate boundary evaluation output returned by `replanAmbient`. */
export interface BoundaryDeliveryEvaluation<T extends AmbientCandidate = AmbientCandidate> {
  readonly candidate: T
  readonly action: 'deliver' | 'hold' | 'withdraw'
  readonly reason: string
  readonly resolvedPresentation: AmbientPresentationMode
  readonly peripheralGlowHint: boolean
}

/** Partitioned queue outcome produced by `AttentionGate.replanAmbient`. */
export interface ReplannedAmbientQueueResult<T extends AmbientCandidate = AmbientCandidate> {
  readonly deliver: readonly T[]
  readonly held: readonly T[]
  readonly withdrawn: readonly T[]
  readonly withdrawnIds: readonly string[]
  readonly peripheralGlowIds: readonly string[]
  readonly decisions: readonly BoundaryDeliveryEvaluation<T>[]
}

/** Ambient & event-driven arbiter contract of host `avenloAttentionArbiter` / `avenloAttentionGate` service. */
export interface AmbientAttentionGate {
  canEmitAmbient(category: string, nowMs?: number, options?: AmbientEmitOptions): boolean
  recordAmbientEmitted(category: string, nowMs?: number): void
  enqueueAmbient?(candidate: AmbientCandidateInput): AmbientCandidate | undefined
  drainAmbient?(nowMs?: number): readonly AmbientCandidate[]
  replanAmbient?(
    liveContext?: AmbientLiveContext,
    filter?: (candidate: AmbientCandidate) => boolean,
  ): ReplannedAmbientQueueResult | undefined
  recordAmbientFeedback?(category: string, outcome: ProactiveFeedbackOutcome, nowMs?: number): unknown
  supersedeAmbientIgnored?(
    category: string,
    outcome: Exclude<ProactiveFeedbackOutcome, 'ignored'>,
    nowMs?: number,
  ): unknown
  hydrateAmbientCalibration?(entries: readonly {
    readonly category: string
    readonly cooldownMultiplier: number
    readonly consecutiveNegative: number
    readonly positiveStreak: number
    readonly replied: number
    readonly dismissed: number
    readonly ignored: number
    readonly silencedAfter: number
    readonly lastFeedbackAt?: number
  }[]): void
  getAmbientCalibration?(category: string): {
    readonly cooldownMultiplier: number
    readonly consecutiveNegative: number
  } | undefined
  getFocusLevel?(nowMs?: number): AttentionFocusLevel
  afkDurationMs?(nowMs?: number): number
  hasRemoteDeliveryChannel?(): boolean
  updateFocusSignal?(signal: FocusSignalInput): AttentionFocusLevel
  dispatchProactiveDelivery?(
    request: ProactiveDeliveryRequest,
    desktopDeliver?: (request: ProactiveDeliveryRequest) => boolean | Promise<boolean>,
  ): Promise<ProactiveDeliveryRouteResult>
  evaluateAmbientGate?(category: string, nowMs?: number, options?: AmbientEmitOptions): AmbientGateEvaluation | undefined
  acquireBackgroundLlmPermit?(request: BackgroundLlmPermitRequest): BackgroundLlmPermitDecision | undefined
  recordBackgroundLlmUsage?(tokens: number, nowMs?: number, reservationId?: string): void
  releaseBackgroundLlmPermit?(reservationId: string, nowMs?: number): boolean
  getBackgroundLlmBudget?(nowMs?: number): BackgroundLlmBudgetSnapshot | undefined
  registerWakeupTask?(
    id: string,
    computeNextDueAt: (nowMs: number) => number | null,
    onDue: (nowMs: number) => void | Promise<void>,
  ): () => void
  rescheduleWakeups?(nowMs?: number): void
}

/** Minimal desktop pulse slice inspected for context fingerprinting, deep-flow detection, and boundary transitions. */
export interface AmbientPulseContextSlice {
  readonly enabled: boolean
  readonly paused: boolean
  readonly category: string
  readonly processTag?: string
  readonly idleMs: number
  readonly continuousCategoryMs: number
}

/** Optional bubble payload metadata serialized inside `AmbientCandidate.payload`. */
export interface QueuedAmbientNoticeMetadata {
  readonly source?: 'proactive' | 'flow-break' | 'inner-state' | undefined
  readonly actions?: readonly PetBubbleAction[] | undefined
  readonly actionHint?: PetNoticeActionHint | undefined
  readonly imageName?: string | undefined
  readonly ttlMs?: number | undefined
  readonly priority?: 'normal' | 'interactive' | undefined
  readonly kind?: string | undefined
}

function parseFocusLevel(value: unknown): AttentionFocusLevel | undefined {
  return value === 'L0_CODING_FLOW'
    || value === 'L1_ACTIVE_CHAT'
    || value === 'L2_IDLE_TRANSITION'
    || value === 'L3_DEEP_IDLE'
    || value === 'DND_OR_CALL'
    ? value
    : undefined
}

function parsePresentationMode(value: unknown): AmbientPresentationMode | undefined {
  return value === 'peripheral-glow' || value === 'bubble' ? value : undefined
}

function parseAmbientCandidate(raw: unknown): AmbientCandidate | undefined {
  if (!isRecord(raw)) return undefined
  const id = typeof raw.id === 'string' && raw.id.trim().length > 0 ? raw.id : undefined
  const category = typeof raw.category === 'string' && raw.category.trim().length > 0 ? raw.category : undefined
  const dedupeKey = typeof raw.dedupeKey === 'string' && raw.dedupeKey.trim().length > 0 ? raw.dedupeKey : category
  const text = typeof raw.text === 'string' ? raw.text : undefined
  const createdAt = finiteNumber(raw.createdAt)
  const expiresAt = finiteNumber(raw.expiresAt)
  if (id === undefined || category === undefined || dedupeKey === undefined || text === undefined
    || createdAt === undefined || expiresAt === undefined) {
    return undefined
  }
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : null
  const contextFingerprint = typeof raw.contextFingerprint === 'string' && raw.contextFingerprint.trim().length > 0
    ? raw.contextFingerprint
    : undefined
  const requireWorkflowBoundary = typeof raw.requireWorkflowBoundary === 'boolean'
    ? raw.requireWorkflowBoundary
    : undefined
  const presentationMode = parsePresentationMode(raw.presentationMode)
  const payload = isRecord(raw.payload) ? { ...raw.payload } : undefined
  return {
    id,
    category,
    dedupeKey,
    sessionId,
    text,
    createdAt,
    expiresAt,
    ...pickDefined({ contextFingerprint, requireWorkflowBoundary, presentationMode, payload }),
  }
}

function parseAmbientCandidateList(raw: unknown): readonly AmbientCandidate[] {
  if (!Array.isArray(raw)) return []
  const items: AmbientCandidate[] = []
  for (const entry of raw) {
    const parsed = parseAmbientCandidate(entry)
    if (parsed !== undefined) items.push(parsed)
  }
  return items
}

function parseStringArray(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((item): item is string => typeof item === 'string')
}

function parseReplannedAmbientResult(raw: unknown): ReplannedAmbientQueueResult | undefined {
  if (!isRecord(raw)) return undefined
  const deliver = parseAmbientCandidateList(raw.deliver)
  const held = parseAmbientCandidateList(raw.held)
  const withdrawn = parseAmbientCandidateList(raw.withdrawn)
  const withdrawnIds = parseStringArray(raw.withdrawnIds)
  const peripheralGlowIds = parseStringArray(raw.peripheralGlowIds)
  const decisions: BoundaryDeliveryEvaluation[] = Array.isArray(raw.decisions)
    ? raw.decisions.flatMap((entry) => {
      if (!isRecord(entry)) return []
      const candidate = parseAmbientCandidate(entry.candidate)
      const action = entry.action === 'deliver' || entry.action === 'hold' || entry.action === 'withdraw'
        ? entry.action
        : undefined
      const resolvedPresentation = parsePresentationMode(entry.resolvedPresentation) ?? 'bubble'
      if (candidate === undefined || action === undefined || typeof entry.reason !== 'string') return []
      return [{
        candidate,
        action,
        reason: entry.reason,
        resolvedPresentation,
        peripheralGlowHint: entry.peripheralGlowHint === true,
      }]
    })
    : []
  return { deliver, held, withdrawn, withdrawnIds, peripheralGlowIds, decisions }
}

function parseAmbientGateEvaluation(raw: unknown): AmbientGateEvaluation | undefined {
  if (!isRecord(raw) || typeof raw['allowed'] !== 'boolean') return undefined
  const focusLevel = parseFocusLevel(raw['focusLevel'])
  if (focusLevel === undefined) return undefined
  const reason = typeof raw['reason'] === 'string' ? raw['reason'] : undefined
  return { allowed: raw['allowed'], focusLevel, ...pickDefined({ reason }) }
}

function parseBackgroundLlmPermitDecision(raw: unknown): BackgroundLlmPermitDecision | undefined {
  if (!isRecord(raw) || typeof raw['allowed'] !== 'boolean') return undefined
  const focusLevel = parseFocusLevel(raw['focusLevel'])
  const remainingCalls = finiteNumber(raw['remainingCalls'])
  const remainingTokens = finiteNumber(raw['remainingTokens'])
  if (focusLevel === undefined || remainingCalls === undefined || remainingTokens === undefined) return undefined
  const reason = typeof raw['reason'] === 'string' ? raw['reason'] : undefined
  const reservationId = typeof raw['reservationId'] === 'string' && raw['reservationId'].trim().length > 0
    ? raw['reservationId']
    : undefined
  return { allowed: raw['allowed'], focusLevel, remainingCalls, remainingTokens, ...pickDefined({ reason, reservationId }) }
}

function parseBackgroundLlmBudget(raw: unknown): BackgroundLlmBudgetSnapshot | undefined {
  if (!isRecord(raw) || typeof raw['day'] !== 'string') return undefined
  const usedCalls = finiteNumber(raw['usedCalls'])
  const maxCalls = finiteNumber(raw['maxCalls'])
  const usedTokens = finiteNumber(raw['usedTokens'])
  const maxTokens = finiteNumber(raw['maxTokens'])
  if (usedCalls === undefined || maxCalls === undefined || usedTokens === undefined || maxTokens === undefined) return undefined
  return { day: raw['day'], usedCalls, maxCalls, usedTokens, maxTokens }
}

function parseProactiveDeliverySurface(value: unknown): ProactiveDeliverySurface | undefined {
  return value === 'desktop_pet' || value === 'qq_owner_dm' || value === 'suppressed' ? value : undefined
}

function parseProactiveDeliveryRouteResult(raw: unknown, fallbackEventKey: string): ProactiveDeliveryRouteResult {
  if (!isRecord(raw)) {
    return { delivered: false, surface: 'suppressed', eventKey: fallbackEventKey, reason: 'invalid_route_result' }
  }
  const surface = parseProactiveDeliverySurface(raw['surface']) ?? 'suppressed'
  const eventKey = typeof raw['eventKey'] === 'string' && raw['eventKey'].trim().length > 0
    ? raw['eventKey']
    : fallbackEventKey
  const reason = typeof raw['reason'] === 'string' && raw['reason'].trim().length > 0 ? raw['reason'] : undefined
  return {
    delivered: raw['delivered'] === true,
    surface,
    eventKey,
    ...pickDefined({ reason }),
  }
}

function attachAttentionArbiterOptionalMethods(
  service: AttentionArbiterServicePort,
  base: AmbientAttentionGate,
): void {
  if (typeof service.recordAmbientFeedback === 'function') {
    base.recordAmbientFeedback = (category, outcome, nowMs) => service.recordAmbientFeedback?.(category, outcome, nowMs)
  }
  if (typeof service.supersedeAmbientIgnored === 'function') {
    base.supersedeAmbientIgnored = (category, outcome, nowMs) => service.supersedeAmbientIgnored?.(category, outcome, nowMs)
  }
  if (typeof service.hydrateAmbientCalibration === 'function') {
    base.hydrateAmbientCalibration = (entries) => { service.hydrateAmbientCalibration?.(entries) }
  }
  if (typeof service.getAmbientCalibration === 'function') {
    base.getAmbientCalibration = (category) => {
      const snap = service.getAmbientCalibration?.(category)
      const cooldownMultiplier = isRecord(snap) ? finiteNumber(snap.cooldownMultiplier) : undefined
      const consecutiveNegative = isRecord(snap) ? finiteNumber(snap.consecutiveNegative) : undefined
      return cooldownMultiplier !== undefined && consecutiveNegative !== undefined
        ? { cooldownMultiplier, consecutiveNegative }
        : undefined
    }
  }
  if (typeof service.enqueueAmbient === 'function') {
    base.enqueueAmbient = (candidate: AmbientCandidateInput) => parseAmbientCandidate(service.enqueueAmbient?.(candidate))
  }
  if (typeof service.drainAmbient === 'function') {
    base.drainAmbient = (nowMs?: number) => parseAmbientCandidateList(service.drainAmbient?.(nowMs))
  }
  if (typeof service.replanAmbient === 'function') {
    base.replanAmbient = (liveContext?: AmbientLiveContext, filter?: (candidate: AmbientCandidate) => boolean) => {
      const wrappedFilter = filter === undefined
        ? undefined
        : (rawCandidate: unknown): boolean => {
          const parsed = parseAmbientCandidate(rawCandidate)
          return parsed !== undefined && filter(parsed)
        }
      return parseReplannedAmbientResult(service.replanAmbient?.(liveContext, wrappedFilter))
    }
  }
  if (typeof service.getFocusLevel === 'function') {
    base.getFocusLevel = (nowMs?: number) => parseFocusLevel(service.getFocusLevel?.(nowMs)) ?? 'L2_IDLE_TRANSITION'
  }
  if (typeof service.afkDurationMs === 'function') {
    base.afkDurationMs = (nowMs?: number) => {
      const raw = finiteNumber(service.afkDurationMs?.(nowMs))
      return raw !== undefined && raw >= 0 ? raw : 0
    }
  }
  if (typeof service.hasRemoteDeliveryChannel === 'function') {
    base.hasRemoteDeliveryChannel = () => service.hasRemoteDeliveryChannel?.() === true
  }
  if (typeof service.updateFocusSignal === 'function') {
    base.updateFocusSignal = (signal: FocusSignalInput) =>
      parseFocusLevel(service.updateFocusSignal?.(signal)) ?? 'L2_IDLE_TRANSITION'
  }
  if (typeof service.dispatchProactiveDelivery === 'function') {
    base.dispatchProactiveDelivery = async (request, desktopDeliver) => {
      const raw = await Promise.resolve(service.dispatchProactiveDelivery?.(request, desktopDeliver))
      return parseProactiveDeliveryRouteResult(raw, request.eventKey)
    }
  }
  if (typeof service.evaluateAmbientGate === 'function') {
    base.evaluateAmbientGate = (category, nowMs, options) =>
      parseAmbientGateEvaluation(service.evaluateAmbientGate?.(category, nowMs, options as Record<string, unknown> | undefined))
  }
  if (typeof service.acquireBackgroundLlmPermit === 'function') {
    base.acquireBackgroundLlmPermit = request => parseBackgroundLlmPermitDecision(service.acquireBackgroundLlmPermit?.(request))
  }
  if (typeof service.recordBackgroundLlmUsage === 'function') {
    base.recordBackgroundLlmUsage = (tokens, nowMs, reservationId) => {
      service.recordBackgroundLlmUsage?.(tokens, nowMs, reservationId)
    }
  }
  if (typeof service.releaseBackgroundLlmPermit === 'function') {
    base.releaseBackgroundLlmPermit = (reservationId, nowMs) =>
      service.releaseBackgroundLlmPermit?.(reservationId, nowMs) === true
  }
  if (typeof service.getBackgroundLlmBudget === 'function') {
    base.getBackgroundLlmBudget = nowMs => parseBackgroundLlmBudget(service.getBackgroundLlmBudget?.(nowMs))
  }
  if (typeof service.registerWakeupTask === 'function') {
    base.registerWakeupTask = (id, computeNextDueAt, onDue) => service.registerWakeupTask?.(id, computeNextDueAt, onDue) ?? (() => {})
  }
  if (typeof service.rescheduleWakeups === 'function') {
    base.rescheduleWakeups = (nowMs?: number) => { service.rescheduleWakeups?.(nowMs) }
  }
}

/**
 * Wrap a raw host `avenloAttentionArbiter` / `avenloAttentionGate` service into a validated
 * {@link AmbientAttentionGate} exposing focus-level, background-LLM permit, coalesced wakeup,
 * feedback calibration, and boundary-replanning methods without `.call`/`.apply` or unsafe casts.
 */
export function wrapAttentionGateService(rawValue: unknown): AmbientAttentionGate | undefined {
  if (!isAttentionArbiterServicePort(rawValue)) return undefined
  const base: AmbientAttentionGate = {
    canEmitAmbient: (category, nowMs, options) =>
      rawValue.canEmitAmbient(category, nowMs, options as Record<string, unknown> | undefined) === true,
    recordAmbientEmitted: (category, nowMs) => { rawValue.recordAmbientEmitted(category, nowMs) },
  }
  attachAttentionArbiterOptionalMethods(rawValue, base)
  return base
}

/** Build a stable context fingerprint from desktop activity pulse and bound session identity. */
export function buildAmbientContextFingerprint(
  pulse: AmbientPulseContextSlice | undefined,
  sessionId?: string | null,
): string | undefined {
  if (pulse !== undefined && pulse.enabled) {
    const tag = typeof pulse.processTag === 'string' ? pulse.processTag.trim() : ''
    return tag.length > 0 ? `${pulse.category}:${tag}` : pulse.category
  }
  const cleanSid = typeof sessionId === 'string' ? sessionId.trim() : ''
  return cleanSid.length > 0 ? `session:${cleanSid}` : undefined
}

/** Determine whether live desktop activity indicates uninterrupted active keystroke/deep-flow focus. */
export function isDeepFlowPulse(pulse: AmbientPulseContextSlice | undefined): boolean {
  if (pulse === undefined || !pulse.enabled || pulse.paused) return false
  const focusedWork = pulse.category === 'coding' || pulse.category === 'terminal' || pulse.category === 'docs'
  return focusedWork && pulse.idleMs < 3_000
}

/** Detect an explicit workflow boundary transition when leaving deep-flow typing or focused work. */
export function detectPulseBoundaryTransition(
  previous: AmbientPulseContextSlice | undefined,
  current: AmbientPulseContextSlice | undefined,
): boolean {
  if (previous === undefined || current === undefined || !current.enabled || current.paused) return false
  if (!isDeepFlowPulse(previous)) return false
  if (previous.category !== current.category) return true
  return previous.idleMs < 3_000 && current.idleMs >= 3_000
}

/** Assemble live workflow/context inputs passed to `gate.replanAmbient(liveContext)`. */
export function buildLiveAmbientContext(input: {
  readonly pulse?: AmbientPulseContextSlice | undefined
  readonly sessionId?: string | null | undefined
  readonly allRootsIdle: boolean
  readonly atWorkflowBoundary?: boolean
  readonly inDeepFlow?: boolean
  readonly nowMs?: number
}): AmbientLiveContext {
  const inDeepFlow = input.inDeepFlow ?? (!input.allRootsIdle || isDeepFlowPulse(input.pulse))
  const atWorkflowBoundary = input.atWorkflowBoundary === true
  const fingerprint = buildAmbientContextFingerprint(input.pulse, input.sessionId)
  return {
    inDeepFlow,
    atWorkflowBoundary,
    preferPeripheralGlow: inDeepFlow && !atWorkflowBoundary,
    ...pickDefined({ fingerprint, nowMs: input.nowMs }),
  }
}

/** Safely enqueue a suppressed or boundary-deferred ambient candidate when the host gate exposes `enqueueAmbient`. */
export function enqueueDeferredAmbient(
  gate: AmbientAttentionGate | undefined,
  candidate: AmbientCandidateInput,
): AmbientCandidate | undefined {
  return gate?.enqueueAmbient?.(candidate)
}

function isActionHint(value: unknown): value is PetNoticeActionHint {
  return value === 'greet' || value === 'care' || value === 'tease' || value === 'think'
    || value === 'listen' || value === 'scold' || value === 'comfort' || value === 'celebrate'
    || value === 'sleepy' || value === 'hungry' || value === 'thirsty'
}

function parseBubbleActions(raw: unknown): readonly PetBubbleAction[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const actions: PetBubbleAction[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.label !== 'string') continue
    const primary = typeof item.primary === 'boolean' ? item.primary : undefined
    const sessionId = typeof item.sessionId === 'string' ? item.sessionId : undefined
    const draft = typeof item.draft === 'string' ? item.draft : undefined
    actions.push({
      id: item.id,
      label: item.label,
      ...pickDefined({ primary, sessionId, draft }),
    })
  }
  return actions.length > 0 ? actions : undefined
}

/** Parse optional queued bubble metadata carried on `AmbientCandidate.payload`. */
export function parseQueuedBubbleMetadata(candidate: AmbientCandidate): QueuedAmbientNoticeMetadata {
  const payload = candidate.payload
  if (!isRecord(payload)) return {}
  const source: QueuedAmbientNoticeMetadata['source'] =
    payload.source === 'proactive' || payload.source === 'flow-break' || payload.source === 'inner-state'
      ? payload.source
      : undefined
  const actions = parseBubbleActions(payload.actions)
  const actionHint = isActionHint(payload.actionHint) ? payload.actionHint : undefined
  const imageName = typeof payload.imageName === 'string' && payload.imageName.trim().length > 0
    ? payload.imageName
    : undefined
  const ttlMs = finiteNumber(payload.ttlMs)
  const priority: QueuedAmbientNoticeMetadata['priority'] =
    payload.priority === 'normal' || payload.priority === 'interactive'
      ? payload.priority
      : undefined
  const kind = typeof payload.kind === 'string' && payload.kind.trim().length > 0 ? payload.kind : undefined
  return {
    ...(source === undefined ? {} : { source }),
    ...(actions === undefined ? {} : { actions }),
    ...(actionHint === undefined ? {} : { actionHint }),
    ...(imageName === undefined ? {} : { imageName }),
    ...(ttlMs === undefined ? {} : { ttlMs }),
    ...(priority === undefined ? {} : { priority }),
    ...(kind === undefined ? {} : { kind }),
  }
}

const NON_RETRYABLE_DELIVERY_REASONS = new Set([
  'already_delivered_on_sibling_surface',
  'disposed',
  'empty_text',
  'delivery_in_flight',
])

/** Return true when a suppressed/failed async proactive delivery should be rolled back and retried later. */
export function isRetryableProactiveFailure(reason: string | undefined): boolean {
  return reason === undefined || !NON_RETRYABLE_DELIVERY_REASONS.has(reason)
}

/** Re-enqueue an ambient candidate into `gate` preserving its original ID, deadline, and payload metadata. */
export function requeuePreservingMetadata(gate: AmbientAttentionGate, candidate: AmbientCandidate): void {
  const originalTtlMs = Math.max(1, candidate.expiresAt - candidate.createdAt)
  gate.enqueueAmbient?.({
    id: candidate.id,
    category: candidate.category,
    dedupeKey: candidate.dedupeKey,
    sessionId: candidate.sessionId,
    text: candidate.text,
    ttlMs: originalTtlMs,
    createdAt: candidate.createdAt,
    expiresAt: candidate.expiresAt,
    ...pickDefined({
      contextFingerprint: candidate.contextFingerprint,
      requireWorkflowBoundary: candidate.requireWorkflowBoundary,
      presentationMode: candidate.presentationMode,
      payload: candidate.payload,
    }),
  })
}

/** Parameters governing replanned ambient queue evaluation, gating, deduplication, and delivery. */
export interface DispatchReplannedAmbientParams {
  readonly gate: AmbientAttentionGate | undefined
  readonly liveContext: AmbientLiveContext
  readonly nowMs: number
  readonly recentlyDispatchedKeys: Map<string, number>
  readonly dedupeWindowMs?: number
  readonly acceptCandidate?: (candidate: AmbientCandidate) => boolean
  readonly canEmitCandidate: (candidate: AmbientCandidate, emitOptions: AmbientEmitOptions) => boolean
  readonly shouldDropBlocked?: () => boolean
  readonly emitOptionsForCandidate?: (candidate: AmbientCandidate) => AmbientEmitOptions
  readonly emitCandidate: (
    candidate: AmbientCandidate,
    resolvedMode: AmbientPresentationMode,
    isGlowHinted: boolean,
  ) => boolean
}

/**
 * Replan the host `AttentionGate` queue against `liveContext`, withdraw drifted/expired items,
 * and dispatch cleared candidates through `canEmitAmbient` + deduplication without dropping other owners.
 */
export function dispatchReplannedAmbientQueue(params: DispatchReplannedAmbientParams): {
  readonly delivered: number
  readonly withdrawnIds: readonly string[]
  readonly heldCount: number
} {
  const { gate, liveContext, nowMs, recentlyDispatchedKeys } = params
  if (gate?.replanAmbient === undefined) {
    return { delivered: 0, withdrawnIds: [], heldCount: 0 }
  }
  const dedupeWindowMs = params.dedupeWindowMs ?? DEFAULT_REPLAN_DEDUPE_WINDOW_MS
  for (const [key, emittedAt] of recentlyDispatchedKeys) {
    if (nowMs - emittedAt >= dedupeWindowMs) {
      recentlyDispatchedKeys.delete(key)
    }
  }

  const plan = gate.replanAmbient({ ...liveContext, nowMs }, params.acceptCandidate)
  if (plan === undefined) {
    return { delivered: 0, withdrawnIds: [], heldCount: 0 }
  }
  const dropBlocked = params.shouldDropBlocked?.() === true
  const glowIds = new Set(plan.peripheralGlowIds)
  let delivered = 0

  for (const candidate of plan.deliver) {
    if (candidate.expiresAt <= nowMs) continue
    if (params.acceptCandidate !== undefined && !params.acceptCandidate(candidate)) {
      requeuePreservingMetadata(gate, candidate)
      continue
    }

    const dedupeKey = candidate.dedupeKey || candidate.id
    const lastEmittedAt = recentlyDispatchedKeys.get(dedupeKey)
    if (lastEmittedAt !== undefined && nowMs - lastEmittedAt < dedupeWindowMs) {
      continue
    }

    const emitOptions = params.emitOptionsForCandidate?.(candidate) ?? {}
    if (!params.canEmitCandidate(candidate, emitOptions)) {
      if (!dropBlocked && candidate.expiresAt > nowMs) {
        requeuePreservingMetadata(gate, candidate)
      }
      continue
    }

    const decision = plan.decisions.find(item => item.candidate.id === candidate.id)
    const isGlowHinted = glowIds.has(candidate.id) || decision?.peripheralGlowHint === true
    const resolvedMode = decision?.resolvedPresentation ?? candidate.presentationMode ?? 'bubble'
    if (params.emitCandidate(candidate, resolvedMode, isGlowHinted)) {
      lruSet(recentlyDispatchedKeys, dedupeKey, nowMs, MAX_REPLAN_DEDUPE_ENTRIES)
      delivered += 1
    } else if (!dropBlocked && candidate.expiresAt > nowMs) {
      requeuePreservingMetadata(gate, candidate)
    }
  }

  return {
    delivered,
    withdrawnIds: plan.withdrawnIds,
    heldCount: plan.held.length,
  }
}

/**
 * Drain queued candidates owned by `source` from `gate` while leaving candidates from other
 * channels untouched inside `gate`'s queue (used when one channel mutes or resets on silence).
 */
export function drainOwnedAmbientCandidates(
  gate: AmbientAttentionGate | undefined,
  source: 'proactive' | 'flow-break' | 'inner-state',
  nowMs: number,
): void {
  if (gate?.drainAmbient === undefined) return
  const drained = gate.drainAmbient(nowMs)
  if (gate.enqueueAmbient === undefined) return
  for (const item of drained) {
    const itemSource = parseQueuedBubbleMetadata(item).source
    if (itemSource !== source && !(source === 'proactive' && itemSource === undefined)) {
      requeuePreservingMetadata(gate, item)
    }
  }
}
