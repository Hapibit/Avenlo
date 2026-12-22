import type { QqFieldErrorKey, QqNoticeState } from './locales.ts'
import type {
  QqCompanionUiOverview,
  QqCompanionUiRemote,
  QqDeliveryTarget,
  QqPeerProfile,
  QqSettingsSaveRequest,
  QqStickerFilter,
  QqStickerRecord,
  QqSurfItem,
  QqTtsBackend,
} from './qq-contract.ts'

/** Masked secret placeholder displayed when a token or API key is stored on the Host. */
export const SECRET_MASK = '••••••••' as const
/** Minimum supported speech rate multiplier. */
export const SPEECH_RATE_MIN = 0.75 as const
/** Maximum supported speech rate multiplier. */
export const SPEECH_RATE_MAX = 1.5 as const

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

/** Three-state settings lifecycle protecting unavailable hosts and unsaved local edits. */
export type SettingsFormPhase = 'unavailable' | 'draft' | 'saved'
/** Sub-tab identifier inside `QqCompanionPane`. */
export type QqSubTab = 'gateway' | 'stickers' | 'ledger'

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
  readonly fieldErrors: Record<string, QqFieldErrorKey | string>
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
  | {
    type: 'LOAD_SUCCESS'
    overview: QqCompanionUiOverview
    stickers: readonly QqStickerRecord[]
    surfItems: readonly QqSurfItem[]
    peerProfiles: readonly QqPeerProfile[]
  }
  | { type: 'LOAD_UNAVAILABLE'; reason: string }
  | { type: 'RELOAD_HOST_BASELINE'; overview: QqCompanionUiOverview }
  | { type: 'SET_SUBTAB'; subTab: QqSubTab }
  | { type: 'PATCH_DRAFT'; patch: Partial<QqSettingsDraft> }
  | { type: 'DISCARD_DRAFT' }
  | { type: 'SAVE_START' }
  | { type: 'SAVE_SUCCESS'; overview: QqCompanionUiOverview }
  | { type: 'SAVE_CONFLICT'; currentRevision: number }
  | { type: 'SAVE_ERROR'; codeOrDetail: string; fieldErrors?: Record<string, string> | undefined }
  | { type: 'PANIC_SUCCESS'; atMs: number }
  | { type: 'AUDITION_READY'; audioBase64: string; durationMs: number }
  | { type: 'SET_STICKER_FILTER'; patch: Partial<QqStickerFilter> }
  | { type: 'SET_STICKERS'; stickers: readonly QqStickerRecord[] }
  | { type: 'UPSERT_STICKER'; sticker: QqStickerRecord }
  | { type: 'REMOVE_STICKER'; id: string }
  | { type: 'REMOVE_SCOPE'; scopeKey: string }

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
  }
}

/**
 * Validate a local QQ settings draft into locale-key error identifiers before enabling save or voice audition.
 * @param d - Candidate settings draft.
 * @returns Map of field keys to `QqFieldErrorKey` identifiers.
 */
export function validateQqDraft(d: QqSettingsDraft): Record<string, QqFieldErrorKey> {
  const errs: Record<string, QqFieldErrorKey> = {}
  try {
    const u = new URL(d.wsUrl.trim())
    if ((u.protocol !== 'ws:' && u.protocol !== 'wss:') || !u.hostname) errs.wsUrl = 'qq.err.ws_scheme'
  } catch {
    errs.wsUrl = 'qq.err.ws_invalid'
  }
  const checkQq = (v: string): boolean => {
    const s = v.trim()
    return !s || isSecretMask(s) || s.includes('****') || /^\d{5,18}$/u.test(s)
  }
  if (!checkQq(d.botQq)) errs.botQq = 'qq.err.bot_qq'
  if (!checkQq(d.ownerQq)) errs.ownerQq = 'qq.err.owner_qq'
  if (!Number.isFinite(d.ttsSpeechRate) || d.ttsSpeechRate < SPEECH_RATE_MIN || d.ttsSpeechRate > SPEECH_RATE_MAX) {
    errs.ttsSpeechRate = 'qq.err.speech_rate'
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
 * Compute the 3-state form lifecycle (`unavailable` | `draft` | `saved`).
 * @param state - Current UI state slice.
 * @returns Resolved `SettingsFormPhase`.
 */
export function computeSettingsFormPhase(
  state: Pick<QqUiState, 'hostUnavailable' | 'overview' | 'baseline' | 'draft'>,
): SettingsFormPhase {
  if (state.hostUnavailable || !state.overview || state.overview.availability === 'unavailable') return 'unavailable'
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
    activeDeliveryTarget: draft.activeDeliveryTarget,
    ttsBackend: draft.ttsBackend,
    ttsVoiceId: draft.ttsVoiceId.trim(),
    ttsSpeechRate: draft.ttsSpeechRate,
    ...(draft.clearTtsApiKey ? { clearTtsApiKey: true } : ttsApiKey !== undefined ? { ttsApiKey } : {}),
    surfEnabled: draft.surfEnabled,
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

/**
 * Pure state transition reducer for the QQ Companion workbench UI.
 * @param state - Previous `QqUiState`.
 * @param action - Dispatched `QqUiAction`.
 * @returns Next `QqUiState`.
 */
export function reduceQqUiState(state: QqUiState, action: QqUiAction): QqUiState {
  switch (action.type) {
    case 'LOAD_UNAVAILABLE':
      return {
        ...state, loading: false, hostUnavailable: true, unavailableReason: action.reason,
        overview: null, baseline: null, draft: null,
      }
    case 'LOAD_SUCCESS': {
      const unavailable = action.overview.availability === 'unavailable'
      const form = unavailable ? null : draftFromOverview(action.overview)
      return {
        ...state, loading: false, hostUnavailable: unavailable, unavailableReason: action.overview.unavailableReason ?? '',
        overview: action.overview, baseline: form, draft: form, fieldErrors: {}, conflictRevision: null,
        stickers: action.stickers, surfItems: action.surfItems, peerProfiles: action.peerProfiles,
      }
    }
    case 'RELOAD_HOST_BASELINE': {
      const freshBase = draftFromOverview(action.overview)
      return {
        ...state, overview: action.overview, baseline: freshBase, draft: state.draft ?? freshBase,
        conflictRevision: null, notice: { kind: 'reloaded_baseline', revision: action.overview.revision },
      }
    }
    case 'SET_SUBTAB':
      return { ...state, subTab: action.subTab }
    case 'PATCH_DRAFT': {
      if (!state.draft) return state
      const next = { ...state.draft, ...action.patch }
      return { ...state, draft: next, fieldErrors: validateQqDraft(next), notice: null }
    }
    case 'DISCARD_DRAFT':
      return { ...state, draft: state.baseline, fieldErrors: {}, conflictRevision: null, notice: null }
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
          revision: state.overview.revision + 1,
        }
        : null
      return {
        ...state, overview: nextOv,
        baseline: state.baseline ? { ...state.baseline, activeDeliveryTarget: 'silent' } : null,
        draft: state.draft ? { ...state.draft, activeDeliveryTarget: 'silent' } : null,
        notice: { kind: 'panic_locked' },
      }
    }
    case 'AUDITION_READY':
      return {
        ...state, auditionAudioBase64: action.audioBase64,
        notice: { kind: 'audition_ready', durationMs: action.durationMs },
      }
    case 'SET_STICKER_FILTER':
      return { ...state, stickerFilter: { ...state.stickerFilter, ...action.patch } }
    case 'SET_STICKERS':
      return { ...state, stickers: action.stickers }
    case 'UPSERT_STICKER':
      return { ...state, stickers: state.stickers.map(s => (s.id === action.sticker.id ? action.sticker : s)) }
    case 'REMOVE_STICKER':
      return { ...state, stickers: state.stickers.filter(s => s.id !== action.id) }
    case 'REMOVE_SCOPE':
      return { ...state, peerProfiles: state.peerProfiles.filter(p => p.scopeKey !== action.scopeKey) }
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
  if (!ov.ok) return { type: 'LOAD_UNAVAILABLE', reason: ov.message }
  const [st, ledger] = await Promise.all([remote.listStickers(), remote.listSurfAndSocialLedger()])
  return {
    type: 'LOAD_SUCCESS',
    overview: ov.value,
    stickers: st.ok ? st.value : [],
    surfItems: ledger.ok ? ledger.value.surfItems : [],
    peerProfiles: ledger.ok ? ledger.value.peerProfiles : [],
  }
}
