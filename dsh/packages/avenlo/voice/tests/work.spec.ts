import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { readOpenTurnNumber } from '../src/controller-helpers.ts'
import { livePhaseForSpeech, liveWorkRoute } from '../src/work.ts'
import { createTestAgent } from './test-doubles.ts'

describe('liveWorkRoute', () => {
  it('queues a later turn while idle', () => {
    expect(liveWorkRoute('idle')).toBe('followup')
  })

  it('steers the open turn while running', () => {
    expect(liveWorkRoute('running')).toBe('steer')
  })
})

describe('readOpenTurnNumber', () => {
  it('returns undefined when turnBoundary projection is absent or closed, and returns open turn when active', async () => {
    const bareCtx = new Context()
    const { agent: bareAgent } = createTestAgent('bare-open-turn')
    expect(readOpenTurnNumber(bareCtx, bareAgent)).toBeUndefined()

    const ctx = new Context()
    try {
      await ctx.plugin(MemorySessionDataService)
      await ctx.plugin(SessionStore)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(AgentRegistry)
      const session = await createLiveSession(ctx, { id: SessionId('work-open-turn') })
      const agent = { ...bareAgent, session, ctx }

      expect(readOpenTurnNumber(ctx, agent)).toBeUndefined()
      session.append('turn/start', { turn: 4 })
      expect(readOpenTurnNumber(ctx, agent)).toBe(4)
      expect(readOpenTurnNumber(undefined, agent)).toBe(4)
      session.append('turn/end', { turn: 4, reason: { kind: 'completed' } })
      expect(readOpenTurnNumber(ctx, agent)).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('livePhaseForSpeech', () => {
  it('does not change phase while the backend is working', () => {
    expect(livePhaseForSpeech({ backendWorking: true, role: 'assistant', final: true })).toBeUndefined()
  })

  it('marks streaming assistant speech as speaking', () => {
    expect(livePhaseForSpeech({ backendWorking: false, role: 'assistant', final: false })).toBe('speaking')
  })

  it('returns to listening when assistant speech is final', () => {
    expect(livePhaseForSpeech({ backendWorking: false, role: 'assistant', final: true })).toBe('listening')
  })

  it('ignores user speech', () => {
    expect(livePhaseForSpeech({ backendWorking: false, role: 'user', final: true })).toBeUndefined()
  })
})
