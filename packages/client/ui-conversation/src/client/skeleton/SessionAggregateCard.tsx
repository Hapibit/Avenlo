/**
 * Unified 4-section Session Summary Card — 1:1 faithful to Avenlo `main_final_v2.png`
 * and `expanded_final_v2.png`:
 * 1. 输出内容 (+): files created/edited or presented in this Session (capped inline + paginated modal)
 * 2. 子智能体: overlapping pastel status dots + inline summary count + bounded preview + searchable/paginated directory
 * 3. 记忆 (+): single-line `本次召回 N 条 · 新写入 M 条` bridging to MemoryEntry popover
 * 4. 来源 (+): `网页搜索 · N 条` + `查看全部` opening a dedicated Session Sources modal (decoupled from Workspace KB)
 */
import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import clsx from 'clsx'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { fileAddressFor } from '@deepseek-ai/dsh-util-workspace-path'
import type { ConversationSlotProps } from '../contract/slots.ts'
import { en, zh, type ConversationKey } from '../locales.ts'
import {
  AVENLO_OPEN_KNOWLEDGE_ENTRY_EVENT,
  AVENLO_OPEN_MEMORY_ENTRY_EVENT,
  AVENLO_OPEN_RIGHTBAR_FILES_EVENT,
  AVENLO_OPEN_SUBAGENT_ASIDE_EVENT,
  AVENLO_OPEN_SUBAGENT_MAIN_EVENT,
  EMPTY_SESSION_AGGREGATE_SNAPSHOT,
  readSessionAggregateSnapshot,
  useKnowledgeFileCount,
  type SessionAggregateSourceItem,
} from '../session-aggregate-definition.ts'
import {
  setSessionAggregateCardOpen,
  useSessionAggregateCardOpen,
  useSidebarRightOpen,
  useViewportWide,
} from '../session-aggregate-ui-store.ts'
import css from './SessionAggregateCard.module.css'

const MAX_VISIBLE_DOTS = 5
const INLINE_OUTPUT_LIMIT = 5
const INLINE_SUBAGENT_LIMIT = 5
const INLINE_SOURCE_LIMIT = 5
const MODAL_PAGE_SIZE = 20

type ExplorerModalKind = 'outputs' | 'subagents' | 'sources' | null
type SubagentFilterStatus = 'all' | 'running' | 'completed' | 'error'

function formatSourceTitle(
  source: SessionAggregateSourceItem,
  tr: (key: ConversationKey, params?: Record<string, string | number>) => string,
): string {
  if (source.kind === 'knowledge') {
    const m = /^kb:.+#(\d+)$/u.exec(source.key)
    const page = m !== null ? Number(m[1]) : 0
    if (Number.isInteger(page) && page > 0) {
      const name = source.title.replace(/ · p\.\d+$/u, '')
      if (name.length > 0) {
        return tr('aggregate.sourcesKnowledgeCitationWithPage', { name, page: String(page) })
      }
    }
  }
  return source.title
}

/** One child subagent row derived from live Session projections. */
export interface AggregateSubagentItem {
  readonly id: SessionId
  readonly title: string
  readonly description?: string | undefined
  readonly mode: 'continuable' | 'one-shot' | 'unknown' | 'external'
  readonly status: 'running' | 'completed' | 'error'
  readonly tokens?: number | undefined
  readonly durationMs?: number | undefined
}

/** Aggregated subagent counts and ordered entries for one Session. */
export interface AggregateSubagentSummary {
  readonly runningCount: number
  readonly completedCount: number
  readonly errorCount: number
  readonly items: readonly AggregateSubagentItem[]
}

interface RawSubagentCatalogEntry {
  readonly id: SessionId
  readonly mode: 'continuable' | 'one-shot' | 'unknown' | 'external'
  readonly label?: string | undefined
}

interface RawSubagentTiming {
  readonly settledMs?: number | undefined
  readonly lastTurnCompleted?: boolean | undefined
  readonly active?: { readonly since?: number | undefined; readonly through?: number | undefined } | undefined
}

interface RawTokenUsage {
  readonly uncachedInputTokens?: number | undefined
  readonly outputTokens?: number | undefined
  readonly cacheReadTokens?: number | undefined
  readonly cacheWriteTokens?: number | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const EMPTY_CATALOG: readonly RawSubagentCatalogEntry[] = []
const EMPTY_CHILD_SUMMARIES: ReadonlyMap<SessionId, ChildSummarySlice> = new Map()
const EMPTY_SESSION_IDS: readonly SessionId[] = []
const EMPTY_RUNNING_ENTRIES: ReadonlyMap<SessionId, boolean> = new Map()

interface ChildSummarySlice {
  readonly running?: boolean | undefined
  readonly displayTitle?: string | undefined
  readonly title?: string | undefined
  readonly timing?: RawSubagentTiming | undefined
  readonly tokens?: number | undefined
}

interface ProjectedMemoryActivitySlice {
  readonly recalledCount: number
  readonly writtenCount: number
}

function parseNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined
}

function parseMemoryActivityProjection(values: unknown): ProjectedMemoryActivitySlice | undefined {
  if (!isRecord(values) || !isRecord(values.avenloMemoryActivity)) return undefined
  const recalledCount = parseNonNegativeInt(values.avenloMemoryActivity.recalledCount)
  const writtenCount = parseNonNegativeInt(values.avenloMemoryActivity.writtenCount)
  if (recalledCount === undefined || writtenCount === undefined) return undefined
  return { recalledCount, writtenCount }
}

function equalMemoryActivityProjection(
  left: ProjectedMemoryActivitySlice | undefined,
  right: ProjectedMemoryActivitySlice | undefined,
): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return left.recalledCount === right.recalledCount && left.writtenCount === right.writtenCount
}

function parseSubagentCatalog(values: unknown): readonly RawSubagentCatalogEntry[] {
  if (!isRecord(values) || !Array.isArray(values.subagentCatalog) || values.subagentCatalog.length === 0) {
    return EMPTY_CATALOG
  }
  const result: RawSubagentCatalogEntry[] = []
  for (const item of values.subagentCatalog) {
    if (!isRecord(item) || typeof item.id !== 'string') continue
    const mode = item.mode === 'continuable' || item.mode === 'one-shot' || item.mode === 'external'
      ? item.mode
      : 'unknown'
    const label = typeof item.label === 'string' && item.label.trim().length > 0 ? item.label : undefined
    result.push({ id: item.id as SessionId, mode, label })
  }
  return result.length === 0 ? EMPTY_CATALOG : result
}

function equalCatalogEntries(
  left: readonly RawSubagentCatalogEntry[],
  right: readonly RawSubagentCatalogEntry[],
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]
    const b = right[i]
    if (a === undefined || b === undefined || a.id !== b.id || a.mode !== b.mode || a.label !== b.label) return false
  }
  return true
}

function pickChildSummaries(
  values: unknown,
  byId: SessionListState['byId'],
): ReadonlyMap<SessionId, ChildSummarySlice> {
  const entries = parseSubagentCatalog(values)
  if (entries.length === 0) return EMPTY_CHILD_SUMMARIES
  const map = new Map<SessionId, ChildSummarySlice>()
  for (const entry of entries) {
    const summary = byId[entry.id]
    if (summary === undefined) continue
    map.set(entry.id, {
      running: summary.running,
      displayTitle: summary.displayTitle,
      title: summary.title,
      timing: readSubagentTiming(summary),
      tokens: readTokenTotal(summary),
    })
  }
  return map
}

function equalChildSummaries(
  left: ReadonlyMap<SessionId, ChildSummarySlice>,
  right: ReadonlyMap<SessionId, ChildSummarySlice>,
): boolean {
  if (left === right) return true
  if (left.size !== right.size) return false
  for (const [id, a] of left) {
    const b = right.get(id)
    if (
      b === undefined
      || a.running !== b.running
      || a.displayTitle !== b.displayTitle
      || a.title !== b.title
      || a.tokens !== b.tokens
      || a.timing?.settledMs !== b.timing?.settledMs
      || a.timing?.lastTurnCompleted !== b.timing?.lastTurnCompleted
      || a.timing?.active?.since !== b.timing?.active?.since
      || a.timing?.active?.through !== b.timing?.active?.through
    ) {
      return false
    }
  }
  return true
}

/** Select ordered child subagent IDs from one Session's projection values. */
export function selectSubagentCatalogIds(values: unknown): readonly SessionId[] {
  const entries = parseSubagentCatalog(values)
  if (entries.length === 0) return EMPTY_SESSION_IDS
  return entries.map(entry => entry.id)
}

/** Select child subagent IDs currently marked running in `SessionListState.byId`. */
export function selectChildByIdRunning(
  values: unknown,
  byId: SessionListState['byId'],
): readonly SessionId[] {
  const entries = parseSubagentCatalog(values)
  if (entries.length === 0) return EMPTY_SESSION_IDS
  const running: SessionId[] = []
  for (const entry of entries) {
    if (byId[entry.id]?.running === true) running.push(entry.id)
  }
  return running.length === 0 ? EMPTY_SESSION_IDS : running
}

/** Compare two SessionId lists element-wise for selector stability. */
export function equalSessionIds(left: readonly SessionId[], right: readonly SessionId[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

/** Extract only `running` booleans from the live session-status snapshot. */
export function selectSessionRunningEntries(statuses: SessionStatusSnapshot): ReadonlyMap<SessionId, boolean> {
  if (statuses.size === 0) return EMPTY_RUNNING_ENTRIES
  const map = new Map<SessionId, boolean>()
  for (const [id, entry] of statuses) {
    if (entry.running !== undefined) map.set(id, entry.running)
  }
  return map.size === 0 ? EMPTY_RUNNING_ENTRIES : map
}

/** Compare two session-running maps by entry keys and booleans. */
export function equalSessionRunningEntries(
  left: ReadonlyMap<SessionId, boolean>,
  right: ReadonlyMap<SessionId, boolean>,
): boolean {
  if (left === right) return true
  if (left.size !== right.size) return false
  for (const [id, val] of left) {
    if (right.get(id) !== val) return false
  }
  return true
}

/** Count currently running subagents from narrowed catalog, fallback, and live status slices. */
export function countRunningSubagentsFromSlices(
  catalogIds: readonly SessionId[],
  byIdRunningIds: readonly SessionId[],
  runningStatuses: ReadonlyMap<SessionId, boolean>,
): number {
  if (catalogIds.length === 0) return 0
  const fallbackSet = byIdRunningIds.length === 0 ? null : new Set(byIdRunningIds)
  let count = 0
  for (const id of catalogIds) {
    const live = runningStatuses.get(id)
    if (live !== undefined ? live : (fallbackSet?.has(id) === true)) {
      count += 1
    }
  }
  return count
}

function readSubagentTiming(summary: SessionSummary | undefined): RawSubagentTiming | undefined {
  const values = summary?.projectionValues as Record<string, unknown> | undefined
  if (!isRecord(values) || !isRecord(values.subagentTiming)) return undefined
  const raw = values.subagentTiming
  const active = isRecord(raw.active)
    ? {
      since: typeof raw.active.since === 'number' ? raw.active.since : undefined,
      through: typeof raw.active.through === 'number' ? raw.active.through : undefined,
    }
    : undefined
  return {
    settledMs: typeof raw.settledMs === 'number' ? raw.settledMs : undefined,
    lastTurnCompleted: typeof raw.lastTurnCompleted === 'boolean' ? raw.lastTurnCompleted : undefined,
    active,
  }
}

function readTokenTotal(summary: SessionSummary | undefined): number | undefined {
  const values = summary?.projectionValues as Record<string, unknown> | undefined
  if (!isRecord(values) || !isRecord(values.tokenUsage)) return undefined
  const usage = values.tokenUsage as RawTokenUsage
  if (
    typeof usage.uncachedInputTokens !== 'number'
    || typeof usage.outputTokens !== 'number'
    || typeof usage.cacheReadTokens !== 'number'
    || typeof usage.cacheWriteTokens !== 'number'
  ) {
    return undefined
  }
  return usage.uncachedInputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
}

function readDurationMs(timing: RawSubagentTiming | undefined, running: boolean): number | undefined {
  if (timing === undefined || typeof timing.settledMs !== 'number') return undefined
  if (timing.active !== undefined && typeof timing.active.since === 'number') {
    const end = running ? Date.now() : (typeof timing.active.through === 'number' ? timing.active.through : timing.active.since)
    return timing.settledMs + Math.max(0, end - timing.active.since)
  }
  return timing.settledMs
}

function buildSubagentSummaryFromSlices(
  entries: readonly RawSubagentCatalogEntry[],
  childSummaries: ReadonlyMap<SessionId, ChildSummarySlice>,
  runningStatuses: ReadonlyMap<SessionId, boolean>,
): AggregateSubagentSummary {
  if (entries.length === 0) {
    return { runningCount: 0, completedCount: 0, errorCount: 0, items: [] }
  }
  const runningItems: AggregateSubagentItem[] = []
  const completedItems: AggregateSubagentItem[] = []
  const errorItems: AggregateSubagentItem[] = []
  for (const entry of entries) {
    const summary = childSummaries.get(entry.id)
    const liveRunning = runningStatuses.get(entry.id)
    const running = (liveRunning !== undefined ? liveRunning : summary?.running) === true
    const timing = summary?.timing
    const status: AggregateSubagentItem['status'] = running
      ? 'running'
      : (entry.mode !== 'external' && timing?.lastTurnCompleted === false ? 'error' : 'completed')
    const title = entry.label ?? summary?.displayTitle ?? summary?.title ?? entry.id
    const rawDescription = summary?.title?.trim()
    const description = rawDescription !== undefined && rawDescription.length > 0 && rawDescription !== title
      ? rawDescription
      : undefined
    const item: AggregateSubagentItem = {
      id: entry.id,
      title,
      ...(description === undefined ? {} : { description }),
      mode: entry.mode,
      status,
      tokens: summary?.tokens,
      durationMs: readDurationMs(timing, running),
    }
    if (status === 'running') runningItems.push(item)
    else if (status === 'completed') completedItems.push(item)
    else errorItems.push(item)
  }
  return {
    runningCount: runningItems.length,
    completedCount: completedItems.length,
    errorCount: errorItems.length,
    items: [...runningItems, ...completedItems, ...errorItems],
  }
}

/** Derive live subagent status counts and ordered child list for one Session. */
export function extractSubagentSummary(
  sessionId: SessionId,
  projectionsBySession: SessionListState['projectionsBySession'],
  byId: SessionListState['byId'],
  statuses: SessionStatusSnapshot,
): AggregateSubagentSummary {
  const values = projectionsBySession[sessionId]?.values
  const entries = parseSubagentCatalog(values)
  if (entries.length === 0) {
    return { runningCount: 0, completedCount: 0, errorCount: 0, items: [] }
  }
  return buildSubagentSummaryFromSlices(
    entries,
    pickChildSummaries(values, byId),
    selectSessionRunningEntries(statuses),
  )
}

/** Count currently running direct child subagents for a Session. */
export function countRunningSubagents(
  sessionId: SessionId,
  projectionsBySession: SessionListState['projectionsBySession'],
  byId: SessionListState['byId'],
  statuses: SessionStatusSnapshot,
): number {
  const entries = parseSubagentCatalog(projectionsBySession[sessionId]?.values)
  let count = 0
  for (const entry of entries) {
    if ((statuses.get(entry.id)?.running ?? byId[entry.id]?.running) === true) count += 1
  }
  return count
}

type TranslateFn = (key: ConversationKey, params?: Record<string, string | number>) => string

function fallbackTranslate(key: ConversationKey, params?: Record<string, string | number>): string {
  const useEn = typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('en')
  const dict = useEn ? en : zh
  let template: string = dict[key]
  if (params !== undefined) {
    for (const [name, value] of Object.entries(params)) {
      template = template.replaceAll(`{${name}}`, String(value))
    }
  }
  return template
}

function formatCompactTokens(tokens: number): string {
  if (tokens < 1_000) return `${tokens}`
  if (tokens < 1_000_000) {
    const scaled = tokens / 1_000
    return `${scaled >= 100 ? Math.round(scaled) : Math.round(scaled * 10) / 10}K`
  }
  const scaled = tokens / 1_000_000
  return `${scaled >= 100 ? Math.round(scaled) : Math.round(scaled * 10) / 10}M`
}

function formatLocalizedDuration(ms: number, tr: TranslateFn): string {
  const totalSeconds = Math.floor(Math.max(0, ms) / 1_000)
  const totalMinutes = Math.floor(totalSeconds / 60)
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  const seconds = totalSeconds % 60
  if (hours > 0) {
    return tr('aggregate.subagentDurationHours', {
      hours,
      minutes: String(minutes).padStart(2, '0'),
    })
  }
  if (totalMinutes > 0) {
    return tr('aggregate.subagentDurationMinutes', {
      minutes: totalMinutes,
      seconds: String(seconds).padStart(2, '0'),
    })
  }
  return tr('aggregate.subagentDurationSeconds', { seconds })
}

function anchorRectFor(card: HTMLElement | null, trigger: HTMLElement | null): {
  top: number
  right: number
  bottom: number
  left: number
  width: number
  height: number
} | undefined {
  const cardRect = card?.getBoundingClientRect()
  const triggerRect = trigger?.getBoundingClientRect()
  if (cardRect !== undefined && cardRect.width > 0) {
    return {
      top: triggerRect !== undefined && triggerRect.height > 0 ? triggerRect.top : cardRect.top,
      right: cardRect.right,
      bottom: triggerRect !== undefined && triggerRect.height > 0 ? triggerRect.bottom : cardRect.bottom,
      left: cardRect.left,
      width: cardRect.width,
      height: cardRect.height,
    }
  }
  if (triggerRect !== undefined && triggerRect.width > 0) {
    return {
      top: triggerRect.top,
      right: triggerRect.right,
      bottom: triggerRect.bottom,
      left: triggerRect.left,
      width: triggerRect.width,
      height: triggerRect.height,
    }
  }
  return undefined
}

function PlusGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M8 3.25v9.5M3.25 8h9.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

function CloseGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path d="M5.5 5.5L14.5 14.5M14.5 5.5L5.5 14.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

function ChevronRightGlyph({
  expanded = false,
  className,
}: {
  readonly expanded?: boolean | undefined
  readonly className?: string | undefined
}) {
  return (
    <svg
      className={clsx(css.chevronIcon, expanded && css.chevronExpanded, className)}
      width="12"
      height="12"
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
    >
      <path d="M7.75 5L12.75 10L7.75 15" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function isSafeExternalUrl(raw: string | undefined): raw is string {
  if (raw === undefined) return false
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function DocumentGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path
        d="M5.25 3.25H11.5L15 6.75V15.5C15 16.19 14.44 16.75 13.75 16.75H5.25C4.56 16.75 4 16.19 4 15.5V4.5C4 3.81 4.56 3.25 5.25 3.25Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path d="M11.25 3.5V7H14.75" stroke="currentColor" strokeWidth="1.45" strokeLinejoin="round" />
      <path d="M7 10.5H12M7 13.5H10.25" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
    </svg>
  )
}

function SubagentStatusGlyph({ status }: { readonly status: AggregateSubagentItem['status'] }) {
  if (status === 'running') {
    return (
      <svg width="12" height="12" viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <circle cx="10" cy="10" r="6.25" stroke="currentColor" strokeWidth="1.75" strokeDasharray="24 12" strokeLinecap="round" />
      </svg>
    )
  }
  if (status === 'error') {
    return (
      <svg width="12" height="12" viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <path d="M10 6V10.75M10 13.75H10.01" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      </svg>
    )
  }
  return (
    <svg width="12" height="12" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path d="M5.5 10.25L8.5 13.25L14.5 7" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function GlobeGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <circle cx="10" cy="10" r="6.75" stroke="currentColor" strokeWidth="1.5" />
      <ellipse cx="10" cy="10" rx="3" ry="6.75" stroke="currentColor" strokeWidth="1.35" />
      <path d="M3.5 10H16.5" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
    </svg>
  )
}

function FolderGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path
        d="M3 5.5C3 4.67 3.67 4 4.5 4H7.9L9.45 5.8H15.5C16.33 5.8 17 6.47 17 7.3V14.5C17 15.33 16.33 16 15.5 16H4.5C3.67 16 3 15.33 3 14.5V5.5Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function BookGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path
        d="M3 4.75C3 4.2 3.45 3.75 4 3.75H7.25C8.77 3.75 10 4.98 10 6.5V16.25C10 15.28 9.22 14.5 8.25 14.5H4C3.45 14.5 3 14.05 3 13.5V4.75Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path
        d="M17 4.75C17 4.2 16.55 3.75 16 3.75H12.75C11.23 3.75 10 4.98 10 6.5V16.25C10 15.28 10.78 14.5 11.75 14.5H16C16.55 14.5 17 14.05 17 13.5V4.75Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function SearchGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <circle cx="9" cy="9" r="5.5" stroke="currentColor" strokeWidth="1.55" />
      <path d="M13.25 13.25L16.75 16.75" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" />
    </svg>
  )
}

/** Props supplied to {@link SessionAggregateCard}. */
export interface SessionAggregateCardProps {
  readonly sessionId: SessionId
  readonly useConversation: ConversationSlotProps['useConversation']
  readonly useSessions: ConversationSlotProps['useSessions']
  readonly useSessionStatus: ConversationSlotProps['useSessionStatus']
  readonly t?: TranslateFn | undefined
}

/**
 * Render the 4-section Session summary card either as a docked 285px desktop right card
 * (`>= 1240px`) or as a dismissible floating popover on narrower viewports.
 */
export function SessionAggregateCard({
  sessionId,
  useConversation,
  useSessions,
  useSessionStatus,
  t,
}: SessionAggregateCardProps) {
  const tr: TranslateFn = t ?? fallbackTranslate
  const wide = useViewportWide()
  const sidebarRightOpen = useSidebarRightOpen(sessionId)
  const open = useSessionAggregateCardOpen(sessionId, wide, sidebarRightOpen)

  const aggregate = useConversation(
    snapshot => readSessionAggregateSnapshot(snapshot.views) ?? EMPTY_SESSION_AGGREGATE_SNAPSHOT,
  ) ?? EMPTY_SESSION_AGGREGATE_SNAPSHOT
  const catalogEntries = useSessions(
    state => parseSubagentCatalog(state.projectionsBySession[sessionId]?.values),
    equalCatalogEntries,
  )
  const childSummaries = useSessions(
    state => pickChildSummaries(state.projectionsBySession[sessionId]?.values, state.byId),
    equalChildSummaries,
  )
  const projectedMemory = useSessions(
    state => parseMemoryActivityProjection(state.projectionsBySession[sessionId]?.values),
    equalMemoryActivityProjection,
  )
  const cwd = useSessions(state => state.byId[sessionId]?.cwd)
  const runningStatuses = useSessionStatus(selectSessionRunningEntries, equalSessionRunningEntries)
  const knowledgeFileCount = useKnowledgeFileCount(sessionId)

  const subagents = useMemo(
    () => buildSubagentSummaryFromSlices(catalogEntries, childSummaries, runningStatuses),
    [catalogEntries, childSummaries, runningStatuses],
  )

  const [subagentsExpanded, setSubagentsExpanded] = useState(false)
  const [sourcesExpanded, setSourcesExpanded] = useState(false)
  const [activeModal, setActiveModal] = useState<ExplorerModalKind>(null)
  const [modalQuery, setModalQuery] = useState('')
  const [subagentStatusFilter, setSubagentStatusFilter] = useState<SubagentFilterStatus>('all')
  const [modalPage, setModalPage] = useState(1)
  const cardRef = useRef<HTMLDivElement>(null)

  const openExplorerModal = (kind: Exclude<ExplorerModalKind, null>): void => {
    setActiveModal(kind)
    setModalQuery('')
    setSubagentStatusFilter('all')
    setModalPage(1)
  }

  const closeExplorerModal = (): void => {
    setActiveModal(null)
  }

  useEffect(() => {
    setSubagentsExpanded(false)
    setSourcesExpanded(false)
    setActiveModal(null)
    setModalQuery('')
    setSubagentStatusFilter('all')
    setModalPage(1)
  }, [sessionId])

  useEffect(() => {
    if (wide || !open || activeModal !== null || typeof document === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setSessionAggregateCardOpen(sessionId, false, false)
    }
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (cardRef.current?.contains(target) === true) return
      if (target instanceof Element && target.closest('[data-session-aggregate-toggle]') !== null) return
      setSessionAggregateCardOpen(sessionId, false, false)
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [wide, open, activeModal, sessionId])

  const normalizedQuery = modalQuery.trim().toLocaleLowerCase()

  const filteredModalOutputs = useMemo(() => {
    if (activeModal !== 'outputs') return []
    if (normalizedQuery.length === 0) return aggregate.outputs
    return aggregate.outputs.filter(item =>
      item.name.toLocaleLowerCase().includes(normalizedQuery)
      || item.path.toLocaleLowerCase().includes(normalizedQuery),
    )
  }, [activeModal, aggregate.outputs, normalizedQuery])

  const filteredModalSubagents = useMemo(() => {
    if (activeModal !== 'subagents') return []
    return subagents.items.filter((item) => {
      if (subagentStatusFilter !== 'all' && item.status !== subagentStatusFilter) return false
      if (normalizedQuery.length === 0) return true
      return item.title.toLocaleLowerCase().includes(normalizedQuery)
        || (item.description?.toLocaleLowerCase().includes(normalizedQuery) ?? false)
        || item.id.toLocaleLowerCase().includes(normalizedQuery)
    })
  }, [activeModal, subagents.items, subagentStatusFilter, normalizedQuery])

  const filteredModalSources = useMemo(() => {
    if (activeModal !== 'sources') return []
    if (normalizedQuery.length === 0) return aggregate.sources.items
    return aggregate.sources.items.filter(item =>
      formatSourceTitle(item, tr).toLocaleLowerCase().includes(normalizedQuery)
      || item.title.toLocaleLowerCase().includes(normalizedQuery)
      || (item.url?.toLocaleLowerCase().includes(normalizedQuery) ?? false),
    )
  }, [activeModal, aggregate.sources.items, normalizedQuery, tr])

  if (!open) return null

  const visibleOutputs = aggregate.outputs.slice(0, INLINE_OUTPUT_LIMIT)
  const hasMoreOutputs = aggregate.outputs.length > INLINE_OUTPUT_LIMIT

  const totalSubagents = subagents.items.length
  const visibleInlineSubagents = subagents.items.slice(0, INLINE_SUBAGENT_LIMIT)
  const hasMoreSubagents = totalSubagents > INLINE_SUBAGENT_LIMIT
  const visibleDots = subagents.items.slice(0, MAX_VISIBLE_DOTS)
  const dotOverflow = Math.max(0, totalSubagents - MAX_VISIBLE_DOTS)
  const subagentStatParts: string[] = []
  if (subagents.runningCount > 0) subagentStatParts.push(tr('aggregate.subagentsRunning', { count: subagents.runningCount }))
  if (subagents.completedCount > 0) subagentStatParts.push(tr('aggregate.subagentsCompleted', { count: subagents.completedCount }))
  if (subagents.errorCount > 0) subagentStatParts.push(tr('aggregate.subagentsError', { count: subagents.errorCount }))
  const subagentStatSummary = subagentStatParts.join(' · ')

  const recalledCount = Math.max(aggregate.memory.recalledCount, projectedMemory?.recalledCount ?? 0)
  const writtenCount = Math.max(aggregate.memory.writtenCount, projectedMemory?.writtenCount ?? 0)
  const memorySummary = `${tr('aggregate.memoryRecalled', { count: recalledCount })} · ${tr('aggregate.memoryWritten', { count: writtenCount })}`
  const hasMemoryActivity = recalledCount > 0 || writtenCount > 0

  const webItemCount = aggregate.sources.items.filter(item => item.kind !== 'knowledge').length
  const kbItemCount = aggregate.sources.items.filter(item => item.kind === 'knowledge').length
  const effectiveWebCount = webItemCount > 0 ? webItemCount : aggregate.sources.webSearchCount + aggregate.sources.webFetchCount
  const effectiveKbCount = kbItemCount > 0 ? kbItemCount : aggregate.sources.knowledgeCitationCount
  const totalSourcesCount = aggregate.sources.items.length > 0
    ? aggregate.sources.items.length
    : effectiveWebCount + effectiveKbCount
  const visibleInlineSources = aggregate.sources.items.slice(0, INLINE_SOURCE_LIMIT)
  const hasMoreSources = aggregate.sources.items.length > INLINE_SOURCE_LIMIT
  const sourcesSummaryLabel = effectiveWebCount > 0 && effectiveKbCount > 0
    ? tr('aggregate.sourcesCombined', { web: effectiveWebCount, kb: effectiveKbCount })
    : effectiveKbCount > 0
      ? tr('aggregate.sourcesKnowledgeItems', { count: effectiveKbCount })
      : tr('aggregate.sourcesWebItems', { count: effectiveWebCount })
  const knowledgeRowLabel = knowledgeFileCount > 0
    ? tr('aggregate.knowledgeIndexed', { count: knowledgeFileCount })
    : tr('aggregate.knowledgeManage')

  const openRightbarFiles = (path?: string): void => {
    if (typeof window === 'undefined') return
    const address = path === undefined ? undefined : fileAddressFor(sessionId, cwd, path)
    window.dispatchEvent(new CustomEvent(AVENLO_OPEN_RIGHTBAR_FILES_EVENT, {
      detail: { sessionId, ...(path === undefined ? {} : { path, address }) },
    }))
  }

  const openMemoryEntry = (event: MouseEvent<HTMLElement>, mode: 'list' | 'add' = 'list'): void => {
    if (typeof window === 'undefined') return
    const anchorRect = anchorRectFor(cardRef.current, event.currentTarget)
    if (!wide) setSessionAggregateCardOpen(sessionId, false, false)
    window.dispatchEvent(new CustomEvent(AVENLO_OPEN_MEMORY_ENTRY_EVENT, {
      detail: { sessionId, mode, anchorRect },
    }))
  }

  const openKnowledgeEntry = (event: MouseEvent<HTMLElement>): void => {
    if (typeof window === 'undefined') return
    const anchorRect = anchorRectFor(cardRef.current, event.currentTarget)
    if (!wide) setSessionAggregateCardOpen(sessionId, false, false)
    window.dispatchEvent(new CustomEvent(AVENLO_OPEN_KNOWLEDGE_ENTRY_EVENT, {
      detail: { sessionId, anchorRect },
    }))
  }

  const openSubagent = (item: AggregateSubagentItem, event: MouseEvent<HTMLButtonElement>): void => {
    if (typeof window === 'undefined' || item.mode === 'external') return
    const address = {
      parentSessionId: sessionId,
      childSessionId: item.id,
      mode: item.mode,
    }
    const eventName = event.shiftKey || event.metaKey || event.ctrlKey
      ? AVENLO_OPEN_SUBAGENT_MAIN_EVENT
      : AVENLO_OPEN_SUBAGENT_ASIDE_EVENT
    window.dispatchEvent(new CustomEvent(eventName, { detail: { sessionId, address } }))
  }

  const renderSubagentRow = (item: AggregateSubagentItem, closeModalOnSelect: boolean) => {
    const modeLabel = item.mode === 'continuable'
      ? tr('aggregate.subagentModeContinuable')
      : item.mode === 'one-shot'
        ? tr('aggregate.subagentModeOneShot')
        : item.mode === 'external'
          ? tr('aggregate.subagentModeExternal')
          : undefined
    const statusLabel = item.mode === 'external'
      ? undefined
      : tr(
        item.status === 'running'
          ? 'aggregate.subagentStatusRunning'
          : item.status === 'error'
            ? 'aggregate.subagentStatusError'
            : 'aggregate.subagentStatusCompleted',
      )
    const subtitle = item.description ?? statusLabel ?? ''
    const tokenLabel = item.tokens !== undefined
      ? tr('aggregate.subagentTokens', { value: formatCompactTokens(item.tokens) })
      : undefined
    const durationLabel = item.durationMs !== undefined
      ? formatLocalizedDuration(item.durationMs, tr)
      : undefined
    return (
      <li key={item.id} className={css.subagentItem}>
        <button
          type="button"
          className={css.subagentRow}
          disabled={item.mode === 'external'}
          onClick={(event) => {
            openSubagent(item, event)
            if (closeModalOnSelect) closeExplorerModal()
          }}
        >
          <span
            aria-hidden="true"
            className={clsx(
              css.subagentIcon,
              item.status === 'running' && css.subagentIconRunning,
              item.status === 'error' && css.subagentIconError,
            )}
          >
            <SubagentStatusGlyph status={item.status} />
          </span>
          <span className={css.subagentMain}>
            <span className={css.subagentTitleLine}>
              <span className={css.subagentTitle} title={item.title}>{item.title}</span>
              {modeLabel !== undefined && (
                <span className={css.subagentModeTag}>{modeLabel}</span>
              )}
            </span>
            {subtitle.length > 0 && (
              <span className={css.subagentSubtitle} title={subtitle}>{subtitle}</span>
            )}
          </span>
          {(tokenLabel !== undefined || durationLabel !== undefined) && (
            <span className={css.subagentMetrics}>
              {tokenLabel !== undefined && <span className={css.subagentTokenMetric}>{tokenLabel}</span>}
              {durationLabel !== undefined && <span className={css.subagentDurationMetric}>{durationLabel}</span>}
            </span>
          )}
          {item.mode !== 'external' && <ChevronRightGlyph className={css.subagentRowChevron} />}
        </button>
      </li>
    )
  }

  const activeListCount = activeModal === 'outputs'
    ? filteredModalOutputs.length
    : activeModal === 'subagents'
      ? filteredModalSubagents.length
      : activeModal === 'sources'
        ? filteredModalSources.length
        : 0
  const modalTotalPages = Math.max(1, Math.ceil(activeListCount / MODAL_PAGE_SIZE))
  const safeModalPage = Math.min(modalPage, modalTotalPages)
  const pageStartIndex = (safeModalPage - 1) * MODAL_PAGE_SIZE
  const pageEndIndex = Math.min(activeListCount, pageStartIndex + MODAL_PAGE_SIZE)

  const pagedOutputs = activeModal === 'outputs'
    ? filteredModalOutputs.slice(pageStartIndex, pageEndIndex)
    : []
  const pagedSubagents = activeModal === 'subagents'
    ? filteredModalSubagents.slice(pageStartIndex, pageEndIndex)
    : []
  const pagedSources = activeModal === 'sources'
    ? filteredModalSources.slice(pageStartIndex, pageEndIndex)
    : []

  const modalTitle = activeModal === 'outputs'
    ? tr('aggregate.outputsModalTitle')
    : activeModal === 'subagents'
      ? tr('aggregate.subagentsModalTitle')
      : tr('aggregate.sourcesModalTitle')
  const modalDescription = activeModal === 'outputs'
    ? tr('aggregate.outputsModalDesc', { count: aggregate.outputs.length })
    : activeModal === 'subagents'
      ? tr('aggregate.subagentsModalDesc', { count: totalSubagents })
      : tr('aggregate.sourcesModalDesc')
  const modalSearchPlaceholder = activeModal === 'outputs'
    ? tr('aggregate.outputsSearchPlaceholder')
    : activeModal === 'subagents'
      ? tr('aggregate.subagentsSearchPlaceholder')
      : tr('aggregate.sourcesSearchPlaceholder')
  const showModalSearch = activeModal === 'outputs'
    ? aggregate.outputs.length > 0
    : activeModal === 'subagents'
      ? totalSubagents > 0
      : aggregate.sources.items.length > 0

  const explorerModalFooter = activeListCount > 0 ? (
    <div className={css.modalFooter}>
      <span className={css.modalRangeText}>
        {tr('aggregate.modalRangeSummary', {
          start: pageStartIndex + 1,
          end: pageEndIndex,
          total: activeListCount,
        })}
      </span>
      <div className={css.modalFooterActions}>
        {modalTotalPages > 1 && (
          <div className={css.modalPagination}>
            <Button
              variant="outline"
              size="sm"
              disabled={safeModalPage <= 1}
              onClick={() => { setModalPage(prev => Math.max(1, prev - 1)) }}
            >
              {tr('aggregate.modalPrevPage')}
            </Button>
            <span className={css.modalPageText}>
              {tr('aggregate.modalPageIndicator', { page: safeModalPage, pages: modalTotalPages })}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={safeModalPage >= modalTotalPages}
              onClick={() => { setModalPage(prev => Math.min(modalTotalPages, prev + 1)) }}
            >
              {tr('aggregate.modalNextPage')}
            </Button>
          </div>
        )}
      </div>
    </div>
  ) : undefined

  const explorerModal = (
    <Modal
      open={activeModal !== null}
      onClose={closeExplorerModal}
      title={modalTitle}
      description={modalDescription}
      closeLabel={tr('aggregate.modalClose')}
      {...(css.explorerModal === undefined ? {} : { className: css.explorerModal })}
      {...(css.explorerModalContent === undefined ? {} : { contentClassName: css.explorerModalContent })}
      {...(explorerModalFooter === undefined ? {} : { footer: explorerModalFooter })}
    >
      <div className={css.modalBodyWrap} data-aggregate-modal={activeModal ?? undefined}>
        {showModalSearch && (
          <div className={css.modalSearchBar}>
            <span className={css.modalSearchIcon} aria-hidden="true">
              <SearchGlyph />
            </span>
            <input
              type="search"
              data-modal-autofocus=""
              className={css.modalSearchInput}
              value={modalQuery}
              placeholder={modalSearchPlaceholder}
              aria-label={modalSearchPlaceholder}
              onChange={(event) => {
                setModalQuery(event.currentTarget.value)
                setModalPage(1)
              }}
            />
            {modalQuery.length > 0 && (
              <button
                type="button"
                className={css.modalSearchClear}
                aria-label={tr('aggregate.modalSearchClear')}
                onClick={() => {
                  setModalQuery('')
                  setModalPage(1)
                }}
              >
                <CloseGlyph />
              </button>
            )}
          </div>
        )}

        {activeModal === 'subagents' && totalSubagents > 0 && (
          <div className={css.modalFilterBar} role="tablist" aria-label={tr('aggregate.subagentsTitle')}>
            {([
              { id: 'all', label: tr('aggregate.subagentsFilterAll', { count: totalSubagents }) },
              { id: 'running', label: tr('aggregate.subagentsFilterRunning', { count: subagents.runningCount }) },
              { id: 'completed', label: tr('aggregate.subagentsFilterCompleted', { count: subagents.completedCount }) },
              { id: 'error', label: tr('aggregate.subagentsFilterError', { count: subagents.errorCount }) },
            ] as const).map(tab => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={subagentStatusFilter === tab.id}
                className={clsx(css.filterPill, subagentStatusFilter === tab.id && css.filterPillActive)}
                onClick={() => {
                  setSubagentStatusFilter(tab.id)
                  setModalPage(1)
                }}
              >
                {tab.label}
              </button>
            ))}
          </div>
        )}

        <div className={css.modalListScroll}>
          {activeModal === 'outputs' && (
            pagedOutputs.length === 0 ? (
              <p className={css.modalEmptyState}>{tr('aggregate.modalNoMatches')}</p>
            ) : (
              <ul className={css.modalList}>
                {pagedOutputs.map(item => (
                  <li key={item.path} className={css.modalListItem}>
                    <button
                      type="button"
                      className={css.modalOutputRow}
                      title={item.path}
                      onClick={() => {
                        openRightbarFiles(item.path)
                        closeExplorerModal()
                      }}
                    >
                      <span className={css.fileGlyphWrap} aria-hidden="true">
                        <DocumentGlyph />
                      </span>
                      <span className={css.modalItemMain}>
                        <span className={css.modalItemTitle}>{item.name}</span>
                        <span className={css.modalItemSub}>{item.path}</span>
                      </span>
                      <ChevronRightGlyph className={css.subagentRowChevron} />
                    </button>
                  </li>
                ))}
              </ul>
            )
          )}

          {activeModal === 'subagents' && (
            pagedSubagents.length === 0 ? (
              <p className={css.modalEmptyState}>{tr('aggregate.modalNoMatches')}</p>
            ) : (
              <ul className={css.modalSubagentList}>
                {pagedSubagents.map(item => renderSubagentRow(item, true))}
              </ul>
            )
          )}

          {activeModal === 'sources' && (
            aggregate.sources.items.length === 0 ? (
              <div className={css.modalEmptyBlock}>
                <p className={css.modalEmptyState}>{tr('aggregate.sourcesModalEmpty')}</p>
                <p className={css.modalEmptyHint}>{tr('aggregate.sourcesModalEmptyHint')}</p>
              </div>
            ) : pagedSources.length === 0 ? (
              <p className={css.modalEmptyState}>{tr('aggregate.modalNoMatches')}</p>
            ) : (
              <ul className={css.modalList}>
                {pagedSources.map((source) => {
                  const kindLabel = source.kind === 'knowledge'
                    ? tr('aggregate.sourcesKindKnowledge')
                    : source.kind === 'fetch'
                      ? tr('aggregate.sourcesKindFetch')
                      : tr('aggregate.sourcesKindSearch')
                  const safeUrl = isSafeExternalUrl(source.url)
                  const SourceGlyph = source.kind === 'knowledge' ? BookGlyph : GlobeGlyph
                  const displayTitle = formatSourceTitle(source, tr)
                  return (
                    <li key={source.key} className={css.modalListItem}>
                      {safeUrl ? (
                        <a
                          className={css.modalSourceRow}
                          href={source.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={source.url}
                        >
                          <span className={css.sourceGlyph} aria-hidden="true">
                            <SourceGlyph />
                          </span>
                          <span className={css.modalItemMain}>
                            <span className={css.modalItemTitleLine}>
                              <span className={css.modalItemTitle}>{displayTitle}</span>
                              <span className={css.subagentModeTag}>{kindLabel}</span>
                            </span>
                            <span className={css.modalItemSub}>{source.url}</span>
                          </span>
                        </a>
                      ) : (
                        <div className={css.modalSourceStaticRow} title={displayTitle}>
                          <span className={css.sourceGlyph} aria-hidden="true">
                            <SourceGlyph />
                          </span>
                          <span className={css.modalItemMain}>
                            <span className={css.modalItemTitleLine}>
                              <span className={css.modalItemTitle}>{displayTitle}</span>
                              <span className={css.subagentModeTag}>{kindLabel}</span>
                            </span>
                          </span>
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>
            )
          )}
        </div>
      </div>
    </Modal>
  )

  const cardBody = (
    <div
      ref={cardRef}
      className={css.card}
      data-session-aggregate-card=""
      role={wide ? undefined : 'dialog'}
      aria-modal={wide ? undefined : true}
      aria-label={tr('aggregate.cardLabel')}
    >
      {!wide && (
        <div className={css.popoverHeader}>
          <span className={css.popoverTitle}>{tr('aggregate.cardLabel')}</span>
          <button
            type="button"
            className={css.popoverClose}
            aria-label={tr('aggregate.toggleClose')}
            onClick={() => { setSessionAggregateCardOpen(sessionId, false, false) }}
          >
            <CloseGlyph />
          </button>
        </div>
      )}
      <div className={css.cardSections}>
        {/* 1. Outputs */}
        <section className={css.section} aria-label={tr('aggregate.outputsTitle')} data-aggregate-section="outputs">
          <div className={css.sectionHeader}>
            <h3 className={css.sectionTitle}>{tr('aggregate.outputsTitle')}</h3>
            <button
              type="button"
              className={css.addButton}
              aria-label={tr('aggregate.outputsOpenFiles')}
              title={tr('aggregate.outputsOpenFiles')}
              onClick={() => { openRightbarFiles() }}
            >
              <FolderGlyph />
            </button>
          </div>
          {visibleOutputs.length === 0 ? (
            <p className={css.emptyRow}>{tr('aggregate.outputsEmpty')}</p>
          ) : (
            <>
              <ul className={css.fileList}>
                {visibleOutputs.map(item => (
                  <li key={item.path}>
                    <button
                      type="button"
                      className={css.srow}
                      title={item.path}
                      onClick={() => { openRightbarFiles(item.path) }}
                    >
                      <span className={css.fileGlyphWrap} aria-hidden="true">
                        <DocumentGlyph />
                      </span>
                      <span className={css.srowText}>{item.name}</span>
                    </button>
                  </li>
                ))}
              </ul>
              {hasMoreOutputs && (
                <button
                  type="button"
                  className={css.expandLink}
                  onClick={() => { openExplorerModal('outputs') }}
                >
                  {tr('aggregate.outputsViewAll', { count: aggregate.outputs.length })}
                </button>
              )}
            </>
          )}
        </section>

        {/* 2. Subagents */}
        <section className={css.section} aria-label={tr('aggregate.subagentsTitle')} data-aggregate-section="subagents">
          <div className={css.sectionHeader}>
            <h3 className={css.sectionTitle}>{tr('aggregate.subagentsTitle')}</h3>
            {hasMoreSubagents && (
              <button
                type="button"
                className={css.headerActionBtn}
                onClick={() => { openExplorerModal('subagents') }}
              >
                {tr('aggregate.subagentsHeaderAll', { count: totalSubagents })}
              </button>
            )}
          </div>
          {totalSubagents === 0 ? (
            <p className={css.emptyRow}>{tr('aggregate.subagentsEmpty')}</p>
          ) : (
            <>
              <button
                type="button"
                className={clsx(css.srow, css.subagentSummary)}
                aria-expanded={subagentsExpanded}
                aria-label={tr(subagentsExpanded ? 'aggregate.subagentsCollapse' : 'aggregate.subagentsExpand')}
                onClick={() => { setSubagentsExpanded(prev => !prev) }}
              >
                <span className={css.dotRow} aria-hidden="true">
                  {visibleDots.map(item => (
                    <span
                      key={item.id}
                      data-subagent-dot={item.status}
                      className={clsx(
                        css.dot,
                        item.status === 'running' && css.dotRunning,
                        item.status === 'completed' && css.dotCompleted,
                        item.status === 'error' && css.dotError,
                      )}
                    />
                  ))}
                  {dotOverflow > 0 && <span className={css.dotOverflow}>+{dotOverflow}</span>}
                </span>
                <span className={clsx(css.srowText, css.subagentCountText)}>{subagentStatSummary}</span>
                <span className={css.srowEnd}>
                  <ChevronRightGlyph expanded={subagentsExpanded} />
                </span>
              </button>
              {subagentsExpanded && (
                <>
                  <ul className={css.subagentList}>
                    {visibleInlineSubagents.map(item => renderSubagentRow(item, false))}
                  </ul>
                  {hasMoreSubagents && (
                    <button
                      type="button"
                      className={css.expandLink}
                      onClick={() => { openExplorerModal('subagents') }}
                    >
                      {tr('aggregate.subagentsViewAll', { count: totalSubagents })}
                    </button>
                  )}
                </>
              )}
            </>
          )}
        </section>

        {/* 3. Memory (+) — opens pure Memory popover; + jumps directly into manual add */}
        <section className={css.section} aria-label={tr('aggregate.memoryTitle')} data-aggregate-section="memory">
          <div className={css.sectionHeader}>
            <h3 className={css.sectionTitle}>{tr('aggregate.memoryTitle')}</h3>
            <button
              type="button"
              className={css.addButton}
              aria-label={tr('aggregate.memoryAdd')}
              title={tr('aggregate.memoryAdd')}
              onClick={(event) => { openMemoryEntry(event, 'add') }}
            >
              <PlusGlyph />
            </button>
          </div>
          <button
            type="button"
            className={clsx(css.srow, !hasMemoryActivity && css.srowMuted)}
            data-memory-state={hasMemoryActivity ? 'active' : 'empty'}
            aria-label={memorySummary}
            onClick={(event) => { openMemoryEntry(event, 'list') }}
          >
            <span className={css.srowText}>{memorySummary}</span>
            <span className={css.srowEnd}>
              <ChevronRightGlyph />
            </span>
          </button>
        </section>

        {/* 4. Sources — calm 1-line empty state; shows real web/KB citations when referenced */}
        <section className={css.section} aria-label={tr('aggregate.sourcesTitle')} data-aggregate-section="sources">
          <div className={css.sectionHeader}>
            <h3 className={css.sectionTitle}>{tr('aggregate.sourcesTitle')}</h3>
            {hasMoreSources && (
              <button
                type="button"
                className={css.headerActionBtn}
                onClick={() => { openExplorerModal('sources') }}
              >
                {tr('aggregate.sourcesHeaderAll', { count: totalSourcesCount })}
              </button>
            )}
          </div>
          {totalSourcesCount === 0 ? (
            <p className={css.emptyRow}>{tr('aggregate.sourcesEmpty')}</p>
          ) : (
            <div className={css.sourcesStack}>
              <button
                type="button"
                className={css.srow}
                aria-label={sourcesSummaryLabel}
                aria-expanded={aggregate.sources.items.length > 0 ? sourcesExpanded : undefined}
                onClick={() => {
                  if (aggregate.sources.items.length > 0) setSourcesExpanded(prev => !prev)
                }}
              >
                <span className={css.sourceGlyph} aria-hidden="true">
                  {effectiveWebCount > 0 ? <GlobeGlyph /> : <BookGlyph />}
                </span>
                <span className={css.srowText}>{sourcesSummaryLabel}</span>
                {aggregate.sources.items.length > 0 && (
                  <span className={css.srowEnd}>
                    <ChevronRightGlyph expanded={sourcesExpanded} />
                  </span>
                )}
              </button>
              {sourcesExpanded && aggregate.sources.items.length > 0 && (
                <>
                  <ul className={css.sourceLinkList}>
                    {visibleInlineSources.map((source) => {
                      const displayTitle = formatSourceTitle(source, tr)
                      return (
                        <li key={source.key}>
                          {isSafeExternalUrl(source.url) ? (
                            <a
                              className={css.sourceLink}
                              href={source.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={source.url}
                            >
                              {displayTitle}
                            </a>
                          ) : (
                            <span className={css.sourceQueryText} title={displayTitle}>{displayTitle}</span>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                  {hasMoreSources && (
                    <button
                      type="button"
                      className={css.expandLink}
                      onClick={() => { openExplorerModal('sources') }}
                    >
                      {tr('aggregate.sourcesViewAllMore', { count: aggregate.sources.items.length })}
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </section>

        {/* 5. Workspace Knowledge Base — dedicated, transparent entry decoupled from web sources */}
        <section className={css.section} aria-label={tr('aggregate.knowledgeTitle')} data-aggregate-section="knowledge">
          <div className={css.sectionHeader}>
            <h3 className={css.sectionTitle}>{tr('aggregate.knowledgeTitle')}</h3>
            <button
              type="button"
              className={css.addButton}
              aria-label={tr('aggregate.sourcesOpenKnowledge')}
              title={tr('aggregate.sourcesOpenKnowledge')}
              onClick={openKnowledgeEntry}
            >
              <PlusGlyph />
            </button>
          </div>
          <button
            type="button"
            className={clsx(css.srow, knowledgeFileCount === 0 && css.srowMuted)}
            aria-label={knowledgeRowLabel}
            onClick={openKnowledgeEntry}
          >
            <span className={css.sourceGlyph} aria-hidden="true">
              <BookGlyph />
            </span>
            <span className={css.srowText}>{knowledgeRowLabel}</span>
            <span className={css.srowEnd}>
              <ChevronRightGlyph />
            </span>
          </button>
        </section>
      </div>
    </div>
  )

  if (wide) {
    return (
      <>
        <aside className={css.rail} data-session-aggregate-host="rail" aria-label={tr('aggregate.cardLabel')}>
          {cardBody}
        </aside>
        {explorerModal}
      </>
    )
  }

  return (
    <>
      <div
        className={css.popoverBackdrop}
        data-session-aggregate-backdrop=""
        aria-hidden="true"
        onClick={() => { setSessionAggregateCardOpen(sessionId, false, false) }}
      />
      <div className={css.popoverHost} data-session-aggregate-host="popover">
        {cardBody}
      </div>
      {explorerModal}
    </>
  )
}
