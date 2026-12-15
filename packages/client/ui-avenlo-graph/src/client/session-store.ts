/** Per-Session external store shared by `GraphTab` and `GraphPanel` with debounced persistence and 3-way merge. */
import type {
  GraphFileWriteEvent,
  GraphRenamePayload,
  GraphSelectionState,
  GraphWorkspaceFilePayload,
} from '@deepseek-ai/dsh-avenlo-graph/types'
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import {
  fromGraph, parseGraph, toEdges, toNodes,
  type AnyGraphNode, type GraphDocumentMeta, type GraphEdge, type GraphFile, type GraphType,
} from './graph.ts'
import { stableGraphEqual } from './merge.ts'
import { friendlyGraphTitle } from './graph-tab-helpers.ts'
import { buildSelectionState, selectionStateKey } from './selection-state.ts'
import { selectionResult, waitForRetry, type GraphSelectionRemote } from './selection-remote.ts'
import {
  basenameOfPath,
  cloneHistoryEntry,
  fileStorageKeyOf,
  GRAPH_PERSIST_DEBOUNCE_MS,
  GRAPH_STORAGE_PREFIX,
  hydrateGraphSessionState,
  isUntouchedStarterGraph,
  listStoredWorkspaceGraphPaths,
  MAX_MEMORY_HISTORY,
  MAX_PERSISTED_HISTORY,
  metaFromGraph,
  migrateWorkspaceRenameStorage,
  NO_WORKSPACE_FILE,
  peekStoredWorkspaceGraphMeta,
  persistGraphDraft,
  readStoredWorkspaceViewport,
  sameHistorySnapshot,
  sameSelectedIds,
  sameSelectionGraph,
  WRITE_REPLAY_LIMIT,
  WRITE_WATCH_RETRY_MS,
  writeStoredWorkspaceViewport,
  type GraphHistoryBinding,
  type GraphHistoryEntry,
  type GraphSessionState,
  type GraphStatusNotice,
  type PickedFileHandle,
  type SaveToWorkspaceOptions,
  type SaveToWorkspaceOutcome,
  type WritableFile,
  type WriteCursor,
} from './session-store-helpers.ts'
import {
  applyHostWriteToSession,
  computeExternalGraphTransition,
  isDifferentWorkspaceTarget,
  openLinkedWorkspaceGraphFile,
  saveSessionToWorkspace,
  type ExternalGraphOutcome,
  type ExternalGraphSourceInfo,
  type WorkspaceSyncHost,
} from './session-store-workspace.ts'

export {
  GRAPH_PERSIST_DEBOUNCE_MS,
  GRAPH_STORAGE_PREFIX,
  MAX_MEMORY_HISTORY,
  MAX_PERSISTED_HISTORY,
}
export type {
  GraphHistoryEntry,
  GraphSessionState,
  GraphStatusNotice,
  PickedFileHandle,
  SaveToWorkspaceOptions,
  SaveToWorkspaceOutcome,
  WritableFile,
}

/**
 * Shared external store owning one Session's graph workbench state, undo/redo stacks,
 * debounced `localStorage` persistence, file handle polling, and Host write merging.
 */
export class GraphSessionStore {
  private state: GraphSessionState
  private readonly listeners = new Set<() => void>()
  private readonly storageKey: string
  private readonly metaKey: string
  private persistTimer: ReturnType<typeof setTimeout> | undefined
  private pendingPersist = false
  private hasFlushedToStorage = false
  private beforeUnloadBound: (() => void) | undefined
  private surfaceCount = 0
  private pollTimer: ReturnType<typeof setInterval> | undefined
  private selectionAbort: AbortController | undefined
  private selectionRetrying: AbortController | undefined
  private readonly pendingSelectionEchoes = new Set<string>()
  private selectionKey: string | undefined
  private unconfirmedSelection: GraphSelectionState | undefined
  private selectionReady = false
  private writeWatchAbort: AbortController | undefined
  private writeRetrying: AbortController | undefined
  private activeRemote: GraphSelectionRemote | undefined
  private readonly writeConsumers = new Set<{ remote: GraphSelectionRemote; onWrite?: (event?: GraphFileWriteEvent) => void }>()
  private readonly acceptedWrites = new Set<string>()
  private readonly fileSnapshots = new Map<string, GraphSessionState>()
  private writeCursor: WriteCursor | undefined
  private viewportReader: (() => { x: number; y: number; zoom: number } | undefined) | undefined
  private readonly workspaceSyncHost: WorkspaceSyncHost
  /** Monotonic revision bumped when the canvas should fit newly loaded/templated content. */
  fitRevision = 0
  private documentEpoch = 0
  private editRevision = 0

  /**
   * Capture current document and edit revisions before starting an async local file write.
   * @returns Guard snapshot containing `documentEpoch` and `editRevision`.
   */
  getSaveGuard(): { readonly documentEpoch: number; readonly editRevision: number } {
    return { documentEpoch: this.documentEpoch, editRevision: this.editRevision }
  }

  /**
   * @param sessionId - Owning Session ID.
   * @param fallbackFileName - Localized default document name when untitled.
   */
  constructor(
    readonly sessionId: string,
    fallbackFileName: string,
  ) {
    this.storageKey = `${GRAPH_STORAGE_PREFIX}:${sessionId}`
    this.metaKey = `${this.storageKey}:meta`
    this.state = this.hydrate(fallbackFileName)
    this.workspaceSyncHost = {
      sessionId: this.sessionId,
      storageKey: this.storageKey,
      getState: () => this.state,
      setState: (next) => { this.state = next },
      emit: (persist = true) => { this.emit(persist) },
      flush: (force = false) => { this.flush(force) },
      setStatus: (status) => { this.setStatus(status) },
      saveCurrentFileSnapshot: () => { this.saveCurrentFileSnapshot() },
      restoreWorkspaceFileSnapshot: (workspaceId, filePath, fallbackName) =>
        this.restoreWorkspaceFileSnapshot(workspaceId, filePath, fallbackName),
      loadSynchronizedText: (text, name, options) => this.loadSynchronizedText(text, name, options),
      receiveExternalGraph: (incomingText, sourceInfo) => this.receiveExternalGraph(incomingText, sourceInfo),
      commitSavedSnapshot: (payload, expected, allowRebind = false) =>
        this.commitSavedSnapshot(payload, expected, allowRebind),
      bumpDocumentRevisions: () => {
        this.documentEpoch += 1
        this.editRevision += 1
        this.fitRevision += 1
      },
      getActiveRemote: () => this.activeRemote,
      getLiveViewport: () => this.viewportReader?.(),
      rememberWorkspaceViewport: (viewport) => { this.rememberWorkspaceViewport(viewport) },
      getFileSnapshot: key => this.fileSnapshots.get(key),
      setFileSnapshot: (key, snapshot) => { this.fileSnapshots.set(key, snapshot) },
      persistDraft: (state, key) => { this.persistDraft(state, key) },
      getWriteCursor: () => this.writeCursor,
      hasAcceptedWrite: key => this.acceptedWrites.has(key),
      rememberWrite: (key, cursor) => { this.rememberWrite(key, cursor) },
      notifyWriteConsumers: (remote, event, cancelled) => {
        for (const consumer of this.writeConsumers) {
          if (consumer.remote === remote && !cancelled()) consumer.onWrite?.(event)
        }
      },
    }
  }

  private hydrate(fallbackFileName: string, key = this.storageKey): GraphSessionState {
    const hydrated = hydrateGraphSessionState(fallbackFileName, key, this.storageKey)
    if (key === this.storageKey) {
      this.writeCursor = hydrated.writeCursor
      this.hasFlushedToStorage = hydrated.hasFlushedToStorage
    }
    return hydrated.state
  }

  private fileStorageKey(workspaceId: string, path: string): string {
    return fileStorageKeyOf(this.storageKey, workspaceId, path)
  }

  private saveCurrentFileSnapshot(): void {
    const { workspaceId, workspaceFilePath } = this.state
    if (workspaceId === undefined || workspaceFilePath === undefined) return
    this.fileSnapshots.set(this.fileStorageKey(workspaceId, workspaceFilePath), this.state)
  }

  private restoreWorkspaceFileSnapshot(
    workspaceId: string,
    filePath: string,
    fallbackName: string,
  ): GraphSessionState | undefined {
    const key = this.fileStorageKey(workspaceId, filePath)
    const cached = this.fileSnapshots.get(key)
    if (cached !== undefined && cached.workspaceFilePath === filePath && cached.workspaceId === workspaceId) {
      return cached
    }
    const saved = this.hydrate(fallbackName, key)
    if (saved.workspaceFilePath === filePath && saved.workspaceId === workspaceId) {
      return saved
    }
    return undefined
  }

  /** List open drafts for the visible workspace without exposing another workspace's files.
   * @returns Sorted safe relative graph file paths for the active workspace.
   */
  workspaceGraphPaths(): string[] {
    return listStoredWorkspaceGraphPaths(this.storageKey, this.state.workspaceId, this.state.workspaceFilePath)
  }

  /** Recover the last manually positioned viewport of the active workspace file.
   * @returns Saved viewport coordinates and zoom factor, or `undefined` when unavailable.
   */
  workspaceViewport(): { x: number; y: number; zoom: number } | undefined {
    return readStoredWorkspaceViewport(this.storageKey, this.state.workspaceId, this.state.workspaceFilePath)
  }

  /** Store a changed viewport independently of the diagram contents and undo history.
   * @param viewport - Current pan and zoom after a user gesture.
   */
  rememberWorkspaceViewport(viewport: { x: number; y: number; zoom: number }): void {
    writeStoredWorkspaceViewport(this.storageKey, this.state.workspaceId, this.state.workspaceFilePath, viewport)
  }

  /**
   * Bind a live viewport reader from the mounted React Flow surface so Host-driven subgraph transitions
   * can save the current viewport before switching `workspaceFilePath`.
   * @param reader - Callback returning the current React Flow viewport, if initialized.
   * @returns Disposer clearing the bound reader.
   */
  bindViewportReader(reader: () => { x: number; y: number; zoom: number } | undefined): () => void {
    this.viewportReader = reader
    return () => {
      if (this.viewportReader === reader) {
        this.viewportReader = undefined
      }
    }
  }

  /**
   * Read cached metadata (`name`, `parentGraph`, `parentNodeId`) for another workspace graph from local storage.
   * @param path - Workspace-relative `.graph.json` path.
   * @returns Cached metadata when available in the active workspace's local storage.
   */
  peekWorkspaceGraphMeta(path: string): {
    readonly name?: string
    readonly parentGraph?: string
    readonly parentNodeId?: string
  } | undefined {
    return peekStoredWorkspaceGraphMeta(this.storageKey, this.state, path)
  }

  /**
   * Re-check storage when re-mounting from zero surfaces after `localStorage.clear()`.
   * @param fallbackFileName - Localized default document name.
   */
  rehydrateIfCleared(fallbackFileName: string): void {
    if (this.surfaceCount > 0 || this.writeConsumers.size > 0 || !this.hasFlushedToStorage) return
    try {
      if (localStorage.getItem(this.storageKey) === null && localStorage.getItem(this.metaKey) === null) {
        this.fileSnapshots.clear()
        this.state = this.hydrate(fallbackFileName)
        this.acceptedWrites.clear()
      }
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  }

  /**
   * Read the current immutable session graph snapshot.
   * @returns Current {@link GraphSessionState}.
   */
  readonly getState = (): GraphSessionState => this.state

  /**
   * Whether any React subscriber, canvas surface, or Host write watcher is actively attached.
   * @returns `true` while at least one consumer holds a live subscription on this store.
   */
  hasActiveSubscribers(): boolean {
    return this.listeners.size > 0 || this.surfaceCount > 0 || this.writeConsumers.size > 0
  }

  /**
   * Subscribe to store updates (`useSyncExternalStore` compatible).
   * @param listener - Callback invoked after state transitions.
   * @returns Unsubscribe disposer.
   */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
      if (!this.hasActiveSubscribers()) {
        evictIdleSessionStores()
      }
    }
  }

  private emit(persist = true): void {
    this.publishSelection()
    if (persist) {
      this.schedulePersist()
    }
    for (const listener of this.listeners) {
      listener()
    }
  }

  /**
   * Whether any node on the canvas is currently mid-drag.
   * @returns Whether any node is being actively dragged.
   */
  isDragging(): boolean {
    return this.state.nodes.some(node => node.dragging === true)
  }

  private installBeforeUnload(): void {
    if (this.beforeUnloadBound !== undefined || typeof window === 'undefined') return
    this.beforeUnloadBound = () => {
      this.flush(true)
    }
    window.addEventListener('beforeunload', this.beforeUnloadBound)
  }

  private removeBeforeUnload(): void {
    if (this.beforeUnloadBound === undefined || typeof window === 'undefined') return
    window.removeEventListener('beforeunload', this.beforeUnloadBound)
    this.beforeUnloadBound = undefined
  }

  private schedulePersist(): void {
    this.pendingPersist = true
    this.installBeforeUnload()
    if (this.persistTimer !== undefined) {
      clearTimeout(this.persistTimer)
      this.persistTimer = undefined
    }
    // Never serialize or write localStorage while a node drag is in flight.
    if (this.isDragging()) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined
      this.flush(false)
    }, GRAPH_PERSIST_DEBOUNCE_MS)
  }

  /**
   * Flush any pending graph and bounded `:meta` state to `localStorage` immediately.
   * @param force - When `true` (e.g. `beforeunload`), flushes even if a node still has `dragging: true`.
   */
  flush(force = false): void {
    if (!this.pendingPersist) return
    if (!force && this.isDragging()) return
    if (this.persistTimer !== undefined) {
      clearTimeout(this.persistTimer)
      this.persistTimer = undefined
    }
    this.pendingPersist = false
    this.removeBeforeUnload()
    try {
      this.persistDraft(this.state, this.storageKey)
      const { workspaceFilePath, workspaceId } = this.state
      if (workspaceFilePath !== undefined && workspaceId !== undefined) {
        this.persistDraft(this.state, this.fileStorageKey(workspaceId, workspaceFilePath))
      }
      this.hasFlushedToStorage = true
    } catch {
      // Storage may be disabled or full; in-memory editing continues unaffected.
    }
  }

  private persistDraft(state: GraphSessionState, key: string): void {
    persistGraphDraft(state, key, this.storageKey, this.writeCursor)
  }

  /**
   * Commit material to the canvas that initiated the read or upload.
   * @param node - Material to append.
   * @param target - Graph identity captured before the asynchronous operation.
   * @returns Whether the original canvas still accepted the material.
   */
  addMaterial(node: AnyGraphNode, target: Pick<GraphSessionState, 'workspaceId' | 'workspaceFilePath' | 'syncGeneration'> = this.state): boolean {
    const { workspaceFilePath, workspaceId } = target
    if (workspaceFilePath === this.state.workspaceFilePath && workspaceId === this.state.workspaceId
      && (workspaceFilePath !== undefined || target.syncGeneration === this.state.syncGeneration)) {
      this.pushHistory()
      this.setNodes(nodes => [...nodes, node], { markDirty: true })
      return true
    }
    if (workspaceFilePath === undefined || workspaceId === undefined) return false
    const key = this.fileStorageKey(workspaceId, workspaceFilePath)
    const cached = this.fileSnapshots.get(key)
    const draft = cached !== undefined && cached.workspaceFilePath === workspaceFilePath && cached.workspaceId === workspaceId
      ? cached
      : this.hydrate(basenameOfPath(workspaceFilePath), key)
    if (draft.workspaceFilePath !== workspaceFilePath || draft.workspaceId !== workspaceId) return false
    const entry = { nodes: draft.nodes, edges: draft.edges, meta: draft.documentMeta }
    const nextHistory = [...draft.history, entry].slice(-MAX_MEMORY_HISTORY)
    const nextDraft: GraphSessionState = {
      ...draft,
      nodes: [...draft.nodes, node],
      history: nextHistory,
      future: [],
      dirty: true,
    }
    if (cached !== undefined) {
      this.fileSnapshots.set(key, nextDraft)
    }
    this.persistDraft(nextDraft, key)
    return true
  }

  /**
   * Snapshot current nodes, edges, and document metadata.
   * @returns Cloned {@link GraphHistoryEntry}.
   */
  snapshot(): GraphHistoryEntry {
    const { nodes, edges, documentMeta, fileName, fileHandle,
      workspaceFilePath, workspaceId, lastWriteSha256, baseGraph, syncedText } = this.state
    return {
      ...cloneHistoryEntry(nodes, edges, documentMeta),
      binding: { fileName, fileHandle, workspaceFilePath, workspaceId, lastWriteSha256, baseGraph, syncedText },
    }
  }

  private historyBinding(entry: GraphHistoryEntry): GraphHistoryBinding & Pick<GraphSessionState, 'syncGeneration'> {
    const binding = entry.binding
    const { fileName, workspaceFilePath, workspaceId, lastWriteSha256, baseGraph, syncedText, fileHandle, syncGeneration } = this.state
    if (binding !== undefined && (binding.workspaceFilePath !== workspaceFilePath || binding.workspaceId !== workspaceId
      || binding.fileHandle !== fileHandle)) {
      return { ...binding, syncGeneration: syncGeneration + 1 }
    }
    return {
      fileName: binding?.fileName ?? fileName, workspaceFilePath, workspaceId, lastWriteSha256,
      baseGraph, syncedText, fileHandle, syncGeneration,
    }
  }

  /** Record current state onto the undo stack (capped at 50) and clear redo stack. */
  pushHistory(): void {
    const entry = this.snapshot()
    const previous = this.state.history[this.state.history.length - 1]
    if (previous !== undefined && sameHistorySnapshot(previous, entry)) return
    const nextHistory = [...this.state.history, entry]
    if (nextHistory.length > MAX_MEMORY_HISTORY) nextHistory.shift()
    this.state = {
      ...this.state,
      history: nextHistory,
      future: [],
    }
    this.emit(true)
  }

  /** Undo the latest change and push the replaced state onto `future`. */
  undo(): void {
    const current = this.snapshot()
    const nextHistory = [...this.state.history]
    let previous = nextHistory.pop()
    while (previous !== undefined && sameHistorySnapshot(previous, current)) {
      previous = nextHistory.pop()
    }
    if (previous === undefined) {
      if (nextHistory.length !== this.state.history.length) {
        this.state = { ...this.state, history: nextHistory }
        this.emit(true)
      }
      return
    }
    const binding = this.historyBinding(previous)
    const restoredFile = fromGraph(previous.nodes, previous.edges, binding.fileName, previous.meta)
    const cleanStarter = binding.baseGraph !== undefined
      && binding.workspaceFilePath === undefined
      && binding.fileHandle === undefined
      && isUntouchedStarterGraph(restoredFile, binding.fileName)
      && isUntouchedStarterGraph(binding.baseGraph, binding.fileName)
    const cleanAgainstBase = cleanStarter || (binding.baseGraph !== undefined
      && (binding.syncedText !== '' || binding.workspaceFilePath !== undefined)
      && stableGraphEqual(restoredFile, binding.baseGraph))
    this.editRevision += 1
    this.state = {
      ...this.state,
      ...binding,
      nodes: previous.nodes,
      edges: previous.edges,
      graphType: previous.meta.graphType,
      documentMeta: previous.meta,
      history: nextHistory,
      future: [...this.state.future, current],
      dirty: !cleanAgainstBase,
    }
    this.emit(true)
  }

  /** Redo the most recently undone change. */
  redo(): void {
    const current = this.snapshot()
    const nextFuture = [...this.state.future]
    let next = nextFuture.pop()
    while (next !== undefined && sameHistorySnapshot(next, current)) {
      next = nextFuture.pop()
    }
    if (next === undefined) {
      if (nextFuture.length !== this.state.future.length) {
        this.state = { ...this.state, future: nextFuture }
        this.emit(true)
      }
      return
    }
    const binding = this.historyBinding(next)
    const restoredFile = fromGraph(next.nodes, next.edges, binding.fileName, next.meta)
    const cleanStarter = binding.baseGraph !== undefined
      && binding.workspaceFilePath === undefined
      && binding.fileHandle === undefined
      && isUntouchedStarterGraph(restoredFile, binding.fileName)
      && isUntouchedStarterGraph(binding.baseGraph, binding.fileName)
    const cleanAgainstBase = cleanStarter || (binding.baseGraph !== undefined
      && (binding.syncedText !== '' || binding.workspaceFilePath !== undefined)
      && stableGraphEqual(restoredFile, binding.baseGraph))
    this.editRevision += 1
    this.state = {
      ...this.state,
      ...binding,
      nodes: next.nodes,
      edges: next.edges,
      graphType: next.meta.graphType,
      documentMeta: next.meta,
      history: [...this.state.history, current],
      future: nextFuture,
      dirty: !cleanAgainstBase,
    }
    this.emit(true)
  }

  /**
   * Update `nodes` via value or updater function; schedules persistence once dragging finishes.
   * @param updater - Next nodes array or functional updater.
   * @param options - Optional `markDirty` flag and `persist` control.
   */
  setNodes(
    updater: AnyGraphNode[] | ((current: AnyGraphNode[]) => AnyGraphNode[]),
    options?: { markDirty?: boolean; persist?: boolean },
  ): void {
    const prevNodes = this.state.nodes
    const nextNodes = typeof updater === 'function' ? updater(prevNodes) : updater
    const nextDirty = options?.markDirty === true ? true : this.state.dirty
    if (nextNodes === prevNodes && nextDirty === this.state.dirty) return
    if (options?.markDirty === true) this.editRevision += 1
    this.state = {
      ...this.state,
      nodes: nextNodes,
      dirty: nextDirty,
    }
    if (!sameSelectedIds(prevNodes, nextNodes)) {
      this.unconfirmedSelection = this.selectionState()
    }
    this.emit(options?.persist ?? true)
  }

  /**
   * Update `edges` via value or updater function.
   * @param updater - Next edges array or functional updater.
   * @param options - Optional `markDirty` flag and `persist` control.
   */
  setEdges(
    updater: GraphEdge[] | ((current: GraphEdge[]) => GraphEdge[]),
    options?: { markDirty?: boolean; persist?: boolean },
  ): void {
    const prevEdges = this.state.edges
    const nextEdges = typeof updater === 'function' ? updater(prevEdges) : updater
    const nextDirty = options?.markDirty === true ? true : this.state.dirty
    if (nextEdges === prevEdges && nextDirty === this.state.dirty) return
    if (options?.markDirty === true) this.editRevision += 1
    this.state = {
      ...this.state,
      edges: nextEdges,
      dirty: nextDirty,
    }
    if (!sameSelectedIds(prevEdges, nextEdges)) {
      this.unconfirmedSelection = this.selectionState()
    }
    this.emit(options?.persist ?? true)
  }

  /** Mark the current graph document as having unsaved edits. */
  markDirty(): void {
    this.editRevision += 1
    if (this.state.dirty) return
    this.state = { ...this.state, dirty: true }
    this.emit(true)
  }

  /**
   * Set the status bar notice without modifying graph data.
   * @param status - Locale-keyed status notice, or `undefined` to clear.
   */
  setStatus(status: GraphStatusNotice | undefined): void {
    this.state = { ...this.state, status }
    this.emit(false)
  }

  /**
   * Update top-level `graphType` metadata.
   * @param graphType - New graph category or `undefined`.
   */
  setGraphType(graphType: GraphType | undefined): void {
    if (this.state.graphType === graphType) return
    this.pushHistory()
    const nextMeta: GraphDocumentMeta = {
      ...(this.state.documentMeta.name === undefined ? {} : { name: this.state.documentMeta.name }),
      ...(graphType === undefined ? {} : { graphType }),
      ...(this.state.documentMeta.parentGraph === undefined ? {} : { parentGraph: this.state.documentMeta.parentGraph }),
      ...(this.state.documentMeta.parentNodeId === undefined ? {} : { parentNodeId: this.state.documentMeta.parentNodeId }),
      ...(this.state.documentMeta.extra === undefined ? {} : { extra: this.state.documentMeta.extra }),
    }
    this.state = {
      ...this.state,
      graphType,
      documentMeta: nextMeta,
      dirty: true,
    }
    this.emit(true)
  }

  /**
   * Replace the session canvas from a template or clipboard graph while preserving undo history.
   * @param graph - Parsed graph document.
   * @param fallbackName - Localized fallback name when `graph.name` is absent.
   * @param status - Optional status notice after replacement.
   */
  replaceWithGraph(graph: GraphFile, fallbackName: string, status?: GraphStatusNotice): void {
    this.saveCurrentFileSnapshot()
    this.pushHistory()
    const meta = metaFromGraph(graph)
    this.documentEpoch += 1
    this.editRevision += 1
    this.fitRevision += 1
    this.state = {
      ...this.state,
      nodes: toNodes(graph),
      edges: toEdges(graph),
      fileName: graph.name ?? fallbackName,
      graphType: graph.graphType,
      documentMeta: meta,
      dirty: true,
      fileHandle: undefined,
      baseGraph: graph,
      syncedText: '',
      syncGeneration: this.state.syncGeneration + 1,
      ...NO_WORKSPACE_FILE,
      externalText: undefined,
      externalFileName: undefined,
      externalWorkspaceFilePath: undefined,
      externalWorkspaceId: undefined,
      externalSha256: undefined,
      externalFileHandle: undefined,
      conflictDetails: [],
      conflictPreview: undefined,
      status,
    }
    this.emit(true)
  }

  /**
   * Load a `.graph.json` text payload cleanly as a fresh synchronized baseline.
   * @param text - Raw JSON text.
   * @param name - Display file name.
   * @param options - Optional bound `fileHandle`, `workspaceFilePath`, `sha256`, or `keepHistory`.
   * @returns `true` when `text` parsed as a valid Avenlo graph.
   */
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
  ): boolean {
    const graph = parseGraph(text)
    if (graph === null) {
      this.setStatus({ key: 'invalid' })
      return false
    }
    const previousHistory = options?.preserveHistory === true
      ? [...this.state.history, this.snapshot()].slice(-MAX_MEMORY_HISTORY)
      : []
    const meta = metaFromGraph(graph)
    const hasWorkspaceFilePath = options !== undefined && 'workspaceFilePath' in options
    const nextWorkspaceFilePath = hasWorkspaceFilePath ? options.workspaceFilePath : this.state.workspaceFilePath
    const nextWorkspaceId = hasWorkspaceFilePath ? options.workspaceId : this.state.workspaceId
    if (options?.preserveHistory !== true
      && (nextWorkspaceFilePath !== this.state.workspaceFilePath || nextWorkspaceId !== this.state.workspaceId)) {
      this.saveCurrentFileSnapshot()
      this.flush(true)
    }
    const nextSha256 = options?.sha256 !== undefined
      ? options.sha256
      : nextWorkspaceFilePath !== this.state.workspaceFilePath || nextWorkspaceId !== this.state.workspaceId
        ? undefined
        : this.state.lastWriteSha256
    if (options?.preserveHistory !== true) {
      this.documentEpoch += 1
    }
    this.editRevision += 1
    this.fitRevision += 1
    this.state = {
      ...this.state,
      nodes: toNodes(graph),
      edges: toEdges(graph),
      fileName: name || graph.name || this.state.fileName,
      graphType: graph.graphType,
      documentMeta: meta,
      dirty: false,
      history: previousHistory,
      future: [],
      fileHandle: options !== undefined && 'fileHandle' in options ? options.fileHandle : this.state.fileHandle,
      baseGraph: graph,
      syncedText: text,
      syncGeneration: this.state.syncGeneration + 1,
      workspaceFilePath: nextWorkspaceFilePath,
      workspaceId: nextWorkspaceId,
      lastWriteSha256: nextSha256,
      externalText: undefined,
      externalFileName: undefined,
      externalWorkspaceFilePath: undefined,
      externalWorkspaceId: undefined,
      externalSha256: undefined,
      externalFileHandle: undefined,
      conflictDetails: [],
      conflictPreview: undefined,
      status: { key: 'opened' },
    }
    this.emit(true)
    return true
  }

  /**
   * Bind the saved local file as the active document and drop any workspace write target.
   * @param text - Saved JSON text.
   * @param handle - Bound browser file handle.
   * @param guard - Optional revision guard captured before the save began.
   * @returns `true` when the saved state was recorded; `false` if superseded by a newer document epoch.
   */
  recordSavedToHandle(
    text: string,
    handle: PickedFileHandle,
    guard?: { readonly documentEpoch?: number; readonly editRevision?: number },
  ): boolean {
    if (guard?.documentEpoch !== undefined && guard.documentEpoch !== this.documentEpoch) {
      return false
    }
    const hasConcurrentEdits = guard?.editRevision !== undefined && guard.editRevision !== this.editRevision
    this.saveCurrentFileSnapshot()
    const parsed = parseGraph(text) ?? fromGraph(
      this.state.nodes,
      this.state.edges,
      handle.name,
      this.state.documentMeta,
    )
    this.state = {
      ...this.state,
      fileHandle: handle,
      fileName: handle.name,
      ...NO_WORKSPACE_FILE,
      baseGraph: parsed,
      syncedText: text,
      syncGeneration: this.state.syncGeneration + 1,
      dirty: hasConcurrentEdits,
      externalText: undefined,
      externalFileName: undefined,
      externalWorkspaceFilePath: undefined,
      externalWorkspaceId: undefined,
      externalSha256: undefined,
      externalFileHandle: undefined,
      conflictDetails: [],
      conflictPreview: undefined,
      status: hasConcurrentEdits ? this.state.status : { key: 'saved' },
    }
    this.emit(true)
    return true
  }

  /**
   * Update the local graph display title and document metadata without changing workspace binding.
   * @param nextName - Trimmed readable graph title.
   */
  renameLocalTitle(nextName: string): void {
    const trimmed = nextName.trim()
    if (trimmed === '') return
    this.pushHistory()
    this.editRevision += 1
    const nextMeta: GraphDocumentMeta = {
      ...this.state.documentMeta,
      name: trimmed,
    }
    this.state = {
      ...this.state,
      fileName: trimmed,
      documentMeta: nextMeta,
      dirty: true,
      status: { key: 'renameSaved' },
    }
    this.emit(true)
  }

  /**
   * Apply a committed Host workspace rename result onto this session store and migrate cached drafts/viewports.
   * @param payload - Committed payload returned by `remote.renameGraph`.
   */
  applyWorkspaceRename(payload: GraphRenamePayload): void {
    const parsed = parseGraph(payload.text)
    const oldPath = payload.previousPath
    const wsId = payload.workspaceId ?? this.state.workspaceId
    if (wsId !== undefined && oldPath !== payload.filePath) {
      this.fileSnapshots.delete(this.fileStorageKey(wsId, oldPath))
      migrateWorkspaceRenameStorage(this.storageKey, wsId, oldPath, payload.filePath)
    }
    this.state = {
      ...this.state,
      fileName: payload.name,
      workspaceFilePath: payload.filePath,
      workspaceId: wsId,
      lastWriteSha256: payload.sha256,
      documentMeta: {
        ...this.state.documentMeta,
        name: payload.name,
      },
      baseGraph: parsed ?? this.state.baseGraph,
      syncedText: payload.text,
      syncGeneration: this.state.syncGeneration + 1,
      status: { key: 'renameSaved' },
    }
    this.emit(true)
  }

  /**
   * Start a fresh unbound blank canvas for creating a new workspace or standalone graph.
   * @param fallbackName - Localized untitled graph title.
   * @param defaultNodeLabel - Localized starter node label.
   */
  createBlankGraph(fallbackName: string, defaultNodeLabel: string): void {
    this.saveCurrentFileSnapshot()
    this.flush(true)
    const fresh: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: fallbackName,
      nodes: [{ id: 'n-1', label: defaultNodeLabel, x: 160, y: 120 }],
      edges: [],
    }
    this.documentEpoch += 1
    this.editRevision += 1
    this.fitRevision += 1
    this.state = {
      ...this.state,
      nodes: toNodes(fresh),
      edges: toEdges(fresh),
      fileName: fallbackName,
      graphType: undefined,
      documentMeta: { name: fallbackName },
      dirty: false,
      history: [],
      future: [],
      fileHandle: undefined,
      baseGraph: fresh,
      syncedText: '',
      syncGeneration: this.state.syncGeneration + 1,
      ...NO_WORKSPACE_FILE,
      externalText: undefined,
      externalFileName: undefined,
      externalWorkspaceFilePath: undefined,
      externalWorkspaceId: undefined,
      externalSha256: undefined,
      externalFileHandle: undefined,
      conflictDetails: [],
      conflictPreview: undefined,
      status: { key: 'newGraphCreated' },
    }
    this.emit(true)
  }

  /**
   * Open a linked workspace subgraph through the owning Session's graph Remote.
   * @param path - Relative graph file linked by the selected node or region.
   * @param remote - The Session's workspace graph reader.
   * @param signal - Cancellation when the requesting surface closes or changes Session.
   */
  async openLinkedWorkspaceGraph(path: string, remote: Pick<GraphSelectionRemote, 'readGraph'>, signal: AbortSignal): Promise<void> {
    return openLinkedWorkspaceGraphFile(this.workspaceSyncHost, path, remote, signal)
  }

  /**
   * Reconcile a completed workspace write back onto the active session without clobbering
   * concurrent user edits, redo history, or a newly switched file.
   * @param payload - Written workspace graph payload returned by Host `writeGraph`.
   * @param expected - Canvas snapshot and `syncGeneration` captured when the write began.
   * @param allowRebind - Whether saving under a different explicit file path may rebind the session.
   * @returns `true` when the active session state was updated.
   */
  commitSavedSnapshot(
    payload: GraphWorkspaceFilePayload,
    expected: {
      readonly syncGeneration: number
      readonly nodes: readonly AnyGraphNode[]
      readonly edges: readonly GraphEdge[]
      readonly fileName: string
      readonly documentMeta: GraphDocumentMeta
    },
    allowRebind = false,
  ): boolean {
    if (
      this.state.syncGeneration !== expected.syncGeneration
      || (!allowRebind && this.state.workspaceFilePath !== undefined && this.state.workspaceFilePath !== payload.filePath)
    ) {
      return false
    }
    const unchangedDuringSave = this.state.nodes === expected.nodes
      && this.state.edges === expected.edges
      && this.state.fileName === expected.fileName
      && this.state.documentMeta === expected.documentMeta
    const savedGraph = parseGraph(payload.text)
      ?? fromGraph(expected.nodes, expected.edges, expected.fileName, expected.documentMeta)
    const nextFileName = this.state.workspaceFilePath === payload.filePath
      ? this.state.fileName
      : basenameOfPath(payload.filePath)
    this.state = {
      ...this.state,
      fileName: nextFileName,
      workspaceFilePath: payload.filePath,
      workspaceId: payload.workspaceId,
      lastWriteSha256: payload.sha256,
      baseGraph: savedGraph,
      syncedText: payload.text,
      syncGeneration: this.state.syncGeneration + 1,
      ...(unchangedDuringSave
        ? {
          dirty: false,
          externalText: undefined,
          externalFileName: undefined,
          externalWorkspaceFilePath: undefined,
          externalWorkspaceId: undefined,
          externalSha256: undefined,
          externalFileHandle: undefined,
          conflictDetails: [],
          conflictPreview: undefined,
          status: { key: 'saved' as const },
        }
        : { dirty: true }),
    }
    this.emit(true)
    return true
  }

  /**
   * Persist the current canvas to its bound workspace `.graph.json` file (or `options.filePath`) via Host
   * `avenloGraph.writeGraph`, reconciling via `readGraph` if the expected CAS hash is missing or stale.
   * @param options - Optional explicit `remote`, target `filePath`, and `AbortSignal`.
   * @returns Outcome classifying whether the write succeeded, stopped for conflict resolution, or was unavailable.
   */
  async saveToWorkspace(options?: SaveToWorkspaceOptions): Promise<SaveToWorkspaceOutcome> {
    return saveSessionToWorkspace(this.workspaceSyncHost, options)
  }

  /**
   * Keep the user's current edits after a conflict banner, advancing the baseline to `externalText`
   * when on the same file so subsequent saves or merges compare against the acknowledged external version.
   */
  keepLocalOverExternal(): void {
    const ext = this.state.externalText
    if (ext === undefined) return
    const differentWorkspaceTarget = this.isDifferentWorkspaceFile(this.state.externalWorkspaceFilePath, this.state.externalWorkspaceId)
    const sameWorkspaceTarget = this.state.workspaceFilePath !== undefined && !differentWorkspaceTarget
    const parsed = differentWorkspaceTarget ? this.state.baseGraph : (parseGraph(ext) ?? this.state.baseGraph)
    this.state = {
      ...this.state,
      baseGraph: parsed,
      syncedText: differentWorkspaceTarget ? this.state.syncedText : ext,
      syncGeneration: this.state.syncGeneration + 1,
      ...(sameWorkspaceTarget && this.state.externalSha256 !== undefined
        ? { lastWriteSha256: this.state.externalSha256 }
        : {}),
      ...(differentWorkspaceTarget || this.state.externalFileHandle === undefined ? {} : {
        fileHandle: this.state.externalFileHandle,
        fileName: this.state.externalFileHandle.name,
        ...NO_WORKSPACE_FILE,
      }),
      externalText: undefined,
      externalFileName: undefined,
      externalWorkspaceFilePath: undefined,
      externalWorkspaceId: undefined,
      externalSha256: undefined,
      externalFileHandle: undefined,
      conflictDetails: [],
      conflictPreview: undefined,
      dirty: true,
      status: undefined,
    }
    this.emit(true)
  }

  private isDifferentWorkspaceFile(incoming: string | undefined, workspaceId: string | undefined): boolean {
    return isDifferentWorkspaceTarget(this.state, incoming, workspaceId)
  }

  /** Accept and load the pending `externalText` while pushing the user's local state onto `history` for `Ctrl+Z`. */
  acceptExternalVersion(): void {
    const ext = this.state.externalText
    if (ext === undefined) return
    const nextName = this.state.externalFileName ?? this.state.fileName
    const localTarget = this.state.externalWorkspaceFilePath === undefined && this.state.externalFileHandle !== undefined
    const nextWorkspaceFilePath = localTarget ? undefined : this.state.externalWorkspaceFilePath ?? this.state.workspaceFilePath
    const nextWorkspaceId = localTarget ? undefined
      : this.state.externalWorkspaceFilePath === undefined ? this.state.workspaceId : this.state.externalWorkspaceId
    const differentWorkspace = this.isDifferentWorkspaceFile(nextWorkspaceFilePath, nextWorkspaceId)
    const nextSha256 = this.state.externalSha256 ?? (localTarget || differentWorkspace ? undefined : this.state.lastWriteSha256)
    this.loadSynchronizedText(ext, nextName, {
      preserveHistory: true,
      ...(this.state.externalFileHandle !== undefined || differentWorkspace
        ? { fileHandle: this.state.externalFileHandle } : {}),
      workspaceFilePath: nextWorkspaceFilePath,
      workspaceId: nextWorkspaceId,
      ...(nextSha256 === undefined ? {} : { sha256: nextSha256 }),
    })
  }

  /** Apply the pending external changes that do not overwrite conflicting local edits. */
  acceptNonConflictingChanges(): void {
    const { externalText, externalFileName, externalWorkspaceFilePath, externalWorkspaceId, externalSha256,
      externalFileHandle, conflictPreview } = this.state
    if (externalText === undefined || conflictPreview === undefined) return
    this.receiveExternalGraph(externalText, {
      acceptNonConflicting: true,
      ...(externalFileName === undefined ? {} : { fileName: externalFileName }),
      ...(externalWorkspaceFilePath === undefined ? {} : { workspaceFilePath: externalWorkspaceFilePath }),
      ...(externalWorkspaceId === undefined ? {} : { workspaceId: externalWorkspaceId }),
      ...(externalSha256 === undefined ? {} : { sha256: externalSha256 }),
      ...(externalFileHandle === undefined ? {} : { fileHandle: externalFileHandle }),
    })
  }

  /**
   * Reconcile an incoming external or AI-written `.graph.json` payload against the session canvas:
   * - Clean canvas: adopts `incoming` immediately (retaining undo history when previously synced).
   * - Dirty canvas with common `baseGraph`: runs `mergeGraphThreeWay`; non-conflicting updates
   *   auto-merge losslessly and push one undo step (`Ctrl+Z`), while semantic conflicts surface
   *   the conflict banner with the conflicting node/edge list.
   * @param incomingText - Raw `.graph.json` text from disk or Host `readGraph`.
   * @param sourceInfo - Optional incoming path/name/hash metadata.
   * @returns Outcome classification (`'noop'`, `'adopted'`, `'merged'`, `'conflict'`, or `'invalid'`).
   */
  receiveExternalGraph(
    incomingText: string,
    sourceInfo?: ExternalGraphSourceInfo,
  ): ExternalGraphOutcome {
    const transition = computeExternalGraphTransition(
      this.state,
      () => this.snapshot(),
      incomingText,
      sourceInfo,
    )
    if (transition.nextState !== undefined) {
      if (transition.bumpEditRevision === true) this.editRevision += 1
      if (transition.bumpFitRevision === true) this.fitRevision += 1
      this.state = transition.nextState
      this.emit(transition.persist ?? false)
    }
    return transition.outcome
  }

  /**
   * Retain file handle polling for a mounted surface. Standalone consumers can also own Host watching.
   * @param remote - Optional Host write subscription for a standalone surface.
   * @returns Release callback invoked on surface unmount.
   */
  attachSurface(remote?: GraphSelectionRemote): () => void {
    this.surfaceCount += 1
    const releaseWatch = remote === undefined ? undefined : this.attachWriteWatch(remote)
    if (this.pollTimer === undefined && typeof window !== 'undefined') {
      this.pollTimer = setInterval(() => {
        const handle = this.state.fileHandle
        if (handle === undefined) return
        const generation = this.state.syncGeneration
        void (async () => {
          try {
            const text = await (await handle.getFile()).text()
            if (this.surfaceCount === 0 || generation !== this.state.syncGeneration || this.state.fileHandle !== handle) {
              return
            }
            if (this.state.externalText !== undefined ? text !== this.state.externalText : text !== this.state.syncedText) {
              this.receiveExternalGraph(text, { fileName: handle.name })
            }
          } catch {
            // Revoked or moved file handles simply stop reporting.
          }
        })()
      }, 2000)
    }

    let released = false
    return () => {
      if (released) return
      released = true
      releaseWatch?.()
      this.surfaceCount = Math.max(0, this.surfaceCount - 1)
      if (this.surfaceCount === 0) {
        clearInterval(this.pollTimer)
        this.pollTimer = undefined
        this.flush(true)
        if (!this.hasActiveSubscribers()) {
          evictIdleSessionStores()
        }
      }
    }
  }

  /** Retain a shared Host write subscription independent of React surface lifetime.
   * @param remote - Mounted `remote.avenloGraph`.
   * @param onWrite - Receives accepted new graph updates and actionable conflicts.
   * @returns Idempotent release. The last release cancels in-flight work and flushes the graph.
   */
  attachWriteWatch(remote: GraphSelectionRemote, onWrite?: (event?: GraphFileWriteEvent) => void): () => void {
    const consumer = { remote, ...(onWrite === undefined ? {} : { onWrite }) }
    this.writeConsumers.add(consumer)
    if (this.activeRemote !== remote) {
      this.activeRemote = remote
      this.resumeWriteWatch(true)
    }
    return () => {
      if (!this.writeConsumers.delete(consumer)) return
      if (this.writeConsumers.size === 0) {
        this.activeRemote = undefined
        this.resumeWriteWatch(true)
        this.flush(true)
        if (!this.hasActiveSubscribers()) {
          evictIdleSessionStores()
        }
      } else if (![...this.writeConsumers].some(entry => entry.remote === this.activeRemote)) {
        this.activeRemote = this.writeConsumers.values().next().value?.remote
        this.resumeWriteWatch(true)
      }
    }
  }

  /** Resume writes and selection after a lost connection or a cold Session starts.
   * @param replace - Abort any existing subscription before opening a new generation.
   */
  resumeWriteWatch(replace = false): void {
    this.resumeSelectionWatch(replace)
    if (replace || (this.writeWatchAbort !== undefined && this.writeRetrying === this.writeWatchAbort)) {
      this.writeWatchAbort?.abort()
      this.writeWatchAbort = undefined
    }
    const remote = this.activeRemote
    if (this.writeWatchAbort !== undefined || remote === undefined) return
    const { watchWrites, readGraph } = remote
    if (typeof watchWrites !== 'function' || typeof readGraph !== 'function') return

    const controller = new AbortController()
    this.writeWatchAbort = controller
    const cancelled = (): boolean => controller.signal.aborted
    void (async () => {
      try {
        let retries = 0
        while (!cancelled()) {
          const attempt = new AbortController()
          const signal = AbortSignal.any([controller.signal, attempt.signal])
          let firstFrameAt: number | undefined
          try {
            for await (const event of watchWrites.call(remote, this.sessionId, signal)) {
              if (signal.aborted) return
              firstFrameAt ??= performance.now()
              if (event !== null) await this.applyHostWrite(remote, event, signal)
            }
          } catch {
            // Cold Sessions and replaced transport generations can end the stream before its first frame.
          } finally { attempt.abort() }
          if (cancelled()) return
          if (firstFrameAt !== undefined && performance.now() - firstFrameAt >= 5000) retries = 0
          const delay = WRITE_WATCH_RETRY_MS[retries++]
          if (delay === undefined) return
          this.writeRetrying = controller
          const retry = await waitForRetry(delay, controller.signal)
          if (this.writeRetrying === controller) this.writeRetrying = undefined
          if (!retry) return
        }
      } finally {
        if (this.writeWatchAbort === controller) this.writeWatchAbort = undefined
      }
    })()
  }

  /** 选区与图身份归所属 Session；表面关闭不会删除 Host 绑定。 */
  private resumeSelectionWatch(replace: boolean): void {
    if (replace || (this.selectionAbort !== undefined && this.selectionRetrying === this.selectionAbort)) {
      this.selectionAbort?.abort()
      this.selectionAbort = undefined
      this.selectionReady = false
      this.selectionKey = undefined
      this.pendingSelectionEchoes.clear()
    }
    const remote = this.activeRemote
    if (remote === undefined || this.selectionAbort !== undefined) return
    const controller = new AbortController()
    this.selectionAbort = controller
    const cancelled = (): boolean => controller.signal.aborted
    void (async () => {
      try {
        for (let retries = 0; !cancelled(); retries++) {
          const attempt = new AbortController()
          const signal = AbortSignal.any([controller.signal, attempt.signal])
          try {
            for await (const next of remote.watch(this.sessionId, signal)) {
              if (signal.aborted) return
              this.selectionReady = true
              if (next !== null) this.receiveSelection(next)
              else this.selectionKey = undefined
              this.publishSelection()
            }
          } catch {
            // A bounded reconnect also retries publication after a dropped update.
          } finally { attempt.abort() }
          if (cancelled()) return
          this.selectionReady = true
          this.publishSelection()
          const delay = WRITE_WATCH_RETRY_MS[retries]
          if (delay === undefined) return
          this.selectionRetrying = controller
          const retry = await waitForRetry(delay, controller.signal)
          if (this.selectionRetrying === controller) this.selectionRetrying = undefined
          if (!retry) return
        }
      } finally {
        if (this.selectionAbort === controller) this.selectionAbort = undefined
      }
    })()
  }

  private receiveSelection(next: GraphSelectionState): void {
    const key = selectionStateKey(next), unconfirmed = this.unconfirmedSelection
    if (unconfirmed !== undefined && key === selectionStateKey(unconfirmed)) this.unconfirmedSelection = undefined
    // Host echoes acknowledge our writes; delayed echoes must not undo later local edits.
    if (this.pendingSelectionEchoes.delete(key)) return
    const current = this.state
    const currentGraph = this.selectionState().graph
    // A disconnected update leaves local intent pending. Replay must not overwrite it before retransmission.
    if (this.unconfirmedSelection !== undefined && sameSelectionGraph(this.unconfirmedSelection.graph, currentGraph)) return
    if (!sameSelectionGraph(next.graph, currentGraph)) return
    const nodes = new Set(next.selection.nodes.map(item => item.id))
    const edges = new Set(next.selection.edges.map(item => item.id))
    // Truncated summaries cannot clear omitted selections from a full local canvas.
    if (next.selection.truncated) return
    // Acknowledge the observed frame so local metadata changes still publish.
    this.selectionKey = key
    const changed = current.nodes.some(node => (node.selected === true) !== nodes.has(node.id))
      || current.edges.some(edge => (edge.selected === true) !== edges.has(edge.id))
    if (!changed) return
    this.state = { ...current,
      nodes: current.nodes.map(node => ({ ...node, selected: nodes.has(node.id) })),
      edges: current.edges.map(edge => ({ ...edge, selected: edges.has(edge.id) })),
    }
    this.emit(false)
  }

  private selectionState(): GraphSelectionState {
    const state = this.state
    return buildSelectionState({
      name: friendlyGraphTitle(state.documentMeta.name, state.fileName, state.workspaceFilePath, state.fileName),
      graphType: state.graphType,
      dirty: state.dirty,
      savedToFile: state.fileHandle !== undefined || state.workspaceFilePath !== undefined,
      filePath: state.workspaceFilePath,
      workspaceId: state.workspaceId,
      parentGraph: state.documentMeta.parentGraph,
      parentNodeId: state.documentMeta.parentNodeId,
      nodes: state.nodes,
      edges: state.edges,
    })
  }

  private publishSelection(): void {
    const remote = this.activeRemote, controller = this.selectionAbort
    if (remote === undefined || controller === undefined || controller.signal.aborted || !this.selectionReady) return
    if (this.surfaceCount === 0 && this.state.workspaceFilePath === undefined && !this.hasFlushedToStorage) return
    const state = this.selectionState(), key = selectionStateKey(state)
    if (key === this.selectionKey) return
    this.selectionKey = key
    this.unconfirmedSelection = state
    this.pendingSelectionEchoes.add(key)
    if (this.pendingSelectionEchoes.size > WRITE_REPLAY_LIMIT) {
      const oldest = this.pendingSelectionEchoes.values().next().value
      if (oldest !== undefined) this.pendingSelectionEchoes.delete(oldest)
    }
    void (async () => {
      try {
        await selectionResult(remote.update(this.sessionId, state, controller.signal))
        if (this.unconfirmedSelection === state) this.unconfirmedSelection = undefined
      } catch {
        if (!controller.signal.aborted && this.selectionKey === key) {
          this.selectionKey = undefined
          this.pendingSelectionEchoes.delete(key)
        }
      }
    })()
  }

  private async applyHostWrite(remote: GraphSelectionRemote, event: GraphFileWriteEvent, signal: AbortSignal): Promise<void> {
    return applyHostWriteToSession(this.workspaceSyncHost, remote, event, signal)
  }

  private rememberWrite(key: string, cursor: WriteCursor | undefined): void {
    if (cursor !== undefined) {
      this.writeCursor = cursor
      this.schedulePersist()
    }
    this.acceptedWrites.add(key)
    if (this.acceptedWrites.size > WRITE_REPLAY_LIMIT) {
      const oldest = this.acceptedWrites.values().next().value
      if (oldest !== undefined) this.acceptedWrites.delete(oldest)
    }
  }
}

/** Maximum number of idle per-Session graph stores retained in memory before LRU eviction. */
export const MAX_CACHED_SESSION_STORES = 20

const storesBySession = new Map<string, GraphSessionStore>()

function evictIdleSessionStores(protectedSessionId?: string): void {
  if (storesBySession.size <= MAX_CACHED_SESSION_STORES) return
  for (const [id, candidate] of storesBySession) {
    if (storesBySession.size <= MAX_CACHED_SESSION_STORES) break
    if (id === protectedSessionId || candidate.hasActiveSubscribers()) continue
    candidate.flush(true)
    storesBySession.delete(id)
  }
}

/**
 * Retrieve or create the shared {@link GraphSessionStore} for `sessionId`.
 * @param sessionId - Target Session ID.
 * @param fallbackFileName - Localized default title for a new untitled graph.
 * @returns Shared session store instance.
 */
export function getGraphSessionStore(sessionId: string, fallbackFileName = 'graph'): GraphSessionStore {
  const existing = storesBySession.get(sessionId)
  if (existing !== undefined) {
    storesBySession.delete(sessionId)
    storesBySession.set(sessionId, existing)
    existing.rehydrateIfCleared(fallbackFileName)
    return existing
  }
  const created = new GraphSessionStore(sessionId, fallbackFileName)
  storesBySession.set(sessionId, created)
  evictIdleSessionStores(sessionId)
  return created
}

/**
 * Flush pending debounced persistence for `sessionId` immediately.
 * @param sessionId - Target Session ID.
 */
export function flushGraphSessionStore(sessionId: string): void {
  storesBySession.get(sessionId)?.flush(true)
}

/**
 * Dispose background timers and clear cached session stores (for isolated unit tests).
 */
export function resetGraphSessionStores(): void {
  for (const store of storesBySession.values()) {
    store.flush(true)
  }
  storesBySession.clear()
}

/**
 * Subscribe a React component (`GraphTab` or `GraphPanel`) to the shared per-Session graph store.
 * @param sessionId - Owning Session ID.
 * @param fallbackFileName - Localized untitled graph name.
 * @param selection - Optional injected `remote.avenloGraph` bridge.
 * @returns Tuple of `[state, store]`.
 */
export function useGraphSessionStore(
  sessionId: string,
  fallbackFileName: string,
  selection?: GraphSelectionRemote,
): readonly [GraphSessionState, GraphSessionStore] {
  const store = useMemo(
    () => getGraphSessionStore(sessionId, fallbackFileName),
    [sessionId, fallbackFileName],
  )
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState)
  useEffect(() => store.attachSurface(selection), [store, selection])
  return [state, store] as const
}
