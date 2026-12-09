/**
 * Workspace graph synchronization, 3-way external merge computation, disk CAS reconciliation,
 * linked subgraph opening, and Host write-event handling for `GraphSessionStore`.
 */
import type {
  GraphFileWriteEvent,
  GraphWorkspaceFilePayload,
} from '@deepseek-ai/dsh-avenlo-graph/types'
import {
  emptyGraph, fromGraph, isSafeRelativeSourcePath, parseGraph, toEdges, toNodes,
  type AnyGraphNode, type GraphDocumentMeta, type GraphEdge,
} from './graph.ts'
import { mergeGraphThreeWay, stableGraphEqual } from './merge.ts'
import { selectionResult, waitForRetry, type GraphSelectionRemote } from './selection-remote.ts'
import {
  basenameOfPath,
  fileStorageKeyOf,
  hydrateGraphSessionState,
  isHashMismatchError,
  isMissingWorkspaceGraphError,
  isUntouchedStarterGraph,
  MAX_MEMORY_HISTORY,
  metaFromGraph,
  NO_WORKSPACE_FILE,
  preserveSelectionOnEdges,
  preserveSelectionOnNodes,
  readStoredGraph,
  readStoredMeta,
  WRITE_READ_RETRY_MS,
  writeCursorOf,
  type GraphHistoryEntry,
  type GraphSessionState,
  type GraphStatusNotice,
  type PickedFileHandle,
  type SaveToWorkspaceOptions,
  type SaveToWorkspaceOutcome,
  type WriteCursor,
} from './session-store-helpers.ts'

/** Incoming source metadata supplied when reconciling an external graph update. */
export interface ExternalGraphSourceInfo {
  readonly fileName?: string
  readonly workspaceFilePath?: string
  readonly workspaceId?: string
  readonly explicitOpen?: boolean
  readonly sha256?: string
  readonly fileHandle?: PickedFileHandle
  readonly acceptNonConflicting?: boolean
}

/** Outcome returned after reconciling an incoming external graph payload. */
export type ExternalGraphOutcome = 'noop' | 'adopted' | 'merged' | 'conflict' | 'invalid'

/** Pure state-transition descriptor produced by {@link computeExternalGraphTransition}. */
export interface ExternalGraphTransition {
  readonly outcome: ExternalGraphOutcome
  readonly nextState?: GraphSessionState
  readonly persist?: boolean
  readonly bumpEditRevision?: boolean
  readonly bumpFitRevision?: boolean
}

/** Narrow store-owned host hooks consumed by workspace synchronization helpers. */
export interface WorkspaceSyncHost {
  readonly sessionId: string
  readonly storageKey: string
  getState(): GraphSessionState
  setState(next: GraphSessionState): void
  emit(persist?: boolean): void
  flush(force?: boolean): void
  setStatus(status: GraphStatusNotice | undefined): void
  saveCurrentFileSnapshot(): void
  restoreWorkspaceFileSnapshot(workspaceId: string, filePath: string, fallbackName: string): GraphSessionState | undefined
  loadSynchronizedText(
    text: string,
    name: string,
    options?: {
      readonly fileHandle?: PickedFileHandle | undefined
      readonly workspaceFilePath?: string | undefined
      readonly workspaceId?: string | undefined
      readonly sha256?: string | undefined
      readonly preserveHistory?: boolean
    },
  ): boolean
  receiveExternalGraph(incomingText: string, sourceInfo?: ExternalGraphSourceInfo): ExternalGraphOutcome
  commitSavedSnapshot(
    payload: GraphWorkspaceFilePayload,
    expected: {
      readonly syncGeneration: number
      readonly nodes: readonly AnyGraphNode[]
      readonly edges: readonly GraphEdge[]
      readonly fileName: string
      readonly documentMeta: GraphDocumentMeta
    },
    allowRebind?: boolean,
  ): boolean
  bumpDocumentRevisions(): void
  getActiveRemote(): GraphSelectionRemote | undefined
  getLiveViewport(): { x: number; y: number; zoom: number } | undefined
  rememberWorkspaceViewport(viewport: { x: number; y: number; zoom: number }): void
  getFileSnapshot(key: string): GraphSessionState | undefined
  setFileSnapshot(key: string, snapshot: GraphSessionState): void
  persistDraft(state: GraphSessionState, key: string): void
  getWriteCursor(): WriteCursor | undefined
  hasAcceptedWrite(key: string): boolean
  rememberWrite(key: string, cursor: WriteCursor | undefined): void
  notifyWriteConsumers(remote: GraphSelectionRemote, event: GraphFileWriteEvent, cancelled: () => boolean): void
}

/**
 * Determine whether an incoming workspace path/ID refers to a different bound file than `state`.
 * @param state - Current session graph state.
 * @param incoming - Candidate workspace-relative path.
 * @param workspaceId - Candidate workspace ID.
 * @returns `true` when `incoming` targets a different workspace file binding.
 */
export function isDifferentWorkspaceTarget(
  state: GraphSessionState,
  incoming: string | undefined,
  workspaceId: string | undefined,
): boolean {
  return incoming !== undefined && (state.workspaceFilePath !== incoming || state.workspaceId !== workspaceId)
}

/**
 * Compute the next {@link GraphSessionState} for an incoming external or AI-written `.graph.json` payload
 * using clean adoption or 3-way semantic merge without mutating the store directly.
 * @param state - Current session graph state.
 * @param createSnapshot - Lazy callback capturing the current undo snapshot when history should be preserved.
 * @param incomingText - Raw `.graph.json` text from disk or Host `readGraph`.
 * @param sourceInfo - Optional incoming path/name/hash metadata.
 * @returns Transition outcome and optional replacement state + revision/persistence flags.
 */
export function computeExternalGraphTransition(
  state: GraphSessionState,
  createSnapshot: () => GraphHistoryEntry,
  incomingText: string,
  sourceInfo?: ExternalGraphSourceInfo,
): ExternalGraphTransition {
  const differentWorkspaceFile = isDifferentWorkspaceTarget(state, sourceInfo?.workspaceFilePath, sourceInfo?.workspaceId)
  const localTarget = sourceInfo?.fileHandle !== undefined && sourceInfo.workspaceFilePath === undefined
  const nextWorkspaceBinding = localTarget ? NO_WORKSPACE_FILE : {
    workspaceFilePath: sourceInfo?.workspaceFilePath ?? state.workspaceFilePath,
    workspaceId: sourceInfo?.workspaceFilePath === undefined ? state.workspaceId : sourceInfo.workspaceId,
    lastWriteSha256: sourceInfo?.sha256 ?? state.lastWriteSha256,
  }
  const legacyBinding = state.workspaceFilePath !== undefined && state.workspaceId === undefined
    && sourceInfo?.workspaceId !== undefined && sourceInfo.explicitOpen !== true
  const hasPendingExternal = state.externalText !== undefined || state.conflictDetails.length > 0
  if (sourceInfo?.sha256 !== undefined) {
    if (sourceInfo.acceptNonConflicting !== true && hasPendingExternal
      && sourceInfo.workspaceFilePath === state.externalWorkspaceFilePath
      && sourceInfo.workspaceId === state.externalWorkspaceId
      && sourceInfo.sha256 === state.externalSha256) {
      return { outcome: 'noop' }
    }
    if (!differentWorkspaceFile && sourceInfo.sha256 === state.lastWriteSha256) {
      if (!hasPendingExternal || sourceInfo.workspaceFilePath !== state.externalWorkspaceFilePath) {
        return { outcome: 'noop' }
      }
      const parsedReverted = parseGraph(incomingText)
      const currentForRevert = fromGraph(
        state.nodes,
        state.edges,
        state.fileName,
        state.documentMeta,
      )
      const revertedMatchesCanvas = parsedReverted !== null && stableGraphEqual(currentForRevert, parsedReverted)
      return {
        outcome: 'noop',
        persist: true,
        nextState: {
          ...state,
          ...(sourceInfo.fileHandle === undefined ? {} : { fileHandle: sourceInfo.fileHandle }),
          ...(sourceInfo.workspaceFilePath === undefined ? {} : { workspaceFilePath: sourceInfo.workspaceFilePath }),
          ...(parsedReverted === null ? {} : {
            baseGraph: parsedReverted,
            syncedText: incomingText,
            dirty: !revertedMatchesCanvas,
          }),
          syncGeneration: state.syncGeneration + 1,
          externalText: undefined,
          externalFileName: undefined,
          externalWorkspaceFilePath: undefined,
          externalWorkspaceId: undefined,
          externalSha256: undefined,
          externalFileHandle: undefined,
          conflictDetails: [],
          conflictPreview: undefined,
          status: state.status?.key === 'externalConflict' || state.status?.key === 'externalChange'
            ? undefined
            : state.status,
        },
      }
    }
  }
  const incomingGraph = parseGraph(incomingText)
  if (incomingGraph === null) {
    return { outcome: 'invalid' }
  }
  const currentGraph = fromGraph(
    state.nodes,
    state.edges,
    state.fileName,
    state.documentMeta,
  )
  const matchesSyncedBaseline = !differentWorkspaceFile && (
    (state.syncedText !== '' && incomingText === state.syncedText)
    || (state.baseGraph !== undefined && stableGraphEqual(state.baseGraph, incomingGraph))
  )
  const matchesCurrentCanvas = !differentWorkspaceFile && (
    stableGraphEqual(currentGraph, incomingGraph)
    || (state.workspaceFilePath === undefined
      && state.fileHandle === undefined
      && isUntouchedStarterGraph(currentGraph, state.fileName)
      && isUntouchedStarterGraph(incomingGraph, state.fileName))
  )
  if (matchesSyncedBaseline || matchesCurrentCanvas) {
    const nextDirty = !matchesCurrentCanvas
    const metadataChanged = (sourceInfo?.fileHandle !== undefined && sourceInfo.fileHandle !== state.fileHandle)
      || (sourceInfo?.workspaceFilePath !== undefined && sourceInfo.workspaceFilePath !== state.workspaceFilePath)
      || (sourceInfo?.sha256 !== undefined && sourceInfo.sha256 !== state.lastWriteSha256)
    const baselineChanged = incomingText !== state.syncedText || nextDirty !== state.dirty
    if (!hasPendingExternal && !metadataChanged && !baselineChanged) {
      return { outcome: 'noop' }
    }
    return {
      outcome: 'noop',
      persist: true,
      nextState: {
        ...state,
        ...(sourceInfo?.fileHandle === undefined ? {} : { fileHandle: sourceInfo.fileHandle }),
        ...nextWorkspaceBinding,
        baseGraph: incomingGraph,
        syncedText: incomingText,
        dirty: nextDirty,
        syncGeneration: state.syncGeneration + 1,
        externalText: undefined,
        externalFileName: undefined,
        externalWorkspaceFilePath: undefined,
        externalWorkspaceId: undefined,
        externalSha256: undefined,
        externalFileHandle: undefined,
        conflictDetails: [],
        conflictPreview: undefined,
        status: state.status?.key === 'externalConflict' || state.status?.key === 'externalChange'
          ? undefined
          : state.status,
      },
    }
  }

  const incomingFileName = sourceInfo?.fileName
    ?? (sourceInfo?.workspaceFilePath !== undefined ? basenameOfPath(sourceInfo.workspaceFilePath) : undefined)
    ?? incomingGraph.name

  // Clean canvas (including untouched starter graph): adopt incoming directly.
  if (!state.dirty && !legacyBinding) {
    const keepUndo = state.syncedText !== '' || state.history.length > 0
    const nextHistory = keepUndo
      ? [...state.history, createSnapshot()].slice(-MAX_MEMORY_HISTORY)
      : state.history
    const meta = metaFromGraph(incomingGraph)
    return {
      outcome: 'adopted',
      persist: true,
      bumpEditRevision: true,
      bumpFitRevision: true,
      nextState: {
        ...state,
        nodes: preserveSelectionOnNodes(toNodes(incomingGraph), state.nodes),
        edges: preserveSelectionOnEdges(toEdges(incomingGraph), state.edges),
        fileName: incomingFileName ?? state.fileName,
        graphType: incomingGraph.graphType,
        documentMeta: meta,
        dirty: false,
        history: nextHistory,
        future: [],
        ...(sourceInfo?.fileHandle !== undefined || differentWorkspaceFile ? { fileHandle: sourceInfo?.fileHandle } : {}),
        baseGraph: incomingGraph,
        syncedText: incomingText,
        syncGeneration: state.syncGeneration + 1,
        ...nextWorkspaceBinding,
        externalText: undefined,
        externalFileName: undefined,
        externalWorkspaceFilePath: undefined,
        externalWorkspaceId: undefined,
        externalSha256: undefined,
        externalFileHandle: undefined,
        conflictDetails: [],
        conflictPreview: undefined,
        status: { key: 'autoMerged' },
      },
    }
  }

  const base = state.baseGraph
  // A new workspace file has no disk ancestor. Keep all current local nodes, including edited starter nodes.
  const firstWorkspaceBinding = state.workspaceFilePath === undefined && state.fileHandle === undefined
    && sourceInfo?.workspaceFilePath !== undefined && base !== undefined
    && (stableGraphEqual(base, emptyGraph()) || (base.name === undefined && base.nodes.length === 0 && base.edges.length === 0))
  if (base !== undefined && (!differentWorkspaceFile || firstWorkspaceBinding)) {
    const ancestor = firstWorkspaceBinding ? { format: base.format, version: base.version, nodes: [], edges: [] } : base
    const local = firstWorkspaceBinding
      ? fromGraph(state.nodes, state.edges, undefined, state.documentMeta)
      : currentGraph
    const result = mergeGraphThreeWay(ancestor, local, incomingGraph)
    if (result.ok || sourceInfo?.acceptNonConflicting === true) {
      const preMerge = createSnapshot()
      const nextHistory = [...state.history, preMerge].slice(-MAX_MEMORY_HISTORY)
      const mergedMeta = metaFromGraph(result.merged)
      const stillDirty = !stableGraphEqual(result.merged, incomingGraph)
      const previousIds = new Set(state.nodes.map(node => node.id))
      const bumpFitRevision = result.merged.nodes.some(node => !previousIds.has(node.id))
      return {
        outcome: 'merged',
        persist: true,
        bumpFitRevision,
        nextState: {
          ...state,
          nodes: preserveSelectionOnNodes(toNodes(result.merged), state.nodes),
          edges: preserveSelectionOnEdges(toEdges(result.merged), state.edges),
          fileName: incomingFileName ?? state.fileName,
          graphType: result.merged.graphType,
          documentMeta: mergedMeta,
          dirty: stillDirty,
          history: nextHistory,
          future: [],
          ...(sourceInfo?.fileHandle === undefined ? {} : { fileHandle: sourceInfo.fileHandle }),
          baseGraph: incomingGraph,
          syncedText: incomingText,
          syncGeneration: state.syncGeneration + 1,
          ...nextWorkspaceBinding,
          externalText: undefined,
          externalFileName: undefined,
          externalWorkspaceFilePath: undefined,
          externalWorkspaceId: undefined,
          externalSha256: undefined,
          externalFileHandle: undefined,
          conflictDetails: [],
          conflictPreview: undefined,
          status: { key: result.ok ? 'autoMerged' : 'partiallyMerged' },
        },
      }
    }

    return {
      outcome: 'conflict',
      persist: false,
      nextState: {
        ...state,
        externalText: incomingText,
        externalFileName: incomingFileName,
        externalWorkspaceFilePath: sourceInfo?.workspaceFilePath,
        externalWorkspaceId: sourceInfo?.workspaceId,
        externalSha256: sourceInfo?.sha256,
        externalFileHandle: sourceInfo?.fileHandle,
        conflictDetails: result.conflicts,
        conflictPreview: result.merged,
        status: { key: 'externalConflict' },
      },
    }
  }

  return {
    outcome: 'conflict',
    persist: false,
    nextState: {
      ...state,
      externalText: incomingText,
      externalFileName: incomingFileName,
      externalWorkspaceFilePath: sourceInfo?.workspaceFilePath,
      externalWorkspaceId: sourceInfo?.workspaceId,
      externalSha256: sourceInfo?.sha256,
      externalFileHandle: sourceInfo?.fileHandle,
      conflictDetails: [],
      conflictPreview: undefined,
      status: { key: 'externalChange' },
    },
  }
}

/**
 * Open a linked workspace subgraph through the owning Session's graph Remote while preserving
 * any archived per-file draft via 3-way merge.
 * @param host - Store adapter hooks.
 * @param path - Relative graph file linked by the selected node or region.
 * @param remote - Session workspace graph reader.
 * @param signal - Cancellation signal.
 */
export async function openLinkedWorkspaceGraphFile(
  host: WorkspaceSyncHost,
  path: string,
  remote: Pick<GraphSelectionRemote, 'readGraph'>,
  signal: AbortSignal,
): Promise<void> {
  if (!isSafeRelativeSourcePath(path) || !/\.graph\.json$/iu.test(path)) throw new Error('Invalid workspace subgraph reference')
  signal.throwIfAborted()
  const startingGeneration = host.getState().syncGeneration
  const file = await selectionResult(remote.readGraph(host.sessionId, path, signal))
  signal.throwIfAborted()
  const state = host.getState()
  if (state.syncGeneration !== startingGeneration) return
  const parsed = parseGraph(file.text)
  if (parsed === null) throw new Error('Invalid workspace subgraph file')
  const preferredName = parsed.name?.trim() || basenameOfPath(file.filePath)
  // Persist/clear any unbound dirty draft cleanly instead of 3-way merging it into an explicitly opened workspace file.
  if (state.workspaceId === undefined && state.dirty) {
    host.flush(true)
    if (file.workspaceId !== undefined) {
      const restored = host.restoreWorkspaceFileSnapshot(file.workspaceId, file.filePath, preferredName)
      if (restored !== undefined) {
        const localDraftName = restored.dirty ? restored.documentMeta.name?.trim() : undefined
        const resolvedName = localDraftName !== undefined && localDraftName !== '' ? localDraftName : preferredName
        host.setState({ ...restored, fileName: resolvedName, syncGeneration: startingGeneration + 1 })
        host.bumpDocumentRevisions()
        const outcome = host.receiveExternalGraph(file.text, {
          fileName: resolvedName,
          workspaceFilePath: file.filePath,
          workspaceId: file.workspaceId,
          sha256: file.sha256,
        })
        if (outcome === 'noop') host.emit(true)
        return
      }
    }
    host.loadSynchronizedText(file.text, preferredName, {
      workspaceFilePath: file.filePath,
      ...(file.workspaceId === undefined ? {} : { workspaceId: file.workspaceId }),
      sha256: file.sha256,
      fileHandle: undefined,
    })
    return
  }
  if (file.workspaceId !== undefined && state.workspaceId !== undefined
    && isDifferentWorkspaceTarget(state, file.filePath, file.workspaceId)) {
    host.saveCurrentFileSnapshot()
    host.flush(true)
    const saved = host.restoreWorkspaceFileSnapshot(file.workspaceId, file.filePath, preferredName)
    if (saved === undefined) {
      host.loadSynchronizedText(file.text, preferredName, {
        workspaceFilePath: file.filePath,
        workspaceId: file.workspaceId,
        sha256: file.sha256,
        fileHandle: undefined,
      })
      return
    }
    const localDraftName = saved.dirty ? saved.documentMeta.name?.trim() : undefined
    const resolvedName = localDraftName !== undefined && localDraftName !== '' ? localDraftName : preferredName
    host.setState({ ...saved, fileName: resolvedName, syncGeneration: startingGeneration + 1 })
    host.bumpDocumentRevisions()
    const outcome = host.receiveExternalGraph(file.text, {
      fileName: resolvedName,
      workspaceFilePath: file.filePath,
      workspaceId: file.workspaceId,
      sha256: file.sha256,
    })
    if (outcome === 'noop') host.emit(true)
    return
  }
  if (isDifferentWorkspaceTarget(state, file.filePath, file.workspaceId)) {
    host.bumpDocumentRevisions()
  }
  const result = host.receiveExternalGraph(file.text, {
    fileName: preferredName,
    workspaceFilePath: file.filePath,
    ...(file.workspaceId === undefined ? {} : { workspaceId: file.workspaceId }),
    sha256: file.sha256,
    explicitOpen: true,
  })
  if (result === 'invalid') throw new Error('Invalid workspace subgraph file')
}

/**
 * Re-read the workspace graph from disk and merge/reconcile before retrying an optimistic CAS save.
 * @param host - Store adapter hooks.
 * @param remote - Active workspace graph Remote.
 * @param targetPath - Workspace-relative file path.
 * @param workspaceId - Expected workspace ID.
 * @param signal - Optional cancellation signal.
 * @returns Current disk SHA-256 when safe to write, or `{ conflict: true }`.
 */
export async function reconcileWorkspaceDiskState(
  host: WorkspaceSyncHost,
  remote: GraphSelectionRemote,
  targetPath: string,
  workspaceId: string,
  signal?: AbortSignal,
): Promise<{ readonly conflict: true } | { readonly conflict: false; readonly sha256: string | undefined }> {
  const readGraph = (remote as Partial<GraphSelectionRemote>).readGraph
  if (typeof readGraph !== 'function') {
    return { conflict: false, sha256: undefined }
  }
  const generationAtStart = host.getState().syncGeneration
  let disk: GraphWorkspaceFilePayload
  try {
    disk = await selectionResult(readGraph.call(remote, host.sessionId, targetPath, signal))
  } catch (error: unknown) {
    if (signal?.aborted !== true && isMissingWorkspaceGraphError(error)) {
      return { conflict: false, sha256: undefined }
    }
    throw error
  }
  const current = host.getState()
  if (current.syncGeneration !== generationAtStart) {
    return { conflict: true }
  }
  if (disk.workspaceId !== workspaceId) {
    host.setStatus({ key: 'workspaceRebind' })
    return { conflict: true }
  }
  const parsedDisk = parseGraph(disk.text)
  const matchesBaseWhenUnsynced = current.syncedText === ''
    && current.baseGraph !== undefined
    && parsedDisk !== null
    && stableGraphEqual(current.baseGraph, parsedDisk)
  if (disk.text === current.syncedText || matchesBaseWhenUnsynced) {
    host.setState({
      ...current,
      workspaceFilePath: disk.filePath,
      lastWriteSha256: disk.sha256,
      ...(parsedDisk === null ? {} : { baseGraph: parsedDisk }),
      syncedText: disk.text,
    })
    return { conflict: false, sha256: disk.sha256 }
  }
  const outcome = host.receiveExternalGraph(disk.text, {
    fileName: basenameOfPath(disk.filePath),
    workspaceFilePath: disk.filePath,
    workspaceId,
    sha256: disk.sha256,
  })
  if (outcome === 'conflict') return { conflict: true }
  if (outcome === 'invalid') throw new Error(`Invalid workspace graph file: ${disk.filePath}`)
  return { conflict: false, sha256: disk.sha256 }
}

/**
 * Persist the current canvas to its bound workspace `.graph.json` file (or `options.filePath`) via Host
 * `avenloGraph.writeGraph`, reconciling via `readGraph` if the expected CAS hash is missing or stale.
 * @param host - Store adapter hooks.
 * @param options - Optional explicit `remote`, target `filePath`, and `AbortSignal`.
 * @returns Outcome classifying whether the write succeeded, stopped for conflict resolution, or was unavailable.
 */
export async function saveSessionToWorkspace(
  host: WorkspaceSyncHost,
  options?: SaveToWorkspaceOptions,
): Promise<SaveToWorkspaceOutcome> {
  const state = host.getState()
  const remote = options?.remote ?? host.getActiveRemote()
  const targetPath = options?.filePath ?? state.workspaceFilePath
  const writeGraph = (remote as Partial<GraphSelectionRemote> | undefined)?.writeGraph
  if (remote === undefined || typeof writeGraph !== 'function' || targetPath === undefined || targetPath.trim() === '') {
    return { status: 'unavailable' }
  }
  if (state.externalText !== undefined) {
    host.setStatus({ key: state.conflictDetails.length > 0 ? 'externalConflict' : 'externalChange' })
    return { status: 'conflict' }
  }

  const readGraph = (remote as Partial<GraphSelectionRemote>).readGraph
  const sameBoundPath = targetPath === state.workspaceFilePath
  const workspaceId = sameBoundPath ? state.workspaceId : undefined
  if (sameBoundPath && workspaceId === undefined) {
    host.setStatus({ key: 'workspaceRebind' })
    return { status: 'conflict' }
  }
  let expectedHash = sameBoundPath ? state.lastWriteSha256 : undefined
  let probed = false

  try {
    if (expectedHash === undefined && workspaceId !== undefined && typeof readGraph === 'function') {
      probed = true
      const reconciled = await reconcileWorkspaceDiskState(host, remote, targetPath, workspaceId, options?.signal)
      if (reconciled.conflict) return { status: 'conflict' }
      expectedHash = reconciled.sha256
    }

    const writeOnce = async (hash: string | undefined) => {
      const latest = host.getState()
      const gen = latest.syncGeneration
      const nodes = latest.nodes
      const edges = latest.edges
      const fileName = latest.fileName
      const meta = latest.documentMeta
      const text = JSON.stringify(fromGraph(nodes, edges, fileName, meta), null, 2)
      const payload = await selectionResult(writeGraph.call(remote, host.sessionId, targetPath, text, hash, workspaceId, options?.signal))
      return { payload, gen, nodes, edges, fileName, meta }
    }

    let written: Awaited<ReturnType<typeof writeOnce>>
    try {
      written = await writeOnce(expectedHash)
    } catch (error: unknown) {
      if (
        !probed
        && options?.signal?.aborted !== true
        && isHashMismatchError(error)
        && workspaceId !== undefined
        && typeof readGraph === 'function'
      ) {
        const reconciled = await reconcileWorkspaceDiskState(host, remote, targetPath, workspaceId, options?.signal)
        if (reconciled.conflict) return { status: 'conflict' }
        written = await writeOnce(reconciled.sha256)
      } else {
        throw error
      }
    }

    const { payload, gen, nodes, edges, fileName, meta } = written
    host.commitSavedSnapshot(
      payload,
      { syncGeneration: gen, nodes, edges, fileName, documentMeta: meta },
      options?.filePath !== undefined,
    )
    return { status: 'saved', payload }
  } catch (error: unknown) {
    if (!sameBoundPath && error instanceof Error && error.message.includes('目标文件已存在')) {
      host.setStatus({ key: 'workspaceTargetExists' })
      return { status: 'conflict' }
    }
    if (!(error instanceof DOMException && error.name === 'AbortError') && options?.signal?.aborted !== true) {
      const changedWorkspace = error instanceof Error && error.message.includes('工作目录')
      host.setStatus({ key: changedWorkspace ? 'workspaceRebind' : 'saveFailed' })
    }
    throw error
  }
}

/**
 * Update an archived non-active workspace graph snapshot in memory and `localStorage` without
 * disturbing the currently visible canvas.
 * @param host - Store adapter hooks.
 * @param workspaceId - Owning workspace ID.
 * @param filePath - Workspace-relative `.graph.json` path.
 * @param text - Updated raw graph JSON text.
 * @param sha256 - Committed SHA-256 content hash.
 */
export function persistBackgroundWorkspaceFile(
  host: WorkspaceSyncHost,
  workspaceId: string,
  filePath: string,
  text: string,
  sha256: string,
): void {
  const incomingGraph = parseGraph(text)
  if (incomingGraph === null) return
  const displayName = incomingGraph.name?.trim() || basenameOfPath(filePath)
  const bgKey = fileStorageKeyOf(host.storageKey, workspaceId, filePath)
  const cached = host.getFileSnapshot(bgKey)
  const existingGraph = readStoredGraph(bgKey)
  const existingMeta = readStoredMeta(`${bgKey}:meta`)
  if ((cached?.dirty === true && cached.baseGraph !== undefined)
    || (existingGraph !== undefined && existingMeta?.dirty === true)) {
    const base = cached?.baseGraph ?? existingMeta?.baseGraph
    const localGraph = cached !== undefined
      ? fromGraph(cached.nodes, cached.edges, cached.fileName, cached.documentMeta)
      : existingGraph
    if (base !== undefined && localGraph !== undefined) {
      const merged = mergeGraphThreeWay(base, localGraph, incomingGraph)
      if (merged.ok) {
        const baseSnapshot = cached ?? hydrateGraphSessionState(displayName, bgKey, host.storageKey).state
        const mergedName = merged.merged.name?.trim() || baseSnapshot.fileName
        const nextSnapshot: GraphSessionState = {
          ...baseSnapshot,
          nodes: toNodes(merged.merged),
          edges: toEdges(merged.merged),
          fileName: mergedName,
          graphType: merged.merged.graphType,
          documentMeta: metaFromGraph(merged.merged),
          dirty: !stableGraphEqual(merged.merged, incomingGraph),
          baseGraph: incomingGraph,
          syncedText: text,
          workspaceFilePath: filePath,
          workspaceId,
          lastWriteSha256: sha256,
        }
        if (cached !== undefined) {
          host.setFileSnapshot(bgKey, nextSnapshot)
        }
        host.persistDraft(nextSnapshot, bgKey)
      }
    }
    return
  }
  const baseSnapshot = cached ?? hydrateGraphSessionState(displayName, bgKey, host.storageKey).state
  const nextSnapshot: GraphSessionState = {
    ...baseSnapshot,
    nodes: toNodes(incomingGraph),
    edges: toEdges(incomingGraph),
    fileName: displayName,
    graphType: incomingGraph.graphType,
    documentMeta: metaFromGraph(incomingGraph),
    dirty: false,
    history: cached?.history ?? existingMeta?.history ?? [],
    future: [],
    baseGraph: incomingGraph,
    syncedText: text,
    workspaceFilePath: filePath,
    workspaceId,
    lastWriteSha256: sha256,
  }
  if (cached !== undefined) {
    host.setFileSnapshot(bgKey, nextSnapshot)
  }
  host.persistDraft(nextSnapshot, bgKey)
}

/**
 * Reconcile a Host `watchWrites` notification against the active or background workspace graph.
 * @param host - Store adapter hooks.
 * @param remote - Active workspace graph Remote.
 * @param event - Incoming Host write event.
 * @param signal - Stream cancellation signal.
 */
export async function applyHostWriteToSession(
  host: WorkspaceSyncHost,
  remote: GraphSelectionRemote,
  event: GraphFileWriteEvent,
  signal: AbortSignal,
): Promise<void> {
  const { filePath, sha256, updatedAt, workspaceId, openInCanvas } = event
  const cursor = writeCursorOf(event)
  const currentCursor = host.getWriteCursor()
  if (cursor !== undefined && currentCursor?.streamId === cursor.streamId && currentCursor.sequence >= cursor.sequence) return
  const key = cursor === undefined ? JSON.stringify([workspaceId, filePath, sha256, updatedAt]) : JSON.stringify(cursor)
  if (host.hasAcceptedWrite(key)) return

  const initialState = host.getState()
  const targetsDifferentBoundFile = (
    (initialState.workspaceFilePath !== undefined && filePath !== initialState.workspaceFilePath)
    || (initialState.workspaceFilePath === undefined && initialState.fileHandle !== undefined)
    || (initialState.workspaceFilePath === undefined && initialState.fileHandle === undefined && openInCanvas === false)
  )

  // Never pass an unrelated file write into receiveExternalGraph or hijack the user's active canvas!
  if (targetsDifferentBoundFile && openInCanvas !== true) {
    if (
      workspaceId !== undefined
      && (host.getFileSnapshot(fileStorageKeyOf(host.storageKey, workspaceId, filePath))?.dirty === true
        || readStoredMeta(`${fileStorageKeyOf(host.storageKey, workspaceId, filePath)}:meta`)?.dirty === true)
    ) {
      // Leave dirty archived draft intact so openLinkedWorkspaceGraph runs 3-way merge when next opened.
      host.rememberWrite(key, cursor)
      return
    }
    let bgRetries = 0
    const isAborted = (): boolean => signal.aborted
    while (!isAborted()) {
      let payload: GraphWorkspaceFilePayload
      try {
        payload = await selectionResult(remote.readGraph(host.sessionId, filePath, signal))
      } catch {
        const delay = WRITE_READ_RETRY_MS[bgRetries++]
        if (delay === undefined || !await waitForRetry(delay, signal)) return
        continue
      }
      if (isAborted()) return
      if (payload.filePath !== filePath || payload.sha256 !== sha256 || workspaceId !== payload.workspaceId) return
      host.rememberWrite(key, cursor)
      if (workspaceId !== undefined) {
        persistBackgroundWorkspaceFile(host, workspaceId, filePath, payload.text, sha256)
      }
      return
    }
    return
  }

  let retries = 0
  const generation = initialState.syncGeneration
  const cancelled = (): boolean => signal.aborted
  while (!cancelled() && generation === host.getState().syncGeneration) {
    const latest = host.getState()
    const {
      externalText, externalWorkspaceFilePath, externalWorkspaceId, externalSha256,
      workspaceFilePath, lastWriteSha256,
    } = latest
    if ((externalWorkspaceFilePath === filePath && externalWorkspaceId === workspaceId && externalSha256 === sha256)
      || ((externalText === undefined || externalWorkspaceFilePath !== filePath)
        && workspaceFilePath === filePath && latest.workspaceId === workspaceId && lastWriteSha256 === sha256)) {
      host.rememberWrite(key, cursor)
      return
    }
    let payload: GraphWorkspaceFilePayload
    try { payload = await selectionResult(remote.readGraph(host.sessionId, filePath, signal)) }
    catch {
      const delay = WRITE_READ_RETRY_MS[retries++]
      if (delay === undefined || !await waitForRetry(delay, signal)) return
      continue
    }
    if (cancelled()) return
    // The file may have changed again, or a user may have switched the canvas while this read was in flight.
    if (generation !== host.getState().syncGeneration || payload.filePath !== filePath || payload.sha256 !== sha256) return
    if (workspaceId !== payload.workspaceId) return
    host.rememberWrite(key, cursor)

    if (targetsDifferentBoundFile && openInCanvas === true) {
      const parsedIncoming = parseGraph(payload.text)
      if (parsedIncoming === null) return
      const liveViewport = host.getLiveViewport()
      if (liveViewport !== undefined) {
        host.rememberWorkspaceViewport(liveViewport)
      }
      host.saveCurrentFileSnapshot()
      host.flush(true)
      const displayName = parsedIncoming.name?.trim() || basenameOfPath(filePath)
      if (workspaceId !== undefined) {
        const saved = host.restoreWorkspaceFileSnapshot(workspaceId, filePath, displayName)
        if (saved !== undefined) {
          const localDraftName = saved.dirty ? saved.documentMeta.name?.trim() : undefined
          const resolvedName = localDraftName !== undefined && localDraftName !== '' ? localDraftName : displayName
          host.setState({ ...saved, fileName: resolvedName, syncGeneration: host.getState().syncGeneration + 1 })
          host.bumpDocumentRevisions()
          const switchedOutcome = host.receiveExternalGraph(payload.text, {
            fileName: resolvedName,
            workspaceFilePath: filePath,
            workspaceId,
            sha256,
          })
          if (switchedOutcome === 'noop') host.emit(true)
        } else {
          host.loadSynchronizedText(payload.text, displayName, {
            workspaceFilePath: filePath,
            workspaceId,
            sha256,
            fileHandle: undefined,
          })
        }
      } else {
        host.loadSynchronizedText(payload.text, displayName, {
          workspaceFilePath: filePath,
          sha256,
          fileHandle: undefined,
        })
      }
      host.notifyWriteConsumers(remote, event, cancelled)
      return
    }

    const outcome = host.receiveExternalGraph(payload.text, {
      fileName: basenameOfPath(filePath),
      workspaceFilePath: filePath,
      sha256,
      ...(workspaceId === undefined ? {} : { workspaceId }),
    })
    if (outcome === 'adopted' || outcome === 'merged' || outcome === 'conflict') {
      host.notifyWriteConsumers(remote, event, cancelled)
    }
    return
  }
}
