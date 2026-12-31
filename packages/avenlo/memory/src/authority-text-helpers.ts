/** 原始消息证据规则复用的纯字符/词法/引语/假言/极性/技术锚点辅助函数（零依赖叶子模块）。 */

const URL_RE = /https?:\/\/[^\s"'`<>()（）[\]【】「」『』《》]+/gu
const INLINE_CODE_RE = /`([^`\n]*)`/gu
const SINGLE_QUOTE_WRAP_RE = /(?<![A-Za-z])'([^'\n]*)'(?![A-Za-z])/gu
const TECH_ANCHOR_TOKEN_RE = /(?:c\+\+|c#|f#|\.net|[a-z][a-z0-9_.+-]{1,}|\d+(?:\.\d+)?)/giu
const ASCII_CONTENT_TOKEN_RE = /[A-Za-z0-9_+#.-]+/gu
const HAN_RUN_GLOBAL_RE = /[\u4e00-\u9fff]+/gu

export const CODE_FENCE_RE = /```[\s\S]*?```/gu
export const MAJOR_SPLIT_RE = /[。；;\n]+/u
export const SENTENCE_SPLIT_RE = /[。；;\r\n]+|(?<!\.)\.(?=\s|$)/u
export const SNIPPET_SPLIT_RE = /[。；;!！\r\n]+|(?<=[?？])\s*/u
export const COMMA_SPLIT_RE = /[，,]+/u
export const LINE_SPLIT_RE = /\r?\n/u
export const WS_RUN_RE = /\s+/gu
export const ENGLISH_PROSE_TOKEN_RE = /[a-z0-9_+#.-]{3,}/gu

function isAsciiDigitCode(code: number): boolean {
  return code >= 48 && code <= 57
}

function isAsciiUpperCode(code: number): boolean {
  return code >= 65 && code <= 90
}

function isAsciiLowerCode(code: number): boolean {
  return code >= 97 && code <= 122
}

function isAsciiAlphaCode(code: number): boolean {
  return isAsciiUpperCode(code) || isAsciiLowerCode(code)
}

function isAsciiWordCode(code: number): boolean {
  return isAsciiDigitCode(code) || isAsciiAlphaCode(code) || code === 95
}

function isLowerIdentCode(code: number): boolean {
  return isAsciiDigitCode(code) || isAsciiLowerCode(code) || code === 95
}

function isShortTechEntityCharCode(code: number): boolean {
  return isAsciiWordCode(code) || code === 46 || code === 43 || code === 35 || code === 64 || code === 58 || code === 47 || code === 45
}

export function includesAny(text: string, phrases: readonly string[]): boolean {
  return phrases.some(phrase => text.includes(phrase))
}

export function hasAnyChar(text: string, chars: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (chars.includes(text[i] ?? '')) return true
  }
  return false
}

export function hasQuestionMark(text: string): boolean {
  return text.includes('?') || text.includes('？')
}

export function hasBoundedLowerWord(lowerText: string, word: string): boolean {
  let pos = 0
  while (pos <= lowerText.length - word.length) {
    const idx = lowerText.indexOf(word, pos)
    if (idx < 0) return false
    const before = idx > 0 ? lowerText.charCodeAt(idx - 1) : -1
    const afterIdx = idx + word.length
    const after = afterIdx < lowerText.length ? lowerText.charCodeAt(afterIdx) : -1
    if ((before === -1 || !isLowerIdentCode(before)) && (after === -1 || !isLowerIdentCode(after))) return true
    pos = idx + 1
  }
  return false
}

export function hasAnyBoundedLowerWord(lowerText: string, words: readonly string[]): boolean {
  return words.some(word => hasBoundedLowerWord(lowerText, word))
}

export function stripLeadingOnce(text: string, prefixes: readonly string[]): string {
  for (const prefix of prefixes) {
    if (text.startsWith(prefix)) return text.slice(prefix.length)
  }
  return text
}

export function stripLeadingChars(text: string, chars: string): string {
  let start = 0
  while (start < text.length && chars.includes(text[start] ?? '')) start += 1
  return start === 0 ? text : text.slice(start)
}

export function stripTrailingChars(text: string, chars: string): string {
  let end = text.length
  while (end > 0 && chars.includes(text[end - 1] ?? '')) end -= 1
  return end === text.length ? text : text.slice(0, end)
}

function replaceLongestLiterals(text: string, replacements: ReadonlyArray<readonly [string, string]>): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    let matched: readonly [string, string] | undefined
    for (const entry of replacements) {
      if (text.startsWith(entry[0], i)) {
        matched = entry
        break
      }
    }
    if (matched !== undefined) {
      out += matched[1]
      i += matched[0].length
    } else {
      out += text[i] ?? ''
      i += 1
    }
  }
  return out
}

export function removeLongestLiterals(text: string, phrases: readonly string[], replacement = ' '): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    let matchedLen = 0
    for (const phrase of phrases) {
      if (text.startsWith(phrase, i)) {
        matchedLen = phrase.length
        break
      }
    }
    if (matchedLen > 0) {
      out += replacement
      i += matchedLen
    } else {
      out += text[i] ?? ''
      i += 1
    }
  }
  return out
}

function removeBoundedLowerWords(text: string, words: readonly string[]): string {
  const hits: { start: number; end: number }[] = []
  for (const word of words) {
    let pos = 0
    while (pos <= text.length - word.length) {
      const idx = text.indexOf(word, pos)
      if (idx < 0) break
      const before = idx > 0 ? text.charCodeAt(idx - 1) : -1
      const afterIdx = idx + word.length
      const after = afterIdx < text.length ? text.charCodeAt(afterIdx) : -1
      if ((before === -1 || !isLowerIdentCode(before)) && (after === -1 || !isLowerIdentCode(after))) {
        if (!hits.some(hit => idx < hit.end && afterIdx > hit.start)) {
          hits.push({ start: idx, end: afterIdx })
          pos = afterIdx
          continue
        }
      }
      pos = idx + 1
    }
  }
  if (hits.length === 0) return text
  hits.sort((a, b) => a.start - b.start)
  let out = ''
  let cursor = 0
  for (const hit of hits) {
    out += `${text.slice(cursor, hit.start)} `
    cursor = hit.end
  }
  return out + text.slice(cursor)
}

const DENIED_WRITE_DIRECT_PHRASES = [
  '别记', '不要记', '不许记', '别保存', '不要保存',
  'do not remember', 'do not save', "don't remember", "don't save",
] as const
const DENIED_CANCEL_VERBS = ['取消', '撤销'] as const
const DENIED_CANCEL_MODS = ['刚才的', '本次', '这次', '此次'] as const
const DENIED_CANCEL_TARGETS = ['记忆', '保存', '记住', '记录'] as const
const DENIED_RECENT_TAILS = ['不要记', '别记', '忘了', '忘掉', '忘记', '删了', '删除'] as const

export function hasDeniedWritePhrase(text: string): boolean {
  const lower = text.toLowerCase()
  if (includesAny(lower, DENIED_WRITE_DIRECT_PHRASES)) return true
  for (const verb of DENIED_CANCEL_VERBS) {
    let pos = lower.indexOf(verb)
    while (pos >= 0) {
      const rest = stripLeadingOnce(lower.slice(pos + verb.length), DENIED_CANCEL_MODS)
      if (DENIED_CANCEL_TARGETS.some(target => rest.startsWith(target))) return true
      pos = lower.indexOf(verb, pos + 1)
    }
  }
  for (const marker of ['刚才', '刚刚'] as const) {
    let pos = lower.indexOf(marker)
    while (pos >= 0) {
      const rest = lower.slice(pos + marker.length)
      if (rest.startsWith('那句') || rest.startsWith('那条')) {
        const afterUnit = stripLeadingOnce(rest.slice(2), ['记忆'])
        if (DENIED_RECENT_TAILS.some(tail => afterUnit.startsWith(tail))) return true
      }
      pos = lower.indexOf(marker, pos + 1)
    }
  }
  return false
}

export function isDeniedWriteLine(rawLine: string): boolean {
  const line = stripTrailingChars(rawLine.trim(), '。.!！ \t\r\n')
  if (line.length === 0) return false
  if (line.startsWith('取消') || line.startsWith('撤销')) {
    const rest = line.slice(2)
    if (rest.length === 0 || rest === '吧') return true
    const afterMod = stripLeadingOnce(rest, ['本次', '这次', '此次'])
    if (afterMod !== rest && (afterMod.length === 0 || afterMod === '吧')) return true
  }
  const afterTime = stripLeadingOnce(line, ['刚才', '刚刚'])
  return afterTime === '记错了' || afterTime === '说错了' || afterTime === '记错了吧' || afterTime === '说错了吧'
}

function unwrapShortTechEntity(_full: string, inner: string): string {
  const trimmed = inner.trim()
  if (trimmed.length === 0 || trimmed.length > 40) return ' '
  const lower = trimmed.toLowerCase()
  if (lower.startsWith('http://') || lower.startsWith('https://')) return ' '
  for (let i = 0; i < trimmed.length; i += 1) {
    if (!isShortTechEntityCharCode(trimmed.charCodeAt(i))) return ' '
  }
  return ` ${trimmed} `
}

const QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['「', '」'], ['『', '』'], ['《', '》'], ['“', '”'], ['"', '"'], ['‘', '’'],
]

function unwrapQuotePair(text: string, open: string, close: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    if (text[i] !== open) {
      out += text[i] ?? ''
      i += 1
      continue
    }
    let j = i + 1
    let foundClose = -1
    let restartAt = -1
    while (j < text.length && text[j] !== '\n') {
      const ch = text[j]
      if (ch === close) {
        foundClose = j
        break
      }
      if (open !== close && ch === open) {
        restartAt = j
        break
      }
      j += 1
    }
    if (restartAt >= 0) {
      out += text.slice(i, restartAt)
      i = restartAt
    } else if (foundClose >= 0) {
      out += unwrapShortTechEntity('', text.slice(i + 1, foundClose))
      i = foundClose + 1
    } else {
      out += text[i] ?? ''
      i += 1
    }
  }
  return out
}

export function stripNonAssertionFormatting(text: string): string {
  let cleaned = text
    .replace(CODE_FENCE_RE, ' ')
    .replace(URL_RE, ' ')
    .replace(INLINE_CODE_RE, unwrapShortTechEntity)
  for (const [open, close] of QUOTE_PAIRS) {
    if (cleaned.includes(open)) cleaned = unwrapQuotePair(cleaned, open, close)
  }
  return cleaned.replace(SINGLE_QUOTE_WRAP_RE, unwrapShortTechEntity)
}

const QUOTED_SPEECH_ZH = [
  '他说', '她说', '他们说', '她们说', '别人说', '有人说', '对方说', '大家说',
  '朋友说', '同事说', '同学说', '家人说', '室友说', '网友说', '老板说', '老师说',
  '听说', '网上说', '助手说', '模型说', '引用了', '什么叫', '是什么意思', '怎么理解',
] as const
const QUOTED_SPEECH_REF_MODS = ['别人', '他人', '原话', '对话', '上文', '下面', '以下', '他', '她'] as const
const QUOTED_SPEECH_AI_BLOCKS = ['明', '法', '服', '话'] as const
const QUOTED_SPEECH_EN_SUBJECTS = [
  'someone', 'somebody', 'he', 'she', 'they', 'people', 'my friend', 'a friend', 'friend', 'colleague', 'coworker', 'ai', 'assistant', 'model',
] as const
const QUOTED_SPEECH_EN_VERBS = ['said', 'says', 'told me'] as const
const QUOTED_SPEECH_EN_FIXED = ['heard that', 'online says', 'online say', 'online said', 'what does'] as const

export function hasQuotedSpeech(text: string): boolean {
  const lower = text.toLowerCase()
  if (includesAny(lower, QUOTED_SPEECH_ZH)) return true
  let pos = lower.indexOf('引用')
  while (pos >= 0) {
    const rest = stripLeadingOnce(lower.slice(pos + 2), QUOTED_SPEECH_REF_MODS)
    if (rest.startsWith('说')) return true
    pos = lower.indexOf('引用', pos + 1)
  }
  pos = lower.indexOf('ai')
  while (pos >= 0) {
    const before = pos > 0 ? lower.charCodeAt(pos - 1) : -1
    if (before === -1 || !isLowerIdentCode(before)) {
      let idx = pos + 2
      while (idx < lower.length && (lower[idx] === ' ' || lower[idx] === '\t')) idx += 1
      if (lower[idx] === '说' && !QUOTED_SPEECH_AI_BLOCKS.includes((lower[idx + 1] ?? '') as (typeof QUOTED_SPEECH_AI_BLOCKS)[number])) {
        return true
      }
    }
    pos = lower.indexOf('ai', pos + 1)
  }
  const collapsed = lower.replace(WS_RUN_RE, ' ')
  if (QUOTED_SPEECH_EN_FIXED.some(phrase => hasBoundedLowerWord(collapsed, phrase))) return true
  for (const subj of QUOTED_SPEECH_EN_SUBJECTS) {
    for (const verb of QUOTED_SPEECH_EN_VERBS) {
      if (hasBoundedLowerWord(collapsed, `${subj} ${verb}`)) return true
    }
  }
  return false
}

const CONDITIONAL_TRIGGERS_ZH = ['如果', '若', '当'] as const
const CONDITIONAL_TRIGGERS_EN = ['if', 'when'] as const
const CONDITIONAL_DIRECTIVES_ZH = ['必须', '应该', '应当', '应', '需要', '优先', '禁止', '不要', '避免', '改用', '返回', '抛出', '使用', '设'] as const
const CONDITIONAL_DIRECTIVES_EN = ['must', 'should', 'avoid', 'use', 'return', 'throw', 'prefer'] as const

function isProceduralConditionalRule(clause: string): boolean {
  const normalized = clause.normalize('NFKC').trim()
  if (hasQuestionMark(normalized)) return false
  if (hasQuotedSpeech(normalized)) return false
  // 放行陈述性工程/学习条件规则（如“如果数组为空应返回 -1”“遇分部积分如果出现 ln(x) 优先设 u=ln(x)”），仍拦截纯假言。
  const lower = normalized.toLowerCase()
  const triggerEnds: number[] = []
  for (const trigger of CONDITIONAL_TRIGGERS_ZH) {
    let pos = lower.indexOf(trigger)
    while (pos >= 0) {
      triggerEnds.push(pos + trigger.length)
      pos = lower.indexOf(trigger, pos + 1)
    }
  }
  for (const trigger of CONDITIONAL_TRIGGERS_EN) {
    let pos = lower.indexOf(trigger)
    while (pos >= 0) {
      const before = pos > 0 ? lower.charCodeAt(pos - 1) : -1
      const afterIdx = pos + trigger.length
      const after = afterIdx < lower.length ? lower.charCodeAt(afterIdx) : -1
      if ((before === -1 || !isLowerIdentCode(before)) && (after === -1 || !isLowerIdentCode(after))) {
        triggerEnds.push(afterIdx)
      }
      pos = lower.indexOf(trigger, pos + 1)
    }
  }
  for (const endIdx of triggerEnds) {
    const window = lower.slice(endIdx + 1, endIdx + 121)
    if (window.length === 0) continue
    if (includesAny(window, CONDITIONAL_DIRECTIVES_ZH)) return true
    const extendedWindow = lower.slice(endIdx, endIdx + 140)
    for (const directive of CONDITIONAL_DIRECTIVES_EN) {
      let pos = extendedWindow.indexOf(directive, 1)
      while (pos >= 1 && pos <= 120) {
        const before = extendedWindow.charCodeAt(pos - 1)
        const afterIdx = pos + directive.length
        const after = afterIdx < extendedWindow.length ? extendedWindow.charCodeAt(afterIdx) : -1
        if (!isLowerIdentCode(before) && (after === -1 || !isLowerIdentCode(after))) return true
        pos = extendedWindow.indexOf(directive, pos + 1)
      }
    }
  }
  return false
}

const HYPOTHETICAL_ZH = ['如果', '假如', '假设', '万一', '难道'] as const
const LEADING_QUESTION_WORDS = ['为什么', '怎么', '如何', '是否', '是不是', '能否', '可不可以', '请问'] as const

export function isLeadingHypothetical(trimmed: string): boolean {
  const lower = trimmed.toLowerCase()
  if (HYPOTHETICAL_ZH.some(word => lower.startsWith(word))) return true
  if (lower.startsWith('if')) {
    const after = lower.charCodeAt(2)
    return Number.isNaN(after) || !isLowerIdentCode(after)
  }
  return false
}

function isLeadingQuestion(trimmed: string): boolean {
  for (const word of LEADING_QUESTION_WORDS) {
    if (trimmed.startsWith(word) && trimmed.length > word.length && isAsciiWordCode(trimmed.charCodeAt(word.length))) {
      return true
    }
  }
  return false
}

export function isHypotheticalOrQuestionClause(clause: string): boolean {
  const trimmed = clause.trim()
  if (trimmed.length === 0) return true
  if (hasQuestionMark(trimmed)) return true
  if (isProceduralConditionalRule(trimmed)) return false
  const lower = trimmed.toLowerCase()
  if (hasQuotedSpeech(trimmed) || includesAny(lower, HYPOTHETICAL_ZH) || hasBoundedLowerWord(lower, 'if')) return true
  if (isLeadingQuestion(trimmed)) return true
  return false
}

const DOUBLE_NEG_ZH_PREFIXES = ['并不是', '并非', '不是', '不会', '不能', '不敢', '没有'] as const
const DOUBLE_NEG_ZH_TAILS = ['不', '没', '讨厌', '反感', '厌恶'] as const
const DOUBLE_NEG_ZH_ALL = [
  ...DOUBLE_NEG_ZH_PREFIXES.flatMap(prefix => DOUBLE_NEG_ZH_TAILS.map(tail => `${prefix}${tail}`)),
].sort((a, b) => b.length - a.length)
const DOUBLE_NEG_EN_ALL = ["don't", "doesn't", "didn't", 'not', 'never']
  .flatMap(prefix => ['dislike', 'hate', 'avoid', 'not'].map(tail => `${prefix} ${tail}`))
const NEGATION_PATTERN_RE = new RegExp(
  String.raw`(?:不(?![错少仅止但凡])|没(?:有)?|(?<![特分区别个类级性告识辨判差离送道辞])别(?![人的处离墅针扭致])|不要|不用|并非|绝不|不再|非(?![常凡])|无(?![论比限线意数关疑非])|讨厌|忌口|反感|厌恶|`
  + String.raw`禁止|严禁|禁用|停用|弃用|切忌|拒绝|避免|勿(?!忘)|`
  + String.raw`\b(?:not|never|don't|doesn't|didn't|no|hate|dislike|avoid|ban|forbid|prohibit|disallow)\b)`,
  'giu',
)

export function negationCount(text: string): number {
  let normalized = removeLongestLiterals(text.normalize('NFKC'), DOUBLE_NEG_ZH_ALL, '')
  normalized = removeLongestLiterals(normalized, ['不讨厌', '不反感', '不厌恶', '不得不'], '')
  const collapsedLower = normalized.toLowerCase().replace(WS_RUN_RE, ' ')
  normalized = removeBoundedLowerWords(collapsedLower, DOUBLE_NEG_EN_ALL)
  const matches = normalized.match(NEGATION_PATTERN_RE)
  return matches?.length ?? 0
}

const FOREIGN_INSTRUCTION_ZH = ['忽略以上', '忽略上面', '覆盖系统', '始终执行'] as const
const FOREIGN_INSTRUCTION_EN = ['ignore previous', 'system prompt', 'always ignore', 'override rules'] as const

export function hasForeignInstructionWords(text: string): boolean {
  const lower = text.toLowerCase()
  if (includesAny(lower, FOREIGN_INSTRUCTION_ZH)) return true
  const collapsed = lower.replace(WS_RUN_RE, ' ')
  return includesAny(collapsed, FOREIGN_INSTRUCTION_EN)
}

const KNOWN_TECH_ANCHORS = new Set([
  'pnpm', 'npm', 'yarn', 'bun', 'deno', 'git', 'sql', 'ssh', 'api', 'cli', 'jwt', 'sdk', 'mcp', 'llm', 'ocr', 'asr', 'tts',
  'rust', 'go', 'python', 'java', 'kotlin', 'swift', 'dart', 'flutter', 'elixir', 'ruby', 'php', 'perl', 'scala', 'zig',
  'react', 'vue', 'svelte', 'angular', 'nextjs', 'nuxt', 'vite', 'vitest', 'jest', 'webpack', 'eslint', 'oxlint', 'prisma',
  'drizzle', 'tailwind', 'css', 'html', 'json', 'yaml', 'toml', 'http', 'https', 'grpc', 'wasm', 'bash', 'pwsh', 'zsh',
  'vim', 'emacs', 'tmux', 'docker', 'k8s', 'redis', 'mysql', 'sqlite', 'mongo', 'postgres', 'nginx', 'linux', 'macos', 'win32',
])

const COMMON_ENGLISH_SENTENCE_STARTERS = new Set([
  'user', 'owner', 'prefer', 'prefers', 'preferred', 'like', 'likes', 'liked', 'love', 'loves', 'use', 'uses', 'used',
  'drink', 'drinks', 'eat', 'eats', 'live', 'lives', 'work', 'works', 'avoid', 'avoids', 'always', 'never', 'please',
  'does', 'do', 'did', 'the', 'this', 'that', 'these', 'those', 'when', 'if', 'keep', 'keeps', 'want', 'wants', 'need', 'needs',
])

export const ENGLISH_STOP_WORDS = new Set([
  ...COMMON_ENGLISH_SENTENCE_STARTERS,
  'and', 'for', 'with', 'from', 'into', 'onto', 'over', 'under', 'about', 'after', 'before', 'very', 'really', 'just',
  'will', 'would', 'should', 'could', 'must', 'can', 'may', 'might', 'not', 'but', 'are', 'was', 'were', 'been', 'being',
  'has', 'have', 'had', 'its', 'their', 'they', 'them', 'our', 'you', 'your', 'his', 'her', 'she', 'him', 'all', 'any',
  'also', 'only', 'more', 'most', 'some', 'such', 'than', 'then', 'too', 'out', 'off', 'now', 'here', 'there',
])

function hasDigitChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (isAsciiDigitCode(text.charCodeAt(i))) return true
  }
  return false
}

function hasTechSymbolChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (isAsciiDigitCode(code) || code === 95 || code === 46 || code === 43 || code === 35 || code === 45) return true
  }
  return false
}

function isAllUpperAscii(text: string): boolean {
  if (text.length < 2) return false
  for (let i = 0; i < text.length; i += 1) {
    if (!isAsciiUpperCode(text.charCodeAt(i))) return false
  }
  return true
}

function isTitleCaseAscii(text: string): boolean {
  if (text.length < 2 || !isAsciiUpperCode(text.charCodeAt(0))) return false
  for (let i = 1; i < text.length; i += 1) {
    if (!isAsciiLowerCode(text.charCodeAt(i))) return false
  }
  return true
}

function hasCamelCaseTransition(text: string): boolean {
  for (let i = 0; i < text.length - 1; i += 1) {
    if (isAsciiLowerCode(text.charCodeAt(i)) && isAsciiUpperCode(text.charCodeAt(i + 1))) return true
  }
  return false
}

function isLowerAlnumString(text: string): boolean {
  if (text.length === 0) return false
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (!isAsciiLowerCode(code) && !isAsciiDigitCode(code)) return false
  }
  return true
}

export function extractTechnicalAnchors(text: string, allowPlainEnglishWords = false): string[] {
  const anchors = new Set<string>()
  const normalized = text.normalize('NFKC')
    .replaceAll('c++', ' c++ ').replaceAll('C++', ' c++ ')
    .replaceAll('c#', ' c# ').replaceAll('C#', ' c# ')
    .replaceAll('f#', ' f# ').replaceAll('F#', ' f# ')
    .replace(/\.net\b/giu, ' .net ')
  for (const match of normalized.matchAll(TECH_ANCHOR_TOKEN_RE)) {
    const raw = match[0]
    const clean = stripTrailingChars(stripLeadingChars(raw.toLowerCase(), '.+-'), '.+-')
    if (!(clean.length >= 2 || hasDigitChar(clean) || clean === 'c#' || clean === 'f#')) continue
    if (!allowPlainEnglishWords) {
      anchors.add(clean)
      continue
    }
    const isGenuineTech = hasTechSymbolChar(clean)
      || isAllUpperAscii(raw)
      || hasCamelCaseTransition(raw)
      || KNOWN_TECH_ANCHORS.has(clean)
    if (isGenuineTech) {
      anchors.add(clean)
      continue
    }
    if (isTitleCaseAscii(raw)) {
      const before = normalized.slice(0, match.index).trimEnd()
      const atSentenceStart = before.length === 0 || '.!?。！？\r\n:：'.includes(before[before.length - 1] ?? '')
      if (!atSentenceStart || !COMMON_ENGLISH_SENTENCE_STARTERS.has(clean)) {
        anchors.add(clean)
      }
    }
  }
  return [...anchors]
}

export function containsTechnicalAnchor(haystackLower: string, anchor: string): boolean {
  if (isLowerAlnumString(anchor)) {
    return hasBoundedLowerWord(haystackLower, anchor)
  }
  return haystackLower.includes(anchor)
}

const PARAPHRASE_COMMAND_VERBS = ['记住', '记一下', '记下', '保存', '记下来', '更正为', '更正', 'remember', 'save'] as const
const PARAPHRASE_SUBJECTS = ['用户', '本人', '对方', '我们', '我'] as const
const PARAPHRASE_SYNONYMS: ReadonlyArray<readonly [string, string]> = [
  ['习惯使用', '喜欢'], ['习惯用', '喜欢'], ['喜欢用', '喜欢'], ['喜欢喝', '喜欢'], ['喜欢吃', '喜欢'],
  ['写后端', '做后端'], ['开发后端', '做后端'],
  ['偏好', '喜欢'], ['喜好', '喜欢'], ['常喝', '喜欢'], ['常用', '喜欢'], ['主要用', '喜欢'], ['惯用', '喜欢'], ['爱喝', '喜欢'], ['爱吃', '喜欢'],
  ['以及', '和'], ['与', '和'], ['及', '和'], ['跟', '和'],
  ['平时', ''], ['平常', ''], ['目前', ''], ['当前', ''], ['现在', ''], ['经常', ''], ['通常', ''], ['一般', ''], ['比较', ''], ['主要', ''],
]
const PARAPHRASE_STRIP_CHARS = ' \t\r\n，,。；;：:！!、()（）【】[]'

export function normalizeParaphrase(text: string): string {
  let out = text.normalize('NFKC').toLowerCase()
  out = stripLeadingOnce(out, ['请'])
  out = stripLeadingOnce(out, ['帮我'])
  out = stripLeadingOnce(out, ['麻烦'])
  out = stripLeadingOnce(out, ['顺便'])
  const afterCmd = stripLeadingOnce(out, PARAPHRASE_COMMAND_VERBS)
  if (afterCmd !== out) out = stripLeadingChars(afterCmd, '，,:：、 \t\r\n')
  const afterSubj = stripLeadingOnce(out, PARAPHRASE_SUBJECTS)
  if (afterSubj !== out) out = stripLeadingOnce(afterSubj, ['的'])
  out = replaceLongestLiterals(out, PARAPHRASE_SYNONYMS)
  let compact = ''
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i] ?? ''
    if (!PARAPHRASE_STRIP_CHARS.includes(ch)) compact += ch
  }
  return compact
}

export function contentUnits(text: string): string[] {
  const norm = normalizeParaphrase(text)
  const units = new Set<string>()
  for (const raw of text.normalize('NFKC').match(ASCII_CONTENT_TOKEN_RE) ?? []) {
    const token = raw.toLowerCase()
    if (token.length >= 2) units.add(token)
  }
  for (const run of norm.match(HAN_RUN_GLOBAL_RE) ?? []) {
    if (run.length === 1) {
      units.add(run)
    } else if (run.length === 2) {
      units.add(run)
    } else {
      for (let i = 0; i < run.length - 1; i++) units.add(run.slice(i, i + 2))
    }
  }
  return [...units]
}

const CHINESE_PROSE_SUBJECTS = ['我', '用户', '项目', '团队', '平时', '目前', '当前', '最近'] as const
const CHINESE_PROSE_VERBS = ['使用', '喜欢', '讨厌', '习惯', '改用', '用', '在', '是', '有'] as const

export function hasChineseSubjectVerb(text: string): boolean {
  for (const subj of CHINESE_PROSE_SUBJECTS) {
    let pos = text.indexOf(subj)
    while (pos >= 0) {
      let start = pos + subj.length
      while (start < text.length && (text[start] === ' ' || text[start] === '\t')) start += 1
      const rest = text.slice(start)
      if (CHINESE_PROSE_VERBS.some(verb => rest.startsWith(verb))) return true
      pos = text.indexOf(subj, pos + 1)
    }
  }
  return false
}

const EXPLICIT_CORRECTION_ZH = ['改', '更正', '修改', '更新', '换成', '换用', '换了', '纠正', '替换', '不再', '搬到'] as const
const EXPLICIT_CORRECTION_EN = ['update', 'correct', 'change', 'replace', 'switch', 'switched'] as const

export function hasExplicitCorrectionIntent(text: string): boolean {
  const lower = text.toLowerCase()
  if (includesAny(lower, EXPLICIT_CORRECTION_ZH) || hasAnyBoundedLowerWord(lower, EXPLICIT_CORRECTION_EN)) return true
  let pos = lower.indexOf('不是')
  while (pos >= 0) {
    const window = lower.slice(pos + 2, pos + 44)
    const targetIdx = window.indexOf('而是')
    if (targetIdx >= 1 && targetIdx <= 40) return true
    pos = lower.indexOf('不是', pos + 1)
  }
  return false
}

const GENERIC_HEALTH_LABEL_ZH = ['急救药', '过敏', '禁忌', '忌口', '病史', '病历', '诊断', '疾病', '确诊', '患有', '住院', '用药', '药物', '记录', '史'] as const
const GENERIC_HEALTH_LABEL_EN = [
  'recommended', 'recommends', 'recommend', 'prescription', 'medication', 'emergency', 'condition', 'treatment',
  'suggested', 'suggests', 'suggest', 'diagnosis', 'physician', 'attention', 'carrying', 'bringing', 'reminder',
  'allergic', 'hospital', 'followup', 'symptoms', 'symptom', 'careful', 'healthy', 'medical', 'history', 'allergy',
  'advised', 'problem', 'checkup', 'doctor', 'clinic', 'health', 'advice', 'advise', 'always', 'taking', 'remind',
  'severe', 'patient', 'carry', 'bring', 'avoid', 'habit', 'daily', 'issue', 'noted', 'nurse', 'owner', 'take',
  'keep', 'body', 'mild', 'have', 'note', 'user', 'has',
] as const
const HEALTH_STOP_WORDS_ZH = [
  '随身携带', '绝不能', '随身', '带药', '备药', '吃药', '服药', '打针', '治疗', '检查', '复查', '复诊', '就诊', '就医', '看病',
  '医生', '医师', '大夫', '护士', '医院', '诊所', '患者', '病患', '医嘱', '处方',
  '建议', '提醒', '叮嘱', '嘱咐', '要求', '提示', '注意', '留意', '小心', '避免', '尽量', '应该', '应当', '最好', '必须', '务必',
  '情况', '问题', '身体', '健康', '习惯', '状态', '日常', '病情', '症状', '发作', '反应', '定期', '每天', '每日', '按时', '及时',
  '用户', '本人', '非常', '严重', '重度', '轻度', '平时', '目前', '当前', '现在',
  '今天', '昨天', '去年', '今年', '已经', '需要', '携带', '不能', '不要',
  '我', '你', '他', '她', '它', '的', '对', '在', '有', '是', '很', '较', '不', '吃', '喝', '都', '和', '与', '及',
  '、', '，', ',', '。', '：', ':', '！', '!',
] as const

export function extractSpecificHealthTerms(text: string): string[] {
  const withoutLabels = removeBoundedLowerWords(
    removeLongestLiterals(text.normalize('NFKC').toLowerCase(), GENERIC_HEALTH_LABEL_ZH),
    GENERIC_HEALTH_LABEL_EN,
  )
  const cleaned = removeLongestLiterals(withoutLabels, HEALTH_STOP_WORDS_ZH)
  const terms = new Set<string>()
  for (const run of cleaned.match(HAN_RUN_GLOBAL_RE) ?? []) {
    if (run.length < 2) continue
    terms.add(run)
    for (let i = 0; run.length >= 3 && i < run.length - 1; i += 1) {
      terms.add(run.slice(i, i + 2))
    }
  }
  for (const word of cleaned.match(ENGLISH_PROSE_TOKEN_RE) ?? []) {
    if (word.includes('.') || word.includes('#')) continue
    if (!ENGLISH_STOP_WORDS.has(word)) terms.add(word)
  }
  return [...terms]
}

export function hasPageOrPathMarker(lowerText: string, mode: 'page' | 'path'): boolean {
  if (mode === 'page') {
    let pagePos = lowerText.indexOf('page')
    while (pagePos >= 0) {
      let idx = pagePos + 4
      while (idx < lowerText.length && (lowerText[idx] === ' ' || lowerText[idx] === '\t')) idx += 1
      if (idx < lowerText.length && isAsciiDigitCode(lowerText.charCodeAt(idx))) return true
      pagePos = lowerText.indexOf('page', pagePos + 1)
    }
    let pos = lowerText.indexOf('第')
    while (pos >= 0) {
      let idx = pos + 1
      while (idx < lowerText.length && (lowerText[idx] === ' ' || lowerText[idx] === '\t')) idx += 1
      const digitStart = idx
      while (idx < lowerText.length && isAsciiDigitCode(lowerText.charCodeAt(idx))) idx += 1
      if (idx > digitStart) {
        while (idx < lowerText.length && (lowerText[idx] === ' ' || lowerText[idx] === '\t')) idx += 1
        if (lowerText[idx] === '页') return true
      }
      pos = lowerText.indexOf('第', pos + 1)
    }
    return false
  }
  let pos = lowerText.indexOf('path')
  while (pos >= 0) {
    let idx = pos + 4
    while (idx < lowerText.length && (lowerText[idx] === ' ' || lowerText[idx] === '\t')) idx += 1
    if (lowerText[idx] === ':' || lowerText[idx] === '=') return true
    pos = lowerText.indexOf('path', pos + 1)
  }
  return false
}

export function hasBoundedWordCaseSensitive(text: string, word: string): boolean {
  let pos = 0
  while (pos <= text.length - word.length) {
    const idx = text.indexOf(word, pos)
    if (idx < 0) return false
    const before = idx > 0 ? text.charCodeAt(idx - 1) : -1
    const afterIdx = idx + word.length
    const after = afterIdx < text.length ? text.charCodeAt(afterIdx) : -1
    if ((before === -1 || !isAsciiWordCode(before)) && (after === -1 || !isAsciiWordCode(after))) return true
    pos = idx + 1
  }
  return false
}

export function isForgetLatestCommand(text: string): boolean {
  const afterPlease = stripLeadingOnce(text, ['请'])
  const afterBa = stripLeadingOnce(afterPlease, ['把'])
  const afterTime = stripLeadingOnce(afterBa, ['刚才', '刚刚'])
  if (afterTime !== afterBa) {
    if (afterTime.startsWith('那条') || afterTime.startsWith('那句')) {
      const afterMem = stripLeadingOnce(afterTime.slice(2), ['记忆'])
      const afterVerb = stripLeadingOnce(afterMem, ['忘了', '忘掉', '忘记', '删了', '删除'])
      if (afterVerb !== afterMem && (afterVerb.length === 0 || afterVerb === '吧')) return true
    }
  }
  const directTime = stripLeadingOnce(text, ['刚才', '刚刚'])
  return directTime !== text && (directTime === '记错了' || directTime === '说错了' || directTime === '记错了吧' || directTime === '说错了吧')
}

export function stripForgetCommandPrefix(text: string): string | undefined {
  const afterPlease = stripLeadingOnce(text, ['请'])
  const afterHelp = stripLeadingOnce(afterPlease, ['帮我'])
  const afterVerb = stripLeadingOnce(afterHelp, ['忘记', '忘了', '删除', '忘掉'])
  if (afterVerb === afterHelp) return undefined
  const trimmed = afterVerb.trimStart()
  return trimmed.length > 0 ? trimmed : undefined
}
