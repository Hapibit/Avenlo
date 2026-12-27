import { memo, useCallback, useEffect, useRef, useState, type ChangeEvent, type ReactNode, type RefObject } from 'react'
import { Button, Checkbox, Input, SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { closeAudioContext, logAudioFallback } from './audio-utils.js'
import { arrayBufferToBase64 } from './builtin-whale-voice.js'
import {
  DESIGN_PREFIX_PATTERN,
  formatMessage,
  VoiceFeedback,
  VoiceTextField,
  type CustomVoiceEntry,
  type LiveProviderSettings,
  type StudioTab,
  type VoiceTranslateFn,
} from './LiveSettingsConnectionSection.js'
import css from './LiveSettings.module.css'

/** 音色注册（复刻或设计）提交结果。 */
export type VoiceEnrollmentResult =
  | { readonly ok: true; readonly settings: LiveProviderSettings; readonly parsed?: Record<string, unknown> }
  | { readonly ok: false; readonly errorMessage: string; readonly recoveryId?: string }

/** 提交音色注册请求到主设置控制器执行的回调签名。 */
export type SubmitVoiceEnrollment = (input: {
  readonly body: Record<string, unknown>
  readonly fallbackError: string
  readonly warnOnFailure: boolean
  readonly trackRecoveryId?: boolean
}) => Promise<VoiceEnrollmentResult>

async function audioInfo(file: File): Promise<{ duration: number; channels: number } | undefined> {
  try {
    const Ctor = window.AudioContext
    const context = new Ctor()
    try {
      const buffer = await context.decodeAudioData(await file.arrayBuffer())
      return { duration: buffer.duration, channels: buffer.numberOfChannels }
    } finally {
      closeAudioContext(context, 'clone audio decode context close skipped')
    }
  } catch (error) {
    logAudioFallback('clone audio metadata decode skipped', error)
    return undefined
  }
}

async function validateCloneAudioFile(
  t: VoiceTranslateFn,
  consent: boolean,
  file: File | undefined,
  signal: AbortSignal | undefined,
): Promise<{ ok: true; file: File } | { ok: false; aborted?: boolean; error?: string }> {
  if (!consent) return { ok: false, error: t('settings.provider.voiceConsentRequired') }
  if (file === undefined) return { ok: false, error: t('settings.provider.voiceUploadMissing') }
  if (file.size > 10 * 1024 * 1024) return { ok: false, error: t('settings.provider.voiceUploadTooLarge') }
  const info = await audioInfo(file)
  if (signal?.aborted) return { ok: false, aborted: true }
  if (info !== undefined && info.duration > 60) return { ok: false, error: t('settings.provider.voiceUploadTooLong') }
  if (info !== undefined && info.channels > 1) return { ok: false, error: t('settings.provider.voiceUploadNotMono') }
  return { ok: true, file }
}

async function submitCloneVoice(opts: {
  readonly t: VoiceTranslateFn
  readonly guardRef: { current: boolean }
  readonly getUnmountSignal: () => AbortSignal | undefined
  readonly consent: boolean
  readonly file: File | undefined
  readonly voiceName: string
  readonly ttsKind?: 'clone'
  readonly warnOnFailure: boolean
  readonly trackRecoveryId?: boolean
  readonly onSubmitEnrollment: SubmitVoiceEnrollment
  readonly setUploading: (busy: boolean) => void
  readonly setNotice: (msg: string) => void
  readonly setError: (msg: string) => void
  readonly onRecoveryId?: (id: string) => void
  readonly onSuccess: (result: Extract<VoiceEnrollmentResult, { ok: true }>) => void
}): Promise<void> {
  if (opts.guardRef.current) return
  opts.guardRef.current = true
  const signal = opts.getUnmountSignal()
  opts.setUploading(true)
  opts.setNotice('')
  opts.setError('')
  try {
    const check = await validateCloneAudioFile(opts.t, opts.consent, opts.file, signal)
    if (!check.ok) {
      if (check.aborted !== true && check.error !== undefined) opts.setError(check.error)
      return
    }
    const data = arrayBufferToBase64(await check.file.arrayBuffer())
    const result = await opts.onSubmitEnrollment({
      body: {
        data,
        mime: check.file.type || 'audio/wav',
        name: opts.voiceName.trim() || check.file.name,
        consent: true,
        ...(opts.ttsKind === undefined ? {} : { ttsKind: opts.ttsKind }),
      },
      fallbackError: opts.t('settings.provider.voiceUploadFailed'),
      warnOnFailure: opts.warnOnFailure,
      ...(opts.trackRecoveryId === undefined ? {} : { trackRecoveryId: opts.trackRecoveryId }),
    })
    if (signal?.aborted) return
    if (!result.ok) {
      if (result.recoveryId !== undefined) opts.onRecoveryId?.(result.recoveryId)
      opts.setError(result.errorMessage)
      return
    }
    opts.onSuccess(result)
  } catch (error) {
    logAudioFallback('voice clone submission failed', error)
    if (signal?.aborted) return
    opts.setError(opts.t('settings.provider.voiceUploadFailed'))
  } finally {
    opts.guardRef.current = false
    if (!signal?.aborted) opts.setUploading(false)
  }
}

function VoiceCloneFields(props: {
  readonly t: VoiceTranslateFn
  readonly nameInputId: string
  readonly nameValue: string
  readonly onNameChange: (next: string) => void
  readonly file: File | undefined
  readonly onFileSelected: (file: File | undefined) => void
  readonly consent: boolean
  readonly onConsentChange: (checked: boolean) => void
  readonly uploading: boolean
  readonly error: string
  readonly notice: string
  readonly extraTop?: ReactNode
  readonly onSubmit: () => void
}) {
  return (
    <>
      <p className={css.fieldHint}>{props.t('settings.voice.reqSummary')}</p>
      {props.extraTop}
      <div className={css.formGrid}>
        <VoiceTextField
          id={props.nameInputId}
          label={props.t('settings.voice.cloneName')}
          placeholder={props.t('settings.voice.cloneNamePlaceholder')}
          maxLength={40}
          value={props.nameValue}
          onValueChange={props.onNameChange}
        />
        <div className={css.field}>
          <span className={css.fieldLabel}>{props.t('settings.voice.chooseFile')}</span>
          <label className={css.filePick}>
            <span>{props.file?.name ?? props.t('settings.voice.chooseFile')}</span>
            <input
              aria-label={props.t('settings.provider.voiceFile')}
              type="file"
              accept="audio/wav,audio/x-wav,audio/mpeg,audio/mp3,audio/mp4,audio/x-m4a,.wav,.mp3,.m4a"
              onChange={(event) => { props.onFileSelected(event.target.files?.[0]) }}
            />
          </label>
        </div>
      </div>
      <Checkbox checked={props.consent} onChange={props.onConsentChange} label={props.t('settings.voice.consent')} />
      <VoiceFeedback error={props.error} />
      <div className={css.actionRow}>
        <Button
          variant="primary"
          size="md"
          className={css.submitBtn}
          disabled={props.uploading || props.file === undefined || !props.consent}
          onClick={props.onSubmit}
        >
          {props.t(props.uploading ? 'settings.provider.voiceUploading' : 'settings.voice.cloneButton')}
        </Button>
        <VoiceFeedback notice={props.notice} />
      </div>
    </>
  )
}

/** `LiveOmniCloneDrawer` 组件入参。 */
export interface LiveOmniCloneDrawerProps {
  readonly t: VoiceTranslateFn
  readonly selectedCustom: CustomVoiceEntry | undefined
  readonly getUnmountSignal: () => AbortSignal | undefined
  readonly onSubmitEnrollment: SubmitVoiceEnrollment
}

/**
 * 渲染 Omni 实时对话自定义音色复刻折叠抽屉与音频校验逻辑。
 * @param props - 本地化函数、当前选中的自定义音色、卸载信号读取器及注册提交通道。
 * @returns Omni 音色复刻抽屉元素。
 */
export const LiveOmniCloneDrawer = memo(function LiveOmniCloneDrawer(props: LiveOmniCloneDrawerProps) {
  const [open, setOpen] = useState(false)
  const [omniCloneFile, setOmniCloneFile] = useState<File | undefined>()
  const handleToggleOpen = useCallback(() => { setOpen(current => !current) }, [])
  const [omniCloneName, setOmniCloneName] = useState('')
  const [omniCloneConsent, setOmniCloneConsent] = useState(false)
  const [uploadingOmniVoice, setUploadingOmniVoice] = useState(false)
  const [omniCloneNotice, setOmniCloneNotice] = useState('')
  const [omniCloneError, setOmniCloneError] = useState('')
  const cloningOmniRef = useRef(false)

  const { t, getUnmountSignal, onSubmitEnrollment } = props
  const handleOmniFileSelected = useCallback((file: File | undefined) => {
    setOmniCloneFile(file)
    setOmniCloneNotice('')
    setOmniCloneError('')
  }, [])
  const handleCloneOmniSubmit = useCallback(() => {
    void submitCloneVoice({
      t,
      guardRef: cloningOmniRef,
      getUnmountSignal,
      consent: omniCloneConsent,
      file: omniCloneFile,
      voiceName: omniCloneName,
      warnOnFailure: false,
      onSubmitEnrollment,
      setUploading: setUploadingOmniVoice,
      setNotice: setOmniCloneNotice,
      setError: setOmniCloneError,
      onSuccess: (result) => {
        setOmniCloneName('')
        setOmniCloneFile(undefined)
        setOmniCloneNotice(
          formatMessage(t, 'settings.provider.voiceUploaded', { voice: result.settings.voiceName || result.settings.voiceId }),
        )
      },
    })
  }, [getUnmountSignal, omniCloneConsent, omniCloneFile, omniCloneName, onSubmitEnrollment, t])

  return (
    <div className={css.studioDrawer}>
      <Button
        variant="outline"
        size="sm"
        aria-expanded={open}
        onClick={handleToggleOpen}
      >
        {props.t('settings.voice.cloneSummary')}
      </Button>
      {open && (
        <div className={css.studioDrawerBody}>
          <VoiceCloneFields
            t={props.t}
            nameInputId="live-omni-clone-name"
            nameValue={omniCloneName}
            onNameChange={setOmniCloneName}
            file={omniCloneFile}
            onFileSelected={handleOmniFileSelected}
            consent={omniCloneConsent}
            onConsentChange={setOmniCloneConsent}
            uploading={uploadingOmniVoice}
            error={omniCloneError}
            notice={omniCloneNotice}
            extraTop={props.selectedCustom !== undefined && (
              <p className={css.infoNote}>
                {formatMessage(props.t, 'settings.voice.cloned', { voice: props.selectedCustom.name || props.selectedCustom.id })}
              </p>
            )}
            onSubmit={handleCloneOmniSubmit}
          />
        </div>
      )}
    </div>
  )
})

/** `LiveTtsStudioDrawer` 组件入参。 */
export interface LiveTtsStudioDrawerProps {
  readonly t: VoiceTranslateFn
  readonly voiceName: string
  readonly designAudioRef: RefObject<HTMLAudioElement | null>
  readonly onVoiceNameChange: (next: string) => void
  readonly getUnmountSignal: () => AbortSignal | undefined
  readonly onSubmitEnrollment: SubmitVoiceEnrollment
  readonly onRecoverVoiceId: (id: string) => Promise<{ ok: true } | { ok: false; errorMessage: string }>
}

/**
 * 渲染 CosyVoice 播报声音工坊折叠抽屉（声音设计、文件复刻、样音试听控制与孤立音色找回）。
 * @param props - 本地化函数、草稿音色名称、试听互斥清理及注册/找回回调。
 * @returns CosyVoice 声音工坊抽屉元素。
 */
export const LiveTtsStudioDrawer = memo(function LiveTtsStudioDrawer(props: LiveTtsStudioDrawerProps) {
  const [open, setOpen] = useState(false)
  const [studioTab, setStudioTab] = useState<StudioTab>('design')
  const handleToggleOpen = useCallback(() => { setOpen(current => !current) }, [])
  const [voiceFile, setVoiceFile] = useState<File | undefined>()
  const [cloneConsent, setCloneConsent] = useState(false)
  const [uploadingVoice, setUploadingVoice] = useState(false)
  const [studioNotice, setStudioNotice] = useState('')
  const [studioError, setStudioError] = useState('')

  const [designName, setDesignName] = useState('')
  const [designPrefix, setDesignPrefix] = useState('')
  const [designPreview, setDesignPreview] = useState(() => props.t('settings.tts.previewDefault'))
  const [designPrompt, setDesignPrompt] = useState('')
  const [designingVoice, setDesigningVoice] = useState(false)
  const [designAudioSrc, setDesignAudioSrc] = useState('')
  const { designAudioRef } = props

  const [recoveryId, setRecoveryId] = useState('')
  const [registeringVoice, setRegisteringVoice] = useState(false)
  const [recoverNotice, setRecoverNotice] = useState('')
  const [recoverError, setRecoverError] = useState('')
  const cloningTtsRef = useRef(false)
  const designingVoiceRef = useRef(false)
  const recoveringVoiceRef = useRef(false)

  useEffect(() => {
    const audio = designAudioRef.current
    if (designAudioSrc.length === 0 || audio === null) return
    return () => { audio.pause() }
  }, [designAudioRef, designAudioSrc])

  const trimmedPreview = designPreview.trim()
  const trimmedPrompt = designPrompt.trim()
  const trimmedPrefix = designPrefix.trim()
  const previewLen = trimmedPreview.length
  const promptLen = trimmedPrompt.length
  const previewOutOfRange = previewLen < 15 || previewLen > 200
  const prefixValid = DESIGN_PREFIX_PATTERN.test(trimmedPrefix)
  const canSubmitDesign = promptLen >= 1 && promptLen <= 500 && !previewOutOfRange && prefixValid

  const { t, voiceName, getUnmountSignal, onSubmitEnrollment, onRecoverVoiceId } = props
  const handleSelectStudioTab = useCallback((next: StudioTab) => {
    setStudioTab(next)
    setStudioNotice('')
    setStudioError('')
  }, [])
  const handleDesignPreviewChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setDesignPreview(event.target.value)
  }, [])
  const handleCloneFileSelected = useCallback((file: File | undefined) => {
    setVoiceFile(file)
    setStudioNotice('')
    setStudioError('')
  }, [])
  const handleRecoveryIdChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setRecoveryId(event.target.value)
  }, [])

  const handleCloneVoiceSubmit = useCallback(() => {
    void submitCloneVoice({
      t,
      guardRef: cloningTtsRef,
      getUnmountSignal,
      consent: cloneConsent,
      file: voiceFile,
      voiceName,
      ttsKind: 'clone',
      warnOnFailure: true,
      trackRecoveryId: true,
      onSubmitEnrollment,
      setUploading: setUploadingVoice,
      setNotice: setStudioNotice,
      setError: setStudioError,
      onRecoveryId: setRecoveryId,
      onSuccess: () => {
        setStudioNotice(t('settings.tts.cloneCreated'))
        setVoiceFile(undefined)
      },
    })
  }, [cloneConsent, getUnmountSignal, onSubmitEnrollment, t, voiceFile, voiceName])

  const handleDesignVoiceSubmit = useCallback(() => {
    void (async () => {
      if (designingVoiceRef.current) return
      if (!prefixValid) {
        setStudioError(t('settings.tts.designPrefixInvalid'))
        return
      }
      if (previewOutOfRange) {
        setStudioError(t('settings.tts.previewInvalid'))
        return
      }
      if (promptLen < 1 || promptLen > 500) {
        setStudioError(t('settings.tts.designFailed'))
        return
      }
      designingVoiceRef.current = true
      const signal = getUnmountSignal()
      setDesigningVoice(true)
      setStudioNotice('')
      setStudioError('')
      try {
        const result = await onSubmitEnrollment({
          body: {
            ttsKind: 'design',
            prompt: trimmedPrompt,
            previewText: trimmedPreview,
            ...(trimmedPrefix.length > 0 ? { prefix: trimmedPrefix } : {}),
            name: designName.trim(),
            consent: true,
          },
          fallbackError: t('settings.tts.designFailed'),
          warnOnFailure: true,
          trackRecoveryId: true,
        })
        if (signal?.aborted) return
        if (!result.ok) {
          if (result.recoveryId !== undefined) setRecoveryId(result.recoveryId)
          setStudioError(result.errorMessage)
          return
        }
        const previewAudio = result.parsed?.previewAudio
        if (typeof previewAudio === 'string' && previewAudio.length > 0) {
          setDesignAudioSrc(
            previewAudio.startsWith('data:audio/')
              ? previewAudio
              : `data:audio/wav;base64,${previewAudio}`,
          )
        }
        setDesignName('')
        setDesignPrefix('')
        setStudioNotice(t('settings.tts.designed'))
      } catch (error) {
        logAudioFallback('voice design submission failed', error)
        if (signal?.aborted) return
        setStudioError(t('settings.tts.designFailed'))
      } finally {
        designingVoiceRef.current = false
        if (!signal?.aborted) setDesigningVoice(false)
      }
    })()
  }, [
    designName, getUnmountSignal, onSubmitEnrollment, prefixValid, previewOutOfRange,
    promptLen, t, trimmedPrefix, trimmedPreview, trimmedPrompt,
  ])

  const handleRecoverTtsSubmit = useCallback(() => {
    void (async () => {
      if (recoveringVoiceRef.current) return
      const trimmed = recoveryId.trim()
      if (trimmed.length === 0) return
      recoveringVoiceRef.current = true
      const signal = getUnmountSignal()
      setRegisteringVoice(true)
      setRecoverNotice('')
      setRecoverError('')
      try {
        const result = await onRecoverVoiceId(trimmed)
        if (signal?.aborted) return
        if (!result.ok) {
          setRecoverError(result.errorMessage)
          return
        }
        setRecoveryId('')
        setRecoverNotice(t('settings.tts.registered'))
      } finally {
        recoveringVoiceRef.current = false
        if (!signal?.aborted) setRegisteringVoice(false)
      }
    })()
  }, [getUnmountSignal, onRecoverVoiceId, recoveryId, t])

  return (
    <div className={css.studioDrawer}>
      <Button
        variant="outline"
        size="sm"
        aria-expanded={open}
        onClick={handleToggleOpen}
      >
        {props.t('settings.tts.studioSummary')}
      </Button>
      {open && (
        <div className={css.studioDrawerBody}>
          <SegmentedControl
            id="live-voice-studio"
            label={props.t('settings.studio.modeLabel')}
            value={studioTab}
            onChange={handleSelectStudioTab}
            options={[
              { value: 'design', label: props.t('settings.studio.tabDesign') },
              { value: 'clone', label: props.t('settings.studio.tabClone') },
            ]}
          />

          {studioTab === 'design'
            ? (
              <div
                id="live-voice-studio-design-panel"
                role="tabpanel"
                aria-labelledby="live-voice-studio-design"
                className={css.subBlock}
              >
                <p className={css.infoNote}>{props.t('settings.tts.designNote')}</p>

                <div className={css.formGrid}>
                  <VoiceTextField
                    id="live-design-name"
                    label={props.t('settings.tts.designName')}
                    placeholder={props.t('settings.tts.designNamePlaceholder')}
                    maxLength={40}
                    value={designName}
                    onValueChange={setDesignName}
                  />
                  <VoiceTextField
                    id="live-design-prefix"
                    label={props.t('settings.tts.designPrefix')}
                    placeholder={props.t('settings.tts.designPrefixPlaceholder')}
                    maxLength={10}
                    spellCheck={false}
                    value={designPrefix}
                    onValueChange={setDesignPrefix}
                    error={prefixValid ? undefined : props.t('settings.tts.designPrefixInvalid')}
                  />
                </div>

                <div className={css.field}>
                  <div className={css.fieldLabelRow}>
                    <label htmlFor="live-design-preview" className={css.fieldLabel}>
                      {props.t('settings.tts.previewLabel')}
                    </label>
                    <span className={css.charCount} data-invalid={previewOutOfRange ? '' : undefined}>
                      {formatMessage(props.t, 'settings.tts.previewCount', { count: previewLen })}
                    </span>
                  </div>
                  <Input
                    id="live-design-preview"
                    aria-label={props.t('settings.tts.previewLabel')}
                    maxLength={200}
                    value={designPreview}
                    onChange={handleDesignPreviewChange}
                  />
                  {previewOutOfRange
                    ? <p className={css.fieldErrorHint} role="alert">{props.t('settings.tts.previewInvalid')}</p>
                    : <p className={css.fieldHint}>{props.t('settings.tts.previewHint')}</p>}
                </div>

                <div className={css.field}>
                  <div className={css.fieldLabelRow}>
                    <label htmlFor="live-design-prompt" className={css.fieldLabel}>
                      {props.t('settings.tts.prompt')}
                    </label>
                    <span className={css.charCount} data-invalid={promptLen > 500 ? '' : undefined}>
                      {formatMessage(props.t, 'settings.tts.promptCount', { count: promptLen })}
                    </span>
                  </div>
                  <textarea
                    id="live-design-prompt"
                    aria-label={props.t('settings.tts.prompt')}
                    className={css.designTextarea}
                    rows={3}
                    maxLength={500}
                    placeholder={props.t('settings.tts.promptPlaceholder')}
                    value={designPrompt}
                    onChange={(event) => { setDesignPrompt(event.target.value) }}
                  />
                </div>

                {designAudioSrc.length > 0 && (
                  <div className={css.audioCard}>
                    <span className={css.fieldLabel}>{props.t('settings.tts.previewAudioLabel')}</span>
                    <audio ref={designAudioRef} controls src={designAudioSrc}>
                      <track kind="captions" />
                    </audio>
                  </div>
                )}

                <VoiceFeedback error={studioError} />

                <div className={css.actionRow}>
                  <Button
                    variant="primary"
                    size="md"
                    className={css.submitBtn}
                    disabled={designingVoice || !canSubmitDesign}
                    onClick={handleDesignVoiceSubmit}
                  >
                    {props.t(designingVoice ? 'settings.tts.creating' : 'settings.tts.create')}
                  </Button>
                  <VoiceFeedback notice={studioNotice} />
                </div>
              </div>
            )
            : (
              <div
                id="live-voice-studio-clone-panel"
                role="tabpanel"
                aria-labelledby="live-voice-studio-clone"
                className={css.subBlock}
              >
                <VoiceCloneFields
                  t={props.t}
                  nameInputId="live-clone-name"
                  nameValue={props.voiceName}
                  onNameChange={props.onVoiceNameChange}
                  file={voiceFile}
                  onFileSelected={handleCloneFileSelected}
                  consent={cloneConsent}
                  onConsentChange={setCloneConsent}
                  uploading={uploadingVoice}
                  error={studioError}
                  notice={studioNotice}
                  onSubmit={handleCloneVoiceSubmit}
                />
              </div>
            )}

          <div className={css.subDivider} />

          <div className={css.field}>
            <label htmlFor="live-recover-id" className={css.fieldLabel}>
              {props.t('settings.tts.recover')}
            </label>
            <div className={css.inlineInputRow}>
              <Input
                id="live-recover-id"
                aria-label={props.t('settings.tts.recover')}
                className={css.inlineInputGrow}
                placeholder={props.t('settings.tts.recoverPlaceholder')}
                spellCheck={false}
                value={recoveryId}
                onChange={handleRecoveryIdChange}
              />
              <Button
                size="sm"
                variant="outline"
                className={css.inlineInputBtn}
                disabled={registeringVoice || recoveryId.trim().length === 0}
                onClick={handleRecoverTtsSubmit}
              >
                {props.t('settings.tts.addVoice')}
              </Button>
            </div>
            <VoiceFeedback notice={recoverNotice} error={recoverError} />
          </div>
        </div>
      )}
    </div>
  )
})
