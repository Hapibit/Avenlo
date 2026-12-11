/**
 * Integration tests: the REAL local subprocess service plus the PACKAGED
 * ripgrep binary (`@vscode/ripgrep`), exercised through `ctx.tools.execute()`.
 * These verify the WORLD — actual files on disk are discovered and grepped,
 * hostile patterns stay inert (they are plain argv elements; there is no
 * shell layer to escape), and real `rg` stderr classifies into the
 * `SEARCH_*` vocabulary. The binary ships inside the npm dependency, so the
 * suite runs on every platform without a system `rg` install; the
 * fake-service suite (tools.spec.ts) carries the coverage gate.
 */

import { provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { TOOL_ABORTED_BEFORE_DISPATCH } from '@deepseek-ai/dsh-tools'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as ToolFsSearch from '@deepseek-ai/dsh-tool-fs-search'

const testToolSignal = new AbortController().signal

let dir: string
let ctx: Context

let callCounter = 0
function call(name: string, args: unknown, agentObj?: object) {
  return ctx.tools.execute({
    signal: testToolSignal,
    callId: ToolCallId(`it-${++callCounter}`),
    name,
    arguments: args,
    ...agentObj ? { agent: agentObj as never } : {},
  })
}

function text(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(b => b.type === 'text').map(b => b.text).join('')
}

/** The fixture workspace as a session cwd, so relative paths resolve inside `dir`. */
const agent = () => ({ session: { header: { id: 'session-int', cwd: dir } } })

describe('search tools over the real subprocess service + the packaged rg', () => {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-search-int-'))
    await mkdir(join(dir, 'src'), { recursive: true })
    await mkdir(join(dir, '.git'), { recursive: true })
    await mkdir(join(dir, 'spaced dir'), { recursive: true })
    await writeFile(join(dir, 'src', 'alpha.ts'), 'export const alpha = 1\n// TODO: refit alpha\n')
    await writeFile(join(dir, 'src', 'beta.ts'), 'export const beta = 2\n')
    await writeFile(join(dir, 'notes.md'), 'alpha appears here too\n')
    await writeFile(join(dir, '.hidden.ts'), 'export const hidden = 3\n')
    await writeFile(join(dir, '.git', 'config.ts'), 'never listed\n')
    await writeFile(join(dir, 'spaced dir', "wei'rd name.ts"), 'const inside = true\n')
    // Deterministic --sort=modified order: alpha oldest, beta newest.
    await utimes(join(dir, 'src', 'alpha.ts'), new Date(2000, 0, 1), new Date(2000, 0, 1))
    await utimes(join(dir, 'src', 'beta.ts'), new Date(2020, 0, 1), new Date(2020, 0, 1))

    ctx = new Context()

    provideWorkingDirectoryFixture(ctx)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(ToolFsSearch, { sampleOverCapGlobResults: true })
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  describe('glob', () => {
    it('discovers files by pattern, sorted by modification time, hidden included, .git excluded', async () => {
      const result = await call('glob', { pattern: '**/*.ts' }, agent())
      expect(result.isError).toBe(false)
      const paths = text(result).split('\n')
      expect(paths.indexOf(join('src', 'alpha.ts'))).toBeLessThan(paths.indexOf(join('src', 'beta.ts')))
      expect(paths).toContain('.hidden.ts')
      expect(paths).toContain(join('spaced dir', "wei'rd name.ts"))
      expect(paths).not.toContain(join('.git', 'config.ts'))
      expect(paths).not.toContain('notes.md')
    })

    it('scopes to a directory search root (path arg)', async () => {
      const result = await call('glob', { pattern: '*.ts', path: 'src' }, agent())
      expect(text(result).split('\n').sort()).toEqual([join('src', 'alpha.ts'), join('src', 'beta.ts')])
    })

    it('reports zero discoveries as No files found', async () => {
      expect(text(await call('glob', { pattern: '*.nomatch' }, agent()))).toBe('No files found')
    })

    it('excludes VCS internals even when the search root IS the VCS directory', async () => {
      // The prune glob alone never matches root-prefixed paths when rg is
      // rooted at .git; the paired contents glob keeps the exclusion airtight.
      expect(text(await call('glob', { pattern: '*', path: '.git' }, agent()))).toBe('No files found')
    })

    it('classifies an invalid glob as SEARCH_INVALID_PATTERN', async () => {
      const result = await call('glob', { pattern: '[' }, agent())
      expect(result.isError).toBe(true)
      expect(result.error).toMatchObject({ info: { name: 'SearchError', code: 'SEARCH_INVALID_PATTERN' } })
    })

    it('excludes node_modules, dist, and .dsh-build by default while keeping vendor and bin, and allows explicit target overrides', async () => {
      await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true })
      await mkdir(join(dir, 'dist'), { recursive: true })
      await mkdir(join(dir, '.dsh-build'), { recursive: true })
      await mkdir(join(dir, 'vendor'), { recursive: true })
      await mkdir(join(dir, 'bin'), { recursive: true })
      await writeFile(join(dir, 'node_modules', 'pkg', 'dep.ts'), 'export const dep = 1\n')
      await writeFile(join(dir, 'dist', 'bundle.ts'), 'export const bundle = 1\n')
      await writeFile(join(dir, '.dsh-build', 'gen.ts'), 'export const gen = 1\n')
      await writeFile(join(dir, 'vendor', 'vendored.ts'), 'export const vendored = 1\n')
      await writeFile(join(dir, 'bin', 'cli.ts'), 'export const cli = 1\n')

      const defaultResult = await call('glob', { pattern: '**/*.ts' }, agent())
      expect(defaultResult.isError).toBe(false)
      const defaultPaths = text(defaultResult).split('\n')
      expect(defaultPaths).toContain(join('src', 'alpha.ts'))
      expect(defaultPaths).toContain(join('vendor', 'vendored.ts'))
      expect(defaultPaths).toContain(join('bin', 'cli.ts'))
      expect(defaultPaths).not.toContain(join('node_modules', 'pkg', 'dep.ts'))
      expect(defaultPaths).not.toContain(join('dist', 'bundle.ts'))
      expect(defaultPaths).not.toContain(join('.dsh-build', 'gen.ts'))

      const distResult = await call('glob', { pattern: '**/*.ts', path: 'dist' }, agent())
      expect(text(distResult).split('\n')).toEqual([join('dist', 'bundle.ts')])

      const dshBuildResult = await call('glob', { pattern: '.dsh-build/**/*.ts' }, agent())
      expect(text(dshBuildResult).split('\n')).toEqual([join('.dsh-build', 'gen.ts')])

      // Traversal segments that cancel out node_modules must NOT disable its exclusion.
      await mkdir(join(dir, 'src', 'node_modules'), { recursive: true })
      await writeFile(join(dir, 'src', 'node_modules', 'leak.ts'), 'export const leak = 1\n')
      for (const args of [
        { pattern: '**/*', path: 'node_modules/../src' },
        { pattern: '**/*', path: 'src/node_modules/..' },
        { pattern: '{node_modules/../src,src}/**' },
      ]) {
        const res = await call('glob', args, agent())
        expect(res.isError).toBe(false)
        const paths = text(res).split('\n')
        expect(paths).not.toContain(join('src', 'node_modules', 'leak.ts'))
      }

      // Leading .. that still targets node_modules must allow it.
      const subDir = join(dir, 'src')
      const parentRes = await call('glob', { pattern: '**/*', path: '../node_modules' }, {
        session: { header: { id: 'session-int', cwd: subDir } },
      })
      expect(parentRes.isError).toBe(false)
      expect(text(parentRes)).toContain('dep.ts')
    })
  })

  describe('grep', () => {
    it('greps a directory tree with grouped, line-numbered output', async () => {
      const result = await call('grep', { pattern: 'alpha' }, agent())
      expect(result.isError).toBe(false)
      const output = text(result)
      expect(output).toContain('Found 3 matches')
      expect(output).toContain(`${join('src', 'alpha.ts')}\nLine 1: export const alpha = 1\nLine 2: // TODO: refit alpha`)
      expect(output).toContain('notes.md\nLine 1: alpha appears here too')
    })

    it('greps a single FILE target', async () => {
      const result = await call('grep', { pattern: 'alpha', path: 'notes.md' }, agent())
      expect(text(result)).toBe('Found 1 match\n\nnotes.md\nLine 1: alpha appears here too')
    })

    it('greps a directory target with an include filter', async () => {
      const result = await call('grep', { pattern: 'alpha', path: '.', include: '*.ts' }, agent())
      const output = text(result)
      expect(output).toContain('alpha.ts')
      expect(output).not.toContain('notes.md')
    })

    it('a hostile pattern stays inert (a plain argv element, the world untouched)', async () => {
      // There is no shell layer between the argv vector and rg, so the pattern
      // is a literal regex — but the world-untouched guarantee is the shipped
      // contract, and a future shell-wrapping change must not reintroduce it.
      // The canary name carries no path so the regex stays valid on every
      // platform (a Windows path's backslashes would be regex escapes).
      const canary = join(dir, 'pwned')
      const result = await call('grep', { pattern: '$(touch pwned)' }, agent())
      expect(result.isError).toBe(false) // exit 1: found nothing, executed nothing
      expect(text(result)).toBe('No matches found')
      expect(existsSync(canary)).toBe(false)
    })

    it('a leading-dash pattern is a pattern, not a flag', async () => {
      await writeFile(join(dir, 'dashes.txt'), 'value --flag value\n')
      const result = await call('grep', { pattern: '--flag', path: 'dashes.txt' }, agent())
      expect(text(result)).toBe('Found 1 match\n\ndashes.txt\nLine 1: value --flag value')
    })

    it('classifies a real rg regex error as SEARCH_INVALID_PATTERN', async () => {
      const result = await call('grep', { pattern: '(unclosed' })
      expect(result.isError).toBe(true)
      expect(result.error).toMatchObject({ info: { code: 'SEARCH_INVALID_PATTERN' } })
    })

    it('classifies a missing target as SEARCH_FAILED', async () => {
      const result = await call('grep', { pattern: 'x', path: 'no-such-dir' })
      expect(result.isError).toBe(true)
      expect(result.error).toMatchObject({ info: { code: 'SEARCH_FAILED' } })
    })

    it('supports files_with_matches, count, case_insensitive, fixed_strings, and context_lines against real rg', async () => {
      await writeFile(join(dir, 'context.txt'), 'line 1\nhit one\nline 3\nline 4\nline 5\nline 6\nhit two\nline 8\nliteral a.b(c)\n')

      const filesRes = await call('grep', { pattern: 'ALPHA', case_insensitive: true, output_mode: 'files_with_matches' }, agent())
      expect(filesRes.isError).toBe(false)
      const filesOut = text(filesRes)
      expect(filesOut).toContain('Found 2 files')
      expect(filesOut).toContain(join('src', 'alpha.ts'))
      expect(filesOut).toContain('notes.md')

      const countRes = await call('grep', { pattern: 'alpha', output_mode: 'count', path: join('src', 'alpha.ts') }, agent())
      expect(countRes.isError).toBe(false)
      expect(text(countRes)).toBe(`Found 2 matches across 1 file\n\n${join('src', 'alpha.ts')}: 2`)

      const fixedRes = await call('grep', { pattern: 'a.b(c)', fixed_strings: true, path: 'context.txt' }, agent())
      expect(fixedRes.isError).toBe(false)
      expect(text(fixedRes)).toBe('Found 1 match\n\ncontext.txt\nLine 9: literal a.b(c)')

      const ctxRes = await call('grep', { pattern: 'hit', context_lines: 1, path: 'context.txt' }, agent())
      expect(ctxRes.isError).toBe(false)
      expect(text(ctxRes)).toBe([
        'Found 2 matches',
        '',
        'context.txt',
        'Line 1- line 1',
        'Line 2: hit one',
        'Line 3- line 3',
        '--',
        'Line 6- line 6',
        'Line 7: hit two',
        'Line 8- line 8',
      ].join('\n'))
    })
  })

  describe('per-session cwd', () => {
    it('resolves the search in the SESSION workspace, not the process cwd', async () => {
      const sessionDir = await mkdtemp(join(tmpdir(), 'dsh-search-session-'))
      try {
        await writeFile(join(sessionDir, 'only-here.ts'), 'const sessionFile = true\n')
        const agentObj = { session: { header: { id: 'session-int', cwd: sessionDir } } }
        const globbed = await call('glob', { pattern: '*.ts' }, agentObj)
        expect(text(globbed)).toBe('only-here.ts')
        const grepped = await call('grep', { pattern: 'sessionFile' }, agentObj)
        expect(text(grepped)).toContain('only-here.ts\nLine 1: const sessionFile = true')
      } finally {
        await rm(sessionDir, { recursive: true, force: true })
      }
    })
  })

  describe('pre-dispatch cancellation and spawn failures', () => {
    it('a pre-aborted registry call is ABORTED_BEFORE_DISPATCH', async () => {
      const controller = new AbortController()
      controller.abort()
      const result = await ctx.tools.execute({
        callId: ToolCallId(`it-${++callCounter}`),
        name: 'grep',
        arguments: { pattern: 'x' },
        signal: controller.signal,
      })
      expect(result.isError).toBe(true)
      expect(result.error).toMatchObject({ info: { name: 'AbortError', code: TOOL_ABORTED_BEFORE_DISPATCH } })
    })

    it('an unusable session cwd provider rejection is SEARCH_FAILED', async () => {
      const gone = join(dir, 'deleted-session-dir')
      const result = await call('glob', { pattern: '*' }, { session: { header: { id: 'session-int', cwd: gone } } })
      expect(result.isError).toBe(true)
      expect(result.error).toMatchObject({ info: { name: 'SearchError', code: 'SEARCH_FAILED' } })
      expect(text(result)).toContain('subprocess failed before reporting an outcome')
      expect(text(result)).not.toContain('could not start')
    })
  })
})
