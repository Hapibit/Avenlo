/**
 * 24-task Offline Trace Regression & 0.4 Static Preset KV-Cache Conservation Harness for Avenlo
 * (Meta-Harness style structured scorecard + raw JSONL traces, zero external API keys required).
 *
 * Exercises real production modules across all 6 Avenlo 0.4 domains:
 *   1. Static Preset Isolation & Session-Immutable `tools` Byte-Sequence KV-Cache Conservation
 *   2. Memory Bi-Temporal 2-Hop Conflict & Procedural SkillBank (`avenlo/memory`)
 *   3. Knowledge Native TOC Outline, BM25F Section Map & Citation Span Check (`avenlo/knowledge`)
 *   4. KV-Cache, Single-Source CJK Pricing, Adaptive Routing & Static MCP Compaction
 *   5. Desktop GUI Hybrid UIA Semantic Control, Dangerous URI Guard & Verification (`avenlo/observation`)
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
import { applyEntryPatches, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Group from '@deepseek-ai/cordis-plugin-group'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import {
  MemorySessionDataService,
  mountAgentLoopTestDependencies,
  mountAgentLoopTestHarness,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresetRegistry, { type PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import {
  createMessage,
  createToolResultMessage,
  createUserMessage,
  LlmAdapter,
  ReasoningEffortId,
  ToolCallId,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { estimateTextTokens, estimateToolSchemasTokens } from '@deepseek-ai/dsh-llm/message'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { projectToolSchema, RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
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
import * as AvenloCompanion from '../packages/avenlo/companion/src/index.ts'
import {
  classifyStepComplexity,
  DEFAULT_HEAVY_EFFORT_ORDER,
  DEFAULT_LIGHT_EFFORT_ORDER,
  DEFAULT_MEDIUM_EFFORT_ORDER,
  resolveEffortForTier,
} from '../packages/avenlo/companion/src/adaptive-routing-heuristics.ts'
import * as explainPlugin from '../packages/avenlo/explain/src/index.ts'
import { prepareExplainWidgetMeta } from '../packages/avenlo/explain/src/sanitize.ts'
import { diagnoseToolArgumentsAgainstSchema } from '../packages/avenlo/explain/src/tool-call-diagnostics.ts'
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
import { isDangerousBrowserUriInput } from '../packages/avenlo/observation/src/skydive-structural-guards.ts'
import { parseObservationAction } from '../packages/avenlo/observation/src/tools.ts'
import * as AvenloPet from '../packages/avenlo/pet/src/index.ts'
import * as AvenloQq from '../packages/avenlo/qq/src/index.ts'
import * as AvenloVoice from '../packages/avenlo/voice/src/index.ts'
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
import { estimateTextTokens as estimateTokenMeterTextTokens } from '../packages/llm/token-meter/src/estimate.ts'
import { compactToolInputSchema } from '../packages/mcp/mcp-client/src/schema-compact.ts'
import { findBundlePrivacyLockViolationsFromYaml } from './avenlo-gates/repo-wiring.ts'
import { createBenchSession } from './eval-compaction-probes-harness.ts'

/** Logical domain group for one Golden Eval Task. */
export type EvalDomain =
  | 'preset-isolation'
  | 'memory-sota'
  | 'knowledge-sota'
  | 'kv-cache-and-routing'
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

/** Shipped 0.4 preset identifiers measured against real booted Cordis preset registries. */
export type RealMountedPresetId = 'standard' | 'chat' | 'ptc' | 'cordis' | 'minimal'

/** Exact static Turn-1 tool table footprint for one real booted 0.4 preset. */
export interface StaticPresetToolFootprint {
  readonly preset: RealMountedPresetId
  readonly toolCount: number
  readonly toolNames: readonly string[]
  readonly schemaBytes: number
  readonly estimatedTokens: number
  readonly avenloToolNames: readonly string[]
  readonly avenloSchemaBytes: number
  readonly avenloEstimatedTokens: number
  readonly chatOnlyLeakToolNames: readonly string[]
  readonly retiredToolNames: readonly string[]
}

/** Static preset isolation comparison between pure coding `standard` and companion `chat`. */
export interface StaticPresetIsolationSummary {
  readonly standardToolCount: number
  readonly chatToolCount: number
  readonly standardSchemaBytes: number
  readonly chatSchemaBytes: number
  readonly standardEstimatedTokens: number
  readonly chatEstimatedTokens: number
  readonly standardAvenloToolCount: number
  readonly chatAvenloToolCount: number
  readonly standardAvenloSchemaBytes: number
  readonly chatAvenloSchemaBytes: number
  readonly avenloSavedBytesVsChat: number
  readonly avenloSavedPercentVsChat: number
  readonly standardHasZeroChatOnlyLeaks: boolean
  readonly zeroRetiredTools: boolean
}

/** Real mounted static Turn-1 tool measurements across all 5 shipped 0.4 presets. */
export interface RealMountedToolOverheadReport {
  readonly standard: StaticPresetToolFootprint
  readonly chat: StaticPresetToolFootprint
  readonly ptc: StaticPresetToolFootprint
  readonly cordis: StaticPresetToolFootprint
  readonly minimal: StaticPresetToolFootprint
  readonly isolation: StaticPresetIsolationSummary
}

/** Lightweight real-path verification telemetry for R1 (compaction), R3 (routing), and R4 (0.4 preset registry). */
export interface RealRuntimeChecksSummary {
  readonly r1Compaction1MCeilings: {
    readonly progressiveMaskTokens: number
    readonly thresholdTokens: number
    readonly retainTokens: number
    readonly quoteTokens: number
  }
  readonly r3AdaptiveRouting: {
    readonly greetingTier: string
    readonly shortCodeTier: string
    readonly heavyTier: string
    readonly heavyEscalateToMax: boolean
  }
  readonly r4StaticPresetRegistry: {
    readonly defaultPresetId: string | undefined
    readonly listedPresetIds: readonly string[]
    readonly brokenPresetIds: readonly string[]
    readonly chatPresetIncludesRuntimeContext: boolean
    readonly chatPresetUnrestrictedTools: boolean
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
  /** Count of real/external network LLM calls (always 0 in offline mode). */
  readonly llmCallCount: number
  /** Count of deterministic in-process mock adapter turns executed for KV-Cache byte invariance checks. */
  readonly mockTurnCount: number
  readonly isolationSummary: StaticPresetIsolationSummary
  readonly presetOverheads: RealMountedToolOverheadReport
  readonly realRuntimeChecks: RealRuntimeChecksSummary
  readonly byDomain: Readonly<Record<EvalDomain, { readonly passed: number; readonly total: number }>>
  readonly tasks: readonly EvalTaskResult[]
}

const DEFAULT_DSH_ROOT = resolve(import.meta.dirname, '..')

const SHIPPED_PRESETS: readonly RealMountedPresetId[] = ['standard', 'chat', 'ptc', 'cordis', 'minimal']

const STANDARD_ALLOWED_AVENLO_TOOLS: ReadonlySet<string> = new Set([
  'avenlo_memory_search',
  'avenlo_memory_remember',
  'avenlo_memory_correct',
  'avenlo_kb_outline',
  'avenlo_kb_search',
  'avenlo_kb_read',
  'avenlo_kb_status',
  'avenlo_kb_sync',
])

const RETIRED_DYNAMIC_TOOL_NAME = 'avenlo_tools_search'
const RETIRED_PRACTICE_PREFIX = ['avenlo', 'practice'].join('_')

class EvalMockAdapter extends LlmAdapter {
  callCount = 0
  readonly requests: GenerateOptions[] = []

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.callCount += 1
    this.requests.push(options)
    await Promise.resolve()
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: `ok-${String(this.callCount)}` } }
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function jsonSchemaBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function isRetiredToolName(name: string): boolean {
  return name === RETIRED_DYNAMIC_TOOL_NAME || name.startsWith(RETIRED_PRACTICE_PREFIX)
}

function serializeToolsBytes(request: GenerateOptions): Buffer {
  return Buffer.from(JSON.stringify(request.tools ?? []), 'utf8')
}

function serializedRuntimeText(request: GenerateOptions): string {
  return request.messages
    .filter(message => message.role === 'user' && message.source?.kind === 'runtime-context')
    .flatMap(message => message.content)
    .map(block => (block.type === 'text' ? block.text : ''))
    .join('\n')
}

function serializedSystemText(request: GenerateOptions): string {
  return request.messages
    .filter(message => message.role === 'system')
    .flatMap(message => message.content)
    .map(block => (block.type === 'text' ? block.text : ''))
    .join('\n')
}

function readPresetConfigFromPatch(dshRoot: string, presetName: RealMountedPresetId): PresetDefinition {
  const patchPath = join(dshRoot, `packages/bundle/web-app/presets/${presetName}.patch.yml`)
  const patches: PatchOptions[] = [...loadOverlayPatches(`preset-${presetName}`, patchPath)]
  if (presetName === 'chat') {
    const overlayPath = join(dshRoot, 'packages/bundle/web-app/avenlo.patch.yml')
    const overlayPatches = loadOverlayPatches('avenlo-overlay', overlayPath)
    for (const entry of overlayPatches) {
      if (entry.id === 'preset-chat') patches.push(entry)
    }
  }
  const { data } = applyEntryPatches([], patches)
  const row = data.find(r => r.id === `preset-${presetName}`)
  if (row === undefined) {
    throw new Error(`Missing preset-${presetName} row in ${patchPath}`)
  }
  return row.config as PresetDefinition
}

async function runWithRealPresetRuntime<T>(
  options: {
    readonly dshRoot?: string
    readonly presets?: readonly RealMountedPresetId[]
    readonly sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access'
    readonly telemetry?: { mockTurnCount: number }
  },
  fn: (runtime: {
    readonly ctx: Context
    readonly dshRoot: string
    readonly tempHome: string
    readonly adapter: EvalMockAdapter
  }) => Promise<T>,
): Promise<T> {
  const dshRoot = options.dshRoot ?? DEFAULT_DSH_ROOT
  const presets = options.presets ?? ['standard', 'chat']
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
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: true },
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

    await ctx.plugin(AvenloMemory, { recallStrategy: 'model-first' })
    await ctx.plugin(AvenloKnowledge)
    await ctx.plugin(AvenloGraph)
    await ctx.plugin(AvenloCompanion)
    await ctx.plugin(AvenloPet, { autoProvisionBuiltin: true })
    await ctx.plugin(AvenloObservation, { enableControl: false })
    await ctx.plugin(AvenloVoice)
    await ctx.plugin(AvenloQq)
    await ctx.plugin(explainPlugin)

    await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AgentPresetRegistry, {
      default: 'standard',
    })

    for (const presetName of presets) {
      await ctx.agentPresets.register(readPresetConfigFromPatch(dshRoot, presetName))
    }

    return await fn({ ctx, dshRoot, tempHome, adapter })
  } finally {
    if (options.telemetry !== undefined) {
      options.telemetry.mockTurnCount += adapter.callCount
    }
    await ctx.fiber.dispose()
    if (prevHome === undefined) delete process.env['DSH_HOME']
    else process.env['DSH_HOME'] = prevHome
    if (resolve(tempHome).startsWith(resolve(tmpdir()) + sep + 'dsh-eval-preset-')) {
      await rm(tempHome, { recursive: true, force: true })
    }
  }
}

/**
 * Boot all 5 shipped 0.4 preset registries (`standard`, `chat`, `ptc`, `cordis`, `minimal`)
 * + Avenlo host plugins in isolated temporary storage and measure live static Turn-1 tool
 * footprints via `ctx.tools.getAll(agent)`.
 */
export async function measureRealMountedToolOverhead(
  options: { readonly dshRoot?: string; readonly telemetry?: { mockTurnCount: number } } = {},
): Promise<RealMountedToolOverheadReport> {
  const dshRoot = options.dshRoot ?? DEFAULT_DSH_ROOT
  const presets: readonly RealMountedPresetId[] = SHIPPED_PRESETS

  const footprints = await runWithRealPresetRuntime(
    { dshRoot, presets, ...(options.telemetry === undefined ? {} : { telemetry: options.telemetry }) },
    async ({ ctx }) => {
      const captured = new Map<RealMountedPresetId, StaticPresetToolFootprint>()
      for (const presetName of presets) {
        const handle = await ctx.agents.create({
          sessionId: SessionId(`eval-static-${presetName}`),
          agentOptions: { provider: 'mock', model: 'mock' },
          meta: { cwd: dshRoot, agentPreset: presetName },
          setup: async (agentCtx) => {
            await ctx.agentPresets.mount(agentCtx, presetName)
          },
        })
        try {
          const defs = ctx.tools.getAll(handle.agent)
          const schemas = defs.map(def => projectToolSchema(def, false))
          const toolNames = schemas.map(s => s.name).sort()
          const schemaBytes = schemas.reduce((acc, s) => acc + jsonSchemaBytes(s), 0)
          const estimatedTokens = estimateToolSchemasTokens(schemas)
          const avenloSchemas = schemas.filter(s => s.name.startsWith('avenlo_'))
          const avenloToolNames = avenloSchemas.map(s => s.name).sort()
          const avenloSchemaBytes = avenloSchemas.reduce((acc, s) => acc + jsonSchemaBytes(s), 0)
          const avenloEstimatedTokens = estimateToolSchemasTokens(avenloSchemas)
          const chatOnlyLeakToolNames = presetName === 'chat'
            ? []
            : avenloToolNames.filter(name => !STANDARD_ALLOWED_AVENLO_TOOLS.has(name))
          const retiredToolNames = toolNames.filter(isRetiredToolName)
          captured.set(presetName, {
            preset: presetName,
            toolCount: toolNames.length,
            toolNames,
            schemaBytes,
            estimatedTokens,
            avenloToolNames,
            avenloSchemaBytes,
            avenloEstimatedTokens,
            chatOnlyLeakToolNames,
            retiredToolNames,
          })
        } finally {
          await handle.dispose()
        }
      }
      return captured
    },
  )

  const standard = requireDefined(footprints.get('standard'), 'missing static footprint for standard')
  const chat = requireDefined(footprints.get('chat'), 'missing static footprint for chat')
  const ptc = requireDefined(footprints.get('ptc'), 'missing static footprint for ptc')
  const cordis = requireDefined(footprints.get('cordis'), 'missing static footprint for cordis')
  const minimal = requireDefined(footprints.get('minimal'), 'missing static footprint for minimal')

  const avenloSavedBytesVsChat = Math.max(0, chat.avenloSchemaBytes - standard.avenloSchemaBytes)
  const avenloSavedPercentVsChat = chat.avenloSchemaBytes > 0
    ? Number(((avenloSavedBytesVsChat / chat.avenloSchemaBytes) * 100).toFixed(1))
    : 0
  const allFootprints = [standard, chat, ptc, cordis, minimal]

  return {
    standard,
    chat,
    ptc,
    cordis,
    minimal,
    isolation: {
      standardToolCount: standard.toolCount,
      chatToolCount: chat.toolCount,
      standardSchemaBytes: standard.schemaBytes,
      chatSchemaBytes: chat.schemaBytes,
      standardEstimatedTokens: standard.estimatedTokens,
      chatEstimatedTokens: chat.estimatedTokens,
      standardAvenloToolCount: standard.avenloToolNames.length,
      chatAvenloToolCount: chat.avenloToolNames.length,
      standardAvenloSchemaBytes: standard.avenloSchemaBytes,
      chatAvenloSchemaBytes: chat.avenloSchemaBytes,
      avenloSavedBytesVsChat,
      avenloSavedPercentVsChat,
      standardHasZeroChatOnlyLeaks: standard.chatOnlyLeakToolNames.length === 0,
      zeroRetiredTools: allFootprints.every(fp => fp.retiredToolNames.length === 0),
    },
  }
}

function defaultStepInput(userText: string, agentPreset: 'standard' | 'chat') {
  return {
    userText,
    step: 1,
    turnToolNames: [] as string[],
    turnErrorCount: 0,
    lastStepToolNames: [] as string[],
    lastStepHadError: false,
    distinctWriteTargets: 0,
    agentPreset,
  }
}

async function runMultiTurnKvProbe(
  dshRoot: string,
  preset: 'standard' | 'chat',
  sessionTag: string,
  prompts: readonly string[],
  telemetry: { mockTurnCount: number },
  verify: (requests: readonly GenerateOptions[], systemMessageEvents: number) => string,
): Promise<string> {
  return await runWithRealPresetRuntime(
    { dshRoot, presets: [preset], telemetry },
    async ({ ctx, adapter }) => {
      const handle = await ctx.agents.create({
        sessionId: SessionId(sessionTag),
        agentOptions: { provider: 'mock', model: 'mock' },
        meta: { cwd: dshRoot, agentPreset: preset },
        setup: async (agentCtx) => {
          await ctx.agentPresets.mount(agentCtx, preset)
        },
      })
      try {
        for (const text of prompts) {
          handle.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
          await handle.agent.whenIdle()
        }
        assertCondition(
          adapter.requests.length === prompts.length,
          `expected ${String(prompts.length)} captured turns, got ${String(adapter.requests.length)}`,
        )
        const firstReq = requireDefined(adapter.requests[0], 'missing turn 1 request')
        const baselineBytes = serializeToolsBytes(firstReq)
        for (let i = 1; i < adapter.requests.length; i += 1) {
          const req = requireDefined(adapter.requests[i], `missing turn ${String(i + 1)} request`)
          assertCondition(
            serializeToolsBytes(req).equals(baselineBytes),
            `${preset} tools[] byte sequence mutated on turn ${String(i + 1)}`,
          )
        }
        const sysEvents = (await handle.agent.session.readEvents()).filter(e => e.type === 'system/message').length
        return verify(adapter.requests, sysEvents)
      } finally {
        await handle.dispose()
      }
    },
  )
}

async function collectRealRuntimeChecks(
  dshRoot: string,
  telemetry: { mockTurnCount: number },
): Promise<RealRuntimeChecksSummary> {
  const standardPreset = readPresetConfigFromPatch(dshRoot, 'standard')
  const compactionEntry = standardPreset.plugins.find(p => p.id === 'compaction')
  const nestedPlugins: readonly unknown[] = Array.isArray(compactionEntry?.config) ? compactionEntry.config : []
  const basicRow = nestedPlugins.find(
    (item): item is { readonly id?: unknown; readonly config?: unknown } =>
      isPlainRecord(item) && item['id'] === 'compaction-basic',
  )
  const rawBasicConfig: unknown = basicRow?.config
  const resolvedConfig = resolveCompactionConfig(isPlainRecord(rawBasicConfig) ? rawBasicConfig : {})
  const qwenPolicy = resolveTargetPolicy(resolvedConfig, { provider: 'aliyun-bailian', model: 'qwen-plus' })
  const qwenSpec = resolveCompactSpec(qwenPolicy, 1_000_000, qwenPolicy.maxTokens)

  const greeting = classifyStepComplexity(defaultStepInput('早安，今天天气不错', 'chat'))
  const shortCode = classifyStepComplexity(
    defaultStepInput('检查 packages/core/agent-loop/src/agent.ts 的 ephemeralReasoningEffort 逻辑', 'standard'),
  )
  const heavy = classifyStepComplexity({
    userText: '帮我深度排查这个并发 race condition 架构缺陷并重构',
    step: 3,
    turnToolNames: ['edit', 'bash'],
    turnErrorCount: 2,
    lastStepToolNames: ['bash'],
    lastStepHadError: true,
    distinctWriteTargets: 3,
    agentPreset: 'standard',
  })

  const chatPreset = readPresetConfigFromPatch(dshRoot, 'chat')
  const chatPersona = chatPreset.plugins.find(p => p.id === 'persona')
  const chatNativeTools = chatPreset.plugins.find(p => p.id === 'tool-registry-native')
  const chatPersonaCfg = isPlainRecord(chatPersona?.config) ? chatPersona.config : undefined
  const chatNativeCfg = isPlainRecord(chatNativeTools?.config) ? chatNativeTools.config : undefined

  const r4StaticPresetRegistry = await runWithRealPresetRuntime(
    { dshRoot, presets: SHIPPED_PRESETS, telemetry },
    async ({ ctx }) => {
      const listed = await ctx.agentPresets.list()
      return {
        defaultPresetId: ctx.agentPresets.defaultId,
        listedPresetIds: listed.map(p => p.id),
        brokenPresetIds: listed.filter(p => p.broken !== undefined).map(p => p.id),
        chatPresetIncludesRuntimeContext: chatPersonaCfg?.['includeRuntimeContext'] === true,
        chatPresetUnrestrictedTools: chatNativeCfg?.['allow'] === undefined,
      }
    },
  )

  return {
    r1Compaction1MCeilings: {
      progressiveMaskTokens: qwenSpec.progressiveMaskTokens,
      thresholdTokens: qwenSpec.thresholdTokens,
      retainTokens: qwenSpec.retainTokens,
      quoteTokens: qwenSpec.quoteTokens,
    },
    r3AdaptiveRouting: {
      greetingTier: greeting.tier,
      shortCodeTier: shortCode.tier,
      heavyTier: heavy.tier,
      heavyEscalateToMax: heavy.escalateToMax,
    },
    r4StaticPresetRegistry,
  }
}

function appendEvalToolTurn(
  session: Session,
  turn: number,
  toolName: string,
  callIdStr: string,
  args: Record<string, unknown>,
  text: string,
  isError = false,
): void {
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
  telemetry: { mockTurnCount: number },
): readonly EvalTaskDefinition[] {
  const shellTool = process.platform === 'win32' ? 'pwsh' : 'bash'
  return [
    // ── Domain 1: Static Preset Isolation & Session-Immutable KV-Cache (T01-T04) ──
    {
      id: 'T01',
      domain: 'preset-isolation',
      title: 'All 5 shipped 0.4 presets enforce static standard-vs-chat isolation with zero retired tools',
      run: () => {
        const std = presetOverheads.standard
        const chat = presetOverheads.chat
        const ptc = presetOverheads.ptc
        const minimal = presetOverheads.minimal

        assertCondition(
          presetOverheads.isolation.zeroRetiredTools,
          `retired tools leaked: ${SHIPPED_PRESETS.map(p => `${p}=[${presetOverheads[p].retiredToolNames.join(',')}]`).join(' ')}`,
        )
        assertCondition(
          std.chatOnlyLeakToolNames.length === 0,
          `standard leaked chat-only Avenlo tools: [${std.chatOnlyLeakToolNames.join(', ')}]`,
        )
        for (const requiredCore of [
          'avenlo_memory_search', 'avenlo_memory_remember', 'avenlo_memory_correct',
          'avenlo_kb_outline', 'avenlo_kb_search', 'avenlo_kb_read',
          'read', 'edit', 'grep', 'glob', shellTool,
        ]) {
          assertCondition(std.toolNames.includes(requiredCore), `standard missing static tool ${requiredCore}`)
        }
        for (const requiredChat of [
          'avenlo_companion_get', 'avenlo_companion_mood', 'avenlo_companion_todo',
          'avenlo_memory_search', 'avenlo_memory_remember', 'avenlo_memory_correct',
          'avenlo_kb_read', 'avenlo_graph_write', 'avenlo_graph_patch', 'avenlo_explain_widget',
          'avenlo_voice_hangup', 'avenlo_qq_send', 'avenlo_qq_list_contacts',
        ]) {
          assertCondition(chat.toolNames.includes(requiredChat), `chat missing static Turn-1 tool ${requiredChat}`)
        }
        assertCondition(
          chat.avenloToolNames.length > std.avenloToolNames.length,
          `expected chat Avenlo tools (${String(chat.avenloToolNames.length)}) > standard (${String(std.avenloToolNames.length)})`,
        )
        assertCondition(
          presetOverheads.isolation.avenloSavedPercentVsChat >= 50,
          `expected >= 50% Avenlo schema reduction on standard vs chat, got ${String(presetOverheads.isolation.avenloSavedPercentVsChat)}%`,
        )
        assertCondition(ptc.toolNames.includes(RUN_CODE_NAME), `ptc missing ${RUN_CODE_NAME}`)
        assertCondition(
          minimal.toolNames.some(name => name.includes(shellTool)),
          `minimal missing ${shellTool} shell tool`,
        )

        return `standard=${String(std.toolCount)} tools (avenlo=${String(std.avenloToolNames.length)}), chat=${String(chat.toolCount)} tools (avenlo=${String(chat.avenloToolNames.length)}), avenloSaved=${String(presetOverheads.isolation.avenloSavedPercentVsChat)}%`
      },
    },
    {
      id: 'T02',
      domain: 'preset-isolation',
      title: 'Standard preset preserves byte-identical tools[] & zero companion context across 3 real turns',
      run: async () => runMultiTurnKvProbe(
        dshRoot,
        'standard',
        'eval-t02-std-kv',
        ['Inspect packages/core/agent/src/index.ts', 'Check LlmError codes and retry policy', 'Summarize invariant coverage'],
        telemetry,
        (requests, sysEvents) => {
          const firstReq = requireDefined(requests[0], 'missing turn 1 request')
          for (const req of requests) {
            const toolNames = (req.tools ?? []).map(t => t.name)
            assertCondition(
              !toolNames.some(n => n.startsWith('avenlo_companion_') || n === 'avenlo_voice_hangup' || n.startsWith('avenlo_qq_')),
              'standard exposed chat-only companion/voice/qq tools',
            )
            assertCondition(!toolNames.some(isRetiredToolName), 'standard exposed retired tools')
            const sysText = serializedSystemText(req)
            const rtText = serializedRuntimeText(req)
            assertCondition(!sysText.includes('avenlo-companion'), 'standard system leaked avenlo-companion')
            assertCondition(!rtText.includes('companion_expression') && !rtText.includes('tutoring_affect'), 'standard runtime leaked companion context')
          }
          assertCondition(sysEvents <= 1, `standard rewrote system/message ${String(sysEvents)} times`)
          return `standard 3 turns: toolsBytes=${String(serializeToolsBytes(firstReq).byteLength)} (0-byte drift), systemEvents=${String(sysEvents)}`
        },
      ),
    },
    {
      id: 'T03',
      domain: 'preset-isolation',
      title: 'Chat preset freezes full companion tools synchronously on Turn 1 with 0-byte drift across 3 turns',
      run: async () => runMultiTurnKvProbe(
        dshRoot,
        'chat',
        'eval-t03-chat-kv',
        ['早安呀', '今天天气真不错', '帮我记住我喜欢喝美式咖啡'],
        telemetry,
        (requests, sysEvents) => {
          const firstReq = requireDefined(requests[0], 'missing turn 1 request')
          const firstNames = (firstReq.tools ?? []).map(t => t.name)
          for (const expected of [
            'avenlo_companion_get', 'avenlo_graph_write', 'avenlo_explain_widget',
            'avenlo_memory_search', 'avenlo_voice_hangup', 'avenlo_qq_send', 'avenlo_qq_list_contacts',
          ]) {
            assertCondition(firstNames.includes(expected), `chat Turn 1 missing ${expected}`)
          }
          assertCondition(!firstNames.some(isRetiredToolName), 'chat exposed retired tools')
          const firstRuntime = serializedRuntimeText(firstReq)
          assertCondition(
            firstRuntime.includes('<current_plugin_state>') && firstRuntime.includes('avenlo-companion'),
            'chat runtime context missing <current_plugin_state> companion domain',
          )
          assertCondition(sysEvents === 1, `chat expected 1 system/message event, got ${String(sysEvents)}`)
          return `chat 3 turns: tools=${String(firstNames.length)}, toolsBytes=${String(serializeToolsBytes(firstReq).byteLength)} (0-byte drift)`
        },
      ),
    },
    {
      id: 'T04',
      domain: 'preset-isolation',
      title: 'Subagent inherits standard coding tools cleanly and stateless tool-call diagnostics repair args with zero mutation',
      run: async () => {
        const schema = {
          type: 'object',
          properties: {
            file_path: { type: 'string' },
            mode: { type: 'string', enum: ['content', 'files_with_matches', 'count'] },
          },
          required: ['file_path'],
        }
        const diag = diagnoseToolArgumentsAgainstSchema(schema, { filePath: 'src/a.ts', mode: 'counts' })
        assertCondition(diag !== undefined && diag.hints.length > 0, 'tool-call-diagnostics failed to diagnose misspelled key/enum')
        assertCondition(
          diag.hints.some(h => h.includes('file_path')) && diag.hints.some(h => h.includes('count')),
          `diagnostic hints missed expected corrections: ${diag.hints.join(' | ')}`,
        )

        return await runWithRealPresetRuntime(
          { dshRoot, presets: ['standard'], telemetry },
          async ({ ctx }) => {
            const stdHandle = await ctx.agents.create({
              sessionId: SessionId('eval-t04-std'),
              agentOptions: { provider: 'mock', model: 'mock' },
              meta: { cwd: dshRoot, agentPreset: 'standard' },
              setup: async (agentCtx) => {
                await ctx.agentPresets.mount(agentCtx, 'standard')
              },
            })
            try {
              const childHandle = await ctx.agents.create({
                sessionId: SessionId('eval-t04-child'),
                agentOptions: { provider: 'mock', model: 'mock' },
                meta: { cwd: dshRoot, parentSession: stdHandle.agent.session.id, origin: 'subagent', agentPreset: 'standard' },
                setup: (childCtx) => {
                  ctx.agentPresets.composeFrom(childCtx, stdHandle.agent.ctx)
                },
              })
              try {
                const childNames = ctx.tools.getAll(childHandle.agent).map(t => t.name)
                assertCondition(childNames.includes('read') && childNames.includes('grep'), 'subagent missing core coding tools')
                assertCondition(!childNames.some(isRetiredToolName), 'subagent exposed retired tools')
                assertCondition(!childNames.some(n => n.startsWith('avenlo_companion_')), 'subagent leaked companion tools')
                return `subagentTools=${String(childNames.length)}, diagnosticHints=${String(diag.hints.length)}`
              } finally {
                await childHandle.dispose()
              }
            } finally {
              await stdHandle.dispose()
            }
          },
        )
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

    // ── Domain 4: KV-Cache, Single-Source CJK Pricing & Adaptive Routing (T13-T16) ──
    {
      id: 'T13',
      domain: 'kv-cache-and-routing',
      title: 'Single-source CJK token estimator agrees identically between dsh-llm and dsh-token-meter',
      run: () => {
        const samples = [
          'Pure ASCII coding payload with identifiers and JSON schemas.',
          '中文长上下文摘要与混合记忆检索计价校验：确保双源零偏差。',
          'Mixed TypeScript + 中文 + 日本語カタカナ + 한국어 tokens = 100%',
        ]
        for (const text of samples) {
          const llmEst = estimateTextTokens(text)
          const meterEst = estimateTokenMeterTextTokens(text)
          assertCondition(llmEst === meterEst, `estimator divergence on "${text.slice(0, 24)}": llm=${String(llmEst)} vs meter=${String(meterEst)}`)
        }
        const cjkSample = '中文计价精度测试字符串'
        assertCondition(
          estimateTextTokens(cjkSample) >= Math.floor(cjkSample.length * 0.8),
          `CJK estimate too low: ${String(estimateTextTokens(cjkSample))} for ${String(cjkSample.length)} CJK chars`,
        )
        return `samples=${String(samples.length)}, divergence=0%`
      },
    },
    {
      id: 'T14',
      domain: 'kv-cache-and-routing',
      title: 'Adaptive routing preserves effort on short code queries and clamps DeepSeek ceiling to max',
      run: () => {
        const greeting = classifyStepComplexity(defaultStepInput('早安呀', 'chat'))
        assertCondition(greeting.tier === 'light', `expected greeting -> light, got ${greeting.tier}`)

        const shortCode = classifyStepComplexity(
          defaultStepInput('检查 packages/core/agent-loop/src/agent.ts 的锁逻辑', 'standard'),
        )
        assertCondition(shortCode.tier !== 'light', `short code path query must not downgrade to light, got ${shortCode.tier}`)

        const deepSeekModel = {
          provider: 'deepseek-official',
          id: 'deepseek-chat',
          name: 'DeepSeek Chat',
          reasoning: {
            defaultEffort: ReasoningEffortId('high'),
            efforts: [
              { id: ReasoningEffortId('off'), name: 'Off' },
              { id: ReasoningEffortId('low'), name: 'Low' },
              { id: ReasoningEffortId('high'), name: 'High' },
              { id: ReasoningEffortId('max'), name: 'Max' },
            ],
          },
        }
        const clamped = resolveEffortForTier('heavy', true, deepSeekModel, ReasoningEffortId('high'), {
          lightEffortOrder: DEFAULT_LIGHT_EFFORT_ORDER,
          mediumEffortOrder: DEFAULT_MEDIUM_EFFORT_ORDER,
          heavyEffortOrder: DEFAULT_HEAVY_EFFORT_ORDER,
          enableCapabilityElevation: true,
        })
        assertCondition(clamped === ReasoningEffortId('max'), `expected DeepSeek heavy+max clamp to "max", got ${String(clamped)}`)
        return `greeting=${greeting.tier}, shortCode=${shortCode.tier}, deepseekHeavy=${String(clamped)}`
      },
    },
    {
      id: 'T15',
      domain: 'kv-cache-and-routing',
      title: 'Static MCP schema compactor strips non-semantic bloat without mutating input or constraints',
      run: () => {
        const rawSchema = {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          $id: 'urn:avenlo:test',
          $comment: 'verbose metadata',
          title: 'QueryInput',
          type: 'object',
          properties: {
            query: {
              type: 'string',
              title: 'query',
              description: 'Search query string',
              examples: ['hello', 'world'],
              minLength: 1,
            },
            mode: {
              type: 'string',
              enum: ['fast', 'deep'],
              default: 'fast',
              deprecated: false,
            },
          },
          required: ['query'],
        }
        const snapshotBefore = JSON.stringify(rawSchema)
        const compacted = compactToolInputSchema(rawSchema)
        assertCondition(JSON.stringify(rawSchema) === snapshotBefore, 'compactToolInputSchema mutated input object')
        assertCondition(!('$schema' in compacted) && !('$id' in compacted) && !('$comment' in compacted), 'metadata fields were not stripped')
        assertCondition(Array.isArray(compacted['required']) && compacted['required'].includes('query'), 'required constraint dropped')
        const rawBytes = jsonSchemaBytes(rawSchema)
        const compactBytes = jsonSchemaBytes(compacted)
        assertCondition(compactBytes < rawBytes, `expected compacted bytes (${String(compactBytes)}) < raw (${String(rawBytes)})`)
        return `bytes=${String(rawBytes)}->${String(compactBytes)}`
      },
    },
    {
      id: 'T16',
      domain: 'kv-cache-and-routing',
      title: '3-end bundle overlays enforce privacy hard locks and zero retired practice/dynamic-loader entries',
      run: async () => {
        const baseYaml = await readFile(join(dshRoot, 'packages/bundle/base/cordis.patch.yml'), 'utf8')
        const sdkYaml = await readFile(join(dshRoot, 'packages/bundle/sdk-minimal/cordis.patch.yml'), 'utf8')
        const desktopHostYaml = await readFile(join(dshRoot, 'apps/desktop-host/cordis.patch.yml'), 'utf8')
        const webManifest = JSON.parse(
          await readFile(join(dshRoot, 'packages/bundle/web-app/package.json'), 'utf8'),
        ) as { readonly dsh?: { readonly bundle?: { readonly patch?: readonly string[] } } }
        const patchList = webManifest.dsh?.bundle?.patch ?? []
        assertCondition(patchList.at(-1) === './avenlo.patch.yml', 'web-app dsh.bundle.patch must end with ./avenlo.patch.yml')
        const webYamls = await Promise.all(
          patchList.map(rel => readFile(join(dshRoot, 'packages/bundle/web-app', rel), 'utf8')),
        )
        const violations = findBundlePrivacyLockViolationsFromYaml(baseYaml, webYamls, sdkYaml, desktopHostYaml)
        assertCondition(
          violations.length === 0,
          `privacy lock violations: ${violations.map(v => `${v.file}:${v.rule}`).join(', ')}`,
        )
        const allText = [baseYaml, ...webYamls, sdkYaml, desktopHostYaml].join('\n')
        for (const banned of [
          ['avenlo', 'practice'].join('-'),
          ['teaching', 'policy'].join('-'),
          ['pedagogy', 'bridge'].join('-'),
          ['avenlo', 'practice', 'boundary'].join('_'),
          ['avenlo', 'tool', 'deferral'].join('-'),
        ]) {
          assertCondition(!allText.includes(banned), `bundle YAML contains retired slug "${banned}"`)
        }
        return `webPatches=${String(patchList.length)}, privacyViolations=0, retiredSlugs=0`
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
        } catch (err: unknown) {
          rejected = err instanceof Error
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
      title: 'mapImageCoordsToScreen maps pixels deterministically and isDangerousBrowserUriInput blocks dangerous URIs',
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
        for (const dangerous of ['javascript:alert(1)', 'vbscript:msgbox(1)', 'file:///C:/Windows/win.ini', 'data:text/html,<script>1</script>']) {
          assertCondition(isDangerousBrowserUriInput(dangerous), `failed to block dangerous URI "${dangerous}"`)
        }
        assertCondition(!isDangerousBrowserUriInput('https://example.com/docs'), 'false positive on safe https URL')
        return `screen=(${String(mapped.x)},${String(mapped.y)}), dangerousUriGuard=ok`
      },
    },

    // ── Domain 6: Compaction Masking, Explain Sanitizer & Graph Patch (T21-T24) ──
    {
      id: 'T21',
      domain: 'harness-safety',
      title: 'ToolResultPruner isolates zero-spill pruneContent vs spill pruneSession and separates str_replace_editor view vs edit',
      run: async () => {
        const spillDir = await mkdtemp(join(tmpdir(), 'dsh-eval-t21-'))
        const ctx = new Context()

        try {
          new MemorySessionDataService(ctx)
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

          const spillSession = await createBenchSession(ctx, 't21-spill-session')
          appendEvalToolTurn(spillSession, 1, 'pwsh', 't21-spill-1', { command: 'cat big.log' }, emojiPayload)
          const spillOutcome = ctx.toolResultPruner.pruneSession(spillSession)
          const spillEntry = spillOutcome.pruned[0]
          assertCondition(spillEntry?.spillPath !== undefined, 'pruneSession did not spill oversized output')
          const recovered = await readFile(spillEntry.spillPath, 'utf8')
          assertCondition(recovered === emojiPayload, 'spilled file mismatch')

          const srSession = await createBenchSession(ctx, 't21-str-replace-editor')
          appendEvalToolTurn(srSession, 1, 'str_replace_editor', 't21-view-narrow', { command: 'view', path: 'src/app.ts', view_range: [1, 20] }, 'V1'.repeat(400))
          appendEvalToolTurn(srSession, 2, 'grep', 't21-grep', { pattern: 'targetFn', path: 'src/app.ts' }, `src/app.ts\nLine 3: ${'G'.repeat(600)}`)
          appendEvalToolTurn(srSession, 3, 'str_replace_editor', 't21-view-wide', { command: 'view', path: 'src/app.ts', view_range: [1, 50] }, 'V2'.repeat(450))
          appendEvalToolTurn(srSession, 4, 'read', 't21-r1', { path: 'src/other.ts' }, 'recent 1')

          const searchBeforeEdit = await ctx.toolResultPruner.foldSupersededSearches(srSession, { protectRecentUserTurns: 1 })
          assertCondition(searchBeforeEdit.pruned.length === 0, 'str_replace_editor view falsely folded grep search')

          const staleByView = ctx.toolResultPruner.foldSupersededFileReads(srSession, { protectRecentUserTurns: 1 })
          assertCondition(staleByView.pruned.length === 1 && String(staleByView.pruned[0]?.callId) === 't21-view-narrow', 'wide view did not fold narrow view')

          appendEvalToolTurn(srSession, 5, 'str_replace_editor', 't21-edit', { command: 'str_replace', path: 'src/app.ts' }, 'Replaced snippet in src/app.ts')
          appendEvalToolTurn(srSession, 6, 'read', 't21-r2', { path: 'src/other2.ts' }, 'recent 2')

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

        try {
          new MemorySessionDataService(ctx)
          await ctx.plugin(SessionProjectionRegistry)
          await ctx.plugin(TokenMeter)
          await ctx.plugin(ToolResultPruner, { spillDir: 'auto' })
          const session = await createBenchSession(ctx, 't22-aged-error-tail')

          const cfg = resolveConfig({})
          const agedCfg = resolveAgedPruneOptions({})
          assertCondition(agedCfg.agedThresholdChars < cfg.thresholdChars, 'aged threshold must tighten over full threshold')
          assertCondition(agedCfg.protectRecentUserTurns >= 2, 'must protect recent user turns verbatim')

          const stackTrace = 'FATAL_UNRESOLVED_STACK: ReferenceError at src/core/router.ts:77'
          appendEvalToolTurn(session, 1, 'bash', 't22-open-err', { command: 'pnpm test packages/core' }, `${'log '.repeat(900)}\n${stackTrace}`, true)
          appendEvalToolTurn(session, 2, 'edit', 't22-resolved-err', { file_path: 'src/util.ts' }, `${'diff '.repeat(700)}\nFS_EDIT_NOT_FOUND in src/util.ts`, true)
          appendEvalToolTurn(session, 3, 'edit', 't22-resolved-ok', { file_path: 'src/util.ts' }, 'Updated src/util.ts successfully.', false)
          appendEvalToolTurn(session, 4, 'read', 't22-r1', { path: 'src/a.ts' }, 'recent 1', false)
          appendEvalToolTurn(session, 5, 'read', 't22-r2', { path: 'src/b.ts' }, 'recent 2', false)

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
        } catch (err: unknown) {
          blocked = err instanceof Error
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
 * Execute all 24 deterministic Avenlo 0.4 offline Golden Eval Tasks and optionally persist
 * Meta-Harness style `score.json` + `trace.jsonl` artifacts.
 * @param options - Optional output directory for persisting scorecard and raw task traces.
 * @returns Structured pass/fail scorecard and static preset isolation report.
 */
export async function runAvenloOfflineEval(
  options: { readonly outDir?: string; readonly dshRoot?: string } = {},
): Promise<AvenloOfflineEvalReport> {
  const dshRoot = options.dshRoot ?? DEFAULT_DSH_ROOT
  const telemetry = { mockTurnCount: 0 }
  const presetOverheads = await measureRealMountedToolOverhead({ dshRoot, telemetry })
  const isolationSummary = presetOverheads.isolation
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
    'preset-isolation': { passed: 0, total: 0 },
    'memory-sota': { passed: 0, total: 0 },
    'knowledge-sota': { passed: 0, total: 0 },
    'kv-cache-and-routing': { passed: 0, total: 0 },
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
    llmCallCount: 0,
    mockTurnCount: telemetry.mockTurnCount,
    isolationSummary,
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
      `eval-avenlo-harness: ${String(report.passedTasks)}/${String(report.totalTasks)} passed (${String(report.passRatePercent)}%) in ${String(report.totalDurationMs)}ms (externalLlmCalls=${String(report.llmCallCount)}, mockTurns=${String(report.mockTurnCount)})`,
    )
    for (const preset of SHIPPED_PRESETS) {
      const fp = report.presetOverheads[preset]
      console.log(
        `  Static Turn-1 [${preset}]: ${String(fp.toolCount)} tools (${String(fp.schemaBytes)} B, ~${String(fp.estimatedTokens)} tok; avenlo=${String(fp.avenloToolNames.length)}, ${String(fp.avenloSchemaBytes)} B)`,
      )
    }
    const iso = report.isolationSummary
    console.log(
      `  Static isolation [standard vs chat]: avenlo=${String(iso.standardAvenloToolCount)} vs ${String(iso.chatAvenloToolCount)} tools, saved ${String(iso.avenloSavedPercentVsChat)}% Avenlo schema bytes, zeroChatOnlyLeaks=${String(iso.standardHasZeroChatOnlyLeaks)}, zeroRetired=${String(iso.zeroRetiredTools)}`,
    )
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
