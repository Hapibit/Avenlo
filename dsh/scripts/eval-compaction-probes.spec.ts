import { describe, expect, it } from 'vitest'
import { runCompactionProbes } from './eval-compaction-probes.ts'

describe('eval-compaction-probes benchmark CLI', () => {
  it('passes all 8 deterministic compaction fidelity and context-economics probes with 0 LLM calls', async () => {
    const report = await runCompactionProbes()
    expect(report.passed).toBe(true)
    expect(report.totalProbes).toBe(8)
    expect(report.passedProbes).toBe(8)
    expect(report.failedProbes).toBe(0)
    expect(report.llmCallCount).toBe(0)
    for (const probe of report.probes) {
      expect(probe.passed, `${probe.id}: ${probe.failures.join('; ')}`).toBe(true)
    }

    const p4 = report.probes.find(p => p.id === 'p4-anchored-compaction-contract')
    expect(p4?.metrics).toMatchObject({
      spillPreserved: true,
      windowsPathPreserved: true,
      readGrepDidNotClearErrors: true,
      priorCheckpointDeltaActive: true,
      engineCommitted: true,
    })

    const p5 = report.probes.find(p => p.id === 'p5-tail-task-anchor')
    expect(p5?.metrics).toMatchObject({
      casualFired: false,
      kvPrefixInvariant: true,
      step6Anchored: true,
      postCompactionAnchored: true,
      step1PostCompactionAnchored: true,
    })

    const p6 = report.probes.find(p => p.id === 'p6-layer1-context-economics')
    expect(p6?.metrics).toMatchObject({
      under25msTarget: true,
      leakedSpillDirCount: 0,
      llmCalls: 0,
    })
    expect(Number(p6?.metrics['staleReadPrunedCount'] ?? 0)).toBeGreaterThan(0)
    expect(Number(p6?.metrics['supersededSearchPrunedCount'] ?? 0)).toBeGreaterThan(0)
    expect(Number(p6?.metrics['compactionPruneEventCount'] ?? 0)).toBeGreaterThan(0)

    const p7 = report.probes.find(p => p.id === 'p7-anchor-overflow-priority')
    expect(p7?.metrics).toMatchObject({
      withinCap6k: true,
      tier1AllSurvived: true,
      llmCalls: 0,
    })
    expect(Number(p7?.metrics['messageCount'] ?? 0)).toBeGreaterThanOrEqual(150)
    expect(Number(p7?.metrics['tier2Chars'] ?? 0)).toBeGreaterThan(8000)

    const p8 = report.probes.find(p => p.id === 'p8-spill-barrier-cjk-fold')
    expect(p8?.metrics).toMatchObject({
      asyncLosslessCount: 12,
      asyncEnoentCount: 0,
      asyncObsSpilled: 0,
      leakedAsyncFiles: 0,
      prunerFlushBarrierVerified: true,
      bashLosslessCount: 12,
      enoentCount: 0,
      diskFileCount: 12,
      observeSpilledEntries: 0,
      proactiveSelected: true,
      marathonSelected: true,
      systemProtected: true,
      totalOrphanPairs: 0,
      llmCalls: 0,
    })
  })
})
