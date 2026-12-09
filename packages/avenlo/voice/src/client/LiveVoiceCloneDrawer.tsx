import { useEffect, useRef, useState, type RefObject } from 'react'
import { Button, Checkbox, Input, SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives'
import { arrayBufferToBase64 } from './builtin-whale-voice.js'
import {
  DESIGN_PREFIX_PATTERN,
  formatMessage,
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
      void context.close()
    }
  } catch {
    return undefined
  }
}

async function fileToBase64(file: File): Promise<string> {
  return arrayBufferToBase64(await file.arrayBuffer())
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
export function LiveOmniCloneDrawer(props: LiveOmniCloneDrawerProps) {
  const [omniCloneFile, setOmniCloneFile] = useState<File | undefined>()
  const [omniCloneName, setOmniCloneName] = useState('')
  const [omniCloneConsent, setOmniCloneConsent] = useState(false)
  const [uploadingOmniVoice, setUploadingOmniVoice] = useState(false)
  const [omniCloneNotice, setOmniCloneNotice] = useState('')
  const [omniCloneError, setOmniCloneError] = useState('')
  const cloningOmniRef = useRef(false)

  const onCloneOmniVoice = async (): Promise<void> => {
    if (cloningOmniRef.current) return
    cloningOmniRef.current = true
    const signal = props.getUnmountSignal()
    setUploadingOmniVoice(true)
    setOmniCloneNotice('')
    setOmniCloneError('')
    try {
      const check = await validateCloneAudioFile(props.t, omniCloneConsent, omniCloneFile, signal)
      if (!check.ok) {
        if (check.aborted !== true && check.error !== undefined) setOmniCloneError(check.error)
        return
      }
      const data = await fileToBase64(check.file)
      const result = await props.onSubmitEnrollment({
        body: {
          data,
          mime: check.file.type || 'audio/wav',
          name: omniCloneName.trim() || check.file.name,
          consent: true,
        },
        fallbackError: props.t('settings.provider.voiceUploadFailed'),
        warnOnFailure: false,
      })
      if (signal?.aborted) return
      if (!result.ok) {
        setOmniCloneError(result.errorMessage)
        return
      }
      setOmniCloneName('')
      setOmniCloneFile(undefined)
      setOmniCloneNotice(
        formatMessage(props.t, 'settings.provider.voiceUploaded', { voice: result.settings.voiceName || result.settings.voiceId }),
      )
    } catch {
      if (signal?.aborted) return
      setOmniCloneError(props.t('settings.provider.voiceUploadFailed'))
    } finally {
      cloningOmniRef.current = false
      if (!signal?.aborted) setUploadingOmniVoice(false)
    }
  }

  return (
    <details className={css.studioDrawer}>
      <summary>{props.t('settings.voice.cloneSummary')}</summary>
      <div className={css.studioDrawerBody}>
        <p className={css.fieldHint}>{props.t('settings.voice.reqSummary')}</p>
        {props.selectedCustom !== undefined && (
          <p className={css.infoNote}>
            {formatMessage(props.t, 'settings.voice.cloned', { voice: props.selectedCustom.name || props.selectedCustom.id })}
          </p>
        )}
        <div className={css.formGrid}>
          <div className={css.field}>
            <label htmlFor="live-omni-clone-name" className={css.fieldLabel}>
              {props.t('settings.voice.cloneName')}
            </label>
            <Input
              id="live-omni-clone-name"
              aria-label={props.t('settings.voice.cloneName')}
              placeholder={props.t('settings.voice.cloneNamePlaceholder')}
              maxLength={40}
              value={omniCloneName}
              onChange={(event) => { setOmniCloneName(event.target.value) }}
            />
          </div>
          <div className={css.field}>
            <span className={css.fieldLabel}>{props.t('settings.voice.chooseFile')}</span>
            <label className={css.filePick}>
              <span>{omniCloneFile?.name ?? props.t('settings.voice.chooseFile')}</span>
              <input
                aria-label={props.t('settings.provider.voiceFile')}
                type="file"
                accept="audio/wav,audio/x-wav,audio/mpeg,audio/mp3,audio/mp4,audio/x-m4a,.wav,.mp3,.m4a"
                onChange={(event) => {
                  setOmniCloneFile(event.target.files?.[0])
                  setOmniCloneNotice('')
                  setOmniCloneError('')
                }}
              />
            </label>
          </div>
        </div>
        <Checkbox
          checked={omniCloneConsent}
          onChange={setOmniCloneConsent}
          label={props.t('settings.voice.consent')}
        />
        {omniCloneError.length > 0 && <div className={css.formError} role="alert">{omniCloneError}</div>}
        <div className={css.actionRow}>
          <Button
            variant="primary"
            size="md"
            className={css.submitBtn}
            disabled={uploadingOmniVoice || omniCloneFile === undefined || !omniCloneConsent}
            onClick={() => { void onCloneOmniVoice() }}
          >
            {props.t(uploadingOmniVoice ? 'settings.provider.voiceUploading' : 'settings.voice.cloneButton')}
          </Button>
          {omniCloneNotice.length > 0 && <span className={css.statusText} role="status">{omniCloneNotice}</span>}
        </div>
      </div>
    </details>
  )
}

/** `LiveTtsStudioDrawer` 组件入参。 */
export interface LiveTtsStudioDrawerProps {
  readonly t: VoiceTranslateFn
  readonly voiceName: string
  readonly designAudioRef: RefObject<HTMLAudioElement>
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
export function LiveTtsStudioDrawer(props: LiveTtsStudioDrawerProps) {
  const [studioTab, setStudioTab] = useState<StudioTab>('design')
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

  const onCloneVoice = async (): Promise<void> => {
    if (cloningTtsRef.current) return
    cloningTtsRef.current = true
    const signal = props.getUnmountSignal()
    setUploadingVoice(true)
    setStudioNotice('')
    setStudioError('')
    try {
      const check = await validateCloneAudioFile(props.t, cloneConsent, voiceFile, signal)
      if (!check.ok) {
        if (check.aborted !== true && check.error !== undefined) setStudioError(check.error)
        return
      }
      const data = await fileToBase64(check.file)
      const result = await props.onSubmitEnrollment({
        body: {
          data,
          mime: check.file.type || 'audio/wav',
          name: props.voiceName.trim() || check.file.name,
          consent: true,
          ttsKind: 'clone',
        },
        fallbackError: props.t('settings.provider.voiceUploadFailed'),
        warnOnFailure: true,
        trackRecoveryId: true,
      })
      if (signal?.aborted) return
      if (!result.ok) {
        if (result.recoveryId !== undefined) setRecoveryId(result.recoveryId)
        setStudioError(result.errorMessage)
        return
      }
      setStudioNotice(props.t('settings.tts.cloneCreated'))
      setVoiceFile(undefined)
    } catch {
      if (signal?.aborted) return
      setStudioError(props.t('settings.provider.voiceUploadFailed'))
    } finally {
      cloningTtsRef.current = false
      if (!signal?.aborted) setUploadingVoice(false)
    }
  }

  const onDesignVoice = async (): Promise<void> => {
    if (designingVoiceRef.current) return
    if (!prefixValid) {
      setStudioError(props.t('settings.tts.designPrefixInvalid'))
      return
    }
    if (previewOutOfRange) {
      setStudioError(props.t('settings.tts.previewInvalid'))
      return
    }
    if (promptLen < 1 || promptLen > 500) {
      setStudioError(props.t('settings.tts.designFailed'))
      return
    }
    designingVoiceRef.current = true
    const signal = props.getUnmountSignal()
    setDesigningVoice(true)
    setStudioNotice('')
    setStudioError('')
    try {
      const result = await props.onSubmitEnrollment({
        body: {
          ttsKind: 'design',
          prompt: trimmedPrompt,
          previewText: trimmedPreview,
          ...(trimmedPrefix.length > 0 ? { prefix: trimmedPrefix } : {}),
          name: designName.trim(),
          consent: true,
        },
        fallbackError: props.t('settings.tts.designFailed'),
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
      setStudioNotice(props.t('settings.tts.designed'))
    } catch {
      if (signal?.aborted) return
      setStudioError(props.t('settings.tts.designFailed'))
    } finally {
      designingVoiceRef.current = false
      if (!signal?.aborted) setDesigningVoice(false)
    }
  }

  const onRecoverTtsVoice = async (): Promise<void> => {
    if (recoveringVoiceRef.current) return
    const trimmed = recoveryId.trim()
    if (trimmed.length === 0) return
    recoveringVoiceRef.current = true
    const signal = props.getUnmountSignal()
    setRegisteringVoice(true)
    setRecoverNotice('')
    setRecoverError('')
    try {
      const result = await props.onRecoverVoiceId(trimmed)
      if (signal?.aborted) return
      if (!result.ok) {
        setRecoverError(result.errorMessage)
        return
      }
      setRecoveryId('')
      setRecoverNotice(props.t('settings.tts.registered'))
    } finally {
      recoveringVoiceRef.current = false
      if (!signal?.aborted) setRegisteringVoice(false)
    }
  }

  return (
    <details className={css.studioDrawer}>
      <summary>{props.t('settings.tts.studioSummary')}</summary>
      <div className={css.studioDrawerBody}>
        <SegmentedControl
          id="live-voice-studio"
          label={props.t('settings.studio.modeLabel')}
          value={studioTab}
          onChange={(next) => {
            setStudioTab(next)
            setStudioNotice('')
            setStudioError('')
          }}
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
                <div className={css.field}>
                  <label htmlFor="live-design-name" className={css.fieldLabel}>
                    {props.t('settings.tts.designName')}
                  </label>
                  <Input
                    id="live-design-name"
                    aria-label={props.t('settings.tts.designName')}
                    placeholder={props.t('settings.tts.designNamePlaceholder')}
                    maxLength={40}
                    value={designName}
                    onChange={(event) => { setDesignName(event.target.value) }}
                  />
                </div>
                <div className={css.field}>
                  <label htmlFor="live-design-prefix" className={css.fieldLabel}>
                    {props.t('settings.tts.designPrefix')}
                  </label>
                  <Input
                    id="live-design-prefix"
                    aria-label={props.t('settings.tts.designPrefix')}
                    placeholder={props.t('settings.tts.designPrefixPlaceholder')}
                    maxLength={10}
                    spellCheck={false}
                    value={designPrefix}
                    onChange={(event) => { setDesignPrefix(event.target.value) }}
                  />
                  {!prefixValid && (
                    <p className={css.fieldErrorHint} role="alert">
                      {props.t('settings.tts.designPrefixInvalid')}
                    </p>
                  )}
                </div>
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
                  onChange={(event) => { setDesignPreview(event.target.value) }}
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

              {studioError.length > 0 && <div className={css.formError} role="alert">{studioError}</div>}

              <div className={css.actionRow}>
                <Button
                  variant="primary"
                  size="md"
                  className={css.submitBtn}
                  disabled={designingVoice || !canSubmitDesign}
                  onClick={() => { void onDesignVoice() }}
                >
                  {props.t(designingVoice ? 'settings.tts.creating' : 'settings.tts.create')}
                </Button>
                {studioNotice.length > 0 && <span className={css.statusText} role="status">{studioNotice}</span>}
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
              <p className={css.fieldHint}>{props.t('settings.voice.reqSummary')}</p>

              <div className={css.formGrid}>
                <div className={css.field}>
                  <label htmlFor="live-clone-name" className={css.fieldLabel}>
                    {props.t('settings.voice.cloneName')}
                  </label>
                  <Input
                    id="live-clone-name"
                    aria-label={props.t('settings.voice.cloneName')}
                    placeholder={props.t('settings.voice.cloneNamePlaceholder')}
                    maxLength={40}
                    value={props.voiceName}
                    onChange={(event) => { props.onVoiceNameChange(event.target.value) }}
                  />
                </div>
                <div className={css.field}>
                  <span className={css.fieldLabel}>{props.t('settings.voice.chooseFile')}</span>
                  <label className={css.filePick}>
                    <span>{voiceFile?.name ?? props.t('settings.voice.chooseFile')}</span>
                    <input
                      aria-label={props.t('settings.provider.voiceFile')}
                      type="file"
                      accept="audio/wav,audio/x-wav,audio/mpeg,audio/mp3,audio/mp4,audio/x-m4a,.wav,.mp3,.m4a"
                      onChange={(event) => {
                        setVoiceFile(event.target.files?.[0])
                        setStudioNotice('')
                        setStudioError('')
                      }}
                    />
                  </label>
                </div>
              </div>

              <Checkbox
                checked={cloneConsent}
                onChange={setCloneConsent}
                label={props.t('settings.voice.consent')}
              />

              {studioError.length > 0 && <div className={css.formError} role="alert">{studioError}</div>}

              <div className={css.actionRow}>
                <Button
                  variant="primary"
                  size="md"
                  className={css.submitBtn}
                  disabled={uploadingVoice || voiceFile === undefined || !cloneConsent}
                  onClick={() => { void onCloneVoice() }}
                >
                  {props.t(uploadingVoice ? 'settings.provider.voiceUploading' : 'settings.voice.cloneButton')}
                </Button>
                {studioNotice.length > 0 && <span className={css.statusText} role="status">{studioNotice}</span>}
              </div>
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
              onChange={(event) => { setRecoveryId(event.target.value) }}
            />
            <Button
              size="sm"
              variant="outline"
              className={css.inlineInputBtn}
              disabled={registeringVoice || recoveryId.trim().length === 0}
              onClick={() => { void onRecoverTtsVoice() }}
            >
              {props.t('settings.tts.addVoice')}
            </Button>
          </div>
          {recoverError.length > 0 && <div className={css.formError} role="alert">{recoverError}</div>}
          {recoverNotice.length > 0 && <span className={css.statusText} role="status">{recoverNotice}</span>}
        </div>
      </div>
    </details>
  )
}
