/** Proactive chat, companion vibe presets, voice broadcast, automatic whisper, and hotkey controls. */
import { useEffect, useRef } from 'react'
import { Button, Checkbox, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { PetOrganizeUserRules, PetProfile, PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { NS, PetKey } from './locales.ts'
import { usePetDraft } from './PetAppearanceSection.tsx'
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
export function PetProactiveSection({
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
      const confirmedPatch: ConfirmedProactiveSettingsPatch = {
        ...(summary.enabled !== undefined
          ? { enabled: summary.enabled }
          : rpcPatch.enabled === undefined ? {} : { enabled: rpcPatch.enabled }),
        ...(summary.vibePreset !== undefined
          ? { vibePreset: summary.vibePreset }
          : rpcPatch.vibePreset === undefined ? {} : { vibePreset: rpcPatch.vibePreset }),
        ...(summary.ambientSightEnabled !== undefined
          ? { ambientSightEnabled: summary.ambientSightEnabled }
          : rpcPatch.ambientSightEnabled === undefined ? {} : { ambientSightEnabled: rpcPatch.ambientSightEnabled }),
        ...(summary.voiceEnabled !== undefined
          ? { voiceEnabled: summary.voiceEnabled }
          : rpcPatch.voiceEnabled === undefined ? {} : { voiceEnabled: rpcPatch.voiceEnabled }),
        ...(summary.voiceHotkey !== undefined
          ? { voiceHotkey: summary.voiceHotkey }
          : rpcPatch.voiceHotkey === undefined ? {} : { voiceHotkey: rpcPatch.voiceHotkey }),
        ...(summary.desktopWatchEnabled !== undefined
          ? { desktopWatchEnabled: summary.desktopWatchEnabled }
          : rpcPatch.desktopWatchEnabled === undefined ? {} : { desktopWatchEnabled: rpcPatch.desktopWatchEnabled }),
        ...(summary.warehouseDir !== undefined
          ? { warehouseDir: summary.warehouseDir }
          : rpcPatch.warehouseDir === undefined ? {} : { warehouseDir: rpcPatch.warehouseDir }),
        ...(summary.organizeRules !== undefined
          ? { organizeRules: summary.organizeRules }
          : rpcPatch.organizeRules === undefined ? {} : { organizeRules: rpcPatch.organizeRules }),
        ...(summary.edgePeekEnabled !== undefined
          ? { edgePeekEnabled: summary.edgePeekEnabled }
          : rpcPatch.edgePeekEnabled === undefined ? {} : { edgePeekEnabled: rpcPatch.edgePeekEnabled }),
        ...(summary.windowSupervisorEnabled !== undefined
          ? { windowSupervisorEnabled: summary.windowSupervisorEnabled }
          : rpcPatch.windowSupervisorEnabled === undefined ? {} : { windowSupervisorEnabled: rpcPatch.windowSupervisorEnabled }),
      }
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
  const hotkeyOptions = [
    { value: 'Alt+Space', label: t('voiceHotkeyAltSpace') },
    { value: 'CommandOrControl+Shift+V', label: t('voiceHotkeyCtrlShiftV') },
    { value: 'F9', label: t('voiceHotkeyF9') },
    { value: '', label: t('voiceHotkeyOff') },
    ...(
      ['Alt+Space', 'CommandOrControl+Shift+V', 'F9', ''].includes(activeHotkey)
        ? []
        : [{ value: activeHotkey, label: activeHotkey }]
    ),
  ]

  return <>
    <div className={css.settingItem}>
      <div className={css.settingRow}>
        <div className={css.settingMeta}>
          <Checkbox
            label={t('proactiveChatFeature')}
            checked={activePreset === 'focus-silent' ? false : (currentProactive?.enabled ?? true)}
            disabled={!ready || activePreset === 'focus-silent'}
            onChange={(checked) => {
              saveProactivePreference({
                proactiveChat: {
                  enabled: checked,
                  vibePreset: activePreset,
                  ...(currentProactive?.voiceEnabled === undefined ? {} : { voiceEnabled: currentProactive.voiceEnabled }),
                  ...(currentProactive?.voiceHotkey === undefined ? {} : { voiceHotkey: currentProactive.voiceHotkey }),
                },
              }, { enabled: checked, vibePreset: activePreset })
            }}
          />
          <small className={css.hint}>{t('proactiveChatHint')}</small>
        </div>
      </div>
      <div className={css.subPanel}>
        <div className={css.settingMeta}>
          <span className={css.fieldLabel}>{t('vibePresetLabel')}</span>
          <fieldset
            className={css.petTabs}
            aria-label={t('vibePresetLabel')}
            style={{ margin: 0, padding: 0, border: 0, minInlineSize: 0 }}
          >
            {VIBE_PRESET_ITEMS.map(({ preset, labelKey }) => {
              const activeVibe = activePreset === preset
              return (
                <button
                  key={preset}
                  type="button"
                  className={activeVibe ? css.petTabActive : css.petTab}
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
        <div className={css.settingMeta}>
          <Checkbox
            label={t('proactiveVoiceEnabled')}
            checked={voiceEnabled}
            disabled={!ready || activePreset === 'focus-silent'}
            onChange={(checked) => {
              saveProactivePreference({
                proactiveChat: {
                  enabled: currentProactive?.enabled ?? true,
                  vibePreset: activePreset,
                  voiceEnabled: checked,
                  ...(currentProactive?.voiceHotkey === undefined ? {} : { voiceHotkey: currentProactive.voiceHotkey }),
                },
              }, { voiceEnabled: checked })
            }}
          />
          <small className={css.hint}>{t('proactiveVoiceHint')}</small>
        </div>
        {isWebCarrier === true ? (
          <details className={css.detailsCard} data-pet-desktop-only="true">
            <summary>
              <span>{t('voiceHotkeyLabel')}</span>
              <span className={`${css.statusPill} ${css.webDesktopSummaryBadge}`}>{t('webDesktopOnlyBadge')}</span>
            </summary>
            <div className={css.detailsBody}>
              <small className={css.hint}>{t('webDesktopOnlyHint')}</small>
              <PetSelectMenu
                label={t('voiceHotkeyLabel')}
                value={activeHotkey}
                options={hotkeyOptions}
                disabled={!ready}
                onChange={(nextHotkey) => {
                  saveProactivePreference({
                    proactiveChat: {
                      enabled: currentProactive?.enabled ?? true,
                      vibePreset: activePreset,
                      voiceEnabled,
                      voiceHotkey: nextHotkey,
                    },
                  }, { voiceHotkey: nextHotkey })
                }}
              />
              <small className={css.hint}>{t('voiceHotkeyHint')}</small>
            </div>
          </details>
        ) : (
          <div className={css.settingMeta}>
            <PetSelectMenu
              label={t('voiceHotkeyLabel')}
              value={activeHotkey}
              options={hotkeyOptions}
              disabled={!ready}
              onChange={(nextHotkey) => {
                saveProactivePreference({
                  proactiveChat: {
                    enabled: currentProactive?.enabled ?? true,
                    vibePreset: activePreset,
                    voiceEnabled,
                    voiceHotkey: nextHotkey,
                  },
                }, { voiceHotkey: nextHotkey })
              }}
            />
            <small className={css.hint}>{t('voiceHotkeyHint')}</small>
          </div>
        )}
        {feedbackScope === 'proactive' && feedback !== null && (
          <p role={failed ? 'alert' : 'status'} className={css.feedback} data-tone={failed ? 'error' : undefined}>
            {t(feedback)}{failureDetail !== null && <span data-pet-failure-detail=""> {failureDetail}</span>}
          </p>
        )}
      </div>
      <div className={css.builtinBox}>
        <span className={css.fieldLabel}>{t('dropFeedGuideTitle')}</span>
        <p className={css.hint}>{t('dropFeedGuideDesc')}</p>
      </div>
    </div>

    {isWebCarrier === true ? (
      <div className={css.settingItem}>
        <details className={css.detailsCard} data-pet-desktop-only="true">
          <summary>
            <span>{t('desktopInteractionTitle')}</span>
            <span className={`${css.statusPill} ${css.webDesktopSummaryBadge}`}>{t('webDesktopOnlyBadge')}</span>
          </summary>
          <div className={css.detailsBody}>
            <small className={css.hint}>{t('webDesktopOnlyHint')}</small>
            <div className={css.settingMeta}>
              <Checkbox
                label={t('ambientSightEnabled')}
                checked={ambientSightEnabled}
                disabled={!ready}
                onChange={(checked) => {
                  saveProactivePreference({
                    ambientSightEnabled: checked,
                  }, { ambientSightEnabled: checked })
                }}
              />
              <small className={css.hint}>{t('ambientSightHint')}</small>
              <Checkbox
                label={t('desktopWatchEnabled')}
                checked={desktopWatchEnabled}
                disabled={!ready}
                onChange={(checked) => {
                  saveProactivePreference({
                    desktopInteraction: {
                      ...currentDesktop,
                      desktopWatchEnabled: checked,
                    },
                  }, { desktopWatchEnabled: checked })
                }}
              />
              <small className={css.hint}>{t('desktopWatchHint')}</small>
            </div>
            <div className={css.subPanel}>
              <label htmlFor={`${fieldId}-warehouse-dir`} className={css.field}>
                <span className={css.fieldLabel}>{t('warehouseDirLabel')}</span>
                <div className={css.toolbar}>
                  <Input
                    id={`${fieldId}-warehouse-dir`}
                    type="text"
                    value={warehouseDraft ?? savedWarehouseDir}
                    placeholder={t('warehouseDirPlaceholder')}
                    disabled={!ready}
                    onCompositionStart={() => { warehouseComposingRef.current = true }}
                    onCompositionEnd={() => { warehouseComposingRef.current = false }}
                    onChange={(event) => { setWarehouseDraft(event.target.value) }}
                    onBlur={commitWarehouseDraft}
                    onKeyDown={(event) => {
                      const composing = warehouseComposingRef.current
                        || event.nativeEvent.isComposing
                        || Reflect.get(event.nativeEvent, 'keyCode') === 229
                      if (event.key === 'Enter' && !composing) {
                        event.preventDefault()
                        commitWarehouseDraft()
                      }
                    }}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!ready || warehouseDraft === null || warehouseDraft.trim() === savedWarehouseDir}
                    title={(warehouseDraft === null || warehouseDraft.trim() === savedWarehouseDir) ? t('disabledHintModifyPathToSave') : undefined}
                    onClick={commitWarehouseDraft}
                  >
                    {t('warehouseDirSave')}
                  </Button>
                </div>
                <small className={css.hint}>{t('warehouseDirHint')}</small>
              </label>
              <PetOrganizerRulesSection
                petId={petId}
                fieldId={fieldId}
                ready={ready}
                savedRules={currentDesktop?.organizeRules}
                warehouseDir={warehouseDraft ?? savedWarehouseDir}
                t={t}
                failureDetail={feedbackScope === 'proactive' && failed ? failureDetail : null}
                onSaveRules={rules => saveProactivePreferenceAsync({
                  desktopInteraction: {
                    ...currentDesktop,
                    organizeRules: rules,
                  },
                }, { organizeRules: rules }, undefined, 'organizerRulesSaved')}
                {...(previewOrganizeFiles === undefined ? {} : { previewOrganizeFiles })}
              />
              <PetOrganizerLedgerSection
                petId={petId}
                fieldId={fieldId}
                ready={ready}
                warehouseDir={warehouseDraft ?? savedWarehouseDir}
                t={t}
                {...(listOrganizedEntries === undefined ? {} : { listOrganizedEntries })}
                {...(listOrganizeCategories === undefined ? {} : { listOrganizeCategories })}
                {...(openOrganizedEntry === undefined ? {} : { openOrganizedEntry })}
                {...(refileOrganizedEntry === undefined ? {} : { refileOrganizedEntry })}
                {...(undoOrganizedEntry === undefined ? {} : { undoOrganizedEntry })}
              />
              <div className={css.settingMeta}>
                <Checkbox
                  label={t('edgePeekEnabled')}
                  checked={edgePeekEnabled}
                  disabled={!ready}
                  onChange={(checked) => {
                    saveProactivePreference({
                      desktopInteraction: {
                        ...currentDesktop,
                        edgePeekEnabled: checked,
                      },
                    }, { edgePeekEnabled: checked })
                  }}
                />
                <small className={css.hint}>{t('edgePeekHint')}</small>
              </div>
              <div className={css.settingMeta}>
                <Checkbox
                  label={t('windowSupervisorEnabled')}
                  checked={windowSupervisorEnabled}
                  disabled={!ready}
                  onChange={(checked) => {
                    saveProactivePreference({
                      desktopInteraction: {
                        ...currentDesktop,
                        windowSupervisorEnabled: checked,
                      },
                    }, { windowSupervisorEnabled: checked })
                  }}
                />
                <small className={css.hint}>{t('windowSupervisorHint')}</small>
              </div>
            </div>
          </div>
        </details>
      </div>
    ) : (
      <div className={css.settingItem}>
        <div className={css.settingRow}>
          <div className={css.settingMeta}>
            <div className={css.fieldHeaderRow}>
              <span className={css.fieldLabel}>{t('desktopInteractionTitle')}</span>
            </div>
            <Checkbox
              label={t('ambientSightEnabled')}
              checked={ambientSightEnabled}
              disabled={!ready}
              onChange={(checked) => {
                saveProactivePreference({
                  ambientSightEnabled: checked,
                }, { ambientSightEnabled: checked })
              }}
            />
            <small className={css.hint}>{t('ambientSightHint')}</small>
            <Checkbox
              label={t('desktopWatchEnabled')}
              checked={desktopWatchEnabled}
              disabled={!ready}
              onChange={(checked) => {
                saveProactivePreference({
                  desktopInteraction: {
                    ...currentDesktop,
                    desktopWatchEnabled: checked,
                  },
                }, { desktopWatchEnabled: checked })
              }}
            />
            <small className={css.hint}>{t('desktopWatchHint')}</small>
          </div>
        </div>
        <div className={css.subPanel}>
          <label htmlFor={`${fieldId}-warehouse-dir`} className={css.field}>
            <span className={css.fieldLabel}>{t('warehouseDirLabel')}</span>
            <div className={css.toolbar}>
              <Input
                id={`${fieldId}-warehouse-dir`}
                type="text"
                value={warehouseDraft ?? savedWarehouseDir}
                placeholder={t('warehouseDirPlaceholder')}
                disabled={!ready}
                onCompositionStart={() => { warehouseComposingRef.current = true }}
                onCompositionEnd={() => { warehouseComposingRef.current = false }}
                onChange={(event) => { setWarehouseDraft(event.target.value) }}
                onBlur={commitWarehouseDraft}
                onKeyDown={(event) => {
                  const composing = warehouseComposingRef.current
                    || event.nativeEvent.isComposing
                    || Reflect.get(event.nativeEvent, 'keyCode') === 229
                  if (event.key === 'Enter' && !composing) {
                    event.preventDefault()
                    commitWarehouseDraft()
                  }
                }}
              />
              <Button
                size="sm"
                variant="outline"
                disabled={!ready || warehouseDraft === null || warehouseDraft.trim() === savedWarehouseDir}
                title={(warehouseDraft === null || warehouseDraft.trim() === savedWarehouseDir) ? t('disabledHintModifyPathToSave') : undefined}
                onClick={commitWarehouseDraft}
              >
                {t('warehouseDirSave')}
              </Button>
            </div>
            <small className={css.hint}>{t('warehouseDirHint')}</small>
          </label>
          <PetOrganizerRulesSection
            petId={petId}
            fieldId={fieldId}
            ready={ready}
            savedRules={currentDesktop?.organizeRules}
            warehouseDir={warehouseDraft ?? savedWarehouseDir}
            t={t}
            failureDetail={feedbackScope === 'proactive' && failed ? failureDetail : null}
            onSaveRules={rules => saveProactivePreferenceAsync({
              desktopInteraction: {
                ...currentDesktop,
                organizeRules: rules,
              },
            }, { organizeRules: rules }, undefined, 'organizerRulesSaved')}
            {...(previewOrganizeFiles === undefined ? {} : { previewOrganizeFiles })}
          />
          <PetOrganizerLedgerSection
            petId={petId}
            fieldId={fieldId}
            ready={ready}
            warehouseDir={warehouseDraft ?? savedWarehouseDir}
            t={t}
            {...(listOrganizedEntries === undefined ? {} : { listOrganizedEntries })}
            {...(listOrganizeCategories === undefined ? {} : { listOrganizeCategories })}
            {...(openOrganizedEntry === undefined ? {} : { openOrganizedEntry })}
            {...(refileOrganizedEntry === undefined ? {} : { refileOrganizedEntry })}
            {...(undoOrganizedEntry === undefined ? {} : { undoOrganizedEntry })}
          />
          <div className={css.settingMeta}>
            <Checkbox
              label={t('edgePeekEnabled')}
              checked={edgePeekEnabled}
              disabled={!ready}
              onChange={(checked) => {
                saveProactivePreference({
                  desktopInteraction: {
                    ...currentDesktop,
                    edgePeekEnabled: checked,
                  },
                }, { edgePeekEnabled: checked })
              }}
            />
            <small className={css.hint}>{t('edgePeekHint')}</small>
          </div>
          <div className={css.settingMeta}>
            <Checkbox
              label={t('windowSupervisorEnabled')}
              checked={windowSupervisorEnabled}
              disabled={!ready}
              onChange={(checked) => {
                saveProactivePreference({
                  desktopInteraction: {
                    ...currentDesktop,
                    windowSupervisorEnabled: checked,
                  },
                }, { windowSupervisorEnabled: checked })
              }}
            />
            <small className={css.hint}>{t('windowSupervisorHint')}</small>
          </div>
        </div>
      </div>
    )}

    <div className={css.settingItem}>
      <div className={css.settingRow}>
        <div className={css.settingMeta}>
          <Checkbox
            label={t('whisperFeature')}
            checked={savedAutomatic?.enabled ?? false}
            disabled={!ready || (!validAutomaticInterval && savedAutomatic?.enabled !== true)}
            onChange={(checked) => {
              const interval = validAutomaticInterval ? automatic : savedAutomatic ?? DEFAULT_WHISPER_INTERVAL
              saveWhisperPreference({
                automaticWhisper: {
                  minMinutes: interval.minMinutes,
                  maxMinutes: interval.maxMinutes,
                  enabled: checked,
                },
              }, validAutomaticInterval)
            }}
          />
          <small className={css.hint}>{t('whisperManualHint')}</small>
          <small className={css.hint}>{t('whisperScheduleHint')}</small>
        </div>
      </div>
      <div className={css.subPanel}>
        <div className={css.settingMeta}>
          <Checkbox
            label={t('voiceBroadcast')}
            checked={data.profile.voiceBroadcast ?? false}
            disabled={!ready}
            onChange={(checked) => { saveWhisperPreference({ voiceBroadcast: checked }) }}
          />
          <small className={css.hint}>{t('voiceBroadcastHint')}</small>
          {openSection !== undefined && (
            <Button size="sm" variant="outline" onClick={() => { openSection(VOICE_SETTINGS_SECTION) }}>
              {t('voiceBroadcastSettings')}
            </Button>
          )}
        </div>
        {!validAutomaticInterval && <small role="alert" className={css.hint}>{t('whisperIntervalInvalid')}</small>}
        {feedbackScope === 'whisper' && feedback !== null && (
          <p role={failed ? 'alert' : 'status'} className={css.feedback} data-tone={failed ? 'error' : undefined}>
            {t(feedback)}{failureDetail !== null && <span data-pet-failure-detail=""> {failureDetail}</span>}
          </p>
        )}
        <details className={css.detailsCard} open={currentIntervalEdit !== null || !validAutomaticInterval}>
          <summary>{t('whisperIntervalAdvanced')}</summary>
          <div className={css.detailsBody}>
            <div className={css.fieldGrid}>
              <label htmlFor={`${fieldId}-whisper-min`} className={css.field}>
                <span className={css.fieldLabel}>{t('whisperMinimum')}</span>
                <Input
                  id={`${fieldId}-whisper-min`}
                  type="number"
                  min={2}
                  max={35790}
                  value={minDraft ?? String(automatic.minMinutes)}
                  disabled={!ready}
                  onChange={(event) => {
                    const raw = event.target.value
                    setMinDraft(raw)
                    const trimmed = raw.trim()
                    const parsed = trimmed.length > 0 ? Number(trimmed) : Number.NaN
                    setWhisperInterval({ minMinutes: parsed, maxMinutes: automatic.maxMinutes })
                  }}
                  onBlur={() => {
                    if (minDraft !== null && minDraft.trim().length > 0 && Number.isFinite(Number(minDraft.trim()))) {
                      setMinDraft(null)
                    }
                  }}
                />
              </label>
              <label htmlFor={`${fieldId}-whisper-max`} className={css.field}>
                <span className={css.fieldLabel}>{t('whisperMaximum')}</span>
                <Input
                  id={`${fieldId}-whisper-max`}
                  type="number"
                  min={3}
                  max={35791}
                  value={maxDraft ?? String(automatic.maxMinutes)}
                  disabled={!ready}
                  onChange={(event) => {
                    const raw = event.target.value
                    setMaxDraft(raw)
                    const trimmed = raw.trim()
                    const parsed = trimmed.length > 0 ? Number(trimmed) : Number.NaN
                    setWhisperInterval({ minMinutes: automatic.minMinutes, maxMinutes: parsed })
                  }}
                  onBlur={() => {
                    if (maxDraft !== null && maxDraft.trim().length > 0 && Number.isFinite(Number(maxDraft.trim()))) {
                      setMaxDraft(null)
                    }
                  }}
                />
              </label>
            </div>
          </div>
        </details>
      </div>
    </div>
  </>
}
