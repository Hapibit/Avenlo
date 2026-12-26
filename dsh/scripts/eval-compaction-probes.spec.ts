import { describe, expect, it } from 'vitest'
import { runCompactionProbes } from './eval-compaction-probes.ts'

describe('eval-compaction-probes benchmark CLI', () => {
  it('passes all 6 deterministic compaction fidelity and context-economics probes with 0 LLM calls', async () => {
    const report = await runCompactionProbes()
    expect(report.passed).toBe(true)
    expect(report.passedProbes).toBe(6)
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
  })
})
