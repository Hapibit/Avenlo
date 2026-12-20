/**
 * Browser-safe compound hierarchy projection helpers for `MemoryGraphViewButton`.
 * Uses type-only imports from `@deepseek-ai/dsh-avenlo-graph/types` to satisfy client bundle purity.
 */
import type {
  AvenloGraphDocument,
  AvenloGraphEdgeRecord,
  AvenloGraphNodeRecord,
  FrameColor,
  GraphType,
  MemoryGraphLaidOutBox,
  MemoryProjectionEntryDto,
  NodeCertainty,
  ProjectMemoriesToGraphOptions,
} from '@deepseek-ai/dsh-avenlo-graph/types'
import { zh } from './locales.ts'

const PROJECTION_FRAME_COLORS: readonly FrameColor[] = ['gray', 'violet', 'amber', 'green', 'sky', 'rose']
const MEMORY_PROJECTION_DEFAULT_MAX_ENTRIES = 200
const MEMORY_PROJECTION_MAX_ENTRIES_CEILING = 500
const MEMORY_PROJECTION_DEFAULT_MAX_LABEL = 36
const MEMORY_PROJECTION_MAX_EXCERPT = 400
const MEMORY_PROJECTION_DEFAULT_SCENE = zh.memoryGraphDefaultScene
const MEMORY_PROJECTION_DEFAULT_NAME = zh.memoryGraphTitle

function clampBoundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(value)))
}

function normalizeLabelSegment(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const collapsed = raw.replaceAll(/\s+/gu, ' ').trim()
  return collapsed.length > 0 ? collapsed : undefined
}

function conciseMemoryNodeLabel(rawText: string, maxLen: number): string {
  const normalized = rawText.replaceAll(/\s+/gu, ' ').trim()
  if (normalized.length === 0) return zh.memoryGraphUntitledNode
  const firstBreak = normalized.search(/[。！？；;\n]|\.\s/u)
  const clause = firstBreak > 0 && firstBreak <= maxLen ? normalized.slice(0, firstBreak).trim() : normalized
  if (clause.length <= maxLen) return clause
  return `${clause.slice(0, maxLen - 1).trimEnd()}…`
}

function resolveMemoryTrustCertainty(trustTier: string, stale: boolean): NodeCertainty {
  const lower = trustTier.toLowerCase()
  if (stale || lower === 'stale' || lower === 'low' || lower === 'unverified') return 'uncertain'
  if (lower === 'verified' || lower === 'high') return 'verified'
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

/** Build compound scene/topic frame hierarchy from plain memory snapshot DTOs. */
export function prepareMemoryGraphProjection(
  entries: readonly MemoryProjectionEntryDto[],
  options: ProjectMemoriesToGraphOptions = {},
): {
  readonly name: string
  readonly graphType: GraphType
  readonly direction: 'LR' | 'TB' | 'auto'
  readonly nodes: readonly AvenloGraphNodeRecord[]
  readonly edges: readonly AvenloGraphEdgeRecord[]
} {
  const name = normalizeLabelSegment(options.name) ?? MEMORY_PROJECTION_DEFAULT_NAME
  const graphType = options.graphType ?? 'knowledge'
  const direction = options.direction ?? 'auto'
  const maxEntries = clampBoundedInt(options.maxEntries, MEMORY_PROJECTION_DEFAULT_MAX_ENTRIES, 1, MEMORY_PROJECTION_MAX_ENTRIES_CEILING)
  const maxLabelLength = clampBoundedInt(options.maxLabelLength, MEMORY_PROJECTION_DEFAULT_MAX_LABEL, 12, 120)
  const defaultScene = normalizeLabelSegment(options.defaultSceneLabel) ?? MEMORY_PROJECTION_DEFAULT_SCENE
  const nestTopics = options.nestTopics !== false

  const seenIds = new Set<string>()
  const deduped: Array<{
    readonly id: string
    readonly entry: MemoryProjectionEntryDto
    readonly scene: string
    readonly topic?: string | undefined
  }> = []
  for (const entry of entries) {
    const cleanId = normalizeLabelSegment(entry.id)
    if (cleanId === undefined || seenIds.has(cleanId)) continue
    seenIds.add(cleanId)
    deduped.push({
      id: cleanId,
      entry,
      scene: normalizeLabelSegment(entry.scene) ?? defaultScene,
      topic: normalizeLabelSegment(entry.topic),
    })
    if (deduped.length >= maxEntries) break
  }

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
    const sceneColor = PROJECTION_FRAME_COLORS[sceneSeq % PROJECTION_FRAME_COLORS.length] ?? 'gray'
    const distinctTopics = [...topicSet]
    const shouldNestTopics = nestTopics && distinctTopics.length >= 2
    const frameLabel = !shouldNestTopics && distinctTopics.length === 1 && distinctTopics[0] !== sceneName
      ? `${sceneName} · ${distinctTopics[0]}`
      : sceneName
    nodes.push({ id: frameId, label: frameLabel, x: 0, y: 0, kind: 'frame', color: sceneColor })
    sceneFrameIdByName.set(sceneName, frameId)

    if (shouldNestTopics) {
      for (const topicName of distinctTopics) {
        const topicId = allocateDisjointId('topic', topicSeq, usedIds)
        const topicColor = PROJECTION_FRAME_COLORS[(sceneSeq + topicSeq + 1) % PROJECTION_FRAME_COLORS.length] ?? 'sky'
        nodes.push({ id: topicId, label: topicName, x: 0, y: 0, parentId: frameId, kind: 'frame', color: topicColor })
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
    const excerpt = entry.text.replaceAll(/\s+/gu, ' ').trim().slice(0, MEMORY_PROJECTION_MAX_EXCERPT)
    const statusBadge = stale ? `stale · ${trustTier}` : trustTier
    const tagsSuffix = cleanTags.length > 0 ? ` · ${cleanTags.map(tag => `#${tag}`).join(' ')}` : ''
    const description = excerpt.length > 0 ? `[${statusBadge}${tagsSuffix}]\n${excerpt}` : `[${statusBadge}${tagsSuffix}]`
    const sourceLabel = normalizeLabelSegment(entry.sourceLabel)
    const finiteUpdatedAt = typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : undefined

    nodes.push({
      id,
      label: conciseMemoryNodeLabel(entry.text, maxLabelLength),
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
      const dedupKey = `${id}\u0000${target}\u0000${label ?? ''}`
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

/** Merge computed layout coordinates and frame dimensions back onto prepared projection nodes. */
export function applyMemoryGraphLayout(
  prepared: ReturnType<typeof prepareMemoryGraphProjection>,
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
