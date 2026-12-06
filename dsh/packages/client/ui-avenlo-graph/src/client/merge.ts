/** Node- and edge-level three-way merge for concurrent user and AI graph edits. */
import type { GraphEdgeRecord, GraphFile, GraphNodeRecord } from './graph.ts'

/** Reason a graph element could not be merged automatically. */
export type GraphMergeConflictReason =
  | 'both-modified'
  | 'delete-modify'
  | 'add-collision'
  | 'dangling-edge'

/** One semantic conflict detected during {@link mergeGraphThreeWay}. */
export interface GraphMergeConflict {
  readonly entity: 'graph' | 'node' | 'edge'
  readonly id: string
  readonly label: string
  readonly reason: GraphMergeConflictReason
  readonly fields?: readonly string[]
}

/** Outcome of {@link mergeGraphThreeWay}. */
export interface GraphMergeResult {
  /** `true` when `conflicts` is empty and `merged` can be applied automatically. */
  readonly ok: boolean
  /** Automatically merged graph when `ok` is `true`, or best-effort local-preserving candidate otherwise. */
  readonly merged: GraphFile
  /** Empty when `ok` is `true`; otherwise every conflicting entity. */
  readonly conflicts: readonly GraphMergeConflict[]
  /** `true` when `merged` differs from `local`. */
  readonly changedByIncoming: boolean
}

const NODE_SEMANTIC_FIELDS = [
  'label',
  'description',
  'parentId',
  'kind',
  'shape',
  'attributes',
  'methods',
  'participants',
  'messages',
  'color',
  'carry',
  'collapsed',
  'content',
  'href',
  'fileName',
  'mime',
  'sources',
  'certainty',
  'childGraph',
  'practiceTarget',
] as const satisfies readonly (keyof GraphNodeRecord)[]

const EDGE_SEMANTIC_FIELDS = [
  'source',
  'target',
  'label',
  'edgeKind',
] as const satisfies readonly (keyof GraphEdgeRecord)[]

function canonicalJson(value: unknown): string {
  if (value === undefined) return '__undefined__'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`
}

/**
 * Deterministic deep equality for JSON-serializable graph records and fields.
 * @param left - First value.
 * @param right - Second value.
 * @returns `true` when both values carry identical JSON content.
 */
export function stableGraphEqual(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right)
}

function mergeExtraMap(
  baseExtra: Readonly<Record<string, unknown>> | undefined,
  localExtra: Readonly<Record<string, unknown>> | undefined,
  incomingExtra: Readonly<Record<string, unknown>> | undefined,
): { extra: Record<string, unknown> | undefined; conflictingFields: string[] } {
  const keys = new Set<string>([
    ...Object.keys(baseExtra ?? {}),
    ...Object.keys(localExtra ?? {}),
    ...Object.keys(incomingExtra ?? {}),
  ])
  const merged = Object.create(null) as Record<string, unknown>
  const conflictingFields: string[] = []
  let hasAny = false

  for (const key of keys) {
    const baseVal = baseExtra !== undefined && Object.prototype.hasOwnProperty.call(baseExtra, key) ? baseExtra[key] : undefined
    const localVal = localExtra !== undefined && Object.prototype.hasOwnProperty.call(localExtra, key) ? localExtra[key] : undefined
    const incomingVal = incomingExtra !== undefined && Object.prototype.hasOwnProperty.call(incomingExtra, key)
      ? incomingExtra[key]
      : undefined

    let chosen: unknown
    if (stableGraphEqual(localVal, incomingVal)) {
      chosen = localVal
    } else if (stableGraphEqual(localVal, baseVal)) {
      chosen = incomingVal
    } else if (stableGraphEqual(incomingVal, baseVal)) {
      chosen = localVal
    } else {
      conflictingFields.push(`extra.${key}`)
      chosen = localVal
    }
    if (chosen !== undefined) {
      merged[key] = chosen
      hasAny = true
    }
  }

  return { extra: hasAny ? merged : undefined, conflictingFields }
}

function mergeCoordinate(baseVal: number, localVal: number, incomingVal: number): number {
  // User canvas coordinates win whenever the user moved the node; otherwise adopt incoming coordinates.
  if (localVal !== baseVal) return localVal
  return incomingVal
}

function mergeOptionalDimension(
  baseVal: number | undefined,
  localVal: number | undefined,
  incomingVal: number | undefined,
): number | undefined {
  if (localVal !== baseVal) return localVal
  return incomingVal
}

function mergeNodeRecords(
  baseNode: GraphNodeRecord,
  localNode: GraphNodeRecord,
  incomingNode: GraphNodeRecord,
): { node: GraphNodeRecord; conflict?: GraphMergeConflict } {
  const conflictingFields: string[] = []
  const mergedSemantics: Record<string, unknown> = {}

  for (const field of NODE_SEMANTIC_FIELDS) {
    const baseVal = baseNode[field]
    const localVal = localNode[field]
    const incomingVal = incomingNode[field]
    if (stableGraphEqual(localVal, incomingVal)) {
      if (localVal !== undefined) mergedSemantics[field] = localVal
    } else if (stableGraphEqual(localVal, baseVal)) {
      if (incomingVal !== undefined) mergedSemantics[field] = incomingVal
    } else if (stableGraphEqual(incomingVal, baseVal)) {
      if (localVal !== undefined) mergedSemantics[field] = localVal
    } else {
      conflictingFields.push(field)
      if (localVal !== undefined) mergedSemantics[field] = localVal
    }
  }

  const extraMerged = mergeExtraMap(baseNode.extra, localNode.extra, incomingNode.extra)
  conflictingFields.push(...extraMerged.conflictingFields)

  const width = mergeOptionalDimension(baseNode.width, localNode.width, incomingNode.width)
  const height = mergeOptionalDimension(baseNode.height, localNode.height, incomingNode.height)

  const node: GraphNodeRecord = {
    ...(mergedSemantics as Partial<GraphNodeRecord>),
    id: localNode.id,
    label: typeof mergedSemantics.label === 'string' ? mergedSemantics.label : localNode.label,
    x: mergeCoordinate(baseNode.x, localNode.x, incomingNode.x),
    y: mergeCoordinate(baseNode.y, localNode.y, incomingNode.y),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    ...(extraMerged.extra === undefined ? {} : { extra: extraMerged.extra }),
  }

  if (conflictingFields.length > 0) {
    return {
      node,
      conflict: {
        entity: 'node',
        id: localNode.id,
        label: localNode.label,
        reason: 'both-modified',
        fields: conflictingFields,
      },
    }
  }
  return { node }
}

function mergeEdgeRecords(
  baseEdge: GraphEdgeRecord,
  localEdge: GraphEdgeRecord,
  incomingEdge: GraphEdgeRecord,
): { edge: GraphEdgeRecord; conflict?: GraphMergeConflict } {
  const conflictingFields: string[] = []
  const mergedSemantics: Record<string, unknown> = {}

  for (const field of EDGE_SEMANTIC_FIELDS) {
    const baseVal = baseEdge[field]
    const localVal = localEdge[field]
    const incomingVal = incomingEdge[field]
    if (stableGraphEqual(localVal, incomingVal)) {
      if (localVal !== undefined) mergedSemantics[field] = localVal
    } else if (stableGraphEqual(localVal, baseVal)) {
      if (incomingVal !== undefined) mergedSemantics[field] = incomingVal
    } else if (stableGraphEqual(incomingVal, baseVal)) {
      if (localVal !== undefined) mergedSemantics[field] = localVal
    } else {
      conflictingFields.push(field)
      if (localVal !== undefined) mergedSemantics[field] = localVal
    }
  }

  const extraMerged = mergeExtraMap(baseEdge.extra, localEdge.extra, incomingEdge.extra)
  conflictingFields.push(...extraMerged.conflictingFields)

  const edge: GraphEdgeRecord = {
    ...(mergedSemantics as Partial<GraphEdgeRecord>),
    id: localEdge.id,
    source: typeof mergedSemantics.source === 'string' ? mergedSemantics.source : localEdge.source,
    target: typeof mergedSemantics.target === 'string' ? mergedSemantics.target : localEdge.target,
    ...(extraMerged.extra === undefined ? {} : { extra: extraMerged.extra }),
  }

  if (conflictingFields.length > 0) {
    return {
      edge,
      conflict: {
        entity: 'edge',
        id: localEdge.id,
        label: localEdge.label ?? `${localEdge.source} -> ${localEdge.target}`,
        reason: 'both-modified',
        fields: conflictingFields,
      },
    }
  }
  return { edge }
}

function orderedUniqueIds<T extends { readonly id: string }>(
  localItems: readonly T[],
  incomingItems: readonly T[],
  baseItems: readonly T[],
): string[] {
  const ordered: string[] = []
  const seen = new Set<string>()
  for (const list of [localItems, incomingItems, baseItems]) {
    for (const item of list) {
      if (!seen.has(item.id)) {
        seen.add(item.id)
        ordered.push(item.id)
      }
    }
  }
  return ordered
}

/**
 * Perform a node- and edge-level three-way merge using `base` as the common ancestor.
 * Non-conflicting edits (different nodes/edges, or user coordinate moves paired with AI
 * semantic updates on `label`/`description`/`sources`/`certainty`) merge automatically;
 * conflicting edits on the same semantic field or delete-vs-modify collisions are reported
 * in `conflicts` with `ok: false`.
 * @param base - Last synchronized graph baseline.
 * @param local - Current user canvas graph.
 * @param incoming - Newly written AI or external graph.
 * @returns Merge outcome with merged document and any semantic conflicts.
 */
export function mergeGraphThreeWay(
  base: GraphFile,
  local: GraphFile,
  incoming: GraphFile,
): GraphMergeResult {
  const conflicts: GraphMergeConflict[] = []

  // Top-level scalar metadata (`name`, `graphType`, `parentGraph`) and `extra`
  const topConflictingFields: string[] = []
  let mergedName = local.name
  if (!stableGraphEqual(local.name, incoming.name)) {
    if (stableGraphEqual(local.name, base.name)) mergedName = incoming.name
    else if (!stableGraphEqual(incoming.name, base.name)) topConflictingFields.push('name')
  }

  let mergedGraphType = local.graphType
  if (!stableGraphEqual(local.graphType, incoming.graphType)) {
    if (stableGraphEqual(local.graphType, base.graphType)) mergedGraphType = incoming.graphType
    else if (!stableGraphEqual(incoming.graphType, base.graphType)) topConflictingFields.push('graphType')
  }

  let mergedParentGraph = local.parentGraph
  if (!stableGraphEqual(local.parentGraph, incoming.parentGraph)) {
    if (stableGraphEqual(local.parentGraph, base.parentGraph)) mergedParentGraph = incoming.parentGraph
    else if (!stableGraphEqual(incoming.parentGraph, base.parentGraph)) topConflictingFields.push('parentGraph')
  }

  let mergedParentNodeId = local.parentNodeId
  if (!stableGraphEqual(local.parentNodeId, incoming.parentNodeId)) {
    if (stableGraphEqual(local.parentNodeId, base.parentNodeId)) mergedParentNodeId = incoming.parentNodeId
    else if (!stableGraphEqual(incoming.parentNodeId, base.parentNodeId)) topConflictingFields.push('parentNodeId')
  }

  const topExtra = mergeExtraMap(base.extra, local.extra, incoming.extra)
  topConflictingFields.push(...topExtra.conflictingFields)
  if (topConflictingFields.length > 0) {
    conflicts.push({
      entity: 'graph',
      id: 'graph',
      label: local.name ?? incoming.name ?? 'graph',
      reason: 'both-modified',
      fields: topConflictingFields,
    })
  }

  // Node-level merge
  const baseNodes = new Map(base.nodes.map(node => [node.id, node]))
  const localNodes = new Map(local.nodes.map(node => [node.id, node]))
  const incomingNodes = new Map(incoming.nodes.map(node => [node.id, node]))
  const mergedNodes: GraphNodeRecord[] = []

  for (const id of orderedUniqueIds(local.nodes, incoming.nodes, base.nodes)) {
    const baseNode = baseNodes.get(id)
    const localNode = localNodes.get(id)
    const incomingNode = incomingNodes.get(id)

    if (baseNode !== undefined) {
      if (localNode !== undefined && incomingNode !== undefined) {
        const result = mergeNodeRecords(baseNode, localNode, incomingNode)
        mergedNodes.push(result.node)
        if (result.conflict !== undefined) conflicts.push(result.conflict)
      } else if (localNode === undefined && incomingNode !== undefined) {
        // Deleted locally: clean deletion unless incoming modified the node.
        if (!stableGraphEqual(incomingNode, baseNode)) {
          conflicts.push({
            entity: 'node',
            id,
            label: incomingNode.label,
            reason: 'delete-modify',
          })
          mergedNodes.push(incomingNode)
        }
      } else if (localNode !== undefined && incomingNode === undefined) {
        // Deleted in incoming: clean deletion unless user modified or moved the node.
        if (!stableGraphEqual(localNode, baseNode)) {
          conflicts.push({
            entity: 'node',
            id,
            label: localNode.label,
            reason: 'delete-modify',
          })
          mergedNodes.push(localNode)
        }
      }
    } else if (localNode !== undefined && incomingNode === undefined) {
      mergedNodes.push(localNode)
    } else if (localNode === undefined && incomingNode !== undefined) {
      mergedNodes.push(incomingNode)
    } else if (localNode !== undefined && incomingNode !== undefined) {
      if (stableGraphEqual(localNode, incomingNode)) {
        mergedNodes.push(localNode)
      } else {
        conflicts.push({
          entity: 'node',
          id,
          label: localNode.label,
          reason: 'add-collision',
        })
        mergedNodes.push(localNode)
      }
    }
  }

  const mergedNodeIds = new Set(mergedNodes.map(node => node.id))
  for (let i = 0; i < mergedNodes.length; i += 1) {
    const candidate = mergedNodes[i]
    if (candidate?.parentId !== undefined && !mergedNodeIds.has(candidate.parentId)) {
      const { parentId: _dangling, ...withoutParent } = candidate
      mergedNodes[i] = withoutParent
    }
  }

  // Edge-level merge
  const baseEdges = new Map(base.edges.map(edge => [edge.id, edge]))
  const localEdges = new Map(local.edges.map(edge => [edge.id, edge]))
  const incomingEdges = new Map(incoming.edges.map(edge => [edge.id, edge]))
  const mergedEdges: GraphEdgeRecord[] = []

  const admitMergedEdge = (edge: GraphEdgeRecord): void => {
    if (!mergedNodeIds.has(edge.source) || !mergedNodeIds.has(edge.target)) {
      conflicts.push({
        entity: 'edge',
        id: edge.id,
        label: edge.label ?? `${edge.source} -> ${edge.target}`,
        reason: 'dangling-edge',
      })
      return
    }
    mergedEdges.push(edge)
  }

  for (const id of orderedUniqueIds(local.edges, incoming.edges, base.edges)) {
    const baseEdge = baseEdges.get(id)
    const localEdge = localEdges.get(id)
    const incomingEdge = incomingEdges.get(id)

    if (baseEdge !== undefined) {
      if (localEdge !== undefined && incomingEdge !== undefined) {
        const result = mergeEdgeRecords(baseEdge, localEdge, incomingEdge)
        admitMergedEdge(result.edge)
        if (result.conflict !== undefined) conflicts.push(result.conflict)
      } else if (localEdge === undefined && incomingEdge !== undefined) {
        if (!stableGraphEqual(incomingEdge, baseEdge)) {
          conflicts.push({
            entity: 'edge',
            id,
            label: incomingEdge.label ?? `${incomingEdge.source} -> ${incomingEdge.target}`,
            reason: 'delete-modify',
          })
        }
      } else if (localEdge !== undefined && incomingEdge === undefined) {
        if (!stableGraphEqual(localEdge, baseEdge)) {
          conflicts.push({
            entity: 'edge',
            id,
            label: localEdge.label ?? `${localEdge.source} -> ${localEdge.target}`,
            reason: 'delete-modify',
          })
          admitMergedEdge(localEdge)
        }
      }
    } else if (localEdge !== undefined && incomingEdge === undefined) {
      admitMergedEdge(localEdge)
    } else if (localEdge === undefined && incomingEdge !== undefined) {
      admitMergedEdge(incomingEdge)
    } else if (localEdge !== undefined && incomingEdge !== undefined) {
      if (stableGraphEqual(localEdge, incomingEdge)) {
        admitMergedEdge(localEdge)
      } else {
        conflicts.push({
          entity: 'edge',
          id,
          label: localEdge.label ?? `${localEdge.source} -> ${localEdge.target}`,
          reason: 'add-collision',
        })
        admitMergedEdge(localEdge)
      }
    }
  }

  const merged: GraphFile = {
    format: 'avenlo-graph',
    version: 1,
    ...(mergedName === undefined ? {} : { name: mergedName }),
    ...(mergedGraphType === undefined ? {} : { graphType: mergedGraphType }),
    ...(mergedParentGraph === undefined ? {} : { parentGraph: mergedParentGraph }),
    ...(mergedParentNodeId === undefined ? {} : { parentNodeId: mergedParentNodeId }),
    nodes: mergedNodes,
    edges: mergedEdges,
    ...(topExtra.extra === undefined ? {} : { extra: topExtra.extra }),
  }

  return {
    ok: conflicts.length === 0,
    merged,
    conflicts,
    changedByIncoming: !stableGraphEqual(merged, local),
  }
}
