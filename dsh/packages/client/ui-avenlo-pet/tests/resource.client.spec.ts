import { expect, it, vi } from 'vitest'
import { petAddress, petResourceProvider } from '../src/client/resource.ts'
import { petFixture } from './fixture.client.ts'

it('wraps every owner frame as a successful resource value', async () => {
  const first = petFixture(), second = { ...first, revision: 4 }
  const signal = new AbortController().signal
  const watch = vi.fn(async function* (_signal: AbortSignal) { yield first; yield second })
  const frames = []
  for await (const frame of petResourceProvider({ watch }).open(petAddress(0), { signal })) frames.push(frame)
  expect(frames).toEqual([{ ok: true, value: first }, { ok: true, value: second }])
  expect(watch).toHaveBeenCalledWith(signal)
})

it('aborts the upstream watch and never publishes a late frame or abort failure', async () => {
  let closed = false
  const controller = new AbortController()
  const first = petFixture()
  const watch = async function* () { try { yield first; yield { ...first, revision: 99 } } finally { closed = true } }
  const reader = petResourceProvider({ watch }).open(petAddress(0), { signal: controller.signal })[Symbol.asyncIterator]()
  expect((await reader.next()).value).toEqual({ ok: true, value: first })
  controller.abort()
  expect((await reader.next()).done).toBe(true)
  expect(closed).toBe(true)
})

it('does not subscribe for invalid addresses or an already cancelled reader', async () => {
  const watch = vi.fn(async function* () { yield petFixture() })
  const provider = petResourceProvider({ watch }), frames = []
  for await (const frame of provider.open('dsh-resource://avenlopet/invalid', { signal: new AbortController().signal })) frames.push(frame)
  expect(frames).toMatchObject([{ ok: false }])
  const cancelled = new AbortController(); cancelled.abort()
  for await (const frame of provider.open(petAddress(0), { signal: cancelled.signal })) frames.push(frame)
  expect(watch).not.toHaveBeenCalled()
})

it('publishes transport failure without pretending to have a PetView', async () => {
  const watch = vi.fn(async function* (): AsyncGenerator<never> { throw new Error('offline') })
  const frames = []
  for await (const frame of petResourceProvider({ watch }).open(petAddress(0), { signal: new AbortController().signal })) frames.push(frame)
  expect(frames).toMatchObject([{ ok: false }])
})
