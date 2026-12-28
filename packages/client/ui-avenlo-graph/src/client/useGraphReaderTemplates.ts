/** Search, material reader, template loading, auto-layout, and guide callbacks for `GraphTab`. */
import { useCallback, useEffect, useMemo, useRef, type Dispatch, type RefObject, type SetStateAction } from 'react'
import type { FitViewOptions, Viewport } from '@xyflow/react'
import type { ReaderMaterial } from './GraphReader.tsx'
import { isMaterialNode, parseGraph, type AnyGraphNode, type GraphNodeData } from './graph.ts'
import { computeAutoLayoutGraph, FIT_DELAY, FIT_VIEW_OPTIONS, isSafeGraphRelPath } from './graph-tab-helpers.ts'
import { buildGraphTemplate, type GraphTemplateId } from './graph-templates.ts'
import type { GraphKey } from './locales.ts'
import { storedGraphAttachment } from './material.ts'
import { searchGraph } from './search.ts'
import { selectionResult, type GraphSelectionRemote } from './selection-remote.ts'
import type { GraphSessionStore } from './session-store.ts'
import { reportOptionalGraphError, reportStorageFallback } from './session-store-helpers.ts'
import { templateGraph, type DiagramTemplateId } from './templates.ts'

export interface UseGraphCarriedParentOptions {
  readonly nodes: readonly AnyGraphNode[]
  readonly store: GraphSessionStore
  readonly documentParentGraph?: string | undefined
  readonly documentParentNodeId?: string | undefined
  readonly baseParentGraph?: string | undefined
  readonly baseParentNodeId?: string | undefined
}

export function useGraphCarriedParent({
  nodes,
  store,
  documentParentGraph,
  documentParentNodeId,
  baseParentGraph,
  baseParentNodeId,
}: UseGraphCarriedParentOptions) {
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
    () => isSafeGraphRelPath(documentParentGraph ?? carriedMeta?.parentGraph ?? baseParentGraph),
    [baseParentGraph, carriedMeta?.parentGraph, documentParentGraph],
  )

  const parentNodeId = useMemo(() => {
    const raw = documentParentNodeId ?? carriedMeta?.parentNodeId ?? baseParentNodeId
    const trimmed = raw?.trim()
    return trimmed !== undefined && trimmed !== '' ? trimmed : undefined
  }, [baseParentNodeId, carriedMeta?.parentNodeId, documentParentNodeId])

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

  return { parentGraphPath, parentNodeId, seedCarriedForEmptyCanvas }
}

export interface UseGraphViewportFitOptions {
  readonly store: GraphSessionStore
  readonly viewportInitialized: boolean
  readonly activeWorkspacePath?: string | undefined
  readonly fitView: (options?: FitViewOptions<AnyGraphNode>) => Promise<boolean>
  readonly getViewport: () => Viewport
  readonly setViewport: (viewport: Viewport) => Promise<boolean>
}

export function useGraphViewportFit({
  store,
  viewportInitialized,
  activeWorkspacePath,
  fitView,
  getViewport,
  setViewport,
}: UseGraphViewportFitOptions) {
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
  useEffect(() => {
    if (!viewportInitialized) return
    void activeWorkspacePath
    const saved = store.workspaceViewport()
    if (saved !== undefined) {
      window.clearTimeout(fitTimer.current)
      void setViewport(saved)
    } else if (fitRevision > 0) fitWhenSettled()
  }, [activeWorkspacePath, fitWhenSettled, fitRevision, setViewport, store, viewportInitialized])

  return { fitTimer, fitWhenSettled }
}

export interface UseGraphReaderTemplatesOptions {
  readonly sessionId: string
  readonly store: GraphSessionStore
  readonly nodes: AnyGraphNode[]
  readonly t: (key: GraphKey) => string
  readonly selection?: GraphSelectionRemote | undefined
  readonly rpcSignal: () => AbortSignal
  readonly canvasRef: RefObject<HTMLDivElement | null>
  readonly searchButtonRef: RefObject<HTMLButtonElement | null>
  readonly query: string
  readonly hitIndex: number
  readonly readerId: string | undefined
  readonly setSearchOpen: Dispatch<SetStateAction<boolean>>
  readonly setQuery: Dispatch<SetStateAction<string>>
  readonly setHitIndex: Dispatch<SetStateAction<number>>
  readonly setReaderId: Dispatch<SetStateAction<string | undefined>>
  readonly setLayoutDirection: Dispatch<SetStateAction<'auto' | 'TB' | 'LR'>>
  readonly setShowGuide: Dispatch<SetStateAction<boolean>>
  readonly guardReplace: (run: () => void) => void
  readonly pushHistory: () => void
  readonly fitWhenSettled: () => void
  readonly fitView: (options?: FitViewOptions<AnyGraphNode>) => Promise<boolean>
  readonly getViewport: () => Viewport
  readonly setCenter: (x: number, y: number, options?: { zoom?: number }) => Promise<boolean>
}

export function useGraphReaderTemplates({
  sessionId,
  store,
  nodes,
  t,
  selection,
  rpcSignal,
  canvasRef,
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
}: UseGraphReaderTemplatesOptions) {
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
    } catch (error: unknown) {
      reportOptionalGraphError('downloadAttachment', error, signal)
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
  }, [materials, readerId, setReaderId])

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
    } catch (error: unknown) {
      reportOptionalGraphError('importFromClipboard', error)
      canvasRef.current?.focus({ preventScroll: true })
      store.setStatus({ key: 'pasteGraphOnCanvas' })
    }
  }, [canvasRef, importGraphText, store])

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
  }, [focusHit, hitIndex, hits.length, setHitIndex])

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
  }, [fitView, fitWhenSettled, getViewport, pushHistory, setLayoutDirection, store])

  const closeSearch = useCallback(() => {
    setSearchOpen(false)
    setQuery('')
    setHitIndex(0)
    searchButtonRef.current?.focus({ preventScroll: true })
  }, [searchButtonRef, setHitIndex, setQuery, setSearchOpen])

  const dismissGuide = useCallback(() => {
    setShowGuide(false)
    try { localStorage.setItem('avenlo.guide.seen', '1') } catch (error: unknown) {
      reportStorageFallback('dismissGuide', error)
    }
  }, [setShowGuide])

  return {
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
  }
}
