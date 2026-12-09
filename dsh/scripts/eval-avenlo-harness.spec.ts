/**
 * Regression test locking the 24-task Avenlo Offline Trace Eval Harness
 * and its Meta-Harness `score.json` + `trace.jsonl` artifact output.
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runAvenloOfflineEval } from './eval-avenlo-harness.ts'

describe('eval-avenlo-harness (24-task offline trace suite)', () => {
  it('passes all 24 real-module tasks across 6 domains and emits valid score.json + trace.jsonl', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'avenlo-eval-out-'))
    try {
      const report = await runAvenloOfflineEval({ outDir })
      expect(report.totalTasks).toBe(24)
      expect(report.failedTasks).toBe(0)
      expect(report.passedTasks).toBe(24)
      expect(report.passRatePercent).toBe(100)
      expect(report.overheadSavings.savedPercent).toBeGreaterThanOrEqual(65)
      for (const stats of Object.values(report.byDomain)) {
        expect(stats.total).toBe(4)
        expect(stats.passed).toBe(4)
      }

      const rawScore: unknown = JSON.parse(await readFile(join(outDir, 'score.json'), 'utf8'))
      expect(rawScore).toMatchObject({ passedTasks: 24, totalTasks: 24 })

      const traceLines = (await readFile(join(outDir, 'trace.jsonl'), 'utf8')).trim().split('\n')
      expect(traceLines).toHaveLength(24)
    } finally {
      if (resolve(outDir).startsWith(resolve(tmpdir()) + sep + 'avenlo-eval-out-')) {
        await rm(outDir, { recursive: true, force: true })
      }
    }
  })
})
