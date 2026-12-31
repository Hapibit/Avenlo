/**
 * Voice Feynman micro-review bridge (`avenloStudyVoice`):
 * - Formats scrubbed, concise spoken Chinese Feynman check prompts (<= 120 chars).
 * - Synthesizes 24k PCM via `avenloReminderSpeech` while skipping active realtime calls and silent mode.
 * - Transcribes single-utterance 16k PCM via `avenloVoiceAsr` without opening a live voice call
 *   and produces an active-recall tutor follow-up prompt backed by `avenlo_memory_study_review`.
 */
import { briefErrorMessage } from './host-utils.js'
import {
  cleanSpokenBroadcastText,
  ReminderSensitiveCredentialError,
  scrubReminderSecrets,
} from './reminder-speech.js'

const MAX_SPOKEN_PROMPT_CHARS = 120
const MAX_TOPIC_SPOKEN_CHARS = 28
const MAX_HINT_SPOKEN_CHARS = 44
const MAX_ERROR_TAG_SPOKEN_CHARS = 24
const MAX_TRANSCRIPT_PROMPT_CHARS = 1_600

const FALLBACK_SPOKEN_STUDY_PROMPT = '来做一个简短的费曼复习吧：试着用你自己的话讲讲刚才学到的核心概念。'

const EXTRA_SECRET_RE = new RegExp(
  [
    String.raw`\bBearer\s+[A-Za-z0-9._~+/=-]{6,}`,
    String.raw`["']?(?:api[\s_-]?key|access[\s_-]?token|refresh[\s_-]?token|secret[\s_-]?key|private[\s_-]?key|password|passwd|passphrase|secret|token|authorization|cookie|session[\s_-]?id|credential|密钥|密码|口令)["']?\s*(?:[:=：]|是|为|\bis\b)\s*(?:["'][^"'\r\n]*["']|[^\s,"'}\]]+)`,
  ].join('|'),
  'giu',
)
const RAW_JSON_OBJECT_RE = /\{[^{}]*["'][^"'\r\n]{1,64}["']\s*:[^{}]*\}/gu
const JSON_STRIP_MAX_PASSES = 8
const OPAQUE_ID_RE = new RegExp(
  [
    String.raw`\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b`,
    String.raw`\b(?:mem|study|item|card|node|rec|evt|msg)[-_][a-z0-9_-]{4,}\b`,
  ].join('|'),
  'giu',
)
const ASCII_CTRL_RE = /[\u0000-\u001F\u007F]/gu

/** Learning review candidate queued for spoken Feynman recall checks. */
export interface StudyVoicePromptItem {
  readonly id: string
  readonly topic: string
  readonly text: string
  readonly errorTag?: string | undefined
  readonly urgency?: number | undefined
}

/** Result returned by {@link StudyVoiceBridge.speakStudyQuestion}. */
export type SpeakStudyQuestionResult =
  | {
    readonly spoken: true
    readonly prompt: string
    readonly pcm24k: Buffer
  }
  | {
    readonly spoken: false
    readonly reason:
      | 'active-voice-call'
      | 'companion-silent'
      | 'speech-unavailable'
      | 'aborted'
      | 'synthesis-failed'
    readonly prompt?: string | undefined
    readonly detail?: string | undefined
  }

/** Result returned by {@link StudyVoiceBridge.transcribeFeynmanUtterance}. */
export type TranscribeFeynmanResult =
  | {
    readonly ok: true
    readonly text: string
    readonly followupPrompt: string
  }
  | {
    readonly ok: false
    readonly reason:
      | 'active-voice-call'
      | 'asr-unavailable'
      | 'invalid-audio'
      | 'empty-transcript'
      | 'aborted'
      | 'asr-failed'
    readonly text: ''
    readonly followupPrompt: ''
    readonly detail?: string | undefined
  }

/** Optional options accepted by {@link StudyVoiceBridge.transcribeFeynmanUtterance}. */
export interface TranscribeFeynmanOptions {
  readonly topic?: string | undefined
  readonly sessionId?: string | undefined
}

/** Read-only host service contract for voice Feynman study checks (`ctx.avenloStudyVoice`). */
export interface StudyVoiceBridge {
  /**
   * Synthesize a scrubbed 24 kHz spoken Feynman study question while respecting active calls and silence.
   * @param item - Study prompt item carrying topic, excerpt, and optional error tag.
   * @param signal - Optional caller abort signal.
   * @param options - Optional target session context for active-call checks.
   * @returns Structured spoken synthesis outcome with optional PCM16 audio buffer.
   */
  speakStudyQuestion(
    item: StudyVoicePromptItem,
    signal?: AbortSignal,
    options?: { readonly sessionId?: string | undefined },
  ): Promise<SpeakStudyQuestionResult>
  /**
   * Transcribe a single 16 kHz PCM Feynman oral explanation without opening a live voice call.
   * @param pcm16k - Mono 16 kHz PCM16 audio buffer recorded from a single utterance.
   * @param signal - Optional caller abort signal.
   * @param topicOrOptions - Optional concept topic string or structured session/topic options.
   * @returns Structured ASR transcript and formatted non-sycophantic evaluation follow-up prompt.
   */
  transcribeFeynmanUtterance(
    pcm16k: Buffer,
    signal?: AbortSignal,
    topicOrOptions?: string | TranscribeFeynmanOptions,
  ): Promise<TranscribeFeynmanResult>
}

/** Dependencies injected into {@link createStudyVoiceBridge}. */
export interface StudyVoiceBridgeDeps {
  readonly voicePresence?: {
    hasActiveCall(sessionId?: string): boolean
  } | undefined
  readonly reminderSpeech?: {
    synthesize(text: string, signal: AbortSignal): Promise<Buffer>
  } | undefined
  readonly voiceAsr?: {
    transcribe(pcm16: Buffer, signal: AbortSignal): Promise<string>
  } | undefined
  readonly isSilent?: (() => boolean) | undefined
  readonly logger?: {
    debug?(message: string, ...args: unknown[]): void
    warn?(message: string, ...args: unknown[]): void
  } | undefined
}

function sliceUtf16Safe(input: string, maxUnits: number): string {
  const limit = Math.trunc(maxUnits)
  if (limit <= 0 || input.length === 0) return ''
  if (input.length <= limit) return input
  const hi = input.charCodeAt(limit - 1)
  const lo = input.charCodeAt(limit)
  return input.slice(0, hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff ? limit - 1 : limit)
}

function clipClean(input: string, maxUnits: number): string {
  const trimmed = input.trim()
  if (trimmed.length <= maxUnits) return trimmed
  return `${sliceUtf16Safe(trimmed, Math.max(1, maxUnits - 1)).trimEnd()}…`
}

function safeScrubText(raw: string, stripItemId?: string): string {
  let working = raw.normalize('NFKC').replace(ASCII_CTRL_RE, ' ')
  for (let pass = 0; pass < JSON_STRIP_MAX_PASSES; pass += 1) {
    const stripped = working.replace(RAW_JSON_OBJECT_RE, ' ')
    if (stripped === working) break
    working = stripped
  }
  working = working
    .replace(EXTRA_SECRET_RE, ' ')
    .replace(OPAQUE_ID_RE, ' ')
  const cleanId = stripItemId?.trim() ?? ''
  if (cleanId.length >= 4) {
    working = working.replaceAll(cleanId, ' ')
  }
  working = working.replace(/[{}[\]]+/gu, ' ').replace(/\s+/gu, ' ').trim()
  if (!working) return ''
  try {
    return cleanSpokenBroadcastText(scrubReminderSecrets(working))
      .replace(/[{}[\]]+/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim()
  } catch (error) {
    if (error instanceof ReminderSensitiveCredentialError) return ''
    throw error
  }
}

/**
 * Format a learning review item into a short, natural Chinese spoken Feynman check prompt.
 * Scrubs credentials/Markdown/JSON/IDs via `scrubReminderSecrets` + `cleanSpokenBroadcastText`
 * and bounds output strictly to `<= 120` UTF-16 code units.
 * @param item - Study review item to prompt aloud.
 * @returns Natural spoken Chinese Feynman prompt (`<= 120` chars).
 */
export function formatSpokenStudyQuestion(item: StudyVoicePromptItem): string {
  const topic = clipClean(safeScrubText(item.topic, item.id), MAX_TOPIC_SPOKEN_CHARS)
  const errorTag = item.errorTag !== undefined
    ? clipClean(safeScrubText(item.errorTag, item.id), MAX_ERROR_TAG_SPOKEN_CHARS)
    : ''
  const detail = clipClean(safeScrubText(item.text, item.id), MAX_HINT_SPOKEN_CHARS)

  let draft: string
  if (topic.length > 0 && errorTag.length > 0 && errorTag !== topic) {
    draft = `来做个费曼复测吧：用你自己的话讲讲「${topic}」，重点说说「${errorTag}」容易混淆的地方。`
  } else if (topic.length > 0 && detail.length > 0 && !detail.includes(topic) && !topic.includes(detail)) {
    draft = `来做个费曼复测吧：用你自己的话讲讲「${topic}」，特别是${detail}，一两句话就行。`
  } else if (topic.length > 0) {
    draft = `来快速复测一下「${topic}」吧：试着用你自己的话讲讲它的核心原理，一两句话就行。`
  } else if (detail.length > 0) {
    draft = `来快速复测一下这个知识点吧：试着用你自己的话讲讲「${detail}」的核心意思。`
  } else {
    draft = FALLBACK_SPOKEN_STUDY_PROMPT
  }

  const verified = cleanSpokenBroadcastText(scrubReminderSecrets(draft))
  return verified.length <= MAX_SPOKEN_PROMPT_CHARS
    ? verified
    : `${sliceUtf16Safe(verified, MAX_SPOKEN_PROMPT_CHARS - 1).trimEnd()}。`
}

/**
 * Format a single-utterance ASR transcript into an active-recall tutor evaluation turn.
 * Instructs the companion/tutor to verify factual accuracy, call out misconceptions honestly
 * without sycophancy, and record the FSRS-6 rating via `avenlo_memory_study_review`.
 * @param topic - Concept or study topic being checked.
 * @param spokenTranscript - User's single-utterance spoken explanation transcript.
 * @returns Clean tutor evaluation prompt turn.
 */
export function buildFeynmanFollowupPrompt(topic: string, spokenTranscript: string): string {
  const cleanTopic = clipClean(safeScrubText(topic), 80) || '当前复习知识点'
  const cleanTranscript = sliceUtf16Safe(
    safeScrubText(spokenTranscript),
    MAX_TRANSCRIPT_PROMPT_CHARS,
  ).trim() || '（未识别到有效口述内容）'

  return [
    `[语音费曼复测评估] 主题：「${cleanTopic}」`,
    `用户口述复述：「${cleanTranscript}」`,
    '请按以下要求给出反馈：',
    '1. 核查用户口述解释的准确性与完整性，明确肯定说对的核心要点；',
    '2. 诚实指出概念混淆、遗漏前提或推理漏洞，严禁迎合、敷衍或无脑夸赞；',
    '3. 如有偏差，用 1–2 句直白纠偏并可补 1 个追问；',
    '4. 依据本次回忆准确度与流畅度，调用 `avenlo_memory_study_review` 记录对应条目的 FSRS-6 评分（`id` + `rating`: 1=Again / 2=Hard / 3=Good / 4=Easy）。',
  ].join('\n')
}

/**
 * Create the study voice bridge coordinating active-call avoidance, reminder TTS synthesis,
 * and single-utterance ASR transcription for Feynman micro-reviews.
 * @param deps - Voice presence, reminder speech, single-utterance ASR, and silence/logger hooks.
 * @returns Read-only {@link StudyVoiceBridge} service instance.
 */
export function createStudyVoiceBridge(deps: StudyVoiceBridgeDeps): StudyVoiceBridge {
  return {
    async speakStudyQuestion(
      item: StudyVoicePromptItem,
      signal?: AbortSignal,
      options?: { readonly sessionId?: string | undefined },
    ): Promise<SpeakStudyQuestionResult> {
      const activeSignal = signal ?? new AbortController().signal
      const isAborted = (): boolean => activeSignal.aborted
      if (isAborted()) return { spoken: false, reason: 'aborted' }
      const sessionId = options?.sessionId
      if (deps.voicePresence?.hasActiveCall(sessionId) === true) {
        return { spoken: false, reason: 'active-voice-call' }
      }
      if (deps.isSilent?.() === true) {
        return { spoken: false, reason: 'companion-silent' }
      }
      if (deps.reminderSpeech === undefined) {
        return { spoken: false, reason: 'speech-unavailable' }
      }
      const prompt = formatSpokenStudyQuestion(item)
      try {
        const pcm24k = await deps.reminderSpeech.synthesize(prompt, activeSignal)
        if (isAborted()) return { spoken: false, reason: 'aborted', prompt }
        if (deps.voicePresence?.hasActiveCall(sessionId) === true) {
          return { spoken: false, reason: 'active-voice-call', prompt }
        }
        if (deps.isSilent?.() === true) {
          return { spoken: false, reason: 'companion-silent', prompt }
        }
        return { spoken: true, prompt, pcm24k }
      } catch (error) {
        if (isAborted()) return { spoken: false, reason: 'aborted', prompt }
        const detail = briefErrorMessage(error)
        deps.logger?.warn?.('[avenlo-voice] study question synthesis failed: %s', detail)
        return { spoken: false, reason: 'synthesis-failed', prompt, detail }
      }
    },

    async transcribeFeynmanUtterance(
      pcm16k: Buffer,
      signal?: AbortSignal,
      topicOrOptions?: string | TranscribeFeynmanOptions,
    ): Promise<TranscribeFeynmanResult> {
      const activeSignal = signal ?? new AbortController().signal
      const isAborted = (): boolean => activeSignal.aborted
      const topic = typeof topicOrOptions === 'string' ? topicOrOptions : (topicOrOptions?.topic ?? '')
      const sessionId = typeof topicOrOptions === 'string' ? undefined : topicOrOptions?.sessionId

      if (isAborted()) {
        return { ok: false, reason: 'aborted', text: '', followupPrompt: '' }
      }
      if (deps.voicePresence?.hasActiveCall(sessionId) === true) {
        return { ok: false, reason: 'active-voice-call', text: '', followupPrompt: '' }
      }
      if (deps.voiceAsr === undefined) {
        return { ok: false, reason: 'asr-unavailable', text: '', followupPrompt: '' }
      }
      if (!Buffer.isBuffer(pcm16k) || pcm16k.length === 0 || pcm16k.length % 2 !== 0) {
        return { ok: false, reason: 'invalid-audio', text: '', followupPrompt: '' }
      }
      try {
        const rawText = await deps.voiceAsr.transcribe(pcm16k, activeSignal)
        if (isAborted()) {
          return { ok: false, reason: 'aborted', text: '', followupPrompt: '' }
        }
        if (deps.voicePresence?.hasActiveCall(sessionId) === true) {
          return { ok: false, reason: 'active-voice-call', text: '', followupPrompt: '' }
        }
        const cleanText = safeScrubText(rawText)
        if (!cleanText) {
          return { ok: false, reason: 'empty-transcript', text: '', followupPrompt: '' }
        }
        return {
          ok: true,
          text: cleanText,
          followupPrompt: buildFeynmanFollowupPrompt(topic, cleanText),
        }
      } catch (error) {
        if (isAborted()) {
          return { ok: false, reason: 'aborted', text: '', followupPrompt: '' }
        }
        const detail = briefErrorMessage(error)
        deps.logger?.warn?.('[avenlo-voice] Feynman single-utterance ASR failed: %s', detail)
        return { ok: false, reason: 'asr-failed', text: '', followupPrompt: '', detail }
      }
    },
  }
}
