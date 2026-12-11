/**
 * The model-facing `grep` tool: search file contents with ripgrep. Execution
 * spawns the packaged ripgrep binary (`@vscode/ripgrep`) directly through the
 * subprocess seam with a plain argv vector — this module owns the model-facing
 * schema, argument validation, argv construction, output parsing across
 * `content` / `files_with_matches` / `count` modes, per-line preview
 * retention, match retention, grouping, and formatting; process concerns stay
 * behind `ctx.subprocess`.
 *
 * @module @deepseek-ai/dsh-tool-fs-search/grep
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, SearchResultView, ToolExecution, ToolResult } from '@deepseek-ai/dsh-tools'
import { ItemRetainer } from '@deepseek-ai/dsh-output-retention'
import type { RetainedItems } from '@deepseek-ai/dsh-output-retention'
import type { SpillRef } from '@deepseek-ai/dsh-spill'
import type { GrepMatch } from './search-core.ts'
import {
  SearchError,
  previewLine,
  retainGlobPaths,
  retainGrepMatches,
  runRipgrep,
  toWorkdirRelative,
  trySaveFormattedResult,
} from './search-core.ts'
import { globSearchMeta, grepSearchMeta, searchViewFromMeta } from './presentation.ts'
import { acceptedDirectCallValue } from './direct-call.ts'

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

/** Supported `grep` output modes. */
export type GrepOutputMode = 'content' | 'files_with_matches' | 'count'

/** One file's match count in `output_mode: 'count'`. */
export interface GrepCountEntry {
  path: string
  count: number
}

/** Canonical value union produced by `grep`. */
export type GrepValue =
  | { matches: GrepMatch[] }
  | { files: string[] }
  | { counts: GrepCountEntry[] }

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

/**
 * Reject an `include` that is not ONE positive glob filter: blank strings,
 * negated patterns (`!…`), and comma-separated lists. A comma inside a brace
 * group is fine — `*.{ts,tsx}` is one glob with alternation, not a list.
 */
function validateInclude(include: string): void {
  if (include.trim().length === 0) throw new Error('include must be a non-empty glob when given')
  if (include.startsWith('!')) throw new Error('include must be a positive glob filter; negated patterns ("!…") are not supported')
  let braceDepth = 0
  for (const char of include) {
    if (char === '{') braceDepth++
    else if (char === '}') braceDepth = Math.max(0, braceDepth - 1)
    else if (char === ',' && braceDepth === 0) {
      throw new Error('include must be one glob, not a comma-separated list (use {a,b} alternation instead)')
    }
  }
}

/**
 * Validate value constraints the schema DSL can't express: a non-EMPTY
 * `pattern` (whitespace is a legitimate regex), a non-blank `path` when given,
 * a single positive `include` glob, and bounded `context_lines` allowed only
 * in `'content'` mode ({@link GrepInput}). Throws a plain `Error` (an ordinary
 * tool argument error) otherwise.
 *
 * @param args - the schema-validated `grep` arguments.
 * @returns the accepted input.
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
  if (args.pattern.length === 0) throw new Error('pattern must be a non-empty string')
  if (args.path !== undefined && args.path.trim().length === 0) throw new Error('path must be a non-empty string when given')
  if (args.include !== undefined) validateInclude(args.include)
  const outputMode: GrepOutputMode = args.output_mode ?? 'content'
  const contextLines = args.context_lines ?? 0
  if (!Number.isInteger(contextLines) || contextLines < 0 || contextLines > 20) {
    throw new Error('context_lines must be an integer between 0 and 20')
  }
  if (contextLines > 0 && outputMode !== 'content') {
    throw new Error('context_lines is only supported when output_mode is "content"')
  }
  return {
    pattern: args.pattern,
    ...args.path !== undefined ? { path: args.path } : {},
    ...args.include !== undefined ? { include: args.include } : {},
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
    lineText = lines.text.replace(/\r?\n$/, '')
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
 * lines when `includeContext` is true), in output order.
 *
 * @param stdout - the complete raw `rg --json` stdout.
 * @param includeContext - whether to retain `context` records alongside `match` records.
 * @returns the flat matches; empty for output with no match records.
 */
export function parseGrepMatches(stdout: string, includeContext = false): GrepMatch[] {
  const matches: GrepMatch[] = []
  for (const line of stdout.split('\n')) {
    if (line.length === 0) continue
    const match = parseRecord(line, includeContext)
    if (match !== undefined) matches.push(match)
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

function formatRecoveryFooter(spillRef: SpillRef | undefined, readOnly: boolean): string {
  if (spillRef !== undefined) return `Full grep result stored at: ${spillRef.locator}. ${spillRef.retrievalHint}`
  return readOnly
    ? 'The complete result was not saved in read-only mode; narrow pattern, path, or include to see more.'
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
 * @param readOnly - whether the operation must preserve existing state.
 * @returns the model-facing text.
 */
export function formatGrepOutput(retained: RetainedItems<GrepMatch>, spillRef: SpillRef | undefined, readOnly = false): string {
  const header = retained.truncated
    ? `Found ${retained.kept} of ${retained.seen} matches`
    : `Found ${retained.seen} ${matchNoun(retained.seen)}`
  const body = formatGrepMatches(retained.items)
  if (!retained.truncated) return `${header}\n\n${body}`
  return `${header}\n\n${body}\n\n(${formatRecoveryFooter(spillRef, readOnly)})`
}

/** Format one already-retained match list for the Native surface. */
function formatRetainedGrep(retained: RetainedItems<GrepMatch>, spillRef?: SpillRef, readOnly = false): string {
  if (retained.seen === 0) return 'No matches found'
  return formatGrepOutput(retained, spillRef, readOnly)
}

/** Format one retained `files_with_matches` list for the Native surface. */
function formatGrepFiles(retained: RetainedItems<string>, spillRef?: SpillRef, readOnly = false): string {
  if (retained.seen === 0) return 'No matches found'
  const header = retained.truncated
    ? `Found ${retained.kept} of ${retained.seen} files`
    : `Found ${retained.seen} ${fileNoun(retained.seen)}`
  const body = retained.items.join('\n')
  if (!retained.truncated) return `${header}\n\n${body}`
  return `${header}\n\n${body}\n\n(${formatRecoveryFooter(spillRef, readOnly)})`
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
  readOnly = false,
): string {
  if (retained.seen === 0) return 'No matches found'
  const totalMatches = counts.reduce((sum, entry) => sum + entry.count, 0)
  const keptMatches = retained.items.reduce((sum, entry) => sum + entry.count, 0)
  const header = retained.truncated
    ? `Found ${keptMatches} of ${totalMatches} ${matchNoun(totalMatches)} across ${retained.kept} of ${retained.seen} files`
    : `Found ${totalMatches} ${matchNoun(totalMatches)} across ${retained.seen} ${fileNoun(retained.seen)}`
  const body = retained.items.map(entry => `${entry.path}: ${entry.count}`).join('\n')
  if (!retained.truncated) return `${header}\n\n${body}`
  return `${header}\n\n${body}\n\n(${formatRecoveryFooter(spillRef, readOnly)})`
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
 * include filter).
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
  const filter = args.include !== undefined ? ` (${args.include})` : ''
  return { card: 'generic', title: `Grep ${args.pattern}${where}${filter}`, kind: 'search', rawInput: args.pattern }
}

/**
 * Completed-call presentation: the search card projected from the result's
 * `presentationMeta` (matches grouped by file for `'content'` mode, or flat
 * paths/counts for `'files_with_matches'` and `'count'` modes). Malformed or
 * absent metadata falls back to the generic card.
 *
 * @param _args - the raw tool arguments; unused, the view derives from the result.
 * @param result - the final model-facing tool result carrying the projected metadata.
 * @returns the search card view, or `undefined` for the generic fallback.
 */
export function presentGrepResult(
  _args: {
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
  return view
}

/**
 * Register the `grep` tool and its scope-aware system-prompt guidance.
 *
 * @param ctx - the plugin context; registrations are effects scoped to it, and
 *   execution uses its `subprocess` service.
 * @param caps - the deployment's resolved grep caps (plugin config after defaulting).
 */
export function applyGrepTool(ctx: Context, caps: GrepToolCaps): void {
  const contextLinesByExec = new WeakMap<ToolExecution, number>()
  ctx.systemPrompt.section({
    name: 'tool:grep',
    order: ctx.systemPrompt.getSectionOrder('TOOL_GREP'),
    text: ({ scope }) => ctx.tools.get('grep', scope) === undefined
      ? ''
      : 'Use the grep tool — not shell grep or rg — to search file contents.'
        + (ctx.tools.get('read', scope) === undefined ? '' : ' Use read on a matched file when you need surrounding context.'),
  })

  const tool = defineTool({
    name: 'grep',
    planAccess: 'read',
    isConcurrencySafe: () => true,
    description: `Search files with ripgrep (up to ${caps.maxMatches} results; overflow spills).`,
    parameters: {
      pattern: { type: 'string', required: true, description: 'Regex or literal pattern.' },
      path: { type: 'string', description: 'Search path.' },
      include: { type: 'string', description: 'Glob filter (e.g. "*.ts").' },
      output_mode: {
        type: 'string',
        enum: ['content', 'files_with_matches', 'count'],
        description: 'Output mode.',
      },
      case_insensitive: { type: 'boolean', description: 'Ignore case.' },
      fixed_strings: { type: 'boolean', description: 'Literal match.' },
      context_lines: { type: 'integer', description: 'Context lines 0-20.' },
    },
    timeoutMs: caps.timeoutMs,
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
            },
          },
        ],
      },
      render: (args, value) => {
        if ('matches' in value) {
          return [{
            type: 'text',
            text: formatRetainedGrep(retainGrepMatches(value.matches, caps.maxMatches, caps.maxLineBytes, args.context_lines)),
          }]
        }
        if ('files' in value) {
          return [{
            type: 'text',
            text: formatGrepFiles(retainGlobPaths(value.files, caps.maxMatches)),
          }]
        }
        return [{
          type: 'text',
          text: formatGrepCounts(value.counts, retainGrepCounts(value.counts, caps.maxMatches)),
        }]
      },
      presentationMeta: (args, value) => {
        if ('matches' in value) {
          return grepSearchMeta(
            retainGrepMatches(value.matches, caps.maxMatches, caps.maxLineBytes, args.context_lines),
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
      const run = await runRipgrep(ctx, exec, 'grep', buildGrepCommand(input), caps.rawOutputMaxBytes, caps.graceMs, caps.stderrMaxBytes)
      switch (outputMode) {
        case 'content': {
          if (run.noMatches) return { matches: [] }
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
          return { matches: all }
        }
        case 'files_with_matches': {
          if (run.noMatches) return { files: [] }
          return { files: parseGrepFiles(run.stdout).map(rawPath => toWorkdirRelative(rawPath, run.workdir)) }
        }
        case 'count': {
          if (run.noMatches) return { counts: [] }
          return {
            counts: parseGrepCounts(run.stdout).map(entry => ({
              path: toWorkdirRelative(entry.path, run.workdir),
              count: entry.count,
            })),
          }
        }
      }
    },
    presentCall: presentGrepCall,
    presentResult: presentGrepResult,
  })
  ctx.tools.register(tool)

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    const value = acceptedDirectCallValue(ctx, tool, exec, result, decision) as GrepValue | undefined
    if (value === undefined) return decision

    let spillText: string
    let renderWithSpill: (spillRef: SpillRef | undefined, readOnly: boolean) => string

    if ('matches' in value) {
      const matches = value.matches
      const retained = retainGrepMatches(matches, caps.maxMatches, caps.maxLineBytes, contextLinesByExec.get(exec))
      if (!retained.truncated) return decision
      const previewedAll = matches.map(match => ({ ...match, line: previewLine(match.line, caps.maxLineBytes) }))
      spillText = `Found ${retained.seen} ${matchNoun(retained.seen)}\n\n${formatGrepMatches(previewedAll)}`
      renderWithSpill = (spillRef, readOnly) => formatRetainedGrep(retained, spillRef, readOnly)
    } else if ('files' in value) {
      const files = value.files
      const retained = retainGlobPaths(files, caps.maxMatches)
      if (!retained.truncated) return decision
      spillText = `Found ${files.length} ${fileNoun(files.length)}\n\n${files.join('\n')}`
      renderWithSpill = (spillRef, readOnly) => formatGrepFiles(retained, spillRef, readOnly)
    } else {
      const counts = value.counts
      const retained = retainGrepCounts(counts, caps.maxMatches)
      if (!retained.truncated) return decision
      const totalMatches = counts.reduce((sum, entry) => sum + entry.count, 0)
      spillText = `Found ${totalMatches} ${matchNoun(totalMatches)} across ${counts.length} ${fileNoun(counts.length)}\n\n`
        + counts.map(entry => `${entry.path}: ${entry.count}`).join('\n')
      renderWithSpill = (spillRef, readOnly) => formatGrepCounts(counts, retained, spillRef, readOnly)
    }

    const readOnly = ctx.tools.isReadOnly(exec)
    const spillRef = readOnly ? undefined : await trySaveFormattedResult(ctx, exec, 'grep-results.txt', spillText)
    return {
      kind: 'accept',
      content: [{
        type: 'text',
        text: renderWithSpill(spillRef, readOnly),
      }],
      ...decision.additionalContexts !== undefined ? { additionalContexts: decision.additionalContexts } : {},
    }
  })
}
