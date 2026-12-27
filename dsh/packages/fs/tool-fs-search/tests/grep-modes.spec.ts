/**
 * Unit and real-ripgrep tests for 3-mode `grep` (`content`, `files_with_matches`, `count`),
 * `case_insensitive`, `fixed_strings`, `context_lines`, structured `ToolArgsError` validation,
 * and exit-2 partial-result (`incomplete`) preservation across all modes.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type {
  SubprocessCollectedOutputs,
  SubprocessHandle,
  SubprocessOutcome,
  SubprocessOutputRead,
  SubprocessOutputReader,
  SubprocessSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import { type SpillLocator, SpillStore } from '@deepseek-ai/dsh-spill'
import type { SaveTextSpill, SpillRef } from '@deepseek-ai/dsh-spill'
import * as ToolFsSearch from '@deepseek-ai/dsh-tool-fs-search'
import {
  buildGrepCommand,
  parseGrepArgs,
  parseGrepCounts,
  parseGrepFiles,
  parseGrepMatches,
  presentGrepResult,
} from '../src/grep.ts'
import { SearchError, retainGrepMatches } from '../src/search-core.ts'
import type { GrepMatch } from '../src/search-core.ts'

const testToolSignal = new AbortController().signal
const PARTIAL_NOTE = '(Incomplete result: ripgrep reported an error for part of this search, so some results are missing.)'

interface ScriptedRun {
  outcome: SubprocessOutcome
  stdout: string
  stderr: string
}

class FakeReader implements SubprocessOutputReader {
  constructor(private readonly text: string) {}
  readFrom(_fromByte: number): SubprocessOutputRead {
    return { text: this.text, nextOffset: 0, lossy: false }
  }
}

class FakeHandle implements SubprocessHandle {
  readonly control = undefined
  readonly stdin = undefined
  readonly stdout = undefined
  readonly stderr = undefined
  readonly collected: SubprocessCollectedOutputs
  readonly done: Promise<SubprocessOutcome>

  constructor(scripted: ScriptedRun) {
    this.collected = {
      stdout: new FakeReader(scripted.stdout),
      stderr: new FakeReader(scripted.stderr),
    }
    this.done = Promise.resolve(scripted.outcome)
  }

  terminate(): void {}
  waitForExit(): Promise<boolean> { return Promise.resolve(true) }
}

class FakeSubprocess extends SubprocessRuntime {
  spawns: SubprocessSpawnSpec[] = []
  handler: (spec: SubprocessSpawnSpec) => ScriptedRun = () => ({
    outcome: { exitCode: 0, signal: null },
    stdout: '',
    stderr: '',
  })

  async terminalEnvironment() { return { platform: 'posix' as const } }
  override async resolveExecutable(command: string): Promise<string> { return command }
  override spawnTerminal(): Promise<never> { throw new Error('unused') }
  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    this.spawns.push(spec)
    return new FakeHandle(this.handler(spec))
  }
}

class FakeSpill extends SpillStore {
  saves: SaveTextSpill[] = []
  override saveText(input: SaveTextSpill): Promise<SpillRef> {
    this.saves.push(input)
    return Promise.resolve({
      locator: brandString<SpillLocator>(`/spill/${input.suggestedName}`),
      bytes: Buffer.byteLength(input.content, 'utf8'),
      retrievalHint: 'Read via spill locator.',
    })
  }
}

function matchLine(path: string, lineNumber: number, lineText: string): string {
  return JSON.stringify({
    type: 'match',
    data: { path: { text: path }, lines: { text: lineText }, line_number: lineNumber, absolute_offset: 0, submatches: [] },
  })
}

function contextLine(path: string, lineNumber: number, lineText: string): string {
  return JSON.stringify({
    type: 'context',
    data: { path: { text: path }, lines: { text: lineText }, line_number: lineNumber, absolute_offset: 0, submatches: [] },
  })
}

async function setupFake(options: { grepMaxMatches?: number; spill?: boolean } = {}) {
  const ctx = new Context()
  provideWorkingDirectoryFixture(ctx)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(FakeSubprocess)
  if (options.spill === true) await ctx.plugin(FakeSpill)
  await ctx.plugin(ToolFsSearch, {
    sampleOverCapGlobResults: true,
    ...options.grepMaxMatches !== undefined ? { grepMaxMatches: options.grepMaxMatches } : {},
  })
  return {
    ctx,
    subprocess: ctx.subprocess as FakeSubprocess,
    spill: options.spill === true ? ctx.get('spillStore') as FakeSpill : undefined,
  }
}

const agent = (cwd: string) => ({ session: { header: { id: 'session-modes', cwd } } })
let seq = 0
function callGrep(ctx: Context, args: Record<string, unknown>, cwd = '/w') {
  return executeToolFixture(ctx, {
    signal: testToolSignal,
    callId: brandString<ToolCallId>(`grep-mode-${++seq}`),
    name: 'grep',
    arguments: args,
    agent: agent(cwd) as never,
  })
}

function textOf(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(b => b.type === 'text').map(b => b.text).join('')
}

describe('grep 3-mode argument parsing and command construction', () => {
  it('builds argv for content, files_with_matches, count, case_insensitive, fixed_strings, and context_lines', () => {
    expect(buildGrepCommand({ pattern: 'foo', output_mode: 'content', context_lines: 2, case_insensitive: true, fixed_strings: true }))
      .toEqual(['--json', '--context=2', '--ignore-case', '--fixed-strings', '--regexp=foo'])
    expect(buildGrepCommand({ pattern: 'foo', output_mode: 'files_with_matches', case_insensitive: true, include: '*.ts', path: 'src' }))
      .toEqual(['--files-with-matches', '--null', '--ignore-case', '--regexp=foo', '--glob=*.ts', '--', 'src'])
    expect(buildGrepCommand({ pattern: 'a.b', output_mode: 'count', fixed_strings: true }))
      .toEqual(['--count', '--with-filename', '--fixed-strings', '--regexp=a.b'])
  })

  it('throws ToolArgsError on invalid context_lines and mode combinations', () => {
    expect(() => parseGrepArgs({ pattern: 'x', context_lines: -1 })).toThrow(ToolArgsError)
    expect(() => parseGrepArgs({ pattern: 'x', context_lines: 21 })).toThrow(ToolArgsError)
    expect(() => parseGrepArgs({ pattern: 'x', context_lines: 1.5 })).toThrow(ToolArgsError)
    expect(() => parseGrepArgs({ pattern: 'x', output_mode: 'files_with_matches', context_lines: 1 })).toThrow(ToolArgsError)
    expect(() => parseGrepArgs({ pattern: 'x', output_mode: 'count', context_lines: 2 })).toThrow(ToolArgsError)
    expect(() => parseGrepArgs({ pattern: 'x', output_mode: 'bogus' as 'content' })).toThrow(ToolArgsError)
    expect(parseGrepArgs({ pattern: 'x', output_mode: 'count', context_lines: 0 })).toEqual({
      pattern: 'x',
      output_mode: 'count',
      context_lines: 0,
    })
  })

  it('surfaces ToolArgsError through the tool registry without spawning ripgrep', async () => {
    const { ctx, subprocess } = await setupFake()
    const badContext = await callGrep(ctx, { pattern: 'x', output_mode: 'files_with_matches', context_lines: 2 })
    expect(badContext.isError).toBe(true)
    expect(badContext.error?.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    expect(textOf(badContext)).toContain('context_lines is only supported when output_mode is "content"')

    const outOfRange = await callGrep(ctx, { pattern: 'x', context_lines: 25 })
    expect(outOfRange.isError).toBe(true)
    expect(outOfRange.error?.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    expect(subprocess.spawns).toHaveLength(0)
    await ctx.fiber.dispose()
  })

  it('parses NUL-delimited files and Windows drive-letter count lines', () => {
    expect(parseGrepFiles('a.ts\0sub/b.ts\0')).toEqual(['a.ts', 'sub/b.ts'])
    expect(parseGrepCounts('C:\\repo\\a.ts:12\r\nsrc/b.ts:3\n')).toEqual([
      { path: 'C:\\repo\\a.ts', count: 12 },
      { path: 'src/b.ts', count: 3 },
    ])
    expect(() => parseGrepCounts('missing-colon\n')).toThrow(/malformed ripgrep output/)
    expect(() => parseGrepCounts('a.ts:notanumber\n')).toThrow(/non-numeric count/)
  })
})

describe('grep 3-mode execution, retention, spilling, and exit-2 incomplete handling', () => {
  it('supports files_with_matches including spilling, presentationMeta, and exit-2 partial results', async () => {
    const { ctx, subprocess, spill } = await setupFake({ grepMaxMatches: 2, spill: true })
    subprocess.handler = () => ({
      outcome: { exitCode: 2, signal: null },
      stdout: 'a.ts\0b.ts\0c.ts\0',
      stderr: 'rg: ./locked: Permission denied (os error 13)',
    })

    const result = await callGrep(ctx, { pattern: 'needle', output_mode: 'files_with_matches' })
    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('expected partial files_with_matches success')
    expect(result.value).toEqual({
      files: ['a.ts', 'b.ts', 'c.ts'],
      incomplete: 'rg: ./locked: Permission denied (os error 13)',
    })
    const output = textOf(result)
    expect(output).toContain('Found 2 of 3 files\n\na.ts\nb.ts')
    expect(output).toContain('Full grep result stored at: /spill/grep-results.txt')
    expect(output).toContain('rg: ./locked: Permission denied (os error 13)')
    expect(output.endsWith(PARTIAL_NOTE)).toBe(true)
    expect(spill?.saves[0]?.content).toBe('Found 3 files\n\na.ts\nb.ts\nc.ts')
    expect(presentGrepResult({ pattern: 'needle', output_mode: 'files_with_matches' }, result)).toEqual({
      card: 'search',
      shape: 'paths',
      paths: ['a.ts', 'b.ts'],
      truncated: true,
      total: 3,
    })

    // Exit 2 with 0 matched files remains a fatal SEARCH_FAILED error.
    subprocess.handler = () => ({
      outcome: { exitCode: 2, signal: null },
      stdout: '',
      stderr: 'rg: ./missing: No such file or directory',
    })
    const failed = await callGrep(ctx, { pattern: 'needle', output_mode: 'files_with_matches', path: 'missing' })
    expect(failed.isError).toBe(true)
    expect(failed.error?.info).toEqual({ name: 'SearchError', code: 'SEARCH_FAILED' })
    await ctx.fiber.dispose()
  })

  it('supports count mode including spilling, presentationMeta, and exit-2 partial results', async () => {
    const { ctx, subprocess, spill } = await setupFake({ grepMaxMatches: 1, spill: true })
    subprocess.handler = () => ({
      outcome: { exitCode: 2, signal: null },
      stdout: 'a.ts:4\nb.ts:2\n',
      stderr: 'rg: ./locked: Permission denied',
    })

    const result = await callGrep(ctx, { pattern: 'needle', output_mode: 'count' })
    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('expected partial count success')
    expect(result.value).toEqual({
      counts: [{ path: 'a.ts', count: 4 }, { path: 'b.ts', count: 2 }],
      incomplete: 'rg: ./locked: Permission denied',
    })
    const output = textOf(result)
    expect(output).toContain('Found 4 of 6 matches across 1 of 2 files\n\na.ts: 4')
    expect(output).toContain('Full grep result stored at: /spill/grep-results.txt')
    expect(output.endsWith(PARTIAL_NOTE)).toBe(true)
    expect(spill?.saves[0]?.content).toBe('Found 6 matches across 2 files\n\na.ts: 4\nb.ts: 2')
    expect(presentGrepResult({ pattern: 'needle', output_mode: 'count' }, result)).toEqual({
      card: 'search',
      shape: 'paths',
      paths: ['a.ts: 4'],
      truncated: true,
      total: 2,
    })
    await ctx.fiber.dispose()
  })

  it('renders context_lines with Line N- prefix, hunk separators, and preserves context without counting toward maxMatches', async () => {
    const { ctx, subprocess } = await setupFake({ grepMaxMatches: 1 })
    subprocess.handler = () => ({
      outcome: { exitCode: 0, signal: null },
      stdout: [
        contextLine('a.ts', 1, 'before first'),
        matchLine('a.ts', 2, 'hit one'),
        contextLine('a.ts', 3, 'after first'),
        contextLine('a.ts', 9, 'before second'),
        matchLine('a.ts', 10, 'hit two'),
        contextLine('a.ts', 11, 'after second'),
        '',
      ].join('\n'),
      stderr: '',
    })

    const result = await callGrep(ctx, { pattern: 'hit', context_lines: 1 })
    expect(result.isError).toBe(false)
    const output = textOf(result)
    expect(output).toContain('Found 1 of 2 matches')
    expect(output).toContain('Line 1- before first\nLine 2: hit one\nLine 3- after first')
    expect(output).not.toContain('hit two')
    expect(output).not.toContain('before second')
    await ctx.fiber.dispose()
  })

  it('runs real ripgrep with case_insensitive, fixed_strings, context_lines, files_with_matches, and count', async (context) => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-grep-modes-'))
    context.onTestFinished(() => rm(dir, { recursive: true, force: true }))
    await writeFile(join(dir, 'one.ts'), 'line 1\nconst regex = foo.bar(1)\nline 3\nline 4\nline 5\nFOO.BAR(2)\nline 7\n')
    await writeFile(join(dir, 'two.ts'), 'const literal = fooXbar\n')

    const ctx = new Context()
    context.onTestFinished(() => ctx.fiber.dispose())
    provideWorkingDirectoryFixture(ctx)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(LocalSubprocess)
    await ctx.plugin(ToolFsSearch, { sampleOverCapGlobResults: true })

    // fixed_strings + case_insensitive matches both foo.bar and FOO.BAR in one.ts, NOT fooXbar in two.ts.
    const filesRes = await callGrep(ctx, {
      pattern: 'foo.bar',
      output_mode: 'files_with_matches',
      fixed_strings: true,
      case_insensitive: true,
    }, dir)
    expect(filesRes.isError).toBe(false)
    if (filesRes.isError) throw new Error('expected files_with_matches success')
    expect(filesRes.value).toEqual({ files: ['one.ts'] })

    const countRes = await callGrep(ctx, {
      pattern: 'foo.bar',
      output_mode: 'count',
      fixed_strings: true,
      case_insensitive: true,
    }, dir)
    expect(countRes.isError).toBe(false)
    if (countRes.isError) throw new Error('expected count success')
    expect(countRes.value).toEqual({ counts: [{ path: 'one.ts', count: 2 }] })

    const contextRes = await callGrep(ctx, {
      pattern: 'foo.bar',
      output_mode: 'content',
      fixed_strings: true,
      case_insensitive: true,
      context_lines: 1,
    }, dir)
    expect(contextRes.isError).toBe(false)
    const contextText = textOf(contextRes)
    expect(contextText).toContain('Line 1- line 1\nLine 2: const regex = foo.bar(1)\nLine 3- line 3\n--\nLine 5- line 5\nLine 6: FOO.BAR(2)\nLine 7- line 7')
  })

  it('keeps render, presentationMeta, and spill consistent across cached retention with context_lines', async () => {
    const { ctx, subprocess, spill } = await setupFake({ grepMaxMatches: 1, spill: true })
    subprocess.handler = () => ({
      outcome: { exitCode: 0, signal: null },
      stdout: [
        contextLine('a.ts', 1, 'before one\r\n'),
        matchLine('a.ts', 2, 'hit one\r\n'),
        contextLine('a.ts', 3, 'after one\r\n'),
        contextLine('a.ts', 4, 'too far after one\r\n'),
        contextLine('b.ts', 9, 'before two\n'),
        matchLine('b.ts', 10, 'hit two\n'),
        contextLine('b.ts', 11, 'after two\n'),
      ].join('\n'),
      stderr: '',
    })

    const result = await callGrep(ctx, { pattern: 'hit', context_lines: 1 })
    expect(result.isError).toBe(false)
    const output = textOf(result)
    expect(output).toContain('Found 1 of 2 matches')
    expect(output).toContain('Line 1- before one\nLine 2: hit one\nLine 3- after one')
    expect(output).not.toContain('too far after one')
    expect(output).not.toContain('hit two')
    expect(output).toContain('Full grep result stored at: /spill/grep-results.txt')
    expect(spill?.saves[0]?.content).toContain('hit two')
    expect(presentGrepResult({ pattern: 'hit', context_lines: 1 }, result)).toEqual({
      card: 'search',
      shape: 'matches',
      files: [{
        path: 'a.ts',
        matches: [
          { lineNumber: 1, line: 'before one' },
          { lineNumber: 2, line: 'hit one' },
          { lineNumber: 3, line: 'after one' },
        ],
      }],
      truncated: true,
      total: 2,
    })
    await ctx.fiber.dispose()
  })
})

describe('parseGrepMatches and retainGrepMatches context parity', () => {
  it('parses CRLF, LF, bare CR, missing trailing newline, blank lines, and non-UTF-8 bytes identically', () => {
    const raw = [
      '',
      JSON.stringify({ type: 'begin', data: { path: { text: 'a.ts' } } }),
      matchLine('a.ts', 1, 'lf line\n'),
      '',
      matchLine('a.ts', 2, 'crlf line\r\n'),
      matchLine('a.ts', 3, 'bare cr\r'),
      matchLine('a.ts', 4, 'double newline\r\n\r\n'),
      matchLine('a.ts', 5, 'no terminator'),
      contextLine('a.ts', 6, 'ctx crlf\r\n'),
      JSON.stringify({ type: 'match', data: { path: { text: 'bin.dat' }, lines: { bytes: 'AAEC' }, line_number: 7 } }),
      JSON.stringify({ type: 'summary', data: {} }),
    ].join('\n')

    expect(parseGrepMatches(raw, false)).toEqual([
      { path: 'a.ts', lineNumber: 1, line: 'lf line' },
      { path: 'a.ts', lineNumber: 2, line: 'crlf line' },
      { path: 'a.ts', lineNumber: 3, line: 'bare cr\r' },
      { path: 'a.ts', lineNumber: 4, line: 'double newline\r\n' },
      { path: 'a.ts', lineNumber: 5, line: 'no terminator' },
      { path: 'bin.dat', lineNumber: 7, line: '(line is not valid UTF-8)' },
    ])

    expect(parseGrepMatches(`${matchLine('a.ts', 1, 'ok\r\n')}\r\n${contextLine('a.ts', 2, 'ctx\n')}`, true)).toEqual([
      { path: 'a.ts', lineNumber: 1, line: 'ok' },
      { path: 'a.ts', lineNumber: 2, line: 'ctx', isContext: true },
    ])
    expect(parseGrepMatches('')).toEqual([])
    expect(parseGrepMatches('\n\n')).toEqual([])
  })

  it('throws SearchError SEARCH_FAILED on malformed JSON records regardless of trailing newline', () => {
    for (const bad of [
      'not-json',
      `${matchLine('a.ts', 1, 'ok\n')}\n{broken`,
      `${matchLine('a.ts', 1, 'ok\n')}\n42\n`,
      JSON.stringify({ type: 'match', data: { path: { text: 'a.ts' }, lines: {}, line_number: 1 } }),
      '\r\n',
    ]) {
      let caught: unknown
      try {
        parseGrepMatches(bad, true)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(SearchError)
      expect((caught as SearchError).code).toBe('SEARCH_FAILED')
    }
  })

  it('retains context strictly around retained matches when seen > maxMatches with contextLines', () => {
    const matches: GrepMatch[] = [
      { path: 'a.ts', lineNumber: 1, line: 'far-before', isContext: true },
      { path: 'a.ts', lineNumber: 2, line: 'near-before', isContext: true },
      { path: 'a.ts', lineNumber: 3, line: 'match-1' },
      { path: 'a.ts', lineNumber: 4, line: 'after-1', isContext: true },
      { path: 'a.ts', lineNumber: 5, line: 'gap-mid-1', isContext: true },
      { path: 'a.ts', lineNumber: 6, line: 'gap-mid-2', isContext: true },
      { path: 'a.ts', lineNumber: 7, line: 'before-2', isContext: true },
      { path: 'a.ts', lineNumber: 8, line: 'match-2' },
      { path: 'a.ts', lineNumber: 9, line: 'after-2', isContext: true },
      { path: 'a.ts', lineNumber: 10, line: 'too-far-after-2', isContext: true },
      { path: 'b.ts', lineNumber: 10, line: 'other-file-ctx', isContext: true },
      { path: 'b.ts', lineNumber: 11, line: 'dropped-match-3' },
      { path: 'b.ts', lineNumber: 12, line: 'dropped-after-3', isContext: true },
    ]

    const bounded = retainGrepMatches(matches, 2, 2000, 1)
    expect(bounded).toEqual({
      items: [
        { path: 'a.ts', lineNumber: 2, line: 'near-before', isContext: true },
        { path: 'a.ts', lineNumber: 3, line: 'match-1' },
        { path: 'a.ts', lineNumber: 4, line: 'after-1', isContext: true },
        { path: 'a.ts', lineNumber: 7, line: 'before-2', isContext: true },
        { path: 'a.ts', lineNumber: 8, line: 'match-2' },
        { path: 'a.ts', lineNumber: 9, line: 'after-2', isContext: true },
      ],
      truncated: true,
      seen: 3,
      kept: 2,
      omitted: { kind: 'exact', count: 1 },
    })

    // Without contextLines radius, contiguous context runs in the same file stay attached,
    // while context in another file or after a dropped match stays excluded.
    const unbounded = retainGrepMatches(matches, 2, 2000)
    expect(unbounded.items.map(item => `${item.path}:${item.lineNumber}`)).toEqual([
      'a.ts:1', 'a.ts:2', 'a.ts:3', 'a.ts:4', 'a.ts:5', 'a.ts:6', 'a.ts:7', 'a.ts:8', 'a.ts:9', 'a.ts:10',
    ])
    expect(unbounded.truncated).toBe(true)
    expect(unbounded.seen).toBe(3)
    expect(unbounded.kept).toBe(2)
    expect(unbounded.omitted).toEqual({ kind: 'exact', count: 1 })

    // seen <= maxMatches keeps every match and context line.
    const allKept = retainGrepMatches(matches, 3, 2000, 1)
    expect(allKept.truncated).toBe(false)
    expect(allKept.seen).toBe(3)
    expect(allKept.kept).toBe(3)
    expect(allKept.omitted).toEqual({ kind: 'none' })
    expect(allKept.items).toHaveLength(matches.length)

    // maxMatches === 0 drops all matches and context cleanly.
    const zeroKept = retainGrepMatches(matches, 0, 2000, 1)
    expect(zeroKept).toEqual({
      items: [],
      truncated: true,
      seen: 3,
      kept: 0,
      omitted: { kind: 'exact', count: 3 },
    })
  })
})
