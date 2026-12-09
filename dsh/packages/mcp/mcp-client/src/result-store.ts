/**
 * Per-server bounded in-memory LRU spillover store for oversized MCP tool
 * results, paired with the lazy `read_result` companion tool definition.
 *
 * Guarantees bounded memory (`maxEntries`, `maxTotalChars`, `ttlMs`),
 * UTF-16 surrogate-safe slicing, and ReDoS-proof case-insensitive literal
 * substring line search. Zero background timers; zero external dependencies.
 *
 * @module @deepseek-ai/dsh-mcp-client
 */

import { createHash } from 'node:crypto'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'

/** Raw tool name reserved for the synthetic per-server spillover reader tool. */
export const READ_RESULT_RAW_NAME = 'read_result'

/** Default maximum number of spilled tool results retained per MCP server. */
export const DEFAULT_RESULT_STORE_MAX_ENTRIES = 32

/** Default maximum combined UTF-16 characters retained per MCP server (4M chars). */
export const DEFAULT_RESULT_STORE_MAX_TOTAL_CHARS = 4_000_000

/** Default time-to-live for stored spillover results in milliseconds (15 minutes). */
export const DEFAULT_RESULT_STORE_TTL_MS = 15 * 60_000

/** Default character slice budget returned by one `read_result` call. */
export const DEFAULT_READ_RESULT_LIMIT = 8_000

/** Upper bound on characters returned by one `read_result` call. */
export const MAX_READ_RESULT_LIMIT = 65_536

/** Default line count returned when `unit: 'lines'` is requested. */
export const DEFAULT_READ_RESULT_LINE_LIMIT = 200

/** Upper bound on lines returned when `unit: 'lines'` is requested. */
export const MAX_READ_RESULT_LINE_LIMIT = 2_000

/** Default surrounding context lines included around each `query` match. */
export const DEFAULT_READ_RESULT_CONTEXT_LINES = 2

/** Upper bound on surrounding context lines around each `query` match. */
export const MAX_READ_RESULT_CONTEXT_LINES = 10

/** Maximum matching lines returned by a single `query` invocation. */
export const MAX_READ_RESULT_MATCHES = 50

/** Construction options for {@link McpResultStore}. */
export interface McpResultStoreOptions {
  /** Maximum entries retained before LRU eviction (positive integer, default 32). */
  maxEntries?: number
  /** Maximum combined UTF-16 code units across all entries (positive integer, default 4000000). */
  maxTotalChars?: number
  /** Entry lifetime in milliseconds (positive finite number, default 900000). */
  ttlMs?: number
  /** Injectable monotonic/wall clock in milliseconds for deterministic tests (default `Date.now`). */
  now?: () => number
}

/** Metadata captured alongside one spilled MCP tool payload. */
export interface McpResultSaveMeta {
  /** Originating tool name (public or raw) recorded for reader diagnostics. */
  toolName: string
}

/** Handle summary returned after storing a raw MCP tool payload. */
export interface McpResultSaved {
  /** Short stable handle identifier scoped to this store (e.g. `r1`). */
  readonly id: string
  /** Exact UTF-16 character length of the stored payload. */
  readonly totalChars: number
  /** Exact line count of the stored payload. */
  readonly totalLines: number
}

/** Slice and search parameters for {@link McpResultStore.readSlice}. */
export interface McpResultReadOptions {
  /** Zero-based starting offset (character offset, line index, or query match index). */
  offset?: number
  /** Maximum characters (default / query mode) or lines (`unit: 'lines'`) to return. */
  limit?: number
  /** Slicing unit when `query` is omitted: `'chars'` (default) or `'lines'`. */
  unit?: 'chars' | 'lines'
  /** Optional case-insensitive literal substring search across lines (never parsed as RegExp). */
  query?: string
  /** Surrounding context lines around each `query` match (0..10, default 2). */
  contextLines?: number
}

/** One bounded slice or search view returned by {@link McpResultStore.readSlice}. */
export interface McpResultSlice {
  /** Handle identifier read from the store. */
  readonly id: string
  /** Originating MCP tool name. */
  readonly toolName: string
  /** Read mode executed. */
  readonly mode: 'chars' | 'lines' | 'query'
  /** Extracted UTF-16 well-formed text for this slice or match set. */
  readonly text: string
  /** Total UTF-16 characters in the stored payload. */
  readonly totalChars: number
  /** Total lines in the stored payload. */
  readonly totalLines: number
  /** Effective zero-based starting offset used for this read. */
  readonly offset: number
  /** Next offset to continue pagination. */
  readonly nextOffset: number
  /** Whether additional unread content or matches remain. */
  readonly hasMore: boolean
  /** Total matching lines when `mode === 'query'`. */
  readonly matchCount?: number
  /** Number of matching lines emitted in `text` when `mode === 'query'`. */
  readonly shownMatches?: number
}

/** Internal stored spillover entry. */
interface StoredResultEntry {
  readonly id: string
  readonly toolName: string
  readonly rawText: string
  readonly totalChars: number
  readonly totalLines: number
  readonly contentHash: string
  createdAt: number
  /** Lazily split line array populated only when line slicing or query search runs. */
  lines?: readonly string[]
}

/** Compute an unambiguous SHA-256 content digest for `(toolName, text)` deduplication. */
function contentDigest(toolName: string, text: string): string {
  return createHash('sha256')
    .update(`${String(toolName.length)}:${toolName}\0`)
    .update(text)
    .digest('hex')
}

/** Whether a UTF-16 code unit is a leading (high) surrogate. */
function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

/** Whether a UTF-16 code unit is a trailing (low) surrogate. */
function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/** Count lines matching `text.split(/\r?\n/).length` (0 for empty string) without allocating. */
function countLines(text: string): number {
  if (text.length === 0) return 0
  let count = 1
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 0x0a) count += 1
  }
  return count
}

/** Slice a prefix of at most `maxChars` UTF-16 code units without splitting a surrogate pair. */
function safePrefix(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (maxChars >= text.length) return text
  let end = maxChars
  if (isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end -= 1
  }
  return text.slice(0, end)
}

/**
 * Slice `[rawOffset, rawOffset + rawLimit)` without ever splitting a UTF-16
 * surrogate pair, while guaranteeing forward progress when `start < text.length`.
 */
function safeSliceRange(
  text: string,
  rawOffset: number,
  rawLimit: number,
): { text: string; start: number; end: number } {
  const clampedOffset = Number.isFinite(rawOffset) ? Math.max(0, Math.min(text.length, Math.trunc(rawOffset))) : 0
  let start = clampedOffset
  if (
    start > 0
    && start < text.length
    && isLowSurrogate(text.charCodeAt(start))
    && isHighSurrogate(text.charCodeAt(start - 1))
  ) {
    start += 1
  }
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.trunc(rawLimit)) : DEFAULT_READ_RESULT_LIMIT
  let end = Math.min(text.length, start + limit)
  if (
    end > start
    && end < text.length
    && isHighSurrogate(text.charCodeAt(end - 1))
    && isLowSurrogate(text.charCodeAt(end))
  ) {
    if (end - 1 > start) end -= 1
    else end += 1
  }
  return { text: text.slice(start, end), start, end }
}

/** Extract a bounded, surrogate-safe snippet centered around the first case-insensitive match on a very long line. */
function extractMatchSnippet(line: string, needleLower: string, maxChars: number): string {
  if (line.length <= maxChars) return line
  if (maxChars <= 6) return safeSliceRange(line, 0, Math.max(1, maxChars)).text
  const matchIndex = line.toLowerCase().indexOf(needleLower)
  if (matchIndex < 0) {
    const sliced = safePrefix(line, maxChars - 3)
    return `${sliced}...`
  }
  const bodyBudget = Math.max(1, maxChars - 6)
  const desiredStart = Math.max(0, matchIndex - Math.floor(Math.max(0, bodyBudget - needleLower.length) / 2))
  const maxStart = Math.max(0, line.length - bodyBudget)
  const start = Math.min(desiredStart, maxStart)
  const windowSlice = safeSliceRange(line, start, bodyBudget)
  const prefix = windowSlice.start > 0 ? '...' : ''
  const suffix = windowSlice.end < line.length ? '...' : ''
  return `${prefix}${windowSlice.text}${suffix}`
}

/** Clamp an optional integer parameter into `[min, max]` with a default fallback. */
function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(value)))
}

/**
 * Per-server bounded in-memory LRU ring buffer storing full raw text of
 * oversized MCP tool results for lossless follow-up slicing and literal search.
 */
export class McpResultStore {
  private readonly maxEntries: number
  private readonly maxTotalChars: number
  private readonly ttlMs: number
  private readonly now: () => number
  private readonly entries = new Map<string, StoredResultEntry>()
  private readonly idByContentHash = new Map<string, string>()
  private currentTotalChars = 0
  private nextId = 1

  /**
   * Create one bounded spillover result store.
   * @param options - Optional capacity, character budget, TTL, and clock overrides.
   */
  constructor(options?: McpResultStoreOptions) {
    const maxEntries = options?.maxEntries ?? DEFAULT_RESULT_STORE_MAX_ENTRIES
    const maxTotalChars = options?.maxTotalChars ?? DEFAULT_RESULT_STORE_MAX_TOTAL_CHARS
    const ttlMs = options?.ttlMs ?? DEFAULT_RESULT_STORE_TTL_MS
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new Error('McpResultStore: maxEntries must be a positive integer')
    }
    if (!Number.isSafeInteger(maxTotalChars) || maxTotalChars < 1) {
      throw new Error('McpResultStore: maxTotalChars must be a positive integer')
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error('McpResultStore: ttlMs must be a positive finite number')
    }
    this.maxEntries = maxEntries
    this.maxTotalChars = maxTotalChars
    this.ttlMs = ttlMs
    this.now = options?.now ?? Date.now
  }

  /** Number of unexpired entries currently retained in the store. */
  get size(): number {
    this.pruneExpired()
    return this.entries.size
  }

  /** Total UTF-16 characters retained across all unexpired entries. */
  get totalChars(): number {
    this.pruneExpired()
    return this.currentTotalChars
  }

  /**
   * Store a raw MCP text payload under a short deterministic handle ID (`r1`, `r2`, ...).
   * Deduplicates identical live `(toolName, rawText)` payloads by SHA-256 content digest,
   * refreshing LRU recency and TTL on hit; otherwise evicts expired and least-recently-used
   * entries to stay within capacity and char budgets.
   * @param rawText - Full text output to retain.
   * @param meta - Originating tool metadata.
   * @returns Handle ID plus exact character and line counts.
   */
  save(rawText: string, meta: McpResultSaveMeta): McpResultSaved {
    this.pruneExpired()
    const storedText = rawText.length <= this.maxTotalChars ? rawText : safePrefix(rawText, this.maxTotalChars)
    const contentHash = contentDigest(meta.toolName, storedText)

    const existingId = this.idByContentHash.get(contentHash)
    if (existingId !== undefined) {
      const existing = this.entries.get(existingId)
      if (existing !== undefined && existing.toolName === meta.toolName && existing.rawText === storedText) {
        existing.createdAt = this.now()
        this.entries.delete(existingId)
        this.entries.set(existingId, existing)
        return { id: existing.id, totalChars: existing.totalChars, totalLines: existing.totalLines }
      }
      if (existing === undefined) {
        this.idByContentHash.delete(contentHash)
      }
    }

    const entryChars = storedText.length

    while (
      this.entries.size >= this.maxEntries
      || (this.entries.size > 0 && this.currentTotalChars + entryChars > this.maxTotalChars)
    ) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.deleteEntry(oldestKey)
    }

    const id = `r${this.nextId}`
    this.nextId += 1
    const totalLines = countLines(storedText)
    const entry: StoredResultEntry = {
      id,
      toolName: meta.toolName,
      rawText: storedText,
      totalChars: entryChars,
      totalLines,
      contentHash,
      createdAt: this.now(),
    }
    this.entries.set(id, entry)
    this.idByContentHash.set(contentHash, id)
    this.currentTotalChars += entryChars
    return { id, totalChars: entryChars, totalLines }
  }

  /**
   * Read a UTF-16 surrogate-safe character/line slice or run a ReDoS-safe
   * case-insensitive literal substring line search against a stored result.
   * Refreshes LRU recency on hit; returns `undefined` when missing, evicted, or expired.
   * @param id - Spillover handle identifier returned by {@link save}.
   * @param options - Optional offset, limit, unit, literal query, and context line controls.
   * @returns Bounded slice result, or `undefined` if the handle is unavailable.
   */
  readSlice(id: string, options?: McpResultReadOptions): McpResultSlice | undefined {
    const entry = this.touchEntry(id)
    if (entry === undefined) return undefined

    const query = options?.query
    if (query !== undefined && query.length > 0) {
      return this.readQueryMatches(entry, query, options)
    }
    if (options?.unit === 'lines') {
      return this.readLineSlice(entry, options)
    }
    return this.readCharSlice(entry, options)
  }

  /** Remove every stored spillover result immediately. */
  clear(): void {
    this.entries.clear()
    this.idByContentHash.clear()
    this.currentTotalChars = 0
  }

  /** Dispose store resources and release every retained payload. */
  dispose(): void {
    this.clear()
  }

  /** Remove entries whose lifetime has reached `ttlMs`. */
  private pruneExpired(): void {
    const current = this.now()
    for (const [id, entry] of this.entries) {
      if (current - entry.createdAt >= this.ttlMs) {
        this.deleteEntry(id)
      }
    }
  }

  /** Look up one entry, evicting if expired or promoting to MRU if live. */
  private touchEntry(id: string): StoredResultEntry | undefined {
    const entry = this.entries.get(id)
    if (entry === undefined) return undefined
    if (this.now() - entry.createdAt >= this.ttlMs) {
      this.deleteEntry(id)
      return undefined
    }
    // Promote to most-recently-used position in Map iteration order.
    this.entries.delete(id)
    this.entries.set(id, entry)
    return entry
  }

  /** Delete one entry and update the tracked total character count and hash index. */
  private deleteEntry(id: string): void {
    const existing = this.entries.get(id)
    if (existing === undefined) return
    this.entries.delete(id)
    if (this.idByContentHash.get(existing.contentHash) === id) {
      this.idByContentHash.delete(existing.contentHash)
    }
    this.currentTotalChars = Math.max(0, this.currentTotalChars - existing.totalChars)
  }

  /** Lazily materialize and cache the line array for one entry. */
  private getLines(entry: StoredResultEntry): readonly string[] {
    if (entry.lines !== undefined) return entry.lines
    const lines = entry.rawText.length === 0 ? [] : entry.rawText.split(/\r?\n/)
    entry.lines = lines
    return lines
  }

  /** Execute surrogate-safe character-based slicing. */
  private readCharSlice(entry: StoredResultEntry, options?: McpResultReadOptions): McpResultSlice {
    const rawOffset = options?.offset ?? 0
    const limit = clampInt(options?.limit, 1, MAX_READ_RESULT_LIMIT, DEFAULT_READ_RESULT_LIMIT)
    const slice = safeSliceRange(entry.rawText, rawOffset, limit)
    return {
      id: entry.id,
      toolName: entry.toolName,
      mode: 'chars',
      text: slice.text,
      totalChars: entry.totalChars,
      totalLines: entry.totalLines,
      offset: slice.start,
      nextOffset: slice.end,
      hasMore: slice.end < entry.totalChars,
    }
  }

  /** Execute line-based slicing bounded by both line count and `MAX_READ_RESULT_LIMIT` chars. */
  private readLineSlice(entry: StoredResultEntry, options?: McpResultReadOptions): McpResultSlice {
    const lines = this.getLines(entry)
    const startLine = clampInt(options?.offset, 0, lines.length, 0)
    const maxLines = clampInt(options?.limit, 1, MAX_READ_RESULT_LINE_LIMIT, DEFAULT_READ_RESULT_LINE_LIMIT)
    const endCap = Math.min(lines.length, startLine + maxLines)

    const emitted: string[] = []
    let chars = 0
    let cursor = startLine
    while (cursor < endCap) {
      const line = lines[cursor] ?? ''
      const sepLen = emitted.length > 0 ? 1 : 0
      if (emitted.length > 0 && chars + sepLen + line.length > MAX_READ_RESULT_LIMIT) {
        break
      }
      if (emitted.length === 0 && line.length > MAX_READ_RESULT_LIMIT) {
        emitted.push(safePrefix(line, MAX_READ_RESULT_LIMIT))
        cursor += 1
        break
      }
      emitted.push(line)
      chars += sepLen + line.length
      cursor += 1
    }

    return {
      id: entry.id,
      toolName: entry.toolName,
      mode: 'lines',
      text: emitted.join('\n'),
      totalChars: entry.totalChars,
      totalLines: entry.totalLines,
      offset: startLine,
      nextOffset: cursor,
      hasMore: cursor < lines.length,
    }
  }

  /** Execute ReDoS-safe case-insensitive literal substring search with coalesced context windows. */
  private readQueryMatches(
    entry: StoredResultEntry,
    query: string,
    options?: McpResultReadOptions,
  ): McpResultSlice {
    const lines = this.getLines(entry)
    const needleLower = query.toLowerCase()
    const matchIndexes: number[] = []
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      if (line !== undefined && line.toLowerCase().includes(needleLower)) {
        matchIndexes.push(i)
      }
    }

    const matchCount = matchIndexes.length
    const matchOffset = clampInt(options?.offset, 0, matchCount, 0)
    if (matchCount === 0 || matchOffset >= matchCount) {
      return {
        id: entry.id,
        toolName: entry.toolName,
        mode: 'query',
        text: '',
        totalChars: entry.totalChars,
        totalLines: entry.totalLines,
        offset: matchOffset,
        nextOffset: matchOffset,
        hasMore: false,
        matchCount,
        shownMatches: 0,
      }
    }

    const contextLines = clampInt(
      options?.contextLines,
      0,
      MAX_READ_RESULT_CONTEXT_LINES,
      DEFAULT_READ_RESULT_CONTEXT_LINES,
    )
    const charLimit = clampInt(options?.limit, 1, MAX_READ_RESULT_LIMIT, DEFAULT_READ_RESULT_LIMIT)
    const matchSet = new Set(matchIndexes)

    const outputLines: string[] = []
    let usedChars = 0
    let lastEmittedLine = -1
    let shownMatches = 0

    const maxMatchIndex = Math.min(matchCount, matchOffset + MAX_READ_RESULT_MATCHES)
    for (let m = matchOffset; m < maxMatchIndex; m += 1) {
      const matchLineIdx = matchIndexes[m]
      if (matchLineIdx === undefined) break

      const winStart = Math.max(0, matchLineIdx - contextLines)
      const winEnd = Math.min(lines.length - 1, matchLineIdx + contextLines)
      const effectiveStart = Math.max(winStart, lastEmittedLine + 1)

      const blockLines: string[] = []
      if (outputLines.length > 0 && effectiveStart > lastEmittedLine + 1) {
        blockLines.push('---')
      }

      for (let lineIdx = effectiveStart; lineIdx <= winEnd; lineIdx += 1) {
        const rawLine = lines[lineIdx] ?? ''
        const isMatch = matchSet.has(lineIdx)
        const prefix = isMatch ? `L${lineIdx + 1}: ` : `L${lineIdx + 1}  `
        const maxContentChars = Math.max(1, charLimit - prefix.length)
        const rendered = rawLine.length <= maxContentChars
          ? rawLine
          : isMatch
            ? extractMatchSnippet(rawLine, needleLower, maxContentChars)
            : `${safePrefix(rawLine, Math.max(1, maxContentChars - 3))}...`
        blockLines.push(`${prefix}${rendered}`)
      }

      const blockText = blockLines.join('\n')
      const separatorLen = outputLines.length > 0 && blockLines.length > 0 ? 1 : 0
      if (shownMatches > 0 && usedChars + separatorLen + blockText.length > charLimit) {
        break
      }

      if (blockLines.length > 0) {
        if (shownMatches === 0 && blockText.length > charLimit) {
          // Ensure the first matching line itself always fits inside `charLimit`.
          const matchPrefix = `L${matchLineIdx + 1}: `
          const matchBodyLimit = Math.max(1, charLimit - matchPrefix.length)
          const singleLine = `${matchPrefix}${extractMatchSnippet(lines[matchLineIdx] ?? '', needleLower, matchBodyLimit)}`
          const bounded = singleLine.length <= charLimit ? singleLine : safePrefix(singleLine, charLimit)
          outputLines.push(bounded)
          usedChars += bounded.length
          lastEmittedLine = Math.max(lastEmittedLine, matchLineIdx)
        } else {
          outputLines.push(...blockLines)
          usedChars += separatorLen + blockText.length
          lastEmittedLine = Math.max(lastEmittedLine, winEnd)
        }
      }
      shownMatches += 1
    }

    const nextOffset = matchOffset + shownMatches
    return {
      id: entry.id,
      toolName: entry.toolName,
      mode: 'query',
      text: outputLines.join('\n'),
      totalChars: entry.totalChars,
      totalLines: entry.totalLines,
      offset: matchOffset,
      nextOffset,
      hasMore: nextOffset < matchCount,
      matchCount,
      shownMatches,
    }
  }
}

/** Render one {@link McpResultSlice} into compact model-facing text. */
function renderReadResultOutput(slice: McpResultSlice): string {
  if (slice.mode === 'query') {
    const matchCount = slice.matchCount ?? 0
    const shownMatches = slice.shownMatches ?? 0
    if (matchCount === 0) {
      return `[result ${slice.id} (${slice.toolName}): 0 matches across ${slice.totalLines} lines / ${slice.totalChars} chars]`
    }
    const moreHint = slice.hasMore ? `; more matches available at offset=${slice.nextOffset}` : ''
    const header = `[result ${slice.id} (${slice.toolName}): showing ${shownMatches} of ${matchCount} matching line(s)${moreHint}]`
    return slice.text.length > 0 ? `${header}\n${slice.text}` : header
  }

  const unitLabel = slice.mode === 'lines' ? 'lines' : 'chars'
  const totalUnit = slice.mode === 'lines' ? slice.totalLines : slice.totalChars
  const moreHint = slice.hasMore ? `; next offset=${slice.nextOffset}` : '; end of result'
  const header = `[result ${slice.id} (${slice.toolName}): ${unitLabel} ${slice.offset}..${slice.nextOffset} of ${totalUnit}${moreHint}]`
  return slice.text.length > 0 ? `${header}\n${slice.text}` : header
}

/**
 * Create the concurrency-safe companion `read_result` ToolDefinition lazily
 * registered on first spillover for one MCP server generation.
 * @param serverName - Stable local MCP server namespace.
 * @param readToolName - Pre-computed public name (`publicToolName(serverName, 'read_result')`).
 * @param store - Per-generation {@link McpResultStore} backing this reader.
 * @returns An eager, read-only, concurrency-safe {@link ToolDefinition}.
 */
export function createMcpReadResultDefinition(
  serverName: string,
  readToolName: string,
  store: McpResultStore,
): ToolDefinition {
  return defineTool({
    name: readToolName,
    description: `Read slices or search matching lines from an oversized output previously spilled by MCP server "${serverName}". Pass the result_id shown in the truncation notice.`,
    parameters: {
      result_id: {
        type: 'string',
        required: true,
        description: 'Spillover result handle ID from the truncation notice (e.g. "r1").',
      },
      offset: {
        type: 'integer',
        description: 'Zero-based starting offset (character offset by default, line index when unit="lines", or match index when query is set).',
      },
      limit: {
        type: 'integer',
        description: `Maximum characters (1-${MAX_READ_RESULT_LIMIT}, default ${DEFAULT_READ_RESULT_LIMIT}) or lines (1-${MAX_READ_RESULT_LINE_LIMIT}) to return.`,
      },
      unit: {
        type: 'string',
        enum: ['chars', 'lines'],
        description: 'Slicing unit when query is omitted ("chars" default, or "lines").',
      },
      query: {
        type: 'string',
        description: 'Optional case-insensitive literal substring to search across lines.',
      },
      context_lines: {
        type: 'integer',
        description: `Surrounding context lines to include around each query match (0-${MAX_READ_RESULT_CONTEXT_LINES}, default ${DEFAULT_READ_RESULT_CONTEXT_LINES}).`,
      },
    },
    planAccess: 'read',
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          toolName: { type: 'string', required: true },
          mode: { type: 'string', enum: ['chars', 'lines', 'query'], required: true },
          text: { type: 'string', required: true },
          totalChars: { type: 'integer', required: true },
          totalLines: { type: 'integer', required: true },
          offset: { type: 'integer', required: true },
          nextOffset: { type: 'integer', required: true },
          hasMore: { type: 'boolean', required: true },
          matchCount: { type: 'integer' },
          shownMatches: { type: 'integer' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderReadResultOutput(value) }],
    },
    execute: (args) => {
      const readOptions: McpResultReadOptions = {
        ...args.offset === undefined ? {} : { offset: args.offset },
        ...args.limit === undefined ? {} : { limit: args.limit },
        ...args.unit === undefined ? {} : { unit: args.unit },
        ...args.query === undefined ? {} : { query: args.query },
        ...args.context_lines === undefined ? {} : { contextLines: args.context_lines },
      }
      const slice = store.readSlice(args.result_id, readOptions)
      if (slice === undefined) {
        return Promise.reject(new Error(
          `MCP spillover result "${args.result_id}" was not found on server "${serverName}" (it may have expired, been evicted, or the server re-synced).`,
        ))
      }
      return Promise.resolve({
        id: slice.id,
        toolName: slice.toolName,
        mode: slice.mode,
        text: slice.text,
        totalChars: slice.totalChars,
        totalLines: slice.totalLines,
        offset: slice.offset,
        nextOffset: slice.nextOffset,
        hasMore: slice.hasMore,
        ...slice.matchCount === undefined ? {} : { matchCount: slice.matchCount },
        ...slice.shownMatches === undefined ? {} : { shownMatches: slice.shownMatches },
      })
    },
  })
}
