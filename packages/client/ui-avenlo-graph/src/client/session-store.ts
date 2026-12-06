/** Per-Session external store shared by `GraphTab` and `GraphPanel` with debounced persistence and 3-way merge. */
import type {
  GraphFileWriteEvent,
  GraphRenamePayload,
  GraphSelectionState,
  GraphWorkspaceFilePayload,
} from '@deepseek-ai/dsh-avenlo-graph/types'
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import {
  emptyGraph, fromGraph, isGraphType, isSafeRelativeSourcePath, parseGraph, toEdges, toNodes,
  type AnyGraphNode, type GraphDocumentMeta, type GraphEdge, type GraphFile, type GraphNodeData, type GraphType,
} from './graph.ts'
import type { GraphKey } from './locales.ts'
import { mergeGraphThreeWay, stableGraphEqual, type GraphMergeConflict } from './merge.ts'
import { buildSelectionState, selectionStateKey } from './selection-state.ts'
import { selectionResult, waitForRetry, type GraphSelectionRemote } from './selection-remote.ts'

/** Writable stream returned by `FileSystemFileHandle.createWritable()`. */
export interface WritableFile {
  write(data: string): Promise<void>
  close(): Promise<void>
}

/** Minimal browser `FileSystemFileHandle` contract used by open/save/poll. */
export interface PickedFileHandle {
  readonly name: string
  getFile(): Promise<File>
  createWritable(): Promise<WritableFile>
}

type GraphHistoryBinding = Pick<GraphSessionState,
'fileName' | 'fileHandle' | 'workspaceFilePath' | 'workspaceId' | 'lastWriteSha256' | 'baseGraph' | 'syncedText'>

/** One undo/redo snapshot in memory. */
export interface GraphHistoryEntry {
  readonly nodes: AnyGraphNode[]
  readonly edges: GraphEdge[]
  readonly meta: GraphDocumentMeta
  readonly binding?: GraphHistoryBinding
}

/** Locale-keyed status banner/footer descriptor stored without embedding raw UI copy. */
export interface GraphStatusNotice {
  readonly key: GraphKey
  readonly params?: Readonly<Record<string, string>>
}

/** Options passed when persisting the session graph back to its bound workspace `.graph.json` file. */
export interface SaveToWorkspaceOptions {
  readonly remote?: GraphSelectionRemote
  readonly filePath?: string
  readonly signal?: AbortSignal
}

/** Result of persisting the session graph through Host `avenloGraph.writeGraph`. */
export type SaveToWorkspaceOutcome =
  | { readonly status: 'saved'; readonly payload: GraphWorkspaceFilePayload }
  | { readonly status: 'conflict' }
  | { readonly status: 'unavailable' }

/** Complete per-Session workbench document state shared across all mounted graph surfaces. */
export interface GraphSessionState {
  readonly nodes: AnyGraphNode[]
  readonly edges: GraphEdge[]
  readonly fileName: string
  readonly graphType: GraphType | undefined
  readonly documentMeta: GraphDocumentMeta
  readonly dirty: boolean
  readonly history: readonly GraphHistoryEntry[]
  readonly future: readonly GraphHistoryEntry[]
  readonly fileHandle: PickedFileHandle | undefined
  readonly baseGraph: GraphFile | undefined
  readonly syncedText: string
  readonly syncGeneration: number
  readonly workspaceFilePath: string | undefined
  readonly workspaceId: string | undefined
  readonly lastWriteSha256: string | undefined
  readonly externalText: string | undefined
  readonly externalFileName: string | undefined
  readonly externalWorkspaceFilePath: string | undefined
  readonly externalWorkspaceId: string | undefined
  readonly externalSha256: string | undefined
  readonly externalFileHandle: PickedFileHandle | undefined
  readonly conflictDetails: readonly GraphMergeConflict[]
  readonly conflictPreview: GraphFile | undefined
  readonly status: GraphStatusNotice | undefined
}

/** LocalStorage key prefix for persisted session graphs. */
export const GRAPH_STORAGE_PREFIX = 'avenlo.graph.v1'
/** Debounce interval (ms) coalescing rapid edits into one `localStorage` write. */
export const GRAPH_PERSIST_DEBOUNCE_MS = 350
/** Maximum undo steps retained in memory per session. */
export const MAX_MEMORY_HISTORY = 50
/** Maximum compact undo steps persisted in `:meta` across page reloads. */
export const MAX_PERSISTED_HISTORY = 12
const MAX_META_BYTES = 256 * 1024
const WRITE_WATCH_RETRY_MS = [250, 500, 1000, 2000] as const
const WRITE_READ_RETRY_MS = [100, 250] as const
const WRITE_REPLAY_LIMIT = 64
const NO_WORKSPACE_FILE = { workspaceFilePath: undefined, workspaceId: undefined, lastWriteSha256: undefined }

interface WriteCursor { readonly streamId: string; readonly sequence: number }

function writeCursorOf(value: unknown): WriteCursor | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const streamId: unknown = Reflect.get(value, 'streamId')
  const sequence: unknown = Reflect.get(value, 'sequence')
  return typeof streamId === 'string' && streamId.length > 0 && typeof sequence === 'number'
    && Number.isSafeInteger(sequence) && sequence > 0 ? { streamId, sequence } : undefined
}

function workspaceIdentity(value: unknown): string | undefined {
  return typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value) ? value : undefined
}

interface PersistedMetaRecord {
  readonly name?: string
  readonly graphType?: GraphType
  readonly dirty: boolean
  readonly workspaceFilePath?: string
  readonly workspaceId?: string
  readonly writeCursor?: WriteCursor
  readonly baseGraph?: GraphFile
  readonly history?: readonly GraphHistoryEntry[]
}

function clonePlainValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(item => clonePlainValue(item))
  }
  if (typeof value === 'object' && value !== null) {
    const copy: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      copy[key] = clonePlainValue(item)
    }
    return copy
  }
  return value
}

function cloneRecord(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const copy: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(record)) {
    copy[key] = clonePlainValue(item)
  }
  return copy
}

function cloneCarriedFields<T extends AnyGraphNode['data']['carried']>(carried: T): T {
  if (carried === undefined) return carried
  return {
    ...(carried.name === undefined ? {} : { name: carried.name }),
    ...(carried.graphType === undefined ? {} : { graphType: carried.graphType }),
    ...(carried.parentGraph === undefined ? {} : { parentGraph: carried.parentGraph }),
    ...(carried.parentNodeId === undefined ? {} : { parentNodeId: carried.parentNodeId }),
    ...(carried.file === undefined ? {} : { file: cloneRecord(carried.file) }),
    ...(carried.node === undefined ? {} : { node: cloneRecord(carried.node) }),
  } as T
}

function clonePracticeTarget(
  target: NonNullable<GraphNodeData['practiceTarget']>,
): NonNullable<GraphNodeData['practiceTarget']> {
  return {
    ...target,
    globs: [...target.globs],
    ...(target.allowGlobs === undefined ? {} : { allowGlobs: [...target.allowGlobs] }),
  }
}

function cloneNodeData<T extends AnyGraphNode['data']>(data: T): T {
  const cloned = { ...data } as T & {
    attributes?: string[]
    methods?: string[]
    participants?: string[]
    messages?: string[]
    sources?: { label: string }[]
    practiceTarget?: NonNullable<GraphNodeData['practiceTarget']>
    carried?: AnyGraphNode['data']['carried']
  }
  if (Array.isArray(cloned.attributes)) cloned.attributes = [...cloned.attributes]
  if (Array.isArray(cloned.methods)) cloned.methods = [...cloned.methods]
  if (Array.isArray(cloned.participants)) cloned.participants = [...cloned.participants]
  if (Array.isArray(cloned.messages)) cloned.messages = [...cloned.messages]
  if (Array.isArray(cloned.sources)) cloned.sources = cloned.sources.map(src => ({ ...src }))
  if (cloned.practiceTarget !== undefined) cloned.practiceTarget = clonePracticeTarget(cloned.practiceTarget)
  if (cloned.carried !== undefined) cloned.carried = cloneCarriedFields(cloned.carried)
  return cloned
}

function cloneHistoryEntry(
  nodes: readonly AnyGraphNode[],
  edges: readonly GraphEdge[],
  meta: GraphDocumentMeta,
): GraphHistoryEntry {
  return {
    nodes: nodes.map(node => ({
      id: node.id,
      type: node.type,
      position: { x: node.position.x, y: node.position.y },
      data: cloneNodeData(node.data),
      ...(node.style === undefined ? {} : { style: { ...node.style } }),
      ...(node.width === undefined ? {} : { width: node.width }),
      ...(node.height === undefined ? {} : { height: node.height }),
      ...(node.zIndex === undefined ? {} : { zIndex: node.zIndex }),
      ...(node.parentId === undefined ? {} : { parentId: node.parentId }),
    } as AnyGraphNode)),
    edges: edges.map(edge => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      type: edge.type,
      ...(edge.style === undefined ? {} : { style: { ...edge.style } }),
      ...(edge.label === undefined ? {} : { label: edge.label }),
      ...(edge.data === undefined ? {} : {
        data: {
          ...edge.data,
          ...(edge.data.carried === undefined ? {} : { carried: cloneCarriedFields(edge.data.carried) }),
        },
      }),
    })),
    meta: {
      ...meta,
      ...(meta.extra === undefined ? {} : { extra: cloneRecord(meta.extra) }),
    },
  }
}

function sameSelectedIds<T extends { readonly id: string; readonly selected?: boolean | undefined }>(
  prev: readonly T[],
  next: readonly T[],
): boolean {
  let i = 0
  let j = 0
  while (true) {
    while (i < prev.length && prev[i]?.selected !== true) i += 1
    while (j < next.length && next[j]?.selected !== true) j += 1
    if (i >= prev.length || j >= next.length) return i >= prev.length && j >= next.length
    if (prev[i]?.id !== next[j]?.id) return false
    i += 1
    j += 1
  }
}

function sameHistorySnapshot(left: GraphHistoryEntry, right: GraphHistoryEntry): boolean {
  const { binding: leftBinding, ...leftGraph } = left
  const { binding: rightBinding, ...rightGraph } = right
  if (leftBinding !== undefined && rightBinding !== undefined
    && (leftBinding.workspaceFilePath !== rightBinding.workspaceFilePath || leftBinding.workspaceId !== rightBinding.workspaceId
      || leftBinding.fileName !== rightBinding.fileName || leftBinding.fileHandle !== rightBinding.fileHandle)) return false
  return JSON.stringify(leftGraph) === JSON.stringify(rightGraph)
}

function metaFromGraph(graph: GraphFile): GraphDocumentMeta {
  return {
    ...(graph.name === undefined ? {} : { name: graph.name }),
    ...(graph.graphType === undefined ? {} : { graphType: graph.graphType }),
    ...(graph.parentGraph === undefined ? {} : { parentGraph: graph.parentGraph }),
    ...(graph.parentNodeId === undefined ? {} : { parentNodeId: graph.parentNodeId }),
    ...(graph.extra === undefined ? {} : { extra: graph.extra }),
  }
}

function historyEntryFromGraphFile(graph: GraphFile): GraphHistoryEntry {
  return {
    nodes: toNodes(graph),
    edges: toEdges(graph),
    meta: metaFromGraph(graph),
  }
}

function parseValidatedGraphObject(candidate: unknown): GraphFile | undefined {
  if (candidate === null || typeof candidate !== 'object') return undefined
  try {
    return parseGraph(JSON.stringify(candidate)) ?? undefined
  } catch {
    return undefined
  }
}

function readHistoryBinding(candidate: unknown): GraphHistoryBinding | undefined {
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) return undefined
  const fileName: unknown = Reflect.get(candidate, 'fileName')
  if (typeof fileName !== 'string' || fileName.trim() === '' || fileName.length > 512) return undefined
  const path: unknown = Reflect.get(candidate, 'workspaceFilePath')
  const workspaceId = workspaceIdentity(Reflect.get(candidate, 'workspaceId'))
  if (path !== undefined && (typeof path !== 'string' || path.length > 1024 || /(^[\\/]|[:\0]|(?:^|[\\/])\.\.(?:[\\/]|$))/u.test(path))) {
    return undefined
  }
  const baseGraph = parseValidatedGraphObject(Reflect.get(candidate, 'baseGraph'))
  // Cross-restart writes must acquire the current disk hash again.
  return { fileName, fileHandle: undefined, workspaceFilePath: path, workspaceId, lastWriteSha256: undefined, baseGraph, syncedText: '' }
}

function readStoredGraph(storageKey: string): GraphFile | undefined {
  try {
    const raw = localStorage.getItem(storageKey)
    if (raw === null) return undefined
    return parseGraph(raw) ?? undefined
  } catch {
    return undefined
  }
}

function readStoredMeta(metaKey: string): PersistedMetaRecord | undefined {
  try {
    const raw = localStorage.getItem(metaKey)
    if (raw === null) return undefined
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const name: unknown = Reflect.get(parsed, 'name')
    const graphType: unknown = Reflect.get(parsed, 'graphType')
    const dirty: unknown = Reflect.get(parsed, 'dirty')
    const rawWorkspaceFilePath: unknown = Reflect.get(parsed, 'workspaceFilePath')
    const workspaceFilePath = typeof rawWorkspaceFilePath === 'string' && rawWorkspaceFilePath.trim() !== '' ? rawWorkspaceFilePath : undefined
    const workspaceId = workspaceIdentity(Reflect.get(parsed, 'workspaceId'))
    const writeCursor = writeCursorOf(Reflect.get(parsed, 'writeCursor'))
    const rawBase: unknown = Reflect.get(parsed, 'baseGraph')
    const rawHistory: unknown = Reflect.get(parsed, 'history')
    const historyBindings: unknown = Reflect.get(parsed, 'historyBindings')

    const baseGraph = parseValidatedGraphObject(rawBase)
    const history: GraphHistoryEntry[] = []
    if (Array.isArray(rawHistory)) {
      for (let index = Math.max(0, rawHistory.length - MAX_PERSISTED_HISTORY); index < rawHistory.length; index++) {
        const graph = parseValidatedGraphObject(rawHistory[index])
        if (graph === undefined) continue
        let binding = Array.isArray(historyBindings) ? readHistoryBinding(historyBindings[index]) : undefined
        // Compact bindings for the active workspace file share the top-level disk baseline.
        if (binding !== undefined && binding.baseGraph === undefined && workspaceFilePath !== undefined
          && binding.workspaceFilePath === workspaceFilePath && binding.workspaceId === workspaceId) {
          binding = { ...binding, baseGraph }
        }
        history.push({ ...historyEntryFromGraphFile(graph), ...(binding === undefined ? {} : { binding }) })
      }
    }

    return {
      ...(typeof name === 'string' && name.trim() !== '' ? { name } : {}),
      ...(isGraphType(graphType) ? { graphType } : {}),
      dirty: dirty === true,
      ...(workspaceFilePath === undefined ? {} : { workspaceFilePath }),
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(writeCursor === undefined ? {} : { writeCursor }),
      ...(baseGraph === undefined ? {} : { baseGraph }),
      ...(history.length > 0 ? { history } : {}),
    }
  } catch {
    return undefined
  }
}

function preserveSelectionOnNodes(nextNodes: AnyGraphNode[], previousNodes: readonly AnyGraphNode[]): AnyGraphNode[] {
  const selectedIds = new Set(previousNodes.filter(node => node.selected === true).map(node => node.id))
  if (selectedIds.size === 0) return nextNodes
  return nextNodes.map(node => selectedIds.has(node.id) ? { ...node, selected: true } : node)
}

function preserveSelectionOnEdges(nextEdges: GraphEdge[], previousEdges: readonly GraphEdge[]): GraphEdge[] {
  const selectedIds = new Set(previousEdges.filter(edge => edge.selected === true).map(edge => edge.id))
  if (selectedIds.size === 0) return nextEdges
  return nextEdges.map(edge => selectedIds.has(edge.id) ? { ...edge, selected: true } : edge)
}

function basenameOfPath(filePath: string): string {
  const normalized = filePath.replaceAll('\\', '/')
  const slash = normalized.lastIndexOf('/')
  return slash >= 0 ? normalized.slice(slash + 1) : normalized
}

function isErrnoCode(error: unknown, code: string): boolean {
  if (error === null || typeof error !== 'object') return false
  return Reflect.get(error, 'code') === code
}

function isMissingWorkspaceGraphError(error: unknown): boolean {
  if (isErrnoCode(error, 'ENOENT')) return true
  if (error instanceof Error) {
    return error.message.includes('图文件不存在') || error.message.includes('ENOENT')
  }
  return false
}

function isHashMismatchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.message.includes('expected_hash') || error.message.includes('目标文件已存在')
}

function sameSelectionGraph(left: GraphSelectionState['graph'], right: GraphSelectionState['graph']): boolean {
  if (left.filePath !== right.filePath || left.workspaceId !== right.workspaceId) return false
  return (left.filePath !== undefined && left.workspaceId !== undefined) || left.name === right.name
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
  }

  private hydrate(fallbackFileName: string, key = this.storageKey): GraphSessionState {
    const stored = readStoredGraph(key)
    const storedMeta = readStoredMeta(`${key}:meta`)
    if (key === this.storageKey) {
      this.writeCursor = storedMeta?.writeCursor
      this.hasFlushedToStorage = stored !== undefined || storedMeta !== undefined
    }
    const initial = stored ?? emptyGraph()
    const graphType = storedMeta?.graphType ?? initial.graphType
    const documentMeta: GraphDocumentMeta = {
      ...(initial.name === undefined ? {} : { name: initial.name }),
      ...(graphType === undefined ? {} : { graphType }),
      ...(initial.parentGraph === undefined ? {} : { parentGraph: initial.parentGraph }),
      ...(initial.parentNodeId === undefined ? {} : { parentNodeId: initial.parentNodeId }),
      ...(initial.extra === undefined ? {} : { extra: initial.extra }),
    }
    const dirty = storedMeta?.dirty === true
    const baseGraph = storedMeta?.baseGraph ?? (dirty ? undefined : initial)
    const restoredHistory = storedMeta?.history ?? []

    return {
      nodes: toNodes(initial),
      edges: toEdges(initial),
      fileName: storedMeta?.name ?? initial.name ?? fallbackFileName,
      graphType,
      documentMeta,
      dirty,
      history: restoredHistory,
      future: [],
      fileHandle: undefined,
      baseGraph,
      syncedText: baseGraph !== undefined && !dirty ? JSON.stringify(baseGraph, null, 2) : '',
      syncGeneration: 0,
      workspaceFilePath: storedMeta?.workspaceFilePath,
      workspaceId: storedMeta?.workspaceId,
      lastWriteSha256: undefined,
      externalText: undefined,
      externalFileName: undefined,
      externalWorkspaceFilePath: undefined,
      externalWorkspaceId: undefined,
      externalSha256: undefined,
      externalFileHandle: undefined,
      conflictDetails: [],
      conflictPreview: undefined,
      status: stored === undefined ? undefined : { key: 'opened' },
    }
  }

  private fileStorageKey(workspaceId: string, path: string): string {
    return `${this.storageKey}:file:${workspaceId}:${path}`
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
    const { workspaceId, workspaceFilePath } = this.state
    if (workspaceId === undefined) return []
    const paths = new Set<string>()
    if (workspaceFilePath !== undefined) paths.add(workspaceFilePath)
    const prefix = this.fileStorageKey(workspaceId, '')
    try {
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index)
        if (key === null || !key.startsWith(prefix) || !/\.graph\.json$/iu.test(key)) continue
        const path = key.slice(prefix.length)
        if (isSafeRelativeSourcePath(path)) paths.add(path)
      }
    } catch {
      // The current file remains selectable when browser storage is disabled.
    }
    return [...paths].sort()
  }

  /** Recover the last manually positioned viewport of the active workspace file.
   * @returns Saved viewport coordinates and zoom factor, or `undefined` when unavailable.
   */
  workspaceViewport(): { x: number; y: number; zoom: number } | undefined {
    const { workspaceId, workspaceFilePath } = this.state
    if (workspaceId === undefined || workspaceFilePath === undefined) return undefined
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(`${this.fileStorageKey(workspaceId, workspaceFilePath)}:view`) ?? 'null')
      if (saved === null || typeof saved !== 'object' || !('x' in saved) || !('y' in saved) || !('zoom' in saved)) return undefined
      const { x, y, zoom } = saved
      if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)
        && typeof zoom === 'number' && Number.isFinite(zoom) && zoom > 0) return { x, y, zoom }
    } catch {
      // An unavailable or corrupt viewport does not block opening its graph.
    }
    return undefined
  }

  /** Store a changed viewport independently of the diagram contents and undo history.
   * @param viewport - Current pan and zoom after a user gesture.
   */
  rememberWorkspaceViewport(viewport: { x: number; y: number; zoom: number }): void {
    const { workspaceId, workspaceFilePath } = this.state
    if (workspaceId === undefined || workspaceFilePath === undefined) return
    try { localStorage.setItem(`${this.fileStorageKey(workspaceId, workspaceFilePath)}:view`, JSON.stringify(viewport)) }
    catch {
      // Position changes remain usable in the active canvas without storage.
    }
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
    const { workspaceId } = this.state
    if (workspaceId === undefined || !isSafeRelativeSourcePath(path)) return undefined
    if (path === this.state.workspaceFilePath) {
      const name = this.state.documentMeta.name?.trim() || this.state.fileName
      return {
        ...(name !== '' ? { name } : {}),
        ...(this.state.documentMeta.parentGraph === undefined ? {} : { parentGraph: this.state.documentMeta.parentGraph }),
        ...(this.state.documentMeta.parentNodeId === undefined ? {} : { parentNodeId: this.state.documentMeta.parentNodeId }),
      }
    }
    const key = this.fileStorageKey(workspaceId, path)
    const graph = readStoredGraph(key)
    const meta = readStoredMeta(`${key}:meta`)
    if (graph === undefined && meta === undefined) return undefined
    const name = meta?.name?.trim() || graph?.name?.trim()
    return {
      ...(name !== undefined && name !== '' ? { name } : {}),
      ...(graph?.parentGraph === undefined ? {} : { parentGraph: graph.parentGraph }),
      ...(graph?.parentNodeId === undefined ? {} : { parentNodeId: graph.parentNodeId }),
    }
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
    const currentFile = fromGraph(state.nodes, state.edges, state.fileName, state.documentMeta)
    localStorage.setItem(key, JSON.stringify(currentFile))
    let compactHistory = state.history
      .slice(-MAX_PERSISTED_HISTORY)
      .map(entry => ({
        graph: fromGraph(entry.nodes, entry.edges, entry.binding?.fileName ?? state.fileName, entry.meta),
        binding: entry.binding === undefined ? undefined : {
          fileName: entry.binding.fileName,
          workspaceFilePath: entry.binding.workspaceFilePath,
          workspaceId: entry.binding.workspaceId,
          ...(entry.binding.workspaceFilePath === state.workspaceFilePath && entry.binding.workspaceId === state.workspaceId
            ? {} : { baseGraph: entry.binding.baseGraph }),
        },
      }))
    let baseGraph = state.baseGraph
    const encoder = new TextEncoder()

    const buildMetaJson = (): string => JSON.stringify({
      name: state.fileName,
      ...(state.graphType === undefined ? {} : { graphType: state.graphType }),
      dirty: state.dirty,
      ...(state.workspaceFilePath === undefined ? {} : { workspaceFilePath: state.workspaceFilePath }),
      ...(state.workspaceId === undefined ? {} : { workspaceId: state.workspaceId }),
      ...(key !== this.storageKey || this.writeCursor === undefined ? {} : { writeCursor: this.writeCursor }),
      ...(baseGraph === undefined ? {} : { baseGraph }),
      ...(compactHistory.length > 0 ? {
        history: compactHistory.map(entry => entry.graph),
        historyBindings: compactHistory.map(entry => entry.binding),
      } : {}),
    })

    let metaJson = buildMetaJson()
    while (compactHistory.length > 0 && encoder.encode(metaJson).length > MAX_META_BYTES) {
      compactHistory = compactHistory.slice(1)
      metaJson = buildMetaJson()
    }
    if (baseGraph !== undefined && encoder.encode(metaJson).length > MAX_META_BYTES) {
      baseGraph = undefined
      metaJson = buildMetaJson()
    }

    localStorage.setItem(`${key}:meta`, metaJson)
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
    const cleanAgainstBase = binding.baseGraph !== undefined
      && (binding.syncedText !== '' || binding.workspaceFilePath !== undefined)
      && stableGraphEqual(restoredFile, binding.baseGraph)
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
    const cleanAgainstBase = binding.baseGraph !== undefined
      && (binding.syncedText !== '' || binding.workspaceFilePath !== undefined)
      && stableGraphEqual(restoredFile, binding.baseGraph)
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
      if (typeof localStorage !== 'undefined') {
        try {
          const oldViewKey = `${this.fileStorageKey(wsId, oldPath)}:view`
          const nextViewKey = `${this.fileStorageKey(wsId, payload.filePath)}:view`
          const savedView = localStorage.getItem(oldViewKey)
          if (savedView !== null) localStorage.setItem(nextViewKey, savedView)
          localStorage.removeItem(this.fileStorageKey(wsId, oldPath))
          localStorage.removeItem(oldViewKey)
          localStorage.removeItem(`${this.fileStorageKey(wsId, oldPath)}:meta`)
        } catch {
          // Storage unavailable; keep memory state authoritative.
        }
      }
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
    if (!isSafeRelativeSourcePath(path) || !/\.graph\.json$/iu.test(path)) throw new Error('Invalid workspace subgraph reference')
    signal.throwIfAborted()
    const startingGeneration = this.state.syncGeneration
    const file = await selectionResult(remote.readGraph(this.sessionId, path, signal))
    signal.throwIfAborted()
    if (this.state.syncGeneration !== startingGeneration) return
    const parsed = parseGraph(file.text)
    if (parsed === null) throw new Error('Invalid workspace subgraph file')
    const preferredName = parsed.name?.trim() || basenameOfPath(file.filePath)
    // Persist/clear any unbound dirty draft cleanly instead of 3-way merging it into an explicitly opened workspace file.
    if (this.state.workspaceId === undefined && this.state.dirty) {
      this.flush(true)
      if (file.workspaceId !== undefined) {
        const restored = this.restoreWorkspaceFileSnapshot(file.workspaceId, file.filePath, preferredName)
        if (restored !== undefined) {
          const localDraftName = restored.dirty ? restored.documentMeta.name?.trim() : undefined
          const resolvedName = localDraftName !== undefined && localDraftName !== '' ? localDraftName : preferredName
          this.state = { ...restored, fileName: resolvedName, syncGeneration: startingGeneration + 1 }
          this.documentEpoch += 1
          this.editRevision += 1
          this.fitRevision += 1
          const outcome = this.receiveExternalGraph(file.text, {
            fileName: resolvedName,
            workspaceFilePath: file.filePath,
            workspaceId: file.workspaceId,
            sha256: file.sha256,
          })
          if (outcome === 'noop') this.emit(true)
          return
        }
      }
      this.loadSynchronizedText(file.text, preferredName, {
        workspaceFilePath: file.filePath,
        ...(file.workspaceId === undefined ? {} : { workspaceId: file.workspaceId }),
        sha256: file.sha256,
        fileHandle: undefined,
      })
      return
    }
    if (file.workspaceId !== undefined && this.state.workspaceId !== undefined
      && this.isDifferentWorkspaceFile(file.filePath, file.workspaceId)) {
      this.saveCurrentFileSnapshot()
      this.flush(true)
      const saved = this.restoreWorkspaceFileSnapshot(file.workspaceId, file.filePath, preferredName)
      if (saved === undefined) {
        this.loadSynchronizedText(file.text, preferredName, { workspaceFilePath: file.filePath, workspaceId: file.workspaceId,
          sha256: file.sha256, fileHandle: undefined })
        return
      }
      const localDraftName = saved.dirty ? saved.documentMeta.name?.trim() : undefined
      const resolvedName = localDraftName !== undefined && localDraftName !== '' ? localDraftName : preferredName
      this.state = { ...saved, fileName: resolvedName, syncGeneration: startingGeneration + 1 }
      this.documentEpoch += 1
      this.editRevision += 1
      this.fitRevision += 1
      const outcome = this.receiveExternalGraph(file.text, {
        fileName: resolvedName, workspaceFilePath: file.filePath, workspaceId: file.workspaceId, sha256: file.sha256,
      })
      if (outcome === 'noop') this.emit(true)
      return
    }
    if (this.isDifferentWorkspaceFile(file.filePath, file.workspaceId)) {
      this.documentEpoch += 1
      this.editRevision += 1
      this.fitRevision += 1
    }
    const result = this.receiveExternalGraph(file.text, {
      fileName: preferredName, workspaceFilePath: file.filePath,
      ...(file.workspaceId === undefined ? {} : { workspaceId: file.workspaceId }),
      sha256: file.sha256, explicitOpen: true,
    })
    if (result === 'invalid') throw new Error('Invalid workspace subgraph file')
  }

  private async reconcileWorkspaceDisk(
    remote: GraphSelectionRemote,
    targetPath: string,
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly conflict: true } | { readonly conflict: false; readonly sha256: string | undefined }> {
    const readGraph = (remote as Partial<GraphSelectionRemote>).readGraph
    if (typeof readGraph !== 'function') {
      return { conflict: false, sha256: undefined }
    }
    const generationAtStart = this.state.syncGeneration
    let disk: GraphWorkspaceFilePayload
    try {
      disk = await selectionResult(readGraph.call(remote, this.sessionId, targetPath, signal))
    } catch (error: unknown) {
      if (signal?.aborted !== true && isMissingWorkspaceGraphError(error)) {
        return { conflict: false, sha256: undefined }
      }
      throw error
    }
    if (this.state.syncGeneration !== generationAtStart) {
      return { conflict: true }
    }
    if (disk.workspaceId !== workspaceId) {
      this.setStatus({ key: 'workspaceRebind' })
      return { conflict: true }
    }
    const parsedDisk = parseGraph(disk.text)
    const matchesBaseWhenUnsynced = this.state.syncedText === ''
      && this.state.baseGraph !== undefined
      && parsedDisk !== null
      && stableGraphEqual(this.state.baseGraph, parsedDisk)
    if (disk.text === this.state.syncedText || matchesBaseWhenUnsynced) {
      this.state = {
        ...this.state,
        workspaceFilePath: disk.filePath,
        lastWriteSha256: disk.sha256,
        ...(parsedDisk === null ? {} : { baseGraph: parsedDisk }),
        syncedText: disk.text,
      }
      return { conflict: false, sha256: disk.sha256 }
    }
    const outcome = this.receiveExternalGraph(disk.text, {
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
    const remote = options?.remote ?? this.activeRemote
    const targetPath = options?.filePath ?? this.state.workspaceFilePath
    const writeGraph = (remote as Partial<GraphSelectionRemote> | undefined)?.writeGraph
    if (remote === undefined || typeof writeGraph !== 'function' || targetPath === undefined || targetPath.trim() === '') {
      return { status: 'unavailable' }
    }
    if (this.state.externalText !== undefined) {
      this.setStatus({ key: this.state.conflictDetails.length > 0 ? 'externalConflict' : 'externalChange' })
      return { status: 'conflict' }
    }

    const readGraph = (remote as Partial<GraphSelectionRemote>).readGraph
    const sameBoundPath = targetPath === this.state.workspaceFilePath
    const workspaceId = sameBoundPath ? this.state.workspaceId : undefined
    if (sameBoundPath && workspaceId === undefined) {
      this.setStatus({ key: 'workspaceRebind' })
      return { status: 'conflict' }
    }
    let expectedHash = sameBoundPath ? this.state.lastWriteSha256 : undefined
    let probed = false

    try {
      if (expectedHash === undefined && workspaceId !== undefined && typeof readGraph === 'function') {
        probed = true
        const reconciled = await this.reconcileWorkspaceDisk(remote, targetPath, workspaceId, options?.signal)
        if (reconciled.conflict) return { status: 'conflict' }
        expectedHash = reconciled.sha256
      }

      const writeOnce = async (hash: string | undefined) => {
        const gen = this.state.syncGeneration
        const nodes = this.state.nodes
        const edges = this.state.edges
        const fileName = this.state.fileName
        const meta = this.state.documentMeta
        const text = JSON.stringify(fromGraph(nodes, edges, fileName, meta), null, 2)
        const payload = await selectionResult(writeGraph.call(remote, this.sessionId, targetPath, text, hash, workspaceId, options?.signal))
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
          const reconciled = await this.reconcileWorkspaceDisk(remote, targetPath, workspaceId, options?.signal)
          if (reconciled.conflict) return { status: 'conflict' }
          written = await writeOnce(reconciled.sha256)
        } else {
          throw error
        }
      }

      const { payload, gen, nodes, edges, fileName, meta } = written
      this.commitSavedSnapshot(
        payload,
        { syncGeneration: gen, nodes, edges, fileName, documentMeta: meta },
        options?.filePath !== undefined,
      )
      return { status: 'saved', payload }
    } catch (error: unknown) {
      if (!sameBoundPath && error instanceof Error && error.message.includes('目标文件已存在')) {
        this.setStatus({ key: 'workspaceTargetExists' })
        return { status: 'conflict' }
      }
      if (!(error instanceof DOMException && error.name === 'AbortError') && options?.signal?.aborted !== true) {
        const changedWorkspace = error instanceof Error && error.message.includes('工作目录')
        this.setStatus({ key: changedWorkspace ? 'workspaceRebind' : 'saveFailed' })
      }
      throw error
    }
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
    return incoming !== undefined && (this.state.workspaceFilePath !== incoming || this.state.workspaceId !== workspaceId)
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
    sourceInfo?: {
      readonly fileName?: string
      readonly workspaceFilePath?: string
      readonly workspaceId?: string
      readonly explicitOpen?: boolean
      readonly sha256?: string
      readonly fileHandle?: PickedFileHandle
      readonly acceptNonConflicting?: boolean
    },
  ): 'noop' | 'adopted' | 'merged' | 'conflict' | 'invalid' {
    const differentWorkspaceFile = this.isDifferentWorkspaceFile(sourceInfo?.workspaceFilePath, sourceInfo?.workspaceId)
    const localTarget = sourceInfo?.fileHandle !== undefined && sourceInfo.workspaceFilePath === undefined
    const nextWorkspaceBinding = localTarget ? NO_WORKSPACE_FILE : {
      workspaceFilePath: sourceInfo?.workspaceFilePath ?? this.state.workspaceFilePath,
      workspaceId: sourceInfo?.workspaceFilePath === undefined ? this.state.workspaceId : sourceInfo.workspaceId,
      lastWriteSha256: sourceInfo?.sha256 ?? this.state.lastWriteSha256,
    }
    const legacyBinding = this.state.workspaceFilePath !== undefined && this.state.workspaceId === undefined
      && sourceInfo?.workspaceId !== undefined && sourceInfo.explicitOpen !== true
    const hasPendingExternal = this.state.externalText !== undefined || this.state.conflictDetails.length > 0
    if (sourceInfo?.sha256 !== undefined) {
      if (sourceInfo.acceptNonConflicting !== true && hasPendingExternal
        && sourceInfo.workspaceFilePath === this.state.externalWorkspaceFilePath
        && sourceInfo.workspaceId === this.state.externalWorkspaceId
        && sourceInfo.sha256 === this.state.externalSha256) {
        return 'noop'
      }
      if (!differentWorkspaceFile && sourceInfo.sha256 === this.state.lastWriteSha256) {
        if (!hasPendingExternal || sourceInfo.workspaceFilePath !== this.state.externalWorkspaceFilePath) {
          return 'noop'
        }
        const parsedReverted = parseGraph(incomingText)
        const currentForRevert = fromGraph(
          this.state.nodes,
          this.state.edges,
          this.state.fileName,
          this.state.documentMeta,
        )
        const revertedMatchesCanvas = parsedReverted !== null && stableGraphEqual(currentForRevert, parsedReverted)
        this.state = {
          ...this.state,
          ...(sourceInfo.fileHandle === undefined ? {} : { fileHandle: sourceInfo.fileHandle }),
          ...(sourceInfo.workspaceFilePath === undefined ? {} : { workspaceFilePath: sourceInfo.workspaceFilePath }),
          ...(parsedReverted === null ? {} : {
            baseGraph: parsedReverted,
            syncedText: incomingText,
            dirty: !revertedMatchesCanvas,
          }),
          syncGeneration: this.state.syncGeneration + 1,
          externalText: undefined,
          externalFileName: undefined,
          externalWorkspaceFilePath: undefined,
          externalWorkspaceId: undefined,
          externalSha256: undefined,
          externalFileHandle: undefined,
          conflictDetails: [],
          conflictPreview: undefined,
          status: this.state.status?.key === 'externalConflict' || this.state.status?.key === 'externalChange'
            ? undefined
            : this.state.status,
        }
        this.emit(true)
        return 'noop'
      }
    }
    const incomingGraph = parseGraph(incomingText)
    if (incomingGraph === null) {
      return 'invalid'
    }
    const currentGraph = fromGraph(
      this.state.nodes,
      this.state.edges,
      this.state.fileName,
      this.state.documentMeta,
    )
    const matchesSyncedBaseline = !differentWorkspaceFile && (
      (this.state.syncedText !== '' && incomingText === this.state.syncedText)
      || (this.state.baseGraph !== undefined && stableGraphEqual(this.state.baseGraph, incomingGraph))
    )
    const matchesCurrentCanvas = !differentWorkspaceFile && stableGraphEqual(currentGraph, incomingGraph)
    if (matchesSyncedBaseline || matchesCurrentCanvas) {
      const nextDirty = !matchesCurrentCanvas
      const metadataChanged = (sourceInfo?.fileHandle !== undefined && sourceInfo.fileHandle !== this.state.fileHandle)
        || (sourceInfo?.workspaceFilePath !== undefined && sourceInfo.workspaceFilePath !== this.state.workspaceFilePath)
        || (sourceInfo?.sha256 !== undefined && sourceInfo.sha256 !== this.state.lastWriteSha256)
      const baselineChanged = incomingText !== this.state.syncedText || nextDirty !== this.state.dirty
      if (!hasPendingExternal && !metadataChanged && !baselineChanged) {
        return 'noop'
      }
      this.state = {
        ...this.state,
        ...(sourceInfo?.fileHandle === undefined ? {} : { fileHandle: sourceInfo.fileHandle }),
        ...nextWorkspaceBinding,
        baseGraph: incomingGraph,
        syncedText: incomingText,
        dirty: nextDirty,
        syncGeneration: this.state.syncGeneration + 1,
        externalText: undefined,
        externalFileName: undefined,
        externalWorkspaceFilePath: undefined,
        externalWorkspaceId: undefined,
        externalSha256: undefined,
        externalFileHandle: undefined,
        conflictDetails: [],
        conflictPreview: undefined,
        status: this.state.status?.key === 'externalConflict' || this.state.status?.key === 'externalChange'
          ? undefined
          : this.state.status,
      }
      this.emit(true)
      return 'noop'
    }

    const incomingFileName = sourceInfo?.fileName
      ?? (sourceInfo?.workspaceFilePath !== undefined ? basenameOfPath(sourceInfo.workspaceFilePath) : undefined)
      ?? incomingGraph.name

    // Clean canvas (including untouched starter graph): adopt incoming directly.
    if (!this.state.dirty && !legacyBinding) {
      const keepUndo = this.state.syncedText !== '' || this.state.history.length > 0
      const nextHistory = keepUndo
        ? [...this.state.history, this.snapshot()].slice(-MAX_MEMORY_HISTORY)
        : this.state.history
      const meta = metaFromGraph(incomingGraph)
      this.editRevision += 1
      this.fitRevision += 1
      this.state = {
        ...this.state,
        nodes: preserveSelectionOnNodes(toNodes(incomingGraph), this.state.nodes),
        edges: preserveSelectionOnEdges(toEdges(incomingGraph), this.state.edges),
        fileName: incomingFileName ?? this.state.fileName,
        graphType: incomingGraph.graphType,
        documentMeta: meta,
        dirty: false,
        history: nextHistory,
        future: [],
        ...(sourceInfo?.fileHandle !== undefined || differentWorkspaceFile ? { fileHandle: sourceInfo?.fileHandle } : {}),
        baseGraph: incomingGraph,
        syncedText: incomingText,
        syncGeneration: this.state.syncGeneration + 1,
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
      }
      this.emit(true)
      return 'adopted'
    }

    const base = this.state.baseGraph
    // A new workspace file has no disk ancestor. Keep all current local nodes, including edited starter nodes.
    const firstWorkspaceBinding = this.state.workspaceFilePath === undefined && this.state.fileHandle === undefined
      && sourceInfo?.workspaceFilePath !== undefined && base !== undefined
      && (stableGraphEqual(base, emptyGraph()) || (base.name === undefined && base.nodes.length === 0 && base.edges.length === 0))
    if (base !== undefined && (!differentWorkspaceFile || firstWorkspaceBinding)) {
      const ancestor = firstWorkspaceBinding ? { format: base.format, version: base.version, nodes: [], edges: [] } : base
      const local = firstWorkspaceBinding
        ? fromGraph(this.state.nodes, this.state.edges, undefined, this.state.documentMeta)
        : currentGraph
      const result = mergeGraphThreeWay(ancestor, local, incomingGraph)
      if (result.ok || sourceInfo?.acceptNonConflicting === true) {
        const preMerge = this.snapshot()
        const nextHistory = [...this.state.history, preMerge].slice(-MAX_MEMORY_HISTORY)
        const mergedMeta = metaFromGraph(result.merged)
        const stillDirty = !stableGraphEqual(result.merged, incomingGraph)
        const previousIds = new Set(this.state.nodes.map(node => node.id))
        if (result.merged.nodes.some(node => !previousIds.has(node.id))) this.fitRevision += 1
        this.state = {
          ...this.state,
          nodes: preserveSelectionOnNodes(toNodes(result.merged), this.state.nodes),
          edges: preserveSelectionOnEdges(toEdges(result.merged), this.state.edges),
          fileName: incomingFileName ?? this.state.fileName,
          graphType: result.merged.graphType,
          documentMeta: mergedMeta,
          dirty: stillDirty,
          history: nextHistory,
          future: [],
          ...(sourceInfo?.fileHandle === undefined ? {} : { fileHandle: sourceInfo.fileHandle }),
          baseGraph: incomingGraph,
          syncedText: incomingText,
          syncGeneration: this.state.syncGeneration + 1,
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
        }
        this.emit(true)
        return 'merged'
      }

      this.state = {
        ...this.state,
        externalText: incomingText,
        externalFileName: incomingFileName,
        externalWorkspaceFilePath: sourceInfo?.workspaceFilePath,
        externalWorkspaceId: sourceInfo?.workspaceId,
        externalSha256: sourceInfo?.sha256,
        externalFileHandle: sourceInfo?.fileHandle,
        conflictDetails: result.conflicts,
        conflictPreview: result.merged,
        status: { key: 'externalConflict' },
      }
      this.emit(false)
      return 'conflict'
    }

    this.state = {
      ...this.state,
      externalText: incomingText,
      externalFileName: incomingFileName,
      externalWorkspaceFilePath: sourceInfo?.workspaceFilePath,
      externalWorkspaceId: sourceInfo?.workspaceId,
      externalSha256: sourceInfo?.sha256,
      externalFileHandle: sourceInfo?.fileHandle,
      conflictDetails: [],
      conflictPreview: undefined,
      status: { key: 'externalChange' },
    }
    this.emit(false)
    return 'conflict'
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
      name: state.fileName,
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

  private persistBackgroundWorkspaceGraph(
    workspaceId: string,
    filePath: string,
    text: string,
    sha256: string,
  ): void {
    const incomingGraph = parseGraph(text)
    if (incomingGraph === null) return
    const displayName = incomingGraph.name?.trim() || basenameOfPath(filePath)
    const bgKey = this.fileStorageKey(workspaceId, filePath)
    const cached = this.fileSnapshots.get(bgKey)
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
          const baseSnapshot = cached ?? this.hydrate(displayName, bgKey)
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
            this.fileSnapshots.set(bgKey, nextSnapshot)
          }
          this.persistDraft(nextSnapshot, bgKey)
        }
      }
      return
    }
    const baseSnapshot = cached ?? this.hydrate(displayName, bgKey)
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
      this.fileSnapshots.set(bgKey, nextSnapshot)
    }
    this.persistDraft(nextSnapshot, bgKey)
  }

  private async applyHostWrite(remote: GraphSelectionRemote, event: GraphFileWriteEvent, signal: AbortSignal): Promise<void> {
    const { filePath, sha256, updatedAt, workspaceId, openInCanvas } = event
    const cursor = writeCursorOf(event)
    if (cursor !== undefined && this.writeCursor?.streamId === cursor.streamId && this.writeCursor.sequence >= cursor.sequence) return
    const key = cursor === undefined ? JSON.stringify([workspaceId, filePath, sha256, updatedAt]) : JSON.stringify(cursor)
    if (this.acceptedWrites.has(key)) return

    const targetsDifferentBoundFile = (
      (this.state.workspaceFilePath !== undefined && filePath !== this.state.workspaceFilePath)
      || (this.state.workspaceFilePath === undefined && this.state.fileHandle !== undefined)
      || (this.state.workspaceFilePath === undefined && this.state.fileHandle === undefined && openInCanvas === false)
    )

    // Never pass an unrelated file write into receiveExternalGraph or hijack the user's active canvas!
    if (targetsDifferentBoundFile && openInCanvas !== true) {
      if (
        workspaceId !== undefined
        && (this.fileSnapshots.get(this.fileStorageKey(workspaceId, filePath))?.dirty === true
          || readStoredMeta(`${this.fileStorageKey(workspaceId, filePath)}:meta`)?.dirty === true)
      ) {
        // Leave dirty archived draft intact so openLinkedWorkspaceGraph runs 3-way merge when next opened.
        this.rememberWrite(key, cursor)
        return
      }
      let bgRetries = 0
      const isAborted = (): boolean => signal.aborted
      while (!isAborted()) {
        let payload: GraphWorkspaceFilePayload
        try {
          payload = await selectionResult(remote.readGraph(this.sessionId, filePath, signal))
        } catch {
          const delay = WRITE_READ_RETRY_MS[bgRetries++]
          if (delay === undefined || !await waitForRetry(delay, signal)) return
          continue
        }
        if (isAborted()) return
        if (payload.filePath !== filePath || payload.sha256 !== sha256 || workspaceId !== payload.workspaceId) return
        this.rememberWrite(key, cursor)
        if (workspaceId !== undefined) {
          this.persistBackgroundWorkspaceGraph(workspaceId, filePath, payload.text, sha256)
        }
        return
      }
      return
    }

    let retries = 0
    const generation = this.state.syncGeneration
    const cancelled = (): boolean => signal.aborted
    while (!cancelled() && generation === this.state.syncGeneration) {
      const { externalText, externalWorkspaceFilePath, externalWorkspaceId, externalSha256,
        workspaceFilePath, lastWriteSha256 } = this.state
      if ((externalWorkspaceFilePath === filePath && externalWorkspaceId === workspaceId && externalSha256 === sha256)
        || ((externalText === undefined || externalWorkspaceFilePath !== filePath)
          && workspaceFilePath === filePath && this.state.workspaceId === workspaceId && lastWriteSha256 === sha256)) {
        this.rememberWrite(key, cursor)
        return
      }
      let payload: GraphWorkspaceFilePayload
      try { payload = await selectionResult(remote.readGraph(this.sessionId, filePath, signal)) }
      catch {
        const delay = WRITE_READ_RETRY_MS[retries++]
        if (delay === undefined || !await waitForRetry(delay, signal)) return
        continue
      }
      if (cancelled()) return
      // The file may have changed again, or a user may have switched the canvas while this read was in flight.
      if (generation !== this.state.syncGeneration || payload.filePath !== filePath || payload.sha256 !== sha256) return
      if (workspaceId !== payload.workspaceId) return
      this.rememberWrite(key, cursor)

      if (targetsDifferentBoundFile && openInCanvas === true) {
        const parsedIncoming = parseGraph(payload.text)
        if (parsedIncoming === null) return
        const liveViewport = this.viewportReader?.()
        if (liveViewport !== undefined) {
          this.rememberWorkspaceViewport(liveViewport)
        }
        this.saveCurrentFileSnapshot()
        this.flush(true)
        const displayName = parsedIncoming.name?.trim() || basenameOfPath(filePath)
        if (workspaceId !== undefined) {
          const saved = this.restoreWorkspaceFileSnapshot(workspaceId, filePath, displayName)
          if (saved !== undefined) {
            const localDraftName = saved.dirty ? saved.documentMeta.name?.trim() : undefined
            const resolvedName = localDraftName !== undefined && localDraftName !== '' ? localDraftName : displayName
            this.state = { ...saved, fileName: resolvedName, syncGeneration: this.state.syncGeneration + 1 }
            this.documentEpoch += 1
            this.editRevision += 1
            this.fitRevision += 1
            const switchedOutcome = this.receiveExternalGraph(payload.text, {
              fileName: resolvedName,
              workspaceFilePath: filePath,
              workspaceId,
              sha256,
            })
            if (switchedOutcome === 'noop') this.emit(true)
          } else {
            this.loadSynchronizedText(payload.text, displayName, {
              workspaceFilePath: filePath,
              workspaceId,
              sha256,
              fileHandle: undefined,
            })
          }
        } else {
          this.loadSynchronizedText(payload.text, displayName, {
            workspaceFilePath: filePath,
            sha256,
            fileHandle: undefined,
          })
        }
        for (const consumer of this.writeConsumers) {
          if (consumer.remote === remote && !cancelled()) consumer.onWrite?.(event)
        }
        return
      }

      const outcome = this.receiveExternalGraph(payload.text, {
        fileName: basenameOfPath(filePath), workspaceFilePath: filePath, sha256,
        ...(workspaceId === undefined ? {} : { workspaceId }),
      })
      if (outcome === 'adopted' || outcome === 'merged' || outcome === 'conflict') {
        for (const consumer of this.writeConsumers) {
          if (consumer.remote === remote && !cancelled()) consumer.onWrite?.(event)
        }
      }
      return
    }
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
