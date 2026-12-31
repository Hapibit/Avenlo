/**
 * Pro-Memory (`arXiv:2611.05731`) unified prospective intent view:
 * merges future commitments from three islands — `companion/promises.json`, `pet/todos.json`,
 * and `memory` 14-day promises — into one deduplicated, cue-annotated, one-shot-retirable view
 * using a deterministic 4-gate structured Chinese/English intent matcher.
 */

import { collapseWhitespace, pickDefined } from './pure-helpers.ts'

/** Authoritative origin island of a unified prospective intent. */
export type ProspectiveIntentSource = 'companion-promise' | 'pet-todo' | 'memory-promise'

/** Contextual trigger cue classifying when a prospective intent should surface. */
export type ProspectiveTriggerCue =
  | 'overdue'
  | 'due-soon'
  | 'time-window'
  | 'tomorrow'
  | 'return-greeting'
  | 'idle-gentle'

/** Normalized, bounded entry in the unified prospective intent view. */
export interface ProspectiveIntentItem {
  readonly id: string
  readonly source: ProspectiveIntentSource
  readonly text: string
  readonly dueAt?: number
  readonly targetDate?: string
  readonly triggerCue: ProspectiveTriggerCue
  readonly priority: number
}

/** Input slices collected from the three prospective intent islands. */
export interface ProspectiveIntentInput {
  readonly companionPromises?: readonly (
    | string
    | { readonly id?: string; readonly text: string; readonly targetDate?: string; readonly dueAt?: number }
  )[]
  readonly petTodos?: readonly { readonly id?: string; readonly text: string; readonly dueAt: number | null }[]
  readonly memoryPromises?: readonly (
    | string
    | { readonly id?: string; readonly text: string; readonly updatedAt?: string }
  )[]
  /** One-shot retired intent IDs that must not resurface until replaced or cleared. */
  readonly retiredIntentIds?: ReadonlySet<string>
  /** Evaluation timestamp in Unix milliseconds (defaults to `Date.now()`). */
  readonly nowMs?: number
  /** Maximum returned items (clamped `1..10`, defaults to `5`). */
  readonly maxItems?: number
}

const HOUR_MS = 60 * 60_000
const DUE_SOON_WINDOW_MS = 2 * HOUR_MS
const DAY_MS = 24 * HOUR_MS
const TIME_SLOT_SENTINEL = '\uE000'

type IntentPolarity = 'affirmative' | 'negated' | 'cleanup'
type IntentPeriodSlot = 'morning' | 'noon' | 'afternoon' | 'evening'
type DirectionalComplement = '上去' | '下来' | '出去' | '回来' | '进去' | '出来' | '过去' | '过来'

interface ParsedProspectiveIntent {
  readonly fingerprint: string
  readonly daySlot?: string
  readonly periodSlot?: IntentPeriodSlot
  readonly clockSlot?: string
  readonly polarity: IntentPolarity
  readonly dirSlot?: DirectionalComplement
  readonly coreStem: string
}

const DIRECTIONAL_COMPLEMENTS: readonly DirectionalComplement[] = [
  '上去', '下来', '出去', '回来', '进去', '出来', '过去', '过来',
]

const COMPOUND_DAY_PERIOD_TOKENS: readonly {
  readonly token: string
  readonly day: string
  readonly period: IntentPeriodSlot
}[] = [
  { token: '今晚', day: 'rel:0', period: 'evening' },
  { token: '今早', day: 'rel:0', period: 'morning' },
  { token: '今晨', day: 'rel:0', period: 'morning' },
  { token: '明晚', day: 'rel:1', period: 'evening' },
  { token: '明早', day: 'rel:1', period: 'morning' },
  { token: '明晨', day: 'rel:1', period: 'morning' },
]

const WEEKDAY_TOKEN_TO_KEY: Readonly<Record<string, string>> = {
  一: '1', 二: '2', 三: '3', 四: '4', 五: '5', 六: '6', 日: '7', 天: '7',
  '1': '1', '2': '2', '3': '3', '4': '4', '5': '5', '6': '6', '7': '7',
}

const RELATIVE_DAY_TOKENS: readonly { readonly token: string; readonly day: string }[] = [
  { token: '大后天', day: 'rel:3' },
  { token: '后天', day: 'rel:2' },
  { token: '明天', day: 'rel:1' },
  { token: '明日', day: 'rel:1' },
  { token: '今天', day: 'rel:0' },
  { token: '今日', day: 'rel:0' },
]

const PERIOD_TOKENS: readonly { readonly token: string; readonly period: IntentPeriodSlot }[] = [
  { token: '下班后', period: 'afternoon' }, { token: '下班前', period: 'afternoon' },
  { token: '睡觉前', period: 'evening' }, { token: '晚饭后', period: 'evening' }, { token: '晚饭前', period: 'evening' },
  { token: '午饭后', period: 'noon' }, { token: '午饭前', period: 'noon' }, { token: '午休后', period: 'noon' },
  { token: '睡前', period: 'evening' }, { token: '早上', period: 'morning' }, { token: '早晨', period: 'morning' },
  { token: '清晨', period: 'morning' }, { token: '上午', period: 'morning' }, { token: '凌晨', period: 'morning' },
  { token: '早饭', period: 'morning' }, { token: '早班', period: 'morning' }, { token: '中午', period: 'noon' },
  { token: '正午', period: 'noon' }, { token: '午饭', period: 'noon' }, { token: '午休', period: 'noon' },
  { token: '午间', period: 'noon' }, { token: '下午', period: 'afternoon' }, { token: '午后', period: 'afternoon' },
  { token: '下班', period: 'afternoon' }, { token: '傍晚', period: 'afternoon' }, { token: '晚上', period: 'evening' },
  { token: '晚间', period: 'evening' }, { token: '晚饭', period: 'evening' }, { token: '夜里', period: 'evening' },
  { token: '夜晚', period: 'evening' }, { token: '深夜', period: 'evening' }, { token: '半夜', period: 'evening' },
  { token: '午夜', period: 'evening' },
]

const POSITIVE_REMINDER_MODALS = [
  '请记得提醒我', '记得提醒我', '别忘了提醒我', '不要忘了提醒我', '请提醒我', '麻烦提醒我',
  '提醒我要', '提醒我去', '提醒我把', '提醒我', '千万别忘了', '千万别忘',
  '别忘了要去', '别忘了要', '别忘了去', '别忘了把', '别忘了', '不要忘了', '不要忘记', '别忘记',
  '我答应过你', '我答应你', '答应过你', '答应你', '我答应',
  '我向你保证', '我保证会', '我保证', '我们约定好', '我们约定', '咱们约定', '约定好',
  '请记得', '记得要去', '记得要把', '记得要', '记得去', '记得把', '记得帮我', '记得',
  '麻烦帮我', '请帮我', '帮我把', '帮我去', '帮我',
  '一定要把', '一定要去', '一定要', '一定记得', '务必把', '务必',
  '我会记得', '我会把', '我会去', '我会', '我要把', '我要去', '我要',
] as const

const LEADING_EXECUTION_PREPOSITIONS = [
  '我已经把', '我已经', '已经把', '已经', '我已把', '我已', '刚刚把', '刚把', '先把', '再把', '我把', '把', '去',
] as const

const LEADING_MANNER_ADVERBS = ['早点', '晚点', '快点', '慢点', '尽快', '早些', '晚些', '快些'] as const

const NEGATED_MODAL_PREFIXES = ['千万不要', '千万别', '不要', '不用', '不必', '别'] as const
const LIFECYCLE_NEGATED_VERBS = ['取消', '停止', '暂停', '放弃', '推迟'] as const
const CLEANUP_VERBS = ['删除', '删掉', '清理', '清空', '卸载'] as const

const COMPLETION_PARTICLES = [
  '处理完成了', '处理好了', '处理完了', '处理完成', '处理好', '处理完',
  '完成了', '搞定了', '搞定啦', '弄好了', '做好了', '办好了', '完毕了', '结束了',
  '搞定', '完成', '完毕', '好了', '好啦', '完了', '掉了', '过了', '了', '啦',
] as const

const MODAL_TAIL_PARTICLES = ['吧', '呀', '啊', '哦', '呢', '哈', '嘛'] as const

const QUANTIFIER_GUARD_CHARS: ReadonlySet<string> = new Set([
  '早', '晚', '快', '慢', '多', '少', '好', '差', '大', '小', '轻', '重',
  '稍', '微', '更', '再', '买', '吃', '喝', '看', '睡', '拿', '带', '加', '留',
])

const HAN_DIGIT_VALUE: Readonly<Record<string, number>> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
}

const LEADING_EN_REMINDER_RE = new RegExp(
  '^(?:please|'
  + "don'?t\\s+forget(?:\\s+to)?|do\\s+not\\s+forget(?:\\s+to)?|"
  + 'remember(?:\\s+to)?|remind\\s+me(?:\\s+to)?|'
  + 'make\\s+sure(?:\\s+to)?|be\\s+sure\\s+to|help\\s+me(?:\\s+to)?|'
  + 'i\\s+promise(?:\\s+you)?(?:\\s+to)?|we\\s+(?:promised|agreed)(?:\\s+to)?|'
  + "i(?:'ll|\\s+will|\\s+am\\s+going\\s+to|'m\\s+going\\s+to|\\s+gonna|\\s+need\\s+to|\\s+have\\s+to)|"
  + "we(?:'ll|\\s+will))\\b[\\s,:-]*",
  'iu',
)

const LEADING_EN_DOUBLE_NEG_RE = /^(?:do\s+not|don'?t|never)\s+(?:cancel|stop|pause|abort|postpone)\b[\s,:-]*/iu
const LEADING_EN_NEG_MODAL_RE = /^(?:do\s+not|don'?t|never|not(?:\s+to)?)\b[\s,:-]*/iu
const LEADING_EN_IMPERATIVE_CANCEL_RE = /^(?:cancel|stop|pause|abort|postpone)\b[\s,:-]*/iu
const LEADING_EN_IMPERATIVE_CLEANUP_RE = /^(?:delete|remove|clean\s+up|cleanup|uninstall|purge)\b/iu

const NON_CLOCK_ADVERB_COMPLEMENTS =
  '(?:重要|感谢|清楚|满意|方便|认真|紧张|担心|开心|难过|高兴|不错|合适|合理|必要|关键|明显|危险|珍贵|罕见|难得|可惜|遗憾|抱歉|顺利|安全|稳定|准确|可靠|精彩|漂亮|优秀|厉害|聪明|努力|仔细|安静|干净|舒服|热情|友好|专业)'
const NON_CLOCK_UNIT_LOOKAHEAD =
  '(?![\\d一二三四五六七八九十个位名件本辆张杯块元角毛万亿千百秒分小时天周月日号米公里公斤斤克升度平米倍成年])'
const CLOCK_MINUTE_SUFFIX_SRC = `(半|一刻|三刻|(?:十分(?!钟|${NON_CLOCK_ADVERB_COMPLEMENTS})|(?!十分)[零〇一二三四五六七八九十两\\d]{1,3}分(?!钟))|`
  + `(?:[0-5]\\d|[零〇][一二三四五六七八九]|[一二三四五]?十[一二三四五六七八九]?)${NON_CLOCK_UNIT_LOOKAHEAD}|整|钟)`
const SHORT_PERIOD_BEFORE_CLOCK_RE = new RegExp(
  `(早|晚)(?=(?:[零〇二三四五六七八九十两2-9]\\d?|(?:1\\d|0\\d)|1)点|一点${CLOCK_MINUTE_SUFFIX_SRC})`,
  'u',
)
const SPOKEN_CLOCK_SCAN_RE = new RegExp(
  `([零〇一二三四五六七八九十两\\d]{1,3})点${CLOCK_MINUTE_SUFFIX_SRC}?(?![点儿])`,
  'gu',
)

function stripDateSuffix(text: string): string {
  return text.replaceAll(/[（(]约定日期[：:]\s*\d{4}-\d{2}-\d{2}[）)]/gu, '').trim()
}

function extractInlineTargetDate(text: string): string | undefined {
  return /[（(]约定日期[：:]\s*(\d{4}-\d{2}-\d{2})[）)]/u.exec(text)?.[1]
}

function normalizeFingerprint(text: string): string {
  return stripDateSuffix(collapseWhitespace(text))
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replaceAll(/[\p{P}\p{S}\s]+/gu, '')
}

function parseChineseOrArabicNumber(token: string): number | undefined {
  if (/^\d{1,2}$/u.test(token)) return Number(token)
  let clean = token
  if (clean.startsWith('零') || clean.startsWith('〇')) clean = clean.slice(1)
  if (!clean) return 0
  if (clean === '十') return 10
  const tenIdx = clean.indexOf('十')
  if (tenIdx >= 0) {
    const tens = tenIdx === 0 ? 1 : HAN_DIGIT_VALUE[clean.slice(0, tenIdx)]
    const onesPart = clean.slice(tenIdx + 1)
    const ones = onesPart.length === 0 ? 0 : HAN_DIGIT_VALUE[onesPart]
    if (tens === undefined || ones === undefined) return undefined
    return tens * 10 + ones
  }
  if (clean.length === 1) return HAN_DIGIT_VALUE[clean]
  return undefined
}

function formatNormalizedClock(rawHour: number, rawMinute: number, period?: IntentPeriodSlot): string | undefined {
  if (rawHour < 0 || rawHour > 24 || rawMinute < 0 || rawMinute > 59) return undefined
  if (rawHour === 24 && rawMinute > 0) return undefined
  let hour = rawHour === 24 ? 0 : rawHour
  if ((period === 'afternoon' || period === 'evening') && hour >= 1 && hour <= 11) {
    hour += 12
  } else if (period === 'noon' && hour >= 1 && hour <= 3) {
    hour += 12
  } else if (period === 'morning' && hour === 12) {
    hour = 0
  }
  return `${String(hour).padStart(2, '0')}:${String(rawMinute).padStart(2, '0')}`
}

function replaceSliceWithSentinel(source: string, start: number, length: number): string {
  return `${source.slice(0, start)} ${TIME_SLOT_SENTINEL} ${source.slice(start + length)}`
}

function previousNonSpaceChar(source: string, index: number): string | undefined {
  for (let pos = index - 1; pos >= 0; pos -= 1) {
    const ch = source[pos]
    if (ch !== undefined && !/\s/u.test(ch)) return ch
  }
  return undefined
}

function stripLeadingEnglishReminders(input: string): string {
  let current = collapseWhitespace(input)
  for (let round = 0; round < 4; round += 1) {
    const match = LEADING_EN_REMINDER_RE.exec(current)
    if (match === null) break
    const next = current.slice(match[0].length).trim()
    if (next.length < 2) break
    current = next
  }
  return current
}

function extractTimeSlotsAndStrip(
  rawText: string,
): {
  readonly rest: string
  readonly daySlot?: string
  readonly periodSlot?: IntentPeriodSlot
  readonly clockSlot?: string
} {
  const inlineDate = extractInlineTargetDate(rawText)
  let working = stripLeadingEnglishReminders(
    collapseWhitespace(stripDateSuffix(rawText)).normalize('NFKC').toLocaleLowerCase(),
  )
  let daySlot: string | undefined = inlineDate === undefined ? undefined : `date:${inlineDate}`
  let periodSlot: IntentPeriodSlot | undefined

  const ymdMatch = /(?<!\d)(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/u.exec(working)
  if (ymdMatch?.[1] !== undefined && ymdMatch[2] !== undefined && ymdMatch[3] !== undefined) {
    const month = Number(ymdMatch[2])
    const day = Number(ymdMatch[3])
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      daySlot = `date:${ymdMatch[1]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
      working = replaceSliceWithSentinel(working, ymdMatch.index, ymdMatch[0].length)
    }
  }

  const mdMatch = /(?<!\d)([一二三四五六七八九十\d]{1,3})月([一二三四五六七八九十\d]{1,3})[日号]/u.exec(working)
  if (mdMatch?.[1] !== undefined && mdMatch[2] !== undefined) {
    const month = parseChineseOrArabicNumber(mdMatch[1])
    const day = parseChineseOrArabicNumber(mdMatch[2])
    if (month !== undefined && month >= 1 && month <= 12 && day !== undefined && day >= 1 && day <= 31) {
      daySlot ??= `md:${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
      working = replaceSliceWithSentinel(working, mdMatch.index, mdMatch[0].length)
    }
  }

  let colonClock: { readonly hour: number; readonly minute: number } | undefined
  const colonMatch = /(?<!\d)([01]?\d|2[0-4]):([0-5]\d)(?!\d)/u.exec(working)
  if (colonMatch?.[1] !== undefined && colonMatch[2] !== undefined) {
    const rawH = Number(colonMatch[1])
    const rawM = Number(colonMatch[2])
    if (rawH < 24 || rawM === 0) {
      colonClock = { hour: rawH, minute: rawM }
      working = replaceSliceWithSentinel(working, colonMatch.index, colonMatch[0].length)
    }
  }

  for (const compound of COMPOUND_DAY_PERIOD_TOKENS) {
    const idx = working.indexOf(compound.token)
    if (idx >= 0) {
      daySlot ??= compound.day
      periodSlot ??= compound.period
      working = replaceSliceWithSentinel(working, idx, compound.token.length)
      break
    }
  }

  const weekdayMatch = /(?:(下|本|这)(?:周(?=(?:星期|礼拜)))?)?(?:周|星期|礼拜)([一二三四五六日天1-7])/u.exec(working)
  if (weekdayMatch?.[2] !== undefined) {
    const baseDay = WEEKDAY_TOKEN_TO_KEY[weekdayMatch[2]]
    if (baseDay !== undefined) {
      daySlot ??= weekdayMatch[1] === '下' ? `wk:next-${baseDay}` : `wk:${baseDay}`
      working = replaceSliceWithSentinel(working, weekdayMatch.index, weekdayMatch[0].length)
    }
  }

  for (const rel of RELATIVE_DAY_TOKENS) {
    const idx = working.indexOf(rel.token)
    if (idx >= 0) {
      daySlot ??= rel.day
      working = replaceSliceWithSentinel(working, idx, rel.token.length)
      break
    }
  }

  const tonightMatch = /\btonight(?:'s)?\b/iu.exec(working)
  if (tonightMatch !== null) {
    daySlot ??= 'rel:0'
    periodSlot ??= 'evening'
    working = replaceSliceWithSentinel(working, tonightMatch.index, tonightMatch[0].length)
  }
  const tomorrowMatch = /\btomorrow(?:'s)?\b/iu.exec(working)
  if (tomorrowMatch !== null) {
    daySlot ??= 'rel:1'
    working = replaceSliceWithSentinel(working, tomorrowMatch.index, tomorrowMatch[0].length)
  }
  const todayMatch = /\btoday(?:'s)?\b/iu.exec(working)
  if (todayMatch !== null) {
    daySlot ??= 'rel:0'
    working = replaceSliceWithSentinel(working, todayMatch.index, todayMatch[0].length)
  }

  // Step 3: Match multi-character Chinese/English period tokens BEFORE single-character `早/晚(?=钟点)`.
  for (const item of PERIOD_TOKENS) {
    const idx = working.indexOf(item.token)
    if (idx >= 0) {
      periodSlot ??= item.period
      working = replaceSliceWithSentinel(working, idx, item.token.length)
      break
    }
  }
  const enPeriodMatch = /\b(?:this\s+|in\s+the\s+)?(morning|noon|afternoon|evening)\b/iu.exec(working)
  if (enPeriodMatch?.[1] !== undefined) {
    const loweredEn = enPeriodMatch[1].toLowerCase()
    if (loweredEn === 'morning' || loweredEn === 'noon' || loweredEn === 'afternoon' || loweredEn === 'evening') {
      periodSlot ??= loweredEn
      working = replaceSliceWithSentinel(working, enPeriodMatch.index, enPeriodMatch[0].length)
    }
  }

  if (periodSlot === undefined) {
    const shortPeriod = SHORT_PERIOD_BEFORE_CLOCK_RE.exec(working)
    if (shortPeriod?.[1] !== undefined) {
      periodSlot = shortPeriod[1] === '早' ? 'morning' : 'evening'
      working = replaceSliceWithSentinel(working, shortPeriod.index, 1)
    }
  }

  let clockSlot = colonClock === undefined
    ? undefined
    : formatNormalizedClock(colonClock.hour, colonClock.minute, periodSlot)

  SPOKEN_CLOCK_SCAN_RE.lastIndex = 0
  for (let match = SPOKEN_CLOCK_SCAN_RE.exec(working); match !== null; match = SPOKEN_CLOCK_SCAN_RE.exec(working)) {
    const hourToken = match[1]
    if (hourToken === undefined) continue
    const minToken = match[2]
    const prevChar = previousNonSpaceChar(working, match.index)
    if (hourToken === '一' && minToken === undefined && prevChar !== TIME_SLOT_SENTINEL) {
      continue
    }
    if (minToken === undefined && prevChar !== undefined && QUANTIFIER_GUARD_CHARS.has(prevChar)) {
      continue
    }
    const parsedHour = parseChineseOrArabicNumber(hourToken)
    let parsedMinute: number | undefined = 0
    if (minToken === '半') parsedMinute = 30
    else if (minToken === '一刻') parsedMinute = 15
    else if (minToken === '三刻') parsedMinute = 45
    else if (minToken === '整' || minToken === '钟') parsedMinute = 0
    else if (minToken !== undefined && minToken.length > 0) {
      parsedMinute = parseChineseOrArabicNumber(minToken.replace(/分$/u, ''))
    }
    const formatted = parsedHour !== undefined && parsedMinute !== undefined
      ? formatNormalizedClock(parsedHour, parsedMinute, periodSlot)
      : undefined
    if (formatted !== undefined) {
      clockSlot ??= formatted
      working = replaceSliceWithSentinel(working, match.index, match[0].length)
      break
    }
  }

  const cleanedRest = collapseWhitespace(working.replaceAll(TIME_SLOT_SENTINEL, ' '))
  return {
    rest: cleanedRest,
    ...pickDefined({ daySlot, periodSlot, clockSlot }),
  }
}

function stripLeadingList(input: string, prefixes: readonly string[], minRemaining: number): string {
  let out = input
  for (let round = 0; round < 4; round += 1) {
    let matched = false
    for (const prefix of prefixes) {
      if (out.startsWith(prefix) && out.length - prefix.length >= minRemaining) {
        out = out.slice(prefix.length)
        matched = true
        break
      }
    }
    if (!matched) break
  }
  return out
}

function stripTrailingModalAndCompletion(input: string): string {
  let clause = input
  for (let round = 0; round < 3; round += 1) {
    let changed = false
    for (const tail of MODAL_TAIL_PARTICLES) {
      if (clause.endsWith(tail) && clause.length - tail.length >= 2) {
        clause = clause.slice(0, -tail.length)
        changed = true
        break
      }
    }
    for (const comp of COMPLETION_PARTICLES) {
      if (clause.endsWith(comp) && clause.length - comp.length >= 2) {
        clause = clause.slice(0, -comp.length)
        changed = true
        break
      }
    }
    if (!changed) break
  }
  return clause
}

function normalizeSendVerb(stem: string): string {
  if (/^发送[\u4e00-\u9fff]{2,}$/u.test(stem)) return `发${stem.slice(2)}`
  if (/^[\u4e00-\u9fff]{2,}发送$/u.test(stem)) return `${stem.slice(0, -2)}发`
  return stem
}

function resolveEnglishSentenceInitialPolarity(
  spacedClause: string,
): { readonly polarity: IntentPolarity; readonly rest: string } {
  const cleaned = stripLeadingEnglishReminders(spacedClause)
  const doubleNeg = LEADING_EN_DOUBLE_NEG_RE.exec(cleaned)
  if (doubleNeg !== null) {
    const after = cleaned.slice(doubleNeg[0].length).trim()
    if (after.length >= 2) return { polarity: 'affirmative', rest: after }
  }
  const negModal = LEADING_EN_NEG_MODAL_RE.exec(cleaned)
  if (negModal !== null) {
    const after = cleaned.slice(negModal[0].length).trim()
    if (after.length >= 2) return { polarity: 'negated', rest: after }
  }
  const cancelVerb = LEADING_EN_IMPERATIVE_CANCEL_RE.exec(cleaned)
  if (cancelVerb !== null) {
    const after = cleaned.slice(cancelVerb[0].length).trim()
    if (after.length >= 2) return { polarity: 'negated', rest: after }
  }
  const cleanupVerb = LEADING_EN_IMPERATIVE_CLEANUP_RE.exec(cleaned)
  if (cleanupVerb !== null && cleaned.trim().length > cleanupVerb[0].length + 1) {
    return { polarity: 'cleanup', rest: cleaned }
  }
  return { polarity: 'affirmative', rest: cleaned }
}

function resolveChinesePolarityAndStrip(
  initialClause: string,
  initialPolarity: IntentPolarity,
): { readonly polarity: IntentPolarity; readonly clause: string } {
  let clause = stripLeadingList(initialClause, POSITIVE_REMINDER_MODALS, 2)
  let polarity = initialPolarity

  if (polarity === 'affirmative') {
    for (const negModal of NEGATED_MODAL_PREFIXES) {
      if (clause.startsWith(negModal) && clause.length - negModal.length >= 2) {
        const afterNeg = clause.slice(negModal.length)
        const leadingCancel = LIFECYCLE_NEGATED_VERBS.find(
          verb => afterNeg.startsWith(verb) && afterNeg.length - verb.length >= 2,
        )
        if (leadingCancel !== undefined) {
          // Double negation (e.g. `别取消会议` / `不要暂停发布`) resolves to affirmative and strips both tokens.
          polarity = 'affirmative'
          clause = afterNeg.slice(leadingCancel.length)
          return { polarity, clause }
        }
        const trimmedBa = stripTrailingModalAndCompletion(afterNeg)
        const trailingBaCancel = trimmedBa.startsWith('把')
          ? LIFECYCLE_NEGATED_VERBS.find(
            verb => trimmedBa.endsWith(verb) && trimmedBa.length - 1 - verb.length >= 2,
          )
          : undefined
        if (trailingBaCancel !== undefined) {
          polarity = 'affirmative'
          clause = trimmedBa.slice(1, -trailingBaCancel.length)
          return { polarity, clause }
        }
        polarity = 'negated'
        clause = afterNeg
        break
      }
    }
  }

  clause = stripLeadingList(clause, POSITIVE_REMINDER_MODALS, 2)
  clause = stripLeadingList(clause, LEADING_EXECUTION_PREPOSITIONS, 2)

  if (polarity === 'affirmative') {
    const leadingCancel = LIFECYCLE_NEGATED_VERBS.find(
      verb => clause.startsWith(verb) && clause.length - verb.length >= 2,
    )
    if (leadingCancel !== undefined) {
      polarity = 'negated'
      clause = clause.slice(leadingCancel.length)
    } else if (CLEANUP_VERBS.some(verb => clause.includes(verb))) {
      polarity = 'cleanup'
    }
  }

  if (clause.includes('删掉')) {
    clause = clause.replaceAll('删掉', '删除')
  }

  return { polarity, clause }
}

function parseProspectiveIntent(rawText: string): ParsedProspectiveIntent | undefined {
  const fingerprint = normalizeFingerprint(rawText)
  if (!fingerprint) return undefined

  // Execution order:
  // 1. Strip inline `(约定日期：YYYY-MM-DD)` suffix, NFKC-lowercase, strip leading English reminder modals,
  //    and extract/strip structured `daySlot`, `periodSlot`, and `clockSlot` tokens;
  // 2. Evaluate English sentence-initial reminder/polarity prefixes while word boundaries are intact;
  // 3. Compact punctuation/spaces, strip Chinese reminder modals, and apply the Chinese polarity gate;
  // 4. Normalize colloquial adverbial quantifiers (`早一点 -> 早点`), completion particles, and `dirSlot`.
  const timeExtracted = extractTimeSlotsAndStrip(rawText)
  const enResolved = resolveEnglishSentenceInitialPolarity(timeExtracted.rest)
  const enCleaned = enResolved.rest.replace(/^(?:the|a|an)\b\s+/iu, '')
  const compacted = enCleaned.replaceAll(/[\p{P}\p{S}\s]+/gu, '')

  const zhResolved = resolveChinesePolarityAndStrip(compacted, enResolved.polarity)
  let polarity = zhResolved.polarity
  let clause = stripLeadingList(zhResolved.clause, POSITIVE_REMINDER_MODALS, 2)
  clause = stripLeadingList(clause, LEADING_EXECUTION_PREPOSITIONS, 2)

  // Normalize adverbial `早一点/晚一点/快一点/慢一点/多一点/少一点` to `早点/晚点/...`, then strip leading manner adverbs.
  clause = clause.replaceAll(/([早晚快慢多少])一点(?![半刻分整钟])/gu, '$1点')
  clause = stripLeadingList(clause, LEADING_MANNER_ADVERBS, 2)

  for (const medial of ['已经', '一下'] as const) {
    if (clause.includes(medial) && clause.length - medial.length >= 2) {
      clause = clause.replaceAll(medial, '')
    }
  }

  clause = stripTrailingModalAndCompletion(clause)

  if (polarity === 'affirmative') {
    const trailingCancel = LIFECYCLE_NEGATED_VERBS.find(
      verb => clause.endsWith(verb) && clause.length - verb.length >= 2,
    )
    if (trailingCancel !== undefined) {
      polarity = 'negated'
      clause = clause.slice(0, -trailingCancel.length)
    }
  }

  let dirSlot: DirectionalComplement | undefined
  for (const dir of DIRECTIONAL_COMPLEMENTS) {
    if (clause.endsWith(dir) && clause.length > dir.length) {
      dirSlot = dir
      if (clause.length - dir.length >= 2) {
        clause = stripTrailingModalAndCompletion(clause.slice(0, -dir.length))
      }
      break
    }
  }

  let coreStem = stripLeadingList(clause, LEADING_EXECUTION_PREPOSITIONS, 2)
  if (!coreStem.startsWith('了') && !coreStem.startsWith('明了') && !coreStem.startsWith('知了') && !coreStem.startsWith('了解')) {
    const aspect = /^([\u4e00-\u9fff]{1,2})了([\u4e00-\u9fff]{2,})$/u.exec(coreStem)
    if (aspect?.[1] !== undefined && aspect[2] !== undefined) {
      coreStem = `${aspect[1]}${aspect[2]}`
    }
  }
  coreStem = normalizeSendVerb(coreStem)

  return {
    fingerprint,
    ...pickDefined({
      daySlot: timeExtracted.daySlot,
      periodSlot: timeExtracted.periodSlot,
      clockSlot: timeExtracted.clockSlot,
      dirSlot,
    }),
    polarity,
    coreStem,
  }
}

function hasConflictingSlot<T extends string>(left: T | undefined, right: T | undefined): boolean {
  return left !== undefined && right !== undefined && left !== right
}

function hasConflictingDaySlot(left: string | undefined, right: string | undefined): boolean {
  if (left === undefined || right === undefined || left === right) return false
  if (left.startsWith('date:') && right.startsWith('md:')) {
    return left.slice(-5) !== right.slice(3)
  }
  if (left.startsWith('md:') && right.startsWith('date:')) {
    return left.slice(3) !== right.slice(-5)
  }
  return true
}

function isVerbObjectInversion(stemA: string, stemB: string): boolean {
  if (stemA.length !== stemB.length || stemA.length < 3) return false
  if (!/^[\u4e00-\u9fff]+$/u.test(stemA) || !/^[\u4e00-\u9fff]+$/u.test(stemB)) return false
  for (const verbLen of [1, 2] as const) {
    if (stemA.length - verbLen < 2) continue
    if (stemA.slice(verbLen) + stemA.slice(0, verbLen) === stemB) return true
    if (stemB.slice(verbLen) + stemB.slice(0, verbLen) === stemA) return true
  }
  return false
}

/**
 * Evaluate whether two prospective commitment texts refer to the same underlying intent
 * using a 4-gate structured pipeline:
 * 1. Explicit time-slot conflict check (`daySlot`, `periodSlot`, 24h `clockSlot`);
 * 2. Polarity / lifecycle opposition check (`affirmative` vs `negated` vs `cleanup`);
 * 3. Directional-complement conflict check (`上去`≠`下来`, `出去`≠`回来`, `进去`≠`出来`, `过去`≠`过来`);
 * 4. Strict core stem equality or 1–2 character Chinese verb-object inversion.
 */
export function isNearDuplicateIntent(aText: string, bText: string): boolean {
  const parsedA = parseProspectiveIntent(aText)
  const parsedB = parseProspectiveIntent(bText)
  if (parsedA === undefined || parsedB === undefined) return false

  // Gate 1: Explicit time-slot conflict check (single-side missing is allowed; matching 24h clocks override period labels).
  const bothHaveClock = parsedA.clockSlot !== undefined && parsedB.clockSlot !== undefined
  if (
    hasConflictingDaySlot(parsedA.daySlot, parsedB.daySlot)
    || hasConflictingSlot(parsedA.clockSlot, parsedB.clockSlot)
    || (!bothHaveClock && hasConflictingSlot(parsedA.periodSlot, parsedB.periodSlot))
  ) {
    return false
  }

  // Gate 2: Polarity & lifecycle opposition check.
  if (parsedA.polarity !== parsedB.polarity) return false

  // Gate 3: Directional-complement conflict check (both defined & unequal -> false).
  if (hasConflictingSlot(parsedA.dirSlot, parsedB.dirSlot)) return false

  if (parsedA.fingerprint.length >= 2 && parsedA.fingerprint === parsedB.fingerprint) return true

  // Gate 4: Strict non-trivial stem equality or 1–2 character Chinese verb-object inversion.
  if (
    parsedA.coreStem.length < 2
    || parsedB.coreStem.length < 2
    || /^\d+$/u.test(parsedA.coreStem)
    || /^\d+$/u.test(parsedB.coreStem)
  ) {
    return false
  }
  if (parsedA.coreStem === parsedB.coreStem) return true
  return isVerbObjectInversion(parsedA.coreStem, parsedB.coreStem)
}

function localDayOf(epochMs: number): string {
  const d = new Date(epochMs)
  return `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function classifyCueAndPriority(
  source: ProspectiveIntentSource,
  dueAt: number | undefined,
  targetDate: string | undefined,
  nowMs: number,
): { readonly triggerCue: ProspectiveTriggerCue; readonly priority: number } {
  const sourceWeight = source === 'pet-todo' ? 3 : source === 'companion-promise' ? 2 : 1
  const nowDate = new Date(nowMs)
  const endTodayMs = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
    23,
    59,
    59,
    999,
  ).getTime()
  if (dueAt !== undefined && Number.isFinite(dueAt) && dueAt > 0) {
    if (dueAt <= nowMs) {
      return { triggerCue: 'overdue', priority: 100 + sourceWeight }
    }
    if (dueAt - nowMs <= DUE_SOON_WINDOW_MS) {
      return { triggerCue: 'due-soon', priority: 85 + sourceWeight }
    }
    if (dueAt <= endTodayMs) {
      return { triggerCue: 'time-window', priority: 65 + sourceWeight }
    }
    if (dueAt <= endTodayMs + DAY_MS) {
      return { triggerCue: 'tomorrow', priority: 52 + sourceWeight }
    }
    return { triggerCue: 'idle-gentle', priority: 40 + sourceWeight }
  }
  if (targetDate !== undefined && /^\d{4}-\d{2}-\d{2}$/u.test(targetDate)) {
    const today = localDayOf(nowMs)
    const tomorrow = localDayOf(endTodayMs + 1_000)
    if (targetDate < today) {
      return { triggerCue: 'overdue', priority: 90 + sourceWeight }
    }
    if (targetDate === today) {
      return { triggerCue: 'time-window', priority: 70 + sourceWeight }
    }
    if (targetDate === tomorrow) {
      return { triggerCue: 'tomorrow', priority: 55 + sourceWeight }
    }
    return { triggerCue: 'idle-gentle', priority: 45 + sourceWeight }
  }
  return {
    triggerCue: source === 'memory-promise' ? 'return-greeting' : 'idle-gentle',
    priority: 30 + sourceWeight,
  }
}

/**
 * Unify and deduplicate prospective commitments across `pet` todos, `companion` promises,
 * and `memory` promises with deterministic trigger cues and one-shot retirement filtering.
 * @param input - Collected prospective slices from all available islands.
 * @returns Deduplicated, priority-sorted bounded prospective intent items.
 */
export function buildUnifiedProspectiveIntents(
  input: ProspectiveIntentInput,
): readonly ProspectiveIntentItem[] {
  const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now()
  const maxItems = Math.max(1, Math.min(10, Math.trunc(input.maxItems ?? 5)))
  const retired = input.retiredIntentIds

  const rawCandidates: ProspectiveIntentItem[] = []
  const pushCandidate = (
    source: ProspectiveIntentSource,
    idPrefix: string,
    idx: number,
    explicitId: string | undefined,
    cleanText: string,
    dueAt?: number,
    targetDate?: string,
  ): void => {
    if (cleanText.length < 2) return
    const id = explicitId?.trim()
      ? `${idPrefix}:${explicitId.trim()}`
      : `${idPrefix}:${normalizeFingerprint(cleanText) || String(idx)}`
    if (retired?.has(id)) return
    const { triggerCue, priority } = classifyCueAndPriority(source, dueAt, targetDate, nowMs)
    rawCandidates.push({
      id,
      source,
      text: cleanText,
      ...pickDefined({ dueAt, targetDate }),
      triggerCue,
      priority,
    })
  }

  for (const [idx, todo] of (input.petTodos ?? []).entries()) {
    const cleanText = collapseWhitespace(todo.text).slice(0, 72)
    const dueAt = todo.dueAt !== null && Number.isFinite(todo.dueAt) && todo.dueAt > 0 ? todo.dueAt : undefined
    pushCandidate('pet-todo', 'todo', idx, todo.id, cleanText, dueAt, dueAt === undefined ? undefined : localDayOf(dueAt))
  }

  for (const [idx, entry] of (input.companionPromises ?? []).entries()) {
    const rawText = typeof entry === 'string' ? entry : entry.text
    const cleanText = stripDateSuffix(collapseWhitespace(rawText)).slice(0, 72)
    const explicitId = typeof entry === 'string' ? undefined : entry.id
    const dueAt = typeof entry === 'string'
      ? undefined
      : (entry.dueAt !== undefined && Number.isFinite(entry.dueAt) && entry.dueAt > 0 ? entry.dueAt : undefined)
    const targetDate = (typeof entry === 'string' ? undefined : entry.targetDate?.trim())
      || extractInlineTargetDate(rawText)
      || (dueAt !== undefined ? localDayOf(dueAt) : undefined)
    pushCandidate('companion-promise', 'promise', idx, explicitId, cleanText, dueAt, targetDate)
  }

  for (const [idx, entry] of (input.memoryPromises ?? []).entries()) {
    const rawText = typeof entry === 'string' ? entry : entry.text
    const cleanText = stripDateSuffix(collapseWhitespace(rawText)).slice(0, 72)
    const explicitId = typeof entry === 'string' ? undefined : entry.id
    pushCandidate('memory-promise', 'mem', idx, explicitId, cleanText, undefined, extractInlineTargetDate(rawText))
  }

  rawCandidates.sort((a, b) =>
    b.priority - a.priority
    || (a.dueAt ?? Number.MAX_SAFE_INTEGER) - (b.dueAt ?? Number.MAX_SAFE_INTEGER)
    || a.id.localeCompare(b.id),
  )

  const deduped: ProspectiveIntentItem[] = []
  for (const candidate of rawCandidates) {
    if (deduped.some(existing => isNearDuplicateIntent(existing.text, candidate.text))) {
      continue
    }
    deduped.push(candidate)
    if (deduped.length >= maxItems) break
  }

  return deduped
}

const CUE_LABEL: Readonly<Record<ProspectiveTriggerCue, string>> = {
  overdue: '已临近/到期',
  'due-soon': '2小时内到期',
  'time-window': '今日待办/约定',
  tomorrow: '明日待办/约定',
  'return-greeting': '重逢可轻提',
  'idle-gentle': '空闲可温和跟进',
}

/**
 * Format top unified prospective intents into a compact Chinese prompt grounding snippet.
 * @param intents - Unified prospective intent list.
 * @param maxItems - Maximum items included (default `2`).
 * @returns Compact prompt note, or `undefined` when empty.
 */
export function formatProspectiveIntentNote(
  intents: readonly ProspectiveIntentItem[],
  maxItems = 2,
): string | undefined {
  if (intents.length === 0 || maxItems <= 0) return undefined
  const parts = intents.slice(0, maxItems).map((item) => {
    const dateTag = item.targetDate ? `，日期:${item.targetDate}` : ''
    return `${item.text}（${CUE_LABEL[item.triggerCue]}${dateTag}）`
  })
  return `统一前瞻约定/待办（已跨源去重）:${parts.join('；')}`
}
