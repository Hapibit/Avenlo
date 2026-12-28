/**
 * OneBot v11 WebSocket frame parsing, 64-bit snowflake/OpenID preservation, wire ID conversion,
 * and panic-silent blocked action vocabulary.
 *
 * @module packages/avenlo/qq/src/onebot-frame.ts
 */

import { normalizeOneBotMessageEvent } from './qq-onebot-codec.ts'
import type { InboundQqMessage } from './types.ts'

/** Minimal evented WebSocket interface compatible with `ws` and test doubles. */
export interface WebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(): void
  ping?(): void
  on(event: 'open', listener: () => void): void
  on(event: 'close', listener: (code?: number, reason?: Buffer | string) => void): void
  on(event: 'message', listener: (data: Buffer | string) => void): void
  on(event: 'error', listener: (err: Error) => void): void
}

/** Standard OneBot v11 action reply payload (`{ message_id }` or `null`). */
export type OneBotActionData = Record<string, unknown> | string | number | null

/** WebSocket constructor signature accepted by `resolveWsCtor`. */
export type WsCtorLike = new (url: string, opts: { headers: Record<string, string> }) => WebSocketLike

function isWsCtor(fn: unknown): fn is WsCtorLike {
  return typeof fn === 'function'
}

/**
 * Resolve a `WebSocket` constructor from an ESM/CJS dynamic import of `ws`.
 * @param mod - Dynamically imported `ws` module namespace.
 * @returns WebSocket constructor function.
 */
export function resolveWsCtor(mod: unknown): WsCtorLike {
  if (isWsCtor(mod)) return mod
  if (typeof mod === 'object' && mod !== null) {
    if ('default' in mod && isWsCtor(mod.default)) return mod.default
    if ('WebSocket' in mod && isWsCtor(mod.WebSocket)) return mod.WebSocket
  }
  throw new Error('ws module did not expose a WebSocket constructor')
}

/**
 * Convert a QQ user/group id to a safe JSON number when `<= MAX_SAFE_INTEGER`, preserving strings for 64-bit/OpenID ids.
 * @param rawId - Validated QQ user or group id string.
 * @returns Wire-safe OneBot v11 `user_id` / `group_id` value.
 */
export function toOneBotWireId(rawId: string): number | string {
  const s = rawId.trim()
  if (!/^[1-9]\d{0,15}$/u.test(s)) return s
  const n = Number(s)
  return Number.isSafeInteger(n) && `${n}` === s ? n : s
}

const ID_JSON_KEYS: ReadonlySet<string> = new Set([
  'user_id',
  'group_id',
  'message_id',
  'qq',
  'self_id',
  'target_id',
  'sender_id',
])

/** Outbound OneBot v11 actions physically blocked while Panic Silent is latched. */
export const SILENT_BLOCKED_ACTIONS: ReadonlySet<string> = new Set([
  'send_private_msg',
  'send_group_msg',
  'send_msg',
  'send_group_forward_msg',
  'send_private_forward_msg',
  'send_forward_msg',
  'send_like',
  'send_poke',
  'group_poke',
  'friend_poke',
  'send_group_poke',
  'send_friend_poke',
  'set_input_status',
  'add_custom_face',
])

type JsonReviverContext = { readonly source?: string }

const LONG_INT_SOURCE_RE = /^-?\d{16,}$/u

function hasLongIntegerLiteral(text: string): boolean {
  let run = 0
  let inString = false
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (inString) {
      if (code === 0x5c) {
        i += 1
      } else if (code === 0x22) {
        inString = false
      }
      continue
    }
    if (code === 0x22) {
      inString = true
      run = 0
      continue
    }
    if (code >= 0x30 && code <= 0x39) {
      run += 1
      if (run >= 16) return true
    } else if (run > 0 && (code === 0x65 || code === 0x45)) {
      return true
    } else {
      run = 0
    }
  }
  return false
}

function oneBotIdReviver(key: string, value: unknown, context?: JsonReviverContext): unknown {
  if (
    typeof value === 'number'
    && Number.isInteger(value)
    && ID_JSON_KEYS.has(key)
    && context?.source
    && (LONG_INT_SOURCE_RE.test(context.source) || !Number.isSafeInteger(value))
  ) {
    return context.source
  }
  return value
}

/**
 * Parse a raw OneBot v11 JSON frame, using plain `JSON.parse` on the fast path when no 16+ digit
 * or scientific-notation numeric literal appears outside strings, and falling back to a singleton
 * reviver to preserve exact 64-bit IDs.
 * @param text - Raw UTF-8 JSON text received from the OneBot WebSocket.
 * @returns Parsed OneBot v11 payload object.
 */
export function parseOneBotJsonFrame(text: string): Record<string, unknown> {
  if (!hasLongIntegerLiteral(text)) {
    return JSON.parse(text) as Record<string, unknown>
  }
  return JSON.parse(text, oneBotIdReviver) as Record<string, unknown>
}

/**
 * Normalize a raw OneBot v11 JSON message frame into an `InboundQqMessage`, ignoring non-message or self frames.
 * @param raw - Parsed OneBot v11 JSON payload.
 * @param selfQqId - Bot's own QQ identifier.
 * @param nowMs - Local receipt timestamp in milliseconds (anchors coalescer timing against server clock skew).
 * @returns Normalized message or `null` when ignored.
 */
export function normalizeOneBotEvent(
  raw: Record<string, unknown>,
  selfQqId: string,
  nowMs = Date.now(),
): InboundQqMessage | null {
  return normalizeOneBotMessageEvent(raw, selfQqId, nowMs)
}
