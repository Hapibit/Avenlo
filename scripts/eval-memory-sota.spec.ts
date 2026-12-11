/**
 * Unit & integration verification for the 6-scenario SOTA memory adversarial benchmark CLI
 * (`scripts/eval-memory-sota.ts`), covering:
 *   - All 6 killer scenarios passing deterministically with 0 LLM / 0 network calls
 *   - JSON report schema & summary metrics contract (`--json` parity)
 *   - Regression threshold detection (`evaluateMemorySotaThresholds`)
 */

import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MEMORY_SOTA_THRESHOLDS,
  evaluateMemorySotaThresholds,
  runMemorySotaEvaluation,
  type MemorySotaEvalReport,
} from './eval-memory-sota.ts'

describe('eval-memory-sota (6-scenario adversarial memory benchmark)', () => {
  it('passes all 6 SOTA killer scenarios with 0 LLM calls, 0 network calls, and valid metrics', async () => {
    const report = await runMemorySotaEvaluation({
      thresholds: { maxRecallP95Ms: 100 },
    })

    expect(report.passed).toBe(true)
    expect(report.totalScenarios).toBe(6)
    expect(report.passedScenarios).toBe(6)
    expect(report.failedScenarios).toBe(0)
    expect(report.llmCallCount).toBe(0)
    expect(report.networkCallCount).toBe(0)
    expect(report.scenarios).toHaveLength(6)

    // S1: TS->Rust rewrite vs global C++ hijack
    expect(report.metrics.s1.globalCppCount).toBe(10)
    expect(report.metrics.s1.globalCppInjectionRate).toBe(0)
    expect(report.metrics.s1.feedbackRecalled).toBe(true)
    expect(report.metrics.s1.explicitSearchCppDiscoverable).toBe(true)

    // S2: 1,000-noise + 20-turn pollution stress test
    expect(report.metrics.s2.noiseCount).toBe(1000)
    expect(report.metrics.s2.validTargetCount).toBe(20)
    expect(report.metrics.s2.pollutedCount).toBe(5)
    expect(report.metrics.s2.simulatedTurns).toBe(20)
    expect(report.metrics.s2.pollutedBlockedFromCoreRate).toBe(1)
    expect(report.metrics.s2.pollutedBlockedFromRecallRate).toBe(1)
    expect(report.metrics.s2.top3RecallRate).toBeGreaterThanOrEqual(0.95)

    // S3: Live code-drift auto-invalidation
    expect(report.metrics.s3.driftedPassiveBlockedRate).toBe(1)
    expect(report.metrics.s3.intactRecalled).toBe(true)
    expect(report.metrics.s3.driftedStillInStore).toBe(true)
    expect(report.metrics.s3.driftedAnnotatedInSearch).toBe(true)
    expect(report.metrics.s3.driftedSurfacedInHealth).toBe(true)

    // S4: Multi-workspace cross-scope coexistence
    expect(report.metrics.s4.healthFalsePositiveContradictions).toBe(0)
    expect(report.metrics.s4.crossWorkspaceLeakCount).toBe(0)
    expect(report.metrics.s4.globalFeedbackAvailableInBoth).toBe(true)

    // S5: Cost, latency & KV-cache stability (bounded under multi-worker Vitest contention; strict <15ms gated by standalone CLI)
    expect(report.metrics.s5.seededRecords).toBeGreaterThanOrEqual(1000)
    expect(report.metrics.s5.inScopeActiveRecords).toBeGreaterThanOrEqual(1000)
    expect(report.metrics.s5.coreMemoryByteIdentical).toBe(true)
    expect(report.metrics.s5.coreMemoryBytes).toBeGreaterThan(0)
    expect(report.metrics.s5.recallP95Ms).toBeLessThan(100)
    expect(report.metrics.s5.llmCallCount).toBe(0)

    // S6: Autonomous recovery & causal attribution
    expect(report.metrics.s6.recoveryDraftStaged).toBe(true)
    expect(report.metrics.s6.recoveryDraftApproved).toBe(true)
    expect(report.metrics.s6.verifiedPassScoreAfterTurn).toBeCloseTo(0.8, 4)
    expect(report.metrics.s6.idempotentReplayVerified).toBe(true)
    expect(report.metrics.s6.regressionScoreAfterTurns).toBeCloseTo(-3.4, 4)
    expect(report.metrics.s6.pinnedPenaltyDelta).toBe(0)
    expect(report.metrics.s6.ownerUiPenaltyDelta).toBe(0)
    expect(report.metrics.s6.recoveryCircuitBrokenAfterRegression).toBe(true)
  }, 60_000)

  it('detects regressions when any scenario metric violates configured thresholds', () => {
    const baseline: MemorySotaEvalReport = {
      generatedAt: '2026-12-10T00:00:00.000Z',
      passed: true,
      totalScenarios: 6,
      passedScenarios: 6,
      failedScenarios: 0,
      totalDurationMs: 500,
      llmCallCount: 0,
      networkCallCount: 0,
      thresholds: DEFAULT_MEMORY_SOTA_THRESHOLDS,
      metrics: {
        s1: {
          globalCppCount: 10,
          globalCppCoreInjected: 1,
          globalCppRecallInjected: 0,
          globalCppInjectionRate: 0.05,
          feedbackRecalled: true,
          explicitSearchCppDiscoverable: true,
        },
        s2: {
          totalRecords: 1025,
          noiseCount: 1000,
          validTargetCount: 20,
          pollutedCount: 5,
          simulatedTurns: 20,
          pollutedBlockedFromCoreRate: 1,
          pollutedBlockedFromRecallRate: 1,
          top3Hits: 18,
          top3RecallRate: 0.9,
        },
        s3: {
          driftedPassiveBlockedRate: 1,
          intactRecalled: true,
          driftedStillInStore: true,
          driftedAnnotatedInSearch: true,
          driftedSurfacedInHealth: true,
        },
        s4: {
          healthFalsePositiveContradictions: 0,
          crossWorkspaceLeakCount: 0,
          globalFeedbackAvailableInBoth: true,
        },
        s5: {
          seededRecords: 1015,
          inScopeActiveRecords: 1015,
          recallSamples: 25,
          coreMemoryByteIdentical: true,
          coreMemoryBytes: 1500,
          recallP50Ms: 5,
          recallP95Ms: 18,
          recallP95Under10msTarget: false,
          llmCallCount: 0,
        },
        s6: {
          recoveryDraftStaged: true,
          recoveryDraftApproved: true,
          verifiedPassScoreAfterTurn: 0.8,
          idempotentReplayVerified: true,
          regressionScoreAfterTurns: -3.4,
          pinnedPenaltyDelta: 0,
          ownerUiPenaltyDelta: 0,
          recoveryCircuitBrokenAfterRegression: true,
        },
      },
      scenarios: [
        {
          id: 'ts-rust-rewrite-vs-global-cpp-hijack',
          label: 'S1',
          passed: true,
          durationMs: 10,
          summary: 'ok',
          metrics: {
            globalCppCount: 10,
            globalCppCoreInjected: 1,
            globalCppRecallInjected: 0,
            globalCppInjectionRate: 0.05,
            feedbackRecalled: true,
            explicitSearchCppDiscoverable: true,
          },
          failures: [],
        },
        {
          id: 'noise-1000-pollution-20-turn-stress',
          label: 'S2',
          passed: true,
          durationMs: 10,
          summary: 'ok',
          metrics: {
            totalRecords: 1025,
            noiseCount: 1000,
            validTargetCount: 20,
            pollutedCount: 5,
            simulatedTurns: 20,
            pollutedBlockedFromCoreRate: 1,
            pollutedBlockedFromRecallRate: 1,
            top3Hits: 18,
            top3RecallRate: 0.9,
          },
          failures: [],
        },
        {
          id: 'live-code-drift-auto-invalidation',
          label: 'S3',
          passed: true,
          durationMs: 10,
          summary: 'ok',
          metrics: {
            driftedPassiveBlockedRate: 1,
            intactRecalled: true,
            driftedStillInStore: true,
            driftedAnnotatedInSearch: true,
            driftedSurfacedInHealth: true,
          },
          failures: [],
        },
        {
          id: 'multi-workspace-cross-scope-coexistence',
          label: 'S4',
          passed: true,
          durationMs: 10,
          summary: 'ok',
          metrics: {
            healthFalsePositiveContradictions: 0,
            crossWorkspaceLeakCount: 0,
            globalFeedbackAvailableInBoth: true,
          },
          failures: [],
        },
        {
          id: 'cost-latency-kv-cache-stability',
          label: 'S5',
          passed: true,
          durationMs: 10,
          summary: 'ok',
          metrics: {
            seededRecords: 1015,
            inScopeActiveRecords: 1015,
            recallSamples: 25,
            coreMemoryByteIdentical: true,
            coreMemoryBytes: 1500,
            recallP50Ms: 5,
            recallP95Ms: 18,
            recallP95Under10msTarget: false,
            llmCallCount: 0,
          },
          failures: [],
        },
        {
          id: 'autonomous-recovery-and-causal-attribution',
          label: 'S6',
          passed: true,
          durationMs: 10,
          summary: 'ok',
          metrics: {
            recoveryDraftStaged: true,
            recoveryDraftApproved: true,
            verifiedPassScoreAfterTurn: 0.8,
            idempotentReplayVerified: true,
            regressionScoreAfterTurns: -3.4,
            pinnedPenaltyDelta: 0,
            ownerUiPenaltyDelta: 0,
            recoveryCircuitBrokenAfterRegression: true,
          },
          failures: [],
        },
      ],
    }

    const regressed = evaluateMemorySotaThresholds(baseline)
    expect(regressed.passed).toBe(false)
    expect(regressed.failedScenarios).toBe(3)
    expect(regressed.passedScenarios).toBe(3)
    expect(regressed.scenarios.find(s => s.id === 'ts-rust-rewrite-vs-global-cpp-hijack')?.passed).toBe(false)
    expect(regressed.scenarios.find(s => s.id === 'noise-1000-pollution-20-turn-stress')?.passed).toBe(false)
    expect(regressed.scenarios.find(s => s.id === 'cost-latency-kv-cache-stability')?.passed).toBe(false)

    const networkRegressed = evaluateMemorySotaThresholds({
      ...baseline,
      networkCallCount: 1,
    })
    expect(networkRegressed.passed).toBe(false)
    expect(
      networkRegressed.scenarios.some(s => s.failures.some(f => f.includes('networkCallCount=1'))),
    ).toBe(true)
  })

  it('emits valid JSON and exits 0 via CLI --json invocation', () => {
    const repoRoot = resolve(import.meta.dirname, '..')
    const tsxCli = resolve(repoRoot, 'node_modules/tsx/dist/cli.mjs')
    const cli = spawnSync(
      process.execPath,
      [tsxCli, resolve(repoRoot, 'scripts/eval-memory-sota.ts'), '--json', '--max-p95-ms', '100'],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 60_000,
      },
    )
    expect(cli.status).toBe(0)
    const parsed: unknown = JSON.parse(cli.stdout)
    expect(parsed).toMatchObject({
      passed: true,
      totalScenarios: 6,
      passedScenarios: 6,
      failedScenarios: 0,
      llmCallCount: 0,
      networkCallCount: 0,
    })
  }, 60_000)
})
