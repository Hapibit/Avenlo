/** Keyboard shortcuts, clipboard paste routing, file drag-and-drop, frame-carry dragging, and responsive layout hooks for `GraphTab`. */
import type { GraphAttachmentRef } from '@deepseek-ai/dsh-avenlo-graph/types'
import { isImeComposing } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react'
import type * as React from 'react'
import { frameMembers } from './frames.ts'
import {
  GRAPH_ATTACHMENT_EXTENSION_PATTERN, isFrameNode, MAX_GRAPH_ATTACHMENT_BYTES, nextGraphId,
  type AnyGraphNode, type GraphFrameNode, type GraphMaterialData, type GraphMaterialNode,
} from './graph.ts'
import {
  isEditableElementTarget,
  NARROW_WORKBENCH_MAX_PX,
  readEffectiveContainerWidth,
  readInspectorPreference,
  writeInspectorPreference,
} from './graph-tab-helpers.ts'
import {
  classifyFile, encodeGraphAttachment, isProbablyUrl,
  makeFile, makeLink, makeNote, type DroppedMaterial,
} from './material.ts'
import { selectionResult, type GraphSelectionRemote } from './selection-remote.ts'
import type { GraphSessionStore } from './session-store.ts'
import { reportOptionalGraphError } from './session-store-helpers.ts'

const isAborted = (signal: AbortSignal): boolean => signal.aborted
const MINIMAP_MIN_WIDTH_PX = 880

/** Parameters required by {@link useGraphCanvasInteractions}. */
export interface UseGraphCanvasInteractionsParams {
  readonly sessionId: string
  readonly store: GraphSessionStore
  readonly selection?: GraphSelectionRemote | undefined
  readonly shellRef: React.RefObject<HTMLElement | null>
  readonly canvasRef: React.RefObject<HTMLDivElement | null>
  readonly workspaceRef: React.RefObject<HTMLDivElement | null>
  readonly topBannersRef: React.RefObject<HTMLDivElement | null>
  readonly topBannerCount: number
  readonly screenToFlowPosition: (position: { x: number; y: number }) => { x: number; y: number }
  readonly rpcSignal: () => AbortSignal
  readonly pushHistory: () => void
  readonly markDirty: () => void
  readonly undo: () => void
  readonly redo: () => void
  readonly save: (saveAs?: boolean) => Promise<void>
  readonly deleteSelected: () => void
  readonly importGraphText: (text: string) => boolean
  readonly hasOpenOverlay: boolean
  readonly searchOpen: boolean
  readonly onOpenSearch: () => void
  readonly onCloseSearch: () => void
  readonly showGuide: boolean
  readonly onDismissGuide: () => void
  readonly onToggleShortcuts?: (() => void) | undefined
}

/** Responsive inspector collapse state, MiniMap visibility, and canvas pointer/drop handlers. */
export interface GraphCanvasInteractionsController {
  readonly inspectorCollapsed: boolean
  readonly showMiniMap: boolean
  readonly updateInspectorCollapsed: (collapsed: boolean) => void
  readonly handleDragStart: (_event: unknown, node: AnyGraphNode) => void
  readonly handleDrag: (_event: unknown, node: AnyGraphNode) => void
  readonly handleDragStop: () => void
  readonly handleDrop: (event: DragEvent<HTMLDivElement>) => void
}

/**
 * Coordinate DOM-level graph canvas interactions: capture-phase keyboard shortcuts,
 * file/text clipboard paste routing, file drop & attachment storage, frame-carry dragging,
 * and responsive narrow-pane/banner height observers.
 * @param params - DOM element refs, graph store, remote bridge, and overlay/edit callbacks.
 * @returns Inspector collapse state and React Flow drag/drop handlers.
 */
export function useGraphCanvasInteractions(
  params: UseGraphCanvasInteractionsParams,
): GraphCanvasInteractionsController {
  const {
    sessionId,
    store,
    selection,
    shellRef,
    canvasRef,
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
    onOpenSearch,
    onCloseSearch,
    showGuide,
    onDismissGuide,
    onToggleShortcuts,
  } = params
  const frameDrag = useRef<{
    id: string
    origin: { x: number; y: number }
    members: Array<{ id: string; x: number; y: number }>
  } | undefined>(undefined)

  const [narrowWorkbench, setNarrowWorkbench] = useState<boolean>(() => {
    const initialWidth = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1024
    return initialWidth <= NARROW_WORKBENCH_MAX_PX
  })
  const [showMiniMap, setShowMiniMap] = useState<boolean>(() => {
    const initialWidth = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1024
    return initialWidth > MINIMAP_MIN_WIDTH_PX
  })
  const [inspectorCollapsed, setInspectorCollapsed] = useState<boolean>(() =>
    readInspectorPreference(
      (typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1024) <= NARROW_WORKBENCH_MAX_PX,
    ),
  )
  const narrowWorkbenchRef = useRef(narrowWorkbench)
  narrowWorkbenchRef.current = narrowWorkbench
  const showMiniMapRef = useRef(showMiniMap)
  showMiniMapRef.current = showMiniMap
  const updateInspectorCollapsed = useCallback((collapsed: boolean) => {
    setInspectorCollapsed(collapsed)
    writeInspectorPreference(narrowWorkbenchRef.current, collapsed)
  }, [])

  useEffect(() => {
    const workspaceEl = workspaceRef.current
    const bannersEl = topBannersRef.current
    if (workspaceEl === null) return
    const toolbarEl = canvasRef.current?.querySelector('header') ?? null
    const syncInspectorTop = (): void => {
      let baseTop = 54
      if (toolbarEl !== null) {
        const toolbarRect = toolbarEl.getBoundingClientRect()
        const workspaceRect = workspaceEl.getBoundingClientRect()
        if (toolbarRect.height > 0) {
          baseTop = Math.max(54, Math.ceil(toolbarRect.bottom - workspaceRect.top) + 4)
        }
      }
      const bannerHeight = topBannerCount > 0 && bannersEl !== null
        ? Math.ceil(bannersEl.getBoundingClientRect().height)
        : 0
      if (bannerHeight > 0) {
        workspaceEl.style.setProperty('--avenlo-inspector-top', `${String(baseTop + bannerHeight + 8)}px`)
      } else if (toolbarEl !== null && toolbarEl.getBoundingClientRect().height > 0) {
        workspaceEl.style.setProperty('--avenlo-inspector-top', `${String(baseTop)}px`)
      } else {
        workspaceEl.style.removeProperty('--avenlo-inspector-top')
      }
    }
    syncInspectorTop()
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(() => { syncInspectorTop() })
      if (bannersEl !== null) observer.observe(bannersEl)
      if (toolbarEl !== null) observer.observe(toolbarEl)
      observer.observe(workspaceEl)
      return () => { observer.disconnect() }
    }
    return undefined
  }, [canvasRef, topBannerCount, topBannersRef, workspaceRef])

  useEffect(() => {
    const root = shellRef.current
    if (root === null) return
    const syncWidth = (measured?: number): void => {
      const width = measured !== undefined && measured > 0 ? measured : readEffectiveContainerWidth(root)
      const nextShowMiniMap = width > MINIMAP_MIN_WIDTH_PX
      if (nextShowMiniMap !== showMiniMapRef.current) {
        showMiniMapRef.current = nextShowMiniMap
        setShowMiniMap(nextShowMiniMap)
      }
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
  }, [shellRef])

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

  const addMaterial = useCallback((
    material: DroppedMaterial,
    position: { x: number; y: number },
    target?: ReturnType<typeof store.getState>,
    attachment?: GraphAttachmentRef,
  ) => {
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
      } catch (error: unknown) {
        reportOptionalGraphError('dropFiles', error, signal)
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
      const root = shellRef.current
      if (root === null || root.getClientRects().length === 0) return
      const target = event.target
      if (isEditableElementTarget(target)) return
      const focused = document.activeElement
      if (isEditableElementTarget(focused)) return
      if (focused !== null && focused !== document.body && focused !== document.documentElement && !root.contains(focused)) return
      const isDocumentTarget = target === document || target === document.body || target === document.documentElement
      if (target instanceof Node && !isDocumentTarget && !root.contains(target)) return
      const rect = canvasRef.current?.getBoundingClientRect()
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
  }, [addMaterial, canvasRef, dropFiles, importGraphText, screenToFlowPosition, shellRef])

  const onCanvasKeyDownRef = useRef<(event: KeyboardEvent) => void>(() => {})
  onCanvasKeyDownRef.current = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || isImeComposing(event)) return
    const root = shellRef.current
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
    if (isEditableElementTarget(target) || isEditableElementTarget(focused)) return
    if (!modifier && !event.altKey && (event.key === '?' || (event.key === '/' && event.shiftKey))) {
      event.preventDefault()
      event.stopImmediatePropagation()
      onToggleShortcuts?.()
      return
    }
    if (modifier && !event.altKey && event.key.toLowerCase() === 'f') {
      event.preventDefault()
      event.stopImmediatePropagation()
      onOpenSearch()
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
      if (hasOpenOverlay) return
      if (searchOpen) {
        onCloseSearch()
        event.preventDefault()
        event.stopImmediatePropagation()
        return
      }
      if (showGuide) {
        onDismissGuide()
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

  return {
    inspectorCollapsed,
    showMiniMap,
    updateInspectorCollapsed,
    handleDragStart,
    handleDrag,
    handleDragStop,
    handleDrop,
  }
}
