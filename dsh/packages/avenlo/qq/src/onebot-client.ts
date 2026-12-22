// OneBot v11 WebSocket JSON-RPC bridge adapted from dsh-aurabot-qq/src/onebot/client.js (MIT).
import { buildAddCustomFacePayload } from './stickers-store.ts'
import {
  asQqGroupId,
  asQqUserId,
  asSqlString,
  type InboundQqMessage,
  type LoggerLike,
  type OneBotSegment,
} from './types.ts'
import { importDynamicModule } from './voice-dsp.ts'

/** Minimal evented WebSocket interface compatible with `ws` and test doubles. */
export interface WebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(): void
  on(event: 'open' | 'close', listener: () => void): void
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

/**
 * Normalize a raw OneBot v11 JSON message frame into an `InboundQqMessage`, ignoring non-message or self frames.
 * @param raw - Parsed OneBot v11 JSON payload.
 * @param selfQqId - Bot's own QQ identifier.
 * @param nowMs - Fallback timestamp in milliseconds.
 * @returns Normalized message or `null` when ignored.
 */
export function normalizeOneBotEvent(
  raw: Record<string, unknown>,
  selfQqId: string,
  nowMs = Date.now(),
): InboundQqMessage | null {
  if (raw.post_type !== 'message' || (raw.message_type !== 'private' && raw.message_type !== 'group')) return null
  const uid = asSqlString(raw.user_id)
  if (!uid || uid === selfQqId) return null
  const isGroup = raw.message_type === 'group'
  const segs = Array.isArray(raw.message) ? (raw.message as OneBotSegment[]) : []
  const sender = (raw.sender ?? {}) as { card?: string; nickname?: string }
  const texts: string[] = []
  let isMentionBot = false
  let hasReplySeg = false
  let replyTargetsBot = false
  for (const seg of segs) {
    if (seg.type === 'text') texts.push(seg.data.text)
    else if (seg.type === 'at' && seg.data.qq === selfQqId) isMentionBot = true
    else if (seg.type === 'reply') {
      hasReplySeg = true
      if (seg.data.qq !== undefined && `${seg.data.qq}` === selfQqId) replyTargetsBot = true
    }
  }
  const isReplyToBot = isGroup ? (replyTargetsBot || (hasReplySeg && isMentionBot)) : hasReplySeg
  const fallbackText = typeof raw.raw_message === 'string' ? raw.raw_message : ''
  const gid = asSqlString(raw.group_id)
  return {
    messageId: asSqlString(raw.message_id, `${nowMs}`),
    senderId: asQqUserId(uid),
    senderNickname: sender.card?.trim() || sender.nickname?.trim() || uid,
    surface: isGroup ? 'qq_group' : 'qq_dm',
    ...(isGroup && gid ? { groupId: asQqGroupId(gid) } : {}),
    text: (texts.join('') || fallbackText).trim(),
    isMentionBot,
    isReplyToBot,
    receivedAtMs: typeof raw.time === 'number' ? raw.time * 1000 : nowMs,
    segments: segs,
  }
}

/** Configuration options for `QqOneBotClient`. */
export interface QqOneBotClientOptions {
  readonly wsUrl: string
  readonly token?: string | null | undefined
  readonly selfQqId: string
  readonly reconnectDelayMs?: number | undefined
  readonly onMessage?: ((msg: InboundQqMessage) => void) | undefined
  readonly createSocket?: ((url: string, headers: Record<string, string>) => Promise<WebSocketLike>) | undefined
  readonly log?: LoggerLike | undefined
}

/** Deduplicated OneBot v11 WebSocket JSON-RPC client with `< 10 ms` outbound panic-silent latch. */
export class QqOneBotClient {
  #ws: WebSocketLike | null = null
  #connectPromise: Promise<void> | null = null
  #seq = 0
  #disposed = false
  #silentLatch = false
  #status: 'connected' | 'reconnecting' | 'disconnected' | 'disabled' = 'disconnected'
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null
  readonly #pending = new Map<string, {
    resolve: (v: unknown) => void
    reject: (e: Error) => void
    timer: ReturnType<typeof setTimeout>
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
    if (this.#disposed || (this.#ws && this.#ws.readyState === 1)) return Promise.resolve()
    if (this.#connectPromise) return this.#connectPromise
    this.#connectPromise = this.#openSocket().finally(() => {
      this.#connectPromise = null
    })
    return this.#connectPromise
  }

  #scheduleReconnect(): void {
    if (this.#disposed || this.#reconnectTimer) return
    this.#status = 'reconnecting'
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null
      void this.connect().then(undefined, (e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e)
        this.#opts.log?.warn?.(`[avenlo-qq] reconnect failed: ${msg}`)
      })
    }, this.#opts.reconnectDelayMs ?? 3_000)
  }

  async #openSocket(): Promise<void> {
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = null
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
      this.#scheduleReconnect()
      throw err
    }
    if (this.#disposed) {
      ws.close()
      return
    }
    this.#ws?.close()
    this.#ws = ws
    if (ws.readyState === 1) this.#status = 'connected'
    ws.on('open', () => {
      this.#status = 'connected'
    })
    ws.on('message', (raw) => {
      try {
        const frame = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')) as Record<string, unknown>
        if (typeof frame.echo === 'string') {
          const hit = this.#pending.get(frame.echo)
          if (!hit) return
          clearTimeout(hit.timer)
          this.#pending.delete(frame.echo)
          if (frame.status === 'failed' || (typeof frame.retcode === 'number' && frame.retcode !== 0)) {
            hit.reject(new Error(`OneBot retcode ${asSqlString(frame.retcode, 'failed')}`))
          } else {
            hit.resolve(frame.data)
          }
          return
        }
        const msg = normalizeOneBotEvent(frame, this.#opts.selfQqId)
        if (msg) this.#opts.onMessage?.(msg)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        this.#opts.log?.warn?.(`[avenlo-qq] bad OneBot frame: ${msg}`)
      }
    })
    ws.on('error', (err) => {
      this.#opts.log?.warn?.(`[avenlo-qq] OneBot socket error: ${err.message}`)
    })
    ws.on('close', () => {
      if (this.#ws !== ws) return
      this.#ws = null
      this.#rejectAll('OneBot socket closed')
      if (this.#disposed) {
        this.#status = 'disconnected'
        return
      }
      this.#scheduleReconnect()
    })
  }

  /** Invoke an arbitrary OneBot v11 JSON-RPC action over the active WebSocket.
   * @param action - OneBot v11 action name.
   * @param params - Action parameter payload.
   * @param timeoutMs - Per-call RPC timeout in milliseconds.
   * @returns Resolved `data` field from the matching `echo` reply.
   */
  callAction<T = OneBotActionData>(action: string, params: Record<string, unknown>, timeoutMs = 10_000): Promise<T> {
    if (this.#silentLatch && (action === 'send_private_msg' || action === 'send_group_msg')) {
      return Promise.reject(new Error('PANIC_SILENT_ACTIVE'))
    }
    const ws = this.#ws
    if (!ws || ws.readyState !== 1) return Promise.reject(new Error('OneBot socket not connected'))
    const echo = `avenlo_${++this.#seq}`
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(echo)
        reject(new Error(`OneBot ${action} timeout`))
      }, timeoutMs)
      this.#pending.set(echo, { resolve: resolve as (v: unknown) => void, reject, timer })
      ws.send(JSON.stringify({ action, params, echo }))
    })
  }

  /** Send a private OneBot v11 message segment array.
   * @param userId - Recipient QQ user identifier.
   * @param message - OneBot v11 segment array.
   * @returns Action response payload.
   */
  sendPrivateMsg(userId: string, message: readonly Record<string, unknown>[]): Promise<OneBotActionData> {
    return this.callAction('send_private_msg', { user_id: toOneBotWireId(userId), message })
  }

  /** Send a group OneBot v11 message segment array.
   * @param groupId - Target QQ group identifier.
   * @param message - OneBot v11 segment array.
   * @returns Action response payload.
   */
  sendGroupMsg(groupId: string, message: readonly Record<string, unknown>[]): Promise<OneBotActionData> {
    return this.callAction('send_group_msg', { group_id: toOneBotWireId(groupId), message })
  }

  /** Upload a `base64://` image into the bot's native QQ sticker favorites via `add_custom_face`.
   * @param base64Data - Raw base64 or `base64://` URI.
   * @param summary - Optional sticker caption summary.
   * @returns Action response payload.
   */
  addCustomFace(base64Data: string, summary?: string): Promise<OneBotActionData> {
    return this.callAction('add_custom_face', buildAddCustomFacePayload(base64Data, summary ? { summary } : {}))
  }

  /** Query NapCat's native `fetch_ptt_text` action for an inbound voice message.
   * @param messageId - OneBot message id.
   * @returns Recognized transcript or `null`.
   */
  async fetchPttText(messageId: string): Promise<string | null> {
    const res = await this.callAction<{ text?: string } | null>('fetch_ptt_text', { message_id: messageId })
    return typeof res?.text === 'string' ? res.text : null
  }

  /** Close the WebSocket, cancel reconnect timers, and reject all pending RPC promises. */
  dispose(): void {
    this.#disposed = true
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = null
    }
    this.#rejectAll('OneBot client disposed')
    this.#ws?.close()
    this.#ws = null
    this.#status = 'disconnected'
  }

  #rejectAll(reason: string): void {
    for (const [k, item] of this.#pending) {
      clearTimeout(item.timer)
      item.reject(new Error(reason))
      this.#pending.delete(k)
    }
  }
}
