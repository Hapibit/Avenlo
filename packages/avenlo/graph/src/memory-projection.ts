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
  GraphSourceRef,
  MemoryGraphLaidOutBox,
  MemoryGraphNodeMeta,
  MemoryProjectionEntryDto,
  MemoryProjectionRelationDto,
  MemoryProjectionSourceRef,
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
  MemoryProjectionSourceRef,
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
const MEMORY_PROJECTION_MAX_SOURCE_PATH = 320
const FSRS6_DEFAULT_DECAY = 0.1542
const FSRS_DEFAULT_TARGET_RETENTION = 0.85
const MS_PER_DAY = 86_400_000
const WINDOWS_DEVICE_PREFIX_RE = /^(?:[\\/]{2}[?.][\\/]|[\\/]{1,2}[?]{2}[\\/]|[\\/][?][\\/])/u
const ASCII_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u

function clampBoundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(value)))
}

function normalizeLabelSegment(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const collapsed = raw.replaceAll(/\s+/gu, ' ').trim()
  return collapsed.length > 0 ? collapsed : undefined
}

function clampBoundedNumber(value: number | undefined, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  if (value <= min) return min
  if (value >= max) return max
  return value
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xDC00 && next <= 0xDFFF)) return true
      i += 1
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      return true
    }
  }
  return false
}

function isSafeRelativeKbPath(path: string): boolean {
  if (path.length === 0 || ASCII_CONTROL_CHAR_RE.test(path) || hasLoneSurrogate(path)) return false
  const trimmed = path.trim()
  if (trimmed === '' || WINDOWS_DEVICE_PREFIX_RE.test(trimmed)) return false
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return false
  if (/^[a-zA-Z]:/.test(trimmed) || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return false
  return trimmed.split(/[\\/]+/).every(segment => segment !== '..')
}

function sanitizePositiveSafeInt(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : undefined
}

function sanitizeProjectionSourceRef(raw: MemoryProjectionSourceRef | undefined): MemoryProjectionSourceRef | undefined {
  if (raw === undefined) return undefined
  const libraryIdRaw = normalizeLabelSegment(raw.libraryId)
  const libraryId = libraryIdRaw === undefined ? undefined : sliceUtf16Safe(libraryIdRaw, 96)
  const rawPath = typeof raw.path === 'string' ? raw.path : undefined
  const path = rawPath !== undefined
    && rawPath.length <= MEMORY_PROJECTION_MAX_SOURCE_PATH
    && isSafeRelativeKbPath(rawPath)
    ? normalizeLabelSegment(rawPath)
    : undefined
  const safePath = path !== undefined && isSafeRelativeKbPath(path) ? path : undefined
  const titleRaw = normalizeLabelSegment(raw.title)
  const title = titleRaw === undefined ? undefined : sliceUtf16Safe(titleRaw, 140)
  const page = sanitizePositiveSafeInt(raw.page)
  const startLine = sanitizePositiveSafeInt(raw.startLine)
  const shaRaw = normalizeLabelSegment(raw.expectedSha256)
  const expectedSha256 = shaRaw !== undefined && /^[0-9a-f]{16,64}$/iu.test(shaRaw) ? shaRaw.toLowerCase() : undefined
  if (
    libraryId === undefined && safePath === undefined && title === undefined
    && page === undefined && startLine === undefined && expectedSha256 === undefined
  ) {
    return undefined
  }
  return {
    ...(libraryId === undefined ? {} : { libraryId }),
    ...(safePath === undefined ? {} : { path: safePath }),
    ...(title === undefined ? {} : { title }),
    ...(page === undefined ? {} : { page }),
    ...(startLine === undefined ? {} : { startLine }),
    ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
  }
}

/**
 * Compute FSRS-6 power-law retrievability `R(t, S)` in `[0, 1]`, guarding non-finite `stabilityDays`
 * and timestamps so browser-isomorphic graph projections never emit `NaN`.
 * @param state - Minimal FSRS state carrying `stabilityDays` and ISO `lastReviewedAt`.
 * @param nowMs - Evaluation timestamp in Unix milliseconds (defaults to `Date.now()`).
 * @param decayExponent - FSRS-6 decay exponent `w20` (defaults to `0.1542`).
 * @returns Retrievability clamped to `[0, 1]`, or `0.5` when `lastReviewedAt` or `stabilityDays` is non-finite.
 */
export function computeProjectionFsrsRetrievability(
  state: { readonly stabilityDays: number; readonly lastReviewedAt: string },
  nowMs: number = Date.now(),
  decayExponent: number = FSRS6_DEFAULT_DECAY,
): number {
  const lastMs = Date.parse(state.lastReviewedAt)
  if (!Number.isFinite(lastMs) || !Number.isFinite(state.stabilityDays)) return 0.5
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now()
  const elapsedDays = Math.max(0, (safeNowMs - lastMs) / MS_PER_DAY)
  const stability = Math.max(0.1, state.stabilityDays)
  const decay = Number.isFinite(decayExponent) ? Math.max(0.05, decayExponent) : FSRS6_DEFAULT_DECAY
  const factor = Math.pow(0.9, -1 / decay) - 1
  return Math.min(1, Math.max(0, Math.pow(1 + factor * (elapsedDays / stability), -decay)))
}

/**
 * Compute FSRS-6 review urgency aligned with host memory (`(1 - R) + max(0, targetRetention - R) * 1.5`)
 * clamped to `[0, 2]`.
 * @param retrievability - FSRS-6 retrievability in `[0, 1]`.
 * @param targetRetention - Target retention threshold (defaults to `0.85`).
 * @returns Review urgency clamped to `[0, 2]`, or `0` when `retrievability` is non-finite.
 */
export function computeProjectionFsrsUrgency(
  retrievability: number,
  targetRetention: number = FSRS_DEFAULT_TARGET_RETENTION,
): number {
  if (!Number.isFinite(retrievability)) return 0
  const r = Math.min(1, Math.max(0, retrievability))
  const safeTarget = Number.isFinite(targetRetention)
    ? Math.min(0.99, Math.max(0.5, targetRetention))
    : FSRS_DEFAULT_TARGET_RETENTION
  const deficit = Math.max(0, safeTarget - r)
  return Math.min(2, Math.max(0, (1 - r) + deficit * 1.5))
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
    const domain = normalizeLabelSegment(entry.domain)
    const mastery = normalizeLabelSegment(entry.mastery)
    const fsrsRetrievability = clampBoundedNumber(entry.fsrsRetrievability, 0, 1)
    const fsrsUrgency = clampBoundedNumber(entry.fsrsUrgency, 0, 2)
    const nextReviewAt = normalizeLabelSegment(entry.nextReviewAt)
    const errorTag = normalizeLabelSegment(entry.errorTag)
    const sourceRef = sanitizeProjectionSourceRef(entry.sourceRef)
    const sources: GraphSourceRef[] = []
    if (sourceLabel !== undefined) {
      sources.push({ kind: 'session', label: sourceLabel })
    }
    if (sourceRef?.path !== undefined) {
      sources.push({
        kind: 'kb',
        label: sourceRef.title ?? sourceRef.path,
        path: sourceRef.path,
        ...(sourceRef.libraryId === undefined ? {} : { libraryId: sourceRef.libraryId }),
        ...(sourceRef.page === undefined ? {} : { page: sourceRef.page }),
        ...(sourceRef.startLine === undefined ? {} : { startLine: sourceRef.startLine }),
        ...(sourceRef.expectedSha256 === undefined ? {} : { expectedSha256: sourceRef.expectedSha256 }),
      })
    }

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
      ...(sources.length > 0 ? { sources } : {}),
      memoryMeta: {
        memoryId: id,
        scene,
        ...(topic === undefined ? {} : { topic }),
        ...(cleanTags.length > 0 ? { tags: cleanTags } : {}),
        trustTier,
        freshness: stale ? 'stale' : 'fresh',
        stale,
        ...(finiteUpdatedAt === undefined ? {} : { updatedAt: finiteUpdatedAt }),
        ...(domain === undefined ? {} : { domain }),
        ...(mastery === undefined ? {} : { mastery }),
        ...(fsrsRetrievability === undefined ? {} : { fsrsRetrievability }),
        ...(fsrsUrgency === undefined ? {} : { fsrsUrgency }),
        ...(nextReviewAt === undefined ? {} : { nextReviewAt }),
        ...(errorTag === undefined ? {} : { errorTag }),
        ...(sourceRef === undefined ? {} : { sourceRef }),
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
