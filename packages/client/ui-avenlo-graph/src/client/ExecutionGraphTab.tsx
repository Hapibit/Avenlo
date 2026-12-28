/**
 * Real-time Execution Graph right-sidebar tab:
 * - Compact hairline KPI bar (honest KV-Cache hit rate, steps, tools, duration, parallel subagents, fold-all).
 * - Multi-column interactive graph canvas (SVG causal edges + keyboard-navigable native button cards).
 * - In-place tool-segment capsule folding (`fold:<assistantId>`) preserving global coordinates & viewport.
 * - Bounded detail drawer inspecting tool arguments, results, errors, and timing.
 */
import type {
  SessionBinding,
  SessionEventLikeEntry,
  SessionEventWindow,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { truncateInline } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import {
  IconCheckOutlineRegular,
  IconCopyOutlineRegular,
  useClipboardCopy,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type * as React from 'react'
import {
  formatExecutionGraphTemplate,
  type ExecutionGraphKey,
} from './execution-graph-locales.ts'
import {
  buildExecutionEdgePath,
  foldExecutionCapsuleView,
  foldExecutionGraph,
  layoutExecutionGraph,
  parseTokenUsageProjection,
  type ExecutionBoxRect,
  type ExecutionFoldCapsuleNode,
  type ExecutionGraphEdge,
  type ExecutionGraphNode,
  type ExecutionTokenUsage,
  type ExecutionToolNode,
  type PositionedExecutionNode,
} from './execution-graph-model.ts'
import {
  areViewportRectsEqual,
  cullExecutionGraphView,
  EXECUTION_VIEWPORT_CULL_THRESHOLD,
  measureExecutionViewportRect,
  type ExecutionViewportRect,
} from './execution-graph-viewport.ts'
import css from './ExecutionGraphTab.module.css'

/** Minimal observable source matching DSH's `ObservableSnapshot<T>`. */
export interface ExecutionObservable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

/** Optional bindings injected by the plugin registration or isolated tests. */
export interface ExecutionGraphTabInjected {
  readonly resolveBinding?: ((sessionId: SessionId) => SessionBinding | undefined) | undefined
  readonly subscribeBinding?: ((sessionId: SessionId, listener: () => void) => () => void) | undefined
  readonly eventSource?: ExecutionObservable<SessionEventWindow> | undefined
  readonly tokenUsageSource?: ExecutionObservable<unknown> | undefined
  readonly initialEntries?: readonly SessionEventLikeEntry[] | undefined
  readonly initialTokenUsage?: ExecutionTokenUsage | null | undefined
}

export type ExecutionGraphTabProps =
  PropsRuntime<'sidebar.right.pane.tab'>
  & PropsLocale<'avenloExecutionGraph'>
  & ExecutionGraphTabInjected

type TranslateFn = (key: ExecutionGraphKey, params?: Readonly<Record<string, string | number>>) => string

const EMPTY_WINDOW: SessionEventWindow = {
  entries: [],
  hasMore: false,
  revision: 0,
  change: { kind: 'replace', entries: [] },
}

const ABSENT_EVENT_SOURCE: ExecutionObservable<SessionEventWindow> = {
  getSnapshot: () => EMPTY_WINDOW,
  subscribe: () => () => {},
}

const ABSENT_PROJECTION_SOURCE: ExecutionObservable<unknown> = {
  getSnapshot: () => undefined,
  subscribe: () => () => {},
}

const NOOP_UNSUBSCRIBE = (): void => {}

function localize(
  t: ExecutionGraphTabProps['t'],
  key: ExecutionGraphKey,
  params?: Readonly<Record<string, string | number>>,
): string {
  const raw = t(key, params)
  return params === undefined ? raw : formatExecutionGraphTemplate(raw, params)
}

function formatDurationText(ms: number | null, tr: TranslateFn): string {
  if (ms === null || !Number.isFinite(ms)) return tr('kpiDurationUnknown')
  if (ms < 1000) return tr('durationMs', { ms: Math.round(ms) })
  const totalSec = ms / 1000
  if (totalSec < 60) {
    const rounded = Math.round(totalSec * 10) / 10
    return tr('durationSeconds', { seconds: Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1) })
  }
  const whole = Math.round(totalSec)
  return tr('durationMinutes', { minutes: Math.floor(whole / 60), seconds: whole % 60 })
}

function StatusGlyph({ status }: { readonly status: 'running' | 'done' | 'error' | 'interrupted' }): React.JSX.Element {
  if (status === 'done') {
    return (
      <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        <path d="M2.5 6.2 5 8.7 9.5 3.5" />
      </svg>
    )
  }
  if (status === 'error') {
    return (
      <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true" focusable="false">
        <path d="M3 3l6 6M9 3 3 9" />
      </svg>
    )
  }
  return (
    <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true" focusable="false">
      <circle cx="6" cy="6" r="3.5" />
    </svg>
  )
}

function statusLabelOf(status: 'running' | 'done' | 'error' | 'interrupted', tr: TranslateFn): string {
  if (status === 'running') return tr('statusRunning')
  if (status === 'error') return tr('statusError')
  if (status === 'interrupted') return tr('statusInterrupted')
  return tr('statusDone')
}

function categoryLabelOf(category: ExecutionToolNode['category'], tr: TranslateFn): string {
  if (category === 'subagent') return tr('drawerCategorySubagent')
  if (category === 'workflow') return tr('drawerCategoryWorkflow')
  return tr('drawerCategoryStandard')
}

const DRAWER_FOLD_MAX_CHARS = 400
const DRAWER_FOLD_MAX_LINES = 8
const DRAWER_MAX_FORMATTED_CHARS = 16_000

function clipUtf16Safe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  let end = maxChars - 1
  const code = text.charCodeAt(end - 1)
  if (code >= 0xD800 && code <= 0xDBFF) end -= 1
  return `${text.slice(0, end)}…`
}

function formatDrawerPayload(rawText: string | null): string {
  if (rawText === null || rawText === '') return ''
  const trimmed = rawText.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed === 'object' && parsed !== null) {
        return clipUtf16Safe(JSON.stringify(parsed, null, 2), DRAWER_MAX_FORMATTED_CHARS)
      }
    } catch (error: unknown) {
      if (!(error instanceof SyntaxError)) throw error
    }
  }
  return clipUtf16Safe(rawText, DRAWER_MAX_FORMATTED_CHARS)
}

function DrawerPayloadBlock({
  label,
  rawText,
  blockKind,
  tr,
  isError = false,
}: {
  readonly label: string
  readonly rawText: string | null
  readonly blockKind: 'args' | 'result' | 'error'
  readonly tr: TranslateFn
  readonly isError?: boolean
}): React.JSX.Element {
  const formattedText = useMemo(() => formatDrawerPayload(rawText), [rawText])
  const hasPayload = formattedText.length > 0
  const { copied, onCopy } = useClipboardCopy(formattedText)
  const lineCount = hasPayload ? formattedText.split('\n').length : 0
  const shouldFold = hasPayload && (formattedText.length > DRAWER_FOLD_MAX_CHARS || lineCount > DRAWER_FOLD_MAX_LINES)
  const codeClass = isError ? `${css.drawerCode} ${css.drawerErrorCode}` : css.drawerCode

  return (
    <div className={css.drawerBlock} data-drawer-block={blockKind}>
      <div className={css.drawerBlockHeader}>
        <span className={css.drawerBlockLabel}>{label}</span>
        {hasPayload && (
          <button
            type="button"
            className={css.drawerCopyBtn}
            aria-label={tr('drawerCopyAria', { label })}
            title={copied ? tr('drawerCopied') : tr('drawerCopy')}
            data-drawer-copy={blockKind}
            data-copied={copied ? 'true' : 'false'}
            onClick={onCopy}
          >
            {copied ? <IconCheckOutlineRegular size={13} /> : <IconCopyOutlineRegular size={13} />}
            <span>{copied ? tr('drawerCopied') : tr('drawerCopy')}</span>
          </button>
        )}
      </div>
      {shouldFold ? (
        <details className={css.drawerFold} data-drawer-fold={blockKind}>
          <summary className={css.drawerFoldSummary}>
            <span className={css.drawerFoldPreview}>{truncateInline(formattedText, 88)}</span>
            <span className={css.drawerFoldHint}>
              {tr('drawerFoldSummary', { lines: lineCount, chars: formattedText.length })}
            </span>
          </summary>
          <pre className={codeClass}>{formattedText}</pre>
        </details>
      ) : (
        <pre className={codeClass}>{hasPayload ? formattedText : tr('drawerNoPayload')}</pre>
      )}
    </div>
  )
}

function ExecutionDetailDrawer({
  node,
  tr,
  onClose,
}: {
  readonly node: ExecutionGraphNode
  readonly tr: TranslateFn
  readonly onClose: () => void
}): React.JSX.Element {
  const heading = node.kind === 'tool'
    ? node.name
    : node.kind === 'turn'
      ? (node.steering ? tr('nodeKindSteering') : tr('nodeKindTurn'))
      : tr('nodeKindAssistant')
  const statusText = node.kind === 'turn' ? tr('statusDone') : statusLabelOf(node.status, tr)
  const durationText = node.kind === 'turn' ? tr('kpiDurationUnknown') : formatDurationText(node.durationMs, tr)
  const positionText = node.kind === 'turn'
    ? tr('nodeStepTag', { turn: node.turn, step: 0 })
    : tr('nodeStepTag', { turn: node.turn, step: node.step })

  return (
    <section className={css.drawer} aria-label={tr('drawerAriaLabel')} data-execution-detail-drawer="">
      <div className={css.drawerHeader}>
        <h3 className={css.drawerHeading}>{heading}</h3>
        <button
          type="button"
          className={css.drawerCloseBtn}
          aria-label={tr('drawerClose')}
          title={tr('drawerClose')}
          onClick={onClose}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true" focusable="false">
            <path d="M12 4 4 12M4 4l8 8" />
          </svg>
        </button>
      </div>
      <dl className={css.drawerFacts}>
        <div className={css.drawerFact}>
          <dt>{tr('drawerStatusLabel')}</dt>
          <dd>{statusText}</dd>
        </div>
        {node.kind === 'tool' && (
          <div className={css.drawerFact}>
            <dt>{tr('drawerCategoryLabel')}</dt>
            <dd>{categoryLabelOf(node.category, tr)}</dd>
          </div>
        )}
        <div className={css.drawerFact}>
          <dt>{tr('drawerDurationLabel')}</dt>
          <dd>{durationText}</dd>
        </div>
        <div className={css.drawerFact}>
          <dt>{tr('drawerPositionLabel')}</dt>
          <dd>{positionText}</dd>
        </div>
      </dl>

      {node.kind === 'turn' && (
        <div className={css.drawerBlock}>
          <span className={css.drawerBlockLabel}>{tr('drawerPromptLabel')}</span>
          <pre className={css.drawerCode}>{node.fullText !== '' ? node.fullText : tr('drawerNoPayload')}</pre>
          {node.truncated && <p className={css.drawerTruncated}>{tr('drawerTruncatedNotice')}</p>}
        </div>
      )}

      {node.kind === 'assistant' && (
        <>
          {node.reasoningPreview !== '' && (
            <div className={css.drawerBlock}>
              <span className={css.drawerBlockLabel}>{tr('drawerReasoningLabel')}</span>
              <pre className={css.drawerCode}>{node.reasoningPreview}</pre>
            </div>
          )}
          <div className={css.drawerBlock}>
            <span className={css.drawerBlockLabel}>{tr('drawerPromptLabel')}</span>
            <pre className={css.drawerCode}>{node.textPreview !== '' ? node.textPreview : tr('drawerNoPayload')}</pre>
          </div>
          {node.truncated && <p className={css.drawerTruncated}>{tr('drawerTruncatedNotice')}</p>}
        </>
      )}

      {node.kind === 'tool' && (
        <>
          <DrawerPayloadBlock
            label={tr('drawerArgsLabel')}
            rawText={node.argsPreview}
            blockKind="args"
            tr={tr}
          />
          {node.errorReason !== null && (
            <DrawerPayloadBlock
              label={tr('drawerErrorLabel')}
              rawText={node.errorReason}
              blockKind="error"
              tr={tr}
              isError
            />
          )}
          <DrawerPayloadBlock
            label={tr('drawerResultLabel')}
            rawText={node.resultPreview}
            blockKind="result"
            tr={tr}
          />
          {(node.argsTruncated || node.resultTruncated) && (
            <p className={css.drawerTruncated}>{tr('drawerTruncatedNotice')}</p>
          )}
        </>
      )}
    </section>
  )
}

/** Right-sidebar tab displaying the live Session execution graph and KV-Cache telemetry. */
export function ExecutionGraphTab({
  t,
  sessionId,
  useSessions,
  resolveBinding,
  subscribeBinding,
  eventSource,
  tokenUsageSource,
  initialEntries,
  initialTokenUsage,
}: ExecutionGraphTabProps): React.JSX.Element {
  const tr = useCallback<TranslateFn>((key, params) => localize(t, key, params), [t])
  // Track retention changes in `sessions.list` as a fallback trigger when `subscribeBinding` is omitted.
  useSessions(state => state.byId[sessionId]?.retainedBy)
  const subscribeBindingReady = useCallback(
    (listener: () => void) => subscribeBinding?.(sessionId, listener) ?? NOOP_UNSUBSCRIBE,
    [sessionId, subscribeBinding],
  )
  const readBinding = useCallback(
    () => resolveBinding?.(sessionId),
    [resolveBinding, sessionId],
  )
  const binding = useSyncExternalStore(subscribeBindingReady, readBinding, readBinding)
  const effectiveEventSource = eventSource ?? binding?.eventSource ?? ABSENT_EVENT_SOURCE
  const effectiveTokenSource = tokenUsageSource
    ?? binding?.session.projections.faceOf('tokenUsage')
    ?? ABSENT_PROJECTION_SOURCE

  const subscribeEvents = useCallback(
    (listener: () => void) => effectiveEventSource.subscribe(listener),
    [effectiveEventSource],
  )
  const readEventWindow = useCallback(
    () => effectiveEventSource.getSnapshot(),
    [effectiveEventSource],
  )
  const subscribeTokenUsage = useCallback(
    (listener: () => void) => effectiveTokenSource.subscribe(listener),
    [effectiveTokenSource],
  )
  const readTokenUsage = useCallback(
    () => effectiveTokenSource.getSnapshot(),
    [effectiveTokenSource],
  )

  const eventWindow = useSyncExternalStore(subscribeEvents, readEventWindow, readEventWindow)
  const rawTokenUsage = useSyncExternalStore(subscribeTokenUsage, readTokenUsage, readTokenUsage)
  const activeSubagentCount = useSessions((state) => {
    let count = 0
    for (const row of Object.values(state.byId)) {
      if (row.parentId === sessionId && row.running) count += 1
    }
    return count
  })

  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [viewportRect, setViewportRect] = useState<ExecutionViewportRect | null>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const centeredKeyRef = useRef<string | null>(null)

  useEffect(() => {
    setSelectedNodeId(null)
    setCollapsedIds(new Set())
    setViewportRect(null)
    centeredKeyRef.current = null
  }, [sessionId])

  const entries = eventWindow.entries.length > 0 ? eventWindow.entries : (initialEntries ?? [])
  const tokenUsage = useMemo(
    () => parseTokenUsageProjection(rawTokenUsage) ?? initialTokenUsage ?? null,
    [initialTokenUsage, rawTokenUsage],
  )

  const graph = useMemo(
    () => foldExecutionGraph(entries, { tokenUsage, activeSubagentCount }),
    [activeSubagentCount, entries, tokenUsage],
  )
  const layout = useMemo(() => layoutExecutionGraph(graph), [graph])
  const view = useMemo(
    () => foldExecutionCapsuleView(graph, layout, collapsedIds),
    [collapsedIds, graph, layout],
  )

  const hasCanvas = graph.nodes.length > 0
  const shouldCullViewport = view.visibleNodes.length > EXECUTION_VIEWPORT_CULL_THRESHOLD

  const syncViewportRect = useCallback(() => {
    const next = measureExecutionViewportRect(viewportRef.current)
    setViewportRect(prev => (areViewportRectsEqual(prev, next) ? prev : next))
  }, [])

  useEffect(() => {
    if (view.width <= 0) return
    const key = `${sessionId}:${view.width}`
    if (centeredKeyRef.current === key) return
    const centerMainChain = (): boolean => {
      const el = viewportRef.current
      if (el === null || el.clientWidth <= 0) return false
      el.scrollLeft = Math.max(0, Math.round((view.width - el.clientWidth) / 2))
      centeredKeyRef.current = key
      syncViewportRect()
      return true
    }
    if (centerMainChain()) return
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return
    const rafId = window.requestAnimationFrame(() => {
      centerMainChain()
    })
    return () => { window.cancelAnimationFrame(rafId) }
  }, [sessionId, syncViewportRect, view.width])

  useEffect(() => {
    if (!hasCanvas || !shouldCullViewport) {
      setViewportRect(prev => (prev === null ? prev : null))
      return
    }
    const el = viewportRef.current
    if (el === null) return
    syncViewportRect()
    let rafId: number | null = null
    const scheduleSync = (): void => {
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        if (rafId !== null) return
        rafId = window.requestAnimationFrame(() => {
          rafId = null
          syncViewportRect()
        })
        return
      }
      syncViewportRect()
    }
    el.addEventListener('scroll', scheduleSync, { passive: true })
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(scheduleSync) : null
    observer?.observe(el)
    return () => {
      el.removeEventListener('scroll', scheduleSync)
      observer?.disconnect()
      if (rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId)
      }
    }
  }, [hasCanvas, sessionId, shouldCullViewport, syncViewportRect])

  const toolCountByAssistant = useMemo(() => {
    const counts = new Map<string, number>()
    for (const node of graph.nodes) {
      if (node.kind === 'tool' && node.assistantId !== undefined) {
        counts.set(node.assistantId, (counts.get(node.assistantId) ?? 0) + 1)
      }
    }
    return counts
  }, [graph.nodes])

  const foldableSet = useMemo(() => new Set(view.foldableAssistantIds), [view.foldableAssistantIds])
  const allFoldableCollapsed = view.foldableAssistantIds.length > 0
    && view.foldableAssistantIds.every(id => collapsedIds.has(id))

  const toggleAssistantFold = useCallback((assistantId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev)
      if (next.has(assistantId)) next.delete(assistantId)
      else next.add(assistantId)
      return next
    })
  }, [])

  const toggleFoldAll = useCallback(() => {
    setCollapsedIds((prev) => {
      if (view.foldableAssistantIds.length === 0) return prev
      const shouldExpand = view.foldableAssistantIds.every(id => prev.has(id))
      return shouldExpand ? new Set() : new Set(view.foldableAssistantIds)
    })
  }, [view.foldableAssistantIds])

  const selectedNode = useMemo(
    () => (selectedNodeId === null ? undefined : graph.nodes.find(node => node.id === selectedNodeId)),
    [graph.nodes, selectedNodeId],
  )

  useEffect(() => {
    if (selectedNodeId !== null && (selectedNode === undefined || view.hiddenIds.has(selectedNodeId))) {
      setSelectedNodeId(null)
    }
  }, [selectedNode, selectedNodeId, view.hiddenIds])

  const handleRootKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && selectedNodeId !== null) {
      event.stopPropagation()
      setSelectedNodeId(null)
    }
  }, [selectedNodeId])

  const boxById = useMemo(() => {
    const map = new Map<string, ExecutionBoxRect>()
    for (const item of view.visibleNodes) map.set(item.id, item)
    for (const capsule of view.capsules) map.set(capsule.id, capsule)
    return map
  }, [view.capsules, view.visibleNodes])

  const renderView = useMemo(
    () => cullExecutionGraphView(view, boxById, shouldCullViewport ? viewportRect : null),
    [boxById, shouldCullViewport, view, viewportRect],
  )

  const { kpi } = graph
  const kvDisplay = kpi.kvCache.hitPercentText === null
    ? tr('kpiKvCacheUnknown')
    : tr('kpiKvCachePercent', { percent: kpi.kvCache.hitPercentText })
  const kvTooltip = kpi.kvCache.billedInputTokens > 0
    ? tr('kpiKvCacheTooltip', { read: kpi.kvCache.cacheReadTokens, billed: kpi.kvCache.billedInputTokens })
    : tr('kpiKvCacheUnknownTooltip')
  const toolsTitle = tr('kpiToolsBreakdown', {
    done: kpi.doneTools,
    running: kpi.runningTools,
    error: kpi.errorTools,
  })

  const renderNodeCard = (positioned: PositionedExecutionNode): React.JSX.Element => {
    const { node } = positioned
    const selected = selectedNodeId === node.id
    const isRunning = node.kind !== 'turn' && node.status === 'running'
    const isFoldableAssistant = node.kind === 'assistant' && foldableSet.has(node.id)
    const childToolCount = node.kind === 'assistant' ? (toolCountByAssistant.get(node.id) ?? 0) : 0
    const isCollapsed = collapsedIds.has(node.id)

    const kindText = node.kind === 'turn'
      ? (node.steering ? tr('nodeKindSteering') : tr('nodeKindTurn'))
      : node.kind === 'assistant'
        ? tr('nodeKindAssistant')
        : tr('nodeKindTool')

    const titleText = node.kind === 'tool'
      ? node.name
      : node.kind === 'turn'
        ? (node.label !== '' ? node.label : tr('drawerNoPayload'))
        : (node.label !== '' ? node.label : (node.callIds.length > 0 ? tr('nodeEmptyAssistant') : tr('nodeKindAssistant')))

    const metaText = node.kind === 'turn'
      ? tr('nodeStepTag', { turn: node.turn, step: 0 })
      : node.kind === 'assistant'
        ? (node.callIds.length > 0
          ? tr('nodeToolCountTag', { count: node.callIds.length })
          : tr('nodeStepTag', { turn: node.turn, step: node.step }))
        : formatDurationText(node.durationMs, tr)

    return (
      <div
        key={positioned.id}
        className={css.nodeWrap}
        style={{
          left: `${positioned.x}px`,
          top: `${positioned.y}px`,
          width: `${positioned.width}px`,
          height: `${positioned.height}px`,
        }}
        data-execution-node-id={positioned.id}
        data-execution-x={positioned.x}
        data-execution-y={positioned.y}
      >
        <div
          className={css.nodeShell}
          data-node-kind={node.kind}
          data-status={node.kind === 'turn' ? 'done' : node.status}
          data-selected={selected ? 'true' : 'false'}
        >
          {isRunning && <span className={css.runningRing} aria-hidden="true" />}
          <button
            type="button"
            className={css.nodeCard}
            aria-pressed={selected}
            onClick={() => { setSelectedNodeId(current => (current === node.id ? null : node.id)) }}
          >
            <span className={css.nodeTopRow}>
              <span className={css.nodeKindTag}>
                {kindText}
                {node.kind === 'tool' && node.category === 'subagent' && (
                  <span className={css.nodeCategoryTag}>{tr('nodeBadgeSubagent')}</span>
                )}
                {node.kind === 'tool' && node.category === 'workflow' && (
                  <span className={css.nodeCategoryTag}>{tr('nodeBadgeWorkflow')}</span>
                )}
              </span>
              {node.kind === 'tool' ? (
                <span className={css.nodeStatusText} data-status={node.status}>
                  <StatusGlyph status={node.status} />
                  <span>{statusLabelOf(node.status, tr)}</span>
                </span>
              ) : (
                <span className={css.nodeMeta}>{metaText}</span>
              )}
            </span>
            <span className={css.nodeTopRow}>
              <span className={css.nodeTitle}>{titleText}</span>
              {node.kind === 'tool' && <span className={css.nodeMeta}>{metaText}</span>}
            </span>
          </button>
          {isFoldableAssistant && (
            <div className={css.nodeFooter}>
              <button
                type="button"
                className={css.segmentFoldBtn}
                data-fold-toggle={node.id}
                aria-expanded={!isCollapsed}
                aria-label={isCollapsed
                  ? tr('expandSegment', { count: childToolCount })
                  : tr('foldSegment', { count: childToolCount })}
                onClick={() => { toggleAssistantFold(node.id) }}
              >
                {isCollapsed
                  ? tr('expandSegment', { count: childToolCount })
                  : tr('foldSegment', { count: childToolCount })}
              </button>
            </div>
          )}
        </div>
      </div>
    )
  }

  const renderCapsule = (capsule: ExecutionFoldCapsuleNode): React.JSX.Element => {
    const metaStatus = capsule.errorCount > 0
      ? tr('capsuleMetaError', { count: capsule.errorCount })
      : capsule.runningCount > 0
        ? tr('capsuleMetaRunning', { count: capsule.runningCount })
        : tr('capsuleMetaDone')
    const durationText = capsule.totalDurationMs > 0
      ? formatDurationText(capsule.totalDurationMs, tr)
      : tr('kpiDurationUnknown')

    return (
      <div
        key={capsule.id}
        className={css.nodeWrap}
        style={{
          left: `${capsule.x}px`,
          top: `${capsule.y}px`,
          width: `${capsule.width}px`,
          height: `${capsule.height}px`,
        }}
        data-execution-capsule-id={capsule.id}
        data-execution-x={capsule.x}
        data-execution-y={capsule.y}
      >
        <button
          type="button"
          className={css.capsuleCard}
          aria-expanded={false}
          aria-label={tr('expandSegment', { count: capsule.toolCount })}
          onClick={() => { toggleAssistantFold(capsule.assistantId) }}
        >
          <span className={css.nodeTopRow}>
            <span className={css.nodeKindTag}>{tr('capsuleTitle', { count: capsule.toolCount })}</span>
            <span className={css.nodeMeta}>{durationText}</span>
          </span>
          <span className={css.nodeTopRow}>
            <span className={css.nodeTitle}>{metaStatus}</span>
            <span className={css.nodeMeta}>{tr('expandSegment', { count: capsule.toolCount })}</span>
          </span>
        </button>
      </div>
    )
  }

  const closeDetailDrawer = useCallback(() => {
    setSelectedNodeId(null)
  }, [])

  return (
    <div
      className={css.root}
      data-avenlo-execution-graph=""
      data-session-id={sessionId}
      onKeyDown={handleRootKeyDown}
    >
      <header className={css.kpiHeader} aria-label={tr('kpiRegionLabel')}>
        <div className={css.kpiGrid}>
          <div className={css.kpiItem} title={kvTooltip} data-kpi="kv-cache">
            <span className={css.kpiLabel}>{tr('kpiKvCacheLabel')}</span>
            <span className={css.kpiValueRow}>
              <span data-kpi-value="kv-cache">{kvDisplay}</span>
            </span>
          </div>
          <div className={css.kpiItem} data-kpi="steps">
            <span className={css.kpiLabel}>{tr('kpiStepsLabel')}</span>
            <span className={css.kpiValueRow} data-kpi-value="steps">{kpi.totalSteps}</span>
          </div>
          <div className={css.kpiItem} title={toolsTitle} data-kpi="tools">
            <span className={css.kpiLabel}>{tr('kpiToolsLabel')}</span>
            <span className={css.kpiValueRow}>
              <span data-kpi-value="tools">{kpi.totalTools}</span>
              {kpi.totalTools > 0 && (
                <span className={css.kpiSubtext}>{toolsTitle}</span>
              )}
            </span>
          </div>
          <div className={css.kpiItem} data-kpi="duration">
            <span className={css.kpiLabel}>{tr('kpiDurationLabel')}</span>
            <span className={css.kpiValueRow} data-kpi-value="duration">
              {formatDurationText(kpi.totalDurationMs, tr)}
            </span>
          </div>
          {(kpi.parallelSubagents > 0 || kpi.totalSubagentCalls > 0) && (
            <div className={css.kpiItem} data-kpi="subagents">
              <span className={css.kpiLabel}>{tr('kpiSubagentsLabel')}</span>
              <span className={css.kpiValueRow} data-kpi-value="subagents">
                {tr('kpiSubagentsValue', { count: kpi.parallelSubagents })}
              </span>
            </div>
          )}
        </div>
        <button
          type="button"
          className={css.foldAllBtn}
          data-fold-all-btn=""
          disabled={view.foldableAssistantIds.length === 0}
          aria-pressed={allFoldableCollapsed}
          onClick={toggleFoldAll}
        >
          {allFoldableCollapsed ? tr('expandAllDense') : tr('foldAllDense')}
        </button>
      </header>

      <div className={css.body}>
        {graph.nodes.length === 0 ? (
          <div className={css.emptyState} data-execution-empty="">
            <h2 className={css.emptyTitle}>{tr('emptyTitle')}</h2>
            <p className={css.emptyDescription}>{tr('emptyDescription')}</p>
          </div>
        ) : (
          <div
            ref={viewportRef}
            className={css.viewport}
            role="region"
            aria-label={tr('canvasAriaLabel')}
            data-execution-viewport=""
          >
            <div
              className={css.stage}
              style={{ width: `${view.width}px`, height: `${view.height}px` }}
              data-execution-canvas=""
              data-canvas-width={view.width}
              data-canvas-height={view.height}
            >
              <svg
                className={css.edges}
                width={view.width}
                height={view.height}
                viewBox={`0 0 ${view.width} ${view.height}`}
                aria-hidden="true"
                focusable="false"
              >
                {renderView.edges.map((edge: ExecutionGraphEdge) => {
                  const source = boxById.get(edge.source)
                  const target = boxById.get(edge.target)
                  if (source === undefined || target === undefined) return null
                  return (
                    <path
                      key={edge.id}
                      className={css.edgePath}
                      data-edge-kind={edge.kind}
                      d={buildExecutionEdgePath(source, target)}
                    />
                  )
                })}
              </svg>
              {renderView.nodes.map(renderNodeCard)}
              {renderView.capsules.map(renderCapsule)}
            </div>
          </div>
        )}
        {selectedNode !== undefined && (
          <ExecutionDetailDrawer
            node={selectedNode}
            tr={tr}
            onClose={closeDetailDrawer}
          />
        )}
      </div>
    </div>
  )
}
