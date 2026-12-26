/**
 * Regression test locking the 24-task Avenlo 0.4 Offline Trace & Static Preset KV-Cache
 * Conservation Eval Harness and its Meta-Harness `score.json` + `trace.jsonl` artifact output.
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

describe('eval-avenlo-harness (24-task 0.4 static preset & KV-cache offline trace suite)', () => {
  it('passes all 24 real-module tasks across 6 domains, verifies standard-vs-chat static freeze, and leaks 0 temp spill dirs', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'avenlo-eval-out-'))
    const spillBefore = await countTempSpillDirs()
    try {
      const report = await runAvenloOfflineEval({ outDir })
      expect(report.totalTasks).toBe(24)
      expect(report.failedTasks, report.tasks.filter(t => !t.passed).map(t => `${t.id}: ${t.error ?? ''}`).join('\n')).toBe(0)
      expect(report.passedTasks).toBe(24)
      expect(report.passRatePercent).toBe(100)
      expect(report.llmCallCount).toBe(0)
      expect(report.mockTurnCount).toBe(6)

      expect(report.isolationSummary.zeroRetiredTools).toBe(true)
      expect(report.isolationSummary.standardHasZeroChatOnlyLeaks).toBe(true)
      expect(report.isolationSummary.avenloSavedPercentVsChat).toBeGreaterThanOrEqual(50)
      expect(report.presetOverheads.standard.toolNames).toContain('avenlo_memory_search')
      expect(report.presetOverheads.standard.toolNames).toContain('avenlo_kb_read')
      expect(report.presetOverheads.standard.toolNames).not.toContain('avenlo_voice_hangup')
      expect(report.presetOverheads.standard.toolNames).not.toContain('avenlo_qq_send')
      expect(report.presetOverheads.standard.toolNames).not.toContain('avenlo_qq_list_contacts')
      expect(report.presetOverheads.chat.toolNames).toContain('avenlo_companion_get')
      expect(report.presetOverheads.chat.toolNames).toContain('avenlo_graph_write')
      expect(report.presetOverheads.chat.toolNames).toContain('avenlo_explain_widget')
      expect(report.presetOverheads.chat.toolNames).toContain('avenlo_voice_hangup')
      expect(report.presetOverheads.chat.toolNames).toContain('avenlo_qq_send')
      expect(report.presetOverheads.chat.toolNames).toContain('avenlo_qq_list_contacts')
      expect(report.presetOverheads.ptc.toolNames).toContain('run_code')

      expect(report.realRuntimeChecks.r1Compaction1MCeilings.thresholdTokens).toBeGreaterThan(0)
      expect(report.realRuntimeChecks.r1Compaction1MCeilings.quoteTokens).toBeGreaterThan(0)
      expect(report.realRuntimeChecks.r1Compaction1MCeilings.retainTokens).toBeGreaterThanOrEqual(0)
      expect(report.realRuntimeChecks.r3AdaptiveRouting).toEqual({
        greetingTier: 'light',
        shortCodeTier: 'medium',
        heavyTier: 'heavy',
        heavyEscalateToMax: true,
      })
      expect(report.realRuntimeChecks.r4StaticPresetRegistry).toMatchObject({
        defaultPresetId: 'standard',
        brokenPresetIds: [],
        chatPresetIncludesRuntimeContext: true,
        chatPresetUnrestrictedTools: true,
      })
      expect(report.realRuntimeChecks.r4StaticPresetRegistry.listedPresetIds).toEqual([
        'standard',
        'chat',
        'ptc',
        'minimal',
        'cordis',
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
  }, 60_000)
})
