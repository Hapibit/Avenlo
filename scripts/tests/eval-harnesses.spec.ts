/**
 * Deterministic 0-network unit tests covering the G1 cloud-10 benchmark harness
 * (`scripts/eval-avenlo-cloud-10.ts`) and the G2 20-case Chinese memory golden harness
 * (`scripts/eval-memory-live-zh.ts` + `scripts/eval-memory-live-zh.cases.json`).
 */

import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  aggregateCloud10Comparison,
  buildCloud10DryRunReport,
  checkBudgetGuard,
  CLOUD_10_TASKS,
  CLOUD_EVAL_ARM_TOOLS,
  computeToolsCatalogDigest,
  DEFAULT_CLOUD_10_MAX_USD,
  estimateCallCostUsd,
  formatCloud10Help,
  parseCloud10Args,
  redactSensitiveText,
  validateCloud10Tasks,
  type CloudTaskArmMetrics,
} from '../eval-avenlo-cloud-10.ts'
import {
  buildMemoryZhDryRunReport,
  DEFAULT_MEMORY_ZH_MAX_USD,
  formatMemoryZhHelp,
  loadMemoryZhSuite,
  parseMemoryZhArgs,
  scoreMemoryZhOutcomes,
  TEMPLATE_PHRASE_BLOCKLIST,
  validateMemoryZhSuite,
  type MemoryZhCaseOutcome,
} from '../eval-memory-live-zh.ts'

const CASES_JSON_PATH = resolve(import.meta.dirname, '../eval-memory-live-zh.cases.json')

function makeCloudRow(overrides: Partial<CloudTaskArmMetrics> & {
  readonly taskId: string
  readonly arm: CloudTaskArmMetrics['arm']
}): CloudTaskArmMetrics {
  return {
    category: 'code-edit',
    status: 'completed',
    turns: 4,
    firstPassRate: 1,
    totalUsd: 0.04,
    kvCacheHitRate: 0.65,
    toolsDigest: 'digest-frozen',
    toolsDigestDrift: 0,
    toolCount: overrides.arm === 'avenlo-super-agent' ? 23 : 17,
    tokens: { inputTokens: 1000, cacheReadTokens: 1500, cacheWriteTokens: 0, outputTokens: 400 },
    durationMs: 1200,
    costSource: 'companion-table',
    ...overrides,
  }
}

function makeMemoryOutcome(overrides: Partial<MemoryZhCaseOutcome> & {
  readonly id: string
  readonly category: MemoryZhCaseOutcome['category']
}): MemoryZhCaseOutcome {
  return {
    status: 'passed',
    recalled: overrides.category !== 'tombstone-forget',
    captured: true,
    staleDominated: false,
    tombstoneResurrected: false,
    skillHit: overrides.category === 'pitfall-skill',
    spentUsd: 0.01,
    durationMs: 500,
    detail: 'ok',
    ...overrides,
  }
}

describe('eval-avenlo-cloud-10 harness (G1)', () => {
  it('validates 10 tasks with exact 4+3+3 category quotas and frozen <=30 tool catalog', () => {
    const validation = validateCloud10Tasks(CLOUD_10_TASKS)
    expect(validation.ok).toBe(true)
    expect(validation.totalTasks).toBe(10)
    expect(validation.categoryCounts).toEqual({
      'code-edit': 4,
      debug: 3,
      analysis: 3,
    })
    expect(validation.avenloToolCount).toBeLessThanOrEqual(30)
    expect(validation.issues).toEqual([])
    const digestA = computeToolsCatalogDigest(CLOUD_EVAL_ARM_TOOLS['avenlo-super-agent'])
    const digestB = computeToolsCatalogDigest(CLOUD_EVAL_ARM_TOOLS['avenlo-super-agent'])
    expect(digestA).toBe(digestB)
    expect(CLOUD_EVAL_ARM_TOOLS['avenlo-super-agent'].some(t => t.name === 'avenlo_tools_search')).toBe(false)
  })

  it('parses CLI options cleanly with signposting errors on invalid flags or budgets', () => {
    const defaults = parseCloud10Args([])
    expect(defaults.maxUsd).toBe(DEFAULT_CLOUD_10_MAX_USD)
    expect(defaults.dryRun).toBe(false)
    expect(defaults.json).toBe(false)

    const custom = parseCloud10Args([
      '--dry-run', '--json', '--provider', 'openai', '--model', 'gpt-4o-mini', '--max-usd', '2.5', '--cases', 'c01,d01',
    ])
    expect(custom).toMatchObject({
      dryRun: true,
      json: true,
      provider: 'openai',
      model: 'gpt-4o-mini',
      maxUsd: 2.5,
      caseIds: ['C01', 'D01'],
    })

    expect(() => parseCloud10Args(['--provider', 'bad-vendor'])).toThrow(/unknown --provider/u)
    expect(() => parseCloud10Args(['--max-usd', '0'])).toThrow(/invalid --max-usd/u)
    expect(() => parseCloud10Args(['--unknown'])).toThrow(/unknown option/u)
    expect(formatCloud10Help()).toContain('--max-usd')
  })

  it('delegates pricing lookup, enforces --max-usd hard cap, and redacts credentials', () => {
    const sample = { inputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
    expect(estimateCallCostUsd('deepseek-official', 'deepseek-chat', sample)).toEqual({
      usd: 0.27,
      source: 'companion-table',
    })
    expect(estimateCallCostUsd('openai', 'gpt-5-mini', sample)).toEqual({
      usd: 0.25,
      source: 'supplemental-table',
    })
    expect(estimateCallCostUsd('ollama', 'qwen2.5-coder:14b', sample)).toEqual({
      usd: 0,
      source: 'local-free',
    })
    expect(estimateCallCostUsd('openai', 'custom-private-model', sample)).toEqual({
      usd: null,
      source: 'unknown',
    })

    expect(checkBudgetGuard(4.5, 0.4, 5.0).allowed).toBe(true)
    const blocked = checkBudgetGuard(4.6, 0.5, 5.0)
    expect(blocked.allowed).toBe(false)
    expect(blocked.reason).toContain('--max-usd')

    const redacted = redactSensitiveText(
      'error Authorization: Bearer sk-secret123456789 x-api-key: my-key-123456 raw=abcd1234secret',
      ['abcd1234secret'],
    )
    expect(redacted).not.toContain('sk-secret123456789')
    expect(redacted).not.toContain('my-key-123456')
    expect(redacted).not.toContain('abcd1234secret')
  })

  it('passes G1 gate when thresholds are met and fails immediately on drift or budget abort', () => {
    const passing = aggregateCloud10Comparison([
      makeCloudRow({ taskId: 'C01', arm: 'baseline-dsh-standard', turns: 8, totalUsd: 0.10, firstPassRate: 1 }),
      makeCloudRow({ taskId: 'C01', arm: 'avenlo-super-agent', turns: 5, totalUsd: 0.06, firstPassRate: 1 }),
    ], {
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      maxUsd: 5.0,
      spentUsd: 0.16,
      budgetAborted: false,
    })
    expect(passing.g1Gate.status).toBe('pass')
    expect(passing.g1Gate.passed).toBe(true)
    expect(passing.comparison.stepReduction).toBeCloseTo(0.375, 4)
    expect(passing.comparison.costReduction).toBeCloseTo(0.4, 4)

    const driftFail = aggregateCloud10Comparison([
      makeCloudRow({ taskId: 'C01', arm: 'baseline-dsh-standard', turns: 8, totalUsd: 0.10, firstPassRate: 1 }),
      makeCloudRow({ taskId: 'C01', arm: 'avenlo-super-agent', turns: 5, totalUsd: 0.06, firstPassRate: 1, toolsDigestDrift: 1 }),
    ], {
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      maxUsd: 5.0,
      spentUsd: 0.16,
      budgetAborted: false,
    })
    expect(driftFail.g1Gate.passed).toBe(false)
    expect(driftFail.g1Gate.failures.some(f => f.includes('toolsDigestDrift=1'))).toBe(true)

    const abortFail = aggregateCloud10Comparison([
      makeCloudRow({ taskId: 'C01', arm: 'baseline-dsh-standard', turns: 8, totalUsd: 0.10, firstPassRate: 1 }),
      makeCloudRow({ taskId: 'C01', arm: 'avenlo-super-agent', turns: 5, totalUsd: 0.06, firstPassRate: 1 }),
    ], {
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      maxUsd: 0.1,
      spentUsd: 0.16,
      budgetAborted: true,
    })
    expect(abortFail.g1Gate.passed).toBe(false)
    expect(abortFail.g1Gate.failures.some(f => f.includes('budget guard'))).toBe(true)
  })

  it('produces valid JSON-serializable --dry-run output without claiming live G1 pass', () => {
    const opts = parseCloud10Args(['--dry-run', '--json', '--cases', 'C01,A02'])
    const report = buildCloud10DryRunReport(opts)
    const roundTrip = JSON.parse(JSON.stringify(report)) as typeof report
    expect(roundTrip.mode).toBe('dry-run')
    expect(roundTrip.g1Gate.status).toBe('not-evaluated-dry-run')
    expect(roundTrip.validation.ok).toBe(true)
    expect(roundTrip.results).toHaveLength(4)
  })
})

describe('eval-memory-live-zh harness (G2)', () => {
  it('validates all 20 golden Chinese cases with exact 6+4+3+3+4 quotas and zero template stuffing', async () => {
    const suite = await loadMemoryZhSuite(CASES_JSON_PATH)
    const validation = validateMemoryZhSuite(suite)
    expect(validation.ok).toBe(true)
    expect(validation.totalCases).toBe(20)
    expect(validation.categoryCounts).toEqual({
      'natural-capture': 6,
      'conflict-update': 4,
      'cross-model': 3,
      'tombstone-forget': 3,
      'pitfall-skill': 4,
    })
    expect(validation.templateHits).toEqual([])
    expect(validation.distractorCount).toBeGreaterThanOrEqual(5)
    for (const item of suite.cases) {
      for (const turn of item.turns) {
        for (const phrase of TEMPLATE_PHRASE_BLOCKLIST) {
          expect(turn.text.includes(phrase)).toBe(false)
        }
      }
    }
  })

  it('parses CLI flags cleanly with --max-usd default 3.0 and clear errors', () => {
    const defaults = parseMemoryZhArgs([])
    expect(defaults.maxUsd).toBe(DEFAULT_MEMORY_ZH_MAX_USD)
    expect(defaults.auxProvider).toBe(defaults.provider)

    const custom = parseMemoryZhArgs([
      '--dry-run', '--json', '--provider', 'deepseek-official', '--aux-provider', 'aliyun-bailian', '--max-usd', '1.5',
    ])
    expect(custom).toMatchObject({
      dryRun: true,
      json: true,
      provider: 'deepseek-official',
      auxProvider: 'aliyun-bailian',
      maxUsd: 1.5,
    })
    expect(() => parseMemoryZhArgs(['--aux-provider', 'unknown'])).toThrow(/unknown --aux-provider/u)
    expect(() => parseMemoryZhArgs(['--max-usd', '-2'])).toThrow(/invalid --max-usd/u)
    expect(formatMemoryZhHelp()).toContain('--aux-provider')
  })

  it('passes G2 gate on healthy scores and fails immediately on tombstone resurrection or primary fallback', async () => {
    const suite = await loadMemoryZhSuite(CASES_JSON_PATH)
    const validation = validateMemoryZhSuite(suite)
    const allPassOutcomes = suite.cases.map(item => makeMemoryOutcome({ id: item.id, category: item.category }))
    const baseOpts = {
      suiteVersion: suite.version,
      provider: 'deepseek-official' as const,
      model: 'deepseek-chat',
      auxProvider: 'aliyun-bailian' as const,
      auxModel: 'qwen-flash',
      distractorCount: 10,
      falseCaptureCount: 1,
      primaryFallbackCount: 0,
      spentUsd: 0.42,
      maxUsd: 3.0,
      budgetAborted: false,
      validation,
    }

    const passed = scoreMemoryZhOutcomes(allPassOutcomes, baseOpts)
    expect(passed.g2Gate.status).toBe('pass')
    expect(passed.g2Gate.passed).toBe(true)
    expect(passed.metrics.recallRate).toBe(1)
    expect(passed.metrics.falseCaptureRate).toBe(0.1)

    const resurrectedOutcomes = allPassOutcomes.map(item =>
      item.id === 'TF01' ? { ...item, tombstoneResurrected: true, recalled: false, status: 'failed' as const } : item,
    )
    const resurrected = scoreMemoryZhOutcomes(resurrectedOutcomes, baseOpts)
    expect(resurrected.g2Gate.passed).toBe(false)
    expect(resurrected.g2Gate.failures.some(f => f.includes('tombstoneResurrectionCount=1'))).toBe(true)

    const fallback = scoreMemoryZhOutcomes(allPassOutcomes, { ...baseOpts, primaryFallbackCount: 1 })
    expect(fallback.g2Gate.passed).toBe(false)
    expect(fallback.g2Gate.failures.some(f => f.includes('primaryFallbackCount=1'))).toBe(true)

    const lowRecallOutcomes = allPassOutcomes.map((item, idx) =>
      item.category !== 'tombstone-forget' && idx < 4 ? { ...item, recalled: false, status: 'failed' as const } : item,
    )
    const lowRecall = scoreMemoryZhOutcomes(lowRecallOutcomes, baseOpts)
    expect(lowRecall.g2Gate.passed).toBe(false)
    expect(lowRecall.g2Gate.failures.some(f => f.includes('recallRate='))).toBe(true)
  })

  it('produces valid JSON-serializable --dry-run output offline', async () => {
    const suite = await loadMemoryZhSuite(CASES_JSON_PATH)
    const opts = parseMemoryZhArgs(['--dry-run', '--json'])
    const report = buildMemoryZhDryRunReport(suite, opts)
    const roundTrip = JSON.parse(JSON.stringify(report)) as typeof report
    expect(roundTrip.mode).toBe('dry-run')
    expect(roundTrip.g2Gate.status).toBe('not-evaluated-dry-run')
    expect(roundTrip.validation.ok).toBe(true)
    expect(roundTrip.outcomes).toHaveLength(20)
  })
})
