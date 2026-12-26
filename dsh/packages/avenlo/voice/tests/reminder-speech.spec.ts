import { expect, it, vi } from 'vitest'
import { createReminderSpeech } from '../src/reminder-speech.js'

it('returns audio only after synthesis finishes and stops after cancellation', async () => {
  let callbacks: Parameters<NonNullable<Parameters<typeof createReminderSpeech>[0]['create']>>[0] | undefined
  const close = vi.fn(async () => {})
  const speak = vi.fn(), finish = vi.fn()
  const speech = createReminderSpeech({ resolve: async () => ({ apiKey: 'synthetic', baseUrl: 'https://example.invalid', voice: 'test' }),
    create: (options) => { callbacks = options; return { speak, finish, close } } })
  const signal = new AbortController()
  const result = speech.synthesize('记得休息', signal.signal)
  await Promise.resolve(); await Promise.resolve()
  callbacks!.onReady!()
  expect(speak).toHaveBeenCalledWith('记得休息')
  callbacks!.onAudio(Buffer.from([1, 2]))
  callbacks!.onFinished!()
  expect(await result).toEqual(Buffer.from([1, 2]))
  const interrupted = speech.synthesize('第二条', signal.signal)
  await Promise.resolve(); await Promise.resolve()
  signal.abort()
  await expect(interrupted).rejects.toThrow()
  expect(close).toHaveBeenCalled()
})

it('rejects oversized audio and cancellation while credentials resolve', async () => {
  let finishResolve!: (value: { apiKey: string; baseUrl: string; voice: string }) => void
  const resolving = new Promise<{ apiKey: string; baseUrl: string; voice: string }>((resolve) => { finishResolve = resolve })
  const create = vi.fn()
  const speech = createReminderSpeech({ resolve: () => resolving, create })
  const controller = new AbortController()
  const pending = speech.synthesize('提醒', controller.signal)
  controller.abort()
  finishResolve({ apiKey: 'synthetic', baseUrl: 'https://example.invalid', voice: 'test' })
  await expect(pending).rejects.toThrow()
  expect(create).not.toHaveBeenCalled()

  let onAudio: ((value: Buffer) => void) | undefined
  const close = vi.fn(async () => {})
  const large = createReminderSpeech({ resolve: async () => ({ apiKey: 'synthetic', baseUrl: 'https://example.invalid', voice: 'test' }),
    create: (options) => { onAudio = options.onAudio; return { speak() {}, finish() {}, close } } })
  const result = large.synthesize('提醒', new AbortController().signal)
  await Promise.resolve(); await Promise.resolve()
  onAudio!(Buffer.alloc(2_400_001))
  await expect(result).rejects.toThrow('too large')
  expect(close).toHaveBeenCalledOnce()
})

it('streams even-aligned PCM chunks before completion and closes on early consumer cancellation', async () => {
  let callbacks: Parameters<NonNullable<Parameters<typeof createReminderSpeech>[0]['create']>>[0] | undefined
  const close = vi.fn(async () => {})
  const speech = createReminderSpeech({
    resolve: async () => ({ apiKey: 'synthetic', baseUrl: 'https://example.invalid', voice: 'test' }),
    create: (options) => { callbacks = options; return { speak() {}, finish() {}, close } },
  })
  const controller = new AbortController()
  const iterator = speech.synthesizeStream('流式播报测试', controller.signal)[Symbol.asyncIterator]()
  const firstPending = iterator.next()
  await Promise.resolve(); await Promise.resolve()
  callbacks!.onReady!()
  // Odd byte count is carried forward so every yielded PCM16 chunk stays even-aligned.
  callbacks!.onAudio(Buffer.from([1, 2, 3]))
  const first = await firstPending
  expect(first.done).toBe(false)
  expect(first.value).toEqual(Buffer.from([1, 2]))

  const secondPending = iterator.next()
  callbacks!.onAudio(Buffer.from([4, 5, 6]))
  const second = await secondPending
  expect(second.value).toEqual(Buffer.from([3, 4, 5, 6]))

  callbacks!.onFinished!()
  const end = await iterator.next()
  expect(end.done).toBe(true)

  const cancelledIterator = speech.synthesizeStream('中止测试', new AbortController().signal)[Symbol.asyncIterator]()
  const waiting = cancelledIterator.next()
  await Promise.resolve(); await Promise.resolve()
  callbacks!.onAudio(Buffer.from([7, 8]))
  await waiting
  await cancelledIterator.return?.()
  expect(close).toHaveBeenCalledOnce()
})

it('forwards resolved speech rate to underlying TTS factory on synthesize and synthesizeStream', async () => {
  const seenRates: Array<number | undefined> = []
  const speech = createReminderSpeech({
    resolve: async () => ({ apiKey: 'synthetic', baseUrl: 'https://example.invalid', voice: 'longanhuan_v3', rate: 1.35 }),
    create: (options) => {
      seenRates.push(options.rate)
      queueMicrotask(() => {
        options.onReady?.()
        options.onAudio(Buffer.from([1, 2]))
        options.onFinished?.()
      })
      return { speak() {}, finish() {}, close: async () => {} }
    },
  })
  await speech.synthesize('语速测试', new AbortController().signal)
  for await (const _chunk of speech.synthesizeStream('流式语速测试', new AbortController().signal)) {
    // consume stream
  }
  expect(seenRates).toEqual([1.35, 1.35])
})
