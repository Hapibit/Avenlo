/**
 * 因果信念波纹引擎（Causal Belief Ripple Engine）。
 * 当某条核心记忆被取代或反转时，零模型（0-LLM <5ms）构建局部实体-话题邻接图并做 1..3 跳因果传播，
 * 识别下游衍生记忆中的直接矛盾（如 北京->上海 导致“去北京咖啡馆”失效，npm->pnpm 导致“npm run build”冲突），
 * 生成可审查的修复提案（绝不静默删库）。
 */
import type { MemoryId, MemoryRecord, MemoryScope } from './types.ts'

/** 因果波纹实体倒排超级节点最大度数上限，避免 10k 规模高频锚点邻接雪崩。 */
export const MAX_RIPPLE_ANCHOR_DEGREE = 48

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
}

function sameRippleScopeLineage(triggerScope: MemoryScope | undefined, candidateScope: MemoryScope): boolean {
  if (triggerScope === undefined || triggerScope.kind === 'global' || candidateScope.kind === 'global') return true
  if (triggerScope.kind === 'workspace') {
    return candidateScope.kind === 'workspace' && candidateScope.workspaceId === triggerScope.workspaceId
  }
  return candidateScope.kind === 'session' && candidateScope.sessionId === triggerScope.sessionId
}

const AVOIDANCE_OR_REVERSAL_RE = new RegExp([
  String.raw`(?:过敏|忌口|不再(?:用|去|住|吃|喝)?|讨厌|禁用|避免|戒掉|`,
  String.raw`allergic\s+to|no\s+longer|stop\s+using|avoid)`,
].join(''), 'iu')
const HISTORICAL_PAST_RE = /(?:以前曾|曾经|过去曾|当年|used\s+to|previously|formerly)/iu
const TRANSITION_FROM_RE = new RegExp([
  String.raw`(?:从|由|把|originally|switched\s+from|migrated\s+from|moved\s+from)\s*`,
  String.raw`([a-z0-9._-]+|[\p{Script=Han}]{2,6})\s*`,
  String.raw`(?:搬(?:去|到)|迁(?:移)?(?:到|往)|切(?:换)?(?:到|为|成)|换(?:成|用|到)|改(?:成|用|为)|to|->|→)`,
].join(''), 'iu')
const INSTEAD_OF_RE = /(?:instead\s+of|替代|放弃|不再使用)\s*([a-z0-9._-]+|[\p{Script=Han}]{2,6})/iu

const RIPPLE_STOPWORDS = new Set([
  '用户', '我们', '自己', '已经', '目前', '现在', '以前', '曾经', '喜欢', '爱吃', '习惯',
  '经常', '总是', '平时', '默认', '使用', '统一', '需要', '注意', '避免', '过敏', '忌口',
  '不再', '换成', '改成', '搬到', '搬去', '迁到', '执行', '运行', '工作', '定居', '常驻',
  '住在', '生活', '朋友', '周末', '附近', '项目', '脚本', '构建', '工具', '依赖', '管理',
  '严重', '同样', '一家', '不错', '推荐', '远程', '办公', '查出', '必点', '三期', '约朋友',
  'the', 'and', 'for', 'with', 'from', 'into', 'that', 'this', 'user', 'prefers', 'always',
  'usually', 'using', 'used', 'work', 'works', 'project', 'default', 'build', 'run',
])

const CJK_SPLIT_DELIMS = new RegExp([
  String.raw`(?:已经|目前|现在|喜欢|爱吃|习惯|经常|总是|平时|默认|使用|统一|执行|运行|常去|搬到|搬去|迁到|换成|改成|`,
  String.raw`查出|过敏|忌口|不再|避免|需要|注意|附近|约|在|去|到|从|由|对|把|和|与|及|的|了|着)`,
].join(''), 'gu')

interface CachedAnchorEntry {
  readonly text: string
  readonly topic: string
  readonly tagsSnap: readonly string[] | undefined
  readonly anchors: Set<string>
}

interface CachedRippleGraph {
  readonly len: number
  readonly refs: readonly (MemoryRecord | undefined)[]
  readonly texts: readonly string[]
  readonly topicChecks: readonly { readonly idx: number; readonly topic: string }[]
  readonly tagsChecks: readonly { readonly idx: number; readonly snap: readonly string[] }[]
  readonly historyChecks: readonly { readonly idx: number; readonly snap: readonly string[] }[]
  readonly anchorList: ReadonlySet<string>[]
  readonly invertedIndex: Map<string, number[]>
  readonly historyIndex: Map<MemoryId, number[]>
}

const rippleAnchorCache = new WeakMap<object, CachedAnchorEntry>()
const rippleGraphCache = new WeakMap<readonly MemoryRecord[], CachedRippleGraph>()

function sameStringList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === undefined && b === undefined) return true
  if (a === undefined || b === undefined || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function getCachedAnchors(fact: Pick<RippleFactInput, 'text' | 'tags' | 'topic'>): Set<string> {
  const topic = fact.topic ?? ''
  const cached = rippleAnchorCache.get(fact)
  if (
    cached !== undefined
    && cached.text === fact.text
    && cached.topic === topic
    && sameStringList(fact.tags, cached.tagsSnap)
  ) {
    return cached.anchors
  }
  const anchors = extractAnchors(fact)
  rippleAnchorCache.set(fact, {
    text: fact.text,
    topic,
    tagsSnap: fact.tags === undefined ? undefined : fact.tags.slice(),
    anchors,
  })
  return anchors
}

function isGraphSnapshotCurrent(existing: CachedRippleGraph, allRecords: readonly MemoryRecord[]): boolean {
  const len = allRecords.length
  if (existing.len !== len) return false
  const { refs, texts, topicChecks, tagsChecks, historyChecks } = existing
  for (let i = 0; i < len; i += 1) {
    const rec = allRecords[i]
    if (refs[i] !== rec) return false
    if (rec !== undefined && texts[i] !== rec.text) return false
  }
  for (let i = 0; i < topicChecks.length; i += 1) {
    const entry = topicChecks[i]
    if (entry !== undefined && allRecords[entry.idx]?.topic !== entry.topic) return false
  }
  for (let i = 0; i < tagsChecks.length; i += 1) {
    const entry = tagsChecks[i]
    if (entry !== undefined && !sameStringList(allRecords[entry.idx]?.tags, entry.snap)) return false
  }
  for (let i = 0; i < historyChecks.length; i += 1) {
    const entry = historyChecks[i]
    if (entry !== undefined && !sameStringList(allRecords[entry.idx]?.historyFrom, entry.snap)) return false
  }
  return true
}

function getOrBuildRippleGraph(allRecords: readonly MemoryRecord[]): CachedRippleGraph {
  const existing = rippleGraphCache.get(allRecords)
  if (existing !== undefined && isGraphSnapshotCurrent(existing, allRecords)) {
    return existing
  }
  const len = allRecords.length
  const refs = new Array<MemoryRecord | undefined>(len)
  const texts = new Array<string>(len)
  const topicChecks: { readonly idx: number; readonly topic: string }[] = []
  const tagsChecks: { readonly idx: number; readonly snap: readonly string[] }[] = []
  const historyChecks: { readonly idx: number; readonly snap: readonly string[] }[] = []
  const anchorList = new Array<ReadonlySet<string>>(len)
  const invertedIndex = new Map<string, number[]>()
  const historyIndex = new Map<MemoryId, number[]>()
  for (let i = 0; i < len; i += 1) {
    const rec = allRecords[i]
    refs[i] = rec
    if (rec === undefined) {
      texts[i] = ''
      anchorList[i] = new Set()
      continue
    }
    texts[i] = rec.text
    if (rec.topic !== undefined) topicChecks.push({ idx: i, topic: rec.topic })
    if (rec.tags !== undefined) tagsChecks.push({ idx: i, snap: rec.tags.slice() })
    if (rec.historyFrom !== undefined) historyChecks.push({ idx: i, snap: rec.historyFrom.slice() })
    const anchors = getCachedAnchors(rec)
    anchorList[i] = anchors
    if (rec.historyFrom !== undefined) {
      for (const hid of rec.historyFrom) {
        const hb = historyIndex.get(hid)
        if (hb === undefined) historyIndex.set(hid, [i])
        else hb.push(i)
      }
    }
    if (rec.status !== 'active') continue
    for (const anchor of anchors) {
      const bucket = invertedIndex.get(anchor)
      if (bucket === undefined) invertedIndex.set(anchor, [i])
      else if (bucket.length < MAX_RIPPLE_ANCHOR_DEGREE) bucket.push(i)
    }
  }
  const built: CachedRippleGraph = {
    len,
    refs,
    texts,
    topicChecks,
    tagsChecks,
    historyChecks,
    anchorList,
    invertedIndex,
    historyIndex,
  }
  rippleGraphCache.set(allRecords, built)
  return built
}

function extractAnchors(fact: Pick<RippleFactInput, 'text' | 'tags' | 'topic'>): Set<string> {
  const anchors = new Set<string>()
  const addAnchor = (raw: string): void => {
    const clean = raw.normalize('NFKC').trim().toLowerCase()
    if (clean.length < 2 || RIPPLE_STOPWORDS.has(clean)) return
    anchors.add(clean)
  }

  for (const tag of fact.tags ?? []) addAnchor(tag)
  if (fact.topic) {
    for (const part of fact.topic.split(/[/|>·、,，\s]+/u)) addAnchor(part)
  }

  const normalized = fact.text.normalize('NFKC')
  for (const word of normalized.match(/[a-z][a-z0-9._-]{1,24}/giu) ?? []) {
    addAnchor(word)
  }

  const cjkFragments = normalized.replace(/[a-z0-9._-]+/giu, ' ').replace(CJK_SPLIT_DELIMS, ' ')
  for (const span of cjkFragments.match(/[\p{Script=Han}]{2,12}/gu) ?? []) {
    if (span.length <= 4) addAnchor(span)
    for (let i = 0; i <= span.length - 2; i += 1) {
      addAnchor(span.slice(i, i + 2))
    }
  }
  return anchors
}

function extractTransitionFromAnchors(newText: string): string[] {
  const results: string[] = []
  const m1 = TRANSITION_FROM_RE.exec(newText)
  if (m1?.[1]) results.push(m1[1].normalize('NFKC').trim().toLowerCase())
  const m2 = INSTEAD_OF_RE.exec(newText)
  if (m2?.[1]) results.push(m2[1].normalize('NFKC').trim().toLowerCase())
  return results
}

/**
 * 分析一条新写入/更正事实及被取代记忆对全量活跃记忆的 1..3 跳因果波纹影响。
 * 覆盖两类典型波纹：
 * 1) 实体迁移/替换波纹（如 北京->上海、npm->pnpm）；
 * 2) 极性反转/禁忌波纹（如 爱吃花生 -> 对花生过敏）。
 */
export function analyzeCausalBeliefRipple(
  newFact: RippleFactInput,
  supersededRecord: RippleFactInput | undefined,
  allActiveRecords: readonly MemoryRecord[],
  options: { readonly maxHops?: 1 | 2 | 3 } = {},
): CausalRippleReport {
  const startedAt = performance.now()
  const maxHops = options.maxHops ?? 3
  const baseNewAnchors = getCachedAnchors(newFact)
  const oldAnchorsRaw = supersededRecord !== undefined ? getCachedAnchors(supersededRecord) : new Set<string>()
  const transitionTokens = extractTransitionFromAnchors(newFact.text)
  const newAnchors = transitionTokens.length > 0 ? new Set<string>(baseNewAnchors) : baseNewAnchors
  const departedAnchors = new Set<string>()

  for (const oldToken of oldAnchorsRaw) {
    if (!newAnchors.has(oldToken)) departedAnchors.add(oldToken)
  }
  for (const transToken of transitionTokens) {
    if (!RIPPLE_STOPWORDS.has(transToken)) {
      departedAnchors.add(transToken)
      newAnchors.delete(transToken)
    }
  }

  const isPolarityReversal = AVOIDANCE_OR_REVERSAL_RE.test(newFact.text)
  const reversalSharedAnchors = new Set<string>()
  if (isPolarityReversal) {
    for (const token of newAnchors) {
      if (supersededRecord === undefined || oldAnchorsRaw.has(token)) {
        reversalSharedAnchors.add(token)
      }
    }
  }

  const triggerOldAnchors = new Set<string>([...departedAnchors, ...reversalSharedAnchors])
  if (triggerOldAnchors.size === 0) {
    return {
      triggerRecordId: newFact.id,
      ...(supersededRecord ? { supersededRecordId: supersededRecord.id } : {}),
      oldAnchors: [],
      newAnchors: [...newAnchors],
      durationMs: Number((performance.now() - startedAt).toFixed(3)),
      affected: [],
      contradictedCount: 0,
      recheckCount: 0,
      proposals: [],
    }
  }

  const { anchorList, invertedIndex, historyIndex } = getOrBuildRippleGraph(allActiveRecords)
  const isEligibleCandidate = (idx: number): MemoryRecord | undefined => {
    const rec = allActiveRecords[idx]
    if (rec === undefined || rec.status !== 'active') return undefined
    if (rec.id === newFact.id || rec.id === supersededRecord?.id) return undefined
    if (!sameRippleScopeLineage(newFact.scope, rec.scope)) return undefined
    return rec
  }

  const departedList = [...departedAnchors]
  const reversalList = [...reversalSharedAnchors]
  const activeNewAnchors = [...newAnchors].filter(na => !reversalSharedAnchors.has(na))
  const visited = new Map<number, { hop: 1 | 2 | 3; shared: string[]; kind: 'departed' | 'reversal' | 'propagated' }>()
  const queue: number[] = []

  // Hop 1: directly probe inverted anchor buckets + historyFrom links instead of O(N) full-table regex scans
  const hop1SeedIndices = new Set<number>()
  for (const a of departedList) {
    for (const idx of invertedIndex.get(a) ?? []) hop1SeedIndices.add(idx)
  }
  for (const a of reversalList) {
    for (const idx of invertedIndex.get(a) ?? []) hop1SeedIndices.add(idx)
  }
  if (supersededRecord !== undefined) {
    for (const idx of historyIndex.get(supersededRecord.id) ?? []) hop1SeedIndices.add(idx)
  }

  for (const i of hop1SeedIndices) {
    const rec = isEligibleCandidate(i)
    if (rec === undefined) continue
    if (HISTORICAL_PAST_RE.test(rec.text)) continue

    const recAnchors = anchorList[i] ?? new Set<string>()
    const recAvoids = AVOIDANCE_OR_REVERSAL_RE.test(rec.text)
    const hitDeparted = departedList.filter(a => recAnchors.has(a))
    const hitReversal = recAvoids ? [] : reversalList.filter(a => recAnchors.has(a))
    const linkedByHistory = supersededRecord !== undefined && (rec.historyFrom?.includes(supersededRecord.id) ?? false)

    if (hitDeparted.length > 0 || hitReversal.length > 0 || linkedByHistory) {
      const shared = [...new Set([...hitDeparted, ...hitReversal])]
      visited.set(i, {
        hop: 1,
        shared,
        kind: hitDeparted.length > 0 ? 'departed' : hitReversal.length > 0 ? 'reversal' : 'propagated',
      })
      queue.push(i)
    }
  }

  // Hop 2..maxHops BFS propagation across shared non-generic entities (excluding newAnchors unless reversal)
  let head = 0
  while (head < queue.length) {
    const idx = queue[head]
    head += 1
    if (idx === undefined) break
    const state = visited.get(idx)
    if (state === undefined || state.hop >= maxHops) continue
    const nextHop = (state.hop + 1) as 2 | 3
    const srcAnchors = anchorList[idx] ?? new Set<string>()

    for (const bridgeAnchor of srcAnchors) {
      if (newAnchors.has(bridgeAnchor) && !reversalSharedAnchors.has(bridgeAnchor)) continue
      const neighbors = invertedIndex.get(bridgeAnchor) ?? []
      for (const nextIdx of neighbors) {
        if (visited.has(nextIdx)) continue
        const neighborRec = isEligibleCandidate(nextIdx)
        if (neighborRec === undefined || HISTORICAL_PAST_RE.test(neighborRec.text)) continue
        const neighborAnchors = anchorList[nextIdx] ?? new Set<string>()
        let mentionsNewReplacement = false
        for (const na of activeNewAnchors) {
          if (neighborAnchors.has(na)) { mentionsNewReplacement = true; break }
        }
        if (mentionsNewReplacement) continue

        const sharedWithSrc: string[] = []
        for (const a of srcAnchors) {
          if (neighborAnchors.has(a)) {
            sharedWithSrc.push(a)
            if (sharedWithSrc.length >= 5) break
          }
        }
        if (sharedWithSrc.length === 0) continue

        visited.set(nextIdx, { hop: nextHop, shared: sharedWithSrc, kind: 'propagated' })
        queue.push(nextIdx)
      }
    }
  }

  const affected: CausalRippleNodeAssessment[] = []
  const proposals: RippleRepairProposal[] = []

  for (const [idx, info] of visited.entries()) {
    const rec = isEligibleCandidate(idx)
    if (rec === undefined) continue
    const isDirectContradiction = info.hop === 1 && (info.kind === 'departed' || info.kind === 'reversal')
    const classification: Exclude<CausalRippleClassification, 'unaffected'> = isDirectContradiction
      ? 'contradicted_consequence'
      : 'needs_recheck'
    const suggestedAction: CausalRippleSuggestedAction = isDirectContradiction ? 'invalidate' : 'review'
    const sharedLabel = info.shared.length > 0 ? info.shared.join('、') : '前置因果链'
    const rippleReason = info.kind === 'departed'
      ? `受失效实体「${sharedLabel}」直接波及，可能与当前新事实矛盾`
      : info.kind === 'reversal'
        ? `新事实对「${sharedLabel}」做出否定/禁忌反转，原偏好存在直接冲突`
        : `经 ${info.hop} 跳关联（${sharedLabel}）间接波及，建议复核是否仍适用`
    const confidence = isDirectContradiction ? 0.92 : info.hop === 2 ? 0.72 : 0.56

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
  const createdAt = newFact.createdAt ?? new Date().toISOString()
  const alert: CausalRippleAlert | undefined = proposals.length > 0
    ? {
      id: `ripple_${newFact.id}`,
      createdAt,
      triggerRecordId: newFact.id,
      triggerText: newFact.text,
      ...(newFact.scope ? { scope: newFact.scope } : {}),
      ...(supersededRecord ? { supersededRecordId: supersededRecord.id, supersededText: supersededRecord.text } : {}),
      proposals,
    }
    : undefined

  return {
    triggerRecordId: newFact.id,
    ...(supersededRecord ? { supersededRecordId: supersededRecord.id } : {}),
    oldAnchors: [...triggerOldAnchors],
    newAnchors: [...newAnchors],
    durationMs: Number((performance.now() - startedAt).toFixed(3)),
    affected,
    contradictedCount,
    recheckCount,
    proposals,
    ...(alert ? { alert } : {}),
  }
}
