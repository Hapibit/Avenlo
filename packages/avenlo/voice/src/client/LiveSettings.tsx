import { useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import {
  DEFAULT_LIVE_TRANSPORT,
  DEFAULT_OPENAI_ASR_MODEL,
  DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_TTS_VOICE,
  isLiveConnectionCode,
  type VoiceProviderKind,
} from '../kinds.js'
import {
  LIVE_CACHE_CLEAR_ROUTE,
  LIVE_LOCAL_DISCOVERY_ROUTE,
  LIVE_VOICES_PREVIEW_ROUTE,
  LIVE_VOICES_ROUTE,
} from '../ids.js'
import { resolveTtsVoiceInRegion } from '../aliyun/voices-catalog.js'
import {
  ALIYUN_TTS_MODEL,
  BEIJING_BASE_URL,
  errorText,
  fetchWithTimeout,
  formatMessage,
  inferRegion,
  InvalidSettingsResponseError,
  LEGACY_TTS_MODEL,
  LiveSettingsConnectionSection,
  LiveTransportModeControl,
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
  writeTtsReviewCache,
  type AliyunRegion,
  type CustomVoiceEntry,
  type LiveProviderSettings,
  type LocalVoiceDiscoveryCandidate,
  type TransportMode,
  type TtsReviewStatus,
} from './LiveSettingsConnectionSection.js'
import { LiveMicrophoneTester } from './LiveMicrophoneTester.js'
import { LiveOmniVoiceSection, LiveTtsVoiceSection } from './LiveVoiceCatalogSection.js'
import {
  LiveOmniCloneDrawer,
  LiveTtsStudioDrawer,
  type SubmitVoiceEnrollment,
} from './LiveVoiceCloneDrawer.js'
import css from './LiveSettings.module.css'

export type LiveVoiceSettingsProps =
  PropsRuntime<'settings.section'>
  & PropsLocale<'liveVoice'>

const OPENAI_PREVIEW_CLIENT_TIMEOUT_MS = 18_000
const LOCAL_VOICE_DISCOVERY_CLIENT_TIMEOUT_MS = 10_000

/**
 * 语音通话与碎碎念播报统一设置页。
 * @param props - 设置槽位注入的本地化字典与运行时控制句柄。
 * @returns 语音与播报设置视图树。
 */
export function LiveVoiceSettings(props: LiveVoiceSettingsProps) {
  const [providerSettings, setProviderSettings] = useState<LiveProviderSettings | undefined>()
  const [initialLoading, setInitialLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [provider, setProvider] = useState<VoiceProviderKind>('aliyun')
  const [region, setRegion] = useState<AliyunRegion>('beijing')
  const [transportMode, setTransportMode] = useState<TransportMode>(DEFAULT_LIVE_TRANSPORT)
  const [ttsVoiceId, setTtsVoiceId] = useState('')
  const [speechRate, setSpeechRate] = useState(1)
  const [clearingCache, setClearingCache] = useState(false)
  const [voiceId, setVoiceId] = useState('')
  const [customVoices, setCustomVoices] = useState<CustomVoiceEntry[]>([])
  const [ttsStatuses, setTtsStatuses] = useState<Record<string, TtsReviewStatus>>({})
  const [baseUrl, setBaseUrl] = useState('')
  const [workspaceId, setWorkspaceId] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [openaiBaseUrl, setOpenaiBaseUrl] = useState('')
  const [openaiAsrModel, setOpenaiAsrModel] = useState(DEFAULT_OPENAI_ASR_MODEL)
  const [openaiTtsModel, setOpenaiTtsModel] = useState(DEFAULT_OPENAI_TTS_MODEL)
  const [openaiTtsVoice, setOpenaiTtsVoice] = useState(DEFAULT_OPENAI_TTS_VOICE)
  const [openaiApiKey, setOpenaiApiKey] = useState('')
  const [voiceName, setVoiceName] = useState('')
  const [providerNotice, setProviderNotice] = useState('')
  const [providerError, setProviderError] = useState('')
  const [savingProvider, setSavingProvider] = useState(false)
  const [testingOpenaiPreview, setTestingOpenaiPreview] = useState(false)
  const [openaiPreviewBadge, setOpenaiPreviewBadge] = useState('')
  const [scanningLocalVoice, setScanningLocalVoice] = useState(false)
  const [localVoiceCandidates, setLocalVoiceCandidates] = useState<readonly LocalVoiceDiscoveryCandidate[]>([])
  const [localVoiceScanDone, setLocalVoiceScanDone] = useState(false)
  const [localVoiceScanError, setLocalVoiceScanError] = useState('')

  const providerRef = useRef<VoiceProviderKind>(provider)
  const regionRef = useRef<AliyunRegion>(region)
  const baseUrlRef = useRef(baseUrl)
  const workspaceIdRef = useRef(workspaceId)
  const apiKeyRef = useRef(apiKey)
  const openaiBaseUrlRef = useRef(openaiBaseUrl)
  const openaiAsrModelRef = useRef(openaiAsrModel)
  const openaiTtsModelRef = useRef(openaiTtsModel)
  const openaiTtsVoiceRef = useRef(openaiTtsVoice)
  const openaiApiKeyRef = useRef(openaiApiKey)
  const voiceNameRef = useRef(voiceName)
  providerRef.current = provider
  regionRef.current = region
  baseUrlRef.current = baseUrl
  workspaceIdRef.current = workspaceId
  apiKeyRef.current = apiKey
  openaiBaseUrlRef.current = openaiBaseUrl
  openaiAsrModelRef.current = openaiAsrModel
  openaiTtsModelRef.current = openaiTtsModel
  openaiTtsVoiceRef.current = openaiTtsVoice
  openaiApiKeyRef.current = openaiApiKey
  voiceNameRef.current = voiceName

  const dirtyConnectionRef = useRef({
    provider: false,
    region: false,
    workspaceId: false,
    baseUrl: false,
    openaiBaseUrl: false,
    openaiAsrModel: false,
    openaiTtsModel: false,
    openaiTtsVoice: false,
    voiceName: false,
  })
  const loadSeqRef = useRef(0)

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

  const connectionMessage = (code: unknown, targetProvider?: VoiceProviderKind): string | undefined => {
    if (!isLiveConnectionCode(code)) return undefined
    const effectiveProvider = targetProvider ?? providerSettingsRef.current?.provider ?? providerRef.current
    if (effectiveProvider === 'openai-compatible') {
      if (code === 'API_KEY_REQUIRED') return props.t('settings.openai.errorApiKeyRequired')
      if (code === 'INVALID_BASE_URL') return props.t('settings.openai.errorInvalidBaseUrl')
      if (code === 'API_KEY_INVALID') return props.t('settings.openai.errorApiKeyInvalid')
    }
    return props.t(`connection.error.${code}`)
  }

  const formatSettingsError = (error: unknown, targetProvider?: VoiceProviderKind): string => {
    if (error instanceof ProviderSettingsError) {
      const diagnostic = connectionMessage(error.code, targetProvider)
      if (diagnostic !== undefined) return diagnostic
      if (error.message.length > 0) return error.message
      return formatMessage(props.t, 'settings.connection.requestFailed', { status: error.status })
    }
    if (error instanceof InvalidSettingsResponseError) {
      return props.t('settings.connection.invalidResponse')
    }
    if (error instanceof SettingsTimeoutError) {
      return props.t('settings.connection.timeout')
    }
    return errorText(error)
  }

  const formatLoadError = (error: unknown): string => {
    if (error instanceof ProviderSettingsError) {
      const diagnostic = connectionMessage(error.code)
      if (diagnostic !== undefined) return diagnostic
      if (error.message.length > 0) return error.message
      return formatMessage(props.t, 'settings.connection.requestFailed', { status: error.status })
    }
    if (error instanceof InvalidSettingsResponseError || error instanceof SettingsTimeoutError) {
      return formatSettingsError(error)
    }
    return props.t('settings.connection.loadFailed')
  }

  const syncFromSettings = (
    settings: LiveProviderSettings,
    options?: { preservePendingVoiceDrafts?: boolean; preserveDirtyConnectionDrafts?: boolean },
  ): void => {
    const preserveDirty = options?.preserveDirtyConnectionDrafts === true
    providerSettingsRef.current = settings
    setProviderSettings(settings)
    if (!preserveDirty || !dirtyConnectionRef.current.provider) {
      providerRef.current = settings.provider
      setProvider(settings.provider)
      dirtyConnectionRef.current.provider = false
    }
    if (!preserveDirty || !dirtyConnectionRef.current.region) {
      const nextRegion = inferRegion(settings)
      regionRef.current = nextRegion
      setRegion(nextRegion)
      dirtyConnectionRef.current.region = false
    }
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
    if (!preserveDirty || !dirtyConnectionRef.current.baseUrl) {
      baseUrlRef.current = settings.baseUrl
      setBaseUrl(settings.baseUrl)
      dirtyConnectionRef.current.baseUrl = false
    }
    if (!preserveDirty || !dirtyConnectionRef.current.workspaceId) {
      workspaceIdRef.current = settings.workspaceId
      setWorkspaceId(settings.workspaceId)
      dirtyConnectionRef.current.workspaceId = false
    }
    if (!preserveDirty || !dirtyConnectionRef.current.openaiBaseUrl) {
      const nextOpenaiUrl = settings.openaiBaseUrl ?? ''
      openaiBaseUrlRef.current = nextOpenaiUrl
      setOpenaiBaseUrl(nextOpenaiUrl)
      dirtyConnectionRef.current.openaiBaseUrl = false
    }
    if (!preserveDirty || !dirtyConnectionRef.current.openaiAsrModel) {
      const nextAsrModel = settings.openaiAsrModel ?? DEFAULT_OPENAI_ASR_MODEL
      openaiAsrModelRef.current = nextAsrModel
      setOpenaiAsrModel(nextAsrModel)
      dirtyConnectionRef.current.openaiAsrModel = false
    }
    if (!preserveDirty || !dirtyConnectionRef.current.openaiTtsModel) {
      const nextTtsModel = settings.openaiTtsModel ?? DEFAULT_OPENAI_TTS_MODEL
      openaiTtsModelRef.current = nextTtsModel
      setOpenaiTtsModel(nextTtsModel)
      dirtyConnectionRef.current.openaiTtsModel = false
    }
    if (!preserveDirty || !dirtyConnectionRef.current.openaiTtsVoice) {
      const nextTtsVoice = settings.openaiTtsVoice ?? DEFAULT_OPENAI_TTS_VOICE
      openaiTtsVoiceRef.current = nextTtsVoice
      setOpenaiTtsVoice(nextTtsVoice)
      dirtyConnectionRef.current.openaiTtsVoice = false
    }
  }

  const mountHandlersRef = useRef({ syncFromSettings, formatSettingsError, formatLoadError })
  mountHandlersRef.current = { syncFromSettings, formatSettingsError, formatLoadError }

  const loadInitialSettings = (signal: AbortSignal | undefined): void => {
    const seq = ++loadSeqRef.current
    setInitialLoading(true)
    setLoadError('')
    void providerSettingsRequest(undefined, signal).then((settings) => {
      if (signal?.aborted || seq !== loadSeqRef.current) return
      dirtyConnectionRef.current = {
        provider: false,
        region: false,
        workspaceId: false,
        baseUrl: false,
        openaiBaseUrl: false,
        openaiAsrModel: false,
        openaiTtsModel: false,
        openaiTtsVoice: false,
        voiceName: false,
      }
      mountHandlersRef.current.syncFromSettings(settings)
      voiceNameRef.current = ''
      apiKeyRef.current = ''
      openaiApiKeyRef.current = ''
      setVoiceName('')
      setApiKey('')
      setOpenaiApiKey('')
      setInitialLoading(false)
    }).catch((error: unknown) => {
      if (signal?.aborted || seq !== loadSeqRef.current) return
      setInitialLoading(false)
      setLoadError(mountHandlersRef.current.formatLoadError(error))
    })
  }
  const loadInitialSettingsRef = useRef(loadInitialSettings)
  loadInitialSettingsRef.current = loadInitialSettings

  useEffect(() => {
    const abort = new AbortController()
    unmountAbortRef.current = abort
    loadInitialSettingsRef.current(abort.signal)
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
    syncFromSettings(settings, options)
    if (options?.preserveDirtyConnectionDrafts !== true) {
      dirtyConnectionRef.current.voiceName = false
      voiceNameRef.current = ''
      apiKeyRef.current = ''
      openaiApiKeyRef.current = ''
      setVoiceName('')
      setApiKey('')
      setOpenaiApiKey('')
    }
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

  const persist = async (input: {
    readonly provider: VoiceProviderKind
    readonly region: AliyunRegion
    readonly workspaceId: string
    readonly transportMode: TransportMode
    readonly baseUrl: string
    readonly trimmedKey: string
    readonly openaiBaseUrl: string
    readonly openaiAsrModel: string
    readonly openaiTtsModel: string
    readonly openaiTtsVoice: string
    readonly trimmedOpenaiKey: string
    readonly voiceName: string
  }): Promise<LiveProviderSettings> => {
    if (input.provider === 'openai-compatible') {
      const normalizedBaseUrl = input.openaiBaseUrl.trim()
      const normalizedAsrModel = input.openaiAsrModel.trim() || DEFAULT_OPENAI_ASR_MODEL
      const normalizedTtsModel = input.openaiTtsModel.trim() || DEFAULT_OPENAI_TTS_MODEL
      const normalizedTtsVoice = input.openaiTtsVoice.trim() || DEFAULT_OPENAI_TTS_VOICE
      const saved = await providerSettingsRequest({
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai-compatible',
          openaiBaseUrl: normalizedBaseUrl,
          openaiAsrModel: normalizedAsrModel,
          openaiTtsModel: normalizedTtsModel,
          openaiTtsVoice: normalizedTtsVoice,
          ...(input.trimmedOpenaiKey.length > 0 ? { openaiApiKey: input.trimmedOpenaiKey } : {}),
        }),
      }, unmountAbortRef.current?.signal)
      if (providerRef.current === input.provider) dirtyConnectionRef.current.provider = false
      if (openaiBaseUrlRef.current === input.openaiBaseUrl) dirtyConnectionRef.current.openaiBaseUrl = false
      if (openaiAsrModelRef.current === input.openaiAsrModel) dirtyConnectionRef.current.openaiAsrModel = false
      if (openaiTtsModelRef.current === input.openaiTtsModel) dirtyConnectionRef.current.openaiTtsModel = false
      if (openaiTtsVoiceRef.current === input.openaiTtsVoice) dirtyConnectionRef.current.openaiTtsVoice = false
      if (openaiApiKeyRef.current.trim() === input.trimmedOpenaiKey) {
        openaiApiKeyRef.current = ''
        setOpenaiApiKey('')
      }
      syncFromSettings(saved, {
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
    if (providerRef.current === input.provider) dirtyConnectionRef.current.provider = false
    if (regionRef.current === input.region) dirtyConnectionRef.current.region = false
    if (workspaceIdRef.current === input.workspaceId) dirtyConnectionRef.current.workspaceId = false
    if (baseUrlRef.current === input.baseUrl) dirtyConnectionRef.current.baseUrl = false
    if (voiceNameRef.current === input.voiceName) {
      dirtyConnectionRef.current.voiceName = false
      voiceNameRef.current = ''
      setVoiceName('')
    }
    if (apiKeyRef.current.trim() === input.trimmedKey) {
      apiKeyRef.current = ''
      setApiKey('')
    }
    syncFromSettings(saved, {
      preservePendingVoiceDrafts: pendingVoiceOpsRef.current > 1,
      preserveDirtyConnectionDrafts: true,
    })
    return saved
  }

  const onSaveProvider = async (): Promise<void> => {
    if (providerSettingsRef.current === undefined) return
    const signal = unmountAbortRef.current?.signal
    const snapshot = {
      provider,
      region,
      workspaceId,
      transportMode,
      baseUrl,
      trimmedKey: apiKey.trim(),
      openaiBaseUrl,
      openaiAsrModel,
      openaiTtsModel,
      openaiTtsVoice,
      trimmedOpenaiKey: openaiApiKey.trim(),
      voiceName,
    }
    setSavingProvider(true)
    setProviderNotice('')
    setProviderError('')
    try {
      await enqueueCustomVoiceOp(() => persist(snapshot))
      if (signal?.aborted) return
      setProviderNotice(props.t('settings.connection.saved'))
    } catch (error) {
      if (signal?.aborted) return
      if (error instanceof ProviderSettingsError && error.keyUpdated) {
        if (snapshot.provider === 'openai-compatible') {
          openaiApiKeyRef.current = ''
          setOpenaiApiKey('')
          setProviderSettings((current) => {
            const next = current === undefined ? current : { ...current, openaiHasKey: true }
            providerSettingsRef.current = next
            return next
          })
        } else {
          apiKeyRef.current = ''
          setApiKey('')
          setProviderSettings((current) => {
            const next = current === undefined ? current : { ...current, hasKey: true, aliyunHasKey: true }
            providerSettingsRef.current = next
            return next
          })
        }
        setProviderError(props.t('settings.tts.keyPartial'))
      } else if (error instanceof ProviderSettingsError && error.keyUpdateUnknown) {
        setProviderError(props.t('settings.tts.keyUnknown'))
      } else {
        setProviderError(formatSettingsError(error, snapshot.provider))
      }
    } finally {
      if (!signal?.aborted) setSavingProvider(false)
    }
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
      syncFromSettings(saved, {
        preservePendingVoiceDrafts: pendingVoiceOpsRef.current > 1,
        preserveDirtyConnectionDrafts: true,
      })
      setProviderNotice(props.t('settings.openai.keyCleared'))
      setOpenaiPreviewBadge('')
    } catch (error) {
      if (signal?.aborted) return
      setProviderError(formatSettingsError(error, 'openai-compatible'))
    } finally {
      if (!signal?.aborted) setSavingProvider(false)
    }
  }

  const onTestOpenaiPreview = async (): Promise<void> => {
    if (providerSettingsRef.current === undefined) return
    const unmountSignal = unmountAbortRef.current?.signal
    const seq = ++openaiPreviewSeqRef.current
    openaiPreviewAbortRef.current?.abort()
    const requestAbort = new AbortController()
    openaiPreviewAbortRef.current = requestAbort
    const isStale = (): boolean => Boolean(unmountSignal?.aborted)
      || requestAbort.signal.aborted
      || seq !== openaiPreviewSeqRef.current
    stopOpenaiPreviewPlayback()
    setTestingOpenaiPreview(true)
    setOpenaiPreviewBadge('')
    setProviderNotice('')
    setProviderError('')
    const draftBaseUrl = openaiBaseUrlRef.current.trim()
    const draftTtsModel = openaiTtsModelRef.current.trim() || DEFAULT_OPENAI_TTS_MODEL
    const draftTtsVoice = openaiTtsVoiceRef.current.trim() || DEFAULT_OPENAI_TTS_VOICE
    const draftApiKey = openaiApiKeyRef.current.trim()
    const startedAt = performance.now()
    try {
      const response = await fetchWithTimeout(LIVE_VOICES_PREVIEW_ROUTE, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai-compatible',
          baseUrl: draftBaseUrl,
          ttsModel: draftTtsModel,
          ttsVoice: draftTtsVoice,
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
        if (errorCode === 'PREVIEW_TIMEOUT') {
          setProviderError(props.t('settings.openai.testPreviewTimeout'))
          return
        }
        setProviderError(connectionMessage(errorCode, 'openai-compatible') ?? props.t('settings.openai.testPreviewFailed'))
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
          if (openaiPreviewAudioRef.current === previewAudio) {
            openaiPreviewAudioRef.current = null
            if (openaiPreviewUrlRef.current === objectUrl) {
              revokeObjectUrlRef(openaiPreviewUrlRef)
            }
          }
        }, { once: true })
        try {
          await previewAudio.play()
        } catch {
          playbackBlocked = true
          if (openaiPreviewAudioRef.current === previewAudio) {
            openaiPreviewAudioRef.current = null
            if (openaiPreviewUrlRef.current === objectUrl) {
              revokeObjectUrlRef(openaiPreviewUrlRef)
            }
          }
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
          if (openaiPreviewUrlRef.current === objectUrl) {
            revokeObjectUrlRef(openaiPreviewUrlRef)
          } else {
            URL.revokeObjectURL(objectUrl)
          }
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
      if (!unmountSignal?.aborted && seq === openaiPreviewSeqRef.current) {
        setTestingOpenaiPreview(false)
      }
    }
  }

  const onScanLocalVoice = async (): Promise<void> => {
    const unmountSignal = unmountAbortRef.current?.signal
    const seq = ++localVoiceScanSeqRef.current
    localVoiceScanAbortRef.current?.abort()
    const requestAbort = new AbortController()
    localVoiceScanAbortRef.current = requestAbort
    const isStale = (): boolean => Boolean(unmountSignal?.aborted)
      || requestAbort.signal.aborted
      || seq !== localVoiceScanSeqRef.current
    setScanningLocalVoice(true)
    setLocalVoiceScanError('')
    try {
      const response = await fetchWithTimeout(LIVE_LOCAL_DISCOVERY_ROUTE, {
        method: 'GET',
        cache: 'no-store',
        signal: requestAbort.signal,
      }, LOCAL_VOICE_DISCOVERY_CLIENT_TIMEOUT_MS, unmountSignal)
      if (isStale()) return
      const parsed = parseJsonRecord(await response.text())
      if (isStale()) return
      if (!response.ok) {
        setLocalVoiceScanError(props.t('settings.openai.scanFailed'))
        setLocalVoiceScanDone(true)
        return
      }
      const candidates = parseLocalVoiceCandidates(parsed)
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
      if (!unmountSignal?.aborted && seq === localVoiceScanSeqRef.current) {
        setScanningLocalVoice(false)
      }
    }
  }

  const onApplyLocalVoiceCandidate = (candidate: LocalVoiceDiscoveryCandidate): void => {
    dirtyConnectionRef.current.openaiBaseUrl = true
    openaiBaseUrlRef.current = candidate.baseUrl
    setOpenaiBaseUrl(candidate.baseUrl)
    const nextAsr = candidate.recommendedAsrModel ?? candidate.asrModels.at(0)
    if (nextAsr !== undefined && nextAsr.length > 0) {
      dirtyConnectionRef.current.openaiAsrModel = true
      openaiAsrModelRef.current = nextAsr
      setOpenaiAsrModel(nextAsr)
    }
    const nextTts = candidate.recommendedTtsModel ?? candidate.ttsModels.at(0)
    if (nextTts !== undefined && nextTts.length > 0) {
      dirtyConnectionRef.current.openaiTtsModel = true
      openaiTtsModelRef.current = nextTts
      setOpenaiTtsModel(nextTts)
    }
    setOpenaiPreviewBadge('')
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
    setOpenaiPreviewBadge('')
    dirtyConnectionRef.current.provider = true
    providerRef.current = next
    setProvider(next)
    setProviderError('')
    setProviderNotice('')
  }

  const onOpenaiBaseUrlChange = (value: string): void => {
    dirtyConnectionRef.current.openaiBaseUrl = true
    openaiBaseUrlRef.current = value
    setOpenaiBaseUrl(value)
    setOpenaiPreviewBadge('')
  }

  const onOpenaiAsrModelChange = (value: string): void => {
    dirtyConnectionRef.current.openaiAsrModel = true
    openaiAsrModelRef.current = value
    setOpenaiAsrModel(value)
  }

  const onOpenaiTtsModelChange = (value: string): void => {
    dirtyConnectionRef.current.openaiTtsModel = true
    openaiTtsModelRef.current = value
    setOpenaiTtsModel(value)
    setOpenaiPreviewBadge('')
  }

  const onOpenaiTtsVoiceChange = (value: string): void => {
    dirtyConnectionRef.current.openaiTtsVoice = true
    openaiTtsVoiceRef.current = value
    setOpenaiTtsVoice(value)
    setOpenaiPreviewBadge('')
  }

  const onOpenaiApiKeyChange = (value: string): void => {
    openaiApiKeyRef.current = value
    setOpenaiApiKey(value)
    setOpenaiPreviewBadge('')
  }

  const onRegionChange = (next: string): void => {
    const nextRegion: AliyunRegion = next === 'singapore' ? 'singapore' : 'beijing'
    dirtyConnectionRef.current.region = true
    regionRef.current = nextRegion
    setRegion(nextRegion)
    if (baseUrlRef.current === '' || baseUrlRef.current === BEIJING_BASE_URL || baseUrlRef.current === SINGAPORE_BASE_URL) {
      const nextUrl = nextRegion === 'singapore' ? SINGAPORE_BASE_URL : BEIJING_BASE_URL
      dirtyConnectionRef.current.baseUrl = true
      baseUrlRef.current = nextUrl
      setBaseUrl(nextUrl)
    }
  }

  const onBaseUrlChange = (value: string): void => {
    dirtyConnectionRef.current.baseUrl = true
    baseUrlRef.current = value
    setBaseUrl(value)
    if (/intl|ap-southeast-1/iu.test(value)) {
      dirtyConnectionRef.current.region = true
      regionRef.current = 'singapore'
      setRegion('singapore')
    } else if (/cn-beijing|dashscope\.aliyuncs\.com/iu.test(value)) {
      dirtyConnectionRef.current.region = true
      regionRef.current = 'beijing'
      setRegion('beijing')
    }
  }

  const onWorkspaceIdChange = (value: string): void => {
    dirtyConnectionRef.current.workspaceId = true
    workspaceIdRef.current = value
    setWorkspaceId(value)
  }

  const onApiKeyChange = (value: string): void => {
    apiKeyRef.current = value
    setApiKey(value)
  }

  const onVoiceNameChange = (value: string): void => {
    dirtyConnectionRef.current.voiceName = true
    voiceNameRef.current = value
    setVoiceName(value)
  }

  const onSelectTransportMode = async (next: TransportMode): Promise<void> => {
    const currentSettings = providerSettingsRef.current
    if (currentSettings === undefined) return
    const signal = unmountAbortRef.current?.signal
    const seq = ++transportModeSeqRef.current
    const fallback = currentSettings.transportMode ?? transportMode
    setTransportMode(next)
    setOmniVoiceNotice('')
    setOmniVoiceError('')
    try {
      const saved = await providerSettingsRequest({
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ transportMode: next }),
      }, signal)
      if (signal?.aborted || seq !== transportModeSeqRef.current) return
      providerSettingsRef.current = saved
      setProviderSettings(saved)
      setOmniVoiceNotice(props.t('settings.connection.saved'))
    } catch (error) {
      if (signal?.aborted || seq !== transportModeSeqRef.current) return
      setTransportMode(fallback)
      setOmniVoiceError(formatSettingsError(error))
    }
  }

  const onSelectVoice = async (next: string): Promise<void> => {
    const currentSettings = providerSettingsRef.current
    if (currentSettings === undefined) return
    const signal = unmountAbortRef.current?.signal
    const seq = ++voiceSelectSeqRef.current
    const fallback = currentSettings.voiceId
    voiceIdRef.current = next
    setVoiceId(next)
    setOmniVoiceNotice('')
    setOmniVoiceError('')
    try {
      const saved = await providerSettingsRequest({
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ voiceId: next }),
      }, signal)
      if (signal?.aborted || seq !== voiceSelectSeqRef.current) return
      providerSettingsRef.current = saved
      setProviderSettings(saved)
      setOmniVoiceNotice(props.t('settings.connection.saved'))
    } catch (error) {
      if (signal?.aborted || seq !== voiceSelectSeqRef.current) return
      voiceIdRef.current = fallback
      setVoiceId(fallback)
      setOmniVoiceError(formatSettingsError(error))
    }
  }

  const onSelectTtsVoice = async (next: string): Promise<void> => {
    const currentSettings = providerSettingsRef.current
    if (currentSettings === undefined) return
    const signal = unmountAbortRef.current?.signal
    const seq = ++ttsSelectSeqRef.current
    const fallback = currentSettings.ttsVoiceId ?? ttsVoiceIdRef.current
    ttsVoiceIdRef.current = next
    setTtsVoiceId(next)
    setTtsNotice('')
    setTtsError('')
    try {
      const saved = await providerSettingsRequest({
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ttsVoiceId: next }),
      }, signal)
      if (signal?.aborted || seq !== ttsSelectSeqRef.current) return
      providerSettingsRef.current = saved
      setProviderSettings(saved)
      setTtsNotice(props.t('settings.tts.savedImmediate'))
    } catch (error) {
      if (signal?.aborted || seq !== ttsSelectSeqRef.current) return
      ttsVoiceIdRef.current = fallback
      setTtsVoiceId(fallback)
      setTtsError(formatSettingsError(error))
    }
  }

  const onSelectSpeechRate = async (next: number): Promise<void> => {
    const currentSettings = providerSettingsRef.current
    if (currentSettings === undefined || !Number.isFinite(next)) return
    const signal = unmountAbortRef.current?.signal
    const seq = ++speechRateSeqRef.current
    const fallback = currentSettings.speechRate ?? speechRateRef.current
    speechRateRef.current = next
    setSpeechRate(next)
    setTtsNotice('')
    setTtsError('')
    try {
      const saved = await providerSettingsRequest({
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ speechRate: next }),
      }, signal)
      if (signal?.aborted || seq !== speechRateSeqRef.current) return
      providerSettingsRef.current = saved
      setProviderSettings(saved)
      const persistedRate = typeof saved.speechRate === 'number' && Number.isFinite(saved.speechRate)
        ? saved.speechRate
        : next
      speechRateRef.current = persistedRate
      setSpeechRate(persistedRate)
      setTtsNotice(props.t('settings.tts.speechRateSaved'))
    } catch (error) {
      if (signal?.aborted || seq !== speechRateSeqRef.current) return
      speechRateRef.current = fallback
      setSpeechRate(fallback)
      setTtsError(formatSettingsError(error))
    }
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
        providerSettingsRef.current = saved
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
    loadInitialSettingsRef.current(unmountAbortRef.current?.signal)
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

  return (
    <div className={css.settingsPage}>
      <header className={css.pageHeader}>
        <h2 className={css.pageTitle}>{props.t('settings.page.title')}</h2>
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
              {needsApiKey && (
                <button type="button" className={css.quickConnectBtn} onClick={focusApiKeyInput}>
                  {props.t('settings.connection.goConfigure')}
                </button>
              )}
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
      </header>

      {providerSettings === undefined && loadError.length > 0 ? (
        <section className={css.section} data-voice-card="load-error">
          <div className={css.formError} role="alert">{loadError}</div>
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

          {provider !== 'openai-compatible' && (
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
                    voiceName={voiceName}
                    designAudioRef={designAudioRef}
                    onVoiceNameChange={onVoiceNameChange}
                    getUnmountSignal={() => unmountAbortRef.current?.signal}
                    onSubmitEnrollment={submitVoiceEnrollment}
                    onRecoverVoiceId={onRecoverVoiceId}
                  />
                )}
              />

              <LiveOmniVoiceSection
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

          <LiveSettingsConnectionSection
            t={props.t}
            provider={provider}
            apiKeyInputRef={apiKeyInputRef}
            loading={initialLoading}
            disabled={controlsDisabled}
            keyState={keyState}
            hasKey={aliyunHasKey}
            {...(providerSettings?.keyHint === undefined ? {} : { keyHint: providerSettings.keyHint })}
            region={region}
            workspaceId={workspaceId}
            baseUrl={baseUrl}
            apiKey={apiKey}
            openaiBaseUrl={openaiBaseUrl}
            openaiAsrModel={openaiAsrModel}
            openaiTtsModel={openaiTtsModel}
            openaiTtsVoice={openaiTtsVoice}
            openaiApiKey={openaiApiKey}
            openaiHasKey={providerSettings?.openaiHasKey === true}
            {...(providerSettings?.openaiKeyHint === undefined ? {} : { openaiKeyHint: providerSettings.openaiKeyHint })}
            providerError={providerError}
            providerNotice={providerNotice}
            savingProvider={savingProvider}
            testingOpenaiPreview={testingOpenaiPreview}
            openaiPreviewBadge={openaiPreviewBadge}
            scanningLocalVoice={scanningLocalVoice}
            localVoiceCandidates={localVoiceCandidates}
            localVoiceScanDone={localVoiceScanDone}
            localVoiceScanError={localVoiceScanError}
            onProviderChange={onProviderChange}
            onRegionChange={onRegionChange}
            onWorkspaceIdChange={onWorkspaceIdChange}
            onBaseUrlChange={onBaseUrlChange}
            onApiKeyChange={onApiKeyChange}
            onOpenaiBaseUrlChange={onOpenaiBaseUrlChange}
            onOpenaiAsrModelChange={onOpenaiAsrModelChange}
            onOpenaiTtsModelChange={onOpenaiTtsModelChange}
            onOpenaiTtsVoiceChange={onOpenaiTtsVoiceChange}
            onOpenaiApiKeyChange={onOpenaiApiKeyChange}
            onScanLocalVoice={() => { void onScanLocalVoice() }}
            onApplyLocalVoiceCandidate={onApplyLocalVoiceCandidate}
            onClearOpenaiApiKey={() => { void onClearOpenaiApiKey() }}
            onTestOpenaiPreview={() => { void onTestOpenaiPreview() }}
            onSaveProvider={() => { void onSaveProvider() }}
          />

          <LiveMicrophoneTester t={props.t} />
        </>
      )}
    </div>
  )
}

function mergeCustomVoiceDrafts(
  saved: readonly CustomVoiceEntry[],
  drafts: readonly CustomVoiceEntry[],
): CustomVoiceEntry[] {
  return saved.map((entry) => {
    const draft = drafts.find(item => item.id === entry.id)
    return draft !== undefined && draft.name !== entry.name ? { ...entry, name: draft.name } : entry
  })
}
