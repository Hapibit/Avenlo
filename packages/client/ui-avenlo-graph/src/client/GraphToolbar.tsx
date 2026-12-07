/** Top graph toolbar, hierarchy breadcrumbs, switcher/overflow menus, rename modal, and version recovery bars. */
import type { GraphSummaryItem } from '@deepseek-ai/dsh-avenlo-graph/types'
import { Button, Input, MenuSurface, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import { createPortal } from 'react-dom'
import type { EdgeRoutingMode } from './edge-path.ts'
import type { GraphExportAction } from './graph-export.ts'
import { GRAPH_TEMPLATES, type GraphTemplateId } from './graph-templates.ts'
import {
  clampOverlayMenu,
  EXPORT_MENU_HEIGHT,
  EXPORT_MENU_WIDTH,
  friendlyGraphTitle,
  GRAPH_MENU_HEIGHT,
  GRAPH_MENU_WIDTH,
  isImeComposing,
  isLegacySessionSlug,
  LAYOUT_MENU_HEIGHT,
  LAYOUT_MENU_WIDTH,
  MORE_MENU_WIDTH,
  moveMenuFocus,
  resolveRenameTargetPath,
  slugifyGraphStem,
  stripGraphExt,
  type BreadcrumbStep,
  type GraphTreeEntry,
  type RenameTarget,
} from './graph-tab-helpers.ts'
import type { GraphFile } from './graph.ts'
import {
  BackArrowIcon, CheckIcon, ChevronDownIcon, CopyIcon, DownloadIcon, ExportIcon, FitIcon, FolderOpenIcon, FrameIcon,
  ImportIcon, KeyboardIcon, LayoutHorizontalIcon, LayoutIcon, LayoutVerticalIcon, MoreIcon, PlusIcon, RedoIcon,
  SaveAsIcon, SaveIcon, SearchIcon, SendIcon, ShapeIcon, SubgraphAddIcon, SubgraphOpenIcon, TemplateIcon, TrashIcon,
  UndoIcon,
} from './icons.tsx'
import type { GraphKey } from './locales.ts'
import type { GraphMergeConflict } from './merge.ts'
import type { GraphSelectionRemote } from './selection-remote.ts'
import css from './GraphTab.module.css'

/** Props for {@link GraphToolbar}. */
export interface GraphToolbarProps {
  readonly t: (key: GraphKey) => string
  readonly selection?: GraphSelectionRemote | undefined
  readonly workspaceFilePath?: string | undefined
  readonly displayTitle: string
  readonly dirty: boolean
  readonly graphMenuOpen: boolean
  readonly exportMenuOpen: boolean
  readonly moreMenuOpen: boolean
  readonly shapeMenuOpen?: boolean | undefined
  readonly templateMenuOpen?: boolean | undefined
  readonly layoutMenuOpen?: boolean | undefined
  readonly sendMenuOpen?: boolean | undefined
  readonly searchOpen?: boolean | undefined
  readonly graphButtonRef: React.RefObject<HTMLButtonElement>
  readonly exportButtonRef: React.RefObject<HTMLButtonElement>
  readonly moreButtonRef: React.RefObject<HTMLButtonElement>
  readonly layoutButtonRef?: React.RefObject<HTMLButtonElement> | undefined
  readonly searchButtonRef?: React.RefObject<HTMLButtonElement> | undefined
  readonly immediateParent?: BreadcrumbStep | undefined
  readonly linkedGraph?: string | undefined
  readonly linkedNodeId?: string | undefined
  readonly canCreateChildGraph: boolean
  readonly canExport: boolean
  readonly canUndo: boolean
  readonly canRedo: boolean
  readonly onToggleGraphMenu: (x: number, y: number) => void
  readonly onAddNode: () => void
  readonly onOpenShapeMenu: (x: number, y: number) => void
  readonly onOpenTemplateMenu: (x: number, y: number) => void
  readonly onOpenLinkedGraph: (
    path: string,
    navigation: 'down' | 'back' | 'switch',
    parentIndex?: number,
    explicitFocusNodeId?: string,
  ) => void
  readonly onCreateChildGraph: () => void
  readonly onUndo: () => void
  readonly onRedo: () => void
  readonly onAutoLayout: () => void
  readonly onToggleLayoutMenu?: ((x: number, y: number) => void) | undefined
  readonly onFitView: () => void
  readonly onOpenSearch: () => void
  readonly onSave: () => void
  readonly onToggleExportMenu: (x: number, y: number) => void
  readonly onOpenSendMenu: (x: number, y: number) => void
  readonly onToggleMoreMenu: (x: number, y: number) => void
}

/**
 * Floating top toolbar inside the graph canvas.
 * @param props - Toolbar actions, navigation state, and localized lookup callback.
 * @returns Toolbar header element.
 */
export function GraphToolbar(props: GraphToolbarProps): React.JSX.Element {
  const {
    t, selection, workspaceFilePath, displayTitle, dirty, graphMenuOpen, exportMenuOpen, moreMenuOpen,
    shapeMenuOpen = false, templateMenuOpen = false, layoutMenuOpen = false, sendMenuOpen = false, searchOpen = false,
    graphButtonRef, exportButtonRef, moreButtonRef, layoutButtonRef, searchButtonRef, immediateParent, linkedGraph, linkedNodeId,
    canCreateChildGraph, canExport, canUndo, canRedo, onToggleGraphMenu, onAddNode, onOpenShapeMenu, onOpenTemplateMenu,
    onOpenLinkedGraph, onCreateChildGraph, onUndo, onRedo, onAutoLayout, onToggleLayoutMenu, onFitView, onOpenSearch, onSave,
    onToggleExportMenu, onOpenSendMenu, onToggleMoreMenu,
  } = props

  const actionsRef = useRef<HTMLDivElement>(null)
  const [overflowLeft, setOverflowLeft] = useState(false)
  const [overflowRight, setOverflowRight] = useState(false)

  const syncActionsOverflow = useCallback((): void => {
    const el = actionsRef.current
    if (el === null) return
    const maxScroll = el.scrollWidth - el.clientWidth
    setOverflowLeft(maxScroll > 1 && el.scrollLeft > 1)
    setOverflowRight(maxScroll > 1 && el.scrollLeft < maxScroll - 1)
  }, [])

  useEffect(() => {
    const el = actionsRef.current
    if (el === null) return
    syncActionsOverflow()
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(() => { syncActionsOverflow() })
      observer.observe(el)
      return () => { observer.disconnect() }
    }
    return undefined
  }, [canCreateChildGraph, immediateParent, linkedGraph, syncActionsOverflow])

  return (
    <header className={css.toolbar}>
      <span className={css.fileName} title={workspaceFilePath ?? displayTitle}>
        {selection === undefined ? (
          <span className={css.graphSwitcherTitle}>{displayTitle}</span>
        ) : (
          <button
            ref={graphButtonRef}
            type="button"
            className={css.graphSwitcherBtn}
            aria-label={t('workspaceGraphFiles')}
            aria-haspopup="menu"
            aria-expanded={graphMenuOpen}
            data-open={graphMenuOpen ? '' : undefined}
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect()
              onToggleGraphMenu(rect.left, rect.bottom + 6)
            }}
          >
            <span className={css.graphSwitcherTitle}>{displayTitle}</span>
            <svg
              className={css.graphSwitcherChevron}
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              focusable="false"
            >
              <path d="m4.5 6 3.5 3.5L11.5 6" />
            </svg>
          </button>
        )}
        {dirty && <span className={css.fileDirtyDot} aria-hidden="true" />}
      </span>
      <div
        ref={actionsRef}
        className={css.actions}
        data-overflow-left={overflowLeft ? '' : undefined}
        data-overflow-right={overflowRight ? '' : undefined}
        onScroll={syncActionsOverflow}
      >
        <button
          type="button"
          title={t('addNode')}
          aria-label={t('addNode')}
          onClick={onAddNode}
        ><PlusIcon /></button>
        <button
          type="button"
          title={t('shapeMenuTitle')}
          aria-label={t('shapeMenuTitle')}
          aria-haspopup="menu"
          aria-expanded={shapeMenuOpen}
          data-open={shapeMenuOpen ? '' : undefined}
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect()
            onOpenShapeMenu(rect.left, rect.bottom + 6)
          }}
        ><ShapeIcon /></button>
        <button
          type="button"
          title={t('templateMenuTitle')}
          aria-label={t('templateMenuTitle')}
          aria-haspopup="menu"
          aria-expanded={templateMenuOpen}
          data-open={templateMenuOpen ? '' : undefined}
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect()
            onOpenTemplateMenu(rect.left, rect.bottom + 6)
          }}
        ><TemplateIcon /></button>
        <span className={css.toolbarDivider} aria-hidden="true" />
        {immediateParent !== undefined && (
          <button
            type="button"
            title={immediateParent.title}
            aria-label={t('returnToParentGraph')}
            onClick={() => {
              onOpenLinkedGraph(
                immediateParent.path,
                'back',
                immediateParent.trailIndex,
                immediateParent.focusNodeId,
              )
            }}
          ><BackArrowIcon /></button>
        )}
        {selection !== undefined
            && linkedGraph !== undefined
            && linkedGraph !== workspaceFilePath
            && (
              <button
                type="button"
                title={t('openLinkedGraph')}
                aria-label={t('openLinkedGraph')}
                onClick={() => { onOpenLinkedGraph(linkedGraph, 'down', undefined, linkedNodeId) }}
              ><SubgraphOpenIcon /></button>
            )}
        {canCreateChildGraph && (
          <button
            type="button"
            title={t('createChildGraph')}
            aria-label={t('createChildGraph')}
            onClick={onCreateChildGraph}
          ><SubgraphAddIcon /></button>
        )}
        <button
          type="button"
          title={t('undo')}
          aria-label={t('undo')}
          disabled={!canUndo}
          onClick={onUndo}
        ><UndoIcon /></button>
        <button
          type="button"
          title={t('redo')}
          aria-label={t('redo')}
          disabled={!canRedo}
          onClick={onRedo}
        ><RedoIcon /></button>
        <span className={css.layoutSplitGroup}>
          <button
            type="button"
            title={t('autoLayout')}
            aria-label={t('autoLayout')}
            onClick={onAutoLayout}
          ><LayoutIcon /></button>
          {onToggleLayoutMenu !== undefined && (
            <button
              ref={layoutButtonRef}
              type="button"
              className={css.layoutSplitCaret}
              title={t('layoutDirectionMenu')}
              aria-label={t('layoutDirectionMenu')}
              aria-haspopup="menu"
              aria-expanded={layoutMenuOpen}
              data-open={layoutMenuOpen ? '' : undefined}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect()
                onToggleLayoutMenu(rect.right - LAYOUT_MENU_WIDTH, rect.bottom + 6)
              }}
            ><ChevronDownIcon size={11} /></button>
          )}
        </span>
        <button
          type="button"
          title={t('fit')}
          aria-label={t('fit')}
          onClick={onFitView}
        ><FitIcon /></button>
        <button
          ref={searchButtonRef}
          type="button"
          title={t('searchPlaceholder')}
          aria-label={t('searchPlaceholder')}
          aria-expanded={searchOpen}
          data-open={searchOpen ? '' : undefined}
          onClick={onOpenSearch}
        ><SearchIcon /></button>
      </div>
      <div className={css.pinnedActions}>
        <span className={css.toolbarDivider} aria-hidden="true" />
        <button
          type="button"
          title={t('save')}
          aria-label={t('save')}
          onClick={onSave}
        ><SaveIcon /></button>
        <button
          ref={exportButtonRef}
          type="button"
          title={t('exportMenu')}
          aria-label={t('exportMenu')}
          aria-haspopup="menu"
          aria-expanded={exportMenuOpen}
          data-open={exportMenuOpen ? '' : undefined}
          disabled={!canExport}
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect()
            onToggleExportMenu(rect.right - EXPORT_MENU_WIDTH, rect.bottom + 6)
          }}
        ><ExportIcon /></button>
        <button
          type="button"
          title={t('sendToSession')}
          aria-label={t('sendToSession')}
          aria-haspopup="dialog"
          aria-expanded={sendMenuOpen}
          data-open={sendMenuOpen ? '' : undefined}
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect()
            onOpenSendMenu(rect.right - 260, rect.bottom + 6)
          }}
        ><SendIcon /></button>
        <button
          ref={moreButtonRef}
          type="button"
          title={t('moreActions')}
          aria-label={t('moreActions')}
          aria-haspopup="menu"
          aria-expanded={moreMenuOpen}
          data-open={moreMenuOpen ? '' : undefined}
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect()
            onToggleMoreMenu(rect.right - MORE_MENU_WIDTH, rect.bottom + 6)
          }}
        ><MoreIcon /></button>
      </div>
    </header>
  )
}

/** Props for {@link GraphBreadcrumb}. */
export interface GraphBreadcrumbProps {
  readonly t: (key: GraphKey) => string
  readonly displayTitle: string
  readonly immediateParent: BreadcrumbStep
  readonly breadcrumbAncestors: readonly BreadcrumbStep[]
  readonly onOpenLinkedGraph: (
    path: string,
    navigation: 'down' | 'back' | 'switch',
    parentIndex?: number,
    explicitFocusNodeId?: string,
  ) => void
}

/**
 * Multi-layer hierarchy breadcrumb bar rendered inside the top banner stack.
 * @param props - Current title, ancestor steps, and linked-graph navigation callback.
 * @returns Breadcrumb `<nav>` element.
 */
export function GraphBreadcrumb({
  t, displayTitle, immediateParent, breadcrumbAncestors, onOpenLinkedGraph,
}: GraphBreadcrumbProps): React.JSX.Element {
  return (
    <nav aria-label={t('hierarchyBreadcrumbLabel')} className={css.graphBreadcrumb}>
      <button
        type="button"
        data-breadcrumb-up=""
        className={css.breadcrumbUpBtn}
        aria-label={t('returnToParentGraph')}
        title={immediateParent.title}
        onClick={() => {
          onOpenLinkedGraph(
            immediateParent.path,
            'back',
            immediateParent.trailIndex,
            immediateParent.focusNodeId,
          )
        }}
      >{t('returnUpOneLevel')}</button>
      <span className={css.breadcrumbDivider} aria-hidden="true" />
      <div className={css.breadcrumbTrail}>
        {breadcrumbAncestors.map(step => (
          <span key={step.path} className={css.breadcrumbTrail}>
            <button
              type="button"
              className={css.breadcrumbItem}
              title={step.path}
              onClick={() => {
                onOpenLinkedGraph(step.path, 'back', step.trailIndex, step.focusNodeId)
              }}
            >{step.title}</button>
            <span className={css.breadcrumbSep} aria-hidden="true">/</span>
          </span>
        ))}
        <span className={css.breadcrumbCurrent} aria-current="page">{displayTitle}</span>
      </div>
    </nav>
  )
}

/** Props for {@link GraphToolbarOverlays}. */
export interface GraphToolbarOverlaysProps {
  readonly t: (key: GraphKey) => string
  readonly fieldIdPrefix: string
  readonly selection?: GraphSelectionRemote | undefined
  readonly workspaceFilePath?: string | undefined
  readonly workspacePathInput?: string | undefined
  readonly workspaceSaving: boolean
  readonly pendingReplace: boolean
  readonly externalText?: string | undefined
  readonly casConflict: boolean
  readonly conflictDetails: readonly GraphMergeConflict[]
  readonly conflictPreview?: GraphFile | undefined
  readonly graphMenu?: { readonly x: number; readonly y: number } | undefined
  readonly layoutMenu?: { readonly x: number; readonly y: number } | undefined
  readonly layoutDirection?: 'auto' | 'TB' | 'LR' | undefined
  readonly exportMenu?: { readonly x: number; readonly y: number } | undefined
  readonly moreMenu?: { readonly x: number; readonly y: number } | undefined
  readonly graphButtonRef: React.RefObject<HTMLButtonElement>
  readonly layoutButtonRef?: React.RefObject<HTMLButtonElement> | undefined
  readonly exportButtonRef: React.RefObject<HTMLButtonElement>
  readonly moreButtonRef: React.RefObject<HTMLButtonElement>
  readonly canExport: boolean
  readonly treeGraphSummaries: readonly GraphTreeEntry[]
  readonly selectedCount: number
  readonly routingMode: EdgeRoutingMode
  readonly renameTarget?: RenameTarget | undefined
  readonly renaming: boolean
  readonly onWorkspacePathChange: (value: string) => void
  readonly onWorkspaceSaveSubmit: () => void
  readonly onWorkspaceSaveCancel: () => void
  readonly onConfirmPendingReplace: () => void
  readonly onCancelPendingReplace: () => void
  readonly onLoadExternal: () => void
  readonly onAcceptNonConflicting: () => void
  readonly onKeepLocal: () => void
  readonly onCloseGraphMenu: () => void
  readonly onCloseLayoutMenu?: (() => void) | undefined
  readonly onCloseExportMenu: () => void
  readonly onCloseMoreMenu: () => void
  readonly onRunExportAction: (action: GraphExportAction) => void
  readonly onSwitchGraph: (filePath: string) => void
  readonly onOpenRenameDialog: (item?: GraphSummaryItem) => void
  readonly onCreateBlankGraph: () => void
  readonly onOpenFile: () => void
  readonly onPromptWorkspaceSave: () => void
  readonly onSaveAs: () => void
  readonly onExportSvg: () => void
  readonly onExportPng: () => void
  readonly onImportClipboard: () => void
  readonly onCopyForAi: () => void
  readonly onAddFrame: () => void
  readonly onAutoLayout: (direction: 'auto' | 'TB' | 'LR') => void
  readonly onApplyQuickTemplate?: ((id: GraphTemplateId) => void) | undefined
  readonly onOpenShortcuts?: (() => void) | undefined
  readonly onToggleRoutingMode: () => void
  readonly onDuplicateSelected: () => void
  readonly onDeleteSelected: () => void
  readonly onChangeRenameTarget: React.Dispatch<React.SetStateAction<RenameTarget | undefined>>
  readonly onSubmitRename: () => void
}

/**
 * Workspace save/conflict recovery banners, graph switcher & overflow portal menus, and the rename modal.
 * @param props - Overlay visibility flags, conflict state, and toolbar file/layout handlers.
 * @returns Rendered recovery banners, portal menus, and modal dialog.
 */
export function GraphToolbarOverlays(props: GraphToolbarOverlaysProps): React.JSX.Element {
  const {
    t, fieldIdPrefix, selection, workspaceFilePath, workspacePathInput, workspaceSaving,
    pendingReplace, externalText, casConflict, conflictDetails, conflictPreview,
    graphMenu, layoutMenu, layoutDirection = 'auto', exportMenu, moreMenu,
    graphButtonRef, layoutButtonRef, exportButtonRef, moreButtonRef, canExport, treeGraphSummaries,
    selectedCount, routingMode, renameTarget, renaming,
    onWorkspacePathChange, onWorkspaceSaveSubmit, onWorkspaceSaveCancel,
    onConfirmPendingReplace, onCancelPendingReplace, onLoadExternal, onAcceptNonConflicting, onKeepLocal,
    onCloseGraphMenu, onCloseLayoutMenu, onCloseExportMenu, onCloseMoreMenu, onRunExportAction, onSwitchGraph, onOpenRenameDialog,
    onCreateBlankGraph, onOpenFile, onPromptWorkspaceSave, onSaveAs, onExportSvg, onExportPng, onImportClipboard,
    onCopyForAi, onAddFrame, onAutoLayout, onApplyQuickTemplate, onOpenShortcuts, onToggleRoutingMode,
    onDuplicateSelected, onDeleteSelected, onChangeRenameTarget, onSubmitRename,
  } = props

  const graphMenuRef = useRef<HTMLDivElement>(null)
  const layoutMenuRef = useRef<HTMLDivElement>(null)
  const exportMenuRef = useRef<HTMLDivElement>(null)
  const moreMenuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (layoutMenu === undefined || onCloseLayoutMenu === undefined) return
    layoutMenuRef.current?.focus({ preventScroll: true })
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      const insideMenu = target !== null && layoutMenuRef.current?.contains(target) === true
      const insideTrigger = target !== null && layoutButtonRef?.current?.contains(target) === true
      if (insideMenu || insideTrigger) return
      onCloseLayoutMenu()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      onCloseLayoutMenu()
      layoutButtonRef?.current?.focus({ preventScroll: true })
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [layoutButtonRef, layoutMenu, onCloseLayoutMenu])

  useEffect(() => {
    if (exportMenu === undefined) return
    exportMenuRef.current?.focus({ preventScroll: true })
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      if (target !== null && (exportMenuRef.current?.contains(target) === true || exportButtonRef.current?.contains(target) === true)) return
      onCloseExportMenu()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      onCloseExportMenu()
      exportButtonRef.current?.focus({ preventScroll: true })
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [exportButtonRef, exportMenu, onCloseExportMenu])

  useEffect(() => {
    if (moreMenu === undefined) return
    moreMenuRef.current?.focus({ preventScroll: true })
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      if (target !== null && (moreMenuRef.current?.contains(target) === true || moreButtonRef.current?.contains(target) === true)) return
      onCloseMoreMenu()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      onCloseMoreMenu()
      moreButtonRef.current?.focus({ preventScroll: true })
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [moreButtonRef, moreMenu, onCloseMoreMenu])

  useEffect(() => {
    if (graphMenu === undefined) return
    graphMenuRef.current?.focus({ preventScroll: true })
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      if (target !== null && (graphMenuRef.current?.contains(target) === true || graphButtonRef.current?.contains(target) === true)) return
      onCloseGraphMenu()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      onCloseGraphMenu()
      graphButtonRef.current?.focus({ preventScroll: true })
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [graphButtonRef, graphMenu, onCloseGraphMenu])

  const workspacePathId = `${fieldIdPrefix}-workspace-path`
  const renameFormId = `${fieldIdPrefix}-rename-form`
  const renameNameId = `${fieldIdPrefix}-rename-name`
  const renameStemId = `${fieldIdPrefix}-rename-stem`
  const conflictSummaryInfo = conflictDetails.length > 0
    ? t('conflictItemsLabel').replace(
      '{items}',
      conflictDetails.map(item => `${item.label} (${item.id})`).join('、'),
    )
    : undefined
  const layoutPosition = layoutMenu === undefined
    ? undefined
    : clampOverlayMenu(layoutMenu.x, layoutMenu.y, LAYOUT_MENU_WIDTH, LAYOUT_MENU_HEIGHT)
  const exportPosition = exportMenu === undefined
    ? undefined
    : clampOverlayMenu(exportMenu.x, exportMenu.y, EXPORT_MENU_WIDTH, EXPORT_MENU_HEIGHT)
  const morePosition = moreMenu === undefined ? undefined : clampOverlayMenu(moreMenu.x, moreMenu.y)
  const graphMenuPosition = graphMenu === undefined
    ? undefined
    : clampOverlayMenu(graphMenu.x, graphMenu.y, GRAPH_MENU_WIDTH, GRAPH_MENU_HEIGHT)
  const runLayoutAction = (direction: 'auto' | 'TB' | 'LR') => () => {
    onCloseLayoutMenu?.()
    onAutoLayout(direction)
  }
  const runExportAction = (action: GraphExportAction) => () => {
    onCloseExportMenu()
    onRunExportAction(action)
  }
  const runMoreAction = (action: () => void) => () => {
    onCloseMoreMenu()
    action()
  }

  return (
    <>
      {workspacePathInput !== undefined && (
        <form
          className={css.proposal}
          aria-label={t('saveWorkspace')}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !isImeComposing(event)) {
              event.preventDefault()
              event.stopPropagation()
              onWorkspaceSaveCancel()
            }
          }}
          onSubmit={(event) => {
            event.preventDefault()
            onWorkspaceSaveSubmit()
          }}
        >
          <label htmlFor={workspacePathId}>
            {t('workspaceGraphPath')}
            <input
              id={workspacePathId}
              required
              aria-label={t('workspaceGraphPath')}
              value={workspacePathInput}
              onChange={(event) => { onWorkspacePathChange(event.target.value) }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && isImeComposing(event)) {
                  event.preventDefault()
                }
              }}
              disabled={workspaceSaving}
            />
          </label>
          <div className={css.proposalActions}>
            <button type="submit" disabled={workspaceSaving}>{t('saveWorkspace')}</button>
            <button
              type="button"
              disabled={workspaceSaving}
              onClick={onWorkspaceSaveCancel}
            >{t('cancel')}</button>
          </div>
        </form>
      )}
      {pendingReplace && (
        <div
          className={css.proposal}
          role="alert"
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !isImeComposing(event)) {
              event.preventDefault()
              event.stopPropagation()
              onCancelPendingReplace()
            }
          }}
        >
          <span>{t('confirmReplace')}</span>
          <div className={css.proposalActions}>
            <button type="button" onClick={onConfirmPendingReplace}>{t('replaceConfirm')}</button>
            <button type="button" onClick={onCancelPendingReplace}>{t('cancel')}</button>
          </div>
        </div>
      )}
      {(externalText !== undefined || casConflict) && (
        <div className={css.proposal} role="status">
          <div className={css.proposalText}>
            <span>
              {conflictDetails.length > 0 || casConflict ? t('externalConflict') : t('externalChange')}
            </span>
            {conflictSummaryInfo !== undefined && (
              <span className={css.conflictList}>{conflictSummaryInfo}</span>
            )}
            {conflictPreview !== undefined && (
              <span className={css.conflictList}>
                {t('partialMergePreview')
                  .replace('{nodes}', String(conflictPreview.nodes.length))
                  .replace('{edges}', String(conflictPreview.edges.length))}
              </span>
            )}
          </div>
          <div className={css.proposalActions}>
            <button type="button" onClick={onLoadExternal}>{t('loadExternal')}</button>
            {conflictPreview !== undefined && (
              <button type="button" onClick={onAcceptNonConflicting}>
                {t('mergeNonConflicting')}
              </button>
            )}
            <button type="button" onClick={onKeepLocal}>{t('keepMine')}</button>
          </div>
        </div>
      )}
      {graphMenuPosition !== undefined && createPortal((
        <MenuSurface
          ref={graphMenuRef}
          compact
          role="menu"
          aria-label={t('workspaceGraphFiles')}
          className={css.graphMenu}
          style={{ left: graphMenuPosition.left, top: graphMenuPosition.top }}
          tabIndex={-1}
          onKeyDown={(event) => { moveMenuFocus(graphMenuRef.current, event) }}
        >
          {treeGraphSummaries.length === 0 ? (
            <p className={css.graphMenuEmpty}>{t('graphSwitchEmpty')}</p>
          ) : (
            <div className={css.graphMenuList}>
              {treeGraphSummaries.map(({ item, depth }) => {
                const active = item.filePath === workspaceFilePath
                const itemTitle = friendlyGraphTitle(
                  item.name,
                  item.filePath,
                  item.filePath,
                  t('sessionGraphFallback'),
                )
                const isLegacyPath = isLegacySessionSlug(stripGraphExt(item.filePath))
                return (
                  <div
                    key={item.filePath}
                    className={css.graphMenuRow}
                    data-active={active ? 'true' : undefined}
                    data-tree-depth={String(depth)}
                    data-graph-path={item.filePath}
                    style={depth > 0 ? { paddingInlineStart: `${depth * 14}px` } : undefined}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      className={css.graphMenuSelectBtn}
                      onClick={() => {
                        onCloseGraphMenu()
                        onSwitchGraph(item.filePath)
                      }}
                    >
                      <span className={css.graphMenuTitle}>
                        {depth > 0 && <span className={css.graphMenuTreePrefix} aria-hidden="true">↳</span>}
                        {itemTitle}
                      </span>
                      <span className={css.graphMenuMeta}>
                        <span className={css.graphMenuPath}>
                          {isLegacyPath ? t('sessionDraftPathHint') : item.filePath}
                        </span>
                        {item.nodeCount > 0 && (
                          <span className={css.graphMenuCount}>
                            {t('nodeCountShort').replace('{count}', String(item.nodeCount))}
                          </span>
                        )}
                      </span>
                    </button>
                    {selection?.renameGraph !== undefined && (
                      <button
                        type="button"
                        className={css.graphMenuRenameBtn}
                        aria-label={`${t('rename')} ${itemTitle}`}
                        onClick={() => { onOpenRenameDialog(item) }}
                      >{t('rename')}</button>
                    )}
                  </div>
                )
              })}
            </div>
          )}
          <div className={css.moreSeparator} aria-hidden="true" />
          <button
            type="button"
            role="menuitem"
            className={css.moreItem}
            onClick={() => { onOpenRenameDialog() }}
          >
            <span className={css.moreItemIcon}><FrameIcon size={14} /></span>
            <span className={css.moreItemLabel}>{t('renameGraph')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={css.moreItem}
            onClick={onCreateBlankGraph}
          >
            <span className={css.moreItemIcon}><PlusIcon size={14} /></span>
            <span className={css.moreItemLabel}>{t('newGraph')}</span>
          </button>
        </MenuSurface>
      ), document.body)}
      {layoutPosition !== undefined && createPortal((
        <MenuSurface
          ref={layoutMenuRef}
          compact
          role="menu"
          aria-label={t('layoutDirectionMenu')}
          className={`${css.moreMenu ?? ''} ${css.layoutMenu ?? ''}`}
          style={{ left: layoutPosition.left, top: layoutPosition.top }}
          tabIndex={-1}
          onKeyDown={(event) => { moveMenuFocus(layoutMenuRef.current, event) }}
        >
          <button
            type="button"
            role="menuitem"
            className={css.moreItem}
            data-layout-direction="auto"
            data-active={layoutDirection === 'auto' ? 'true' : undefined}
            onClick={runLayoutAction('auto')}
          >
            <span className={css.moreItemIcon}><LayoutIcon size={14} /></span>
            <span className={css.moreItemLabel}>{t('layoutAutoOption')}</span>
            {layoutDirection === 'auto' && <span className={css.moreItemCheck} aria-hidden="true"><CheckIcon size={13} /></span>}
          </button>
          <button
            type="button"
            role="menuitem"
            className={css.moreItem}
            data-layout-direction="TB"
            data-active={layoutDirection === 'TB' ? 'true' : undefined}
            onClick={runLayoutAction('TB')}
          >
            <span className={css.moreItemIcon}><LayoutVerticalIcon size={14} /></span>
            <span className={css.moreItemLabel}>{t('layoutTbOption')}</span>
            {layoutDirection === 'TB' && <span className={css.moreItemCheck} aria-hidden="true"><CheckIcon size={13} /></span>}
          </button>
          <button
            type="button"
            role="menuitem"
            className={css.moreItem}
            data-layout-direction="LR"
            data-active={layoutDirection === 'LR' ? 'true' : undefined}
            onClick={runLayoutAction('LR')}
          >
            <span className={css.moreItemIcon}><LayoutHorizontalIcon size={14} /></span>
            <span className={css.moreItemLabel}>{t('layoutLrOption')}</span>
            {layoutDirection === 'LR' && <span className={css.moreItemCheck} aria-hidden="true"><CheckIcon size={13} /></span>}
          </button>
        </MenuSurface>
      ), document.body)}
      {exportPosition !== undefined && createPortal((
        <MenuSurface
          ref={exportMenuRef}
          compact
          role="menu"
          aria-label={t('exportMenu')}
          className={`${css.moreMenu ?? ''} ${css.exportMenu ?? ''}`}
          style={{ left: exportPosition.left, top: exportPosition.top }}
          tabIndex={-1}
          onKeyDown={(event) => { moveMenuFocus(exportMenuRef.current, event) }}
        >
          <button
            type="button"
            role="menuitem"
            className={css.moreItem}
            disabled={!canExport}
            onClick={runExportAction({ kind: 'copy', format: 'markdown' })}
          >
            <span className={css.moreItemIcon}><CopyIcon size={14} /></span>
            <span className={css.moreItemLabel}>{t('exportCopyMarkdown')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={css.moreItem}
            disabled={!canExport}
            onClick={runExportAction({ kind: 'download', format: 'markdown' })}
          >
            <span className={css.moreItemIcon}><DownloadIcon size={14} /></span>
            <span className={css.moreItemLabel}>{t('exportDownloadMarkdown')}</span>
          </button>
          <div className={css.moreSeparator} aria-hidden="true" />
          <button
            type="button"
            role="menuitem"
            className={css.moreItem}
            disabled={!canExport}
            onClick={runExportAction({ kind: 'copy', format: 'mermaid' })}
          >
            <span className={css.moreItemIcon}><CopyIcon size={14} /></span>
            <span className={css.moreItemLabel}>{t('exportCopyMermaid')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={css.moreItem}
            disabled={!canExport}
            onClick={runExportAction({ kind: 'download', format: 'svg' })}
          >
            <span className={css.moreItemIcon}><DownloadIcon size={14} /></span>
            <span className={css.moreItemLabel}>{t('exportDownloadSvg')}</span>
          </button>
        </MenuSurface>
      ), document.body)}
      {morePosition !== undefined && createPortal((
        <MenuSurface
          ref={moreMenuRef}
          compact
          role="menu"
          aria-label={t('moreActions')}
          className={css.moreMenu}
          style={{ left: morePosition.left, top: morePosition.top }}
          tabIndex={-1}
          onKeyDown={(event) => { moveMenuFocus(moreMenuRef.current, event) }}
        >
          <button
            type="button"
            role="menuitem"
            className={css.moreItem}
            onClick={runMoreAction(onOpenFile)}
          >
            <span className={css.moreItemIcon}><FolderOpenIcon size={14} /></span>
            <span className={css.moreItemLabel}>{t('open')}</span>
          </button>
          {selection !== undefined && (
            <button
              type="button"
              role="menuitem"
              className={css.moreItem}
              onClick={runMoreAction(onPromptWorkspaceSave)}
            >
              <span className={css.moreItemIcon}><SaveIcon size={14} /></span>
              <span className={css.moreItemLabel}>{t('saveWorkspace')}</span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className={css.moreItem}
            onClick={runMoreAction(onSaveAs)}
          >
            <span className={css.moreItemIcon}><SaveAsIcon size={14} /></span>
            <span className={css.moreItemLabel}>{t('saveAs')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={css.moreItem}
            onClick={runMoreAction(onExportSvg)}
          >
            <span className={css.moreItemIcon}><SaveAsIcon size={14} /></span>
            <span className={css.moreItemLabel}>{t('exportSvg')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={css.moreItem}
            onClick={runMoreAction(onExportPng)}
          >
            <span className={css.moreItemIcon}><SaveAsIcon size={14} /></span>
            <span className={css.moreItemLabel}>{t('exportPng')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={css.moreItem}
            onClick={runMoreAction(onImportClipboard)}
          >
            <span className={css.moreItemIcon}><ImportIcon size={14} /></span>
            <span className={css.moreItemLabel}>{t('importClipboard')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={css.moreItem}
            onClick={runMoreAction(onCopyForAi)}
          >
            <span className={css.moreItemIcon}><CopyIcon size={14} /></span>
            <span className={css.moreItemLabel}>{t('copyForAi')}</span>
          </button>
          <div className={css.moreSeparator} aria-hidden="true" />
          <button type="button" role="menuitem" className={css.moreItem} onClick={runMoreAction(onAddFrame)}>
            <span className={css.moreItemIcon}><FrameIcon size={14} /></span>
            <span className={css.moreItemLabel}>{t('addFrame')}</span>
          </button>
          <button type="button" role="menuitem" className={css.moreItem} onClick={runMoreAction(() => { onAutoLayout('auto') })}>
            <span className={css.moreItemIcon}><LayoutIcon size={14} /></span>
            <span className={css.moreItemLabel}>{t('autoLayout')}</span>
          </button>
          <button type="button" role="menuitem" className={css.moreItem} onClick={runMoreAction(() => { onAutoLayout('TB') })}>
            <span className={css.moreItemIcon}><LayoutVerticalIcon size={14} /></span>
            <span className={css.moreItemLabel}>{t('layoutVertical')}</span>
          </button>
          <button type="button" role="menuitem" className={css.moreItem} onClick={runMoreAction(() => { onAutoLayout('LR') })}>
            <span className={css.moreItemIcon}><LayoutHorizontalIcon size={14} /></span>
            <span className={css.moreItemLabel}>{t('layoutHorizontal')}</span>
          </button>
          {onApplyQuickTemplate !== undefined && (
            <>
              <div className={css.moreSeparator} aria-hidden="true" />
              <div className={css.moreSectionHeading} role="presentation">{t('quickTemplatesMenuSection')}</div>
              {GRAPH_TEMPLATES.map(template => (
                <button
                  key={template.id}
                  type="button"
                  role="menuitem"
                  className={css.moreItem}
                  title={t(template.descriptionKey)}
                  data-quick-template={template.id}
                  onClick={runMoreAction(() => { onApplyQuickTemplate(template.id) })}
                >
                  <span className={css.moreItemIcon}><TemplateIcon size={14} /></span>
                  <span className={css.moreItemLabel}>{t(template.titleKey)}</span>
                </button>
              ))}
            </>
          )}
          {onOpenShortcuts !== undefined && (
            <>
              <div className={css.moreSeparator} aria-hidden="true" />
              <button
                type="button"
                role="menuitem"
                className={css.moreItem}
                onClick={runMoreAction(onOpenShortcuts)}
              >
                <span className={css.moreItemIcon}><KeyboardIcon size={14} /></span>
                <span className={css.moreItemLabel}>{t('shortcutsMenuItem')}</span>
                <kbd className={css.moreItemShortcut} aria-hidden="true">{t('shortcutHelpKey')}</kbd>
              </button>
            </>
          )}
          <button
            type="button"
            role="menuitem"
            className={css.moreItem}
            onClick={runMoreAction(onToggleRoutingMode)}
          >
            <span className={css.moreItemIcon}><LayoutIcon size={14} /></span>
            <span className={css.moreItemLabel}>
              {routingMode === 'orthogonal' ? t('routingSmooth') : t('routingOrthogonal')}
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={css.moreItem}
            disabled={selectedCount === 0}
            onClick={runMoreAction(onDuplicateSelected)}
          >
            <span className={css.moreItemIcon}><CopyIcon size={14} /></span>
            <span className={css.moreItemLabel}>{t('duplicate')}</span>
          </button>
          <div className={css.moreSeparator} aria-hidden="true" />
          <button
            type="button"
            role="menuitem"
            className={`${css.moreItem ?? ''} ${css.moreItemDanger ?? ''}`}
            disabled={selectedCount === 0}
            onClick={runMoreAction(onDeleteSelected)}
          >
            <span className={css.moreItemIcon}><TrashIcon size={14} /></span>
            <span className={css.moreItemLabel}>{t('delete')}</span>
          </button>
        </MenuSurface>
      ), document.body)}
      <Modal
        open={renameTarget !== undefined}
        onClose={() => { if (!renaming) onChangeRenameTarget(undefined) }}
        title={t('renameGraphTitle')}
        closeLabel={t('close')}
        footer={(
          <div className={css.renameFooter}>
            <Button
              variant="outline"
              size="sm"
              disabled={renaming}
              onClick={() => { onChangeRenameTarget(undefined) }}
            >{t('cancel')}</Button>
            <Button
              type="submit"
              form={renameFormId}
              variant="primary"
              size="sm"
              disabled={renaming || (renameTarget?.name.trim() ?? '') === ''}
            >{t('saveRename')}</Button>
          </div>
        )}
      >
        {renameTarget !== undefined && (
          <form
            id={renameFormId}
            className={css.renameForm}
            onSubmit={(event) => {
              event.preventDefault()
              onSubmitRename()
            }}
          >
            <label className={css.renameField} htmlFor={renameNameId}>
              <span>{t('graphDisplayName')}</span>
              <Input
                id={renameNameId}
                data-modal-autofocus
                value={renameTarget.name}
                disabled={renaming}
                maxLength={120}
                placeholder={t('graphDisplayNamePlaceholder')}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && isImeComposing(event)) {
                    event.preventDefault()
                  }
                }}
                onChange={(event) => {
                  const nextName = event.currentTarget.value
                  onChangeRenameTarget((current) => {
                    if (current === undefined) return undefined
                    return {
                      ...current,
                      name: nextName,
                      stem: current.stemTouched
                        ? current.stem
                        : slugifyGraphStem(nextName, t('untitledGraphStem')),
                    }
                  })
                }}
              />
            </label>
            {renameTarget.path !== undefined && selection?.renameGraph !== undefined && (
              <>
                <label className={css.renameField} htmlFor={renameStemId}>
                  <span>{t('graphFileStem')}</span>
                  <Input
                    id={renameStemId}
                    value={renameTarget.stem}
                    disabled={renaming}
                    maxLength={80}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && isImeComposing(event)) {
                        event.preventDefault()
                      }
                    }}
                    onChange={(event) => {
                      const nextStem = event.currentTarget.value
                      onChangeRenameTarget(current => (current === undefined ? undefined : {
                        ...current,
                        stem: nextStem,
                        stemTouched: true,
                      }))
                    }}
                  />
                </label>
                <p className={css.renamePreview}>
                  {t('graphFilePreview').replace('{path}', resolveRenameTargetPath(renameTarget.path, renameTarget.stem, t('untitledGraphStem')))}
                </p>
              </>
            )}
          </form>
        )}
      </Modal>
    </>
  )
}
