import type React from 'react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Button, Checkbox } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { HomeChoices } from '../HomeCard.tsx'
import { NumberField, TextField } from '../LifestyleFields.tsx'
import lifeCss from '../LifestylePanels.module.css'
import { translateQqErrorCode, type QqLocale, type QqTranslator } from './locales.ts'
import { createQqGatewayTranslator } from './locales/gateway.ts'
import type { QqTtsBackend, QqVoiceReplyMode } from './qq-contract.ts'
import {
  DEFAULT_TTS_BACKEND_OPTION,
  SPEECH_RATE_MAX,
  SPEECH_RATE_MIN,
  TTS_BACKEND_OPTIONS,
  type QqSettingsDraft,
} from './qq-ui-controller.ts'
import qqCss from './QqCompanionPane.module.css'

const VOICE_REPLY_MODES: readonly QqVoiceReplyMode[] = [
  'text_only',
  'rare',
  'balanced',
  'frequent',
  'voice_first',
]

/** Props accepted by `QqVoiceSection`. */
export interface QqVoiceSectionProps {
  readonly locale: QqLocale
  readonly t: QqTranslator
  readonly draft: QqSettingsDraft
  readonly disabled: boolean
  readonly auditioning: boolean
  readonly auditionDisabled: boolean
  readonly nativeSilkAvailable?: boolean | undefined
  readonly hasSavedApiKey: boolean
  readonly voiceErrorEntries: ReadonlyArray<readonly [string, string]>
  readonly auditionAudioBase64: string | null
  readonly audioRef: React.RefObject<HTMLAudioElement | null>
  readonly onAudition: () => void
  readonly onPatch: (patch: Partial<QqSettingsDraft>) => void
}

/**
 * Render the QQ voice reply section: 5-tier text-vs-voice frequency selector, TTS provider,
 * voice ID, speech rate, optional API key, validation feedback, and local audio audition player.
 */
export function QqVoiceSection(props: QqVoiceSectionProps): React.JSX.Element {
  const {
    locale,
    t,
    draft,
    disabled,
    auditioning,
    auditionDisabled,
    nativeSilkAvailable,
    hasSavedApiKey,
    voiceErrorEntries,
    auditionAudioBase64,
    audioRef,
    onAudition,
    onPatch,
  } = props
  const voiceHeadingId = useId()
  const gatewayCopy = createQqGatewayTranslator(locale)
  const hasVoiceErrors = voiceErrorEntries.length > 0
  const [detailsOpen, setDetailsOpen] = useState(hasVoiceErrors)
  const prevHasVoiceErrorsRef = useRef(hasVoiceErrors)
  useEffect(() => {
    if (hasVoiceErrors && !prevHasVoiceErrorsRef.current) setDetailsOpen(true)
    prevHasVoiceErrorsRef.current = hasVoiceErrors
  }, [hasVoiceErrors])
  const selectedBackend = TTS_BACKEND_OPTIONS.find(o => o.value === draft.ttsBackend)
    ?? DEFAULT_TTS_BACKEND_OPTION

  const handleVoiceReplyModeChange = useCallback((voiceReplyMode: QqVoiceReplyMode) => {
    onPatch({ voiceReplyMode })
  }, [onPatch])
  const handleTtsBackendChange = useCallback((ttsBackend: QqTtsBackend) => {
    const preset = TTS_BACKEND_OPTIONS.find(o => o.value === ttsBackend)
    onPatch({ ttsBackend, ...(preset ? { ttsVoiceId: preset.defaultVoice } : {}) })
  }, [onPatch])
  const handleVoiceIdChange = useCallback((ttsVoiceId: string) => { onPatch({ ttsVoiceId }) }, [onPatch])
  const handleSpeechRateChange = useCallback((ttsSpeechRate: number) => { onPatch({ ttsSpeechRate }) }, [onPatch])
  const handleApiKeyChange = useCallback((ttsApiKeyInput: string) => {
    onPatch({ ttsApiKeyInput, clearTtsApiKey: false })
  }, [onPatch])
  const handleClearApiKeyChange = useCallback((clearTtsApiKey: boolean) => {
    onPatch({ clearTtsApiKey, ...(clearTtsApiKey ? { ttsApiKeyInput: '' } : {}) })
  }, [onPatch])

  return (
    <div className={qqCss.sectionDivider} role="group" aria-labelledby={voiceHeadingId}>
      <div className={qqCss.voiceHeader}>
        <div className={qqCss.voiceHeaderTitle}>
          <h3 id={voiceHeadingId} className={qqCss.sectionHeading}>{t.voiceCardTitle}</h3>
          <span className={qqCss.voiceHeaderMeta}>
            {t.voiceReplyModeChoice(draft.voiceReplyMode)} · {t.ttsBackendChoice(draft.ttsBackend)}
          </span>
        </div>
        <Button size="sm" variant="outline" disabled={auditionDisabled} onClick={onAudition}>
          {auditioning ? t.auditioningButton : t.auditionButton}
        </Button>
      </div>
      <details
        className={qqCss.fold}
        open={detailsOpen}
        onToggle={(event) => { setDetailsOpen(event.currentTarget.open) }}
      >
        <summary>
          <span>{gatewayCopy.voiceDetailsSummary}</span>
        </summary>
        <div className={qqCss.foldBody}>
          <p className={lifeCss.note}>{t.voiceCardSubtitle(nativeSilkAvailable)}</p>
          <HomeChoices<QqVoiceReplyMode>
            label={t.voiceReplyModeLabel}
            hint={t.voiceReplyModeHint}
            value={draft.voiceReplyMode}
            items={VOICE_REPLY_MODES.map(value => ({ value, label: t.voiceReplyModeChoice(value) }))}
            disabled={disabled}
            onChange={handleVoiceReplyModeChange}
          />
          <HomeChoices<QqTtsBackend>
            label={t.ttsEngineGroupTitle}
            value={draft.ttsBackend}
            items={TTS_BACKEND_OPTIONS.map(o => ({ value: o.value, label: t.ttsBackendChoice(o.value) }))}
            disabled={disabled}
            onChange={handleTtsBackendChange}
          />
          <div className={qqCss.formGrid}>
            <TextField
              label={t.voiceIdField}
              value={draft.ttsVoiceId}
              disabled={disabled}
              onChange={handleVoiceIdChange}
            />
            <NumberField
              label={t.speechRateField}
              min={SPEECH_RATE_MIN}
              max={SPEECH_RATE_MAX}
              step={0.05}
              value={draft.ttsSpeechRate}
              disabled={disabled}
              onChange={handleSpeechRateChange}
            />
            {selectedBackend.needsKey && (
              <TextField
                label={t.ttsApiKeyField}
                type="password"
                value={draft.ttsApiKeyInput}
                disabled={disabled}
                onChange={handleApiKeyChange}
              />
            )}
          </div>
          {selectedBackend.needsKey && hasSavedApiKey && (
            <Checkbox
              label={t.clearTtsApiKeyCheck}
              checked={draft.clearTtsApiKey}
              disabled={disabled}
              onChange={handleClearApiKeyChange}
            />
          )}
        </div>
      </details>
      {voiceErrorEntries.map(([k, code]) => (
        <p key={k} className={qqCss.fieldError}>{translateQqErrorCode(code, locale)}</p>
      ))}
      {auditionAudioBase64 && (
        <audio
          ref={audioRef}
          controls
          className={qqCss.audioPlayer}
          src={`data:audio/wav;base64,${auditionAudioBase64}`}
        />
      )}
    </div>
  )
}
