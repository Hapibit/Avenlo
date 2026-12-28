/**
 * Stable memoized UI event handler factory extracted from `PetPage.tsx`.
 */
import type { ChangeEvent, RefObject } from 'react'
import type { PetProfile, PetUpdate, PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PetKey } from './locales.ts'
import {
  applyConfirmedProactiveToProfile,
  type ConfirmedProactiveSettingsPatch,
  type WhisperInterval,
  type WhisperIntervalDraft,
} from './PetProactiveSection.tsx'
import { buildClientStartupGreeting } from './uuid.ts'

export type PetPageFeedbackScope = 'page' | 'growth' | 'whisper' | 'proactive'

export interface PetPageActionsSnapshot {
  readonly petId: string
  readonly data: PetView | undefined
  readonly profileDraft: PetProfile | null
  readonly profileEdit: PetProfile | null
  readonly profileBaseSnapshot: string | null
  readonly confirmedProactive: { readonly baseRevision: number; readonly patch: ConfirmedProactiveSettingsPatch } | null
  readonly followCompanion: boolean
  readonly companionNameValue: string | undefined
  readonly greetingDraft: PetProfile['startupGreeting']
  readonly greetingLines: string[] | undefined
  readonly gridDrafts: Partial<Record<string, string>>
  readonly setConfirmingPetRemoval: (value: boolean) => void
  readonly setCollectionFailure: (value: string | null) => void
  readonly setNewPetDraftName: (value: string) => void
  readonly setAdding: (value: boolean) => void
  readonly choosePet: (nextId: string) => void
  readonly addSelectedPet: () => Promise<void>
  readonly removeSelectedPet: () => Promise<void>
  readonly toggleEnabled: () => Promise<void>
  readonly handleResumeFromPanicSilence: () => Promise<void>
  readonly setFollowCompanion: (value: boolean) => void
  readonly setProfileDraft: (value: PetProfile) => void
  readonly setProfileEdit: (value: PetProfile | null) => void
  readonly setSizePxText: (value: string | null) => void
  readonly setSizePxTextDraft: (value: string | null) => void
  readonly setNumericProfileDrafts: (value: Partial<Record<'sizePercent' | 'offsetX' | 'offsetY', string>>) => void
  readonly setGridDrafts: (value: Partial<Record<string, string>>) => void
  readonly setProfileBaseRevision: (value: number | null) => void
  readonly setProfileBaseSnapshot: (value: string | null) => void
  readonly setIntervalEdit: (value: WhisperIntervalDraft | null) => void
  readonly setConfirmedProactive: (
    value: { readonly baseRevision: number; readonly patch: ConfirmedProactiveSettingsPatch } | null,
  ) => void
  readonly editNumericProfileField: (field: 'sizePercent' | 'offsetX' | 'offsetY', raw: string) => void
  readonly blurNumericProfileField: (field: 'sizePercent' | 'offsetX' | 'offsetY') => void
  readonly setWhisperInterval: (interval: WhisperInterval) => void
  readonly writeProfile: (profile: Partial<PetProfile>, revision: number, signal: AbortSignal) => Promise<number>
  readonly update: (
    value: PetUpdate,
    success?: PetKey,
    scope?: 'page' | 'growth',
    expectedRevision?: number,
  ) => Promise<boolean>
  readonly saveProfile: () => void
  readonly run: (action: (signal: AbortSignal) => Promise<unknown>, success: PetKey, scope?: PetPageFeedbackScope) => Promise<boolean>
  readonly previewStartupGreeting: (
    greeting: ReturnType<typeof buildClientStartupGreeting>,
    signal: AbortSignal,
    petId: string,
  ) => Promise<void>
}

/** Build the memoized event handler map backed by `pageActionsRef` for `PetPageBody`. */
export function createPetPageHandlers(pageActionsRef: RefObject<PetPageActionsSnapshot>) {
  return {
    onChoosePet: (nextId: string) => {
      pageActionsRef.current.choosePet(nextId)
    },
    onStartAddPet: () => {
      pageActionsRef.current.setAdding(true)
      pageActionsRef.current.setCollectionFailure(null)
    },
    onSubmitAddPet: () => {
      void pageActionsRef.current.addSelectedPet()
    },
    onGreetingLinesChange: (lines: string[]) => {
      const a = pageActionsRef.current
      if (a.profileDraft === null) return
      a.setProfileDraft({
        ...a.profileDraft,
        startupGreeting: {
          ...a.greetingDraft,
          enabled: a.greetingDraft?.enabled ?? true,
          lines,
        },
      })
    },
    onSetWhisperInterval: (interval: WhisperInterval) => {
      pageActionsRef.current.setWhisperInterval(interval)
    },
    onWriteProfile: (profile: Partial<PetProfile>, revision: number, signal: AbortSignal) => (
      pageActionsRef.current.writeProfile(profile, revision, signal)
    ),
    onRun: (action: (signal: AbortSignal) => Promise<unknown>, success: PetKey, scope?: PetPageFeedbackScope) => (
      pageActionsRef.current.run(action, success, scope)
    ),
    onUpdate: (
      value: PetUpdate,
      success?: PetKey,
      scope?: 'page' | 'growth',
      expectedRevision?: number,
    ) => pageActionsRef.current.update(value, success, scope, expectedRevision),
    onSaveProfile: () => { pageActionsRef.current.saveProfile() },
    onStartRemovePet: () => {
      pageActionsRef.current.setConfirmingPetRemoval(true)
      pageActionsRef.current.setCollectionFailure(null)
    },
    onNewPetNameChange: (event: ChangeEvent<HTMLInputElement>) => {
      pageActionsRef.current.setNewPetDraftName(event.target.value)
    },
    onCancelAddPet: () => { pageActionsRef.current.setAdding(false) },
    onConfirmRemovePet: () => { void pageActionsRef.current.removeSelectedPet() },
    onCancelRemovePet: () => { pageActionsRef.current.setConfirmingPetRemoval(false) },
    onToggleEnabled: () => { void pageActionsRef.current.toggleEnabled() },
    onResumePanic: () => { void pageActionsRef.current.handleResumeFromPanicSilence() },
    onFollowCompanionChange: (checked: boolean) => {
      const a = pageActionsRef.current
      a.setFollowCompanion(checked)
      if (checked && a.companionNameValue && a.profileDraft !== null) {
        a.setProfileDraft({ ...a.profileDraft, name: a.companionNameValue })
      }
    },
    onPetNameChange: (event: ChangeEvent<HTMLInputElement>) => {
      const a = pageActionsRef.current
      if (a.profileDraft === null) return
      if (a.followCompanion) a.setFollowCompanion(false)
      a.setProfileDraft({ ...a.profileDraft, name: event.target.value })
    },
    onSizePxChange: (event: ChangeEvent<HTMLInputElement>) => {
      pageActionsRef.current.setSizePxText(event.target.value)
    },
    onAnchorChange: (nextAnchor: PetProfile['anchor']) => {
      const a = pageActionsRef.current
      if (a.profileDraft === null) return
      a.setProfileDraft({ ...a.profileDraft, anchor: nextAnchor })
    },
    onSizePercentChange: (event: ChangeEvent<HTMLInputElement>) => {
      pageActionsRef.current.editNumericProfileField('sizePercent', event.target.value)
    },
    onSizePercentBlur: () => { pageActionsRef.current.blurNumericProfileField('sizePercent') },
    onOffsetXChange: (event: ChangeEvent<HTMLInputElement>) => {
      pageActionsRef.current.editNumericProfileField('offsetX', event.target.value)
    },
    onOffsetXBlur: () => { pageActionsRef.current.blurNumericProfileField('offsetX') },
    onOffsetYChange: (event: ChangeEvent<HTMLInputElement>) => {
      pageActionsRef.current.editNumericProfileField('offsetY', event.target.value)
    },
    onOffsetYBlur: () => { pageActionsRef.current.blurNumericProfileField('offsetY') },
    onProactiveSettingsConfirmed: (patch: ConfirmedProactiveSettingsPatch) => {
      const a = pageActionsRef.current
      if (a.data === undefined) return
      const nextPatch = { ...(a.confirmedProactive?.patch ?? {}), ...patch }
      a.setConfirmedProactive({
        baseRevision: a.data.revision,
        patch: nextPatch,
      })
      if (a.profileBaseSnapshot !== null) {
        try {
          const parsedBase = JSON.parse(a.profileBaseSnapshot) as PetProfile
          a.setProfileBaseSnapshot(JSON.stringify(applyConfirmedProactiveToProfile(parsedBase, patch, false)))
        } catch (error) {
          if (!(error instanceof SyntaxError)) {
            console.debug('[ui-avenlo-pet] parse profileBaseSnapshot failed:', error)
          }
        }
      }
      if (a.profileEdit !== null) {
        a.setProfileEdit(applyConfirmedProactiveToProfile(a.profileEdit, patch))
      }
    },
    onWorkEnabledChange: (checked: boolean) => {
      const a = pageActionsRef.current
      if (a.profileDraft !== null) a.setProfileDraft({ ...a.profileDraft, workEnabled: checked })
    },
    onFixedChange: (checked: boolean) => {
      const a = pageActionsRef.current
      if (a.profileDraft !== null) a.setProfileDraft({ ...a.profileDraft, fixed: checked })
    },
    onGreetingModeChange: (mode: 'off' | 'display' | 'speak') => {
      const a = pageActionsRef.current
      if (a.profileDraft === null) return
      a.setProfileDraft({ ...a.profileDraft, startupGreeting: { ...a.greetingDraft, enabled: mode !== 'off', mode } })
    },
    onPreviewStartupGreeting: () => {
      const a = pageActionsRef.current
      if (a.profileDraft === null) return
      const name = a.profileDraft.name
      const lines = a.greetingLines
      const currentPetId = a.petId
      void a.run(signal => a.previewStartupGreeting(buildClientStartupGreeting({
        name,
        ...(lines === undefined ? {} : { lines }),
      }), signal, currentPetId), 'startupPreviewDone')
    },
    onGridFieldChange: (fieldKey: string, raw: string) => {
      const a = pageActionsRef.current
      if (a.profileDraft === null) return
      a.setGridDrafts({ ...a.gridDrafts, [fieldKey]: raw })
      const trimmed = raw.trim()
      const parsed = trimmed.length > 0 ? Number(trimmed) : Number.NaN
      if (fieldKey === 'gravity' || fieldKey === 'elasticity' || fieldKey === 'friction' || fieldKey === 'force') {
        a.setProfileDraft({
          ...a.profileDraft,
          physics: { ...a.profileDraft.physics, [fieldKey]: parsed },
        })
      } else if (fieldKey === 'idle' || fieldKey === 'turn' || fieldKey === 'move' || fieldKey === 'action') {
        a.setProfileDraft({
          ...a.profileDraft,
          frequency: { ...a.profileDraft.frequency, [fieldKey]: parsed },
        })
      }
    },
    onGridFieldBlur: (fieldKey: string) => {
      const a = pageActionsRef.current
      const raw = a.gridDrafts[fieldKey]
      if (raw === undefined) return
      const trimmed = raw.trim()
      if (trimmed.length > 0 && Number.isFinite(Number(trimmed))) {
        const nextDrafts: Partial<Record<string, string>> = {}
        for (const [key, val] of Object.entries(a.gridDrafts)) {
          if (key !== fieldKey && val !== undefined) nextDrafts[key] = val
        }
        a.setGridDrafts(nextDrafts)
      }
    },
    onTopBounceChange: (checked: boolean) => {
      const a = pageActionsRef.current
      if (a.profileDraft !== null) {
        a.setProfileDraft({ ...a.profileDraft, physics: { ...a.profileDraft.physics, topBounce: checked } })
      }
    },
    onCollisionShakeChange: (checked: boolean) => {
      const a = pageActionsRef.current
      if (a.profileDraft !== null) {
        a.setProfileDraft({ ...a.profileDraft, physics: { ...a.profileDraft.physics, collisionShake: checked } })
      }
    },
    onNotificationsChange: (checked: boolean) => {
      const a = pageActionsRef.current
      if (a.profileDraft !== null) a.setProfileDraft({ ...a.profileDraft, notifications: checked })
    },
    onClickSoundChange: (checked: boolean) => {
      const a = pageActionsRef.current
      if (a.profileDraft !== null) a.setProfileDraft({ ...a.profileDraft, clickSound: checked })
    },
    onLockScreenChange: (checked: boolean) => {
      const a = pageActionsRef.current
      if (a.profileDraft !== null) a.setProfileDraft({ ...a.profileDraft, lockScreen: checked })
    },
    onDiscardChanges: () => {
      const a = pageActionsRef.current
      a.setFollowCompanion(false)
      a.setProfileEdit(null)
      a.setSizePxTextDraft(null)
      a.setNumericProfileDrafts({})
      a.setGridDrafts({})
      a.setProfileBaseRevision(null)
      a.setProfileBaseSnapshot(null)
      a.setIntervalEdit(null)
    },
  }
}
