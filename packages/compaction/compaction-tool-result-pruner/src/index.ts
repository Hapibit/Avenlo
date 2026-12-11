/**
 * Replay-safe, model-free tool-result pruning service.
 *
 * @module @deepseek-ai/dsh-compaction-tool-result-pruner
 */

import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { freezeMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, ToolResultMessage } from '@deepseek-ai/dsh-session'
// Type-only: the `compaction/*` SessionEventMap merges (the shadow-price event).
import type {} from '@deepseek-ai/dsh-compaction'
// Type-only: the `ctx.tokenMeter` Context merge for the declared injection.
import type {} from '@deepseek-ai/dsh-token-meter'
import {
  AUTO_SPILL_DIR_PREFIX,
  codePointLength,
  DEFAULT_AUTO_SPILL_TTL_MS,
  DEFAULT_PROTECTED_AGED_TOOL_NAMES,
  DEFAULT_SPILL_MIN_CHARS,
  DEFAULTS,
  isProtectedToolName,
  PRUNE_MARKER,
  resolveAgedPruneOptions,
  resolveConfig,
  resolveDuplicatePruneOptions,
  resolveFoldSupersededSearchesOptions,
  resolveStaleReadPruneOptions,
  utf16IndexForCodePointOffset,
} from './config.ts'
import type {
  AgedPruneOptions,
  DuplicatePruneOptions,
  EstimateLayer1SavingsOptions,
  FoldSupersededSearchesOptions,
  Layer1SavingsEstimate,
  PrunedEntry,
  PruneResult,
  ResolvedConfig,
  StaleReadPruneOptions,
  ToolResultPruneConfig,
  ToolResultPruneOutcome,
} from './types.ts'

export {
  AGED_PRUNE_DEFAULTS,
  AUTO_SPILL_DIR_PREFIX,
  codePointLength,
  DEFAULT_AUTO_SPILL_TTL_MS,
  DEFAULT_PROTECTED_AGED_TOOL_NAMES,
  DEFAULT_SPILL_MIN_CHARS,
  DEFAULTS,
  DUPLICATE_PRUNE_DEFAULTS,
  isProtectedToolName,
  normalizeSpillDir,
  PRUNE_MARKER,
  resolveAgedPruneOptions,
  resolveConfig,
  resolveDuplicatePruneOptions,
  resolveFoldSupersededSearchesOptions,
  resolveStaleReadPruneOptions,
  SEARCH_FOLD_DEFAULTS,
  STALE_READ_PRUNE_DEFAULTS,
  utf16IndexForCodePointOffset,
} from './config.ts'
export type {
  AgedPruneOptions,
  DuplicatePruneOptions,
  EstimateLayer1SavingsOptions,
  FoldSupersededSearchesOptions,
  Layer1SavingsByPass,
  Layer1SavingsEstimate,
  PrunedEntry,
  PruneResult,
  ResolvedAgedPruneOptions,
  ResolvedConfig,
  ResolvedDuplicatePruneOptions,
  ResolvedFoldSupersededSearchesOptions,
  ResolvedStaleReadPruneOptions,
  StaleReadPruneOptions,
  ToolResultPruneConfig,
  ToolResultPruneOutcome,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    toolResultPruner: ToolResultPruner
  }
}

interface SnapshotCandidate {
  readonly seq: SessionSeq
  readonly event: SessionEvent<'tool/result'>
}

interface DuplicateCandidate {
  readonly surfaceIdx: number
  readonly seq: SessionSeq
  readonly event: SessionEvent<'tool/result'>
  readonly original: ToolResultMessage
  readonly toolName: string
  readonly charsBefore: number
}

interface ResolvedToolCall {
  name: string
  args: Record<string, unknown>
  hasNonEmptyArgs: boolean
}

interface SessionToolCallIndex {
  nextSeq: number
  readonly byCallId: Map<string, ResolvedToolCall>
}

interface LineRange {
  readonly start: number
  readonly end: number
}

interface StaleReadEntry {
  readonly surfaceIdx: number
  readonly seq: SessionSeq
  readonly event: SessionEvent<'tool/result'>
  readonly original: ToolResultMessage
  readonly displayPath: string
  readonly normalizedPath: string
  readonly bucketKey: string
  readonly charsBefore: number
  readonly range: LineRange | undefined
  readonly isIntactWitness: boolean
  readonly isKbRead: boolean
  readonly kbLibraryId: string | undefined
  readonly contentOffset: number
  readonly isPaginated: boolean
}

interface PlannedTextReplacement {
  readonly surfaceIdx: number
  readonly seq: SessionSeq
  readonly event: SessionEvent<'tool/result'>
  readonly original: ToolResultMessage
  readonly charsBefore: number
  readonly noticeText: string
  readonly charsAfter: number
}

interface PlannedBlockReplacement {
  readonly seq: SessionSeq
  readonly event: SessionEvent<'tool/result'>
  readonly original: ToolResultMessage
  readonly content: ContentBlock[]
  readonly charsBefore: number
  readonly charsAfter: number
  readonly spillPath?: string
}

interface MutationSurfaceEntry {
  readonly surfaceIdx: number
  readonly normalizedPath: string
}

interface ErrorScope {
  readonly toolName: string
  readonly canonicalTarget: string
  readonly fileTarget: string | undefined
  readonly isFileMutation: boolean
  readonly runnerKind: string | undefined
  readonly checkTargets: readonly string[]
}

const DUPLICATE_NOTICE_PREFIX = '[Duplicate output of '
const DUPLICATE_NOTICE_SUFFIX = ' chars) omitted — identical content appears verbatim later in this conversation]'

const STALE_READ_NOTICE_PREFIX = '[Stale file read of '
const STALE_READ_SUPERSEDED_SUFFIX = ' chars) omitted — superseded by a newer covering read later in this conversation]'
const STALE_READ_MODIFIED_SUFFIX = ' chars) omitted — file was modified later in this conversation]'

const SEARCH_FOLD_NOTICE_PREFIX = '[Superseded search output of '
const SEARCH_FOLD_DUPLICATE_SUFFIX = ' chars) omitted — superseded by a newer identical query later in this conversation]'
const SEARCH_FOLD_OUTLINE_SUFFIX = ' chars) omitted — superseded by a newer outline read later in this conversation]'
const SEARCH_FOLD_MUTATED_SUFFIX = ' chars) omitted — matched or scoped path was modified later in this conversation]'

const SPILL_LOCATOR_RE = new RegExp(
  [
    'Full (?:formatted|grep|sorted) result stored at:\\s*([^\\r\\n]+)',
    'Full tool output saved at:\\s*([^\\r\\n]+)',
    '\\[Original output \\([^)\\r\\n]+\\) exceeded [^)\\r\\n]+ spill cap and was NOT saved to disk;[^\\r\\n]*\\]',
  ].join('|'),
  'gu',
)
const MAX_SPILL_BYTES = 2 * 1024 * 1024
const AUTO_SPILL_ROOT_RE = /^dsh-tool-spill-[A-Za-z0-9]{6}$/u

interface SpilledOutputInfo {
  readonly path?: string
  readonly locatorLine: string
}

/**
 * Derive a collision-free, traversal-safe directory segment for a session spill folder
 * by combining a sanitized readable prefix with a 12-hex-char SHA-256 digest of `raw`.
 * @param raw - raw session identifier.
 * @returns bounded filesystem-safe segment string.
 */
export function sanitizeSpillSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '').slice(0, 48)
  const prefix = cleaned.length > 0 ? cleaned : 'session'
  const hash = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 12)
  return `${prefix}-${hash}`
}

/**
 * Best-effort TTL sweep for orphaned `dsh-tool-spill-*` temp directories left behind by dead processes.
 * Skips symlinks, non-directories, `activeRoot`, and directories not owned by the current user on POSIX.
 * @param baseDir - parent directory to scan (defaults to `os.tmpdir()`).
 * @param maxAgeMs - maximum age in milliseconds before an empty/stale auto-spill dir is removed.
 * @param activeRoot - optional live auto-spill root owned by the caller to preserve.
 * @returns count of removed stale directories.
 */
export function sweepStaleAutoSpillDirs(
  baseDir: string = tmpdir(),
  maxAgeMs: number = DEFAULT_AUTO_SPILL_TTL_MS,
  activeRoot?: string,
): number {
  let entries: string[]
  try {
    entries = readdirSync(baseDir)
  } catch {
    return 0
  }
  const resolvedActive = activeRoot === undefined ? undefined : resolve(activeRoot)
  const cutoffMs = Date.now() - Math.max(0, maxAgeMs)
  let removed = 0
  for (const name of entries) {
    if (!AUTO_SPILL_ROOT_RE.test(name)) continue
    const candidate = resolve(baseDir, name)
    if (resolvedActive !== undefined && candidate === resolvedActive) continue
    try {
      const stats = lstatSync(candidate)
      if (stats.isSymbolicLink() || !stats.isDirectory()) continue
      if (process.platform !== 'win32' && process.geteuid !== undefined) {
        if (stats.uid !== process.geteuid() || (stats.mode & 0o022) !== 0) continue
      }
      if (stats.mtimeMs >= cutoffMs) continue
      rmSync(candidate, { recursive: true, force: true })
      removed += 1
    } catch {
      // Best-effort sweep: ignore transient races or permission faults.
    }
  }
  return removed
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${bytes} B`
}

function formatSpillCapExceededNotice(byteLength: number): string {
  return `[Original output (${formatBytes(byteLength)}) exceeded ${formatBytes(MAX_SPILL_BYTES)} spill cap and was NOT saved to disk; head/tail excerpts retained below]`
}

function spillToolOutputToDisk(
  spillDir: string,
  sessionId: string,
  seq: SessionSeq,
  blocks: readonly ContentBlock[],
): { readonly info: SpilledOutputInfo; readonly sessionFolder?: string } | undefined {
  const textParts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text') textParts.push(block.text)
  }
  if (textParts.length === 0) return undefined
  const fullText = textParts.join('\n')
  const byteLength = Buffer.byteLength(fullText, 'utf8')
  if (byteLength === 0) return undefined
  if (byteLength > MAX_SPILL_BYTES) {
    return {
      info: {
        locatorLine: formatSpillCapExceededNotice(byteLength),
      },
    }
  }

  const sessionFolder = join(spillDir, sanitizeSpillSegment(sessionId))
  const finalPath = join(sessionFolder, `seq-${seq}.txt`)
  const tmpPath = join(sessionFolder, `.seq-${seq}.${randomUUID()}.tmp`)
  try {
    mkdirSync(sessionFolder, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      chmodSync(sessionFolder, 0o700)
    }
    writeFileSync(tmpPath, fullText, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    if (process.platform !== 'win32') {
      chmodSync(tmpPath, 0o600)
    }
    renameSync(tmpPath, finalPath)
  } catch {
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      // Best-effort temp file cleanup on spill failure.
    }
    return undefined
  }
  const lineCount = fullText.split('\n').length
  const normalizedPath = finalPath.replaceAll('\\', '/')
  return {
    sessionFolder,
    info: {
      path: finalPath,
      locatorLine:
        `Full tool output saved at: ${normalizedPath} (${lineCount} lines, ${byteLength} bytes; `
        + 'use `read` with offset/limit to inspect omitted lines).',
    },
  }
}

const FILE_READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read',
  'read_file',
  'avenlo_graph_read',
  'avenlo_kb_read',
])

const PARTIAL_GRAPH_READ_RE = /"(?:summaryOnly|truncated)"\s*:\s*true/u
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

type FileToolKind = 'read' | 'mutation' | 'other'

function classifyFileTool(toolName: string, args: Record<string, unknown>): FileToolKind {
  if (FILE_READ_TOOL_NAMES.has(toolName)) return 'read'
  if (toolName === 'str_replace_editor') {
    const command = trimNonEmptyString(args['command'])?.toLowerCase()
    return command === 'view' ? 'read' : 'mutation'
  }
  if (FILE_MUTATION_TOOL_NAMES.has(toolName)) return 'mutation'
  return 'other'
}

const SEARCH_TOOL_NAMES: ReadonlySet<string> = new Set([
  'grep',
  'glob',
  'avenlo_kb_search',
  'avenlo_kb_outline',
  'avenlo_memory_search',
])

const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'bash',
  'pwsh',
  'bash_persistent',
  'pwsh_persistent',
])

function formatDuplicateNotice(toolName: string, charsBefore: number): string {
  return `${DUPLICATE_NOTICE_PREFIX}${toolName} (${charsBefore}${DUPLICATE_NOTICE_SUFFIX}`
}

function isDuplicateOmissionNotice(text: string): boolean {
  if (!text.startsWith(DUPLICATE_NOTICE_PREFIX) || !text.endsWith(DUPLICATE_NOTICE_SUFFIX)) {
    return false
  }
  const inner = text.slice(DUPLICATE_NOTICE_PREFIX.length, text.length - DUPLICATE_NOTICE_SUFFIX.length)
  const openParen = inner.lastIndexOf(' (')
  if (openParen <= 0) return false
  return /^[1-9]\d*$/.test(inner.slice(openParen + 2))
}

function formatStaleReadNotice(
  displayPath: string,
  charsBefore: number,
  reason: 'superseded' | 'modified',
  range?: LineRange,
): string {
  const suffix = reason === 'superseded'
    ? STALE_READ_SUPERSEDED_SUFFIX
    : STALE_READ_MODIFIED_SUFFIX
  const rangePrefix = range !== undefined && Number.isFinite(range.end)
    ? `lines ${range.start}-${range.end}, `
    : ''
  return `${STALE_READ_NOTICE_PREFIX}${displayPath} (${rangePrefix}${charsBefore}${suffix}`
}

/**
 * Determine whether `text` is an omission notice previously emitted by
 * {@link ToolResultPruner.foldSupersededFileReads}.
 * @param text - tool-result text to inspect.
 * @returns `true` when `text` matches a stale-read omission notice.
 */
export function isStaleReadOmissionNotice(text: string): boolean {
  if (!text.startsWith(STALE_READ_NOTICE_PREFIX)) return false
  let suffixLength = 0
  if (text.endsWith(STALE_READ_SUPERSEDED_SUFFIX)) {
    suffixLength = STALE_READ_SUPERSEDED_SUFFIX.length
  } else if (text.endsWith(STALE_READ_MODIFIED_SUFFIX)) {
    suffixLength = STALE_READ_MODIFIED_SUFFIX.length
  } else {
    return false
  }
  const inner = text.slice(STALE_READ_NOTICE_PREFIX.length, text.length - suffixLength)
  const openParen = inner.lastIndexOf(' (')
  if (openParen <= 0) return false
  const meta = inner.slice(openParen + 2)
  if (/^[1-9]\d*$/.test(meta)) return true
  const rangedMatch = /^lines ([1-9]\d*)-([1-9]\d*), ([1-9]\d*)$/.exec(meta)
  if (rangedMatch === null) return false
  const start = Number(rangedMatch[1])
  const end = Number(rangedMatch[2])
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start
}

function sanitizeDescriptorValue(raw: string, maxChars = 80): string {
  const collapsed = raw.replace(/\s+/gu, ' ').trim().replaceAll('"', '\'')
  if (codePointLength(collapsed) <= maxChars) return collapsed
  const cut = utf16IndexForCodePointOffset(collapsed, Math.max(1, maxChars - 1))
  return `${collapsed.slice(0, cut)}…`
}

function formatSearchFoldNotice(
  toolName: string,
  args: Record<string, unknown>,
  charsBefore: number,
  reason: 'duplicate' | 'outline' | 'mutated',
): string {
  const parts: string[] = []
  const query = trimNonEmptyString(args['query'])
  if (query !== undefined) parts.push(`query="${sanitizeDescriptorValue(query)}"`)
  const pattern = trimNonEmptyString(args['pattern'])
  if (pattern !== undefined) parts.push(`pattern="${sanitizeDescriptorValue(pattern)}"`)
  const pathVal = trimNonEmptyString(args['path']) ?? trimNonEmptyString(args['path_prefix'])
  if (pathVal !== undefined) parts.push(`path="${sanitizeDescriptorValue(pathVal)}"`)
  const libraryId = trimNonEmptyString(args['library_id'])
  if (libraryId !== undefined) parts.push(`library_id="${sanitizeDescriptorValue(libraryId, 40)}"`)
  const domain = trimNonEmptyString(args['domain'])
  if (domain !== undefined) parts.push(`domain="${sanitizeDescriptorValue(domain, 32)}"`)

  const descriptor = parts.length > 0 ? `${parts.join(', ')}, ` : ''
  const suffix = reason === 'duplicate'
    ? SEARCH_FOLD_DUPLICATE_SUFFIX
    : reason === 'outline'
      ? SEARCH_FOLD_OUTLINE_SUFFIX
      : SEARCH_FOLD_MUTATED_SUFFIX
  return `${SEARCH_FOLD_NOTICE_PREFIX}${toolName} (${descriptor}${charsBefore}${suffix}`
}

/**
 * Determine whether `text` is an omission notice previously emitted by
 * {@link ToolResultPruner.foldSupersededSearches}.
 * @param text - tool-result text to inspect.
 * @returns `true` when `text` matches a superseded-search omission notice.
 */
export function isSearchFoldOmissionNotice(text: string): boolean {
  if (!text.startsWith(SEARCH_FOLD_NOTICE_PREFIX)) return false
  let suffixLength = 0
  if (text.endsWith(SEARCH_FOLD_DUPLICATE_SUFFIX)) {
    suffixLength = SEARCH_FOLD_DUPLICATE_SUFFIX.length
  } else if (text.endsWith(SEARCH_FOLD_OUTLINE_SUFFIX)) {
    suffixLength = SEARCH_FOLD_OUTLINE_SUFFIX.length
  } else if (text.endsWith(SEARCH_FOLD_MUTATED_SUFFIX)) {
    suffixLength = SEARCH_FOLD_MUTATED_SUFFIX.length
  } else {
    return false
  }
  const inner = text.slice(SEARCH_FOLD_NOTICE_PREFIX.length, text.length - suffixLength)
  const openParen = inner.lastIndexOf(' (')
  if (openParen <= 0) return false
  const meta = inner.slice(openParen + 2)
  return /^(?:.+,\s*)?[1-9]\d*$/.test(meta)
}

function isOmissionNotice(text: string): boolean {
  return isDuplicateOmissionNotice(text)
    || isStaleReadOmissionNotice(text)
    || isSearchFoldOmissionNotice(text)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function trimNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 ? value : undefined
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^[1-9]\d*$/.test(trimmed)) {
      const parsed = Number(trimmed)
      return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined
    }
  }
  return undefined
}

function parseNonNegativeInt(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^(?:0|[1-9]\d*)$/.test(trimmed)) {
      const parsed = Number(trimmed)
      return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
    }
  }
  return undefined
}

function tryParsePlainRecord(text: string): Record<string, unknown> | undefined {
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
        sorted[key] = canonicalizeValue(field)
      }
    }
    return sorted
  }
  return value
}

function canonicalJsonString(value: unknown): string {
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

function normalizeFilePath(rawPath: string): string {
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
    && normalized.endsWith('/')
    && normalized !== '//'
    && !/^[a-z]:\/$/.test(normalized)
  ) {
    normalized = normalized.slice(0, -1)
  }
  return normalized
}

function extractFilePath(
  meta: unknown,
  text: string,
  args: Record<string, unknown>,
  parsedJson?: Record<string, unknown>,
): { readonly displayPath: string; readonly normalizedPath: string } | undefined {
  const metaPath = isPlainRecord(meta) ? trimNonEmptyString(meta['path']) : undefined
  const tagMatch = /^\s*<path>([^<\r\n]+)<\/path>/.exec(text)
  const tagPath = tagMatch === null ? undefined : trimNonEmptyString(tagMatch[1])
  const argPath = trimNonEmptyString(args['file_path'])
    ?? trimNonEmptyString(args['path'])
    ?? trimNonEmptyString(args['filePath'])
  const jsonPath = parsedJson !== undefined ? trimNonEmptyString(parsedJson['path']) : undefined

  const rawPath = metaPath ?? tagPath ?? argPath ?? jsonPath
  if (rawPath === undefined) return undefined
  const normalizedPath = normalizeFilePath(rawPath)
  if (normalizedPath.length === 0) return undefined
  return { displayPath: rawPath, normalizedPath }
}

interface KbReadMetadata {
  readonly resourceKey: string
  readonly libraryId: string | undefined
  readonly contentOffset: number
  readonly isPaginated: boolean
  readonly isStaleOrTruncated: boolean
}

function extractKbReadMetadata(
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

function extractKbReadLineRange(
  args: Record<string, unknown>,
  parsedJson: Record<string, unknown> | undefined,
  text: string,
): LineRange | undefined {
  if (text.includes(PRUNE_MARKER)) return undefined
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

function cleanMatchedSpillLocator(rawMatch: string): string {
  let text = rawMatch.trim()
  while (text.endsWith(')')) {
    let balance = 0
    for (const ch of text) {
      if (ch === '(') balance += 1
      else if (ch === ')') balance -= 1
    }
    if (balance < 0) {
      text = text.slice(0, -1).trimEnd()
    } else {
      break
    }
  }
  return text
}

function compactSpillLocator(loc: string): string {
  if (loc.startsWith('Full tool output saved at:')) {
    return loc.replace(/\s+\(\d+\s+lines?,\s*\d+\s+bytes;[^)]*\)\.?$/u, '').trimEnd()
  }
  if (/^Full (?:formatted|grep|sorted) result stored at:/u.test(loc)) {
    return loc.replace(/\.\s+(?:Use|Run|Call|Inspect|Read|Grep)\b[^.]*\.?$/iu, '').trimEnd()
  }
  if (loc.startsWith('[Original output (')) {
    return loc.replace(/\s+and was NOT saved to disk;\s*head\/tail excerpts retained below\]$/u, '; NOT saved to disk]')
  }
  return loc
}

function pathBasename(normalizedPath: string): string {
  const slash = normalizedPath.lastIndexOf('/')
  return slash >= 0 ? normalizedPath.slice(slash + 1) : normalizedPath
}

function extractSpillLocators(blocks: readonly ContentBlock[]): string[] {
  const locators: string[] = []
  const seen = new Set<string>()
  for (const block of blocks) {
    if (block.type !== 'text') continue
    SPILL_LOCATOR_RE.lastIndex = 0
    for (const match of block.text.matchAll(SPILL_LOCATOR_RE)) {
      const cleaned = cleanMatchedSpillLocator(match[0])
      if (cleaned.length > 0 && !seen.has(cleaned)) {
        seen.add(cleaned)
        locators.push(cleaned)
      }
    }
  }
  return locators
}

function pathMatchesTarget(candidate: string, target: string): boolean {
  if (candidate === target) return true
  if (candidate.length === 0 || target.length === 0) return false
  if (candidate.includes('/') && !target.startsWith('/') && !/^[a-z]:\//i.test(target) && candidate.endsWith(`/${target}`)) {
    return true
  }
  if (target.includes('/') && !candidate.startsWith('/') && !/^[a-z]:\//i.test(candidate) && target.endsWith(`/${candidate}`)) {
    return true
  }
  return false
}

function resolveProtectedTurnBoundaryFromIndices(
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

function extractSearchMatchedPaths(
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
        || /^Found (?:\d+ of )?\d+ match(?:es)?$/u.test(line)
        || /^Line \d+: /u.test(line)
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

function canonicalSearchArgsKey(toolName: string, args: Record<string, unknown>): string {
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
      return canonicalJsonString({
        toolName,
        pattern,
        path: pathNorm,
        include,
        output_mode: outputMode,
        case_insensitive: caseInsensitive,
        case_sensitive: caseSensitive,
        fixed_strings: fixedStrings,
        multiline,
        context_lines: contextLines,
        max_results: maxResults,
      })
    }
    case 'glob': {
      const pattern = trimNonEmptyString(args['pattern']) ?? ''
      const rawPath = trimNonEmptyString(args['path'])
      const pathNorm = rawPath === undefined ? '' : normalizeFilePath(rawPath)
      return canonicalJsonString({ toolName, pattern, path: pathNorm })
    }
    case 'avenlo_kb_search': {
      const query = trimNonEmptyString(args['query']) ?? ''
      const rawPrefix = trimNonEmptyString(args['path_prefix'])
      const pathPrefix = rawPrefix === undefined ? '' : normalizeFilePath(rawPrefix)
      const libraryId = trimNonEmptyString(args['library_id']) ?? ''
      const topK = parsePositiveInt(args['top_k']) ?? 6
      return canonicalJsonString({ toolName, query, path_prefix: pathPrefix, library_id: libraryId, top_k: topK })
    }
    case 'avenlo_kb_outline': {
      const rawPath = trimNonEmptyString(args['path'])
      const pathNorm = rawPath === undefined ? '' : normalizeFilePath(rawPath)
      const libraryId = trimNonEmptyString(args['library_id']) ?? ''
      return canonicalJsonString({ toolName, path: pathNorm, library_id: libraryId })
    }
    case 'avenlo_memory_search': {
      const query = trimNonEmptyString(args['query']) ?? ''
      const category = trimNonEmptyString(args['category']) ?? ''
      const domain = trimNonEmptyString(args['domain']) ?? ''
      const topic = trimNonEmptyString(args['topic']) ?? ''
      const crossWorkspace = args['cross_workspace'] === true
      const limit = parsePositiveInt(args['limit']) ?? 5
      return canonicalJsonString({
        toolName,
        query,
        category,
        domain,
        topic,
        cross_workspace: crossWorkspace,
        limit,
      })
    }
    default:
      return canonicalJsonString({ toolName, args })
  }
}

const CHECK_TARGET_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|py|go|rs|java|c|cpp|h|sh|ps1)$/iu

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
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (tok === undefined || tok.length === 0) continue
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
        && !/^[a-z]:\//i.test(norm)
      ) {
        norm = normalizeFilePath(`${normalizedWorkdir}/${norm}`)
      }
      if (norm.length > 0 && norm !== '.') targets.add(norm)
    }
  }
  return [...targets]
}

function extractErrorScope(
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
  if (isOmissionNotice(text)) return false
  if (text.includes(PRUNE_MARKER)) return false
  if (hasTruncationFooter(text)) return false
  if (SEARCH_TRUNCATION_RE.test(text)) return false
  if (isPlainRecord(meta) && meta['truncated'] === true) return false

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

function hasTruncationFooter(text: string): boolean {
  let trimmed = text.trimEnd()
  if (trimmed.endsWith('</content>')) {
    trimmed = trimmed.slice(0, -'</content>'.length).trimEnd()
  }
  if (trimmed.length === 0) return false
  const tailWindow = trimmed.length > 512 ? trimmed.slice(trimmed.length - 512) : trimmed
  const lines = tailWindow.split(/\r?\n/).filter(line => line.trim().length > 0)
  const footerSample = lines.slice(-2).join('\n')
  return /\boutput capped\b|\btruncated\b/i.test(footerSample)
}

function extractReadLineRange(
  meta: unknown,
  text: string,
  args: Record<string, unknown>,
): LineRange | undefined {
  // Priority A: structured tool-fs read meta (`offset`, `totalLines`, `lines`).
  if (isPlainRecord(meta)) {
    const offset = meta['offset']
    const totalLines = meta['totalLines']
    const lines = meta['lines']
    if (
      typeof offset === 'number'
      && Number.isInteger(offset)
      && offset >= 1
      && typeof totalLines === 'number'
      && Number.isInteger(totalLines)
      && totalLines >= 0
      && Array.isArray(lines)
    ) {
      let valid = true
      let firstLine: number | undefined
      let lastLine: number | undefined
      let previous = offset - 1
      for (const item of lines) {
        if (!isPlainRecord(item)) {
          valid = false
          break
        }
        const lineNumber = item['number']
        if (
          typeof lineNumber !== 'number'
          || !Number.isInteger(lineNumber)
          || lineNumber < 1
          || lineNumber <= previous
          || lineNumber > totalLines
        ) {
          valid = false
          break
        }
        if (firstLine === undefined) firstLine = lineNumber
        lastLine = lineNumber
        previous = lineNumber
      }
      if (valid) {
        if (firstLine !== undefined && lastLine !== undefined) {
          return { start: firstLine, end: lastLine }
        }
        return undefined
      }
    }
  }

  // Priority B: tool-fs read-render footer in concatenated text.
  const cappedMatch = /(?:^|\r?\n)\(Output capped\. Showing lines (\d+)-(\d+)\.[^\r\n]*\)\s*(?:<\/content>\s*)?$/.exec(text)
  if (cappedMatch !== null) {
    const start = parsePositiveInt(cappedMatch[1])
    const end = parsePositiveInt(cappedMatch[2])
    if (start !== undefined && end !== undefined && end >= start) {
      return { start, end }
    }
    return undefined
  }

  const showingMatch = /(?:^|\r?\n)\(Showing lines (\d+)-(\d+) of (\d+)\.[^\r\n]*\)\s*(?:<\/content>\s*)?$/.exec(text)
  if (showingMatch !== null) {
    const start = parsePositiveInt(showingMatch[1])
    const end = parsePositiveInt(showingMatch[2])
    if (start !== undefined && end !== undefined && end >= start) {
      return { start, end }
    }
    return undefined
  }

  const eofMatch = /(?:^|\r?\n)\(End of file - total (\d+) lines\)\s*(?:<\/content>\s*)?$/.exec(text)
  if (eofMatch !== null) {
    const total = parsePositiveInt(eofMatch[1])
    if (total === undefined) return undefined
    const start = parsePositiveInt(args['offset']) ?? 1
    return start <= total ? { start, end: total } : undefined
  }

  // Priority C: fallback when neither structured meta nor read-render footer is present.
  if (text.includes(PRUNE_MARKER) || hasTruncationFooter(text)) {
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

/** Explicit whitelist of user-authored / user-scheduled turn origins that open a user turn. */
const USER_TURN_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'user',
  'avenlo-pet',
  'avenlo-voice',
  'goal',
  'schedule',
])

/** Deterministic head/middle/tail pruning for current tool-result surface nodes. */
export class ToolResultPruner extends Service {
  // The token meter prices each shadowed node for its logged shadow-price
  // event, so pruning genuinely requires the pricing capability.
  static inject = ['tokenMeter']

  static Config: z<ToolResultPruneConfig> = z.object({
    thresholdChars: z.number().step(1).min(1).default(DEFAULTS.thresholdChars),
    headChars: z.number().step(1).min(0).default(DEFAULTS.headChars),
    tailChars: z.number().step(1).min(0).default(DEFAULTS.tailChars),
    spillDir: z.string(),
    spillMinChars: z.number().step(1).min(1),
    protectedToolNames: z.union([z.const(undefined), z.array(z.string())]),
  })

  /** Resolved and immutable character budgets. */
  readonly config: ResolvedConfig

  private readonly toolCallIndex = new WeakMap<Session, SessionToolCallIndex>()
  private autoSpillRoot: string | undefined
  private readonly ownedAutoSessionDirs = new Set<string>()
  private hasSweptStaleAutoDirs = false

  constructor(ctx: Context, config: ToolResultPruneConfig = {}) {
    super(ctx, 'toolResultPruner')
    this.config = resolveConfig(config)
    ctx.effect(() => () => {
      this.dispose()
    })
    ctx.on('session/disposed', (session) => {
      this._cleanupSessionSpill(String(session.id))
    })
  }

  /** Release any lazily-created ephemeral auto-spill directory owned by this pruner instance. */
  dispose(): void {
    if (this.autoSpillRoot !== undefined) {
      try {
        rmSync(this.autoSpillRoot, { recursive: true, force: true })
      } catch {
        // Best-effort cleanup on pruner disposal.
      }
      this.autoSpillRoot = undefined
    }
    this.ownedAutoSessionDirs.clear()
  }

  private _cleanupSessionSpill(sessionId: string): void {
    if (this.autoSpillRoot === undefined) return
    const sessionDir = join(this.autoSpillRoot, sanitizeSpillSegment(sessionId))
    this.ownedAutoSessionDirs.delete(sessionDir)
    try {
      rmSync(sessionDir, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup on session disposal.
    }
    if (this.ownedAutoSessionDirs.size === 0) {
      try {
        if (readdirSync(this.autoSpillRoot).length === 0) {
          rmSync(this.autoSpillRoot, { recursive: true, force: true })
          this.autoSpillRoot = undefined
        }
      } catch {
        // Ignore if already removed or inaccessible.
      }
    }
  }

  private _resolveSpillTarget(
    targetDir: string | undefined,
  ): { readonly root: string; readonly isAuto: boolean } | undefined {
    if (targetDir === undefined) return undefined
    if (targetDir !== 'auto') {
      return { root: targetDir, isAuto: false }
    }
    if (this.autoSpillRoot === undefined) {
      const created = mkdtempSync(join(tmpdir(), AUTO_SPILL_DIR_PREFIX))
      if (process.platform !== 'win32') {
        try {
          chmodSync(created, 0o700)
        } catch {
          // mkdtempSync already applies 0o700 on POSIX; chmod is defense-in-depth.
        }
      }
      this.autoSpillRoot = created
    }
    if (!this.hasSweptStaleAutoDirs) {
      this.hasSweptStaleAutoDirs = true
      sweepStaleAutoSpillDirs(tmpdir(), DEFAULT_AUTO_SPILL_TTL_MS, this.autoSpillRoot)
    }
    return { root: this.autoSpillRoot, isAuto: true }
  }

  /**
   * Measure text content in Unicode code points; non-text blocks cost zero.
   * @param blocks - tool-result content to measure.
   * @returns total Unicode code points across text blocks.
   */
  measureContent(blocks: readonly ContentBlock[]): number {
    let chars = 0
    for (const block of blocks) {
      if (block.type === 'text') chars += codePointLength(block.text)
    }
    return chars
  }

  /**
   * Replace an over-budget text middle while retaining rich-block order.
   * Text slicing is by Unicode code point, not UTF-16 code unit, so a retained
   * boundary cannot split a surrogate pair. Grapheme clusters may still split.
   * @param blocks - original tool-result content.
   * @returns pruned content, or `null` when the text is within budget.
   */
  pruneContent(blocks: readonly ContentBlock[]): ContentBlock[] | null {
    return this._pruneContentWithBudget(blocks, this.config)
  }

  /**
   * Prune every over-budget tool result from one stable current-surface snapshot.
   * Each replacement preserves the complete event data except for `content`,
   * cites the shadowed node so replay can recover the replacement input, and is
   * immediately preceded by a `compaction/prune` shadow-price event pricing the
   * shadowed node through the injected token meter, so pure consumers can
   * subtract it without per-node state.
   * @param session - session whose current surface is rewritten.
   * @returns landed replacements and aggregate Unicode-code-point savings.
   * @throws when the session rejects a replacement; replacements committed
   * earlier in the pass remain durable.
   */
  pruneSession(session: Session): PruneResult {
    const candidates: SnapshotCandidate[] = []
    for (const seq of [...session.surface.nodes]) {
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const event = session.eventAt(seq)
      /* v8 ignore next -- surface seqs are validated contiguous log references. */
      if (event?.type === 'tool/result') candidates.push({ seq, event })
    }
    return this._pruneCandidates(session, candidates, this.config)
  }

  /**
   * Progressively mask oversized tool results older than the most recent
   * `protectRecentUserTurns` user turns using tighter aged character budgets,
   * while keeping recent working context 100% verbatim. Aged errors whose
   * canonical `(toolName, target)` or scoped check target is resolved by a later
   * non-error execution on the surface use the compact `normalBudget`, while
   * unresolved/open aged errors retain the tail-heavy `errorBudget`. Uses the
   * exact same `compaction/prune` shadow-price and `surfaceOp: replace`
   * protocol as {@link pruneSession}, preserving rich non-text blocks and
   * Unicode code-point boundaries.
   * @param session - session whose aged tool-result surface nodes are rewritten.
   * @param options - optional overrides for recent-turn protection and aged budgets.
   * @returns landed replacements and aggregate Unicode-code-point savings.
   */
  pruneAgedToolResults(session: Session, options: AgedPruneOptions = {}): PruneResult {
    const replacements = this._planAgedPruneReplacements(session, options)
    return this._commitPlannedBlockReplacements(session, replacements)
  }

  /**
   * Losslessly deduplicate identical text-only non-error tool results on the
   * current surface. Whenever two or more eligible surface nodes come from the
   * same tool and contain byte-identical concatenated text of at least
   * `minDuplicateChars` Unicode code points, the latest occurrence is retained
   * 100% verbatim while every older identical occurrence is replaced via the
   * replay-safe `compaction/prune` shadow-price + `surfaceOp: replace` protocol
   * whenever the omission notice strictly reduces character count.
   * @param session - session whose current surface is inspected and rewritten.
   * @param options - optional overrides for the minimum duplicate code-point threshold.
   * @returns landed replacements in surface order and aggregate Unicode-code-point savings.
   */
  deduplicateRepeatedToolResults(
    session: Session,
    options: DuplicatePruneOptions = {},
  ): PruneResult {
    const replacements = this._planDuplicateReplacements(session, options)
    return this._commitPlannedTextReplacements(session, replacements)
  }

  /**
   * Fold obsolete file reads (including `avenlo_kb_read`) on the current surface
   * when either:
   * 1. A newer intact verbatim read of the same canonical path/resource key
   *    covers the earlier read's entire span/line interval; or
   * 2. A newer successful file mutation (`edit`, `write`, `edit_file`,
   *    `write_file`, `str_replace_editor`, `avenlo_graph_write`,
   *    `avenlo_graph_patch`) of the same canonical path occurred before the
   *    protected recent user turns boundary.
   *
   * Replacements preserve line coordinates `(lines S-E)` when finite and use the
   * replay-safe `compaction/prune` shadow-price + `surfaceOp: replace` protocol
   * whenever strictly shrinking.
   * @param session - session whose current surface is inspected and rewritten.
   * @param options - optional overrides for minimum read size and recent-turn protection.
   * @returns landed replacements in surface order and aggregate Unicode-code-point savings.
   */
  foldSupersededFileReads(
    session: Session,
    options: StaleReadPruneOptions = {},
  ): PruneResult {
    const replacements = this._planStaleReadReplacements(session, options)
    return this._commitPlannedTextReplacements(session, replacements)
  }

  /**
   * Fold obsolete search and outline tool outputs (`grep`, `glob`,
   * `avenlo_kb_search`, `avenlo_kb_outline`, `avenlo_memory_search`) strictly
   * before `protectRecentUserTurns` when superseded by a newer identical query,
   * a newer `avenlo_kb_outline` for the same `(path, library_id)`, or a later
   * file mutation intersecting the search's scoped `path` or matched file paths.
   * @param session - session whose current surface is inspected and rewritten.
   * @param options - optional overrides for minimum search size and recent-turn protection.
   * @returns promise resolving to landed replacements and aggregate Unicode-code-point savings.
   */
  async foldSupersededSearches(
    session: Session,
    options: FoldSupersededSearchesOptions = {},
  ): Promise<ToolResultPruneOutcome> {
    const replacements = this._planSupersededSearchReplacements(session, options)
    return Promise.resolve(this._commitPlannedTextReplacements(session, replacements))
  }

  /**
   * Synchronously estimate total and per-pass Layer-1 Unicode-code-point savings
   * across deduplication, stale-read folding, superseded-search folding, and aged
   * observation masking without mutating `session`. Each surface node is counted
   * at most once via a shared replaced-seq set.
   * @param session - session whose current surface is inspected read-only.
   * @param options - optional per-pass overrides matching the mutating passes.
   * @returns deduplicated total savings, distinct candidate count, and per-pass breakdown.
   */
  estimateLayer1Savings(
    session: Session,
    options: EstimateLayer1SavingsOptions = {},
  ): Layer1SavingsEstimate {
    const seenReplacedSeqs = new Set<SessionSeq>()

    let dedupChars = 0
    for (const entry of this._planDuplicateReplacements(session, options.duplicate)) {
      if (seenReplacedSeqs.has(entry.seq)) continue
      seenReplacedSeqs.add(entry.seq)
      dedupChars += entry.charsBefore - entry.charsAfter
    }

    let staleReadChars = 0
    for (const entry of this._planStaleReadReplacements(session, options.staleRead, seenReplacedSeqs)) {
      if (seenReplacedSeqs.has(entry.seq)) continue
      seenReplacedSeqs.add(entry.seq)
      staleReadChars += entry.charsBefore - entry.charsAfter
    }

    let searchChars = 0
    for (const entry of this._planSupersededSearchReplacements(session, options.search, seenReplacedSeqs)) {
      if (seenReplacedSeqs.has(entry.seq)) continue
      seenReplacedSeqs.add(entry.seq)
      searchChars += entry.charsBefore - entry.charsAfter
    }

    let agedMaskChars = 0
    for (const entry of this._planAgedPruneReplacements(session, options.aged, seenReplacedSeqs, true)) {
      if (seenReplacedSeqs.has(entry.seq)) continue
      seenReplacedSeqs.add(entry.seq)
      agedMaskChars += entry.charsBefore - entry.charsAfter
    }

    return {
      totalCharsSaved: dedupChars + staleReadChars + searchChars + agedMaskChars,
      candidateSeqs: seenReplacedSeqs.size,
      byPass: {
        dedupChars,
        staleReadChars,
        searchChars,
        agedMaskChars,
      },
    }
  }

  private _planDuplicateReplacements(
    session: Session,
    options: DuplicatePruneOptions = {},
  ): PlannedTextReplacement[] {
    const resolved = resolveDuplicatePruneOptions(options)
    const surfaceNodes = [...session.surface.nodes]
    const index = this._getToolCallIndex(session)
    this._populateToolCallIndex(session, index)
    const groups = new Map<string, DuplicateCandidate[]>()

    for (let surfaceIdx = 0; surfaceIdx < surfaceNodes.length; surfaceIdx += 1) {
      const seq = surfaceNodes[surfaceIdx]
      /* v8 ignore next -- index bounded by surfaceNodes.length. */
      if (seq === undefined) continue
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const event = session.eventAt(seq)
      /* v8 ignore next -- surface seqs are validated contiguous log references. */
      if (event === undefined) continue

      if (event.type !== 'tool/result') continue
      if (event.data.message.isError === true) continue

      const derived = session.deriveEventMessage(event)
      /* v8 ignore next -- tool/result surface events derive tool-role messages. */
      if (derived?.role !== 'tool') continue
      if (derived.isError === true) continue
      if (derived.content.length === 0 || !derived.content.every(block => block.type === 'text')) {
        continue
      }

      let concatenated = ''
      for (const block of derived.content) {
        concatenated += block.text
      }
      if (isOmissionNotice(concatenated)) continue

      const charsBefore = this.measureContent(derived.content)
      if (charsBefore < resolved.minDuplicateChars) continue

      const toolCall = index.byCallId.get(event.data.message.source.callId)
      const toolName = toolCall?.name
      if (toolName === undefined || toolName.length === 0) continue

      const contentHash = createHash('sha256').update(concatenated, 'utf8').digest('hex')
      const fingerprint = `${toolName}\u0000${contentHash}`
      const candidate: DuplicateCandidate = {
        surfaceIdx,
        seq,
        event,
        original: derived,
        toolName,
        charsBefore,
      }
      const bucket = groups.get(fingerprint)
      if (bucket === undefined) {
        groups.set(fingerprint, [candidate])
      } else {
        bucket.push(candidate)
      }
    }

    const olderDuplicates: DuplicateCandidate[] = []
    for (const bucket of groups.values()) {
      if (bucket.length < 2) continue
      for (let i = 0; i < bucket.length - 1; i += 1) {
        const entry = bucket[i]
        /* v8 ignore next -- index bounded by bucket.length - 1. */
        if (entry !== undefined) olderDuplicates.push(entry)
      }
    }

    if (olderDuplicates.length === 0) return []
    olderDuplicates.sort((a, b) => a.surfaceIdx - b.surfaceIdx)

    const replacements: PlannedTextReplacement[] = []
    for (const candidate of olderDuplicates) {
      const noticeText = formatDuplicateNotice(candidate.toolName, candidate.charsBefore)
      const charsAfter = codePointLength(noticeText)
      if (charsAfter >= candidate.charsBefore) continue
      replacements.push({
        surfaceIdx: candidate.surfaceIdx,
        seq: candidate.seq,
        event: candidate.event,
        original: candidate.original,
        charsBefore: candidate.charsBefore,
        noticeText,
        charsAfter,
      })
    }
    return replacements
  }

  private _planStaleReadReplacements(
    session: Session,
    options: StaleReadPruneOptions = {},
    excludedSeqs?: ReadonlySet<SessionSeq>,
  ): PlannedTextReplacement[] {
    const resolved = resolveStaleReadPruneOptions(options)
    const surfaceNodes = [...session.surface.nodes]
    const index = this._getToolCallIndex(session)
    this._populateToolCallIndex(session, index)
    const readsByBucket = new Map<string, StaleReadEntry[]>()
    const rawMutations: MutationSurfaceEntry[] = []
    const userTurnStartIndices: number[] = []
    const fallbackTurnStartIndices: number[] = []
    let lastFallbackTurn: number | undefined

    for (let surfaceIdx = 0; surfaceIdx < surfaceNodes.length; surfaceIdx += 1) {
      const seq = surfaceNodes[surfaceIdx]
      /* v8 ignore next -- index bounded by surfaceNodes.length. */
      if (seq === undefined) continue
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const event = session.eventAt(seq)
      /* v8 ignore next -- surface seqs are validated contiguous log references. */
      if (event === undefined) continue

      if (event.type === 'user/message') {
        const source: { readonly kind: string } = event.data.source
        if (USER_TURN_SOURCE_KINDS.has(source.kind)) {
          userTurnStartIndices.push(surfaceIdx)
        }
        continue
      }
      if (event.type === 'assistant/message') {
        if (event.data.turn !== lastFallbackTurn) {
          lastFallbackTurn = event.data.turn
          fallbackTurnStartIndices.push(surfaceIdx)
        }
        continue
      }
      if (event.type !== 'tool/result') continue
      if (event.data.turn !== lastFallbackTurn) {
        lastFallbackTurn = event.data.turn
        fallbackTurnStartIndices.push(surfaceIdx)
      }
      if (event.data.message.isError === true) continue

      const derived = session.deriveEventMessage(event)
      /* v8 ignore next -- tool/result surface events derive tool-role messages. */
      if (derived?.role !== 'tool') continue
      if (derived.isError === true) continue
      if (derived.content.length === 0 || !derived.content.every(block => block.type === 'text')) {
        continue
      }

      const toolCall = index.byCallId.get(event.data.message.source.callId)
      if (toolCall === undefined || toolCall.name.length === 0) continue

      const fileKind = classifyFileTool(toolCall.name, toolCall.args)
      if (fileKind === 'other') continue
      const isRead = fileKind === 'read'
      const isMutation = fileKind === 'mutation'

      let concatenated = ''
      for (const block of derived.content) {
        concatenated += block.text
      }
      if (isRead && (isOmissionNotice(concatenated) || excludedSeqs?.has(seq) === true)) {
        continue
      }

      const isKbRead = toolCall.name === 'avenlo_kb_read'
      const parsedJson = isKbRead ? tryParsePlainRecord(concatenated) : undefined
      const pathInfo = extractFilePath(event.data.meta, concatenated, toolCall.args, parsedJson)
      const kbDocFallback = isKbRead ? trimNonEmptyString(toolCall.args['document_id']) : undefined
      if (pathInfo === undefined && kbDocFallback === undefined) continue

      const displayPath = pathInfo?.displayPath ?? kbDocFallback ?? ''
      const normalizedPath = pathInfo?.normalizedPath ?? kbDocFallback ?? ''

      if (isMutation) {
        rawMutations.push({ surfaceIdx, normalizedPath })
        continue
      }

      let bucketKey = normalizedPath
      let kbLibraryId: string | undefined
      let contentOffset = 0
      let isPaginated = false
      let isPartialOrStaleKbRead = false
      let range: LineRange | undefined

      if (isKbRead) {
        const kbMeta = extractKbReadMetadata(toolCall.args, concatenated, parsedJson, normalizedPath)
        bucketKey = kbMeta.resourceKey
        kbLibraryId = kbMeta.libraryId
        contentOffset = kbMeta.contentOffset
        isPaginated = kbMeta.isPaginated
        isPartialOrStaleKbRead = kbMeta.isStaleOrTruncated
        range = extractKbReadLineRange(toolCall.args, parsedJson, concatenated)
      } else {
        range = extractReadLineRange(event.data.meta, concatenated, toolCall.args)
      }

      const isPartialGraphSummary = toolCall.name === 'avenlo_graph_read' && PARTIAL_GRAPH_READ_RE.test(concatenated)
      const isIntactWitness = !concatenated.includes(PRUNE_MARKER) && !isPartialGraphSummary && !isPartialOrStaleKbRead
      const charsBefore = this.measureContent(derived.content)
      const entry: StaleReadEntry = {
        surfaceIdx,
        seq,
        event,
        original: derived,
        displayPath,
        normalizedPath,
        bucketKey,
        charsBefore,
        range,
        isIntactWitness,
        isKbRead,
        kbLibraryId,
        contentOffset,
        isPaginated,
      }
      const bucket = readsByBucket.get(bucketKey)
      if (bucket === undefined) {
        readsByBucket.set(bucketKey, [entry])
      } else {
        bucket.push(entry)
      }
    }

    const protectedFromIdx = resolveProtectedTurnBoundaryFromIndices(
      surfaceNodes.length,
      resolved.protectRecentUserTurns,
      userTurnStartIndices,
      fallbackTurnStartIndices,
    )
    const latestProtectedMutationIdxByPath = new Map<string, number>()
    for (const mut of rawMutations) {
      if (mut.surfaceIdx < protectedFromIdx) {
        latestProtectedMutationIdxByPath.set(mut.normalizedPath, mut.surfaceIdx)
      }
    }

    const replacements: PlannedTextReplacement[] = []
    for (const reads of readsByBucket.values()) {
      for (let i = 0; i < reads.length; i += 1) {
        const read = reads[i]
        /* v8 ignore next -- index bounded by reads.length. */
        if (read === undefined) continue
        if (read.charsBefore < resolved.minStaleReadChars) continue

        let supersededByCoveringRead = false
        if (read.range !== undefined) {
          for (let j = i + 1; j < reads.length; j += 1) {
            const later = reads[j]
            /* v8 ignore next -- index bounded by reads.length. */
            if (later === undefined) continue
            if (
              later.isIntactWitness
              && later.range !== undefined
              && later.range.start <= read.range.start
              && later.range.end >= read.range.end
              && (
                !read.isKbRead
                || later.contentOffset === read.contentOffset
                || (later.contentOffset === 0 && !later.isPaginated)
              )
            ) {
              supersededByCoveringRead = true
              break
            }
          }
        }

        if (supersededByCoveringRead) {
          const noticeText = formatStaleReadNotice(read.displayPath, read.charsBefore, 'superseded', read.range)
          const charsAfter = codePointLength(noticeText)
          if (charsAfter < read.charsBefore) {
            replacements.push({
              surfaceIdx: read.surfaceIdx,
              seq: read.seq,
              event: read.event,
              original: read.original,
              charsBefore: read.charsBefore,
              noticeText,
              charsAfter,
            })
          }
          continue
        }

        const canMatchWorkspaceMutation = !read.isKbRead || read.kbLibraryId === undefined
        const latestEligibleMutationIdx = canMatchWorkspaceMutation
          ? latestProtectedMutationIdxByPath.get(read.normalizedPath)
          : undefined
        if (latestEligibleMutationIdx !== undefined && latestEligibleMutationIdx > read.surfaceIdx) {
          const noticeText = formatStaleReadNotice(read.displayPath, read.charsBefore, 'modified', read.range)
          const charsAfter = codePointLength(noticeText)
          if (charsAfter < read.charsBefore) {
            replacements.push({
              surfaceIdx: read.surfaceIdx,
              seq: read.seq,
              event: read.event,
              original: read.original,
              charsBefore: read.charsBefore,
              noticeText,
              charsAfter,
            })
          }
        }
      }
    }

    replacements.sort((a, b) => a.surfaceIdx - b.surfaceIdx)
    return replacements
  }

  private _planSupersededSearchReplacements(
    session: Session,
    options: FoldSupersededSearchesOptions = {},
    excludedSeqs?: ReadonlySet<SessionSeq>,
  ): PlannedTextReplacement[] {
    const resolved = resolveFoldSupersededSearchesOptions(options)
    const surfaceNodes = [...session.surface.nodes]
    const index = this._getToolCallIndex(session)
    this._populateToolCallIndex(session, index)

    const rawCandidates: {
      readonly surfaceIdx: number
      readonly seq: SessionSeq
      readonly event: SessionEvent<'tool/result'>
      readonly original: ToolResultMessage
      readonly toolName: string
      readonly args: Record<string, unknown>
      readonly concatenated: string
      readonly canonicalQueryKey: string
      readonly outlineKey: string | undefined
    }[] = []
    const latestQueryIdxByKey = new Map<string, number>()
    const latestOutlineIdxByKey = new Map<string, number>()
    const latestMutationIdxByPath = new Map<string, number>()
    const latestMutationIdxByAncestorDir = new Map<string, number>()
    const mutationsByBasename = new Map<string, MutationSurfaceEntry[]>()
    const userTurnStartIndices: number[] = []
    const fallbackTurnStartIndices: number[] = []
    let lastFallbackTurn: number | undefined

    for (let surfaceIdx = 0; surfaceIdx < surfaceNodes.length; surfaceIdx += 1) {
      const seq = surfaceNodes[surfaceIdx]
      /* v8 ignore next -- index bounded by surfaceNodes.length. */
      if (seq === undefined) continue
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const event = session.eventAt(seq)
      /* v8 ignore next -- surface seqs are validated contiguous log references. */
      if (event === undefined) continue

      if (event.type === 'user/message') {
        const source: { readonly kind: string } = event.data.source
        if (USER_TURN_SOURCE_KINDS.has(source.kind)) {
          userTurnStartIndices.push(surfaceIdx)
        }
        continue
      }
      if (event.type === 'assistant/message') {
        if (event.data.turn !== lastFallbackTurn) {
          lastFallbackTurn = event.data.turn
          fallbackTurnStartIndices.push(surfaceIdx)
        }
        continue
      }
      if (event.type !== 'tool/result') continue
      if (event.data.turn !== lastFallbackTurn) {
        lastFallbackTurn = event.data.turn
        fallbackTurnStartIndices.push(surfaceIdx)
      }
      if (event.data.message.isError === true || event.data.error !== undefined) continue

      const derived = session.deriveEventMessage(event)
      /* v8 ignore next -- tool/result surface events derive tool-role messages. */
      if (derived?.role !== 'tool') continue
      if (derived.isError === true) continue

      const toolCall = index.byCallId.get(event.data.message.source.callId)
      if (toolCall === undefined || toolCall.name.length === 0) continue

      if (classifyFileTool(toolCall.name, toolCall.args) === 'mutation') {
        let mutText = ''
        for (const block of derived.content) {
          if (block.type === 'text') mutText += block.text
        }
        const mutPath = extractFilePath(event.data.meta, mutText, toolCall.args)
        if (mutPath !== undefined) {
          const norm = mutPath.normalizedPath
          latestMutationIdxByPath.set(norm, surfaceIdx)
          let searchFrom = 0
          for (;;) {
            const slashIdx = norm.indexOf('/', searchFrom)
            if (slashIdx === -1) break
            if (slashIdx > 0) {
              const dir = norm.slice(0, slashIdx)
              if (!/^[a-z]:$/i.test(dir)) {
                latestMutationIdxByAncestorDir.set(dir, surfaceIdx)
              }
            }
            searchFrom = slashIdx + 1
          }
          const base = pathBasename(norm)
          const bucket = mutationsByBasename.get(base)
          const mutEntry: MutationSurfaceEntry = { surfaceIdx, normalizedPath: norm }
          if (bucket === undefined) {
            mutationsByBasename.set(base, [mutEntry])
          } else {
            bucket.push(mutEntry)
          }
        }
        continue
      }

      if (!SEARCH_TOOL_NAMES.has(toolCall.name)) continue
      if (derived.content.length === 0 || !derived.content.every(block => block.type === 'text')) {
        continue
      }

      let concatenated = ''
      for (const block of derived.content) {
        concatenated += block.text
      }
      if (isOmissionNotice(concatenated)) continue

      const parsedJson = toolCall.name === 'avenlo_kb_outline' || toolCall.name === 'avenlo_kb_search'
        ? tryParsePlainRecord(concatenated)
        : undefined
      const isIntact = isIntactSearchWitness(concatenated, event.data.meta, parsedJson)
      const canonicalQueryKey = canonicalSearchArgsKey(toolCall.name, toolCall.args)
      if (isIntact) {
        latestQueryIdxByKey.set(canonicalQueryKey, surfaceIdx)
      }

      let outlineKey: string | undefined
      if (toolCall.name === 'avenlo_kb_outline') {
        const pathInfo = extractFilePath(event.data.meta, concatenated, toolCall.args, parsedJson)
        if (pathInfo !== undefined) {
          const libId = trimNonEmptyString(toolCall.args['library_id'])
            ?? (parsedJson !== undefined ? trimNonEmptyString(parsedJson['libraryId']) : undefined)
            ?? ''
          outlineKey = `${libId}\u0000${pathInfo.normalizedPath}`
          if (isIntact) {
            latestOutlineIdxByKey.set(outlineKey, surfaceIdx)
          }
        }
      }

      if (excludedSeqs?.has(seq) === true) continue
      rawCandidates.push({
        surfaceIdx,
        seq,
        event,
        original: derived,
        toolName: toolCall.name,
        args: toolCall.args,
        concatenated,
        canonicalQueryKey,
        outlineKey,
      })
    }

    const protectedFromIdx = resolveProtectedTurnBoundaryFromIndices(
      surfaceNodes.length,
      resolved.protectRecentUserTurns,
      userTurnStartIndices,
      fallbackTurnStartIndices,
    )
    if (protectedFromIdx === 0 || rawCandidates.length === 0) return []

    const hasLaterMatchingTarget = (targetPath: string, minIdx: number): boolean => {
      const exactIdx = latestMutationIdxByPath.get(targetPath)
      if (exactIdx !== undefined && exactIdx > minIdx) return true
      const bucket = mutationsByBasename.get(pathBasename(targetPath))
      if (bucket === undefined) return false
      for (let i = bucket.length - 1; i >= 0; i -= 1) {
        const mutation = bucket[i]
        if (mutation === undefined) continue
        if (mutation.surfaceIdx <= minIdx) break
        if (pathMatchesTarget(targetPath, mutation.normalizedPath)) return true
      }
      return false
    }

    const hasLaterScopedMutation = (scopedPath: string, minIdx: number): boolean => {
      if (scopedPath !== '.' && scopedPath !== '/') {
        const dirIdx = latestMutationIdxByAncestorDir.get(scopedPath)
        if (dirIdx !== undefined && dirIdx > minIdx) return true
      }
      return hasLaterMatchingTarget(scopedPath, minIdx)
    }

    const replacements: PlannedTextReplacement[] = []
    for (const raw of rawCandidates) {
      if (raw.surfaceIdx >= protectedFromIdx) break
      const charsBefore = this.measureContent(raw.original.content)
      if (charsBefore < resolved.minSearchChars) continue

      let reason: 'duplicate' | 'outline' | 'mutated' | undefined
      const latestQueryIdx = latestQueryIdxByKey.get(raw.canonicalQueryKey)
      if (latestQueryIdx !== undefined && latestQueryIdx > raw.surfaceIdx) {
        reason = 'duplicate'
      } else if (raw.outlineKey !== undefined) {
        const latestOutlineIdx = latestOutlineIdxByKey.get(raw.outlineKey)
        if (latestOutlineIdx !== undefined && latestOutlineIdx > raw.surfaceIdx) {
          reason = 'outline'
        }
      }

      if (reason === undefined && (raw.toolName === 'grep' || raw.toolName === 'glob')) {
        const rawScopedPath = trimNonEmptyString(raw.args['path'])
        const scopedNorm = rawScopedPath === undefined ? undefined : normalizeFilePath(rawScopedPath)
        const scopedPath = scopedNorm !== undefined && scopedNorm.length > 0 ? scopedNorm : undefined
        if (scopedPath !== undefined && hasLaterScopedMutation(scopedPath, raw.surfaceIdx)) {
          reason = 'mutated'
        } else {
          const matchedPaths = extractSearchMatchedPaths(raw.toolName, raw.event.data.meta, raw.concatenated)
          for (const matched of matchedPaths) {
            if (hasLaterMatchingTarget(matched, raw.surfaceIdx)) {
              reason = 'mutated'
              break
            }
          }
        }
      }

      if (reason === undefined) continue
      const noticeText = formatSearchFoldNotice(raw.toolName, raw.args, charsBefore, reason)
      const charsAfter = codePointLength(noticeText)
      if (charsAfter >= charsBefore) continue
      replacements.push({
        surfaceIdx: raw.surfaceIdx,
        seq: raw.seq,
        event: raw.event,
        original: raw.original,
        charsBefore,
        noticeText,
        charsAfter,
      })
    }

    return replacements
  }

  private _planAgedPruneReplacements(
    session: Session,
    options: AgedPruneOptions = {},
    excludedSeqs?: ReadonlySet<SessionSeq>,
    dryRun = false,
  ): PlannedBlockReplacement[] {
    const aged = resolveAgedPruneOptions(options)
    const protectedPatterns = aged.protectedToolNames
      ?? this.config.protectedToolNames
      ?? DEFAULT_PROTECTED_AGED_TOOL_NAMES
    const effectiveSpillDir = aged.spillDir ?? this.config.spillDir
    const surfaceNodes = [...session.surface.nodes]
    const index = this._getToolCallIndex(session)
    this._populateToolCallIndex(session, index)

    const userTurnStartIndices: number[] = []
    const fallbackTurnStartIndices: number[] = []
    let lastFallbackTurn: number | undefined

    interface SurfaceToolResultRecord {
      readonly idx: number
      readonly seq: SessionSeq
      readonly event: SessionEvent<'tool/result'>
      readonly derived: ToolResultMessage | undefined
      readonly isError: boolean
      readonly toolCall: ResolvedToolCall | undefined
    }
    const toolResults: SurfaceToolResultRecord[] = []

    for (let idx = 0; idx < surfaceNodes.length; idx += 1) {
      const seq = surfaceNodes[idx]
      /* v8 ignore next -- index bounded by surfaceNodes.length. */
      if (seq === undefined) continue
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const event = session.eventAt(seq)
      /* v8 ignore next -- surface seqs are validated contiguous log references. */
      if (event === undefined) continue

      if (event.type === 'user/message') {
        const source: { readonly kind: string } = event.data.source
        if (USER_TURN_SOURCE_KINDS.has(source.kind)) {
          userTurnStartIndices.push(idx)
        }
        continue
      }
      if (event.type === 'assistant/message') {
        if (event.data.turn !== lastFallbackTurn) {
          lastFallbackTurn = event.data.turn
          fallbackTurnStartIndices.push(idx)
        }
        continue
      }
      if (event.type !== 'tool/result') continue
      if (event.data.turn !== lastFallbackTurn) {
        lastFallbackTurn = event.data.turn
        fallbackTurnStartIndices.push(idx)
      }

      const derived = session.deriveEventMessage(event) as ToolResultMessage | undefined
      const isError = event.data.message.isError === true
        || event.data.error !== undefined
        || derived?.isError === true
      const toolCall = index.byCallId.get(event.data.message.source.callId)
      toolResults.push({ idx, seq, event, derived, isError, toolCall })
    }

    const protectedFromIdx = resolveProtectedTurnBoundaryFromIndices(
      surfaceNodes.length,
      aged.protectRecentUserTurns,
      userTurnStartIndices,
      fallbackTurnStartIndices,
    )
    if (protectedFromIdx === 0 || toolResults.length === 0) return []

    const normalBudget: ResolvedConfig = {
      thresholdChars: aged.agedThresholdChars,
      headChars: aged.agedHeadChars,
      tailChars: aged.agedTailChars,
    }

    const markerChars = codePointLength(PRUNE_MARKER)
    const errorBudget: ResolvedConfig = aged.agedThresholdChars >= 1024
      ? {
        thresholdChars: Math.max(aged.agedThresholdChars, 3072),
        headChars: Math.min(aged.agedHeadChars, 512),
        tailChars: Math.min(
          Math.max(aged.agedThresholdChars, 3072) - Math.min(aged.agedHeadChars, 512) - markerChars,
          Math.max(aged.agedTailChars * 3, 1536),
        ),
      }
      : {
        thresholdChars: aged.agedThresholdChars,
        headChars: Math.min(aged.agedHeadChars, aged.agedTailChars),
        tailChars: Math.max(aged.agedHeadChars, aged.agedTailChars),
      }

    interface AgedCandidateRecord {
      readonly idx: number
      readonly seq: SessionSeq
      readonly event: SessionEvent<'tool/result'>
      readonly original: ToolResultMessage
      readonly charsBefore: number
      readonly toolCall: ResolvedToolCall | undefined
    }
    const normalCandidates: AgedCandidateRecord[] = []
    const errorCandidates: AgedCandidateRecord[] = []
    let minErrorIdx = Number.POSITIVE_INFINITY

    for (const rec of toolResults) {
      if (rec.idx >= protectedFromIdx) break
      if (excludedSeqs?.has(rec.seq) === true) continue
      if (isProtectedToolName(rec.toolCall?.name, protectedPatterns)) continue
      if (rec.derived === undefined) continue
      const charsBefore = this.measureContent(rec.derived.content)
      if (charsBefore <= normalBudget.thresholdChars) continue
      const candidate: AgedCandidateRecord = {
        idx: rec.idx,
        seq: rec.seq,
        event: rec.event,
        original: rec.derived,
        charsBefore,
        toolCall: rec.toolCall,
      }
      if (rec.isError) {
        errorCandidates.push(candidate)
        if (rec.idx < minErrorIdx) minErrorIdx = rec.idx
      } else {
        normalCandidates.push(candidate)
      }
    }

    if (normalCandidates.length === 0 && errorCandidates.length === 0) return []

    const maxWitnessIdxByToolAndTarget = new Map<string, number>()
    const maxMutationWitnessIdxByFile = new Map<string, number>()
    const maxRunnerWitnessIdx = new Map<string, number>()
    const maxExactRunnerTargetIdx = new Map<string, number>()
    const shellWitnessesByRunnerAndBasename = new Map<string, { readonly idx: number; readonly targets: readonly string[] }[]>()
    const memoRunnerKeyMaxIdx = new Map<string, number>()

    if (errorCandidates.length > 0) {
      for (const rec of toolResults) {
        if (rec.isError || rec.idx <= minErrorIdx) continue
        if (rec.derived?.role !== 'tool' || rec.toolCall === undefined || rec.toolCall.name.length === 0) {
          continue
        }
        let text = ''
        for (const block of rec.derived.content) {
          if (block.type === 'text') text += block.text
        }
        const scope = extractErrorScope(rec.toolCall.name, rec.event.data.meta, text, rec.toolCall.args)
        if (scope === undefined) continue

        if (scope.canonicalTarget.length > 0) {
          maxWitnessIdxByToolAndTarget.set(`${scope.toolName}\u0000${scope.canonicalTarget}`, rec.idx)
        }
        if (scope.isFileMutation && scope.fileTarget !== undefined) {
          maxMutationWitnessIdxByFile.set(scope.fileTarget, rec.idx)
        }
        if (scope.runnerKind !== undefined && scope.checkTargets.length > 0) {
          maxRunnerWitnessIdx.set(scope.runnerKind, rec.idx)
          const shellEntry = { idx: rec.idx, targets: scope.checkTargets }
          const seenBasenames = new Set<string>()
          for (const target of scope.checkTargets) {
            maxExactRunnerTargetIdx.set(`${scope.runnerKind}\u0000${target}`, rec.idx)
            const baseKey = `${scope.runnerKind}\u0000${pathBasename(target)}`
            if (!seenBasenames.has(baseKey)) {
              seenBasenames.add(baseKey)
              const bucket = shellWitnessesByRunnerAndBasename.get(baseKey)
              if (bucket === undefined) {
                shellWitnessesByRunnerAndBasename.set(baseKey, [shellEntry])
              } else {
                bucket.push(shellEntry)
              }
            }
          }
        }
      }
    }

    const isErrorResolved = (errIdx: number, scope: ErrorScope): boolean => {
      if (scope.canonicalTarget.length > 0) {
        const idx = maxWitnessIdxByToolAndTarget.get(`${scope.toolName}\u0000${scope.canonicalTarget}`)
        if (idx !== undefined && idx > errIdx) return true
      }
      if (scope.isFileMutation && scope.fileTarget !== undefined) {
        const idx = maxMutationWitnessIdxByFile.get(scope.fileTarget)
        if (idx !== undefined && idx > errIdx) return true
      }
      if (scope.runnerKind !== undefined && scope.checkTargets.length > 0) {
        const maxRunnerIdx = maxRunnerWitnessIdx.get(scope.runnerKind)
        if (maxRunnerIdx === undefined || maxRunnerIdx <= errIdx) return false
        if (scope.checkTargets.length === 1) {
          const single = scope.checkTargets[0]
          if (single !== undefined) {
            const exactIdx = maxExactRunnerTargetIdx.get(`${scope.runnerKind}\u0000${single}`)
            if (exactIdx !== undefined && exactIdx > errIdx) return true
          }
        }
        const memoKey = `${scope.runnerKind}\u0000${scope.checkTargets.join('\u0001')}`
        let maxMatchingIdx = memoRunnerKeyMaxIdx.get(memoKey)
        if (maxMatchingIdx === undefined) {
          maxMatchingIdx = -1
          let smallestBucket: readonly { readonly idx: number; readonly targets: readonly string[] }[] | undefined
          for (const target of scope.checkTargets) {
            const bucket = shellWitnessesByRunnerAndBasename.get(`${scope.runnerKind}\u0000${pathBasename(target)}`)
            if (bucket === undefined || bucket.length === 0) {
              smallestBucket = undefined
              break
            }
            if (smallestBucket === undefined || bucket.length < smallestBucket.length) {
              smallestBucket = bucket
            }
          }
          if (smallestBucket !== undefined) {
            for (let i = smallestBucket.length - 1; i >= 0; i -= 1) {
              const witness = smallestBucket[i]
              if (witness === undefined) continue
              if (scope.checkTargets.every(target => witness.targets.some(w => pathMatchesTarget(w, target)))) {
                maxMatchingIdx = witness.idx
                break
              }
            }
          }
          memoRunnerKeyMaxIdx.set(memoKey, maxMatchingIdx)
        }
        if (maxMatchingIdx > errIdx) return true
      }
      return false
    }

    interface BudgetedCandidate {
      readonly seq: SessionSeq
      readonly event: SessionEvent<'tool/result'>
      readonly original: ToolResultMessage
      readonly charsBefore: number
      readonly budget: ResolvedConfig
    }
    const mergedCandidates: BudgetedCandidate[] = []
    for (const normal of normalCandidates) {
      mergedCandidates.push({
        seq: normal.seq,
        event: normal.event,
        original: normal.original,
        charsBefore: normal.charsBefore,
        budget: normalBudget,
      })
    }
    for (const errCandidate of errorCandidates) {
      let errText = ''
      for (const block of errCandidate.original.content) {
        if (block.type === 'text') errText += block.text
      }
      const errScope = errCandidate.toolCall !== undefined
        ? extractErrorScope(errCandidate.toolCall.name, errCandidate.event.data.meta, errText, errCandidate.toolCall.args)
        : undefined
      const resolved = errScope !== undefined && isErrorResolved(errCandidate.idx, errScope)
      const budget = resolved ? normalBudget : errorBudget
      if (errCandidate.charsBefore <= budget.thresholdChars) continue
      mergedCandidates.push({
        seq: errCandidate.seq,
        event: errCandidate.event,
        original: errCandidate.original,
        charsBefore: errCandidate.charsBefore,
        budget,
      })
    }

    mergedCandidates.sort((a, b) => a.seq - b.seq)

    const replacements: PlannedBlockReplacement[] = []
    for (const { seq, event, original, charsBefore, budget } of mergedCandidates) {
      const spilled = !dryRun
        ? this._maybeSpillOriginalContent(session, seq, original.content, charsBefore, effectiveSpillDir)
        : undefined
      const content = this._pruneContentWithBudget(original.content, budget, spilled?.locatorLine)
      if (content === null) continue
      const charsAfter = this.measureContent(content)
      replacements.push({
        seq,
        event,
        original,
        content,
        charsBefore,
        charsAfter,
        ...(spilled?.path === undefined ? {} : { spillPath: spilled.path }),
      })
    }
    return replacements
  }

  private _commitPlannedTextReplacements(
    session: Session,
    replacements: readonly PlannedTextReplacement[],
  ): PruneResult {
    if (replacements.length === 0) return { pruned: [], charsRemoved: 0 }
    const pruned: PrunedEntry[] = []
    let charsRemoved = 0
    for (const item of replacements) {
      const entry = this._commitReplacement(
        session,
        item.seq,
        item.event,
        item.original,
        [{ type: 'text', text: item.noticeText }],
        item.charsBefore,
        item.charsAfter,
      )
      pruned.push(entry)
      charsRemoved += item.charsBefore - item.charsAfter
    }
    return { pruned, charsRemoved }
  }

  private _commitPlannedBlockReplacements(
    session: Session,
    replacements: readonly PlannedBlockReplacement[],
  ): PruneResult {
    if (replacements.length === 0) return { pruned: [], charsRemoved: 0 }
    const pruned: PrunedEntry[] = []
    let charsRemoved = 0
    for (const item of replacements) {
      const entry = this._commitReplacement(
        session,
        item.seq,
        item.event,
        item.original,
        item.content,
        item.charsBefore,
        item.charsAfter,
        item.spillPath,
      )
      pruned.push(entry)
      charsRemoved += item.charsBefore - item.charsAfter
    }
    return { pruned, charsRemoved }
  }

  private _getToolCallIndex(session: Session): SessionToolCallIndex {
    let index = this.toolCallIndex.get(session)
    if (index === undefined) {
      index = { nextSeq: 0, byCallId: new Map() }
      this.toolCallIndex.set(session, index)
    } else if (session.seq < index.nextSeq) {
      index.nextSeq = 0
      index.byCallId.clear()
    }
    return index
  }

  private _populateToolCallIndex(session: Session, index: SessionToolCallIndex): void {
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

  private _maybeSpillOriginalContent(
    session: Session,
    seq: SessionSeq,
    blocks: readonly ContentBlock[],
    totalChars: number,
    spillDirOverride?: string,
  ): SpilledOutputInfo | undefined {
    const resolvedTarget = this._resolveSpillTarget(spillDirOverride ?? this.config.spillDir)
    if (resolvedTarget === undefined) return undefined
    const minChars = this.config.spillMinChars ?? DEFAULT_SPILL_MIN_CHARS
    if (totalChars < minChars) return undefined
    if (extractSpillLocators(blocks).length > 0) return undefined
    const spilled = spillToolOutputToDisk(resolvedTarget.root, String(session.id), seq, blocks)
    if (spilled === undefined) return undefined
    if (resolvedTarget.isAuto && spilled.sessionFolder !== undefined) {
      this.ownedAutoSessionDirs.add(spilled.sessionFolder)
    }
    return spilled.info
  }

  /** Replace an over-budget text middle using explicit code-point budgets while preserving spill locators. */
  private _pruneContentWithBudget(
    blocks: readonly ContentBlock[],
    budget: ResolvedConfig,
    injectedSpillLocator?: string,
  ): ContentBlock[] | null {
    const totalChars = this.measureContent(blocks)
    if (totalChars <= budget.thresholdChars) return null

    const initial = this._sliceContentWithBudget(
      blocks,
      totalChars,
      budget.headChars,
      budget.tailChars,
      '',
    )
    if (!initial.markerInserted) {
      throw new Error('tool-result prune: failed to locate the removed text span')
    }

    const locators = extractSpillLocators(blocks)
    if (injectedSpillLocator !== undefined && !locators.includes(injectedSpillLocator)) {
      locators.push(injectedSpillLocator)
    }
    const missingLocators = locators.filter(loc => !initial.combinedText.includes(loc))

    let finalPruned = initial.pruned
    if (missingLocators.length > 0) {
      const markerChars = codePointLength(PRUNE_MARKER)
      const maxContentBudget = Math.min(
        budget.thresholdChars - markerChars,
        totalChars - 1 - markerChars,
      )
      const configuredContentBudget = Math.min(budget.headChars + budget.tailChars, maxContentBudget)
      if (maxContentBudget > 0) {
        let joined = missingLocators.join('\n')
        let joinedChars = codePointLength(joined)
        const needsCompact = (budget.tailChars > 0 ? joinedChars + 2 : joinedChars) > configuredContentBudget
        if (needsCompact) {
          joined = missingLocators.map(compactSpillLocator).join('\n')
          joinedChars = codePointLength(joined)
        }

        const effectiveBudget = joinedChars <= configuredContentBudget
          ? configuredContentBudget
          : maxContentBudget
        if (joinedChars > effectiveBudget) {
          joined = joined.slice(0, utf16IndexForCodePointOffset(joined, Math.max(0, effectiveBudget)))
          joinedChars = codePointLength(joined)
        }

        if (joinedChars > 0) {
          let newHeadChars = 0
          let newTailChars = 0
          let extraAfterMarker = joined

          if (joinedChars <= configuredContentBudget) {
            if (budget.tailChars > 0 && joinedChars + 2 < configuredContentBudget) {
              const deduct = joinedChars + 2
              const headDeducted = Math.min(budget.headChars, deduct)
              newHeadChars = budget.headChars - headDeducted
              newTailChars = budget.tailChars - Math.min(budget.tailChars, deduct - headDeducted)
              extraAfterMarker = newTailChars > 0 ? `${joined}\n\n` : joined
            } else if (budget.tailChars > 0 && joinedChars + 1 < configuredContentBudget) {
              const deduct = joinedChars + 1
              const headDeducted = Math.min(budget.headChars, deduct)
              newHeadChars = budget.headChars - headDeducted
              newTailChars = budget.tailChars - Math.min(budget.tailChars, deduct - headDeducted)
              extraAfterMarker = newTailChars > 0 ? `${joined}\n` : joined
            } else {
              newHeadChars = Math.max(0, Math.min(budget.headChars, configuredContentBudget - joinedChars))
              newTailChars = 0
              extraAfterMarker = joined
            }
          }

          const adjusted = this._sliceContentWithBudget(
            blocks,
            totalChars,
            newHeadChars,
            newTailChars,
            extraAfterMarker,
          )
          if (adjusted.markerInserted) {
            finalPruned = adjusted.pruned
          }
        }
      }
    }

    const charsAfter = this.measureContent(finalPruned)
    /* v8 ignore next -- config validation fixes the emitted head + marker + tail budget. */
    if (charsAfter > budget.thresholdChars || charsAfter >= totalChars) {
      throw new Error('tool-result prune: replacement must be smaller and within threshold')
    }
    return finalPruned
  }

  private _sliceContentWithBudget(
    blocks: readonly ContentBlock[],
    totalChars: number,
    headChars: number,
    tailChars: number,
    extraAfterMarker: string,
  ): { readonly pruned: ContentBlock[]; readonly combinedText: string; readonly markerInserted: boolean } {
    const removedStart = headChars
    const removedEnd = totalChars - tailChars
    const pruned: ContentBlock[] = []
    let combinedText = ''
    let consumed = 0
    let markerInserted = false

    for (const block of blocks) {
      if (block.type !== 'text') {
        pruned.push(block)
        continue
      }

      const blockLen = codePointLength(block.text)
      const blockStart = consumed
      const blockEnd = blockStart + blockLen
      const headEnd = Math.min(blockLen, Math.max(0, removedStart - blockStart))
      const tailStart = Math.min(blockLen, Math.max(0, removedEnd - blockStart))
      const intersectsRemoved = blockStart < removedEnd && blockEnd > removedStart
      const marker = intersectsRemoved && !markerInserted ? `${PRUNE_MARKER}${extraAfterMarker}` : ''
      if (marker.length > 0) markerInserted = true
      const headText = headEnd === 0
        ? ''
        : headEnd === blockLen
          ? block.text
          : block.text.slice(0, utf16IndexForCodePointOffset(block.text, headEnd))
      const tailText = tailStart === blockLen
        ? ''
        : tailStart === 0
          ? block.text
          : block.text.slice(utf16IndexForCodePointOffset(block.text, tailStart))
      const text = headText + marker + tailText
      if (text.length > 0) {
        pruned.push({ ...block, text })
        combinedText += text
      }
      consumed = blockEnd
    }

    return { pruned, combinedText, markerInserted }
  }

  /** Commit shadow-priced in-place replacements for one candidate snapshot under a budget. */
  private _pruneCandidates(
    session: Session,
    candidates: readonly SnapshotCandidate[],
    budget: ResolvedConfig,
  ): PruneResult {
    const pruned: PrunedEntry[] = []
    let charsRemoved = 0
    for (const { seq, event } of candidates) {
      const original = session.deriveEventMessage(event) as ToolResultMessage
      const charsBefore = this.measureContent(original.content)
      if (charsBefore <= budget.thresholdChars) continue
      const spilled = this._maybeSpillOriginalContent(session, seq, original.content, charsBefore, budget.spillDir)
      const content = this._pruneContentWithBudget(original.content, budget, spilled?.locatorLine)
      if (content === null) continue
      const charsAfter = this.measureContent(content)
      pruned.push(this._commitReplacement(
        session,
        seq,
        event,
        original,
        content,
        charsBefore,
        charsAfter,
        spilled?.path,
      ))
      charsRemoved += charsBefore - charsAfter
    }
    return { pruned, charsRemoved }
  }

  /** Commit one shadow-priced in-place `tool/result` surface replacement. */
  private _commitReplacement(
    session: Session,
    seq: SessionSeq,
    event: SessionEvent<'tool/result'>,
    original: ToolResultMessage,
    content: ContentBlock[],
    charsBefore: number,
    charsAfter: number,
    spillPath?: string,
  ): PrunedEntry {
    const message = freezeMessage<ToolResultMessage>({
      ...original,
      content,
    })
    // Shadow-price protocol: the metering event and its replacement are
    // appended synchronously adjacent, so pure consumers subtract the
    // shadowed node's heuristic price without retaining per-node state.
    session.append('compaction/prune', {
      shadowedRange: { start: seq, end: seq },
      shadowedSeqs: [seq],
      shadowedTokenCount: this.ctx.tokenMeter.estimateMessage(original),
    })
    const replacement = session.append('tool/result', {
      ...event.data,
      message,
    }, {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
      sourceEventSeqs: [seq],
    })
    return {
      originalSeq: seq,
      replacementSeq: replacement.seq,
      callId: event.data.message.source.callId,
      charsBefore,
      charsAfter,
      ...(spillPath === undefined ? {} : { spillPath }),
    }
  }
}

export default ToolResultPruner
