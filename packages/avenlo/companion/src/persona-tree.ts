/**
 * DualMem (`arXiv:2605.25693`) subjective insight stream + PersonaTree (`2026.findings-emnlp.822`)
 * 3-layer traceable growth tree (`evidence -> pattern -> trait`) anchored to objective memory IDs.
 *
 * Keeps `avenlo-memory` 100% objective truth while allowing `avenlo-companion` to maintain
 * role-conditioned subjective insights and layered behavioral patterns that automatically demote
 * or flag for review when referenced objective facts are forgotten, corrected, undone, or reverted.
 */
import { checkNoCredentialRetention } from './growth-retention.ts'
import type {
  GrowthEvidenceStatus,
  GrowthId,
  GrowthNodeLayer,
  GrowthStreamKind,
  GrowthTrait,
} from './types.ts'

/** Maximum number of objective `avenlo-memory` IDs bound to a single growth/insight node. */
const MAX_EVIDENCE_MEMORY_IDS = 8

/** Directed node inside a PersonaTree view (`trait` -> `pattern` -> `evidence`). */
export interface PersonaTreeNode {
  readonly trait: GrowthTrait
  readonly layer: GrowthNodeLayer
  readonly stream: GrowthStreamKind
  readonly children: readonly PersonaTreeNode[]
}

/** 3-layer PersonaTree + DualMem subjective insight stream read-only projection. */
export interface PersonaTreeView {
  readonly roots: readonly PersonaTreeNode[]
  readonly traits: readonly GrowthTrait[]
  readonly patterns: readonly GrowthTrait[]
  readonly evidences: readonly GrowthTrait[]
  readonly subjectiveInsights: readonly GrowthTrait[]
  readonly needsReviewCount: number
  readonly demotedCount: number
}

/** Query-conditioned on-demand PersonaTree drill-down result. */
export interface PersonaTreeQueryResult {
  readonly matched: readonly GrowthTrait[]
  readonly supporting: readonly GrowthTrait[]
  readonly combined: readonly GrowthTrait[]
}

/** Memory change event consumed from `'avenlo/memory-changed'`. */
export interface MemoryChangeImpact {
  readonly kind: 'forget' | 'correct' | 'undo' | 'revert'
  readonly affectedIds?: readonly string[]
}

/** Result of reconciling PersonaTree / DualMem nodes against an objective memory change. */
export interface GrowthMemoryReconcileResult {
  readonly updated: GrowthTrait[]
  readonly changedIds: readonly GrowthId[]
  readonly demotedIds: readonly GrowthId[]
  readonly flaggedIds: readonly GrowthId[]
}

const VALID_LAYERS: ReadonlySet<string> = new Set(['evidence', 'pattern', 'trait'])
const VALID_STREAMS: ReadonlySet<string> = new Set(['trait', 'subjective_insight'])
const VALID_EVIDENCE_STATUSES: ReadonlySet<string> = new Set(['grounded', 'needs_review', 'demoted'])

/**
 * Validate whether a raw value is a legal {@link GrowthNodeLayer}.
 * @param value - Unknown candidate value to check.
 * @returns `true` when `value` is `'evidence'`, `'pattern'`, or `'trait'`.
 */
export function isValidGrowthLayer(value: unknown): value is GrowthNodeLayer {
  return typeof value === 'string' && VALID_LAYERS.has(value)
}

/**
 * Validate whether a raw value is a legal {@link GrowthStreamKind}.
 * @param value - Unknown candidate value to check.
 * @returns `true` when `value` is `'trait'` or `'subjective_insight'`.
 */
export function isValidGrowthStream(value: unknown): value is GrowthStreamKind {
  return typeof value === 'string' && VALID_STREAMS.has(value)
}

/**
 * Validate whether a raw value is a legal {@link GrowthEvidenceStatus}.
 * @param value - Unknown candidate value to check.
 * @returns `true` when `value` is `'grounded'`, `'needs_review'`, or `'demoted'`.
 */
export function isValidEvidenceStatus(value: unknown): value is GrowthEvidenceStatus {
  return typeof value === 'string' && VALID_EVIDENCE_STATUSES.has(value)
}

/** Infer the effective PersonaTree layer for a growth node, defaulting legacy flat items to `'trait'`. */
function inferGrowthLayer(item: Pick<GrowthTrait, 'layer' | 'parentId' | 'evidenceMemoryIds'>): GrowthNodeLayer {
  if (item.layer !== undefined) return item.layer
  if (item.parentId !== undefined) return 'pattern'
  return 'trait'
}

/** Infer the DualMem stream kind, defaulting legacy items to `'trait'`. */
function inferGrowthStream(item: Pick<GrowthTrait, 'stream'>): GrowthStreamKind {
  return item.stream ?? 'trait'
}

/**
 * Sanitize and bound objective memory evidence IDs linked to a growth/insight node.
 * Rejects credentials, empty lists of invalid tokens, or oversize counts.
 * @param raw - Optional list of `avenlo-memory` record IDs.
 * @returns Deduplicated, sanitized IDs (or `undefined` when empty/omitted).
 */
export function sanitizeEvidenceMemoryIds(raw: readonly string[] | undefined): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) throw new Error('companion: invalid evidenceMemoryIds')
  if (raw.length > MAX_EVIDENCE_MEMORY_IDS) {
    throw new Error(`companion: evidenceMemoryIds exceeds limit (${String(MAX_EVIDENCE_MEMORY_IDS)})`)
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string') throw new Error('companion: invalid evidenceMemoryIds entry')
    const trimmed = entry.trim()
    if (trimmed.length === 0) continue
    if (new TextEncoder().encode(trimmed).byteLength > 128) throw new Error('companion: evidence memory id exceeds 128 bytes')
    if (/[\r\n\t\0]/u.test(trimmed)) throw new Error('companion: invalid control characters in evidence memory id')
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  if (out.length > 0) {
    checkNoCredentialRetention(out)
  }
  return out.length > 0 ? out : undefined
}

/**
 * Verify that `parentId` links across a PersonaTree contain no self-loops or multi-hop cycles.
 * @param traits - Complete growth trait collection to validate.
 */
export function assertPersonaTreeAcyclic(traits: readonly GrowthTrait[]): void {
  const byId = new Map<GrowthId, GrowthTrait>(traits.map(item => [item.id, item]))
  for (const item of traits) {
    if (item.parentId === undefined) continue
    const visited = new Set<GrowthId>([item.id])
    let cursor: GrowthId | undefined = item.parentId
    while (cursor !== undefined) {
      if (visited.has(cursor)) {
        throw new Error('companion: growth parent cycle detected')
      }
      visited.add(cursor)
      cursor = byId.get(cursor)?.parentId
    }
  }
}

/**
 * Remove dangling `parentId` pointers whose target nodes are no longer present after deletion or pruning.
 * @param traits - Remaining growth trait list.
 * @returns Traits with stale `parentId` links cleared.
 */
export function detachDanglingParents(traits: readonly GrowthTrait[]): GrowthTrait[] {
  const present = new Set<GrowthId>(traits.map(item => item.id))
  return traits.map((item) => {
    if (item.parentId === undefined || present.has(item.parentId)) return item
    const next = structuredClone(item)
    delete next.parentId
    return next
  })
}

function normalizeInsightTextKey(text: string): string {
  return text.normalize('NFKC').toLocaleLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

function insightBigrams(normalized: string): Set<string> {
  const chars = Array.from(normalized)
  const grams = new Set<string>()
  for (let i = 0; i < chars.length - 1; i += 1) {
    grams.add(`${chars[i]}${chars[i + 1]}`)
  }
  return grams
}

function isNearDuplicateInsight(
  candidateNorm: string,
  candidateGrams: ReadonlySet<string>,
  accepted: readonly { readonly norm: string; readonly grams: ReadonlySet<string> }[],
): boolean {
  for (const prev of accepted) {
    if (prev.norm === candidateNorm) return true
    const shorter = candidateNorm.length <= prev.norm.length ? candidateNorm : prev.norm
    const longer = candidateNorm.length <= prev.norm.length ? prev.norm : candidateNorm
    const minLen = Array.from(shorter).length
    const maxLen = Array.from(longer).length
    if (minLen >= 6 && longer.includes(shorter) && minLen / Math.max(1, maxLen) >= 0.7) {
      return true
    }
    const minGrams = Math.min(candidateGrams.size, prev.grams.size)
    if (minGrams < 4) continue
    let overlap = 0
    for (const gram of candidateGrams) {
      if (prev.grams.has(gram)) overlap += 1
    }
    const union = candidateGrams.size + prev.grams.size - overlap
    if ((union > 0 && overlap / union >= 0.65) || overlap / minGrams >= 0.78) {
      return true
    }
  }
  return false
}

/**
 * 确定性筛选当前启用且未被源记忆遗忘降权的 DualMem 主观洞察短句：
 * 先按置顶、权重与更新时间降序排列，再对高度重合/近义重复的洞察文本去重，最后截断至 `maxItems`。
 * @param items - 持久化成长与洞察条目列表。
 * @param maxItems - 最多返回的去重洞察条数（默认 3）。
 * @returns 去重且排序稳定的主观洞察短句列表。
 */
export function selectActiveSubjectiveInsights(
  items: readonly GrowthTrait[],
  maxItems = 3,
): readonly string[] {
  const limit = Number.isFinite(maxItems) ? Math.max(0, Math.trunc(maxItems)) : 0
  if (limit <= 0 || items.length === 0) return []
  const eligible = items
    .filter(item =>
      item.enabled
      && inferGrowthStream(item) === 'subjective_insight'
      && item.evidenceStatus !== 'demoted'
      && (item.pinned || item.weight >= 1)
      && item.text.trim().length > 0,
    )
    .sort((a, b) =>
      Number(b.pinned) - Number(a.pinned)
      || b.weight - a.weight
      || b.updatedAt - a.updatedAt
      || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0)
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )

  const selected: string[] = []
  const accepted: { readonly norm: string; readonly grams: ReadonlySet<string> }[] = []
  for (const item of eligible) {
    if (selected.length >= limit) break
    const text = item.text.trim()
    const norm = normalizeInsightTextKey(text)
    if (norm.length === 0) continue
    const grams = insightBigrams(norm)
    if (isNearDuplicateInsight(norm, grams, accepted)) continue
    accepted.push({ norm, grams })
    selected.push(text)
  }
  return selected
}

/**
 * Assemble the 3-layer PersonaTree (`trait` -> `pattern` -> `evidence`) and DualMem subjective insight view.
 * @param traits - Flat persisted `GrowthTrait[]` records.
 * @returns Read-only structured PersonaTree + DualMem overview.
 */
export function buildPersonaTree(traits: readonly GrowthTrait[]): PersonaTreeView {
  const cloned = traits.map(item => structuredClone(item))
  const byId = new Map<GrowthId, GrowthTrait>(cloned.map(item => [item.id, item]))
  const childrenByParent = new Map<GrowthId, GrowthTrait[]>()
  const rootItems: GrowthTrait[] = []

  for (const item of cloned) {
    if (item.parentId !== undefined && item.parentId !== item.id && byId.has(item.parentId)) {
      const siblings = childrenByParent.get(item.parentId) ?? []
      siblings.push(item)
      childrenByParent.set(item.parentId, siblings)
    } else {
      rootItems.push(item)
    }
  }

  const buildNode = (item: GrowthTrait, stack: Set<GrowthId>): PersonaTreeNode => {
    stack.add(item.id)
    const rawChildren = childrenByParent.get(item.id) ?? []
    const children: PersonaTreeNode[] = []
    for (const child of rawChildren) {
      if (stack.has(child.id)) continue
      children.push(buildNode(child, new Set(stack)))
    }
    return {
      trait: item,
      layer: inferGrowthLayer(item),
      stream: inferGrowthStream(item),
      children,
    }
  }

  const roots = rootItems.map(item => buildNode(item, new Set()))
  const layerTraits: GrowthTrait[] = []
  const patterns: GrowthTrait[] = []
  const evidences: GrowthTrait[] = []
  const subjectiveInsights: GrowthTrait[] = []
  let needsReviewCount = 0
  let demotedCount = 0

  for (const item of cloned) {
    const layer = inferGrowthLayer(item)
    if (layer === 'evidence') evidences.push(item)
    else if (layer === 'pattern') patterns.push(item)
    else layerTraits.push(item)
    if (inferGrowthStream(item) === 'subjective_insight') {
      subjectiveInsights.push(item)
    }
    if (item.evidenceStatus === 'needs_review') needsReviewCount += 1
    else if (item.evidenceStatus === 'demoted') demotedCount += 1
  }

  return {
    roots,
    traits: layerTraits,
    patterns,
    evidences,
    subjectiveInsights,
    needsReviewCount,
    demotedCount,
  }
}

function queryTokens(text: string): Set<string> {
  const normalized = text.normalize('NFKC').toLocaleLowerCase().trim()
  const tokens = new Set<string>()
  for (const word of normalized.match(/[a-z0-9_+#.-]{2,}/gu) ?? []) {
    tokens.add(word)
  }
  for (const hanRun of normalized.match(/[\u4e00-\u9fff]{2,}/gu) ?? []) {
    tokens.add(hanRun)
    const chars = Array.from(hanRun)
    for (let i = 0; i < chars.length - 1; i += 1) {
      tokens.add(`${chars[i]}${chars[i + 1]}`)
    }
  }
  return tokens
}

/**
 * Query-conditioned on-demand drill-down over PersonaTree:
 * scores enabled nodes by lexical overlap + weight, then traverses downwards to supporting
 * `pattern` / `evidence` children and upwards to parent stable traits within a strict node budget.
 * @param traits - Persisted `GrowthTrait[]` records.
 * @param query - Current dialogue query or topic.
 * @param options - Optional result cap and demoted visibility toggle.
 * @returns Matched primary nodes, supporting drill-down nodes, and deduplicated combined slice.
 */
export function queryPersonaTree(
  traits: readonly GrowthTrait[],
  query: string,
  options?: { readonly maxNodes?: number; readonly includeDemoted?: boolean },
): PersonaTreeQueryResult {
  const maxNodes = Math.max(1, Math.min(12, Math.trunc(options?.maxNodes ?? 6)))
  const includeDemoted = options?.includeDemoted === true
  const qTokens = queryTokens(query)
  if (qTokens.size === 0 || traits.length === 0) {
    return { matched: [], supporting: [], combined: [] }
  }

  const eligible = traits.filter(item =>
    item.enabled
    && (includeDemoted || (item.evidenceStatus !== 'demoted' && (item.pinned || item.weight >= 1))),
  )
  const byId = new Map<GrowthId, GrowthTrait>(eligible.map(item => [item.id, item]))
  const childrenByParent = new Map<GrowthId, GrowthTrait[]>()
  for (const item of eligible) {
    if (item.parentId !== undefined && byId.has(item.parentId)) {
      const list = childrenByParent.get(item.parentId) ?? []
      list.push(item)
      childrenByParent.set(item.parentId, list)
    }
  }

  const scored: { readonly item: GrowthTrait; readonly score: number }[] = []
  for (const item of eligible) {
    const itemTokens = queryTokens(item.text)
    let overlap = 0
    for (const token of qTokens) {
      if (itemTokens.has(token)) overlap += 1
    }
    if (overlap === 0) continue
    const streamBoost = inferGrowthStream(item) === 'subjective_insight' ? 1.15 : 1.0
    const statusFactor = item.evidenceStatus === 'demoted'
      ? 0.25
      : item.evidenceStatus === 'needs_review'
        ? 0.75
        : 1.0
    scored.push({
      item,
      score: (overlap + Math.min(2, item.weight / 50)) * streamBoost * statusFactor,
    })
  }
  scored.sort((a, b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt)

  const matched: GrowthTrait[] = []
  const supporting: GrowthTrait[] = []
  const seen = new Set<GrowthId>()
  const hasTreeEdges = childrenByParent.size > 0
  const primaryCap = hasTreeEdges && maxNodes >= 2
    ? Math.max(1, Math.min(scored.length, Math.ceil(maxNodes * 0.6)))
    : maxNodes

  for (const entry of scored) {
    if (seen.size >= primaryCap) break
    if (seen.has(entry.item.id)) continue
    seen.add(entry.item.id)
    matched.push(structuredClone(entry.item))
  }

  // Drill down to children (evidence/pattern support) and walk up to parent trait.
  const queue: GrowthTrait[] = [...matched]
  for (let cursor = 0; cursor < queue.length && seen.size < maxNodes; cursor += 1) {
    const node = queue[cursor]
    if (node === undefined) continue
    for (const child of childrenByParent.get(node.id) ?? []) {
      if (seen.size >= maxNodes) break
      if (seen.has(child.id)) continue
      seen.add(child.id)
      const copy = structuredClone(child)
      supporting.push(copy)
      queue.push(copy)
    }
    if (seen.size < maxNodes && node.parentId !== undefined) {
      const parent = byId.get(node.parentId)
      if (parent !== undefined && !seen.has(parent.id)) {
        seen.add(parent.id)
        const copy = structuredClone(parent)
        supporting.push(copy)
        queue.push(copy)
      }
    }
  }

  // Backfill any unused budget slots with additional matched primary nodes.
  for (const entry of scored) {
    if (seen.size >= maxNodes) break
    if (seen.has(entry.item.id)) continue
    seen.add(entry.item.id)
    matched.push(structuredClone(entry.item))
  }

  return {
    matched,
    supporting,
    combined: [...matched, ...supporting],
  }
}

/**
 * Reconcile DualMem subjective insights and PersonaTree nodes when objective memories are
 * forgotten, corrected, undone, or reverted (`avenlo/memory-changed`).
 *
 * - On `forget` / `revert`: if all linked `evidenceMemoryIds` are invalidated, demotes the node
 *   (`evidenceStatus = 'demoted'`, weight clamped to `<= 0.5` so unpinned entries leave `visibleGrowth`).
 * - On `correct` / `undo` or partial `forget`: marks `evidenceStatus = 'needs_review'` and reduces weight.
 * - Propagates `needs_review` upward along `parentId` ancestors in PersonaTree so derived traits stay honest.
 * @param traits - Current persisted growth/insight nodes.
 * @param impact - Committed memory invalidation event descriptor.
 * @param options - Optional existence predicate and timestamp override.
 * @returns Updated node list together with changed, demoted, and flagged node IDs.
 */
export function reconcileGrowthWithMemoryChange(
  traits: readonly GrowthTrait[],
  impact: MemoryChangeImpact,
  options?: { readonly exists?: (id: string) => boolean; readonly now?: number },
): GrowthMemoryReconcileResult {
  const now = options?.now ?? Date.now()
  const affectedSet = new Set<string>(impact.affectedIds ?? [])
  const hasExplicitIds = affectedSet.size > 0
  const existsFn = options?.exists

  const updated = traits.map(item => structuredClone(item))
  const byId = new Map<GrowthId, GrowthTrait>(updated.map(item => [item.id, item]))
  const changedIds = new Set<GrowthId>()
  const demotedIds = new Set<GrowthId>()
  const flaggedIds = new Set<GrowthId>()
  const propagateParents: GrowthId[] = []

  const isRevocation = impact.kind === 'forget' || impact.kind === 'revert'

  for (const item of updated) {
    const refs = item.evidenceMemoryIds
    if (refs === undefined || refs.length === 0) continue

    const newlyInvalidated: string[] = []
    for (const refId of refs) {
      if (hasExplicitIds) {
        if (affectedSet.has(refId)) newlyInvalidated.push(refId)
      } else if (existsFn !== undefined && !existsFn(refId)) {
        newlyInvalidated.push(refId)
      }
    }
    if (newlyInvalidated.length === 0) continue

    const prevInvalidatedSet = new Set(item.invalidatedEvidenceIds ?? [])
    const hasNewInvalidation = newlyInvalidated.some(refId => !prevInvalidatedSet.has(refId))
    const mergedInvalidated = [...new Set([...prevInvalidatedSet, ...newlyInvalidated])]
    const invalidatedSet = new Set(mergedInvalidated)
    const survivingCount = refs.filter(refId => !invalidatedSet.has(refId)).length

    if (isRevocation && survivingCount === 0 && !item.pinned) {
      const nextWeight = Math.min(item.weight, 0.5)
      if (hasNewInvalidation || item.evidenceStatus !== 'demoted' || item.weight !== nextWeight) {
        item.invalidatedEvidenceIds = mergedInvalidated
        item.evidenceStatus = 'demoted'
        item.weight = nextWeight
        item.updatedAt = now
        demotedIds.add(item.id)
        changedIds.add(item.id)
      }
    } else {
      const nextStatus = item.evidenceStatus === 'demoted' ? 'demoted' : 'needs_review'
      if (hasNewInvalidation || item.evidenceStatus !== nextStatus) {
        item.invalidatedEvidenceIds = mergedInvalidated
        item.evidenceStatus = nextStatus
        const factor = isRevocation ? 0.7 : 0.8
        // Preserve visibility floor (>= 1) for non-demoted needs_review nodes so partial revocations
        // and corrections lower ranking without silently hiding default-weight (1) items.
        const minWeight = item.evidenceStatus === 'demoted' ? 0 : (item.weight >= 1 ? 1 : 0)
        item.weight = Math.max(minWeight, Math.round(item.weight * factor * 100) / 100)
        item.updatedAt = now
        flaggedIds.add(item.id)
        changedIds.add(item.id)
      }
    }
    if (item.parentId !== undefined) {
      propagateParents.push(item.parentId)
    }
  }

  // Upward PersonaTree propagation: flag parent pattern/trait ancestors as needs_review.
  const visitedAncestors = new Set<GrowthId>()
  for (let i = 0; i < propagateParents.length; i += 1) {
    const parentId = propagateParents[i]
    if (parentId === undefined || visitedAncestors.has(parentId)) continue
    visitedAncestors.add(parentId)
    const parent = byId.get(parentId)
    if (parent === undefined) continue
    if (parent.evidenceStatus !== 'demoted' && parent.evidenceStatus !== 'needs_review') {
      parent.evidenceStatus = 'needs_review'
      parent.updatedAt = now
      flaggedIds.add(parent.id)
      changedIds.add(parent.id)
    }
    if (parent.parentId !== undefined) {
      propagateParents.push(parent.parentId)
    }
  }

  return {
    updated,
    changedIds: [...changedIds],
    demotedIds: [...demotedIds],
    flaggedIds: [...flaggedIds],
  }
}

/**
 * 处理拥有者对待复核/已降权成长节点的明确裁决：
 * - `'confirm'`：清除 `needs_review` / `demoted` 与 `invalidatedEvidenceIds`，必要时恢复可见权重下限 `>= 1`；
 * - `'remove'`：删除目标节点并清理指向它的悬空 `parentId`。
 */
export function resolveGrowthReviewInList(
  growth: readonly GrowthTrait[],
  id: GrowthId,
  action: 'confirm' | 'remove',
  now = Date.now(),
): GrowthTrait[] {
  const rawAction: unknown = action
  if (rawAction !== 'confirm' && rawAction !== 'remove') {
    throw new Error('companion: invalid growth review action')
  }
  const index = growth.findIndex(entry => entry.id === id)
  if (index < 0) throw new Error('companion: unknown growth entry')
  if (rawAction === 'remove') {
    return detachDanglingParents(growth.filter(entry => entry.id !== id))
  }
  return growth.map((entry, idx) => {
    if (idx !== index) return entry
    const next = structuredClone(entry)
    const invalidated = new Set(next.invalidatedEvidenceIds ?? [])
    if (invalidated.size > 0 && next.evidenceMemoryIds !== undefined) {
      const surviving = next.evidenceMemoryIds.filter(memId => !invalidated.has(memId))
      if (surviving.length > 0) next.evidenceMemoryIds = surviving
      else delete next.evidenceMemoryIds
    }
    next.evidenceStatus = 'grounded'
    delete next.invalidatedEvidenceIds
    if (next.weight < 1) next.weight = 1
    next.updatedAt = now
    return next
  })
}
