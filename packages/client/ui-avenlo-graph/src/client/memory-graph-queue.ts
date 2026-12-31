/**
 * Module-level buffered event queue and projection adapters for `avenlo:project-memory-graph`.
 * Ensures memory topology projections survive sidebar cold starts with zero first-hop event loss
 * and supports both `{ graph, title }` and cross-package `{ records, title }` CustomEvent payloads.
 */
import { projectMemoriesToGraph } from '@deepseek-ai/dsh-avenlo-graph/memory-projection'
import type {
  AvenloGraphDocument,
  MemoryProjectionEntryDto,
  MemoryProjectionRelationDto,
  ProjectMemoriesToGraphOptions,
} from '@deepseek-ai/dsh-avenlo-graph/types'
import { isEdgeKind, parseGraph, type GraphFile } from './graph.ts'
import { zh } from './locales.ts'
import { projectMemoryRecordStudyFields } from './memory-projection-client.ts'
import type { GraphSessionStore } from './session-store.ts'
import { reportOptionalGraphError } from './session-store-helpers.ts'

/** Window custom-event dispatched to project a memory topology snapshot onto the live graph workbench. */
export const MEMORY_GRAPH_PROJECT_EVENT = 'avenlo:project-memory-graph'

/** Maximum number of unread memory projections buffered prior to `GraphTab` mount. */
export const MAX_PENDING_MEMORY_GRAPHS = 10

const MAX_MEMORY_TAGS = 16

const STALE_MEMORY_STATUSES: ReadonlySet<string> = new Set([
  'stale_suspect',
  'needs_reverify',
  'expired',
  'superseded',
  'invalidated',
  'deleted',
])

/** Event payload emitted on {@link MEMORY_GRAPH_PROJECT_EVENT} and stored in the pending projection queue. */
export interface MemoryGraphProjectEventDetail {
  readonly graph: GraphFile
  readonly title: string
}

const isNonArrayRecord = (value: unknown): value is Record<string, unknown> => (
  typeof value === 'object' && value !== null && !Array.isArray(value)
)

const cleanString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const collapsed = value.replaceAll(/\s+/gu, ' ').trim()
  return collapsed.length > 0 ? collapsed : undefined
}

const normalizePositiveEpochMs = (numeric: number): number | undefined => {
  if (!Number.isFinite(numeric) || numeric <= 0 || numeric > Number.MAX_SAFE_INTEGER) return undefined
  if (numeric >= 1e9 && numeric < 1e10) return numeric * 1000
  if (numeric >= 1e11 && numeric <= 9_999_999_999_999_999) return numeric
  return undefined
}

const parseTimestampMs = (raw: unknown): number | undefined => {
  if (typeof raw === 'number') {
    return normalizePositiveEpochMs(raw)
  }
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  if (/^[+-]?\d+$/u.test(trimmed)) {
    if (trimmed.startsWith('-')) return undefined
    return normalizePositiveEpochMs(Number(trimmed))
  }
  const parsed = Date.parse(trimmed)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

const hasSupersededMarker = (rawValue: unknown): boolean => {
  if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim()
    return trimmed.length > 0 && trimmed !== '0'
  }
  if (typeof rawValue === 'number') return Number.isFinite(rawValue) && rawValue > 0
  if (typeof rawValue === 'bigint') return rawValue > 0n
  if (rawValue instanceof Date) return Number.isFinite(rawValue.getTime()) && rawValue.getTime() > 0
  return false
}

const normalizeTags = (rawTags: unknown): readonly string[] | undefined => {
  if (!Array.isArray(rawTags)) return undefined
  const out: string[] = []
  for (const tag of rawTags) {
    const clean = cleanString(tag)
    if (clean !== undefined) out.push(clean)
    if (out.length >= MAX_MEMORY_TAGS) break
  }
  return out.length > 0 ? out : undefined
}

const normalizeRelations = (raw: Record<string, unknown>): readonly MemoryProjectionRelationDto[] | undefined => {
  const explicit = raw.relations
  const out: MemoryProjectionRelationDto[] = []
  const seen = new Set<string>()
  const pushRel = (targetId: string, kind?: MemoryProjectionRelationDto['kind'], label?: string): void => {
    const dedup = `${targetId}\u0000${kind ?? ''}\u0000${label ?? ''}`
    if (seen.has(dedup)) return
    seen.add(dedup)
    out.push({
      targetId,
      ...(kind === undefined ? {} : { kind }),
      ...(label === undefined ? {} : { label }),
    })
  }
  if (Array.isArray(explicit)) {
    for (const item of explicit) {
      if (!isNonArrayRecord(item)) continue
      const targetId = cleanString(item.targetId)
      if (targetId === undefined) continue
      const label = cleanString(item.label)
      const kind = isEdgeKind(item.kind) ? item.kind : undefined
      pushRel(targetId, kind, label)
    }
    return out.length > 0 ? out : undefined
  }
  const replaces = cleanString(raw.replaces)
  if (replaces !== undefined) pushRel(replaces, 'dependency')
  if (Array.isArray(raw.derivedFrom)) {
    for (const ref of raw.derivedFrom) {
      const targetId = cleanString(ref)
      if (targetId !== undefined) pushRel(targetId, 'aggregation')
    }
  }
  if (Array.isArray(raw.merge)) {
    for (const ref of raw.merge) {
      const targetId = cleanString(ref)
      if (targetId !== undefined) pushRel(targetId, 'association')
    }
  }
  return out.length > 0 ? out : undefined
}

/**
 * Evaluate whether a raw `MemoryRecord` or DTO record is genuinely stale.
 * `mastery === 'mastered' | 'resolved'` indicates learner/task completion, never staleness.
 * @param raw - Raw memory record or projection DTO object.
 * @param nowMs - Reference epoch timestamp in milliseconds (defaults to `Date.now()`).
 * @returns `true` only when explicit `stale`, lifecycle `status`, or `validTo`/`expiresAt` indicates staleness.
 */
export function isMemoryRecordStale(raw: Record<string, unknown>, nowMs: number = Date.now()): boolean {
  if (typeof raw.stale === 'boolean') return raw.stale
  const status = cleanString(raw.status)?.toLowerCase()
  if (status !== undefined && STALE_MEMORY_STATUSES.has(status)) return true
  if (cleanString(raw.trustTier)?.toLowerCase() === 'stale') return true
  if (hasSupersededMarker(raw.supersededAt)) return true
  const validToMs = parseTimestampMs(raw.validTo)
  if (validToMs !== undefined && validToMs <= nowMs) return true
  const expiresAtMs = parseTimestampMs(raw.expiresAt)
  if (expiresAtMs !== undefined && expiresAtMs <= nowMs) return true
  return false
}

/**
 * Normalize either pre-shaped {@link MemoryProjectionEntryDto} items or raw `MemoryRecord`
 * payloads dispatched across packages into validated {@link MemoryProjectionEntryDto} entries.
 * @param rawRecords - Arbitrary array payload from `avenlo:project-memory-graph`.
 * @param nowMs - Optional reference epoch timestamp in milliseconds for `validTo`/`expiresAt` checks.
 * @returns Validated projection entry DTOs.
 */
export function normalizeMemoryRecordsToDtos(rawRecords: unknown, nowMs: number = Date.now()): MemoryProjectionEntryDto[] {
  if (!Array.isArray(rawRecords)) return []
  const entries: MemoryProjectionEntryDto[] = []
  for (const raw of rawRecords) {
    if (!isNonArrayRecord(raw)) continue
    const id = cleanString(raw.id)
    const text = cleanString(raw.text)
    if (id === undefined || text === undefined) continue
    const scene = cleanString(raw.scene)
    const topic = cleanString(raw.topic) ?? cleanString(raw.kind)
    const tags = normalizeTags(raw.tags)
    const trustTier = cleanString(raw.trustTier)
    const stale = isMemoryRecordStale(raw, nowMs)
    const beliefState = isNonArrayRecord(raw.beliefState) ? raw.beliefState : undefined
    const updatedAt = parseTimestampMs(raw.updatedAt)
      ?? parseTimestampMs(beliefState?.updatedAt)
      ?? parseTimestampMs(raw.createdAt)
    const source = isNonArrayRecord(raw.source) ? raw.source : undefined
    const sourceLabel = cleanString(raw.sourceLabel) ?? cleanString(source?.detail)
    const relations = normalizeRelations(raw)
    const studyFields = projectMemoryRecordStudyFields(raw, nowMs)
    entries.push({
      id,
      text,
      ...(scene === undefined ? {} : { scene }),
      ...(topic === undefined ? {} : { topic }),
      ...(tags === undefined ? {} : { tags }),
      ...(trustTier === undefined ? {} : { trustTier }),
      ...(stale ? { stale: true } : {}),
      ...(relations === undefined ? {} : { relations }),
      ...(updatedAt === undefined ? {} : { updatedAt }),
      ...(sourceLabel === undefined ? {} : { sourceLabel }),
      ...studyFields,
    })
  }
  return entries
}

/** Convert an {@link AvenloGraphDocument} into a client-side {@link GraphFile}. */
export function toClientGraphFile(doc: AvenloGraphDocument): GraphFile {
  return {
    format: doc.format,
    version: doc.version,
    name: doc.name,
    graphType: doc.graphType,
    nodes: doc.nodes.map((node) => {
      const existingExtra = isNonArrayRecord(Reflect.get(node, 'extra'))
        ? (Reflect.get(node, 'extra') as Record<string, unknown>)
        : undefined
      const mergedExtra = node.memoryMeta !== undefined
        ? { ...(existingExtra ?? {}), memoryMeta: node.memoryMeta }
        : existingExtra
      return {
        id: node.id,
        label: node.label,
        x: node.x,
        y: node.y,
        ...(node.description === undefined ? {} : { description: node.description }),
        ...(node.width === undefined ? {} : { width: node.width }),
        ...(node.height === undefined ? {} : { height: node.height }),
        ...(node.parentId === undefined ? {} : { parentId: node.parentId }),
        ...(node.kind === undefined ? {} : { kind: node.kind }),
        ...(node.shape === undefined ? {} : { shape: node.shape }),
        ...(node.color === undefined ? {} : { color: node.color }),
        ...(node.certainty === undefined ? {} : { certainty: node.certainty }),
        ...(node.collapsed === undefined ? {} : { collapsed: node.collapsed }),
        ...(node.sources === undefined ? {} : { sources: [...node.sources] }),
        ...(mergedExtra === undefined ? {} : { extra: mergedExtra }),
      }
    }),
    edges: doc.edges.map(edge => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      ...(edge.label === undefined ? {} : { label: edge.label }),
      ...(edge.edgeKind === undefined ? {} : { edgeKind: edge.edgeKind }),
    })),
  }
}

/**
 * Project plain memory snapshot DTOs into an undoable client {@link GraphFile} with compound
 * scene/topic frames and collision-free layout.
 */
export function buildMemoryGraphDocument(
  entries: readonly MemoryProjectionEntryDto[],
  options: ProjectMemoriesToGraphOptions = {},
): GraphFile {
  const projected = projectMemoriesToGraph(entries, {
    ...options,
    name: options.name ?? zh.memoryGraphTitle,
    defaultSceneLabel: options.defaultSceneLabel ?? zh.memoryGraphDefaultScene,
    untitledNodeLabel: options.untitledNodeLabel ?? zh.memoryGraphUntitledNode,
  })
  return toClientGraphFile(projected)
}

function isAvenloGraphDoc(value: AvenloGraphDocument | GraphFile): value is AvenloGraphDocument {
  return value.nodes.some(node => 'memoryMeta' in node)
}

/** Resolve a pre-projected document or raw memory DTO entries into a client {@link GraphFile}. */
export function resolveMemoryGraphInput(
  input: {
    readonly document?: AvenloGraphDocument | GraphFile | undefined
    readonly entries?: readonly MemoryProjectionEntryDto[] | undefined
    readonly options?: ProjectMemoriesToGraphOptions | undefined
  },
): GraphFile {
  if (input.document !== undefined) {
    return isAvenloGraphDoc(input.document)
      ? toClientGraphFile(input.document)
      : input.document
  }
  return buildMemoryGraphDocument(input.entries ?? [], input.options)
}

const isMemoryEntryList = (
  value: readonly MemoryProjectionEntryDto[] | AvenloGraphDocument | GraphFile,
): value is readonly MemoryProjectionEntryDto[] => Array.isArray(value)

/** Load projected memory topology directly into a live {@link GraphSessionStore} preserving undo history. */
export function applyMemorySnapshotToStore(
  store: Pick<GraphSessionStore, 'replaceWithGraph'>,
  input: readonly MemoryProjectionEntryDto[] | AvenloGraphDocument | GraphFile,
  options: ProjectMemoriesToGraphOptions = {},
): GraphFile {
  const graph = isMemoryEntryList(input)
    ? buildMemoryGraphDocument(input, options)
    : resolveMemoryGraphInput({ document: input, options })
  store.replaceWithGraph(graph, graph.name ?? options.name ?? zh.memoryGraphTitle, {
    key: 'memoryGraphLoaded',
  })
  return graph
}

/** Dispatch a memory topology snapshot onto the live workbench via {@link MEMORY_GRAPH_PROJECT_EVENT}. */
export function dispatchMemoryGraphProjection(
  input: readonly MemoryProjectionEntryDto[] | AvenloGraphDocument | GraphFile,
  options: ProjectMemoriesToGraphOptions & { readonly openGraphTab?: boolean | undefined } = {},
): GraphFile {
  const graph = isMemoryEntryList(input)
    ? buildMemoryGraphDocument(input, options)
    : resolveMemoryGraphInput({ document: input, options })
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    const title = graph.name ?? options.name ?? zh.memoryGraphTitle
    window.dispatchEvent(new CustomEvent<MemoryGraphProjectEventDetail>(MEMORY_GRAPH_PROJECT_EVENT, {
      detail: { graph, title },
    }))
    if (options.openGraphTab === true) {
      window.dispatchEvent(new CustomEvent('avenlo:open-graph-tab'))
    }
  }
  return graph
}

function trySerializeGraphPayload(rawGraph: unknown): string | undefined {
  try {
    return JSON.stringify(rawGraph)
  } catch (error: unknown) {
    reportOptionalGraphError('serialize memory graph projection payload failed', error)
    return undefined
  }
}

/**
 * Extract and validate a {@link MemoryGraphProjectEventDetail} from a DOM `CustomEvent`.
 * Accepts both `{ graph, title? }` and cross-package `{ records, title? }` details.
 */
export function readMemoryGraphProjectEvent(event: Event): MemoryGraphProjectEventDetail | undefined {
  if (!('detail' in event)) return undefined
  const detail: unknown = Reflect.get(event, 'detail')
  if (!isNonArrayRecord(detail)) return undefined
  const rawTitle = cleanString(Reflect.get(detail, 'title'))
  const rawGraph: unknown = Reflect.get(detail, 'graph')
  if (isNonArrayRecord(rawGraph)) {
    const serialized = trySerializeGraphPayload(rawGraph)
    if (serialized === undefined) return undefined
    const parsed = parseGraph(serialized)
    if (parsed === null) return undefined
    const title = rawTitle ?? parsed.name ?? zh.memoryGraphTitle
    return { graph: parsed, title }
  }
  const rawRecords: unknown = Reflect.get(detail, 'records') ?? Reflect.get(detail, 'entries')
  if (!Array.isArray(rawRecords)) return undefined
  const dtos = normalizeMemoryRecordsToDtos(rawRecords)
  if (dtos.length === 0) return undefined
  const title = rawTitle ?? zh.memoryGraphTitle
  const graph = buildMemoryGraphDocument(dtos, { name: title })
  return { graph, title: graph.name ?? title }
}

const pendingMemoryGraphs: MemoryGraphProjectEventDetail[] = []
const queueListeners = new Set<() => void>()
let windowQueueInstalled = false
let standaloneMemoryGraphActive = false

function emitQueueChange(): void {
  for (const listener of [...queueListeners]) {
    try {
      listener()
    } catch (error: unknown) {
      console.warn(
        '[avenlo-graph] memory graph queue subscriber failed:',
        error instanceof Error ? error.message : String(error),
      )
    }
  }
}

/** Record that the standalone session-less `GraphPanel` surface has consumed a memory projection. */
export function markStandaloneMemoryGraphActive(): void {
  standaloneMemoryGraphActive = true
}

/** Check whether the standalone session-less `GraphPanel` already holds a projected memory graph. */
export function hasStandaloneMemoryGraph(): boolean {
  return standaloneMemoryGraphActive
}

/** Enqueue a validated memory graph projection payload into the bounded FIFO buffer. */
export function enqueuePendingMemoryGraph(payload: MemoryGraphProjectEventDetail): void {
  pendingMemoryGraphs.push(payload)
  while (pendingMemoryGraphs.length > MAX_PENDING_MEMORY_GRAPHS) {
    pendingMemoryGraphs.shift()
  }
  emitQueueChange()
}

/** Drain and return all buffered memory graph projection payloads in FIFO order. */
export function consumePendingMemoryGraphs(): readonly MemoryGraphProjectEventDetail[] {
  if (pendingMemoryGraphs.length === 0) return []
  return pendingMemoryGraphs.splice(0, pendingMemoryGraphs.length)
}

/** Check whether at least one memory graph projection payload awaits mounting. */
export function hasPendingMemoryGraphs(): boolean {
  return pendingMemoryGraphs.length > 0
}

/** Subscribe to arrivals of buffered memory graph projection events. */
export function subscribePendingMemoryGraphs(listener: () => void): () => void {
  queueListeners.add(listener)
  return () => { queueListeners.delete(listener) }
}

/** Clear buffered memory projections (primarily for deterministic unit test isolation). */
export function resetPendingMemoryGraphs(): void {
  pendingMemoryGraphs.length = 0
  standaloneMemoryGraphActive = false
}

function handleWindowProjectMemoryGraph(event: Event): void {
  const payload = readMemoryGraphProjectEvent(event)
  if (payload === undefined) return
  enqueuePendingMemoryGraph(payload)
}

/** Ensure the module-level `avenlo:project-memory-graph` window buffer listener is registered once. */
export function ensureMemoryGraphQueueInstalled(): void {
  if (windowQueueInstalled) return
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  window.addEventListener(MEMORY_GRAPH_PROJECT_EVENT, handleWindowProjectMemoryGraph)
  windowQueueInstalled = true
}

ensureMemoryGraphQueueInstalled()
