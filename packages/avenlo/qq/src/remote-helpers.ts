/**
 * Pure validators, formatters, and view mappers backing `remote.ts`.
 *
 * @module packages/avenlo/qq/src/remote-helpers.ts
 */

import {
  asQqUserId,
  DAILY_SURF_TOKENS_CAP,
  QQ_ID_RE,
  type QqAgentSessionOption,
  type QqCompanionUiOverview,
  type QqDeliveryTarget,
  type QqGatewayStatus,
  type QqGroupReplyMode,
  type QqOwnerAgentMode,
  type QqOwnerAgentTaskStatus,
  type QqPeerProfile,
  type QqProactiveReachoutStatus,
  type QqSettingsSaveRequest,
  type QqStickerRecord,
  type QqSurfItem,
  type QqSurfRuntimeStatus,
  type QqTtsBackend,
  type QqUserId,
  type QqVoiceReplyMode,
  type SqlPrepareFn,
} from './types.ts'
import {
  VALID_GROUP_REPLY_MODES,
  VALID_OWNER_AGENT_MODES,
  VALID_VOICE_REPLY_MODES,
  type PersistedQqSettings,
  type PersistedQqSettingsInput,
} from './config-store.ts'
import type { QqMemoryAdapter } from './memory-lens.ts'
import {
  DEFAULT_PROACTIVE_REACHOUT_CONFIG,
  isInQuietHours,
  type QqProactiveReachoutConfig,
} from './qq-proactive-reachout.ts'
import { isMaskPlaceholder, maskIdentifier } from './qq-shared-utils.ts'
import { buildStickerPreviewDataUrl } from './sticker-upload.ts'
import { isArchivedOwnerPrivateSticker, parseStickerTagsJson, type QqStickerVault, type StickerRow } from './stickers-store.ts'
import { PUBLIC_COMMENT_DISABLED, type CompanionSurfLedger, type SurfLedgerEntry } from './video-surf.ts'
import { DEFAULT_VOICE, isNativeSilkAvailable } from './voice-queue.ts'

export { isMaskPlaceholder, maskIdentifier, SECRET_MASK } from './qq-shared-utils.ts'

/** Request payload passed to `QqRemoteConfigState.synthesizeAuditionWavBase64`. */
export interface QqAuditionSynthRequest {
  backend: QqTtsBackend
  voiceId: string
  speechRate: number
  text: string
  apiKey: string | null
}

/** Mutable Host state backing `createQqCompanionUiRemote`. */
export interface QqRemoteConfigState {
  availability: 'available' | 'unavailable'
  unavailableReason?: string | undefined
  revision: number
  gatewayStatus: () => QqGatewayStatus
  botQq: string
  ownerQq: string
  wsUrl: string
  oneBotToken: string | null
  activeDeliveryTarget: QqDeliveryTarget
  lastNonSilentTarget?: 'desktop_pet' | 'qq_owner_dm' | undefined
  silentLatchActive: boolean
  ttsBackend: QqTtsBackend
  ttsVoiceId: string
  ttsSpeechRate: number
  ttsApiKey: string | null
  doubaoAppId?: string | null | undefined
  nativeSilkAvailable?: boolean | undefined
  surfEnabled: boolean
  surfFrameCount?: number | undefined
  autoReplyEnabled?: boolean | undefined
  groupReplyMode?: QqGroupReplyMode | undefined
  voiceReplyMode?: QqVoiceReplyMode | undefined
  allowStrangerPrivate?: boolean | undefined
  pokeBackEnabled?: boolean | undefined
  biliShareToOwnerEnabled?: boolean | undefined
  bubbleHumanizeEnabled?: boolean | undefined
  proactiveReachoutEnabled?: boolean | undefined
  proactiveMinIntervalMinutes?: number | undefined
  proactiveQuietStartHour?: number | undefined
  proactiveQuietEndHour?: number | undefined
  proactiveThreshold?: number | undefined
  proactiveRate?: number | undefined
  ownerAgentMode?: QqOwnerAgentMode | undefined
  ownerAgentSessionId?: string | null | undefined
  onSilentLatch?: ((silent: boolean) => void) | undefined
  onOwnerRebound?: ((prevOwnerQq: string, nextOwnerQq: string, prepare?: SqlPrepareFn) => void) | undefined
  onOwnerReboundCommitted?: ((prevOwnerQq: string, nextOwnerQq: string) => void) | undefined
  onOwnerAgentModeChanged?: ((mode: QqOwnerAgentMode) => void) | undefined
  onGatewayConfigChanged?: (() => void) | undefined
  onSettingsPersisted?: (() => void) | undefined
  synthesizeAuditionWavBase64?: ((req: QqAuditionSynthRequest) => Promise<{ durationMs: number; audioBase64: string }>) | undefined
}

type GlobalEventSubscriber = (event: string, fn: (payload: unknown) => void, options?: { global?: boolean }) => () => void

interface ContextGetLike {
  get?(key: string): unknown
}

function hasContextGet(ctx: object): ctx is ContextGetLike & { get(key: string): unknown } {
  return 'get' in ctx && typeof (ctx as ContextGetLike).get === 'function'
}

/** Safely read a host Cordis service property via `ctx.get(key)` with own-property/Reflect fallback. */
export function readHostServiceProp(ctx: object, key: string): unknown {
  if (hasContextGet(ctx)) {
    const lookedUp = ctx.get(key)
    if (lookedUp !== undefined) return lookedUp
    const desc = Object.getOwnPropertyDescriptor(ctx, key)
    if (desc && 'value' in desc && desc.value !== undefined) {
      const value: unknown = desc.value
      return value
    }
    return undefined
  }
  return Reflect.get(ctx, key)
}

/** Subscribe to a host-global Cordis event when `ctx.on` is available. */
export function subscribeGlobalEvent(
  ctx: object,
  eventName: string,
  listener: (payload: unknown) => void,
): (() => void) | undefined {
  const rawOn: unknown = Reflect.get(ctx, 'on')
  if (typeof rawOn !== 'function') return undefined
  const register = rawOn as GlobalEventSubscriber
  return register.call(ctx, eventName, listener, { global: true })
}

/** Extract a boolean silence value from either a bare boolean or `{ silent: boolean }` event payload. */
export function parseSilentEventPayload(payload: unknown): boolean | null {
  if (typeof payload === 'boolean') return payload
  if (typeof payload === 'object' && payload !== null && 'silent' in payload && typeof payload.silent === 'boolean') {
    return payload.silent
  }
  return null
}

/** Minimum permitted TTS speech rate multiplier. */
export const MIN_SPEECH_RATE = 0.75 as const
/** Maximum permitted TTS speech rate multiplier. */
export const MAX_SPEECH_RATE = 1.5 as const
/** Default Bilibili frame-sampling count for idle surfing (`0..8`). */
export const DEFAULT_SURF_FRAME_COUNT = 4 as const
/** Minimum allowed surf frame count (`0` disables frame sampling). */
export const MIN_SURF_FRAME_COUNT = 0 as const
/** Maximum allowed surf frame count. */
export const MAX_SURF_FRAME_COUNT = 8 as const

/** Validate that a surf frame count is an integer within `[0, 8]`. */
export const isValidSurfFrameCount = (n: unknown): n is number => (
  typeof n === 'number' && Number.isInteger(n) && n >= MIN_SURF_FRAME_COUNT && n <= MAX_SURF_FRAME_COUNT
)

/** Validate a QQ numeric identifier or OpenID using the shared `QQ_ID_RE` contract.
 * @param v - Candidate QQ id string.
 * @returns `true` when valid.
 */
export const isValidQqId = (v: string): boolean => QQ_ID_RE.test(v.trim())

/** Validate that a speech rate multiplier falls within `[0.75, 1.5]`.
 * @param r - Speech rate multiplier.
 * @returns `true` when finite and in range.
 */
export const isValidSpeechRate = (r: number): boolean => (
  Number.isFinite(r) && r >= MIN_SPEECH_RATE && r <= MAX_SPEECH_RATE
)

/** Verify that `k` names an isolated `social_dm:*` or `social_group:*` partition (never `owner_main`).
 * @param k - Scope key string.
 * @returns `true` when isolated from `owner_main`.
 */
export const isIsolatedSocialScopeKey = (k: string): boolean => (
  k.startsWith('social_dm:') || k.startsWith('social_group:')
)

/** Validate a `QqGroupReplyMode` union literal (`'mention' | 'smart' | 'all'`). */
export const isValidGroupReplyMode = (value: unknown): value is QqGroupReplyMode => (
  typeof value === 'string' && VALID_GROUP_REPLY_MODES.has(value as QqGroupReplyMode)
)

/** Validate a `QqVoiceReplyMode` union literal (`'text_only' | 'rare' | 'balanced' | 'frequent' | 'voice_first'`). */
export const isValidVoiceReplyMode = (value: unknown): value is QqVoiceReplyMode => (
  typeof value === 'string' && VALID_VOICE_REPLY_MODES.has(value as QqVoiceReplyMode)
)

/** Validate a `QqOwnerAgentMode` union literal (`'off' | 'explicit' | 'auto'`). */
export const isValidOwnerAgentMode = (value: unknown): value is QqOwnerAgentMode => (
  typeof value === 'string' && VALID_OWNER_AGENT_MODES.has(value as QqOwnerAgentMode)
)

/** Validate an optional target desktop root session ID (`null`, empty string, or non-skydive safe session ID). */
export const isValidOwnerAgentSessionId = (value: unknown): value is string | null => {
  if (value === null) return true
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed) return true
  return trimmed.length <= 128 && !trimmed.startsWith('avenlo-skydive-') && !/[\u0000-\u001f\u007f]/u.test(trimmed)
}

/** Validated fields extracted from `QqSettingsSaveRequest`. */
export interface ValidatedQqSettingsPatch {
  readonly nextWsUrl?: string | undefined
  readonly validatedBotQq: QqUserId | null
  readonly validatedOwnerQq: QqUserId | null
  readonly validatedTtsVoiceId?: string | undefined
  readonly validatedGroupReplyMode?: QqGroupReplyMode | undefined
  readonly validatedVoiceReplyMode?: QqVoiceReplyMode | undefined
  readonly validatedSurfFrameCount?: number | undefined
  readonly validatedProactiveMinIntervalMinutes?: number | undefined
  readonly validatedProactiveQuietStartHour?: number | undefined
  readonly validatedProactiveQuietEndHour?: number | undefined
  readonly validatedProactiveThreshold?: number | undefined
  readonly validatedProactiveRate?: number | undefined
  readonly validatedOwnerAgentMode?: QqOwnerAgentMode | undefined
  readonly validatedOwnerAgentSessionId?: string | null | undefined
  readonly fieldErrors: Record<string, string>
}

/** Validate all mutable fields on `QqSettingsSaveRequest` before applying any state change. */
export function validateQqSettingsSaveRequest(input: QqSettingsSaveRequest): ValidatedQqSettingsPatch {
  const fieldErrors: Record<string, string> = {}
  const nextWsUrl = input.wsUrl !== undefined ? input.wsUrl.trim() : undefined
  if (nextWsUrl !== undefined && !isValidWsUrl(nextWsUrl)) fieldErrors.wsUrl = 'Invalid ws:// or wss:// URL.'

  const rawBotQq = input.botQq !== undefined ? input.botQq.trim() : undefined
  const hasUnmaskedBotQq = rawBotQq !== undefined && rawBotQq.length > 0
    && !isMaskPlaceholder(rawBotQq) && !rawBotQq.includes('****')
  let validatedBotQq: QqUserId | null = null
  if (hasUnmaskedBotQq) {
    if (!isValidQqId(rawBotQq)) fieldErrors.botQq = 'Invalid QQ ID or OpenID.'
    else {
      try { validatedBotQq = asQqUserId(rawBotQq) } catch (err) {
        fieldErrors.botQq = err instanceof Error ? err.message : 'Invalid QQ ID or OpenID.'
      }
    }
  }

  const rawOwnerQq = input.ownerQq !== undefined ? input.ownerQq.trim() : undefined
  const hasUnmaskedOwnerQq = rawOwnerQq !== undefined && rawOwnerQq.length > 0
    && !isMaskPlaceholder(rawOwnerQq) && !rawOwnerQq.includes('****')
  let validatedOwnerQq: QqUserId | null = null
  if (hasUnmaskedOwnerQq) {
    if (!isValidQqId(rawOwnerQq)) fieldErrors.ownerQq = 'Invalid QQ ID or OpenID.'
    else {
      try { validatedOwnerQq = asQqUserId(rawOwnerQq) } catch (err) {
        fieldErrors.ownerQq = err instanceof Error ? err.message : 'Invalid QQ ID or OpenID.'
      }
    }
  }

  if (input.ttsSpeechRate !== undefined && !isValidSpeechRate(input.ttsSpeechRate)) {
    fieldErrors.ttsSpeechRate = 'Speech rate out of bounds.'
  }
  let validatedTtsVoiceId: string | undefined
  if (input.ttsVoiceId !== undefined) {
    const trimmedVoice = input.ttsVoiceId.trim()
    if (!trimmedVoice) fieldErrors.ttsVoiceId = 'Voice ID must not be empty.'
    else if (trimmedVoice.length > 64) fieldErrors.ttsVoiceId = 'Voice ID must be at most 64 characters.'
    else validatedTtsVoiceId = trimmedVoice
  }
  let validatedGroupReplyMode: QqGroupReplyMode | undefined
  if (input.groupReplyMode !== undefined) {
    if (!isValidGroupReplyMode(input.groupReplyMode)) {
      fieldErrors.groupReplyMode = 'Group reply mode must be mention, smart, or all.'
    } else {
      validatedGroupReplyMode = input.groupReplyMode
    }
  }
  let validatedVoiceReplyMode: QqVoiceReplyMode | undefined
  if (input.voiceReplyMode !== undefined) {
    if (!isValidVoiceReplyMode(input.voiceReplyMode)) {
      fieldErrors.voiceReplyMode = 'Voice reply mode must be text_only, rare, balanced, frequent, or voice_first.'
    } else {
      validatedVoiceReplyMode = input.voiceReplyMode
    }
  }
  let validatedSurfFrameCount: number | undefined
  if (input.surfFrameCount !== undefined) {
    if (!isValidSurfFrameCount(input.surfFrameCount)) {
      fieldErrors.surfFrameCount = 'Surf frame count must be an integer between 0 and 8.'
    } else {
      validatedSurfFrameCount = input.surfFrameCount
    }
  }
  let validatedProactiveMinIntervalMinutes: number | undefined
  if (input.proactiveMinIntervalMinutes !== undefined) {
    const v = input.proactiveMinIntervalMinutes
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 15 || v > 720) {
      fieldErrors.proactiveMinIntervalMinutes = 'Minimum interval must be an integer between 15 and 720 minutes.'
    } else {
      validatedProactiveMinIntervalMinutes = v
    }
  }
  let validatedProactiveQuietStartHour: number | undefined
  if (input.proactiveQuietStartHour !== undefined) {
    const v = input.proactiveQuietStartHour
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 23) {
      fieldErrors.proactiveQuietStartHour = 'Quiet start hour must be an integer between 0 and 23.'
    } else {
      validatedProactiveQuietStartHour = v
    }
  }
  let validatedProactiveQuietEndHour: number | undefined
  if (input.proactiveQuietEndHour !== undefined) {
    const v = input.proactiveQuietEndHour
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 23) {
      fieldErrors.proactiveQuietEndHour = 'Quiet end hour must be an integer between 0 and 23.'
    } else {
      validatedProactiveQuietEndHour = v
    }
  }
  let validatedProactiveThreshold: number | undefined
  if (input.proactiveThreshold !== undefined) {
    const v = input.proactiveThreshold
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 50 || v > 99) {
      fieldErrors.proactiveThreshold = 'Proactive threshold must be an integer between 50 and 99.'
    } else {
      validatedProactiveThreshold = v
    }
  }
  let validatedProactiveRate: number | undefined
  if (input.proactiveRate !== undefined) {
    const v = input.proactiveRate
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0.2 || v > 2.5) {
      fieldErrors.proactiveRate = 'Proactive rate must be a number between 0.2 and 2.5.'
    } else {
      validatedProactiveRate = v
    }
  }
  let validatedOwnerAgentMode: QqOwnerAgentMode | undefined
  if (input.ownerAgentMode !== undefined) {
    if (!isValidOwnerAgentMode(input.ownerAgentMode)) {
      fieldErrors.ownerAgentMode = 'Owner agent mode must be off, explicit, or auto.'
    } else {
      validatedOwnerAgentMode = input.ownerAgentMode
    }
  }
  let validatedOwnerAgentSessionId: string | null | undefined
  if (input.ownerAgentSessionId !== undefined) {
    if (!isValidOwnerAgentSessionId(input.ownerAgentSessionId)) {
      fieldErrors.ownerAgentSessionId = 'Invalid target desktop session ID.'
    } else {
      const normalized = input.ownerAgentSessionId === null ? null : input.ownerAgentSessionId.trim()
      validatedOwnerAgentSessionId = normalized ? normalized : null
    }
  }
  return {
    nextWsUrl,
    validatedBotQq,
    validatedOwnerQq,
    validatedTtsVoiceId,
    validatedGroupReplyMode,
    validatedVoiceReplyMode,
    validatedSurfFrameCount,
    validatedProactiveMinIntervalMinutes,
    validatedProactiveQuietStartHour,
    validatedProactiveQuietEndHour,
    validatedProactiveThreshold,
    validatedProactiveRate,
    validatedOwnerAgentMode,
    validatedOwnerAgentSessionId,
    fieldErrors,
  }
}

/** Apply a validated `QqSettingsSaveRequest` patch onto mutable `QqRemoteConfigState`. */
export function applyValidatedSettingsPatch(
  s: QqRemoteConfigState,
  input: QqSettingsSaveRequest,
  validated: ValidatedQqSettingsPatch,
): { readonly gatewayDirty: boolean; readonly silentChanged: boolean; readonly ownerAgentModeChanged: boolean } {
  let gatewayDirty = false
  if (validated.nextWsUrl !== undefined && validated.nextWsUrl !== s.wsUrl) {
    s.wsUrl = validated.nextWsUrl
    gatewayDirty = true
  }
  if (validated.validatedBotQq !== null && validated.validatedBotQq !== s.botQq) {
    s.botQq = validated.validatedBotQq
    gatewayDirty = true
  }
  if (validated.validatedOwnerQq !== null) {
    s.ownerQq = validated.validatedOwnerQq
  }
  if (input.clearOneBotToken && s.oneBotToken !== null) {
    s.oneBotToken = null
    gatewayDirty = true
  } else if (input.oneBotToken?.trim() && !isMaskPlaceholder(input.oneBotToken)) {
    const nextToken = input.oneBotToken.trim()
    if (nextToken !== s.oneBotToken) {
      s.oneBotToken = nextToken
      gatewayDirty = true
    }
  }
  if (input.clearTtsApiKey) s.ttsApiKey = null
  else if (input.ttsApiKey?.trim() && !isMaskPlaceholder(input.ttsApiKey)) s.ttsApiKey = input.ttsApiKey.trim()
  if (input.ttsBackend !== undefined) s.ttsBackend = input.ttsBackend
  if (validated.validatedTtsVoiceId !== undefined) s.ttsVoiceId = validated.validatedTtsVoiceId
  if (input.ttsSpeechRate !== undefined) s.ttsSpeechRate = input.ttsSpeechRate
  if (input.surfEnabled !== undefined) s.surfEnabled = input.surfEnabled
  if (validated.validatedSurfFrameCount !== undefined) s.surfFrameCount = validated.validatedSurfFrameCount
  if (input.autoReplyEnabled !== undefined) s.autoReplyEnabled = input.autoReplyEnabled
  if (validated.validatedGroupReplyMode !== undefined) s.groupReplyMode = validated.validatedGroupReplyMode
  if (validated.validatedVoiceReplyMode !== undefined) s.voiceReplyMode = validated.validatedVoiceReplyMode
  if (input.allowStrangerPrivate !== undefined) s.allowStrangerPrivate = input.allowStrangerPrivate
  if (input.pokeBackEnabled !== undefined) s.pokeBackEnabled = input.pokeBackEnabled
  if (input.biliShareToOwnerEnabled !== undefined) s.biliShareToOwnerEnabled = input.biliShareToOwnerEnabled
  if (input.bubbleHumanizeEnabled !== undefined) s.bubbleHumanizeEnabled = input.bubbleHumanizeEnabled
  if (input.proactiveReachoutEnabled !== undefined) s.proactiveReachoutEnabled = input.proactiveReachoutEnabled
  if (validated.validatedProactiveMinIntervalMinutes !== undefined) {
    s.proactiveMinIntervalMinutes = validated.validatedProactiveMinIntervalMinutes
  }
  if (validated.validatedProactiveQuietStartHour !== undefined) {
    s.proactiveQuietStartHour = validated.validatedProactiveQuietStartHour
  }
  if (validated.validatedProactiveQuietEndHour !== undefined) {
    s.proactiveQuietEndHour = validated.validatedProactiveQuietEndHour
  }
  if (validated.validatedProactiveThreshold !== undefined) s.proactiveThreshold = validated.validatedProactiveThreshold
  if (validated.validatedProactiveRate !== undefined) s.proactiveRate = validated.validatedProactiveRate
  let ownerAgentModeChanged = false
  if (validated.validatedOwnerAgentMode !== undefined && validated.validatedOwnerAgentMode !== (s.ownerAgentMode ?? 'off')) {
    s.ownerAgentMode = validated.validatedOwnerAgentMode
    ownerAgentModeChanged = true
  }
  if (validated.validatedOwnerAgentSessionId !== undefined) {
    s.ownerAgentSessionId = validated.validatedOwnerAgentSessionId
  }
  let silentChanged = false
  if (input.activeDeliveryTarget !== undefined) {
    const prevSilent = s.silentLatchActive
    if (input.activeDeliveryTarget === 'silent' && s.activeDeliveryTarget !== 'silent') {
      s.lastNonSilentTarget = s.activeDeliveryTarget
    } else if (input.activeDeliveryTarget !== 'silent') {
      s.lastNonSilentTarget = input.activeDeliveryTarget
    }
    s.activeDeliveryTarget = input.activeDeliveryTarget
    s.silentLatchActive = input.activeDeliveryTarget === 'silent'
    silentChanged = s.silentLatchActive !== prevSilent
  }
  return { gatewayDirty, silentChanged, ownerAgentModeChanged }
}

/** Read normalized proactive reachout settings from mutable `QqRemoteConfigState`. */
export function readProactiveReachoutConfig(s: QqRemoteConfigState): QqProactiveReachoutConfig {
  return {
    enabled: s.proactiveReachoutEnabled ?? DEFAULT_PROACTIVE_REACHOUT_CONFIG.enabled,
    minIntervalMinutes: s.proactiveMinIntervalMinutes ?? DEFAULT_PROACTIVE_REACHOUT_CONFIG.minIntervalMinutes,
    quietStartHour: s.proactiveQuietStartHour ?? DEFAULT_PROACTIVE_REACHOUT_CONFIG.quietStartHour,
    quietEndHour: s.proactiveQuietEndHour ?? DEFAULT_PROACTIVE_REACHOUT_CONFIG.quietEndHour,
    threshold: s.proactiveThreshold ?? DEFAULT_PROACTIVE_REACHOUT_CONFIG.threshold,
    ratePerMin: s.proactiveRate ?? DEFAULT_PROACTIVE_REACHOUT_CONFIG.ratePerMin,
  }
}

/** Hydrate the initial mutable `QqRemoteConfigState` from persisted SQLite KV settings and plugin config defaults. */
export function buildInitialRemoteConfigState(params: {
  readonly persisted: PersistedQqSettings | null
  readonly cfg: {
    readonly onebotWsUrl?: string | undefined
    readonly onebotToken?: string | undefined
    readonly botQqId?: string | undefined
    readonly ttsBackend?: QqTtsBackend | undefined
    readonly ttsApiKey?: string | undefined
    readonly doubaoAppId?: string | undefined
    readonly defaultVoice?: string | undefined
    readonly speechRate?: number | undefined
    readonly surfEnabled?: boolean | undefined
  }
  readonly initialOwnerQq: string
  readonly nonSilentTarget: 'desktop_pet' | 'qq_owner_dm'
  readonly callbacks: Pick<
    QqRemoteConfigState,
    | 'gatewayStatus'
    | 'onSilentLatch'
    | 'onOwnerRebound'
    | 'onOwnerReboundCommitted'
    | 'onOwnerAgentModeChanged'
    | 'onGatewayConfigChanged'
    | 'onSettingsPersisted'
    | 'synthesizeAuditionWavBase64'
  >
}): QqRemoteConfigState {
  const { persisted, cfg, initialOwnerQq, nonSilentTarget, callbacks } = params
  return {
    availability: 'available',
    revision: persisted?.revision ?? 1,
    botQq: persisted?.botQq ?? (cfg.botQqId?.trim() ?? ''),
    ownerQq: initialOwnerQq,
    wsUrl: persisted?.wsUrl ?? (cfg.onebotWsUrl?.trim() ?? 'ws://127.0.0.1:3001'),
    oneBotToken: persisted ? persisted.oneBotToken : (cfg.onebotToken?.trim() || null),
    activeDeliveryTarget: persisted?.activeDeliveryTarget ?? 'desktop_pet',
    lastNonSilentTarget: nonSilentTarget,
    silentLatchActive: persisted?.silentLatchActive ?? false,
    ttsBackend: persisted?.ttsBackend ?? (cfg.ttsBackend ?? 'edge-whale'),
    ttsVoiceId: persisted?.ttsVoiceId ?? (cfg.defaultVoice ?? DEFAULT_VOICE),
    ttsSpeechRate: persisted?.ttsSpeechRate ?? (typeof cfg.speechRate === 'number' && Number.isFinite(cfg.speechRate) ? cfg.speechRate : 1.15),
    ttsApiKey: persisted ? persisted.ttsApiKey : (cfg.ttsApiKey?.trim() || null),
    doubaoAppId: persisted ? persisted.doubaoAppId : (cfg.doubaoAppId?.trim() || null),
    nativeSilkAvailable: isNativeSilkAvailable(),
    surfEnabled: persisted?.surfEnabled ?? (cfg.surfEnabled ?? false),
    surfFrameCount: persisted?.surfFrameCount ?? DEFAULT_SURF_FRAME_COUNT,
    autoReplyEnabled: persisted?.autoReplyEnabled ?? true,
    groupReplyMode: persisted?.groupReplyMode ?? 'smart',
    voiceReplyMode: persisted?.voiceReplyMode ?? 'balanced',
    allowStrangerPrivate: persisted?.allowStrangerPrivate ?? true,
    pokeBackEnabled: persisted?.pokeBackEnabled ?? true,
    biliShareToOwnerEnabled: persisted?.biliShareToOwnerEnabled ?? true,
    bubbleHumanizeEnabled: persisted?.bubbleHumanizeEnabled ?? true,
    proactiveReachoutEnabled: persisted?.proactiveReachoutEnabled ?? DEFAULT_PROACTIVE_REACHOUT_CONFIG.enabled,
    proactiveMinIntervalMinutes: persisted?.proactiveMinIntervalMinutes ?? DEFAULT_PROACTIVE_REACHOUT_CONFIG.minIntervalMinutes,
    proactiveQuietStartHour: persisted?.proactiveQuietStartHour ?? DEFAULT_PROACTIVE_REACHOUT_CONFIG.quietStartHour,
    proactiveQuietEndHour: persisted?.proactiveQuietEndHour ?? DEFAULT_PROACTIVE_REACHOUT_CONFIG.quietEndHour,
    proactiveThreshold: persisted?.proactiveThreshold ?? DEFAULT_PROACTIVE_REACHOUT_CONFIG.threshold,
    proactiveRate: persisted?.proactiveRate ?? DEFAULT_PROACTIVE_REACHOUT_CONFIG.ratePerMin,
    ownerAgentMode: persisted?.ownerAgentMode ?? 'off',
    ownerAgentSessionId: persisted?.ownerAgentSessionId ?? null,
    ...callbacks,
  }
}

/** Build the durable `PersistedQqSettingsInput` snapshot from live config state and login metadata. */
export function toPersistedSettingsInput(
  s: QqRemoteConfigState,
  extras: {
    readonly lastNonSilentTarget: 'desktop_pet' | 'qq_owner_dm'
    readonly safetyAcknowledged: boolean
    readonly onebotMode: 'managed' | 'external'
    readonly webuiUrl: string
    readonly webuiToken: string | null
    readonly mirrorBase: string
  },
): PersistedQqSettingsInput {
  const pro = readProactiveReachoutConfig(s)
  return {
    revision: s.revision,
    wsUrl: s.wsUrl,
    botQq: s.botQq,
    ownerQq: s.ownerQq,
    oneBotToken: s.oneBotToken,
    activeDeliveryTarget: s.activeDeliveryTarget,
    lastNonSilentTarget: extras.lastNonSilentTarget,
    silentLatchActive: s.silentLatchActive,
    ttsBackend: s.ttsBackend,
    ttsVoiceId: s.ttsVoiceId,
    ttsSpeechRate: s.ttsSpeechRate,
    ttsApiKey: s.ttsApiKey,
    doubaoAppId: s.doubaoAppId ?? null,
    surfEnabled: s.surfEnabled,
    surfFrameCount: s.surfFrameCount ?? DEFAULT_SURF_FRAME_COUNT,
    autoReplyEnabled: s.autoReplyEnabled ?? true,
    groupReplyMode: s.groupReplyMode ?? 'smart',
    voiceReplyMode: s.voiceReplyMode ?? 'balanced',
    allowStrangerPrivate: s.allowStrangerPrivate ?? true,
    pokeBackEnabled: s.pokeBackEnabled ?? true,
    biliShareToOwnerEnabled: s.biliShareToOwnerEnabled ?? true,
    bubbleHumanizeEnabled: s.bubbleHumanizeEnabled ?? true,
    proactiveReachoutEnabled: pro.enabled,
    proactiveMinIntervalMinutes: pro.minIntervalMinutes,
    proactiveQuietStartHour: pro.quietStartHour,
    proactiveQuietEndHour: pro.quietEndHour,
    proactiveThreshold: pro.threshold,
    proactiveRate: pro.ratePerMin,
    ownerAgentMode: s.ownerAgentMode ?? 'off',
    ownerAgentSessionId: s.ownerAgentSessionId ?? null,
    safetyAcknowledged: extras.safetyAcknowledged,
    onebotMode: extras.onebotMode,
    webuiUrl: extras.webuiUrl,
    webuiToken: extras.webuiToken,
    mirrorBase: extras.mirrorBase,
  }
}

/** Parse a strictly positive decimal SQLite row primary key, rejecting empty, float, exponential, or unsafe integers.
 * @param raw - Candidate sticker id string.
 * @returns Positive safe integer row id or `null`.
 */
export function parsePositiveRowId(raw: string): number | null {
  const s = raw.trim()
  if (!/^[1-9]\d*$/u.test(s)) return null
  const n = Number(s)
  return Number.isSafeInteger(n) ? n : null
}

/** Validate an OneBot v11 `ws://` or `wss://` endpoint URL.
 * @param url - Candidate WebSocket URL.
 * @returns `true` when well-formed with `ws:` or `wss:` protocol.
 */
export function isValidWsUrl(url: string): boolean {
  try {
    const p = new URL(url.trim())
    return (p.protocol === 'ws:' || p.protocol === 'wss:') && p.hostname.length > 0
  } catch {
    return false
  }
}

/** Generate a short synthetic 24 kHz sine-tone WAV clip encoded in base64 for fallback voice audition. */
export function toneWavBase64(durationMs: number): string {
  const rate = 24_000
  const samples = Math.floor((rate * Math.max(120, Math.min(durationMs, 1_500))) / 1_000)
  const buf = Buffer.allocUnsafe(44 + samples * 2)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + samples * 2, 4)
  buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(rate, 24)
  buf.writeUInt32LE(rate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(samples * 2, 40)
  for (let i = 0; i < samples; i += 1) {
    const env = Math.min(1, i / 480, (samples - i) / 480)
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 523.25 * i) / rate) * 4_200 * env), 44 + i * 2)
  }
  return buf.toString('base64')
}

/** Map a stored SQLite sticker row into the browser-safe `QqStickerRecord` projection. */
export function toStickerView(
  r: StickerRow,
  stickers: Pick<QqStickerVault, 'readStickerBase64'>,
): QqStickerRecord {
  const previewDataUrl = buildStickerPreviewDataUrl(r, stickers)
  return {
    id: `${r.id}`,
    caption: r.caption,
    tags: parseStickerTagsJson(r.tags_json),
    noRandom: r.no_random === 1,
    pinManual: r.source_kind === 'manual',
    sizeBytes: r.byte_size,
    usageCount: r.use_count,
    updatedAtMs: r.last_used_at_ms,
    ...(previewDataUrl !== undefined ? { previewDataUrl } : {}),
  }
}

/** Map a stored SQLite surf entry into the browser-safe `QqSurfItem` projection. */
export function toSurfItemView(entry: SurfLedgerEntry): QqSurfItem {
  const fallbackUrl = entry.platform === 'bilibili' && entry.videoId
    ? `https://www.bilibili.com/video/${entry.videoId}`
    : (entry.platform === 'douyin' && /^\d+$/u.test(entry.videoId)
      ? `https://www.douyin.com/video/${entry.videoId}`
      : undefined)
  const resolvedUrl = entry.url?.trim() || fallbackUrl
  return {
    id: `${entry.id}`,
    platform: entry.platform,
    title: entry.title,
    summary: entry.digest,
    moodTag: entry.moodTag,
    createdAtMs: entry.createdAtMs,
    tokensUsed: entry.tokensUsed,
    simulatedSurf: true,
    publicCommentSent: false,
    ...(entry.videoId ? { videoId: entry.videoId } : {}),
    ...(resolvedUrl ? { url: resolvedUrl } : {}),
    ...(entry.author ? { author: entry.author } : {}),
    durationSec: entry.durationSec ?? 0,
    watchMode: entry.watchMode ?? 'metadata_only',
    framesSampled: entry.framesSampled ?? 0,
    frameTimestampsSec: entry.frameTimestampsSec ?? [],
    sharedToOwner: Boolean(entry.sharedToOwner),
  }
}

/** Build the masked `QqCompanionUiOverview` projection from live config and SQLite stores. */
export function buildQqOverviewSnapshot(params: {
  readonly config: QqRemoteConfigState
  readonly memory: QqMemoryAdapter
  readonly stickers: QqStickerVault
  readonly surf: CompanionSurfLedger
  readonly runtimeSurf?: {
    readonly running: boolean
    readonly lastSurfAt: number | null
    readonly lastReason: string | null
  } | undefined
  readonly proactiveStatus?: QqProactiveReachoutStatus | undefined
  readonly ownerAgentTask?: QqOwnerAgentTaskStatus | undefined
  readonly availableAgentSessions?: readonly QqAgentSessionOption[] | undefined
  readonly nowMs: number
}): QqCompanionUiOverview {
  const { config: s, memory, stickers, surf, runtimeSurf, nowMs: t } = params
  const proactiveEnabled = s.proactiveReachoutEnabled ?? DEFAULT_PROACTIVE_REACHOUT_CONFIG.enabled
  const proactiveMinInterval = s.proactiveMinIntervalMinutes ?? DEFAULT_PROACTIVE_REACHOUT_CONFIG.minIntervalMinutes
  const proactiveQuietStart = s.proactiveQuietStartHour ?? DEFAULT_PROACTIVE_REACHOUT_CONFIG.quietStartHour
  const proactiveQuietEnd = s.proactiveQuietEndHour ?? DEFAULT_PROACTIVE_REACHOUT_CONFIG.quietEndHour
  const proactiveThreshold = s.proactiveThreshold ?? DEFAULT_PROACTIVE_REACHOUT_CONFIG.threshold
  const proactiveRate = s.proactiveRate ?? DEFAULT_PROACTIVE_REACHOUT_CONFIG.ratePerMin
  const fallbackProactiveStatus: QqProactiveReachoutStatus = {
    enabled: proactiveEnabled,
    tension: 0,
    threshold: proactiveThreshold,
    ratePerMin: proactiveRate,
    minIntervalMinutes: proactiveMinInterval,
    quietStartHour: proactiveQuietStart,
    quietEndHour: proactiveQuietEnd,
    inQuietHours: isInQuietHours(t, proactiveQuietStart, proactiveQuietEnd),
    lastSentAtMs: null,
    lastReason: null,
  }
  const rawPausedUntilMs = surf.getPausedUntilMs('bilibili')
  const activePausedUntilMs = rawPausedUntilMs !== null && rawPausedUntilMs > t ? rawPausedUntilMs : null
  const rawDouyinPausedUntilMs = surf.getPausedUntilMs('douyin')
  const activeDouyinPausedUntilMs = rawDouyinPausedUntilMs !== null && rawDouyinPausedUntilMs > t ? rawDouyinPausedUntilMs : null
  const recentSurf = surf.listRecentEntries(50)
  const persistedLastSurfAt = recentSurf[0]?.createdAtMs ?? null
  const lastSurfAt = runtimeSurf?.lastSurfAt !== undefined && runtimeSurf.lastSurfAt !== null
    ? (persistedLastSurfAt !== null ? Math.max(runtimeSurf.lastSurfAt, persistedLastSurfAt) : runtimeSurf.lastSurfAt)
    : persistedLastSurfAt
  const surfStatus: QqSurfRuntimeStatus = {
    enabled: s.surfEnabled,
    pausedUntilMs: activePausedUntilMs,
    douyinPausedUntilMs: activeDouyinPausedUntilMs,
    lastSurfAt,
    lastReason: runtimeSurf?.lastReason ?? null,
    running: runtimeSurf?.running === true,
  }
  return {
    availability: s.availability,
    ...(s.unavailableReason !== undefined ? { unavailableReason: s.unavailableReason } : {}),
    revision: s.revision,
    gatewayStatus: s.gatewayStatus(),
    maskedBotQq: maskIdentifier(s.botQq),
    maskedOwnerQq: maskIdentifier(memory.getVerifiedOwnerQqId() ?? s.ownerQq),
    wsUrl: s.wsUrl,
    hasOneBotToken: Boolean(s.oneBotToken),
    activeDeliveryTarget: s.silentLatchActive ? 'silent' : s.activeDeliveryTarget,
    silentLatchActive: s.silentLatchActive,
    ttsConfig: {
      backend: s.ttsBackend,
      voiceId: s.ttsVoiceId,
      speechRate: s.ttsSpeechRate,
      hasApiKey: Boolean(s.ttsApiKey),
      nativeSilkAvailable: s.nativeSilkAvailable ?? isNativeSilkAvailable(),
    },
    surfConfig: {
      enabled: s.surfEnabled,
      publicCommentLockedOff: PUBLIC_COMMENT_DISABLED,
      biliPausedUntilMs: rawPausedUntilMs,
      douyinPausedUntilMs: rawDouyinPausedUntilMs,
      dailyTokensUsed: surf.tokensUsedSince(t - 86_400_000),
      dailyTokensCap: DAILY_SURF_TOKENS_CAP,
      frameCount: isValidSurfFrameCount(s.surfFrameCount) ? s.surfFrameCount : DEFAULT_SURF_FRAME_COUNT,
    },
    surfStatus,
    counts: {
      stickersTotal: stickers.listAll().filter(row => !isArchivedOwnerPrivateSticker(row)).length,
      peersTotal: memory.listIsolatedPeerProfiles().length,
      surfLogsToday: recentSurf.filter(e => e.createdAtMs >= t - 86_400_000).length,
    },
    autoReplyEnabled: s.autoReplyEnabled ?? true,
    groupReplyMode: s.groupReplyMode ?? 'smart',
    voiceReplyMode: s.voiceReplyMode ?? 'balanced',
    allowStrangerPrivate: s.allowStrangerPrivate ?? true,
    pokeBackEnabled: s.pokeBackEnabled ?? true,
    biliShareToOwnerEnabled: s.biliShareToOwnerEnabled ?? true,
    bubbleHumanizeEnabled: s.bubbleHumanizeEnabled ?? true,
    proactiveReachoutEnabled: proactiveEnabled,
    proactiveMinIntervalMinutes: proactiveMinInterval,
    proactiveQuietStartHour: proactiveQuietStart,
    proactiveQuietEndHour: proactiveQuietEnd,
    proactiveThreshold,
    proactiveRate,
    proactiveStatus: params.proactiveStatus ?? fallbackProactiveStatus,
    ownerAgentMode: s.ownerAgentMode ?? 'off',
    ownerAgentSessionId: s.ownerAgentSessionId ?? null,
    ownerAgentTask: params.ownerAgentTask ?? { status: 'idle' },
    availableAgentSessions: params.availableAgentSessions ?? [],
  }
}

/** Build the masked surf-diary and isolated-social-peer ledger projection. */
export function buildSurfAndSocialLedgerView(
  surf: CompanionSurfLedger,
  memory: QqMemoryAdapter,
): { surfItems: QqSurfItem[]; peerProfiles: QqPeerProfile[] } {
  return {
    surfItems: surf.listRecentEntries(30).map(toSurfItemView),
    peerProfiles: memory.listIsolatedPeerProfiles().map(p => ({
      scopeKey: p.scopeKey,
      scopeType: p.surface === 'group' ? 'social_group' : 'social_dm',
      displayName: p.nicknameOrTitle || maskIdentifier(p.externalId),
      maskedPeerId: maskIdentifier(p.externalId),
      interactionCount: p.interactionCount,
      lastActiveAtMs: p.updatedAtMs,
      summaryNote: p.summaryMemo,
      isolatedFromOwnerMain: true,
    })),
  }
}
