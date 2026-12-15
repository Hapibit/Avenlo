import type { Context } from '@deepseek-ai/cordis'
import type { TranscriptLine } from './handoff.js'

const MAX_PRECIPITATION_EXCHANGES = 8
const MAX_COMMITMENTS = 4
const MAX_USER_TEXT_CHARS = 320
const MAX_REPLY_TEXT_CHARS = 240
const MAX_SUMMARY_CHARS = 420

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
const COMMITMENT_CUE_RE = new RegExp(
  '(?:记得|别忘|不要忘|提醒我|约定|约好|答应|说好了|回头|等会儿|待会儿|一会儿'
  + '|今晚|明早|明天|明晚|后天|这周|周末|下周|下个月|一定要|别错过|准时'
  + '|remind\\s+me|don[\'’]?t\\s+forget|promise|tomorrow|tonight|next\\s+week|this\\s+weekend)',
  'iu',
)

/** Single meaningful user/assistant voice exchange extracted for post-hangup precipitation. */
export interface VoiceHangupExchange {
  readonly userText: string
  readonly replyText?: string
  readonly isCommitment: boolean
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
  readonly skippedReason?: 'no-meaningful-transcript' | 'no-target-service'
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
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

function safeReadService(ctx: Context | undefined, key: string): Record<string, unknown> | undefined {
  if (ctx === undefined) return undefined
  try {
    const getter: unknown = Reflect.get(ctx, 'get')
    if (typeof getter !== 'function') return undefined
    return asRecord(Reflect.apply(getter, ctx, [key]))
  } catch {
    return undefined
  }
}

/**
 * Extract bounded, secret-safe user exchanges and oral commitments from a call's spoken transcript log.
 * @param spoken - Chronological finalized spoken lines recorded during the voice call.
 * @param meta - Session, call, and timestamp metadata.
 * @returns Structured payload ready for non-blocking precipitation, or `undefined` if nothing meaningful was spoken.
 */
export function extractVoicePrecipitationPayload(
  spoken: readonly TranscriptLine[],
  meta: { readonly sessionId: string; readonly callId: string; readonly at?: number },
): VoiceHangupPrecipitationPayload | undefined {
  if (spoken.length === 0) return undefined
  const exchanges: VoiceHangupExchange[] = []
  const commitments: string[] = []
  const seenUserKeys = new Set<string>()

  for (let i = 0; i < spoken.length; i += 1) {
    const line = spoken.at(i)
    if (line === undefined || line.role !== 'user') continue
    const userText = cleanLine(line.text, MAX_USER_TEXT_CHARS)
    if (!isMeaningfulUserUtterance(userText)) continue
    const dedupeKey = normalizeDedupeKey(userText)
    if (dedupeKey.length === 0 || seenUserKeys.has(dedupeKey)) continue
    seenUserKeys.add(dedupeKey)

    let replyText: string | undefined
    const next = spoken.at(i + 1)
    if (next !== undefined && next.role === 'assistant') {
      const candidate = cleanLine(next.text, MAX_REPLY_TEXT_CHARS)
      if (candidate.length > 0 && !SECRET_PATTERN_RE.test(candidate)) {
        replyText = candidate
      }
    }

    const isCommitment = COMMITMENT_CUE_RE.test(userText)
    if (isCommitment && commitments.length < MAX_COMMITMENTS) {
      commitments.push(userText)
    }
    exchanges.push({
      userText,
      ...(replyText === undefined ? {} : { replyText }),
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
  readonly spoken: readonly TranscriptLine[]
  readonly at?: number
  readonly onSettled?: (payload: VoiceHangupPrecipitationPayload) => void | Promise<void>
}): Promise<VoiceHangupPrecipitationResult> {
  const payload = extractVoicePrecipitationPayload(options.spoken, {
    sessionId: options.sessionId,
    callId: options.callId,
    ...(options.at === undefined ? {} : { at: options.at }),
  })
  if (payload === undefined) {
    return {
      attempted: 0,
      submittedToMemory: 0,
      submittedToCompanion: 0,
      skippedReason: 'no-meaningful-transcript',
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
      try {
        await Promise.resolve(
          memoryTarget.fn.call(memoryTarget.service, {
            petId: 'voice',
            userText: exchange.userText,
            ...(exchange.replyText === undefined ? {} : { replyText: exchange.replyText }),
            sessionId: payload.sessionId,
            at: payload.at,
          }),
        )
        submittedToMemory += 1
      } catch {
        // Downstream memory service failures must never surface as unhandled rejections on hangup.
      }
    }
  }

  // 2. Forward oral commitments to companion service when an optional voice commitment hook is mounted.
  if (payload.commitments.length > 0) {
    const companionSvc = safeReadService(options.ctx, 'avenloCompanion')
    if (companionSvc !== undefined) {
      const hookName = (['recordVoicePromise', 'recordVoiceCommitment', 'recordCue'] as const)
        .find(name => typeof companionSvc[name] === 'function')
      if (hookName !== undefined) {
        foundAnyTarget = true
        const hook = companionSvc[hookName] as (...args: unknown[]) => unknown
        for (const text of payload.commitments) {
          try {
            await Promise.resolve(
              hook.call(companionSvc, {
                sessionId: payload.sessionId,
                callId: payload.callId,
                text,
                at: payload.at,
                source: 'avenlo-voice',
              }),
            )
            submittedToCompanion += 1
          } catch {
            // Optional companion commitment hook failure must be silently isolated.
          }
        }
      }
    }
  }

  // 3. Notify optional host/test callback cleanly.
  if (typeof options.onSettled === 'function') {
    foundAnyTarget = true
    try {
      await Promise.resolve(options.onSettled(payload))
    } catch {
      // Observer errors must never escape post-hangup precipitation.
    }
  }

  return {
    attempted: payload.exchanges.length,
    submittedToMemory,
    submittedToCompanion,
    ...(foundAnyTarget ? {} : { skippedReason: 'no-target-service' as const }),
  }
}
