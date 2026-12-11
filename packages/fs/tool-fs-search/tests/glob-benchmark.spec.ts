/**
 * Empirical before-vs-after benchmark for `glob` smart default directory
 * exclusions (`GLOB_DEFAULT_DIR_EXCLUDES`) on a temporary monorepo fixture
 * containing 50 `src/` files and 2,100+ dummy files inside `node_modules/`,
 * `dist/`, and `.dsh-build/`.
 */

import { provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as ToolFsSearch from '@deepseek-ai/dsh-tool-fs-search'
import { GLOB_VCS_EXCLUDES, resolveRgPath } from '@deepseek-ai/dsh-tool-fs-search'

let fixtureDir: string
let ctx: Context

const SRC_FILE_COUNT = 50
const NODE_MODULES_FILE_COUNT = 900
const DIST_FILE_COUNT = 600
const DSH_BUILD_FILE_COUNT = 600
const TOTAL_DUMMY_FILES = NODE_MODULES_FILE_COUNT + DIST_FILE_COUNT + DSH_BUILD_FILE_COUNT

describe('glob smart exclusion empirical benchmark', () => {
  beforeAll(async () => {
    fixtureDir = await mkdtemp(join(tmpdir(), 'dsh-glob-bench-'))
    const dirs = [
      join(fixtureDir, 'src'),
      ...Array.from({ length: 18 }, (_, i) => join(fixtureDir, 'node_modules', `pkg-${i}`)),
      ...Array.from({ length: 12 }, (_, i) => join(fixtureDir, 'dist', `chunk-${i}`)),
      ...Array.from({ length: 12 }, (_, i) => join(fixtureDir, '.dsh-build', `stage-${i}`)),
    ]
    await Promise.all(dirs.map(dir => mkdir(dir, { recursive: true })))

    const writes: Promise<void>[] = []
    for (let i = 0; i < SRC_FILE_COUNT; i++) {
      writes.push(writeFile(join(fixtureDir, 'src', `mod-${i}.ts`), `export const n = ${i}\n`))
    }
    for (let i = 0; i < NODE_MODULES_FILE_COUNT; i++) {
      writes.push(writeFile(join(fixtureDir, 'node_modules', `pkg-${i % 18}`, `dep-${i}.ts`), 'export {}\n'))
    }
    for (let i = 0; i < DIST_FILE_COUNT; i++) {
      writes.push(writeFile(join(fixtureDir, 'dist', `chunk-${i % 12}`, `out-${i}.ts`), 'export {}\n'))
    }
    for (let i = 0; i < DSH_BUILD_FILE_COUNT; i++) {
      writes.push(writeFile(join(fixtureDir, '.dsh-build', `stage-${i % 12}`, `gen-${i}.ts`), 'export {}\n'))
    }
    await Promise.all(writes)

    ctx = new Context()
    provideWorkingDirectoryFixture(ctx)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(ToolFsSearch, { sampleOverCapGlobResults: true, globMaxResults: 5000 })
  }, 30_000)

  afterAll(async () => {
    await rm(fixtureDir, { recursive: true, force: true })
  })

  it('reduces candidate noise and latency compared to VCS-only exclusions while supporting explicit override', async () => {
    const rg = await resolveRgPath()
    const vcsOnlyArgv = [
      rg,
      '--no-config',
      '--files',
      '--glob=**/*.ts',
      '--sort=modified',
      '--no-ignore',
      '--hidden',
      ...GLOB_VCS_EXCLUDES.flatMap(name => [`--glob=!**/${name}`, `--glob=!**/${name}/**`]),
    ]

    const runBaseline = async () => {
      const handle = ctx.subprocess.spawn({
        argv: vcsOnlyArgv,
        cwd: fixtureDir,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 20_000_000 }, stderr: { maxBytes: 65_536 } },
        graceMs: 3_000,
      })
      const outcome = await handle.done
      expect(outcome.exitCode).toBe(0)
      const stdout = handle.collected.stdout?.readFrom(0).text ?? ''
      return stdout.split('\n').filter(line => line.length > 0).length
    }

    // Warm up filesystem cache once before timing both paths.
    await runBaseline()

    const beforeStart = performance.now()
    const beforeCount = await runBaseline()
    const beforeMs = performance.now() - beforeStart

    const agent = { session: { header: { id: 'bench-session', cwd: fixtureDir } } }
    const afterStart = performance.now()
    const afterResult = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: ToolCallId('bench-after'),
      name: 'glob',
      arguments: { pattern: '**/*.ts' },
      agent: agent as never,
    })
    const afterMs = performance.now() - afterStart
    expect(afterResult.isError).toBe(false)
    if (afterResult.isError) throw new Error('expected glob success')
    const afterValue = afterResult.value as { paths: string[] }
    const afterCount = afterValue.paths.length

    const overrideResult = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: ToolCallId('bench-override'),
      name: 'glob',
      arguments: { pattern: '**/*.ts', path: 'node_modules' },
      agent: agent as never,
    })
    expect(overrideResult.isError).toBe(false)
    if (overrideResult.isError) throw new Error('expected override glob success')
    const overrideCount = (overrideResult.value as { paths: string[] }).paths.length

    const noiseReductionPct = ((beforeCount - afterCount) / beforeCount) * 100
    const speedup = afterMs > 0 ? beforeMs / afterMs : 0
    console.info(
      `[glob-benchmark] beforeCount=${beforeCount} afterCount=${afterCount} noiseReduction=${noiseReductionPct.toFixed(2)}% `
      + `beforeMs=${beforeMs.toFixed(2)}ms afterMs=${afterMs.toFixed(2)}ms speedup=${speedup.toFixed(2)}x overrideCount=${overrideCount}`,
    )

    expect(beforeCount).toBe(SRC_FILE_COUNT + TOTAL_DUMMY_FILES)
    expect(afterCount).toBe(SRC_FILE_COUNT)
    expect(overrideCount).toBe(NODE_MODULES_FILE_COUNT)
    expect(noiseReductionPct).toBeGreaterThan(95)
  }, 30_000)
})
