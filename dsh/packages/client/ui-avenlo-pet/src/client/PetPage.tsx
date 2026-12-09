/** Settings-section entry for the pet owner's controls. */
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { Button, Checkbox, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PetOrganizeUserRules, PetPlacement, PetProfile, PetUpdate, PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import { LEGACY_PET_ID } from './desktop-bridge.ts'
import type { NS, PetKey } from './locales.ts'
import {
  PetAppearanceSection,
  PetAppearanceSummaryCard,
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
import { PetSelectMenu } from './PetSelectMenu.tsx'
import { DEFAULT_PET_SIZE_PX } from './pet-size.ts'
import type { PetPageInjected } from './types.ts'
import { buildClientStartupGreeting } from './uuid.ts'
import css from './PetPage.module.css'

export { synthesizeStage2Manifest }
export type { PetProactiveSettingsSummary, PetVibePresetChoice }

/** Stable settings-section id. */
export const PET_PANEL_ID = 'avenlo-pet'

/** Standard runtime/locale seats with the owner's injected live view. */
export type PetPageProps = PropsRuntime<'settings.section'>
  & PropsLocale<typeof NS> & InjectFace<PetPageInjected> & {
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

type FeedbackScope = 'page' | 'growth' | 'whisper' | 'proactive'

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

/**
 * Render the settings page for pet profile, appearance, growth, proactive chat, and collection selection.
 * @param props Framework seats and authenticated owner callbacks.
 * @returns The pet control panel.
 */
export function PetPage({
  t, openSection, usePetView, usePetCollection, useCollectionStatus, useSelectedPet, useDesktopError,
  useStartupGreetingStatus, previewStartupGreeting, desktopAvailable, isWebCarrier, companionName,
  configure, importAppearance, selectPet, retryCollection, addPet, removePet,
  configurePet, importPetAppearance, previewAsset, importBuiltinPetAppearance, listCustomAppearances, removeCustomAppearance,
  setProactiveSettings, previewOrganizeFiles,
  listOrganizedEntries, listOrganizeCategories, openOrganizedEntry, refileOrganizedEntry, undoOrganizedEntry,
}: PetPageProps): React.JSX.Element {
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
  const [adding, setAdding] = usePetDraft(petId, false)
  const [newPetName, setNewPetDraftName] = usePetDraft(petId, '')
  const [confirmingPetRemoval, setConfirmingPetRemoval] = usePetDraft(petId, false)
  const [collectionFailure, setCollectionFailure] = usePetDraft<string | null>(petId, null)
  const [collectionBusy, setCollectionBusy] = useState(false)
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
  const currentProfileSnapshot = data === undefined ? null : JSON.stringify(data.profile)
  const profileDraft = profileEdit ?? data?.profile ?? null
  const fieldId = useId()
  const greetingHelpId = useId()
  const greetingDraft = profileDraft?.startupGreeting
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
        setFailed(true)
        setFeedback(
          scope === 'growth'
            ? 'growthWriteFailed'
            : scope === 'whisper'
              ? 'whisperSaveFailed'
              : scope === 'proactive'
                ? 'proactiveSaveFailed'
                : 'writeFailed',
        )
        setFailureDetail(error instanceof Error ? error.message : String(error))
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

  const saveProfile = (): void => {
    const canSaveProfile = profileDraft !== null
      && data !== undefined
      && validPetName
      && validSizePx
      && validNumericProfile
      && validAutomaticInterval
      && greetingLineError === undefined
    if (!canSaveProfile) return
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
      setCollectionFailure(error instanceof Error ? error.message : String(error))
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
      if (!controller.signal.aborted) setCollectionFailure(error instanceof Error ? error.message : String(error))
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
    readonly onChange: (value: number) => void
  }
  const renderGridFields = (fields: readonly GridField[]): React.JSX.Element => <div className={css.fieldGrid}>
    {fields.map((field) => {
      const displayValue = gridDrafts[field.key] ?? (Number.isFinite(field.value) ? String(field.value) : '')
      return <label key={field.key} htmlFor={`${fieldId}-${field.id}`} className={css.field}>
        <span className={css.fieldLabel}>{t(field.labelKey)}</span>
        <Input
          id={`${fieldId}-${field.id}`} type="number" min={field.min} max={field.max} step={field.step}
          value={displayValue} disabled={!ready}
          onChange={(event) => {
            const raw = event.target.value
            setGridDrafts({ ...gridDrafts, [field.key]: raw })
            const trimmed = raw.trim()
            field.onChange(trimmed.length > 0 ? Number(trimmed) : Number.NaN)
          }}
          onBlur={() => {
            const raw = gridDrafts[field.key]
            if (raw === undefined) return
            const trimmed = raw.trim()
            if (trimmed.length > 0 && Number.isFinite(Number(trimmed))) {
              const nextDrafts: Partial<Record<string, string>> = {}
              for (const [key, val] of Object.entries(gridDrafts)) {
                if (key !== field.key && val !== undefined) nextDrafts[key] = val
              }
              setGridDrafts(nextDrafts)
            }
          }}
        />
      </label>
    })}
  </div>
  const desktopReady = !desktopFailed && desktopAvailable && data?.renderer.ready === true
  const physicsFields: readonly GridField[] = profileDraft === null ? [] : [
    { key: 'gravity', labelKey: 'gravity', id: 'gravity', value: profileDraft.physics.gravity, min: 0,
      onChange: (value) => { setProfileDraft({ ...profileDraft, physics: { ...profileDraft.physics, gravity: value } }) } },
    { key: 'elasticity', labelKey: 'elasticity', id: 'elasticity', value: profileDraft.physics.elasticity, min: 0, max: 1, step: 0.01,
      onChange: (value) => { setProfileDraft({ ...profileDraft, physics: { ...profileDraft.physics, elasticity: value } }) } },
    { key: 'friction', labelKey: 'friction', id: 'friction', value: profileDraft.physics.friction, min: 0, step: 0.1,
      onChange: (value) => { setProfileDraft({ ...profileDraft, physics: { ...profileDraft.physics, friction: value } }) } },
    { key: 'force', labelKey: 'totalForce', id: 'total-force', value: profileDraft.physics.force, min: 0, step: 0.1,
      onChange: (value) => { setProfileDraft({ ...profileDraft, physics: { ...profileDraft.physics, force: value } }) } },
  ]
  const frequencyFields: readonly GridField[] = profileDraft === null ? [] : [
    { key: 'idle', labelKey: 'idleFrequency', id: 'freq-idle', value: profileDraft.frequency.idle, min: 0,
      onChange: (value) => { setProfileDraft({ ...profileDraft, frequency: { ...profileDraft.frequency, idle: value } }) } },
    { key: 'turn', labelKey: 'turnFrequency', id: 'freq-turn', value: profileDraft.frequency.turn, min: 0,
      onChange: (value) => { setProfileDraft({ ...profileDraft, frequency: { ...profileDraft.frequency, turn: value } }) } },
    { key: 'move', labelKey: 'moveFrequency', id: 'freq-move', value: profileDraft.frequency.move, min: 0,
      onChange: (value) => { setProfileDraft({ ...profileDraft, frequency: { ...profileDraft.frequency, move: value } }) } },
    { key: 'action', labelKey: 'randomFrequency', id: 'freq-action', value: profileDraft.frequency.action, min: 0,
      onChange: (value) => { setProfileDraft({ ...profileDraft, frequency: { ...profileDraft.frequency, action: value } }) } },
  ]

  return <div className={css.host}><main className={css.page}>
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
    {collection !== undefined && <section className={`${css.card} ${css.petStripCard}`} aria-labelledby="pet-list-title">
      <div className={css.petStripRow}>
        <h2 id="pet-list-title" className={css.petStripTitle}>{t('petList')}</h2>
        <div className={css.petTabs}>
          {collection.pets.map(pet => <button
            key={pet.petId}
            type="button"
            className={pet.petId === petId ? css.petTabActive : css.petTab}
            aria-pressed={pet.petId === petId}
            aria-label={`${t('selectPet')} ${pet.name}`}
            onClick={() => { choosePet(pet.petId) }}
          >
            {t('petTabLabel', { name: pet.name, width: pet.placement.width })}
          </button>)}
          <button
            type="button"
            className={css.tabAdd}
            disabled={!ready || collectionBusy}
            onClick={() => { setAdding(true); setCollectionFailure(null) }}
          >
            {t('addPet')}
          </button>
        </div>
        {data !== undefined && <div className={css.cardActions}>
          <Button
            size="sm"
            variant="outline"
            disabled={collectionBusy || !ready || collection.pets.length <= 1}
            title={collection.pets.length <= 1 ? t('disabledHintKeepAtLeastOnePet') : undefined}
            aria-label={`${t('deletePet')} ${data.profile.name}`}
            onClick={() => { setConfirmingPetRemoval(true); setCollectionFailure(null) }}
          >
            {t('deletePet')}
          </Button>
        </div>}
      </div>
      {collectionFailure !== null && <p role="alert" className={css.feedback}>{t('petCollectionFailed')} {collectionFailure}</p>}
      {adding && <form className={css.stageForm} onSubmit={(event) => { event.preventDefault(); void addSelectedPet() }}>
        <p className={css.hint}>{t('addPetHint')}</p>
        <label htmlFor={`${fieldId}-new-pet-name`}>
          {t('newPetName')}
          <Input
            id={`${fieldId}-new-pet-name`}
            value={newPetName}
            disabled={collectionBusy || !ready}
            onChange={(event) => { setNewPetDraftName(event.target.value) }}
          />
        </label>
        <div className={css.toolbar}>
          <Button
            size="sm"
            variant="primary"
            type="submit"
            disabled={collectionBusy || !ready || !newPetName.trim()}
            title={!newPetName.trim() ? t('disabledHintEnterContentToAdd') : undefined}
          >
            {t('confirmAddPet')}
          </Button>
          <Button size="sm" variant="outline" disabled={collectionBusy} onClick={() => { setAdding(false) }}>
            {t('cancel')}
          </Button>
        </div>
      </form>}
      {confirmingPetRemoval && data !== undefined && <div className={css.stageConfirm}>
        <p className={css.hint}>{t('deletePetHint')}</p>
        <div className={css.toolbar}>
          <Button
            size="sm"
            variant="outline"
            className={css.dangerButton}
            data-danger-confirm=""
            disabled={collectionBusy || !ready || collection.pets.length <= 1}
            title={collection.pets.length <= 1 ? t('disabledHintKeepAtLeastOnePet') : undefined}
            aria-label={`${t('confirmDeletePet')} ${data.profile.name}`}
            onClick={() => { void removeSelectedPet() }}
          >
            {t('confirmDeletePet')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={collectionBusy}
            onClick={() => { setConfirmingPetRemoval(false) }}
          >
            {t('cancel')}
          </Button>
        </div>
      </div>}
    </section>}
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
      {hasUnsavedChanges && (
        <section aria-label={t('unsavedChangesTitle')} className={css.unsavedBar}>
          <span className={css.hint}>{t('unsavedChangesTitle')}</span>
          <div className={css.toolbar}>
            <Button
              size="sm"
              variant="primary"
              disabled={
                !ready
                || !validPetName
                || !validSizePx
                || !validNumericProfile
                || !validAutomaticInterval
                || greetingLineError !== undefined
              }
              title={
                (!validPetName || !validSizePx || !validNumericProfile || !validAutomaticInterval || greetingLineError !== undefined)
                  ? t('disabledHintFixInvalidFields')
                  : undefined
              }
              onClick={saveProfile}
            >
              {t('save')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!ready}
              onClick={() => {
                setFollowCompanion(false)
                setProfileEdit(null)
                setSizePxTextDraft(null)
                setNumericProfileDrafts({})
                setGridDrafts({})
                setProfileBaseRevision(null)
                setProfileBaseSnapshot(null)
                setIntervalEdit(null)
              }}
            >
              {t('discardChanges')}
            </Button>
          </div>
        </section>
      )}
      <PetAppearanceSummaryCard
        data={data}
        ready={ready}
        desktopAvailable={desktopAvailable}
        t={t}
        onToggleEnabled={() => { void update({ enabled: !data.enabled }) }}
      />

      <section className={css.card}>
        <div className={css.cardHead}>
          <div className={css.cardTitleGroup}>
            <h2>{t('configTitle')}</h2>
          </div>
          {!hasUnsavedChanges && (
            <div className={css.cardActions}>
              <Button
                variant="outline"
                size="sm"
                disabled={
                  !ready
                  || profileDraft === null
                  || !validPetName
                  || !validSizePx
                  || !validNumericProfile
                  || !validAutomaticInterval
                  || greetingLineError !== undefined
                }
                title={
                  (!validPetName || !validSizePx || !validNumericProfile || !validAutomaticInterval || greetingLineError !== undefined)
                    ? t('disabledHintFixInvalidFields')
                    : undefined
                }
                onClick={saveProfile}
              >
                {t('save')}
              </Button>
            </div>
          )}
        </div>
        {collection === undefined && <><div className={css.kindTabs}>
          <span className={css.kindTabActive}>{t('builtin')}</span>
        </div>
        <div className={css.petTabs}>
          <span className={css.tabsLabel}>{t('petList')}</span>
          <span className={css.petTabActive}>{t('petTabLabel', { name: data.profile.name, width: data.placement.width })}</span>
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
                    onChange={(checked) => {
                      setFollowCompanion(checked)
                      if (checked && companionNameValue) setProfileDraft({ ...profileDraft, name: companionNameValue })
                    }}
                  />
                </div>
                <Input
                  id={`${fieldId}-pet-name`}
                  aria-invalid={!validPetName || undefined}
                  value={profileDraft.name}
                  disabled={!ready}
                  onChange={(event) => {
                    if (followCompanion) setFollowCompanion(false)
                    setProfileDraft({ ...profileDraft, name: event.target.value })
                  }}
                />
              </div>
              <div className={css.profileFields}>
                <div className={css.field}>
                  <div className={css.fieldHeaderRow}>
                    <label htmlFor={`pet-size-${petId}`} className={css.fieldLabel}>{t('petSize')}</label>
                    <button
                      type="button"
                      className={css.inlineLinkBtn}
                      disabled={!ready}
                      onClick={() => { setSizePxText(String(DEFAULT_PET_SIZE_PX)) }}
                    >
                      {t('restoreDefaultSize')}
                    </button>
                  </div>
                  <Input
                    id={`pet-size-${petId}`}
                    type="number"
                    min={1}
                    max={2048}
                    value={displayedSizeText}
                    disabled={!ready}
                    onChange={(event) => { setSizePxText(event.target.value) }}
                  />
                  {!validSizePx && <small className={css.hint}>{t('invalidPetSize')}</small>}
                </div>
                <label htmlFor={`${fieldId}-screen-limit`} className={css.field}>
                  <span className={css.fieldLabel}>{t('screenLimit')}</span>
                  <Input
                    id={`${fieldId}-screen-limit`}
                    type="number"
                    min={1}
                    max={100}
                    aria-invalid={!validSizePercent || undefined}
                    value={numericProfileDrafts.sizePercent ?? String(profileDraft.sizePercent)}
                    disabled={!ready}
                    onChange={(event) => { editNumericProfileField('sizePercent', event.target.value) }}
                    onBlur={() => { blurNumericProfileField('sizePercent') }}
                  />
                  {!validSizePercent && <small className={css.hint} role="alert">{t('invalidScreenLimit')}</small>}
                </label>
              </div>
            </div>
          </div>

          <div className={css.placementBand}>
            <div className={css.fieldGridThree}>
              <PetSelectMenu<PetProfile['anchor']>
                label={t('positionCorner')}
                value={profileDraft.anchor}
                disabled={!ready}
                onChange={(nextAnchor) => { setProfileDraft({ ...profileDraft, anchor: nextAnchor }) }}
                options={[
                  { value: 'top-left', label: t('topLeft') },
                  { value: 'top-right', label: t('topRight') },
                  { value: 'bottom-left', label: t('bottomLeft') },
                  { value: 'bottom-right', label: t('bottomRight') },
                ]}
              />
              <label htmlFor={`${fieldId}-offset-x`} className={css.field}>
                <span className={css.fieldLabel}>{t('offsetX')}</span>
                <Input
                  id={`${fieldId}-offset-x`}
                  type="number"
                  aria-invalid={!validOffsetX || undefined}
                  value={numericProfileDrafts.offsetX ?? String(profileDraft.offsetX)}
                  disabled={!ready}
                  onChange={(event) => { editNumericProfileField('offsetX', event.target.value) }}
                  onBlur={() => { blurNumericProfileField('offsetX') }}
                />
                {!validOffsetX && <small className={css.hint} role="alert">{t('invalidOffset')}</small>}
              </label>
              <label htmlFor={`${fieldId}-offset-y`} className={css.field}>
                <span className={css.fieldLabel}>{t('offsetY')}</span>
                <Input
                  id={`${fieldId}-offset-y`}
                  type="number"
                  aria-invalid={!validOffsetY || undefined}
                  value={numericProfileDrafts.offsetY ?? String(profileDraft.offsetY)}
                  disabled={!ready}
                  onChange={(event) => { editNumericProfileField('offsetY', event.target.value) }}
                  onBlur={() => { blurNumericProfileField('offsetY') }}
                />
                {!validOffsetY && <small className={css.hint} role="alert">{t('invalidOffset')}</small>}
              </label>
            </div>
          </div>

          <PetBuiltinBox data={data} controller={appearance} ready={ready} desktopAvailable={desktopAvailable} t={t} />

          <div className={css.settingList}>
            <div className={css.settingItem}>
              <div className={css.settingRow}>
                <div className={css.settingMeta}>
                  <PetSelectMenu<'off' | 'display' | 'speak'>
                    label={t('startupGreetingFeature')}
                    disabled={!ready}
                    value={greetingDraft?.mode ?? (greetingDraft?.enabled === false ? 'off' : profileDraft.voiceBroadcast === false ? 'display' : 'speak')}
                    onChange={(mode) => { setProfileDraft({ ...profileDraft, startupGreeting: { ...greetingDraft, enabled: mode !== 'off', mode } }) }}
                    options={[
                      { value: 'off', label: t('startupGreetingOff') },
                      { value: 'display', label: t('startupGreetingDisplay') },
                      { value: 'speak', label: t('startupGreetingSpeak') },
                    ]}
                  />
                  <label className={css.field}>
                    <span className={css.fieldLabel}>{t('startupGreetingLines')}</span>
                    <textarea
                      className={css.greetingInput}
                      disabled={!ready}
                      rows={2}
                      aria-describedby={greetingHelpId}
                      aria-invalid={greetingLineError !== undefined}
                      value={(greetingDraft?.lines ?? []).join('\n')}
                      placeholder={t('startupGreetingDefault')}
                      onChange={(event) => {
                        setProfileDraft({
                          ...profileDraft,
                          startupGreeting: {
                            ...greetingDraft,
                            enabled: greetingDraft?.enabled ?? true,
                            lines: event.target.value.split('\n'),
                          },
                        })
                      }}
                    />
                  </label>
                  <small id={greetingHelpId} className={`${css.hint} ${css.greetingHelp}`} role={greetingLineError === undefined ? undefined : 'alert'}>
                    {t(greetingLineError ?? 'startupGreetingLimits')}
                  </small>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!ready || !desktopAvailable || greetingLineError !== undefined}
                    title={
                      !desktopAvailable
                        ? t('disabledHintDesktopOnly')
                        : greetingLineError !== undefined
                          ? t(greetingLineError)
                          : undefined
                    }
                    onClick={() => {
                      void run(signal => previewStartupGreeting(buildClientStartupGreeting({
                        name: profileDraft.name,
                        ...(greetingLines === undefined ? {} : { lines: greetingLines }),
                      }), signal, petId), 'startupPreviewDone')
                    }}
                  >
                    {t('startupGreetingPreview')}
                  </Button>
                  {startupStatuses[petId] !== undefined && <small role="status" className={css.hint}>{t(`startupStatus_${startupStatuses[petId]}`)}</small>}
                  <small className={css.hint}>{t('startupGreetingHint')}</small>
                </div>
              </div>
            </div>

            <PetProactiveSection
              petId={petId} fieldId={fieldId} data={data} ready={ready} t={t}
              isWebCarrier={isWebCarrier === true}
              {...(openSection === undefined ? {} : { openSection })}
              feedbackScope={feedbackScope} feedback={feedback} failed={failed} failureDetail={failureDetail}
              savedAutomatic={savedAutomatic}
              currentIntervalEdit={currentIntervalEdit} automatic={automatic}
              validAutomaticInterval={validAutomaticInterval} profileBaseRevision={profileBaseRevision}
              profileEdit={profileEdit} setIntervalEdit={setIntervalEdit} setWhisperInterval={setWhisperInterval}
              setProfileBaseRevision={setProfileBaseRevision} setProfileEdit={setProfileEdit}
              writeProfile={writeProfile} run={run} setProactiveSettings={setProactiveSettings}
              {...(previewOrganizeFiles === undefined ? {} : { previewOrganizeFiles })}
              {...(listOrganizedEntries === undefined ? {} : { listOrganizedEntries })}
              {...(listOrganizeCategories === undefined ? {} : { listOrganizeCategories })}
              {...(openOrganizedEntry === undefined ? {} : { openOrganizedEntry })}
              {...(refileOrganizedEntry === undefined ? {} : { refileOrganizedEntry })}
              {...(undoOrganizedEntry === undefined ? {} : { undoOrganizedEntry })}
              onProactiveSettingsConfirmed={(patch) => {
                const nextPatch = { ...(confirmedProactive?.patch ?? {}), ...patch }
                setConfirmedProactive({
                  baseRevision: data.revision,
                  patch: nextPatch,
                })
                if (profileBaseSnapshot !== null) {
                  try {
                    const parsedBase = JSON.parse(profileBaseSnapshot) as PetProfile
                    setProfileBaseSnapshot(JSON.stringify(applyConfirmedProactiveToProfile(parsedBase, patch, false)))
                  } catch {
                    // Ignore malformed snapshot JSON.
                  }
                }
                if (profileEdit !== null) {
                  setProfileEdit(applyConfirmedProactiveToProfile(profileEdit, patch))
                }
              }}
            />

            <div className={css.settingItem}>
              <div className={css.checkGrid}>
                <Checkbox
                  label={t('workFeature')} checked={profileDraft.workEnabled} disabled={!ready}
                  onChange={(checked) => { setProfileDraft({ ...profileDraft, workEnabled: checked }) }}
                />
                <Checkbox
                  label={t('fixedFeature')} checked={profileDraft.fixed} disabled={!ready}
                  onChange={(checked) => { setProfileDraft({ ...profileDraft, fixed: checked }) }}
                />
              </div>
            </div>

          </div>
        </>}
      </section>

      <PetAppearanceSection
        petId={petId} fieldId={fieldId} data={data} ready={ready} desktopAvailable={desktopAvailable} t={t}
        controller={appearance} feedbackScope={feedbackScope} feedback={feedback} failed={failed}
        failureDetail={failureDetail} update={update}
        {...(listCustomAppearances === undefined ? {} : { listCustomAppearances })}
        {...(removeCustomAppearance === undefined ? {} : { removeCustomAppearance })}
      />

      <details className={css.detailsCard}>
        <summary>{t('physicsTitle')}</summary>
        <div className={css.detailsBody}>
          {profileDraft !== null && <>
            {renderGridFields(physicsFields)}
            <div className={css.checkGrid}>
              <Checkbox
                label={t('topBounce')} checked={profileDraft.physics.topBounce} disabled={!ready}
                onChange={(checked) => { setProfileDraft({ ...profileDraft, physics: { ...profileDraft.physics, topBounce: checked } }) }}
              />
              <Checkbox
                label={t('collisionShake')} checked={profileDraft.physics.collisionShake} disabled={!ready}
                onChange={(checked) => {
                  setProfileDraft({ ...profileDraft, physics: { ...profileDraft.physics, collisionShake: checked } })
                }}
              />
            </div>
          </>}
        </div>
      </details>

      <details className={css.detailsCard}>
        <summary>{t('frequencyTitle')}</summary>
        <div className={css.detailsBody}>
          {profileDraft !== null && renderGridFields(frequencyFields)}
        </div>
      </details>

      {isWebCarrier === true ? (
        <details className={css.detailsCard} data-pet-desktop-only="true">
          <summary>
            <span>{t('globalTitle')}</span>
            <span className={`${css.statusPill} ${css.webDesktopSummaryBadge}`}>{t('webDesktopOnlyBadge')}</span>
          </summary>
          <div className={css.detailsBody}>
            <small className={css.hint}>{t('webDesktopOnlyHint')}</small>
            {profileDraft !== null && <div className={css.checkGrid}>
              <Checkbox
                label={t('systemNotify')} checked={profileDraft.notifications} disabled={!ready}
                onChange={(checked) => { setProfileDraft({ ...profileDraft, notifications: checked }) }}
              />
              <Checkbox
                label={t('clickSound')} checked={profileDraft.clickSound} disabled={!ready}
                onChange={(checked) => { setProfileDraft({ ...profileDraft, clickSound: checked }) }}
              />
              <Checkbox
                label={t('lockScreen')} checked={profileDraft.lockScreen} disabled={!ready}
                onChange={(checked) => { setProfileDraft({ ...profileDraft, lockScreen: checked }) }}
              />
            </div>}
          </div>
        </details>
      ) : (
        <section className={css.card}>
          <div className={css.cardHead}>
            <div className={css.cardTitleGroup}><h2>{t('globalTitle')}</h2></div>
          </div>
          {profileDraft !== null && <div className={css.checkGrid}>
            <Checkbox
              label={t('systemNotify')} checked={profileDraft.notifications} disabled={!ready}
              onChange={(checked) => { setProfileDraft({ ...profileDraft, notifications: checked }) }}
            />
            <Checkbox
              label={t('clickSound')} checked={profileDraft.clickSound} disabled={!ready}
              onChange={(checked) => { setProfileDraft({ ...profileDraft, clickSound: checked }) }}
            />
            <Checkbox
              label={t('lockScreen')} checked={profileDraft.lockScreen} disabled={!ready}
              onChange={(checked) => { setProfileDraft({ ...profileDraft, lockScreen: checked }) }}
            />
          </div>}
        </section>
      )}

      <details className={css.detailsCard} data-pet-desktop-only={isWebCarrier === true ? 'true' : undefined}>
        <summary>
          <span>{t('placement')}</span>
          {isWebCarrier === true && (
            <span className={`${css.statusPill} ${css.webDesktopSummaryBadge}`}>{t('webDesktopOnlyBadge')}</span>
          )}
        </summary>
        <div className={css.detailsBody}>
          <span className={css.hint}>{t('placementHint')}</span>
          <div className={css.form}>
            {(['x', 'y'] as const).map(field => <label key={field} htmlFor={`${fieldId}-placement-${field}`}>
              {t(field)}
              <Input
                id={`${fieldId}-placement-${field}`} type="number" step={1} disabled={!ready}
                value={placementDraftText[field] ?? String((placement ?? data.placement)[field])}
                onChange={(event) => {
                  const raw = event.target.value
                  setPlacementDraftText({ ...placementDraftText, [field]: raw })
                  const trimmed = raw.trim()
                  const parsed = trimmed.length > 0 ? Number(trimmed) : Number.NaN
                  setPlacement({ ...(placement ?? data.placement), [field]: parsed })
                }}
                onBlur={() => {
                  const raw = placementDraftText[field]
                  if (raw === undefined) return
                  const trimmed = raw.trim()
                  if (trimmed.length > 0 && Number.isFinite(Number(trimmed))) {
                    setPlacementDraftText({
                      ...(field !== 'x' && placementDraftText.x !== undefined ? { x: placementDraftText.x } : {}),
                      ...(field !== 'y' && placementDraftText.y !== undefined ? { y: placementDraftText.y } : {}),
                    })
                  }
                }}
              />
            </label>)}
          </div>
          <div className={css.toolbar}>
            <Button
              size="sm" variant="primary"
              disabled={!ready || placement === null || !Object.values(placement).every(Number.isInteger)
                || placement.width <= 0 || placement.height <= 0}
              title={placement === null ? t('disabledHintModifyPlacementToSave') : undefined}
              onClick={() => {
                if (placement === null) return
                void update({ placement }).then((ok) => {
                  if (ok) {
                    setPlacement(null)
                    setPlacementDraftText({})
                  }
                })
              }}
            >
              {t('savePlacement')}
            </Button>
          </div>
        </div>
      </details>
    </>}
  </main></div>
}
