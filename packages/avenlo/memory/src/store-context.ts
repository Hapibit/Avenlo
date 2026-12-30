/** 记忆存储的纯上下文投影、有界裁剪、近期要点校验与核心/召回渲染逻辑。 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import { hasPriorityConstraintHubQuery, isAssociativeConstraintRecord } from './associative-consolidation.ts'
import { computeBeliefConfidence, computeBeliefRecallMultiplier } from './belief-engine.ts'
import { MIN_BM25_SCORE, prepareBM25Tokens } from './bm25.ts'
import { evaluateCompartmentForPassiveRecall, type EvaluateCompartmentParams, type TurnCompartment } from './confirmation-policy.ts'
import type { MemoryDocument } from './durable.ts'
import { recordVisible, refuseSecrets, visible as inScope } from './evolution.ts'
import { extractEntityKeys } from './fsrs.ts'
import { escapeXmlAngles, pickDefined, safeXmlJson, sliceSafeUtf16, stripUnsafeControlChars } from './internal-helpers.ts'
import { MIN_INDEX_BUDGET_BYTES, renderMemoryIndexBlock } from './memory-index-dir.ts'
import { hasPersonalFactRecallEvidence } from './personal-fact-query.ts'
import { AUTO_RECALL_CIRCUIT_BREAK_SCORE, CORE_MEMORY_CIRCUIT_BREAK_SCORE } from './retrieval-harness.ts'
import { evaluateSlotFirewall, type ActiveSlotProfile } from './slot-firewall.ts'
import { copies, extractCoreMemoryTexts, formatRecentContextText, sameSource } from './store-context-renderers.ts'
import { computeEbbinghausScore, isSessionSource, requireFound } from './store-evolution.ts'
import type {
  MemoryBeliefState, MemoryCategory, MemoryId, MemoryPreference, MemoryRecord, MemoryScope,
  MemoryView, RecentNote, RecentNoteInput,
} from './types.ts'
import { evaluateBiTemporalValidity, historySources, isRecordValidBiTemporal, memoryValidity } from './validity.ts'

export {
  buildPetDigestSnapshot, copies, extractCoreMemoryTexts, formatDueStudyContext, formatRecentContextText,
  renderRecentContext, renderVoiceSummaryFromRecords, sameSource, selectDueStudyReviews,
  type DueStudyReviewItem,
} from './store-context-renderers.ts'

/** 截断上下文正文时保留的最小 UTF-8 字节数下限。 */
const MIN_TRUNCATED_BODY_BYTES = 48

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** 注入 `<core_memory>` 或 `<recalled_memory>` 的单条上下文项。 */
export interface ContextEntryItem {
  readonly category: MemoryCategory
  readonly scope: MemoryScope['kind']
  readonly text: string
  readonly steps?: readonly string[]
  readonly pitfalls?: readonly string[]
}

/** `<core_memory>` 渲染结果及其包含的记忆 ID 集合。 */
export interface CoreContextResult {
  readonly text: string
  readonly ids: ReadonlySet<MemoryId>
}

/** `<recalled_memory>` 渲染结果及其实际纳入的记忆 ID 列表与原始置信指标。 */
export interface RecalledContextResult {
  readonly text: string
  readonly ids: readonly MemoryId[]
  readonly topScore?: number
  readonly topRawLexicalScore?: number
  readonly topSemanticScore?: number
  readonly top2Margin?: number
}

/** 稳定态上下文快照的拆分布局结果。 */
export interface StableContextParts {
  readonly text: string
  readonly recentText: string
  readonly coreText: string
  readonly coreIds: ReadonlySet<MemoryId>
}

/** 冻结期增量 `<memory_update>` 候选核心条目摘要。 */
export interface ActiveCoreCandidate {
  readonly id: MemoryId
  readonly category: MemoryCategory
  readonly scope: MemoryScope['kind']
  readonly text: string
  readonly truncated: boolean
}

/** 演化链路替代后的最新活跃条目摘要。 */
export interface ActiveReplacementInfo {
  readonly id: MemoryId
  readonly snippet: string
  readonly truncated: boolean
}

/** 带排序分数的候选记忆记录。 */
export interface ScoredMemoryRecord {
  readonly record: MemoryRecord
  readonly score: number
}

function compactProceduralHintsOf(
  row: MemoryRecord,
): { readonly steps?: readonly string[]; readonly pitfalls?: readonly string[] } {
  const skill = row.proceduralSkill
  if (skill === undefined) return {}
  const clampHint = (text: string): string => {
    const clean = stripUnsafeControlChars(text).replaceAll(/<\/?[\w:-]+[^>]*>/gu, ' ').replaceAll(/\s+/gu, ' ').trim()
    return clean.length > 80 ? `${sliceSafeUtf16(clean, 79)}…` : clean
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
    if (Buffer.byteLength(wrap([...entries, { ...baseItem, text: `${cps.slice(0, mid).join('')}…` }]), 'utf8') <= budget) {
      best = mid; lo = mid + 1
    } else hi = mid - 1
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
  readonly beliefOf?: ((record: MemoryRecord) => MemoryBeliefState | undefined) | undefined
  readonly isCodeDrifted?: ((record: MemoryRecord) => boolean) | undefined
  readonly activeSlotProfile?: ActiveSlotProfile | undefined
}): CoreContextResult {
  const {
    approvedRecords, preferences, maxBytesCap, sessionId, visible,
    maxBytes, now = Date.now(), contextHint, utilityScoreOf, beliefOf, isCodeDrifted, activeSlotProfile,
  } = params
  const empty: CoreContextResult = { text: '', ids: new Set<MemoryId>() }
  const defaultBudget = Math.min(maxBytesCap, 4096)
  const budget = maxBytes === undefined ? defaultBudget : Math.min(maxBytes, defaultBudget)
  if (budget <= 0) return empty

  const prefByFact = new Map<string, MemoryPreference>()
  for (const pref of preferences) prefByFact.set(pref.factId, pref)

  const nowIso = Number.isFinite(now) ? new Date(now).toISOString() : undefined
  const outOfWindow = approvedRecords.filter((record) => {
    if (!isRecordValidBiTemporal(record, {}, nowIso) || record.mastery === 'mastered' || record.mastery === 'resolved') return false
    if (isCodeDrifted?.(record) === true) return false
    if (activeSlotProfile !== undefined && evaluateSlotFirewall(record, activeSlotProfile).action === 'suppress') return false
    const pinned = prefByFact.get(record.factId)?.pinned === true
    if (!pinned && utilityScoreOf !== undefined && utilityScoreOf(record.id) <= CORE_MEMORY_CIRCUIT_BREAK_SCORE) return false
    if (!pinned) {
      const belief = beliefOf !== undefined ? beliefOf(record) : record.beliefState
      if (belief !== undefined && (computeBeliefRecallMultiplier(belief) <= 0.72
        || (belief.refutingEvidence >= 2 && computeBeliefConfidence(belief.supportingEvidence, belief.refutingEvidence) <= 0.35))) {
        return false
      }
    }
    return !(isSessionSource(record.source) && record.source.sessionId === sessionId && record.source.seqs.some(seq => visible.has(seq)))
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
  const mutedKey = resolvedView.mutedIds !== undefined && resolvedView.mutedIds.size > 0
    ? `\0muted:${[...resolvedView.mutedIds].sort().join(',')}`
    : ''
  return `${sessionId}\0${resolvedView.sessionId}\0${resolvedView.workspaceId ?? ''}\0${maxBytes}\0${visibleKey}\0${slotProfileKey ?? ''}\0${codeDriftKey ?? ''}${mutedKey}`
}

/**
 * 按统一保底配额算法在 `<core_memory>` 与 `<recent_memory>` 之间分配字节预算，防止近期要点饿死核心记忆。
 * @param params - 预算总额与两段渲染回调。
 * @returns 拆分的 `<recent_memory>`、`<core_memory>` 及其合并文本与 ID 集合。
 */
export function computeStableContextParts(params: {
  readonly maxBytes: number
  readonly renderCore: (budget: number) => CoreContextResult
  readonly renderRecent: (budget: number, excludeTexts?: ReadonlySet<string>) => string
  readonly coreExcludeTextsOf?: (core: CoreContextResult) => ReadonlySet<string> | undefined
}): StableContextParts {
  const { maxBytes, renderCore, renderRecent, coreExcludeTextsOf } = params
  if (maxBytes <= 0) return { text: '', recentText: '', coreText: '', coreIds: new Set<MemoryId>() }
  // 为 <core_memory> 预留稳态保底配额，避免大量 <recent_memory> 饿死核心记忆；未使用空间再回补给近期要点。
  const probeCore = renderCore(maxBytes)
  const probeCoreBytes = Buffer.byteLength(probeCore.text, 'utf8')
  const coreReserved = probeCore.text.length > 0
    ? Math.min(probeCoreBytes, Math.min(1800, Math.floor(maxBytes * 0.45)))
    : 0
  const recentBudget = Math.max(0, maxBytes - coreReserved - (coreReserved > 0 ? 1 : 0))
  // 仅以保底可落盘的核心子集做 <recent_memory> 去重，防止大预算探针剔除后又在小预算终版被截掉造成双端丢失。
  const guaranteedCore = probeCore.text.length === 0
    ? probeCore
    : coreReserved >= probeCoreBytes
      ? probeCore
      : renderCore(coreReserved)
  const coreExcludeTexts = guaranteedCore.text.length > 0
    ? (coreExcludeTextsOf?.(guaranteedCore) ?? extractCoreMemoryTexts(guaranteedCore.text))
    : undefined
  const recentText = recentBudget > 0 ? renderRecent(recentBudget, coreExcludeTexts) : ''
  const remAfterRecent = maxBytes - Buffer.byteLength(recentText, 'utf8') - (recentText.length > 0 ? 1 : 0)
  const core = (probeCore.text.length === 0 || recentText.length === 0 || remAfterRecent >= probeCoreBytes)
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
      coreSnippets.set(id, escapeXmlAngles(sliceSafeUtf16(stripUnsafeControlChars(row.text).replaceAll(/\s+/gu, ' ').trim(), 48)))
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
    const cleaned = stripUnsafeControlChars(row.text).replaceAll(/\s+/gu, ' ').trim()
    if (cleaned.length === 0) continue
    const truncated = cleaned.length > MAX_DELTA_UPDATE_CHARS
    const snippet = escapeXmlAngles(truncated ? `${sliceSafeUtf16(cleaned, MAX_DELTA_UPDATE_CHARS)}…` : cleaned)
    out.push({ id: row.id, category: row.category, scope: row.scope.kind, text: snippet, truncated })
  }
  return out
}

/** 根会话冻结期渲染：保持先前捕获的 `<core_memory>` 字节不变，仅用剩余预算动态渲染 `<recent_memory>`。 */
export function renderStableWithFrozenCoreText(params: {
  readonly frozenCoreText: string
  readonly maxBytes: number
  readonly renderRecent: (budget: number, excludeTexts?: ReadonlySet<string>) => string
  readonly renderFallbackStable: (budget: number) => string
}): string {
  const { frozenCoreText, maxBytes, renderRecent, renderFallbackStable } = params
  if (maxBytes <= 0) return ''
  const frozenBytes = frozenCoreText.length > 0 ? Buffer.byteLength(frozenCoreText, 'utf8') : 0
  if (frozenBytes === 0) return renderRecent(maxBytes)
  if (frozenBytes > maxBytes) return renderFallbackStable(maxBytes)
  const recentBudget = Math.max(0, maxBytes - frozenBytes - 1)
  const excludeTexts = extractCoreMemoryTexts(frozenCoreText)
  const recentText = recentBudget > 0 ? renderRecent(recentBudget, excludeTexts.size > 0 ? excludeTexts : undefined) : ''
  return [recentText, frozenCoreText].filter(Boolean).join('\n')
}

/** 沿 `supersededBy` / `replaces` / `historyFrom` 有向演化图广度优先查找被替代后的最新有效条目。 */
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
          const cleaned = stripUnsafeControlChars(candidate.text).replaceAll(/\s+/gu, ' ').trim()
          if (cleaned.length > 0) {
            const truncated = cleaned.length > MAX_DELTA_REPLACEMENT_CHARS
            const snippet = escapeXmlAngles(truncated ? `${sliceSafeUtf16(cleaned, MAX_DELTA_REPLACEMENT_CHARS)}…` : cleaned)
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

const RECALL_QUERY_STRIP_TAG_RE = new RegExp(
  String.raw`<\/?(?:core_memory|recent_memory|recalled_memory|memory_index|memory_delta|memory_update|`
  + String.raw`memory_invalidation|pitfall_guidance|study_review_due|prospective_reminder|`
  + String.raw`episodic_timeline_history|memory_conflict_clarify|memory_forgotten_tombstone|`
  + String.raw`memory_evidence_gap|companion_expression|system-reminder)[^>]*>`,
  'giu',
)

/** 清洗并采样预召回查询文本：剥离所有内部记忆/系统注入 XML 标签，超长粘贴采用头尾各 240 字符采样。 */
export function sanitizeRecallQuery(rawQuery: string): string {
  const collapsed = stripUnsafeControlChars(rawQuery).replaceAll(RECALL_QUERY_STRIP_TAG_RE, ' ').replaceAll(/\s+/gu, ' ').trim()
  if (collapsed.length <= 480) return collapsed
  // 长粘贴（报错堆栈/数学题）采用头尾各 240 字采样，既保留题干/模块头又不丢失末尾核心问题。
  const tailStart = collapsed.length - 240
  const safeTailStart = collapsed.charCodeAt(tailStart) >= 0xdc00 && collapsed.charCodeAt(tailStart) <= 0xdfff ? tailStart + 1 : tailStart
  return `${sliceSafeUtf16(collapsed, 240)} ${collapsed.slice(safeTailStart)}`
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

/** 将检索后验复合价值乘子钳制到单一有界区间 `[0.60, 1.50]`，防止多维因子连乘放大或压垮相关性排序。 */
function clampRecallValueFactor(rawValueFactor: number): number {
  return Number.isFinite(rawValueFactor) ? Math.max(0.6, Math.min(1.5, rawValueFactor)) : 1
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
  readonly semanticScores?: ReadonlyMap<MemoryId, number> | undefined
}): (record: MemoryRecord) => {
  readonly pinned: boolean
  readonly compartmentMultiplier: number
  readonly isHistorical: boolean
} | undefined {
  const {
    sessionId, visible, preferences, excludeIds, excludeTexts, utilityScoreOf,
    now, isCodeDrifted, activeSlotProfile, turnCompartment, query, queryEntities, semanticScores,
  } = params
  const nowIso = Number.isFinite(now) ? new Date(now).toISOString() : undefined
  const biTemporalQuery = query.trim().length > 0 ? { queryText: query } : {}
  const resolvedQueryEntities = queryEntities ?? (
    turnCompartment !== undefined && query.trim().length > 0 ? new Set(extractEntityKeys({ text: query })) : new Set<string>()
  )
  const priorityConstraintQuery = query.trim().length > 0 && hasPriorityConstraintHubQuery(query)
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
    const bypassPersonalFact = hasPersonalFactRecallEvidence(record.text, query)
    const bypassSafetyConstraint = priorityConstraintQuery
      && (record.reusableKind === 'constraint' || isAssociativeConstraintRecord(record))
    const rawSem = semanticScores?.get(record.id)
    const semanticScore = rawSem !== undefined && Number.isFinite(rawSem) ? rawSem : undefined
    const compParams: EvaluateCompartmentParams & {
      readonly bypassPersonalFact?: boolean
      readonly bypassSafetyConstraint?: boolean
      readonly semanticScore?: number
    } = {
      compartment: turnCompartment, record, query, queryEntities: resolvedQueryEntities,
      ...pickDefined({
        bypassPersonalFact: bypassPersonalFact ? true : undefined,
        bypassSafetyConstraint: bypassSafetyConstraint ? true : undefined,
        semanticScore,
      }),
    }
    const comp = evaluateCompartmentForPassiveRecall(compParams)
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
    readonly topSemanticScore?: number | undefined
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
      topScore: candidates[0]?.score, topRawLexicalScore: options?.topRawLexicalScore,
      topSemanticScore: options?.topSemanticScore, top2Margin: options?.top2Margin,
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
  readonly beliefMultiplierOf?: ((id: MemoryId) => number) | undefined
  readonly utilityMultiplierOf?: ((id: MemoryId) => number) | undefined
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
    sessionId, visible, effective, preferences, scoredHits, expandWithPpr, effectiveEbbinghausScore,
    utilityScoreOf, lexicalNoiseRatio, pprMinScore, excludeIds, excludeTexts, budget, limit, now = Date.now(),
    isCodeDrifted, activeSlotProfile, turnCompartment, query = '', queryEntities, tokenSetOf,
  } = params
  const resolveBeliefMultiplier = params.beliefMultiplierOf ?? params.utilityMultiplierOf ?? (() => 1)
  const effectiveById = params.effectiveById ?? new Map(effective.map(item => [item.id, item]))
  const maxHits = Math.min(limit, 5), candidateLimit = Math.min(24, Math.max(maxHits * 4, 16))
  const evaluateCandidate = createPassiveRecallEvaluator({
    sessionId, visible, preferences, excludeIds, excludeTexts, utilityScoreOf,
    now, isCodeDrifted, activeSlotProfile, turnCompartment, query, queryEntities,
  })
  const scoreFor = (record: MemoryRecord, meta: { readonly pinned: boolean; readonly compartmentMultiplier: number }): number =>
    clampRecallValueFactor(
      recallScopeMultiplier(record) * effectiveEbbinghausScore(record, meta.pinned, now)
      * resolveBeliefMultiplier(record.id) * meta.compartmentMultiplier,
    )
  const eligibleHits: {
    readonly hit: { readonly id: MemoryId; readonly score: number; readonly lexicalScore: number }
    readonly record: MemoryRecord
    readonly meta: NonNullable<ReturnType<typeof evaluateCandidate>>
  }[] = []
  let topEligibleLexicalScore = 0, secondRawLexicalScore = 0
  for (const hit of scoredHits) {
    const record = effectiveById.get(hit.id)
    if (record === undefined) continue
    const meta = evaluateCandidate(record)
    if (meta === undefined) continue
    if (hit.lexicalScore > topEligibleLexicalScore) {
      secondRawLexicalScore = topEligibleLexicalScore
      topEligibleLexicalScore = hit.lexicalScore
    } else if (hit.lexicalScore > secondRawLexicalScore) secondRawLexicalScore = hit.lexicalScore
    eligibleHits.push({ hit, record, meta })
  }
  const topRawLexicalScore = topEligibleLexicalScore
  const minEligibleLexical = Math.max(MIN_BM25_SCORE, topEligibleLexicalScore * lexicalNoiseRatio)
  const scoredCandidates: ScoredMemoryRecord[] = []
  const historicalIds = new Set<MemoryId>()
  let strongLexicalHits = 0
  if (topEligibleLexicalScore > 0) {
    for (const { hit, record, meta } of eligibleHits) {
      if (hit.lexicalScore < topEligibleLexicalScore && hit.lexicalScore < minEligibleLexical) continue
      if (hit.lexicalScore >= topEligibleLexicalScore * 0.65) strongLexicalHits += 1
      if (meta.isHistorical) historicalIds.add(record.id)
      scoredCandidates.push({ record, score: (0.5 * (hit.lexicalScore / topEligibleLexicalScore)) * scoreFor(record, meta) })
      if (scoredCandidates.length >= candidateLimit) break
    }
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
    for (const [rawId, pprScore] of [...pprScores.entries()].sort((a, b) => b[1] - a[1])) {
      if (pprScore < pprMinScore) continue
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
  readonly rawLexicalScores?: ReadonlyMap<MemoryId, number> | undefined
  readonly semanticScores?: ReadonlyMap<MemoryId, number> | undefined
  readonly preferences: readonly MemoryPreference[]
  readonly sessionId: SessionId
  readonly visible: ReadonlySet<number>
  readonly coreIds: ReadonlySet<MemoryId>
  readonly excludeTexts?: ReadonlySet<string> | undefined
  readonly effectiveEbbinghausScore?: ((record: MemoryRecord, pinned: boolean, nowMs: number) => number) | undefined
  readonly beliefMultiplierOf?: ((id: MemoryId) => number) | undefined
  readonly utilityMultiplierOf?: ((id: MemoryId) => number) | undefined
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
    records, recordScores, rawLexicalScores, semanticScores, preferences, sessionId, visible, coreIds, excludeTexts,
    effectiveEbbinghausScore, utilityScoreOf, relativeNoiseRatio = 0.2, maxHits, budget,
    now = Date.now(), isCodeDrifted, activeSlotProfile, turnCompartment, query = '', queryEntities,
  } = params
  const resolveBeliefMultiplier = params.beliefMultiplierOf ?? params.utilityMultiplierOf ?? (() => 1)
  const retentionScoreOf = effectiveEbbinghausScore ?? computeEbbinghausScore
  const evaluateCandidate = createPassiveRecallEvaluator({
    sessionId, visible, preferences: new Map(preferences.map(item => [item.factId, item])),
    excludeIds: coreIds, excludeTexts, utilityScoreOf, now, isCodeDrifted, activeSlotProfile, turnCompartment, query, queryEntities,
    semanticScores,
  })
  const eligible: { readonly record: MemoryRecord; readonly meta: NonNullable<ReturnType<typeof evaluateCandidate>> }[] = []
  const historicalIds = new Set<MemoryId>()
  let topRawScore = 0, topLexical = 0, topSemantic: number | undefined
  for (const record of records) {
    const meta = evaluateCandidate(record)
    if (meta === undefined) continue
    if (meta.isHistorical) historicalIds.add(record.id)
    const rawScore = recordScores?.get(record.id)
    if (rawScore !== undefined && Number.isFinite(rawScore) && rawScore > topRawScore) topRawScore = rawScore
    const rawLex = rawLexicalScores?.get(record.id)
    if (rawLex !== undefined && Number.isFinite(rawLex) && rawLex > topLexical) topLexical = rawLex
    const rawSem = semanticScores?.get(record.id)
    if (rawSem !== undefined && Number.isFinite(rawSem) && (topSemantic === undefined || rawSem > topSemantic)) topSemantic = rawSem
    eligible.push({ record, meta })
  }
  if (eligible.length === 0) return { text: '', ids: [] }
  const scoredCandidates: ScoredMemoryRecord[] = eligible.map(({ record, meta }, rank) => {
    const rawScore = recordScores?.get(record.id)
    const hasRaw = topRawScore > 0 && rawScore !== undefined && Number.isFinite(rawScore) && rawScore > 0
    const baseFactor = hasRaw ? 0.5 * (rawScore / topRawScore) : 1 / (rank + 2)
    const baseValueMult = clampRecallValueFactor(
      recallScopeMultiplier(record) * retentionScoreOf(record, meta.pinned, now) * meta.compartmentMultiplier,
    )
    const rawBelief = resolveBeliefMultiplier(record.id)
    const beliefMult = Number.isFinite(rawBelief) ? Math.min(1.5, Math.max(0.05, rawBelief)) : 1
    const score = baseFactor * Math.min(1.5, baseValueMult * beliefMult)
    return { record, score }
  })
  sortScoredCandidates(scoredCandidates)
  const rankedCandidates = params.rerankCandidates !== undefined && scoredCandidates.length > 1
    ? params.rerankCandidates(scoredCandidates) : scoredCandidates
  const topScore = rankedCandidates[0]?.score ?? 0
  const boundedNoiseRatio = Number.isFinite(relativeNoiseRatio) ? Math.max(0.12, Math.min(0.45, relativeNoiseRatio)) : 0.2
  const noiseCutoff = Math.max(0.02, topScore * boundedNoiseRatio)
  const qualityCandidates = topScore > 0 ? rankedCandidates.filter((item, idx) => idx === 0 || item.score >= noiseCutoff) : rankedCandidates
  const topRawLexicalScore = rawLexicalScores !== undefined
    ? topLexical : (semanticScores === undefined && topRawScore > 0 ? topRawScore : undefined)
  return packDiverseRecalledEntries(qualityCandidates, maxHits, budget, {
    historicalIds, ...pickDefined({ topRawLexicalScore, topSemanticScore: topSemantic }),
  })
}

/** 按总字节预算组合单轮 `<recent_memory>`、`<core_memory>` 与 `<recalled_memory>` 三段上下文。 */
export function renderTurnContextWithBudget(params: {
  readonly query: string
  readonly maxBytes: number
  readonly renderStable: (budget: number) => { readonly text: string; readonly coreIds: ReadonlySet<MemoryId> }
  readonly renderRecent: (budget: number, excludeTexts?: ReadonlySet<string>) => string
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
  const guaranteedCore = renderCore(reservedForCore)
  const excludeTexts = guaranteedCore.text.length > 0 ? extractCoreMemoryTexts(guaranteedCore.text) : undefined
  const recent = renderRecent(Math.max(0, maxBytes - reservedForCore - reservedForRecalled - 2), excludeTexts)
  const remAfterRecent = maxBytes - Buffer.byteLength(recent, 'utf8') - (recent.length > 0 ? 1 : 0)
  const core = renderCore(Math.max(0, remAfterRecent - reservedForRecalled - 1))
  const prefix = [recent, core.text].filter(Boolean).join('\n')
  const remForRecalled = maxBytes - Buffer.byteLength(prefix, 'utf8') - (prefix.length > 0 ? 1 : 0)
  const recalled = remForRecalled > 0 ? renderRelevant(core.ids, remForRecalled, 3) : ''
  return recalled.length === 0 ? renderStable(maxBytes).text : [recent, core.text, recalled].filter(Boolean).join('\n')
}
