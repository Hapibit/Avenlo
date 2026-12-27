/**
 * Parses ripgrep JSON records to distinguish filenames, line numbers and text even when they contain
 * colons. Keep command arguments separate from shell parsing.
 * @see [How a search runs](../README.md#how-a-search-runs)
 * @module @deepseek-ai/dsh-tool-fs-search/grep
 */

import type { Context } from '@deepseek-ai/cordis'
import { ToolArgsError, defineTool } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, SearchResultView, ToolExecution, ToolResult } from '@deepseek-ai/dsh-tools'
import { ItemRetainer } from '@deepseek-ai/dsh-output-retention'
import type { RetainedItems } from '@deepseek-ai/dsh-output-retention'
import type { SpillRef } from '@deepseek-ai/dsh-spill'
import type { GrepMatch } from './search-core.ts'
import { SearchError, classifySearchRun, previewLine, retainGlobPaths, retainGrepMatches, runRipgrep, toWorkdirRelative, trySaveFormattedResult, withPartialDiagnostics } from './search-core.ts'
import { globSearchMeta, grepSearchMeta, searchViewFromMeta } from './presentation.ts'
import { acceptedDirectCallValue } from './direct-call.ts'
import { createExecHostSearch } from './exec-host.ts'

/**
 * Default cap on flat matches retained inline by one `grep` call (the
 * `grepMaxMatches` config), matching Claude Code's default `GrepTool`
 * `head_limit`.
 */
export const GREP_MAX_MATCHES = 250

/**
 * Default cap in bytes on one matched-line preview (the `grepMaxLineBytes`
 * config); the cut preserves UTF-8 boundaries.
 */
export const GREP_MAX_LINE_BYTES = 2000

/** Resolved grep-tool caps — plugin config after defaulting (see `Config` in index.ts). */
export interface GrepToolCaps {
  /** Max flat matches retained inline; later matches go to the formatted spill file. */
  maxMatches: number
  /** Max bytes retained per matched-line preview. */
  maxLineBytes: number
  /** Max bytes of serialized `presentationMeta`; trailing file groups drop past it. */
  maxMetaBytes: number
  /** Cap on the complete raw `rg` stdout the tool will parse. */
  rawOutputMaxBytes: number
  /** Terminate-escalation grace period (ms) for the search process. */
  graceMs: number
  /** Cap on the retained stderr diagnostic tail. */
  stderrMaxBytes: number
  /** Cooperative tool-call budget (ms) attached as `ToolDefinition.timeoutMs`. */
  timeoutMs: number
}

/** Supported `grep` output modes. */
export type GrepOutputMode = 'content' | 'files_with_matches' | 'count'

/** One file's match count in `output_mode: 'count'`. */
export interface GrepCountEntry {
  path: string
  count: number
}

/** Validated `grep` arguments. */
export interface GrepInput {
  pattern: string
  path?: string
  include?: string
  output_mode?: GrepOutputMode
  case_insensitive?: boolean
  fixed_strings?: boolean
  context_lines?: number
}

/** The canonical `grep` value a direct call produced, read back for over-cap staging. */
export type GrepValue =
  | { matches: GrepMatch[]; incomplete?: string }
  | { files: string[]; incomplete?: string }
  | { counts: GrepCountEntry[]; incomplete?: string }

/**
 * Reject an `include` that is not ONE positive glob filter: blank strings,
 * negated patterns (`!…`), and comma-separated lists. A comma inside a brace
 * group is fine — `*.{ts,tsx}` is one glob with alternation, not a list.
 */
function validateInclude(include: string): void {
  if (include.trim().length === 0) throw new ToolArgsError(['include must be a non-empty glob when given'])
  if (include.startsWith('!')) throw new ToolArgsError(['include must be a positive glob filter; negated patterns ("!…") are not supported'])
  let braceDepth = 0
  for (const char of include) {
    if (char === '{') braceDepth++
    else if (char === '}') braceDepth = Math.max(0, braceDepth - 1)
    else if (char === ',' && braceDepth === 0) {
      throw new ToolArgsError(['include must be one glob, not a comma-separated list (use {a,b} alternation instead)'])
    }
  }
}

/**
 * Validate value constraints the schema DSL can't express: a non-EMPTY
 * `pattern` (whitespace is a legitimate regex), a non-blank `path` when given,
 * a single positive `include` glob, and bounded `context_lines` allowed only
 * in `'content'` mode ({@link GrepInput}). An exact empty `include` is treated
 * as omitted; whitespace-only values remain invalid.
 * Throws `ToolArgsError` (`INVALID_ARGS`) otherwise.
 *
 * @param args - the schema-validated `grep` arguments.
 * @returns the accepted input with an empty `include` omitted.
 */
export function parseGrepArgs(args: {
  pattern: string
  path?: string
  include?: string
  output_mode?: GrepOutputMode
  case_insensitive?: boolean
  fixed_strings?: boolean
  context_lines?: number
}): GrepInput {
  if (args.pattern.length === 0) throw new ToolArgsError(['pattern must be a non-empty string'])
  if (args.path !== undefined && args.path.trim().length === 0) throw new ToolArgsError(['path must be a non-empty string when given'])
  const include = args.include === '' ? undefined : args.include
  if (include !== undefined) validateInclude(include)
  const rawMode: string = args.output_mode ?? 'content'
  if (rawMode !== 'content' && rawMode !== 'files_with_matches' && rawMode !== 'count') {
    throw new ToolArgsError(['output_mode must be "content", "files_with_matches", or "count"'])
  }
  const outputMode: GrepOutputMode = rawMode
  const contextLines = args.context_lines ?? 0
  if (!Number.isInteger(contextLines) || contextLines < 0 || contextLines > 20) {
    throw new ToolArgsError(['context_lines must be an integer between 0 and 20'])
  }
  if (contextLines > 0 && outputMode !== 'content') {
    throw new ToolArgsError(['context_lines is only supported when output_mode is "content"'])
  }
  return {
    pattern: args.pattern,
    ...args.path !== undefined ? { path: args.path } : {},
    ...include !== undefined ? { include } : {},
    ...args.output_mode !== undefined ? { output_mode: outputMode } : {},
    ...args.case_insensitive !== undefined ? { case_insensitive: args.case_insensitive } : {},
    ...args.fixed_strings !== undefined ? { fixed_strings: args.fixed_strings } : {},
    ...args.context_lines !== undefined ? { context_lines: contextLines } : {},
  }
}

/**
 * Build the ripgrep argv for one `grep` call. Every model-controlled value
 * ({@link GrepInput.pattern}, {@link GrepInput.path}, {@link GrepInput.include})
 * is a plain argv element — no shell layer exists, so no quoting applies; the
 * pattern and include ride in `--flag=value` form and the target behind `--`,
 * so a leading-dash value can never be parsed as a flag.
 *
 * @param input - the validated arguments.
 * @returns the complete ripgrep argument vector (excluding the binary itself).
 */
export function buildGrepCommand(input: GrepInput): string[] {
  const outputMode = input.output_mode ?? 'content'
  const caseInsensitive = input.case_insensitive ?? false
  const fixedStrings = input.fixed_strings ?? false
  const contextLines = input.context_lines ?? 0
  const parts: string[] = []
  switch (outputMode) {
    case 'content':
      parts.push('--json')
      if (contextLines > 0) parts.push(`--context=${contextLines}`)
      break
    case 'files_with_matches':
      parts.push('--files-with-matches', '--null')
      break
    case 'count':
      parts.push('--count', '--with-filename')
      break
  }
  if (caseInsensitive) parts.push('--ignore-case')
  if (fixedStrings) parts.push('--fixed-strings')
  parts.push(`--regexp=${input.pattern}`)
  if (input.include !== undefined) parts.push(`--glob=${input.include}`)
  if (input.path !== undefined) parts.push('--', input.path)
  return parts
}

/**
 * The uniform malformed-output failure: raw `rg` output is an internal
 * transport, so missing or invalid response fields cause a search failure, not a partial result.
 */
function malformedRecord(detail: string, cause?: unknown): SearchError {
  return new SearchError(`grep received malformed ripgrep output (${detail})`, 'SEARCH_FAILED', cause !== undefined ? { cause } : undefined)
}

/**
 * Parse one `rg --json` NDJSON line into a match (or context line when
 * `includeContext` is true), or `undefined` for non-result framing records
 * (`begin`/`end`/`summary`). A line that is not JSON, or a `match`/`context`
 * record missing its path / line number / line content, throws
 * {@link SearchError} `SEARCH_FAILED`. A line that is not valid UTF-8 (ripgrep
 * sends base64 `bytes` instead of `text`) yields a placeholder preview rather
 * than failing the whole search.
 */
function parseRecord(line: string, includeContext: boolean): GrepMatch | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch (error: unknown) {
    throw malformedRecord('a line is not JSON', error)
  }
  if (typeof parsed !== 'object' || parsed === null) throw malformedRecord('a record is not an object')
  const record = parsed as { type?: unknown; data?: unknown }
  const isMatch = record.type === 'match'
  const isContext = includeContext && record.type === 'context'
  // Non-result record types (begin/end/summary, and context when context_lines === 0)
  // are transport framing, not results: skipped, not malformed.
  if (!isMatch && !isContext) return undefined
  if (typeof record.data !== 'object' || record.data === null) throw malformedRecord('a match record has no data')
  const data = record.data as { path?: unknown; line_number?: unknown; lines?: unknown }
  const pathText = typeof data.path === 'object' && data.path !== null ? (data.path as { text?: unknown }).text : undefined
  if (typeof pathText !== 'string') throw malformedRecord('a match record has no path text')
  if (typeof data.line_number !== 'number') throw malformedRecord('a match record has no line number')
  if (typeof data.lines !== 'object' || data.lines === null) throw malformedRecord('a match record has no line content')
  const lines = data.lines as { text?: unknown; bytes?: unknown }
  let lineText: string
  if (typeof lines.text === 'string') {
    const rawText = lines.text
    if (rawText.endsWith('\n')) {
      lineText = rawText.endsWith('\r\n') ? rawText.slice(0, -2) : rawText.slice(0, -1)
    } else {
      lineText = rawText
    }
  } else if (typeof lines.bytes === 'string') {
    lineText = '(line is not valid UTF-8)'
  } else {
    throw malformedRecord('a match record has neither line text nor bytes')
  }
  return isContext
    ? { path: pathText, lineNumber: data.line_number, line: lineText, isContext: true }
    : { path: pathText, lineNumber: data.line_number, line: lineText }
}

/**
 * Parse complete `rg --json` stdout into flat matches (and optional context
 * lines when `includeContext` is true), in output order (ripgrep emits one
 * file's matches contiguously).
 *
 * @param stdout - the complete raw `rg --json` stdout.
 * @param includeContext - whether to retain `context` records alongside `match` records.
 * @returns the flat matches; empty for output with no match records.
 */
export function parseGrepMatches(stdout: string, includeContext = false): GrepMatch[] {
  const matches: GrepMatch[] = []
  const len = stdout.length
  let start = 0
  while (start < len) {
    const nl = stdout.indexOf('\n', start)
    const end = nl === -1 ? len : nl
    if (end > start) {
      const match = parseRecord(stdout.slice(start, end), includeContext)
      if (match !== undefined) matches.push(match)
    }
    if (nl === -1) break
    start = nl + 1
  }
  return matches
}

/**
 * Parse complete `rg --files-with-matches --null` stdout into raw file paths.
 *
 * @param stdout - the NUL-delimited raw `rg` stdout.
 * @returns matching file paths in output order.
 */
export function parseGrepFiles(stdout: string): string[] {
  const files: string[] = []
  for (const entry of stdout.split('\0')) {
    if (entry.length === 0) continue
    files.push(entry)
  }
  return files
}

/**
 * Parse complete `rg --count --with-filename` stdout into `{ path, count }`
 * entries, splitting at `lastIndexOf(':')` so Windows drive letters (`C:\...`)
 * remain intact.
 *
 * @param stdout - the line-delimited `<path>:<count>` raw `rg` stdout.
 * @returns per-file match counts in output order.
 */
export function parseGrepCounts(stdout: string): GrepCountEntry[] {
  const counts: GrepCountEntry[] = []
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line.length === 0) continue
    const colon = line.lastIndexOf(':')
    if (colon <= 0) throw malformedRecord('a count line is missing a ":" separator')
    const path = line.slice(0, colon)
    const rawCount = line.slice(colon + 1)
    if (!/^\d+$/.test(rawCount)) throw malformedRecord('a count line has a non-numeric count')
    const count = Number(rawCount)
    if (!Number.isSafeInteger(count)) throw malformedRecord('a count line exceeds safe integer range')
    counts.push({ path, count })
  }
  return counts
}

/** `match` / `matches` for a count. */
function matchNoun(count: number): string {
  return count === 1 ? 'match' : 'matches'
}

/** `file` / `files` for a count. */
function fileNoun(count: number): string {
  return count === 1 ? 'file' : 'files'
}

/**
 * Group flat matches by file (first-seen order) into the model-facing body:
 * each file's display path, then one `Line N: <text>` row per match (and
 * `Line N- <text>` for context lines, with `--` between non-contiguous hunks
 * when context lines are present).
 *
 * @param matches - the flat matches to render.
 * @returns the grouped body text.
 */
export function formatGrepMatches(matches: GrepMatch[]): string {
  const byFile = new Map<string, GrepMatch[]>()
  for (const match of matches) {
    const group = byFile.get(match.path)
    if (group !== undefined) group.push(match)
    else byFile.set(match.path, [match])
  }
  const sections: string[] = []
  for (const [path, group] of byFile) {
    const hasContext = group.some(m => m.isContext === true)
    const lines: string[] = []
    let prevLineNumber: number | undefined
    for (const m of group) {
      if (hasContext && prevLineNumber !== undefined && m.lineNumber > prevLineNumber + 1) {
        lines.push('--')
      }
      lines.push(m.isContext === true ? `Line ${m.lineNumber}- ${m.line}` : `Line ${m.lineNumber}: ${m.line}`)
      prevLineNumber = m.lineNumber
    }
    sections.push(`${path}\n${lines.join('\n')}`)
  }
  return sections.join('\n\n')
}

function formatRecoveryFooter(spillRef: SpillRef | undefined): string {
  return spillRef !== undefined
    ? `Full grep result stored at: ${spillRef.locator}. ${spillRef.retrievalHint}`
    : 'The complete result could not be saved; narrow pattern, path, or include to see more.'
}

/**
 * Format the model-facing `grep` result: a found-count header, the retained
 * matches grouped by file, then — when the result was capped — a footer
 * carrying either the formatted-spill recovery locator or the could-not-save
 * explanation. The omitted count is a budget fact: the search itself completed.
 *
 * @param retained - the retention outcome over every parsed match.
 * @param spillRef - the saved complete-result reference, or `undefined` when unsaved.
 * @returns the model-facing text.
 */
export function formatGrepOutput(retained: RetainedItems<GrepMatch>, spillRef: SpillRef | undefined): string {
  const header = retained.truncated
    ? `Found ${retained.kept} of ${retained.seen} matches`
    : `Found ${retained.seen} ${matchNoun(retained.seen)}`
  const body = formatGrepMatches(retained.items)
  if (!retained.truncated) return `${header}\n\n${body}`
  return `${header}\n\n${body}\n\n(${formatRecoveryFooter(spillRef)})`
}

/** Format one already-retained match list for the Native surface. */
function formatRetainedGrep(retained: RetainedItems<GrepMatch>, spillRef?: SpillRef): string {
  if (retained.seen === 0) return 'No matches found'
  return formatGrepOutput(retained, spillRef)
}

/** Format one retained `files_with_matches` list for the Native surface. */
function formatGrepFiles(retained: RetainedItems<string>, spillRef?: SpillRef): string {
  if (retained.seen === 0) return 'No matches found'
  const header = retained.truncated
    ? `Found ${retained.kept} of ${retained.seen} files`
    : `Found ${retained.seen} ${fileNoun(retained.seen)}`
  const body = retained.items.join('\n')
  if (!retained.truncated) return `${header}\n\n${body}`
  return `${header}\n\n${body}\n\n(${formatRecoveryFooter(spillRef)})`
}

function retainGrepCounts(counts: readonly GrepCountEntry[], maxMatches: number): RetainedItems<GrepCountEntry> {
  const retainer = new ItemRetainer<GrepCountEntry>({ kind: 'head', maxItems: maxMatches })
  for (const entry of counts) retainer.push(entry)
  return retainer.finish()
}

/** Format one retained `count` list for the Native surface. */
function formatGrepCounts(
  counts: readonly GrepCountEntry[],
  retained: RetainedItems<GrepCountEntry>,
  spillRef?: SpillRef,
): string {
  if (retained.seen === 0) return 'No matches found'
  const totalMatches = counts.reduce((sum, entry) => sum + entry.count, 0)
  const keptMatches = retained.items.reduce((sum, entry) => sum + entry.count, 0)
  const header = retained.truncated
    ? `Found ${keptMatches} of ${totalMatches} ${matchNoun(totalMatches)} across ${retained.kept} of ${retained.seen} files`
    : `Found ${totalMatches} ${matchNoun(totalMatches)} across ${retained.seen} ${fileNoun(retained.seen)}`
  const body = retained.items.map(entry => `${entry.path}: ${entry.count}`).join('\n')
  if (!retained.truncated) return `${header}\n\n${body}`
  return `${header}\n\n${body}\n\n(${formatRecoveryFooter(spillRef)})`
}

function countSearchMeta(retained: RetainedItems<GrepCountEntry>, maxMetaBytes: number) {
  return globSearchMeta(
    {
      items: retained.items.map(entry => `${entry.path}: ${entry.count}`),
      truncated: retained.truncated,
      seen: retained.seen,
    },
    maxMetaBytes,
  )
}

/**
 * Pending-call presentation: a search card titled by the pattern (and target /
 * include filter). An exact empty include contributes no filter suffix.
 *
 * @param args - the raw tool arguments; `pattern`, `path`, and `include` feed the title.
 * @returns the generic card view (`kind: 'search'`) shown while the call runs.
 */
export function presentGrepCall(args: {
  pattern: string
  path?: string
  include?: string
  output_mode?: GrepOutputMode
  case_insensitive?: boolean
  fixed_strings?: boolean
  context_lines?: number
}): GenericCallView {
  const where = args.path !== undefined ? ` in ${args.path}` : ''
  const filter = args.include !== undefined && args.include !== '' ? ` (${args.include})` : ''
  return { card: 'generic', title: `Grep ${args.pattern}${where}${filter}`, kind: 'search', rawInput: args.pattern }
}

/**
 * Completed-call presentation: the search card projected from the result's
 * `presentationMeta` (matches grouped by file for `'content'` mode, or flat
 * paths/counts for `'files_with_matches'` and `'count'` modes). A UI without a
 * search card falls back to the raw `tool/result` content, so the view carries
 * no result text of its own. Malformed or absent metadata (an obsolete or
 * hand-edited replayed log) falls back to the generic card.
 *
 * @param args - the raw tool arguments; `output_mode` determines the expected card shape.
 * @param result - the final model-facing tool result carrying the projected metadata.
 * @returns the search card view, or `undefined` for the generic fallback.
 */
export function presentGrepResult(
  args: {
    pattern: string
    path?: string
    include?: string
    output_mode?: GrepOutputMode
    case_insensitive?: boolean
    fixed_strings?: boolean
    context_lines?: number
  },
  result: ToolResult,
): SearchResultView | undefined {
  if (result.isError) return undefined
  const view = searchViewFromMeta(result.meta)
  if (view === undefined) return undefined
  const expectedShape = args.output_mode === 'files_with_matches' || args.output_mode === 'count' ? 'paths' : 'matches'
  if (view.shape !== expectedShape) return undefined
  return view
}

const INCOMPLETE_SCHEMA = {
  type: 'string',
  description: "Ripgrep's diagnostics for what it could not search, present only when part of the search "
    + 'failed; the matches are everything ripgrep found in the paths it could search. Empty when ripgrep '
    + 'printed no diagnostics.',
} as const

/**
 * Register the `grep` tool and its system-prompt guidance with the same lifetime.
 *
 * @param ctx - the plugin context; registrations are effects scoped to it, and
 *   execution uses its `subprocess` service.
 * @param caps - the deployment's resolved grep caps (plugin config after defaulting).
 */
export function applyGrepTool(ctx: Context, caps: GrepToolCaps): void {
  const searchExecHost = createExecHostSearch(ctx)
  const contextLinesByExec = new WeakMap<ToolExecution, number>()
  const retainedByMatches = new WeakMap<GrepMatch[], {
    readonly maxMatches: number
    readonly maxLineBytes: number
    readonly contextLines: number | undefined
    readonly length: number
    readonly result: RetainedItems<GrepMatch>
  }>()
  const retainCached = (matches: GrepMatch[], contextLines: number | undefined): RetainedItems<GrepMatch> => {
    const normalizedContext = contextLines !== undefined && contextLines > 0 ? contextLines : undefined
    const cached = retainedByMatches.get(matches)
    if (
      cached !== undefined
      && cached.maxMatches === caps.maxMatches
      && cached.maxLineBytes === caps.maxLineBytes
      && cached.contextLines === normalizedContext
      && cached.length === matches.length
    ) {
      return cached.result
    }
    const result = retainGrepMatches(matches, caps.maxMatches, caps.maxLineBytes, normalizedContext)
    retainedByMatches.set(matches, {
      maxMatches: caps.maxMatches,
      maxLineBytes: caps.maxLineBytes,
      contextLines: normalizedContext,
      length: matches.length,
      result,
    })
    return result
  }
  const tool = defineTool({
    name: 'grep',
    guidance: {
      order: 'TOOL_GREP',
      text: 'Use the grep tool — not shell grep or rg — to search file contents. Use read on a matched file when you need surrounding context.',
      retirement: 'The grep tool is no longer available. Its guidance no longer applies.',
    },
    description: 'Search file contents with ripgrep (regular expression or literal string). Supports matching lines (`content`), '
      + 'matching file paths (`files_with_matches`), or per-file counts (`count`). '
      + `Returns up to ${caps.maxMatches} results; a larger result reports where the complete list was saved.`,
    parameters: {
      pattern: { type: 'string', required: true, description: 'Regular expression (ripgrep syntax) or literal string when fixed_strings is true.' },
      path: { type: 'string', description: 'File or directory to search. Defaults to the session workspace; a relative path resolves against it.' },
      include: { type: 'string', description: 'One glob filter for which files to search (e.g. "*.ts", "*.{js,jsx}"). Not a list; negation is not supported.' },
      output_mode: {
        type: 'string',
        enum: ['content', 'files_with_matches', 'count'],
        description: 'Output mode: "content" (default, matching lines), "files_with_matches" (file paths only), or "count" (match count per file).',
      },
      case_insensitive: { type: 'boolean', description: 'Case-insensitive search (-i).' },
      fixed_strings: { type: 'boolean', description: 'Treat pattern as a literal string rather than a regular expression (-F).' },
      context_lines: { type: 'integer', description: 'Lines of surrounding context (0-20); only supported when output_mode is "content".' },
    },
    timeoutMs: caps.timeoutMs,
    host: 'bound',
    // Matches record no file observation; over-cap spilling runs in model-ordered post-execute.
    isConcurrencySafe: () => true,
    output: {
      schema: {
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              matches: {
                type: 'array',
                required: true,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    path: { type: 'string', required: true },
                    lineNumber: { type: 'integer', required: true },
                    line: { type: 'string', required: true },
                    isContext: { type: 'boolean' },
                  },
                },
              },
              incomplete: INCOMPLETE_SCHEMA,
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              files: {
                type: 'array',
                required: true,
                items: { type: 'string' },
              },
              incomplete: INCOMPLETE_SCHEMA,
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              counts: {
                type: 'array',
                required: true,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    path: { type: 'string', required: true },
                    count: { type: 'integer', required: true },
                  },
                },
              },
              incomplete: INCOMPLETE_SCHEMA,
            },
          },
        ],
      },
      render: (args, value) => {
        if ('matches' in value) {
          return [{
            type: 'text',
            text: withPartialDiagnostics(
              formatRetainedGrep(retainCached(value.matches, args.context_lines)),
              value.incomplete,
            ),
          }]
        }
        if ('files' in value) {
          return [{
            type: 'text',
            text: withPartialDiagnostics(
              formatGrepFiles(retainGlobPaths(value.files, caps.maxMatches)),
              value.incomplete,
            ),
          }]
        }
        return [{
          type: 'text',
          text: withPartialDiagnostics(
            formatGrepCounts(value.counts, retainGrepCounts(value.counts, caps.maxMatches)),
            value.incomplete,
          ),
        }]
      },
      presentationMeta: (args, value) => {
        if ('matches' in value) {
          return grepSearchMeta(
            retainCached(value.matches, args.context_lines),
            caps.maxMetaBytes,
          )
        }
        if ('files' in value) {
          return globSearchMeta(retainGlobPaths(value.files, caps.maxMatches), caps.maxMetaBytes)
        }
        return countSearchMeta(retainGrepCounts(value.counts, caps.maxMatches), caps.maxMetaBytes)
      },
    },
    async execute(args, exec): Promise<GrepValue> {
      const input = parseGrepArgs(args)
      const outputMode = input.output_mode ?? 'content'
      const argv = buildGrepCommand(input)
      const run = exec.host === undefined
        ? await runRipgrep(ctx, exec, 'grep', argv, caps.rawOutputMaxBytes, caps.graceMs, caps.stderrMaxBytes)
        : await searchExecHost(exec, exec.host, 'grep', argv, caps.rawOutputMaxBytes)

      switch (outputMode) {
        case 'content': {
          const contextLines = input.context_lines ?? 0
          if (contextLines > 0) contextLinesByExec.set(exec, contextLines)
          const includeContext = contextLines > 0
          const all: GrepMatch[] = []
          for (const raw of parseGrepMatches(run.stdout, includeContext)) {
            const match: GrepMatch = raw.isContext === true
              ? { path: toWorkdirRelative(raw.path, run.workdir), lineNumber: raw.lineNumber, line: raw.line, isContext: true }
              : { path: toWorkdirRelative(raw.path, run.workdir), lineNumber: raw.lineNumber, line: raw.line }
            all.push(match)
          }
          const outcome = classifySearchRun('grep', run, all.length)
          if (outcome.error !== undefined) throw outcome.error
          return { matches: all, ...outcome.incomplete !== undefined ? { incomplete: outcome.incomplete } : {} }
        }
        case 'files_with_matches': {
          const files = parseGrepFiles(run.stdout).map(rawPath => toWorkdirRelative(rawPath, run.workdir))
          const outcome = classifySearchRun('grep', run, files.length)
          if (outcome.error !== undefined) throw outcome.error
          return { files, ...outcome.incomplete !== undefined ? { incomplete: outcome.incomplete } : {} }
        }
        case 'count': {
          const counts = parseGrepCounts(run.stdout).map(entry => ({
            path: toWorkdirRelative(entry.path, run.workdir),
            count: entry.count,
          }))
          const outcome = classifySearchRun('grep', run, counts.length)
          if (outcome.error !== undefined) throw outcome.error
          return { counts, ...outcome.incomplete !== undefined ? { incomplete: outcome.incomplete } : {} }
        }
      }
    },
    presentCall: presentGrepCall,
    presentResult: presentGrepResult,
  })
  ctx.tools.register(tool)

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    const value = acceptedDirectCallValue(tool, exec, result, decision) as GrepValue | undefined
    if (value === undefined) return decision

    let spillText: string
    let renderWithSpill: (spillRef: SpillRef | undefined) => string

    if ('matches' in value) {
      const matches = value.matches
      const retained = retainCached(matches, contextLinesByExec.get(exec))
      if (!retained.truncated) return decision
      // The spill artifact holds the COMPLETE result: preview each line, but keep
      // every match (no inline cap), so the recovery file is the full search.
      const previewedAll = matches.map(match => ({ ...match, line: previewLine(match.line, caps.maxLineBytes) }))
      spillText = `Found ${retained.seen} ${matchNoun(retained.seen)}\n\n${formatGrepMatches(previewedAll)}`
      renderWithSpill = spillRef => withPartialDiagnostics(formatRetainedGrep(retained, spillRef), value.incomplete)
    } else if ('files' in value) {
      const files = value.files
      const retained = retainGlobPaths(files, caps.maxMatches)
      if (!retained.truncated) return decision
      spillText = `Found ${files.length} ${fileNoun(files.length)}\n\n${files.join('\n')}`
      renderWithSpill = spillRef => withPartialDiagnostics(formatGrepFiles(retained, spillRef), value.incomplete)
    } else {
      const counts = value.counts
      const retained = retainGrepCounts(counts, caps.maxMatches)
      if (!retained.truncated) return decision
      const totalMatches = counts.reduce((sum, entry) => sum + entry.count, 0)
      spillText = `Found ${totalMatches} ${matchNoun(totalMatches)} across ${counts.length} ${fileNoun(counts.length)}\n\n`
        + counts.map(entry => `${entry.path}: ${entry.count}`).join('\n')
      renderWithSpill = spillRef => withPartialDiagnostics(formatGrepCounts(counts, retained, spillRef), value.incomplete)
    }

    const spillRef = await trySaveFormattedResult(ctx, exec, 'grep-results.txt', spillText)
    return {
      kind: 'accept',
      content: [{
        type: 'text',
        text: renderWithSpill(spillRef),
      }],
      ...decision.additionalContexts !== undefined ? { additionalContexts: decision.additionalContexts } : {},
    }
  })
}
