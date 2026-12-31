import type { QqFieldErrorKey, QqNoticeState } from './locales.ts'
import type {
  QqCompanionUiOverview,
  QqCompanionUiRemote,
  QqDeliveryTarget,
  QqGroupReplyMode,
  QqOwnerAgentMode,
  QqOwnerAgentTaskStatus,
  QqPeerProfile,
  QqProactiveReachoutStatus,
  QqSettingsSaveRequest,
  QqStickerFilter,
  QqStickerRecord,
  QqSurfItem,
  QqSurfTriggerResult,
  QqTtsBackend,
  QqVoiceReplyMode,
} from './qq-contract.ts'

/** Masked secret placeholder displayed when a token or API key is stored on the Host. */
export const SECRET_MASK = '••••••••' as const
/** Minimum supported speech rate multiplier. */
export const SPEECH_RATE_MIN = 0.75 as const
/** Maximum supported speech rate multiplier. */
export const SPEECH_RATE_MAX = 1.5 as const
/** Default frame count sampled per Bilibili video when watching with vision. */
export const DEFAULT_SURF_FRAME_COUNT = 4 as const
/** Minimum supported sampled video frame count (0 = title & summary only). */
export const SURF_FRAME_COUNT_MIN = 0 as const
/** Maximum supported sampled video frame count. */
export const SURF_FRAME_COUNT_MAX = 8 as const
/** Preset frame-count options presented in the video-watching selector. */
export const SURF_FRAME_COUNT_OPTIONS: readonly number[] = [0, 2, 4, 6, 8]
/** Default proactive reachout enablement (opt-in off). */
export const DEFAULT_PROACTIVE_ENABLED = false as const
/** Default minimum interval between proactive owner reachouts (minutes). */
export const DEFAULT_PROACTIVE_MIN_INTERVAL = 90 as const
export const PROACTIVE_MIN_INTERVAL_MIN = 15 as const
export const PROACTIVE_MIN_INTERVAL_MAX = 720 as const
/** Default quiet hours start/end (23:00–08:00). */
export const DEFAULT_PROACTIVE_QUIET_START = 23 as const
export const DEFAULT_PROACTIVE_QUIET_END = 8 as const
export const PROACTIVE_QUIET_HOUR_MIN = 0 as const
export const PROACTIVE_QUIET_HOUR_MAX = 23 as const
/** Default tension threshold triggering proactive reachout (50–99). */
export const DEFAULT_PROACTIVE_THRESHOLD = 85 as const
export const PROACTIVE_THRESHOLD_MIN = 50 as const
export const PROACTIVE_THRESHOLD_MAX = 99 as const
/** Default longing growth rate per minute (0.2–2.5). */
export const DEFAULT_PROACTIVE_RATE = 0.75 as const
export const PROACTIVE_RATE_MIN = 0.2 as const
export const PROACTIVE_RATE_MAX = 2.5 as const

function clampInt(raw: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  return Math.min(max, Math.max(min, Math.round(raw)))
}

function clampRate(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_PROACTIVE_RATE
  const clamped = Math.min(PROACTIVE_RATE_MAX, Math.max(PROACTIVE_RATE_MIN, raw))
  return Math.round(clamped * 100) / 100
}

/** Normalize an optional surf frame count into the clamped integer range `0..8` (default `4`). */
export function normalizeSurfFrameCount(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_SURF_FRAME_COUNT
  return Math.min(SURF_FRAME_COUNT_MAX, Math.max(SURF_FRAME_COUNT_MIN, Math.round(raw)))
}

/** Default Edge neural TTS option used as fallback when no backend matches. */
export const DEFAULT_TTS_BACKEND_OPTION = {
  value: 'edge-whale',
  defaultVoice: 'zh-CN-XiaoyiNeural',
  needsKey: false,
} as const

/** Selectable TTS synthesis backends with default voice IDs and credential requirements. */
export const TTS_BACKEND_OPTIONS: ReadonlyArray<{
  readonly value: QqTtsBackend
  readonly defaultVoice: string
  readonly needsKey: boolean
}> = [
  DEFAULT_TTS_BACKEND_OPTION,
  { value: 'breeze', defaultVoice: 'bzf', needsKey: true },
  { value: 'bailian', defaultVoice: 'longxiaochun_v2', needsKey: true },
  { value: 'doubao-seed-2', defaultVoice: 'zh_female_vv_uranus_bigtts', needsKey: true },
]

/** Four-state settings lifecycle separating initial load, unavailable hosts, unsaved local edits, and saved baselines. */
export type SettingsFormPhase = 'loading' | 'unavailable' | 'draft' | 'saved'
/** Sub-tab identifier inside `QqCompanionPane`. */
export type QqSubTab = 'gateway' | 'chat' | 'stickers' | 'ledger'

/** Editable settings draft maintained locally by `QqCompanionPane`. */
export interface QqSettingsDraft {
  readonly wsUrl: string
  readonly botQq: string
  readonly ownerQq: string
  readonly oneBotTokenInput: string
  readonly clearOneBotToken: boolean
  readonly activeDeliveryTarget: QqDeliveryTarget
  readonly ttsBackend: QqTtsBackend
  readonly ttsVoiceId: string
  readonly ttsSpeechRate: number
  readonly ttsApiKeyInput: string
  readonly clearTtsApiKey: boolean
  readonly surfEnabled: boolean
  readonly surfFrameCount: number
  readonly autoReplyEnabled: boolean
  readonly groupReplyMode: QqGroupReplyMode
  readonly voiceReplyMode: QqVoiceReplyMode
  readonly allowStrangerPrivate: boolean
  readonly pokeBackEnabled: boolean
  readonly biliShareToOwnerEnabled: boolean
  readonly bubbleHumanizeEnabled: boolean
  readonly proactiveReachoutEnabled: boolean
  readonly proactiveMinIntervalMinutes: number
  readonly proactiveQuietStartHour: number
  readonly proactiveQuietEndHour: number
  readonly proactiveThreshold: number
  readonly proactiveRate: number
  readonly ownerAgentMode: QqOwnerAgentMode
  readonly ownerAgentSessionId: string | null
}

/** Reducer state driving `QqCompanionPane`. */
export interface QqUiState {
  readonly loading: boolean
  readonly saving: boolean
  readonly subTab: QqSubTab
  readonly hostUnavailable: boolean
  readonly unavailableReason: string
  readonly overview: QqCompanionUiOverview | null
  readonly baseline: QqSettingsDraft | null
  readonly draft: QqSettingsDraft | null
  readonly fieldErrors: Record<string, string>
  readonly conflictRevision: number | null
  readonly notice: QqNoticeState | null
  readonly auditionAudioBase64: string | null
  readonly stickers: readonly QqStickerRecord[]
  readonly stickerFilter: QqStickerFilter
  readonly surfItems: readonly QqSurfItem[]
  readonly peerProfiles: readonly QqPeerProfile[]
}

/** Pure reducer actions for `reduceQqUiState`. */
export type QqUiAction =
  | { type: 'LOAD_START' }
  | {
    type: 'LOAD_SUCCESS'
    overview: QqCompanionUiOverview
    stickers: readonly QqStickerRecord[]
    surfItems: readonly QqSurfItem[]
    peerProfiles: readonly QqPeerProfile[]
    loadWarning?: string | undefined
    preserveOverview?: boolean | undefined
  }
  | { type: 'LOAD_UNAVAILABLE'; reason: string }
  | { type: 'RELOAD_HOST_BASELINE'; overview: QqCompanionUiOverview }
  | { type: 'SYNC_HOST_OVERVIEW'; overview: QqCompanionUiOverview }
  | {
    type: 'SYNC_LEDGER'
    surfItems: readonly QqSurfItem[]
    peerProfiles: readonly QqPeerProfile[]
    overview?: QqCompanionUiOverview | undefined
  }
  | { type: 'SYNC_OPTIMISTIC_SILENT'; muted: boolean }
  | {
    type: 'APPLY_SURF_RESULT'
    result: QqSurfTriggerResult
    requestedPlatform?: 'auto' | 'bilibili' | 'douyin' | undefined
  }
  | { type: 'QUICK_SURF_SAVE_SUCCESS'; overview: QqCompanionUiOverview }
  | { type: 'SYNC_PROACTIVE_STATUS'; status: QqProactiveReachoutStatus }
  | { type: 'SYNC_OWNER_AGENT_TASK'; task: QqOwnerAgentTaskStatus }
  | { type: 'SET_SUBTAB'; subTab: QqSubTab }
  | { type: 'PATCH_DRAFT'; patch: Partial<QqSettingsDraft> }
  | { type: 'DISCARD_DRAFT' }
  | { type: 'SAVE_START' }
  | { type: 'SAVE_SUCCESS'; overview: QqCompanionUiOverview }
  | { type: 'SAVE_CONFLICT'; currentRevision: number }
  | { type: 'SAVE_ERROR'; codeOrDetail: string; fieldErrors?: Record<string, string> | undefined }
  | { type: 'PANIC_SUCCESS'; atMs: number; revision?: number | undefined }
  | { type: 'SYNC_REVISION'; revision: number }
  | { type: 'AUDITION_READY'; audioBase64: string; durationMs: number }
  | { type: 'SET_STICKER_FILTER'; patch: Partial<QqStickerFilter> }
  | { type: 'SET_STICKERS'; stickers: readonly QqStickerRecord[] }
  | { type: 'UPSERT_STICKER'; sticker: QqStickerRecord }
  | { type: 'REMOVE_STICKER'; id: string }
  | { type: 'REMOVE_SCOPE'; scopeKey: string }
  | { type: 'SET_NOTICE'; notice: QqNoticeState | null }

/**
 * Check whether an input string represents a masked secret placeholder (`••••••••` or `****`).
 * @param v - Input field text.
 * @returns `true` if `v` is a mask placeholder.
 */
export const isSecretMask = (v: string): boolean => v.trim() === SECRET_MASK || /^[•*]+$/u.test(v.trim())

/**
 * Derive an initial editable form draft from a masked Host overview snapshot.
 * @param ov - Host overview snapshot.
 * @returns Initialized `QqSettingsDraft`.
 */
export function draftFromOverview(ov: QqCompanionUiOverview): QqSettingsDraft {
  return {
    wsUrl: ov.wsUrl,
    botQq: ov.maskedBotQq,
    ownerQq: ov.maskedOwnerQq,
    oneBotTokenInput: ov.hasOneBotToken ? SECRET_MASK : '',
    clearOneBotToken: false,
    activeDeliveryTarget: ov.activeDeliveryTarget,
    ttsBackend: ov.ttsConfig.backend,
    ttsVoiceId: ov.ttsConfig.voiceId,
    ttsSpeechRate: ov.ttsConfig.speechRate,
    ttsApiKeyInput: ov.ttsConfig.hasApiKey ? SECRET_MASK : '',
    clearTtsApiKey: false,
    surfEnabled: ov.surfConfig.enabled,
    surfFrameCount: normalizeSurfFrameCount(ov.surfConfig.frameCount),
    autoReplyEnabled: ov.autoReplyEnabled ?? true,
    groupReplyMode: ov.groupReplyMode ?? 'smart',
    voiceReplyMode: ov.voiceReplyMode ?? 'balanced',
    allowStrangerPrivate: ov.allowStrangerPrivate ?? true,
    pokeBackEnabled: ov.pokeBackEnabled ?? true,
    biliShareToOwnerEnabled: ov.biliShareToOwnerEnabled ?? true,
    bubbleHumanizeEnabled: ov.bubbleHumanizeEnabled ?? true,
    proactiveReachoutEnabled: ov.proactiveReachoutEnabled ?? ov.proactiveStatus?.enabled ?? DEFAULT_PROACTIVE_ENABLED,
    proactiveMinIntervalMinutes: clampInt(
      ov.proactiveMinIntervalMinutes ?? ov.proactiveStatus?.minIntervalMinutes,
      PROACTIVE_MIN_INTERVAL_MIN,
      PROACTIVE_MIN_INTERVAL_MAX,
      DEFAULT_PROACTIVE_MIN_INTERVAL,
    ),
    proactiveQuietStartHour: clampInt(
      ov.proactiveQuietStartHour ?? ov.proactiveStatus?.quietStartHour,
      PROACTIVE_QUIET_HOUR_MIN,
      PROACTIVE_QUIET_HOUR_MAX,
      DEFAULT_PROACTIVE_QUIET_START,
    ),
    proactiveQuietEndHour: clampInt(
      ov.proactiveQuietEndHour ?? ov.proactiveStatus?.quietEndHour,
      PROACTIVE_QUIET_HOUR_MIN,
      PROACTIVE_QUIET_HOUR_MAX,
      DEFAULT_PROACTIVE_QUIET_END,
    ),
    proactiveThreshold: clampInt(
      ov.proactiveThreshold ?? ov.proactiveStatus?.threshold,
      PROACTIVE_THRESHOLD_MIN,
      PROACTIVE_THRESHOLD_MAX,
      DEFAULT_PROACTIVE_THRESHOLD,
    ),
    proactiveRate: clampRate(ov.proactiveRate ?? ov.proactiveStatus?.ratePerMin),
    ownerAgentMode: ov.ownerAgentMode ?? 'off',
    ownerAgentSessionId: ov.ownerAgentSessionId ?? null,
  }
}

/**
 * Validate a local QQ settings draft into locale-key error identifiers before enabling save or voice audition.
 * @param d - Candidate settings draft.
 * @param baseline - Optional last-synced Host baseline used to reject user-typed masked QQ placeholders.
 * @returns Map of field keys to `QqFieldErrorKey` identifiers.
 */
export function validateQqDraft(
  d: QqSettingsDraft,
  baseline?: QqSettingsDraft | null,
): Record<string, QqFieldErrorKey> {
  const errs: Record<string, QqFieldErrorKey> = {}
  try {
    const u = new URL(d.wsUrl.trim())
    if ((u.protocol !== 'ws:' && u.protocol !== 'wss:') || !u.hostname) errs.wsUrl = 'qq.err.ws_scheme'
  } catch {
    errs.wsUrl = 'qq.err.ws_invalid'
  }
  const checkQq = (v: string, baseValue?: string): boolean => {
    const s = v.trim()
    if (!s) return true
    if (isSecretMask(s) || s.includes('****')) {
      return baseline === undefined ? true : s === (baseValue ?? '').trim()
    }
    return /^(?:[1-9]\d{4,18}|[A-Za-z0-9_-]{6,64})$/u.test(s)
  }
  if (!checkQq(d.botQq, baseline?.botQq)) errs.botQq = 'qq.err.bot_qq'
  if (!checkQq(d.ownerQq, baseline?.ownerQq)) errs.ownerQq = 'qq.err.owner_qq'
  const trimmedVoice = d.ttsVoiceId.trim()
  if (!trimmedVoice || trimmedVoice.length > 64) errs.ttsVoiceId = 'qq.err.voice_id'
  if (!Number.isFinite(d.ttsSpeechRate) || d.ttsSpeechRate < SPEECH_RATE_MIN || d.ttsSpeechRate > SPEECH_RATE_MAX) {
    errs.ttsSpeechRate = 'qq.err.speech_rate'
  }
  if (!Number.isInteger(d.surfFrameCount) || d.surfFrameCount < SURF_FRAME_COUNT_MIN || d.surfFrameCount > SURF_FRAME_COUNT_MAX) {
    errs.surfFrameCount = 'qq.err.surf_frame_count'
  }
  if (
    !Number.isInteger(d.proactiveMinIntervalMinutes)
    || d.proactiveMinIntervalMinutes < PROACTIVE_MIN_INTERVAL_MIN
    || d.proactiveMinIntervalMinutes > PROACTIVE_MIN_INTERVAL_MAX
  ) {
    errs.proactiveMinIntervalMinutes = 'qq.err.proactive_min_interval'
  }
  if (
    !Number.isInteger(d.proactiveQuietStartHour)
    || d.proactiveQuietStartHour < PROACTIVE_QUIET_HOUR_MIN
    || d.proactiveQuietStartHour > PROACTIVE_QUIET_HOUR_MAX
    || !Number.isInteger(d.proactiveQuietEndHour)
    || d.proactiveQuietEndHour < PROACTIVE_QUIET_HOUR_MIN
    || d.proactiveQuietEndHour > PROACTIVE_QUIET_HOUR_MAX
  ) {
    errs.proactiveQuietHours = 'qq.err.proactive_quiet_hour'
  }
  if (
    !Number.isInteger(d.proactiveThreshold)
    || d.proactiveThreshold < PROACTIVE_THRESHOLD_MIN
    || d.proactiveThreshold > PROACTIVE_THRESHOLD_MAX
  ) {
    errs.proactiveThreshold = 'qq.err.proactive_threshold'
  }
  if (!Number.isFinite(d.proactiveRate) || d.proactiveRate < PROACTIVE_RATE_MIN || d.proactiveRate > PROACTIVE_RATE_MAX) {
    errs.proactiveRate = 'qq.err.proactive_rate'
  }
  return errs
}

/**
 * Check whether `draft` differs from `base` on any tracked setting field.
 * @param base - Last synced Host baseline draft.
 * @param draft - Active user-edited draft.
 * @returns `true` when unsaved edits exist.
 */
export function isDraftDirty(base: QqSettingsDraft | null, draft: QqSettingsDraft | null): boolean {
  if (!base || !draft) return false
  return (Object.keys(base) as Array<keyof QqSettingsDraft>).some(k => base[k] !== draft[k])
}

/**
 * Compute the 4-state form lifecycle (`loading` | `unavailable` | `draft` | `saved`).
 * @param state - Current UI state slice.
 * @returns Resolved `SettingsFormPhase`.
 */
export function computeSettingsFormPhase(
  state: Pick<QqUiState, 'loading' | 'hostUnavailable' | 'overview' | 'baseline' | 'draft'>,
): SettingsFormPhase {
  const ready = !state.hostUnavailable && state.overview !== null && state.overview.availability === 'available'
  if (!ready) return state.loading ? 'loading' : 'unavailable'
  return isDraftDirty(state.baseline, state.draft) ? 'draft' : 'saved'
}

/**
 * Build an `exactOptionalPropertyTypes`-clean CAS save payload omitting masked or unchanged IDs/secrets.
 * @param expectedRevision - Revision number displayed in the UI.
 * @param base - Baseline draft loaded from the Host.
 * @param draft - Current user-edited draft.
 * @returns Minimal `QqSettingsSaveRequest`.
 */
export function buildSaveRequest(
  expectedRevision: number,
  base: QqSettingsDraft,
  draft: QqSettingsDraft,
): QqSettingsSaveRequest {
  const cleanId = (cur: string, prev: string): string | undefined => {
    const s = cur.trim()
    return s && s !== prev && !isSecretMask(s) && !s.includes('****') ? s : undefined
  }
  const cleanSecret = (cur: string): string | undefined => {
    const s = cur.trim()
    return s && !isSecretMask(s) ? s : undefined
  }
  const botQq = cleanId(draft.botQq, base.botQq)
  const ownerQq = cleanId(draft.ownerQq, base.ownerQq)
  const oneBotToken = draft.clearOneBotToken ? undefined : cleanSecret(draft.oneBotTokenInput)
  const ttsApiKey = draft.clearTtsApiKey ? undefined : cleanSecret(draft.ttsApiKeyInput)
  return {
    expectedRevision,
    wsUrl: draft.wsUrl.trim(),
    ...(botQq !== undefined ? { botQq } : {}),
    ...(ownerQq !== undefined ? { ownerQq } : {}),
    ...(draft.clearOneBotToken ? { clearOneBotToken: true } : oneBotToken !== undefined ? { oneBotToken } : {}),
    ...(draft.activeDeliveryTarget !== base.activeDeliveryTarget ? { activeDeliveryTarget: draft.activeDeliveryTarget } : {}),
    ttsBackend: draft.ttsBackend,
    ttsVoiceId: draft.ttsVoiceId.trim(),
    ttsSpeechRate: draft.ttsSpeechRate,
    ...(draft.clearTtsApiKey ? { clearTtsApiKey: true } : ttsApiKey !== undefined ? { ttsApiKey } : {}),
    surfEnabled: draft.surfEnabled,
    surfFrameCount: draft.surfFrameCount,
    autoReplyEnabled: draft.autoReplyEnabled,
    groupReplyMode: draft.groupReplyMode,
    voiceReplyMode: draft.voiceReplyMode,
    allowStrangerPrivate: draft.allowStrangerPrivate,
    pokeBackEnabled: draft.pokeBackEnabled,
    biliShareToOwnerEnabled: draft.biliShareToOwnerEnabled,
    bubbleHumanizeEnabled: draft.bubbleHumanizeEnabled,
    proactiveReachoutEnabled: draft.proactiveReachoutEnabled,
    proactiveMinIntervalMinutes: draft.proactiveMinIntervalMinutes,
    proactiveQuietStartHour: draft.proactiveQuietStartHour,
    proactiveQuietEndHour: draft.proactiveQuietEndHour,
    proactiveThreshold: draft.proactiveThreshold,
    proactiveRate: draft.proactiveRate,
    ownerAgentMode: draft.ownerAgentMode,
    ownerAgentSessionId: draft.ownerAgentSessionId,
  }
}

/**
 * Create the initial reducer state before the first Host snapshot arrives.
 * @returns Initial `QqUiState`.
 */
export function createInitialQqUiState(): QqUiState {
  return {
    loading: true,
    saving: false,
    subTab: 'gateway',
    hostUnavailable: false,
    unavailableReason: '',
    overview: null,
    baseline: null,
    draft: null,
    fieldErrors: {},
    conflictRevision: null,
    notice: null,
    auditionAudioBase64: null,
    stickers: [],
    stickerFilter: { tag: '', query: '' },
    surfItems: [],
    peerProfiles: [],
  }
}

function reconcileHostDraft(
  baseline: QqSettingsDraft | null,
  draft: QqSettingsDraft | null,
  form: QqSettingsDraft | null,
  preserveDraft: boolean,
): QqSettingsDraft | null {
  if (!preserveDraft || !draft || !form) return form
  if (baseline === null) return draft
  const pick = <K extends keyof QqSettingsDraft>(key: K): QqSettingsDraft[K] => (
    draft[key] !== baseline[key] ? draft[key] : form[key]
  )
  const clearOneBotToken = pick('clearOneBotToken')
  const clearTtsApiKey = pick('clearTtsApiKey')
  return {
    wsUrl: pick('wsUrl'),
    botQq: pick('botQq'),
    ownerQq: pick('ownerQq'),
    oneBotTokenInput: clearOneBotToken ? '' : pick('oneBotTokenInput'),
    clearOneBotToken,
    activeDeliveryTarget: pick('activeDeliveryTarget'),
    ttsBackend: pick('ttsBackend'),
    ttsVoiceId: pick('ttsVoiceId'),
    ttsSpeechRate: pick('ttsSpeechRate'),
    ttsApiKeyInput: clearTtsApiKey ? '' : pick('ttsApiKeyInput'),
    clearTtsApiKey,
    surfEnabled: pick('surfEnabled'),
    surfFrameCount: pick('surfFrameCount'),
    autoReplyEnabled: pick('autoReplyEnabled'),
    groupReplyMode: pick('groupReplyMode'),
    voiceReplyMode: pick('voiceReplyMode'),
    allowStrangerPrivate: pick('allowStrangerPrivate'),
    pokeBackEnabled: pick('pokeBackEnabled'),
    biliShareToOwnerEnabled: pick('biliShareToOwnerEnabled'),
    bubbleHumanizeEnabled: pick('bubbleHumanizeEnabled'),
    proactiveReachoutEnabled: pick('proactiveReachoutEnabled'),
    proactiveMinIntervalMinutes: pick('proactiveMinIntervalMinutes'),
    proactiveQuietStartHour: pick('proactiveQuietStartHour'),
    proactiveQuietEndHour: pick('proactiveQuietEndHour'),
    proactiveThreshold: pick('proactiveThreshold'),
    proactiveRate: pick('proactiveRate'),
    ownerAgentMode: pick('ownerAgentMode'),
    ownerAgentSessionId: pick('ownerAgentSessionId'),
  }
}

function isStaleAvailableOverview(
  current: QqCompanionUiOverview | null,
  incoming: QqCompanionUiOverview,
): boolean {
  return (
    current !== null
    && current.availability === 'available'
    && incoming.availability === 'available'
    && incoming.revision < current.revision
  )
}

/**
 * Check whether a sticker record satisfies the active `QqStickerFilter`.
 * @param sticker - Sticker record to test.
 * @param filter - Active filter state.
 * @returns `true` when `sticker` should be visible under `filter`.
 */
export function stickerMatchesFilter(sticker: QqStickerRecord, filter: QqStickerFilter): boolean {
  const tag = filter.tag?.trim() ?? ''
  if (tag && !sticker.tags.includes(tag)) return false
  if (filter.onlyPinned && !sticker.pinManual) return false
  if (filter.onlyNoRandom && !sticker.noRandom) return false
  const query = filter.query?.trim().toLowerCase() ?? ''
  if (query) {
    const matchesCaption = sticker.caption.toLowerCase().includes(query)
    const matchesTag = sticker.tags.some(item => item.toLowerCase().includes(query))
    if (!matchesCaption && !matchesTag) return false
  }
  return true
}

/**
 * Pure state transition reducer for the QQ Companion workbench UI.
 * @param state - Previous `QqUiState`.
 * @param action - Dispatched `QqUiAction`.
 * @returns Next `QqUiState`.
 */
export function reduceQqUiState(state: QqUiState, action: QqUiAction): QqUiState {
  switch (action.type) {
    case 'LOAD_START': {
      const hasReadyOverview = state.overview !== null && state.overview.availability === 'available' && !state.hostUnavailable
      if (hasReadyOverview) {
        return state.loading ? state : { ...state, loading: true }
      }
      if (state.loading && !state.hostUnavailable && state.unavailableReason === '' && state.overview === null && state.notice === null) {
        return state
      }
      return {
        ...state,
        loading: true,
        hostUnavailable: false,
        unavailableReason: '',
        overview: null,
        baseline: null,
        draft: null,
        notice: null,
      }
    }
    case 'LOAD_UNAVAILABLE':
      return {
        ...state, loading: false, hostUnavailable: true, unavailableReason: action.reason,
        overview: null, baseline: null, draft: null, auditionAudioBase64: null,
      }
    case 'LOAD_SUCCESS': {
      const nextNotice: QqNoticeState | null = action.loadWarning !== undefined
        ? { kind: 'error', codeOrDetail: action.loadWarning }
        : null
      if (action.preserveOverview || isStaleAvailableOverview(state.overview, action.overview)) {
        return {
          ...state,
          loading: false,
          notice: nextNotice ?? state.notice,
          stickers: action.stickers,
          surfItems: action.surfItems,
          peerProfiles: action.peerProfiles,
        }
      }
      const unavailable = action.overview.availability === 'unavailable'
      const form = unavailable ? null : draftFromOverview(action.overview)
      const preserveDraft = !unavailable && isDraftDirty(state.baseline, state.draft)
      const nextDraft = reconcileHostDraft(state.baseline, state.draft, form, preserveDraft)
      return {
        ...state,
        loading: false,
        hostUnavailable: unavailable,
        unavailableReason: action.overview.unavailableReason ?? '',
        overview: action.overview,
        baseline: form,
        draft: nextDraft,
        fieldErrors: preserveDraft && nextDraft !== null ? validateQqDraft(nextDraft, form) : {},
        conflictRevision: preserveDraft && isDraftDirty(form, nextDraft) ? state.conflictRevision : null,
        notice: nextNotice,
        stickers: action.stickers,
        surfItems: action.surfItems,
        peerProfiles: action.peerProfiles,
      }
    }
    case 'RELOAD_HOST_BASELINE': {
      if (isStaleAvailableOverview(state.overview, action.overview)) return state
      const unavailable = action.overview.availability === 'unavailable'
      const freshBase = unavailable ? null : draftFromOverview(action.overview)
      const preserveDraft = !unavailable
        && state.draft !== null
        && (state.baseline === null || isDraftDirty(state.baseline, state.draft))
      const nextDraft = reconcileHostDraft(state.baseline, state.draft, freshBase, preserveDraft)
      return {
        ...state,
        hostUnavailable: unavailable,
        unavailableReason: action.overview.unavailableReason ?? '',
        overview: action.overview,
        baseline: freshBase,
        draft: nextDraft,
        fieldErrors: preserveDraft && nextDraft !== null ? validateQqDraft(nextDraft, freshBase) : {},
        conflictRevision: null,
        notice: { kind: 'reloaded_baseline', revision: action.overview.revision },
      }
    }
    case 'SYNC_HOST_OVERVIEW': {
      if (isStaleAvailableOverview(state.overview, action.overview)) return state
      const unavailable = action.overview.availability === 'unavailable'
      const form = unavailable ? null : draftFromOverview(action.overview)
      const preserveDraft = !unavailable && isDraftDirty(state.baseline, state.draft)
      const nextDraft = reconcileHostDraft(state.baseline, state.draft, form, preserveDraft)
      return {
        ...state,
        hostUnavailable: unavailable,
        unavailableReason: action.overview.unavailableReason ?? '',
        overview: action.overview,
        baseline: form,
        draft: nextDraft,
        fieldErrors: preserveDraft && nextDraft !== null ? validateQqDraft(nextDraft, form) : {},
        conflictRevision: preserveDraft && isDraftDirty(form, nextDraft) ? state.conflictRevision : null,
      }
    }
    case 'SYNC_LEDGER': {
      const nextBaseState = {
        ...state,
        surfItems: action.surfItems,
        peerProfiles: action.peerProfiles,
      }
      if (!action.overview || isStaleAvailableOverview(state.overview, action.overview)) {
        return nextBaseState
      }
      const unavailable = action.overview.availability === 'unavailable'
      const form = unavailable ? null : draftFromOverview(action.overview)
      const preserveDraft = !unavailable && isDraftDirty(state.baseline, state.draft)
      const nextDraft = reconcileHostDraft(state.baseline, state.draft, form, preserveDraft)
      return {
        ...nextBaseState,
        hostUnavailable: unavailable,
        unavailableReason: action.overview.unavailableReason ?? '',
        overview: action.overview,
        baseline: form,
        draft: nextDraft,
        fieldErrors: preserveDraft && nextDraft !== null ? validateQqDraft(nextDraft, form) : {},
        conflictRevision: preserveDraft && isDraftDirty(form, nextDraft) ? state.conflictRevision : null,
      }
    }
    case 'SYNC_OPTIMISTIC_SILENT': {
      if (!state.overview || state.overview.availability !== 'available') return state
      if (state.overview.silentLatchActive === action.muted) return state
      const nextTarget: QqDeliveryTarget = action.muted
        ? 'silent'
        : (state.overview.activeDeliveryTarget === 'silent' ? 'desktop_pet' : state.overview.activeDeliveryTarget)
      const nextOv: QqCompanionUiOverview = {
        ...state.overview,
        silentLatchActive: action.muted,
        activeDeliveryTarget: nextTarget,
      }
      const nextBase = state.baseline ? { ...state.baseline, activeDeliveryTarget: nextTarget } : null
      const targetModified = state.baseline !== null
        && state.draft !== null
        && state.draft.activeDeliveryTarget !== state.baseline.activeDeliveryTarget
      const nextDraft = state.draft
        ? (targetModified ? state.draft : { ...state.draft, activeDeliveryTarget: nextTarget })
        : null
      return {
        ...state,
        overview: nextOv,
        baseline: nextBase,
        draft: nextDraft,
      }
    }
    case 'APPLY_SURF_RESULT': {
      const { result, requestedPlatform } = action
      const entry = result.entry
      const isNewEntry = entry !== undefined && !state.surfItems.some(item => item.id === entry.id)
      const nextSurfItems = isNewEntry ? [entry, ...state.surfItems] : state.surfItems
      const addedTokens = isNewEntry ? entry.tokensUsed : 0
      const resolvedPlatform = entry?.platform
        ?? (requestedPlatform === 'bilibili' || requestedPlatform === 'douyin' ? requestedPlatform : undefined)
      const nextOverview = state.overview
        ? {
          ...state.overview,
          surfConfig: {
            ...state.overview.surfConfig,
            biliPausedUntilMs: result.surfStatus.pausedUntilMs ?? state.overview.surfConfig.biliPausedUntilMs,
            dailyTokensUsed: state.overview.surfConfig.dailyTokensUsed + addedTokens,
          },
          surfStatus: result.surfStatus,
          counts: {
            ...state.overview.counts,
            surfLogsToday: state.overview.counts.surfLogsToday + (isNewEntry ? 1 : 0),
          },
        }
        : null
      return {
        ...state,
        overview: nextOverview,
        surfItems: nextSurfItems,
        notice: {
          kind: 'surf_result',
          surfed: result.surfed,
          ...(entry ? { title: entry.title } : {}),
          ...(resolvedPlatform ? { platform: resolvedPlatform } : {}),
          reason: result.reason,
        },
      }
    }
    case 'QUICK_SURF_SAVE_SUCCESS': {
      const form = draftFromOverview(action.overview)
      const hadDirtyDraft = isDraftDirty(state.baseline, state.draft)
      const mergedDraft = hadDirtyDraft && state.draft
        ? {
          ...(reconcileHostDraft(state.baseline, state.draft, form, true) ?? state.draft),
          surfEnabled: form.surfEnabled,
          surfFrameCount: form.surfFrameCount,
        }
        : form
      return {
        ...state,
        saving: false,
        overview: action.overview,
        baseline: form,
        draft: mergedDraft,
        fieldErrors: hadDirtyDraft ? validateQqDraft(mergedDraft, form) : {},
        conflictRevision: null,
        notice: { kind: 'saved' },
      }
    }
    case 'SYNC_PROACTIVE_STATUS':
      if (!state.overview) return state
      return {
        ...state,
        overview: {
          ...state.overview,
          proactiveStatus: action.status,
        },
      }
    case 'SYNC_OWNER_AGENT_TASK':
      if (!state.overview) return state
      return {
        ...state,
        overview: {
          ...state.overview,
          ownerAgentTask: action.task,
        },
      }
    case 'SET_SUBTAB':
      return { ...state, subTab: action.subTab }
    case 'PATCH_DRAFT': {
      if (!state.draft) return state
      const next = { ...state.draft, ...action.patch }
      return { ...state, draft: next, fieldErrors: validateQqDraft(next, state.baseline), notice: null }
    }
    case 'DISCARD_DRAFT':
      return {
        ...state, draft: state.baseline, fieldErrors: {}, conflictRevision: null,
        notice: null, auditionAudioBase64: null,
      }
    case 'SAVE_START':
      return { ...state, saving: true, notice: null, conflictRevision: null }
    case 'SAVE_SUCCESS': {
      const form = draftFromOverview(action.overview)
      return {
        ...state, saving: false, overview: action.overview, baseline: form, draft: form,
        fieldErrors: {}, conflictRevision: null, notice: { kind: 'saved' },
      }
    }
    case 'SAVE_CONFLICT':
      return { ...state, saving: false, conflictRevision: action.currentRevision, notice: { kind: 'conflict' } }
    case 'SAVE_ERROR':
      return {
        ...state, saving: false, notice: { kind: 'error', codeOrDetail: action.codeOrDetail },
        fieldErrors: action.fieldErrors ?? state.fieldErrors,
      }
    case 'PANIC_SUCCESS': {
      const nextOv = state.overview
        ? {
          ...state.overview,
          silentLatchActive: true,
          activeDeliveryTarget: 'silent' as const,
          revision: action.revision ?? state.overview.revision,
        }
        : null
      return {
        ...state, overview: nextOv,
        baseline: state.baseline ? { ...state.baseline, activeDeliveryTarget: 'silent' } : null,
        draft: state.draft ? { ...state.draft, activeDeliveryTarget: 'silent' } : null,
        notice: { kind: 'panic_locked' },
      }
    }
    case 'SYNC_REVISION':
      if (!state.overview || action.revision <= state.overview.revision) return state
      return { ...state, overview: { ...state.overview, revision: action.revision } }
    case 'AUDITION_READY':
      return {
        ...state, auditionAudioBase64: action.audioBase64,
        notice: { kind: 'audition_ready', durationMs: action.durationMs },
      }
    case 'SET_STICKER_FILTER':
      return { ...state, stickerFilter: { ...state.stickerFilter, ...action.patch } }
    case 'SET_STICKERS':
      return { ...state, stickers: action.stickers }
    case 'UPSERT_STICKER': {
      const existsInList = state.stickers.some(s => s.id === action.sticker.id)
      if (existsInList) {
        const matches = stickerMatchesFilter(action.sticker, state.stickerFilter)
        return {
          ...state,
          stickers: matches
            ? state.stickers.map(s => (s.id === action.sticker.id ? action.sticker : s))
            : state.stickers.filter(s => s.id !== action.sticker.id),
        }
      }
      const nextOverview = state.overview
        ? {
          ...state.overview,
          counts: {
            ...state.overview.counts,
            stickersTotal: state.overview.counts.stickersTotal + 1,
          },
        }
        : state.overview
      const nextStickers = stickerMatchesFilter(action.sticker, state.stickerFilter)
        ? [action.sticker, ...state.stickers]
        : state.stickers
      return {
        ...state,
        overview: nextOverview,
        stickers: nextStickers,
      }
    }
    case 'REMOVE_STICKER': {
      const existed = state.stickers.some(s => s.id === action.id)
      const nextOverview = existed && state.overview
        ? {
          ...state.overview,
          counts: {
            ...state.overview.counts,
            stickersTotal: Math.max(0, state.overview.counts.stickersTotal - 1),
          },
        }
        : state.overview
      return {
        ...state,
        overview: nextOverview,
        stickers: state.stickers.filter(s => s.id !== action.id),
      }
    }
    case 'REMOVE_SCOPE': {
      const existed = state.peerProfiles.some(p => p.scopeKey === action.scopeKey)
      const nextOverview = existed && state.overview
        ? {
          ...state.overview,
          counts: {
            ...state.overview.counts,
            peersTotal: Math.max(0, state.overview.counts.peersTotal - 1),
          },
        }
        : state.overview
      return {
        ...state,
        overview: nextOverview,
        peerProfiles: state.peerProfiles.filter(p => p.scopeKey !== action.scopeKey),
      }
    }
    case 'SET_NOTICE':
      return { ...state, notice: action.notice }
  }
}

/**
 * Load the initial QQ Companion overview, sticker vault, and surf/social ledgers in parallel.
 * @param remote - Optional bound `QqCompanionUiRemote`.
 * @returns Resulting `LOAD_SUCCESS` or `LOAD_UNAVAILABLE` action.
 */
export async function loadQqWorkspaceSnapshot(remote: QqCompanionUiRemote | undefined): Promise<QqUiAction> {
  if (!remote) return { type: 'LOAD_UNAVAILABLE', reason: 'qq.err.plugin_disabled' }
  const ov = await remote.getOverview()
  if (!ov.ok) return { type: 'LOAD_UNAVAILABLE', reason: ov.message || ov.code }
  const [st, ledger] = await Promise.all([remote.listStickers(), remote.listSurfAndSocialLedger()])
  const warnings: string[] = []
  if (!st.ok) warnings.push(st.message || st.code)
  if (!ledger.ok) warnings.push(ledger.message || ledger.code)
  const loadWarning = warnings.length > 0 ? warnings.join(' · ') : undefined
  return {
    type: 'LOAD_SUCCESS',
    overview: ov.value,
    stickers: st.ok ? st.value : [],
    surfItems: ledger.ok ? ledger.value.surfItems : [],
    peerProfiles: ledger.ok ? ledger.value.peerProfiles : [],
    ...(loadWarning !== undefined ? { loadWarning } : {}),
  }
}
