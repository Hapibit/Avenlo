/** Workspace persistence, debounced auto-save, CAS conflict recovery, file I/O, rename, and linked-graph navigation hook for `GraphTab`. */
import type { GraphSummaryItem } from '@deepseek-ai/dsh-avenlo-graph/types'
import type { Viewport } from '@xyflow/react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import { fromGraph, isMaterialNode, nextGraphId, parseGraph } from './graph.ts'
import { triggerBlobDownload } from './graph-export.ts'
import {
  AUTO_SAVE_DEBOUNCE_MS,
  buildGraphHierarchyTree,
  computeBreadcrumbAncestors,
  defaultWorkspaceGraphPath,
  friendlyGraphTitle,
  isSafeGraphRelPath,
  mergeGraphSummaries,
  PICKER_ACCEPT,
  resolveRenameTargetPath,
  slugifyGraphStem,
  stripGraphExt,
  type BreadcrumbStep,
  type GraphTreeEntry,
  type PickerWindow,
  type RenameTarget,
  type TrailStep,
} from './graph-tab-helpers.ts'
import type { GraphKey } from './locales.ts'
import { selectionResult, type GraphSelectionRemote } from './selection-remote.ts'
import { reportOptionalGraphError, writeFileAtomicHandle } from './session-store-helpers.ts'
import type { GraphSessionState, GraphSessionStore } from './session-store.ts'

export { writeFileAtomicHandle }

const isAborted = (signal: AbortSignal): boolean => signal.aborted

/** Parameters required by {@link useGraphWorkspaceSync}. */
export interface UseGraphWorkspaceSyncParams {
  readonly sessionId: string
  readonly store: GraphSessionStore
  readonly sessionState: GraphSessionState
  readonly selection?: GraphSelectionRemote | undefined
  readonly t: (key: GraphKey) => string
  readonly getViewport: () => Viewport
  readonly currentSessionTitle?: string | undefined
  readonly parentGraphPath: string | undefined
  readonly parentNodeId: string | undefined
  readonly linkedGraph: string | undefined
  readonly sessionActionLockRef: React.RefObject<boolean>
  readonly uploadInputRef: React.RefObject<HTMLInputElement | null>
  readonly guardReplace: (run: () => void) => void
  readonly onClearReader: () => void
}

/** Workspace persistence, file open/save, rename, and linked-graph navigation controller returned by {@link useGraphWorkspaceSync}. */
export interface GraphWorkspaceSyncController {
  readonly autoSaveSaving: boolean
  readonly rpcSignal: () => AbortSignal
  readonly flushSave: () => Promise<void>
  readonly graphMenu: { readonly x: number; readonly y: number } | undefined
  readonly setGraphMenu: React.Dispatch<React.SetStateAction<{ x: number; y: number } | undefined>>
  readonly renameTarget: RenameTarget | undefined
  readonly setRenameTarget: React.Dispatch<React.SetStateAction<RenameTarget | undefined>>
  readonly renaming: boolean
  readonly workspaceSavePath: string | undefined
  readonly setWorkspaceSavePath: React.Dispatch<React.SetStateAction<string | undefined>>
  readonly workspaceSaving: boolean
  readonly breadcrumbAncestors: readonly BreadcrumbStep[]
  readonly immediateParent: BreadcrumbStep | undefined
  readonly treeGraphSummaries: readonly GraphTreeEntry[]
  readonly displayTitle: string
  readonly listWorkspaceGraphs: () => void
  readonly openLinkedGraph: (
    path: string,
    navigation?: 'down' | 'back' | 'switch',
    parentIndex?: number,
    explicitFocusNodeId?: string,
  ) => Promise<void>
  readonly openLinkedGraphRef: React.RefObject<
    (
      path: string,
      navigation?: 'down' | 'back' | 'switch',
      parentIndex?: number,
      explicitFocusNodeId?: string,
    ) => Promise<void>
  >
  readonly createChildGraphForSelected: (explicitNodeId?: string) => Promise<void>
  readonly openRenameDialog: (item?: GraphSummaryItem) => void
  readonly submitRenameDialog: () => Promise<void>
  readonly handleCreateBlankGraph: () => void
  readonly save: (saveAs?: boolean) => Promise<void>
  readonly openFile: () => Promise<void>
  readonly uploadFile: (file: File | undefined) => Promise<void>
  readonly handleLoadExternal: () => void
  readonly handleKeepLocal: () => void
  readonly handleWorkspaceSaveSubmit: () => void
  readonly handlePromptWorkspaceSave: () => void
}

/**
 * Coordinate workspace `.graph.json` auto-save, conflict resolution, local file open/save,
 * graph rename, multi-graph listing, and parent/child subgraph navigation for {@link GraphCanvas}.
 * @param params - Session store, remote bridge, viewport reader, and navigation callbacks.
 * @returns Reactive persistence/navigation state and command handlers.
 */
export function useGraphWorkspaceSync(params: UseGraphWorkspaceSyncParams): GraphWorkspaceSyncController {
  const {
    sessionId,
    store,
    sessionState,
    selection,
    t,
    getViewport,
    currentSessionTitle,
    parentGraphPath,
    parentNodeId,
    linkedGraph,
    sessionActionLockRef,
    uploadInputRef,
    guardReplace,
    onClearReader,
  } = params
  const { nodes, edges, fileName, dirty, externalText, status: statusNotice } = sessionState

  const [autoSaveSaving, setAutoSaveSaving] = useState(false)
  const autoSaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const inFlightAutoSave = useRef<Promise<void> | undefined>(undefined)
  const rpcAbortRef = useRef<AbortController | null>(null)
  const linkRequest = useRef<AbortController | undefined>(undefined)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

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

  const cancelAutoSaveTimer = useCallback(() => {
    if (autoSaveTimer.current !== undefined) {
      clearTimeout(autoSaveTimer.current)
      autoSaveTimer.current = undefined
    }
  }, [])

  useEffect(() => () => { cancelAutoSaveTimer() }, [cancelAutoSaveTimer])

  const executeWorkspaceAutoSave = useCallback(async (): Promise<void> => {
    if (inFlightAutoSave.current !== undefined) {
      await inFlightAutoSave.current.catch((error: unknown) => {
        reportOptionalGraphError('autoSaveAwait', error)
      })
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
        if (outcome.status === 'saved' && !store.getState().dirty) {
          store.setStatus({ key: 'autoSaveSaved' })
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
            } catch (error: unknown) {
              if (isAborted(signal)) return
              reportOptionalGraphError('autoSaveConflictRead', error, signal)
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
    await task.catch((error: unknown) => {
      reportOptionalGraphError('autoSaveRun', error, signal)
    })
  }, [rpcSignal, selection, sessionId, store])

  const flushSave = useCallback(async (): Promise<void> => {
    cancelAutoSaveTimer()
    if (inFlightAutoSave.current !== undefined) {
      await inFlightAutoSave.current.catch((error: unknown) => {
        reportOptionalGraphError('flushAutoSaveAwait', error)
      })
    }
    await executeWorkspaceAutoSave().catch((error: unknown) => {
      reportOptionalGraphError('flushAutoSaveRun', error)
    })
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
      void executeWorkspaceAutoSave().catch((error: unknown) => {
        reportOptionalGraphError('debouncedAutoSave', error)
      })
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

  const [graphSummaries, setGraphSummaries] = useState<GraphSummaryItem[]>([])
  const [graphMenu, setGraphMenu] = useState<{ x: number; y: number } | undefined>(undefined)
  const [renameTarget, setRenameTarget] = useState<RenameTarget | undefined>(undefined)
  const [renaming, setRenaming] = useState(false)
  const [trail, setTrail] = useState<TrailStep[]>([])
  const [workspaceSavePath, setWorkspaceSavePath] = useState<string | undefined>(undefined)
  const [workspaceSaving, setWorkspaceSaving] = useState(false)

  const listWorkspaceGraphs = useCallback((): void => {
    const signal = rpcSignal()
    if (selection?.listGraphSummaries !== undefined) {
      void selectionResult(selection.listGraphSummaries(sessionId, signal))
        .then((items) => { if (!signal.aborted && mountedRef.current) setGraphSummaries([...items]) })
        .catch((error: unknown) => {
          if (signal.aborted) return
          reportOptionalGraphError('listGraphSummaries', error, signal)
          const fallbackRequest = selection.listFiles?.(sessionId, signal)
          if (fallbackRequest === undefined) {
            if (mountedRef.current) setGraphSummaries([])
            return
          }
          void fallbackRequest.then((paths) => {
            if (signal.aborted || !mountedRef.current) return
            setGraphSummaries(paths.map(filePath => ({ filePath, nodeCount: 0, edgeCount: 0, updatedAt: 0 })))
          }).catch((fallbackError: unknown) => {
            reportOptionalGraphError('listWorkspaceFiles', fallbackError, signal)
            if (!signal.aborted && mountedRef.current) setGraphSummaries([])
          })
        })
      return
    }
    const request = selection?.listFiles?.(sessionId, signal)
    void request?.then((paths) => {
      if (signal.aborted || !mountedRef.current) return
      setGraphSummaries(paths.map(filePath => ({ filePath, nodeCount: 0, edgeCount: 0, updatedAt: 0 })))
    }).catch((error: unknown) => {
      reportOptionalGraphError('listWorkspaceFiles', error, signal)
      if (!signal.aborted && mountedRef.current) setGraphSummaries([])
    })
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
      onClearReader()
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
    } catch (error: unknown) {
      reportOptionalGraphError('openLinkedGraph', error, request.signal)
      if (!request.signal.aborted) store.setStatus({ key: 'openFailed' })
    } finally {
      if (linkRequest.current === request) linkRequest.current = undefined
    }
  }, [flushSave, getViewport, onClearReader, rpcSignal, selection, store, trail])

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
        onClearReader()
        listWorkspaceGraphs()
        store.setStatus({ key: 'childGraphCreated' })
      } catch (error: unknown) {
        reportOptionalGraphError('createChildGraph', error, signal)
        if (!isAborted(signal)) store.setStatus({ key: 'saveFailed' })
      }
    } finally {
      sessionActionLockRef.current = false
    }
  }, [flushSave, getViewport, listWorkspaceGraphs, onClearReader, rpcSignal, selection, sessionActionLockRef, sessionId, store])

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
    } catch (error: unknown) {
      reportOptionalGraphError('submitRenameDialog', error, signal)
      if (!signal.aborted) store.setStatus({ key: 'renameFailed' })
    } finally {
      setRenaming(false)
    }
  }, [listWorkspaceGraphs, renameTarget, renaming, rpcSignal, selection, sessionId, store, t])

  const handleCreateBlankGraph = useCallback(() => {
    setGraphMenu(undefined)
    const doCreate = (): void => {
      store.createBlankGraph(t('fileName'), t('defaultNodeLabel'))
      setTrail([])
      onClearReader()
    }
    guardReplace(doCreate)
  }, [guardReplace, onClearReader, store, t])

  const writeBlob = useCallback((text: string, currentName: string) => {
    const filename = currentName.endsWith('.json')
      ? currentName
      : `${currentName.replace(/\.graph$/u, '')}.graph.json`
    triggerBlobDownload(new Blob([text], { type: 'application/json' }), filename)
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
        if (workspaceOutcome.status === 'saved' || workspaceOutcome.status === 'conflict') return
      } catch (workspaceError) {
        reportOptionalGraphError('workspaceSave', workspaceError, signal)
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
          if (outcome === 'conflict' || outcome === 'invalid') {
            if (outcome === 'invalid') store.setStatus({ key: 'invalid' })
            return
          }
          const mergedState = store.getState()
          const mergedText = JSON.stringify(
            fromGraph(mergedState.nodes, mergedState.edges, mergedState.fileName, mergedState.documentMeta),
            null,
            2,
          )
          await writeFileAtomicHandle(current.fileHandle, mergedText)
          store.recordSavedToHandle(mergedText, current.fileHandle, saveGuard)
          return
        }
        await writeFileAtomicHandle(current.fileHandle, text)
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
      const diskText = await handle.getFile().then(file => file.text()).catch((error: unknown) => {
        reportOptionalGraphError('readSaveHandleFile', error)
        return ''
      })
      if (store.getSaveGuard().documentEpoch !== saveGuard.documentEpoch) return
      if (diskText.length > 0 && diskText !== current.syncedText) {
        const outcome = store.receiveExternalGraph(diskText, { fileName: handle.name, fileHandle: handle })
        if (outcome === 'conflict' || outcome === 'invalid') {
          if (outcome === 'invalid') store.setStatus({ key: 'invalid' })
          return
        }
        const mergedState = store.getState()
        const mergedText = JSON.stringify(fromGraph(mergedState.nodes, mergedState.edges, handle.name, mergedState.documentMeta), null, 2)
        await writeFileAtomicHandle(handle, mergedText)
        store.recordSavedToHandle(mergedText, handle, saveGuard)
        return
      }
      await writeFileAtomicHandle(handle, text)
      store.recordSavedToHandle(text, handle, saveGuard)
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return
      try {
        writeBlob(text, current.fileName)
        store.setStatus({ key: 'saveFailedDownloaded' })
      } catch (fallbackError: unknown) {
        reportOptionalGraphError('saveFallbackDownload', fallbackError)
        store.setStatus({ key: 'saveFailed' })
      }
    }
  }, [cancelAutoSaveTimer, rpcSignal, selection, store, t, writeBlob])

  const openFile = useCallback(async () => {
    const picker = (window as PickerWindow).showOpenFilePicker
    if (picker === undefined) { uploadInputRef.current?.click(); return }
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
      uploadInputRef.current?.click()
    }
  }, [guardReplace, store, t, uploadInputRef])

  const uploadFile = useCallback(async (file: File | undefined) => {
    if (file === undefined) return
    try {
      const text = await file.text()
      guardReplace(() => {
        store.loadSynchronizedText(text, file.name, { fileHandle: undefined, workspaceFilePath: undefined })
      })
    } catch (error: unknown) {
      reportOptionalGraphError('uploadFile', error)
      store.setStatus({ key: 'openFailed' })
    }
  }, [guardReplace, store])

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
        if (latest.workspaceFilePath !== targetPath || latest.workspaceId !== targetWorkspace || latest.syncGeneration !== startGen) {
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
      } catch (error: unknown) {
        reportOptionalGraphError('loadExternal', error, signal)
        if (signal.aborted) return
        const latest = store.getState()
        if (latest.workspaceFilePath === targetPath && latest.workspaceId === targetWorkspace && latest.syncGeneration === startGen) {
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
        void executeWorkspaceAutoSave().catch((error: unknown) => {
          reportOptionalGraphError('keepLocalAutoSave', error)
        })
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
          await pendingAutoSave.catch((error: unknown) => {
            reportOptionalGraphError('keepLocalPendingAutoSave', error, signal)
          })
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
      } catch (error: unknown) {
        reportOptionalGraphError('keepLocal', error, signal)
        if (isAborted(signal)) return
        const latest = store.getState()
        if (latest.workspaceFilePath === startPath && latest.workspaceId === startWorkspace && latest.syncGeneration === activeGen) {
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
    }).catch((error: unknown) => {
      reportOptionalGraphError('workspaceSaveSubmit', error, signal)
    }).finally(() => { setWorkspaceSaving(false) })
  }, [rpcSignal, selection, store, workspaceSavePath, workspaceSaving])

  const handlePromptWorkspaceSave = useCallback((): void => {
    const defaultRel = defaultWorkspaceGraphPath({
      displayTitle,
      untitledTitle: t('fileName'),
      sessionFallback: t('sessionGraphFallback'),
      sessionTitle: currentSessionTitle,
      sessionId,
      untitledStem: t('untitledGraphStem'),
    })
    setWorkspaceSavePath(store.getState().workspaceFilePath ?? defaultRel)
  }, [currentSessionTitle, displayTitle, sessionId, store, t])

  return {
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
  }
}
