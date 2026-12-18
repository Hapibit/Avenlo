/** Per-session transient store holding pending explain-lab distillation context for the graph sidebar. */

/** Sanitized explain-lab distillation payload awaiting merge in the right-side graph workbench. */
export interface PendingDistillContext {
  readonly sessionId: string
  readonly distillId?: string
  readonly title: string
  readonly state?: string
  readonly receivedAt: number
}

/** Event name dispatched by `ui-avenlo-explain` when requesting graph distillation. */
export const DISTILL_GRAPH_EVENT = 'avenlo-explain:distill-graph'

/** Event name dispatched when a pending explain-lab distillation has been handled or dismissed. */
export const DISTILL_GRAPH_CLEAR_EVENT = 'avenlo-explain:distill-graph-clear'

/** Maximum number of sessions retained in the transient pending distillation store. */
export const MAX_PENDING_DISTILL_SESSIONS = 20

const MAX_TITLE_CHARS = 120
const MAX_STATE_CHARS = 320

const pendingBySession = new Map<string, PendingDistillContext>()
const listeners = new Set<() => void>()

function emitChange(): void {
  for (const listener of [...listeners]) {
    listener()
  }
}

function cleanSingleLine(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/\s+/gu, ' ').trim().slice(0, maxChars).trim()
}

/**
 * Validate and store an incoming `avenlo-explain:distill-graph` event detail for its owning session.
 * Evicts the oldest stored session entries when exceeding {@link MAX_PENDING_DISTILL_SESSIONS}.
 * @param detail - Raw `CustomEvent.detail` payload.
 * @returns Stored context when valid, otherwise `undefined`.
 */
export function recordPendingDistillContext(detail: unknown): PendingDistillContext | undefined {
  if (detail === null || typeof detail !== 'object' || Array.isArray(detail)) return undefined
  const record = detail as Record<string, unknown>
  const sessionId = cleanSingleLine(record.sessionId, 128)
  const title = cleanSingleLine(record.title, MAX_TITLE_CHARS)
  if (sessionId.length === 0 || title.length === 0) return undefined
  const state = cleanSingleLine(record.state, MAX_STATE_CHARS)
  const distillId = cleanSingleLine(record.distillId, 128)
  const existing = pendingBySession.get(sessionId)
  if (
    existing !== undefined
    && existing.title === title
    && (existing.state ?? '') === state
    && (existing.distillId ?? '') === distillId
  ) {
    // Refresh recency in Map insertion order without emitting a redundant UI update.
    pendingBySession.delete(sessionId)
    pendingBySession.set(sessionId, existing)
    return existing
  }
  const entry: PendingDistillContext = {
    sessionId,
    ...(distillId.length > 0 ? { distillId } : {}),
    title,
    ...(state.length > 0 ? { state } : {}),
    receivedAt: Date.now(),
  }
  if (existing !== undefined) {
    pendingBySession.delete(sessionId)
  }
  pendingBySession.set(sessionId, entry)
  while (pendingBySession.size > MAX_PENDING_DISTILL_SESSIONS) {
    const oldestKey = pendingBySession.keys().next().value
    if (oldestKey === undefined) break
    pendingBySession.delete(oldestKey)
  }
  emitChange()
  return entry
}

/**
 * Clear a pending distillation entry from an `avenlo-explain:distill-graph-clear` event payload.
 * @param detail - Raw `CustomEvent.detail` payload containing `sessionId`.
 */
export function clearPendingDistillContextFromEvent(detail: unknown): void {
  if (detail === null || typeof detail !== 'object' || Array.isArray(detail)) return
  const record = detail as Record<string, unknown>
  const sessionId = cleanSingleLine(record.sessionId, 128)
  if (sessionId.length === 0) return
  const distillId = cleanSingleLine(record.distillId, 128)
  if (distillId.length > 0) {
    const existing = pendingBySession.get(sessionId)
    if (existing === undefined || existing.distillId !== distillId) return
  }
  clearPendingDistillContext(sessionId)
}

/**
 * Safely substitute `{title}`, `{state}`, `{graphName}`, and `{filePart}` placeholders in a single pass.
 * Uses a callback replacer so `$&`/`$$` patterns and literal placeholder substrings in values are never re-interpreted.
 * @param template - Localized prompt template.
 * @param values - Replacement values for each placeholder.
 * @returns Formatted prompt string.
 */
export function formatDistillMergeDraft(
  template: string,
  values: {
    readonly title: string
    readonly state?: string
    readonly graphName: string
    readonly filePart: string
  },
): string {
  const replacements: Record<string, string> = {
    '{title}': values.title,
    '{state}': values.state ?? '',
    '{graphName}': values.graphName,
    '{filePart}': values.filePart,
  }
  return template.replace(/\{(?:title|state|graphName|filePart)\}/gu, token => replacements[token] ?? token)
}

/**
 * Read the pending explain-lab distillation context for `sessionId`, if any.
 * @param sessionId - Target Session identifier.
 * @returns Pending context or `undefined`.
 */
export function getPendingDistillContext(sessionId: string): PendingDistillContext | undefined {
  return pendingBySession.get(sessionId)
}

/**
 * Dismiss the pending explain-lab distillation context for `sessionId`.
 * @param sessionId - Target Session identifier.
 */
export function clearPendingDistillContext(sessionId: string): void {
  if (pendingBySession.delete(sessionId)) {
    emitChange()
  }
}

/**
 * Subscribe to changes in the pending distillation store (compatible with `useSyncExternalStore`).
 * @param listener - Change callback.
 * @returns Unsubscribe function.
 */
export function subscribePendingDistillContext(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Clear all stored distillation contexts (test helper). */
export function resetPendingDistillContexts(): void {
  if (pendingBySession.size > 0) {
    pendingBySession.clear()
    emitChange()
  }
}
