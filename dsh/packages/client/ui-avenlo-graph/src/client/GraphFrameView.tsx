/** ThoughtDAG-literal frame region (MIT): a labelled background box with hierarchical collapse. */
import { NodeResizer, useStore, type NodeProps } from '@xyflow/react'
import { memo, useCallback, useContext, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import { GraphCanvasActions } from './canvas-actions.ts'
import { FRAME_COLORS, linkedGraphOfData, type FrameColor, type GraphFrameData, type GraphFrameNode } from './graph.ts'
import { TrashIcon } from './icons.tsx'
import { zh } from './locales.ts'
import css from './GraphFrameView.module.css'

/** Fixed palette classes: color is wayfinding, never decoration, so the set is closed. */
const COLOR_CLASS: Record<FrameColor, string> = {
  gray: css.frameGray ?? '',
  violet: css.frameViolet ?? '',
  amber: css.frameAmber ?? '',
  green: css.frameGreen ?? '',
  sky: css.frameSky ?? '',
  rose: css.frameRose ?? '',
}

/** Localized getters installed once by the owning plugin. */
export interface FrameViewLabels {
  placeholder: () => string
  carryOn: () => string
  carryOff: () => string
  collapse: () => string
  expand: () => string
  hiddenCount: () => string
  delete: () => string
  subgraphBadge: () => string
  openSubgraph: () => string
  colors: Record<FrameColor, () => string>
}

let frameLabels: FrameViewLabels = {
  placeholder: () => zh.frameTitlePlaceholder,
  carryOn: () => zh.frameCarryOn,
  carryOff: () => zh.frameCarryOff,
  collapse: () => zh.frameCollapse,
  expand: () => zh.frameExpand,
  hiddenCount: () => zh.frameHiddenCount,
  delete: () => zh.frameDelete,
  subgraphBadge: () => zh.subgraphBadge,
  openSubgraph: () => zh.openLinkedGraph,
  colors: {
    gray: () => zh.colorGray,
    violet: () => zh.colorViolet,
    amber: () => zh.colorAmber,
    green: () => zh.colorGreen,
    sky: () => zh.colorSky,
    rose: () => zh.colorRose,
  },
}

/**
 * Install the localized copy getters once at plugin apply time.
 * @param next - Locale-bound getter map.
 */
export function setFrameViewLabels(next: FrameViewLabels): void { frameLabels = next }

type FramePatch = Partial<Pick<GraphFrameData, 'label' | 'color' | 'carry' | 'collapsed'>>

function Link2Icon(): React.JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M9 17H7A5 5 0 0 1 7 7h2" />
      <path d="M15 7h2a5 5 0 1 1 0 10h-2" />
      <line x1="8" x2="16" y1="12" y2="12" />
    </svg>
  )
}

function Link2OffIcon(): React.JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M9 17H7A5 5 0 0 1 7 7" />
      <path d="M15 7h2a5 5 0 0 1 4 8" />
      <line x1="8" x2="12" y1="12" y2="12" />
      <line x1="2" x2="22" y1="2" y2="22" />
    </svg>
  )
}

function FoldChevronIcon({ collapsed }: { collapsed: boolean }): React.JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {collapsed ? <path d="m9 18 6-6-6-6" /> : <path d="m6 9 6 6 6-6" />}
    </svg>
  )
}

/**
 * Display-only frame region: no handles, title bar is the drag surface,
 * supports hierarchical collapse/expand, and delegates mutations to its canvas.
 */
export const GraphFrameView = memo(function GraphFrameView({ id, data, selected }: NodeProps<GraphFrameNode>): React.JSX.Element {
  const actions = useContext(GraphCanvasActions)
  const scale = useStore(state => Math.min(1.4, Math.max(1, Math.round(10 / state.transform[2]) / 10)))
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(data.label)
  const composing = useRef(false)
  const cancelling = useRef(false)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const labelRef = useRef<HTMLSpanElement | null>(null)
  const colorClass = COLOR_CLASS[data.color]
  const carry = data.carry
  const collapsed = data.collapsed === true
  const hiddenCount = data.hiddenCount ?? 0
  const childGraph = linkedGraphOfData(data)

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus()
      return
    }
    if (childGraph !== undefined) return
    const labelNode = labelRef.current
    if (labelNode === null) return
    const onDblClick = (): void => {
      cancelling.current = false
      setDraft(data.label)
      setEditing(true)
    }
    labelNode.addEventListener('dblclick', onDblClick)
    return () => { labelNode.removeEventListener('dblclick', onDblClick) }
  }, [childGraph, editing, data.label])

  const patch = (next: FramePatch): void => {
    actions?.patchFrame(id, next)
  }

  const commit = (): void => {
    if (cancelling.current) {
      cancelling.current = false
      return
    }
    setEditing(false)
    if (draft === data.label) return
    patch({ label: draft })
  }

  const handleResizeStart = useCallback((): void => {
    actions?.resizeFrame(id, 'start')
  }, [actions, id])
  const handleResizeEnd = useCallback((): void => {
    actions?.resizeFrame(id, 'end')
  }, [actions, id])

  const placeholderCopy = frameLabels.placeholder()
  const foldCopy = collapsed ? frameLabels.expand() : frameLabels.collapse()
  const carryCopy = carry ? frameLabels.carryOn() : frameLabels.carryOff()

  return (
    <div
      className={`${css.frame} ${colorClass}${collapsed ? ` ${css.frameCollapsed ?? ''}` : ''}${selected ? ` ${css.selected}` : ''}`}
      data-frame-collapsed={collapsed ? 'true' : undefined}
    >
      <div
        className={`drag-handle ${css.titleBar}`}
        style={scale > 1 ? { transform: `scale(${scale})`, transformOrigin: 'top left', width: `${100 / scale}%` } : undefined}
      >
        <button
          type="button"
          title={foldCopy}
          aria-label={foldCopy}
          aria-expanded={!collapsed}
          className={`nodrag ${css.iconButton} ${collapsed ? css.carryOn : css.carryOff}`}
          onClick={(event) => {
            event.stopPropagation()
            patch({ collapsed: !collapsed })
          }}
        >
          <FoldChevronIcon collapsed={collapsed} />
        </button>
        {editing ? (
          <input
            type="text"
            value={draft}
            onChange={(event) => { setDraft(event.target.value) }}
            onBlur={commit}
            onCompositionStart={() => { composing.current = true }}
            onCompositionEnd={() => { composing.current = false }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' && event.key !== 'Escape') return
              if (composing.current || event.nativeEvent.isComposing) return
              if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                event.nativeEvent.stopImmediatePropagation()
                cancelling.current = true
                setDraft(data.label)
                setEditing(false)
                return
              }
              event.preventDefault()
              commit()
            }}
            placeholder={placeholderCopy}
            ref={inputRef}
            className={`nodrag ${css.titleInput}`}
          />
        ) : (
          <span
            ref={labelRef}
            className={`${css.titleLabel}${scale > 1 ? ` ${css.titleLabelPlain}` : ''}`}
          >
            {data.label === '' ? <span className={css.placeholder}>{placeholderCopy}</span> : data.label}
          </span>
        )}
        {collapsed && hiddenCount > 0 && (
          <span className={css.hiddenBadge}>
            {frameLabels.hiddenCount().replace('{count}', String(hiddenCount))}
          </span>
        )}
        {childGraph !== undefined && (
          <button
            type="button"
            className={`nodrag nopan ${css.subgraphBadge ?? ''}`}
            data-subgraph-badge={childGraph}
            title={frameLabels.openSubgraph()}
            aria-label={frameLabels.openSubgraph()}
            onPointerDown={(event) => { event.stopPropagation() }}
            onDoubleClick={(event) => { event.stopPropagation() }}
            onClick={(event) => {
              event.stopPropagation()
              actions?.openChildGraph?.(childGraph, id)
            }}
          >
            {frameLabels.subgraphBadge()}
          </button>
        )}
        <button
          type="button"
          title={carryCopy}
          aria-label={carryCopy}
          className={`nodrag ${css.iconButton} ${carry ? css.carryOn : css.carryOff}`}
          onClick={(event) => { event.stopPropagation(); patch({ carry: !carry }) }}
        >
          {carry ? <Link2Icon /> : <Link2OffIcon />}
        </button>
        {selected && (
          <>
            {scale <= 2.5 && (
              <div className={`nodrag ${css.palette}`}>
                {FRAME_COLORS.map(name => (
                  <button
                    key={name}
                    type="button"
                    aria-label={frameLabels.colors[name]()}
                    className={`${css.dot} ${COLOR_CLASS[name]}${data.color === name ? ` ${css.dotActive}` : ''}`}
                    onClick={(event) => { event.stopPropagation(); patch({ color: name }) }}
                  />
                ))}
              </div>
            )}
            <button
              type="button"
              aria-label={frameLabels.delete()}
              className={`nodrag ${css.iconButton} ${css.deleteButton}`}
              onClick={(event) => {
                event.stopPropagation()
                actions?.deleteFrame(id)
              }}
            >
              <TrashIcon size={13} />
            </button>
          </>
        )}
      </div>
      {!collapsed && <div className={`nodrag ${css.body}`} />}
      {!collapsed && (
        <>
          <div className={`drag-handle ${css.edgeBottom}`} />
          <div className={`drag-handle ${css.edgeLeft}`} />
          <div className={`drag-handle ${css.edgeRight}`} />
          <NodeResizer
            isVisible={selected}
            minWidth={280}
            minHeight={180}
            lineClassName={css.resizeLine ?? ''}
            handleClassName={css.resizeHandle ?? ''}
            onResizeStart={handleResizeStart}
            onResizeEnd={handleResizeEnd}
          />
        </>
      )}
    </div>
  )
})
