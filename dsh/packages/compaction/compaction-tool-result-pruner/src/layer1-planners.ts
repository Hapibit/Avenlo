/** Layer-1 surface snapshot caching and deterministic replacement planners. */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionSeq, ToolResultMessage } from '@deepseek-ai/dsh-session'
import {
  codePointLength,
  DEFAULT_PROTECTED_AGED_TOOL_NAMES,
  isNoSpillToolName,
  isProtectedToolName,
  PRUNE_MARKER,
  resolveAgedPruneOptions,
  resolveDuplicatePruneOptions,
  resolveFoldSupersededSearchesOptions,
  resolveStaleReadPruneOptions,
} from './config.ts'
import { SingleWitnessIntervalSkyline } from './interval-skyline.ts'
import { pruneContentWithBudget, type BlockStatsTracker, type CachedBlockStats } from './json-prune.ts'
import {
  formatDuplicateNotice,
  formatSearchFoldNotice,
  formatStaleReadNotice,
  formatSupersededObservationNotice,
  isOmissionNotice,
  type LineRange,
} from './notices.ts'
import type { AutoSpillManager } from './spill.ts'
import {
  canonicalSearchArgsKey,
  classifyFileTool,
  extractErrorScope,
  extractFilePath,
  extractKbReadLineRange,
  extractKbReadMetadata,
  extractObservationTargetKey,
  extractReadLineRange,
  extractSearchMatchedPaths,
  getOrResetToolCallIndex,
  isIntactSearchWitness,
  normalizeFilePath,
  PARTIAL_GRAPH_READ_RE,
  pathBasename,
  pathMatchesTarget,
  populateToolCallIndex,
  resolveProtectedTurnBoundaryFromIndices,
  SEARCH_TOOL_NAMES,
  SUPERSEDED_OBSERVATION_TOOL_NAMES,
  trimNonEmptyString,
  tryParsePlainRecord,
  USER_TURN_SOURCE_KINDS,
  type ErrorScope,
  type ResolvedToolCall,
  type SessionToolCallIndex,
} from './tool-parsers.ts'
import type {
  AgedPruneOptions,
  DuplicatePruneOptions,
  FoldSupersededSearchesOptions,
  ResolvedConfig,
  StaleReadPruneOptions,
} from './types.ts'

/** Cached per-surface-node record captured for Layer-1 planning. */
export interface SnapshotToolResultRecord {
  /** Zero-based index inside `session.surface.nodes`. */
  readonly surfaceIdx: number
  /** Current surface `tool/result` sequence number. */
  seq: SessionSeq
  /** Underlying `tool/result` session event. */
  event: SessionEvent<'tool/result'>
  /** Derived `ToolResultMessage` projection when available. */
  derived: ToolResultMessage | undefined
  /** Whether the tool result represents an error outcome. */
  isError: boolean
  /** Resolved originating tool call when recorded on the session log. */
  readonly toolCall: ResolvedToolCall | undefined
  /** Cached text statistics and omission flag. */
  stats: CachedBlockStats
}

/** Cached surface snapshot avoiding repeated O(N) session log scans between passes. */
export interface CachedSurfaceLayer1Snapshot {
  /** Session log sequence watermark at capture time. */
  logSeq: number
  /** Surface replace generation watermark at capture time. */
  replaceGeneration: number
  /** Surface content generation watermark at capture time. */
  contentGeneration: number
  /** Mutable copy of surface sequence numbers kept synchronized on commits. */
  readonly surfaceNodes: SessionSeq[]
  /** Surface indices where explicit user-initiated turns start. */
  readonly userTurnStartIndices: number[]
  /** Surface indices where model/tool turns start when user messages are absent. */
  readonly fallbackTurnStartIndices: number[]
  /** Ordered tool-result records along the surface. */
  readonly toolResults: SnapshotToolResultRecord[]
  /** Lookup table from `tool/result` sequence number to `toolResults` index. */
  readonly seqToToolResultIdx: Map<SessionSeq, number>
  /** Aggregate Unicode code points across all tool results on the surface. */
  totalToolChars: number
}

/** Candidate tool-result entry queued for direct budget pruning in `pruneSession`. */
export interface SnapshotCandidate {
  /** Zero-based surface index for error-resolution ordering. */
  readonly surfaceIdx: number
  /** Sequence number of the `tool/result` event. */
  readonly seq: SessionSeq
  /** Original `tool/result` event. */
  readonly event: SessionEvent<'tool/result'>
  /** Derived message when already projected in the snapshot. */
  readonly derived?: ToolResultMessage
  /** Whether this tool result is an error outcome. */
  readonly isError: boolean
  /** Resolved tool call metadata when known. */
  readonly toolCall?: ResolvedToolCall
  /** Precomputed Unicode code-point count when available. */
  readonly charsBefore?: number
  /** Concatenated text content for scope matching. */
  readonly concatenated: string
}

/** Planned text-only omission replacement computed by Layer-1 passes. */
export interface PlannedTextReplacement {
  /** Zero-based surface index for stable ordering. */
  readonly surfaceIdx: number
  /** Target `tool/result` sequence number to replace. */
  readonly seq: SessionSeq
  /** Original `tool/result` event. */
  readonly event: SessionEvent<'tool/result'>
  /** Original derived `ToolResultMessage`. */
  readonly original: ToolResultMessage
  /** Character count before replacement. */
  readonly charsBefore: number
  /** Replacement omission notice text. */
  readonly noticeText: string
  /** Character count of `noticeText`. */
  readonly charsAfter: number
}

/** Planned rich-block replacement computed by observation folding or aged masking. */
export interface PlannedBlockReplacement {
  /** Target `tool/result` sequence number to replace. */
  readonly seq: SessionSeq
  /** Original `tool/result` event. */
  readonly event: SessionEvent<'tool/result'>
  /** Original derived `ToolResultMessage`. */
  readonly original: ToolResultMessage
  /** Replacement content blocks preserving non-text items. */
  readonly content: ContentBlock[]
  /** Character count before replacement. */
  readonly charsBefore: number
  /** Character count after replacement. */
  readonly charsAfter: number
  /** Absolute spill file path when offloaded to disk. */
  readonly spillPath?: string
}

interface DuplicateCandidate {
  readonly surfaceIdx: number
  readonly seq: SessionSeq
  readonly event: SessionEvent<'tool/result'>
  readonly original: ToolResultMessage
  readonly toolName: string
  readonly charsBefore: number
}

interface StaleReadEntry {
  readonly surfaceIdx: number
  readonly seq: SessionSeq
  readonly event: SessionEvent<'tool/result'>
  readonly original: ToolResultMessage
  readonly displayPath: string
  readonly normalizedPath: string
  readonly bucketKey: string
  readonly charsBefore: number
  readonly range: LineRange | undefined
  readonly isIntactWitness: boolean
  readonly isKbRead: boolean
  readonly kbLibraryId: string | undefined
  readonly contentOffset: number
  readonly isPaginated: boolean
}

interface StaleReadBucket {
  readonly entries: StaleReadEntry[]
  hasKbRead: boolean
  hasNonKbRead: boolean
}

export { SingleWitnessIntervalSkyline } from './interval-skyline.ts'

const DEFAULT_RETAIN_RECENT_OBSERVATIONS = 2

/**
 * Compute the tail-preserving budget for unresolved error outputs when `thresholdChars >= 1024`.
 * Preserves at least `max(thresholdChars, 3072)` total budget and `max(tailChars * tailMultiplier, 1536)` tail chars
 * so critical stack traces at the end of failing commands survive pruning.
 * @param base - baseline normal pruning budget.
 * @param tailMultiplier - multiplier applied to `base.tailChars` (`3` for aged masking, `1` for session pass).
 * @returns resolved error-preserving pruning budget.
 */
export function buildUnresolvedErrorBudget(
  base: ResolvedConfig,
  tailMultiplier: number,
): ResolvedConfig {
  const markerChars = codePointLength(PRUNE_MARKER)
  if (base.thresholdChars < 1024) {
    return {
      thresholdChars: base.thresholdChars,
      headChars: Math.min(base.headChars, base.tailChars),
      tailChars: Math.max(base.headChars, base.tailChars),
      ...(base.spillDir === undefined ? {} : { spillDir: base.spillDir }),
      ...(base.spillMinChars === undefined ? {} : { spillMinChars: base.spillMinChars }),
      ...(base.protectedToolNames === undefined ? {} : { protectedToolNames: base.protectedToolNames }),
    }
  }
  const thresholdChars = Math.max(base.thresholdChars, 3072)
  const headChars = Math.min(base.headChars, 512)
  const tailChars = Math.min(
    thresholdChars - headChars - markerChars,
    Math.max(base.tailChars * tailMultiplier, 1536),
  )
  return {
    thresholdChars,
    headChars,
    tailChars,
    ...(base.spillDir === undefined ? {} : { spillDir: base.spillDir }),
    ...(base.spillMinChars === undefined ? {} : { spillMinChars: base.spillMinChars }),
    ...(base.protectedToolNames === undefined ? {} : { protectedToolNames: base.protectedToolNames }),
  }
}

/** Lookup helper determining whether an earlier error scope was resolved by a later non-error witness. */
export type ErrorResolutionMatcher = (errIdx: number, scope: ErrorScope) => boolean

/**
 * Build a reusable witness index over non-error tool results occurring after `minErrorIdx`.
 * @param snapshot - current Layer-1 surface snapshot.
 * @param minErrorIdx - smallest surface index among error candidates.
 * @returns predicate checking whether an error at `errIdx` with `scope` was later resolved.
 */
export function buildErrorResolutionMatcher(
  snapshot: CachedSurfaceLayer1Snapshot,
  minErrorIdx: number,
): ErrorResolutionMatcher {
  const maxWitnessIdxByToolAndTarget = new Map<string, number>()
  const maxMutationWitnessIdxByFile = new Map<string, number>()
  const maxRunnerWitnessIdx = new Map<string, number>()
  const maxExactRunnerTargetIdx = new Map<string, number>()
  const shellWitnessesByRunnerAndBasename = new Map<string, { readonly idx: number; readonly targets: readonly string[] }[]>()
  const memoRunnerKeyMaxIdx = new Map<string, number>()

  for (const rec of snapshot.toolResults) {
    if (rec.isError || rec.surfaceIdx <= minErrorIdx) continue
    if (rec.derived?.role !== 'tool' || rec.toolCall === undefined || rec.toolCall.name.length === 0) {
      continue
    }
    const scope = extractErrorScope(rec.toolCall.name, rec.event.data.meta, rec.stats.concatenated, rec.toolCall.args)
    if (scope === undefined) continue

    if (scope.canonicalTarget.length > 0) {
      maxWitnessIdxByToolAndTarget.set(`${scope.toolName}\u0000${scope.canonicalTarget}`, rec.surfaceIdx)
    }
    if (scope.isFileMutation && scope.fileTarget !== undefined) {
      maxMutationWitnessIdxByFile.set(scope.fileTarget, rec.surfaceIdx)
    }
    if (scope.runnerKind !== undefined && scope.checkTargets.length > 0) {
      maxRunnerWitnessIdx.set(scope.runnerKind, rec.surfaceIdx)
      const shellEntry = { idx: rec.surfaceIdx, targets: scope.checkTargets }
      const seenBasenames = new Set<string>()
      for (const target of scope.checkTargets) {
        maxExactRunnerTargetIdx.set(`${scope.runnerKind}\u0000${target}`, rec.surfaceIdx)
        const baseKey = `${scope.runnerKind}\u0000${pathBasename(target)}`
        if (!seenBasenames.has(baseKey)) {
          seenBasenames.add(baseKey)
          const bucket = shellWitnessesByRunnerAndBasename.get(baseKey)
          if (bucket === undefined) {
            shellWitnessesByRunnerAndBasename.set(baseKey, [shellEntry])
          } else {
            bucket.push(shellEntry)
          }
        }
      }
    }
  }

  return (errIdx: number, scope: ErrorScope): boolean => {
    if (scope.canonicalTarget.length > 0) {
      const idx = maxWitnessIdxByToolAndTarget.get(`${scope.toolName}\u0000${scope.canonicalTarget}`)
      if (idx !== undefined && idx > errIdx) return true
    }
    if (scope.isFileMutation && scope.fileTarget !== undefined) {
      const idx = maxMutationWitnessIdxByFile.get(scope.fileTarget)
      if (idx !== undefined && idx > errIdx) return true
    }
    if (scope.runnerKind !== undefined && scope.checkTargets.length > 0) {
      const maxRunnerIdx = maxRunnerWitnessIdx.get(scope.runnerKind)
      if (maxRunnerIdx === undefined || maxRunnerIdx <= errIdx) return false
      if (scope.checkTargets.length === 1) {
        const single = scope.checkTargets[0]
        if (single !== undefined) {
          const exactIdx = maxExactRunnerTargetIdx.get(`${scope.runnerKind}\u0000${single}`)
          if (exactIdx !== undefined && exactIdx > errIdx) return true
        }
      }
      const memoKey = `${scope.runnerKind}\u0000${scope.checkTargets.join('\u0001')}`
      let maxMatchingIdx = memoRunnerKeyMaxIdx.get(memoKey)
      if (maxMatchingIdx === undefined) {
        maxMatchingIdx = -1
        let smallestBucket: readonly { readonly idx: number; readonly targets: readonly string[] }[] | undefined
        for (const target of scope.checkTargets) {
          const bucket = shellWitnessesByRunnerAndBasename.get(`${scope.runnerKind}\u0000${pathBasename(target)}`)
          if (bucket === undefined || bucket.length === 0) {
            smallestBucket = undefined
            break
          }
          if (smallestBucket === undefined || bucket.length < smallestBucket.length) {
            smallestBucket = bucket
          }
        }
        if (smallestBucket !== undefined) {
          for (let i = smallestBucket.length - 1; i >= 0; i -= 1) {
            const witness = smallestBucket[i]
            if (witness === undefined) continue
            if (scope.checkTargets.every(target => witness.targets.some(w => pathMatchesTarget(w, target)))) {
              maxMatchingIdx = witness.idx
              break
            }
          }
        }
        memoRunnerKeyMaxIdx.set(memoKey, maxMatchingIdx)
      }
      if (maxMatchingIdx > errIdx) return true
    }
    return false
  }
}

/**
 * Retrieve an up-to-date {@link CachedSurfaceLayer1Snapshot} for `session` or scan the current surface once.
 * @param params - session, caches, and stats tracker.
 * @returns synchronized Layer-1 surface snapshot.
 */
export function getOrBuildLayer1Snapshot(params: {
  readonly session: Session
  readonly surfaceSnapshotCache: WeakMap<Session, CachedSurfaceLayer1Snapshot>
  readonly toolCallIndexCache: WeakMap<Session, SessionToolCallIndex>
  readonly statsTracker: BlockStatsTracker
}): CachedSurfaceLayer1Snapshot {
  const { session, surfaceSnapshotCache, toolCallIndexCache, statsTracker } = params
  const surfaceNodes = session.surface.nodes
  const existing = surfaceSnapshotCache.get(session)
  if (
    existing !== undefined
    && existing.logSeq === session.seq
    && existing.replaceGeneration === session.surface.replaceGeneration
    && existing.contentGeneration === session.surface.contentGeneration
    && existing.surfaceNodes.length === surfaceNodes.length
  ) {
    const index = getOrResetToolCallIndex(toolCallIndexCache, session)
    populateToolCallIndex(session, index)
    return existing
  }

  const index = getOrResetToolCallIndex(toolCallIndexCache, session)
  populateToolCallIndex(session, index)
  const nodesCopy = [...surfaceNodes]
  const userTurnStartIndices: number[] = []
  const fallbackTurnStartIndices: number[] = []
  const toolResults: SnapshotToolResultRecord[] = []
  const seqToToolResultIdx = new Map<SessionSeq, number>()
  let lastFallbackTurn: number | undefined
  let totalToolChars = 0

  for (let surfaceIdx = 0; surfaceIdx < nodesCopy.length; surfaceIdx += 1) {
    const seq = nodesCopy[surfaceIdx]
    /* v8 ignore next -- index bounded by nodesCopy.length. */
    if (seq === undefined) continue
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    const event = session.eventAt(seq)
    /* v8 ignore next -- surface seqs are validated contiguous log references. */
    if (event === undefined) continue

    if (event.type === 'user/message') {
      const source: { readonly kind: string } = event.data.source
      if (USER_TURN_SOURCE_KINDS.has(source.kind)) {
        userTurnStartIndices.push(surfaceIdx)
      }
      continue
    }
    if (event.type === 'assistant/message') {
      if (event.data.turn !== lastFallbackTurn) {
        lastFallbackTurn = event.data.turn
        fallbackTurnStartIndices.push(surfaceIdx)
      }
      continue
    }
    if (event.type !== 'tool/result') continue
    if (event.data.turn !== lastFallbackTurn) {
      lastFallbackTurn = event.data.turn
      fallbackTurnStartIndices.push(surfaceIdx)
    }

    const derived = session.deriveEventMessage(event) as ToolResultMessage | undefined
    const isError = event.data.message.isError === true
      || event.data.error !== undefined
      || derived?.isError === true
    const toolCall = index.byCallId.get(event.data.message.source.callId)
    const stats = derived !== undefined
      ? statsTracker.getStats(derived.content)
      : { chars: 0, hasOnlyText: false, concatenated: '', isOmission: false }
    totalToolChars += stats.chars
    seqToToolResultIdx.set(seq, toolResults.length)
    toolResults.push({
      surfaceIdx,
      seq,
      event,
      derived,
      isError,
      toolCall,
      stats,
    })
  }

  const snapshot: CachedSurfaceLayer1Snapshot = {
    logSeq: session.seq,
    replaceGeneration: session.surface.replaceGeneration,
    contentGeneration: session.surface.contentGeneration,
    surfaceNodes: nodesCopy,
    userTurnStartIndices,
    fallbackTurnStartIndices,
    toolResults,
    seqToToolResultIdx,
    totalToolChars,
  }
  surfaceSnapshotCache.set(session, snapshot)
  return snapshot
}

/**
 * Update the cached Layer-1 snapshot incrementally after a `surfaceOp: replace` commit.
 * @param params - session, replacement commit details, caches, and stats tracker.
 */
export function updateLayer1SnapshotAfterCommit(params: {
  readonly session: Session
  readonly oldSeq: SessionSeq
  readonly replacement: SessionEvent<'tool/result'>
  readonly message: ToolResultMessage
  readonly charsBefore: number
  readonly charsAfter: number
  readonly surfaceSnapshotCache: WeakMap<Session, CachedSurfaceLayer1Snapshot>
  readonly statsTracker: BlockStatsTracker
}): void {
  const {
    session,
    oldSeq,
    replacement,
    message,
    charsBefore,
    charsAfter,
    surfaceSnapshotCache,
    statsTracker,
  } = params
  const cached = surfaceSnapshotCache.get(session)
  if (cached === undefined) return
  const recIdx = cached.seqToToolResultIdx.get(oldSeq)
  if (recIdx === undefined) {
    surfaceSnapshotCache.delete(session)
    return
  }
  const rec = cached.toolResults[recIdx]
  if (
    rec === undefined
    || session.surface.nodes.length !== cached.surfaceNodes.length
    || session.surface.nodes[rec.surfaceIdx] !== replacement.seq
  ) {
    surfaceSnapshotCache.delete(session)
    return
  }
  cached.surfaceNodes[rec.surfaceIdx] = replacement.seq
  cached.seqToToolResultIdx.delete(oldSeq)
  cached.seqToToolResultIdx.set(replacement.seq, recIdx)
  rec.seq = replacement.seq
  rec.event = replacement
  rec.derived = message
  rec.isError = message.isError === true || replacement.data.error !== undefined
  rec.stats = statsTracker.getStats(message.content)
  cached.totalToolChars -= Math.max(0, charsBefore - charsAfter)
  cached.logSeq = session.seq
  cached.replaceGeneration = session.surface.replaceGeneration
  cached.contentGeneration = session.surface.contentGeneration
}

/**
 * Plan lossless deduplication replacements for older identical text-only non-error tool results.
 * @param snapshot - current Layer-1 surface snapshot.
 * @param statsTracker - block stats cache used for SHA-256 hashing.
 * @param options - duplicate threshold configuration.
 * @returns planned text replacements in surface order.
 */
export function planDuplicateReplacements(
  snapshot: CachedSurfaceLayer1Snapshot,
  statsTracker: BlockStatsTracker,
  options: DuplicatePruneOptions = {},
): PlannedTextReplacement[] {
  const resolved = resolveDuplicatePruneOptions(options)
  const groups = new Map<string, DuplicateCandidate[]>()

  for (const rec of snapshot.toolResults) {
    if (rec.isError || rec.derived?.role !== 'tool') continue
    if (!rec.stats.hasOnlyText || rec.stats.isOmission) continue
    const charsBefore = rec.stats.chars
    if (charsBefore < resolved.minDuplicateChars) continue

    const toolName = rec.toolCall?.name
    if (toolName === undefined || toolName.length === 0) continue

    const contentHash = statsTracker.getSha256(rec.derived.content, rec.stats)
    const fingerprint = `${toolName}\u0000${contentHash}`
    const candidate: DuplicateCandidate = {
      surfaceIdx: rec.surfaceIdx,
      seq: rec.seq,
      event: rec.event,
      original: rec.derived,
      toolName,
      charsBefore,
    }
    const bucket = groups.get(fingerprint)
    if (bucket === undefined) {
      groups.set(fingerprint, [candidate])
    } else {
      bucket.push(candidate)
    }
  }

  const olderDuplicates: DuplicateCandidate[] = []
  for (const bucket of groups.values()) {
    if (bucket.length < 2) continue
    for (let i = 0; i < bucket.length - 1; i += 1) {
      const entry = bucket[i]
      /* v8 ignore next -- index bounded by bucket.length - 1. */
      if (entry !== undefined) olderDuplicates.push(entry)
    }
  }

  if (olderDuplicates.length === 0) return []
  olderDuplicates.sort((a, b) => a.surfaceIdx - b.surfaceIdx)

  const replacements: PlannedTextReplacement[] = []
  for (const candidate of olderDuplicates) {
    const noticeText = formatDuplicateNotice(candidate.toolName, candidate.charsBefore)
    const charsAfter = codePointLength(noticeText)
    if (charsAfter >= candidate.charsBefore) continue
    replacements.push({
      surfaceIdx: candidate.surfaceIdx,
      seq: candidate.seq,
      event: candidate.event,
      original: candidate.original,
      charsBefore: candidate.charsBefore,
      noticeText,
      charsAfter,
    })
  }
  return replacements
}

function appendStaleReadReplacement(
  replacements: PlannedTextReplacement[],
  read: StaleReadEntry,
  reason: 'superseded' | 'modified',
): void {
  const noticeText = formatStaleReadNotice(read.displayPath, read.charsBefore, reason, read.range)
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

/**
 * Plan folding replacements for file and KB reads superseded by newer covering reads or file mutations.
 * @param snapshot - current Layer-1 surface snapshot.
 * @param options - stale-read threshold and turn-protection configuration.
 * @param excludedSeqs - sequence numbers already claimed by an earlier pass.
 * @returns planned text replacements sorted in surface order.
 */
export function planStaleReadReplacements(
  snapshot: CachedSurfaceLayer1Snapshot,
  options: StaleReadPruneOptions = {},
  excludedSeqs?: ReadonlySet<SessionSeq>,
): PlannedTextReplacement[] {
  const resolved = resolveStaleReadPruneOptions(options)
  const protectedFromIdx = resolveProtectedTurnBoundaryFromIndices(
    snapshot.surfaceNodes.length,
    resolved.protectRecentUserTurns,
    snapshot.userTurnStartIndices,
    snapshot.fallbackTurnStartIndices,
  )
  const readsByBucket = new Map<string, StaleReadBucket>()
  const latestProtectedMutationIdxByPath = new Map<string, number>()

  for (const rec of snapshot.toolResults) {
    if (rec.isError || rec.derived?.role !== 'tool') continue
    if (!rec.stats.hasOnlyText) continue
    const toolCall = rec.toolCall
    if (toolCall === undefined || toolCall.name.length === 0) continue

    const fileKind = classifyFileTool(toolCall.name, toolCall.args)
    if (fileKind === 'other') continue
    if (fileKind === 'mutation') {
      if (rec.surfaceIdx >= protectedFromIdx) continue
      const pathInfo = extractFilePath(rec.event.data.meta, rec.stats.concatenated, toolCall.args)
      if (pathInfo !== undefined) {
        latestProtectedMutationIdxByPath.set(pathInfo.normalizedPath, rec.surfaceIdx)
      }
      continue
    }

    if (rec.stats.isOmission || excludedSeqs?.has(rec.seq) === true) {
      continue
    }

    const concatenated = rec.stats.concatenated
    const isKbRead = toolCall.name === 'avenlo_kb_read'
    const parsedJson = isKbRead ? tryParsePlainRecord(concatenated) : undefined
    const pathInfo = extractFilePath(rec.event.data.meta, concatenated, toolCall.args, parsedJson)
    const kbDocFallback = isKbRead ? trimNonEmptyString(toolCall.args['document_id']) : undefined
    if (pathInfo === undefined && kbDocFallback === undefined) continue

    const displayPath = pathInfo?.displayPath ?? kbDocFallback ?? ''
    const normalizedPath = pathInfo?.normalizedPath ?? kbDocFallback ?? ''

    const hasPruneMarker = concatenated.includes(PRUNE_MARKER)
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
      range = extractKbReadLineRange(toolCall.args, parsedJson, concatenated, hasPruneMarker)
    } else {
      range = extractReadLineRange(rec.event.data.meta, concatenated, toolCall.args, hasPruneMarker)
    }

    const isPartialGraphSummary = toolCall.name === 'avenlo_graph_read' && PARTIAL_GRAPH_READ_RE.test(concatenated)
    const isIntactWitness = !hasPruneMarker && !isPartialGraphSummary && !isPartialOrStaleKbRead
    const charsBefore = rec.stats.chars
    const entry: StaleReadEntry = {
      surfaceIdx: rec.surfaceIdx,
      seq: rec.seq,
      event: rec.event,
      original: rec.derived,
      displayPath,
      normalizedPath,
      bucketKey,
      charsBefore,
      range,
      isIntactWitness,
      isKbRead,
      kbLibraryId,
      contentOffset,
      isPaginated,
    }
    const bucket = readsByBucket.get(bucketKey)
    if (bucket === undefined) {
      readsByBucket.set(bucketKey, {
        entries: [entry],
        hasKbRead: isKbRead,
        hasNonKbRead: !isKbRead,
      })
    } else {
      bucket.entries.push(entry)
      if (isKbRead) bucket.hasKbRead = true
      else bucket.hasNonKbRead = true
    }
  }

  const replacements: PlannedTextReplacement[] = []
  const reusableSkyline = new SingleWitnessIntervalSkyline()

  for (const [bucketKey, bucket] of readsByBucket) {
    const reads = bucket.entries
    if (reads.length === 1) {
      const read = reads[0]
      if (read === undefined || read.charsBefore < resolved.minStaleReadChars) continue
      const canMatchWorkspaceMutation = !read.isKbRead || read.kbLibraryId === undefined
      const latestEligibleMutationIdx = canMatchWorkspaceMutation
        ? latestProtectedMutationIdxByPath.get(read.normalizedPath)
        : undefined
      if (latestEligibleMutationIdx !== undefined && latestEligibleMutationIdx > read.surfaceIdx) {
        appendStaleReadReplacement(replacements, read, 'modified')
      }
      continue
    }

    if (!bucket.hasKbRead) {
      reusableSkyline.reset()
      const latestMutationIdx = latestProtectedMutationIdxByPath.get(bucketKey)
      for (let i = reads.length - 1; i >= 0; i -= 1) {
        const read = reads[i]
        /* v8 ignore next -- index bounded by reads.length. */
        if (read === undefined) continue
        const range = read.range
        const meetsMinChars = read.charsBefore >= resolved.minStaleReadChars
        if (meetsMinChars && range !== undefined && reusableSkyline.covers(range.start, range.end)) {
          appendStaleReadReplacement(replacements, read, 'superseded')
          // Covered by a strictly later intact witness, so this read is dominated and cannot expand the skyline.
          continue
        }

        if (meetsMinChars && latestMutationIdx !== undefined && latestMutationIdx > read.surfaceIdx) {
          appendStaleReadReplacement(replacements, read, 'modified')
        }

        if (read.isIntactWitness && range !== undefined) {
          reusableSkyline.insert(range.start, range.end)
        }
      }
      continue
    }

    // KB-read bucket: isolate universal (`contentOffset === 0 && !isPaginated`) and per-offset skylines.
    reusableSkyline.reset()
    const kbOffsetSkylines = new Map<number, SingleWitnessIntervalSkyline>()
    const allWitnessSkyline = bucket.hasNonKbRead ? new SingleWitnessIntervalSkyline() : undefined

    for (let i = reads.length - 1; i >= 0; i -= 1) {
      const read = reads[i]
      /* v8 ignore next -- index bounded by reads.length. */
      if (read === undefined) continue
      const range = read.range
      const meetsMinChars = read.charsBefore >= resolved.minStaleReadChars
      let coveredByUniversal = false
      let supersededByCoveringRead = false

      if (meetsMinChars && range !== undefined) {
        if (!read.isKbRead) {
          supersededByCoveringRead = allWitnessSkyline !== undefined
            && allWitnessSkyline.covers(range.start, range.end)
        } else {
          coveredByUniversal = reusableSkyline.covers(range.start, range.end)
          if (coveredByUniversal) {
            supersededByCoveringRead = true
          } else {
            const offsetSkyline = kbOffsetSkylines.get(read.contentOffset)
            if (offsetSkyline !== undefined && offsetSkyline.covers(range.start, range.end)) {
              supersededByCoveringRead = true
            }
          }
        }
      }

      if (supersededByCoveringRead) {
        appendStaleReadReplacement(replacements, read, 'superseded')
      } else if (meetsMinChars) {
        const canMatchWorkspaceMutation = !read.isKbRead || read.kbLibraryId === undefined
        const latestEligibleMutationIdx = canMatchWorkspaceMutation
          ? latestProtectedMutationIdxByPath.get(read.normalizedPath)
          : undefined
        if (latestEligibleMutationIdx !== undefined && latestEligibleMutationIdx > read.surfaceIdx) {
          appendStaleReadReplacement(replacements, read, 'modified')
        }
      }

      if (read.isIntactWitness && range !== undefined) {
        if (allWitnessSkyline !== undefined) {
          allWitnessSkyline.insert(range.start, range.end)
        }
        if (read.contentOffset === 0 && !read.isPaginated) {
          if (!coveredByUniversal) {
            reusableSkyline.insert(range.start, range.end)
          }
        } else if (!supersededByCoveringRead) {
          let offsetSkyline = kbOffsetSkylines.get(read.contentOffset)
          if (offsetSkyline === undefined) {
            offsetSkyline = new SingleWitnessIntervalSkyline()
            kbOffsetSkylines.set(read.contentOffset, offsetSkyline)
          }
          offsetSkyline.insert(range.start, range.end)
        }
      }
    }
  }

  replacements.sort((a, b) => a.surfaceIdx - b.surfaceIdx)
  return replacements
}

/**
 * Plan folding replacements for aged search/outline results superseded by newer queries, outlines,
 * or later file mutations hitting scoped/matched paths.
 * @param snapshot - current Layer-1 surface snapshot.
 * @param options - search-folding threshold and turn-protection configuration.
 * @param excludedSeqs - sequence numbers already claimed by an earlier pass.
 * @returns planned text replacements in surface order.
 */
export function planSupersededSearchReplacements(
  snapshot: CachedSurfaceLayer1Snapshot,
  options: FoldSupersededSearchesOptions = {},
  excludedSeqs?: ReadonlySet<SessionSeq>,
): PlannedTextReplacement[] {
  const resolved = resolveFoldSupersededSearchesOptions(options)
  const protectedFromIdx = resolveProtectedTurnBoundaryFromIndices(
    snapshot.surfaceNodes.length,
    resolved.protectRecentUserTurns,
    snapshot.userTurnStartIndices,
    snapshot.fallbackTurnStartIndices,
  )
  if (protectedFromIdx === 0) return []

  const rawCandidates: {
    readonly surfaceIdx: number
    readonly seq: SessionSeq
    readonly event: SessionEvent<'tool/result'>
    readonly original: ToolResultMessage
    readonly toolName: string
    readonly args: Record<string, unknown>
    readonly concatenated: string
    readonly canonicalQueryKey: string
    readonly outlineKey: string | undefined
    readonly charsBefore: number
  }[] = []
  const latestQueryIdxByKey = new Map<string, number>()
  const latestOutlineIdxByKey = new Map<string, number>()
  const latestMutationIdxByPath = new Map<string, number>()
  const latestMutationIdxByAncestorDir = new Map<string, number>()
  const latestMutationIdxByBasename = new Map<string, number>()
  const distinctMutationPathsByBasename = new Map<string, string[]>()
  let maxMutationSurfaceIdx = -1

  for (const rec of snapshot.toolResults) {
    if (rec.isError || rec.derived?.role !== 'tool') continue
    const toolCall = rec.toolCall
    if (toolCall === undefined || toolCall.name.length === 0) continue

    if (classifyFileTool(toolCall.name, toolCall.args) === 'mutation') {
      const mutPath = extractFilePath(rec.event.data.meta, rec.stats.concatenated, toolCall.args)
      if (mutPath !== undefined) {
        const norm = mutPath.normalizedPath
        const isNewPath = !latestMutationIdxByPath.has(norm)
        latestMutationIdxByPath.set(norm, rec.surfaceIdx)
        if (rec.surfaceIdx > maxMutationSurfaceIdx) {
          maxMutationSurfaceIdx = rec.surfaceIdx
        }
        let searchFrom = 0
        for (;;) {
          const slashIdx = norm.indexOf('/', searchFrom)
          if (slashIdx === -1) break
          if (slashIdx > 0) {
            const isDrivePrefix = slashIdx === 2
              && norm.charCodeAt(1) === 58
              && (
                (norm.charCodeAt(0) >= 97 && norm.charCodeAt(0) <= 122)
                || (norm.charCodeAt(0) >= 65 && norm.charCodeAt(0) <= 90)
              )
            if (!isDrivePrefix) {
              latestMutationIdxByAncestorDir.set(norm.slice(0, slashIdx), rec.surfaceIdx)
            }
          }
          searchFrom = slashIdx + 1
        }
        const base = pathBasename(norm)
        latestMutationIdxByBasename.set(base, rec.surfaceIdx)
        if (isNewPath) {
          const paths = distinctMutationPathsByBasename.get(base)
          if (paths === undefined) {
            distinctMutationPathsByBasename.set(base, [norm])
          } else {
            paths.push(norm)
          }
        }
      }
      continue
    }

    if (!SEARCH_TOOL_NAMES.has(toolCall.name)) continue
    if (!rec.stats.hasOnlyText || rec.stats.isOmission) continue

    const concatenated = rec.stats.concatenated
    const parsedJson = toolCall.name === 'avenlo_kb_outline' || toolCall.name === 'avenlo_kb_search'
      ? tryParsePlainRecord(concatenated)
      : undefined
    const isIntact = isIntactSearchWitness(concatenated, rec.event.data.meta, parsedJson)
    const canonicalQueryKey = canonicalSearchArgsKey(toolCall.name, toolCall.args)
    if (isIntact) {
      latestQueryIdxByKey.set(canonicalQueryKey, rec.surfaceIdx)
    }

    let outlineKey: string | undefined
    if (toolCall.name === 'avenlo_kb_outline') {
      const pathInfo = extractFilePath(rec.event.data.meta, concatenated, toolCall.args, parsedJson)
      if (pathInfo !== undefined) {
        const libId = trimNonEmptyString(toolCall.args['library_id'])
          ?? (parsedJson !== undefined ? trimNonEmptyString(parsedJson['libraryId']) : undefined)
          ?? ''
        outlineKey = `${libId}\u0000${pathInfo.normalizedPath}`
        if (isIntact) {
          latestOutlineIdxByKey.set(outlineKey, rec.surfaceIdx)
        }
      }
    }

    if (
      rec.surfaceIdx >= protectedFromIdx
      || rec.stats.chars < resolved.minSearchChars
      || excludedSeqs?.has(rec.seq) === true
    ) {
      continue
    }
    rawCandidates.push({
      surfaceIdx: rec.surfaceIdx,
      seq: rec.seq,
      event: rec.event,
      original: rec.derived,
      toolName: toolCall.name,
      args: toolCall.args,
      concatenated,
      canonicalQueryKey,
      outlineKey,
      charsBefore: rec.stats.chars,
    })
  }

  if (rawCandidates.length === 0) return []

  const hasLaterMatchingTarget = (targetPath: string, minIdx: number): boolean => {
    const exactIdx = latestMutationIdxByPath.get(targetPath)
    if (exactIdx !== undefined && exactIdx > minIdx) return true
    const base = pathBasename(targetPath)
    const maxBaseIdx = latestMutationIdxByBasename.get(base)
    if (maxBaseIdx === undefined || maxBaseIdx <= minIdx) return false
    const paths = distinctMutationPathsByBasename.get(base)
    if (paths === undefined) return false
    for (let i = paths.length - 1; i >= 0; i -= 1) {
      const mutPath = paths[i]
      if (mutPath === undefined) continue
      const mutIdx = latestMutationIdxByPath.get(mutPath)
      if (mutIdx !== undefined && mutIdx > minIdx && pathMatchesTarget(targetPath, mutPath)) {
        return true
      }
    }
    return false
  }

  const hasLaterScopedMutation = (scopedPath: string, minIdx: number): boolean => {
    if (scopedPath !== '.' && scopedPath !== '/') {
      const dirIdx = latestMutationIdxByAncestorDir.get(scopedPath)
      if (dirIdx !== undefined && dirIdx > minIdx) return true
    }
    return hasLaterMatchingTarget(scopedPath, minIdx)
  }

  const replacements: PlannedTextReplacement[] = []
  for (const raw of rawCandidates) {
    const charsBefore = raw.charsBefore

    let reason: 'duplicate' | 'outline' | 'mutated' | undefined
    const latestQueryIdx = latestQueryIdxByKey.get(raw.canonicalQueryKey)
    if (latestQueryIdx !== undefined && latestQueryIdx > raw.surfaceIdx) {
      reason = 'duplicate'
    } else if (raw.outlineKey !== undefined) {
      const latestOutlineIdx = latestOutlineIdxByKey.get(raw.outlineKey)
      if (latestOutlineIdx !== undefined && latestOutlineIdx > raw.surfaceIdx) {
        reason = 'outline'
      }
    }

    if (
      reason === undefined
      && maxMutationSurfaceIdx > raw.surfaceIdx
      && (raw.toolName === 'grep' || raw.toolName === 'glob')
    ) {
      const rawScopedPath = trimNonEmptyString(raw.args['path'])
      const scopedNorm = rawScopedPath === undefined ? undefined : normalizeFilePath(rawScopedPath)
      const scopedPath = scopedNorm !== undefined && scopedNorm.length > 0 ? scopedNorm : undefined
      if (scopedPath !== undefined && hasLaterScopedMutation(scopedPath, raw.surfaceIdx)) {
        reason = 'mutated'
      } else {
        const matchedPaths = extractSearchMatchedPaths(raw.toolName, raw.event.data.meta, raw.concatenated)
        for (const matched of matchedPaths) {
          if (hasLaterMatchingTarget(matched, raw.surfaceIdx)) {
            reason = 'mutated'
            break
          }
        }
      }
    }

    if (reason === undefined) continue
    const noticeText = formatSearchFoldNotice(raw.toolName, raw.args, charsBefore, reason)
    const charsAfter = codePointLength(noticeText)
    if (charsAfter >= charsBefore) continue
    replacements.push({
      surfaceIdx: raw.surfaceIdx,
      seq: raw.seq,
      event: raw.event,
      original: raw.original,
      charsBefore,
      noticeText,
      charsAfter,
    })
  }

  return replacements
}

/**
 * Plan RAM-only omission replacements for older GUI observations while retaining the newest `retainRecent`.
 * @param snapshot - current Layer-1 surface snapshot.
 * @param statsTracker - block stats tracker for measuring replacement content.
 * @param options - optional retention count per target/window bucket.
 * @param excludedSeqs - sequence numbers already claimed by an earlier pass.
 * @returns planned rich-block replacements in surface order.
 */
export function planSupersededObservationReplacements(
  snapshot: CachedSurfaceLayer1Snapshot,
  statsTracker: BlockStatsTracker,
  options: { readonly retainRecent?: number } = {},
  excludedSeqs?: ReadonlySet<SessionSeq>,
): PlannedBlockReplacement[] {
  const retainRecent = Math.max(1, options.retainRecent ?? DEFAULT_RETAIN_RECENT_OBSERVATIONS)

  interface ObservationEntry {
    readonly surfaceIdx: number
    readonly seq: SessionSeq
    readonly event: SessionEvent<'tool/result'>
    readonly original: ToolResultMessage
    readonly toolName: string
    readonly targetLabel: string
    readonly charsBefore: number
  }
  const buckets = new Map<string, ObservationEntry[]>()

  for (const rec of snapshot.toolResults) {
    if (excludedSeqs?.has(rec.seq) === true) continue
    if (rec.isError || rec.derived?.role !== 'tool') continue
    const toolName = rec.toolCall?.name
    if (toolName === undefined || !SUPERSEDED_OBSERVATION_TOOL_NAMES.has(toolName)) continue

    const text = rec.stats.concatenated
    if (text.length === 0 || isOmissionNotice(text)) continue

    const charsBefore = rec.stats.chars
    const { bucketKey, targetLabel } = extractObservationTargetKey(toolName, rec.toolCall?.args ?? {}, text)
    const entry: ObservationEntry = {
      surfaceIdx: rec.surfaceIdx,
      seq: rec.seq,
      event: rec.event,
      original: rec.derived,
      toolName,
      targetLabel,
      charsBefore,
    }
    const list = buckets.get(bucketKey)
    if (list === undefined) buckets.set(bucketKey, [entry])
    else list.push(entry)
  }

  const candidates: { readonly surfaceIdx: number; readonly replacement: PlannedBlockReplacement }[] = []
  for (const entries of buckets.values()) {
    if (entries.length <= retainRecent) continue
    const cutoff = entries.length - retainRecent
    for (let i = 0; i < cutoff; i += 1) {
      const entry = entries[i]
      /* v8 ignore next -- index bounded by cutoff. */
      if (entry === undefined) continue
      const noticeText = formatSupersededObservationNotice(entry.toolName, entry.targetLabel, entry.charsBefore)
      const nonTextBlocks = entry.original.content.filter(block => block.type !== 'text')
      const content: ContentBlock[] = [{ type: 'text', text: noticeText }, ...nonTextBlocks]
      const charsAfter = statsTracker.measureContent(content)
      if (charsAfter >= entry.charsBefore) continue
      candidates.push({
        surfaceIdx: entry.surfaceIdx,
        replacement: {
          seq: entry.seq,
          event: entry.event,
          original: entry.original,
          content,
          charsBefore: entry.charsBefore,
          charsAfter,
        },
      })
    }
  }

  candidates.sort((a, b) => a.surfaceIdx - b.surfaceIdx)
  return candidates.map(item => item.replacement)
}

/**
 * Plan aged observation masking replacements with error-preserving tail retention and optional disk spilling.
 * @param params - snapshot, options, pruner defaults, spill manager, and dry-run flag.
 * @returns planned rich-block replacements sorted by sequence number.
 */
export function planAgedPruneReplacements(params: {
  readonly sessionId: string
  readonly snapshot: CachedSurfaceLayer1Snapshot
  readonly options?: AgedPruneOptions
  readonly prunerConfig: ResolvedConfig
  readonly statsTracker: BlockStatsTracker
  readonly spillManager: AutoSpillManager
  readonly resolveToolNameByCallId: (callId: ToolResultMessage['source']['callId']) => string | undefined
  readonly excludedSeqs?: ReadonlySet<SessionSeq>
  readonly dryRun?: boolean
}): PlannedBlockReplacement[] {
  const {
    sessionId,
    snapshot,
    options = {},
    prunerConfig,
    statsTracker,
    spillManager,
    resolveToolNameByCallId,
    excludedSeqs,
    dryRun = false,
  } = params

  const aged = resolveAgedPruneOptions(options)
  const protectedPatterns = aged.protectedToolNames
    ?? prunerConfig.protectedToolNames
    ?? DEFAULT_PROTECTED_AGED_TOOL_NAMES
  const effectiveSpillDir = aged.spillDir ?? prunerConfig.spillDir

  const observationReplacements = planSupersededObservationReplacements(
    snapshot,
    statsTracker,
    undefined,
    excludedSeqs,
  )
  const foldedObsSeqs = new Set<SessionSeq>(observationReplacements.map(item => item.seq))

  const protectedFromIdx = resolveProtectedTurnBoundaryFromIndices(
    snapshot.surfaceNodes.length,
    aged.protectRecentUserTurns,
    snapshot.userTurnStartIndices,
    snapshot.fallbackTurnStartIndices,
  )
  if (protectedFromIdx === 0 || snapshot.toolResults.length === 0) return observationReplacements

  const normalBudget: ResolvedConfig = {
    thresholdChars: aged.agedThresholdChars,
    headChars: aged.agedHeadChars,
    tailChars: aged.agedTailChars,
  }
  const errorBudget = buildUnresolvedErrorBudget(normalBudget, 3)

  interface AgedCandidateRecord {
    readonly idx: number
    readonly seq: SessionSeq
    readonly event: SessionEvent<'tool/result'>
    readonly original: ToolResultMessage
    readonly charsBefore: number
    readonly toolCall: ResolvedToolCall | undefined
    readonly concatenated: string
  }
  const normalCandidates: AgedCandidateRecord[] = []
  const errorCandidates: AgedCandidateRecord[] = []
  let minErrorIdx = Number.POSITIVE_INFINITY

  for (const rec of snapshot.toolResults) {
    if (rec.surfaceIdx >= protectedFromIdx) break
    if (excludedSeqs?.has(rec.seq) === true || foldedObsSeqs.has(rec.seq)) continue
    if (isProtectedToolName(rec.toolCall?.name, protectedPatterns)) continue
    if (rec.derived === undefined) continue
    const charsBefore = rec.stats.chars
    if (charsBefore <= normalBudget.thresholdChars) continue
    const candidate: AgedCandidateRecord = {
      idx: rec.surfaceIdx,
      seq: rec.seq,
      event: rec.event,
      original: rec.derived,
      charsBefore,
      toolCall: rec.toolCall,
      concatenated: rec.stats.concatenated,
    }
    if (rec.isError) {
      errorCandidates.push(candidate)
      if (rec.surfaceIdx < minErrorIdx) minErrorIdx = rec.surfaceIdx
    } else {
      normalCandidates.push(candidate)
    }
  }

  if (normalCandidates.length === 0 && errorCandidates.length === 0) return observationReplacements

  const isErrorResolved = errorCandidates.length > 0
    ? buildErrorResolutionMatcher(snapshot, minErrorIdx)
    : () => false

  interface BudgetedCandidate {
    readonly seq: SessionSeq
    readonly event: SessionEvent<'tool/result'>
    readonly original: ToolResultMessage
    readonly charsBefore: number
    readonly budget: ResolvedConfig
    readonly toolName: string | undefined
  }
  const mergedCandidates: BudgetedCandidate[] = []
  for (const normal of normalCandidates) {
    mergedCandidates.push({
      seq: normal.seq,
      event: normal.event,
      original: normal.original,
      charsBefore: normal.charsBefore,
      budget: normalBudget,
      toolName: normal.toolCall?.name,
    })
  }
  for (const errCandidate of errorCandidates) {
    const errScope = errCandidate.toolCall !== undefined
      ? extractErrorScope(
        errCandidate.toolCall.name,
        errCandidate.event.data.meta,
        errCandidate.concatenated,
        errCandidate.toolCall.args,
      )
      : undefined
    const resolved = errScope !== undefined && isErrorResolved(errCandidate.idx, errScope)
    const budget = resolved ? normalBudget : errorBudget
    if (errCandidate.charsBefore <= budget.thresholdChars) continue
    mergedCandidates.push({
      seq: errCandidate.seq,
      event: errCandidate.event,
      original: errCandidate.original,
      charsBefore: errCandidate.charsBefore,
      budget,
      toolName: errCandidate.toolCall?.name,
    })
  }

  mergedCandidates.sort((a, b) => a.seq - b.seq)

  const replacements: PlannedBlockReplacement[] = [...observationReplacements]
  for (const { seq, event, original, charsBefore, budget, toolName } of mergedCandidates) {
    const resolvedToolName = toolName ?? resolveToolNameByCallId(event.data.message.source.callId)
    const spilled = !dryRun && !isNoSpillToolName(resolvedToolName)
      ? spillManager.maybeSpillOriginalContent({
        sessionId,
        seq,
        blocks: original.content,
        totalChars: charsBefore,
        spillDir: effectiveSpillDir,
        spillMinChars: prunerConfig.spillMinChars,
        toolName: resolvedToolName,
      })
      : undefined
    const content = pruneContentWithBudget(original.content, statsTracker, budget, spilled?.locatorLine)
    if (content === null) continue
    const charsAfter = statsTracker.measureContent(content)
    replacements.push({
      seq,
      event,
      original,
      content,
      charsBefore,
      charsAfter,
      ...(spilled?.path === undefined ? {} : { spillPath: spilled.path }),
    })
  }
  replacements.sort((a, b) => a.seq - b.seq)
  return replacements
}
