/**
 * 个性化学习工作台（Study Workbench）只读总览聚合、学习逃生舱原子入队与到期复测工具投影。
 * 严格无环：不依赖 `store.ts` 或 `remote.ts`，供 `MemoryStore`、`tools.ts` 与 `remote-backup-helpers.ts` 复用。
 */
import { sanitizeStudySourceRef, STUDY_FIELD_LIMITS } from '@deepseek-ai/dsh-avenlo-contracts'
import type {
  StudyEscapeHatchInput,
  StudyEscapeHatchResult,
  StudyRetentionBand,
  StudySourceRef,
  StudyTopicSummary,
  StudyWorkbenchItem,
  StudyWorkbenchOverview,
} from './study-types.ts'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { refuseDeniedWrite } from './authority.ts'
import { attachSearchRecordRev } from './authority-replacement-guards.ts'
import { memoryId, type MemoryDocument } from './durable.ts'
import { canonicalFact, refuseSecrets } from './evolution.ts'
import {
  advanceFsrsState, computeFsrsRetrievability, computeStudyReviewUrgency,
  createInitialFsrsState, isFsrsTrackedStudyRecord,
} from './fsrs.ts'
import {
  isPlainRecord, newerIsoTimestamp, pickDefined, sliceSafeUtf16, stripUnsafeControlChars,
} from './internal-helpers.ts'
import type { DueStudyReviewItem } from './store-context-renderers.ts'
import { applyEvolution, boundedText } from './store-evolution.ts'
import type { MemoryDraft, MemoryFsrsState, MemoryKind, MemoryRecord } from './types.ts'

const FORBIDDEN_PROTO_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])
const DEFAULT_OVERVIEW_LIMIT = 50
const MAX_OVERVIEW_LIMIT = 200
const FADING_SOON_WINDOW_MS = 48 * 3_600_000
const ESCAPE_HATCH_REVIEW_DELAY_MS = 24 * 3_600_000

export type {
  StudyEscapeHatchInput,
  StudyEscapeHatchResult,
  StudyTopicSummary,
  StudyWorkbenchItem,
  StudyWorkbenchOverview,
}

/** `avenlo_memory_search({ due_study_only: true })` 附带 FSRS 元数据的单条输出记录。 */
export type DueStudySearchDisplayRecord = MemoryRecord & {
  readonly rev?: string
  readonly retrievability: number
  readonly urgency: number
  readonly nextReviewAt: string
}

const round3 = (value: number): number => Math.round(value * 1000) / 1000

function isSafePlainObject(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return false
  return Object.getOwnPropertyNames(value).every(key => !FORBIDDEN_PROTO_KEYS.has(key))
}

/** 校验已清洗的 `StudySourceRef` 字符串字段不含密钥或敏感凭据。 */
export function assertSafeStudySourceRef(ref: StudySourceRef): void {
  if (ref.libraryId !== undefined) refuseSecrets(ref.libraryId)
  if (ref.path !== undefined) refuseSecrets(ref.path)
  if (ref.title !== undefined) refuseSecrets(ref.title)
  if (ref.graphFilePath !== undefined) refuseSecrets(ref.graphFilePath)
  if (ref.nodeId !== undefined) refuseSecrets(ref.nodeId)
}

/** 清洗并校验可选学习错因标签（去控制符、拒绝密钥与拒写意图、UTF-16 代理安全截断至共享上限）。
 * @param raw - 待清洗的原始标签值。
 * @returns 清洗后的非空错因标签，否则返回 `undefined`。
 */
export function sanitizeStudyErrorTag(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = stripUnsafeControlChars(raw).replaceAll(/\s+/gu, ' ').trim()
  if (cleaned.length === 0) return undefined
  refuseSecrets(cleaned)
  refuseDeniedWrite(cleaned)
  const bounded = sliceSafeUtf16(cleaned, STUDY_FIELD_LIMITS.errorTagMaxChars).trim()
  return bounded.length > 0 ? bounded : undefined
}

/**
 * 在活跃学习域记录中按确定性优先级查找既有条目：
 * 1) 精确 `conceptId`；2) 精确 `canonicalFact`；3) 同主题下精确 `errorTag`；
 * 4) 仅当同主题唯一命中且目标未 `mastered`（且无冲突 `errorTag`）时复用。
 * 绝不做短子串碰撞匹配，也不在缺少精确锚点时覆写已掌握条目。
 * @param params - 记忆记录集合与匹配锚点。
 * @returns 命中的既有学习域记录，无唯一可信匹配时返回 `undefined`。
 */
export function findMatchingStudyRecord(params: {
  readonly records: readonly MemoryRecord[]
  readonly topic: string
  readonly conceptId?: string | undefined
  readonly errorTag?: string | undefined
  readonly canonicalText?: string | undefined
}): MemoryRecord | undefined {
  const activeStudy = params.records.filter(row => row.status === 'active' && row.domain === 'study')
  const conceptId = params.conceptId?.trim()
  if (conceptId !== undefined && conceptId.length > 0) {
    const byId = activeStudy.find(row => row.id === conceptId)
    if (byId !== undefined) return byId
  }
  if (params.canonicalText !== undefined && params.canonicalText.length > 0) {
    const byCanonical = activeStudy.find(row => canonicalFact(row.text) === params.canonicalText)
    if (byCanonical !== undefined) return byCanonical
  }
  const topicLower = params.topic.trim().toLocaleLowerCase()
  if (topicLower.length === 0) return undefined
  const topicMatches = activeStudy.filter(row => row.topic?.trim().toLocaleLowerCase() === topicLower)
  const errorTagLower = params.errorTag?.trim().toLocaleLowerCase()
  if (errorTagLower !== undefined && errorTagLower.length > 0) {
    const byTag = topicMatches.find(row => row.errorTag?.trim().toLocaleLowerCase() === errorTagLower)
    if (byTag !== undefined) return byTag
  }
  const singleMatch = topicMatches.length === 1 ? topicMatches[0] : undefined
  if (
    singleMatch !== undefined
    && singleMatch.mastery !== 'mastered'
    && (errorTagLower === undefined || singleMatch.errorTag === undefined)
  ) {
    return singleMatch
  }
  return undefined
}

/** 校验并归一化学习来源锚点，同时合并兼容字段 `graphFilePath` / `sourceDoc` 并执行凭据检测。 */
export function sanitizeAndValidateStudySourceRef(
  rawRef: unknown,
  fallbacks?: { readonly graphFilePath?: unknown; readonly sourceDoc?: unknown },
): StudySourceRef | undefined {
  const merged: Record<string, unknown> = isSafePlainObject(rawRef) ? { ...rawRef } : {}
  if (merged['graphFilePath'] === undefined && typeof fallbacks?.graphFilePath === 'string') {
    merged['graphFilePath'] = fallbacks.graphFilePath
  }
  if (merged['path'] === undefined && typeof fallbacks?.sourceDoc === 'string') {
    merged['path'] = fallbacks.sourceDoc
  }
  const sanitized = sanitizeStudySourceRef(merged)
  if (sanitized === undefined) return undefined
  assertSafeStudySourceRef(sanitized)
  return sanitized
}

function isWorkbenchStudyRecord(record: MemoryRecord, nowMs: number): boolean {
  if (record.status !== 'active' || record.domain !== 'study' || record.mastery === 'resolved') return false
  if (record.expiresAt !== undefined) {
    const expMs = Date.parse(record.expiresAt)
    if (Number.isFinite(expMs) && expMs <= nowMs) return false
  }
  return isFsrsTrackedStudyRecord(record) || record.mastery === 'mastered' || record.fsrs !== undefined
}

/**
 * 从当前活跃学习记录集合构建确定性、只读的个性化学习工作台总览。
 * @param records - 当前活跃记忆记录列表（全局/工作区/会话）。
 * @param options - 可选返回条数上限（默认 50，钳制 1–200）与评估时间戳。
 * @returns 包含汇总计数、保持率分桶、到期队列、错因列表与主题统计的工作台总览。
 */
export function buildStudyWorkbenchOverview(
  records: readonly MemoryRecord[],
  options?: { readonly limit?: number | undefined; readonly nowMs?: number | undefined },
): StudyWorkbenchOverview {
  const nowMs = options?.nowMs !== undefined && Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
  const rawLimit = options?.limit
  const limit = rawLimit !== undefined && Number.isFinite(rawLimit)
    ? Math.min(MAX_OVERVIEW_LIMIT, Math.max(1, Math.trunc(rawLimit)))
    : DEFAULT_OVERVIEW_LIMIT

  let dueNow = 0, fadingSoon = 0, weakOrMisconception = 0, reviewing = 0, mastered = 0
  let critical = 0, fading = 0, consolidating = 0, strong = 0
  const allItems: StudyWorkbenchItem[] = [], dueItems: StudyWorkbenchItem[] = [], misconceptions: StudyWorkbenchItem[] = []
  const topicAgg = new Map<string, { total: number; dueCount: number; sumR: number; weakCount: number; masteredCount: number }>()

  for (const row of records) {
    if (!isWorkbenchStudyRecord(row, nowMs)) continue
    const fsrs = row.fsrs ?? createInitialFsrsState(row.createdAt, row.mastery === 'weak')
    const isMastered = row.mastery === 'mastered', tracked = isFsrsTrackedStudyRecord(row)
    const rawR = computeFsrsRetrievability(fsrs, nowMs)
    const rawUrgency = isMastered ? 0 : computeStudyReviewUrgency(fsrs, nowMs)
    const dueMs = Date.parse(fsrs.nextReviewAt)
    const isDue = tracked && ((Number.isFinite(dueMs) && dueMs <= nowMs) || rawUrgency >= 0.25)
    const isFadingSoon = !isDue && tracked && ((Number.isFinite(dueMs) && dueMs <= nowMs + FADING_SOON_WINDOW_MS) || rawR < 0.9)
    const kind: MemoryKind = row.kind ?? 'weak_concept', mastery = row.mastery ?? 'weak'
    const topic = row.topic?.trim() || '通用学习'
    const isWeakOrMisconception = tracked && (mastery === 'weak' || kind === 'misconception' || kind === 'mistake')
    const safeStabilityDays = Number.isFinite(fsrs.stabilityDays) ? fsrs.stabilityDays : 0
    let retentionBand: StudyRetentionBand
    if (isDue || rawR < 0.7) { critical += 1; retentionBand = 'critical' }
    else if (rawR < 0.85 || isFadingSoon) { fading += 1; retentionBand = 'fading' }
    else if (!isMastered && safeStabilityDays < 21) { consolidating += 1; retentionBand = 'consolidating' }
    else { strong += 1; retentionBand = 'strong' }

    const item: StudyWorkbenchItem = {
      id: row.id, topic, kind, mastery, text: row.text,
      retrievability: round3(rawR), urgency: round3(rawUrgency), retentionBand,
      stabilityDays: safeStabilityDays, difficulty: Number.isFinite(fsrs.difficulty) ? fsrs.difficulty : 5,
      reps: fsrs.reps, lapses: fsrs.lapses,
      nextReviewAt: fsrs.nextReviewAt, updatedAt: newerIsoTimestamp(row.lastUsedAt || row.createdAt, fsrs.lastReviewedAt),
      ...pickDefined({ lastReviewedAt: row.fsrs?.lastReviewedAt, errorTag: row.errorTag, sourceRef: row.sourceRef }),
    }
    allItems.push(item)
    if (isDue) { dueNow += 1; dueItems.push(item) } else if (isFadingSoon) fadingSoon += 1
    if (isWeakOrMisconception) weakOrMisconception += 1
    if (tracked && mastery === 'reviewing') reviewing += 1
    if (isMastered) mastered += 1
    if (tracked && (kind === 'misconception' || kind === 'mistake' || item.errorTag !== undefined)) misconceptions.push(item)

    const agg = topicAgg.get(topic) ?? { total: 0, dueCount: 0, sumR: 0, weakCount: 0, masteredCount: 0 }
    agg.total += 1
    if (isDue) agg.dueCount += 1
    agg.sumR += rawR
    if (isWeakOrMisconception) agg.weakCount += 1
    if (isMastered) agg.masteredCount += 1
    topicAgg.set(topic, agg)
  }

  const sortByUrgency = (a: StudyWorkbenchItem, b: StudyWorkbenchItem): number =>
    b.urgency - a.urgency || a.nextReviewAt.localeCompare(b.nextReviewAt)
    || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)
  dueItems.sort(sortByUrgency)
  allItems.sort(sortByUrgency)
  misconceptions.sort((a, b) =>
    b.urgency - a.urgency || b.lapses - a.lapses || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
  )
  const topics: StudyTopicSummary[] = [...topicAgg.entries()]
    .map(([topic, agg]) => ({
      topic, total: agg.total, dueCount: agg.dueCount,
      avgRetrievability: agg.total > 0 ? round3(agg.sumR / agg.total) : 0,
      weakCount: agg.weakCount, masteredCount: agg.masteredCount,
    }))
    .sort((a, b) =>
      b.dueCount - a.dueCount || b.weakCount - a.weakCount
      || a.avgRetrievability - b.avgRetrievability || a.topic.localeCompare(b.topic),
    )

  return {
    generatedAt: new Date(nowMs).toISOString(),
    counts: { dueNow, fadingSoon, weakOrMisconception, reviewing, mastered, totalTracked: allItems.length },
    buckets: { critical, fading, consolidating, strong },
    dueItems: dueItems.slice(0, limit),
    misconceptions: misconceptions.slice(0, limit),
    topics,
    allItems: allItems.slice(0, limit),
  }
}

/**
 * 在持锁记忆文档上执行学习逃生舱入队：合并已有同主题学习卡或新建约 24 小时后到期的 FSRS-6 复习条目。
 * @param params - 记忆文档、逃生舱输入与评估时间戳。
 * @returns 落盘回执及写入/更新后的记忆记录。
 */
export function applyStudyEscapeHatchInDocument(params: {
  readonly document: MemoryDocument
  readonly input: StudyEscapeHatchInput
  readonly nowMs?: number | undefined
}): { readonly result: StudyEscapeHatchResult; readonly record: MemoryRecord } {
  const { document, input } = params
  if (!isSafePlainObject(input)) throw /* plain-error: invalid caller input boundary */ new Error('memory: invalid study escape hatch input')
  if (typeof input.topic !== 'string') throw /* plain-error: invalid caller input boundary */ new Error('memory: study escape hatch topic must be a string')
  const rawTopic = stripUnsafeControlChars(input.topic).replaceAll(/\s+/gu, ' ').trim()
  if (rawTopic.length === 0) throw /* plain-error: invalid caller input boundary */ new Error('memory: study escape hatch topic must be non-empty')
  refuseSecrets(rawTopic); refuseDeniedWrite(rawTopic)
  const cleanTopic = sliceSafeUtf16(rawTopic, STUDY_FIELD_LIMITS.topicMaxChars).trim()

  let cleanDetail: string | undefined
  if (input.detail !== undefined) {
    if (typeof input.detail !== 'string') throw /* plain-error: invalid caller input boundary */ new Error('memory: study escape hatch detail must be a string')
    const trimmed = stripUnsafeControlChars(input.detail).replaceAll(/\s+/gu, ' ').trim()
    if (trimmed.length > 0) {
      refuseSecrets(trimmed); refuseDeniedWrite(trimmed)
      cleanDetail = sliceSafeUtf16(trimmed, STUDY_FIELD_LIMITS.detailMaxChars).trim()
    }
  }
  if (input.errorTag !== undefined && typeof input.errorTag !== 'string') {
    throw /* plain-error: invalid caller input boundary */ new Error('memory: study escape hatch errorTag must be a string')
  }
  const cleanErrorTag = sanitizeStudyErrorTag(input.errorTag)
  const cleanSourceRef = sanitizeAndValidateStudySourceRef(input.sourceRef)

  const safeNowMs = params.nowMs !== undefined && Number.isFinite(params.nowMs) ? params.nowMs : Date.now()
  const nowIso = new Date(safeNowMs).toISOString()
  const tomorrowIso = new Date(safeNowMs + ESCAPE_HATCH_REVIEW_DELAY_MS).toISOString()
  const suffix = cleanDetail !== undefined ? `（${cleanDetail}）` : ''
  const newText = cleanErrorTag !== undefined
    ? `对 ${cleanTopic} 存在概念误区（${cleanErrorTag}）${suffix}，已加入明日复习`
    : `对 ${cleanTopic} 触发学习逃生舱查看解析${suffix}，已加入明日复习`
  refuseSecrets(newText); refuseDeniedWrite(newText); boundedText(newText, 4096, 'memory text')

  const conceptId = typeof input.conceptId === 'string' && input.conceptId.trim().length > 0
    ? input.conceptId.trim() : undefined
  const existing = findMatchingStudyRecord({
    records: document.records,
    topic: cleanTopic,
    conceptId,
    errorTag: cleanErrorTag,
    canonicalText: canonicalFact(newText),
  })

  if (existing !== undefined) {
    const baseFsrs = existing.fsrs === undefined
      ? createInitialFsrsState(nowIso, true)
      : advanceFsrsState(existing.fsrs, 1, nowIso).fsrs
    const scheduledFsrs: MemoryFsrsState = { ...baseFsrs, lastReviewedAt: nowIso, nextReviewAt: tomorrowIso }
    existing.fsrs = scheduledFsrs
    existing.mastery = 'weak'
    existing.lastUsedAt = nowIso
    if (cleanErrorTag !== undefined) { existing.errorTag = cleanErrorTag; existing.kind = 'misconception' }
    else if (existing.kind === 'reviewed_concept' || existing.kind === 'template') existing.kind = 'weak_concept'
    if (cleanSourceRef !== undefined) existing.sourceRef = cleanSourceRef
    return {
      record: existing,
      result: {
        recordId: existing.id, nextReviewAt: scheduledFsrs.nextReviewAt,
        retrievability: round3(computeFsrsRetrievability(scheduledFsrs, safeNowMs)), created: false,
      },
    }
  }

  const scheduledFsrs: MemoryFsrsState = { ...createInitialFsrsState(nowIso, true), nextReviewAt: tomorrowIso }
  const draft: MemoryDraft = {
    id: memoryId(randomUUID()),
    category: 'user_fact',
    text: newText,
    scope: { kind: 'global' },
    domain: 'study',
    kind: cleanErrorTag !== undefined ? 'misconception' : 'weak_concept',
    topic: cleanTopic,
    mastery: 'weak',
    facets: [`study/${cleanTopic}`],
    trustTier: 'T0_OWNER',
    tier: 'long_term',
    reusableKind: 'preference',
    fsrs: scheduledFsrs,
    createdAt: nowIso,
    source: {
      kind: 'owner-ui',
      operationId: `study-escape-hatch:${randomUUID().slice(0, 8)}`,
      detail: '学习逃生舱加入明日复习',
      nature: 'reported',
    },
    ...pickDefined({ errorTag: cleanErrorTag, sourceRef: cleanSourceRef }),
  }
  const record = applyEvolution(document, draft, 'study-escape-hatch', undefined, true)
  return {
    record,
    result: {
      recordId: record.id, nextReviewAt: scheduledFsrs.nextReviewAt,
      retrievability: round3(computeFsrsRetrievability(scheduledFsrs, safeNowMs)), created: true,
    },
  }
}

/**
 * 将到期学习复习队列投影为 `avenlo_memory_search({ due_study_only: true })` 的结构化展示记录列表。
 * @param items - `store.listDueStudyReviews` 返回的到期条目与紧迫度列表。
 * @param isCodeDrifted - 代码漂移检测闭包。
 * @param nowMs - 可选评估时间戳。
 * @returns 携带 `rev`、`retrievability`、`urgency`、`nextReviewAt`、`errorTag`、`sourceRef` 的展示记录数组。
 */
export function formatDueStudySearchRecords(
  items: readonly DueStudyReviewItem[],
  isCodeDrifted: (record: MemoryRecord) => boolean,
  nowMs = Date.now(),
): DueStudySearchDisplayRecord[] {
  return items.map(({ record, urgency }) => {
    const fsrs = record.fsrs ?? createInitialFsrsState(record.createdAt, record.mastery === 'weak')
    return {
      ...attachSearchRecordRev(record, isCodeDrifted(record)),
      retrievability: round3(computeFsrsRetrievability(fsrs, nowMs)),
      urgency: round3(urgency),
      nextReviewAt: fsrs.nextReviewAt,
    }
  })
}
