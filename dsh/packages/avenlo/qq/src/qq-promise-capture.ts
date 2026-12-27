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
const TIME_ANCHOR_SRC = '(?<!上)(?:今天|今晚|今儿|明天|明早|明晨|明晚|明日|后天|大后天|这周|本周|这礼拜|本礼拜|周末|周[一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天]|下周|下礼拜|回头|下次|以后)(?:早上|上午|中午|下午|晚上|夜里)?'
const ACTION_VERB_SRC = '(?:陪|帮|带|去|给|做|看|买|写|把|早睡|按时|记得|改|完成|修|提交|发|打扫|锻炼|运动|复习|背)'
const BA_DONE_SRC = '(?:写完|做完|看完|改完|修完|弄完|整理完|交完|提交|完成|发给|带给|买给|签了)'
const CLAUSE_SEGMENT_RE = /[^，,；;。！!？?\r\n]+[？?]?/gu
const TAG_QUESTION_CLAUSE_RE = /^(?:好不好|行不行|可不可以|可以吗|行吗|好吗|成不成|成吗|对不对|对吗|是不是|能行吗|可以不|行不|好不|ok吗?|okay|deal|right)[？?\s]*$/iu
const THIRD_PARTY_SUBJECT_CLAUSE_RE = new RegExp(
  '(?:^|[\\s，,；;]|其实|听说|刚才|刚刚)(?:[他她它]们?|别人|人家)(?:也|都|已经|刚|才|还)?'
  + '(?:答应你?|保证|承诺|发誓|说|准备|要|会|一定|肯定|明天|今晚|今夜|明早|明晚|后天|周末|下周|这周|今天)',
  'u',
)
const FIRST_PERSON_SUBJECT_PROMISE_RE = new RegExp(
  '(?:^|[\\s，,；;]|但|可是|不过|然而)我(?:也|都|会|要|一定|肯定|准备|向你)?'
  + '(?:答应|保证|承诺|发誓|去|陪|帮|带|给|做|买|写|改|把|早睡|按时|记得|完成|提交|整理|复查'
  + '|提醒|叫|喊|督促|催|明天|今晚|今夜|明早|明晚|后天|周末|下周|这周|今天)',
  'u',
)
const WEEKDAY_ISO_MAP: Readonly<Record<string, number>> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7,
}
const CN_DIGIT_MAP: Readonly<Record<string, number>> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
}
const EXPLICIT_PROMISE_RE = new RegExp(
  [
    '我答应你?|(?<![他她它谁])答应你|答应你的|我保证|我发誓|我承诺|说好了|一言为定|拉钩(?:上吊)?',
    `|${TIME_ANCHOR_SRC}\\s*(?:我\\s*)?(?:一定|肯定)(?:会|要)?\\s*${ACTION_VERB_SRC}`,
    `|我\\s*${TIME_ANCHOR_SRC}\\s*(?:一定|肯定|会|要|准备)?\\s*(?:把|去(?!了|过)|给|在|完成|写完|改完|提交|整理|复查|买(?!了|过)|办(?!了|过)|联系|发(?!了|过)|处理|早睡|按时|陪|帮|改|写|锻炼|运动|打扫|复习|背)`,
    '|(?<!上)(?:今晚|今夜|明天|明早|明晨|明晚|明日|后天|大后天|周末|下周|下礼拜)(?:早上|上午|中午|下午|晚上|夜里)?\\s*(?:一定|肯定|会|要|准备)?\\s*(?:早睡|按时(?:吃饭|吃早饭|休息|睡觉)|去(?!了|过)[\\p{L}\\p{N}]{2,})',
    `|我\\s*${TIME_ANCHOR_SRC}\\s*(?:会|要|保证)?\\s*把[^\\s，。！？,.!?]{1,24}${BA_DONE_SRC}`,
    `|${TIME_ANCHOR_SRC}\\s*我\\s*(?:会|要|保证)?\\s*把[^\\s，。！？,.!?]{1,24}${BA_DONE_SRC}`,
    '|一定(?:会)?(?:陪你|帮你|带你|给你|记得|早睡|按时吃饭)',
    '|\\bi\\s+promise\\s+to\\s+\\S+',
    '|\\bi\\s+promise\\s+(?:i\\s+will|i[\'’]ll|we[\'’]ll)\\s+\\S+',
  ].join(''),
  'iu',
)

const ASSISTANT_PROMISE_RE = new RegExp(
  [
    '我答应你?|(?<![你他她它谁])答应你了|(?<![你他她它谁])答应你的|一言为定|拉钩(?:上吊|盖章)?|我(?:向你)?保证(?:会|一定)?',
    '|(?<!上)(?:我)?(?:明天|明早|明晨|明晚|今晚|今夜|今天|后天|大后天|周末|下周|下礼拜|这周|本周|周一|周二|周三|周四|周五|周六|周日|周天|到点|到时候|回头|待会|一会儿|等会|下次)(?:早上|上午|中午|下午|晚上|夜里)?(?:我)?(?:一定|肯定|会|准时|记得)?(?:提醒你|叫你|喊你|督促你|催你|帮你记(?:着|住|下)?|陪你)',
    '|(?:我)?(?:回头|待会|等会|明天|今晚|到点|到时候)(?:一定|会)?帮你(?:记住|记着|记下|盯着|看着|提醒)',
    '|我(?:一定|肯定)(?:会)?(?:提醒你|帮你记住|帮你记着|记在心里|记下来)',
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
      readonly dueAt?: number
    },
    signal?: AbortSignal,
  ): Promise<boolean>
}

function parseChineseInt0To59(token: string): number | null {
  if (token.length === 0) return null
  if (/^\d{1,2}$/u.test(token)) {
    const num = Number(token)
    return num >= 0 && num <= 59 ? num : null
  }
  const tenIdx = token.indexOf('十')
  if (tenIdx < 0) {
    const single = CN_DIGIT_MAP[token]
    return single === undefined ? null : single
  }
  const tensToken = token.slice(0, tenIdx)
  const onesToken = token.slice(tenIdx + 1)
  const tens = tensToken.length === 0 ? 1 : CN_DIGIT_MAP[tensToken]
  const ones = onesToken.length === 0 ? 0 : CN_DIGIT_MAP[onesToken]
  if (tens === undefined || ones === undefined) return null
  const value = tens * 10 + ones
  return value >= 0 && value <= 59 ? value : null
}

function parseExplicitClockOverride(text: string): { readonly hour: number; readonly minute: number } | null {
  const applyMeridiem = (hour: number, matchIndex: number): number => {
    if (hour < 1 || hour > 11) return hour
    const prefix = text.slice(Math.max(0, matchIndex - 10), matchIndex)
    if (/(?:早上|早晨|清晨|清早|上午|明早|明晨|凌晨)\s*$/u.test(prefix)) return hour
    if (/(?:下午|午后|傍晚)\s*$/u.test(prefix)) return hour + 12
    if (/(?:晚上|今晚|今夜|明晚|后晚|晚间|夜里)\s*$/u.test(prefix)) return hour >= 5 ? hour + 12 : hour
    if (/(?:下午|午后|傍晚)/u.test(text) && !/(?:早上|早晨|清晨|清早|上午|明早|明晨|凌晨)/u.test(text)) {
      return hour + 12
    }
    if (/(?:今晚|今夜|晚上|明晚|后晚|晚间|夜里)/u.test(text) && !/(?:早上|早晨|清晨|清早|上午|明早|明晨|凌晨)/u.test(text)) {
      return hour >= 5 ? hour + 12 : hour
    }
    return hour
  }

  const hhmmMatch = /(?:^|[^\d:])([01]?\d|2[0-3]):([0-5]\d)(?!\d)/u.exec(text)
  if (hhmmMatch !== null) {
    const rawHour = Number(hhmmMatch[1])
    const minute = Number(hhmmMatch[2])
    const matchIndex = hhmmMatch.index + (hhmmMatch[0].length - `${hhmmMatch[1]}:${hhmmMatch[2]}`.length)
    return { hour: applyMeridiem(rawHour, matchIndex), minute }
  }

  const arabicPointRe = /(?:^|[^\d])([01]?\d|2[0-3])\s*点(?:(半)|([0-5]?\d)\s*分?)?/gu
  for (const match of text.matchAll(arabicPointRe)) {
    const rawHour = Number(match[1])
    const minute = match[2] === '半' ? 30 : (match[3] !== undefined ? Number(match[3]) : 0)
    if (rawHour >= 0 && rawHour <= 23 && minute >= 0 && minute <= 59) {
      return { hour: applyMeridiem(rawHour, match.index), minute }
    }
  }

  const cnPointRe = /(二十[一二三]?|十[一二三四五六七八九]?|[零一二两三四五六七八九])点(?:(半)|([0-5]?\d|[一二三四五]?十[一二三四五六七八九]?|[零一二两三四五六七八九])\s*分?)?/gu
  for (const match of text.matchAll(cnPointRe)) {
    const hourToken = match[1] ?? ''
    const idx = match.index
    if (hourToken === '一') {
      const prevChar = idx > 0 ? (text[idx - 1] ?? '') : ''
      const afterToken = text.slice(idx + match[0].length)
      if (/[早快慢多少好轻重高低远近大小长短稳暖柔甜清这那有哪来给带吃喝睡]/u.test(prevChar)) continue
      if (prevChar === '晚' && !/[今明后]/u.test(text[idx - 2] ?? '')) continue
      if (/^[儿也都不仅点]/u.test(afterToken)) continue
    }
    const rawHour = parseChineseInt0To59(hourToken)
    if (rawHour === null || rawHour > 23) continue
    const minute = match[2] === '半'
      ? 30
      : (match[3] !== undefined ? (parseChineseInt0To59(match[3]) ?? 0) : 0)
    if (minute < 0 || minute > 59) continue
    return { hour: applyMeridiem(rawHour, idx), minute }
  }
  return null
}

/**
 * Infer a local due timestamp (Unix ms) for QQ owner promises with strict parity to
 * `HomeLifeStore`'s `inferPromiseDueAt`: supports explicit `HH:MM` / `X点(半)?` overrides,
 * after-midnight `今晚/今夜` roll-forward, late-night (> 22:30) +2h roll-forward, and bare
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
  const explicitClock = parseExplicitClockOverride(norm)
  const resolveWithClock = (dayOffset: number, defaultHour: number, defaultMinute = 0): number => (
    makeLocal(dayOffset, explicitClock?.hour ?? defaultHour, explicitClock?.minute ?? defaultMinute)
  )
  const currentIso = now.getDay() === 0 ? 7 : now.getDay()

  const nextWeekMatch = /下(?:周|星期|礼拜)(?:([二三四五六日天])|(一)(?!定))/u.exec(norm)
  const nextWeekDay = nextWeekMatch?.[1] ?? nextWeekMatch?.[2]
  if (nextWeekDay) {
    const targetIso = WEEKDAY_ISO_MAP[nextWeekDay]
    if (targetIso !== undefined) return resolveWithClock((7 - currentIso) + targetIso, 21)
  }
  if (/大后天/u.test(norm)) return resolveWithClock(3, 21)
  if (/后天/u.test(norm)) return resolveWithClock(2, 21)
  if (/明(?:早|晨)|明天(?:早上|早晨|清晨|清早|一早)/u.test(norm)) return resolveWithClock(1, 9)
  if (/明天|明日/u.test(norm)) return resolveWithClock(1, 21)
  if (/今晚|今天晚上|今夜/u.test(norm)) {
    if (explicitClock !== null) {
      const todayTarget = makeLocal(0, explicitClock.hour, explicitClock.minute)
      if (explicitClock.hour < 5 && todayTarget <= nowMs) return makeLocal(1, explicitClock.hour, explicitClock.minute)
      return todayTarget
    }
    const nowMinutes = now.getHours() * 60 + now.getMinutes()
    if (nowMinutes > 22 * 60 + 30) return Math.trunc(nowMs + 2 * 3_600_000)
    return makeLocal(0, 23, 0)
  }
  if (/今天|今儿/u.test(norm)) return resolveWithClock(0, 21)

  const weekdayMatch = /(?<!上|下)(?:本|这)?(?:周|星期|礼拜)(?:([二三四五六日天])|(一)(?!定))/u.exec(norm)
  const matchedDay = weekdayMatch?.[1] ?? weekdayMatch?.[2]
  if (matchedDay) {
    const targetIso = WEEKDAY_ISO_MAP[matchedDay]
    if (targetIso !== undefined) {
      const targetJs = targetIso % 7
      const diff = (targetJs - now.getDay() + 7) % 7
      const candidate = resolveWithClock(diff, 21)
      return diff === 0 && candidate <= nowMs ? resolveWithClock(7, 21) : candidate
    }
  }
  if (/周末/u.test(norm)) {
    const dayOfWeek = now.getDay()
    if (dayOfWeek === 6) {
      const satCandidate = resolveWithClock(0, 21)
      return satCandidate > nowMs ? satCandidate : resolveWithClock(1, 21)
    }
    if (dayOfWeek === 0) {
      const sunCandidate = resolveWithClock(0, 21)
      return sunCandidate > nowMs ? sunCandidate : resolveWithClock(6, 21)
    }
    return resolveWithClock(6 - dayOfWeek, 21)
  }
  if (/(?<!上|下)(?:这|本)(?:周|礼拜|星期)(?!(?:[二三四五六日天]|一(?!定)))/u.test(norm)) {
    return resolveWithClock(7 - currentIso, 21)
  }
  return 0
}

function splitClausesWithQuestionMark(raw: string): string[] {
  const matches = raw.match(CLAUSE_SEGMENT_RE)
  if (matches === null) return []
  return matches.map(c => c.replace(/\s+/gu, ' ').trim()).filter(Boolean)
}

function isTagQuestionClause(clause: string | undefined): boolean {
  if (clause === undefined) return false
  return TAG_QUESTION_CLAUSE_RE.test(clause.normalize('NFKC'))
}

function meaningfulCharCount(text: string): number {
  return (text.normalize('NFKC').match(/[\p{L}\p{N}]/gu) ?? []).length
}

function hasPositivePromiseClause(raw: string): boolean {
  const clauses = splitClausesWithQuestionMark(raw)
  for (let idx = 0; idx < clauses.length; idx += 1) {
    const clause = clauses[idx]
    if (clause === undefined) continue
    const normClause = clause.normalize('NFKC')
    if (QUESTION_RE.test(clause) || QUESTION_RE.test(normClause)) continue
    if (NEGATION_RE.test(clause) || NEGATION_RE.test(normClause)) continue
    if (isTagQuestionClause(clauses[idx + 1])) continue
    if (THIRD_PARTY_SUBJECT_CLAUSE_RE.test(normClause) && !FIRST_PERSON_SUBJECT_PROMISE_RE.test(normClause)) continue
    if (EXPLICIT_PROMISE_RE.test(clause) || EXPLICIT_PROMISE_RE.test(normClause)) return true
  }
  return false
}

/**
 * Extract a high-confidence commitment explicitly made by the assistant to the owner in QQ DM.
 * Strictly filters questions, negations, secrets, code/markup dumps, and short exclamations,
 * returning only the matched promise clause so verbose replies are never stored verbatim.
 * @param text - Assistant outbound reply text.
 * @returns Trimmed promise clause (`<= 280` chars) or `null` when no explicit assistant promise matches.
 */
export function extractAssistantQqPromise(text: string): string | null {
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
  const clauses = splitClausesWithQuestionMark(stripped)
  for (let idx = 0; idx < clauses.length; idx += 1) {
    const clause = clauses[idx]
    if (clause === undefined) continue
    const normClause = clause.normalize('NFKC')
    if (QUESTION_RE.test(clause) || QUESTION_RE.test(normClause)) continue
    if (NEGATION_RE.test(clause) || NEGATION_RE.test(normClause)) continue
    if (isTagQuestionClause(clauses[idx + 1])) continue
    if (THIRD_PARTY_SUBJECT_CLAUSE_RE.test(normClause) && !FIRST_PERSON_SUBJECT_PROMISE_RE.test(normClause)) continue
    if (!ASSISTANT_PROMISE_RE.test(clause) && !ASSISTANT_PROMISE_RE.test(normClause)) continue
    if (meaningfulCharCount(clause) >= MIN_PROMISE_MEANINGFUL_CHARS) {
      return sliceUtf16Safe(clause, MAX_PROMISE_CHARS).trimEnd()
    }
    const nextClause = clauses[idx + 1]
    if (
      nextClause !== undefined
      && !QUESTION_RE.test(nextClause)
      && !QUESTION_RE.test(nextClause.normalize('NFKC'))
      && !NEGATION_RE.test(nextClause)
      && !NEGATION_RE.test(nextClause.normalize('NFKC'))
    ) {
      const combined = `${clause}，${nextClause}`
      if (meaningfulCharCount(combined) >= MIN_PROMISE_MEANINGFUL_CHARS) {
        return sliceUtf16Safe(combined, MAX_PROMISE_CHARS).trimEnd()
      }
    }
  }
  return null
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
 * Inspect an outbound assistant reply strictly for verified `owner_main` + `owner_trusted` turns
 * and persist high-confidence commitments made by the assistant without blocking QQ delivery.
 * @param params - Reply text, dedup reference ID, principal, revocation guard, callback, clock, and logger.
 */
export function captureAssistantQqPromise(params: {
  readonly replyText: string
  readonly replyRefId?: string | undefined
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
  const promiseText = extractAssistantQqPromise(params.replyText)
  if (!promiseText) return
  const dueAt = inferOwnerQqPromiseDueAt(promiseText, params.nowMs)
  const ref = params.replyRefId?.trim()
  try {
    const maybePromise = params.recordOwnerPromise({
      text: promiseText,
      nowMs: params.nowMs,
      ...(dueAt > 0 ? { dueAt } : {}),
      ...(ref ? { messageId: `assistant:${ref}` } : {}),
    })
    if (maybePromise && typeof maybePromise.then === 'function') {
      void maybePromise.then(undefined, (err: unknown) => {
        params.log?.warn?.(
          `[avenlo-qq] assistant promise capture failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      })
    }
  } catch (err) {
    params.log?.warn?.(
      `[avenlo-qq] assistant promise capture failed: ${err instanceof Error ? err.message : String(err)}`,
    )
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
      ...(input.dueAt !== undefined && Number.isFinite(input.dueAt) && input.dueAt > 0
        ? { dueAt: Math.trunc(input.dueAt) }
        : {}),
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
