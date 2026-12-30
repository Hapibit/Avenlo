/** Companion posture lookup, tactile/feeding interactions, and proactive settings helpers for `PetUiRemote`. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { LEGACY_PET_ID, parsePetId } from './collection.ts'
import { asRecord as record, debugPetOptionalError, readOptionalService } from './ephemeral-chat.ts'
import { normalizeOrganizeUserRules } from './file-organizer-rules.ts'
import type { ProactiveDailyUsage, ProactiveEngine } from './proactive-engine.ts'
import { isLiveRootAgent, listLiveRootAgents } from './runtime-helpers.ts'
import { readCompanionService, readCompanionUiService, readDesktopPulseService } from './service-contracts.ts'
import { isRecord, nonEmptyTrimmed, pickDefined } from './shared.ts'
import { desktopInteractionSettings, isValidVibePreset, proactiveChatSettings } from './state.ts'
import type { PetStore } from './store.ts'
import type { NormalizedOrganizeUserRules, PetId, PetOrganizeUserRules, PetVibePreset } from './types.ts'

export type PetCompanionInteractionKind = 'sleep' | 'wake' | 'feed' | 'drink' | 'petting' | 'poke' | 'tickle' | 'soothe' | 'tail-slap' | 'sulking'
export type PetLocalStoreInteractionKind = 'sleep' | 'wake' | 'feed' | 'drink' | 'petting' | 'poke' | 'tickle' | 'soothe'
export type RecentInteractionEntry = { kind: string; summary: string; at: number }

type PetInteractionService = {
  recordPetInteraction(sessionId: SessionId | null, action: PetCompanionInteractionKind, signal: AbortSignal): Promise<boolean>
}

export interface PetInteractionDeps {
  readonly ctx: Context
  readonly store: PetStore
  readonly proactiveEngine: ProactiveEngine | undefined
  readonly recentInteractions: Map<string, RecentInteractionEntry>
  readonly defaultPetId: (rawPetId?: string) => PetId
}

const RECENT_INTERACTION_SUMMARIES: Readonly<Record<string, string>> = {
  petting: '刚刚被温柔摸了摸头，心情暖洋洋的',
  tickle: '刚刚被轻轻挠痒痒，咯咯笑了好一阵',
  poke: '刚刚被戳了脸颊，有点小傲娇',
  'tail-slap': '刚刚被连戳惹毛甩尾抗议过，还在小小傲娇',
  sulking: '刚刚被戳得背身赌气，等待被顺毛哄好',
  soothe: '刚刚被温柔顺毛哄好了，心情多云转晴',
  feed: '刚刚吃了一顿热乎饭，元气满满',
  meal: '刚刚吃了一碗热乎饭，特别满足',
  drink: '刚刚吃了冰西瓜消暑消火，心情大好',
  token: '刚刚嚼了一颗 Token 小零食，眼睛亮晶晶的',
  sleep: '刚刚迷迷糊糊准备打个盹',
  wake: '刚刚伸了个大懒腰醒过来',
}

const FEEDBACK_OUTCOMES = new Set<string>(['replied', 'dismissed', 'ignored', 'silenced_after'])

const toLocalStoreInteractionKind = (kind: PetCompanionInteractionKind): PetLocalStoreInteractionKind => (
  kind === 'tail-slap' || kind === 'sulking' ? 'poke' : kind
)

const hasServiceMethod = <T>(value: unknown, method: keyof T & string): value is T => (
  isRecord(value) && typeof value[method] === 'function'
)

const isValidGestureKind = (v: unknown): v is 'petting' | 'poke' | 'tickle' | 'soothe' | 'tail-slap' | 'sulking' => (
  typeof v === 'string' && ['petting', 'poke', 'tickle', 'soothe', 'tail-slap', 'sulking'].includes(v)
)

const isValidFeedingTreat = (v: unknown): v is 'meal' | 'drink' | 'token' => (
  v === 'meal' || v === 'drink' || v === 'token'
)

const isSilentObject = (value: unknown): boolean => {
  const state = record(value)
  return state?.silent === true || state?.muted === true || state?.proactivity === 0
}

/** Narrow an unknown argument into an `AbortSignal`-like value when it carries an `aborted` property. */
export const asAbortSignalLike = (value: unknown): AbortSignal | undefined => (
  typeof value === 'object' && value !== null && 'aborted' in value ? (value as AbortSignal) : undefined
)

/**
 * 读取当前表达姿态及全局静默状态。
 * @param ctx Host 上下文。
 * @param sessionId 可选会话身份，用于读取会话姿态。
 * @returns 是否处于静默，以及可选的心情标签。
 */
export function readCompanionPosture(ctx: Context, sessionId?: string): { silent: boolean; moodLabel?: string } {
  const service = readCompanionService(ctx)
  if (service === undefined) return { silent: false }

  let directSilent = false
  let raw: unknown
  try {
    if (typeof service.silent === 'function' && service.silent() === true) directSilent = true
    if (typeof service.proactivity === 'function' && service.proactivity() === 0) directSilent = true
    if (sessionId !== undefined && typeof service.snapshotFor === 'function') raw = service.snapshotFor(sessionId)
    else if (typeof service.snapshot === 'function') raw = service.snapshot()
    else if (typeof service.getSnapshot === 'function') raw = service.getSnapshot()
    else raw = service
  } catch (error) {
    ctx.logger.warn('桌宠：读取搭子表达状态失败', error instanceof Error ? error.name : typeof error)
    return { silent: directSilent }
  }

  const state = record(raw)
  const persona = record(state?.persona)
  const silent = directSilent || isSilentObject(state) || isSilentObject(persona) || isSilentObject(persona?.style)
    || isSilentObject(state?.posture) || isSilentObject(state?.settings)
  const label = record(state?.mood)?.label
  return typeof label === 'string' && label.trim().length > 0 ? { silent, moodLabel: label.trim() } : { silent }
}

/** Record a short Chinese interaction summary for ephemeral quick-chat context grounding. */
function recordRecentInteraction(
  recentInteractions: Map<string, RecentInteractionEntry>,
  petId: PetId | string,
  kind: string,
): void {
  const summary = RECENT_INTERACTION_SUMMARIES[kind]
  if (summary === undefined) return
  recentInteractions.set(String(petId), { kind, summary, at: Date.now() })
}

const COMPANION_ATTACHED_PRESETS: ReadonlySet<string> = new Set(['chat', 'super-agent'])

function readAgentPreset(agent: Agent): string | undefined {
  const header = (agent.session as { header?: { agentPreset?: unknown } } | undefined)?.header
  return typeof header?.agentPreset === 'string' ? header.agentPreset : undefined
}

/**
 * Resolve the preferred companion-attached live root session ID for pet interactions.
 * Matches `avenloCompanion`'s session attachment rule (`agentPreset === 'chat' || agentPreset === 'super-agent'`),
 * returning `null` (sessionless) instead of picking an unattached preset such as `standard`.
 *
 * @param agents - Optional live agent registry from the Host context.
 * @returns First live root session ID using a companion-attached preset, or `null` for sessionless delivery.
 */
export function resolveCompanionPetSessionId(agents: Parameters<typeof listLiveRootAgents>[0]): SessionId | null {
  const companionRoot = listLiveRootAgents(agents).find((agent) => {
    const preset = readAgentPreset(agent)
    return preset !== undefined && COMPANION_ATTACHED_PRESETS.has(preset)
  })
  return companionRoot?.session.id ?? null
}

type ValidatedInteractionSession =
  | { readonly valid: true; readonly sessionId: SessionId | null }
  | { readonly valid: false }

function resolveValidatedInteractionSession(ctx: Context, sessionId: SessionId | null): ValidatedInteractionSession {
  if (sessionId === null) return { valid: true, sessionId: null }
  const agents = ctx.get('agents')
  if (agents === undefined) return { valid: false }
  const agent = agents.get(sessionId)
  if (!isLiveRootAgent(agents, agent)) return { valid: false }
  const preset = readAgentPreset(agent)
  if (preset !== undefined && !COMPANION_ATTACHED_PRESETS.has(preset)) {
    return { valid: true, sessionId: resolveCompanionPetSessionId(agents) }
  }
  return { valid: true, sessionId }
}

async function dispatchCompanionInteraction(
  deps: PetInteractionDeps,
  companion: PetInteractionService,
  petId: PetId,
  sessionId: SessionId | null,
  companionKind: PetCompanionInteractionKind,
  storeKind: PetLocalStoreInteractionKind,
  signal: AbortSignal,
): Promise<boolean> {
  const accepted = await companion.recordPetInteraction(sessionId, companionKind, signal)
  if (signal.aborted) return false
  deps.proactiveEngine?.recordUserActivity()
  if (!accepted) return false
  deps.store.recordPetInteraction(petId, storeKind)
  recordRecentInteraction(deps.recentInteractions, petId, companionKind)
  return true
}

async function commitDirectInteraction(
  deps: PetInteractionDeps,
  petId: PetId,
  sessionId: SessionId | null,
  companionKind: PetCompanionInteractionKind,
  storeKind: PetLocalStoreInteractionKind,
  signal: AbortSignal,
): Promise<boolean> {
  const resolved = resolveValidatedInteractionSession(deps.ctx, sessionId)
  if (!resolved.valid) return false
  const companion = readOptionalService(deps.ctx, 'avenloCompanion')
  if (hasServiceMethod<PetInteractionService>(companion, 'recordPetInteraction')) {
    return dispatchCompanionInteraction(deps, companion, petId, resolved.sessionId, companionKind, storeKind, signal)
  }
  const localAccepted = deps.store.recordPetInteraction(petId, storeKind)
  if (localAccepted) {
    recordRecentInteraction(deps.recentInteractions, petId, companionKind)
    deps.proactiveEngine?.recordUserActivity()
  }
  return localAccepted
}

/**
 * Deduplicate and forward a renderer-originated interaction to `avenloCompanion` and local store memory.
 *
 * @param deps - Shared pet interaction dependencies.
 * @param petId - Target pet identifier.
 * @param sessionId - Selected live root session ID, or `null` for sessionless delivery.
 * @param generation - Active renderer generation used for deduplication.
 * @param combined - Combined cancellation signal.
 * @param kind - Companion interaction kind to record.
 * @param marker - Monotonic deduplication marker for sleep, gesture, or feeding playback.
 * @returns `true` when `avenloCompanion` accepted and committed the interaction.
 */
export async function projectPetInteraction(
  deps: PetInteractionDeps,
  petId: string,
  sessionId: SessionId | null,
  generation: number,
  combined: AbortSignal,
  kind: PetCompanionInteractionKind,
  marker: { sleepOrdinal: number } | { gestureOrdinal: number } | { feedingPlayback: string },
): Promise<boolean> {
  const resolved = resolveValidatedInteractionSession(deps.ctx, sessionId)
  if (!resolved.valid) return false
  const id = parsePetId(petId)
  const companion = readOptionalService(deps.ctx, 'avenloCompanion')
  if (!hasServiceMethod<PetInteractionService>(companion, 'recordPetInteraction') || !deps.store.claimUserInteraction(id, generation, marker)) {
    return false
  }
  return dispatchCompanionInteraction(deps, companion, id, resolved.sessionId, kind, toLocalStoreInteractionKind(kind), combined)
}

/**
 * Validate and forward a monotonic per-renderer tactile gesture.
 *
 * @param deps - Shared pet interaction dependencies.
 * @param petId - Target pet identifier.
 * @param sessionId - Selected live root session ID, or `null` for sessionless delivery.
 * @param generation - Active renderer generation.
 * @param gestureId - Positive monotonic per-renderer gesture ordinal.
 * @param kind - Tactile gesture kind.
 * @param combined - Combined cancellation signal.
 * @returns `true` when the gesture was accepted and recorded.
 */
export async function executeRecordPetGesture(
  deps: PetInteractionDeps,
  petId: string,
  sessionId: SessionId | null,
  generation: number,
  gestureId: number,
  kind: 'petting' | 'poke' | 'tickle' | 'soothe' | 'tail-slap' | 'sulking',
  combined: AbortSignal,
): Promise<boolean> {
  if (!isValidGestureKind(kind)) throw new Error('pet: unsupported gesture kind')
  return projectPetInteraction(deps, petId, sessionId, generation, combined, kind, { gestureOrdinal: gestureId })
}

/**
 * Validate and record an owner UI tactile gesture.
 *
 * @param deps - Shared pet interaction dependencies.
 * @param request - Optional pet/session target and explicit gesture kind.
 * @param combined - Combined cancellation signal.
 * @returns `true` when the gesture was accepted by `avenloCompanion` or persisted locally.
 */
export async function executeRecordGesture(
  deps: PetInteractionDeps,
  request: {
    petId?: string
    sessionId?: SessionId | null
    gesture: 'petting' | 'poke' | 'tickle' | 'soothe' | 'tail-slap' | 'sulking'
  },
  combined: AbortSignal,
): Promise<boolean> {
  const gesture: unknown = request.gesture
  if (!isValidGestureKind(gesture)) throw new Error('pet: unsupported gesture kind')
  const id = deps.defaultPetId(request.petId)
  const resolvedSession: SessionId | null = request.sessionId !== undefined
    ? request.sessionId
    : resolveCompanionPetSessionId(deps.ctx.get('agents'))
  return commitDirectInteraction(deps, id, resolvedSession, gesture, toLocalStoreInteractionKind(gesture), combined)
}

/**
 * Forward a completed feeding playback or immediate meal/drink/token treat interaction.
 *
 * @param deps - Shared pet interaction dependencies.
 * @param petId - Target pet identifier (legacy positional form) or structured treat/playback request.
 * @param sessionId - Optional live root session ID (legacy positional form).
 * @param directSecondSignal - Optional cancellation signal passed in the second argument position.
 * @param generation - Optional renderer generation (legacy positional form).
 * @param playbackId - Optional completed feeding playback identifier (legacy positional form).
 * @param combined - Combined cancellation signal.
 * @returns `true` when the feeding or hydration treat was accepted.
 */
export async function executeRecordPetFeeding(
  deps: PetInteractionDeps,
  petId:
    | string
    | {
      petId?: string
      sessionId?: SessionId | null
      generation?: number
      playbackId?: string
      treat?: 'meal' | 'drink' | 'token'
    },
  sessionId: SessionId | null | undefined,
  directSecondSignal: AbortSignal | undefined,
  generation: number | undefined,
  playbackId: string | undefined,
  combined: AbortSignal,
): Promise<boolean> {
  if (typeof petId === 'string') {
    if (sessionId === undefined || directSecondSignal !== undefined || typeof generation !== 'number' || typeof playbackId !== 'string') {
      return false
    }
    return projectPetInteraction(deps, petId, sessionId, generation, combined, 'feed', { feedingPlayback: playbackId })
  }
  const treat: unknown = petId.treat
  if (treat !== undefined && !isValidFeedingTreat(treat)) throw new Error('pet: invalid feeding treat')
  if (petId.playbackId !== undefined && typeof petId.generation === 'number' && petId.sessionId !== undefined) {
    return projectPetInteraction(
      deps,
      petId.petId ?? LEGACY_PET_ID,
      petId.sessionId,
      petId.generation,
      combined,
      treat === 'drink' ? 'drink' : 'feed',
      { feedingPlayback: petId.playbackId },
    )
  }
  const targetId = deps.defaultPetId(petId.petId)
  const companionAction: PetCompanionInteractionKind = treat === 'drink' ? 'drink' : 'feed'
  const targetSession: SessionId | null = petId.sessionId !== undefined
    ? petId.sessionId
    : resolveCompanionPetSessionId(deps.ctx.get('agents'))
  const ok = await commitDirectInteraction(deps, targetId, targetSession, companionAction, companionAction, combined)
  if (ok && treat === 'token') recordRecentInteraction(deps.recentInteractions, targetId, 'token')
  return ok
}

/** Read the authoritative persisted proactive settings snapshot and daily usage counters. */
export function readProactiveSettingsView(
  ctx: Context,
  store: PetStore,
  proactiveEngine: ProactiveEngine | undefined,
  defaultPetId: (rawPetId?: string) => PetId,
  petId?: string,
  overrideUsage?: ProactiveDailyUsage,
): {
  enabled: boolean
  vibePreset: PetVibePreset
  ambientSightEnabled: boolean
  voiceEnabled: boolean
  voiceHotkey: string
  desktopWatchEnabled: boolean
  warehouseDir: string
  organizeRules: NormalizedOrganizeUserRules
  edgePeekEnabled: boolean
  windowSupervisorEnabled: boolean
  dailyTurnsUsed: number
  dailyTokensUsed: number
  dailyMaxTurns: number
  dailyMaxTokens: number
} {
  const view = store.viewFor(defaultPetId(petId))
  const proactive = proactiveChatSettings(view.profile)
  const desktop = desktopInteractionSettings(view.profile)
  const usage = overrideUsage ?? proactiveEngine?.getDailyUsage() ?? {
    dailyTurnsUsed: 0,
    dailyTokensUsed: 0,
    dailyMaxTurns: proactive.vibePreset === 'focus-silent' ? 0 : proactive.dailyMaxTurns,
    dailyMaxTokens: proactive.vibePreset === 'focus-silent' ? 0 : proactive.dailyMaxTokens,
  }
  const pulse = readDesktopPulseService(ctx)
  const ambientSightEnabled = overrideUsage === undefined && typeof pulse?.isEnabled === 'function'
    ? pulse.isEnabled()
    : (view.profile.ambientSightEnabled ?? false)
  return {
    enabled: proactive.enabled,
    vibePreset: proactive.vibePreset,
    ambientSightEnabled,
    voiceEnabled: proactive.voiceEnabled,
    voiceHotkey: proactive.voiceHotkey,
    desktopWatchEnabled: desktop.desktopWatchEnabled,
    warehouseDir: desktop.warehouseDir,
    organizeRules: desktop.organizeRules,
    edgePeekEnabled: desktop.edgePeekEnabled,
    windowSupervisorEnabled: desktop.windowSupervisorEnabled,
    ...usage,
  }
}

/** Persist proactive settings updates and synchronize desktop pulse and companion vibe preset services. */
export async function executeSetProactiveSettings(
  deps: {
    readonly ctx: Context
    readonly store: PetStore
    readonly proactiveEngine: ProactiveEngine | undefined
    readonly defaultPetId: (rawPetId?: string) => PetId
    readonly onDesktopInteractionChanged: (() => void) | undefined
  },
  request: {
    petId?: string
    enabled?: boolean
    vibePreset?: PetVibePreset
    ambientSightEnabled?: boolean
    voiceEnabled?: boolean
    voiceHotkey?: string
    dailyMaxTurns?: number
    dailyMaxTokens?: number
    desktopWatchEnabled?: boolean
    warehouseDir?: string
    organizeRules?: PetOrganizeUserRules
    edgePeekEnabled?: boolean
    windowSupervisorEnabled?: boolean
  },
  combined: AbortSignal,
) {
  if (request.vibePreset !== undefined && !isValidVibePreset(request.vibePreset)) {
    throw new Error('pet: invalid proactive vibe preset')
  }
  const sanitizedOrganizeRules = request.organizeRules === undefined ? undefined : normalizeOrganizeUserRules(request.organizeRules)
  const desktopPatchRaw = pickDefined({
    desktopWatchEnabled: request.desktopWatchEnabled,
    warehouseDir: request.warehouseDir,
    organizeRules: sanitizedOrganizeRules,
    edgePeekEnabled: request.edgePeekEnabled,
    windowSupervisorEnabled: request.windowSupervisorEnabled,
  })
  const desktopPatch = Object.keys(desktopPatchRaw).length > 0 ? desktopPatchRaw : undefined
  await deps.store.updateProactiveSettings(pickDefined({
    petId: request.petId,
    enabled: request.enabled,
    vibePreset: request.vibePreset,
    ambientSightEnabled: request.ambientSightEnabled,
    voiceEnabled: request.voiceEnabled,
    voiceHotkey: request.voiceHotkey,
    dailyMaxTurns: request.dailyMaxTurns,
    dailyMaxTokens: request.dailyMaxTokens,
    desktopInteraction: desktopPatch,
  }), combined)
  if (desktopPatch !== undefined) deps.onDesktopInteractionChanged?.()
  if (request.ambientSightEnabled !== undefined) {
    const pulse = readDesktopPulseService(deps.ctx)
    if (typeof pulse?.setEnabled === 'function') {
      try { pulse.setEnabled(request.ambientSightEnabled) }
      catch (error: unknown) { debugPetOptionalError(deps.ctx, 'desktop-pulse-sync', error) }
    }
  }
  if (request.vibePreset !== undefined) {
    const companionUi = readCompanionUiService(deps.ctx)
    const companion = readCompanionService(deps.ctx)
    if (typeof companionUi?.setVibePreset === 'function') {
      try { await Promise.resolve(companionUi.setVibePreset(request.vibePreset, combined)) }
      catch (error: unknown) { debugPetOptionalError(deps.ctx, 'companion-ui-vibe-sync', error) }
    } else if (typeof companion?.setVibePreset === 'function') {
      try { await Promise.resolve(companion.setVibePreset(request.vibePreset)) }
      catch (error: unknown) { debugPetOptionalError(deps.ctx, 'companion-vibe-sync', error) }
    }
  }
  return {
    ok: true,
    ...readProactiveSettingsView(
      deps.ctx, deps.store, deps.proactiveEngine, deps.defaultPetId, request.petId, deps.proactiveEngine?.syncSettings(),
    ),
  }
}

/** Validate and record proactive bubble feedback into `ProactiveEngine` and clear dismissed silent notices. */
export function executeRecordNoticeFeedback(
  store: PetStore,
  proactiveEngine: ProactiveEngine | undefined,
  request: {
    outcome: 'replied' | 'dismissed' | 'ignored' | 'silenced_after'
    noticeId?: string
    kind?: string
  },
): {
  ok: boolean
  kind?: string
  cooldownMultiplier?: number
  consecutiveNegative?: number
} {
  const rawRequest: unknown = request
  if (typeof rawRequest !== 'object' || rawRequest === null || !FEEDBACK_OUTCOMES.has(request.outcome)) {
    throw new Error('pet: invalid proactive notice feedback outcome')
  }
  if (request.outcome === 'dismissed') store.clearSilentNotices()
  if (proactiveEngine === undefined) return { ok: false }
  const snap = proactiveEngine.recordNoticeFeedback(request.outcome, pickDefined({
    noticeId: nonEmptyTrimmed(request.noticeId),
    kind: nonEmptyTrimmed(request.kind),
  }))
  return {
    ok: true,
    kind: snap.kind,
    cooldownMultiplier: snap.cooldownMultiplier,
    consecutiveNegative: snap.consecutiveNegative,
  }
}
