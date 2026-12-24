/**
 * Pure state helpers and inbox projection parser for the HotInject steering
 * & honest revocable queue dock.
 */
import type { SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'

/** Branded item id accepted by `ISession.updateQueue`. */
export type HotInjectQueueItemId = Parameters<SessionFace['updateQueue']>[0]

/** Union action accepted by `ISession.updateQueue`. */
export type HotInjectQueueAction = Parameters<SessionFace['updateQueue']>[1]

/** Maximum character length accepted by the HotInject input bar. */
export const HOT_INJECT_MAX_CHARS = 2000

/** How long a transient sent/failed acknowledgement stays visible in ms. */
export const HOT_INJECT_ACK_MS = 1800

/** Conservative timeout before an unconfirmed `awaiting_projection` revoke becomes retryable. */
export const HOT_INJECT_REVOKE_TIMEOUT_MS = 12_000

/** One host-confirmed inbox item exposed by `session.projections.faceOf('inbox')`. */
export interface HotInjectQueueItem {
  readonly id: HotInjectQueueItemId
  readonly lane: 'next-step' | 'next-turn'
  readonly status: 'steering' | 'pending'
  readonly text: string
  readonly hasAttachments: boolean
}

/** Explicit send state machine (single source of truth; no scattered booleans). */
export type HotInjectSendState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'sending' }
  | { readonly kind: 'sent' }
  | { readonly kind: 'failed'; readonly message: string }

/**
 * Honest per-item revocation state:
 * - `revoking`: `updateQueue(itemId, { kind: 'remove' })` is in flight.
 * - `awaiting_projection`: host returned `{ ok: true }`, waiting for host `inbox`
 *   projection to drop the item (never optimistically removed!).
 * - `failed`: host rejected revocation (e.g. already picked up by the model).
 */
export type HotInjectRevokeEntry =
  | { readonly kind: 'revoking' }
  | { readonly kind: 'awaiting_projection' }
  | { readonly kind: 'failed'; readonly code: string | undefined; readonly message: string }

export type HotInjectRevokeMap = Readonly<Record<string, HotInjectRevokeEntry>>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseInboxLane(
  rawList: unknown,
  lane: 'next-step' | 'next-turn',
): HotInjectQueueItem[] {
  if (!Array.isArray(rawList)) return []
  const items: HotInjectQueueItem[] = []
  for (const candidate of rawList) {
    if (!isRecord(candidate) || typeof candidate.id !== 'string' || candidate.id === '') continue
    const textParts: string[] = []
    let hasAttachments = false
    if (Array.isArray(candidate.content)) {
      for (const block of candidate.content) {
        if (!isRecord(block)) continue
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text)
        } else if (block.type === 'image' || block.type === 'file') {
          hasAttachments = true
        }
      }
    }
    const text = textParts.join(' ').replace(/\s+/gu, ' ').trim()
    items.push({
      id: candidate.id as HotInjectQueueItemId,
      lane,
      status: lane === 'next-step' ? 'steering' : 'pending',
      text,
      hasAttachments,
    })
  }
  return items
}

/**
 * Parse raw host `inbox` projection (`{ 'next-step': [...], 'next-turn': [...] }`)
 * into ordered steering + pending queue items.
 */
export function parseInboxProjection(raw: unknown): readonly HotInjectQueueItem[] {
  if (!isRecord(raw)) return []
  const steering = parseInboxLane(raw['next-step'], 'next-step')
  const pending = parseInboxLane(raw['next-turn'], 'next-turn')
  return [...steering, ...pending]
}

/**
 * Zero-silence visibility gate: render only while the Session is actively
 * running OR still owns pending/steering inbox items.
 */
export function shouldShowHotInjectDock(
  running: boolean,
  items: readonly HotInjectQueueItem[],
): boolean {
  return running || items.length > 0
}

/** Single shared gate for Enter submission and the Steer button's `disabled` state. */
export function canSubmitHotInject(
  sendState: HotInjectSendState,
  sessionId: string,
  draft: string,
  running: boolean,
): boolean {
  if (!running) return false
  if (sendState.kind === 'sending') return false
  if (sessionId.trim() === '') return false
  const trimmed = draft.trim()
  return trimmed.length > 0 && trimmed.length <= HOT_INJECT_MAX_CHARS
}

/** Reconcile the revoke map against the latest host `inbox` items, dropping settled entries. */
export function reconcileRevokeMap(
  current: HotInjectRevokeMap,
  liveItems: readonly HotInjectQueueItem[],
): HotInjectRevokeMap {
  const keys = Object.keys(current)
  if (keys.length === 0) return current
  const liveIds = new Set<string>(liveItems.map(item => item.id))
  let changed = false
  const next: Record<string, HotInjectRevokeEntry> = {}
  for (const key of keys) {
    const entry = current[key]
    if (entry !== undefined && liveIds.has(key)) {
      next[key] = entry
    } else {
      changed = true
    }
  }
  return changed ? next : current
}

const ALREADY_CLAIMED_QUEUE_MESSAGE_RE =
  /queued\s+item.*no\s+longer\s+pending|already\s*(?:picked|claimed|consumed)/iu

/** Whether a revocation error indicates the model already claimed the queued message. */
export function isAlreadyClaimedQueueError(code: string | undefined, message: string): boolean {
  if (code === 'session/queue-item-not-found') return true
  return ALREADY_CLAIMED_QUEUE_MESSAGE_RE.test(message)
}
