/**
 * Regression test locking the 24-task Avenlo Offline Trace Eval Harness
 * and its Meta-Harness `score.json` + `trace.jsonl` artifact output.
 */

import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runAvenloOfflineEval } from './eval-avenlo-harness.ts'

async function countTempSpillDirs(): Promise<number> {
  const entries = await readdir(tmpdir())
  return entries.filter(name => /^dsh-(?:subprocess|tool-spill)-/u.test(name)).length
}

describe('eval-avenlo-harness (24-task offline trace suite)', () => {
  it('passes all 24 real-module tasks across 6 domains, measures all 5 presets, and leaks 0 temp spill dirs', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'avenlo-eval-out-'))
    const spillBefore = await countTempSpillDirs()
    try {
      const report = await runAvenloOfflineEval({ outDir })
      expect(report.totalTasks).toBe(24)
      expect(report.failedTasks).toBe(0)
      expect(report.passedTasks).toBe(24)
      expect(report.passRatePercent).toBe(100)
      expect(report.llmCallCount).toBe(0)

      expect(report.overheadSavings.savedPercent).toBeGreaterThanOrEqual(80)
      for (const preset of ['standard', 'super-agent', 'cordis'] as const) {
        expect(report.presetOverheads[preset].savings.savedPercent).toBeGreaterThanOrEqual(80)
        expect(report.presetOverheads[preset].savings.totalTools).toBeGreaterThanOrEqual(65)
        expect(report.presetOverheads[preset].turn1ToolNames.length).toBeLessThanOrEqual(10)
      }
      expect(report.presetOverheads.ptc.turn1ToolNames).toContain('run_code')
      expect(report.presetOverheads.ptc.savings.savedPercent).toBeGreaterThanOrEqual(75)
      expect(report.presetOverheads.minimal.savings.savedPercent).toBeGreaterThanOrEqual(70)

      expect(report.realRuntimeChecks.r1Compaction1MCeilings).toEqual({
        progressiveMaskTokens: 720_000,
        thresholdTokens: 900_000,
        retainTokens: 137_706,
      })
      expect(report.realRuntimeChecks.r3AdaptiveRouting).toEqual({
        lightTier: 'light',
        heavyTier: 'heavy',
        heavyEscalateToMax: true,
      })
      expect(report.realRuntimeChecks.r4LazyPresetActivation).toMatchObject({
        lazyActivation: true,
        eagerPresets: [],
        activeCompositionsAfterDeclare: [],
        activeCompositionsAfterList: [],
        standardStatusAfterDeclare: 'declared',
        superAgentStatusAfterDeclare: 'declared',
        standardActiveAfterMount: true,
      })
      expect(report.realRuntimeChecks.r4LazyPresetActivation.listedPresetIds).toEqual([
        'standard',
        'ptc',
        'minimal',
        'cordis',
        'super-agent',
      ])
      for (const stats of Object.values(report.byDomain)) {
        expect(stats.total).toBe(4)
        expect(stats.passed).toBe(4)
      }

      const t21 = report.tasks.find(t => t.id === 'T21')
      const t22 = report.tasks.find(t => t.id === 'T22')
      expect(t21?.detail).toContain('str_replace_editor(view vs edit)=ok')
      expect(t22?.detail).toContain('tailTraceRetained=true')

      const rawScore: unknown = JSON.parse(await readFile(join(outDir, 'score.json'), 'utf8'))
      expect(rawScore).toMatchObject({ passedTasks: 24, totalTasks: 24, llmCallCount: 0 })

      const traceLines = (await readFile(join(outDir, 'trace.jsonl'), 'utf8')).trim().split('\n')
      expect(traceLines).toHaveLength(24)

      const spillAfter = await countTempSpillDirs()
      expect(spillAfter).toBeLessThanOrEqual(spillBefore)
    } finally {
      if (resolve(outDir).startsWith(resolve(tmpdir()) + sep + 'avenlo-eval-out-')) {
        await rm(outDir, { recursive: true, force: true })
      }
    }
  }, 45_000)
})
