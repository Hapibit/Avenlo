import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  ToolCallId,
  createMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolResultPruner, {
  codePointLength,
  isIntactSearchWitness,
  isSearchFoldOmissionNotice,
  isStaleReadOmissionNotice,
  PRUNE_MARKER,
} from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import type { ToolResultPruneConfig } from '@deepseek-ai/dsh-compaction-tool-result-pruner'

type ToolResultMeta = NonNullable<SessionEvent<'tool/result'>['data']['meta']>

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
  readonly isError?: boolean
  readonly meta?: ToolResultMeta
}

function appendTurn(session: Session, turn: number, steps: readonly ToolStepSpec[]): SessionSeq[] {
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
    const args = spec.assistantArgs ?? '{}'

    session.append('step/start', { turn, step })
    session.append('assistant/message', {
      stream: [],
      turn,
      step,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: callId, name: spec.toolName, arguments: args }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { turn, step, callId, name: spec.toolName, arguments: args })
    const result = session.append('tool/result', {
      turn,
      step,
      message: createToolResultMessage({
        callId,
        content: spec.content,
        isError: spec.isError ?? false,
      }),
      ...(spec.meta === undefined ? {} : { meta: spec.meta }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step })
    seqs.push(result.seq)
  }

  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return seqs
}

function surfaceTextAt(session: Session, seq: SessionSeq): string {
  const event = session.eventAt(seq)
  if (event?.type !== 'tool/result') throw new Error(`Expected tool/result at seq ${String(seq)}`)
  return event.data.message.content.map(b => (b.type === 'text' ? b.text : '')).join('')
}

describe('M6a Layer-1 observation masking and stale read/search folding', () => {
  it('omits line coordinates when unbounded read is folded, and isolates KB offsets, sheets, libraries, and stale reads', () => {
    const { pruner } = createPruner()
    const session = Session.create(SessionId('m6a-kb-and-line-coords'))

    const fullFileText = 'L'.repeat(900)
    const kbPage0 = JSON.stringify({
      source: { documentId: 'doc-1', chunkId: 'chunk-a' },
      libraryId: 'lib-1',
      startLine: 1,
      endLine: 40,
      nextOffsetChars: 4000,
      text: 'P0'.repeat(500),
    })
    const kbPage4000 = JSON.stringify({
      source: { documentId: 'doc-1', chunkId: 'chunk-a' },
      libraryId: 'lib-1',
      startLine: 1,
      endLine: 40,
      contentOffset: 4000,
      nextOffsetChars: 8000,
      text: 'P1'.repeat(500),
    })
    const kbPage0Repeat = JSON.stringify({
      source: { documentId: 'doc-1', chunkId: 'chunk-a' },
      libraryId: 'lib-1',
      startLine: 1,
      endLine: 40,
      nextOffsetChars: 4000,
      text: 'P0-fresh'.repeat(160),
    })
    const kbSheet1 = JSON.stringify({
      libraryId: 'lib-1',
      sheet: 'Summary',
      startLine: 1,
      endLine: 25,
      text: 'S1'.repeat(500),
    })
    const kbSheet2 = JSON.stringify({
      libraryId: 'lib-1',
      sheet: 'Revenue',
      startLine: 1,
      endLine: 25,
      text: 'S2'.repeat(500),
    })
    const kbLib2 = JSON.stringify({
      source: { documentId: 'doc-1', chunkId: 'chunk-b' },
      libraryId: 'lib-2',
      startLine: 1,
      endLine: 60,
      text: 'L2'.repeat(500),
    })
    const kbIntactOld = JSON.stringify({
      libraryId: 'lib-3',
      startLine: 1,
      endLine: 30,
      text: 'INTACT'.repeat(200),
    })
    const kbStaleNewer = JSON.stringify({
      libraryId: 'lib-3',
      startLine: 1,
      endLine: 60,
      stale: true,
      text: 'STALE'.repeat(220),
    })
    const kbTruncatedNewer = JSON.stringify({
      libraryId: 'lib-3',
      startLine: 1,
      endLine: 60,
      truncated: true,
      text: 'TRUNC'.repeat(220),
    })

    const [
      seqUnboundedRead,
      ,
      seqPage0,
      seqPage4000,
      seqSheet1,
      seqSheet2,
      seqLib2,
      seqKbIntactOld,
    ] = appendTurn(session, 1, [
      {
        call: 'r-unbounded',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: 'src/unbounded.ts' }),
        content: [{ type: 'text', text: fullFileText }],
      },
      {
        call: 'edit-unbounded',
        toolName: 'edit_file',
        assistantArgs: JSON.stringify({ path: 'src/unbounded.ts' }),
        content: [{ type: 'text', text: 'Updated src/unbounded.ts' }],
      },
      {
        call: 'kb-p0',
        toolName: 'avenlo_kb_read',
        assistantArgs: JSON.stringify({ path: 'docs/manual.pdf', library_id: 'lib-1', content_offset: 0, start_line: 1, end_line: 40 }),
        content: [{ type: 'text', text: kbPage0 }],
      },
      {
        call: 'kb-p4k',
        toolName: 'avenlo_kb_read',
        assistantArgs: JSON.stringify({ path: 'docs/manual.pdf', library_id: 'lib-1', content_offset: 4000, start_line: 1, end_line: 40 }),
        content: [{ type: 'text', text: kbPage4000 }],
      },
      {
        call: 'kb-sh1',
        toolName: 'avenlo_kb_read',
        assistantArgs: JSON.stringify({ path: 'docs/budget.xlsx', library_id: 'lib-1', sheet: 'Summary', start_line: 1, end_line: 25 }),
        content: [{ type: 'text', text: kbSheet1 }],
      },
      {
        call: 'kb-sh2',
        toolName: 'avenlo_kb_read',
        assistantArgs: JSON.stringify({ path: 'docs/budget.xlsx', library_id: 'lib-1', sheet: 'Revenue', start_line: 1, end_line: 25 }),
        content: [{ type: 'text', text: kbSheet2 }],
      },
      {
        call: 'kb-lib2',
        toolName: 'avenlo_kb_read',
        assistantArgs: JSON.stringify({ path: 'docs/manual.pdf', library_id: 'lib-2', chunk_id: 'chunk-b', start_line: 1, end_line: 60 }),
        content: [{ type: 'text', text: kbLib2 }],
      },
      {
        call: 'kb-intact',
        toolName: 'avenlo_kb_read',
        assistantArgs: JSON.stringify({ path: 'kb/spec.md', library_id: 'lib-3', start_line: 1, end_line: 30 }),
        content: [{ type: 'text', text: kbIntactOld }],
      },
    ])

    const [seqKbStale, seqKbTruncated, seqPage0Repeat] = appendTurn(session, 2, [
      {
        call: 'kb-stale',
        toolName: 'avenlo_kb_read',
        assistantArgs: JSON.stringify({ path: 'kb/spec.md', library_id: 'lib-3', start_line: 1, end_line: 60 }),
        content: [{ type: 'text', text: kbStaleNewer }],
      },
      {
        call: 'kb-trunc',
        toolName: 'avenlo_kb_read',
        assistantArgs: JSON.stringify({ path: 'kb/spec.md', library_id: 'lib-3', start_line: 1, end_line: 60 }),
        content: [{ type: 'text', text: kbTruncatedNewer }],
      },
      {
        call: 'kb-p0-2',
        toolName: 'avenlo_kb_read',
        assistantArgs: JSON.stringify({ path: 'docs/manual.pdf', library_id: 'lib-1', content_offset: 0, start_line: 1, end_line: 40 }),
        content: [{ type: 'text', text: kbPage0Repeat }],
      },
    ])

    // Extra recent turns so turn 1 and turn 2 sit outside the protected window.
    appendTurn(session, 3, [])
    appendTurn(session, 4, [])

    const res = pruner.foldSupersededFileReads(session, { protectRecentUserTurns: 1 })
    const prunedSeqs = res.pruned.map(entry => entry.originalSeq)

    // Unbounded read folds WITHOUT `lines S-E`, and same-offset KB page 0 folds WITH `lines 1-40`.
    expect(prunedSeqs).toEqual([seqUnboundedRead, seqPage0])
    const unboundedReplacement = res.pruned[0]
    const kbReplacement = res.pruned[1]
    if (unboundedReplacement === undefined || kbReplacement === undefined) throw new Error('expected two replacements')

    const unboundedNotice = surfaceTextAt(session, unboundedReplacement.replacementSeq)
    expect(isStaleReadOmissionNotice(unboundedNotice)).toBe(true)
    expect(unboundedNotice).toBe(
      `[Stale file read of src/unbounded.ts (${codePointLength(fullFileText)} chars) omitted — `
      + 'file was modified later in this conversation]',
    )
    expect(unboundedNotice).not.toContain('lines ')

    const kbNotice = surfaceTextAt(session, kbReplacement.replacementSeq)
    expect(isStaleReadOmissionNotice(kbNotice)).toBe(true)
    expect(kbNotice).toBe(
      `[Stale file read of docs/manual.pdf (lines 1-40, ${codePointLength(kbPage0)} chars) omitted — `
      + 'superseded by a newer covering read later in this conversation]',
    )

    // Paginated offset 4000, distinct sheet/library/chunk, and intact read shadowed only by stale/truncated reads stay verbatim.
    for (const keptSeq of [seqPage4000, seqSheet1, seqSheet2, seqLib2, seqKbIntactOld, seqKbStale, seqKbTruncated, seqPage0Repeat]) {
      expect(session.surface.nodes).toContain(keptSeq)
    }

    // Later intact read folds BOTH seqKbIntactOld and the non-witness stale/truncated reads.
    appendTurn(session, 5, [
      {
        call: 'kb-intact-fresh',
        toolName: 'avenlo_kb_read',
        assistantArgs: JSON.stringify({ path: 'kb/spec.md', library_id: 'lib-3', start_line: 1, end_line: 60 }),
        content: [{ type: 'text', text: JSON.stringify({ libraryId: 'lib-3', startLine: 1, endLine: 60, text: 'FRESH'.repeat(250) }) }],
      },
    ])
    appendTurn(session, 6, [])

    const res2 = pruner.foldSupersededFileReads(session, { protectRecentUserTurns: 1 })
    expect(res2.pruned.map(entry => entry.originalSeq)).toEqual([seqKbIntactOld, seqKbStale, seqKbTruncated])
  })

  it('preserves spilled-output locators verbatim within thresholdChars during pruning', () => {
    const { pruner } = createPruner({ thresholdChars: 500, headChars: 180, tailChars: 120 })
    const locator = 'Full grep result stored at: /tmp/avenlo-spill/grep-42.log'
    const text = `${'H'.repeat(300)}\n(${locator}. Use read_file to inspect.)\n${'T'.repeat(500)}`

    const pruned = pruner.pruneContent([{ type: 'text', text }])
    expect(pruned).not.toBeNull()
    const out = pruned?.map(b => (b.type === 'text' ? b.text : '')).join('') ?? ''
    expect(out).toContain(locator)
    expect(codePointLength(out)).toBeLessThanOrEqual(500)
  })

  it('uses compact normalBudget for scoped resolved errors and tail-heavy errorBudget for open or unrelated errors', () => {
    const { pruner } = createPruner()
    const session = Session.create(SessionId('m6a-error-budgets'))

    const [seqResolvedErr, seqOpenErr, seqUnrelatedErr] = appendTurn(session, 1, [
      {
        call: 'test-alpha-fail',
        toolName: 'bash',
        assistantArgs: JSON.stringify({ command: 'pnpm exec vitest run packages/alpha/foo.spec.ts' }),
        isError: true,
        content: [{ type: 'text', text: `${'E-HEAD '.repeat(260)}\nFAIL packages/alpha/foo.spec.ts\n${'E-TAIL '.repeat(260)}` }],
      },
      {
        call: 'test-beta-fail',
        toolName: 'bash',
        assistantArgs: JSON.stringify({ command: 'pnpm exec vitest run packages/beta/bar.spec.ts' }),
        isError: true,
        content: [{ type: 'text', text: `${'O-HEAD '.repeat(260)}\nFAIL packages/beta/bar.spec.ts\n${'O-TAIL '.repeat(260)}` }],
      },
      {
        call: 'test-gamma-fail',
        toolName: 'bash',
        assistantArgs: JSON.stringify({ command: 'pnpm exec vitest run packages/gamma/baz.spec.ts' }),
        isError: true,
        content: [{ type: 'text', text: `${'U-HEAD '.repeat(260)}\nFAIL packages/gamma/baz.spec.ts\n${'U-TAIL '.repeat(260)}` }],
      },
    ])
    if (seqResolvedErr === undefined || seqOpenErr === undefined || seqUnrelatedErr === undefined) {
      throw new Error('expected three error seqs')
    }

    // Turn 2: alpha passes; oxlint runs on gamma (different runnerKind!) and vitest runs on delta (different target!).
    appendTurn(session, 2, [
      {
        call: 'test-alpha-pass',
        toolName: 'bash',
        assistantArgs: JSON.stringify({ command: 'pnpm exec vitest run packages/alpha/foo.spec.ts' }),
        isError: false,
        content: [{ type: 'text', text: 'PASS packages/alpha/foo.spec.ts' }],
      },
      {
        call: 'lint-gamma-pass',
        toolName: 'bash',
        assistantArgs: JSON.stringify({ command: 'pnpm exec oxlint packages/gamma/baz.spec.ts' }),
        isError: false,
        content: [{ type: 'text', text: '0 warnings, 0 errors' }],
      },
      {
        call: 'test-delta-pass',
        toolName: 'bash',
        assistantArgs: JSON.stringify({ command: 'pnpm exec vitest run packages/delta/other.spec.ts' }),
        isError: false,
        content: [{ type: 'text', text: 'PASS packages/delta/other.spec.ts' }],
      },
    ])
    // Protect recent 2 user turns -> turn 1 errors are aged.
    appendTurn(session, 3, [])
    appendTurn(session, 4, [])

    const res = pruner.pruneAgedToolResults(session, {
      protectRecentUserTurns: 2,
      agedThresholdChars: 1200,
      agedHeadChars: 400,
      agedTailChars: 300,
    })

    expect(res.pruned).toHaveLength(3)
    const byOrig = new Map(res.pruned.map(entry => [entry.originalSeq, entry]))
    const resolvedRepl = byOrig.get(seqResolvedErr)
    const openRepl = byOrig.get(seqOpenErr)
    const unrelatedRepl = byOrig.get(seqUnrelatedErr)
    if (resolvedRepl === undefined || openRepl === undefined || unrelatedRepl === undefined) {
      throw new Error('expected all three aged errors to prune under their respective budgets')
    }

    const resolvedLen = codePointLength(surfaceTextAt(session, resolvedRepl.replacementSeq))
    const openLen = codePointLength(surfaceTextAt(session, openRepl.replacementSeq))
    const unrelatedLen = codePointLength(surfaceTextAt(session, unrelatedRepl.replacementSeq))

    // Resolved error uses compact normalBudget (<= 1200), while open and unrelated-witness errors use errorBudget (> 1500, <= 3072).
    expect(resolvedLen).toBeLessThanOrEqual(1200)
    expect(openLen).toBeGreaterThan(1500)
    expect(openLen).toBeLessThanOrEqual(3072)
    expect(unrelatedLen).toBeGreaterThan(1500)
    expect(unrelatedLen).toBeLessThanOrEqual(3072)
  })

  it('folds superseded searches cleanly and estimates deduplicated Layer-1 savings without mutating session', async () => {
    const { pruner } = createPruner()
    const session = Session.create(SessionId('m6a-searches-and-savings'))

    const [
      seqGrepDupOld,
      seqKbOutlineOld,
      seqGrepMutated,
      seqGlobUnrelated,
      seqMemSearchOld,
    ] = appendTurn(session, 1, [
      {
        call: 'grep-dup-1',
        toolName: 'grep',
        assistantArgs: JSON.stringify({ pattern: 'resolveConfig', path: 'packages/compaction', include: '*.ts' }),
        content: [{ type: 'text', text: `packages/compaction/a.ts\nLine 12: ${'A'.repeat(600)}` }],
      },
      {
        call: 'kb-outline-1',
        toolName: 'avenlo_kb_outline',
        assistantArgs: JSON.stringify({ path: 'kb/guide.md', library_id: 'lib-docs', max_depth: 1 }),
        content: [{ type: 'text', text: JSON.stringify({ path: 'kb/guide.md', libraryId: 'lib-docs', outline: 'K'.repeat(600) }) }],
      },
      {
        call: 'grep-mutated',
        toolName: 'grep',
        assistantArgs: JSON.stringify({ pattern: 'oldSymbol', path: 'packages/target/mod.ts' }),
        content: [{ type: 'text', text: `packages/target/mod.ts\nLine 5: ${'M'.repeat(600)}` }],
      },
      {
        call: 'glob-unrelated',
        toolName: 'glob',
        assistantArgs: JSON.stringify({ pattern: '*.yml', path: 'packages/other' }),
        content: [{ type: 'text', text: `packages/other/cfg.yml\n${'# '.repeat(350)}` }],
      },
      {
        call: 'mem-search-1',
        toolName: 'avenlo_memory_search',
        assistantArgs: JSON.stringify({ query: 'user locale', domain: 'prefs' }),
        content: [{ type: 'text', text: 'Found 1 memory: ' + 'R'.repeat(600) }],
      },
    ])

    // Turn 2: identical grep + memory_search, newer kb_outline on same library, edit to packages/target/mod.ts.
    appendTurn(session, 2, [
      {
        call: 'grep-dup-2',
        toolName: 'grep',
        assistantArgs: JSON.stringify({ pattern: 'resolveConfig', path: 'packages/compaction', include: '*.ts' }),
        content: [{ type: 'text', text: `packages/compaction/a.ts\nLine 12: ${'A'.repeat(600)}` }],
      },
      {
        call: 'kb-outline-2',
        toolName: 'avenlo_kb_outline',
        assistantArgs: JSON.stringify({ path: 'kb/guide.md', library_id: 'lib-docs' }),
        content: [{ type: 'text', text: 'Outline: sections 1..4 ' + 'O'.repeat(600) }],
      },
      {
        call: 'edit-target',
        toolName: 'edit_file',
        assistantArgs: JSON.stringify({ path: 'packages/target/mod.ts' }),
        content: [{ type: 'text', text: 'Updated packages/target/mod.ts' }],
      },
      {
        call: 'mem-search-2',
        toolName: 'avenlo_memory_search',
        assistantArgs: JSON.stringify({ query: 'user locale', domain: 'prefs' }),
        content: [{ type: 'text', text: 'Found 1 memory: ' + 'R'.repeat(600) }],
      },
    ])

    // Extra turns so turns 1 and 2 are outside protectRecentUserTurns: 1.
    appendTurn(session, 3, [])
    appendTurn(session, 4, [])

    const genBeforeEstimate = session.surface.replaceGeneration
    const nodesBeforeEstimate = [...session.surface.nodes]
    const eventsBeforeEstimate = session.snapshotEvents().length

    const estimate = pruner.estimateLayer1Savings(session, {
      duplicate: { minDuplicateChars: 500 },
      staleRead: { protectRecentUserTurns: 1 },
      search: { protectRecentUserTurns: 1, minSearchChars: 400 },
      aged: {
        protectRecentUserTurns: 1,
        agedThresholdChars: 4000,
        agedHeadChars: 1000,
        agedTailChars: 500,
      },
    })

    // Zero mutation guarantee.
    expect(session.surface.replaceGeneration).toBe(genBeforeEstimate)
    expect(session.surface.nodes).toEqual(nodesBeforeEstimate)
    expect(session.snapshotEvents()).toHaveLength(eventsBeforeEstimate)
    expect(estimate.byPass.dedupChars).toBeGreaterThan(0)
    expect(estimate.byPass.searchChars).toBeGreaterThan(0)
    expect(estimate.totalCharsSaved).toBe(
      estimate.byPass.dedupChars
      + estimate.byPass.staleReadChars
      + estimate.byPass.searchChars
      + estimate.byPass.agedMaskChars,
    )

    // Execute real dedup then search fold -> seqGrepDupOld + seqMemSearchOld handled by dedup,
    // seqKbSearchOld + seqGrepMutated handled by foldSupersededSearches, seqGlobUnrelated untouched!
    const dedupRes = pruner.deduplicateRepeatedToolResults(session, { minDuplicateChars: 500 })
    expect(dedupRes.pruned.map(e => e.originalSeq)).toEqual([seqGrepDupOld, seqMemSearchOld])

    const searchRes = await pruner.foldSupersededSearches(session, {
      protectRecentUserTurns: 1,
      minSearchChars: 400,
    })
    expect(searchRes.pruned.map(e => e.originalSeq)).toEqual([seqKbOutlineOld, seqGrepMutated])
    for (const entry of searchRes.pruned) {
      expect(isSearchFoldOmissionNotice(surfaceTextAt(session, entry.replacementSeq))).toBe(true)
    }
    expect(session.surface.nodes).toContain(seqGlobUnrelated)
    expect(dedupRes.charsRemoved + searchRes.charsRemoved).toBe(
      estimate.byPass.dedupChars + estimate.byPass.searchChars,
    )
  })

  it('preserves full spill paths containing ". " under tight budgets and handles zero-tail cleanly', () => {
    const { pruner: tightPruner } = createPruner({ thresholdChars: 240, headChars: 95, tailChars: 95 })
    const winPath = 'C:/Users/Dr. Smith/AppData/Local/Temp/dsh-tool-spill-abc123/sess/seq-3.txt'
    const fullLocator = `Full tool output saved at: ${winPath} (242 lines, 16000 bytes; use \`read\` with offset/limit to inspect omitted lines).`
    const payload = `${'H'.repeat(200)}\n${fullLocator}\n${'T'.repeat(200)}`

    const pruned = tightPruner.pruneContent([{ type: 'text', text: payload }])
    expect(pruned).not.toBeNull()
    const out = pruned?.map(b => (b.type === 'text' ? b.text : '')).join('') ?? ''
    expect(out).toContain(`Full tool output saved at: ${winPath}`)
    expect(codePointLength(out)).toBeLessThanOrEqual(240)

    // When headChars + tailChars is smaller than the locator, reserve the intact locator before head/tail.
    const { pruner: reservePruner } = createPruner({ thresholdChars: 220, headChars: 20, tailChars: 20 })
    const posixPath = '/tmp/Dr. Jekyll/nested/dsh-tool-spill-xyz789/grep-42.log'
    const grepPayload = `${'A'.repeat(220)}\n(Full grep result stored at: ${posixPath}. Use read_file to inspect.)\n${'B'.repeat(220)}`
    const reserved = reservePruner.pruneContent([{ type: 'text', text: grepPayload }])
    expect(reserved).not.toBeNull()
    const reservedOut = reserved?.map(b => (b.type === 'text' ? b.text : '')).join('') ?? ''
    expect(reservedOut).toContain(`Full grep result stored at: ${posixPath}`)
    expect(codePointLength(reservedOut)).toBeLessThanOrEqual(220)

    // Zero-tail budget does not waste separator newlines.
    const { pruner: zeroTailPruner } = createPruner({ thresholdChars: 220, headChars: 160, tailChars: 0 })
    const zeroTailOut = zeroTailPruner.pruneContent([{ type: 'text', text: payload }])
      ?.map(b => (b.type === 'text' ? b.text : ''))
      .join('') ?? ''
    expect(zeroTailOut).toContain(`Full tool output saved at: ${winPath}`)
    expect(zeroTailOut.endsWith('\n\n')).toBe(false)
    expect(codePointLength(zeroTailOut)).toBeLessThanOrEqual(220)
  })

  it('classifies str_replace_editor command="view" as read with view_range while keeping edits as mutations', async () => {
    const { pruner } = createPruner()
    const session = Session.create(SessionId('str-replace-editor-view-vs-edit'))

    const [seqRead1, seqViewNarrow, seqGrepHit, seqViewWide] = appendTurn(session, 1, [
      {
        call: 'r-1',
        toolName: 'read_file',
        assistantArgs: JSON.stringify({ path: 'src/app.ts', start_line: 1, end_line: 30 }),
        content: [{ type: 'text', text: 'R'.repeat(700) }],
      },
      {
        call: 'sr-view-narrow',
        toolName: 'str_replace_editor',
        assistantArgs: JSON.stringify({ command: 'view', path: 'src/app.ts', view_range: [1, 20] }),
        content: [{ type: 'text', text: 'V1'.repeat(400) }],
      },
      {
        call: 'grep-app',
        toolName: 'grep',
        assistantArgs: JSON.stringify({ pattern: 'targetFn', path: 'src/app.ts' }),
        content: [{ type: 'text', text: `src/app.ts\nLine 3: ${'G'.repeat(600)}` }],
      },
      {
        call: 'sr-view-wide',
        toolName: 'str_replace_editor',
        assistantArgs: JSON.stringify({ command: 'view', path: 'src/app.ts', view_range: [1, 40] }),
        content: [{ type: 'text', text: 'V2'.repeat(450) }],
      },
    ])
    appendTurn(session, 2, [])
    appendTurn(session, 3, [])

    // View commands MUST NOT trigger mutation-based search folding.
    const searchBeforeEdit = await pruner.foldSupersededSearches(session, { protectRecentUserTurns: 1 })
    expect(searchBeforeEdit.pruned).toEqual([])
    expect(session.surface.nodes).toContain(seqGrepHit)

    // Wide view [1, 40] covers BOTH read_file [1, 30] and narrow view [1, 20], with no false "modified" reason!
    const staleByView = pruner.foldSupersededFileReads(session, { protectRecentUserTurns: 1 })
    expect(staleByView.pruned.map(e => e.originalSeq)).toEqual([seqRead1, seqViewNarrow])
    for (const entry of staleByView.pruned) {
      expect(surfaceTextAt(session, entry.replacementSeq)).toContain('superseded by a newer covering read')
    }

    // Now an actual str_replace_editor mutation folds both seqViewWide and seqGrepHit once aged out.
    appendTurn(session, 4, [
      {
        call: 'sr-edit',
        toolName: 'str_replace_editor',
        assistantArgs: JSON.stringify({ command: 'str_replace', path: 'src/app.ts' }),
        content: [{ type: 'text', text: 'Replaced snippet in src/app.ts' }],
      },
    ])
    appendTurn(session, 5, [])

    const staleAfterEdit = pruner.foldSupersededFileReads(session, { protectRecentUserTurns: 1 })
    expect(staleAfterEdit.pruned.map(e => e.originalSeq)).toEqual([seqViewWide])
    expect(surfaceTextAt(session, staleAfterEdit.pruned[0]!.replacementSeq)).toContain('file was modified later')

    const searchAfterEdit = await pruner.foldSupersededSearches(session, { protectRecentUserTurns: 1 })
    expect(searchAfterEdit.pruned.map(e => e.originalSeq)).toEqual([seqGrepHit])
  })

  it('keys grep searches by mode/sensitivity/context/limit and blocks non-intact search witnesses', async () => {
    const { pruner } = createPruner()
    const session = Session.create(SessionId('grep-key-and-witness'))

    const [
      seqGrepBase,
      seqGrepFilesMode,
      seqGrepCaseInsensitive,
      seqGrepFixed,
      seqGrepContext,
      seqGrepMaxResults,
      seqGrepPrunedTarget,
      seqKbTruncTarget,
    ] = appendTurn(session, 1, [
      {
        call: 'g-base',
        toolName: 'grep',
        assistantArgs: JSON.stringify({ pattern: 'foo.*bar', path: 'src' }),
        content: [{ type: 'text', text: `src/a.ts\nLine 1: ${'A'.repeat(600)}` }],
      },
      {
        call: 'g-files',
        toolName: 'grep',
        assistantArgs: JSON.stringify({ pattern: 'foo.*bar', path: 'src', output_mode: 'files_with_matches' }),
        content: [{ type: 'text', text: `src/b.ts\n${'B'.repeat(600)}` }],
      },
      {
        call: 'g-ci',
        toolName: 'grep',
        assistantArgs: JSON.stringify({ pattern: 'foo.*bar', path: 'src', case_insensitive: true }),
        content: [{ type: 'text', text: `src/c.ts\nLine 2: ${'C'.repeat(600)}` }],
      },
      {
        call: 'g-fixed',
        toolName: 'grep',
        assistantArgs: JSON.stringify({ pattern: 'foo.*bar', path: 'src', fixed_strings: true }),
        content: [{ type: 'text', text: `src/d.ts\nLine 3: ${'D'.repeat(600)}` }],
      },
      {
        call: 'g-ctx',
        toolName: 'grep',
        assistantArgs: JSON.stringify({ pattern: 'foo.*bar', path: 'src', context_lines: 3 }),
        content: [{ type: 'text', text: `src/e.ts\nLine 4: ${'E'.repeat(600)}` }],
      },
      {
        call: 'g-max',
        toolName: 'grep',
        assistantArgs: JSON.stringify({ pattern: 'foo.*bar', path: 'src', max_results: 10 }),
        content: [{ type: 'text', text: `src/f.ts\nLine 5: ${'F'.repeat(600)}` }],
      },
      {
        call: 'g-witness-test',
        toolName: 'grep',
        assistantArgs: JSON.stringify({ pattern: 'witnessTarget', path: 'lib' }),
        content: [{ type: 'text', text: `lib/w.ts\nLine 1: ${'W'.repeat(600)}` }],
      },
      {
        call: 'kb-witness-test',
        toolName: 'avenlo_kb_search',
        assistantArgs: JSON.stringify({ query: 'witness kb query', library_id: 'lib-w' }),
        content: [{ type: 'text', text: JSON.stringify({ hits: ['H'.repeat(600)] }) }],
      },
    ])

    // Turn 2: repeat g-base with explicit default flags (MUST fold g-base!),
    // repeat g-max with different max_results (MUST NOT fold),
    // and add pruned/truncated later searches that MUST NOT fold earlier intact searches!
    appendTurn(session, 2, [
      {
        call: 'g-base-repeat',
        toolName: 'grep',
        assistantArgs: JSON.stringify({
          pattern: 'foo.*bar',
          path: 'src',
          output_mode: 'content',
          case_insensitive: false,
          fixed_strings: false,
          context_lines: 0,
        }),
        content: [{ type: 'text', text: `src/a.ts\nLine 1: ${'A2'.repeat(350)}` }],
      },
      {
        call: 'g-max-50',
        toolName: 'grep',
        assistantArgs: JSON.stringify({ pattern: 'foo.*bar', path: 'src', max_results: 50 }),
        content: [{ type: 'text', text: `src/f.ts\nLine 5: ${'F2'.repeat(350)}` }],
      },
      {
        call: 'g-pruned-later',
        toolName: 'grep',
        assistantArgs: JSON.stringify({ pattern: 'witnessTarget', path: 'lib' }),
        content: [{ type: 'text', text: `${'H'.repeat(350)}${PRUNE_MARKER}${'T'.repeat(350)}` }],
      },
      {
        call: 'kb-trunc-later',
        toolName: 'avenlo_kb_search',
        assistantArgs: JSON.stringify({ query: 'witness kb query', library_id: 'lib-w' }),
        content: [{ type: 'text', text: JSON.stringify({ truncated: true, hits: ['T'.repeat(600)] }) }],
      },
    ])
    appendTurn(session, 3, [])
    appendTurn(session, 4, [])

    expect(isIntactSearchWitness(`lib/w.ts\nLine 1: ${'W'.repeat(600)}`)).toBe(true)
    expect(isIntactSearchWitness(`head${PRUNE_MARKER}tail`)).toBe(false)
    expect(isIntactSearchWitness('... 500 chars truncated')).toBe(false)
    expect(isIntactSearchWitness('Output truncated at limit')).toBe(false)
    expect(isIntactSearchWitness('match line', { truncated: true })).toBe(false)
    expect(isIntactSearchWitness('Full tool output saved at: /tmp/a.txt')).toBe(false)
    expect(isIntactSearchWitness('{"hits":[{"id":1')).toBe(false)
    expect(isIntactSearchWitness('[{"id":1')).toBe(false)
    expect(isIntactSearchWitness('{"hits":[{"id":1}]}')).toBe(true)
    expect(isIntactSearchWitness('[1] match line')).toBe(true)

    const res = await pruner.foldSupersededSearches(session, { protectRecentUserTurns: 1 })
    expect(res.pruned.map(e => e.originalSeq)).toEqual([seqGrepBase])
    for (const keptSeq of [
      seqGrepFilesMode,
      seqGrepCaseInsensitive,
      seqGrepFixed,
      seqGrepContext,
      seqGrepMaxResults,
      seqGrepPrunedTarget,
      seqKbTruncTarget,
    ]) {
      expect(session.surface.nodes).toContain(keptSeq)
    }
  })

  it('executes 2,000-turn aged masking and superseded search folding in linear O(N) time (< 25ms)', async () => {
    const { pruner } = createPruner()
    const session = Session.create(SessionId('perf-2000-turns'))

    const errPayload = `HEAD_LOG\n${'E'.repeat(1800)}\nTAIL_STACK`
    const grepPayload = `src/mod.ts\nLine 10: ${'S'.repeat(600)}`

    for (let turn = 1; turn <= 2000; turn += 1) {
      const mod = turn % 4
      if (mod === 1) {
        appendTurn(session, turn, [{
          call: `err-res-${turn}`,
          toolName: 'bash',
          assistantArgs: JSON.stringify({ command: `pnpm exec vitest run packages/p${turn % 20}/a.spec.ts` }),
          isError: true,
          content: [{ type: 'text', text: errPayload }],
        }])
      } else if (mod === 2) {
        appendTurn(session, turn, [{
          call: `pass-${turn}`,
          toolName: 'bash',
          assistantArgs: JSON.stringify({ command: `pnpm exec vitest run packages/p${(turn - 1) % 20}/a.spec.ts` }),
          isError: false,
          content: [{ type: 'text', text: 'PASS' }],
        }])
      } else if (mod === 3) {
        appendTurn(session, turn, [{
          call: `err-open-${turn}`,
          toolName: 'bash',
          assistantArgs: JSON.stringify({ command: `pnpm exec vitest run packages/open-${turn}/b.spec.ts` }),
          isError: true,
          content: [{ type: 'text', text: errPayload }],
        }])
      } else if (turn <= 1000) {
        appendTurn(session, turn, [{
          call: `grep-${turn}`,
          toolName: 'grep',
          assistantArgs: JSON.stringify({ pattern: `sym${turn % 10}`, path: 'src' }),
          content: [{ type: 'text', text: grepPayload }],
        }])
      } else {
        appendTurn(session, turn, [{
          call: `edit-${turn}`,
          toolName: 'edit_file',
          assistantArgs: JSON.stringify({ path: `src/f-${turn % 10}.ts` }),
          content: [{ type: 'text', text: 'Updated file' }],
        }])
      }
    }

    const estimateStart = performance.now()
    const estimate = pruner.estimateLayer1Savings(session, {
      aged: {
        protectRecentUserTurns: 2,
        agedThresholdChars: 1200,
        agedHeadChars: 400,
        agedTailChars: 300,
      },
      search: { protectRecentUserTurns: 2 },
    })
    const estimateMs = performance.now() - estimateStart

    // Initial bulk commit across 250 superseded searches + 500 resolved aged errors (vs 500 open errors kept).
    const searchRes = await pruner.foldSupersededSearches(session, { protectRecentUserTurns: 2 })
    const agedRes = pruner.pruneAgedToolResults(session, {
      protectRecentUserTurns: 2,
      agedThresholdChars: 1200,
      agedHeadChars: 400,
      agedTailChars: 300,
    })

    // Append one new turn so 1 newly-aged error and 1 newly-superseded search cross the boundary over 2,000+ turns,
    // then verify O(N) single-pass planning + incremental commit stays well under 25ms.
    appendTurn(session, 2001, [{
      call: 'grep-2001',
      toolName: 'grep',
      assistantArgs: JSON.stringify({ pattern: 'sym0', path: 'src' }),
      content: [{ type: 'text', text: grepPayload }],
    }])
    appendTurn(session, 2002, [{
      call: 'err-res-2002',
      toolName: 'bash',
      assistantArgs: JSON.stringify({ command: 'pnpm exec vitest run packages/p0/a.spec.ts' }),
      isError: true,
      content: [{ type: 'text', text: errPayload }],
    }])
    appendTurn(session, 2003, [{
      call: 'pass-2003',
      toolName: 'bash',
      assistantArgs: JSON.stringify({ command: 'pnpm exec vitest run packages/p0/a.spec.ts' }),
      isError: false,
      content: [{ type: 'text', text: 'PASS' }],
    }])
    appendTurn(session, 2004, [{
      call: 'edit-2004',
      toolName: 'edit_file',
      assistantArgs: JSON.stringify({ path: 'src/f-0.ts' }),
      content: [{ type: 'text', text: 'Updated' }],
    }])

    const searchPassStart = performance.now()
    const searchPassRes = await pruner.foldSupersededSearches(session, { protectRecentUserTurns: 2 })
    const searchPassMs = performance.now() - searchPassStart

    const agedPassStart = performance.now()
    const agedPassRes = pruner.pruneAgedToolResults(session, {
      protectRecentUserTurns: 2,
      agedThresholdChars: 1200,
      agedHeadChars: 400,
      agedTailChars: 300,
    })
    const agedPassMs = performance.now() - agedPassStart

    expect(estimate.byPass.agedMaskChars).toBeGreaterThan(0)
    expect(estimate.byPass.searchChars).toBeGreaterThan(0)
    expect(searchRes.pruned.length).toBe(250)
    expect(agedRes.pruned.length).toBe(500)
    expect(searchPassRes.pruned.length).toBe(1)
    expect(agedPassRes.pruned.length).toBe(1)
    expect(estimateMs).toBeLessThan(100)
    expect(searchPassMs).toBeLessThan(25)
    expect(agedPassMs).toBeLessThan(25)
  })
})

describe('Structure-aware JSON/line pruning and single-pass Layer-1 optimization', () => {
  it('outputs 100% valid JSON within budget for oversized JSON objects and arrays while preserving priority keys and spill locators', () => {
    const { pruner } = createPruner({ thresholdChars: 600, headChars: 240, tailChars: 140 })

    const bigObject = {
      status: 'error',
      error: 'Build exited with status 1',
      path: 'packages/core/kernel.ts',
      summary: 'A'.repeat(240),
      notice: 'Full tool output saved at: /tmp/avenlo-spill/build-out.log',
      items: Array.from({ length: 40 }, (_, i) => ({ id: i, payload: 'X'.repeat(60) })),
      ...Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`extra_${i}`, `val_${'Y'.repeat(40)}`])),
    }
    const prunedObj = pruner.pruneContent([{ type: 'text', text: JSON.stringify(bigObject, null, 2) }])
    expect(prunedObj).not.toBeNull()
    const objText = prunedObj!.map(b => (b.type === 'text' ? b.text : '')).join('')
    expect(codePointLength(objText)).toBeLessThanOrEqual(600)
    const parsedObj = JSON.parse(objText) as Record<string, unknown>
    expect(parsedObj['status']).toBe('error')
    expect(parsedObj['error']).toBe('Build exited with status 1')
    expect(parsedObj['path']).toBe('packages/core/kernel.ts')
    expect(JSON.stringify(parsedObj)).toContain('/tmp/avenlo-spill/build-out.log')

    const bigArray = Array.from({ length: 120 }, (_, i) => ({
      index: i,
      status: i === 119 ? 'failed' : 'ok',
      msg: `line-${i}-${'Z'.repeat(30)}`,
    }))
    const prunedArr = pruner.pruneContent([{ type: 'text', text: JSON.stringify(bigArray) }])
    expect(prunedArr).not.toBeNull()
    const arrText = prunedArr!.map(b => (b.type === 'text' ? b.text : '')).join('')
    expect(codePointLength(arrText)).toBeLessThanOrEqual(600)
    expect(arrText).not.toContain('\uFFFD')
    const parsedArr: unknown = JSON.parse(arrText)
    expect(typeof parsedArr).toBe('object')
    expect(parsedArr).not.toBeNull()
  })

  it('aligns multiline code/log pruning at newline boundaries without tearing lines or UTF-16 surrogate pairs', () => {
    const { pruner } = createPruner({ thresholdChars: 220, headChars: 80, tailChars: 70 })
    const lines = [
      '001: import { Context } from "@deepseek-ai/cordis" 😀',
      '002: export function computeKernelBudget() {',
      ...Array.from({ length: 30 }, (_, i) => `0${String(i + 3).padStart(2, '0')}: const item_${i} = "${'😀'.repeat(8)}"`),
      '033:   return { ok: true }',
      '034: }',
    ]
    const inputText = lines.join('\n')
    const pruned = pruner.pruneContent([{ type: 'text', text: inputText }])
    expect(pruned).not.toBeNull()
    const out = pruned!.map(b => (b.type === 'text' ? b.text : '')).join('')
    expect(codePointLength(out)).toBeLessThanOrEqual(220)
    expect(out).not.toContain('\uFFFD')
    expect(out).toContain(PRUNE_MARKER)

    const [headPart, tailPart] = out.split(PRUNE_MARKER)
    expect(headPart).toBeDefined()
    expect(tailPart).toBeDefined()
    for (const keptLine of [...headPart!.split('\n'), ...tailPart!.split('\n')]) {
      expect(lines).toContain(keptLine)
    }
  })

  it('reuses cached Layer-1 surface snapshot and SHA-256 digests without rescanning unchanged nodes', async () => {
    const { pruner } = createPruner({ thresholdChars: 400, headChars: 120, tailChars: 80 })
    const session = Session.create(SessionId('single-pass-layer1-cache'))
    const payload = 'R'.repeat(600)
    appendTurn(session, 1, [
      { call: 'dup-1', toolName: 'read_file', assistantArgs: '{"path":"a.ts"}', content: [{ type: 'text', text: payload }] },
      { call: 'dup-2', toolName: 'read_file', assistantArgs: '{"path":"a.ts"}', content: [{ type: 'text', text: payload }] },
      { call: 'grep-1', toolName: 'grep', assistantArgs: '{"pattern":"fn","path":"src"}', content: [{ type: 'text', text: `src/a.ts\n1: ${'G'.repeat(500)}` }] },
    ])
    appendTurn(session, 2, [
      { call: 'grep-2', toolName: 'grep', assistantArgs: '{"pattern":"fn","path":"src"}', content: [{ type: 'text', text: `src/a.ts\n2: ${'H'.repeat(500)}` }] },
    ])
    appendTurn(session, 3, [])
    appendTurn(session, 4, [])

    const eventAtSpy = vi.spyOn(session, 'eventAt')
    onTestFinished(() => { eventAtSpy.mockRestore() })

    const firstEstimate = pruner.estimateLayer1Savings(session)
    const callsAfterFirst = eventAtSpy.mock.calls.length
    expect(callsAfterFirst).toBeGreaterThan(0)
    expect(firstEstimate.totalCharsSaved).toBeGreaterThan(0)

    const secondEstimate = pruner.estimateLayer1Savings(session)
    expect(secondEstimate).toEqual(firstEstimate)
    expect(eventAtSpy.mock.calls.length).toBe(callsAfterFirst)

    const dedupRes = pruner.deduplicateRepeatedToolResults(session)
    const searchRes = await pruner.foldSupersededSearches(session, { protectRecentUserTurns: 1 })
    expect(dedupRes.pruned).toHaveLength(1)
    expect(searchRes.pruned).toHaveLength(1)
    const thirdEstimate = pruner.estimateLayer1Savings(session)
    expect(thirdEstimate.totalCharsSaved).toBeLessThan(firstEstimate.totalCharsSaved)
  })
})
