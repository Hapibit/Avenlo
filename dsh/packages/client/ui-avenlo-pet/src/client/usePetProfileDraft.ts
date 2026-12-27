/** Profile draft state, validation, and optimistic save hook for the pet settings page. */
import { useCallback, useEffect, useMemo, type RefObject } from 'react'
import type { PetProfile, PetUpdate, PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type { PetKey } from './locales.ts'
import type { PetPageFeedbackScope } from './pet-page-handlers.ts'
import { DEFAULT_PET_SIZE_PX } from './pet-size.ts'
import { usePetDraft } from './PetAppearanceSection.tsx'
import {
  DEFAULT_WHISPER_INTERVAL,
  type WhisperInterval,
  type WhisperIntervalDraft,
} from './PetProactiveSection.tsx'
import type { PetCollectionView } from './types.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** Optimistic pet or collection revision does not match persisted state. */
    'pet/revision-conflict': Record<string, never>
  }
}

const PET_REVISION_CONFLICT_CODE = 'pet/revision-conflict'

function hasPetRevisionConflictCode(value: unknown): boolean | undefined {
  const remote = remoteErrorOf(value)
  if (remote !== undefined) return remote.code === PET_REVISION_CONFLICT_CODE
  if (typeof value === 'object' && value !== null && 'code' in value && typeof value.code === 'string') {
    return value.code === PET_REVISION_CONFLICT_CODE
  }
  return undefined
}

/**
 * Determine whether a failed pet mutation represents an optimistic revision conflict.
 * Prefers the structured Typert Remote error code (`pet/revision-conflict`), including
 * plain-record errors wrapped in `Error.cause`, and falls back to the legacy message
 * only when no structured code is present.
 * @param error - Unknown thrown error from a pet RPC call.
 * @returns `true` when the error indicates a pet or collection revision conflict.
 */
export function isPetRevisionConflictError(error: unknown): boolean {
  const direct = hasPetRevisionConflictCode(error)
  if (direct !== undefined) return direct
  if (typeof error === 'object' && error !== null && 'cause' in error) {
    const caused = hasPetRevisionConflictCode(error.cause)
    if (caused !== undefined) return caused
  }
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return message.includes('revision conflict')
}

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

export interface UsePetProfileDraftOptions {
  readonly petId: string
  readonly data: PetView | undefined
  readonly collection: PetCollectionView | undefined
  readonly companionNameValue: string | undefined
  readonly latestDataRef: RefObject<PetView | undefined>
  readonly configure: (update: PetUpdate, expected: number, signal: AbortSignal) => Promise<PetView>
  readonly configurePet: (id: string, update: PetUpdate, expected: number, signal: AbortSignal) => Promise<PetView>
  readonly setConfirmedSettingsView: (view: PetView | null) => void
  readonly run: (
    action: (signal: AbortSignal) => Promise<unknown>,
    success: PetKey,
    scope?: PetPageFeedbackScope,
  ) => Promise<boolean>
}

export function usePetProfileDraft({
  petId,
  data,
  collection,
  companionNameValue,
  latestDataRef,
  configure,
  configurePet,
  setConfirmedSettingsView,
  run,
}: UsePetProfileDraftOptions) {
  const [profileEdit, setProfileEdit] = usePetDraft<PetProfile | null>(petId, null)
  const [profileBaseRevision, setProfileBaseRevisionRaw] = usePetDraft<number | null>(petId, null)
  const [profileBaseSnapshot, setProfileBaseSnapshot] = usePetDraft<string | null>(petId, null)
  const [intervalEdit, setIntervalEdit] = usePetDraft<WhisperIntervalDraft | null>(petId, null)
  const [sizePxText, setSizePxTextDraft] = usePetDraft<string | null>(petId, null)
  const [numericProfileDrafts, setNumericProfileDrafts] = usePetDraft<Partial<Record<'sizePercent' | 'offsetX' | 'offsetY', string>>>(petId, {})
  const [gridDrafts, setGridDrafts] = usePetDraft<Partial<Record<string, string>>>(petId, {})
  const [followCompanion, setFollowCompanion] = usePetDraft<boolean>(petId, false)
  const [rawRevisionConflict, setRevisionConflict] = usePetDraft<boolean>(petId, false)

  const setProfileBaseRevision = useCallback((value: number | null): void => {
    setProfileBaseRevisionRaw(value)
    if (value === null) setRevisionConflict(false)
  }, [setProfileBaseRevisionRaw, setRevisionConflict])

  const clearRevisionConflict = useCallback((): void => {
    setRevisionConflict(false)
  }, [setRevisionConflict])

  const currentRevision = data?.revision ?? null
  const currentProfile = data?.profile
  const currentProfileSnapshot = useMemo(
    () => (currentProfile === undefined ? null : JSON.stringify(currentProfile)),
    [currentProfile],
  )
  const profileDraft = profileEdit ?? data?.profile ?? null
  const greetingDraft = profileDraft?.startupGreeting
  const greetingMode = greetingDraft?.mode
    ?? (greetingDraft?.enabled === false ? 'off' : profileDraft?.voiceBroadcast === false ? 'display' : 'speak')
  const greetingLines = greetingDraft?.lines?.map(sanitizeGreetingLine).filter(Boolean)
  const greetingLineError: PetKey | undefined = (greetingLines?.length ?? 0) > 20 ? 'startupGreetingTooMany'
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
      setProfileBaseRevisionRaw(currentRevision)
      setRevisionConflict(false)
    }
  }, [
    currentRevision, currentProfileSnapshot, profileBaseRevision,
    profileBaseSnapshot, setProfileBaseRevisionRaw, setRevisionConflict,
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
      setRevisionConflict(false)
      try {
        await writeProfile(profile, baseRevision, signal)
      } catch (error) {
        const latest = latestDataRef.current
        if (
          isPetRevisionConflictError(error)
          && latest !== undefined
          && baseSnapshot !== null
          && latest.revision !== baseRevision
          && JSON.stringify(latest.profile) === baseSnapshot
        ) {
          try {
            await writeProfile(profile, latest.revision, signal)
          } catch (retryError) {
            setRevisionConflict(isPetRevisionConflictError(retryError))
            throw retryError
          }
        } else {
          setRevisionConflict(isPetRevisionConflictError(error))
          throw error
        }
      }
      setRevisionConflict(false)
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

  return {
    profileEdit,
    setProfileEdit,
    profileBaseRevision,
    setProfileBaseRevision,
    revisionConflict: rawRevisionConflict && profileBaseRevision !== null,
    clearRevisionConflict,
    profileBaseSnapshot,
    setProfileBaseSnapshot,
    intervalEdit,
    setIntervalEdit,
    sizePxText,
    setSizePxText,
    setSizePxTextDraft,
    numericProfileDrafts,
    setNumericProfileDrafts,
    gridDrafts,
    setGridDrafts,
    followCompanion,
    setFollowCompanion,
    profileDraft,
    setProfileDraft,
    greetingDraft,
    greetingMode,
    greetingLines,
    greetingLineError,
    displayedSizeText,
    parsedSizePx,
    validSizePx,
    validSizePercent,
    validOffsetX,
    validOffsetY,
    validPhysics,
    validFrequency,
    validPetName,
    savedAutomatic,
    currentIntervalEdit,
    hasUnsavedChanges,
    automatic,
    validAutomaticInterval,
    validProfile,
    setWhisperInterval,
    editNumericProfileField,
    blurNumericProfileField,
    writeProfile,
    saveProfile,
  }
}
