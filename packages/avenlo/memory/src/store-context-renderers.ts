/** 记忆存储的近期要点、语音摘要、桌宠短摘与学习到期复习纯渲染器（严格单向无环，供 `store-context.ts` 复用并重导出）。 */
import { STUDY_FIELD_LIMITS } from '@deepseek-ai/dsh-avenlo-contracts'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { isProjectMemoryText, isStudyMemoryText } from './confirmation-policy.ts'
import type { MemoryDocument } from './durable.ts'
import {
  defaultScope, literal as normalized, needsSensitiveConfirmation, recordVisible, refuseSecrets,
} from './evolution.ts'
import { computeStudyReviewUrgency, createInitialFsrsState, isFsrsTrackedStudyRecord } from './fsrs.ts'
import { escapeXmlAngles, safeXmlJson, sliceSafeUtf16, stripUnsafeControlChars } from './internal-helpers.ts'
import {
  isQqBridgedMemoryRecord, selectBalancedPetDigestItems, type PetDigestScoredCandidate,
} from './owner-global-recall.ts'
import { computeEbbinghausScore, effectiveRecordDomain, isSessionSource } from './store-evolution.ts'
import type {
  MemoryCue, MemoryDomain, MemoryId, MemoryPetDigestItem, MemoryPetDigestOptions,
  MemoryPreference, MemoryRecord, MemorySource, MemoryView, RecentNote,
} from './types.ts'

/** 学习域到期复习条目与 FSRS-6 反向紧迫度。 */
export interface DueStudyReviewItem {
  /** 待复习的学习域记忆记录。 */
  readonly record: MemoryRecord
  /** FSRS-6 反向紧迫度（`1 - R(t)`）。 */
  readonly urgency: number
}

/**
 * 判断两段文本在字面规范化后是否完全等价（用于防复述泄露与去重）。
 * @param text - 待校验文本。
 * @param fact - 已知事实正文。
 * @returns 规范化后非空且完全相等时返回 true。
 */
export function copies(text: string, fact: string): boolean {
  const note = normalized(text)
  const known = normalized(fact)
  return known.length > 0 && note === known
}

/**
 * 判断两个来源是否指向同一会话且存在重叠的事件序号。
 * @param first - 第一个记忆来源。
 * @param second - 第二个记忆来源。
 * @returns 均为同会话来源且序号有交集时返回 true。
 */
export function sameSource(first: MemorySource, second: MemorySource): boolean {
  if (!isSessionSource(first) || !isSessionSource(second)) return false
  return first.sessionId === second.sessionId && first.seqs.some(seq => second.seqs.includes(seq))
}

/**
 * 将近期要点列表格式化为 `<recent_memory>` XML 包装块。
 * @param notes - 待格式化的近期要点序列。
 * @returns 非空时返回 XML 包装文本，否则返回空字符串。
 */
export function formatRecentContextText(notes: readonly RecentNote[]): string {
  if (notes.length === 0) return ''
  return `<recent_memory>\n${safeXmlJson(notes.map(note => ({ at: note.at.slice(0, 10), text: note.text })))}\n</recent_memory>`
}

/**
 * 从已渲染的 `<core_memory>` XML 块提取所有条目正文集合，供 `<recent_memory>` 去重排除。
 * @param coreText - `<core_memory>` 渲染文本（可包含附带 `<memory_index>`）。
 * @returns 去空白后的核心记忆正文集合。
 */
export function extractCoreMemoryTexts(coreText: string): Set<string> {
  const texts = new Set<string>()
  const jsonText = /<core_memory>\s*([\s\S]*?)\s*<\/core_memory>/u.exec(coreText)?.[1]?.trim()
  if (jsonText === undefined || jsonText.length === 0) return texts
  try {
    const parsed: unknown = JSON.parse(jsonText)
    if (!Array.isArray(parsed)) return texts
    for (const entry of parsed) {
      if (typeof entry !== 'object' || entry === null) continue
      const text = (entry as { readonly text?: unknown }).text
      if (typeof text === 'string' && text.trim().length > 0) texts.add(text.trim())
    }
  } catch {
    return texts
  }
  return texts
}

/**
 * 渲染当前会话可见的 `<recent_memory>` 投影，自动剔除当前表面窗口内重复来源、已渲染核心事实与被排除领域的条目。
 * @param params - 近期要点渲染参数（含已裁剪要点、活跃记录查找、会话可见序号、已渲染核心排除集与字节预算）。
 * @returns 有界的 `<recent_memory>` 文本块；为空时返回空字符串。
 */
export function renderRecentContext(params: {
  readonly boundedNotes: readonly RecentNote[]
  readonly getActiveRecord: (id: MemoryId) => MemoryRecord | undefined
  readonly sessionId: SessionId
  readonly visible: ReadonlySet<number>
  readonly view: MemoryView
  readonly maxBytes?: number | undefined
  readonly excludeDomains?: readonly MemoryDomain[] | undefined
  readonly excludeTexts?: ReadonlySet<string> | undefined
}): string {
  const { boundedNotes, getActiveRecord, sessionId, visible, view, maxBytes, excludeDomains, excludeTexts } = params
  if (maxBytes !== undefined && maxBytes <= 0) return ''
  const excludeSet = excludeDomains !== undefined && excludeDomains.length > 0
    ? new Set<MemoryDomain>(excludeDomains)
    : undefined
  const excludeNormalized = excludeTexts !== undefined && excludeTexts.size > 0
    ? new Set<string>([...excludeTexts].map(text => normalized(text)).filter(Boolean))
    : undefined
  const filtered = boundedNotes.filter((note) => {
    if (note.sharing === 'session' && note.source.sessionId !== sessionId) return false
    if (note.workspaceId !== undefined && note.workspaceId !== view.workspaceId) return false
    if (excludeTexts !== undefined && excludeTexts.size > 0) {
      const trimmedNote = note.text.trim()
      if (excludeTexts.has(trimmedNote) || (excludeNormalized !== undefined && excludeNormalized.has(normalized(note.text)))) {
        return false
      }
    }
    if (!(note.memoryIds ?? []).every((id) => {
      const row = getActiveRecord(id)
      if (row === undefined || !recordVisible(row, view)) return false
      if (excludeSet !== undefined && excludeSet.has(effectiveRecordDomain(row))) return false
      return true
    })) return false
    if (excludeSet !== undefined) {
      if (excludeSet.has('study') && isStudyMemoryText(note.text)) return false
      if (excludeSet.has('project') && isProjectMemoryText(note.text)) return false
    }
    return note.source.sessionId !== sessionId || !note.source.seqs.some(seq => visible.has(seq))
  })
  if (maxBytes === undefined) return formatRecentContextText(filtered)
  const trimmed = [...filtered]
  while (trimmed.length > 0 && Buffer.byteLength(formatRecentContextText(trimmed), 'utf8') > maxBytes) {
    trimmed.shift()
  }
  return formatRecentContextText(trimmed)
}

/**
 * 从当前可见有效记录生成实时语音会话所需的有界多行摘要，按置顶、重要度、纠偏、创建时间与标识排序。
 * @param approvedRecords - 当前视图下可见的有效记录列表。
 * @param preferences - 当前排序偏好列表。
 * @param maxItems - 最多注入的条目数。
 * @param maxChars - 最多占用的字符预算。
 * @param now - 当前时间戳（毫秒），默认取系统当前时间。
 * @returns 多行有界记忆列表；无有效条目时返回空字符串。
 */
export function renderVoiceSummaryFromRecords(
  approvedRecords: readonly MemoryRecord[],
  preferences: readonly MemoryPreference[],
  maxItems: number,
  maxChars: number,
  now = Date.now(),
): string {
  if (maxItems <= 0 || maxChars <= 0) return ''
  const prefs = new Map(preferences.map(item => [item.factId, item]))
  const records = approvedRecords.filter(
    row => (row.expiresAt === undefined || Date.parse(row.expiresAt) > now)
      && row.source.nature !== 'fictional' && row.mastery !== 'mastered' && row.mastery !== 'resolved'
      && row.domain !== 'project' && row.domain !== 'study',
  )
  if (records.length === 0) return ''
  records.sort((first, second) => {
    const firstPref = prefs.get(first.factId)
    const secondPref = prefs.get(second.factId)
    const pinDiff = Number(secondPref?.pinned === true) - Number(firstPref?.pinned === true)
    if (pinDiff !== 0) return pinDiff
    const importanceDiff = (secondPref?.importance ?? 0) - (firstPref?.importance ?? 0)
    if (importanceDiff !== 0) return importanceDiff
    const feedbackDiff = Number(second.kind === 'feedback') - Number(first.kind === 'feedback')
    if (feedbackDiff !== 0) return feedbackDiff
    const createdDiff = second.createdAt.localeCompare(first.createdAt)
    return createdDiff !== 0 ? createdDiff : first.id.localeCompare(second.id)
  })
  const lines: string[] = []
  let total = 0
  for (const row of records.slice(0, maxItems)) {
    const cleaned = stripUnsafeControlChars(row.text).replaceAll(/\s+/gu, ' ').trim()
    if (!cleaned) continue
    const snippet = escapeXmlAngles(sliceSafeUtf16(cleaned, 120))
    const line = `- [${row.category}] ${snippet}`
    const nextTotal = total + (lines.length > 0 ? 1 : 0) + line.length
    if (nextTotal > maxChars) break
    lines.push(line)
    total = nextTotal
  }
  return lines.join('\n')
}

/** 仅从已核准全局记忆及未巩固安全线索提取供桌宠使用的脱敏短摘，并计算最早失效时间戳。 */
export function buildPetDigestSnapshot(params: {
  readonly approvedRecords: readonly MemoryRecord[]
  readonly memories: MemoryDocument
  readonly preferences: readonly MemoryPreference[]
  readonly unconsolidatedCues?: readonly MemoryCue[] | undefined
  readonly now?: number | undefined
  readonly options?: MemoryPetDigestOptions | undefined
}): { readonly items: readonly MemoryPetDigestItem[]; readonly nextStaleAt: number } {
  const { approvedRecords, memories, preferences, unconsolidatedCues, now = Date.now(), options } = params
  const safeNow = Number.isFinite(now) ? now : Date.now()
  const rawMax = options?.maxItems
  const maxItems = rawMax !== undefined && Number.isFinite(rawMax)
    ? Math.min(12, Math.max(1, Math.trunc(rawMax)))
    : 3
  const rawWindow = options?.windowDays
  const windowDays = rawWindow !== undefined && Number.isFinite(rawWindow)
    ? Math.min(30, Math.max(1, Math.trunc(rawWindow)))
    : 7
  const windowMs = windowDays * 86_400_000
  let nextStaleAt = Number.POSITIVE_INFINITY
  const trackStaleAt = (candidateAt: number) => {
    if (Number.isFinite(candidateAt) && candidateAt > safeNow && candidateAt < nextStaleAt) {
      nextStaleAt = candidateAt
    }
  }
  const prefs = new Map(preferences.map(item => [item.factId, item]))
  const isSafeText = (text: string, detail = ''): boolean => {
    if (needsSensitiveConfirmation(text, detail)) return false
    try {
      refuseSecrets(text)
      if (detail.length > 0) refuseSecrets(detail)
      return true
    } catch {
      return false
    }
  }
  const cleanDigestText = (raw: string): string =>
    sliceSafeUtf16(
      stripUnsafeControlChars(raw).replaceAll(/<\/?[\w:-]+>/gu, ' ').replaceAll(/\s+/gu, ' ').trim(),
      60,
    )

  const candidates: PetDigestScoredCandidate[] = []
  for (const row of approvedRecords) {
    if (row.scope.kind !== 'global' || row.category === 'ai_background' || row.source.nature === 'fictional') continue
    if (row.domain === 'project' || row.domain === 'study' || row.kind === 'feedback') continue
    if (row.mastery === 'mastered' || row.mastery === 'resolved') continue
    if (row.expiresAt !== undefined) {
      const expMs = Date.parse(row.expiresAt)
      if (expMs <= safeNow) continue
      trackStaleAt(expMs)
    }
    const anchorStr = row.lastUsedAt || row.createdAt
    const anchorMs = Date.parse(anchorStr)
    if (!Number.isFinite(anchorMs) || safeNow - anchorMs > windowMs) continue
    trackStaleAt(anchorMs + windowMs + 1)
    if (!isSafeText(row.text, row.source.detail)) continue
    const clean = cleanDigestText(row.text)
    if (clean.length < 2) continue
    const kind: MemoryPetDigestItem['kind'] = /约定|答应|下次|明天|周末|待续|一起|\b(?:promise|next time|tomorrow|weekend|continue)\b/iu.test(clean)
      ? 'promise'
      : row.category === 'shared_experience' || /探索|研究|排查|重构|架构|实验|学习/u.test(clean) ? 'topic' : 'habit'
    const pinned = prefs.get(row.factId)?.pinned === true
    candidates.push({
      item: { id: row.id, kind, category: row.category, text: clean, summary: clean, updatedAt: anchorStr },
      score: computeEbbinghausScore(row, pinned, safeNow) * (kind === 'promise' ? 1.25 : kind === 'topic' ? 1.15 : 1),
      isQqBridged: isQqBridgedMemoryRecord(row),
    })
  }

  if (candidates.length < maxItems && unconsolidatedCues !== undefined && !memories.cautious) {
    const blockedRecords = memories.records.filter(row => row.status !== 'active' || row.scope.kind !== 'global')
    const pendingDrafts = memories.drafts
    for (const cue of unconsolidatedCues) {
      if (cue.kind !== 'promise' && cue.kind !== 'blocker') continue
      if (cue.kind === 'blocker' && (isProjectMemoryText(cue.snippet) || isStudyMemoryText(cue.snippet))) continue
      const cueMs = Date.parse(cue.at)
      if (!Number.isFinite(cueMs) || safeNow - cueMs > windowMs) continue
      trackStaleAt(cueMs + windowMs + 1)
      if (/仅本会话/u.test(cue.snippet)) continue
      if (cue.kind !== 'promise' && defaultScope(cue.snippet, { sessionId: cue.sessionId }).kind !== 'global') continue
      if (!isSafeText(cue.snippet)) continue
      if (
        blockedRecords.some(row => copies(cue.snippet, row.text))
        || pendingDrafts.some(draft => copies(cue.snippet, draft.text))
      ) continue
      const clean = cleanDigestText(cue.snippet)
      if (clean.length < 2 || candidates.some(existing => normalized(existing.item.text) === normalized(clean))) continue
      candidates.push({
        item: {
          id: `cue:${cue.id}`,
          kind: cue.kind === 'promise' ? 'promise' : 'topic',
          category: 'cue',
          text: clean,
          summary: clean,
          updatedAt: cue.at,
        },
        score: cue.salience,
      })
    }
  }

  const items = selectBalancedPetDigestItems(candidates, maxItems)
  return { items, nextStaleAt }
}

/**
 * 按 FSRS-6 反向紧迫度（`1 - R(t)`）从有效记录中筛出已到期或濒临遗忘的学习域错题/薄弱点。
 * 提供 `filter` 时在排序与截取 `limit` 之前对完整到期集合执行过滤。
 * @param approvedRecords - 当前视图下可见的有效记录列表。
 * @param limit - 最多返回的条目数（钳制在 1–20）。
 * @param nowMs - 当前时间戳（毫秒），默认取系统当前时间。
 * @param filter - 可选记录过滤谓词（在截取 `limit` 前应用）。
 * @returns 按紧迫度降序排列的学习域待复习条目列表。
 */
export function selectDueStudyReviews(
  approvedRecords: readonly MemoryRecord[],
  limit = 5,
  nowMs = Date.now(),
  filter?: (record: MemoryRecord) => boolean,
): DueStudyReviewItem[] {
  const due: DueStudyReviewItem[] = []
  for (const row of approvedRecords) {
    if (!isFsrsTrackedStudyRecord(row)) continue
    if (filter !== undefined && !filter(row)) continue
    const fsrs = row.fsrs ?? createInitialFsrsState(row.createdAt, row.mastery === 'weak')
    const dueMs = Date.parse(fsrs.nextReviewAt)
    const urgency = computeStudyReviewUrgency(fsrs, nowMs)
    if ((Number.isFinite(dueMs) && dueMs <= nowMs) || urgency >= 0.25) {
      due.push({ record: row, urgency })
    }
  }
  return due.sort((a, b) => b.urgency - a.urgency).slice(0, Math.max(1, Math.min(20, limit)))
}

/**
 * 将学习域待复习条目格式化为 `<study_review_due>` XML 上下文块。
 * @param items - 待复习条目及其紧迫度列表。
 * @returns 非空时返回 `<study_review_due>` 文本块，否则返回空字符串。
 */
export function formatDueStudyContext(items: readonly DueStudyReviewItem[]): string {
  if (items.length === 0) return ''
  const payload = items.map(({ record, urgency }) => ({
    id: record.id,
    topic: record.topic ?? '通用学习',
    kind: record.kind ?? 'weak_concept',
    mastery: record.mastery ?? 'weak',
    urgency: Math.round(urgency * 100) / 100,
    ...(record.errorTag === undefined
      ? {}
      : { errorTag: sliceSafeUtf16(stripUnsafeControlChars(record.errorTag), STUDY_FIELD_LIMITS.errorTagMaxChars) }),
    text: sliceSafeUtf16(stripUnsafeControlChars(record.text), 180),
  }))
  return `<study_review_due>\n${safeXmlJson(payload)}\n</study_review_due>`
}
