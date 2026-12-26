// OneBot v11 WebSocket JSON-RPC bridge adapted from dsh-aurabot-qq/src/onebot/client.js (MIT).
import { abortReasonToError } from './qq-shared-utils.ts'
import { buildAddCustomFacePayload } from './stickers-store.ts'
import {
  normalizeOneBotMessageEvent,
  normalizeOneBotPokeEvent,
  parseOneBotFriendList,
  parseOneBotGetMsgResult,
  parseOneBotGroupList,
  type OneBotFetchedMessage,
  type OneBotFriendEntry,
  type OneBotGroupEntry,
} from './qq-onebot-codec.ts'
import {
  asSqlString,
  type InboundQqMessage,
  type InboundQqPokeEvent,
  type LoggerLike,
} from './types.ts'
import { importDynamicModule } from './voice-dsp.ts'

/** Minimal evented WebSocket interface compatible with `ws` and test doubles. */
export interface WebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(): void
  on(event: 'open', listener: () => void): void
  on(event: 'close', listener: (code?: number, reason?: Buffer | string) => void): void
  on(event: 'message', listener: (data: Buffer | string) => void): void
  on(event: 'error', listener: (err: Error) => void): void
}

/** Standard OneBot v11 action reply payload (`{ message_id }` or `null`). */
export type OneBotActionData = Record<string, unknown> | string | number | null

type WsCtorLike = new (url: string, opts: { headers: Record<string, string> }) => WebSocketLike

function isWsCtor(fn: unknown): fn is WsCtorLike {
  return typeof fn === 'function'
}

function resolveWsCtor(mod: unknown): WsCtorLike {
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

const ID_JSON_KEYS: ReadonlySet<string> = new Set(['user_id', 'group_id', 'message_id', 'qq', 'self_id', 'target_id', 'sender_id'])

const SILENT_BLOCKED_ACTIONS: ReadonlySet<string> = new Set([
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

function parseOneBotJsonFrame(text: string): Record<string, unknown> {
  const reviver = (key: string, value: unknown, context?: JsonReviverContext): unknown => {
    if (
      typeof value === 'number'
      && Number.isInteger(value)
      && ID_JSON_KEYS.has(key)
      && context?.source
      && (/^-?\d{16,}$/u.test(context.source) || !Number.isSafeInteger(value))
    ) {
      return context.source
    }
    return value
  }
  return JSON.parse(text, reviver) as Record<string, unknown>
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

/** Configuration options for `QqOneBotClient`. */
export interface QqOneBotClientOptions {
  readonly wsUrl: string
  readonly token?: string | null | undefined
  readonly selfQqId: string
  readonly reconnectDelayMs?: number | undefined
  readonly onMessage?: ((msg: InboundQqMessage) => void) | undefined
  readonly onPoke?: ((event: InboundQqPokeEvent) => void) | undefined
  readonly createSocket?: ((url: string, headers: Record<string, string>) => Promise<WebSocketLike>) | undefined
  readonly log?: LoggerLike | undefined
}

const MAX_INGRESS_DEDUP_KEYS = 2_048
const DEFAULT_RECONNECT_BASE_MS = 3_000
const MAX_RECONNECT_DELAY_MS = 30_000
const AUTH_FAILURE_CLOSE_CODES: ReadonlySet<number> = new Set([1008, 4001, 4003])
const AUTH_FAILURE_HTTP_RE = /\b(?:401|403|unauthorized|forbidden|invalid\s+token|bad\s+token)\b/iu

/** Deduplicated OneBot v11 WebSocket JSON-RPC client with `< 10 ms` outbound panic-silent latch and ingress dedup. */
export class QqOneBotClient {
  #ws: WebSocketLike | null = null
  #connectPromise: Promise<void> | null = null
  #seq = 0
  #disposed = false
  #silentLatch = false
  #reconnectAttempt = 0
  #lastError: string | null = null
  #status: 'connected' | 'reconnecting' | 'disconnected' | 'disabled' = 'disconnected'
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null
  readonly #seenInboundKeys = new Set<string>()
  readonly #pending = new Map<string, {
    resolve: (v: unknown) => void
    reject: (e: Error) => void
    timer: ReturnType<typeof setTimeout>
    cleanup?: (() => void) | undefined
  }>()
  readonly #opts: QqOneBotClientOptions
  /** Create an OneBot v11 WebSocket client.
   * @param opts - Gateway endpoint, token, bot QQ id, and callbacks.
   */
  constructor(opts: QqOneBotClientOptions) {
    this.#opts = opts
  }

  /** Current WebSocket gateway lifecycle status. */
  get status(): 'connected' | 'reconnecting' | 'disconnected' | 'disabled' {
    return this.#status
  }

  /** Last terminal connection or authentication error message, or `null` when healthy. */
  get lastError(): string | null {
    return this.#lastError
  }

  /** Whether outbound QQ message actions are physically blocked by Panic Silent. */
  get silentLatch(): boolean {
    return this.#silentLatch
  }

  /** Toggle the physical outbound message block latch (`< 10 ms` immediate cutoff).
   * @param silent - `true` to block outbound messages; `false` to re-enable.
   */
  setSilentLatch(silent: boolean): void {
    this.#silentLatch = silent
  }

  /** Open or share an in-flight OneBot v11 WebSocket connection without leaking duplicate sockets.
   * @returns Promise settling when the socket setup attempt finishes.
   */
  connect(): Promise<void> {
    if (this.#disposed || (this.#ws && (this.#ws.readyState === 0 || this.#ws.readyState === 1))) return Promise.resolve()
    if (this.#connectPromise) return this.#connectPromise
    this.#connectPromise = this.#openSocket().finally(() => {
      this.#connectPromise = null
    })
    return this.#connectPromise
  }

  #markAuthFailure(detail: string): void {
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = null
    }
    this.#reconnectAttempt = 0
    this.#lastError = `OneBot authentication failed (${detail}); reconnect paused until credentials are updated.`
    this.#status = 'disabled'
    this.#opts.log?.warn?.(`[avenlo-qq] ${this.#lastError}`)
  }

  #scheduleReconnect(): void {
    if (this.#disposed || this.#reconnectTimer || this.#status === 'disabled') return
    const explicitDelay = this.#opts.reconnectDelayMs
    const delayMs = explicitDelay !== undefined
      ? explicitDelay
      : Math.min(MAX_RECONNECT_DELAY_MS, DEFAULT_RECONNECT_BASE_MS * (2 ** Math.min(this.#reconnectAttempt, 4)))
    this.#reconnectAttempt += 1
    this.#status = 'reconnecting'
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null
      void this.connect().then(undefined, (e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e)
        this.#opts.log?.warn?.(`[avenlo-qq] reconnect failed: ${msg}`)
      })
    }, delayMs)
  }

  async #openSocket(): Promise<void> {
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = null
    }
    if (this.#status === 'disabled') {
      this.#status = 'disconnected'
      this.#lastError = null
      this.#reconnectAttempt = 0
    }
    const headers: Record<string, string> = this.#opts.token ? { Authorization: `Bearer ${this.#opts.token}` } : {}
    const create = this.#opts.createSocket ?? (async (u: string, h: Record<string, string>) => {
      const Ctor = resolveWsCtor(await importDynamicModule('ws'))
      return new Ctor(u, { headers: h })
    })
    let ws: WebSocketLike
    try {
      ws = await create(this.#opts.wsUrl, headers)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (AUTH_FAILURE_HTTP_RE.test(msg)) {
        this.#markAuthFailure(msg)
      } else {
        this.#scheduleReconnect()
      }
      throw err
    }
    ws.on('error', (err) => {
      this.#opts.log?.warn?.(`[avenlo-qq] OneBot socket error: ${err.message}`)
      if (AUTH_FAILURE_HTTP_RE.test(err.message)) {
        this.#markAuthFailure(err.message)
      }
    })
    if (this.#disposed) {
      try {
        ws.close()
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        this.#opts.log?.warn?.(`[avenlo-qq] socket close warning: ${msg}`)
      }
      return
    }
    try {
      this.#ws?.close()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.#opts.log?.warn?.(`[avenlo-qq] previous socket close warning: ${msg}`)
    }
    this.#ws = ws
    if (ws.readyState === 1) {
      this.#status = 'connected'
      this.#reconnectAttempt = 0
      this.#lastError = null
    }
    ws.on('open', () => {
      if (this.#ws !== ws) return
      this.#status = 'connected'
      this.#reconnectAttempt = 0
      this.#lastError = null
    })
    ws.on('message', (raw) => {
      if (this.#ws !== ws) return
      try {
        const frame = parseOneBotJsonFrame(typeof raw === 'string' ? raw : raw.toString('utf8'))
        if (typeof frame.echo === 'string') {
          const hit = this.#pending.get(frame.echo)
          if (!hit) return
          clearTimeout(hit.timer)
          hit.cleanup?.()
          this.#pending.delete(frame.echo)
          if (frame.status === 'failed' || (typeof frame.retcode === 'number' && frame.retcode !== 0)) {
            hit.reject(new Error(`OneBot retcode ${asSqlString(frame.retcode, 'failed')}`))
          } else {
            hit.resolve(frame.data)
          }
          return
        }
        const msg = normalizeOneBotEvent(frame, this.#opts.selfQqId)
        if (msg) {
          const explicitMsgId = frame.message_id !== undefined && frame.message_id !== null
            ? asSqlString(frame.message_id).trim()
            : ''
          if (explicitMsgId) {
            const dedupKey = `${msg.surface}:${msg.groupId ?? msg.senderId}:${explicitMsgId}`
            if (this.#seenInboundKeys.has(dedupKey)) return
            this.#seenInboundKeys.add(dedupKey)
            if (this.#seenInboundKeys.size > MAX_INGRESS_DEDUP_KEYS) {
              const oldest = this.#seenInboundKeys.values().next()
              if (!oldest.done) this.#seenInboundKeys.delete(oldest.value)
            }
          }
          this.#opts.onMessage?.(msg)
          return
        }
        const poke = normalizeOneBotPokeEvent(frame, this.#opts.selfQqId)
        if (poke) {
          this.#opts.onPoke?.(poke)
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        this.#opts.log?.warn?.(`[avenlo-qq] bad OneBot frame: ${msg}`)
      }
    })
    ws.on('close', (code?: number, reason?: Buffer | string) => {
      if (this.#ws !== ws) return
      this.#ws = null
      this.#rejectAll('OneBot socket closed')
      if (this.#disposed) {
        this.#status = 'disconnected'
        return
      }
      if (typeof code === 'number' && AUTH_FAILURE_CLOSE_CODES.has(code)) {
        const reasonText = reason ? (typeof reason === 'string' ? reason : reason.toString('utf8')).trim() : ''
        this.#markAuthFailure(reasonText ? `code ${code}: ${reasonText}` : `code ${code}`)
        return
      }
      if (this.#status === 'disabled') return
      this.#scheduleReconnect()
    })
  }

  /** Invoke an arbitrary OneBot v11 JSON-RPC action over the active WebSocket.
   * @param action - OneBot v11 action name.
   * @param params - Action parameter payload.
   * @param timeoutMs - Per-call RPC timeout in milliseconds.
   * @param signal - Optional abort signal cancelling the pending wait.
   * @returns Resolved `data` field from the matching `echo` reply.
   */
  callAction<T = OneBotActionData>(
    action: string,
    params: Record<string, unknown>,
    timeoutMs = 10_000,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(abortReasonToError(signal))
    }
    if (this.#silentLatch && SILENT_BLOCKED_ACTIONS.has(action)) {
      return Promise.reject(new Error('PANIC_SILENT_ACTIVE'))
    }
    const ws = this.#ws
    if (!ws || ws.readyState !== 1) return Promise.reject(new Error('OneBot socket not connected'))
    const echo = `avenlo_${++this.#seq}`
    return new Promise<T>((resolve, reject) => {
      const resolveUnknown = resolve as (v: unknown) => void
      let settled = false
      let onAbort: (() => void) | undefined
      const cleanup = (): void => {
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort)
          onAbort = undefined
        }
      }
      const finishReject = (err: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        cleanup()
        this.#pending.delete(echo)
        reject(err)
      }
      const finishResolve = (v: unknown): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        cleanup()
        this.#pending.delete(echo)
        resolveUnknown(v)
      }
      const timer = setTimeout(() => {
        finishReject(new Error(`OneBot ${action} timeout`))
      }, timeoutMs)
      if (signal) {
        onAbort = () => {
          finishReject(abortReasonToError(signal))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.#pending.set(echo, { resolve: finishResolve, reject: finishReject, timer, cleanup })
      try {
        ws.send(JSON.stringify({ action, params, echo }))
      } catch (err) {
        finishReject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  /** Send a private OneBot v11 message segment array.
   * @param userId - Recipient QQ user identifier.
   * @param message - OneBot v11 segment array.
   * @param signal - Optional abort signal cancelling the pending send.
   * @returns Action response payload.
   */
  sendPrivateMsg(
    userId: string,
    message: readonly Record<string, unknown>[],
    signal?: AbortSignal,
  ): Promise<OneBotActionData> {
    return this.callAction('send_private_msg', { user_id: toOneBotWireId(userId), message }, 10_000, signal)
  }

  /** Send a group OneBot v11 message segment array.
   * @param groupId - Target QQ group identifier.
   * @param message - OneBot v11 segment array.
   * @param signal - Optional abort signal cancelling the pending send.
   * @returns Action response payload.
   */
  sendGroupMsg(
    groupId: string,
    message: readonly Record<string, unknown>[],
    signal?: AbortSignal,
  ): Promise<OneBotActionData> {
    return this.callAction('send_group_msg', { group_id: toOneBotWireId(groupId), message }, 10_000, signal)
  }

  /** Send an OneBot v11 message segment array to either a private user or a group.
   * @param target - Destination type and target QQ/group id.
   * @param segments - OneBot v11 segment array.
   * @param signal - Optional abort signal cancelling the pending send.
   * @returns Action response payload.
   */
  sendSegments(
    target: { readonly targetType: 'private' | 'group'; readonly targetId: string },
    segments: readonly Record<string, unknown>[],
    signal?: AbortSignal,
  ): Promise<OneBotActionData> {
    return target.targetType === 'group'
      ? this.sendGroupMsg(target.targetId, segments, signal)
      : this.sendPrivateMsg(target.targetId, segments, signal)
  }

  /** Fetch the bot account's friend list via OneBot v11 `get_friend_list`.
   * @param signal - Optional abort signal cancelling the pending fetch.
   * @returns Normalized friend entries.
   */
  async getFriendList(signal?: AbortSignal): Promise<OneBotFriendEntry[]> {
    const res = await this.callAction<unknown>('get_friend_list', {}, 10_000, signal)
    return parseOneBotFriendList(res)
  }

  /** Fetch the bot account's group list via OneBot v11 `get_group_list`.
   * @param signal - Optional abort signal cancelling the pending fetch.
   * @returns Normalized group entries.
   */
  async getGroupList(signal?: AbortSignal): Promise<OneBotGroupEntry[]> {
    const res = await this.callAction<unknown>('get_group_list', {}, 10_000, signal)
    return parseOneBotGroupList(res)
  }

  /** Look up a referenced message by ID via OneBot v11 `get_msg`.
   * @param messageId - Target OneBot message id.
   * @param signal - Optional abort signal cancelling the pending lookup.
   * @returns Decoded message summary or `null`.
   */
  async getMessage(messageId: string, signal?: AbortSignal): Promise<OneBotFetchedMessage | null> {
    const cleanId = messageId.trim()
    if (!cleanId) return null
    const res = await this.callAction<unknown>('get_msg', { message_id: toOneBotWireId(cleanId) }, 10_000, signal)
    return parseOneBotGetMsgResult(res)
  }

  /** Send a best-effort private chat typing indicator via NapCat/OneBot `set_input_status`.
   * @param userId - Recipient QQ user id.
   * @param eventType - OneBot/NapCat input status code (default `1` = typing).
   * @param signal - Optional abort signal cancelling the pending action.
   */
  async setInputStatus(userId: string, eventType = 1, signal?: AbortSignal): Promise<void> {
    await this.callAction('set_input_status', { user_id: toOneBotWireId(userId), event_type: eventType }, 3_000, signal)
  }

  /** Send a group poke via NapCat/OneBot `group_poke`.
   * @param groupId - Target QQ group id.
   * @param userId - Target group member QQ user id.
   * @param signal - Optional abort signal cancelling the pending action.
   * @returns Action response payload.
   */
  sendGroupPoke(groupId: string, userId: string, signal?: AbortSignal): Promise<OneBotActionData> {
    return this.callAction('group_poke', {
      group_id: toOneBotWireId(groupId),
      user_id: toOneBotWireId(userId),
    }, 10_000, signal)
  }

  /** Send a friend poke via NapCat/OneBot `friend_poke`.
   * @param userId - Target friend QQ user id.
   * @param signal - Optional abort signal cancelling the pending action.
   * @returns Action response payload.
   */
  sendFriendPoke(userId: string, signal?: AbortSignal): Promise<OneBotActionData> {
    return this.callAction('friend_poke', { user_id: toOneBotWireId(userId) }, 10_000, signal)
  }

  /** Upload a `base64://` image into the bot's native QQ sticker favorites via `add_custom_face`.
   * @param base64Data - Raw base64 or `base64://` URI.
   * @param summary - Optional sticker caption summary.
   * @param signal - Optional abort signal cancelling the pending upload.
   * @returns Action response payload.
   */
  addCustomFace(base64Data: string, summary?: string, signal?: AbortSignal): Promise<OneBotActionData> {
    return this.callAction('add_custom_face', buildAddCustomFacePayload(base64Data, summary ? { summary } : {}), 10_000, signal)
  }

  /** Query NapCat's native `fetch_ptt_text` action for an inbound voice message.
   * @param messageId - OneBot message id.
   * @param signal - Optional abort signal cancelling the pending query.
   * @returns Recognized transcript or `null`.
   */
  async fetchPttText(messageId: string, signal?: AbortSignal): Promise<string | null> {
    const res = await this.callAction<{ text?: string } | null>('fetch_ptt_text', { message_id: messageId }, 10_000, signal)
    return typeof res?.text === 'string' ? res.text : null
  }

  /** Fetch a record/PTT file converted by OneBot/NapCat `get_record`.
   * @param file - Inbound OneBot `record` segment file identifier.
   * @param outFormat - Target audio container (`'wav'` or `'mp3'`).
   * @param signal - Optional abort signal cancelling the pending fetch.
   * @returns Available path/base64/url fields or `null`.
   */
  async getRecord(
    file: string,
    outFormat: 'wav' | 'mp3' = 'wav',
    signal?: AbortSignal,
  ): Promise<{ file?: string; base64?: string; url?: string } | null> {
    const res = await this.callAction<Record<string, unknown> | null>('get_record', {
      file,
      out_format: outFormat,
    }, 10_000, signal)
    if (!res || typeof res !== 'object') return null
    const out: { file?: string; base64?: string; url?: string } = {}
    if (typeof res.file === 'string') out.file = res.file
    if (typeof res.base64 === 'string') out.base64 = res.base64
    if (typeof res.url === 'string') out.url = res.url
    return out
  }

  /** Close the WebSocket, cancel reconnect timers, and reject all pending RPC promises. */
  dispose(): void {
    this.#disposed = true
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = null
    }
    this.#rejectAll('OneBot client disposed')
    try {
      this.#ws?.close()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.#opts.log?.warn?.(`[avenlo-qq] socket close warning: ${msg}`)
    }
    this.#ws = null
    this.#status = 'disconnected'
  }

  #rejectAll(reason: string): void {
    for (const [k, item] of this.#pending) {
      clearTimeout(item.timer)
      item.cleanup?.()
      item.reject(new Error(reason))
      this.#pending.delete(k)
    }
  }
}
