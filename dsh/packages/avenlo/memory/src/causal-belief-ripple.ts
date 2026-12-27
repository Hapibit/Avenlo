/**
 * 因果信念波纹引擎（Causal Belief Ripple Engine）。
 * 当某条核心记忆被取代或反转时，零模型（0-LLM <5ms）构建基于规范实体键 + 显式 `derivedFrom`/`historyFrom` 谱系
 * + IDF 门控重合度的局部邻接图并做 1..3 跳因果传播，识别下游衍生记忆中的直接矛盾，生成可审查修复提案并可驱动信念衰减。
 */
import type { MemoryBeliefState, MemoryId, MemoryRecord, MemoryScope } from './types.ts'
import {
  AVOIDANCE_OR_REVERSAL_RE,
  HISTORICAL_PAST_RE,
  applyPureBeliefRefute,
  collectSharedBridgeEntities,
  formatAnchorLabel,
  getCachedRippleAnchors,
  isIdfEligibleAnchor,
  resolveRippleAnchors,
  sameRippleScopeLineage,
  sameStringList,
  type ResolvedRippleAnchors,
} from './causal-belief-ripple-helpers.ts'

/** 因果波纹实体倒排超级节点最大度数上限，避免 10k 规模高频锚点邻接雪崩。 */
export const MAX_RIPPLE_ANCHOR_DEGREE = 48

/** 1-hop 直接矛盾因果波纹触发信念反驳的默认最低置信度门槛。 */
export const RIPPLE_BELIEF_REFUTE_MIN_CONFIDENCE = 0.85

/** 1-hop 直接矛盾因果波纹注入贝叶斯反驳的默认权重。 */
export const RIPPLE_BELIEF_REFUTE_WEIGHT = 2.0

/** 因果波纹节点受影响等级。 */
export type CausalRippleClassification = 'contradicted_consequence' | 'needs_recheck' | 'unaffected'

/** 因果波纹修复建议动作。 */
export type CausalRippleSuggestedAction = 'invalidate' | 'review' | 'keep_historical'

/** 单条下游活跃记忆的因果波纹评估结果。 */
export interface CausalRippleNodeAssessment {
  readonly recordId: MemoryId
  readonly text: string
  readonly classification: CausalRippleClassification
  readonly rippleReason: string
  readonly hopDistance: 1 | 2 | 3
  readonly sharedEntities: readonly string[]
  readonly suggestedAction: CausalRippleSuggestedAction
  readonly confidence: number
}

/** 面向人类或整理的非破坏性修复提案。 */
export interface RippleRepairProposal {
  readonly targetRecordId: MemoryId
  readonly targetText: string
  readonly causedByRecordId: MemoryId
  readonly newFactText: string
  readonly classification: Exclude<CausalRippleClassification, 'unaffected'>
  readonly suggestedAction: CausalRippleSuggestedAction
  readonly reason: string
  readonly hopDistance: 1 | 2 | 3
  readonly sharedEntities: readonly string[]
}

/** 挂入 MemoryHealthReport / MemoryOverview 的因果波纹告警摘要。 */
export interface CausalRippleAlert {
  readonly id: string
  readonly createdAt: string
  readonly triggerRecordId: MemoryId
  readonly triggerText: string
  readonly scope?: MemoryScope
  readonly supersededRecordId?: MemoryId
  readonly supersededText?: string
  readonly proposals: readonly RippleRepairProposal[]
}

/** `analyzeCausalBeliefRipple` 的完整分析输出。 */
export interface CausalRippleReport {
  readonly triggerRecordId: MemoryId
  readonly supersededRecordId?: MemoryId
  /** 本次波纹分析覆盖的全部被取代记忆 ID 列表（支持多条取代/合并场景不丢弃 `[1..N]`）。 */
  readonly supersededRecordIds?: readonly MemoryId[]
  readonly oldAnchors: readonly string[]
  readonly newAnchors: readonly string[]
  readonly durationMs: number
  readonly affected: readonly CausalRippleNodeAssessment[]
  readonly contradictedCount: number
  readonly recheckCount: number
  readonly proposals: readonly RippleRepairProposal[]
  readonly alert?: CausalRippleAlert
}

/** 触发事实的最小输入形态。 */
export type RippleFactInput = Pick<MemoryRecord, 'id' | 'text'> & {
  readonly tags?: readonly string[]
  readonly topic?: string
  readonly scene?: string
  readonly createdAt?: string
  readonly scope?: MemoryScope
  readonly slotKey?: string
  readonly globs?: readonly string[]
}

/** 信念更新方向（与 `BeliefUpdateOutcome` 结构一致，保持客户端构建零 Node 依赖）。 */
export type CausalRippleBeliefOutcome = 'support' | 'refute' | 'condition_split'

/** 可选信念更新回调接口（与 `MemoryUsageTracker.recordBeliefUpdate` 签名完全对齐）。 */
export interface CausalRippleBeliefRecorder {
  recordBeliefUpdate(
    id: MemoryId,
    outcome: CausalRippleBeliefOutcome,
    options?: {
      readonly baseBelief?: MemoryBeliefState | undefined
      readonly weight?: number | undefined
      readonly condition?: string | undefined
      readonly nowIso?: string | undefined
    },
  ): MemoryBeliefState
}

/** 单条下游受波及记录经 1-hop 矛盾反驳后的信念增量结果（仅用于 `<recalled_memory>` 排序，绝不改写 `<core_memory>`）。 */
export interface CausalRippleBeliefDelta {
  readonly recordId: MemoryId
  readonly previousBelief: MemoryBeliefState | undefined
  readonly nextBelief: MemoryBeliefState
  readonly triggerRecordId: MemoryId
  readonly confidence: number
  readonly reason: string
}

interface CachedRippleGraph {
  readonly len: number
  readonly activeCount: number
  readonly refs: readonly (MemoryRecord | undefined)[]
  readonly statuses: readonly (MemoryRecord['status'] | undefined)[]
  readonly texts: readonly string[]
  readonly topics: readonly (string | undefined)[] | undefined
  readonly slotKeys: readonly (string | undefined)[] | undefined
  readonly tagsSnaps: readonly (readonly string[] | undefined)[] | undefined
  readonly globsSnaps: readonly (readonly string[] | undefined)[] | undefined
  readonly historySnaps: readonly (readonly string[] | undefined)[] | undefined
  readonly derivedSnaps: readonly (readonly string[] | undefined)[] | undefined
  readonly anchorList: ReadonlySet<string>[]
  readonly invertedIndex: Map<string, number[]>
  readonly docFreq: Map<string, number>
  readonly historyIndex: Map<MemoryId, number[]>
  readonly derivedIndex: Map<MemoryId, number[]>
}

const rippleGraphCache = new WeakMap<readonly MemoryRecord[], CachedRippleGraph>()

function isSparseStringListEqual(
  current: readonly string[] | undefined,
  snaps: readonly (readonly string[] | undefined)[] | undefined,
  index: number,
): boolean {
  if (snaps === undefined) return current === undefined
  const snap = snaps[index]
  return current === snap || sameStringList(current, snap)
}

function isFastSnapshotCurrent(
  allRecords: readonly MemoryRecord[],
  refs: readonly (MemoryRecord | undefined)[],
  statuses: readonly (MemoryRecord['status'] | undefined)[],
  texts: readonly string[],
): boolean {
  for (let i = 0, len = allRecords.length; i < len; i += 1) {
    const rec = allRecords[i]
    if (refs[i] !== rec) return false
    if (rec === undefined) continue
    if (
      statuses[i] !== rec.status
      || texts[i] !== rec.text
      || rec.topic !== undefined
      || rec.slotKey !== undefined
      || rec.tags !== undefined
      || rec.globs !== undefined
      || rec.historyFrom !== undefined
      || rec.derivedFrom !== undefined
    ) {
      return false
    }
  }
  return true
}

function isGraphSnapshotCurrent(existing: CachedRippleGraph, allRecords: readonly MemoryRecord[]): boolean {
  const len = allRecords.length
  if (existing.len !== len) return false
  const { refs, statuses, texts, topics, slotKeys, tagsSnaps, globsSnaps, historySnaps, derivedSnaps } = existing
  if (
    topics === undefined
    && slotKeys === undefined
    && tagsSnaps === undefined
    && globsSnaps === undefined
    && historySnaps === undefined
    && derivedSnaps === undefined
  ) {
    return isFastSnapshotCurrent(allRecords, refs, statuses, texts)
  }
  for (let i = 0; i < len; i += 1) {
    const rec = allRecords[i]
    if (refs[i] !== rec) return false
    if (rec === undefined) continue
    if (
      statuses[i] !== rec.status
      || texts[i] !== rec.text
      || (topics === undefined ? rec.topic !== undefined : topics[i] !== rec.topic)
      || (slotKeys === undefined ? rec.slotKey !== undefined : slotKeys[i] !== rec.slotKey)
    ) {
      return false
    }
    if (
      !isSparseStringListEqual(rec.tags, tagsSnaps, i)
      || !isSparseStringListEqual(rec.globs, globsSnaps, i)
      || !isSparseStringListEqual(rec.historyFrom, historySnaps, i)
      || !isSparseStringListEqual(rec.derivedFrom, derivedSnaps, i)
    ) {
      return false
    }
  }
  return true
}

function getOrBuildRippleGraph(allRecords: readonly MemoryRecord[]): CachedRippleGraph {
  const existing = rippleGraphCache.get(allRecords)
  if (existing !== undefined && isGraphSnapshotCurrent(existing, allRecords)) {
    return existing
  }
  const len = allRecords.length
  const refs: (MemoryRecord | undefined)[] = []
  const statuses: (MemoryRecord['status'] | undefined)[] = []
  const texts: string[] = []
  let topics: (string | undefined)[] | undefined
  let slotKeys: (string | undefined)[] | undefined
  let tagsSnaps: (readonly string[] | undefined)[] | undefined
  let globsSnaps: (readonly string[] | undefined)[] | undefined
  let historySnaps: (readonly string[] | undefined)[] | undefined
  let derivedSnaps: (readonly string[] | undefined)[] | undefined
  const anchorList: ReadonlySet<string>[] = []
  const invertedIndex = new Map<string, number[]>()
  const docFreq = new Map<string, number>()
  const historyIndex = new Map<MemoryId, number[]>()
  const derivedIndex = new Map<MemoryId, number[]>()
  let activeCount = 0

  for (let i = 0; i < len; i += 1) {
    const rec = allRecords[i]
    refs.push(rec)
    if (rec === undefined) {
      statuses.push(undefined)
      texts.push('')
      anchorList.push(new Set())
      continue
    }
    statuses.push(rec.status)
    texts.push(rec.text)
    if (rec.topic !== undefined) {
      topics ??= new Array<string | undefined>(len)
      topics[i] = rec.topic
    }
    if (rec.slotKey !== undefined) {
      slotKeys ??= new Array<string | undefined>(len)
      slotKeys[i] = rec.slotKey
    }
    if (rec.tags !== undefined) {
      tagsSnaps ??= new Array<readonly string[] | undefined>(len)
      tagsSnaps[i] = rec.tags.slice()
    }
    if (rec.globs !== undefined) {
      globsSnaps ??= new Array<readonly string[] | undefined>(len)
      globsSnaps[i] = rec.globs.slice()
    }
    if (rec.historyFrom !== undefined) {
      historySnaps ??= new Array<readonly string[] | undefined>(len)
      historySnaps[i] = rec.historyFrom.slice()
    }
    if (rec.derivedFrom !== undefined) {
      derivedSnaps ??= new Array<readonly string[] | undefined>(len)
      derivedSnaps[i] = rec.derivedFrom.slice()
    }
    const anchors = getCachedRippleAnchors(rec)
    anchorList.push(anchors)
    if (rec.historyFrom !== undefined) {
      for (const hid of rec.historyFrom) {
        const hb = historyIndex.get(hid)
        if (hb === undefined) historyIndex.set(hid, [i])
        else hb.push(i)
      }
    }
    if (rec.derivedFrom !== undefined) {
      for (const did of rec.derivedFrom) {
        const db = derivedIndex.get(did)
        if (db === undefined) derivedIndex.set(did, [i])
        else db.push(i)
      }
    }
    if (rec.status !== 'active') continue
    activeCount += 1
    for (const anchor of anchors) {
      docFreq.set(anchor, (docFreq.get(anchor) ?? 0) + 1)
      const bucket = invertedIndex.get(anchor)
      if (bucket === undefined) invertedIndex.set(anchor, [i])
      else if (bucket.length < MAX_RIPPLE_ANCHOR_DEGREE) bucket.push(i)
    }
  }
  const built: CachedRippleGraph = {
    len,
    activeCount,
    refs,
    statuses,
    texts,
    topics,
    slotKeys,
    tagsSnaps,
    globsSnaps,
    historySnaps,
    derivedSnaps,
    anchorList,
    invertedIndex,
    docFreq,
    historyIndex,
    derivedIndex,
  }
  rippleGraphCache.set(allRecords, built)
  return built
}

function isRippleFactList(
  value: RippleFactInput | readonly RippleFactInput[],
): value is readonly RippleFactInput[] {
  return Array.isArray(value)
}

function isRippleReportList(
  value: CausalRippleReport | readonly CausalRippleReport[],
): value is readonly CausalRippleReport[] {
  return Array.isArray(value)
}

type RippleVisitKind = 'lineage' | 'departed' | 'reversal' | 'propagated'

interface RippleVisitedNode {
  readonly hop: 1 | 2 | 3
  readonly shared: string[]
  readonly kind: RippleVisitKind
}

function normalizeSupersededFacts(
  supersededRecord: RippleFactInput | readonly RippleFactInput[] | undefined,
): readonly RippleFactInput[] {
  if (supersededRecord === undefined) return []
  return isRippleFactList(supersededRecord) ? supersededRecord : [supersededRecord]
}

function evaluateHop1Candidate(
  rec: MemoryRecord,
  recAnchors: ReadonlySet<string>,
  eligibleDeparted: readonly string[],
  eligibleReversal: readonly string[],
  supersededIdSet: ReadonlySet<MemoryId>,
): RippleVisitedNode | undefined {
  const recAvoids = AVOIDANCE_OR_REVERSAL_RE.test(rec.text)
  const hitDeparted = eligibleDeparted.filter(a => recAnchors.has(a))
  const hitReversal = recAvoids ? [] : eligibleReversal.filter(a => recAnchors.has(a))
  const linkedByDerived = rec.derivedFrom?.some(pid => supersededIdSet.has(pid)) ?? false
  const linkedByHistory = rec.historyFrom?.some(hid => supersededIdSet.has(hid)) ?? false
  if (!linkedByDerived && hitDeparted.length === 0 && hitReversal.length === 0 && !linkedByHistory) {
    return undefined
  }
  const shared = [...new Set([...hitDeparted, ...hitReversal].map(formatAnchorLabel))]
  let kind: RippleVisitKind = 'propagated'
  if (linkedByDerived) kind = 'lineage'
  else if (hitDeparted.length > 0) kind = 'departed'
  else if (hitReversal.length > 0) kind = 'reversal'
  return { hop: 1, shared, kind }
}

function collectHop1RippleSeeds(params: {
  readonly graph: CachedRippleGraph
  readonly supersededList: readonly RippleFactInput[]
  readonly supersededIdSet: ReadonlySet<MemoryId>
  readonly eligibleDeparted: readonly string[]
  readonly eligibleReversal: readonly string[]
  readonly isEligibleCandidate: (idx: number) => MemoryRecord | undefined
}): { readonly visited: Map<number, RippleVisitedNode>; readonly queue: number[] } {
  const { graph, supersededList, supersededIdSet, eligibleDeparted, eligibleReversal, isEligibleCandidate } = params
  const seedIndices = new Set<number>()
  for (const a of eligibleDeparted) {
    for (const idx of graph.invertedIndex.get(a) ?? []) seedIndices.add(idx)
  }
  for (const a of eligibleReversal) {
    for (const idx of graph.invertedIndex.get(a) ?? []) seedIndices.add(idx)
  }
  for (const sup of supersededList) {
    for (const idx of graph.derivedIndex.get(sup.id) ?? []) seedIndices.add(idx)
    for (const idx of graph.historyIndex.get(sup.id) ?? []) seedIndices.add(idx)
  }

  const visited = new Map<number, RippleVisitedNode>()
  const queue: number[] = []
  for (const i of seedIndices) {
    const rec = isEligibleCandidate(i)
    if (rec === undefined || HISTORICAL_PAST_RE.test(rec.text)) continue
    const node = evaluateHop1Candidate(
      rec,
      graph.anchorList[i] ?? new Set<string>(),
      eligibleDeparted,
      eligibleReversal,
      supersededIdSet,
    )
    if (node !== undefined) {
      visited.set(i, node)
      queue.push(i)
    }
  }
  return { visited, queue }
}

function enqueueDerivedNeighbors(params: {
  readonly srcRec: MemoryRecord | undefined
  readonly nextHop: 2 | 3
  readonly derivedIndex: ReadonlyMap<MemoryId, readonly number[]>
  readonly isEligibleCandidate: (idx: number) => MemoryRecord | undefined
  readonly visited: Map<number, RippleVisitedNode>
  readonly queue: number[]
}): void {
  const { srcRec, nextHop, derivedIndex, isEligibleCandidate, visited, queue } = params
  if (srcRec === undefined) return
  for (const nextIdx of derivedIndex.get(srcRec.id) ?? []) {
    if (visited.has(nextIdx)) continue
    const neighborRec = isEligibleCandidate(nextIdx)
    if (neighborRec === undefined || HISTORICAL_PAST_RE.test(neighborRec.text)) continue
    visited.set(nextIdx, { hop: nextHop, shared: ['derivedFrom'], kind: 'propagated' })
    queue.push(nextIdx)
  }
}

function enqueueBridgeAnchorNeighbors(params: {
  readonly bridgeAnchor: string
  readonly srcAnchors: ReadonlySet<string>
  readonly nextHop: 2 | 3
  readonly graph: CachedRippleGraph
  readonly activeNewAnchors: readonly string[]
  readonly isEligibleCandidate: (idx: number) => MemoryRecord | undefined
  readonly visited: Map<number, RippleVisitedNode>
  readonly queue: number[]
}): void {
  const { bridgeAnchor, srcAnchors, nextHop, graph, activeNewAnchors, isEligibleCandidate, visited, queue } = params
  for (const nextIdx of graph.invertedIndex.get(bridgeAnchor) ?? []) {
    if (visited.has(nextIdx)) continue
    const neighborRec = isEligibleCandidate(nextIdx)
    if (neighborRec === undefined || HISTORICAL_PAST_RE.test(neighborRec.text)) continue
    const neighborAnchors = graph.anchorList[nextIdx] ?? new Set<string>()
    if (activeNewAnchors.some(na => neighborAnchors.has(na))) continue
    const sharedWithSrc = collectSharedBridgeEntities(srcAnchors, neighborAnchors, graph.docFreq, graph.activeCount)
    if (sharedWithSrc.length === 0) continue
    visited.set(nextIdx, { hop: nextHop, shared: [...new Set(sharedWithSrc)], kind: 'propagated' })
    queue.push(nextIdx)
  }
}

function propagateMultiHopRipple(params: {
  readonly maxHops: 1 | 2 | 3
  readonly graph: CachedRippleGraph
  readonly allActiveRecords: readonly MemoryRecord[]
  readonly anchors: ResolvedRippleAnchors
  readonly isEligibleCandidate: (idx: number) => MemoryRecord | undefined
  readonly visited: Map<number, RippleVisitedNode>
  readonly queue: number[]
}): void {
  const { maxHops, graph, allActiveRecords, anchors, isEligibleCandidate, visited, queue } = params
  let head = 0
  while (head < queue.length) {
    const idx = queue[head]
    head += 1
    if (idx === undefined) break
    const state = visited.get(idx)
    if (state === undefined || state.hop >= maxHops) continue
    const nextHop = (state.hop + 1) as 2 | 3
    const srcAnchors = graph.anchorList[idx] ?? new Set<string>()

    enqueueDerivedNeighbors({
      srcRec: allActiveRecords[idx],
      nextHop,
      derivedIndex: graph.derivedIndex,
      isEligibleCandidate,
      visited,
      queue,
    })

    for (const bridgeAnchor of srcAnchors) {
      if (anchors.newAnchors.has(bridgeAnchor) && !anchors.reversalSharedAnchors.has(bridgeAnchor)) continue
      if (!isIdfEligibleAnchor(bridgeAnchor, graph.docFreq, graph.activeCount, true)) continue
      enqueueBridgeAnchorNeighbors({
        bridgeAnchor,
        srcAnchors,
        nextHop,
        graph,
        activeNewAnchors: anchors.activeNewAnchors,
        isEligibleCandidate,
        visited,
        queue,
      })
    }
  }
}

function classifyVisitedRippleNode(info: RippleVisitedNode): {
  readonly classification: Exclude<CausalRippleClassification, 'unaffected'>
  readonly suggestedAction: CausalRippleSuggestedAction
  readonly rippleReason: string
  readonly confidence: number
} {
  const isDirectContradiction = info.hop === 1
    && (info.kind === 'lineage' || info.kind === 'departed' || info.kind === 'reversal')
  const classification: Exclude<CausalRippleClassification, 'unaffected'> = isDirectContradiction
    ? 'contradicted_consequence'
    : 'needs_recheck'
  const suggestedAction: CausalRippleSuggestedAction = isDirectContradiction ? 'invalidate' : 'review'
  const sharedLabel = info.shared.length > 0 ? info.shared.join('、') : '前置因果链'
  let rippleReason: string
  if (info.kind === 'lineage') {
    rippleReason = '显式派生依赖（derivedFrom）所指向的前置事实已被取代，可能与当前新事实矛盾'
  } else if (info.kind === 'departed') {
    rippleReason = `受失效实体「${sharedLabel}」直接波及，可能与当前新事实矛盾`
  } else if (info.kind === 'reversal') {
    rippleReason = `新事实对「${sharedLabel}」做出否定/禁忌反转，原偏好存在直接冲突`
  } else {
    rippleReason = `经 ${info.hop} 跳关联（${sharedLabel}）间接波及，建议复核是否仍适用`
  }
  let confidence: number
  if (info.kind === 'lineage') confidence = 0.94
  else if (isDirectContradiction) confidence = 0.92
  else if (info.hop === 1) confidence = 0.78
  else if (info.hop === 2) confidence = 0.72
  else confidence = 0.56
  return { classification, suggestedAction, rippleReason, confidence }
}

function buildRippleAssessmentsAndProposals(
  newFact: RippleFactInput,
  visited: ReadonlyMap<number, RippleVisitedNode>,
  isEligibleCandidate: (idx: number) => MemoryRecord | undefined,
): {
  readonly affected: CausalRippleNodeAssessment[]
  readonly proposals: RippleRepairProposal[]
  readonly contradictedCount: number
  readonly recheckCount: number
} {
  const affected: CausalRippleNodeAssessment[] = []
  const proposals: RippleRepairProposal[] = []
  for (const [idx, info] of visited.entries()) {
    const rec = isEligibleCandidate(idx)
    if (rec === undefined) continue
    const { classification, suggestedAction, rippleReason, confidence } = classifyVisitedRippleNode(info)
    affected.push({
      recordId: rec.id,
      text: rec.text,
      classification,
      rippleReason,
      hopDistance: info.hop,
      sharedEntities: info.shared,
      suggestedAction,
      confidence,
    })
    proposals.push({
      targetRecordId: rec.id,
      targetText: rec.text,
      causedByRecordId: newFact.id,
      newFactText: newFact.text,
      classification,
      suggestedAction,
      reason: rippleReason,
      hopDistance: info.hop,
      sharedEntities: info.shared,
    })
  }
  affected.sort((a, b) => a.hopDistance - b.hopDistance || b.confidence - a.confidence)
  proposals.sort((a, b) => a.hopDistance - b.hopDistance)
  const contradictedCount = affected.filter(a => a.classification === 'contradicted_consequence').length
  const recheckCount = affected.filter(a => a.classification === 'needs_recheck').length
  return { affected, proposals, contradictedCount, recheckCount }
}

function buildRippleReport(params: {
  readonly newFact: RippleFactInput
  readonly supersededList: readonly RippleFactInput[]
  readonly oldAnchors: readonly string[]
  readonly newAnchors: readonly string[]
  readonly startedAt: number
  readonly affected: readonly CausalRippleNodeAssessment[]
  readonly proposals: readonly RippleRepairProposal[]
  readonly contradictedCount: number
  readonly recheckCount: number
}): CausalRippleReport {
  const {
    newFact, supersededList, oldAnchors, newAnchors, startedAt,
    affected, proposals, contradictedCount, recheckCount,
  } = params
  const primarySuperseded = supersededList[0]
  const alert: CausalRippleAlert | undefined = proposals.length > 0
    ? {
      id: `ripple_${newFact.id}`,
      createdAt: newFact.createdAt ?? new Date().toISOString(),
      triggerRecordId: newFact.id,
      triggerText: newFact.text,
      ...(newFact.scope ? { scope: newFact.scope } : {}),
      ...(primarySuperseded !== undefined
        ? { supersededRecordId: primarySuperseded.id, supersededText: primarySuperseded.text }
        : {}),
      proposals,
    }
    : undefined

  return {
    triggerRecordId: newFact.id,
    ...(primarySuperseded !== undefined ? { supersededRecordId: primarySuperseded.id } : {}),
    ...(supersededList.length > 0 ? { supersededRecordIds: supersededList.map(s => s.id) } : {}),
    oldAnchors,
    newAnchors,
    durationMs: Number((performance.now() - startedAt).toFixed(3)),
    affected,
    contradictedCount,
    recheckCount,
    proposals,
    ...(alert ? { alert } : {}),
  }
}

/**
 * 分析一条新写入/更正事实及单条或多条被取代记忆对全量活跃记忆的 1..3 跳因果波纹影响。
 * 使用规范实体键 + 显式 `derivedFrom`/`historyFrom` 谱系 + IDF 门控重合度，彻底摒弃噪声 CJK 2-gram。
 * @param newFact - 新写入或演进后的事实摘要。
 * @param supersededRecord - 被取代的单条或多条旧记忆（数组形式会遍历全部 `[0..N]`，不丢弃后续条目）。
 * @param allActiveRecords - 当前全量候选记忆快照。
 * @param options - 可选最大传播跳数配置（默认 `3`）。
 * @returns 因果波纹传播分析报告与非破坏性修复提案。
 */
export function analyzeCausalBeliefRipple(
  newFact: RippleFactInput,
  supersededRecord: RippleFactInput | readonly RippleFactInput[] | undefined,
  allActiveRecords: readonly MemoryRecord[],
  options: { readonly maxHops?: 1 | 2 | 3 } = {},
): CausalRippleReport {
  const startedAt = performance.now()
  const maxHops = options.maxHops ?? 3
  const supersededList = normalizeSupersededFacts(supersededRecord)
  const supersededIdSet = new Set<MemoryId>(supersededList.map(item => item.id))
  const anchors = resolveRippleAnchors(newFact, supersededList)

  const graph = getOrBuildRippleGraph(allActiveRecords)
  const eligibleDeparted = [...anchors.departedAnchors].filter(a => isIdfEligibleAnchor(a, graph.docFreq, graph.activeCount, false))
  const eligibleReversal = [...anchors.reversalSharedAnchors].filter(a => isIdfEligibleAnchor(a, graph.docFreq, graph.activeCount, false))
  const triggerOldAnchors = new Set<string>([...eligibleDeparted, ...eligibleReversal])
  const hasLineageSeeds = supersededList.some(
    sup => (graph.derivedIndex.get(sup.id)?.length ?? 0) > 0 || (graph.historyIndex.get(sup.id)?.length ?? 0) > 0,
  )

  if (triggerOldAnchors.size === 0 && !hasLineageSeeds) {
    return buildRippleReport({
      newFact,
      supersededList,
      oldAnchors: [],
      newAnchors: [...anchors.newAnchors].map(formatAnchorLabel),
      startedAt,
      affected: [],
      proposals: [],
      contradictedCount: 0,
      recheckCount: 0,
    })
  }

  const isEligibleCandidate = (idx: number): MemoryRecord | undefined => {
    const rec = allActiveRecords[idx]
    if (rec === undefined || rec.status !== 'active') return undefined
    if (rec.id === newFact.id || supersededIdSet.has(rec.id)) return undefined
    return sameRippleScopeLineage(newFact.scope, rec.scope) ? rec : undefined
  }

  const { visited, queue } = collectHop1RippleSeeds({
    graph, supersededList, supersededIdSet, eligibleDeparted, eligibleReversal, isEligibleCandidate,
  })
  propagateMultiHopRipple({ maxHops, graph, allActiveRecords, anchors, isEligibleCandidate, visited, queue })
  const summary = buildRippleAssessmentsAndProposals(newFact, visited, isEligibleCandidate)

  return buildRippleReport({
    newFact,
    supersededList,
    oldAnchors: [...new Set([...triggerOldAnchors].map(formatAnchorLabel))],
    newAnchors: [...new Set([...anchors.newAnchors].map(formatAnchorLabel))],
    startedAt,
    ...summary,
  })
}

/**
 * 批量检测一条或多条新写入事实及其全部被取代记忆引发的因果信念波纹，遍历所有 `supersededRecords` 不丢弃后续条目。
 * @param newFacts - 单条或多条新提交事实。
 * @param supersededRecords - 本次被取代或失效的全部旧记忆列表。
 * @param allActiveRecords - 当前全量活跃记忆快照。
 * @param options - 可选最大传播跳数配置（默认 `3`）。
 * @returns 每条新事实对应的因果波纹分析报告列表。
 */
export function detectCausalBeliefRipples(
  newFacts: RippleFactInput | readonly RippleFactInput[],
  supersededRecords: RippleFactInput | readonly RippleFactInput[] | undefined,
  allActiveRecords: readonly MemoryRecord[],
  options: { readonly maxHops?: 1 | 2 | 3 } = {},
): CausalRippleReport[] {
  const factList: readonly RippleFactInput[] = isRippleFactList(newFacts) ? newFacts : [newFacts]
  return factList.map(fact => analyzeCausalBeliefRipple(fact, supersededRecords, allActiveRecords, options))
}

/**
 * 将因果波纹中 1-hop 直接矛盾（`contradicted_consequence` 且 `confidence >= 0.85`）反馈至贝叶斯信念反驳
 * （`recordBeliefUpdate(..., 'refute', { weight: 2.0 })`），仅返回供 `<recalled_memory>` 排序降权的信念增量，
 * 绝不原地改写输入记录或中途篡改 `<core_memory>` KV。
 * @param ripples - 单条或多条因果波纹分析报告。
 * @param records - 当前记忆记录切片（只读，不原地修改）。
 * @param nowIso - 信念更新时间戳（ISO UTC，默认当前时间）。
 * @param options - 可选最低置信度门槛、反驳权重与外部 `recordBeliefUpdate` 记录器（如 `MemoryUsageTracker`）。
 * @returns 实际触发信念反驳的下游记录信念增量列表。
 */
export function applyCausalRipplesToBeliefs(
  ripples: CausalRippleReport | readonly CausalRippleReport[],
  records: readonly Pick<MemoryRecord, 'id' | 'beliefState'>[],
  nowIso: string = new Date().toISOString(),
  options: {
    readonly minConfidence?: number
    readonly weight?: number
    readonly recorder?: CausalRippleBeliefRecorder
  } = {},
): CausalRippleBeliefDelta[] {
  const reportList: readonly CausalRippleReport[] = isRippleReportList(ripples) ? ripples : [ripples]
  const minConfidence = options.minConfidence ?? RIPPLE_BELIEF_REFUTE_MIN_CONFIDENCE
  const weight = options.weight ?? RIPPLE_BELIEF_REFUTE_WEIGHT
  const recordById = new Map<MemoryId, Pick<MemoryRecord, 'id' | 'beliefState'>>()
  for (const row of records) recordById.set(row.id, row)

  const latestBeliefById = new Map<MemoryId, MemoryBeliefState>()
  const appliedPairs = new Set<string>()
  const deltas: CausalRippleBeliefDelta[] = []

  for (const report of reportList) {
    for (const node of report.affected) {
      if (node.hopDistance !== 1) continue
      if (node.classification !== 'contradicted_consequence') continue
      if (node.confidence < minConfidence) continue
      const pairKey = `${report.triggerRecordId}:${node.recordId}`
      if (appliedPairs.has(pairKey)) continue
      appliedPairs.add(pairKey)

      const matched = recordById.get(node.recordId)
      const previousBelief = latestBeliefById.get(node.recordId) ?? matched?.beliefState
      const nextBelief = options.recorder !== undefined
        ? options.recorder.recordBeliefUpdate(node.recordId, 'refute', {
          baseBelief: previousBelief,
          weight,
          nowIso,
        })
        : applyPureBeliefRefute(previousBelief, weight, RIPPLE_BELIEF_REFUTE_WEIGHT, nowIso)
      latestBeliefById.set(node.recordId, nextBelief)
      deltas.push({
        recordId: node.recordId,
        previousBelief,
        nextBelief,
        triggerRecordId: report.triggerRecordId,
        confidence: node.confidence,
        reason: node.rippleReason,
      })
    }
  }
  return deltas
}
