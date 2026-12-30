/**
 * Instance-scoped, SessionId-isolated widget HTML store and 3-strike circuit breaker
 * supporting `avenlo_explain_widget` `action: 'update'` in-place patching.
 *
 * Holds zero module-level mutable state; every plugin instance owns its own store and
 * cleans up session buckets on `agent/disposed` and plugin disposal.
 *
 * @module @deepseek-ai/dsh-avenlo-explain/widget-patch-store
 */

import { randomBytes } from 'node:crypto'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { isPlainRecord } from './shared-utils.ts'
import { EXPLAIN_META_KIND, EXPLAIN_TOOL_NAME } from './types.ts'

/** Maximum sanitized widgets retained per root session (LRU eviction beyond this bound). */
export const MAX_WIDGETS_PER_SESSION = 16

/** Consecutive failures in the same category before the circuit breaker trips and halts retries. */
export const STOP_AFTER = 3

/** Maximum concurrent sessions retained in one store instance to guard against leaks. */
export const MAX_TRACKED_SESSIONS = 256

const PATCH_CONTEXT_CHARS = 160
const MIN_ANCHOR_CHARS = 12

/** Machine-readable failure buckets tracked by the consecutive-failure circuit breaker. */
export type ExplainFailureCategory =
  | 'args'
  | 'widget_not_found'
  | 'patch_not_found'
  | 'patch_ambiguous'
  | 'sanitize_size'
  | 'sanitize_inline_handler'
  | 'sanitize_offline'
  | 'sanitize_security'
  | 'sanitize_other'

/** Sanitized widget snapshot cached per session for subsequent `action: "update"` patches. */
export interface StoredExplainWidget {
  readonly widgetId: string
  readonly title: string
  readonly summary?: string
  readonly html: string
  readonly preferredHeight?: number
  readonly sizeBytes: number
}

/** Result of recording one failure into the per-session consecutive-failure tracker. */
export interface ExplainFailureRecord {
  readonly category: ExplainFailureCategory
  readonly count: number
  readonly tripped: boolean
}

interface SessionWidgetBucket {
  readonly widgets: Map<string, StoredExplainWidget>
  latestWidgetId: string | undefined
  failureStreak: { category: ExplainFailureCategory; count: number } | undefined
}

function countNonOverlapping(haystack: string, needle: string): number {
  let count = 0
  let at = haystack.indexOf(needle)
  while (at !== -1) {
    count += 1
    at = haystack.indexOf(needle, at + needle.length)
  }
  return count
}

function describeNearestAnchor(baseHtml: string, oldStr: string): string {
  let matched = 0
  let high = oldStr.length
  while (matched < high) {
    const mid = Math.ceil((matched + high) / 2)
    if (baseHtml.includes(oldStr.slice(0, mid))) {
      matched = mid
    } else {
      high = mid - 1
    }
  }
  if (matched < MIN_ANCHOR_CHARS) {
    return '未找到近似锚点，说明卡片内容已与预期偏离，建议核对上下文或改用 action="create" 重新渲染。'
  }
  const offset = baseHtml.indexOf(oldStr.slice(0, matched))
  const actualSlice = JSON.stringify(baseHtml.slice(offset, offset + PATCH_CONTEXT_CHARS))
  return `前 ${String(matched)} 个字符在偏移 ${String(offset)} 处匹配，实际内容为 ${actualSlice}；请据此校正 old_str 后重试。`
}

/**
 * Apply one exact, unique string replacement against a stored widget's sanitized HTML.
 * Rejects empty, missing, or ambiguous `oldStr` with an actionable {@link ToolArgsError}.
 * @param baseHtml - Current sanitized HTML of the target widget.
 * @param oldStr - Exact text to replace (whitespace included); must match once.
 * @param newStr - Replacement text (empty string deletes the matched region).
 * @returns Patched HTML string ready for full re-sanitization.
 */
export function applyExplainHtmlPatch(baseHtml: string, oldStr: string, newStr: string): string {
  if (oldStr.length === 0) {
    throw new ToolArgsError(['explain: update 模式下 old_str 不能为空，请提供要替换的精确原文片段。'])
  }
  const first = baseHtml.indexOf(oldStr)
  if (first === -1) {
    throw new ToolArgsError([
      `explain: update 补丁未命中目标微件中的 old_str。${describeNearestAnchor(baseHtml, oldStr)}`,
    ])
  }
  if (baseHtml.indexOf(oldStr, first + oldStr.length) !== -1) {
    const hits = countNonOverlapping(baseHtml, oldStr)
    throw new ToolArgsError([
      `explain: update 补丁中的 old_str 在目标微件中命中了 ${String(hits)} 处（必须唯一命中 1 处）；请补充更多前后文确保唯一匹配。`,
    ])
  }
  return `${baseHtml.slice(0, first)}${newStr}${baseHtml.slice(first + oldStr.length)}`
}

/**
 * Classify a validation, patch, or sanitization error into a stable circuit-breaker bucket.
 * @param error - Thrown error from argument validation, patch lookup, or HTML sanitization.
 * @returns Failure category used to count consecutive retries.
 */
export function classifyExplainFailure(error: unknown): ExplainFailureCategory {
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('未命中目标微件中的 old_str')) return 'patch_not_found'
  if (message.includes('命中了') && message.includes('必须唯一命中 1 处')) return 'patch_ambiguous'
  if (message.includes('未找到 widget_id') || message.includes('尚未渲染过微件')) return 'widget_not_found'
  if (message.includes('超出上限') || message.includes('128 KiB')) return 'sanitize_size'
  if (message.includes('禁止使用内联事件处理器属性')) return 'sanitize_inline_handler'
  if (message.includes('离线沙箱')) return 'sanitize_offline'
  if (
    message.includes('iframe')
    || message.includes('foreignObject')
    || message.includes('SMIL')
    || message.includes('marker')
    || message.includes('javascript:')
    || message.includes('href/xlink:href')
    || message.includes('原始文本标签')
  ) {
    return 'sanitize_security'
  }
  if (error instanceof ToolArgsError) return 'args'
  return 'sanitize_other'
}

/**
 * Format the circuit-breaker directive appended once consecutive failures reach {@link STOP_AFTER}.
 * Includes the `STOP:` marker recognized by `self-repair.ts` so self-repair never fights the fuse.
 * @param category - Tripped failure category.
 * @param count - Consecutive failure count.
 * @returns Model-facing stop instruction.
 */
export function formatCircuitBreakerNotice(category: ExplainFailureCategory, count: number): string {
  return `\n\nSTOP: avenlo_explain_widget 已连续 ${String(count)} 次因同类错误（${category}）失败并触发熔断。`
    + '请立即停止重复调用 avenlo_explain_widget，改为直接用简洁清晰的纯文本向用户完成讲解，并说明无法渲染微件的具体原因。'
}

/**
 * Read-only scan over persisted session events reconstructing the latest sanitized
 * `avenlo-explain` widget snapshots in chronological order (for post-restart `action: "update"` hydration).
 * Skips failed `tool/result` records and non-explain tool calls.
 * @param events - Immutable session event log slice (`0 .. session.seq - 1`).
 * @param maxWidgets - Maximum most-recent widgets to keep (defaults to {@link MAX_WIDGETS_PER_SESSION}).
 * @returns Reconstructed stored widget snapshots ordered from least-recent to most-recent.
 */
export function extractExplainWidgetsFromSessionEvents(
  events: readonly SessionEvent[],
  maxWidgets: number = MAX_WIDGETS_PER_SESSION,
): StoredExplainWidget[] {
  const limit = Math.max(1, Math.trunc(maxWidgets))
  const callNames = new Map<string, string>()
  const widgets = new Map<string, StoredExplainWidget>()

  for (const event of events) {
    if (event.type === 'tool/call') {
      callNames.set(String(event.data.callId), event.data.name)
      continue
    }
    if (event.type !== 'tool/result') continue
    if (event.data.message.isError === true || event.data.error !== undefined) continue
    const callId = String(event.data.message.toolCallId || event.data.message.source.callId)
    const toolName = callNames.get(callId)
    if (toolName !== undefined && toolName !== EXPLAIN_TOOL_NAME) continue

    const meta = event.data.meta
    if (!isPlainRecord(meta) || meta['kind'] !== EXPLAIN_META_KIND) continue
    const html = meta['html']
    const title = meta['title']
    if (typeof html !== 'string' || html.length === 0 || typeof title !== 'string' || title.trim().length === 0) {
      continue
    }
    const rawWidgetId = meta['widgetId']
    const widgetId = typeof rawWidgetId === 'string' && rawWidgetId.trim().length > 0
      ? rawWidgetId.trim()
      : `w_seq_${String(event.seq)}`
    const summary = typeof meta['summary'] === 'string' ? meta['summary'] : undefined
    const rawHeight = meta['preferredHeight']
    const preferredHeight = typeof rawHeight === 'number' && Number.isFinite(rawHeight)
      ? Math.round(rawHeight)
      : undefined
    const rawSize = meta['sizeBytes']
    const sizeBytes = typeof rawSize === 'number' && Number.isInteger(rawSize) && rawSize >= 0
      ? rawSize
      : Buffer.byteLength(html, 'utf8')

    widgets.delete(widgetId)
    widgets.set(widgetId, {
      widgetId,
      title,
      ...(summary === undefined ? {} : { summary }),
      html,
      ...(preferredHeight === undefined ? {} : { preferredHeight }),
      sizeBytes,
    })
    while (widgets.size > limit) {
      const oldestId = widgets.keys().next().value
      if (oldestId === undefined) break
      widgets.delete(oldestId)
    }
  }

  return [...widgets.values()]
}

/**
 * Instance-scoped store holding per-session sanitized widget HTML (bounded LRU) and consecutive failure streaks.
 */
export class ExplainWidgetPatchStore {
  private readonly sessions = new Map<string, SessionWidgetBucket>()

  constructor(
    private readonly maxWidgetsPerSession: number = MAX_WIDGETS_PER_SESSION,
    private readonly stopAfter: number = STOP_AFTER,
  ) {}

  private ensureBucket(sessionId: string): SessionWidgetBucket {
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) {
      this.sessions.delete(sessionId)
      this.sessions.set(sessionId, existing)
      return existing
    }
    const created: SessionWidgetBucket = {
      widgets: new Map(),
      latestWidgetId: undefined,
      failureStreak: undefined,
    }
    this.sessions.set(sessionId, created)
    while (this.sessions.size > MAX_TRACKED_SESSIONS) {
      const oldest = this.sessions.keys().next().value
      if (oldest === undefined) break
      this.sessions.delete(oldest)
    }
    return created
  }

  /**
   * Generate a short stable widget identifier (`w_<8 hex>`) unique within `sessionId`.
   * @param sessionId - Owning root session identifier.
   * @returns Newly minted widget id.
   */
  nextWidgetId(sessionId: string): string {
    const bucket = this.sessions.get(sessionId)
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const candidate = `w_${randomBytes(4).toString('hex')}`
      if (bucket === undefined || !bucket.widgets.has(candidate)) {
        return candidate
      }
    }
    return `w_${randomBytes(6).toString('hex')}`
  }

  /**
   * Save or update a sanitized widget for `sessionId`, enforcing the per-session LRU ceiling
   * and resetting any prior consecutive failure streak.
   * @param sessionId - Owning root session identifier.
   * @param widget - Sanitized widget record to cache.
   */
  save(sessionId: string, widget: StoredExplainWidget): void {
    const bucket = this.ensureBucket(sessionId)
    bucket.widgets.delete(widget.widgetId)
    bucket.widgets.set(widget.widgetId, widget)
    bucket.latestWidgetId = widget.widgetId
    bucket.failureStreak = undefined
    while (bucket.widgets.size > this.maxWidgetsPerSession) {
      const oldestId = bucket.widgets.keys().next().value
      if (oldestId === undefined) break
      bucket.widgets.delete(oldestId)
    }
  }

  /**
   * Hydrate historical widgets recovered from a resumed `Session` event log without clobbering
   * newer live in-memory entries or resetting the consecutive-failure circuit breaker.
   * @param sessionId - Owning root session identifier.
   * @param widgets - Historical widgets ordered from oldest to most recent.
   * @returns Number of previously absent widgets hydrated into the session bucket.
   */
  hydrate(sessionId: string, widgets: readonly StoredExplainWidget[]): number {
    if (widgets.length === 0) return 0
    const bucket = this.ensureBucket(sessionId)
    const liveEntries = [...bucket.widgets.entries()]
    const liveIds = new Set(bucket.widgets.keys())
    const hydrated: StoredExplainWidget[] = []
    for (const widget of widgets) {
      if (!liveIds.has(widget.widgetId)) {
        hydrated.push(widget)
      }
    }
    if (hydrated.length === 0) return 0

    const combined: Array<readonly [string, StoredExplainWidget]> = [
      ...hydrated.map((widget): readonly [string, StoredExplainWidget] => [widget.widgetId, widget]),
      ...liveEntries,
    ]
    const trimmed = combined.length > this.maxWidgetsPerSession
      ? combined.slice(combined.length - this.maxWidgetsPerSession)
      : combined

    bucket.widgets.clear()
    for (const [id, widget] of trimmed) {
      bucket.widgets.set(id, widget)
    }
    if (bucket.latestWidgetId === undefined || !bucket.widgets.has(bucket.latestWidgetId)) {
      bucket.latestWidgetId = trimmed.at(-1)?.[0]
    }
    let inserted = 0
    for (const [id] of trimmed) {
      if (!liveIds.has(id)) inserted += 1
    }
    return inserted
  }

  /**
   * Look up a cached widget by exact `widgetId` within `sessionId`.
   * @param sessionId - Owning root session identifier.
   * @param widgetId - Previously issued widget id.
   * @returns Stored widget snapshot, or `undefined` when absent or evicted.
   */
  get(sessionId: string, widgetId: string): StoredExplainWidget | undefined {
    const bucket = this.sessions.get(sessionId)
    if (bucket === undefined) return undefined
    const found = bucket.widgets.get(widgetId)
    if (found === undefined) return undefined
    bucket.widgets.delete(widgetId)
    bucket.widgets.set(widgetId, found)
    return found
  }

  /**
   * Look up the most recently created or updated widget for `sessionId`.
   * @param sessionId - Owning root session identifier.
   * @returns Most recent stored widget, or `undefined` when none exists.
   */
  getLatest(sessionId: string): StoredExplainWidget | undefined {
    const bucket = this.sessions.get(sessionId)
    if (bucket === undefined || bucket.latestWidgetId === undefined) return undefined
    return bucket.widgets.get(bucket.latestWidgetId)
  }

  /**
   * List currently cached widget IDs for `sessionId` in LRU-to-most-recent order.
   * @param sessionId - Owning root session identifier.
   * @returns Array of cached widget IDs.
   */
  listIds(sessionId: string): readonly string[] {
    const bucket = this.sessions.get(sessionId)
    return bucket === undefined ? [] : [...bucket.widgets.keys()]
  }

  /**
   * Record one failure under `category` for `sessionId` and report whether the circuit breaker tripped.
   * Switching failure categories resets the consecutive streak to 1.
   * @param sessionId - Owning root session identifier.
   * @param category - Classified failure bucket.
   * @returns Updated streak count and `tripped` flag.
   */
  recordFailure(sessionId: string, category: ExplainFailureCategory): ExplainFailureRecord {
    const bucket = this.ensureBucket(sessionId)
    const count = bucket.failureStreak?.category === category
      ? bucket.failureStreak.count + 1
      : 1
    bucket.failureStreak = { category, count }
    return {
      category,
      count,
      tripped: count >= this.stopAfter,
    }
  }

  /** Clear consecutive failure state for `sessionId` without discarding cached widgets. */
  resetFailures(sessionId: string): void {
    const bucket = this.sessions.get(sessionId)
    if (bucket !== undefined) {
      bucket.failureStreak = undefined
    }
  }

  /** Release all cached widgets and failure state belonging to `sessionId`. */
  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  /** Release every tracked session bucket (invoked on plugin disposal). */
  clearAll(): void {
    this.sessions.clear()
  }

  /** Count of sessions currently tracked in this store (for diagnostics and tests). */
  get sessionCount(): number {
    return this.sessions.size
  }
}
