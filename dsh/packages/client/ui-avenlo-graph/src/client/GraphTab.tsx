/** Avenlo right-side React Flow workbench: shared per-Session store, 3-way merge, layered frames, and citations. */
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  Background, BackgroundVariant, ConnectionMode,
  MiniMap, ReactFlow, ReactFlowProvider, SelectionMode,
  useReactFlow, useStore,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import { EMPTY_GRAPH_FLOW_HIGHLIGHT, GraphCanvasActions, GraphFlowHighlightContext, type GraphFlowHighlight } from './canvas-actions.ts'
import type { EdgeRoutingMode } from './edge-path.ts'
import {
  DEFAULT_EDGE_OPTIONS, EdgeDraggingContext, FlowHighlightStoreContext,
  MINIMAP_STYLE, PAN_ON_DRAG, useFlowHighlightBridge, useGraphDragState,
} from './flow-highlight-store.ts'
import { EdgeRoutingContext, GraphEdgeView } from './GraphEdgeView.tsx'
import { GraphFrameView } from './GraphFrameView.tsx'
import { GraphInspector, type GraphInspectorNodePatch } from './GraphInspector.tsx'
import { GraphMaterialView } from './GraphMaterialView.tsx'
import { GraphNodeView } from './GraphNodeView.tsx'
import type { ReaderMaterial } from './GraphReader.tsx'
import {
  GraphCanvasChromeOverlays,
  GraphTabFloatingMenus,
  GraphTopBanners,
  GraphWorkspaceLeadOverlays,
} from './GraphTabOverlays.tsx'
import { GraphToolbar } from './GraphToolbar.tsx'
import { reportStorageFallback } from './session-store-helpers.ts'
import { useCollapsedFrameProjection } from './useCollapsedFrameProjection.ts'
import {
  buildGraphTemplate,
  GRAPH_TEMPLATES,
  type GraphTemplateId,
} from './graph-templates.ts'
import {
  isFrameNode, isMaterialNode, linkedWorkspaceGraph, parseGraph,
  type AnyGraphNode, type GraphEdge, type GraphNodeData,
} from './graph.ts'
import { TemplateIcon } from './icons.tsx'
import {
  computeAutoLayoutGraph,
  computeFlowHighlight,
  computeViewNodes,
  FIT_DELAY,
  FIT_VIEW_OPTIONS,
  formatStatus,
  isGraphStatusError,
  isGraphStatusWarning,
  isSafeGraphRelPath,
} from './graph-tab-helpers.ts'
import type { GraphKey } from './locales.ts'
import { storedGraphAttachment } from './material.ts'
import { searchGraph } from './search.ts'
import { selectionResult, type GraphSelectionRemote } from './selection-remote.ts'
import { useGraphSessionStore } from './session-store.ts'
import { templateGraph, type DiagramTemplateId } from './templates.ts'
import { useGraphCanvasEditing } from './useGraphCanvasEditing.ts'
import { useGraphCanvasInteractions } from './useGraphCanvasInteractions.ts'
import { useGraphSessionActions } from './useGraphSessionActions.ts'
import { useGraphWorkspaceSync } from './useGraphWorkspaceSync.ts'
import css from './GraphTab.module.css'

/** Minimal theme snapshot shape compatible with `ui-theme`'s `useTheme` global standard prop. */
export interface GraphThemeSnapshot {
  readonly active: { readonly colorScheme: 'light' | 'dark' }
}

/** Selector hook compatible with `ui-theme`'s `useTheme` global standard prop. */
export type GraphUseThemeHook = <T>(selector: (snapshot: GraphThemeSnapshot) => T) => T

const selectThemeColorScheme = (snapshot: GraphThemeSnapshot): 'light' | 'dark' => snapshot.active.colorScheme

type GraphTabProps = PropsRuntime<'sidebar.right.pane.tab'> & PropsLocale<'avenloGraph'> & {
  selection?: GraphSelectionRemote | undefined
  managedWrites?: boolean | undefined
  useTheme?: GraphUseThemeHook | undefined
  getThemeColorScheme?: (() => 'light' | 'dark' | undefined) | undefined
}

interface GraphCanvasProps {
  t: (key: GraphKey) => string
  sessionId: string
  useSessions: GraphTabProps['useSessions']
  useWorkspaces: GraphTabProps['useWorkspaces']
  selection?: GraphSelectionRemote | undefined
  managedWrites?: boolean | undefined
  useTheme?: GraphUseThemeHook | undefined
  getThemeColorScheme?: (() => 'light' | 'dark' | undefined) | undefined
}

interface GraphCanvasBodyProps extends Omit<GraphCanvasProps, 'useTheme' | 'getThemeColorScheme'> {
  themeColorScheme: 'light' | 'dark'
}

const nodeTypes = { graph: GraphNodeView, frame: GraphFrameView, material: GraphMaterialView }
const edgeTypes = { smoothstep: GraphEdgeView }

function GraphCanvasBody({
  t, sessionId, useSessions, useWorkspaces, selection, managedWrites, themeColorScheme,
}: GraphCanvasBodyProps): React.JSX.Element {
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

  const graphKey = useCallback((key: GraphKey) => t(key), [t])
  const sessionActionLockRef = useRef(false)
  const upload = useRef<HTMLInputElement>(null)
  const labelInput = useRef<HTMLInputElement>(null)
  const graphButtonRef = useRef<HTMLButtonElement>(null)
  const layoutButtonRef = useRef<HTMLButtonElement>(null)
  const searchButtonRef = useRef<HTMLButtonElement>(null)
  const exportButtonRef = useRef<HTMLButtonElement>(null)
  const moreButtonRef = useRef<HTMLButtonElement>(null)
  const edgeLabelHistory = useRef(false)
  const inspectorHistory = useRef(false)
  const canvas = useRef<HTMLDivElement>(null)
  const shell = useRef<HTMLElement>(null)
  const workspaceRef = useRef<HTMLDivElement>(null)
  const topBannersRef = useRef<HTMLDivElement>(null)

  const [routingMode, setRoutingMode] = useState<EdgeRoutingMode>('orthogonal')
  const [menu, setMenu] = useState<{ x: number; y: number; nodeId: string } | undefined>(undefined)
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [hitIndex, setHitIndex] = useState(0)
  const [readerId, setReaderId] = useState<string | undefined>(undefined)
  const [shapeMenu, setShapeMenu] = useState<{ x: number; y: number } | undefined>(undefined)
  const [layoutMenu, setLayoutMenu] = useState<{ x: number; y: number } | undefined>(undefined)
  const [layoutDirection, setLayoutDirection] = useState<'auto' | 'TB' | 'LR'>('auto')
  const [exportMenu, setExportMenu] = useState<{ x: number; y: number } | undefined>(undefined)
  const [moreMenu, setMoreMenu] = useState<{ x: number; y: number } | undefined>(undefined)
  const [templateMenu, setTemplateMenu] = useState<{ x: number; y: number } | undefined>(undefined)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [edgeMenu, setEdgeMenu] = useState<{ x: number; y: number; edgeId: string } | undefined>(undefined)
  const [pendingReplace, setPendingReplace] = useState<{ run: () => void } | undefined>(undefined)
  const [sendMenu, setSendMenu] = useState<{ x: number; y: number } | undefined>(undefined)
  const [sendTargetId, setSendTargetId] = useState<string>(sessionId)
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null)
  const { isDraggingNode, updateDraggingNode } = useGraphDragState()
  const [showGuide, setShowGuide] = useState(() => {
    try { return localStorage.getItem('avenlo.guide.seen') === null } catch { return false }
  })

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

  const linkedNode = nodes.find(node => node.selected === true)
  const linkedGraph = linkedNode === undefined ? undefined : linkedWorkspaceGraph(linkedNode)
  const currentSessionTitle = useSessions(state => state.byId[sessionId as SessionId]?.title)
  const sendTargetTitle = useSessions(state => state.byId[sendTargetId as SessionId]?.title)
  const sendBoundEdit = sendTargetId === sessionId && sessionState.workspaceFilePath !== undefined && sessionState.workspaceId !== undefined

  const guardReplace = useCallback((run: () => void) => {
    if (!store.getState().dirty) { run(); return }
    setPendingReplace({ run })
  }, [store])

  const clearReader = useCallback(() => { setReaderId(undefined) }, [])

  const workspaceSync = useGraphWorkspaceSync({
    sessionId,
    store,
    sessionState,
    selection,
    t: graphKey,
    getViewport,
    currentSessionTitle,
    parentGraphPath,
    parentNodeId,
    linkedGraph,
    sessionActionLockRef,
    uploadInputRef: upload,
    guardReplace,
    onClearReader: clearReader,
  })
  const {
    autoSaveSaving,
    rpcSignal,
    flushSave,
    graphMenu,
    setGraphMenu,
    renameTarget,
    setRenameTarget,
    renaming,
    workspaceSavePath,
    setWorkspaceSavePath,
    workspaceSaving,
    breadcrumbAncestors,
    immediateParent,
    treeGraphSummaries,
    displayTitle,
    listWorkspaceGraphs,
    openLinkedGraph,
    openLinkedGraphRef,
    createChildGraphForSelected,
    openRenameDialog,
    submitRenameDialog,
    handleCreateBlankGraph,
    save,
    openFile,
    uploadFile,
    handleLoadExternal,
    handleKeepLocal,
    handleWorkspaceSaveSubmit,
    handlePromptWorkspaceSave,
  } = workspaceSync

  const selectOnly = useCallback((id: string) => {
    store.setNodes(current => current.map(node => ({ ...node, selected: node.id === id })), { persist: false })
  }, [store])

  const sessionActions = useGraphSessionActions({
    sessionId,
    store,
    fileName,
    displayTitle,
    routingMode,
    themeColorScheme,
    selection,
    t: graphKey,
    rpcSignal,
    flushSave,
    selectOnly,
    parentGraphPath,
    parentNodeId,
    sendTargetId,
    sendTargetTitle,
    sessionActionLockRef,
  })
  const {
    pendingDistill,
    dismissPendingDistill,
    notifyGraphCoEdited,
    sendGraphToSession,
    askAboutSelection,
    expandSubgraphWithAi,
    explainSelectionInteractive,
    askAboutSource,
    applyPendingDistillMerge,
    copyForAi,
    handleExportAction,
  } = sessionActions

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
  const canExport = nodes.length > 0
  useEffect(() => {
    if (!canExport) setExportMenu(undefined)
  }, [canExport])

  const hits = useMemo(() => (query.trim() === '' ? [] : searchGraph(nodes, query)), [nodes, query])
  const hitIds = useMemo(() => new Set(hits.map(hit => hit.nodeId)), [hits])
  const activeHitId = hits[hitIndex]?.nodeId
  const materials = useMemo(() => nodes.filter(isMaterialNode), [nodes])
  const readerIndex = materials.findIndex(node => node.id === readerId)
  const readerNode = readerIndex >= 0 ? materials[readerIndex] : undefined
  const originalAttachment = useMemo(
    () => storedGraphAttachment(readerNode?.data.carried?.node?.attachment),
    [readerNode?.data.carried?.node?.attachment],
  )

  const downloadAttachment = useCallback(async (): Promise<void> => {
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
  }, [originalAttachment, rpcSignal, selection, sessionId, store])

  const readerMaterial: ReaderMaterial | undefined = readerNode === undefined ? undefined : {
    id: readerNode.id,
    label: readerNode.data.label,
    material: readerNode.data.material,
    ...(readerNode.data.content === undefined ? {} : { content: readerNode.data.content }),
    ...(readerNode.data.href === undefined ? {} : { href: readerNode.data.href }),
    ...(readerNode.data.fileName === undefined ? {} : { fileName: readerNode.data.fileName }),
    ...(readerNode.data.mime === undefined ? {} : { mime: readerNode.data.mime }),
  }

  const projected = useCollapsedFrameProjection(nodes, edges, isDraggingNode)
  const effectiveHoveredNodeId = useMemo(() => {
    if (hoveredNodeId === null || projected.hiddenNodeIds.has(hoveredNodeId)) return null
    const target = projected.nodes.find(node => node.id === hoveredNodeId)
    return target !== undefined && target.hidden !== true ? hoveredNodeId : null
  }, [hoveredNodeId, projected])
  useEffect(() => {
    void sessionState.syncGeneration
    setHoveredNodeId(null)
  }, [sessionState.syncGeneration])
  useEffect(() => {
    if (hoveredNodeId !== null && effectiveHoveredNodeId === null) {
      setHoveredNodeId(null)
    }
  }, [hoveredNodeId, effectiveHoveredNodeId])
  const flowHighlight = useMemo<GraphFlowHighlight>(
    () => (isDraggingNode
      ? EMPTY_GRAPH_FLOW_HIGHLIGHT
      : computeFlowHighlight(projected.nodes, projected.edges, effectiveHoveredNodeId, query)),
    [isDraggingNode, projected.nodes, projected.edges, effectiveHoveredNodeId, query],
  )
  const flowHighlightStore = useFlowHighlightBridge(flowHighlight)
  const viewNodes = useMemo(
    () => computeViewNodes(projected.nodes, query, hitIds, activeHitId, flowHighlight),
    [projected.nodes, query, hitIds, activeHitId, flowHighlight],
  )
  const viewEdges = projected.edges

  const status = formatStatus(t, statusNotice)
  const statusIsError = isGraphStatusError(statusNotice?.key)
  const statusIsWarning = isGraphStatusWarning(statusNotice?.key)

  const hasBreadcrumb = breadcrumbAncestors.length > 0 && immediateParent !== undefined
  const hasDistillBanner = pendingDistill !== undefined
  const topBannerCount = (hasBreadcrumb ? 1 : 0) + (hasDistillBanner ? 1 : 0)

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

  const {
    nodesChange,
    edgesChange,
    connect,
    connectEnd,
    addNodeAt,
    addNode,
    deleteSelected,
    duplicateNodes,
    duplicateSelected,
    deleteNode,
    copyNodeText,
    arrangeSelection,
    applyEdgeKind,
    updateEdgeLabel,
    addShape,
    addFrame,
    canvasActions,
  } = useGraphCanvasEditing({
    store,
    t: graphKey,
    canvasRef: canvas,
    edgeLabelHistoryRef: edgeLabelHistory,
    openLinkedGraphRef,
    screenToFlowPosition,
    seedCarriedForEmptyCanvas,
    updateDraggingNode,
    pushHistory,
    markDirty,
    notifyGraphCoEdited,
  })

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

  const applyTemplate = useCallback((id: DiagramTemplateId) => {
    const graph = templateGraph(id)
    store.replaceWithGraph(graph, graph.name ?? t('fileName'), undefined)
  }, [store, t])

  const loadTemplate = useCallback((id: DiagramTemplateId) => {
    guardReplace(() => { applyTemplate(id) })
  }, [applyTemplate, guardReplace])

  const applyQuickTemplate = useCallback((templateId: GraphTemplateId) => {
    const locale = /[\u4e00-\u9fff]/u.test(t('title')) ? 'zh' : 'en'
    const built = buildGraphTemplate(templateId, locale)
    store.replaceWithGraph(built.graph, built.title, { key: 'templateAppliedUndoHint' })
  }, [store, t])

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
    setLayoutDirection(direction)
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

  const closeSearch = useCallback(() => {
    setSearchOpen(false)
    setQuery('')
    setHitIndex(0)
    searchButtonRef.current?.focus({ preventScroll: true })
  }, [])

  const dismissGuide = useCallback(() => {
    setShowGuide(false)
    try { localStorage.setItem('avenlo.guide.seen', '1') } catch (error: unknown) {
      reportStorageFallback('dismissGuide', error)
    }
  }, [])

  const hasOpenOverlay = menu !== undefined
    || edgeMenu !== undefined
    || shapeMenu !== undefined
    || layoutMenu !== undefined
    || sendMenu !== undefined
    || templateMenu !== undefined
    || exportMenu !== undefined
    || moreMenu !== undefined
    || graphMenu !== undefined
    || renameTarget !== undefined
    || readerId !== undefined
    || workspaceSavePath !== undefined
    || pendingReplace !== undefined
    || shortcutsOpen

  const {
    inspectorCollapsed,
    updateInspectorCollapsed,
    handleDragStart,
    handleDrag,
    handleDragStop,
    handleDrop,
  } = useGraphCanvasInteractions({
    sessionId,
    store,
    selection,
    shellRef: shell,
    canvasRef: canvas,
    workspaceRef,
    topBannersRef,
    topBannerCount,
    screenToFlowPosition,
    rpcSignal,
    pushHistory,
    markDirty,
    undo,
    redo,
    save,
    deleteSelected,
    importGraphText,
    hasOpenOverlay,
    searchOpen,
    onOpenSearch: () => { setSearchOpen(true) },
    onCloseSearch: closeSearch,
    showGuide,
    onDismissGuide: dismissGuide,
    onToggleShortcuts: () => { setShortcutsOpen(current => !current) },
  })

  const renameNode = useCallback((id: string) => {
    selectOnly(id)
    updateInspectorCollapsed(false)
    window.setTimeout(() => labelInput.current?.focus(), 60)
  }, [selectOnly, updateInspectorCollapsed])

  const onNodeDragStart = useCallback((ev: unknown, node: AnyGraphNode) => {
    updateDraggingNode(true); handleDragStart(ev, node)
  }, [handleDragStart, updateDraggingNode])
  const onNodeDragStop = useCallback(() => { updateDraggingNode(false); handleDragStop() }, [handleDragStop, updateDraggingNode])
  const handleMoveStart = useCallback((e: MouseEvent | TouchEvent | null) => {
    if (e !== null) window.clearTimeout(fitTimer.current)
  }, [])
  const handleMoveEnd = useCallback((e: MouseEvent | TouchEvent | null, vp: { x: number; y: number; zoom: number }) => {
    if (e !== null) store.rememberWorkspaceViewport(vp)
  }, [store])
  const handleNodeMouseEnter = useCallback((_: React.MouseEvent, n: AnyGraphNode) => {
    if (!isFrameNode(n)) setHoveredNodeId(n.id)
  }, [])
  const handleNodeMouseLeave = useCallback((_: React.MouseEvent, n: AnyGraphNode) => {
    setHoveredNodeId(cur => (cur === n.id ? null : cur))
  }, [])
  const handlePaneClick = useCallback(() => { setMenu(undefined); setHoveredNodeId(null) }, [])
  const handleEdgeContextMenu = useCallback((e: React.MouseEvent, edge: GraphEdge) => {
    e.preventDefault(); edgeLabelHistory.current = false; setEdgeMenu({ x: e.clientX, y: e.clientY, edgeId: edge.id })
  }, [])
  const handleNodeContextMenu = useCallback((e: React.MouseEvent, n: AnyGraphNode) => {
    e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, nodeId: n.id })
  }, [])
  const handleNodeDoubleClick = useCallback((_: React.MouseEvent, node: AnyGraphNode) => {
    if (isMaterialNode(node)) { setReaderId(node.id); return }
    const childPath = linkedWorkspaceGraph(node)
    if (selection !== undefined && childPath !== undefined && childPath !== sessionState.workspaceFilePath) {
      void openLinkedGraph(childPath, 'down', undefined, node.id)
      return
    }
    renameNode(node.id)
  }, [openLinkedGraph, renameNode, selection, sessionState.workspaceFilePath])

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

  const closeGraphMenu = useCallback(() => { setGraphMenu(undefined) }, [setGraphMenu])
  const closeLayoutMenu = useCallback(() => { setLayoutMenu(undefined) }, [])
  const closeExportMenu = useCallback(() => { setExportMenu(undefined) }, [])
  const closeMoreMenu = useCallback(() => { setMoreMenu(undefined) }, [])
  const closeSendMenu = useCallback(() => { setSendMenu(undefined) }, [])
  const closeEdgeMenu = useCallback(() => { setEdgeMenu(undefined) }, [])
  const closeTemplateMenu = useCallback(() => { setTemplateMenu(undefined) }, [])
  const closeShapeMenu = useCallback(() => { setShapeMenu(undefined) }, [])
  const closeNodeMenu = useCallback(() => { setMenu(undefined) }, [])
  const closeShortcuts = useCallback(() => { setShortcutsOpen(false) }, [])
  const handlePrevMaterial = useCallback(() => { stepReader(-1) }, [stepReader])
  const handleNextMaterial = useCallback(() => { stepReader(1) }, [stepReader])
  const handleDownloadAttachmentClick = useCallback(() => { void downloadAttachment() }, [downloadAttachment])
  const handleToggleGraphMenu = useCallback((x: number, y: number) => {
    if (graphMenu === undefined) {
      listWorkspaceGraphs()
      setGraphMenu({ x, y })
    } else {
      setGraphMenu(undefined)
    }
  }, [graphMenu, listWorkspaceGraphs, setGraphMenu])
  const handleToggleShapeMenu = useCallback((x: number, y: number) => {
    setShapeMenu(current => (current !== undefined ? undefined : { x, y }))
  }, [])
  const handleToggleTemplateMenu = useCallback((x: number, y: number) => {
    setTemplateMenu(current => (current !== undefined ? undefined : { x, y }))
  }, [])
  const handleOpenLinkedGraphNav = useCallback(
    (path: string, nav: 'down' | 'back' | 'switch', parentIdx?: number, focusId?: string) => {
      void openLinkedGraph(path, nav, parentIdx, focusId)
    },
    [openLinkedGraph],
  )
  const handleCreateChildGraphClick = useCallback(() => { void createChildGraphForSelected() }, [createChildGraphForSelected])
  const handleAutoLayoutClick = useCallback(() => { autoLayout('auto') }, [autoLayout])
  const handleToggleLayoutMenu = useCallback((x: number, y: number) => {
    setLayoutMenu(current => (current !== undefined ? undefined : { x, y }))
  }, [])
  const handleOpenOrCloseSearch = useCallback(() => {
    if (searchOpen) closeSearch()
    else setSearchOpen(true)
  }, [closeSearch, searchOpen])
  const handleSaveClick = useCallback(() => { void save(false) }, [save])
  const handleToggleExportMenu = useCallback((x: number, y: number) => {
    setExportMenu(current => (current !== undefined ? undefined : { x, y }))
  }, [])
  const handleToggleSendMenu = useCallback((x: number, y: number) => {
    setSendMenu(current => (current !== undefined ? undefined : { x, y }))
  }, [])
  const handleToggleMoreMenu = useCallback((x: number, y: number) => {
    setMoreMenu(current => (current !== undefined ? undefined : { x, y }))
  }, [])
  const handleSearchQueryChange = useCallback((value: string) => { setQuery(value); setHitIndex(0) }, [])
  const handleNextHit = useCallback(() => { stepHit(1) }, [stepHit])
  const handlePreviousHit = useCallback(() => { stepHit(-1) }, [stepHit])
  const handleZoomIn = useCallback(() => { void zoomIn() }, [zoomIn])
  const handleZoomOut = useCallback(() => { void zoomOut() }, [zoomOut])
  const handleFitView = useCallback(() => { void fitView(FIT_VIEW_OPTIONS) }, [fitView])
  const handleOpenSubgraphDown = useCallback((childGraph: string, nodeId?: string) => {
    void openLinkedGraph(childGraph, 'down', undefined, nodeId)
  }, [openLinkedGraph])
  const handleExpandSubgraphNode = useCallback((nodeId: string) => {
    void expandSubgraphWithAi(nodeId)
  }, [expandSubgraphWithAi])
  const handleAskSelectionClick = useCallback(() => { void askAboutSelection() }, [askAboutSelection])
  const handleInteractiveExplainClick = useCallback(() => { void explainSelectionInteractive() }, [explainSelectionInteractive])
  const handleAlignLeft = useCallback(() => { arrangeSelection('left') }, [arrangeSelection])
  const handleAlignTop = useCallback(() => { arrangeSelection('top') }, [arrangeSelection])
  const handleDistribute = useCallback(() => { arrangeSelection('distribute') }, [arrangeSelection])
  const handleApplyDistillClick = useCallback(() => { void applyPendingDistillMerge() }, [applyPendingDistillMerge])
  const handleDismissDistillClick = useCallback(
    () => { dismissPendingDistill(sessionId) },
    [dismissPendingDistill, sessionId],
  )
  const handleResetInspectorHistory = useCallback(() => { inspectorHistory.current = false }, [inspectorHistory])
  const handleCreateChildGraphNode = useCallback((nodeId: string) => {
    void createChildGraphForSelected(nodeId)
  }, [createChildGraphForSelected])
  const handleExplainInteractiveNode = useCallback((nodeId: string) => {
    void explainSelectionInteractive(nodeId)
  }, [explainSelectionInteractive])
  const handleAskAboutSourceClick = useCallback((nodeId: string, source: Parameters<typeof askAboutSource>[1]) => {
    void askAboutSource(nodeId, source)
  }, [askAboutSource])
  const handleSendPick = useCallback((intent: Parameters<typeof sendGraphToSession>[0]) => {
    void sendGraphToSession(intent)
  }, [sendGraphToSession])
  const handleDuplicateNodeById = useCallback((nodeId: string) => {
    duplicateNodes(store.getState().nodes.filter(node => node.id === nodeId))
  }, [duplicateNodes, store])

  return (
    <section ref={shell} className={css.root} aria-label={graphKey('title')}>
      <div
        ref={workspaceRef}
        className={css.workspace}
        data-top-banners={topBannerCount > 0 ? String(topBannerCount) : undefined}
      >
        <GraphWorkspaceLeadOverlays
          t={graphKey}
          showGuide={showGuide}
          onDismissGuide={dismissGuide}
          readerMaterial={readerMaterial}
          readerIndex={readerIndex}
          materialCount={materials.length}
          canDownloadAttachment={originalAttachment !== undefined && selection?.readAttachment !== undefined}
          onCloseReader={clearReader}
          onPreviousMaterial={handlePrevMaterial}
          onNextMaterial={handleNextMaterial}
          onSaveReaderContent={saveReaderContent}
          onDownloadAttachment={handleDownloadAttachmentClick}
        />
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
            layoutMenuOpen={layoutMenu !== undefined}
            sendMenuOpen={sendMenu !== undefined}
            searchOpen={searchOpen}
            graphButtonRef={graphButtonRef}
            layoutButtonRef={layoutButtonRef}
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
            onToggleGraphMenu={handleToggleGraphMenu}
            onAddNode={addNode}
            onOpenShapeMenu={handleToggleShapeMenu}
            onOpenTemplateMenu={handleToggleTemplateMenu}
            onOpenLinkedGraph={handleOpenLinkedGraphNav}
            onCreateChildGraph={handleCreateChildGraphClick}
            onUndo={undo}
            onRedo={redo}
            onAutoLayout={handleAutoLayoutClick}
            onToggleLayoutMenu={handleToggleLayoutMenu}
            onOpenSearch={handleOpenOrCloseSearch}
            onSave={handleSaveClick}
            onToggleExportMenu={handleToggleExportMenu}
            onOpenSendMenu={handleToggleSendMenu}
            onToggleMoreMenu={handleToggleMoreMenu}
          />
          <GraphCanvasActions.Provider value={canvasActions}>
            <GraphFlowHighlightContext.Provider value={EMPTY_GRAPH_FLOW_HIGHLIGHT}>
              <FlowHighlightStoreContext.Provider value={flowHighlightStore}>
                <EdgeDraggingContext.Provider value={isDraggingNode}>
                  <EdgeRoutingContext.Provider value={routingMode}>
                    <ReactFlow<AnyGraphNode, GraphEdge>
                      onMoveStart={handleMoveStart}
                      onMoveEnd={handleMoveEnd}
                      nodes={viewNodes}
                      edges={viewEdges}
                      nodeTypes={nodeTypes}
                      edgeTypes={edgeTypes}
                      onNodesChange={nodesChange}
                      onEdgesChange={edgesChange}
                      onConnect={connect}
                      onConnectEnd={connectEnd}
                      connectionMode={ConnectionMode.Loose}
                      onNodeDragStart={onNodeDragStart}
                      onNodeDrag={handleDrag}
                      onNodeDragStop={onNodeDragStop}
                      onNodeMouseEnter={handleNodeMouseEnter}
                      onNodeMouseLeave={handleNodeMouseLeave}
                      onPaneClick={handlePaneClick}
                      onEdgeContextMenu={handleEdgeContextMenu}
                      onNodeContextMenu={handleNodeContextMenu}
                      onNodeDoubleClick={handleNodeDoubleClick}
                      selectionOnDrag
                      selectionMode={SelectionMode.Partial}
                      panOnDrag={PAN_ON_DRAG}
                      deleteKeyCode={null}
                      fitView
                      fitViewOptions={FIT_VIEW_OPTIONS}
                      minZoom={0.04}
                      maxZoom={2}
                      nodeDragThreshold={5}
                      connectionRadius={40}
                      zoomOnDoubleClick={false}
                      defaultEdgeOptions={DEFAULT_EDGE_OPTIONS}
                    >
                      <Background variant={BackgroundVariant.Dots} gap={24} size={1.4} />
                      <MiniMap position="bottom-left" pannable zoomable style={MINIMAP_STYLE} />
                    </ReactFlow>
                  </EdgeRoutingContext.Provider>
                </EdgeDraggingContext.Provider>
              </FlowHighlightStoreContext.Provider>
            </GraphFlowHighlightContext.Provider>
          </GraphCanvasActions.Provider>
          <GraphCanvasChromeOverlays
            t={graphKey}
            searchOpen={searchOpen}
            query={query}
            hitCount={hits.length}
            activeHitIndex={hitIndex}
            onQueryChange={handleSearchQueryChange}
            onNextHit={handleNextHit}
            onPreviousHit={handlePreviousHit}
            onCloseSearch={closeSearch}
            zoom={zoom}
            onZoomIn={handleZoomIn}
            onZoomOut={handleZoomOut}
            onFitView={handleFitView}
            selectedCount={selectedCount}
            selection={selection}
            workspaceFilePath={sessionState.workspaceFilePath}
            singleHierarchyNode={singleHierarchyNode}
            singleHierarchyChildGraph={singleHierarchyChildGraph}
            hasSelectedHierarchyNodes={selectedHierarchyNodes.length > 0}
            onOpenSubgraph={handleOpenSubgraphDown}
            onExpandSubgraph={handleExpandSubgraphNode}
            onAskSelection={handleAskSelectionClick}
            onInteractiveExplain={handleInteractiveExplainClick}
            onDuplicateSelected={duplicateSelected}
            onDeleteSelected={deleteSelected}
            onAlignLeft={handleAlignLeft}
            onAlignTop={handleAlignTop}
            onDistribute={handleDistribute}
          />
        </div>
        <GraphTopBanners
          t={graphKey}
          topBannersRef={topBannersRef}
          displayTitle={displayTitle}
          immediateParent={immediateParent}
          breadcrumbAncestors={breadcrumbAncestors}
          pendingDistill={pendingDistill}
          onOpenLinkedGraph={handleOpenLinkedGraphNav}
          onApplyDistill={handleApplyDistillClick}
          onDismissDistill={handleDismissDistillClick}
        />
        {selected !== undefined && (
          <GraphInspector
            t={graphKey}
            fieldIdPrefix={fieldIdPrefix}
            selected={selected}
            collapsed={inspectorCollapsed}
            labelInputRef={labelInput}
            selection={selection}
            sessionId={sessionId}
            workspaceFilePath={sessionState.workspaceFilePath}
            onToggleCollapsed={updateInspectorCollapsed}
            onResetEditHistory={handleResetInspectorHistory}
            onBeginEdit={beginInspectorEdit}
            onUpdateSelected={updateSelected}
            onOpenLinkedGraph={handleOpenSubgraphDown}
            onExpandSubgraphWithAi={handleExpandSubgraphNode}
            onCreateChildGraph={handleCreateChildGraphNode}
            onExplainInteractive={handleExplainInteractiveNode}
            onAskAboutSource={handleAskAboutSourceClick}
          />
        )}
      </div>
      {nodes.length === 0 ? (
        <div
          className={css.emptyStage}
          role="region"
          aria-label={graphKey('quickStartTemplatesTitle')}
          data-avenlo-empty-templates=""
        >
          <p className={css.emptyLead}>{graphKey('empty')}</p>
          <div className={css.emptyTemplateStrip}>
            <span className={css.emptyTemplateHeading}>{graphKey('quickStartTemplatesTitle')}</span>
            <div className={css.emptyTemplateGrid}>
              {GRAPH_TEMPLATES.map(template => (
                <button
                  key={template.id}
                  type="button"
                  className={css.emptyTemplateBtn}
                  title={graphKey(template.descriptionKey)}
                  data-quick-template={template.id}
                  onClick={() => { applyQuickTemplate(template.id) }}
                >
                  <span className={css.emptyTemplateIcon} aria-hidden="true"><TemplateIcon size={14} /></span>
                  <span className={css.emptyTemplateTitle}>{graphKey(template.titleKey)}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : (nodes.length === 1 && edges.length === 0 && nodes[0]?.id === 'start') && (
        <p className={css.empty}>{graphKey('empty')}</p>
      )}
      <GraphTabFloatingMenus
        t={graphKey}
        sessionId={sessionId}
        selection={selection}
        workspaceFilePath={sessionState.workspaceFilePath}
        toolbarOverlays={{
          t: graphKey,
          fieldIdPrefix,
          selection,
          workspaceFilePath: sessionState.workspaceFilePath,
          workspacePathInput: workspaceSavePath,
          workspaceSaving,
          pendingReplace: pendingReplace !== undefined,
          externalText,
          casConflict: statusNotice?.key === 'externalConflict',
          conflictDetails,
          conflictPreview,
          graphMenu,
          layoutMenu,
          layoutDirection,
          exportMenu,
          moreMenu,
          graphButtonRef,
          layoutButtonRef,
          exportButtonRef,
          moreButtonRef,
          canExport,
          treeGraphSummaries,
          selectedCount,
          routingMode,
          renameTarget,
          renaming,
          onWorkspacePathChange: setWorkspaceSavePath,
          onWorkspaceSaveSubmit: handleWorkspaceSaveSubmit,
          onWorkspaceSaveCancel: () => { setWorkspaceSavePath(undefined) },
          onConfirmPendingReplace: () => {
            if (pendingReplace === undefined) return
            const action = pendingReplace.run
            setPendingReplace(undefined)
            action()
          },
          onCancelPendingReplace: () => { setPendingReplace(undefined) },
          onLoadExternal: handleLoadExternal,
          onAcceptNonConflicting: () => { store.acceptNonConflictingChanges() },
          onKeepLocal: handleKeepLocal,
          onCloseGraphMenu: closeGraphMenu,
          onCloseLayoutMenu: closeLayoutMenu,
          onCloseExportMenu: closeExportMenu,
          onCloseMoreMenu: closeMoreMenu,
          onRunExportAction: (action) => { void handleExportAction(action) },
          onSwitchGraph: (filePath) => { void openLinkedGraph(filePath, 'switch') },
          onOpenRenameDialog: openRenameDialog,
          onCreateBlankGraph: handleCreateBlankGraph,
          onOpenFile: () => { void openFile() },
          onPromptWorkspaceSave: handlePromptWorkspaceSave,
          onSaveAs: () => { void save(true) },
          onImportClipboard: () => { void importFromClipboard() },
          onCopyForAi: () => { void copyForAi() },
          onAddFrame: addFrame,
          onAutoLayout: autoLayout,
          onApplyQuickTemplate: applyQuickTemplate,
          onOpenShortcuts: () => { setShortcutsOpen(true) },
          onToggleRoutingMode: () => { setRoutingMode(current => (current === 'orthogonal' ? 'smooth' : 'orthogonal')) },
          onDuplicateSelected: duplicateSelected,
          onDeleteSelected: deleteSelected,
          onChangeRenameTarget: setRenameTarget,
          onSubmitRename: () => { void submitRenameDialog() },
        }}
        sendMenu={sendMenu} sendBoundEdit={sendBoundEdit} sendTargetId={sendTargetId}
        useSessions={useSessions} useWorkspaces={useWorkspaces}
        onSendTargetChange={setSendTargetId} onCloseSendMenu={closeSendMenu}
        onSendPick={handleSendPick}
        edgeMenu={edgeMenu} edges={edges}
        onEdgeLabelChange={updateEdgeLabel} onEdgePickKind={applyEdgeKind} onCloseEdgeMenu={closeEdgeMenu}
        templateMenu={templateMenu} onPickTemplate={loadTemplate} onCloseTemplateMenu={closeTemplateMenu}
        shapeMenu={shapeMenu} onPickShape={addShape} onCloseShapeMenu={closeShapeMenu}
        nodeMenu={menu} menuNode={menuNode} menuChildGraph={menuChildGraph}
        onRenameNode={renameNode} onCopyNodeText={copyNodeText} onOpenReader={setReaderId}
        onOpenSubgraph={handleOpenSubgraphDown}
        onExpandSubgraphAi={handleExpandSubgraphNode}
        onCreateBlankSubgraph={handleCreateChildGraphNode}
        onInteractiveExplainNode={handleExplainInteractiveNode}
        onDuplicateNode={handleDuplicateNodeById}
        onDeleteNode={deleteNode} onCloseNodeMenu={closeNodeMenu}
        shortcutsOpen={shortcutsOpen} onCloseShortcuts={closeShortcuts}
      />
      <footer className={css.footer}>
        <span
          role={activeNotice === undefined ? undefined : 'status'}
          aria-live={activeNotice === undefined ? undefined : 'polite'}
          className={statusIsError ? css.statusError : statusIsWarning ? css.statusWarning : undefined}
        >{activeNotice ?? graphKey('help')}</span>
        {(statusNotice?.key === 'deletedNodesUndoHint' || statusNotice?.key === 'deletedSingleNodeUndoHint') && canUndo && (
          <button type="button" className={css.footerUndoBtn} onClick={() => { undo(); store.setStatus(undefined) }}>
            {graphKey('undo')}
          </button>
        )}
        {dirty && <span className={css.dirty}>{graphKey('unsaved')}</span>}
      </footer>
      <input
        ref={upload} className={css.upload} type="file" accept=".json,.graph.json,application/json"
        onChange={(event) => { void uploadFile(event.target.files?.[0]); event.target.value = '' }}
      />
    </section>
  )
}

function GraphCanvasWithTheme({
  useTheme, ...rest
}: Omit<GraphCanvasProps, 'useTheme' | 'getThemeColorScheme'> & { readonly useTheme: GraphUseThemeHook }): React.JSX.Element {
  const themeColorScheme = useTheme(selectThemeColorScheme)
  return <GraphCanvasBody {...rest} themeColorScheme={themeColorScheme} />
}

/** Shared canvas surface mounted inside both `GraphTab` and `GraphPanel`. */
export function GraphCanvas({
  useTheme, getThemeColorScheme, ...rest
}: GraphCanvasProps): React.JSX.Element {
  if (useTheme !== undefined) {
    return <GraphCanvasWithTheme {...rest} useTheme={useTheme} />
  }
  return <GraphCanvasBody {...rest} themeColorScheme={getThemeColorScheme?.() ?? 'light'} />
}

/** Bound body of the `avenlo-graph` sidebar tab. */
export function GraphTab({
  t, sessionId, useSessions, useWorkspaces, selection, managedWrites, useTheme, getThemeColorScheme,
}: GraphTabProps): React.JSX.Element {
  return (
    <ReactFlowProvider key={sessionId}>
      <GraphCanvas
        t={t} sessionId={sessionId} useSessions={useSessions}
        useWorkspaces={useWorkspaces} selection={selection} managedWrites={managedWrites}
        useTheme={useTheme} getThemeColorScheme={getThemeColorScheme}
      />
    </ReactFlowProvider>
  )
}
