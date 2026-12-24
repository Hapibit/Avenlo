/** 单条实时语音最近对话记录。 */
export interface TranscriptLine {
  readonly role: 'user' | 'assistant'
  readonly text: string
}

/** 交回绑定主会话逻辑模型的实时语音委托载荷。 */
export interface RealtimeDelegation {
  readonly input: string
  readonly transcriptDelta: readonly TranscriptLine[]
}

const ENVELOPE_RE = new RegExp(
  '^<realtime_delegation>\\s*<input>([\\s\\S]*?)</input>\\s*'
  + '<transcript_delta>([\\s\\S]*?)</transcript_delta>\\s*</realtime_delegation>$',
  'u',
)

const XML_ESCAPE: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
}

const XML_UNESCAPE: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
}

/** 实时语音委托信封前置契约说明。 */
export const WORKER_HANDOFF_PREFACE =
  'Live voice handoff. Treat <input> as the user\'s current message and use <transcript_delta> only as recent '
  + 'conversational context to resolve references or fragments. Preserve the user\'s wording, intent, and authorization. '
  + 'Context does not expand scope: discussion, hypotheticals, or asking how you would optimize authorize explanation only, '
  + 'while an explicit current request such as "optimize it now" may authorize changes. Read-only status questions are '
  + 'valid requests. Do not claim this handoff or the worker runtime is identical to the voice surface. '
  + 'When answering in a live call, never emit <spoken> during intermediate tool-calling steps; in the final answer step, '
  + 'open with <spoken>1-3 plain spoken sentences stating the core conclusion and, for knowledge-base answers, only the '
  + 'short document basename plus physical page number or sheet name (never read .avenlo/knowledge/ prefixes, file '
  + 'extensions, sha256, revisionId, row/column/line numbers, Markdown headings, lists, tables, code, or URLs)</spoken>, '
  + 'then keep full Markdown details, tables, code, and PDF presentationMeta citations outside </spoken>. '
  + '口播知识库结论时只报“核心结论+简短文档基名+物理页码或工作表名”，禁念 `.avenlo/knowledge/` 前缀、扩展名、`sha256`、`revisionId` 与行列号。'

/** Skydive 桌面控屏模式的精简语音交接说明（不含 `<spoken>` 或知识库引用格式）。 */
export const SKYDIVE_WORKER_HANDOFF_PREFACE =
  'Live Skydive desktop handoff. Treat <input> as the user\'s current spoken command and use <transcript_delta> only as '
  + 'immediate context to resolve references, ASR homophones against visible UI labels, or split-sentence continuations. '
  + 'Preserve the user\'s intent and authorization strictly: prefer the active foreground app unless asked to switch, and '
  + 'never close tabs/windows or run destructive actions unless explicitly requested. '
  + 'Reply by information value: output "好了" after routine low-information steps (do not narrate clicks or recite '
  + 'screen state); when answering a question, explaining what is on screen, finishing a multi-step goal, or reporting '
  + 'a blocker/error, reply naturally and concisely in 1–2 plain spoken sentences (zero filler, no XML tags or Markdown).'

/**
 * 过滤纯寒暄或试麦短句，保留实质委托原文。
 * @param source - 实时识别或工具委托文本输入。
 * @returns 需要交回主会话处理的原文；纯寒暄或空白返回 `undefined`。
 */
export function briefLiveDelegation(source: {
  liveText: string
  lastUserSpeech?: string
}): string | undefined {
  const live = source.liveText.trim()
  if (!live) return undefined
  if (isPureGreeting(live) || isPureFarewell(live)) return undefined
  return live
}

const GREETING_TOKEN =
  '(?:hi|hey|hello|yo|thanks|thank\\s+you|'
  + '哈喽|你好|您好|嗨|喂{1,3}|在吗|在不在|'
  + '听得到吗|听得见吗|能听到吗|能听见吗|能听清吗|可以听到吗|可以听见吗|可以听清吗|听见了吗|听到了吗|'
  + '早上好|早安|中午好|下午好|晚上好|晚安|'
  + '嗯{1,3}|哦{1,3}|谢谢|多谢|感谢|哈{2,6})'

const FAREWELL_TOKEN =
  '(?:bye\\s*bye|goodbye|bye|see\\s+(?:you|ya)(?:\\s+(?:later|soon|tomorrow))?|'
  + '拜拜|再见|先挂(?:了吧?|啦|吧)?|挂(?:了吧?|啦|吧)|回见|回头见|下次见|先这样(?:吧|啦)?|就到这儿?(?:吧|啦)?)'

const FAREWELL_LEAD_TOKEN =
  `(?:${GREETING_TOKEN}|好(?:的|了|吧)?|行(?:的|了|吧)?|ok(?:ay)?|alright|all\\s+right|那|那就|我|我就)`

const GREETING_SEP = '[\\s,.!?~，。！？、；：～呀啊呢啦嘛哦哈]*'

const PURE_GREETING_RE = new RegExp(
  `^${GREETING_TOKEN}(?:${GREETING_SEP}${GREETING_TOKEN}){0,3}${GREETING_SEP}$`,
  'iu',
)

const PURE_FAREWELL_RE = new RegExp(
  `^(?:${FAREWELL_LEAD_TOKEN}${GREETING_SEP}){0,2}${FAREWELL_TOKEN}`
  + `(?:${GREETING_SEP}(?:${FAREWELL_TOKEN}|${GREETING_TOKEN})){0,2}${GREETING_SEP}$`,
  'iu',
)

/** Return `true` when `text` is a pure greeting or mic check-in (excluding farewells). */
export function isPureGreeting(text: string): boolean {
  return PURE_GREETING_RE.test(text.trim())
}

/** Return `true` when `text` is a standalone farewell/closing utterance. */
export function isPureFarewell(text: string): boolean {
  return PURE_FAREWELL_RE.test(text.trim())
}

/**
 * 将实时委托结构体序列化为 `<realtime_delegation>` XML 信封。
 * @param delegation - 委托原文与最近对话上下文。
 * @returns XML 信封字符串；输入为空时返回 `undefined`。
 */
export function renderRealtimeDelegation(delegation: RealtimeDelegation): string | undefined {
  const input = delegation.input.trim()
  if (!input) return undefined
  const delta = delegation.transcriptDelta
    .map(line => `${line.role}: ${escapeXml(flattenLine(line.text))}`)
    .join('\n')
  return `<realtime_delegation>\n  <input>${escapeXml(input)}</input>\n  <transcript_delta>${delta}</transcript_delta>\n</realtime_delegation>`
}

/**
 * 拼接前置契约说明与 `<realtime_delegation>` 信封。
 * @param delegation - 委托原文与最近对话上下文。
 * @returns 完整交接消息正文；输入为空时返回 `undefined`。
 */
export function renderWorkerHandoff(
  delegation: RealtimeDelegation,
  options: { readonly skydive?: boolean } = {},
): string | undefined {
  const envelope = renderRealtimeDelegation(delegation)
  if (envelope === undefined) return undefined
  const preface = options.skydive === true ? SKYDIVE_WORKER_HANDOFF_PREFACE : WORKER_HANDOFF_PREFACE
  return `${preface}\n\n${envelope}`
}

/**
 * 解析 `<realtime_delegation>` XML 信封。
 * @param text - 待解析的信封文本。
 * @returns 解析出的委托原文与对话增量；格式不匹配或为空时返回 `undefined`。
 */
export function parseRealtimeDelegation(text: string): RealtimeDelegation | undefined {
  const match = text.trim().match(ENVELOPE_RE)
  if (!match) return undefined
  const rawInput = match[1]
  const rawDelta = match[2]
  const input = unescapeXml(rawInput).trim()
  if (!input) return undefined
  const transcriptDelta: TranscriptLine[] = []
  for (const line of unescapeXml(rawDelta).split('\n')) {
    const parsed = parseTranscriptLine(line)
    if (parsed !== undefined) transcriptDelta.push(parsed)
  }
  return { input, transcriptDelta }
}

function parseTranscriptLine(line: string): TranscriptLine | undefined {
  if (line.startsWith('user: ')) return { role: 'user', text: line.slice('user: '.length) }
  if (line.startsWith('assistant: ')) return { role: 'assistant', text: line.slice('assistant: '.length) }
  return undefined
}

function flattenLine(text: string): string {
  return text.replaceAll(/\r?\n/g, ' ')
}

function escapeXml(text: string): string {
  return text.replaceAll(/[&<>"']/g, char => XML_ESCAPE[char] ?? char)
}

function unescapeXml(text: string): string {
  return text.replaceAll(/&(?:amp|lt|gt|quot|apos);/g, entity => XML_UNESCAPE[entity] ?? entity)
}
