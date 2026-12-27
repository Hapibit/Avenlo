import type React from 'react'
import { useCallback, useEffect, useId, useMemo, useReducer, useRef, useState } from 'react'
import { Button, Checkbox, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { HomeCard, HomeChoices, HomeField } from '../HomeCard.tsx'
import { TextField } from '../LifestyleFields.tsx'
import lifeCss from '../LifestylePanels.module.css'
import homeCss from '../MemoryEntry.module.css'
import { PANIC_HIDE_PET_EVENT, PANIC_TOGGLE_EVENT, PANIC_TOGGLE_RESULT_SYMBOL } from '../PanicSwitch.tsx'
import {
  createQqTranslator,
  formatQqNotice,
  resolveQqLocale,
  translateQqErrorCode,
} from './locales.ts'
import { createQqGatewayTranslator } from './locales/gateway.ts'
import { createQqChatTranslator } from './qq-chat-locales.ts'
import type { QqCompanionPaneProps, QqDeliveryTarget } from './qq-contract.ts'
export type { QqCompanionPaneProps } from './qq-contract.ts'
import {
  isPromiseLikeBoolean,
  readEventSilenceTarget,
  resolveSurfControlsView,
} from './qq-pane-helpers.ts'
import {
  buildSaveRequest,
  computeSettingsFormPhase,
  createInitialQqUiState,
  loadQqWorkspaceSnapshot,
  reduceQqUiState,
  type QqSettingsDraft,
} from './qq-ui-controller.ts'
import { QqAgentWorkSection } from './QqAgentWorkSection.tsx'
import { QqBehaviorSection } from './QqBehaviorSection.tsx'
import { QqChatPanel } from './QqChatPanel.tsx'
import qqCss from './QqCompanionPane.module.css'
import { OwnerQqCallout, QqSubTabs, type QqSubTabItem } from './QqGatewayParts.tsx'
import { QqLedgerPanel } from './QqLedgerPanel.tsx'
import { NapcatAdvancedControls, QqLoginCard } from './QqLoginCard.tsx'
import { QqProactiveSection } from './QqProactiveSection.tsx'
import { QqStickersPanel } from './QqStickersPanel.tsx'
import { QqVoiceSection } from './QqVoiceSection.tsx'
import { useQqLoginSession } from './use-qq-login.ts'

const DELIVERY_TARGETS: readonly QqDeliveryTarget[] = ['desktop_pet', 'qq_owner_dm', 'silent']
const VOICE_ERROR_KEYS: ReadonlySet<string> = new Set([
  'voiceReplyMode',
  'ttsBackend',
  'ttsVoiceId',
  'ttsSpeechRate',
  'ttsApiKey',
])
const ADVANCED_GATEWAY_ERROR_KEYS: ReadonlySet<string> = new Set(['wsUrl', 'botQq', 'oneBotToken'])
const PROACTIVE_ERROR_KEYS: ReadonlySet<string> = new Set([
  'proactiveMinIntervalMinutes',
  'proactiveQuietHours',
  'proactiveThreshold',
  'proactiveRate',
])
const AGENT_WORK_ERROR_KEYS: ReadonlySet<string> = new Set([
  'ownerAgentMode',
  'ownerAgentSessionId',
])
const PANIC_RECONCILE_DELAY_MS = 180
const OWNER_AGENT_POLL_MS = 3000

/**
 * Render the Companion Lifestyle QQ sub-tab managing QQ QR login, preferences, voice, stickers, and activity ledger.
 * @param props - Optional `avenloQq` Remote bridge, tab visibility flag, and sibling translated tab copy for locale sync.
 * @returns QQ Companion workbench element.
 */
export function QqCompanionPane(props: QqCompanionPaneProps): React.JSX.Element {
  const { remote, active = true, sampleTabLabel } = props
  const locale = resolveQqLocale(sampleTabLabel)
  const t = useMemo(() => createQqTranslator(locale), [locale])
  const gatewayCopy = useMemo(() => createQqGatewayTranslator(locale), [locale])
  const chatT = useMemo(() => createQqChatTranslator(locale), [locale])
  const [state, dispatch] = useReducer(reduceQqUiState, undefined, createInitialQqUiState)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [auditioning, setAuditioning] = useState(false)
  const [triggeringSurfPlatform, setTriggeringSurfPlatform] = useState<'auto' | 'bilibili' | 'douyin' | null>(null)
  const [refreshingLedger, setRefreshingLedger] = useState(false)
  const [reloadingBaseline, setReloadingBaseline] = useState(false)
  const [busyStickerIds, setBusyStickerIds] = useState<ReadonlySet<string>>(() => new Set())
  const [busyScopeKeys, setBusyScopeKeys] = useState<ReadonlySet<string>>(() => new Set())

  const navId = useId()
  const deliveryHeadingId = useId()
  const stickerReqSeq = useRef(0)
  const auditionReqSeq = useRef(0)
  const overviewSyncSeq = useRef(0)
  const ledgerRefreshSeq = useRef(0)
  const activePanicToggleRef = useRef<number | null>(null)
  const savingRef = useRef(false)
  const pollingOverviewRef = useRef(false)
  const auditionInflightRef = useRef(false)
  const triggeringSurfRef = useRef(false)
  const refreshingLedgerRef = useRef(false)
  const reloadingBaselineRef = useRef(false)
  const busyStickerIdsRef = useRef<Set<string>>(new Set())
  const busyScopeKeysRef = useRef<Set<string>>(new Set())
  const prevHasAdvancedErrorsRef = useRef(false)
  const mountedRef = useRef(true)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const ownerQqInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    if (!active || state.subTab !== 'gateway' || !state.auditionAudioBase64) {
      audioRef.current?.pause()
    }
  }, [active, state.subTab, state.auditionAudioBase64])

  const loadWorkspace = useCallback((): (() => void) => {
    let cancelled = false
    const seq = ++overviewSyncSeq.current
    dispatch({ type: 'LOAD_START' })
    void loadQqWorkspaceSnapshot(remote).then(
      (action) => {
        if (cancelled || !mountedRef.current) return
        if (seq !== overviewSyncSeq.current) {
          if (action.type === 'LOAD_SUCCESS') dispatch({ ...action, preserveOverview: true })
          return
        }
        dispatch(action)
      },
      (err: unknown) => {
        if (!cancelled && mountedRef.current && seq === overviewSyncSeq.current) {
          const reason = err instanceof Error && err.message.trim() ? err.message : 'qq.err.load_failed'
          dispatch({ type: 'LOAD_UNAVAILABLE', reason })
        }
      },
    )
    return () => { cancelled = true }
  }, [remote])

  useEffect(() => {
    if (!active) return
    return loadWorkspace()
  }, [active, loadWorkspace])

  const handleRetryLoad = useCallback((): void => {
    loadWorkspace()
  }, [loadWorkspace])

  useEffect(() => {
    if (!active || !remote || typeof window === 'undefined') return
    let reconcileTimer: number | null = null
    const clearReconcileTimer = (): void => {
      if (reconcileTimer !== null) {
        window.clearTimeout(reconcileTimer)
        reconcileTimer = null
      }
    }
    const readSettledOverview = (seq: number, expectedMuted: boolean | undefined, allowFollowUp: boolean): void => {
      void remote.getOverview()
        .then((res) => {
          if (!mountedRef.current || seq !== overviewSyncSeq.current || !res.ok) return
          const mismatched = expectedMuted !== undefined && res.value.silentLatchActive !== expectedMuted
          if (mismatched && allowFollowUp) {
            clearReconcileTimer()
            reconcileTimer = window.setTimeout(() => {
              reconcileTimer = null
              if (!mountedRef.current || seq !== overviewSyncSeq.current) return
              readSettledOverview(seq, expectedMuted, false)
            }, PANIC_RECONCILE_DELAY_MS)
            return
          }
          dispatch({ type: 'SYNC_HOST_OVERVIEW', overview: res.value })
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err)
          console.warn('[ui-avenlo-memory] qq silence overview refresh failed:', msg)
        })
    }
    const refreshFromExternalSilence = (event: Event): void => {
      if (event.type === PANIC_HIDE_PET_EVENT && activePanicToggleRef.current !== null) {
        return
      }
      clearReconcileTimer()
      const seq = ++overviewSyncSeq.current
      const isPanicToggle = event.type === PANIC_TOGGLE_EVENT
      if (isPanicToggle) activePanicToggleRef.current = seq
      const expectedMuted = readEventSilenceTarget(event)
      if (expectedMuted !== undefined) {
        dispatch({ type: 'SYNC_OPTIMISTIC_SILENT', muted: expectedMuted })
      }
      const isStaleSync = (curSeq: number): boolean => !mountedRef.current || curSeq !== overviewSyncSeq.current
      const awaitToggleAndSync = async (): Promise<void> => {
        try {
          await Promise.resolve()
          if (isStaleSync(seq)) return
          const rawResult: unknown = Reflect.get(event, PANIC_TOGGLE_RESULT_SYMBOL)
          let effectiveExpected = expectedMuted
          if (isPromiseLikeBoolean(rawResult)) {
            try {
              const toggleOk = await rawResult
              if (!toggleOk) effectiveExpected = undefined
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err)
              console.warn('[ui-avenlo-memory] qq panic toggle wait failed:', msg)
              effectiveExpected = undefined
            }
          }
          if (isStaleSync(seq)) return
          readSettledOverview(seq, effectiveExpected, true)
        } finally {
          if (isPanicToggle && activePanicToggleRef.current === seq) {
            activePanicToggleRef.current = null
          }
        }
      }
      void awaitToggleAndSync()
    }
    window.addEventListener(PANIC_TOGGLE_EVENT, refreshFromExternalSilence)
    window.addEventListener(PANIC_HIDE_PET_EVENT, refreshFromExternalSilence)
    return () => {
      activePanicToggleRef.current = null
      clearReconcileTimer()
      window.removeEventListener(PANIC_TOGGLE_EVENT, refreshFromExternalSilence)
      window.removeEventListener(PANIC_HIDE_PET_EVENT, refreshFromExternalSilence)
    }
  }, [remote, active])

  const dispatchRpcError = useCallback((res: {
    readonly code: string
    readonly message: string
    readonly fieldErrors?: Record<string, string> | undefined
  }): void => {
    dispatch({
      type: 'SAVE_ERROR',
      codeOrDetail: res.message || res.code,
      ...(res.fieldErrors !== undefined ? { fieldErrors: res.fieldErrors } : {}),
    })
  }, [])

  const dispatchCatchError = useCallback((err: unknown): void => {
    if (!mountedRef.current) return
    dispatch({ type: 'SAVE_ERROR', codeOrDetail: err instanceof Error ? err.message : 'qq.err.transport' })
  }, [])

  const syncOverviewAfterLogin = useCallback((): void => {
    if (!remote) return
    const seq = ++overviewSyncSeq.current
    void remote.getOverview()
      .then((res) => {
        if (!mountedRef.current || seq !== overviewSyncSeq.current) return
        if (res.ok) dispatch({ type: 'SYNC_HOST_OVERVIEW', overview: res.value })
        else dispatchRpcError(res)
      })
      .catch((err: unknown) => {
        if (seq === overviewSyncSeq.current) dispatchCatchError(err)
      })
  }, [remote, dispatchRpcError, dispatchCatchError])

  const pollOverview = useCallback((): void => {
    if (!remote || savingRef.current || pollingOverviewRef.current || activePanicToggleRef.current !== null) return
    pollingOverviewRef.current = true
    const seq = ++overviewSyncSeq.current
    void remote.getOverview()
      .then((res) => {
        if (!mountedRef.current || seq !== overviewSyncSeq.current) return
        if (res.ok) dispatch({ type: 'SYNC_HOST_OVERVIEW', overview: res.value })
        else console.warn('[ui-avenlo-memory] qq overview poll failed:', res.message || res.code)
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        console.warn('[ui-avenlo-memory] qq overview poll error:', msg)
      })
      .finally(() => {
        pollingOverviewRef.current = false
      })
  }, [remote])

  const focusOwnerQqInput = useCallback((): void => {
    const input = ownerQqInputRef.current
    if (!input) return
    if (typeof input.scrollIntoView === 'function') {
      input.scrollIntoView({ block: 'center', behavior: 'smooth' })
    }
    input.focus()
  }, [])

  const refreshLedger = useCallback((): void => {
    if (!remote || refreshingLedgerRef.current) return
    refreshingLedgerRef.current = true
    setRefreshingLedger(true)
    const seq = ++ledgerRefreshSeq.current
    const ovSeq = ++overviewSyncSeq.current
    void Promise.all([remote.listSurfAndSocialLedger(), remote.getOverview()])
      .then(([ledgerRes, ovRes]) => {
        if (!mountedRef.current || seq !== ledgerRefreshSeq.current) return
        if (ledgerRes.ok) {
          dispatch({
            type: 'SYNC_LEDGER',
            surfItems: ledgerRes.value.surfItems,
            peerProfiles: ledgerRes.value.peerProfiles,
            ...(ovRes.ok && ovSeq === overviewSyncSeq.current ? { overview: ovRes.value } : {}),
          })
        } else {
          dispatchRpcError(ledgerRes)
        }
      })
      .catch((err: unknown) => {
        if (seq === ledgerRefreshSeq.current) dispatchCatchError(err)
      })
      .finally(() => {
        refreshingLedgerRef.current = false
        if (mountedRef.current) setRefreshingLedger(false)
      })
  }, [remote, dispatchRpcError, dispatchCatchError])

  useEffect(() => {
    if (!active || !remote || state.subTab !== 'ledger') return
    refreshLedger()
  }, [active, remote, state.subTab, refreshLedger])

  const loginSession = useQqLoginSession(remote, active, syncOverviewAfterLogin)

  const phase = computeSettingsFormPhase(state)
  const isReady = phase === 'draft' || phase === 'saved'
  const phaseLabel = phase === 'loading'
    ? t.loadingCardTitle
    : phase === 'unavailable'
      ? t.phaseUnavailable
      : phase === 'draft'
        ? t.phaseDraft
        : t.phaseSaved
  const draft = state.draft
  const ov = state.overview
  const ownerAgentRunning = ov?.ownerAgentTask?.status === 'running'

  useEffect(() => {
    if (!active || !remote || !ownerAgentRunning || typeof window === 'undefined') return
    const timerId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (savingRef.current || pollingOverviewRef.current || activePanicToggleRef.current !== null) return
      pollOverview()
    }, OWNER_AGENT_POLL_MS)
    return () => { window.clearInterval(timerId) }
  }, [active, remote, ownerAgentRunning, pollOverview])
  const {
    hasErrors, advancedErrorEntries, voiceErrorEntries,
    proactiveErrorEntries, agentWorkErrorEntries, primaryErrorEntries,
  } = useMemo(() => {
    const allEntries = Object.entries(state.fieldErrors)
    const advanced: [string, string][] = [], voice: [string, string][] = []
    const proactive: [string, string][] = [], agentWork: [string, string][] = [], primary: [string, string][] = []
    for (const entry of allEntries) {
      const [key] = entry
      if (ADVANCED_GATEWAY_ERROR_KEYS.has(key)) advanced.push(entry)
      else if (VOICE_ERROR_KEYS.has(key)) voice.push(entry)
      else if (PROACTIVE_ERROR_KEYS.has(key)) proactive.push(entry)
      else if (AGENT_WORK_ERROR_KEYS.has(key)) agentWork.push(entry)
      else primary.push(entry)
    }
    return {
      hasErrors: allEntries.length > 0, advancedErrorEntries: advanced, voiceErrorEntries: voice,
      proactiveErrorEntries: proactive, agentWorkErrorEntries: agentWork, primaryErrorEntries: primary,
    }
  }, [state.fieldErrors])
  const hasAdvancedErrors = advancedErrorEntries.length > 0 || Boolean(loginSession.advancedError)

  useEffect(() => {
    if (hasAdvancedErrors && !prevHasAdvancedErrorsRef.current) {
      setAdvancedOpen(true)
    }
    prevHasAdvancedErrorsRef.current = hasAdvancedErrors
  }, [hasAdvancedErrors])

  const noticeOut = formatQqNotice(state.notice, locale)
  const patchDraft = useCallback((patch: Partial<QqSettingsDraft>): void => {
    dispatch({ type: 'PATCH_DRAFT', patch })
  }, [])

  const saveDisabled = state.saving || phase !== 'draft' || hasErrors
  const saveDraft = useCallback((): void => {
    if (!remote || !ov || !state.baseline || !draft || hasErrors || phase !== 'draft' || state.saving || savingRef.current) {
      return
    }
    savingRef.current = true
    dispatch({ type: 'SAVE_START' })
    void remote.saveSettings(buildSaveRequest(ov.revision, state.baseline, draft))
      .then((res) => {
        if (!mountedRef.current) return
        if (res.ok) {
          overviewSyncSeq.current += 1
          dispatch({ type: 'SAVE_SUCCESS', overview: res.value })
        } else if (res.code === 'REVISION_CONFLICT') {
          dispatch({ type: 'SAVE_CONFLICT', currentRevision: res.currentRevision ?? ov.revision + 1 })
        } else {
          dispatchRpcError(res)
        }
      })
      .catch(dispatchCatchError)
      .finally(() => { savingRef.current = false })
  }, [dispatchCatchError, dispatchRpcError, draft, hasErrors, ov, phase, remote, state.baseline, state.saving])

  const reloadHostBaseline = useCallback((): void => {
    if (!remote || reloadingBaselineRef.current) return
    reloadingBaselineRef.current = true
    setReloadingBaseline(true)
    const seq = ++overviewSyncSeq.current
    void remote.getOverview()
      .then((res) => {
        if (!mountedRef.current || seq !== overviewSyncSeq.current) return
        if (res.ok) dispatch({ type: 'RELOAD_HOST_BASELINE', overview: res.value })
        else dispatchRpcError(res)
      })
      .catch((err: unknown) => {
        if (seq === overviewSyncSeq.current) dispatchCatchError(err)
      })
      .finally(() => {
        reloadingBaselineRef.current = false
        if (mountedRef.current) setReloadingBaseline(false)
      })
  }, [dispatchCatchError, dispatchRpcError, remote])

  const runAudition = useCallback((): void => {
    if (!remote || !draft || auditionInflightRef.current) return
    auditionInflightRef.current = true
    setAuditioning(true)
    const seq = ++auditionReqSeq.current
    void remote.auditionVoice({
      backend: draft.ttsBackend,
      voiceId: draft.ttsVoiceId,
      speechRate: draft.ttsSpeechRate,
    })
      .then((res) => {
        if (!mountedRef.current || seq !== auditionReqSeq.current) return
        if (res.ok) dispatch({ type: 'AUDITION_READY', audioBase64: res.value.audioBase64, durationMs: res.value.durationMs })
        else dispatchRpcError(res)
      })
      .catch((err: unknown) => {
        if (seq === auditionReqSeq.current) dispatchCatchError(err)
      })
      .finally(() => {
        auditionInflightRef.current = false
        if (mountedRef.current) setAuditioning(false)
      })
  }, [dispatchCatchError, dispatchRpcError, draft, remote])

  const runTriggerSurfNow = useCallback((platform: 'bilibili' | 'douyin' = 'bilibili'): void => {
    if (!remote || triggeringSurfRef.current) return
    triggeringSurfRef.current = true
    setTriggeringSurfPlatform(platform)
    void remote.triggerSurfNow({ platform })
      .then((res) => {
        if (!mountedRef.current) return
        if (res.ok) {
          ledgerRefreshSeq.current += 1
          dispatch({ type: 'APPLY_SURF_RESULT', result: res.value, requestedPlatform: platform })
        } else {
          dispatchRpcError(res)
        }
      })
      .catch(dispatchCatchError)
      .finally(() => {
        triggeringSurfRef.current = false
        if (mountedRef.current) setTriggeringSurfPlatform(null)
      })
  }, [dispatchCatchError, dispatchRpcError, remote])

  const saveQuickSurfSettings = useCallback((patch: { readonly surfEnabled?: boolean; readonly surfFrameCount?: number }): void => {
    if (!remote || !ov || state.saving || savingRef.current) return
    savingRef.current = true
    dispatch({ type: 'SAVE_START' })
    void remote.saveSettings({ expectedRevision: ov.revision, ...patch })
      .then((res) => {
        if (!mountedRef.current) return
        if (res.ok) {
          overviewSyncSeq.current += 1
          dispatch({ type: 'QUICK_SURF_SAVE_SUCCESS', overview: res.value })
        } else if (res.code === 'REVISION_CONFLICT') {
          dispatch({ type: 'SAVE_CONFLICT', currentRevision: res.currentRevision ?? ov.revision + 1 })
        } else {
          dispatchRpcError(res)
        }
      })
      .catch(dispatchCatchError)
      .finally(() => { savingRef.current = false })
  }, [dispatchCatchError, dispatchRpcError, ov, remote, state.saving])

  const runStickerAction = useCallback((id: string, task: () => Promise<void>): void => {
    if (busyStickerIdsRef.current.has(id)) return
    busyStickerIdsRef.current.add(id)
    setBusyStickerIds(new Set(busyStickerIdsRef.current))
    void task().finally(() => {
      busyStickerIdsRef.current.delete(id)
      if (mountedRef.current) setBusyStickerIds(new Set(busyStickerIdsRef.current))
    })
  }, [])

  const runScopeAction = useCallback((scopeKey: string, task: () => Promise<void>): void => {
    if (busyScopeKeysRef.current.has(scopeKey)) return
    busyScopeKeysRef.current.add(scopeKey)
    setBusyScopeKeys(new Set(busyScopeKeysRef.current))
    void task().finally(() => {
      busyScopeKeysRef.current.delete(scopeKey)
      if (mountedRef.current) setBusyScopeKeys(new Set(busyScopeKeysRef.current))
    })
  }, [])

  const handleSubTabChange = useCallback((subTab: typeof state.subTab) => {
    dispatch({ type: 'SET_SUBTAB', subTab })
  }, [])
  const handleNavigateToGateway = useCallback(() => {
    dispatch({ type: 'SET_SUBTAB', subTab: 'gateway' })
  }, [])
  const handleOwnerQqChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    patchDraft({ ownerQq: event.currentTarget.value })
  }, [patchDraft])
  const handleDeliveryTargetChange = useCallback((activeDeliveryTarget: QqDeliveryTarget) => {
    patchDraft({ activeDeliveryTarget })
  }, [patchDraft])
  const handleTaskUpdated = useCallback((task: NonNullable<NonNullable<typeof ov>['ownerAgentTask']>) => {
    dispatch({ type: 'SYNC_OWNER_AGENT_TASK', task })
  }, [])
  const handleProactiveStatusUpdated = useCallback((status: NonNullable<NonNullable<typeof ov>['proactiveStatus']>) => {
    dispatch({ type: 'SYNC_PROACTIVE_STATUS', status })
  }, [])
  const handleDiscardDraft = useCallback(() => { dispatch({ type: 'DISCARD_DRAFT' }) }, [])
  const handleWsUrlChange = useCallback((wsUrl: string) => { patchDraft({ wsUrl }) }, [patchDraft])
  const handleBotQqChange = useCallback((botQq: string) => { patchDraft({ botQq }) }, [patchDraft])
  const handleOneBotTokenChange = useCallback((oneBotTokenInput: string) => {
    patchDraft({ oneBotTokenInput, clearOneBotToken: false })
  }, [patchDraft])
  const handleClearOneBotTokenChange = useCallback((clearOneBotToken: boolean) => {
    patchDraft({ clearOneBotToken, ...(clearOneBotToken ? { oneBotTokenInput: '' } : {}) })
  }, [patchDraft])
  const handleSelectFilterTag = useCallback((tag: string) => {
    const seq = ++stickerReqSeq.current
    const nextFilter = { ...state.stickerFilter, tag }
    dispatch({ type: 'SET_STICKER_FILTER', patch: { tag } })
    if (remote) {
      void remote.listStickers(nextFilter)
        .then((r) => {
          if (!mountedRef.current || seq !== stickerReqSeq.current) return
          if (r.ok) dispatch({ type: 'SET_STICKERS', stickers: r.value })
          else dispatchRpcError(r)
        })
        .catch((err: unknown) => {
          if (seq === stickerReqSeq.current) dispatchCatchError(err)
        })
    }
  }, [dispatchCatchError, dispatchRpcError, remote, state.stickerFilter])
  const handleToggleStickerPin = useCallback((st: (typeof state.stickers)[number]) => {
    if (!remote) return
    runStickerAction(st.id, async () => {
      try {
        const r = await remote.updateSticker(st.id, { pinManual: !st.pinManual })
        if (!mountedRef.current) return
        if (r.ok) dispatch({ type: 'UPSERT_STICKER', sticker: r.value })
        else dispatchRpcError(r)
      } catch (err) {
        dispatchCatchError(err)
      }
    })
  }, [dispatchCatchError, dispatchRpcError, remote, runStickerAction])
  const handleToggleStickerNoRandom = useCallback((st: (typeof state.stickers)[number]) => {
    if (!remote) return
    runStickerAction(st.id, async () => {
      try {
        const r = await remote.updateSticker(st.id, { noRandom: !st.noRandom })
        if (!mountedRef.current) return
        if (r.ok) dispatch({ type: 'UPSERT_STICKER', sticker: r.value })
        else dispatchRpcError(r)
      } catch (err) {
        dispatchCatchError(err)
      }
    })
  }, [dispatchCatchError, dispatchRpcError, remote, runStickerAction])
  const handleDeleteSticker = useCallback((st: (typeof state.stickers)[number]) => {
    if (!remote) return
    runStickerAction(st.id, async () => {
      try {
        const r = await remote.deleteSticker(st.id)
        if (!mountedRef.current) return
        if (r.ok) dispatch({ type: 'REMOVE_STICKER', id: st.id })
        else dispatchRpcError(r)
      } catch (err) {
        dispatchCatchError(err)
      }
    })
  }, [dispatchCatchError, dispatchRpcError, remote, runStickerAction])
  const handleUpsertSticker = useCallback((sticker: (typeof state.stickers)[number]) => {
    dispatch({ type: 'UPSERT_STICKER', sticker })
  }, [])
  const handleUploadBatchComplete = useCallback((count: number, hiddenByFilter: boolean) => {
    dispatch({ type: 'SET_NOTICE', notice: { kind: 'sticker_uploaded', count, hiddenByFilter } })
  }, [])
  const handleToggleSurfEnabled = useCallback((surfEnabled: boolean) => {
    saveQuickSurfSettings({ surfEnabled })
  }, [saveQuickSurfSettings])
  const handleChangeSurfFrameCount = useCallback((surfFrameCount: number) => {
    saveQuickSurfSettings({ surfFrameCount })
  }, [saveQuickSurfSettings])
  const handleClearSocialScope = useCallback((scopeKey: string) => {
    if (!remote) return
    runScopeAction(scopeKey, async () => {
      try {
        const r = await remote.clearSocialScope(scopeKey)
        if (!mountedRef.current) return
        if (r.ok) {
          ledgerRefreshSeq.current += 1
          dispatch({ type: 'REMOVE_SCOPE', scopeKey })
        } else {
          dispatchRpcError(r)
        }
      } catch (err) {
        dispatchCatchError(err)
      }
    })
  }, [dispatchCatchError, dispatchRpcError, remote, runScopeAction])

  const surfControls = resolveSurfControlsView({
    surfStatus: ov?.surfStatus,
    silentLatchActive: ov?.silentLatchActive === true,
    triggering: triggeringSurfPlatform !== null,
    saving: state.saving,
    locale,
    t,
  })
  const isQqConnected = ov?.gatewayStatus === 'connected' || loginSession.snapshot?.login.isLogin === true
  const prefsLocked = !isQqConnected
  const prefsDisabled = state.saving || prefsLocked
  const showPrefsBody = isQqConnected || phase === 'draft'
  const showSaveFooter = isQqConnected || phase === 'draft'
  const showStickersTab = isQqConnected || state.stickers.length > 0
  const showLedgerTab = isQqConnected || state.peerProfiles.length > 0
  const subTabItems: readonly [QqSubTabItem, ...QqSubTabItem[]] = [
    { value: 'gateway', label: t.tabGateway, id: `${navId}-gw`, panelId: `${navId}-gw-p`, dirty: phase === 'draft' },
    { value: 'chat', label: chatT.tabChat, id: `${navId}-ch`, panelId: `${navId}-ch-p` },
    ...(showStickersTab
      ? [{ value: 'stickers' as const, label: t.tabStickers(state.stickers.length), id: `${navId}-st`, panelId: `${navId}-st-p` }]
      : []),
    ...(showLedgerTab
      ? [{ value: 'ledger' as const, label: t.tabLedger(state.peerProfiles.length), id: `${navId}-lg`, panelId: `${navId}-lg-p` }]
      : []),
  ]
  const activeSubTab = subTabItems.some(item => item.value === state.subTab) ? state.subTab : 'gateway'
  const gatewayExtra = ov?.silentLatchActive
    ? (
      <span className={qqCss.statusReadout} data-tone="warning">
        {t.latchLockedTag}
      </span>
    )
    : isQqConnected
      ? (
        <span className={qqCss.statusReadout} data-tone="success">
          {t.latchRoutingTag}
        </span>
      )
      : undefined

  return (
    <div className={`${lifeCss.stack} ${qqCss.paneRoot}`}>
      {noticeOut && <p role="status" className={lifeCss.feedback}>{noticeOut}</p>}
      {state.conflictRevision !== null && (
        <div className={qqCss.conflictBar}>
          <span className={lifeCss.note}>{t.conflictBanner(state.conflictRevision)}</span>
          <Button size="sm" variant="outline" disabled={reloadingBaseline} onClick={reloadHostBaseline}>
            {t.reloadBaselineButton}
          </Button>
        </div>
      )}

      {isReady && (
        <QqSubTabs
          label={t.navAria}
          value={activeSubTab}
          onChange={handleSubTabChange}
          items={subTabItems}
        />
      )}

      {phase === 'loading' && (
        <HomeCard title={t.loadingCardTitle}>
          <div className={qqCss.loadingPanel} role="status" aria-live="polite" aria-busy="true">
            <div className={qqCss.loadingRow}>
              <span className={qqCss.loadingSpinner} aria-hidden="true" />
              <span className={lifeCss.note}>{t.loadingCardSubtitle}</span>
            </div>
            <div className={qqCss.skeletonStack} aria-hidden="true">
              <span className={qqCss.skeletonLine} />
              <span className={`${qqCss.skeletonLine} ${qqCss.skeletonLineShort}`} />
            </div>
          </div>
        </HomeCard>
      )}

      {phase === 'unavailable' && (
        <HomeCard title={t.unavailableCardTitle} subtitle={t.unavailableCardSubtitle}>
          <div className={qqCss.unavailableBody}>
            <p className={lifeCss.note} role="alert">
              {state.unavailableReason ? translateQqErrorCode(state.unavailableReason, locale) : t.unavailableFallbackNote}
            </p>
            <div className={lifeCss.actions}>
              <Button size="sm" variant="outline" disabled={state.loading} onClick={handleRetryLoad}>
                {t.retryLoadButton}
              </Button>
            </div>
          </div>
        </HomeCard>
      )}

      {isReady && draft && activeSubTab === 'gateway' && (
        <div id={`${navId}-gw-p`} role="tabpanel" aria-labelledby={`${navId}-gw`} className={lifeCss.stack}>
          {remote && <QqLoginCard session={loginSession} locale={locale} t={t} />}
          {isQqConnected && !draft.ownerQq.trim() && (
            <OwnerQqCallout copy={gatewayCopy} onFocusOwnerQq={focusOwnerQqInput} />
          )}

          <HomeCard
            title={t.gatewayCardTitle}
            extra={gatewayExtra}
          >
            {prefsLocked && (
              <p className={qqCss.prefsLockedNotice} role="status">
                {gatewayCopy.prefsLockedNotice}
              </p>
            )}
            {showPrefsBody && (
              <div
                className={qqCss.prefsBody}
                data-locked={prefsLocked ? 'true' : undefined}
                aria-disabled={prefsLocked ? 'true' : undefined}
              >
                <div className={`${qqCss.sectionGroup} ${qqCss.deliveryGrid}`} role="group" aria-labelledby={deliveryHeadingId}>
                  <span id={deliveryHeadingId} className={qqCss.srOnly}>{t.deliverySectionTitle}</span>
                  <div className={qqCss.singleField}>
                    <HomeField label={t.ownerQqField}>
                      <Input
                        ref={ownerQqInputRef}
                        className={homeCss.homeInput ?? ''}
                        type="text"
                        placeholder={t.ownerQqPlaceholder}
                        aria-label={t.ownerQqField}
                        value={draft.ownerQq}
                        disabled={prefsDisabled}
                        onChange={handleOwnerQqChange}
                      />
                    </HomeField>
                  </div>
                  <HomeChoices<QqDeliveryTarget>
                    label={t.deliveryGroupTitle}
                    value={draft.activeDeliveryTarget}
                    items={DELIVERY_TARGETS.map(value => ({ value, label: t.deliveryChoice(value) }))}
                    disabled={prefsDisabled}
                    onChange={handleDeliveryTargetChange}
                  />
                  {primaryErrorEntries.map(([k, code]) => (
                    <p key={k} className={qqCss.fieldError}>{translateQqErrorCode(code, locale)}</p>
                  ))}
                </div>

                <QqBehaviorSection
                  locale={locale}
                  draft={draft}
                  disabled={prefsDisabled}
                  disconnected={prefsLocked}
                  onPatch={patchDraft}
                />

                <QqAgentWorkSection
                  locale={locale}
                  remote={remote}
                  draft={draft}
                  task={ov?.ownerAgentTask}
                  availableSessions={ov?.availableAgentSessions ?? []}
                  disabled={prefsDisabled}
                  fieldErrors={agentWorkErrorEntries}
                  onPatch={patchDraft}
                  onTaskUpdated={handleTaskUpdated}
                />

                <QqProactiveSection
                  locale={locale}
                  remote={remote}
                  draft={draft}
                  status={ov?.proactiveStatus}
                  disabled={prefsDisabled}
                  disconnected={prefsLocked}
                  fieldErrors={proactiveErrorEntries}
                  onPatch={patchDraft}
                  onStatusUpdated={handleProactiveStatusUpdated}
                />

                <QqVoiceSection
                  locale={locale}
                  t={t}
                  draft={draft}
                  disabled={prefsDisabled}
                  auditioning={auditioning}
                  auditionDisabled={prefsDisabled || auditioning || hasErrors}
                  nativeSilkAvailable={ov?.ttsConfig.nativeSilkAvailable}
                  hasSavedApiKey={ov?.ttsConfig.hasApiKey === true}
                  voiceErrorEntries={voiceErrorEntries}
                  auditionAudioBase64={state.auditionAudioBase64}
                  audioRef={audioRef}
                  onAudition={runAudition}
                  onPatch={patchDraft}
                />
              </div>
            )}

            {showSaveFooter && (
              <div className={qqCss.saveFooter}>
                <span className={qqCss.statusReadout} data-tone={phase === 'draft' ? 'warning' : 'success'}>
                  {phaseLabel}
                </span>
                <div className={lifeCss.actions}>
                  <Button variant="outline" disabled={state.saving || phase !== 'draft'} onClick={handleDiscardDraft}>
                    {t.discardDraftButton}
                  </Button>
                  <Button variant={saveDisabled ? 'outline' : 'primary'} disabled={saveDisabled} onClick={saveDraft}>
                    {t.saveSettingsButton}
                  </Button>
                </div>
              </div>
            )}

            <details className={qqCss.disclosure} open={advancedOpen} onToggle={(e) => { setAdvancedOpen(e.currentTarget.open) }}>
              <summary>{t.advancedSettingsSummary(loginSession.snapshot?.mode ?? 'managed')}</summary>
              <div className={qqCss.disclosureBody}>
                <div className={qqCss.subHeader}>
                  <h4 className={qqCss.subHeading}>{t.manualOneBotHeading}</h4>
                  <p className={lifeCss.note}>{t.advancedGatewayHint}</p>
                </div>
                <div className={qqCss.formGrid}>
                  <TextField label={t.wsUrlField} value={draft.wsUrl} disabled={state.saving} onChange={handleWsUrlChange} />
                  <TextField label={t.botQqField} value={draft.botQq} disabled={state.saving} onChange={handleBotQqChange} />
                  <TextField label={t.oneBotTokenField} type="password" value={draft.oneBotTokenInput} disabled={state.saving} onChange={handleOneBotTokenChange} />
                </div>
                {ov?.hasOneBotToken && (
                  <Checkbox
                    label={t.clearOneBotTokenCheck}
                    checked={draft.clearOneBotToken}
                    disabled={state.saving}
                    onChange={handleClearOneBotTokenChange}
                  />
                )}
                {advancedErrorEntries.map(([k, code]) => (
                  <p key={k} className={qqCss.fieldError}>{translateQqErrorCode(code, locale)}</p>
                ))}
                {remote && <NapcatAdvancedControls session={loginSession} locale={locale} t={t} />}
              </div>
            </details>
          </HomeCard>
        </div>
      )}

      {isReady && activeSubTab === 'chat' && (
        <QqChatPanel
          panelId={`${navId}-ch-p`} tabId={`${navId}-ch`} remote={remote} locale={locale}
          gatewayStatus={ov?.gatewayStatus ?? 'disconnected'} isLoggedIn={isQqConnected}
          onNavigateToGateway={handleNavigateToGateway}
        />
      )}

      {isReady && activeSubTab === 'stickers' && (
        <QqStickersPanel
          panelId={`${navId}-st-p`} tabId={`${navId}-st`} remote={remote} locale={locale} t={t}
          stickers={state.stickers} stickersTotal={ov?.counts.stickersTotal ?? state.stickers.length}
          stickerFilter={state.stickerFilter} busyStickerIds={busyStickerIds}
          onSelectFilterTag={handleSelectFilterTag} onTogglePin={handleToggleStickerPin}
          onToggleNoRandom={handleToggleStickerNoRandom} onDeleteSticker={handleDeleteSticker}
          onStickerUpdated={handleUpsertSticker} onStickerUploaded={handleUpsertSticker}
          onUploadBatchComplete={handleUploadBatchComplete}
        />
      )}

      {isReady && activeSubTab === 'ledger' && (
        <QqLedgerPanel
          panelId={`${navId}-lg-p`} tabId={`${navId}-lg`} remote={remote} locale={locale} t={t}
          loginSession={loginSession} overview={ov} surfItems={state.surfItems} peerProfiles={state.peerProfiles}
          surfPillMeta={surfControls.pillMeta} surfSkipReason={surfControls.skipReason} savingSurf={state.saving}
          triggeringPlatform={triggeringSurfPlatform} biliTriggerDisabled={surfControls.biliDisabled}
          biliTriggerTitle={surfControls.biliTitle} douyinTriggerDisabled={surfControls.douyinDisabled}
          douyinTriggerTitle={surfControls.douyinTitle} busyScopeKeys={busyScopeKeys}
          refreshingLedger={refreshingLedger} onRefreshLedger={refreshLedger}
          onToggleSurfEnabled={handleToggleSurfEnabled} onChangeSurfFrameCount={handleChangeSurfFrameCount}
          onTriggerSurfNow={runTriggerSurfNow} onClearSocialScope={handleClearSocialScope}
        />
      )}
    </div>
  )
}
