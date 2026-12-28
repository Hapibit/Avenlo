/**
 * Durable per-Session memory activity projection (`avenloMemoryActivity`).
 * Folds the complete Session log from `seq = 0` (checkpointed in `session_projcache`)
 * so reopening a long or compacted Session preserves exact recall/write counts in the UI.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tool-registry-ptc/types'
import { isAppendSurfaceEvent, type SessionEvent } from '@deepseek-ai/dsh-session'
import { z } from 'zod'

/** Wire and persisted-cache projection key for per-Session memory activity counts. */
export const MEMORY_ACTIVITY_PROJECTION_KEY = 'avenloMemoryActivity'

/** Client-visible summary of memory recalls and committed writes across one Session. */
export interface MemoryActivityView {
  readonly recalledCount: number
  readonly writtenCount: number
}

/** In-flight native tool call categories awaiting their paired `tool/result`. */
export type MemoryActivityPendingKind = 'memory-recall' | 'memory-write' | 'memory-review'

/** Plain-JSON durable fold state persisted by `ctx.sessionProjections`. */
export interface MemoryActivityProjectionState {
  readonly recalledCount: number
  readonly writtenCount: number
  readonly pendingCalls: Readonly<Record<string, MemoryActivityPendingKind>>
  readonly view: MemoryActivityView
}

const MAX_PENDING_CALLS = 128

const MEMORY_RECALL_TOOLS: ReadonlySet<string> = new Set(['avenlo_memory_search'])
const MEMORY_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'avenlo_memory_remember',
  'avenlo_memory_correct',
  'avenlo_recent_note',
  'avenlo_memory_draft',
])
const RECALLED_MEMORY_BLOCK_RE = /<recalled_memory>([\s\S]*?)<\/recalled_memory>/giu

const memoryActivityViewSchema = z.object({
  recalledCount: z.number().int().nonnegative(),
  writtenCount: z.number().int().nonnegative(),
}) as z.ZodType<MemoryActivityView>

const memoryActivityPendingKindSchema = z.enum(['memory-recall', 'memory-write', 'memory-review'])

const memoryActivityStateSchema = z.object({
  recalledCount: z.number().int().nonnegative(),
  writtenCount: z.number().int().nonnegative(),
  pendingCalls: z.record(z.string(), memoryActivityPendingKindSchema),
  view: memoryActivityViewSchema,
}) as z.ZodType<MemoryActivityProjectionState>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseToolArguments(raw: unknown): Record<string, unknown> | null {
  if (isRecord(raw)) return raw
  if (typeof raw !== 'string') return null
  try {
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function parseLeadingJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) ? parsed : null
  } catch {
    if (!text.startsWith('{')) return null
    const lastBrace = text.lastIndexOf('}')
    if (lastBrace <= 0) return null
    try {
      const parsed: unknown = JSON.parse(text.slice(0, lastBrace + 1))
      return isRecord(parsed) ? parsed : null
    } catch {
      return null
    }
  }
}

function classifyMemoryToolCall(name: string, argsRaw: unknown): MemoryActivityPendingKind | null {
  if (MEMORY_RECALL_TOOLS.has(name)) return 'memory-recall'
  if (MEMORY_WRITE_TOOLS.has(name)) return 'memory-write'
  if (name === 'avenlo_memory_experience') {
    const args = parseToolArguments(argsRaw)
    return args?.action === 'list' ? null : 'memory-write'
  }
  if (name === 'avenlo_memory_review') return 'memory-review'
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

function countRecalledItemsInText(text: string, isRecallSource: boolean): number {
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
  if (!matchedBlock && isRecallSource) {
    // Strip non-recall XML sections (e.g. <study_review_due>, <memory_v3_*>) so legacy recall-sourced messages never miscount them.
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
    return text.split(/\r?\n/u).map(line => line.trim()).filter(line => line.length > 0).length
  }
  return text.split(/\r?\n/u).map(line => line.trim()).filter(line => line.length > 0).length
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

function applyTrackedDelta(
  state: MemoryActivityProjectionState,
  pendingCalls: Readonly<Record<string, MemoryActivityPendingKind>>,
  kind: MemoryActivityPendingKind,
  content: unknown,
  meta: unknown,
): MemoryActivityProjectionState {
  let addedRecalled = 0
  let addedWritten = 0
  switch (kind) {
    case 'memory-recall':
      addedRecalled = countMemoryRecallToolResult(content, meta)
      break
    case 'memory-write':
      addedWritten = isNonCommittedMemoryWrite(content, meta) ? 0 : 1
      break
    case 'memory-review':
      addedWritten = countApprovedReviewItems(content, meta)
      break
  }
  if (addedRecalled <= 0 && addedWritten <= 0) {
    return pendingCalls === state.pendingCalls
      ? state
      : { ...state, pendingCalls }
  }
  const recalledCount = state.recalledCount + addedRecalled
  const writtenCount = state.writtenCount + addedWritten
  return {
    recalledCount,
    writtenCount,
    pendingCalls,
    view: { recalledCount, writtenCount },
  }
}

function addPendingCall(
  previous: Readonly<Record<string, MemoryActivityPendingKind>>,
  callId: string,
  kind: MemoryActivityPendingKind,
): Readonly<Record<string, MemoryActivityPendingKind>> {
  const keys = Object.keys(previous)
  const next: Record<string, MemoryActivityPendingKind> = {}
  const skip = keys.length >= MAX_PENDING_CALLS && !Object.hasOwn(previous, callId)
    ? keys.length - MAX_PENDING_CALLS + 1
    : 0
  for (let index = skip; index < keys.length; index += 1) {
    const key = keys[index]
    if (key !== undefined && key !== callId) {
      const value = previous[key]
      if (value !== undefined) next[key] = value
    }
  }
  next[callId] = kind
  return next
}

function removePendingCall(
  previous: Readonly<Record<string, MemoryActivityPendingKind>>,
  callId: string,
): Readonly<Record<string, MemoryActivityPendingKind>> {
  const next: Record<string, MemoryActivityPendingKind> = {}
  for (const [key, value] of Object.entries(previous)) {
    if (key !== callId) next[key] = value
  }
  return next
}

/** Build the initial empty fold state for a Session log. */
export function initMemoryActivityProjection(): MemoryActivityProjectionState {
  return {
    recalledCount: 0,
    writtenCount: 0,
    pendingCalls: {},
    view: { recalledCount: 0, writtenCount: 0 },
  }
}

/**
 * Pure synchronous transition folding one committed Session event into memory activity counts.
 * Returns the exact previous `state` reference when uninterested, and preserves `state.view`
 * reference across `pendingCalls`-only transitions to suppress redundant wire frames.
 * @param state - Prior fold state.
 * @param event - Next committed Session event.
 * @returns Same or advanced plain-JSON fold state.
 */
export function applyMemoryActivityProjection(
  state: MemoryActivityProjectionState,
  event: SessionEvent,
): MemoryActivityProjectionState {
  if (event.type === 'tool/call') {
    const kind = classifyMemoryToolCall(event.data.name, event.data.arguments)
    if (kind === null) return state
    const callId = String(event.data.callId)
    if (state.pendingCalls[callId] === kind) return state
    return {
      ...state,
      pendingCalls: addPendingCall(state.pendingCalls, callId, kind),
    }
  }

  if (event.type === 'tool/result') {
    if (!isAppendSurfaceEvent(event)) return state
    const callId = String(event.data.message.source.callId)
    const tracked = state.pendingCalls[callId]
    if (tracked === undefined) return state
    const pendingCalls = removePendingCall(state.pendingCalls, callId)
    if (event.data.message.isError === true) {
      return { ...state, pendingCalls }
    }
    return applyTrackedDelta(state, pendingCalls, tracked, event.data.message.content, event.data.meta)
  }

  if (event.type === 'tool/ptc-dispatch') {
    if (event.data.isError) return state
    const kind = classifyMemoryToolCall(event.data.name, event.data.arguments)
    if (kind === null) return state
    return applyTrackedDelta(state, state.pendingCalls, kind, event.data.content, event.data.meta)
  }

  if (event.type === 'user/message') {
    if (!isAppendSurfaceEvent(event)) return state
    const source = event.data.source as { readonly kind?: unknown; readonly form?: unknown }
    if (source.kind !== 'avenlo-memory' || source.form !== 'recall') return state
    const added = countRecalledItemsInText(extractTextFromContent(event.data.content), true)
    if (added <= 0) return state
    const recalledCount = state.recalledCount + added
    return {
      ...state,
      recalledCount,
      view: { recalledCount, writtenCount: state.writtenCount },
    }
  }

  if (event.type === 'developer/message') {
    const message = event.data.message
    const source = message.source as { readonly kind?: unknown; readonly form?: unknown }
    if (source.kind !== 'avenlo-memory' || source.form !== 'recall') return state
    const added = countRecalledItemsInText(extractTextFromContent(message.content), true)
    if (added <= 0) return state
    const recalledCount = state.recalledCount + added
    return {
      ...state,
      recalledCount,
      view: { recalledCount, writtenCount: state.writtenCount },
    }
  }

  return state
}

/** Pure `ProjectionDefinition` unit for `ctx.sessionProjections`. */
export const memoryActivityProjection = {
  key: MEMORY_ACTIVITY_PROJECTION_KEY,
  stateVersion: 1,
  stateSchema: memoryActivityStateSchema,
  init: initMemoryActivityProjection,
  apply: applyMemoryActivityProjection,
  wire: {
    viewSchema: memoryActivityViewSchema,
    view: (state: MemoryActivityProjectionState): MemoryActivityView => state.view,
  },
} as const

interface SessionProjectionsRegistrar {
  register?(definition: typeof memoryActivityProjection): () => void
}

interface OptionalServiceLookup {
  get(name: string, strict?: boolean): unknown
}

interface DynamicInjector {
  inject(deps: readonly string[], callback: (scoped: Context) => void): unknown
}

/**
 * Optionally register `avenloMemoryActivity` whenever the host provides `ctx.sessionProjections`.
 * Headless assemblies without `sessionProjections` remain unaffected.
 * @param ctx - Host Cordis context owning the `avenlo-memory` plugin.
 */
export function registerMemoryActivityProjection(ctx: Context): void {
  const injector: DynamicInjector = ctx
  injector.inject(['sessionProjections'], (scoped) => {
    const raw = (scoped as OptionalServiceLookup).get('sessionProjections')
    if (typeof raw !== 'object' || raw === null) return
    const service = raw as SessionProjectionsRegistrar
    if (typeof service.register !== 'function') return
    const unregister = service.register(memoryActivityProjection)
    scoped.effect(() => () => {
      unregister()
    }, 'avenlo-memory: session projection')
  })
}
