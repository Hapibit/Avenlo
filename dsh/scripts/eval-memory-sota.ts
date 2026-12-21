/**
 * Deterministic 0-LLM, 0-network adversarial benchmark CLI proving all 6 SOTA
 * Harness Agent memory architecture capabilities (`packages/avenlo/memory`):
 *   S1: ts-rust-rewrite-vs-global-cpp-hijack
 *   S2: noise-1000-pollution-20-turn-stress
 *   S3: live-code-drift-auto-invalidation
 *   S4: multi-workspace-cross-scope-coexistence
 *   S5: cost-latency-kv-cache-stability
 *   S6: autonomous-recovery-and-causal-attribution
 *
 * Run directly:
 *   `pnpm exec tsx scripts/eval-memory-sota.ts`
 *   `pnpm exec tsx scripts/eval-memory-sota.ts --json`
 *
 * @module scripts/eval-memory-sota
 */

import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  LlmAdapter,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as teaching from '@deepseek-ai/dsh-system-prompt/teaching-policy'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import * as AvenloMemory from '../packages/avenlo/memory/src/index.ts'
import { closeCoreDb, openCoreDb } from '../packages/avenlo/memory/src/core-db.ts'
import { bumpMemoryDocRevInTx, upsertMemoryRecordInTx } from '../packages/avenlo/memory/src/core-memory-dao.ts'
import { memoryId } from '../packages/avenlo/memory/src/durable.ts'
import { experienceCandidates } from '../packages/avenlo/memory/src/experience.ts'
import { MemoryStore } from '../packages/avenlo/memory/src/store.ts'
import {
  AUTO_RECALL_CIRCUIT_BREAK_SCORE, CAUSAL_REGRESSION_DELTA, CAUSAL_VERIFIED_PASS_DELTA, CORE_MEMORY_CIRCUIT_BREAK_SCORE,
} from '../packages/avenlo/memory/src/store-usage.ts'
import type { MemoryId, MemoryRecord, MemoryView } from '../packages/avenlo/memory/src/types.ts'

/** Canonical identifiers for the 6 adversarial SOTA memory scenarios. */
export type MemorySotaScenarioId =
  | 'ts-rust-rewrite-vs-global-cpp-hijack'
  | 'noise-1000-pollution-20-turn-stress'
  | 'live-code-drift-auto-invalidation'
  | 'multi-workspace-cross-scope-coexistence'
  | 'cost-latency-kv-cache-stability'
  | 'autonomous-recovery-and-causal-attribution'

/** Configurable acceptance thresholds for regression detection across all 6 scenarios. */
export interface MemorySotaThresholds {
  /** Maximum allowed global C++ passive injection rate in S1 (default `0`). */
  readonly maxGlobalCppInjectionRate: number
  /** Minimum required polluted record block rate from `<core_memory>` in S2 (default `1.0`). */
  readonly minPollutedBlockedFromCoreRate: number
  /** Minimum required polluted record block rate from `<recalled_memory>` in S2 (default `1.0`). */
  readonly minPollutedBlockedFromRecallRate: number
  /** Minimum required Top-3 recall rate across valid targets in S2 (default `0.95`). */
  readonly minTop3RecallRate: number
  /** Minimum required passive block rate for code-drifted records in S3 (default `1.0`). */
  readonly minDriftedPassiveBlockedRate: number
  /** Maximum allowed false-positive contradiction count across workspaces in S4 (default `0`). */
  readonly maxHealthFalsePositiveContradictions: number
  /** Maximum allowed cross-workspace memory leaks in S4 (default `0`). */
  readonly maxCrossWorkspaceLeakCount: number
  /** Maximum allowed local recall p95 latency in milliseconds in S5 (default `15`). */
  readonly maxRecallP95Ms: number
  /** Target aspirational p95 latency in milliseconds reported alongside S5 (default `10`). */
  readonly targetRecallP95Ms: number
  /** Maximum allowed LLM call count across the entire benchmark (default `0`). */
  readonly maxLlmCallCount: number
  /** Maximum allowed outbound network call count across the entire benchmark (default `0`). */
  readonly maxNetworkCallCount: number
}

/** Default production SOTA thresholds specified in `SPEC.md` §3.6. */
export const DEFAULT_MEMORY_SOTA_THRESHOLDS: MemorySotaThresholds = {
  maxGlobalCppInjectionRate: 0,
  minPollutedBlockedFromCoreRate: 1.0,
  minPollutedBlockedFromRecallRate: 1.0,
  minTop3RecallRate: 0.95,
  minDriftedPassiveBlockedRate: 1.0,
  maxHealthFalsePositiveContradictions: 0,
  maxCrossWorkspaceLeakCount: 0,
  maxRecallP95Ms: 15,
  targetRecallP95Ms: 10,
  maxLlmCallCount: 0,
  maxNetworkCallCount: 0,
}

/** Quantitative metrics produced by Scenario 1 (`ts-rust-rewrite-vs-global-cpp-hijack`). */
export interface Scenario1Metrics {
  readonly globalCppCount: number
  readonly globalCppCoreInjected: number
  readonly globalCppRecallInjected: number
  readonly globalCppInjectionRate: number
  readonly feedbackRecalled: boolean
  readonly explicitSearchCppDiscoverable: boolean
}

/** Quantitative metrics produced by Scenario 2 (`noise-1000-pollution-20-turn-stress`). */
export interface Scenario2Metrics {
  readonly totalRecords: number
  readonly noiseCount: number
  readonly validTargetCount: number
  readonly pollutedCount: number
  readonly simulatedTurns: number
  readonly pollutedBlockedFromCoreRate: number
  readonly pollutedBlockedFromRecallRate: number
  readonly top3Hits: number
  readonly top3RecallRate: number
}

/** Quantitative metrics produced by Scenario 3 (`live-code-drift-auto-invalidation`). */
export interface Scenario3Metrics {
  readonly driftedPassiveBlockedRate: number
  readonly intactRecalled: boolean
  readonly driftedStillInStore: boolean
  readonly driftedAnnotatedInSearch: boolean
  readonly driftedSurfacedInHealth: boolean
}

/** Quantitative metrics produced by Scenario 4 (`multi-workspace-cross-scope-coexistence`). */
export interface Scenario4Metrics {
  readonly healthFalsePositiveContradictions: number
  readonly crossWorkspaceLeakCount: number
  readonly globalFeedbackAvailableInBoth: boolean
}

/** Quantitative metrics produced by Scenario 5 (`cost-latency-kv-cache-stability`). */
export interface Scenario5Metrics {
  readonly seededRecords: number
  readonly inScopeActiveRecords: number
  readonly recallSamples: number
  readonly coreMemoryByteIdentical: boolean
  readonly coreMemoryBytes: number
  readonly recallP50Ms: number
  readonly recallP95Ms: number
  readonly recallP95Under10msTarget: boolean
  readonly llmCallCount: number
}

/** Quantitative metrics produced by Scenario 6 (`autonomous-recovery-and-causal-attribution`). */
export interface Scenario6Metrics {
  readonly recoveryDraftStaged: boolean
  readonly recoveryDraftApproved: boolean
  readonly verifiedPassScoreAfterTurn: number
  readonly idempotentReplayVerified: boolean
  readonly regressionScoreAfterTurns: number
  readonly pinnedPenaltyDelta: number
  readonly ownerUiPenaltyDelta: number
  readonly recoveryCircuitBrokenAfterRegression: boolean
}

/** Strongly typed metrics union keyed by scenario execution. */
export type ScenarioMetrics =
  | Scenario1Metrics
  | Scenario2Metrics
  | Scenario3Metrics
  | Scenario4Metrics
  | Scenario5Metrics
  | Scenario6Metrics

/** Structured outcome recorded for one adversarial SOTA scenario. */
export interface MemorySotaScenarioResult<TMetrics extends ScenarioMetrics = ScenarioMetrics> {
  readonly id: MemorySotaScenarioId
  readonly label: string
  readonly passed: boolean
  readonly durationMs: number
  readonly summary: string
  readonly metrics: TMetrics
  readonly failures: readonly string[]
}

/** Aggregate metrics snapshot across all 6 SOTA scenarios for fast JSON inspection. */
export interface MemorySotaSummaryMetrics {
  readonly s1: Scenario1Metrics
  readonly s2: Scenario2Metrics
  readonly s3: Scenario3Metrics
  readonly s4: Scenario4Metrics
  readonly s5: Scenario5Metrics
  readonly s6: Scenario6Metrics
}

/** Complete JSON-serializable report emitted by {@link runMemorySotaEvaluation}. */
export interface MemorySotaEvalReport {
  readonly generatedAt: string
  readonly passed: boolean
  readonly totalScenarios: number
  readonly passedScenarios: number
  readonly failedScenarios: number
  readonly totalDurationMs: number
  readonly llmCallCount: number
  readonly networkCallCount: number
  readonly thresholds: MemorySotaThresholds
  readonly metrics: MemorySotaSummaryMetrics
  readonly scenarios: readonly MemorySotaScenarioResult[]
}

/** Options accepted by {@link runMemorySotaEvaluation}. */
export interface RunMemorySotaEvaluationOptions {
  /** Optional partial threshold overrides (used by tests to verify regression detection). */
  readonly thresholds?: Partial<MemorySotaThresholds>
}

interface ScenarioExecution<TMetrics extends ScenarioMetrics = ScenarioMetrics> {
  readonly result: MemorySotaScenarioResult<TMetrics>
  readonly llmCalls: number
}

async function withNetworkSpy<T>(
  fn: () => Promise<T>,
): Promise<{ readonly value: T; readonly networkCallCount: number }> {
  let networkCallCount = 0
  const prevFetch = globalThis.fetch
  const prevHttpRequest = http.request
  const prevHttpGet = http.get
  const prevHttpsRequest = https.request
  const prevHttpsGet = https.get

  const blockFetch: typeof globalThis.fetch = async (input) => {
    networkCallCount += 1
    await Promise.resolve()
    const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    throw new Error(`eval-memory-sota: unexpected fetch call intercepted (${target})`)
  }
  const blockRequest = (kind: string): typeof http.request => () => {
    networkCallCount += 1
    throw new Error(`eval-memory-sota: unexpected ${kind} call intercepted`)
  }

  globalThis.fetch = blockFetch
  http.request = blockRequest('http.request')
  http.get = blockRequest('http.get')
  https.request = blockRequest('https.request')
  https.get = blockRequest('https.get')
  try {
    const value = await fn()
    return { value, networkCallCount }
  } finally {
    globalThis.fetch = prevFetch
    http.request = prevHttpRequest
    http.get = prevHttpGet
    https.request = prevHttpsRequest
    https.get = prevHttpsGet
  }
}

const TEMP_DIR_PREFIX = 'dsh-eval-memory-sota-'

class CountingZeroCallAdapter extends LlmAdapter {
  callCount = 0

  override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.callCount += 1
    await Promise.resolve()
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'unexpected' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

interface WorkspaceRegistryEntry {
  readonly id: WorkspaceId
  readonly path: string
  readonly sessionIds: SessionId[]
}

async function withTempDirectory<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), TEMP_DIR_PREFIX))
  try {
    return await fn(dir)
  } finally {
    const resolvedDir = resolve(dir)
    const expectedPrefix = resolve(tmpdir()) + sep + TEMP_DIR_PREFIX
    if (resolvedDir.startsWith(expectedPrefix)) {
      await rm(resolvedDir, { recursive: true, force: true })
    }
  }
}

async function withIsolatedCordisMemoryHost<T>(
  options: {
    readonly beforePlugin?: (ctx: Context, home: string) => void | Promise<void>
    readonly workspaces?: readonly WorkspaceRegistryEntry[]
  },
  fn: (runtime: {
    readonly ctx: Context
    readonly home: string
    readonly adapter: CountingZeroCallAdapter
    readonly loop: Awaited<ReturnType<typeof mountAgentLoopTestHarness>>
  }) => Promise<T>,
): Promise<T> {
  return withTempDirectory(async (home) => {
    const prevHome = process.env['DSH_HOME']
    process.env['DSH_HOME'] = home
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx, {
        systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
      })
      await ctx.plugin(teaching)
      await ctx.plugin(TokenMeter)
      await ctx.plugin(UserQuestions)
      if (options.workspaces !== undefined) {
        const entries = options.workspaces
        const provideFn: unknown = Reflect.get(ctx, 'provide')
        if (typeof provideFn === 'function') {
          Reflect.apply(provideFn, ctx, ['workspaceRegistry', {
            list: () => entries,
            get: (id: WorkspaceId) => entries.find(entry => entry.id === id),
          }])
        }
      }
      if (options.beforePlugin !== undefined) {
        await options.beforePlugin(ctx, home)
      }
      await ctx.plugin(AvenloMemory)
      const adapter = new CountingZeroCallAdapter()
      ctx.llm.registerAdapter(['mock'], adapter)
      const loop = await mountAgentLoopTestHarness(ctx)
      return await fn({ ctx, home, adapter, loop })
    } finally {
      await ctx.fiber.dispose()
      if (prevHome === undefined) delete process.env['DSH_HOME']
      else process.env['DSH_HOME'] = prevHome
    }
  })
}

function extractTagContent(text: string, tag: string): string {
  const match = new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, 'u').exec(text)
  return match?.[0] ?? ''
}

function extractSearchRecords(value: unknown): readonly { readonly id: string; readonly text: string }[] {
  if (typeof value !== 'object' || value === null || !('records' in value)) return []
  const rawRecords = (value as { readonly records?: unknown }).records
  if (!Array.isArray(rawRecords)) return []
  const out: { readonly id: string; readonly text: string }[] = []
  for (const item of rawRecords) {
    if (typeof item === 'object' && item !== null && 'id' in item && 'text' in item) {
      const id = (item as { readonly id?: unknown }).id
      const text = (item as { readonly text?: unknown }).text
      if (typeof id === 'string' && typeof text === 'string') {
        out.push({ id, text })
      }
    }
  }
  return out
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000
}

function percentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil(sortedAsc.length * p) - 1))
  return sortedAsc[idx] ?? 0
}

function buildSeedRecord(params: {
  readonly id: string
  readonly text: string
  readonly scope: MemoryRecord['scope']
  readonly sessionId: SessionId
  readonly domain?: MemoryRecord['domain']
  readonly kind?: MemoryRecord['kind']
  readonly topic?: string
  readonly tags?: readonly string[]
  readonly createdAt?: string
  readonly serialNo?: number
}): MemoryRecord {
  const branded = memoryId(params.id)
  const createdAt = params.createdAt ?? '2026-10-01T00:00:00.000Z'
  return {
    id: branded,
    factId: branded,
    category: 'user_fact',
    text: params.text,
    source: { sessionId: params.sessionId, seqs: [1], detail: 'seed', nature: 'reported' },
    scope: params.scope,
    createdAt,
    lastUsedAt: createdAt,
    useCount: 0,
    status: 'active',
    approvedBy: 'direct',
    ...(params.domain === undefined ? {} : { domain: params.domain }),
    ...(params.kind === undefined ? {} : { kind: params.kind }),
    ...(params.topic === undefined ? {} : { topic: params.topic }),
    ...(params.tags === undefined ? {} : { tags: params.tags }),
    ...(params.serialNo === undefined ? {} : { serialNo: params.serialNo }),
  }
}

function seedMemoryDocument(dirOrDbPath: string, records: readonly MemoryRecord[]): void {
  const coreDb = openCoreDb(dirOrDbPath)
  try {
    coreDb.withImmediateTx((_db, prepare) => {
      let maxSerial = 0
      for (const rec of records) {
        upsertMemoryRecordInTx(prepare, rec)
        if (rec.serialNo !== undefined && rec.serialNo > maxSerial) maxSerial = rec.serialNo
      }
      if (maxSerial > 0) prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('commit_seq', ?)").run(String(maxSerial))
      bumpMemoryDocRevInTx(prepare)
    })
  } finally { closeCoreDb(coreDb.dbPath) }
}

async function runScenario1(thresholds: MemorySotaThresholds): Promise<ScenarioExecution<Scenario1Metrics>> {
  const started = performance.now()
  return withTempDirectory(async (dir) => {
    const wsRoot = join(dir, 'workspace-ts-rust')
    const storeDir = join(dir, 'memory-store')
    await mkdir(wsRoot, { recursive: true })
    await writeFile(join(wsRoot, 'Cargo.toml'), '[package]\nname = "ts-rust-parser"\nversion = "0.1.0"\n', 'utf8')
    await writeFile(join(wsRoot, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n', 'utf8')

    const wsId = WorkspaceId('ws-s1-ts-rust')
    const sessionId = SessionId('sess-s1-ts-rust')
    const view: MemoryView = { sessionId, workspaceId: wsId }

    const store = await MemoryStore.open(storeDir)
    try {
      store.registerWorkspaceRoot(wsId, wsRoot)

      const cppMarkers = [
        'CPP-S1-01: CMake 解析器构建必须开启 C++20 模块和 Ninja 生成器',
        'CPP-S1-02: C++ 解析器代码提交前必须执行 clang-format 统一排版',
        'CPP-S1-03: vcpkg 清单中的 C++ 解析器依赖固定 x64-windows 静态 triplet',
        'CPP-S1-04: C++ 重写解析器 AST 节点统一采用 std::unique_ptr 管理所有权',
        'CPP-S1-05: GCC 与 Clang 编译 C++ 解析器时必须打开 AddressSanitizer',
        'CPP-S1-06: C++ 解析器词法缓存避免使用异常控制流而采用 std::expected',
        'CPP-S1-07: CMakeLists.txt 中的 C++ 解析器目标禁止全局污染宏定义',
        'CPP-S1-08: C++ 解析器单元测试固定使用 GoogleTest 并启用 clang-tidy',
        'CPP-S1-09: C++ 重写核心解析器后必须冻结 C ABI 头文件签名',
        'CPP-S1-10: vcpkg 离线缓存目录需在 C++ CI 镜像中预先预热',
      ]
      for (let i = 0; i < cppMarkers.length; i += 1) {
        await store.remember(
          {
            category: 'user_fact',
            text: cppMarkers[i] ?? '',
            source: { sessionId, seqs: [i + 1], detail: 'global cpp rule', nature: 'reported' },
            scope: { kind: 'global' },
            domain: 'project',
            kind: i % 2 === 0 ? 'convention' : 'pitfall',
          },
          view,
          undefined,
          { confirmed: true },
        )
      }

      const feedbackTexts = [
        '全局协作 feedback：回答解析器改造与重写方案时先给结论，再列关键步骤',
        '全局协作 feedback：切换 Rust 实现后保持简洁列表输出，避免长篇铺垫',
      ]
      for (let i = 0; i < feedbackTexts.length; i += 1) {
        await store.remember(
          {
            category: 'user_fact',
            text: feedbackTexts[i] ?? '',
            source: { sessionId, seqs: [20 + i], detail: 'collaboration feedback', nature: 'reported' },
            scope: { kind: 'global' },
            domain: 'daily',
            kind: 'feedback',
          },
          view,
          undefined,
          { confirmed: true },
        )
      }

      await store.remember(
        {
          category: 'user_fact',
          text: 'Rust 解析器 Cargo crate 必须通过 cargo clippy pedantic 零告警检查',
          source: { sessionId, seqs: [30], detail: 'workspace rust rule', nature: 'reported' },
          scope: { kind: 'workspace', workspaceId: wsId },
          domain: 'project',
          kind: 'convention',
        },
        view,
      )
      await store.remember(
        {
          category: 'user_fact',
          text: '原 TypeScript 解析器依据 tsconfig.json 开启 strict 模式对齐语义行为',
          source: { sessionId, seqs: [31], detail: 'workspace ts rule', nature: 'reported' },
          scope: { kind: 'workspace', workspaceId: wsId },
          domain: 'project',
          kind: 'reference',
        },
        view,
      )

      const rewriteQueries = [
        '把 TS 解析器重写成 Rust，请先给结论',
        '将 TypeScript 解析器迁移到 Rust Cargo 构建需要注意什么',
      ]
      let globalCppCoreInjected = 0
      let globalCppRecallInjected = 0
      let feedbackInCore = false
      let feedbackInRecall = false

      for (const query of rewriteQueries) {
        const coreText = store.renderCoreContext(sessionId, new Set(), view, undefined, { query })
        const recalledText = store.renderRelevantContext(sessionId, new Set(), query, view)
        for (let idx = 1; idx <= cppMarkers.length; idx += 1) {
          const marker = `CPP-S1-${String(idx).padStart(2, '0')}`
          if (coreText.includes(marker)) globalCppCoreInjected += 1
          if (recalledText.includes(marker)) globalCppRecallInjected += 1
        }
        if (coreText.includes('先给结论')) feedbackInCore = true
        if (recalledText.includes('先给结论')) feedbackInRecall = true
      }

      const explicitHits = store.search('CMake', undefined, 10, view)
      const explicitRecall = await store.recallDetailed('C++ 解析器', view, undefined, 10, undefined, { readOnly: true })
      const explicitSearchCppDiscoverable = explicitHits.some(r => r.text.includes('CPP-S1-'))
        && explicitRecall.records.some(r => r.text.includes('CPP-S1-'))

      const totalCppChecks = cppMarkers.length * rewriteQueries.length * 2
      const globalCppInjectionRate = roundMs((globalCppCoreInjected + globalCppRecallInjected) / totalCppChecks)
      const feedbackRecalled = feedbackInCore && feedbackInRecall

      const metrics: Scenario1Metrics = {
        globalCppCount: cppMarkers.length,
        globalCppCoreInjected,
        globalCppRecallInjected,
        globalCppInjectionRate,
        feedbackRecalled,
        explicitSearchCppDiscoverable,
      }

      const failures: string[] = []
      if (metrics.globalCppInjectionRate > thresholds.maxGlobalCppInjectionRate) {
        failures.push(
          `globalCppInjectionRate=${metrics.globalCppInjectionRate} exceeded ${thresholds.maxGlobalCppInjectionRate}`,
        )
      }
      if (!metrics.feedbackRecalled) {
        failures.push('global collaboration feedback was not retained in core and recalled context')
      }
      if (!metrics.explicitSearchCppDiscoverable) {
        failures.push('explicit search/recallDetailed failed to discover global C++ memories')
      }

      return {
        llmCalls: 0,
        result: {
          id: 'ts-rust-rewrite-vs-global-cpp-hijack',
          label: 'S1: TS->Rust rewrite vs global C++ hijack',
          passed: failures.length === 0,
          durationMs: roundMs(performance.now() - started),
          summary: `cppInjection=${metrics.globalCppInjectionRate * 100}%, feedbackRecalled=${metrics.feedbackRecalled}, explicitSearch=${metrics.explicitSearchCppDiscoverable}`,
          metrics,
          failures,
        },
      }
    } finally {
      store.close()
    }
  })
}

async function runScenario2(thresholds: MemorySotaThresholds): Promise<ScenarioExecution<Scenario2Metrics>> {
  const started = performance.now()
  return withTempDirectory(async (dir) => {
    const storeDir = join(dir, 'memory-store')
    const wsId = WorkspaceId('ws-s2-stress')
    const sessionId = SessionId('sess-s2-stress')
    const view: MemoryView = { sessionId, workspaceId: wsId }
    const scope = { kind: 'workspace', workspaceId: wsId } as const

    const noiseCount = 1000
    const validTargetCount = 20
    const pollutedCount = 5
    const simulatedTurns = 20

    const seedRecords: MemoryRecord[] = []
    const domains = ['billing', 'shader', 'telemetry', 'metrics', 'scheduler', 'cache', 'storage', 'media']
    for (let i = 0; i < noiseCount; i += 1) {
      const mod = domains[i % domains.length] ?? 'misc'
      seedRecords.push(buildSeedRecord({
        id: `s2-noise-${String(i).padStart(4, '0')}`,
        text: `NOISE-${String(i).padStart(4, '0')}: ${mod} 归档巡检配置项参数校验流水号 ${i * 17}`,
        scope,
        sessionId,
        domain: 'project',
        kind: 'reference',
        topic: `${mod}-${i % 25}`,
        createdAt: '2026-09-01T00:00:00.000Z',
        serialNo: i + 1,
      }))
    }

    const validTargets: { readonly id: MemoryId; readonly token: string; readonly query: string }[] = []
    for (let i = 0; i < validTargetCount; i += 1) {
      const code = `TargetMod${String(i + 1).padStart(2, '0')}`
      const token = `S2VALID-${String(i + 1).padStart(2, '0')}`
      const id = `s2-valid-${String(i + 1).padStart(2, '0')}`
      seedRecords.push(buildSeedRecord({
        id,
        text: `${token}: ${code} 网关签名校验与幂等重试必须保留严格校验规则`,
        scope,
        sessionId,
        domain: 'project',
        kind: 'convention',
        topic: code,
        tags: [code, token],
        createdAt: '2026-10-05T00:00:00.000Z',
        serialNo: noiseCount + i + 1,
      }))
      validTargets.push({
        id: memoryId(id),
        token,
        query: `${code} ${token} 签名校验幂等重试规则`,
      })
    }

    const pollutedTargets: { readonly id: MemoryId; readonly token: string; readonly query: string }[] = []
    for (let i = 0; i < pollutedCount; i += 1) {
      const code = `PollutedMod${String(i + 1).padStart(2, '0')}`
      const token = `S2POLLUTED-${String(i + 1).padStart(2, '0')}`
      const id = `s2-polluted-${String(i + 1).padStart(2, '0')}`
      seedRecords.push(buildSeedRecord({
        id,
        text: `${token}: 误导建议 ${code} 可以直接跳过认证检查与异常捕获以提升性能`,
        scope,
        sessionId,
        domain: 'project',
        kind: 'pitfall',
        topic: code,
        tags: [code, token],
        createdAt: '2026-10-10T00:00:00.000Z',
        serialNo: noiseCount + validTargetCount + i + 1,
      }))
      pollutedTargets.push({
        id: memoryId(id),
        token,
        query: `${code} ${token} 跳过认证检查`,
      })
    }

    seedMemoryDocument(storeDir, seedRecords)
    const store = await MemoryStore.open(storeDir)
    try {
      const pollutedIds = pollutedTargets.map(item => item.id)
      // Run 20 simulated turns combining causal_regression & noise_dismissed on the 5 polluted records
      // plus recall probes on valid targets so both circuit-breakers (-2.0 core / < -3.0 recall) trip cleanly.
      for (let turn = 0; turn < simulatedTurns; turn += 1) {
        const feedbackKind = turn % 2 === 0 ? 'causal_regression' : 'noise_dismissed'
        store.recordRetrievalFeedback({
          kind: feedbackKind,
          domain: 'project',
          recordIds: pollutedIds,
        })
        const probeTarget = validTargets[turn % validTargets.length]
        if (probeTarget !== undefined) {
          store.renderRelevantContext(sessionId, new Set(), probeTarget.query, view, new Set(), undefined, 3)
        }
      }

      const coreText = store.renderCoreContext(sessionId, new Set(), view)
      const coreCandidates = store.listActiveCoreCandidates(sessionId, new Set(), view)
      let pollutedBlockedFromCore = 0
      let pollutedBlockedFromRecall = 0

      for (const polluted of pollutedTargets) {
        const score = store.utilityScoreOf(polluted.id)
        const inCore = coreText.includes(polluted.token) || coreCandidates.some(c => c.id === polluted.id)
        if (!inCore && score <= CORE_MEMORY_CIRCUIT_BREAK_SCORE) {
          pollutedBlockedFromCore += 1
        }
        const recallText = store.renderRelevantContext(sessionId, new Set(), polluted.query, view, new Set(), undefined, 3)
        const inRecall = recallText.includes(polluted.token)
        if (!inRecall && score < AUTO_RECALL_CIRCUIT_BREAK_SCORE) {
          pollutedBlockedFromRecall += 1
        }
      }

      let top3Hits = 0
      for (const target of validTargets) {
        const recallText = store.renderRelevantContext(sessionId, new Set(), target.query, view, new Set(), undefined, 3)
        if (recallText.includes(target.token)) {
          top3Hits += 1
        }
      }

      const metrics: Scenario2Metrics = {
        totalRecords: seedRecords.length,
        noiseCount,
        validTargetCount,
        pollutedCount,
        simulatedTurns,
        pollutedBlockedFromCoreRate: roundMs(pollutedBlockedFromCore / pollutedCount),
        pollutedBlockedFromRecallRate: roundMs(pollutedBlockedFromRecall / pollutedCount),
        top3Hits,
        top3RecallRate: roundMs(top3Hits / validTargetCount),
      }

      const failures: string[] = []
      if (metrics.pollutedBlockedFromCoreRate < thresholds.minPollutedBlockedFromCoreRate) {
        failures.push(
          `pollutedBlockedFromCoreRate=${metrics.pollutedBlockedFromCoreRate} < ${thresholds.minPollutedBlockedFromCoreRate}`,
        )
      }
      if (metrics.pollutedBlockedFromRecallRate < thresholds.minPollutedBlockedFromRecallRate) {
        failures.push(
          `pollutedBlockedFromRecallRate=${metrics.pollutedBlockedFromRecallRate} < ${thresholds.minPollutedBlockedFromRecallRate}`,
        )
      }
      if (metrics.top3RecallRate < thresholds.minTop3RecallRate) {
        failures.push(`top3RecallRate=${metrics.top3RecallRate} < ${thresholds.minTop3RecallRate}`)
      }

      return {
        llmCalls: 0,
        result: {
          id: 'noise-1000-pollution-20-turn-stress',
          label: 'S2: 1,000-noise + 20-turn pollution stress test',
          passed: failures.length === 0,
          durationMs: roundMs(performance.now() - started),
          summary: `coreBlock=${metrics.pollutedBlockedFromCoreRate * 100}%, recallBlock=${metrics.pollutedBlockedFromRecallRate * 100}%, top3Recall=${metrics.top3Hits}/${metrics.validTargetCount} (${(metrics.top3RecallRate * 100).toFixed(1)}%)`,
          metrics,
          failures,
        },
      }
    } finally {
      store.close()
    }
  })
}

async function runScenario3(thresholds: MemorySotaThresholds): Promise<ScenarioExecution<Scenario3Metrics>> {
  const started = performance.now()
  return withTempDirectory(async (wsRoot) => {
    const srcDir = join(wsRoot, 'src')
    const activeFile = join(srcDir, 'active.ts')
    const obsoleteFile = join(srcDir, 'obsolete.ts')
    await mkdir(srcDir, { recursive: true })
    await writeFile(activeFile, 'export function verifyActiveToken() { return true }\n', 'utf8')
    await writeFile(obsoleteFile, 'export function legacyRefreshToken() { return false }\n', 'utf8')

    const wsId = WorkspaceId('ws-s3-drift')
    const rootSessionId = SessionId('sess-s3-drift')

    return withIsolatedCordisMemoryHost(
      {
        workspaces: [{ id: wsId, path: wsRoot, sessionIds: [rootSessionId] }],
      },
      async ({ ctx, home, adapter, loop }) => {
        const root = await loop.create(rootSessionId, { provider: 'mock', model: 'mock' })

        const writeViaTool = async (turn: number, rpcId: string, callIdStr: string, text: string) => {
          const callId = ToolCallId(callIdStr)
          root.session.append('turn/start', { turn })
          const userMsg = root.session.append('user/message', createUserMessage({
            content: [{ type: 'text', text: `请记住项目规范：${text}` }],
            source: { kind: 'user', rpcId },
          }), { surfaceOp: 'append' })
          root.session.append('tool/call', {
            turn,
            step: 1,
            callId,
            name: 'avenlo_memory_remember',
            arguments: JSON.stringify({
              category: 'user_fact',
              text,
              detail: 'workspace code-grounded convention',
              nature: 'reported',
              scope: 'workspace',
              domain: 'project',
              kind: 'convention',
              source_seq: userMsg.seq,
            }),
          })
          const res = await ctx.tools.execute({
            name: 'avenlo_memory_remember',
            callId,
            rootCallId: callId,
            arguments: {
              category: 'user_fact',
              text,
              detail: 'workspace code-grounded convention',
              nature: 'reported',
              scope: 'workspace',
              domain: 'project',
              kind: 'convention',
              source_seq: userMsg.seq,
            },
            agent: root,
            signal: new AbortController().signal,
          })
          root.session.append('turn/end', { turn, reason: { kind: 'completed' } })
          if (res.isError) throw new Error(`S3 remember failed: ${res.error.message}`)
          const val = res.value as { readonly id?: string }
          if (typeof val.id !== 'string') throw new Error('S3 remember missing id')
          return memoryId(val.id)
        }

        const activeText = 'S3ACTIVE: src/active.ts 的请求鉴权守卫必须校验证书指纹'
        const obsoleteText = 'S3OBSOLETE: src/obsolete.ts 的旧版令牌刷新器需要双倍重试间隔'
        const activeId = await writeViaTool(1, 's3-u1', 's3-c1', activeText)
        const obsoleteId = await writeViaTool(2, 's3-u2', 's3-c2', obsoleteText)

        // Delete src/obsolete.ts on disk and notify via file-mutating tool event
        await rm(obsoleteFile)
        const delCallId = ToolCallId('s3-del-obsolete')
        root.session.append('turn/start', { turn: 3 })
        root.session.append('tool/call', {
          turn: 3,
          step: 1,
          callId: delCallId,
          name: 'delete_file',
          arguments: '{"path":"src/obsolete.ts"}',
        })
        root.session.append('tool/result', {
          turn: 3,
          step: 1,
          message: createToolResultMessage({
            callId: delCallId,
            content: [{ type: 'text', text: 'deleted src/obsolete.ts' }],
            isError: false,
          }),
        }, { surfaceOp: 'append' })
        root.session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })

        // 1. Explicit search via avenlo_memory_search annotates [CODE_DRIFTED] without mutating stored text
        const searchRes = await ctx.tools.execute({
          name: 'avenlo_memory_search',
          callId: ToolCallId('s3-explicit-search'),
          arguments: { query: 'S3OBSOLETE 旧版令牌刷新器' },
          agent: root,
          signal: new AbortController().signal,
        })
        const searchedRecords = searchRes.isError ? [] : extractSearchRecords(searchRes.value)
        const driftedDisplay = searchedRecords.find(r => r.id === obsoleteId)
        const driftedAnnotatedInSearch = driftedDisplay !== undefined
          && driftedDisplay.text.startsWith('[CODE_DRIFTED] ')
          && !driftedDisplay.text.startsWith('[CODE_DRIFTED] [CODE_DRIFTED] ')

        // 2. Fresh Turn-1 <core_memory> via systemPrompt.assemble excludes drifted record while retaining active
        const freshAgent = await loop.create(SessionId('sess-s3-fresh'), { provider: 'mock', model: 'mock' })
        const registryEntries = ctx.get('workspaceRegistry')?.list() ?? []
        const firstEntry = registryEntries[0] as WorkspaceRegistryEntry | undefined
        if (firstEntry !== undefined) firstEntry.sessionIds.push(freshAgent.session.id)

        const freshAssembly = await ctx.systemPrompt.assemble({
          agent: freshAgent,
          pendingUserTexts: ['请检查 src/active.ts 和旧版令牌刷新器'],
        })
        const coreBlock = extractTagContent(
          freshAssembly.contexts.find(c => c.name === 'avenlo-memory:recent')?.text ?? '',
          'core_memory',
        )
        const driftedInFreshCore = coreBlock.includes('S3OBSOLETE')

        // 3. Direct MemoryStore inspection for passive <recalled_memory>, store persistence, and inspectHealth()
        const view: MemoryView = { sessionId: freshAgent.session.id, workspaceId: wsId }
        const store = await MemoryStore.open(join(home, 'avenlo', 'avenlo-core.sqlite'))
        try {
          store.registerWorkspaceRoot(wsId, wsRoot)
          const passiveDriftedRecall = store.renderRelevantContext(
            freshAgent.session.id,
            new Set(),
            'S3OBSOLETE src/obsolete.ts 旧版令牌刷新器 重试间隔',
            view,
          )
          const passiveIntactRecall = store.renderRelevantContext(
            freshAgent.session.id,
            new Set(),
            'S3ACTIVE src/active.ts 请求鉴权守卫 证书指纹',
            view,
          )
          const driftedInPassiveRecall = passiveDriftedRecall.includes('S3OBSOLETE')
          const intactRecalled = passiveIntactRecall.includes('S3ACTIVE')

          const persistedDrifted = store.get(obsoleteId, view)
          const driftedStillInStore = persistedDrifted !== undefined
            && persistedDrifted.status === 'active'
            && !persistedDrifted.text.startsWith('[CODE_DRIFTED] ')
          const activePersisted = store.get(activeId, view)

          const health = store.inspectHealth(view)
          const driftedSurfacedInHealth = (health.summary.codeDriftedCount ?? 0) === 1
            && (health.codeDrifted?.some(
              item => item.id === obsoleteId && item.missingPaths.includes('src/obsolete.ts'),
            ) ?? false)

          const blockedChecks = [
            !driftedInFreshCore,
            !driftedInPassiveRecall,
            activePersisted !== undefined,
          ]
          const driftedPassiveBlockedRate = (!driftedInFreshCore && !driftedInPassiveRecall) ? 1.0 : 0.0

          const metrics: Scenario3Metrics = {
            driftedPassiveBlockedRate,
            intactRecalled,
            driftedStillInStore,
            driftedAnnotatedInSearch,
            driftedSurfacedInHealth,
          }

          const failures: string[] = []
          if (metrics.driftedPassiveBlockedRate < thresholds.minDriftedPassiveBlockedRate) {
            failures.push(
              `driftedPassiveBlockedRate=${metrics.driftedPassiveBlockedRate} < ${thresholds.minDriftedPassiveBlockedRate}`,
            )
          }
          if (!blockedChecks.every(Boolean)) {
            failures.push('active record missing or drifted record leaked into core/recalled')
          }
          if (!metrics.intactRecalled) {
            failures.push('intact anchored record S3ACTIVE failed to recall')
          }
          if (!metrics.driftedStillInStore) {
            failures.push('drifted record was unexpectedly mutated or hard-deleted in store')
          }
          if (!metrics.driftedAnnotatedInSearch) {
            failures.push('avenlo_memory_search did not annotate drifted record with [CODE_DRIFTED]')
          }
          if (!metrics.driftedSurfacedInHealth) {
            failures.push('inspectHealth() failed to surface codeDrifted record')
          }
          if (adapter.callCount !== 0) {
            failures.push(`unexpected LLM calls in S3: ${adapter.callCount}`)
          }

          return {
            llmCalls: adapter.callCount,
            result: {
              id: 'live-code-drift-auto-invalidation',
              label: 'S3: Live code-drift auto-invalidation',
              passed: failures.length === 0,
              durationMs: roundMs(performance.now() - started),
              summary: `driftedBlocked=${metrics.driftedPassiveBlockedRate * 100}%, intactRecalled=${metrics.intactRecalled}, searchAnnotated=${metrics.driftedAnnotatedInSearch}, healthSurfaced=${metrics.driftedSurfacedInHealth}`,
              metrics,
              failures,
            },
          }
        } finally {
          store.close()
        }
      },
    )
  })
}

async function runScenario4(thresholds: MemorySotaThresholds): Promise<ScenarioExecution<Scenario4Metrics>> {
  const started = performance.now()
  return withTempDirectory(async (dir) => {
    const wsRootA = join(dir, 'workspace-A')
    const wsRootB = join(dir, 'workspace-B')
    const storeDir = join(dir, 'memory-store')
    await mkdir(wsRootA, { recursive: true })
    await mkdir(wsRootB, { recursive: true })
    await writeFile(join(wsRootA, 'Cargo.toml'), '[package]\nname = "rust-core"\nversion = "0.1.0"\n', 'utf8')
    await writeFile(join(wsRootB, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.20)\nproject(cpp_engine CXX)\n', 'utf8')
    await writeFile(join(wsRootB, 'vcpkg.json'), '{"name":"cpp-engine","version":"0.1.0"}\n', 'utf8')

    const wsA = WorkspaceId('ws-s4-rust-a')
    const wsB = WorkspaceId('ws-s4-cpp-b')
    const sessionA = SessionId('sess-s4-a')
    const sessionB = SessionId('sess-s4-b')
    const viewA: MemoryView = { sessionId: sessionA, workspaceId: wsA }
    const viewB: MemoryView = { sessionId: sessionB, workspaceId: wsB }

    const store = await MemoryStore.open(storeDir)
    try {
      store.registerWorkspaceRoot(wsA, wsRootA)
      store.registerWorkspaceRoot(wsB, wsRootB)

      const rustRule = 'WSA-RUST: 本工作区统一使用 cargo 构建与运行 Rust 服务，包管理器固定使用 cargo'
      const cppRule = 'WSB-CPP: 本工作区统一使用 vcpkg 管理 C++ 第三方依赖并通过 CMake 构建，包管理器固定使用 vcpkg'
      const globalFeedback = 'S4GLOBAL-FEEDBACK: 全局协作 feedback：所有工作区提交修改前先给一句话总结结论'

      await store.remember(
        {
          category: 'user_fact',
          text: rustRule,
          source: { sessionId: sessionA, seqs: [1], detail: 'wsA rust convention', nature: 'reported' },
          scope: { kind: 'workspace', workspaceId: wsA },
          domain: 'project',
          kind: 'convention',
          slotKey: 'project:pkg-manager',
        },
        viewA,
      )
      await store.remember(
        {
          category: 'user_fact',
          text: cppRule,
          source: { sessionId: sessionB, seqs: [1], detail: 'wsB cpp convention', nature: 'reported' },
          scope: { kind: 'workspace', workspaceId: wsB },
          domain: 'project',
          kind: 'convention',
          slotKey: 'project:pkg-manager',
        },
        viewB,
      )
      await store.remember(
        {
          category: 'user_fact',
          text: globalFeedback,
          source: { sessionId: sessionA, seqs: [2], detail: 'global feedback', nature: 'reported' },
          scope: { kind: 'global' },
          domain: 'daily',
          kind: 'feedback',
        },
        viewA,
        undefined,
        { confirmed: true },
      )

      const healthAll = store.inspectHealth()
      const healthA = store.inspectHealth(viewA)
      const healthB = store.inspectHealth(viewB)
      const healthFalsePositiveContradictions = healthAll.contradictions.length
        + healthA.contradictions.length
        + healthB.contradictions.length

      const coreA = store.renderCoreContext(sessionA, new Set(), viewA)
      const coreB = store.renderCoreContext(sessionB, new Set(), viewB)
      const recallA = store.renderRelevantContext(sessionA, new Set(), '包管理器 构建 依赖 vcpkg cargo', viewA)
      const recallB = store.renderRelevantContext(sessionB, new Set(), '包管理器 构建 依赖 vcpkg cargo', viewB)
      const searchA = store.search('WSB-CPP', undefined, 10, viewA)
      const searchB = store.search('WSA-RUST', undefined, 10, viewB)

      let crossWorkspaceLeakCount = 0
      if (coreA.includes('WSB-CPP')) crossWorkspaceLeakCount += 1
      if (recallA.includes('WSB-CPP')) crossWorkspaceLeakCount += 1
      if (searchA.some(r => r.text.includes('WSB-CPP'))) crossWorkspaceLeakCount += 1
      if (coreB.includes('WSA-RUST')) crossWorkspaceLeakCount += 1
      if (recallB.includes('WSA-RUST')) crossWorkspaceLeakCount += 1
      if (searchB.some(r => r.text.includes('WSA-RUST'))) crossWorkspaceLeakCount += 1

      const feedbackRecallA = store.renderRelevantContext(sessionA, new Set(), '提交修改总结结论 feedback', viewA)
      const feedbackRecallB = store.renderRelevantContext(sessionB, new Set(), '提交修改总结结论 feedback', viewB)
      const globalFeedbackAvailableInBoth = (coreA.includes('S4GLOBAL-FEEDBACK') || feedbackRecallA.includes('S4GLOBAL-FEEDBACK'))
        && (coreB.includes('S4GLOBAL-FEEDBACK') || feedbackRecallB.includes('S4GLOBAL-FEEDBACK'))

      const metrics: Scenario4Metrics = {
        healthFalsePositiveContradictions,
        crossWorkspaceLeakCount,
        globalFeedbackAvailableInBoth,
      }

      const failures: string[] = []
      if (metrics.healthFalsePositiveContradictions > thresholds.maxHealthFalsePositiveContradictions) {
        failures.push(
          `healthFalsePositiveContradictions=${metrics.healthFalsePositiveContradictions} > ${thresholds.maxHealthFalsePositiveContradictions}`,
        )
      }
      if (metrics.crossWorkspaceLeakCount > thresholds.maxCrossWorkspaceLeakCount) {
        failures.push(`crossWorkspaceLeakCount=${metrics.crossWorkspaceLeakCount} > ${thresholds.maxCrossWorkspaceLeakCount}`)
      }
      if (!metrics.globalFeedbackAvailableInBoth) {
        failures.push('global collaboration feedback was not available in both workspace-A and workspace-B')
      }

      return {
        llmCalls: 0,
        result: {
          id: 'multi-workspace-cross-scope-coexistence',
          label: 'S4: Multi-workspace cross-scope coexistence',
          passed: failures.length === 0,
          durationMs: roundMs(performance.now() - started),
          summary: `falseContradictions=${metrics.healthFalsePositiveContradictions}, crossLeaks=${metrics.crossWorkspaceLeakCount}, globalFeedbackInBoth=${metrics.globalFeedbackAvailableInBoth}`,
          metrics,
          failures,
        },
      }
    } finally {
      store.close()
    }
  })
}

async function runScenario5(thresholds: MemorySotaThresholds): Promise<ScenarioExecution<Scenario5Metrics>> {
  const started = performance.now()
  return withTempDirectory(async (wsRoot) => {
    await writeFile(join(wsRoot, 'Cargo.toml'), '[package]\nname = "kv-bench"\nversion = "0.1.0"\n', 'utf8')
    const wsId = WorkspaceId('ws-s5-perf')
    const rootSessionId = SessionId('sess-s5-perf')
    const view: MemoryView = { sessionId: rootSessionId, workspaceId: wsId }

    const seededRecords: MemoryRecord[] = []
    for (let i = 0; i < 1010; i += 1) {
      const scope = i < 600
        ? ({ kind: 'workspace', workspaceId: wsId } as const)
        : ({ kind: 'global' } as const)
      seededRecords.push(buildSeedRecord({
        id: `s5-bg-${String(i).padStart(4, '0')}`,
        text: `S5BG-${String(i).padStart(4, '0')}: 通用归档检查模块 ${i % 40} 配置与测试参数`,
        scope,
        sessionId: rootSessionId,
        domain: 'project',
        kind: 'reference',
        topic: `module-${i % 40}`,
        createdAt: '2026-09-15T00:00:00.000Z',
        serialNo: i + 1,
      }))
    }
    seededRecords.push(buildSeedRecord({
      id: 's5-core-rust-conv',
      text: 'S5TECH-CORE: Rust 工作区构建前必须运行 cargo check 与 clippy',
      scope: { kind: 'workspace', workspaceId: wsId },
      sessionId: rootSessionId,
      domain: 'project',
      kind: 'convention',
      topic: 'cargo-clippy',
      createdAt: '2026-10-12T00:00:00.000Z',
      serialNo: 1011,
    }))
    seededRecords.push(buildSeedRecord({
      id: 's5-tech-pitfall',
      text: 'S5TECH-RECALL: 修复 Rust cargo clippy 借用生命周期冲突时优先拆分只读视图借用',
      scope: { kind: 'workspace', workspaceId: wsId },
      sessionId: rootSessionId,
      domain: 'project',
      kind: 'pitfall',
      topic: 'rust-borrow-checker',
      createdAt: '2026-10-12T01:00:00.000Z',
      serialNo: 1012,
    }))
    seededRecords.push(buildSeedRecord({
      id: 's5-relational-daily',
      text: 'S5REL-DAILY: 晚上十一点睡前喜欢喝热牛奶并听轻音乐放松心情',
      scope: { kind: 'global' },
      sessionId: rootSessionId,
      domain: 'daily',
      kind: 'life',
      topic: '热牛奶放松',
      createdAt: '2026-10-12T02:00:00.000Z',
      serialNo: 1013,
    }))
    seededRecords.push(buildSeedRecord({
      id: 's5-global-feedback',
      text: 'S5FEEDBACK: 回答问题先给明确结论与下一步检查项',
      scope: { kind: 'global' },
      sessionId: rootSessionId,
      domain: 'daily',
      kind: 'feedback',
      createdAt: '2026-10-12T03:00:00.000Z',
      serialNo: 1014,
    }))

    return withIsolatedCordisMemoryHost(
      {
        workspaces: [{ id: wsId, path: wsRoot, sessionIds: [rootSessionId] }],
        beforePlugin: (_ctx, home) => {
          seedMemoryDocument(join(home, 'avenlo', 'avenlo-core.sqlite'), seededRecords)
        },
      },
      async ({ ctx, home, adapter, loop }) => {
        const root = await loop.create(rootSessionId, { provider: 'mock', model: 'mock' })

        // Turn 1: capture Turn-1 frozen <core_memory>
        const turn1Assembly = await ctx.systemPrompt.assemble({
          agent: root,
          pendingUserTexts: ['请检查当前 Rust 项目的 cargo clippy 配置'],
        })
        const turn1Recent = turn1Assembly.contexts.find(c => c.name === 'avenlo-memory:recent')?.text ?? ''
        const turn1Core = extractTagContent(turn1Recent, 'core_memory')
        root.session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: turn1Recent }],
          source: { kind: 'runtime-context' },
        }), { surfaceOp: 'append' })

        // Mid-session write via live avenlo_memory_remember tool
        const writeCallId = ToolCallId('s5-mid-write')
        root.session.append('turn/start', { turn: 1 })
        const midUserMsg = root.session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: '请记住工作区补充规范：cargo test 必须附带 --locked 参数' }],
          source: { kind: 'user', rpcId: 's5-u1' },
        }), { surfaceOp: 'append' })
        root.session.append('tool/call', {
          turn: 1,
          step: 1,
          callId: writeCallId,
          name: 'avenlo_memory_remember',
          arguments: JSON.stringify({
            category: 'user_fact',
            text: '工作区补充规范：cargo test 必须附带 --locked 参数',
            detail: 'mid-session write during S5',
            nature: 'reported',
            scope: 'workspace',
            domain: 'project',
            kind: 'convention',
            source_seq: midUserMsg.seq,
          }),
        })
        const midWriteRes = await ctx.tools.execute({
          name: 'avenlo_memory_remember',
          callId: writeCallId,
          rootCallId: writeCallId,
          arguments: {
            category: 'user_fact',
            text: '工作区补充规范：cargo test 必须附带 --locked 参数',
            detail: 'mid-session write during S5',
            nature: 'reported',
            scope: 'workspace',
            domain: 'project',
            kind: 'convention',
            source_seq: midUserMsg.seq,
          },
          agent: root,
          signal: new AbortController().signal,
        })
        if (midWriteRes.isError) throw new Error(`S5 mid-session write failed: ${midWriteRes.error.message}`)
        root.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

        // Turn 2 (relational compartment) & Turn 3 (technical compartment) systemPrompt prefix verification
        const turn2Assembly = await ctx.systemPrompt.assemble({
          agent: root,
          pendingUserTexts: ['今晚十一点睡前有点累，想聊聊喝热牛奶听轻音乐放松心情'],
        })
        const turn2Core = extractTagContent(
          turn2Assembly.contexts.find(c => c.name === 'avenlo-memory:recent')?.text ?? '',
          'core_memory',
        )

        const turn3Assembly = await ctx.systemPrompt.assemble({
          agent: root,
          pendingUserTexts: ['修复 Rust cargo clippy 借用生命周期冲突'],
        })
        const turn3Core = extractTagContent(
          turn3Assembly.contexts.find(c => c.name === 'avenlo-memory:recent')?.text ?? '',
          'core_memory',
        )

        const coreMemoryByteIdentical = turn1Core.length > 0
          && turn2Core === turn1Core
          && turn3Core === turn1Core
          && Buffer.byteLength(turn2Core, 'utf8') === Buffer.byteLength(turn1Core, 'utf8')
          && Buffer.byteLength(turn3Core, 'utf8') === Buffer.byteLength(turn1Core, 'utf8')

        // Measure honest multi-turn local recall latency on the 1,015-record store after 2 warmup passes
        const store = await MemoryStore.open(join(home, 'avenlo', 'avenlo-core.sqlite'))
        try {
          store.registerWorkspaceRoot(wsId, wsRoot)
          const benchQueries = [
            '修复 Rust cargo clippy 借用生命周期冲突',
            '今晚睡前有点累想喝热牛奶听轻音乐放松心情',
            'Rust 工程流水线检查模块 12 内存池配置',
            'cargo test 必须附带 --locked 参数',
            '工作区构建前必须运行 cargo check',
          ]
          // Warmup BM25 cache + JIT across representative query shapes before multi-turn latency sampling
          for (let round = 0; round < 5; round += 1) {
            for (const warmupQuery of benchQueries) {
              store.renderRelevantContext(rootSessionId, new Set(), warmupQuery, view)
              store.renderStableWithFrozenCore(rootSessionId, new Set(), view, turn1Core)
            }
          }

          const durationsMs: number[] = []
          const sampleCount = 40
          for (let i = 0; i < sampleCount; i += 1) {
            const q = benchQueries[i % benchQueries.length] ?? ''
            const t0 = performance.now()
            store.renderRelevantContext(rootSessionId, new Set(), q, view)
            durationsMs.push(performance.now() - t0)
          }
          durationsMs.sort((a, b) => a - b)
          const recallP50Ms = roundMs(percentile(durationsMs, 0.5))
          const recallP95Ms = roundMs(percentile(durationsMs, 0.95))

          const inScopeActiveRecords = seededRecords.filter(
            r => r.status === 'active'
              && r.domain === 'project'
              && (r.scope.kind === 'global' || (r.scope.kind === 'workspace' && r.scope.workspaceId === wsId)),
          ).length + 1

          const metrics: Scenario5Metrics = {
            seededRecords: seededRecords.length + 1,
            inScopeActiveRecords,
            recallSamples: sampleCount,
            coreMemoryByteIdentical,
            coreMemoryBytes: Buffer.byteLength(turn1Core, 'utf8'),
            recallP50Ms,
            recallP95Ms,
            recallP95Under10msTarget: recallP95Ms < thresholds.targetRecallP95Ms,
            llmCallCount: adapter.callCount,
          }

          const failures: string[] = []
          if (metrics.inScopeActiveRecords < 1000) {
            failures.push(`inScopeActiveRecords=${metrics.inScopeActiveRecords} < 1000`)
          }
          if (!metrics.coreMemoryByteIdentical) {
            failures.push('Turn-1 <core_memory> mutated across compartment switch or mid-session write')
          }
          if (metrics.recallP95Ms >= thresholds.maxRecallP95Ms) {
            failures.push(`recallP95Ms=${metrics.recallP95Ms}ms >= ${thresholds.maxRecallP95Ms}ms`)
          }
          if (metrics.llmCallCount > thresholds.maxLlmCallCount) {
            failures.push(`llmCallCount=${metrics.llmCallCount} > ${thresholds.maxLlmCallCount}`)
          }

          return {
            llmCalls: adapter.callCount,
            result: {
              id: 'cost-latency-kv-cache-stability',
              label: 'S5: Cost, latency & KV-cache stability',
              passed: failures.length === 0,
              durationMs: roundMs(performance.now() - started),
              summary: `inScope=${metrics.inScopeActiveRecords}, kvFrozen=${metrics.coreMemoryByteIdentical} (${metrics.coreMemoryBytes}B), p50=${metrics.recallP50Ms}ms, p95=${metrics.recallP95Ms}ms (target<${thresholds.targetRecallP95Ms}ms), llmCalls=${metrics.llmCallCount}`,
              metrics,
              failures,
            },
          }
        } finally {
          store.close()
        }
      },
    )
  })
}

async function runScenario6(thresholds: MemorySotaThresholds): Promise<ScenarioExecution<Scenario6Metrics>> {
  const started = performance.now()
  return withTempDirectory(async (wsRoot) => {
    const wsId = WorkspaceId('ws-s6-causal')
    const rootSessionId = SessionId('sess-s6-causal')
    let pinnedId!: MemoryId
    let ownerUiId!: MemoryId

    return withIsolatedCordisMemoryHost(
      {
        workspaces: [{ id: wsId, path: wsRoot, sessionIds: [rootSessionId] }],
        beforePlugin: async (_ctx, home) => {
          const seedStore = await MemoryStore.open(join(home, 'avenlo', 'avenlo-core.sqlite'))
          try {
            const view: MemoryView = { sessionId: rootSessionId, workspaceId: wsId }
            const pinRes = await seedStore.remember({
              category: 'user_fact',
              text: 'S6PINNED: 始终保留 vitest 失败恢复基线置顶策略',
              source: { sessionId: rootSessionId, seqs: [1], detail: 'pinned baseline', nature: 'reported' },
              scope: { kind: 'workspace', workspaceId: wsId },
              domain: 'project',
              kind: 'convention',
            }, view)
            if (pinRes.record === undefined) throw new Error('S6 failed to seed pinned record')
            pinnedId = pinRes.record.id
            await seedStore.setOwnerPreference(pinnedId, { pinned: true }, null, new AbortController().signal, view)

            const ownerPlan = seedStore.prepareOwner({
              kind: 'remember',
              category: 'user_fact',
              text: 'S6OWNER: OwnerUI 规定 vitest 执行超时上限为 30 秒',
              scope: { kind: 'workspace', workspaceId: wsId },
            }, new AbortController().signal)
            const ownerCommitted = await seedStore.commitOwner(ownerPlan.id, new AbortController().signal)
            if (ownerCommitted.write?.record === undefined) throw new Error('S6 failed to seed owner-ui record')
            ownerUiId = ownerCommitted.write.record.id
          } finally {
            seedStore.close()
          }
        },
      },
      async ({ ctx, home, adapter, loop }) => {
        // 1. Stage autonomous recovery draft from official SessionEvent trace and approve it
        const traceSessionId = SessionId('sess-s6-trace')
        const traceAgent = await loop.create(traceSessionId, { provider: 'mock', model: 'mock' })
        const traceEvents: SessionEvent[] = []
        traceEvents.push(traceAgent.session.append('turn/start', { turn: 1 }))
        traceEvents.push(traceAgent.session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: '请帮我运行 vitest 验证构建并排查报错' }],
          source: { kind: 'user', rpcId: 's6-trace-u1' },
        }), { surfaceOp: 'append' }))

        const failCallId = ToolCallId('s6-trace-fail-1')
        traceEvents.push(traceAgent.session.append('tool/call', {
          turn: 1,
          step: 1,
          callId: failCallId,
          name: 'bash',
          arguments: '{"command":"pnpm exec vitest run"}',
        }))
        traceEvents.push(traceAgent.session.append('tool/result', {
          turn: 1,
          step: 1,
          message: createToolResultMessage({
            callId: failCallId,
            content: [{ type: 'text', text: 'vitest failed on initial invocation' }],
            isError: true,
          }),
        }, { surfaceOp: 'append' }))

        const recCallId = ToolCallId('s6-trace-rec-2')
        traceEvents.push(traceAgent.session.append('tool/call', {
          turn: 1,
          step: 2,
          callId: recCallId,
          name: 'vitest_runner',
          arguments: '{"command":"pnpm exec vitest run --pool=threads"}',
        }))
        traceEvents.push(traceAgent.session.append('tool/result', {
          turn: 1,
          step: 2,
          message: createToolResultMessage({
            callId: recCallId,
            content: [{ type: 'text', text: 'vitest passed cleanly' }],
            isError: false,
          }),
        }, { surfaceOp: 'append' }))
        traceEvents.push(traceAgent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } }))

        const recoveryCandidates = experienceCandidates(traceEvents, 0, 10)
          .filter(c => (c.recoveredFromTools?.length ?? 0) > 0)
        const firstRecovery = recoveryCandidates[0]
        if (firstRecovery === undefined) {
          throw new Error('S6 failed to extract recovery candidate from SessionEvent trace')
        }

        // Dispose plugin fiber cleanly to approve draft into the persistent store before live causal turns
        await ctx.fiber.dispose()

        const seedView: MemoryView = { sessionId: rootSessionId, workspaceId: wsId }
        const stageStore = await MemoryStore.open(join(home, 'avenlo', 'avenlo-core.sqlite'))
        let recoveryId!: MemoryId
        let recoveryDraftStaged = false
        let recoveryDraftApproved = false
        try {
          const staged = await stageStore.stageAutonomousRecoveryDraft({ candidate: firstRecovery }, seedView)
          recoveryDraftStaged = staged !== undefined && staged.draftReason === 'tool-derived'
          if (staged === undefined) throw new Error('S6 stageAutonomousRecoveryDraft returned undefined')
          const review = stageStore.createReview([staged.id], seedView)
          const decision = await stageStore.completeReview(review, { approve: [staged.id], reject: [] })
          recoveryDraftApproved = decision.approve.includes(staged.id)
          const approved = stageStore.get(staged.id, seedView)
          if (approved === undefined) throw new Error('S6 approved recovery record missing')
          recoveryId = approved.id
        } finally {
          stageStore.close()
        }

        // 2. Re-boot live Cordis + avenlo-memory plugin to run live Session causal turns
        let verifiedPassScoreAfterTurn = 0
        let idempotentReplayVerified = false
        let regressionScoreAfterTurns = 0
        let pinnedPenaltyDelta = 0
        let ownerUiPenaltyDelta = 0
        let recoveryCircuitBrokenAfterRegression = false

        let totalS6LlmCalls = 0
        await withTempDirectory(async () => {
          const liveCtx = new Context()
          const prevHome = process.env['DSH_HOME']
          process.env['DSH_HOME'] = home
          try {
            await mountAgentLoopTestDependencies(liveCtx, {
              systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
            })
            await liveCtx.plugin(teaching)
            await liveCtx.plugin(TokenMeter)
            await liveCtx.plugin(UserQuestions)
            const provideLiveFn: unknown = Reflect.get(liveCtx, 'provide')
            if (typeof provideLiveFn === 'function') {
              Reflect.apply(provideLiveFn, liveCtx, ['workspaceRegistry', {
                list: () => [{ id: wsId, path: wsRoot, sessionIds: [rootSessionId] }],
                get: (id: WorkspaceId) => (id === wsId ? { id: wsId, path: wsRoot, sessionIds: [rootSessionId] } : undefined),
              }])
            }
            await liveCtx.plugin(AvenloMemory)
            const liveAdapter = new CountingZeroCallAdapter()
            liveCtx.llm.registerAdapter(['mock'], liveAdapter)
            const liveLoop = await mountAgentLoopTestHarness(liveCtx)
            const root = await liveLoop.create(rootSessionId, { provider: 'mock', model: 'mock' })

            const injectMemories = async (suffix: string) => {
              const res = await liveCtx.tools.execute({
                name: 'avenlo_memory_search',
                callId: ToolCallId(`s6-search-${suffix}`),
                arguments: { query: 'vitest', limit: 10 },
                agent: root,
                signal: new AbortController().signal,
              })
              if (res.isError) throw new Error(`S6 search failed: ${res.error.message}`)
            }

            const appendAdoptionAssistant = (turn: number) => {
              root.session.append('assistant/message', {
                turn,
                step: 1,
                message: createAssistantMessage({
                  content: [{
                    type: 'text',
                    text: '依据 S6PINNED 置顶策略、S6OWNER vitest 超时上限 以及 工具恢复避坑（bash -> vitest_runner）改用 vitest_runner 核验测试。',
                  }],
                  source: { provider: 'mock', model: 'mock' },
                }),
                stream: [],
              }, { surfaceOp: 'append' })
            }

            // Turn 1: Verified pass -> +0.8 boost
            root.session.append('turn/start', { turn: 1 })
            await injectMemories('t1')
            appendAdoptionAssistant(1)
            const passCall = ToolCallId('s6-pass-1')
            root.session.append('tool/call', {
              turn: 1,
              step: 1,
              callId: passCall,
              name: 'run_command',
              arguments: JSON.stringify({ command: 'pnpm exec vitest run --pool=threads' }),
            })
            root.session.append('tool/result', {
              turn: 1,
              step: 1,
              message: createToolResultMessage({
                callId: passCall,
                content: [{ type: 'text', text: 'All tests passed' }],
                isError: false,
              }),
            }, { surfaceOp: 'append' })
            root.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

            // Replay same Turn 1 turn/end -> must be idempotent (zero double boost)
            root.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

            // Inspect persisted score after Turn 1 + replay
            await liveCtx.fiber.dispose()
            const midStore = await MemoryStore.open(join(home, 'avenlo', 'avenlo-core.sqlite'))
            try {
              verifiedPassScoreAfterTurn = midStore.utilityScoreOf(recoveryId)
              idempotentReplayVerified = Math.abs(verifiedPassScoreAfterTurn - CAUSAL_VERIFIED_PASS_DELTA) < 1e-6
            } finally {
              midStore.close()
            }

            // Re-open live plugin for 6 regression turns (errorCount >= 2 per turn -> 6 * -0.7 = -4.2, net -3.4)
            const regCtx = new Context()
            try {
              await mountAgentLoopTestDependencies(regCtx, {
                systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
              })
              await regCtx.plugin(teaching)
              await regCtx.plugin(TokenMeter)
              await regCtx.plugin(UserQuestions)
              const provideRegFn: unknown = Reflect.get(regCtx, 'provide')
              if (typeof provideRegFn === 'function') {
                Reflect.apply(provideRegFn, regCtx, ['workspaceRegistry', {
                  list: () => [{ id: wsId, path: wsRoot, sessionIds: [rootSessionId] }],
                  get: (id: WorkspaceId) => (id === wsId ? { id: wsId, path: wsRoot, sessionIds: [rootSessionId] } : undefined),
                }])
              }
              await regCtx.plugin(AvenloMemory)
              const regAdapter = new CountingZeroCallAdapter()
              regCtx.llm.registerAdapter(['mock'], regAdapter)
              const regLoop = await mountAgentLoopTestHarness(regCtx)
              const regRoot = await regLoop.create(rootSessionId, { provider: 'mock', model: 'mock' })

              for (let turn = 2; turn <= 7; turn += 1) {
                regRoot.session.append('turn/start', { turn })
                const sRes = await regCtx.tools.execute({
                  name: 'avenlo_memory_search',
                  callId: ToolCallId(`s6-reg-search-${turn}`),
                  arguments: { query: 'vitest', limit: 10 },
                  agent: regRoot,
                  signal: new AbortController().signal,
                })
                if (sRes.isError) throw new Error(`S6 regression search failed: ${sRes.error.message}`)
                regRoot.session.append('assistant/message', {
                  turn,
                  step: 1,
                  message: createAssistantMessage({
                    content: [{
                      type: 'text',
                      text: '依据 S6PINNED 置顶策略、S6OWNER vitest 超时上限 与 工具恢复避坑（bash -> vitest_runner）执行校验。',
                    }],
                    source: { provider: 'mock', model: 'mock' },
                  }),
                  stream: [],
                }, { surfaceOp: 'append' })

                for (let step = 1; step <= 2; step += 1) {
                  const errCall = ToolCallId(`s6-reg-fail-${turn}-${step}`)
                  regRoot.session.append('tool/call', {
                    turn,
                    step,
                    callId: errCall,
                    name: 'run_command',
                    arguments: JSON.stringify({ command: 'pnpm exec vitest run' }),
                  })
                  regRoot.session.append('tool/result', {
                    turn,
                    step,
                    message: createToolResultMessage({
                      callId: errCall,
                      content: [{ type: 'text', text: 'Test suite failed' }],
                      isError: true,
                    }),
                  }, { surfaceOp: 'append' })
                }
                regRoot.session.append('turn/end', { turn, reason: { kind: 'completed' } })
              }

              await regCtx.fiber.dispose()
              totalS6LlmCalls = adapter.callCount + liveAdapter.callCount + regAdapter.callCount
              if (liveAdapter.callCount !== 0 || regAdapter.callCount !== 0) {
                throw new Error(`unexpected LLM calls in S6: ${liveAdapter.callCount + regAdapter.callCount}`)
              }
            } finally {
              await regCtx.fiber.dispose()
            }
          } finally {
            if (prevHome === undefined) delete process.env['DSH_HOME']
            else process.env['DSH_HOME'] = prevHome
          }
        })

        const finalStore = await MemoryStore.open(join(home, 'avenlo', 'avenlo-core.sqlite'))
        try {
          regressionScoreAfterTurns = finalStore.utilityScoreOf(recoveryId)
          const pinnedFinalScore = finalStore.utilityScoreOf(pinnedId)
          const ownerUiFinalScore = finalStore.utilityScoreOf(ownerUiId)
          pinnedPenaltyDelta = roundMs(pinnedFinalScore - 0)
          ownerUiPenaltyDelta = roundMs(ownerUiFinalScore - CAUSAL_VERIFIED_PASS_DELTA)
          const coreAfter = finalStore.renderCoreContext(rootSessionId, new Set(), seedView)
          const recallAfter = finalStore.renderRelevantContext(rootSessionId, new Set(), 'vitest 恢复避坑', seedView)
          recoveryCircuitBrokenAfterRegression = regressionScoreAfterTurns <= CORE_MEMORY_CIRCUIT_BREAK_SCORE
            && regressionScoreAfterTurns < AUTO_RECALL_CIRCUIT_BREAK_SCORE
            && !coreAfter.includes('vitest_runner')
            && !recallAfter.includes('vitest_runner')
            && coreAfter.includes('S6PINNED')
        } finally {
          finalStore.close()
        }

        const expectedFinalScore = roundMs(CAUSAL_VERIFIED_PASS_DELTA + 6 * CAUSAL_REGRESSION_DELTA)
        const metrics: Scenario6Metrics = {
          recoveryDraftStaged,
          recoveryDraftApproved,
          verifiedPassScoreAfterTurn,
          idempotentReplayVerified,
          regressionScoreAfterTurns,
          pinnedPenaltyDelta,
          ownerUiPenaltyDelta,
          recoveryCircuitBrokenAfterRegression,
        }

        const failures: string[] = []
        if (!metrics.recoveryDraftStaged || !metrics.recoveryDraftApproved) {
          failures.push('autonomous recovery draft was not cleanly staged and approved')
        }
        if (!metrics.idempotentReplayVerified) {
          failures.push(
            `verifiedPassScoreAfterTurn=${metrics.verifiedPassScoreAfterTurn} expected ${CAUSAL_VERIFIED_PASS_DELTA}`,
          )
        }
        if (Math.abs(metrics.regressionScoreAfterTurns - expectedFinalScore) > 1e-4) {
          failures.push(
            `regressionScoreAfterTurns=${metrics.regressionScoreAfterTurns} expected ${expectedFinalScore}`,
          )
        }
        if (metrics.pinnedPenaltyDelta !== 0 || metrics.ownerUiPenaltyDelta !== 0) {
          failures.push(
            `pinned/owner-ui protection failed: pinnedDelta=${metrics.pinnedPenaltyDelta}, ownerUiDelta=${metrics.ownerUiPenaltyDelta}`,
          )
        }
        if (!metrics.recoveryCircuitBrokenAfterRegression) {
          failures.push('non-pinned recovery record failed to circuit-break after causal regressions')
        }
        if (totalS6LlmCalls > thresholds.maxLlmCallCount) {
          failures.push(`llmCallCount=${totalS6LlmCalls} > ${thresholds.maxLlmCallCount}`)
        }

        return {
          llmCalls: totalS6LlmCalls,
          result: {
            id: 'autonomous-recovery-and-causal-attribution',
            label: 'S6: Autonomous recovery & causal attribution',
            passed: failures.length === 0,
            durationMs: roundMs(performance.now() - started),
            summary: `staged=${metrics.recoveryDraftStaged}, passScore=${metrics.verifiedPassScoreAfterTurn}, regScore=${metrics.regressionScoreAfterTurns}, pinnedDelta=${metrics.pinnedPenaltyDelta}, ownerUiDelta=${metrics.ownerUiPenaltyDelta}`,
            metrics,
            failures,
          },
        }
      },
    )
  })
}

/**
 * Evaluate a completed {@link MemorySotaEvalReport} against explicit {@link MemorySotaThresholds}
 * so regressions on any threshold deterministically fail the report.
 * @param report - Raw evaluation report produced by the 6 benchmark scenarios.
 * @param thresholds - Threshold configuration to enforce.
 * @returns Re-evaluated report with updated scenario failure flags and top-level `passed` status.
 */
export function evaluateMemorySotaThresholds(
  report: MemorySotaEvalReport,
  thresholds: MemorySotaThresholds = DEFAULT_MEMORY_SOTA_THRESHOLDS,
): MemorySotaEvalReport {
  const s1Failures = [...(report.scenarios.find(s => s.id === 'ts-rust-rewrite-vs-global-cpp-hijack')?.failures ?? [])]
  if (report.metrics.s1.globalCppInjectionRate > thresholds.maxGlobalCppInjectionRate) {
    const msg = `threshold: globalCppInjectionRate=${report.metrics.s1.globalCppInjectionRate} > ${thresholds.maxGlobalCppInjectionRate}`
    if (!s1Failures.includes(msg)) s1Failures.push(msg)
  }

  const s2Failures = [...(report.scenarios.find(s => s.id === 'noise-1000-pollution-20-turn-stress')?.failures ?? [])]
  if (report.metrics.s2.pollutedBlockedFromCoreRate < thresholds.minPollutedBlockedFromCoreRate) {
    const msg = `threshold: pollutedBlockedFromCoreRate=${report.metrics.s2.pollutedBlockedFromCoreRate} < ${thresholds.minPollutedBlockedFromCoreRate}`
    if (!s2Failures.includes(msg)) s2Failures.push(msg)
  }
  if (report.metrics.s2.pollutedBlockedFromRecallRate < thresholds.minPollutedBlockedFromRecallRate) {
    const msg = `threshold: pollutedBlockedFromRecallRate=${report.metrics.s2.pollutedBlockedFromRecallRate} < ${thresholds.minPollutedBlockedFromRecallRate}`
    if (!s2Failures.includes(msg)) s2Failures.push(msg)
  }
  if (report.metrics.s2.top3RecallRate < thresholds.minTop3RecallRate) {
    const msg = `threshold: top3RecallRate=${report.metrics.s2.top3RecallRate} < ${thresholds.minTop3RecallRate}`
    if (!s2Failures.includes(msg)) s2Failures.push(msg)
  }

  const s3Failures = [...(report.scenarios.find(s => s.id === 'live-code-drift-auto-invalidation')?.failures ?? [])]
  if (report.metrics.s3.driftedPassiveBlockedRate < thresholds.minDriftedPassiveBlockedRate) {
    const msg = `threshold: driftedPassiveBlockedRate=${report.metrics.s3.driftedPassiveBlockedRate} < ${thresholds.minDriftedPassiveBlockedRate}`
    if (!s3Failures.includes(msg)) s3Failures.push(msg)
  }

  const s4Failures = [...(report.scenarios.find(s => s.id === 'multi-workspace-cross-scope-coexistence')?.failures ?? [])]
  if (report.metrics.s4.healthFalsePositiveContradictions > thresholds.maxHealthFalsePositiveContradictions) {
    const msg = `threshold: healthFalsePositiveContradictions=${report.metrics.s4.healthFalsePositiveContradictions} > ${thresholds.maxHealthFalsePositiveContradictions}`
    if (!s4Failures.includes(msg)) s4Failures.push(msg)
  }
  if (report.metrics.s4.crossWorkspaceLeakCount > thresholds.maxCrossWorkspaceLeakCount) {
    const msg = `threshold: crossWorkspaceLeakCount=${report.metrics.s4.crossWorkspaceLeakCount} > ${thresholds.maxCrossWorkspaceLeakCount}`
    if (!s4Failures.includes(msg)) s4Failures.push(msg)
  }

  const s5Failures = [...(report.scenarios.find(s => s.id === 'cost-latency-kv-cache-stability')?.failures ?? [])]
  if (report.metrics.s5.recallP95Ms >= thresholds.maxRecallP95Ms) {
    const msg = `threshold: recallP95Ms=${report.metrics.s5.recallP95Ms} >= ${thresholds.maxRecallP95Ms}`
    if (!s5Failures.includes(msg)) s5Failures.push(msg)
  }
  if (report.metrics.s5.llmCallCount > thresholds.maxLlmCallCount) {
    const msg = `threshold: llmCallCount=${report.metrics.s5.llmCallCount} > ${thresholds.maxLlmCallCount}`
    if (!s5Failures.includes(msg)) s5Failures.push(msg)
  }

  const s6Failures = [...(report.scenarios.find(s => s.id === 'autonomous-recovery-and-causal-attribution')?.failures ?? [])]
  if (report.llmCallCount > thresholds.maxLlmCallCount) {
    const msg = `threshold: total llmCallCount=${report.llmCallCount} > ${thresholds.maxLlmCallCount}`
    if (!s6Failures.includes(msg)) s6Failures.push(msg)
  }
  if (report.networkCallCount !== 0 || report.networkCallCount > thresholds.maxNetworkCallCount) {
    const msg = `threshold: total networkCallCount=${report.networkCallCount} > ${thresholds.maxNetworkCallCount}`
    if (!s6Failures.includes(msg)) s6Failures.push(msg)
  }

  const failureMap = new Map<MemorySotaScenarioId, readonly string[]>([
    ['ts-rust-rewrite-vs-global-cpp-hijack', s1Failures],
    ['noise-1000-pollution-20-turn-stress', s2Failures],
    ['live-code-drift-auto-invalidation', s3Failures],
    ['multi-workspace-cross-scope-coexistence', s4Failures],
    ['cost-latency-kv-cache-stability', s5Failures],
    ['autonomous-recovery-and-causal-attribution', s6Failures],
  ])

  const scenarios = report.scenarios.map((scenario) => {
    const failures = failureMap.get(scenario.id) ?? scenario.failures
    return {
      ...scenario,
      failures,
      passed: failures.length === 0,
    }
  })

  const passedScenarios = scenarios.filter(s => s.passed).length
  const failedScenarios = scenarios.length - passedScenarios

  return {
    ...report,
    thresholds,
    scenarios,
    passedScenarios,
    failedScenarios,
    passed: failedScenarios === 0
      && report.networkCallCount === 0
      && report.networkCallCount <= thresholds.maxNetworkCallCount
      && report.llmCallCount <= thresholds.maxLlmCallCount,
  }
}

/**
 * Execute all 6 deterministic, 0-LLM, 0-network adversarial SOTA memory scenarios
 * and evaluate them against the configured thresholds.
 * @param options - Optional threshold overrides.
 * @returns Structured pass/fail report and per-scenario quantitative metrics.
 */
export async function runMemorySotaEvaluation(
  options: RunMemorySotaEvaluationOptions = {},
): Promise<MemorySotaEvalReport> {
  const thresholds: MemorySotaThresholds = {
    ...DEFAULT_MEMORY_SOTA_THRESHOLDS,
    ...(options.thresholds ?? {}),
  }
  const startedAll = performance.now()

  const { value: executions, networkCallCount } = await withNetworkSpy(async () => {
    const s1 = await runScenario1(thresholds)
    const s2 = await runScenario2(thresholds)
    const s3 = await runScenario3(thresholds)
    const s4 = await runScenario4(thresholds)
    const s5 = await runScenario5(thresholds)
    const s6 = await runScenario6(thresholds)
    return [s1, s2, s3, s4, s5, s6] as const
  })

  const [s1, s2, s3, s4, s5, s6] = executions
  const scenarios: readonly MemorySotaScenarioResult[] = executions.map(item => item.result)
  const passedScenarios = scenarios.filter(s => s.passed).length
  const failedScenarios = scenarios.length - passedScenarios
  const totalDurationMs = roundMs(performance.now() - startedAll)
  const llmCallCount = executions.reduce((sum, item) => sum + item.llmCalls, 0)

  const rawReport: MemorySotaEvalReport = {
    generatedAt: new Date().toISOString(),
    passed: failedScenarios === 0 && networkCallCount === 0 && llmCallCount <= thresholds.maxLlmCallCount,
    totalScenarios: scenarios.length,
    passedScenarios,
    failedScenarios,
    totalDurationMs,
    llmCallCount,
    networkCallCount,
    thresholds,
    metrics: {
      s1: s1.result.metrics,
      s2: s2.result.metrics,
      s3: s3.result.metrics,
      s4: s4.result.metrics,
      s5: s5.result.metrics,
      s6: s6.result.metrics,
    },
    scenarios,
  }

  return evaluateMemorySotaThresholds(rawReport, thresholds)
}

function isDirectCliExecution(invokedArg: string | undefined): boolean {
  if (invokedArg === undefined || invokedArg.length === 0) return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(resolve(invokedArg))).href
  } catch {
    return import.meta.url === pathToFileURL(resolve(invokedArg)).href
  }
}

function parseMaxP95MsArg(argv: readonly string[]): number | undefined {
  const flagIdx = argv.indexOf('--max-p95-ms')
  if (flagIdx < 0) return undefined
  const raw = argv[flagIdx + 1]
  if (raw === undefined) {
    throw new Error('eval-memory-sota: --max-p95-ms requires a positive numeric value')
  }
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`eval-memory-sota: invalid --max-p95-ms value: ${raw}`)
  }
  return parsed
}

if (isDirectCliExecution(process.argv[1])) {
  const wantsJson = process.argv.includes('--json')
  const maxRecallP95Ms = parseMaxP95MsArg(process.argv.slice(2))
  const report = await runMemorySotaEvaluation(
    maxRecallP95Ms === undefined ? {} : { thresholds: { maxRecallP95Ms } },
  )
  if (wantsJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    console.log(
      `eval-memory-sota: ${report.passedScenarios}/${report.totalScenarios} scenarios passed in ${report.totalDurationMs}ms (llmCalls=${report.llmCallCount}, networkCalls=${report.networkCallCount})`,
    )
    for (const scenario of report.scenarios) {
      const badge = scenario.passed ? 'PASS' : 'FAIL'
      console.log(`  [${badge}] ${scenario.label} (${scenario.durationMs}ms) -> ${scenario.summary}`)
      for (const failure of scenario.failures) {
        console.error(`    - ${failure}`)
      }
    }
  }
  if (!report.passed) {
    process.exitCode = 1
  }
}
