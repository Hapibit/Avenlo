/** Proactive chat, companion vibe presets, voice broadcast, automatic whisper, and hotkey controls. */
import { memo, useEffect, useMemo, useRef, type ChangeEvent, type KeyboardEvent } from 'react'
import { isImeComposing, pickDefined } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { Button, Input, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PetOrganizeUserRules, PetProfile, PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { NS, PetKey } from './locales.ts'
import { usePetDraft } from './PetAppearanceSection.tsx'
import { formatPetFailureDetail } from './pet-error.ts'
import { PetOrganizerLedgerSection } from './PetOrganizerLedgerSection.tsx'
import { PetOrganizerRulesSection } from './PetOrganizerRulesSection.tsx'
import { PetSelectMenu } from './PetSelectMenu.tsx'
import type { PetPageInjected } from './types.ts'
import css from './PetPage.module.css'

/** Four-tier companion vibe preset supported by PetPage and `avenloPetUi.setProactiveSettings`. */
export type PetVibePresetChoice = 'focus-silent' | 'quiet-companion' | 'normal-buddy' | 'chatty-clingy'

/** Optional proactive budget and confirmed settings summary returned by `avenloPetUi.setProactiveSettings`. */
export interface PetProactiveSettingsSummary {
  readonly ok: boolean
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
  readonly dailyTurnsUsed: number
  readonly dailyTokensUsed: number
  readonly dailyMaxTurns: number
  readonly dailyMaxTokens: number
}

/** Confirmed proactive/ambient settings patch synchronized locally after RPC persistence. */
export interface ConfirmedProactiveSettingsPatch {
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
}

/** Optional proactive profile fields overlaid on `PetProfile`. */
export interface PetProactiveProfileFields {
  proactiveChat?: {
    enabled: boolean
    vibePreset: PetVibePresetChoice
    dailyMaxTurns?: number | undefined
    dailyMaxTokens?: number | undefined
    voiceEnabled?: boolean | undefined
    voiceHotkey?: string | undefined
  } | undefined
  ambientSightEnabled?: boolean | undefined
  desktopInteraction?: {
    desktopWatchEnabled?: boolean | undefined
    warehouseDir?: string | undefined
    organizeRules?: PetOrganizeUserRules | undefined
    edgePeekEnabled?: boolean | undefined
    windowSupervisorEnabled?: boolean | undefined
  } | undefined
}

/** Automatic whisper preferences persisted immediately on change. */
export type WhisperPreferences = Pick<PetProfile, 'automaticWhisper' | 'voiceBroadcast'>

/** Minimum and maximum automatic whisper interval bounds in minutes. */
export type WhisperInterval = Pick<NonNullable<PetProfile['automaticWhisper']>, 'minMinutes' | 'maxMinutes'>

/** Draft wrapper anchoring automatic whisper edits against saved min/max bounds across unrelated revisions. */
export interface WhisperIntervalDraft {
  readonly baseMin: number
  readonly baseMax: number
  readonly interval: WhisperInterval
}

/** Default automatic whisper interval range when none is saved yet. */
export const DEFAULT_WHISPER_INTERVAL: WhisperInterval = { minMinutes: 60, maxMinutes: 180 }

const VOICE_SETTINGS_SECTION = 'avenlo-voice'
const PROACTIVE_SYNC_EVENT = 'avenlo:proactive-settings-sync'
const VIBE_PRESET_ITEMS: readonly { readonly preset: PetVibePresetChoice; readonly labelKey: PetKey; readonly descKey: PetKey }[] = [
  { preset: 'focus-silent', labelKey: 'vibePresetFocusSilent', descKey: 'vibeDescFocusSilent' },
  { preset: 'quiet-companion', labelKey: 'vibePresetQuietCompanion', descKey: 'vibeDescQuietCompanion' },
  { preset: 'normal-buddy', labelKey: 'vibePresetNormalBuddy', descKey: 'vibeDescNormalBuddy' },
  { preset: 'chatty-clingy', labelKey: 'vibePresetChattyClingy', descKey: 'vibeDescChattyClingy' },
]

/** Props consumed by `PetProactiveSection`. */
export interface PetProactiveSectionProps {
  readonly petId: string
  readonly fieldId: string
  readonly data: PetView
  readonly ready: boolean
  readonly isWebCarrier?: boolean | undefined
  readonly t: TranslateNS<typeof NS>
  readonly openSection?: (section: string) => void
  readonly feedbackScope: 'page' | 'growth' | 'whisper' | 'proactive'
  readonly feedback: PetKey | null
  readonly failed: boolean
  readonly failureDetail: string | null
  readonly savedAutomatic: PetProfile['automaticWhisper'] | undefined
  readonly currentIntervalEdit: WhisperIntervalDraft | null
  readonly automatic: WhisperInterval
  readonly validAutomaticInterval: boolean
  readonly profileBaseRevision: number | null
  readonly profileEdit: PetProfile | null
  readonly setIntervalEdit: (value: WhisperIntervalDraft | null) => void
  readonly setWhisperInterval: (interval: WhisperInterval) => void
  readonly setProfileBaseRevision: (value: number | null) => void
  readonly setProfileEdit: (value: PetProfile | null) => void
  readonly writeProfile: (profile: Partial<PetProfile>, revision: number, signal: AbortSignal) => Promise<number>
  readonly run: (
    action: (signal: AbortSignal) => Promise<unknown>,
    success: PetKey,
    scope?: 'whisper' | 'proactive',
  ) => Promise<boolean>
  readonly onProactiveSettingsConfirmed?: ((patch: ConfirmedProactiveSettingsPatch) => void) | undefined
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
  readonly previewOrganizeFiles?: PetPageInjected['previewOrganizeFiles'] | undefined
  readonly previewOrganizePlan?: PetPageInjected['previewOrganizePlan'] | undefined
  readonly organizeFiles?: PetPageInjected['organizeFiles'] | undefined
  readonly listOrganizedEntries?: PetPageInjected['listOrganizedEntries'] | undefined
  readonly listOrganizeCategories?: PetPageInjected['listOrganizeCategories'] | undefined
  readonly openOrganizedEntry?: PetPageInjected['openOrganizedEntry'] | undefined
  readonly refileOrganizedEntry?: PetPageInjected['refileOrganizedEntry'] | undefined
  readonly undoOrganizedEntry?: PetPageInjected['undoOrganizedEntry'] | undefined
}

export function applyConfirmedProactiveToProfile(
  profile: PetProfile,
  patch: ConfirmedProactiveSettingsPatch,
  defaultEnabled?: boolean,
): PetProfile {
  const existing = profile.proactiveChat
  const nextVibe = patch.vibePreset ?? existing?.vibePreset ?? 'normal-buddy'
  const nextProactiveChat = {
    ...(existing ?? {}),
    enabled: patch.enabled ?? existing?.enabled ?? defaultEnabled ?? (nextVibe !== 'focus-silent'),
    vibePreset: nextVibe,
    ...(patch.voiceEnabled === undefined ? {} : { voiceEnabled: patch.voiceEnabled }),
    ...(patch.voiceHotkey === undefined ? {} : { voiceHotkey: patch.voiceHotkey }),
  }
  const existingDesktop = profile.desktopInteraction
  const hasDesktopPatch = patch.desktopWatchEnabled !== undefined
    || patch.warehouseDir !== undefined
    || patch.organizeRules !== undefined
    || patch.edgePeekEnabled !== undefined
    || patch.windowSupervisorEnabled !== undefined
  const nextDesktopInteraction = {
    ...(existingDesktop ?? {}),
    ...(patch.desktopWatchEnabled === undefined ? {} : { desktopWatchEnabled: patch.desktopWatchEnabled }),
    ...(patch.warehouseDir === undefined ? {} : { warehouseDir: patch.warehouseDir }),
    ...(patch.organizeRules === undefined ? {} : { organizeRules: patch.organizeRules }),
    ...(patch.edgePeekEnabled === undefined ? {} : { edgePeekEnabled: patch.edgePeekEnabled }),
    ...(patch.windowSupervisorEnabled === undefined ? {} : { windowSupervisorEnabled: patch.windowSupervisorEnabled }),
  }
  return {
    ...profile,
    ...(patch.ambientSightEnabled === undefined ? {} : { ambientSightEnabled: patch.ambientSightEnabled }),
    ...(existing !== undefined
      || patch.enabled !== undefined
      || patch.vibePreset !== undefined
      || patch.voiceEnabled !== undefined
      || patch.voiceHotkey !== undefined
      ? { proactiveChat: nextProactiveChat }
      : {}),
    ...(existingDesktop !== undefined || hasDesktopPatch
      ? { desktopInteraction: nextDesktopInteraction }
      : {}),
  }
}

/**
 * Proactive companion vibe, voice broadcast, global hotkey, and automatic whisper settings section.
 * @param props Active pet view, interval draft state, locale translator, and persistence callbacks.
 * @returns Proactive chat and whisper settings items rendered inside the settings list.
 */
export const PetProactiveSection = memo(function PetProactiveSection({
  petId,
  fieldId,
  data,
  ready,
  isWebCarrier,
  t,
  openSection,
  feedbackScope,
  feedback,
  failed,
  failureDetail,
  savedAutomatic,
  currentIntervalEdit,
  automatic,
  validAutomaticInterval,
  profileBaseRevision,
  profileEdit,
  setIntervalEdit,
  setWhisperInterval,
  setProfileBaseRevision,
  setProfileEdit,
  writeProfile,
  run,
  onProactiveSettingsConfirmed,
  setProactiveSettings,
  previewOrganizeFiles,
  previewOrganizePlan,
  organizeFiles,
  listOrganizedEntries,
  listOrganizeCategories,
  openOrganizedEntry,
  refileOrganizedEntry,
  undoOrganizedEntry,
}: PetProactiveSectionProps): React.JSX.Element {
  const [minDraft, setMinDraft] = usePetDraft<string | null>(petId, null)
  const [maxDraft, setMaxDraft] = usePetDraft<string | null>(petId, null)
  const [warehouseDraft, setWarehouseDraft] = usePetDraft<string | null>(petId, null)
  const warehouseComposingRef = useRef(false)
  useEffect(() => {
    if (currentIntervalEdit === null) {
      if (minDraft !== null) setMinDraft(null)
      if (maxDraft !== null) setMaxDraft(null)
    }
  }, [currentIntervalEdit, minDraft, maxDraft, setMinDraft, setMaxDraft])

  const saveWhisperPreference = (profile: WhisperPreferences, commitInterval = false): void => {
    void run(async (signal) => {
      const revision = await writeProfile(profile, data.revision, signal)
      if (commitInterval) setIntervalEdit(null)
      else if (currentIntervalEdit !== null) setIntervalEdit(currentIntervalEdit)
      if (profileBaseRevision !== data.revision) return
      setProfileBaseRevision(revision)
      if (profileEdit !== null) setProfileEdit({ ...profileEdit, ...profile })
    }, 'whisperSaved', 'whisper')
  }

  const saveProactivePreferenceAsync = (
    profile: PetProactiveProfileFields,
    rpcPatch: {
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
    },
    onSuccess?: () => void,
    successKey: PetKey = 'proactiveSaved',
  ): Promise<boolean> => run(async (signal) => {
    if (setProactiveSettings !== undefined) {
      const summary = await setProactiveSettings({ petId, ...rpcPatch }, signal)
      if (!summary.ok) {
        throw new Error('pet: proactive settings update rejected')
      }
      signal.throwIfAborted()
      const confirmedPatch: ConfirmedProactiveSettingsPatch = pickDefined({
        enabled: summary.enabled ?? rpcPatch.enabled,
        vibePreset: summary.vibePreset ?? rpcPatch.vibePreset,
        ambientSightEnabled: summary.ambientSightEnabled ?? rpcPatch.ambientSightEnabled,
        voiceEnabled: summary.voiceEnabled ?? rpcPatch.voiceEnabled,
        voiceHotkey: summary.voiceHotkey ?? rpcPatch.voiceHotkey,
        desktopWatchEnabled: summary.desktopWatchEnabled ?? rpcPatch.desktopWatchEnabled,
        warehouseDir: summary.warehouseDir ?? rpcPatch.warehouseDir,
        organizeRules: summary.organizeRules ?? rpcPatch.organizeRules,
        edgePeekEnabled: summary.edgePeekEnabled ?? rpcPatch.edgePeekEnabled,
        windowSupervisorEnabled: summary.windowSupervisorEnabled ?? rpcPatch.windowSupervisorEnabled,
      })
      onProactiveSettingsConfirmed?.(confirmedPatch)
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(PROACTIVE_SYNC_EVENT, { detail: { petId, source: 'pet-settings', ...confirmedPatch } }))
      }
      onSuccess?.()
      return
    }
    const profileUpdate: Partial<PetProfile> = profile as Partial<PetProfile>
    const revision = await writeProfile(profileUpdate, data.revision, signal)
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(PROACTIVE_SYNC_EVENT, { detail: { petId, source: 'pet-settings', ...rpcPatch } }))
    }
    if (currentIntervalEdit !== null) setIntervalEdit(currentIntervalEdit)
    onSuccess?.()
    if (profileBaseRevision !== data.revision) return
    setProfileBaseRevision(revision)
    if (profileEdit !== null) setProfileEdit({ ...profileEdit, ...profileUpdate })
  }, successKey, 'proactive')

  const saveProactivePreference = (
    profile: PetProactiveProfileFields,
    rpcPatch: Parameters<typeof saveProactivePreferenceAsync>[1],
    onSuccess?: () => void,
    successKey?: PetKey,
  ): void => {
    void saveProactivePreferenceAsync(profile, rpcPatch, onSuccess, successKey)
  }

  const currentProactive = (data.profile as PetProfile & PetProactiveProfileFields).proactiveChat
  const currentDesktop = (data.profile as PetProfile & PetProactiveProfileFields).desktopInteraction
  const ambientSightEnabled = (data.profile as PetProfile & PetProactiveProfileFields).ambientSightEnabled ?? false
  const desktopWatchEnabled = currentDesktop?.desktopWatchEnabled ?? false
  const savedWarehouseDir = currentDesktop?.warehouseDir ?? ''
  const edgePeekEnabled = currentDesktop?.edgePeekEnabled ?? false
  const windowSupervisorEnabled = currentDesktop?.windowSupervisorEnabled ?? false
  const commitWarehouseDraft = (): void => {
    if (warehouseDraft === null) return
    const trimmed = warehouseDraft.trim()
    if (trimmed === savedWarehouseDir) {
      setWarehouseDraft(null)
      return
    }
    saveProactivePreference({
      desktopInteraction: {
        ...currentDesktop,
        warehouseDir: trimmed,
      },
    }, { warehouseDir: trimmed }, () => { setWarehouseDraft(null) })
  }
  const activePreset = currentProactive?.vibePreset ?? 'normal-buddy'
  const voiceEnabled = activePreset === 'focus-silent' ? false : (currentProactive?.voiceEnabled ?? true)
  const activeHotkey = currentProactive?.voiceHotkey ?? 'Alt+Space'
  const hotkeyOptions = useMemo(() => [
    { value: 'Alt+Space', label: t('voiceHotkeyAltSpace') },
    { value: 'CommandOrControl+Shift+V', label: t('voiceHotkeyCtrlShiftV') },
    { value: 'F9', label: t('voiceHotkeyF9') },
    { value: '', label: t('voiceHotkeyOff') },
    ...(
      ['Alt+Space', 'CommandOrControl+Shift+V', 'F9', ''].includes(activeHotkey)
        ? []
        : [{ value: activeHotkey, label: activeHotkey }]
    ),
  ], [activeHotkey, t])

  const visibleFailureDetail = failureDetail !== null && feedback !== null
    ? formatPetFailureDetail(failureDetail, t(feedback))
    : null

  const actionsRef = useRef({
    activePreset,
    currentProactive,
    currentDesktop,
    voiceEnabled,
    validAutomaticInterval,
    automatic,
    savedAutomatic,
    minDraft,
    maxDraft,
    setMinDraft,
    setMaxDraft,
    setWhisperInterval,
    setWarehouseDraft,
    commitWarehouseDraft,
    saveProactivePreference,
    saveProactivePreferenceAsync,
    saveWhisperPreference,
  })
  actionsRef.current = {
    activePreset,
    currentProactive,
    currentDesktop,
    voiceEnabled,
    validAutomaticInterval,
    automatic,
    savedAutomatic,
    minDraft,
    maxDraft,
    setMinDraft,
    setMaxDraft,
    setWhisperInterval,
    setWarehouseDraft,
    commitWarehouseDraft,
    saveProactivePreference,
    saveProactivePreferenceAsync,
    saveWhisperPreference,
  }

  const handlers = useMemo(() => ({
    onProactiveChatChange: (checked: boolean) => {
      const a = actionsRef.current
      a.saveProactivePreference({
        proactiveChat: {
          enabled: checked,
          vibePreset: a.activePreset,
          ...(a.currentProactive?.voiceEnabled === undefined ? {} : { voiceEnabled: a.currentProactive.voiceEnabled }),
          ...(a.currentProactive?.voiceHotkey === undefined ? {} : { voiceHotkey: a.currentProactive.voiceHotkey }),
        },
      }, { enabled: checked, vibePreset: a.activePreset })
    },
    onProactiveVoiceChange: (checked: boolean) => {
      const a = actionsRef.current
      a.saveProactivePreference({
        proactiveChat: {
          enabled: a.currentProactive?.enabled ?? true,
          vibePreset: a.activePreset,
          voiceEnabled: checked,
          ...(a.currentProactive?.voiceHotkey === undefined ? {} : { voiceHotkey: a.currentProactive.voiceHotkey }),
        },
      }, { voiceEnabled: checked })
    },
    onWhisperEnabledChange: (checked: boolean) => {
      const a = actionsRef.current
      const interval = a.validAutomaticInterval ? a.automatic : a.savedAutomatic ?? DEFAULT_WHISPER_INTERVAL
      a.saveWhisperPreference({
        automaticWhisper: {
          minMinutes: interval.minMinutes,
          maxMinutes: interval.maxMinutes,
          enabled: checked,
        },
      }, a.validAutomaticInterval)
    },
    onVoiceBroadcastChange: (checked: boolean) => {
      actionsRef.current.saveWhisperPreference({ voiceBroadcast: checked })
    },
    onWhisperMinChange: (event: ChangeEvent<HTMLInputElement>) => {
      const a = actionsRef.current
      const raw = event.target.value
      a.setMinDraft(raw)
      const trimmed = raw.trim()
      a.setWhisperInterval({ minMinutes: trimmed.length > 0 ? Number(trimmed) : Number.NaN, maxMinutes: a.automatic.maxMinutes })
    },
    onWhisperMinBlur: () => {
      const a = actionsRef.current
      if (a.minDraft !== null && a.minDraft.trim().length > 0 && Number.isFinite(Number(a.minDraft.trim()))) {
        a.setMinDraft(null)
      }
    },
    onWhisperMaxChange: (event: ChangeEvent<HTMLInputElement>) => {
      const a = actionsRef.current
      const raw = event.target.value
      a.setMaxDraft(raw)
      const trimmed = raw.trim()
      a.setWhisperInterval({ minMinutes: a.automatic.minMinutes, maxMinutes: trimmed.length > 0 ? Number(trimmed) : Number.NaN })
    },
    onWhisperMaxBlur: () => {
      const a = actionsRef.current
      if (a.maxDraft !== null && a.maxDraft.trim().length > 0 && Number.isFinite(Number(a.maxDraft.trim()))) {
        a.setMaxDraft(null)
      }
    },
    onVoiceHotkeyChange: (nextHotkey: string) => {
      const a = actionsRef.current
      a.saveProactivePreference({
        proactiveChat: {
          enabled: a.currentProactive?.enabled ?? true,
          vibePreset: a.activePreset,
          voiceEnabled: a.voiceEnabled,
          voiceHotkey: nextHotkey,
        },
      }, { voiceHotkey: nextHotkey })
    },
    onAmbientSightChange: (checked: boolean) => {
      actionsRef.current.saveProactivePreference({ ambientSightEnabled: checked }, { ambientSightEnabled: checked })
    },
    onDesktopWatchChange: (checked: boolean) => {
      const a = actionsRef.current
      a.saveProactivePreference(
        { desktopInteraction: { ...a.currentDesktop, desktopWatchEnabled: checked } },
        { desktopWatchEnabled: checked },
      )
    },
    onWarehouseCompositionStart: () => { warehouseComposingRef.current = true },
    onWarehouseCompositionEnd: () => { warehouseComposingRef.current = false },
    onWarehouseChange: (event: ChangeEvent<HTMLInputElement>) => {
      actionsRef.current.setWarehouseDraft(event.target.value)
    },
    onCommitWarehouse: () => { actionsRef.current.commitWarehouseDraft() },
    onWarehouseKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
      const composing = warehouseComposingRef.current || isImeComposing(event)
      if (event.key === 'Enter' && !composing) {
        event.preventDefault()
        actionsRef.current.commitWarehouseDraft()
      }
    },
    onSaveOrganizeRules: (rules: PetOrganizeUserRules) => {
      const a = actionsRef.current
      return a.saveProactivePreferenceAsync({
        desktopInteraction: { ...a.currentDesktop, organizeRules: rules },
      }, { organizeRules: rules }, undefined, 'organizerRulesSaved')
    },
    onEdgePeekChange: (checked: boolean) => {
      const a = actionsRef.current
      a.saveProactivePreference(
        { desktopInteraction: { ...a.currentDesktop, edgePeekEnabled: checked } },
        { edgePeekEnabled: checked },
      )
    },
    onWindowSupervisorChange: (checked: boolean) => {
      const a = actionsRef.current
      a.saveProactivePreference(
        { desktopInteraction: { ...a.currentDesktop, windowSupervisorEnabled: checked } },
        { windowSupervisorEnabled: checked },
      )
    },
  }), [])

  const desktopOnlyDisabled = !ready || isWebCarrier === true

  return <>
    <div className={css.settingItem}>
      <div className={css.switchRow}>
        <div className={css.settingMeta}>
          <span className={css.switchTitle}>{t('proactiveChatFeature')}</span>
          <small className={css.hint}>{t('proactiveChatHint')}</small>
        </div>
        <Switch
          label={t('proactiveChatFeature')}
          checked={activePreset === 'focus-silent' ? false : (currentProactive?.enabled ?? true)}
          disabled={!ready || activePreset === 'focus-silent'}
          onChange={handlers.onProactiveChatChange}
        />
      </div>
      <div className={css.subPanel}>
        <div className={css.settingMeta}>
          <span className={css.fieldLabel}>{t('vibePresetLabel')}</span>
          <fieldset
            className={css.vibeSegmentWell}
            aria-label={t('vibePresetLabel')}
          >
            {VIBE_PRESET_ITEMS.map(({ preset, labelKey }) => {
              const activeVibe = activePreset === preset
              return (
                <button
                  key={preset}
                  type="button"
                  className={css.vibeSegmentOption}
                  aria-pressed={activeVibe}
                  disabled={!ready}
                  onClick={() => {
                    saveProactivePreference({
                      proactiveChat: {
                        enabled: preset === 'focus-silent' ? false : (currentProactive?.enabled ?? true),
                        vibePreset: preset,
                        voiceEnabled: preset === 'focus-silent' ? false : (currentProactive?.voiceEnabled ?? true),
                        ...(currentProactive?.voiceHotkey === undefined ? {} : { voiceHotkey: currentProactive.voiceHotkey }),
                      },
                    }, { vibePreset: preset })
                  }}
                >
                  {t(labelKey)}
                </button>
              )
            })}
          </fieldset>
          <small className={css.hint}>
            {t(VIBE_PRESET_ITEMS.find(item => item.preset === activePreset)?.descKey ?? 'vibeDescNormalBuddy')}
          </small>
        </div>
        <div className={css.switchRow}>
          <div className={css.settingMeta}>
            <span className={css.switchTitle}>{t('proactiveVoiceEnabled')}</span>
            <small className={css.hint}>{t(openSection === undefined ? 'voiceBroadcastHint' : 'pausedSpeechHint')}</small>
          </div>
          <Switch
            label={t('proactiveVoiceEnabled')}
            checked={voiceEnabled}
            disabled={!ready || activePreset === 'focus-silent'}
            onChange={handlers.onProactiveVoiceChange}
          />
        </div>
        {feedbackScope === 'proactive' && feedback !== null && (
          <p role={failed ? 'alert' : 'status'} className={css.feedback} data-tone={failed ? 'error' : undefined}>
            {t(feedback)}{visibleFailureDetail !== null && <span data-pet-failure-detail=""> {visibleFailureDetail}</span>}
          </p>
        )}
      </div>
    </div>

    <div className={css.settingItem}>
      <div className={css.switchRow}>
        <div className={css.settingMeta}>
          <span className={css.switchTitle}>{t('whisperFeature')}</span>
        </div>
        <Switch
          label={t('whisperFeature')}
          checked={savedAutomatic?.enabled ?? false}
          disabled={!ready || (!validAutomaticInterval && savedAutomatic?.enabled !== true)}
          onChange={handlers.onWhisperEnabledChange}
        />
      </div>
      <div className={css.subPanel}>
        <div className={css.switchRow}>
          <div className={css.broadcastLabelGroup}>
            <span className={css.switchTitle}>{t('voiceBroadcast')}</span>
            {openSection !== undefined && (
              <button type="button" className={css.subtleActionBtn} onClick={() => { openSection(VOICE_SETTINGS_SECTION) }}>
                {t('voiceBroadcastSettings')}
              </button>
            )}
          </div>
          <Switch
            label={t('voiceBroadcast')}
            checked={data.profile.voiceBroadcast ?? false}
            disabled={!ready}
            onChange={handlers.onVoiceBroadcastChange}
          />
        </div>
        {!validAutomaticInterval && <small role="alert" className={css.hint}>{t('whisperIntervalInvalid')}</small>}
        {feedbackScope === 'whisper' && feedback !== null && (
          <p role={failed ? 'alert' : 'status'} className={css.feedback} data-tone={failed ? 'error' : undefined}>
            {t(feedback)}{visibleFailureDetail !== null && <span data-pet-failure-detail=""> {visibleFailureDetail}</span>}
          </p>
        )}
        <div className={css.flatSubSection} data-invalid={!validAutomaticInterval || undefined}>
          <span className={css.fieldLabel}>{t('whisperIntervalAdvanced')}</span>
          <small className={css.hint}>{t('whisperScheduleHint')}</small>
          <small className={css.hint}>{t('whisperManualHint')}</small>
          <div className={css.fieldGrid}>
            {([
              {
                id: `${fieldId}-whisper-min`,
                labelKey: 'whisperMinimum',
                min: 2,
                max: 35790,
                value: minDraft ?? String(automatic.minMinutes),
                onChange: handlers.onWhisperMinChange,
                onBlur: handlers.onWhisperMinBlur,
              },
              {
                id: `${fieldId}-whisper-max`,
                labelKey: 'whisperMaximum',
                min: 3,
                max: 35791,
                value: maxDraft ?? String(automatic.maxMinutes),
                onChange: handlers.onWhisperMaxChange,
                onBlur: handlers.onWhisperMaxBlur,
              },
            ] as const).map(item => (
              <label key={item.id} htmlFor={item.id} className={css.field}>
                <span className={css.fieldLabel}>{t(item.labelKey)}</span>
                <Input
                  id={item.id}
                  type="number"
                  min={item.min}
                  max={item.max}
                  value={item.value}
                  disabled={!ready}
                  onChange={item.onChange}
                  onBlur={item.onBlur}
                />
              </label>
            ))}
          </div>
        </div>
      </div>
    </div>

    {isWebCarrier !== true && <>
      <section className={css.flatSection}>
        <div className={css.sectionHeader}>
          <h3 className={css.sectionTitle}>{t('voiceHotkeyLabel')}</h3>
        </div>
        <div className={css.sectionBody}>
          <PetSelectMenu
            label={t('voiceHotkeyLabel')}
            value={activeHotkey}
            options={hotkeyOptions}
            disabled={desktopOnlyDisabled}
            onChange={handlers.onVoiceHotkeyChange}
          />
          <small className={css.hint}>{t('voiceHotkeyHint')}</small>
        </div>
      </section>

      <section className={css.flatSection}>
        <div className={css.sectionHeader}>
          <h3 className={css.sectionTitle}>{t('desktopInteractionTitle')}</h3>
        </div>
        <div className={css.sectionBody}>
          {([
            {
              key: 'ambientSightEnabled',
              labelKey: 'ambientSightEnabled',
              hintKey: 'ambientSightHint',
              checked: ambientSightEnabled,
              onChange: handlers.onAmbientSightChange,
            },
            {
              key: 'desktopWatchEnabled',
              labelKey: 'desktopWatchEnabled',
              hintKey: 'desktopWatchHint',
              checked: desktopWatchEnabled,
              onChange: handlers.onDesktopWatchChange,
            },
          ] as const).map(item => (
            <div key={item.key} className={css.switchRow}>
              <div className={css.settingMeta}>
                <span className={css.switchTitle}>{t(item.labelKey)}</span>
                <small className={css.hint}>{t(item.hintKey)}</small>
              </div>
              <Switch
                label={t(item.labelKey)}
                checked={item.checked}
                disabled={desktopOnlyDisabled}
                onChange={item.onChange}
              />
            </div>
          ))}
          <div className={css.subPanel}>
            <label htmlFor={`${fieldId}-warehouse-dir`} className={css.field}>
              <span className={css.fieldLabel}>{t('warehouseDirLabel')}</span>
              <div className={css.toolbar}>
                <Input
                  id={`${fieldId}-warehouse-dir`}
                  type="text"
                  value={warehouseDraft ?? savedWarehouseDir}
                  placeholder={t('warehouseDirPlaceholder')}
                  disabled={desktopOnlyDisabled}
                  onCompositionStart={handlers.onWarehouseCompositionStart}
                  onCompositionEnd={handlers.onWarehouseCompositionEnd}
                  onChange={handlers.onWarehouseChange}
                  onBlur={handlers.onCommitWarehouse}
                  onKeyDown={handlers.onWarehouseKeyDown}
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={desktopOnlyDisabled || warehouseDraft === null || warehouseDraft.trim() === savedWarehouseDir}
                  title={
                    warehouseDraft === null || warehouseDraft.trim() === savedWarehouseDir
                      ? t('disabledHintModifyPathToSave')
                      : undefined
                  }
                  onClick={handlers.onCommitWarehouse}
                >
                  {t('warehouseDirSave')}
                </Button>
              </div>
              <small className={css.hint}>{t('warehouseDirHint')}</small>
            </label>
            <PetOrganizerRulesSection
              petId={petId}
              fieldId={fieldId}
              ready={!desktopOnlyDisabled}
              savedRules={currentDesktop?.organizeRules}
              warehouseDir={warehouseDraft ?? savedWarehouseDir}
              t={t}
              failureDetail={feedbackScope === 'proactive' && failed && visibleFailureDetail !== null ? visibleFailureDetail : null}
              onSaveRules={handlers.onSaveOrganizeRules}
              {...pickDefined({ previewOrganizeFiles, previewOrganizePlan, organizeFiles, undoOrganizedEntry })}
            />
            <PetOrganizerLedgerSection
              petId={petId}
              fieldId={fieldId}
              ready={!desktopOnlyDisabled}
              warehouseDir={warehouseDraft ?? savedWarehouseDir}
              t={t}
              {...(listOrganizedEntries === undefined ? {} : { listOrganizedEntries })}
              {...(listOrganizeCategories === undefined ? {} : { listOrganizeCategories })}
              {...(openOrganizedEntry === undefined ? {} : { openOrganizedEntry })}
              {...(refileOrganizedEntry === undefined ? {} : { refileOrganizedEntry })}
              {...(undoOrganizedEntry === undefined ? {} : { undoOrganizedEntry })}
            />
            {([
              {
                key: 'edgePeekEnabled',
                labelKey: 'edgePeekEnabled',
                hintKey: 'edgePeekHint',
                checked: edgePeekEnabled,
                onChange: handlers.onEdgePeekChange,
              },
              {
                key: 'windowSupervisorEnabled',
                labelKey: 'windowSupervisorEnabled',
                hintKey: 'windowSupervisorHint',
                checked: windowSupervisorEnabled,
                onChange: handlers.onWindowSupervisorChange,
              },
            ] as const).map(item => (
              <div key={item.key} className={css.switchRow}>
                <div className={css.settingMeta}>
                  <span className={css.switchTitle}>{t(item.labelKey)}</span>
                  <small className={css.hint}>{t(item.hintKey)}</small>
                </div>
                <Switch
                  label={t(item.labelKey)}
                  checked={item.checked}
                  disabled={desktopOnlyDisabled}
                  onChange={item.onChange}
                />
              </div>
            ))}
          </div>
        </div>
      </section>
    </>}
  </>
})
