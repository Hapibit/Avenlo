/**
 * Real-data Session Aggregate Definition and view builder for the right-hand 4-section context card.
 * Accumulates outputs (file writes/edits + presented deliverables), memory activity
 * (recalled `<recalled_memory>` blocks / recall tool calls + successful memory writes),
 * and web sources (`web_search` / `web_fetch`), plus tracks live workspace knowledge counts.
 */
import { useEffect, useSyncExternalStore } from 'react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionEventLike } from '@deepseek-ai/dsh-api-session-controller/client'
import { isAppendSurfaceEvent } from '@deepseek-ai/dsh-session/surface'
import type {
  ConversationMatch,
  ConversationNodeContext,
  ConversationNodeDefinitionInput,
  ConversationViewDefinition,
  ConversationViewNode,
} from './contract/conversation.ts'
import { en } from './locales.ts'

/** View target for the per-Session context aggregate card. */
export const SESSION_AGGREGATE_TARGET = 'session-aggregate'
const SESSION_AGGREGATE_KIND = 'session-aggregate'

/** CustomEvent name dispatched to open the memory workbench for an aggregate entry. */
export const AVENLO_OPEN_MEMORY_ENTRY_EVENT = 'avenlo:open-memory-entry'
/** CustomEvent name dispatched to open the knowledge workbench for an aggregate entry. */
export const AVENLO_OPEN_KNOWLEDGE_ENTRY_EVENT = 'avenlo:open-knowledge-entry'
/** CustomEvent name publishing live workspace knowledge file counts per Session. */
export const AVENLO_KNOWLEDGE_STATUS_EVENT = 'avenlo:knowledge-status'
/** CustomEvent name dispatched to open the Subagent aside list from the aggregate card. */
export const AVENLO_OPEN_SUBAGENT_ASIDE_EVENT = 'avenlo:open-subagent-aside'
/** CustomEvent name dispatched to open the main Subagent view from the aggregate card. */
export const AVENLO_OPEN_SUBAGENT_MAIN_EVENT = 'avenlo:open-subagent-main'
/** CustomEvent name dispatched to open the right-sidebar Files panel from the aggregate card. */
export const AVENLO_OPEN_RIGHTBAR_FILES_EVENT = 'avenlo:open-rightbar-files'
/** CustomEvent name dispatched to collapse the Right Sidebar when opening the aggregate card. */
export const AVENLO_CLOSE_RIGHTBAR_EVENT = 'avenlo:close-rightbar'
/** CustomEvent name broadcasting Right Sidebar expansion state changes per Session. */
export const AVENLO_SIDEBAR_RIGHT_STATE_EVENT = 'avenlo:sidebar-right-state'

/** One deduplicated file output produced or presented during the Session. */
export interface SessionAggregateOutput {
  readonly path: string
  readonly name: string
  readonly seq: number
  readonly kind: 'file' | 'presented'
}

/** One web search source, fetched webpage, or workspace knowledge citation recorded during the Session. */
export interface SessionAggregateSourceItem {
  readonly key: string
  readonly title: string
  readonly url?: string | undefined
  readonly kind: 'search' | 'fetch' | 'knowledge'
  readonly seq: number
}

/** Immutable per-Session aggregate facts read by the right-hand context card. */
export interface SessionAggregateSnapshot {
  readonly outputs: readonly SessionAggregateOutput[]
  readonly memory: {
    readonly recalledCount: number
    readonly writtenCount: number
  }
  readonly sources: {
    readonly webSearchCount: number
    readonly webFetchCount: number
    readonly knowledgeCitationCount: number
    readonly items: readonly SessionAggregateSourceItem[]
  }
}

/** Empty snapshot used before any relevant events arrive. */
export const EMPTY_SESSION_AGGREGATE_SNAPSHOT: SessionAggregateSnapshot = {
  outputs: [],
  memory: { recalledCount: 0, writtenCount: 0 },
  sources: { webSearchCount: 0, webFetchCount: 0, knowledgeCitationCount: 0, items: [] },
}

function isSessionAggregateSnapshot(value: unknown): value is SessionAggregateSnapshot {
  return typeof value === 'object'
    && value !== null
    && Array.isArray(Reflect.get(value, 'outputs'))
    && typeof Reflect.get(value, 'memory') === 'object'
    && Reflect.get(value, 'memory') !== null
    && typeof Reflect.get(value, 'sources') === 'object'
    && Reflect.get(value, 'sources') !== null
}

/**
 * Safely read the `session-aggregate` view snapshot without polluting `ConversationViewSnapshotMap`.
 * @param views - Conversation view snapshot store or assembler exposing `get`.
 * @returns the current immutable aggregate snapshot, or `undefined` when unavailable.
 */
export function readSessionAggregateSnapshot(
  views: { readonly get: (target: never) => unknown },
): SessionAggregateSnapshot | undefined {
  const raw: unknown = Reflect.apply(views.get, views, [SESSION_AGGREGATE_TARGET])
  return isSessionAggregateSnapshot(raw) ? raw : undefined
}

type TrackedCallKind =
  | { readonly kind: 'output'; readonly paths: readonly string[] }
  | { readonly kind: 'memory-recall' }
  | { readonly kind: 'memory-write' }
  | { readonly kind: 'memory-review' }
  | { readonly kind: 'web-search'; readonly queries: readonly string[] }
  | { readonly kind: 'web-fetch'; readonly url?: string | undefined }
  | { readonly kind: 'kb-search'; readonly query?: string | undefined }
  | { readonly kind: 'kb-read'; readonly path?: string | undefined; readonly page?: number | undefined }

interface SessionAggregateState {
  readonly pendingCalls: ReadonlyMap<string, TrackedCallKind>
  readonly outputsByPath: ReadonlyMap<string, SessionAggregateOutput>
  readonly sourcesByKey: ReadonlyMap<string, SessionAggregateSourceItem>
  readonly recalledCount: number
  readonly writtenCount: number
  readonly webSearchCount: number
  readonly webFetchCount: number
  readonly snapshot: SessionAggregateSnapshot
}

interface SessionAggregateViewNode extends ConversationViewNode {
  readonly target: typeof SESSION_AGGREGATE_TARGET
  readonly data: SessionAggregateSnapshot
}

const MEMORY_RECALL_TOOLS = new Set(['avenlo_memory_search'])
const MEMORY_WRITE_TOOLS = new Set([
  'avenlo_memory_remember',
  'avenlo_memory_correct',
  'avenlo_recent_note',
  'avenlo_memory_draft',
])
const RECALLED_MEMORY_BLOCK_RE = /<recalled_memory>([\s\S]*?)<\/recalled_memory>/giu

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function basenameOfPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/gu, '/').replace(/\/+$/u, '')
  const index = normalized.lastIndexOf('/')
  return index >= 0 ? normalized.slice(index + 1) : normalized
}

function normalizePathKey(rawPath: string): string {
  return rawPath.replace(/\\/gu, '/').trim()
}

function safeHttpUrl(value: unknown): string | undefined {
  const text = nonEmptyString(value)
  if (text === null) return undefined
  try {
    const parsed = new URL(text)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.href
  } catch {
    // Ignore malformed or non-HTTP URLs.
  }
  return undefined
}

function displayTitleForUrl(url: string): string {
  try {
    const parsed = new URL(url)
    const path = parsed.pathname === '/' ? '' : parsed.pathname
    return `${parsed.hostname}${path}`
  } catch {
    return url
  }
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function parseLeadingJsonObject(text: string): Record<string, unknown> | null {
  const direct = parseJsonObject(text)
  if (direct !== null) return direct
  if (!text.startsWith('{')) return null
  const lastBrace = text.lastIndexOf('}')
  return lastBrace > 0 ? parseJsonObject(text.slice(0, lastBrace + 1)) : null
}

function parseToolArguments(raw: unknown): Record<string, unknown> | null {
  if (isRecord(raw)) return raw
  return typeof raw === 'string' ? parseJsonObject(raw) : null
}

function extractEditorPath(args: Readonly<Record<string, unknown>>): string | null {
  const targetPath = nonEmptyString(args.path)
  if (targetPath === null) return null
  switch (args.command) {
    case 'create':
      return typeof args.file_text === 'string' ? targetPath : null
    case 'str_replace':
      return typeof args.old_str === 'string' && args.old_str.length > 0 ? targetPath : null
    case 'insert':
      return typeof args.insert_line === 'number' && typeof args.new_str === 'string' ? targetPath : null
    default:
      return null
  }
}

function classifyToolCall(name: string, argsRaw: unknown): TrackedCallKind | null {
  if (MEMORY_RECALL_TOOLS.has(name)) return { kind: 'memory-recall' }
  if (MEMORY_WRITE_TOOLS.has(name)) return { kind: 'memory-write' }
  if (name === 'avenlo_memory_review') return { kind: 'memory-review' }
  const args = parseToolArguments(argsRaw)
  if (name === 'avenlo_memory_experience') {
    return args?.action === 'remember' ? { kind: 'memory-write' } : null
  }
  if (name === 'write') {
    const path = args === null ? null : nonEmptyString(args.file_path) ?? nonEmptyString(args.path)
    return path === null ? null : { kind: 'output', paths: [path] }
  }
  if (name === 'edit') {
    const path = args === null ? null : nonEmptyString(args.file_path) ?? nonEmptyString(args.path)
    return path === null ? null : { kind: 'output', paths: [path] }
  }
  if (name === 'str_replace_editor') {
    const path = args === null ? null : extractEditorPath(args)
    return path === null ? null : { kind: 'output', paths: [path] }
  }
  if (name === 'avenlo_graph_write') {
    const paths: string[] = []
    if (args !== null) {
      const path = nonEmptyString(args.path)
      if (path !== null) paths.push(path)
      const parentPath = nonEmptyString(args.parent_path)
      if (parentPath !== null && parentPath !== path) paths.push(parentPath)
    }
    return paths.length === 0 ? null : { kind: 'output', paths }
  }
  if (name === 'avenlo_graph_patch') {
    const path = args === null ? null : nonEmptyString(args.path)
    return path === null ? null : { kind: 'output', paths: [path] }
  }
  if (name === 'web_search') {
    const queries: string[] = []
    if (args !== null) {
      if (Array.isArray(args.queries)) {
        for (const item of args.queries) {
          const query = nonEmptyString(item)
          if (query !== null) queries.push(query)
        }
      } else {
        const single = nonEmptyString(args.query)
        if (single !== null) queries.push(single)
      }
    }
    return { kind: 'web-search', queries }
  }
  if (name === 'web_fetch') {
    const url = args === null ? undefined : safeHttpUrl(args.url)
    return { kind: 'web-fetch', url }
  }
  if (name === 'avenlo_kb_search') {
    const query = args === null ? undefined : nonEmptyString(args.query) ?? undefined
    return { kind: 'kb-search', query }
  }
  if (name === 'avenlo_kb_read') {
    const path = args === null ? undefined : nonEmptyString(args.path) ?? undefined
    const page = args !== null && typeof args.page === 'number' && Number.isInteger(args.page) && args.page > 0
      ? args.page
      : undefined
    return { kind: 'kb-read', path, page }
  }
  return null
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function countRecalledItemsInText(text: string): number {
  let count = 0
  let matchedBlock = false
  for (const match of text.matchAll(RECALLED_MEMORY_BLOCK_RE)) {
    matchedBlock = true
    const inner = (match[1] ?? '').trim()
    if (inner.length === 0) continue
    try {
      const parsed: unknown = JSON.parse(inner)
      if (Array.isArray(parsed)) {
        count += parsed.length
      } else if (isRecord(parsed)) {
        count += 1
      }
    } catch {
      const lines = inner
        .split(/\r?\n/u)
        .map(line => line.trim())
        .filter(line => line.length > 0)
      count += lines.length
    }
  }
  if (!matchedBlock) {
    const withoutXmlBlocks = text.replace(/<([\w:-]+)(?:\s[^>]*)?>[\s\S]*?<\/\1>/giu, '')
    const lines = withoutXmlBlocks
      .split(/\r?\n/u)
      .map(line => line.trim())
      .filter(line => line.length > 0 && !/^<\/?[\w:-]+>$/u.test(line))
    count += lines.length
  }
  return count
}

function countMemoryRecallToolResult(content: unknown, meta: unknown): number {
  if (isRecord(meta)) {
    for (const key of ['items', 'records', 'results', 'matches'] as const) {
      if (Array.isArray(meta[key])) return meta[key].length
    }
    if (typeof meta.count === 'number' && Number.isFinite(meta.count) && meta.count >= 0) {
      return Math.floor(meta.count)
    }
  }
  const text = extractTextFromContent(content).trim()
  if (text.length === 0 || text === '[]' || text === '无' || text === '- 无' || text === 'None') return 0
  try {
    const parsed: unknown = JSON.parse(text)
    if (Array.isArray(parsed)) return parsed.length
    if (isRecord(parsed)) {
      for (const key of ['items', 'records', 'results', 'matches'] as const) {
        if (Array.isArray(parsed[key])) return parsed[key].length
      }
      return 1
    }
  } catch {
    // Fall back to counting bullet / non-empty lines for plain text search responses.
  }
  const lines = text.split(/\r?\n/u).map(line => line.trim()).filter(line => line.length > 0)
  return lines.length > 0 ? lines.length : 0
}

function isNonCommittedMemoryWrite(content: unknown, meta: unknown): boolean {
  const checkObject = (obj: Readonly<Record<string, unknown>>): boolean => (
    obj.cancelled === true
    || obj.duplicate === true
    || obj.state === 'cancelled'
    || obj.state === 'rejected'
    || obj.state === 'draft'
  )
  if (isRecord(meta) && checkObject(meta)) return true
  const text = extractTextFromContent(content).trim()
  if (text.length === 0) return false
  const parsed = parseLeadingJsonObject(text)
  return parsed !== null && checkObject(parsed)
}

function countApprovedReviewItems(content: unknown, meta: unknown): number {
  if (isRecord(meta) && Array.isArray(meta.approve)) return meta.approve.length
  const text = extractTextFromContent(content).trim()
  if (text.length === 0) return 0
  const parsed = parseLeadingJsonObject(text)
  return parsed !== null && Array.isArray(parsed.approve) ? parsed.approve.length : 0
}

function formatKnowledgeCitationTitle(path: string, page?: number): string {
  const name = basenameOfPath(path)
  if (page === undefined || !Number.isInteger(page) || page <= 0) return name
  const params: Readonly<Record<string, string>> = { name, page: String(page) }
  return en['aggregate.sourcesKnowledgeCitationWithPage'].replace(
    /\{(name|page)\}/g,
    (_, token: string) => params[token] ?? '',
  )
}

function isStaleKnowledgeRead(content: unknown, meta: unknown): boolean {
  if (isRecord(meta) && meta.stale === true) return true
  const text = extractTextFromContent(content).trim()
  if (text.length === 0) return false
  const parsed = parseLeadingJsonObject(text)
  return parsed !== null && parsed.stale === true
}

function collectKnowledgeCitations(
  content: unknown,
  meta: unknown,
): readonly { readonly path: string; readonly page?: number | undefined }[] {
  const out: { readonly path: string; readonly page?: number | undefined }[] = []
  const seen = new Set<string>()
  const push = (rawPath: unknown, rawPage: unknown): void => {
    const path = nonEmptyString(rawPath)
    if (path === null) return
    const page = typeof rawPage === 'number' && Number.isInteger(rawPage) && rawPage > 0 ? rawPage : undefined
    const dedupe = `${normalizePathKey(path)}#${page ?? 0}`
    if (seen.has(dedupe)) return
    seen.add(dedupe)
    out.push({ path, page })
  }
  if (isRecord(meta)) {
    if (Array.isArray(meta.avenloKnowledgeCitations)) {
      for (const item of meta.avenloKnowledgeCitations) {
        if (isRecord(item)) push(item.path, item.page)
      }
    }
    if (Array.isArray(meta.avenloKnowledgePreviewCitations)) {
      for (const item of meta.avenloKnowledgePreviewCitations) {
        if (isRecord(item)) push(item.path, item.page)
      }
    }
  }
  if (out.length === 0) {
    const text = extractTextFromContent(content).trim()
    if (text.length > 0) {
      try {
        const parsed: unknown = JSON.parse(text)
        if (isRecord(parsed) && Array.isArray(parsed.hits)) {
          for (const hit of parsed.hits) {
            if (isRecord(hit)) push(hit.path, hit.page)
          }
        }
      } catch {
        // Ignore non-JSON knowledge search payloads.
      }
    }
  }
  return out
}

function buildSnapshot(state: Omit<SessionAggregateState, 'snapshot'>): SessionAggregateSnapshot {
  const outputs = [...state.outputsByPath.values()].sort((left, right) => right.seq - left.seq)
  const items = [...state.sourcesByKey.values()].sort((left, right) => right.seq - left.seq)
  const knowledgeCitationCount = items.reduce(
    (count, item) => count + (item.kind === 'knowledge' ? 1 : 0),
    0,
  )
  return {
    outputs,
    memory: {
      recalledCount: state.recalledCount,
      writtenCount: state.writtenCount,
    },
    sources: {
      webSearchCount: state.webSearchCount,
      webFetchCount: state.webFetchCount,
      knowledgeCitationCount,
      items,
    },
  }
}

function emptyState(): SessionAggregateState {
  return {
    pendingCalls: new Map(),
    outputsByPath: new Map(),
    sourcesByKey: new Map(),
    recalledCount: 0,
    writtenCount: 0,
    webSearchCount: 0,
    webFetchCount: 0,
    snapshot: EMPTY_SESSION_AGGREGATE_SNAPSHOT,
  }
}

function applyTrackedOutcome(
  previous: SessionAggregateState,
  tracked: TrackedCallKind,
  seq: number,
  content: unknown,
  meta: unknown,
): SessionAggregateState {
  switch (tracked.kind) {
    case 'output': {
      const metaPath = isRecord(meta) ? nonEmptyString(meta.path) : null
      const resolvedPaths = metaPath !== null && tracked.paths.length === 1 ? [metaPath] : tracked.paths
      const outputsByPath = new Map(previous.outputsByPath)
      let changed = false
      for (const rawPath of resolvedPaths) {
        const key = normalizePathKey(rawPath)
        const name = basenameOfPath(rawPath)
        if (key.length === 0 || name.length === 0) continue
        outputsByPath.set(key, { path: rawPath, name, seq, kind: 'file' })
        changed = true
      }
      if (!changed) return previous
      const next = { ...previous, outputsByPath }
      return { ...next, snapshot: buildSnapshot(next) }
    }
    case 'memory-recall': {
      const added = countMemoryRecallToolResult(content, meta)
      if (added <= 0) return previous
      const next = { ...previous, recalledCount: previous.recalledCount + added }
      return { ...next, snapshot: buildSnapshot(next) }
    }
    case 'memory-write': {
      if (isNonCommittedMemoryWrite(content, meta)) return previous
      const next = { ...previous, writtenCount: previous.writtenCount + 1 }
      return { ...next, snapshot: buildSnapshot(next) }
    }
    case 'memory-review': {
      const approved = countApprovedReviewItems(content, meta)
      if (approved <= 0) return previous
      const next = { ...previous, writtenCount: previous.writtenCount + approved }
      return { ...next, snapshot: buildSnapshot(next) }
    }
    case 'web-search': {
      const sourcesByKey = new Map(previous.sourcesByKey)
      let addedSources = 0
      if (isRecord(meta) && Array.isArray(meta.sources)) {
        for (const candidate of meta.sources) {
          if (!isRecord(candidate)) continue
          const url = safeHttpUrl(candidate.url)
          if (url === undefined) continue
          const title = nonEmptyString(candidate.title) ?? displayTitleForUrl(url)
          sourcesByKey.set(`url:${url}`, { key: `url:${url}`, title, url, kind: 'search', seq })
          addedSources += 1
        }
      }
      if (addedSources === 0) {
        for (const query of tracked.queries) {
          const key = `query:${query}`
          sourcesByKey.set(key, { key, title: query, kind: 'search', seq })
        }
      }
      const next = {
        ...previous,
        sourcesByKey,
        webSearchCount: previous.webSearchCount + 1,
      }
      return { ...next, snapshot: buildSnapshot(next) }
    }
    case 'web-fetch': {
      const url = (isRecord(meta) ? safeHttpUrl(meta.url) : undefined) ?? tracked.url
      const sourcesByKey = new Map(previous.sourcesByKey)
      if (url !== undefined) {
        sourcesByKey.set(`url:${url}`, {
          key: `url:${url}`,
          title: displayTitleForUrl(url),
          url,
          kind: 'fetch',
          seq,
        })
      }
      const next = {
        ...previous,
        sourcesByKey,
        webFetchCount: previous.webFetchCount + 1,
      }
      return { ...next, snapshot: buildSnapshot(next) }
    }
    case 'kb-search': {
      const citations = collectKnowledgeCitations(content, meta)
      if (citations.length === 0) return previous
      const sourcesByKey = new Map(previous.sourcesByKey)
      for (const citation of citations) {
        const key = `kb:${normalizePathKey(citation.path)}#${citation.page ?? 0}`
        sourcesByKey.set(key, {
          key,
          title: formatKnowledgeCitationTitle(citation.path, citation.page),
          kind: 'knowledge',
          seq,
        })
      }
      const next = {
        ...previous,
        sourcesByKey,
      }
      return { ...next, snapshot: buildSnapshot(next) }
    }
    case 'kb-read': {
      if (tracked.path === undefined || isStaleKnowledgeRead(content, meta)) return previous
      const sourcesByKey = new Map(previous.sourcesByKey)
      const key = `kb:${normalizePathKey(tracked.path)}#${tracked.page ?? 0}`
      sourcesByKey.set(key, {
        key,
        title: formatKnowledgeCitationTitle(tracked.path, tracked.page),
        kind: 'knowledge',
        seq,
      })
      const next = {
        ...previous,
        sourcesByKey,
      }
      return { ...next, snapshot: buildSnapshot(next) }
    }
  }
}

const MAX_PENDING_CALLS = 512

function applyEvent(previous: SessionAggregateState, event: SessionEventLike): SessionAggregateState {
  const type: string = event.type

  if (type === 'tool/call' && event.type === 'tool/call') {
    const classified = classifyToolCall(event.data.name, event.data.arguments)
    if (classified === null) return previous
    const pendingCalls = new Map(previous.pendingCalls)
    pendingCalls.set(String(event.data.callId), classified)
    while (pendingCalls.size > MAX_PENDING_CALLS) {
      const oldestKey = pendingCalls.keys().next().value
      if (oldestKey === undefined) break
      pendingCalls.delete(oldestKey)
    }
    return { ...previous, pendingCalls }
  }

  if (type === 'tool/result' && event.type === 'tool/result') {
    if (!isAppendSurfaceEvent(event)) return previous
    const callId = String(event.data.message.source.callId)
    const tracked = previous.pendingCalls.get(callId)
    if (tracked === undefined) return previous
    const pendingCalls = new Map(previous.pendingCalls)
    pendingCalls.delete(callId)
    const pruned = { ...previous, pendingCalls }
    if (event.data.message.isError === true) return pruned
    return applyTrackedOutcome(pruned, tracked, event.seq, event.data.message.content, event.data.meta)
  }

  if (type === 'tool/ptc-dispatch') {
    const data = (event as { readonly data?: unknown }).data
    if (!isRecord(data) || data.isError === true || typeof data.name !== 'string') return previous
    const tracked = classifyToolCall(data.name, data.arguments)
    if (tracked === null) return previous
    return applyTrackedOutcome(previous, tracked, event.seq, data.content, data.meta)
  }

  if (type === 'deliverables/presented') {
    const data = (event as { readonly data?: unknown }).data
    if (!isRecord(data) || !Array.isArray(data.files)) return previous
    const outputsByPath = new Map(previous.outputsByPath)
    let changed = false
    for (const file of data.files) {
      if (!isRecord(file)) continue
      const rawPath = nonEmptyString(file.path)
      if (rawPath === null) continue
      const key = normalizePathKey(rawPath)
      const name = basenameOfPath(rawPath)
      if (key.length === 0 || name.length === 0) continue
      outputsByPath.set(key, { path: rawPath, name, seq: event.seq, kind: 'presented' })
      changed = true
    }
    if (!changed) return previous
    const next = { ...previous, outputsByPath }
    return { ...next, snapshot: buildSnapshot(next) }
  }

  if (type === 'user/message' && event.type === 'user/message') {
    if (!isAppendSurfaceEvent(event)) return previous
    const source = event.data.source as { readonly kind?: unknown; readonly form?: unknown } | undefined
    const isRecallSource = source !== undefined && source.kind === 'avenlo-memory' && source.form === 'recall'
    if (!isRecallSource) return previous
    const text = extractTextFromContent(event.data.content)
    const added = countRecalledItemsInText(text)
    if (added <= 0) return previous
    const next = { ...previous, recalledCount: previous.recalledCount + added }
    return { ...next, snapshot: buildSnapshot(next) }
  }

  if (type === 'developer/message' && event.type === 'developer/message') {
    const message = event.data.message
    const source = message.source as { readonly kind?: unknown; readonly form?: unknown } | undefined
    const isRecallSource = source !== undefined && source.kind === 'avenlo-memory' && source.form === 'recall'
    if (!isRecallSource) return previous
    const text = extractTextFromContent(message.content)
    const added = countRecalledItemsInText(text)
    if (added <= 0) return previous
    const next = { ...previous, recalledCount: previous.recalledCount + added }
    return { ...next, snapshot: buildSnapshot(next) }
  }

  return previous
}

function matchSessionEvent(event: SessionEventLike): { readonly id: string; readonly role: 'start' } | null {
  const type: string = event.type
  if (type === 'tool/call' && event.type === 'tool/call') {
    return classifyToolCall(event.data.name, event.data.arguments) !== null
      ? { id: 'session', role: 'start' }
      : null
  }
  if (type === 'tool/result' && event.type === 'tool/result') {
    return isAppendSurfaceEvent(event) ? { id: 'session', role: 'start' } : null
  }
  if (type === 'tool/ptc-dispatch') {
    const data = (event as { readonly data?: unknown }).data
    return isRecord(data) && data.isError !== true && typeof data.name === 'string'
      && classifyToolCall(data.name, data.arguments) !== null
      ? { id: 'session', role: 'start' }
      : null
  }
  if (type === 'deliverables/presented') {
    return { id: 'session', role: 'start' }
  }
  if (type === 'user/message' && event.type === 'user/message') {
    if (!isAppendSurfaceEvent(event)) return null
    const source = event.data.source as { readonly kind?: unknown; readonly form?: unknown } | undefined
    return source !== undefined && source.kind === 'avenlo-memory' && source.form === 'recall'
      ? { id: 'session', role: 'start' }
      : null
  }
  if (type === 'developer/message' && event.type === 'developer/message') {
    const message = event.data.message
    const source = message.source as { readonly kind?: unknown; readonly form?: unknown } | undefined
    return source !== undefined && source.kind === 'avenlo-memory' && source.form === 'recall'
      ? { id: 'session', role: 'start' }
      : null
  }
  return null
}

/**
 * Non-exclusive Conversation Node Definition aggregating session outputs, memory recalls/writes,
 * and web sources into a single Session-scoped view node.
 */
export const sessionAggregateDefinition: ConversationNodeDefinitionInput<SessionAggregateState> = {
  kind: SESSION_AGGREGATE_KIND,
  target: SESSION_AGGREGATE_TARGET,
  match: {
    'tool/call': matchSessionEvent,
    'tool/result': matchSessionEvent,
    'tool/ptc-dispatch': matchSessionEvent,
    'deliverables/presented': matchSessionEvent,
    'user/message': matchSessionEvent,
    'developer/message': matchSessionEvent,
  },
  start: (_context, match) => applyEvent(emptyState(), match.event),
  update: (context, match: ConversationMatch) => applyEvent(context.state, match.event),
  publication: () => 'immediate',
  buildViewNode: (context: ConversationNodeContext<SessionAggregateState>): SessionAggregateViewNode | null => {
    const state = context.state
    if (state === undefined) return null
    const current = context.current.get(SESSION_AGGREGATE_TARGET) as SessionAggregateViewNode | null | undefined
    if (current !== null && current !== undefined && current.data === state.snapshot) {
      return current
    }
    return {
      key: context.key,
      kind: SESSION_AGGREGATE_KIND,
      id: context.id,
      target: SESSION_AGGREGATE_TARGET,
      data: state.snapshot,
    }
  },
}

/** View builder publishing the latest {@link SessionAggregateSnapshot} for each Session. */
export const sessionAggregateViewDefinition: ConversationViewDefinition<
  SessionAggregateViewNode,
  SessionAggregateSnapshot
> = {
  target: SESSION_AGGREGATE_TARGET,
  create() {
    let latest: SessionAggregateSnapshot = EMPTY_SESSION_AGGREGATE_SNAPSHOT
    return {
      empty: EMPTY_SESSION_AGGREGATE_SNAPSHOT,
      replace({ nodes }) {
        const node = nodes.at(-1)
        latest = node === undefined ? EMPTY_SESSION_AGGREGATE_SNAPSHOT : node.data
        return latest
      },
      apply({ upserts }) {
        const node = upserts.at(-1)
        if (node !== undefined) latest = node.data
        return latest
      },
    }
  },
}

/** Live per-session knowledge base file count reported by `ui-avenlo-knowledge`. */
export interface KnowledgeStatusRecord {
  readonly fileCount: number
  readonly ready: boolean
}

const knowledgeStatusStore = createSnapshotStore<Readonly<Record<string, KnowledgeStatusRecord>>>({})
let knowledgeListenerRefCount = 0
let detachKnowledgeListener: (() => void) | null = null

function handleKnowledgeStatusEvent(event: Event): void {
  const detail = (event as CustomEvent<{
    readonly sessionId?: unknown
    readonly fileCount?: unknown
    readonly ready?: unknown
  } | undefined>).detail
  if (!isRecord(detail) || typeof detail.sessionId !== 'string' || detail.sessionId.length === 0) return
  const fileCount = typeof detail.fileCount === 'number' && Number.isFinite(detail.fileCount) && detail.fileCount >= 0
    ? Math.floor(detail.fileCount)
    : 0
  const ready = detail.ready === true
  const current = knowledgeStatusStore.getSnapshot()
  const existing = current[detail.sessionId]
  if (existing !== undefined && existing.fileCount === fileCount && existing.ready === ready) return
  knowledgeStatusStore.set({
    ...current,
    [detail.sessionId]: { fileCount, ready },
  })
}

/**
 * Install a reference-counted window listener for `avenlo:knowledge-status`.
 * @returns Disposer releasing this caller's listener reference.
 */
export function installKnowledgeStatusBridge(): () => void {
  if (typeof window === 'undefined') return () => {}
  knowledgeListenerRefCount += 1
  if (detachKnowledgeListener === null) {
    window.addEventListener(AVENLO_KNOWLEDGE_STATUS_EVENT, handleKnowledgeStatusEvent)
    detachKnowledgeListener = () => {
      window.removeEventListener(AVENLO_KNOWLEDGE_STATUS_EVENT, handleKnowledgeStatusEvent)
    }
  }
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    knowledgeListenerRefCount = Math.max(0, knowledgeListenerRefCount - 1)
    if (knowledgeListenerRefCount === 0 && detachKnowledgeListener !== null) {
      detachKnowledgeListener()
      detachKnowledgeListener = null
    }
  }
}

/**
 * Read the live indexed knowledge file count for one Session.
 * @param sessionId - Target Session identifier.
 * @returns Latest indexed file count reported for `sessionId`.
 */
export function useKnowledgeFileCount(sessionId: string): number {
  useEffect(() => installKnowledgeStatusBridge(), [])
  return useSyncExternalStore(
    listener => knowledgeStatusStore.subscribe(listener),
    () => knowledgeStatusStore.getSnapshot()[sessionId]?.fileCount ?? 0,
  )
}

/** Test-only reset for the module-level knowledge status cache. */
export function resetKnowledgeStatusStoreForTests(): void {
  knowledgeStatusStore.set({})
}
