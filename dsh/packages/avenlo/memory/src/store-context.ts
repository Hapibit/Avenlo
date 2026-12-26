/** 记忆存储的纯上下文投影、有界裁剪、近期要点校验、桌宠摘要与学习到期渲染逻辑。 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import { isQqBridgedMemoryRecord, selectBalancedPetDigestItems, type PetDigestScoredCandidate } from './owner-global-recall.ts'
import { MIN_BM25_SCORE, prepareBM25Tokens } from './bm25.ts'
import {
  evaluateCompartmentForPassiveRecall, isProjectMemoryText, isStudyMemoryText, type TurnCompartment,
} from './confirmation-policy.ts'
import type { MemoryDocument } from './durable.ts'
import {
  defaultScope, literal as normalized, needsSensitiveConfirmation, recordVisible, refuseSecrets, visible as inScope,
} from './evolution.ts'
import { computeStudyReviewUrgency, createInitialFsrsState, isFsrsTrackedStudyRecord, extractEntityKeys } from './fsrs.ts'
import { pickDefined } from './internal-helpers.ts'
import { MIN_INDEX_BUDGET_BYTES, renderMemoryIndexBlock } from './memory-index-dir.ts'
import { AUTO_RECALL_CIRCUIT_BREAK_SCORE, CORE_MEMORY_CIRCUIT_BREAK_SCORE } from './retrieval-harness.ts'
import { evaluateSlotFirewall, type ActiveSlotProfile } from './slot-firewall.ts'
import { computeEbbinghausScore, effectiveRecordDomain, isSessionSource, requireFound } from './store-evolution.ts'
import { computeFadeMemTieBreakBonus } from './surprise-fade.ts'
import type {
  MemoryCategory, MemoryCue, MemoryDomain, MemoryId, MemoryPetDigestItem, MemoryPetDigestOptions,
  MemoryPreference, MemoryRecord, MemoryScope, MemorySource, MemoryView, RecentNote, RecentNoteInput, SessionMemoryLens,
} from './types.ts'
import { evaluateBiTemporalValidity, historySources, isRecordValidBiTemporal, memoryValidity } from './validity.ts'

/** 截断上下文正文时保留的最小 UTF-8 字节数下限。 */
const MIN_TRUNCATED_BODY_BYTES = 48

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const safeXmlJson = (value: unknown): string => JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')

/** 注入 `<core_memory>` 或 `<recalled_memory>` 的单条上下文项。 */
export interface ContextEntryItem {
  /** 记忆类别。 */
  readonly category: MemoryCategory
  /** 记忆作用域种类。 */
  readonly scope: MemoryScope['kind']
  /** 已按字节预算裁剪的正文文本。 */
  readonly text: string
  /** 可选紧凑程序性技能步骤提示（仅 `<recalled_memory>` 增量召回输出，绝不写入 `<core_memory>`）。 */
  readonly steps?: readonly string[]
  /** 可选紧凑程序性避坑提示（仅 `<recalled_memory>` 增量召回输出，绝不写入 `<core_memory>`）。 */
  readonly pitfalls?: readonly string[]
}

/** `<core_memory>` 渲染结果及其包含的记忆 ID 集合。 */
export interface CoreContextResult {
  /** 渲染完成的 `<core_memory>` 文本块；无有效条目时为空字符串。 */
  readonly text: string
  /** 实际纳入渲染结果的记忆 ID 集合。 */
  readonly ids: ReadonlySet<MemoryId>
}

/** `<recalled_memory>` 渲染结果及其实际纳入的记忆 ID 列表与原始词法置信指标。 */
export interface RecalledContextResult {
  /** 渲染完成的 `<recalled_memory>` 文本块；无命中时为空字符串。 */
  readonly text: string
  /** 实际纳入渲染结果的记忆 ID 列表。 */
  readonly ids: readonly MemoryId[]
  /** 归一化后的最高候选综合分数。 */
  readonly topScore?: number
  /** 归一化前合格词法命中的最高原始 BM25 分数（供 `LOW_EVIDENCE_ABSTAIN` 校准）。 */
  readonly topRawLexicalScore?: number
  /** 归一化前前两名合格词法命中的原始分差 `top1 - top2`。 */
  readonly top2Margin?: number
}

/** 稳定态上下文快照的拆分布局结果。 */
export interface StableContextParts {
  /** 合并后的 `<recent_memory>` 与 `<core_memory>` 文本。 */
  readonly text: string
  /** 近期要点 `<recent_memory>` 文本段。 */
  readonly recentText: string
  /** 核心长期记忆 `<core_memory>` 文本段。 */
  readonly coreText: string
  /** 纳入 `<core_memory>` 的记忆 ID 集合。 */
  readonly coreIds: ReadonlySet<MemoryId>
}

/** 冻结期增量 `<memory_update>` 候选核心条目摘要。 */
export interface ActiveCoreCandidate {
  /** 记忆唯一标识。 */
  readonly id: MemoryId
  /** 记忆类别。 */
  readonly category: MemoryCategory
  /** 记忆作用域种类。 */
  readonly scope: MemoryScope['kind']
  /** 清洗并裁剪后的摘要正文。 */
  readonly text: string
  /** 正文是否因超长而被截断。 */
  readonly truncated: boolean
}

/** 演化链路替代后的最新活跃条目摘要。 */
export interface ActiveReplacementInfo {
  /** 最新活跃替换条目的 ID。 */
  readonly id: MemoryId
  /** 清洗并裁剪后的替代正文摘要。 */
  readonly snippet: string
  /** 摘要是否因超长而被截断。 */
  readonly truncated: boolean
}

/** 带排序分数的候选记忆记录。 */
export interface ScoredMemoryRecord {
  /** 候选记忆记录。 */
  readonly record: MemoryRecord
  /** 综合相关性与保持率评分。 */
  readonly score: number
}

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
  return `<recent_memory>\n${safeXmlJson(notes.map(note => ({ at: note.at.slice(0, 16), text: note.text })))}\n</recent_memory>`
}

function compactProceduralHintsOf(
  row: MemoryRecord,
): { readonly steps?: readonly string[]; readonly pitfalls?: readonly string[] } {
  const skill = row.proceduralSkill
  if (skill === undefined) return {}
  const clampHint = (text: string): string => {
    const clean = text.replaceAll(/<\/?[\w:-]+[^>]*>/gu, ' ').replaceAll(/\s+/gu, ' ').trim()
    return clean.length > 80 ? `${clean.slice(0, 79)}…` : clean
  }
  const steps = skill.steps.slice(0, 4).map(clampHint).filter(Boolean)
  const pitfalls = (skill.pitfallCues ?? []).slice(0, 3).map(clampHint).filter(Boolean)
  return pickDefined({
    steps: steps.length > 0 ? steps : undefined,
    pitfalls: pitfalls.length > 0 ? pitfalls : undefined,
  })
}

/**
 * 在不超过 UTF-8 字节预算的前提下向条目列表追加单条记录；超限时按字素簇二分截断。
 * @param entries - 可变的已选上下文项数组。
 * @param row - 待追加的记忆记录。
 * @param budget - 允许的最大 UTF-8 字节上限。
 * @param wrap - 将条目数组包装为最终上下文字符串的回调。
 * @param options - 可选格式化选项；仅 `<recalled_memory>` 启用程序性提示与 `[historical]` 标注，绝不影响 `<core_memory>`。
 * @returns 成功追加（完整或截断）时返回 true，预算不足时返回 false。
 */
export function appendBoundedContextEntry(
  entries: ContextEntryItem[],
  row: MemoryRecord,
  budget: number,
  wrap: (items: readonly ContextEntryItem[]) => string,
  options?: { readonly includeProceduralHints?: boolean; readonly isHistorical?: boolean },
): boolean {
  const entryText = options?.isHistorical === true && !row.text.startsWith('[historical]') ? `[historical] ${row.text}` : row.text
  const baseItem: ContextEntryItem = { category: row.category, scope: row.scope.kind, text: entryText }
  if (options?.includeProceduralHints === true && row.proceduralSkill !== undefined) {
    const hints = compactProceduralHintsOf(row)
    const fullItem: ContextEntryItem = { ...baseItem, ...hints }
    if (Buffer.byteLength(wrap([...entries, fullItem]), 'utf8') <= budget) { entries.push(fullItem); return true }
    if (hints.steps !== undefined && hints.pitfalls !== undefined) {
      const stepsOnly: ContextEntryItem = { ...baseItem, steps: hints.steps }
      if (Buffer.byteLength(wrap([...entries, stepsOnly]), 'utf8') <= budget) { entries.push(stepsOnly); return true }
    }
  }
  if (Buffer.byteLength(wrap([...entries, baseItem]), 'utf8') <= budget) { entries.push(baseItem); return true }
  if (Buffer.byteLength(entryText, 'utf8') <= MIN_TRUNCATED_BODY_BYTES) return false
  const cps = Array.from(GRAPHEME_SEGMENTER.segment(entryText), s => s.segment)
  let minK = 1
  while (minK < cps.length && Buffer.byteLength(cps.slice(0, minK).join(''), 'utf8') < MIN_TRUNCATED_BODY_BYTES) minK += 1
  if (minK >= cps.length) return false
  const minText = `${cps.slice(0, minK).join('')}…`
  if (Buffer.byteLength(wrap([...entries, { ...baseItem, text: minText }]), 'utf8') > budget) return false
  let lo = minK, hi = cps.length - 1, best = minK
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const candidate = `${cps.slice(0, mid).join('')}…`
    if (Buffer.byteLength(wrap([...entries, { ...baseItem, text: candidate }]), 'utf8') <= budget) {
      best = mid; lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  entries.push({ ...baseItem, text: `${cps.slice(0, best).join('')}…` })
  return true
}

/**
 * 校验待写入的近期要点不包含凭据、未批准草稿复制或缺失关联长期事实依赖。
 * @param memories - 当前记忆文档快照。
 * @param input - 待校验的近期要点输入。
 * @param resolvedView - 已解析的当前可见会话/工作区视图。
 * @param verifiedSourceText - 可选的已核验源全文，仅作凭据检查。
 */
export function validateRecentNote(
  memories: MemoryDocument,
  input: RecentNoteInput,
  resolvedView?: MemoryView,
  verifiedSourceText?: string,
): void {
  refuseSecrets(verifiedSourceText ?? input.text)
  refuseSecrets(input.text)
  refuseSecrets(input.source.detail)
  const active = memoryValidity(memories)
  const refs = input.memoryIds ?? []
  if (resolvedView !== undefined) {
    const recordById = new Map(memories.records.map(record => [record.id, record]))
    const invisible = refs.some((id) => {
      const row = recordById.get(id)
      return row === undefined || !active(id) || !inScope(row.scope, resolvedView)
    })
    if (invisible) throw new Error('memory: 近期引用已不在当前可见范围。')
  }
  if (refs.some(id => !active(id))) throw new Error('memory: recent note references an unapproved or invalid memory')
  if (memories.drafts.some(draft => copies(input.text, draft.text))) throw new Error('memory: 未批准草稿不能改写为近期事实。')
  if (memories.records.some(record => !active(record.id) && copies(input.text, record.text))
    && !refs.some((id) => {
      const row = memories.records.find(record => record.id === id)
      return row !== undefined && copies(input.text, row.text)
    })) {
    throw new Error('memory: 历史正文不能借当前版本引用重新成为近期事实。')
  }
  const linkedVersions = new Set(refs.flatMap(id => historySources(memories, id)))
  const linkedFacts = new Set(memories.records.filter(record => linkedVersions.has(record.id)).map(record => record.factId))
  const required = memories.records.filter(record => sameSource(input.source, record.source) || copies(input.text, record.text))
  const missing = [...new Set(required.filter(record => !linkedFacts.has(record.factId)).map(record => record.factId))]
  if (missing.length > 0) throw new Error(`memory: 要点复述或关联已记忆来源，memory_ids 必须包含关联事实：${missing.join(', ')}`)
}

/**
 * 过滤失效引用与已忘同源要点，并按条数与 UTF-8 字节硬顶裁出有效近期要点。
 * @param notes - 原始近期要点列表。
 * @param memories - 当前权威记忆文档快照。
 * @param maxItems - 允许保留的最大条数。
 * @param maxBytes - 允许占用的最大 UTF-8 字节预算。
 * @returns 满足依赖有效性与容量上限的近期要点副本。
 */
export function boundRecentNotes(
  notes: readonly RecentNote[],
  memories: MemoryDocument,
  maxItems: number,
  maxBytes: number,
): RecentNote[] {
  const active = memoryValidity(memories)
  const records = new Map(memories.records.map(row => [row.id, row]))
  const next = notes.filter((note) => {
    const refs = note.memoryIds ?? []
    if (!refs.every(active)) return false
    const linked = refs.map(id => requireFound(records.get(id), 'memory: 近期要点的有效引用缺失。'))
    const covered = new Set(refs.flatMap(id => historySources(memories, id)).map(id =>
      requireFound(records.get(id), 'memory: 近期要点的历史来源缺失。').factId))
    // 先形成近窗、后转为长期事实的旧条目也受同源/全文失效约束。
    return memories.records.every((row) => {
      if (active(row.id)) return true
      if (copies(note.text, row.text) && !linked.some(current => copies(note.text, current.text))) return false
      return !sameSource(note.source, row.source) || covered.has(row.factId)
    })
  }).slice(-maxItems)
  while (next.length > 0 && Buffer.byteLength(formatRecentContextText(next)) > maxBytes) next.shift()
  return next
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
    const snippet = row.text.replaceAll(/<\/?memory>/giu, '').replaceAll(/\s+/gu, ' ').trim().slice(0, 120)
    if (!snippet) continue
    const line = `- [${row.category}] ${snippet}`
    const nextTotal = total + (lines.length > 0 ? 1 : 0) + line.length
    if (nextTotal > maxChars) break
    lines.push(line)
    total = nextTotal
  }
  return lines.join('\n')
}

/**
 * 渲染当前会话可见的 `<recent_memory>` 投影，自动剔除当前表面窗口内重复来源与被排除领域的条目。
 * @param params - 近期要点渲染参数（含已裁剪要点、活跃记录查找、会话可见序号与字节预算）。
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
}): string {
  const { boundedNotes, getActiveRecord, sessionId, visible, view, maxBytes, excludeDomains } = params
  if (view.lens === 'incognito') return ''
  if (maxBytes !== undefined && maxBytes <= 0) return ''
  const excludeSet = excludeDomains !== undefined && excludeDomains.length > 0
    ? new Set<MemoryDomain>(excludeDomains)
    : undefined
  const filtered = boundedNotes.filter((note) => {
    if (note.sharing === 'session' && note.source.sessionId !== sessionId) return false
    if (view.lens === 'workspace' && note.sharing !== 'session' && note.workspaceId === undefined) return false
    if (note.workspaceId !== undefined && note.workspaceId !== view.workspaceId) return false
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
 * 折叠不在当前可见窗口内的核心长期记忆为稳定态 `<core_memory>`（排序严禁依赖易变 useCount/lastUsedAt，默认双时态过滤已闭合历史事实）。
 * @param params - 核准记录、偏好、会话可见窗口、预算与可选上下文/槽位过滤器。
 * @returns `<core_memory>`（及可选 `<memory_index>`）渲染文本与纳入的记忆 ID 集合。
 */
export function renderCoreContextFromRecords(params: {
  readonly approvedRecords: readonly MemoryRecord[]
  readonly preferences: readonly MemoryPreference[]
  readonly maxBytesCap: number
  readonly sessionId: SessionId
  readonly visible: ReadonlySet<number>
  readonly maxBytes?: number | undefined
  readonly now?: number | undefined
  readonly contextHint?: 'coding' | 'study' | 'daily' | undefined
  readonly utilityScoreOf?: ((id: MemoryId) => number) | undefined
  readonly isCodeDrifted?: ((record: MemoryRecord) => boolean) | undefined
  readonly activeSlotProfile?: ActiveSlotProfile | undefined
}): CoreContextResult {
  const {
    approvedRecords, preferences, maxBytesCap, sessionId, visible,
    maxBytes, now = Date.now(), contextHint, utilityScoreOf, isCodeDrifted, activeSlotProfile,
  } = params
  const empty: CoreContextResult = { text: '', ids: new Set<MemoryId>() }
  const defaultBudget = Math.min(maxBytesCap, 4096)
  const budget = maxBytes === undefined ? defaultBudget : Math.min(maxBytes, defaultBudget)
  if (budget <= 0) return empty

  const prefByFact = new Map<string, MemoryPreference>()
  for (const pref of preferences) prefByFact.set(pref.factId, pref)

  const nowIso = Number.isFinite(now) ? new Date(now).toISOString() : undefined
  const outOfWindow = approvedRecords.filter((record) => {
    if (!isRecordValidBiTemporal(record, {}, nowIso)) return false
    if (record.mastery === 'mastered' || record.mastery === 'resolved') return false
    if (isCodeDrifted?.(record) === true) return false
    if (activeSlotProfile !== undefined && evaluateSlotFirewall(record, activeSlotProfile).action === 'suppress') {
      return false
    }
    if (
      utilityScoreOf !== undefined
      && prefByFact.get(record.factId)?.pinned !== true
      && utilityScoreOf(record.id) <= CORE_MEMORY_CIRCUIT_BREAK_SCORE
    ) {
      return false
    }
    const inCurrentWindow = isSessionSource(record.source)
      && record.source.sessionId === sessionId
      && record.source.seqs.some(seq => visible.has(seq))
    return !inCurrentWindow
  })
  if (outOfWindow.length === 0) return empty

  // 稳态 <core_memory> 排序严禁依赖易变 useCount / lastUsedAt / Date.now()，保住前缀 KV-Cache 稳定与避免工具循环中途重复追加 4KB 块。
  const byPriority = (a: MemoryRecord, b: MemoryRecord): number => {
    const pa = prefByFact.get(a.factId)
    const pb = prefByFact.get(b.factId)
    const pinDiff = Number(pb?.pinned === true) - Number(pa?.pinned === true)
    if (pinDiff !== 0) return pinDiff
    const fbDiff = Number(b.kind === 'feedback') - Number(a.kind === 'feedback')
    if (fbDiff !== 0) return fbDiff
    const impDiff = (pb?.importance ?? 0) - (pa?.importance ?? 0)
    if (impDiff !== 0) return impDiff
    const wsDiff = Number(b.scope.kind === 'workspace') - Number(a.scope.kind === 'workspace')
    if (wsDiff !== 0) return wsDiff
    const createdDiff = b.createdAt.localeCompare(a.createdAt)
    return createdDiff !== 0 ? createdDiff : a.id.localeCompare(b.id)
  }

  // 置顶记忆优先占前 5 个席位，保证非置顶的工作区约定与行为纠偏不被大量置顶挤出；若总预算仍有余量再补回其余置顶条目。
  const isPinnedRow = (row: MemoryRecord): boolean => prefByFact.get(row.factId)?.pinned === true
  const picked = new Map<string, MemoryRecord>()
  const allPinnedRows = outOfWindow.filter(isPinnedRow).sort(byPriority)
  const pinnedPrimary = allPinnedRows.slice(0, 5)
  const pinnedOverflow = allPinnedRows.slice(5)
  for (const row of pinnedPrimary) picked.set(row.id, row)

  const feedbackMatchesContext = (row: MemoryRecord): boolean => {
    const cond = row.contextCondition
    if (cond === undefined || cond === 'always' || contextHint === undefined) return true
    return cond === contextHint
  }
  const nonPinnedPool = outOfWindow.filter(row => !isPinnedRow(row) && (row.kind !== 'feedback' || feedbackMatchesContext(row)))
  const pickCoreBucket = (limit: number, match: (row: MemoryRecord) => boolean): void => {
    for (const row of nonPinnedPool.filter(row => !picked.has(row.id) && match(row)).sort(byPriority).slice(0, limit)) {
      picked.set(row.id, row)
    }
  }
  pickCoreBucket(4, row => row.kind === 'feedback')
  pickCoreBucket(6, row => row.scope.kind === 'workspace')
  pickCoreBucket(5, row => row.category === 'user_fact')
  pickCoreBucket(3, row => row.category === 'shared_experience')
  pickCoreBucket(2, row => row.category === 'ai_background')

  const nonPinnedPickedCount = picked.size - pinnedPrimary.length
  const orderedCore = [...picked.values()].sort(byPriority)
  const ordered = [...orderedCore, ...pinnedOverflow]
  if (ordered.length === 0) return empty
  const entries: ContextEntryItem[] = []
  const includedIds = new Set<MemoryId>()
  const wrapCore = (items: readonly ContextEntryItem[]) => `<core_memory>\n${safeXmlJson(items)}\n</core_memory>`
  // 仅当存在 >= 2 条潜在溢出记录可供 <memory_index> 展示且预算充足时，保底预留目录配额。
  const hasRealIndexOverflow = outOfWindow.length >= ordered.length + 2 || (nonPinnedPickedCount > 0 && outOfWindow.length > 10)
  const reservedIndexBytes = budget >= 1024 && hasRealIndexOverflow
    ? Math.min(300, Math.max(MIN_INDEX_BUDGET_BYTES + 80, Math.floor(budget * 0.14)))
    : 0
  const coreBudget = Math.max(256, budget - reservedIndexBytes)
  const pinnedByteCap = Math.min(1536, Math.floor(coreBudget * 0.45))
  const perEntryCap = ordered.length > 1
    ? Math.max(MIN_TRUNCATED_BODY_BYTES + 64, Math.floor(coreBudget * 0.42))
    : coreBudget
  let pinnedCountIncluded = 0
  for (let idx = 0; idx < ordered.length; idx += 1) {
    const row = ordered[idx]
    if (row === undefined) continue
    const isPinned = isPinnedRow(row)
    const currentBytes = entries.length === 0 ? 0 : Buffer.byteLength(wrapCore(entries), 'utf8')
    if (isPinned && nonPinnedPickedCount > 0 && idx < orderedCore.length && pinnedCountIncluded > 0 && currentBytes >= pinnedByteCap) {
      continue
    }
    if (coreBudget - currentBytes < MIN_TRUNCATED_BODY_BYTES + 48) break
    const remainingItems = ordered.length - idx
    const entryBudget = remainingItems > 1 && entries.length < 2
      ? Math.min(coreBudget, currentBytes + perEntryCap)
      : coreBudget
    if (appendBoundedContextEntry(entries, row, entryBudget, wrapCore)) {
      includedIds.add(row.id)
      if (isPinned) pinnedCountIncluded += 1
    }
  }
  if (entries.length === 0) return empty
  const coreXml = wrapCore(entries)
  const remBytes = budget - Buffer.byteLength(coreXml, 'utf8') - 1
  const indexXml = remBytes >= MIN_INDEX_BUDGET_BYTES
    ? renderMemoryIndexBlock({
      approvedRecords: outOfWindow,
      coreIds: includedIds,
      maxBytes: Math.min(remBytes, 768),
    })
    : ''
  return {
    text: indexXml.length > 0 ? `${coreXml}\n${indexXml}` : coreXml,
    ids: includedIds,
  }
}

/**
 * 构造稳定态上下文缓存键，仅纳入在当前表面仍可见且被记忆或近期要点引用的序号。
 * @param params - 缓存键构造参数。
 * @returns 确定性的缓存键字符串。
 */
export function buildStableContextCacheKey(params: {
  readonly notes: readonly RecentNote[]
  readonly records: readonly MemoryRecord[]
  readonly sessionId: SessionId
  readonly resolvedView: MemoryView
  readonly visible: ReadonlySet<number>
  readonly maxBytes: number
  readonly slotProfileKey?: string | undefined
  readonly codeDriftKey?: string | undefined
  readonly referencedSeqs?: ReadonlySet<number> | undefined
}): string {
  const { notes, records, sessionId, resolvedView, visible, maxBytes, slotProfileKey, codeDriftKey, referencedSeqs } = params
  let visibleKey = ''
  if (visible.size > 0) {
    if (referencedSeqs !== undefined) {
      if (referencedSeqs.size > 0) {
        const matched: number[] = []
        for (const seq of referencedSeqs) {
          if (visible.has(seq)) matched.push(seq)
        }
        if (matched.length > 0) {
          if (matched.length > 1) matched.sort((a, b) => a - b)
          visibleKey = matched.join(',')
        }
      }
    } else {
      const referencedVisibleSeqs = new Set<number>()
      for (const note of notes) {
        if (note.source.sessionId !== sessionId) continue
        for (const seq of note.source.seqs) {
          if (visible.has(seq)) referencedVisibleSeqs.add(seq)
        }
      }
      for (const record of records) {
        if (!isSessionSource(record.source) || record.source.sessionId !== sessionId) continue
        for (const seq of record.source.seqs) {
          if (visible.has(seq)) referencedVisibleSeqs.add(seq)
        }
      }
      if (referencedVisibleSeqs.size > 0) {
        visibleKey = [...referencedVisibleSeqs].sort((a, b) => a - b).join(',')
      }
    }
  }
  const lensKey = resolvedView.lens !== undefined && resolvedView.lens !== 'full' ? `\0lens:${resolvedView.lens}` : ''
  const mutedKey = resolvedView.mutedIds !== undefined && resolvedView.mutedIds.size > 0
    ? `\0muted:${[...resolvedView.mutedIds].sort().join(',')}`
    : ''
  return `${sessionId}\0${resolvedView.sessionId}\0${resolvedView.workspaceId ?? ''}\0${maxBytes}\0${visibleKey}\0${slotProfileKey ?? ''}\0${codeDriftKey ?? ''}${lensKey}${mutedKey}`
}

/**
 * 按统一保底配额算法在 `<core_memory>` 与 `<recent_memory>` 之间分配字节预算，防止近期要点饿死核心记忆。
 * @param params - 预算总额与两段渲染回调。
 * @returns 拆分的 `<recent_memory>`、`<core_memory>` 及其合并文本与 ID 集合。
 */
export function computeStableContextParts(params: {
  readonly maxBytes: number
  readonly renderCore: (budget: number) => CoreContextResult
  readonly renderRecent: (budget: number) => string
}): StableContextParts {
  const { maxBytes, renderCore, renderRecent } = params
  if (maxBytes <= 0) {
    return { text: '', recentText: '', coreText: '', coreIds: new Set<MemoryId>() }
  }
  // 为 <core_memory> 预留稳态保底配额，避免大量 <recent_memory> 饿死核心记忆；未使用空间再回补给近期要点。
  const probeCore = renderCore(maxBytes)
  const coreReserved = probeCore.text.length > 0
    ? Math.min(Buffer.byteLength(probeCore.text, 'utf8'), Math.min(1800, Math.floor(maxBytes * 0.45)))
    : 0
  const recentBudget = Math.max(0, maxBytes - coreReserved - (coreReserved > 0 ? 1 : 0))
  const recentText = recentBudget > 0 ? renderRecent(recentBudget) : ''
  const remAfterRecent = maxBytes - Buffer.byteLength(recentText, 'utf8') - (recentText.length > 0 ? 1 : 0)
  const core = (probeCore.text.length === 0 || recentText.length === 0 || remAfterRecent >= maxBytes)
    ? probeCore
    : renderCore(remAfterRecent)
  return {
    text: [recentText, core.text].filter(Boolean).join('\n'),
    recentText,
    coreText: core.text,
    coreIds: core.ids,
  }
}

/**
 * 为已投影的核心记忆 ID 生成短摘要映射（最多 48 字符，供根会话变更对比使用）。
 * @param records - 当前记忆记录集合。
 * @param coreIds - 已纳入 `<core_memory>` 的记忆 ID 集合。
 * @returns ID 到清洗后短摘要的只读映射。
 */
export function buildCoreSnippets(
  records: readonly MemoryRecord[],
  coreIds: ReadonlySet<MemoryId>,
): ReadonlyMap<MemoryId, string> {
  const coreSnippets = new Map<MemoryId, string>()
  if (coreIds.size === 0) return coreSnippets
  const byId = new Map(records.map(r => [r.id, r]))
  for (const id of coreIds) {
    const row = byId.get(id)
    if (row !== undefined) {
      coreSnippets.set(id, row.text.replaceAll(/<\/?[\w:-]+>/gu, ' ').replaceAll(/\s+/gu, ' ').trim().slice(0, 48))
    }
  }
  return coreSnippets
}

/**
 * 将核心记忆 ID 集合转换为冻结期轻量 `<memory_update>` 增量候选列表（最多 200 字符）。
 * @param records - 当前记忆记录集合。
 * @param coreIds - 应当纳入核心上下文的记忆 ID 集合。
 * @returns 带截断标记的有序核心候选条目列表。
 */
export function buildActiveCoreCandidates(
  records: readonly MemoryRecord[],
  coreIds: ReadonlySet<MemoryId>,
): readonly ActiveCoreCandidate[] {
  if (coreIds.size === 0) return []
  const MAX_DELTA_UPDATE_CHARS = 200
  const byId = new Map(records.map(r => [r.id, r]))
  const out: ActiveCoreCandidate[] = []
  for (const id of coreIds) {
    const row = byId.get(id)
    if (row === undefined) continue
    const cleaned = row.text.replaceAll(/<\/?[\w:-]+>/gu, ' ').replaceAll(/\s+/gu, ' ').trim()
    if (cleaned.length === 0) continue
    const truncated = cleaned.length > MAX_DELTA_UPDATE_CHARS
    const snippet = truncated ? `${cleaned.slice(0, MAX_DELTA_UPDATE_CHARS)}…` : cleaned
    out.push({ id: row.id, category: row.category, scope: row.scope.kind, text: snippet, truncated })
  }
  return out
}

/**
 * 根会话冻结期渲染：保持先前捕获的 `<core_memory>` 字节完全不变，仅用剩余预算动态渲染 `<recent_memory>`。
 * @param params - 冻结核心文本、总预算及渲染回调。
 * @returns 冻结组合后的稳定态上下文文本。
 */
export function renderStableWithFrozenCoreText(params: {
  readonly frozenCoreText: string
  readonly maxBytes: number
  readonly lens?: SessionMemoryLens | undefined
  readonly renderRecent: (budget: number) => string
  readonly renderFallbackStable: (budget: number) => string
}): string {
  const { frozenCoreText, maxBytes, lens, renderRecent, renderFallbackStable } = params
  if (maxBytes <= 0 || lens === 'incognito') return ''
  const frozenBytes = frozenCoreText.length > 0 ? Buffer.byteLength(frozenCoreText, 'utf8') : 0
  if (frozenBytes === 0) {
    return renderRecent(maxBytes)
  }
  if (frozenBytes > maxBytes) {
    return renderFallbackStable(maxBytes)
  }
  const recentBudget = Math.max(0, maxBytes - frozenBytes - 1)
  const recentText = recentBudget > 0 ? renderRecent(recentBudget) : ''
  return [recentText, frozenCoreText].filter(Boolean).join('\n')
}

/**
 * 沿 `supersededBy` / `replaces` / `historyFrom` 有向演化图广度优先查找被替代后的最新有效条目。
 * @param params - 账本记录、活跃索引、起点旧 ID 与可选可见视图。
 * @returns 找到最新可见活跃替代条目时返回摘要信息，否则返回 undefined。
 */
export function findActiveReplacementInRecords(params: {
  readonly records: readonly MemoryRecord[]
  readonly byId: ReadonlyMap<MemoryId, MemoryRecord>
  readonly isValid: (id: MemoryId) => boolean
  readonly oldId: MemoryId
  readonly resolvedView?: MemoryView | undefined
}): ActiveReplacementInfo | undefined {
  const { records, byId, isValid, oldId, resolvedView } = params
  const successors = new Map<MemoryId, MemoryId[]>()
  const addEdge = (from: MemoryId, to: MemoryId): void => {
    const list = successors.get(from)
    if (list === undefined) successors.set(from, [to])
    else list.push(to)
  }
  for (const row of records) {
    if (row.supersededBy !== undefined) addEdge(row.id, row.supersededBy)
    if (row.replaces !== undefined) addEdge(row.replaces, row.id)
    if (row.historyFrom !== undefined) {
      for (const prevId of row.historyFrom) addEdge(prevId, row.id)
    }
  }
  const MAX_DELTA_REPLACEMENT_CHARS = 200
  const visited = new Set<MemoryId>([oldId])
  const queue: MemoryId[] = [oldId]
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === undefined) break
    const nextIds = successors.get(current)
    if (nextIds === undefined) continue
    for (const nextId of nextIds) {
      if (visited.has(nextId)) continue
      visited.add(nextId)
      const candidate = byId.get(nextId)
      if (candidate === undefined) continue
      if (isValid(candidate.id)) {
        if (resolvedView === undefined || recordVisible(candidate, resolvedView)) {
          const cleaned = candidate.text.replaceAll(/<\/?[\w:-]+>/gu, ' ').replaceAll(/\s+/gu, ' ').trim()
          if (cleaned.length > 0) {
            const truncated = cleaned.length > MAX_DELTA_REPLACEMENT_CHARS
            const snippet = truncated ? `${cleaned.slice(0, MAX_DELTA_REPLACEMENT_CHARS)}…` : cleaned
            return { id: candidate.id, snippet, truncated }
          }
        }
        continue
      }
      queue.push(nextId)
    }
  }
  return undefined
}

/**
 * 清洗并采样预召回查询文本：剥离内部注入标签，超长粘贴采用头尾各 240 字符采样。
 * @param rawQuery - 原始用户输入查询。
 * @returns 规范化后的查询字符串。
 */
export function sanitizeRecallQuery(rawQuery: string): string {
  const collapsed = rawQuery
    .replaceAll(/<\/?(?:core_memory|recent_memory|recalled_memory|companion_expression|system-reminder)[^>]*>/giu, ' ')
    .replaceAll(/\s+/gu, ' ')
    .trim()
  if (collapsed.length <= 480) return collapsed
  // 长粘贴（报错堆栈/数学题）采用头尾各 240 字采样，既保留题干/模块头又不丢失末尾核心问题。
  return `${collapsed.slice(0, 240)} ${collapsed.slice(-240)}`
}

/**
 * 基于 BM25 词袋 Jaccard 相似度（阈值 0.78）从已评分候选中挑选多样化的 Top-K 记忆记录。
 * @param scored - 按分数降序排列的候选记录列表。
 * @param maxHits - 最多选取的记录条数。
 * @param tokenSetOf - 可选自定义词元集合提取器，默认对记录正文进行分词。
 * @returns 去重后的多样化记忆记录列表。
 */
export function pickDiverseRecords(
  scored: readonly ScoredMemoryRecord[],
  maxHits: number,
  tokenSetOf?: (record: MemoryRecord) => ReadonlySet<string>,
): MemoryRecord[] {
  const picked: MemoryRecord[] = []
  const pickedTokenSets: ReadonlySet<string>[] = []
  const resolveTokenSet = tokenSetOf ?? ((record: MemoryRecord): ReadonlySet<string> =>
    new Set(prepareBM25Tokens(record.text).map(tok => tok.term)))
  for (const entry of scored) {
    if (picked.length >= maxHits) break
    const tokens = resolveTokenSet(entry.record)
    if (tokens.size > 0) {
      let tooSimilar = false
      for (const existing of pickedTokenSets) {
        let overlap = 0
        for (const t of tokens) if (existing.has(t)) overlap += 1
        const jaccard = overlap / Math.max(1, tokens.size + existing.size - overlap)
        if (jaccard >= 0.78) {
          tooSimilar = true
          break
        }
      }
      if (tooSimilar) continue
    }
    picked.push(entry.record)
    pickedTokenSets.push(tokens)
  }
  return picked
}

function wrapRecalledContext(items: readonly ContextEntryItem[]): string {
  return `<recalled_memory>\n${safeXmlJson(items)}\n</recalled_memory>`
}

function recallScopeMultiplier(record: MemoryRecord): number {
  if (record.scope.kind === 'workspace') return 1.08
  if (record.scope.kind === 'session') return 1.05
  return record.kind === 'feedback' ? 1.25 : 1.0
}

function createPassiveRecallEvaluator(params: {
  readonly sessionId: SessionId
  readonly visible: ReadonlySet<number>
  readonly preferences: ReadonlyMap<string, MemoryPreference>
  readonly excludeIds: ReadonlySet<MemoryId>
  readonly excludeTexts: ReadonlySet<string> | undefined
  readonly utilityScoreOf: ((id: MemoryId) => number) | undefined
  readonly now: number
  readonly isCodeDrifted: ((record: MemoryRecord) => boolean) | undefined
  readonly activeSlotProfile: ActiveSlotProfile | undefined
  readonly turnCompartment: TurnCompartment | undefined
  readonly query: string
  readonly queryEntities: ReadonlySet<string> | undefined
}): (record: MemoryRecord) => {
  readonly pinned: boolean
  readonly compartmentMultiplier: number
  readonly isHistorical: boolean
} | undefined {
  const {
    sessionId, visible, preferences, excludeIds, excludeTexts, utilityScoreOf,
    now, isCodeDrifted, activeSlotProfile, turnCompartment, query, queryEntities,
  } = params
  const nowIso = Number.isFinite(now) ? new Date(now).toISOString() : undefined
  const biTemporalQuery = query.trim().length > 0 ? { queryText: query } : {}
  const resolvedQueryEntities = queryEntities ?? (
    turnCompartment !== undefined && query.trim().length > 0 ? new Set(extractEntityKeys({ text: query })) : new Set<string>()
  )
  return (record: MemoryRecord) => {
    if (excludeIds.has(record.id) || record.mastery === 'mastered' || record.mastery === 'resolved') return undefined
    const trimmedText = record.text.trim()
    if (excludeTexts !== undefined && (excludeTexts.has(trimmedText) || excludeTexts.has(`[historical] ${trimmedText}`))) return undefined
    const biTemporal = evaluateBiTemporalValidity(record, biTemporalQuery, nowIso)
    if (!biTemporal.valid || isCodeDrifted?.(record) === true) return undefined
    if (activeSlotProfile !== undefined && evaluateSlotFirewall(record, activeSlotProfile).action === 'suppress') return undefined
    const pinned = preferences.get(record.factId)?.pinned === true
    if (utilityScoreOf !== undefined && !pinned && utilityScoreOf(record.id) < AUTO_RECALL_CIRCUIT_BREAK_SCORE) return undefined
    if (isSessionSource(record.source) && record.source.sessionId === sessionId && record.source.seqs.some(seq => visible.has(seq))) {
      return undefined
    }
    if (turnCompartment === undefined) return { pinned, compartmentMultiplier: 1, isHistorical: biTemporal.isHistorical }
    const comp = evaluateCompartmentForPassiveRecall({
      compartment: turnCompartment, record, query, queryEntities: resolvedQueryEntities,
    })
    return comp.eligible ? { pinned, compartmentMultiplier: comp.multiplier, isHistorical: biTemporal.isHistorical } : undefined
  }
}

function sortScoredCandidates(candidates: ScoredMemoryRecord[]): void {
  candidates.sort((a, b) =>
    b.score - a.score || b.record.createdAt.localeCompare(a.record.createdAt) || a.record.id.localeCompare(b.record.id))
}

function packDiverseRecalledEntries(
  candidates: readonly ScoredMemoryRecord[],
  maxHits: number,
  budget: number,
  options?: {
    readonly tokenSetOf?: ((record: MemoryRecord) => ReadonlySet<string>) | undefined
    readonly historicalIds?: ReadonlySet<MemoryId> | undefined
    readonly topRawLexicalScore?: number | undefined
    readonly top2Margin?: number | undefined
  },
): RecalledContextResult {
  const picked = pickDiverseRecords(candidates, maxHits, options?.tokenSetOf)
  if (picked.length === 0) return { text: '', ids: [] }
  const entries: ContextEntryItem[] = []
  const includedIds: MemoryId[] = []
  for (const row of picked) {
    const isHistorical = options?.historicalIds?.has(row.id) === true
    if (appendBoundedContextEntry(entries, row, budget, wrapRecalledContext, { includeProceduralHints: true, isHistorical })) {
      includedIds.push(row.id)
    }
  }
  if (entries.length === 0) return { text: '', ids: [] }
  return {
    text: wrapRecalledContext(entries),
    ids: includedIds,
    ...pickDefined({
      topScore: candidates[0]?.score, topRawLexicalScore: options?.topRawLexicalScore, top2Margin: options?.top2Margin,
    }),
  }
}

/**
 * 对词法 BM25 命中做分差剪枝、可选 2-hop 二分图 PPR 扩展、多样性筛选并按字节预算打包为 `<recalled_memory>`。
 * @param params - 词法命中、PPR 扩展器、保持率/效用评分、双时态查询文本与字节预算参数。
 * @returns `<recalled_memory>` 渲染结果、纳入 ID、归一化顶分与未归一化原始 BM25 指标。
 */
export function renderRelevantContextDetailedFromHits(params: {
  readonly sessionId: SessionId
  readonly visible: ReadonlySet<number>
  readonly effective: readonly MemoryRecord[]
  readonly preferences: ReadonlyMap<string, MemoryPreference>
  readonly scoredHits: readonly { readonly id: MemoryId; readonly score: number; readonly lexicalScore: number }[]
  readonly expandWithPpr: (seedWeights: ReadonlyMap<string, number>, visibleSet: ReadonlySet<string>) => ReadonlyMap<string, number>
  readonly effectiveEbbinghausScore: (record: MemoryRecord, pinned: boolean, nowMs: number) => number
  readonly utilityMultiplierOf: (id: MemoryId) => number
  readonly utilityScoreOf?: ((id: MemoryId) => number) | undefined
  readonly lexicalNoiseRatio: number
  readonly pprMinScore: number
  readonly excludeIds: ReadonlySet<MemoryId>
  readonly excludeTexts?: ReadonlySet<string> | undefined
  readonly budget: number
  readonly limit: number
  readonly now?: number | undefined
  readonly isCodeDrifted?: ((record: MemoryRecord) => boolean) | undefined
  readonly activeSlotProfile?: ActiveSlotProfile | undefined
  readonly turnCompartment?: TurnCompartment | undefined
  readonly query?: string | undefined
  readonly queryEntities?: ReadonlySet<string> | undefined
  readonly effectiveById?: ReadonlyMap<MemoryId, MemoryRecord> | undefined
  readonly visibleIdSet?: ReadonlySet<string> | undefined
  readonly tokenSetOf?: ((record: MemoryRecord) => ReadonlySet<string>) | undefined
  readonly rerankCandidates?: ((candidates: readonly ScoredMemoryRecord[]) => readonly ScoredMemoryRecord[]) | undefined
}): RecalledContextResult {
  const {
    sessionId, visible, effective, preferences, scoredHits, expandWithPpr, effectiveEbbinghausScore, utilityMultiplierOf,
    utilityScoreOf, lexicalNoiseRatio, pprMinScore, excludeIds, excludeTexts, budget, limit, now = Date.now(),
    isCodeDrifted, activeSlotProfile, turnCompartment, query = '', queryEntities, tokenSetOf,
  } = params
  const effectiveById = params.effectiveById ?? new Map(effective.map(item => [item.id, item]))
  const maxHits = Math.min(limit, 5), candidateLimit = Math.min(24, Math.max(maxHits * 4, 16))
  const evaluateCandidate = createPassiveRecallEvaluator({
    sessionId, visible, preferences, excludeIds, excludeTexts, utilityScoreOf,
    now, isCodeDrifted, activeSlotProfile, turnCompartment, query, queryEntities,
  })
  const scoreFor = (record: MemoryRecord, meta: { readonly pinned: boolean; readonly compartmentMultiplier: number }): number =>
    recallScopeMultiplier(record) * effectiveEbbinghausScore(record, meta.pinned, now)
    * utilityMultiplierOf(record.id) * meta.compartmentMultiplier
  const scoredCandidates: ScoredMemoryRecord[] = []
  const historicalIds = new Set<MemoryId>()
  let topEligibleLexicalScore = 0, topRawLexicalScore = 0, secondRawLexicalScore = 0, strongLexicalHits = 0
  for (const hit of scoredHits) {
    const record = effectiveById.get(hit.id)
    if (record === undefined) continue
    const meta = evaluateCandidate(record)
    if (meta === undefined) continue
    if (hit.lexicalScore > topRawLexicalScore) {
      secondRawLexicalScore = topRawLexicalScore; topRawLexicalScore = hit.lexicalScore
    } else if (hit.lexicalScore > secondRawLexicalScore) secondRawLexicalScore = hit.lexicalScore
    if (topEligibleLexicalScore === 0) topEligibleLexicalScore = hit.lexicalScore
    else if (hit.lexicalScore < Math.max(MIN_BM25_SCORE, topEligibleLexicalScore * lexicalNoiseRatio)) continue
    if (hit.lexicalScore >= topEligibleLexicalScore * 0.65) strongLexicalHits += 1
    if (meta.isHistorical) historicalIds.add(record.id)
    scoredCandidates.push({ record, score: (0.5 * (hit.lexicalScore / topEligibleLexicalScore)) * scoreFor(record, meta) })
    if (scoredCandidates.length >= candidateLimit) break
  }
  if (
    scoredCandidates.length > 0 && scoredCandidates.length < candidateLimit
    && (scoredCandidates.length < maxHits || strongLexicalHits < maxHits)
  ) {
    const seedWeights = new Map<string, number>()
    for (const [idx, item] of scoredCandidates.slice(0, 5).entries()) seedWeights.set(item.record.id, 1 / (idx + 1))
    const visibleSet = params.visibleIdSet ?? new Set<string>(effective.map(item => item.id))
    const pprScores = expandWithPpr(seedWeights, visibleSet)
    const existingIds = new Set<MemoryId>(scoredCandidates.map(c => c.record.id))
    const effectivePprMinScore = pprMinScore <= 0.06 ? pprMinScore * 0.25 : pprMinScore
    for (const [rawId, pprScore] of [...pprScores.entries()].sort((a, b) => b[1] - a[1])) {
      if (pprScore < effectivePprMinScore) continue
      const id = rawId as MemoryId
      if (existingIds.has(id)) continue
      const record = effectiveById.get(id)
      const meta = record === undefined ? undefined : evaluateCandidate(record)
      if (record === undefined || meta === undefined) continue
      existingIds.add(id)
      if (meta.isHistorical) historicalIds.add(record.id)
      scoredCandidates.push({ record, score: Math.min(0.45, pprScore) * scoreFor(record, meta) })
      if (scoredCandidates.length >= candidateLimit) break
    }
  }
  sortScoredCandidates(scoredCandidates)
  const finalCandidates = params.rerankCandidates !== undefined && scoredCandidates.length > 1
    ? params.rerankCandidates(scoredCandidates) : scoredCandidates
  const rawMetrics = topRawLexicalScore > 0
    ? { topRawLexicalScore, top2Margin: Math.max(0, topRawLexicalScore - secondRawLexicalScore) }
    : {}
  return packDiverseRecalledEntries(finalCandidates, maxHits, budget, { tokenSetOf, historicalIds, ...rawMetrics })
}

/** 对异步混合召回结果执行窗口去重、双时态过滤与 `[historical]` 标注、保持率与效用重排及字节预算打包。 */
export function rankAndFormatAsyncRecalledContextDetailed(params: {
  readonly records: readonly MemoryRecord[]
  readonly recordScores?: ReadonlyMap<MemoryId, number> | undefined
  readonly preferences: readonly MemoryPreference[]
  readonly sessionId: SessionId
  readonly visible: ReadonlySet<number>
  readonly coreIds: ReadonlySet<MemoryId>
  readonly excludeTexts?: ReadonlySet<string> | undefined
  readonly effectiveEbbinghausScore?: ((record: MemoryRecord, pinned: boolean, nowMs: number) => number) | undefined
  readonly utilityMultiplierOf: (id: MemoryId) => number
  readonly utilityScoreOf?: ((id: MemoryId) => number) | undefined
  readonly relativeNoiseRatio?: number | undefined
  readonly maxHits: number
  readonly budget: number
  readonly now?: number | undefined
  readonly isCodeDrifted?: ((record: MemoryRecord) => boolean) | undefined
  readonly activeSlotProfile?: ActiveSlotProfile | undefined
  readonly turnCompartment?: TurnCompartment | undefined
  readonly query?: string | undefined
  readonly queryEntities?: ReadonlySet<string> | undefined
  readonly rerankCandidates?: ((candidates: readonly ScoredMemoryRecord[]) => readonly ScoredMemoryRecord[]) | undefined
}): RecalledContextResult {
  const {
    records, recordScores, preferences, sessionId, visible, coreIds, excludeTexts, effectiveEbbinghausScore,
    utilityMultiplierOf, utilityScoreOf, relativeNoiseRatio = 0.2, maxHits, budget, now = Date.now(),
    isCodeDrifted, activeSlotProfile, turnCompartment, query = '', queryEntities,
  } = params
  const retentionScoreOf = effectiveEbbinghausScore ?? ((record: MemoryRecord, pinned: boolean, nowMs: number) =>
    computeEbbinghausScore(record, pinned, nowMs) * (1 + computeFadeMemTieBreakBonus({ ...record, pinned }, nowMs)))
  const evaluateCandidate = createPassiveRecallEvaluator({
    sessionId, visible, preferences: new Map(preferences.map(item => [item.factId, item])),
    excludeIds: coreIds, excludeTexts, utilityScoreOf, now, isCodeDrifted, activeSlotProfile, turnCompartment, query, queryEntities,
  })
  const eligible: { readonly record: MemoryRecord; readonly meta: NonNullable<ReturnType<typeof evaluateCandidate>> }[] = []
  const historicalIds = new Set<MemoryId>()
  let topRawScore = 0
  for (const record of records) {
    const meta = evaluateCandidate(record)
    if (meta === undefined) continue
    if (meta.isHistorical) historicalIds.add(record.id)
    const rawScore = recordScores?.get(record.id)
    if (rawScore !== undefined && Number.isFinite(rawScore) && rawScore > topRawScore) topRawScore = rawScore
    eligible.push({ record, meta })
  }
  if (eligible.length === 0) return { text: '', ids: [] }
  const scoredCandidates: ScoredMemoryRecord[] = eligible.map(({ record, meta }, rank) => {
    const rawScore = recordScores?.get(record.id)
    const hasRaw = topRawScore > 0 && rawScore !== undefined && Number.isFinite(rawScore) && rawScore > 0
    const baseFactor = hasRaw ? 0.5 * (rawScore / topRawScore) : 1 / (rank + 2)
    return {
      record,
      score: baseFactor * recallScopeMultiplier(record) * retentionScoreOf(record, meta.pinned, now)
        * utilityMultiplierOf(record.id) * meta.compartmentMultiplier,
    }
  })
  sortScoredCandidates(scoredCandidates)
  const rankedCandidates = params.rerankCandidates !== undefined && scoredCandidates.length > 1
    ? params.rerankCandidates(scoredCandidates) : scoredCandidates
  const topScore = rankedCandidates[0]?.score ?? 0
  const boundedNoiseRatio = Number.isFinite(relativeNoiseRatio) ? Math.max(0.12, Math.min(0.45, relativeNoiseRatio)) : 0.2
  const noiseCutoff = Math.max(0.02, topScore * boundedNoiseRatio)
  const qualityCandidates = topScore > 0 ? rankedCandidates.filter((item, idx) => idx === 0 || item.score >= noiseCutoff) : rankedCandidates
  return packDiverseRecalledEntries(qualityCandidates, maxHits, budget, { historicalIds })
}

/** 按总字节预算组合单轮 `<recent_memory>`、`<core_memory>` 与 `<recalled_memory>` 三段上下文。 */
export function renderTurnContextWithBudget(params: {
  readonly query: string
  readonly maxBytes: number
  readonly renderStable: (budget: number) => { readonly text: string; readonly coreIds: ReadonlySet<MemoryId> }
  readonly renderRecent: (budget: number) => string
  readonly renderCore: (budget: number) => CoreContextResult
  readonly renderRelevant: (excludeIds: ReadonlySet<MemoryId>, budget: number, limit: number) => string
}): string {
  const { query, maxBytes, renderStable, renderRecent, renderCore, renderRelevant } = params
  if (maxBytes <= 0) return ''
  const hasQuery = query.trim().length >= 2
  if (!hasQuery || maxBytes < 512) {
    const stable = renderStable(maxBytes)
    const remAfterCore = maxBytes - Buffer.byteLength(stable.text, 'utf8') - (stable.text.length > 0 ? 1 : 0)
    const recalled = hasQuery && remAfterCore > 0 ? renderRelevant(stable.coreIds, remAfterCore, 3) : ''
    return [stable.text, recalled].filter(Boolean).join('\n')
  }
  const reservedForRecalled = Math.min(1024, Math.floor(maxBytes * 0.25))
  const reservedForCore = Math.min(1536, Math.floor(maxBytes * 0.35))
  const recent = renderRecent(Math.max(0, maxBytes - reservedForCore - reservedForRecalled - 2))
  const remAfterRecent = maxBytes - Buffer.byteLength(recent, 'utf8') - (recent.length > 0 ? 1 : 0)
  const core = renderCore(Math.max(0, remAfterRecent - reservedForRecalled - 1))
  const prefix = [recent, core.text].filter(Boolean).join('\n')
  const remForRecalled = maxBytes - Buffer.byteLength(prefix, 'utf8') - (prefix.length > 0 ? 1 : 0)
  const recalled = remForRecalled > 0 ? renderRelevant(core.ids, remForRecalled, 3) : ''
  return recalled.length === 0 ? renderStable(maxBytes).text : [recent, core.text, recalled].filter(Boolean).join('\n')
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
  const maxItems = rawMax !== undefined && Number.isFinite(rawMax) ? Math.min(12, Math.max(1, Math.trunc(rawMax))) : 3
  const rawWindow = options?.windowDays
  const windowDays = rawWindow !== undefined && Number.isFinite(rawWindow) ? Math.min(30, Math.max(1, Math.trunc(rawWindow))) : 7
  const windowMs = windowDays * 86_400_000
  let nextStaleAt = Number.POSITIVE_INFINITY
  const trackStaleAt = (candidateAt: number) => {
    if (Number.isFinite(candidateAt) && candidateAt > safeNow && candidateAt < nextStaleAt) nextStaleAt = candidateAt
  }
  const prefs = new Map(preferences.map(item => [item.factId, item]))
  const isSafeText = (text: string, detail = ''): boolean => {
    if (needsSensitiveConfirmation(text, detail)) return false
    try {
      refuseSecrets(text); if (detail.length > 0) refuseSecrets(detail); return true
    } catch { return false }
  }
  const cleanDigestText = (raw: string) => raw.replaceAll(/<\/?[\w:-]+>/gu, ' ').replaceAll(/\s+/gu, ' ').trim().slice(0, 60)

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
      if (blockedRecords.some(row => copies(cue.snippet, row.text))
        || pendingDrafts.some(draft => copies(cue.snippet, draft.text))) continue
      const clean = cleanDigestText(cue.snippet)
      if (clean.length < 2 || candidates.some(existing => normalized(existing.item.text) === normalized(clean))) continue
      candidates.push({
        item: {
          id: `cue:${cue.id}`, kind: cue.kind === 'promise' ? 'promise' : 'topic',
          category: 'cue', text: clean, summary: clean, updatedAt: cue.at,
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
 * @param approvedRecords - 当前视图下可见的有效记录列表。
 * @param limit - 最多返回的条目数（钳制在 1–20）。
 * @param nowMs - 当前时间戳（毫秒），默认取系统当前时间。
 * @returns 按紧迫度降序排列的学习域待复习条目列表。
 */
export function selectDueStudyReviews(
  approvedRecords: readonly MemoryRecord[],
  limit = 5,
  nowMs = Date.now(),
): DueStudyReviewItem[] {
  const due: DueStudyReviewItem[] = []
  for (const row of approvedRecords) {
    if (!isFsrsTrackedStudyRecord(row)) continue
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
    text: record.text.slice(0, 180),
  }))
  return `<study_review_due>\n${safeXmlJson(payload)}\n</study_review_due>`
}
