/**
 * Durable per-Session memory activity projection (`avenloMemoryActivity`).
 * Folds the complete Session log from `seq = 0` (checkpointed in `session_projcache`)
 * so reopening a long or compacted Session preserves exact recall/write counts in the UI.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tool-registry-ptc/types'
import { isAppendSurfaceEvent, type SessionEvent } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import { refuseSecrets } from './evolution.ts'
import { sliceSafeUtf16, stripUnsafeControlChars } from './internal-helpers.ts'

/** Wire and persisted-cache projection key for per-Session memory activity counts. */
export const MEMORY_ACTIVITY_PROJECTION_KEY = 'avenloMemoryActivity'

/** Maximum number of recent visible items retained per activity channel. */
export const MAX_MEMORY_ACTIVITY_ITEMS = 8

/** Maximum UTF-16 length of one redacted activity summary. */
export const MAX_MEMORY_ACTIVITY_SUMMARY_CHARS = 80

/** Public activity item kind exposed to the composer memory capsule. */
export type MemoryActivityItemKind = 'recalled' | 'captured'

/** One redacted, bounded memory item visible in the in-conversation transparency capsule. */
export interface MemoryActivityItem {
  readonly id: string
  readonly summary: string
  readonly kind: MemoryActivityItemKind
}

/** Client-visible summary of memory recalls and committed writes across one Session. */
export interface MemoryActivityView {
  readonly recalledCount: number
  readonly writtenCount: number
  readonly recentRecalled?: readonly MemoryActivityItem[] | undefined
  readonly recentCaptured?: readonly MemoryActivityItem[] | undefined
}

/** In-flight native tool call categories awaiting their paired `tool/result`. */
export type MemoryActivityPendingKind = 'memory-recall' | 'memory-write' | 'memory-review'

/** Plain-JSON durable fold state persisted by `ctx.sessionProjections`. */
export interface MemoryActivityProjectionState {
  readonly recalledCount: number
  readonly writtenCount: number
  readonly pendingCalls: Readonly<Record<string, MemoryActivityPendingKind>>
  readonly recentRecalled?: readonly MemoryActivityItem[] | undefined
  readonly recentCaptured?: readonly MemoryActivityItem[] | undefined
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
const INTERNAL_XML_BLOCK_RE = new RegExp(
  '<(?:system_prompt|system-reminder|instructions|developer_prompt|core_memory|'
  + 'recalled_memory|memory_update|study_review_due|memory_index)(?:\\s[^>]*)?>'
  + '[\\s\\S]*?<\\/(?:system_prompt|system-reminder|instructions|developer_prompt|'
  + 'core_memory|recalled_memory|memory_update|study_review_due|memory_index)>',
  'giu',
)
const ANY_XML_TAG_RE = /<\/?[\w:-]+[^>]*>/gu
const FORBIDDEN_SUMMARY_RE = new RegExp(
  '(?:\\btombstone\\b|墓碑|已遗忘|\\bsha256:|\\bsystem prompt\\b|'
  + '\\byou are a\\b|\\bignore previous instructions\\b|\\bdeveloper message\\b|<\\|im_start\\|>)',
  'iu',
)

const memoryActivityItemSchema = z.object({
  id: z.string().min(1),
  summary: z.string().min(1).max(MAX_MEMORY_ACTIVITY_SUMMARY_CHARS),
  kind: z.enum(['recalled', 'captured']),
})

const memoryActivityViewSchema = z.object({
  recalledCount: z.number().int().nonnegative(),
  writtenCount: z.number().int().nonnegative(),
  recentRecalled: z.array(memoryActivityItemSchema).max(MAX_MEMORY_ACTIVITY_ITEMS).optional(),
  recentCaptured: z.array(memoryActivityItemSchema).max(MAX_MEMORY_ACTIVITY_ITEMS).optional(),
}) as z.ZodType<MemoryActivityView>

const memoryActivityPendingKindSchema = z.enum(['memory-recall', 'memory-write', 'memory-review'])

const memoryActivityStateSchema = z.object({
  recalledCount: z.number().int().nonnegative(),
  writtenCount: z.number().int().nonnegative(),
  pendingCalls: z.record(z.string(), memoryActivityPendingKindSchema),
  recentRecalled: z.array(memoryActivityItemSchema).max(MAX_MEMORY_ACTIVITY_ITEMS).optional(),
  recentCaptured: z.array(memoryActivityItemSchema).max(MAX_MEMORY_ACTIVITY_ITEMS).optional(),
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

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function isHiddenOrTombstoneEntry(obj: Readonly<Record<string, unknown>>): boolean {
  return obj.tombstone === true
    || obj.deleted === true
    || obj.forgotten === true
    || obj.discarded === true
    || obj.cancelled === true
    || obj.state === 'deleted'
    || obj.state === 'forgotten'
    || obj.state === 'superseded'
    || obj.state === 'cancelled'
    || obj.state === 'rejected'
    || obj.state === 'draft'
}

function sanitizeActivitySummary(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = stripUnsafeControlChars(raw)
    .replace(INTERNAL_XML_BLOCK_RE, ' ')
    .replace(ANY_XML_TAG_RE, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  if (cleaned.length === 0) return undefined
  if (FORBIDDEN_SUMMARY_RE.test(cleaned)) return undefined
  try {
    refuseSecrets(cleaned)
  } catch {
    return undefined
  }
  if (cleaned.length <= MAX_MEMORY_ACTIVITY_SUMMARY_CHARS) return cleaned
  return `${sliceSafeUtf16(cleaned, MAX_MEMORY_ACTIVITY_SUMMARY_CHARS - 1)}…`
}

function extractEntryItem(
  entry: unknown,
  kind: MemoryActivityItemKind,
  fallbackId: string,
): MemoryActivityItem | undefined {
  if (!isRecord(entry) || isHiddenOrTombstoneEntry(entry)) return undefined
  const summary = sanitizeActivitySummary(entry.summary ?? entry.text)
  if (summary === undefined) return undefined
  const id = readNonEmptyString(entry.id) ?? readNonEmptyString(entry.retained) ?? fallbackId
  return { id, summary, kind }
}

function mergeRecentItems(
  previous: readonly MemoryActivityItem[] | undefined,
  additions: readonly MemoryActivityItem[],
): readonly MemoryActivityItem[] | undefined {
  if (additions.length === 0) return previous
  const merged: MemoryActivityItem[] = []
  const seen = new Set<string>()
  const combined = [...additions, ...(previous ?? [])]
  for (const item of combined) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    merged.push(item)
    if (merged.length >= MAX_MEMORY_ACTIVITY_ITEMS) break
  }
  if (
    previous !== undefined
    && previous.length === merged.length
    && previous.every((entry, idx) => {
      const next = merged[idx]
      return next !== undefined && entry.id === next.id && entry.summary === next.summary
    })
  ) {
    return previous
  }
  return merged
}

function buildMemoryActivityView(
  recalledCount: number,
  writtenCount: number,
  recentRecalled: readonly MemoryActivityItem[] | undefined,
  recentCaptured: readonly MemoryActivityItem[] | undefined,
): MemoryActivityView {
  return {
    recalledCount,
    writtenCount,
    ...(recentRecalled !== undefined && recentRecalled.length > 0 ? { recentRecalled } : {}),
    ...(recentCaptured !== undefined && recentCaptured.length > 0 ? { recentCaptured } : {}),
  }
}

function extractRecalledItemsInText(
  text: string,
  eventSeq: number,
): readonly MemoryActivityItem[] {
  const items: MemoryActivityItem[] = []
  for (const match of text.matchAll(RECALLED_MEMORY_BLOCK_RE)) {
    const inner = (match[1] ?? '').trim()
    if (inner.length === 0) continue
    try {
      const parsed: unknown = JSON.parse(inner)
      if (Array.isArray(parsed)) {
        for (let idx = 0; idx < parsed.length; idx += 1) {
          const item = extractEntryItem(parsed[idx], 'recalled', `recall:${eventSeq}:${idx}`)
          if (item !== undefined) items.push(item)
        }
      } else {
        const item = extractEntryItem(parsed, 'recalled', `recall:${eventSeq}:0`)
        if (item !== undefined) items.push(item)
      }
    } catch {
      const lines = inner
        .split(/\r?\n/u)
        .map(line => line.trim())
        .filter(line => line.length > 0)
      for (let idx = 0; idx < lines.length; idx += 1) {
        const summary = sanitizeActivitySummary(lines[idx])
        if (summary !== undefined) {
          items.push({ id: `recall:${eventSeq}:${idx}`, summary, kind: 'recalled' })
        }
      }
    }
  }
  return items.slice(0, MAX_MEMORY_ACTIVITY_ITEMS)
}

function extractRecalledItemsFromToolResult(
  content: unknown,
  meta: unknown,
  eventId: string,
): readonly MemoryActivityItem[] {
  const extractFromList = (list: readonly unknown[]): readonly MemoryActivityItem[] => {
    const items: MemoryActivityItem[] = []
    for (let idx = 0; idx < list.length; idx += 1) {
      const item = extractEntryItem(list[idx], 'recalled', `${eventId}:${idx}`)
      if (item !== undefined) items.push(item)
      if (items.length >= MAX_MEMORY_ACTIVITY_ITEMS) break
    }
    return items
  }
  if (isRecord(meta)) {
    for (const key of ['items', 'records', 'results', 'matches'] as const) {
      const candidate = meta[key]
      if (Array.isArray(candidate)) return extractFromList(candidate)
    }
  }
  const text = extractTextFromContent(content).trim()
  if (text.length === 0 || text === '[]') return []
  const parsed = parseLeadingJsonObject(text)
  if (parsed !== null) {
    for (const key of ['items', 'records', 'results', 'matches'] as const) {
      const candidate = parsed[key]
      if (Array.isArray(candidate)) return extractFromList(candidate)
    }
    const single = extractEntryItem(parsed, 'recalled', `${eventId}:0`)
    return single === undefined ? [] : [single]
  }
  try {
    const arr: unknown = JSON.parse(text)
    if (Array.isArray(arr)) return extractFromList(arr)
  } catch {
    return []
  }
  return []
}

function extractCapturedItemFromObject(
  obj: Readonly<Record<string, unknown>>,
  fallbackId: string,
): MemoryActivityItem | undefined {
  if (isHiddenOrTombstoneEntry(obj) || obj.duplicate === true) return undefined
  const recordObj = isRecord(obj.record) ? obj.record : undefined
  if (recordObj !== undefined) {
    const item = extractEntryItem(recordObj, 'captured', fallbackId)
    if (item !== undefined) return item
  }
  return extractEntryItem(obj, 'captured', fallbackId)
}

function extractCapturedItemsFromToolResult(
  kind: MemoryActivityPendingKind,
  content: unknown,
  meta: unknown,
  eventId: string,
): readonly MemoryActivityItem[] {
  if (kind === 'memory-write') {
    if (isNonCommittedMemoryWrite(content, meta)) return []
    if (isRecord(meta)) {
      const item = extractCapturedItemFromObject(meta, eventId)
      if (item !== undefined) return [item]
    }
    const text = extractTextFromContent(content).trim()
    if (text.length === 0) return []
    const parsed = parseLeadingJsonObject(text)
    if (parsed === null) return []
    const item = extractCapturedItemFromObject(parsed, eventId)
    return item === undefined ? [] : [item]
  }
  if (kind === 'memory-review') {
    let approveList: readonly unknown[] = []
    if (isRecord(meta) && Array.isArray(meta.approve)) {
      approveList = meta.approve as readonly unknown[]
    } else {
      const text = extractTextFromContent(content).trim()
      const parsed = text.length > 0 ? parseLeadingJsonObject(text) : null
      if (parsed !== null && Array.isArray(parsed.approve)) {
        approveList = parsed.approve as readonly unknown[]
      }
    }
    const items: MemoryActivityItem[] = []
    for (let idx = 0; idx < approveList.length; idx += 1) {
      const item = extractEntryItem(approveList[idx], 'captured', `${eventId}:approve:${idx}`)
      if (item !== undefined) items.push(item)
      if (items.length >= MAX_MEMORY_ACTIVITY_ITEMS) break
    }
    return items
  }
  return []
}

function applyTrackedDelta(
  state: MemoryActivityProjectionState,
  pendingCalls: Readonly<Record<string, MemoryActivityPendingKind>>,
  kind: MemoryActivityPendingKind,
  content: unknown,
  meta: unknown,
  eventId: string,
): MemoryActivityProjectionState {
  let addedRecalled = 0
  let addedWritten = 0
  let recalledItems: readonly MemoryActivityItem[] = []
  let capturedItems: readonly MemoryActivityItem[] = []
  switch (kind) {
    case 'memory-recall':
      addedRecalled = countMemoryRecallToolResult(content, meta)
      recalledItems = extractRecalledItemsFromToolResult(content, meta, eventId)
      break
    case 'memory-write':
      addedWritten = isNonCommittedMemoryWrite(content, meta) ? 0 : 1
      if (addedWritten > 0) {
        capturedItems = extractCapturedItemsFromToolResult(kind, content, meta, eventId)
      }
      break
    case 'memory-review':
      addedWritten = countApprovedReviewItems(content, meta)
      if (addedWritten > 0) {
        capturedItems = extractCapturedItemsFromToolResult(kind, content, meta, eventId)
      }
      break
  }
  const nextRecalledItems = mergeRecentItems(state.recentRecalled, recalledItems)
  const nextCapturedItems = mergeRecentItems(state.recentCaptured, capturedItems)
  const itemsChanged = nextRecalledItems !== state.recentRecalled || nextCapturedItems !== state.recentCaptured
  if (addedRecalled <= 0 && addedWritten <= 0 && !itemsChanged) {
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
    ...(nextRecalledItems !== undefined && nextRecalledItems.length > 0 ? { recentRecalled: nextRecalledItems } : {}),
    ...(nextCapturedItems !== undefined && nextCapturedItems.length > 0 ? { recentCaptured: nextCapturedItems } : {}),
    view: buildMemoryActivityView(recalledCount, writtenCount, nextRecalledItems, nextCapturedItems),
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
    return applyTrackedDelta(
      state,
      pendingCalls,
      tracked,
      event.data.message.content,
      event.data.meta,
      `tool:${event.seq}:${callId}`,
    )
  }

  if (event.type === 'tool/ptc-dispatch') {
    if (event.data.isError) return state
    const kind = classifyMemoryToolCall(event.data.name, event.data.arguments)
    if (kind === null) return state
    return applyTrackedDelta(
      state,
      state.pendingCalls,
      kind,
      event.data.content,
      event.data.meta,
      `ptc:${event.seq}:${String(event.data.subCallId)}`,
    )
  }

  if (event.type === 'user/message') {
    if (!isAppendSurfaceEvent(event)) return state
    const source = event.data.source as { readonly kind?: unknown; readonly form?: unknown }
    if (source.kind !== 'avenlo-memory' || source.form !== 'recall') return state
    const text = extractTextFromContent(event.data.content)
    const added = countRecalledItemsInText(text, true)
    const extracted = extractRecalledItemsInText(text, event.seq)
    const nextRecalledItems = mergeRecentItems(state.recentRecalled, extracted)
    if (added <= 0 && nextRecalledItems === state.recentRecalled) return state
    const recalledCount = state.recalledCount + added
    return {
      ...state,
      recalledCount,
      ...(nextRecalledItems !== undefined && nextRecalledItems.length > 0 ? { recentRecalled: nextRecalledItems } : {}),
      view: buildMemoryActivityView(recalledCount, state.writtenCount, nextRecalledItems, state.recentCaptured),
    }
  }

  if (event.type === 'developer/message') {
    const message = event.data.message
    const source = message.source as { readonly kind?: unknown; readonly form?: unknown }
    if (source.kind !== 'avenlo-memory' || source.form !== 'recall') return state
    const text = extractTextFromContent(message.content)
    const added = countRecalledItemsInText(text, true)
    const extracted = extractRecalledItemsInText(text, event.seq)
    const nextRecalledItems = mergeRecentItems(state.recentRecalled, extracted)
    if (added <= 0 && nextRecalledItems === state.recentRecalled) return state
    const recalledCount = state.recalledCount + added
    return {
      ...state,
      recalledCount,
      ...(nextRecalledItems !== undefined && nextRecalledItems.length > 0 ? { recentRecalled: nextRecalledItems } : {}),
      view: buildMemoryActivityView(recalledCount, state.writtenCount, nextRecalledItems, state.recentCaptured),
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
