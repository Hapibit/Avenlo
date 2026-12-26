/**
 * Unified same-baseline benchmark harness for Phase B (Opt Round 1 -> Opt Round 10).
 *
 * Emits deterministic, machine-readable JSON summaries with median, p95, mean, and sample counts
 * so every optimization round proves real wins (`Explain the Number`) and reverts any non-win.
 *
 * Usage:
 *   pnpm exec tsx scripts/bench-avenlo-opt.ts --round=1 --phase=before [--out=<path>]
 *   pnpm exec tsx scripts/bench-avenlo-opt.ts --round=1 --phase=after --compare=<before-json> [--out=<path>]
 *
 * @module scripts/bench-avenlo-opt
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import {
  PluginPackages,
  prepareProfileEntries,
  readPluginMeta,
  type ProfileContext,
} from '../packages/boot/app-boot/src/index.ts'
import { installRuntimeInterception } from '../packages/boot/app-boot/src/profile-resolution/resolver.ts'

const DSH_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** Statistical summary for one measured benchmark metric. */
export interface MetricSummary {
  readonly name: string
  readonly unit: 'ms' | 'us' | 'ops/s' | 'bytes' | 'ratio'
  readonly samples: number
  readonly median: number
  readonly p95: number
  readonly mean: number
  readonly min: number
  readonly max: number
  readonly note?: string
}

/** Machine-readable benchmark report for one round and phase. */
export interface OptBenchReport {
  readonly round: number
  readonly phase: 'before' | 'after'
  readonly timestamp: string
  readonly nodeVersion: string
  readonly platform: NodeJS.Platform
  readonly arch: string
  readonly metrics: readonly MetricSummary[]
}

/** Per-metric comparison between a `before` baseline and an `after` measurement. */
export interface MetricDelta {
  readonly name: string
  readonly unit: MetricSummary['unit']
  readonly before: number
  readonly after: number
  readonly speedup: number
  readonly deltaPct: number
}

function isMetricSummary(value: unknown): value is MetricSummary {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.name === 'string'
    && typeof record.unit === 'string'
    && typeof record.samples === 'number'
    && typeof record.median === 'number'
    && typeof record.p95 === 'number'
    && typeof record.mean === 'number'
    && typeof record.min === 'number'
    && typeof record.max === 'number'
}

function isOptBenchReport(value: unknown): value is OptBenchReport {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.round === 'number'
    && (record.phase === 'before' || record.phase === 'after')
    && Array.isArray(record.metrics)
    && record.metrics.every(isMetricSummary)
}

function computeMetricDelta(beforeMetric: MetricSummary, afterMetric: MetricSummary): MetricDelta {
  const before = beforeMetric.median
  const after = afterMetric.median
  const higherIsBetter = afterMetric.unit === 'ops/s' || afterMetric.unit === 'ratio'
  let speedup = 0
  if (higherIsBetter) {
    if (before > 0) speedup = after / before
    else if (after === 0) speedup = 1
  } else if (after > 0) {
    speedup = before / after
  } else if (before === 0) {
    speedup = 1
  }
  const deltaPct = before === 0 ? 0 : ((after - before) / before) * 100
  return {
    name: afterMetric.name,
    unit: afterMetric.unit,
    before: Number(before.toFixed(3)),
    after: Number(after.toFixed(3)),
    speedup: Number(speedup.toFixed(3)),
    deltaPct: Number(deltaPct.toFixed(2)),
  }
}

function compareReports(beforeReport: OptBenchReport, afterReport: OptBenchReport): MetricDelta[] {
  const beforeByName = new Map(beforeReport.metrics.map(metric => [metric.name, metric]))
  const deltas: MetricDelta[] = []
  for (const afterMetric of afterReport.metrics) {
    const beforeMetric = beforeByName.get(afterMetric.name)
    if (beforeMetric !== undefined) {
      deltas.push(computeMetricDelta(beforeMetric, afterMetric))
    }
  }
  return deltas
}

function formatComparisonStderr(
  beforePath: string,
  beforeReport: OptBenchReport,
  afterReport: OptBenchReport,
  deltas: readonly MetricDelta[],
): string {
  const lines: string[] = [
    `\n# Opt Round ${String(afterReport.round)} Comparison (${beforeReport.phase} -> ${afterReport.phase})`,
    `# Baseline: ${beforePath}`,
    '',
    '| Metric | Unit | Before (median) | After (median) | Speedup | Delta (%) |',
    '| :--- | :--- | ---: | ---: | ---: | ---: |',
  ]
  for (const delta of deltas) {
    const sign = delta.deltaPct > 0 ? '+' : ''
    lines.push(
      `| \`${delta.name}\` | ${delta.unit} | ${delta.before.toFixed(3)} | ${delta.after.toFixed(3)} | ${delta.speedup.toFixed(3)}x | ${sign}${delta.deltaPct.toFixed(2)}% |`,
    )
  }
  lines.push('')
  lines.push(JSON.stringify({ round: afterReport.round, compare: beforePath, deltas }))
  lines.push('')
  return lines.join('\n')
}

function summarize(
  name: string,
  unit: MetricSummary['unit'],
  values: readonly number[],
  note?: string,
): MetricSummary {
  const sorted = [...values].sort((a, b) => a - b)
  const n = sorted.length
  const mid = Math.floor(n / 2)
  const median = n % 2 === 1 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
  const p95Idx = Math.min(n - 1, Math.max(0, Math.ceil(n * 0.95) - 1))
  const mean = sorted.reduce((acc, v) => acc + v, 0) / Math.max(1, n)
  return {
    name,
    unit,
    samples: n,
    median: Number(median.toFixed(3)),
    p95: Number((sorted[p95Idx] ?? 0).toFixed(3)),
    mean: Number(mean.toFixed(3)),
    min: Number((sorted[0] ?? 0).toFixed(3)),
    max: Number((sorted[n - 1] ?? 0).toFixed(3)),
    ...(note === undefined ? {} : { note }),
  }
}

function measureSpawnMs(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  runs: number,
  warmup = 1,
): number[] {
  for (let w = 0; w < warmup; w += 1) {
    const res = spawnSync(process.execPath, args, {
      cwd: DSH_ROOT,
      env,
      stdio: 'pipe',
      windowsHide: true,
    })
    if (res.status !== 0) {
      throw new Error(`warmup spawn failed (${String(res.status)}): ${res.stderr.toString('utf8')}`)
    }
  }
  const times: number[] = []
  for (let i = 0; i < runs; i += 1) {
    const start = performance.now()
    const res = spawnSync(process.execPath, args, {
      cwd: DSH_ROOT,
      env,
      stdio: 'pipe',
      windowsHide: true,
    })
    const elapsed = performance.now() - start
    if (res.status !== 0) {
      throw new Error(`spawn failed (${String(res.status)}): ${res.stderr.toString('utf8')}`)
    }
    times.push(elapsed)
  }
  return times
}

async function benchRound1(): Promise<MetricSummary[]> {
  const metrics: MetricSummary[] = []
  const cliBuilt = join(DSH_ROOT, 'apps', 'cli', 'lib', 'bin.js')

  // 1. CLI cold-start (`node apps/cli/lib/bin.js --version`) — measures lazy app-boot import win
  const envClean: NodeJS.ProcessEnv = { ...process.env }
  delete envClean.NODE_COMPILE_CACHE
  const cliColdTimes = measureSpawnMs([cliBuilt, '--version'], envClean, 7, 1)
  metrics.push(summarize('r1.cli_version_cold_ms', 'ms', cliColdTimes, 'apps/cli/lib/bin.js --version (lazy app-boot import)'))

  // 2. CLI --dump-default-config (`node apps/cli/lib/bin.js --profile web --dump-default-config`)
  const benchHome = mkdtempSync(join(tmpdir(), 'avenlo-opt-r1-home-'))
  try {
    const envDump: NodeJS.ProcessEnv = { ...envClean, DSH_HOME: benchHome }
    const dumpTimes = measureSpawnMs(
      [cliBuilt, '--profile', 'web', '--dump-default-config'],
      envDump,
      5,
      1,
    )
    metrics.push(summarize('r1.cli_dump_config_nocache_ms', 'ms', dumpTimes, 'apps/cli/lib/bin.js --profile web --dump-default-config'))
  } finally {
    rmSync(benchHome, { recursive: true, force: true })
  }

  // 3. `prepareProfileEntries` repeated manifest/realpath preflight across 120 realistic entries
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'avenlo-opt-r1-boot-'))
  try {
    const profileDir = join(fixtureRoot, 'profiles', 'bench')
    mkdirSync(profileDir, { recursive: true })
    const pkgPaths: string[] = []
    for (let p = 0; p < 12; p += 1) {
      const dir = join(fixtureRoot, 'node_modules', '@bench', `pkg-${String(p)}`)
      mkdirSync(join(dir, 'locale'), { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({
        name: `@bench/pkg-${String(p)}`,
        version: '1.0.0',
        exports: {
          '.': './index.js',
          './package.json': './package.json',
          './locale/*.json': './locale/*.json',
        },
        dsh: { minVersion: '0.1.0' },
      }))
      writeFileSync(join(dir, 'index.js'), 'export const name = "bench"\n')
      writeFileSync(join(dir, 'locale', 'en.json'), JSON.stringify({ meta: { title: `Bench ${String(p)}`, description: 'Bench plugin' } }))
      writeFileSync(join(dir, 'locale', 'zh.json'), JSON.stringify({ meta: { title: `基准 ${String(p)}`, description: '基准插件' } }))
      pkgPaths.push(join(dir, 'index.js'))
    }
    const entries: EntryOptions[] = []
    for (let i = 0; i < 120; i += 1) {
      entries.push({
        id: `row-${String(i)}`,
        name: pathToFileURL(pkgPaths[i % pkgPaths.length] ?? '').href,
      })
    }
    const profileContext: ProfileContext = {
      name: 'bench',
      dir: profileDir,
      patchPath: join(profileDir, 'cordis.patch.yml'),
      installAnchor: join(fixtureRoot, 'package.json'),
      cwd: fixtureRoot,
      home: fixtureRoot,
      startedBundles: [],
      overlayPaths: [],
      telemetryDisabledEnv: undefined,
    }
    const ctx = new Context()
    ctx.provide('profileContext', profileContext)
    const parentURL = pathToFileURL(join(fixtureRoot, 'cordis.yml')).href

    for (let w = 0; w < 3; w += 1) prepareProfileEntries(ctx, entries, parentURL)
    const preflightTimes: number[] = []
    for (let r = 0; r < 25; r += 1) {
      const t0 = performance.now()
      prepareProfileEntries(ctx, entries, parentURL)
      preflightTimes.push(performance.now() - t0)
    }
    metrics.push(summarize('r1.app_boot_preflight_120rows_ms', 'ms', preflightTimes, 'prepareProfileEntries over 120 file-URL rows sharing 12 packages'))

    // 4. `PluginPackages.metaOf` generation-cached metadata lookups (40x over 8 workspace packages)
    //    compared against the direct stateless `readPluginMeta` baseline (`r1.app_boot_read_plugin_meta_40x_ms`)
    const metaTargets = [
      { name: '@deepseek-ai/dsh-avenlo-memory', dir: join(DSH_ROOT, 'packages', 'avenlo', 'memory') },
      { name: '@deepseek-ai/dsh-avenlo-companion', dir: join(DSH_ROOT, 'packages', 'avenlo', 'companion') },
      { name: '@deepseek-ai/dsh-avenlo-graph', dir: join(DSH_ROOT, 'packages', 'avenlo', 'graph') },
      { name: '@deepseek-ai/dsh-avenlo-explain', dir: join(DSH_ROOT, 'packages', 'avenlo', 'explain') },
      { name: '@deepseek-ai/dsh-avenlo-pet', dir: join(DSH_ROOT, 'packages', 'avenlo', 'pet') },
      { name: '@deepseek-ai/dsh-avenlo-voice', dir: join(DSH_ROOT, 'packages', 'avenlo', 'voice') },
      { name: '@deepseek-ai/dsh-avenlo-observation', dir: join(DSH_ROOT, 'packages', 'avenlo', 'observation') },
      { name: '@deepseek-ai/dsh-avenlo-qq', dir: join(DSH_ROOT, 'packages', 'avenlo', 'qq') },
    ]
    const webAppUrl = pathToFileURL(join(DSH_ROOT, 'packages', 'bundle', 'web-app', 'package.json')).href
    for (const target of metaTargets) readPluginMeta(target.name, webAppUrl)
    const directMetaTimes: number[] = []
    for (let r = 0; r < 25; r += 1) {
      const t0 = performance.now()
      for (let rep = 0; rep < 5; rep += 1) {
        for (const target of metaTargets) readPluginMeta(target.name, webAppUrl)
      }
      directMetaTimes.push(performance.now() - t0)
    }
    metrics.push(summarize('r1.app_boot_read_plugin_meta_direct_40x_ms', 'ms', directMetaTimes, 'direct stateless readPluginMeta (40x over 8 Avenlo packages, live uncached reference)'))

    const pkgCtx = new Context()
    const metaProfileUrl = pathToFileURL(join(profileDir, 'entry.mjs')).href
    await pkgCtx.plugin(PluginPackages, {
      resolution: {
        profilesDir: join(fixtureRoot, 'profiles'),
        profileDir,
        entries: metaTargets.map(target => ({
          name: target.name,
          packageDir: target.dir,
          declarer: join(DSH_ROOT, 'packages', 'bundle', 'web-app', 'package.json'),
          version: '0.4.0-alpha.1',
          scope: 'installation' as const,
        })),
        linkedRoots: [],
        localPackageNames: [],
        bundlePlugins: [],
      },
    })
    try {
      for (const target of metaTargets) pkgCtx.pluginPackages.metaOf(target.name, metaProfileUrl)
      const serviceMetaTimes: number[] = []
      for (let r = 0; r < 25; r += 1) {
        const t0 = performance.now()
        for (let rep = 0; rep < 5; rep += 1) {
          for (const target of metaTargets) pkgCtx.pluginPackages.metaOf(target.name, metaProfileUrl)
        }
        serviceMetaTimes.push(performance.now() - t0)
      }
      metrics.push(summarize('r1.app_boot_read_plugin_meta_40x_ms', 'ms', serviceMetaTimes, '40x PluginPackages.metaOf calls over 8 Avenlo packages (generation-cached)'))
    } finally {
      await pkgCtx.fiber.dispose()
    }

    // 5. `installRuntimeInterception` compile + 200 `packageDir` lookups + dispose (warmed repeat in-isolate installs)
    const resEntries = Array.from({ length: 60 }, (_, idx) => {
      const dir = join(fixtureRoot, 'node_modules', '@bench', `pkg-${String(idx % 12)}`)
      return {
        name: `@bench/mapped-${String(idx)}`,
        packageDir: dir,
        declarer: join(fixtureRoot, 'package.json'),
        version: '1.0.0',
        scope: idx < 30 ? 'installation' as const : 'profile' as const,
      }
    })
    const linkedRoot = join(fixtureRoot, 'linked-root')
    mkdirSync(linkedRoot, { recursive: true })
    const resolution = {
      profilesDir: join(fixtureRoot, 'profiles'),
      profileDir,
      entries: resEntries,
      linkedRoots: [{ name: '@bench/linked', realPath: linkedRoot }],
      localPackageNames: [],
      bundlePlugins: [],
    }
    const importerUrl = pathToFileURL(join(profileDir, 'entry.js')).href
    // Explicit warmup run before timed samples
    const warmInterception = installRuntimeInterception(resolution)
    try {
      for (let q = 0; q < 200; q += 1) {
        warmInterception.packageDir(`@bench/mapped-${String(q % 60)}`, importerUrl)
      }
    } finally {
      warmInterception.dispose()
    }
    const resolverTimes: number[] = []
    for (let r = 0; r < 20; r += 1) {
      const t0 = performance.now()
      const interception = installRuntimeInterception(resolution)
      try {
        for (let q = 0; q < 200; q += 1) {
          interception.packageDir(`@bench/mapped-${String(q % 60)}`, importerUrl)
        }
      } finally {
        interception.dispose()
      }
      resolverTimes.push(performance.now() - t0)
    }
    metrics.push(summarize('r1.app_boot_resolver_compile_lookup_ms', 'ms', resolverTimes, 'warmed repeat in-isolate installRuntimeInterception + 200 packageDir lookups + dispose'))
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
  return metrics
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      round: { type: 'string' },
      phase: { type: 'string', default: 'before' },
      out: { type: 'string' },
      compare: { type: 'string' },
    },
  })
  const round = Number.parseInt(values.round ?? '1', 10)
  const phase = values.phase === 'after' ? 'after' : 'before'
  let metrics: MetricSummary[]
  switch (round) {
    case 1:
      metrics = await benchRound1()
      break
    default:
      throw new Error(`bench-avenlo-opt: round ${String(round)} is not wired yet`)
  }
  const report: OptBenchReport = {
    round,
    phase,
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    metrics,
  }
  const json = `${JSON.stringify(report, null, 2)}\n`
  if (typeof values.out === 'string' && values.out.length > 0) {
    mkdirSync(dirname(resolve(values.out)), { recursive: true })
    writeFileSync(resolve(values.out), json, 'utf8')
  }
  if (typeof values.compare === 'string' && values.compare.length > 0) {
    const comparePath = resolve(values.compare)
    const parsed: unknown = JSON.parse(readFileSync(comparePath, 'utf8'))
    if (!isOptBenchReport(parsed)) {
      throw new Error(`bench-avenlo-opt: invalid baseline report JSON at ${comparePath}`)
    }
    const deltas = compareReports(parsed, report)
    process.stderr.write(formatComparisonStderr(comparePath, parsed, report, deltas))
  }
  process.stdout.write(json)
}

await main()
