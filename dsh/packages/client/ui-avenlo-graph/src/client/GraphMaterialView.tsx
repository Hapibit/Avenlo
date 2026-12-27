/** ThoughtDAG ContentNode material view (MIT, Xia Chen): a dropped note, file
    or link. Material only feeds downstream context, so the card carries one
    right-side source handle and never a target handle. */
import { Handle, Position, type NodeProps } from '@xyflow/react'
import { memo } from 'react'
import type * as React from 'react'
import { nodeFlowHighlightClassOf, useNodeFlowHighlightState } from './flow-highlight-store.ts'
import type { GraphMaterialData, GraphMaterialNode, MaterialKind } from './graph.ts'
import { useZoomTier } from './useZoomTier.ts'
import css from './GraphMaterialView.module.css'

/** ThoughtDAG's lucide StickyNote glyph, inlined to avoid an icon dependency. */
function StickyNoteIcon({ size }: { size: number }): React.JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M16 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11l5-5V5a2 2 0 0 0-2-2Z" />
      <path d="M15 3v4a2 2 0 0 0 2 2h4" />
    </svg>
  )
}

/** ThoughtDAG's lucide FileText glyph. */
function FileTextIcon({ size }: { size: number }): React.JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
      <path d="M10 9H8" />
      <path d="M16 13H8" />
      <path d="M16 17H8" />
    </svg>
  )
}

/** ThoughtDAG's lucide Link2 glyph. */
function Link2Icon({ size }: { size: number }): React.JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M9 17H7A5 5 0 0 1 7 7h2" />
      <path d="M15 7h2a5 5 0 1 1 0 10h-2" />
      <line x1="8" x2="16" y1="12" y2="12" />
    </svg>
  )
}

function MaterialIcon({ kind, size }: { kind: MaterialKind; size: number }): React.JSX.Element {
  if (kind === 'note') return <StickyNoteIcon size={size} />
  if (kind === 'file') return <FileTextIcon size={size} />
  return <Link2Icon size={size} />
}

/** The href's hostname; a malformed link falls back to its raw text. */
function hostOf(href: string | undefined): string | undefined {
  if (href === undefined || href === '') return undefined
  try {
    return new URL(href).hostname
  } catch {
    return href
  }
}

/** A file's extension, uppercased, when no MIME type is stored. */
function extensionOf(name: string): string | undefined {
  const dot = name.lastIndexOf('.')
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toUpperCase() : undefined
}

/** The muted second line: a link's host or a file's MIME (extension fallback). */
function secondaryOf(data: GraphMaterialData, fileName: string): string | undefined {
  if (data.material === 'link') return hostOf(data.href)
  if (data.material !== 'file') return undefined
  return data.mime !== undefined && data.mime !== '' ? data.mime : extensionOf(fileName)
}

const SEAL_CLASS: Record<MaterialKind, string> = {
  note: css.sealNote ?? '',
  file: css.sealFile ?? '',
  link: css.sealLink ?? '',
}

const ICON_CLASS: Record<MaterialKind, string> = {
  note: css.iconNote ?? '',
  file: css.iconFile ?? '',
  link: css.iconLink ?? '',
}

/**
 * Display-only material card for the Avenlo graph: note, file and link share
 * the three semantic zoom tiers with ordinary cards but keep their own
 * visual language (amber note, neutral file, accent link).
 */
/** Top and bottom sources for loose-mode wiring. */
function VerticalHandles(): React.JSX.Element {
  return (
    <>
      <Handle type="source" position={Position.Top} id="top" className={css.sourceHandle} />
      <Handle type="source" position={Position.Bottom} id="bottom" className={css.sourceHandle} />
    </>
  )
}

export const GraphMaterialView = memo(function GraphMaterialView({ id, data, selected }: NodeProps<GraphMaterialNode>): React.JSX.Element {
  const flowState = useNodeFlowHighlightState(id)
  const flowClass = nodeFlowHighlightClassOf(flowState)
  const tier = useZoomTier()
  const kind = data.material
  const fileName = data.fileName !== undefined && data.fileName !== '' ? data.fileName : data.label
  const title = kind === 'file' ? fileName : data.label
  const content = data.content ?? ''
  const secondary = secondaryOf(data, fileName)

  if (tier === 'glyph') {
    // Glyph tier: one 96px seal; the shell keeps the card's world footprint.
    return (
      <div className={`${css.glyphShell ?? ''}${flowClass}`} data-flow-highlight={flowState}>
        <div className={`drag-handle ${css.seal} ${SEAL_CLASS[kind]}${selected ? ` ${css.sealSelected}` : ''}`} title={title}>
          <MaterialIcon kind={kind} size={28} />
        </div>
        <Handle
          type="source"
          position={Position.Right}
          className={css.sourceHandle}
          style={{ top: '50%', left: 'calc(50% + 48px)', right: 'auto' }}
        />
      </div>
    )
  }

  if (tier === 'map') {
    // Map tier: a 26px plaque with just the kind icon and an 18px title.
    return (
      <div
        className={`${css.node} ${css.mapNode}${kind === 'note' ? ` ${css.note}` : ''}${selected ? ` ${css.selected}` : ''}${flowClass}`}
        data-flow-highlight={flowState}
      >
        <div className={`drag-handle ${css.mapBody}`} title={title}>
          <span className={`${css.mapIcon} ${ICON_CLASS[kind]}`}><MaterialIcon kind={kind} size={18} /></span>
          <div className={css.mapTitle}>{title}</div>
        </div>
        <Handle type="source" position={Position.Right} className={css.sourceHandle} />
        <VerticalHandles />
      </div>
    )
  }

  if (kind === 'note') {
    return (
      <div
        className={`${css.node} ${css.note}${selected ? ` ${css.selected}` : ''}${flowClass}`}
        data-flow-highlight={flowState}
      >
        <div className={`drag-handle ${css.noteBody}`} title={title}>
          <div className={css.titleRow}>
            <div className={css.noteTitle}>{title}</div>
            <span className={`${css.noteIcon} ${ICON_CLASS.note}`}><StickyNoteIcon size={14} /></span>
          </div>
          {content !== '' && <div className={css.noteContent}>{content}</div>}
        </div>
        <Handle type="source" position={Position.Right} className={css.sourceHandle} />
        <VerticalHandles />
      </div>
    )
  }

  return (
    <div className={`${css.node}${selected ? ` ${css.selected}` : ''}${flowClass}`} data-flow-highlight={flowState}>
      <div className={`drag-handle ${css.row}`} title={title}>
        <span className={`${css.kindIcon} ${ICON_CLASS[kind]}`}><MaterialIcon kind={kind} size={18} /></span>
        <div className={css.textCol}>
          <div className={css.primary}>{title}</div>
          {secondary !== undefined && secondary !== '' && <div className={css.secondary}>{secondary}</div>}
        </div>
      </div>
      <Handle type="source" position={Position.Right} className={css.sourceHandle} />
      <VerticalHandles />
    </div>
  )
})
