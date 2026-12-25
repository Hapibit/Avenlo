/**
 * 电脑桌面 Honeycomb 主对话与桌宠自由聊的显式主人承诺纯函数提取叶模块。
 * 零宿主/Node 依赖，保持严格客户端安全与 UTF-16 代理对安全裁剪。
 */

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

/** 常见密钥、令牌、JWT、私钥块与中英文凭据赋值检测正则（与跨面脱敏共享同一规则）。 */
export const SECRET_CREDENTIAL_RE = new RegExp(
  [
    '\\bsk-[A-Za-z0-9_-]{8,}\\b',
    '|\\bgh[pousr]_[A-Za-z0-9_]{16,}\\b',
    '|\\bgithub_pat_[A-Za-z0-9_]{16,}\\b',
    '|\\bglpat-[A-Za-z0-9_-]{16,}\\b',
    '|\\bxox[baprs]-[A-Za-z0-9-]{10,}\\b',
    '|\\bAIza[0-9A-Za-z_-]{20,}\\b',
    '|\\bAKIA[0-9A-Z]{16}\\b',
    '|\\beyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}(?:\\.[A-Za-z0-9_-]+)?\\b',
    '|-----BEGIN\\s+[A-Z0-9\\s-]*PRIVATE\\s+KEY-----',
    '|\\bBearer\\s+[A-Za-z0-9._~+/=-]{6,}\\b',
    '|\\bapi[_-]?key\\b',
    '|(?:api[\\s_-]?key|access[\\s_-]?token|refresh[\\s_-]?token|secret[\\s_-]?key|password|passwd|passphrase|secret|token|密钥|密码|口令)\\s*(?:[:=：]|是|为|\\bis\\b)\\s*\\S+',
  ].join(''),
  'iu',
)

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

const PROMISE_TIME_ANCHOR = '(?:今天|今晚|今儿|明天|明早|明晨|明晚|后天|大后天|这周|本周|这礼拜|本礼拜|周末|下周|下礼拜|周一|周二|周三|周四|周五|周六|周日|周天|星期[一二三四五六日天]|礼拜[一二三四五六日天]|回头|下次|以后)(?:早上|上午|中午|下午|晚上|夜里)?'

const EXPLICIT_PROMISE_RE = new RegExp(
  [
    '我答应你?|(?<![他她它谁])答应你|答应你的|我保证|我发誓|我承诺|说好了|一言为定|拉钩(?:上吊)?',
    `|(?<!上)${PROMISE_TIME_ANCHOR}(?:我)?(?:一定|肯定)(?:会|要)?(?:陪|帮|带|去|给|做|看|买|办|联系|发|处理|写完|改完|写|改|把|在|早睡|按时|记得|完成|提交|整理|复查)`,
    `|我(?<!上)${PROMISE_TIME_ANCHOR}(?:一定|肯定|会|要|准备)?(?:把|去|给|在|完成|写完|改完|提交|整理|复查|买|办|联系|发|处理|早睡|按时|陪|帮|改|写)`,
    '|一定(?:会)?(?:陪你|帮你|带你|给你|记得|早睡|按时吃饭)',
    '|\\bi\\s+promise\\s+to\\s+\\S+',
    '|\\bi\\s+promise\\s+(?:i\\s+will|i[\'’]ll|we[\'’]ll)\\s+\\S+',
  ].join(''),
  'iu',
)

const CLAUSE_SPLIT_RE = /[，,；;。！!？?\r\n]+/u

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

function sliceCodePointsSafe(text: string, maxCodePoints: number): string {
  if (text.length <= maxCodePoints) return text
  const chars = Array.from(text)
  return chars.length <= maxCodePoints ? text : chars.slice(0, maxCodePoints).join('').trimEnd()
}

/**
 * 检测文本（含去除不可见控制字符并经 NFKC 归一化后的变体）是否包含 API 密钥、访问令牌、
 * 私钥块、JWT 或中英文凭据赋值。
 * @param text - 待检测文本。
 * @returns 命中敏感凭据模式时返回 `true`。
 */
export function looksLikeSecretCredential(text: string): boolean {
  if (typeof text !== 'string' || text.length === 0) return false
  if (SECRET_CREDENTIAL_RE.test(text)) return true
  const normalized = text.replace(INVISIBLE_CTRL_RE, '').normalize('NFKC')
  return normalized !== text && SECRET_CREDENTIAL_RE.test(normalized)
}

/**
 * 从主人对搭子的对话原文中提取明确承诺（中英文）。
 * 严格拦截问句、否定句、显式拒绝记录、凭据/密钥样文本、代码块/堆栈/多行代码或标记转储，
 * 以及少于 6 个有效字符的短碎句；命中时按 Unicode 码点安全裁剪至 280 字符内返回。
 * @param text - 主人原始对话文本。
 * @returns 规整后的承诺文本（`<= 280` 字符），未命中明确承诺或被安全门控拦截时返回 `null`。
 */
export function extractExplicitOwnerPromise(text: string): string | null {
  if (typeof text !== 'string' || text.length === 0) return null
  const stripped = text.replace(INVISIBLE_CTRL_RE, '').replace(NON_NEWLINE_CTRL_RE, ' ').trim()
  if (stripped.length === 0) return null
  if (looksLikeCodeOrMarkupDump(stripped)) return null
  const cleaned = stripped.replace(/\s+/gu, ' ').trim()
  if (cleaned.length === 0) return null
  const normalized = cleaned.normalize('NFKC')
  if (looksLikeSecretCredential(cleaned)) return null
  if (RETENTION_REFUSAL_RE.test(cleaned) || RETENTION_REFUSAL_RE.test(normalized)) return null
  if (QUESTION_RE.test(cleaned) || QUESTION_RE.test(normalized)) return null
  const clauses = stripped.split(CLAUSE_SPLIT_RE).map(c => c.replace(/\s+/gu, ' ').trim()).filter(c => c.length > 0)
  const hasNegatedClause = clauses.some(clause => NEGATION_RE.test(clause) || NEGATION_RE.test(clause.normalize('NFKC')))
  if (hasNegatedClause) {
    const matchedClause = clauses.find((clause) => {
      const normClause = clause.normalize('NFKC')
      if (NEGATION_RE.test(clause) || NEGATION_RE.test(normClause)) return false
      if ((normClause.match(/[\p{L}\p{N}]/gu) ?? []).length < MIN_PROMISE_MEANINGFUL_CHARS) return false
      return EXPLICIT_PROMISE_RE.test(clause) || EXPLICIT_PROMISE_RE.test(normClause)
    })
    return matchedClause === undefined ? null : sliceCodePointsSafe(matchedClause, MAX_PROMISE_CHARS)
  }
  const meaningfulCount = (normalized.match(/[\p{L}\p{N}]/gu) ?? []).length
  if (meaningfulCount < MIN_PROMISE_MEANINGFUL_CHARS) return null
  if (!EXPLICIT_PROMISE_RE.test(cleaned) && !EXPLICIT_PROMISE_RE.test(normalized)) return null
  return sliceCodePointsSafe(cleaned, MAX_PROMISE_CHARS)
}

const WEEKDAY_ISO_MAP: Readonly<Record<string, number>> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7,
}

const CN_DIGIT_MAP: Readonly<Record<string, number>> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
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
 * 纯函数推断主人承诺文本中的明确本地到期时间戳（Unix 毫秒）；未识别到明确日期锚点时返回 `0`。
 * 支持 `今晚`、`明早/明晨`、`明天/明日`、`后天`、`大后天`、`周末/(?:本|这)?(?:周|星期|礼拜)[一二三四五六日天]`、`下周[一二三四五六日天]`，
 * 并支持显式 `HH:MM` 或 `X点(半)?` 覆盖小时与分钟。
 * @param text - 主人承诺正文。
 * @param nowMs - 基准本地时间戳（Unix 毫秒）。
 * @returns 推断的本地到期 Unix 毫秒；无明确日期锚点时返回 `0`。
 */
export function inferPromiseDueAt(text: string, nowMs: number): number {
  if (typeof text !== 'string' || text.trim().length === 0 || !Number.isFinite(nowMs)) return 0
  const norm = text.replace(INVISIBLE_CTRL_RE, '').normalize('NFKC')
  const now = new Date(nowMs)
  if (!Number.isFinite(now.getTime())) return 0
  const makeLocal = (dayOffset: number, hour: number, minute: number): number =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, hour, minute, 0, 0).getTime()

  const explicitClock = parseExplicitClockOverride(norm)
  const resolveWithClock = (dayOffset: number, defaultHour: number, defaultMinute = 0): number => {
    const hour = explicitClock?.hour ?? defaultHour
    const minute = explicitClock?.minute ?? defaultMinute
    return makeLocal(dayOffset, hour, minute)
  }

  const nextWeekMatch = /下(?:周|星期|礼拜)(一(?!定)|[二三四五六日天])/u.exec(norm)
  if (nextWeekMatch?.[1] !== undefined) {
    const targetIso = WEEKDAY_ISO_MAP[nextWeekMatch[1]]
    if (targetIso !== undefined) {
      const currentIso = now.getDay() === 0 ? 7 : now.getDay()
      return resolveWithClock((7 - currentIso) + targetIso, 21)
    }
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

  const weekdayMatch = /(?<!上|下)(?:本|这)?(?:周|星期|礼拜)(一(?!定)|[二三四五六日天])/u.exec(norm)
  if (weekdayMatch?.[1] !== undefined) {
    const targetIso = WEEKDAY_ISO_MAP[weekdayMatch[1]]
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

  if (/(?<!上|下)(?:这|本)(?:周|礼拜|星期)/u.test(norm)) {
    const currentIso = now.getDay() === 0 ? 7 : now.getDay()
    return resolveWithClock(7 - currentIso, 21)
  }

  return 0
}
