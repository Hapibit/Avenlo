/**
 * Default one-shot summarization and durable checkpoint framing.
 *
 * @module @deepseek-ai/dsh-compaction-basic/summarizer
 */

import type { Context } from '@deepseek-ai/cordis'
import { contentHasImage, BlockAssembler, LlmError } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type {
  ContentBlock, FinishReason, GenerateOptions, LlmResolvedModelInfo, Message, ReasoningEffortId, RequestMessage, TokenUsage, ToolSchema,
} from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CompactionFoldMode } from './agent-fold.ts'

interface SummaryConfig {
  readonly summarizationProvider: string
  readonly summarizationModel: string
  readonly maxTokens: number
}

/** Tags wrapping the structured summary inside the landed checkpoint node. */
const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'
const LOW_REASONING_EFFORT_ORDER = ['off', 'none', 'minimal', 'low'] as const

/** Pick the lowest selectable reasoning effort advertised by the target model. */
function pickLowReasoningEffort(modelInfo: Readonly<LlmResolvedModelInfo> | undefined): ReasoningEffortId | undefined {
  const efforts = modelInfo?.reasoning?.efforts
  if (efforts === undefined || efforts.length === 0) return undefined
  for (const preferred of LOW_REASONING_EFFORT_ORDER) {
    const match = efforts.find(effort => effort.id === preferred)
    if (match !== undefined) return match.id
  }
  return efforts[0]?.id
}

/**
 * The summarization directive, delivered as the FINAL user message after the
 * replayed conversation rather than as a distinct summarizer system prompt.
 * Keeping the conversation's own system prompt, tools, and message prefix in
 * front of it makes the auxiliary call a genuine prefix of the last routed
 * request, so the provider's KV cache is reused instead of invalidated.
 */
const COMPACTION_INSTRUCTION = [
  'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.',
  '',
  'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.',
  '',
  '## Primary Request and Intent',
  "- [the user's original and evolving goals; quote verbatim where the exact wording matters]",
  '',
  '## Key Technical Concepts',
  '- [technologies, frameworks, patterns, and conventions in play]',
  '',
  '## Files and Code',
  '- [exact path: modified/inspected status, why it matters, key changes or snippets]',
  '',
  '## Errors and Fixes',
  '- [error or failing check: open vs resolved status, how it was resolved, plus any related user feedback]',
  '',
  '## Pending Jobs',
  '- [explicitly requested work not yet completed]',
  '',
  '## Current Work',
  '- [precisely what was in progress at this checkpoint]',
  '',
  '## Next Step',
  '- [the single next action, directly in line with the most recent request, or "(none)"]',
  '',
  '## Critical Context',
  '- [active user constraints, decisions and their rationale, user preferences, open questions, data needed to continue]',
  '',
  'Rules:',
  '- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.',
  '- Preserve exact file paths or locators of any spilled or persisted tool outputs so later turns can inspect the raw output on demand.',
  '- Capture user feedback and explicit instructions faithfully, especially corrections.',
  '- Do NOT mention this summarization request or that the context was compacted.',
  '- Output only the checkpoint text: do not call any tool or take any other action.',
  `- If the conversation already contains a ${SUMMARY_OPEN_TAG} block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.`,
].join('\n')

/**
 * Companion / study Chinese-preserving compaction directive used ONLY for pure
 * non-coding Chinese companion or study conversations (no tool calls or code
 * files), avoiding loss of emotional arc, promises, and study reasoning when
 * forced into English engineering prose.
 */
const COMPANION_STUDY_COMPACTION_INSTRUCTION = [
  '你现在作为对话上下文压缩引擎，请将上面的中文陪伴/学习对话浓缩为结构化检查点，帮助后续模型无缝延续对话，绝不丢失关键情感脉络、共同约定或学习推导卡点。',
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
  '- 严禁提及本压缩指令或“上下文已压缩”。',
  '- 只输出检查点文本，不要调用任何工具。',
  `- 如果上文已包含 ${SUMMARY_OPEN_TAG} 块，它是先前的检查点：请保留仍有效的事实与约定，移除已过期或已解决内容，将新进展合并为单一最新检查点。`,
].join('\n')

/**
 * Granular subtask-folding directive (`AgentFold`) for condensing a single completed
 * engineering subtask span in place without touching active recent turns.
 */
const GRANULAR_COMPACTION_INSTRUCTION = [
  'You are acting as a granular subtask-folding engine (AgentFold) for this AI coding assistant. Condense ONLY the completed subtask span ABOVE into a tight, faithful subtask record so later steps retain every outcome while dropping noisy raw tool output and dead-end exploration.',
  '',
  'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets. Write "(none)" for an empty section — never drop a section.',
  '',
  '## Subtask Goal',
  '- [what this completed subtask set out to inspect, verify, or change]',
  '',
  '## Actions and Files',
  '- [exact file paths, commands run, symbols inspected or edited]',
  '',
  '## Outcome and Decisions',
  '- [verified results, errors resolved, key technical decisions, user constraints or corrections]',
  '',
  '## Artifacts and Open Follow-ups',
  '- [remaining follow-up items or identifiers needed by subsequent turns, or "(none)"]',
  '',
  'Rules:',
  '- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, and test outcomes.',
  '- Preserve exact file paths or locators of any spilled or persisted tool outputs so later turns can inspect the raw output on demand.',
  '- Drop repetitive raw file listings, raw logs, and abandoned detours once their conclusion is captured.',
  '- Do NOT mention this folding request or that context was compacted.',
  '- Output only the subtask record text: do not call any tool.',
].join('\n')

/**
 * Granular Chinese companion/study subtask-folding directive for a single completed
 * non-coding dialogue span.
 */
const COMPANION_STUDY_GRANULAR_INSTRUCTION = [
  '你现在作为单段话题折叠引擎，请仅将上面的这段已完成中文陪伴/学习对话浓缩为紧凑记录，保留核心结论、情绪与约定，同时省去冗余来回过程。',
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
  '- 严禁提及本折叠指令或“上下文已压缩”。',
  '- 只输出记录文本，不要调用任何工具。',
].join('\n')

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
    .replaceAll(/^##\s+[A-Za-z &]+[ \t]*\r?$/gmu, '')
    .replaceAll(COMPANION_CHECKPOINT_HEADING_RE, '')
    .replaceAll(/^-\s*(?:（无）|\(无\)|\(none\))[ \t]*\r?$/gmu, '')
}

/**
 * Deterministically extracted structural anchors from a conversation span
 * so compacted checkpoints preserve exact file paths, open errors, and user constraints.
 */
export interface StructuredCheckpointAnchors {
  /** Deduplicated modified or inspected file paths observed in tool calls or text. */
  readonly filePaths: readonly string[]
  /** Deduplicated open error diagnostics or failing check outcomes observed in the span. */
  readonly openErrors: readonly string[]
  /** Deduplicated active user constraints, requirements, and explicit decisions. */
  readonly constraintsAndDecisions: readonly string[]
}

const MAX_ANCHOR_FILES = 24
const MAX_ANCHOR_ERRORS = 10
const MAX_ANCHOR_CONSTRAINTS = 10
const MAX_ANCHOR_ITEM_CHARS = 180

const USER_ANCHOR_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'user',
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

const TEXT_FILE_PATH_RE = new RegExp([
  '(?:^|[\\s`\'\"(\\[,;:（【《「，。、；：\\u4e00-\\u9fff])',
  String.raw`((?:\.\.?\/|\/|[A-Za-z]:\\)?(?:[\w@.-]+[\\/])+[\w.-]+\.[A-Za-z0-9]{1,10})`,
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
const ZERO_TS_ERRORS_RE = /\b0 errors?\b/iu
const CONSTRAINT_SIGNAL_RE = new RegExp([
  String.raw`\b(?:must(?:\s+not)?|never|do not|don't|cannot|can't|only|strictly|require(?:d|s)?|constraint`,
  String.raw`|non-negotiable|keep|preserve|avoid|forbidden|prohibit(?:ed)?|backwards?[- ]compatib\w*`,
  String.raw`|decided|decision|instead of|make sure|ensure)\b`,
  String.raw`|(?:必须|不要|不能|严禁|禁止|不可|只允许|仅修改|不得|约束|硬性|决定|改为|改用|保持兼容|向后兼容|确保|务必|不要改)`,
].join(''), 'iu')
const ASSISTANT_DECISION_LINE_RE = /^(?:Decision|Architecture decision|Constraint|决定|决策|约束)\s*[:：]\s*(.+)$/iu

function truncateCodePoints(text: string, maxChars: number): string {
  const points = Array.from(text)
  if (points.length <= maxChars) return text
  return `${points.slice(0, Math.max(0, maxChars - 1)).join('')}…`
}

function normalizeAnchorLine(raw: string): string {
  return truncateCodePoints(raw.replaceAll(/\s+/gu, ' ').trim(), MAX_ANCHOR_ITEM_CHARS)
}

function isPlausibleFilePath(raw: string, requireSeparator: boolean): boolean {
  const trimmed = raw.trim().replaceAll(/^['"`]+|['"`.,:;)\]}]+$/gu, '')
  if (trimmed.length === 0 || trimmed.length > 240) return false
  if (/\s/u.test(trimmed) || URL_SCHEME_PREFIX_RE.test(trimmed)) return false
  if (trimmed === '.' || trimmed === '..' || trimmed === '/' || trimmed === '\\') return false
  const hasSep = trimmed.includes('/') || trimmed.includes('\\')
  if (requireSeparator) {
    return hasSep && /\.[A-Za-z0-9]{1,10}$/u.test(trimmed)
  }
  return hasSep || KNOWN_FILE_EXT_RE.test(trimmed) || KNOWN_BASENAME_RE.test(trimmed)
}

function recordFilePath(paths: Set<string>, raw: string, requireSeparator: boolean): void {
  if (paths.size >= MAX_ANCHOR_FILES) return
  const cleaned = raw.trim().replaceAll(/^['"`]+|['"`.,:;)\]}]+$/gu, '')
  if (!isPlausibleFilePath(cleaned, requireSeparator)) return
  paths.add(cleaned)
}

function extractPathsFromJsonValue(value: unknown, paths: Set<string>, depth = 0): void {
  if (depth > 3 || paths.size >= MAX_ANCHOR_FILES || value === null || value === undefined) return
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') {
        recordFilePath(paths, item, false)
      } else if (typeof item === 'object') {
        extractPathsFromJsonValue(item, paths, depth + 1)
      }
    }
    return
  }
  if (typeof value !== 'object') return
  for (const [key, field] of Object.entries(value)) {
    if (typeof field === 'string' && TOOL_PATH_KEYS.has(key)) {
      recordFilePath(paths, field, false)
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

function messageSourceKind(message: Message): string | undefined {
  if (!('source' in message)) return undefined
  const source: { readonly kind: string } = message.source
  return source.kind
}

/**
 * Deterministically extract high-signal factual anchors (modified/inspected file paths,
 * open errors / failing checks, and active user constraints & decisions) from a
 * conversation span without making any LLM call.
 * @param messages - Conversation messages in the span to condense.
 * @returns Deduplicated, bounded structured anchors ready for checkpoint preservation.
 */
export function extractStructuredAnchors(messages: readonly Message[]): StructuredCheckpointAnchors {
  const filePaths = new Set<string>()
  const openErrors: string[] = []
  const seenErrors = new Set<string>()
  const constraints: string[] = []
  const seenConstraints = new Set<string>()

  const removeErrorsMatching = (predicate: (entry: string) => boolean): void => {
    for (let i = openErrors.length - 1; i >= 0; i -= 1) {
      const entry = openErrors[i]
      if (entry !== undefined && predicate(entry)) {
        openErrors.splice(i, 1)
        seenErrors.delete(entry.toLowerCase())
      }
    }
  }

  for (const msg of messages) {
    if (msg.role === 'system' || msg.role === 'developer') continue

    const sourceKind = messageSourceKind(msg)
    const isCheckpoint = sourceKind === 'compact-checkpoint'
    const isUserAuthored = msg.role === 'user'
      && (sourceKind === undefined || USER_ANCHOR_SOURCE_KINDS.has(sourceKind))

    let combinedText = ''
    for (const block of msg.content) {
      if (block.type === 'tool-call') {
        try {
          const parsed: unknown = JSON.parse(block.arguments)
          extractPathsFromJsonValue(parsed, filePaths)
        } catch {
          extractPathsFromText(block.arguments, filePaths)
        }
        continue
      }
      if (block.type === 'text') {
        combinedText += `${block.text}\n`
      }
    }

    const cleanedText = isCheckpoint ? stripCheckpointScaffolding(combinedText) : combinedText
    extractPathsFromText(cleanedText, filePaths)

    if (msg.role === 'tool') {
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
        } else {
          for (const line of lines) {
            const passFile = PASSING_FILE_LINE_RE.exec(line)?.[1]
            if (passFile !== undefined) {
              removeErrorsMatching(entry => entry.includes(passFile) && /\bFAIL\b|failed|✗|×/iu.test(entry))
            }
          }
          if (ALL_TESTS_PASSED_RE.test(cleanedText)) {
            removeErrorsMatching(entry => /^(?:FAIL|✗|×)\s+/u.test(entry) || /\bfailed\b/iu.test(entry))
          }
          if (ZERO_TS_ERRORS_RE.test(cleanedText)) {
            removeErrorsMatching(entry => /\berror TS\d+:/u.test(entry))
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
      if (ERROR_LINE_RE.test(line) && !isCheckpoint) {
        pushBoundedUnique(openErrors, seenErrors, line, MAX_ANCHOR_ERRORS)
      }
      if (isUserAuthored) {
        const cleanedLine = line.replace(/^(?:[-*•]\s+|\d+[.)]\s+)/u, '').trim()
        if (cleanedLine.length >= 8 && CONSTRAINT_SIGNAL_RE.test(cleanedLine)) {
          pushBoundedUnique(constraints, seenConstraints, cleanedLine, MAX_ANCHOR_CONSTRAINTS)
        }
      } else if (msg.role === 'assistant') {
        const decision = ASSISTANT_DECISION_LINE_RE.exec(line)
        if (decision?.[1] !== undefined && decision[1].trim().length >= 8) {
          pushBoundedUnique(constraints, seenConstraints, line, MAX_ANCHOR_CONSTRAINTS)
        }
      }
    }
  }

  return {
    filePaths: [...filePaths],
    openErrors,
    constraintsAndDecisions: constraints,
  }
}

/**
 * Render non-empty structured checkpoint anchors as a compact factual checklist
 * appended to the engineering compaction instruction.
 * @param anchors - Deterministically extracted anchors from {@link extractStructuredAnchors}.
 * @returns Formatted Markdown anchor block, or an empty string when no anchors exist.
 */
export function formatStructuredAnchors(anchors: StructuredCheckpointAnchors): string {
  if (
    anchors.filePaths.length === 0
    && anchors.openErrors.length === 0
    && anchors.constraintsAndDecisions.length === 0
  ) {
    return ''
  }
  const lines: string[] = [
    'Extracted factual anchors from the span above (verify and retain every still-relevant item in the sections above; omit any item already resolved or superseded):',
  ]
  if (anchors.filePaths.length > 0) {
    lines.push(`- Modified/inspected files: ${anchors.filePaths.join(', ')}`)
  }
  if (anchors.openErrors.length > 0) {
    lines.push('- Open errors / failing checks:')
    for (const err of anchors.openErrors) {
      lines.push(`  - ${err}`)
    }
  }
  if (anchors.constraintsAndDecisions.length > 0) {
    lines.push('- Active user constraints & decisions:')
    for (const item of anchors.constraintsAndDecisions) {
      lines.push(`  - ${item}`)
    }
  }
  return lines.join('\n')
}

/**
 * Select the compaction instruction template based on the shadowed conversation span.
 * Defaults to the English engineering template for all coding, engineering-tool, or English sessions;
 * switches to the Chinese companion/study template only for pure Chinese companion/study dialogue
 * (ignoring static system prompts and allowing memory/companion read tools).
 * @param messages - Shadowed conversation messages (including optional system prompt).
 * @param foldMode - `'deep'` for full checkpoint consolidation (default) or `'granular'` for single completed subtask folding.
 * @returns Compaction instruction string appended as the final user turn.
 */
export function selectCompactionInstruction(
  messages: readonly Message[],
  foldMode: CompactionFoldMode = 'deep',
): string {
  let cjkChars = 0
  let latinChars = 0
  let hasCompanionOrStudySignal = false
  const allowedToolCallIds = new Set<string>()

  const isGranular = foldMode === 'granular'
  const engineeringPrompt = isGranular ? GRANULAR_COMPACTION_INSTRUCTION : COMPACTION_INSTRUCTION
  const companionPrompt = isGranular ? COMPANION_STUDY_GRANULAR_INSTRUCTION : COMPANION_STUDY_COMPACTION_INSTRUCTION

  const withEngineeringAnchors = (): string => {
    const anchorBlock = formatStructuredAnchors(extractStructuredAnchors(messages))
    return anchorBlock.length === 0 ? engineeringPrompt : `${engineeringPrompt}\n\n${anchorBlock}`
  }

  for (const msg of messages) {
    if (msg.role === 'system' || msg.role === 'developer') continue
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
    return companionPrompt
  }
  return withEngineeringAnchors()
}

/** Framing that makes the replacement user message established context. */
const CHECKPOINT_PREAMBLE =
  'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.'

/**
 * The replayed conversation surface the summarizer condenses. Reproducing the
 * last routed request's system prompt, tools, and leading messages verbatim
 * lets the auxiliary call reuse the provider's warm prefix cache; the trailing
 * compaction instruction is then the only novel input.
 */
export interface SummarizationInput {
  /** The conversation's tool schemas, reused for prefix-cache alignment; absent when the request carried none. */
  readonly tools?: readonly ToolSchema[]
  /** The derived system head, when present, followed by the shadowed region in surface order. */
  readonly messages: readonly Message[]
  /** Optional AgentFold granularity directive (`'granular'` for single-subtask folding, `'deep'` default). */
  readonly foldMode?: CompactionFoldMode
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
 * the conversation prefix, then append the compaction instruction as the final
 * user message so the provider's warm prefix cache is reused.
 * @param ctx - context providing the LLM service.
 * @param config - resolved backend configuration.
 * @param input - replayed conversation prefix (system, tools, and leading messages) to condense.
 * @param agent - supplies routed-model history, fallback model, and session id.
 * @param signal - optional cancellation forwarded to the adapter.
 * @returns safe text-only summary blocks and the exact call envelope and output.
 */
export async function summarizeWithLlm(
  ctx: Context,
  config: SummaryConfig,
  input: SummarizationInput,
  agent: Agent,
  signal?: AbortSignal,
): Promise<SummaryResult> {
  const latest = agent.session.requestHeader()?.config
  const configured = config.summarizationProvider.length === 0
    ? undefined
    : { provider: config.summarizationProvider, model: config.summarizationModel }
  const agentTarget = agent.options.provider !== undefined
    && agent.options.provider.length > 0
    && agent.options.model !== undefined
    && agent.options.model.length > 0
    ? { provider: agent.options.provider, model: agent.options.model }
    : undefined
  const target = configured ?? latest ?? agentTarget
  if (target === undefined) {
    throw new Error(
      'no provider/model available for summarization: set both BasicCompactionConfig summarization fields, route one request, or set both AgentOptions fields',
    )
  }

  let modelInfo: LlmResolvedModelInfo | undefined
  try {
    modelInfo = await ctx.llm.resolveModelInfo(target.provider, target.model, signal)
  } catch (error: unknown) {
    if (signal?.aborted) throw error
    // Mocks or unregistered routes may not expose model metadata; fall back to configured defaults.
  }
  const modelMaxTokens = modelInfo?.defaultMaxTokens
  const maxTokens = typeof modelMaxTokens === 'number' && Number.isInteger(modelMaxTokens) && modelMaxTokens > 0
    ? Math.min(config.maxTokens, modelMaxTokens)
    : config.maxTokens
  const reasoningEffort = pickLowReasoningEffort(modelInfo)

  const instruction = selectCompactionInstruction(input.messages, input.foldMode)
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
    ...reasoningEffort === undefined ? {} : { reasoningEffort },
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
 * Wrap raw summary blocks in the durable checkpoint framing.
 * @param summary - safe text-only model output.
 * @returns content for the synthesized replacement user message.
 */
export function frameSummary(summary: readonly ContentBlock[]): ContentBlock[] {
  return [
    { type: 'text', text: `${CHECKPOINT_PREAMBLE}\n\n${SUMMARY_OPEN_TAG}` },
    ...summary,
    { type: 'text', text: SUMMARY_CLOSE_TAG },
  ]
}

/** Map a terminal summarization finish to its fail-closed error. */
function finishError(finish: FinishReason): Error | undefined {
  switch (finish.kind) {
    case 'error':
    case 'aborted': {
      return new LlmError(finish.failure.message, finish.failure.code, finish.failure)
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
