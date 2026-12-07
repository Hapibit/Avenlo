/**
 * Unit and registry-driven tests for the `sessionEfficiency` whole-log
 * projection: compaction/prune, compaction/summary, image/offload, and
 * request/header deferred-tool accounting with strict reference-equality
 * silence on unrelated or unchanged events.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as SessionStatsPlugin from '@deepseek-ai/dsh-session-stats'
import { sessionEfficiencyProjectionDefinition } from '@deepseek-ai/dsh-session-stats/src/efficiency-projection.ts'
import type { SessionEfficiencyProjection } from '@deepseek-ai/dsh-session-stats/types'

function zeros(overrides: Partial<SessionEfficiencyProjection> = {}): SessionEfficiencyProjection {
  return {
    prunedTokens: 0,
    prunedCount: 0,
    compactedTokens: 0,
    compactionCount: 0,
    offloadedImages: 0,
    deferredTools: 0,
    totalTools: 0,
    ...overrides,
  }
}

function syntheticEvent(seq: number, type: string, data: unknown): SessionEvent {
  // Narrow through JSON round-trip typed object without `as unknown` casts.
  const raw: Record<string, unknown> = { seq, time: seq * 1000, type, data }
  return raw as never
}

function fold(events: readonly SessionEvent[]): SessionEfficiencyProjection {
  const state = events.reduce<SessionEfficiencyProjection>(
    (acc, ev) => sessionEfficiencyProjectionDefinition.apply(acc, ev),
    sessionEfficiencyProjectionDefinition.init(),
  )
  return sessionEfficiencyProjectionDefinition.wire.view(state)
}

describe('sessionEfficiency projection unit', () => {
  it('folds compaction/prune, compaction/summary, image/offload, and request/header deferred tools', () => {
    const view = fold([
      syntheticEvent(1, 'request/header', {
        header: {
          config: { provider: 'deepseek-official', model: 'deepseek-chat' },
          tools: [
            { name: 'read', description: 'read file', parameters: { type: 'object' } },
            { name: 'mcp__gh__list_issues', description: 'issues', parameters: { type: 'object' }, deferLoading: true },
            { name: 'mcp__gh__get_pr', description: 'pr', parameters: { type: 'object' }, deferLoading: true },
          ],
        },
        reason: 'initial',
      }),
      syntheticEvent(2, 'compaction/prune', {
        shadowedRange: { start: 1, end: 1 },
        shadowedSeqs: [1],
        shadowedTokenCount: 2400,
      }),
      syntheticEvent(3, 'compaction/prune', {
        shadowedRange: { start: 2, end: 2 },
        shadowedSeqs: [2],
        shadowedTokenCount: 1600,
      }),
      syntheticEvent(4, 'image/offload', {
        targets: [
          { seq: 1, imageIndexes: [0, 1] },
          { seq: 2, imageIndexes: [0] },
        ],
      }),
      syntheticEvent(5, 'compaction/summary', {
        compactionId: 'cmp-1',
        summary: [{ type: 'text', text: 'summary' }],
        shadowedRange: { start: 1, end: 4 },
        shadowedSeqs: [1, 2, 3, 4],
        shadowedTokenCount: 12_500,
        provider: 'deepseek-official',
        model: 'deepseek-chat',
      }),
    ])

    expect(view).toEqual(zeros({
      prunedTokens: 4000,
      prunedCount: 2,
      compactedTokens: 12_500,
      compactionCount: 1,
      offloadedImages: 3,
      deferredTools: 2,
      totalTools: 3,
    }))
  })

  it('preserves exact state reference on unrelated events, unchanged tool headers, and malformed payloads', () => {
    const initial = sessionEfficiencyProjectionDefinition.init()
    expect(sessionEfficiencyProjectionDefinition.apply(initial, syntheticEvent(1, 'step/end', { turn: 1, step: 1 }))).toBe(initial)
    expect(sessionEfficiencyProjectionDefinition.apply(initial, syntheticEvent(2, 'compaction/prune', { shadowedTokenCount: -5 }))).toBe(initial)
    expect(sessionEfficiencyProjectionDefinition.apply(initial, syntheticEvent(3, 'image/offload', { targets: [] }))).toBe(initial)

    const withTools = sessionEfficiencyProjectionDefinition.apply(
      initial,
      syntheticEvent(4, 'request/header', {
        header: {
          config: { provider: 'mock', model: 'mock' },
          tools: [
            { name: 'a', description: '', parameters: { type: 'object' }, deferLoading: true },
            { name: 'b', description: '', parameters: { type: 'object' } },
          ],
        },
        reason: 'initial',
      }),
    )
    expect(withTools).toEqual(zeros({ deferredTools: 1, totalTools: 2 }))
    const repeatedHeader = sessionEfficiencyProjectionDefinition.apply(
      withTools,
      syntheticEvent(5, 'request/header', {
        header: {
          config: { provider: 'mock', model: 'mock' },
          tools: [
            { name: 'c', description: '', parameters: { type: 'object' }, deferLoading: true },
            { name: 'd', description: '', parameters: { type: 'object' } },
          ],
        },
        reason: 'change',
      }),
    )
    expect(repeatedHeader).toBe(withTools)

    const clearedTools = sessionEfficiencyProjectionDefinition.apply(
      withTools,
      syntheticEvent(6, 'request/header', {
        header: { config: { provider: 'mock', model: 'mock' } },
        reason: 'change',
      }),
    )
    expect(clearedTools).toEqual(zeros({ deferredTools: 0, totalTools: 0 }))
  })

  it('registers alongside sessionStats on ctx.sessionProjections and removes cleanly on plugin unload', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    const fiber = await ctx.plugin(SessionStatsPlugin)
    const session: Session = ctx.sessions.create(SessionId('eff-session'))

    expect(ctx.sessionProjections.snapshot(session).values.sessionEfficiency).toEqual(zeros())

    session.append('request/header', {
      header: {
        config: { provider: 'deepseek-official', model: 'deepseek-chat' },
        tools: [
          { name: 'read', description: 'read', parameters: { type: 'object' } },
          { name: 'mcp__srv__t1', description: 't1', parameters: { type: 'object' }, deferLoading: true },
        ],
      },
      reason: 'initial',
    })
    expect(ctx.sessionProjections.snapshot(session).values.sessionEfficiency).toEqual(
      zeros({ deferredTools: 1, totalTools: 2 }),
    )

    await fiber.dispose()
    expect('sessionEfficiency' in ctx.sessionProjections.snapshot(session).values).toBe(false)
    expect('sessionStats' in ctx.sessionProjections.snapshot(session).values).toBe(false)
  })
})
