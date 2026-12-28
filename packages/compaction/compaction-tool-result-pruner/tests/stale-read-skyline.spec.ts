/**
 * Verification suite for exact single-witness interval skyline in `planStaleReadReplacements`
 * and parser hot-path parity in `tool-parsers.ts`.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { codePointLength, PRUNE_MARKER, resolveStaleReadPruneOptions } from '@deepseek-ai/dsh-compaction-tool-result-pruner/src/config.ts'
import { BlockStatsTracker } from '@deepseek-ai/dsh-compaction-tool-result-pruner/src/json-prune.ts'
import {
  getOrBuildLayer1Snapshot,
  planStaleReadReplacements,
  SingleWitnessIntervalSkyline,
  type CachedSurfaceLayer1Snapshot,
  type PlannedTextReplacement,
} from '@deepseek-ai/dsh-compaction-tool-result-pruner/src/layer1-planners.ts'
import { formatStaleReadNotice, type LineRange } from '@deepseek-ai/dsh-compaction-tool-result-pruner/src/notices.ts'
import {
  canonicalJsonString,
  canonicalSearchArgsKey,
  classifyFileTool,
  extractFilePath,
  extractKbReadLineRange,
  extractKbReadMetadata,
  extractReadLineRange,
  PARTIAL_GRAPH_READ_RE,
  resolveProtectedTurnBoundaryFromIndices,
  trimNonEmptyString,
  tryParsePlainRecord,
  type SessionToolCallIndex,
} from '@deepseek-ai/dsh-compaction-tool-result-pruner/src/tool-parsers.ts'
import type { StaleReadPruneOptions } from '@deepseek-ai/dsh-compaction-tool-result-pruner/src/types.ts'
import { createMessage, createToolResultMessage, createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId, SessionSeq, ToolResultMessage } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'

const activeContexts: Context[] = []

afterEach(async () => {
  while (activeContexts.length > 0) {
    await activeContexts.pop()?.fiber.dispose()
  }
})

function createPrng(seed: number): () => number {
  let state = seed >>> 0
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1))
}

async function createTestSession(id: string): Promise<Session> {
  const ctx = new Context()
  activeContexts.push(ctx)
  new MemorySessionDataService(ctx)
  new SessionProjectionRegistry(ctx)
  return createUnpublishedSession(ctx, { id: brandString<SessionId>(id) })
}

function appendUserTurn(session: Session, text: string): void {
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
}

function appendToolExchange(
  session: Session,
  turn: number,
  step: number,
  toolName: string,
  callIdStr: string,
  args: Record<string, unknown>,
  text: string,
): SessionSeq {
  const callId = brandString<ToolCallId>(callIdStr)
  const serializedArgs = JSON.stringify(args)
  session.append('assistant/message', {
    turn,
    step,
    stream: [],
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'tool-call', id: callId, name: toolName, arguments: serializedArgs }],
      source: { kind: 'model', provider: 'mock', model: 'mock' },
    }),
  }, { surfaceOp: 'append' })
  session.append('tool/call', { turn, step, callId, name: toolName, arguments: serializedArgs })
  const resEvent = session.append('tool/result', {
    turn,
    step,
    message: createToolResultMessage({
      callId,
      content: [{ type: 'text', text }],
      isError: false,
    }),
  }, { surfaceOp: 'append' })
  return resEvent.seq
}

function buildSnapshot(session: Session): CachedSurfaceLayer1Snapshot {
  const surfaceSnapshotCache = new WeakMap<Session, CachedSurfaceLayer1Snapshot>()
  const toolCallIndexCache = new WeakMap<Session, SessionToolCallIndex>()
  const statsTracker = new BlockStatsTracker()
  return getOrBuildLayer1Snapshot({
    session,
    surfaceSnapshotCache,
    toolCallIndexCache,
    statsTracker,
  })
}

/**
 * Independent O(R^2) brute-force reference oracle implementing the exact original
 * stale-read semantics for differential verification against the skyline planner.
 */
function bruteForcePlanStaleReadOracle(
  snapshot: CachedSurfaceLayer1Snapshot,
  options: StaleReadPruneOptions = {},
  excludedSeqs?: ReadonlySet<SessionSeq>,
): PlannedTextReplacement[] {
  interface OracleRead {
    readonly surfaceIdx: number
    readonly seq: SessionSeq
    readonly event: SessionEvent<'tool/result'>
    readonly original: ToolResultMessage
    readonly displayPath: string
    readonly normalizedPath: string
    readonly charsBefore: number
    readonly range: LineRange | undefined
    readonly isIntactWitness: boolean
    readonly isKbRead: boolean
    readonly kbLibraryId: string | undefined
    readonly contentOffset: number
    readonly isPaginated: boolean
  }

  const resolved = resolveStaleReadPruneOptions(options)
  const readsByBucket = new Map<string, OracleRead[]>()
  const rawMutations: { readonly surfaceIdx: number; readonly normalizedPath: string }[] = []

  for (const rec of snapshot.toolResults) {
    if (rec.isError || rec.derived?.role !== 'tool') continue
    if (!rec.stats.hasOnlyText) continue
    const toolCall = rec.toolCall
    if (toolCall === undefined || toolCall.name.length === 0) continue

    const fileKind = classifyFileTool(toolCall.name, toolCall.args)
    if (fileKind === 'other') continue
    const isRead = fileKind === 'read'
    const concatenated = rec.stats.concatenated
    if (isRead && (rec.stats.isOmission || excludedSeqs?.has(rec.seq) === true)) {
      continue
    }

    const isKbRead = toolCall.name === 'avenlo_kb_read'
    const parsedJson = isKbRead ? tryParsePlainRecord(concatenated) : undefined
    const pathInfo = extractFilePath(rec.event.data.meta, concatenated, toolCall.args, parsedJson)
    const kbDocFallback = isKbRead ? trimNonEmptyString(toolCall.args['document_id']) : undefined
    if (pathInfo === undefined && kbDocFallback === undefined) continue

    const displayPath = pathInfo?.displayPath ?? kbDocFallback ?? ''
    const normalizedPath = pathInfo?.normalizedPath ?? kbDocFallback ?? ''

    if (fileKind === 'mutation') {
      rawMutations.push({ surfaceIdx: rec.surfaceIdx, normalizedPath })
      continue
    }

    let bucketKey = normalizedPath
    let kbLibraryId: string | undefined
    let contentOffset = 0
    let isPaginated = false
    let isPartialOrStaleKbRead = false
    let range: LineRange | undefined

    if (isKbRead) {
      const kbMeta = extractKbReadMetadata(toolCall.args, concatenated, parsedJson, normalizedPath)
      bucketKey = kbMeta.resourceKey
      kbLibraryId = kbMeta.libraryId
      contentOffset = kbMeta.contentOffset
      isPaginated = kbMeta.isPaginated
      isPartialOrStaleKbRead = kbMeta.isStaleOrTruncated
      range = extractKbReadLineRange(toolCall.args, parsedJson, concatenated)
    } else {
      range = extractReadLineRange(rec.event.data.meta, concatenated, toolCall.args)
    }

    const isPartialGraphSummary = toolCall.name === 'avenlo_graph_read' && PARTIAL_GRAPH_READ_RE.test(concatenated)
    const isIntactWitness = !concatenated.includes(PRUNE_MARKER) && !isPartialGraphSummary && !isPartialOrStaleKbRead
    const entry: OracleRead = {
      surfaceIdx: rec.surfaceIdx,
      seq: rec.seq,
      event: rec.event,
      original: rec.derived,
      displayPath,
      normalizedPath,
      charsBefore: rec.stats.chars,
      range,
      isIntactWitness,
      isKbRead,
      kbLibraryId,
      contentOffset,
      isPaginated,
    }
    const bucket = readsByBucket.get(bucketKey)
    if (bucket === undefined) {
      readsByBucket.set(bucketKey, [entry])
    } else {
      bucket.push(entry)
    }
  }

  const protectedFromIdx = resolveProtectedTurnBoundaryFromIndices(
    snapshot.surfaceNodes.length,
    resolved.protectRecentUserTurns,
    snapshot.userTurnStartIndices,
    snapshot.fallbackTurnStartIndices,
  )
  const latestProtectedMutationIdxByPath = new Map<string, number>()
  for (const mut of rawMutations) {
    if (mut.surfaceIdx < protectedFromIdx) {
      latestProtectedMutationIdxByPath.set(mut.normalizedPath, mut.surfaceIdx)
    }
  }

  const replacements: PlannedTextReplacement[] = []
  for (const reads of readsByBucket.values()) {
    for (let i = 0; i < reads.length; i += 1) {
      const read = reads[i]
      if (read === undefined || read.charsBefore < resolved.minStaleReadChars) continue

      let supersededByCoveringRead = false
      if (read.range !== undefined) {
        for (let j = i + 1; j < reads.length; j += 1) {
          const later = reads[j]
          if (later === undefined) continue
          if (
            later.isIntactWitness
            && later.range !== undefined
            && later.range.start <= read.range.start
            && later.range.end >= read.range.end
            && (
              !read.isKbRead
              || later.contentOffset === read.contentOffset
              || (later.contentOffset === 0 && !later.isPaginated)
            )
          ) {
            supersededByCoveringRead = true
            break
          }
        }
      }

      if (supersededByCoveringRead) {
        const noticeText = formatStaleReadNotice(read.displayPath, read.charsBefore, 'superseded', read.range)
        const charsAfter = codePointLength(noticeText)
        if (charsAfter < read.charsBefore) {
          replacements.push({
            surfaceIdx: read.surfaceIdx,
            seq: read.seq,
            event: read.event,
            original: read.original,
            charsBefore: read.charsBefore,
            noticeText,
            charsAfter,
          })
        }
        continue
      }

      const canMatchWorkspaceMutation = !read.isKbRead || read.kbLibraryId === undefined
      const latestEligibleMutationIdx = canMatchWorkspaceMutation
        ? latestProtectedMutationIdxByPath.get(read.normalizedPath)
        : undefined
      if (latestEligibleMutationIdx !== undefined && latestEligibleMutationIdx > read.surfaceIdx) {
        const noticeText = formatStaleReadNotice(read.displayPath, read.charsBefore, 'modified', read.range)
        const charsAfter = codePointLength(noticeText)
        if (charsAfter < read.charsBefore) {
          replacements.push({
            surfaceIdx: read.surfaceIdx,
            seq: read.seq,
            event: read.event,
            original: read.original,
            charsBefore: read.charsBefore,
            noticeText,
            charsAfter,
          })
        }
      }
    }
  }

  replacements.sort((a, b) => a.surfaceIdx - b.surfaceIdx)
  return replacements
}

function summarizeReplacements(list: readonly PlannedTextReplacement[]) {
  return list.map(item => ({
    surfaceIdx: item.surfaceIdx,
    seq: item.seq,
    charsBefore: item.charsBefore,
    noticeText: item.noticeText,
    charsAfter: item.charsAfter,
  }))
}

describe('SingleWitnessIntervalSkyline & planStaleReadReplacements', () => {
  it('never falsely folds [20..80] under disjoint [1..10] + [90..100] or union-only overlapping reads', async () => {
    const skyline = new SingleWitnessIntervalSkyline()
    skyline.insert(1, 10)
    skyline.insert(90, 100)
    expect(skyline.size).toBe(2)
    expect(skyline.covers(20, 80)).toBe(false)
    expect(skyline.covers(5, 95)).toBe(false)
    expect(skyline.covers(1, 10)).toBe(true)
    expect(skyline.covers(2, 9)).toBe(true)
    expect(skyline.covers(90, 100)).toBe(true)
    expect(skyline.covers(91, 99)).toBe(true)

    // Overlapping intervals whose union covers [10..90] must still NOT cover [10..90] as a single witness.
    skyline.reset()
    skyline.insert(1, 60)
    skyline.insert(40, 100)
    expect(skyline.covers(10, 90)).toBe(false)
    expect(skyline.covers(1, 60)).toBe(true)
    expect(skyline.covers(40, 100)).toBe(true)

    // Open-ended [50..Infinity] + bounded [10..60] must NOT falsely cover [10..70].
    skyline.reset()
    skyline.insert(50, Number.POSITIVE_INFINITY)
    skyline.insert(10, 60)
    expect(skyline.covers(10, 70)).toBe(false)
    expect(skyline.covers(10, 60)).toBe(true)
    expect(skyline.covers(50, 70)).toBe(true)
    expect(skyline.covers(50, Number.POSITIVE_INFINITY)).toBe(true)
    expect(skyline.covers(49, Number.POSITIVE_INFINITY)).toBe(false)

    // Dominance collapsing: wide witness removes all dominated entries; full-file clears finite skyline.
    skyline.reset()
    skyline.insert(20, 30)
    skyline.insert(40, 50)
    skyline.insert(60, 70)
    expect(skyline.size).toBe(3)
    skyline.insert(10, 80)
    expect(skyline.size).toBe(1)
    skyline.insert(1, Number.POSITIVE_INFINITY)
    expect(skyline.size).toBe(0)
    expect(skyline.minUnboundedStart).toBe(1)
    expect(skyline.covers(1, Number.POSITIVE_INFINITY)).toBe(true)

    // End-to-end check via planStaleReadReplacements: older [20..80] followed by [1..10] and [90..100].
    const session = await createTestSession('disjoint-non-cover')
    appendUserTurn(session, 'Inspect file segments')
    const body = 'const line = 1;\n'.repeat(60)
    appendToolExchange(session, 1, 1, 'read_file', 'r-mid', { path: 'src/a.ts', start_line: 20, end_line: 80 }, body)
    appendToolExchange(session, 1, 2, 'read_file', 'r-head', { path: 'src/a.ts', start_line: 1, end_line: 10 }, body)
    appendToolExchange(session, 1, 3, 'read_file', 'r-tail', { path: 'src/a.ts', start_line: 90, end_line: 100 }, body)
    const snapshot = buildSnapshot(session)
    const planned = planStaleReadReplacements(snapshot, { minStaleReadChars: 200, protectRecentUserTurns: 0 })
    expect(planned).toEqual([])
  })

  it('matches the brute-force O(R^2) reference oracle 100% across 50 randomized multi-file + KB histories', async () => {
    const filePaths = ['src/alpha.ts', 'src/beta.ts', 'src/gamma.ts', 'packages/core/delta.ts']
    const kbDocs = ['doc-1', 'doc-2']

    for (let trial = 0; trial < 50; trial += 1) {
      const rng = createPrng(0x51a1e000 + trial * 7919)
      const session = await createTestSession(`skyline-oracle-${String(trial)}`)
      const excludedSeqs = new Set<SessionSeq>()
      const turnCount = randInt(rng, 2, 4)
      let step = 0

      for (let turn = 1; turn <= turnCount; turn += 1) {
        appendUserTurn(session, `Turn ${String(turn)}`)
        const opsInTurn = randInt(rng, 6, 14)

        for (let op = 0; op < opsInTurn; op += 1) {
          step += 1
          const roll = rng()
          const callIdStr = `t${String(trial)}_s${String(step)}`

          if (roll < 0.14) {
            // File mutation
            const path = filePaths[randInt(rng, 0, filePaths.length - 1)] ?? 'src/alpha.ts'
            const toolName = rng() < 0.5 ? 'edit_file' : 'write_file'
            appendToolExchange(session, turn, step, toolName, callIdStr, { path }, `Updated ${path}`)
            continue
          }

          if (roll < 0.34) {
            // KB read with varied content_offset, pagination, staleness, and library_id
            const docId = kbDocs[randInt(rng, 0, kbDocs.length - 1)] ?? 'doc-1'
            const libraryId = rng() < 0.5 ? 'lib-main' : undefined
            let contentOffset = 0
            if (rng() >= 0.55) {
              contentOffset = rng() < 0.5 ? 200 : 400
            }
            const isPaginated = rng() < 0.35
            const isStale = rng() < 0.15
            const isFullRange = rng() < 0.25
            const startLine = isFullRange ? undefined : randInt(rng, 1, 60)
            let endLine: number | undefined
            if (startLine !== undefined && rng() >= 0.15) {
              endLine = startLine + randInt(rng, 5, 80)
            }
            const payloadObj: Record<string, unknown> = {
              path: `kb/${docId}.md`,
              ...(libraryId === undefined ? {} : { libraryId }),
              ...(isPaginated ? { nextOffsetChars: contentOffset + 500 } : {}),
              ...(isStale ? { stale: true } : {}),
              body: `kb-${docId}-content `.repeat(rng() < 0.2 ? 6 : 45),
            }
            const args: Record<string, unknown> = {
              document_id: docId,
              content_offset: contentOffset,
              ...(libraryId === undefined ? {} : { library_id: libraryId }),
              ...(startLine === undefined ? {} : { start_line: startLine }),
              ...(endLine === undefined ? {} : { end_line: endLine }),
            }
            const seq = appendToolExchange(session, turn, step, 'avenlo_kb_read', callIdStr, args, JSON.stringify(payloadObj))
            if (rng() < 0.08) excludedSeqs.add(seq)
            continue
          }

          // Standard file read (full-file, open-ended, bounded, small witness, or pruned)
          const path = filePaths[randInt(rng, 0, filePaths.length - 1)] ?? 'src/alpha.ts'
          const mode = rng()
          const args: Record<string, unknown> = { path }
          if (mode < 0.12) {
            // Full-file read (no offset/limit)
          } else if (mode < 0.22) {
            // Open-ended read from offset
            args['offset'] = randInt(rng, 1, 100)
          } else {
            const start = randInt(rng, 1, 120)
            const span = randInt(rng, 5, 90)
            if (rng() < 0.5) {
              args['offset'] = start
              args['limit'] = span
            } else {
              args['start_line'] = start
              args['end_line'] = start + span - 1
            }
          }

          const isSmall = rng() < 0.18
          const isPruned = rng() < 0.1
          const baseBody = `// ${path} sample line content\n`.repeat(isSmall ? 3 : 28)
          const text = isPruned ? `${baseBody.slice(0, 120)}${PRUNE_MARKER}${baseBody.slice(-120)}` : baseBody
          const seq = appendToolExchange(session, turn, step, 'read_file', callIdStr, args, text)
          if (rng() < 0.08) excludedSeqs.add(seq)
        }
      }

      const snapshot = buildSnapshot(session)
      const options: StaleReadPruneOptions = {
        minStaleReadChars: randInt(rng, 180, 450),
        protectRecentUserTurns: randInt(rng, 0, 2),
      }
      const actual = planStaleReadReplacements(snapshot, options, excludedSeqs)
      const expected = bruteForcePlanStaleReadOracle(snapshot, options, excludedSeqs)
      expect(summarizeReplacements(actual)).toEqual(summarizeReplacements(expected))
    }
  })

  it('folds 400 overlapping reads across 4 files accurately and fast, and folds 0 for 400 disjoint reads', async () => {
    const overlapSession = await createTestSession('skyline-400-overlap')
    appendUserTurn(overlapSession, 'Inspect hot modules')
    for (let r = 0; r < 400; r += 1) {
      const fileIdx = r % 4
      const seqInFile = Math.floor(r / 4)
      const startLine = seqInFile === 99 ? 1 : (seqInFile % 20) * 10 + 1
      const lineLimit = seqInFile === 99 ? 400 : 40
      const path = `packages/avenlo/hot/file-${String(fileIdx)}.ts`
      const text = `// file-${String(fileIdx)} lines ${String(startLine)}..${String(startLine + lineLimit)}\n`.repeat(16)
      appendToolExchange(overlapSession, 1, r + 1, 'read_file', `ov_${String(r)}`, {
        path,
        offset: startLine,
        limit: lineLimit,
      }, text)
    }
    appendUserTurn(overlapSession, 'Next step')
    const overlapSnapshot = buildSnapshot(overlapSession)
    const overlapOptions: StaleReadPruneOptions = { minStaleReadChars: 200, protectRecentUserTurns: 1 }

    const t0 = performance.now()
    const planned = planStaleReadReplacements(overlapSnapshot, overlapOptions)
    const elapsedMs = performance.now() - t0
    const expected = bruteForcePlanStaleReadOracle(overlapSnapshot, overlapOptions)

    expect(planned.length).toBe(396)
    expect(summarizeReplacements(planned)).toEqual(summarizeReplacements(expected))
    expect(elapsedMs).toBeLessThan(200)

    // 400 strictly disjoint sequential reads across 4 files -> 0 superseded
    const disjointSession = await createTestSession('skyline-400-disjoint')
    appendUserTurn(disjointSession, 'Read chunks sequentially')
    for (let r = 0; r < 400; r += 1) {
      const fileIdx = r % 4
      const seqInFile = Math.floor(r / 4)
      const startLine = seqInFile * 25 + 1
      const path = `packages/avenlo/seq/file-${String(fileIdx)}.ts`
      const text = `// chunk ${String(seqInFile)} line payload for file-${String(fileIdx)}\n`.repeat(14)
      appendToolExchange(disjointSession, 1, r + 1, 'read_file', `dj_${String(r)}`, {
        path,
        offset: startLine,
        limit: 25,
      }, text)
    }
    const disjointSnapshot = buildSnapshot(disjointSession)
    expect(planStaleReadReplacements(disjointSnapshot, { minStaleReadChars: 200, protectRecentUserTurns: 0 })).toEqual([])
  })

  it('preserves exact parser parity for canonicalSearchArgsKey, extractFilePath, and extractReadLineRange', () => {
    const grepKey = canonicalSearchArgsKey('grep', { pattern: 'foo', path: './src//mod.ts', case_insensitive: true })
    expect(grepKey).toBe(canonicalJsonString({
      toolName: 'grep',
      pattern: 'foo',
      path: 'src/mod.ts',
      include: '',
      output_mode: 'content',
      case_insensitive: true,
      case_sensitive: false,
      fixed_strings: false,
      multiline: false,
      context_lines: 0,
      max_results: 0,
    }))
    expect(canonicalSearchArgsKey('glob', { pattern: '*.ts', path: 'src/' })).toBe(
      canonicalJsonString({ toolName: 'glob', pattern: '*.ts', path: 'src' }),
    )
    expect(canonicalSearchArgsKey('avenlo_kb_search', { query: 'skyline', top_k: 10 })).toBe(
      canonicalJsonString({ toolName: 'avenlo_kb_search', query: 'skyline', path_prefix: '', library_id: '', top_k: 10 }),
    )
    expect(canonicalSearchArgsKey('avenlo_kb_outline', { path: 'kb/a.md', library_id: 'lib1' })).toBe(
      canonicalJsonString({ toolName: 'avenlo_kb_outline', path: 'kb/a.md', library_id: 'lib1' }),
    )
    expect(canonicalSearchArgsKey('avenlo_memory_search', { query: 'k', domain: 'd', cross_workspace: true })).toBe(
      canonicalJsonString({
        toolName: 'avenlo_memory_search',
        query: 'k',
        category: '',
        domain: 'd',
        topic: '',
        cross_workspace: true,
        limit: 5,
      }),
    )

    // Path extraction precedence: meta -> <path> tag -> args -> JSON
    expect(extractFilePath(undefined, '  <path>src/tagged.ts</path>\ncontent', { path: 'src/arg.ts' })).toEqual({
      displayPath: 'src/tagged.ts',
      normalizedPath: 'src/tagged.ts',
    })
    expect(extractFilePath({ path: 'src/meta.ts' }, '<path>src/tagged.ts</path>', { path: 'src/arg.ts' })).toEqual({
      displayPath: 'src/meta.ts',
      normalizedPath: 'src/meta.ts',
    })

    // Footer & truncation detection parity (including </content> suffix and Unicode trailing whitespace)
    expect(extractReadLineRange(undefined, 'line 1\n(Showing lines 10-25 of 100.)\n</content>\u00a0 ', {})).toEqual({
      start: 10,
      end: 25,
    })
    expect(extractReadLineRange(undefined, 'line 1\n(End of file - total 42 lines)\n', { offset: 5 })).toEqual({
      start: 5,
      end: 42,
    })
    expect(extractReadLineRange(undefined, 'line 1\noutput capped at limit\n</content>  ', { offset: 1, limit: 50 }))
      .toBeUndefined()

    // Preserve own `__proto__` keys during canonical JSON serialization.
    expect(canonicalJsonString(JSON.parse('{"__proto__":{"a":1},"b":2}'))).toBe('{"__proto__":{"a":1},"b":2}')
    expect(canonicalJsonString(JSON.parse('{"b":2,"__proto__":{"z":2,"a":1}}'))).toBe(
      '{"__proto__":{"a":1,"z":2},"b":2}',
    )
  })

  it('enforces descending skyline invariants across equal starts, unbounded pruning, 400 sequential reads, and 50 trials', async () => {
    const skyline = new SingleWitnessIntervalSkyline()

    // Equal starts: dominated duplicate ignored, wider replaces in-place, wider covering earlier start collapses both.
    skyline.insert(90, 100)
    skyline.insert(50, 60)
    skyline.insert(10, 20)
    expect(skyline.size).toBe(3)
    skyline.insert(50, 55)
    expect(skyline.size).toBe(3)
    expect(skyline.covers(50, 60)).toBe(true)
    skyline.insert(50, 75)
    expect(skyline.size).toBe(3)
    expect(skyline.covers(50, 75)).toBe(true)
    skyline.insert(50, 100)
    expect(skyline.size).toBe(2)
    expect(skyline.covers(90, 100)).toBe(true)
    expect(skyline.covers(50, 100)).toBe(true)
    expect(skyline.covers(10, 20)).toBe(true)
    expect(skyline.covers(10, 21)).toBe(false)

    // Partial unbounded pruning removes leading entries with start >= unboundedStart while keeping smaller starts.
    skyline.reset()
    skyline.insert(90, 100)
    skyline.insert(50, 60)
    skyline.insert(10, 20)
    skyline.insert(50, Number.POSITIVE_INFINITY)
    expect(skyline.minUnboundedStart).toBe(50)
    expect(skyline.size).toBe(1)
    expect(skyline.covers(50, Number.POSITIVE_INFINITY)).toBe(true)
    expect(skyline.covers(49, Number.POSITIVE_INFINITY)).toBe(false)
    expect(skyline.covers(10, 20)).toBe(true)
    expect(skyline.covers(10, 25)).toBe(false)

    // 400 top-to-bottom disjoint reads [1..40], [41..80], ... scanned newest-to-oldest (O(1) push path).
    skyline.reset()
    for (let i = 399; i >= 0; i -= 1) {
      skyline.insert(i * 40 + 1, (i + 1) * 40)
    }
    expect(skyline.size).toBe(400)
    for (let i = 0; i < 400; i += 1) {
      expect(skyline.covers(i * 40 + 1, (i + 1) * 40)).toBe(true)
      expect(skyline.covers(i * 40 + 5, (i + 1) * 40 - 5)).toBe(true)
      expect(skyline.covers(i * 40 + 10, (i + 1) * 40 + 10)).toBe(false)
    }

    // End-to-end 400 sequential top-to-bottom disjoint [1..40], [41..80], ... reads in a single file.
    const seqSession = await createTestSession('skyline-400-top-to-bottom')
    appendUserTurn(seqSession, 'Read single file sequentially')
    for (let i = 0; i < 400; i += 1) {
      const start = i * 40 + 1
      const end = (i + 1) * 40
      const text = `// chunk ${String(i)} lines ${String(start)}..${String(end)}\n`.repeat(14)
      appendToolExchange(seqSession, 1, i + 1, 'read_file', `seq_${String(i)}`, {
        path: 'packages/avenlo/seq/single.ts',
        start_line: start,
        end_line: end,
      }, text)
    }
    const seqSnapshot = buildSnapshot(seqSession)
    expect(planStaleReadReplacements(seqSnapshot, { minStaleReadChars: 200, protectRecentUserTurns: 0 })).toEqual([])

    // 50 randomized direct skyline oracle trials covering bounded, equal-start, and unbounded inserts.
    for (let trial = 0; trial < 50; trial += 1) {
      const rng = createPrng(0x7091e000 + trial * 6151)
      const direct = new SingleWitnessIntervalSkyline()
      const witnesses: { readonly start: number; readonly end: number }[] = []

      for (let step = 0; step < 60; step += 1) {
        const qStart = randInt(rng, 1, 120)
        const qEnd = rng() < 0.12 ? Number.POSITIVE_INFINITY : qStart + randInt(rng, 0, 80)
        const expectedCover = witnesses.some(w => w.start <= qStart && w.end >= qEnd)
        expect(direct.covers(qStart, qEnd)).toBe(expectedCover)

        const wStart = randInt(rng, 1, 120)
        const wEnd = rng() < 0.08 ? Number.POSITIVE_INFINITY : wStart + randInt(rng, 0, 80)
        direct.insert(wStart, wEnd)
        witnesses.push({ start: wStart, end: wEnd })
      }
    }
  })
})
