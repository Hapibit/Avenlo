/** Settings-section entry for the pet owner's controls. */
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { pickDefined } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { Button, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PetOrganizeUserRules, PetPlacement, PetProfile, PetUpdate, PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import { LEGACY_PET_ID } from './desktop-bridge.ts'
import type { NS, PetKey } from './locales.ts'
import {
  PetAppearanceSection,
  PetBuiltinBox,
  synthesizeStage2Manifest,
  usePetAppearanceController,
  usePetDraft,
} from './PetAppearanceSection.tsx'
import {
  applyConfirmedProactiveToProfile,
  PetProactiveSection,
  type ConfirmedProactiveSettingsPatch,
  type PetProactiveSettingsSummary,
  type PetVibePresetChoice,
} from './PetProactiveSection.tsx'
import { PetPlacementSection } from './PetPlacementSection.tsx'
import {
  PetCollectionStripCard,
  PetPhysicsAndGlobalDetails,
  PetSizeAndMarginsDetails,
  PetStartupGreetingDetails,
} from './PetPageDetailsSections.tsx'
import {
  PetNumericFieldGrid,
  PetProfileIdentityHeader,
  PetSaveBar,
  type PetNumericGridFieldSpec,
} from './PetProfileSections.tsx'
import { createPetPageHandlers, type PetPageFeedbackScope as FeedbackScope } from './pet-page-handlers.ts'
import { DEFAULT_PET_SIZE_PX } from './pet-size.ts'
import { formatPetFailureDetail } from './pet-error.ts'
import { usePetProfileDraft } from './usePetProfileDraft.ts'
import type { PetPageInjected } from './types.ts'
import css from './PetPage.module.css'

export { synthesizeStage2Manifest }
export type { PetProactiveSettingsSummary, PetVibePresetChoice }

/** Stable settings-section id. */
export const PET_PANEL_ID = 'avenlo-pet'

type PetThemeUseHook = (
  selector: (snapshot: { readonly active: { readonly colorScheme: 'light' | 'dark' } }) => 'light' | 'dark',
) => 'light' | 'dark'

const selectThemeColorScheme = (
  snapshot: { readonly active: { readonly colorScheme: 'light' | 'dark' } },
): 'light' | 'dark' => snapshot.active.colorScheme

function detectFallbackColorScheme(): 'light' | 'dark' {
  if (typeof document !== 'undefined') {
    const scheme = document.documentElement.style.colorScheme
    if (scheme === 'dark' || scheme === 'light') return scheme
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }
  return 'light'
}

/** Standard runtime/locale seats with the owner's injected live view. */
export type PetPageProps = PropsRuntime<'settings.section'>
  & PropsLocale<typeof NS> & InjectFace<PetPageInjected> & {
    readonly openSection?: ((id: string) => void) | undefined
    readonly useTheme?: PetThemeUseHook | undefined
    readonly setProactiveSettings?: ((
      request: {
        readonly petId?: string | undefined
        readonly enabled?: boolean | undefined
        readonly vibePreset?: PetVibePresetChoice | undefined
        readonly ambientSightEnabled?: boolean | undefined
        readonly voiceEnabled?: boolean | undefined
        readonly voiceHotkey?: string | undefined
        readonly desktopWatchEnabled?: boolean | undefined
        readonly warehouseDir?: string | undefined
        readonly organizeRules?: PetOrganizeUserRules | undefined
        readonly edgePeekEnabled?: boolean | undefined
        readonly windowSupervisorEnabled?: boolean | undefined
        readonly dailyMaxTurns?: number | undefined
        readonly dailyMaxTokens?: number | undefined
      },
      signal: AbortSignal,
    ) => Promise<PetProactiveSettingsSummary>) | undefined
  }

const subscribeEmpty = (): (() => void) => () => {}

function PetPageBody({
  t, openSection, usePetView, usePetCollection, useCollectionStatus, useSelectedPet, useDesktopError,
  useStartupGreetingStatus, previewStartupGreeting, desktopAvailable, isWebCarrier, companionName,
  panicHidden, resumeFromPanicSilence,
  configure, importAppearance, selectPet, retryCollection, addPet, removePet,
  configurePet, importPetAppearance, previewAsset, importBuiltinPetAppearance, listCustomAppearances, removeCustomAppearance,
  setProactiveSettings, previewOrganizeFiles, previewOrganizePlan, organizeFiles,
  listOrganizedEntries, listOrganizeCategories, openOrganizedEntry, refileOrganizedEntry, undoOrganizedEntry,
  themeColorScheme,
}: PetPageProps & { readonly themeColorScheme: 'light' | 'dark' }): React.JSX.Element {
  const legacyView = usePetView(value => value)
  const collectionFrame = usePetCollection(value => value)
  const collectionStatus = useCollectionStatus(value => value)
  const collection = collectionStatus === 'ready' ? collectionFrame : undefined
  const selectedView = useSelectedPet(value => value)
  const startupStatuses = useStartupGreetingStatus(value => value)
  const [requestedPetId, setRequestedPetId] = useState<string | null>(null)
  const [pendingAddedPet, setPendingAddedPet] = useState<{ petId: string; revision: number } | null>(null)
  const candidateId = requestedPetId ?? selectedView?.petId ?? collection?.pets[0]?.petId ?? LEGACY_PET_ID
  const listed = collection?.pets.some(pet => pet.petId === candidateId) ?? false
  const awaitingAddedPet = collection !== undefined && pendingAddedPet?.petId === candidateId
    && collection.revision <= pendingAddedPet.revision
  const selectedSurvivor = collection?.pets.find(pet => pet.petId === selectedView?.petId)?.petId
  const petId = collection === undefined ? LEGACY_PET_ID : listed || awaitingAddedPet ? candidateId
    : selectedSurvivor ?? collection.pets[0]?.petId ?? LEGACY_PET_ID
  const observed = collectionStatus === 'legacy'
    ? legacyView
    : collection !== undefined && collection.pets.length > 0 && selectedView?.petId === petId
      ? selectedView.view
      : undefined
  const [confirmedSettingsView, setConfirmedSettingsView] = usePetDraft<PetView | null>(petId, null)
  const [confirmedProactive, setConfirmedProactive] = usePetDraft<{
    readonly baseRevision: number
    readonly patch: ConfirmedProactiveSettingsPatch
  } | null>(petId, null)
  const observedRevision = observed?.revision
  const confirmedRevision = confirmedSettingsView?.revision
  const baseData = observed !== undefined && confirmedSettingsView !== null && confirmedSettingsView.revision > observed.revision
    ? confirmedSettingsView : observed
  const data = baseData === undefined
    || confirmedProactive == null
    || baseData.revision > confirmedProactive.baseRevision
    ? baseData
    : {
      ...baseData,
      profile: applyConfirmedProactiveToProfile(baseData.profile, confirmedProactive.patch, false),
    }
  useEffect(() => {
    if (observedRevision !== undefined && confirmedRevision !== undefined && observedRevision >= confirmedRevision) {
      setConfirmedSettingsView(null)
    }
  }, [observedRevision, confirmedRevision, setConfirmedSettingsView])
  useEffect(() => {
    if (observedRevision !== undefined && confirmedProactive != null && observedRevision > confirmedProactive.baseRevision) {
      setConfirmedProactive(null)
    }
  }, [observedRevision, confirmedProactive, setConfirmedProactive])

  const desktopFailed = useDesktopError(value => value)
  const [busy, setBusy] = usePetDraft(petId, false)
  const [feedback, setFeedback] = usePetDraft<PetKey | null>(petId, null)
  const [feedbackScope, setFeedbackScope] = usePetDraft<FeedbackScope>(petId, 'page')
  const [failed, setFailed] = usePetDraft(petId, false)
  const [failureDetail, setFailureDetail] = usePetDraft<string | null>(petId, null)
  const [placement, setPlacement] = usePetDraft<PetPlacement | null>(petId, null)
  const [placementDraftText, setPlacementDraftText] = usePetDraft<Partial<Record<'x' | 'y', string>>>(petId, {})
  const latestDataRef = useRef(data)
  latestDataRef.current = data

  const subscribeCompanionName = useCallback(
    (listener: () => void) => (companionName ? companionName.subscribe(listener) : subscribeEmpty()),
    [companionName],
  )
  const getCompanionNameSnapshot = useCallback(() => companionName?.getSnapshot(), [companionName])
  const companionNameValue = useSyncExternalStore(
    subscribeCompanionName,
    getCompanionNameSnapshot,
    getCompanionNameSnapshot,
  )
  const subscribePanicHidden = useCallback(
    (listener: () => void) => (panicHidden ? panicHidden.subscribe(listener) : subscribeEmpty()),
    [panicHidden],
  )
  const getPanicHiddenSnapshot = useCallback(() => panicHidden?.getSnapshot() ?? false, [panicHidden])
  const isPanicHidden = useSyncExternalStore(
    subscribePanicHidden,
    getPanicHiddenSnapshot,
    getPanicHiddenSnapshot,
  )

  const [adding, setAdding] = usePetDraft(petId, false)
  const [newPetName, setNewPetDraftName] = usePetDraft(petId, '')
  const [confirmingPetRemoval, setConfirmingPetRemoval] = usePetDraft(petId, false)
  const [collectionFailure, setCollectionFailure] = usePetDraft<string | null>(petId, null)
  const [collectionBusy, setCollectionBusy] = useState(false)
  const [resumingPanic, setResumingPanic] = useState(false)
  const [collectionTargetId, setCollectionTargetId] = useState<string | null>(null)
  const requests = useRef(new Map<string, AbortController>())
  const collectionRequest = useRef<AbortController | null>(null)
  const collectionTarget = useRef<string | null>(null)
  const mountedRef = useRef(true)
  const selectedId = useRef(petId)
  const latestCollection = useRef(collection)
  useEffect(() => { selectedId.current = petId }, [petId])
  useEffect(() => { latestCollection.current = collection }, [collection])
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      for (const controller of requests.current.values()) controller.abort()
      collectionRequest.current?.abort()
    }
  }, [])

  const fieldId = useId()
  const greetingHelpId = useId()
  const ready = data !== undefined && !busy && collectionTargetId !== petId
  const clearRevisionConflictRef = useRef<() => void>(() => {})

  const run = async (
    action: (signal: AbortSignal) => Promise<unknown>,
    success: PetKey,
    scope: FeedbackScope = 'page',
  ): Promise<boolean> => {
    if (!ready || requests.current.has(petId) || collectionTarget.current === petId) return false
    const controller = new AbortController()
    requests.current.set(petId, controller); setBusy(true); setFeedbackScope(scope)
    if (scope === 'page') clearRevisionConflictRef.current()
    setFeedback(null); setFailed(false); setFailureDetail(null)
    try {
      await action(controller.signal)
      if (controller.signal.aborted) return false
      setFeedback(success)
      return true
    } catch (error) {
      if (!controller.signal.aborted) {
        const key: PetKey = scope === 'growth' ? 'growthWriteFailed' : scope === 'whisper' ? 'whisperSaveFailed' : scope === 'proactive' ? 'proactiveSaveFailed' : 'writeFailed'
        setFailed(true)
        setFeedback(key)
        setFailureDetail(formatPetFailureDetail(error, t(key)))
      }
      return false
    } finally {
      if (requests.current.get(petId) === controller) requests.current.delete(petId)
      if (mountedRef.current) setBusy(false)
    }
  }

  const update = (
    value: PetUpdate,
    success: PetKey = 'saved',
    scope: 'page' | 'growth' = 'page',
    expectedRevision?: number,
  ): Promise<boolean> => {
    if (data === undefined) return Promise.resolve(false)
    const revision = expectedRevision ?? data.revision
    return run(signal => collection === undefined ? configure(value, revision, signal)
      : configurePet(petId, value, revision, signal), success, scope)
  }

  const draft = usePetProfileDraft({
    petId,
    data,
    collection,
    companionNameValue,
    latestDataRef,
    configure,
    configurePet,
    setConfirmedSettingsView,
    run,
  })
  clearRevisionConflictRef.current = draft.clearRevisionConflict

  const handleResumeFromPanicSilence = async (): Promise<void> => {
    if (resumeFromPanicSilence === undefined || resumingPanic) return
    setResumingPanic(true); setFeedbackScope('page'); draft.clearRevisionConflict()
    setFeedback(null); setFailed(false); setFailureDetail(null)
    try {
      const resumed = await resumeFromPanicSilence()
      if (mountedRef.current && resumed === false) { setFailed(true); setFeedback('resumeFromPanicSilenceFailed'); setFailureDetail(null) }
    } catch (error) {
      if (mountedRef.current) { setFailed(true); setFeedback('resumeFromPanicSilenceFailed'); setFailureDetail(formatPetFailureDetail(error, t('resumeFromPanicSilenceFailed'))) }
    } finally {
      if (mountedRef.current) setResumingPanic(false)
    }
  }

  const toggleEnabled = async (): Promise<void> => {
    if (data === undefined) return
    const nextEnabled = !data.enabled
    const shouldResumePanic = nextEnabled && isPanicHidden
    const saved = await update({ enabled: nextEnabled })
    if (saved && shouldResumePanic && (panicHidden?.getSnapshot() ?? true)) {
      await handleResumeFromPanicSilence()
    }
  }

  const appearance = usePetAppearanceController({
    petId, data, hasCollection: collection !== undefined, t, previewAsset, importBuiltinPetAppearance,
    importAppearance, importPetAppearance, update, run, setFeedback, setFeedbackScope, setFailed, setFailureDetail,
    ...(listCustomAppearances === undefined ? {} : { listCustomAppearances }),
    ...(removeCustomAppearance === undefined ? {} : { removeCustomAppearance }),
  })

  const choosePet = (nextId: string): void => {
    try {
      selectPet(nextId)
      selectedId.current = nextId
      setRequestedPetId(nextId)
    } catch (error) {
      setCollectionFailure(formatPetFailureDetail(error, t('petCollectionFailed')))
    }
  }

  const runCollectionAction = async (action: (signal: AbortSignal) => Promise<void>): Promise<void> => {
    if (collection === undefined || data === undefined
      || collectionRequest.current !== null || requests.current.has(petId)) return
    const controller = new AbortController()
    collectionRequest.current = controller; collectionTarget.current = petId
    setCollectionTargetId(petId); setCollectionBusy(true); setCollectionFailure(null)
    try {
      await action(controller.signal)
    } catch (error) {
      if (!controller.signal.aborted) setCollectionFailure(formatPetFailureDetail(error, t('petCollectionFailed')))
    } finally {
      if (collectionRequest.current === controller) {
        collectionRequest.current = null; collectionTarget.current = null
        if (mountedRef.current) {
          setCollectionTargetId(null); setCollectionBusy(false)
        }
      }
    }
  }

  const addSelectedPet = async (): Promise<void> => {
    if (collection === undefined || !newPetName.trim()) return
    await runCollectionAction(async (signal) => {
      const created = await addPet(petId, newPetName.trim(), collection.revision, signal)
      if (signal.aborted) return
      setAdding(false); setNewPetDraftName('')
      if (selectedId.current === petId) {
        setPendingAddedPet({ petId: created.petId, revision: collection.revision })
        choosePet(created.petId)
      }
    })
  }

  const removeSelectedPet = async (): Promise<void> => {
    if (collection === undefined || collection.pets.length <= 1) return
    await runCollectionAction(async (signal) => {
      await removePet(petId, collection.revision, signal)
      if (signal.aborted) return
      setConfirmingPetRemoval(false)
      if (selectedId.current === petId) {
        const next = latestCollection.current?.pets.find(item => item.petId !== petId)
        if (next !== undefined) choosePet(next.petId)
      }
    })
  }

  const desktopReady = !desktopFailed && desktopAvailable && data?.renderer.ready === true
  const physics = draft.profileDraft?.physics
  const frequency = draft.profileDraft?.frequency
  const physicsFields = useMemo<readonly PetNumericGridFieldSpec[]>(() => (physics === undefined ? [] : [
    { key: 'gravity', labelKey: 'gravity', id: 'gravity', value: physics.gravity, min: 0 },
    { key: 'elasticity', labelKey: 'elasticity', id: 'elasticity', value: physics.elasticity, min: 0, max: 1, step: 0.01 },
    { key: 'friction', labelKey: 'friction', id: 'friction', value: physics.friction, min: 0, step: 0.1 },
    { key: 'force', labelKey: 'totalForce', id: 'total-force', value: physics.force, min: 0, step: 0.1 },
  ]), [physics])
  const frequencyFields = useMemo<readonly PetNumericGridFieldSpec[]>(() => (frequency === undefined ? [] : [
    { key: 'idle', labelKey: 'idleFrequency', id: 'freq-idle', value: frequency.idle, min: 0 },
    { key: 'turn', labelKey: 'turnFrequency', id: 'freq-turn', value: frequency.turn, min: 0 },
    { key: 'move', labelKey: 'moveFrequency', id: 'freq-move', value: frequency.move, min: 0 },
    { key: 'action', labelKey: 'randomFrequency', id: 'freq-action', value: frequency.action, min: 0 },
  ]), [frequency])
  const anchorOptions = useMemo<readonly { readonly value: PetProfile['anchor']; readonly label: string }[]>(() => [
    { value: 'top-left', label: t('topLeft') },
    { value: 'top-right', label: t('topRight') },
    { value: 'bottom-left', label: t('bottomLeft') },
    { value: 'bottom-right', label: t('bottomRight') },
  ], [t])

  const pageActionsSnapshot = {
    petId,
    data,
    profileDraft: draft.profileDraft,
    profileEdit: draft.profileEdit,
    profileBaseSnapshot: draft.profileBaseSnapshot,
    confirmedProactive,
    followCompanion: draft.followCompanion,
    companionNameValue,
    greetingDraft: draft.greetingDraft,
    greetingLines: draft.greetingLines,
    gridDrafts: draft.gridDrafts,
    setConfirmingPetRemoval,
    setCollectionFailure,
    setNewPetDraftName,
    setAdding,
    choosePet,
    addSelectedPet,
    removeSelectedPet,
    toggleEnabled,
    handleResumeFromPanicSilence,
    setFollowCompanion: draft.setFollowCompanion,
    setProfileDraft: draft.setProfileDraft,
    setProfileEdit: draft.setProfileEdit,
    setSizePxText: draft.setSizePxText,
    setSizePxTextDraft: draft.setSizePxTextDraft,
    setNumericProfileDrafts: draft.setNumericProfileDrafts,
    setGridDrafts: draft.setGridDrafts,
    setProfileBaseRevision: draft.setProfileBaseRevision,
    setProfileBaseSnapshot: draft.setProfileBaseSnapshot,
    setIntervalEdit: draft.setIntervalEdit,
    setConfirmedProactive,
    editNumericProfileField: draft.editNumericProfileField,
    blurNumericProfileField: draft.blurNumericProfileField,
    setWhisperInterval: draft.setWhisperInterval,
    writeProfile: draft.writeProfile,
    update,
    saveProfile: draft.saveProfile,
    run,
    previewStartupGreeting,
  }
  const pageActionsRef = useRef(pageActionsSnapshot)
  pageActionsRef.current = pageActionsSnapshot

  const pageHandlers = useMemo(() => createPetPageHandlers(pageActionsRef), [])
  const handleRestoreDefaultSize = useCallback(() => {
    pageActionsRef.current.setSizePxText(String(DEFAULT_PET_SIZE_PX))
  }, [])

  return <div className={css.host} data-pet-theme={themeColorScheme}><main className={css.page} data-dirty={draft.hasUnsavedChanges ? 'true' : undefined}>
    <header className={css.pageHeader}>
      <div>
        <h1>{t('title')}</h1>
      </div>
      <span className={`${css.statusPill} ${desktopReady ? css.statusReady : ''}`}>
        {t(desktopReady ? 'ready' : 'offline')}
      </span>
    </header>
    {!desktopAvailable && <p className={css.bannerHint}>{t('desktopRequired')}</p>}
    {desktopFailed && collectionStatus !== 'failed' && <div role="alert" className={css.feedback}>
      <p>{t('desktopFailed')}</p>
      <Button size="sm" variant="outline" onClick={retryCollection}>{t('retryCollection')}</Button>
    </div>}
    {collectionStatus === 'failed' && <div role="alert" className={css.feedback}>
      <p>{t('collectionReadFailed')}</p>
      <Button size="sm" variant="outline" onClick={retryCollection}>{t('retryCollection')}</Button>
    </div>}
    {collection !== undefined && <PetCollectionStripCard
      collection={collection}
      petId={petId}
      data={data}
      ready={ready}
      collectionBusy={collectionBusy}
      collectionFailure={collectionFailure}
      adding={adding}
      newPetName={newPetName}
      confirmingPetRemoval={confirmingPetRemoval}
      fieldId={fieldId}
      t={t}
      onChoosePet={pageHandlers.onChoosePet}
      onStartAddPet={pageHandlers.onStartAddPet}
      onStartRemovePet={pageHandlers.onStartRemovePet}
      onSubmitAddPet={pageHandlers.onSubmitAddPet}
      onNewPetNameChange={pageHandlers.onNewPetNameChange}
      onCancelAddPet={pageHandlers.onCancelAddPet}
      onConfirmRemovePet={pageHandlers.onConfirmRemovePet}
      onCancelRemovePet={pageHandlers.onCancelRemovePet}
    />}
    {data === undefined && collectionStatus !== 'failed' && <p role="status">
      {t(collectionStatus === 'loading' ? 'collectionLoading' : collectionStatus === 'legacy' ? 'loading' : 'switchingPet')}
    </p>}
    {data === undefined && feedbackScope === 'page' && feedback !== null && (
      <p role={failed ? 'alert' : 'status'} className={css.feedback}>{t(feedback)}</p>
    )}
    {data === undefined && feedbackScope === 'page' && failureDetail !== null && (
      <p role="alert" className={css.feedback} data-pet-failure-detail="">{failureDetail}</p>
    )}
    {data !== undefined && <>
      <section className={css.card}>
        <div className={css.cardHead}>
          <div className={css.cardTitleGroup}>
            <h2>{t('configTitle')}</h2>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={!ready || !desktopAvailable || (data.appearance === null && data.pendingAppearance === null)}
            title={
              !desktopAvailable
                ? t('disabledHintDesktopOnly')
                : (data.appearance === null && data.pendingAppearance === null)
                  ? t('disabledHintNeedsAppearance')
                  : undefined
            }
            onClick={pageHandlers.onToggleEnabled}
          >
            {t(data.enabled ? 'hide' : 'show')}
          </Button>
        </div>
        {isPanicHidden && <div role="status" className={`${css.feedback} ${css.toolbar}`}>
          <p>{t('panicHiddenNotice')}</p>
          <Button size="sm" variant="outline" disabled={resumingPanic} onClick={pageHandlers.onResumePanic}>
            {t('resumeFromPanicSilence')}
          </Button>
        </div>}
        {data.appearance === null && <p className={css.empty}>{t('empty')}</p>}
        {data.pendingAppearance !== null && <p className={css.hint}>{t('pending')}</p>}
        {draft.profileDraft !== null && <>
          <PetProfileIdentityHeader
            fieldId={fieldId}
            data={data}
            profileDraft={draft.profileDraft}
            appearance={appearance}
            ready={ready}
            followCompanion={draft.followCompanion}
            companionNameValue={companionNameValue}
            validPetName={draft.validPetName}
            anchorOptions={anchorOptions}
            t={t}
            onFollowCompanionChange={pageHandlers.onFollowCompanionChange}
            onPetNameChange={pageHandlers.onPetNameChange}
            onAnchorChange={pageHandlers.onAnchorChange}
          />

          <PetSizeAndMarginsDetails
            petId={petId}
            fieldId={fieldId}
            profileDraft={draft.profileDraft}
            displayedSizeText={draft.displayedSizeText}
            parsedSizePx={draft.parsedSizePx}
            validSizePx={draft.validSizePx}
            numericProfileDrafts={draft.numericProfileDrafts}
            validSizePercent={draft.validSizePercent}
            validOffsetX={draft.validOffsetX}
            validOffsetY={draft.validOffsetY}
            ready={ready}
            t={t}
            onSizePxChange={pageHandlers.onSizePxChange}
            onRestoreDefaultSize={handleRestoreDefaultSize}
            onSizePercentChange={pageHandlers.onSizePercentChange}
            onSizePercentBlur={pageHandlers.onSizePercentBlur}
            onOffsetXChange={pageHandlers.onOffsetXChange}
            onOffsetXBlur={pageHandlers.onOffsetXBlur}
            onOffsetYChange={pageHandlers.onOffsetYChange}
            onOffsetYBlur={pageHandlers.onOffsetYBlur}
          />

          <PetBuiltinBox data={data} controller={appearance} ready={ready} desktopAvailable={desktopAvailable} t={t} />

          <div className={css.settingList}>
            <PetProactiveSection
              petId={petId} fieldId={fieldId} data={data} ready={ready} t={t}
              isWebCarrier={isWebCarrier === true}
              {...(openSection === undefined ? {} : { openSection })}
              feedbackScope={feedbackScope} feedback={feedback} failed={failed} failureDetail={failureDetail}
              savedAutomatic={draft.savedAutomatic}
              currentIntervalEdit={draft.currentIntervalEdit} automatic={draft.automatic}
              validAutomaticInterval={draft.validAutomaticInterval} profileBaseRevision={draft.profileBaseRevision}
              profileEdit={draft.profileEdit}
              setIntervalEdit={draft.setIntervalEdit}
              setWhisperInterval={pageHandlers.onSetWhisperInterval}
              setProfileBaseRevision={draft.setProfileBaseRevision} setProfileEdit={draft.setProfileEdit}
              writeProfile={pageHandlers.onWriteProfile} run={pageHandlers.onRun} setProactiveSettings={setProactiveSettings}
              {...pickDefined({
                previewOrganizeFiles, previewOrganizePlan, organizeFiles,
                listOrganizedEntries, listOrganizeCategories, openOrganizedEntry, refileOrganizedEntry, undoOrganizedEntry,
              })}
              onProactiveSettingsConfirmed={pageHandlers.onProactiveSettingsConfirmed}
            />

            {([
              {
                key: 'workEnabled',
                labelKey: 'workFeature',
                checked: draft.profileDraft.workEnabled,
                onChange: pageHandlers.onWorkEnabledChange,
              },
              {
                key: 'fixed',
                labelKey: 'fixedFeature',
                checked: draft.profileDraft.fixed,
                onChange: pageHandlers.onFixedChange,
              },
            ] as const).map(item => (
              <div key={item.key} className={css.settingItem}>
                <div className={css.switchRow}>
                  <span className={css.switchTitle}>{t(item.labelKey)}</span>
                  <Switch
                    label={t(item.labelKey)}
                    checked={item.checked}
                    disabled={!ready}
                    onChange={item.onChange}
                  />
                </div>
              </div>
            ))}
          </div>

          <PetStartupGreetingDetails
            petId={petId}
            ready={ready}
            desktopAvailable={desktopAvailable}
            greetingMode={draft.greetingMode}
            greetingLines={draft.greetingDraft?.lines ?? []}
            greetingHelpId={greetingHelpId}
            greetingLineError={draft.greetingLineError}
            startupStatus={startupStatuses[petId]}
            t={t}
            onGreetingModeChange={pageHandlers.onGreetingModeChange}
            onGreetingLinesChange={pageHandlers.onGreetingLinesChange}
            onPreviewStartupGreeting={pageHandlers.onPreviewStartupGreeting}
          />
        </>}
      </section>

      <div className={`${css.card} ${css.preferenceList}`}>
        <PetAppearanceSection
          petId={petId} fieldId={fieldId} data={data} ready={ready} desktopAvailable={desktopAvailable} t={t}
          controller={appearance} feedbackScope={feedbackScope} feedback={feedback} failed={failed}
          failureDetail={failureDetail} update={pageHandlers.onUpdate}
          {...(listCustomAppearances === undefined ? {} : { listCustomAppearances })}
          {...(removeCustomAppearance === undefined ? {} : { removeCustomAppearance })}
        />

        <PetPhysicsAndGlobalDetails
          profileDraft={draft.profileDraft}
          validPhysics={draft.validPhysics}
          validFrequency={draft.validFrequency}
          ready={ready}
          isWebCarrier={isWebCarrier === true}
          physicsGrid={
            <PetNumericFieldGrid
              fields={physicsFields}
              fieldId={fieldId}
              gridDrafts={draft.gridDrafts}
              ready={ready}
              t={t}
              onFieldChange={pageHandlers.onGridFieldChange}
              onFieldBlur={pageHandlers.onGridFieldBlur}
            />
          }
          frequencyGrid={
            <PetNumericFieldGrid
              fields={frequencyFields}
              fieldId={fieldId}
              gridDrafts={draft.gridDrafts}
              ready={ready}
              t={t}
              onFieldChange={pageHandlers.onGridFieldChange}
              onFieldBlur={pageHandlers.onGridFieldBlur}
            />
          }
          t={t}
          onTopBounceChange={pageHandlers.onTopBounceChange}
          onCollisionShakeChange={pageHandlers.onCollisionShakeChange}
          onNotificationsChange={pageHandlers.onNotificationsChange}
          onClickSoundChange={pageHandlers.onClickSoundChange}
          onLockScreenChange={pageHandlers.onLockScreenChange}
        />

        <PetPlacementSection
          fieldId={fieldId}
          isWebCarrier={isWebCarrier === true}
          ready={ready}
          savedPlacement={data.placement}
          placement={placement}
          placementDraftText={placementDraftText}
          setPlacement={setPlacement}
          setPlacementDraftText={setPlacementDraftText}
          update={pageHandlers.onUpdate}
          t={t}
        />

        {isWebCarrier === true && (
          <section className={css.flatSection} data-pet-desktop-only="true">
            <div className={css.sectionHeader}>
              <h3 className={css.sectionTitle}>{t('webDesktopOnlySummaryTitle')}</h3>
              <span className={`${css.statusPill} ${css.webDesktopSummaryBadge}`}>{t('webDesktopOnlyBadge')}</span>
            </div>
            <p className={css.hint}>{t('webDesktopOnlySummaryBody')}</p>
          </section>
        )}
      </div>
    </>}
    {data !== undefined && <>
      {feedbackScope === 'page' && feedback !== null && !(feedback === 'submitted' && data.pendingAppearance === null) && (
        <p role={failed ? 'alert' : 'status'} className={css.feedback}>{t(feedback)}</p>
      )}
      {feedbackScope === 'page' && failureDetail !== null && (
        <p role="alert" className={css.feedback} data-pet-failure-detail="">{failureDetail}</p>
      )}
      {feedbackScope === 'page' && failed && feedback === 'writeFailed' && draft.revisionConflict && (
        <p className={css.hint}>{t('profileConflictHint')}</p>
      )}
      <PetSaveBar
        hasUnsavedChanges={draft.hasUnsavedChanges}
        ready={ready}
        hasProfileDraft={draft.profileDraft !== null}
        validProfile={draft.validProfile}
        t={t}
        onDiscardChanges={pageHandlers.onDiscardChanges}
        onSaveProfile={pageHandlers.onSaveProfile}
      />
    </>}
  </main></div>
}

function PetPageWithTheme({
  useTheme,
  ...rest
}: Omit<PetPageProps, 'useTheme'> & { readonly useTheme: PetThemeUseHook }): React.JSX.Element {
  const themeColorScheme = useTheme(selectThemeColorScheme)
  return <PetPageBody {...rest} themeColorScheme={themeColorScheme} />
}

/**
 * Render the settings page for pet profile, appearance, growth, proactive chat, and collection selection.
 * @param props Framework seats and authenticated owner callbacks.
 * @returns The pet control panel.
 */
export function PetPage({ useTheme, ...rest }: PetPageProps): React.JSX.Element {
  if (useTheme !== undefined) {
    return <PetPageWithTheme {...rest} useTheme={useTheme} />
  }
  return <PetPageBody {...rest} themeColorScheme={detectFallbackColorScheme()} />
}
