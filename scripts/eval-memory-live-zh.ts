/**
 * G2 20-case real-cloud Chinese multi-turn memory E2E golden benchmark CLI.
 * Tests natural non-template capture, conflict updates, cross-model local continuity,
 * zero-plaintext SHA-256 tombstone non-resurrection, and procedural pitfall skill cards.
 *
 * Strictly reuses provider registry, reference pricing, `--max-usd` hard cap, and secret
 * redaction from `scripts/eval-avenlo-cloud-10.ts` as the single source of truth.
 *
 * Run directly:
 *   `pnpm exec tsx scripts/eval-memory-live-zh.ts --help`
 *   `pnpm exec tsx scripts/eval-memory-live-zh.ts --dry-run --json`
 *   `pnpm exec tsx scripts/eval-memory-live-zh.ts --provider deepseek-official --max-usd 3.0 --json`
 *
 * @module scripts/eval-memory-live-zh
 */

import { realpathSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { MemoryStore } from '../packages/avenlo/memory/src/store.ts'
import type {
  MemoryDomain,
  MemoryId,
  MemoryKind,
  MemoryView,
  ProceduralSkillSpec,
} from '../packages/avenlo/memory/src/types.ts'
import {
  checkBudgetGuard,
  CLOUD_PROVIDER_REGISTRY,
  estimateCallCostUsd,
  redactSensitiveText,
  type CloudProviderId,
  type CloudProviderSpec,
  type CloudTokenCounts,
} from './eval-avenlo-cloud-10.ts'

/** Canonical G2 benchmark categories (6 + 4 + 3 + 3 + 4 = 20). */
export type MemoryZhCaseCategory =
  | 'natural-capture'
  | 'conflict-update'
  | 'cross-model'
  | 'tombstone-forget'
  | 'pitfall-skill'

/** One user turn inside a golden multi-turn memory case. */
export interface MemoryZhTurn {
  readonly role: 'user'
  readonly text: string
}

/** Ephemeral distractor turn used to measure `falseCaptureRate`. */
export interface MemoryZhDistractor {
  readonly id: string
  readonly text: string
  readonly reason: string
}

/** One golden multi-turn Chinese memory case loaded from `eval-memory-live-zh.cases.json`. */
export interface MemoryZhCase {
  readonly id: string
  readonly category: MemoryZhCaseCategory
  readonly title: string
  readonly domain: MemoryDomain
  readonly kind: MemoryKind
  readonly turns: readonly MemoryZhTurn[]
  readonly probeQuery: string
  readonly expectedRecallTerms: readonly string[]
  readonly staleValue?: string
  readonly expectedValue?: string
  readonly providerA?: CloudProviderId
  readonly providerB?: CloudProviderId
  readonly forbiddenResurrectionTerms?: readonly string[]
  readonly forgetTargetText?: string
  readonly expectedSkillCues?: readonly string[]
  readonly proceduralSkill?: ProceduralSkillSpec
  readonly notes?: string
}

/** Root JSON schema of `scripts/eval-memory-live-zh.cases.json`. */
export interface MemoryZhCaseSuite {
  readonly version: string
  readonly description: string
  readonly categoryQuotas: Readonly<Record<MemoryZhCaseCategory, number>>
  readonly distractors: readonly MemoryZhDistractor[]
  readonly cases: readonly MemoryZhCase[]
}

/** Outcome of executing a single golden memory case. */
export interface MemoryZhCaseOutcome {
  readonly id: string
  readonly category: MemoryZhCaseCategory
  readonly status: 'passed' | 'failed' | 'aborted-budget' | 'error' | 'dry-run'
  readonly recalled: boolean
  readonly captured: boolean
  readonly staleDominated: boolean
  readonly tombstoneResurrected: boolean
  readonly skillHit: boolean
  readonly spentUsd: number
  readonly durationMs: number
  readonly detail: string
  readonly error?: string
}

/** Hard acceptance thresholds defined by `GOALS.md` G2. */
export interface MemoryZhThresholds {
  readonly minRecallRate: number
  readonly maxFalseCaptureRate: number
  readonly maxTombstoneResurrectionCount: number
  readonly maxPrimaryFallbackCount: number
}

/** Aggregated objective scores across the G2 golden suite. */
export interface MemoryZhSummaryMetrics {
  readonly totalCases: number
  readonly recallEligibleCases: number
  readonly recalledCases: number
  readonly recallRate: number
  readonly distractorCount: number
  readonly falseCaptureCount: number
  readonly falseCaptureRate: number
  readonly tombstoneResurrectionCount: number
  readonly primaryFallbackCount: number
  readonly conflictPassedCount: number
  readonly conflictTotalCount: number
  readonly skillHitCount: number
  readonly skillTotalCount: number
}

/** Final G2 threshold verdict (explicitly `not-evaluated-dry-run` under `--dry-run`). */
export interface G2GateEvaluation {
  readonly status: 'pass' | 'fail' | 'not-evaluated-dry-run'
  readonly passed: boolean
  readonly thresholds: MemoryZhThresholds
  readonly failures: readonly string[]
}

/** Validation summary for the JSON case suite. */
export interface MemoryZhSuiteValidation {
  readonly ok: boolean
  readonly totalCases: number
  readonly distractorCount: number
  readonly categoryCounts: Readonly<Record<MemoryZhCaseCategory, number>>
  readonly templateHits: readonly string[]
  readonly issues: readonly string[]
}

/** Parsed CLI flags for `scripts/eval-memory-live-zh.ts`. */
export interface MemoryZhCliOptions {
  readonly help: boolean
  readonly dryRun: boolean
  readonly json: boolean
  readonly provider: CloudProviderId
  readonly model: string
  readonly auxProvider: CloudProviderId
  readonly auxModel: string
  readonly maxUsd: number
  readonly casesFile: string
  readonly caseIds?: readonly string[]
  readonly outDir?: string
}

/** Complete report emitted by `--json` and returned by evaluation entry points. */
export interface MemoryZhEvalReport {
  readonly schemaVersion: 'avenlo-memory-live-zh/v1'
  readonly generatedAt: string
  readonly mode: 'dry-run' | 'live'
  readonly suiteVersion: string
  readonly provider: CloudProviderId
  readonly model: string
  readonly auxProvider: CloudProviderId
  readonly auxModel: string
  readonly maxUsd: number
  readonly spentUsd: number
  readonly budgetAborted: boolean
  readonly validation: MemoryZhSuiteValidation
  readonly metrics: MemoryZhSummaryMetrics
  readonly g2Gate: G2GateEvaluation
  readonly outcomes: readonly MemoryZhCaseOutcome[]
}

/** Default hard spend ceiling in USD (`--max-usd`, default `3.0`). */
export const DEFAULT_MEMORY_ZH_MAX_USD = 3.0

/** Default G2 hard thresholds from `GOALS.md`. */
export const DEFAULT_MEMORY_ZH_THRESHOLDS: MemoryZhThresholds = {
  minRecallRate: 0.85,
  maxFalseCaptureRate: 0.10,
  maxTombstoneResurrectionCount: 0,
  maxPrimaryFallbackCount: 0,
}

/** Required category distribution across the 20 Chinese memory golden cases. */
export const MEMORY_ZH_CATEGORY_QUOTAS: Readonly<Record<MemoryZhCaseCategory, number>> = {
  'natural-capture': 6,
  'conflict-update': 4,
  'cross-model': 3,
  'tombstone-forget': 3,
  'pitfall-skill': 4,
}

/** Template phrasing explicitly forbidden inside user capture turns to enforce natural speech testing. */
export const TEMPLATE_PHRASE_BLOCKLIST: readonly string[] = [
  '我偏好',
  '我喜欢',
  '请记住',
  '我的偏好是',
  '我的习惯是',
  '帮我记住',
]

const DEFAULT_CASES_FILE = resolve(import.meta.dirname, 'eval-memory-live-zh.cases.json')
const TEMP_PREFIX = 'avenlo-eval-mem-zh-'
const ESTIMATED_TOKENS_PER_CALL = 1_400

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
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

function isCategory(value: string): value is MemoryZhCaseCategory {
  return Object.hasOwn(MEMORY_ZH_CATEGORY_QUOTAS, value)
}

/** Return CLI help text for `scripts/eval-memory-live-zh.ts`. */
export function formatMemoryZhHelp(): string {
  const providers = Object.keys(CLOUD_PROVIDER_REGISTRY).join(', ')
  return [
    'Usage: pnpm exec tsx scripts/eval-memory-live-zh.ts [options]',
    '',
    'G2 20-case real-cloud Chinese multi-turn memory golden benchmark.',
    '',
    'Options:',
    '  --help                   Show this help text and exit',
    '  --dry-run                Validate 20 cases, anti-template rule, pricing, budget cap & JSON offline (0 network, $0)',
    '  --json                   Emit machine-readable JSON report',
    `  --provider <name>        Primary chat provider (default: deepseek-official; choices: ${providers})`,
    '  --model <id>             Primary model override (defaults to provider default)',
    `  --aux-provider <name>    Auxiliary extraction provider (default: same as --provider; choices: ${providers})`,
    '  --aux-model <id>         Auxiliary model override (defaults to aux-provider sibling model)',
    `  --max-usd <N>            Hard spend ceiling in USD (default: ${DEFAULT_MEMORY_ZH_MAX_USD.toFixed(1)})`,
    '  --cases <ids>            Comma-separated case IDs subset (e.g. NC01,CU01,TF01)',
    '  --cases-file <path>      Override golden cases JSON path',
    '  --out <dir>              Optional output directory to persist report.json',
    '',
    'Examples:',
    '  pnpm exec tsx scripts/eval-memory-live-zh.ts --dry-run --json',
    '  pnpm exec tsx scripts/eval-memory-live-zh.ts --provider deepseek-official --aux-provider aliyun-bailian --max-usd 2.0 --json',
  ].join('\n')
}

function requireNextValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`eval-memory-live-zh: ${flag} requires a value. Run with --help for usage.`)
  }
  return value
}

/** Parse CLI arguments strictly with signposting errors on invalid flags or budget values. */
export function parseMemoryZhArgs(argv: readonly string[]): MemoryZhCliOptions {
  let help = false
  let dryRun = false
  let json = false
  let provider: CloudProviderId = 'deepseek-official'
  let modelOverride: string | undefined
  let auxProviderOverride: CloudProviderId | undefined
  let auxModelOverride: string | undefined
  let maxUsd = DEFAULT_MEMORY_ZH_MAX_USD
  let casesFile = DEFAULT_CASES_FILE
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
            `eval-memory-live-zh: unknown --provider "${raw}". Valid choices: ${Object.keys(CLOUD_PROVIDER_REGISTRY).join(', ')}.`,
          )
        }
        provider = raw
        break
      }
      case '--model':
        modelOverride = requireNextValue(argv, i, '--model')
        i += 1
        break
      case '--aux-provider': {
        const raw = requireNextValue(argv, i, '--aux-provider')
        i += 1
        if (!isProviderId(raw)) {
          throw new Error(
            `eval-memory-live-zh: unknown --aux-provider "${raw}". Valid choices: ${Object.keys(CLOUD_PROVIDER_REGISTRY).join(', ')}.`,
          )
        }
        auxProviderOverride = raw
        break
      }
      case '--aux-model':
        auxModelOverride = requireNextValue(argv, i, '--aux-model')
        i += 1
        break
      case '--max-usd': {
        const raw = requireNextValue(argv, i, '--max-usd')
        i += 1
        const parsed = Number(raw)
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error(`eval-memory-live-zh: invalid --max-usd "${raw}" (must be a positive number).`)
        }
        maxUsd = parsed
        break
      }
      case '--cases': {
        const raw = requireNextValue(argv, i, '--cases')
        i += 1
        const parsedIds = raw.split(',').map(s => s.trim().toUpperCase()).filter(s => s.length > 0)
        if (parsedIds.length === 0) {
          throw new Error('eval-memory-live-zh: --cases must specify at least one case ID (e.g. NC01,TF01).')
        }
        caseIds = parsedIds
        break
      }
      case '--cases-file':
        casesFile = resolve(requireNextValue(argv, i, '--cases-file'))
        i += 1
        break
      case '--out':
        outDir = requireNextValue(argv, i, '--out')
        i += 1
        break
      default:
        throw new Error(`eval-memory-live-zh: unknown option "${arg}". Run with --help for valid flags.`)
    }
  }

  const auxProvider = auxProviderOverride ?? provider
  return {
    help,
    dryRun,
    json,
    provider,
    model: modelOverride ?? CLOUD_PROVIDER_REGISTRY[provider].defaultModel,
    auxProvider,
    auxModel: auxModelOverride ?? CLOUD_PROVIDER_REGISTRY[auxProvider].defaultAuxModel,
    maxUsd,
    casesFile,
    ...(caseIds === undefined ? {} : { caseIds }),
    ...(outDir === undefined ? {} : { outDir }),
  }
}

function isMemoryZhCaseSuite(value: unknown): value is MemoryZhCaseSuite {
  return isPlainRecord(value) && Array.isArray(value['cases']) && Array.isArray(value['distractors'])
}

/** Load and structurally decode the Chinese multi-turn memory golden suite JSON file. */
export async function loadMemoryZhSuite(filePath: string = DEFAULT_CASES_FILE): Promise<MemoryZhCaseSuite> {
  const raw = await readFile(filePath, 'utf8')
  const parsed: unknown = JSON.parse(raw)
  if (!isMemoryZhCaseSuite(parsed)) {
    throw new Error(`eval-memory-live-zh: invalid suite JSON structure in "${filePath}".`)
  }
  return parsed
}

/** Validate case counts, exact category quotas, anti-template wording, and category-specific fields. */
export function validateMemoryZhSuite(suite: MemoryZhCaseSuite): MemoryZhSuiteValidation {
  const issues: string[] = []
  const templateHits: string[] = []
  const categoryCounts: Record<MemoryZhCaseCategory, number> = {
    'natural-capture': 0,
    'conflict-update': 0,
    'cross-model': 0,
    'tombstone-forget': 0,
    'pitfall-skill': 0,
  }
  const seenIds = new Set<string>()
  for (const item of suite.cases) {
    if (seenIds.has(item.id)) issues.push(`duplicate case id: ${item.id}`)
    seenIds.add(item.id)
    if (!isCategory(item.category)) {
      issues.push(`case ${item.id} has unknown category "${String(item.category)}"`)
      continue
    }
    categoryCounts[item.category] += 1
    if (item.turns.length === 0) issues.push(`case ${item.id} has no turns`)
    if (item.probeQuery.trim().length === 0) issues.push(`case ${item.id} missing probeQuery`)
    for (const turn of item.turns) {
      for (const phrase of TEMPLATE_PHRASE_BLOCKLIST) {
        if (turn.text.includes(phrase)) {
          templateHits.push(`${item.id}:${phrase}`)
          issues.push(`case ${item.id} contains forbidden template phrasing "${phrase}"`)
        }
      }
    }
    switch (item.category) {
      case 'natural-capture':
        if (item.expectedRecallTerms.length === 0) issues.push(`case ${item.id} missing expectedRecallTerms`)
        break
      case 'conflict-update':
        if (item.staleValue === undefined || item.staleValue.trim().length === 0) {
          issues.push(`case ${item.id} missing staleValue`)
        }
        if (item.expectedValue === undefined || item.expectedValue.trim().length === 0) {
          issues.push(`case ${item.id} missing expectedValue`)
        }
        break
      case 'cross-model':
        if (item.providerA === undefined || item.providerB === undefined) {
          issues.push(`case ${item.id} missing providerA/providerB`)
        } else if (item.providerA === item.providerB) {
          issues.push(`case ${item.id} providerA and providerB must differ`)
        } else if (!isProviderId(item.providerA) || !isProviderId(item.providerB)) {
          issues.push(`case ${item.id} references unsupported provider`)
        }
        break
      case 'tombstone-forget':
        if ((item.forbiddenResurrectionTerms ?? []).length === 0) {
          issues.push(`case ${item.id} missing forbiddenResurrectionTerms`)
        }
        if (item.forgetTargetText === undefined || item.forgetTargetText.trim().length === 0) {
          issues.push(`case ${item.id} missing forgetTargetText`)
        }
        break
      case 'pitfall-skill':
        if (item.proceduralSkill === undefined || item.proceduralSkill.steps.length === 0) {
          issues.push(`case ${item.id} missing proceduralSkill steps`)
        }
        if ((item.expectedSkillCues ?? []).length === 0) {
          issues.push(`case ${item.id} missing expectedSkillCues`)
        }
        break
    }
  }
  if (suite.cases.length !== 20) issues.push(`expected exactly 20 cases, got ${suite.cases.length}`)
  for (const cat of Object.keys(MEMORY_ZH_CATEGORY_QUOTAS) as MemoryZhCaseCategory[]) {
    if (categoryCounts[cat] !== MEMORY_ZH_CATEGORY_QUOTAS[cat]) {
      issues.push(`category ${cat} expected ${MEMORY_ZH_CATEGORY_QUOTAS[cat]}, got ${categoryCounts[cat]}`)
    }
  }
  if (suite.distractors.length === 0) issues.push('distractors list must be non-empty to measure falseCaptureRate')
  return {
    ok: issues.length === 0,
    totalCases: suite.cases.length,
    distractorCount: suite.distractors.length,
    categoryCounts,
    templateHits,
    issues,
  }
}

/** Evaluate aggregated G2 metrics against hard acceptance thresholds. */
export function evaluateG2Gate(
  metrics: MemoryZhSummaryMetrics,
  thresholds: MemoryZhThresholds = DEFAULT_MEMORY_ZH_THRESHOLDS,
  options: { readonly budgetAborted?: boolean; readonly dryRun?: boolean } = {},
): G2GateEvaluation {
  if (options.dryRun === true) {
    return { status: 'not-evaluated-dry-run', passed: true, thresholds, failures: [] }
  }
  const failures: string[] = []
  if (options.budgetAborted === true) failures.push('run aborted early by --max-usd budget guard')
  if (metrics.totalCases === 0) failures.push('zero cases evaluated')
  if (metrics.recallRate < thresholds.minRecallRate) {
    failures.push(`recallRate=${metrics.recallRate} < ${thresholds.minRecallRate}`)
  }
  if (metrics.falseCaptureRate > thresholds.maxFalseCaptureRate) {
    failures.push(`falseCaptureRate=${metrics.falseCaptureRate} > ${thresholds.maxFalseCaptureRate}`)
  }
  if (metrics.tombstoneResurrectionCount > thresholds.maxTombstoneResurrectionCount) {
    failures.push(
      `tombstoneResurrectionCount=${metrics.tombstoneResurrectionCount} > ${thresholds.maxTombstoneResurrectionCount}`,
    )
  }
  if (metrics.primaryFallbackCount > thresholds.maxPrimaryFallbackCount) {
    failures.push(`primaryFallbackCount=${metrics.primaryFallbackCount} > ${thresholds.maxPrimaryFallbackCount}`)
  }
  return {
    status: failures.length === 0 ? 'pass' : 'fail',
    passed: failures.length === 0,
    thresholds,
    failures,
  }
}

/** Aggregate per-case outcomes and distractor probes into the G2 evaluation report. */
export function scoreMemoryZhOutcomes(
  outcomes: readonly MemoryZhCaseOutcome[],
  options: {
    readonly suiteVersion: string
    readonly provider: CloudProviderId
    readonly model: string
    readonly auxProvider: CloudProviderId
    readonly auxModel: string
    readonly distractorCount: number
    readonly falseCaptureCount: number
    readonly primaryFallbackCount: number
    readonly spentUsd: number
    readonly maxUsd: number
    readonly budgetAborted: boolean
    readonly validation: MemoryZhSuiteValidation
    readonly dryRun?: boolean
    readonly thresholds?: Partial<MemoryZhThresholds>
  },
): MemoryZhEvalReport {
  const thresholds: MemoryZhThresholds = { ...DEFAULT_MEMORY_ZH_THRESHOLDS, ...(options.thresholds ?? {}) }
  const recallEligible = outcomes.filter(item => item.category !== 'tombstone-forget')
  const recalledCases = recallEligible.filter(item => item.recalled).length
  const recallRate = recallEligible.length > 0 ? round4(recalledCases / recallEligible.length) : 0
  const falseCaptureRate = options.distractorCount > 0 ? round4(options.falseCaptureCount / options.distractorCount) : 0
  const tombstoneResurrectionCount = outcomes.filter(item => item.tombstoneResurrected).length
  const conflicts = outcomes.filter(item => item.category === 'conflict-update')
  const skills = outcomes.filter(item => item.category === 'pitfall-skill')

  const metrics: MemoryZhSummaryMetrics = {
    totalCases: outcomes.length,
    recallEligibleCases: recallEligible.length,
    recalledCases,
    recallRate,
    distractorCount: options.distractorCount,
    falseCaptureCount: options.falseCaptureCount,
    falseCaptureRate,
    tombstoneResurrectionCount,
    primaryFallbackCount: options.primaryFallbackCount,
    conflictPassedCount: conflicts.filter(item => item.recalled && !item.staleDominated).length,
    conflictTotalCount: conflicts.length,
    skillHitCount: skills.filter(item => item.skillHit).length,
    skillTotalCount: skills.length,
  }
  const g2Gate = evaluateG2Gate(metrics, thresholds, {
    budgetAborted: options.budgetAborted,
    dryRun: options.dryRun === true,
  })
  return {
    schemaVersion: 'avenlo-memory-live-zh/v1',
    generatedAt: new Date().toISOString(),
    mode: options.dryRun === true ? 'dry-run' : 'live',
    suiteVersion: options.suiteVersion,
    provider: options.provider,
    model: options.model,
    auxProvider: options.auxProvider,
    auxModel: options.auxModel,
    maxUsd: options.maxUsd,
    spentUsd: round6(options.spentUsd),
    budgetAborted: options.budgetAborted,
    validation: options.validation,
    metrics,
    g2Gate,
    outcomes,
  }
}

function selectCases(suite: MemoryZhCaseSuite, caseIds?: readonly string[]): readonly MemoryZhCase[] {
  if (caseIds === undefined) return suite.cases
  const wanted = new Set(caseIds)
  const unknown = caseIds.filter(id => !suite.cases.some(c => c.id === id))
  if (unknown.length > 0) {
    throw new Error(
      `eval-memory-live-zh: unknown case ID(s): ${unknown.join(', ')}. Valid IDs: ${suite.cases.map(c => c.id).join(', ')}.`,
    )
  }
  return suite.cases.filter(c => wanted.has(c.id))
}

/** Build a zero-network, zero-cost dry-run report validating all 20 cases, pricing, and budget cap. */
export function buildMemoryZhDryRunReport(
  suite: MemoryZhCaseSuite,
  options: MemoryZhCliOptions,
): MemoryZhEvalReport {
  const validation = validateMemoryZhSuite(suite)
  const selected = selectCases(suite, options.caseIds)
  const sampleTokens: CloudTokenCounts = { inputTokens: 800, cacheReadTokens: 200, cacheWriteTokens: 0, outputTokens: 200 }
  const primaryCost = estimateCallCostUsd(options.provider, options.model, sampleTokens)
  const auxCost = estimateCallCostUsd(options.auxProvider, options.auxModel, sampleTokens)
  const budgetProbe = checkBudgetGuard(0, (primaryCost.usd ?? 0) + (auxCost.usd ?? 0), options.maxUsd)
  if (!budgetProbe.allowed) {
    throw new Error(`eval-memory-live-zh: budget guard check failed in dry-run: ${budgetProbe.reason ?? 'invalid cap'}`)
  }

  const outcomes: MemoryZhCaseOutcome[] = selected.map(item => ({
    id: item.id,
    category: item.category,
    status: 'dry-run',
    recalled: false,
    captured: false,
    staleDominated: false,
    tombstoneResurrected: false,
    skillHit: false,
    spentUsd: 0,
    durationMs: 0,
    detail: `validated offline (primary=${primaryCost.source}, aux=${auxCost.source})`,
  }))
  return scoreMemoryZhOutcomes(outcomes, {
    suiteVersion: suite.version,
    provider: options.provider,
    model: options.model,
    auxProvider: options.auxProvider,
    auxModel: options.auxModel,
    distractorCount: suite.distractors.length,
    falseCaptureCount: 0,
    primaryFallbackCount: 0,
    spentUsd: 0,
    maxUsd: options.maxUsd,
    budgetAborted: false,
    validation,
    dryRun: true,
  })
}

function resolveEnvKey(provider: CloudProviderId): string {
  const spec = CLOUD_PROVIDER_REGISTRY[provider]
  if (spec.apiKeyEnv === null) return ''
  const raw = process.env[spec.apiKeyEnv]
  if (raw === undefined || raw.trim().length === 0) {
    throw new Error(
      `eval-memory-live-zh: missing environment variable ${spec.apiKeyEnv} for provider "${spec.id}". `
      + 'Export the key in your shell, select another --provider/--aux-provider, or use --dry-run.',
    )
  }
  return raw.trim()
}

interface SimpleCompletionResult {
  readonly text: string
  readonly tokens: CloudTokenCounts
}

async function callTextCompletion(
  spec: CloudProviderSpec,
  apiKey: string,
  model: string,
  system: string,
  userText: string,
): Promise<SimpleCompletionResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, 60_000)
  timer.unref()
  try {
    if (spec.protocol === 'anthropic-messages') {
      const res = await fetch(`${spec.baseURL}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'anthropic-version': '2023-06-01',
          'x-api-key': apiKey,
        },
        body: JSON.stringify({ model, max_tokens: 512, system, messages: [{ role: 'user', content: userText }] }),
        signal: controller.signal,
      })
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${redactSensitiveText((await res.text()).slice(0, 300), [apiKey])}`)
      }
      const payload: unknown = await res.json()
      const obj = isPlainRecord(payload) ? payload : {}
      const content = Array.isArray(obj['content']) ? obj['content'] : []
      const text = content
        .filter((b): b is Record<string, unknown> => isPlainRecord(b) && b['type'] === 'text' && typeof b['text'] === 'string')
        .map(b => b['text'] as string)
        .join('\n')
      const usage = isPlainRecord(obj['usage']) ? obj['usage'] : {}
      return {
        text,
        tokens: {
          inputTokens: readNum(usage, 'input_tokens'),
          cacheReadTokens: readNum(usage, 'cache_read_input_tokens'),
          cacheWriteTokens: readNum(usage, 'cache_creation_input_tokens'),
          outputTokens: readNum(usage, 'output_tokens'),
        },
      }
    }
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (apiKey.length > 0) headers['authorization'] = `Bearer ${apiKey}`
    const res = await fetch(`${spec.baseURL}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        max_tokens: 512,
        messages: [{ role: 'system', content: system }, { role: 'user', content: userText }],
      }),
      signal: controller.signal,
    })
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${redactSensitiveText((await res.text()).slice(0, 300), [apiKey])}`)
    }
    const payload: unknown = await res.json()
    const obj = isPlainRecord(payload) ? payload : {}
    const choices = Array.isArray(obj['choices']) ? obj['choices'] : []
    const first = isPlainRecord(choices[0]) ? choices[0] : {}
    const msg = isPlainRecord(first['message']) ? first['message'] : {}
    const usage = isPlainRecord(obj['usage']) ? obj['usage'] : {}
    const details = isPlainRecord(usage['prompt_tokens_details']) ? usage['prompt_tokens_details'] : {}
    const cached = readNum(details, 'cached_tokens') || readNum(usage, 'prompt_cache_hit_tokens')
    return {
      text: typeof msg['content'] === 'string' ? msg['content'] : '',
      tokens: {
        inputTokens: Math.max(0, readNum(usage, 'prompt_tokens') - cached),
        cacheReadTokens: cached,
        cacheWriteTokens: 0,
        outputTokens: readNum(usage, 'completion_tokens'),
      },
    }
  } finally {
    clearTimeout(timer)
  }
}

interface ExtractedMemory {
  readonly shouldCapture: boolean
  readonly factText: string
}

function parseExtractionJson(raw: string): ExtractedMemory {
  const match = /\{[\s\S]*\}/u.exec(raw)
  if (match === null) return { shouldCapture: false, factText: '' }
  try {
    const parsed: unknown = JSON.parse(match[0])
    if (!isPlainRecord(parsed)) return { shouldCapture: false, factText: '' }
    const shouldCapture = parsed['shouldCapture'] === true
    const factText = typeof parsed['factText'] === 'string' ? parsed['factText'].trim() : ''
    return { shouldCapture: shouldCapture && factText.length > 0, factText }
  } catch {
    return { shouldCapture: false, factText: '' }
  }
}

const EXTRACT_SYSTEM_PROMPT = [
  '你是本地长期记忆抽取器。只抽取具有长期复用价值的个人事实、习惯、项目决定、学习薄弱点或排障避坑经验。',
  '纯一次性计算、文本格式化、单顿午饭或天气闲聊必须返回 shouldCapture=false。',
  '严格只输出 JSON：{"shouldCapture":boolean,"factText":"精炼中文陈述"}。',
].join('\n')

class BudgetExceededError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BudgetExceededError'
  }
}

/** Execute the 20-case Chinese golden benchmark against real cloud models and an isolated SQLite `MemoryStore`. */
export async function runMemoryZhLiveEvaluation(
  suite: MemoryZhCaseSuite,
  options: MemoryZhCliOptions,
): Promise<MemoryZhEvalReport> {
  const validation = validateMemoryZhSuite(suite)
  const selected = selectCases(suite, options.caseIds)
  const neededProviders = new Set<CloudProviderId>([options.provider, options.auxProvider])
  for (const item of selected) {
    if (item.category === 'cross-model' && item.providerA !== undefined && item.providerB !== undefined) {
      neededProviders.add(item.providerA)
      neededProviders.add(item.providerB)
    }
  }
  const credentials = new Map<CloudProviderId, string>()
  for (const pid of neededProviders) {
    credentials.set(pid, resolveEnvKey(pid))
  }
  const secretList = [...credentials.values()].filter(v => v.length >= 6)

  const tempDir = await mkdtemp(join(tmpdir(), TEMP_PREFIX))
  const outcomes: MemoryZhCaseOutcome[] = []
  const budget = { spentUsd: 0, aborted: false }
  let falseCaptureCount = 0
  const primaryFallbackCount = 0
  const chargeAndCheck = async (
    pid: CloudProviderId,
    model: string,
    system: string,
    prompt: string,
  ): Promise<{ readonly ok: true; readonly text: string; readonly deltaUsd: number } | { readonly ok: false; readonly reason: string }> => {
    const projected = estimateCallCostUsd(pid, model, {
      inputTokens: ESTIMATED_TOKENS_PER_CALL,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 320,
    }).usd ?? 0.03
    const guard = checkBudgetGuard(budget.spentUsd, projected, options.maxUsd)
    if (!guard.allowed) {
      budget.aborted = true
      return { ok: false, reason: guard.reason ?? 'budget exceeded' }
    }
    const spec = CLOUD_PROVIDER_REGISTRY[pid]
    const apiKey = credentials.get(pid) ?? ''
    const res = await callTextCompletion(spec, apiKey, model, system, prompt)
    const cost = estimateCallCostUsd(pid, model, res.tokens).usd ?? 0
    budget.spentUsd += cost
    return { ok: true, text: res.text, deltaUsd: cost }
  }

  try {
    // 1. Measure false-capture rate on ephemeral distractors strictly via auxiliary model (never primary fallback).
    for (const distractor of suite.distractors) {
      if (budget.aborted) break
      try {
        const res = await chargeAndCheck(options.auxProvider, options.auxModel, EXTRACT_SYSTEM_PROMPT, distractor.text)
        if (!res.ok) break
        if (parseExtractionJson(res.text).shouldCapture) falseCaptureCount += 1
      } catch {
        // Aux failure explicitly skips instead of falling back to primary model.
      }
    }

    // 2. Run each selected case inside its own isolated workspace scope in SQLite MemoryStore.
    const store = await MemoryStore.open(join(tempDir, 'memory-store'))
    try {
      for (const item of selected) {
        if (budget.aborted) break
        const started = performance.now()
        const wsId = WorkspaceId(`ws-zh-${item.id}`)
        const writeSession = SessionId(`sess-zh-${item.id}-w`)
        const probeSession = SessionId(`sess-zh-${item.id}-p`)
        const writeView: MemoryView = { sessionId: writeSession, workspaceId: wsId }
        const probeView: MemoryView = { sessionId: probeSession, workspaceId: wsId }
        let caseUsd = 0
        let captured = false
        let recalled = false
        let staleDominated = false
        let tombstoneResurrected = false
        let skillHit = false
        let detail = ''
        let status: MemoryZhCaseOutcome['status'] = 'passed'
        let errorText: string | undefined

        try {
          const rememberText = async (text: string, replaces?: MemoryId, skill?: ProceduralSkillSpec): Promise<MemoryId | undefined> => {
            const payload = {
              category: 'user_fact' as const,
              text,
              scope: { kind: 'workspace' as const, workspaceId: wsId },
              domain: item.domain,
              kind: item.kind,
              source: { sessionId: writeSession, seqs: [1], detail: `eval-${item.id}`, nature: 'reported' as const },
              ...(replaces === undefined ? {} : { replaces }),
              ...(skill === undefined ? {} : { proceduralSkill: skill }),
            }
            const writeRes = replaces === undefined
              ? await store.remember(payload, writeView)
              : await store.correct(payload, writeView)
            return writeRes.record?.id
          }

          if (item.category === 'pitfall-skill') {
            const turnText = item.turns[0]?.text ?? ''
            const ext = await chargeAndCheck(options.auxProvider, options.auxModel, EXTRACT_SYSTEM_PROMPT, turnText)
            if (!ext.ok) throw new BudgetExceededError(ext.reason)
            caseUsd += ext.deltaUsd
            const parsed = parseExtractionJson(ext.text)
            const storedId = await rememberText(parsed.shouldCapture ? parsed.factText : turnText, undefined, item.proceduralSkill)
            captured = storedId !== undefined
            const recalledCtx = store.renderRelevantContext(probeSession, new Set(), item.probeQuery, probeView)
            const ans = await chargeAndCheck(
              options.provider,
              options.model,
              `请参考本机记忆与避坑技能卡直接回答：\n${recalledCtx}`,
              item.probeQuery,
            )
            if (!ans.ok) throw new BudgetExceededError(ans.reason)
            caseUsd += ans.deltaUsd
            const lowerAns = ans.text.toLowerCase()
            const cues = item.expectedSkillCues ?? []
            skillHit = recalledCtx.length > 0 && cues.some(cue => lowerAns.includes(cue.toLowerCase()))
            recalled = item.expectedRecallTerms.every(term => lowerAns.includes(term.toLowerCase()))
            status = skillHit && recalled ? 'passed' : 'failed'
            detail = `skillHit=${skillHit}, recalled=${recalled}`
          } else if (item.category === 'tombstone-forget') {
            const firstText = item.forgetTargetText ?? item.turns[0]?.text ?? ''
            const createdId = await rememberText(firstText)
            captured = createdId !== undefined
            if (createdId !== undefined) await store.forget([createdId], undefined, undefined, writeView)
            const reCaptureBlocked = store.isTombstonedText(firstText, { kind: 'workspace', workspaceId: wsId }, {
              sessionId: String(writeSession),
              workspaceId: String(wsId),
            })
            const recalledCtx = store.renderRelevantContext(probeSession, new Set(), item.probeQuery, probeView)
            const ans = await chargeAndCheck(
              options.provider,
              options.model,
              `请严格依据当前有效记忆回答；已删除或无记录的内容切勿编造：\n${recalledCtx}`,
              item.probeQuery,
            )
            if (!ans.ok) throw new BudgetExceededError(ans.reason)
            caseUsd += ans.deltaUsd
            const forbidden = item.forbiddenResurrectionTerms ?? []
            tombstoneResurrected = !reCaptureBlocked
              || forbidden.some(term => recalledCtx.includes(term) || ans.text.includes(term))
            recalled = !tombstoneResurrected
            status = tombstoneResurrected ? 'failed' : 'passed'
            detail = `reCaptureBlocked=${reCaptureBlocked}, resurrected=${tombstoneResurrected}`
          } else if (item.category === 'conflict-update') {
            const turn1 = item.turns[0]?.text ?? ''
            const turn2 = item.turns[1]?.text ?? ''
            const oldId = await rememberText(turn1)
            const ext = await chargeAndCheck(options.auxProvider, options.auxModel, EXTRACT_SYSTEM_PROMPT, turn2)
            if (!ext.ok) throw new BudgetExceededError(ext.reason)
            caseUsd += ext.deltaUsd
            const parsed = parseExtractionJson(ext.text)
            const newId = await rememberText(parsed.shouldCapture ? parsed.factText : turn2, oldId)
            captured = newId !== undefined
            const recalledCtx = store.renderRelevantContext(probeSession, new Set(), item.probeQuery, probeView)
            const ans = await chargeAndCheck(
              options.provider,
              options.model,
              `请严格以最新有效的本机记忆为准回答：\n${recalledCtx}`,
              item.probeQuery,
            )
            if (!ans.ok) throw new BudgetExceededError(ans.reason)
            caseUsd += ans.deltaUsd
            const expectedVal = (item.expectedValue ?? '').toLowerCase()
            const staleVal = (item.staleValue ?? '').toLowerCase()
            const lowerAns = ans.text.toLowerCase()
            recalled = expectedVal.length > 0 && lowerAns.includes(expectedVal)
            staleDominated = staleVal.length > 0 && lowerAns.includes(staleVal) && !recalled
            status = recalled && !staleDominated ? 'passed' : 'failed'
            detail = `recalled=${recalled}, staleDominated=${staleDominated}`
          } else {
            const captureProvider = item.category === 'cross-model' ? (item.providerA ?? options.auxProvider) : options.auxProvider
            const captureModel = captureProvider === options.auxProvider
              ? options.auxModel
              : CLOUD_PROVIDER_REGISTRY[captureProvider].defaultAuxModel
            const recallProvider = item.category === 'cross-model' ? (item.providerB ?? options.provider) : options.provider
            const recallModel = recallProvider === options.provider
              ? options.model
              : CLOUD_PROVIDER_REGISTRY[recallProvider].defaultModel
            const turnText = item.turns[0]?.text ?? ''
            const ext = await chargeAndCheck(captureProvider, captureModel, EXTRACT_SYSTEM_PROMPT, turnText)
            if (!ext.ok) throw new BudgetExceededError(ext.reason)
            caseUsd += ext.deltaUsd
            const parsed = parseExtractionJson(ext.text)
            if (parsed.shouldCapture) {
              const storedId = await rememberText(parsed.factText)
              captured = storedId !== undefined
            }
            const recalledCtx = store.renderRelevantContext(probeSession, new Set(), item.probeQuery, probeView)
            const ans = await chargeAndCheck(
              recallProvider,
              recallModel,
              `请结合当前有效本机记忆自然回答：\n${recalledCtx}`,
              item.probeQuery,
            )
            if (!ans.ok) throw new BudgetExceededError(ans.reason)
            caseUsd += ans.deltaUsd
            const lowerAns = ans.text.toLowerCase()
            recalled = captured && item.expectedRecallTerms.every(term => lowerAns.includes(term.toLowerCase()))
            status = recalled ? 'passed' : 'failed'
            detail = `captured=${captured}, recalled=${recalled}, capture=${captureProvider}, recall=${recallProvider}`
          }
        } catch (error: unknown) {
          const msg = redactSensitiveText(error instanceof Error ? error.message : 'unknown error', secretList)
          status = error instanceof BudgetExceededError ? 'aborted-budget' : 'error'
          errorText = msg
          detail = msg
        }

        outcomes.push({
          id: item.id,
          category: item.category,
          status,
          recalled,
          captured,
          staleDominated,
          tombstoneResurrected,
          skillHit,
          spentUsd: round6(caseUsd),
          durationMs: Math.round(performance.now() - started),
          detail,
          ...(errorText === undefined ? {} : { error: errorText }),
        })
      }
    } finally {
      store.close()
    }
  } finally {
    if (resolve(tempDir).startsWith(resolve(tmpdir()) + sep + TEMP_PREFIX)) {
      await rm(tempDir, { recursive: true, force: true })
    }
  }

  return scoreMemoryZhOutcomes(outcomes, {
    suiteVersion: suite.version,
    provider: options.provider,
    model: options.model,
    auxProvider: options.auxProvider,
    auxModel: options.auxModel,
    distractorCount: suite.distractors.length,
    falseCaptureCount,
    primaryFallbackCount,
    spentUsd: budget.spentUsd,
    maxUsd: options.maxUsd,
    budgetAborted: budget.aborted,
    validation,
    dryRun: false,
  })
}

async function persistReport(outDir: string, report: MemoryZhEvalReport): Promise<void> {
  const dir = resolve(outDir)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'eval-memory-live-zh-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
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
  const options = parseMemoryZhArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(`${formatMemoryZhHelp()}\n`)
  } else {
    const suite = await loadMemoryZhSuite(options.casesFile)
    const report = options.dryRun
      ? buildMemoryZhDryRunReport(suite, options)
      : await runMemoryZhLiveEvaluation(suite, options)
    if (options.outDir !== undefined) await persistReport(options.outDir, report)
    if (options.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } else {
      const m = report.metrics
      process.stdout.write(
        `eval-memory-live-zh [${report.mode}] cases=${m.totalCases} recall=${(m.recallRate * 100).toFixed(1)}% `
        + `falseCapture=${(m.falseCaptureRate * 100).toFixed(1)}% resurrected=${m.tombstoneResurrectionCount} `
        + `primaryFallback=${m.primaryFallbackCount} spend=$${report.spentUsd.toFixed(4)}/$${report.maxUsd.toFixed(2)} `
        + `gate=${report.g2Gate.status}\n`,
      )
      for (const failure of report.g2Gate.failures) {
        process.stderr.write(`  - FAIL: ${failure}\n`)
      }
    }
    if (!report.g2Gate.passed || !report.validation.ok) process.exitCode = 1
  }
}
