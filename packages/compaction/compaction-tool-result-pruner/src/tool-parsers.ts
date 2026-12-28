/** Tool-call indexing, path normalization, Read/Search/Exec/Bash output parsing, and error-scope matching. */

import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import { PRUNE_MARKER } from './config.ts'
import { isOmissionNotice, type LineRange } from './notices.ts'

/** Classification of file-oriented tool calls for stale-read and mutation tracking. */
export type FileToolKind = 'read' | 'mutation' | 'other'

/** Resolved tool invocation name and parsed argument object for a `callId`. */
export interface ResolvedToolCall {
  /** Invoked tool name. */
  name: string
  /** Parsed JSON arguments object. */
  args: Record<string, unknown>
  /** Whether non-empty parsed arguments have been captured. */
  hasNonEmptyArgs: boolean
}

/** Incremental per-session index mapping `callId` to {@link ResolvedToolCall}. */
export interface SessionToolCallIndex {
  /** Next unindexed session log sequence number. */
  nextSeq: number
  /** Tool calls keyed by call identifier. */
  readonly byCallId: Map<string, ResolvedToolCall>
}

/** Parsed metadata for `avenlo_kb_read` tool outputs. */
export interface KbReadMetadata {
  /** Canonical bucket key isolating library, document, chunk, page, and sheet. */
  readonly resourceKey: string
  /** Knowledge-base library ID when present. */
  readonly libraryId: string | undefined
  /** Character offset requested by the read call. */
  readonly contentOffset: number
  /** Whether the read response indicates pagination continuation. */
  readonly isPaginated: boolean
  /** Whether the read response is flagged stale or truncated. */
  readonly isStaleOrTruncated: boolean
}

/** Canonical target and shell check metadata used to determine whether an error was resolved later. */
export interface ErrorScope {
  /** Invoked tool name. */
  readonly toolName: string
  /** Canonical target signature for exact matching. */
  readonly canonicalTarget: string
  /** Normalized workspace file target when applicable. */
  readonly fileTarget: string | undefined
  /** Whether this tool call mutates a file. */
  readonly isFileMutation: boolean
  /** Detected test/lint/typecheck runner kind for shell commands. */
  readonly runnerKind: string | undefined
  /** Extracted file/package targets for shell verification commands. */
  readonly checkTargets: readonly string[]
}

/** Explicit whitelist of user-authored / user-scheduled turn origins that open a user turn. */
export const USER_TURN_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'user',
  'avenlo-pet',
  'avenlo-voice',
  'goal',
  'schedule',
])

/** Tool names recognized as search or outline operations eligible for superseded-search folding. */
export const SEARCH_TOOL_NAMES: ReadonlySet<string> = new Set([
  'grep',
  'glob',
  'avenlo_kb_search',
  'avenlo_kb_outline',
  'avenlo_memory_search',
])

/** Tool names recognized as GUI observations eligible for RAM-only superseded folding. */
export const SUPERSEDED_OBSERVATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  'avenlo_observe_screen',
  'avenlo_observe_windows',
])

/** Pattern matching partial graph summary responses that cannot act as intact read witnesses. */
export const PARTIAL_GRAPH_READ_RE = /"(?:summaryOnly|truncated)"\s*:\s*true/u

const FILE_READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read',
  'read_file',
  'avenlo_graph_read',
  'avenlo_kb_read',
])

const PARTIAL_OR_STALE_KB_READ_RE = /"(?:stale|truncated)"\s*:\s*true/u

const FILE_MUTATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  'edit',
  'write',
  'edit_file',
  'write_file',
  'str_replace_editor',
  'avenlo_graph_write',
  'avenlo_graph_patch',
])

const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'bash',
  'pwsh',
  'bash_persistent',
  'pwsh_persistent',
])

const CHECK_TARGET_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|py|go|rs|java|c|cpp|h|sh|ps1)$/iu

const SEARCH_TRUNCATION_RE = new RegExp(
  [
    '\\boutput truncated\\b',
    '\\boutput capped\\b',
    '\\bchars truncated\\b',
    '\\.\\.\\.\\s*truncated\\b',
    '\\[Output truncated\\b',
    'Full (?:tool output saved|grep result stored|sorted result stored|formatted result stored) at:',
    'Original output \\([^)]+\\) exceeded [^)]+ spill cap and was NOT saved to disk',
  ].join('|'),
  'iu',
)

const JSON_ARRAY_PREFIX_RE = /^\[\s*(?:\{|"|\[)/u

const POSITIVE_INT_RE = /^[1-9]\d*$/
const NON_NEGATIVE_INT_RE = /^(?:0|[1-9]\d*)$/
const PATH_TAG_RE = /^\s*<path>([^<\r\n]+)<\/path>/
const TRUNCATION_FOOTER_RE = /\boutput capped\b|\btruncated\b/i
const CAPPED_FOOTER_RE = /(?:^|\r?\n)\(Output capped\. Showing lines (\d+)-(\d+)\.[^\r\n]*\)\s*(?:<\/content>\s*)?$/
const SHOWING_FOOTER_RE = /(?:^|\r?\n)\(Showing lines (\d+)-(\d+) of (\d+)\.[^\r\n]*\)\s*(?:<\/content>\s*)?$/
const EOF_FOOTER_RE = /(?:^|\r?\n)\(End of file - total (\d+) lines\)\s*(?:<\/content>\s*)?$/
const DRIVE_PREFIX_RE = /^[a-z]:\//i
const GREP_FOUND_RE = /^Found (?:\d+ of )?\d+ match(?:es)?$/u
const GREP_LINE_RE = /^Line \d+: /u
const UNICODE_WS_RE = /\s/

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || code === 10 || code === 13 || code === 9 || code === 11 || code === 12
}

function trimEndIndex(text: string, limit = text.length): number {
  let end = limit
  while (end > 0) {
    const code = text.charCodeAt(end - 1)
    if (isAsciiWhitespace(code)) {
      end -= 1
      continue
    }
    if (code >= 128 && UNICODE_WS_RE.test(text.charAt(end - 1))) {
      end -= 1
      continue
    }
    break
  }
  return end
}

function hasNonWhitespace(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    const code = text.charCodeAt(i)
    if (isAsciiWhitespace(code)) continue
    if (code >= 128 && UNICODE_WS_RE.test(text.charAt(i))) continue
    return true
  }
  return false
}

/**
 * Type guard verifying `value` is a non-null, non-array object record.
 * @param value - arbitrary unknown value.
 * @returns `true` when `value` is a plain object record.
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Return `value.trim()` when `value` is a non-empty string, otherwise `undefined`.
 * @param value - candidate unknown value.
 * @returns trimmed non-empty string or `undefined`.
 */
export function trimNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Parse a safe positive integer (`>= 1`) from a number or decimal string.
 * @param value - candidate number or string.
 * @returns parsed positive integer or `undefined`.
 */
export function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 ? value : undefined
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (POSITIVE_INT_RE.test(trimmed)) {
      const parsed = Number(trimmed)
      return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined
    }
  }
  return undefined
}

/**
 * Parse a safe non-negative integer (`>= 0`) from a number or decimal string.
 * @param value - candidate number or string.
 * @returns parsed non-negative integer or `undefined`.
 */
export function parseNonNegativeInt(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (NON_NEGATIVE_INT_RE.test(trimmed)) {
      const parsed = Number(trimmed)
      return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
    }
  }
  return undefined
}

/**
 * Attempt to parse a trimmed `{...}` JSON text into a plain object record.
 * @param text - candidate JSON object string.
 * @returns parsed record or `undefined` when invalid or non-object.
 */
export function tryParsePlainRecord(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isPlainRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(item => canonicalizeValue(item))
  }
  if (isPlainRecord(value)) {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) {
      const field = value[key]
      if (field !== undefined) {
        Object.defineProperty(sorted, key, {
          value: canonicalizeValue(field),
          enumerable: true,
          configurable: true,
          writable: true,
        })
      }
    }
    return sorted
  }
  return value
}

/**
 * Serialize `value` into deterministic key-sorted JSON.
 * @param value - arbitrary JSON-compatible value.
 * @returns canonical JSON string.
 */
export function canonicalJsonString(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value))
}

function parseToolArguments(raw: string): Record<string, unknown> {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed === '{}') return {}
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isPlainRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function recordToolCall(
  map: Map<string, ResolvedToolCall>,
  callId: string,
  name: string,
  rawArgs: string,
): void {
  const existing = map.get(callId)
  if (existing === undefined) {
    const parsedArgs = parseToolArguments(rawArgs)
    const hasNonEmptyArgs = Object.keys(parsedArgs).length > 0
    if (name.length > 0 || hasNonEmptyArgs) {
      map.set(callId, { name, args: parsedArgs, hasNonEmptyArgs })
    }
    return
  }
  if (existing.name.length === 0 && name.length > 0) {
    existing.name = name
  }
  if (!existing.hasNonEmptyArgs) {
    const parsedArgs = parseToolArguments(rawArgs)
    if (Object.keys(parsedArgs).length > 0) {
      existing.args = parsedArgs
      existing.hasNonEmptyArgs = true
    }
  }
}

/**
 * Retrieve or reset the per-session incremental {@link SessionToolCallIndex}.
 * @param cache - weak map caching tool-call indices by session.
 * @param session - session whose index is requested.
 * @returns valid per-session tool-call index.
 */
export function getOrResetToolCallIndex(
  cache: WeakMap<Session, SessionToolCallIndex>,
  session: Session,
): SessionToolCallIndex {
  let index = cache.get(session)
  if (index === undefined) {
    index = { nextSeq: 0, byCallId: new Map() }
    cache.set(session, index)
  } else if (session.seq < index.nextSeq) {
    index.nextSeq = 0
    index.byCallId.clear()
  }
  return index
}

/**
 * Advance `index` through `session.seq` by scanning `tool/call` and `assistant/message` log events.
 * @param session - session log to scan incrementally.
 * @param index - mutable per-session tool-call index.
 */
export function populateToolCallIndex(session: Session, index: SessionToolCallIndex): void {
  const endSeq = session.seq
  if (endSeq < index.nextSeq) {
    index.nextSeq = 0
    index.byCallId.clear()
  }
  if (index.nextSeq >= endSeq) return
  for (let rawSeq = index.nextSeq; rawSeq < endSeq; rawSeq += 1) {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    const logEvent = session.eventAt(SessionSeq(rawSeq))
    /* v8 ignore next -- seqs in [0, session.seq) are contiguous log entries. */
    if (logEvent === undefined) continue
    if (logEvent.type === 'tool/call') {
      recordToolCall(
        index.byCallId,
        logEvent.data.callId,
        logEvent.data.name,
        logEvent.data.arguments,
      )
    } else if (logEvent.type === 'assistant/message') {
      for (const block of logEvent.data.message.content) {
        if (block.type === 'tool-call') {
          recordToolCall(index.byCallId, block.id, block.name, block.arguments)
        }
      }
    }
  }
  index.nextSeq = endSeq
}

/**
 * Classify a tool call as a file read, file mutation, or other operation.
 * @param toolName - invoked tool name.
 * @param args - parsed tool arguments.
 * @returns `'read'`, `'mutation'`, or `'other'`.
 */
export function classifyFileTool(toolName: string, args: Record<string, unknown>): FileToolKind {
  if (FILE_READ_TOOL_NAMES.has(toolName)) return 'read'
  if (toolName === 'str_replace_editor') {
    const command = trimNonEmptyString(args['command'])?.toLowerCase()
    return command === 'view' ? 'read' : 'mutation'
  }
  if (FILE_MUTATION_TOOL_NAMES.has(toolName)) return 'mutation'
  return 'other'
}

/**
 * Normalize POSIX/Windows file paths into a canonical forward-slash comparison key.
 * @param rawPath - raw path string from args, metadata, or tool output.
 * @returns normalized path string, or `''` when empty.
 */
export function normalizeFilePath(rawPath: string): string {
  let normalized = rawPath.trim()
  if (normalized.length === 0) return ''
  if (normalized.includes('\\')) {
    normalized = normalized.replace(/\\/g, '/')
  }
  if (normalized.includes('//')) {
    if (normalized.startsWith('//') && !normalized.startsWith('///')) {
      normalized = `//${normalized.slice(2).replace(/\/{2,}/g, '/')}`
    } else {
      normalized = normalized.replace(/\/{2,}/g, '/')
    }
  }
  while (normalized.startsWith('./') && normalized.length > 2) {
    normalized = normalized.slice(2)
  }
  if (normalized.includes('/./')) {
    while (normalized.includes('/./')) {
      normalized = normalized.replace(/\/\.\//g, '/')
    }
  }
  const firstCode = normalized.charCodeAt(0)
  if (firstCode >= 65 && firstCode <= 90 && normalized.charCodeAt(1) === 58 && normalized.charCodeAt(2) === 47) {
    normalized = normalized.charAt(0).toLowerCase() + normalized.slice(1)
  }
  if (
    normalized.length > 1
    && normalized.charCodeAt(normalized.length - 1) === 47
    && normalized !== '//'
    && !(
      normalized.length === 3
      && normalized.charCodeAt(1) === 58
      && normalized.charCodeAt(0) >= 97
      && normalized.charCodeAt(0) <= 122
    )
  ) {
    normalized = normalized.slice(0, -1)
  }
  return normalized
}

/**
 * Extract the display and normalized file path from event meta, `<path>` wrapper tags, args, or JSON body.
 * @param meta - structured `tool/result` event metadata.
 * @param text - concatenated tool-result text.
 * @param args - parsed tool call arguments.
 * @param parsedJson - optional pre-parsed JSON result record.
 * @returns raw display path and normalized comparison key, or `undefined`.
 */
export function extractFilePath(
  meta: unknown,
  text: string,
  args: Record<string, unknown>,
  parsedJson?: Record<string, unknown>,
): { readonly displayPath: string; readonly normalizedPath: string } | undefined {
  let rawPath = isPlainRecord(meta) ? trimNonEmptyString(meta['path']) : undefined
  if (rawPath === undefined && text.length > 0) {
    const c0 = text.charCodeAt(0)
    if (c0 === 60 || c0 <= 32 || c0 >= 128) {
      const tagMatch = PATH_TAG_RE.exec(text)
      if (tagMatch !== null) {
        rawPath = trimNonEmptyString(tagMatch[1])
      }
    }
  }
  if (rawPath === undefined) {
    rawPath = trimNonEmptyString(args['file_path'])
      ?? trimNonEmptyString(args['path'])
      ?? trimNonEmptyString(args['filePath'])
      ?? (parsedJson !== undefined ? trimNonEmptyString(parsedJson['path']) : undefined)
  }

  if (rawPath === undefined) return undefined
  const normalizedPath = normalizeFilePath(rawPath)
  if (normalizedPath.length === 0) return undefined
  return { displayPath: rawPath, normalizedPath }
}

/**
 * Return the final segment of a normalized forward-slash path.
 * @param normalizedPath - normalized path string.
 * @returns basename string.
 */
export function pathBasename(normalizedPath: string): string {
  const slash = normalizedPath.lastIndexOf('/')
  return slash >= 0 ? normalizedPath.slice(slash + 1) : normalizedPath
}

/**
 * Check whether two normalized paths refer to the same file, allowing relative suffix matches.
 * @param candidate - first normalized path.
 * @param target - second normalized path.
 * @returns `true` if the paths match exactly or by relative suffix.
 */
export function pathMatchesTarget(candidate: string, target: string): boolean {
  if (candidate === target) return true
  if (candidate.length === 0 || target.length === 0) return false
  if (candidate.includes('/') && !target.startsWith('/') && !DRIVE_PREFIX_RE.test(target) && candidate.endsWith(`/${target}`)) {
    return true
  }
  if (target.includes('/') && !candidate.startsWith('/') && !DRIVE_PREFIX_RE.test(candidate) && target.endsWith(`/${candidate}`)) {
    return true
  }
  return false
}

/**
 * Extract canonical bucket and pagination metadata from an `avenlo_kb_read` result.
 * @param args - parsed tool arguments.
 * @param text - concatenated tool-result text.
 * @param parsedJson - optional parsed JSON payload.
 * @param normalizedPath - normalized file path fallback.
 * @returns extracted knowledge-base read metadata.
 */
export function extractKbReadMetadata(
  args: Record<string, unknown>,
  text: string,
  parsedJson: Record<string, unknown> | undefined,
  normalizedPath: string,
): KbReadMetadata {
  const sourceObj = parsedJson !== undefined && isPlainRecord(parsedJson['source'])
    ? parsedJson['source']
    : undefined
  const libraryId = trimNonEmptyString(args['library_id'])
    ?? (parsedJson !== undefined ? trimNonEmptyString(parsedJson['libraryId']) : undefined)
  const documentId = trimNonEmptyString(args['document_id'])
    ?? (sourceObj !== undefined ? trimNonEmptyString(sourceObj['documentId']) : undefined)
  const chunkId = trimNonEmptyString(args['chunk_id'])
    ?? (sourceObj !== undefined ? trimNonEmptyString(sourceObj['chunkId']) : undefined)
  const page = parsePositiveInt(args['page'])
    ?? (parsedJson !== undefined ? parsePositiveInt(parsedJson['page']) : undefined)
  const sheet = trimNonEmptyString(args['sheet'])
    ?? (parsedJson !== undefined ? trimNonEmptyString(parsedJson['sheet']) : undefined)
  const contentOffset = parseNonNegativeInt(args['content_offset']) ?? 0
  const isPaginated = parsedJson !== undefined && parsedJson['nextOffsetChars'] !== undefined
  const isStaleOrTruncated = parsedJson !== undefined
    ? parsedJson['stale'] === true || parsedJson['truncated'] === true
    : PARTIAL_OR_STALE_KB_READ_RE.test(text)
  const docKey = documentId !== undefined ? `doc:${documentId}` : `path:${normalizedPath}`
  const resourceKey = `kb\u0000${libraryId ?? ''}\u0000${docKey}\u0000${chunkId ?? ''}\u0000${page === undefined ? '' : String(page)}\u0000${sheet ?? ''}`
  return {
    resourceKey,
    libraryId,
    contentOffset,
    isPaginated,
    isStaleOrTruncated,
  }
}

/**
 * Extract the 1-based line interval covered by an `avenlo_kb_read` output.
 * @param args - parsed tool arguments.
 * @param parsedJson - optional parsed JSON payload.
 * @param text - concatenated tool-result text.
 * @param hasPruneMarker - optional precomputed `text.includes(PRUNE_MARKER)` result.
 * @returns inclusive line range, or `undefined` when pruned or invalid.
 */
export function extractKbReadLineRange(
  args: Record<string, unknown>,
  parsedJson: Record<string, unknown> | undefined,
  text: string,
  hasPruneMarker?: boolean,
): LineRange | undefined {
  if (hasPruneMarker ?? text.includes(PRUNE_MARKER)) return undefined
  const start = parsePositiveInt(args['start_line'] ?? args['startLine'])
    ?? (parsedJson !== undefined ? parsePositiveInt(parsedJson['startLine']) : undefined)
  const end = parsePositiveInt(args['end_line'] ?? args['endLine'])
    ?? (parsedJson !== undefined ? parsePositiveInt(parsedJson['endLine']) : undefined)
  if (start !== undefined && end !== undefined) {
    return end >= start ? { start, end } : undefined
  }
  if (end !== undefined) {
    return { start: 1, end }
  }
  if (start !== undefined) {
    return { start, end: Number.POSITIVE_INFINITY }
  }
  return { start: 1, end: Number.POSITIVE_INFINITY }
}

function hasTruncationFooter(text: string): boolean {
  let end = trimEndIndex(text)
  if (end >= 10 && text.startsWith('</content>', end - 10)) {
    end = trimEndIndex(text, end - 10)
  }
  if (end === 0) return false
  const windowStart = end > 512 ? end - 512 : 0
  let pos = end
  let nonEmptyCount = 0
  while (pos > windowStart && nonEmptyCount < 2) {
    const nl = text.lastIndexOf('\n', pos - 1)
    const lineStart = nl >= windowStart ? nl + 1 : windowStart
    const lineEnd = pos > lineStart && text.charCodeAt(pos - 1) === 13 ? pos - 1 : pos
    if (hasNonWhitespace(text, lineStart, lineEnd)) {
      nonEmptyCount += 1
      if (TRUNCATION_FOOTER_RE.test(text.slice(lineStart, lineEnd))) {
        return true
      }
    }
    if (nl < windowStart) break
    pos = nl
  }
  return false
}

function extractMetaLineRange(meta: unknown): LineRange | undefined {
  if (!isPlainRecord(meta)) return undefined
  const offset = meta['offset']
  const totalLines = meta['totalLines']
  const lines = meta['lines']
  if (
    typeof offset !== 'number'
    || !Number.isInteger(offset)
    || offset < 1
    || typeof totalLines !== 'number'
    || !Number.isInteger(totalLines)
    || totalLines < 0
    || !Array.isArray(lines)
  ) {
    return undefined
  }
  let firstLine: number | undefined
  let lastLine: number | undefined
  let previous = offset - 1
  for (const item of lines) {
    if (!isPlainRecord(item)) return undefined
    const lineNumber = item['number']
    if (
      typeof lineNumber !== 'number'
      || !Number.isInteger(lineNumber)
      || lineNumber < 1
      || lineNumber <= previous
      || lineNumber > totalLines
    ) {
      return undefined
    }
    if (firstLine === undefined) firstLine = lineNumber
    lastLine = lineNumber
    previous = lineNumber
  }
  return firstLine !== undefined && lastLine !== undefined
    ? { start: firstLine, end: lastLine }
    : undefined
}

const FOOTER_TAIL_WINDOW_CHARS = 1024

function extractFooterLineRange(text: string, args: Record<string, unknown>): {
  readonly matched: boolean
  readonly range: LineRange | undefined
} {
  const end = trimEndIndex(text)
  if (end === 0) return { matched: false, range: undefined }
  // All three recognized footer formats end with ')' or '</content>'.
  const lastCode = text.charCodeAt(end - 1)
  if (lastCode !== 41 && lastCode !== 62) {
    return { matched: false, range: undefined }
  }

  let tailWindow: string
  if (end > FOOTER_TAIL_WINDOW_CHARS) {
    const firstNewline = text.indexOf('\n', end - FOOTER_TAIL_WINDOW_CHARS)
    if (firstNewline === -1 || firstNewline >= end) return { matched: false, range: undefined }
    tailWindow = text.slice(firstNewline, end)
  } else {
    tailWindow = end === text.length ? text : text.slice(0, end)
  }

  const cappedMatch = CAPPED_FOOTER_RE.exec(tailWindow)
  if (cappedMatch !== null) {
    const start = parsePositiveInt(cappedMatch[1])
    const rangeEnd = parsePositiveInt(cappedMatch[2])
    return {
      matched: true,
      range: start !== undefined && rangeEnd !== undefined && rangeEnd >= start ? { start, end: rangeEnd } : undefined,
    }
  }

  const showingMatch = SHOWING_FOOTER_RE.exec(tailWindow)
  if (showingMatch !== null) {
    const start = parsePositiveInt(showingMatch[1])
    const rangeEnd = parsePositiveInt(showingMatch[2])
    return {
      matched: true,
      range: start !== undefined && rangeEnd !== undefined && rangeEnd >= start ? { start, end: rangeEnd } : undefined,
    }
  }

  const eofMatch = EOF_FOOTER_RE.exec(tailWindow)
  if (eofMatch !== null) {
    const total = parsePositiveInt(eofMatch[1])
    if (total === undefined) return { matched: true, range: undefined }
    const start = parsePositiveInt(args['offset']) ?? 1
    return { matched: true, range: start <= total ? { start, end: total } : undefined }
  }

  return { matched: false, range: undefined }
}

function extractArgLineRange(
  text: string,
  args: Record<string, unknown>,
  hasPruneMarker?: boolean,
): LineRange | undefined {
  if ((hasPruneMarker ?? text.includes(PRUNE_MARKER)) || hasTruncationFooter(text)) {
    return undefined
  }
  const rawViewRange: unknown = args['view_range'] ?? args['viewRange']
  if (Array.isArray(rawViewRange)) {
    const viewRange: readonly unknown[] = rawViewRange
    if (viewRange.length !== 2) return undefined
    const rangeStart = parsePositiveInt(viewRange[0])
    if (rangeStart === undefined) return undefined
    const rawEndItem: unknown = viewRange[1]
    if (rawEndItem === -1) {
      return { start: rangeStart, end: Number.POSITIVE_INFINITY }
    }
    const rangeEnd = parsePositiveInt(rawEndItem)
    if (rangeEnd === undefined || rangeEnd < rangeStart) return undefined
    return { start: rangeStart, end: rangeEnd }
  }
  const rawStart = args['offset'] ?? args['start_line'] ?? args['startLine']
  const start = rawStart === undefined ? 1 : parsePositiveInt(rawStart)
  if (start === undefined) return undefined

  const rawEnd = args['end_line'] ?? args['endLine']
  if (rawEnd !== undefined) {
    const explicitEnd = parsePositiveInt(rawEnd)
    if (explicitEnd === undefined || explicitEnd < start) return undefined
    return { start, end: explicitEnd }
  }

  const rawLimit = args['limit']
  if (rawLimit !== undefined) {
    const explicitLimit = parsePositiveInt(rawLimit)
    if (explicitLimit === undefined) return undefined
    return { start, end: start + explicitLimit - 1 }
  }
  return { start, end: Number.POSITIVE_INFINITY }
}

/**
 * Resolve the 1-based line interval covered by a file-read output from structured metadata,
 * read-render footers, or raw invocation arguments.
 * @param meta - structured `tool/result` event metadata.
 * @param text - concatenated tool-result text.
 * @param args - parsed tool call arguments.
 * @param hasPruneMarker - optional precomputed `text.includes(PRUNE_MARKER)` result.
 * @returns covered inclusive line interval or `undefined` when incomplete/unresolvable.
 */
export function extractReadLineRange(
  meta: unknown,
  text: string,
  args: Record<string, unknown>,
  hasPruneMarker?: boolean,
): LineRange | undefined {
  const fromMeta = extractMetaLineRange(meta)
  if (fromMeta !== undefined) return fromMeta
  const fromFooter = extractFooterLineRange(text, args)
  if (fromFooter.matched) return fromFooter.range
  return extractArgLineRange(text, args, hasPruneMarker)
}

/**
 * Determine whether a search/outline tool result is complete enough to act as a
 * superseding witness that folds earlier search outputs.
 * @param text - concatenated text blocks of the search result.
 * @param meta - optional structured `tool/result` metadata.
 * @param parsedJson - optional pre-parsed JSON object for JSON-formatted search results.
 * @returns `true` only when the output was neither pruned nor truncated/capped.
 */
export function isIntactSearchWitness(
  text: string,
  meta?: unknown,
  parsedJson?: Record<string, unknown>,
): boolean {
  if (text.length === 0) return false
  if (isPlainRecord(meta) && meta['truncated'] === true) return false
  if (isOmissionNotice(text)) return false
  if (text.includes(PRUNE_MARKER)) return false
  if (hasTruncationFooter(text)) return false
  if (SEARCH_TRUNCATION_RE.test(text)) return false

  const trimmed = text.trim()
  if (trimmed.length === 0) return false

  let resolvedJson = parsedJson
  if (resolvedJson === undefined && trimmed.startsWith('{')) {
    resolvedJson = tryParsePlainRecord(trimmed)
    if (resolvedJson === undefined) return false
  } else if (resolvedJson === undefined && JSON_ARRAY_PREFIX_RE.test(trimmed)) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (!Array.isArray(parsed)) return false
    } catch {
      return false
    }
  }

  if (resolvedJson !== undefined) {
    if (resolvedJson['truncated'] === true || resolvedJson['stale'] === true) return false
  } else if (PARTIAL_OR_STALE_KB_READ_RE.test(text)) {
    return false
  }
  return true
}

/**
 * Resolve the surface index starting at which recent user turns remain 100% verbatim.
 * @param totalNodes - total surface node count.
 * @param protectRecentUserTurns - number of trailing user turns to protect.
 * @param userTurnStartIndices - surface indices starting explicit user turns.
 * @param fallbackTurnStartIndices - surface indices starting model/tool turns when no user turns exist.
 * @returns exclusive upper surface index eligible for masking/folding.
 */
export function resolveProtectedTurnBoundaryFromIndices(
  totalNodes: number,
  protectRecentUserTurns: number,
  userTurnStartIndices: readonly number[],
  fallbackTurnStartIndices: readonly number[],
): number {
  if (protectRecentUserTurns === 0) return totalNodes
  const turnStartIndices = userTurnStartIndices.length > 0
    ? userTurnStartIndices
    : fallbackTurnStartIndices
  if (turnStartIndices.length < protectRecentUserTurns) {
    return 0
  }
  const boundaryIdx = turnStartIndices[turnStartIndices.length - protectRecentUserTurns]
  /* v8 ignore next -- length guard above guarantees an in-bounds index. */
  return boundaryIdx ?? 0
}

/**
 * Extract normalized file paths matched by a `glob` or `grep` output.
 * @param toolName - search tool name (`'glob'` or `'grep'`).
 * @param meta - structured `tool/result` event metadata.
 * @param text - concatenated tool-result text.
 * @returns deduplicated list of normalized file paths.
 */
export function extractSearchMatchedPaths(
  toolName: string,
  meta: unknown,
  text: string,
): readonly string[] {
  const paths = new Set<string>()
  if (isPlainRecord(meta)) {
    if (toolName === 'glob' && Array.isArray(meta['paths'])) {
      for (const item of meta['paths']) {
        if (typeof item === 'string') {
          const normalized = normalizeFilePath(item)
          if (normalized.length > 0) paths.add(normalized)
        }
      }
    } else if (toolName === 'grep' && Array.isArray(meta['files'])) {
      for (const item of meta['files']) {
        if (isPlainRecord(item) && typeof item['path'] === 'string') {
          const normalized = normalizeFilePath(item['path'])
          if (normalized.length > 0) paths.add(normalized)
        }
      }
    }
  }
  if (toolName === 'glob') {
    for (const rawLine of text.split(/\r?\n/u)) {
      const line = rawLine.trim()
      if (
        line.length === 0
        || line === 'No files found'
        || line === '[... tool result middle pruned ...]'
        || line.startsWith('(Showing ')
        || line.startsWith('(Full ')
      ) {
        continue
      }
      const normalized = normalizeFilePath(line)
      if (normalized.length > 0) paths.add(normalized)
    }
  } else if (toolName === 'grep') {
    for (const rawLine of text.split(/\r?\n/u)) {
      const line = rawLine.trim()
      if (
        line.length === 0
        || line === 'No matches found'
        || line === '[... tool result middle pruned ...]'
        || GREP_FOUND_RE.test(line)
        || GREP_LINE_RE.test(line)
        || line.startsWith('(Full grep result stored at:')
        || line.startsWith('(The complete result ')
      ) {
        continue
      }
      const normalized = normalizeFilePath(line)
      if (normalized.length > 0) paths.add(normalized)
    }
  }
  return [...paths]
}

/**
 * Build a canonical deduplication key for search/outline parameters including defaults.
 * @param toolName - search or outline tool name.
 * @param args - parsed call arguments.
 * @returns canonical JSON string key.
 */
export function canonicalSearchArgsKey(toolName: string, args: Record<string, unknown>): string {
  switch (toolName) {
    case 'grep': {
      const pattern = typeof args['pattern'] === 'string' ? args['pattern'] : ''
      const rawPath = trimNonEmptyString(args['path'])
      const pathNorm = rawPath === undefined ? '' : normalizeFilePath(rawPath)
      const include = trimNonEmptyString(args['include']) ?? ''
      const outputMode = trimNonEmptyString(args['output_mode']) ?? 'content'
      const caseInsensitive = args['case_insensitive'] === true
      const caseSensitive = typeof args['case_sensitive'] === 'boolean'
        ? args['case_sensitive']
        : !caseInsensitive
      const fixedStrings = args['fixed_strings'] === true
      const multiline = args['multiline'] === true
      const contextLines = parseNonNegativeInt(args['context_lines']) ?? 0
      const maxResults = parsePositiveInt(args['max_results']) ?? 0
      return JSON.stringify({
        case_insensitive: caseInsensitive,
        case_sensitive: caseSensitive,
        context_lines: contextLines,
        fixed_strings: fixedStrings,
        include,
        max_results: maxResults,
        multiline,
        output_mode: outputMode,
        path: pathNorm,
        pattern,
        toolName,
      })
    }
    case 'glob': {
      const pattern = trimNonEmptyString(args['pattern']) ?? ''
      const rawPath = trimNonEmptyString(args['path'])
      const pathNorm = rawPath === undefined ? '' : normalizeFilePath(rawPath)
      return JSON.stringify({ path: pathNorm, pattern, toolName })
    }
    case 'avenlo_kb_search': {
      const query = trimNonEmptyString(args['query']) ?? ''
      const rawPrefix = trimNonEmptyString(args['path_prefix'])
      const pathPrefix = rawPrefix === undefined ? '' : normalizeFilePath(rawPrefix)
      const libraryId = trimNonEmptyString(args['library_id']) ?? ''
      const topK = parsePositiveInt(args['top_k']) ?? 6
      return JSON.stringify({ library_id: libraryId, path_prefix: pathPrefix, query, toolName, top_k: topK })
    }
    case 'avenlo_kb_outline': {
      const rawPath = trimNonEmptyString(args['path'])
      const pathNorm = rawPath === undefined ? '' : normalizeFilePath(rawPath)
      const libraryId = trimNonEmptyString(args['library_id']) ?? ''
      return JSON.stringify({ library_id: libraryId, path: pathNorm, toolName })
    }
    case 'avenlo_memory_search': {
      const query = trimNonEmptyString(args['query']) ?? ''
      const category = trimNonEmptyString(args['category']) ?? ''
      const domain = trimNonEmptyString(args['domain']) ?? ''
      const topic = trimNonEmptyString(args['topic']) ?? ''
      const crossWorkspace = args['cross_workspace'] === true
      const limit = parsePositiveInt(args['limit']) ?? 5
      return JSON.stringify({
        category,
        cross_workspace: crossWorkspace,
        domain,
        limit,
        query,
        toolName,
        topic,
      })
    }
    default:
      return canonicalJsonString({ toolName, args })
  }
}

/**
 * Extract the bucket key and display label for a GUI observation tool output.
 * @param toolName - observation tool name.
 * @param args - parsed tool arguments.
 * @param text - concatenated observation text.
 * @returns canonical bucket key and target label.
 */
export function extractObservationTargetKey(
  toolName: string,
  args: Record<string, unknown>,
  text: string,
): { readonly bucketKey: string; readonly targetLabel: string } {
  if (toolName === 'avenlo_observe_windows') {
    return { bucketKey: 'avenlo_observe_windows', targetLabel: 'windows' }
  }
  const parsed = tryParsePlainRecord(text)
  if (parsed !== undefined) {
    const uiTree = isPlainRecord(parsed['uiTree']) ? parsed['uiTree'] : undefined
    const activeWindow = isPlainRecord(parsed['activeWindow']) ? parsed['activeWindow'] : undefined
    const rawWindowId = uiTree?.['windowId'] ?? activeWindow?.['windowId']
    if (typeof rawWindowId === 'string' && rawWindowId.trim().length > 0) {
      const wid = rawWindowId.trim()
      return { bucketKey: `screen:window:${wid}`, targetLabel: wid }
    }
    if (typeof rawWindowId === 'number' && Number.isFinite(rawWindowId)) {
      const wid = String(rawWindowId)
      return { bucketKey: `screen:window:${wid}`, targetLabel: wid }
    }
    const parsedTarget = trimNonEmptyString(parsed['target'])
    if (parsedTarget !== undefined) {
      return { bucketKey: `screen:target:${parsedTarget.toLowerCase()}`, targetLabel: parsedTarget }
    }
  }
  const argTarget = trimNonEmptyString(args['target']) ?? 'screen'
  return { bucketKey: `screen:target:${argTarget.toLowerCase()}`, targetLabel: argTarget }
}

function detectShellRunnerKind(tokens: readonly string[]): string | undefined {
  for (let i = 0; i < tokens.length; i += 1) {
    const raw = tokens[i]
    if (raw === undefined) continue
    const lower = raw.toLowerCase()
    const base = lower.split(/[\\/]/u).pop() ?? lower
    if (base === 'vitest' || base === 'jest' || base === 'mocha' || base === 'pytest') return base
    if (base === 'oxlint' || base === 'eslint' || base === 'biome') return base
    if (base === 'tsc') return 'tsc'
    if (base === 'go' && tokens[i + 1]?.toLowerCase() === 'test') return 'go-test'
    if (base === 'cargo' && tokens[i + 1]?.toLowerCase() === 'test') return 'cargo-test'
  }
  return undefined
}

function tokenizeShellCommand(command: string): string[] {
  if (!command.includes('"') && !command.includes("'")) {
    const trimmed = command.trim()
    return trimmed.length === 0 ? [] : trimmed.split(/\s+/u)
  }
  const tokens: string[] = []
  const tokenRe = /"([^"]*)"|'([^']*)'|(\S+)/gu
  for (const match of command.matchAll(tokenRe)) {
    const tok = match[1] ?? match[2] ?? match[3]
    if (tok !== undefined && tok.length > 0) tokens.push(tok)
  }
  return tokens
}

function extractShellCheckTargets(
  tokens: readonly string[],
  normalizedWorkdir: string,
): readonly string[] {
  const targets = new Set<string>()
  for (const tok of tokens) {
    if (tok.length === 0) continue
    if (tok === '&&' || tok === '||' || tok === ';' || tok === '|') continue
    if (tok.startsWith('-')) {
      const eqIdx = tok.indexOf('=')
      if (eqIdx > 0) {
        const val = tok.slice(eqIdx + 1)
        if (!val.includes('://') && (val.includes('/') || val.includes('\\') || CHECK_TARGET_EXT_RE.test(val))) {
          const norm = normalizeFilePath(val)
          if (norm.length > 0 && norm !== '.') targets.add(norm)
        }
      }
      continue
    }
    if (tok.includes('://')) continue
    if (tok.includes('/') || tok.includes('\\') || CHECK_TARGET_EXT_RE.test(tok)) {
      let norm = normalizeFilePath(tok)
      if (
        normalizedWorkdir.length > 0
        && norm.length > 0
        && !norm.startsWith('/')
        && !DRIVE_PREFIX_RE.test(norm)
      ) {
        norm = normalizeFilePath(`${normalizedWorkdir}/${norm}`)
      }
      if (norm.length > 0 && norm !== '.') targets.add(norm)
    }
  }
  return [...targets]
}

/**
 * Extract canonical error-matching scope for aged error-preserving masking.
 * @param toolName - invoked tool name.
 * @param meta - structured `tool/result` event metadata.
 * @param text - concatenated tool-result text.
 * @param args - parsed tool call arguments.
 * @returns canonical error scope or `undefined` when unidentifiable.
 */
export function extractErrorScope(
  toolName: string,
  meta: unknown,
  text: string,
  args: Record<string, unknown>,
): ErrorScope | undefined {
  if (toolName.length === 0) return undefined

  if (toolName === 'avenlo_kb_read' || toolName === 'avenlo_kb_outline') {
    const parsedJson = tryParsePlainRecord(text)
    const pathInfo = extractFilePath(meta, text, args, parsedJson)
    if (toolName === 'avenlo_kb_read') {
      const docId = trimNonEmptyString(args['document_id'])
      const kbMeta = extractKbReadMetadata(args, text, parsedJson, pathInfo?.normalizedPath ?? docId ?? '')
      if (pathInfo === undefined && docId === undefined) return undefined
      return {
        toolName,
        canonicalTarget: `${kbMeta.resourceKey}\u0000${String(kbMeta.contentOffset)}`,
        fileTarget: kbMeta.libraryId === undefined ? pathInfo?.normalizedPath : undefined,
        isFileMutation: false,
        runnerKind: undefined,
        checkTargets: [],
      }
    }
    if (pathInfo === undefined) return undefined
    const libId = trimNonEmptyString(args['library_id']) ?? ''
    return {
      toolName,
      canonicalTarget: `kb-outline\u0000${libId}\u0000${pathInfo.normalizedPath}`,
      fileTarget: libId.length === 0 ? pathInfo.normalizedPath : undefined,
      isFileMutation: false,
      runnerKind: undefined,
      checkTargets: [],
    }
  }

  const fileKind = classifyFileTool(toolName, args)
  if (fileKind !== 'other') {
    const pathInfo = extractFilePath(meta, text, args)
    if (pathInfo === undefined) return undefined
    return {
      toolName,
      canonicalTarget: pathInfo.normalizedPath,
      fileTarget: pathInfo.normalizedPath,
      isFileMutation: fileKind === 'mutation',
      runnerKind: undefined,
      checkTargets: [],
    }
  }

  if (SEARCH_TOOL_NAMES.has(toolName)) {
    return {
      toolName,
      canonicalTarget: canonicalSearchArgsKey(toolName, args),
      fileTarget: undefined,
      isFileMutation: false,
      runnerKind: undefined,
      checkTargets: [],
    }
  }

  if (SHELL_TOOL_NAMES.has(toolName)) {
    const rawCommand = trimNonEmptyString(args['command']) ?? trimNonEmptyString(args['script'])
    if (rawCommand === undefined) return undefined
    const workdir = trimNonEmptyString(args['workdir']) ?? trimNonEmptyString(args['cwd'])
    const normalizedWorkdir = workdir === undefined ? '' : normalizeFilePath(workdir)
    const normalizedCmd = rawCommand.replace(/\s+/gu, ' ').trim()
    const canonicalTarget = normalizedWorkdir.length > 0
      ? `${normalizedWorkdir}\u0000${normalizedCmd}`
      : normalizedCmd
    const tokens = tokenizeShellCommand(rawCommand)
    const runnerKind = detectShellRunnerKind(tokens)
    const checkTargets = runnerKind !== undefined
      ? extractShellCheckTargets(tokens, normalizedWorkdir)
      : []
    return {
      toolName,
      canonicalTarget,
      fileTarget: undefined,
      isFileMutation: false,
      runnerKind,
      checkTargets,
    }
  }

  const pathInfo = extractFilePath(meta, text, args)
  if (pathInfo !== undefined) {
    return {
      toolName,
      canonicalTarget: pathInfo.normalizedPath,
      fileTarget: pathInfo.normalizedPath,
      isFileMutation: false,
      runnerKind: undefined,
      checkTargets: [],
    }
  }

  if (Object.keys(args).length > 0) {
    return {
      toolName,
      canonicalTarget: canonicalJsonString(args),
      fileTarget: undefined,
      isFileMutation: false,
      runnerKind: undefined,
      checkTargets: [],
    }
  }

  return undefined
}
