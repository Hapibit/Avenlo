/** Memory Remote readers, consolidation/hygiene parsers, and shared memory entry action bindings. */
import type { Context } from '@deepseek-ai/cordis'
import { callOptionalMethod, getOptionalMethod, isPlainRecord, pickDefined, unwrapDynamicReply } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-avenlo-memory/remote'
import type { MemoryDreamHygieneResult, MemoryHealthReport, MemoryId, MemoryRecord } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { CompanionConsolidateResult } from './CompanionCapsule.tsx'
import type { MemoryDigestCueInfo } from './MemoryDigestCard.tsx'
import type {
  CompanionAttentionEscalation,
  CompanionPetDigestItem,
  MemoryDueStudyReviewItem,
  MemoryEntryInjected,
  MemoryPendingSuggestionsSummary,
} from './types.ts'
import { bindMemoryV4EntryActions } from './v4-actions.ts'
import {
  finiteNum,
  logOptionalError,
  nonEmptyString,
  optionalCompanion,
  optionalService,
  type DebugLogger,
  type LiveExpressionTracker,
} from './mount-helpers.ts'

function emptyMemoryHealthReport(): MemoryHealthReport {
  return {
    generatedAt: new Date(0).toISOString(),
    score: 100,
    grade: 'healthy',
    summary: {
      activeCount: 0,
      coreCoveredCount: 0,
      indexedOverflowCount: 0,
      topicBucketCount: 0,
      duplicateClusterCount: 0,
      contradictionCount: 0,
      attentionCount: 0,
      rotCandidateCount: 0,
    },
    duplicates: [],
    contradictions: [],
    needsAttention: [],
    rotCandidates: [],
    topicBuckets: [],
  }
}

function emptyDreamHygieneResult(): MemoryDreamHygieneResult {
  return {
    report: emptyMemoryHealthReport(),
    stagedDrafts: [],
    skippedExisting: 0,
  }
}

function parseEscalationList(raw: unknown): readonly CompanionAttentionEscalation[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isPlainRecord)
    .flatMap((entry): readonly CompanionAttentionEscalation[] => {
      const id = nonEmptyString(entry.id) ?? ''
      const title = typeof entry.title === 'string' ? entry.title.trim() : ''
      if (!id || !title) return []
      const severity: CompanionAttentionEscalation['severity'] = entry.severity === 'critical'
        ? 'critical'
        : entry.severity === 'info'
          ? 'info'
          : 'warning'
      const sessionId = typeof entry.sessionId === 'string' && entry.sessionId.trim().length > 0
        ? entry.sessionId.trim()
        : null
      const kind = typeof entry.kind === 'string' ? entry.kind : ''
      const detail = typeof entry.detail === 'string' && entry.detail.trim().length > 0 ? entry.detail : undefined
      const createdAt = typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt) ? entry.createdAt : 0
      const updatedAt = typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : createdAt
      const occurrences = typeof entry.occurrences === 'number' && Number.isFinite(entry.occurrences) && entry.occurrences >= 1
        ? Math.floor(entry.occurrences)
        : 1
      return [{
        id,
        sessionId,
        kind,
        title,
        ...(detail === undefined ? {} : { detail }),
        severity,
        createdAt,
        updatedAt,
        occurrences,
        suspended: entry.suspended === true,
      }]
    })
}

async function listEscalationsFromCompanion(
  ctx: Context,
  sessionId: string | undefined,
  signal: AbortSignal,
): Promise<readonly CompanionAttentionEscalation[]> {
  try {
    return parseEscalationList(await callOptionalMethod(optionalCompanion(ctx), 'listEscalations', sessionId, signal))
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'companion.listEscalations', error, signal)
    return []
  }
}

async function acknowledgeEscalationOnCompanion(
  ctx: Context,
  id: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    return (await callOptionalMethod(optionalCompanion(ctx), 'acknowledgeEscalation', id, signal)) === true
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'companion.acknowledgeEscalation', error, signal)
    return false
  }
}

export async function readPendingDraftCountFromRemote(
  memoryRemote: object,
  sessionId: SessionId | undefined,
  signal: AbortSignal,
  logger?: DebugLogger,
): Promise<number> {
  try {
    const raw = sessionId !== undefined
      ? await callOptionalMethod(memoryRemote, 'overview', sessionId, 0, 0, 0, 0, signal)
      : undefined
    const pending = isPlainRecord(raw) ? finiteNum(raw.pendingTotal) : undefined
    if (pending !== undefined) return Math.max(0, Math.floor(pending))
    const ownerRaw = await callOptionalMethod(memoryRemote, 'ownerOverview', 'all', 0, 0, 0, 0, signal)
    const ownerPending = isPlainRecord(ownerRaw) ? finiteNum(ownerRaw.pendingTotal) : undefined
    if (ownerPending !== undefined) return Math.max(0, Math.floor(ownerPending))
  } catch (error: unknown) {
    logOptionalError(logger, 'avenloMemory.readPendingDraftCount', error, signal)
  }
  return 0
}

export async function readCueStatusFromRemote(
  memoryRemote: object,
  sessionId: string | undefined,
  signal: AbortSignal,
  liveExpression?: LiveExpressionTracker,
  logger?: DebugLogger,
): Promise<MemoryDigestCueInfo | undefined> {
  try {
    const rawCue = await callOptionalMethod(memoryRemote, 'getCueStatus', sessionId, signal)
    if (isPlainRecord(rawCue) && typeof rawCue.count === 'number') {
      const cueStatus: MemoryDigestCueInfo = pickDefined({
        count: rawCue.count,
        shouldPrompt: rawCue.shouldPrompt === true,
        lastDreamDay: typeof rawCue.lastDreamDay === 'string' ? rawCue.lastDreamDay : undefined,
      })
      liveExpression?.update({ pendingCount: rawCue.count }, sessionId)
      return cueStatus
    }
  } catch (error: unknown) {
    logOptionalError(logger, 'avenloMemory.getCueStatus', error, signal)
  }
  return undefined
}

function parsePetDigestItems(raw: unknown): readonly CompanionPetDigestItem[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isPlainRecord)
    .filter(item => typeof item.id === 'string' && (typeof item.summary === 'string' || typeof item.text === 'string'))
    .slice(0, 3)
    .map((item): CompanionPetDigestItem => {
      const rawKind = item.kind
      const kind: CompanionPetDigestItem['kind'] = rawKind === 'habit' || rawKind === 'promise' ? rawKind : 'topic'
      const rawCategory = item.category
      const category: CompanionPetDigestItem['category'] =
        rawCategory === 'user_fact' || rawCategory === 'ai_background' || rawCategory === 'shared_experience'
          ? rawCategory
          : 'cue'
      const body = typeof item.text === 'string' ? item.text : typeof item.summary === 'string' ? item.summary : ''
      const brief = nonEmptyString(item.summary) !== undefined ? String(item.summary) : body
      return {
        id: String(item.id),
        kind,
        category,
        text: body,
        summary: brief,
        updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
      }
    })
}

export async function readPetDigestFromRemote(
  ctx: Context,
  memoryRemote: object,
  sessionId: string | undefined,
  signal: AbortSignal,
): Promise<readonly CompanionPetDigestItem[]> {
  if (getOptionalMethod(memoryRemote, 'getPetDigest') !== undefined) {
    return parsePetDigestItems(await callOptionalMethod(memoryRemote, 'getPetDigest', sessionId, signal))
  }
  const digestSvc = optionalService(ctx, 'avenloMemoryDigest')
  const localFn = getOptionalMethod(digestSvc, 'getPetDigest')
  if (localFn !== undefined && digestSvc !== undefined) {
    return parsePetDigestItems(localFn.call(digestSvc))
  }
  throw new Error('avenloMemory: getPetDigest is unavailable on this transport')
}

function isMemoryRecordLike(value: unknown): value is MemoryRecord {
  return isPlainRecord(value) && typeof value.id === 'string' && typeof value.text === 'string'
}

function parseDueStudyReviewItems(raw: unknown): readonly MemoryDueStudyReviewItem[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isPlainRecord)
    .flatMap((entry): readonly MemoryDueStudyReviewItem[] => {
      if (!isMemoryRecordLike(entry.record)) return []
      return [{ record: entry.record, urgency: finiteNum(entry.urgency) ?? 0.5 }]
    })
}

export async function readDueStudyReviewsFromRemote(
  memoryRemote: object,
  sessionId: SessionId | undefined,
  limit: number,
  signal: AbortSignal,
  logger?: DebugLogger,
): Promise<readonly MemoryDueStudyReviewItem[]> {
  try {
    const raw = sessionId === undefined
      ? await callOptionalMethod(memoryRemote, 'listOwnerDueStudyReviews', limit, signal)
      : await callOptionalMethod(memoryRemote, 'listDueStudyReviews', sessionId, limit, signal)
    return parseDueStudyReviewItems(raw)
  } catch (error: unknown) {
    logOptionalError(logger, 'avenloMemory.listDueStudyReviews', error, signal)
    return []
  }
}

async function readPendingSuggestionsFromRemote(
  memoryRemote: object,
  sessionId: SessionId,
  signal: AbortSignal,
  logger?: DebugLogger,
): Promise<MemoryPendingSuggestionsSummary> {
  try {
    const raw = await callOptionalMethod(memoryRemote, 'listPendingSubagentProposals', sessionId, signal)
    if (!isPlainRecord(raw) || typeof raw.count !== 'number') return { count: 0, previews: [] }
    const previews = Array.isArray(raw.previews)
      ? raw.previews
        .filter(isPlainRecord)
        .filter(item => typeof item.id === 'string' && typeof item.text === 'string')
        .map(item => ({ id: String(item.id), text: String(item.text) }))
      : []
    return { count: Math.max(0, Math.floor(raw.count)), previews }
  } catch (error: unknown) {
    logOptionalError(logger, 'avenloMemory.listPendingSubagentProposals', error, signal)
    return { count: 0, previews: [] }
  }
}

async function settlePendingSuggestionsOnRemote(
  memoryRemote: object,
  sessionId: SessionId,
  signal: AbortSignal,
): Promise<{ readonly committed: number; readonly drafts: number; readonly abstained: number }> {
  const raw = await callOptionalMethod(memoryRemote, 'settleSubagentProposals', sessionId, signal)
  if (!isPlainRecord(raw)) return { committed: 0, drafts: 0, abstained: 0 }
  return {
    committed: Array.isArray(raw.committed) ? raw.committed.length : 0,
    drafts: Array.isArray(raw.drafts) ? raw.drafts.length : 0,
    abstained: finiteNum(raw.abstained) ?? 0,
  }
}

async function dismissPendingSuggestionsOnRemote(
  memoryRemote: object,
  sessionId: SessionId,
  signal: AbortSignal,
): Promise<{ readonly dismissed: number }> {
  const raw = await callOptionalMethod(memoryRemote, 'dismissSubagentProposals', sessionId, signal)
  if (!isPlainRecord(raw) || typeof raw.dismissed !== 'number') return { dismissed: 0 }
  return { dismissed: Math.max(0, Math.floor(raw.dismissed)) }
}

export async function runConsolidateNowOnRemote(
  memoryRemote: Context['remote']['avenloMemory'],
  targetSessionId: SessionId,
  trigger: 'manual' | 'compaction',
  signal: AbortSignal,
  liveExpression?: LiveExpressionTracker,
): Promise<CompanionConsolidateResult> {
  if (getOptionalMethod(memoryRemote, 'consolidateNow') !== undefined) {
    const raw = await callOptionalMethod(memoryRemote, 'consolidateNow', targetSessionId, trigger, signal)
    if (isPlainRecord(raw)) {
      const committed = Array.isArray(raw.committed)
        ? raw.committed
          .filter(isPlainRecord)
          .filter(row => typeof row.id === 'string' && typeof row.text === 'string')
          .map(row => ({
            id: String(row.id),
            text: String(row.text),
            sourceRefs: Array.isArray(row.sourceRefs)
              ? row.sourceRefs.filter((ref): ref is string => typeof ref === 'string')
              : [],
          }))
        : []
      const drafts = Array.isArray(raw.drafts)
        ? raw.drafts
          .filter(isPlainRecord)
          .filter(row => typeof row.id === 'string' && typeof row.text === 'string')
          .map(row => ({
            id: String(row.id),
            text: String(row.text),
            reason: typeof row.reason === 'string' ? row.reason : '',
          }))
        : []
      liveExpression?.update({ pendingCount: drafts.length }, targetSessionId)
      return pickDefined({
        committed,
        drafts,
        skippedReason: typeof raw.skippedReason === 'string' ? raw.skippedReason : undefined,
      })
    }
  }
  if (typeof memoryRemote.requestReview === 'function') {
    const fallback = unwrapDynamicReply(await memoryRemote.requestReview(targetSessionId, signal))
    return {
      committed: [],
      drafts: [],
      skippedReason: fallback.text.trim(),
    }
  }
  return { committed: [], drafts: [] }
}

export function sharedMemoryEntryActions(
  ctx: Context,
  sessionId: SessionId | undefined,
): Pick<
  MemoryEntryInjected,
  | 'listEscalations' | 'acknowledgeEscalation' | 'inspectHealth' | 'runDreamHygiene'
  | 'promoteToGlobal' | 'reverifyRecord' | 'listDueStudyReviews' | 'recordStudyReview'
  | 'listPendingSuggestions' | 'settlePendingSuggestions' | 'dismissPendingSuggestions' | 'rollbackCausalClosure'
  | 'listProspectiveTriggers' | 'addProspectiveTrigger' | 'resolveProspectiveTrigger'
  | 'snoozeProspectiveTrigger' | 'removeProspectiveTrigger' | 'dismissRippleAlert' | 'resolveConflictPair' | 'loadGraphRecords' | 'correctWithIntent'
> {
  const memoryRemote = ctx.remote.avenloMemory
  const moveOrPromote = async (id: MemoryId, scopePatch: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, never>> => {
    if (sessionId === undefined) {
      await callOptionalMethod(memoryRemote, 'moveOrPromoteOwner', id, scopePatch, signal)
    } else {
      await callOptionalMethod(memoryRemote, 'moveOrPromote', sessionId, id, scopePatch, signal)
    }
    return {}
  }
  return {
    listEscalations: (targetSessionId, signal) => listEscalationsFromCompanion(ctx, targetSessionId ?? sessionId, signal),
    acknowledgeEscalation: (id, signal) => acknowledgeEscalationOnCompanion(ctx, id, signal),
    inspectHealth: async signal =>
      (sessionId === undefined
        ? await callOptionalMethod<MemoryHealthReport>(memoryRemote, 'inspectOwnerHealth', signal)
        : await callOptionalMethod<MemoryHealthReport>(memoryRemote, 'inspectHealth', sessionId, signal))
      ?? emptyMemoryHealthReport(),
    runDreamHygiene: async signal =>
      (sessionId === undefined
        ? await callOptionalMethod<MemoryDreamHygieneResult>(memoryRemote, 'runOwnerDreamHygiene', signal)
        : await callOptionalMethod<MemoryDreamHygieneResult>(memoryRemote, 'runDreamHygiene', sessionId, signal))
      ?? emptyDreamHygieneResult(),
    promoteToGlobal: (id, signal) =>
      moveOrPromote(id, sessionId === undefined ? { scope: { kind: 'global' } } : { scopeKind: 'global' }, signal),
    reverifyRecord: (id, signal) => moveOrPromote(id, {}, signal),
    listDueStudyReviews: (signal, limit = 10) =>
      readDueStudyReviewsFromRemote(memoryRemote, sessionId, limit, signal, ctx.logger),
    recordStudyReview: async (id, rating, signal) => {
      const value = sessionId === undefined
        ? await callOptionalMethod<{ readonly promotedToMastered?: boolean }>(memoryRemote, 'recordOwnerStudyReview', id, rating, signal)
        : await callOptionalMethod<{ readonly promotedToMastered?: boolean }>(memoryRemote, 'recordStudyReview', sessionId, id, rating, signal)
      return pickDefined({ promotedToMastered: value?.promotedToMastered })
    },
    listPendingSuggestions: (targetSessionId, signal) =>
      readPendingSuggestionsFromRemote(memoryRemote, targetSessionId, signal, ctx.logger),
    settlePendingSuggestions: (targetSessionId, signal) =>
      settlePendingSuggestionsOnRemote(memoryRemote, targetSessionId, signal),
    dismissPendingSuggestions: (targetSessionId, signal) =>
      dismissPendingSuggestionsOnRemote(memoryRemote, targetSessionId, signal),
    rollbackCausalClosure: async (targetId, signal) => {
      if (sessionId === undefined) {
        await callOptionalMethod(memoryRemote, 'rollbackOwnerCausalClosure', targetId, signal)
      } else {
        await callOptionalMethod(memoryRemote, 'rollbackCausalClosure', sessionId, targetId, signal)
      }
      return {}
    },
    ...bindMemoryV4EntryActions(memoryRemote, sessionId),
  }
}
