import { imageOffloadProjection } from '@deepseek-ai/dsh-compaction-image-offload/projection'
import { describe, expect, it, onTestFinished } from 'vitest'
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
  DUPLICATE_PRUNE_DEFAULTS,
  codePointLength,
  resolveDuplicatePruneOptions,
} from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import type { DuplicatePruneOptions } from '@deepseek-ai/dsh-compaction-tool-result-pruner'

const MODEL = 'test-model'

function createPruner(): { ctx: Context; pruner: ToolResultPruner } {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  new SessionProjectionRegistry(ctx)
  void new TokenMeter(ctx)
  return { ctx, pruner: new ToolResultPruner(ctx) }
}

function appendToolTurn(
  session: Session,
  turn: number,
  call: string,
  toolName: string,
  content: ContentBlock[],
  options: {
    readonly isError?: boolean
    readonly includeToolCallEvent?: boolean
    readonly includeAssistantMessage?: boolean
    readonly extra?: Record<string, unknown>
  } = {},
): SessionSeq {
  const callId = ToolCallId(call)
  const isError = options.isError ?? false
  const includeToolCallEvent = options.includeToolCallEvent ?? true
  const includeAssistantMessage = options.includeAssistantMessage ?? true

  session.append('turn/start', { turn })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `User turn ${turn}: run ${toolName}` }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/start', { turn, step: 1 })
  if (includeAssistantMessage) {
    session.append('assistant/message', {
      stream: [],
      turn,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: callId, name: toolName, arguments: '{}' }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
  }
  if (includeToolCallEvent) {
    session.append('tool/call', { turn, step: 1, callId, name: toolName, arguments: '{}' })
  }
  const result = session.append('tool/result', {
    turn,
    step: 1,
    message: createToolResultMessage({ callId, content, isError }),
    ...options.extra,
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return result.seq
}

describe('DuplicatePruneOptions configuration and defaults', () => {
  it('exposes frozen defaults and resolves detached immutable overrides', () => {
    expect(DUPLICATE_PRUNE_DEFAULTS).toEqual({ minDuplicateChars: 512 })
    expect(Object.isFrozen(DUPLICATE_PRUNE_DEFAULTS)).toBe(true)

    const raw = { minDuplicateChars: 1024 }
    const resolved = resolveDuplicatePruneOptions(raw)
    raw.minDuplicateChars = 1
    expect(resolved).toEqual({ minDuplicateChars: 1024 })
    expect(Object.isFrozen(resolved)).toBe(true)
  })

  it('rejects unknown keys and non-positive or non-integer minDuplicateChars', () => {
    const cases: Array<[DuplicatePruneOptions, RegExp]> = [
      [{ minDuplicateChars: 0 }, /minDuplicateChars .* positive integer/],
      [{ minDuplicateChars: -10 }, /minDuplicateChars .* positive integer/],
      [{ minDuplicateChars: 12.5 }, /minDuplicateChars .* positive integer/],
      [{ minDuplicateChars: Number.NaN }, /minDuplicateChars .* positive integer/],
      [{ unknownFlag: true } as never, /unknown key "unknownFlag"/],
    ]
    for (const [opts, pattern] of cases) {
      expect(() => resolveDuplicatePruneOptions(opts)).toThrow(pattern)
    }
  })
})

describe('ToolResultPruner.deduplicateRepeatedToolResults', () => {
  it('keeps the latest identical >=512-char tool result verbatim and replaces older duplicates via shadow-priced replace', () => {
    const { ctx, pruner } = createPruner()
    const session = Session.create(SessionId('dedup-basic'))
    const payload = `file-contents:${'L'.repeat(1_200)}`
    const payloadChars = codePointLength(payload)

    const seq1 = appendToolTurn(
      session,
      1,
      'read-1',
      'read_file',
      [{ type: 'text', text: payload }],
      { extra: { meta: { path: 'src/app.ts' } } },
    )
    const seq2 = appendToolTurn(
      session,
      2,
      'read-2',
      'read_file',
      [
        { type: 'text', text: payload.slice(0, 600) },
        { type: 'text', text: payload.slice(600) },
      ],
    )
    const seq3 = appendToolTurn(
      session,
      3,
      'read-3',
      'read_file',
      [{ type: 'text', text: payload }],
    )

    const beforeTokens = ctx.tokenMeter.measure(session).totalTokens
    const result = pruner.deduplicateRepeatedToolResults(session)

    const expectedNotice =
      `[Duplicate output of read_file (${payloadChars} chars) omitted — identical content appears verbatim later in this conversation]`
    const expectedNoticeChars = codePointLength(expectedNotice)

    expect(result.pruned).toHaveLength(2)
    expect(result.pruned[0]).toMatchObject({
      originalSeq: seq1,
      callId: ToolCallId('read-1'),
      charsBefore: payloadChars,
      charsAfter: expectedNoticeChars,
    })
    expect(result.pruned[1]).toMatchObject({
      originalSeq: seq2,
      callId: ToolCallId('read-2'),
      charsBefore: payloadChars,
      charsAfter: expectedNoticeChars,
    })
    expect(result.charsRemoved).toBe(2 * (payloadChars - expectedNoticeChars))

    // Older occurrences were replaced on surface; latest occurrence stays 100% verbatim!
    expect(session.surface.nodes).not.toContain(seq1)
    expect(session.surface.nodes).not.toContain(seq2)
    expect(session.surface.nodes).toContain(seq3)

    const latestEvent = session.snapshotEvents()[seq3]
    expect(latestEvent?.type).toBe('tool/result')
    if (latestEvent?.type !== 'tool/result') throw new Error('expected latest tool/result')
    expect(latestEvent.data.message.content).toEqual([{ type: 'text', text: payload }])

    // Verify shadow-price event + replacement event + preserved meta for the first duplicate.
    const firstEntry = result.pruned[0]
    if (firstEntry === undefined) throw new Error('expected first pruned entry')
    const orig1 = session.snapshotEvents()[seq1]
    const shadow1 = session.snapshotEvents()[firstEntry.replacementSeq - 1]
    const replacement1 = session.snapshotEvents()[firstEntry.replacementSeq] as SurfaceEvent | undefined
    if (orig1?.type !== 'tool/result') throw new Error('expected original tool/result')

    expect(shadow1).toMatchObject({
      type: 'compaction/prune',
      data: {
        shadowedRange: { start: seq1, end: seq1 },
        shadowedSeqs: [seq1],
        shadowedTokenCount: ctx.tokenMeter.estimateMessage(orig1.data.message),
      },
    })
    expect(replacement1).toMatchObject({
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        meta: { path: 'src/app.ts' },
        message: {
          role: 'tool',
          toolCallId: ToolCallId('read-1'),
          content: [{ type: 'text', text: expectedNotice }],
        },
      },
      surfaceOp: { op: 'replace', startSeq: seq1, endSeq: seq1 },
      sourceEventSeqs: [seq1],
    })

    // tokenMeter.measure(session) decreases cleanly and matches fresh replay.
    const afterTokens = ctx.tokenMeter.measure(session).totalTokens
    expect(afterTokens).toBeLessThan(beforeTokens)

    const replayed = Session.create(session.id, session.snapshotEvents())
    expect(replayed.deriveMessages()).toEqual(session.deriveMessages())
    expect(replayed.surface.replaceGeneration).toBe(session.surface.replaceGeneration)
    expect(ctx.tokenMeter.measure(replayed).totalTokens).toBe(afterTokens)
  })

  it('leaves different tool names, errors, image/non-text results, and <minDuplicateChars results untouched', () => {
    const { ctx, pruner } = createPruner()
    const session = Session.create(
      SessionId('dedup-exclusions'),
      undefined,
      undefined,
      undefined,
      [imageOffloadProjection],
    )
    const sharedText = 'S'.repeat(800)

    // 1. Different tool names with exact same text -> NOT duplicates.
    const diffTool1 = appendToolTurn(session, 1, 'diff-1', 'read_file', [{ type: 'text', text: sharedText }])
    const diffTool2 = appendToolTurn(session, 2, 'diff-2', 'bash', [{ type: 'text', text: sharedText }])

    // 2. Error results (isError: true) -> untouched.
    const errText = 'E'.repeat(800)
    const err1 = appendToolTurn(session, 3, 'err-1', 'bash', [{ type: 'text', text: errText }], { isError: true })
    const err2 = appendToolTurn(session, 4, 'err-2', 'bash', [{ type: 'text', text: errText }], { isError: true })

    // 3. Image-bearing (and offloaded image) results -> untouched.
    const imgText = 'I'.repeat(800)
    const imageBlock: ContentBlock = {
      type: 'image',
      attachment: {
        attachmentId: `sha256:${'c'.repeat(64)}` as never,
        mediaType: 'image/png',
        bytes: 16,
        width: 4,
        height: 4,
      },
    }
    const img1 = appendToolTurn(session, 5, 'img-1', 'screenshot', [{ type: 'text', text: imgText }, imageBlock])
    const img2 = appendToolTurn(session, 6, 'img-2', 'screenshot', [{ type: 'text', text: imgText }, imageBlock])
    session.append('image/offload', { targets: [{ seq: img1, imageIndexes: [0] }] })

    // 4. Below minDuplicateChars (511 emoji code points = 1022 UTF-16 code units, still < 512 code points!).
    const shortEmoji = '😀'.repeat(511)
    expect(shortEmoji.length).toBe(1022)
    expect(codePointLength(shortEmoji)).toBe(511)
    const short1 = appendToolTurn(session, 7, 'short-1', 'read_file', [{ type: 'text', text: shortEmoji }])
    const short2 = appendToolTurn(session, 8, 'short-2', 'read_file', [{ type: 'text', text: shortEmoji }])

    // 5. Non-text reasoning block mixed with text -> untouched.
    const richText = 'R'.repeat(800)
    const rich1 = appendToolTurn(session, 9, 'rich-1', 'inspect', [
      { type: 'text', text: richText },
      { type: 'reasoning', text: 'internal' },
    ])
    const rich2 = appendToolTurn(session, 10, 'rich-2', 'inspect', [
      { type: 'text', text: richText },
      { type: 'reasoning', text: 'internal' },
    ])

    const tokensBefore = ctx.tokenMeter.measure(session).totalTokens
    const result = pruner.deduplicateRepeatedToolResults(session)

    expect(result).toEqual({ pruned: [], charsRemoved: 0 })
    expect(session.surface.replaceGeneration).toBe(0)
    expect(ctx.tokenMeter.measure(session).totalTokens).toBe(tokensBefore)
    for (const seq of [diffTool1, diffTool2, err1, err2, img1, img2, short1, short2, rich1, rich2]) {
      expect(session.surface.nodes).toContain(seq)
    }
  })

  it('is strictly idempotent across repeated calls even with 3+ duplicates and low custom minDuplicateChars, and skips non-shrinking replacements', () => {
    const { pruner } = createPruner()
    const session = Session.create(SessionId('dedup-idempotent'))
    const emojiPayload = '🚀'.repeat(512)
    expect(codePointLength(emojiPayload)).toBe(512)

    // Tool name resolved from assistant/message without tool/call log events, and vice versa.
    appendToolTurn(session, 1, 'dup-1', 'grep_search', [{ type: 'text', text: emojiPayload }], {
      includeToolCallEvent: false,
    })
    appendToolTurn(session, 2, 'dup-2', 'grep_search', [{ type: 'text', text: emojiPayload }], {
      includeAssistantMessage: false,
    })
    const latestSeq = appendToolTurn(session, 3, 'dup-3', 'grep_search', [{ type: 'text', text: emojiPayload }])

    // Also add tiny duplicates (30 chars) to verify strict shrink guard when minDuplicateChars is small.
    const tiny = 'Z'.repeat(30)
    const tiny1 = appendToolTurn(session, 4, 'tiny-1', 'bash', [{ type: 'text', text: tiny }])
    const tiny2 = appendToolTurn(session, 5, 'tiny-2', 'bash', [{ type: 'text', text: tiny }])

    const first = pruner.deduplicateRepeatedToolResults(session, { minDuplicateChars: 20 })
    expect(first.pruned.map(entry => entry.callId)).toEqual([
      ToolCallId('dup-1'),
      ToolCallId('dup-2'),
    ])
    // Latest emoji duplicate and non-shrinking tiny duplicates remain verbatim.
    expect(session.surface.nodes).toContain(latestSeq)
    expect(session.surface.nodes).toContain(tiny1)
    expect(session.surface.nodes).toContain(tiny2)

    const genAfterFirst = session.surface.replaceGeneration
    const eventCountAfterFirst = session.snapshotEvents().length

    // Second pass with same low threshold MUST be a complete no-op (existing omission notices never re-deduplicate).
    const second = pruner.deduplicateRepeatedToolResults(session, { minDuplicateChars: 20 })
    expect(second).toEqual({ pruned: [], charsRemoved: 0 })
    expect(session.surface.replaceGeneration).toBe(genAfterFirst)
    expect(session.snapshotEvents()).toHaveLength(eventCountAfterFirst)
  })

  it('maintains deduplication and stale-read folding accuracy across incremental multi-turn session.seq growth', () => {
    const { pruner } = createPruner()
    const session = Session.create(SessionId('incremental-seq-growth'))
    const dupBody = 'D'.repeat(700)
    const readV1 = 'R1\n'.repeat(300)
    const readV2 = 'R2\n'.repeat(300)

    const appendReadTurn = (turn: number, call: string, filePath: string, body: string): SessionSeq => {
      const callId = ToolCallId(call)
      session.append('turn/start', { turn })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `Turn ${turn}` }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      session.append('step/start', { turn, step: 1 })
      session.append('assistant/message', {
        stream: [],
        turn,
        step: 1,
        message: createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: callId, name: 'read_file', arguments: JSON.stringify({ path: filePath }) }],
          source: { kind: 'model', provider: MODEL, model: MODEL },
        }),
      }, { surfaceOp: 'append' })
      const res = session.append('tool/result', {
        turn,
        step: 1,
        message: createToolResultMessage({ callId, content: [{ type: 'text', text: body }], isError: false }),
      }, { surfaceOp: 'append' })
      session.append('step/end', { turn, step: 1 })
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
      return res.seq
    }

    const dup1 = appendToolTurn(session, 1, 'dup-a', 'grep_search', [{ type: 'text', text: dupBody }])
    const dup2 = appendToolTurn(session, 2, 'dup-b', 'grep_search', [{ type: 'text', text: dupBody }])
    const readSeq1 = appendReadTurn(3, 'read-a', '/repo/app.ts', readV1)

    const pass1Dedup = pruner.deduplicateRepeatedToolResults(session)
    const pass1Stale = pruner.foldSupersededFileReads(session)
    expect(pass1Dedup.pruned.map(entry => entry.callId)).toEqual([ToolCallId('dup-a')])
    expect(pass1Stale.pruned).toEqual([])
    expect(session.surface.nodes).not.toContain(dup1)
    expect(session.surface.nodes).toContain(dup2)
    expect(session.surface.nodes).toContain(readSeq1)

    // Incremental growth: add another identical grep_search result and a newer read of /repo/app.ts.
    const dup3 = appendToolTurn(session, 4, 'dup-c', 'grep_search', [{ type: 'text', text: dupBody }])
    const readSeq2 = appendReadTurn(5, 'read-b', '/repo/app.ts', readV2)

    const pass2Dedup = pruner.deduplicateRepeatedToolResults(session)
    const pass2Stale = pruner.foldSupersededFileReads(session)
    expect(pass2Dedup.pruned.map(entry => entry.callId)).toEqual([ToolCallId('dup-b')])
    expect(pass2Stale.pruned.map(entry => entry.callId)).toEqual([ToolCallId('read-a')])
    expect(session.surface.nodes).not.toContain(dup2)
    expect(session.surface.nodes).toContain(dup3)
    expect(session.surface.nodes).not.toContain(readSeq1)
    expect(session.surface.nodes).toContain(readSeq2)
  })
})
