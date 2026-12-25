import { useEffect, useRef, useState } from 'react'
import { Button, pickDefined, useAbortableResource } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import {
  DEFAULT_LIVE_TRANSPORT,
  DEFAULT_OPENAI_ASR_MODEL,
  DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_TTS_VOICE,
  type VoiceProviderKind,
} from '../kinds.js'
import {
  LIVE_CACHE_CLEAR_ROUTE,
  LIVE_LOCAL_DISCOVERY_ROUTE,
  LIVE_VOICES_PREVIEW_ROUTE,
  LIVE_VOICES_ROUTE,
} from '../ids.js'
import { resolveTtsVoiceInRegion } from '../aliyun/voices-catalog.js'
import { logAudioFallback } from './audio-utils.js'
import {
  ALIYUN_TTS_MODEL,
  BEIJING_BASE_URL,
  fetchWithTimeout,
  formatMessage,
  inferRegion,
  InvalidSettingsResponseError,
  LEGACY_TTS_MODEL,
  LiveSettingsConnectionSection,
  LiveTransportModeControl,
  localizeConnectionError,
  normalizeReviewStatus,
  parseJsonRecord,
  parseLocalVoiceCandidates,
  ProviderSettingsError,
  providerSettingsRequest,
  readTtsReviewCache,
  revokeObjectUrlRef,
  SETTINGS_HTTP_TIMEOUT_MS,
  SettingsTimeoutError,
  SINGAPORE_BASE_URL,
  VOICE_ENROLL_TIMEOUT_MS,
  VoiceFeedback,
  writeTtsReviewCache,
  type AliyunRegion,
  type CustomVoiceEntry,
  type LiveProviderSettings,
  type LocalVoiceDiscoveryCandidate,
  type TransportMode,
  type TtsReviewStatus,
} from './LiveSettingsConnectionSection.js'
import {
  ALIYUN_SUBMITTED_KEYS,
  DEFAULT_CONNECTION_DRAFT,
  LOCAL_VOICE_DISCOVERY_CLIENT_TIMEOUT_MS,
  mergeCustomVoiceDrafts,
  OPENAI_PREVIEW_CLIENT_TIMEOUT_MS,
  OPENAI_SUBMITTED_KEYS,
  type ConnectionDraft,
  type LiveVoiceSettingsProps,
} from './live-settings-helpers.js'
import { formatFriendlyLiveError } from './live-error.js'
import { resolveLocalVoiceCandidatePatch } from './LiveLocalDiscoveryBox.js'
import { LiveOmniVoiceSection, LiveTtsVoiceSection } from './LiveVoiceCatalogSection.js'
import {
  LiveOmniCloneDrawer,
  LiveTtsStudioDrawer,
  type SubmitVoiceEnrollment,
} from './LiveVoiceCloneDrawer.js'
import css from './LiveSettings.module.css'

export type { LiveVoiceSettingsProps } from './live-settings-helpers.js'

/**
 * 语音通话与碎碎念播报统一设置页。
 * @param props - 设置槽位注入的本地化字典与运行时控制句柄。
 * @returns 语音与播报设置视图树。
 */
export function LiveVoiceSettings(props: LiveVoiceSettingsProps) {
  const [draft, setDraft] = useState<ConnectionDraft>(() => ({ ...DEFAULT_CONNECTION_DRAFT }))
  const draftRef = useRef<ConnectionDraft>(draft)
  draftRef.current = draft
  const dirtyFieldsRef = useRef<Set<keyof ConnectionDraft>>(new Set())

  const [transportMode, setTransportMode] = useState<TransportMode>(DEFAULT_LIVE_TRANSPORT)
  const [ttsVoiceId, setTtsVoiceId] = useState('')
  const [speechRate, setSpeechRate] = useState(1)
  const [clearingCache, setClearingCache] = useState(false)
  const [voiceId, setVoiceId] = useState('')
  const [customVoices, setCustomVoices] = useState<CustomVoiceEntry[]>([])
  const [ttsStatuses, setTtsStatuses] = useState<Record<string, TtsReviewStatus>>({})
  const [apiKey, setApiKey] = useState('')
  const [openaiApiKey, setOpenaiApiKey] = useState('')
  const apiKeyRef = useRef(apiKey)
  const openaiApiKeyRef = useRef(openaiApiKey)
  apiKeyRef.current = apiKey
  openaiApiKeyRef.current = openaiApiKey

  const [providerNotice, setProviderNotice] = useState('')
  const [providerError, setProviderError] = useState('')
  const [savingProvider, setSavingProvider] = useState(false)
  const [testingOpenaiPreview, setTestingOpenaiPreview] = useState(false)
  const [openaiPreviewBadge, setOpenaiPreviewBadge] = useState('')
  const [scanningLocalVoice, setScanningLocalVoice] = useState(false)
  const [includeOnnxPresets, setIncludeOnnxPresets] = useState(false)
  const [localVoiceCandidates, setLocalVoiceCandidates] = useState<readonly LocalVoiceDiscoveryCandidate[]>([])
  const [localVoiceScanDone, setLocalVoiceScanDone] = useState(false)
  const [localVoiceScanError, setLocalVoiceScanError] = useState('')

  const [omniVoiceNotice, setOmniVoiceNotice] = useState('')
  const [omniVoiceError, setOmniVoiceError] = useState('')
  const [omniVoiceToRemove, setOmniVoiceToRemove] = useState<CustomVoiceEntry>()
  const [ttsVoiceToRemove, setTtsVoiceToRemove] = useState<CustomVoiceEntry>()
  const [deletingVoiceIds, setDeletingVoiceIds] = useState<ReadonlySet<string>>(() => new Set())
  const unmountAbortRef = useRef<AbortController | null>(null)
  const customVoiceQueueRef = useRef<Promise<void>>(Promise.resolve())
  const pendingVoiceOpsRef = useRef(0)
  const customVoicesRef = useRef<CustomVoiceEntry[]>([])
  const providerSettingsRef = useRef<LiveProviderSettings | undefined>(undefined)
  const ttsStatusesRef = useRef<Record<string, TtsReviewStatus>>({})
  const ttsVoiceIdRef = useRef('')
  const speechRateRef = useRef(1)
  const voiceIdRef = useRef('')
  const customVoiceIdRef = useRef('')
  const transportModeSeqRef = useRef(0)
  const voiceSelectSeqRef = useRef(0)
  const ttsSelectSeqRef = useRef(0)
  const speechRateSeqRef = useRef(0)
  const refreshingVoiceIdsRef = useRef<Set<string>>(new Set())

  const [ttsNotice, setTtsNotice] = useState('')
  const [ttsError, setTtsError] = useState('')

  const designAudioRef = useRef<HTMLAudioElement | null>(null)
  const openaiPreviewAudioRef = useRef<HTMLAudioElement | null>(null)
  const openaiPreviewUrlRef = useRef<string | undefined>(undefined)
  const openaiPreviewAbortRef = useRef<AbortController | null>(null)
  const openaiPreviewSeqRef = useRef(0)
  const localVoiceScanAbortRef = useRef<AbortController | null>(null)
  const localVoiceScanSeqRef = useRef(0)
  const apiKeyInputRef = useRef<HTMLInputElement | null>(null)
  const [refreshingVoiceId, setRefreshingVoiceId] = useState('')

  const stopOpenaiPreviewPlayback = (): void => {
    const audio = openaiPreviewAudioRef.current
    if (audio !== null) {
      audio.pause()
      audio.src = ''
      openaiPreviewAudioRef.current = null
    }
    revokeObjectUrlRef(openaiPreviewUrlRef)
  }

  const connectionMessage = (code: unknown, targetProvider?: VoiceProviderKind): string | undefined =>
    localizeConnectionError(props.t, code, targetProvider ?? providerSettingsRef.current?.provider ?? draftRef.current.provider)

  const formatSettingsError = (error: unknown, targetProvider?: VoiceProviderKind): string => {
    if (error instanceof ProviderSettingsError) {
      const diagnostic = connectionMessage(error.code, targetProvider)
      if (diagnostic !== undefined) return diagnostic
      const statusFallback = formatMessage(props.t, 'settings.connection.requestFailed', { status: error.status })
      if (error.message.length > 0) return formatFriendlyLiveError(error.message, statusFallback)
      return statusFallback
    }
    if (error instanceof InvalidSettingsResponseError) return props.t('settings.connection.invalidResponse')
    if (error instanceof SettingsTimeoutError) return props.t('settings.connection.timeout')
    return formatFriendlyLiveError(error, props.t('error.friendly.unknown'))
  }

  const formatLoadError = (error: unknown): string => {
    if (error instanceof ProviderSettingsError || error instanceof InvalidSettingsResponseError || error instanceof SettingsTimeoutError) {
      return formatSettingsError(error)
    }
    return props.t('settings.connection.loadFailed')
  }

  const updateDraftFields = (
    patch: Partial<ConnectionDraft>,
    options?: { readonly dirty?: boolean; readonly clearPreviewBadge?: boolean },
  ): void => {
    const next = { ...draftRef.current, ...patch }
    if (options?.dirty !== false) {
      for (const key of Object.keys(patch) as (keyof ConnectionDraft)[]) {
        dirtyFieldsRef.current.add(key)
      }
    }
    draftRef.current = next
    setDraft(next)
    if (options?.clearPreviewBadge === true) setOpenaiPreviewBadge('')
  }

  const clearSensitiveDrafts = (clearVoiceName = true): void => {
    apiKeyRef.current = ''
    openaiApiKeyRef.current = ''
    setApiKey('')
    setOpenaiApiKey('')
    if (clearVoiceName) {
      dirtyFieldsRef.current.delete('voiceName')
      updateDraftFields({ voiceName: '' }, { dirty: false })
    }
  }

  const syncFromSettings = (
    settings: LiveProviderSettings,
    options?: { preservePendingVoiceDrafts?: boolean; preserveDirtyConnectionDrafts?: boolean },
  ): void => {
    const preserveDirty = options?.preserveDirtyConnectionDrafts === true
    const nextDraft = { ...draftRef.current }
    const mergeField = <K extends keyof Omit<ConnectionDraft, 'voiceName'>>(key: K, value: ConnectionDraft[K]): void => {
      if (!preserveDirty || !dirtyFieldsRef.current.has(key)) {
        nextDraft[key] = value
        dirtyFieldsRef.current.delete(key)
      }
    }
    mergeField('provider', settings.provider)
    mergeField('region', inferRegion(settings))
    mergeField('baseUrl', settings.baseUrl)
    mergeField('workspaceId', settings.workspaceId)
    mergeField('openaiBaseUrl', settings.openaiBaseUrl ?? '')
    mergeField('openaiAsrModel', settings.openaiAsrModel ?? DEFAULT_OPENAI_ASR_MODEL)
    mergeField('openaiTtsModel', settings.openaiTtsModel ?? DEFAULT_OPENAI_TTS_MODEL)
    mergeField('openaiTtsVoice', settings.openaiTtsVoice ?? DEFAULT_OPENAI_TTS_VOICE)
    draftRef.current = nextDraft
    setDraft(nextDraft)

    setTransportMode(settings.transportMode ?? DEFAULT_LIVE_TRANSPORT)
    const nextStatuses = readTtsReviewCache(settings)
    ttsStatusesRef.current = nextStatuses
    setTtsStatuses(nextStatuses)
    const nextTts = settings.ttsVoiceId ?? ''
    ttsVoiceIdRef.current = nextTts
    setTtsVoiceId(nextTts)
    const nextRate = typeof settings.speechRate === 'number' && Number.isFinite(settings.speechRate)
      ? settings.speechRate
      : 1
    speechRateRef.current = nextRate
    setSpeechRate(nextRate)
    voiceIdRef.current = settings.voiceId
    setVoiceId(settings.voiceId)
    customVoiceIdRef.current = settings.customVoiceId
    const savedCustom = settings.customVoices ?? []
    const nextCustom = options?.preservePendingVoiceDrafts === true
      ? mergeCustomVoiceDrafts(savedCustom, customVoicesRef.current)
      : savedCustom
    customVoicesRef.current = nextCustom
    setCustomVoices(nextCustom)
  }

  const settingsResource = useAbortableResource<LiveProviderSettings | undefined>(
    signal => providerSettingsRequest(undefined, signal),
    [],
    {
      immediate: true,
      onSuccess: (settings) => {
        if (settings === undefined) return
        providerSettingsRef.current = settings
        dirtyFieldsRef.current.clear()
        syncFromSettings(settings)
        clearSensitiveDrafts()
      },
    },
  )
  const providerSettings = settingsResource.data
  providerSettingsRef.current = providerSettings
  const initialLoading = settingsResource.loading
  const loadError = providerSettings === undefined && settingsResource.error !== null
    ? formatLoadError(settingsResource.error)
    : ''

  const setProviderSettings = (next: LiveProviderSettings): void => {
    providerSettingsRef.current = next
    settingsResource.setData(next)
  }

  useEffect(() => {
    const abort = new AbortController()
    unmountAbortRef.current = abort
    return () => {
      abort.abort()
      if (unmountAbortRef.current === abort) unmountAbortRef.current = null
      openaiPreviewAbortRef.current?.abort()
      openaiPreviewAbortRef.current = null
      localVoiceScanAbortRef.current?.abort()
      localVoiceScanAbortRef.current = null
      stopOpenaiPreviewPlayback()
      designAudioRef.current?.pause()
    }
  }, [])

  const applySettings = (
    settings: LiveProviderSettings,
    options?: { preservePendingVoiceDrafts?: boolean; preserveDirtyConnectionDrafts?: boolean },
  ): void => {
    setProviderSettings(settings)
    syncFromSettings(settings, options)
    if (options?.preserveDirtyConnectionDrafts !== true) clearSensitiveDrafts()
  }

  const enqueueCustomVoiceOp = <T,>(run: () => Promise<T>): Promise<T> => {
    pendingVoiceOpsRef.current += 1
    const runGuarded = async (): Promise<T> => {
      try {
        return await run()
      } finally {
        pendingVoiceOpsRef.current = Math.max(0, pendingVoiceOpsRef.current - 1)
      }
    }
    const queued = customVoiceQueueRef.current.then(runGuarded, runGuarded)
    customVoiceQueueRef.current = queued.then(() => undefined, () => undefined)
    return queued
  }

  const persist = async (input: ConnectionDraft & {
    readonly transportMode: TransportMode
    readonly trimmedKey: string
    readonly trimmedOpenaiKey: string
  }): Promise<LiveProviderSettings> => {
    const clearSubmittedDirty = (keys: readonly (keyof ConnectionDraft)[]): void => {
      for (const key of keys) {
        if (draftRef.current[key] === input[key]) dirtyFieldsRef.current.delete(key)
      }
    }
    if (input.provider === 'openai-compatible') {
      const saved = await providerSettingsRequest({
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai-compatible',
          openaiBaseUrl: input.openaiBaseUrl.trim(),
          openaiAsrModel: input.openaiAsrModel.trim() || DEFAULT_OPENAI_ASR_MODEL,
          openaiTtsModel: input.openaiTtsModel.trim() || DEFAULT_OPENAI_TTS_MODEL,
          openaiTtsVoice: input.openaiTtsVoice.trim() || DEFAULT_OPENAI_TTS_VOICE,
          ...(input.trimmedOpenaiKey.length > 0 ? { openaiApiKey: input.trimmedOpenaiKey } : {}),
        }),
      }, unmountAbortRef.current?.signal)
      clearSubmittedDirty(OPENAI_SUBMITTED_KEYS)
      if (openaiApiKeyRef.current.trim() === input.trimmedOpenaiKey) {
        openaiApiKeyRef.current = ''
        setOpenaiApiKey('')
      }
      applySettings(saved, {
        preservePendingVoiceDrafts: pendingVoiceOpsRef.current > 1,
        preserveDirtyConnectionDrafts: true,
      })
      return saved
    }
    const persistedVoices = providerSettingsRef.current?.customVoices
    const latestCustomVoices = persistedVoices === undefined
      ? customVoicesRef.current
      : mergeCustomVoiceDrafts(persistedVoices, customVoicesRef.current)
    const saved = await providerSettingsRequest({
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'aliyun',
        region: input.region,
        workspaceId: input.workspaceId,
        transportMode: input.transportMode,
        voiceId: voiceIdRef.current,
        customVoiceId: customVoiceIdRef.current,
        customVoices: latestCustomVoices,
        voiceName: input.voiceName,
        ...(input.baseUrl !== providerSettingsRef.current?.baseUrl ? { baseUrl: input.baseUrl } : {}),
        ...(input.trimmedKey.length > 0 ? { apiKey: input.trimmedKey } : {}),
      }),
    }, unmountAbortRef.current?.signal)
    if (input.trimmedKey.length > 0) {
      ttsStatusesRef.current = {}
      writeTtsReviewCache(saved, {})
    }
    clearSubmittedDirty(ALIYUN_SUBMITTED_KEYS)
    const workspaceMismatch = input.workspaceId.trim() !== '' && saved.workspaceId !== input.workspaceId.trim()
    if (workspaceMismatch) dirtyFieldsRef.current.add('workspaceId')
    if (draftRef.current.voiceName === input.voiceName) {
      dirtyFieldsRef.current.delete('voiceName')
      updateDraftFields({ voiceName: '' }, { dirty: false })
    }
    if (apiKeyRef.current.trim() === input.trimmedKey) {
      apiKeyRef.current = ''
      setApiKey('')
    }
    applySettings(saved, {
      preservePendingVoiceDrafts: pendingVoiceOpsRef.current > 1,
      preserveDirtyConnectionDrafts: true,
    })
    if (workspaceMismatch) throw new Error(props.t('settings.connection.workspaceMismatch'))
    return saved
  }

  const onSaveProvider = async (): Promise<void> => {
    if (providerSettingsRef.current === undefined) return
    const signal = unmountAbortRef.current?.signal
    const snapshot = {
      ...draft,
      transportMode,
      trimmedKey: apiKey.trim(),
      trimmedOpenaiKey: openaiApiKey.trim(),
    }
    setSavingProvider(true)
    setProviderNotice('')
    setProviderError('')
    try {
      const saved = await enqueueCustomVoiceOp(() => persist(snapshot))
      if (signal?.aborted) return
      const inherited = snapshot.provider === 'aliyun' && !snapshot.workspaceId.trim() && saved.workspaceId !== ''
      setProviderNotice(props.t(inherited ? 'settings.connection.workspaceInherited' : 'settings.connection.saved'))
    } catch (error) {
      if (signal?.aborted) return
      if (error instanceof ProviderSettingsError && error.keyUpdated) {
        applyPartialCredentialError(error, snapshot.provider)
      } else if (error instanceof ProviderSettingsError && error.keyUpdateUnknown) {
        setProviderError(props.t('settings.tts.keyUnknown'))
      } else {
        setProviderError(formatSettingsError(error, snapshot.provider))
      }
    } finally {
      if (!signal?.aborted) setSavingProvider(false)
    }
  }

  const applyPartialCredentialError = (error: ProviderSettingsError, fallbackProvider: VoiceProviderKind): void => {
    const current = providerSettingsRef.current
    if (current === undefined) {
      setProviderError(props.t('settings.tts.keyPartial'))
      return
    }
    const { aliyun, openai } = error.keyChanges
    const hasExplicit = aliyun !== undefined || openai !== undefined
    let nextSettings = current
    if (openai === 'deleted') {
      openaiApiKeyRef.current = ''
      setOpenaiApiKey('')
      nextSettings = { ...nextSettings, openaiHasKey: false, openaiKeyHint: '' }
    } else if (openai === 'stored' || (!hasExplicit && fallbackProvider === 'openai-compatible')) {
      openaiApiKeyRef.current = ''
      setOpenaiApiKey('')
      nextSettings = { ...nextSettings, openaiHasKey: true }
    }
    if (aliyun === 'stored' || (!hasExplicit && fallbackProvider !== 'openai-compatible')) {
      apiKeyRef.current = ''
      setApiKey('')
      nextSettings = { ...nextSettings, hasKey: true, aliyunHasKey: true }
    }
    setProviderSettings(nextSettings)
    setProviderError(props.t('settings.tts.keyPartial'))
  }

  const onClearOpenaiApiKey = async (): Promise<void> => {
    if (providerSettingsRef.current === undefined) return
    const signal = unmountAbortRef.current?.signal
    setSavingProvider(true)
    setProviderNotice('')
    setProviderError('')
    try {
      const saved = await enqueueCustomVoiceOp(() => providerSettingsRequest({
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clearOpenaiApiKey: true }),
      }, signal))
      if (signal?.aborted) return
      openaiApiKeyRef.current = ''
      setOpenaiApiKey('')
      applySettings(saved, {
        preservePendingVoiceDrafts: pendingVoiceOpsRef.current > 1,
        preserveDirtyConnectionDrafts: true,
      })
      setProviderNotice(props.t('settings.openai.keyCleared'))
      setOpenaiPreviewBadge('')
    } catch (error) {
      if (signal?.aborted) return
      if (error instanceof ProviderSettingsError && error.keyUpdated) {
        applyPartialCredentialError(error, 'openai-compatible')
      } else if (error instanceof ProviderSettingsError && error.keyUpdateUnknown) {
        setProviderError(props.t('settings.tts.keyUnknown'))
      } else {
        setProviderError(formatSettingsError(error, 'openai-compatible'))
      }
    } finally {
      if (!signal?.aborted) setSavingProvider(false)
    }
  }

  const beginScopedRequest = (
    seqRef: { current: number },
    abortRef: { current: AbortController | null },
  ) => {
    const unmountSignal = unmountAbortRef.current?.signal
    const seq = ++seqRef.current
    abortRef.current?.abort()
    const requestAbort = new AbortController()
    abortRef.current = requestAbort
    const isStale = (): boolean => Boolean(unmountSignal?.aborted)
      || requestAbort.signal.aborted
      || seq !== seqRef.current
    return { unmountSignal, seq, requestAbort, isStale }
  }

  const releaseActivePreviewIfMatching = (previewAudio: HTMLAudioElement, objectUrl: string): void => {
    if (openaiPreviewAudioRef.current !== previewAudio) return
    openaiPreviewAudioRef.current = null
    if (openaiPreviewUrlRef.current === objectUrl) revokeObjectUrlRef(openaiPreviewUrlRef)
  }

  const onTestOpenaiPreview = async (): Promise<void> => {
    if (providerSettingsRef.current === undefined) return
    const { unmountSignal, seq, requestAbort, isStale } = beginScopedRequest(openaiPreviewSeqRef, openaiPreviewAbortRef)
    stopOpenaiPreviewPlayback()
    setTestingOpenaiPreview(true)
    setOpenaiPreviewBadge('')
    setProviderNotice('')
    setProviderError('')
    const currentDraft = draftRef.current
    const draftApiKey = openaiApiKeyRef.current.trim()
    const startedAt = performance.now()
    try {
      const response = await fetchWithTimeout(LIVE_VOICES_PREVIEW_ROUTE, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai-compatible',
          baseUrl: currentDraft.openaiBaseUrl.trim(),
          ttsModel: currentDraft.openaiTtsModel.trim() || DEFAULT_OPENAI_TTS_MODEL,
          ttsVoice: currentDraft.openaiTtsVoice.trim() || DEFAULT_OPENAI_TTS_VOICE,
          ...(draftApiKey.length > 0 ? { apiKey: draftApiKey } : {}),
        }),
        signal: requestAbort.signal,
      }, OPENAI_PREVIEW_CLIENT_TIMEOUT_MS, unmountSignal)
      if (isStale()) return
      if (!response.ok) {
        const parsed = parseJsonRecord(await response.text())
        if (isStale()) return
        const errorCode = typeof parsed?.code === 'string'
          ? parsed.code
          : typeof parsed?.error === 'string'
            ? parsed.error
            : undefined
        setProviderError(errorCode === 'PREVIEW_TIMEOUT'
          ? props.t('settings.openai.testPreviewTimeout')
          : (connectionMessage(errorCode, 'openai-compatible') ?? props.t('settings.openai.testPreviewFailed')))
        return
      }
      const latencyHeader = response.headers.get('x-avenlo-voice-latency-ms')
      const parsedLatency = latencyHeader !== null && latencyHeader.trim().length > 0 ? Number(latencyHeader) : Number.NaN
      const latencyMs = Number.isFinite(parsedLatency) && parsedLatency >= 0
        ? Math.round(parsedLatency)
        : Math.max(0, Math.round(performance.now() - startedAt))
      const blob = await response.blob()
      if (isStale()) return
      revokeObjectUrlRef(openaiPreviewUrlRef)
      const objectUrl = URL.createObjectURL(blob)
      openaiPreviewUrlRef.current = objectUrl
      let playbackBlocked = false
      let audio: HTMLAudioElement | null = null
      if (typeof Audio === 'function') {
        const previewAudio = new Audio(objectUrl)
        audio = previewAudio
        openaiPreviewAudioRef.current = previewAudio
        previewAudio.addEventListener('ended', () => {
          releaseActivePreviewIfMatching(previewAudio, objectUrl)
        }, { once: true })
        try {
          await previewAudio.play()
        } catch (error) {
          logAudioFallback('OpenAI voice preview playback blocked', error)
          playbackBlocked = true
          releaseActivePreviewIfMatching(previewAudio, objectUrl)
        }
      }
      if (isStale()) {
        if (audio !== null && openaiPreviewAudioRef.current === audio) {
          stopOpenaiPreviewPlayback()
        } else {
          if (audio !== null) {
            audio.pause()
            audio.src = ''
          }
          if (openaiPreviewUrlRef.current === objectUrl) revokeObjectUrlRef(openaiPreviewUrlRef)
          else URL.revokeObjectURL(objectUrl)
        }
        return
      }
      setOpenaiPreviewBadge(formatMessage(
        props.t,
        playbackBlocked ? 'settings.openai.testPreviewPlaybackBlocked' : 'settings.openai.testPreviewOk',
        { ms: latencyMs },
      ))
    } catch (error) {
      if (isStale()) return
      setProviderError(
        error instanceof SettingsTimeoutError
          ? props.t('settings.openai.testPreviewTimeout')
          : props.t('settings.openai.testPreviewFailed'),
      )
    } finally {
      if (openaiPreviewAbortRef.current === requestAbort) openaiPreviewAbortRef.current = null
      if (!unmountSignal?.aborted && seq === openaiPreviewSeqRef.current) setTestingOpenaiPreview(false)
    }
  }

  const onScanLocalVoice = async (): Promise<void> => {
    const { unmountSignal, seq, requestAbort, isStale } = beginScopedRequest(localVoiceScanSeqRef, localVoiceScanAbortRef)
    setScanningLocalVoice(true)
    setLocalVoiceScanError('')
    try {
      const discoveryUrl = includeOnnxPresets ? `${LIVE_LOCAL_DISCOVERY_ROUTE}?includeOnnx=1` : LIVE_LOCAL_DISCOVERY_ROUTE
      const response = await fetchWithTimeout(discoveryUrl, { method: 'GET', cache: 'no-store', signal: requestAbort.signal },
        LOCAL_VOICE_DISCOVERY_CLIENT_TIMEOUT_MS, unmountSignal)
      if (isStale()) return
      const parsed = parseJsonRecord(await response.text())
      if (isStale()) return
      const candidates = response.ok ? parseLocalVoiceCandidates(parsed) : undefined
      if (candidates === undefined) {
        setLocalVoiceScanError(props.t('settings.openai.scanFailed'))
        setLocalVoiceScanDone(true)
        return
      }
      setLocalVoiceCandidates(candidates)
      setLocalVoiceScanDone(true)
    } catch (error) {
      if (isStale()) return
      setLocalVoiceScanError(
        error instanceof SettingsTimeoutError
          ? props.t('settings.connection.timeout')
          : props.t('settings.openai.scanFailed'),
      )
      setLocalVoiceScanDone(true)
    } finally {
      if (localVoiceScanAbortRef.current === requestAbort) localVoiceScanAbortRef.current = null
      if (!unmountSignal?.aborted && seq === localVoiceScanSeqRef.current) setScanningLocalVoice(false)
    }
  }

  const onApplyLocalVoiceCandidate = (candidate: LocalVoiceDiscoveryCandidate): void => {
    updateDraftFields(resolveLocalVoiceCandidatePatch(candidate), { clearPreviewBadge: true })
    setProviderError('')
    setProviderNotice(formatMessage(props.t, 'settings.openai.scanApplied', { label: candidate.label }))
  }

  const onProviderChange = (next: VoiceProviderKind): void => {
    openaiPreviewSeqRef.current += 1
    openaiPreviewAbortRef.current?.abort()
    openaiPreviewAbortRef.current = null
    localVoiceScanSeqRef.current += 1
    localVoiceScanAbortRef.current?.abort()
    localVoiceScanAbortRef.current = null
    setScanningLocalVoice(false)
    stopOpenaiPreviewPlayback()
    setTestingOpenaiPreview(false)
    updateDraftFields({ provider: next }, { clearPreviewBadge: true })
    setProviderError('')
    setProviderNotice('')
  }

  const onApiKeyChange = (value: string): void => {
    apiKeyRef.current = value
    setApiKey(value)
  }

  const onOpenaiApiKeyChange = (value: string): void => {
    openaiApiKeyRef.current = value
    setOpenaiApiKey(value)
    setOpenaiPreviewBadge('')
  }

  const onRegionChange = (next: string): void => {
    const nextRegion: AliyunRegion = next === 'singapore' ? 'singapore' : 'beijing'
    const currentUrl = draftRef.current.baseUrl
    const syncDefaultUrl = currentUrl === '' || currentUrl === BEIJING_BASE_URL || currentUrl === SINGAPORE_BASE_URL
    updateDraftFields({
      region: nextRegion,
      ...(syncDefaultUrl ? { baseUrl: nextRegion === 'singapore' ? SINGAPORE_BASE_URL : BEIJING_BASE_URL } : {}),
    })
  }

  const onBaseUrlChange = (value: string): void => {
    const inferred: AliyunRegion | undefined = /intl|ap-southeast-1/iu.test(value)
      ? 'singapore'
      : /cn-beijing|dashscope\.aliyuncs\.com/iu.test(value)
        ? 'beijing'
        : undefined
    updateDraftFields({
      baseUrl: value,
      ...(inferred === undefined ? {} : { region: inferred }),
    })
  }

  const commitQuickSetting = async (opts: {
    readonly seqRef: { current: number }
    readonly payload: Record<string, unknown>
    readonly applyOptimistic: () => void
    readonly rollback: () => void
    readonly setNotice: (msg: string) => void
    readonly setError: (msg: string) => void
    readonly successMsg: string
    readonly onSaved?: (saved: LiveProviderSettings) => void
  }): Promise<void> => {
    if (providerSettingsRef.current === undefined) return
    const signal = unmountAbortRef.current?.signal
    const seq = ++opts.seqRef.current
    opts.applyOptimistic()
    opts.setNotice('')
    opts.setError('')
    try {
      const saved = await providerSettingsRequest({
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(opts.payload),
      }, signal)
      if (signal?.aborted || seq !== opts.seqRef.current) return
      setProviderSettings(saved)
      opts.onSaved?.(saved)
      opts.setNotice(opts.successMsg)
    } catch (error) {
      if (signal?.aborted || seq !== opts.seqRef.current) return
      opts.rollback()
      opts.setError(formatSettingsError(error))
    }
  }

  const onSelectTransportMode = (next: TransportMode): Promise<void> => {
    const fallback = providerSettingsRef.current?.transportMode ?? transportMode
    return commitQuickSetting({
      seqRef: transportModeSeqRef,
      payload: { transportMode: next },
      applyOptimistic: () => { setTransportMode(next) },
      rollback: () => { setTransportMode(fallback) },
      setNotice: setOmniVoiceNotice,
      setError: setOmniVoiceError,
      successMsg: props.t('settings.connection.modeSaved'),
    })
  }

  const onSelectVoice = (next: string): Promise<void> => {
    const fallback = providerSettingsRef.current?.voiceId ?? voiceIdRef.current
    return commitQuickSetting({
      seqRef: voiceSelectSeqRef,
      payload: { voiceId: next },
      applyOptimistic: () => { voiceIdRef.current = next; setVoiceId(next) },
      rollback: () => { voiceIdRef.current = fallback; setVoiceId(fallback) },
      setNotice: setOmniVoiceNotice,
      setError: setOmniVoiceError,
      successMsg: props.t('settings.connection.saved'),
    })
  }

  const onSelectTtsVoice = (next: string): Promise<void> => {
    const fallback = providerSettingsRef.current?.ttsVoiceId ?? ttsVoiceIdRef.current
    return commitQuickSetting({
      seqRef: ttsSelectSeqRef,
      payload: { ttsVoiceId: next },
      applyOptimistic: () => { ttsVoiceIdRef.current = next; setTtsVoiceId(next) },
      rollback: () => { ttsVoiceIdRef.current = fallback; setTtsVoiceId(fallback) },
      setNotice: setTtsNotice,
      setError: setTtsError,
      successMsg: props.t('settings.tts.savedImmediate'),
    })
  }

  const onSelectSpeechRate = (next: number): Promise<void> => {
    if (!Number.isFinite(next)) return Promise.resolve()
    const fallback = providerSettingsRef.current?.speechRate ?? speechRateRef.current
    return commitQuickSetting({
      seqRef: speechRateSeqRef,
      payload: { speechRate: next },
      applyOptimistic: () => { speechRateRef.current = next; setSpeechRate(next) },
      rollback: () => { speechRateRef.current = fallback; setSpeechRate(fallback) },
      setNotice: setTtsNotice,
      setError: setTtsError,
      successMsg: props.t('settings.tts.speechRateSaved'),
      onSaved: (saved) => {
        const persistedRate = typeof saved.speechRate === 'number' && Number.isFinite(saved.speechRate)
          ? saved.speechRate
          : next
        speechRateRef.current = persistedRate
        setSpeechRate(persistedRate)
      },
    })
  }

  const onClearVoiceCache = async (): Promise<void> => {
    if (clearingCache) return
    const signal = unmountAbortRef.current?.signal
    setClearingCache(true)
    setTtsNotice('')
    setTtsError('')
    try {
      const response = await fetchWithTimeout(LIVE_CACHE_CLEAR_ROUTE, {
        method: 'POST',
      }, SETTINGS_HTTP_TIMEOUT_MS, signal)
      const parsed = parseJsonRecord(await response.text())
      if (signal?.aborted) return
      if (!response.ok) {
        setTtsError(props.t('settings.tts.cacheClearFailed'))
        return
      }
      const removed = typeof parsed?.removed === 'number' && Number.isFinite(parsed.removed)
        ? Math.max(0, Math.floor(parsed.removed))
        : 0
      setTtsNotice(removed > 0
        ? formatMessage(props.t, 'settings.tts.cacheCleared', { count: removed })
        : props.t('settings.tts.cacheClearEmpty'))
    } catch (error) {
      if (signal?.aborted) return
      setTtsError(
        error instanceof SettingsTimeoutError
          ? props.t('settings.connection.timeout')
          : props.t('settings.tts.cacheClearFailed'),
      )
    } finally {
      if (!signal?.aborted) setClearingCache(false)
    }
  }

  const submitVoiceEnrollment: SubmitVoiceEnrollment = async (input) => {
    if (providerSettingsRef.current === undefined) {
      return { ok: false, errorMessage: props.t('settings.connection.loadFailed') }
    }
    const signal = unmountAbortRef.current?.signal
    try {
      const response = await fetchWithTimeout(LIVE_VOICES_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input.body),
      }, VOICE_ENROLL_TIMEOUT_MS, signal)
      const parsed = parseJsonRecord(await response.text())
      if (signal?.aborted) return { ok: false, errorMessage: '' }
      if (!response.ok) {
        if (input.warnOnFailure) {
          console.warn('[avenlo-voice] voice enrollment failed')
        }
        if (input.trackRecoveryId === true && typeof parsed?.voiceId === 'string' && parsed.voiceId.length > 0) {
          return { ok: false, recoveryId: parsed.voiceId, errorMessage: props.t('settings.tts.saveFailed') }
        }
        return { ok: false, errorMessage: connectionMessage(parsed?.code) ?? input.fallbackError }
      }
      const saved = await providerSettingsRequest(undefined, signal)
      if (signal?.aborted) return { ok: false, errorMessage: '' }
      applySettings(saved, {
        preservePendingVoiceDrafts: pendingVoiceOpsRef.current > 0,
        preserveDirtyConnectionDrafts: true,
      })
      return { ok: true, settings: saved, ...(parsed === undefined ? {} : { parsed }) }
    } catch (error) {
      if (signal?.aborted) return { ok: false, errorMessage: '' }
      return {
        ok: false,
        errorMessage: error instanceof SettingsTimeoutError ? props.t('settings.connection.timeout') : input.fallbackError,
      }
    }
  }

  const onRefreshTtsVoice = async (id: string): Promise<void> => {
    if (providerSettingsRef.current === undefined || refreshingVoiceIdsRef.current.has(id)) return
    refreshingVoiceIdsRef.current.add(id)
    const signal = unmountAbortRef.current?.signal
    setRefreshingVoiceId(id)
    setTtsNotice('')
    setTtsError('')
    try {
      const response = await fetchWithTimeout(LIVE_VOICES_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ttsKind: 'status', voiceId: id }),
      }, SETTINGS_HTTP_TIMEOUT_MS, signal)
      const parsed = parseJsonRecord(await response.text())
      if (signal?.aborted) return
      const nextStatus = normalizeReviewStatus(parsed?.status)
      if (!response.ok || nextStatus === 'UNKNOWN') {
        setTtsError(connectionMessage(parsed?.code) ?? props.t('settings.tts.statusRefreshFailed'))
        return
      }
      const statuses = { ...ttsStatusesRef.current, [id]: nextStatus }
      ttsStatusesRef.current = statuses
      setTtsStatuses(statuses)
      writeTtsReviewCache(providerSettingsRef.current, statuses)
      setTtsNotice(props.t('settings.tts.statusRefreshed'))
    } catch (error) {
      if (signal?.aborted) return
      setTtsError(
        error instanceof SettingsTimeoutError
          ? props.t('settings.connection.timeout')
          : props.t('settings.tts.statusRefreshFailed'),
      )
    } finally {
      refreshingVoiceIdsRef.current.delete(id)
      if (!signal?.aborted) setRefreshingVoiceId(current => (current === id ? '' : current))
    }
  }

  const onRecoverVoiceId = (trimmed: string): Promise<{ ok: true } | { ok: false; errorMessage: string }> => {
    if (providerSettingsRef.current === undefined) {
      return Promise.resolve({ ok: false, errorMessage: props.t('settings.connection.loadFailed') })
    }
    const signal = unmountAbortRef.current?.signal
    return enqueueCustomVoiceOp(async () => {
      if (signal?.aborted) return { ok: false, errorMessage: '' }
      try {
        const base = providerSettingsRef.current?.customVoices ?? customVoicesRef.current
        const nextList: CustomVoiceEntry[] = [
          ...base.filter(item => item.id !== trimmed),
          { id: trimmed, name: trimmed, targetModel: ALIYUN_TTS_MODEL },
        ].slice(-20)
        const saved = await providerSettingsRequest({
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ customVoices: nextList }),
        }, signal)
        if (signal?.aborted) return { ok: false, errorMessage: '' }
        applySettings(saved, {
          preservePendingVoiceDrafts: pendingVoiceOpsRef.current > 1,
          preserveDirtyConnectionDrafts: true,
        })
        return { ok: true }
      } catch (error) {
        if (signal?.aborted) return { ok: false, errorMessage: '' }
        return {
          ok: false,
          errorMessage: error instanceof SettingsTimeoutError
            ? props.t('settings.connection.timeout')
            : props.t('settings.tts.registerFailed'),
        }
      }
    })
  }

  const saveCustomVoices = (kind: 'omni' | 'tts', edit: { remove: string } | { rename: string }): Promise<void> => {
    const initialSettings = providerSettingsRef.current
    if (initialSettings === undefined) return Promise.resolve()
    if ('rename' in edit) {
      const persistedName = initialSettings.customVoices?.find(voice => voice.id === edit.rename)?.name
      const draftName = customVoicesRef.current.find(voice => voice.id === edit.rename)?.name
      if (pendingVoiceOpsRef.current === 0 && persistedName === draftName) return Promise.resolve()
    }
    const targetName = 'rename' in edit
      ? customVoicesRef.current.find(voice => voice.id === edit.rename)?.name
      : undefined
    const removed = 'remove' in edit ? edit.remove : undefined
    const setError = kind === 'omni' ? setOmniVoiceError : setTtsError
    if (removed !== undefined) {
      setDeletingVoiceIds((current) => {
        const next = new Set(current)
        next.add(removed)
        return next
      })
    }

    return enqueueCustomVoiceOp(async () => {
      const signal = unmountAbortRef.current?.signal
      try {
        if (signal?.aborted) return
        const base = providerSettingsRef.current?.customVoices ?? customVoicesRef.current
        const renamedId = 'rename' in edit ? edit.rename : undefined
        if (renamedId !== undefined) {
          const currentEntry = base.find(voice => voice.id === renamedId)
          if (currentEntry === undefined || currentEntry.name === targetName) return
        }
        if (removed !== undefined && !base.some(voice => voice.id === removed)) return
        const next = renamedId !== undefined
          ? base.map(voice => voice.id === renamedId && targetName !== undefined ? { ...voice, name: targetName } : voice)
          : base.filter(voice => voice.id !== removed)
        const clearsTtsSelection = removed !== undefined && ttsVoiceIdRef.current === removed
        setError('')
        if (kind === 'tts') setTtsNotice('')
        else setOmniVoiceNotice('')
        const saved = await providerSettingsRequest({
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ customVoices: next, ...(clearsTtsSelection ? { ttsVoiceId: '' } : {}) }),
        }, signal)
        if (signal?.aborted) return
        setProviderSettings(saved)
        if (pendingVoiceOpsRef.current === 1) {
          const savedList = saved.customVoices ?? []
          const synced = savedList.map((entry) => {
            if (renamedId !== undefined && entry.id === renamedId) return entry
            const draft = customVoicesRef.current.find(item => item.id === entry.id)
            return draft !== undefined && draft.name !== entry.name ? { ...entry, name: draft.name } : entry
          })
          customVoicesRef.current = synced
          setCustomVoices(synced)
        }
        if (removed !== undefined) {
          if (clearsTtsSelection) {
            const nextTts = saved.ttsVoiceId ?? ''
            ttsVoiceIdRef.current = nextTts
            setTtsVoiceId(nextTts)
          }
          if (voiceIdRef.current === removed) {
            voiceIdRef.current = saved.voiceId
            setVoiceId(saved.voiceId)
          }
          if (customVoiceIdRef.current === removed) {
            customVoiceIdRef.current = saved.customVoiceId
          }
        }
        if (kind === 'tts') setTtsNotice(props.t(removed === undefined ? 'settings.tts.customRenamed' : 'settings.tts.customDeleted'))
        else setOmniVoiceNotice(props.t('settings.connection.saved'))
      } catch (error) {
        if (signal?.aborted) return
        if (removed === undefined && pendingVoiceOpsRef.current === 1) {
          const base = providerSettingsRef.current?.customVoices ?? customVoicesRef.current
          customVoicesRef.current = base
          setCustomVoices(base)
        }
        setError(formatSettingsError(error))
      } finally {
        if (removed !== undefined && !signal?.aborted) {
          setDeletingVoiceIds((current) => {
            const updated = new Set(current)
            updated.delete(removed)
            return updated
          })
        }
      }
    })
  }

  const renameCustomVoice = (id: string, name: string): void => {
    const next = customVoicesRef.current.map(voice => voice.id === id ? { ...voice, name } : voice)
    customVoicesRef.current = next
    setCustomVoices(next)
  }

  const ttsCustomVoices = customVoices.filter(voice => voice.targetModel === ALIYUN_TTS_MODEL)
  const omniCustomVoices = customVoices.filter(
    voice => voice.targetModel !== ALIYUN_TTS_MODEL && voice.targetModel !== LEGACY_TTS_MODEL,
  )
  const savedTtsRegion = providerSettings === undefined ? undefined : inferRegion(providerSettings)
  const defaultTtsVoice = resolveTtsVoiceInRegion(savedTtsRegion)
  const effectiveTtsVoice = resolveTtsVoiceInRegion(savedTtsRegion, ttsVoiceId)
  const selectedCustom = omniCustomVoices.find(voice => voice.id === voiceId)
  const activeIsOpenAi = providerSettings?.provider === 'openai-compatible'
  const aliyunHasKey = providerSettings === undefined
    ? false
    : (providerSettings.aliyunHasKey ?? (activeIsOpenAi ? false : providerSettings.hasKey))
  const keyState = providerSettings === undefined ? '' : aliyunHasKey
    ? props.t('settings.provider.keyConfigured') : props.t('settings.provider.keyMissing')

  const controlsDisabled = initialLoading || loadError.length > 0 || providerSettings === undefined
  const needsApiKey = providerSettings !== undefined && (activeIsOpenAi
    ? providerSettings.errorCode === 'API_KEY_REQUIRED'
    : !providerSettings.hasKey)
  const aliyunNeedsApiKey = providerSettings !== undefined && !aliyunHasKey
  const onReloadSettings = (): void => {
    settingsResource.refresh()
  }
  const focusApiKeyInput = (): void => {
    const input = apiKeyInputRef.current
    if (input !== null) {
      const reducedMotion = typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      input.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'center' })
      input.focus()
    }
  }

  const workspacePending = draft.provider === 'aliyun' && providerSettings !== undefined
    && draft.workspaceId.trim() !== providerSettings.workspaceId
  const connectionSection = (
    <LiveSettingsConnectionSection
      t={props.t}
      provider={draft.provider}
      apiKeyInputRef={apiKeyInputRef}
      loading={initialLoading}
      disabled={controlsDisabled}
      keyState={keyState}
      hasKey={aliyunHasKey}
      {...pickDefined({ keyHint: providerSettings?.keyHint, openaiKeyHint: providerSettings?.openaiKeyHint })}
      region={draft.region}
      workspaceId={draft.workspaceId}
      baseUrl={draft.baseUrl}
      apiKey={apiKey}
      openaiBaseUrl={draft.openaiBaseUrl}
      openaiAsrModel={draft.openaiAsrModel}
      openaiTtsModel={draft.openaiTtsModel}
      openaiTtsVoice={draft.openaiTtsVoice}
      openaiApiKey={openaiApiKey}
      openaiHasKey={providerSettings?.openaiHasKey === true}
      providerError={providerError}
      providerNotice={workspacePending
        ? (savingProvider || providerError ? '' : props.t('settings.connection.workspacePending'))
        : providerNotice}
      savingProvider={savingProvider}
      testingOpenaiPreview={testingOpenaiPreview}
      openaiPreviewBadge={openaiPreviewBadge}
      scanningLocalVoice={scanningLocalVoice}
      includeOnnxPresets={includeOnnxPresets}
      onIncludeOnnxPresetsChange={setIncludeOnnxPresets}
      localVoiceCandidates={localVoiceCandidates}
      localVoiceScanDone={localVoiceScanDone}
      localVoiceScanError={localVoiceScanError}
      onProviderChange={onProviderChange} onRegionChange={onRegionChange}
      onWorkspaceIdChange={(value) => {
        setProviderNotice('')
        setProviderError('')
        updateDraftFields({ workspaceId: value })
      }}
      onBaseUrlChange={onBaseUrlChange} onApiKeyChange={onApiKeyChange}
      onOpenaiBaseUrlChange={(value) => { updateDraftFields({ openaiBaseUrl: value }, { clearPreviewBadge: true }) }}
      onOpenaiAsrModelChange={(value) => { updateDraftFields({ openaiAsrModel: value }) }}
      onOpenaiTtsModelChange={(value) => { updateDraftFields({ openaiTtsModel: value }, { clearPreviewBadge: true }) }}
      onOpenaiTtsVoiceChange={(value) => { updateDraftFields({ openaiTtsVoice: value }, { clearPreviewBadge: true }) }}
      onOpenaiApiKeyChange={onOpenaiApiKeyChange}
      onScanLocalVoice={() => { void onScanLocalVoice() }}
      onApplyLocalVoiceCandidate={onApplyLocalVoiceCandidate}
      onClearOpenaiApiKey={() => { void onClearOpenaiApiKey() }}
      onTestOpenaiPreview={() => { void onTestOpenaiPreview() }}
      onSaveProvider={() => { void onSaveProvider() }}
    />
  )

  return (
    <div className={css.settingsPage}>
      <header className={css.pageHeader}>
        <h2 className={css.pageTitle}>{props.t('settings.page.title')}</h2>
        {!needsApiKey && (
          <div className={css.connectionReadiness} role="status">
            {providerSettings !== undefined ? (
              <>
                <span
                  className={css.badge}
                  data-tone={(providerSettings.ready ?? providerSettings.hasKey) ? 'success' : 'warn'}
                >
                  {props.t((providerSettings.ready ?? providerSettings.hasKey)
                    ? 'settings.connection.ready'
                    : 'settings.connection.unready')}
                </span>
                {connectionMessage(providerSettings.errorCode)}
              </>
            ) : (
              <span
                className={css.badge}
                data-tone={loadError.length > 0 ? 'error' : 'neutral'}
              >
                {props.t(loadError.length > 0 ? 'settings.connection.loadFailedBadge' : 'settings.connection.loading')}
              </span>
            )}
          </div>
        )}
      </header>

      {providerSettings === undefined && loadError.length > 0 ? (
        <section className={css.section} data-voice-card="load-error">
          <VoiceFeedback error={loadError} />
          <div className={css.actionRow}>
            <Button variant="outline" size="md" onClick={onReloadSettings}>
              {props.t('settings.connection.reload')}
            </Button>
          </div>
        </section>
      ) : (
        <>
          {providerSettings?.migrationWarning !== undefined && providerSettings.migrationWarning.length > 0 && (
            <div className={css.connectionNotice} role="status">{providerSettings.migrationWarning}</div>
          )}

          {connectionSection}

          {draft.provider !== 'openai-compatible' && (
            <>
              <LiveTtsVoiceSection
                t={props.t}
                loading={initialLoading}
                disabled={controlsDisabled}
                needsApiKey={aliyunNeedsApiKey}
                builtinWhaleTtsBound={providerSettings?.builtinWhaleTtsBound === true}
                builtinWhaleTtsState={providerSettings?.builtinWhaleTtsState}
                onJumpToConnection={focusApiKeyInput}
                defaultTtsVoice={defaultTtsVoice}
                effectiveTtsVoice={effectiveTtsVoice}
                ttsVoiceId={ttsVoiceId}
                speechRate={speechRate}
                clearingCache={clearingCache}
                ttsCustomVoices={ttsCustomVoices}
                ttsStatuses={ttsStatuses}
                refreshingVoiceId={refreshingVoiceId}
                ttsVoiceToRemove={ttsVoiceToRemove}
                deletingVoiceIds={deletingVoiceIds}
                ttsNotice={ttsNotice}
                ttsError={ttsError}
                onSelectTtsVoice={(next) => { void onSelectTtsVoice(next) }}
                onSelectSpeechRate={(next) => { void onSelectSpeechRate(next) }}
                onClearVoiceCache={() => { void onClearVoiceCache() }}
                onRefreshTtsVoice={(id) => { void onRefreshTtsVoice(id) }}
                onRenameCustomVoice={renameCustomVoice}
                onSaveCustomVoiceRename={(id) => { void saveCustomVoices('tts', { rename: id }) }}
                onRequestRemoveTtsVoice={setTtsVoiceToRemove}
                onCancelRemoveTtsVoice={() => { setTtsVoiceToRemove(undefined) }}
                onConfirmRemoveTtsVoice={(id) => {
                  setTtsVoiceToRemove(undefined)
                  void saveCustomVoices('tts', { remove: id })
                }}
                studioDrawer={(
                  <LiveTtsStudioDrawer
                    t={props.t}
                    voiceName={draft.voiceName}
                    designAudioRef={designAudioRef}
                    onVoiceNameChange={(value) => { updateDraftFields({ voiceName: value }) }}
                    getUnmountSignal={() => unmountAbortRef.current?.signal}
                    onSubmitEnrollment={submitVoiceEnrollment}
                    onRecoverVoiceId={onRecoverVoiceId}
                  />
                )}
              />

              <LiveOmniVoiceSection
                needsApiKey={aliyunNeedsApiKey}
                t={props.t}
                loading={initialLoading}
                transportMode={transportMode}
                disabled={controlsDisabled}
                voiceId={voiceId}
                omniCustomVoices={omniCustomVoices}
                omniVoiceNotice={omniVoiceNotice}
                omniVoiceError={omniVoiceError}
                omniVoiceToRemove={omniVoiceToRemove}
                deletingVoiceIds={deletingVoiceIds}
                onSelectVoice={(next) => { void onSelectVoice(next) }}
                onRenameCustomVoice={renameCustomVoice}
                onSaveCustomVoiceRename={(id) => { void saveCustomVoices('omni', { rename: id }) }}
                onRequestRemoveCustomVoice={setOmniVoiceToRemove}
                onCancelRemoveCustomVoice={() => { setOmniVoiceToRemove(undefined) }}
                onConfirmRemoveCustomVoice={(id) => {
                  setOmniVoiceToRemove(undefined)
                  void saveCustomVoices('omni', { remove: id })
                }}
                transportControl={(
                  <LiveTransportModeControl
                    t={props.t}
                    transportMode={transportMode}
                    disabled={controlsDisabled}
                    onSelectTransportMode={(next) => { void onSelectTransportMode(next) }}
                  />
                )}
                cloneDrawer={(
                  <LiveOmniCloneDrawer
                    t={props.t}
                    selectedCustom={selectedCustom}
                    getUnmountSignal={() => unmountAbortRef.current?.signal}
                    onSubmitEnrollment={submitVoiceEnrollment}
                  />
                )}
              />
            </>
          )}
        </>
      )}
    </div>
  )
}
