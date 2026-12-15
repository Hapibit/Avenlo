/** Graph node view: semantic zoom tiers (card, plaque, seal), crisp diagram silhouettes, and certainty/source badges. */
import { Handle, Position, type NodeProps } from '@xyflow/react'
import { memo, useContext } from 'react'
import type * as React from 'react'
import { GraphCanvasActions } from './canvas-actions.ts'
import {
  formatSourceRef, linkedGraphOfData,
  type GraphNode, type GraphSourceRef, type NodeCertainty,
} from './graph.ts'
import { zh } from './locales.ts'
import { useZoomTier } from './useZoomTier.ts'
import { firstClauseOf, firstSentenceOf, ZoomText } from './ZoomText.tsx'
import { SequenceView } from './SequenceView.tsx'
import { GraphMathView } from './GraphMathView.tsx'
import { MathInlineText } from './MathInlineText.tsx'
import css from './GraphNodeView.module.css'

/** Localized badge getters installed at plugin startup. */
export interface NodeViewLabels {
  verified: () => string
  inferred: () => string
  uncertain: () => string
  sourcesCount: () => string
  collapse: () => string
  expand: () => string
  subgraphBadge: () => string
  openSubgraph: () => string
}

let nodeLabels: NodeViewLabels = {
  verified: () => zh.certaintyVerified,
  inferred: () => zh.certaintyInferred,
  uncertain: () => zh.certaintyUncertain,
  sourcesCount: () => zh.sourcesCountBadge,
  collapse: () => zh.collapse,
  expand: () => zh.expand,
  subgraphBadge: () => zh.subgraphBadge,
  openSubgraph: () => zh.openLinkedGraph,
}

/**
 * Install localized copy getters for certainty and source-citation badges.
 * @param next - Locale-bound getter map.
 */
export function setNodeViewLabels(next: NodeViewLabels): void { nodeLabels = next }

/** Diagram shapes beyond the default question/answer card. */
type ShapeKind = Exclude<NonNullable<GraphNode['data']['shape']>, 'card'>

/** Glyph-tier symbol per diagram shape; a card keeps its label's first glyph. */
const SHAPE_GLYPHS: Record<ShapeKind, string> = {
  process: '▭',
  decision: '◆',
  startend: '⬭',
  state: '◯',
  class: '▤',
  entity: '▦',
  sequence: '⇅',
  actor: '人',
  usecase: '◍',
  component: '⬒',
  database: '▥',
  server: '▣',
  cloud: '☁\uFE0E',
}

/** Map-tier badges that keep diagram shapes identifiable on a plaque. */
const MAP_BADGES: Partial<Record<ShapeKind, string>> = {
  process: '▭', decision: '◆', startend: '⬭', state: '◯', class: '▤', entity: '▦',
  sequence: '⇅', actor: '人', usecase: '◍', component: '⬒', database: '▥', server: '▣', cloud: '☁\uFE0E',
}

/** Map-tier widths that mirror each work-tier silhouette instead of the card. */
const MAP_SHAPE_CLASS: Partial<Record<ShapeKind, string>> = {
  process: css.mapProcess ?? '',
  decision: css.mapDecision ?? '',
  startend: css.mapStartEnd ?? '',
  state: css.mapState ?? '',
  class: css.mapClass ?? '',
  entity: css.mapEntity ?? '',
  usecase: css.mapUsecase ?? '',
  actor: css.mapActor ?? '',
  component: css.mapComponent ?? '',
  database: css.mapDatabase ?? '',
  server: css.mapServer ?? '',
  cloud: css.mapCloud ?? '',
}

/** Work-tier class names of the centered label shapes. */
const CENTERED_SHAPE_CLASS: Record<'process' | 'state' | 'startend' | 'usecase', string> = {
  process: css.shapeProcess ?? '',
  state: css.shapeState ?? '',
  startend: css.shapeStartEnd ?? '',
  usecase: css.shapeUsecase ?? '',
}

/** Display state shared by every shaped node renderer. */
interface ShapeProps {
  nodeId: string
  label: string
  selected: boolean
  dragging: boolean
  sources?: readonly GraphSourceRef[] | undefined
  certainty?: NodeCertainty | undefined
  childGraph?: string | undefined
  onOpenChildGraph?: ((path: string, parentNodeId: string) => void) | undefined
}

/** Centered shapes may carry a 12px second line. */
interface LabelledShapeProps extends ShapeProps {
  shape: 'process' | 'state' | 'startend' | 'usecase'
  description: string
}

/** UML class / ER entity member rows. */
interface MemberShapeProps extends ShapeProps {
  attributes: readonly string[] | undefined
  description: string
}

/** Non-blank member rows; an empty UML compartment is omitted, not a dash. */
function memberRows(members: readonly string[] | undefined): string[] {
  return members?.filter(member => member.trim() !== '') ?? []
}

interface ClassShapeProps extends MemberShapeProps {
  methods: readonly string[] | undefined
}

interface MemberRowsProps {
  members: readonly string[] | undefined
  rowClassName: string
}

function certaintyText(certainty: NodeCertainty): string {
  switch (certainty) {
    case 'verified': return nodeLabels.verified()
    case 'inferred': return nodeLabels.inferred()
    case 'uncertain': return nodeLabels.uncertain()
  }
}

function certaintyBadgeClass(certainty: NodeCertainty): string {
  switch (certainty) {
    case 'verified': return css.certaintyVerified ?? ''
    case 'inferred': return css.certaintyInferred ?? ''
    case 'uncertain': return css.certaintyUncertain ?? ''
  }
}

function certaintySurfaceClass(certainty: NodeCertainty | undefined): string {
  switch (certainty) {
    case 'verified': return ` ${css.nodeVerified ?? ''}`
    case 'inferred': return ` ${css.nodeInferred ?? ''}`
    case 'uncertain': return ` ${css.nodeUncertain ?? ''}`
    default: return ''
  }
}

function certaintyDotClass(certainty: NodeCertainty | undefined): string {
  switch (certainty) {
    case 'verified': return ` ${css.statusDotVerified ?? ''}`
    case 'inferred':
    case 'uncertain': return ` ${css.statusDotWarn ?? ''}`
    default: return ''
  }
}

function NodeMetaStrip({
  nodeId,
  sources,
  certainty,
  childGraph,
  onOpenChildGraph,
  floating = false,
}: {
  nodeId: string
  sources?: readonly GraphSourceRef[] | undefined
  certainty?: NodeCertainty | undefined
  childGraph?: string | undefined
  onOpenChildGraph?: ((path: string, parentNodeId: string) => void) | undefined
  floating?: boolean
}): React.JSX.Element | null {
  const count = sources?.length ?? 0
  if (count === 0 && certainty === undefined && childGraph === undefined) return null
  const sourcesTooltip = count > 0
    ? (sources ?? []).map(item => `${item.label} (${formatSourceRef(item)})`).join('\n')
    : undefined
  const sourcesText = count > 0
    ? nodeLabels.sourcesCount().replace('{count}', String(count))
    : undefined

  return (
    <div className={`${css.metaStrip ?? ''}${floating ? ` ${css.metaStripFloating ?? ''}` : ''}`}>
      {certainty !== undefined && (
        <span
          className={`${css.metaPill ?? ''} ${certaintyBadgeClass(certainty)}`}
          data-node-certainty={certainty}
        >
          {certaintyText(certainty)}
        </span>
      )}
      {sourcesText !== undefined && (
        <span
          className={`${css.metaPill ?? ''} ${css.sourcePill ?? ''}`}
          title={sourcesTooltip}
          data-node-sources={String(count)}
        >
          {sourcesText}
        </span>
      )}
      {childGraph !== undefined && (
        <button
          type="button"
          className={`nodrag nopan ${css.metaPill ?? ''} ${css.subgraphPill ?? ''}`}
          data-subgraph-badge={childGraph}
          title={nodeLabels.openSubgraph()}
          aria-label={nodeLabels.openSubgraph()}
          onPointerDown={(event) => { event.stopPropagation() }}
          onDoubleClick={(event) => { event.stopPropagation() }}
          onClick={(event) => {
            event.stopPropagation()
            onOpenChildGraph?.(childGraph, nodeId)
          }}
        >
          {nodeLabels.subgraphBadge()}
        </button>
      )}
    </div>
  )
}

/** Top and bottom sources: loose connection mode lets any side start or end a wire. */
function VerticalHandles(): React.JSX.Element {
  return (
    <>
      <Handle type="source" position={Position.Top} id="top" className={css.sourceHandle ?? ''} />
      <Handle type="source" position={Position.Bottom} id="bottom" className={css.sourceHandle ?? ''} />
    </>
  )
}

function Chevron({ collapsed }: { collapsed: boolean }): React.JSX.Element {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {collapsed ? <path d="m9 18 6-6-6-6" /> : <path d="m6 9 6 6 6-6" />}
    </svg>
  )
}

/** One monospace row per member; an empty list keeps a muted em dash. */
function MemberRows({ members, rowClassName }: MemberRowsProps): React.JSX.Element {
  const rows = members?.filter(member => member.trim() !== '') ?? []
  if (rows.length === 0) return <div className={`${rowClassName} ${css.memberEmpty ?? ''}`}>—</div>
  return (
    <>
      {rows.map((member, index) => (
        <div key={`${String(index)}:${member}`} className={rowClassName}>{member}</div>
      ))}
    </>
  )
}

/** Process step, state bubble and start/end capsule: one centered label body. */
function LabelledShape({
  nodeId, shape, label, description, selected, dragging, sources, certainty, childGraph, onOpenChildGraph,
}: LabelledShapeProps): React.JSX.Element {
  const showDescription = shape !== 'startend' && description !== ''
  const cls = `${css.node} ${css.shapeNode} ${CENTERED_SHAPE_CLASS[shape]}${certaintySurfaceClass(certainty)}${selected ? ` ${css.selected}` : ''}`
  return (
    <div className={cls} data-graph-node={label}>
      <Handle type="target" position={Position.Left} className={css.targetHandle ?? ''} />
      <div className={`drag-handle ${css.shapeBody}${dragging ? ` ${css.dragging}` : ''}`}>
        <div className={css.shapeTitle} title={label}>{label}</div>
        {showDescription && <div className={css.shapeDescription} title={description}>{description}</div>}
        <NodeMetaStrip
          nodeId={nodeId}
          sources={sources}
          certainty={certainty}
          childGraph={childGraph}
          onOpenChildGraph={onOpenChildGraph}
        />
      </div>
      <Handle type="source" position={Position.Right} className={css.sourceHandle ?? ''} />
      <VerticalHandles />
    </div>
  )
}

/** Decision diamond: two clip-path layers draw the accent edge; the label stays upright. */
function DecisionNode({
  nodeId, label, selected, dragging, sources, certainty, childGraph, onOpenChildGraph,
}: ShapeProps): React.JSX.Element {
  return (
    <div className={`${css.decisionNode}${selected ? ` ${css.decisionSelected}` : ''}`} data-graph-node={label}>
      <Handle type="target" position={Position.Left} className={css.targetHandle ?? ''} />
      <div className={css.decisionDiamond} aria-hidden="true" />
      <div className={css.decisionFill} aria-hidden="true" />
      <div className={`drag-handle ${css.decisionBody}${dragging ? ` ${css.dragging}` : ''}`}>
        <div className={css.decisionLabel} title={label}><MathInlineText text={label} /></div>
        <NodeMetaStrip
          nodeId={nodeId}
          sources={sources}
          certainty={certainty}
          childGraph={childGraph}
          onOpenChildGraph={onOpenChildGraph}
        />
      </div>
      <Handle type="source" position={Position.Right} className={css.sourceHandle ?? ''} />
      <VerticalHandles />
    </div>
  )
}

/** UML class card: tinted header, attribute section and method section. */
function ClassNode({
  nodeId, label, description, attributes, methods, selected, dragging, sources, certainty, childGraph, onOpenChildGraph,
}: ClassShapeProps): React.JSX.Element {
  const attributeRows = memberRows(attributes)
  const methodRows = memberRows(methods)
  const cls = `${css.node} ${css.shapeNode} ${css.shapeClass}${certaintySurfaceClass(certainty)}${selected ? ` ${css.selected}` : ''}`
  return (
    <div className={cls} data-graph-node={label}>
      <Handle type="target" position={Position.Left} className={css.targetHandle ?? ''} />
      <div className={`drag-handle ${css.memberBody}${dragging ? ` ${css.dragging}` : ''}`}>
        <div className={css.classHeader}>
          <span title={label}>{label}</span>
          {description !== '' && <div className={`${css.cardDescription} ${css.headerDescription}`} title={description}>{description}</div>}
          <NodeMetaStrip
            nodeId={nodeId}
            sources={sources}
            certainty={certainty}
            childGraph={childGraph}
            onOpenChildGraph={onOpenChildGraph}
          />
        </div>
        {attributeRows.length > 0 && (
          <div className={css.classSection}>
            <MemberRows members={attributeRows} rowClassName={css.memberLine ?? ''} />
          </div>
        )}
        {methodRows.length > 0 && (
          <div className={css.classSection}>
            <MemberRows members={methodRows} rowClassName={css.memberLine ?? ''} />
          </div>
        )}
      </div>
      <Handle type="source" position={Position.Right} className={css.sourceHandle ?? ''} />
      <VerticalHandles />
    </div>
  )
}

/** ER entity card: tinted header over monospace attribute rows. */
function EntityNode({
  nodeId, label, description, attributes, selected, dragging, sources, certainty, childGraph, onOpenChildGraph,
}: MemberShapeProps): React.JSX.Element {
  const rows = memberRows(attributes)
  const cls = `${css.node} ${css.shapeNode} ${css.shapeEntity}${certaintySurfaceClass(certainty)}${selected ? ` ${css.selected}` : ''}`
  return (
    <div className={cls} data-graph-node={label}>
      <Handle type="target" position={Position.Left} className={css.targetHandle ?? ''} />
      <div className={`drag-handle ${css.memberBody}${dragging ? ` ${css.dragging}` : ''}`}>
        <div className={css.classHeader}>
          <span title={label}>{label}</span>
          {description !== '' && <div className={`${css.cardDescription} ${css.headerDescription}`} title={description}>{description}</div>}
          <NodeMetaStrip
            nodeId={nodeId}
            sources={sources}
            certainty={certainty}
            childGraph={childGraph}
            onOpenChildGraph={onOpenChildGraph}
          />
        </div>
        {rows.length > 0 && <MemberRows members={rows} rowClassName={css.entityRow ?? ''} />}
      </div>
      <Handle type="source" position={Position.Right} className={css.sourceHandle ?? ''} />
      <VerticalHandles />
    </div>
  )
}

/** Use-case actor: a stick figure over its label, with no card chrome at all. */
function ActorNode({
  nodeId, label, selected, dragging, sources, certainty, childGraph, onOpenChildGraph,
}: ShapeProps): React.JSX.Element {
  return (
    <div className={`${css.actorNode}${selected ? ` ${css.actorSelected}` : ''}`} data-graph-node={label}>
      <Handle type="target" position={Position.Left} className={css.targetHandle ?? ''} style={{ left: '33%', top: '45%' }} />
      <div className={`drag-handle ${css.actorBody}${dragging ? ` ${css.dragging}` : ''}`}>
        <svg
          className={css.actorFigure}
          width="54"
          height="80"
          viewBox="0 0 54 80"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          aria-hidden="true"
          focusable="false"
        >
          <circle cx="27" cy="11" r="10" />
          <path d="M27 21v26" />
          <path d="M27 28 8 30" />
          <path d="M27 28l19 2" />
          <path d="M27 47 14 75" />
          <path d="M27 47l13 28" />
        </svg>
        <div className={css.actorLabel} title={label}>{label}</div>
        <NodeMetaStrip
          nodeId={nodeId}
          sources={sources}
          certainty={certainty}
          childGraph={childGraph}
          onOpenChildGraph={onOpenChildGraph}
        />
      </div>
      <Handle type="source" position={Position.Right} className={css.sourceHandle ?? ''} style={{ right: '33%', top: '45%' }} />
      <VerticalHandles />
    </div>
  )
}

/** UML component: neutral card, top-right component icon and attribute rows. */
function ComponentNode({
  nodeId, label, description, attributes, selected, dragging, sources, certainty, childGraph, onOpenChildGraph,
}: MemberShapeProps): React.JSX.Element {
  const rows = memberRows(attributes)
  const cls = `${css.node} ${css.shapeComponent}${certaintySurfaceClass(certainty)}${selected ? ` ${css.selected}` : ''}`
  return (
    <div className={cls} data-graph-node={label}>
      <Handle type="target" position={Position.Left} className={css.targetHandle ?? ''} />
      <div className={`drag-handle ${css.componentBody}${dragging ? ` ${css.dragging}` : ''}`}>
        <div className={css.componentHeader}>
          <div className={css.componentTitle} title={label}>{label}</div>
          <svg
            className={css.componentIcon}
            width="18"
            height="14"
            viewBox="0 0 18 14"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.2"
            aria-hidden="true"
            focusable="false"
          >
            <rect x="0.5" y="0.5" width="8" height="6" rx="1" />
            <rect x="0.5" y="7.5" width="8" height="6" rx="1" />
          </svg>
        </div>
        {description !== '' && <div className={`${css.cardDescription} ${css.componentDescription}`} title={description}>{description}</div>}
        {rows.length > 0 && <MemberRows members={rows} rowClassName={css.componentRow ?? ''} />}
        <NodeMetaStrip
          nodeId={nodeId}
          sources={sources}
          certainty={certainty}
          childGraph={childGraph}
          onOpenChildGraph={onOpenChildGraph}
        />
      </div>
      <Handle type="source" position={Position.Right} className={css.sourceHandle ?? ''} />
      <VerticalHandles />
    </div>
  )
}

/** Database cylinder: full top lid ellipse over straight sides and a convex bottom arc. */
function DatabaseNode({
  nodeId, label, description, attributes, selected, dragging, sources, certainty, childGraph, onOpenChildGraph,
}: MemberShapeProps): React.JSX.Element {
  const rows = memberRows(attributes)
  return (
    <div className={`${css.databaseNode}${selected ? ` ${css.databaseSelected}` : ''}`} data-graph-node={label}>
      <Handle type="target" position={Position.Left} className={css.targetHandle ?? ''} style={{ left: '2%', top: '52%' }} />
      <Handle type="source" position={Position.Right} className={css.sourceHandle ?? ''} style={{ right: '2%', top: '52%' }} />
      <Handle type="source" position={Position.Top} id="top" className={css.sourceHandle ?? ''} style={{ top: '3%' }} />
      <Handle type="source" position={Position.Bottom} id="bottom" className={css.sourceHandle ?? ''} style={{ top: '97%' }} />
      <svg
        className={css.databaseOutline}
        viewBox="0 0 200 140"
        preserveAspectRatio="none"
        aria-hidden="true"
        focusable="false"
      >
        <path className={css.databaseShape} d="M4 20 V120 A96 16 0 0 0 196 120 V20 Z" />
        <ellipse className={css.databaseTop} cx="100" cy="20" rx="96" ry="16" />
      </svg>
      <div className={`drag-handle ${css.databaseBody}${dragging ? ` ${css.dragging}` : ''}`}>
        <div className={css.databaseTitle} title={label}>{label}</div>
        {description !== '' && <div className={`${css.cardDescription} ${css.databaseDescription}`} title={description}>{description}</div>}
        {rows.length > 0 && <MemberRows members={rows} rowClassName={css.databaseRow ?? ''} />}
        <NodeMetaStrip
          nodeId={nodeId}
          sources={sources}
          certainty={certainty}
          childGraph={childGraph}
          onOpenChildGraph={onOpenChildGraph}
        />
      </div>
    </div>
  )
}

/** Deployment server: crisp rack-mount chassis with top bezel vents and dual status LEDs. */
function ServerNode({
  nodeId, label, description, attributes, selected, dragging, sources, certainty, childGraph, onOpenChildGraph,
}: MemberShapeProps): React.JSX.Element {
  const rows = memberRows(attributes)
  const cls = `${css.node} ${css.shapeNode} ${css.serverNode}${certaintySurfaceClass(certainty)}${selected ? ` ${css.selected}` : ''}`
  return (
    <div className={cls} data-graph-node={label}>
      <Handle type="target" position={Position.Left} className={css.targetHandle ?? ''} />
      <div className={`drag-handle ${css.serverBody}${dragging ? ` ${css.dragging}` : ''}`}>
        <div className={css.serverTop} aria-hidden="true">
          <div className={css.serverVents}>
            <span className={css.serverVent} />
            <span className={css.serverVent} />
            <span className={css.serverVent} />
          </div>
          <div className={css.serverLights}>
            <span className={css.serverLight} />
            <span className={`${css.serverLight} ${css.serverLightSecondary}`} />
          </div>
        </div>
        <div className={css.serverFace}>
          <div className={css.serverTitle} title={label}>{label}</div>
          {description !== '' && <div className={`${css.cardDescription} ${css.serverDescription}`} title={description}>{description}</div>}
          {rows.length > 0 && <MemberRows members={rows} rowClassName={css.deployRow ?? ''} />}
          <NodeMetaStrip
            nodeId={nodeId}
            sources={sources}
            certainty={certainty}
            childGraph={childGraph}
            onOpenChildGraph={onOpenChildGraph}
          />
        </div>
      </div>
      <Handle type="source" position={Position.Right} className={css.sourceHandle ?? ''} />
      <VerticalHandles />
    </div>
  )
}

/** Deployment cloud: rounded three-arc outline holding the centered label. */
function CloudNode({
  nodeId, label, description, attributes, selected, dragging, sources, certainty, childGraph, onOpenChildGraph,
}: MemberShapeProps): React.JSX.Element {
  const rows = memberRows(attributes)
  return (
    <div className={`${css.cloudNode}${selected ? ` ${css.cloudSelected}` : ''}`} data-graph-node={label}>
      <Handle type="target" position={Position.Left} className={css.targetHandle ?? ''} style={{ left: '16%', top: '52%' }} />
      <div className={`drag-handle ${css.cloudBody}${dragging ? ` ${css.dragging}` : ''}`}>
        <svg className={css.cloudOutline} viewBox="0 0 220 130" preserveAspectRatio="none" aria-hidden="true" focusable="false">
          <path className={css.cloudShape} vectorEffect="non-scaling-stroke" d="M52 122 A34 34 0 0 1 38 56 A50 50 0 0 1 132 22 A56 56 0 0 1 184 122 Z" />
        </svg>
        <div className={css.cloudContent}>
          <div className={css.cloudTitle} title={label}>{label}</div>
          {description !== '' && <div className={`${css.cardDescription} ${css.cloudDescription}`} title={description}>{description}</div>}
          {rows.length > 0 && <MemberRows members={rows} rowClassName={css.deployRow ?? ''} />}
          <NodeMetaStrip
            nodeId={nodeId}
            sources={sources}
            certainty={certainty}
            childGraph={childGraph}
            onOpenChildGraph={onOpenChildGraph}
          />
        </div>
      </div>
      <Handle type="source" position={Position.Right} className={css.sourceHandle ?? ''} style={{ right: '14%', top: '52%' }} />
      <Handle type="source" position={Position.Top} id="top" className={css.sourceHandle ?? ''} style={{ top: '14%' }} />
      <Handle type="source" position={Position.Bottom} id="bottom" className={css.sourceHandle ?? ''} style={{ top: '94%' }} />
    </div>
  )
}

/** Display-only node card; data, selection and drag state arrive as props. */
export const GraphNodeView = memo(function GraphNodeView({ id, data, selected, dragging }: NodeProps<GraphNode>): React.JSX.Element {
  const actions = useContext(GraphCanvasActions)
  const tier = useZoomTier()
  const collapsed = data.collapsed === true
  const collapseLabel = collapsed ? nodeLabels.expand() : nodeLabels.collapse()
  const description = data.description?.trim() ?? ''
  const label = data.label
  const shape = data.shape ?? 'card'
  const sources = data.sources
  const certainty = data.certainty
  const childGraph = linkedGraphOfData(data)
  const onOpenChildGraph = actions?.openChildGraph

  if (tier === 'glyph') {
    const trimmed = label.trim()
    let initial = '·'
    if (trimmed !== '') {
      const segment = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(trimmed)[Symbol.iterator]().next()
      if (segment.done !== true && segment.value.segment !== '') initial = segment.value.segment
    }
    const symbol = shape === 'card' ? initial : SHAPE_GLYPHS[shape]
    const sealShape = shape === 'decision' ? ` ${css.sealDecision}`
      : shape === 'startend' ? ` ${css.sealStartEnd}`
        : shape === 'usecase' ? ` ${css.sealUsecase}`
          : shape === 'actor' ? ` ${css.sealActor}`
            : shape === 'server' ? ` ${css.sealServer}`
              : shape === 'cloud' ? ` ${css.sealCloud}` : ''
    const sealGlyph = shape === 'card' ? '' : ` ${css.sealSymbol}`
    return (
      <div className={css.glyphShell} data-graph-node={label}>
        <Handle
          type="target"
          position={Position.Left}
          className={css.targetHandle ?? ''}
          style={{ top: '50%', left: 'calc(50% - 56px)' }}
        />
        <div className={`drag-handle ${css.glyphFrame}${dragging ? ` ${css.dragging}` : ''}`}>
          <span className={`${css.seal}${sealGlyph}${sealShape}${selected ? ` ${css.sealSelected}` : ''}`} title={label}>
            {symbol}
          </span>
        </div>
        <Handle
          type="source"
          position={Position.Right}
          className={css.sourceHandle ?? ''}
          style={{ top: '50%', left: 'calc(50% + 56px)', right: 'auto' }}
        />
        <VerticalHandles />
      </div>
    )
  }

  if (tier === 'map') {
    const firstSentence = firstSentenceOf(description)
    const firstClause = firstClauseOf(description)
    const badge = shape === 'card' ? undefined : MAP_BADGES[shape]
    const plaqueShape = shape === 'card' ? '' : ` ${MAP_SHAPE_CLASS[shape] ?? ''}`
    return (
      <div
        className={`${css.node} ${css.mapNode}${plaqueShape}${certaintySurfaceClass(certainty)}${selected ? ` ${css.selected}` : ''}`}
        data-graph-node={label}
      >
        <Handle type="target" position={Position.Left} className={css.targetHandle ?? ''} />
        <div className={`drag-handle ${css.mapBody}${dragging ? ` ${css.dragging}` : ''}`}>
          {shape === 'decision' || badge !== undefined ? (
            <div className={css.mapHeading}>
              {shape === 'decision' ? <span className={css.mapDiamond} aria-hidden="true" /> : null}
              {badge !== undefined ? <span className={css.mapBadge} aria-hidden="true">{badge}</span> : null}
              <div className={css.mapTitle} title={label}>{label}</div>
            </div>
          ) : (
            <div className={css.mapTitle} title={label}>{label}</div>
          )}
          {description !== '' && <ZoomText levels={[description, firstSentence, firstClause, label]} />}
          <NodeMetaStrip
            nodeId={id}
            sources={sources}
            certainty={certainty}
            childGraph={childGraph}
            onOpenChildGraph={onOpenChildGraph}
          />
        </div>
        <Handle type="source" position={Position.Right} className={css.sourceHandle ?? ''} />
        <VerticalHandles />
      </div>
    )
  }

  if (shape !== 'card') {
    const sharedShapeProps: ShapeProps = {
      nodeId: id,
      label,
      selected,
      dragging,
      sources,
      certainty,
      childGraph,
      onOpenChildGraph,
    }
    if (shape === 'process' || shape === 'state' || shape === 'startend' || shape === 'usecase') {
      return <LabelledShape {...sharedShapeProps} shape={shape} description={description} />
    }
    if (shape === 'decision') {
      return <DecisionNode {...sharedShapeProps} />
    }
    if (shape === 'class') {
      return <ClassNode {...sharedShapeProps} description={description} attributes={data.attributes} methods={data.methods} />
    }
    if (shape === 'entity') {
      return <EntityNode {...sharedShapeProps} description={description} attributes={data.attributes} />
    }
    if (shape === 'actor') {
      return <ActorNode {...sharedShapeProps} />
    }
    if (shape === 'component') {
      return <ComponentNode {...sharedShapeProps} description={description} attributes={data.attributes} />
    }
    if (shape === 'database') {
      return <DatabaseNode {...sharedShapeProps} description={description} attributes={data.attributes} />
    }
    if (shape === 'server') {
      return <ServerNode {...sharedShapeProps} description={description} attributes={data.attributes} />
    }
    if (shape === 'cloud') {
      return <CloudNode {...sharedShapeProps} description={description} attributes={data.attributes} />
    }
  }

  if (shape === 'sequence') {
    const seqCls = `${css.node} ${css.shapeSequence}${certaintySurfaceClass(certainty)}${selected ? ` ${css.selected}` : ''}`
    return (
      <div className={seqCls} data-graph-node={label}>
        <Handle type="target" position={Position.Left} className={css.targetHandle ?? ''} />
        <div className={`drag-handle ${css.sequenceBody}${dragging ? ` ${css.dragging}` : ''}`}>
          <div className={css.sequenceTitle} title={label}><MathInlineText text={label} /></div>
          <SequenceView participants={data.participants ?? []} messages={data.messages ?? []} />
          <NodeMetaStrip
            nodeId={id}
            sources={sources}
            certainty={certainty}
            childGraph={childGraph}
            onOpenChildGraph={onOpenChildGraph}
          />
        </div>
        <Handle type="source" position={Position.Right} className={css.sourceHandle ?? ''} />
        <VerticalHandles />
      </div>
    )
  }

  const compactCard = !collapsed
    && (sources === undefined || sources.length === 0)
    && certainty === undefined
    && childGraph === undefined
    && description === ''
    && data.mathPlot === undefined

  return (
    <div className={`${css.node}${compactCard ? ` ${css.nodeCompact}` : ''}${certaintySurfaceClass(certainty)}${selected ? ` ${css.selected}` : ''}`} data-graph-node={label}>
      <Handle type="target" position={Position.Left} className={css.targetHandle ?? ''} />
      {compactCard ? (
        <div className={`drag-handle ${css.compactHeader}${dragging ? ` ${css.dragging}` : ''}`}>
          <span className={`${css.statusDot ?? ''}${certaintyDotClass(certainty)}`} aria-hidden="true" />
          <div className={`${css.question} ${css.compactQuestion}`}><MathInlineText text={label} /></div>
          <button
            type="button"
            className={`nodrag nopan ${css.collapse}`}
            aria-label={collapseLabel}
            aria-expanded={!collapsed}
            title={collapseLabel}
            onClick={(event) => {
              event.stopPropagation()
              actions?.patchNode(id, { collapsed: !collapsed })
            }}
          >
            <Chevron collapsed={collapsed} />
          </button>
        </div>
      ) : (
        <>
          <div className={`drag-handle ${css.header}${dragging ? ` ${css.dragging}` : ''}`}>
            <div className={css.headerLeft}>
              <span className={`${css.statusDot ?? ''}${certaintyDotClass(certainty)}`} aria-hidden="true" />
              <button
                type="button"
                className={`nodrag nopan ${css.collapse}${collapsed ? ` ${css.collapseActive}` : ''}`}
                aria-label={collapseLabel}
                aria-expanded={!collapsed}
                title={collapseLabel}
                onClick={(event) => {
                  event.stopPropagation()
                  actions?.patchNode(id, { collapsed: !collapsed })
                }}
              >
                <Chevron collapsed={collapsed} />
              </button>
            </div>
            <NodeMetaStrip
              nodeId={id}
              sources={sources}
              certainty={certainty}
              childGraph={childGraph}
              onOpenChildGraph={onOpenChildGraph}
              floating
            />
          </div>
          {collapsed ? (
            <div className={css.collapsed}>
              <div className={css.collapsedQuestion} title={label}>{label.length > 80 ? `${label.slice(0, 80)}…` : label}</div>
              {description !== '' && <div className={css.collapsedDescription} title={description}>{description}</div>}
            </div>
          ) : (
            <div className={css.body}>
              <div className={css.question}><MathInlineText text={label} /></div>
              {description !== '' && <div className={css.description}><MathInlineText text={description} /></div>}
              {data.mathPlot !== undefined && <GraphMathView spec={data.mathPlot} />}
            </div>
          )}
        </>
      )}
      <Handle type="source" position={Position.Right} className={css.sourceHandle ?? ''} />
      <VerticalHandles />
    </div>
  )
})
