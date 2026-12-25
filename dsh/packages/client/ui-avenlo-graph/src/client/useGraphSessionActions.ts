/** Session prompt/draft actions, explain-distill sync, learning signals, and offline/image export handlers for `GraphTab`. */
import { unwrapDynamicReply } from '@deepseek-ai/dsh-client-ui-primitives'
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import type * as React from 'react'
import {
  clearPendingDistillContext,
  clearPendingDistillContextFromEvent,
  DISTILL_GRAPH_CLEAR_EVENT,
  DISTILL_GRAPH_EVENT,
  formatDistillMergeDraft,
  getPendingDistillContext,
  recordPendingDistillContext,
  subscribePendingDistillContext,
  type PendingDistillContext,
} from './distill-context.ts'
import type { EdgeRoutingMode } from './edge-path.ts'
import {
  applyCollapsedFrameEdges,
  applyCollapsedFrameNodes,
  computeCollapsedFrameStructure,
} from './frames.ts'
import { formatSourceRef, fromGraph, isFrameNode, isMaterialNode, type GraphSourceRef } from './graph.ts'
import {
  buildGraphExportArtifact,
  downloadGraphPng,
  downloadGraphSvg,
  triggerBlobDownload,
  type GraphExportAction,
  type GraphExportSvgTheme,
} from './graph-export.ts'
import {
  buildExpandSubgraphDraft,
  buildGraphExportDocument,
  buildInteractiveExplainDraft,
  buildPracticeDraft,
  collectPracticeScope,
  formatAskSelectionDraft,
  friendlyGraphTitle,
  interpolateTemplate,
} from './graph-tab-helpers.ts'
import type { GraphKey } from './locales.ts'
import {
  consumePendingMemoryGraphs,
  ensureMemoryGraphQueueInstalled,
  subscribePendingMemoryGraphs,
} from './memory-graph-queue.ts'
import { describeSelection } from './selection.ts'
import { selectionResult, type GraphSelectionRemote } from './selection-remote.ts'
import { buildSelectionState } from './selection-state.ts'
import type { SendIntent } from './SendMenu.tsx'
import { draftInSession, sendToSession } from './session-send.ts'
import type { GraphSessionStore } from './session-store.ts'

const isAborted = (signal: AbortSignal): boolean => signal.aborted

const isPracticeUnavailableError = (error: unknown): boolean => (
  error instanceof Error
  && typeof error.cause === 'object'
  && error.cause !== null
  && Reflect.get(error.cause, 'code') === 'PRACTICE_UNAVAILABLE'
)

/** Parameters required by {@link useGraphSessionActions}. */
export interface UseGraphSessionActionsParams {
  readonly sessionId: string
  readonly store: GraphSessionStore
  readonly fileName: string
  readonly displayTitle: string
  readonly routingMode: EdgeRoutingMode
  readonly selection?: GraphSelectionRemote | undefined
  readonly t: (key: GraphKey) => string
  readonly rpcSignal: () => AbortSignal
  readonly flushSave: () => Promise<void>
  readonly selectOnly: (id: string) => void
  readonly parentGraphPath: string | undefined
  readonly parentNodeId: string | undefined
  readonly sendTargetId: string
  readonly sendTargetTitle?: string | undefined
  readonly sessionActionLockRef: React.MutableRefObject<boolean>
}

/** Session collaboration, distill sync, learning-signal, and export command handlers returned by {@link useGraphSessionActions}. */
export interface GraphSessionActionsController {
  readonly pendingDistill: PendingDistillContext | undefined
  readonly dismissPendingDistill: (targetSessionId: string) => void
  readonly notifyGraphCoEdited: (summary: string) => void
  readonly sendGraphToSession: (intent: SendIntent) => Promise<void>
  readonly askAboutSelection: () => Promise<void>
  readonly expandSubgraphWithAi: (explicitNodeId?: string) => Promise<void>
  readonly explainSelectionInteractive: (explicitNodeId?: string) => Promise<void>
  readonly askAboutSource: (nodeId: string, source: GraphSourceRef) => Promise<void>
  readonly practiceAboutSelection: () => Promise<void>
  readonly applyPendingDistillMerge: () => Promise<void>
  readonly copyForAi: () => Promise<void>
  readonly handleExportAction: (action: GraphExportAction) => Promise<void>
}

/**
 * Coordinate Session AI collaboration flows (send, ask, expand subgraph, interactive explain,
 * guided practice, explain-lab distillation, copy-for-AI), learning reaction broadcasts, and
 * Markdown/Mermaid/SVG/PNG export commands for {@link GraphCanvas}.
 * @param params - Session context, graph store, remote bridge, and shared action lock.
 * @returns Pending distillation state and memoized action handlers.
 */
export function useGraphSessionActions(params: UseGraphSessionActionsParams): GraphSessionActionsController {
  const {
    sessionId,
    store,
    fileName,
    displayTitle,
    routingMode,
    selection,
    t,
    rpcSignal,
    flushSave,
    selectOnly,
    parentGraphPath,
    parentNodeId,
    sendTargetId,
    sendTargetTitle,
    sessionActionLockRef,
  } = params
  const lastCoEditNoticeAtRef = useRef<number>(0)
  const exportStatusTimerRef = useRef<number | undefined>(undefined)

  useEffect(() => () => {
    if (exportStatusTimerRef.current !== undefined) {
      window.clearTimeout(exportStatusTimerRef.current)
      exportStatusTimerRef.current = undefined
    }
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
    } catch (error: unknown) {
      console.debug('[avenlo-graph] learning signal broadcast failed:', error instanceof Error ? error.message : String(error))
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
    const current = getPendingDistillContext(targetSessionId)
    clearPendingDistillContext(targetSessionId)
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(DISTILL_GRAPH_CLEAR_EVENT, {
        detail: {
          sessionId: targetSessionId,
          ...(current?.distillId !== undefined ? { distillId: current.distillId } : {}),
        },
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
    ensureMemoryGraphQueueInstalled()
    const drainPendingMemoryGraphs = (): void => {
      const pending = consumePendingMemoryGraphs()
      for (const payload of pending) {
        store.replaceWithGraph(payload.graph, payload.title, { key: 'memoryGraphLoaded' })
      }
    }
    drainPendingMemoryGraphs()
    const unsubscribeMemoryQueue = subscribePendingMemoryGraphs(drainPendingMemoryGraphs)
    window.addEventListener(DISTILL_GRAPH_EVENT, onDistillGraph)
    window.addEventListener(DISTILL_GRAPH_CLEAR_EVENT, onDistillGraphClear)
    return () => {
      unsubscribeMemoryQueue()
      window.removeEventListener(DISTILL_GRAPH_EVENT, onDistillGraph)
      window.removeEventListener(DISTILL_GRAPH_CLEAR_EVENT, onDistillGraphClear)
    }
  }, [store])

  const snapshotSelectionState = useCallback((current = store.getState()) => buildSelectionState({
    name: friendlyGraphTitle(
      current.documentMeta.name,
      current.fileName,
      current.workspaceFilePath,
      t('sessionGraphFallback'),
    ),
    graphType: current.graphType,
    dirty: current.dirty,
    savedToFile: current.fileHandle !== undefined || current.workspaceFilePath !== undefined,
    filePath: current.workspaceFilePath,
    workspaceId: current.workspaceId,
    parentGraph: current.documentMeta.parentGraph ?? parentGraphPath,
    parentNodeId: current.documentMeta.parentNodeId ?? parentNodeId,
    nodes: current.nodes,
    edges: current.edges,
  }), [parentGraphPath, parentNodeId, store, t])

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
      const header = interpolateTemplate(template, {
        sync: syncInfo,
        selection: selectionInfo,
        path: JSON.stringify(current.workspaceFilePath ?? ''),
      })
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
  }, [
    emitGraphExploredSignal,
    flushSave,
    rpcSignal,
    selection,
    sendTargetId,
    sendTargetTitle,
    sessionActionLockRef,
    sessionId,
    snapshotSelectionState,
    store,
    t,
  ])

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
  }, [emitGraphExploredSignal, rpcSignal, selection, sessionActionLockRef, sessionId, snapshotSelectionState, store, t])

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
  }, [
    emitGraphExploredSignal,
    flushSave,
    rpcSignal,
    selectOnly,
    selection,
    sessionActionLockRef,
    sessionId,
    snapshotSelectionState,
    store,
    t,
  ])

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
  }, [emitGraphExploredSignal, rpcSignal, selectOnly, selection, sessionActionLockRef, sessionId, snapshotSelectionState, store, t])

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
      if (selection?.protectPractice === undefined) {
        store.setStatus({ key: 'practiceUnavailable' })
        return
      }
      try {
        const targetGlobs = scope.protectedGlobs.length > 0 ? scope.protectedGlobs : ['**']
        const protectReply = await selection.protectPractice(sessionId, targetGlobs, scope.allowGlobs, signal)
        if (isAborted(signal)) return
        if (protectReply === undefined) {
          store.setStatus({ key: 'practiceUnavailable' })
          return
        }
        unwrapDynamicReply(protectReply)
      } catch (error: unknown) {
        if (!isAborted(signal)) {
          store.setStatus({ key: isPracticeUnavailableError(error) ? 'practiceUnavailable' : 'practiceFailed' })
        }
        return
      }
      try {
        await selectionResult(selection.update(sessionId, state, signal))
        if (isAborted(signal)) return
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
  }, [emitGraphExploredSignal, rpcSignal, selection, sessionActionLockRef, sessionId, snapshotSelectionState, store, t])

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
  }, [dismissPendingDistill, emitGraphExploredSignal, pendingDistill, sessionActionLockRef, sessionId, store, t])

  const copyForAi = useCallback(async () => {
    const current = store.getState()
    const graph = fromGraph(current.nodes, current.edges, current.fileName, current.documentMeta)
    const selectionText = describeSelection(current.nodes, current.edges, {
      none: t('selectionNone'), nodes: t('selectionNodes'), edges: t('selectionEdges'),
    })
    const state = snapshotSelectionState(current)
    const flags = `${current.dirty ? `${t('sendGraphDirty')} ` : ''}${state.selection.truncated ? `${t('sendSelectionTruncated')} ` : ''}`
    const header = interpolateTemplate(t('promptCopyAi'), {
      flags,
      whole: t('sendWholeGraph'),
      selection: selectionText,
    })
    const prompt = `${header}\n\n${JSON.stringify(graph, null, 2)}`
    try {
      await navigator.clipboard.writeText(prompt)
      store.setStatus({ key: 'copiedForAi' })
    } catch {
      store.setStatus({ key: 'saveFailed' })
    }
  }, [snapshotSelectionState, store, t])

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

  const handleExportAction = useCallback(async (action: GraphExportAction): Promise<void> => {
    const currentState = store.getState()
    if (currentState.nodes.length === 0) return
    try {
      if (action.kind === 'copy') {
        const doc = buildGraphExportDocument(currentState, displayTitle)
        const artifact = buildGraphExportArtifact(doc, action.format)
        const clipboard = typeof navigator === 'undefined'
          ? undefined
          : (navigator.clipboard as Partial<Clipboard> | undefined)
        if (typeof clipboard?.writeText !== 'function') {
          store.setStatus({ key: 'exportCopyFailed' })
          return
        }
        await clipboard.writeText(artifact.content)
        showBriefExportStatus(action.format === 'markdown' ? 'exportedMarkdownCopied' : 'exportedMermaidCopied')
        return
      }
      if (action.format === 'markdown') {
        const doc = buildGraphExportDocument(currentState, displayTitle)
        const artifact = buildGraphExportArtifact(doc, 'markdown')
        triggerBlobDownload(new Blob([artifact.content], { type: artifact.mimeType }), artifact.filename)
        showBriefExportStatus('exportedMarkdown')
        return
      }
      const theme: GraphExportSvgTheme = typeof document !== 'undefined' && (
        document.body.hasAttribute('data-ds-dark-theme')
        || document.documentElement.hasAttribute('data-ds-dark-theme')
      )
        ? 'dark'
        : 'light'
      const hasCollapsed = currentState.nodes.some(node => isFrameNode(node) && node.data.collapsed === true)
      const collapsed = hasCollapsed ? computeCollapsedFrameStructure(currentState.nodes) : undefined
      const exportNodes = collapsed !== undefined && collapsed.hasCollapsed
        ? applyCollapsedFrameNodes(currentState.nodes, collapsed)
        : currentState.nodes
      const exportEdges = collapsed !== undefined && collapsed.hasCollapsed
        ? applyCollapsedFrameEdges(currentState.edges, collapsed.hiddenNodeIds)
        : currentState.edges
      if (action.format === 'svg') {
        downloadGraphSvg(exportNodes, exportEdges, { title: displayTitle, routingMode, theme })
        showBriefExportStatus('exportedSvg')
        return
      }
      await downloadGraphPng(exportNodes, exportEdges, { title: displayTitle, routingMode, theme })
      showBriefExportStatus('exportedPng')
    } catch {
      store.setStatus({ key: action.kind === 'copy' ? 'exportCopyFailed' : 'exportGraphFailed' })
    }
  }, [displayTitle, routingMode, showBriefExportStatus, store])

  const askAboutSource = useCallback(async (nodeId: string, source: GraphSourceRef) => {
    const currentState = store.getState()
    const targetNode = currentState.nodes.find(node => node.id === nodeId)
    const nodeLabel = targetNode?.data.label.trim() || nodeId
    const location = formatSourceRef(source)
    const kindKey: GraphKey = source.kind === 'kb'
      ? 'sourceKindKb'
      : source.kind === 'file'
        ? 'sourceKindFile'
        : source.kind === 'url'
          ? 'sourceKindUrl'
          : 'sourceKindSession'
    const draft = interpolateTemplate(t('promptInspectSource'), {
      nodeLabel,
      kindLabel: t(kindKey),
      sourceLabel: source.label,
      location,
    })
    try {
      await draftInSession(sessionId, draft)
      store.setStatus({ key: 'sourceDrafted' })
    } catch {
      store.setStatus({ key: 'sendFailed' })
    }
  }, [sessionId, store, t])

  return {
    pendingDistill,
    dismissPendingDistill,
    notifyGraphCoEdited,
    sendGraphToSession,
    askAboutSelection,
    expandSubgraphWithAi,
    explainSelectionInteractive,
    askAboutSource,
    practiceAboutSelection,
    applyPendingDistillMerge,
    copyForAi,
    handleExportAction,
  }
}
