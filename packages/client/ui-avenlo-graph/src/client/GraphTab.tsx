/** Avenlo right-side React Flow workbench: shared per-Session store, 3-way merge, layered frames, and citations. */
import type { GraphAttachmentRef, GraphSummaryItem } from '@deepseek-ai/dsh-avenlo-graph/types'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  addEdge, applyEdgeChanges, applyNodeChanges, Background, BackgroundVariant, ConnectionMode,
  MarkerType, MiniMap, ReactFlow, ReactFlowProvider, SelectionMode,
  useReactFlow, useStore,
  type Connection, type EdgeChange, type FinalConnectionState, type NodeChange,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type DragEvent } from 'react'
import type * as React from 'react'
import { GraphCanvasActions, GraphFlowHighlightContext, type GraphFlowHighlight } from './canvas-actions.ts'
import { SelectionToolbar, ZoomBar } from './GraphChrome.tsx'
import type { EdgeRoutingMode } from './edge-path.ts'
import { downloadGraphPng, downloadGraphSvg } from './export-image.ts'
import {
  buildGraphExportArtifact,
  type GraphExportAction,
  type GraphExportDocument,
  type GraphExportSvgTheme,
} from './graph-export.ts'
import { EdgeRoutingContext, GraphEdgeView } from './GraphEdgeView.tsx'
import { NodeMenu } from './GraphMenu.tsx'
import { GraphNodeView } from './GraphNodeView.tsx'
import { GraphSearch } from './GraphSearch.tsx'
import { searchGraph } from './search.ts'
import {
  fromGraph, GRAPH_ATTACHMENT_EXTENSION_PATTERN, isFrameNode, isMaterialNode,
  linkedWorkspaceGraph, MAX_GRAPH_ATTACHMENT_BYTES, nextGraphId, parseGraph,
  type AnyGraphNode, type EdgeKind, type GraphEdge, type GraphFrameData, type GraphFrameNode,
  type GraphMaterialData, type GraphMaterialNode, type GraphNodeData, type NodeShape,
} from './graph.ts'
import { frameMembers, projectCollapsedFrames } from './frames.ts'
import { GraphFrameView } from './GraphFrameView.tsx'
import { GraphMaterialView } from './GraphMaterialView.tsx'
import { GraphReader, type ReaderMaterial } from './GraphReader.tsx'
import { draftInSession, sendToSession } from './session-send.ts'
import {
  clearPendingDistillContext,
  clearPendingDistillContextFromEvent,
  DISTILL_GRAPH_CLEAR_EVENT,
  DISTILL_GRAPH_EVENT,
  formatDistillMergeDraft,
  getPendingDistillContext,
  recordPendingDistillContext,
  subscribePendingDistillContext,
} from './distill-context.ts'
import { useGraphSessionStore } from './session-store.ts'
import { describeSelection } from './selection.ts'
import { buildSelectionState } from './selection-state.ts'
import { selectionResult, type GraphSelectionRemote } from './selection-remote.ts'
import { SendMenu, type SendIntent } from './SendMenu.tsx'
import { ShapeMenu } from './ShapeMenu.tsx'
import { TemplateMenu } from './TemplateMenu.tsx'
import { templateGraph, type DiagramTemplateId } from './templates.ts'
import {
  classifyFile, encodeGraphAttachment, isProbablyUrl,
  makeFile, makeLink, makeNote, storedGraphAttachment, type DroppedMaterial,
} from './material.ts'
import type { GraphKey } from './locales.ts'
import {
  applySelectionArrangement,
  AUTO_SAVE_DEBOUNCE_MS,
  buildExpandSubgraphDraft,
  buildGraphHierarchyTree,
  buildInteractiveExplainDraft,
  buildPracticeDraft,
  buildSendTargetGroups,
  buildShapeNode,
  cloneGraphSelection,
  collectPracticeScope,
  computeAutoLayoutGraph,
  computeBreadcrumbAncestors,
  computeFlowHighlight,
  computeViewNodes,
  defaultWorkspaceGraphPath,
  detachRemovedParents,
  FIT_DELAY,
  FIT_VIEW_OPTIONS,
  formatAskSelectionDraft,
  formatStatus,
  friendlyGraphTitle,
  isImeComposing,
  isSafeGraphRelPath,
  mergeGraphSummaries,
  NARROW_WORKBENCH_MAX_PX,
  PICKER_ACCEPT,
  readEffectiveContainerWidth,
  readInspectorPreference,
  resolveRenameTargetPath,
  shapeLabelKey,
  slugifyGraphStem,
  stripGraphExt,
  writeInspectorPreference,
  type PickerWindow,
  type RenameTarget,
  type TrailStep,
} from './graph-tab-helpers.ts'
import { GraphEdgeInspector, GraphInspector, type GraphInspectorNodePatch } from './GraphInspector.tsx'
import { GraphBreadcrumb, GraphToolbar, GraphToolbarOverlays } from './GraphToolbar.tsx'
import css from './GraphTab.module.css'

type GraphTabProps = PropsRuntime<'sidebar.right.pane.tab'> & PropsLocale<'avenloGraph'> & {
  selection?: GraphSelectionRemote | undefined
  managedWrites?: boolean | undefined
}

interface GraphCanvasProps {
  t: (key: GraphKey) => string
  sessionId: string
  useSessions: GraphTabProps['useSessions']
  useWorkspaces: GraphTabProps['useWorkspaces']
  selection?: GraphSelectionRemote | undefined
  managedWrites?: boolean | undefined
}

interface GraphSendMenuHostProps {
  x: number
  y: number
  t: (key: GraphKey) => string
  sessionId: string
  sendBoundEdit: boolean
  targetId: string
  useSessions: GraphTabProps['useSessions']
  useWorkspaces: GraphTabProps['useWorkspaces']
  onTargetChange: (sessionId: string) => void
  onPick: (intent: SendIntent) => void
  onClose: () => void
}

function GraphSendMenuHost({
  x,
  y,
  t,
  sessionId,
  sendBoundEdit,
  targetId,
  useSessions,
  useWorkspaces,
  onTargetChange,
  onPick,
  onClose,
}: GraphSendMenuHostProps): React.JSX.Element {
  const sessions = useSessions(state => state)
  const workspaces = useWorkspaces(state => state)
  const sendGroups = useMemo(
    () => buildSendTargetGroups(sessions, workspaces, sessionId, t),
    [sessions, workspaces, sessionId, t],
  )
  return (
    <SendMenu
      x={x}
      y={y}
      labels={{
        title: t('sendMenuTitle'),
        target: t('sendTarget'),
        targetPlaceholder: t('sendTargetPlaceholder'),
        noSessions: t('sendNoSessions'),
        ask: t('sendAsk'),
        edit: t(sendBoundEdit ? 'sendBoundEdit' : 'sendEdit'),
      }}
      groups={sendGroups}
      targetId={targetId}
      onTargetChange={onTargetChange}
      onPick={onPick}
      onClose={onClose}
    />
  )
}

const nodeTypes = { graph: GraphNodeView, frame: GraphFrameView, material: GraphMaterialView }
const edgeTypes = { smoothstep: GraphEdgeView }
const isAborted = (signal: AbortSignal): boolean => signal.aborted

/** Shared canvas surface mounted inside both `GraphTab` and `GraphPanel`. */
export function GraphCanvas({ t, sessionId, useSessions, useWorkspaces, selection, managedWrites }: GraphCanvasProps): React.JSX.Element {
  const fieldIdPrefix = useId()
  const [sessionState, store] = useGraphSessionStore(sessionId, t('fileName'), managedWrites ? undefined : selection)
  const {
    nodes, edges, fileName, dirty,
    history, future, externalText, conflictDetails, conflictPreview, status: statusNotice,
  } = sessionState
  const canUndo = history.length > 0
  const canRedo = future.length > 0
  const {
    fitView, getViewport, setViewport, screenToFlowPosition, setCenter, viewportInitialized, zoomIn, zoomOut,
  } = useReactFlow<AnyGraphNode, GraphEdge>()

  const [autoSaveSaving, setAutoSaveSaving] = useState(false)
  const autoSaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const inFlightAutoSave = useRef<Promise<void> | undefined>(undefined)
  const lastCoEditNoticeAtRef = useRef<number>(0)
  const rpcAbortRef = useRef<AbortController | null>(null)
  const linkRequest = useRef<AbortController | undefined>(undefined)
  useEffect(() => {
    const controller = new AbortController()
    rpcAbortRef.current = controller
    return () => {
      controller.abort()
      linkRequest.current?.abort()
    }
  }, [selection, sessionId])
  const rpcSignal = useCallback((): AbortSignal => {
    if (rpcAbortRef.current === null) {
      rpcAbortRef.current = new AbortController()
    }
    return rpcAbortRef.current.signal
  }, [])

  const emitGraphExploredSignal = useCallback((options: {
    readonly callId: string
    readonly topic?: string
    readonly detail?: string
    readonly throttle?: boolean
  }): void => {
    if (typeof window === 'undefined' || typeof CustomEvent !== 'function') return
    try {
      const now = Date.now()
      if (options.throttle === true) {
        if (now - lastCoEditNoticeAtRef.current < 2_000) return
        lastCoEditNoticeAtRef.current = now
      }
      const topic = (options.topic ?? '').replace(/\s+/gu, ' ').trim().slice(0, 32) || '右侧思维图'
      const detail = (options.detail ?? '').replace(/\s+/gu, ' ').trim().slice(0, 160)
      window.dispatchEvent(new CustomEvent('avenlo-explain:reaction', {
        detail: {
          sessionId,
          callId: options.callId,
          kind: 'explored',
          topic,
          ...(fileName.trim().length > 0 ? { title: fileName.trim().slice(0, 48) } : {}),
          ...(detail.length > 0 ? { detail } : {}),
          timestamp: now,
        },
      }))
    } catch {
      // Learning signal broadcast degrades silently when listeners or CustomEvent are unavailable.
    }
  }, [fileName, sessionId])

  const notifyGraphCoEdited = useCallback((summary: string): void => {
    emitGraphExploredSignal({
      callId: 'graph-coedit',
      topic: '右侧思维图',
      detail: summary,
      throttle: true,
    })
  }, [emitGraphExploredSignal])

  const pendingDistill = useSyncExternalStore(
    subscribePendingDistillContext,
    () => getPendingDistillContext(sessionId),
    () => getPendingDistillContext(sessionId),
  )

  const dismissPendingDistill = useCallback((targetSessionId: string): void => {
    clearPendingDistillContext(targetSessionId)
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(DISTILL_GRAPH_CLEAR_EVENT, {
        detail: { sessionId: targetSessionId },
      }))
    }
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onDistillGraph = (event: Event): void => {
      if ('detail' in event) {
        recordPendingDistillContext((event as CustomEvent<unknown>).detail)
      }
    }
    const onDistillGraphClear = (event: Event): void => {
      if ('detail' in event) {
        clearPendingDistillContextFromEvent((event as CustomEvent<unknown>).detail)
      }
    }
    window.addEventListener(DISTILL_GRAPH_EVENT, onDistillGraph)
    window.addEventListener(DISTILL_GRAPH_CLEAR_EVENT, onDistillGraphClear)
    return () => {
      window.removeEventListener(DISTILL_GRAPH_EVENT, onDistillGraph)
      window.removeEventListener(DISTILL_GRAPH_CLEAR_EVENT, onDistillGraphClear)
    }
  }, [])

  const cancelAutoSaveTimer = useCallback(() => {
    if (autoSaveTimer.current !== undefined) {
      clearTimeout(autoSaveTimer.current)
      autoSaveTimer.current = undefined
    }
  }, [])

  useEffect(() => () => { cancelAutoSaveTimer() }, [cancelAutoSaveTimer])

  const executeWorkspaceAutoSave = useCallback(async (): Promise<void> => {
    if (inFlightAutoSave.current !== undefined) {
      await inFlightAutoSave.current.catch(() => {})
      return
    }
    const current = store.getState()
    if (
      !current.dirty
      || current.workspaceFilePath === undefined
      || current.workspaceId === undefined
      || current.externalText !== undefined
      || selection === undefined
      || current.status?.key === 'externalConflict'
      || current.status?.key === 'saveFailed'
      || current.status?.key === 'workspaceRebind'
      || current.status?.key === 'workspaceTargetExists'
      || store.isDragging()
    ) {
      return
    }
    const signal = rpcSignal()
    const taskRef: { current?: Promise<void> } = {}
    const task = (async () => {
      setAutoSaveSaving(true)
      try {
        const outcome = await store.saveToWorkspace({ remote: selection, signal })
        if (isAborted(signal)) return
        if (outcome.status === 'saved') {
          if (!store.getState().dirty) {
            store.setStatus({ key: 'autoSaveSaved' })
          }
        }
      } catch (error: unknown) {
        if (isAborted(signal)) return
        if (
          error instanceof Error
          && error.message.includes('expected_hash')
          && store.getState().externalText === undefined
        ) {
          const failedState = store.getState()
          const targetPath = failedState.workspaceFilePath
          const targetWorkspace = failedState.workspaceId
          let resolvedViaStore = false
          if (targetPath !== undefined) {
            try {
              const disk = await selectionResult(selection.readGraph(sessionId, targetPath, signal))
              if (isAborted(signal)) return
              const latest = store.getState()
              if (latest.workspaceFilePath !== targetPath || latest.workspaceId !== targetWorkspace) {
                return
              }
              if (targetWorkspace !== undefined && disk.workspaceId !== targetWorkspace) {
                store.setStatus({ key: 'workspaceRebind' })
                return
              }
              const normalizedPath = disk.filePath.replaceAll('\\', '/')
              const slash = normalizedPath.lastIndexOf('/')
              const diskFileName = slash >= 0 ? normalizedPath.slice(slash + 1) : normalizedPath
              const outcome = store.receiveExternalGraph(disk.text, {
                fileName: diskFileName,
                workspaceFilePath: disk.filePath,
                ...(disk.workspaceId === undefined ? {} : { workspaceId: disk.workspaceId }),
                sha256: disk.sha256,
              })
              if (outcome === 'conflict') {
                store.setStatus({ key: 'externalConflict' })
                resolvedViaStore = true
              } else if (outcome === 'merged' || outcome === 'adopted') {
                resolvedViaStore = true
              }
            } catch {
              if (isAborted(signal)) return
              // Fall back to externalConflict status below when disk read fails.
            }
          }
          if (!resolvedViaStore) {
            store.setStatus({ key: 'externalConflict' })
          }
        }
      } finally {
        if (inFlightAutoSave.current === taskRef.current) {
          inFlightAutoSave.current = undefined
        }
        setAutoSaveSaving(false)
      }
    })()
    taskRef.current = task
    inFlightAutoSave.current = task
    await task.catch(() => {})
  }, [rpcSignal, selection, sessionId, store])

  const flushSave = useCallback(async (): Promise<void> => {
    cancelAutoSaveTimer()
    if (inFlightAutoSave.current !== undefined) {
      await inFlightAutoSave.current.catch(() => {})
    }
    await executeWorkspaceAutoSave().catch(() => {})
  }, [cancelAutoSaveTimer, executeWorkspaceAutoSave])

  const draggingNow = nodes.some(node => node.dragging === true)
  useEffect(() => {
    if (
      !dirty
      || sessionState.workspaceFilePath === undefined
      || sessionState.workspaceId === undefined
      || externalText !== undefined
      || selection === undefined
      || statusNotice?.key === 'externalConflict'
      || statusNotice?.key === 'saveFailed'
      || statusNotice?.key === 'workspaceRebind'
      || statusNotice?.key === 'workspaceTargetExists'
      || draggingNow
      || autoSaveSaving
    ) {
      cancelAutoSaveTimer()
      return
    }
    cancelAutoSaveTimer()
    autoSaveTimer.current = setTimeout(() => {
      autoSaveTimer.current = undefined
      void executeWorkspaceAutoSave().catch(() => {})
    }, AUTO_SAVE_DEBOUNCE_MS)
    return () => {
      cancelAutoSaveTimer()
    }
  }, [
    autoSaveSaving,
    cancelAutoSaveTimer,
    dirty,
    draggingNow,
    edges,
    executeWorkspaceAutoSave,
    externalText,
    nodes,
    selection,
    sessionState.documentMeta,
    sessionState.workspaceFilePath,
    sessionState.workspaceId,
    statusNotice?.key,
  ])

  const carriedMeta = useMemo(() => {
    for (const node of nodes) {
      const carried = node.data.carried
      if (carried !== undefined && (carried.parentGraph !== undefined || carried.parentNodeId !== undefined)) {
        return carried
      }
    }
    return undefined
  }, [nodes])

  const parentGraphPath = useMemo(
    () => isSafeGraphRelPath(
      sessionState.documentMeta.parentGraph ?? carriedMeta?.parentGraph ?? sessionState.baseGraph?.parentGraph,
    ),
    [carriedMeta?.parentGraph, sessionState.baseGraph?.parentGraph, sessionState.documentMeta.parentGraph],
  )

  const parentNodeId = useMemo(() => {
    const raw = sessionState.documentMeta.parentNodeId
      ?? carriedMeta?.parentNodeId
      ?? sessionState.baseGraph?.parentNodeId
    const trimmed = raw?.trim()
    return trimmed !== undefined && trimmed !== '' ? trimmed : undefined
  }, [carriedMeta?.parentNodeId, sessionState.baseGraph?.parentNodeId, sessionState.documentMeta.parentNodeId])

  const seedCarriedForEmptyCanvas = useCallback((): Pick<GraphNodeData, 'carried'> => {
    const current = store.getState()
    if (current.nodes.length > 0 || parentGraphPath === undefined) return {}
    const baseName = current.baseGraph?.name
    const baseType = current.graphType
    return {
      carried: {
        ...(baseName === undefined ? {} : { name: baseName }),
        ...(baseType === undefined ? {} : { graphType: baseType }),
        parentGraph: parentGraphPath,
        ...(parentNodeId === undefined ? {} : { parentNodeId }),
      },
    }
  }, [parentGraphPath, parentNodeId, store])

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const [graphSummaries, setGraphSummaries] = useState<GraphSummaryItem[]>([])
  const [routingMode, setRoutingMode] = useState<EdgeRoutingMode>('orthogonal')
  const [graphMenu, setGraphMenu] = useState<{ x: number; y: number } | undefined>(undefined)
  const graphButtonRef = useRef<HTMLButtonElement>(null)
  const searchButtonRef = useRef<HTMLButtonElement>(null)
  const sessionActionLockRef = useRef(false)
  const [renameTarget, setRenameTarget] = useState<RenameTarget | undefined>(undefined)
  const [renaming, setRenaming] = useState(false)
  const [trail, setTrail] = useState<TrailStep[]>([])
  const linkedNode = nodes.find(node => node.selected === true)
  const linkedGraph = linkedNode === undefined ? undefined : linkedWorkspaceGraph(linkedNode)

  const listWorkspaceGraphs = useCallback((): void => {
    const signal = rpcSignal()
    if (selection?.listGraphSummaries !== undefined) {
      void selectionResult(selection.listGraphSummaries(sessionId, signal))
        .then((items) => { if (!signal.aborted && mountedRef.current) setGraphSummaries([...items]) })
        .catch(() => {
          if (signal.aborted) return
          const fallbackRequest = selection.listFiles?.(sessionId, signal)
          if (fallbackRequest === undefined) {
            if (mountedRef.current) setGraphSummaries([])
            return
          }
          void fallbackRequest.then((paths) => {
            if (signal.aborted || !mountedRef.current) return
            setGraphSummaries(paths.map(filePath => ({ filePath, nodeCount: 0, edgeCount: 0, updatedAt: 0 })))
          }).catch(() => { if (!signal.aborted && mountedRef.current) setGraphSummaries([]) })
        })
      return
    }
    const request = selection?.listFiles?.(sessionId, signal)
    void request?.then((paths) => {
      if (signal.aborted || !mountedRef.current) return
      setGraphSummaries(paths.map(filePath => ({ filePath, nodeCount: 0, edgeCount: 0, updatedAt: 0 })))
    }).catch(() => { if (!signal.aborted && mountedRef.current) setGraphSummaries([]) })
  }, [rpcSignal, selection, sessionId])

  useEffect(() => {
    if (selection === undefined || parentGraphPath === undefined) return
    listWorkspaceGraphs()
  }, [listWorkspaceGraphs, parentGraphPath, selection])

  const openLinkedGraph = useCallback(async (
    path: string,
    navigation: 'down' | 'back' | 'switch' = 'down',
    parentIndex?: number,
    explicitFocusNodeId?: string,
  ): Promise<void> => {
    if (selection === undefined) return
    const ownerSignal = rpcSignal()
    await flushSave()
    if (ownerSignal.aborted) return
    linkRequest.current?.abort()
    const request = new AbortController()
    linkRequest.current = request
    const from = store.getState()
    store.rememberWorkspaceViewport(getViewport())
    try {
      await store.openLinkedWorkspaceGraph(path, selection, request.signal)
      if (request.signal.aborted || store.getState().workspaceFilePath !== path) return
      setReaderId(undefined)
      if (navigation === 'down' && from.workspaceFilePath !== undefined) {
        const focus = explicitFocusNodeId ?? from.nodes.find(node => node.selected)?.id
        const previous: TrailStep = {
          id: nextGraphId('tr'),
          path: from.workspaceFilePath,
          ...(focus === undefined ? {} : { focus }),
        }
        setTrail(items => [...items, previous].slice(-32))
      } else if (navigation === 'back') {
        const trailIdx = parentIndex !== undefined && parentIndex >= 0
          ? parentIndex
          : trail.findIndex(item => item.path === path)
        const focus = explicitFocusNodeId ?? (trailIdx >= 0 ? trail[trailIdx]?.focus : trail.at(-1)?.focus)
        if (focus !== undefined) {
          store.setNodes(items => items.map(node => ({ ...node, selected: node.id === focus })), { persist: false })
          store.setEdges(items => items.map(edge => ({ ...edge, selected: false })), { persist: false })
        }
        setTrail(items => (trailIdx >= 0 ? items.slice(0, trailIdx) : []))
      } else if (navigation === 'switch') {
        setTrail([])
      }
    } catch {
      if (!request.signal.aborted) store.setStatus({ key: 'openFailed' })
    } finally {
      if (linkRequest.current === request) linkRequest.current = undefined
    }
  }, [flushSave, getViewport, rpcSignal, selection, store, trail])

  const openLinkedGraphRef = useRef(openLinkedGraph)
  openLinkedGraphRef.current = openLinkedGraph

  const createChildGraphForSelected = useCallback(async (explicitNodeId?: string): Promise<void> => {
    if (sessionActionLockRef.current || selection?.createChildGraph === undefined) return
    const initialNodes = store.getState().nodes
    const targetNode = explicitNodeId !== undefined
      ? initialNodes.find(node => node.id === explicitNodeId)
      : initialNodes.find(node => node.selected === true)
    if (targetNode === undefined || isMaterialNode(targetNode)) return
    sessionActionLockRef.current = true
    const signal = rpcSignal()
    try {
      await flushSave()
      if (isAborted(signal)) return
      const current = store.getState()
      if (current.workspaceFilePath === undefined || current.externalText !== undefined) return
      const childNameInput = targetNode.data.label.trim() || targetNode.id
      try {
        const created = await selectionResult(
          selection.createChildGraph(sessionId, current.workspaceFilePath, targetNode.id, childNameInput, signal),
        )
        if (isAborted(signal)) return
        store.rememberWorkspaceViewport(getViewport())
        store.loadSynchronizedText(created.parent.text, current.fileName, {
          workspaceFilePath: created.parent.filePath,
          workspaceId: created.parent.workspaceId,
          sha256: created.parent.sha256,
          preserveHistory: true,
        })
        store.flush(true)
        setTrail(items => [
          ...items,
          { id: nextGraphId('tr'), path: created.parent.filePath, focus: targetNode.id },
        ].slice(-32))
        const parsedChildName = parseGraph(created.child.text)?.name?.trim()
        const fallbackChildName = created.child.filePath.split('/').at(-1) ?? created.child.filePath
        const nextDisplayName = parsedChildName !== undefined && parsedChildName !== ''
          ? parsedChildName
          : fallbackChildName
        store.loadSynchronizedText(created.child.text, nextDisplayName, {
          workspaceFilePath: created.child.filePath,
          workspaceId: created.child.workspaceId,
          sha256: created.child.sha256,
        })
        setReaderId(undefined)
        listWorkspaceGraphs()
        store.setStatus({ key: 'childGraphCreated' })
      } catch {
        if (!isAborted(signal)) store.setStatus({ key: 'saveFailed' })
      }
    } finally {
      sessionActionLockRef.current = false
    }
  }, [flushSave, getViewport, listWorkspaceGraphs, rpcSignal, selection, sessionId, store])

  const mergedGraphSummaries = useMemo(
    () => mergeGraphSummaries(graphSummaries, store.workspaceGraphPaths(), linkedGraph, sessionState.workspaceFilePath),
    [graphSummaries, linkedGraph, sessionState.workspaceFilePath, store],
  )

  const breadcrumbAncestors = useMemo(
    () => computeBreadcrumbAncestors({
      mergedGraphSummaries,
      parentGraphPath,
      parentNodeId,
      workspaceFilePath: sessionState.workspaceFilePath,
      trail,
      peekMeta: path => store.peekWorkspaceGraphMeta(path),
      sessionFallback: t('sessionGraphFallback'),
    }),
    [mergedGraphSummaries, parentGraphPath, parentNodeId, sessionState.workspaceFilePath, store, t, trail],
  )

  const immediateParent = breadcrumbAncestors.at(-1)

  const treeGraphSummaries = useMemo(
    () => buildGraphHierarchyTree(mergedGraphSummaries, (item) => {
      const raw = item.parentGraph ?? (
        item.filePath === sessionState.workspaceFilePath
          ? parentGraphPath
          : store.peekWorkspaceGraphMeta(item.filePath)?.parentGraph
      )
      return isSafeGraphRelPath(raw)
    }),
    [mergedGraphSummaries, parentGraphPath, sessionState.workspaceFilePath, store],
  )

  const displayTitle = useMemo(
    () => friendlyGraphTitle(sessionState.documentMeta.name, fileName, sessionState.workspaceFilePath, t('sessionGraphFallback')),
    [fileName, sessionState.documentMeta.name, sessionState.workspaceFilePath, t],
  )

  const openRenameDialog = useCallback((item?: GraphSummaryItem) => {
    const targetPath = item?.filePath ?? sessionState.workspaceFilePath
    const current = store.getState()
    const baseTitle = item !== undefined
      ? friendlyGraphTitle(item.name, item.filePath, item.filePath, t('sessionGraphFallback'))
      : friendlyGraphTitle(current.documentMeta.name, current.fileName, current.workspaceFilePath, t('sessionGraphFallback'))
    const initialStem = targetPath !== undefined
      ? slugifyGraphStem(stripGraphExt(targetPath), t('untitledGraphStem'))
      : slugifyGraphStem(baseTitle, t('untitledGraphStem'))
    setRenameTarget({
      ...(targetPath === undefined ? {} : { path: targetPath }),
      name: baseTitle,
      stem: initialStem,
      ...(targetPath !== undefined && targetPath === current.workspaceFilePath && current.lastWriteSha256 !== undefined
        ? { hash: current.lastWriteSha256 }
        : {}),
      ...(current.workspaceId === undefined ? {} : { workspaceId: current.workspaceId }),
      stemTouched: false,
    })
    setGraphMenu(undefined)
  }, [sessionState.workspaceFilePath, store, t])

  const submitRenameDialog = useCallback(async () => {
    if (renameTarget === undefined || renaming) return
    const trimmedName = renameTarget.name.trim()
    if (trimmedName === '') return
    if (renameTarget.path === undefined || selection?.renameGraph === undefined) {
      store.renameLocalTitle(trimmedName)
      setRenameTarget(undefined)
      return
    }
    const nextRelPath = resolveRenameTargetPath(renameTarget.path, renameTarget.stem, t('untitledGraphStem'))
    setRenaming(true)
    const signal = rpcSignal()
    try {
      const renamed = await selectionResult(selection.renameGraph(
        sessionId,
        renameTarget.path,
        trimmedName,
        nextRelPath,
        renameTarget.hash,
        renameTarget.workspaceId,
        signal,
      ))
      if (signal.aborted) return
      if (store.getState().workspaceFilePath === renameTarget.path) {
        store.applyWorkspaceRename(renamed)
      } else {
        setGraphSummaries(prev => prev.map(item => (
          item.filePath === renamed.previousPath
            ? { ...item, filePath: renamed.filePath, name: renamed.name, updatedAt: Date.now() }
            : item
        )))
        store.setStatus({ key: 'renameSaved' })
      }
      listWorkspaceGraphs()
      setRenameTarget(undefined)
    } catch {
      if (!signal.aborted) store.setStatus({ key: 'renameFailed' })
    } finally {
      setRenaming(false)
    }
  }, [listWorkspaceGraphs, renameTarget, renaming, rpcSignal, selection, sessionId, store, t])

  const fitTimer = useRef<number | undefined>(undefined)
  const fitWhenSettled = useCallback(() => {
    window.clearTimeout(fitTimer.current)
    fitTimer.current = window.setTimeout(() => {
      void fitView(FIT_VIEW_OPTIONS)
      fitTimer.current = window.setTimeout(() => { void fitView(FIT_VIEW_OPTIONS) }, 320)
    }, FIT_DELAY)
  }, [fitView])
  useEffect(() => () => { window.clearTimeout(fitTimer.current) }, [])

  useEffect(
    () => store.bindViewportReader(() => (viewportInitialized ? getViewport() : undefined)),
    [getViewport, store, viewportInitialized],
  )

  // A write can load the store before its tab mounts. Each viewport still needs to fit that revision.
  const fitRevision = store.fitRevision
  const activeWorkspacePath = sessionState.workspaceFilePath
  useEffect(() => {
    if (!viewportInitialized) return
    void activeWorkspacePath
    const saved = store.workspaceViewport()
    if (saved !== undefined) {
      window.clearTimeout(fitTimer.current)
      void setViewport(saved)
    } else if (fitRevision > 0) fitWhenSettled()
  }, [activeWorkspacePath, fitWhenSettled, fitRevision, setViewport, store, viewportInitialized])

  const zoom = useStore(state => state.transform[2])
  const graphKey = useCallback((key: GraphKey) => t(key), [t])
  const [menu, setMenu] = useState<{ x: number; y: number; nodeId: string } | undefined>(undefined)
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [hitIndex, setHitIndex] = useState(0)
  const [readerId, setReaderId] = useState<string | undefined>(undefined)
  const [shapeMenu, setShapeMenu] = useState<{ x: number; y: number } | undefined>(undefined)
  const [exportMenu, setExportMenu] = useState<{ x: number; y: number } | undefined>(undefined)
  const [moreMenu, setMoreMenu] = useState<{ x: number; y: number } | undefined>(undefined)
  const exportButtonRef = useRef<HTMLButtonElement>(null)
  const moreButtonRef = useRef<HTMLButtonElement>(null)
  const exportStatusTimerRef = useRef<number | undefined>(undefined)
  const canExport = nodes.length > 0
  useEffect(() => {
    if (!canExport) setExportMenu(undefined)
  }, [canExport])
  useEffect(() => () => {
    if (exportStatusTimerRef.current !== undefined) {
      window.clearTimeout(exportStatusTimerRef.current)
      exportStatusTimerRef.current = undefined
    }
  }, [])
  const [narrowWorkbench, setNarrowWorkbench] = useState<boolean>(() => {
    const initialWidth = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1024
    return initialWidth <= NARROW_WORKBENCH_MAX_PX
  })
  const [inspectorCollapsed, setInspectorCollapsed] = useState<boolean>(() =>
    readInspectorPreference(
      (typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1024) <= NARROW_WORKBENCH_MAX_PX,
    ),
  )
  const narrowWorkbenchRef = useRef(narrowWorkbench)
  narrowWorkbenchRef.current = narrowWorkbench
  const updateInspectorCollapsed = useCallback((collapsed: boolean) => {
    setInspectorCollapsed(collapsed)
    writeInspectorPreference(narrowWorkbenchRef.current, collapsed)
  }, [])
  const [showGuide, setShowGuide] = useState(() => {
    try { return localStorage.getItem('avenlo.guide.seen') === null } catch { return false }
  })
  const [templateMenu, setTemplateMenu] = useState<{ x: number; y: number } | undefined>(undefined)
  const [edgeMenu, setEdgeMenu] = useState<{ x: number; y: number; edgeId: string } | undefined>(undefined)
  const edgeLabelHistory = useRef(false)
  const inspectorHistory = useRef(false)
  const [workspaceSavePath, setWorkspaceSavePath] = useState<string | undefined>(undefined)
  const [workspaceSaving, setWorkspaceSaving] = useState(false)
  const [pendingReplace, setPendingReplace] = useState<{ run: () => void } | undefined>(undefined)
  const [sendMenu, setSendMenu] = useState<{ x: number; y: number } | undefined>(undefined)
  const [sendTargetId, setSendTargetId] = useState<string>(sessionId)
  const currentSessionTitle = useSessions(state => state.byId[sessionId as SessionId]?.title)
  const sendTargetTitle = useSessions(state => state.byId[sendTargetId as SessionId]?.title)
  const sendBoundEdit = sendTargetId === sessionId && sessionState.workspaceFilePath !== undefined && sessionState.workspaceId !== undefined
  const hits = useMemo(() => (query.trim() === '' ? [] : searchGraph(nodes, query)), [nodes, query])
  const hitIds = useMemo(() => new Set(hits.map(hit => hit.nodeId)), [hits])
  const activeHitId = hits[hitIndex]?.nodeId
  const materials = useMemo(() => nodes.filter(isMaterialNode), [nodes])
  const readerIndex = materials.findIndex(node => node.id === readerId)
  const readerNode = readerIndex >= 0 ? materials[readerIndex] : undefined
  const originalAttachment = storedGraphAttachment(readerNode?.data.carried?.node?.attachment)
  const downloadAttachment = async (): Promise<void> => {
    if (originalAttachment === undefined || selection?.readAttachment === undefined) return
    const signal = rpcSignal()
    try {
      const original = await selectionResult(selection.readAttachment(sessionId, originalAttachment, signal))
      if (signal.aborted) return
      const url = URL.createObjectURL(new Blob([original.data], { type: 'application/octet-stream' }))
      const link = document.createElement('a')
      link.href = url
      link.download = original.name
      link.click()
      window.setTimeout(() => { URL.revokeObjectURL(url) }, 0)
    } catch {
      if (!signal.aborted) store.setStatus({ key: 'attachmentFailed' })
    }
  }
  const readerMaterial: ReaderMaterial | undefined = readerNode === undefined ? undefined : {
    id: readerNode.id,
    label: readerNode.data.label,
    material: readerNode.data.material,
    ...(readerNode.data.content === undefined ? {} : { content: readerNode.data.content }),
    ...(readerNode.data.href === undefined ? {} : { href: readerNode.data.href }),
    ...(readerNode.data.fileName === undefined ? {} : { fileName: readerNode.data.fileName }),
    ...(readerNode.data.mime === undefined ? {} : { mime: readerNode.data.mime }),
  }

  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null)
  const projected = useMemo(() => projectCollapsedFrames(nodes, edges), [nodes, edges])
  const flowHighlight = useMemo<GraphFlowHighlight>(
    () => computeFlowHighlight(projected.nodes, projected.edges, hoveredNodeId, query),
    [projected.nodes, projected.edges, hoveredNodeId, query],
  )
  const viewNodes = useMemo(
    () => computeViewNodes(projected.nodes, query, hitIds, activeHitId, flowHighlight),
    [projected.nodes, query, hitIds, activeHitId, flowHighlight],
  )
  const viewEdges = projected.edges

  const status = formatStatus(t, statusNotice)
  const statusIsError = statusNotice?.key === 'saveFailed'
    || statusNotice?.key === 'attachmentFailed'
    || statusNotice?.key === 'sendFailed'
    || statusNotice?.key === 'openFailed'
    || statusNotice?.key === 'invalid'
    || statusNotice?.key === 'saveFailedDownloaded'
    || statusNotice?.key === 'renameFailed'
    || statusNotice?.key === 'exportFailed'
    || statusNotice?.key === 'exportCopyFailed'
    || statusNotice?.key === 'exportGraphFailed'
  const statusIsWarning = statusNotice?.key === 'externalChange' || statusNotice?.key === 'externalConflict'
    || statusNotice?.key === 'workspaceTargetExists'

  const upload = useRef<HTMLInputElement>(null)
  const labelInput = useRef<HTMLInputElement>(null)
  const frameDrag = useRef<{
    id: string
    origin: { x: number; y: number }
    members: Array<{ id: string; x: number; y: number }>
  } | undefined>(undefined)
  const canvas = useRef<HTMLDivElement>(null)
  const shell = useRef<HTMLElement>(null)
  const workspaceRef = useRef<HTMLDivElement>(null)
  const topBannersRef = useRef<HTMLDivElement>(null)
  const hasBreadcrumb = breadcrumbAncestors.length > 0 && immediateParent !== undefined
  const hasDistillBanner = pendingDistill !== undefined
  const topBannerCount = (hasBreadcrumb ? 1 : 0) + (hasDistillBanner ? 1 : 0)
  useEffect(() => {
    const workspaceEl = workspaceRef.current
    const bannersEl = topBannersRef.current
    if (workspaceEl === null) return
    if (topBannerCount === 0 || bannersEl === null) {
      workspaceEl.style.removeProperty('--avenlo-inspector-top')
      return
    }
    const syncInspectorTop = (): void => {
      const height = Math.ceil(bannersEl.getBoundingClientRect().height)
      if (height > 0) {
        workspaceEl.style.setProperty('--avenlo-inspector-top', `${String(52 + height + 8)}px`)
      }
    }
    syncInspectorTop()
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(() => { syncInspectorTop() })
      observer.observe(bannersEl)
      return () => { observer.disconnect() }
    }
    return undefined
  }, [topBannerCount])
  useEffect(() => {
    const root = shell.current
    if (root === null) return
    const syncWidth = (measured?: number): void => {
      const width = measured !== undefined && measured > 0 ? measured : readEffectiveContainerWidth(root)
      const nextNarrow = width <= NARROW_WORKBENCH_MAX_PX
      if (nextNarrow !== narrowWorkbenchRef.current) {
        narrowWorkbenchRef.current = nextNarrow
        setNarrowWorkbench(nextNarrow)
        setInspectorCollapsed(readInspectorPreference(nextNarrow))
      }
    }
    syncWidth()
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver((entries) => {
        const entryWidth = entries[0]?.contentRect.width
        syncWidth(entryWidth)
      })
      observer.observe(root)
      return () => { observer.disconnect() }
    }
    const onResize = (): void => { syncWidth() }
    window.addEventListener('resize', onResize)
    return () => { window.removeEventListener('resize', onResize) }
  }, [])
  const pushHistory = useCallback(() => { store.pushHistory() }, [store])
  const markDirty = useCallback(() => { store.markDirty() }, [store])
  const undo = useCallback(() => {
    inspectorHistory.current = false
    store.undo()
  }, [store])
  const redo = useCallback(() => {
    inspectorHistory.current = false
    store.redo()
  }, [store])

  const beginInspectorEdit = useCallback(() => {
    if (!inspectorHistory.current) {
      pushHistory()
      inspectorHistory.current = true
      notifyGraphCoEdited('编辑右侧思维图节点内容')
    }
  }, [notifyGraphCoEdited, pushHistory])

  const nodesChange = useCallback((changes: NodeChange<AnyGraphNode>[]) => {
    const dragFinished = changes.some(change => change.type === 'position' && change.dragging === false)
    store.setNodes((current) => {
      const collapsedFrameIds = new Set(
        current.filter(node => isFrameNode(node) && node.data.collapsed === true).map(node => node.id),
      )
      const filtered = collapsedFrameIds.size === 0
        ? changes
        : changes.filter(change => !(change.type === 'dimensions' && collapsedFrameIds.has(change.id)))
      return applyNodeChanges(filtered, current)
    }, { markDirty: dragFinished })
  }, [store])

  const edgesChange = useCallback((changes: EdgeChange<GraphEdge>[]) => {
    store.setEdges(current => applyEdgeChanges(changes, current))
  }, [store])

  const connect = useCallback((connection: Connection) => {
    pushHistory()
    store.setEdges(current => addEdge({
      ...connection,
      id: nextGraphId('e'),
      type: 'smoothstep',
      markerEnd: { type: MarkerType.ArrowClosed },
    }, current), { markDirty: true })
    notifyGraphCoEdited('连接右侧思维图节点关系')
  }, [notifyGraphCoEdited, pushHistory, store])

  const connectEnd = useCallback((event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
    if (state.isValid) return
    const from = state.fromNode
    if (from === null) return
    const client = 'changedTouches' in event
      ? { x: event.changedTouches[0]?.clientX ?? 0, y: event.changedTouches[0]?.clientY ?? 0 }
      : { x: event.clientX, y: event.clientY }
    const point = screenToFlowPosition(client)
    pushHistory()
    const id = nextGraphId('n')
    const carried = seedCarriedForEmptyCanvas()
    store.setNodes(current => [...current, {
      id,
      type: 'graph',
      position: { x: point.x - 66, y: point.y - 30 },
      data: { label: t('defaultNodeLabel'), ...carried },
    }], { markDirty: true })
    store.setEdges(current => addEdge({
      id: nextGraphId('e'),
      source: from.id,
      target: id,
      type: 'smoothstep',
      markerEnd: { type: MarkerType.ArrowClosed, width: 18, height: 18 },
    }, current), { markDirty: true })
  }, [pushHistory, screenToFlowPosition, seedCarriedForEmptyCanvas, store, t])

  const addNodeAt = useCallback((position: { x: number; y: number }) => {
    pushHistory()
    const id = nextGraphId('n')
    const carried = seedCarriedForEmptyCanvas()
    store.setNodes(
      current => [...current, { id, type: 'graph', position, data: { label: t('defaultNodeLabel'), ...carried } }],
      { markDirty: true },
    )
    notifyGraphCoEdited('在右侧思维图新增节点')
  }, [notifyGraphCoEdited, pushHistory, seedCarriedForEmptyCanvas, store, t])

  const addNode = useCallback(() => {
    const rect = canvas.current?.getBoundingClientRect()
    addNodeAt(screenToFlowPosition({
      x: (rect?.left ?? 0) + (rect?.width ?? 320) / 2,
      y: (rect?.top ?? 0) + (rect?.height ?? 240) / 2,
    }))
  }, [addNodeAt, screenToFlowPosition])

  const deleteSelected = useCallback(() => {
    const current = store.getState()
    const selectedNodes = new Set(current.nodes.filter(node => node.selected).map(node => node.id))
    const selectedEdges = new Set(current.edges.filter(edge => edge.selected).map(edge => edge.id))
    if (selectedNodes.size === 0 && selectedEdges.size === 0) return
    pushHistory()
    const nextNodes = detachRemovedParents(current.nodes, selectedNodes)
    const ids = new Set(nextNodes.map(node => node.id))
    store.setNodes(nextNodes, { markDirty: true })
    store.setEdges(
      current.edges.filter(edge => !selectedEdges.has(edge.id) && ids.has(edge.source) && ids.has(edge.target)),
      { markDirty: true },
    )
  }, [pushHistory, store])

  const duplicateNodes = useCallback((picked: AnyGraphNode[]) => {
    if (picked.length === 0) return
    pushHistory()
    const { clones, clonedEdges } = cloneGraphSelection(picked, store.getState().edges)
    store.setNodes(list => [...list.map(node => ({ ...node, selected: false })), ...clones], { markDirty: true })
    store.setEdges(list => [...list.map(edge => ({ ...edge, selected: false })), ...clonedEdges], { markDirty: true })
  }, [pushHistory, store])

  const duplicateSelected = useCallback(() => {
    duplicateNodes(store.getState().nodes.filter(node => node.selected))
  }, [duplicateNodes, store])

  const selectOnly = useCallback((id: string) => {
    store.setNodes(current => current.map(node => ({ ...node, selected: node.id === id })), { persist: false })
  }, [store])

  const deleteNode = useCallback((id: string) => {
    pushHistory()
    const removed = new Set([id])
    store.setNodes(current => detachRemovedParents(current, removed), { markDirty: true })
    store.setEdges(current => current.filter(edge => edge.source !== id && edge.target !== id), { markDirty: true })
  }, [pushHistory, store])

  const renameNode = useCallback((id: string) => {
    selectOnly(id)
    updateInspectorCollapsed(false)
    window.setTimeout(() => labelInput.current?.focus(), 60)
  }, [selectOnly, updateInspectorCollapsed])

  const copyNodeText = useCallback((id: string) => {
    const node = store.getState().nodes.find(item => item.id === id)
    if (node === undefined) return
    const text = [node.data.label, node.data.description].filter(part => part !== undefined && part !== '').join('\n\n')
    void navigator.clipboard.writeText(text)
  }, [store])

  const handleDragStart = useCallback((_event: unknown, node: AnyGraphNode) => {
    pushHistory()
    frameDrag.current = undefined
    if (!isFrameNode(node) || (!node.data.carry && node.data.collapsed !== true)) return
    const currentNodes = store.getState().nodes
    const storedFrame = currentNodes.find((item): item is GraphFrameNode => item.id === node.id && isFrameNode(item)) ?? node
    frameDrag.current = {
      id: node.id,
      origin: { x: node.position.x, y: node.position.y },
      members: frameMembers(storedFrame, currentNodes)
        .filter(member => member.id !== node.id)
        .map(member => ({ id: member.id, x: member.position.x, y: member.position.y })),
    }
  }, [pushHistory, store])

  const handleDrag = useCallback((_event: unknown, node: AnyGraphNode) => {
    const drag = frameDrag.current
    if (drag === undefined || drag.id !== node.id) return
    const dx = node.position.x - drag.origin.x
    const dy = node.position.y - drag.origin.y
    const base = new Map(drag.members.map(member => [member.id, member]))
    store.setNodes(current => current.map((item) => {
      const member = base.get(item.id)
      return member === undefined ? item : { ...item, position: { x: member.x + dx, y: member.y + dy } }
    }))
  }, [store])

  const handleDragStop = useCallback(() => {
    if (frameDrag.current !== undefined) markDirty()
    frameDrag.current = undefined
  }, [markDirty])

  const arrangeSelection = useCallback((mode: 'left' | 'top' | 'distribute') => {
    const next = applySelectionArrangement(store.getState().nodes, mode)
    if (next === undefined) return
    pushHistory()
    store.setNodes(next, { markDirty: true })
  }, [pushHistory, store])

  const saveReaderContent = useCallback((content: string) => {
    const id = readerId
    if (id === undefined) return
    pushHistory()
    store.setNodes(current => current.map(node => node.id === id && isMaterialNode(node)
      ? { ...node, data: { ...node.data, content } }
      : node), { markDirty: true })
    store.setStatus({ key: 'readerSaved' })
  }, [pushHistory, readerId, store])

  const stepReader = useCallback((delta: number) => {
    if (materials.length === 0) return
    const current = materials.findIndex(node => node.id === readerId)
    const next = (current + delta + materials.length) % materials.length
    const target = materials[next]
    if (target === undefined) return
    setReaderId(target.id)
  }, [materials, readerId])

  const snapshotSelectionState = useCallback((current = store.getState()) => buildSelectionState({
    name: current.fileName,
    graphType: current.graphType,
    dirty: current.dirty,
    savedToFile: current.fileHandle !== undefined || current.workspaceFilePath !== undefined,
    filePath: current.workspaceFilePath,
    workspaceId: current.workspaceId,
    parentGraph: current.documentMeta.parentGraph ?? parentGraphPath,
    parentNodeId: current.documentMeta.parentNodeId ?? parentNodeId,
    nodes: current.nodes,
    edges: current.edges,
  }), [parentGraphPath, parentNodeId, store])

  const sendGraphToSession = useCallback(async (intent: SendIntent) => {
    if (sessionActionLockRef.current) return
    sessionActionLockRef.current = true
    const signal = rpcSignal()
    try {
      const initial = store.getState()
      const isSameSession = sendTargetId === sessionId
      const wantsBoundEdit = intent === 'edit'
        && isSameSession
        && initial.workspaceFilePath !== undefined
        && initial.workspaceId !== undefined
      if (wantsBoundEdit && initial.dirty && initial.externalText === undefined) {
        await flushSave()
        if (isAborted(signal)) return
      }
      const current = store.getState()
      if (current.externalText !== undefined) {
        store.setStatus({ key: current.conflictDetails.length > 0 ? 'externalConflict' : 'externalChange' })
        return
      }
      const selectionInfo = describeSelection(current.nodes, current.edges, {
        none: t('selectionNone'), nodes: t('selectionNodes'), edges: t('selectionEdges'),
      })
      const state = snapshotSelectionState(current)
      const boundEdit = intent === 'edit'
        && isSameSession
        && current.workspaceFilePath !== undefined
        && current.workspaceId !== undefined
      const hasSelection = state.selection.nodeCount + state.selection.edgeCount > 0
      const syncInfo = [
        selection !== undefined && isSameSession ? (hasSelection ? t('sendSelectionSynced') : t('selectionNone')) : undefined,
        current.dirty ? t('sendGraphDirty') : undefined,
        isSameSession && state.selection.truncated ? t('sendSelectionTruncated') : undefined,
        boundEdit ? undefined : t('sendWholeGraph'),
      ].filter((part): part is string => part !== undefined).join(' ')
      const template = intent === 'ask' ? t('promptSendAsk') : boundEdit ? t('promptSendBoundEdit') : t('promptSendEdit')
      const header = template.replace('{sync}', syncInfo).replace('{selection}', selectionInfo)
        .replace('{path}', JSON.stringify(current.workspaceFilePath ?? ''))
      try {
        // Only update kernel selection state when sending to the graph's owning Session;
        // cross-Session sends embed selection details in the prompt without polluting target chips.
        if (selection !== undefined && isSameSession) {
          await selectionResult(selection.update(sessionId, state, signal))
          if (isAborted(signal)) return
        }
        if (boundEdit) {
          if (selection?.prepareEdit === undefined) throw new Error('Graph edit admission unavailable')
          const expectedHash = current.lastWriteSha256 ?? (!current.dirty
            ? (await selectionResult(selection.readGraph(sessionId, current.workspaceFilePath, signal))).sha256
            : undefined)
          if (isAborted(signal)) return
          if (expectedHash === undefined) throw new Error('Graph base version unavailable')
          const ticket = await selectionResult(
            selection.prepareEdit(sessionId, current.workspaceFilePath, current.workspaceId, expectedHash, signal),
          )
          if (isAborted(signal)) return
          const draft = `${header}\n\n[[avenlo-graph-edit:${ticket}]]\n\n${t('boundEditInstructions')}`
          await draftInSession(sessionId, draft, { allowSendFallback: false })
          store.setStatus({ key: 'boundEditDrafted' })
          const firstSelectedLabel = current.nodes.find(node => node.selected)?.data.label.trim()
          emitGraphExploredSignal({
            callId: 'graph-send-edit',
            topic: firstSelectedLabel || current.documentMeta.name?.trim() || current.fileName,
            detail: selectionInfo,
          })
          return
        }
        const graph = fromGraph(current.nodes, current.edges, current.fileName, current.documentMeta)
        const json = JSON.stringify(graph, null, 2)
        await sendToSession(sendTargetId, `${header}\n\n${json}`)
        store.setStatus(sendTargetTitle === undefined
          ? { key: 'sentToSession' }
          : { key: 'sentToTarget', params: { name: sendTargetTitle } })
        const firstSelectedLabel = current.nodes.find(node => node.selected)?.data.label.trim()
        emitGraphExploredSignal({
          callId: intent === 'ask' ? 'graph-send-ask' : 'graph-send-edit',
          topic: firstSelectedLabel || current.documentMeta.name?.trim() || current.fileName,
          detail: selectionInfo,
        })
      } catch {
        if (!isAborted(signal)) store.setStatus({ key: 'sendFailed' })
      }
    } finally {
      sessionActionLockRef.current = false
    }
  }, [emitGraphExploredSignal, flushSave, rpcSignal, selection, sendTargetId, sendTargetTitle, sessionId, snapshotSelectionState, store, t])

  const askAboutSelection = useCallback(async () => {
    if (sessionActionLockRef.current) return
    sessionActionLockRef.current = true
    const signal = rpcSignal()
    try {
      const current = store.getState()
      const state = snapshotSelectionState(current)
      const graphTitle = current.documentMeta.name?.trim() || current.fileName
      const draft = formatAskSelectionDraft(t, graphTitle, current.nodes, current.edges)
      try {
        if (selection !== undefined) {
          await selectionResult(selection.update(sessionId, state, signal))
          if (signal.aborted) return
        }
        const mode = await draftInSession(sessionId, draft)
        store.setStatus({ key: mode === 'drafted' ? 'draftedToSession' : 'sentToSession' })
        const firstSelectedLabel = current.nodes.find(node => node.selected)?.data.label.trim()
        emitGraphExploredSignal({
          callId: 'graph-ask-selection',
          topic: firstSelectedLabel || graphTitle,
          detail: draft,
        })
      } catch {
        if (!signal.aborted) store.setStatus({ key: 'sendFailed' })
      }
    } finally {
      sessionActionLockRef.current = false
    }
  }, [emitGraphExploredSignal, rpcSignal, selection, sessionId, snapshotSelectionState, store, t])

  const expandSubgraphWithAi = useCallback(async (explicitNodeId?: string) => {
    if (sessionActionLockRef.current) return
    sessionActionLockRef.current = true
    const signal = rpcSignal()
    try {
      if (explicitNodeId !== undefined) {
        selectOnly(explicitNodeId)
        store.setEdges(items => items.map(edge => ({ ...edge, selected: false })), { persist: false })
      }
      const preSave = store.getState()
      const picked = explicitNodeId !== undefined
        ? preSave.nodes.find(node => node.id === explicitNodeId)
        : preSave.nodes.find(node => node.selected && !isMaterialNode(node))
      if (picked === undefined || isMaterialNode(picked)) return
      if (preSave.workspaceFilePath !== undefined && preSave.dirty && preSave.externalText === undefined) {
        await flushSave()
        if (isAborted(signal)) return
      }
      const current = store.getState()
      if (current.externalText !== undefined) {
        store.setStatus({ key: current.conflictDetails.length > 0 ? 'externalConflict' : 'externalChange' })
        return
      }
      const state = snapshotSelectionState(current)
      const graphTitle = friendlyGraphTitle(
        current.documentMeta.name,
        current.fileName,
        current.workspaceFilePath,
        t('sessionGraphFallback'),
      )
      const basePrompt = buildExpandSubgraphDraft({
        t,
        graphTitle,
        filePath: current.workspaceFilePath,
        node: picked,
      })
      try {
        if (selection !== undefined) {
          await selectionResult(selection.update(sessionId, state, signal))
          if (isAborted(signal)) return
        }
        let draft = basePrompt
        if (
          selection?.prepareEdit !== undefined
          && current.workspaceFilePath !== undefined
          && current.workspaceId !== undefined
        ) {
          const expectedHash = current.lastWriteSha256 ?? (!current.dirty
            ? (await selectionResult(selection.readGraph(sessionId, current.workspaceFilePath, signal))).sha256
            : undefined)
          if (isAborted(signal)) return
          if (expectedHash === undefined) throw new Error('Graph base version unavailable')
          const ticket = await selectionResult(
            selection.prepareEdit(sessionId, current.workspaceFilePath, current.workspaceId, expectedHash, signal),
          )
          if (isAborted(signal)) return
          draft = `${basePrompt}\n\n[[avenlo-graph-edit:${ticket}]]`
        }
        const mode = await draftInSession(sessionId, draft)
        store.setStatus({ key: mode === 'drafted' ? 'expandSubgraphDrafted' : 'sentToSession' })
        emitGraphExploredSignal({
          callId: 'graph-expand-subgraph',
          topic: picked.data.label.trim() || graphTitle,
          detail: basePrompt,
        })
      } catch {
        if (!isAborted(signal)) store.setStatus({ key: 'sendFailed' })
      }
    } finally {
      sessionActionLockRef.current = false
    }
  }, [emitGraphExploredSignal, flushSave, rpcSignal, selectOnly, selection, sessionId, snapshotSelectionState, store, t])

  const explainSelectionInteractive = useCallback(async (explicitNodeId?: string) => {
    if (sessionActionLockRef.current) return
    sessionActionLockRef.current = true
    const signal = rpcSignal()
    try {
      if (explicitNodeId !== undefined) {
        selectOnly(explicitNodeId)
        store.setEdges(items => items.map(edge => ({ ...edge, selected: false })), { persist: false })
      }
      const current = store.getState()
      const targetNodes = explicitNodeId !== undefined
        ? current.nodes.filter(node => node.id === explicitNodeId && !isMaterialNode(node))
        : current.nodes.filter(node => node.selected && !isMaterialNode(node))
      if (targetNodes.length === 0) return
      const state = snapshotSelectionState(current)
      const graphTitle = friendlyGraphTitle(
        current.documentMeta.name,
        current.fileName,
        current.workspaceFilePath,
        t('sessionGraphFallback'),
      )
      const draft = buildInteractiveExplainDraft({
        t,
        graphTitle,
        filePath: current.workspaceFilePath,
        targetNodes,
        allNodes: current.nodes,
        allEdges: current.edges,
      })
      try {
        if (selection !== undefined) {
          await selectionResult(selection.update(sessionId, state, signal))
          if (signal.aborted) return
        }
        const mode = await draftInSession(sessionId, draft)
        store.setStatus({ key: mode === 'drafted' ? 'explainLabDrafted' : 'sentToSession' })
        emitGraphExploredSignal({
          callId: 'graph-explain-selection',
          topic: targetNodes[0]?.data.label.trim() || graphTitle,
          detail: draft,
        })
      } catch {
        if (!signal.aborted) store.setStatus({ key: 'sendFailed' })
      }
    } finally {
      sessionActionLockRef.current = false
    }
  }, [emitGraphExploredSignal, rpcSignal, selectOnly, selection, sessionId, snapshotSelectionState, store, t])

  const practiceAboutSelection = useCallback(async () => {
    if (sessionActionLockRef.current) return
    sessionActionLockRef.current = true
    const signal = rpcSignal()
    try {
      const current = store.getState()
      const scope = collectPracticeScope(current.nodes, current.edges)
      const state = snapshotSelectionState(current)
      const graphName = current.documentMeta.name?.trim() || current.fileName
      const draft = buildPracticeDraft(t, graphName, scope)
      try {
        if (selection !== undefined) {
          await selectionResult(selection.update(sessionId, state, signal))
          if (isAborted(signal)) return
        }
        if (selection?.protectPractice !== undefined) {
          const targetGlobs = scope.protectedGlobs.length > 0 ? scope.protectedGlobs : ['**']
          const protectReply = await selection.protectPractice(sessionId, targetGlobs, scope.allowGlobs, signal)
          if (isAborted(signal)) return
          if (
            typeof protectReply === 'object'
            && protectReply !== null
            && 'ok' in protectReply
            && (protectReply as { readonly ok?: unknown }).ok === false
          ) {
            throw new Error('Practice protection rejected')
          }
        }
        const mode = await draftInSession(sessionId, draft)
        store.setStatus({ key: mode === 'drafted' ? 'practiceDrafted' : 'sentToSession' })
        emitGraphExploredSignal({
          callId: 'graph-practice-selection',
          topic: current.nodes.find(node => node.selected)?.data.label.trim() || graphName,
          detail: draft,
        })
      } catch {
        if (!isAborted(signal)) store.setStatus({ key: 'sendFailed' })
      }
    } finally {
      sessionActionLockRef.current = false
    }
  }, [emitGraphExploredSignal, rpcSignal, selection, sessionId, snapshotSelectionState, store, t])

  const applyPendingDistillMerge = useCallback(async () => {
    if (pendingDistill === undefined || sessionActionLockRef.current) return
    sessionActionLockRef.current = true
    try {
      const current = store.getState()
      const graphTitle = friendlyGraphTitle(
        current.documentMeta.name,
        current.fileName,
        current.workspaceFilePath,
        t('sessionGraphFallback'),
      )
      const filePart = current.workspaceFilePath === undefined ? '' : ` (${current.workspaceFilePath})`
      const template = pendingDistill.state !== undefined
        ? t('promptDistillMergeWithState')
        : t('promptDistillMergePlain')
      const draft = formatDistillMergeDraft(template, {
        title: pendingDistill.title,
        ...(pendingDistill.state !== undefined ? { state: pendingDistill.state } : {}),
        graphName: graphTitle,
        filePart,
      })
      try {
        const mode = await draftInSession(sessionId, draft)
        store.setStatus({ key: mode === 'drafted' ? 'distillBannerDrafted' : 'sentToSession' })
        dismissPendingDistill(sessionId)
        emitGraphExploredSignal({
          callId: 'graph-distill-merge',
          topic: pendingDistill.title,
          detail: pendingDistill.state ?? draft,
        })
      } catch {
        store.setStatus({ key: 'sendFailed' })
      }
    } finally {
      sessionActionLockRef.current = false
    }
  }, [dismissPendingDistill, emitGraphExploredSignal, pendingDistill, sessionId, store, t])

  const copyForAi = useCallback(async () => {
    const current = store.getState()
    const graph = fromGraph(current.nodes, current.edges, current.fileName, current.documentMeta)
    const selectionText = describeSelection(current.nodes, current.edges, {
      none: t('selectionNone'), nodes: t('selectionNodes'), edges: t('selectionEdges'),
    })
    const state = snapshotSelectionState(current)
    const flags = `${current.dirty ? `${t('sendGraphDirty')} ` : ''}${state.selection.truncated ? `${t('sendSelectionTruncated')} ` : ''}`
    const header = t('promptCopyAi')
      .replace('{flags}', flags)
      .replace('{whole}', t('sendWholeGraph'))
      .replace('{selection}', selectionText)
    const prompt = `${header}\n\n${JSON.stringify(graph, null, 2)}`
    try {
      await navigator.clipboard.writeText(prompt)
      store.setStatus({ key: 'copiedForAi' })
    } catch {
      store.setStatus({ key: 'saveFailed' })
    }
  }, [snapshotSelectionState, store, t])

  const guardReplace = useCallback((run: () => void) => {
    if (!store.getState().dirty) { run(); return }
    setPendingReplace({ run })
  }, [store])

  const importGraphText = useCallback((text: string): boolean => {
    const graph = parseGraph(text)
    if (graph === null) return false
    guardReplace(() => {
      store.replaceWithGraph(graph, t('fileName'), { key: 'opened' })
    })
    return true
  }, [guardReplace, store, t])

  const importFromClipboard = useCallback(async () => {
    try {
      if (!importGraphText(await navigator.clipboard.readText())) store.setStatus({ key: 'invalid' })
    } catch {
      canvas.current?.focus({ preventScroll: true })
      store.setStatus({ key: 'pasteGraphOnCanvas' })
    }
  }, [importGraphText, store])

  const applyEdgeKind = useCallback((edgeId: string, kind: EdgeKind) => {
    pushHistory()
    store.setEdges(
      current => current.map(edge => (edge.id === edgeId ? { ...edge, data: { ...edge.data, kind } } : edge)),
      { markDirty: true },
    )
  }, [pushHistory, store])

  const updateEdgeLabel = useCallback((edgeId: string, value: string) => {
    if (!edgeLabelHistory.current) { pushHistory(); edgeLabelHistory.current = true }
    store.setEdges(
      current => current.map(edge => (edge.id === edgeId ? { ...edge, label: value } : edge)),
      { markDirty: true },
    )
  }, [pushHistory, store])

  const applyTemplate = useCallback((id: DiagramTemplateId) => {
    const graph = templateGraph(id)
    store.replaceWithGraph(graph, graph.name ?? t('fileName'), undefined)
  }, [store, t])

  const loadTemplate = useCallback((id: DiagramTemplateId) => {
    guardReplace(() => { applyTemplate(id) })
  }, [applyTemplate, guardReplace])

  const addShape = useCallback((shape: NodeShape) => {
    pushHistory()
    const rect = canvas.current?.getBoundingClientRect()
    const center = screenToFlowPosition({
      x: (rect?.left ?? 0) + (rect?.width ?? 320) / 2,
      y: (rect?.top ?? 0) + (rect?.height ?? 240) / 2,
    })
    const node = buildShapeNode({
      shape,
      center,
      label: graphKey(shapeLabelKey(shape)),
      seqParticipantA: graphKey('defaultSeqParticipantA'),
      seqParticipantB: graphKey('defaultSeqParticipantB'),
      seqMsgReq: graphKey('defaultSeqMsgReq'),
      seqMsgRes: graphKey('defaultSeqMsgRes'),
      carried: seedCarriedForEmptyCanvas(),
    })
    store.setNodes(current => [...current, node], { markDirty: true })
  }, [graphKey, pushHistory, screenToFlowPosition, seedCarriedForEmptyCanvas, store])

  const focusHit = useCallback((index: number) => {
    const hit = hits[index]
    if (hit === undefined) return
    const node = store.getState().nodes.find(item => item.id === hit.nodeId)
    if (node === undefined) return
    void setCenter(node.position.x + 260, node.position.y + 110, { zoom: 0.9 })
  }, [hits, setCenter, store])

  const stepHit = useCallback((delta: number) => {
    if (hits.length === 0) return
    const next = (hitIndex + delta + hits.length) % hits.length
    setHitIndex(next)
    focusHit(next)
  }, [focusHit, hitIndex, hits.length])

  const autoLayout = useCallback((direction: 'auto' | 'TB' | 'LR' = 'auto') => {
    const currentState = store.getState()
    if (currentState.nodes.length === 0) return
    const { nodesChanged, edgesChanged, nextNodes, nextEdges } = computeAutoLayoutGraph(
      currentState.nodes,
      currentState.edges,
      currentState.graphType,
      direction,
    )
    if (!nodesChanged && !edgesChanged) {
      fitWhenSettled()
      return
    }
    pushHistory()
    if (nodesChanged) store.setNodes(nextNodes, { markDirty: true })
    if (edgesChanged) store.setEdges(nextEdges, { markDirty: true })
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          void fitView(FIT_VIEW_OPTIONS).then(() => {
            store.rememberWorkspaceViewport(getViewport())
          })
        })
      })
    } else {
      fitWhenSettled()
    }
  }, [fitView, fitWhenSettled, getViewport, pushHistory, store])

  const showBriefExportStatus = useCallback((key: GraphKey): void => {
    if (exportStatusTimerRef.current !== undefined) {
      window.clearTimeout(exportStatusTimerRef.current)
    }
    store.setStatus({ key })
    if (typeof window !== 'undefined') {
      exportStatusTimerRef.current = window.setTimeout(() => {
        exportStatusTimerRef.current = undefined
        if (store.getState().status?.key === key) {
          store.setStatus(undefined)
        }
      }, 3000)
    }
  }, [store])

  const buildExportDocument = useCallback((): GraphExportDocument => {
    const currentState = store.getState()
    const serialized = fromGraph(currentState.nodes, currentState.edges, displayTitle, currentState.documentMeta)
    const sizeById = new Map(
      currentState.nodes.map(node => [
        node.id,
        {
          width: node.measured?.width ?? node.width,
          height: node.measured?.height ?? node.height,
        },
      ]),
    )
    return {
      ...serialized,
      name: displayTitle,
      nodes: serialized.nodes.map((node) => {
        const size = sizeById.get(node.id)
        const width = node.width ?? size?.width
        const height = node.height ?? size?.height
        return {
          ...node,
          ...(width !== undefined && Number.isFinite(width) && width > 0 ? { width } : {}),
          ...(height !== undefined && Number.isFinite(height) && height > 0 ? { height } : {}),
        }
      }),
    }
  }, [displayTitle, store])

  const triggerTextDownload = useCallback((content: string, mimeType: string, filename: string): void => {
    const blob = new Blob([content], { type: mimeType })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    anchor.click()
    window.setTimeout(() => { URL.revokeObjectURL(url) }, 1000)
  }, [])

  const handleExportAction = useCallback(async (action: GraphExportAction): Promise<void> => {
    const doc = buildExportDocument()
    if (doc.nodes.length === 0) return
    try {
      if (action.kind === 'copy') {
        const artifact = buildGraphExportArtifact(doc, action.format)
        if (typeof navigator === 'undefined' || navigator.clipboard?.writeText === undefined) {
          store.setStatus({ key: 'exportCopyFailed' })
          return
        }
        await navigator.clipboard.writeText(artifact.content)
        showBriefExportStatus(action.format === 'markdown' ? 'exportedMarkdownCopied' : 'exportedMermaidCopied')
        return
      }
      const theme: GraphExportSvgTheme = typeof document !== 'undefined' && document.body.hasAttribute('data-ds-dark-theme')
        ? 'dark'
        : 'light'
      const artifact = action.format === 'svg'
        ? buildGraphExportArtifact(doc, 'svg', { theme })
        : buildGraphExportArtifact(doc, 'markdown')
      triggerTextDownload(artifact.content, artifact.mimeType, artifact.filename)
      showBriefExportStatus(action.format === 'svg' ? 'exportedSvg' : 'exportedMarkdown')
    } catch {
      store.setStatus({ key: action.kind === 'copy' ? 'exportCopyFailed' : 'exportGraphFailed' })
    }
  }, [buildExportDocument, showBriefExportStatus, store, triggerTextDownload])

  const handleExportSvg = useCallback(() => {
    try {
      const currentState = store.getState()
      downloadGraphSvg(currentState.nodes, currentState.edges, {
        title: displayTitle,
        routingMode,
      })
      store.setStatus({ key: 'exportedSvg' })
    } catch {
      store.setStatus({ key: 'exportFailed' })
    }
  }, [displayTitle, routingMode, store])

  const handleExportPng = useCallback(async () => {
    try {
      const currentState = store.getState()
      await downloadGraphPng(currentState.nodes, currentState.edges, {
        title: displayTitle,
        routingMode,
      })
      store.setStatus({ key: 'exportedPng' })
    } catch {
      store.setStatus({ key: 'exportFailed' })
    }
  }, [displayTitle, routingMode, store])

  const handleCreateBlankGraph = useCallback(() => {
    setGraphMenu(undefined)
    const doCreate = (): void => {
      store.createBlankGraph(graphKey('fileName'), graphKey('defaultNodeLabel'))
      setTrail([])
      setReaderId(undefined)
    }
    if (store.getState().dirty) {
      setPendingReplace({ run: doCreate })
      return
    }
    doCreate()
  }, [graphKey, store])

  const writeBlob = useCallback((text: string, currentName: string) => {
    const blob = new Blob([text], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = currentName.endsWith('.json') ? currentName : `${currentName.replace(/\.graph$/u, '')}.graph.json`
    anchor.click()
    window.setTimeout(() => { URL.revokeObjectURL(url) }, 1000)
  }, [])

  const save = useCallback(async (saveAs = false) => {
    cancelAutoSaveTimer()
    const saveGuard = store.getSaveGuard()
    const current = store.getState()
    if (!saveAs && current.workspaceFilePath !== undefined) {
      const signal = rpcSignal()
      try {
        const workspaceOutcome = await store.saveToWorkspace(
          selection === undefined ? { signal } : { remote: selection, signal },
        )
        if (signal.aborted) return
        if (workspaceOutcome.status === 'saved') {
          return
        }
        if (workspaceOutcome.status === 'conflict') {
          return
        }
      } catch (workspaceError) {
        if (signal.aborted || (workspaceError instanceof DOMException && workspaceError.name === 'AbortError')) return
        return
      }
    }
    const text = JSON.stringify(fromGraph(current.nodes, current.edges, current.fileName, current.documentMeta), null, 2)
    try {
      if (!saveAs && current.fileHandle !== undefined) {
        if (current.externalText !== undefined) {
          store.setStatus({ key: current.conflictDetails.length > 0 ? 'externalConflict' : 'externalChange' })
          return
        }
        const diskText = await (await current.fileHandle.getFile()).text()
        if (store.getSaveGuard().documentEpoch !== saveGuard.documentEpoch) return
        if (diskText !== current.syncedText) {
          const outcome = store.receiveExternalGraph(diskText, { fileName: current.fileHandle.name })
          if (outcome === 'conflict') return
          const mergedState = store.getState()
          const mergedText = JSON.stringify(
            fromGraph(mergedState.nodes, mergedState.edges, mergedState.fileName, mergedState.documentMeta),
            null,
            2,
          )
          const writable = await current.fileHandle.createWritable()
          await writable.write(mergedText)
          await writable.close()
          store.recordSavedToHandle(mergedText, current.fileHandle, saveGuard)
          return
        }
        const writable = await current.fileHandle.createWritable()
        await writable.write(text)
        await writable.close()
        store.recordSavedToHandle(text, current.fileHandle, saveGuard)
        return
      }
      const picker = (window as PickerWindow).showSaveFilePicker
      if (picker === undefined) {
        writeBlob(text, current.fileName)
        store.setStatus({ key: 'downloaded' })
        return
      }
      const handle = await picker.call(window, {
        types: [{ description: t('pickerDescription'), accept: PICKER_ACCEPT }],
        suggestedName: current.fileName.endsWith('.json')
          ? current.fileName
          : `${current.fileName.replace(/\.graph$/u, '')}.graph.json`,
      })
      if (store.getSaveGuard().documentEpoch !== saveGuard.documentEpoch) return
      const diskText = await handle.getFile().then(file => file.text()).catch(() => '')
      if (store.getSaveGuard().documentEpoch !== saveGuard.documentEpoch) return
      if (diskText.length > 0 && diskText !== current.syncedText) {
        const outcome = store.receiveExternalGraph(diskText, { fileName: handle.name, fileHandle: handle })
        if (outcome === 'conflict') return
        const mergedState = store.getState()
        const mergedText = JSON.stringify(fromGraph(mergedState.nodes, mergedState.edges, handle.name, mergedState.documentMeta), null, 2)
        const writable = await handle.createWritable()
        await writable.write(mergedText)
        await writable.close()
        store.recordSavedToHandle(mergedText, handle, saveGuard)
        return
      }
      const writable = await handle.createWritable()
      await writable.write(text)
      await writable.close()
      store.recordSavedToHandle(text, handle, saveGuard)
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return
      try {
        writeBlob(text, current.fileName)
        store.setStatus({ key: 'saveFailedDownloaded' })
      } catch {
        store.setStatus({ key: 'saveFailed' })
      }
    }
  }, [cancelAutoSaveTimer, rpcSignal, selection, store, t, writeBlob])

  const onCanvasKeyDownRef = useRef<(event: KeyboardEvent) => void>(() => {})
  onCanvasKeyDownRef.current = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || isImeComposing(event)) return
    const root = shell.current
    if (root === null || root.getClientRects().length === 0) return
    const target = event.target
    const focused = document.activeElement
    if (!(focused instanceof Node && root.contains(focused)) && !(target instanceof Node && root.contains(target))) return
    const openModal = document.querySelector('dialog[open], [aria-modal="true"]')
    if (openModal !== null && !root.contains(openModal)) return
    const modifier = event.ctrlKey || event.metaKey
    if (modifier && !event.altKey && event.key.toLowerCase() === 's') {
      event.preventDefault()
      event.stopImmediatePropagation()
      void save(event.shiftKey)
      return
    }
    if (target instanceof HTMLElement
      && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return
    if (modifier && event.shiftKey && event.key.toLowerCase() === 'f') {
      event.preventDefault()
      event.stopImmediatePropagation()
      setSearchOpen(true)
      return
    }
    if (modifier && event.key.toLowerCase() === 'z') {
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.shiftKey) redo()
      else undo()
      return
    }
    if (modifier && event.key.toLowerCase() === 'y') {
      event.preventDefault()
      event.stopImmediatePropagation()
      redo()
      return
    }
    if (event.key === 'Escape') {
      if (
        menu !== undefined
        || edgeMenu !== undefined
        || shapeMenu !== undefined
        || sendMenu !== undefined
        || templateMenu !== undefined
        || exportMenu !== undefined
        || moreMenu !== undefined
        || graphMenu !== undefined
        || renameTarget !== undefined
        || readerId !== undefined
        || workspaceSavePath !== undefined
        || pendingReplace !== undefined
      ) {
        return
      }
      if (searchOpen) {
        setSearchOpen(false)
        setQuery('')
        searchButtonRef.current?.focus({ preventScroll: true })
        event.preventDefault()
        event.stopImmediatePropagation()
        return
      }
      if (showGuide) {
        setShowGuide(false)
        try { localStorage.setItem('avenlo.guide.seen', '1') } catch { /* storage is optional */ }
        event.preventDefault()
        event.stopImmediatePropagation()
        return
      }
      const current = store.getState()
      const hasSelected = current.nodes.some(node => node.selected) || current.edges.some(edge => edge.selected)
      if (!hasSelected) return
      store.setNodes(
        items => items.every(node => !node.selected)
          ? items
          : items.map(node => ({ ...node, selected: false })),
        { persist: false },
      )
      store.setEdges(
        items => items.every(edge => !edge.selected)
          ? items
          : items.map(edge => ({ ...edge, selected: false })),
        { persist: false },
      )
      event.preventDefault()
      event.stopImmediatePropagation()
      return
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      deleteSelected()
    }
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => { onCanvasKeyDownRef.current(event) }
    window.addEventListener('keydown', onKeyDown, true)
    return () => { window.removeEventListener('keydown', onKeyDown, true) }
  }, [])

  const canvasActions = useMemo(() => ({
    deleteEdge(id: string): void {
      if (!store.getState().edges.some(edge => edge.id === id)) return
      pushHistory()
      store.setEdges(current => current.filter(edge => edge.id !== id), { markDirty: true })
    },
    renameEdge(id: string, label: string): void {
      const target = store.getState().edges.find(edge => edge.id === id)
      if (target === undefined) return
      const currentLabel = typeof target.label === 'string' ? target.label : ''
      if (currentLabel === label) return
      pushHistory()
      store.setEdges(current => current.map((edge) => {
        if (edge.id !== id) return edge
        if (label === '') {
          const { label: _removed, ...rest } = edge
          return rest
        }
        return { ...edge, label }
      }), { markDirty: true })
    },
    patchFrame(id: string, patch: Partial<GraphFrameData>): void {
      if (!store.getState().nodes.some(node => node.id === id && isFrameNode(node))) return
      pushHistory()
      store.setNodes(current => current.map(node => node.id === id && isFrameNode(node)
        ? { ...node, data: { ...node.data, ...patch } }
        : node), { markDirty: true })
    },
    deleteFrame(id: string): void {
      if (!store.getState().nodes.some(node => node.id === id && isFrameNode(node))) return
      pushHistory()
      const removed = new Set([id])
      store.setNodes(current => detachRemovedParents(current, removed), { markDirty: true })
      store.setEdges(current => current.filter(edge => edge.source !== id && edge.target !== id), { markDirty: true })
    },
    resizeFrame(id: string, phase: 'start' | 'end'): void {
      if (!store.getState().nodes.some(node => node.id === id && isFrameNode(node))) return
      if (phase === 'start') pushHistory()
      else markDirty()
    },
    patchNode(id: string, patch: Partial<GraphNodeData>): void {
      if (!store.getState().nodes.some(node => node.id === id && node.type === 'graph')) return
      pushHistory()
      store.setNodes(current => current.map(node => (
        node.id === id && node.type === 'graph'
          ? { ...node, data: { ...node.data, ...patch } }
          : node
      )), { markDirty: true })
    },
    openChildGraph(path: string, nodeId: string): void {
      void openLinkedGraphRef.current(path, 'down', undefined, nodeId)
    },
  }), [markDirty, pushHistory, store])

  const addFrame = useCallback(() => {
    pushHistory()
    const rect = canvas.current?.getBoundingClientRect()
    const center = screenToFlowPosition({
      x: (rect?.left ?? 0) + (rect?.width ?? 320) / 2,
      y: (rect?.top ?? 0) + (rect?.height ?? 240) / 2,
    })
    const id = nextGraphId('f')
    const carried = seedCarriedForEmptyCanvas()
    const frame: GraphFrameNode = {
      id,
      type: 'frame',
      position: { x: center.x - 180, y: center.y - 120 },
      width: 360,
      height: 240,
      zIndex: -1,
      data: { label: '', color: 'violet', carry: false, ...carried },
    }
    store.setNodes(current => [...current, frame], { markDirty: true })
  }, [pushHistory, screenToFlowPosition, seedCarriedForEmptyCanvas, store])

  const addMaterial = useCallback((material: DroppedMaterial, position: { x: number; y: number },
    target?: ReturnType<typeof store.getState>, attachment?: GraphAttachmentRef) => {
    const id = nextGraphId('m')
    const data: GraphMaterialData = {
      label: material.label,
      material: material.material,
      ...(material.content === undefined ? {} : { content: material.content }),
      ...(material.href === undefined ? {} : { href: material.href }),
      ...(material.fileName === undefined ? {} : { fileName: material.fileName }),
      ...(material.mime === undefined ? {} : { mime: material.mime }),
      ...(attachment === undefined ? {} : { carried: { node: { attachment } } }),
    }
    const node: GraphMaterialNode = { id, type: 'material', position, data }
    return store.addMaterial(node, target)
  }, [store])

  const dropFiles = useCallback(async (files: File[], base: { x: number; y: number }) => {
    const signal = rpcSignal()
    const target = store.getState()
    const isSameSessionTarget = (): boolean => {
      const current = store.getState()
      return current.syncGeneration === target.syncGeneration
        && current.workspaceFilePath === target.workspaceFilePath
        && current.workspaceId === target.workspaceId
    }
    let index = 0
    for (const file of files.slice(0, 5)) {
      if (isAborted(signal)) return
      const input = { name: file.name, type: file.type, size: file.size }
      let content: string | undefined
      if (classifyFile(input) === 'note' && file.size <= 262144) {
        try { content = await file.text() } catch { content = undefined }
      }
      if (isAborted(signal)) return
      const point = { x: base.x + index * 26, y: base.y + index * 26 }
      try {
        let attachment: GraphAttachmentRef | undefined
        if (selection?.storeAttachment !== undefined && GRAPH_ATTACHMENT_EXTENSION_PATTERN.test(file.name)) {
          if (file.size > MAX_GRAPH_ATTACHMENT_BYTES) throw new Error('Graph attachment too large')
          const encoded = await encodeGraphAttachment(file)
          if (isAborted(signal)) return
          attachment = await selectionResult(selection.storeAttachment(sessionId, target.workspaceId, file.name, encoded, signal))
          if (isAborted(signal)) return
        }
        if (!addMaterial(makeFile(input, content), point, target, attachment) && isSameSessionTarget()) {
          store.setStatus({ key: 'attachmentFailed' })
        }
      } catch {
        if (!isAborted(signal) && isSameSessionTarget()) {
          store.setStatus({ key: 'attachmentFailed' })
        }
      }
      index += 1
    }
  }, [addMaterial, rpcSignal, selection, sessionId, store])

  const handleDrop = useCallback((event: DragEvent<HTMLDivElement>) => {
    const files = Array.from(event.dataTransfer.files)
    if (files.length === 0) return
    event.preventDefault()
    const base = screenToFlowPosition({ x: event.clientX, y: event.clientY })
    void dropFiles(files, base)
  }, [dropFiles, screenToFlowPosition])

  useEffect(() => {
    const onPaste = (event: ClipboardEvent): void => {
      if (event.defaultPrevented) return
      const root = shell.current
      if (root === null || root.getClientRects().length === 0) return
      const target = event.target
      if (target instanceof HTMLElement
        && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return
      const focused = document.activeElement
      if (
        focused instanceof HTMLElement
        && (focused.tagName === 'INPUT' || focused.tagName === 'TEXTAREA' || focused.tagName === 'SELECT' || focused.isContentEditable)
      ) return
      if (focused !== null && focused !== document.body && focused !== document.documentElement && !root.contains(focused)) return
      const isDocumentTarget = target === document || target === document.body || target === document.documentElement
      if (target instanceof Node && !isDocumentTarget && !root.contains(target)) return
      const rect = canvas.current?.getBoundingClientRect()
      const base = screenToFlowPosition({
        x: (rect?.left ?? 0) + (rect?.width ?? 320) / 2,
        y: (rect?.top ?? 0) + (rect?.height ?? 240) / 2,
      })
      const files = Array.from(event.clipboardData?.files ?? [])
      const text = event.clipboardData?.getData('text/plain') ?? ''
      // ThoughtDAG v0.5.27: a file and its path outrank plain text, while a Word text selection may carry only a rendered bitmap.
      if (files.length > 0 && (files.some(file => !file.type.startsWith('image/')) || text.trim() === '')) {
        event.preventDefault()
        void dropFiles(files, base)
        return
      }
      if (text.trim() === '') return
      if (focused !== null && root.contains(focused) && text.trimStart().startsWith('{') && importGraphText(text)) {
        event.preventDefault()
        return
      }
      const material = isProbablyUrl(text.trim()) ? makeLink(text.trim()) : makeNote(text)
      if (material === null) return
      event.preventDefault()
      addMaterial(material, base)
    }
    window.addEventListener('paste', onPaste)
    return () => { window.removeEventListener('paste', onPaste) }
  }, [addMaterial, dropFiles, importGraphText, screenToFlowPosition])

  const openFile = useCallback(async () => {
    const picker = (window as PickerWindow).showOpenFilePicker
    if (picker === undefined) { upload.current?.click(); return }
    try {
      const [handle] = await picker.call(window, {
        types: [{ description: t('pickerDescription'), accept: PICKER_ACCEPT }],
      })
      if (handle === undefined) return
      const file = await handle.getFile()
      const text = await file.text()
      guardReplace(() => {
        store.loadSynchronizedText(text, handle.name, { fileHandle: handle, workspaceFilePath: undefined })
      })
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return
      upload.current?.click()
    }
  }, [guardReplace, store, t])

  const uploadFile = useCallback(async (file: File | undefined) => {
    if (file === undefined) return
    try {
      const text = await file.text()
      guardReplace(() => {
        store.loadSynchronizedText(text, file.name, { fileHandle: undefined, workspaceFilePath: undefined })
      })
    } catch {
      store.setStatus({ key: 'openFailed' })
    }
  }, [guardReplace, store])

  const selected = nodes.find(node => node.selected)
  const selectedId = selected?.id
  useEffect(() => {
    inspectorHistory.current = false
  }, [selectedId, sessionState.syncGeneration])
  const menuNode = menu === undefined ? undefined : nodes.find(node => node.id === menu.nodeId)
  const menuChildGraph = menuNode !== undefined && !isMaterialNode(menuNode)
    ? linkedWorkspaceGraph(menuNode)
    : undefined
  const updateSelected = useCallback((patch: GraphInspectorNodePatch) => {
    if (selected === undefined) return
    store.setNodes(current => current.map((node) => {
      if (node.id !== selected.id) return node
      const nextData = { ...node.data, ...patch }
      if ('certainty' in patch && patch.certainty === undefined) {
        delete (nextData as Record<string, unknown>).certainty
      }
      return { ...node, data: nextData } as AnyGraphNode
    }), { markDirty: true })
  }, [selected, store])

  const selectedCount = nodes.filter(node => node.selected).length + edges.filter(edge => edge.selected).length
  const selectedHierarchyNodes = nodes.filter(node => node.selected && !isMaterialNode(node))
  const singleHierarchyNode = selectedHierarchyNodes.length === 1 && edges.every(edge => !edge.selected)
    ? selectedHierarchyNodes[0]
    : undefined
  const singleHierarchyChildGraph = singleHierarchyNode === undefined
    ? undefined
    : linkedWorkspaceGraph(singleHierarchyNode)
  const canCreateChildGraph = selection?.createChildGraph !== undefined
    && linkedNode !== undefined
    && !isMaterialNode(linkedNode)
    && linkedGraph === undefined
    && sessionState.workspaceFilePath !== undefined
  const activeNotice = autoSaveSaving ? graphKey('autoSaveSaving') : status

  const handleLoadExternal = useCallback((): void => {
    const current = store.getState()
    if (current.externalText !== undefined) {
      store.acceptExternalVersion()
      return
    }
    const targetPath = current.workspaceFilePath
    const targetWorkspace = current.workspaceId
    const startGen = current.syncGeneration
    if (targetPath === undefined || selection === undefined) return
    const signal = rpcSignal()
    void (async () => {
      try {
        const disk = await selectionResult(selection.readGraph(sessionId, targetPath, signal))
        if (signal.aborted) return
        const latest = store.getState()
        if (
          latest.workspaceFilePath !== targetPath
          || latest.workspaceId !== targetWorkspace
          || latest.syncGeneration !== startGen
        ) {
          return
        }
        const loaded = store.loadSynchronizedText(disk.text, latest.fileName, {
          workspaceFilePath: disk.filePath,
          workspaceId: disk.workspaceId,
          sha256: disk.sha256,
          preserveHistory: true,
        })
        if (!loaded) {
          store.setStatus({ key: 'openFailed' })
        }
      } catch {
        if (signal.aborted) return
        const latest = store.getState()
        if (
          latest.workspaceFilePath === targetPath
          && latest.workspaceId === targetWorkspace
          && latest.syncGeneration === startGen
        ) {
          store.setStatus({ key: 'openFailed' })
        }
      }
    })()
  }, [rpcSignal, selection, sessionId, store])

  const handleKeepLocal = useCallback((): void => {
    const current = store.getState()
    if (current.externalText !== undefined) {
      store.keepLocalOverExternal()
      const after = store.getState()
      if (after.workspaceFilePath !== undefined && after.workspaceId !== undefined && selection !== undefined) {
        void executeWorkspaceAutoSave().catch(() => {})
      }
      return
    }
    const startPath = current.workspaceFilePath
    const startWorkspace = current.workspaceId
    if (startPath === undefined || startWorkspace === undefined || selection === undefined) return
    cancelAutoSaveTimer()
    const signal = rpcSignal()
    const pendingAutoSave = inFlightAutoSave.current
    const taskRef: { current?: Promise<void> } = {}
    const task = (async () => {
      setAutoSaveSaving(true)
      let activeGen = current.syncGeneration
      try {
        if (pendingAutoSave !== undefined) {
          await pendingAutoSave.catch(() => {})
          if (isAborted(signal)) return
          const settled = store.getState()
          if (
            settled.workspaceFilePath !== startPath
            || settled.workspaceId !== startWorkspace
            || settled.externalText !== undefined
            || !settled.dirty
          ) {
            return
          }
          activeGen = settled.syncGeneration
        }
        const disk = await selectionResult(selection.readGraph(sessionId, startPath, signal))
        if (isAborted(signal)) return
        const snap = store.getState()
        if (
          snap.workspaceFilePath !== startPath
          || snap.workspaceId !== startWorkspace
          || snap.syncGeneration !== activeGen
        ) {
          return
        }
        if (disk.workspaceId !== startWorkspace) {
          store.setStatus({ key: 'workspaceRebind' })
          return
        }
        if (snap.externalText === undefined && disk.sha256 !== snap.lastWriteSha256) {
          const normalizedPath = disk.filePath.replaceAll('\\', '/')
          const slash = normalizedPath.lastIndexOf('/')
          const diskFileName = slash >= 0 ? normalizedPath.slice(slash + 1) : normalizedPath
          const outcome = store.receiveExternalGraph(disk.text, {
            fileName: diskFileName,
            workspaceFilePath: disk.filePath,
            workspaceId: disk.workspaceId,
            sha256: disk.sha256,
          })
          if (outcome === 'conflict') {
            if (store.getState().conflictDetails.length > 0) {
              store.setStatus({ key: 'externalConflict' })
            }
            return
          }
          if (outcome === 'adopted' || outcome === 'merged') {
            return
          }
          const postNoop = store.getState()
          if (!postNoop.dirty) return
          activeGen = postNoop.syncGeneration
        }
        const latestSnap = store.getState()
        const writeSnap = {
          syncGeneration: latestSnap.syncGeneration,
          nodes: latestSnap.nodes,
          edges: latestSnap.edges,
          fileName: latestSnap.fileName,
          documentMeta: latestSnap.documentMeta,
        }
        const payload = JSON.stringify(
          fromGraph(writeSnap.nodes, writeSnap.edges, writeSnap.fileName, writeSnap.documentMeta),
          null,
          2,
        )
        const written = await selectionResult(
          selection.writeGraph(sessionId, startPath, payload, disk.sha256, startWorkspace, signal),
        )
        if (isAborted(signal)) return
        const afterWrite = store.getState()
        if (
          afterWrite.workspaceFilePath !== startPath
          || afterWrite.workspaceId !== startWorkspace
          || afterWrite.syncGeneration !== activeGen
        ) {
          return
        }
        store.commitSavedSnapshot(written, writeSnap)
      } catch {
        if (isAborted(signal)) return
        const latest = store.getState()
        if (
          latest.workspaceFilePath === startPath
          && latest.workspaceId === startWorkspace
          && latest.syncGeneration === activeGen
        ) {
          store.setStatus({ key: 'saveFailed' })
        }
      } finally {
        if (inFlightAutoSave.current === taskRef.current) {
          inFlightAutoSave.current = undefined
        }
        setAutoSaveSaving(false)
      }
    })()
    taskRef.current = task
    inFlightAutoSave.current = task
  }, [cancelAutoSaveTimer, executeWorkspaceAutoSave, rpcSignal, selection, sessionId, store])

  const handleWorkspaceSaveSubmit = useCallback((): void => {
    if (workspaceSaving || selection === undefined || workspaceSavePath === undefined) return
    const signal = rpcSignal()
    setWorkspaceSaving(true)
    void store.saveToWorkspace({ remote: selection, filePath: workspaceSavePath, signal }).then((outcome) => {
      if (!signal.aborted && outcome.status === 'saved') setWorkspaceSavePath(undefined)
    }).catch(() => {
      // The Store keeps the localized conflict/error notice; preserve the entered path for correction.
    }).finally(() => { setWorkspaceSaving(false) })
  }, [rpcSignal, selection, store, workspaceSavePath, workspaceSaving])

  const handlePromptWorkspaceSave = useCallback((): void => {
    const defaultRel = defaultWorkspaceGraphPath({
      displayTitle,
      untitledTitle: graphKey('fileName'),
      sessionFallback: graphKey('sessionGraphFallback'),
      sessionTitle: currentSessionTitle,
      sessionId,
      untitledStem: graphKey('untitledGraphStem'),
    })
    setWorkspaceSavePath(store.getState().workspaceFilePath ?? defaultRel)
  }, [currentSessionTitle, displayTitle, graphKey, sessionId, store])

  const closeGraphMenu = useCallback(() => { setGraphMenu(undefined) }, [])
  const closeExportMenu = useCallback(() => { setExportMenu(undefined) }, [])
  const closeMoreMenu = useCallback(() => { setMoreMenu(undefined) }, [])
  const closeSendMenu = useCallback(() => { setSendMenu(undefined) }, [])
  const closeEdgeMenu = useCallback(() => { setEdgeMenu(undefined) }, [])

  return (
    <section ref={shell} className={css.root} aria-label={graphKey('title')}>
      <div
        ref={workspaceRef}
        className={css.workspace}
        data-top-banners={topBannerCount > 0 ? String(topBannerCount) : undefined}
      >
        {showGuide && (
          <div className={css.guide} role="dialog" aria-label={graphKey('guideTitle')}>
            <strong>{graphKey('guideTitle')}</strong>
            <ol>
              <li>{graphKey('guideAdd')}</li>
              <li>{graphKey('guideConnect')}</li>
              <li>{graphKey('guideTemplate')}</li>
              <li>{graphKey('guideMenu')}</li>
              <li>{graphKey('guideReader')}</li>
            </ol>
            <button
              type="button"
              onClick={() => {
                setShowGuide(false)
                try { localStorage.setItem('avenlo.guide.seen', '1') } catch { /* storage is optional */ }
              }}
            >{graphKey('guideOk')}</button>
          </div>
        )}
        {readerMaterial !== undefined && (
          <GraphReader
            material={readerMaterial}
            index={readerIndex}
            total={materials.length}
            labels={{
              title: graphKey('readerTitle'), edit: graphKey('readerEdit'), save: graphKey('readerSave'),
              cancel: graphKey('readerCancel'), close: graphKey('close'), empty: graphKey('readerEmpty'),
              openLink: graphKey('readerOpenLink'), copy: graphKey('readerCopy'), copied: graphKey('readerCopied'),
              previous: graphKey('readerPrevious'), next: graphKey('readerNext'),
              discardConfirm: graphKey('readerDiscard'), discardAction: graphKey('readerDiscardAction'),
              position: graphKey('readerPosition'),
              download: graphKey('downloadAttachment'),
            }}
            onClose={() => { setReaderId(undefined) }}
            onPrevious={() => { stepReader(-1) }}
            onNext={() => { stepReader(1) }}
            onSave={saveReaderContent}
            {...(originalAttachment === undefined || selection?.readAttachment === undefined
              ? {}
              : { onDownload: () => { void downloadAttachment() } })}
          />
        )}
        <div
          className={css.canvas}
          ref={canvas}
          role="application"
          aria-label={fileName}
          tabIndex={-1}
          onDoubleClick={(event) => {
            if ((event.target as HTMLElement).closest('.react-flow__node') !== null) return
            addNodeAt(screenToFlowPosition({ x: event.clientX, y: event.clientY }))
          }}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes('Files')) return
            event.preventDefault()
            event.dataTransfer.dropEffect = 'copy'
          }}
          onDrop={handleDrop}
        >
          <GraphToolbar
            t={graphKey}
            selection={selection}
            workspaceFilePath={sessionState.workspaceFilePath}
            displayTitle={displayTitle}
            dirty={dirty}
            graphMenuOpen={graphMenu !== undefined}
            exportMenuOpen={exportMenu !== undefined}
            moreMenuOpen={moreMenu !== undefined}
            shapeMenuOpen={shapeMenu !== undefined}
            templateMenuOpen={templateMenu !== undefined}
            sendMenuOpen={sendMenu !== undefined}
            searchOpen={searchOpen}
            graphButtonRef={graphButtonRef}
            exportButtonRef={exportButtonRef}
            moreButtonRef={moreButtonRef}
            searchButtonRef={searchButtonRef}
            immediateParent={immediateParent}
            linkedGraph={linkedGraph}
            linkedNodeId={linkedNode?.id}
            canCreateChildGraph={canCreateChildGraph}
            canExport={canExport}
            canUndo={canUndo}
            canRedo={canRedo}
            onToggleGraphMenu={(x, y) => {
              if (graphMenu === undefined) {
                listWorkspaceGraphs()
                setGraphMenu({ x, y })
              } else {
                setGraphMenu(undefined)
              }
            }}
            onAddNode={addNode}
            onOpenShapeMenu={(x, y) => {
              setShapeMenu(current => (current !== undefined ? undefined : { x, y }))
            }}
            onOpenTemplateMenu={(x, y) => {
              setTemplateMenu(current => (current !== undefined ? undefined : { x, y }))
            }}
            onOpenLinkedGraph={(path, nav, parentIdx, focusId) => {
              void openLinkedGraph(path, nav, parentIdx, focusId)
            }}
            onCreateChildGraph={() => { void createChildGraphForSelected() }}
            onUndo={undo}
            onRedo={redo}
            onAutoLayout={() => { autoLayout('auto') }}
            onFitView={() => { void fitView(FIT_VIEW_OPTIONS) }}
            onOpenSearch={() => { setSearchOpen(current => !current) }}
            onSave={() => { void save(false) }}
            onToggleExportMenu={(x, y) => {
              setExportMenu(current => (current !== undefined ? undefined : { x, y }))
            }}
            onOpenSendMenu={(x, y) => {
              setSendMenu(current => (current !== undefined ? undefined : { x, y }))
            }}
            onToggleMoreMenu={(x, y) => {
              setMoreMenu(current => (current !== undefined ? undefined : { x, y }))
            }}
          />
          <GraphCanvasActions.Provider value={canvasActions}>
            <GraphFlowHighlightContext.Provider value={flowHighlight}>
              <EdgeRoutingContext.Provider value={routingMode}>
                <ReactFlow<AnyGraphNode, GraphEdge>
                  onMoveStart={(event) => { if (event !== null) window.clearTimeout(fitTimer.current) }}
                  onMoveEnd={(event, viewport) => { if (event !== null) store.rememberWorkspaceViewport(viewport) }}
                  nodes={viewNodes}
                  edges={viewEdges}
                  nodeTypes={nodeTypes}
                  edgeTypes={edgeTypes}
                  onNodesChange={nodesChange}
                  onEdgesChange={edgesChange}
                  onConnect={connect}
                  onConnectEnd={connectEnd}
                  connectionMode={ConnectionMode.Loose}
                  onNodeDragStart={handleDragStart}
                  onNodeDrag={handleDrag}
                  onNodeDragStop={handleDragStop}
                  onNodeMouseEnter={(_, node) => { if (!isFrameNode(node)) setHoveredNodeId(node.id) }}
                  onNodeMouseLeave={(_, node) => { setHoveredNodeId(current => (current === node.id ? null : current)) }}
                  onPaneClick={() => { setMenu(undefined); setHoveredNodeId(null) }}
                  onEdgeContextMenu={(event, edge) => {
                    event.preventDefault()
                    edgeLabelHistory.current = false
                    setEdgeMenu({ x: event.clientX, y: event.clientY, edgeId: edge.id })
                  }}
                  onNodeContextMenu={(event, node) => {
                    event.preventDefault()
                    setMenu({ x: event.clientX, y: event.clientY, nodeId: node.id })
                  }}
                  onNodeDoubleClick={(_, node) => {
                    if (isMaterialNode(node)) {
                      setReaderId(node.id)
                      return
                    }
                    const childPath = linkedWorkspaceGraph(node)
                    if (selection !== undefined && childPath !== undefined && childPath !== sessionState.workspaceFilePath) {
                      void openLinkedGraph(childPath, 'down', undefined, node.id)
                      return
                    }
                    renameNode(node.id)
                  }}
                  selectionOnDrag
                  selectionMode={SelectionMode.Partial}
                  panOnDrag={[1, 2]}
                  deleteKeyCode={null}
                  fitView
                  fitViewOptions={FIT_VIEW_OPTIONS}
                  minZoom={0.04}
                  maxZoom={2}
                  nodeDragThreshold={5}
                  connectionRadius={40}
                  zoomOnDoubleClick={false}
                  defaultEdgeOptions={{
                    type: 'smoothstep',
                    markerEnd: { type: MarkerType.ArrowClosed, width: 18, height: 18 },
                  }}
                >
                  <Background variant={BackgroundVariant.Dots} gap={24} size={1} />
                  <MiniMap position="bottom-left" pannable zoomable style={{ width: 148, height: 100 }} />
                </ReactFlow>
              </EdgeRoutingContext.Provider>
            </GraphFlowHighlightContext.Provider>
          </GraphCanvasActions.Provider>
          {searchOpen && (
            <GraphSearch
              query={query}
              hits={hits.length}
              activeIndex={hitIndex}
              labels={{
                placeholder: graphKey('searchPlaceholder'),
                noResults: graphKey('searchNoResults'),
                resultCount: graphKey('searchResultCount'),
                next: graphKey('searchNext'),
                previous: graphKey('searchPrevious'),
                close: graphKey('close'),
              }}
              onQuery={(value) => { setQuery(value); setHitIndex(0) }}
              onNext={() => { stepHit(1) }}
              onPrevious={() => { stepHit(-1) }}
              onClose={() => {
                setSearchOpen(false)
                setQuery('')
                searchButtonRef.current?.focus({ preventScroll: true })
              }}
            />
          )}
          <ZoomBar
            zoom={zoom}
            labels={{
              group: graphKey('zoomGroup'),
              zoomIn: graphKey('zoomIn'),
              zoomOut: graphKey('zoomOut'),
              fit: graphKey('fit'),
            }}
            onZoomIn={() => { void zoomIn() }}
            onZoomOut={() => { void zoomOut() }}
            onFit={() => { void fitView(FIT_VIEW_OPTIONS) }}
          />
          <SelectionToolbar
            count={selectedCount}
            countLabel={graphKey('selectedCount').replace('{count}', String(selectedCount))}
            labels={{
              group: graphKey('selectionGroup'),
              openSubgraph: graphKey('openSubgraphAction'),
              expandSubgraph: graphKey('expandSubgraphShort'),
              askSelection: graphKey('askSelection'),
              interactiveExplain: graphKey('interactiveExplain'),
              practiceSelection: graphKey('practiceSelection'),
              duplicate: graphKey('duplicate'),
              fit: graphKey('fit'),
              delete: graphKey('delete'),
              alignLeft: graphKey('alignLeft'),
              alignTop: graphKey('alignTop'),
              distribute: graphKey('distribute'),
            }}
            {...(selection !== undefined
              && singleHierarchyNode !== undefined
              && singleHierarchyChildGraph !== undefined
              && singleHierarchyChildGraph !== sessionState.workspaceFilePath
              ? {
                onOpenSubgraph: () => {
                  void openLinkedGraph(singleHierarchyChildGraph, 'down', undefined, singleHierarchyNode.id)
                },
              }
              : singleHierarchyNode !== undefined && singleHierarchyChildGraph === undefined
                ? { onExpandSubgraph: () => { void expandSubgraphWithAi(singleHierarchyNode.id) } }
                : {})}
            onAskSelection={() => { void askAboutSelection() }}
            {...(selectedHierarchyNodes.length > 0
              ? { onInteractiveExplain: () => { void explainSelectionInteractive() } }
              : {})}
            onPracticeSelection={() => { void practiceAboutSelection() }}
            onDuplicate={duplicateSelected}
            onDelete={deleteSelected}
            onFit={() => { void fitView(FIT_VIEW_OPTIONS) }}
            onAlignLeft={() => { arrangeSelection('left') }}
            onAlignTop={() => { arrangeSelection('top') }}
            onDistribute={() => { arrangeSelection('distribute') }}
          />
        </div>
        {topBannerCount > 0 && (
          <div
            ref={topBannersRef}
            className={css.topBanners}
            data-avenlo-graph-top-banners=""
          >
            {breadcrumbAncestors.length > 0 && immediateParent !== undefined && (
              <GraphBreadcrumb
                t={graphKey}
                displayTitle={displayTitle}
                immediateParent={immediateParent}
                breadcrumbAncestors={breadcrumbAncestors}
                onOpenLinkedGraph={(path, nav, parentIdx, focusId) => {
                  void openLinkedGraph(path, nav, parentIdx, focusId)
                }}
              />
            )}
            {pendingDistill !== undefined && (
              <div
                className={css.distillBanner}
                role="region"
                aria-label={graphKey('distillBannerLabel')}
                data-avenlo-graph-distill-banner=""
              >
                <div className={css.distillBannerText}>
                  <span className={css.distillBannerTitle} title={pendingDistill.title}>
                    {graphKey('distillBannerTitle').replace('{title}', () => pendingDistill.title)}
                  </span>
                  {pendingDistill.state !== undefined && (
                    <span className={css.distillBannerState} title={pendingDistill.state}>
                      · {pendingDistill.state}
                    </span>
                  )}
                </div>
                <div className={css.distillBannerActions}>
                  <button
                    type="button"
                    className={`${css.distillBannerBtn} ${css.distillBannerPrimary}`}
                    data-avenlo-graph-distill-apply=""
                    onClick={() => { void applyPendingDistillMerge() }}
                  >
                    {graphKey('distillBannerApply')}
                  </button>
                  <button
                    type="button"
                    className={css.distillBannerBtn}
                    data-avenlo-graph-distill-dismiss=""
                    onClick={() => { dismissPendingDistill(sessionId) }}
                  >
                    {graphKey('distillBannerDismiss')}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
        {selected !== undefined && (
          <GraphInspector
            t={graphKey}
            fieldIdPrefix={fieldIdPrefix}
            selected={selected}
            collapsed={inspectorCollapsed}
            labelInputRef={labelInput}
            selection={selection}
            workspaceFilePath={sessionState.workspaceFilePath}
            onToggleCollapsed={updateInspectorCollapsed}
            onResetEditHistory={() => { inspectorHistory.current = false }}
            onBeginEdit={beginInspectorEdit}
            onUpdateSelected={updateSelected}
            onOpenLinkedGraph={(path, nodeId) => { void openLinkedGraph(path, 'down', undefined, nodeId) }}
            onExpandSubgraphWithAi={(nodeId) => { void expandSubgraphWithAi(nodeId) }}
            onCreateChildGraph={(nodeId) => { void createChildGraphForSelected(nodeId) }}
            onExplainInteractive={(nodeId) => { void explainSelectionInteractive(nodeId) }}
          />
        )}
      </div>
      {(nodes.length === 0 || (nodes.length === 1 && edges.length === 0 && nodes[0]?.id === 'start')) && (
        <p className={css.empty}>{graphKey('empty')}</p>
      )}
      <GraphToolbarOverlays
        t={graphKey}
        fieldIdPrefix={fieldIdPrefix}
        selection={selection}
        workspaceFilePath={sessionState.workspaceFilePath}
        workspacePathInput={workspaceSavePath}
        workspaceSaving={workspaceSaving}
        pendingReplace={pendingReplace !== undefined}
        externalText={externalText}
        casConflict={statusNotice?.key === 'externalConflict'}
        conflictDetails={conflictDetails}
        conflictPreview={conflictPreview}
        graphMenu={graphMenu}
        exportMenu={exportMenu}
        moreMenu={moreMenu}
        graphButtonRef={graphButtonRef}
        exportButtonRef={exportButtonRef}
        moreButtonRef={moreButtonRef}
        canExport={canExport}
        treeGraphSummaries={treeGraphSummaries}
        selectedCount={selectedCount}
        routingMode={routingMode}
        renameTarget={renameTarget}
        renaming={renaming}
        onWorkspacePathChange={setWorkspaceSavePath}
        onWorkspaceSaveSubmit={handleWorkspaceSaveSubmit}
        onWorkspaceSaveCancel={() => { setWorkspaceSavePath(undefined) }}
        onConfirmPendingReplace={() => {
          if (pendingReplace === undefined) return
          const action = pendingReplace.run
          setPendingReplace(undefined)
          action()
        }}
        onCancelPendingReplace={() => { setPendingReplace(undefined) }}
        onLoadExternal={handleLoadExternal}
        onAcceptNonConflicting={() => { store.acceptNonConflictingChanges() }}
        onKeepLocal={handleKeepLocal}
        onCloseGraphMenu={closeGraphMenu}
        onCloseExportMenu={closeExportMenu}
        onCloseMoreMenu={closeMoreMenu}
        onRunExportAction={(action) => { void handleExportAction(action) }}
        onSwitchGraph={(filePath) => { void openLinkedGraph(filePath, 'switch') }}
        onOpenRenameDialog={openRenameDialog}
        onCreateBlankGraph={handleCreateBlankGraph}
        onOpenFile={() => { void openFile() }}
        onPromptWorkspaceSave={handlePromptWorkspaceSave}
        onSaveAs={() => { void save(true) }}
        onExportSvg={handleExportSvg}
        onExportPng={() => { void handleExportPng() }}
        onImportClipboard={() => { void importFromClipboard() }}
        onCopyForAi={() => { void copyForAi() }}
        onAddFrame={addFrame}
        onAutoLayout={autoLayout}
        onToggleRoutingMode={() => { setRoutingMode(current => (current === 'orthogonal' ? 'smooth' : 'orthogonal')) }}
        onDuplicateSelected={duplicateSelected}
        onDeleteSelected={deleteSelected}
        onChangeRenameTarget={setRenameTarget}
        onSubmitRename={() => { void submitRenameDialog() }}
      />
      {sendMenu !== undefined && (
        <GraphSendMenuHost
          x={sendMenu.x}
          y={sendMenu.y}
          t={graphKey}
          sessionId={sessionId}
          sendBoundEdit={sendBoundEdit}
          targetId={sendTargetId}
          useSessions={useSessions}
          useWorkspaces={useWorkspaces}
          onTargetChange={setSendTargetId}
          onPick={(intent) => { void sendGraphToSession(intent) }}
          onClose={closeSendMenu}
        />
      )}
      {edgeMenu !== undefined && (
        <GraphEdgeInspector
          t={graphKey}
          edgeMenu={edgeMenu}
          edges={edges}
          onLabelChange={updateEdgeLabel}
          onPickKind={applyEdgeKind}
          onClose={closeEdgeMenu}
        />
      )}
      {templateMenu !== undefined && (
        <TemplateMenu
          x={templateMenu.x}
          y={templateMenu.y}
          labels={{
            title: graphKey('templateMenuTitle'),
            knowledge: graphKey('templateKnowledge'),
            architecture: graphKey('templateArchitecture'),
            exploration: graphKey('templateExploration'),
            practice: graphKey('templatePractice'),
            project: graphKey('templateProject'),
            dialogue: graphKey('templateDialogue'),
            flow: graphKey('templateFlow'),
            state: graphKey('templateState'),
            class: graphKey('templateClass'),
            er: graphKey('templateEr'),
            usecase: graphKey('templateUsecase'),
            component: graphKey('templateComponent'),
            deployment: graphKey('templateDeployment'),
            sequence: graphKey('templateSequence'),
            mathCalculus: graphKey('templateMathCalculus'),
            mathLinalg: graphKey('templateMathLinalg'),
            mathProbability: graphKey('templateMathProbability'),
            mathProof: graphKey('templateMathProof'),
          }}
          onPick={loadTemplate}
          onClose={() => { setTemplateMenu(undefined) }}
        />
      )}
      {shapeMenu !== undefined && (
        <ShapeMenu
          x={shapeMenu.x}
          y={shapeMenu.y}
          labels={{
            title: graphKey('shapeMenuTitle'), card: graphKey('shapeCard'), process: graphKey('shapeProcess'),
            decision: graphKey('shapeDecision'), startend: graphKey('shapeStartend'), state: graphKey('shapeState'),
            class: graphKey('shapeClass'), entity: graphKey('shapeEntity'), sequence: graphKey('shapeSequence'),
            actor: graphKey('shapeActor'), usecase: graphKey('shapeUsecase'), component: graphKey('shapeComponent'),
            database: graphKey('shapeDatabase'), server: graphKey('shapeServer'), cloud: graphKey('shapeCloud'),
          }}
          onPick={addShape}
          onClose={() => { setShapeMenu(undefined) }}
        />
      )}
      {menu !== undefined && (
        <NodeMenu
          x={menu.x}
          y={menu.y}
          label={menuNode?.data.label ?? ''}
          labels={{
            rename: graphKey('rename'),
            copyText: graphKey('copyText'),
            duplicate: graphKey('duplicate'),
            delete: graphKey('deleteNode'),
            openReader: graphKey('openReader'),
            openSubgraph: graphKey('openSubgraphAction'),
            expandSubgraphAi: graphKey('expandSubgraphAi'),
            createBlankSubgraph: graphKey('createBlankSubgraph'),
            interactiveExplain: graphKey('interactiveExplain'),
          }}
          onRename={() => { renameNode(menu.nodeId) }}
          onCopyText={() => { copyNodeText(menu.nodeId) }}
          {...(menuNode !== undefined && isMaterialNode(menuNode)
            ? { onOpenReader: () => { setReaderId(menu.nodeId) } }
            : {})}
          {...(menuNode !== undefined && !isMaterialNode(menuNode)
            ? {
              ...(selection !== undefined
                && menuChildGraph !== undefined
                && menuChildGraph !== sessionState.workspaceFilePath
                ? {
                  onOpenSubgraph: () => {
                    void openLinkedGraph(menuChildGraph, 'down', undefined, menu.nodeId)
                  },
                }
                : menuChildGraph === undefined
                  ? {
                    onExpandSubgraphAi: () => { void expandSubgraphWithAi(menu.nodeId) },
                    ...(selection?.createChildGraph !== undefined && sessionState.workspaceFilePath !== undefined
                      ? { onCreateBlankSubgraph: () => { void createChildGraphForSelected(menu.nodeId) } }
                      : {}),
                  }
                  : {}),
              onInteractiveExplain: () => { void explainSelectionInteractive(menu.nodeId) },
            }
            : {})}
          onDuplicate={() => { duplicateNodes(store.getState().nodes.filter(node => node.id === menu.nodeId)) }}
          onDelete={() => { deleteNode(menu.nodeId) }}
          onClose={() => { setMenu(undefined) }}
        />
      )}
      <footer className={css.footer}>
        <span
          role={activeNotice === undefined ? undefined : 'status'}
          aria-live={activeNotice === undefined ? undefined : 'polite'}
          className={statusIsError ? css.statusError : statusIsWarning ? css.statusWarning : undefined}
        >{activeNotice ?? graphKey('help')}</span>
        {dirty && <span className={css.dirty}>{graphKey('unsaved')}</span>}
      </footer>
      <input
        ref={upload}
        className={css.upload}
        type="file"
        accept=".json,.graph.json,application/json"
        onChange={(event) => { void uploadFile(event.target.files?.[0]); event.target.value = '' }}
      />
    </section>
  )
}

/** Bound body of the `avenlo-graph` sidebar tab. */
export function GraphTab({ t, sessionId, useSessions, useWorkspaces, selection, managedWrites }: GraphTabProps): React.JSX.Element {
  return (
    <ReactFlowProvider key={sessionId}>
      <GraphCanvas
        t={t}
        sessionId={sessionId}
        useSessions={useSessions}
        useWorkspaces={useWorkspaces}
        selection={selection}
        managedWrites={managedWrites}
      />
    </ReactFlowProvider>
  )
}
