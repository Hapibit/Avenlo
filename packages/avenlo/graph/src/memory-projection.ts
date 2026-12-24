/**
 * Zero-dependency browser-isomorphic memory-to-graph visual projection emitting valid `.graph.json`
 * documents with compound scene/topic frames, freshness/trust metadata, and deterministic layout.
 *
 * @module @deepseek-ai/dsh-avenlo-graph/memory-projection
 */
import { defaultNodeBox, layoutCompoundGraph } from './compound-layout.ts'
import type {
  AvenloGraphDocument,
  AvenloGraphEdgeRecord,
  AvenloGraphNodeRecord,
  FrameColor,
  MemoryGraphLaidOutBox,
  MemoryGraphNodeMeta,
  MemoryProjectionEntryDto,
  MemoryProjectionRelationDto,
  MemoryTrustTier,
  NodeCertainty,
  PreparedMemoryGraphProjection,
  ProjectMemoriesToGraphOptions,
} from './selection-types.ts'

export type {
  AvenloGraphDocument,
  AvenloGraphEdgeRecord,
  AvenloGraphNodeRecord,
  MemoryGraphLaidOutBox,
  MemoryGraphNodeMeta,
  MemoryProjectionEntryDto,
  MemoryProjectionRelationDto,
  MemoryTrustTier,
  PreparedMemoryGraphProjection,
  ProjectMemoriesToGraphOptions,
}

const MEMORY_FRAME_COLORS: readonly FrameColor[] = ['gray', 'violet', 'amber', 'green', 'sky', 'rose']
const MEMORY_PROJECTION_DEFAULT_MAX_ENTRIES = 200
const MEMORY_PROJECTION_MAX_ENTRIES_CEILING = 500
const MEMORY_PROJECTION_DEFAULT_MAX_LABEL = 36
const MEMORY_PROJECTION_MAX_EXCERPT = 400
const MEMORY_PROJECTION_DEFAULT_SCENE = '默认场景'
const MEMORY_PROJECTION_DEFAULT_NAME = '记忆拓扑图'
const MEMORY_PROJECTION_DEFAULT_UNTITLED = '未命名记忆'

function clampBoundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(value)))
}

function normalizeLabelSegment(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const collapsed = raw.replaceAll(/\s+/gu, ' ').trim()
  return collapsed.length > 0 ? collapsed : undefined
}

function sliceUtf16Safe(text: string, maxCodeUnits: number): string {
  if (text.length <= maxCodeUnits) return text
  let end = Math.max(0, maxCodeUnits)
  if (end > 0) {
    const lastUnit = text.charCodeAt(end - 1)
    if (lastUnit >= 0xD800 && lastUnit <= 0xDBFF) end -= 1
  }
  return text.slice(0, end)
}

function conciseMemoryNodeLabel(rawText: string, maxLen: number, untitledLabel: string): string {
  const normalized = rawText.replaceAll(/\s+/gu, ' ').trim()
  if (normalized.length === 0) return untitledLabel
  const firstBreak = normalized.search(/[。！？；;\n]|\.\s/u)
  const clause = firstBreak > 0 && firstBreak <= maxLen ? normalized.slice(0, firstBreak).trim() : normalized
  if (clause.length <= maxLen) return clause
  return `${sliceUtf16Safe(clause, maxLen - 1).trimEnd()}…`
}

/**
 * Map a semantic or CaMeL epistemological trust tier and staleness flag to a graph {@link NodeCertainty}.
 * @param trustTier - Semantic tier (`verified`/`high`/`low`/`untrusted`/...) or CaMeL tier (`T0_OWNER`..`T3_UNTRUSTED`).
 * @param stale - Whether the memory entry is flagged stale or expired.
 * @returns `'verified'` for owner/confirmed tiers, `'uncertain'` for stale/untrusted/unverified tiers, else `'inferred'`.
 */
export function resolveMemoryTrustCertainty(trustTier: string, stale: boolean): NodeCertainty {
  const lower = trustTier.trim().toLowerCase()
  if (
    stale
    || lower === 'stale'
    || lower === 'low'
    || lower === 'unverified'
    || lower === 'untrusted'
    || lower === 'uncertain'
    || lower === 't2_unverified'
    || lower === 't3_untrusted'
    || lower.startsWith('t3_')
  ) {
    return 'uncertain'
  }
  if (
    lower === 'verified'
    || lower === 'confirmed'
    || lower === 'high'
    || lower === 't0_owner'
    || lower === 't1_confirmed'
    || lower.startsWith('t0_')
    || lower.startsWith('t1_')
  ) {
    return 'verified'
  }
  return 'inferred'
}

function allocateDisjointId(prefix: string, seed: number, usedIds: Set<string>): string {
  let attempt = seed
  while (true) {
    const candidate = `frame:${prefix}:${String(attempt)}`
    if (!usedIds.has(candidate)) {
      usedIds.add(candidate)
      return candidate
    }
    attempt += 1
  }
}

/**
 * Build a layout-agnostic compound scene/topic frame hierarchy shared across host `graph` and client `ui-avenlo-graph`.
 * @param entries - Plain memory entry snapshot DTOs to project.
 * @param options - Optional title, graph type, direction, truncation limits, and nesting configuration.
 * @returns Prepared compound hierarchy nodes and edges ready for layout.
 */
export function prepareMemoryGraphProjection(
  entries: readonly MemoryProjectionEntryDto[],
  options: ProjectMemoriesToGraphOptions = {},
): PreparedMemoryGraphProjection {
  const name = normalizeLabelSegment(options.name) ?? MEMORY_PROJECTION_DEFAULT_NAME
  const graphType = options.graphType ?? 'knowledge'
  const direction = options.direction ?? 'auto'
  const maxEntries = clampBoundedInt(
    options.maxEntries,
    MEMORY_PROJECTION_DEFAULT_MAX_ENTRIES,
    1,
    MEMORY_PROJECTION_MAX_ENTRIES_CEILING,
  )
  const maxLabelLength = clampBoundedInt(options.maxLabelLength, MEMORY_PROJECTION_DEFAULT_MAX_LABEL, 12, 120)
  const defaultScene = normalizeLabelSegment(options.defaultSceneLabel) ?? MEMORY_PROJECTION_DEFAULT_SCENE
  const untitledNodeLabel = normalizeLabelSegment(options.untitledNodeLabel) ?? MEMORY_PROJECTION_DEFAULT_UNTITLED
  const nestTopics = options.nestTopics !== false

  const candidateIds = new Set<string>()
  const allCandidates: Array<{
    readonly id: string
    readonly entry: MemoryProjectionEntryDto
    readonly scene: string
    readonly topic?: string | undefined
    readonly stale: boolean
    readonly certaintyRank: number
    readonly updatedAt: number
    readonly originalIdx: number
  }> = []
  for (const entry of entries) {
    const cleanId = normalizeLabelSegment(entry.id)
    if (cleanId === undefined || candidateIds.has(cleanId)) continue
    candidateIds.add(cleanId)
    const rawTier = normalizeLabelSegment(entry.trustTier) ?? (entry.stale === true ? 'stale' : 'medium')
    const isStale = entry.stale === true || rawTier.toLowerCase() === 'stale'
    const cert = resolveMemoryTrustCertainty(rawTier, isStale)
    const certaintyRank = cert === 'verified' ? 0 : cert === 'inferred' ? 1 : 2
    const updatedAt = typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0
    allCandidates.push({
      id: cleanId,
      entry,
      scene: normalizeLabelSegment(entry.scene) ?? defaultScene,
      topic: normalizeLabelSegment(entry.topic),
      stale: isStale,
      certaintyRank,
      updatedAt,
      originalIdx: allCandidates.length,
    })
  }
  let deduped = allCandidates
  if (allCandidates.length > maxEntries) {
    const selectedIndices = new Set(
      [...allCandidates]
        .sort((a, b) =>
          Number(a.stale) - Number(b.stale)
          || a.certaintyRank - b.certaintyRank
          || b.updatedAt - a.updatedAt
          || a.originalIdx - b.originalIdx)
        .slice(0, maxEntries)
        .map(item => item.originalIdx),
    )
    deduped = allCandidates.filter(item => selectedIndices.has(item.originalIdx))
  }
  const seenIds = new Set(deduped.map(item => item.id))

  if (deduped.length === 0) {
    return { name, graphType, direction, nodes: [], edges: [] }
  }

  const topicsByScene = new Map<string, Set<string>>()
  for (const item of deduped) {
    let bucket = topicsByScene.get(item.scene)
    if (bucket === undefined) {
      bucket = new Set<string>()
      topicsByScene.set(item.scene, bucket)
    }
    if (item.topic !== undefined) bucket.add(item.topic)
  }

  const usedIds = new Set(seenIds)
  const nodes: AvenloGraphNodeRecord[] = []
  const sceneFrameIdByName = new Map<string, string>()
  const topicFrameIdByKey = new Map<string, string>()
  let sceneSeq = 0
  let topicSeq = 0

  for (const [sceneName, topicSet] of topicsByScene) {
    const frameId = allocateDisjointId('scene', sceneSeq, usedIds)
    const sceneColor = MEMORY_FRAME_COLORS[sceneSeq % MEMORY_FRAME_COLORS.length] ?? 'gray'
    const distinctTopics = [...topicSet]
    const shouldNestTopics = nestTopics && distinctTopics.length >= 2
    const frameLabel = !shouldNestTopics && distinctTopics.length === 1 && distinctTopics[0] !== sceneName
      ? `${sceneName} · ${distinctTopics[0]}`
      : sceneName
    nodes.push({
      id: frameId,
      label: frameLabel,
      x: 0,
      y: 0,
      kind: 'frame',
      color: sceneColor,
    })
    sceneFrameIdByName.set(sceneName, frameId)

    if (shouldNestTopics) {
      for (const topicName of distinctTopics) {
        const topicId = allocateDisjointId('topic', topicSeq, usedIds)
        const topicColor = MEMORY_FRAME_COLORS[(sceneSeq + topicSeq + 1) % MEMORY_FRAME_COLORS.length] ?? 'sky'
        nodes.push({
          id: topicId,
          label: topicName,
          x: 0,
          y: 0,
          parentId: frameId,
          kind: 'frame',
          color: topicColor,
        })
        topicFrameIdByKey.set(`${sceneName}\u0000${topicName}`, topicId)
        topicSeq += 1
      }
    }
    sceneSeq += 1
  }

  for (const { id, entry, scene, topic } of deduped) {
    const nestedParent = topic !== undefined ? topicFrameIdByKey.get(`${scene}\u0000${topic}`) : undefined
    const parentId = nestedParent ?? sceneFrameIdByName.get(scene)
    const cleanTags = (entry.tags ?? [])
      .map(tag => normalizeLabelSegment(tag))
      .filter((tag): tag is string => tag !== undefined)
      .slice(0, 12)
    const trustTier = normalizeLabelSegment(entry.trustTier) ?? (entry.stale === true ? 'stale' : 'medium')
    const stale = entry.stale === true || trustTier.toLowerCase() === 'stale'
    const certainty = resolveMemoryTrustCertainty(trustTier, stale)
    const excerpt = sliceUtf16Safe(entry.text.replaceAll(/\s+/gu, ' ').trim(), MEMORY_PROJECTION_MAX_EXCERPT)
    const statusBadge = stale ? `stale · ${trustTier}` : trustTier
    const tagsSuffix = cleanTags.length > 0 ? ` · ${cleanTags.map(tag => `#${tag}`).join(' ')}` : ''
    const description = excerpt.length > 0 ? `[${statusBadge}${tagsSuffix}]\n${excerpt}` : `[${statusBadge}${tagsSuffix}]`
    const sourceLabel = normalizeLabelSegment(entry.sourceLabel)
    const finiteUpdatedAt = typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)
      ? entry.updatedAt
      : undefined

    nodes.push({
      id,
      label: conciseMemoryNodeLabel(entry.text, maxLabelLength, untitledNodeLabel),
      description,
      x: 0,
      y: 0,
      ...(parentId === undefined ? {} : { parentId }),
      shape: 'card',
      certainty,
      ...(options.collapseStale === true && stale ? { collapsed: true } : {}),
      ...(sourceLabel === undefined ? {} : { sources: [{ kind: 'session' as const, label: sourceLabel }] }),
      memoryMeta: {
        memoryId: id,
        scene,
        ...(topic === undefined ? {} : { topic }),
        ...(cleanTags.length > 0 ? { tags: cleanTags } : {}),
        trustTier,
        freshness: stale ? 'stale' : 'fresh',
        stale,
        ...(finiteUpdatedAt === undefined ? {} : { updatedAt: finiteUpdatedAt }),
      },
    })
  }

  const edges: AvenloGraphEdgeRecord[] = []
  const seenEdges = new Set<string>()
  let edgeSeq = 0
  for (const { id, entry } of deduped) {
    for (const rel of entry.relations ?? []) {
      const target = normalizeLabelSegment(rel.targetId)
      if (target === undefined || target === id || !seenIds.has(target)) continue
      const label = normalizeLabelSegment(rel.label)
      const dedupKey = `${id}\u0000${target}\u0000${rel.kind ?? ''}\u0000${label ?? ''}`
      if (seenEdges.has(dedupKey)) continue
      seenEdges.add(dedupKey)
      let edgeId = `e:${String(edgeSeq)}`
      while (usedIds.has(edgeId)) {
        edgeSeq += 1
        edgeId = `e:${String(edgeSeq)}`
      }
      usedIds.add(edgeId)
      edgeSeq += 1
      edges.push({
        id: edgeId,
        source: id,
        target,
        ...(label === undefined ? {} : { label }),
        ...(rel.kind === undefined ? {} : { edgeKind: rel.kind }),
      })
    }
  }

  return { name, graphType, direction, nodes, edges }
}

/**
 * Merge computed layout coordinates and frame dimensions back onto prepared projection nodes.
 * @param prepared - Compound hierarchy returned by {@link prepareMemoryGraphProjection}.
 * @param laidOut - Positioned node boxes produced by the compound layout engine.
 * @returns Complete `.graph.json`-compatible {@link AvenloGraphDocument}.
 */
export function applyMemoryGraphLayout(
  prepared: PreparedMemoryGraphProjection,
  laidOut: readonly MemoryGraphLaidOutBox[],
): AvenloGraphDocument {
  const byId = new Map(laidOut.map(box => [box.id, box]))
  const nodes: AvenloGraphNodeRecord[] = prepared.nodes.map((node) => {
    const box = byId.get(node.id)
    if (box === undefined) return node
    return {
      ...node,
      x: Math.round(box.x),
      y: Math.round(box.y),
      ...(box.width === undefined ? {} : { width: Math.round(box.width) }),
      ...(box.height === undefined ? {} : { height: Math.round(box.height) }),
    }
  })
  return {
    format: 'avenlo-graph',
    version: 1,
    name: prepared.name,
    graphType: prepared.graphType,
    nodes,
    edges: prepared.edges,
  }
}

/**
 * Project plain memory snapshot DTOs into a compound `AvenloGraphDocument` laid out via
 * `layoutCompoundGraph`, keeping `@deepseek-ai/dsh-avenlo-graph` decoupled from `memory`.
 * @param entries - Plain typed memory entry snapshots with optional scene/topic, trust/freshness, and relations.
 * @param options - Optional diagram title, graph type, layout direction, truncation limits, and nesting toggles.
 * @returns Validated `.graph.json`-compatible document ready for disk save or canvas load.
 */
export function projectMemoriesToGraph(
  entries: readonly MemoryProjectionEntryDto[],
  options: ProjectMemoriesToGraphOptions = {},
): AvenloGraphDocument {
  const prepared = prepareMemoryGraphProjection(entries, options)
  if (prepared.nodes.length === 0) {
    return applyMemoryGraphLayout(prepared, [])
  }
  const laidOut = layoutCompoundGraph(
    {
      nodes: prepared.nodes.map((node) => {
        const box = defaultNodeBox({
          ...(node.width === undefined ? {} : { width: node.width }),
          ...(node.height === undefined ? {} : { height: node.height }),
          ...(node.kind === undefined ? {} : { kind: node.kind }),
          ...(node.shape === undefined ? {} : { shape: node.shape }),
          ...(node.collapsed === undefined ? {} : { collapsed: node.collapsed }),
        })
        return {
          id: node.id,
          x: node.x,
          y: node.y,
          width: box.width,
          height: box.height,
          ...(node.kind === undefined ? {} : { kind: node.kind }),
          ...(node.shape === undefined ? {} : { shape: node.shape }),
          ...(node.parentId === undefined ? {} : { parentId: node.parentId }),
          ...(node.collapsed === undefined ? {} : { collapsed: node.collapsed }),
        }
      }),
      edges: prepared.edges.map(edge => ({ id: edge.id, source: edge.source, target: edge.target })),
    },
    {
      direction: prepared.direction,
      graphType: prepared.graphType,
      ignoreGeometricContainment: true,
    },
  )
  return applyMemoryGraphLayout(prepared, laidOut)
}
