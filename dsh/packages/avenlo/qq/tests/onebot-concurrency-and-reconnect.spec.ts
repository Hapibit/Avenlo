import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  parseOneBotJsonFrame,
  QqOneBotClient,
  type WebSocketLike,
} from '../src/onebot-client.ts'
import {
  renderSegmentsToText,
  unescapeCqValue,
} from '../src/qq-onebot-codec.ts'
import type { InboundQqMessage, OneBotSegment } from '../src/types.ts'

interface ControllableSocket {
  readonly socket: WebSocketLike
  readonly sent: Array<{ readonly action: string; readonly params: Record<string, unknown>; readonly echo: string }>
  readonly pingCount: () => number
  readonly closeCount: () => number
  readonly terminateCount: () => number
  readonly emitOpen: () => void
  readonly emitPong: () => void
  readonly emitMessage: (raw: string | Buffer) => void
  readonly emitClose: (code?: number, reason?: string) => void
  readonly emitError: (err: Error) => void
  readonly replyEcho: (echo: string, data?: unknown, retcode?: number) => void
  setReadyState: (state: number) => void
}

function mustAt<T>(items: readonly T[], index: number): T {
  const item = items[index]
  if (item === undefined) {
    throw new Error(`Expected item at index ${index} (length=${items.length})`)
  }
  return item
}

function createControllableSocket(opts: {
  readonly initialReadyState?: number
  readonly withPing?: boolean
  readonly autoPong?: boolean
  readonly withTerminate?: boolean
  readonly onSend?: (frame: { action: string; params: Record<string, unknown>; echo: string }) => void
} = {}): ControllableSocket {
  let readyState = opts.initialReadyState ?? 1
  let pings = 0
  let closes = 0
  let terminates = 0
  const sent: Array<{ readonly action: string; readonly params: Record<string, unknown>; readonly echo: string }> = []
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>()

  const emit = (event: string, ...args: unknown[]): void => {
    for (const fn of handlers.get(event) ?? []) {
      fn(...args)
    }
  }

  const socket: WebSocketLike = {
    get readyState() {
      return readyState
    },
    send(data: string) {
      const frame = JSON.parse(data) as { action: string; params: Record<string, unknown>; echo: string }
      sent.push(frame)
      opts.onSend?.(frame)
    },
    close() {
      closes += 1
      readyState = 3
    },
    ...(opts.withTerminate ? {
      terminate() {
        terminates += 1
        readyState = 3
      },
    } : {}),
    ...(opts.withPing ? {
      ping() {
        pings += 1
        if (opts.autoPong) emit('pong')
      },
    } : {}),
    on(event, listener) {
      const list = handlers.get(event) ?? []
      list.push(listener as (...args: unknown[]) => void)
      handlers.set(event, list)
    },
  }

  return {
    socket,
    sent,
    pingCount: () => pings,
    closeCount: () => closes,
    terminateCount: () => terminates,
    emitOpen: () => {
      readyState = 1
      emit('open')
    },
    emitPong: () => {
      emit('pong')
    },
    emitMessage: (raw) => {
      emit('message', raw)
    },
    emitClose: (code, reason) => {
      readyState = 3
      emit('close', code, reason)
    },
    emitError: (err) => {
      emit('error', err)
    },
    replyEcho: (echo, data = { ok: true }, retcode = 0) => {
      emit('message', JSON.stringify({
        status: retcode === 0 ? 'ok' : 'failed',
        retcode,
        data,
        echo,
      }))
    },
    setReadyState: (state: number) => {
      readyState = state
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('parseOneBotJsonFrame fast-path and 64-bit ID preservation', () => {
  it('uses plain 1-arg JSON.parse for normal frames and 15-digit boundary IDs', () => {
    const parseSpy = vi.spyOn(JSON, 'parse')
    const raw = '{"post_type":"message","message_type":"group","user_id":123456789012345,"group_id":-999999999999999,"message_id":987654321098765,"self_id":100000000000000,"text":"hello 12345"}'
    const frame = parseOneBotJsonFrame(raw)

    expect(parseSpy).toHaveBeenCalledTimes(1)
    expect(parseSpy.mock.calls[0]).toHaveLength(1)
    expect(frame.user_id).toBe(123456789012345)
    expect(frame.group_id).toBe(-999999999999999)
    expect(frame.message_id).toBe(987654321098765)
    expect(frame.self_id).toBe(100000000000000)
  })

  it('uses singleton reviver for 16+ digit positive/negative snowflake IDs and nested IDs while preserving non-ID numbers', () => {
    const parseSpy = vi.spyOn(JSON, 'parse')
    const raw = [
      '{',
      '"post_type":"message",',
      '"message_type":"group",',
      '"user_id":9007199254740993,',
      '"group_id":1000000000000000,',
      '"message_id":-1234567890123456,',
      '"self_id":1844674407370955161,',
      '"target_id":9007199254740999,',
      '"sender_id":-9007199254740997,',
      '"time":1234567890123456,',
      '"sender":{"user_id":9007199254740995,"qq":9007199254740997,"nickname":"Alice"},',
      '"message":[{"type":"at","data":{"qq":9007199254741001}},{"type":"text","data":{"text":"hi"}}]',
      '}',
    ].join('')

    const frame = parseOneBotJsonFrame(raw)
    expect(parseSpy).toHaveBeenCalledTimes(1)
    expect(parseSpy.mock.calls[0]).toHaveLength(2)

    expect(frame.user_id).toBe('9007199254740993')
    expect(frame.group_id).toBe('1000000000000000')
    expect(frame.message_id).toBe('-1234567890123456')
    expect(frame.self_id).toBe('1844674407370955161')
    expect(frame.target_id).toBe('9007199254740999')
    expect(frame.sender_id).toBe('-9007199254740997')
    // Non-ID 16-digit field remains numeric
    expect(typeof frame.time).toBe('number')
    expect(frame.time).toBe(1234567890123456)
    // Nested IDs preserved accurately
    const sender = frame.sender as Record<string, unknown>
    expect(sender.user_id).toBe('9007199254740995')
    expect(sender.qq).toBe('9007199254740997')
    const segments = frame.message as Array<{ data: Record<string, unknown> }>
    expect(segments[0]?.data.qq).toBe('9007199254741001')

    // Verify singleton reviver reference is reused across calls (zero per-frame closure allocation)
    const firstReviver = parseSpy.mock.calls[0]?.[1]
    parseOneBotJsonFrame('{"user_id":9007199254740993}')
    const secondReviver = parseSpy.mock.calls[1]?.[1]
    expect(firstReviver).toBe(secondReviver)
  })

  it('keeps string OpenIDs intact and delivers exact 64-bit IDs end-to-end through QqOneBotClient', async () => {
    const received: InboundQqMessage[] = []
    const harness = createControllableSocket()
    const client = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      createSocket: async () => harness.socket,
      onMessage: (m) => { received.push(m) },
    })
    await client.connect()

    const openIdFrame = parseOneBotJsonFrame('{"user_id":"OPENID_01234567890123456789","group_id":"GRP_99999999999999999"}')
    expect(openIdFrame.user_id).toBe('OPENID_01234567890123456789')
    expect(openIdFrame.group_id).toBe('GRP_99999999999999999')

    harness.emitMessage(
      '{"post_type":"message","message_type":"group","user_id":9007199254740993,"group_id":9007199254740995,"message_id":9007199254740997,"message":[{"type":"text","data":{"text":"snowflake ok"}}]}',
    )
    expect(received).toHaveLength(1)
    expect(received[0]?.senderId).toBe('9007199254740993')
    expect(received[0]?.groupId).toBe('9007199254740995')
    expect(received[0]?.messageId).toBe('9007199254740997')
    client.dispose()
  })

  it('preserves scientific-notation unsafe integer IDs via reviver while keeping string literals containing 1e20 on the fast path', () => {
    const parseSpy = vi.spyOn(JSON, 'parse')

    const sci1 = parseOneBotJsonFrame('{"user_id":1e16}')
    expect(sci1.user_id).toBe('1e16')
    expect(parseSpy.mock.calls[0]).toHaveLength(2)

    const sci2 = parseOneBotJsonFrame('{"user_id":9.007199254740993e15}')
    expect(sci2.user_id).toBe('9.007199254740993e15')
    expect(parseSpy.mock.calls[1]).toHaveLength(2)

    const sci3 = parseOneBotJsonFrame('{"user_id":-1E20}')
    expect(sci3.user_id).toBe('-1E20')
    expect(parseSpy.mock.calls[2]).toHaveLength(2)

    const escapedBeforeSci = parseOneBotJsonFrame('{"text":"\\\\","user_id":1e16}')
    expect(escapedBeforeSci.text).toBe('\\')
    expect(escapedBeforeSci.user_id).toBe('1e16')
    expect(parseSpy.mock.calls[3]).toHaveLength(2)

    const stringOnly = parseOneBotJsonFrame(
      '{"post_type":"message","user_id":123456,"text":"1e20 and \\"9007199254740993\\" and a1e2\\\\"}',
    )
    expect(stringOnly.user_id).toBe(123456)
    expect(stringOnly.text).toBe('1e20 and "9007199254740993" and a1e2\\')
    expect(parseSpy.mock.calls[4]).toHaveLength(1)
  })
})

describe('QqOneBotClient bounded concurrency and O(1) FIFO backpressure queue', () => {
  it('enforces maxInFlight, drains queued calls in strict FIFO order, and rejects with ONEBOT_QUEUE_OVERFLOW when maxQueued is full', async () => {
    const harness = createControllableSocket()
    const client = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      maxInFlight: 2,
      maxQueued: 3,
      createSocket: async () => harness.socket,
    })
    await client.connect()

    const calls = [1, 2, 3, 4, 5].map(idx =>
      client.callAction<{ seq: number }>('get_status', { idx }, 5_000),
    )

    expect(harness.sent).toHaveLength(2)
    expect(harness.sent.map(f => f.params.idx)).toEqual([1, 2])
    expect(client.inFlightCount).toBe(2)
    expect(client.queuedCount).toBe(3)

    // 6th call exceeds maxQueued (3) -> immediate rejection
    await expect(client.callAction('get_status', { idx: 6 }, 5_000)).rejects.toThrow('ONEBOT_QUEUE_OVERFLOW')
    expect(harness.sent).toHaveLength(2)

    // Settle #1 -> #3 immediately dispatched
    harness.replyEcho(mustAt(harness.sent, 0).echo, { seq: 1 })
    expect(await calls[0]).toEqual({ seq: 1 })
    expect(harness.sent).toHaveLength(3)
    expect(harness.sent[2]?.params.idx).toBe(3)
    expect(client.inFlightCount).toBe(2)
    expect(client.queuedCount).toBe(2)

    // Settle remaining in order
    harness.replyEcho(mustAt(harness.sent, 1).echo, { seq: 2 })
    harness.replyEcho(mustAt(harness.sent, 2).echo, { seq: 3 })
    harness.replyEcho(mustAt(harness.sent, 3).echo, { seq: 4 })
    harness.replyEcho(mustAt(harness.sent, 4).echo, { seq: 5 })

    expect(await Promise.all(calls)).toEqual([
      { seq: 1 },
      { seq: 2 },
      { seq: 3 },
      { seq: 4 },
      { seq: 5 },
    ])
    expect(harness.sent.map(f => f.params.idx)).toEqual([1, 2, 3, 4, 5])
    expect(client.inFlightCount).toBe(0)
    expect(client.queuedCount).toBe(0)
    client.dispose()
  })

  it('handles AbortSignal while queued, frees queue capacity immediately, and skips aborted entry on drain', async () => {
    const harness = createControllableSocket()
    const client = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      maxInFlight: 1,
      maxQueued: 2,
      createSocket: async () => harness.socket,
    })
    await client.connect()

    const ac = new AbortController()
    const p1 = client.callAction('get_status', { id: 1 }, 5_000)
    const p2 = client.callAction('get_status', { id: 2 }, 5_000, ac.signal)
    const p3 = client.callAction('get_status', { id: 3 }, 5_000)
    expect(client.queuedCount).toBe(2)

    // Abort queued #2 -> rejects immediately & frees slot so #4 can enqueue
    ac.abort(new Error('caller_cancelled'))
    await expect(p2).rejects.toThrow('caller_cancelled')
    expect(client.queuedCount).toBe(1)

    const p4 = client.callAction('get_status', { id: 4 }, 5_000)
    expect(client.queuedCount).toBe(2)

    // Settle #1 -> #3 dispatched next (not aborted #2), then #4
    harness.replyEcho(mustAt(harness.sent, 0).echo, 'r1')
    expect(await p1).toBe('r1')
    expect(harness.sent.map(f => f.params.id)).toEqual([1, 3])

    harness.replyEcho(mustAt(harness.sent, 1).echo, 'r3')
    expect(await p3).toBe('r3')
    expect(harness.sent.map(f => f.params.id)).toEqual([1, 3, 4])

    harness.replyEcho(mustAt(harness.sent, 2).echo, 'r4')
    expect(await p4).toBe('r4')
    client.dispose()
  })

  it('compacts tombstoned queued slots when head remains queued across repeated aborts', async () => {
    const harness = createControllableSocket()
    const maxQueued = 4
    const client = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      maxInFlight: 1,
      maxQueued,
      createSocket: async () => harness.socket,
    })
    await client.connect()

    const pInFlight = client.callAction<string>('get_status', { id: 'inflight' }, 5_000)
    const headAc = new AbortController()
    const pHead = client.callAction<string>('get_status', { id: 'head' }, 5_000, headAc.signal)
    expect(client.queuedCount).toBe(1)

    // Abort > Math.max(32, 2 * maxQueued) trailing RPCs while slot 0 stays queued to force tombstone compaction
    const abortCount = Math.max(40, 2 * maxQueued)
    for (let i = 0; i < abortCount; i += 1) {
      const ac = new AbortController()
      const p = client.callAction('get_status', { aborted: i }, 5_000, ac.signal)
      const check = expect(p).rejects.toThrow(`abort_${i}`)
      ac.abort(new Error(`abort_${i}`))
      await check
      expect(client.queuedCount).toBe(1)
    }

    // Subsequent valid enqueues up to maxQueued succeed; maxQueued + 1 rejects with ONEBOT_QUEUE_OVERFLOW
    const valid = [1, 2, 3].map(idx => client.callAction<number>('get_status', { valid: idx }, 5_000))
    expect(client.queuedCount).toBe(maxQueued)
    await expect(client.callAction('get_status', { overflow: true }, 5_000)).rejects.toThrow('ONEBOT_QUEUE_OVERFLOW')

    // Verify head entry's queueIndex remained valid after compaction by aborting it cleanly too
    const headCheck = expect(pHead).rejects.toThrow('head_cancelled')
    headAc.abort(new Error('head_cancelled'))
    await headCheck
    expect(client.queuedCount).toBe(3)

    // Drain in-flight + remaining valid queued calls in FIFO order
    harness.replyEcho(mustAt(harness.sent, 0).echo, 'done')
    expect(await pInFlight).toBe('done')
    for (let i = 0; i < valid.length; i += 1) {
      const frame = mustAt(harness.sent, i + 1)
      expect(frame.params.valid).toBe(i + 1)
      harness.replyEcho(frame.echo, i + 1)
    }
    expect(await Promise.all(valid)).toEqual([1, 2, 3])
    expect(client.inFlightCount).toBe(0)
    expect(client.queuedCount).toBe(0)
    client.dispose()
  })

  it('re-checks silentLatch before dequeue dispatch, blocking outbound messages while allowing read actions', async () => {
    const harness = createControllableSocket()
    const client = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      maxInFlight: 1,
      maxQueued: 4,
      createSocket: async () => harness.socket,
    })
    await client.connect()

    const p1 = client.callAction('get_status', { id: 'inflight' }, 5_000)
    const pBlocked = client.sendPrivateMsg('10001', [{ type: 'text', data: { text: 'should not send' } }])
    const pAllowed = client.callAction('get_friend_list', {}, 5_000)
    const blockedCheck = expect(pBlocked).rejects.toThrow('PANIC_SILENT_ACTIVE')

    // Activate Panic Silent while pBlocked & pAllowed are queued
    client.setSilentLatch(true)
    await blockedCheck

    // Settle in-flight -> pBlocked never hit ws.send, pAllowed dispatches!
    harness.replyEcho(mustAt(harness.sent, 0).echo, { ok: true })
    await expect(p1).resolves.toEqual({ ok: true })

    expect(harness.sent.map(f => f.action)).toEqual(['get_status', 'get_friend_list'])
    harness.replyEcho(mustAt(harness.sent, 1).echo, [])
    await expect(pAllowed).resolves.toEqual([])
    client.dispose()
  })

  it('eagerly purges queued blocked sends on setSilentLatch(true) so toggling back to false before slot release never leaks them', async () => {
    const harness = createControllableSocket()
    const client = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      maxInFlight: 1,
      maxQueued: 4,
      createSocket: async () => harness.socket,
    })
    await client.connect()

    const pInFlight = client.callAction('get_status', { id: 'inflight' }, 5_000)
    const pBlocked = client.sendPrivateMsg('10001', [{ type: 'text', data: { text: 'must not leak' } }])
    const pAllowed = client.callAction('get_friend_list', {}, 5_000)
    const blockedCheck = expect(pBlocked).rejects.toThrow('PANIC_SILENT_ACTIVE')

    // Toggle silent latch true -> false BEFORE pInFlight settles
    client.setSilentLatch(true)
    client.setSilentLatch(false)

    // Queued send_private_msg was eagerly rejected and freed its queue slot immediately
    await blockedCheck
    expect(client.queuedCount).toBe(1)

    harness.replyEcho(mustAt(harness.sent, 0).echo, { ok: true })
    await expect(pInFlight).resolves.toEqual({ ok: true })
    expect(harness.sent.map(f => f.action)).toEqual(['get_status', 'get_friend_list'])

    harness.replyEcho(mustAt(harness.sent, 1).echo, [])
    await expect(pAllowed).resolves.toEqual([])
    client.dispose()
  })

  it('starts timeout at call time for queued requests and rejects both in-flight and queued calls on socket close and dispose', async () => {
    vi.useFakeTimers()
    const harness = createControllableSocket()
    const client = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      reconnectDelayMs: 60_000,
      maxInFlight: 1,
      maxQueued: 4,
      createSocket: async () => harness.socket,
    })
    await client.connect()

    const pInFlight = client.callAction('get_status', { id: 1 }, 5_000)
    const pShortTimeout = client.callAction('get_msg', { id: 2 }, 200)
    const pQueued = client.callAction('get_status', { id: 3 }, 5_000)

    const shortTimeoutCheck = expect(pShortTimeout).rejects.toThrow('OneBot get_msg timeout')
    await vi.advanceTimersByTimeAsync(200)
    await shortTimeoutCheck
    expect(client.queuedCount).toBe(1)

    // Socket closes -> rejects both remaining in-flight AND queued requests
    const inFlightCloseCheck = expect(pInFlight).rejects.toThrow('OneBot socket closed')
    const queuedCloseCheck = expect(pQueued).rejects.toThrow('OneBot socket closed')
    harness.emitClose(1006, 'drop')
    await Promise.all([inFlightCloseCheck, queuedCloseCheck])
    expect(client.inFlightCount).toBe(0)
    expect(client.queuedCount).toBe(0)

    // Reconnect and verify dispose() also rejects both in-flight and queued requests
    const harness2 = createControllableSocket()
    const client2 = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      maxInFlight: 1,
      maxQueued: 100,
      createSocket: async () => harness2.socket,
    })
    await client2.connect()
    const d1 = client2.callAction('get_status', { id: 'd1' }, 5_000)
    const d2 = client2.callAction('get_status', { id: 'd2' }, 5_000)
    const d3 = client2.callAction('get_status', { id: 'd3' }, 5_000)
    client2.dispose()
    await expect(d1).rejects.toThrow('OneBot client disposed')
    await expect(d2).rejects.toThrow('OneBot client disposed')
    await expect(d3).rejects.toThrow('OneBot client disposed')
    expect(client2.inFlightCount).toBe(0)
    expect(client2.queuedCount).toBe(0)

    client.dispose()
  })

  it('compacts FIFO queue cleanly over >150 sequential queued dispatches without stack overflow or reordering', async () => {
    const harness = createControllableSocket()
    const client = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      maxInFlight: 2,
      maxQueued: 200,
      createSocket: async () => harness.socket,
    })
    await client.connect()

    const total = 160
    const promises = Array.from({ length: total }, (_, i) =>
      client.callAction<number>('get_status', { seq: i }, 5_000),
    )

    let replied = 0
    while (replied < total) {
      const frame = harness.sent[replied]
      if (!frame) throw new Error(`Expected sent frame at index ${replied}`)
      harness.replyEcho(frame.echo, frame.params.seq)
      replied += 1
    }

    const results = await Promise.all(promises)
    expect(results).toEqual(Array.from({ length: total }, (_, i) => i))
    expect(client.inFlightCount).toBe(0)
    expect(client.queuedCount).toBe(0)
    client.dispose()
  })
})

describe('QqOneBotClient reconnect self-healing (stability window, jitter, and optional heartbeat)', () => {
  it('escalates backoff on rapid open+close crashes and resets attempt counter only after staying stable for stabilityWindowMs', async () => {
    vi.useFakeTimers()
    // Fix random = 0.5 -> jitter factor = 0.8 + 0.5 * 0.4 = 1.0 (exact base delays: 3s, 6s, 12s...)
    vi.spyOn(Math, 'random').mockReturnValue(0.5)

    const sockets: ControllableSocket[] = []
    const client = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      stabilityWindowMs: 10_000,
      createSocket: async () => {
        const s = createControllableSocket({ initialReadyState: 0 })
        sockets.push(s)
        return s.socket
      },
    })

    await client.connect()
    expect(sockets).toHaveLength(1)
    mustAt(sockets, 0).emitOpen()

    // Crash after 500ms (< 10_000ms stability window) -> schedules attempt 0 = 3_000ms
    await vi.advanceTimersByTimeAsync(500)
    mustAt(sockets, 0).emitClose(1006, 'quick crash 1')
    expect(client.status).toBe('reconnecting')

    await vi.advanceTimersByTimeAsync(2_999)
    expect(sockets).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(sockets).toHaveLength(2)
    mustAt(sockets, 1).emitOpen()

    // Crash again after 500ms -> attempt counter was NOT reset, so attempt 1 = 6_000ms!
    await vi.advanceTimersByTimeAsync(500)
    mustAt(sockets, 1).emitClose(1006, 'quick crash 2')

    await vi.advanceTimersByTimeAsync(5_999)
    expect(sockets).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(sockets).toHaveLength(3)
    mustAt(sockets, 2).emitOpen()

    // Stay connected for >= 10_000ms -> stability timer resets reconnectAttempt back to 0!
    await vi.advanceTimersByTimeAsync(10_000)
    mustAt(sockets, 2).emitClose(1006, 'crash after stable period')

    // Next reconnect should be attempt 0 = 3_000ms again (NOT 12_000ms)
    await vi.advanceTimersByTimeAsync(2_999)
    expect(sockets).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(sockets).toHaveLength(4)

    client.dispose()
  })

  it('applies opt-in ±20% jitter clamped to [100, 30_000] and keeps default/explicit reconnect delays exact', async () => {
    vi.useFakeTimers()

    // Case 1: Math.random() = 0 with reconnectJitterRatio = 0.2 -> 0.8x (attempt 0 = 2_400ms)
    const randSpy = vi.spyOn(Math, 'random').mockReturnValue(0)
    const lowSockets: ControllableSocket[] = []
    const lowClient = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      reconnectJitterRatio: 0.2,
      createSocket: async () => {
        const s = createControllableSocket()
        lowSockets.push(s)
        return s.socket
      },
    })
    await lowClient.connect()
    mustAt(lowSockets, 0).emitClose(1006)
    await vi.advanceTimersByTimeAsync(2_399)
    expect(lowSockets).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(lowSockets).toHaveLength(2)
    lowClient.dispose()

    // Case 2: Math.random() = 1 with reconnectJitterRatio = 0.2 -> 1.2x (attempt 0 = 3_600ms; attempt 4 clamped to 30_000ms)
    randSpy.mockReturnValue(1)
    const highSockets: ControllableSocket[] = []
    const highClient = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      reconnectJitterRatio: 0.2,
      createSocket: async () => {
        const s = createControllableSocket()
        highSockets.push(s)
        return s.socket
      },
    })
    await highClient.connect()
    mustAt(highSockets, 0).emitClose(1006)
    await vi.advanceTimersByTimeAsync(3_599)
    expect(highSockets).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(highSockets).toHaveLength(2)

    // Escalate attempts 1 (7_200), 2 (14_400), 3 (28_800), 4 (clamped to 30_000)
    mustAt(highSockets, 1).emitClose(1006)
    await vi.advanceTimersByTimeAsync(7_200)
    expect(highSockets).toHaveLength(3)
    mustAt(highSockets, 2).emitClose(1006)
    await vi.advanceTimersByTimeAsync(14_400)
    expect(highSockets).toHaveLength(4)
    mustAt(highSockets, 3).emitClose(1006)
    await vi.advanceTimersByTimeAsync(28_800)
    expect(highSockets).toHaveLength(5)
    mustAt(highSockets, 4).emitClose(1006)
    await vi.advanceTimersByTimeAsync(29_999)
    expect(highSockets).toHaveLength(5)
    await vi.advanceTimersByTimeAsync(1)
    expect(highSockets).toHaveLength(6)
    highClient.dispose()

    // Case 3: explicit reconnectDelayMs stays 100% deterministic (ignores jitter)
    const exactSockets: ControllableSocket[] = []
    const exactClient = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      reconnectDelayMs: 250,
      createSocket: async () => {
        const s = createControllableSocket()
        exactSockets.push(s)
        return s.socket
      },
    })
    await exactClient.connect()
    mustAt(exactSockets, 0).emitClose(1006)
    await vi.advanceTimersByTimeAsync(249)
    expect(exactSockets).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(exactSockets).toHaveLength(2)
    exactClient.dispose()
  })

  it('enables 30s default heartbeat keepalive, honors explicit heartbeatIntervalMs: 0, and clears timers on close/dispose', async () => {
    vi.useFakeTimers()

    const defaultSocket = createControllableSocket({ withPing: true, autoPong: true })
    const defaultClient = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      createSocket: async () => defaultSocket.socket,
    })
    await defaultClient.connect()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(defaultSocket.pingCount()).toBe(2)
    defaultClient.dispose()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(defaultSocket.pingCount()).toBe(2)

    const disabledSocket = createControllableSocket({ withPing: true })
    const disabledClient = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      heartbeatIntervalMs: 0,
      createSocket: async () => disabledSocket.socket,
    })
    await disabledClient.connect()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(disabledSocket.pingCount()).toBe(0)
    disabledClient.dispose()

    const hbSocket = createControllableSocket({ withPing: true, autoPong: true })
    const hbClient = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      heartbeatIntervalMs: 1_000,
      reconnectDelayMs: 60_000,
      createSocket: async () => hbSocket.socket,
    })
    await hbClient.connect()
    await vi.advanceTimersByTimeAsync(3_500)
    expect(hbSocket.pingCount()).toBe(3)
    hbSocket.emitClose(1006)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(hbSocket.pingCount()).toBe(3)
    hbClient.dispose()
  })

  it('detects half-open dead sockets via pong watchdog, terminates to reconnect, resets on pong/message, and cleans timers on close/dispose', async () => {
    vi.useFakeTimers()

    // 1. Half-open dead link: no pong & no inbound frame -> terminate + reject pending RPC + reconnect
    const sockets: ControllableSocket[] = []
    const client = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      heartbeatIntervalMs: 1_000,
      heartbeatTimeoutMs: 400,
      reconnectDelayMs: 500,
      createSocket: async () => {
        const s = createControllableSocket({ withPing: true, withTerminate: sockets.length === 0 })
        sockets.push(s)
        return s.socket
      },
    })
    await client.connect()
    expect(sockets).toHaveLength(1)
    const first = mustAt(sockets, 0)
    const inflight = client.callAction('get_status', {}, 10_000)
    const inflightReject = expect(inflight).rejects.toThrow('OneBot heartbeat timeout')

    // At 1_000ms ping fires; at 1_399ms still waiting
    await vi.advanceTimersByTimeAsync(1_399)
    expect(first.pingCount()).toBe(1)
    expect(first.terminateCount()).toBe(0)
    expect(client.status).toBe('connected')

    // At 1_400ms watchdog triggers terminate(), rejects pending RPC, and schedules reconnect
    await vi.advanceTimersByTimeAsync(1)
    await inflightReject
    expect(first.terminateCount()).toBe(1)
    expect(client.status).toBe('reconnecting')

    // Late close event from terminated socket must be idempotent (no duplicate reconnect)
    first.emitClose(1006, 'terminated')
    await vi.advanceTimersByTimeAsync(500)
    expect(sockets).toHaveLength(2)
    expect(client.status).toBe('connected')

    // 2. Inbound message frame (even without pong) cancels watchdog and keeps second socket alive
    const second = mustAt(sockets, 1)
    await vi.advanceTimersByTimeAsync(1_200)
    expect(second.pingCount()).toBe(1)
    second.emitMessage(JSON.stringify({ post_type: 'meta_event', meta_event_type: 'heartbeat' }))
    await vi.advanceTimersByTimeAsync(300)
    expect(second.closeCount()).toBe(0)
    expect(client.status).toBe('connected')

    // 3. Explicit pong cancels watchdog too
    await vi.advanceTimersByTimeAsync(700)
    expect(second.pingCount()).toBe(2)
    second.emitPong()
    await vi.advanceTimersByTimeAsync(500)
    expect(second.closeCount()).toBe(0)
    expect(client.status).toBe('connected')

    // 4. Socket without terminate() falls back to close() when half-open watchdog expires
    await vi.advanceTimersByTimeAsync(900)
    expect(second.pingCount()).toBe(3)
    expect(second.closeCount()).toBe(1)
    expect(client.status).toBe('reconnecting')

    // 5. dispose() while watchdog timer is armed clears all timers and never reconnects
    await vi.advanceTimersByTimeAsync(500)
    expect(sockets).toHaveLength(3)
    const third = mustAt(sockets, 2)
    await vi.advanceTimersByTimeAsync(1_100)
    expect(third.pingCount()).toBe(1)
    client.dispose()
    const closesAtDispose = third.closeCount()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(third.closeCount()).toBe(closesAtDispose)
    expect(sockets).toHaveLength(3)
    expect(client.status).toBe('disconnected')
  })

  it('ignores socket error events from stale or disposed sockets while honoring active socket auth errors', async () => {
    vi.useFakeTimers()
    const sockets: ControllableSocket[] = []
    const client = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      reconnectDelayMs: 100,
      createSocket: async () => {
        const s = createControllableSocket()
        sockets.push(s)
        return s.socket
      },
    })

    await client.connect()
    const first = mustAt(sockets, 0)
    first.emitClose(1006, 'drop')

    // Late auth error on already-closed socket must not poison reconnect state
    first.emitError(new Error('401 Unauthorized'))
    expect(client.status).toBe('reconnecting')
    expect(client.lastError).toBeNull()

    await vi.advanceTimersByTimeAsync(100)
    expect(sockets).toHaveLength(2)
    expect(client.status).toBe('connected')

    // Stale first socket error while second socket is active must also be ignored
    first.emitError(new Error('403 Forbidden'))
    expect(client.status).toBe('connected')
    expect(client.lastError).toBeNull()

    // Active socket auth error transitions client to disabled
    const second = mustAt(sockets, 1)
    second.emitError(new Error('401 Unauthorized'))
    expect(client.status).toBe('disabled')
    expect(client.lastError).toContain('401')

    client.dispose()
    // Disposed client ignores further socket error events
    const prevError = client.lastError
    second.emitError(new Error('403 Forbidden after dispose'))
    expect(client.status).toBe('disconnected')
    expect(client.lastError).toBe(prevError)
  })
})

describe('qq-onebot-codec fast paths', () => {
  it('unescapeCqValue fast-paths strings without & and accurately unescapes CQ entities in order', () => {
    const plain = '你好世界 hello [world], plain text 123'
    expect(unescapeCqValue(plain)).toBe(plain)
    expect(unescapeCqValue('')).toBe('')
    expect(unescapeCqValue('a&#44;b&#91;c&#93;d&amp;e')).toBe('a,b[c]d&e')
    // Ensure &#91; unescapes before &amp; so &amp;#91; becomes literal &#91;
    expect(unescapeCqValue('&amp;#91;')).toBe('&#91;')
  })

  it('renderSegmentsToText fast-paths 0/1 segments and matches multi-segment rendering', () => {
    expect(renderSegmentsToText([])).toBe('')
    expect(renderSegmentsToText([{ type: 'text', data: { text: '  单段文本  ' } }])).toBe('单段文本')
    expect(renderSegmentsToText([{ type: 'face', data: { id: '319' } }])).toBe('[旺柴]')
    expect(renderSegmentsToText([{ type: 'face', data: { id: '999999' } }])).toBe('')
    expect(renderSegmentsToText([{ type: 'at', data: { qq: '123456' } }])).toBe('')

    const multi: OneBotSegment[] = [
      { type: 'at', data: { qq: '123456' } },
      { type: 'text', data: { text: ' 哈哈 ' } },
      { type: 'face', data: { id: '277' } },
      { type: 'text', data: { text: ' 好耶  ' } },
    ]
    expect(renderSegmentsToText(multi)).toBe('哈哈 [狗头] 好耶')
  })
})
