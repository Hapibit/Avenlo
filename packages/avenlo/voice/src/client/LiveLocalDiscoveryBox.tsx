import { Button, Checkbox, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './LiveSettings.module.css'
import type { LiveVoiceKey } from './locales.js'

/** 本地发现服务能力标签枚举。 */
export type LocalVoiceDiscoveryCapabilityTag = 'fast-local-asr' | 'natural-local-tts'

/** 从本机环回语音发现接口解析出的可点击候选服务条目。 */
export interface LocalVoiceDiscoveryCandidate {
  readonly baseUrl: string
  readonly label: string
  readonly asrModels: readonly string[]
  readonly ttsModels: readonly string[]
  readonly recommendedAsrModel?: string
  readonly recommendedTtsModel?: string
  readonly capabilityTags?: readonly LocalVoiceDiscoveryCapabilityTag[]
}

/** 局部文本翻译与格式化回调。 */
export type DiscoveryTranslateFn = (key: LiveVoiceKey, params?: Record<string, string | number>) => string

/** Derive OpenAI-compatible connection draft fields from a discovered local voice endpoint, clearing unsupported capabilities. */
export function resolveLocalVoiceCandidatePatch(candidate: LocalVoiceDiscoveryCandidate): {
  readonly openaiBaseUrl: string
  readonly openaiAsrModel: string
  readonly openaiTtsModel: string
} {
  const tags = candidate.capabilityTags
  const hasCapabilityFilter = tags !== undefined && tags.length > 0
  const allowAsr = !hasCapabilityFilter || tags.includes('fast-local-asr')
  const allowTts = !hasCapabilityFilter || tags.includes('natural-local-tts')
  const rawAsr = allowAsr ? (candidate.recommendedAsrModel ?? candidate.asrModels.at(0)) : undefined
  const rawTts = allowTts ? (candidate.recommendedTtsModel ?? candidate.ttsModels.at(0)) : undefined
  return {
    openaiBaseUrl: candidate.baseUrl,
    openaiAsrModel: rawAsr !== undefined && rawAsr.length > 0 ? rawAsr : '',
    openaiTtsModel: rawTts !== undefined && rawTts.length > 0 ? rawTts : '',
  }
}

/** 渲染本机语音探测操作条、ONNX 预设扫描开关及候选服务能力胶囊列表。 */
export function LiveLocalDiscoveryBox(props: {
  readonly locked: boolean
  readonly scanning: boolean
  readonly includeOnnxPresets: boolean
  readonly onIncludeOnnxPresetsChange?: (next: boolean) => void
  readonly scanError?: string
  readonly scanDone: boolean
  readonly candidates: readonly LocalVoiceDiscoveryCandidate[]
  readonly selectedBaseUrl: string
  readonly onScan: () => void
  readonly onApplyCandidate?: (candidate: LocalVoiceDiscoveryCandidate) => void
  readonly t: DiscoveryTranslateFn
  readonly format: (key: LiveVoiceKey, params?: Record<string, string | number>) => string
}) {
  const hasError = props.scanError !== undefined && props.scanError.length > 0
  return (
    <details className={css.studioDrawer} data-voice-local-discovery="true">
      <summary>{props.t('settings.openai.scanSummary')}</summary>
      <div className={css.localDiscoveryBox}>
        <div className={css.localDiscoveryHeader}>
          <Button variant="outline" size="sm" disabled={props.locked || props.scanning} onClick={props.onScan}>
            {props.t(props.scanning ? 'settings.openai.scanningLocal' : 'settings.openai.scanLocal')}
          </Button>
          <span className={css.fieldHint}>{props.t('settings.openai.scanHint')}</span>
        </div>
        {props.onIncludeOnnxPresetsChange !== undefined && (
          <Checkbox
            checked={props.includeOnnxPresets}
            disabled={props.locked || props.scanning}
            onChange={props.onIncludeOnnxPresetsChange}
            label={props.t('settings.openai.scanOnnxPresets')}
          />
        )}
        {hasError && <div className={css.formError} role="alert">{props.scanError}</div>}
        {props.candidates.length > 0 && (
          <div className={css.discoveryPillList}>
            {props.candidates.map((candidate) => {
              const asr = candidate.recommendedAsrModel ?? candidate.asrModels.at(0)
              const tts = candidate.recommendedTtsModel ?? candidate.ttsModels.at(0)
              const modelSummary = asr !== undefined && tts !== undefined
                ? props.format('settings.openai.scanCandidateModelsBoth', { asr, tts })
                : asr !== undefined
                  ? props.format('settings.openai.scanCandidateModelsAsr', { asr })
                  : tts !== undefined
                    ? props.format('settings.openai.scanCandidateModelsTts', { tts })
                    : ''
              const selected = props.selectedBaseUrl.trim() === candidate.baseUrl
              const tags = candidate.capabilityTags ?? []
              return (
                <button
                  key={candidate.baseUrl}
                  type="button"
                  className={css.discoveryPill}
                  data-selected={selected ? 'true' : undefined}
                  disabled={props.locked}
                  aria-label={props.format('settings.openai.scanCandidateAria', { label: candidate.label, url: candidate.baseUrl })}
                  onClick={() => { props.onApplyCandidate?.(candidate) }}
                >
                  <span className={css.discoveryPillTitle}>{candidate.label}</span>
                  <span className={css.discoveryPillUrl}>{candidate.baseUrl}</span>
                  {modelSummary.length > 0 && <span className={css.discoveryPillMeta}>{modelSummary}</span>}
                  {tags.length > 0 && (
                    <span className={css.discoveryTagRow}>
                      {tags.map(tag => (
                        <Tag key={tag} tone={tag === 'fast-local-asr' ? 'info' : 'success'}>
                          {props.t(tag === 'fast-local-asr' ? 'settings.openai.scanCapabilityAsr' : 'settings.openai.scanCapabilityTts')}
                        </Tag>
                      ))}
                    </span>
                  )}
                </button>
              )
            })}
          </div>
        )}
        {props.scanDone && props.candidates.length === 0 && !hasError && (
          <p className={css.fieldHint} role="status">{props.t('settings.openai.scanEmpty')}</p>
        )}
      </div>
    </details>
  )
}
