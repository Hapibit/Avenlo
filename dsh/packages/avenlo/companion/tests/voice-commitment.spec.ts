import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import * as companion from '../src/index.ts'

describe('avenloCompanion.recordVoiceCommitment', () => {
  const dirs: string[] = []

  afterEach(async () => {
    vi.unstubAllEnvs()
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('persists oral voice commitments into companion promises and skips when silent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-comp-voice-commit-'))
    dirs.push(dir)
    vi.stubEnv('DSH_HOME', dir)
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
      await ctx.plugin(PluginState)
      await ctx.plugin(companion)
      const recorded = await ctx.avenloCompanion.recordVoiceCommitment?.({
        sessionId: 'voice-sess-1',
        callId: 'call-1',
        text: '明天下午三点发版复盘',
        at: Date.now(),
        source: 'avenlo-voice',
      })
      expect(recorded).toBe(true)
      const day = new Date().toISOString().slice(0, 10)
      expect(ctx.avenloCompanion.lifeOverview?.(day).promises.some(p => p.text === '明天下午三点发版复盘')).toBe(true)

      await ctx.avenloCompanion.setVibePreset('focus-silent')
      const skipped = await ctx.avenloCompanion.recordVoiceCommitment?.({
        sessionId: 'voice-sess-1',
        callId: 'call-2',
        text: '静默期间不应写入',
      })
      expect(skipped).toBe(false)
      expect(ctx.avenloCompanion.lifeOverview?.(day).promises.some(p => p.text === '静默期间不应写入')).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
