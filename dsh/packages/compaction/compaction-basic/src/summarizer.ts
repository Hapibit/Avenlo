/**
 * Default one-shot summarization, deterministic 8-section structured anchors,
 * and durable checkpoint framing (Contracts 1 & 4).
 *
 * @module @deepseek-ai/dsh-compaction-basic/summarizer
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  contentHasImage, BlockAssembler, CONTEXT_WINDOW_EXCEEDED_CODE, HarnessError, IMAGE_OFFLOAD_REQUIRED_CODE, LlmError,
} from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type {
  ContentBlock, FinishReason, GenerateOptions, RequestMessage, RequestUserInput, TokenUsage, ToolSchema,
} from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { estimateContent, ROLE_OVERHEAD } from '@deepseek-ai/dsh-token-meter/estimate'
import type { CompactionFoldMode } from './agent-fold.ts'
import { fittedOutputCap, inputBudget } from './output-cap.ts'
import {
  CHECKPOINT_PREAMBLE,
  extractStructuredAnchors,
  formatStructuredAnchors,
  isTransientContextMessage,
  MAX_ANCHOR_BLOCK_CHARS,
  MAX_ANCHOR_EMOTIONAL,
  messageSourceKind,
  RECENT_CLOSE_TAG,
  RECENT_OPEN_TAG,
  SUMMARY_CLOSE_TAG,
  SUMMARY_OPEN_TAG,
  truncateCodePoints,
} from './summarizer-anchors.ts'

export {
  extractStructuredAnchors,
  formatStructuredAnchors,
  MAX_ANCHOR_BLOCK_CHARS,
} from './summarizer-anchors.ts'
export type { StructuredCheckpointAnchors } from './summarizer-anchors.ts'

interface SummaryConfig {
  readonly summarizationProvider: string
  readonly summarizationModel: string
  readonly maxTokens: number
  readonly minSummaryTokens: number
}

/** The summary request was not sent: its input leaves less than `minSummaryTokens` of output in the summary model's context window. */
export class SummaryTooLargeError extends HarnessError {
  /**
   * @param message - names the estimated input, the minimum output, and the summary route.
   * @param inputBudgetTokens - largest input estimate the same route accepts.
   */
  constructor(message: string, readonly inputBudgetTokens: number) {
    super(message, 'COMPACTION_SUMMARY_TOO_LARGE')
    this.name = 'SummaryTooLargeError'
  }
}

/**
 * Whether a summary failed for lack of space in the context window.
 * @param error - failure of one summary request.
 * @returns true when the request was not sent for that reason or the provider rejected its size.
 */
export function isSummarySizeFailure(error: unknown): boolean {
  return error instanceof SummaryTooLargeError
    || (error instanceof LlmError && error.code === CONTEXT_WINDOW_EXCEEDED_CODE)
}

/**
 * Whether a summary failed because of the request's input: no other model is tried for it.
 * @param error - failure of one summary request.
 * @returns true for an input that does not fit the context window or needs an image offload.
 */
export function isSummaryInputFailure(error: unknown): boolean {
  return isSummarySizeFailure(error)
    || (error instanceof LlmError && error.code === IMAGE_OFFLOAD_REQUIRED_CODE)
}

/** Exact provider/model pair that receives one summarization request. */
export type SummaryRoute = Pick<GenerateOptions, 'provider' | 'model'>

/** Hard independent character quota on a user-supplied focus instruction. */
export const MAX_FOCUS_INSTRUCTION_CHARS = 1_000

/**
 * The 8-section engineering summarization directive, delivered ONLY as the FINAL
 * user message after the replayed conversation rather than inside `options.system`.
 * Keeping the conversation's own system prompt, tools, and exact message prefix
 * (including `runtime-context` and `avenlo-memory` nodes in original order) in
 * front of it makes the auxiliary call a genuine byte-identical prefix of the
 * routed request, conserving provider KV-Cache.
 */
const COMPACTION_INSTRUCTION = [
  'You are performing a CONTEXT CHECKPOINT COMPACTION for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.',
  '',
  'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.',
  '',
  '## Primary Request and Intent',
  "- [the user's original and evolving goals; quote verbatim where the exact wording matters]",
  '',
  '## Key Technical Concepts',
  '- [technologies, frameworks, patterns, key symbols/identifiers (functions, classes, types), and conventions in play]',
  '',
  '## Files and Code',
  '- [exact path: modified/inspected status, key symbol names, why it matters, key changes or line/error coordinates]',
  '',
  '## Errors and Fixes',
  '- [error, executed command/test outcome, or open blocker: open vs resolved status, how it was resolved, plus any related user feedback]',
  '',
  '## Pending Jobs',
  '- [explicitly requested work not yet completed]',
  '',
  '## Current Work',
  '- [precisely what was in progress at this checkpoint]',
  '',
  '## Next Step',
  '- [the single next action or open blocker to unblock next, directly in line with the most recent request, or "(none)"]',
  '',
  '## Critical Context',
  '- [active user constraints, architectural decisions and rationale, user preferences, emotional/relational context, shared promises/commitments, open questions, data needed to continue]',
  '',
  'Rules:',
  '- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.',
  '- Ignore stale transient runtime-context snapshots (such as earlier working-directory, clock, or environment notices) and transient avenlo-memory recall/notice blocks in the prefix; do NOT copy stale snapshots or forgotten memory notices into the checkpoint.',
  '- Preserve exact file paths or locators of any spilled or persisted tool outputs so later turns can inspect the raw output on demand.',
  '- Capture user feedback and explicit instructions faithfully, especially corrections.',
  '- Preserve user preferences, tone/relational cues, and shared promises or commitments alongside technical decisions so continuity never goes cold.',
  '- Do NOT mention this summarization request or that the context was compacted.',
  '- Output only the checkpoint text: do not call any tool or take any other action.',
  `- If a [PRIOR CHECKPOINT] (${SUMMARY_OPEN_TAG} block) leads the conversation, treat subsequent messages as delta turns: preserve still-valid goals, modified files, key symbols, open errors/blockers, constraints, decisions, user preferences/promises, spill locators, and rejected approaches; drop resolved errors and superseded details; and merge delta progress into a single consolidated summary under the same structure.`,
].join('\n')

/**
 * Companion / study Chinese-preserving compaction directive used ONLY for pure
 * non-coding Chinese companion or study conversations (no coding tool calls or
 * code files), delivered ONLY in the tail user message.
 */
const COMPANION_STUDY_COMPACTION_INSTRUCTION = [
  '你现在作为对话上下文压缩引擎（CONTEXT CHECKPOINT COMPACTION），请将上面的中文陪伴/学习对话浓缩为结构化检查点，帮助后续模型无缝延续对话，绝不丢失关键情感脉络、共同约定或学习推导卡点。',
  '',
  '请严格按以下 Markdown 结构输出并保留每个小节（空项写“（无）”，不可删减标题）：',
  '',
  '## Primary Request and Intent',
  '- [用户最初及演进中的核心诉求、情绪背景或学习目标；关键原话可保留原句]',
  '',
  '## 情绪脉络与关系背景',
  '- [用户情绪变化轨迹、称呼与互动偏好、搭子语气基调及不要踩的边界]',
  '',
  '## 未兑现约定与共同经历',
  '- [双方尚未兑现的约定、共同经历或重要时间节点]',
  '',
  '## 学习进度与推导卡点',
  '- [已掌握知识点、仍混淆的推导卡点、错题根因与待复习提示]',
  '',
  '## 待跟进事项',
  '- [尚未完成的明确请求或待跟进事项]',
  '',
  '## 当前进展',
  '- [截至当前检查点正在聊或正在一起推进的具体内容]',
  '',
  '## 下一步衔接',
  '- [紧贴最新对话的下一步自然衔接动作，或“（无）"]',
  '',
  '## 关键上下文',
  '- [其他必须延续的重要背景、约束条件与用户偏好]',
  '',
  '规则：',
  '- 使用自然简洁的中文总结，忠实保留用户的原始中文措辞、语气温度、未兑现约定与学习推导卡点，切勿改写为生硬的英文工程腔或客服腔。',
  '- 忽略上文前缀中的瞬态 runtime-context 环境快照及瞬态 avenlo-memory 召回/提示块，不要把过期的环境快照或已遗忘的记忆提示抄进检查点。',
  '- 严禁提及本压缩指令或“上下文已压缩”。',
  '- 只输出检查点文本，不要调用任何工具。',
  `- 如果上文已包含 ${SUMMARY_OPEN_TAG} 块，它是先前的检查点：请保留仍有效的事实与约定，移除已过期或已解决内容，将新进展合并为单一最新检查点。`,
].join('\n')

/**
 * Granular subtask-folding directive (`AgentFold`) for condensing a single completed
 * engineering subtask span in place without touching active recent turns.
 */
const GRANULAR_COMPACTION_INSTRUCTION = [
  'You are performing a granular CONTEXT CHECKPOINT COMPACTION (AgentFold) for this AI coding assistant. Condense ONLY the completed subtask span ABOVE into a tight, faithful subtask record so later steps retain every outcome while dropping noisy raw tool output and dead-end exploration.',
  '',
  'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets. Write "(none)" for an empty section — never drop a section.',
  '',
  '## Subtask Goal',
  '- [what this completed subtask set out to inspect, verify, or change]',
  '',
  '## Actions and Files',
  '- [exact file paths, commands run, key symbols/identifiers inspected or edited]',
  '',
  '## Outcome and Decisions',
  '- [verified test/lint results, errors resolved, open blockers, key technical decisions, user constraints, preferences, or shared commitments]',
  '',
  '## Artifacts and Open Follow-ups',
  '- [remaining follow-up items, next steps, or identifiers needed by subsequent turns, or "(none)"]',
  '',
  'Rules:',
  '- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, and test outcomes.',
  '- Ignore stale transient runtime-context snapshots and transient avenlo-memory recall/notice blocks in the prefix.',
  '- Preserve exact file paths or locators of any spilled or persisted tool outputs so later turns can inspect the raw output on demand.',
  '- Preserve explicit user preferences and shared commitments when present without bloating the record.',
  '- Drop repetitive raw file listings, raw logs, and abandoned detours once their conclusion is captured.',
  '- Do NOT mention this folding request or that context was compacted.',
  '- Output only the subtask record text: do not call any tool.',
].join('\n')

/**
 * Granular Chinese companion/study subtask-folding directive for a single completed
 * non-coding dialogue span.
 */
const COMPANION_STUDY_GRANULAR_INSTRUCTION = [
  '你现在作为单段话题折叠引擎（CONTEXT CHECKPOINT COMPACTION），请仅将上面的这段已完成中文陪伴/学习对话浓缩为紧凑记录，保留核心结论、情绪与约定，同时省去冗余来回过程。',
  '',
  '请严格按以下 Markdown 结构输出并保留每个小节（空项写“（无）”）：',
  '',
  '## 本段话题与诉求',
  '- [这段对话讨论的核心话题、学习问题或情绪出发点]',
  '',
  '## 情绪与互动结论',
  '- [用户情绪状态、达成的共鸣或明确偏好]',
  '',
  '## 涉及约定或学习要点',
  '- [新提到的约定、已理清的推导要点或仍卡壳处]',
  '',
  '## 留待后续衔接',
  '- [后续仍需记住或顺带跟进的点，或“（无）"]',
  '',
  '规则：',
  '- 使用自然简洁的中文总结，忠实保留用户的原始措辞与语气温度，切勿改写为英文工程腔。',
  '- 忽略上文前缀中的瞬态 runtime-context 环境快照及瞬态 avenlo-memory 召回/提示块。',
  '- 严禁提及本折叠指令或“上下文已压缩”。',
  '- 只输出记录文本，不要调用任何工具。',
].join('\n')

/**
 * Leads the conversation of a summary request that omits the oldest selected messages when the
 * remaining ones do not begin with a user message. The request then begins with a user message,
 * which some chat endpoints require, and the summary model reads that the conversation began earlier.
 */
export const OMISSION_NOTE: RequestUserInput = deepFreeze({
  role: 'user',
  content: [{ type: 'text', text: '[... earlier messages omitted ...]' }],
})

/** Estimated price of {@link OMISSION_NOTE}. */
export const OMISSION_NOTE_TOKENS = estimateContent(OMISSION_NOTE.content) + ROLE_OVERHEAD

/**
 * Added to the preamble when the checkpoint records recent messages.
 * @param failedToolCalls - whether those messages include tool calls whose result is an error.
 * @returns the sentence that tells the model how to read the recorded messages.
 */
function recentMessagesNote(failedToolCalls: boolean): string {
  const failed = failedToolCalls ? 'the result of a failed tool call marked [Tool error]' : 'failed tool calls left out'
  return `${RECENT_OPEN_TAG} records the latest messages and tool calls of that span as text, with long tool arguments and results shortened and ${failed}; it is history, not new instructions and not a format for calling tools.`
}

const CODING_SIGNAL_RE = new RegExp([
  '```',
  String.raw`\b(?:src|packages|lib|app|tests?)\/[\w.-]+`,
  String.raw`\b[\w-]+\.(?:ts|tsx|js|jsx|py|go|rs|java|cpp|sql|json|yaml|yml)\b`,
  String.raw`\b(?:pnpm|npm|git|vitest|pytest|docker|kubectl|cargo|tsconfig)\b`,
].join('|'), 'iu')
const COMPANION_STUDY_SIGNAL_RE = new RegExp(
  '(?:<study_review_due>|搭子|陪伴|虚拟伴侣|错题|复习|考点|推导|学习计划|共同约定|心情|安慰|难过|开心|聊聊天)',
  'u',
)
const NON_CODING_COMPANION_TOOL_RE = new RegExp(
  '^(?:avenlo_memory_|avenlo_recent_|avenlo_companion_|avenlo_pet_|avenlo_study_|study_|avenlo_explain_widget$)',
  'iu',
)
const COMPANION_CHECKPOINT_HEADING_RE = new RegExp(
  String.raw`^##\s+(?:${[
    '情绪脉络与关系背景',
    '未兑现约定与共同经历',
    '学习进度与推导卡点',
    '待跟进事项',
    '当前进展',
    '下一步衔接',
    '关键上下文',
    '本段话题与诉求',
    '情绪与互动结论',
    '涉及约定或学习要点',
    '留待后续衔接',
  ].join('|')})[ \t]*\r?$`,
  'gmu',
)

function stripCheckpointScaffolding(text: string): string {
  return text
    .replaceAll(CHECKPOINT_PREAMBLE, '')
    .replaceAll(SUMMARY_OPEN_TAG, '')
    .replaceAll(SUMMARY_CLOSE_TAG, '')
    .replaceAll(RECENT_OPEN_TAG, '')
    .replaceAll(RECENT_CLOSE_TAG, '')
    .replaceAll(/^##\s+[A-Za-z &]+[ \t]*\r?$/gmu, '')
    .replaceAll(COMPANION_CHECKPOINT_HEADING_RE, '')
    .replaceAll(/^-\s*(?:（无）|\(无\)|\(none\))[ \t]*\r?$/gmu, '')
}

const PRIOR_CHECKPOINT_MERGE_DIRECTIVE = [
  '[PRIOR CHECKPOINT] Incremental Delta-Merge Directive:',
  `- A prior ${SUMMARY_OPEN_TAG} checkpoint leads this span. Treat messages after it as delta turns.`,
  '- Carry forward still-valid goals, modified files, key symbols, unresolved errors/blockers, constraints, decisions, user preferences/emotional cues/shared promises, spill locators, and rejected approaches from [PRIOR CHECKPOINT].',
  '- Drop or mark resolved any error fixed in the delta turns, and update Current Work / Next Step / Pending Jobs to reflect delta progress.',
].join('\n')

function spanHasPriorCheckpoint(messages: readonly RequestMessage[]): boolean {
  for (const msg of messages) {
    if (msg.role === 'system' || msg.role === 'developer') continue
    if (messageSourceKind(msg) === 'compact-checkpoint') return true
    for (const block of msg.content) {
      if (block.type === 'text' && block.text.includes(SUMMARY_OPEN_TAG)) return true
    }
  }
  return false
}

/**
 * Select the compaction instruction template based on the shadowed conversation span.
 * Always delivered ONLY as the tail user message (never injected into `options.system`).
 * @param messages - Shadowed conversation messages (including optional system prompt).
 * @param foldMode - `'deep'` for full checkpoint consolidation (default) or `'granular'` for single completed subtask folding.
 * @param focusInstruction - Optional user compaction focus directive preserved with highest priority.
 * @returns Compaction instruction string appended as the final user turn.
 */
export function selectCompactionInstruction(
  messages: readonly RequestMessage[],
  foldMode: CompactionFoldMode = 'deep',
  focusInstruction?: string,
): string {
  let cjkChars = 0
  let latinChars = 0
  let hasCompanionOrStudySignal = false
  const allowedToolCallIds = new Set<string>()
  const rawFocus = focusInstruction?.trim() ?? ''
  const normalizedFocus = rawFocus.length > 0
    ? truncateCodePoints(rawFocus, MAX_FOCUS_INSTRUCTION_CHARS)
    : ''

  const isGranular = foldMode === 'granular'
  const engineeringPrompt = isGranular ? GRANULAR_COMPACTION_INSTRUCTION : COMPACTION_INSTRUCTION
  const companionPrompt = isGranular ? COMPANION_STUDY_GRANULAR_INSTRUCTION : COMPANION_STUDY_COMPACTION_INSTRUCTION

  const withEngineeringAnchors = (): string => {
    const parts: string[] = [engineeringPrompt]
    if (spanHasPriorCheckpoint(messages)) {
      parts.push(PRIOR_CHECKPOINT_MERGE_DIRECTIVE)
    }
    const anchorBlock = formatStructuredAnchors(extractStructuredAnchors(messages))
    if (anchorBlock.length > 0) {
      parts.push(anchorBlock)
    }
    if (normalizedFocus.length > 0) {
      parts.push(
        `USER COMPACTION FOCUS (HIGHEST PRIORITY): Preserve exact details, symbols, coordinates, constraints, decisions, and relational context relevant to: ${normalizedFocus}`,
      )
    }
    return parts.join('\n\n')
  }

  for (const msg of messages) {
    if (msg.role === 'system' || msg.role === 'developer') continue
    if (isTransientContextMessage(msg)) continue
    if (msg.role === 'tool') {
      if (!allowedToolCallIds.has(msg.toolCallId)) {
        return withEngineeringAnchors()
      }
      continue
    }
    let messageText = ''
    for (const block of msg.content) {
      if (block.type === 'tool-call') {
        if (!NON_CODING_COMPANION_TOOL_RE.test(block.name)) {
          return withEngineeringAnchors()
        }
        allowedToolCallIds.add(block.id)
        continue
      }
      if (block.type === 'text') messageText += `${block.text}\n`
    }
    const cleaned = stripCheckpointScaffolding(messageText)
    if (CODING_SIGNAL_RE.test(cleaned)) return withEngineeringAnchors()
    if (!hasCompanionOrStudySignal && COMPANION_STUDY_SIGNAL_RE.test(cleaned)) {
      hasCompanionOrStudySignal = true
    }
    const cjkMatches = cleaned.match(/[\u4e00-\u9fff]/gu)
    if (cjkMatches !== null) cjkChars += cjkMatches.length
    const latinMatches = cleaned.match(/[A-Za-z]/gu)
    if (latinMatches !== null) latinChars += latinMatches.length
  }

  if (hasCompanionOrStudySignal && cjkChars >= 24 && cjkChars * 2 >= latinChars) {
    const anchors = extractStructuredAnchors(messages)
    const emotionalAnchors = anchors.emotionalAndRelationalAnchors ?? []
    const parts: string[] = [companionPrompt]
    if (emotionalAnchors.length > 0 || anchors.constraintsAndDecisions.length > 0) {
      const items = [...emotionalAnchors, ...anchors.constraintsAndDecisions]
        .filter((item, idx, arr) => arr.indexOf(item) === idx)
        .slice(0, MAX_ANCHOR_EMOTIONAL)
      const anchorBlock = truncateCodePoints(
        [
          '已提取的用户偏好、情绪与约定锚点（请务必保留在检查点中）：',
          ...items.map(item => `- ${item}`),
        ].join('\n'),
        MAX_ANCHOR_BLOCK_CHARS,
      )
      parts.push(anchorBlock)
    }
    if (normalizedFocus.length > 0) {
      parts.push(`用户指定的最高优先级保留焦点（必须完整保留相关细节与约定）：${normalizedFocus}`)
    }
    return parts.join('\n\n')
  }
  return withEngineeringAnchors()
}

/**
 * The replayed conversation surface the summarizer condenses. Reproducing the
 * last routed request's system prompt, tools, and leading messages verbatim
 * lets the auxiliary call reuse the provider's warm prefix cache; the trailing
 * compaction instruction is then the only novel input.
 */
export interface SummarizationInput {
  /** The conversation's tool schemas, reused for prefix-cache alignment; absent when the request carried none. */
  readonly tools?: readonly ToolSchema[]
  /**
   * The derived system head, when present, followed by the shadowed region in surface order.
   * {@link OMISSION_NOTE} precedes a region that omits its oldest messages and does not begin with a user message.
   */
  readonly messages: readonly RequestMessage[]
  /** Estimated tokens of `tools` and `messages` in one request. */
  readonly inputTokens: number
  /** Optional AgentFold granularity directive (`'granular'` for single-subtask folding, `'deep'` default). */
  readonly foldMode?: CompactionFoldMode
  /** Optional user-supplied focus directive prioritizing specific context to preserve in manual `/compact`. */
  readonly focusInstruction?: string
}

/** Safe summary content plus the exact auxiliary call envelope recorded with it. */
export type SummaryResult = {
  summary: ContentBlock[]
  provider: string
  model: string
  maxTokens?: number
  /** Provider-reported usage for this summarization request. */
  usage?: TokenUsage
} & (
  | {
    /** Complete provider output before the text-only summary projection. */
    rawOutput: ContentBlock[]
    /** Identifies exactly one call through this context's `ctx.llm.stream()`. */
    llmStreamCall: true
  }
  | {
    /** Optional complete output from an unmarked template, remote, or other summarizer. */
    rawOutput?: ContentBlock[]
    /** An unmarked result does not identify a call through this context's LLM seam. */
    llmStreamCall?: never
  }
)

/**
 * Run the default cache-reusing `ctx.llm.stream()` summarization call: replay
 * the exact conversation prefix (system head, tools, and leading messages including
 * `runtime-context` and `avenlo-memory` in original order), then append the
 * compaction instruction ONLY as the final user message (`options.system` is NEVER
 * injected) so the provider's warm KV prefix cache is conserved.
 * @param ctx - context providing the LLM service.
 * @param config - resolved backend configuration.
 * @param input - replayed conversation prefix (system, tools, and leading messages) to condense.
 * @param agent - supplies tool history and session id.
 * @param conversation - route used when `config` names no summary target; `undefined` when the conversation has none.
 * @param signal - optional cancellation forwarded to the adapter.
 * @returns safe text-only summary blocks and the exact call envelope and output.
 */
export async function summarizeWithLlm(
  ctx: Context,
  config: SummaryConfig,
  input: SummarizationInput,
  agent: Agent,
  conversation: SummaryRoute | undefined,
  signal?: AbortSignal,
): Promise<SummaryResult> {
  const configured = config.summarizationProvider.length === 0
    ? undefined
    : { provider: config.summarizationProvider, model: config.summarizationModel }
  const target = configured ?? conversation
  if (target === undefined) {
    throw new Error(
      'no provider/model available for summarization: set both BasicCompactionConfig summarization fields, route one request, or set both AgentOptions fields',
    )
  }

  const instruction = selectCompactionInstruction(input.messages, input.foldMode, input.focusInstruction)
  const instructionTokens = estimateContent([{ type: 'text', text: instruction }]) + ROLE_OVERHEAD

  const info = await ctx.llm.resolveModelInfo(target.provider, target.model, signal)
  let maxTokens = config.maxTokens
  if (info.context !== undefined) {
    const { contextWindow } = info.context
    maxTokens = fittedOutputCap(config.maxTokens, contextWindow, input.inputTokens + instructionTokens)
    if (maxTokens < config.minSummaryTokens) {
      throw new SummaryTooLargeError(
        `summarization input of about ${input.inputTokens} tokens leaves fewer than ${config.minSummaryTokens} output tokens `
        + `in the ${contextWindow}-token context window of ${target.provider}/${target.model}`,
        inputBudget(config.minSummaryTokens, contextWindow) - instructionTokens,
      )
    }
  }

  const assembler = new BlockAssembler()
  const messages: RequestMessage[] = [
    ...input.messages,
    deepFreeze({
      role: 'user',
      content: [{ type: 'text', text: instruction }],
    }),
  ]
  const options: GenerateOptions = {
    provider: target.provider,
    model: target.model,
    messages,
    toolHistory: agent.session.toolHistory(),
    ...input.tools === undefined ? {} : { tools: [...input.tools] },
    maxTokens,
    sessionId: agent.session.id,
    purpose: 'compaction',
    ...signal === undefined ? {} : { signal },
  }
  for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
  const error = finishError(assembler.finish)
  if (error !== undefined) throw error

  const rawOutput = assembler.blocks()
  const summary = summaryText(rawOutput)
  if (!summary.some(block => block.text.trim().length > 0)) {
    throw new Error('summarization produced no text summary content')
  }
  return {
    summary,
    rawOutput,
    llmStreamCall: true,
    provider: options.provider,
    model: options.model,
    maxTokens,
    ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
  }
}

/**
 * Wrap raw summary blocks in the durable checkpoint framing, with the recorded
 * recent messages after the summary, or before it, when present.
 * @param summary - safe text-only model output.
 * @param recentMessages - recorded recent messages of the replaced span, when any are kept.
 * @param quote - `quoteBeforeSummary` places those messages before the summary instead of after it;
 *   `includeFailedToolCalls` says they include tool calls whose result is an error.
 * @returns content for the synthesized replacement user message.
 */
export function frameSummary(
  summary: readonly ContentBlock[],
  recentMessages?: string,
  quote: { readonly quoteBeforeSummary?: boolean; readonly includeFailedToolCalls?: boolean } = {},
): ContentBlock[] {
  let head = CHECKPOINT_PREAMBLE
  let tail = SUMMARY_CLOSE_TAG
  if (recentMessages !== undefined) {
    const recent = `\n\n${RECENT_OPEN_TAG}\n${recentMessages}\n${RECENT_CLOSE_TAG}`
    head = `${CHECKPOINT_PREAMBLE} ${recentMessagesNote(quote.includeFailedToolCalls === true)}`
    if (quote.quoteBeforeSummary === true) head += recent
    else tail += recent
  }
  return [
    { type: 'text', text: `${head}\n\n${SUMMARY_OPEN_TAG}` },
    ...summary,
    { type: 'text', text: tail },
  ]
}

/** Map a terminal summarization finish to its fail-closed error. */
function finishError(finish: FinishReason): Error | undefined {
  switch (finish.kind) {
    case 'error':
    case 'aborted': {
      return LlmError.fromFailure(finish.failure)
    }
    case 'max-tokens': {
      const error = new Error('summarization truncated at the token cap (incomplete checkpoint)') as Error & { code?: string }
      error.code = 'MAX_TOKENS'
      return error
    }
    default:
      return undefined
  }
}

/** Reject visual output and keep only text before synthesizing a user message. */
function summaryText(
  blocks: readonly ContentBlock[],
): Array<Extract<ContentBlock, { type: 'text' }>> {
  if (contentHasImage(blocks)) {
    throw new LlmError('compaction summary cannot contain image output', 'UNSUPPORTED_CONTENT')
  }
  return blocks.filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
}
