/**
 * Presentational layout view extracted from `LiveSettings.tsx` to keep state orchestration
 * and section rendering cleanly separated below the file-size ratchet ceiling.
 */
import { memo, useMemo, type ReactNode, type RefObject } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { VoiceProviderKind } from '../kinds.js'
import {
  LiveTransportModeControl,
  VoiceFeedback,
  type CustomVoiceEntry,
  type LiveProviderSettings,
  type TransportMode,
  type TtsReviewStatus,
} from './LiveSettingsConnectionSection.js'
import type { LiveVoiceSettingsProps } from './live-settings-helpers.js'
import { LiveOmniVoiceSection, LiveTtsVoiceSection } from './LiveVoiceCatalogSection.js'
import {
  LiveOmniCloneDrawer,
  LiveTtsStudioDrawer,
  type SubmitVoiceEnrollment,
} from './LiveVoiceCloneDrawer.js'
import css from './LiveSettings.module.css'

export interface LiveSettingsViewProps {
  readonly t: LiveVoiceSettingsProps['t']
  readonly provider: VoiceProviderKind
  readonly providerSettings: LiveProviderSettings | undefined
  readonly loadError: string
  readonly initialLoading: boolean
  readonly controlsDisabled: boolean
  readonly needsApiKey: boolean
  readonly aliyunNeedsApiKey: boolean
  readonly connectionStatusText: string | undefined
  readonly connectionSection: ReactNode
  readonly voiceName: string
  readonly designAudioRef: RefObject<HTMLAudioElement | null>
  readonly defaultTtsVoice: string
  readonly effectiveTtsVoice: string
  readonly ttsVoiceId: string
  readonly speechRate: number
  readonly clearingCache: boolean
  readonly ttsCustomVoices: readonly CustomVoiceEntry[]
  readonly ttsStatuses: Readonly<Record<string, TtsReviewStatus>>
  readonly refreshingVoiceId: string
  readonly ttsVoiceToRemove: CustomVoiceEntry | undefined
  readonly deletingVoiceIds: ReadonlySet<string>
  readonly ttsNotice: string
  readonly ttsError: string
  readonly transportMode: TransportMode
  readonly voiceId: string
  readonly omniCustomVoices: readonly CustomVoiceEntry[]
  readonly selectedCustom: CustomVoiceEntry | undefined
  readonly omniVoiceNotice: string
  readonly omniVoiceError: string
  readonly omniVoiceToRemove: CustomVoiceEntry | undefined
  readonly onReloadSettings: () => void
  readonly onFocusApiKeyInput: () => void
  readonly onSelectTtsVoice: (next: string) => void
  readonly onSelectSpeechRate: (next: number) => void
  readonly onClearVoiceCache: () => void
  readonly onRefreshTtsVoice: (id: string) => void
  readonly onRenameCustomVoice: (id: string, name: string) => void
  readonly onSaveTtsRename: (id: string) => void
  readonly onRequestRemoveTtsVoice: (voice: CustomVoiceEntry) => void
  readonly onCancelRemoveTtsVoice: () => void
  readonly onConfirmRemoveTtsVoice: (id: string) => void
  readonly onVoiceNameChange: (value: string) => void
  readonly getUnmountSignal: () => AbortSignal | undefined
  readonly onSubmitEnrollment: SubmitVoiceEnrollment
  readonly onRecoverVoiceId: (trimmed: string) => Promise<{ ok: true } | { ok: false; errorMessage: string }>
  readonly onSelectVoice: (next: string) => void
  readonly onSaveOmniRename: (id: string) => void
  readonly onRequestRemoveOmniVoice: (voice: CustomVoiceEntry) => void
  readonly onCancelRemoveOmniVoice: () => void
  readonly onConfirmRemoveOmniVoice: (id: string) => void
  readonly onSelectTransportMode: (next: TransportMode) => void
}

/** Pure presentational page layout for Live Voice settings sections and drawers. */
export const LiveSettingsView = memo(function LiveSettingsView(props: LiveSettingsViewProps) {
  const {
    providerSettings,
    loadError,
    t,
    voiceName,
    designAudioRef,
    onVoiceNameChange,
    getUnmountSignal,
    onSubmitEnrollment,
    onRecoverVoiceId,
    transportMode,
    controlsDisabled,
    onSelectTransportMode,
    selectedCustom,
  } = props
  const studioDrawer = useMemo(() => (
    <LiveTtsStudioDrawer
      t={t}
      voiceName={voiceName}
      designAudioRef={designAudioRef}
      onVoiceNameChange={onVoiceNameChange}
      getUnmountSignal={getUnmountSignal}
      onSubmitEnrollment={onSubmitEnrollment}
      onRecoverVoiceId={onRecoverVoiceId}
    />
  ), [designAudioRef, getUnmountSignal, onRecoverVoiceId, onSubmitEnrollment, onVoiceNameChange, t, voiceName])
  const transportControl = useMemo(() => (
    <LiveTransportModeControl
      t={t}
      transportMode={transportMode}
      disabled={controlsDisabled}
      onSelectTransportMode={onSelectTransportMode}
    />
  ), [controlsDisabled, onSelectTransportMode, t, transportMode])
  const cloneDrawer = useMemo(() => (
    <LiveOmniCloneDrawer
      t={t}
      selectedCustom={selectedCustom}
      getUnmountSignal={getUnmountSignal}
      onSubmitEnrollment={onSubmitEnrollment}
    />
  ), [getUnmountSignal, onSubmitEnrollment, selectedCustom, t])
  const isConnectionReady = providerSettings !== undefined && (providerSettings.ready ?? providerSettings.hasKey)
  const hasConnectionStatusText = props.connectionStatusText !== undefined && props.connectionStatusText.length > 0
  const showHeaderReadiness = providerSettings === undefined
    || (!props.needsApiKey && (!isConnectionReady || hasConnectionStatusText))
  return (
    <>
      <header className={css.pageHeader}>
        <h2 className={css.pageTitle}>{props.t('settings.page.title')}</h2>
        {showHeaderReadiness && (
          <div className={css.connectionReadiness} role="status">
            {providerSettings !== undefined ? (
              <>
                <span
                  className={css.badge}
                  data-tone={isConnectionReady ? 'success' : 'warn'}
                >
                  {props.t(isConnectionReady
                    ? 'settings.connection.ready'
                    : 'settings.connection.unready')}
                </span>
                {props.connectionStatusText}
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
            <Button variant="outline" size="md" onClick={props.onReloadSettings}>
              {props.t('settings.connection.reload')}
            </Button>
          </div>
        </section>
      ) : (
        <>
          {providerSettings?.migrationWarning !== undefined && providerSettings.migrationWarning.length > 0 && (
            <div className={css.connectionNotice} role="status">{providerSettings.migrationWarning}</div>
          )}

          {props.connectionSection}

          {props.provider !== 'openai-compatible' && (
            <>
              <LiveTtsVoiceSection
                t={props.t}
                loading={props.initialLoading}
                disabled={props.controlsDisabled}
                needsApiKey={props.aliyunNeedsApiKey}
                builtinWhaleTtsBound={providerSettings?.builtinWhaleTtsBound === true}
                builtinWhaleTtsState={providerSettings?.builtinWhaleTtsState}
                onJumpToConnection={props.onFocusApiKeyInput}
                defaultTtsVoice={props.defaultTtsVoice}
                effectiveTtsVoice={props.effectiveTtsVoice}
                ttsVoiceId={props.ttsVoiceId}
                speechRate={props.speechRate}
                clearingCache={props.clearingCache}
                ttsCustomVoices={props.ttsCustomVoices}
                ttsStatuses={props.ttsStatuses}
                refreshingVoiceId={props.refreshingVoiceId}
                ttsVoiceToRemove={props.ttsVoiceToRemove}
                deletingVoiceIds={props.deletingVoiceIds}
                ttsNotice={props.ttsNotice}
                ttsError={props.ttsError}
                onSelectTtsVoice={props.onSelectTtsVoice}
                onSelectSpeechRate={props.onSelectSpeechRate}
                onClearVoiceCache={props.onClearVoiceCache}
                onRefreshTtsVoice={props.onRefreshTtsVoice}
                onRenameCustomVoice={props.onRenameCustomVoice}
                onSaveCustomVoiceRename={props.onSaveTtsRename}
                onRequestRemoveTtsVoice={props.onRequestRemoveTtsVoice}
                onCancelRemoveTtsVoice={props.onCancelRemoveTtsVoice}
                onConfirmRemoveTtsVoice={props.onConfirmRemoveTtsVoice}
                studioDrawer={studioDrawer}
              />

              <LiveOmniVoiceSection
                needsApiKey={props.aliyunNeedsApiKey}
                t={props.t}
                loading={props.initialLoading}
                transportMode={props.transportMode}
                disabled={props.controlsDisabled}
                voiceId={props.voiceId}
                omniCustomVoices={props.omniCustomVoices}
                omniVoiceNotice={props.omniVoiceNotice}
                omniVoiceError={props.omniVoiceError}
                omniVoiceToRemove={props.omniVoiceToRemove}
                deletingVoiceIds={props.deletingVoiceIds}
                onSelectVoice={props.onSelectVoice}
                onRenameCustomVoice={props.onRenameCustomVoice}
                onSaveCustomVoiceRename={props.onSaveOmniRename}
                onRequestRemoveCustomVoice={props.onRequestRemoveOmniVoice}
                onCancelRemoveCustomVoice={props.onCancelRemoveOmniVoice}
                onConfirmRemoveCustomVoice={props.onConfirmRemoveOmniVoice}
                transportControl={transportControl}
                cloneDrawer={cloneDrawer}
              />
            </>
          )}
        </>
      )}
    </>
  )
})
