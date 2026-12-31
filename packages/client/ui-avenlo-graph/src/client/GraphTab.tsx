/** Avenlo right-side React Flow workbench: shared per-Session store, 3-way merge, layered frames, and citations. */
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  Background, BackgroundVariant, ConnectionMode,
  MiniMap, ReactFlow, ReactFlowProvider, SelectionMode,
  useReactFlow,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { useCallback, useEffect, useId, useMemo, useRef } from 'react'
import type * as React from 'react'
import { EMPTY_GRAPH_FLOW_HIGHLIGHT, GraphCanvasActions, GraphFlowHighlightContext } from './canvas-actions.ts'
import {
  DEFAULT_EDGE_OPTIONS, EdgeDraggingContext, FlowHighlightStoreContext,
  MINIMAP_STYLE, PAN_ON_DRAG, useGraphDragState, useImperativeFlowHighlight,
} from './flow-highlight-store.ts'
import { EdgeRoutingContext, GraphEdgeView } from './GraphEdgeView.tsx'
import { GraphFrameView } from './GraphFrameView.tsx'
import { GraphInspector } from './GraphInspector.tsx'
import { GraphMaterialView } from './GraphMaterialView.tsx'
import { GraphNodeView } from './GraphNodeView.tsx'
import {
  GraphCanvasChromeOverlays,
  GraphTabFloatingMenus,
  GraphTopBanners,
  GraphWorkspaceLeadOverlays,
} from './GraphTabOverlays.tsx'
import { GraphTabEmptyStage, GraphTabFooter } from './GraphTabStageChrome.tsx'
import { GraphToolbar } from './GraphToolbar.tsx'
import { useCollapsedFrameProjection } from './useCollapsedFrameProjection.ts'
import {
  isMaterialNode, linkedWorkspaceGraph,
  type AnyGraphNode, type GraphEdge,
} from './graph.ts'
import {
  computeFlowHighlight,
  computeViewNodes,
  FIT_VIEW_OPTIONS,
  formatStatus,
  isGraphStatusError,
  isGraphStatusWarning,
  shouldShowGraphMiniMap,
} from './graph-tab-helpers.ts'
import type { GraphKey } from './locales.ts'
import type { GraphSelectionRemote } from './selection-remote.ts'
import { useGraphSessionStore } from './session-store.ts'
import {
  buildGraphToolbarOverlaysProps,
  useGraphCanvasCallbacks,
  useGraphTabUiState,
} from './useGraphCanvasCallbacks.ts'
import { useGraphCanvasEditing } from './useGraphCanvasEditing.ts'
import { useGraphCanvasInteractions } from './useGraphCanvasInteractions.ts'
import {
  useGraphCarriedParent,
  useGraphReaderTemplates,
  useGraphViewportFit,
} from './useGraphReaderTemplates.ts'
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
    fitView, getViewport, setViewport, screenToFlowPosition, setCenter, viewportInitialized,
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

  const ui = useGraphTabUiState(sessionId)
  const {
    routingMode, menu, setMenu, searchOpen, setSearchOpen, query, setQuery, hitIndex, setHitIndex,
    readerId, setReaderId, shapeMenu, setShapeMenu, layoutMenu, setLayoutMenu, setLayoutDirection,
    exportMenu, setExportMenu, moreMenu, setMoreMenu, templateMenu, setTemplateMenu,
    shortcutsOpen, setShortcutsOpen, edgeMenu, setEdgeMenu, pendingReplace, setPendingReplace,
    sendMenu, setSendMenu, sendTargetId, setSendTargetId, showGuide, setShowGuide,
  } = ui
  const { isDraggingNode, updateDraggingNode } = useGraphDragState()

  const { parentGraphPath, parentNodeId, seedCarriedForEmptyCanvas } = useGraphCarriedParent({
    nodes,
    store,
    documentParentGraph: sessionState.documentMeta.parentGraph,
    documentParentNodeId: sessionState.documentMeta.parentNodeId,
    baseParentGraph: sessionState.baseGraph?.parentGraph,
    baseParentNodeId: sessionState.baseGraph?.parentNodeId,
  })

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
    workspaceSavePath,
    breadcrumbAncestors,
    immediateParent,
    displayTitle,
    listWorkspaceGraphs,
    openLinkedGraph,
    openLinkedGraphRef,
    createChildGraphForSelected,
    save,
    uploadFile,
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
    draftStudyPrompt,
    applyPendingDistillMerge,
  } = sessionActions

  const { fitTimer, fitWhenSettled } = useGraphViewportFit({
    store,
    viewportInitialized,
    activeWorkspacePath: sessionState.workspaceFilePath,
    fitView,
    getViewport,
    setViewport,
  })

  const canExport = nodes.length > 0
  useEffect(() => {
    if (!canExport) setExportMenu(undefined)
  }, [canExport])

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
    hits,
    hitIds,
    activeHitId,
    materials,
    readerIndex,
    originalAttachment,
    readerMaterial,
    downloadAttachment,
    saveReaderContent,
    stepReader,
    importGraphText,
    importFromClipboard,
    loadTemplate,
    applyQuickTemplate,
    stepHit,
    autoLayout,
    closeSearch,
    dismissGuide,
  } = useGraphReaderTemplates({
    sessionId,
    store,
    nodes,
    t: graphKey,
    selection,
    rpcSignal,
    canvasRef: canvas,
    searchButtonRef,
    query,
    hitIndex,
    readerId,
    setSearchOpen,
    setQuery,
    setHitIndex,
    setReaderId,
    setLayoutDirection,
    setShowGuide,
    guardReplace,
    pushHistory,
    fitWhenSettled,
    fitView,
    getViewport,
    setCenter,
  })

  const projected = useCollapsedFrameProjection(nodes, edges, isDraggingNode)
  const {
    store: flowHighlightStore,
    onNodeMouseEnter: handleNodeMouseEnter,
    onNodeMouseLeave: handleNodeMouseLeave,
    clearHover: clearFlowHover,
  } = useImperativeFlowHighlight({
    nodes: projected.nodes,
    edges: projected.edges,
    hiddenNodeIds: projected.hiddenNodeIds,
    query,
    isDraggingNode,
    syncGeneration: sessionState.syncGeneration,
    canvasRef: canvas,
    computeHighlight: computeFlowHighlight,
  })
  const viewNodes = useMemo(
    () => computeViewNodes(projected.nodes, query, hitIds, activeHitId),
    [projected.nodes, query, hitIds, activeHitId],
  )
  const viewEdges = projected.edges

  const status = formatStatus(t, statusNotice)
  const statusIsError = isGraphStatusError(statusNotice?.key)
  const statusIsWarning = isGraphStatusWarning(statusNotice?.key)

  const hasBreadcrumb = breadcrumbAncestors.length > 0 && immediateParent !== undefined
  const hasDistillBanner = pendingDistill !== undefined
  const topBannerCount = (hasBreadcrumb ? 1 : 0) + (hasDistillBanner ? 1 : 0)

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
    showMiniMap,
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

  const selected = nodes.find(node => node.selected)
  const selectedId = selected?.id
  useEffect(() => {
    inspectorHistory.current = false
  }, [selectedId, sessionState.syncGeneration])
  const menuNode = menu === undefined ? undefined : nodes.find(node => node.id === menu.nodeId)
  const menuChildGraph = menuNode !== undefined && !isMaterialNode(menuNode)
    ? linkedWorkspaceGraph(menuNode)
    : undefined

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

  const callbacks = useGraphCanvasCallbacks({
    sessionId,
    store,
    selection,
    workspaceFilePath: sessionState.workspaceFilePath,
    selected,
    searchOpen,
    graphMenu,
    labelInputRef: labelInput,
    fitTimerRef: fitTimer,
    edgeLabelHistoryRef: edgeLabelHistory,
    inspectorHistoryRef: inspectorHistory,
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
    onDismissGuide: dismissGuide,
  })
  const miniMapVisible = shouldShowGraphMiniMap(viewNodes, showMiniMap)

  return (
    <section ref={shell} className={css.root} aria-label={graphKey('title')}>
      <div
        ref={workspaceRef}
        className={css.workspace}
        data-top-banners={topBannerCount > 0 ? String(topBannerCount) : undefined}
      >
        <GraphWorkspaceLeadOverlays
          t={graphKey}
          showGuide={showGuide && !hasOpenOverlay && nodes.length > 0}
          onDismissGuide={dismissGuide}
          readerMaterial={readerMaterial}
          readerIndex={readerIndex}
          materialCount={materials.length}
          canDownloadAttachment={originalAttachment !== undefined && selection?.readAttachment !== undefined}
          onCloseReader={clearReader}
          onPreviousMaterial={callbacks.handlePrevMaterial}
          onNextMaterial={callbacks.handleNextMaterial}
          onSaveReaderContent={saveReaderContent}
          onDownloadAttachment={callbacks.handleDownloadAttachmentClick}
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
            onToggleGraphMenu={callbacks.handleToggleGraphMenu}
            onAddNode={addNode}
            onOpenShapeMenu={callbacks.handleToggleShapeMenu}
            onOpenTemplateMenu={callbacks.handleToggleTemplateMenu}
            onOpenLinkedGraph={callbacks.handleOpenLinkedGraphNav}
            onCreateChildGraph={callbacks.handleCreateChildGraphClick}
            onUndo={undo}
            onRedo={redo}
            onAutoLayout={callbacks.handleAutoLayoutClick}
            onToggleLayoutMenu={callbacks.handleToggleLayoutMenu}
            onOpenSearch={callbacks.handleOpenOrCloseSearch}
            onSave={callbacks.handleSaveClick}
            onToggleExportMenu={callbacks.handleToggleExportMenu}
            onOpenSendMenu={callbacks.handleToggleSendMenu}
            onToggleMoreMenu={callbacks.handleToggleMoreMenu}
          />
          <GraphCanvasActions.Provider value={canvasActions}>
            <GraphFlowHighlightContext.Provider value={EMPTY_GRAPH_FLOW_HIGHLIGHT}>
              <FlowHighlightStoreContext.Provider value={flowHighlightStore}>
                <EdgeDraggingContext.Provider value={isDraggingNode}>
                  <EdgeRoutingContext.Provider value={routingMode}>
                    <ReactFlow<AnyGraphNode, GraphEdge>
                      onMoveStart={callbacks.handleMoveStart}
                      onMoveEnd={callbacks.handleMoveEnd}
                      nodes={viewNodes}
                      edges={viewEdges}
                      nodeTypes={nodeTypes}
                      edgeTypes={edgeTypes}
                      onNodesChange={nodesChange}
                      onEdgesChange={edgesChange}
                      onConnect={connect}
                      onConnectEnd={connectEnd}
                      connectionMode={ConnectionMode.Loose}
                      onNodeDragStart={callbacks.onNodeDragStart}
                      onNodeDrag={handleDrag}
                      onNodeDragStop={callbacks.onNodeDragStop}
                      onNodeMouseEnter={handleNodeMouseEnter}
                      onNodeMouseLeave={handleNodeMouseLeave}
                      onPaneClick={callbacks.handlePaneClick}
                      onEdgeContextMenu={callbacks.handleEdgeContextMenu}
                      onNodeContextMenu={callbacks.handleNodeContextMenu}
                      onNodeDoubleClick={callbacks.handleNodeDoubleClick}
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
                      onlyRenderVisibleElements={viewNodes.length >= 60}
                      defaultEdgeOptions={DEFAULT_EDGE_OPTIONS}
                    >
                      <Background variant={BackgroundVariant.Dots} gap={24} size={1.4} />
                      {miniMapVisible && <MiniMap position="bottom-left" pannable zoomable style={MINIMAP_STYLE} />}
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
            onQueryChange={callbacks.handleSearchQueryChange}
            onNextHit={callbacks.handleNextHit}
            onPreviousHit={callbacks.handlePreviousHit}
            onCloseSearch={closeSearch}
            onFitView={callbacks.handleFitView}
            selectedCount={selectedCount}
            selection={selection}
            workspaceFilePath={sessionState.workspaceFilePath}
            singleHierarchyNode={singleHierarchyNode}
            singleHierarchyChildGraph={singleHierarchyChildGraph}
            hasSelectedHierarchyNodes={selectedHierarchyNodes.length > 0}
            onOpenSubgraph={callbacks.handleOpenSubgraphDown}
            onExpandSubgraph={callbacks.handleExpandSubgraphNode}
            onAskSelection={callbacks.handleAskSelectionClick}
            onInteractiveExplain={callbacks.handleInteractiveExplainClick}
            onDuplicateSelected={duplicateSelected}
            onDeleteSelected={deleteSelected}
            onAlignLeft={callbacks.handleAlignLeft}
            onAlignTop={callbacks.handleAlignTop}
            onDistribute={callbacks.handleDistribute}
          />
        </div>
        <GraphTopBanners
          t={graphKey}
          topBannersRef={topBannersRef}
          displayTitle={displayTitle}
          immediateParent={immediateParent}
          breadcrumbAncestors={breadcrumbAncestors}
          pendingDistill={pendingDistill}
          onOpenLinkedGraph={callbacks.handleOpenLinkedGraphNav}
          onApplyDistill={callbacks.handleApplyDistillClick}
          onDismissDistill={callbacks.handleDismissDistillClick}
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
            onResetEditHistory={callbacks.handleResetInspectorHistory}
            onBeginEdit={beginInspectorEdit}
            onUpdateSelected={callbacks.updateSelected}
            onOpenLinkedGraph={callbacks.handleOpenSubgraphDown}
            onExpandSubgraphWithAi={callbacks.handleExpandSubgraphNode}
            onCreateChildGraph={callbacks.handleCreateChildGraphNode}
            onExplainInteractive={callbacks.handleExplainInteractiveNode}
            onAskAboutSource={callbacks.handleAskAboutSourceClick}
            onStudyPrompt={callbacks.handleStudyPrompt}
          />
        )}
      </div>
      <GraphTabEmptyStage
        t={graphKey}
        nodeCount={nodes.length}
        edgeCount={edges.length}
        firstNodeId={nodes[0]?.id}
        onApplyQuickTemplate={applyQuickTemplate}
      />
      <GraphTabFloatingMenus
        t={graphKey}
        sessionId={sessionId}
        selection={selection}
        workspaceFilePath={sessionState.workspaceFilePath}
        toolbarOverlays={buildGraphToolbarOverlaysProps({
          t: graphKey,
          fieldIdPrefix,
          selection,
          workspaceFilePath: sessionState.workspaceFilePath,
          externalText,
          casConflict: statusNotice?.key === 'externalConflict',
          conflictDetails,
          conflictPreview,
          canExport,
          selectedCount,
          ui,
          workspaceSync,
          sessionActions,
          store,
          graphButtonRef,
          layoutButtonRef,
          exportButtonRef,
          moreButtonRef,
          closeGraphMenu: callbacks.closeGraphMenu,
          closeLayoutMenu: callbacks.closeLayoutMenu,
          closeExportMenu: callbacks.closeExportMenu,
          closeMoreMenu: callbacks.closeMoreMenu,
          importFromClipboard,
          addFrame,
          autoLayout,
          applyQuickTemplate,
          duplicateSelected,
          deleteSelected,
        })}
        sendMenu={sendMenu} sendBoundEdit={sendBoundEdit} sendTargetId={sendTargetId}
        useSessions={useSessions} useWorkspaces={useWorkspaces}
        onSendTargetChange={setSendTargetId} onCloseSendMenu={callbacks.closeSendMenu}
        onSendPick={callbacks.handleSendPick}
        edgeMenu={edgeMenu} edges={edges}
        onEdgeLabelChange={updateEdgeLabel} onEdgePickKind={applyEdgeKind} onCloseEdgeMenu={callbacks.closeEdgeMenu}
        templateMenu={templateMenu} onPickTemplate={loadTemplate} onCloseTemplateMenu={callbacks.closeTemplateMenu}
        shapeMenu={shapeMenu} onPickShape={addShape} onCloseShapeMenu={callbacks.closeShapeMenu}
        nodeMenu={menu} menuNode={menuNode} menuChildGraph={menuChildGraph}
        onRenameNode={callbacks.renameNode} onCopyNodeText={copyNodeText} onOpenReader={setReaderId}
        onOpenSubgraph={callbacks.handleOpenSubgraphDown}
        onExpandSubgraphAi={callbacks.handleExpandSubgraphNode}
        onCreateBlankSubgraph={callbacks.handleCreateChildGraphNode}
        onInteractiveExplainNode={callbacks.handleExplainInteractiveNode}
        onDuplicateNode={callbacks.handleDuplicateNodeById}
        onDeleteNode={deleteNode} onCloseNodeMenu={callbacks.closeNodeMenu}
        shortcutsOpen={shortcutsOpen} onCloseShortcuts={callbacks.closeShortcuts}
      />
      <GraphTabFooter
        t={graphKey}
        activeNotice={activeNotice}
        statusIsError={statusIsError}
        statusIsWarning={statusIsWarning}
        showDeleteUndo={(statusNotice?.key === 'deletedNodesUndoHint' || statusNotice?.key === 'deletedSingleNodeUndoHint') && canUndo}
        dirty={dirty}
        onUndoDelete={callbacks.handleUndoDelete}
      />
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
