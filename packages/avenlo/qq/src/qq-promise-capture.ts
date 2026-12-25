/**
 * Explicit QQ owner commitment/promise extraction and non-blocking companion persistence.
 *
 * @module packages/avenlo/qq/src/qq-promise-capture.ts
 */

import { looksLikeSecretText } from './owner-memory-bridge.ts'
import {
  sliceUtf16Safe,
  type InboundQqMessage,
  type LoggerLike,
  type QqTurnPrincipal,
} from './types.ts'

const MIN_PROMISE_MEANINGFUL_CHARS = 6
const MAX_PROMISE_CHARS = 280
const INVISIBLE_CTRL_RE = /[\u{E0000}-\u{E007F}\u200B-\u200F\u202A-\u202E\uFEFF]/gu
const NON_NEWLINE_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu
const QUESTION_RE = /[?？]|(?:吗|呢|么)[。！!~～\s]*$|(?:是不是|能不能|可不可以|好不好|行不行)/u
const NEGATION_RE = new RegExp(
  [
    '不答应|没答应|不会答应|别答应|不保证|没保证|不会保证|不敢保证|别保证',
    '|别拉钩|不算数|没说好|不是说好|不会陪|别承诺|不承诺|没承诺|不会承诺|不发誓|不会发誓|不一定',
    '|\\b(?:do\\s+not|will\\s+not|don[\'’]?t|won[\'’]?t|cannot|can[\'’]?t|never)\\s+promise\\b',
    '|\\bnot\\s+promising\\b',
  ].join(''),
  'iu',
)
const RETENTION_REFUSAL_RE = /别记|不要记|不许记|别保存|不要保存|\b(?:do\s+not|don['’]t)\s+(?:remember|save)\b/iu
const STACK_TRACE_RE = new RegExp(
  [
    '(?:^|\\n)\\s*at\\s+(?:async\\s+)?(?:[\\w$.<>]+\\s+\\([^)\\n]+:\\d+:\\d+\\)|(?:file:\\/\\/|https?:\\/\\/|\\/|[A-Za-z]:\\\\)\\S+:\\d+:\\d+)',
    '|(?:^|\\n)\\s*Traceback\\s+\\(most\\s+recent\\s+call\\s+last\\):',
    '|(?:^|\\n)\\s*File\\s+"[^"\\n]+",\\s+line\\s+\\d+',
    '|\\b(?:TypeError|ReferenceError|SyntaxError|RangeError|Error):\\s+[^\\n]+\\n\\s*at\\s+',
  ].join(''),
  'u',
)
const CODE_SYNTAX_RE = new RegExp(
  [
    '\\b(?:function|import|export|const|let|var|class|interface)\\b[\\s\\S]*\\{',
    '|(?:^|\\n)\\s*(?:function\\s+[A-Za-z_$][\\w$]*\\s*\\(',
    '|import\\s+[^\\n]+\\s+from\\s+[\'"]',
    '|(?:const|let|var)\\s+[\\w${}[\\],\\s]+\\s*=)',
  ].join(''),
  'u',
)
const MARKUP_DUMP_RE = new RegExp(
  [
    '<\\/[a-z][\\w:-]*\\s*>',
    '|<(?:div|span|script|style|html|body|head|pre|code|table|tr|td|svg|iframe|form|input|section|article)\\b[^>]*>',
  ].join(''),
  'iu',
)
const MULTILINE_CODE_INDICATOR_RE = new RegExp(
  [
    '[{}[\\];<>]|=>|^[ \\t]{2,}\\S',
    '|^\\s*(?:def\\s+|class\\s+|return\\s+|if\\s*\\(|for\\s*\\(|while\\s*\\(',
    '|\\/\\/|\\/\\*|#\\s|SELECT\\b|INSERT\\b|UPDATE\\b|DELETE\\b|CREATE\\b|\\$\\s',
    '|(?:ERROR|WARN|INFO|DEBUG|TRACE|FATAL)\\b)',
  ].join(''),
  'mu',
)
const TIME_ANCHOR_SRC = '(?:今天|今晚|明天|明早|明日|后天|大后天|这周|本周|这礼拜|本礼拜|周末|周[一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天]|下周|下礼拜|回头|下次|以后)'
const ACTION_VERB_SRC = '(?:陪|帮|带|去|给|做|看|买|写|把|早睡|按时|记得|改|完成|修|提交|发|打扫|锻炼|运动|复习|背)'
const BA_DONE_SRC = '(?:写完|做完|看完|改完|修完|弄完|整理完|交完|提交|完成|发给|带给|买给|签了)'
const CLAUSE_SPLIT_RE = /[，,；;。！!]+/u
const WEEKDAY_ISO_MAP: Readonly<Record<string, number>> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7,
}
const EXPLICIT_PROMISE_RE = new RegExp(
  [
    '我答应你?|(?<![他她它谁])答应你|答应你的|我保证|我发誓|我承诺|说好了|一言为定|拉钩(?:上吊)?',
    `|${TIME_ANCHOR_SRC}\\s*(?:我\\s*)?一定(?:会)?\\s*${ACTION_VERB_SRC}`,
    `|我\\s*${TIME_ANCHOR_SRC}\\s*(?:会|要|保证)?\\s*把[^\\s，。！？,.!?]{1,24}${BA_DONE_SRC}`,
    `|${TIME_ANCHOR_SRC}\\s*我\\s*(?:会|要|保证)?\\s*把[^\\s，。！？,.!?]{1,24}${BA_DONE_SRC}`,
    '|一定(?:会)?(?:陪你|帮你|带你|给你|记得|早睡|按时吃饭)',
    '|\\bi\\s+promise\\s+to\\s+\\S+',
    '|\\bi\\s+promise\\s+(?:i\\s+will|i[\'’]ll|we[\'’]ll)\\s+\\S+',
  ].join(''),
  'iu',
)

function looksLikeCodeOrMarkupDump(raw: string): boolean {
  if (raw.includes('```')) return true
  if (STACK_TRACE_RE.test(raw)) return true
  if (CODE_SYNTAX_RE.test(raw)) return true
  if (MARKUP_DUMP_RE.test(raw)) return true
  const nonEmptyLines = raw.split(/\r?\n/u).map(line => line.trim()).filter(line => line.length > 0)
  if (nonEmptyLines.length > 3) {
    if (MULTILINE_CODE_INDICATOR_RE.test(raw)) return true
    const kvLines = nonEmptyLines.filter(line => /^[A-Za-z_][\w.-]*\s*[:=]\s*\S+/u.test(line)).length
    if (kvLines >= 2) return true
  }
  return false
}

/** Payload passed to `QqTurnPipelineDeps.recordOwnerPromise`. */
export interface OwnerQqPromiseInput {
  readonly text: string
  readonly nowMs: number
  readonly dueAt?: number | undefined
  readonly messageId?: string | undefined
}

/** Optional `avenloCompanion` commitment persistence API (`recordVoiceCommitment` is the public Cordis method). */
export interface CompanionPromiseHost {
  recordVoiceCommitment?(
    input: {
      readonly sessionId: string
      readonly text: string
      readonly callId?: string
      readonly at?: number
      readonly source?: string
    },
    signal?: AbortSignal,
  ): Promise<boolean>
}

/**
 * Infer a local due timestamp (Unix ms) for QQ owner promises, including bare
 * `这周` / `本周` / `这礼拜` / `本礼拜` mapped to this Sunday at 21:00 local time.
 * Returns `0` when no explicit date anchor is present.
 */
export function inferOwnerQqPromiseDueAt(text: string, nowMs: number): number {
  if (typeof text !== 'string' || !text.trim() || !Number.isFinite(nowMs)) return 0
  const norm = text.replace(INVISIBLE_CTRL_RE, '').normalize('NFKC')
  const now = new Date(nowMs)
  if (!Number.isFinite(now.getTime())) return 0
  const makeLocal = (dayOffset: number, hour: number, minute = 0): number => (
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, hour, minute, 0, 0).getTime()
  )
  const currentIso = now.getDay() === 0 ? 7 : now.getDay()

  const nextWeekMatch = /下(?:周|星期|礼拜)(?:([二三四五六日天])|(一)(?!定))/u.exec(norm)
  const nextWeekDay = nextWeekMatch?.[1] ?? nextWeekMatch?.[2]
  if (nextWeekDay) {
    const targetIso = WEEKDAY_ISO_MAP[nextWeekDay]
    if (targetIso !== undefined) return makeLocal((7 - currentIso) + targetIso, 21)
  }
  if (/大后天/u.test(norm)) return makeLocal(3, 21)
  if (/后天/u.test(norm)) return makeLocal(2, 21)
  if (/明(?:早|晨)|明天(?:早上|早晨|清晨|清早|一早)/u.test(norm)) return makeLocal(1, 9)
  if (/明天|明日/u.test(norm)) return makeLocal(1, 21)
  if (/今晚|今天晚上|今夜/u.test(norm)) return makeLocal(0, 23)
  if (/今天/u.test(norm)) return makeLocal(0, 21)

  const weekdayMatch = /(?<!上|下)(?:本|这)?(?:周|星期|礼拜)(?:([二三四五六日天])|(一)(?!定))/u.exec(norm)
  const matchedDay = weekdayMatch?.[1] ?? weekdayMatch?.[2]
  if (matchedDay) {
    const targetIso = WEEKDAY_ISO_MAP[matchedDay]
    if (targetIso !== undefined) {
      const targetJs = targetIso % 7
      const diff = (targetJs - now.getDay() + 7) % 7
      const candidate = makeLocal(diff, 21)
      return diff === 0 && candidate <= nowMs ? makeLocal(7, 21) : candidate
    }
  }
  if (/周末/u.test(norm)) {
    const dayOfWeek = now.getDay()
    if (dayOfWeek === 6) return makeLocal(0, 21) > nowMs ? makeLocal(0, 21) : makeLocal(1, 21)
    if (dayOfWeek === 0) return makeLocal(0, 21) > nowMs ? makeLocal(0, 21) : makeLocal(6, 21)
    return makeLocal(6 - dayOfWeek, 21)
  }
  if (/(?<!上|下)(?:这|本)(?:周|礼拜|星期)(?!(?:[二三四五六日天]|一(?!定)))/u.test(norm)) {
    return makeLocal(7 - currentIso, 21)
  }
  return 0
}

function hasPositivePromiseClause(raw: string): boolean {
  const clauses = raw.split(CLAUSE_SPLIT_RE).map(c => c.trim()).filter(Boolean)
  for (const clause of clauses) {
    if (QUESTION_RE.test(clause)) continue
    if (NEGATION_RE.test(clause)) continue
    if (EXPLICIT_PROMISE_RE.test(clause)) return true
  }
  return false
}

/**
 * Extract an explicit owner commitment/promise from a QQ DM message.
 * Rejects questions, retention refusals, secret-like credentials, code/stack/HTML dumps,
 * fragments shorter than 6 meaningful characters, and applies clause-scoped negation.
 * @param text - Raw owner QQ message text.
 * @returns Trimmed promise text (`<= 280` chars) or `null` when not an explicit promise.
 */
export function extractOwnerQqPromise(text: string): string | null {
  if (typeof text !== 'string' || text.length === 0) return null
  const stripped = text.replace(INVISIBLE_CTRL_RE, '').replace(NON_NEWLINE_CTRL_RE, ' ').trim()
  if (stripped.length === 0) return null
  const strippedNfkc = stripped.normalize('NFKC')
  if (looksLikeCodeOrMarkupDump(stripped) || looksLikeCodeOrMarkupDump(strippedNfkc)) return null
  const cleaned = stripped.replace(/\s+/gu, ' ').trim()
  if (cleaned.length === 0) return null
  const normalized = cleaned.normalize('NFKC')
  if (looksLikeSecretText(cleaned)) return null
  if (RETENTION_REFUSAL_RE.test(cleaned) || RETENTION_REFUSAL_RE.test(normalized)) return null
  if (/[?？]/u.test(cleaned) && !hasPositivePromiseClause(cleaned) && !hasPositivePromiseClause(normalized)) {
    return null
  }
  const meaningfulCount = (normalized.match(/[\p{L}\p{N}]/gu) ?? []).length
  if (meaningfulCount < MIN_PROMISE_MEANINGFUL_CHARS) return null
  if (!hasPositivePromiseClause(cleaned) && !hasPositivePromiseClause(normalized)) return null
  return sliceUtf16Safe(cleaned, MAX_PROMISE_CHARS).trimEnd()
}

/**
 * Inspect an inbound batch strictly for verified `owner_main` + `owner_trusted` turns and dispatch
 * any explicit owner promises to `recordOwnerPromise` without throwing or blocking QQ replies.
 * @param params - Batch, security principal, owner-revocation guard, callback, clock, and logger.
 */
export function captureOwnerQqPromises(params: {
  readonly batch: readonly InboundQqMessage[]
  readonly principal: QqTurnPrincipal
  readonly isOwnerRevoked: () => boolean
  readonly recordOwnerPromise?: ((input: OwnerQqPromiseInput) => void | Promise<unknown>) | undefined
  readonly nowMs: number
  readonly log?: LoggerLike | undefined
}): void {
  if (
    !params.recordOwnerPromise
    || params.principal.lens !== 'owner_main'
    || params.principal.batchTrust !== 'owner_trusted'
    || params.isOwnerRevoked()
  ) {
    return
  }
  for (const msg of params.batch) {
    if (params.isOwnerRevoked()) return
    const promiseText = extractOwnerQqPromise(msg.text)
    if (!promiseText) continue
    const msgNowMs = msg.receivedAtMs || params.nowMs
    const dueAt = inferOwnerQqPromiseDueAt(promiseText, msgNowMs)
    try {
      const maybePromise = params.recordOwnerPromise({
        text: promiseText,
        nowMs: msgNowMs,
        ...(dueAt > 0 ? { dueAt } : {}),
        ...(msg.messageId.trim() ? { messageId: msg.messageId.trim() } : {}),
      })
      if (maybePromise && typeof maybePromise.then === 'function') {
        void maybePromise.then(undefined, (err: unknown) => {
          params.log?.warn?.(
            `[avenlo-qq] owner promise capture failed: ${err instanceof Error ? err.message : String(err)}`,
          )
        })
      }
    } catch (err) {
      params.log?.warn?.(
        `[avenlo-qq] owner promise capture failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }
}

/**
 * Create a non-blocking owner promise recorder bridged to `avenloCompanion.recordVoiceCommitment`.
 * @param getCompanion - Lazy reader returning the optional `avenloCompanion` service.
 * @param log - Optional scoped logger.
 * @returns Fire-and-forget promise recorder safe for `QqTurnPipelineDeps.recordOwnerPromise`.
 */
export function createCompanionPromiseRecorder(
  getCompanion: () => CompanionPromiseHost | undefined,
  log?: LoggerLike,
): (input: OwnerQqPromiseInput) => void {
  return (input) => {
    const companion = getCompanion()
    const recordFn = typeof companion?.recordVoiceCommitment === 'function'
      ? companion.recordVoiceCommitment.bind(companion)
      : null
    if (!recordFn) return
    const payload = {
      sessionId: 'avenlo-qq:owner_main',
      text: input.text,
      at: input.nowMs,
      source: 'qq_owner_dm',
      ...(input.messageId ? { callId: `qq:${input.messageId}` } : {}),
    }
    try {
      void recordFn(payload).then(undefined, (err: unknown) => {
        log?.warn?.(
          `[avenlo-qq] companion commitment write skipped: ${err instanceof Error ? err.message : String(err)}`,
        )
      })
    } catch (err) {
      log?.warn?.(
        `[avenlo-qq] companion commitment write skipped: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }
}
