/**
 * Unit and registry-driven tests for the `sessionEfficiency` whole-log
 * projection: compaction/prune, compaction/summary, image/offload, and
 * request/header deferred-tool accounting with strict reference-equality
 * silence on unrelated or unchanged events.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as SessionStatsPlugin from '@deepseek-ai/dsh-session-stats'
import { sessionEfficiencyProjectionDefinition } from '@deepseek-ai/dsh-session-stats/src/efficiency-projection.ts'
import type { SessionEfficiencyProjection, SessionEfficiencyState } from '@deepseek-ai/dsh-session-stats/types'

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

function syntheticEvent(seq: number, type: string, data: unknown, ignorable?: true): SessionEvent {
  // Narrow through JSON round-trip typed object without `as unknown` casts.
  const raw: Record<string, unknown> = {
    seq,
    time: seq * 1000,
    type,
    data,
    ...(ignorable === undefined ? {} : { ignorable }),
  }
  return raw as never
}

function fold(events: readonly SessionEvent[]): SessionEfficiencyProjection {
  const state = events.reduce<SessionEfficiencyState>(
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

  it('combines avenlo/tool-deferral before request/header and preserves policy counts across header updates', () => {
    const initial = sessionEfficiencyProjectionDefinition.init()
    const afterDeferral = sessionEfficiencyProjectionDefinition.apply(
      initial,
      syntheticEvent(1, 'avenlo/tool-deferral', { deferredTools: 25, activeTools: 6 }, true),
    )
    expect(sessionEfficiencyProjectionDefinition.wire.view(afterDeferral)).toEqual(
      zeros({ deferredTools: 25, totalTools: 25 }),
    )

    const afterFirstHeader = sessionEfficiencyProjectionDefinition.apply(
      afterDeferral,
      syntheticEvent(2, 'request/header', {
        header: {
          config: { provider: 'deepseek-official', model: 'deepseek-chat' },
          tools: [
            { name: 'read', description: 'read', parameters: { type: 'object' } },
            { name: 'edit', description: 'edit', parameters: { type: 'object' } },
            { name: 'avenlo_tools_search', description: 'search', parameters: { type: 'object' } },
            { name: 'mcp__gh__issues', description: 'issues', parameters: { type: 'object' }, deferLoading: true },
            { name: 'mcp__gh__pr', description: 'pr', parameters: { type: 'object' }, deferLoading: true },
          ],
        },
        reason: 'initial',
      }),
    )
    expect(sessionEfficiencyProjectionDefinition.wire.view(afterFirstHeader)).toEqual(
      zeros({ deferredTools: 27, totalTools: 30 }),
    )

    const afterSecondHeader = sessionEfficiencyProjectionDefinition.apply(
      afterFirstHeader,
      syntheticEvent(3, 'request/header', {
        header: {
          config: { provider: 'deepseek-official', model: 'deepseek-chat' },
          tools: [
            { name: 'read', description: 'read', parameters: { type: 'object' } },
            { name: 'edit', description: 'edit', parameters: { type: 'object' } },
            { name: 'mcp__gh__issues', description: 'issues', parameters: { type: 'object' }, deferLoading: true },
          ],
        },
        reason: 'change',
      }),
    )
    expect(sessionEfficiencyProjectionDefinition.wire.view(afterSecondHeader)).toEqual(
      zeros({ deferredTools: 26, totalTools: 28 }),
    )
  })

  it('combines avenlo/tool-deferral after request/header and handles subsequent activations without double-counting', () => {
    const initial = sessionEfficiencyProjectionDefinition.init()
    const afterHeader = sessionEfficiencyProjectionDefinition.apply(
      initial,
      syntheticEvent(1, 'request/header', {
        header: {
          config: { provider: 'deepseek-official', model: 'deepseek-chat' },
          tools: [
            { name: 'read', description: 'read', parameters: { type: 'object' } },
            { name: 'mcp__srv__a', description: 'a', parameters: { type: 'object' }, deferLoading: true },
            { name: 'mcp__srv__b', description: 'b', parameters: { type: 'object' }, deferLoading: true },
          ],
        },
        reason: 'initial',
      }),
    )
    expect(Object.keys(afterHeader).sort()).toEqual([
      'compactedTokens',
      'compactionCount',
      'deferredTools',
      'offloadedImages',
      'prunedCount',
      'prunedTokens',
      'totalTools',
    ])

    const afterDeferral = sessionEfficiencyProjectionDefinition.apply(
      afterHeader,
      syntheticEvent(2, 'avenlo/tool-deferral', { deferredTools: 20, activeTools: 3 }, true),
    )
    expect(sessionEfficiencyProjectionDefinition.wire.view(afterDeferral)).toEqual(
      zeros({ deferredTools: 22, totalTools: 23 }),
    )

    const afterActivation = sessionEfficiencyProjectionDefinition.apply(
      afterDeferral,
      syntheticEvent(3, 'avenlo/tool-deferral', { deferredTools: 15, activeTools: 8 }, true),
    )
    expect(sessionEfficiencyProjectionDefinition.wire.view(afterActivation)).toEqual(
      zeros({ deferredTools: 17, totalTools: 18 }),
    )

    const afterClearedHeader = sessionEfficiencyProjectionDefinition.apply(
      afterActivation,
      syntheticEvent(4, 'request/header', {
        header: { config: { provider: 'deepseek-official', model: 'deepseek-chat' } },
        reason: 'change',
      }),
    )
    expect(sessionEfficiencyProjectionDefinition.wire.view(afterClearedHeader)).toEqual(
      zeros({ deferredTools: 15, totalTools: 15 }),
    )
  })

  it('preserves reference equality on no-op avenlo/tool-deferral, repeated headers after deferral, and malformed payloads', () => {
    const initial = sessionEfficiencyProjectionDefinition.init()
    expect(sessionEfficiencyProjectionDefinition.apply(initial, syntheticEvent(1, 'avenlo/tool-deferral', null, true))).toBe(initial)
    expect(sessionEfficiencyProjectionDefinition.apply(initial, syntheticEvent(2, 'avenlo/tool-deferral', {}, true))).toBe(initial)
    expect(sessionEfficiencyProjectionDefinition.apply(initial, syntheticEvent(3, 'avenlo/tool-deferral', { deferredTools: -1 }, true))).toBe(initial)
    expect(sessionEfficiencyProjectionDefinition.apply(initial, syntheticEvent(4, 'avenlo/tool-deferral', { deferredTools: 1.5 }, true))).toBe(initial)
    expect(sessionEfficiencyProjectionDefinition.apply(initial, syntheticEvent(5, 'avenlo/tool-deferral', { deferredTools: '25' }, true))).toBe(initial)

    const withHeader = sessionEfficiencyProjectionDefinition.apply(
      initial,
      syntheticEvent(6, 'request/header', {
        header: {
          config: { provider: 'mock', model: 'mock' },
          tools: [
            { name: 'read', description: '', parameters: { type: 'object' } },
            { name: 'mcp__srv__x', description: '', parameters: { type: 'object' }, deferLoading: true },
          ],
        },
        reason: 'initial',
      }),
    )
    const withDeferral = sessionEfficiencyProjectionDefinition.apply(
      withHeader,
      syntheticEvent(7, 'avenlo/tool-deferral', { deferredTools: 12 }, true),
    )

    expect(
      sessionEfficiencyProjectionDefinition.apply(
        withDeferral,
        syntheticEvent(8, 'avenlo/tool-deferral', { deferredTools: 12, activeTools: 9 }, true),
      ),
    ).toBe(withDeferral)

    expect(
      sessionEfficiencyProjectionDefinition.apply(
        withDeferral,
        syntheticEvent(9, 'request/header', {
          header: {
            config: { provider: 'mock', model: 'mock' },
            tools: [
              { name: 'other', description: '', parameters: { type: 'object' } },
              { name: 'mcp__srv__y', description: '', parameters: { type: 'object' }, deferLoading: true },
            ],
          },
          reason: 'change',
        }),
      ),
    ).toBe(withDeferral)
  })

  it('uses stateVersion 2, validates stateSchema vs wire.viewSchema, and projects strictly 7 fields via registry', async () => {
    expect(sessionEfficiencyProjectionDefinition.stateVersion).toBe(2)

    const preDeferral = fold([
      syntheticEvent(0, 'request/header', {
        header: {
          config: { provider: 'mock', model: 'mock' },
          tools: [{ name: 'read', description: '', parameters: { type: 'object' } }],
        },
        reason: 'initial',
      }),
    ])
    expect(sessionEfficiencyProjectionDefinition.stateSchema.parse(preDeferral)).toEqual(preDeferral)
    expect(sessionEfficiencyProjectionDefinition.wire.viewSchema.parse(preDeferral)).toEqual(preDeferral)

    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SessionStatsPlugin)

    const seedEvents = [
      syntheticEvent(0, 'avenlo/tool-deferral', { deferredTools: 18, activeTools: 6 }, true),
    ]
    const session = ctx.sessions.create(SessionId('eff-deferral-session'), { seed: seedEvents })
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

    const state = ctx.sessionProjections.stateOf(session, 'sessionEfficiency')
    expect(state).toEqual({
      prunedTokens: 0,
      prunedCount: 0,
      compactedTokens: 0,
      compactionCount: 0,
      offloadedImages: 0,
      deferredTools: 19,
      totalTools: 20,
      headerDeferredTools: 1,
      headerTotalTools: 2,
      policyDeferredTools: 18,
    })
    expect(sessionEfficiencyProjectionDefinition.stateSchema.parse(state)).toEqual(state)
    expect(
      sessionEfficiencyProjectionDefinition.stateSchema.safeParse({ ...state, extraField: 1 }).success,
    ).toBe(false)
    expect(
      sessionEfficiencyProjectionDefinition.wire.viewSchema.safeParse(state).success,
    ).toBe(false)

    const snapshot = ctx.sessionProjections.snapshot(session)
    expect(snapshot.values.sessionEfficiency).toEqual(zeros({ deferredTools: 19, totalTools: 20 }))
    expect(Object.keys(snapshot.values.sessionEfficiency ?? {}).sort()).toEqual([
      'compactedTokens',
      'compactionCount',
      'deferredTools',
      'offloadedImages',
      'prunedCount',
      'prunedTokens',
      'totalTools',
    ])

    const checkpoint = ctx.sessionProjections.checkpoint(session)
    expect(checkpoint['sessionEfficiency']?.ver).toBe(2)
    const restored = ctx.sessionProjections.restore(
      checkpoint,
      [],
      SessionLogOffset(session.seq),
      session.header,
      session.inheritedEventCount,
    )
    expect(restored.snapshot.values.sessionEfficiency).toEqual(zeros({ deferredTools: 19, totalTools: 20 }))
  })
})
