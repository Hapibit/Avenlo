import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { embedTextDetailed, embedTextsDetailed } from '../src/embedding.ts'
import { consolidateCues } from '../src/remote.ts'
import { MemoryStore } from '../src/store.ts'

const cleanupDirs: string[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  for (const dir of cleanupDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('memory backend hardening regressions', () => {
  it('cancels unread HTTP response bodies on non-OK status in embedTextDetailed and embedTextsDetailed', async () => {
    const cancelSingle = vi.fn(async () => undefined)
    const cancelBatch = vi.fn(async () => undefined)
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 500, body: { cancel: cancelSingle } })
      .mockResolvedValueOnce({ ok: false, status: 502, body: { cancel: cancelBatch } })
    vi.stubGlobal('fetch', fetchMock)

    const cfg = { baseUrl: 'http://127.0.0.1:11434/v1', model: 'm' }
    await expect(embedTextDetailed(cfg, 'hello')).resolves.toEqual({ vector: null, reason: 'http-500' })
    await expect(embedTextsDetailed(cfg, ['hello'])).resolves.toEqual({ vectors: null, reason: 'http-502' })
    expect(cancelSingle).toHaveBeenCalledTimes(1)
    expect(cancelBatch).toHaveBeenCalledTimes(1)
  })

  it('cancels pending ownerPlans and detaches abort listeners on MemoryStore.close()', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-mem-close-plans-'))
    cleanupDirs.push(dir)
    const store = await MemoryStore.open(dir)
    const controller = new AbortController()
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener')

    const plan = store.prepareOwner(
      { kind: 'remember', category: 'user_fact', text: '我喜欢喝乌龙茶', scope: { kind: 'global' } },
      controller.signal,
    )
    store.close()

    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function))
    await expect(store.commitOwner(plan.id, new AbortController().signal)).rejects.toThrow(
      'invalid, cancelled or consumed owner plan',
    )
  })

  it('clears background review fallback timeout when llm.stream throws synchronously during consolidateCues', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-mem-consolidate-timer-'))
    cleanupDirs.push(dir)
    const store = await MemoryStore.open(dir)
    const sessionId = SessionId('sess-timer-cleanup')
    await store.recordUserCue(sessionId, 1, '我喜欢用 Rust 写命令行工具')

    const ctx = new Context()
    const fakeAgent = {
      id: sessionId,
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
      options: { provider: 'mock', model: 'mock-model' },
      session: { id: sessionId, isOwnSeq: () => true },
      tryGenerateEphemeral: async () => ({ kind: 'unsupported' as const }),
    }

    ctx.provide('agents')
    ctx.set('agents', {
      roots: () => [fakeAgent],
      get: (id: unknown) => (id === sessionId ? fakeAgent : undefined),
    } as never)
    ctx.provide('llm')
    ctx.set('llm', {
      stream: () => {
        throw new Error('sync stream failure')
      },
    } as never)

    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
    const result = await consolidateCues({
      ctx,
      store,
      sessionId,
      trigger: 'manual',
      signal: new AbortController().signal,
      observe: async () => ({
        events: [{
          seq: 1,
          type: 'user/message',
          time: Date.now(),
          data: {
            id: 'm1',
            source: { kind: 'user', rpcId: 'r1' },
            content: [{ type: 'text', text: '我喜欢用 Rust 写命令行工具' }],
          },
        }] as never,
        [Symbol.dispose]() {},
      }),
    })

    expect(result.skippedReason).toBe('llm-failed')
    expect(clearTimeoutSpy).toHaveBeenCalled()
    store.close()
    await ctx.fiber.dispose()
  })
})
