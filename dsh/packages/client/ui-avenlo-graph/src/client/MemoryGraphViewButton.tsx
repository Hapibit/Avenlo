/**
 * UI helper & button rendering memory snapshot DTOs directly onto the Avenlo Graph canvas
 * via compound scene/topic layout and undoable `GraphSessionStore.replaceWithGraph`.
 */
import type {
  AvenloGraphDocument,
  MemoryProjectionEntryDto,
  ProjectMemoriesToGraphOptions,
} from '@deepseek-ai/dsh-avenlo-graph/types'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useCallback } from 'react'
import type * as React from 'react'
import type { GraphFile } from './graph.ts'
import { zh, type GraphKey } from './locales.ts'
import {
  dispatchMemoryGraphProjection,
  resolveMemoryGraphInput,
} from './memory-graph-queue.ts'
import type { GraphSessionStore } from './session-store.ts'

export {
  applyMemorySnapshotToStore,
  buildMemoryGraphDocument,
  dispatchMemoryGraphProjection,
  MEMORY_GRAPH_PROJECT_EVENT,
  readMemoryGraphProjectEvent,
  resolveMemoryGraphInput,
  toClientGraphFile,
  type MemoryGraphProjectEventDetail,
} from './memory-graph-queue.ts'

/** Props accepted by {@link MemoryGraphViewButton}. */
export interface MemoryGraphViewButtonProps {
  readonly entries?: readonly MemoryProjectionEntryDto[] | undefined
  readonly document?: AvenloGraphDocument | GraphFile | undefined
  readonly options?: ProjectMemoriesToGraphOptions | undefined
  readonly store?: Pick<GraphSessionStore, 'replaceWithGraph'> | undefined
  readonly t?: ((key: GraphKey) => string) | undefined
  readonly disabled?: boolean | undefined
  readonly openGraphTab?: boolean | undefined
  readonly onProjected?: ((graph: GraphFile) => void) | undefined
}

/** Button loading a memory snapshot directly into the active Graph workbench without disturbing `.graph.json` flows. */
export function MemoryGraphViewButton({
  entries,
  document: prebuiltDocument,
  options,
  store,
  t,
  disabled = false,
  openGraphTab = true,
  onProjected,
}: MemoryGraphViewButtonProps): React.JSX.Element {
  const hasContent = (prebuiltDocument?.nodes.length ?? entries?.length ?? 0) > 0
  const label = t !== undefined ? t('memoryGraphButton') : zh.memoryGraphButton
  const emptyTitle = t !== undefined ? t('memoryGraphEmpty') : zh.memoryGraphEmpty

  const handleClick = useCallback((): void => {
    if (disabled || !hasContent) return
    const graph = resolveMemoryGraphInput({ document: prebuiltDocument, entries, options })
    if (store !== undefined) {
      store.replaceWithGraph(graph, graph.name ?? options?.name ?? zh.memoryGraphTitle, {
        key: 'memoryGraphLoaded',
      })
    } else {
      dispatchMemoryGraphProjection(graph, { ...options, openGraphTab })
    }
    onProjected?.(graph)
  }, [disabled, entries, hasContent, onProjected, openGraphTab, options, prebuiltDocument, store])

  return (
    <Button
      size="sm"
      variant="outline"
      disabled={disabled || !hasContent}
      title={!hasContent ? emptyTitle : label}
      aria-label={label}
      data-memory-graph-view-button=""
      onClick={handleClick}
    >
      {label}
    </Button>
  )
}
