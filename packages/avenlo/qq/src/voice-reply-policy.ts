/**
 * Outbound QQ reply parser and 5-tier `voiceReplyMode` enforcement guarantees
 * (`text_only` | `rare` | `balanced` | `frequent` | `voice_first`).
 *
 * @module packages/avenlo/qq/src/voice-reply-policy.ts
 */

import type { BoundedBase64Cache } from './media-preprocess.ts'
import type { QqOneBotClient } from './onebot-client.ts'
import { computeBubbleGapMs, computeTypingDelayMs } from './qq-humanize.ts'
import { buildOutboundMessageSegments } from './qq-onebot-codec.ts'
import {
  pickForReply,
  toOutboundOneBotSticker,
  type QqStickerVault,
  type StickerRow,
} from './stickers-store.ts'
import type { LoggerLike, QqTurnPrincipal, QqVoiceReplyMode } from './types.ts'
import { splitSpeakableReply } from './voice-dsp.ts'
import type { QqVoiceQueue } from './voice-queue.ts'

const MAX_DEFAULT_TEXT_BUBBLES = 5
const MAX_STICKERS_PER_REPLY = 3
const MAX_EXPLICIT_VOICE_PROMOTE_CHARS = 120
const MIN_VOICE_FIRST_PROMOTE_CHARS = 4
const MAX_VOICE_FIRST_PROMOTE_CHARS = 80

const VOICE_TAG_RE = /(?:<voice>([\s\S]*?)<\/voice>|\[voice:((?:\[tone:[^\]\r\n]{1,24}\]|[^[\]\r\n]|\[(?!tone:[^\]\r\n]{1,24}\]))+)\])/giu
const STICKER_TAG_RE = /(?:<sticker:([^>\r\n]{1,32})>|\[sticker:([^\]\r\n]{1,32})\])/giu
const TONE_TAG_RE = /\[tone:[^\]]{1,24}\]/giu
const INLINE_QQ_TAG_RE = /\[(?:at:[^\]]+|旺柴|狗头|微笑|捂脸|爱心|偷笑|哭笑|赞)\]/gu
const EXPLICIT_VOICE_REQUEST_RE = /语音|说句话|说话听听|用说的|听你说|开个口|发个语音|语音回/u
const SELF_VOICE_LISTEN_RE = /(?:听(?:一?下|听)?|看看|帮我听)(?:我发的|这段|这个|那段|刚才的?)语音/u
const NON_SPEAKABLE_CONTENT_RE = new RegExp(
  [
    '```|`[^`\\r\\n]+`|https?:\\/\\/|www\\.',
    '|(?:^|[\\s"\'`(（])[a-z]:[\\\\/][^\\s]+',
    '|(?:^|[\\s"\'`(（])(?:~\\/|\\/(?:Users|home|etc|var|opt|tmp|usr|src|packages)\\/[^\\s]+)',
    '|\\b[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(?:com|org|net|io|dev|cn|ai|app|gov|edu|me|co|tv|gg)\\/[^\\s]+',
    '|\\b(?:b23\\.tv|(?:[a-z0-9-]+\\.)?(?:bilibili\\.com|douyin\\.com|iesdouyin\\.com))\\/',
    '|(?:^\\|.+\\|\\r?\\n){2,}',
  ].join(''),
  'imu',
)

/** Parsed outbound segments produced from one assistant reply. */
export interface ParsedOutboundReply {
  readonly textBubbles: readonly string[]
  readonly voiceTexts: readonly string[]
  readonly stickerQueries: readonly string[]
}

/** Strip inline `[tone:...]` voice synthesis hints when falling back or converting to text bubbles. */
export function stripVoiceToneDirectives(text: string): string {
  return text.replace(TONE_TAG_RE, '').replace(/\s{2,}/gu, ' ').trim()
}

/** Normalize prose for voice-vs-text echo detection by stripping tags, punctuation, and whitespace. */
export function normalizeForVoiceEchoComparison(text: string): string {
  return text
    .normalize('NFKC')
    .replace(TONE_TAG_RE, '')
    .replace(INLINE_QQ_TAG_RE, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .toLowerCase()
}

function containsNonSpeakableContent(text: string): boolean {
  return NON_SPEAKABLE_CONTENT_RE.test(text)
}

function isExplicitVoiceRequest(lastUserText: string): boolean {
  const trimmed = lastUserText.trim()
  if (!trimmed || !EXPLICIT_VOICE_REQUEST_RE.test(trimmed)) return false
  if (SELF_VOICE_LISTEN_RE.test(trimmed)) return false
  return true
}

function isVoiceEchoBubble(
  bubble: string,
  voiceNorms: readonly string[],
  joinedVoiceNorm: string,
): boolean {
  if (voiceNorms.length === 0) return false
  const bubbleNorm = normalizeForVoiceEchoComparison(bubble)
  if (!bubbleNorm) return false
  const hasStructuredContent = containsNonSpeakableContent(bubble)
  for (const voiceNorm of voiceNorms) {
    if (!voiceNorm) continue
    if (voiceNorm === bubbleNorm) return true
    if (hasStructuredContent) continue
    if (bubbleNorm.length >= 2 && voiceNorm.includes(bubbleNorm)) return true
    if (
      voiceNorm.length >= 2
      && bubbleNorm.includes(voiceNorm)
      && bubbleNorm.length <= voiceNorm.length + 3
      && bubbleNorm.length <= Math.ceil(voiceNorm.length * 1.35)
    ) {
      return true
    }
  }
  if (!hasStructuredContent && bubbleNorm.length >= 2 && joinedVoiceNorm.includes(bubbleNorm)) {
    return true
  }
  return false
}

/**
 * Parse `<voice>...</voice>`, `[voice:...]`, `<sticker:标签>`, `[sticker:标签]`, and `|||` bubble delimiters.
 * @param rawReply - Raw LLM response text.
 * @returns Structured text bubbles (<= 5), voice texts, and sticker queries.
 */
export function parseOutboundReply(rawReply: string): ParsedOutboundReply {
  const voiceTexts: string[] = []
  const stickerQueries: string[] = []

  const withoutVoice = rawReply.replace(VOICE_TAG_RE, (_m, angleBody?: string, bracketBody?: string) => {
    const trimmed = (angleBody ?? bracketBody ?? '').trim()
    if (trimmed) voiceTexts.push(trimmed)
    return '\n'
  })

  const withoutTags = withoutVoice.replace(STICKER_TAG_RE, (_m, angleTag?: string, bracketTag?: string) => {
    const tag = (angleTag ?? bracketTag ?? '').trim()
    if (tag && stickerQueries.length < MAX_STICKERS_PER_REPLY) stickerQueries.push(tag)
    return ''
  })

  const textBubbles = withoutTags
    .split('|||')
    .map(part => part.trim())
    .filter(part => part.length > 0)
    .slice(0, MAX_DEFAULT_TEXT_BUBBLES)

  return { textBubbles, voiceTexts, stickerQueries }
}

/**
 * Enforce the 4 hard behavioral guarantees for `voiceReplyMode`:
 * 1) `text_only`: never send `record`; convert accidental voice tags into plain text bubbles (deduped).
 * 2) Explicit voice request (non-`text_only`): promote plain short speakable replies (`<= 120` chars) to voice.
 * 3) `voice_first`: promote plain short speakable replies (`4..80` chars) to voice.
 * 4) Voice + text anti-echo: drop text bubbles whose punctuation-stripped text overlaps with voice content.
 */
export function applyVoiceReplyModePolicy(input: {
  readonly parsed: ParsedOutboundReply
  readonly voiceReplyMode: QqVoiceReplyMode
  readonly lastUserText: string
  readonly maxTextBubbles?: number | undefined
}): ParsedOutboundReply {
  const maxBubbles = Math.max(1, Math.trunc(input.maxTextBubbles ?? MAX_DEFAULT_TEXT_BUBBLES))
  const { parsed, voiceReplyMode, lastUserText } = input

  if (voiceReplyMode === 'text_only') {
    if (parsed.voiceTexts.length === 0) return parsed
    const merged: string[] = parsed.textBubbles.slice(0, maxBubbles)
    const seen = new Set(merged.map(normalizeForVoiceEchoComparison).filter(Boolean))
    for (const rawVoice of parsed.voiceTexts) {
      const plain = stripVoiceToneDirectives(rawVoice)
      if (!plain) continue
      const norm = normalizeForVoiceEchoComparison(plain)
      if (norm && seen.has(norm)) continue
      if (norm) seen.add(norm)
      if (merged.length < maxBubbles) {
        merged.push(plain)
      } else {
        merged[maxBubbles - 1] = `${merged[maxBubbles - 1]}\n${plain}`
      }
    }
    return {
      textBubbles: merged,
      voiceTexts: [],
      stickerQueries: parsed.stickerQueries,
    }
  }

  if (parsed.voiceTexts.length > 0) {
    if (parsed.textBubbles.length === 0) return parsed
    const voiceNorms = parsed.voiceTexts.map(normalizeForVoiceEchoComparison).filter(Boolean)
    const joinedVoiceNorm = voiceNorms.join('')
    const filteredBubbles = parsed.textBubbles.filter(bubble => !isVoiceEchoBubble(bubble, voiceNorms, joinedVoiceNorm))
    return {
      textBubbles: filteredBubbles,
      voiceTexts: parsed.voiceTexts,
      stickerQueries: parsed.stickerQueries,
    }
  }

  if (parsed.textBubbles.length === 0) return parsed

  const combinedText = parsed.textBubbles.join(' ').trim()
  if (!combinedText || containsNonSpeakableContent(combinedText)) return parsed

  const explicitRequest = isExplicitVoiceRequest(lastUserText)
  const shouldPromoteForExplicit = explicitRequest && combinedText.length <= MAX_EXPLICIT_VOICE_PROMOTE_CHARS
  const shouldPromoteForVoiceFirst = voiceReplyMode === 'voice_first'
    && combinedText.length >= MIN_VOICE_FIRST_PROMOTE_CHARS
    && combinedText.length <= MAX_VOICE_FIRST_PROMOTE_CHARS

  if (!shouldPromoteForExplicit && !shouldPromoteForVoiceFirst) return parsed

  const speakable = splitSpeakableReply(combinedText)
  if (speakable.voiceSegments.length === 0) return parsed

  return {
    textBubbles: [],
    voiceTexts: [combinedText],
    stickerQueries: parsed.stickerQueries,
  }
}

/** Delivery counts and delivered plain texts captured during outbound QQ dispatch. */
export interface OutboundReplyDispatchSummary {
  readonly textSent: number
  readonly voiceSent: number
  readonly stickersSent: number
  readonly fallbackTextForVoice: number
  readonly deliveredTexts: readonly string[]
  readonly transportFailed: boolean
}

/**
 * Dispatch outbound QQ bubbles, voice clips (with text fallback), and stickers under per-send transport
 * error isolation, guaranteeing `onBookkeep` executes in `finally` whenever at least one unit was delivered.
 */
export async function dispatchOutboundQqReply(params: {
  readonly client: QqOneBotClient
  readonly principal: QqTurnPrincipal
  readonly finalBubbles: readonly string[]
  readonly voiceTexts: readonly string[]
  readonly stickerQueries: readonly string[]
  readonly lastUserText: string
  readonly humanizeEnabled: boolean
  readonly allowedAtQqIds: ReadonlySet<string> | undefined
  readonly combinedTurnSignal: AbortSignal
  readonly voiceQueue: QqVoiceQueue
  readonly stickers: QqStickerVault
  readonly harvestedBase64BySha: BoundedBase64Cache
  readonly syncOwnerStickerCache: () => void
  readonly resolveStickerBase64?: ((sticker: StickerRow) => Promise<string | null>) | undefined
  readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>
  readonly sendSegments: (segments: readonly Record<string, unknown>[]) => Promise<boolean>
  readonly isCancelled: () => boolean
  readonly now: () => number
  readonly onBookkeep: (summary: OutboundReplyDispatchSummary) => void
  readonly log?: LoggerLike | undefined
}): Promise<OutboundReplyDispatchSummary> {
  const {
    client,
    principal,
    finalBubbles,
    voiceTexts,
    stickerQueries,
    lastUserText,
    humanizeEnabled,
    allowedAtQqIds,
    combinedTurnSignal,
    voiceQueue,
    stickers,
    harvestedBase64BySha,
    syncOwnerStickerCache,
    resolveStickerBase64,
    sleepFn,
    sendSegments,
    isCancelled,
    now,
    onBookkeep,
    log,
  } = params

  const state = {
    textSent: 0,
    voiceSent: 0,
    stickersSent: 0,
    fallbackTextForVoice: 0,
    transportFailed: false,
  }
  const deliveredTexts: string[] = []

  const trySendVoiceFallbackText = async (plain: string): Promise<'sent' | 'cancelled' | 'failed'> => {
    try {
      if (await sendSegments([{ type: 'text', data: { text: plain } }])) {
        state.fallbackTextForVoice += 1
        deliveredTexts.push(plain)
        return 'sent'
      }
      return 'cancelled'
    } catch (err) {
      state.transportFailed = true
      log?.warn?.(`[avenlo-qq] outbound voice fallback text send failed: ${err instanceof Error ? err.message : String(err)}`)
      return 'failed'
    }
  }

  try {
    if (humanizeEnabled && finalBubbles.length > 0 && principal.surface === 'qq_dm' && typeof client.setInputStatus === 'function') {
      try {
        await client.setInputStatus(principal.primarySenderId, 1, combinedTurnSignal)
      } catch (err) {
        log?.warn?.(`[avenlo-qq] set_input_status skipped: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    for (let i = 0; i < finalBubbles.length; i += 1) {
      if (isCancelled()) break
      const bubble = finalBubbles[i]
      if (!bubble) continue
      if (humanizeEnabled) {
        const delayMs = i === 0 ? computeTypingDelayMs(bubble) : computeBubbleGapMs(bubble)
        try {
          await sleepFn(delayMs, combinedTurnSignal)
        } catch (err) {
          if (isCancelled()) break
          log?.warn?.(`[avenlo-qq] bubble pacing interrupted: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      if (isCancelled()) break
      const segments = buildOutboundMessageSegments(bubble, { allowedAtQqIds })
      if (segments.length === 0) continue
      try {
        if (await sendSegments(segments)) {
          state.textSent += 1
          deliveredTexts.push(bubble)
        }
      } catch (err) {
        state.transportFailed = true
        log?.warn?.(`[avenlo-qq] outbound bubble send failed: ${err instanceof Error ? err.message : String(err)}`)
        break
      }
    }

    for (const rawVoice of voiceTexts) {
      if (state.transportFailed || isCancelled()) break
      const fallbackPlain = stripVoiceToneDirectives(rawVoice) || rawVoice
      const speakable = splitSpeakableReply(rawVoice)
      const voiceInput = speakable.voiceSegments.length > 0 ? rawVoice : ''
      if (!voiceInput) {
        if ((await trySendVoiceFallbackText(fallbackPlain)) === 'failed') break
        continue
      }
      const synth = await voiceQueue.synthesizeReply(voiceInput, lastUserText)
      if (synth.ok) {
        try {
          if (await sendSegments([{ type: 'record', data: { file: synth.silkBase64Uri } }])) {
            state.voiceSent += 1
            deliveredTexts.push(fallbackPlain)
          }
        } catch (err) {
          log?.warn?.(`[avenlo-qq] record segment send fallback to text: ${err instanceof Error ? err.message : String(err)}`)
          if ((await trySendVoiceFallbackText(fallbackPlain)) === 'failed') break
        }
      } else {
        log?.warn?.(`[avenlo-qq] voice send fallback to text: ${synth.reason} ${synth.message}`)
        if ((await trySendVoiceFallbackText(fallbackPlain)) === 'failed') break
      }
    }

    if (!state.transportFailed && stickerQueries.length > 0 && !isCancelled()) {
      if (principal.scopeKey === 'owner_main') syncOwnerStickerCache()
      const scopedStickers = stickers.listForScope(principal.scopeKey)
      for (const query of stickerQueries) {
        if (isCancelled()) break
        const picked = pickForReply(scopedStickers, { query, scopeKey: principal.scopeKey })
        if (!picked) continue
        const base64Data = harvestedBase64BySha.get(`${principal.scopeKey}::${picked.sha256}`)
          ?? (picked.visibility === 'shared' ? harvestedBase64BySha.get(picked.sha256) : undefined)
          ?? stickers.readStickerBase64(picked)
          ?? (await resolveStickerBase64?.(picked))
          ?? undefined
        let segment: ReturnType<typeof toOutboundOneBotSticker>
        try {
          segment = toOutboundOneBotSticker(picked, base64Data)
        } catch (err) {
          log?.warn?.(`[avenlo-qq] sticker send skipped: ${err instanceof Error ? err.message : String(err)}`)
          continue
        }
        try {
          if (await sendSegments([segment])) {
            stickers.recordUsage(picked.id, now())
            state.stickersSent += 1
          }
        } catch (err) {
          state.transportFailed = true
          log?.warn?.(`[avenlo-qq] sticker send failed: ${err instanceof Error ? err.message : String(err)}`)
          break
        }
      }
    }
  } finally {
    const sentAny = state.textSent + state.voiceSent + state.stickersSent + state.fallbackTextForVoice > 0
    if (sentAny) {
      onBookkeep({
        textSent: state.textSent,
        voiceSent: state.voiceSent,
        stickersSent: state.stickersSent,
        fallbackTextForVoice: state.fallbackTextForVoice,
        deliveredTexts,
        transportFailed: state.transportFailed,
      })
    }
  }

  return {
    textSent: state.textSent,
    voiceSent: state.voiceSent,
    stickersSent: state.stickersSent,
    fallbackTextForVoice: state.fallbackTextForVoice,
    deliveredTexts,
    transportFailed: state.transportFailed,
  }
}
