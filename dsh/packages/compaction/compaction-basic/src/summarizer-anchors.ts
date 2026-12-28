/**
 * Deterministic structured checkpoint anchor extraction for compaction
 * checkpoints (Contract 4).
 *
 * @module @deepseek-ai/dsh-compaction-basic/summarizer-anchors
 */

import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import {
  CHECKPOINT_PREAMBLE, RECENT_CLOSE_TAG, RECENT_OPEN_TAG, SUMMARY_CLOSE_TAG, SUMMARY_OPEN_TAG,
  truncateCodePoints, type StructuredCheckpointAnchors,
} from './summarizer-anchors-format.ts'

export {
  ANCHOR_HEADER, buildAnchorSectionSpecs, CHECKPOINT_PREAMBLE, codePointLength, formatStructuredAnchors,
  MAX_ANCHOR_BLOCK_CHARS, RECENT_CLOSE_TAG, RECENT_OPEN_TAG, SUMMARY_CLOSE_TAG, SUMMARY_OPEN_TAG,
  truncateCodePoints,
} from './summarizer-anchors-format.ts'
export type {
  AnchorSectionSpec, AnchorSectionStyle, AnchorSectionTier, StructuredCheckpointAnchors,
} from './summarizer-anchors-format.ts'

/** Maximum number of emotional/relational continuity anchors retained per compaction span. */
export const MAX_ANCHOR_EMOTIONAL = 8

const MAX_ANCHOR_FILES = 24
const MAX_ANCHOR_ERRORS = 10
const MAX_ANCHOR_CONSTRAINTS = 10
const MAX_ANCHOR_CHECKS = 8
const MAX_ANCHOR_SPILLS = 12
const MAX_ANCHOR_REJECTED = 8
const MAX_ANCHOR_SYMBOLS = 12
const MAX_ANCHOR_NEXT_STEPS = 4
const MAX_ANCHOR_ITEM_CHARS = 180
const MAX_SPILL_REMAINDER_CHARS = 2_048

const FILE_MODIFICATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  'edit', 'write', 'edit_file', 'write_file', 'str_replace_editor',
  'apply_patch', 'patch_file', 'delete_file', 'avenlo_graph_write', 'avenlo_graph_patch',
])
const USER_ANCHOR_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'user', 'user-question-reply', 'im', 'avenlo-pet', 'avenlo-voice', 'goal', 'schedule', 'test',
])
const TOOL_PATH_KEYS: ReadonlySet<string> = new Set([
  'path', 'filePath', 'file_path', 'targetPath', 'target_path', 'sourcePath', 'source_path',
  'destPath', 'dest_path', 'file', 'filename', 'TargetFile', 'AbsolutePath', 'Path',
])
const TOOL_PATH_CONTAINER_KEYS: ReadonlySet<string> = new Set(['files', 'paths', 'edits', 'targets'])
const TOOL_SYMBOL_KEYS: ReadonlySet<string> = new Set(['symbol', 'symbolName', 'functionName', 'className', 'methodName'])
const COMMAND_ARG_KEYS = ['command', 'cmd', 'CommandLine', 'script', 'code'] as const

const TEXT_FILE_PATH_RE = new RegExp([
  '(?:^|[\\s`\'"(\\[,;:（【《「，。、；：\\u4e00-\\u9fff])',
  String.raw`((?:(?:\.\.?[\\/]|[\\/]|[A-Za-z]:[\\/])(?:[\w@.-]+[\\/])*|(?:[\w@.-]+[\\/])+)[\w.-]+\.[A-Za-z0-9]{1,10})`,
  '(?=$|[\\s`\'")\\],;:!?(\\[{。，、；：）】》」\\u4e00-\\u9fff]|\\.(?!\\w))',
].join(''), 'gu')
const KNOWN_FILE_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|json|yaml|yml|md|py|go|rs|java|sql|css|scss|html|vue|svelte|toml|sh|ps1|c|cpp|h|log|txt)$/iu
const KNOWN_BASENAME_RE =
  /^(?:Makefile|Dockerfile|package\.json|tsconfig(?:\.[a-z]+)?\.json|Cargo\.toml|go\.mod|pyproject\.toml)$/u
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
const NEGATED_PASS_RE =
  /\b(?:not\s+all\s+tests\s+passed|tests?\s+(?:did\s+not|didn't|failed\s+to)\s+pass|no\s+tests?\s+passed|0\s+passed)\b/iu
const NONZERO_FAILURE_RE = /\b[1-9]\d*\s+(?:failed|errors?)\b/iu
const ZERO_TS_ERRORS_RE = /\b0 errors?\b/iu
const NEGATED_ZERO_ERRORS_RE = /\b(?:not|never|except|>|above)\s+0\s+errors?\b/iu
const LINTER_SIGNAL_RE =
  /\b(?:oxlint|eslint|biome|ruff|stylelint|lint(?:er|ing)?)\b|\b\d+\s+warnings?\s+and\s+0\s+errors?\b|\b0\s+errors?,\s*\d+\s+warnings?\b/iu
const TYPECHECK_SIGNAL_RE = /\b(?:tsc|tsgo|typecheck|typescript)\b|\berror TS\d+:/iu
const FAIL_OR_ERROR_ENTRY_RE = /\bFAIL\b|fail(?:ed|ing|ure)?|error|✗|×/iu
const TEST_FAILURE_ENTRY_RE = /^(?:FAIL|✗|×)\s+|\bfail(?:ed|ing|ure)?\b|\bAssertionError\b/iu
const TS_ERROR_ENTRY_RE = /\berror TS\d+:|\bTS\d{4}\b/u

const NON_VERIFICATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read', 'read_file', 'view_file', 'view_file_outline', 'view_code_item', 'list_dir', 'ls',
  'find_by_name', 'grep', 'grep_search', 'ripgrep', 'glob', 'edit', 'edit_file',
  'replace_file_content', 'multi_replace_file_content', 'write', 'write_file', 'write_to_file',
  'create_file', 'delete_file', 'apply_edits', 'apply_patch', 'patch_file', 'str_replace_editor',
  'web_fetch', 'web_search', 'search_web', 'read_url_content', 'send_message', 'todo_write',
  'get_goal', 'avenlo_tools_search', 'avenlo_readonly_ptc', 'avenlo_graph_read',
  'avenlo_graph_write', 'avenlo_graph_patch', 'avenlo_explain_widget',
])
const NON_VERIFICATION_TOOL_PREFIXES = [
  'avenlo_memory_', 'avenlo_recent_', 'avenlo_companion_', 'avenlo_pet_', 'avenlo_study_', 'avenlo_kb_',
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
const VERIFIED_CHECK_SUBJECT_RE = /\b(?:tests?|typecheck|tsc|lint|oxlint|build|check|verify-[\w-]+(?:\.[\w-]+)*)\b/iu
const VERIFIED_CHECK_OUTCOME_RE = /\b(?:passed|passing|succeeded|0 errors?|0 failed)\b/giu
// Factored common `Full\s+` prefix lets Irregexp skip non-matching spans via literal scan.
const SPILL_LOCATOR_RE =
  /Full\s+(?:(?:formatted|grep|sorted)\s+result\s+stored\s+at|tool\s+output\s+saved\s+at|output\s+saved)\s*:\s*([^\r\n]+)/giu
const SPILL_URI_RE = /\bspill:\/\/[^\s),;\]"']+/giu
const SPILL_URI_PREFIX_RE = /^(spill:\/\/[^\s),;\]"']+)/iu
const SPILL_PRUNER_PAREN_RE = /\(\d+\s+lines?,\s*\d+\s+bytes?\b/iyu
const SPILL_SIZE_PAREN_RE = /\(\d+(?:\.\d+)?\s*(?:B|KB|MB|GB|bytes?)\)/iyu
const SPILL_EXT_FOLLOWUP_WORD_RE = /(?:Read|Use|Inspect|See|Open)\b/yu
const SPILL_FOLLOWUP_WORD_RE = /(?:Read|Use|Inspect|See|Open|Call|Run|Grep|Search|Check|View|Retrieve)\b/yu
const BULLET_PREFIX_RE = /^(?:[-*•]\s+|\d+[.)]\s+)/u
const WHITESPACE_RUN_RE = /\s+/gu
const CTRL_WHITESPACE_RE = /[\r\n\t]/u
const ANY_WHITESPACE_RE = /\s/u
const PATH_EXT_RE = /\.[A-Za-z0-9]{1,10}$/u
const BACKTICK_SYMBOL_RE = /`([A-Za-z_][A-Za-z0-9_]{3,60}(?:\.[A-Za-z_][A-Za-z0-9_]{1,40})?)`/gu
const DECLARED_SYMBOL_RE =
  /\b(?:export\s+(?:async\s+)?(?:function|class|interface|type|const)|function|class|interface)\s+([A-Za-z_][A-Za-z0-9_]{3,60})\b/gu
const CAMEL_OR_SNAKE_SYMBOL_RE = /(?:[a-z][A-Z]|^[A-Z][a-z]+[A-Z]|_)/u
const EMOTIONAL_RELATIONAL_SIGNAL_RE = new RegExp([
  String.raw`\b(?:call me|prefer(?:ence|s|red)?|my favorite|please always|remember (?:that )?i`,
  String.raw`|feeling (?:stressed|tired|exhausted|anxious|worried|frustrated|overwhelmed|happy|relieved|excited|sad)`,
  String.raw`|burnout|i promise|we agreed|let's promise|shared promise|celebrate together)\b`,
  String.raw`|(?:叫我|称呼我|更喜欢|偏好|习惯用|希望你(?:一直|以后|记住)|心情|难过|开心|焦虑|疲惫|累了|崩溃`,
  String.raw`|压力(?:好?大|很大)|委屈|安慰|约定好?|答应你?|说好了|别忘了我们|共同约定|一起庆祝|一起复盘|纪念日|生日)`,
].join(''), 'iu')
const ASSISTANT_PROMISE_LINE_RE = /^(?:Promise|Commitment|Shared commitment|约定|承诺)\s*[:：]\s*(.+)$/iu
const NEXT_STEP_OR_BLOCKER_LINE_RE = /^(?:Next step|Blocker|Open blocker|Remaining blocker|下一步|阻塞|卡点)\s*[:：]\s*(.+)$/iu
const CHECKPOINT_HEADING_RE = /^##\s+(.+)$/u

const CHECKPOINT_FILES_HEADINGS: ReadonlySet<string> = new Set(['files and code', 'actions and files'])
const CHECKPOINT_CONCEPTS_HEADINGS: ReadonlySet<string> = new Set(['key technical concepts'])
const CHECKPOINT_ERRORS_HEADINGS: ReadonlySet<string> = new Set(['errors and fixes'])
const CHECKPOINT_CONTEXT_HEADINGS: ReadonlySet<string> = new Set(['critical context', 'outcome and decisions', '关键上下文'])
const CHECKPOINT_FOLLOWUP_HEADINGS: ReadonlySet<string> = new Set(['pending jobs', 'artifacts and open follow-ups', '待跟进事项'])
const CHECKPOINT_NEXT_STEP_HEADINGS: ReadonlySet<string> = new Set(['next step', '下一步衔接', '留待后续衔接'])
const CHECKPOINT_EMOTIONAL_HEADINGS: ReadonlySet<string> = new Set([
  '情绪脉络与关系背景', '未兑现约定与共同经历', '情绪与互动结论', '涉及约定或学习要点',
])

class BoundedAnchorList {
  readonly items: string[] = []
  private readonly seen = new Set<string>()
  private readonly maxItems: number

  constructor(maxItems: number) {
    this.maxItems = maxItems
  }

  push(raw: string): void {
    const normalized = truncateCodePoints(raw.replaceAll(WHITESPACE_RUN_RE, ' ').trim(), MAX_ANCHOR_ITEM_CHARS)
    if (normalized.length === 0) return
    const key = normalized.toLowerCase()
    if (this.seen.has(key)) return
    this.seen.add(key)
    this.items.push(normalized)
    if (this.items.length > this.maxItems) {
      const dropped = this.items.shift()
      if (dropped !== undefined) this.seen.delete(dropped.toLowerCase())
    }
  }

  removeWhere(predicate: (entry: string) => boolean): void {
    for (let i = this.items.length - 1; i >= 0; i -= 1) {
      const entry = this.items[i]
      if (entry !== undefined && predicate(entry)) {
        this.items.splice(i, 1)
        this.seen.delete(entry.toLowerCase())
      }
    }
  }
}

interface AnchorAccumulator {
  readonly filePaths: Set<string>
  readonly modifiedFilePaths: Set<string>
  readonly symbols: Set<string>
  readonly errors: BoundedAnchorList
  readonly constraints: BoundedAnchorList
  readonly checks: BoundedAnchorList
  readonly spills: BoundedAnchorList
  readonly rejected: BoundedAnchorList
  readonly emotional: BoundedAnchorList
  readonly nextSteps: BoundedAnchorList
}

interface ToolCallOrigin {
  readonly name: string
  readonly rawArgs: string
  parsed: boolean
  parsedOk: boolean
  parsedArgs: unknown
}

/**
 * Return the `source.kind` discriminant of a request message when present.
 * @param message - Conversation message to inspect.
 * @returns The `source.kind` string, or `undefined` when absent.
 */
export function messageSourceKind(message: RequestMessage): string | undefined {
  if (!('source' in message)) return undefined
  const source: { readonly kind: string } = message.source
  return source.kind
}

/**
 * Whether a message is a transient runtime injection (`runtime-context`,
 * `repeat-tool-reminder`, or `avenlo-memory` recall/notice) that must be
 * excluded from anchor extraction.
 * @param message - Conversation message to inspect.
 * @returns True for transient context/reminder/memory messages ignored during anchor extraction.
 */
export function isTransientContextMessage(message: RequestMessage): boolean {
  if (message.role !== 'user' || !('source' in message)) return false
  const source: { readonly kind: string; readonly form?: unknown } = message.source
  return source.kind === 'runtime-context'
    || source.kind === 'repeat-tool-reminder'
    || (source.kind === 'avenlo-memory' && (source.form === 'recall' || source.form === 'notice'))
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isAsciiAlnumCode = (code: number): boolean =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)

const isQuoteCode = (code: number): boolean => code === 39 || code === 34 || code === 96

const isTrailingPathPunctCode = (code: number): boolean =>
  isQuoteCode(code) || code === 46 || code === 44 || code === 58 || code === 59 || code === 41 || code === 93 || code === 125

function isWhitespaceChar(text: string, index: number): boolean {
  const code = text.charCodeAt(index)
  if (code <= 32) return code === 32 || (code >= 9 && code <= 13)
  return code >= 128 && ANY_WHITESPACE_RE.test(text.charAt(index))
}

function stripTrailingDots(text: string): string {
  let end = text.length
  while (end > 0 && text.charCodeAt(end - 1) === 46) end -= 1
  return end === text.length ? text : text.slice(0, end)
}

function forEachTrimmedLine(text: string, visitor: (line: string) => boolean | void): void {
  const len = text.length
  for (let start = 0; start < len;) {
    let end = text.indexOf('\n', start)
    if (end === -1) end = len
    const lineEnd = end > start && text.charCodeAt(end - 1) === 13 ? end - 1 : end
    if (lineEnd > start) {
      const line = text.slice(start, lineEnd).trim()
      if (line.length > 0 && visitor(line) === false) return
    }
    start = end + 1
  }
}

function stripUnbalancedTrailingDelimiters(raw: string): string {
  const trimmed = raw.trim()
  let end = trimmed.length
  if (end === 0) return ''

  let openParen = 0
  let closeParen = 0
  let openBracket = 0
  let closeBracket = 0
  for (let i = 0; i < end; i += 1) {
    const code = trimmed.charCodeAt(i)
    if (code === 40) openParen += 1
    else if (code === 41) closeParen += 1
    else if (code === 91) openBracket += 1
    else if (code === 93) closeBracket += 1
  }

  while (end > 0) {
    const last = trimmed.charCodeAt(end - 1)
    if (last === 41 && closeParen > openParen) { closeParen -= 1; end -= 1 }
    else if (last === 93 && closeBracket > openBracket) { closeBracket -= 1; end -= 1 }
    else if (isWhitespaceChar(trimmed, end - 1)) end -= 1
    else break
  }
  return end === trimmed.length ? trimmed : trimmed.slice(0, end).trimEnd()
}

function stripSpillMetadataSuffix(candidate: string): string {
  for (let pos = 0; pos < candidate.length;) {
    const openIdx = candidate.indexOf('(', pos)
    if (openIdx === -1) break
    if (openIdx > 0 && isWhitespaceChar(candidate, openIdx - 1)) {
      SPILL_PRUNER_PAREN_RE.lastIndex = openIdx
      SPILL_SIZE_PAREN_RE.lastIndex = openIdx
      if (SPILL_PRUNER_PAREN_RE.test(candidate) || SPILL_SIZE_PAREN_RE.test(candidate)) {
        return candidate.slice(0, openIdx).trimEnd()
      }
    }
    pos = openIdx + 1
  }
  return candidate
}

const isSpillCloseDelimiter = (code: number): boolean => code === 41 || code === 93 || code === 59

function extractExtBoundedSpillPath(candidate: string): string | undefined {
  const len = candidate.length
  for (let pos = 0; pos < len;) {
    const dotIdx = candidate.indexOf('.', pos)
    if (dotIdx === -1) return undefined
    let extEnd = dotIdx + 1
    while (extEnd < len && extEnd - dotIdx <= 11 && isAsciiAlnumCode(candidate.charCodeAt(extEnd))) extEnd += 1
    const extLen = extEnd - dotIdx - 1
    if (extLen >= 1 && extLen <= 10) {
      if (extEnd === len) return candidate.slice(0, extEnd).trim()
      if (candidate.charCodeAt(extEnd) === 46) {
        const afterDot = extEnd + 1
        if (afterDot === len || isWhitespaceChar(candidate, afterDot) || isSpillCloseDelimiter(candidate.charCodeAt(afterDot))) {
          return candidate.slice(0, extEnd).trim()
        }
      }
      let wsEnd = extEnd
      while (wsEnd < len && isWhitespaceChar(candidate, wsEnd)) wsEnd += 1
      if (wsEnd < len) {
        if (isSpillCloseDelimiter(candidate.charCodeAt(wsEnd))) return candidate.slice(0, extEnd).trim()
        if (wsEnd > extEnd) {
          SPILL_EXT_FOLLOWUP_WORD_RE.lastIndex = wsEnd
          if (SPILL_EXT_FOLLOWUP_WORD_RE.test(candidate)) return candidate.slice(0, extEnd).trim()
        }
      }
      pos = wsEnd
      continue
    }
    pos = extEnd
  }
  return undefined
}

function stripSpillFollowupSentence(candidate: string): string {
  const len = candidate.length
  for (let pos = 0; pos < len;) {
    const dotIdx = candidate.indexOf('.', pos)
    if (dotIdx === -1) return candidate
    let wsEnd = dotIdx + 1
    while (wsEnd < len && isWhitespaceChar(candidate, wsEnd)) wsEnd += 1
    if (wsEnd > dotIdx + 1 && wsEnd < len) {
      SPILL_FOLLOWUP_WORD_RE.lastIndex = wsEnd
      if (SPILL_FOLLOWUP_WORD_RE.test(candidate)) return candidate.slice(0, dotIdx)
    }
    pos = wsEnd
  }
  return candidate
}

function parseSpillLocatorRemainder(raw: string): string {
  let candidate = raw.trim()
  if (candidate.length === 0) return ''
  if (candidate.length > MAX_SPILL_REMAINDER_CHARS) {
    candidate = candidate.slice(0, MAX_SPILL_REMAINDER_CHARS).trimEnd()
  }

  const first = candidate[0]
  if (first === '\'' || first === '"' || first === '`') {
    const closeIdx = candidate.indexOf(first, 1)
    if (closeIdx > 1) return candidate.slice(1, closeIdx).trim()
    candidate = candidate.slice(1).trim()
  }

  const spillUri = SPILL_URI_PREFIX_RE.exec(candidate)?.[1]
  if (spillUri !== undefined) return stripTrailingDots(spillUri)

  candidate = stripSpillMetadataSuffix(candidate).trim()
  const extMatch = extractExtBoundedSpillPath(candidate)
  if (extMatch !== undefined) return extMatch

  const semiIdx = candidate.indexOf(';')
  if (semiIdx !== -1) candidate = candidate.slice(0, semiIdx).trimEnd()
  candidate = stripUnbalancedTrailingDelimiters(stripSpillFollowupSentence(candidate))
  return stripTrailingDots(candidate).trim()
}

function extractSpillLocatorsFromText(text: string, spills: BoundedAnchorList): void {
  if (!text.includes(':')) return
  SPILL_LOCATOR_RE.lastIndex = 0
  for (let match = SPILL_LOCATOR_RE.exec(text); match !== null; match = SPILL_LOCATOR_RE.exec(text)) {
    const rawRemainder = match[1]
    if (rawRemainder !== undefined) {
      const locator = parseSpillLocatorRemainder(rawRemainder)
      if (locator.length > 0) spills.push(locator)
    }
  }
  if (!text.includes('://')) return
  SPILL_URI_RE.lastIndex = 0
  for (let uriMatch = SPILL_URI_RE.exec(text); uriMatch !== null; uriMatch = SPILL_URI_RE.exec(text)) {
    const uri = stripTrailingDots(uriMatch[0].trim())
    if (uri.length > 0) spills.push(uri)
  }
}

const isFileModificationToolCall = (name: string, parsedArgs: unknown): boolean =>
  FILE_MODIFICATION_TOOL_NAMES.has(name)
  && !(name === 'str_replace_editor' && isPlainRecord(parsedArgs) && parsedArgs.command === 'view')

const isPlaceholderCheckpointLine = (line: string): boolean =>
  line.length === 0 || line === SUMMARY_OPEN_TAG || line === SUMMARY_CLOSE_TAG
  || line === RECENT_OPEN_TAG || line === RECENT_CLOSE_TAG
  || line === CHECKPOINT_PREAMBLE || PRUNE_MARKER_LINE_RE.test(line)

function cleanFilePathCandidate(raw: string, allowSpaces: boolean): string {
  const trimmed = raw.trim()
  let start = 0
  let end = trimmed.length
  while (start < end && isQuoteCode(trimmed.charCodeAt(start))) start += 1
  if (allowSpaces) {
    while (end > start && isQuoteCode(trimmed.charCodeAt(end - 1))) end -= 1
    return trimmed.slice(start, end).trim()
  }
  while (end > start && isTrailingPathPunctCode(trimmed.charCodeAt(end - 1))) end -= 1
  return trimmed.slice(start, end)
}

function recordFilePath(paths: Set<string>, raw: string, requireSeparator: boolean, allowSpaces = false): void {
  if (paths.size >= MAX_ANCHOR_FILES) return
  const cleaned = cleanFilePathCandidate(raw, allowSpaces)
  if (cleaned.length === 0 || cleaned.length > 240) return
  if (allowSpaces ? CTRL_WHITESPACE_RE.test(cleaned) : ANY_WHITESPACE_RE.test(cleaned)) return
  if (URL_SCHEME_PREFIX_RE.test(cleaned)) return
  if (cleaned === '.' || cleaned === '..' || cleaned === '/' || cleaned === '\\') return
  const hasSep = cleaned.includes('/') || cleaned.includes('\\')
  const valid = requireSeparator
    ? hasSep && PATH_EXT_RE.test(cleaned)
    : hasSep || KNOWN_FILE_EXT_RE.test(cleaned) || KNOWN_BASENAME_RE.test(cleaned)
  if (valid) paths.add(cleaned)
}

function extractPathsFromJsonValue(value: unknown, paths: Set<string>, depth = 0): void {
  if (depth > 3 || paths.size >= MAX_ANCHOR_FILES || value === null || value === undefined) return
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') recordFilePath(paths, item, false, true)
      else if (typeof item === 'object') extractPathsFromJsonValue(item, paths, depth + 1)
    }
    return
  }
  if (!isPlainRecord(value)) return
  for (const [key, field] of Object.entries(value)) {
    if (typeof field === 'string' && TOOL_PATH_KEYS.has(key)) {
      recordFilePath(paths, field, false, true)
    } else if (TOOL_PATH_CONTAINER_KEYS.has(key) && typeof field === 'object' && field !== null) {
      extractPathsFromJsonValue(field, paths, depth + 1)
    }
  }
}

function extractPathsFromText(text: string, paths: Set<string>): void {
  if (paths.size >= MAX_ANCHOR_FILES || text.length < 4) return
  if (!text.includes('.') || (!text.includes('/') && !text.includes('\\'))) return
  TEXT_FILE_PATH_RE.lastIndex = 0
  for (let match = TEXT_FILE_PATH_RE.exec(text); match !== null; match = TEXT_FILE_PATH_RE.exec(text)) {
    const candidate = match[1]
    if (candidate === undefined) continue
    const prefixStart = Math.max(0, match.index - 12)
    const preceding = text.slice(prefixStart, match.index + (match[0].length - candidate.length))
    if (!preceding.includes('://')) {
      recordFilePath(paths, candidate, true)
      if (paths.size >= MAX_ANCHOR_FILES) break
    }
  }
}

function recordSymbolIdentifier(symbols: Set<string>, raw: string): void {
  if (symbols.size >= MAX_ANCHOR_SYMBOLS) return
  const candidate = raw.trim()
  if (candidate.length < 4 || candidate.length > 80) return
  if (candidate.includes('/') || candidate.includes('\\') || KNOWN_FILE_EXT_RE.test(candidate)) return
  if (CAMEL_OR_SNAKE_SYMBOL_RE.test(candidate)) symbols.add(candidate)
}

function extractSymbolsFromJsonValue(value: unknown, symbols: Set<string>, depth = 0): void {
  if (depth > 2 || symbols.size >= MAX_ANCHOR_SYMBOLS || !isPlainRecord(value)) return
  for (const [key, field] of Object.entries(value)) {
    if (typeof field === 'string' && TOOL_SYMBOL_KEYS.has(key)) recordSymbolIdentifier(symbols, field)
    else if (isPlainRecord(field)) extractSymbolsFromJsonValue(field, symbols, depth + 1)
  }
}

function extractSymbolsFromText(text: string, symbols: Set<string>, allowDeclared = false): void {
  if (symbols.size >= MAX_ANCHOR_SYMBOLS || text.length < 6) return
  if (text.includes('`')) {
    BACKTICK_SYMBOL_RE.lastIndex = 0
    for (let match = BACKTICK_SYMBOL_RE.exec(text); match !== null; match = BACKTICK_SYMBOL_RE.exec(text)) {
      if (match[1] !== undefined) recordSymbolIdentifier(symbols, match[1])
      if (symbols.size >= MAX_ANCHOR_SYMBOLS) return
    }
  }
  if (!allowDeclared) return
  if (!text.includes('function') && !text.includes('class') && !text.includes('interface') && !text.includes('export')) {
    return
  }
  DECLARED_SYMBOL_RE.lastIndex = 0
  for (let match = DECLARED_SYMBOL_RE.exec(text); match !== null; match = DECLARED_SYMBOL_RE.exec(text)) {
    if (match[1] !== undefined) recordSymbolIdentifier(symbols, match[1])
    if (symbols.size >= MAX_ANCHOR_SYMBOLS) return
  }
}

function getParsedToolCallArgs(origin: ToolCallOrigin): { readonly ok: boolean; readonly value: unknown } {
  if (!origin.parsed) {
    origin.parsed = true
    try {
      origin.parsedArgs = JSON.parse(origin.rawArgs)
      origin.parsedOk = true
    } catch {
      origin.parsedArgs = undefined
      origin.parsedOk = false
    }
  }
  return { ok: origin.parsedOk, value: origin.parsedArgs }
}

function canToolOriginClearErrors(origin: ToolCallOrigin | undefined): boolean {
  if (origin === undefined) return true
  const trimmed = origin.name.trim()
  const lower = trimmed.toLowerCase()
  if (lower.length > 0 && (NON_VERIFICATION_TOOL_NAMES.has(lower) || NON_VERIFICATION_TOOL_PREFIXES.some(p => lower.startsWith(p)))) {
    return false
  }
  return EXEC_OR_VERIFICATION_TOOL_RE.test(trimmed)
}

function extractCommandTextFromOrigin(origin: ToolCallOrigin): string {
  const { value: parsedArgs } = getParsedToolCallArgs(origin)
  if (!isPlainRecord(parsedArgs)) return origin.rawArgs
  const parts: string[] = []
  for (const key of COMMAND_ARG_KEYS) {
    const value = parsedArgs[key]
    if (typeof value === 'string' && value.trim().length > 0) parts.push(value)
  }
  if (Array.isArray(parsedArgs.commands)) {
    for (const entry of parsedArgs.commands) {
      if (typeof entry === 'string' && entry.trim().length > 0) parts.push(entry)
      else if (isPlainRecord(entry) && typeof entry.command === 'string' && entry.command.trim().length > 0) parts.push(entry.command)
    }
  }
  return parts.length > 0 ? parts.join('\n') : origin.rawArgs
}

function isLinterOnlyResult(origin: ToolCallOrigin | undefined, cleanedText: string): boolean {
  if (origin !== undefined) {
    if (LINTER_TOOL_NAME_RE.test(origin.name.trim())) return true
    const cmdText = extractCommandTextFromOrigin(origin)
    if (LINTER_SIGNAL_RE.test(cmdText) && !TYPECHECK_SIGNAL_RE.test(cmdText)) return true
  }
  return LINTER_SIGNAL_RE.test(cleanedText) && !TYPECHECK_SIGNAL_RE.test(cleanedText)
}

const hasPassingTestsOutcome = (text: string): boolean =>
  ALL_TESTS_PASSED_RE.test(text) && !NEGATED_PASS_RE.test(text) && !NONZERO_FAILURE_RE.test(text)

const hasZeroErrorsOutcome = (text: string): boolean =>
  ZERO_TS_ERRORS_RE.test(text) && !NEGATED_ZERO_ERRORS_RE.test(text) && !NONZERO_FAILURE_RE.test(text)

function matchesVerifiedCheckLine(line: string): boolean {
  const subjectMatch = VERIFIED_CHECK_SUBJECT_RE.exec(line)
  if (subjectMatch === null) return false
  VERIFIED_CHECK_OUTCOME_RE.lastIndex = subjectMatch.index + subjectMatch[0].length
  return VERIFIED_CHECK_OUTCOME_RE.test(line)
}

function hasVerifiedCheckLine(line: string): boolean {
  if (NEGATED_PASS_RE.test(line) || NEGATED_ZERO_ERRORS_RE.test(line) || NONZERO_FAILURE_RE.test(line)) return false
  return matchesVerifiedCheckLine(line) || ALL_TESTS_PASSED_RE.test(line) || ZERO_TS_ERRORS_RE.test(line)
}

function extractCheckpointAnchors(combinedText: string, acc: AnchorAccumulator): void {
  let heading = ''
  forEachTrimmedLine(combinedText, (line) => {
    if (isPlaceholderCheckpointLine(line)) return
    const headingMatch = CHECKPOINT_HEADING_RE.exec(line)
    if (headingMatch?.[1] !== undefined) { heading = headingMatch[1].trim().toLowerCase(); return }
    const bullet = line.replace(BULLET_PREFIX_RE, '').trim()
    if (bullet.length === 0 || EMPTY_CHECKPOINT_BULLET_RE.test(bullet)) return

    extractPathsFromText(bullet, acc.filePaths)
    extractSymbolsFromText(bullet, acc.symbols, false)

    if (CHECKPOINT_FILES_HEADINGS.has(heading)) {
      if (MODIFIED_CHECKPOINT_LINE_RE.test(bullet) && !UNMODIFIED_OVERRIDE_RE.test(bullet)) {
        extractPathsFromText(bullet, acc.modifiedFilePaths)
      }
      return
    }
    if (CHECKPOINT_CONCEPTS_HEADINGS.has(heading)) return
    if (CHECKPOINT_EMOTIONAL_HEADINGS.has(heading)) { acc.emotional.push(bullet); return }
    if (CHECKPOINT_NEXT_STEP_HEADINGS.has(heading)) { acc.nextSteps.push(bullet); return }

    const resolvedBullet = RESOLVED_SIGNAL_RE.test(bullet) && !UNRESOLVED_OVERRIDE_RE.test(bullet)
    if (CHECKPOINT_ERRORS_HEADINGS.has(heading)) {
      if (REJECTED_APPROACH_RE.test(bullet)) acc.rejected.push(bullet)
      if (!resolvedBullet) acc.errors.push(bullet)
      return
    }
    if (CHECKPOINT_CONTEXT_HEADINGS.has(heading)) {
      if (REJECTED_APPROACH_RE.test(bullet)) acc.rejected.push(bullet)
      if (matchesVerifiedCheckLine(bullet) || (resolvedBullet && ALL_TESTS_PASSED_RE.test(bullet))) acc.checks.push(bullet)
      if ((ERROR_LINE_RE.test(bullet) || UNRESOLVED_OVERRIDE_RE.test(bullet)) && !resolvedBullet) { acc.errors.push(bullet); return }
      if (EMOTIONAL_RELATIONAL_SIGNAL_RE.test(bullet)) acc.emotional.push(bullet)
      if (NEXT_STEP_OR_BLOCKER_LINE_RE.test(bullet)) acc.nextSteps.push(bullet)
      if (!resolvedBullet || CONSTRAINT_SIGNAL_RE.test(bullet) || ASSISTANT_DECISION_LINE_RE.test(bullet)) acc.constraints.push(bullet)
      return
    }
    if (CHECKPOINT_FOLLOWUP_HEADINGS.has(heading)) {
      if ((ERROR_LINE_RE.test(bullet) || UNRESOLVED_OVERRIDE_RE.test(bullet)) && !resolvedBullet) acc.errors.push(bullet)
      if (!resolvedBullet && NEXT_STEP_OR_BLOCKER_LINE_RE.test(bullet)) acc.nextSteps.push(bullet)
      if (!resolvedBullet && (CONSTRAINT_SIGNAL_RE.test(bullet) || ASSISTANT_DECISION_LINE_RE.test(bullet))) acc.constraints.push(bullet)
      return
    }

    if (!resolvedBullet && ERROR_LINE_RE.test(bullet)) acc.errors.push(bullet)
    if (REJECTED_APPROACH_RE.test(bullet)) acc.rejected.push(bullet)
    if (EMOTIONAL_RELATIONAL_SIGNAL_RE.test(bullet)) acc.emotional.push(bullet)
    if (!resolvedBullet && (CONSTRAINT_SIGNAL_RE.test(bullet) || ASSISTANT_DECISION_LINE_RE.test(bullet))) acc.constraints.push(bullet)
  })
}

function extractToolResultAnchors(
  isError: boolean,
  cleanedText: string,
  toolOrigin: ToolCallOrigin | undefined,
  acc: AnchorAccumulator,
): void {
  const allowErrorClearing = canToolOriginClearErrors(toolOrigin)
  if (isError) {
    let firstLine: string | undefined
    let errorCount = 0
    forEachTrimmedLine(cleanedText, (line) => {
      if (PRUNE_MARKER_LINE_RE.test(line)) return
      if (firstLine === undefined) firstLine = line
      if (ERROR_LINE_RE.test(line)) {
        acc.errors.push(line)
        errorCount += 1
        if (errorCount >= 3) return false
      }
    })
    if (errorCount === 0 && firstLine !== undefined) acc.errors.push(firstLine)
    return
  }

  const matchedErrorLines: string[] = []
  const passEntries: Array<{ readonly line: string; readonly passFile?: string }> = []
  forEachTrimmedLine(cleanedText, (line) => {
    if (PRUNE_MARKER_LINE_RE.test(line)) return
    if (ERROR_LINE_RE.test(line)) {
      matchedErrorLines.push(line)
      if (matchedErrorLines.length >= 3) return false
      return
    }
    if (allowErrorClearing && matchedErrorLines.length === 0) {
      const passFile = PASSING_FILE_LINE_RE.exec(line)?.[1]
      if (passFile !== undefined) passEntries.push({ line, passFile })
      else if (hasVerifiedCheckLine(line)) passEntries.push({ line })
    }
  })

  if (matchedErrorLines.length > 0) {
    for (const errLine of matchedErrorLines) acc.errors.push(errLine)
    return
  }
  if (!allowErrorClearing) return

  for (const entry of passEntries) {
    if (entry.passFile !== undefined && acc.errors.items.length > 0) {
      const targetFile = entry.passFile
      acc.errors.removeWhere(err => err.includes(targetFile) && FAIL_OR_ERROR_ENTRY_RE.test(err))
    }
    acc.checks.push(entry.line)
  }
  if (acc.errors.items.length > 0) {
    if (hasPassingTestsOutcome(cleanedText)) {
      acc.errors.removeWhere(err => TEST_FAILURE_ENTRY_RE.test(err))
    }
    if (acc.errors.items.length > 0 && hasZeroErrorsOutcome(cleanedText) && !isLinterOnlyResult(toolOrigin, cleanedText)) {
      acc.errors.removeWhere(err => TS_ERROR_ENTRY_RE.test(err))
    }
  }
}

function extractDialogueAnchors(
  cleanedText: string,
  role: RequestMessage['role'],
  isUserAuthored: boolean,
  acc: AnchorAccumulator,
): void {
  forEachTrimmedLine(cleanedText, (line) => {
    if (ERROR_LINE_RE.test(line)) acc.errors.push(line)
    if (REJECTED_APPROACH_RE.test(line)) acc.rejected.push(line)
    if (NEXT_STEP_OR_BLOCKER_LINE_RE.test(line)) acc.nextSteps.push(line)
    if (isUserAuthored) {
      const cleanedLine = line.replace(BULLET_PREFIX_RE, '').trim()
      if (cleanedLine.length >= 8 && CONSTRAINT_SIGNAL_RE.test(cleanedLine)) acc.constraints.push(cleanedLine)
      if (cleanedLine.length >= 6 && EMOTIONAL_RELATIONAL_SIGNAL_RE.test(cleanedLine)) acc.emotional.push(cleanedLine)
    } else if (role === 'assistant') {
      const decision = ASSISTANT_DECISION_LINE_RE.exec(line)
      if (decision?.[1] !== undefined && decision[1].trim().length >= 8) acc.constraints.push(line)
      const promise = ASSISTANT_PROMISE_LINE_RE.exec(line)
      if (promise?.[1] !== undefined && promise[1].trim().length >= 6) acc.emotional.push(line)
    }
  })
}

/**
 * Deterministically extract high-signal factual anchors (modified/inspected file paths,
 * open errors / failing checks, active user constraints & decisions, spill locators,
 * rejected approaches, symbols, and relational continuity) from a conversation span
 * without making any LLM call. Transient `runtime-context`, `repeat-tool-reminder`,
 * and `avenlo-memory` recall/notice messages are ignored here (output-side
 * decontamination) while remaining verbatim in the summarization request prefix
 * (Contract 1).
 * @param messages - Conversation messages in the span to condense.
 * @returns Deduplicated, bounded structured anchors ready for checkpoint preservation.
 */
export function extractStructuredAnchors(messages: readonly RequestMessage[]): StructuredCheckpointAnchors {
  const acc: AnchorAccumulator = {
    filePaths: new Set<string>(),
    modifiedFilePaths: new Set<string>(),
    symbols: new Set<string>(),
    errors: new BoundedAnchorList(MAX_ANCHOR_ERRORS),
    constraints: new BoundedAnchorList(MAX_ANCHOR_CONSTRAINTS),
    checks: new BoundedAnchorList(MAX_ANCHOR_CHECKS),
    spills: new BoundedAnchorList(MAX_ANCHOR_SPILLS),
    rejected: new BoundedAnchorList(MAX_ANCHOR_REJECTED),
    emotional: new BoundedAnchorList(MAX_ANCHOR_EMOTIONAL),
    nextSteps: new BoundedAnchorList(MAX_ANCHOR_NEXT_STEPS),
  }
  const toolCallById = new Map<string, ToolCallOrigin>()

  for (const msg of messages) {
    if (msg.role === 'system' || msg.role === 'developer' || isTransientContextMessage(msg)) continue

    const sourceKind = messageSourceKind(msg)
    const isCheckpoint = sourceKind === 'compact-checkpoint'
    const isUserAuthored = msg.role === 'user' && (sourceKind === undefined || USER_ANCHOR_SOURCE_KINDS.has(sourceKind))

    let combinedText = ''
    for (const block of msg.content) {
      if (block.type === 'tool-call') {
        const origin: ToolCallOrigin = {
          name: block.name,
          rawArgs: block.arguments,
          parsed: false,
          parsedOk: false,
          parsedArgs: undefined,
        }
        toolCallById.set(String(block.id), origin)

        const needPaths = acc.filePaths.size < MAX_ANCHOR_FILES
        const needSymbols = acc.symbols.size < MAX_ANCHOR_SYMBOLS
        const needModPaths = FILE_MODIFICATION_TOOL_NAMES.has(block.name) && acc.modifiedFilePaths.size < MAX_ANCHOR_FILES
        if (needPaths || needSymbols || needModPaths) {
          const { ok, value } = getParsedToolCallArgs(origin)
          if (ok) {
            if (needPaths) extractPathsFromJsonValue(value, acc.filePaths)
            if (needSymbols) extractSymbolsFromJsonValue(value, acc.symbols)
          } else if (needPaths) {
            extractPathsFromText(block.arguments, acc.filePaths)
          }
          if (needModPaths && isFileModificationToolCall(block.name, value)) {
            if (ok) extractPathsFromJsonValue(value, acc.modifiedFilePaths)
            else extractPathsFromText(block.arguments, acc.modifiedFilePaths)
          }
        }
        continue
      }
      if (block.type === 'text') {
        combinedText = combinedText.length === 0 ? block.text : `${combinedText}\n${block.text}`
      }
    }

    if (combinedText.length === 0) continue

    extractSpillLocatorsFromText(combinedText, acc.spills)
    if (isCheckpoint) {
      extractCheckpointAnchors(combinedText, acc)
      continue
    }

    extractPathsFromText(combinedText, acc.filePaths)
    extractSymbolsFromText(combinedText, acc.symbols, msg.role === 'assistant')

    if (msg.role === 'tool') {
      extractToolResultAnchors(msg.isError === true, combinedText, toolCallById.get(String(msg.toolCallId)), acc)
      continue
    }
    extractDialogueAnchors(combinedText, msg.role, isUserAuthored, acc)
  }

  return {
    filePaths: [...acc.filePaths],
    openErrors: acc.errors.items,
    constraintsAndDecisions: acc.constraints.items,
    ...(acc.modifiedFilePaths.size === 0 ? {} : { modifiedFilePaths: [...acc.modifiedFilePaths] }),
    ...(acc.checks.items.length === 0 ? {} : { verifiedChecks: acc.checks.items }),
    ...(acc.spills.items.length === 0 ? {} : { spillLocators: acc.spills.items }),
    ...(acc.rejected.items.length === 0 ? {} : { rejectedApproaches: acc.rejected.items }),
    ...(acc.symbols.size === 0 ? {} : { symbolsAndIdentifiers: [...acc.symbols] }),
    ...(acc.emotional.items.length === 0 ? {} : { emotionalAndRelationalAnchors: acc.emotional.items }),
    ...(acc.nextSteps.items.length === 0 ? {} : { nextSteps: acc.nextSteps.items }),
  }
}
