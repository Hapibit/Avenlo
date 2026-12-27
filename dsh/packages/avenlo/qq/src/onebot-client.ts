// OneBot v11 WebSocket JSON-RPC bridge adapted from dsh-aurabot-qq/src/onebot/client.js (MIT).
import { abortReasonToError } from './qq-shared-utils.ts'
import { buildAddCustomFacePayload } from './stickers-store.ts'
import {
  normalizeOneBotPokeEvent,
  parseOneBotFriendList,
  parseOneBotGetMsgResult,
  parseOneBotGroupList,
  type OneBotFetchedMessage,
  type OneBotFriendEntry,
  type OneBotGroupEntry,
} from './qq-onebot-codec.ts'
import {
  normalizeOneBotEvent,
  parseOneBotJsonFrame,
  resolveWsCtor,
  SILENT_BLOCKED_ACTIONS,
  toOneBotWireId,
  type OneBotActionData,
  type WebSocketLike,
} from './onebot-frame.ts'
import {
  asSqlString,
  type InboundQqMessage,
  type InboundQqPokeEvent,
  type LoggerLike,
} from './types.ts'
import { importDynamicModule } from './voice-dsp.ts'

export {
  normalizeOneBotEvent,
  parseOneBotJsonFrame,
  toOneBotWireId,
  type OneBotActionData,
  type WebSocketLike,
} from './onebot-frame.ts'

/** Configuration options for `QqOneBotClient`. */
export interface QqOneBotClientOptions {
  readonly wsUrl: string
  readonly token?: string | null | undefined
  readonly selfQqId: string
  readonly reconnectDelayMs?: number | undefined
  readonly reconnectJitterRatio?: number | undefined
  readonly maxInFlight?: number | undefined
  readonly maxQueued?: number | undefined
  readonly stabilityWindowMs?: number | undefined
  readonly heartbeatIntervalMs?: number | undefined
  readonly heartbeatTimeoutMs?: number | undefined
  readonly onMessage?: ((msg: InboundQqMessage) => void) | undefined
  readonly onPoke?: ((event: InboundQqPokeEvent) => void) | undefined
  readonly createSocket?: ((url: string, headers: Record<string, string>) => Promise<WebSocketLike>) | undefined
  readonly log?: LoggerLike | undefined
}

const MAX_INGRESS_DEDUP_KEYS = 2_048
const DEFAULT_RECONNECT_BASE_MS = 3_000
const MIN_RECONNECT_DELAY_MS = 100
const MAX_RECONNECT_DELAY_MS = 30_000
const DEFAULT_MAX_IN_FLIGHT = 64
const DEFAULT_MAX_QUEUED = 256
const DEFAULT_STABILITY_WINDOW_MS = 10_000
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000
const QUEUE_COMPACT_THRESHOLD = 64
const AUTH_FAILURE_CLOSE_CODES: ReadonlySet<number> = new Set([1008, 4001, 4003])
const AUTH_FAILURE_HTTP_RE = /\b(?:401|403|unauthorized|forbidden|invalid\s+token|bad\s+token)\b/iu

type RpcState = 'queued' | 'in_flight' | 'settled'

interface RpcEntry {
  readonly echo: string
  readonly action: string
  readonly params: Record<string, unknown>
  state: RpcState
  queueIndex: number
  readonly resolve: (v: unknown) => void
  readonly reject: (e: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly cleanup: () => void
}

type RpcOutcome =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: Error }

function resolvePositiveIntOption(value: number | undefined, fallback: number, min: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.trunc(value))
}

function hasTerminate(ws: WebSocketLike): ws is WebSocketLike & { terminate(): void } {
  return 'terminate' in ws && typeof ws.terminate === 'function'
}

function hasPongListener(ws: WebSocketLike): ws is WebSocketLike & { on(event: 'pong', listener: () => void): void } {
  return 'on' in ws && typeof ws.on === 'function'
}

function terminateOrCloseSocket(ws: WebSocketLike): void {
  if (hasTerminate(ws)) {
    ws.terminate()
    return
  }
  ws.close()
}

function attachPongListener(ws: WebSocketLike, listener: () => void): void {
  if (hasPongListener(ws)) {
    ws.on('pong', listener)
  }
}

/** Deduplicated OneBot v11 WebSocket JSON-RPC client with `< 10 ms` outbound panic-silent latch and ingress dedup. */
export class QqOneBotClient {
  #ws: WebSocketLike | null = null
  #connectPromise: Promise<void> | null = null
  #seq = 0
  #disposed = false
  #silentLatch = false
  #reconnectAttempt = 0
  #connectedAtMs: number | null = null
  #lastError: string | null = null
  #status: 'connected' | 'reconnecting' | 'disconnected' | 'disabled' = 'disconnected'
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null
  #stabilityTimer: ReturnType<typeof setTimeout> | null = null
  #heartbeatTimer: ReturnType<typeof setInterval> | null = null
  #heartbeatTimeoutTimer: ReturnType<typeof setTimeout> | null = null
  #queue: Array<RpcEntry | undefined> = []
  #queueHead = 0
  #queuedCount = 0
  #deadQueued = 0
  #draining = false
  readonly #maxInFlight: number
  readonly #maxQueued: number
  readonly #reconnectJitterRatio: number
  readonly #stabilityWindowMs: number
  readonly #heartbeatIntervalMs: number
  readonly #heartbeatTimeoutMs: number
  readonly #seenInboundKeys = new Set<string>()
  readonly #pending = new Map<string, RpcEntry>()
  readonly #opts: QqOneBotClientOptions
  /** Create an OneBot v11 WebSocket client.
   * @param opts - Gateway endpoint, token, bot QQ id, and callbacks.
   */
  constructor(opts: QqOneBotClientOptions) {
    this.#opts = opts
    this.#maxInFlight = resolvePositiveIntOption(opts.maxInFlight, DEFAULT_MAX_IN_FLIGHT, 1)
    this.#maxQueued = resolvePositiveIntOption(opts.maxQueued, DEFAULT_MAX_QUEUED, 0)
    const rawJitter = opts.reconnectJitterRatio
    this.#reconnectJitterRatio = rawJitter !== undefined && Number.isFinite(rawJitter)
      ? Math.min(0.5, Math.max(0, rawJitter))
      : 0
    this.#stabilityWindowMs = resolvePositiveIntOption(opts.stabilityWindowMs, DEFAULT_STABILITY_WINDOW_MS, 0)
    this.#heartbeatIntervalMs = resolvePositiveIntOption(opts.heartbeatIntervalMs, DEFAULT_HEARTBEAT_INTERVAL_MS, 0)
    const defaultTimeout = this.#heartbeatIntervalMs > 0
      ? Math.min(DEFAULT_HEARTBEAT_TIMEOUT_MS, Math.max(1, Math.floor(this.#heartbeatIntervalMs / 2)))
      : 0
    this.#heartbeatTimeoutMs = resolvePositiveIntOption(opts.heartbeatTimeoutMs, defaultTimeout, 0)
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

  /** Number of OneBot JSON-RPC calls currently awaiting a socket reply. */
  get inFlightCount(): number {
    return this.#pending.size
  }

  /** Number of active OneBot JSON-RPC calls waiting in the bounded FIFO backpressure queue. */
  get queuedCount(): number {
    return this.#queuedCount
  }

  /** Toggle the physical outbound message block latch (`< 10 ms` immediate cutoff).
   * @param silent - `true` to block outbound messages; `false` to re-enable.
   */
  setSilentLatch(silent: boolean): void {
    this.#silentLatch = silent
    if (!silent || this.#queuedCount === 0) return
    const blockedQueued: RpcEntry[] = []
    for (let i = this.#queueHead; i < this.#queue.length; i += 1) {
      const entry = this.#queue[i]
      if (entry && entry.state === 'queued' && SILENT_BLOCKED_ACTIONS.has(entry.action)) {
        blockedQueued.push(entry)
      }
    }
    for (const entry of blockedQueued) {
      this.#settleEntry(entry, { ok: false, error: new Error('PANIC_SILENT_ACTIVE') }, false)
    }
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

  #clearStabilityTimer(): void {
    if (this.#stabilityTimer) {
      clearTimeout(this.#stabilityTimer)
      this.#stabilityTimer = null
    }
  }

  #clearHeartbeatTimeoutTimer(): void {
    if (this.#heartbeatTimeoutTimer) {
      clearTimeout(this.#heartbeatTimeoutTimer)
      this.#heartbeatTimeoutTimer = null
    }
  }

  #clearHeartbeatTimer(): void {
    if (this.#heartbeatTimer) {
      clearInterval(this.#heartbeatTimer)
      this.#heartbeatTimer = null
    }
    this.#clearHeartbeatTimeoutTimer()
  }

  #clearConnectionTimers(): void {
    this.#clearStabilityTimer()
    this.#clearHeartbeatTimer()
  }

  #handleHeartbeatTimeout(ws: WebSocketLike): void {
    if (this.#ws !== ws || this.#disposed) return
    this.#opts.log?.warn?.(
      `[avenlo-qq] OneBot heartbeat pong timeout after ${this.#heartbeatTimeoutMs}ms; closing stale socket to reconnect`,
    )
    this.#handleSocketClose(ws, 1006, 'heartbeat_timeout', 'OneBot heartbeat timeout')
    try {
      terminateOrCloseSocket(ws)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.#opts.log?.warn?.(`[avenlo-qq] dead socket terminate warning: ${msg}`)
    }
  }

  #startHeartbeat(ws: WebSocketLike): void {
    this.#clearHeartbeatTimer()
    if (this.#heartbeatIntervalMs <= 0 || typeof ws.ping !== 'function') return
    this.#heartbeatTimer = setInterval(() => {
      if (this.#ws !== ws || this.#disposed || ws.readyState !== 1) {
        this.#clearHeartbeatTimer()
        return
      }
      const armedHere = this.#heartbeatTimeoutMs > 0 && !this.#heartbeatTimeoutTimer
      if (armedHere) {
        this.#heartbeatTimeoutTimer = setTimeout(() => {
          this.#heartbeatTimeoutTimer = null
          this.#handleHeartbeatTimeout(ws)
        }, this.#heartbeatTimeoutMs)
        this.#heartbeatTimeoutTimer.unref()
      }
      try {
        ws.ping?.()
      } catch (err) {
        if (armedHere) this.#clearHeartbeatTimeoutTimer()
        const msg = err instanceof Error ? err.message : String(err)
        this.#opts.log?.warn?.(`[avenlo-qq] OneBot heartbeat ping warning: ${msg}`)
      }
    }, this.#heartbeatIntervalMs)
    this.#heartbeatTimer.unref()
  }

  #handleSocketOpen(ws: WebSocketLike): void {
    if (this.#ws !== ws || this.#disposed) return
    const alreadyOpen = this.#connectedAtMs !== null
    this.#status = 'connected'
    this.#lastError = null
    if (alreadyOpen) return
    this.#connectedAtMs = Date.now()
    if (this.#opts.reconnectDelayMs !== undefined || this.#stabilityWindowMs === 0) {
      this.#reconnectAttempt = 0
    } else {
      this.#clearStabilityTimer()
      this.#stabilityTimer = setTimeout(() => {
        this.#stabilityTimer = null
        if (this.#ws === ws && !this.#disposed && this.#status === 'connected') {
          this.#reconnectAttempt = 0
        }
      }, this.#stabilityWindowMs)
      this.#stabilityTimer.unref()
    }
    this.#startHeartbeat(ws)
  }

  #markAuthFailure(detail: string): void {
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = null
    }
    this.#clearConnectionTimers()
    this.#connectedAtMs = null
    this.#reconnectAttempt = 0
    this.#lastError = `OneBot authentication failed (${detail}); reconnect paused until credentials are updated.`
    this.#status = 'disabled'
    this.#opts.log?.warn?.(`[avenlo-qq] ${this.#lastError}`)
  }

  #scheduleReconnect(): void {
    if (this.#disposed || this.#reconnectTimer || this.#status === 'disabled') return
    const explicitDelay = this.#opts.reconnectDelayMs
    let delayMs: number
    if (explicitDelay !== undefined) {
      delayMs = explicitDelay
    } else {
      const baseDelay = Math.min(
        MAX_RECONNECT_DELAY_MS,
        DEFAULT_RECONNECT_BASE_MS * (2 ** Math.min(this.#reconnectAttempt, 4)),
      )
      const jitterRatio = this.#reconnectJitterRatio
      const jittered = jitterRatio > 0
        ? Math.round(baseDelay * (1 - jitterRatio + Math.random() * jitterRatio * 2))
        : baseDelay
      delayMs = Math.min(MAX_RECONNECT_DELAY_MS, Math.max(MIN_RECONNECT_DELAY_MS, jittered))
    }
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

  #handleSocketClose(
    ws: WebSocketLike,
    code?: number,
    reason?: Buffer | string,
    rejectReason = 'OneBot socket closed',
  ): void {
    if (this.#ws !== ws) return
    const connectedAt = this.#connectedAtMs
    this.#clearConnectionTimers()
    this.#connectedAtMs = null
    this.#ws = null
    this.#rejectAll(rejectReason)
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
    if (
      this.#opts.reconnectDelayMs === undefined
      && connectedAt !== null
      && Date.now() - connectedAt >= this.#stabilityWindowMs
    ) {
      this.#reconnectAttempt = 0
    }
    this.#scheduleReconnect()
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
      if (this.#ws !== ws || this.#disposed) return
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
    this.#clearConnectionTimers()
    this.#connectedAtMs = null
    this.#ws = ws
    if (ws.readyState === 1) {
      this.#handleSocketOpen(ws)
    }
    ws.on('open', () => {
      this.#handleSocketOpen(ws)
    })
    attachPongListener(ws, () => {
      if (this.#ws === ws && !this.#disposed) this.#clearHeartbeatTimeoutTimer()
    })
    ws.on('message', (raw) => {
      if (this.#ws !== ws) return
      this.#clearHeartbeatTimeoutTimer()
      try {
        const frame = parseOneBotJsonFrame(typeof raw === 'string' ? raw : raw.toString('utf8'))
        if (typeof frame.echo === 'string') {
          const hit = this.#pending.get(frame.echo)
          if (!hit) return
          if (frame.status === 'failed' || (typeof frame.retcode === 'number' && frame.retcode !== 0)) {
            this.#settleEntry(
              hit,
              { ok: false, error: new Error(`OneBot retcode ${asSqlString(frame.retcode, 'failed')}`) },
              true,
            )
          } else {
            this.#settleEntry(hit, { ok: true, value: frame.data }, true)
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
      this.#handleSocketClose(ws, code, reason)
    })
  }

  #compactQueue(): void {
    if (this.#queueHead >= this.#queue.length || this.#queuedCount === 0) {
      this.#queue = []
      this.#queueHead = 0
      this.#deadQueued = 0
      return
    }
    const deadCompactThreshold = Math.max(32, this.#maxQueued)
    if (
      this.#deadQueued >= deadCompactThreshold
      || (this.#queueHead >= QUEUE_COMPACT_THRESHOLD && this.#queueHead * 2 >= this.#queue.length)
    ) {
      const live: Array<RpcEntry | undefined> = []
      for (let i = this.#queueHead; i < this.#queue.length; i += 1) {
        const entry = this.#queue[i]
        if (entry && entry.state === 'queued') {
          entry.queueIndex = live.length
          live.push(entry)
        }
      }
      this.#queue = live
      this.#queueHead = 0
      this.#deadQueued = 0
    }
  }

  #pruneDeadQueueHead(): void {
    while (this.#queueHead < this.#queue.length) {
      const head = this.#queue[this.#queueHead]
      if (head && head.state === 'queued') break
      this.#queue[this.#queueHead] = undefined
      this.#queueHead += 1
      if (this.#deadQueued > 0) this.#deadQueued -= 1
    }
    this.#compactQueue()
  }

  #settleEntry(entry: RpcEntry, outcome: RpcOutcome, shouldDrain: boolean): void {
    if (entry.state === 'settled') return
    const prevState = entry.state
    entry.state = 'settled'
    clearTimeout(entry.timer)
    entry.cleanup()
    if (prevState === 'in_flight') {
      this.#pending.delete(entry.echo)
    } else {
      this.#queuedCount -= 1
      if (entry.queueIndex >= 0) {
        if (this.#queue[entry.queueIndex] === entry) {
          this.#queue[entry.queueIndex] = undefined
          this.#deadQueued += 1
        }
        entry.queueIndex = -1
      }
      if (!this.#draining) {
        this.#pruneDeadQueueHead()
      }
    }
    if (outcome.ok) {
      entry.resolve(outcome.value)
    } else {
      entry.reject(outcome.error)
    }
    if (prevState === 'in_flight' && shouldDrain) {
      this.#drainQueue()
    }
  }

  #dispatchInFlightEntry(entry: RpcEntry, ws: WebSocketLike): void {
    this.#pending.set(entry.echo, entry)
    try {
      ws.send(JSON.stringify({ action: entry.action, params: entry.params, echo: entry.echo }))
    } catch (err) {
      this.#settleEntry(
        entry,
        { ok: false, error: err instanceof Error ? err : new Error(String(err)) },
        true,
      )
    }
  }

  #drainQueue(): void {
    if (this.#draining) return
    this.#draining = true
    try {
      while (this.#pending.size < this.#maxInFlight && this.#queueHead < this.#queue.length) {
        const ws = this.#ws
        if (!ws || ws.readyState !== 1) break
        const entry = this.#queue[this.#queueHead]
        this.#queue[this.#queueHead] = undefined
        this.#queueHead += 1
        if (!entry || entry.state !== 'queued') {
          if (this.#deadQueued > 0) this.#deadQueued -= 1
          continue
        }
        entry.queueIndex = -1
        if (this.#silentLatch && SILENT_BLOCKED_ACTIONS.has(entry.action)) {
          this.#settleEntry(entry, { ok: false, error: new Error('PANIC_SILENT_ACTIVE') }, false)
          continue
        }
        entry.state = 'in_flight'
        this.#queuedCount -= 1
        this.#dispatchInFlightEntry(entry, ws)
      }
      this.#compactQueue()
    } finally {
      this.#draining = false
    }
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
    const shouldQueue = this.#pending.size >= this.#maxInFlight || this.#queuedCount > 0
    if (shouldQueue && this.#queuedCount >= this.#maxQueued) {
      return Promise.reject(new Error('ONEBOT_QUEUE_OVERFLOW'))
    }
    const echo = `avenlo_${++this.#seq}`
    return new Promise<T>((resolve, reject) => {
      const resolveUnknown = resolve as (v: unknown) => void
      let onAbort: (() => void) | undefined
      const cleanup = (): void => {
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort)
          onAbort = undefined
        }
      }
      const timer = setTimeout(() => {
        this.#settleEntry(entry, { ok: false, error: new Error(`OneBot ${action} timeout`) }, true)
      }, timeoutMs)
      const entry: RpcEntry = {
        echo,
        action,
        params,
        state: shouldQueue ? 'queued' : 'in_flight',
        queueIndex: -1,
        resolve: resolveUnknown,
        reject,
        timer,
        cleanup,
      }
      if (signal) {
        onAbort = () => {
          this.#settleEntry(entry, { ok: false, error: abortReasonToError(signal) }, true)
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      if (shouldQueue) {
        entry.queueIndex = this.#queue.length
        this.#queue.push(entry)
        this.#queuedCount += 1
      } else {
        this.#dispatchInFlightEntry(entry, ws)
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
    this.#clearConnectionTimers()
    this.#connectedAtMs = null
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
    const pendingEntries = Array.from(this.#pending.values())
    this.#pending.clear()
    const queuedEntries = this.#queue.slice(this.#queueHead)
    this.#queue = []
    this.#queueHead = 0
    this.#queuedCount = 0
    this.#deadQueued = 0
    for (const entry of pendingEntries) {
      if (entry.state === 'settled') continue
      entry.state = 'settled'
      entry.queueIndex = -1
      clearTimeout(entry.timer)
      entry.cleanup()
      entry.reject(new Error(reason))
    }
    for (const entry of queuedEntries) {
      if (!entry || entry.state !== 'queued') continue
      entry.state = 'settled'
      entry.queueIndex = -1
      clearTimeout(entry.timer)
      entry.cleanup()
      entry.reject(new Error(reason))
    }
  }
}
