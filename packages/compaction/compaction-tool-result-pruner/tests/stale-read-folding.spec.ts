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
import type { SessionEvent, SurfaceEvent } from '@deepseek-ai/dsh-session'

type ToolResultMeta = NonNullable<SessionEvent<'tool/result'>['data']['meta']>
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolResultPruner, {
  PRUNE_MARKER,
  STALE_READ_PRUNE_DEFAULTS,
  codePointLength,
  isStaleReadOmissionNotice,
  resolveStaleReadPruneOptions,
  utf16IndexForCodePointOffset,
} from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import type {
  StaleReadPruneOptions,
  ToolResultPruneConfig,
} from '@deepseek-ai/dsh-compaction-tool-result-pruner'

const MODEL = 'test-model'

function createPruner(config: ToolResultPruneConfig = {}): { ctx: Context; pruner: ToolResultPruner } {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  new SessionProjectionRegistry(ctx)
  void new TokenMeter(ctx)
  return { ctx, pruner: new ToolResultPruner(ctx, config) }
}

interface ToolStepSpec {
  readonly call: string
  readonly toolName: string
  readonly content: ContentBlock[]
  readonly assistantArgs?: string
  readonly toolCallArgs?: string
  readonly isError?: boolean
  readonly includeAssistantMessage?: boolean
  readonly includeToolCallEvent?: boolean
  readonly meta?: ToolResultMeta
}

function appendUserTurnWithSteps(
  session: Session,
  turn: number,
  steps: readonly ToolStepSpec[],
): SessionSeq[] {
  session.append('turn/start', { turn })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `User turn ${turn}` }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })

  const seqs: SessionSeq[] = []
  for (let i = 0; i < steps.length; i += 1) {
    const spec = steps[i]
    if (spec === undefined) continue
    const step = i + 1
    const callId = ToolCallId(spec.call)
    const assistantArgs = spec.assistantArgs ?? '{}'
    const toolCallArgs = spec.toolCallArgs ?? assistantArgs

    session.append('step/start', { turn, step })
    if (spec.includeAssistantMessage !== false) {
      session.append('assistant/message', {
        stream: [],
        turn,
        step,
        message: createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: callId, name: spec.toolName, arguments: assistantArgs }],
          source: { kind: 'model', provider: MODEL, model: MODEL },
        }),
      }, { surfaceOp: 'append' })
    }
    if (spec.includeToolCallEvent !== false) {
      session.append('tool/call', {
        turn,
        step,
        callId,
        name: spec.toolName,
        arguments: toolCallArgs,
      })
    }
    const result = session.append('tool/result', {
      turn,
      step,
      message: createToolResultMessage({
        callId,
        content: spec.content,
        isError: spec.isError ?? false,
      }),
      ...spec.meta === undefined ? {} : { meta: spec.meta },
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step })
    seqs.push(result.seq)
  }

  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return seqs
}

function makeNumberedLines(start: number, end: number, tag: string, pad = 24): string {
  const lines: string[] = []
  for (let n = start; n <= end; n += 1) {
    lines.push(`${n}: ${tag}-line-${n}-${'x'.repeat(pad)}`)
  }
  return lines.join('\n')
}

function makeReadEnvelope(
  path: string,
  start: number,
  end: number,
  totalLines: number,
  tag: string,
  options: { readonly capped?: boolean; readonly pad?: number } = {},
): string {
  const body = makeNumberedLines(start, end, tag, options.pad ?? 24)
  let footer: string
  if (options.capped === true) {
    footer = `(Output capped. Showing lines ${start}-${end}. Use offset=${end + 1} to continue.)`
  } else if (end < totalLines) {
    footer = `(Showing lines ${start}-${end} of ${totalLines}. Use offset=${end + 1} to continue.)`
  } else {
    footer = `(End of file - total ${totalLines} lines)`
  }
  return `<path>${path}</path>\n<type>file</type>\n<content>\n${body}\n\n${footer}\n</content>`
}

function makeReadMeta(path: string, offset: number, end: number, totalLines: number): ToolResultMeta {
  const lines: Array<{ number: number; text: string }> = []
  for (let n = offset; n <= end; n += 1) {
    lines.push({ number: n, text: `line-${n}` })
  }
  return { path, offset, totalLines, lines }
}

function arrayFromOraclePrune(
  blocks: readonly ContentBlock[],
  budget: { readonly thresholdChars: number; readonly headChars: number; readonly tailChars: number },
): ContentBlock[] | null {
  let total = 0
  for (const block of blocks) {
    if (block.type === 'text') total += Array.from(block.text).length
  }
  if (total <= budget.thresholdChars) return null
  const removedStart = budget.headChars
  const removedEnd = total - budget.tailChars
  const out: ContentBlock[] = []
  let consumed = 0
  let markerInserted = false
  for (const block of blocks) {
    if (block.type !== 'text') {
      out.push(block)
      continue
    }
    const pts = Array.from(block.text)
    const blockStart = consumed
    const blockEnd = blockStart + pts.length
    const headEnd = Math.min(pts.length, Math.max(0, removedStart - blockStart))
    const tailStart = Math.min(pts.length, Math.max(0, removedEnd - blockStart))
    const intersects = blockStart < removedEnd && blockEnd > removedStart
    const marker = intersects && !markerInserted ? PRUNE_MARKER : ''
    if (marker.length > 0) markerInserted = true
    const text = pts.slice(0, headEnd).join('') + marker + pts.slice(tailStart).join('')
    if (text.length > 0) out.push({ ...block, text })
    consumed = blockEnd
  }
  return out
}

describe('StaleReadPruneOptions configuration and defaults', () => {
  it('exposes frozen defaults and resolves detached immutable overrides', () => {
    expect(STALE_READ_PRUNE_DEFAULTS).toEqual({
      minStaleReadChars: 512,
      protectRecentUserTurns: 1,
    })
    expect(Object.isFrozen(STALE_READ_PRUNE_DEFAULTS)).toBe(true)

    const raw = { minStaleReadChars: 1024, protectRecentUserTurns: 0 }
    const resolved = resolveStaleReadPruneOptions(raw)
    raw.minStaleReadChars = 1
    raw.protectRecentUserTurns = 9
    expect(resolved).toEqual({
      minStaleReadChars: 1024,
      protectRecentUserTurns: 0,
    })
    expect(Object.isFrozen(resolved)).toBe(true)
  })

  it('rejects unknown keys and invalid scalar thresholds', () => {
    const cases: Array<[StaleReadPruneOptions, RegExp]> = [
      [{ minStaleReadChars: 0 }, /minStaleReadChars .* positive integer/],
      [{ minStaleReadChars: -5 }, /minStaleReadChars .* positive integer/],
      [{ minStaleReadChars: 12.5 }, /minStaleReadChars .* positive integer/],
      [{ minStaleReadChars: Number.NaN }, /minStaleReadChars .* positive integer/],
      [{ protectRecentUserTurns: -1 }, /protectRecentUserTurns .* non-negative integer/],
      [{ protectRecentUserTurns: 1.5 }, /protectRecentUserTurns .* non-negative integer/],
      [{ unknownOption: true } as never, /unknown key "unknownOption"/],
    ]
    for (const [opts, pattern] of cases) {
      expect(() => resolveStaleReadPruneOptions(opts)).toThrow(pattern)
    }
  })
})

describe('Zero-alloc Unicode codePointLength and pruneContent parity', () => {
  it('matches Array.from(text).length and slice offsets across ASCII, CJK, astral pairs, and lone surrogates', () => {
    const samples = [
      '',
      'hello world',
      '中文与ASCII混合123',
      '😀🚀🧪𠀋𡃁',
      '\uD83D',
      '\uDE00',
      '\uD83Da',
      '\uDE00\uD83D',
      '\uD83D\uD83D\uDE00',
      'a\uD83Db\uDE00c😀\uD83D\uD83D\uDE00\uDE00z',
      '👨‍👩‍👧‍👦',
    ]

    for (const sample of samples) {
      const pts = Array.from(sample)
      expect(codePointLength(sample)).toBe(pts.length)
      expect(utf16IndexForCodePointOffset(sample, -1)).toBe(0)
      for (let k = 0; k <= pts.length + 2; k += 1) {
        const idx = utf16IndexForCodePointOffset(sample, k)
        expect(sample.slice(0, idx)).toBe(pts.slice(0, k).join(''))
        expect(sample.slice(idx)).toBe(pts.slice(k).join(''))
      }
    }
  })

  it('produces byte-identical pruneContent output to Array.from across surrogate pairs, lone surrogates, and multi-block content', () => {
    const budget = { thresholdChars: 60, headChars: 7, tailChars: 6 }
    const { pruner } = createPruner(budget)
    const rich: ContentBlock = { type: 'reasoning', text: 'preserve-me' }

    const blockSets: ContentBlock[][] = [
      [{ type: 'text', text: '😀'.repeat(80) }],
      [{ type: 'text', text: 'a😀\uD83D\uDE00\uD83Db\uDE00c'.repeat(20) }],
      [{ type: 'text', text: `\uD83D${'中🚀'.repeat(45)}\uDE00` }],
      [
        { type: 'text', text: '🚀'.repeat(5) },
        rich,
        { type: 'text', text: `X\uD83D${'😀'.repeat(50)}\uDE00Y` },
        { type: 'text', text: '🧪'.repeat(4) },
      ],
      [
        { type: 'text', text: '' },
        { type: 'text', text: `${'𠀋'.repeat(35)}\uD83D\uD83D\uDE00${'A'.repeat(35)}` },
      ],
    ]

    for (const blocks of blockSets) {
      expect(pruner.pruneContent(blocks)).toEqual(arrayFromOraclePrune(blocks, budget))
    }
  })
})

describe('ToolResultPruner.foldSupersededFileReads', () => {
  it('Rule 1: folds older partial/changed reads covered by a newer intact read (meta, footer, and args fallback)', () => {
    const { ctx, pruner } = createPruner()
    const session = Session.create(SessionId('stale-rule1-covering'))

    // 1. tool-fs meta: partial lines 1-20 superseded by wider lines 1-40 (different content!)
    const partialText = makeReadEnvelope('/repo/src/alpha.ts', 1, 20, 40, 'v1')
    const fullText = makeReadEnvelope('/repo/src/alpha.ts', 1, 40, 40, 'v2')
    // 2. read-render footer (no meta): Showing lines 10-30 superseded by End of file - total 50 lines
    const footerPartial = makeReadEnvelope('/repo/src/beta.ts', 10, 30, 50, 'b1')
    const footerFull = makeReadEnvelope('/repo/src/beta.ts', 1, 50, 50, 'b2')
    // 3. Generic read_file args fallback (assistant args vs empty tool/call args, and vice versa)
    const genericPartial = makeNumberedLines(1, 25, 'g1')
    const genericFull = makeNumberedLines(1, 50, 'g2')

    const [seqAlphaOld, seqAlphaNew] = appendUserTurnWithSteps(session, 1, [
      {
        call: 'alpha-1',
        toolName: 'read',
        assistantArgs: JSON.stringify({ file_path: '/repo/src/alpha.ts', offset: 1, limit: 20 }),
        toolCallArgs: '{}',
        content: [{ type: 'text', text: partialText }],
        meta: makeReadMeta('/repo/src/alpha.ts', 1, 20, 40),
      },
      {
        call: 'alpha-2',
        toolName: 'read',
        assistantArgs: JSON.stringify({ file_path: '/repo/src/alpha.ts', offset: 1, limit: 40 }),
        toolCallArgs: '{}',
        content: [{ type: 'text', text: fullText }],
        meta: makeReadMeta('/repo/src/alpha.ts', 1, 40, 40),
      },
    ])

    const [seqBetaOld, seqBetaNew] = appendUserTurnWithSteps(session, 2, [
      {
        call: 'beta-1',
        toolName: 'read',
        assistantArgs: '{}',
        toolCallArgs: JSON.stringify({ file_path: '/repo/src/beta.ts', offset: 10, limit: 21 }),
        content: [{ type: 'text', text: footerPartial }],
      },
      {
        call: 'beta-2',
        toolName: 'read',
        includeAssistantMessage: false,
        toolCallArgs: JSON.stringify({ file_path: '/repo/src/beta.ts' }),
        content: [{ type: 'text', text: footerFull }],
      },
    ])

    const [seqGammaOld, seqGammaNew] = appendUserTurnWithSteps(session, 3, [
      {
        call: 'gamma-1',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: 'src/gamma.ts', start_line: 1, end_line: 25 }),
        toolCallArgs: '{}',
        content: [{ type: 'text', text: genericPartial }],
      },
      {
        call: 'gamma-2',
        toolName: 'read_file',
        assistantArgs: '{}',
        toolCallArgs: JSON.stringify({ filePath: 'src/gamma.ts' }),
        content: [{ type: 'text', text: genericFull }],
      },
    ])

    const beforeTokens = ctx.tokenMeter.measure(session).totalTokens
    const result = pruner.foldSupersededFileReads(session)

    expect(result.pruned.map(entry => entry.originalSeq)).toEqual([
      seqAlphaOld,
      seqBetaOld,
      seqGammaOld,
    ])
    expect(result.charsRemoved).toBeGreaterThan(0)

    // Newer covering reads remain verbatim on the surface.
    expect(session.surface.nodes).toContain(seqAlphaNew)
    expect(session.surface.nodes).toContain(seqBetaNew)
    expect(session.surface.nodes).toContain(seqGammaNew)
    expect(session.surface.nodes).not.toContain(seqAlphaOld)
    expect(session.surface.nodes).not.toContain(seqBetaOld)
    expect(session.surface.nodes).not.toContain(seqGammaOld)

    // Verify exact notice text and compaction/prune shadow-price event on the first fold.
    const firstEntry = result.pruned[0]
    if (firstEntry === undefined || seqAlphaOld === undefined) throw new Error('expected first pruned entry')
    const expectedAlphaNotice =
      `[Stale file read of /repo/src/alpha.ts (lines 1-20, ${codePointLength(partialText)} chars) omitted — `
      + 'superseded by a newer covering read later in this conversation]'
    expect(isStaleReadOmissionNotice(expectedAlphaNotice)).toBe(true)

    const origAlpha = session.snapshotEvents()[seqAlphaOld]
    const shadowAlpha = session.snapshotEvents()[firstEntry.replacementSeq - 1]
    const replacementAlpha = session.snapshotEvents()[firstEntry.replacementSeq] as SurfaceEvent | undefined
    if (origAlpha?.type !== 'tool/result') throw new Error('expected tool/result')

    expect(shadowAlpha).toMatchObject({
      type: 'compaction/prune',
      data: {
        shadowedRange: { start: seqAlphaOld, end: seqAlphaOld },
        shadowedSeqs: [seqAlphaOld],
        shadowedTokenCount: ctx.tokenMeter.estimateMessage(origAlpha.data.message),
      },
    })
    expect(replacementAlpha).toMatchObject({
      type: 'tool/result',
      data: {
        message: {
          content: [{ type: 'text', text: expectedAlphaNotice }],
        },
      },
      surfaceOp: { op: 'replace', startSeq: seqAlphaOld, endSeq: seqAlphaOld },
      sourceEventSeqs: [seqAlphaOld],
    })

    // Metered tokens decrease and fresh replay matches identically.
    const afterTokens = ctx.tokenMeter.measure(session).totalTokens
    expect(afterTokens).toBeLessThan(beforeTokens)
    const replayed = Session.create(session.id, session.snapshotEvents())
    expect(replayed.deriveMessages()).toEqual(session.deriveMessages())
    expect(replayed.surface.replaceGeneration).toBe(session.surface.replaceGeneration)
    expect(ctx.tokenMeter.measure(replayed).totalTokens).toBe(afterTokens)
  })

  it('Rule 1 conservative bounds: partial non-covering, byte-capped, truncated, and empty reads NEVER falsely fold', () => {
    const { pruner } = createPruner()
    const session = Session.create(SessionId('stale-rule1-conservative'))

    // 1. Disjoint / narrower read ranges
    const [seqWide, seqNarrow, seqDisjoint] = appendUserTurnWithSteps(session, 1, [
      {
        call: 'r-wide',
        toolName: 'read',
        assistantArgs: JSON.stringify({ file_path: '/repo/a.ts', offset: 1, limit: 60 }),
        content: [{ type: 'text', text: makeReadEnvelope('/repo/a.ts', 1, 60, 100, 'wide') }],
        meta: makeReadMeta('/repo/a.ts', 1, 60, 100),
      },
      {
        call: 'r-narrow',
        toolName: 'read',
        assistantArgs: JSON.stringify({ file_path: '/repo/a.ts', offset: 1, limit: 30 }),
        content: [{ type: 'text', text: makeReadEnvelope('/repo/a.ts', 1, 30, 100, 'narrow') }],
        meta: makeReadMeta('/repo/a.ts', 1, 30, 100),
      },
      {
        call: 'r-disjoint',
        toolName: 'read',
        assistantArgs: JSON.stringify({ file_path: '/repo/a.ts', offset: 61, limit: 40 }),
        content: [{ type: 'text', text: makeReadEnvelope('/repo/a.ts', 61, 100, 100, 'disjoint') }],
        meta: makeReadMeta('/repo/a.ts', 61, 100, 100),
      },
    ])

    // 2. Byte-capped read footer (`Output capped. Showing lines 1-20.`) cannot cover 1-50
    const [seqDeep, seqCapped] = appendUserTurnWithSteps(session, 2, [
      {
        call: 'r-deep',
        toolName: 'read',
        assistantArgs: JSON.stringify({ file_path: '/repo/b.ts', offset: 1, limit: 50 }),
        content: [{ type: 'text', text: makeReadEnvelope('/repo/b.ts', 1, 50, 50, 'deep') }],
      },
      {
        call: 'r-capped',
        toolName: 'read',
        assistantArgs: JSON.stringify({ file_path: '/repo/b.ts', offset: 1, limit: 200 }),
        content: [{ type: 'text', text: makeReadEnvelope('/repo/b.ts', 1, 20, 50, 'cap', { capped: true }) }],
      },
    ])

    // 3. Generic read_file with truncation notice in footer cannot cover earlier full read
    const [seqGenericFull, seqGenericTruncated] = appendUserTurnWithSteps(session, 3, [
      {
        call: 'r-gen-full',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: 'src/c.ts' }),
        content: [{ type: 'text', text: makeNumberedLines(1, 30, 'full') }],
      },
      {
        call: 'r-gen-trunc',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: 'src/c.ts' }),
        content: [{ type: 'text', text: `${makeNumberedLines(1, 30, 'trunc')}\n[Output truncated at 50KB]` }],
      },
    ])

    // 4. Empty meta (`lines: []`) cannot cover earlier read
    const [seqNonEmpty, seqEmptyMeta] = appendUserTurnWithSteps(session, 4, [
      {
        call: 'r-nonempty',
        toolName: 'read',
        assistantArgs: JSON.stringify({ file_path: '/repo/d.ts' }),
        content: [{ type: 'text', text: makeReadEnvelope('/repo/d.ts', 1, 30, 30, 'nonempty') }],
        meta: makeReadMeta('/repo/d.ts', 1, 30, 30),
      },
      {
        call: 'r-empty',
        toolName: 'read',
        assistantArgs: JSON.stringify({ file_path: '/repo/d.ts' }),
        content: [{ type: 'text', text: '<path>/repo/d.ts</path>\n<type>file</type>\n<content>\n(End of file - total 0 lines)\n</content>' }],
        meta: { path: '/repo/d.ts', offset: 1, totalLines: 0, lines: [] },
      },
    ])

    // Case 5: generic read_file with inverted end_line < start_line or invalid limit: 0 MUST NOT act as unbounded witness.
    const [seqValidRange, seqInvertedEnd, seqZeroLimit] = appendUserTurnWithSteps(session, 5, [
      {
        call: 'r-valid-range',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: '/repo/e.ts', start_line: 20, end_line: 50 }),
        content: [{ type: 'text', text: makeNumberedLines(20, 50, 'valid-range') }],
      },
      {
        call: 'r-inverted-end',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: '/repo/e.ts', start_line: 20, end_line: 5 }),
        content: [{ type: 'text', text: 'Invalid range notice: end_line precedes start_line.' }],
      },
      {
        call: 'r-zero-limit',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: '/repo/e.ts', offset: 1, limit: 0 }),
        content: [{ type: 'text', text: 'Requested 0 lines.' }],
      },
    ])

    const result = pruner.foldSupersededFileReads(session)
    expect(result).toEqual({ pruned: [], charsRemoved: 0 })
    for (const seq of [
      seqWide,
      seqNarrow,
      seqDisjoint,
      seqDeep,
      seqCapped,
      seqGenericFull,
      seqGenericTruncated,
      seqNonEmpty,
      seqEmptyMeta,
      seqValidRange,
      seqInvertedEnd,
      seqZeroLimit,
    ]) {
      expect(session.surface.nodes).toContain(seq)
    }
  })

  it('Rule 1 witness guard: already-pruned (PRUNE_MARKER) or already-folded reads NEVER act as covering witnesses', () => {
    const { pruner } = createPruner()
    const session = Session.create(SessionId('stale-witness-guard'))

    const intactReadText = makeReadEnvelope('/repo/src/witness.ts', 1, 30, 60, 'intact')
    const prunedLaterText = `${makeReadEnvelope('/repo/src/witness.ts', 1, 10, 60, 'head')}${PRUNE_MARKER}${'Z'.repeat(200)}\n\n(End of file - total 60 lines)\n</content>`

    const [seqIntact1, seqPrunedLater] = appendUserTurnWithSteps(session, 1, [
      {
        call: 'w-1',
        toolName: 'read',
        assistantArgs: JSON.stringify({ file_path: '/repo/src/witness.ts', offset: 1, limit: 30 }),
        content: [{ type: 'text', text: intactReadText }],
        meta: makeReadMeta('/repo/src/witness.ts', 1, 30, 60),
      },
      {
        call: 'w-2',
        toolName: 'read',
        assistantArgs: JSON.stringify({ file_path: '/repo/src/witness.ts', offset: 1, limit: 60 }),
        content: [{ type: 'text', text: prunedLaterText }],
        meta: makeReadMeta('/repo/src/witness.ts', 1, 60, 60),
      },
    ])

    // Already-folded stale notice (even with preserved full meta!) must also never act as witness.
    const alreadyFoldedNotice =
      '[Stale file read of /repo/src/folded.ts (2400 chars) omitted — file was modified later in this conversation]'
    const [seqIntact2, seqFoldedLater] = appendUserTurnWithSteps(session, 2, [
      {
        call: 'f-1',
        toolName: 'read',
        assistantArgs: JSON.stringify({ file_path: '/repo/src/folded.ts', offset: 1, limit: 30 }),
        content: [{ type: 'text', text: makeReadEnvelope('/repo/src/folded.ts', 1, 30, 30, 'f1') }],
        meta: makeReadMeta('/repo/src/folded.ts', 1, 30, 30),
      },
      {
        call: 'f-2',
        toolName: 'read',
        assistantArgs: JSON.stringify({ file_path: '/repo/src/folded.ts', offset: 1, limit: 30 }),
        content: [{ type: 'text', text: alreadyFoldedNotice }],
        meta: makeReadMeta('/repo/src/folded.ts', 1, 30, 30),
      },
    ])

    // Already-folded duplicate notice must also never act as witness.
    const dupNotice =
      '[Duplicate output of read_file (2400 chars) omitted — identical content appears verbatim later in this conversation]'
    const [seqIntact3, seqDupLater] = appendUserTurnWithSteps(session, 3, [
      {
        call: 'd-1',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: '/repo/src/dup.ts' }),
        content: [{ type: 'text', text: makeNumberedLines(1, 30, 'dup') }],
      },
      {
        call: 'd-2',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: '/repo/src/dup.ts' }),
        content: [{ type: 'text', text: dupNotice }],
      },
    ])

    const result = pruner.foldSupersededFileReads(session)
    expect(result).toEqual({ pruned: [], charsRemoved: 0 })
    for (const seq of [seqIntact1, seqPrunedLater, seqIntact2, seqFoldedLater, seqIntact3, seqDupLater]) {
      expect(session.surface.nodes).toContain(seq)
    }
  })

  it('Rule 2: protects active-turn edits from blinding the model, ignores failed edits, and folds once the mutation ages out', () => {
    const { pruner } = createPruner()
    const session = Session.create(SessionId('stale-rule2-mutations'))

    const readText = makeReadEnvelope('/repo/src/service.ts', 1, 30, 30, 'svc-v1')
    const [seqReadTurn1] = appendUserTurnWithSteps(session, 1, [
      {
        call: 'read-1',
        toolName: 'read',
        assistantArgs: JSON.stringify({ file_path: '/repo/src/service.ts' }),
        content: [{ type: 'text', text: readText }],
        meta: makeReadMeta('/repo/src/service.ts', 1, 30, 30),
      },
    ])

    // Turn 2 (currently active!): edit modifies the file read in Turn 1.
    // Default protectRecentUserTurns = 1 MUST protect this mutation so mid-turn multi-edits are NEVER blinded!
    appendUserTurnWithSteps(session, 2, [
      {
        call: 'edit-2',
        toolName: 'edit',
        assistantArgs: JSON.stringify({ file_path: '/repo/src/service.ts' }),
        content: [{ type: 'text', text: 'The file /repo/src/service.ts has been updated successfully.' }],
        meta: { path: '/repo/src/service.ts', diffs: [] },
      },
    ])

    // Inject transient non-user messages after Turn 2; they MUST NOT advance the protected user-turn boundary!
    for (const kind of ['runtime-context', 'avenlo-memory', 'skill-invocation', 'job-completion'] as const) {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `<${kind}>transient</${kind}>` }],
        source: { kind } as never,
      }), { surfaceOp: 'append' })
    }

    expect(pruner.foldSupersededFileReads(session)).toEqual({ pruned: [], charsRemoved: 0 })
    expect(session.surface.nodes).toContain(seqReadTurn1)

    // Turn 3 starts with a failed edit on another file AND advances Turn 2's successful edit out of the protected window.
    const failedFileRead = makeReadEnvelope('/repo/src/failed.ts', 1, 30, 30, 'fail-read')
    const [seqFailedRead] = appendUserTurnWithSteps(session, 3, [
      {
        call: 'read-fail-target',
        toolName: 'read',
        assistantArgs: JSON.stringify({ file_path: '/repo/src/failed.ts' }),
        content: [{ type: 'text', text: failedFileRead }],
        meta: makeReadMeta('/repo/src/failed.ts', 1, 30, 30),
      },
      {
        call: 'edit-failed',
        toolName: 'edit',
        assistantArgs: JSON.stringify({ file_path: '/repo/src/failed.ts' }),
        content: [{ type: 'text', text: 'old_string not found' }],
        isError: true,
      },
    ])

    // Turn 4 makes Turn 3's failed edit older than the protected window too — still MUST NOT fold because isError: true!
    const [seqPostMutationRead] = appendUserTurnWithSteps(session, 4, [
      {
        call: 'read-after-edit',
        toolName: 'read',
        assistantArgs: JSON.stringify({ file_path: '/repo/src/service.ts', offset: 1, limit: 10 }),
        content: [{ type: 'text', text: makeReadEnvelope('/repo/src/service.ts', 1, 10, 30, 'svc-v2-partial') }],
        meta: makeReadMeta('/repo/src/service.ts', 1, 10, 30),
      },
    ])

    const folded = pruner.foldSupersededFileReads(session)
    expect(folded.pruned).toHaveLength(1)
    expect(folded.pruned[0]?.originalSeq).toBe(seqReadTurn1)

    const replacementSeq = folded.pruned[0]?.replacementSeq
    if (replacementSeq === undefined) throw new Error('expected replacementSeq')
    const replacement = session.snapshotEvents()[replacementSeq]
    if (replacement?.type !== 'tool/result') throw new Error('expected tool/result')
    const expectedNotice =
      `[Stale file read of /repo/src/service.ts (lines 1-30, ${codePointLength(readText)} chars) omitted — `
      + 'file was modified later in this conversation]'
    expect(isStaleReadOmissionNotice(expectedNotice)).toBe(true)
    expect(replacement.data.message.content).toEqual([{ type: 'text', text: expectedNotice }])

    // Failed edit target and post-mutation read remain untouched.
    expect(session.surface.nodes).toContain(seqFailedRead)
    expect(session.surface.nodes).toContain(seqPostMutationRead)

    // Verify protectRecentUserTurns: 0 folds immediately on an active-turn write/str_replace_editor/edit_file/write_file.
    const immediateSession = Session.create(SessionId('stale-rule2-zero-protect'))
    const [seqR1, , seqR2, , seqR3] = appendUserTurnWithSteps(immediateSession, 1, [
      {
        call: 'r-w',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: 'src/w.ts' }),
        content: [{ type: 'text', text: makeNumberedLines(1, 25, 'w') }],
      },
      {
        call: 'mut-w',
        toolName: 'write_file',
        assistantArgs: JSON.stringify({ path: 'src/w.ts' }),
        content: [{ type: 'text', text: 'Updated src/w.ts' }],
      },
      {
        call: 'r-sr',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: 'src/sr.ts' }),
        content: [{ type: 'text', text: makeNumberedLines(1, 25, 'sr') }],
      },
      {
        call: 'mut-sr',
        toolName: 'str_replace_editor',
        assistantArgs: JSON.stringify({ file_path: 'src/sr.ts' }),
        content: [{ type: 'text', text: 'Replaced snippet in src/sr.ts' }],
      },
      {
        call: 'r-ef',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: 'src/ef.ts' }),
        content: [{ type: 'text', text: makeNumberedLines(1, 25, 'ef') }],
      },
      {
        call: 'mut-ef',
        toolName: 'edit_file',
        assistantArgs: JSON.stringify({ filePath: 'src/ef.ts' }),
        content: [{ type: 'text', text: 'Edited src/ef.ts' }],
      },
    ])
    const immediateRes = pruner.foldSupersededFileReads(immediateSession, { protectRecentUserTurns: 0 })
    expect(immediateRes.pruned.map(e => e.originalSeq)).toEqual([seqR1, seqR2, seqR3])

    // Rule 1 takes precedence over Rule 2 when both an older edit and a newer covering read exist.
    const bothSession = Session.create(SessionId('stale-rule1-over-rule2'))
    const oldContent = makeReadEnvelope('/repo/src/both.ts', 1, 20, 40, 'both-v1')
    const [seqBothOld] = appendUserTurnWithSteps(bothSession, 1, [
      {
        call: 'both-read-1',
        toolName: 'read',
        assistantArgs: JSON.stringify({ file_path: '/repo/src/both.ts', offset: 1, limit: 20 }),
        content: [{ type: 'text', text: oldContent }],
        meta: makeReadMeta('/repo/src/both.ts', 1, 20, 40),
      },
      {
        call: 'both-edit-1',
        toolName: 'edit',
        assistantArgs: JSON.stringify({ file_path: '/repo/src/both.ts' }),
        content: [{ type: 'text', text: 'The file /repo/src/both.ts has been updated successfully.' }],
        meta: { path: '/repo/src/both.ts', diffs: [] },
      },
    ])
    appendUserTurnWithSteps(bothSession, 2, [
      {
        call: 'both-read-2',
        toolName: 'read',
        assistantArgs: JSON.stringify({ file_path: '/repo/src/both.ts', offset: 1, limit: 40 }),
        content: [{ type: 'text', text: makeReadEnvelope('/repo/src/both.ts', 1, 40, 40, 'both-v2') }],
        meta: makeReadMeta('/repo/src/both.ts', 1, 40, 40),
      },
    ])
    const bothRes = pruner.foldSupersededFileReads(bothSession)
    expect(bothRes.pruned).toHaveLength(1)
    expect(bothRes.pruned[0]?.originalSeq).toBe(seqBothOld)
    const bothRepl = bothSession.snapshotEvents()[bothRes.pruned[0]!.replacementSeq]
    if (bothRepl?.type !== 'tool/result') throw new Error('expected tool/result')
    expect(bothRepl.data.message.content).toEqual([{
      type: 'text',
      text: `[Stale file read of /repo/src/both.ts (lines 1-20, ${codePointLength(oldContent)} chars) omitted — superseded by a newer covering read later in this conversation]`,
    }])
  })

  it('normalizes Windows, POSIX, dot-segment, UNC, and meta.path canonicalized paths cleanly', () => {
    const { pruner } = createPruner()
    const session = Session.create(SessionId('stale-path-normalization'))

    // 1. Relative arg read with canonical Windows meta.path matched by lowercase slash edit
    const [seqWinRead] = appendUserTurnWithSteps(session, 1, [
      {
        call: 'win-read',
        toolName: 'read',
        assistantArgs: JSON.stringify({ file_path: './src/a.ts' }),
        content: [{ type: 'text', text: makeReadEnvelope('D:\\repo\\src\\a.ts', 1, 25, 25, 'win') }],
        meta: makeReadMeta('D:\\repo\\src\\a.ts', 1, 25, 25),
      },
    ])
    appendUserTurnWithSteps(session, 2, [
      {
        call: 'win-edit',
        toolName: 'edit',
        assistantArgs: JSON.stringify({ file_path: 'd:/repo/./src//a.ts' }),
        content: [{ type: 'text', text: 'The file d:/repo/src/a.ts has been updated successfully.' }],
        meta: { path: 'd:/repo/./src//a.ts', diffs: [] },
      },
    ])

    // 2. UNC path normalization + Rule 1 covering read across slashes
    const [seqUncOld, seqUncNew] = appendUserTurnWithSteps(session, 3, [
      {
        call: 'unc-1',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: '\\\\server\\share\\src\\u.ts', offset: 1, limit: 20 }),
        content: [{ type: 'text', text: makeNumberedLines(1, 20, 'unc1') }],
      },
      {
        call: 'unc-2',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: '//server//share/./src//u.ts' }),
        content: [{ type: 'text', text: makeNumberedLines(1, 30, 'unc2') }],
      },
    ])

    // 3. Relative ./ prefix stripped cleanly
    const [seqRelOld, seqRelNew] = appendUserTurnWithSteps(session, 4, [
      {
        call: 'rel-1',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: '././src/./rel.ts' }),
        content: [{ type: 'text', text: makeNumberedLines(1, 25, 'rel1') }],
      },
      {
        call: 'rel-2',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: 'src/rel.ts' }),
        content: [{ type: 'text', text: makeNumberedLines(1, 25, 'rel2') }],
      },
    ])

    const result = pruner.foldSupersededFileReads(session)
    expect(result.pruned.map(entry => entry.originalSeq)).toEqual([
      seqWinRead,
      seqUncOld,
      seqRelOld,
    ])
    expect(session.surface.nodes).toContain(seqUncNew)
    expect(session.surface.nodes).toContain(seqRelNew)
  })

  it('is strictly idempotent, preserves non-text/image results, and enforces minStaleReadChars and strict shrinking', () => {
    const { pruner } = createPruner()
    const session = Session.create(
      SessionId('stale-idempotent-exclusions'),
      undefined,
      undefined,
      undefined,
      [imageOffloadProjection],
    )

    // 1. Image-bearing read (including offloaded image) -> untouched even after later write!
    const imageBlock: ContentBlock = {
      type: 'image',
      attachment: {
        attachmentId: `sha256:${'d'.repeat(64)}` as never,
        mediaType: 'image/png',
        bytes: 32,
        width: 8,
        height: 8,
      },
    }
    const [seqImageRead] = appendUserTurnWithSteps(session, 1, [
      {
        call: 'img-read',
        toolName: 'read',
        assistantArgs: JSON.stringify({ file_path: '/repo/logo.png' }),
        content: [{ type: 'text', text: 'I'.repeat(800) }, imageBlock],
        meta: { path: '/repo/logo.png' },
      },
    ])
    if (seqImageRead !== undefined) {
      session.append('image/offload', { targets: [{ seq: seqImageRead, imageIndexes: [0] }] })
    }

    // 2. Below default minStaleReadChars (511 astral emoji = 1022 UTF-16 units < 512 code points)
    const shortEmoji = '😀'.repeat(511)
    expect(shortEmoji.length).toBe(1022)
    expect(codePointLength(shortEmoji)).toBe(511)
    const [seqShortRead] = appendUserTurnWithSteps(session, 2, [
      {
        call: 'short-read',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: 'src/short.ts' }),
        content: [{ type: 'text', text: shortEmoji }],
      },
      {
        call: 'short-read-2',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: 'src/short.ts' }),
        content: [{ type: 'text', text: `${shortEmoji}updated` }],
      },
    ])

    // 3. Normal foldable read + tiny non-shrinking read
    const [seqFoldable, seqTiny] = appendUserTurnWithSteps(session, 3, [
      {
        call: 'foldable-1',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: 'src/main.ts' }),
        content: [{ type: 'text', text: 'M'.repeat(900) }],
      },
      {
        call: 'tiny-1',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: 'src/tiny.ts' }),
        content: [{ type: 'text', text: 'T'.repeat(25) }],
      },
    ])
    appendUserTurnWithSteps(session, 4, [
      {
        call: 'img-write',
        toolName: 'write',
        assistantArgs: JSON.stringify({ file_path: '/repo/logo.png' }),
        content: [{ type: 'text', text: '<path>/repo/logo.png</path>\n<type>file</type>\n<content>\nUpdated file\n</content>' }],
        meta: { path: '/repo/logo.png', operation: 'update', diffs: [] },
      },
      {
        call: 'foldable-2',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: 'src/main.ts' }),
        content: [{ type: 'text', text: 'N'.repeat(950) }],
      },
      {
        call: 'tiny-2',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: 'src/tiny.ts' }),
        content: [{ type: 'text', text: 'U'.repeat(25) }],
      },
    ])
    // Extra turn so Turn 4 mutations are outside protected window
    appendUserTurnWithSteps(session, 5, [])

    // Default threshold: only seqFoldable folds; image read and 511-emoji read stay verbatim.
    const first = pruner.foldSupersededFileReads(session)
    expect(first.pruned.map(e => e.originalSeq)).toEqual([seqFoldable])
    expect(session.surface.nodes).toContain(seqImageRead)
    expect(session.surface.nodes).toContain(seqShortRead)
    expect(session.surface.nodes).toContain(seqTiny)

    const genAfterFirst = session.surface.replaceGeneration
    const eventCountAfterFirst = session.snapshotEvents().length

    // Second pass (even with low minStaleReadChars) MUST NOT re-fold existing notices or non-shrinking tiny read.
    const second = pruner.foldSupersededFileReads(session, { minStaleReadChars: 512 })
    expect(second).toEqual({ pruned: [], charsRemoved: 0 })
    expect(session.surface.replaceGeneration).toBe(genAfterFirst)
    expect(session.snapshotEvents()).toHaveLength(eventCountAfterFirst)

    // With minStaleReadChars: 10, tiny (25 chars < notice length) is STILL skipped by strict shrink guard!
    const lowThreshold = pruner.foldSupersededFileReads(session, { minStaleReadChars: 10 })
    expect(lowThreshold.pruned.map(e => e.originalSeq)).toEqual([seqShortRead])
    expect(session.surface.nodes).toContain(seqTiny)

    // Repeat with same low threshold -> strict 0-op idempotent no-op!
    const genAfterLow = session.surface.replaceGeneration
    expect(pruner.foldSupersededFileReads(session, { minStaleReadChars: 10 })).toEqual({
      pruned: [],
      charsRemoved: 0,
    })
    expect(session.surface.replaceGeneration).toBe(genAfterLow)

    // Negative checks on isStaleReadOmissionNotice
    expect(isStaleReadOmissionNotice('[Stale file read of  (500 chars) omitted — file was modified later in this conversation]')).toBe(false)
    expect(isStaleReadOmissionNotice('[Stale file read of a.ts (0 chars) omitted — file was modified later in this conversation]')).toBe(false)
    expect(isStaleReadOmissionNotice('random text')).toBe(false)
  })
})
