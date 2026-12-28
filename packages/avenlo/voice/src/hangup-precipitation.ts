import type { Context } from '@deepseek-ai/cordis'
import { isSessionIncognito } from './companion-context.js'
import type { TranscriptLine } from './handoff.js'
import { addBoundedSetEntry, asPlainRecord, pickDefined } from './host-utils.js'

const MAX_PRECIPITATION_EXCHANGES = 8
const MAX_COMMITMENTS = 4
const MAX_USER_TEXT_CHARS = 320
const MAX_REPLY_TEXT_CHARS = 240
const MAX_SUMMARY_CHARS = 420
const MAX_PRECIPITATED_EXCHANGE_KEYS = 256

const precipitatedExchangeKeys = new Set<string>()

const FILLER_ONLY_RE = new RegExp(
  '^(?:你好|收到|谢谢|可以|没事|拜拜|再见'
  + '|thankyou|thanks|okay|hello|yeah|nope|yep|yes|hey|bye|hmm|ok|no|hi|uh|um'
  + '|[嗯啊哦呃唔唉哈嘿喂好行的呀呢吧嘛喔噢])+$',
  'iu',
)
const SECRET_PATTERN_RE = new RegExp(
  '\\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9]{12,}|xox[baprs]-[a-z0-9-]{10,}'
  + '|AIza[0-9a-z_-]{20,}|Bearer\\s+[a-z0-9._~+/-]{12,})\\b'
  + '|(?:api[_ -]?key|access[_ -]?token|secret[_ -]?key|password|passwd|密码|密钥|口令|私钥)\\s*[:=：]\\s*\\S{4,}',
  'iu',
)
const TIME_ANCHOR_SRC = '(?:今天|今晚|明天|明早|后天|大后天|下周|这周|本周|月底|年底|周末|待会|一会儿?)'
const COMMITMENT_CUE_RE = new RegExp(
  '(?:记得|别忘|不要忘|提醒我|约定|约好|答应|说好了|保证|承诺|发誓'
  + `|我${TIME_ANCHOR_SRC}?(?:一定|肯定|会|要|准备|打算)(?:把|去|给|在|完成|提交|处理|修|发|看|买|办|联系|写|早睡|早起|弄|搞定|整理|交|学|练)`
  + `|我${TIME_ANCHOR_SRC}?(?:一定|肯定)[^\\s，,。；;！!？?]+`
  + `|我${TIME_ANCHOR_SRC}把[^\\s，,。；;！!？?]+`
  + `|${TIME_ANCHOR_SRC}我?(?:一定|肯定)[^\\s，,。；;！!？?]+`
  + '|remind\\s+me|don[\'’]?t\\s+forget|\\bi\\s+(?:promise|will|swear|committed\\s+to)\\b|\\bagreed\\s+to\\b)',
  'iu',
)
const COMMITMENT_NEGATION_RE = /(?:不会|不想|没|未|不)(?:答应|约定|约好|保证|承诺|记得)|不一定|不肯定|一定不|(?:don['’]?t|won['’]?t|not)\s+(?:promise|agree|remind)/iu
const COMMITMENT_QUESTION_RE = /(?:[?？]\s*$|吗\s*$|嘛\s*$|能不能|可不可以|要不要|是不是)/u
const COMMITMENT_CLAUSE_SPLIT_RE = /[，,。；;！!\n]+/u

function isCommitmentUtterance(text: string): boolean {
  for (const rawClause of text.split(COMMITMENT_CLAUSE_SPLIT_RE)) {
    const clause = rawClause.trim()
    if (
      clause.length > 0
      && COMMITMENT_CUE_RE.test(clause)
      && !COMMITMENT_QUESTION_RE.test(clause)
      && !COMMITMENT_NEGATION_RE.test(clause)
    ) return true
  }
  return false
}

/** Spoken turn recorded during a realtime voice call, with optional session-emission metadata. */
export interface VoiceSpokenTurn extends TranscriptLine {
  /** Whether this utterance was already emitted as a live session cue (`voice-final` / verified delegation). */
  readonly emittedToSession?: boolean
  /** Optional provider segment / utterance identifier for replay deduplication. */
  readonly utteranceId?: string
}

/** Single meaningful user/assistant voice exchange extracted for post-hangup precipitation. */
export interface VoiceHangupExchange {
  readonly userText: string
  readonly replyText?: string
  readonly isCommitment: boolean
  /** True when the user turn was already persisted into the live session cue stream. */
  readonly emittedToSession?: boolean
  /** Optional utterance identifier preserved from the recorded spoken turn. */
  readonly utteranceId?: string
}

/** Structured summary & oral commitments extracted from a finished realtime voice call. */
export interface VoiceHangupPrecipitationPayload {
  readonly sessionId: string
  readonly callId: string
  readonly at: number
  readonly exchanges: readonly VoiceHangupExchange[]
  readonly commitments: readonly string[]
  readonly summary: string
}

/** Fault-tolerant outcome of post-hangup voice precipitation. */
export interface VoiceHangupPrecipitationResult {
  readonly attempted: number
  readonly submittedToMemory: number
  readonly submittedToCompanion: number
  readonly skippedReason?: 'no-meaningful-transcript' | 'no-target-service' | 'incognito-session'
}

function cleanLine(raw: string, maxChars: number): string {
  const collapsed = raw
    .replaceAll(/[\x00-\x1f\x7f]/gu, ' ')
    .replaceAll(/\s+/gu, ' ')
    .trim()
  return Array.from(collapsed).slice(0, maxChars).join('')
}

function normalizeDedupeKey(text: string): string {
  return text
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replaceAll(/[\p{P}\p{S}\s]+/gu, '')
}

function isMeaningfulUserUtterance(text: string): boolean {
  if (text.length === 0) return false
  if (SECRET_PATTERN_RE.test(text)) return false
  const stripped = text.replaceAll(/[\p{P}\p{S}\s]+/gu, '')
  if (Array.from(stripped).length < 2) return false
  if (FILLER_ONLY_RE.test(stripped)) return false
  return true
}

function logPrecipitationFallback(ctx: Context | undefined, scope: string, error: unknown): void {
  if (ctx !== undefined) {
    ctx.logger.debug('[avenlo-voice] %s: %s', scope, error)
    return
  }
  if (error instanceof TypeError || error instanceof ReferenceError) {
    console.warn(`[avenlo-voice] ${scope}:`, error)
  }
}

interface OptionalServiceReader {
  get(key: string): unknown
}

function isOptionalServiceReader(value: unknown): value is OptionalServiceReader {
  return typeof value === 'object' && value !== null && 'get' in value && typeof value.get === 'function'
}

function safeReadService(ctx: Context | undefined, key: string): Record<string, unknown> | undefined {
  const candidate: unknown = ctx
  if (!isOptionalServiceReader(candidate)) return undefined
  try {
    return asPlainRecord(candidate.get(key))
  } catch (error) {
    logPrecipitationFallback(ctx, `hangup precipitation service lookup failed (${key})`, error)
    return undefined
  }
}

function getPendingExchangeDedupeKeys(callId: string, exchange: VoiceHangupExchange): readonly string[] | undefined {
  if (exchange.emittedToSession === true) return undefined
  const normalized = normalizeDedupeKey(exchange.userText)
  if (normalized.length === 0) return undefined
  const textKey = `${callId}:${normalized}`
  if (precipitatedExchangeKeys.has(textKey)) return undefined
  if (exchange.utteranceId !== undefined) {
    const uidKey = `${callId}:uid:${exchange.utteranceId}`
    if (precipitatedExchangeKeys.has(uidKey)) return undefined
    return [textKey, uidKey]
  }
  return [textKey]
}

/**
 * Extract bounded, secret-safe user exchanges and oral commitments from a call's spoken transcript log.
 * @param spoken - Chronological finalized spoken lines recorded during the voice call.
 * @param meta - Session, call, and timestamp metadata.
 * @returns Structured payload ready for non-blocking precipitation, or `undefined` if nothing meaningful was spoken.
 */
export function extractVoicePrecipitationPayload(
  spoken: readonly VoiceSpokenTurn[],
  meta: { readonly sessionId: string; readonly callId: string; readonly at?: number },
): VoiceHangupPrecipitationPayload | undefined {
  if (spoken.length === 0) return undefined
  const exchanges: VoiceHangupExchange[] = []
  const commitments: string[] = []
  const seenExchangeIdxByKey = new Map<string, number>()

  for (let i = 0; i < spoken.length; i += 1) {
    const line = spoken.at(i)
    if (line === undefined || line.role !== 'user') continue
    const userText = cleanLine(line.text, MAX_USER_TEXT_CHARS)
    if (!isMeaningfulUserUtterance(userText)) continue
    const dedupeKey = normalizeDedupeKey(userText)
    if (dedupeKey.length === 0) continue
    const existingIdx = seenExchangeIdxByKey.get(dedupeKey)
    if (existingIdx !== undefined) {
      const existing = exchanges.at(existingIdx)
      if (existing !== undefined && line.emittedToSession === true && existing.emittedToSession !== true) {
        exchanges[existingIdx] = {
          ...existing,
          emittedToSession: true,
          ...pickDefined({ utteranceId: line.utteranceId ?? existing.utteranceId }),
        }
      }
      continue
    }

    let replyText: string | undefined
    const next = spoken.at(i + 1)
    if (next !== undefined && next.role === 'assistant') {
      const candidate = cleanLine(next.text, MAX_REPLY_TEXT_CHARS)
      if (candidate.length > 0 && !SECRET_PATTERN_RE.test(candidate)) {
        replyText = candidate
      }
    }

    const isCommitment = isCommitmentUtterance(userText)
    if (isCommitment && commitments.length < MAX_COMMITMENTS) {
      commitments.push(userText)
    }
    seenExchangeIdxByKey.set(dedupeKey, exchanges.length)
    exchanges.push({
      userText,
      ...pickDefined({
        replyText,
        emittedToSession: line.emittedToSession === true ? true : undefined,
        utteranceId: line.utteranceId,
      }),
      isCommitment,
    })
    if (exchanges.length >= MAX_PRECIPITATION_EXCHANGES) break
  }

  if (exchanges.length === 0) return undefined

  const summarySource = commitments.length > 0
    ? commitments
    : exchanges.slice(0, 3).map(item => item.userText)
  const summary = cleanLine(summarySource.join('；'), MAX_SUMMARY_CHARS)

  return {
    sessionId: meta.sessionId,
    callId: meta.callId,
    at: meta.at ?? Date.now(),
    exchanges,
    commitments,
    summary,
  }
}

/**
 * Fault-tolerantly precipitate a finished voice call's meaningful spoken transcripts and oral commitments
 * into mounted memory / companion cue pipelines without ever throwing or blocking hangup.
 * @param options - Host context, call metadata, spoken transcript snapshot, and optional observer callback.
 * @returns Submission counts or skip reason for telemetry and testing.
 */
export async function precipitateVoiceCallOnHangup(options: {
  readonly ctx?: Context
  readonly sessionId: string
  readonly callId: string
  readonly spoken: readonly VoiceSpokenTurn[]
  readonly at?: number
  readonly onSettled?: (payload: VoiceHangupPrecipitationPayload) => void | Promise<void>
}): Promise<VoiceHangupPrecipitationResult> {
  const payload = extractVoicePrecipitationPayload(options.spoken, {
    sessionId: options.sessionId,
    callId: options.callId,
    ...pickDefined({ at: options.at }),
  })
  if (payload === undefined) {
    return {
      attempted: 0,
      submittedToMemory: 0,
      submittedToCompanion: 0,
      skippedReason: 'no-meaningful-transcript',
    }
  }
  if (isSessionIncognito(options.ctx, payload.sessionId)) {
    return {
      attempted: 0,
      submittedToMemory: 0,
      submittedToCompanion: 0,
      skippedReason: 'incognito-session',
    }
  }

  let submittedToMemory = 0
  let submittedToCompanion = 0
  let foundAnyTarget = false

  // 1. Forward each meaningful voice turn to mounted memory cue pipeline (safe skip when unmounted).
  let memoryTarget: { readonly service: Record<string, unknown>; readonly fn: (...args: unknown[]) => unknown } | undefined
  for (const serviceName of ['avenloMemoryConsolidate', 'avenloMemory'] as const) {
    const svc = safeReadService(options.ctx, serviceName)
    if (svc === undefined) continue
    for (const methodName of ['recordEphemeralCue', 'recordCue', 'addCue', 'noteCue'] as const) {
      const fn = svc[methodName]
      if (typeof fn === 'function') {
        memoryTarget = { service: svc, fn: fn as (...args: unknown[]) => unknown }
        break
      }
    }
    if (memoryTarget !== undefined) break
  }

  if (memoryTarget !== undefined) {
    foundAnyTarget = true
    for (const exchange of payload.exchanges) {
      const dedupeKeys = getPendingExchangeDedupeKeys(payload.callId, exchange)
      if (dedupeKeys === undefined) continue
      try {
        await Promise.resolve(
          memoryTarget.fn.call(memoryTarget.service, {
            petId: 'voice',
            userText: exchange.userText,
            ...pickDefined({ replyText: exchange.replyText }),
            sessionId: payload.sessionId,
            at: payload.at,
          }),
        )
        // Mark keys only after persistence resolves so transient errors stay retryable.
        for (const key of dedupeKeys) {
          addBoundedSetEntry(precipitatedExchangeKeys, key, MAX_PRECIPITATED_EXCHANGE_KEYS)
        }
        submittedToMemory += 1
      } catch (error) {
        // Downstream memory service failures must never surface as unhandled rejections on hangup.
        logPrecipitationFallback(options.ctx, 'hangup precipitation memory cue write skipped', error)
      }
    }
  }

  // 2. Forward oral commitments to companion service when `recordVoiceCommitment` is mounted.
  if (payload.commitments.length > 0) {
    const companionSvc = safeReadService(options.ctx, 'avenloCompanion')
    const hook = companionSvc?.recordVoiceCommitment
    if (companionSvc !== undefined && typeof hook === 'function') {
      foundAnyTarget = true
      const recordCommitment = hook as (...args: unknown[]) => unknown
      for (const text of payload.commitments) {
        try {
          await Promise.resolve(
            recordCommitment.call(companionSvc, {
              sessionId: payload.sessionId,
              callId: payload.callId,
              text,
              at: payload.at,
              source: 'avenlo-voice',
            }),
          )
          submittedToCompanion += 1
        } catch (error) {
          // Optional companion commitment hook failure must be silently isolated.
          logPrecipitationFallback(options.ctx, 'hangup precipitation companion commitment skipped', error)
        }
      }
    }
  }

  // 3. Notify optional host/test callback cleanly.
  if (typeof options.onSettled === 'function') {
    foundAnyTarget = true
    try {
      await Promise.resolve(options.onSettled(payload))
    } catch (error) {
      // Observer errors must never escape post-hangup precipitation.
      logPrecipitationFallback(options.ctx, 'hangup precipitation onSettled observer skipped', error)
    }
  }

  return {
    attempted: payload.exchanges.length,
    submittedToMemory,
    submittedToCompanion,
    ...(foundAnyTarget ? {} : { skippedReason: 'no-target-service' as const }),
  }
}
