import { memo, useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import {
  Button,
  IconTrashOutlineRegular,
  Input,
  Modal,
  SegmentedControl,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { isImeComposing } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { BUILTIN_WHALE_VOICE_ID, QWEN_OMNI_DEFAULT_VOICE, QWEN_OMNI_VOICES } from '../aliyun/voices-catalog.js'
import {
  formatMessage,
  normalizeReviewStatus,
  VoiceFeedback,
  type CustomVoiceEntry,
  type TransportMode,
  type BuiltinWhaleTtsState,
  type TtsReviewStatus,
  type VoiceTranslateFn,
} from './LiveSettingsConnectionSection.js'
import type { LiveVoiceKey } from './locales.js'
import css from './LiveSettings.module.css'

/** Handpicked companion voices for Qwen3.8-Omni (paired with default 'Tina' = 6 clean cards). */
const CURATED_OMNI_VOICE_IDS = ['Momo', 'Qiao', 'Serena', 'Raymond', 'Ryan'] as const

const CURATED_OMNI_DESC_KEYS: Record<(typeof CURATED_OMNI_VOICE_IDS)[number], LiveVoiceKey> = {
  Momo: 'settings.voice.desc.Momo',
  Qiao: 'settings.voice.desc.Qiao',
  Serena: 'settings.voice.desc.Serena',
  Raymond: 'settings.voice.desc.Raymond',
  Ryan: 'settings.voice.desc.Ryan',
}

function handleRadioGroupKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
  const isNext = event.key === 'ArrowRight' || event.key === 'ArrowDown'
  const isPrev = event.key === 'ArrowLeft' || event.key === 'ArrowUp'
  const isHome = event.key === 'Home'
  const isEnd = event.key === 'End'
  if (!isNext && !isPrev && !isHome && !isEnd) return
  const target = event.target
  if (!(target instanceof HTMLElement)) return
  const currentRadio = target.closest<HTMLButtonElement>('[role="radio"]')
  if (currentRadio === null || !event.currentTarget.contains(currentRadio)) return
  const radios = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)'),
  )
  if (radios.length === 0) return
  const currentIndex = radios.indexOf(currentRadio)
  const nextIndex = isHome
    ? 0
    : isEnd
      ? radios.length - 1
      : ((currentIndex === -1 ? 0 : currentIndex) + (isNext ? 1 : -1) + radios.length) % radios.length
  const nextRadio = radios.at(nextIndex)
  if (nextRadio === undefined) return
  event.preventDefault()
  nextRadio.focus()
  if (nextRadio !== currentRadio) {
    nextRadio.click()
  }
}

const PresetVoiceCard = memo(function PresetVoiceCard(props: {
  readonly value: string
  readonly selected: boolean
  readonly tabIndex: number
  readonly radioDisabled?: boolean
  readonly name: string
  readonly tag?: string | undefined
  readonly desc: string
  readonly retryOnSelected?: boolean
  readonly onSelect: (value: string) => void
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={props.selected}
      tabIndex={props.tabIndex}
      disabled={props.radioDisabled}
      className={css.voiceCard}
      data-selected={props.selected ? '' : undefined}
      onClick={() => {
        if (!props.selected || props.retryOnSelected === true) props.onSelect(props.value)
      }}
    >
      <span className={css.voiceCardBody}>
        <span className={css.voiceCardHeader}>
          <span className={css.voiceCardName}>{props.name}</span>
          {props.tag !== undefined && props.tag.length > 0 && (
            <span className={css.voiceDefaultSuffix}>
              <span aria-hidden="true">·</span>
              <span>{props.tag}</span>
            </span>
          )}
        </span>
        <span className={css.voiceCardDesc}>{props.desc}</span>
      </span>
      {props.selected && (
        <svg
          className={css.voiceCheckIcon}
          viewBox="0 0 16 16"
          width="15"
          height="15"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3.5 8.5 6.5 11.5 12.5 5" />
        </svg>
      )}
    </button>
  )
})

const CustomVoiceCard = memo(function CustomVoiceCard(props: {
  readonly t: VoiceTranslateFn
  readonly voice: CustomVoiceEntry
  readonly selected: boolean
  readonly tabIndex: number
  readonly radioDisabled: boolean
  readonly desc: string
  readonly deleteDisabled: boolean
  readonly showRefresh?: boolean
  readonly refreshDisabled?: boolean
  readonly refreshing?: boolean
  readonly onRefresh?: (id: string) => void
  readonly onSelect: (id: string) => void
  readonly onDelete: (voice: CustomVoiceEntry) => void
  readonly onRenameChange: (id: string, name: string) => void
  readonly onRenameCommit: (id: string) => void
}) {
  const { voice, onRenameChange, onRenameCommit, onRefresh } = props
  const composingRef = useRef(false)
  const [editing, setEditing] = useState(false)
  const editingRef = useRef(false)
  const initialNameRef = useRef(voice.name)
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }, [editing])

  const commitRename = useCallback((): void => {
    if (!editingRef.current) return
    composingRef.current = false
    editingRef.current = false
    setEditing(false)
    onRenameCommit(voice.id)
  }, [onRenameCommit, voice.id])

  const handleRenameInputChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    onRenameChange(voice.id, event.target.value)
  }, [onRenameChange, voice.id])

  const handleCompositionStart = useCallback(() => { composingRef.current = true }, [])
  const handleCompositionEnd = useCallback(() => { composingRef.current = false }, [])

  const handleRenameKeyDown = useCallback((event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event) || composingRef.current || event.key === 'Process') {
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      commitRename()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      composingRef.current = false
      editingRef.current = false
      setEditing(false)
      onRenameChange(voice.id, initialNameRef.current)
    }
  }, [commitRename, onRenameChange, voice.id])

  const handleRefreshClick = useCallback(() => {
    onRefresh?.(voice.id)
  }, [onRefresh, voice.id])

  return (
    <div
      className={props.selected ? `${css.customCard} ${css.customCardActive}` : css.customCard}
      data-selected={props.selected ? '' : undefined}
    >
      <div className={css.customTopRow}>
        <button
          type="button"
          role="radio"
          aria-checked={props.selected}
          tabIndex={props.tabIndex}
          disabled={props.radioDisabled}
          className={css.customSelect}
          onClick={() => { props.onSelect(voice.id) }}
        >
          <span className={css.voiceCardBody}>
            <span className={css.voiceCardName}>{props.voice.name || props.voice.id}</span>
            <span className={css.voiceCardDesc}>{props.desc}</span>
          </span>
        </button>
        <div className={css.voiceCardActions}>
          {props.showRefresh === true && onRefresh !== undefined && (
            <Button
              size="sm"
              variant="outline"
              disabled={props.refreshDisabled === true}
              onClick={handleRefreshClick}
            >
              {props.t(props.refreshing === true ? 'settings.tts.refreshing' : 'settings.tts.refresh')}
            </Button>
          )}
          <Tooltip portal label={props.t('settings.voice.renameAction')}>
            <button
              type="button"
              className={css.voiceIconBtn}
              aria-label={props.t('settings.voice.renameAction')}
              aria-pressed={editing}
              disabled={props.deleteDisabled}
              onMouseDown={(event) => {
                if (editingRef.current) event.preventDefault()
              }}
              onClick={(event) => {
                event.stopPropagation()
                if (editingRef.current) {
                  commitRename()
                } else {
                  initialNameRef.current = props.voice.name
                  editingRef.current = true
                  setEditing(true)
                }
              }}
            >
              <svg
                viewBox="0 0 16 16"
                width="13"
                height="13"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M11.4 2.6a1.4 1.4 0 0 1 2 2L5.6 12.4l-2.8.8.8-2.8 7.8-7.8Z" />
              </svg>
            </button>
          </Tooltip>
          <Tooltip portal label={props.t('settings.voice.deleteVoice')}>
            <button
              type="button"
              className={css.voiceIconBtn}
              aria-label={props.t('settings.voice.deleteVoice')}
              disabled={props.deleteDisabled}
              onClick={(event) => {
                event.stopPropagation()
                props.onDelete(voice)
              }}
            >
              <IconTrashOutlineRegular size={14} aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
      </div>
      {editing && (
        <Input
          ref={inputRef}
          aria-label={props.t('settings.voice.renameVoice')}
          className={css.customRename}
          maxLength={40}
          value={props.voice.name}
          onChange={handleRenameInputChange}
          onCompositionStart={handleCompositionStart}
          onCompositionEnd={handleCompositionEnd}
          onKeyDown={handleRenameKeyDown}
          onBlur={commitRename}
        />
      )}
    </div>
  )
})

function CustomVoiceDeleteModal(props: {
  readonly t: VoiceTranslateFn
  readonly voice: CustomVoiceEntry | undefined
  readonly deletingVoiceIds: ReadonlySet<string>
  readonly onCancel: () => void
  readonly onConfirm: (id: string) => void
}) {
  const { voice, onConfirm } = props
  const handleConfirm = useCallback(() => {
    if (voice !== undefined) onConfirm(voice.id)
  }, [onConfirm, voice])
  if (voice === undefined) return null
  return (
    <Modal
      open
      onClose={props.onCancel}
      title={props.t('settings.voice.deleteVoice')}
      closeLabel={props.t('settings.voice.cancelDelete')}
      description={formatMessage(props.t, 'settings.voice.confirmDelete', {
        name: voice.name || voice.id,
      })}
      footer={(
        <>
          <Button variant="outline" data-modal-autofocus onClick={props.onCancel}>
            {props.t('settings.voice.cancelDelete')}
          </Button>
          <Button
            variant="outline"
            className={css.dangerBtn}
            data-danger-confirm=""
            disabled={props.deletingVoiceIds.has(voice.id)}
            onClick={handleConfirm}
          >
            {props.t('settings.voice.deleteVoice')}
          </Button>
        </>
      )}
    />
  )
}

/** `LiveOmniVoiceSection` 组件入参。 */
export interface LiveOmniVoiceSectionProps {
  readonly needsApiKey: boolean
  readonly t: VoiceTranslateFn
  readonly loading?: boolean
  readonly transportMode?: TransportMode
  readonly disabled?: boolean
  readonly voiceId: string
  readonly omniCustomVoices: readonly CustomVoiceEntry[]
  readonly omniVoiceNotice?: string
  readonly omniVoiceError: string
  readonly omniVoiceToRemove: CustomVoiceEntry | undefined
  readonly deletingVoiceIds: ReadonlySet<string>
  readonly transportControl: React.ReactNode
  readonly cloneDrawer: React.ReactNode
  readonly onSelectVoice: (next: string) => void
  readonly onRenameCustomVoice: (id: string, name: string) => void
  readonly onSaveCustomVoiceRename: (id: string) => void
  readonly onRequestRemoveCustomVoice: (voice: CustomVoiceEntry) => void
  readonly onCancelRemoveCustomVoice: () => void
  readonly onConfirmRemoveCustomVoice: (id: string) => void
}

/**
 * 渲染实时对话（Qwen Omni）传输切换、精选与自定义音色卡片网格、删除弹窗与复刻抽屉容器。
 * @param props - 音色列表状态、删除确认态及各类交互回调。
 * @returns 实时对话音色卡片区域。
 */
export const LiveOmniVoiceSection = memo(function LiveOmniVoiceSection(props: LiveOmniVoiceSectionProps) {
  const locked = props.disabled === true
  const isOmniInactive = props.transportMode === 'asr-tts'
  const defaultVoice = QWEN_OMNI_VOICES.find(option => option.value === QWEN_OMNI_DEFAULT_VOICE)
  const officialVoices = CURATED_OMNI_VOICE_IDS
    .map(id => QWEN_OMNI_VOICES.find(option => option.value === id))
    .filter((option): option is (typeof QWEN_OMNI_VOICES)[number] => option !== undefined)
  const extraSelectedOmni = props.voiceId !== '' && props.voiceId !== BUILTIN_WHALE_VOICE_ID
    && props.voiceId !== QWEN_OMNI_DEFAULT_VOICE
    && !CURATED_OMNI_VOICE_IDS.some(id => id === props.voiceId)
    ? QWEN_OMNI_VOICES.find(option => option.value === props.voiceId)
    : undefined
  const curatedOmniVoices = extraSelectedOmni === undefined ? officialVoices : [...officialVoices, extraSelectedOmni]
  const whaleOmniSelected = props.voiceId === '' || props.voiceId === BUILTIN_WHALE_VOICE_ID
  const hasSelectedOmni = whaleOmniSelected
    || props.voiceId === QWEN_OMNI_DEFAULT_VOICE
    || curatedOmniVoices.some(option => option.value === props.voiceId)
    || props.omniCustomVoices.some(voice => voice.id === props.voiceId)

  const defaultVoiceId = defaultVoice?.value ?? QWEN_OMNI_DEFAULT_VOICE

  const omniPicker = isOmniInactive ? null : (
    <div
      className={css.voiceGrid}
      role="radiogroup"
      aria-label={props.t('settings.voice.pick')}
      onKeyDown={handleRadioGroupKeyDown}
    >
      <PresetVoiceCard
        value=""
        selected={whaleOmniSelected}
        tabIndex={whaleOmniSelected || !hasSelectedOmni ? 0 : -1}
        radioDisabled={locked}
        name={props.t('settings.whale.voiceName')}
        tag={props.t('settings.voice.defaultTag')}
        desc={props.t('settings.whale.voiceDesc')}
        onSelect={props.onSelectVoice}
      />

      <PresetVoiceCard
        value={defaultVoiceId}
        selected={props.voiceId === defaultVoiceId}
        tabIndex={props.voiceId === defaultVoiceId ? 0 : -1}
        radioDisabled={locked}
        name={defaultVoice?.name ?? props.t('settings.provider.voiceDefaultName')}
        desc={props.t('settings.voice.desc.Tina')}
        onSelect={props.onSelectVoice}
      />

      {curatedOmniVoices.map((option) => {
        const desc = Object.hasOwn(CURATED_OMNI_DESC_KEYS, option.value)
          ? props.t(CURATED_OMNI_DESC_KEYS[option.value as keyof typeof CURATED_OMNI_DESC_KEYS])
          : option.description.replaceAll("'", '')
        const selected = props.voiceId === option.value
        return (
          <PresetVoiceCard
            key={option.value}
            value={option.value}
            selected={selected}
            tabIndex={selected ? 0 : -1}
            radioDisabled={locked}
            name={option.name}
            desc={desc}
            onSelect={props.onSelectVoice}
          />
        )
      })}

      {props.omniCustomVoices.map((voice) => {
        const selected = props.voiceId === voice.id
        return (
          <CustomVoiceCard
            key={voice.id}
            t={props.t}
            voice={voice}
            selected={selected}
            tabIndex={selected ? 0 : -1}
            radioDisabled={locked}
            desc={props.t('settings.voice.myVoiceTag')}
            deleteDisabled={locked || props.deletingVoiceIds.has(voice.id)}
            onSelect={props.onSelectVoice}
            onDelete={props.onRequestRemoveCustomVoice}
            onRenameChange={props.onRenameCustomVoice}
            onRenameCommit={props.onSaveCustomVoiceRename}
          />
        )
      })}
    </div>
  )

  const controls = props.loading === true ? (
    <div className={css.skeletonBlock} aria-hidden="true" />
  ) : (
    <>
      {props.transportControl}
      {omniPicker}
      <VoiceFeedback wrappedNotice notice={props.omniVoiceNotice} error={props.omniVoiceError} />
      <CustomVoiceDeleteModal
        t={props.t}
        voice={props.omniVoiceToRemove}
        deletingVoiceIds={props.deletingVoiceIds}
        onCancel={props.onCancelRemoveCustomVoice}
        onConfirm={props.onConfirmRemoveCustomVoice}
      />

      {!isOmniInactive && props.cloneDrawer}
    </>
  )

  if (props.needsApiKey && isOmniInactive && !props.omniVoiceError) {
    return (
      <details className={css.realtimeDrawer} data-voice-card="realtime">
        <summary className={css.sectionTitle}>
          <span className={css.realtimeDrawerSummaryLead}>{props.t('settings.voice.cardTitle')}</span>
          <span className={css.realtimeDrawerMeta}>{props.t('settings.tts.separate')}</span>
        </summary>
        <div className={css.realtimeControls}>{controls}</div>
      </details>
    )
  }

  return (
    <section className={css.section} data-voice-card="realtime" aria-busy={props.loading === true ? 'true' : undefined}>
      <div className={css.sectionHead}>
        <div className={css.sectionHeading}>
          <div className={css.sectionTitle}>{props.t('settings.voice.cardTitle')}</div>
        </div>
      </div>

      {controls}
    </section>
  )
})

/** 可选播报语速档位（与服务端 0.75..1.5 校验区间一致）。 */
const SPEECH_RATE_PRESETS = ['0.85', '1', '1.15', '1.3', '1.45'] as const
type SpeechRateOption = (typeof SPEECH_RATE_PRESETS)[number]

const TTS_STATUS_KEY: Record<TtsReviewStatus, LiveVoiceKey> = {
  OK: 'settings.tts.ready',
  DEPLOYING: 'settings.tts.reviewPending',
  UNDEPLOYED: 'settings.tts.rejected',
  UNKNOWN: 'settings.tts.unchecked',
}

const WHALE_TTS_STATE_DESC_KEY: Partial<Record<BuiltinWhaleTtsState, LiveVoiceKey>> = {
  unconfigured: 'settings.whale.voiceDescNoKey',
  deploying: 'settings.whale.voiceDescDeploying',
  failed: 'settings.whale.voiceDescFailed',
  ready: 'settings.whale.voiceDescBound',
}

function nearestSpeechRateOption(rate: number | undefined): SpeechRateOption {
  const target = typeof rate === 'number' && Number.isFinite(rate) ? rate : 1
  let best: SpeechRateOption = '1'
  let bestDiff = Math.abs(target - 1)
  for (const candidate of SPEECH_RATE_PRESETS) {
    const diff = Math.abs(target - Number(candidate))
    if (diff < bestDiff) {
      bestDiff = diff
      best = candidate
    }
  }
  return best
}

/** `LiveTtsVoiceSection` 组件入参。 */
export interface LiveTtsVoiceSectionProps {
  readonly t: VoiceTranslateFn
  readonly loading?: boolean
  readonly disabled?: boolean
  readonly needsApiKey?: boolean
  readonly builtinWhaleTtsBound?: boolean
  readonly builtinWhaleTtsState?: BuiltinWhaleTtsState
  readonly onJumpToConnection?: () => void
  readonly defaultTtsVoice: string
  readonly effectiveTtsVoice: string
  readonly ttsVoiceId: string
  readonly speechRate?: number
  readonly clearingCache?: boolean
  readonly ttsCustomVoices: readonly CustomVoiceEntry[]
  readonly ttsStatuses: Readonly<Record<string, TtsReviewStatus>>
  readonly refreshingVoiceId: string
  readonly ttsVoiceToRemove: CustomVoiceEntry | undefined
  readonly deletingVoiceIds: ReadonlySet<string>
  readonly ttsNotice: string
  readonly ttsError: string
  readonly studioDrawer: React.ReactNode
  readonly onSelectTtsVoice: (next: string) => void
  readonly onSelectSpeechRate?: (next: number) => void
  readonly onClearVoiceCache?: () => void
  readonly onRefreshTtsVoice: (id: string) => void
  readonly onRenameCustomVoice: (id: string, name: string) => void
  readonly onSaveCustomVoiceRename: (id: string) => void
  readonly onRequestRemoveTtsVoice: (voice: CustomVoiceEntry) => void
  readonly onCancelRemoveTtsVoice: () => void
  readonly onConfirmRemoveTtsVoice: (id: string) => void
}

/**
 * 渲染 CosyVoice 播报预设与自定义音色卡片网格（含状态刷新、改名与删除）以及工坊抽屉容器。
 * @param props - TTS 音色目录状态、刷新状态、提示信息与交互回调。
 * @returns CosyVoice 音色卡片区域。
 */
export const LiveTtsVoiceSection = memo(function LiveTtsVoiceSection(props: LiveTtsVoiceSectionProps) {
  const { onSelectSpeechRate } = props
  const handleSelectSpeechRateOption = useCallback((next: SpeechRateOption) => {
    onSelectSpeechRate?.(Number(next))
  }, [onSelectSpeechRate])
  const locked = props.disabled === true
  const classicVoice = { id: 'longanhuan', name: props.t('settings.tts.name.anhuanClassic'), desc: props.t('settings.tts.desc.anhuan') }
  const usesClassicDefault = props.defaultTtsVoice === classicVoice.id
  const whaleTtsSelected = props.ttsVoiceId === '' || props.ttsVoiceId === BUILTIN_WHALE_VOICE_ID
  const whaleTtsDescKey: LiveVoiceKey = props.needsApiKey === true
    ? 'settings.whale.voiceDescNoKey'
    : (props.builtinWhaleTtsState !== undefined ? WHALE_TTS_STATE_DESC_KEY[props.builtinWhaleTtsState] : undefined)
      ?? (props.builtinWhaleTtsBound === true ? 'settings.whale.voiceDescBound' : 'settings.whale.voiceDesc')
  const whaleTtsDesc = props.t(whaleTtsDescKey)
  const ttsPresetCards: readonly {
    id: string
    name: string
    desc: string
    isDefault?: boolean
  }[] = [
    {
      id: '',
      name: props.t('settings.whale.voiceName'),
      desc: whaleTtsDesc,
      isDefault: true,
    },
    ...(usesClassicDefault
      ? []
      : [{ id: 'longanhuan_v3', name: props.t('settings.tts.name.anhuanV3'), desc: props.t('settings.tts.desc.default') }]),
    { id: 'longhuhu_v3', name: props.t('settings.tts.name.huhuV3'), desc: props.t('settings.tts.desc.huhuV3') },
    { id: 'longanyang', name: props.t('settings.tts.name.anyang'), desc: props.t('settings.tts.desc.anyang') },
    classicVoice,
  ]
  const hasSelectedTts = whaleTtsSelected
    || ttsPresetCards.some(preset => preset.id !== '' && props.effectiveTtsVoice === preset.id)
    || props.ttsCustomVoices.some(voice => props.ttsVoiceId === voice.id)

  const statusTextFor = (id: string, fallback?: string): string => {
    const resolved = props.ttsStatuses[id] ?? (fallback !== undefined ? normalizeReviewStatus(fallback) : 'UNKNOWN')
    return props.t(TTS_STATUS_KEY[resolved])
  }

  return (
    <section className={css.section} data-voice-card="tts" aria-busy={props.loading === true ? 'true' : undefined}>
      <div className={css.sectionHead}>
        <div className={css.sectionHeading}>
          <div className={css.sectionTitle}>{props.t('settings.tts.cardTitle')}</div>
          <div className={css.sectionHint}>{props.t('settings.tts.cardHint')}</div>
        </div>
        {props.loading !== true && props.onClearVoiceCache !== undefined && (
          <Button
            size="sm"
            variant="outline"
            disabled={locked || props.clearingCache === true}
            onClick={props.onClearVoiceCache}
          >
            {props.t(props.clearingCache === true ? 'settings.tts.clearingCache' : 'settings.tts.clearCache')}
          </Button>
        )}
      </div>

      {props.loading === true ? (
        <div
          className={css.skeletonBlock}
          role="status"
          aria-busy="true"
          aria-label={props.t('settings.connection.loading')}
          data-voice-loading=""
        />
      ) : (
        <>
          {props.needsApiKey === true && !props.ttsError && (
            <div className={css.voiceLockHintRow} data-voice-key-hint="">
              <span className={css.voiceLockHint}>{props.t('settings.tts.unlockHint')}</span>
              {props.onJumpToConnection !== undefined && (
                <button type="button" className={css.inlineActionLink} onClick={props.onJumpToConnection}>
                  {props.t('settings.connection.goConfigure')}
                </button>
              )}
            </div>
          )}
          <div
            className={css.voiceGrid}
            role="radiogroup"
            aria-label={props.t('settings.tts.voice')}
            onKeyDown={handleRadioGroupKeyDown}
          >
            {ttsPresetCards.map((preset, index) => {
              const selected = preset.id === ''
                ? whaleTtsSelected
                : (!whaleTtsSelected && props.effectiveTtsVoice === preset.id)
              if (props.needsApiKey === true && preset.id !== '' && !selected) return null
              return (
                <PresetVoiceCard
                  key={preset.id || BUILTIN_WHALE_VOICE_ID}
                  value={preset.id}
                  selected={selected}
                  tabIndex={selected || (!hasSelectedTts && index === 0) ? 0 : -1}
                  radioDisabled={locked}
                  name={preset.name}
                  tag={preset.isDefault === true ? props.t('settings.voice.defaultTag') : undefined}
                  desc={preset.desc}
                  retryOnSelected={preset.id === '' && props.builtinWhaleTtsState === 'failed'}
                  onSelect={props.onSelectTtsVoice}
                />
              )
            })}

            {props.ttsCustomVoices.map((voice) => {
              const status = props.ttsStatuses[voice.id] ?? (voice.status !== undefined ? normalizeReviewStatus(voice.status) : undefined)
              const selected = props.ttsVoiceId === voice.id
              const notReady = !selected && status !== 'OK'
              return (
                <CustomVoiceCard
                  key={voice.id}
                  t={props.t}
                  voice={voice}
                  selected={selected}
                  tabIndex={selected ? 0 : -1}
                  radioDisabled={locked || notReady}
                  desc={statusTextFor(voice.id, voice.status)}
                  deleteDisabled={locked || props.deletingVoiceIds.has(voice.id)}
                  onSelect={props.onSelectTtsVoice}
                  onDelete={props.onRequestRemoveTtsVoice}
                  onRenameChange={props.onRenameCustomVoice}
                  onRenameCommit={props.onSaveCustomVoiceRename}
                  showRefresh={notReady}
                  refreshDisabled={locked || props.refreshingVoiceId !== ''}
                  refreshing={props.refreshingVoiceId === voice.id}
                  onRefresh={props.onRefreshTtsVoice}
                />
              )
            })}
          </div>

          <div className={css.subDivider} />

          <div className={css.subBlock} data-voice-speech-rate="">
            <div className={css.fieldLabelRow}>
              <span className={css.fieldLabel}>{props.t('settings.tts.speechRate')}</span>
            </div>
            <SegmentedControl
              id="live-tts-speech-rate"
              className={css.speechRateControl}
              label={props.t('settings.tts.speechRate')}
              value={nearestSpeechRateOption(props.speechRate)}
              onChange={handleSelectSpeechRateOption}
              options={[
                { value: '0.85', label: '0.85×', disabled: locked },
                { value: '1', label: '1.0×', disabled: locked },
                { value: '1.15', label: '1.15×', disabled: locked },
                { value: '1.3', label: '1.3×', disabled: locked },
                { value: '1.45', label: '1.45×', disabled: locked },
              ]}
            />
          </div>

          <VoiceFeedback
            wrappedNotice
            notice={props.ttsNotice}
            error={props.ttsError}
            errorAction={props.needsApiKey === true && props.onJumpToConnection !== undefined ? (
              <button type="button" className={css.errorActionBtn} onClick={props.onJumpToConnection}>
                {props.t('settings.connection.goConfigure')}
              </button>
            ) : undefined}
          />
          <CustomVoiceDeleteModal
            t={props.t}
            voice={props.ttsVoiceToRemove}
            deletingVoiceIds={props.deletingVoiceIds}
            onCancel={props.onCancelRemoveTtsVoice}
            onConfirm={props.onConfirmRemoveTtsVoice}
          />

          {props.studioDrawer}
        </>
      )}
    </section>
  )
})
