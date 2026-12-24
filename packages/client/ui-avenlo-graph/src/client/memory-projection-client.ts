/**
 * Browser-safe compound hierarchy projection adapter for `MemoryGraphViewButton`.
 * Delegates directly to `@deepseek-ai/dsh-avenlo-graph/memory-projection` (`INLINE_SAFE`)
 * so host and client share one canonical projection implementation with zero code duplication.
 */
import {
  applyMemoryGraphLayout,
  prepareMemoryGraphProjection as prepareSharedMemoryGraphProjection,
  resolveMemoryTrustCertainty,
} from '@deepseek-ai/dsh-avenlo-graph/memory-projection'
import type {
  AvenloGraphEdgeRecord,
  AvenloGraphNodeRecord,
  GraphType,
  MemoryProjectionEntryDto,
  ProjectMemoriesToGraphOptions,
} from '@deepseek-ai/dsh-avenlo-graph/types'
import { zh } from './locales.ts'

export { applyMemoryGraphLayout, resolveMemoryTrustCertainty }

/**
 * Build compound scene/topic frame hierarchy from plain memory snapshot DTOs using client locale defaults.
 * @param entries - Plain memory snapshot DTOs to project.
 * @param options - Optional title, graph type, layout direction, truncation limits, and nesting toggles.
 * @returns Prepared compound hierarchy ready for layout.
 */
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
  return prepareSharedMemoryGraphProjection(entries, {
    ...options,
    name: options.name ?? zh.memoryGraphTitle,
    defaultSceneLabel: options.defaultSceneLabel ?? zh.memoryGraphDefaultScene,
    untitledNodeLabel: options.untitledNodeLabel ?? zh.memoryGraphUntitledNode,
  })
}
