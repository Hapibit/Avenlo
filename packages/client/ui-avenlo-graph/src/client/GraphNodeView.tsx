/** Graph node view: semantic zoom tiers (card, plaque, seal), crisp diagram silhouettes, and certainty/source badges. */
import { Handle, Position, type NodeProps } from '@xyflow/react'
import { memo, useCallback, useContext } from 'react'
import type * as React from 'react'
import { GraphCanvasActions } from './canvas-actions.ts'
import {
  nodeFlowHighlightClassOf,
  useNodeFlowHighlightState,
  type NodeFlowHighlightState,
} from './flow-highlight-store.ts'
import {
  formatSourceRef, linkedGraphOfData, readNodeMemoryMeta,
  type GraphNode, type GraphSourceRef, type MemoryGraphNodeMeta, type NodeCertainty,
} from './graph.ts'
import {
  formatStudyMasteryAria,
  resolveStudyMasterySummary,
  studyMasteryStatusText,
  type StudyMasteryTier,
} from './study-mastery.ts'
import { useZoomTier } from './useZoomTier.ts'
import { getNodeViewLabels, setNodeViewLabels, type NodeViewLabels } from './view-labels.ts'
import { firstClauseOf, firstSentenceOf, ZoomText } from './ZoomText.tsx'
import { SequenceView } from './SequenceView.tsx'
import { GraphMathView } from './GraphMathView.tsx'
import { MathInlineText } from './MathInlineText.tsx'
import css from './GraphNodeView.module.css'

export { setNodeViewLabels, type NodeViewLabels }

const GRAPHEME_SEGMENTER = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : undefined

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
interface NodeMetaFields {
  nodeId: string
  sources?: readonly GraphSourceRef[] | undefined
  certainty?: NodeCertainty | undefined
  memoryMeta?: MemoryGraphNodeMeta | undefined
  childGraph?: string | undefined
  onOpenChildGraph?: ((path: string, parentNodeId: string) => void) | undefined
}

interface ShapeProps extends NodeMetaFields {
  label: string
  selected: boolean
  dragging: boolean
  flowState: NodeFlowHighlightState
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
  const nodeLabels = getNodeViewLabels()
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

function studyMasteryBadgeClass(tier: StudyMasteryTier): string {
  switch (tier) {
    case 'error': return css.studyMasteryError ?? ''
    case 'review': return css.studyMasteryReview ?? ''
    case 'consolidating': return css.studyMasteryConsolidating ?? ''
    case 'solid': return css.studyMasterySolid ?? ''
  }
}

function StudyMasteryGlyph({ tier }: { tier: StudyMasteryTier }): React.JSX.Element {
  return (
    <svg
      className={css.studyMasteryIcon}
      width="11"
      height="11"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      data-study-mastery-icon={tier}
    >
      {tier === 'solid' && <path d="m3.5 8.5 3 3 6-6.5" />}
      {tier === 'consolidating' && (
        <>
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 5v3.2l2.2 1.3" />
        </>
      )}
      {tier === 'review' && (
        <>
          <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9L13.5 5.7" />
          <path d="M13.5 2.5v3.2h-3.2" />
        </>
      )}
      {tier === 'error' && (
        <>
          <path d="M8 2.5 14 13H2L8 2.5Z" />
          <path d="M8 6.5v2.8" />
          <circle cx="8" cy="11.2" r="0.5" fill="currentColor" stroke="none" />
        </>
      )}
    </svg>
  )
}

function NodeMetaStrip({
  nodeId,
  sources,
  certainty,
  memoryMeta,
  childGraph,
  onOpenChildGraph,
  floating = false,
}: NodeMetaFields & { floating?: boolean }): React.JSX.Element | null {
  const count = sources?.length ?? 0
  const mastery = resolveStudyMasterySummary(memoryMeta)
  if (count === 0 && certainty === undefined && childGraph === undefined && mastery === undefined) return null
  const nodeLabels = getNodeViewLabels()
  const sourcesTooltip = count > 0
    ? (sources ?? []).map(item => `${item.label} (${formatSourceRef(item)})`).join('\n')
    : undefined
  const sourcesText = count > 0
    ? nodeLabels.sourcesCount().replace('{count}', String(count))
    : undefined
  const masteryStatus = mastery === undefined ? undefined : studyMasteryStatusText(mastery.tier, nodeLabels)
  const masteryAria = mastery === undefined ? undefined : formatStudyMasteryAria(mastery, nodeLabels)

  return (
    <div className={`${css.metaStrip ?? ''}${floating ? ` ${css.metaStripFloating ?? ''}` : ''}`}>
      {mastery !== undefined && masteryStatus !== undefined && (
        <>
          <span
            className={`${css.metaPill ?? ''} ${studyMasteryBadgeClass(mastery.tier)}`}
            aria-label={masteryAria}
            title={masteryAria}
            data-study-mastery={mastery.tier}
            data-study-retention={mastery.retentionPct === undefined ? undefined : String(mastery.retentionPct)}
            data-study-error-tag={mastery.errorTag}
          >
            <StudyMasteryGlyph tier={mastery.tier} />
            <span>{masteryStatus}</span>
            {mastery.retentionPct !== undefined && (
              <span className={css.studyMasteryPct}>{`${String(mastery.retentionPct)}%`}</span>
            )}
          </span>
          {mastery.errorTag !== undefined && (
            <span
              className={`${css.metaPill ?? ''} ${css.studyErrorTagPill ?? ''}`}
              title={mastery.errorTag}
              data-study-error-chip={mastery.errorTag}
            >
              {mastery.errorTag}
            </span>
          )}
        </>
      )}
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

/** Shared outer node shell with 4 connection handles, optional backdrop layer, drag body, and optional meta strip. */
interface NodeFrameProps {
  className: string
  label: string
  dragging: boolean
  flowState: NodeFlowHighlightState
  bodyClassName?: string | undefined
  beforeBody?: React.ReactNode
  leftHandleStyle?: React.CSSProperties | undefined
  rightHandleStyle?: React.CSSProperties | undefined
  topHandleStyle?: React.CSSProperties | undefined
  bottomHandleStyle?: React.CSSProperties | undefined
  meta?: NodeMetaFields | undefined
  children: React.ReactNode
}

function NodeFrame({
  className,
  label,
  dragging,
  flowState,
  bodyClassName,
  beforeBody,
  leftHandleStyle,
  rightHandleStyle,
  topHandleStyle,
  bottomHandleStyle,
  meta,
  children,
}: NodeFrameProps): React.JSX.Element {
  return (
    <div
      className={`${className}${nodeFlowHighlightClassOf(flowState)}`}
      data-graph-node={label}
      data-flow-highlight={flowState}
    >
      <Handle type="target" position={Position.Left} className={css.targetHandle ?? ''} style={leftHandleStyle} />
      {beforeBody}
      {bodyClassName === undefined ? (
        children
      ) : (
        <div className={`drag-handle ${bodyClassName}${dragging ? ` ${css.dragging}` : ''}`}>
          {children}
          {meta !== undefined && <NodeMetaStrip {...meta} />}
        </div>
      )}
      <Handle type="source" position={Position.Right} className={css.sourceHandle ?? ''} style={rightHandleStyle} />
      <Handle type="source" position={Position.Top} id="top" className={css.sourceHandle ?? ''} style={topHandleStyle} />
      <Handle type="source" position={Position.Bottom} id="bottom" className={css.sourceHandle ?? ''} style={bottomHandleStyle} />
    </div>
  )
}

function MemberClassHeader({
  label,
  description,
  meta,
}: {
  label: string
  description: string
  meta: NodeMetaFields
}): React.JSX.Element {
  return (
    <div className={css.classHeader}>
      <span title={label}>{label}</span>
      {description !== '' && <div className={`${css.cardDescription} ${css.headerDescription}`} title={description}>{description}</div>}
      <NodeMetaStrip {...meta} />
    </div>
  )
}

function DeployLabelBlock({
  label,
  description,
  rows,
  titleClassName,
  descriptionClassName,
  rowClassName,
}: {
  label: string
  description: string
  rows: readonly string[]
  titleClassName: string
  descriptionClassName: string
  rowClassName: string
}): React.JSX.Element {
  return (
    <>
      <div className={titleClassName} title={label}>{label}</div>
      {description !== '' && <div className={`${css.cardDescription} ${descriptionClassName}`} title={description}>{description}</div>}
      {rows.length > 0 && <MemberRows members={rows} rowClassName={rowClassName} />}
    </>
  )
}

function CollapseButton({
  collapsed,
  collapseLabel,
  className,
  onToggle,
}: {
  collapsed: boolean
  collapseLabel: string
  className: string
  onToggle: () => void
}): React.JSX.Element {
  return (
    <button
      type="button"
      className={className}
      aria-label={collapseLabel}
      aria-expanded={!collapsed}
      title={collapseLabel}
      onClick={(event) => {
        event.stopPropagation()
        onToggle()
      }}
    >
      <Chevron collapsed={collapsed} />
    </button>
  )
}

function standardNodeClass(baseClass: string, certainty: NodeCertainty | undefined, selected: boolean): string {
  return `${css.node} ${baseClass}${certaintySurfaceClass(certainty)}${selected ? ` ${css.selected}` : ''}`
}

/** Process step, state bubble and start/end capsule: one centered label body. */
function LabelledShape({
  nodeId, shape, label, description, selected, dragging, flowState, sources, certainty, memoryMeta, childGraph, onOpenChildGraph,
}: LabelledShapeProps): React.JSX.Element {
  const showDescription = shape !== 'startend' && description !== ''
  const cls = standardNodeClass(`${css.shapeNode} ${CENTERED_SHAPE_CLASS[shape]}`, certainty, selected)
  const meta = { nodeId, sources, certainty, memoryMeta, childGraph, onOpenChildGraph }
  return (
    <NodeFrame className={cls} label={label} dragging={dragging} flowState={flowState} bodyClassName={css.shapeBody ?? ''} meta={meta}>
      <div className={css.shapeTitle} title={label}>{label}</div>
      {showDescription && <div className={css.shapeDescription} title={description}>{description}</div>}
    </NodeFrame>
  )
}

/** Decision diamond: two clip-path layers draw the accent edge; the label stays upright. */
function DecisionNode({
  nodeId, label, selected, dragging, flowState, sources, certainty, memoryMeta, childGraph, onOpenChildGraph,
}: ShapeProps): React.JSX.Element {
  const cls = `${css.decisionNode}${selected ? ` ${css.decisionSelected}` : ''}`
  const meta = { nodeId, sources, certainty, memoryMeta, childGraph, onOpenChildGraph }
  return (
    <NodeFrame
      className={cls}
      label={label}
      dragging={dragging}
      flowState={flowState}
      bodyClassName={css.decisionBody ?? ''}
      beforeBody={(
        <>
          <div className={css.decisionDiamond} aria-hidden="true" />
          <div className={css.decisionFill} aria-hidden="true" />
        </>
      )}
      meta={meta}
    >
      <div className={css.decisionLabel} title={label}><MathInlineText text={label} /></div>
    </NodeFrame>
  )
}

/** UML class card: tinted header, attribute section and method section. */
function ClassNode({
  nodeId, label, description, attributes, methods, selected, dragging, flowState,
  sources, certainty, memoryMeta, childGraph, onOpenChildGraph,
}: ClassShapeProps): React.JSX.Element {
  const attributeRows = memberRows(attributes)
  const methodRows = memberRows(methods)
  const cls = standardNodeClass(`${css.shapeNode} ${css.shapeClass}`, certainty, selected)
  const meta = { nodeId, sources, certainty, memoryMeta, childGraph, onOpenChildGraph }
  return (
    <NodeFrame className={cls} label={label} dragging={dragging} flowState={flowState} bodyClassName={css.memberBody ?? ''}>
      <MemberClassHeader label={label} description={description} meta={meta} />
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
    </NodeFrame>
  )
}

/** ER entity card: tinted header over monospace attribute rows. */
function EntityNode({
  nodeId, label, description, attributes, selected, dragging, flowState, sources, certainty, memoryMeta, childGraph, onOpenChildGraph,
}: MemberShapeProps): React.JSX.Element {
  const rows = memberRows(attributes)
  const cls = standardNodeClass(`${css.shapeNode} ${css.shapeEntity}`, certainty, selected)
  const meta = { nodeId, sources, certainty, memoryMeta, childGraph, onOpenChildGraph }
  return (
    <NodeFrame className={cls} label={label} dragging={dragging} flowState={flowState} bodyClassName={css.memberBody ?? ''}>
      <MemberClassHeader label={label} description={description} meta={meta} />
      {rows.length > 0 && <MemberRows members={rows} rowClassName={css.entityRow ?? ''} />}
    </NodeFrame>
  )
}

/** Use-case actor: a stick figure over its label, with no card chrome at all. */
function ActorNode({
  nodeId, label, selected, dragging, flowState, sources, certainty, memoryMeta, childGraph, onOpenChildGraph,
}: ShapeProps): React.JSX.Element {
  const cls = `${css.actorNode}${selected ? ` ${css.actorSelected}` : ''}`
  const meta = { nodeId, sources, certainty, memoryMeta, childGraph, onOpenChildGraph }
  return (
    <NodeFrame
      className={cls}
      label={label}
      dragging={dragging}
      flowState={flowState}
      bodyClassName={css.actorBody ?? ''}
      leftHandleStyle={{ left: '33%', top: '45%' }}
      rightHandleStyle={{ right: '33%', top: '45%' }}
      meta={meta}
    >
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
    </NodeFrame>
  )
}

/** UML component: neutral card, top-right component icon and attribute rows. */
function ComponentNode({
  nodeId, label, description, attributes, selected, dragging, flowState, sources, certainty, memoryMeta, childGraph, onOpenChildGraph,
}: MemberShapeProps): React.JSX.Element {
  const rows = memberRows(attributes)
  const cls = standardNodeClass(css.shapeComponent ?? '', certainty, selected)
  const meta = { nodeId, sources, certainty, memoryMeta, childGraph, onOpenChildGraph }
  return (
    <NodeFrame className={cls} label={label} dragging={dragging} flowState={flowState} bodyClassName={css.componentBody ?? ''} meta={meta}>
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
    </NodeFrame>
  )
}

/** Database cylinder: full top lid ellipse over straight sides and a convex bottom arc. */
function DatabaseNode({
  nodeId, label, description, attributes, selected, dragging, flowState, sources, certainty, memoryMeta, childGraph, onOpenChildGraph,
}: MemberShapeProps): React.JSX.Element {
  const rows = memberRows(attributes)
  const cls = `${css.databaseNode}${selected ? ` ${css.databaseSelected}` : ''}`
  const meta = { nodeId, sources, certainty, memoryMeta, childGraph, onOpenChildGraph }
  return (
    <NodeFrame
      className={cls}
      label={label}
      dragging={dragging}
      flowState={flowState}
      bodyClassName={css.databaseBody ?? ''}
      leftHandleStyle={{ left: '2%', top: '52%' }}
      rightHandleStyle={{ right: '2%', top: '52%' }}
      topHandleStyle={{ top: '3%' }}
      bottomHandleStyle={{ top: '97%' }}
      beforeBody={(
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
      )}
      meta={meta}
    >
      <DeployLabelBlock
        label={label}
        description={description}
        rows={rows}
        titleClassName={css.databaseTitle ?? ''}
        descriptionClassName={css.databaseDescription ?? ''}
        rowClassName={css.databaseRow ?? ''}
      />
    </NodeFrame>
  )
}

/** Deployment server: crisp rack-mount chassis with top bezel vents and dual status LEDs. */
function ServerNode({
  nodeId, label, description, attributes, selected, dragging, flowState, sources, certainty, memoryMeta, childGraph, onOpenChildGraph,
}: MemberShapeProps): React.JSX.Element {
  const rows = memberRows(attributes)
  const cls = standardNodeClass(`${css.shapeNode} ${css.serverNode}`, certainty, selected)
  const meta = { nodeId, sources, certainty, memoryMeta, childGraph, onOpenChildGraph }
  return (
    <NodeFrame className={cls} label={label} dragging={dragging} flowState={flowState} bodyClassName={css.serverBody ?? ''}>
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
        <DeployLabelBlock
          label={label}
          description={description}
          rows={rows}
          titleClassName={css.serverTitle ?? ''}
          descriptionClassName={css.serverDescription ?? ''}
          rowClassName={css.deployRow ?? ''}
        />
        <NodeMetaStrip {...meta} />
      </div>
    </NodeFrame>
  )
}

/** Deployment cloud: rounded three-arc outline holding the centered label. */
function CloudNode({
  nodeId, label, description, attributes, selected, dragging, flowState, sources, certainty, memoryMeta, childGraph, onOpenChildGraph,
}: MemberShapeProps): React.JSX.Element {
  const rows = memberRows(attributes)
  const cls = `${css.cloudNode}${selected ? ` ${css.cloudSelected}` : ''}`
  const meta = { nodeId, sources, certainty, memoryMeta, childGraph, onOpenChildGraph }
  return (
    <NodeFrame
      className={cls}
      label={label}
      dragging={dragging}
      flowState={flowState}
      bodyClassName={css.cloudBody ?? ''}
      leftHandleStyle={{ left: '16%', top: '52%' }}
      rightHandleStyle={{ right: '14%', top: '52%' }}
      topHandleStyle={{ top: '14%' }}
      bottomHandleStyle={{ top: '94%' }}
    >
      <svg className={css.cloudOutline} viewBox="0 0 220 130" preserveAspectRatio="none" aria-hidden="true" focusable="false">
        <path className={css.cloudShape} vectorEffect="non-scaling-stroke" d="M52 122 A34 34 0 0 1 38 56 A50 50 0 0 1 132 22 A56 56 0 0 1 184 122 Z" />
      </svg>
      <div className={css.cloudContent}>
        <DeployLabelBlock
          label={label}
          description={description}
          rows={rows}
          titleClassName={css.cloudTitle ?? ''}
          descriptionClassName={css.cloudDescription ?? ''}
          rowClassName={css.deployRow ?? ''}
        />
        <NodeMetaStrip {...meta} />
      </div>
    </NodeFrame>
  )
}

/** Display-only node card; data, selection and drag state arrive as props. */
export const GraphNodeView = memo(function GraphNodeView({ id, data, selected, dragging }: NodeProps<GraphNode>): React.JSX.Element {
  const actions = useContext(GraphCanvasActions)
  const flowState = useNodeFlowHighlightState(id)
  const tier = useZoomTier()
  const nodeLabels = getNodeViewLabels()
  const collapsed = data.collapsed === true
  const collapseLabel = collapsed ? nodeLabels.expand() : nodeLabels.collapse()
  const description = data.description?.trim() ?? ''
  const label = data.label
  const shape = data.shape ?? 'card'
  const sources = data.sources
  const certainty = data.certainty
  const memoryMeta = readNodeMemoryMeta(data)
  const masterySummary = resolveStudyMasterySummary(memoryMeta)
  const childGraph = linkedGraphOfData(data)
  const onOpenChildGraph = actions?.openChildGraph
  const toggleCollapsed = useCallback((): void => {
    actions?.patchNode(id, { collapsed: !collapsed })
  }, [actions, collapsed, id])
  const meta: NodeMetaFields = { nodeId: id, sources, certainty, memoryMeta, childGraph, onOpenChildGraph }

  if (tier === 'glyph') {
    const trimmed = label.trim()
    let initial = '·'
    if (trimmed !== '') {
      if (GRAPHEME_SEGMENTER !== undefined) {
        const segment = GRAPHEME_SEGMENTER.segment(trimmed)[Symbol.iterator]().next()
        if (segment.done !== true && segment.value.segment !== '') initial = segment.value.segment
      } else {
        initial = Array.from(trimmed)[0] ?? '·'
      }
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
      <NodeFrame
        className={css.glyphShell ?? ''}
        label={label}
        dragging={dragging}
        flowState={flowState}
        bodyClassName={css.glyphFrame ?? ''}
        leftHandleStyle={{ top: '50%', left: 'calc(50% - 56px)' }}
        rightHandleStyle={{ top: '50%', left: 'calc(50% + 56px)', right: 'auto' }}
      >
        <span className={`${css.seal}${sealGlyph}${sealShape}${selected ? ` ${css.sealSelected}` : ''}`} title={label}>
          {symbol}
        </span>
      </NodeFrame>
    )
  }

  if (tier === 'map') {
    const firstSentence = firstSentenceOf(description)
    const firstClause = firstClauseOf(description)
    const badge = shape === 'card' ? undefined : MAP_BADGES[shape]
    const plaqueShape = shape === 'card' ? '' : ` ${MAP_SHAPE_CLASS[shape] ?? ''}`
    const mapCls = standardNodeClass(`${css.mapNode}${plaqueShape}`, certainty, selected)
    return (
      <NodeFrame className={mapCls} label={label} dragging={dragging} flowState={flowState} bodyClassName={css.mapBody ?? ''} meta={meta}>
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
      </NodeFrame>
    )
  }

  if (shape !== 'card') {
    const sharedShapeProps: ShapeProps = { ...meta, label, selected, dragging, flowState }
    if (shape === 'process' || shape === 'state' || shape === 'startend' || shape === 'usecase') {
      return <LabelledShape {...sharedShapeProps} shape={shape} description={description} />
    }
    if (shape === 'decision') return <DecisionNode {...sharedShapeProps} />
    if (shape === 'class') {
      return <ClassNode {...sharedShapeProps} description={description} attributes={data.attributes} methods={data.methods} />
    }
    if (shape === 'entity') return <EntityNode {...sharedShapeProps} description={description} attributes={data.attributes} />
    if (shape === 'actor') return <ActorNode {...sharedShapeProps} />
    if (shape === 'component') return <ComponentNode {...sharedShapeProps} description={description} attributes={data.attributes} />
    if (shape === 'database') return <DatabaseNode {...sharedShapeProps} description={description} attributes={data.attributes} />
    if (shape === 'server') return <ServerNode {...sharedShapeProps} description={description} attributes={data.attributes} />
    if (shape === 'cloud') return <CloudNode {...sharedShapeProps} description={description} attributes={data.attributes} />
  }

  if (shape === 'sequence') {
    const seqCls = standardNodeClass(css.shapeSequence ?? '', certainty, selected)
    return (
      <NodeFrame className={seqCls} label={label} dragging={dragging} flowState={flowState} bodyClassName={css.sequenceBody ?? ''} meta={meta}>
        <div className={css.sequenceTitle} title={label}><MathInlineText text={label} /></div>
        <SequenceView participants={data.participants ?? []} messages={data.messages ?? []} />
      </NodeFrame>
    )
  }

  const compactCard = !collapsed
    && (sources === undefined || sources.length === 0)
    && certainty === undefined
    && masterySummary === undefined
    && childGraph === undefined
    && description === ''
    && data.mathPlot === undefined
  const cardCls = `${css.node}${compactCard ? ` ${css.nodeCompact}` : ''}${certaintySurfaceClass(certainty)}${selected ? ` ${css.selected}` : ''}`

  return (
    <NodeFrame className={cardCls} label={label} dragging={dragging} flowState={flowState}>
      {compactCard ? (
        <div className={`drag-handle ${css.compactHeader}${dragging ? ` ${css.dragging}` : ''}`}>
          <span className={`${css.statusDot ?? ''}${certaintyDotClass(certainty)}`} aria-hidden="true" />
          <div className={`${css.question} ${css.compactQuestion}`}><MathInlineText text={label} /></div>
          <CollapseButton
            collapsed={collapsed}
            collapseLabel={collapseLabel}
            className={`nodrag nopan ${css.collapse}`}
            onToggle={toggleCollapsed}
          />
        </div>
      ) : (
        <>
          <div className={`drag-handle ${css.header}${dragging ? ` ${css.dragging}` : ''}`}>
            <div className={css.headerLeft}>
              <span className={`${css.statusDot ?? ''}${certaintyDotClass(certainty)}`} aria-hidden="true" />
              <CollapseButton
                collapsed={collapsed}
                collapseLabel={collapseLabel}
                className={`nodrag nopan ${css.collapse}${collapsed ? ` ${css.collapseActive}` : ''}`}
                onToggle={toggleCollapsed}
              />
            </div>
            <NodeMetaStrip {...meta} floating />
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
    </NodeFrame>
  )
})
