import { imageOffloadProjection } from '@deepseek-ai/dsh-compaction-image-offload/projection'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  ToolCallId,
  createMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SurfaceEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolResultPruner, {
  AGED_PRUNE_DEFAULTS,
  PRUNE_MARKER,
  codePointLength,
  resolveAgedPruneOptions,
} from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import type { AgedPruneOptions, ToolResultPruneConfig } from '@deepseek-ai/dsh-compaction-tool-result-pruner'

const MODEL = 'test-model'

function createPruner(config: ToolResultPruneConfig = {}): { ctx: Context; pruner: ToolResultPruner } {
  const ctx = new Context()
  new SessionProjectionRegistry(ctx)
  void new TokenMeter(ctx)
  return { ctx, pruner: new ToolResultPruner(ctx, config) }
}

function appendUserToolTurn(
  session: Session,
  turn: number,
  call: string,
  content: ContentBlock[],
  extra: Record<string, unknown> = {},
): SessionSeq {
  const callId = ToolCallId(call)
  session.append('turn/start', { turn })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `User turn ${turn}: run tool ${call}` }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/start', { turn, step: 1 })
  session.append('assistant/message', {
    stream: [],
    turn,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' }],
      source: { kind: 'model', provider: MODEL, model: MODEL },
    }),
  }, { surfaceOp: 'append' })
  session.append('tool/call', { turn, step: 1, callId, name: 'read_file', arguments: '{}' })
  const result = session.append('tool/result', {
    turn,
    step: 1,
    message: createToolResultMessage({ callId, content, isError: extra['error'] !== undefined }),
    ...extra,
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return result.seq
}

describe('AgedPruneOptions configuration and defaults', () => {
  it('exposes frozen production defaults and resolves detached immutable overrides', () => {
    expect(AGED_PRUNE_DEFAULTS).toEqual({
      protectRecentUserTurns: 2,
      agedThresholdChars: 2048,
      agedHeadChars: 768,
      agedTailChars: 512,
    })
    expect(Object.isFrozen(AGED_PRUNE_DEFAULTS)).toBe(true)

    const raw = {
      protectRecentUserTurns: 3,
      agedThresholdChars: 1000,
      agedHeadChars: 300,
      agedTailChars: 200,
    }
    const resolved = resolveAgedPruneOptions(raw)
    raw.agedHeadChars = 1
    expect(resolved).toEqual({
      protectRecentUserTurns: 3,
      agedThresholdChars: 1000,
      agedHeadChars: 300,
      agedTailChars: 200,
    })
    expect(Object.isFrozen(resolved)).toBe(true)
  })

  it('rejects unknown keys, invalid scalars, and aged budgets exceeding agedThresholdChars', () => {
    const cases: Array<[AgedPruneOptions, RegExp]> = [
      [{ protectRecentUserTurns: -1 }, /protectRecentUserTurns .* non-negative integer/],
      [{ protectRecentUserTurns: 1.5 }, /protectRecentUserTurns .* non-negative integer/],
      [{ agedThresholdChars: 0 }, /agedThresholdChars .* positive integer/],
      [{ agedHeadChars: -1 }, /agedHeadChars .* non-negative integer/],
      [{ agedTailChars: -1 }, /agedTailChars .* non-negative integer/],
      [{ agedThresholdChars: 100, agedHeadChars: 50, agedTailChars: 40 }, /agedHeadChars \+ marker \+ agedTailChars/],
      [{ unknownOption: 1 } as never, /unknown key "unknownOption"/],
    ]
    for (const [opts, pattern] of cases) {
      expect(() => resolveAgedPruneOptions(opts)).toThrow(pattern)
    }
  })
})

describe('ToolResultPruner.pruneAgedToolResults', () => {
  it('protects the latest protectRecentUserTurns verbatim while masking older oversized outputs', () => {
    const { ctx, pruner } = createPruner()
    const session = Session.create(SessionId('aged-recent-protection'))

    const seqTurn1 = appendUserToolTurn(session, 1, 'old-huge', [{ type: 'text', text: 'A'.repeat(3_500) }])
    const seqTurn2 = appendUserToolTurn(session, 2, 'old-short', [{ type: 'text', text: 'B'.repeat(1_500) }])
    const seqTurn3 = appendUserToolTurn(session, 3, 'recent-prev', [{ type: 'text', text: 'C'.repeat(4_000) }])
    const seqTurn4 = appendUserToolTurn(session, 4, 'recent-curr', [{ type: 'text', text: 'D'.repeat(4_000) }])

    // Inject transient non-user messages after turn 4; they MUST NOT advance the user-turn counter.
    for (const kind of ['runtime-context', 'avenlo-memory', 'skill-invocation', 'job-completion'] as const) {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `<${kind}>transient</${kind}>` }],
        source: { kind } as never,
      }), { surfaceOp: 'append' })
    }

    const beforeTokens = ctx.tokenMeter.measure(session).totalTokens
    const result = pruner.pruneAgedToolResults(session)

    // Turns 3 and 4 are protected (default protectRecentUserTurns = 2).
    // Turn 2 (1500 chars) is <= agedThresholdChars (2048), so only Turn 1 is masked!
    expect(result.pruned).toHaveLength(1)
    expect(result.pruned[0]).toMatchObject({
      originalSeq: seqTurn1,
      callId: ToolCallId('old-huge'),
      charsBefore: 3_500,
      charsAfter: 768 + codePointLength(PRUNE_MARKER) + 512,
    })
    expect(result.charsRemoved).toBe(3_500 - (768 + codePointLength(PRUNE_MARKER) + 512))

    // Protected recent turns and short aged output remain verbatim on the surface.
    expect(session.surface.nodes).not.toContain(seqTurn1)
    expect(session.surface.nodes).toContain(seqTurn2)
    expect(session.surface.nodes).toContain(seqTurn3)
    expect(session.surface.nodes).toContain(seqTurn4)

    const afterTokens = ctx.tokenMeter.measure(session).totalTokens
    expect(afterTokens).toBeLessThan(beforeTokens)

    // Existing pruneSession (default thresholdChars = 8192) remains 100% backwards-compatible.
    expect(pruner.pruneSession(session)).toEqual({ pruned: [], charsRemoved: 0 })
  })

  it('maintains exact compaction/prune shadow-price parity and replay equivalence', () => {
    const { ctx, pruner } = createPruner()
    const session = Session.create(SessionId('aged-shadow-price'))

    const seqTurn1 = appendUserToolTurn(
      session,
      1,
      'aged-with-meta',
      [{ type: 'text', text: 'X'.repeat(3_200) }],
      { meta: { origin: 'aged-test' }, customTag: 'keep-me' },
    )
    appendUserToolTurn(session, 2, 'turn-2', [{ type: 'text', text: 'Y'.repeat(3_200) }])
    appendUserToolTurn(session, 3, 'turn-3', [{ type: 'text', text: 'Z'.repeat(3_200) }])

    const result = pruner.pruneAgedToolResults(session)
    expect(result.pruned).toHaveLength(1)
    const entry = result.pruned[0]
    expect(entry).toBeDefined()
    if (entry === undefined) throw new Error('expected one pruned entry')

    const original = session.snapshotEvents()[seqTurn1]
    const shadowPrice = session.snapshotEvents()[entry.replacementSeq - 1]
    const replacement = session.snapshotEvents()[entry.replacementSeq] as SurfaceEvent | undefined
    expect(original?.type).toBe('tool/result')
    if (original?.type !== 'tool/result') throw new Error('original event must be tool/result')

    expect(shadowPrice).toMatchObject({
      type: 'compaction/prune',
      data: {
        shadowedRange: { start: seqTurn1, end: seqTurn1 },
        shadowedSeqs: [seqTurn1],
        shadowedTokenCount: ctx.tokenMeter.estimateMessage(original.data.message),
      },
    })
    expect(replacement).toMatchObject({
      type: 'tool/result',
      data: {
        meta: { origin: 'aged-test' },
        customTag: 'keep-me',
      },
      surfaceOp: { op: 'replace', startSeq: seqTurn1, endSeq: seqTurn1 },
      sourceEventSeqs: [seqTurn1],
    })

    // Fresh replay reproduces identical derived messages, surface generation, and token measurement.
    const replayed = Session.create(session.id, session.snapshotEvents())
    expect(replayed.deriveMessages()).toEqual(session.deriveMessages())
    expect(replayed.surface.replaceGeneration).toBe(session.surface.replaceGeneration)
    expect(ctx.tokenMeter.measure(replayed).totalTokens).toBe(ctx.tokenMeter.measure(session).totalTokens)
  })

  it('never splits UTF-16 surrogate pairs and preserves rich non-text blocks including offloaded images', () => {
    const { pruner } = createPruner()
    const session = Session.create(
      SessionId('aged-unicode-rich'),
      undefined,
      undefined,
      undefined,
      [imageOffloadProjection],
    )
    const reasoning: ContentBlock = { type: 'reasoning', text: 'keep-reasoning' }
    const imageBlock: ContentBlock = {
      type: 'image',
      attachment: {
        attachmentId: `sha256:${'b'.repeat(64)}` as never,
        mediaType: 'image/png',
        bytes: 42,
        width: 10,
        height: 10,
      },
    }

    const seqTurn1 = appendUserToolTurn(session, 1, 'unicode-rich', [
      { type: 'text', text: '🚀'.repeat(1_500) },
      reasoning,
      imageBlock,
      { type: 'text', text: '🧪'.repeat(1_500) },
    ])
    session.append('image/offload', { targets: [{ seq: seqTurn1, imageIndexes: [0] }] })
    appendUserToolTurn(session, 2, 'recent-2', [{ type: 'text', text: 'recent' }])
    appendUserToolTurn(session, 3, 'recent-3', [{ type: 'text', text: 'recent' }])

    const result = pruner.pruneAgedToolResults(session, {
      protectRecentUserTurns: 2,
      agedThresholdChars: 100,
      agedHeadChars: 5,
      agedTailChars: 4,
    })
    expect(result.pruned).toHaveLength(1)
    const replacementSeq = result.pruned[0]?.replacementSeq
    expect(replacementSeq).toBeDefined()
    if (replacementSeq === undefined) throw new Error('missing replacement seq')

    const replacementEvent = session.snapshotEvents()[replacementSeq]
    expect(replacementEvent?.type).toBe('tool/result')
    if (replacementEvent?.type !== 'tool/result') throw new Error('expected tool/result replacement')

    const derived = session.deriveEventMessage(replacementEvent)
    expect(derived?.role).toBe('tool')
    if (derived?.role !== 'tool') throw new Error('expected derived tool message')

    expect(derived.content).toHaveLength(4)
    expect(derived.content[0]).toEqual({ type: 'text', text: `${'🚀'.repeat(5)}${PRUNE_MARKER}` })
    expect(derived.content[1]).toEqual(reasoning)
    expect(derived.content[2]).toMatchObject({ type: 'image', offloaded: true })
    expect(derived.content[3]).toEqual({ type: 'text', text: '🧪'.repeat(4) })
    const joinedText = derived.content
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map(block => block.text)
      .join('')
    expect(joinedText).not.toContain('\uFFFD')
    expect(pruner.measureContent(derived.content)).toBeLessThanOrEqual(100)
  })

  it('is strictly idempotent across repeated passes and supports fallback turn protection without user messages', () => {
    const { pruner } = createPruner()
    const session = Session.create(SessionId('aged-idempotent'))

    appendUserToolTurn(session, 1, 'aged-1', [{ type: 'text', text: 'M'.repeat(4_000) }])
    appendUserToolTurn(session, 2, 'recent-2', [{ type: 'text', text: 'N'.repeat(4_000) }])
    appendUserToolTurn(session, 3, 'recent-3', [{ type: 'text', text: 'P'.repeat(4_000) }])

    const first = pruner.pruneAgedToolResults(session)
    const generationAfterFirst = session.surface.replaceGeneration
    const eventCountAfterFirst = session.snapshotEvents().length

    const second = pruner.pruneAgedToolResults(session)
    expect(first.pruned).toHaveLength(1)
    expect(second).toEqual({ pruned: [], charsRemoved: 0 })
    expect(session.surface.replaceGeneration).toBe(generationAfterFirst)
    expect(session.snapshotEvents()).toHaveLength(eventCountAfterFirst)

    // protectRecentUserTurns: 0 masks all oversized tool results including the most recent turns.
    const maskAll = pruner.pruneAgedToolResults(session, { protectRecentUserTurns: 0 })
    expect(maskAll.pruned.map(entry => entry.callId)).toEqual([
      ToolCallId('recent-2'),
      ToolCallId('recent-3'),
    ])

    // Synthetic session without user/message events falls back to distinct data.turn boundaries.
    const synthetic = Session.create(SessionId('aged-synthetic-turns'))
    for (let turn = 1; turn <= 3; turn += 1) {
      const callId = ToolCallId(`syn-${turn}`)
      synthetic.append('turn/start', { turn })
      synthetic.append('step/start', { turn, step: 1 })
      synthetic.append('assistant/message', {
        stream: [],
        turn,
        step: 1,
        message: createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: callId, name: 'bash', arguments: '{}' }],
          source: { kind: 'model', provider: MODEL, model: MODEL },
        }),
      }, { surfaceOp: 'append' })
      synthetic.append('tool/result', {
        turn,
        step: 1,
        message: createToolResultMessage({
          callId,
          content: [{ type: 'text', text: 'S'.repeat(3_000) }],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
      synthetic.append('step/end', { turn, step: 1 })
      synthetic.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    const synRes = pruner.pruneAgedToolResults(synthetic)
    expect(synRes.pruned.map(entry => entry.callId)).toEqual([ToolCallId('syn-1')])
  })
})
