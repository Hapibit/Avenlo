/**
 * Read-only Cordis bridge from `avenlo/pedagogy-transfer-check` to reviewable study memory drafts.
 * Keeps `avenlo-memory` strictly decoupled from `avenlo-practice` while staging idempotent,
 * UTF-8 byte-bounded, secret-scrubbed pending drafts (`draftReason: 'tool-derived'`) that never
 * mutate active memories without explicit user approval.
 */
import { SessionId } from '@deepseek-ai/dsh-session'
import { refuseDeniedWrite } from './authority.ts'
import { isPetEphemeralSession } from './cues.ts'
import { literal as normalized, refuseSecrets } from './evolution.ts'
import { advanceFsrsState, createInitialFsrsState } from './fsrs.ts'
import { effectiveRecordDomain } from './store-evolution.ts'
import type { MemoryDraft, MemoryId, MemoryProposal, MemoryRecord, MemoryScope, MemoryView } from './types.ts'

/** Tag marking study drafts/records originated by practice transfer-check events. */
export const PEDAGOGY_TRANSFER_TAG = 'practice-transfer-check'

/** Leave headroom under `MemoryStore`'s 256-draft ceiling for owner-initiated drafts. */
const MAX_AUTO_STAGED_PENDING_DRAFTS = 240

const MAX_PROTECTED_PATHS = 8
const MAX_INCOMING_LIST_ITEMS = 256
const MAX_PATH_BYTES = 128
const MAX_TOPIC_BYTES = 48
const MAX_DRAFT_TEXT_BYTES = 1024
const MAX_SESSION_ID_CHARS = 128

/** Machine-readable failure reason matching `avenlo-practice`'s verification failure taxonomy. */
export type PedagogyTransferFailureReason =
  | 'test-failed'
  | 'test-threw'
  | 'background-promoted'
  | 'tampered'
  | 'snapshot-overflow'

/** Structural event payload matching `avenlo-practice`'s `'avenlo/pedagogy-transfer-check'` broadcast. */
export interface PedagogyTransferCheckInput {
  readonly sessionId: SessionId
  readonly workspaceRoot: string
  readonly command: string
  readonly verifiedAt: string
  readonly passed: boolean
  readonly outcome: 'clean_pass' | 'assisted_pass' | 'partial_pass' | 'failed' | 'tampered'
  readonly suggestedFsrsRating: 1 | 2 | 3 | 4
  readonly suggestedFsrsLabel: 'again' | 'hard' | 'good' | 'easy'
  readonly hintsUsed: number
  readonly consecutiveFailures: number
  readonly protectedPaths: readonly string[]
  readonly remainingHumanSlotCount: number
  readonly allHumanSlotsCompleted: boolean
  readonly topicSummary: string
  readonly slotSummaries: readonly {
    readonly filePath: string
    readonly remainingHumanSlotIds: readonly string[]
    readonly aiSlotIds: readonly string[]
  }[]
  readonly failureReason?: PedagogyTransferFailureReason
  readonly shouldScheduleTransferCheck: boolean
}

/** Validated, secret-checked transfer-check event ready for locked proposal or FSRS review planning. */
export interface ParsedPedagogyTransferCheck {
  readonly sessionId: SessionId
  readonly verifiedAt: string
  readonly passed: boolean
  readonly outcome: 'clean_pass' | 'assisted_pass' | 'partial_pass' | 'failed'
  readonly suggestedFsrsRating: 1 | 2 | 3 | 4
  readonly hintsUsed: number
  readonly consecutiveFailures: number
  readonly protectedPaths: readonly string[]
  readonly remainingHumanSlotCount: number
}

/** Planned reviewable draft proposal ready for locked staging into `document.drafts`. */
export interface PlannedPedagogyTransferDraft {
  readonly dedupeKey: string
  readonly proposal: MemoryProposal
  readonly draftReason: 'tool-derived'
}

/** Planned direct FSRS study-review update or reviewable replacement/new study draft. */
export type PlannedPedagogyTransferOutcome =
  | {
    readonly kind: 'review'
    readonly recordId: MemoryId
    readonly rating: 1 | 2 | 3 | 4
    readonly dedupeKey: string
  }
  | {
    readonly kind: 'draft'
    readonly draft: PlannedPedagogyTransferDraft
  }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sanitizeSingleLine(value: string): string {
  return value.replaceAll(/[\x00-\x1f\x7f]/gu, ' ').replaceAll(/\s+/gu, ' ').trim()
}

function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  let bytes = 0
  let out = ''
  for (const cp of value) {
    const nextBytes = Buffer.byteLength(cp, 'utf8')
    if (bytes + nextBytes > maxBytes) break
    out += cp
    bytes += nextBytes
  }
  return out
}

function isSafeText(value: string): boolean {
  try {
    refuseSecrets(value)
    refuseDeniedWrite(value)
    return true
  } catch {
    return false
  }
}

function sanitizeRelativePath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = sanitizeSingleLine(raw).replaceAll('\\', '/').replace(/^\.\//u, '')
  if (clean.length === 0 || Buffer.byteLength(clean, 'utf8') > MAX_PATH_BYTES) return undefined
  if (clean.startsWith('/') || clean.startsWith('~') || /^[a-z]:/iu.test(clean)) return undefined
  const segments = clean.split('/').filter(Boolean)
  if (segments.length === 0 || segments.some(seg => seg === '..' || seg === '.')) return undefined
  const joined = segments.join('/')
  return Buffer.byteLength(joined, 'utf8') <= MAX_PATH_BYTES ? joined : undefined
}

function extractBasename(relPath: string): string {
  const parts = relPath.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? relPath
}

function extractTopicStem(paths: readonly string[]): string {
  for (const relPath of paths) {
    const base = extractBasename(relPath)
    const stem = base.replace(/\.[^.]+$/u, '').trim()
    const bounded = truncateUtf8Bytes(stem, MAX_TOPIC_BYTES).trim()
    if (bounded.length >= 2) {
      return bounded
    }
  }
  return 'practice-core'
}

function formatPathLabel(paths: readonly string[]): string {
  if (paths.length === 0) return '受保护核心代码'
  const basenames = paths.map(extractBasename)
  const shown = basenames.slice(0, 3).join('、')
  return basenames.length > 3 ? `${shown} 等 ${String(basenames.length)} 个文件` : shown
}

function sameScope(left: MemoryScope | undefined, right: MemoryScope): boolean {
  const normalizedLeft: MemoryScope = left ?? { kind: 'global' }
  if (normalizedLeft.kind !== right.kind) return false
  if (normalizedLeft.kind === 'global') return true
  if (normalizedLeft.kind === 'workspace' && right.kind === 'workspace') {
    return normalizedLeft.workspaceId === right.workspaceId
  }
  if (normalizedLeft.kind === 'session' && right.kind === 'session') {
    return normalizedLeft.sessionId === right.sessionId
  }
  return false
}

function scopeKeyOf(scope: MemoryScope): string {
  if (scope.kind === 'workspace') return `workspace:${scope.workspaceId}`
  if (scope.kind === 'session') return `session:${scope.sessionId}`
  return 'global'
}

function outcomeBucketOfRecord(record: Pick<MemoryRecord, 'kind' | 'mastery'>): 'failed' | 'passed' {
  if (record.mastery === 'mastered' || record.mastery === 'resolved' || record.mastery === 'reviewing') {
    return 'passed'
  }
  if (record.mastery === 'weak') {
    return 'failed'
  }
  return record.kind === 'mistake' ? 'failed' : 'passed'
}

function parseNonNegativeInt(value: unknown, fallback = -1): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return fallback
  return value
}

/**
 * Compute the session-level suppression key for a validated transfer-check event in `view`.
 * Prevents re-staging the exact same `(scope, topic, outcomeBucket)` within the same session
 * after a user dismisses or confirms it.
 * @param payload - Validated transfer-check event payload.
 * @param view - Current session and optional workspace scope view.
 * @returns Deterministic session suppression key string.
 */
export function computePedagogySuppressionKey(
  payload: ParsedPedagogyTransferCheck,
  view: MemoryView,
): string {
  const scope: MemoryScope = view.workspaceId !== undefined
    ? { kind: 'workspace', workspaceId: view.workspaceId }
    : { kind: 'session', sessionId: payload.sessionId }
  const topic = extractTopicStem(payload.protectedPaths).toLowerCase()
  const outcomeBucket: 'failed' | 'passed' = payload.passed ? 'passed' : 'failed'
  return `${scopeKeyOf(scope)}|${topic}|${outcomeBucket}`
}

/**
 * Validate an untrusted `'avenlo/pedagogy-transfer-check'` payload fail-closed.
 * Enforces full pass/fail invariants and scans all untrusted strings for secrets or denied-write
 * markers before any bounding or truncation.
 * @param raw - Untrusted incoming pedagogy transfer-check payload.
 * @returns Normalized payload when valid; otherwise `undefined`.
 */
export function parsePedagogyTransferCheckPayload(raw: unknown): ParsedPedagogyTransferCheck | undefined {
  if (!isPlainObject(raw)) return undefined

  const rawSessionId = typeof raw['sessionId'] === 'string' ? raw['sessionId'].trim() : ''
  if (rawSessionId.length === 0 || rawSessionId.length > MAX_SESSION_ID_CHARS || isPetEphemeralSession(rawSessionId)) {
    return undefined
  }
  if (/[\x00-\x08\x0e-\x1f\x7f\s]/u.test(rawSessionId)) return undefined

  const passed = raw['passed']
  if (typeof passed !== 'boolean') return undefined

  const outcome = raw['outcome']
  if (outcome === 'tampered' || raw['failureReason'] === 'tampered') return undefined

  const allHumanSlotsCompleted = raw['allHumanSlotsCompleted']
  if (typeof allHumanSlotsCompleted !== 'boolean') return undefined

  const consecutiveFailures = parseNonNegativeInt(raw['consecutiveFailures'])
  const remainingHumanSlotCount = parseNonNegativeInt(raw['remainingHumanSlotCount'])
  if (consecutiveFailures < 0 || remainingHumanSlotCount < 0) return undefined

  const rawRating = raw['suggestedFsrsRating']
  if (rawRating !== 1 && rawRating !== 2 && rawRating !== 3 && rawRating !== 4) {
    return undefined
  }

  if (passed) {
    if (outcome === 'partial_pass') {
      if (
        typeof raw['shouldScheduleTransferCheck'] !== 'boolean'
        || allHumanSlotsCompleted
        || consecutiveFailures !== 0
        || remainingHumanSlotCount === 0
        || raw['failureReason'] !== undefined
        || rawRating !== 2
      ) {
        return undefined
      }
    } else if (outcome === 'clean_pass' || outcome === 'assisted_pass') {
      if (
        raw['shouldScheduleTransferCheck'] !== true
        || !allHumanSlotsCompleted
        || consecutiveFailures !== 0
        || remainingHumanSlotCount !== 0
        || raw['failureReason'] !== undefined
        || rawRating === 1
      ) {
        return undefined
      }
    } else {
      return undefined
    }
  } else {
    if (
      raw['shouldScheduleTransferCheck'] !== true
      || outcome !== 'failed'
      || consecutiveFailures < 2
      || rawRating !== 1
    ) {
      return undefined
    }
  }

  const rawVerifiedAt = raw['verifiedAt']
  if (typeof rawVerifiedAt !== 'string' || rawVerifiedAt.trim().length === 0) return undefined
  const parsedMs = Date.parse(rawVerifiedAt)
  if (!Number.isFinite(parsedMs)) return undefined
  const verifiedAt = new Date(parsedMs).toISOString()

  const rawTopicSummary = raw['topicSummary']
  if (typeof rawTopicSummary === 'string' && rawTopicSummary.trim().length > 0 && !isSafeText(rawTopicSummary)) {
    return undefined
  }
  const rawCommand = raw['command']
  if (typeof rawCommand === 'string' && rawCommand.trim().length > 0 && !isSafeText(rawCommand)) {
    return undefined
  }

  const rawPaths: unknown[] = Array.isArray(raw['protectedPaths']) ? raw['protectedPaths'] : []
  const rawSlotSummaries: unknown[] = Array.isArray(raw['slotSummaries']) ? raw['slotSummaries'] : []
  if (rawPaths.length > MAX_INCOMING_LIST_ITEMS || rawSlotSummaries.length > MAX_INCOMING_LIST_ITEMS) {
    return undefined
  }

  const pathCandidates: unknown[] = []
  for (const item of rawPaths) {
    if (typeof item === 'string' && item.trim().length > 0 && !isSafeText(item)) {
      return undefined
    }
    pathCandidates.push(item)
  }

  for (const slot of rawSlotSummaries) {
    if (!isPlainObject(slot)) continue
    const filePath = slot['filePath']
    if (typeof filePath === 'string' && filePath.trim().length > 0) {
      if (!isSafeText(filePath)) return undefined
      pathCandidates.push(filePath)
    }
    for (const slotListKey of ['remainingHumanSlotIds', 'aiSlotIds'] as const) {
      const slotIds = slot[slotListKey]
      if (!Array.isArray(slotIds)) continue
      if (slotIds.length > MAX_INCOMING_LIST_ITEMS) return undefined
      for (const slotId of slotIds) {
        if (typeof slotId === 'string' && slotId.trim().length > 0 && !isSafeText(slotId)) {
          return undefined
        }
      }
    }
  }

  const seenPaths = new Set<string>()
  const protectedPaths: string[] = []
  for (const candidate of pathCandidates) {
    const clean = sanitizeRelativePath(candidate)
    if (clean === undefined || seenPaths.has(clean)) continue
    seenPaths.add(clean)
    protectedPaths.push(clean)
    if (protectedPaths.length >= MAX_PROTECTED_PATHS) break
  }

  return {
    sessionId: SessionId(rawSessionId),
    verifiedAt,
    passed,
    outcome,
    suggestedFsrsRating: rawRating,
    hintsUsed: Math.max(0, parseNonNegativeInt(raw['hintsUsed'], 0)),
    consecutiveFailures,
    protectedPaths,
    remainingHumanSlotCount,
  }
}

function normalizeComparePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^(?:\.\/)+/u, '').replace(/^\/+/u, '').toLowerCase()
}

function globMatchesRelativePath(pattern: string, targetPath: string): boolean {
  const cleanPattern = normalizeComparePath(pattern).replace(/\/+$/u, '')
  const cleanTarget = normalizeComparePath(targetPath)
  if (cleanPattern.length === 0 || cleanTarget.length === 0) return false
  if (cleanPattern === cleanTarget) return true
  if (!/[*?]/u.test(cleanPattern)) return false
  let regexBody = ''
  let i = 0
  while (i < cleanPattern.length) {
    const ch = cleanPattern.charAt(i)
    if (ch === '*') {
      if (cleanPattern[i + 1] === '*') {
        const prevSlash = i === 0 || cleanPattern[i - 1] === '/'
        if (prevSlash && cleanPattern[i + 2] === '/') {
          regexBody += '(?:.+/)?'
          i += 3
          continue
        }
        regexBody += '.*'
        i += 2
        continue
      }
      regexBody += '[^/]*'
      i += 1
      continue
    }
    if (ch === '?') {
      regexBody += '[^/]'
      i += 1
      continue
    }
    regexBody += /[.+^$()|[\]\\{}]/u.test(ch) ? `\\${ch}` : ch
    i += 1
  }
  return new RegExp(`^${regexBody}$`, 'u').test(cleanTarget)
}

function recordMatchesProtectedPaths(
  record: Pick<MemoryRecord, 'globs' | 'anchoredPaths'>,
  protectedPaths: readonly string[],
): boolean {
  if (protectedPaths.length === 0) return false
  for (const anchored of record.anchoredPaths ?? []) {
    const cleanAnchored = normalizeComparePath(anchored)
    if (protectedPaths.some(p => normalizeComparePath(p) === cleanAnchored)) return true
  }
  for (const glob of record.globs ?? []) {
    if (protectedPaths.some(p => globMatchesRelativePath(glob, p))) return true
  }
  return false
}

/**
 * Find the highest-priority active study record matching a validated transfer-check event in `view`.
 * Ranks tagged practice records first, then exact topic matches, then anchored path / glob matches.
 */
function findMatchingPedagogyStudyRecord(params: {
  readonly payload: ParsedPedagogyTransferCheck
  readonly view: MemoryView
  readonly existingActiveRecords: readonly MemoryRecord[]
}): MemoryRecord | undefined {
  const { payload, view, existingActiveRecords } = params
  const scope: MemoryScope = view.workspaceId !== undefined
    ? { kind: 'workspace', workspaceId: view.workspaceId }
    : { kind: 'session', sessionId: payload.sessionId }
  const topicLower = extractTopicStem(payload.protectedPaths).toLowerCase()
  let bestRecord: MemoryRecord | undefined
  let bestTier = Number.POSITIVE_INFINITY

  for (const row of existingActiveRecords) {
    if (row.status !== 'active' || effectiveRecordDomain(row) !== 'study') continue
    const inTargetScope = sameScope(row.scope, scope)
    const rowTopicLower = (row.topic ?? '').trim().toLowerCase()
    const hasTag = row.tags?.includes(PEDAGOGY_TRANSFER_TAG) === true
    const sameTopic = rowTopicLower.length > 0 && rowTopicLower === topicLower
    const pathMatch = recordMatchesProtectedPaths(row, payload.protectedPaths)

    let tier = Number.POSITIVE_INFINITY
    if (inTargetScope && hasTag && sameTopic) tier = 1
    else if (inTargetScope && sameTopic) tier = 2
    else if (sameTopic) tier = 3
    else if (inTargetScope && pathMatch) tier = 4
    else if (pathMatch) tier = 5

    if (tier < bestTier) {
      bestTier = tier
      bestRecord = row
    } else if (
      tier === bestTier
      && bestRecord !== undefined
      && (row.lastUsedAt.localeCompare(bestRecord.lastUsedAt) > 0
        || (row.lastUsedAt === bestRecord.lastUsedAt && row.createdAt.localeCompare(bestRecord.createdAt) > 0))
    ) {
      bestRecord = row
    }
  }
  return bestRecord
}

/**
 * Plan either a direct FSRS `recordStudyReview` update on a matched active study card or a
 * deduplicated, UTF-8 byte-safe, reviewable study draft from a validated transfer-check event.
 * @param params - Validated payload, scope view, existing drafts, and active study records.
 * @returns Planned review update or staged draft outcome, or `undefined` when suppressed/unactionable.
 */
export function planPedagogyTransferOutcome(params: {
  readonly payload: ParsedPedagogyTransferCheck
  readonly view: MemoryView
  readonly existingDrafts: readonly MemoryDraft[]
  readonly existingActiveRecords: readonly MemoryRecord[]
}): PlannedPedagogyTransferOutcome | undefined {
  const { payload, view, existingDrafts, existingActiveRecords } = params
  const scope: MemoryScope = view.workspaceId !== undefined
    ? { kind: 'workspace', workspaceId: view.workspaceId }
    : { kind: 'session', sessionId: payload.sessionId }
  const topicLower = extractTopicStem(payload.protectedPaths).toLowerCase()
  const matchedRecord = findMatchingPedagogyStudyRecord({ payload, view, existingActiveRecords })

  if (payload.outcome === 'partial_pass') {
    if (matchedRecord === undefined) return undefined
    if (existingDrafts.some(draft => draft.replaces === matchedRecord.id)) return undefined
    if (matchedRecord.mastery === 'mastered') return undefined
    return {
      kind: 'review',
      recordId: matchedRecord.id,
      rating: payload.suggestedFsrsRating,
      dedupeKey: `${scopeKeyOf(scope)}|${topicLower}|review|${matchedRecord.id}`,
    }
  }

  if (matchedRecord !== undefined) {
    if (existingDrafts.some(draft => draft.replaces === matchedRecord.id)) return undefined
    const isExactTaggedPractice = matchedRecord.tags?.includes(PEDAGOGY_TRANSFER_TAG) === true
      && (matchedRecord.topic ?? '').trim().toLowerCase() === topicLower
      && sameScope(matchedRecord.scope, scope)
    const outcomeBucket: 'failed' | 'passed' = payload.passed ? 'passed' : 'failed'
    if (isExactTaggedPractice && outcomeBucketOfRecord(matchedRecord) !== outcomeBucket) {
      const planned = buildPedagogyTransferProposal({ payload, view, existingDrafts, existingActiveRecords })
      return planned === undefined ? undefined : { kind: 'draft', draft: planned }
    }
    if (matchedRecord.mastery === 'mastered' && payload.passed && payload.suggestedFsrsRating < 3) {
      return undefined
    }
    return {
      kind: 'review',
      recordId: matchedRecord.id,
      rating: payload.suggestedFsrsRating,
      dedupeKey: `${scopeKeyOf(scope)}|${topicLower}|review|${matchedRecord.id}`,
    }
  }

  const planned = buildPedagogyTransferProposal({ payload, view, existingDrafts, existingActiveRecords })
  return planned === undefined ? undefined : { kind: 'draft', draft: planned }
}

/**
 * Plan a deduplicated, UTF-8 byte-safe, reviewable study draft from a validated transfer-check event.
 * Enforces at most one pending practice draft per `(scope, topic)` and never downgrades an already
 * `mastered` study record on subsequent pass events.
 * @param params - Validated payload, scope view, existing drafts, and active study records.
 * @returns Draft proposal payload when a new study draft should be staged; otherwise `undefined`.
 */
export function buildPedagogyTransferProposal(params: {
  readonly payload: ParsedPedagogyTransferCheck
  readonly view: MemoryView
  readonly existingDrafts: readonly MemoryDraft[]
  readonly existingActiveRecords: readonly MemoryRecord[]
}): PlannedPedagogyTransferDraft | undefined {
  const { payload, view, existingDrafts, existingActiveRecords } = params
  if (payload.outcome === 'partial_pass') return undefined
  if (existingDrafts.length >= MAX_AUTO_STAGED_PENDING_DRAFTS) return undefined

  const scope: MemoryScope = view.workspaceId !== undefined
    ? { kind: 'workspace', workspaceId: view.workspaceId }
    : { kind: 'session', sessionId: payload.sessionId }
  const topic = extractTopicStem(payload.protectedPaths)
  const topicLower = topic.toLowerCase()
  const outcomeBucket: 'failed' | 'passed' = payload.passed ? 'passed' : 'failed'
  const dedupeKey = `${scopeKeyOf(scope)}|${topicLower}|${outcomeBucket}`

  // Keep at most one pending practice transfer-check draft per (scope, topic) so unapproved
  // `failed` and `clean_pass` drafts cannot pile up or conflict simultaneously.
  const existingPendingForTopic = existingDrafts.some(
    draft => draft.draftReason === 'tool-derived'
      && draft.tags?.includes(PEDAGOGY_TRANSFER_TAG) === true
      && sameScope(draft.scope, scope)
      && (draft.topic ?? '').toLowerCase() === topicLower,
  )
  if (existingPendingForTopic) return undefined

  const existingPracticeRecord = existingActiveRecords.find(
    row => row.status === 'active'
      && row.domain === 'study'
      && sameScope(row.scope, scope)
      && row.tags?.includes(PEDAGOGY_TRANSFER_TAG) === true
      && (row.topic ?? '').toLowerCase() === topicLower,
  )

  let replaces: MemoryRecord['id'] | undefined
  if (existingPracticeRecord !== undefined) {
    const existingBucket = outcomeBucketOfRecord(existingPracticeRecord)
    if (existingBucket === outcomeBucket) return undefined
    const pendingReplacementExists = existingDrafts.some(
      draft => draft.draftReason === 'tool-derived' && draft.replaces === existingPracticeRecord.id,
    )
    if (pendingReplacementExists) return undefined
    replaces = existingPracticeRecord.id
  }

  const pathLabel = formatPathLabel(payload.protectedPaths)
  const slotSuffix = payload.remainingHumanSlotCount > 0
    ? `（仍有 ${String(payload.remainingHumanSlotCount)} 个受保护槽位未完成）`
    : ''
  const rawText = payload.outcome === 'failed'
    ? `编程练习卡点（${pathLabel}）：受保护核心实现连续 ${String(payload.consecutiveFailures)} 次验证未通过${slotSuffix}，建议加入复习计划并在间隔后独立复测。`
    : payload.outcome === 'assisted_pass'
      ? `编程练习巩固（${pathLabel}）：已在提示辅助下完成全部受保护槽位并通过验证，建议在间隔期后做一次脱离提示的独立复测。`
      : `编程练习迁移复测（${pathLabel}）：已独立完成全部受保护槽位并通过验证，建议在间隔期后做一次变式复测巩固长期掌握。`
  const text = truncateUtf8Bytes(rawText, MAX_DRAFT_TEXT_BYTES)

  if (text.length === 0 || !isSafeText(text)) return undefined

  const normText = normalized(text)
  if (existingDrafts.some(draft => sameScope(draft.scope, scope) && normalized(draft.text) === normText)) {
    return undefined
  }
  if (existingActiveRecords.some(row => row.status === 'active' && sameScope(row.scope, scope) && normalized(row.text) === normText)) {
    return undefined
  }

  const fsrs = existingPracticeRecord?.fsrs !== undefined
    ? advanceFsrsState(existingPracticeRecord.fsrs, payload.suggestedFsrsRating, payload.verifiedAt).fsrs
    : payload.outcome === 'failed'
      ? createInitialFsrsState(payload.verifiedAt, true)
      : advanceFsrsState(undefined, payload.suggestedFsrsRating, payload.verifiedAt).fsrs

  const studyFacet = truncateUtf8Bytes(`study/${topic}`, 64)
  const facets = studyFacet.length > 'study/'.length ? [...new Set(['study', studyFacet])] : ['study']

  const proposal: MemoryProposal = {
    category: 'user_fact',
    text,
    scope,
    domain: 'study',
    kind: payload.passed ? 'weak_concept' : 'mistake',
    topic,
    mastery: payload.passed ? 'reviewing' : 'weak',
    ...(payload.protectedPaths.length > 0 ? { globs: [...payload.protectedPaths] } : {}),
    facets,
    tags: [PEDAGOGY_TRANSFER_TAG, payload.outcome],
    contextCondition: 'study',
    trustTier: 'T2_CONSOLIDATED',
    fsrs,
    ...(replaces === undefined ? {} : { replaces }),
    source: {
      sessionId: payload.sessionId,
      seqs: [],
      detail: payload.passed ? '编程练习复测建议' : '编程练习错题提醒',
      nature: 'observed',
    },
  }

  return {
    dedupeKey,
    proposal,
    draftReason: 'tool-derived',
  }
}
