/**
 * 24-task Offline Trace Regression & Static Turn-1 Overhead Eval Harness for Avenlo
 * (Meta-Harness style structured scorecard + raw JSONL traces, zero external API keys required).
 *
 * Exercises real production modules across all 6 SOTA upgrade domains:
 *   1. Tool Deferral & Turn-1 Schema Tax (`avenlo/explain/src/tool-deferral.ts`)
 *   2. Memory Bi-Temporal 2-Hop Conflict & Procedural SkillBank (`avenlo/memory`)
 *   3. Knowledge Native TOC Outline, BM25F Section Map & Citation Span Check (`avenlo/knowledge`)
 *   4. Practice Anti-Ghostwriting & 4-Tier Pedagogy Closed Loop (`avenlo/practice`)
 *   5. Desktop GUI Hybrid UIA Semantic Control & Post-Action Verification (`avenlo/observation`)
 *   6. Compaction Observation Masking, Explain Sanitizer & Graph Patching (`compaction`/`explain`/`graph`)
 *
 * Run directly:
 *   `pnpm exec tsx scripts/eval-avenlo-harness.ts`
 *   `pnpm exec tsx scripts/eval-avenlo-harness.ts --out .dsh-build/avenlo-eval`
 *
 * @module scripts/eval-avenlo-harness
 */

import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Group from '@deepseek-ai/cordis-plugin-group'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresetRegistry, { type PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { createMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import FsSandbox from '@deepseek-ai/dsh-fs-sandbox'
import SandboxLocal from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import SubprocessLocal from '@deepseek-ai/dsh-subprocess-local'
import PwshSandbox from '@deepseek-ai/dsh-pwsh-sandbox'
import BashSandbox from '@deepseek-ai/dsh-bash-sandbox'
import JobsLocal from '@deepseek-ai/dsh-jobs-local'
import ScheduleService from '@deepseek-ai/dsh-schedule'
import GoalService from '@deepseek-ai/dsh-goal'
import SkillService from '@deepseek-ai/dsh-skill'
import SubagentRegistry from '@deepseek-ai/dsh-subagent'
import SubagentModelSelectionSettings from '@deepseek-ai/dsh-tool-subagent/model-selection-settings'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import WebService from '@deepseek-ai/dsh-web'
import * as WebSearchDeepseek from '@deepseek-ai/dsh-web-search-deepseek'
import * as WebFetchHttp from '@deepseek-ai/dsh-web-fetch-http'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import Commands from '@deepseek-ai/dsh-commands'
import UserApproval from '@deepseek-ai/dsh-user-approval'
import * as ShellEnv from '@deepseek-ai/dsh-shell-env'
import PtcRuntimeNode from '@deepseek-ai/dsh-ptc-runtime-node'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import StorageService from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import * as ToolWorkingDirectory from '@deepseek-ai/dsh-tool-working-directory'
import * as AvenloCompanion from '../packages/avenlo/companion/src/index.ts'
import { classifyStepComplexity } from '../packages/avenlo/companion/src/adaptive-routing.ts'
import * as explainPlugin from '../packages/avenlo/explain/src/index.ts'
import AvenloToolDeferralService, {
  AVENLO_TOOLS_SEARCH_NAME,
  DEFAULT_EAGER_AVENLO_TOOLS,
  DEFAULT_EAGER_INHERITED_TOOLS,
  searchDeferredTools,
  type AvenloToolDeferralConfig,
  type ToolDeferralSavingsReport,
} from '../packages/avenlo/explain/src/tool-deferral.ts'
import { prepareExplainWidgetMeta } from '../packages/avenlo/explain/src/sanitize.ts'
import * as AvenloGraph from '../packages/avenlo/graph/src/index.ts'
import { applyGraphPatch } from '../packages/avenlo/graph/src/patch.ts'
import * as AvenloKnowledge from '../packages/avenlo/knowledge/src/raglite.ts'
import {
  buildPdfPageSectionMap,
  detectVisualDensePdfPage,
  extractDocumentOutline,
} from '../packages/avenlo/knowledge/src/parsers.ts'
import { verifyCitationSpans } from '../packages/avenlo/knowledge/src/raglite/citations.ts'
import * as AvenloMemory from '../packages/avenlo/memory/src/index.ts'
import { memoryId } from '../packages/avenlo/memory/src/durable.ts'
import { distillProceduralSkill } from '../packages/avenlo/memory/src/experience.ts'
import { closeRuntimeDb, isRecordValidAtTime, MemoryRuntimeDb } from '../packages/avenlo/memory/src/runtime-db.ts'
import {
  computeMemRlProceduralMultiplier,
  rerankProceduralCandidatesWithQValue,
} from '../packages/avenlo/memory/src/store-recall.ts'
import { MemoryStore } from '../packages/avenlo/memory/src/store.ts'
import type { MemoryRecord } from '../packages/avenlo/memory/src/types.ts'
import * as AvenloObservation from '../packages/avenlo/observation/src/index.ts'
import { computeLumaMadScore, WATCH_THUMB_BYTES } from '../packages/avenlo/observation/src/ambient-sense.ts'
import { mapImageCoordsToScreen, parsePowerShellUiTreeJson } from '../packages/avenlo/observation/src/backend.ts'
import { parseObservationAction } from '../packages/avenlo/observation/src/tools.ts'
import * as AvenloPet from '../packages/avenlo/pet/src/index.ts'
import * as AvenloPractice from '../packages/avenlo/practice/src/index.ts'
import {
  buildTransferCheckEvent,
  diagnoseLearnerBlocker,
  PEDAGOGY_ANTI_GHOSTWRITING_RULE,
  resolveNextHintStep,
} from '../packages/avenlo/practice/src/pedagogy.ts'
import { validateProtectedFileEdit } from '../packages/avenlo/practice/src/slots.ts'
import {
  resolveCompactSpec,
  resolveConfig as resolveCompactionConfig,
  resolveTargetPolicy,
} from '../packages/compaction/compaction-basic/src/config.ts'
import {
  codePointLength,
  resolveAgedPruneOptions,
  resolveConfig,
  utf16IndexForCodePointOffset,
} from '../packages/compaction/compaction-tool-result-pruner/src/config.ts'
import ToolResultPruner from '../packages/compaction/compaction-tool-result-pruner/src/index.ts'
import { Session } from '@deepseek-ai/dsh-session'

/** Logical domain group for one Golden Eval Task. */
export type EvalDomain =
  | 'tool-deferral'
  | 'memory-sota'
  | 'knowledge-sota'
  | 'pedagogy-practice'
  | 'observation-uia'
  | 'harness-safety'

/** Result trace recorded for one deterministic Golden Eval Task. */
export interface EvalTaskResult {
  readonly id: string
  readonly domain: EvalDomain
  readonly title: string
  readonly passed: boolean
  readonly durationMs: number
  readonly detail: string
  readonly error?: string
}

/** Preset identifiers measured against real booted Cordis preset registries. */
export type RealMountedPresetId = 'standard' | 'super-agent' | 'ptc' | 'cordis' | 'minimal'

/** Exact mounted Turn-1 schema measurement for one real booted preset. */
export interface RealPresetMountedOverhead {
  readonly preset: RealMountedPresetId
  readonly fullToolNames: readonly string[]
  readonly turn1ToolNames: readonly string[]
  readonly deferredToolNames: readonly string[]
  readonly savings: ToolDeferralSavingsReport
}

/** Real mounted `ctx.tools.schemas(agent)` measurements across all 5 shipped presets. */
export interface RealMountedToolOverheadReport {
  readonly standard: RealPresetMountedOverhead
  readonly 'super-agent': RealPresetMountedOverhead
  readonly ptc: RealPresetMountedOverhead
  readonly cordis: RealPresetMountedOverhead
  readonly minimal: RealPresetMountedOverhead
}

/** Lightweight real-path verification telemetry for R1 (compaction), R3 (routing), and R4 (lazy presets). */
export interface RealRuntimeChecksSummary {
  readonly r1Compaction1MCeilings: {
    readonly progressiveMaskTokens: number
    readonly thresholdTokens: number
    readonly retainTokens: number
  }
  readonly r3AdaptiveRouting: {
    readonly lightTier: string
    readonly heavyTier: string
    readonly heavyEscalateToMax: boolean
  }
  readonly r4LazyPresetActivation: {
    readonly lazyActivation: boolean
    readonly eagerPresets: readonly string[]
    readonly listedPresetIds: readonly string[]
    readonly activeCompositionsAfterDeclare: readonly string[]
    readonly activeCompositionsAfterList: readonly string[]
    readonly standardStatusAfterDeclare: 'active' | 'declared'
    readonly superAgentStatusAfterDeclare: 'active' | 'declared'
    readonly standardActiveAfterMount: boolean
  }
}

/** Complete scorecard emitted by {@link runAvenloOfflineEval}. */
export interface AvenloOfflineEvalReport {
  readonly generatedAt: string
  readonly totalTasks: number
  readonly passedTasks: number
  readonly failedTasks: number
  readonly passRatePercent: number
  readonly totalDurationMs: number
  readonly llmCallCount: number
  readonly overheadSavings: ToolDeferralSavingsReport
  readonly presetOverheads: RealMountedToolOverheadReport
  readonly realRuntimeChecks: RealRuntimeChecksSummary
  readonly byDomain: Readonly<Record<EvalDomain, { readonly passed: number; readonly total: number }>>
  readonly tasks: readonly EvalTaskResult[]
}

const DEFAULT_DSH_ROOT = resolve(import.meta.dirname, '..')

class EvalMockAdapter extends LlmAdapter {
  callCount = 0
  readonly requests: GenerateOptions[] = []

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.callCount += 1
    this.requests.push(options)
    await Promise.resolve()
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

interface EvalTaskDefinition {
  readonly id: string
  readonly domain: EvalDomain
  readonly title: string
  readonly run: () => Promise<string> | string
}

function assertCondition(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function requireDefined<T>(value: T | undefined, message: string): T {
  if (value === undefined) throw new Error(message)
  return value
}

function jsonSchemaBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

type ShippedPresetId = 'standard' | 'super-agent' | 'ptc' | 'cordis' | 'minimal'

function readPresetConfigFromPatch(dshRoot: string, presetName: ShippedPresetId): PresetDefinition {
  const patchPath = join(dshRoot, `packages/bundle/web-app/presets/${presetName}.patch.yml`)
  const patches = loadOverlayPatches(`preset-${presetName}`, patchPath)
  const row = patches.flatMap(pt => pt.insert ?? []).find(r => r.id === `preset-${presetName}`)
  if (row === undefined) {
    throw new Error(`Missing preset-${presetName} row in ${patchPath}`)
  }
  return row.config as PresetDefinition
}

function readWebAppPresetRegistryConfig(dshRoot: string): {
  readonly defaultId: string
  readonly lazyActivation: boolean
  readonly eagerPresets: readonly string[]
} {
  const patchPath = join(dshRoot, 'packages/bundle/web-app/cordis.patch.yml')
  const patches = loadOverlayPatches('web-app', patchPath)
  const row = patches.flatMap(pt => pt.insert ?? []).find(r => r.id === 'agent-preset-registry')
  if (row === undefined || typeof row.config !== 'object' || row.config === null) {
    throw new Error(`Missing agent-preset-registry row in ${patchPath}`)
  }
  const rawDefault: unknown = Reflect.get(row.config, 'default')
  const rawLazy: unknown = Reflect.get(row.config, 'lazyActivation')
  const rawEager: unknown = Reflect.get(row.config, 'eagerPresets')
  if (typeof rawDefault !== 'string' || typeof rawLazy !== 'boolean' || !Array.isArray(rawEager)) {
    throw new Error(`Invalid agent-preset-registry config in ${patchPath}`)
  }
  return {
    defaultId: rawDefault,
    lazyActivation: rawLazy,
    eagerPresets: rawEager.filter((v): v is string => typeof v === 'string'),
  }
}

async function runWithRealPresetRuntime<T>(
  options: {
    readonly dshRoot?: string
    readonly deferralConfig: AvenloToolDeferralConfig
    readonly presets?: readonly ShippedPresetId[]
    readonly registryConfig?: {
      readonly defaultId?: string
      readonly lazyActivation?: boolean
      readonly eagerPresets?: readonly string[]
    }
    readonly sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access'
    readonly telemetry?: { llmCallCount: number }
  },
  fn: (runtime: {
    readonly ctx: Context
    readonly dshRoot: string
    readonly tempHome: string
    readonly adapter: EvalMockAdapter
  }) => Promise<T>,
): Promise<T> {
  const dshRoot = options.dshRoot ?? DEFAULT_DSH_ROOT
  const presets = options.presets ?? ['standard', 'super-agent']
  const tempHome = await mkdtemp(join(tmpdir(), 'dsh-eval-preset-'))
  const prevHome = process.env['DSH_HOME']
  process.env['DSH_HOME'] = tempHome
  const ctx = new Context()
  const adapter = new EvalMockAdapter()

  try {
    ctx.baseUrl = pathToFileURL(join(dshRoot, 'packages/bundle/web-app/package.json')).href
    await ctx.plugin(Loader)
    ctx.loader.internal = undefined
    ctx.loader.builtins.group = Group
    await mountAgentLoopTestDependencies(ctx, {
      workingDirectory: false,
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    ctx.llm.registerAdapter(['mock'], adapter)
    const provideFn: unknown = Reflect.get(ctx, 'provide')
    if (typeof provideFn === 'function') {
      Reflect.apply(provideFn, ctx, ['cordisInspect', {
        list: () => [],
        query: () => Promise.resolve([]),
      }])
    }
    await ctx.plugin(PluginState)
    await ctx.plugin(StorageService)
    await ctx.plugin(StorageJson, { root: join(tempHome, 'storages') })
    await ctx.plugin(StorageDomain, { backend: 'json' })
    await ctx.plugin(JsonlSessionPersistence, { root: join(tempHome, 'sessions') })
    if (typeof provideFn === 'function') {
      Reflect.apply(provideFn, ctx, ['sessionController', {
        create: () => { throw new Error('unused in eval') },
        resolveAgent: () => { throw new Error('unused in eval') },
      }])
    }
    const subprocessSpillDir = join(tempHome, 'subprocess-spill')
    await mkdir(subprocessSpillDir, { recursive: true })
    await ctx.plugin(SubprocessLocal)
    const subprocessRuntime = ctx.get('subprocess')
    if (subprocessRuntime instanceof SubprocessLocal) {
      subprocessRuntime.internals.spillDir = subprocessSpillDir
    }
    await ctx.plugin(SandboxLocal)
    await ctx.plugin(SandboxPolicy, {
      mode: options.sandboxMode ?? 'workspace-write',
      workspaceRoot: tempHome,
    })
    await ctx.plugin(FsSandbox)
    await ctx.plugin(WorkingDirectory)
    if (process.platform === 'win32') await ctx.plugin(PwshSandbox)
    else await ctx.plugin(BashSandbox)
    await ctx.plugin(UserApproval, { policy: 'ask' })
    await ctx.plugin(ShellEnv)
    await ctx.plugin(JobsLocal)
    await ctx.plugin(Commands)
    await ctx.plugin(ScheduleService)
    await ctx.plugin(GoalService)
    await ctx.plugin(SkillService)
    await ctx.plugin(SubagentRegistry)
    await ctx.plugin(SubagentModelSelectionSettings)
    await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
    await ctx.plugin(SubagentFork, { providerName: 'fork' })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(WebService, { searchProvider: 'deepseek-official', fetchProvider: 'http' })
    await ctx.plugin(WebSearchDeepseek, { apiKeyEnv: 'DEEPSEEK_API_KEY' })
    await ctx.plugin(WebFetchHttp)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(PtcRuntimeNode)
    await ctx.plugin(ToolWorkingDirectory)

    await ctx.plugin(AvenloToolDeferralService, options.deferralConfig)
    await ctx.plugin(AvenloMemory, { recallStrategy: 'model-first' })
    await ctx.plugin(AvenloKnowledge)
    await ctx.plugin(AvenloGraph)
    await ctx.plugin(AvenloCompanion)
    await ctx.plugin(AvenloPet, { autoProvisionBuiltin: true })
    await ctx.plugin(AvenloObservation, { enableControl: false })
    await ctx.plugin(explainPlugin)
    await ctx.plugin(AvenloPractice)

    await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AgentPresetRegistry, {
      default: options.registryConfig?.defaultId ?? 'standard',
      ...(options.registryConfig?.lazyActivation === undefined
        ? {}
        : { lazyActivation: options.registryConfig.lazyActivation }),
      ...(options.registryConfig?.eagerPresets === undefined
        ? {}
        : { eagerPresets: [...options.registryConfig.eagerPresets] }),
    })

    for (const presetName of presets) {
      await ctx.agentPresets.register(readPresetConfigFromPatch(dshRoot, presetName))
    }

    return await fn({ ctx, dshRoot, tempHome, adapter })
  } finally {
    if (options.telemetry !== undefined) {
      options.telemetry.llmCallCount += adapter.callCount
    }
    await ctx.fiber.dispose()
    if (prevHome === undefined) delete process.env['DSH_HOME']
    else process.env['DSH_HOME'] = prevHome
    if (resolve(tempHome).startsWith(resolve(tmpdir()) + sep + 'dsh-eval-preset-')) {
      await rm(tempHome, { recursive: true, force: true })
    }
  }
}

const SHIPPED_PRESETS: readonly ShippedPresetId[] = ['standard', 'super-agent', 'ptc', 'cordis', 'minimal']

/**
 * Boot all 5 shipped preset registries (`standard`, `super-agent`, `ptc`, `cordis`, `minimal`)
 * + Avenlo host plugins in isolated temporary storage and measure live `ctx.tools.schemas(agent)`
 * with deferral disabled vs enabled.
 */
export async function measureRealMountedToolOverhead(
  options: { readonly dshRoot?: string; readonly telemetry?: { llmCallCount: number } } = {},
): Promise<RealMountedToolOverheadReport> {
  const dshRoot = options.dshRoot ?? DEFAULT_DSH_ROOT
  const presets: readonly RealMountedPresetId[] = SHIPPED_PRESETS

  const fullByPreset = await runWithRealPresetRuntime(
    { dshRoot, deferralConfig: { enabled: false }, presets, ...(options.telemetry === undefined ? {} : { telemetry: options.telemetry }) },
    async ({ ctx }) => {
      const captured = new Map<RealMountedPresetId, { readonly names: readonly string[]; readonly bytes: number }>()
      for (const presetName of presets) {
        const handle = await ctx.agents.create({
          sessionId: SessionId(`eval-full-${presetName}`),
          agentOptions: { provider: 'mock', model: 'mock' },
          meta: { cwd: dshRoot },
          setup: async (agentCtx) => {
            await ctx.agentPresets.mount(agentCtx, presetName)
          },
        })
        try {
          const schemas = ctx.tools.schemas(handle.agent)
          const names = schemas.map(s => s.name).sort()
          const bytes = schemas.reduce((acc, s) => acc + jsonSchemaBytes(s), 0)
          captured.set(presetName, { names, bytes })
        } finally {
          await handle.dispose()
        }
      }
      return captured
    },
  )

  const deferredByPreset = await runWithRealPresetRuntime(
    { dshRoot, deferralConfig: { enabled: true }, presets, ...(options.telemetry === undefined ? {} : { telemetry: options.telemetry }) },
    async ({ ctx }) => {
      const captured = new Map<RealMountedPresetId, { readonly names: readonly string[]; readonly bytes: number }>()
      for (const presetName of presets) {
        const handle = await ctx.agents.create({
          sessionId: SessionId(`eval-deferred-${presetName}`),
          agentOptions: { provider: 'mock', model: 'mock' },
          meta: { cwd: dshRoot },
          setup: async (agentCtx) => {
            await ctx.agentPresets.mount(agentCtx, presetName)
          },
        })
        try {
          const schemas = ctx.tools.schemas(handle.agent)
          const names = schemas.map(s => s.name).sort()
          const bytes = schemas.reduce((acc, s) => acc + jsonSchemaBytes(s), 0)
          captured.set(presetName, { names, bytes })
        } finally {
          await handle.dispose()
        }
      }
      return captured
    },
  )

  const buildPresetReport = (preset: RealMountedPresetId): RealPresetMountedOverhead => {
    const full = requireDefined(fullByPreset.get(preset), `missing full schema measurement for ${preset}`)
    const turn1 = requireDefined(deferredByPreset.get(preset), `missing deferred schema measurement for ${preset}`)
    const turn1Set = new Set(turn1.names)
    const deferredToolNames = full.names.filter(name => !turn1Set.has(name))
    const savedBytes = Math.max(0, full.bytes - turn1.bytes)
    const savedPercent = full.bytes > 0 ? Number(((savedBytes / full.bytes) * 100).toFixed(1)) : 0
    return {
      preset,
      fullToolNames: full.names,
      turn1ToolNames: turn1.names,
      deferredToolNames,
      savings: {
        totalTools: full.names.length,
        eagerTools: full.names.length - deferredToolNames.length,
        deferredTools: deferredToolNames.length,
        fullSchemaBytes: full.bytes,
        deferredTurn1SchemaBytes: turn1.bytes,
        savedBytes,
        savedPercent,
        estimatedFullTokens: Math.ceil(full.bytes / 3.5),
        estimatedDeferredTurn1Tokens: Math.ceil(turn1.bytes / 3.5),
      },
    }
  }

  return {
    standard: buildPresetReport('standard'),
    'super-agent': buildPresetReport('super-agent'),
    ptc: buildPresetReport('ptc'),
    cordis: buildPresetReport('cordis'),
    minimal: buildPresetReport('minimal'),
  }
}

async function collectRealRuntimeChecks(
  dshRoot: string,
  telemetry: { llmCallCount: number },
): Promise<RealRuntimeChecksSummary> {
  const standardPreset = readPresetConfigFromPatch(dshRoot, 'standard')
  const compactionEntry = standardPreset.plugins.find(p => p.id === 'compaction')
  const nestedPlugins: readonly unknown[] = Array.isArray(compactionEntry?.config) ? compactionEntry.config : []
  const basicRow = nestedPlugins.find(
    (item): item is { readonly id?: unknown; readonly config?: unknown } =>
      typeof item === 'object' && item !== null && Reflect.get(item, 'id') === 'compaction-basic',
  )
  const rawBasicConfig: unknown = basicRow?.config
  const resolvedConfig = resolveCompactionConfig(
    typeof rawBasicConfig === 'object' && rawBasicConfig !== null && !Array.isArray(rawBasicConfig)
      ? rawBasicConfig
      : {},
  )
  const qwenPolicy = resolveTargetPolicy(resolvedConfig, { provider: 'aliyun-bailian', model: 'qwen-plus' })
  const qwenSpec = resolveCompactSpec(qwenPolicy, 1_000_000, qwenPolicy.maxTokens)

  const light = classifyStepComplexity({
    userText: '早安，今天天气不错',
    step: 1,
    turnToolNames: [],
    turnErrorCount: 0,
    lastStepToolNames: [],
    lastStepHadError: false,
    distinctWriteTargets: 0,
  })
  const heavy = classifyStepComplexity({
    userText: '帮我深度排查这个并发 race condition 架构缺陷并重构',
    step: 3,
    turnToolNames: ['edit', 'bash'],
    turnErrorCount: 2,
    lastStepToolNames: ['bash'],
    lastStepHadError: true,
    distinctWriteTargets: 3,
  })

  const registryConfig = readWebAppPresetRegistryConfig(dshRoot)
  const r4LazyPresetActivation = await runWithRealPresetRuntime(
    {
      dshRoot,
      deferralConfig: { enabled: true },
      presets: ['standard', 'ptc', 'cordis', 'minimal', 'super-agent'],
      registryConfig,
      telemetry,
    },
    async ({ ctx }) => {
      const activeCompositionsAfterDeclare = ctx.agentPresets.inspectCompositions().map(c => c.id)
      const listedPresetIds = (await ctx.agentPresets.list()).map(p => p.id)
      const activeCompositionsAfterList = ctx.agentPresets.inspectCompositions().map(c => c.id)

      const handle = await ctx.agents.create({
        sessionId: SessionId('eval-r4-lazy-mount'),
        agentOptions: { provider: 'mock', model: 'mock' },
        meta: { cwd: dshRoot },
        setup: async (agentCtx) => {
          await ctx.agentPresets.mount(agentCtx, 'standard')
        },
      })
      let activeAfterMount: string[] = []
      try {
        activeAfterMount = ctx.agentPresets.inspectCompositions().map(c => c.id)
      } finally {
        await handle.dispose()
      }

      return {
        lazyActivation: registryConfig.lazyActivation,
        eagerPresets: [...registryConfig.eagerPresets],
        listedPresetIds,
        activeCompositionsAfterDeclare,
        activeCompositionsAfterList,
        standardStatusAfterDeclare: activeCompositionsAfterDeclare.includes('standard') ? ('active' as const) : ('declared' as const),
        superAgentStatusAfterDeclare: activeCompositionsAfterDeclare.includes('super-agent') ? ('active' as const) : ('declared' as const),
        standardActiveAfterMount: activeAfterMount.includes('standard'),
      }
    },
  )

  return {
    r1Compaction1MCeilings: {
      progressiveMaskTokens: qwenSpec.progressiveMaskTokens,
      thresholdTokens: qwenSpec.thresholdTokens,
      retainTokens: qwenSpec.retainTokens,
    },
    r3AdaptiveRouting: {
      lightTier: light.tier,
      heavyTier: heavy.tier,
      heavyEscalateToMax: heavy.escalateToMax,
    },
    r4LazyPresetActivation,
  }
}

function makeMemoryRecord(
  id: string,
  text: string,
  extra: Partial<MemoryRecord> = {},
): MemoryRecord {
  const brandedId = memoryId(id)
  const createdAt = extra.createdAt ?? '2026-10-01T00:00:00.000Z'
  return {
    id: brandedId,
    factId: extra.factId ?? brandedId,
    category: extra.category ?? 'user_fact',
    text,
    scope: extra.scope ?? { kind: 'workspace', workspaceId: WorkspaceId('ws-eval') },
    source: { sessionId: SessionId('sess-eval'), seqs: [1], detail: 'eval', nature: 'reported' },
    createdAt,
    lastUsedAt: extra.lastUsedAt ?? createdAt,
    useCount: extra.useCount ?? 0,
    status: extra.status ?? 'active',
    approvedBy: 'direct',
    domain: extra.domain ?? 'project',
    ...extra,
  }
}

function createEvalTasks(
  presetOverheads: RealMountedToolOverheadReport,
  dshRoot: string,
  telemetry: { llmCallCount: number },
): readonly EvalTaskDefinition[] {
  const shellTool = process.platform === 'win32' ? 'pwsh' : 'bash'
  return [
    // ── Domain 1: Tool Deferral & Turn-1 Schema Tax (T01-T04) ──
    {
      id: 'T01',
      domain: 'tool-deferral',
      title: 'All 5 shipped presets cut Turn-1 schema bytes and preserve mode-specific eager entrypoints',
      run: () => {
        for (const preset of ['standard', 'super-agent', 'cordis'] as const) {
          const entry = presetOverheads[preset]
          assertCondition(
            entry.savings.totalTools >= 65,
            `${preset}: expected >= 65 mounted tools, got ${String(entry.savings.totalTools)}`,
          )
          assertCondition(
            entry.savings.deferredTools >= 60,
            `${preset}: expected >= 60 deferred tools, got ${String(entry.savings.deferredTools)}`,
          )
          assertCondition(entry.turn1ToolNames.length <= 10, `${preset}: <= 10 Turn-1 tools, got ${String(entry.turn1ToolNames.length)}`)
          assertCondition(entry.savings.savedPercent >= 80, `${preset}: >= 80% savings, got ${String(entry.savings.savedPercent)}%`)
          for (const eager of [
            AVENLO_TOOLS_SEARCH_NAME, 'avenlo_memory_search', 'avenlo_memory_remember', 'avenlo_memory_correct',
          ]) {
            assertCondition(entry.turn1ToolNames.includes(eager), `${preset}: missing eager ${eager}`)
          }
          for (const expectedDeferred of [
            shellTool, 'schedule_create', 'web_fetch', 'present', 'workflow',
            'avenlo_graph_patch', 'avenlo_explain_widget', 'avenlo_companion_mood', 'avenlo_pet_action', 'avenlo_kb_read',
          ]) {
            assertCondition(
              entry.deferredToolNames.includes(expectedDeferred),
              `${preset}: expected ${expectedDeferred} to be deferred on Turn 1`,
            )
          }
        }

        const ptcEntry = presetOverheads.ptc
        assertCondition(
          ptcEntry.turn1ToolNames.includes(RUN_CODE_NAME) && ptcEntry.turn1ToolNames.includes(AVENLO_TOOLS_SEARCH_NAME),
          'ptc: missing eager run_code or avenlo_tools_search',
        )
        assertCondition(
          ptcEntry.savings.savedPercent >= 75 && ptcEntry.savings.deferredTools >= 55,
          `ptc: insufficient deferral (${String(ptcEntry.savings.savedPercent)}%, deferred=${String(ptcEntry.savings.deferredTools)})`,
        )

        const minimalEntry = presetOverheads.minimal
        assertCondition(
          minimalEntry.turn1ToolNames.includes(AVENLO_TOOLS_SEARCH_NAME) && minimalEntry.turn1ToolNames.includes(shellTool),
          `minimal: expected ${shellTool} shell fallback and ${AVENLO_TOOLS_SEARCH_NAME} on Turn 1`,
        )
        assertCondition(
          minimalEntry.savings.savedPercent >= 70 && minimalEntry.savings.deferredTools >= 35,
          `minimal: insufficient deferral (${String(minimalEntry.savings.savedPercent)}%, deferred=${String(minimalEntry.savings.deferredTools)})`,
        )

        return SHIPPED_PRESETS
          .map(p => `${p}=${String(presetOverheads[p].savings.savedPercent)}% (${String(presetOverheads[p].savings.deferredTools)}/${String(presetOverheads[p].savings.totalTools)})`)
          .join(', ')
      },
    },
    {
      id: 'T02',
      domain: 'tool-deferral',
      title: 'Real standard & super-agent agents promote base DSH + Avenlo tools in 1 hop with prompt stability',
      run: async () => {
        return await runWithRealPresetRuntime(
          { dshRoot, deferralConfig: { enabled: true }, presets: ['standard', 'super-agent'], telemetry },
          async ({ ctx }) => {
            for (const presetName of ['standard', 'super-agent'] as const) {
              const handle = await ctx.agents.create({
                sessionId: SessionId(`eval-t02-${presetName}`),
                agentOptions: { provider: 'mock', model: 'mock' },
                meta: { cwd: dshRoot },
                setup: async (agentCtx) => {
                  await ctx.agentPresets.mount(agentCtx, presetName)
                },
              })
              try {
                const agent = handle.agent
                const beforePrompt = renderPrompt(await ctx.systemPrompt.assemble({ scope: agent, agent }))

                for (const [query, category, expectedName] of [
                  ['记住 偏好', 'memory', 'avenlo_memory_remember'],
                  ['读取文档', 'knowledge', 'avenlo_kb_read'],
                  ['画图', 'graph', 'avenlo_graph_patch'],
                  ['滑块 实验台', 'explain', 'avenlo_explain_widget'],
                  ['心情', 'companion', 'avenlo_companion_mood'],
                  ['桌宠动作', 'pet', 'avenlo_pet_action'],
                  ['定时提醒', 'schedule', 'schedule_create'],
                  ['提问 用户确认', 'general', 'ask_user_question'],
                ] as const) {
                  const res = await ctx.tools.execute({
                    callId: ToolCallId(`eval-t02-${presetName}-${expectedName}`),
                    name: AVENLO_TOOLS_SEARCH_NAME,
                    arguments: { query, category },
                    agent,
                    signal: new AbortController().signal,
                  })
                  assertCondition(!res.isError, `${presetName}: search failed for ${expectedName}`)
                  assertCondition(
                    ctx.tools.schemas(agent).some(s => s.name === expectedName),
                    `${presetName}: ${expectedName} not promoted`,
                  )
                }

                const afterPrompt = renderPrompt(await ctx.systemPrompt.assemble({ scope: agent, agent }))
                assertCondition(afterPrompt === beforePrompt, `${presetName}: systemPrompt drifted after promotion`)

                for (const [query, category, expectedName] of [
                  ['命令行 终端', 'general', shellTool],
                  ['抓取网页', 'web', 'web_fetch'],
                ] as const) {
                  const res = await ctx.tools.execute({
                    callId: ToolCallId(`eval-t02-${presetName}-${expectedName}`),
                    name: AVENLO_TOOLS_SEARCH_NAME,
                    arguments: { query, category },
                    agent,
                    signal: new AbortController().signal,
                  })
                  assertCondition(!res.isError, `${presetName}: search failed for ${expectedName}`)
                  assertCondition(
                    ctx.tools.schemas(agent).some(s => s.name === expectedName),
                    `${presetName}: ${expectedName} not promoted`,
                  )
                }
              } finally {
                await handle.dispose()
              }
            }
            return 'standard+super-agent: 1-hop base DSH & Avenlo promotion + KV prompt invariance verified'
          },
        )
      },
    },
    {
      id: 'T03',
      domain: 'tool-deferral',
      title: 'PTC preset preserves run_code non-denial and keeps subagents isolated with full preset toolset',
      run: async () => {
        return await runWithRealPresetRuntime(
          {
            dshRoot,
            deferralConfig: { enabled: true },
            presets: ['standard', 'super-agent', 'ptc'],
            registryConfig: { lazyActivation: true, eagerPresets: ['standard'] },
            sandboxMode: 'danger-full-access',
            telemetry,
          },
          async ({ ctx, tempHome }) => {
            const beforeCompositions = ctx.agentPresets.inspectCompositions().map(c => c.id)
            assertCondition(
              beforeCompositions.includes('standard')
              && !beforeCompositions.includes('super-agent')
              && !beforeCompositions.includes('ptc'),
              `expected lazyActivation to activate only standard before mount, got [${beforeCompositions.join(', ')}]`,
            )
            const listed = await ctx.agentPresets.list()
            const listedIds = listed.map(p => p.id)
            assertCondition(
              listedIds.includes('super-agent') && listedIds.includes('ptc'),
              `lazy presets missing from list(): [${listedIds.join(', ')}]`,
            )
            const afterListCompositions = ctx.agentPresets.inspectCompositions().map(c => c.id)
            assertCondition(
              !afterListCompositions.includes('super-agent') && !afterListCompositions.includes('ptc'),
              'list() must not activate lazy presets',
            )

            const ptcHandle = await ctx.agents.create({
              sessionId: SessionId('eval-t03-ptc'),
              agentOptions: { provider: 'mock', model: 'mock' },
              meta: { cwd: tempHome },
              setup: async (agentCtx) => {
                await ctx.agentPresets.mount(agentCtx, 'ptc')
              },
            })
            try {
              const ptcNames = ctx.tools.schemas(ptcHandle.agent).map(s => s.name)
              assertCondition(ptcNames.includes(RUN_CODE_NAME), 'ptc root agent must retain run_code')
              assertCondition(ptcNames.includes(AVENLO_TOOLS_SEARCH_NAME), 'ptc root agent must retain avenlo_tools_search')
              assertCondition(!ptcNames.includes('schedule_create'), 'ptc root agent must defer schedule_create')
              assertCondition(!ptcNames.includes('web_fetch'), 'ptc root agent must defer web_fetch')

              const activateRes = await ctx.tools.execute({
                callId: ToolCallId('eval-t03-ptc-schedule'),
                name: RUN_CODE_NAME,
                arguments: {
                  code: "return await tools.avenlo_tools_search({ query: '定时提醒', category: 'schedule' })",
                  description: 'Activate schedule_create via PTC run_code',
                },
                agent: ptcHandle.agent,
                signal: new AbortController().signal,
              })
              assertCondition(
                !activateRes.isError,
                `ptc run_code avenlo_tools_search failed: ${JSON.stringify(activateRes.content)}`,
              )
              assertCondition(
                ctx.tools.schemas(ptcHandle.agent).some(s => s.name === 'schedule_create'),
                'ptc schedule_create activation failed',
              )
            } finally {
              await ptcHandle.dispose()
            }

            const stdHandle = await ctx.agents.create({
              sessionId: SessionId('eval-t03-std'),
              agentOptions: { provider: 'mock', model: 'mock' },
              meta: { cwd: dshRoot },
              setup: async (agentCtx) => {
                await ctx.agentPresets.mount(agentCtx, 'standard')
              },
            })
            try {
              const childHandle = await ctx.agents.create({
                sessionId: SessionId('eval-t03-child'),
                parentAgent: stdHandle.agent,
                agentOptions: { provider: 'mock', model: 'mock' },
                meta: { cwd: dshRoot, parentSession: stdHandle.agent.session.id, origin: 'subagent' },
                setup: (childCtx) => {
                  ctx.agentPresets.composeFrom(childCtx, stdHandle.agent.ctx)
                },
              })
              try {
                const childNames = ctx.tools.schemas(childHandle.agent).map(s => s.name)
                assertCondition(childNames.includes('schedule_create'), 'subagent missing schedule_create')
                assertCondition(childNames.includes('web_fetch'), 'subagent missing web_fetch')
                assertCondition(!childNames.includes(AVENLO_TOOLS_SEARCH_NAME), 'subagent must not mount avenlo_tools_search')
              } finally {
                await childHandle.dispose()
              }
            } finally {
              await stdHandle.dispose()
            }
            return 'ptc run_code non-denial + subagent isolation + lazy preset verified'
          },
        )
      },
    },
    {
      id: 'T04',
      domain: 'tool-deferral',
      title: 'Default eager sets and category filter match R2 >=80% deferral contract',
      run: () => {
        const eager = [
          AVENLO_TOOLS_SEARCH_NAME, 'avenlo_memory_search', 'avenlo_memory_remember', 'avenlo_memory_correct', 'avenlo_voice_hangup',
        ]
        for (const req of eager) assertCondition(DEFAULT_EAGER_AVENLO_TOOLS.has(req), `missing eager ${req}`)
        const count = DEFAULT_EAGER_AVENLO_TOOLS.size
        assertCondition(count === eager.length, `expected ${String(eager.length)} eager Avenlo tools, got ${String(count)}`)
        for (const required of ['read', 'write', 'edit', 'glob', 'grep', RUN_CODE_NAME]) {
          assertCondition(DEFAULT_EAGER_INHERITED_TOOLS.has(required), `missing core inherited eager tool ${required}`)
        }
        for (const deferred of ['pwsh', 'bash', 'todo_write', 'ask_user_question', 'exit_plan_mode']) {
          assertCondition(!DEFAULT_EAGER_INHERITED_TOOLS.has(deferred), `${deferred} must not be eager`)
        }
        const hits = searchDeferredTools([
          { name: 'avenlo_pet_action', category: 'pet', description: '播放桌宠动作', keywords: ['桌宠', '动作'], parametersSummary: '(name)', activated: false },
          { name: 'avenlo_graph_patch', category: 'graph', description: '图谱动作补丁', keywords: ['画图'], parametersSummary: '(ops)', activated: false },
        ], '动作', { category: 'pet' })
        assertCondition(hits.length === 1 && hits[0]?.name === 'avenlo_pet_action', 'category isolation failed')
        return `eagerAvenlo=${String(DEFAULT_EAGER_AVENLO_TOOLS.size)}, eagerInherited=${String(DEFAULT_EAGER_INHERITED_TOOLS.size)}, hits=${hits.map(h => h.name).join(',')}`
      },
    },

    // ── Domain 2: Memory Bi-Temporal 2-Hop Conflict & SkillBank (T05-T08) ──
    {
      id: 'T05',
      domain: 'memory-sota',
      title: 'Procedural SkillBank distills failure-recovery chain and blocks secret leaks',
      run: () => {
        const skill = distillProceduralSkill({
          id: '1:2:3',
          callId: 'c1',
          toolName: 'avenlo_kb_outline',
          text: 'recovered',
          seqs: [1, 2, 3],
          recoveredFromTools: ['read_file'],
          stepSequence: ['read_file', 'avenlo_kb_outline'],
        })
        assertCondition(skill !== undefined && skill.outcome === 'failure_recovery', 'expected failure_recovery skill')
        assertCondition(skill.steps.length >= 1 && (skill.pitfallCues?.length ?? 0) >= 1, 'expected steps and pitfall cues')
        const blocked = distillProceduralSkill({
          id: '4:5:6',
          callId: 'c2',
          toolName: 'edit_file',
          text: 'ok',
          seqs: [4, 5, 6],
        }, { goal: 'API_KEY=sk-1234567890abcdefghijklmnop' })
        assertCondition(blocked !== undefined && !blocked.goal.includes('sk-1234567890'), 'secret leaked into skill goal')
        return `outcome=${skill.outcome} steps=${String(skill.steps.length)}`
      },
    },
    {
      id: 'T06',
      domain: 'memory-sota',
      title: 'Bi-temporal slot switch marks 2-hop causal closure stale_suspect and sets validTo',
      run: async () => {
        const dir = await mkdtemp(join(tmpdir(), 'avenlo-eval-mem-'))
        try {
          const store = await MemoryStore.open(dir)
          const ws: MemoryRecord['scope'] = { kind: 'workspace', workspaceId: WorkspaceId('ws-eval') }
          const view = { sessionId: SessionId('sess-eval'), workspaceId: WorkspaceId('ws-eval') }
          const src = { sessionId: SessionId('sess-eval'), seqs: [1], detail: 'eval', nature: 'reported' as const }
          const oldCard = requireDefined((await store.remember({
            category: 'user_fact', text: '后端使用 redis 端口 6379 存储缓存', scope: ws, source: src, slotKey: 'cache_backend', kind: 'convention',
          }, view)).record, 'oldCard missing')
          const hop1 = requireDefined((await store.remember({
            category: 'user_fact', text: '注意 redis 6379 连接池偶发超时需重连', scope: ws, source: src, kind: 'pitfall',
          }, view)).record, 'hop1 missing')
          const hop2 = requireDefined((await store.remember({
            category: 'user_fact', text: '启动脚本依赖缓存重连检查逻辑', scope: ws, source: src, kind: 'convention', derivedFrom: [hop1.id],
          }, view)).record, 'hop2 missing')
          const replaced = requireDefined((await store.correct({
            category: 'user_fact', text: '后端改用 sqlite 内存缓存不再使用旧缓存', scope: ws, source: src, replaces: oldCard.id, slotKey: 'cache_backend', kind: 'convention',
          }, view)).record, 'replaced missing')
          assertCondition(replaced.validFrom !== undefined, 'missing validFrom on replacement')
          const reloaded = await MemoryStore.open(dir)
          const superseded = reloaded.ownerOverview('all', 0, 0, 0, 0, { text: '', source: 'all', historyStatus: 'superseded' })
          const oldAfter = superseded.history.find(r => r.id === oldCard.id)
          assertCondition(oldAfter?.validTo !== undefined, 'missing validTo on superseded card')
          const stale = reloaded.ownerOverview('all', 0, 0, 0, 0, { text: '', source: 'all', historyStatus: 'stale_suspect' })
          const staleIds = new Set(stale.history.map(r => r.id))
          assertCondition(staleIds.has(hop1.id), 'expected hop1 stale_suspect')
          assertCondition(staleIds.has(hop2.id), 'expected hop2 stale_suspect')
          reloaded.close()
          store.close()
          return 'hop1+hop2=stale_suspect, old.validTo set'
        } finally {
          closeRuntimeDb(dir)
          if (resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-eval-mem-')) {
            await rm(dir, { recursive: true, force: true })
          }
        }
      },
    },
    {
      id: 'T07',
      domain: 'memory-sota',
      title: 'Bi-temporal PPR filter prunes expired validTo edges before 2-hop walk',
      run: async () => {
        const dir = await mkdtemp(join(tmpdir(), 'avenlo-eval-ppr-'))
        try {
          const db = new MemoryRuntimeDb(dir)
          const nowMs = Date.parse('2026-12-09T00:00:00.000Z')
          const liveSeed = makeMemoryRecord('mem-seed', '项目使用 typescript 和 vite 构建', { validFrom: '2026-01-01T00:00:00.000Z' })
          const expiredPeer = makeMemoryRecord('mem-expired', 'vite 旧插件热更新故障', {
            validFrom: '2026-01-01T00:00:00.000Z',
            validTo: '2026-06-01T00:00:00.000Z',
          })
          const activePeer = makeMemoryRecord('mem-active', 'vite 7 构建缓存放进 .dsh-build', {
            validFrom: '2026-07-01T00:00:00.000Z',
          })
          const all = [liveSeed, expiredPeer, activePeer]
          db.syncRecords(all, 1)
          const byId = new Map<string, MemoryRecord>(all.map(r => [r.id, r]))
          const expanded = db.expandWithBipartitePPR(
            new Map([[liveSeed.id, 1.0]]),
            new Set(all.map(r => r.id)),
            { recordsById: byId, nowMs },
          )
          assertCondition(isRecordValidAtTime(liveSeed, nowMs) && !isRecordValidAtTime(expiredPeer, nowMs), 'temporal helper mismatch')
          assertCondition(!expanded.has(expiredPeer.id), 'expired record leaked through PPR')
          assertCondition((expanded.get(activePeer.id) ?? 0) > 0, 'active peer missing from PPR')
          return `activeScore=${String(Number((expanded.get(activePeer.id) ?? 0).toFixed(4)))}`
        } finally {
          closeRuntimeDb(dir)
          if (resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-eval-ppr-')) {
            await rm(dir, { recursive: true, force: true })
          }
        }
      },
    },
    {
      id: 'T08',
      domain: 'memory-sota',
      title: 'MemRL Q-value rerank promotes high-utility procedural skill over flaky sibling',
      run: () => {
        const highUtil = makeMemoryRecord('skill-good', '遇到锁冲突先查占用再重试', {
          kind: 'experience',
          proceduralSkill: { goal: '解决锁冲突', steps: ['检查锁占用', '重试提交'], outcome: 'failure_recovery' },
        })
        const lowUtil = makeMemoryRecord('skill-flaky', '遇到锁冲突直接忽略继续写', {
          kind: 'pitfall',
          proceduralSkill: { goal: '跳过锁冲突', steps: ['忽略错误'], outcome: 'success' },
        })
        assertCondition(computeMemRlProceduralMultiplier(1.35) > computeMemRlProceduralMultiplier(0.75), 'multiplier order wrong')
        const reranked = rerankProceduralCandidatesWithQValue(
          [
            { record: lowUtil, baseScore: 1.05 },
            { record: highUtil, baseScore: 1.0 },
          ],
          id => (id === highUtil.id ? 1.35 : 0.72),
        )
        const top = requireDefined(reranked[0], 'reranked result empty')
        assertCondition(top.id === highUtil.id, 'high-utility skill did not outrank flaky sibling')
        return `top=${top.id}`
      },
    },

    // ── Domain 3: Knowledge Native TOC Outline, BM25F & Citations (T09-T12) ──
    {
      id: 'T09',
      domain: 'knowledge-sota',
      title: 'extractDocumentOutline builds bounded Markdown TOC with 1-based line ranges',
      run: async () => {
        const md = '# Overview\nIntro line\n## Architecture\nDetails\n### Storage\nSQLite\n## Limits\nMax 32 KiB\n'
        const outline = await extractDocumentOutline('docs/guide.md', Buffer.from(md, 'utf8'))
        assertCondition(outline.entries.length === 4, `expected 4 entries, got ${String(outline.entries.length)}`)
        const secondEntry = requireDefined(outline.entries[1], 'second outline entry missing')
        assertCondition(secondEntry.title === 'Architecture' && secondEntry.startLine === 3, 'wrong line number')
        return `entries=${String(outline.entries.length)}`
      },
    },
    {
      id: 'T10',
      domain: 'knowledge-sota',
      title: 'buildPdfPageSectionMap populates section titles across multi-page ranges',
      run: () => {
        const map = buildPdfPageSectionMap([
          { title: '1. 引言', level: 1, page: 1 },
          { title: '2. 实验结果', level: 1, page: 4 },
          { title: '2.1 消融对比', level: 2, page: 5 },
        ], 7)
        assertCondition(map.get(2) === '1. 引言', `page 2 mismatch: ${String(map.get(2))}`)
        assertCondition(map.get(4) === '2. 实验结果', `page 4 mismatch: ${String(map.get(4))}`)
        assertCondition(map.get(6)?.includes('2.1 消融对比') === true, `page 6 mismatch: ${String(map.get(6))}`)
        return `mappedPages=${String(map.size)}`
      },
    },
    {
      id: 'T11',
      domain: 'knowledge-sota',
      title: 'verifyCitationSpans accepts grounded numbers and rejects fabricated figures',
      run: () => {
        const evidence = ['根据 2026-03-15 发布的 RFC-9421 条款，超时上限为 3500ms，缓存命中率达 92.5%。']
        const good = verifyCitationSpans('按 RFC-9421 规定，2026-03-15 后超时上限 3500ms，命中率 92.5%。', evidence)
        assertCondition(good.verified && good.unsupportedTokens.length === 0, `expected verified, unsupported=${good.unsupportedTokens.join(',')}`)
        const bad = verifyCitationSpans('按 RFC-9421 规定，命中率达 99.8%，上限 9000ms。', evidence)
        assertCondition(!bad.verified && bad.unsupportedTokens.includes('99.8%'), 'failed to catch fabricated 99.8%')
        return `caught=${bad.unsupportedTokens.join(',')}`
      },
    },
    {
      id: 'T12',
      domain: 'knowledge-sota',
      title: 'detectVisualDensePdfPage flags chart/sparse pages without false-flagging prose',
      run: () => {
        const chartPage = 'Figure 3: Architecture Diagram\nTable 2: Latency vs Throughput\n∑ x_i = 1'
        const prosePage = '这是一个常规技术文档正文页面。'.repeat(25)
        assertCondition(detectVisualDensePdfPage(chartPage), 'failed to detect visual-dense page')
        assertCondition(!detectVisualDensePdfPage(prosePage), 'false positive on normal prose page')
        return 'visual=true, prose=false'
      },
    },

    // ── Domain 4: Practice Anti-Ghostwriting & Pedagogy Closed Loop (T13-T16) ──
    {
      id: 'T13',
      domain: 'pedagogy-practice',
      title: 'validateProtectedFileEdit blocks HUMAN slot tampering and allows bounded AI scaffold',
      run: () => {
        const original = [
          '// AVENLO:AI-START setup',
          'const seed = 1',
          '// AVENLO:AI-END setup',
          '// AVENLO:HUMAN-START core',
          'export function solve(n: number): number { return n }',
          '// AVENLO:HUMAN-END core',
        ].join('\n')
        const tamperHuman = original.replace('return n', 'return n * 2')
        const denied = validateProtectedFileEdit(original, tamperHuman, { allowScaffold: true, filePath: 'src/algo.ts' })
        assertCondition(!denied.valid && denied.reason === 'human-slot-modified', 'tampering HUMAN slot must be denied')
        const validScaffold = original.replace('const seed = 1', 'const seed = 2')
        const allowed = validateProtectedFileEdit(original, validScaffold, { allowScaffold: true, filePath: 'src/algo.ts' })
        assertCondition(allowed.valid, `valid AI slot edit was denied: ${allowed.reason ?? ''}`)
        return 'humanTamper=denied, aiScaffold=allowed'
      },
    },
    {
      id: 'T14',
      domain: 'pedagogy-practice',
      title: 'diagnoseLearnerBlocker separates conceptual misconception from syntax friction',
      run: () => {
        const concept = diagnoseLearnerBlocker({
          userMessage: '我误以为这里是 O(n)，为什么结果不对？边界条件搞混了',
          confusionSignals: ['误以为', '边界条件'],
        })
        assertCondition(concept.blocker === 'misconception', `expected misconception, got ${concept.blocker}`)
        const syntax = diagnoseLearnerBlocker({
          errorSignals: ['SyntaxError: Unexpected token } at line 12'],
        })
        assertCondition(syntax.blocker === 'syntax_friction', `expected syntax_friction, got ${syntax.blocker}`)
        return `concept=${concept.blocker}, syntax=${syntax.blocker}`
      },
    },
    {
      id: 'T15',
      domain: 'pedagogy-practice',
      title: 'resolveNextHintStep escalates 1->2->3->4 on stuck failures and preserves anti-ghostwriting rule',
      run: () => {
        const initialState = {
          currentTier: 1 as const,
          attemptsAtTier: 0,
          totalAttempts: 0,
          consecutiveFailures: 0,
          consecutiveSuccesses: 0,
          hintsIssued: 0,
        }
        const s1 = resolveNextHintStep(initialState, { outcome: 'failed', errorSignals: ['AssertionError: expected 4'] })
        const s2 = resolveNextHintStep(s1.nextState, { outcome: 'failed', errorSignals: ['AssertionError: expected 4'] })
        const s3 = resolveNextHintStep(s2.nextState, { outcome: 'stuck', userMessage: '还是不知道怎么拆分步骤' })
        const s4 = resolveNextHintStep(s3.nextState, { outcome: 'requested_hint' })
        assertCondition(s1.tier <= s4.tier && s4.tier === 4, `expected escalation to tier 4, got ${String(s1.tier)}->${String(s4.tier)}`)
        assertCondition(s4.modelGuidance.includes(PEDAGOGY_ANTI_GHOSTWRITING_RULE.slice(0, 12)), 'anti-ghostwriting rule missing')
        const faded = resolveNextHintStep(s4.nextState, { outcome: 'passed' })
        assertCondition(faded.tier < s4.tier, 'expected scaffolding fade after pass')
        return `tiers=${String(s1.tier)}->${String(s2.tier)}->${String(s3.tier)}->${String(s4.tier)}->${String(faded.tier)}`
      },
    },
    {
      id: 'T16',
      domain: 'pedagogy-practice',
      title: 'buildTransferCheckEvent maps clean/assisted/tampered outcomes to FSRS ratings safely',
      run: () => {
        const base = {
          sessionId: SessionId('sess-eval'),
          workspaceRoot: '/ws',
          command: 'vitest run',
          verifiedAt: '2026-12-09T00:00:00.000Z',
          protectedPaths: ['src/algo.ts'],
          protectedGlobs: ['src/**'],
          tamperedPaths: [] as string[],
          slots: [{ filePath: 'src/algo.ts', hasMarkers: true, remainingHumanSlotIds: [], aiSlotIds: ['setup'], malformed: [] }],
          remainingHumanSlotCount: 0,
          allHumanSlotsCompleted: true,
        }
        const clean = buildTransferCheckEvent({ ...base, passed: true }, { hintsUsed: 0, priorFailures: 0 })
        assertCondition(clean.suggestedFsrsRating === 4 && clean.shouldScheduleTransferCheck, 'clean pass should suggest Easy (4)')
        const tampered = buildTransferCheckEvent(
          { ...base, passed: false, failureReason: 'tampered', tamperedPaths: ['src/algo.ts'] },
          { consecutiveFailures: 3 },
        )
        assertCondition(tampered.suggestedFsrsRating === 1 && !tampered.shouldScheduleTransferCheck, 'tampered must not schedule transfer check')
        return `clean=${String(clean.suggestedFsrsRating)}, tampered=${String(tampered.suggestedFsrsRating)}`
      },
    },

    // ── Domain 5: Desktop GUI Hybrid UIA Control & Verification (T17-T20) ──
    {
      id: 'T17',
      domain: 'observation-uia',
      title: 'parsePowerShellUiTreeJson parses automationId/patterns and strips password values',
      run: () => {
        const raw = JSON.stringify({
          windowTitle: 'Settings',
          processName: 'Avenlo',
          pid: 1234,
          truncated: false,
          visitedCount: 2,
          elapsedMs: 12,
          elements: [
            { id: 'e1', role: 'button', name: 'Save', automationId: 'btnSave', patterns: ['Invoke', 'UnknownFake'], bounds: { x: 10, y: 20, w: 80, h: 30 }, enabled: true },
            { id: 'e2', role: 'edit', name: 'Password', automationId: 'txtPwd', value: 'SUPER_SECRET', isPassword: true, bounds: { x: 10, y: 60, w: 120, h: 28 }, enabled: true },
          ],
        })
        const tree = parsePowerShellUiTreeJson(raw)
        assertCondition(tree.elements.length === 2, 'failed to parse UIA tree')
        const firstEl = requireDefined(tree.elements[0], 'first UIA element missing')
        const secondEl = requireDefined(tree.elements[1], 'second UIA element missing')
        assertCondition(firstEl.automationId === 'btnSave', 'automationId missing')
        assertCondition(firstEl.patterns?.includes('Invoke') === true && !firstEl.patterns.includes('UnknownFake'), 'patterns whitelist failed')
        assertCondition(secondEl.isPassword === true && secondEl.value === undefined, 'password value leaked!')
        return 'automationId+whitelist ok, password scrubbed'
      },
    },
    {
      id: 'T18',
      domain: 'observation-uia',
      title: 'parseObservationAction validates invoke_element semantics and rejects empty target',
      run: () => {
        const parsed = parseObservationAction({ action: 'invoke_element', automation_id: 'btnSave', pattern: 'invoke' }, 'window:Settings')
        assertCondition(parsed.kind === 'invoke_element' && parsed.automationId === 'btnSave', 'invoke_element parse failed')
        let rejected = false
        try {
          parseObservationAction({ action: 'invoke_element' }, 'window:Settings')
        } catch {
          rejected = true
        }
        assertCondition(rejected, 'empty invoke_element must throw')
        return 'invoke_element validated, empty rejected'
      },
    },
    {
      id: 'T19',
      domain: 'observation-uia',
      title: 'computeLumaMadScore distinguishes unchanged frames from real post-action UI updates',
      run: () => {
        const before = new Uint8Array(WATCH_THUMB_BYTES).fill(40)
        const unchanged = new Uint8Array(WATCH_THUMB_BYTES).fill(40)
        const after = new Uint8Array(WATCH_THUMB_BYTES).fill(120)
        const sameScore = computeLumaMadScore(before, unchanged)
        const diffScore = computeLumaMadScore(before, after)
        assertCondition(sameScore === 0 && diffScore > 0.2, `unexpected MAD scores: same=${String(sameScore)}, diff=${String(diffScore)}`)
        return `same=${String(sameScore)}, changed=${String(Number(diffScore.toFixed(3)))}`
      },
    },
    {
      id: 'T20',
      domain: 'observation-uia',
      title: 'mapImageCoordsToScreen deterministically maps downscaled PNG pixels to desktop coords',
      run: () => {
        const mapped = mapImageCoordsToScreen(500, 250, {
          captureLeft: 100,
          captureTop: 50,
          cropWidth: 2000,
          cropHeight: 1000,
          outputWidth: 1000,
          outputHeight: 500,
          capturedAt: '2026-12-09T00:00:00.000Z',
        })
        assertCondition(mapped.x === 1100 && mapped.y === 550, `unexpected mapped coords: ${JSON.stringify(mapped)}`)
        return `screen=(${String(mapped.x)},${String(mapped.y)})`
      },
    },

    // ── Domain 6: Compaction Masking, Explain Sanitizer & Graph Patch (T21-T24) ──
    {
      id: 'T21',
      domain: 'harness-safety',
      title: 'ToolResultPruner prunes content/session losslessly and separates str_replace_editor view vs edit',
      run: async () => {
        const spillDir = await mkdtemp(join(tmpdir(), 'dsh-eval-t21-'))
        const ctx = new Context()
        const appendToolTurn = (
          session: Session,
          turn: number,
          toolName: string,
          callIdStr: string,
          args: Record<string, unknown>,
          text: string,
        ) => {
          const callId = ToolCallId(callIdStr)
          session.append('user/message', createUserMessage({
            content: [{ type: 'text', text: `Turn ${String(turn)}` }],
            source: { kind: 'user' },
          }), { surfaceOp: 'append' })
          session.append('assistant/message', {
            turn,
            step: 1,
            stream: [],
            message: createMessage({
              role: 'assistant',
              content: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
              source: { kind: 'model', provider: 'mock', model: 'mock' },
            }),
          }, { surfaceOp: 'append' })
          session.append('tool/call', { turn, step: 1, callId, name: toolName, arguments: JSON.stringify(args) })
          session.append('tool/result', {
            turn,
            step: 1,
            message: createToolResultMessage({
              callId,
              content: [{ type: 'text', text }],
              isError: false,
            }),
          }, { surfaceOp: 'append' })
        }

        try {
          await ctx.plugin(SessionProjectionRegistry)
          await ctx.plugin(TokenMeter)
          await ctx.plugin(ToolResultPruner, {
            thresholdChars: 2048,
            headChars: 512,
            tailChars: 512,
            spillDir,
            spillMinChars: 2048,
          })

          const sample = '🚀'.repeat(10) + 'abc'
          assertCondition(codePointLength(sample) === 13, 'codePointLength miscounted emoji')
          const idx = utf16IndexForCodePointOffset(sample, 10)
          assertCondition(sample.slice(0, idx) === '🚀'.repeat(10), 'surrogate pair split!')

          const emojiPayload = `${'🚀'.repeat(600)}MID_SENTINEL${'z'.repeat(2400)}`
          const contentPruned = ctx.toolResultPruner.pruneContent([{ type: 'text', text: emojiPayload }])
          assertCondition(contentPruned !== null, 'pruneContent returned null for over-budget emoji payload')
          const prunedText = contentPruned[0]?.type === 'text' ? contentPruned[0].text : ''
          assertCondition(codePointLength(prunedText) <= 2048, 'pruneContent exceeded 2048 code-point budget')
          assertCondition(!prunedText.includes('\uFFFD'), 'pruneContent emitted replacement char')

          const spillSession = Session.create(SessionId('t21-spill-session'))
          appendToolTurn(spillSession, 1, 'pwsh', 't21-spill-1', { command: 'cat big.log' }, emojiPayload)
          const spillOutcome = ctx.toolResultPruner.pruneSession(spillSession)
          const spillEntry = spillOutcome.pruned[0]
          assertCondition(spillEntry?.spillPath !== undefined, 'pruneSession did not spill oversized output')
          const recovered = await readFile(spillEntry.spillPath, 'utf8')
          assertCondition(recovered === emojiPayload, 'spilled file mismatch')

          const srSession = Session.create(SessionId('t21-str-replace-editor'))
          appendToolTurn(srSession, 1, 'str_replace_editor', 't21-view-narrow', {
            command: 'view', path: 'src/app.ts', view_range: [1, 20],
          }, 'V1'.repeat(400))
          appendToolTurn(srSession, 2, 'grep', 't21-grep', {
            pattern: 'targetFn', path: 'src/app.ts',
          }, `src/app.ts\nLine 3: ${'G'.repeat(600)}`)
          appendToolTurn(srSession, 3, 'str_replace_editor', 't21-view-wide', {
            command: 'view', path: 'src/app.ts', view_range: [1, 50],
          }, 'V2'.repeat(450))
          appendToolTurn(srSession, 4, 'read', 't21-r1', { path: 'src/other.ts' }, 'recent 1')

          // str_replace_editor view MUST NOT trigger mutation-based search folding
          const searchBeforeEdit = await ctx.toolResultPruner.foldSupersededSearches(srSession, { protectRecentUserTurns: 1 })
          assertCondition(searchBeforeEdit.pruned.length === 0, 'str_replace_editor view falsely folded grep search')

          // Wide view covers narrow view as a read
          const staleByView = ctx.toolResultPruner.foldSupersededFileReads(srSession, { protectRecentUserTurns: 1 })
          assertCondition(staleByView.pruned.length === 1 && String(staleByView.pruned[0]?.callId) === 't21-view-narrow', 'wide view did not fold narrow view')

          // Now str_replace_editor mutation folds both wide view and grep
          appendToolTurn(srSession, 5, 'str_replace_editor', 't21-edit', {
            command: 'str_replace', path: 'src/app.ts',
          }, 'Replaced snippet in src/app.ts')
          appendToolTurn(srSession, 6, 'read', 't21-r2', { path: 'src/other2.ts' }, 'recent 2')

          const staleAfterEdit = ctx.toolResultPruner.foldSupersededFileReads(srSession, { protectRecentUserTurns: 1 })
          const searchAfterEdit = await ctx.toolResultPruner.foldSupersededSearches(srSession, { protectRecentUserTurns: 1 })
          assertCondition(staleAfterEdit.pruned.length === 1 && String(staleAfterEdit.pruned[0]?.callId) === 't21-view-wide', 'str_replace_editor edit did not fold wide view')
          assertCondition(searchAfterEdit.pruned.length === 1 && String(searchAfterEdit.pruned[0]?.callId) === 't21-grep', 'str_replace_editor edit did not fold grep')

          return `spill=${String(spillEntry.charsBefore)}->${String(spillEntry.charsAfter)}, str_replace_editor(view vs edit)=ok`
        } finally {
          await ctx.fiber.dispose()
          if (resolve(spillDir).startsWith(resolve(tmpdir()) + sep + 'dsh-eval-t21-')) {
            await rm(spillDir, { recursive: true, force: true })
          }
        }
      },
    },
    {
      id: 'T22',
      domain: 'harness-safety',
      title: 'Real ToolResultPruner.pruneAgedToolResults preserves unresolved error tail stack trace over resolved compact budget',
      run: async () => {
        const ctx = new Context()
        const session = Session.create(SessionId('t22-aged-error-tail'))
        const appendAgedTurn = (
          turn: number,
          toolName: string,
          callIdStr: string,
          args: Record<string, unknown>,
          text: string,
          isError: boolean,
        ) => {
          const callId = ToolCallId(callIdStr)
          session.append('user/message', createUserMessage({
            content: [{ type: 'text', text: `Turn ${String(turn)}` }],
            source: { kind: 'user' },
          }), { surfaceOp: 'append' })
          session.append('assistant/message', {
            turn,
            step: 1,
            stream: [],
            message: createMessage({
              role: 'assistant',
              content: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
              source: { kind: 'model', provider: 'mock', model: 'mock' },
            }),
          }, { surfaceOp: 'append' })
          session.append('tool/call', { turn, step: 1, callId, name: toolName, arguments: JSON.stringify(args) })
          session.append('tool/result', {
            turn,
            step: 1,
            message: createToolResultMessage({
              callId,
              content: [{ type: 'text', text }],
              isError,
            }),
          }, { surfaceOp: 'append' })
        }

        try {
          await ctx.plugin(SessionProjectionRegistry)
          await ctx.plugin(TokenMeter)
          await ctx.plugin(ToolResultPruner, { spillDir: 'auto' })

          const cfg = resolveConfig({})
          const agedCfg = resolveAgedPruneOptions({})
          assertCondition(agedCfg.agedThresholdChars < cfg.thresholdChars, 'aged threshold must tighten over full threshold')
          assertCondition(agedCfg.protectRecentUserTurns >= 2, 'must protect recent user turns verbatim')

          const stackTrace = 'FATAL_UNRESOLVED_STACK: ReferenceError at src/core/router.ts:77'
          appendAgedTurn(1, 'bash', 't22-open-err', { command: 'pnpm test packages/core' }, `${'log '.repeat(900)}\n${stackTrace}`, true)
          appendAgedTurn(2, 'edit', 't22-resolved-err', { file_path: 'src/util.ts' }, `${'diff '.repeat(700)}\nFS_EDIT_NOT_FOUND in src/util.ts`, true)
          appendAgedTurn(3, 'edit', 't22-resolved-ok', { file_path: 'src/util.ts' }, 'Updated src/util.ts successfully.', false)
          appendAgedTurn(4, 'read', 't22-r1', { path: 'src/a.ts' }, 'recent 1', false)
          appendAgedTurn(5, 'read', 't22-r2', { path: 'src/b.ts' }, 'recent 2', false)

          const outcome = ctx.toolResultPruner.pruneAgedToolResults(session)
          const openEntry = outcome.pruned.find(p => p.callId === ToolCallId('t22-open-err'))
          const resolvedEntry = outcome.pruned.find(p => p.callId === ToolCallId('t22-resolved-err'))
          assertCondition(openEntry !== undefined && resolvedEntry !== undefined, 'expected both aged errors to be pruned')
          assertCondition(
            openEntry.charsAfter > resolvedEntry.charsAfter,
            `expected unresolved error (${String(openEntry.charsAfter)}) > resolved error (${String(resolvedEntry.charsAfter)})`,
          )

          const surfaceMsgs = session.deriveMessages()
          const openMsg = surfaceMsgs.find(m => m.role === 'tool' && m.toolCallId === ToolCallId('t22-open-err'))
          const openText = openMsg?.role === 'tool'
            ? openMsg.content.filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text').map(b => b.text).join('')
            : ''
          assertCondition(openText.includes(stackTrace), 'unresolved aged error lost critical tail stack trace')
          assertCondition(
            !outcome.pruned.some(p => p.callId === ToolCallId('t22-r1') || p.callId === ToolCallId('t22-r2')),
            'recent protected turns were unexpectedly pruned',
          )

          ctx.emit('session/disposed', session)
          return `openErr=${String(openEntry.charsAfter)} > resolvedErr=${String(resolvedEntry.charsAfter)}, tailTraceRetained=true`
        } finally {
          await ctx.fiber.dispose()
        }
      },
    },
    {
      id: 'T23',
      domain: 'harness-safety',
      title: 'prepareExplainWidgetMeta accepts offline HTML widgets and blocks external scripts/iframes',
      run: () => {
        const clean = prepareExplainWidgetMeta({ title: 'Binary Search', html: '<div><script>const x = 1</script></div>' })
        assertCondition(clean.sizeBytes > 0, 'clean widget rejected')
        let blocked = false
        try {
          prepareExplainWidgetMeta({ title: 'Bad', html: '<script src="https://evil.example/a.js"></script>' })
        } catch {
          blocked = true
        }
        assertCondition(blocked, 'external script CDN was not blocked')
        return 'offline=ok, externalCdn=blocked'
      },
    },
    {
      id: 'T24',
      domain: 'harness-safety',
      title: 'applyGraphPatch executes atomic add/remove ops and prunes dangling edges',
      run: () => {
        const initial = JSON.stringify({
          format: 'avenlo-graph',
          version: 1,
          name: 'Eval Graph',
          nodes: [
            { id: 'n1', label: 'Start', x: 0, y: 0 },
            { id: 'n2', label: 'Middle', x: 200, y: 0 },
          ],
          edges: [{ id: 'e1', source: 'n1', target: 'n2' }],
        })
        const patched = applyGraphPatch(initial, [
          { op: 'add_node', node: { id: 'n3', label: 'End', x: 400, y: 0 } },
          { op: 'add_edge', edge: { id: 'e2', source: 'n2', target: 'n3' } },
          { op: 'remove_node', id: 'n2' },
        ])
        assertCondition(patched.appliedCount === 3, `expected 3 ops, got ${String(patched.appliedCount)}`)
        assertCondition(patched.prunedEdgeCount === 2, `expected 2 pruned edges, got ${String(patched.prunedEdgeCount)}`)
        return `applied=${String(patched.appliedCount)}, prunedEdges=${String(patched.prunedEdgeCount)}`
      },
    },
  ]
}

/**
 * Execute all 24 deterministic Avenlo offline Golden Eval Tasks and optionally persist
 * Meta-Harness style `score.json` + `trace.jsonl` artifacts.
 * @param options - Optional output directory for persisting scorecard and raw task traces.
 * @returns Structured pass/fail scorecard and Turn-1 schema savings report.
 */
export async function runAvenloOfflineEval(
  options: { readonly outDir?: string; readonly dshRoot?: string } = {},
): Promise<AvenloOfflineEvalReport> {
  const dshRoot = options.dshRoot ?? DEFAULT_DSH_ROOT
  const telemetry = { llmCallCount: 0 }
  const presetOverheads = await measureRealMountedToolOverhead({ dshRoot, telemetry })
  const overheadSavings = presetOverheads.standard.savings
  const realRuntimeChecks = await collectRealRuntimeChecks(dshRoot, telemetry)
  const taskDefs = createEvalTasks(presetOverheads, dshRoot, telemetry)
  const results: EvalTaskResult[] = []
  const startedAll = performance.now()

  for (const task of taskDefs) {
    const start = performance.now()
    try {
      const detail = await task.run()
      results.push({
        id: task.id,
        domain: task.domain,
        title: task.title,
        passed: true,
        durationMs: Number((performance.now() - start).toFixed(2)),
        detail,
      })
    } catch (error: unknown) {
      results.push({
        id: task.id,
        domain: task.domain,
        title: task.title,
        passed: false,
        durationMs: Number((performance.now() - start).toFixed(2)),
        detail: '',
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const totalDurationMs = Number((performance.now() - startedAll).toFixed(2))
  const passedTasks = results.filter(r => r.passed).length
  const failedTasks = results.length - passedTasks
  const byDomain: Record<EvalDomain, { passed: number; total: number }> = {
    'tool-deferral': { passed: 0, total: 0 },
    'memory-sota': { passed: 0, total: 0 },
    'knowledge-sota': { passed: 0, total: 0 },
    'pedagogy-practice': { passed: 0, total: 0 },
    'observation-uia': { passed: 0, total: 0 },
    'harness-safety': { passed: 0, total: 0 },
  }
  for (const item of results) {
    byDomain[item.domain].total += 1
    if (item.passed) byDomain[item.domain].passed += 1
  }

  const report: AvenloOfflineEvalReport = {
    generatedAt: new Date().toISOString(),
    totalTasks: results.length,
    passedTasks,
    failedTasks,
    passRatePercent: Number(((passedTasks / Math.max(1, results.length)) * 100).toFixed(1)),
    totalDurationMs,
    llmCallCount: telemetry.llmCallCount,
    overheadSavings,
    presetOverheads,
    realRuntimeChecks,
    byDomain,
    tasks: results,
  }

  if (options.outDir !== undefined) {
    await mkdir(options.outDir, { recursive: true })
    await writeFile(join(options.outDir, 'score.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    const traceLines = results.map(item => JSON.stringify(item)).join('\n')
    await writeFile(join(options.outDir, 'trace.jsonl'), `${traceLines}\n`, 'utf8')
  }

  return report
}

async function main(): Promise<void> {
  const outIdx = process.argv.indexOf('--out')
  const outDir = outIdx >= 0 ? process.argv[outIdx + 1] : undefined
  const wantsJson = process.argv.includes('--json')
  const report = await runAvenloOfflineEval(outDir === undefined ? {} : { outDir })
  if (wantsJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    console.log(
      `eval-avenlo-harness: ${String(report.passedTasks)}/${String(report.totalTasks)} passed (${String(report.passRatePercent)}%) in ${String(report.totalDurationMs)}ms (llmCalls=${String(report.llmCallCount)})`,
    )
    for (const preset of SHIPPED_PRESETS) {
      const s = report.presetOverheads[preset].savings
      console.log(
        `  Turn-1 schema tax [${preset}]: ${String(s.fullSchemaBytes)} B (~${String(s.estimatedFullTokens)} tok) -> ${String(s.deferredTurn1SchemaBytes)} B (~${String(s.estimatedDeferredTurn1Tokens)} tok), saved ${String(s.savedPercent)}% (${String(s.deferredTools)}/${String(s.totalTools)} tools deferred)`,
      )
    }
    for (const [domain, stats] of Object.entries(report.byDomain)) {
      console.log(`  [${domain}] ${String(stats.passed)}/${String(stats.total)}`)
    }
  }
  if (report.failedTasks > 0) {
    for (const fail of report.tasks.filter(t => !t.passed)) {
      console.error(`  FAIL ${fail.id} (${fail.domain}): ${fail.title} -> ${fail.error ?? 'unknown error'}`)
    }
    process.exitCode = 1
  }
}

const invokedPath = process.argv[1]
if (invokedPath !== undefined && import.meta.url === pathToFileURL(resolve(invokedPath)).href) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    process.exitCode = 1
  })
}
