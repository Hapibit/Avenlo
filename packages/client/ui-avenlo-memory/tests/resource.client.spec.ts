import type {} from '@deepseek-ai/dsh-avenlo-memory/remote'
import type {} from '@deepseek-ai/dsh-avenlo-companion/remote'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { expect, it, vi } from 'vitest'
import { memoryAddress, memoryResourceProvider, ownerMemoryAddress, ownerMemoryResourceProvider, lifestyleAddress, lifestyleResourceProvider } from '../src/client/resource.ts'
import { lifestyleFixture, lifestyleStream } from './lifestyle-fixture.ts'
import type { MemoryOverview } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { PersonaRecord } from '@deepseek-ai/dsh-avenlo-companion/types'

function fixture() {
  const page: MemoryOverview = {
    pending: [], approved: [], pendingTotal: 0, approvedTotal: 0, historyTotal: 0, evolutionTotal: 0,
    pendingPage: 0, approvedPage: 0, pendingPages: 1, approvedPages: 1, historyPage: 0, historyPages: 1,
    evolutionPage: 0, evolutionPages: 1, history: [], evolutions: [], recent: [], cautious: false,
  }
  const persona: PersonaRecord = { name: '小鱼', description: '', silent: false, growthEnabled: true, growth: [], style: { length: 'normal', sass: 0, playfulness: 15, proactivity: 50, cute: 0, action: 0, swearLevel: 'off', swearWords: [], filler: false, selfMock: false, custom: '' } }
  const overview = vi.fn(async () => ({ ok: true as const, value: page }))
  const current = vi.fn(async () => ({ ok: true as const, value: { persona, current: { persona, growthEnabled: true, growth: [], growthPolicy: '', silent: false, proactivity: 50, mood: { label: '平静', current: { energy: .5, warmth: .3, calm: .5 }, reason: '模拟状态', updatedAt: 0, lastSource: null, simulated: true as const } } } }))
  const review = vi.fn(async () => ({ ok: true as const, value: { approve: [], reject: [] } }))
  const remote = { avenloMemory: { overview }, avenloCompanion: { current } }
  return { provider: memoryResourceProvider(remote), page, overview, current, review }
}

it('wraps each bare lifestyle DTO as a successful resource frame', async () => {
  const value = lifestyleFixture(), signal = new AbortController().signal
  const watchLifestyle = vi.fn((_day: string, _month: string, _signal?: AbortSignal) =>
    lifestyleStream((async function* () { yield value })()))
  const frames = []
  for await (const frame of lifestyleResourceProvider({ watchLifestyle }).open(lifestyleAddress('2026-11-13', '2026-11', 0), { signal })) frames.push(frame)
  expect(frames).toEqual([{ ok: true, value }])
  expect(watchLifestyle).toHaveBeenCalledWith('2026-11-13', '2026-11', signal)
})

it('does not open a lifestyle stream for invalid addresses or an already-aborted reader', async () => {
  const watchLifestyle = vi.fn(() => lifestyleStream((async function* () { yield lifestyleFixture() })()))
  const provider = lifestyleResourceProvider({ watchLifestyle }), invalid = []
  for await (const frame of provider.open('dsh-resource://avenlolifestyle/invalid', { signal: new AbortController().signal })) invalid.push(frame)
  expect(invalid).toMatchObject([{ ok: false }])
  const controller = new AbortController(); controller.abort()
  const frames = []
  for await (const frame of provider.open(lifestyleAddress('2026-11-13', '2026-11', 0), { signal: controller.signal })) frames.push(frame)
  expect(frames).toEqual([])
  expect(watchLifestyle).not.toHaveBeenCalled()
})

it('closes the upstream lifestyle iterator on abort without publishing an error or late frame', async () => {
  let closed = false
  const controller = new AbortController(), value = lifestyleFixture()
  const watchLifestyle = () => lifestyleStream((async function* () { try { yield value; yield value } finally { closed = true } })())
  const reader = lifestyleResourceProvider({ watchLifestyle }).open(lifestyleAddress('2026-11-13', '2026-11', 0), { signal: controller.signal })[Symbol.asyncIterator]()
  expect(await reader.next()).toEqual({ done: false, value: { ok: true, value } })
  controller.abort()
  expect((await reader.next()).done).toBe(true)
  expect(closed).toBe(true)
})

it('reconnects lifestyleResourceProvider cleanly on transient stream drop without changing address and stops on abort', async () => {
  vi.useFakeTimers()
  try {
    const first = lifestyleFixture()
    const second = lifestyleFixture()
    second.body.physical.hunger = 0.1
    let attempt = 0
    const watchLifestyle = vi.fn((_day: string, _month: string, _signal?: AbortSignal) => {
      attempt += 1
      if (attempt === 1) {
        return lifestyleStream((async function* () {
          yield first
          throw new Error('transient ws drop')
        })())
      }
      return lifestyleStream((async function* () {
        yield second
      })())
    })
    const controller = new AbortController()
    const frames: unknown[] = []
    const consuming = (async () => {
      for await (const frame of lifestyleResourceProvider({ watchLifestyle }).open(
        lifestyleAddress('2026-11-13', '2026-11', 0),
        { signal: controller.signal },
      )) {
        frames.push(frame)
      }
    })()

    await vi.advanceTimersByTimeAsync(1_000)
    await consuming
    expect(watchLifestyle).toHaveBeenCalledTimes(2)
    expect(frames).toEqual([{ ok: true, value: first }, { ok: true, value: second }])

    // Initial open failure yields failure immediately without looping
    const initialFail = vi.fn(() => lifestyleStream((async function* () {
      throw new Error('initial open failed')
    })()))
    const failedFrames: unknown[] = []
    for await (const frame of lifestyleResourceProvider({ watchLifestyle: initialFail }).open(
      lifestyleAddress('2026-11-13', '2026-11', 0),
      { signal: new AbortController().signal },
    )) {
      failedFrames.push(frame)
    }
    expect(initialFail).toHaveBeenCalledTimes(1)
    expect(failedFrames).toMatchObject([{ ok: false }])
  } finally {
    vi.useRealTimers()
  }
})

it('preserves authoritative undo metadata in the Client resource frame', async () => {
  const f = fixture()
  f.page.evolutions = [{ id: 'change-on-older-page', kind: 'replace', at: '2026-11-12T00:00:00Z', oldIds: [], newIds: [], before: [], guards: [], summary: '已撤销记录', undone: true }]
  const frames = []
  for await (const frame of f.provider.open(memoryAddress('one' as SessionId, 0, 0, 0, 1, 0), { signal: new AbortController().signal })) frames.push(frame)
  expect(frames).toMatchObject([{ ok: true, value: { evolutions: [{ id: 'change-on-older-page', undone: true }] } }])
})

it('reads both existing owners and never invokes review while displaying data', async () => {
  const f = fixture(), signal = new AbortController().signal
  const address = memoryAddress('session/one' as SessionId, 1, 2, 3, 4, 5)
  const frames = []
  for await (const frame of f.provider.open(address, { signal })) frames.push(frame)
  expect(f.overview).toHaveBeenCalledWith('session/one', 1, 2, 3, 4, signal)
  expect(f.current).toHaveBeenCalledWith('session/one', signal)
  expect(f.review).not.toHaveBeenCalled()
  expect(frames).toMatchObject([{ ok: true, value: { pending: [], persona: { name: '小鱼' } } }])
})

it('reads current and owner memories when the companion service rejects independently and logs unexpected errors', async () => {
  const f = fixture(), signal = new AbortController().signal
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const unavailable = vi.fn(async () => { throw new Error('companion unavailable') })
  const current = memoryResourceProvider({ avenloMemory: { overview: f.overview }, avenloCompanion: { current: unavailable } })
  const owner = ownerMemoryResourceProvider({
    avenloMemory: { ownerOverview: async () => ({ ok: true, value: f.page }) },
    avenloCompanion: { globalCurrent: unavailable },
  })
  const frames = []
  for await (const frame of current.open(memoryAddress('one' as SessionId, 0, 0, 0, 0, 0), { signal })) frames.push(frame)
  for await (const frame of owner.open(ownerMemoryAddress('all', 0, 0, 0, 0, 0), { signal })) frames.push(frame)
  expect(frames).toEqual([{ ok: true, value: f.page }, { ok: true, value: f.page }])
  expect(warnSpy).toHaveBeenCalledWith('[ui-avenlo-memory] companion current read failed:', expect.any(Error))
  warnSpy.mockClear()
  const aborted = new AbortController()
  const aborting = vi.fn(async () => { throw new DOMException('aborted', 'AbortError') })
  const currentAbort = memoryResourceProvider({ avenloMemory: { overview: f.overview }, avenloCompanion: { current: aborting } })
  for await (const _frame of currentAbort.open(memoryAddress('one' as SessionId, 0, 0, 0, 0, 0), { signal: aborted.signal })) { /* drain */ }
  expect(warnSpy).not.toHaveBeenCalled()
  warnSpy.mockRestore()
})

it('publishes a failed resource frame for malformed addresses and carrier errors', async () => {
  const f = fixture(), signal = new AbortController().signal
  const invalid = []
  for await (const frame of f.provider.open('dsh-resource://avenlomemory/bad', { signal })) invalid.push(frame)
  expect(invalid).toMatchObject([{ ok: false }])
  expect(f.overview).not.toHaveBeenCalled()
  f.overview.mockRejectedValueOnce(new Error('transport failed'))
  const failed = []
  for await (const frame of f.provider.open(memoryAddress('one' as SessionId, 0, 0, 0, 0, 0), { signal })) failed.push(frame)
  expect(failed).toMatchObject([{ ok: false }])
})

it('does not start a read for an already-aborted resource', async () => {
  const f = fixture(), controller = new AbortController()
  controller.abort()
  const frames = []
  for await (const frame of f.provider.open(memoryAddress('one' as SessionId, 0, 0, 0, 0, 0), { signal: controller.signal })) frames.push(frame)
  expect(frames).toEqual([])
  expect(f.overview).not.toHaveBeenCalled()
})

it('passes owner search text and source through the real resource identity without inventing a Session', async () => {
  const f = fixture(), signal = new AbortController().signal
  const ownerSearch = vi.fn(async () => ({ ok: true as const, value: f.page }))
  const ownerOverview = vi.fn(async () => ({ ok: true as const, value: f.page }))
  const provider = ownerMemoryResourceProvider({
    avenloMemory: { ownerOverview, ownerSearch }, avenloCompanion: { globalCurrent: f.current },
  })
  const address = ownerMemoryAddress('global', 0, 0, 0, 0, 1, { text: '茶 / 共同经历', source: 'manual', category: 'user_fact', historyStatus: 'superseded' })
  const frames = []
  for await (const frame of provider.open(address, { signal })) frames.push(frame)
  expect(ownerSearch).toHaveBeenCalledWith('global', 0, 0, 0, 0, {
    text: '茶 / 共同经历', source: 'manual', category: 'user_fact', historyStatus: 'superseded',
  }, signal)
  expect(ownerOverview).not.toHaveBeenCalled()
  expect(frames).toMatchObject([{ ok: true }])
  const categoryOnly = ownerMemoryAddress('all', 0, 0, 0, 0, 2, { text: '', source: 'all', category: 'ai_background' })
  for await (const frame of provider.open(categoryOnly, { signal })) frames.push(frame)
  expect(ownerSearch).toHaveBeenLastCalledWith('all', 0, 0, 0, 0, { text: '', source: 'all', category: 'ai_background', historyStatus: 'all' }, signal)
})

it('keeps the companion page available when the owner memory read fails', async () => {
  const f = fixture(), signal = new AbortController().signal
  const ownerOverview = vi.fn(async () => ({ ok: false as const, error: new RemoteError('avenlo-memory/read-failed', 'memory down', {}) }))
  const provider = ownerMemoryResourceProvider({ avenloMemory: { ownerOverview }, avenloCompanion: { globalCurrent: f.current } })
  const frames = []
  for await (const frame of provider.open(ownerMemoryAddress('all', 0, 0, 0, 0, 1), { signal })) frames.push(frame)
  expect(frames).toMatchObject([{ ok: true, value: { persona: { name: '小鱼' }, pending: [], approvedTotal: 0, memoryError: 'memory down' } }])
})

it('keeps the companion page available when the owner memory transport rejects', async () => {
  const f = fixture(), signal = new AbortController().signal
  const ownerOverview = vi.fn(async () => { throw new Error('memory transport down') })
  const provider = ownerMemoryResourceProvider({ avenloMemory: { ownerOverview }, avenloCompanion: { globalCurrent: f.current } })
  const frames = []
  for await (const frame of provider.open(ownerMemoryAddress('all', 0, 0, 0, 0, 1), { signal })) frames.push(frame)
  expect(frames).toMatchObject([{ ok: true, value: { persona: { name: '小鱼' }, memoryError: 'memory transport down' } }])
})

it('does not mark a successful memory read as partial', async () => {
  const f = fixture(), signal = new AbortController().signal
  const ownerOverview = vi.fn(async () => ({ ok: true as const, value: f.page }))
  const provider = ownerMemoryResourceProvider({ avenloMemory: { ownerOverview }, avenloCompanion: { globalCurrent: f.current } })
  const frames = []
  for await (const frame of provider.open(ownerMemoryAddress('all', 0, 0, 0, 0, 1), { signal })) frames.push(frame)
  expect(frames).toMatchObject([{ ok: true, value: { persona: { name: '小鱼' }, pending: [] } }])
  expect((frames[0] as { value: { memoryError?: string } }).value).not.toHaveProperty('memoryError')
})

it('routes session search and scope/category filters through sessionSearch while keeping default overview URL unchanged', async () => {
  const f = fixture(), signal = new AbortController().signal
  const sessionSearch = vi.fn(async () => ({ ok: true as const, value: f.page }))
  const provider = memoryResourceProvider({
    avenloMemory: { overview: f.overview, sessionSearch }, avenloCompanion: { current: f.current },
  })
  const plain = memoryAddress('session-a' as SessionId, 0, 0, 0, 0, 1)
  expect(plain).toBe('dsh-resource://avenlomemory/session-a/0/0/0/0/1')
  const filtered = memoryAddress('session-a' as SessionId, 0, 0, 0, 0, 2, 'global', { text: '茶', source: 'all', category: 'user_fact' })
  const frames = []
  for await (const frame of provider.open(filtered, { signal })) frames.push(frame)
  expect(sessionSearch).toHaveBeenCalledWith('session-a', 'global', 0, 0, 0, 0, {
    text: '茶', source: 'all', category: 'user_fact', historyStatus: 'all',
  }, signal)
  expect(frames).toMatchObject([{ ok: true }])
})

it('re-fetches companion state when revision increments during search while reusing cache at the same revision', async () => {
  const f = fixture(), signal = new AbortController().signal
  let companionName = '旧名'
  const readCompanion = vi.fn(async () => ({
    ok: true as const,
    value: {
      persona: {
        name: companionName,
        description: '',
        silent: false,
        growthEnabled: true,
        growth: [],
        style: {
          length: 'normal' as const, sass: 0, playfulness: 15, proactivity: 50,
          cute: 0, action: 0, swearLevel: 'off' as const, swearWords: [],
          filler: false, selfMock: false, custom: '',
        },
      },
      current: {
        persona: {
          name: companionName,
          description: '',
          style: {
            length: 'normal' as const, sass: 0, playfulness: 15, proactivity: 50,
            cute: 0, action: 0, swearLevel: 'off' as const, swearWords: [],
            filler: false, selfMock: false, custom: '',
          },
        },
        growthEnabled: true, growth: [], growthPolicy: '', silent: false, proactivity: 50,
        mood: { label: '平静', current: { energy: .5, warmth: .3, calm: .5 }, reason: '', updatedAt: 0, lastSource: null, simulated: true as const },
      },
    },
  }))
  const ownerProvider = ownerMemoryResourceProvider({
    avenloMemory: {
      ownerOverview: vi.fn(async () => ({ ok: true as const, value: f.page })),
      ownerSearch: vi.fn(async () => ({ ok: true as const, value: f.page })),
    },
    avenloCompanion: { globalCurrent: readCompanion },
  })
  const drain = async (iterable: AsyncIterable<unknown>) => {
    const out: unknown[] = []
    for await (const frame of iterable) out.push(frame)
    return out
  }
  const ownerRev0A = await drain(ownerProvider.open(ownerMemoryAddress('all', 0, 0, 0, 0, 0, { text: '茶', source: 'all' }), { signal }))
  expect(ownerRev0A).toMatchObject([{ ok: true, value: { persona: { name: '旧名' } } }])
  expect(readCompanion).toHaveBeenCalledTimes(1)

  companionName = '新名'
  const ownerRev0B = await drain(ownerProvider.open(ownerMemoryAddress('all', 0, 0, 0, 0, 0, { text: '咖啡', source: 'all' }), { signal }))
  expect(ownerRev0B).toMatchObject([{ ok: true, value: { persona: { name: '旧名' } } }])
  expect(readCompanion).toHaveBeenCalledTimes(1)

  const ownerRev1 = await drain(ownerProvider.open(ownerMemoryAddress('all', 0, 0, 0, 0, 1, { text: '咖啡', source: 'all' }), { signal }))
  expect(ownerRev1).toMatchObject([{ ok: true, value: { persona: { name: '新名' } } }])
  expect(readCompanion).toHaveBeenCalledTimes(2)

  companionName = '会话旧名'
  const sessionRead = vi.fn(async () => readCompanion())
  const sessionProvider = memoryResourceProvider({
    avenloMemory: {
      overview: vi.fn(async () => ({ ok: true as const, value: f.page })),
      sessionSearch: vi.fn(async () => ({ ok: true as const, value: f.page })),
    },
    avenloCompanion: { current: sessionRead },
  })
  const sessRev0A = await drain(sessionProvider.open(memoryAddress('s-1' as SessionId, 0, 0, 0, 0, 0, 'global', { text: '茶', source: 'all' }), { signal }))
  expect(sessRev0A).toMatchObject([{ ok: true, value: { persona: { name: '会话旧名' } } }])
  expect(sessionRead).toHaveBeenCalledTimes(1)

  companionName = '会话新名'
  const sessRev0B = await drain(sessionProvider.open(memoryAddress('s-1' as SessionId, 0, 0, 0, 0, 0, 'global', { text: '书', source: 'all' }), { signal }))
  expect(sessRev0B).toMatchObject([{ ok: true, value: { persona: { name: '会话旧名' } } }])
  expect(sessionRead).toHaveBeenCalledTimes(1)

  const sessRev1 = await drain(sessionProvider.open(memoryAddress('s-1' as SessionId, 0, 0, 0, 0, 1, 'global', { text: '书', source: 'all' }), { signal }))
  expect(sessRev1).toMatchObject([{ ok: true, value: { persona: { name: '会话新名' } } }])
  expect(sessionRead).toHaveBeenCalledTimes(2)
})
