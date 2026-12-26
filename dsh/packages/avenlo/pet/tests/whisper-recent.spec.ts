import { expect, it, vi } from 'vitest'
import { readWhisperRecent } from '../src/whisper-recent.ts'

it('uses only the bounded user-source projection and detects root, sequence and cancellation changes', async () => {
  const projection = vi.fn(() => ({ seq: 5000, contentGeneration: 3, texts: ['用户原话'] }))
  const session = { id: 's', seq: 5000, surface: { contentGeneration: 3 }, recentUserText: projection }
  const agent = { id: 'a', session }, registry = { get: () => agent, roots: () => [agent] }
  const ctx = { get: (name: string) => name === 'agents' ? registry : undefined }
  const controller = new AbortController()
  const result = await readWhisperRecent(ctx as never, agent as never, controller.signal)
  expect(result?.recent).toEqual([{ role: 'user', text: '用户原话' }]); expect(result?.mode).toBe('user-only')
  expect(result?.isCurrent()).toBe(true)
  session.surface.contentGeneration++
  expect(result?.isCurrent()).toBe(false)
  controller.abort()
  expect(await readWhisperRecent(ctx as never, agent as never, controller.signal)).toBeNull()
  expect(projection).toHaveBeenCalledTimes(1)
})
it('fails closed when the projection is unavailable, malformed, or not from a live root', async () => {
  const session = { id: 's', seq: 1, surface: { contentGeneration: 1 }, recentUserText: () => ({ seq: 1, contentGeneration: 1, texts: ['x'.repeat(401)] }) }
  const agent = { id: 'a', session }, ctx = { get: () => ({ get: () => agent, roots: () => [agent] }) }
  expect(await readWhisperRecent(ctx as never, agent as never, new AbortController().signal)).toBeNull()
  const missing = { ...session, recentUserText: undefined }
  expect(await readWhisperRecent(ctx as never, { ...agent, session: missing } as never, new AbortController().signal)).toBeNull()
})
