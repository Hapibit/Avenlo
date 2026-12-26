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

/** Tags wrapping the structured summary inside the landed checkpoint node. */
const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'

/** Tags wrapping the recorded recent messages that follow the summary. */
const RECENT_OPEN_TAG = '<recent-messages>'
const RECENT_CLOSE_TAG = '</recent-messages>'

/** Hard independent character quota on the formatted anchor block appended to the tail instruction. */
export const MAX_ANCHOR_BLOCK_CHARS = 4_000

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

/** Framing that makes the replacement user message established context. */
const CHECKPOINT_PREAMBLE =
  `This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Do not acknowledge this checkpoint: respond to the messages that follow it, or, when none follow, continue the task from the next steps in ${SUMMARY_OPEN_TAG}.`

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

/**
 * Deterministically extracted structural anchors from a conversation span
 * so compacted checkpoints preserve exact file paths, symbols, open errors,
 * user constraints, and emotional/relational continuity.
 */
export interface StructuredCheckpointAnchors {
  /** Deduplicated modified or inspected file paths observed in tool calls or text. */
  readonly filePaths: readonly string[]
  /** Deduplicated open error diagnostics or failing check outcomes observed in the span. */
  readonly openErrors: readonly string[]
  /** Deduplicated active user constraints, requirements, and explicit decisions. */
  readonly constraintsAndDecisions: readonly string[]
  /** Deduplicated file paths explicitly modified by edit/write tool calls or prior checkpoints. */
  readonly modifiedFilePaths?: readonly string[]
  /** Deduplicated verified passing checks or test outcomes observed in the span. */
  readonly verifiedChecks?: readonly string[]
  /** Deduplicated spilled or persisted output locators observed in tool outputs or prior checkpoints. */
  readonly spillLocators?: readonly string[]
  /** Deduplicated rejected or abandoned approaches recorded in the span. */
  readonly rejectedApproaches?: readonly string[]
  /** Deduplicated key code symbols or identifiers inspected or modified in the span. */
  readonly symbolsAndIdentifiers?: readonly string[]
  /** Deduplicated user preferences, emotional/relational cues, and shared promises/commitments. */
  readonly emotionalAndRelationalAnchors?: readonly string[]
  /** Deduplicated open blockers or explicit next steps observed in the span or prior checkpoints. */
  readonly nextSteps?: readonly string[]
}

const MAX_ANCHOR_FILES = 24
const MAX_ANCHOR_ERRORS = 10
const MAX_ANCHOR_CONSTRAINTS = 10
const MAX_ANCHOR_CHECKS = 8
const MAX_ANCHOR_SPILLS = 12
const MAX_ANCHOR_REJECTED = 8
const MAX_ANCHOR_SYMBOLS = 12
const MAX_ANCHOR_EMOTIONAL = 8
const MAX_ANCHOR_NEXT_STEPS = 4
const MAX_ANCHOR_ITEM_CHARS = 180

const FILE_MODIFICATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  'edit',
  'write',
  'edit_file',
  'write_file',
  'str_replace_editor',
  'apply_patch',
  'patch_file',
  'delete_file',
  'avenlo_graph_write',
  'avenlo_graph_patch',
])

const USER_ANCHOR_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'user',
  'user-question-reply',
  'im',
  'avenlo-pet',
  'avenlo-voice',
  'goal',
  'schedule',
  'test',
])

const TOOL_PATH_KEYS: ReadonlySet<string> = new Set([
  'path',
  'filePath',
  'file_path',
  'targetPath',
  'target_path',
  'sourcePath',
  'source_path',
  'destPath',
  'dest_path',
  'file',
  'filename',
  'TargetFile',
  'AbsolutePath',
  'Path',
])

const TOOL_PATH_CONTAINER_KEYS: ReadonlySet<string> = new Set([
  'files',
  'paths',
  'edits',
  'targets',
])

const TOOL_SYMBOL_KEYS: ReadonlySet<string> = new Set([
  'symbol',
  'symbolName',
  'functionName',
  'className',
  'methodName',
])

const TEXT_FILE_PATH_RE = new RegExp([
  '(?:^|[\\s`\'\"(\\[,;:（【《「，。、；：\\u4e00-\\u9fff])',
  String.raw`((?:(?:\.\.?[\\/]|[\\/]|[A-Za-z]:[\\/])(?:[\w@.-]+[\\/])*|(?:[\w@.-]+[\\/])+)[\w.-]+\.[A-Za-z0-9]{1,10})`,
  '(?=$|[\\s`\'")\\],;:!?(\\[{。，、；：）】》」\\u4e00-\\u9fff]|\\.(?!\\w))',
].join(''), 'gu')
const KNOWN_FILE_EXT_RE = new RegExp([
  String.raw`\.(?:ts|tsx|js|jsx|mjs|cjs|json|yaml|yml|md|py|go|rs|java|sql`,
  String.raw`|css|scss|html|vue|svelte|toml|sh|ps1|c|cpp|h|log|txt)$`,
].join(''), 'iu')
const KNOWN_BASENAME_RE = /^(?:Makefile|Dockerfile|package\.json|tsconfig(?:\.[a-z]+)?\.json|Cargo\.toml|go\.mod|pyproject\.toml)$/u
const URL_SCHEME_PREFIX_RE = /^[a-z][a-z0-9+.-]*:\/\//iu
const PRUNE_MARKER_LINE_RE = /^\[\.\.\.\s*tool result middle pruned\s*\.\.\.\]$/iu
const ERROR_LINE_RE = new RegExp([
  String.raw`^(?:FAIL|ERROR|ERR!|✗|×)\s+`,
  String.raw`\b(?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|UnhandledPromiseRejection)\s*:`,
  String.raw`\berror TS\d+:`,
  String.raw`\b(?:Command failed|exited with code [1-9]\d*|exit code [1-9]\d*|Process exited with code [1-9]\d*)\b`,
  String.raw`\b[1-9]\d*\s+failed\b`,
  String.raw`\b(?:ENOENT|EACCES|ECONNREFUSED|ERR_[A-Z0-9_]+)\b`,
].join('|'), 'u')
const PASSING_FILE_LINE_RE = /^(?:PASS|✓)\s+(\S+)/u
const ALL_TESTS_PASSED_RE = /\b(?:0 failed|all tests passed)\b/iu
const NEGATED_PASS_RE = new RegExp([
  String.raw`\b(?:not\s+all\s+tests\s+passed`,
  String.raw`|tests?\s+(?:did\s+not|didn't|failed\s+to)\s+pass`,
  String.raw`|no\s+tests?\s+passed|0\s+passed)\b`,
].join(''), 'iu')
const NONZERO_FAILURE_RE = /\b[1-9]\d*\s+(?:failed|errors?)\b/iu
const ZERO_TS_ERRORS_RE = /\b0 errors?\b/iu
const NEGATED_ZERO_ERRORS_RE = /\b(?:not|never|except|>|above)\s+0\s+errors?\b/iu
const LINTER_SIGNAL_RE = new RegExp([
  String.raw`\b(?:oxlint|eslint|biome|ruff|stylelint|lint(?:er|ing)?)\b`,
  String.raw`|\b\d+\s+warnings?\s+and\s+0\s+errors?\b`,
  String.raw`|\b0\s+errors?,\s*\d+\s+warnings?\b`,
].join(''), 'iu')
const TYPECHECK_SIGNAL_RE = /\b(?:tsc|tsgo|typecheck|typescript)\b|\berror TS\d+:/iu

const NON_VERIFICATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read',
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'list_dir',
  'ls',
  'find_by_name',
  'grep',
  'grep_search',
  'ripgrep',
  'glob',
  'edit',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write',
  'write_file',
  'write_to_file',
  'create_file',
  'delete_file',
  'apply_edits',
  'apply_patch',
  'patch_file',
  'str_replace_editor',
  'web_fetch',
  'web_search',
  'search_web',
  'read_url_content',
  'send_message',
  'todo_write',
  'get_goal',
  'avenlo_tools_search',
  'avenlo_readonly_ptc',
  'avenlo_graph_read',
  'avenlo_graph_write',
  'avenlo_graph_patch',
  'avenlo_explain_widget',
])

const NON_VERIFICATION_TOOL_PREFIXES = [
  'avenlo_memory_',
  'avenlo_recent_',
  'avenlo_companion_',
  'avenlo_pet_',
  'avenlo_study_',
  'avenlo_kb_',
] as const

const EXEC_OR_VERIFICATION_TOOL_RE = new RegExp([
  '^(?:bash|pwsh|sh|shell|exec|terminal(?:_bash|_pwsh)?|persistent_(?:bash|pwsh)',
  '|run_command|run_checks?|run_code|run_tests?|test_runner|run_build|build_check|build_project',
  '|typecheck|vitest|pytest|jest|oxlint|eslint|tsc|lint',
  '|verify[-_a-z0-9]*|eval[-_a-z0-9]*|check[-_a-z0-9]*',
  '|[a-z0-9_-]*_(?:test|tests|check|lint|typecheck|verify|build))$',
].join(''), 'iu')

const LINTER_TOOL_NAME_RE = /^(?:oxlint|eslint|ruff|biome|stylelint|lint)$/iu
const CONSTRAINT_SIGNAL_RE = new RegExp([
  String.raw`\b(?:must(?:\s+not)?|never|do not|don't|cannot|can't|only|strictly|require(?:d|s)?|constraint`,
  String.raw`|non-negotiable|keep|preserve|avoid|forbidden|prohibit(?:ed)?|backwards?[- ]compatib\w*`,
  String.raw`|decided|decision|instead of|make sure|ensure)\b`,
  String.raw`|(?:必须|不要|不能|严禁|禁止|不可|只允许|仅修改|不得|约束|硬性|决定|改为|改用|保持兼容|向后兼容|确保|务必|不要改)`,
].join(''), 'iu')
const ASSISTANT_DECISION_LINE_RE = /^(?:Decision|Architecture decision|Constraint|决定|决策|约束)\s*[:：]\s*(.+)$/iu
const EMPTY_CHECKPOINT_BULLET_RE = /^(?:\(none\)|\(无\)|（无）)$/iu
const RESOLVED_SIGNAL_RE = /(?:^|\b)(?:resolved|fixed|passing|passed)\b|已解决|已修复/iu
const UNRESOLVED_OVERRIDE_RE = /\b(?:unresolved|not\s+(?:resolved|fixed|passing)|still\s+fail(?:s|ing)?)\b|未解决/iu
const MODIFIED_CHECKPOINT_LINE_RE = /\b(?:modified|edited|updated|created|written|patched|deleted|renamed)\b|已修改|修改/iu
const UNMODIFIED_OVERRIDE_RE = /\b(?:unmodified|not\s+modified|read[- ]only|inspected\s+only)\b/iu
const REJECTED_APPROACH_RE = new RegExp([
  String.raw`^(?:Rejected|Abandoned|Ruled out|Dead end|Discarded|Alternative rejected|放弃|不可行|排除方案)\s*[:：]\s*.+$`,
  String.raw`\b(?:rejected approach|abandoned approach|ruled out|dead end|discarded approach)\b`,
].join('|'), 'iu')
const VERIFIED_CHECK_LINE_RE = new RegExp([
  String.raw`\b(?:tests?|typecheck|tsc|lint|oxlint|build|check|verify-\S+)\b`,
  String.raw`.*\b(?:passed|passing|succeeded|0 errors?|0 failed)\b`,
].join(''), 'iu')
const SPILL_LOCATOR_RE = new RegExp([
  '(?:Full\\s+(?:formatted|grep|sorted)\\s+result\\s+stored\\s+at',
  '|Full\\s+tool\\s+output\\s+saved\\s+at',
  '|Full\\s+output\\s+saved)\\s*:\\s*([^\\r\\n]+)',
].join(''), 'giu')
const SPILL_URI_RE = /\bspill:\/\/[^\s),;\]"']+/giu
const SPILL_PRUNER_METADATA_RE = /\s+\(\d+\s+lines?,\s*\d+\s+bytes?\b.*$/iu
const SPILL_SIZE_METADATA_RE = /\s+\(\d+(?:\.\d+)?\s*(?:B|KB|MB|GB|bytes?)\)(?:\s*;.*|\.?.*)$/iu
const SPILL_EXT_BOUNDED_PATH_RE = new RegExp([
  String.raw`^((?:[A-Za-z]:[\\/]|\/|\.\.?[\\/])?(?:[^\r\n]*?[\\/])?[^\r\n\\/]*?\.[A-Za-z0-9]{1,10})`,
  String.raw`(?=\.(?:\s|$|\)|\]|;)|(?:\s*\)|\s*\]|\s*;|\s+(?:Read|Use|Inspect|See|Open)\b|$))`,
].join(''), 'u')
const BACKTICK_SYMBOL_RE = /`([A-Za-z_][A-Za-z0-9_]{3,60}(?:\.[A-Za-z_][A-Za-z0-9_]{1,40})?)`/gu
const DECLARED_SYMBOL_RE = new RegExp(
  String.raw`\b(?:export\s+(?:async\s+)?(?:function|class|interface|type|const)|function|class|interface)\s+([A-Za-z_][A-Za-z0-9_]{3,60})\b`,
  'gu',
)
const CAMEL_OR_SNAKE_SYMBOL_RE = /(?:[a-z][A-Z]|^[A-Z][a-z]+[A-Z]|_)/u
const EMOTIONAL_RELATIONAL_SIGNAL_RE = new RegExp([
  String.raw`\b(?:call me|prefer(?:ence|s|red)?|my favorite|please always|remember (?:that )?i`,
  String.raw`|feeling (?:stressed|tired|exhausted|anxious|worried|frustrated|overwhelmed|happy|relieved|excited|sad)`,
  String.raw`|burnout|i promise|we agreed|let's promise|shared promise|celebrate together)\b`,
  String.raw`|(?:叫我|称呼我|更喜欢|偏好|习惯用|希望你(?:一直|以后|记住)|心情|难过|开心|焦虑|疲惫|累了|崩溃|压力(?:好?大|很大)|委屈|安慰|约定好?|答应你?|说好了|别忘了我们|共同约定|一起庆祝|一起复盘|纪念日|生日)`,
].join(''), 'iu')
const ASSISTANT_PROMISE_LINE_RE = /^(?:Promise|Commitment|Shared commitment|约定|承诺)\s*[:：]\s*(.+)$/iu
const NEXT_STEP_OR_BLOCKER_LINE_RE = /^(?:Next step|Blocker|Open blocker|Remaining blocker|下一步|阻塞|卡点)\s*[:：]\s*(.+)$/iu

const CHECKPOINT_HEADING_RE = /^##\s+(.+?)\s*$/u

const CHECKPOINT_FILES_HEADINGS: ReadonlySet<string> = new Set([
  'files and code',
  'actions and files',
])
const CHECKPOINT_CONCEPTS_HEADINGS: ReadonlySet<string> = new Set([
  'key technical concepts',
])
const CHECKPOINT_ERRORS_HEADINGS: ReadonlySet<string> = new Set([
  'errors and fixes',
])
const CHECKPOINT_CONTEXT_HEADINGS: ReadonlySet<string> = new Set([
  'critical context',
  'outcome and decisions',
  '关键上下文',
])
const CHECKPOINT_FOLLOWUP_HEADINGS: ReadonlySet<string> = new Set([
  'pending jobs',
  'artifacts and open follow-ups',
  '待跟进事项',
])
const CHECKPOINT_NEXT_STEP_HEADINGS: ReadonlySet<string> = new Set([
  'next step',
  '下一步衔接',
  '留待后续衔接',
])
const CHECKPOINT_EMOTIONAL_HEADINGS: ReadonlySet<string> = new Set([
  '情绪脉络与关系背景',
  '未兑现约定与共同经历',
  '情绪与互动结论',
  '涉及约定或学习要点',
])

function isTransientContextMessage(message: RequestMessage): boolean {
  if (message.role !== 'user' || !('source' in message)) return false
  const source: { readonly kind: string; readonly form?: unknown } = message.source
  return source.kind === 'runtime-context'
    || (source.kind === 'avenlo-memory' && (source.form === 'recall' || source.form === 'notice'))
}

function isResolvedCheckpointBullet(text: string): boolean {
  return RESOLVED_SIGNAL_RE.test(text) && !UNRESOLVED_OVERRIDE_RE.test(text)
}

function stripUnbalancedTrailingDelimiters(raw: string): string {
  let result = raw.trim()
  while (result.length > 0) {
    const last = result.at(-1)
    if (last === ')') {
      const opens = (result.match(/\(/gu) ?? []).length
      const closes = (result.match(/\)/gu) ?? []).length
      if (closes > opens) {
        result = result.slice(0, -1).trimEnd()
        continue
      }
    } else if (last === ']') {
      const opens = (result.match(/\[/gu) ?? []).length
      const closes = (result.match(/\]/gu) ?? []).length
      if (closes > opens) {
        result = result.slice(0, -1).trimEnd()
        continue
      }
    }
    break
  }
  return result
}

function parseSpillLocatorRemainder(raw: string): string {
  let candidate = raw.trim()
  if (candidate.length === 0) return ''

  const first = candidate[0]
  if (first === '\'' || first === '"' || first === '`') {
    const closeIdx = candidate.indexOf(first, 1)
    if (closeIdx > 1) {
      return candidate.slice(1, closeIdx).trim()
    }
    candidate = candidate.slice(1).trim()
  }

  const spillUri = /^(spill:\/\/[^\s),;\]"']+)/iu.exec(candidate)?.[1]
  if (spillUri !== undefined) {
    return spillUri.replace(/\.+$/u, '')
  }

  candidate = candidate
    .replace(SPILL_PRUNER_METADATA_RE, '')
    .replace(SPILL_SIZE_METADATA_RE, '')
    .trim()

  const extMatch = SPILL_EXT_BOUNDED_PATH_RE.exec(candidate)?.[1]
  if (extMatch !== undefined) {
    return extMatch.trim()
  }

  candidate = candidate
    .replace(/\s*;.*$/u, '')
    .replace(/\.\s+(?:Read|Use|Inspect|See|Open|Call|Run|Grep|Search|Check|View|Retrieve)\b.*$/u, '')
  candidate = stripUnbalancedTrailingDelimiters(candidate)
  return candidate.replace(/\.+$/u, '').trim()
}

function extractSpillLocatorsFromText(
  text: string,
  locators: string[],
  seenLocators: Set<string>,
): void {
  SPILL_LOCATOR_RE.lastIndex = 0
  for (const match of text.matchAll(SPILL_LOCATOR_RE)) {
    const rawRemainder = match[1]
    if (rawRemainder === undefined) continue
    const locator = parseSpillLocatorRemainder(rawRemainder)
    if (locator.length > 0) {
      pushBoundedUnique(locators, seenLocators, locator, MAX_ANCHOR_SPILLS)
    }
  }
  SPILL_URI_RE.lastIndex = 0
  for (const match of text.matchAll(SPILL_URI_RE)) {
    const uri = match[0].trim().replace(/\.+$/u, '')
    if (uri.length > 0) {
      pushBoundedUnique(locators, seenLocators, uri, MAX_ANCHOR_SPILLS)
    }
  }
}

function isFileModificationToolCall(name: string, parsedArgs: unknown): boolean {
  if (!FILE_MODIFICATION_TOOL_NAMES.has(name)) return false
  if (
    name === 'str_replace_editor'
    && typeof parsedArgs === 'object'
    && parsedArgs !== null
    && 'command' in parsedArgs
    && parsedArgs.command === 'view'
  ) {
    return false
  }
  return true
}

function isPlaceholderCheckpointLine(line: string): boolean {
  return line.length === 0
    || line === SUMMARY_OPEN_TAG
    || line === SUMMARY_CLOSE_TAG
    || line === RECENT_OPEN_TAG
    || line === RECENT_CLOSE_TAG
    || line === CHECKPOINT_PREAMBLE
    || PRUNE_MARKER_LINE_RE.test(line)
}

function truncateCodePoints(text: string, maxChars: number): string {
  const points = Array.from(text)
  if (points.length <= maxChars) return text
  return `${points.slice(0, Math.max(0, maxChars - 1)).join('')}…`
}

function normalizeAnchorLine(raw: string): string {
  return truncateCodePoints(raw.replaceAll(/\s+/gu, ' ').trim(), MAX_ANCHOR_ITEM_CHARS)
}

function cleanFilePathCandidate(raw: string, allowSpaces: boolean): string {
  const trimmed = raw.trim()
  if (allowSpaces) {
    return trimmed.replaceAll(/^['"`]+|['"`]+$/gu, '').trim()
  }
  return trimmed.replaceAll(/^['"`]+|['"`.,:;)\]}]+$/gu, '')
}

function isPlausibleFilePath(raw: string, requireSeparator: boolean, allowSpaces = false): boolean {
  const trimmed = cleanFilePathCandidate(raw, allowSpaces)
  if (trimmed.length === 0 || trimmed.length > 240) return false
  if (allowSpaces ? /[\r\n\t]/u.test(trimmed) : /\s/u.test(trimmed)) return false
  if (URL_SCHEME_PREFIX_RE.test(trimmed)) return false
  if (trimmed === '.' || trimmed === '..' || trimmed === '/' || trimmed === '\\') return false
  const hasSep = trimmed.includes('/') || trimmed.includes('\\')
  if (requireSeparator) {
    return hasSep && /\.[A-Za-z0-9]{1,10}$/u.test(trimmed)
  }
  return hasSep || KNOWN_FILE_EXT_RE.test(trimmed) || KNOWN_BASENAME_RE.test(trimmed)
}

function recordFilePath(
  paths: Set<string>,
  raw: string,
  requireSeparator: boolean,
  allowSpaces = false,
): void {
  if (paths.size >= MAX_ANCHOR_FILES) return
  const cleaned = cleanFilePathCandidate(raw, allowSpaces)
  if (!isPlausibleFilePath(cleaned, requireSeparator, allowSpaces)) return
  paths.add(cleaned)
}

function extractPathsFromJsonValue(value: unknown, paths: Set<string>, depth = 0): void {
  if (depth > 3 || paths.size >= MAX_ANCHOR_FILES || value === null || value === undefined) return
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') {
        recordFilePath(paths, item, false, true)
      } else if (typeof item === 'object') {
        extractPathsFromJsonValue(item, paths, depth + 1)
      }
    }
    return
  }
  if (typeof value !== 'object') return
  for (const [key, field] of Object.entries(value)) {
    if (typeof field === 'string' && TOOL_PATH_KEYS.has(key)) {
      recordFilePath(paths, field, false, true)
    } else if (TOOL_PATH_CONTAINER_KEYS.has(key) && typeof field === 'object' && field !== null) {
      extractPathsFromJsonValue(field, paths, depth + 1)
    }
  }
}

function extractPathsFromText(text: string, paths: Set<string>): void {
  if (paths.size >= MAX_ANCHOR_FILES) return
  TEXT_FILE_PATH_RE.lastIndex = 0
  for (const match of text.matchAll(TEXT_FILE_PATH_RE)) {
    const candidate = match[1]
    if (candidate === undefined) continue
    const matchIndex = match.index
    const prefixStart = Math.max(0, matchIndex - 12)
    const preceding = text.slice(prefixStart, matchIndex + (match[0].length - candidate.length))
    if (preceding.includes('://')) continue
    recordFilePath(paths, candidate, true)
    if (paths.size >= MAX_ANCHOR_FILES) break
  }
}

function recordSymbolIdentifier(symbols: Set<string>, raw: string): void {
  if (symbols.size >= MAX_ANCHOR_SYMBOLS) return
  const candidate = raw.trim()
  if (candidate.length < 4 || candidate.length > 80) return
  if (candidate.includes('/') || candidate.includes('\\') || KNOWN_FILE_EXT_RE.test(candidate)) return
  if (!CAMEL_OR_SNAKE_SYMBOL_RE.test(candidate)) return
  symbols.add(candidate)
}

function extractSymbolsFromJsonValue(value: unknown, symbols: Set<string>, depth = 0): void {
  if (depth > 2 || symbols.size >= MAX_ANCHOR_SYMBOLS || value === null || value === undefined) return
  if (typeof value !== 'object' || Array.isArray(value)) return
  for (const [key, field] of Object.entries(value)) {
    if (typeof field === 'string' && TOOL_SYMBOL_KEYS.has(key)) {
      recordSymbolIdentifier(symbols, field)
    } else if (typeof field === 'object' && field !== null) {
      extractSymbolsFromJsonValue(field, symbols, depth + 1)
    }
  }
}

function extractSymbolsFromText(text: string, symbols: Set<string>, allowDeclared = false): void {
  if (symbols.size >= MAX_ANCHOR_SYMBOLS) return
  BACKTICK_SYMBOL_RE.lastIndex = 0
  for (const match of text.matchAll(BACKTICK_SYMBOL_RE)) {
    const symbol = match[1]
    if (symbol !== undefined) {
      recordSymbolIdentifier(symbols, symbol)
      if (symbols.size >= MAX_ANCHOR_SYMBOLS) return
    }
  }
  if (!allowDeclared) return
  DECLARED_SYMBOL_RE.lastIndex = 0
  for (const match of text.matchAll(DECLARED_SYMBOL_RE)) {
    const symbol = match[1]
    if (symbol !== undefined) {
      recordSymbolIdentifier(symbols, symbol)
      if (symbols.size >= MAX_ANCHOR_SYMBOLS) return
    }
  }
}

function pushBoundedUnique(list: string[], seen: Set<string>, item: string, maxItems: number): void {
  const normalized = normalizeAnchorLine(item)
  if (normalized.length === 0) return
  const key = normalized.toLowerCase()
  if (seen.has(key)) return
  seen.add(key)
  list.push(normalized)
  if (list.length > maxItems) {
    const dropped = list.shift()
    if (dropped !== undefined) seen.delete(dropped.toLowerCase())
  }
}

interface ToolCallOrigin {
  readonly name: string
  readonly parsedArgs: unknown
  readonly rawArgs: string
}

function isNonVerificationTool(name: string): boolean {
  const lower = name.trim().toLowerCase()
  if (lower.length === 0) return false
  if (NON_VERIFICATION_TOOL_NAMES.has(lower)) return true
  return NON_VERIFICATION_TOOL_PREFIXES.some(prefix => lower.startsWith(prefix))
}

function canToolOriginClearErrors(origin: ToolCallOrigin | undefined): boolean {
  if (origin === undefined) return true
  if (isNonVerificationTool(origin.name)) return false
  return EXEC_OR_VERIFICATION_TOOL_RE.test(origin.name.trim())
}

function extractCommandTextFromOrigin(origin: ToolCallOrigin): string {
  const { parsedArgs, rawArgs } = origin
  if (typeof parsedArgs !== 'object' || parsedArgs === null || Array.isArray(parsedArgs)) {
    return rawArgs
  }
  const parts: string[] = []
  for (const key of ['command', 'cmd', 'CommandLine', 'script', 'code']) {
    const value: unknown = Reflect.get(parsedArgs, key)
    if (typeof value === 'string' && value.trim().length > 0) {
      parts.push(value)
    }
  }
  const commands: unknown = Reflect.get(parsedArgs, 'commands')
  if (Array.isArray(commands)) {
    for (const entry of commands) {
      if (typeof entry === 'string' && entry.trim().length > 0) {
        parts.push(entry)
      } else if (typeof entry === 'object' && entry !== null) {
        const nestedCmd: unknown = Reflect.get(entry, 'command')
        if (typeof nestedCmd === 'string' && nestedCmd.trim().length > 0) {
          parts.push(nestedCmd)
        }
      }
    }
  }
  return parts.length > 0 ? parts.join('\n') : rawArgs
}

function isLinterOnlyResult(origin: ToolCallOrigin | undefined, cleanedText: string): boolean {
  if (origin !== undefined) {
    const cleanName = origin.name.trim()
    if (LINTER_TOOL_NAME_RE.test(cleanName)) return true
    const cmdText = extractCommandTextFromOrigin(origin)
    if (LINTER_SIGNAL_RE.test(cmdText) && !TYPECHECK_SIGNAL_RE.test(cmdText)) {
      return true
    }
  }
  return LINTER_SIGNAL_RE.test(cleanedText) && !TYPECHECK_SIGNAL_RE.test(cleanedText)
}

function hasPassingTestsOutcome(text: string): boolean {
  return ALL_TESTS_PASSED_RE.test(text)
    && !NEGATED_PASS_RE.test(text)
    && !NONZERO_FAILURE_RE.test(text)
}

function hasZeroErrorsOutcome(text: string): boolean {
  return ZERO_TS_ERRORS_RE.test(text)
    && !NEGATED_ZERO_ERRORS_RE.test(text)
    && !NONZERO_FAILURE_RE.test(text)
}

function hasVerifiedCheckLine(line: string): boolean {
  if (NEGATED_PASS_RE.test(line) || NEGATED_ZERO_ERRORS_RE.test(line) || NONZERO_FAILURE_RE.test(line)) {
    return false
  }
  return VERIFIED_CHECK_LINE_RE.test(line)
    || ALL_TESTS_PASSED_RE.test(line)
    || ZERO_TS_ERRORS_RE.test(line)
}

function messageSourceKind(message: RequestMessage): string | undefined {
  if (!('source' in message)) return undefined
  const source: { readonly kind: string } = message.source
  return source.kind
}

/**
 * Deterministically extract high-signal factual anchors (modified/inspected file paths,
 * open errors / failing checks, and active user constraints & decisions) from a
 * conversation span without making any LLM call. Transient `runtime-context` and
 * `avenlo-memory` recall/notice messages are ignored here (output-side decontamination)
 * while remaining verbatim in the summarization request prefix (Contract 1).
 * @param messages - Conversation messages in the span to condense.
 * @returns Deduplicated, bounded structured anchors ready for checkpoint preservation.
 */
export function extractStructuredAnchors(messages: readonly RequestMessage[]): StructuredCheckpointAnchors {
  const filePaths = new Set<string>()
  const modifiedFilePaths = new Set<string>()
  const openErrors: string[] = []
  const seenErrors = new Set<string>()
  const constraints: string[] = []
  const seenConstraints = new Set<string>()
  const verifiedChecks: string[] = []
  const seenChecks = new Set<string>()
  const spillLocators: string[] = []
  const seenSpills = new Set<string>()
  const rejectedApproaches: string[] = []
  const seenRejected = new Set<string>()
  const symbolsAndIdentifiers = new Set<string>()
  const emotionalAnchors: string[] = []
  const seenEmotional = new Set<string>()
  const nextSteps: string[] = []
  const seenNextSteps = new Set<string>()

  const removeErrorsMatching = (predicate: (entry: string) => boolean): void => {
    for (let i = openErrors.length - 1; i >= 0; i -= 1) {
      const entry = openErrors[i]
      if (entry !== undefined && predicate(entry)) {
        openErrors.splice(i, 1)
        seenErrors.delete(entry.toLowerCase())
      }
    }
  }

  const toolCallById = new Map<string, ToolCallOrigin>()
  for (const msg of messages) {
    if (msg.role === 'system' || msg.role === 'developer' || msg.role === 'tool') continue
    for (const block of msg.content) {
      if (block.type !== 'tool-call') continue
      let parsed: unknown
      try {
        parsed = JSON.parse(block.arguments)
      } catch {
        parsed = undefined
      }
      toolCallById.set(String(block.id), {
        name: block.name,
        parsedArgs: parsed,
        rawArgs: block.arguments,
      })
    }
  }

  for (const msg of messages) {
    if (msg.role === 'system' || msg.role === 'developer') continue
    if (isTransientContextMessage(msg)) continue

    const sourceKind = messageSourceKind(msg)
    const isCheckpoint = sourceKind === 'compact-checkpoint'
    const isUserAuthored = msg.role === 'user'
      && (sourceKind === undefined || USER_ANCHOR_SOURCE_KINDS.has(sourceKind))

    let combinedText = ''
    for (const block of msg.content) {
      if (block.type === 'tool-call') {
        let parsed: unknown
        let parsedOk = false
        try {
          parsed = JSON.parse(block.arguments)
          parsedOk = true
          extractPathsFromJsonValue(parsed, filePaths)
          extractSymbolsFromJsonValue(parsed, symbolsAndIdentifiers)
        } catch {
          extractPathsFromText(block.arguments, filePaths)
        }
        if (isFileModificationToolCall(block.name, parsed)) {
          if (parsedOk) {
            extractPathsFromJsonValue(parsed, modifiedFilePaths)
          } else {
            extractPathsFromText(block.arguments, modifiedFilePaths)
          }
        }
        continue
      }
      if (block.type === 'text') {
        combinedText += `${block.text}\n`
      }
    }

    extractSpillLocatorsFromText(combinedText, spillLocators, seenSpills)

    if (isCheckpoint) {
      let currentHeading: string | undefined
      const rawLines = combinedText.split(/\r?\n/u).map(line => line.trim())
      for (const line of rawLines) {
        if (isPlaceholderCheckpointLine(line)) continue
        const headingMatch = CHECKPOINT_HEADING_RE.exec(line)
        if (headingMatch?.[1] !== undefined) {
          currentHeading = headingMatch[1].trim().toLowerCase()
          continue
        }
        const bullet = line.replace(/^(?:[-*•]\s+|\d+[.)]\s+)/u, '').trim()
        if (bullet.length === 0 || EMPTY_CHECKPOINT_BULLET_RE.test(bullet)) continue

        extractPathsFromText(bullet, filePaths)
        extractSymbolsFromText(bullet, symbolsAndIdentifiers, false)

        if (currentHeading !== undefined && CHECKPOINT_FILES_HEADINGS.has(currentHeading)) {
          if (MODIFIED_CHECKPOINT_LINE_RE.test(bullet) && !UNMODIFIED_OVERRIDE_RE.test(bullet)) {
            extractPathsFromText(bullet, modifiedFilePaths)
          }
          continue
        }

        if (currentHeading !== undefined && CHECKPOINT_CONCEPTS_HEADINGS.has(currentHeading)) {
          continue
        }

        if (currentHeading !== undefined && CHECKPOINT_EMOTIONAL_HEADINGS.has(currentHeading)) {
          pushBoundedUnique(emotionalAnchors, seenEmotional, bullet, MAX_ANCHOR_EMOTIONAL)
          continue
        }

        if (currentHeading !== undefined && CHECKPOINT_NEXT_STEP_HEADINGS.has(currentHeading)) {
          pushBoundedUnique(nextSteps, seenNextSteps, bullet, MAX_ANCHOR_NEXT_STEPS)
          continue
        }

        const resolvedBullet = isResolvedCheckpointBullet(bullet)
        if (currentHeading !== undefined && CHECKPOINT_ERRORS_HEADINGS.has(currentHeading)) {
          if (REJECTED_APPROACH_RE.test(bullet)) {
            pushBoundedUnique(rejectedApproaches, seenRejected, bullet, MAX_ANCHOR_REJECTED)
          }
          if (!resolvedBullet) {
            pushBoundedUnique(openErrors, seenErrors, bullet, MAX_ANCHOR_ERRORS)
          }
          continue
        }

        if (currentHeading !== undefined && CHECKPOINT_CONTEXT_HEADINGS.has(currentHeading)) {
          if (REJECTED_APPROACH_RE.test(bullet)) {
            pushBoundedUnique(rejectedApproaches, seenRejected, bullet, MAX_ANCHOR_REJECTED)
          }
          if (VERIFIED_CHECK_LINE_RE.test(bullet) || (resolvedBullet && ALL_TESTS_PASSED_RE.test(bullet))) {
            pushBoundedUnique(verifiedChecks, seenChecks, bullet, MAX_ANCHOR_CHECKS)
          }
          if (
            (ERROR_LINE_RE.test(bullet) || UNRESOLVED_OVERRIDE_RE.test(bullet))
            && !resolvedBullet
          ) {
            pushBoundedUnique(openErrors, seenErrors, bullet, MAX_ANCHOR_ERRORS)
            continue
          }
          if (EMOTIONAL_RELATIONAL_SIGNAL_RE.test(bullet)) {
            pushBoundedUnique(emotionalAnchors, seenEmotional, bullet, MAX_ANCHOR_EMOTIONAL)
          }
          if (NEXT_STEP_OR_BLOCKER_LINE_RE.test(bullet)) {
            pushBoundedUnique(nextSteps, seenNextSteps, bullet, MAX_ANCHOR_NEXT_STEPS)
          }
          if (!resolvedBullet || CONSTRAINT_SIGNAL_RE.test(bullet) || ASSISTANT_DECISION_LINE_RE.test(bullet)) {
            pushBoundedUnique(constraints, seenConstraints, bullet, MAX_ANCHOR_CONSTRAINTS)
          }
          continue
        }

        if (currentHeading !== undefined && CHECKPOINT_FOLLOWUP_HEADINGS.has(currentHeading)) {
          if (
            (ERROR_LINE_RE.test(bullet) || UNRESOLVED_OVERRIDE_RE.test(bullet))
            && !resolvedBullet
          ) {
            pushBoundedUnique(openErrors, seenErrors, bullet, MAX_ANCHOR_ERRORS)
          }
          if (!resolvedBullet && NEXT_STEP_OR_BLOCKER_LINE_RE.test(bullet)) {
            pushBoundedUnique(nextSteps, seenNextSteps, bullet, MAX_ANCHOR_NEXT_STEPS)
          }
          if (!resolvedBullet && (CONSTRAINT_SIGNAL_RE.test(bullet) || ASSISTANT_DECISION_LINE_RE.test(bullet))) {
            pushBoundedUnique(constraints, seenConstraints, bullet, MAX_ANCHOR_CONSTRAINTS)
          }
          continue
        }

        if (!resolvedBullet && ERROR_LINE_RE.test(bullet)) {
          pushBoundedUnique(openErrors, seenErrors, bullet, MAX_ANCHOR_ERRORS)
        }
        if (REJECTED_APPROACH_RE.test(bullet)) {
          pushBoundedUnique(rejectedApproaches, seenRejected, bullet, MAX_ANCHOR_REJECTED)
        }
        if (EMOTIONAL_RELATIONAL_SIGNAL_RE.test(bullet)) {
          pushBoundedUnique(emotionalAnchors, seenEmotional, bullet, MAX_ANCHOR_EMOTIONAL)
        }
        if (!resolvedBullet && (CONSTRAINT_SIGNAL_RE.test(bullet) || ASSISTANT_DECISION_LINE_RE.test(bullet))) {
          pushBoundedUnique(constraints, seenConstraints, bullet, MAX_ANCHOR_CONSTRAINTS)
        }
      }
      continue
    }

    const cleanedText = combinedText
    extractPathsFromText(cleanedText, filePaths)
    extractSymbolsFromText(cleanedText, symbolsAndIdentifiers, msg.role === 'assistant')

    if (msg.role === 'tool') {
      const toolOrigin = toolCallById.get(String(msg.toolCallId))
      const allowErrorClearing = canToolOriginClearErrors(toolOrigin)
      const lines = cleanedText
        .split(/\r?\n/u)
        .map(line => line.trim())
        .filter(line => line.length > 0 && !PRUNE_MARKER_LINE_RE.test(line))
      const matchedErrorLines = lines.filter(line => ERROR_LINE_RE.test(line))
      if (msg.isError === true) {
        if (matchedErrorLines.length > 0) {
          for (const errLine of matchedErrorLines.slice(0, 3)) {
            pushBoundedUnique(openErrors, seenErrors, errLine, MAX_ANCHOR_ERRORS)
          }
        } else if (lines[0] !== undefined) {
          pushBoundedUnique(openErrors, seenErrors, lines[0], MAX_ANCHOR_ERRORS)
        }
      } else {
        if (matchedErrorLines.length > 0) {
          for (const errLine of matchedErrorLines.slice(0, 3)) {
            pushBoundedUnique(openErrors, seenErrors, errLine, MAX_ANCHOR_ERRORS)
          }
        } else if (allowErrorClearing) {
          for (const line of lines) {
            const passFile = PASSING_FILE_LINE_RE.exec(line)?.[1]
            if (passFile !== undefined) {
              removeErrorsMatching(entry => (
                entry.includes(passFile) && /\bFAIL\b|fail(?:ed|ing|ure)?|error|✗|×/iu.test(entry)
              ))
              pushBoundedUnique(verifiedChecks, seenChecks, line, MAX_ANCHOR_CHECKS)
            } else if (hasVerifiedCheckLine(line)) {
              pushBoundedUnique(verifiedChecks, seenChecks, line, MAX_ANCHOR_CHECKS)
            }
          }
          if (hasPassingTestsOutcome(cleanedText)) {
            removeErrorsMatching(entry => (
              /^(?:FAIL|✗|×)\s+/u.test(entry)
              || /\bfail(?:ed|ing|ure)?\b|\bAssertionError\b/iu.test(entry)
            ))
          }
          if (hasZeroErrorsOutcome(cleanedText) && !isLinterOnlyResult(toolOrigin, cleanedText)) {
            removeErrorsMatching(entry => /\berror TS\d+:/u.test(entry) || /\bTS\d{4}\b/u.test(entry))
          }
        }
      }
      continue
    }

    const lines = cleanedText
      .split(/\r?\n/u)
      .map(line => line.trim())
      .filter(line => line.length > 0)

    for (const line of lines) {
      if (ERROR_LINE_RE.test(line)) {
        pushBoundedUnique(openErrors, seenErrors, line, MAX_ANCHOR_ERRORS)
      }
      if (REJECTED_APPROACH_RE.test(line)) {
        pushBoundedUnique(rejectedApproaches, seenRejected, line, MAX_ANCHOR_REJECTED)
      }
      if (NEXT_STEP_OR_BLOCKER_LINE_RE.test(line)) {
        pushBoundedUnique(nextSteps, seenNextSteps, line, MAX_ANCHOR_NEXT_STEPS)
      }
      if (isUserAuthored) {
        const cleanedLine = line.replace(/^(?:[-*•]\s+|\d+[.)]\s+)/u, '').trim()
        if (cleanedLine.length >= 8 && CONSTRAINT_SIGNAL_RE.test(cleanedLine)) {
          pushBoundedUnique(constraints, seenConstraints, cleanedLine, MAX_ANCHOR_CONSTRAINTS)
        }
        if (cleanedLine.length >= 6 && EMOTIONAL_RELATIONAL_SIGNAL_RE.test(cleanedLine)) {
          pushBoundedUnique(emotionalAnchors, seenEmotional, cleanedLine, MAX_ANCHOR_EMOTIONAL)
        }
      } else if (msg.role === 'assistant') {
        const decision = ASSISTANT_DECISION_LINE_RE.exec(line)
        if (decision?.[1] !== undefined && decision[1].trim().length >= 8) {
          pushBoundedUnique(constraints, seenConstraints, line, MAX_ANCHOR_CONSTRAINTS)
        }
        const promise = ASSISTANT_PROMISE_LINE_RE.exec(line)
        if (promise?.[1] !== undefined && promise[1].trim().length >= 6) {
          pushBoundedUnique(emotionalAnchors, seenEmotional, line, MAX_ANCHOR_EMOTIONAL)
        }
      }
    }
  }

  return {
    filePaths: [...filePaths],
    openErrors,
    constraintsAndDecisions: constraints,
    ...(modifiedFilePaths.size === 0 ? {} : { modifiedFilePaths: [...modifiedFilePaths] }),
    ...(verifiedChecks.length === 0 ? {} : { verifiedChecks }),
    ...(spillLocators.length === 0 ? {} : { spillLocators }),
    ...(rejectedApproaches.length === 0 ? {} : { rejectedApproaches }),
    ...(symbolsAndIdentifiers.size === 0 ? {} : { symbolsAndIdentifiers: [...symbolsAndIdentifiers] }),
    ...(emotionalAnchors.length === 0 ? {} : { emotionalAndRelationalAnchors: emotionalAnchors }),
    ...(nextSteps.length === 0 ? {} : { nextSteps }),
  }
}

/**
 * Render non-empty structured checkpoint anchors as a compact factual checklist
 * appended to the engineering compaction instruction, bounded by an independent
 * hard character quota (`maxChars`, default {@link MAX_ANCHOR_BLOCK_CHARS}).
 * @param anchors - Deterministically extracted anchors from {@link extractStructuredAnchors}.
 * @param maxChars - Independent hard character ceiling on the formatted anchor block.
 * @returns Formatted Markdown anchor block within `maxChars`, or an empty string when no anchors exist.
 */
export function formatStructuredAnchors(
  anchors: StructuredCheckpointAnchors,
  maxChars: number = MAX_ANCHOR_BLOCK_CHARS,
): string {
  const modifiedFilePaths = anchors.modifiedFilePaths ?? []
  const verifiedChecks = anchors.verifiedChecks ?? []
  const spillLocators = anchors.spillLocators ?? []
  const rejectedApproaches = anchors.rejectedApproaches ?? []
  const symbolsAndIdentifiers = anchors.symbolsAndIdentifiers ?? []
  const emotionalAndRelationalAnchors = anchors.emotionalAndRelationalAnchors ?? []
  const nextSteps = anchors.nextSteps ?? []
  if (
    anchors.filePaths.length === 0
    && anchors.openErrors.length === 0
    && anchors.constraintsAndDecisions.length === 0
    && modifiedFilePaths.length === 0
    && verifiedChecks.length === 0
    && spillLocators.length === 0
    && rejectedApproaches.length === 0
    && symbolsAndIdentifiers.length === 0
    && emotionalAndRelationalAnchors.length === 0
    && nextSteps.length === 0
  ) {
    return ''
  }
  const lines: string[] = [
    'Extracted factual anchors from the span above (verify and retain every still-relevant item in the sections above; omit any item already resolved or superseded):',
  ]
  if (anchors.filePaths.length > 0) {
    lines.push(`- Modified/inspected files: ${anchors.filePaths.join(', ')}`)
  }
  if (modifiedFilePaths.length > 0) {
    lines.push(`- Modified files (edited/written): ${modifiedFilePaths.join(', ')}`)
  }
  if (symbolsAndIdentifiers.length > 0) {
    lines.push(`- Key symbols/identifiers: ${symbolsAndIdentifiers.join(', ')}`)
  }
  if (anchors.openErrors.length > 0) {
    lines.push('- Open errors / failing checks:')
    for (const err of anchors.openErrors) {
      lines.push(`  - ${err}`)
    }
  }
  if (verifiedChecks.length > 0) {
    lines.push('- Verified passing checks:')
    for (const check of verifiedChecks) {
      lines.push(`  - ${check}`)
    }
  }
  if (anchors.constraintsAndDecisions.length > 0) {
    lines.push('- Active user constraints & decisions:')
    for (const item of anchors.constraintsAndDecisions) {
      lines.push(`  - ${item}`)
    }
  }
  if (emotionalAndRelationalAnchors.length > 0) {
    lines.push('- User preferences, emotional & relational continuity:')
    for (const item of emotionalAndRelationalAnchors) {
      lines.push(`  - ${item}`)
    }
  }
  if (nextSteps.length > 0) {
    lines.push('- Open blockers & next steps:')
    for (const item of nextSteps) {
      lines.push(`  - ${item}`)
    }
  }
  if (spillLocators.length > 0) {
    lines.push(`- Spilled output locators (preserve for on-demand rehydration): ${spillLocators.join(', ')}`)
  }
  if (rejectedApproaches.length > 0) {
    lines.push('- Rejected / abandoned approaches (do not retry):')
    for (const item of rejectedApproaches) {
      lines.push(`  - ${item}`)
    }
  }
  const joined = lines.join('\n')
  const limit = Math.max(0, Math.trunc(maxChars))
  if (limit === 0) return ''
  return truncateCodePoints(joined, limit)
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
