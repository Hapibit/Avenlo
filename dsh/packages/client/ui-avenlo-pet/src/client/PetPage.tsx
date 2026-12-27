/** Settings-section entry for the pet owner's controls. */
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { pickDefined } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { Button, Checkbox, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PetOrganizeUserRules, PetPlacement, PetProfile, PetUpdate, PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import { LEGACY_PET_ID } from './desktop-bridge.ts'
import type { NS, PetKey } from './locales.ts'
import {
  PetAppearanceSection,
  PetAvatarPreview,
  PetBuiltinBox,
  synthesizeStage2Manifest,
  usePetAppearanceController,
  usePetDraft,
} from './PetAppearanceSection.tsx'
import {
  applyConfirmedProactiveToProfile,
  DEFAULT_WHISPER_INTERVAL,
  PetProactiveSection,
  type ConfirmedProactiveSettingsPatch,
  type PetProactiveSettingsSummary,
  type PetVibePresetChoice,
  type WhisperInterval,
  type WhisperIntervalDraft,
} from './PetProactiveSection.tsx'
import { PetPlacementSection } from './PetPlacementSection.tsx'
import {
  PetCollectionStripCard,
  PetPhysicsAndGlobalDetails,
  PetSizeAndMarginsDetails,
  PetStartupGreetingDetails,
} from './PetPageDetailsSections.tsx'
import { PetSelectMenu } from './PetSelectMenu.tsx'
import { createPetPageHandlers, type PetPageFeedbackScope as FeedbackScope } from './pet-page-handlers.ts'
import { DEFAULT_PET_SIZE_PX } from './pet-size.ts'
import { formatPetFailureDetail } from './pet-error.ts'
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

function sanitizeGreetingLine(raw: string): string {
  let cleaned = ''
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charAt(i)
    const code = raw.charCodeAt(i)
    if (ch === '\t') cleaned += ' '
    else if (code >= 32 && code !== 127) cleaned += ch
  }
  return cleaned.trim()
}

const PetNumericGridField = memo(function PetNumericGridField({
  fieldKey,
  id,
  label,
  value,
  min,
  max,
  step,
  disabled,
  onFieldChange,
  onFieldBlur,
}: {
  readonly fieldKey: string
  readonly id: string
  readonly label: string
  readonly value: string
  readonly min?: number | undefined
  readonly max?: number | undefined
  readonly step?: number | undefined
  readonly disabled: boolean
  readonly onFieldChange: (fieldKey: string, raw: string) => void
  readonly onFieldBlur: (fieldKey: string) => void
}): React.JSX.Element {
  const handleChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    onFieldChange(fieldKey, event.target.value)
  }, [fieldKey, onFieldChange])
  const handleBlur = useCallback(() => {
    onFieldBlur(fieldKey)
  }, [fieldKey, onFieldBlur])
  return (
    <label htmlFor={id} className={css.field}>
      <span className={css.fieldLabel}>{label}</span>
      <Input
        id={id}
        type="number"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={handleChange}
        onBlur={handleBlur}
      />
    </label>
  )
})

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
  const latestDataRef = useRef(data)
  latestDataRef.current = data
  const [profileEdit, setProfileEdit] = usePetDraft<PetProfile | null>(petId, null)
  const [profileBaseRevision, setProfileBaseRevision] = usePetDraft<number | null>(petId, null)
  const [profileBaseSnapshot, setProfileBaseSnapshot] = usePetDraft<string | null>(petId, null)
  const [intervalEdit, setIntervalEdit] = usePetDraft<WhisperIntervalDraft | null>(petId, null)
  const [sizePxText, setSizePxTextDraft] = usePetDraft<string | null>(petId, null)
  const [numericProfileDrafts, setNumericProfileDrafts] = usePetDraft<Partial<Record<'sizePercent' | 'offsetX' | 'offsetY', string>>>(petId, {})
  const [gridDrafts, setGridDrafts] = usePetDraft<Partial<Record<string, string>>>(petId, {})
  const [placementDraftText, setPlacementDraftText] = usePetDraft<Partial<Record<'x' | 'y', string>>>(petId, {})
  const [followCompanion, setFollowCompanion] = usePetDraft<boolean>(petId, false)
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

  const currentRevision = data?.revision ?? null
  const currentProfile = data?.profile
  const currentProfileSnapshot = useMemo(
    () => (currentProfile === undefined ? null : JSON.stringify(currentProfile)),
    [currentProfile],
  )
  const profileDraft = profileEdit ?? data?.profile ?? null
  const fieldId = useId()
  const greetingHelpId = useId()
  const greetingDraft = profileDraft?.startupGreeting
  const greetingMode = greetingDraft?.mode
    ?? (greetingDraft?.enabled === false ? 'off' : profileDraft?.voiceBroadcast === false ? 'display' : 'speak')
  const greetingLines = greetingDraft?.lines?.map(sanitizeGreetingLine).filter(Boolean)
  const greetingLineError = (greetingLines?.length ?? 0) > 20 ? 'startupGreetingTooMany'
    : greetingLines?.some(line => new TextEncoder().encode(line).byteLength > 240) ? 'startupGreetingLineTooLong' : undefined

  const setProfileDraft = (value: PetProfile): void => {
    if (profileBaseRevision === null && data !== undefined) {
      setProfileBaseRevision(data.revision)
      setProfileBaseSnapshot(JSON.stringify(data.profile))
    }
    setProfileEdit(value)
  }
  const setSizePxText = (value: string | null): void => {
    if (profileBaseRevision === null && data !== undefined) {
      setProfileBaseRevision(data.revision)
      setProfileBaseSnapshot(JSON.stringify(data.profile))
    }
    setSizePxTextDraft(value)
  }

  useEffect(() => {
    if (
      profileBaseRevision !== null
      && profileBaseSnapshot !== null
      && currentRevision !== null
      && currentRevision !== profileBaseRevision
      && currentProfileSnapshot === profileBaseSnapshot
    ) {
      setProfileBaseRevision(currentRevision)
    }
  }, [
    currentRevision, currentProfileSnapshot, profileBaseRevision,
    profileBaseSnapshot, setProfileBaseRevision,
  ])
  useEffect(() => {
    if (!followCompanion || !companionNameValue || profileDraft === null) return
    if (profileDraft.name !== companionNameValue) {
      if (profileBaseRevision === null && data !== undefined) {
        setProfileBaseRevision(data.revision)
        setProfileBaseSnapshot(JSON.stringify(data.profile))
      }
      setProfileEdit({ ...profileDraft, name: companionNameValue })
    }
  }, [
    followCompanion, companionNameValue, profileDraft, profileBaseRevision,
    data, setProfileBaseRevision, setProfileBaseSnapshot, setProfileEdit,
  ])

  const savedSizePx = profileDraft?.sizePx ?? DEFAULT_PET_SIZE_PX
  const displayedSizeText = sizePxText ?? String(savedSizePx)
  const parsedSizePx = sizePxText === null
    ? savedSizePx
    : (sizePxText.trim().length > 0 ? Number(sizePxText.trim()) : Number.NaN)
  const validSizePx = Number.isInteger(parsedSizePx) && parsedSizePx >= 1 && parsedSizePx <= 2048
  const validSizePercent = profileDraft !== null
    && Number.isFinite(profileDraft.sizePercent)
    && profileDraft.sizePercent >= 1
    && profileDraft.sizePercent <= 100
  const validOffsetX = profileDraft !== null && Number.isFinite(profileDraft.offsetX)
  const validOffsetY = profileDraft !== null && Number.isFinite(profileDraft.offsetY)
  const validPhysics = profileDraft !== null
    && Number.isFinite(profileDraft.physics.gravity) && profileDraft.physics.gravity >= 0
    && Number.isFinite(profileDraft.physics.elasticity) && profileDraft.physics.elasticity >= 0 && profileDraft.physics.elasticity <= 1
    && Number.isFinite(profileDraft.physics.friction) && profileDraft.physics.friction >= 0
    && Number.isFinite(profileDraft.physics.force) && profileDraft.physics.force >= 0
  const validFrequency = profileDraft !== null
    && Number.isFinite(profileDraft.frequency.idle) && profileDraft.frequency.idle >= 0
    && Number.isFinite(profileDraft.frequency.turn) && profileDraft.frequency.turn >= 0
    && Number.isFinite(profileDraft.frequency.move) && profileDraft.frequency.move >= 0
    && Number.isFinite(profileDraft.frequency.action) && profileDraft.frequency.action >= 0
  const validPetName = profileDraft !== null && profileDraft.name.trim().length > 0
  const validNumericProfile = validSizePercent && validOffsetX && validOffsetY && validPhysics && validFrequency
  const savedAutomatic = data?.profile.automaticWhisper
  const serverMinMinutes = savedAutomatic?.minMinutes ?? DEFAULT_WHISPER_INTERVAL.minMinutes
  const serverMaxMinutes = savedAutomatic?.maxMinutes ?? DEFAULT_WHISPER_INTERVAL.maxMinutes
  const currentIntervalEdit = intervalEdit !== null
    && intervalEdit.baseMin === serverMinMinutes
    && intervalEdit.baseMax === serverMaxMinutes
    && (
      intervalEdit.interval.minMinutes !== serverMinMinutes
      || intervalEdit.interval.maxMinutes !== serverMaxMinutes
      || !Number.isSafeInteger(intervalEdit.interval.minMinutes)
      || !Number.isSafeInteger(intervalEdit.interval.maxMinutes)
    )
    ? intervalEdit
    : null
  const hasUnsavedChanges = profileEdit !== null || sizePxText !== null || currentIntervalEdit !== null
  const automatic = currentIntervalEdit?.interval ?? savedAutomatic ?? DEFAULT_WHISPER_INTERVAL
  const validAutomaticInterval = Number.isSafeInteger(automatic.minMinutes)
    && Number.isSafeInteger(automatic.maxMinutes) && automatic.minMinutes >= 2
    && automatic.maxMinutes <= 35791 && automatic.minMinutes < automatic.maxMinutes
  const setWhisperInterval = (interval: WhisperInterval): void => {
    if (data === undefined) return
    setIntervalEdit({
      baseMin: currentIntervalEdit?.baseMin ?? serverMinMinutes,
      baseMax: currentIntervalEdit?.baseMax ?? serverMaxMinutes,
      interval,
    })
  }
  const editNumericProfileField = (field: 'sizePercent' | 'offsetX' | 'offsetY', raw: string): void => {
    if (profileDraft === null) return
    setNumericProfileDrafts({ ...numericProfileDrafts, [field]: raw })
    const trimmed = raw.trim()
    const parsed = trimmed.length > 0 ? Number(trimmed) : Number.NaN
    setProfileDraft({ ...profileDraft, [field]: parsed })
  }
  const blurNumericProfileField = (field: 'sizePercent' | 'offsetX' | 'offsetY'): void => {
    const raw = numericProfileDrafts[field]
    if (raw === undefined) return
    const trimmed = raw.trim()
    if (trimmed.length > 0 && Number.isFinite(Number(trimmed))) {
      setNumericProfileDrafts({
        ...(field !== 'sizePercent' && numericProfileDrafts.sizePercent !== undefined
          ? { sizePercent: numericProfileDrafts.sizePercent }
          : {}),
        ...(field !== 'offsetX' && numericProfileDrafts.offsetX !== undefined
          ? { offsetX: numericProfileDrafts.offsetX }
          : {}),
        ...(field !== 'offsetY' && numericProfileDrafts.offsetY !== undefined
          ? { offsetY: numericProfileDrafts.offsetY }
          : {}),
      })
    }
  }
  const ready = data !== undefined && !busy && collectionTargetId !== petId

  const run = async (
    action: (signal: AbortSignal) => Promise<unknown>,
    success: PetKey,
    scope: FeedbackScope = 'page',
  ): Promise<boolean> => {
    if (!ready || requests.current.has(petId) || collectionTarget.current === petId) return false
    const controller = new AbortController()
    requests.current.set(petId, controller); setBusy(true); setFeedbackScope(scope)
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

  const handleResumeFromPanicSilence = async (): Promise<void> => {
    if (resumeFromPanicSilence === undefined || resumingPanic) return
    setResumingPanic(true); setFeedbackScope('page')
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

  const writeProfile = async (profile: Partial<PetProfile>, revision: number, signal: AbortSignal): Promise<number> => {
    const saved = collection === undefined
      ? await configure({ profile }, revision, signal)
      : await configurePet(petId, { profile }, revision, signal)
    signal.throwIfAborted()
    setConfirmedSettingsView(saved)
    return saved.revision
  }

  const validProfile = validPetName && validSizePx && validNumericProfile && validAutomaticInterval && greetingLineError === undefined
  const saveProfile = (): void => {
    if (profileDraft === null || data === undefined || !validProfile) return
    const profile: PetProfile = {
      ...profileDraft,
      name: profileDraft.name.trim(),
      sizePx: parsedSizePx,
      ...(greetingDraft === undefined ? {} : {
        startupGreeting: {
          ...greetingDraft,
          ...(greetingLines === undefined ? {} : { lines: greetingLines }),
        },
      }),
    }
    if (currentIntervalEdit !== null) {
      profile.automaticWhisper = { ...currentIntervalEdit.interval, enabled: savedAutomatic?.enabled ?? false }
    }
    const baseRevision = currentRevision !== null
      && profileBaseSnapshot !== null
      && currentProfileSnapshot === profileBaseSnapshot
      ? currentRevision
      : (profileBaseRevision ?? data.revision)
    const baseSnapshot = profileBaseSnapshot
    void run(async (signal) => {
      try {
        await writeProfile(profile, baseRevision, signal)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const latest = latestDataRef.current
        if (
          message.includes('revision conflict')
          && latest !== undefined
          && baseSnapshot !== null
          && latest.revision !== baseRevision
          && JSON.stringify(latest.profile) === baseSnapshot
        ) {
          await writeProfile(profile, latest.revision, signal)
        } else {
          throw error
        }
      }
      if (profile.name !== companionNameValue) setFollowCompanion(false)
      setProfileEdit(null)
      setSizePxTextDraft(null)
      setNumericProfileDrafts({})
      setGridDrafts({})
      setProfileBaseRevision(null)
      setProfileBaseSnapshot(null)
      setIntervalEdit(null)
    }, 'saved')
  }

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

  type GridField = {
    readonly key: string
    readonly labelKey: PetKey
    readonly id: string
    readonly value: number
    readonly min?: number | undefined
    readonly max?: number | undefined
    readonly step?: number | undefined
  }
  const desktopReady = !desktopFailed && desktopAvailable && data?.renderer.ready === true
  const physics = profileDraft?.physics
  const frequency = profileDraft?.frequency
  const physicsFields = useMemo<readonly GridField[]>(() => (physics === undefined ? [] : [
    { key: 'gravity', labelKey: 'gravity', id: 'gravity', value: physics.gravity, min: 0 },
    { key: 'elasticity', labelKey: 'elasticity', id: 'elasticity', value: physics.elasticity, min: 0, max: 1, step: 0.01 },
    { key: 'friction', labelKey: 'friction', id: 'friction', value: physics.friction, min: 0, step: 0.1 },
    { key: 'force', labelKey: 'totalForce', id: 'total-force', value: physics.force, min: 0, step: 0.1 },
  ]), [physics])
  const frequencyFields = useMemo<readonly GridField[]>(() => (frequency === undefined ? [] : [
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

  const pageActionsRef = useRef({
    petId,
    data,
    profileDraft,
    profileEdit,
    profileBaseSnapshot,
    confirmedProactive,
    followCompanion,
    companionNameValue,
    greetingDraft,
    greetingLines,
    gridDrafts,
    setConfirmingPetRemoval,
    setCollectionFailure,
    setNewPetDraftName,
    setAdding,
    choosePet,
    addSelectedPet,
    removeSelectedPet,
    toggleEnabled,
    handleResumeFromPanicSilence,
    setFollowCompanion,
    setProfileDraft,
    setProfileEdit,
    setSizePxText,
    setSizePxTextDraft,
    setNumericProfileDrafts,
    setGridDrafts,
    setProfileBaseRevision,
    setProfileBaseSnapshot,
    setIntervalEdit,
    setConfirmedProactive,
    editNumericProfileField,
    blurNumericProfileField,
    setWhisperInterval,
    writeProfile,
    update,
    saveProfile,
    run,
    previewStartupGreeting,
  })
  pageActionsRef.current = {
    petId,
    data,
    profileDraft,
    profileEdit,
    profileBaseSnapshot,
    confirmedProactive,
    followCompanion,
    companionNameValue,
    greetingDraft,
    greetingLines,
    gridDrafts,
    setConfirmingPetRemoval,
    setCollectionFailure,
    setNewPetDraftName,
    setAdding,
    choosePet,
    addSelectedPet,
    removeSelectedPet,
    toggleEnabled,
    handleResumeFromPanicSilence,
    setFollowCompanion,
    setProfileDraft,
    setProfileEdit,
    setSizePxText,
    setSizePxTextDraft,
    setNumericProfileDrafts,
    setGridDrafts,
    setProfileBaseRevision,
    setProfileBaseSnapshot,
    setIntervalEdit,
    setConfirmedProactive,
    editNumericProfileField,
    blurNumericProfileField,
    setWhisperInterval,
    writeProfile,
    update,
    saveProfile,
    run,
    previewStartupGreeting,
  }

  const pageHandlers = useMemo(() => createPetPageHandlers(pageActionsRef), [])
  const handleRestoreDefaultSize = useCallback(() => {
    pageActionsRef.current.setSizePxText(String(DEFAULT_PET_SIZE_PX))
  }, [])

  const renderGridFields = (fields: readonly GridField[]): React.JSX.Element => <div className={css.fieldGrid}>
    {fields.map(field => (
      <PetNumericGridField
        key={field.key}
        fieldKey={field.key}
        id={`${fieldId}-${field.id}`}
        label={t(field.labelKey)}
        value={gridDrafts[field.key] ?? (Number.isFinite(field.value) ? String(field.value) : '')}
        min={field.min}
        max={field.max}
        step={field.step}
        disabled={!ready}
        onFieldChange={pageHandlers.onGridFieldChange}
        onFieldBlur={pageHandlers.onGridFieldBlur}
      />
    ))}
  </div>

  return <div className={css.host} data-pet-theme={themeColorScheme}><main className={css.page} data-dirty={hasUnsavedChanges ? 'true' : undefined}>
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
    {feedbackScope === 'page' && feedback !== null && !(feedback === 'submitted' && data?.pendingAppearance === null) && (
      <p role={failed ? 'alert' : 'status'} className={css.feedback}>{t(feedback)}</p>
    )}
    {feedbackScope === 'page' && failureDetail !== null && (
      <p role="alert" className={css.feedback} data-pet-failure-detail="">{failureDetail}</p>
    )}
    {feedbackScope === 'page' && profileBaseRevision !== null && failureDetail?.includes('revision conflict') && (
      <p className={css.hint}>{t('profileConflictHint')}</p>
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
        {collection === undefined && <><div className={css.kindTabs}>
          <span className={css.kindTabActive}>{t('builtin')}</span>
        </div>
        <div className={css.petTabs}>
          <span className={css.tabsLabel}>{t('petList')}</span>
          <span className={css.petTabActive}>{t('petTabLabel', { name: data.profile.name })}</span>
        </div></>}
        {profileDraft !== null && <>
          <div className={css.topRow}>
            <PetAvatarPreview data={data} controller={appearance} t={t} />
            <div className={css.profileStack}>
              <div className={css.field}>
                <div className={css.fieldHeaderRow}>
                  <label htmlFor={`${fieldId}-pet-name`} className={css.fieldLabel}>{t('petName')}</label>
                  <Checkbox
                    label={t('followCompanionName')}
                    checked={followCompanion}
                    disabled={!ready || !companionNameValue}
                    onChange={pageHandlers.onFollowCompanionChange}
                  />
                </div>
                <Input
                  id={`${fieldId}-pet-name`}
                  aria-invalid={!validPetName || undefined}
                  value={profileDraft.name}
                  disabled={!ready}
                  onChange={pageHandlers.onPetNameChange}
                />
              </div>
              <div className={css.profileFields}>
                <div className={css.field}>
                  <div className={css.fieldHeaderRow}>
                    <label htmlFor={`pet-size-${petId}`} className={css.fieldLabel}>{t('petSize')}</label>
                    <button
                      type="button"
                      className={css.inlineLinkBtn}
                      disabled={!ready || parsedSizePx === DEFAULT_PET_SIZE_PX}
                      onClick={handleRestoreDefaultSize}
                    >
                      {t('restoreDefaultSize')}
                    </button>
                  </div>
                  <div className={css.unitInputRow}>
                    <Input
                      id={`pet-size-${petId}`}
                      className={css.unitInput ?? ''}
                      type="number"
                      min={1}
                      max={2048}
                      value={displayedSizeText}
                      disabled={!ready}
                      onChange={pageHandlers.onSizePxChange}
                    />
                    <span className={css.inputUnit} aria-hidden="true">{t('sizeUnitPx')}</span>
                  </div>
                  {!validSizePx && <small className={css.hint}>{t('invalidPetSize')}</small>}
                </div>
                <PetSelectMenu<PetProfile['anchor']>
                  label={t('positionCorner')}
                  value={profileDraft.anchor}
                  disabled={!ready}
                  onChange={pageHandlers.onAnchorChange}
                  options={anchorOptions}
                />
              </div>
            </div>
          </div>

          <PetSizeAndMarginsDetails
            fieldId={fieldId}
            profileDraft={profileDraft}
            numericProfileDrafts={numericProfileDrafts}
            validSizePercent={validSizePercent}
            validOffsetX={validOffsetX}
            validOffsetY={validOffsetY}
            ready={ready}
            t={t}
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
              savedAutomatic={savedAutomatic}
              currentIntervalEdit={currentIntervalEdit} automatic={automatic}
              validAutomaticInterval={validAutomaticInterval} profileBaseRevision={profileBaseRevision}
              profileEdit={profileEdit} setIntervalEdit={setIntervalEdit} setWhisperInterval={pageHandlers.onSetWhisperInterval}
              setProfileBaseRevision={setProfileBaseRevision} setProfileEdit={setProfileEdit}
              writeProfile={pageHandlers.onWriteProfile} run={pageHandlers.onRun} setProactiveSettings={setProactiveSettings}
              {...pickDefined({
                previewOrganizeFiles, previewOrganizePlan, organizeFiles,
                listOrganizedEntries, listOrganizeCategories, openOrganizedEntry, refileOrganizedEntry, undoOrganizedEntry,
              })}
              onProactiveSettingsConfirmed={pageHandlers.onProactiveSettingsConfirmed}
            />

            <div className={css.settingItem}>
              <div className={css.checkGrid}>
                {([
                  { key: 'workEnabled', labelKey: 'workFeature', checked: profileDraft.workEnabled, onChange: pageHandlers.onWorkEnabledChange },
                  { key: 'fixed', labelKey: 'fixedFeature', checked: profileDraft.fixed, onChange: pageHandlers.onFixedChange },
                ] as const).map(item => (
                  <Checkbox
                    key={item.key}
                    label={t(item.labelKey)}
                    checked={item.checked}
                    disabled={!ready}
                    onChange={item.onChange}
                  />
                ))}
              </div>
            </div>

          </div>
          <PetStartupGreetingDetails
            petId={petId}
            ready={ready}
            desktopAvailable={desktopAvailable}
            greetingMode={greetingMode}
            greetingLines={greetingDraft?.lines ?? []}
            greetingHelpId={greetingHelpId}
            greetingLineError={greetingLineError}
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
          profileDraft={profileDraft}
          validPhysics={validPhysics}
          validFrequency={validFrequency}
          ready={ready}
          isWebCarrier={isWebCarrier === true}
          physicsGrid={renderGridFields(physicsFields)}
          frequencyGrid={renderGridFields(frequencyFields)}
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
      </div>

      <section className={css.saveBar} data-dirty={hasUnsavedChanges || undefined} aria-label={hasUnsavedChanges ? t('unsavedChangesTitle') : undefined}>
        {hasUnsavedChanges && (
          <>
            <span className={css.hint}>{t('unsavedChangesTitle')}</span>
            <Button
              size="sm"
              variant="outline"
              disabled={!ready}
              onClick={pageHandlers.onDiscardChanges}
            >
              {t('discardChanges')}
            </Button>
          </>
        )}
        <Button
          variant="primary"
          className={css.saveProfile}
          disabled={!ready || profileDraft === null || !validProfile}
          title={validProfile ? undefined : t('disabledHintFixInvalidFields')}
          onClick={pageHandlers.onSaveProfile}
        >
          {t('save')}
        </Button>
      </section>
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
