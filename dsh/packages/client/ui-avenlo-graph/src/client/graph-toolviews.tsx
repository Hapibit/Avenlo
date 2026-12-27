/**
 * Four compact, zero-`@xyflow/react` chat `tool.call.toolview` cards for Avenlo Graph tools:
 * `avenlo_graph_read`, `avenlo_graph_write`, `avenlo_graph_patch`, and `avenlo_graph_read_material`.
 * Strictly strips raw `.graph.json` dumps, `ops[]` JSON, pretty-printed payloads, and 64-char SHA-256 hashes.
 */
import { memo, useCallback, type ComponentType, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import {
  AvenloKeyValueCard,
  type AvenloKeyValueField,
  type AvenloKeyValueListItem,
  type AvenloToolStatus,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import {
  Button,
  IconDeliverDocRegular,
  IconEditOutlineRegular,
  IconFilesDiffOutlineRegular,
  IconRightUpOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { GraphIcon } from './GraphIcon.tsx'
import {
  extractGraphToolError,
  formatCompactBytes,
  graphPathBasename,
  parseGraphMaterialSummary,
  parseGraphPatchSummary,
  parseGraphReadSummary,
  parseGraphWriteSummary,
  resolveGraphToolStatus,
  type GraphMaterialExcerptItem,
  type GraphPatchSummary,
  type GraphToolCallPhase,
} from './graph-toolview-parsers.ts'
import { formatGraphToolTemplate, type GraphToolviewKey } from './locales/graph-toolviews.ts'
import css from './graph-toolviews.module.css'

/** Structural disclosure hook shape supplied by `tool.call.toolview`. */
export type GraphToolUseDisclosure = () => {
  readonly expanded: boolean
  readonly setExpanded: (open: boolean) => void
  readonly toggle: () => void
}

/** Shared props received by each `avenlo_graph_*` chat toolview component. */
export type GraphToolCallViewProps = GraphToolCallPhase & {
  readonly useDisclosure: GraphToolUseDisclosure
  readonly callId: string
  readonly toolName: string
  readonly cwd?: string | undefined
  readonly home?: string | undefined
  readonly openFile?: ((path: string) => void) | undefined
  readonly inspect?: (() => void) | undefined
  readonly t: (key: GraphToolviewKey, params?: Readonly<Record<string, string | number>>) => string
}

type TranslateFn = (key: GraphToolviewKey, params?: Readonly<Record<string, string | number>>) => string

function createTranslator(t: GraphToolCallViewProps['t']): TranslateFn {
  return (key, params) => {
    const raw = t(key, params)
    return params === undefined ? raw : formatGraphToolTemplate(raw, params)
  }
}

function statusLabelFor(status: AvenloToolStatus, tr: TranslateFn): string {
  if (status === 'preparing') return tr('toolStatusPreparing')
  if (status === 'running') return tr('toolStatusRunning')
  if (status === 'error') return tr('toolStatusError')
  if (status === 'stopped') return tr('toolStatusStopped')
  return tr('toolStatusDone')
}

function isActiveStatus(status: AvenloToolStatus): boolean {
  return status === 'preparing' || status === 'running'
}

function errorTextFor(props: GraphToolCallViewProps, status: AvenloToolStatus, tr: TranslateFn): string | undefined {
  if (status !== 'error' || props.phase !== 'result') return undefined
  return extractGraphToolError(props.block, tr('toolErrorFallback'))
}

function joinParts(parts: readonly (string | undefined)[]): string | undefined {
  const visible = parts.filter((item): item is string => item !== undefined && item.length > 0)
  return visible.length > 0 ? visible.join(' · ') : undefined
}

function stopMousePropagation(event: MouseEvent<HTMLSpanElement>): void {
  event.stopPropagation()
}

function stopKeyboardPropagation(event: KeyboardEvent<HTMLSpanElement>): void {
  event.stopPropagation()
}

function OpenGraphFileButton({
  path,
  openFile,
  label,
}: {
  readonly path: string | undefined
  readonly openFile: ((target: string) => void) | undefined
  readonly label: string
}): ReactNode {
  const handleClick = useCallback(() => {
    if (path !== undefined && openFile !== undefined) openFile(path)
  }, [openFile, path])

  if (path === undefined || openFile === undefined) return undefined
  return (
    <span className={css.actionWrap} onClick={stopMousePropagation} onKeyDown={stopKeyboardPropagation}>
      <Button
        variant="outline"
        size="sm"
        className={css.openFileBtn}
        icon={<IconRightUpOutlineRegular size={12} />}
        onClick={handleClick}
        aria-label={label}
        data-graph-tool-open-file={path}
      >
        {label}
      </Button>
    </span>
  )
}

function formatReadCounts(
  nodeCount: number | undefined,
  edgeCount: number | undefined,
  frameCount: number | undefined,
  tr: TranslateFn,
): string | undefined {
  if (nodeCount === undefined || edgeCount === undefined) return undefined
  if (frameCount !== undefined && frameCount > 0) {
    return tr('toolReadCountsWithFrames', { nodes: nodeCount, edges: edgeCount, frames: frameCount })
  }
  return tr('toolReadCounts', { nodes: nodeCount, edges: edgeCount })
}

function buildPatchBreakdown(parsed: GraphPatchSummary, tr: TranslateFn): string | undefined {
  const segments: string[] = []
  if (parsed.addNodes > 0) segments.push(tr('toolPatchAddNodes', { count: parsed.addNodes }))
  if (parsed.updateCount > 0) segments.push(tr('toolPatchUpdateNodes', { count: parsed.updateCount }))
  if (parsed.removeNodes > 0) segments.push(tr('toolPatchRemoveNodes', { count: parsed.removeNodes }))
  if (parsed.addEdges > 0) segments.push(tr('toolPatchAddEdges', { count: parsed.addEdges }))
  if (parsed.removeEdges > 0) segments.push(tr('toolPatchRemoveEdges', { count: parsed.removeEdges }))
  if (parsed.setMeta > 0) segments.push(tr('toolPatchSetMeta', { count: parsed.setMeta }))
  if (segments.length > 0) return segments.join(' · ')
  const opCount = parsed.appliedCount ?? parsed.totalOps
  return opCount > 0 ? tr('toolPatchOpsCount', { count: opCount }) : undefined
}

function mapMaterialItem(entry: GraphMaterialExcerptItem, tr: TranslateFn): AvenloKeyValueListItem {
  let statusMeta: string | undefined
  let tone: AvenloKeyValueListItem['tone'] = 'neutral'
  if (entry.status === 'missing') {
    statusMeta = tr('toolMaterialMissing')
    tone = 'error'
  } else if (entry.status === 'unavailable') {
    statusMeta = tr('toolMaterialUnavailable')
    tone = 'warn'
  } else if (entry.status === 'truncated') {
    statusMeta = tr('toolMaterialTruncated')
    tone = 'warn'
  }
  let title: string
  if (entry.isAttachment) {
    title = entry.title !== undefined ? `${tr('toolMaterialAttachment')}: ${entry.title}` : tr('toolMaterialAttachment')
  } else {
    title = entry.title ?? tr('toolMaterialFallbackSource')
  }
  let detail = entry.detail
  if (detail === undefined && entry.status === 'binary' && entry.bytes !== undefined) {
    detail = tr('toolMaterialBinaryNote', { size: formatCompactBytes(entry.bytes) })
  }
  return {
    title,
    meta: joinParts([entry.meta, statusMeta]),
    detail,
    tone,
  }
}

/**
 * Compact `tool.call.toolview` card for `avenlo_graph_read`.
 * Displays clean path, node/edge/frame counts, and optional summary while stripping raw `.graph.json` dumps and SHA-256 hashes.
 * @param props - Tool call stage props and localized translator.
 * @returns Memoized graph read card element.
 */
export const GraphReadToolView = memo(function GraphReadToolView(props: GraphToolCallViewProps) {
  const { expanded, toggle } = props.useDisclosure()
  const tr = createTranslator(props.t)
  const status = resolveGraphToolStatus(props)
  const parsed = parseGraphReadSummary(props, props.cwd)
  const countsText = formatReadCounts(parsed.nodeCount, parsed.edgeCount, parsed.frameCount, tr)
  const baseName = graphPathBasename(parsed.displayPath)
  const summary = isActiveStatus(status)
    ? joinParts([baseName, tr('toolReadReading')])
    : joinParts([baseName, countsText])

  const fields: AvenloKeyValueField[] = []
  if (parsed.displayPath !== undefined) fields.push({ label: tr('toolFieldPath'), value: parsed.displayPath, mono: true })
  if (parsed.graphName !== undefined) fields.push({ label: tr('toolFieldGraphName'), value: parsed.graphName })
  if (parsed.graphType !== undefined) fields.push({ label: tr('toolFieldGraphType'), value: parsed.graphType })
  if (countsText !== undefined) fields.push({ label: tr('toolFieldCounts'), value: countsText })
  if (status === 'done') {
    const modeLabel = parsed.summaryOnly ? tr('toolModeSummaryIndex') : tr('toolModeFull')
    const modeValue = parsed.originalBytes !== undefined
      ? `${modeLabel} (${formatCompactBytes(parsed.originalBytes)})`
      : modeLabel
    fields.push({ label: tr('toolFieldSummaryMode'), value: modeValue })
  }

  let note: string | undefined
  if (status === 'stopped') note = tr('toolStoppedHint')
  else if (parsed.truncated) note = tr('toolTruncatedHint')

  return (
    <AvenloKeyValueCard
      toolName="avenlo_graph_read"
      icon={<GraphIcon size={15} />}
      title={tr('toolReadTitle')}
      summary={summary}
      status={status}
      statusLabel={statusLabelFor(status, tr)}
      fields={fields}
      note={note}
      errorText={errorTextFor(props, status, tr)}
      headerAccessory={<OpenGraphFileButton path={parsed.rawPath} openFile={props.openFile} label={tr('toolOpenFile')} />}
      inspect={props.inspect}
      inspectLabel={tr('toolInspectLabel')}
      open={expanded}
      onToggle={toggle}
    />
  )
})

/**
 * Compact `tool.call.toolview` card for `avenlo_graph_write`.
 * Summarizes path, written node/edge counts, and parent-link indicator while stripping full graph JSON and hashes.
 * @param props - Tool call stage props and localized translator.
 * @returns Memoized graph write card element.
 */
export const GraphWriteToolView = memo(function GraphWriteToolView(props: GraphToolCallViewProps) {
  const { expanded, toggle } = props.useDisclosure()
  const tr = createTranslator(props.t)
  const status = resolveGraphToolStatus(props)
  const parsed = parseGraphWriteSummary(props, props.cwd)
  const baseName = graphPathBasename(parsed.displayPath)
  const hasCounts = parsed.nodeCount !== undefined && parsed.edgeCount !== undefined
  const writeCounts = hasCounts
    ? tr('toolWriteSummary', { nodes: parsed.nodeCount, edges: parsed.edgeCount })
    : undefined
  const hasParentLink = parsed.parentPath !== undefined || parsed.parentNodeId !== undefined
  const linkedTag = hasParentLink ? tr('toolWriteLinkedTag') : undefined
  const summary = isActiveStatus(status)
    ? joinParts([baseName, tr('toolWriteWriting')])
    : joinParts([baseName, writeCounts, linkedTag])

  const fields: AvenloKeyValueField[] = []
  if (parsed.displayPath !== undefined) fields.push({ label: tr('toolFieldPath'), value: parsed.displayPath, mono: true })
  if (parsed.graphName !== undefined) fields.push({ label: tr('toolFieldGraphName'), value: parsed.graphName })
  if (writeCounts !== undefined) {
    const detailedCounts = parsed.frameCount !== undefined && parsed.frameCount > 0
      ? tr('toolReadCountsWithFrames', { nodes: parsed.nodeCount ?? 0, edges: parsed.edgeCount ?? 0, frames: parsed.frameCount })
      : writeCounts
    fields.push({ label: tr('toolFieldCounts'), value: detailedCounts })
  }
  if (hasParentLink) {
    let parentDisplay = parsed.parentPath ?? parsed.parentNodeId ?? tr('toolWriteLinkedTag')
    if (parsed.parentPath !== undefined && parsed.parentNodeId !== undefined) {
      parentDisplay = tr('toolWriteParentDetail', { parent: parsed.parentPath, nodeId: parsed.parentNodeId })
    }
    fields.push({ label: tr('toolFieldParentLink'), value: parentDisplay, mono: true })
  }

  return (
    <AvenloKeyValueCard
      toolName="avenlo_graph_write"
      icon={<IconEditOutlineRegular size={15} />}
      title={tr('toolWriteTitle')}
      summary={summary}
      status={status}
      statusLabel={statusLabelFor(status, tr)}
      fields={fields}
      note={status === 'stopped' ? tr('toolStoppedHint') : undefined}
      errorText={errorTextFor(props, status, tr)}
      headerAccessory={<OpenGraphFileButton path={parsed.rawPath} openFile={props.openFile} label={tr('toolOpenFile')} />}
      inspect={props.inspect}
      inspectLabel={tr('toolInspectLabel')}
      open={expanded}
      onToggle={toggle}
    />
  )
})

/**
 * Compact `tool.call.toolview` card for `avenlo_graph_patch`.
 * Shows operation breakdown and resulting node/edge totals while stripping raw `ops[]` JSON and hashes.
 * @param props - Tool call stage props and localized translator.
 * @returns Memoized graph patch card element.
 */
export const GraphPatchToolView = memo(function GraphPatchToolView(props: GraphToolCallViewProps) {
  const { expanded, toggle } = props.useDisclosure()
  const tr = createTranslator(props.t)
  const status = resolveGraphToolStatus(props)
  const parsed = parseGraphPatchSummary(props, props.cwd)
  const baseName = graphPathBasename(parsed.displayPath)
  const breakdown = buildPatchBreakdown(parsed, tr)
  const totalsText = parsed.totalNodes !== undefined && parsed.totalEdges !== undefined
    ? tr('toolPatchTotals', { nodes: parsed.totalNodes, edges: parsed.totalEdges })
    : undefined
  const summary = isActiveStatus(status)
    ? joinParts([baseName, breakdown ?? tr('toolPatchPatching')])
    : joinParts([baseName, breakdown, totalsText])

  const fields: AvenloKeyValueField[] = []
  if (parsed.displayPath !== undefined) fields.push({ label: tr('toolFieldPath'), value: parsed.displayPath, mono: true })
  if (breakdown !== undefined) fields.push({ label: tr('toolFieldChanges'), value: breakdown })
  if (totalsText !== undefined) fields.push({ label: tr('toolFieldResultTotals'), value: totalsText })
  if (parsed.prunedEdges > 0) {
    fields.push({ label: tr('toolFieldPrunedEdges'), value: tr('toolPatchPruned', { count: parsed.prunedEdges }) })
  }

  return (
    <AvenloKeyValueCard
      toolName="avenlo_graph_patch"
      icon={<IconFilesDiffOutlineRegular size={15} />}
      title={tr('toolPatchTitle')}
      summary={summary}
      status={status}
      statusLabel={statusLabelFor(status, tr)}
      fields={fields}
      note={status === 'stopped' ? tr('toolStoppedHint') : undefined}
      errorText={errorTextFor(props, status, tr)}
      headerAccessory={<OpenGraphFileButton path={parsed.rawPath} openFile={props.openFile} label={tr('toolOpenFile')} />}
      inspect={props.inspect}
      inspectLabel={tr('toolInspectLabel')}
      open={expanded}
      onToggle={toggle}
    />
  )
})

/**
 * Compact `tool.call.toolview` card for `avenlo_graph_read_material`.
 * Highlights target node label and clean source/attachment excerpts while stripping raw pretty-printed JSON.
 * @param props - Tool call stage props and localized translator.
 * @returns Memoized node material card element.
 */
export const GraphReadMaterialToolView = memo(function GraphReadMaterialToolView(props: GraphToolCallViewProps) {
  const { expanded, toggle } = props.useDisclosure()
  const tr = createTranslator(props.t)
  const status = resolveGraphToolStatus(props)
  const parsed = parseGraphMaterialSummary(props, props.cwd)
  const nodeDisplay = parsed.label ?? parsed.nodeId
  const sourcesTag = parsed.sourceCount > 0
    ? tr('toolMaterialSourcesCount', { count: parsed.sourceCount })
    : undefined
  const summary = isActiveStatus(status)
    ? joinParts([nodeDisplay, tr('toolMaterialReading')])
    : joinParts([nodeDisplay, sourcesTag])

  const fields: AvenloKeyValueField[] = []
  if (nodeDisplay !== undefined) fields.push({ label: tr('toolFieldNode'), value: nodeDisplay })
  if (parsed.displayPath !== undefined) fields.push({ label: tr('toolFieldPath'), value: parsed.displayPath, mono: true })
  if (parsed.kind !== undefined) fields.push({ label: tr('toolFieldNodeKind'), value: parsed.kind })

  const items = parsed.items.map(entry => mapMaterialItem(entry, tr))
  const note = joinParts([
    status === 'stopped' ? tr('toolStoppedHint') : undefined,
    parsed.description,
    parsed.contentExcerpt,
    parsed.sourcesTruncated ? tr('toolMaterialMoreSources') : undefined,
  ])

  return (
    <AvenloKeyValueCard
      toolName="avenlo_graph_read_material"
      icon={<IconDeliverDocRegular size={15} />}
      title={tr('toolMaterialTitle')}
      summary={summary}
      status={status}
      statusLabel={statusLabelFor(status, tr)}
      fields={fields}
      items={items}
      note={note}
      errorText={errorTextFor(props, status, tr)}
      headerAccessory={<OpenGraphFileButton path={parsed.rawPath} openFile={props.openFile} label={tr('toolOpenFile')} />}
      inspect={props.inspect}
      inspectLabel={tr('toolInspectLabel')}
      open={expanded}
      onToggle={toggle}
    />
  )
})

/** Wire tool registrations mounted onto the Cordis `'tool.call.toolview'` keyed slot. */
export const GRAPH_TOOLVIEW_REGISTRATIONS: readonly {
  readonly key: 'avenlo_graph_read' | 'avenlo_graph_write' | 'avenlo_graph_patch' | 'avenlo_graph_read_material'
  readonly component: ComponentType<GraphToolCallViewProps>
}[] = [
  { key: 'avenlo_graph_read', component: GraphReadToolView },
  { key: 'avenlo_graph_write', component: GraphWriteToolView },
  { key: 'avenlo_graph_patch', component: GraphPatchToolView },
  { key: 'avenlo_graph_read_material', component: GraphReadMaterialToolView },
]
