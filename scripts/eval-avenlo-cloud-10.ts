/**
 * G1 10-task real-cloud multi-model two-arm benchmark harness (`baseline-dsh-standard` vs
 * `avenlo-super-agent`), enforcing session-frozen `tools[]` KV-cache stability, single-source
 * reference pricing, `--max-usd` hard spend ceiling, `--dry-run`, `--help`, and `--json`.
 *
 * Run directly:
 *   `pnpm exec tsx scripts/eval-avenlo-cloud-10.ts --help`
 *   `pnpm exec tsx scripts/eval-avenlo-cloud-10.ts --dry-run --json`
 *   `pnpm exec tsx scripts/eval-avenlo-cloud-10.ts --provider deepseek-official --max-usd 5.0 --json`
 *
 * @module scripts/eval-avenlo-cloud-10
 */

import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  estimateModelReferenceCost,
  TOKEN_USAGE_PRICING_VERSION,
} from '../packages/avenlo/companion/src/token-usage-types.ts'

/** Canonical task categories required by G1 (4 code-edit + 3 debug + 3 analysis = 10). */
export type Cloud10Category = 'code-edit' | 'debug' | 'analysis'

/** Paired benchmark arms comparing native DSH 0.4 `standard` vs Avenlo `super-agent`. */
export type CloudEvalArm = 'baseline-dsh-standard' | 'avenlo-super-agent'

/** Supported cloud and local model providers aligned with `packages/bundle/web-app/avenlo.patch.yml`. */
export type CloudProviderId =
  | 'deepseek-official'
  | 'openai'
  | 'anthropic'
  | 'aliyun-bailian'
  | 'google'
  | 'zai-coding-cn'
  | 'ollama'

/** Execution status of one task/arm run. */
export type CloudArmRunStatus = 'completed' | 'aborted-budget' | 'error' | 'dry-run'

/** Wire protocol spoken by one provider endpoint. */
export type ProviderProtocol = 'openai-completions' | 'anthropic-messages'

/** Provider endpoint metadata containing only environment variable names (never credential values). */
export interface CloudProviderSpec {
  readonly id: CloudProviderId
  readonly displayName: string
  readonly protocol: ProviderProtocol
  readonly baseURL: string
  readonly apiKeyEnv: string | null
  readonly defaultModel: string
  readonly defaultAuxModel: string
}

/** Minimal tool schema definition frozen at Turn 1 for KV-cache conservation checks. */
export interface CloudToolSpec {
  readonly name: string
  readonly description: string
  readonly parameters: Readonly<Record<string, unknown>>
}

/** One G1 composite engineering benchmark task. */
export interface Cloud10Task {
  readonly id: string
  readonly category: Cloud10Category
  readonly title: string
  readonly prompt: string
  readonly targetFiles: readonly string[]
  readonly requiredAnswerTerms: readonly string[]
  readonly maxTurns: number
}

/** Exact or estimated token counters for one LLM call or aggregated task arm run. */
export interface CloudTokenCounts {
  readonly inputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
}

/** Pricing lookup result linking back to the repository's reference table when available. */
export interface CloudCostLookup {
  readonly usd: number | null
  readonly source: 'companion-table' | 'supplemental-table' | 'local-free' | 'unknown'
}

/** Hard budget-cap check computed prior to dispatching each cloud request. */
export interface BudgetGuardResult {
  readonly allowed: boolean
  readonly spentUsd: number
  readonly projectedNextUsd: number
  readonly maxUsd: number
  readonly projectedTotalUsd: number
  readonly reason?: string
}

/** Collected telemetry for one `(task, arm)` execution. */
export interface CloudTaskArmMetrics {
  readonly taskId: string
  readonly category: Cloud10Category
  readonly arm: CloudEvalArm
  readonly status: CloudArmRunStatus
  readonly turns: number
  readonly firstPassRate: number
  readonly totalUsd: number
  readonly kvCacheHitRate: number
  readonly toolsDigest: string
  readonly toolsDigestDrift: number
  readonly toolCount: number
  readonly tokens: CloudTokenCounts
  readonly durationMs: number
  readonly costSource: CloudCostLookup['source']
  readonly error?: string
}

/** Acceptance thresholds defining the G1 target in `GOALS.md`. */
export interface Cloud10Thresholds {
  readonly minStepReduction: number
  readonly minCostReduction: number
  readonly minFirstPassDelta: number
  readonly maxToolsDigestDrift: number
  readonly maxAvenloToolCount: number
}

/** Two-arm aggregated metrics and relative delta (`avenlo-super-agent` vs `baseline-dsh-standard`). */
export interface Cloud10ArmComparison {
  readonly pairedTasks: number
  readonly baselineAvgTurns: number
  readonly avenloAvgTurns: number
  readonly stepReduction: number
  readonly baselineFirstPassRate: number
  readonly avenloFirstPassRate: number
  readonly firstPassDelta: number
  readonly baselineTotalUsd: number
  readonly avenloTotalUsd: number
  readonly costReduction: number
  readonly baselineAvgKvCacheHitRate: number
  readonly avenloAvgKvCacheHitRate: number
  readonly totalToolsDigestDrift: number
  readonly maxAvenloToolCount: number
}

/** Final G1 threshold verdict (explicitly `not-evaluated-dry-run` under `--dry-run`). */
export interface G1GateEvaluation {
  readonly status: 'pass' | 'fail' | 'not-evaluated-dry-run'
  readonly passed: boolean
  readonly thresholds: Cloud10Thresholds
  readonly failures: readonly string[]
}

/** Validation summary emitted for task definitions and frozen arm tool catalogs. */
export interface Cloud10TaskValidationResult {
  readonly ok: boolean
  readonly totalTasks: number
  readonly categoryCounts: Readonly<Record<Cloud10Category, number>>
  readonly baselineToolCount: number
  readonly avenloToolCount: number
  readonly issues: readonly string[]
}

/** Parsed CLI flags for `scripts/eval-avenlo-cloud-10.ts`. */
export interface Cloud10CliOptions {
  readonly help: boolean
  readonly dryRun: boolean
  readonly json: boolean
  readonly provider: CloudProviderId
  readonly model: string
  readonly maxUsd: number
  readonly caseIds?: readonly string[]
  readonly outDir?: string
}

/** Structured report emitted by `--json` and returned by evaluation entry points. */
export interface Cloud10EvalReport {
  readonly schemaVersion: 'avenlo-cloud-10/v1'
  readonly generatedAt: string
  readonly mode: 'dry-run' | 'live'
  readonly pricingTableVersion: string
  readonly provider: CloudProviderId
  readonly model: string
  readonly maxUsd: number
  readonly spentUsd: number
  readonly budgetAborted: boolean
  readonly validation: Cloud10TaskValidationResult
  readonly comparison: Cloud10ArmComparison
  readonly g1Gate: G1GateEvaluation
  readonly results: readonly CloudTaskArmMetrics[]
}

/** Default hard spending cap in USD (`--max-usd`, default `5.0`). */
export const DEFAULT_CLOUD_10_MAX_USD = 5.0

/** Default G1 target thresholds from `GOALS.md`. */
export const DEFAULT_CLOUD_10_THRESHOLDS: Cloud10Thresholds = {
  minStepReduction: 0.25,
  minCostReduction: 0.20,
  minFirstPassDelta: 0,
  maxToolsDigestDrift: 0,
  maxAvenloToolCount: 30,
}

/** Required category distribution across the 10 built-in composite tasks. */
export const CLOUD_10_CATEGORY_QUOTAS: Readonly<Record<Cloud10Category, number>> = {
  'code-edit': 4,
  debug: 3,
  analysis: 3,
}

/** Supported cloud and local providers aligned with `packages/bundle/web-app/avenlo.patch.yml`. */
export const CLOUD_PROVIDER_REGISTRY: Readonly<Record<CloudProviderId, CloudProviderSpec>> = {
  'deepseek-official': {
    id: 'deepseek-official',
    displayName: 'DeepSeek',
    protocol: 'openai-completions',
    baseURL: 'https://api.deepseek.com/v1',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    defaultModel: 'deepseek-chat',
    defaultAuxModel: 'deepseek-flash',
  },
  openai: {
    id: 'openai',
    displayName: 'OpenAI',
    protocol: 'openai-completions',
    baseURL: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    defaultModel: 'gpt-4o-mini',
    defaultAuxModel: 'gpt-5-mini',
  },
  anthropic: {
    id: 'anthropic',
    displayName: 'Anthropic',
    protocol: 'anthropic-messages',
    baseURL: 'https://api.anthropic.com/v1',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    defaultModel: 'claude-sonnet-4-20250514',
    defaultAuxModel: 'claude-haiku-4-5',
  },
  'aliyun-bailian': {
    id: 'aliyun-bailian',
    displayName: '阿里云百炼',
    protocol: 'openai-completions',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    defaultModel: 'qwen-plus',
    defaultAuxModel: 'qwen-flash',
  },
  google: {
    id: 'google',
    displayName: 'Google Gemini',
    protocol: 'openai-completions',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKeyEnv: 'GEMINI_API_KEY',
    defaultModel: 'gemini-2.5-flash',
    defaultAuxModel: 'gemini-2.5-flash',
  },
  'zai-coding-cn': {
    id: 'zai-coding-cn',
    displayName: '智谱 Z.AI',
    protocol: 'openai-completions',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    apiKeyEnv: 'ZHIPU_API_KEY',
    defaultModel: 'glm-4.5-air',
    defaultAuxModel: 'glm-4-flash',
  },
  ollama: {
    id: 'ollama',
    displayName: 'Ollama (Local)',
    protocol: 'openai-completions',
    baseURL: 'http://127.0.0.1:11434/v1',
    apiKeyEnv: null,
    defaultModel: 'qwen2.5-coder:14b',
    defaultAuxModel: 'qwen2.5-coder:7b',
  },
}

interface SupplementalRate {
  readonly pattern: RegExp
  readonly input: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly output: number
}

const SUPPLEMENTAL_EVAL_RATES: readonly SupplementalRate[] = [
  { pattern: /(?:^|\/)deepseek-(?:v4-)?flash/iu, input: 0.14, cacheRead: 0.035, cacheWrite: 0.14, output: 0.56 },
  { pattern: /(?:^|\/)gpt-5-mini/iu, input: 0.25, cacheRead: 0.06, cacheWrite: 0.25, output: 2.0 },
  { pattern: /(?:^|\/)gpt-4\.1-mini/iu, input: 0.4, cacheRead: 0.1, cacheWrite: 0.4, output: 1.6 },
  { pattern: /(?:^|\/)gemini-2\.0-flash/iu, input: 0.1, cacheRead: 0.025, cacheWrite: 0.1, output: 0.4 },
  { pattern: /(?:^|\/)glm-4\.5-air/iu, input: 0.11, cacheRead: 0.03, cacheWrite: 0.11, output: 0.44 },
  { pattern: /(?:^|\/)glm-4-flash/iu, input: 0.02, cacheRead: 0.005, cacheWrite: 0.02, output: 0.02 },
]

/** 10 high-discrimination composite engineering tasks (4 code-edit + 3 debug + 3 analysis). */
export const CLOUD_10_TASKS: readonly Cloud10Task[] = [
  {
    id: 'C01',
    category: 'code-edit',
    title: '跨文件重构：收敛工具参数诊断契约',
    prompt: 'Inspect `packages/avenlo/explain/src/tool-call-diagnostics.ts` and `packages/avenlo/graph/src/patch.ts`, then propose a minimal cross-file refactor plan extracting shared schema mismatch formatting without duplicating error codes.',
    targetFiles: [
      'packages/avenlo/explain/src/tool-call-diagnostics.ts',
      'packages/avenlo/graph/src/patch.ts',
    ],
    requiredAnswerTerms: ['tool-call-diagnostics', 'patch', 'schema'],
    maxTurns: 8,
  },
  {
    id: 'C02',
    category: 'code-edit',
    title: '接口字段同步：核对图谱补丁字段名与示例一致性',
    prompt: 'Read `packages/avenlo/graph/src/patch.ts` and `packages/avenlo/graph/src/index.ts`. Identify the exact edge endpoint fields accepted by `applyGraphPatch`, check whether tool descriptions match, and output the exact unified patch or field fix.',
    targetFiles: [
      'packages/avenlo/graph/src/patch.ts',
      'packages/avenlo/graph/src/index.ts',
    ],
    requiredAnswerTerms: ['applyGraphPatch', 'source', 'target'],
    maxTurns: 8,
  },
  {
    id: 'C03',
    category: 'code-edit',
    title: '类型契约修复：收紧辅助模型失败降级联合类型',
    prompt: 'Check `packages/avenlo/memory/src/ephemeral-llm-call.ts`. Explain the exact return status union (`BoundedEphemeralLlmStatus`) and show how `allowPrimaryFallback: false` prevents silent fallback to the primary model route.',
    targetFiles: ['packages/avenlo/memory/src/ephemeral-llm-call.ts'],
    requiredAnswerTerms: ['BoundedEphemeralLlmStatus', 'allowPrimaryFallback', 'unavailable'],
    maxTurns: 8,
  },
  {
    id: 'C04',
    category: 'code-edit',
    title: '定向补单测：设计预算账本幂等与退还用例',
    prompt: 'Inspect `packages/avenlo/memory/src/budget-ledger.ts` around `reserve` and `refund`. Output concise Vitest test cases covering idempotent `creditId` replay, over-budget denial, and refund floor clamping at zero.',
    targetFiles: ['packages/avenlo/memory/src/budget-ledger.ts'],
    requiredAnswerTerms: ['reserve', 'refund', 'creditId'],
    maxTurns: 8,
  },
  {
    id: 'D01',
    category: 'debug',
    title: '竞态/缓存失效定位：排查会话内工具表冻结约束',
    prompt: 'Inspect `packages/bundle/web-app/avenlo.patch.yml` and `scripts/avenlo-gates/preset-tool-scope.ts`. Trace how session-immutable `tools[]` preserves prefix KV-cache hit rate and pinpoint where accidental preset drift would break caching.',
    targetFiles: [
      'packages/bundle/web-app/avenlo.patch.yml',
      'scripts/avenlo-gates/preset-tool-scope.ts',
    ],
    requiredAnswerTerms: ['KV-cache', 'standard', 'super-agent'],
    maxTurns: 10,
  },
  {
    id: 'D02',
    category: 'debug',
    title: '配置回退链路排查：辅助模型缺失与日预算锁',
    prompt: 'Read `packages/avenlo/memory/src/ephemeral-llm-call.ts` and `packages/avenlo/memory/src/budget-ledger.ts`. Trace what happens when the auxiliary model slot is unavailable or budget is exhausted, confirming no silent fallback bills the primary route.',
    targetFiles: [
      'packages/avenlo/memory/src/ephemeral-llm-call.ts',
      'packages/avenlo/memory/src/budget-ledger.ts',
    ],
    requiredAnswerTerms: ['AUXILIARY_MODEL_UNAVAILABLE', 'skipped-budget', 'bg:aux'],
    maxTurns: 10,
  },
  {
    id: 'D03',
    category: 'debug',
    title: '边界输入崩溃修复：Windows NT 设备路径与代理对截断',
    prompt: 'Inspect `packages/avenlo/memory/src/internal-helpers.ts` and search for NT device prefix guards (`\\??\\` / `\\\\?\\`). Report the exact safe UTF-16 slicing helper and identify any missing edge cases.',
    targetFiles: ['packages/avenlo/memory/src/internal-helpers.ts'],
    requiredAnswerTerms: ['UTF-16', 'sliceSafeUtf16', 'internal-helpers'],
    maxTurns: 10,
  },
  {
    id: 'A01',
    category: 'analysis',
    title: '多文档事实核对：原则、目标与预设配置对齐检查',
    prompt: 'Cross-check `PRINCIPLES.md`, `GOALS.md`, and `packages/bundle/web-app/avenlo.patch.yml`. Verify default preset id, privacy locks (`disabled: true`), and auxiliary-model `sameProviderSiblings` coverage across providers.',
    targetFiles: [
      'PRINCIPLES.md',
      'GOALS.md',
      'packages/bundle/web-app/avenlo.patch.yml',
    ],
    requiredAnswerTerms: ['super-agent', 'disabled', 'sameProviderSiblings'],
    maxTurns: 8,
  },
  {
    id: 'A02',
    category: 'analysis',
    title: '带精确数字引文总结：G1/G6 基线数字与目标拆解',
    prompt: 'Read `GOALS.md` and `packages/avenlo/companion/src/token-usage-types.ts`. Summarize the G1 step/cost targets, G6 installer size baseline numbers, and the pricing table version with exact numbers and file citations.',
    targetFiles: [
      'GOALS.md',
      'packages/avenlo/companion/src/token-usage-types.ts',
    ],
    requiredAnswerTerms: ['25%', '20%', TOKEN_USAGE_PRICING_VERSION],
    maxTurns: 8,
  },
  {
    id: 'A03',
    category: 'analysis',
    title: '架构取舍对比：静态裁剪冻结工具表 vs 动态延迟加载',
    prompt: 'Compare static pre-session tool pruning (`<= 30` frozen tools) against dynamic runtime tool search/injection using evidence from `PRINCIPLES.md` and `packages/bundle/web-app/avenlo.patch.yml`. Cover KV-cache hits, Turn-1 tokens, and failure modes.',
    targetFiles: [
      'PRINCIPLES.md',
      'packages/bundle/web-app/avenlo.patch.yml',
    ],
    requiredAnswerTerms: ['KV-Cache', '30', 'avenlo_tools_search'],
    maxTurns: 8,
  },
]

function makeToolSpec(
  name: string,
  description: string,
  properties: Readonly<Record<string, unknown>>,
  required: readonly string[] = [],
): CloudToolSpec {
  return {
    name,
    description,
    parameters: { type: 'object', properties, required },
  }
}

const BASELINE_STANDARD_TOOLS: readonly CloudToolSpec[] = [
  makeToolSpec('read', 'Read one file range from the repository.', {
    path: { type: 'string' },
    startLine: { type: 'integer' },
    endLine: { type: 'integer' },
  }, ['path']),
  makeToolSpec('write', 'Propose writing one repository file (read-only in benchmark).', {
    path: { type: 'string' },
    content: { type: 'string' },
  }, ['path', 'content']),
  makeToolSpec('edit', 'Propose editing one repository file (read-only in benchmark).', {
    path: { type: 'string' },
    target: { type: 'string' },
    replacement: { type: 'string' },
  }, ['path', 'target', 'replacement']),
  makeToolSpec('glob', 'Match files under the repository by path prefix or substring.', {
    pattern: { type: 'string' },
    subdir: { type: 'string' },
  }, ['pattern']),
  makeToolSpec('grep', 'Search literal text inside repository source files.', {
    pattern: { type: 'string' },
    subdir: { type: 'string' },
  }, ['pattern']),
  makeToolSpec('pwsh', 'Simulated shell inspection (disabled for mutation in eval).', {
    command: { type: 'string' },
  }, ['command']),
  makeToolSpec('todo_write', 'Track task checklist items.', { items: { type: 'array' } }, ['items']),
  makeToolSpec('ask_user_question', 'Ask clarifying question when blocked.', { question: { type: 'string' } }, ['question']),
  makeToolSpec('web_search', 'Offline disabled web search placeholder.', { query: { type: 'string' } }, ['query']),
  makeToolSpec('web_fetch', 'Offline disabled web fetch placeholder.', { url: { type: 'string' } }, ['url']),
  makeToolSpec('skill', 'Load named skill instructions.', { name: { type: 'string' } }, ['name']),
  makeToolSpec('get_goal', 'Inspect current goal.', {}),
  makeToolSpec('create_goal', 'Create goal record.', { title: { type: 'string' } }, ['title']),
  makeToolSpec('update_goal', 'Update goal status.', { status: { type: 'string' } }, ['status']),
  makeToolSpec('subagent', 'Delegate isolated read-only check.', { prompt: { type: 'string' } }, ['prompt']),
  makeToolSpec('subagent_fork', 'Fork context for parallel analysis.', { prompt: { type: 'string' } }, ['prompt']),
  makeToolSpec('present', 'Present final structured artifact summary.', { summary: { type: 'string' } }, ['summary']),
]

const AVENLO_SUPER_AGENT_TOOLS: readonly CloudToolSpec[] = [
  ...BASELINE_STANDARD_TOOLS.filter(t => t.name !== 'subagent' && t.name !== 'subagent_fork' && t.name !== 'present'),
  makeToolSpec('avenlo_batch_read', 'Read up to 8 repository files in a single round-trip.', {
    paths: { type: 'array', items: { type: 'string' } },
    maxLinesPerFile: { type: 'integer' },
  }, ['paths']),
  makeToolSpec('avenlo_batch_search', 'Execute multiple literal searches in one parallel round-trip.', {
    queries: { type: 'array', items: { type: 'string' } },
    subdir: { type: 'string' },
  }, ['queries']),
  makeToolSpec('avenlo_code_outline', 'Extract exported symbols and line numbers across files.', {
    paths: { type: 'array', items: { type: 'string' } },
  }, ['paths']),
  makeToolSpec('avenlo_memory_search', 'Search local durable memories.', { query: { type: 'string' } }, ['query']),
  makeToolSpec('avenlo_memory_remember', 'Store verified durable decision or pitfall.', { text: { type: 'string' } }, ['text']),
  makeToolSpec('avenlo_memory_correct', 'Replace obsolete durable memory.', { id: { type: 'string' }, text: { type: 'string' } }, ['id', 'text']),
  makeToolSpec('avenlo_memory_forget', 'Forget memory and write zero-plaintext tombstone.', { id: { type: 'string' } }, ['id']),
  makeToolSpec('avenlo_kb_search', 'Search local knowledge index.', { query: { type: 'string' } }, ['query']),
  makeToolSpec('avenlo_kb_read', 'Read matched local knowledge passage.', { ref: { type: 'string' } }, ['ref']),
]

/** Static frozen tool catalog for each evaluated benchmark arm. */
export const CLOUD_EVAL_ARM_TOOLS: Readonly<Record<CloudEvalArm, readonly CloudToolSpec[]>> = {
  'baseline-dsh-standard': BASELINE_STANDARD_TOOLS,
  'avenlo-super-agent': AVENLO_SUPER_AGENT_TOOLS,
}

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, '..')
const BLOCKED_SECRET_NAMES = new Set(['.env', '.env.local', '.env.production', '.env.development'])
const MAX_TOOL_OUTPUT_CHARS = 6_000
const ESTIMATED_TOKENS_PER_CALL = 2_400

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readNum(obj: Record<string, unknown>, key: string): number {
  const val = obj[key]
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? Math.trunc(val) : 0
}

function isProviderId(value: string): value is CloudProviderId {
  return Object.hasOwn(CLOUD_PROVIDER_REGISTRY, value)
}

function sliceSafeUtf16(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text
  const cut = text.charCodeAt(maxUnits - 1)
  const end = cut >= 0xd800 && cut <= 0xdbff ? maxUnits - 1 : maxUnits
  return `${text.slice(0, end)}\n...[truncated]`
}

function isBlockedDevicePath(inputPath: string): boolean {
  const trimmed = inputPath.trim()
  return trimmed.startsWith('\\\\?\\')
    || trimmed.startsWith('\\\\.\\')
    || trimmed.startsWith('\\??\\')
    || trimmed.startsWith('/??/')
}

function resolveSafeRepoFile(repoRoot: string, rawPath: string): string | null {
  if (isBlockedDevicePath(rawPath) || rawPath.trim().length === 0) return null
  const normalizedRoot = resolve(repoRoot)
  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(normalizedRoot, rawPath)
  const rel = relative(normalizedRoot, candidate)
  if (rel.startsWith('..') || isAbsolute(rel)) return null
  const baseName = rel.split(/[\\/]/u).at(-1)?.toLowerCase() ?? ''
  if (BLOCKED_SECRET_NAMES.has(baseName)) return null
  return candidate
}

/**
 * Redact API keys, bearer tokens, and secret-shaped substrings from logs or JSON reports.
 * @param text - Raw message or error string.
 * @param secretValues - Optional active credential values to scrub verbatim.
 * @returns Sanitized text safe for terminal and `--json` output.
 */
export function redactSensitiveText(text: string, secretValues: readonly string[] = []): string {
  let out = text
  for (const secret of secretValues) {
    if (secret.length >= 6) out = out.split(secret).join('[REDACTED]')
  }
  return out
    .replace(/Bearer\s+[a-z0-9._\-+/=]{8,}/giu, 'Bearer [REDACTED]')
    .replace(/x-api-key['":\s=]+[a-z0-9._\-+/=]{8,}/giu, 'x-api-key: [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gu, '[REDACTED_KEY]')
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/gu, '[REDACTED_KEY]')
}

/** Compute a deterministic SHA-256 digest over a serialized tool catalog to detect KV-cache drift. */
export function computeToolsCatalogDigest(tools: readonly CloudToolSpec[]): string {
  return createHash('sha256').update(JSON.stringify(tools), 'utf8').digest('hex')
}

/**
 * Estimate USD cost for one call using the repository's single-source reference pricing table first,
 * falling back only to the small supplemental sibling rate table. Unknown models return `null`.
 */
export function estimateCallCostUsd(
  provider: string,
  model: string,
  counts: CloudTokenCounts,
): CloudCostLookup {
  if (provider === 'ollama') return { usd: 0, source: 'local-free' }
  const companion = estimateModelReferenceCost(provider, model, counts)
  if (companion !== null) return { usd: companion.usd, source: 'companion-table' }
  const haystack = `${provider}/${model}`
  const supplemental = SUPPLEMENTAL_EVAL_RATES.find(entry => entry.pattern.test(model) || entry.pattern.test(haystack))
  if (supplemental === undefined) return { usd: null, source: 'unknown' }
  const perMillion = 1_000_000
  const usd = (
    counts.inputTokens * supplemental.input
    + counts.cacheReadTokens * supplemental.cacheRead
    + counts.cacheWriteTokens * supplemental.cacheWrite
    + counts.outputTokens * supplemental.output
  ) / perMillion
  return { usd: round6(usd), source: 'supplemental-table' }
}

/** Verify that launching the next request stays within the `--max-usd` hard spend ceiling. */
export function checkBudgetGuard(
  spentUsd: number,
  projectedNextUsd: number,
  maxUsd: number,
): BudgetGuardResult {
  const safeSpent = Math.max(0, spentUsd)
  const safeNext = Math.max(0, projectedNextUsd)
  const projectedTotalUsd = round6(safeSpent + safeNext)
  if (!Number.isFinite(maxUsd) || maxUsd <= 0) {
    return {
      allowed: false,
      spentUsd: round6(safeSpent),
      projectedNextUsd: round6(safeNext),
      maxUsd,
      projectedTotalUsd,
      reason: 'max-usd must be a positive finite number',
    }
  }
  if (projectedTotalUsd > maxUsd) {
    return {
      allowed: false,
      spentUsd: round6(safeSpent),
      projectedNextUsd: round6(safeNext),
      maxUsd,
      projectedTotalUsd,
      reason: `projected spend $${projectedTotalUsd.toFixed(4)} exceeds --max-usd $${maxUsd.toFixed(4)}`,
    }
  }
  return {
    allowed: true,
    spentUsd: round6(safeSpent),
    projectedNextUsd: round6(safeNext),
    maxUsd,
    projectedTotalUsd,
  }
}

/** Validate built-in or caller-supplied G1 task definitions and arm tool catalogs. */
export function validateCloud10Tasks(
  tasks: readonly Cloud10Task[] = CLOUD_10_TASKS,
): Cloud10TaskValidationResult {
  const issues: string[] = []
  const categoryCounts: Record<Cloud10Category, number> = {
    'code-edit': 0,
    debug: 0,
    analysis: 0,
  }
  const seenIds = new Set<string>()
  for (const task of tasks) {
    if (seenIds.has(task.id)) issues.push(`duplicate task id: ${task.id}`)
    seenIds.add(task.id)
    categoryCounts[task.category] += 1
    if (task.title.trim().length === 0) issues.push(`task ${task.id} missing title`)
    if (task.prompt.trim().length === 0) issues.push(`task ${task.id} missing prompt`)
    if (task.targetFiles.length === 0) issues.push(`task ${task.id} missing targetFiles`)
    if (task.requiredAnswerTerms.length === 0) issues.push(`task ${task.id} missing requiredAnswerTerms`)
    if (!Number.isInteger(task.maxTurns) || task.maxTurns < 1) issues.push(`task ${task.id} invalid maxTurns`)
  }
  if (tasks.length !== 10) issues.push(`expected exactly 10 tasks, got ${tasks.length}`)
  for (const cat of ['code-edit', 'debug', 'analysis'] as const) {
    if (categoryCounts[cat] !== CLOUD_10_CATEGORY_QUOTAS[cat]) {
      issues.push(`category ${cat} expected ${CLOUD_10_CATEGORY_QUOTAS[cat]}, got ${categoryCounts[cat]}`)
    }
  }
  const avenloTools = CLOUD_EVAL_ARM_TOOLS['avenlo-super-agent']
  if (avenloTools.length > DEFAULT_CLOUD_10_THRESHOLDS.maxAvenloToolCount) {
    issues.push(`avenlo-super-agent tool count ${avenloTools.length} exceeds ${DEFAULT_CLOUD_10_THRESHOLDS.maxAvenloToolCount}`)
  }
  if (avenloTools.some(tool => tool.name === 'avenlo_tools_search')) {
    issues.push('avenlo-super-agent must not expose retired ghost tool avenlo_tools_search')
  }
  return {
    ok: issues.length === 0,
    totalTasks: tasks.length,
    categoryCounts,
    baselineToolCount: CLOUD_EVAL_ARM_TOOLS['baseline-dsh-standard'].length,
    avenloToolCount: avenloTools.length,
    issues,
  }
}

/** Evaluate aggregated two-arm comparison metrics against G1 acceptance thresholds. */
export function evaluateG1Gate(
  comparison: Cloud10ArmComparison,
  thresholds: Cloud10Thresholds = DEFAULT_CLOUD_10_THRESHOLDS,
  options: { readonly budgetAborted?: boolean; readonly dryRun?: boolean } = {},
): G1GateEvaluation {
  if (options.dryRun === true) {
    return { status: 'not-evaluated-dry-run', passed: true, thresholds, failures: [] }
  }
  const failures: string[] = []
  if (options.budgetAborted === true) failures.push('run aborted early by --max-usd budget guard')
  if (comparison.pairedTasks === 0) failures.push('zero paired tasks completed')
  if (comparison.stepReduction < thresholds.minStepReduction) {
    failures.push(`stepReduction=${comparison.stepReduction} < ${thresholds.minStepReduction}`)
  }
  if (comparison.costReduction < thresholds.minCostReduction) {
    failures.push(`costReduction=${comparison.costReduction} < ${thresholds.minCostReduction}`)
  }
  if (comparison.firstPassDelta < thresholds.minFirstPassDelta) {
    failures.push(`firstPassDelta=${comparison.firstPassDelta} < ${thresholds.minFirstPassDelta}`)
  }
  if (comparison.totalToolsDigestDrift > thresholds.maxToolsDigestDrift) {
    failures.push(`toolsDigestDrift=${comparison.totalToolsDigestDrift} > ${thresholds.maxToolsDigestDrift}`)
  }
  if (comparison.maxAvenloToolCount > thresholds.maxAvenloToolCount) {
    failures.push(`maxAvenloToolCount=${comparison.maxAvenloToolCount} > ${thresholds.maxAvenloToolCount}`)
  }
  return {
    status: failures.length === 0 ? 'pass' : 'fail',
    passed: failures.length === 0,
    thresholds,
    failures,
  }
}

/** Aggregate per-task arm measurements into the G1 comparative report. */
export function aggregateCloud10Comparison(
  results: readonly CloudTaskArmMetrics[],
  options: {
    readonly provider: CloudProviderId
    readonly model: string
    readonly maxUsd: number
    readonly spentUsd: number
    readonly budgetAborted: boolean
    readonly dryRun?: boolean
    readonly thresholds?: Partial<Cloud10Thresholds>
    readonly validation?: Cloud10TaskValidationResult
  },
): Cloud10EvalReport {
  const thresholds: Cloud10Thresholds = { ...DEFAULT_CLOUD_10_THRESHOLDS, ...(options.thresholds ?? {}) }
  const validation = options.validation ?? validateCloud10Tasks()
  const byTask = new Map<string, { baseline?: CloudTaskArmMetrics; avenlo?: CloudTaskArmMetrics }>()
  for (const row of results) {
    const entry = byTask.get(row.taskId) ?? {}
    if (row.arm === 'baseline-dsh-standard') entry.baseline = row
    else entry.avenlo = row
    byTask.set(row.taskId, entry)
  }
  const pairs: { readonly baseline: CloudTaskArmMetrics; readonly avenlo: CloudTaskArmMetrics }[] = []
  for (const pair of byTask.values()) {
    if (pair.baseline !== undefined && pair.avenlo !== undefined) {
      pairs.push({ baseline: pair.baseline, avenlo: pair.avenlo })
    }
  }
  const pairedTasks = pairs.length
  const mean = (values: readonly number[]): number => (values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length)
  const baselineAvgTurns = round4(mean(pairs.map(p => p.baseline.turns)))
  const avenloAvgTurns = round4(mean(pairs.map(p => p.avenlo.turns)))
  const stepReduction = baselineAvgTurns > 0 ? round4((baselineAvgTurns - avenloAvgTurns) / baselineAvgTurns) : 0
  const baselineFirstPassRate = round4(mean(pairs.map(p => p.baseline.firstPassRate)))
  const avenloFirstPassRate = round4(mean(pairs.map(p => p.avenlo.firstPassRate)))
  const firstPassDelta = round4(avenloFirstPassRate - baselineFirstPassRate)
  const baselineTotalUsd = round6(pairs.reduce((acc, p) => acc + p.baseline.totalUsd, 0))
  const avenloTotalUsd = round6(pairs.reduce((acc, p) => acc + p.avenlo.totalUsd, 0))
  const costReduction = baselineTotalUsd > 0 ? round4((baselineTotalUsd - avenloTotalUsd) / baselineTotalUsd) : 0
  const baselineAvgKvCacheHitRate = round4(mean(pairs.map(p => p.baseline.kvCacheHitRate)))
  const avenloAvgKvCacheHitRate = round4(mean(pairs.map(p => p.avenlo.kvCacheHitRate)))
  const totalToolsDigestDrift = results.reduce((acc, r) => acc + r.toolsDigestDrift, 0)
  const maxAvenloToolCount = results
    .filter(r => r.arm === 'avenlo-super-agent')
    .reduce((max, r) => Math.max(max, r.toolCount), 0)

  const comparison: Cloud10ArmComparison = {
    pairedTasks,
    baselineAvgTurns,
    avenloAvgTurns,
    stepReduction,
    baselineFirstPassRate,
    avenloFirstPassRate,
    firstPassDelta,
    baselineTotalUsd,
    avenloTotalUsd,
    costReduction,
    baselineAvgKvCacheHitRate,
    avenloAvgKvCacheHitRate,
    totalToolsDigestDrift,
    maxAvenloToolCount,
  }
  const g1Gate = evaluateG1Gate(comparison, thresholds, {
    budgetAborted: options.budgetAborted,
    dryRun: options.dryRun === true,
  })
  return {
    schemaVersion: 'avenlo-cloud-10/v1',
    generatedAt: new Date().toISOString(),
    mode: options.dryRun === true ? 'dry-run' : 'live',
    pricingTableVersion: TOKEN_USAGE_PRICING_VERSION,
    provider: options.provider,
    model: options.model,
    maxUsd: options.maxUsd,
    spentUsd: round6(options.spentUsd),
    budgetAborted: options.budgetAborted,
    validation,
    comparison,
    g1Gate,
    results,
  }
}

/** Return CLI help text following progressive-disclosure and actionable flag documentation. */
export function formatCloud10Help(): string {
  const providers = Object.keys(CLOUD_PROVIDER_REGISTRY).join(', ')
  return [
    'Usage: pnpm exec tsx scripts/eval-avenlo-cloud-10.ts [options]',
    '',
    'G1 10-task real-cloud two-arm benchmark: baseline-dsh-standard vs avenlo-super-agent.',
    '',
    'Options:',
    '  --help               Show this help text and exit',
    '  --dry-run            Validate 10 tasks, pricing lookup, budget cap, and JSON schema offline (0 network, $0)',
    '  --json               Emit machine-readable JSON scorecard',
    `  --provider <name>    Cloud/local provider (default: deepseek-official; choices: ${providers})`,
    '  --model <id>         Model identifier override (defaults to provider default)',
    `  --max-usd <N>        Hard spend ceiling in USD (default: ${DEFAULT_CLOUD_10_MAX_USD.toFixed(1)})`,
    '  --cases <ids>        Comma-separated task IDs subset (e.g. C01,D01,A01)',
    '  --out <dir>          Optional output directory to persist report.json',
    '',
    'Examples:',
    '  pnpm exec tsx scripts/eval-avenlo-cloud-10.ts --dry-run --json',
    '  pnpm exec tsx scripts/eval-avenlo-cloud-10.ts --provider openai --model gpt-4o-mini --max-usd 3.0 --json',
  ].join('\n')
}

function requireNextValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`eval-avenlo-cloud-10: ${flag} requires a value. Run with --help for usage.`)
  }
  return value
}

/** Parse CLI arguments strictly with signposting errors on invalid flags or budget values. */
export function parseCloud10Args(argv: readonly string[]): Cloud10CliOptions {
  let help = false
  let dryRun = false
  let json = false
  let provider: CloudProviderId = 'deepseek-official'
  let modelOverride: string | undefined
  let maxUsd = DEFAULT_CLOUD_10_MAX_USD
  let caseIds: readonly string[] | undefined
  let outDir: string | undefined

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined) continue
    switch (arg) {
      case '--help':
      case '-h':
        help = true
        break
      case '--dry-run':
        dryRun = true
        break
      case '--json':
        json = true
        break
      case '--provider': {
        const raw = requireNextValue(argv, i, '--provider')
        i += 1
        if (!isProviderId(raw)) {
          throw new Error(
            `eval-avenlo-cloud-10: unknown --provider "${raw}". Valid choices: ${Object.keys(CLOUD_PROVIDER_REGISTRY).join(', ')}.`,
          )
        }
        provider = raw
        break
      }
      case '--model':
        modelOverride = requireNextValue(argv, i, '--model')
        i += 1
        break
      case '--max-usd': {
        const raw = requireNextValue(argv, i, '--max-usd')
        i += 1
        const parsed = Number(raw)
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error(`eval-avenlo-cloud-10: invalid --max-usd "${raw}" (must be a positive number).`)
        }
        maxUsd = parsed
        break
      }
      case '--cases': {
        const raw = requireNextValue(argv, i, '--cases')
        i += 1
        const parsedIds = raw.split(',').map(s => s.trim().toUpperCase()).filter(s => s.length > 0)
        if (parsedIds.length === 0) {
          throw new Error('eval-avenlo-cloud-10: --cases must specify at least one task ID (e.g. C01,D01).')
        }
        caseIds = parsedIds
        break
      }
      case '--out':
        outDir = requireNextValue(argv, i, '--out')
        i += 1
        break
      default:
        throw new Error(`eval-avenlo-cloud-10: unknown option "${arg}". Run with --help for valid flags.`)
    }
  }

  return {
    help,
    dryRun,
    json,
    provider,
    model: modelOverride ?? CLOUD_PROVIDER_REGISTRY[provider].defaultModel,
    maxUsd,
    ...(caseIds === undefined ? {} : { caseIds }),
    ...(outDir === undefined ? {} : { outDir }),
  }
}

function selectTasks(caseIds?: readonly string[]): readonly Cloud10Task[] {
  if (caseIds === undefined) return CLOUD_10_TASKS
  const wanted = new Set(caseIds)
  const selected = CLOUD_10_TASKS.filter(task => wanted.has(task.id))
  const unknown = caseIds.filter(id => !CLOUD_10_TASKS.some(task => task.id === id))
  if (unknown.length > 0) {
    throw new Error(
      `eval-avenlo-cloud-10: unknown task ID(s): ${unknown.join(', ')}. Valid IDs: ${CLOUD_10_TASKS.map(t => t.id).join(', ')}.`,
    )
  }
  return selected
}

/** Build a zero-network, zero-cost dry-run report validating tasks, pricing lookup, and JSON schema. */
export function buildCloud10DryRunReport(options: Cloud10CliOptions): Cloud10EvalReport {
  const validation = validateCloud10Tasks(CLOUD_10_TASKS)
  const tasks = selectTasks(options.caseIds)
  const sampleTokens: CloudTokenCounts = { inputTokens: 1200, cacheReadTokens: 800, cacheWriteTokens: 0, outputTokens: 400 }
  const pricing = estimateCallCostUsd(options.provider, options.model, sampleTokens)
  const budgetProbe = checkBudgetGuard(0, pricing.usd ?? 0, options.maxUsd)
  if (!budgetProbe.allowed) {
    throw new Error(`eval-avenlo-cloud-10: budget guard check failed in dry-run: ${budgetProbe.reason ?? 'invalid cap'}`)
  }

  const results: CloudTaskArmMetrics[] = []
  for (const task of tasks) {
    for (const arm of ['baseline-dsh-standard', 'avenlo-super-agent'] as const) {
      const tools = CLOUD_EVAL_ARM_TOOLS[arm]
      const digest = computeToolsCatalogDigest(tools)
      results.push({
        taskId: task.id,
        category: task.category,
        arm,
        status: 'dry-run',
        turns: 0,
        firstPassRate: 0,
        totalUsd: 0,
        kvCacheHitRate: 0,
        toolsDigest: digest,
        toolsDigestDrift: 0,
        toolCount: tools.length,
        tokens: { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
        durationMs: 0,
        costSource: pricing.source,
      })
    }
  }
  return aggregateCloud10Comparison(results, {
    provider: options.provider,
    model: options.model,
    maxUsd: options.maxUsd,
    spentUsd: 0,
    budgetAborted: false,
    dryRun: true,
    validation,
  })
}

async function readSafeRepoSnippet(repoRoot: string, rawPath: string, startLine = 1, endLine = 220): Promise<string> {
  const resolved = resolveSafeRepoFile(repoRoot, rawPath)
  if (resolved === null) return `ERROR: blocked or invalid path "${rawPath}"`
  try {
    const info = await stat(resolved)
    if (!info.isFile()) return `ERROR: not a file "${rawPath}"`
    const content = await readFile(resolved, 'utf8')
    const lines = content.split(/\r?\n/u)
    const from = Math.max(1, startLine)
    const to = Math.min(lines.length, Math.max(from, endLine))
    const slice = lines.slice(from - 1, to).map((line, idx) => `${from + idx}: ${line}`).join('\n')
    return sliceSafeUtf16(slice, MAX_TOOL_OUTPUT_CHARS)
  } catch (error: unknown) {
    return `ERROR: unable to read "${rawPath}": ${error instanceof Error ? error.message : 'unknown error'}`
  }
}

async function searchRepoLiteral(repoRoot: string, query: string, subdir = '.'): Promise<string> {
  const targetDir = resolveSafeRepoFile(repoRoot, subdir)
  if (targetDir === null || query.trim().length === 0) return 'ERROR: invalid search parameters'
  const matches: string[] = []
  const queue = [targetDir]
  let visited = 0
  while (queue.length > 0 && visited < 120 && matches.length < 30) {
    const dir = queue.shift()
    if (dir === undefined) break
    let entries: string[]
    try {
      entries = await readdir(dir)
    } catch {
      continue
    }
    for (const name of entries) {
      if (name === 'node_modules' || name === '.git' || name === 'lib' || name === 'dsh-plugins') continue
      if (BLOCKED_SECRET_NAMES.has(name.toLowerCase())) continue
      const full = join(dir, name)
      let info
      try {
        info = await stat(full)
      } catch {
        continue
      }
      if (info.isDirectory()) {
        queue.push(full)
        continue
      }
      if (!info.isFile() || info.size > 200_000) continue
      visited += 1
      let text: string
      try {
        text = await readFile(full, 'utf8')
      } catch {
        continue
      }
      const lines = text.split(/\r?\n/u)
      for (let i = 0; i < lines.length && matches.length < 30; i += 1) {
        const line = lines[i] ?? ''
        if (line.includes(query)) {
          matches.push(`${relative(repoRoot, full)}:${i + 1}: ${sliceSafeUtf16(line.trim(), 160)}`)
        }
      }
    }
  }
  return matches.length === 0 ? `no matches for "${query}"` : matches.join('\n')
}

async function executeReadOnlyToolCall(
  repoRoot: string,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  switch (name) {
    case 'read': {
      const pathVal = typeof args['path'] === 'string' ? args['path'] : ''
      const start = readNum(args, 'startLine') || 1
      const end = readNum(args, 'endLine') || 220
      return readSafeRepoSnippet(repoRoot, pathVal, start, end)
    }
    case 'avenlo_batch_read': {
      const rawPaths = Array.isArray(args['paths']) ? args['paths'].filter((p): p is string => typeof p === 'string').slice(0, 8) : []
      const maxLines = Math.min(240, Math.max(40, readNum(args, 'maxLinesPerFile') || 160))
      const parts = await Promise.all(rawPaths.map(async p => `=== ${p} ===\n${await readSafeRepoSnippet(repoRoot, p, 1, maxLines)}`))
      return sliceSafeUtf16(parts.join('\n\n'), MAX_TOOL_OUTPUT_CHARS * 2)
    }
    case 'grep': {
      const pattern = typeof args['pattern'] === 'string' ? args['pattern'] : ''
      const subdir = typeof args['subdir'] === 'string' ? args['subdir'] : '.'
      return searchRepoLiteral(repoRoot, pattern, subdir)
    }
    case 'avenlo_batch_search': {
      const queries = Array.isArray(args['queries']) ? args['queries'].filter((q): q is string => typeof q === 'string').slice(0, 6) : []
      const subdir = typeof args['subdir'] === 'string' ? args['subdir'] : '.'
      const parts = await Promise.all(queries.map(async q => `=== query: ${q} ===\n${await searchRepoLiteral(repoRoot, q, subdir)}`))
      return sliceSafeUtf16(parts.join('\n\n'), MAX_TOOL_OUTPUT_CHARS * 2)
    }
    case 'avenlo_code_outline': {
      const rawPaths = Array.isArray(args['paths']) ? args['paths'].filter((p): p is string => typeof p === 'string').slice(0, 8) : []
      const blocks: string[] = []
      for (const p of rawPaths) {
        const snippet = await readSafeRepoSnippet(repoRoot, p, 1, 600)
        const outline = snippet.split('\n').filter(line => /\bexport\s+(?:async\s+)?(?:function|class|interface|type|const)\b/u.test(line))
        blocks.push(`=== ${p} ===\n${outline.slice(0, 40).join('\n') || '(no exported symbols found)'}`)
      }
      return sliceSafeUtf16(blocks.join('\n\n'), MAX_TOOL_OUTPUT_CHARS)
    }
    default:
      return `READ_ONLY_EVAL: tool "${name}" is simulated or read-only; return your grounded final answer using inspected files.`
  }
}

interface ParsedProviderReply {
  readonly text: string
  readonly toolCalls: readonly { readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> }[]
  readonly tokens: CloudTokenCounts
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    return isPlainRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function parseOpenAiReply(payload: unknown): ParsedProviderReply {
  if (!isPlainRecord(payload)) {
    return { text: '', toolCalls: [], tokens: { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 } }
  }
  const choices = Array.isArray(payload['choices']) ? payload['choices'] : []
  const first = isPlainRecord(choices[0]) ? choices[0] : {}
  const msg = isPlainRecord(first['message']) ? first['message'] : {}
  const text = typeof msg['content'] === 'string' ? msg['content'] : ''
  const rawCalls = Array.isArray(msg['tool_calls']) ? msg['tool_calls'] : []
  const toolCalls: { readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> }[] = []
  for (let idx = 0; idx < rawCalls.length; idx += 1) {
    const call: unknown = rawCalls[idx]
    if (!isPlainRecord(call)) continue
    const fn = isPlainRecord(call['function']) ? call['function'] : {}
    const name = typeof fn['name'] === 'string' ? fn['name'] : ''
    if (name.length === 0) continue
    const id = typeof call['id'] === 'string' ? call['id'] : `call_${idx + 1}`
    const argStr = typeof fn['arguments'] === 'string' ? fn['arguments'] : '{}'
    toolCalls.push({ id, name, arguments: parseJsonObjectSafe(argStr) })
  }
  const usage = isPlainRecord(payload['usage']) ? payload['usage'] : {}
  const details = isPlainRecord(usage['prompt_tokens_details']) ? usage['prompt_tokens_details'] : {}
  const cached = readNum(details, 'cached_tokens') || readNum(usage, 'prompt_cache_hit_tokens')
  const promptTotal = readNum(usage, 'prompt_tokens')
  return {
    text,
    toolCalls,
    tokens: {
      inputTokens: Math.max(0, promptTotal - cached),
      cacheReadTokens: cached,
      cacheWriteTokens: 0,
      outputTokens: readNum(usage, 'completion_tokens'),
    },
  }
}

function parseAnthropicReply(payload: unknown): ParsedProviderReply {
  if (!isPlainRecord(payload)) {
    return { text: '', toolCalls: [], tokens: { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 } }
  }
  const content = Array.isArray(payload['content']) ? payload['content'] : []
  const textParts: string[] = []
  const toolCalls: { readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> }[] = []
  for (let idx = 0; idx < content.length; idx += 1) {
    const block: unknown = content[idx]
    if (!isPlainRecord(block)) continue
    if (block['type'] === 'text' && typeof block['text'] === 'string') {
      textParts.push(block['text'])
    } else if (block['type'] === 'tool_use' && typeof block['name'] === 'string') {
      const id = typeof block['id'] === 'string' ? block['id'] : `tu_${idx + 1}`
      const input = isPlainRecord(block['input']) ? block['input'] : {}
      toolCalls.push({ id, name: block['name'], arguments: input })
    }
  }
  const usage = isPlainRecord(payload['usage']) ? payload['usage'] : {}
  return {
    text: textParts.join('\n'),
    toolCalls,
    tokens: {
      inputTokens: readNum(usage, 'input_tokens'),
      cacheReadTokens: readNum(usage, 'cache_read_input_tokens'),
      cacheWriteTokens: readNum(usage, 'cache_creation_input_tokens'),
      outputTokens: readNum(usage, 'output_tokens'),
    },
  }
}

async function callCloudProvider(
  spec: CloudProviderSpec,
  apiKey: string,
  model: string,
  system: string,
  messages: readonly Record<string, unknown>[],
  tools: readonly CloudToolSpec[],
): Promise<ParsedProviderReply> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, 90_000)
  timer.unref()
  try {
    if (spec.protocol === 'anthropic-messages') {
      const body = {
        model,
        max_tokens: 2048,
        system,
        tools: tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: tool.parameters })),
        messages,
      }
      const res = await fetch(`${spec.baseURL}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'anthropic-version': '2023-06-01',
          'x-api-key': apiKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      if (!res.ok) {
        const errText = await res.text()
        throw new Error(`HTTP ${res.status}: ${redactSensitiveText(errText.slice(0, 400), [apiKey])}`)
      }
      return parseAnthropicReply(await res.json())
    }
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (apiKey.length > 0) headers['authorization'] = `Bearer ${apiKey}`
    const body = {
      model,
      max_tokens: 2048,
      tools: tools.map(tool => ({ type: 'function', function: tool })),
      messages: [{ role: 'system', content: system }, ...messages],
    }
    const res = await fetch(`${spec.baseURL}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (!res.ok) {
      const errText = await res.text()
      throw new Error(`HTTP ${res.status}: ${redactSensitiveText(errText.slice(0, 400), [apiKey])}`)
    }
    return parseOpenAiReply(await res.json())
  } finally {
    clearTimeout(timer)
  }
}

function resolveProviderCredential(spec: CloudProviderSpec): string {
  if (spec.apiKeyEnv === null) return ''
  const raw = process.env[spec.apiKeyEnv]
  if (raw === undefined || raw.trim().length === 0) {
    throw new Error(
      `eval-avenlo-cloud-10: missing environment variable ${spec.apiKeyEnv} for provider "${spec.id}". `
      + 'Export the key in your shell, pick another --provider, or run with --dry-run.',
    )
  }
  return raw.trim()
}

function estimateWorstCaseCallUsd(provider: CloudProviderId, model: string): number {
  const lookup = estimateCallCostUsd(provider, model, {
    inputTokens: ESTIMATED_TOKENS_PER_CALL,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 1_024,
  })
  return lookup.usd ?? 0.05
}

/** Execute all selected tasks across both arms against the configured real cloud endpoint. */
export async function runCloud10LiveEvaluation(
  options: Cloud10CliOptions,
  repoRoot: string = DEFAULT_REPO_ROOT,
): Promise<Cloud10EvalReport> {
  const spec = CLOUD_PROVIDER_REGISTRY[options.provider]
  const apiKey = resolveProviderCredential(spec)
  const tasks = selectTasks(options.caseIds)
  const results: CloudTaskArmMetrics[] = []
  let spentUsd = 0
  let budgetAborted = false
  const projectedCallUsd = estimateWorstCaseCallUsd(options.provider, options.model)

  for (const task of tasks) {
    if (budgetAborted) break
    for (const arm of ['baseline-dsh-standard', 'avenlo-super-agent'] as const) {
      const started = performance.now()
      const tools = CLOUD_EVAL_ARM_TOOLS[arm]
      const initialDigest = computeToolsCatalogDigest(tools)
      let toolsDigestDrift = 0
      let turns = 0
      let armUsd = 0
      let costSource: CloudCostLookup['source'] = estimateCallCostUsd(options.provider, options.model, {
        inputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 1,
      }).source
      const tokens = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
      const system = arm === 'avenlo-super-agent'
        ? 'You are operating in Avenlo super-agent mode. Prefer batch read/search/outline tools to finish accurately in fewer turns. Return exact citations.'
        : 'You are a coding agent in standard mode. Inspect files carefully using single-file tools and return exact citations.'
      const messages: Record<string, unknown>[] = [{ role: 'user', content: task.prompt }]
      let finalAnswer = ''
      let status: CloudArmRunStatus = 'completed'
      let errorText: string | undefined

      try {
        while (turns < task.maxTurns) {
          const guard = checkBudgetGuard(spentUsd, projectedCallUsd, options.maxUsd)
          if (!guard.allowed) {
            status = 'aborted-budget'
            budgetAborted = true
            errorText = guard.reason
            break
          }
          const currentDigest = computeToolsCatalogDigest(tools)
          if (currentDigest !== initialDigest) toolsDigestDrift += 1
          turns += 1
          const reply = await callCloudProvider(spec, apiKey, options.model, system, messages, tools)
          tokens.inputTokens += reply.tokens.inputTokens
          tokens.cacheReadTokens += reply.tokens.cacheReadTokens
          tokens.cacheWriteTokens += reply.tokens.cacheWriteTokens
          tokens.outputTokens += reply.tokens.outputTokens
          const callCost = estimateCallCostUsd(options.provider, options.model, reply.tokens)
          costSource = callCost.source
          const deltaUsd = callCost.usd ?? 0
          armUsd += deltaUsd
          spentUsd += deltaUsd

          if (reply.toolCalls.length === 0) {
            finalAnswer = reply.text
            break
          }
          if (spec.protocol === 'anthropic-messages') {
            messages.push({
              role: 'assistant',
              content: reply.toolCalls.map(tc => ({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments })),
            })
            const toolResults = await Promise.all(reply.toolCalls.map(async tc => ({
              type: 'tool_result',
              tool_use_id: tc.id,
              content: await executeReadOnlyToolCall(repoRoot, tc.name, tc.arguments),
            })))
            messages.push({ role: 'user', content: toolResults })
          } else {
            messages.push({
              role: 'assistant',
              content: reply.text || null,
              tool_calls: reply.toolCalls.map(tc => ({
                id: tc.id,
                type: 'function',
                function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
              })),
            })
            for (const tc of reply.toolCalls) {
              messages.push({
                role: 'tool',
                tool_call_id: tc.id,
                content: await executeReadOnlyToolCall(repoRoot, tc.name, tc.arguments),
              })
            }
          }
        }
      } catch (error: unknown) {
        status = 'error'
        const rawMsg = error instanceof Error ? error.message : 'unknown cloud evaluation error'
        errorText = redactSensitiveText(rawMsg, [apiKey])
      }

      const lowerAnswer = finalAnswer.toLowerCase()
      const matchedAll = status === 'completed'
        && finalAnswer.trim().length > 0
        && task.requiredAnswerTerms.every(term => lowerAnswer.includes(term.toLowerCase()))
      const cacheDenom = tokens.inputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens
      results.push({
        taskId: task.id,
        category: task.category,
        arm,
        status,
        turns,
        firstPassRate: matchedAll ? 1 : 0,
        totalUsd: round6(armUsd),
        kvCacheHitRate: cacheDenom > 0 ? round4(tokens.cacheReadTokens / cacheDenom) : 0,
        toolsDigest: initialDigest,
        toolsDigestDrift,
        toolCount: tools.length,
        tokens,
        durationMs: Math.round(performance.now() - started),
        costSource,
        ...(errorText === undefined ? {} : { error: errorText }),
      })
      if (budgetAborted) break
    }
  }

  return aggregateCloud10Comparison(results, {
    provider: options.provider,
    model: options.model,
    maxUsd: options.maxUsd,
    spentUsd,
    budgetAborted,
    dryRun: false,
  })
}

async function persistReport(outDir: string, report: Cloud10EvalReport): Promise<void> {
  const dir = resolve(outDir)
  await mkdir(dir, { recursive: true })
  const target = join(dir, 'eval-avenlo-cloud-10-report.json')
  await writeFile(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
}

function isDirectCliExecution(invokedArg: string | undefined): boolean {
  if (invokedArg === undefined || invokedArg.length === 0) return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(resolve(invokedArg))).href
  } catch {
    return import.meta.url === pathToFileURL(resolve(invokedArg)).href
  }
}

if (isDirectCliExecution(process.argv[1])) {
  const options = parseCloud10Args(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(`${formatCloud10Help()}\n`)
  } else {
    const report = options.dryRun
      ? buildCloud10DryRunReport(options)
      : await runCloud10LiveEvaluation(options)
    if (options.outDir !== undefined) await persistReport(options.outDir, report)
    if (options.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } else {
      const c = report.comparison
      process.stdout.write(
        `eval-avenlo-cloud-10 [${report.mode}] provider=${report.provider} model=${report.model} `
        + `paired=${c.pairedTasks} spend=$${report.spentUsd.toFixed(4)}/$${report.maxUsd.toFixed(2)} `
        + `gate=${report.g1Gate.status}\n`,
      )
      process.stdout.write(
        `  stepReduction=${(c.stepReduction * 100).toFixed(1)}% costReduction=${(c.costReduction * 100).toFixed(1)}% `
        + `firstPassDelta=${(c.firstPassDelta * 100).toFixed(1)}% drift=${c.totalToolsDigestDrift} `
        + `avenloTools=${c.maxAvenloToolCount}\n`,
      )
      for (const failure of report.g1Gate.failures) {
        process.stderr.write(`  - FAIL: ${failure}\n`)
      }
    }
    if (!report.g1Gate.passed || !report.validation.ok) process.exitCode = 1
  }
}
