/**
 * Auxiliary-model oral excerpt selection and shared playback state contracts extracted from
 * `controller-spoken.ts` to keep spoken playback coordination cohesive and below file-size ceilings.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AuxiliaryModel, type AuxiliarySlot } from '@deepseek-ai/dsh-auxiliary-model'
import type {
  ConfigureCall,
  LlmCallControls,
  LlmResolvedModelInfo,
  ReasoningEffortId,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  extractSpokenSummary,
  type SentenceChunker,
  type SpokenStreamExtractor,
} from './text.js'
import {
  buildVoiceUserMessage,
  MAX_SPOKEN_CHARS,
  MAX_SPOKEN_SENTENCES,
  type VoiceTurnTrace,
} from './controller-helpers.js'

/** `asr-tts` 模式下单步流式 `<spoken>` 切片与语音合成协调状态。 */
export interface OwnedStreamSpeechState {
  readonly turn: number
  readonly step: number
  readonly attemptId: string
  revision: number
  readonly generation: number
  readonly responseId: string
  readonly extractor: SpokenStreamExtractor
  readonly chunker: SentenceChunker
  trace: VoiceTurnTrace | undefined
  sentenceCount: number
  charCount: number
  hasToolCall: boolean
  preparedSpeech: boolean
  startedSpeaking: boolean
  finishedSpeaking: boolean
  abandoned: boolean
}

/** Omni 模式下绑定一代语音与可选响应 ID 的播报授权票据。 */
export interface OmniPlaybackGrant {
  readonly generation: number
  readonly turn: number
  responseId?: string
  readonly trace?: VoiceTurnTrace
  speculative?: boolean
}

/** 语音口语节选辅助模型任务槽位定义。 */
const VOICE_ORAL_SELECTION_AUXILIARY_TASK = {
  id: 'avenlo-voice-oral-selection',
  defaultModel: 'auxiliary' as const,
  defaultEffort: 'lowest' as const,
  label: {
    en: 'Voice spoken excerpt selection',
    zh: '语音口语节选',
    ja: '音声抜粋選択',
    de: 'Auswahl gesprochener Sprachauszüge',
    es: 'Selección de extractos hablados',
    fr: 'Sélection d’extraits parlés',
    pt: 'Seleção de trechos falados',
    ru: 'Выбор озвучиваемого фрагмента',
  },
} as const

const voiceAuxiliarySlotsByCtx = new WeakMap<object, AuxiliarySlot>()

function bindVoiceOralAuxiliarySlot(ctx: Context | undefined): AuxiliarySlot | undefined {
  if (ctx === undefined) return undefined
  const cached = voiceAuxiliarySlotsByCtx.get(ctx)
  if (cached !== undefined) return cached
  const fiber: unknown = Reflect.get(ctx, 'fiber')
  if (fiber === undefined || typeof ctx.inject !== 'function') return undefined
  const slot = AuxiliaryModel.bindSlot(ctx, VOICE_ORAL_SELECTION_AUXILIARY_TASK, 'builtin')
  voiceAuxiliarySlotsByCtx.set(ctx, slot)
  return slot
}

function isErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && Reflect.get(error, 'code') === code
}

const pickLowReasoningEffort: ConfigureCall = (
  controls: Readonly<LlmCallControls>,
  modelInfo: Readonly<LlmResolvedModelInfo>,
): LlmCallControls => {
  const efforts = modelInfo.reasoning?.efforts
  if (efforts === undefined || efforts.length === 0) return { ...controls }
  const ids = efforts
    .map(item => item.id)
    .filter((id): id is ReasoningEffortId => typeof id === 'string' && id.length > 0)
  for (const preferred of ['off', 'none', 'minimal', 'low']) {
    const match = ids.find(id => String(id) === preferred)
    if (match !== undefined) return { ...controls, reasoningEffort: match }
  }
  const firstId = ids.at(0)
  return firstId === undefined ? { ...controls } : { ...controls, reasoningEffort: firstId }
}

function logVoiceOralDebug(hostCtx: Context | undefined, agent: Agent, message: string, detail?: unknown): void {
  const logger = hostCtx?.logger ?? agent.ctx.logger
  if (typeof logger.debug === 'function') {
    if (detail === undefined) logger.debug(message)
    else logger.debug(message, detail)
  }
}

/**
 * Invoke the voice oral-selection auxiliary route strictly via `AuxiliaryModel`
 * (`allowPrimaryFallback: false`) to pick a concise spoken excerpt from a long assistant reply.
 * Never silently falls back to `primaryRoute` when the auxiliary slot is unavailable or errors.
 */
export async function runVoiceOralSelectionCall(options: {
  readonly hostCtx?: Context
  readonly agent: Agent
  readonly prompt: string
  readonly maxOutputTokens: number
  readonly signal: AbortSignal
}): Promise<{ readonly kind: 'text'; readonly text: string } | { readonly kind: 'unavailable' }> {
  const { hostCtx, agent, prompt, maxOutputTokens, signal } = options
  signal.throwIfAborted()
  const llm = hostCtx?.get('llm') ?? agent.ctx.get('llm')
  if (llm === undefined) return { kind: 'unavailable' }
  const primaryRoute = agent.options.provider !== undefined && agent.options.model !== undefined
    ? { provider: agent.options.provider, model: agent.options.model }
    : undefined
  const slot = bindVoiceOralAuxiliarySlot(hostCtx) ?? bindVoiceOralAuxiliarySlot(agent.ctx)
  if (slot === undefined) {
    logVoiceOralDebug(hostCtx, agent, '[avenlo-voice] oral selection skipped: auxiliaryModel slot unavailable')
    return { kind: 'unavailable' }
  }
  let route: { readonly provider: string; readonly model: string }
  let configureCall: ConfigureCall
  try {
    const selection = await slot.resolve(primaryRoute, signal, { allowPrimaryFallback: false })
    route = selection.route
    configureCall = (controls, modelInfo) => {
      const configured = selection.configure(controls, modelInfo)
      return {
        ...(configured.reasoningEffort === undefined ? pickLowReasoningEffort(configured, modelInfo) : configured),
        maxTokens: maxOutputTokens,
      }
    }
  } catch (resolveError: unknown) {
    signal.throwIfAborted()
    const detail = resolveError instanceof Error ? resolveError.message : String(resolveError)
    logVoiceOralDebug(hostCtx, agent, '[avenlo-voice] oral selection skipped: auxiliaryModel resolve failed (%s)', detail)
    return { kind: 'unavailable' }
  }

  const messages = [
    buildVoiceUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] }),
  ]
  let stream: AsyncIterable<StreamChunk>
  if (typeof llm.prepareCall === 'function') {
    try {
      const prepared = await llm.prepareCall(
        { provider: route.provider, model: route.model, maxTokens: maxOutputTokens },
        signal,
        configureCall,
      )
      stream = prepared.stream({
        ...prepared.config,
        sessionId: agent.session.id,
        system: '',
        messages,
        signal,
      })
    } catch (prepareError: unknown) {
      signal.throwIfAborted()
      if (isErrorCode(prepareError, 'NO_ADAPTER')) {
        stream = llm.stream({
          provider: route.provider,
          model: route.model,
          sessionId: agent.session.id,
          system: '',
          maxTokens: maxOutputTokens,
          messages,
          signal,
        })
      } else {
        throw prepareError
      }
    }
  } else {
    stream = llm.stream({
      provider: route.provider,
      model: route.model,
      sessionId: agent.session.id,
      system: '',
      maxTokens: maxOutputTokens,
      messages,
      signal,
    })
  }

  let text = ''
  let finishKind: string | undefined
  for await (const chunk of stream) {
    signal.throwIfAborted()
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'finish') finishKind = chunk.reason.kind
  }
  if (finishKind === 'error' || finishKind === 'aborted') return { kind: 'unavailable' }
  return { kind: 'text', text }
}

/**
 * The voice surface speaks a distilled summary, never raw Markdown or URLs.
 * A shared response keeps its qualification without reading request identifiers.
 * @param text - 委托 Worker 产出的完整回复文本。
 * @param firstParagraphOnly - 本轮是否使用过工具调用并仅提取首段摘要。
 * @returns 适合进入语音摘要通道的精炼文本。
 */
export function spokenResultText(text: string, firstParagraphOnly: boolean): string {
  const trimmed = text.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('Shared worker response for requests ')) {
    const splitAt = trimmed.indexOf('\n\n')
    if (splitAt > 0) {
      const prefix = 'Shared worker response, individual fulfillment is not verified.'
      const summary = extractSpokenSummary(trimmed.slice(splitAt + 2), {
        maxChars: MAX_SPOKEN_CHARS - prefix.length - 2,
        maxSentences: MAX_SPOKEN_SENTENCES - 1,
        firstParagraphOnly,
      }) || '结果已整理并保留在文字对话里。'
      return `${prefix}\n\n${summary}`
    }
  }
  return extractSpokenSummary(text, { firstParagraphOnly }) || '结果已整理并保留在文字对话里。'
}
