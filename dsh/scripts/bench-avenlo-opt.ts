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
import { brandString } from '@deepseek-ai/dsh-brand'
import { createDetachedSession, MemorySessionDataService } from '../packages/test-support/agent-loop-testkit/src/index.ts'
import { deepFreeze } from '../packages/util/values/src/index.ts'
import { AssistantStreamAccumulator } from '../packages/llm/llm/src/assistant-stream.ts'
import { MessageId, ToolCallId } from '../packages/llm/llm/src/brand.ts'
import { createUserMessage, estimateRequestInputTokens } from '../packages/llm/llm/src/message.ts'
import type { RequestMessage, ToolSchema } from '../packages/llm/llm/src/types.ts'
import { toPiContext } from '../packages/llm/llm-pi-ai/src/context.ts'
import { bindThinkingToPrefix, type PrefixDigests } from '../packages/llm/llm-pi-ai/src/prefix-binding.ts'
import {
  selectMarathonPrefixFoldRange,
  selectProactiveFoldRange,
} from '../packages/compaction/compaction-basic/src/agent-fold.ts'
import {
  buildPreCompactionKey,
  PreCompactionCache,
} from '../packages/compaction/compaction-basic/src/precompact.ts'
import {
  extractStructuredAnchors,
  formatStructuredAnchors,
} from '../packages/compaction/compaction-basic/src/summarizer.ts'
import { BlockStatsTracker } from '../packages/compaction/compaction-tool-result-pruner/src/json-prune.ts'
import {
  getOrBuildLayer1Snapshot,
  planStaleReadReplacements,
  type CachedSurfaceLayer1Snapshot,
} from '../packages/compaction/compaction-tool-result-pruner/src/layer1-planners.ts'
import { AutoSpillManager } from '../packages/compaction/compaction-tool-result-pruner/src/spill.ts'
import type { SessionToolCallIndex } from '../packages/compaction/compaction-tool-result-pruner/src/tool-parsers.ts'
import ToolResultPruner from '../packages/compaction/compaction-tool-result-pruner/src/index.ts'
import TokenMeter from '../packages/llm/token-meter/src/index.ts'
import { SessionSeq, type Session, type SessionId } from '../packages/core/session/src/index.ts'
import SessionStore from '../packages/core/session-store/src/index.ts'
import { canonicalHeader, headerEquals } from '../packages/core/session-store/src/request-header.ts'
import type { ToolDefinition } from '../packages/core/tools/src/contracts.ts'
import { defineTool, projectToolSchema } from '../packages/core/tools/src/schema.ts'
import PersistedSessionDataService from '../packages/session/session-data-persisted/src/index.ts'
import SessionProjectionRegistry from '../packages/session/session-projection/src/index.ts'
import SystemPrompt from '../packages/core/system-prompt/src/index.ts'
import {
  PluginPackages,
  prepareProfileEntries,
  readPluginMeta,
  type ProfileContext,
} from '../packages/boot/app-boot/src/index.ts'
import { installRuntimeInterception } from '../packages/boot/app-boot/src/profile-resolution/resolver.ts'
import { benchRound4 } from './bench-avenlo-opt-r4.ts'
import { benchRound5 } from './bench-avenlo-opt-r5.ts'
import { benchRound6 } from './bench-avenlo-opt-r6.ts'
import { benchRound7 } from './bench-avenlo-opt-r7.ts'
import { benchRound8 } from './bench-avenlo-opt-r8.ts'
import { benchRound9 } from './bench-avenlo-opt-r9.ts'
import { benchRound10 } from './bench-avenlo-opt-r10.ts'

const DSH_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** Statistical summary for one measured benchmark metric. */
export interface MetricSummary {
  readonly name: string
  readonly unit: 'ms' | 'us' | 'ops/s' | 'bytes' | 'ratio' | 'lines' | 'count'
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

function makeRealToolDefinitions(count: number): ToolDefinition[] {
  const defs: ToolDefinition[] = []
  for (let i = 0; i < count; i += 1) {
    defs.push(defineTool({
      name: `avenlo_bench_tool_${String(i)}`,
      description: `Realistic benchmark tool #${String(i)} with mixed English and 中文描述用于模拟真实工具声明体积与字段结构。`,
      parameters: {
        path: { type: 'string', required: true, description: 'Workspace-relative target file path' },
        mode: { type: 'string', required: true, enum: ['read', 'inspect', 'summarize', 'verify'] },
        limit: { type: 'integer', description: 'Max item count' },
        tag: { type: 'string', description: '附加标签用于扩展真实工具 JSON Schema 字节体积' },
        locale: { type: 'string', enum: ['zh-CN', 'en-US', 'ja-JP'] },
        notes: { type: 'string', description: '附加说明信息用于扩展每个工具 JSON Schema 字节体积' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      execute: () => Promise.resolve('ok'),
    }))
  }
  return defs
}

function makeFreshUserMessage(turn: number): RequestMessage {
  return {
    role: 'user',
    content: [{
      type: 'text',
      text: `第 ${String(turn)} 轮用户请求：请核查模块 ${String(turn % 12)} 的边界不变量与性能热点，并保留全部已有测试断言。`,
    }],
  }
}

function makeSyntheticMessages(count: number): RequestMessage[] {
  const messages: RequestMessage[] = []
  for (let i = 0; i < count; i += 1) {
    if (i % 3 === 0) {
      messages.push(deepFreeze(makeFreshUserMessage(i)))
    } else if (i % 3 === 1) {
      messages.push(deepFreeze({
        role: 'assistant',
        id: MessageId(`msg_${String(i)}`),
        source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-chat' },
        content: [
          { type: 'reasoning', text: `分析第 ${String(i)} 轮上下文依赖、调用链和性能热点分布，准备调用检查工具。` },
          {
            type: 'tool-call',
            id: ToolCallId(`call_${String(i)}`),
            name: `avenlo_bench_tool_${String(i % 50)}`,
            arguments: JSON.stringify({ path: `packages/avenlo/mod-${String(i % 10)}/src/index.ts`, mode: 'inspect', limit: 50 }),
          },
        ],
      }))
    } else {
      const callId = ToolCallId(`call_${String(i - 1)}`)
      messages.push(deepFreeze({
        role: 'tool',
        id: MessageId(`msg_${String(i)}`),
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: [{
          type: 'text',
          text: `Tool output for turn ${String(i)}: scanned 24 symbols, 0 violations, latency 1.4ms. 核验通过。`.repeat(4),
        }],
      }))
    }
  }
  return messages
}

async function benchRound2(): Promise<MetricSummary[]> {
  const metrics: MetricSummary[] = []
  const toolDefs = makeRealToolDefinitions(50)
  const projectFreshTools = (): ToolSchema[] => toolDefs.map(def => projectToolSchema(def, false))
  const frozenHistory119 = makeSyntheticMessages(119)
  const systemText = 'You are Avenlo, an AI companion and engineering harness. 保持严谨实证、零幻觉与高信噪比。'.repeat(12)

  // 1. `estimateRequestInputTokens` on realistic fitOutputCap shape: fresh [...119 frozen msgs, 1 fresh msg] + fresh ToolSchema wrappers
  const runEstimateOnce = (turn: number): number => estimateRequestInputTokens({
    system: systemText,
    messages: [...frozenHistory119, makeFreshUserMessage(turn)],
    tools: projectFreshTools(),
  })
  for (let w = 0; w < 3; w += 1) runEstimateOnce(w)
  const estTimes: number[] = []
  for (let r = 0; r < 25; r += 1) {
    const t0 = performance.now()
    for (let rep = 0; rep < 10; rep += 1) runEstimateOnce(120 + rep)
    estTimes.push(performance.now() - t0)
  }
  metrics.push(summarize(
    'r2.estimate_request_50tools_120msgs_10x_ms',
    'ms',
    estTimes,
    '10x estimateRequestInputTokens on fresh [...119 frozen msgs, 1 fresh msg] + 50 fresh defineTool wrappers',
  ))

  // 2. `AssistantStreamAccumulator.push` over 5,000 realistic SSE delta chunks (incl. name-bearing tool-call-delta)
  const deltaChunks = Array.from({ length: 5000 }, (_, idx) => {
    const mod = idx % 10
    if (mod < 6) {
      return { time: 1_700_000_000_000 + idx * 5, chunk: { type: 'text-delta' as const, index: 0, text: `token_${String(idx)} ` } }
    }
    if (mod < 8) {
      return { time: 1_700_000_000_000 + idx * 5, chunk: { type: 'reasoning-delta' as const, index: 1, text: `step_${String(idx)} ` } }
    }
    if (mod === 8) {
      return {
        time: 1_700_000_000_000 + idx * 5,
        chunk: {
          type: 'tool-call-delta' as const,
          index: 2,
          id: ToolCallId('tc_stream_1'),
          name: 'avenlo_bench_tool_0',
          argumentsDelta: `{"k":${String(idx)}}`,
        },
      }
    }
    return {
      time: 1_700_000_000_000 + idx * 5,
      chunk: {
        type: 'tool-call-delta' as const,
        index: 2,
        id: ToolCallId('tc_stream_1'),
        argumentsDelta: `{"k":${String(idx)}}`,
      },
    }
  })
  for (let w = 0; w < 2; w += 1) {
    const acc = new AssistantStreamAccumulator()
    for (const item of deltaChunks) acc.push(item)
  }
  const streamTimes: number[] = []
  for (let r = 0; r < 15; r += 1) {
    const t0 = performance.now()
    const acc = new AssistantStreamAccumulator()
    for (const item of deltaChunks) acc.push(item)
    streamTimes.push(performance.now() - t0)
  }
  metrics.push(summarize(
    'r2.assistant_stream_push_5k_deltas_ms',
    'ms',
    streamTimes,
    'AssistantStreamAccumulator.push over 5,000 realistic SSE text/reasoning/tool-call (with & without name) deltas',
  ))

  // 3. `PreCompactionCache.start` + `invalidateIfSuperseded` on a real detached Session (100 msgs, unchanged contentGeneration)
  const sessCtx = new Context()
  await sessCtx.plugin(SessionStore)
  await sessCtx.plugin(MemorySessionDataService)
  try {
    const session = await createDetachedSession(sessCtx, {
      id: brandString<SessionId>('bench-r2-precompact'),
    })
    session.append('request/header', {
      reason: 'initial',
      header: {
        config: { provider: 'deepseek-official', model: 'deepseek-chat' },
        tools: projectFreshTools(),
      },
    })
    const seqs = Array.from({ length: 100 }, (_, idx) => session.append('user/message', createUserMessage({
      source: { kind: 'user' },
      content: [{
        type: 'text',
        text: `第 ${String(idx)} 轮真实会话历史消息：包含上下文检索片段、诊断输出与架构边界约束说明用于预压缩缓存基准。`.repeat(4),
      }],
    }), { surfaceOp: 'append' }).seq)
    const firstSeq = seqs[0]
    const lastSeq = seqs[seqs.length - 1]
    if (firstSeq === undefined || lastSeq === undefined) {
      throw new Error('benchRound2: expected non-empty session seqs')
    }
    const key = buildPreCompactionKey({
      session,
      start: firstSeq,
      end: lastSeq,
      shadowedSeqs: seqs,
      targetKey: 'deepseek-official/deepseek-chat',
      answeredRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
      quoteTokens: 0,
    })
    const runPrecompactOnce = (): void => {
      const cache = new PreCompactionCache({ ttlMs: 0 })
      cache.start(session, key, () => Promise.resolve({
        summary: [{ type: 'text', text: 'Compacted summary anchor text.' }],
        provider: 'deepseek-official',
        model: 'deepseek-chat',
      }))
      const invalidated = cache.invalidateIfSuperseded(
        session,
        'deepseek-official/deepseek-chat',
        { provider: 'deepseek-official', model: 'deepseek-chat' },
      )
      if (invalidated) throw new Error('benchRound2: unexpected PreCompactionCache invalidation on unchanged session')
      cache.dispose()
    }
    for (let w = 0; w < 3; w += 1) runPrecompactOnce()
    const precompactTimes: number[] = []
    for (let r = 0; r < 25; r += 1) {
      const t0 = performance.now()
      for (let rep = 0; rep < 20; rep += 1) runPrecompactOnce()
      precompactTimes.push(performance.now() - t0)
    }
    metrics.push(summarize(
      'r2.precompact_first_invalidate_20x_ms',
      'ms',
      precompactTimes,
      '20x PreCompactionCache.start + immediate invalidateIfSuperseded on real detached Session (100 msgs)',
    ))
  } finally {
    await sessCtx.fiber.dispose()
  }

  // 4. `headerEquals` asymmetric agent-loop shape: detached deep-frozen baseline vs fresh unfrozen defineTool header
  const baselineHeader = deepFreeze(canonicalHeader({
    config: { provider: 'deepseek-official', model: 'deepseek-chat', maxTokens: 8192 },
    tools: structuredClone(projectFreshTools()),
  }))
  const runHeaderCompareOnce = (): boolean => headerEquals(baselineHeader, canonicalHeader({
    config: { provider: 'deepseek-official', model: 'deepseek-chat', maxTokens: 8192 },
    tools: projectFreshTools(),
  }))
  for (let w = 0; w < 3; w += 1) {
    if (!runHeaderCompareOnce()) {
      throw new Error('benchRound2: expected asymmetric headerEquals to return true')
    }
  }
  const headerTimes: number[] = []
  for (let r = 0; r < 25; r += 1) {
    const t0 = performance.now()
    for (let rep = 0; rep < 100; rep += 1) runHeaderCompareOnce()
    headerTimes.push(performance.now() - t0)
  }
  metrics.push(summarize(
    'r2.header_equals_50tools_100x_ms',
    'ms',
    headerTimes,
    '100x asymmetric headerEquals (detached deep-frozen baseline vs fresh unfrozen 50-tool defineTool header)',
  ))

  // 5. `SystemPrompt.assemble` on 50 real defineTool definitions projected via projectToolSchema(def, false)
  const spCtx = new Context()
  await spCtx.plugin(PersistedSessionDataService)
  await spCtx.plugin(SessionProjectionRegistry)
  await spCtx.plugin(SystemPrompt)
  try {
    spCtx.systemPrompt.section({ name: 'persona', order: 1, text: systemText })
    spCtx.systemPrompt.tools(() => ({ schemas: projectFreshTools() }))
    for (let w = 0; w < 3; w += 1) await spCtx.systemPrompt.assemble()
    const spTimes: number[] = []
    for (let r = 0; r < 25; r += 1) {
      const t0 = performance.now()
      for (let rep = 0; rep < 20; rep += 1) await spCtx.systemPrompt.assemble()
      spTimes.push(performance.now() - t0)
    }
    metrics.push(summarize(
      'r2.system_prompt_assemble_50tools_20x_ms',
      'ms',
      spTimes,
      '20x SystemPrompt.assemble over 50 real defineTool() definitions via projectToolSchema(def, false)',
    ))
  } finally {
    await spCtx.fiber.dispose()
  }

  // 6. End-to-end `toPiContext` -> `bindThinkingToPrefix` on fresh [...59 frozen msgs, 1 fresh msg] + 50 fresh defineTool wrappers
  const frozenHistory59 = frozenHistory119.slice(0, 59)
  const runPiPrefixOnce = (turn: number): void => {
    const digests: PrefixDigests = new Map()
    const piContext = toPiContext(
      {
        provider: 'anthropic',
        model: 'claude-test',
        system: systemText,
        tools: projectFreshTools(),
        messages: [...frozenHistory59, makeFreshUserMessage(turn)],
      },
      undefined,
      () => {},
      false,
      digests,
    )
    bindThinkingToPrefix(piContext, 'anthropic-messages', digests, false, () => {})
  }
  for (let w = 0; w < 3; w += 1) runPiPrefixOnce(w)
  const prefixTimes: number[] = []
  for (let r = 0; r < 25; r += 1) {
    const t0 = performance.now()
    for (let rep = 0; rep < 20; rep += 1) runPiPrefixOnce(60 + rep)
    prefixTimes.push(performance.now() - t0)
  }
  metrics.push(summarize(
    'r2.prefix_binding_50tools_60msgs_20x_ms',
    'ms',
    prefixTimes,
    '20x end-to-end toPiContext -> bindThinkingToPrefix on fresh [...59 frozen msgs, 1 fresh msg] + 50 fresh defineTool wrappers',
  ))

  return metrics
}

async function buildStaleReadBenchSession(
  sessCtx: Context,
  sessionId: string,
  rangeFor: (seqInFile: number) => { readonly startLine: number; readonly lineLimit: number },
): Promise<Session> {
  const session = await createDetachedSession(sessCtx, {
    id: brandString<SessionId>(sessionId),
  })
  session.append('request/header', {
    reason: 'initial',
    header: { config: { provider: 'deepseek-official', model: 'deepseek-chat' } },
  })
  session.append('user/message', createUserMessage({
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Inspect all hot modules.' }],
  }), { surfaceOp: 'append' })
  for (let r = 0; r < 400; r += 1) {
    const fileIdx = r % 4
    const seqInFile = Math.floor(r / 4)
    const callId = ToolCallId(`sr_tc_${String(r)}`)
    const { startLine, lineLimit } = rangeFor(seqInFile)
    const lineHeader = `// file-${String(fileIdx)} lines ${String(startLine)}..${String(startLine + lineLimit - 1)}\n`
    session.append('assistant/message', {
      turn: 1,
      step: r + 1,
      stream: [],
      message: {
        role: 'assistant',
        id: MessageId(`sr_asst_${String(r)}`),
        source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-chat' },
        content: [{
          type: 'tool-call',
          id: callId,
          name: 'read_file',
          arguments: JSON.stringify({
            path: `packages/avenlo/hot/file-${String(fileIdx)}.ts`,
            offset: startLine,
            limit: lineLimit,
          }),
        }],
      },
    }, { surfaceOp: 'append' })
    session.append('tool/result', {
      turn: 1,
      step: r + 1,
      message: {
        role: 'tool',
        id: MessageId(`sr_tool_${String(r)}`),
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: [{ type: 'text', text: lineHeader.repeat(16) }],
      },
    }, { surfaceOp: 'append' })
  }
  session.append('user/message', createUserMessage({
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Proceed to next step.' }],
  }), { surfaceOp: 'append' })
  session.append('user/message', createUserMessage({
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Verify summary.' }],
  }), { surfaceOp: 'append' })
  return session
}

async function benchRound3(): Promise<MetricSummary[]> {
  const metrics: MetricSummary[] = []
  const sessCtx = new Context()
  await sessCtx.plugin(SessionStore)
  await sessCtx.plugin(MemorySessionDataService)
  await sessCtx.plugin(SessionProjectionRegistry)
  await sessCtx.plugin(TokenMeter)
  await sessCtx.plugin(ToolResultPruner, {
    spillDir: 'auto',
  })
  try {
    // 1. AgentFold span detection + proactive & marathon selection over 224 realistic events (16 subtasks)
    const foldSession = await createDetachedSession(sessCtx, {
      id: brandString<SessionId>('bench-r3-agent-fold'),
    })
    foldSession.append('request/header', {
      reason: 'initial',
      header: { config: { provider: 'deepseek-official', model: 'deepseek-chat' } },
    })
    for (let task = 0; task < 16; task += 1) {
      foldSession.append('user/message', createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: `子任务 ${String(task)}：排查模块 packages/mod-${String(task)}/src/index.ts 的性能热点与边界条件。` }],
      }), { surfaceOp: 'append' })
      for (let step = 0; step < 6; step += 1) {
        const callId = ToolCallId(`fold_tc_${String(task)}_${String(step)}`)
        foldSession.append('step/start', { turn: task + 1, step: step + 1 })
        foldSession.append('assistant/message', {
          turn: task + 1,
          step: step + 1,
          stream: [],
          message: {
            role: 'assistant',
            id: MessageId(`fold_asst_${String(task)}_${String(step)}`),
            source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-chat' },
            content: [
              { type: 'text', text: `Inspecting module ${String(task)} step ${String(step)}.` },
              {
                type: 'tool-call',
                id: callId,
                name: step % 2 === 0 ? 'read_file' : 'grep',
                arguments: JSON.stringify({ path: `packages/mod-${String(task)}/src/file-${String(step)}.ts`, offset: 1, limit: 120 }),
              },
            ],
          },
        }, { surfaceOp: 'append' })
        foldSession.append('tool/result', {
          turn: task + 1,
          step: step + 1,
          message: {
            role: 'tool',
            id: MessageId(`fold_tool_${String(task)}_${String(step)}`),
            source: { kind: 'tool', callId },
            toolCallId: callId,
            content: [{ type: 'text', text: `export function handler_${String(step)}() { return ${String(task * 10 + step)} }\n`.repeat(14) }],
          },
        }, { surfaceOp: 'append' })
        foldSession.append('step/end', { turn: task + 1, step: step + 1 })
      }
      foldSession.append('step/start', { turn: task + 1, step: 7 })
      foldSession.append('assistant/message', {
        turn: task + 1,
        step: 7,
        stream: [],
        message: {
          role: 'assistant',
          id: MessageId(`fold_done_${String(task)}`),
          source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-chat' },
          content: [{ type: 'text', text: `子任务 ${String(task)} 检查完成，已记录关键结论。` }],
        },
      }, { surfaceOp: 'append' })
      foldSession.append('step/end', { turn: task + 1, step: 7 })
    }
    const foldMeasurement = sessCtx.tokenMeter.measure(foldSession)
    const runFoldOnce = (): void => {
      const proactive = selectProactiveFoldRange(foldSession, foldMeasurement, {
        retainTokens: 1200,
        minSpanTokens: 400,
        minToolCalls: 2,
        retainRecentSubtasks: 2,
      })
      if (proactive === null) throw new Error('benchRound3: expected non-null selectProactiveFoldRange')
      selectMarathonPrefixFoldRange(foldSession, foldMeasurement, {
        retainTokens: 1200,
        minSpanTokens: 400,
        minBatches: 4,
        retainRecentSteps: 2,
      })
    }
    for (let w = 0; w < 3; w += 1) runFoldOnce()
    const foldTimes: number[] = []
    for (let r = 0; r < 25; r += 1) {
      const t0 = performance.now()
      for (let rep = 0; rep < 20; rep += 1) runFoldOnce()
      foldTimes.push(performance.now() - t0)
    }
    metrics.push(summarize(
      'r3.agent_fold_detect_select_20x_ms',
      'ms',
      foldTimes,
      '20x selectProactiveFoldRange + selectMarathonPrefixFoldRange over 224-event 16-subtask detached Session',
    ))

    // 2. Summarizer `extractStructuredAnchors` + `formatStructuredAnchors` over 300 realistic messages
    const anchorMessages: RequestMessage[] = []
    const toolNames = ['edit_file', 'bash', 'read_file'] as const
    for (let i = 0; i < 100; i += 1) {
      const callId = ToolCallId(`anc_tc_${String(i)}`)
      const file = `packages/avenlo/mod-${String(i % 12)}/src/service-${String(i % 5)}.ts`
      const toolName = toolNames[i % 3] ?? 'read_file'
      anchorMessages.push(deepFreeze({
        role: 'user',
        content: [{ type: 'text', text: `请修复 ${file} 中的边界 bug，并确保 \`runVerification_${String(i)}\` 全部通过。` }],
      }))
      anchorMessages.push(deepFreeze({
        role: 'assistant',
        id: MessageId(`anc_asst_${String(i)}`),
        source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-chat' },
        content: [
          { type: 'text', text: `Updating ${file} and running targeted tests.` },
          {
            type: 'tool-call',
            id: callId,
            name: toolName,
            arguments: JSON.stringify(
              i % 3 === 1
                ? { command: `pnpm exec vitest run ${file}` }
                : { path: file, old_string: `fn_${String(i)}`, new_string: `fn_${String(i)}_fixed` },
            ),
          },
        ],
      }))
      anchorMessages.push(deepFreeze({
        role: 'tool',
        id: MessageId(`anc_tool_${String(i)}`),
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: [{
          type: 'text',
          text: i % 10 === 0
            ? [
              `FAIL ${file}: TypeError: cannot read property 'id' of undefined`,
              `Full output saved: /tmp/avenlo-spill-${String(i)}/out-${String(i)}.txt`,
            ].join('\n')
            : `Updated ${file} cleanly. Tests passed (12/12). Full output saved: /tmp/avenlo-spill-${String(i)}/log-${String(i)}.txt`,
        }],
      }))
    }
    const runAnchorsOnce = (): string => {
      const anchors = extractStructuredAnchors(anchorMessages)
      return formatStructuredAnchors(anchors, 4000)
    }
    for (let w = 0; w < 3; w += 1) {
      const anchors = extractStructuredAnchors(anchorMessages)
      if ((anchors.spillLocators?.length ?? 0) === 0) {
        throw new Error('benchRound3: expected extracted spillLocators')
      }
      if (formatStructuredAnchors(anchors, 4000).length === 0) {
        throw new Error('benchRound3: expected non-empty formatted anchors')
      }
    }
    const anchorTimes: number[] = []
    for (let r = 0; r < 20; r += 1) {
      const t0 = performance.now()
      for (let rep = 0; rep < 10; rep += 1) runAnchorsOnce()
      anchorTimes.push(performance.now() - t0)
    }
    metrics.push(summarize(
      'r3.summarizer_extract_format_300msgs_10x_ms',
      'ms',
      anchorTimes,
      '10x extractStructuredAnchors + formatStructuredAnchors over 300 realistic tool/error/spill messages',
    ))

    // 3. Layer-1 `planStaleReadReplacements` over 400 overlapping/covered file reads across 4 files (100 reads/file)
    const staleSession = await buildStaleReadBenchSession(
      sessCtx,
      'bench-r3-stale-reads',
      seqInFile => ({
        startLine: seqInFile === 99 ? 1 : (seqInFile % 20) * 10 + 1,
        lineLimit: seqInFile === 99 ? 400 : 40,
      }),
    )
    const surfaceCache = new WeakMap<Session, CachedSurfaceLayer1Snapshot>()
    const callIndexCache = new WeakMap<Session, SessionToolCallIndex>()
    const statsTracker = new BlockStatsTracker()
    const staleSnapshot = getOrBuildLayer1Snapshot({
      session: staleSession,
      surfaceSnapshotCache: surfaceCache,
      toolCallIndexCache: callIndexCache,
      statsTracker,
    })
    const runStalePlanOnce = (): number => planStaleReadReplacements(staleSnapshot, {
      minStaleReadChars: 200,
      protectRecentUserTurns: 1,
    }).length
    for (let w = 0; w < 3; w += 1) {
      if (runStalePlanOnce() < 300) throw new Error('benchRound3: expected >= 300 superseded stale reads')
    }
    const staleTimes: number[] = []
    for (let r = 0; r < 25; r += 1) {
      const t0 = performance.now()
      for (let rep = 0; rep < 20; rep += 1) runStalePlanOnce()
      staleTimes.push(performance.now() - t0)
    }
    metrics.push(summarize(
      'r3.pruner_stale_read_400_20x_ms',
      'ms',
      staleTimes,
      '20x planStaleReadReplacements over 400 overlapping file reads across 4 files (100 reads/file)',
    ))

    // 4. Layer-1 `planStaleReadReplacements` over 400 sequential top-to-bottom disjoint 40-line reads (100/file)
    const disjointStaleSession = await buildStaleReadBenchSession(
      sessCtx,
      'bench-r3-stale-reads-disjoint',
      seqInFile => ({
        startLine: seqInFile * 40 + 1,
        lineLimit: 40,
      }),
    )
    const disjointSnapshot = getOrBuildLayer1Snapshot({
      session: disjointStaleSession,
      surfaceSnapshotCache: surfaceCache,
      toolCallIndexCache: callIndexCache,
      statsTracker,
    })
    const runDisjointStalePlanOnce = (): number => planStaleReadReplacements(disjointSnapshot, {
      minStaleReadChars: 200,
      protectRecentUserTurns: 1,
    }).length
    for (let w = 0; w < 3; w += 1) {
      if (runDisjointStalePlanOnce() !== 0) {
        throw new Error('benchRound3: expected 0 superseded stale reads for disjoint windows')
      }
    }
    const disjointStaleTimes: number[] = []
    for (let r = 0; r < 25; r += 1) {
      const t0 = performance.now()
      for (let rep = 0; rep < 20; rep += 1) runDisjointStalePlanOnce()
      disjointStaleTimes.push(performance.now() - t0)
    }
    metrics.push(summarize(
      'r3.pruner_stale_read_disjoint_400_20x_ms',
      'ms',
      disjointStaleTimes,
      '20x planStaleReadReplacements over 400 sequential top-to-bottom disjoint 40-line reads across 4 files (100 reads/file)',
    ))

    // 5. `AutoSpillManager.maybeSpillOriginalContent` over 40 x 16 KiB tool outputs (auto spillDir)
    const spillPayload = 'Line output payload with mixed ASCII & 中文日志诊断内容用于模拟真实超长工具返回。\n'.repeat(220)
    const spillBlocks = [{ type: 'text' as const, text: spillPayload }]
    const spillManager = new AutoSpillManager()
    const runSpillBatch = async (): Promise<void> => {
      const sid = `bench-r3-spill-${String(Math.random()).slice(2, 10)}`
      try {
        for (let i = 0; i < 40; i += 1) {
          const info = spillManager.maybeSpillOriginalContent({
            sessionId: sid,
            seq: SessionSeq(i + 1),
            blocks: spillBlocks,
            totalChars: spillPayload.length,
            spillDir: 'auto',
            spillMinChars: 4096,
            toolName: 'bash',
          })
          if (info === undefined) throw new Error('benchRound3: expected spill info')
        }
        await spillManager.flush(sid)
      } finally {
        spillManager.cleanupSessionSpill(sid)
      }
    }
    try {
      await runSpillBatch()
      const spillTimes: number[] = []
      for (let r = 0; r < 10; r += 1) {
        const t0 = performance.now()
        await runSpillBatch()
        spillTimes.push(performance.now() - t0)
      }
      metrics.push(summarize(
        'r3.pruner_spill_40x16kb_ms',
        'ms',
        spillTimes,
        'AutoSpillManager (default async mode, maxConcurrency=8) maybeSpillOriginalContent'
          + ' + flush() barrier over 40 x 16 KiB outputs (spillDir: auto)',
      ))
    } finally {
      spillManager.dispose()
    }
  } finally {
    await sessCtx.fiber.dispose()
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
    case 2:
      metrics = await benchRound2()
      break
    case 3:
      metrics = await benchRound3()
      break
    case 4:
      metrics = await benchRound4(summarize)
      break
    case 5:
      metrics = await benchRound5(summarize)
      break
    case 6:
      metrics = await benchRound6(summarize)
      break
    case 7:
      metrics = await benchRound7(summarize)
      break
    case 8:
      metrics = benchRound8(summarize)
      break
    case 9:
      metrics = benchRound9(summarize)
      break
    case 10:
      metrics = await benchRound10(summarize)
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
