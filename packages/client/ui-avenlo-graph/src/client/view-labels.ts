/**
 * Zero-`@xyflow/react` localized view-label registries shared between the lightweight plugin entry
 * (`index.ts`) and lazy-loaded canvas views (`GraphEdgeView`, `GraphFrameView`, `GraphNodeView`, `GraphMathView`).
 */
import type { FrameColor } from '@deepseek-ai/dsh-avenlo-graph/types'
import { zh } from './locales.ts'

/** Localized accessibility and editing copy getters for graph edges, installed at plugin startup. */
export interface EdgeViewLabels {
  deleteEdge: () => string
  deleteEdgeNamed: () => string
  editProperties?: () => string
  doubleClickEditEdge?: () => string
}

/** Localized getters for graph frame chrome, installed once by the owning plugin. */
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

/** Localized badge getters for graph nodes, installed at plugin startup. */
export interface NodeViewLabels {
  verified: () => string
  inferred: () => string
  uncertain: () => string
  sourcesCount: () => string
  collapse: () => string
  expand: () => string
  subgraphBadge: () => string
  openSubgraph: () => string
  studyMasteryError?: () => string
  studyMasteryReview?: () => string
  studyMasteryConsolidating?: () => string
  studyMasterySolid?: () => string
  studyMasteryAria?: () => string
  studyMasteryAriaWithError?: () => string
  studyMasteryAriaNoPct?: () => string
  studyMasteryAriaErrorNoPct?: () => string
}

/** Localized copy getters for embedded mathematical visualization views. */
export interface MathViewLabels {
  surfaceZRange: () => string
  dragOrbit3d: () => string
  plotAria: () => string
  tangentReadout: () => string
  probReadout: () => string
  tangentVar: () => string
}

let edgeLabels: Required<EdgeViewLabels> = {
  deleteEdge: () => zh.deleteEdge,
  deleteEdgeNamed: () => zh.deleteEdgeNamed,
  editProperties: () => zh.editProperties,
  doubleClickEditEdge: () => zh.doubleClickEditEdge,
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

let nodeLabels: Required<NodeViewLabels> = {
  verified: () => zh.certaintyVerified,
  inferred: () => zh.certaintyInferred,
  uncertain: () => zh.certaintyUncertain,
  sourcesCount: () => zh.sourcesCountBadge,
  collapse: () => zh.collapse,
  expand: () => zh.expand,
  subgraphBadge: () => zh.subgraphBadge,
  openSubgraph: () => zh.openLinkedGraph,
  studyMasteryError: () => zh.studyMasteryError,
  studyMasteryReview: () => zh.studyMasteryReview,
  studyMasteryConsolidating: () => zh.studyMasteryConsolidating,
  studyMasterySolid: () => zh.studyMasterySolid,
  studyMasteryAria: () => zh.studyMasteryAria,
  studyMasteryAriaWithError: () => zh.studyMasteryAriaWithError,
  studyMasteryAriaNoPct: () => zh.studyMasteryAriaNoPct,
  studyMasteryAriaErrorNoPct: () => zh.studyMasteryAriaErrorNoPct,
}

let mathLabels: MathViewLabels = {
  surfaceZRange: () => zh.mathSurfaceZRange,
  dragOrbit3d: () => zh.dragOrbit3d,
  plotAria: () => zh.mathPlotAria,
  tangentReadout: () => zh.mathTangentReadout,
  probReadout: () => zh.mathProbReadout,
  tangentVar: () => zh.mathTangentVar,
}

/** Return the active localized getter map for graph edges. */
export function getEdgeViewLabels(): Readonly<Required<EdgeViewLabels>> { return edgeLabels }

/**
 * Install localized copy getters for graph edges.
 * @param next - Locale-bound getter map.
 */
export function setEdgeViewLabels(next: EdgeViewLabels): void {
  edgeLabels = {
    deleteEdge: next.deleteEdge,
    deleteEdgeNamed: next.deleteEdgeNamed,
    editProperties: next.editProperties ?? (() => zh.editProperties),
    doubleClickEditEdge: next.doubleClickEditEdge ?? (() => zh.doubleClickEditEdge),
  }
}

/** Return the active localized getter map for graph frames. */
export function getFrameViewLabels(): Readonly<FrameViewLabels> { return frameLabels }

/**
 * Install localized copy getters for graph frames.
 * @param next - Locale-bound getter map.
 */
export function setFrameViewLabels(next: FrameViewLabels): void { frameLabels = next }

/** Return the active localized getter map for graph nodes. */
export function getNodeViewLabels(): Readonly<Required<NodeViewLabels>> { return nodeLabels }

/**
 * Install localized copy getters for graph nodes.
 * @param next - Locale-bound getter map.
 */
export function setNodeViewLabels(next: NodeViewLabels): void {
  nodeLabels = {
    verified: next.verified,
    inferred: next.inferred,
    uncertain: next.uncertain,
    sourcesCount: next.sourcesCount,
    collapse: next.collapse,
    expand: next.expand,
    subgraphBadge: next.subgraphBadge,
    openSubgraph: next.openSubgraph,
    studyMasteryError: next.studyMasteryError ?? (() => zh.studyMasteryError),
    studyMasteryReview: next.studyMasteryReview ?? (() => zh.studyMasteryReview),
    studyMasteryConsolidating: next.studyMasteryConsolidating ?? (() => zh.studyMasteryConsolidating),
    studyMasterySolid: next.studyMasterySolid ?? (() => zh.studyMasterySolid),
    studyMasteryAria: next.studyMasteryAria ?? (() => zh.studyMasteryAria),
    studyMasteryAriaWithError: next.studyMasteryAriaWithError ?? (() => zh.studyMasteryAriaWithError),
    studyMasteryAriaNoPct: next.studyMasteryAriaNoPct ?? (() => zh.studyMasteryAriaNoPct),
    studyMasteryAriaErrorNoPct: next.studyMasteryAriaErrorNoPct ?? (() => zh.studyMasteryAriaErrorNoPct),
  }
}

/** Return the active localized getter map for graph math visualizations. */
export function getMathViewLabels(): Readonly<MathViewLabels> { return mathLabels }

/**
 * Install localized copy getters for graph math visualizations.
 * @param next - Locale-bound getter map.
 */
export function setMathViewLabels(next: MathViewLabels): void { mathLabels = next }
