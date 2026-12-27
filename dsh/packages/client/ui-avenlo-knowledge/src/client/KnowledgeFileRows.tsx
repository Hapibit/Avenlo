/** Threshold-gated virtualized file rows for indexed and OCR-pending knowledge lists. */
import { memo, useCallback, useRef } from 'react'
import type { KnowledgeFileDiagnostic, KnowledgeIndexedFile } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { useAvenloVirtualizer } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import css from './KnowledgeEntry.module.css'

/** Props for {@link KnowledgeFileRows}. */
export type KnowledgeFileRowsProps =
  | {
    readonly kind: 'indexed'
    readonly files: readonly KnowledgeIndexedFile[]
    readonly formatChunks: (count: number) => string
    readonly listClassName?: string | undefined
    readonly itemClassName?: string | undefined
    readonly threshold?: number | undefined
  }
  | {
    readonly kind: 'diagnostic'
    readonly files: readonly KnowledgeFileDiagnostic[]
    readonly listClassName?: string | undefined
    readonly itemClassName?: string | undefined
    readonly threshold?: number | undefined
  }

const DEFAULT_THRESHOLD = 30
const ESTIMATED_ROW_HEIGHT = 28
const DEFAULT_OVERSCAN = 8
const VIEWPORT_HEIGHT = 240

function joinClasses(...names: readonly (string | undefined)[]): string | undefined {
  const joined = names.filter((name): name is string => name !== undefined && name.length > 0).join(' ')
  return joined.length > 0 ? joined : undefined
}

function renderRowContent(props: KnowledgeFileRowsProps, index: number): {
  readonly key: string
  readonly path: string
  readonly separator: ' · ' | ' — '
  readonly detail: string
} | null {
  if (props.kind === 'indexed') {
    const file = props.files[index]
    if (file === undefined) return null
    return {
      key: `${file.libraryId ?? ''}:${file.path}`,
      path: file.path,
      separator: ' · ',
      detail: props.formatChunks(file.chunkCount),
    }
  }
  const item = props.files[index]
  if (item === undefined) return null
  return {
    key: `${String(index)}:${item.path}`,
    path: item.path,
    separator: ' — ',
    detail: item.diagnostic,
  }
}

/**
 * Render indexed or diagnostic knowledge file rows as a flat `<ul>` up to `threshold` items,
 * switching to a bounded 240px virtualized scroll viewport above `threshold`.
 * @param props - File list discriminator, items, optional formatting/classes, and threshold.
 * @returns Semantic flat list or windowed virtualized list.
 */
export const KnowledgeFileRows = memo(function KnowledgeFileRows(props: KnowledgeFileRowsProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const getScrollElement = useCallback(() => scrollRef.current, [])
  const estimateSize = useCallback(() => ESTIMATED_ROW_HEIGHT, [])
  const virtualizer = useAvenloVirtualizer({
    count: props.files.length,
    getScrollElement,
    estimateSize,
    threshold: props.threshold ?? DEFAULT_THRESHOLD,
    overscan: DEFAULT_OVERSCAN,
    initialViewportHeight: VIEWPORT_HEIGHT,
  })

  if (!virtualizer.enabled) {
    return (
      <ul className={props.listClassName} data-virtualized="false">
        {props.files.map((_file, index) => {
          const row = renderRowContent(props, index)
          if (row === null) return null
          return (
            <li key={row.key} className={props.itemClassName}>
              <code>{row.path}</code>{row.separator}{row.detail}
            </li>
          )
        })}
      </ul>
    )
  }

  return (
    <div ref={scrollRef} className={css.virtualScroll} data-virtualized="true">
      <ul
        className={joinClasses(props.listClassName, css.virtualList)}
        style={{ height: `${String(virtualizer.totalSize)}px` }}
      >
        {virtualizer.virtualItems.map((virtualItem) => {
          const row = renderRowContent(props, virtualItem.index)
          if (row === null) return null
          return (
            <li
              key={row.key}
              data-index={virtualItem.index}
              ref={virtualizer.measureElement}
              className={joinClasses(props.itemClassName, css.virtualItem)}
              style={{ transform: `translateY(${String(virtualItem.start)}px)` }}
            >
              <code>{row.path}</code>{row.separator}{row.detail}
            </li>
          )
        })}
      </ul>
    </div>
  )
})
