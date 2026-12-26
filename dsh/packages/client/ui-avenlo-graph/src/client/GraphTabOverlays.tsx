/** Floating overlays, menus, banners, guide dialog, material reader, and canvas chrome for `GraphTab`. */
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { useCallback, useMemo } from 'react'
import type * as React from 'react'
import type { PendingDistillContext } from './distill-context.ts'
import { isMaterialNode, type AnyGraphNode, type EdgeKind, type GraphEdge, type NodeShape } from './graph.ts'
import { buildSendTargetGroups, type BreadcrumbStep } from './graph-tab-helpers.ts'
import { SelectionToolbar, ZoomBar } from './GraphChrome.tsx'
import { GraphEdgeInspector } from './GraphInspector.tsx'
import { NodeMenu } from './GraphMenu.tsx'
import { GraphReader, type ReaderMaterial } from './GraphReader.tsx'
import { GraphSearch } from './GraphSearch.tsx'
import { GraphShortcutsModal } from './GraphShortcutsModal.tsx'
import { GraphBreadcrumb, GraphToolbarOverlays, type GraphToolbarOverlaysProps } from './GraphToolbar.tsx'
import type { GraphKey } from './locales.ts'
import type { GraphSelectionRemote } from './selection-remote.ts'
import { SendMenu, type SendIntent } from './SendMenu.tsx'
import { ShapeMenu } from './ShapeMenu.tsx'
import { TemplateMenu } from './TemplateMenu.tsx'
import type { DiagramTemplateId } from './templates.ts'
import css from './GraphTab.module.css'

type GraphSessionsHook = PropsRuntime<'sidebar.right.pane.tab'>['useSessions']
type GraphWorkspacesHook = PropsRuntime<'sidebar.right.pane.tab'>['useWorkspaces']

/** Props for {@link GraphSendMenuHost}. */
export interface GraphSendMenuHostProps {
  readonly x: number
  readonly y: number
  readonly t: (key: GraphKey) => string
  readonly sessionId: string
  readonly sendBoundEdit: boolean
  readonly targetId: string
  readonly useSessions: GraphSessionsHook
  readonly useWorkspaces: GraphWorkspacesHook
  readonly onTargetChange: (sessionId: string) => void
  readonly onPick: (intent: SendIntent) => void
  readonly onClose: () => void
}

/**
 * Portal host grouping workspace Sessions and rendering the Send-to-Session popover menu.
 * @param props - Anchor coordinates, Session/Workspace store hooks, and target/intent handlers.
 * @returns Rendered {@link SendMenu}.
 */
export function GraphSendMenuHost({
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

/** Props for {@link GraphWorkspaceLeadOverlays}. */
export interface GraphWorkspaceLeadOverlaysProps {
  readonly t: (key: GraphKey) => string
  readonly showGuide: boolean
  readonly onDismissGuide: () => void
  readonly readerMaterial?: ReaderMaterial | undefined
  readonly readerIndex: number
  readonly materialCount: number
  readonly canDownloadAttachment: boolean
  readonly onCloseReader: () => void
  readonly onPreviousMaterial: () => void
  readonly onNextMaterial: () => void
  readonly onSaveReaderContent: (content: string) => void
  readonly onDownloadAttachment: () => void
}

/**
 * First-use onboarding guide dialog and full-surface material reader rendered inside the workspace container.
 * @param props - Guide visibility, active material reader state, and reader callbacks.
 * @returns Fragment containing the active workspace-leading overlays.
 */
export function GraphWorkspaceLeadOverlays({
  t,
  showGuide,
  onDismissGuide,
  readerMaterial,
  readerIndex,
  materialCount,
  canDownloadAttachment,
  onCloseReader,
  onPreviousMaterial,
  onNextMaterial,
  onSaveReaderContent,
  onDownloadAttachment,
}: GraphWorkspaceLeadOverlaysProps): React.JSX.Element {
  return (
    <>
      {showGuide && (
        <div className={css.guide} role="dialog" aria-label={t('guideTitle')}>
          <strong>{t('guideTitle')}</strong>
          <ol>
            <li>{t('guideAdd')}</li>
            <li>{t('guideConnect')}</li>
            <li>{t('guideTemplate')}</li>
            <li>{t('guideMenu')}</li>
            <li>{t('guideReader')}</li>
          </ol>
          <button
            type="button"
            onClick={onDismissGuide}
          >{t('guideOk')}</button>
        </div>
      )}
      {readerMaterial !== undefined && (
        <GraphReader
          material={readerMaterial}
          index={readerIndex}
          total={materialCount}
          labels={{
            title: t('readerTitle'), edit: t('readerEdit'), save: t('readerSave'),
            cancel: t('readerCancel'), close: t('close'), empty: t('readerEmpty'),
            openLink: t('readerOpenLink'), copy: t('readerCopy'), copied: t('readerCopied'),
            previous: t('readerPrevious'), next: t('readerNext'),
            discardConfirm: t('readerDiscard'), discardAction: t('readerDiscardAction'),
            position: t('readerPosition'),
            download: t('downloadAttachment'),
          }}
          onClose={onCloseReader}
          onPrevious={onPreviousMaterial}
          onNext={onNextMaterial}
          onSave={onSaveReaderContent}
          {...(canDownloadAttachment ? { onDownload: onDownloadAttachment } : {})}
        />
      )}
    </>
  )
}

/** Props for {@link GraphCanvasChromeOverlays}. */
export interface GraphCanvasChromeOverlaysProps {
  readonly t: (key: GraphKey) => string
  readonly searchOpen: boolean
  readonly query: string
  readonly hitCount: number
  readonly activeHitIndex: number
  readonly onQueryChange: (value: string) => void
  readonly onNextHit: () => void
  readonly onPreviousHit: () => void
  readonly onCloseSearch: () => void
  readonly zoom: number
  readonly onZoomIn: () => void
  readonly onZoomOut: () => void
  readonly onFitView: () => void
  readonly selectedCount: number
  readonly selection?: GraphSelectionRemote | undefined
  readonly workspaceFilePath?: string | undefined
  readonly singleHierarchyNode?: AnyGraphNode | undefined
  readonly singleHierarchyChildGraph?: string | undefined
  readonly hasSelectedHierarchyNodes: boolean
  readonly onOpenSubgraph: (childGraph: string, nodeId: string) => void
  readonly onExpandSubgraph: (nodeId: string) => void
  readonly onAskSelection: () => void
  readonly onInteractiveExplain: () => void
  readonly onDuplicateSelected: () => void
  readonly onDeleteSelected: () => void
  readonly onAlignLeft: () => void
  readonly onAlignTop: () => void
  readonly onDistribute: () => void
}

/**
 * In-canvas floating search bar, zoom controls, and multi-selection action bar.
 * @param props - Search, zoom, and selection toolbar state and callbacks.
 * @returns Fragment mounted inside the `.canvas` container after `<ReactFlow>`.
 */
export function GraphCanvasChromeOverlays({
  t,
  searchOpen,
  query,
  hitCount,
  activeHitIndex,
  onQueryChange,
  onNextHit,
  onPreviousHit,
  onCloseSearch,
  zoom,
  onZoomIn,
  onZoomOut,
  onFitView,
  selectedCount,
  selection,
  workspaceFilePath,
  singleHierarchyNode,
  singleHierarchyChildGraph,
  hasSelectedHierarchyNodes,
  onOpenSubgraph,
  onExpandSubgraph,
  onAskSelection,
  onInteractiveExplain,
  onDuplicateSelected,
  onDeleteSelected,
  onAlignLeft,
  onAlignTop,
  onDistribute,
}: GraphCanvasChromeOverlaysProps): React.JSX.Element {
  return (
    <>
      {searchOpen && (
        <GraphSearch
          query={query}
          hits={hitCount}
          activeIndex={activeHitIndex}
          labels={{
            placeholder: t('searchPlaceholder'),
            noResults: t('searchNoResults'),
            resultCount: t('searchResultCount'),
            next: t('searchNext'),
            previous: t('searchPrevious'),
            close: t('close'),
          }}
          onQuery={onQueryChange}
          onNext={onNextHit}
          onPrevious={onPreviousHit}
          onClose={onCloseSearch}
        />
      )}
      <ZoomBar
        zoom={zoom}
        labels={{
          group: t('zoomGroup'),
          zoomIn: t('zoomIn'),
          zoomOut: t('zoomOut'),
          fit: t('fit'),
        }}
        onZoomIn={onZoomIn}
        onZoomOut={onZoomOut}
        onFit={onFitView}
      />
      <SelectionToolbar
        count={selectedCount}
        countLabel={t('selectedCount').replace('{count}', String(selectedCount))}
        labels={{
          group: t('selectionGroup'),
          openSubgraph: t('openSubgraphAction'),
          expandSubgraph: t('expandSubgraphShort'),
          askSelection: t('askSelection'),
          interactiveExplain: t('interactiveExplain'),
          duplicate: t('duplicate'),
          fit: t('fit'),
          delete: t('delete'),
          alignLeft: t('alignLeft'),
          alignTop: t('alignTop'),
          distribute: t('distribute'),
        }}
        {...(selection !== undefined
          && singleHierarchyNode !== undefined
          && singleHierarchyChildGraph !== undefined
          && singleHierarchyChildGraph !== workspaceFilePath
          ? {
            onOpenSubgraph: () => {
              onOpenSubgraph(singleHierarchyChildGraph, singleHierarchyNode.id)
            },
          }
          : singleHierarchyNode !== undefined && singleHierarchyChildGraph === undefined
            ? { onExpandSubgraph: () => { onExpandSubgraph(singleHierarchyNode.id) } }
            : {})}
        onAskSelection={onAskSelection}
        {...(hasSelectedHierarchyNodes ? { onInteractiveExplain } : {})}
        onDuplicate={onDuplicateSelected}
        onDelete={onDeleteSelected}
        onFit={onFitView}
        onAlignLeft={onAlignLeft}
        onAlignTop={onAlignTop}
        onDistribute={onDistribute}
      />
    </>
  )
}

/** Props for {@link GraphTopBanners}. */
export interface GraphTopBannersProps {
  readonly t: (key: GraphKey) => string
  readonly topBannersRef: React.RefObject<HTMLDivElement | null>
  readonly displayTitle: string
  readonly immediateParent?: BreadcrumbStep | undefined
  readonly breadcrumbAncestors: readonly BreadcrumbStep[]
  readonly pendingDistill?: PendingDistillContext | undefined
  readonly onOpenLinkedGraph: (
    path: string,
    navigation: 'down' | 'back' | 'switch',
    parentIndex?: number,
    explicitFocusNodeId?: string,
  ) => void
  readonly onApplyDistill: () => void
  readonly onDismissDistill: () => void
}

/**
 * Stacked top banners hosting hierarchy breadcrumbs and the pending explain-lab distillation bar.
 * @param props - Banner ref, ancestor trail, pending distillation context, and action callbacks.
 * @returns Banner stack container or `null` when no banners are active.
 */
export function GraphTopBanners({
  t,
  topBannersRef,
  displayTitle,
  immediateParent,
  breadcrumbAncestors,
  pendingDistill,
  onOpenLinkedGraph,
  onApplyDistill,
  onDismissDistill,
}: GraphTopBannersProps): React.JSX.Element | null {
  const hasBreadcrumb = breadcrumbAncestors.length > 0 && immediateParent !== undefined
  if (!hasBreadcrumb && pendingDistill === undefined) return null
  return (
    <div
      ref={topBannersRef}
      className={css.topBanners}
      data-avenlo-graph-top-banners=""
    >
      {hasBreadcrumb && (
        <GraphBreadcrumb
          t={t}
          displayTitle={displayTitle}
          immediateParent={immediateParent}
          breadcrumbAncestors={breadcrumbAncestors}
          onOpenLinkedGraph={onOpenLinkedGraph}
        />
      )}
      {pendingDistill !== undefined && (
        <div
          className={css.distillBanner}
          role="region"
          aria-label={t('distillBannerLabel')}
          data-avenlo-graph-distill-banner=""
        >
          <div className={css.distillBannerText}>
            <span className={css.distillBannerTitle} title={pendingDistill.title}>
              {t('distillBannerTitle').replace('{title}', () => pendingDistill.title)}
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
              onClick={onApplyDistill}
            >
              {t('distillBannerApply')}
            </button>
            <button
              type="button"
              className={css.distillBannerBtn}
              data-avenlo-graph-distill-dismiss=""
              onClick={onDismissDistill}
            >
              {t('distillBannerDismiss')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/** Props for {@link GraphTabFloatingMenus}. */
export interface GraphTabFloatingMenusProps {
  readonly t: (key: GraphKey) => string
  readonly sessionId: string
  readonly selection?: GraphSelectionRemote | undefined
  readonly workspaceFilePath?: string | undefined
  readonly toolbarOverlays: GraphToolbarOverlaysProps
  readonly sendMenu?: { readonly x: number; readonly y: number } | undefined
  readonly sendBoundEdit: boolean
  readonly sendTargetId: string
  readonly useSessions: GraphSessionsHook
  readonly useWorkspaces: GraphWorkspacesHook
  readonly onSendTargetChange: (sessionId: string) => void
  readonly onSendPick: (intent: SendIntent) => void
  readonly onCloseSendMenu: () => void
  readonly edgeMenu?: { readonly x: number; readonly y: number; readonly edgeId: string } | undefined
  readonly edges: readonly GraphEdge[]
  readonly onEdgeLabelChange: (edgeId: string, value: string) => void
  readonly onEdgePickKind: (edgeId: string, kind: EdgeKind) => void
  readonly onCloseEdgeMenu: () => void
  readonly templateMenu?: { readonly x: number; readonly y: number } | undefined
  readonly onPickTemplate: (id: DiagramTemplateId) => void
  readonly onCloseTemplateMenu: () => void
  readonly shapeMenu?: { readonly x: number; readonly y: number } | undefined
  readonly onPickShape: (shape: NodeShape) => void
  readonly onCloseShapeMenu: () => void
  readonly nodeMenu?: { readonly x: number; readonly y: number; readonly nodeId: string } | undefined
  readonly menuNode?: AnyGraphNode | undefined
  readonly menuChildGraph?: string | undefined
  readonly onRenameNode: (nodeId: string) => void
  readonly onCopyNodeText: (nodeId: string) => void
  readonly onOpenReader: (nodeId: string) => void
  readonly onOpenSubgraph: (childGraph: string, nodeId: string) => void
  readonly onExpandSubgraphAi: (nodeId: string) => void
  readonly onCreateBlankSubgraph: (nodeId: string) => void
  readonly onInteractiveExplainNode: (nodeId: string) => void
  readonly onDuplicateNode: (nodeId: string) => void
  readonly onDeleteNode: (nodeId: string) => void
  readonly onCloseNodeMenu: () => void
  readonly shortcutsOpen?: boolean | undefined
  readonly onCloseShortcuts?: (() => void) | undefined
}

/**
 * Root-level floating overlays, portal menus, dialogs, and node/edge context menus for {@link GraphCanvas}.
 * @param props - Toolbar overlays props plus send, edge, template, shape, and node context menu states/handlers.
 * @returns Fragment of active floating menus and modals.
 */
export function GraphTabFloatingMenus({
  t,
  sessionId,
  selection,
  workspaceFilePath,
  toolbarOverlays,
  sendMenu,
  sendBoundEdit,
  sendTargetId,
  useSessions,
  useWorkspaces,
  onSendTargetChange,
  onSendPick,
  onCloseSendMenu,
  edgeMenu,
  edges,
  onEdgeLabelChange,
  onEdgePickKind,
  onCloseEdgeMenu,
  templateMenu,
  onPickTemplate,
  onCloseTemplateMenu,
  shapeMenu,
  onPickShape,
  onCloseShapeMenu,
  nodeMenu,
  menuNode,
  menuChildGraph,
  onRenameNode,
  onCopyNodeText,
  onOpenReader,
  onOpenSubgraph,
  onExpandSubgraphAi,
  onCreateBlankSubgraph,
  onInteractiveExplainNode,
  onDuplicateNode,
  onDeleteNode,
  onCloseNodeMenu,
  shortcutsOpen = false,
  onCloseShortcuts,
}: GraphTabFloatingMenusProps): React.JSX.Element {
  const nodeMenuId = nodeMenu?.nodeId
  const handleRenameNode = useCallback(() => {
    if (nodeMenuId !== undefined) onRenameNode(nodeMenuId)
  }, [nodeMenuId, onRenameNode])
  const handleCopyNodeText = useCallback(() => {
    if (nodeMenuId !== undefined) onCopyNodeText(nodeMenuId)
  }, [nodeMenuId, onCopyNodeText])
  const handleDuplicateNode = useCallback(() => {
    if (nodeMenuId !== undefined) onDuplicateNode(nodeMenuId)
  }, [nodeMenuId, onDuplicateNode])
  const handleDeleteNode = useCallback(() => {
    if (nodeMenuId !== undefined) onDeleteNode(nodeMenuId)
  }, [nodeMenuId, onDeleteNode])
  const handleOpenReaderNode = useCallback(() => {
    if (nodeMenuId !== undefined) onOpenReader(nodeMenuId)
  }, [nodeMenuId, onOpenReader])
  const handleOpenSubgraphNode = useCallback(() => {
    if (nodeMenuId !== undefined && menuChildGraph !== undefined) onOpenSubgraph(menuChildGraph, nodeMenuId)
  }, [menuChildGraph, nodeMenuId, onOpenSubgraph])
  const handleExpandSubgraphAiNode = useCallback(() => {
    if (nodeMenuId !== undefined) onExpandSubgraphAi(nodeMenuId)
  }, [nodeMenuId, onExpandSubgraphAi])
  const handleCreateBlankSubgraphNode = useCallback(() => {
    if (nodeMenuId !== undefined) onCreateBlankSubgraph(nodeMenuId)
  }, [nodeMenuId, onCreateBlankSubgraph])
  const handleInteractiveExplainNode = useCallback(() => {
    if (nodeMenuId !== undefined) onInteractiveExplainNode(nodeMenuId)
  }, [nodeMenuId, onInteractiveExplainNode])

  return (
    <>
      <GraphToolbarOverlays {...toolbarOverlays} />
      {sendMenu !== undefined && (
        <GraphSendMenuHost
          x={sendMenu.x}
          y={sendMenu.y}
          t={t}
          sessionId={sessionId}
          sendBoundEdit={sendBoundEdit}
          targetId={sendTargetId}
          useSessions={useSessions}
          useWorkspaces={useWorkspaces}
          onTargetChange={onSendTargetChange}
          onPick={onSendPick}
          onClose={onCloseSendMenu}
        />
      )}
      {edgeMenu !== undefined && (
        <GraphEdgeInspector
          t={t}
          edgeMenu={edgeMenu}
          edges={edges}
          onLabelChange={onEdgeLabelChange}
          onPickKind={onEdgePickKind}
          onClose={onCloseEdgeMenu}
        />
      )}
      {templateMenu !== undefined && (
        <TemplateMenu
          x={templateMenu.x}
          y={templateMenu.y}
          labels={{
            title: t('templateMenuTitle'),
            knowledge: t('templateKnowledge'),
            architecture: t('templateArchitecture'),
            exploration: t('templateExploration'),
            project: t('templateProject'),
            dialogue: t('templateDialogue'),
            flow: t('templateFlow'),
            state: t('templateState'),
            class: t('templateClass'),
            er: t('templateEr'),
            usecase: t('templateUsecase'),
            component: t('templateComponent'),
            deployment: t('templateDeployment'),
            sequence: t('templateSequence'),
            mathCalculus: t('templateMathCalculus'),
            mathLinalg: t('templateMathLinalg'),
            mathProbability: t('templateMathProbability'),
            mathProof: t('templateMathProof'),
          }}
          onPick={onPickTemplate}
          onClose={onCloseTemplateMenu}
        />
      )}
      {shapeMenu !== undefined && (
        <ShapeMenu
          x={shapeMenu.x}
          y={shapeMenu.y}
          labels={{
            title: t('shapeMenuTitle'), card: t('shapeCard'), process: t('shapeProcess'),
            decision: t('shapeDecision'), startend: t('shapeStartend'), state: t('shapeState'),
            class: t('shapeClass'), entity: t('shapeEntity'), sequence: t('shapeSequence'),
            actor: t('shapeActor'), usecase: t('shapeUsecase'), component: t('shapeComponent'),
            database: t('shapeDatabase'), server: t('shapeServer'), cloud: t('shapeCloud'),
          }}
          onPick={onPickShape}
          onClose={onCloseShapeMenu}
        />
      )}
      {nodeMenu !== undefined && (
        <NodeMenu
          x={nodeMenu.x}
          y={nodeMenu.y}
          label={menuNode?.data.label ?? ''}
          labels={{
            rename: t('rename'),
            copyText: t('copyText'),
            duplicate: t('duplicate'),
            delete: t('deleteNode'),
            openReader: t('openReader'),
            openSubgraph: t('openSubgraphAction'),
            expandSubgraphAi: t('expandSubgraphAi'),
            createBlankSubgraph: t('createBlankSubgraph'),
            interactiveExplain: t('interactiveExplain'),
          }}
          onRename={handleRenameNode}
          onCopyText={handleCopyNodeText}
          {...(menuNode !== undefined && isMaterialNode(menuNode)
            ? { onOpenReader: handleOpenReaderNode }
            : {})}
          {...(menuNode !== undefined && !isMaterialNode(menuNode)
            ? {
              ...(selection !== undefined
                && menuChildGraph !== undefined
                && menuChildGraph !== workspaceFilePath
                ? { onOpenSubgraph: handleOpenSubgraphNode }
                : menuChildGraph === undefined
                  ? {
                    onExpandSubgraphAi: handleExpandSubgraphAiNode,
                    ...(selection?.createChildGraph !== undefined && workspaceFilePath !== undefined
                      ? { onCreateBlankSubgraph: handleCreateBlankSubgraphNode }
                      : {}),
                  }
                  : {}),
              onInteractiveExplain: handleInteractiveExplainNode,
            }
            : {})}
          onDuplicate={handleDuplicateNode}
          onDelete={handleDeleteNode}
          onClose={onCloseNodeMenu}
        />
      )}
      {onCloseShortcuts !== undefined && (
        <GraphShortcutsModal
          open={shortcutsOpen}
          t={t}
          onClose={onCloseShortcuts}
        />
      )}
    </>
  )
}
