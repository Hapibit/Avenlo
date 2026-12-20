/**
 * Zero-dependency memory-to-graph visual projection emitting valid `.graph.json` documents
 * with compound scene/topic frames, freshness/trust visual metadata, and deterministic layout.
 */
import { defaultNodeBox, layoutCompoundGraph } from './compound-layout.ts'
import {
  applyMemoryGraphLayout,
  prepareMemoryGraphProjection,
  type AvenloGraphDocument,
  type AvenloGraphEdgeRecord,
  type AvenloGraphNodeRecord,
  type MemoryGraphNodeMeta,
  type MemoryProjectionEntryDto,
  type MemoryProjectionRelationDto,
  type MemoryTrustTier,
  type ProjectMemoriesToGraphOptions,
} from './selection-types.ts'

export type {
  AvenloGraphDocument,
  AvenloGraphEdgeRecord,
  AvenloGraphNodeRecord,
  MemoryGraphNodeMeta,
  MemoryProjectionEntryDto,
  MemoryProjectionRelationDto,
  MemoryTrustTier,
  ProjectMemoriesToGraphOptions,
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
