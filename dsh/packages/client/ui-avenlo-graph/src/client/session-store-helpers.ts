/**
 * Pure types, cloning/snapshot helpers, and `localStorage` hydration/persistence utilities
 * shared by `GraphSessionStore` and its workspace synchronization helpers.
 */
import type {
  GraphSelectionState,
  GraphWorkspaceFilePayload,
} from '@deepseek-ai/dsh-avenlo-graph/types'
import { isPlainRecord, pickDefined } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import {
  emptyGraph, fromGraph, isGraphType, isSafeRelativeSourcePath, parseGraph, toEdges, toNodes,
  type AnyGraphNode, type GraphDocumentMeta, type GraphEdge, type GraphFile, type GraphType,
} from './graph.ts'
import type { GraphKey } from './locales.ts'
import { stableGraphEqual, type GraphMergeConflict } from './merge.ts'
import type { GraphSelectionRemote } from './selection-remote.ts'

/** Writable stream returned by `FileSystemFileHandle.createWritable()`. */
export interface WritableFile {
  write(data: string): Promise<void>
  close(): Promise<void>
  abort?(reason?: unknown): Promise<void>
}

/** Minimal browser `FileSystemFileHandle` contract used by open/save/poll. */
export interface PickedFileHandle {
  readonly name: string
  getFile(): Promise<File>
  createWritable(): Promise<WritableFile>
}

/** Document binding metadata captured alongside one undo/redo history snapshot. */
export type GraphHistoryBinding = Pick<GraphSessionState,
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
/** Maximum UTF-8 byte budget allocated to a persisted `:meta` record. */
export const MAX_META_BYTES = 256 * 1024
/** Bounded exponential reconnect delays (ms) for Host write/selection streams. */
export const WRITE_WATCH_RETRY_MS = [250, 500, 1000, 2000] as const
/** Short retry delays (ms) when reading a freshly written workspace graph file. */
export const WRITE_READ_RETRY_MS = [100, 250] as const
/** Maximum deduplicated write/selection replay tokens retained in memory. */
export const WRITE_REPLAY_LIMIT = 64
/** Cleared workspace file binding fields applied when detaching from a workspace file. */
export const NO_WORKSPACE_FILE = {
  workspaceFilePath: undefined,
  workspaceId: undefined,
  lastWriteSha256: undefined,
}

/** Cleared external/conflict recovery fields applied whenever local graph state settles. */
export const NO_EXTERNAL_GRAPH = {
  externalText: undefined,
  externalFileName: undefined,
  externalWorkspaceFilePath: undefined,
  externalWorkspaceId: undefined,
  externalSha256: undefined,
  externalFileHandle: undefined,
  conflictDetails: [] as readonly GraphMergeConflict[],
  conflictPreview: undefined,
}

/** Monotonic cursor identifying one Host graph write stream position. */
export interface WriteCursor {
  readonly streamId: string
  readonly sequence: number
}

/** Validated `:meta` record hydrated from `localStorage`. */
export interface PersistedMetaRecord {
  readonly name?: string
  readonly graphType?: GraphType
  readonly dirty: boolean
  readonly workspaceFilePath?: string
  readonly workspaceId?: string
  readonly writeCursor?: WriteCursor
  readonly baseGraph?: GraphFile
  readonly history?: readonly GraphHistoryEntry[]
}

/**
 * Parse a monotonic Host write stream cursor from an untrusted object.
 * @param value - Raw candidate record or event.
 * @returns Validated cursor, or `undefined` when absent/malformed.
 */
export function writeCursorOf(value: unknown): WriteCursor | undefined {
  if (!isPlainRecord(value)) return undefined
  const { streamId, sequence } = value
  return typeof streamId === 'string' && streamId.length > 0 && typeof sequence === 'number'
    && Number.isSafeInteger(sequence) && sequence > 0 ? { streamId, sequence } : undefined
}

/**
 * Validate a 64-character lowercase SHA-256 hex workspace identifier.
 * @param value - Candidate workspace identity.
 * @returns Normalized workspace ID or `undefined`.
 */
export function workspaceIdentity(value: unknown): string | undefined {
  return typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value) ? value : undefined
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

function cloneNodeData<T extends AnyGraphNode['data']>(data: T): T {
  const cloned = { ...data } as T & {
    attributes?: string[]
    methods?: string[]
    participants?: string[]
    messages?: string[]
    sources?: { label: string }[]
    carried?: AnyGraphNode['data']['carried']
  }
  if (Array.isArray(cloned.attributes)) cloned.attributes = [...cloned.attributes]
  if (Array.isArray(cloned.methods)) cloned.methods = [...cloned.methods]
  if (Array.isArray(cloned.participants)) cloned.participants = [...cloned.participants]
  if (Array.isArray(cloned.messages)) cloned.messages = [...cloned.messages]
  if (Array.isArray(cloned.sources)) cloned.sources = cloned.sources.map(src => ({ ...src }))
  if (cloned.carried !== undefined) cloned.carried = cloneCarriedFields(cloned.carried)
  return cloned
}

/**
 * Deep-clone canvas nodes, edges, and document metadata for undo/redo snapshots.
 * @param nodes - Current canvas nodes.
 * @param edges - Current canvas edges.
 * @param meta - Current document metadata.
 * @returns Cloned immutable history entry.
 */
export function cloneHistoryEntry(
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

/**
 * Check whether two node or edge lists have the exact same ordered sequence of selected IDs.
 * @param prev - Previous items.
 * @param next - Next items.
 * @returns `true` when selection membership and order are unchanged.
 */
export function sameSelectedIds<T extends { readonly id: string; readonly selected?: boolean | undefined }>(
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

/**
 * Determine whether two history entries represent the same graph state and document binding.
 * @param left - First history entry.
 * @param right - Second history entry.
 * @returns `true` when both snapshots are structurally identical.
 */
export function sameHistorySnapshot(left: GraphHistoryEntry, right: GraphHistoryEntry): boolean {
  const { binding: leftBinding, ...leftGraph } = left
  const { binding: rightBinding, ...rightGraph } = right
  if (leftBinding !== undefined && rightBinding !== undefined
    && (leftBinding.workspaceFilePath !== rightBinding.workspaceFilePath || leftBinding.workspaceId !== rightBinding.workspaceId
      || leftBinding.fileName !== rightBinding.fileName || leftBinding.fileHandle !== rightBinding.fileHandle)) return false
  return JSON.stringify(leftGraph) === JSON.stringify(rightGraph)
}

/**
 * Extract document metadata fields from a parsed {@link GraphFile}.
 * @param graph - Validated graph document.
 * @returns Document metadata with omitted optional keys preserved cleanly.
 */
export function metaFromGraph(graph: GraphFile): GraphDocumentMeta {
  return {
    ...(graph.name === undefined ? {} : { name: graph.name }),
    ...(graph.graphType === undefined ? {} : { graphType: graph.graphType }),
    ...(graph.parentGraph === undefined ? {} : { parentGraph: graph.parentGraph }),
    ...(graph.parentNodeId === undefined ? {} : { parentNodeId: graph.parentNodeId }),
    ...(graph.extra === undefined ? {} : { extra: graph.extra }),
  }
}

/**
 * Convert a parsed {@link GraphFile} into an undo/redo history snapshot.
 * @param graph - Validated graph document.
 * @returns History entry containing converted React Flow nodes, edges, and metadata.
 */
export function historyEntryFromGraphFile(graph: GraphFile): GraphHistoryEntry {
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
  if (!isPlainRecord(candidate)) return undefined
  const fileName = candidate.fileName
  if (typeof fileName !== 'string' || fileName.trim() === '' || fileName.length > 512) return undefined
  const path = candidate.workspaceFilePath
  const workspaceId = workspaceIdentity(candidate.workspaceId)
  if (path !== undefined && (typeof path !== 'string' || path.length > 1024 || /(^[\\/]|[:\0]|(?:^|[\\/])\.\.(?:[\\/]|$))/u.test(path))) {
    return undefined
  }
  const baseGraph = parseValidatedGraphObject(candidate.baseGraph)
  // Cross-restart writes must acquire the current disk hash again.
  return { fileName, fileHandle: undefined, workspaceFilePath: path, workspaceId, lastWriteSha256: undefined, baseGraph, syncedText: '' }
}

/**
 * Read and validate a persisted `.graph.json` document from `localStorage`.
 * @param storageKey - Target `localStorage` key.
 * @returns Parsed graph document or `undefined` when absent or invalid.
 */
export function readStoredGraph(storageKey: string): GraphFile | undefined {
  try {
    const raw = localStorage.getItem(storageKey)
    if (raw === null) return undefined
    return parseGraph(raw) ?? undefined
  } catch (error: unknown) {
    reportStorageFallback('readStoredGraph', error)
    return undefined
  }
}

/**
 * Read and validate a persisted `:meta` record from `localStorage`.
 * @param metaKey - Target `localStorage` metadata key.
 * @returns Parsed metadata record or `undefined` when absent or malformed.
 */
export function readStoredMeta(metaKey: string): PersistedMetaRecord | undefined {
  try {
    const raw = localStorage.getItem(metaKey)
    if (raw === null) return undefined
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainRecord(parsed)) return undefined
    const {
      name,
      graphType,
      dirty,
      workspaceFilePath: rawWorkspaceFilePath,
      workspaceId: rawWorkspaceId,
      writeCursor: rawWriteCursor,
      baseGraph: rawBase,
      history: rawHistory,
      historyBindings,
    } = parsed
    const workspaceFilePath = typeof rawWorkspaceFilePath === 'string' && rawWorkspaceFilePath.trim() !== ''
      ? rawWorkspaceFilePath
      : undefined
    const workspaceId = workspaceIdentity(rawWorkspaceId)
    const writeCursor = writeCursorOf(rawWriteCursor)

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
        history.push({ ...historyEntryFromGraphFile(graph), ...pickDefined({ binding }) })
      }
    }

    return {
      dirty: dirty === true,
      ...pickDefined({
        name: typeof name === 'string' && name.trim() !== '' ? name : undefined,
        graphType: isGraphType(graphType) ? graphType : undefined,
        workspaceFilePath,
        workspaceId,
        writeCursor,
        baseGraph,
        history: history.length > 0 ? history : undefined,
      }),
    }
  } catch (error: unknown) {
    reportStorageFallback('readStoredMeta', error)
    return undefined
  }
}

/**
 * Re-apply currently selected node IDs onto a freshly converted node list.
 * @param nextNodes - Incoming React Flow nodes.
 * @param previousNodes - Existing React Flow nodes.
 * @returns Nodes with prior selection preserved where IDs still exist.
 */
export function preserveSelectionOnNodes(nextNodes: AnyGraphNode[], previousNodes: readonly AnyGraphNode[]): AnyGraphNode[] {
  const selectedIds = new Set(previousNodes.filter(node => node.selected === true).map(node => node.id))
  if (selectedIds.size === 0) return nextNodes
  return nextNodes.map(node => selectedIds.has(node.id) ? { ...node, selected: true } : node)
}

/**
 * Re-apply currently selected edge IDs onto a freshly converted edge list.
 * @param nextEdges - Incoming React Flow edges.
 * @param previousEdges - Existing React Flow edges.
 * @returns Edges with prior selection preserved where IDs still exist.
 */
export function preserveSelectionOnEdges(nextEdges: GraphEdge[], previousEdges: readonly GraphEdge[]): GraphEdge[] {
  const selectedIds = new Set(previousEdges.filter(edge => edge.selected === true).map(edge => edge.id))
  if (selectedIds.size === 0) return nextEdges
  return nextEdges.map(edge => selectedIds.has(edge.id) ? { ...edge, selected: true } : edge)
}

/**
 * Extract the final path segment from a POSIX or Windows path string.
 * @param filePath - Raw file path.
 * @returns Final segment basename.
 */
export function basenameOfPath(filePath: string): string {
  const normalized = filePath.replaceAll('\\', '/')
  const slash = normalized.lastIndexOf('/')
  return slash >= 0 ? normalized.slice(slash + 1) : normalized
}

function isErrnoCode(error: unknown, code: string): boolean {
  if (error === null || typeof error !== 'object') return false
  return Reflect.get(error, 'code') === code
}

/**
 * Check whether an error indicates a workspace graph file does not exist yet on disk.
 * @param error - Caught error value.
 * @returns `true` for `ENOENT` or localized missing-file Host errors.
 */
export function isMissingWorkspaceGraphError(error: unknown): boolean {
  if (isErrnoCode(error, 'ENOENT')) return true
  if (error instanceof Error) {
    return error.message.includes('图文件不存在') || error.message.includes('ENOENT')
  }
  return false
}

/**
 * Check whether an error indicates an optimistic CAS hash mismatch during `writeGraph`.
 * @param error - Caught error value.
 * @returns `true` when the Host rejected the write due to stale `expected_hash` or existing file.
 */
export function isHashMismatchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.message.includes('expected_hash') || error.message.includes('目标文件已存在')
}

/**
 * Compare two selection graph identities to determine whether they refer to the same document.
 * @param left - First graph identity.
 * @param right - Second graph identity.
 * @returns `true` when both identify the same workspace file or unbound graph name.
 */
export function sameSelectionGraph(left: GraphSelectionState['graph'], right: GraphSelectionState['graph']): boolean {
  if (left.filePath !== right.filePath || left.workspaceId !== right.workspaceId) return false
  return (left.filePath !== undefined && left.workspaceId !== undefined) || left.name === right.name
}

/**
 * Compute the per-workspace-file `localStorage` key nested beneath a session's storage key.
 * @param storageKey - Session primary storage key.
 * @param workspaceId - Validated workspace identity.
 * @param path - Workspace-relative `.graph.json` path.
 * @returns Namespaced `localStorage` key for that workspace file.
 */
export function fileStorageKeyOf(storageKey: string, workspaceId: string, path: string): string {
  return `${storageKey}:file:${workspaceId}:${path}`
}

/**
 * Check whether a graph matches the untouched built-in starter sample graph (ignoring default fallback names).
 * @param graph - Candidate graph document.
 * @param fallbackFileName - Optional localized fallback title to ignore during comparison.
 * @returns `true` when nodes, edges, and non-default metadata are identical to {@link emptyGraph}.
 */
export function isUntouchedStarterGraph(graph: GraphFile, fallbackFileName?: string): boolean {
  const { name, ...rest } = graph
  if (
    name !== undefined
    && name !== fallbackFileName
    && name !== '未命名图'
    && name !== 'Untitled graph'
    && name !== 'graph'
  ) {
    return false
  }
  return stableGraphEqual(rest, emptyGraph())
}

/**
 * Hydrate a {@link GraphSessionState} from `localStorage` for a primary session or archived file key.
 * @param fallbackFileName - Default display title when no stored name exists.
 * @param key - Storage key to hydrate from.
 * @param primaryStorageKey - Session primary storage key (only primary records return cursor/flush flags).
 * @returns Hydrated state along with primary stream cursor and storage-presence indicator.
 */
export function hydrateGraphSessionState(
  fallbackFileName: string,
  key: string,
  primaryStorageKey: string,
): {
  readonly state: GraphSessionState
  readonly writeCursor: WriteCursor | undefined
  readonly hasFlushedToStorage: boolean
} {
  const stored = readStoredGraph(key)
  const storedMeta = readStoredMeta(`${key}:meta`)
  const writeCursor = key === primaryStorageKey ? storedMeta?.writeCursor : undefined
  const hasFlushedToStorage = key === primaryStorageKey
    ? (stored !== undefined || storedMeta !== undefined)
    : false
  const initial = stored ?? emptyGraph()
  const graphType = storedMeta?.graphType ?? initial.graphType
  const documentMeta: GraphDocumentMeta = {
    ...(initial.name === undefined ? {} : { name: initial.name }),
    ...(graphType === undefined ? {} : { graphType }),
    ...(initial.parentGraph === undefined ? {} : { parentGraph: initial.parentGraph }),
    ...(initial.parentNodeId === undefined ? {} : { parentNodeId: initial.parentNodeId }),
    ...(initial.extra === undefined ? {} : { extra: initial.extra }),
  }
  const restoredHistory = storedMeta?.history ?? []
  const untouchedStarter = stored !== undefined
    && storedMeta?.workspaceFilePath === undefined
    && restoredHistory.length === 0
    && isUntouchedStarterGraph(stored, fallbackFileName)
  const dirty = untouchedStarter ? false : storedMeta?.dirty === true
  const baseGraph = storedMeta?.baseGraph ?? (dirty ? undefined : initial)

  return {
    writeCursor,
    hasFlushedToStorage,
    state: {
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
      ...NO_EXTERNAL_GRAPH,
      status: stored === undefined || untouchedStarter ? undefined : { key: 'opened' },
    },
  }
}

/**
 * Serialize a graph state and its size-bounded `:meta` envelope into `localStorage`.
 * @param state - State snapshot to persist.
 * @param key - Target storage key.
 * @param primaryStorageKey - Session primary storage key (receives `writeCursor`).
 * @param writeCursor - Latest acknowledged Host write stream cursor.
 */
export function persistGraphDraft(
  state: GraphSessionState,
  key: string,
  primaryStorageKey: string,
  writeCursor: WriteCursor | undefined,
): void {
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
    ...(key !== primaryStorageKey || writeCursor === undefined ? {} : { writeCursor }),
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
 * List sorted safe workspace-relative `.graph.json` draft paths stored for `workspaceId`.
 * @param storageKey - Session primary storage key.
 * @param workspaceId - Active workspace ID.
 * @param workspaceFilePath - Currently open workspace file path, if any.
 * @returns Sorted workspace-relative graph paths.
 */
export function listStoredWorkspaceGraphPaths(
  storageKey: string,
  workspaceId: string | undefined,
  workspaceFilePath: string | undefined,
): string[] {
  if (workspaceId === undefined) return []
  const paths = new Set<string>()
  if (workspaceFilePath !== undefined) paths.add(workspaceFilePath)
  const prefix = fileStorageKeyOf(storageKey, workspaceId, '')
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index)
      if (key === null || !key.startsWith(prefix) || !/\.graph\.json$/iu.test(key)) continue
      const path = key.slice(prefix.length)
      if (isSafeRelativeSourcePath(path)) paths.add(path)
    }
  } catch (error: unknown) {
    reportStorageFallback('listStoredWorkspaceGraphPaths', error)
  }
  return [...paths].sort()
}

/** Report non-storage/non-JSON unexpected errors without disturbing restricted browser contexts. */
export function reportStorageFallback(context: string, error: unknown): void {
  if (
    error instanceof SyntaxError
    || error instanceof ReferenceError
    || (typeof DOMException !== 'undefined' && error instanceof DOMException)
  ) {
    return
  }
  console.debug(`[avenlo-graph] ${context}:`, error instanceof Error ? error.message : String(error))
}

/** Report unexpected non-abort errors from optional background graph watches or clipboard/file calls. */
export function reportOptionalGraphError(context: string, error: unknown, signal?: AbortSignal): void {
  if (signal?.aborted) return
  if (
    (error instanceof Error || (typeof DOMException !== 'undefined' && error instanceof DOMException))
    && error.name === 'AbortError'
  ) {
    return
  }
  console.debug(`[avenlo-graph] ${context}:`, error instanceof Error ? error.message : String(error))
}

/**
 * Read a persisted React Flow viewport for a bound workspace graph file.
 * @param storageKey - Session primary storage key.
 * @param workspaceId - Active workspace ID.
 * @param workspaceFilePath - Active workspace graph path.
 * @returns Finite viewport `{ x, y, zoom }` or `undefined`.
 */
export function readStoredWorkspaceViewport(
  storageKey: string,
  workspaceId: string | undefined,
  workspaceFilePath: string | undefined,
): { x: number; y: number; zoom: number } | undefined {
  if (workspaceId === undefined || workspaceFilePath === undefined) return undefined
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(`${fileStorageKeyOf(storageKey, workspaceId, workspaceFilePath)}:view`) ?? 'null')
    if (saved === null || typeof saved !== 'object' || !('x' in saved) || !('y' in saved) || !('zoom' in saved)) return undefined
    const { x, y, zoom } = saved
    if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)
      && typeof zoom === 'number' && Number.isFinite(zoom) && zoom > 0) return { x, y, zoom }
  } catch (error: unknown) {
    reportStorageFallback('readStoredWorkspaceViewport', error)
  }
  return undefined
}

/**
 * Persist a React Flow viewport for a bound workspace graph file.
 * @param storageKey - Session primary storage key.
 * @param workspaceId - Active workspace ID.
 * @param workspaceFilePath - Active workspace graph path.
 * @param viewport - Pan and zoom coordinates.
 */
export function writeStoredWorkspaceViewport(
  storageKey: string,
  workspaceId: string | undefined,
  workspaceFilePath: string | undefined,
  viewport: { x: number; y: number; zoom: number },
): void {
  if (workspaceId === undefined || workspaceFilePath === undefined) return
  try { localStorage.setItem(`${fileStorageKeyOf(storageKey, workspaceId, workspaceFilePath)}:view`, JSON.stringify(viewport)) }
  catch (error: unknown) {
    reportStorageFallback('writeStoredWorkspaceViewport', error)
  }
}

/**
 * Read cached hierarchy/title metadata for a workspace graph file from live state or `localStorage`.
 * @param storageKey - Session primary storage key.
 * @param state - Current session graph state.
 * @param path - Workspace-relative `.graph.json` path.
 * @returns Cached `{ name?, parentGraph?, parentNodeId? }` or `undefined`.
 */
export function peekStoredWorkspaceGraphMeta(
  storageKey: string,
  state: GraphSessionState,
  path: string,
): {
  readonly name?: string
  readonly parentGraph?: string
  readonly parentNodeId?: string
} | undefined {
  const { workspaceId } = state
  if (workspaceId === undefined || !isSafeRelativeSourcePath(path)) return undefined
  if (path === state.workspaceFilePath) {
    const name = state.documentMeta.name?.trim() || state.fileName
    return {
      ...(name !== '' ? { name } : {}),
      ...(state.documentMeta.parentGraph === undefined ? {} : { parentGraph: state.documentMeta.parentGraph }),
      ...(state.documentMeta.parentNodeId === undefined ? {} : { parentNodeId: state.documentMeta.parentNodeId }),
    }
  }
  const key = fileStorageKeyOf(storageKey, workspaceId, path)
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
 * Move persisted viewport entries and clear stale draft keys after a Host workspace rename.
 * @param storageKey - Session primary storage key.
 * @param workspaceId - Owning workspace ID.
 * @param oldPath - Previous workspace-relative file path.
 * @param nextPath - Committed new workspace-relative file path.
 */
export function migrateWorkspaceRenameStorage(
  storageKey: string,
  workspaceId: string,
  oldPath: string,
  nextPath: string,
): void {
  if (typeof localStorage === 'undefined') return
  try {
    const oldBaseKey = fileStorageKeyOf(storageKey, workspaceId, oldPath)
    const oldViewKey = `${oldBaseKey}:view`
    const nextViewKey = `${fileStorageKeyOf(storageKey, workspaceId, nextPath)}:view`
    const savedView = localStorage.getItem(oldViewKey)
    if (savedView !== null) localStorage.setItem(nextViewKey, savedView)
    localStorage.removeItem(oldBaseKey)
    localStorage.removeItem(oldViewKey)
    localStorage.removeItem(`${oldBaseKey}:meta`)
  } catch (error: unknown) {
    reportStorageFallback('migrateWorkspaceRenameStorage', error)
  }
}

/**
 * Strip leading directories and `.graph.json`/`.json` suffixes from a graph filename or path.
 * @param raw - Raw filename or relative path.
 * @returns Trimmed stem without graph extensions.
 */
export function stripGraphExt(raw: string): string {
  return raw.replace(/^.*\//u, '').replace(/\.graph\.json$/iu, '').replace(/\.json$/iu, '').trim()
}

/**
 * Detect whether a stem is an auto-generated `session-*` or UUID identifier rather than a human title.
 * @param value - Candidate graph stem or name.
 * @returns `true` if `value` matches a legacy session slug or UUID.
 */
export function isLegacySessionSlug(value: string): boolean {
  const trimmed = value.trim()
  return /^session-[a-z0-9_-]{8,}$/iu.test(trimmed)
    || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(trimmed)
}

/**
 * Resolve a readable graph display title while hiding legacy UUID/session filenames.
 * @param metaName - Explicit `name` from graph metadata.
 * @param fileName - Current store filename.
 * @param filePath - Workspace-relative file path when bound.
 * @param sessionFallback - Localized fallback label.
 * @returns Display title suitable for headers, breadcrumbs, and menus.
 */
export function friendlyGraphTitle(
  metaName: string | undefined,
  fileName: string,
  filePath: string | undefined,
  sessionFallback: string,
): string {
  const trimmedMeta = metaName?.trim()
  if (trimmedMeta !== undefined && trimmedMeta !== '' && !isLegacySessionSlug(stripGraphExt(trimmedMeta))) {
    return trimmedMeta
  }
  const fromFileName = stripGraphExt(fileName)
  if (fromFileName !== '' && !isLegacySessionSlug(fromFileName)) {
    return fromFileName
  }
  if (filePath !== undefined) {
    const fromPath = stripGraphExt(filePath)
    if (fromPath !== '' && !isLegacySessionSlug(fromPath)) return fromPath
  }
  return sessionFallback
}

/**
 * Write UTF-8 text atomically to a browser `FileSystemFileHandle`, aborting the swap stream
 * if `write()` or `close()` fails so temporary `.crswap` locks are never leaked on Windows.
 * @param handle - Target browser file handle.
 * @param content - Serialized `.graph.json` text.
 */
export async function writeFileAtomicHandle(handle: PickedFileHandle, content: string): Promise<void> {
  const writable = await handle.createWritable()
  try {
    await writable.write(content)
    await writable.close()
  } catch (error) {
    if (typeof writable.abort === 'function') {
      try {
        await writable.abort(error)
      } catch (abortErr: unknown) {
        console.warn('graph-sync: writable.abort failed', abortErr)
      }
    }
    throw error
  }
}
