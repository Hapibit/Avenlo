/**
 * Semantic end-of-turn scorer and adaptive settle timer resolver for real-time voice input.
 * Modeled on Pipecat Smart Turn v3 & Silero VAD barge-in principles: extends grace windows
 * on trailing conjunctions, unclosed delimiters, or hesitation fillers, and tightens latency
 * on crisp completed commands, questions, and terminal punctuation.
 * @module @deepseek-ai/dsh-avenlo-voice/src/semantic-turn
 */

import { briefLiveDelegation } from './handoff.js'

/** Semantic turn-completion classification emitted by {@link evaluateSemanticTurnEnd}. */
export type SemanticTurnDecision = 'complete' | 'incomplete' | 'hesitation'

/** Options configuring {@link evaluateSemanticTurnEnd}. */
export interface SemanticTurnEvaluationOptions {
  /** Base silence settle delay configured for the call (ms; defaults to `300`). */
  readonly baseSettleMs?: number
  /** Maximum continuation / grace settle ceiling (ms; defaults to `3000`). */
  readonly maxContinuationMs?: number
  /** Minimum tightened settle delay (ms) for crisp completed turns (defaults to `150`). */
  readonly minSettleMs?: number
  /** Whether the ASR stream currently still reports an open speech segment. */
  readonly hasOpenSpeechItem?: boolean
}

/** Result returned by {@link evaluateSemanticTurnEnd}. */
export interface SemanticTurnEvaluation {
  /** Semantic turn-end decision (`'complete' | 'incomplete' | 'hesitation'`). */
  readonly decision: SemanticTurnDecision
  /** Heuristic certainty score in `[0, 1]`. */
  readonly confidence: number
  /** Recommended silence settle window in milliseconds before committing the turn. */
  readonly recommendedSettleMs: number
  /** Stable diagnostic reason code explaining why the decision was reached. */
  readonly reason: string
}

/** Structural pending voice payload accepted by {@link resolveVoiceInputSettle}. */
export interface SemanticVoicePendingSlice {
  readonly final?: { readonly text: string }
  readonly delegation?: { readonly text: string }
}

/** Resolved settle delay alongside optional semantic turn evaluation metadata. */
export interface VoiceInputSettleResolution {
  readonly delayMs: number
  readonly evaluation?: SemanticTurnEvaluation
}

const DEFAULT_BASE_SETTLE_MS = 300
const DEFAULT_MAX_CONTINUATION_MS = 3_000
const DEFAULT_MIN_SETTLE_MS = 150
const DEFAULT_INCOMPLETE_FLOOR_MS = 1_350
const DEFAULT_HESITATION_FLOOR_MS = 1_650
const SKYDIVE_DANGLING_GRACE_MS = 650

const DANGLING_SUBJECT_OR_LEAD_RE =
  /^(?:我|你|他|她|它|那|这|那个|这个|然后|就是|再|还有|如果|只要|但是|可是|不过|而且|或者|先把|给我|帮我|你帮我|我先说|我想|我要)$/u

const OPEN_TO_CLOSE_DELIMITER = new Map<string, string>([
  ['(', ')'],
  ['（', '）'],
  ['[', ']'],
  ['【', '】'],
  ['{', '}'],
  ['「', '」'],
  ['『', '』'],
  ['《', '》'],
  ['“', '”'],
  ['‘', '’'],
])

const CLOSE_DELIMITERS = new Set<string>(OPEN_TO_CLOSE_DELIMITER.values())

const PURE_ZH_HESITATION_RE =
  /^(?:嗯+|呃+|啊+|哦+|额+|唔+|那个|这个|就是说|怎么说呢|我想想|让我想想|那什么|怎么讲|em+|uh+|um+)+$/iu

const PURE_EN_HESITATION_RE =
  /^(?:u+m+|u+h+|e+r+m*|h+m+|like|you\s+know|let\s+me\s+see|i\s+mean|well)(?:\s+(?:u+m+|u+h+|e+r+m*|h+m+))*$/iu

const TRAILING_ZH_HESITATION_RE =
  /(?:(?:^|[\s,，、])(?:嗯+|呃+|额+|唔+|那个|就是说|怎么说呢)|(?:那个|就是说|呃+|嗯+))$/iu

const TRAILING_EN_HESITATION_RE =
  /(?:^|\s)(?:um+|uh+|er+|erm+|hmm+|you\s+know|i\s+mean)$/iu

const TRAILING_ELLIPSIS_RE = /(?:\.{2,}|…+)\s*$/u
const TRAILING_CONTINUATION_PUNCT_RE = /[,，、;；:：—-]\s*$/u
const TERMINAL_PUNCTUATION_RE = /(?:[。！？!?]|(?<!\d)\.(?!\d))\s*$/u

const COMPLETE_ZH_PHRASE_RE =
  /^(?:好的|是的|对的|可以的|没问题的|行的|真的|假的|知道了|明白了|收到|谢谢|你好|再见|拜拜|没关系|没事|好吧|行吧|对吧|是吧|好呀|好啊|嗯哼|停下|停止|取消)$/u

const COMPLETE_EN_PHRASE_RE =
  /^(?:ok|okay|yes|no|yeah|yep|nope|sure|thanks|thank\s+you|got\s+it|stop|cancel|hello|hi|bye)$/iu

const TRAILING_ZH_CONJUNCTION_RE = new RegExp(
  '(?:'
  + [
    '但是', '可是', '不过', '而且', '并且', '然后', '接着', '所以', '因此', '因为', '由于', '如果', '假如', '要是',
    '虽然', '尽管', '即使', '哪怕', '既然', '除非', '只要', '只有', '无论', '不管', '或者', '还是', '以及', '还有',
    '另外', '此外', '同时', '于是', '从而', '进而', '就是', '也就是说', '换句话说', '比如', '例如', '像是', '关于',
    '对于', '针对', '根据', '按照', '为了', '除了',
    '(?:想|要|准备|打算|先|再|去|我|你|他|她|它)(?:把|被|给|从|向|往|跟)',
  ].join('|')
  + ')$',
  'u',
)

const TRAILING_EN_CONJUNCTION_RE = new RegExp(
  '(?:^|\\s)(?:'
  + [
    'and', 'but', 'or', 'nor', 'so', 'yet', 'because', 'since', 'although', 'even\\s+though', 'while', 'whereas',
    'if', 'unless', 'until', 'when', 'whenever', 'where', 'whether', 'that', 'which', 'who', 'whom', 'whose',
    'for', 'with', 'without', 'from', 'into', 'onto', 'upon', 'about', 'against', 'between', 'through',
    'during', 'before', 'after', 'regarding', 'concerning', 'to',
    'such\\s+as', 'instead\\s+of', 'in\\s+order\\s+to',
  ].join('|')
  + ')$',
  'iu',
)

const EN_COMPLETE_SO_RE =
  /(?:^|\s)(?:(?:i|we|they)\s+(?:think|hope|suppose|guess|believe|heard)|(?:is|was)\s+(?:it|that)|maybe|probably|hopefully)\s+so$/iu

const EN_WH_STRANDED_PREP_RE =
  /^(?:what|who|whom|where|which)\b.*\b(?:for|to|with|about|from)$/iu

const ZH_QUESTION_ENDING_RE =
  /(?:吗|呢|吧|嘛|么|对不对|是不是|好不好|行不行|有没有|能不能|可不可以|怎么回事|为什么|什么意思|多少钱|在哪里|在哪|什么时候|几点)$/u

const EN_QUESTION_STARTER_RE =
  /^(?:what|where|when|why|who|whom|whose|which|how|is|are|am|was|were|do|does|did|can|could|will|would|should|have|has|had|may|might)\b/iu

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu

function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return fallback
  return Math.round(value)
}

const LIST_MARKER_PREFIX_RE = /(?:^|[\s,，、;；.。!！?？:：])(?:\d{1,3}|[a-zA-Z])$/u

function hasUnclosedDelimiter(text: string): boolean {
  const stack: string[] = []
  let straightDoubleOpen = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i)
    if (ch === '"') {
      straightDoubleOpen = !straightDoubleOpen
      continue
    }
    const expectedClose = OPEN_TO_CLOSE_DELIMITER.get(ch)
    if (expectedClose !== undefined) {
      stack.push(expectedClose)
      continue
    }
    if (CLOSE_DELIMITERS.has(ch)) {
      if (stack.length === 0 && (ch === ')' || ch === '）') && LIST_MARKER_PREFIX_RE.test(text.slice(0, i))) {
        continue
      }
      if (stack.length === 0 || stack.at(-1) !== ch) return true
      stack.pop()
    }
  }
  return straightDoubleOpen || stack.length > 0
}

function stripTrailingPunctuationForClause(text: string): string {
  return text.replace(/[\s,，、;；:：.。!！?？…—-]+$/gu, '').trim()
}

/**
 * Detect lone incomplete lead fragments (e.g. a bare pronoun or lead-in connector)
 * even when cloud ASR auto-appends terminal punctuation like `。`.
 */
export function isLikelyDanglingVoiceFragment(transcript: string): boolean {
  const stripped = stripTrailingPunctuationForClause(transcript.trim())
  return stripped.length > 0 && DANGLING_SUBJECT_OR_LEAD_RE.test(stripped)
}

function isCrispCommandOrQuestion(trimmed: string): boolean {
  if (COMPLETE_ZH_PHRASE_RE.test(trimmed) || COMPLETE_EN_PHRASE_RE.test(trimmed)) return true
  if (ZH_QUESTION_ENDING_RE.test(trimmed) || EN_QUESTION_STARTER_RE.test(trimmed)) return true
  const cjkCount = trimmed.match(CJK_CHAR_RE)?.length ?? 0
  const latinWords = trimmed.replace(CJK_CHAR_RE, ' ').trim().split(/\s+/u).filter(Boolean).length
  return cjkCount <= 16 && latinWords <= 8
}

function computeRecommendedSettleMs(
  decision: SemanticTurnDecision,
  reason: string,
  baseSettleMs: number,
  maxContinuationMs: number,
  minSettleMs: number,
  hasOpenSpeechItem: boolean,
): number {
  let settled: number
  if (baseSettleMs <= 60) {
    // Skydive ultra-low-latency mode: keep complete commands crisp, but hold obviously half-spoken
    // fragments ("我。", "我叫你合出一百。") briefly so the continuation merges into one coherent turn.
    if (baseSettleMs === 0) {
      settled = 0
    } else if (reason === 'dangling-fragment') {
      settled = Math.min(maxContinuationMs, SKYDIVE_DANGLING_GRACE_MS)
    } else {
      settled = decision === 'complete' && reason !== 'neutral-complete'
        ? Math.min(baseSettleMs, Math.max(minSettleMs, Math.round(baseSettleMs * 0.55)))
        : baseSettleMs
    }
  } else if (decision === 'complete') {
    settled = reason === 'neutral-complete'
      ? baseSettleMs
      : Math.min(baseSettleMs, Math.max(minSettleMs, Math.round(baseSettleMs * 0.55)))
  } else if (decision === 'incomplete') {
    settled = Math.min(maxContinuationMs, Math.max(baseSettleMs, Math.max(Math.round(baseSettleMs * 4.5), DEFAULT_INCOMPLETE_FLOOR_MS)))
  } else {
    settled = Math.min(maxContinuationMs, Math.max(baseSettleMs, Math.max(Math.round(baseSettleMs * 5.5), DEFAULT_HESITATION_FLOOR_MS)))
  }
  return hasOpenSpeechItem ? Math.max(settled, maxContinuationMs) : settled
}

/**
 * Evaluate whether a recognized voice transcript represents a semantically complete turn,
 * an incomplete clause (e.g. trailing conjunction, open bracket, continuation comma),
 * or a mid-thought hesitation filler, and compute the adaptive silence settle delay.
 * @param transcript - Recognized user speech transcript to inspect.
 * @param options - Base settle, continuation ceiling, minimum settle floor, and open-segment flag.
 * @returns Semantic turn-completion decision, confidence, recommended settle delay, and reason.
 */
export function evaluateSemanticTurnEnd(
  transcript: string,
  options: SemanticTurnEvaluationOptions = {},
): SemanticTurnEvaluation {
  const baseSettleMs = normalizeNonNegativeInt(options.baseSettleMs, DEFAULT_BASE_SETTLE_MS)
  const maxContinuationMs = Math.max(baseSettleMs, normalizeNonNegativeInt(options.maxContinuationMs, DEFAULT_MAX_CONTINUATION_MS))
  const minSettleMs = Math.min(baseSettleMs, normalizeNonNegativeInt(options.minSettleMs, DEFAULT_MIN_SETTLE_MS))
  const hasOpenSpeechItem = options.hasOpenSpeechItem === true

  const finish = (decision: SemanticTurnDecision, confidence: number, reason: string): SemanticTurnEvaluation => ({
    decision,
    confidence,
    recommendedSettleMs: computeRecommendedSettleMs(decision, reason, baseSettleMs, maxContinuationMs, minSettleMs, hasOpenSpeechItem),
    reason,
  })

  const trimmed = transcript.trim()
  if (trimmed.length === 0) return finish('hesitation', 0.75, 'empty-transcript')
  if (hasUnclosedDelimiter(trimmed)) return finish('incomplete', 0.92, 'unclosed-delimiter')

  const stripped = stripTrailingPunctuationForClause(trimmed)
  if (stripped.length === 0) return finish('hesitation', 0.75, 'punctuation-only')
  if (PURE_ZH_HESITATION_RE.test(stripped) || PURE_EN_HESITATION_RE.test(stripped)) {
    return finish('hesitation', 0.9, 'hesitation-filler')
  }
  if (isLikelyDanglingVoiceFragment(trimmed)) {
    return finish('incomplete', 0.9, 'dangling-fragment')
  }

  const hasTerminal = TERMINAL_PUNCTUATION_RE.test(trimmed) && !TRAILING_ELLIPSIS_RE.test(trimmed)
  if (hasTerminal) return finish('complete', 0.94, 'terminal-punctuation')

  const withoutPauseTail = trimmed.replace(/[\s,，、….-]+$/gu, '').trim()
  if (
    withoutPauseTail.length > 0
    && (TRAILING_ZH_HESITATION_RE.test(withoutPauseTail) || TRAILING_EN_HESITATION_RE.test(withoutPauseTail))
  ) {
    return finish('hesitation', 0.85, 'trailing-hesitation-filler')
  }
  if (TRAILING_ELLIPSIS_RE.test(trimmed)) return finish('incomplete', 0.84, 'trailing-ellipsis')
  if (TRAILING_CONTINUATION_PUNCT_RE.test(trimmed)) return finish('incomplete', 0.88, 'trailing-continuation-punctuation')

  if (!COMPLETE_ZH_PHRASE_RE.test(stripped) && !COMPLETE_EN_PHRASE_RE.test(stripped)) {
    if (TRAILING_ZH_CONJUNCTION_RE.test(stripped)) return finish('incomplete', 0.89, 'trailing-conjunction')
    if (
      TRAILING_EN_CONJUNCTION_RE.test(stripped)
      && !EN_COMPLETE_SO_RE.test(stripped)
      && !EN_WH_STRANDED_PREP_RE.test(stripped)
    ) {
      return finish('incomplete', 0.87, 'trailing-conjunction')
    }
  }

  if (isCrispCommandOrQuestion(trimmed)) return finish('complete', 0.85, 'crisp-command-or-question')
  return finish('complete', 0.65, 'neutral-complete')
}

/**
 * Resolve the effective silence settle delay for `VoiceInputBuffer` by combining open-segment state
 * with {@link evaluateSemanticTurnEnd}. When an utterance is pure greeting/filler paired with an
 * already-emitted delegation request, the delegation text governs turn completion.
 * @param input - Pending voice buffer payload, open speech item state, base delay, and max continuation cap.
 * @returns Effective settle delay in milliseconds and semantic evaluation when evaluated.
 */
export function resolveVoiceInputSettle(input: {
  readonly pending: SemanticVoicePendingSlice | undefined
  readonly hasOpenSpeechItem: boolean
  readonly baseDelayMs: number
  readonly maxContinuationMs: number
}): VoiceInputSettleResolution {
  const { pending, hasOpenSpeechItem, baseDelayMs, maxContinuationMs } = input
  if (pending === undefined) return { delayMs: baseDelayMs }

  let textToEvaluate: string | undefined
  if (pending.final !== undefined) {
    if (pending.delegation !== undefined && briefLiveDelegation({ liveText: pending.final.text }) === undefined) {
      textToEvaluate = pending.delegation.text
    } else {
      textToEvaluate = pending.final.text
    }
  } else if (pending.delegation !== undefined) {
    textToEvaluate = pending.delegation.text
  }
  if (textToEvaluate === undefined) return { delayMs: baseDelayMs }

  const evaluation = evaluateSemanticTurnEnd(textToEvaluate, {
    baseSettleMs: baseDelayMs,
    maxContinuationMs,
    hasOpenSpeechItem,
  })
  const delayMs = hasOpenSpeechItem
    ? Math.max(baseDelayMs, evaluation.recommendedSettleMs)
    : evaluation.recommendedSettleMs
  return { delayMs, evaluation }
}
