/**
 * P4 regression for `qq-proactive-reachout`: never hops to cross-provider models on LLM failure.
 */
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import {
  asQqUserId,
  createQqProactiveReachoutController,
  QqChatService,
  QqMemoryAdapter,
  QqOneBotClient,
  QqOutboundRateLimiter,
  type WebSocketLike,
} from '../src/runtime.ts'

function createFakeSocket(): WebSocketLike {
  const openListeners: Array<() => void> = []
  const closeListeners: Array<(code?: number, reason?: Buffer | string) => void> = []
  const messageListeners: Array<(data: Buffer | string) => void> = []
  const errorListeners: Array<(err: Error) => void> = []
  const socket: WebSocketLike = {
    readyState: 1,
    on(event, listener) {
      if (event === 'open') {
        openListeners.push(listener as () => void)
        queueMicrotask(() => { (listener as () => void)() })
      } else if (event === 'close') {
        closeListeners.push(listener as (code?: number, reason?: Buffer | string) => void)
      } else if (event === 'message') {
        messageListeners.push(listener as (data: Buffer | string) => void)
      } else {
        errorListeners.push(listener as (err: Error) => void)
      }
    },
    send(data: string) {
      const parsed = JSON.parse(data) as { echo?: string }
      if (parsed.echo) {
        queueMicrotask(() => {
          const payload = JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 1 }, echo: parsed.echo })
          for (const fn of messageListeners) fn(payload)
        })
      }
    },
    close() {
      for (const fn of closeListeners) fn(1000, 'closed')
    },
  }
  return socket
}

describe('qq-proactive-reachout P4 single-route enforcement', () => {
  it('never discovers or retries cross-provider fallback models when the selected auxiliary route fails', async () => {
    const db = new DatabaseSync(':memory:')
    const memory = new QqMemoryAdapter(db)
    const ownerId = asQqUserId('10001')
    memory.bindVerifiedOwner(ownerId, 'Owner', 1_000)

    const client = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      createSocket: async () => createFakeSocket(),
    })
    await client.connect()

    const nowMs = new Date(2026, 5, 1, 14, 0, 0, 0).getTime()
    const rateLimiter = new QqOutboundRateLimiter({ minGapMs: 0, maxPerMinute: 50, maxPerHour: 200, nowMs: () => nowMs })
    const chat = new QqChatService({
      sql: db, memory, rateLimiter,
      getClient: () => client, getBotQq: () => '123456', isSilent: () => false, nowMs: () => nowMs,
    })
    chat.recordMessage({
      scopeKey: 'owner_main', direction: 'in', senderId: ownerId, senderName: 'Owner',
      text: '刚忙完回来', createdAt: nowMs - 1_000,
    })

    const listProviders = vi.fn(() => [
      { id: 'cheap-provider', name: 'Cheap' },
      { id: 'expensive-provider', name: 'Expensive' },
    ])
    const listModels = vi.fn(async (provider: string) => [{ id: `${provider}-flagship` }])
    const attemptedRoutes: string[] = []

    const ctrl = createQqProactiveReachoutController({
      sql: db,
      memory,
      chat,
      rateLimiter,
      getConfig: () => ({
        enabled: true, minIntervalMinutes: 60, quietStartHour: 23, quietEndHour: 8, threshold: 70, ratePerMin: 1,
      }),
      getClient: () => client,
      getAuxiliaryModel: () => ({
        async resolveForTask(_task, _primary, _signal, options) {
          expect(options?.allowPrimaryFallback).toBe(false)
          return { route: { provider: 'cheap-provider', model: 'cheap-flash' } }
        },
      }),
      getLlm: () => ({
        available: true,
        listProviders,
        listModels,
        async *stream(req) {
          attemptedRoutes.push(`${req.provider}/${req.model}`)
          throw new Error('HTTP 503 service unavailable')
        },
      }),
      getModelSelection: () => ({ provider: 'expensive-provider', model: 'expensive-pro' }),
      getBotQq: () => '123456',
      isSilent: () => false,
      isDisposed: () => false,
      nowMs: () => nowMs,
    })

    const receipt = await ctrl.runTick({ manual: true })
    expect(receipt.sent).toBe(false)
    expect(receipt.reason).toContain('llm_failed:')
    expect(attemptedRoutes).toEqual(['cheap-provider/cheap-flash'])
    expect(listProviders).not.toHaveBeenCalled()
    expect(listModels).not.toHaveBeenCalled()

    ctrl.dispose()
    client.dispose()
    db.close()
  })
})
