/** Memoized React Flow, toolbar, inspector, and overlay callback adapters for `GraphTab`. */
import { useCallback, useState, type Dispatch, type MouseEvent as ReactMouseEvent, type RefObject, type SetStateAction } from 'react'
import type { FitViewOptions } from '@xyflow/react'
import type { EdgeRoutingMode } from './edge-path.ts'
import type { GraphInspectorNodePatch } from './GraphInspector.tsx'
import type { GraphToolbarOverlaysProps } from './GraphToolbar.tsx'
import { isMaterialNode, linkedWorkspaceGraph, type AnyGraphNode, type GraphEdge } from './graph.ts'
import { FIT_VIEW_OPTIONS } from './graph-tab-helpers.ts'
import type { GraphTemplateId } from './graph-templates.ts'
import type { SendIntent } from './SendMenu.tsx'
import type { GraphSelectionRemote } from './selection-remote.ts'
import type { GraphSessionStore } from './session-store.ts'
import type { useGraphSessionActions } from './useGraphSessionActions.ts'
import type { useGraphWorkspaceSync } from './useGraphWorkspaceSync.ts'

export function useGraphTabUiState(sessionId: string) {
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
  const [showGuide, setShowGuide] = useState(() => {
    try { return localStorage.getItem('avenlo.guide.seen') === null } catch { return false }
  })
  return {
    routingMode, setRoutingMode,
    menu, setMenu,
    searchOpen, setSearchOpen,
    query, setQuery,
    hitIndex, setHitIndex,
    readerId, setReaderId,
    shapeMenu, setShapeMenu,
    layoutMenu, setLayoutMenu,
    layoutDirection, setLayoutDirection,
    exportMenu, setExportMenu,
    moreMenu, setMoreMenu,
    templateMenu, setTemplateMenu,
    shortcutsOpen, setShortcutsOpen,
    edgeMenu, setEdgeMenu,
    pendingReplace, setPendingReplace,
    sendMenu, setSendMenu,
    sendTargetId, setSendTargetId,
    showGuide, setShowGuide,
  }
}

export type GraphTabUiState = ReturnType<typeof useGraphTabUiState>

export function buildGraphToolbarOverlaysProps(params: {
  readonly t: GraphToolbarOverlaysProps['t']
  readonly fieldIdPrefix: string
  readonly selection?: GraphSelectionRemote | undefined
  readonly workspaceFilePath?: string | undefined
  readonly externalText?: string | undefined
  readonly casConflict: boolean
  readonly conflictDetails: GraphToolbarOverlaysProps['conflictDetails']
  readonly conflictPreview: GraphToolbarOverlaysProps['conflictPreview']
  readonly canExport: boolean
  readonly selectedCount: number
  readonly ui: GraphTabUiState
  readonly workspaceSync: ReturnType<typeof useGraphWorkspaceSync>
  readonly sessionActions: ReturnType<typeof useGraphSessionActions>
  readonly store: GraphSessionStore
  readonly graphButtonRef: RefObject<HTMLButtonElement | null>
  readonly layoutButtonRef: RefObject<HTMLButtonElement | null>
  readonly exportButtonRef: RefObject<HTMLButtonElement | null>
  readonly moreButtonRef: RefObject<HTMLButtonElement | null>
  readonly closeGraphMenu: () => void
  readonly closeLayoutMenu: () => void
  readonly closeExportMenu: () => void
  readonly closeMoreMenu: () => void
  readonly importFromClipboard: () => Promise<void>
  readonly addFrame: () => void
  readonly autoLayout: (direction?: 'auto' | 'TB' | 'LR') => void
  readonly applyQuickTemplate: (templateId: GraphTemplateId) => void
  readonly duplicateSelected: () => void
  readonly deleteSelected: () => void
}): GraphToolbarOverlaysProps {
  const { ui, workspaceSync, sessionActions, store } = params
  return {
    t: params.t,
    fieldIdPrefix: params.fieldIdPrefix,
    selection: params.selection,
    workspaceFilePath: params.workspaceFilePath,
    workspacePathInput: workspaceSync.workspaceSavePath,
    workspaceSaving: workspaceSync.workspaceSaving,
    pendingReplace: ui.pendingReplace !== undefined,
    externalText: params.externalText,
    casConflict: params.casConflict,
    conflictDetails: params.conflictDetails,
    conflictPreview: params.conflictPreview,
    graphMenu: workspaceSync.graphMenu,
    layoutMenu: ui.layoutMenu,
    layoutDirection: ui.layoutDirection,
    exportMenu: ui.exportMenu,
    moreMenu: ui.moreMenu,
    graphButtonRef: params.graphButtonRef,
    layoutButtonRef: params.layoutButtonRef,
    exportButtonRef: params.exportButtonRef,
    moreButtonRef: params.moreButtonRef,
    canExport: params.canExport,
    treeGraphSummaries: workspaceSync.treeGraphSummaries,
    selectedCount: params.selectedCount,
    routingMode: ui.routingMode,
    renameTarget: workspaceSync.renameTarget,
    renaming: workspaceSync.renaming,
    onWorkspacePathChange: workspaceSync.setWorkspaceSavePath,
    onWorkspaceSaveSubmit: workspaceSync.handleWorkspaceSaveSubmit,
    onWorkspaceSaveCancel: () => { workspaceSync.setWorkspaceSavePath(undefined) },
    onConfirmPendingReplace: () => {
      if (ui.pendingReplace === undefined) return
      const action = ui.pendingReplace.run
      ui.setPendingReplace(undefined)
      action()
    },
    onCancelPendingReplace: () => { ui.setPendingReplace(undefined) },
    onLoadExternal: workspaceSync.handleLoadExternal,
    onAcceptNonConflicting: () => { store.acceptNonConflictingChanges() },
    onKeepLocal: workspaceSync.handleKeepLocal,
    onCloseGraphMenu: params.closeGraphMenu,
    onCloseLayoutMenu: params.closeLayoutMenu,
    onCloseExportMenu: params.closeExportMenu,
    onCloseMoreMenu: params.closeMoreMenu,
    onRunExportAction: (action) => { void sessionActions.handleExportAction(action) },
    onSwitchGraph: (filePath) => { void workspaceSync.openLinkedGraph(filePath, 'switch') },
    onOpenRenameDialog: workspaceSync.openRenameDialog,
    onCreateBlankGraph: workspaceSync.handleCreateBlankGraph,
    onOpenFile: () => { void workspaceSync.openFile() },
    onPromptWorkspaceSave: workspaceSync.handlePromptWorkspaceSave,
    onSaveAs: () => { void workspaceSync.save(true) },
    onImportClipboard: () => { void params.importFromClipboard() },
    onCopyForAi: () => { void sessionActions.copyForAi() },
    onOpenShapeMenu: (x, y) => { ui.setShapeMenu({ x, y }) },
    onAddFrame: params.addFrame,
    onAutoLayout: params.autoLayout,
    onApplyQuickTemplate: params.applyQuickTemplate,
    onOpenShortcuts: () => { ui.setShortcutsOpen(true) },
    onToggleRoutingMode: () => { ui.setRoutingMode(current => (current === 'orthogonal' ? 'smooth' : 'orthogonal')) },
    onDuplicateSelected: params.duplicateSelected,
    onDeleteSelected: params.deleteSelected,
    onChangeRenameTarget: workspaceSync.setRenameTarget,
    onSubmitRename: () => { void workspaceSync.submitRenameDialog() },
  }
}

type GraphAskSource = Parameters<ReturnType<typeof useGraphSessionActions>['askAboutSource']>[1]
type GraphStudyPrompt = Parameters<ReturnType<typeof useGraphSessionActions>['draftStudyPrompt']>[0]

export interface UseGraphCanvasCallbacksOptions {
  readonly sessionId: string
  readonly store: GraphSessionStore
  readonly selection?: GraphSelectionRemote | undefined
  readonly workspaceFilePath?: string | undefined
  readonly selected: AnyGraphNode | undefined
  readonly searchOpen: boolean
  readonly graphMenu: { x: number; y: number } | undefined
  readonly labelInputRef: RefObject<HTMLInputElement | null>
  readonly fitTimerRef: RefObject<number | undefined>
  readonly edgeLabelHistoryRef: RefObject<boolean>
  readonly inspectorHistoryRef: RefObject<boolean>
  readonly setMenu: Dispatch<SetStateAction<{ x: number; y: number; nodeId: string } | undefined>>
  readonly setEdgeMenu: Dispatch<SetStateAction<{ x: number; y: number; edgeId: string } | undefined>>
  readonly setGraphMenu: Dispatch<SetStateAction<{ x: number; y: number } | undefined>>
  readonly setLayoutMenu: Dispatch<SetStateAction<{ x: number; y: number } | undefined>>
  readonly setExportMenu: Dispatch<SetStateAction<{ x: number; y: number } | undefined>>
  readonly setMoreMenu: Dispatch<SetStateAction<{ x: number; y: number } | undefined>>
  readonly setSendMenu: Dispatch<SetStateAction<{ x: number; y: number } | undefined>>
  readonly setTemplateMenu: Dispatch<SetStateAction<{ x: number; y: number } | undefined>>
  readonly setShapeMenu: Dispatch<SetStateAction<{ x: number; y: number } | undefined>>
  readonly setShortcutsOpen: Dispatch<SetStateAction<boolean>>
  readonly setSearchOpen: Dispatch<SetStateAction<boolean>>
  readonly setQuery: Dispatch<SetStateAction<string>>
  readonly setHitIndex: Dispatch<SetStateAction<number>>
  readonly setReaderId: Dispatch<SetStateAction<string | undefined>>
  readonly selectOnly: (id: string) => void
  readonly updateInspectorCollapsed: (next: boolean) => void
  readonly updateDraggingNode: (dragging: boolean) => void
  readonly handleDragStart: (ev: unknown, node: AnyGraphNode) => void
  readonly handleDragStop: () => void
  readonly clearFlowHover: () => void
  readonly listWorkspaceGraphs: () => void
  readonly openLinkedGraph: (
    path: string,
    navigation: 'down' | 'back' | 'switch',
    parentIndex?: number,
    explicitFocusNodeId?: string,
  ) => Promise<void>
  readonly createChildGraphForSelected: (explicitNodeId?: string) => Promise<void>
  readonly autoLayout: (direction?: 'auto' | 'TB' | 'LR') => void
  readonly closeSearch: () => void
  readonly save: (saveAs?: boolean) => Promise<void>
  readonly stepReader: (delta: number) => void
  readonly downloadAttachment: () => Promise<void>
  readonly stepHit: (delta: number) => void
  readonly fitView: (options?: FitViewOptions<AnyGraphNode>) => Promise<boolean>
  readonly expandSubgraphWithAi: (explicitNodeId?: string) => Promise<void>
  readonly askAboutSelection: () => Promise<void>
  readonly explainSelectionInteractive: (explicitNodeId?: string) => Promise<void>
  readonly arrangeSelection: (mode: 'left' | 'top' | 'distribute') => void
  readonly applyPendingDistillMerge: () => Promise<void>
  readonly dismissPendingDistill: (sessionId: string) => void
  readonly askAboutSource: (nodeId: string, source: GraphAskSource) => Promise<void>
  readonly draftStudyPrompt: (detail: GraphStudyPrompt) => Promise<void>
  readonly sendGraphToSession: (intent: SendIntent) => Promise<void>
  readonly duplicateNodes: (nodes: AnyGraphNode[]) => void
  readonly undo: () => void
  readonly onDismissGuide?: (() => void) | undefined
}

export function useGraphCanvasCallbacks({
  sessionId,
  store,
  selection,
  workspaceFilePath,
  selected,
  searchOpen,
  graphMenu,
  labelInputRef,
  fitTimerRef,
  edgeLabelHistoryRef,
  inspectorHistoryRef,
  setMenu,
  setEdgeMenu,
  setGraphMenu,
  setLayoutMenu,
  setExportMenu,
  setMoreMenu,
  setSendMenu,
  setTemplateMenu,
  setShapeMenu,
  setShortcutsOpen,
  setSearchOpen,
  setQuery,
  setHitIndex,
  setReaderId,
  selectOnly,
  updateInspectorCollapsed,
  updateDraggingNode,
  handleDragStart,
  handleDragStop,
  clearFlowHover,
  listWorkspaceGraphs,
  openLinkedGraph,
  createChildGraphForSelected,
  autoLayout,
  closeSearch,
  save,
  stepReader,
  downloadAttachment,
  stepHit,
  fitView,
  expandSubgraphWithAi,
  askAboutSelection,
  explainSelectionInteractive,
  arrangeSelection,
  applyPendingDistillMerge,
  dismissPendingDistill,
  askAboutSource,
  draftStudyPrompt,
  sendGraphToSession,
  duplicateNodes,
  undo,
  onDismissGuide,
}: UseGraphCanvasCallbacksOptions) {
  const renameNode = useCallback((id: string) => {
    selectOnly(id)
    updateInspectorCollapsed(false)
    window.setTimeout(() => labelInputRef.current?.focus(), 60)
  }, [labelInputRef, selectOnly, updateInspectorCollapsed])

  const onNodeDragStart = useCallback((ev: unknown, node: AnyGraphNode) => {
    updateDraggingNode(true)
    handleDragStart(ev, node)
  }, [handleDragStart, updateDraggingNode])

  const onNodeDragStop = useCallback(() => {
    updateDraggingNode(false)
    handleDragStop()
  }, [handleDragStop, updateDraggingNode])

  const handleMoveStart = useCallback((e: MouseEvent | TouchEvent | null) => {
    if (e !== null) window.clearTimeout(fitTimerRef.current)
  }, [fitTimerRef])

  const handleMoveEnd = useCallback((e: MouseEvent | TouchEvent | null, vp: { x: number; y: number; zoom: number }) => {
    if (e !== null) store.rememberWorkspaceViewport(vp)
  }, [store])

  const handlePaneClick = useCallback(() => {
    setMenu(undefined)
    clearFlowHover()
  }, [clearFlowHover, setMenu])

  const handleEdgeContextMenu = useCallback((e: ReactMouseEvent, edge: GraphEdge) => {
    e.preventDefault()
    onDismissGuide?.()
    edgeLabelHistoryRef.current = false
    setEdgeMenu({ x: e.clientX, y: e.clientY, edgeId: edge.id })
  }, [edgeLabelHistoryRef, onDismissGuide, setEdgeMenu])

  const handleNodeContextMenu = useCallback((e: ReactMouseEvent, n: AnyGraphNode) => {
    e.preventDefault()
    onDismissGuide?.()
    setMenu({ x: e.clientX, y: e.clientY, nodeId: n.id })
  }, [onDismissGuide, setMenu])

  const handleNodeDoubleClick = useCallback((_: ReactMouseEvent, node: AnyGraphNode) => {
    if (isMaterialNode(node)) { setReaderId(node.id); return }
    const childPath = linkedWorkspaceGraph(node)
    if (selection !== undefined && childPath !== undefined && childPath !== workspaceFilePath) {
      void openLinkedGraph(childPath, 'down', undefined, node.id)
      return
    }
    renameNode(node.id)
  }, [openLinkedGraph, renameNode, selection, setReaderId, workspaceFilePath])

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

  const closeGraphMenu = useCallback(() => { setGraphMenu(undefined) }, [setGraphMenu])
  const closeLayoutMenu = useCallback(() => { setLayoutMenu(undefined) }, [setLayoutMenu])
  const closeExportMenu = useCallback(() => { setExportMenu(undefined) }, [setExportMenu])
  const closeMoreMenu = useCallback(() => { setMoreMenu(undefined) }, [setMoreMenu])
  const closeSendMenu = useCallback(() => { setSendMenu(undefined) }, [setSendMenu])
  const closeEdgeMenu = useCallback(() => { setEdgeMenu(undefined) }, [setEdgeMenu])
  const closeTemplateMenu = useCallback(() => { setTemplateMenu(undefined) }, [setTemplateMenu])
  const closeShapeMenu = useCallback(() => { setShapeMenu(undefined) }, [setShapeMenu])
  const closeNodeMenu = useCallback(() => { setMenu(undefined) }, [setMenu])
  const closeShortcuts = useCallback(() => { setShortcutsOpen(false) }, [setShortcutsOpen])
  const handlePrevMaterial = useCallback(() => { stepReader(-1) }, [stepReader])
  const handleNextMaterial = useCallback(() => { stepReader(1) }, [stepReader])
  const handleDownloadAttachmentClick = useCallback(() => { void downloadAttachment() }, [downloadAttachment])
  const handleToggleGraphMenu = useCallback((x: number, y: number) => {
    if (graphMenu === undefined) {
      onDismissGuide?.()
      listWorkspaceGraphs()
      setGraphMenu({ x, y })
    } else {
      setGraphMenu(undefined)
    }
  }, [graphMenu, listWorkspaceGraphs, onDismissGuide, setGraphMenu])
  const handleToggleShapeMenu = useCallback((x: number, y: number) => {
    onDismissGuide?.()
    setShapeMenu(current => (current !== undefined ? undefined : { x, y }))
  }, [onDismissGuide, setShapeMenu])
  const handleToggleTemplateMenu = useCallback((x: number, y: number) => {
    onDismissGuide?.()
    setTemplateMenu(current => (current !== undefined ? undefined : { x, y }))
  }, [onDismissGuide, setTemplateMenu])
  const handleOpenLinkedGraphNav = useCallback(
    (path: string, nav: 'down' | 'back' | 'switch', parentIdx?: number, focusId?: string) => {
      void openLinkedGraph(path, nav, parentIdx, focusId)
    },
    [openLinkedGraph],
  )
  const handleCreateChildGraphClick = useCallback(() => { void createChildGraphForSelected() }, [createChildGraphForSelected])
  const handleAutoLayoutClick = useCallback(() => { autoLayout('auto') }, [autoLayout])
  const handleToggleLayoutMenu = useCallback((x: number, y: number) => {
    onDismissGuide?.()
    setLayoutMenu(current => (current !== undefined ? undefined : { x, y }))
  }, [onDismissGuide, setLayoutMenu])
  const handleOpenOrCloseSearch = useCallback(() => {
    if (searchOpen) closeSearch()
    else setSearchOpen(true)
  }, [closeSearch, searchOpen, setSearchOpen])
  const handleSaveClick = useCallback(() => { void save(false) }, [save])
  const handleToggleExportMenu = useCallback((x: number, y: number) => {
    onDismissGuide?.()
    setExportMenu(current => (current !== undefined ? undefined : { x, y }))
  }, [onDismissGuide, setExportMenu])
  const handleToggleSendMenu = useCallback((x: number, y: number) => {
    onDismissGuide?.()
    setSendMenu(current => (current !== undefined ? undefined : { x, y }))
  }, [onDismissGuide, setSendMenu])
  const handleToggleMoreMenu = useCallback((x: number, y: number) => {
    onDismissGuide?.()
    setMoreMenu(current => (current !== undefined ? undefined : { x, y }))
  }, [onDismissGuide, setMoreMenu])
  const handleSearchQueryChange = useCallback((value: string) => { setQuery(value); setHitIndex(0) }, [setHitIndex, setQuery])
  const handleNextHit = useCallback(() => { stepHit(1) }, [stepHit])
  const handlePreviousHit = useCallback(() => { stepHit(-1) }, [stepHit])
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
  const handleResetInspectorHistory = useCallback(() => { inspectorHistoryRef.current = false }, [inspectorHistoryRef])
  const handleCreateChildGraphNode = useCallback((nodeId: string) => {
    void createChildGraphForSelected(nodeId)
  }, [createChildGraphForSelected])
  const handleExplainInteractiveNode = useCallback((nodeId: string) => {
    void explainSelectionInteractive(nodeId)
  }, [explainSelectionInteractive])
  const handleAskAboutSourceClick = useCallback((nodeId: string, source: GraphAskSource) => {
    void askAboutSource(nodeId, source)
  }, [askAboutSource])
  const handleStudyPrompt = useCallback((detail: GraphStudyPrompt) => {
    void draftStudyPrompt(detail)
  }, [draftStudyPrompt])
  const handleSendPick = useCallback((intent: SendIntent) => {
    void sendGraphToSession(intent)
  }, [sendGraphToSession])
  const handleDuplicateNodeById = useCallback((nodeId: string) => {
    duplicateNodes(store.getState().nodes.filter(node => node.id === nodeId))
  }, [duplicateNodes, store])
  const handleUndoDelete = useCallback(() => {
    undo()
    store.setStatus(undefined)
  }, [store, undo])

  return {
    renameNode,
    onNodeDragStart,
    onNodeDragStop,
    handleMoveStart,
    handleMoveEnd,
    handlePaneClick,
    handleEdgeContextMenu,
    handleNodeContextMenu,
    handleNodeDoubleClick,
    updateSelected,
    closeGraphMenu,
    closeLayoutMenu,
    closeExportMenu,
    closeMoreMenu,
    closeSendMenu,
    closeEdgeMenu,
    closeTemplateMenu,
    closeShapeMenu,
    closeNodeMenu,
    closeShortcuts,
    handlePrevMaterial,
    handleNextMaterial,
    handleDownloadAttachmentClick,
    handleToggleGraphMenu,
    handleToggleShapeMenu,
    handleToggleTemplateMenu,
    handleOpenLinkedGraphNav,
    handleCreateChildGraphClick,
    handleAutoLayoutClick,
    handleToggleLayoutMenu,
    handleOpenOrCloseSearch,
    handleSaveClick,
    handleToggleExportMenu,
    handleToggleSendMenu,
    handleToggleMoreMenu,
    handleSearchQueryChange,
    handleNextHit,
    handlePreviousHit,
    handleFitView,
    handleOpenSubgraphDown,
    handleExpandSubgraphNode,
    handleAskSelectionClick,
    handleInteractiveExplainClick,
    handleAlignLeft,
    handleAlignTop,
    handleDistribute,
    handleApplyDistillClick,
    handleDismissDistillClick,
    handleResetInspectorHistory,
    handleCreateChildGraphNode,
    handleExplainInteractiveNode,
    handleAskAboutSourceClick,
    handleStudyPrompt,
    handleSendPick,
    handleDuplicateNodeById,
    handleUndoDelete,
  }
}
