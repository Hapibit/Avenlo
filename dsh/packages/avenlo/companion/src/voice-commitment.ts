/** 语音通话口头承诺的 `(callId, normalizedText)` 全状态幂等去重、八步统一意图判定与因果结算水位线防复活。 */

import type { PromiseItem } from './life.ts'
import { isGlobalOwnerCrossSurfacePromise, pickDefined } from './shared.ts'

/** 语音承诺近期已结算防复活时间窗口（10 分钟，覆盖通话中刚完成但挂断摘要稍晚抵达的竞态）。 */
export const RECENT_VOICE_RESOLUTION_WINDOW_MS = 10 * 60_000

type CommitmentPolarity = 'affirmative' | 'negated' | 'cleanup'
type CommitmentPeriodSlot = 'morning' | 'noon' | 'afternoon' | 'evening'
type DirectionalAxis = 'up' | 'down' | 'out' | 'back' | 'in' | 'emerge' | 'away' | 'toward'

interface ParsedVoiceCommitment {
  readonly normalized: string
  readonly daySlot: string | undefined
  readonly periodSlot: CommitmentPeriodSlot | undefined
  readonly clockSlot: string | undefined
  readonly polarity: CommitmentPolarity
  readonly dirSlot: DirectionalAxis | undefined
  readonly coreStem: string
}

interface SpokenClockSpan {
  readonly start: number
  readonly end: number
  readonly hour: number
  readonly minute: number
  readonly inferredPeriod?: CommitmentPeriodSlot
}

const HAN_DIGIT_VALUE: Readonly<Record<string, number>> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
}

const WEEKDAY_CHAR_ORDER = '一二三四五六日'

function lookupWeekdayCode(token: string): string | undefined {
  if (token.length !== 1) return undefined
  if (token === '天') return '7'
  if (token >= '1' && token <= '7') return token
  const idx = WEEKDAY_CHAR_ORDER.indexOf(token)
  return idx >= 0 ? String(idx + 1) : undefined
}

const DIRECTIONAL_AXIS_ENTRIES: readonly (readonly [string, DirectionalAxis])[] = [
  ['上去', 'up'],
  ['下来', 'down'],
  ['出去', 'out'],
  ['回来', 'back'],
  ['进去', 'in'],
  ['出来', 'emerge'],
  ['过去', 'away'],
  ['过来', 'toward'],
]

const INLINE_COMMITMENT_DATE_RE = /\(约定日期:\s*(\d{4}-\d{2}-\d{2})\)/gu

const MULTI_CHAR_EVENING_RE = /今晚|明晚|晚上|晚间|夜里|夜晚|深夜|晚饭|睡觉前|睡前|\bevening\b|\btonight\b/u
const MULTI_CHAR_AFTERNOON_RE = /下午|午后|下班后|下班前|下班|傍晚|\bafternoon\b/u
const MULTI_CHAR_NOON_RE = /中午|正午|午饭|午休|午间|\bnoon\b/u
const MULTI_CHAR_MORNING_RE = /今早|今晨|明早|明晨|早上|早晨|清晨|上午|凌晨|半夜|早饭|早班|\bmorning\b/u

const PRECEDING_PERIOD_FOR_ONE_OCLOCK_RE =
  /(?:今早|今晨|明早|明晨|早上|早晨|清晨|上午|凌晨|半夜|中午|正午|下午|午后|晚上|晚间|今晚|明晚|夜里|夜晚|深夜)\s*$/u

const NON_CLOCK_ADVERB_COMPLEMENTS =
  '(?:重要|感谢|清楚|满意|方便|认真|紧张|担心|开心|难过|高兴|不错|合适|合理|必要|关键|明显|危险|珍贵|罕见|难得|可惜|遗憾|抱歉|顺利|安全|稳定|准确|可靠|精彩|漂亮|优秀|厉害|聪明|努力|仔细|安静|干净|舒服|热情|友好|专业)'
const NON_CLOCK_UNIT_LOOKAHEAD =
  '(?![\\d一二三四五六七八九十个位名件本辆张杯块元角毛万亿千百秒分小时天周月日号米公里公斤斤克升度平米倍成年])'
const SPOKEN_MINUTE_NO_SUFFIX = `(?:[零〇][一二三四五六七八九]|十[一二三四五六七八九]?|[二三四五]十[一二三四五六七八九]?|[0-5]\\d)${NON_CLOCK_UNIT_LOOKAHEAD}`
const SPOKEN_CLOCK_PATTERN = '(?<![快慢多少好差大小轻重稍微更再])([零〇一二三四五六七八九十两\\d]{1,3})点'
  + `(?:(钟|整)|(半)|(一刻)|(三刻)|((?:十(?!分${NON_CLOCK_ADVERB_COMPLEMENTS})|(?!十(?=分))[零〇一二三四五六七八九十两\\d]{1,3}))分(?!钟)|(${SPOKEN_MINUTE_NO_SUFFIX}))?`
const SPOKEN_CLOCK_SCAN_RE = new RegExp(SPOKEN_CLOCK_PATTERN, 'gu')

const LEADING_EN_POSITIVE_RE = new RegExp(
  String.raw`^(?:(?:please\s+)?(?:don'?t\s+forget(?:\s+to)?|do\s+not\s+forget(?:\s+to)?|never\s+forget(?:\s+to)?|`
  + String.raw`remember(?:\s+to)?|remind\s+me(?:\s+to|\s+about)?|make\s+sure(?:\s+to)?|be\s+sure(?:\s+to)?|`
  + String.raw`help\s+(?:me|us|you)(?:\s+to)?)|`
  + String.raw`(?:i|we)\s+(?:promise(?:\s+you)?(?:\s+to|\s+that)?|will|shall|am\s+going\s+to|are\s+going\s+to|gonna|need\s+to|have\s+to|must)|`
  + String.raw`i'll|we'll|let'?s|please|today|tomorrow|tonight|later|soon|already|just|`
  + String.raw`this\s+(?:morning|afternoon|evening)|in\s+the\s+(?:morning|afternoon|evening)|at\s+noon)\b`,
  'iu',
)

const ENGLISH_FILLER_RE = new RegExp(
  String.raw`\b(?:i|we|you|me|my|our|the|a|an|to|will|shall|gonna|going\s+to|promise(?:\s+to)?|please|already|`
  + String.raw`done|finished|completed|later|soon|today|tomorrow|tonight|this\s+(?:morning|afternoon|evening))\b`,
  'giu',
)

const POSITIVE_ZH_FRONT_RE = new RegExp(
  '^(?:请记得提醒我|记得提醒我|别忘了提醒我|不要忘了提醒我|不要忘了|不要忘记|千万别忘了|千万别忘|'
  + '别忘了要去|别忘了要|别忘了去|别忘了把|别忘了|别忘记|'
  + '我答应你|答应你|我答应|答应|我保证|保证|我们约定|咱们约定|约定好|约定|'
  + '一定要把|一定要去|一定要|一定记得|一定|务必把|务必|请记得|'
  + '记得帮我|记得帮你|记得要去|记得要把|记得要|记得去|记得把|记得|'
  + '请提醒我|麻烦提醒我|提醒我要|提醒我去|提醒我把|提醒我|麻烦帮我|请帮我|'
  + '帮我把|帮你把|帮我去|帮我|帮你|帮忙|我会把|我会去|我会|我要把|我要去|我要|我去|咱们|我们|请|'
  + '(?:大后天|今天|今日|明天|明日|后天|今晚|明晚|今早|今晨|明早|明晨|早上|早晨|清晨|上午|凌晨|半夜|'
  + '中午|正午|午饭后|午饭前|午休后|午休|午间|下午|午后|下班后|下班前|下班|傍晚|晚上|晚间|夜里|夜晚|深夜|'
  + '晚饭后|晚饭前|睡觉前|睡前)的?|'
  + '稍后|待会儿|待会|一会儿|一会|等会儿|等下|马上|立刻|回头|下次|'
  + '刚刚把|刚把|刚刚|我已经把|我已经|我已把|我已|已经把|已经|已把|先把|再把|我把)',
  'u',
)

const ZH_DOUBLE_NEGATION_RE = /^(?:不要|不用|不必|千万别|别)\s*(?:取消|停止|暂停|放弃|推迟|延后)/u
const EN_DOUBLE_NEGATION_RE = /^(?:do\s+not|don'?t|never)\s+(?:cancel|stop|pause|abort|postpone)\b/iu
const EN_LEADING_CANCEL_RE = /^(?:cancel|stop|pause|abort|postpone)\b/iu
const EN_LEADING_NEGATION_RE = /^(?:do\s+not|don'?t|never|not)\b/iu
const EN_LEADING_CLEANUP_RE = /^(?:delete|remove|cleanup|clean\s+up|uninstall|purge)\b/iu

const ZH_LEADING_NEG_MODAL_RE = /^(?:不要|不用|不必|千万别|别)/u
const ZH_LEADING_CANCEL_RE = /^(?:取消|停止|暂停|放弃|推迟|延后)/u
const ZH_LEADING_CLEANUP_RE = /^(?:删除|删掉|清理|清空|卸载)/u
const ZH_TRAILING_CLEANUP_RE = /(?:删除|删掉|清理|清空|卸载)$/u
const ZH_TRAILING_CANCEL_RE = /(?:取消|停止|暂停|放弃|推迟|延后)$/u

const LIGHT_COMPLETION_TAILS = [
  '处理完成', '处理好', '处理完', '搞定', '完成', '做完', '做好', '弄完', '弄好', '办好', '办完',
] as const
const ASPECT_TAILS = ['一下子', '一下', '完毕', '好了', '好啦', '完了', '过了', '完', '好'] as const

function parseChineseInt(token: string): number | undefined {
  if (/^\d{1,2}$/u.test(token)) return Number(token)
  if (token === '十') return 10
  const chars = Array.from(token)
  if (chars.length === 1) {
    const ch = chars[0]
    return ch === undefined ? undefined : HAN_DIGIT_VALUE[ch]
  }
  if (chars.length === 2) {
    const [first, second] = chars
    if (first === undefined || second === undefined) return undefined
    if (first === '十') {
      const ones = HAN_DIGIT_VALUE[second]
      return ones === undefined ? undefined : 10 + ones
    }
    if (second === '十') {
      const tens = HAN_DIGIT_VALUE[first]
      return tens === undefined || tens === 0 ? undefined : tens * 10
    }
    if (first === '零' || first === '〇') return HAN_DIGIT_VALUE[second]
    return undefined
  }
  if (chars.length === 3 && chars[1] === '十') {
    const tens = chars[0] === undefined ? undefined : HAN_DIGIT_VALUE[chars[0]]
    const ones = chars[2] === undefined ? undefined : HAN_DIGIT_VALUE[chars[2]]
    return tens === undefined || tens === 0 || ones === undefined ? undefined : tens * 10 + ones
  }
  return undefined
}

function adjustHourForPeriod(baseHour: number, period: CommitmentPeriodSlot | undefined): number {
  switch (period) {
    case 'afternoon':
    case 'evening':
      return baseHour >= 1 && baseHour <= 11 ? baseHour + 12 : baseHour
    case 'noon':
      return baseHour >= 1 && baseHour <= 3 ? baseHour + 12 : baseHour
    case 'morning':
      return baseHour === 12 ? 0 : baseHour
    default:
      return baseHour
  }
}

function normalizeClock24(rawHour: number, rawMinute: number, period: CommitmentPeriodSlot | undefined): string | undefined {
  if (rawHour < 0 || rawHour > 24 || rawMinute < 0 || rawMinute > 59 || (rawHour === 24 && rawMinute > 0)) {
    return undefined
  }
  const hour24 = adjustHourForPeriod(rawHour === 24 ? 0 : rawHour, period)
  const hh = hour24 < 10 ? `0${String(hour24)}` : String(hour24)
  const mm = rawMinute < 10 ? `0${String(rawMinute)}` : String(rawMinute)
  return `${hh}:${mm}`
}

function scanValidSpokenClocks(text: string): readonly SpokenClockSpan[] {
  const spans: SpokenClockSpan[] = []
  for (const match of text.matchAll(SPOKEN_CLOCK_SCAN_RE)) {
    const hourToken = match[1]
    if (hourToken === undefined) continue
    const hasExplicitClockTail = match[2] !== undefined
      || match[3] !== undefined
      || match[4] !== undefined
      || match[5] !== undefined
      || match[6] !== undefined
      || match[7] !== undefined
    const prefix = text.slice(0, match.index)
    if (hourToken === '一' && !hasExplicitClockTail && !PRECEDING_PERIOD_FOR_ONE_OCLOCK_RE.test(prefix)) {
      continue
    }
    const parsedHour = parseChineseInt(hourToken)
    const explicitMinToken = match[6] ?? match[7]
    const parsedMinute = match[3] !== undefined
      ? 30
      : match[4] !== undefined
        ? 15
        : match[5] !== undefined
          ? 45
          : explicitMinToken !== undefined
            ? parseChineseInt(explicitMinToken)
            : 0
    if (parsedHour === undefined || parsedMinute === undefined || parsedHour > 24 || parsedMinute > 59) {
      continue
    }
    let start = match.index
    let inferredPeriod: CommitmentPeriodSlot | undefined
    const prevChar = start > 0 ? text[start - 1] : undefined
    if (
      (prevChar === '早' || prevChar === '晚')
      && !/(?:今早|明早|今晚|明晚|傍晚)$/u.test(prefix)
    ) {
      inferredPeriod = prevChar === '早' ? 'morning' : 'evening'
      start -= 1
    }
    spans.push({
      start,
      end: match.index + match[0].length,
      hour: parsedHour,
      minute: parsedMinute,
      ...pickDefined({ inferredPeriod }),
    })
  }
  return spans
}

function extractVoiceTimeEnvelope(cleanedText: string, inlineDaySlot: string | undefined): {
  readonly daySlot: string | undefined
  readonly periodSlot: CommitmentPeriodSlot | undefined
  readonly clockSlot: string | undefined
  readonly withoutExplicitTime: string
} {
  let daySlot = inlineDaySlot
  const iso = /(?<!\d)(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/u.exec(cleanedText)
  const md = iso === null
    ? /(?<!\d)(\d{1,2}|[一二三四五六七八九十]{1,3})月(\d{1,2}|[一二三四五六七八九十]{1,3})[日号]/u.exec(cleanedText)
    : null
  const wk = iso === null && md === null
    ? /(下周|本周|这周|下|本|这)?(?:周|星期|礼拜)([一二三四五六日天1-7])/u.exec(cleanedText)
    : null
  if (daySlot === undefined) {
    if (iso?.[1] !== undefined && iso[2] !== undefined && iso[3] !== undefined) {
      daySlot = `date:${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`
    } else if (md?.[1] !== undefined && md[2] !== undefined) {
      const mNum = parseChineseInt(md[1])
      const dNum = parseChineseInt(md[2])
      if (mNum !== undefined && dNum !== undefined && mNum >= 1 && mNum <= 12 && dNum >= 1 && dNum <= 31) {
        daySlot = `md:${String(mNum).padStart(2, '0')}-${String(dNum).padStart(2, '0')}`
      }
    } else if (wk?.[2] !== undefined) {
      const code = lookupWeekdayCode(wk[2])
      if (code !== undefined) daySlot = `wk:${wk[1]?.startsWith('下') === true ? 'next-' : ''}${code}`
    } else if (/大后天/u.test(cleanedText)) {
      daySlot = 'rel:3'
    } else if (/后天/u.test(cleanedText)) {
      daySlot = 'rel:2'
    } else if (/明天|明日|明早|明晨|明晚|\btomorrow\b/u.test(cleanedText)) {
      daySlot = 'rel:1'
    } else if (/今天|今日|今晚|今早|今晨|\btoday\b|\btonight\b/u.test(cleanedText)) {
      daySlot = 'rel:0'
    }
  }

  let periodSlot: CommitmentPeriodSlot | undefined
  if (MULTI_CHAR_EVENING_RE.test(cleanedText)) periodSlot = 'evening'
  else if (MULTI_CHAR_AFTERNOON_RE.test(cleanedText)) periodSlot = 'afternoon'
  else if (MULTI_CHAR_NOON_RE.test(cleanedText)) periodSlot = 'noon'
  else if (MULTI_CHAR_MORNING_RE.test(cleanedText)) periodSlot = 'morning'

  const spokenSpans = scanValidSpokenClocks(cleanedText)
  if (periodSlot === undefined && spokenSpans[0]?.inferredPeriod !== undefined) {
    periodSlot = spokenSpans[0].inferredPeriod
  }

  let clockSlot: string | undefined
  const colon = /(?<!\d)([01]?\d|2[0-4]):([0-5]\d)(?!\d)/u.exec(cleanedText)
  if (colon?.[1] !== undefined && colon[2] !== undefined) {
    clockSlot = normalizeClock24(Number(colon[1]), Number(colon[2]), periodSlot)
  } else if (spokenSpans[0] !== undefined) {
    clockSlot = normalizeClock24(spokenSpans[0].hour, spokenSpans[0].minute, periodSlot)
  }

  let withoutSpokenClocks = cleanedText
  for (let idx = spokenSpans.length - 1; idx >= 0; idx -= 1) {
    const span = spokenSpans[idx]
    if (span !== undefined) {
      withoutSpokenClocks = `${withoutSpokenClocks.slice(0, span.start)} ${withoutSpokenClocks.slice(span.end)}`
    }
  }
  const withoutExplicitTime = withoutSpokenClocks
    .replaceAll(/(?<!\d)\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?!\d)的?/gu, ' ')
    .replaceAll(/(?<!\d)(?:\d{1,2}|[一二三四五六七八九十]{1,3})月(?:\d{1,2}|[一二三四五六七八九十]{1,3})[日号]的?/gu, ' ')
    .replaceAll(/(?<!\d)(?:[01]?\d|2[0-4]):[0-5]\d(?!\d)的?/gu, ' ')
    .replaceAll(/(?:下周|本周|这周|下|本|这)?(?:周|星期|礼拜)[一二三四五六日天1-7]的?/gu, ' ')
    .replaceAll(/(?:大后天|后天|明天|明日|今天|今日|今晚|明晚|今早|今晨|明早|明晨|早上|早晨|清晨|上午|中午|正午|下午|午后|傍晚|晚上|晚间|夜里|夜晚|深夜)的?/gu, ' ')

  return { daySlot, periodSlot, clockSlot, withoutExplicitTime }
}

function compactNonPunctLength(value: string): number {
  return value.replaceAll(/[\p{P}\p{S}\s]+/gu, '').length
}

function peelLeadingPositiveAndPrep(input: string, allowPrepositions: boolean): string {
  let clause = input
  for (let step = 0; step < 16; step += 1) {
    const trimmed = clause.replace(/^[\p{P}\p{S}\s]+/u, '')
    if (trimmed.length === 0) break
    clause = trimmed
    const enFront = LEADING_EN_POSITIVE_RE.exec(clause)
    if (enFront !== null && compactNonPunctLength(clause.slice(enFront[0].length)) >= 2) {
      clause = clause.slice(enFront[0].length)
      continue
    }
    const zhFront = POSITIVE_ZH_FRONT_RE.exec(clause)
    if (zhFront !== null && compactNonPunctLength(clause.slice(zhFront[0].length)) >= 2) {
      clause = clause.slice(zhFront[0].length)
      continue
    }
    if (allowPrepositions) {
      const prep = /^(?:把|给|先|再|已|刚)/u.exec(clause)
      if (prep !== null && compactNonPunctLength(clause.slice(prep[0].length)) >= 2) {
        clause = clause.slice(prep[0].length)
        continue
      }
      if (clause.startsWith('去') && compactNonPunctLength(clause) >= 4) {
        clause = clause.slice(1)
        continue
      }
    }
    break
  }
  return clause.replace(/^[\p{P}\p{S}\s]+/u, '')
}

function trimTrailingParticles(text: string): string {
  let out = text
  while (out.length > 2) {
    const next = out.replace(/[吧呀啊哦呢啦哈嘛了的]$/u, '')
    if (next === out) break
    out = next
  }
  return out
}

function parseVoiceCommitment(raw: string): ParsedVoiceCommitment {
  const nfkcLower = raw.normalize('NFKC').toLowerCase().trim()
  const inlineDateMatch = /\(约定日期:\s*(\d{4}-\d{2}-\d{2})\)/u.exec(nfkcLower)
  const inlineDaySlot = inlineDateMatch?.[1] === undefined ? undefined : `date:${inlineDateMatch[1]}`
  const cleanedText = nfkcLower.replaceAll(INLINE_COMMITMENT_DATE_RE, ' ').trim()
  const normalized = normalizeCommitmentKey(raw)
  if (normalized.length === 0 || cleanedText.replaceAll(/[\p{P}\p{S}\s]+/gu, '').length === 0) {
    return {
      normalized, daySlot: inlineDaySlot, periodSlot: undefined, clockSlot: undefined,
      polarity: 'affirmative', dirSlot: undefined, coreStem: '',
    }
  }

  const { daySlot, periodSlot, clockSlot, withoutExplicitTime } = extractVoiceTimeEnvelope(cleanedText, inlineDaySlot)
  let clause = peelLeadingPositiveAndPrep(withoutExplicitTime, false)
  let polarity: CommitmentPolarity = 'affirmative'
  let hadLeadingNegModal = false
  let polarityDecidedAtFront = false

  const enDoubleNeg = EN_DOUBLE_NEGATION_RE.exec(clause)
  const zhDoubleNeg = enDoubleNeg === null ? ZH_DOUBLE_NEGATION_RE.exec(clause) : null
  if (enDoubleNeg !== null && compactNonPunctLength(clause.slice(enDoubleNeg[0].length)) >= 2) {
    polarity = 'affirmative'
    polarityDecidedAtFront = true
    clause = clause.slice(enDoubleNeg[0].length)
  } else if (zhDoubleNeg !== null && compactNonPunctLength(clause.slice(zhDoubleNeg[0].length)) >= 2) {
    polarity = 'affirmative'
    polarityDecidedAtFront = true
    clause = clause.slice(zhDoubleNeg[0].length)
  } else {
    const enCancel = EN_LEADING_CANCEL_RE.exec(clause)
    const enNeg = enCancel === null ? EN_LEADING_NEGATION_RE.exec(clause) : null
    const enClean = enCancel === null && enNeg === null ? EN_LEADING_CLEANUP_RE.exec(clause) : null
    const zhNegModal = enCancel === null && enNeg === null && enClean === null ? ZH_LEADING_NEG_MODAL_RE.exec(clause) : null
    if (enCancel !== null && compactNonPunctLength(clause.slice(enCancel[0].length)) >= 2) {
      polarity = 'negated'
      polarityDecidedAtFront = true
      clause = clause.slice(enCancel[0].length)
    } else if (enNeg !== null && compactNonPunctLength(clause.slice(enNeg[0].length)) >= 2) {
      polarity = 'negated'
      hadLeadingNegModal = true
      clause = clause.slice(enNeg[0].length)
    } else if (enClean !== null && compactNonPunctLength(clause.slice(enClean[0].length)) >= 2) {
      polarity = 'cleanup'
      polarityDecidedAtFront = true
    } else if (zhNegModal !== null && compactNonPunctLength(clause.slice(zhNegModal[0].length)) >= 2) {
      polarity = 'negated'
      hadLeadingNegModal = true
      clause = clause.slice(zhNegModal[0].length)
    }
  }

  clause = peelLeadingPositiveAndPrep(clause, true)

  if (!polarityDecidedAtFront) {
    const zhCancel = ZH_LEADING_CANCEL_RE.exec(clause)
    const enPostNegCancel = zhCancel === null && hadLeadingNegModal ? EN_LEADING_CANCEL_RE.exec(clause) : null
    if (zhCancel !== null && compactNonPunctLength(clause.slice(zhCancel[0].length)) >= 2) {
      polarity = hadLeadingNegModal ? 'affirmative' : 'negated'
      polarityDecidedAtFront = true
      clause = peelLeadingPositiveAndPrep(clause.slice(zhCancel[0].length), true)
    } else if (enPostNegCancel !== null && compactNonPunctLength(clause.slice(enPostNegCancel[0].length)) >= 2) {
      polarity = 'affirmative'
      polarityDecidedAtFront = true
      clause = peelLeadingPositiveAndPrep(clause.slice(enPostNegCancel[0].length), true)
    } else if (polarity === 'affirmative') {
      const zhClean = ZH_LEADING_CLEANUP_RE.exec(clause)
      if (zhClean !== null && compactNonPunctLength(clause.slice(zhClean[0].length)) >= 2) {
        polarity = 'cleanup'
        polarityDecidedAtFront = true
        if (clause.startsWith('删掉')) clause = `删除${clause.slice(2)}`
      }
    }
  }

  let stem = clause
    .replaceAll(ENGLISH_FILLER_RE, ' ')
    .replaceAll(/[\p{P}\p{S}\s]+/gu, '')
    .replace(/^的(?=.{2,})/u, '')
    .replaceAll(/([早晚快慢多少])一点(?:儿)?/gu, '$1点')

  stem = trimTrailingParticles(stem)

  if (ZH_TRAILING_CLEANUP_RE.test(stem) && stem.length > 2 && polarity === 'affirmative') {
    polarity = 'cleanup'
    if (stem.endsWith('删掉')) stem = `${stem.slice(0, -2)}删除`
  } else {
    const tailCancel = ZH_TRAILING_CANCEL_RE.exec(stem)
    if (tailCancel !== null && stem.length - tailCancel[0].length >= 2) {
      if (hadLeadingNegModal) {
        polarity = 'affirmative'
        stem = stem.slice(0, -tailCancel[0].length)
      } else if (polarity === 'affirmative') {
        polarity = 'negated'
        stem = stem.slice(0, -tailCancel[0].length)
      }
    }
  }

  const stripTailFromList = (input: string, tails: readonly string[]): string | undefined => {
    for (const tail of tails) {
      if (input.endsWith(tail) && input.length - tail.length >= 2) {
        return trimTrailingParticles(input.slice(0, -tail.length))
      }
    }
    return undefined
  }

  const stripCompletionAndAspectTails = (input: string): string => {
    let current = trimTrailingParticles(input)
    while (current.length > 2) {
      const next =
        stripTailFromList(current, LIGHT_COMPLETION_TAILS)
        ?? stripTailFromList(current, ASPECT_TAILS)
        ?? (polarity !== 'cleanup' && current.endsWith('掉') && current.length - 1 >= 2
          ? trimTrailingParticles(current.slice(0, -1))
          : undefined)
      if (next === undefined) break
      current = next
    }
    return current
  }

  stem = stripCompletionAndAspectTails(stem)

  let dirSlot: DirectionalAxis | undefined
  for (const [suffix, axis] of DIRECTIONAL_AXIS_ENTRIES) {
    if (stem.endsWith(suffix)) {
      dirSlot = axis
      if (stem.length - suffix.length >= 2) {
        stem = stripCompletionAndAspectTails(stem.slice(0, -suffix.length))
      }
      break
    }
  }

  for (const filler of ['已经', '一下'] as const) {
    if (stem.includes(filler) && stem.length - filler.length >= 2) {
      stem = stem.replaceAll(filler, '')
    }
  }
  if (!/^(?:了解|明了|知了)/u.test(stem)) {
    const aspect = /^([\p{Script=Han}]{1,2})了([\p{Script=Han}]{2,})$/u.exec(stem)
    if (aspect?.[1] !== undefined && aspect[2] !== undefined) {
      stem = `${aspect[1]}${aspect[2]}`
    }
  }
  stem = stem
    .replace(/^发送(?=[\p{Script=Han}])/u, '发')
    .replace(/(?<=[\p{Script=Han}]{2})发送$/u, '发')

  return { normalized, daySlot, periodSlot, clockSlot, polarity, dirSlot, coreStem: stem }
}

function hasSlotConflict<T>(left: T | undefined, right: T | undefined): boolean {
  return left !== undefined && right !== undefined && left !== right
}

function isNonTrivialCoreStem(stem: string): boolean {
  if (stem.length < 2 || /^\d+$/u.test(stem)) return false
  return /\p{Script=Han}/u.test(stem) ? stem.length >= 2 : stem.length >= 3
}

function hasHanVerbObjectRotation(left: string, right: string): boolean {
  if (left.length !== right.length || left.length < 3) return false
  if (!/^\p{Script=Han}+$/u.test(left) || !/^\p{Script=Han}+$/u.test(right)) return false
  const rotatedBy1 = `${left.slice(1)}${left.slice(0, 1)}` === right || `${right.slice(1)}${right.slice(0, 1)}` === left
  if (left.length - 1 >= 2 && rotatedBy1) return true
  const rotatedBy2 = `${left.slice(2)}${left.slice(0, 2)}` === right || `${right.slice(2)}${right.slice(0, 2)}` === left
  return left.length - 2 >= 2 && rotatedBy2
}

/** 跨领域统一承诺文本规范化键（NFKC + 小写化 + 剥离空白/标点/符号）。 */
export function normalizeCommitmentKey(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').trim()
}

/** 对口头承诺文本做 NFKC、小写化并剥离标点空白，生成稳定归一化文本键。 */
export function normalizeVoiceCommitmentText(raw: string): string {
  return normalizeCommitmentKey(raw)
}

/** 剥离中英文情态词、时间槽位、完成态助词与趋向补语，提取核心「动作+对象」词干。 */
export function extractVoiceCommitmentCoreStem(raw: string): string {
  return parseVoiceCommitment(raw).coreStem
}

/**
 * 四门八步结构化判定两条承诺文本是否指向同一约定：
 * 1. 显式时间槽冲突门（`daySlot` / `periodSlot` / `clockSlot` 双侧存在且不等即拒绝）；
 * 2. 极性与生命周期对立门（`affirmative` / `negated` / `cleanup` 不一致及双重否定区分）；
 * 3. 趋向补语冲突门（`上去`/`下来`、`出去`/`回来`、`进去`/`出来`、`过去`/`过来` 双侧不等即拒绝）；
 * 4. 严格非平凡词干相等或 1–2 字中文动宾倒装匹配（禁止宽松子串吞并）。
 */
export function matchesVoiceCommitmentIntent(existingText: string, incomingText: string): boolean {
  const existing = parseVoiceCommitment(existingText)
  const incoming = parseVoiceCommitment(incomingText)
  if (existing.normalized.length === 0 || incoming.normalized.length === 0) return false
  if (
    hasSlotConflict(existing.daySlot, incoming.daySlot)
    || hasSlotConflict(existing.periodSlot, incoming.periodSlot)
    || hasSlotConflict(existing.clockSlot, incoming.clockSlot)
  ) {
    return false
  }
  if (existing.polarity !== incoming.polarity) return false
  if (hasSlotConflict(existing.dirSlot, incoming.dirSlot)) return false
  if (existing.normalized === incoming.normalized) return true
  if (!isNonTrivialCoreStem(existing.coreStem) || !isNonTrivialCoreStem(incoming.coreStem)) return false
  return existing.coreStem === incoming.coreStem || hasHanVerbObjectRotation(existing.coreStem, incoming.coreStem)
}

/**
 * 判断新到达的语音口头承诺是否应被幂等抑制或因因果结算水位线拦截防复活：
 * 1. 同 `callId` 在 `pending` / `done` / `missed` 全状态上按四门结构化意图幂等去重；
 * 2. 同会话已有相同归一化文本的 `pending` 承诺时去重；
 * 3. 已有匹配核心意图的 `done` / `missed` 承诺且其结算水位线晚于（或处于近期结算窗口内）`incoming.at` 时禁止复活。
 * @param existingItems - 当前持久化的承诺列表。
 * @param incoming - 待写入的语音口头承诺描述。
 * @returns 应跳过创建新 `pending` 承诺时返回 `true`。
 */
export function shouldSuppressVoiceCommitment(
  existingItems: readonly PromiseItem[],
  incoming: {
    readonly text: string
    readonly callId?: string
    readonly at: number
    readonly utteranceStartedAt?: number
    readonly callStartedAt?: number
    readonly conversation: string
  },
): boolean {
  const normIncoming = normalizeCommitmentKey(incoming.text)
  if (normIncoming.length === 0) return true
  const incomingCallId = incoming.callId !== undefined && incoming.callId.trim().length > 0
    ? incoming.callId.trim()
    : undefined
  const CLOCK_SKEW_TOLERANCE_MS = 5_000
  const MAX_REASONABLE_CALL_DURATION_MS = 12 * 3_600_000
  const validStartCandidates = [incoming.utteranceStartedAt, incoming.callStartedAt]
    .filter((ts): ts is number =>
      ts !== undefined
      && Number.isFinite(ts)
      && ts > 0
      && ts <= incoming.at + CLOCK_SKEW_TOLERANCE_MS
      && (incoming.at - ts) <= MAX_REASONABLE_CALL_DURATION_MS)
    .map(ts => Math.min(ts, incoming.at))
  const causalFloor = Math.min(incoming.at - RECENT_VOICE_RESOLUTION_WINDOW_MS, ...validStartCandidates)

  for (const item of existingItems) {
    if (
      incomingCallId !== undefined
      && item.callId === incomingCallId
      && matchesVoiceCommitmentIntent(item.text, incoming.text)
    ) {
      return true
    }
    if (
      item.status === 'pending'
      && normalizeCommitmentKey(item.text) === normIncoming
      && (
        item.conversation === incoming.conversation
        || (incoming.conversation === '' && isGlobalOwnerCrossSurfacePromise(item))
        || incomingCallId !== undefined
      )
    ) {
      return true
    }
    if ((item.status === 'done' || item.status === 'missed') && matchesVoiceCommitmentIntent(item.text, incoming.text)) {
      const resolutionWatermark = Math.max(item.resolvedAt ?? 0, item.updatedAt ?? 0, item.doneAt, item.createdAt)
      if (resolutionWatermark >= causalFloor) {
        return true
      }
    }
  }
  return false
}
