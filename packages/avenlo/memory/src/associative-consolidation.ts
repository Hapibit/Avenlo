/**
 * Chrono-Engram Memory 4.0 0-LLM 联想扩散激活（Spreading Activation / Personalized PageRank）
 * 与情景→语义睡眠巩固 & 令牌预算边际增益打包引擎。
 * 严格无模块级可变全局状态，缓存按实例与 `contentGeneration` 绑定。
 */
import { canonicalFact } from './evolution.ts'
import { extractDeterministicSlotKey, extractEntityKeys } from './fsrs.ts'
import { computeReusableRecallBoost, scopeSpecificityRank } from './memory-governance.ts'
import type { MemoryId, MemoryRecord, MemoryView } from './types.ts'

/** 超级实体节点最大邻接度数阈值，防止高频通用词引发枢纽扩散噪声与耗时退化。 */
export const MAX_ANCHOR_DEGREE = 48

const MAX_RECORDS_PER_QUERY_ANCHORS = 36

/** 跨词汇语义关联概念枢纽（0-LLM 低成本桥接零字面重合的因果与生活约束）。 */
const ASSOCIATIVE_CONCEPT_HUBS: readonly { readonly hub: string; readonly pattern: RegExp; readonly constraintBoost?: boolean }[] = [
  {
    hub: 'hub:dining_diet',
    pattern: new RegExp([
      '(?:请客|聚餐|点菜|点餐|菜单|餐厅|吃饭|聚会|做饭|外卖|吃什么|忌口|过敏|素食|辣|海鲜|花生|坚果|',
      '甜点|咖啡|饮品|dinner|menu|dish|restaurant|diet|allergy|peanut|nut|seafood|food)',
    ].join(''), 'iu'),
    constraintBoost: true,
  },
  {
    hub: 'hub:travel_residence',
    pattern: /(?:出差|旅行|出行|航班|高铁|机场|酒店|住宿|搬迁|定居|常驻|地址|租房|通勤|咖啡馆|travel|flight|hotel|relocate|city|commute|cafe)/iu,
  },
  {
    hub: 'hub:toolchain_build',
    pattern: /(?:安装|依赖|构建|打包|发布|上线|部署|脚本|测试|包管理|开发|环境|port|npm|pnpm|yarn|vitest|docker|build|deploy|package)/iu,
  },
  {
    hub: 'hub:health_safety',
    pattern: /(?:健康|用药|医嘱|睡眠|体检|发烧|过敏|疼痛|禁止|红线|doctor|medical|health|medicine|allergy|forbid)/iu,
    constraintBoost: true,
  },
  {
    hub: 'hub:schedule_routine',
    pattern: /(?:周报|例会|日程|闹钟|习惯|每周|每天|作息|截止|deadline|meeting|weekly|schedule|routine)/iu,
  },
]

/** 高优先级安全/饮食红线概念枢纽集合：即便已有弱词法命中也须触发联想扩散召回。 */
export const PRIORITY_CONSTRAINT_HUBS: ReadonlySet<string> = new Set(['hub:dining_diet', 'hub:health_safety'])

const ASSOCIATIVE_CONSTRAINT_RE = /(?:过敏|忌口|禁止|禁用|严禁|不能吃|切忌|红线|allergic|allergy|forbid|must\s+not|never\s+(?:eat|drink|use))/iu

/**
 * 判断记忆记录是否属于高优先级红线/忌口约束条目。
 * @param record - 待判定的记忆记录摘要。
 * @returns 属于约束类别或正文含强禁止/过敏红线词时返回 `true`。
 */
export function isAssociativeConstraintRecord(record: Pick<MemoryRecord, 'reusableKind' | 'text'>): boolean {
  return record.reusableKind === 'constraint' || ASSOCIATIVE_CONSTRAINT_RE.test(record.text)
}

/**
 * 判断查询文本是否命中高优先级约束概念枢纽（如饮食忌口/健康安全红线）。
 * @param query - 待检测的查询文本。
 * @returns 命中任一高优先级安全/饮食概念枢纽时返回 `true`。
 */
export function hasPriorityConstraintHubQuery(query: string): boolean {
  for (const hub of ASSOCIATIVE_CONCEPT_HUBS) {
    if (hub.constraintBoost === true && hub.pattern.test(query)) return true
  }
  return false
}

const STOP_ANCHORS = new Set([
  '用户', '我们', '自己', '这个', '那个', '什么', '怎么', '为什么', '可以', '需要', '应该',
  '平时', '喜欢', '习惯', '周末', '今天', '明天', '昨天', '之前', '以后', '比较', '一些',
  'the', 'and', 'for', 'with', 'that', 'this', 'what', 'how', 'from', 'user', 'about',
])

/** 单个记忆节点的联想激活结果。 */
export interface AssociativeRecallHit {
  readonly recordId: MemoryId
  readonly score: number
  readonly hop: 1 | 2 | 3
  readonly bridgeAnchors: readonly string[]
}

/** 情景→语义睡眠巩固输出摘要。 */
export interface ConsolidatedSemanticDraft {
  readonly canonicalText: string
  readonly sourceIds: readonly MemoryId[]
  readonly mergedCount: number
  readonly representative: MemoryRecord
}

/** 令牌预算边际增益打包后的最终条目。 */
export interface PackedBudgetEntry {
  readonly record: MemoryRecord
  readonly marginalScore: number
  readonly estimatedChars: number
}

interface IndexedNode {
  readonly record: MemoryRecord
  readonly lowerText: string
  readonly metaLower: string
  readonly anchors: readonly string[]
  readonly reuseMult: number
  readonly scopeMult: number
  readonly isConstraint: boolean
}

/**
 * 提取轻量、有界且归一化后的实体与概念枢纽锚点。
 * @param record - 待提取锚点的记忆记录或查询文本切片。
 * @param options - 可选锚点提取开关（默认包含概念枢纽）。
 * @returns 去重并截断至上限的归一化锚点列表。
 */
export function extractAssociativeAnchors(
  record: Pick<MemoryRecord, 'text' | 'topic' | 'tags' | 'scene' | 'globs' | 'domain' | 'kind' | 'slotKey'>,
  options: { readonly includeConceptHubs?: boolean } = {},
): readonly string[] {
  const anchors = new Set<string>()
  const add = (raw: string): void => {
    const clean = raw.normalize('NFKC').trim().toLowerCase()
    if (clean.length < 2 || STOP_ANCHORS.has(clean)) return
    anchors.add(clean)
  }

  for (const tag of record.tags ?? []) add(tag)
  if (record.topic) {
    for (const part of record.topic.split(/[/|>·、,，\s]+/u)) add(part)
  }
  if (record.scene) add(record.scene)
  const slot = record.slotKey ?? extractDeterministicSlotKey(record.text, record.domain ?? 'daily', record.kind)
  if (slot) anchors.add(`slot:${slot}`)

  for (const key of extractEntityKeys({
    text: record.text,
    ...(record.topic ? { topic: record.topic } : {}),
    ...(record.tags ? { tags: record.tags } : {}),
    ...(record.globs ? { globs: record.globs } : {}),
  })) {
    anchors.add(key)
  }

  const norm = record.text.normalize('NFKC').toLowerCase()
  for (const w of norm.match(/[a-z][a-z0-9._-]{1,24}/gu) ?? []) add(w)
  for (const han of norm.match(/[\p{Script=Han}]{2,10}/gu) ?? []) {
    if (han.length <= 4) add(han)
    for (let i = 0; i <= han.length - 2; i += 1) add(han.slice(i, i + 2))
  }

  if (options.includeConceptHubs !== false) {
    for (const hub of ASSOCIATIVE_CONCEPT_HUBS) {
      if (hub.pattern.test(record.text)) anchors.add(hub.hub)
    }
  }
  return [...anchors].slice(0, MAX_RECORDS_PER_QUERY_ANCHORS)
}

/** 按 `contentGeneration` 与记录快照引用缓存的实体-记忆倒排表与归一化小写文本索引。 */
export class AssociativeGraphIndex {
  private generation = -1
  private sourceRecords: readonly MemoryRecord[] = []
  private sourceLength = -1
  private graphBuiltGeneration = -1
  private graphBuiltRecords: readonly MemoryRecord[] | undefined = undefined
  private graphBuiltLength = -1
  private cachedRecordById: ReadonlyMap<MemoryId, MemoryRecord> | undefined = undefined
  private recordByIdRecords: readonly MemoryRecord[] | undefined = undefined
  private recordByIdLength = -1
  private nodesById = new Map<MemoryId, IndexedNode>()
  private anchorToIds = new Map<string, MemoryId[]>()
  private readonly lowerMemo = new WeakMap<MemoryRecord, { readonly textLower: string; readonly metaLower: string }>()

  /**
   * 绑定当前记忆记录快照与内容代次；引用、长度与代次均未变化时直接 O(1) 复用缓存。
   * @param records - 当前记忆记录快照数组。
   * @param generation - 当前内容变更代次序号。
   */
  ensureBuilt(records: readonly MemoryRecord[], generation: number): void {
    if (this.generation === generation && this.sourceRecords === records && this.sourceLength === records.length) {
      return
    }
    this.generation = generation
    this.sourceRecords = records
    this.sourceLength = records.length
    if (
      this.graphBuiltGeneration !== generation
      || this.graphBuiltRecords !== records
      || this.graphBuiltLength !== records.length
    ) {
      this.graphBuiltGeneration = -1
      this.graphBuiltRecords = undefined
      this.graphBuiltLength = -1
      this.nodesById.clear()
      this.anchorToIds.clear()
    }
    if (this.recordByIdRecords !== records || this.recordByIdLength !== records.length) {
      this.cachedRecordById = undefined
      this.recordByIdRecords = undefined
      this.recordByIdLength = -1
    }
  }

  private ensureGraphBuilt(): void {
    if (
      this.graphBuiltGeneration === this.generation
      && this.graphBuiltRecords === this.sourceRecords
      && this.graphBuiltLength === this.sourceLength
    ) {
      return
    }
    const nextNodes = new Map<MemoryId, IndexedNode>()
    const nextInverted = new Map<string, MemoryId[]>()

    for (const rec of this.sourceRecords) {
      if (rec.status !== 'active') continue
      const lowerText = this.getLowerText(rec)
      const metaLower = this.getMetaLower(rec)
      const anchors = extractAssociativeAnchors(rec)
      const reuseMult = 1 + Math.max(0, computeReusableRecallBoost(rec))
      const scopeMult = 1 + (scopeSpecificityRank(rec.scope) - 1) * 0.06
      const isConstraint = isAssociativeConstraintRecord(rec)
      nextNodes.set(rec.id, { record: rec, lowerText, metaLower, anchors, reuseMult, scopeMult, isConstraint })
      for (const anchor of anchors) {
        const list = nextInverted.get(anchor)
        if (list === undefined) {
          nextInverted.set(anchor, [rec.id])
        } else if (list.length < MAX_ANCHOR_DEGREE) {
          list.push(rec.id)
        }
      }
    }

    this.graphBuiltGeneration = this.generation
    this.graphBuiltRecords = this.sourceRecords
    this.graphBuiltLength = this.sourceLength
    this.nodesById = nextNodes
    this.anchorToIds = nextInverted
  }

  /**
   * 返回按 `(recordsRef, records.length)` 缓存的记录 ID 映射，避免热路径反复构造 `new Map` 或同步重建全图。
   * @param records - 可选记忆记录快照数组（默认使用最近绑定的快照）。
   * @returns 记录 ID 到记忆记录的只读映射。
   */
  getRecordByIdMap(records: readonly MemoryRecord[] = this.sourceRecords): ReadonlyMap<MemoryId, MemoryRecord> {
    if (
      this.cachedRecordById !== undefined
      && this.recordByIdRecords === records
      && this.recordByIdLength === records.length
    ) {
      return this.cachedRecordById
    }
    const map = new Map<MemoryId, MemoryRecord>()
    for (const rec of records) map.set(rec.id, rec)
    this.cachedRecordById = map
    this.recordByIdRecords = records
    this.recordByIdLength = records.length
    return map
  }

  private getLowerEntry(record: MemoryRecord): { readonly textLower: string; readonly metaLower: string } {
    const cached = this.lowerMemo.get(record)
    if (cached !== undefined) return cached
    const textLower = record.text.normalize('NFKC').toLocaleLowerCase()
    const metaRaw = [
      record.topic ?? '', ...(record.tags ?? []), record.proceduralSkill?.goal ?? '', recScene(record),
    ].filter(Boolean).join(' ')
    const metaLower = metaRaw.length > 0 ? metaRaw.normalize('NFKC').toLocaleLowerCase() : ''
    const built = { textLower, metaLower }
    this.lowerMemo.set(record, built)
    return built
  }

  /**
   * 返回单条记忆正文的 NFKC 规范化小写缓存文本。
   * @param record - 目标记忆记录。
   * @returns 归一化后的正文小写字符串。
   */
  getLowerText(record: MemoryRecord): string {
    return this.getLowerEntry(record).textLower
  }

  /**
   * 返回单条记忆元数据（主题、标签、技能目标、场景）的 NFKC 规范化小写缓存文本。
   * @param record - 目标记忆记录。
   * @returns 归一化后的元数据小写字符串。
   */
  getMetaLower(record: MemoryRecord): string {
    return this.getLowerEntry(record).metaLower
  }

  /**
   * 按 ID 查找记录；优先命中已建图节点，未建图时回退至缓存的 `recordById` 而不触发同步全图构建。
   * @param id - 记忆记录唯一标识。
   * @returns 对应的记忆记录，不存在时返回 `undefined`。
   */
  getRecord(id: MemoryId): MemoryRecord | undefined {
    return this.nodesById.get(id)?.record ?? this.getRecordByIdMap().get(id)
  }

  /**
   * 0-LLM 1–3 跳带阻尼 Spreading Activation 联想扩散召回：
   * 从查询实体/概念锚点触发初始激活，沿实体-记忆倒排表多跳扩散（单锚点邻接封顶 `MAX_ANCHOR_DEGREE = 48`），
   * 并在零字面重合时通过共享实体/因果关联或约束枢纽拉出隐含约束。
   * @param params - 查询文本、可见记忆集合、可选初始种子与扩散跳数/阻尼配置。
   * @returns 按扩散激活得分降序排列的联想命中列表。
   */
  spreadActivation(params: {
    readonly query: string
    readonly visibleIds: ReadonlySet<string>
    readonly seedIds?: readonly MemoryId[]
    readonly resolvedView?: MemoryView
    readonly maxHops?: 1 | 2 | 3
    readonly damping?: number
    readonly limit?: number
  }): AssociativeRecallHit[] {
    this.ensureGraphBuilt()
    const { query, visibleIds, seedIds = [], maxHops = 3, damping = 0.62, limit = 10 } = params
    if (this.nodesById.size === 0 || visibleIds.size === 0) return []

    const queryAnchors = extractAssociativeAnchors({ text: query })
    const queryAnchorSet = new Set(queryAnchors)
    const scores = new Map<MemoryId, number>()
    const bestHop = new Map<MemoryId, 1 | 2 | 3>()
    const bridges = new Map<MemoryId, Set<string>>()

    const addBridge = (id: MemoryId, anchor: string): void => {
      let set = bridges.get(id)
      if (set === undefined) {
        set = new Set<string>()
        bridges.set(id, set)
      }
      if (set.size < 4) set.add(anchor)
    }

    // Seed injection from direct retrieval seeds (hop 1 neighbors start from here)
    const frontier = new Map<MemoryId, number>()
    seedIds.forEach((id, idx) => {
      if (!visibleIds.has(id) || !this.nodesById.has(id)) return
      const w = 1 / (idx + 1)
      frontier.set(id, w)
      scores.set(id, w)
      bestHop.set(id, 1)
    })

    // Query anchor / concept hub activation (supports zero lexical overlap bridging!)
    const diningOrSafetyQuery = /(?:请客|点菜|聚餐|做饭|菜单|吃什么|餐厅|过敏|忌口|dinner|menu|food|allergy)/iu.test(query)
    for (const anchor of queryAnchors) {
      const bucket = this.anchorToIds.get(anchor)
      if (bucket === undefined || bucket.length === 0) continue
      const isHub = anchor.startsWith('hub:')
      const degreePenalty = 1 / Math.sqrt(Math.max(1, bucket.length))
      const baseWeight = (isHub ? 0.55 : 0.95) * degreePenalty
      for (const targetId of bucket) {
        if (!visibleIds.has(targetId)) continue
        const node = this.nodesById.get(targetId)
        if (node === undefined) continue
        const hubWeight = isHub && diningOrSafetyQuery && node.isConstraint ? baseWeight * 1.45 : baseWeight
        frontier.set(targetId, (frontier.get(targetId) ?? 0) + hubWeight)
        scores.set(targetId, (scores.get(targetId) ?? 0) + hubWeight)
        if (!bestHop.has(targetId)) bestHop.set(targetId, 1)
        addBridge(targetId, anchor)
      }
    }

    // 2..maxHops damped spreading activation across inverted index (bounded by MAX_ANCHOR_DEGREE)
    let currentLayer = frontier
    for (const hop of [2, 3] as const) {
      if (hop > maxHops) break
      if (currentLayer.size === 0) break
      const nextLayer = new Map<MemoryId, number>()
      // Keep top-24 frontier nodes to guarantee O(1) ms tail latency even at 10k nodes
      const topFrontier = [...currentLayer.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 24)

      for (const [srcId, srcMass] of topFrontier) {
        const srcNode = this.nodesById.get(srcId)
        if (srcNode === undefined) continue
        const normOut = Math.max(1, srcNode.anchors.length)
        for (const anchor of srcNode.anchors) {
          const neighbors = this.anchorToIds.get(anchor)
          if (neighbors === undefined || neighbors.length <= 1) continue
          const isHub = anchor.startsWith('hub:')
          const stepTransfer = (srcMass * damping * (isHub ? 0.45 : 1.0)) / Math.sqrt(normOut * neighbors.length)
          if (stepTransfer < 0.004) continue
          for (const dstId of neighbors) {
            if (dstId === srcId || !visibleIds.has(dstId)) continue
            const dstNode = this.nodesById.get(dstId)
            if (dstNode === undefined) continue
            const delta = stepTransfer * dstNode.reuseMult * (params.resolvedView ? dstNode.scopeMult : 1)
            nextLayer.set(dstId, (nextLayer.get(dstId) ?? 0) + delta)
            scores.set(dstId, (scores.get(dstId) ?? 0) + delta)
            if (!bestHop.has(dstId)) bestHop.set(dstId, hop)
            if (!queryAnchorSet.has(anchor)) addBridge(dstId, anchor)
          }
        }
      }
      currentLayer = nextLayer
    }

    const seedSet = new Set(seedIds)
    const out: AssociativeRecallHit[] = []
    for (const [recordId, rawScore] of scores.entries()) {
      if (seedSet.has(recordId)) continue
      const hop = bestHop.get(recordId) ?? 2
      const bridgeAnchors = [...(bridges.get(recordId) ?? [])]
      if (rawScore <= 0.01) continue
      out.push({ recordId, score: rawScore, hop, bridgeAnchors })
    }
    out.sort((a, b) => b.score - a.score || a.hop - b.hop || a.recordId.localeCompare(b.recordId))
    return out.slice(0, limit)
  }

  /** 清空倒排图、记录映射与代次缓存。 */
  clear(): void {
    this.generation = -1
    this.sourceRecords = []
    this.sourceLength = -1
    this.graphBuiltGeneration = -1
    this.graphBuiltRecords = undefined
    this.graphBuiltLength = -1
    this.cachedRecordById = undefined
    this.recordByIdRecords = undefined
    this.recordByIdLength = -1
    this.nodesById.clear()
    this.anchorToIds.clear()
  }
}

function recScene(rec: MemoryRecord): string {
  return rec.scene ?? ''
}

function textShingleSet(text: string): Set<string> {
  const norm = canonicalFact(text)
  const out = new Set<string>()
  for (const w of norm.match(/[a-z0-9._-]{2,}/gu) ?? []) out.add(w)
  for (const han of norm.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    if (han.length === 2) out.add(han)
    for (let i = 0; i <= han.length - 2; i += 1) out.add(han.slice(i, i + 2))
  }
  return out
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const item of a) if (b.has(item)) inter += 1
  return inter / (a.size + b.size - inter)
}

/**
 * 情景→语义自动巩固（`consolidateEpisodicCluster`）：
 * 将一组重复或强相关的短期情景记录聚合并归并成不重复的长期语义摘要，完整保留 `sourceIds` 溯源且绝不编造新实体。
 * @param episodes - 待聚类的情景记忆记录列表。
 * @param options - 可选相似度聚类阈值配置。
 * @returns 归并后的语义记忆草稿摘要列表。
 */
export function consolidateEpisodicCluster(
  episodes: readonly MemoryRecord[],
  options: { readonly similarityThreshold?: number } = {},
): ConsolidatedSemanticDraft[] {
  const active = episodes.filter(e => e.status === 'active')
  if (active.length === 0) return []
  const threshold = options.similarityThreshold ?? 0.45
  const shingles = active.map(item => textShingleSet(item.text))
  const used = new Set<number>()
  const drafts: ConsolidatedSemanticDraft[] = []

  for (let i = 0; i < active.length; i += 1) {
    if (used.has(i)) continue
    const base = active[i]
    const baseSet = shingles[i]
    if (base === undefined || baseSet === undefined) continue
    const cluster: MemoryRecord[] = [base]
    used.add(i)

    for (let j = i + 1; j < active.length; j += 1) {
      if (used.has(j)) continue
      const peer = active[j]
      const peerSet = shingles[j]
      if (peer === undefined || peerSet === undefined) continue
      if (peer.category !== base.category) continue
      const sim = jaccardSimilarity(baseSet, peerSet)
      if (sim >= threshold || canonicalFact(base.text) === canonicalFact(peer.text)) {
        cluster.push(peer)
        used.add(j)
      }
    }

    // Order newest/longest first; keep unique sentences preserving source memory IDs without hallucination
    cluster.sort((a, b) => b.text.length - a.text.length || b.createdAt.localeCompare(a.createdAt))
    const representative = cluster[0] ?? base
    const uniqueParts: string[] = []
    const seenFact = new Set<string>()
    for (const item of cluster) {
      const key = canonicalFact(item.text)
      if (seenFact.has(key)) continue
      const dominated = uniqueParts.some(existing => canonicalFact(existing).includes(key))
      if (!dominated) {
        uniqueParts.push(item.text.trim())
        seenFact.add(key)
      }
    }
    const sourceIds = [...new Set(cluster.flatMap(item => item.sourceIds && item.sourceIds.length > 0 ? item.sourceIds : [item.id]))]
    const canonicalText = uniqueParts.slice(0, 3).join('；').slice(0, 480)
    drafts.push({
      canonicalText,
      sourceIds,
      mergedCount: cluster.length,
      representative,
    })
  }
  return drafts
}

/**
 * 令牌/字符预算下的边际增益零冗余打包（`packMemoryContextByBudget`）：
 * 对高相似冗余候选施加 Jaccard 边际惩罚，在严格预算下最大化独立有效信息密度。
 * @param candidates - 带基础相关性得分的候选记忆记录列表。
 * @param options - 可选最大字符数、最大令牌数与最大条数预算。
 * @returns 按边际信息增益挑出的打包条目列表。
 */
export function packMemoryContextByBudget(
  candidates: readonly { readonly record: MemoryRecord; readonly score: number }[],
  options: { readonly maxChars?: number; readonly maxTokens?: number; readonly maxItems?: number } = {},
): PackedBudgetEntry[] {
  const maxChars = options.maxChars ?? Math.max(120, Math.floor((options.maxTokens ?? 450) * 3))
  const maxItems = options.maxItems ?? 12
  if (candidates.length === 0 || maxChars <= 0 || maxItems <= 0) return []

  const remaining = candidates.map(item => ({
    record: item.record,
    baseScore: Math.max(0.01, item.score),
    shingles: textShingleSet(item.record.text),
    estimatedChars: item.record.text.length + 24,
  }))
  const selected: PackedBudgetEntry[] = []
  const selectedShingles: Set<string>[] = []
  let usedChars = 0

  while (remaining.length > 0 && selected.length < maxItems) {
    let bestIdx = -1
    let bestMarginal = -1
    for (let i = 0; i < remaining.length; i += 1) {
      const item = remaining[i]
      if (item === undefined) continue
      if (usedChars + item.estimatedChars > maxChars && selected.length > 0) continue
      let maxOverlap = 0
      for (const prev of selectedShingles) {
        const ov = jaccardSimilarity(item.shingles, prev)
        if (ov > maxOverlap) maxOverlap = ov
      }
      // Near-exact duplicate info gets near-zero marginal value -> skipped
      if (maxOverlap >= 0.85) continue
      const lengthNorm = Math.max(1, Math.log2(Math.max(8, item.estimatedChars)))
      const marginal = (item.baseScore * (1 - maxOverlap * 0.85)) / lengthNorm
      if (marginal > bestMarginal) {
        bestMarginal = marginal
        bestIdx = i
      }
    }
    if (bestIdx < 0) break
    const chosen = remaining.splice(bestIdx, 1)[0]
    if (chosen === undefined) break
    if (usedChars + chosen.estimatedChars > maxChars && selected.length > 0) continue
    selected.push({
      record: chosen.record,
      marginalScore: Math.round(bestMarginal * 10000) / 10000,
      estimatedChars: chosen.estimatedChars,
    })
    selectedShingles.push(chosen.shingles)
    usedChars += chosen.estimatedChars
  }
  return selected
}

/**
 * 将 Spreading Activation 联想召回命中（零字面重合、弱词法未满额或高优先级约束枢纽）与已有 BM25 scoredHits 融合。
 * @param params - 联想图索引、记录快照、查询词、词法得分命中及可见性过滤参数。
 * @returns 融合联想补齐条目后的得分命中列表。
 */
export function mergeAssociativeScoredHits(params: {
  readonly associativeIndex: AssociativeGraphIndex
  readonly records: readonly MemoryRecord[]
  readonly contentGeneration: number
  readonly query: string
  readonly scoredHits: readonly { readonly id: MemoryId; readonly score: number; readonly lexicalScore: number }[]
  readonly visibleIds: ReadonlySet<string>
  readonly recordById?: ReadonlyMap<MemoryId, MemoryRecord>
  readonly resolvedView?: MemoryView
  readonly limit: number
  readonly minBm25Score: number
}): readonly { readonly id: MemoryId; readonly score: number; readonly lexicalScore: number }[] {
  const {
    associativeIndex, records, contentGeneration, query, scoredHits, visibleIds, recordById, resolvedView, limit, minBm25Score,
  } = params
  if (query.trim().length < 2) return scoredHits
  const hasPriorityHub = hasPriorityConstraintHubQuery(query)
  if (scoredHits.length >= limit && !hasPriorityHub) return scoredHits
  const topHit = scoredHits[0]
  if (topHit !== undefined && !hasPriorityHub && topHit.lexicalScore >= 1.8) return scoredHits
  associativeIndex.ensureBuilt(records, contentGeneration)
  const spreadHits = associativeIndex.spreadActivation({
    query,
    visibleIds,
    seedIds: [],
    ...(resolvedView ? { resolvedView } : {}),
    maxHops: topHit !== undefined ? 1 : 2,
    limit: Math.max(4, limit),
  })
  if (spreadHits.length === 0) return scoredHits
  const resolvedRecordById = recordById ?? associativeIndex.getRecordByIdMap(records)
  const seen = new Set(scoredHits.map(h => h.id))
  const remainingSlots = scoredHits.length >= limit ? 2 : Math.max(1, limit - scoredHits.length)
  const extra: { readonly id: MemoryId; readonly score: number; readonly lexicalScore: number }[] = []
  for (const hit of spreadHits) {
    if (extra.length >= remainingSlots) break
    if (seen.has(hit.recordId)) continue
    const isPriorityHit = hit.bridgeAnchors.some(anchor => PRIORITY_CONSTRAINT_HUBS.has(anchor))
    if (topHit !== undefined) {
      if (hit.hop > 1) continue
      const rec = resolvedRecordById.get(hit.recordId) ?? associativeIndex.getRecord(hit.recordId)
      if (rec === undefined || !isAssociativeConstraintRecord(rec)) continue
      if (hasPriorityHub) {
        if (!isPriorityHit) continue
      } else if (!hit.bridgeAnchors.some(anchor => anchor.startsWith('hub:'))) {
        continue
      }
    }
    seen.add(hit.recordId)
    const rawLexical = Math.max(minBm25Score * 1.5, Math.min(2.5, hit.score * 3.5))
    if (topHit === undefined) {
      extra.push({ id: hit.recordId, score: rawLexical, lexicalScore: rawLexical })
    } else {
      const capBelowTop = Math.max(minBm25Score * 1.1, topHit.lexicalScore * 0.85)
      const survivalFloor = isPriorityHit
        ? Math.max(minBm25Score * 1.5, topHit.lexicalScore * 0.55)
        : Math.max(minBm25Score * 1.1, topHit.lexicalScore * 0.48)
      const lexicalScore = Math.min(capBelowTop, Math.max(rawLexical, Math.min(capBelowTop, survivalFloor)))
      const score = Math.max(minBm25Score * 1.05, Math.min(topHit.score * 0.85, lexicalScore))
      extra.push({ id: hit.recordId, score, lexicalScore })
    }
  }
  return extra.length === 0 ? scoredHits : [...scoredHits, ...extra]
}
