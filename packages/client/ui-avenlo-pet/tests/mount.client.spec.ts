import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { expect, it, vi } from 'vitest'
import { inject, mountPetUi } from '../src/client/mount.ts'
import { en, zh } from '../src/client/locales.ts'
import type { PetPageActions, PetPageInjected } from '../src/client/types.ts'
import type { PetCollectionView } from '../src/client/types.ts'
import type { PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PetDesktopApi, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetVoiceSession } from '../src/client/desktop-bridge.ts'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { petFixture } from './fixture.client.ts'

async function fixture() {
  const ctx = new Context(), withdrawn = vi.fn(), releaseResource = vi.fn()
  class Remote extends Service { constructor() { super(ctx, 'remote') }; $mount = vi.fn(async () => withdrawn) }
  new Remote()
  ctx.provide('connection', { generation: { getSnapshot: () => undefined, subscribe: () => () => {} } } as never)
  const configure = vi.fn(async () => ({ ok: true as const, value: petFixture() }))
  const owner = { configure, watch: vi.fn(), importAppearance: vi.fn(), play: vi.fn(), stop: vi.fn() }
  ctx.provide('remote:avenloPet', owner as never)
  ctx.provide('sessions', { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } } as never)
  ctx.provide('workspaces', { list: { getSnapshot: () => ({ items: [] }) } } as never)
  ctx.provide('uiWorkspace', { openSession: vi.fn() } as never)
  ctx.provide('locale', new LocaleRuntime(ctx))
  class Resources extends Service { constructor() { super(ctx, 'resources') }; register = vi.fn(() => releaseResource) }
  new Resources()
  await ctx.plugin(SlotRegistry)
  ctx.slots.register({ name: 'root', children: { main: { kind: 'keyed', scope: 'root' }, 'sidebar.panellist': { kind: 'list', scope: 'root' }, 'settings.section': { kind: 'list', scope: 'root' } } } as never, () => null)
  return { ctx, owner, configure, withdrawn, releaseResource }
}

const flushFrames = async (): Promise<void> => { for (let index = 0; index < 40; index++) await Promise.resolve() }
const parked = (signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal.aborted) resolve()
  else signal.addEventListener('abort', () => { resolve() }, { once: true })
})

function isPetPageInjected(value: unknown): value is PetPageInjected {
  if (value === null || typeof value !== 'object') return false
  const hooks: unknown = Reflect.get(value, 'hooks')
  return typeof Reflect.get(value, 'selectPet') === 'function' && hooks !== null && typeof hooks === 'object'
}

it('maintains separate pet projections while the settings selection switches between them', async () => {
  const f = await fixture()
  const alpha = { ...petFixture(), profile: { ...petFixture().profile, name: '甲' } }
  const beta = { ...petFixture(), profile: { ...petFixture().profile, name: '乙' } }
  const pets = [{ petId: 'avenlo-pet', name: '甲', placement: alpha.placement }, { petId: 'beta', name: '乙', placement: beta.placement }]
  const watchPet = vi.fn((petId: string, signal: AbortSignal) => (async function* () {
    yield petId === 'beta' ? beta : alpha
    await parked(signal)
  })())
  Object.assign(f.owner, {
    watch: vi.fn((signal: AbortSignal) => (async function* () { yield alpha; await parked(signal) })()),
    watchPets: vi.fn((signal: AbortSignal) => (async function* () { yield { revision: 1, pets }; await parked(signal) })()),
    watchPet,
    rendererPetDetached: vi.fn(async () => ({ ok: true as const, value: alpha })),
  })
  let ownerToken: string | null = null
  const desktop = { currentOwner: () => ownerToken, claimOwner: vi.fn(async () => { ownerToken = 'owner-test'; return { ownerToken } }),
    open: vi.fn(), hide: vi.fn(async () => {}), present: vi.fn(), activate: vi.fn(), discard: vi.fn(),
    command: vi.fn(), notice: vi.fn(), subscribe: vi.fn(() => () => {}) }
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [{ package: '@deepseek-ai/dsh-avenlo-pet', descriptors: [] }], desktop as never) })
    await fiber; await flushFrames()
    const entry = f.ctx.slots.entriesOfSlot('settings.section').find(item => item.options.id === 'avenlo-pet')!
    const actions = Reflect.apply(entry.inject!, undefined, [])
    if (!isPetPageInjected(actions)) throw new Error('pet page actions are missing')
    expect(watchPet.mock.calls.filter(([id]) => id === 'avenlo-pet').length).toBeGreaterThanOrEqual(2)
    expect(watchPet.mock.calls.some(([id]) => id === 'beta')).toBe(true)
    expect(actions.hooks.selectedPet.getSnapshot()).toMatchObject({ petId: 'avenlo-pet', view: { profile: { name: '甲' } } })
    actions.selectPet('beta'); await flushFrames()
    expect(actions.hooks.selectedPet.getSnapshot()).toMatchObject({ petId: 'beta', view: { profile: { name: '乙' } } })
    expect(desktop.hide).not.toHaveBeenCalled()
    await fiber.dispose()
    expect(desktop.hide).toHaveBeenCalledWith('avenlo-pet', 2, 'owner-test')
    expect(desktop.hide).toHaveBeenCalledWith('beta', 2, 'owner-test')
  } finally { await f.ctx.fiber.dispose() }
})

it('pairs the pet settings section with its live view and withdraws registrations and Remote', async () => {
  const f = await fixture()
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [{ package: '@deepseek-ai/dsh-avenlo-pet', descriptors: [] }]) })
    await fiber
    expect(f.ctx.slots.entriesOfSlot('settings.section').some(entry => entry.options.id === 'avenlo-pet')).toBe(true)
    await fiber.dispose()
    expect(f.ctx.slots.entriesOfSlot('settings.section').some(entry => entry.options.id === 'avenlo-pet')).toBe(false)
    expect(f.withdrawn).toHaveBeenCalledOnce()
  } finally { await f.ctx.fiber.dispose() }
})

it('injects only owner callbacks and unwraps writes without selecting a private Session', async () => {
  const f = await fixture()
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [{ package: '@deepseek-ai/dsh-avenlo-pet', descriptors: [] }]) })
    await fiber
    const entry = f.ctx.slots.entriesOfSlot('settings.section').find(item => item.options.id === 'avenlo-pet')!
    const actions = Reflect.apply(entry.inject!, undefined, [])
    const configure = actions.configure as PetPageActions['configure']
    const signal = new AbortController().signal
    expect(await configure({ growth: { enabled: true } }, 3, signal)).toEqual(petFixture())
    expect(f.configure).toHaveBeenCalledWith({ growth: { enabled: true } }, 3, signal)
    expect(actions.desktopAvailable).toBe(false)
    expect(actions).not.toHaveProperty('sessionId')
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

interface Subscription<T> {
  signal: AbortSignal
  push(value: T): void
  end(): void
  holdAbort: boolean
  closed: boolean
}

function stream<T>(signal: AbortSignal, initial: T | undefined): { iterator: AsyncIterable<T>; subscription: Subscription<T> } {
  const queue: T[] = initial === undefined ? [] : [initial]
  let wake: (() => void) | undefined
  let ended = false
  const subscription: Subscription<T> = {
    signal, holdAbort: false, closed: false,
    push(value) { queue.push(value); wake?.() },
    end() { ended = true; wake?.() },
  }
  const onAbort = () => { wake?.() }
  signal.addEventListener('abort', onAbort)
  return {
    subscription,
    iterator: { async *[Symbol.asyncIterator]() {
      try {
        while (true) {
          if (ended || (signal.aborted && !subscription.holdAbort)) return
          const value = queue.shift()
          if (value !== undefined) { yield value; if (signal.aborted) return }
          else await new Promise<void>((resolve) => { wake = resolve })
        }
      } finally { subscription.closed = true; signal.removeEventListener('abort', onAbort) }
    } },
  }
}

async function flush() { for (let i = 0; i < 60; i++) await Promise.resolve() }
const emptyWatch = async function* (): AsyncIterable<never> { /* 模拟远端立即关闭。 */ }
const retryWindow = 250 + 500 + 1000

async function multiFixture() {
  const ctx = new Context(), withdrawn = vi.fn(), listeners = new Set<(event: PetDesktopEvent) => void>()
  class Remote extends Service { constructor() { super(ctx, 'remote') }; $mount = vi.fn(async () => withdrawn) }
  new Remote()
  ctx.provide('connection', { generation: { getSnapshot: () => undefined, subscribe: () => () => {} } } as never)
  const alpha = petFixture(), beta = petFixture()
  alpha.enabled = true; alpha.appearance = { id: 'fish', version: '1', revision: 1, actions: [] }
  beta.enabled = true; beta.profile.name = '小猫'; beta.appearance = { id: 'cat', version: '1', revision: 1, actions: [] }
  const views = new Map([['avenlo-pet', alpha], ['pet-cat', beta]])
  let collection: PetCollectionView = { revision: 1, pets: [
    { petId: 'avenlo-pet', name: '小鱼', placement: alpha.placement },
    { petId: 'pet-cat', name: '小猫', placement: beta.placement },
  ] }
  const collectionStreams: Subscription<PetCollectionView>[] = []
  const petStreams: { petId: string; subscription: Subscription<PetView> }[] = []
  const whisperStreams: { petId: string; subscription: Subscription<unknown> }[] = []
  const owner = {
    watch: vi.fn((signal: AbortSignal) => stream(signal, alpha).iterator),
    watchPets: vi.fn((signal: AbortSignal) => {
      const result = stream(signal, collection); collectionStreams.push(result.subscription); return result.iterator
    }),
    watchPet: vi.fn((petId: string, signal: AbortSignal) => {
      const result = stream(signal, views.get(petId)); petStreams.push({ petId, subscription: result.subscription }); return result.iterator
    }),
    watchWhisper: vi.fn((petId: string, signal: AbortSignal) => {
      const result = stream<unknown>(signal, null)
      whisperStreams.push({ petId, subscription: result.subscription })
      return result.iterator
    }),
    requestWhisper: vi.fn(async (
      _petId: string, _session: SessionId, requestId: string, _imageName: string | undefined, _signal: AbortSignal,
    ) => ({ ok: true as const, value: { queued: true as const, requestId } })),
    requestAutomaticWhisper: vi.fn(async (_petId: string, _session: SessionId, requestId: string, _signal: AbortSignal) =>
      ({ ok: true as const, value: { queued: true as const, requestId } })),
    cancelWhisper: vi.fn(async (_petId: string, _requestId: string, _signal: AbortSignal) => ({ ok: true as const, value: true })),
    queryBalance: vi.fn(async (_signal: AbortSignal) => ({ ok: true as const, value: {
      ok: true as const, provider: 'deepseek-account', wallets: [{ currency: 'CNY', recharge: '2.10', bonus: '0.25', total: '2.35' }],
    } })),
    configure: vi.fn(async () => ({ ok: true as const, value: alpha })),
    importAppearance: vi.fn(async () => ({ ok: true as const, value: alpha })),
    play: vi.fn(), stop: vi.fn(async () => ({ ok: true as const, value: null })),
    addPet: vi.fn(), removePet: vi.fn(),
    configurePet: vi.fn(async () => ({ ok: true as const, value: alpha })),
    importPetAppearance: vi.fn(async () => ({ ok: true as const, value: alpha })),
    catalogPet: vi.fn(async (_petId: string, id: string, version: string) => ({ ok: true as const, value: {
      id, version, revision: 1, actions: [], scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: {} },
    } })),
    assetPet: vi.fn(), confirmPetAppearance: vi.fn(async () => ({ ok: true as const, value: alpha })),
    rendererPetReady: vi.fn(async (_petId: string): Promise<{ ok: true; value: PetView }> => ({ ok: true, value: alpha })),
    rendererPetDetached: vi.fn(async (petId: string, generation: number) => {
      const current = views.get(petId)
      if (current === undefined) return { ok: true as const, value: null }
      const next = current.renderer.generation === generation
        ? { ...current, renderer: { generation: generation + 1, ready: false } }
        : current
      views.set(petId, next)
      return { ok: true as const, value: next }
    }),
    reportPet: vi.fn(async () => ({ ok: true as const, value: 'ok' as const })),
    playPet: vi.fn(), stopPet: vi.fn(async () => ({ ok: true as const, value: null })),
    sendInput: vi.fn(async (_session: SessionId, _text: string, requestId: string) => ({
      ok: true as const, value: { queued: true as const, requestId },
    })),
  }
  ctx.provide('remote:avenloPet', owner as never)
  const create = vi.fn(async () => SessionId('shared-session'))
  let activeSessions = ['shared-session']
  let customSessions: Record<string, unknown> | undefined
  const sessionListeners = new Set<() => void>()
  const sessionList = {
    getSnapshot: () => ({
      byId: customSessions ?? Object.fromEntries(activeSessions.map(id => [id, { id: SessionId(id), retainedBy: { mainView: 1 } }])),
    }),
    subscribe: (listener: () => void) => { sessionListeners.add(listener); return () => { sessionListeners.delete(listener) } },
  }
  ctx.provide('sessions', { create, list: sessionList } as never)
  const voiceListeners = new Set<(state: { phase: string }) => void>()
  let voiceState: { phase: string } = { phase: 'idle' }
  const setVoiceState = (next: { phase: string }) => {
    voiceState = next
    for (const listener of voiceListeners) listener(voiceState)
  }
  const voiceSession = {
    callOwner: 'chat' as 'chat' | 'skydive' | 'pet' | undefined,
    petCallId: undefined as string | undefined,
    get snapshot() { return voiceState },
    subscribe: vi.fn((listener: (state: { phase: string }) => void) => {
      voiceListeners.add(listener)
      listener(voiceState)
      return () => { voiceListeners.delete(listener) }
    }),
    start: vi.fn(async (intent?: { pet?: true; petId?: string }) => {
      voiceSession.callOwner = intent?.pet ? 'pet' : 'chat'
      voiceSession.petCallId = intent?.pet ? intent.petId : undefined
      setVoiceState({ phase: 'listening' })
    }),
    stop: vi.fn(async () => {
      voiceSession.callOwner = 'chat'
      voiceSession.petCallId = undefined
      setVoiceState({ phase: 'idle' })
    }),
    interrupt: vi.fn(),
    toggleMute: vi.fn(),
  }
  let fenceState: 'clear' | 'pending' | 'unknown' = 'clear'
  const stopFence = {
    get state() { return fenceState },
    stop: vi.fn(async (session: PetVoiceSession) => { await session.stop() }),
    retry: vi.fn(async () => {}),
  }
  const voice = { sessionOf: vi.fn(() => voiceSession), stopFence }
  ctx.provide('avenloVoice', voice as never)
  ctx.provide('workspaces', { list: { getSnapshot: () => ({ items: [] }) } } as never)
  const openSession = vi.fn()
  ctx.provide('uiWorkspace', { openSession } as never)
  ctx.provide('locale', new LocaleRuntime(ctx))
  class Resources extends Service { constructor() { super(ctx, 'resources') }; register = vi.fn(() => () => {}) }
  new Resources()
  await ctx.plugin(SlotRegistry)
  ctx.slots.register({ name: 'root', children: { main: { kind: 'keyed', scope: 'root' }, 'sidebar.panellist': { kind: 'list', scope: 'root' }, 'settings.section': { kind: 'list', scope: 'root' } } } as never, () => null)
  const failOpen = new Set<string>(), openPets = new Set<string>(), latestGeneration = new Map<string, number>()
  let nativeOwner: string | null = null, ownerNumber = 0
  const desktop: PetDesktopApi = {
    currentOwner: () => nativeOwner,
    claimOwner: vi.fn(async ({ expectedOwner }: { expectedOwner: string | null }) => {
      if (expectedOwner !== nativeOwner) throw new Error('pet owner claim conflict')
      nativeOwner = `owner-${++ownerNumber}`; openPets.clear(); latestGeneration.clear()
      return { ownerToken: nativeOwner }
    }),
    open: vi.fn<PetDesktopApi['open']>(async (request) => {
      if (nativeOwner !== null && Reflect.get(request, 'ownerToken') !== nativeOwner) throw new Error('pet stale owner claim')
      const petId = request.petId ?? 'avenlo-pet'
      if (failOpen.has(petId)) throw new Error('window failed')
      const latest = latestGeneration.get(petId) ?? 0
      if (request.generation < latest || (!openPets.has(petId) && request.generation === latest)) throw new Error('pet stale generation')
      latestGeneration.set(petId, request.generation); openPets.add(petId)
      return { generation: request.generation }
    }),
    hide: vi.fn(async (petId?: string, generation?: number, token?: string) => {
      const id = petId ?? 'avenlo-pet'
      if (nativeOwner !== null && (token !== nativeOwner || generation !== latestGeneration.get(id))) throw new Error('pet stale owner claim')
      openPets.delete(id)
    }),
    present: vi.fn(async (request) => { if (nativeOwner !== null && Reflect.get(request, 'ownerToken') !== nativeOwner) throw new Error('pet stale owner claim') }),
    activate: vi.fn(async (request) => { if (nativeOwner !== null && Reflect.get(request, 'ownerToken') !== nativeOwner) throw new Error('pet stale owner claim') }),
    discard: vi.fn(async (request) => { if (nativeOwner !== null && Reflect.get(request, 'ownerToken') !== nativeOwner) throw new Error('pet stale owner claim') }),
    command: vi.fn(async (request) => { if (nativeOwner !== null && Reflect.get(request, 'ownerToken') !== nativeOwner) throw new Error('pet stale owner claim') }),
    notice: vi.fn(async (request) => { if (nativeOwner !== null && Reflect.get(request, 'ownerToken') !== nativeOwner) throw new Error('pet stale owner claim') }),
    focusMainWindow: vi.fn(async () => {}),
    subscribe: vi.fn<PetDesktopApi['subscribe']>((listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }),
  }
  const actions = () => {
    const entry = ctx.slots.entriesOfSlot('settings.section').find(item => item.options.id === 'avenlo-pet')
    if (!entry?.inject) throw new Error('pet settings slot is missing')
    return entry.inject()
  }
  const selected = () => {
    const hooks = actions().hooks
    if (hooks === null || typeof hooks !== 'object') throw new Error('pet hooks are missing')
    const source: unknown = Reflect.get(hooks, 'selectedPet')
    if (source === null || typeof source !== 'object') throw new Error('selected pet source is missing')
    const get: unknown = Reflect.get(source, 'getSnapshot')
    if (typeof get !== 'function') throw new Error('selected pet snapshot is missing')
    const snapshot: unknown = Reflect.apply(get, source, [])
    return snapshot
  }
  const desktopError = () => {
    const hooks = actions().hooks
    if (hooks === null || typeof hooks !== 'object') throw new Error('pet hooks are missing')
    const source: unknown = Reflect.get(hooks, 'desktopError')
    if (source === null || typeof source !== 'object') throw new Error('desktop error source is missing')
    const get: unknown = Reflect.get(source, 'getSnapshot')
    if (typeof get !== 'function') throw new Error('desktop error snapshot is missing')
    const snapshot: unknown = Reflect.apply(get, source, [])
    return snapshot
  }
  const collectionStatus = () => {
    const hooks = actions().hooks
    if (hooks === null || typeof hooks !== 'object') throw new Error('pet hooks are missing')
    const source: unknown = Reflect.get(hooks, 'collectionStatus')
    if (source === null || typeof source !== 'object') throw new Error('collection status source is missing')
    const get: unknown = Reflect.get(source, 'getSnapshot')
    if (typeof get !== 'function') throw new Error('collection status snapshot is missing')
    const snapshot: unknown = Reflect.apply(get, source, [])
    return snapshot
  }
  const retryCollection = () => {
    const fn = actions().retryCollection
    if (typeof fn !== 'function') throw new Error('collection retry callback is missing')
    Reflect.apply(fn, undefined, [])
  }
  const select = (petId: string) => {
    const fn = actions().selectPet
    if (typeof fn !== 'function') throw new Error('pet selection callback is missing')
    Reflect.apply(fn, undefined, [petId])
  }
  return {
    ctx, owner, create, openSession, voice, voiceSession, stopFence, desktop, failOpen,
    alpha, beta, selected, desktopError, collectionStatus, retryCollection, select,
    petStreams, whisperStreams, collectionStreams, listeners,
    setActive: (ids: string[]) => { customSessions = undefined; activeSessions = ids; for (const listener of sessionListeners) listener() },
    setSessionRecords: (records: Record<string, unknown>) => {
      customSessions = records
      for (const listener of sessionListeners) listener()
    },
    currentOwner: () => nativeOwner,
    setFenceState: (value: 'clear' | 'pending' | 'unknown') => { fenceState = value },
    emit: (event: PetDesktopEvent, token = nativeOwner) => {
      for (const listener of [...listeners]) listener({ ...event, ...(token === null ? {} : { ownerToken: token }) })
    },
    setCollection: (next: PetCollectionView) => {
      for (const petId of views.keys()) if (!next.pets.some(pet => pet.petId === petId)) views.delete(petId)
      collection = next; for (const item of collectionStreams) item.push(next)
    },
  }
}

it('shows the account total and bonus when the pet requests balance', async () => {
  const f = await multiFixture()
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    f.emit({ type: 'balance-request', petId: 'avenlo-pet', generation: 2 })
    await flush()
    expect(f.owner.queryBalance).toHaveBeenCalledOnce()
    const notices = vi.mocked(f.desktop.notice).mock.calls.map(([notice]) => notice)
    expect(notices.some(notice => notice.petId === 'avenlo-pet' && notice.text.includes('2.35'))).toBe(true)
    expect(notices.some(notice => notice.text.includes('赠金 0.25'))).toBe(true)
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('does not show a different provider wallet as the current model balance', async () => {
  const f = await multiFixture()
  try {
    f.owner.queryBalance.mockResolvedValueOnce({ ok: true, value: {
      ok: false, provider: 'openai', reason: 'unsupported',
    } } as never)
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    f.emit({ type: 'balance-request', petId: 'avenlo-pet', generation: 2 })
    await flush()
    expect(vi.mocked(f.desktop.notice).mock.calls.some(([notice]) => notice.text.includes('openai 暂不支持余额查询'))).toBe(true)
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('labels provider usage windows as usage instead of a money balance', async () => {
  const f = await multiFixture()
  try {
    f.owner.queryBalance.mockResolvedValueOnce({ ok: true, value: {
      ok: true, provider: 'opencode-go', windows: { rolling: { percent: 10 }, monthly: { percent: 30 } },
    } } as never)
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    f.emit({ type: 'balance-request', petId: 'avenlo-pet', generation: 2 })
    await flush()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
      text: '用量：5小时 10% / 本月 30%',
    }))
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

async function activateWhisperPets(f: Awaited<ReturnType<typeof multiFixture>>): Promise<void> {
  for (const petId of ['avenlo-pet', 'pet-cat']) f.emit({ type: 'ready', petId, generation: 2 })
  await flush()
  for (const petId of ['avenlo-pet', 'pet-cat']) f.emit({ type: 'prepared', petId, generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true })
  await flush()
  for (const petId of ['avenlo-pet', 'pet-cat']) f.emit({ type: 'activated', petId, generation: 2, requestId: 'resume:1', appearanceRevision: 1 })
  await flush()
  for (const petId of ['avenlo-pet', 'pet-cat']) f.emit({ type: 'sleep-state', petId, generation: 2, sleeping: false })
  for (const petId of ['avenlo-pet', 'pet-cat']) f.emit({ type: 'visibility-state', petId, generation: 2, visible: true })
  await flush()
}

it.each([
  { scenario: 'first Companion expression arrives late', showsGreeting: true, speaksGreeting: true },
  { scenario: 'voice broadcast is turned off while waiting', showsGreeting: true, speaksGreeting: false },
  { scenario: 'startup greeting is turned off while waiting', showsGreeting: false, speaksGreeting: false },
  { scenario: 'first Companion expression is explicitly silent', showsGreeting: false, speaksGreeting: false },
  { scenario: 'a live call starts and ends while waiting', showsGreeting: false, speaksGreeting: false },
  { scenario: 'the user presses stop before the ready reply', showsGreeting: false, speaksGreeting: false },
  { scenario: 'the pet changes appearance while waiting', showsGreeting: false, speaksGreeting: false },
  { scenario: 'the pet is hidden while waiting', showsGreeting: false, speaksGreeting: false },
  { scenario: 'the pet closes while waiting', showsGreeting: false, speaksGreeting: false },
  { scenario: 'the first usable expression arrives after the Host offer expires', showsGreeting: true, speaksGreeting: true },
  { scenario: 'the first usable expression arrives well after startup', showsGreeting: false, speaksGreeting: false },
  { scenario: 'an expired Host offer arrives after expression is ready', showsGreeting: false, speaksGreeting: false },
  { scenario: 'the connection resets before the pet activates', showsGreeting: true, speaksGreeting: true },
  { scenario: 'the connection resets with a known silent posture', showsGreeting: false, speaksGreeting: false },
  { scenario: 'the initial Companion subscription is withdrawn and remounted', showsGreeting: true, speaksGreeting: true },
  { scenario: 'Companion subscription fails once without connection reset', showsGreeting: true, speaksGreeting: true },
  { scenario: 'the startup synthesis request is rejected', showsGreeting: true, speaksGreeting: true },
  { scenario: 'the startup playback rejects malformed audio', showsGreeting: true, speaksGreeting: true },
  ...['the user cancels startup speech during synthesis', 'the user hides during synthesis', 'the user acts during synthesis', 'expression turns silent during synthesis'].map(scenario => ({ scenario, showsGreeting: true, speaksGreeting: true })),
])('applies startup greeting delivery when $scenario', async ({ scenario, showsGreeting, speaksGreeting }) => {
  const f = await multiFixture()
  const greeting = '你好，今天也一起忙吧。'
  f.alpha.profile.voiceBroadcast = true
  const synthesizeSpeech = vi.fn(async (_text: string, signal: AbortSignal) => {
    if (scenario === 'the startup synthesis request is rejected') throw new Error('private provider details')
    if (scenario.endsWith('during synthesis')) {
      await new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => { reject(new Error('private cancellation details')) }, { once: true })
      })
    }
    return { ok: true as const, value: '' }
  })
  Object.assign(f.owner, { synthesizeSpeech })
  const voiceActivity = { idle: true, muted: false, stopState: 'clear' }
  let onVoiceActivity: (() => void) | undefined
  Object.assign(f.voice, { activity: voiceActivity, subscribeActivity(listener: () => void) {
    onVoiceActivity = listener
    return () => { onVoiceActivity = undefined }
  } })
  let expression: Subscription<{ silent: boolean }> | undefined
  let expressionOpens = 0
  const companion = { watchExpression(signal: AbortSignal) {
    if (scenario === 'Companion subscription fails once without connection reset' && expressionOpens++ === 0) throw new Error('temporary expression interruption')
    const pending = stream<{ silent: boolean }>(signal, undefined)
    expression = pending.subscription
    return pending.iterator
  } }
  const withdrawCompanion = f.ctx.provide('remote:avenloCompanion', companion as never)
  const expiresAt = Date.now() + 10_000
  const expiredButInitializing = scenario === 'the first usable expression arrives after the Host offer expires'
  const pastStartup = scenario === 'the first usable expression arrives well after startup'
  const target = { petId: 'avenlo-pet', generation: 2 }
  f.owner.rendererPetReady
    .mockImplementationOnce(async () => {
      if (scenario === 'the user presses stop before the ready reply') f.emit({ ...target, type: 'stop-request' })
      return { ok: true, value: { ...f.alpha, startupGreeting: {
        greetingId: 'startup-greeting', generation: 2, text: greeting, expiresAt,
      } } }
    })
    .mockResolvedValue({ ok: true, value: { ...f.beta, startupGreeting: null } })
  const push = (frame: PetView) => {
    for (const { petId, subscription } of f.petStreams) if (petId === target.petId) subscription.push(frame)
  }
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  let restoreTime: (() => void) | undefined
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    if (scenario === 'Companion subscription fails once without connection reset') {
      await new Promise(resolve => setTimeout(resolve, 260)); await flush()
      expect(expressionOpens).toBe(2)
    }
    const knownSilent = scenario === 'the connection resets with a known silent posture'
    if (knownSilent || scenario === 'the connection resets before the pet activates') {
      const before = expression
      if (before === undefined) throw new Error('Companion expression watch did not open')
      before.push({ silent: knownSilent }); await flush()
      f.ctx.emit('connection/reset'); await flush()
      expect(before.signal.aborted).toBe(true)
      expect(expression).not.toBe(before)
    } else if (scenario === 'an expired Host offer arrives after expression is ready') {
      if (expression === undefined) throw new Error('Companion expression watch did not open')
      expression.push({ silent: false }); await flush()
      const now = vi.spyOn(Date, 'now').mockReturnValue(expiresAt)
      restoreTime = () => { now.mockRestore() }
    }
    await activateWhisperPets(f)
    expect(f.owner.rendererPetReady).toHaveBeenCalledWith('avenlo-pet', null, 2, expect.any(AbortSignal))
    expect(synthesizeSpeech).not.toHaveBeenCalled()
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ text: greeting }))
    if (expression === undefined) throw new Error('Companion expression watch did not open')
    if (scenario === 'voice broadcast is turned off while waiting') {
      push({ ...f.alpha, profile: { ...f.alpha.profile, voiceBroadcast: false } })
    } else if (scenario === 'startup greeting is turned off while waiting') {
      push({ ...f.alpha, profile: { ...f.alpha.profile, startupGreeting: { enabled: false } } }); await flush()
      push(f.alpha)
    } else if (scenario === 'first Companion expression is explicitly silent') {
      expression.push({ silent: true })
    } else if (scenario === 'a live call starts and ends while waiting') {
      if (onVoiceActivity === undefined) throw new Error('Voice activity watch did not open')
      voiceActivity.idle = false; onVoiceActivity()
      voiceActivity.idle = true; onVoiceActivity()
    } else if (scenario === 'the pet changes appearance while waiting') {
      push({ ...f.alpha, appearance: { id: 'other', version: '1', revision: 2, actions: [] } })
    } else if (scenario === 'the pet is hidden while waiting') {
      f.emit({ ...target, type: 'visibility-state', visible: false })
    } else if (scenario === 'the pet closes while waiting') {
      f.emit({ ...target, type: 'closed' })
    } else if (scenario === 'the initial Companion subscription is withdrawn and remounted') {
      const before = expression
      withdrawCompanion(); await flush()
      expect(before.signal.aborted).toBe(true)
      f.ctx.provide('remote:avenloCompanion', companion as never); await flush()
      expect(expression).not.toBe(before)
    } else if (expiredButInitializing || pastStartup) {
      const now = vi.spyOn(Date, 'now').mockReturnValue(expiresAt + (pastStartup ? 60_000 : 2_000))
      restoreTime = () => { now.mockRestore() }
      push(f.alpha)
    }
    await flush()
    expect(synthesizeSpeech).not.toHaveBeenCalled()
    expression.push({ silent: false }); await flush()
    expression.push({ silent: false }); await flush()
    if (expiredButInitializing) {
      expect(synthesizeSpeech).toHaveBeenCalledExactlyOnceWith(greeting, expect.any(AbortSignal))
      const localGreeting = synthesizeSpeech.mock.calls[0]?.[0]
      expect(localGreeting).toBe(greeting)
      expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ ...target, text: localGreeting }))
    } else if (speaksGreeting) expect(synthesizeSpeech).toHaveBeenCalledExactlyOnceWith(greeting, expect.any(AbortSignal))
    else expect(synthesizeSpeech).not.toHaveBeenCalled()
    const greetingNotices = vi.mocked(f.desktop.notice).mock.calls.map(([notice]) => notice).filter(notice => notice.text === greeting)
    const expectedNotices = showsGreeting ? [expect.objectContaining({ ...target, text: greeting })] : []
    expect(greetingNotices).toEqual(expectedNotices)
    if (scenario === 'the user cancels startup speech during synthesis') {
      f.emit({ ...target, type: 'stop-request' }); await flush()
      expect(synthesizeSpeech.mock.calls[0]?.[1].aborted).toBe(true)
    }
    if (scenario === 'the user hides during synthesis') f.emit({ ...target, type: 'hide-request' })
    if (scenario === 'the user acts during synthesis') f.emit({ ...target, type: 'action-request', name: '招手' })
    if (scenario === 'expression turns silent during synthesis') expression.push({ silent: true })
    await flush()
    if (scenario.endsWith('during synthesis')) expect(synthesizeSpeech.mock.calls[0]?.[1].aborted).toBe(true)
    const entry = f.ctx.slots.entriesOfSlot('settings.section')[0]
    const injected: unknown = entry?.inject?.()
    if (!isPetPageInjected(injected)) throw new Error('missing pet settings injection')
    const status = injected.hooks.startupGreetingStatus.getSnapshot()[target.petId]
    if (scenario === 'the user presses stop before the ready reply' || scenario === 'the pet is hidden while waiting') expect(status).toBe('skipped')
    if (scenario === 'the startup synthesis request is rejected') expect(status).toBe('synthesisFailed')
    if (scenario === 'the startup playback rejects malformed audio') expect(status).toBe('playbackFailed')
    if (scenario.endsWith('during synthesis')) expect(status).toBe('cancelled')
    const speechFailures = report.mock.calls.filter(([message]: unknown[]) => typeof message === 'string'
      && message.startsWith('[avenlo-pet] startup speech'))
    if (scenario === 'the startup synthesis request is rejected') {
      expect(speechFailures).toEqual([['[avenlo-pet] startup speech synthesis failed']])
    }
    if (scenario === 'the startup playback rejects malformed audio') {
      expect(speechFailures).toEqual([['[avenlo-pet] startup speech playback failed']])
    }
    if (scenario === 'the user cancels startup speech during synthesis') expect(speechFailures).toEqual([])
  } finally {
    report.mockRestore()
    restoreTime?.()
    await f.ctx.fiber.dispose()
  }
})

it('schedules automatic whispers only for an awake enabled pet with a current session', async () => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0)
  const f = await multiFixture()
  f.alpha.renderer.ready = true; f.beta.renderer.ready = true
  f.alpha.profile.automaticWhisper = { enabled: true, minMinutes: 2, maxMinutes: 3 }
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush(); await activateWhisperPets(f)
    await vi.advanceTimersByTimeAsync(120_000); await flush()
    expect(f.owner.requestAutomaticWhisper).toHaveBeenCalledTimes(1)
    expect(f.owner.requestAutomaticWhisper).toHaveBeenCalledWith('avenlo-pet', SessionId('shared-session'), expect.any(String), expect.any(AbortSignal))
    const requestId = f.owner.requestAutomaticWhisper.mock.calls[0]![2]
    const alpha = f.whisperStreams.find(stream => stream.petId === 'avenlo-pet')?.subscription
    if (alpha === undefined) throw new Error('automatic whisper stream is missing')
    const expiresAt = Date.now() + 5000
    alpha.push({ petId: 'avenlo-pet', sessionId: 'shared-session', requestId, generation: 2, text: '自动碎碎念', expiresAt })
    await flush()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ petId: 'avenlo-pet', text: '自动碎碎念',
      whisper: { state: 'result', requestId, expiresAt, automatic: true } }))
    f.emit({ type: 'sleep-state', petId: 'avenlo-pet', generation: 2, sleeping: true }); await flush()
    await vi.advanceTimersByTimeAsync(120_000); await flush()
    expect(f.owner.requestAutomaticWhisper).toHaveBeenCalledTimes(1)
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose(); vi.restoreAllMocks(); vi.useRealTimers() }
})

it('routes each whisper to its requested pet and suppresses duplicates, stale identities and sleep', async () => {
  const f = await multiFixture()
  f.alpha.renderer.ready = true; f.beta.renderer.ready = true
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush(); await activateWhisperPets(f)
    const send = (event: PetDesktopEvent) => { f.emit(event) }
    send({ type: 'whisper-request', petId: 'avenlo-pet', generation: 2, requestId: 'a' })
    send({ type: 'whisper-request', petId: 'avenlo-pet', generation: 2, requestId: 'a' })
    send({ type: 'whisper-request', petId: 'avenlo-pet', generation: 2, requestId: 'a-again' })
    send({ type: 'whisper-request', petId: 'pet-cat', generation: 2, requestId: 'b', imageName: '可爱' })
    await flush()
    expect(f.create).not.toHaveBeenCalled()
    expect(f.owner.requestWhisper).toHaveBeenCalledTimes(2)
    expect(f.owner.requestWhisper).toHaveBeenCalledWith('avenlo-pet', SessionId('shared-session'), 'a', undefined, expect.any(AbortSignal))
    expect(f.owner.requestWhisper).toHaveBeenCalledWith('pet-cat', SessionId('shared-session'), 'b', '可爱', expect.any(AbortSignal))

    const alpha = f.whisperStreams.find(stream => stream.petId === 'avenlo-pet')?.subscription
    const beta = f.whisperStreams.find(stream => stream.petId === 'pet-cat')?.subscription
    if (alpha === undefined || beta === undefined) throw new Error('pet whisper stream is missing')
    const expiresAt = Date.now() + 5000
    const result = { petId: 'avenlo-pet', sessionId: 'shared-session', requestId: 'a', messageId: 'm1', turn: 1,
      generation: 2, text: '<b>普通文字</b>', expiresAt }
    alpha.push({ ...result, petId: 'pet-cat' })
    alpha.push({ ...result, sessionId: 'other-session' })
    alpha.push({ ...result, requestId: 'a-again' })
    alpha.push({ ...result, generation: 1 })
    alpha.push({ ...result, expiresAt: Date.now() - 1 })
    await flush()
    const results = () => vi.mocked(f.desktop.notice).mock.calls.map(([request]) => request)
      .filter(request => request.whisper?.state === 'result')
    expect(results()).toHaveLength(0)
    alpha.push(result); await flush()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ petId: 'avenlo-pet', generation: 2,
      ownerToken: f.currentOwner(), text: '<b>普通文字</b>', whisper: { state: 'result', requestId: 'a', expiresAt } }))
    alpha.push(result); await flush()
    expect(results()).toHaveLength(1)

    send({ type: 'hide-request', petId: 'avenlo-pet', generation: 2 }); await flush()
    expect(f.owner.cancelWhisper).toHaveBeenCalledWith('avenlo-pet', 'a', expect.any(AbortSignal))
    send({ type: 'sleep-state', petId: 'pet-cat', generation: 2, sleeping: true }); await flush()
    expect(f.owner.cancelWhisper).toHaveBeenCalledWith('pet-cat', 'b', expect.any(AbortSignal))
    beta.push({ ...result, petId: 'pet-cat', requestId: 'b', text: '不应显示' }); await flush()
    send({ type: 'sleep-state', petId: 'pet-cat', generation: 2, sleeping: false })
    beta.push({ ...result, petId: 'pet-cat', requestId: 'b', text: '醒后也不显示' }); await flush()
    expect(results()).toHaveLength(1)
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('cancels the exact whisper even when its Host enqueue settles after the pet sleeps', async () => {
  const f = await multiFixture()
  f.alpha.renderer.ready = true; f.beta.renderer.ready = true
  let releaseRequest!: () => void
  const gate = new Promise<void>((resolve) => { releaseRequest = resolve })
  const registered = new Set<string>()
  f.owner.requestWhisper.mockImplementationOnce(async (_petId, _session, requestId) => {
    await gate; registered.add(requestId)
    return { ok: true, value: { queued: true, requestId } }
  })
  f.owner.cancelWhisper.mockImplementation(async (_petId, requestId) => ({ ok: true, value: registered.delete(requestId) }))
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush(); await activateWhisperPets(f)
    f.emit({ type: 'whisper-request', petId: 'avenlo-pet', generation: 2, requestId: 'late' })
    await flush()
    expect(f.owner.requestWhisper).toHaveBeenCalledOnce()
    f.emit({ type: 'sleep-state', petId: 'avenlo-pet', generation: 2, sleeping: true })
    releaseRequest(); await flush()
    expect(f.owner.cancelWhisper).toHaveBeenCalledWith('avenlo-pet', 'late', expect.any(AbortSignal))
    expect(registered.has('late')).toBe(false)
    await fiber.dispose()
  } finally { releaseRequest(); await f.ctx.fiber.dispose() }
})

it('reports a whisper enqueue failure to its pet and permits a new request', async () => {
  const f = await multiFixture()
  f.alpha.renderer.ready = true; f.beta.renderer.ready = true
  f.owner.requestWhisper.mockRejectedValueOnce(new Error('session unavailable'))
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush(); await activateWhisperPets(f)
    f.emit({ type: 'whisper-request', petId: 'avenlo-pet', generation: 2, requestId: 'failed' })
    await flush()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ petId: 'avenlo-pet',
      whisper: { state: 'failed', requestId: 'failed' } }))
    f.emit({ type: 'whisper-request', petId: 'avenlo-pet', generation: 2, requestId: 'retry' })
    await flush()
    expect(f.owner.requestWhisper).toHaveBeenCalledTimes(2)
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('cancels the exact Host whisper when its enqueue response is lost', async () => {
  const f = await multiFixture()
  f.alpha.renderer.ready = true; f.beta.renderer.ready = true
  const registered = new Set<string>()
  f.owner.requestWhisper.mockImplementationOnce(async (_petId, _session, requestId) => {
    registered.add(requestId)
    throw new Error('enqueue response lost')
  })
  f.owner.cancelWhisper.mockImplementation(async (_petId, requestId) => ({ ok: true, value: registered.delete(requestId) }))
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush(); await activateWhisperPets(f)
    f.emit({ type: 'whisper-request', petId: 'avenlo-pet', generation: 2, requestId: 'lost-response' })
    await flush()
    expect(f.owner.requestWhisper).toHaveBeenCalledOnce()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ petId: 'avenlo-pet',
      whisper: { state: 'failed', requestId: 'lost-response' } }))
    expect(f.owner.cancelWhisper).toHaveBeenCalledWith('avenlo-pet', 'lost-response', expect.any(AbortSignal))
    expect(registered.has('lost-response')).toBe(false)
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('holds a whisper result until enqueue acknowledgement and suppresses it if the response fails', async () => {
  const f = await multiFixture()
  f.alpha.renderer.ready = true; f.beta.renderer.ready = true
  let failRequest: ((error: Error) => void) | undefined
  f.owner.requestWhisper.mockImplementationOnce(
    () => new Promise<{ ok: true; value: { queued: true; requestId: string } }>((_resolve, reject) => { failRequest = reject }),
  )
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush(); await activateWhisperPets(f)
    f.emit({ type: 'whisper-request', petId: 'avenlo-pet', generation: 2, requestId: 'pending-response' }); await flush()
    const alpha = f.whisperStreams.find(stream => stream.petId === 'avenlo-pet')?.subscription
    if (alpha === undefined || failRequest === undefined) throw new Error('whisper request is missing')
    alpha.push({ petId: 'avenlo-pet', sessionId: 'shared-session', requestId: 'pending-response', messageId: 'm1', turn: 1,
      generation: 2, text: '尚未确认的结果', expiresAt: Date.now() + 5000 }); await flush()
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ text: '尚未确认的结果' }))
    failRequest(new Error('response lost')); await flush()
    expect(f.owner.cancelWhisper).toHaveBeenCalledWith('avenlo-pet', 'pending-response', expect.any(AbortSignal))
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ text: '尚未确认的结果' }))
    await fiber.dispose()
  } finally { failRequest?.(new Error('test cleanup')); await f.ctx.fiber.dispose() }
})

it('cancels a replaced generation without interrupting another pet whisper', async () => {
  const f = await multiFixture()
  f.alpha.renderer.ready = true; f.beta.renderer.ready = true
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush(); await activateWhisperPets(f)
    f.emit({ type: 'whisper-request', petId: 'avenlo-pet', generation: 2, requestId: 'a' })
    f.emit({ type: 'whisper-request', petId: 'pet-cat', generation: 2, requestId: 'b' })
    await flush()
    for (const stream of f.petStreams.filter(entry => entry.petId === 'avenlo-pet' && !entry.subscription.signal.aborted)) {
      stream.subscription.push({ ...f.alpha, renderer: { generation: 3, ready: false } })
    }
    await flush()
    expect(f.owner.cancelWhisper).toHaveBeenCalledWith('avenlo-pet', 'a', expect.any(AbortSignal))
    const alpha = f.whisperStreams.find(stream => stream.petId === 'avenlo-pet')?.subscription
    const beta = f.whisperStreams.find(stream => stream.petId === 'pet-cat')?.subscription
    if (alpha === undefined || beta === undefined) throw new Error('pet whisper stream is missing')
    const result = { sessionId: 'shared-session', messageId: 'm1', turn: 1, generation: 2, expiresAt: Date.now() + 5000 }
    alpha.push({ ...result, petId: 'avenlo-pet', requestId: 'a', text: '旧窗口' })
    beta.push({ ...result, petId: 'pet-cat', requestId: 'b', text: '另一只仍可说话' })
    await flush()
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ text: '旧窗口' }))
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ petId: 'pet-cat', text: '另一只仍可说话' }))
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('keeps independent native pet bridges while settings selection changes and members are removed', async () => {
  const f = await multiFixture()
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    expect(f.owner.watchPets).toHaveBeenCalledOnce()
    expect(f.desktop.open).toHaveBeenCalledWith(expect.objectContaining({ petId: 'avenlo-pet', generation: 2 }))
    expect(f.desktop.open).toHaveBeenCalledWith(expect.objectContaining({ petId: 'pet-cat', generation: 2 }))
    f.select('pet-cat'); await flush()
    expect(f.selected()).toEqual({ petId: 'pet-cat', view: f.beta })
    expect(vi.mocked(f.desktop.hide).mock.calls.some(([id]) => id === 'avenlo-pet')).toBe(false)
    f.setCollection({ revision: 2, pets: [{ petId: 'pet-cat', name: '小猫', placement: f.beta.placement }] }); await flush()
    expect(f.desktop.hide).toHaveBeenCalledWith('avenlo-pet', 2, expect.any(String))
    expect(vi.mocked(f.desktop.hide).mock.calls.some(([id]) => id === 'pet-cat')).toBe(false)
    await fiber.dispose(); await flush()
    expect(f.desktop.hide).toHaveBeenCalledWith('pet-cat', 2, expect.any(String))
    expect(f.petStreams.every(item => item.subscription.signal.aborted)).toBe(true)
    expect(f.collectionStreams.every(item => item.signal.aborted)).toBe(true)
    expect(f.listeners.size).toBe(0)
  } finally { await f.ctx.fiber.dispose() }
})

it('does not let a late frame from the prior settings selection overwrite the new pet', async () => {
  const f = await multiFixture()
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    expect(f.selected()).toEqual({ petId: 'avenlo-pet', view: f.alpha })
    const old = f.petStreams.filter(item => item.petId === 'avenlo-pet')
    for (const item of old) item.subscription.holdAbort = true
    f.select('pet-cat')
    expect(f.selected()).toBeUndefined()
    await flush()
    expect(f.selected()).toEqual({ petId: 'pet-cat', view: f.beta })
    const cancelled = old.filter(item => item.subscription.signal.aborted)
    expect(cancelled).toHaveLength(1)
    for (const item of cancelled) item.subscription.push({ ...f.alpha, revision: 999 })
    await flush()
    expect(f.selected()).toEqual({ petId: 'pet-cat', view: f.beta })
    for (const item of old) item.subscription.holdAbort = false
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('clears a closed selected-pet stream and lets the user resubscribe to the same pet', async () => {
  vi.useFakeTimers()
  const f = await multiFixture()
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    const before = new Set(f.petStreams.map(item => item.subscription))
    f.select('pet-cat'); await flush()
    const selectedStream = f.petStreams.find(item => item.petId === 'pet-cat' && !before.has(item.subscription))
    if (selectedStream === undefined) throw new Error('selected pet stream is missing')
    const watchPet = f.owner.watchPet.getMockImplementation()!
    f.owner.watchPet.mockImplementation(emptyWatch)
    selectedStream.subscription.end(); await flush()
    await vi.advanceTimersByTimeAsync(retryWindow)
    expect(f.selected()).toBeUndefined()
    const callsBeforeRetry = f.owner.watchPet.mock.calls.length
    f.owner.watchPet.mockImplementation(watchPet)
    f.select('pet-cat'); await flush()
    expect(f.owner.watchPet.mock.calls.length).toBe(callsBeforeRetry + 1)
    expect(f.selected()).toEqual({ petId: 'pet-cat', view: f.beta })
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose(); vi.useRealTimers() }
})

it('reconnects collection and pet streams in place, then stops retrying after unload', async () => {
  vi.useFakeTimers()
  const f = await multiFixture()
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    const ownerToken = f.currentOwner()
    const before = f.owner.watchPet.mock.calls.length
    const petStreams = f.petStreams.filter(stream => stream.petId === 'avenlo-pet')
    f.collectionStreams[0]!.end()
    for (const stream of petStreams) stream.subscription.end()
    await flush(); await vi.advanceTimersByTimeAsync(249)
    expect(f.owner.watchPets).toHaveBeenCalledOnce()
    expect(f.owner.watchPet).toHaveBeenCalledTimes(before)
    expect(f.collectionStatus()).toBe('ready')
    expect(f.selected()).toEqual({ petId: 'avenlo-pet', view: f.alpha })
    expect(f.desktop.hide).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1); await flush()
    expect(f.owner.watchPets).toHaveBeenCalledTimes(2)
    expect(f.owner.watchPet).toHaveBeenCalledTimes(before + petStreams.length)
    expect(f.currentOwner()).toBe(ownerToken)
    expect(f.desktop.claimOwner).toHaveBeenCalledOnce()
    expect(f.desktop.open).toHaveBeenCalledTimes(2)
    f.collectionStreams[1]!.end(); await flush()
    await fiber.dispose()
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.owner.watchPets).toHaveBeenCalledTimes(2)
  } finally { await f.ctx.fiber.dispose(); vi.useRealTimers() }
})

it('reconnects the whisper stream and drops a result from an interrupted request', async () => {
  vi.useFakeTimers()
  const f = await multiFixture()
  f.alpha.renderer.ready = true; f.beta.renderer.ready = true
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush(); await activateWhisperPets(f)
    const request = (requestId: string) =>{  f.emit({ type: 'whisper-request', petId: 'avenlo-pet', generation: 2, requestId }) }
    request('old-whisper'); await flush()
    f.whisperStreams.find(stream => stream.petId === 'avenlo-pet')!.subscription.end()
    await flush(); await vi.advanceTimersByTimeAsync(250); await flush()
    const alpha = f.whisperStreams.filter(stream => stream.petId === 'avenlo-pet')
    expect(alpha).toHaveLength(2)
    request('new-whisper'); await flush()
    const result = { petId: 'avenlo-pet', sessionId: 'shared-session', generation: 2, expiresAt: Date.now() + 5000 }
    alpha[1]!.subscription.push({ ...result, requestId: 'old-whisper', text: '过期碎碎念' })
    alpha[1]!.subscription.push({ ...result, requestId: 'new-whisper', text: '恢复后的碎碎念' })
    await flush()
    expect(f.owner.cancelWhisper).toHaveBeenCalledWith('avenlo-pet', 'old-whisper', expect.any(AbortSignal))
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ text: '过期碎碎念' }))
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ text: '恢复后的碎碎念' }))
    expect(f.desktopError()).toBe(false)
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose(); vi.useRealTimers() }
})

it('reports collection termination categories without exposing error details', async () => {
  vi.useFakeTimers()
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const f = await multiFixture()
  const watchPets = f.owner.watchPets.getMockImplementation()!
  try {
    f.owner.watchPets.mockImplementation(async function* () { yield* [] as never[]; throw new Error('secret path token') })
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    await vi.advanceTimersByTimeAsync(retryWindow)
    expect(log).toHaveBeenCalledWith('[avenlo-pet] collection stream error')
    expect(f.collectionStatus()).toBe('failed')
    f.owner.watchPets.mockImplementation(watchPets)
    vi.mocked(f.desktop.claimOwner!).mockRejectedValueOnce(new Error('secret path token'))
    f.retryCollection(); await flush()
    expect(log).toHaveBeenCalledWith('[avenlo-pet] collection claim error')
    f.retryCollection(); await flush()
    f.owner.watchPets.mockImplementation(emptyWatch)
    f.collectionStreams.at(-1)?.end(); await flush()
    await vi.advanceTimersByTimeAsync(retryWindow)
    expect(log).toHaveBeenCalledWith('[avenlo-pet] collection stream ended')
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret')
    f.owner.watchPets.mockImplementation(watchPets)
    f.retryCollection(); await flush()
    await fiber.dispose(); await flush()
    expect(log).toHaveBeenCalledWith('[avenlo-pet] collection aborted')
  } finally { log.mockRestore(); await f.ctx.fiber.dispose(); vi.useRealTimers() }
})

it('retires all windows after exhausting the collection retries and restores them on manual retry', async () => {
  vi.useFakeTimers()
  const f = await multiFixture()
  const watchPets = f.owner.watchPets.getMockImplementation()!
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    f.select('pet-cat'); await flush()
    expect(f.collectionStatus()).toBe('ready')
    const collectionStream = f.collectionStreams[0]
    if (collectionStream === undefined) throw new Error('collection stream is missing')
    f.owner.watchPets.mockImplementation(async function* (signal) {
      const next = watchPets(signal)[Symbol.asyncIterator]()
      try { const frame = await next.next(); if (!frame.done) yield frame.value }
      finally { await next.return?.() }
    })
    collectionStream.end(); await flush()
    await vi.advanceTimersByTimeAsync(retryWindow)
    expect(f.collectionStatus()).toBe('failed')
    expect(f.selected()).toBeUndefined()
    expect(f.desktop.hide).toHaveBeenCalledWith('avenlo-pet', 2, expect.any(String))
    expect(f.desktop.hide).toHaveBeenCalledWith('pet-cat', 2, expect.any(String))
    expect(f.owner.watchPets).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.owner.watchPets).toHaveBeenCalledTimes(4)
    f.owner.watchPets.mockImplementation(watchPets)
    f.retryCollection(); await flush()
    expect(f.owner.watchPets).toHaveBeenCalledTimes(5)
    expect(f.collectionStatus()).toBe('ready')
    expect(f.selected()).toMatchObject({ petId: 'pet-cat', view: { renderer: { generation: 3, ready: false } } })
    expect(vi.mocked(f.desktop.open).mock.calls.filter(([request]) => request.petId === 'avenlo-pet')).toHaveLength(2)
    expect(vi.mocked(f.desktop.open).mock.calls.filter(([request]) => request.petId === 'pet-cat')).toHaveLength(2)
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose(); vi.useRealTimers() }
})

it('recovers a retired window after the Gateway re-establishes its connection', async () => {
  vi.useFakeTimers()
  const f = await multiFixture()
  const watchPets = f.owner.watchPets.getMockImplementation()!
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    const previous = f.currentOwner()
    vi.mocked(f.desktop.hide).mockRejectedValueOnce(new Error('window closing'))
    f.owner.watchPets.mockImplementation(emptyWatch)
    f.collectionStreams[0]?.end()
    await vi.advanceTimersByTimeAsync(retryWindow + 1)
    expect(f.collectionStatus()).toBe('failed')
    f.owner.watchPets.mockImplementation(watchPets)
    f.ctx.emit('connection/reset')
    await flush()
    expect(f.collectionStatus()).toBe('ready')
    expect(f.currentOwner()).not.toBe(previous)
    expect(f.desktop.open).toHaveBeenCalledWith(expect.objectContaining({ petId: 'avenlo-pet', generation: 3, ownerToken: f.currentOwner() }))
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose(); vi.useRealTimers() }
})

it('refreshes a failed settings selection on Gateway reset without replacing the desktop owner', async () => {
  vi.useFakeTimers()
  const f = await multiFixture()
  const watchPet = f.owner.watchPet.getMockImplementation()!
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    const previous = f.currentOwner()
    const selection = f.petStreams.filter(item => item.petId === 'avenlo-pet').at(-1)
    f.owner.watchPet.mockImplementation(emptyWatch)
    selection?.subscription.end()
    await vi.advanceTimersByTimeAsync(retryWindow + 1)
    expect(f.selected()).toBeUndefined()
    f.owner.watchPet.mockImplementation(watchPet)
    f.ctx.emit('connection/reset')
    await flush()
    expect(f.selected()).toEqual({ petId: 'avenlo-pet', view: f.alpha })
    expect(f.currentOwner()).toBe(previous)
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose(); vi.useRealTimers() }
})

it('reclaims the desktop owner after collection reconnect and ignores late old-owner events', async () => {
  vi.useFakeTimers()
  const f = await multiFixture()
  const watchPets = f.owner.watchPets.getMockImplementation()!
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    const previous = f.currentOwner()
    expect(previous).not.toBeNull()
    expect(f.desktop.open).toHaveBeenCalledWith(expect.objectContaining({ petId: 'avenlo-pet', generation: 2, ownerToken: previous }))
    const collectionStream = f.collectionStreams[0]
    if (collectionStream === undefined) throw new Error('collection stream is missing')
    f.owner.watchPets.mockImplementation(emptyWatch)
    collectionStream.end(); await flush()
    await vi.advanceTimersByTimeAsync(retryWindow)
    expect(f.desktop.hide).toHaveBeenCalledWith('avenlo-pet', 2, previous)
    f.owner.watchPets.mockImplementation(watchPets)
    f.retryCollection(); await flush()
    expect(f.currentOwner()).not.toBe(previous)
    f.emit({ type: 'input-request', attemptId: 'attempt-test', petId: 'avenlo-pet', generation: 3, text: '过期输入', requestId: 'old' }, previous)
    await flush()
    expect(f.owner.sendInput).not.toHaveBeenCalled()
    f.emit({ type: 'input-request', attemptId: 'attempt-test', petId: 'avenlo-pet', generation: 3, text: '当前输入', requestId: 'new' })
    await flush()
    expect(f.owner.sendInput).toHaveBeenCalledOnce()
    expect(f.owner.sendInput).toHaveBeenCalledWith(SessionId('shared-session'), '当前输入', 'new', expect.any(AbortSignal))
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose(); vi.useRealTimers() }
})

it('releases an offline Host lease on manual retry after the native window was hidden', async () => {
  vi.useFakeTimers()
  const f = await multiFixture()
  const watchPets = f.owner.watchPets.getMockImplementation()!
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    const previous = f.currentOwner()
    f.owner.rendererPetDetached.mockRejectedValueOnce(new Error('connection unavailable'))
    f.owner.watchPets.mockImplementation(emptyWatch)
    f.collectionStreams[0]!.end(); await flush()
    await vi.advanceTimersByTimeAsync(retryWindow)
    expect(f.desktop.hide).toHaveBeenCalledWith('avenlo-pet', 2, previous)
    expect(f.collectionStatus()).toBe('failed')
    f.owner.watchPets.mockImplementation(watchPets)
    f.retryCollection(); await flush()
    expect(f.collectionStatus()).toBe('ready')
    const current = f.currentOwner()
    expect(current).not.toBe(previous)
    expect(f.desktop.open).toHaveBeenCalledWith(expect.objectContaining({ petId: 'avenlo-pet', generation: 3, ownerToken: current }))
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose(); vi.useRealTimers() }
})

it('reports a replacement voice failure without reviving a recovered connection alert', async () => {
  const f = await multiFixture()
  let completeStop!: () => void
  const stopped = new Promise<void>((resolve) => { completeStop = resolve })
  f.stopFence.stop.mockImplementationOnce(async () =>{  await stopped })
  const watchPets = f.owner.watchPets.getMockImplementation()!
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    f.emit({ type: 'call-request', petId: 'avenlo-pet', generation: 2, requestId: 'old-call' }); await flush()
    expect(f.voiceSession.start).toHaveBeenCalledOnce()

    vi.useFakeTimers()
    f.setFenceState('pending')
    const collectionStream = f.collectionStreams[0]
    if (collectionStream === undefined) throw new Error('collection stream is missing')
    f.owner.watchPets.mockImplementation(emptyWatch)
    collectionStream.end(); await flush()
    await vi.advanceTimersByTimeAsync(retryWindow + 3000); await flush()
    expect(f.desktopError()).toBe(true)

    f.owner.watchPets.mockImplementation(watchPets)
    f.retryCollection(); await flush()
    expect(f.collectionStatus()).toBe('ready')
    const newOwner = f.currentOwner()
    const sendNotice = vi.mocked(f.desktop.notice).getMockImplementation()
    if (newOwner === null || sendNotice === undefined) throw new Error('replacement owner is missing')
    let rejectedNewNotice = false
    vi.mocked(f.desktop.notice).mockImplementation(async (request) => {
      if (request.ownerToken === newOwner && request.call === 'failed') {
        rejectedNewNotice = true
        throw new Error('replacement voice notice failed')
      }
      await sendNotice(request)
    })
    f.emit({ type: 'call-request', petId: 'avenlo-pet', generation: 3, requestId: 'new-call' }); await flush()
    expect(rejectedNewNotice).toBe(true)
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ ownerToken: newOwner, call: 'failed',
      text: '上次通话停止未确认，请稍后重试。' }))
    expect(f.desktopError()).toBe(false)

    f.setFenceState('clear'); completeStop(); await flush()
    f.emit({ type: 'call-request', petId: 'avenlo-pet', generation: 3, requestId: 'retry-call' }); await flush()
    expect(f.voiceSession.start).toHaveBeenCalledTimes(2)
    expect(f.desktopError()).toBe(false)
    await fiber.dispose()
  } finally {
    f.setFenceState('clear'); completeStop()
    try { await f.ctx.fiber.dispose() } finally { vi.useRealTimers() }
  }
})

it('backs off lease recovery for one pet and stops after exhausting its budget', async () => {
  vi.useFakeTimers()
  const f = await multiFixture()
  const watchPet = f.owner.watchPet.getMockImplementation()!
  const failAlpha = () => f.owner.watchPet.mockImplementation((petId, signal) => petId === 'avenlo-pet' ? emptyWatch() : watchPet(petId, signal))
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    f.select('pet-cat'); await flush()
    const first = f.petStreams.find(item => item.petId === 'avenlo-pet' && !item.subscription.signal.aborted)
    if (first === undefined) throw new Error('first pet bridge stream is missing')
    failAlpha()
    f.owner.rendererPetDetached.mockRejectedValueOnce(new Error('temporary disconnect'))
    first.subscription.end(); await flush()
    await vi.advanceTimersByTimeAsync(retryWindow + 249)
    expect(f.owner.rendererPetDetached).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(f.owner.rendererPetDetached).toHaveBeenCalledWith('avenlo-pet', 2, expect.any(AbortSignal))
    f.owner.watchPet.mockImplementation(watchPet)
    await vi.advanceTimersByTimeAsync(500)
    expect(vi.mocked(f.desktop.open).mock.calls.filter(([request]) => request.petId === 'avenlo-pet')).toHaveLength(2)
    expect(vi.mocked(f.desktop.hide).mock.calls.some(([id]) => id === 'pet-cat')).toBe(false)
    expect(f.selected()).toEqual({ petId: 'pet-cat', view: f.beta })
    const retried = f.petStreams.find(item => item.petId === 'avenlo-pet' && !item.subscription.signal.aborted && item !== first)
    if (retried === undefined) throw new Error('retried pet bridge stream is missing')
    failAlpha()
    retried.subscription.end(); await flush()
    await vi.advanceTimersByTimeAsync(retryWindow * 2 + 6000)
    expect(f.owner.rendererPetDetached).toHaveBeenCalledTimes(3)
    expect(vi.mocked(f.desktop.open).mock.calls.filter(([request]) => request.petId === 'avenlo-pet')).toHaveLength(2)
    expect(f.desktopError()).toBe(true)
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose(); vi.useRealTimers() }
})

it('retires a failed committed catalog load and reopens on the existing bounded recovery path', async () => {
  vi.useFakeTimers()
  const f = await multiFixture()
  const catalog = f.owner.catalogPet.getMockImplementation()!
  let failure = true
  f.owner.catalogPet.mockImplementation(async (petId, id, version) => {
    if (petId === 'avenlo-pet' && failure) { failure = false; throw new Error('catalog temporarily unreachable') }
    return await catalog(petId, id, version)
  })
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    expect(f.collectionStatus()).toBe('ready')
    await vi.advanceTimersByTimeAsync(249)
    expect(f.owner.rendererPetDetached).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1); await flush()
    expect(f.owner.rendererPetDetached).toHaveBeenCalledExactlyOnceWith('avenlo-pet', 2, expect.any(AbortSignal))
    expect(vi.mocked(f.desktop.open).mock.calls.filter(([request]) => request.petId === 'avenlo-pet').map(([request]) => request.generation))
      .toEqual([2, 3])
    f.emit({ type: 'ready', generation: 3, petId: 'avenlo-pet' }); await flush()
    const decision = { generation: 3, petId: 'avenlo-pet', requestId: 'resume:1', appearanceRevision: 1 }
    f.emit({ ...decision, type: 'prepared', ok: true }); await flush()
    f.emit({ ...decision, type: 'activated' }); await flush()
    expect(f.desktopError()).toBe(false)
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose(); vi.useRealTimers() }
})

it('routes simultaneous pets to the active Session', async () => {
  const f = await multiFixture()
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    f.emit({ type: 'input-request', attemptId: 'attempt-test', petId: 'avenlo-pet', generation: 2, text: '第一条', requestId: 'one' })
    f.emit({ type: 'input-request', attemptId: 'attempt-test', petId: 'pet-cat', generation: 2, text: '第二条', requestId: 'two' })
    await flush()
    expect(f.create).not.toHaveBeenCalled()
    expect(f.owner.sendInput).toHaveBeenCalledWith(SessionId('shared-session'), '第一条', 'one', expect.any(AbortSignal))
    expect(f.owner.sendInput).toHaveBeenCalledWith(SessionId('shared-session'), '第二条', 'two', expect.any(AbortSignal))
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it.each(['text-first', 'call-first'] as const)('reuses the same Session for text and voice when %s', async (order) => {
  const f = await multiFixture()
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    const text = () =>{  f.emit({ type: 'input-request', attemptId: 'attempt-test', petId: 'avenlo-pet', generation: 2, text: '你好', requestId: 'text-1' }) }
    const call = () =>{  f.emit({ type: 'call-request', petId: 'pet-cat', generation: 2, requestId: 'call-1' }) }
    if (order === 'text-first') { text(); await flush(); call() }
    else { call(); await flush(); text() }
    await flush()
    expect(f.create).not.toHaveBeenCalled()
    expect(f.voice.sessionOf).toHaveBeenCalledWith('shared-session')
    expect(f.owner.sendInput).toHaveBeenCalledWith(SessionId('shared-session'), '你好', 'text-1', expect.any(AbortSignal))
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('routes simultaneous voice and text to the active Session', async () => {
  const f = await multiFixture()
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    f.emit({ type: 'call-request', petId: 'avenlo-pet', generation: 2, requestId: 'call-1' })
    f.emit({ type: 'input-request', attemptId: 'attempt-test', petId: 'pet-cat', generation: 2, text: '你好', requestId: 'text-1' })
    await flush()
    expect(f.create).not.toHaveBeenCalled()
    expect(f.voice.sessionOf).toHaveBeenCalledWith('shared-session')
    expect(f.owner.sendInput).toHaveBeenCalledWith(SessionId('shared-session'), '你好', 'text-1', expect.any(AbortSignal))
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('auto-creates a Session when none is active, refuses ambiguous active Sessions, and succeeds after selection', async () => {
  const f = await multiFixture()
  f.setActive([])
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    f.emit({ type: 'input-request', attemptId: 'attempt-test', petId: 'avenlo-pet', generation: 2, text: '第一条', requestId: 'one' })
    await flush()
    expect(f.create).toHaveBeenCalledOnce()
    expect(f.owner.sendInput).toHaveBeenCalledWith(SessionId('shared-session'), '第一条', 'one', expect.any(AbortSignal))
    f.create.mockClear()
    f.owner.sendInput.mockClear()
    f.setActive(['shared-session', 'other'])
    f.emit({ type: 'input-request', attemptId: 'attempt-test', petId: 'avenlo-pet', generation: 2, text: '歧义', requestId: 'ambiguous' })
    await flush()
    expect(f.owner.sendInput).not.toHaveBeenCalled()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ chat: 'failed', text: '请先选择一个对话。' }))
    f.setActive(['shared-session'])
    f.emit({ type: 'input-request', attemptId: 'attempt-test', petId: 'pet-cat', generation: 2, text: '重试', requestId: 'two' })
    await flush()
    expect(f.create).not.toHaveBeenCalled()
    expect(f.owner.sendInput).toHaveBeenCalledWith(SessionId('shared-session'), '重试', 'two', expect.any(AbortSignal))
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('honors the existing voice owner stop fence before starting a pet call', async () => {
  const f = await multiFixture()
  f.setFenceState('pending')
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    f.emit({ type: 'call-request', petId: 'avenlo-pet', generation: 2, requestId: 'call-1' }); await flush()
    expect(f.create).not.toHaveBeenCalled()
    expect(f.voice.sessionOf).not.toHaveBeenCalled()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ petId: 'avenlo-pet', call: 'failed', text: '上次通话停止未确认，请稍后重试。' }))
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('uses the same voice owner fence when ending a shared pet call', async () => {
  const f = await multiFixture()
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    f.emit({ type: 'call-request', petId: 'avenlo-pet', generation: 2, requestId: 'call-1' }); await flush()
    f.emit({ type: 'call-control', petId: 'avenlo-pet', generation: 2, action: 'hangup' }); await flush()
    expect(f.stopFence.stop).toHaveBeenCalledWith(f.voiceSession)
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('keeps another pet window error visible when the first pet activates successfully', async () => {
  const f = await multiFixture()
  f.failOpen.add('pet-cat')
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    expect(f.desktopError()).toBe(true)
    f.emit({ type: 'ready', petId: 'avenlo-pet', generation: 2 }); await flush()
    f.emit({ type: 'prepared', petId: 'avenlo-pet', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', petId: 'avenlo-pet', generation: 2, requestId: 'resume:1', appearanceRevision: 1 }); await flush()
    expect(f.owner.rendererPetReady).toHaveBeenCalled()
    expect(f.desktopError()).toBe(true)
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('keeps an activated pet connected when its action feedback fails', async () => {
  const f = await multiFixture()
  f.alpha.renderer.ready = true; f.beta.renderer.ready = true
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush(); await activateWhisperPets(f)
    expect(f.desktopError()).toBe(false)
    vi.mocked(f.owner.playPet).mockRejectedValueOnce(new Error('action declined'))
    vi.mocked(f.desktop.notice).mockRejectedValueOnce(new Error('action feedback unavailable'))
    f.emit({ type: 'action-request', petId: 'avenlo-pet', generation: 2, name: 'wave' }); await flush()
    expect(f.owner.playPet).toHaveBeenCalledOnce()
    const feedback = vi.mocked(f.desktop.notice).mock.calls.at(-1)?.[0]
    expect(feedback).toMatchObject({ petId: 'avenlo-pet', generation: 2 })
    expect([en.actionFailed, zh.actionFailed]).toContain(feedback?.text)
    expect(f.collectionStatus()).toBe('ready')
    expect(f.desktopError()).toBe(false)
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})


it('uses the current session for each pet whisper and cancels on selection changes', async () => {
  const f = await multiFixture()
  f.alpha.renderer.ready = true; f.beta.renderer.ready = true
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush(); await activateWhisperPets(f)
    f.emit({ type: 'whisper-request', petId: 'avenlo-pet', generation: 2, requestId: 'old' })
    await flush()
    f.setActive(['second'])
    await flush()
    expect(f.owner.cancelWhisper).toHaveBeenCalledWith('avenlo-pet', 'old', expect.any(AbortSignal))
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ text: '已切换会话，碎碎念结果未确认。', whisper: { state: 'failed', requestId: 'old' } }))
    f.whisperStreams.find(item => item.petId === 'avenlo-pet')?.subscription.push({ petId: 'avenlo-pet', sessionId: 'shared-session', requestId: 'old', messageId: 'late', turn: 1, generation: 2, text: '旧结果', expiresAt: Date.now() + 5000 })
    await flush()
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ text: '旧结果' }))
    f.emit({ type: 'whisper-request', petId: 'pet-cat', generation: 2, requestId: 'new' })
    await flush()
    expect(f.owner.requestWhisper).toHaveBeenCalledWith('pet-cat', SessionId('second'), 'new', undefined, expect.any(AbortSignal))
    expect(f.create).not.toHaveBeenCalled()
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})


it('does not create or dispatch a whisper without one active Session', async () => {
  const f = await multiFixture()
  f.alpha.renderer.ready = true; f.beta.renderer.ready = true
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush(); await activateWhisperPets(f)
    for (const [ids, requestId] of [[[], 'none'], [['one', 'two'], 'ambiguous']] as const) {
      f.setActive([...ids])
      f.emit({ type: 'whisper-request', petId: 'avenlo-pet', generation: 2, requestId })
      await flush()
      expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ text: '请先选择一个对话。', whisper: { state: 'failed', requestId } }))
    }
    expect(f.create).not.toHaveBeenCalled()
    expect(f.owner.requestWhisper).not.toHaveBeenCalled()
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})


it('immediately reports an unconfirmed send when selection changes during dispatch', async () => {
  const f = await multiFixture()
  let finish: (value: { ok: true; value: { queued: true; requestId: string } }) => void = () => {}
  f.owner.sendInput.mockImplementationOnce(async () => await new Promise((resolve) => { finish = resolve }))
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    f.emit({ type: 'input-request', attemptId: 'attempt-test', petId: 'avenlo-pet', generation: 2, text: '你好', requestId: 'switch-send' })
    await flush(); f.setActive(['second']); await flush()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ chat: 'failed', requestId: 'switch-send', attemptId: 'attempt-test', text: '已切换对话，未发出。' }))
    finish({ ok: true, value: { queued: true, requestId: 'switch-send' } }); await flush()
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ chat: 'sent', requestId: 'switch-send' }))
    expect(f.owner.sendInput).toHaveBeenCalledTimes(1)
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})


it('does not navigate back or report unconfirmed after an acknowledged send when the sent notice is pending', async () => {
  const f = await multiFixture()
  let finishNotice: () => void = () => {}
  vi.mocked(f.desktop.notice).mockImplementation(async (request) => {
    if (request.chat === 'sent') await new Promise<void>((resolve) => { finishNotice = resolve })
  })
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    f.emit({ type: 'input-request', attemptId: 'attempt-test', petId: 'avenlo-pet', generation: 2, text: '你好', requestId: 'acknowledged' })
    await flush()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ chat: 'sent', requestId: 'acknowledged' }))
    f.setActive(['second']); await flush(); finishNotice(); await flush()
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ chat: 'unconfirmed', requestId: 'acknowledged' }))
    expect(f.openSession).not.toHaveBeenCalled()
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('resolves the most-recently updated or URL-focused root Session across multiple mainView entries while ignoring subagents', async () => {
  const f = await multiFixture()
  f.setSessionRecords({
    sub: { id: SessionId('sub'), origin: 'subagent', parentId: SessionId('newer'), updatedAt: 9999, retainedBy: { mainView: 1 } },
    older: { id: SessionId('older'), updatedAt: 100, retainedBy: { mainView: 1 } },
    newer: { id: SessionId('newer'), updatedAt: 250, retainedBy: { mainView: 1 } },
  })
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()

    f.emit({ type: 'input-request', attemptId: 'attempt-recent', petId: 'avenlo-pet', generation: 2, text: '发给最新根会话', requestId: 'recent-req' })
    await flush()
    expect(f.owner.sendInput).toHaveBeenLastCalledWith(SessionId('newer'), '发给最新根会话', 'recent-req', expect.any(AbortSignal))

    vi.stubGlobal('location', { pathname: '/sessions/older' })
    f.emit({ type: 'input-request', attemptId: 'attempt-url', petId: 'avenlo-pet', generation: 2, text: '发给当前URL焦点会话', requestId: 'url-req' })
    await flush()
    expect(f.owner.sendInput).toHaveBeenLastCalledWith(SessionId('older'), '发给当前URL焦点会话', 'url-req', expect.any(AbortSignal))

    await fiber.dispose()
  } finally {
    vi.unstubAllGlobals()
    await f.ctx.fiber.dispose()
  }
})


it.each([false, true])('shares one startup synthesis budget across pets, display-only first=%s', async (displayOnlyFirst) => {
  const f = await multiFixture()
  f.alpha.profile.startupGreeting = { enabled: true, mode: displayOnlyFirst ? 'display' : 'speak' }
  f.beta.profile.startupGreeting = { enabled: true, mode: 'speak' }
  const synthesizeSpeech = vi.fn(async (_text: string, _signal: AbortSignal) => ({ ok: true as const, value: '' }))
  Object.assign(f.owner, { synthesizeSpeech })
  f.owner.rendererPetReady.mockImplementation(async (petId: string) => ({ ok: true as const, value: {
    ...(petId === 'avenlo-pet' ? f.alpha : f.beta), startupGreeting: {
      greetingId: petId, generation: 2, text: petId === 'avenlo-pet' ? '第一只招呼' : '第二只招呼', expiresAt: Date.now() + 10_000,
    },
  } }))
  f.ctx.provide('remote:avenloCompanion', { watchExpression: (signal: AbortSignal) => (async function* () {
    yield { silent: false }; await parked(signal)
  })() } as never)
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    await f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) }); await flush()
    await activateWhisperPets(f)
    expect(synthesizeSpeech).toHaveBeenCalledTimes(1)
    expect(synthesizeSpeech.mock.calls[0]?.[0]).toBe(displayOnlyFirst ? '第二只招呼' : '第一只招呼')
    for (const text of ['第一只招呼', '第二只招呼']) expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ text }))
    const entry = f.ctx.slots.entriesOfSlot('settings.section').find(item => item.options.id === 'avenlo-pet')
    const injected: unknown = entry?.inject?.()
    if (!isPetPageInjected(injected)) throw new Error('missing pet settings injection')
    await expect(injected.previewStartupGreeting('试听招呼', new AbortController().signal, 'avenlo-pet')).rejects.toThrow(en.startupPreviewFailed)
    expect(synthesizeSpeech).toHaveBeenCalledTimes(2)
  } finally { report.mockRestore(); await f.ctx.fiber.dispose() }
})


it.each(['playback starts', 'audio resume hangs', 'synthesis hangs'])('keeps startup speech stages independent when %s', async (scenario) => {
  vi.useFakeTimers()
  const f = await multiFixture()
  f.alpha.profile.startupGreeting = { enabled: true, mode: 'speak' }
  const synthesizeSpeech = vi.fn(async (_text: string, _signal: AbortSignal) => {
    if (scenario === 'synthesis hangs' && synthesizeSpeech.mock.calls.length === 1) await new Promise<void>(() => {})
    return { ok: true as const, value: 'AAA=' }
  })
  Object.assign(f.owner, { synthesizeSpeech })
  f.owner.rendererPetReady.mockImplementation(async (petId: string) => ({ ok: true as const, value: {
    ...(petId === 'avenlo-pet' ? f.alpha : f.beta), startupGreeting: petId !== 'avenlo-pet' ? null : {
      greetingId: petId, generation: 2, text: '你好呀', expiresAt: Date.now() + 10_000,
    },
  } }))
  f.ctx.provide('remote:avenloCompanion', { watchExpression: (signal: AbortSignal) => (async function* () {
    yield { silent: false }; await parked(signal)
  })() } as never)
  let resumeAudio = () => {}
  const resumed = new Promise<void>((resolve) => { resumeAudio = resolve })
  const source = { buffer: null, onended: () => {}, connect: () => {}, start: vi.fn(), stop: vi.fn() }
  let resumes = 0
  class FakeAudioContext {
    state = 'running'
    destination = {}
    createBuffer() { return { getChannelData: () => new Float32Array(1) } }
    createBufferSource() { return source }
    createAnalyser() { return { fftSize: 32, connect: () => {}, getFloatTimeDomainData: (samples: Float32Array) => { samples.fill(0) } } }
    resume() { return ++resumes === 1 && scenario !== 'synthesis hangs' ? resumed : Promise.resolve() }
    close() { return Promise.resolve() }
  }
  vi.stubGlobal('AudioContext', FakeAudioContext)
  try {
    await f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) }); await flush()
    await activateWhisperPets(f)
    const entry = f.ctx.slots.entriesOfSlot('settings.section').find(item => item.options.id === 'avenlo-pet')
    const injected: unknown = entry?.inject?.()
    if (!isPetPageInjected(injected)) throw new Error('missing pet settings injection')
    const status = () => injected.hooks.startupGreetingStatus.getSnapshot()['avenlo-pet']
    expect(synthesizeSpeech).toHaveBeenCalledTimes(1)
    expect(source.start).not.toHaveBeenCalled()
    expect(status()).toBe(scenario === 'synthesis hangs' ? 'synthesis' : 'audioReady')
    if (scenario === 'playback starts') {
      await vi.advanceTimersByTimeAsync(2900)
      resumeAudio(); await flush()
      expect(source.start).toHaveBeenCalledTimes(1)
      expect(status()).toBe('playback')
      await vi.advanceTimersByTimeAsync(11_000)
      expect(status()).toBe('playback')
      expect(source.stop).not.toHaveBeenCalled()
      source.onended(); await flush()
      expect(status()).toBe('completed')
    } else {
      await vi.advanceTimersByTimeAsync(scenario === 'synthesis hangs' ? 25_000 : 8000)
      expect(status()).toBe(scenario === 'synthesis hangs' ? 'synthesisFailed' : 'playbackFailed')
      expect(source.start).not.toHaveBeenCalled()
      const preview = injected.previewStartupGreeting('试听招呼', new AbortController().signal, 'avenlo-pet')
      await flush()
      expect(source.start).toHaveBeenCalledOnce()
      source.onended()
      await preview
    }
  } finally { await f.ctx.fiber.dispose(); vi.unstubAllGlobals(); vi.useRealTimers() }
})

it.each(['missing', 'missing method', 'failed', 'silent then failed', 'silent then recovered', 'hung'])(
  'gates previews when the expression source is %s', async (scenario) => {
    vi.useFakeTimers()
    const f = await fixture()
    const synthesizeSpeech = vi.fn(async () => ({ ok: true as const, value: 'invalid audio' }))
    Object.assign(f.owner, { synthesizeSpeech })
    let attempt = 0
    if (scenario === 'missing method') f.ctx.provide('remote:avenloCompanion', {} as never)
    else if (scenario !== 'missing') f.ctx.provide('remote:avenloCompanion', {
      async *watchExpression(signal: AbortSignal) {
        attempt++
        if (scenario === 'hung') { await parked(signal); return }
        if (attempt === 1 && scenario.startsWith('silent')) yield { silent: true }
        if (attempt === 2 && scenario === 'silent then recovered') { yield { silent: false }; await parked(signal); return }
        throw new Error('offline fixture')
      },
    } as never)
    try {
      await f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], undefined) }); await flush()
      const entry = f.ctx.slots.entriesOfSlot('settings.section').find(item => item.options.id === 'avenlo-pet')
      const injected: unknown = entry?.inject?.()
      if (!isPetPageInjected(injected)) throw new Error('missing pet settings injection')
      await vi.advanceTimersByTimeAsync(scenario === 'hung' ? 30_001 : 2000)
      const blocked = scenario === 'silent then failed'
      await expect(injected.previewStartupGreeting('试听招呼', new AbortController().signal, 'avenlo-pet')).rejects.toThrow(
        blocked ? en.startupPreviewBlocked : en.startupPreviewFailed,
      )
      expect(synthesizeSpeech).toHaveBeenCalledTimes(blocked ? 0 : 1)
    } finally { await f.ctx.fiber.dispose(); vi.useRealTimers() }
  },
)

it('ignores another pet stopping while a greeting preview is being synthesized', async () => {
  const f = await multiFixture()
  let finishSpeech!: (value: { ok: true; value: string }) => void
  const speech = new Promise<{ ok: true; value: string }>((resolve) => { finishSpeech = resolve })
  const synthesizeSpeech = vi.fn((_text: string, _signal: AbortSignal) => speech)
  Object.assign(f.owner, { synthesizeSpeech })
  f.ctx.provide('remote:avenloCompanion', {
    async *watchExpression(signal: AbortSignal) { yield { silent: false }; await parked(signal) },
  } as never)
  try {
    await f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) }); await flush()
    const entry = f.ctx.slots.entriesOfSlot('settings.section').find(item => item.options.id === 'avenlo-pet')
    const injected: unknown = entry?.inject?.()
    if (!isPetPageInjected(injected)) throw new Error('missing pet settings injection')
    const outcome = injected.previewStartupGreeting('试听招呼', new AbortController().signal, 'avenlo-pet')
      .then(() => 'played', (error: unknown) => error)
    await flush()
    f.emit({ type: 'stop-request', petId: 'pet-cat', generation: 2 }); await flush()
    expect(synthesizeSpeech.mock.calls[0]?.[1].aborted).toBe(false)
    f.emit({ type: 'stop-request', petId: 'avenlo-pet', generation: 2 }); await flush()
    expect(synthesizeSpeech.mock.calls[0]?.[1].aborted).toBe(true)
    finishSpeech({ ok: true, value: 'invalid audio' })
    const failure = await outcome
    expect(failure).toBeInstanceOf(Error)
    expect(failure).toHaveProperty('message', en.startupPreviewCancelled)
  } finally { finishSpeech({ ok: true, value: 'invalid audio' }); await f.ctx.fiber.dispose() }
})

it('publishes legacy startup status under the settings page pet ID', async () => {
  const f = await multiFixture()
  f.alpha.profile.startupGreeting = { enabled: true, mode: 'display' }
  Object.assign(f.owner, {
    watchPets: undefined,
    catalog: (id: string, version: string) => f.owner.catalogPet('avenlo-pet', id, version),
    rendererReady: vi.fn(async () => ({ ok: true, value: f.alpha })),
    rendererDetached: vi.fn(async () => ({ ok: true, value: null })),
  })
  try {
    await f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) }); await flush()
    f.emit({ type: 'ready', generation: 2 }); await flush()
    f.emit({ type: 'prepared', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', generation: 2, requestId: 'resume:1', appearanceRevision: 1 }); await flush()
    const entry = f.ctx.slots.entriesOfSlot('settings.section').find(item => item.options.id === 'avenlo-pet')
    const injected: unknown = entry?.inject?.()
    if (!isPetPageInjected(injected)) throw new Error('missing pet settings injection')
    expect(f.desktop.notice).not.toHaveBeenCalled()
    f.emit({ type: 'sleep-state', generation: 2, sleeping: false })
    f.emit({ type: 'visibility-state', generation: 2, visible: true }); await flush()
    expect(injected.hooks.startupGreetingStatus.getSnapshot()).toEqual({ 'avenlo-pet': 'displayed' })
  } finally { await f.ctx.fiber.dispose() }
})

function fakeMountAudioContext(scheduled: { onended: (() => void) | null }[]) {
  return class FakeAudioContext {
    state = 'running'
    currentTime = 0
    destination = {}
    createBuffer(_channels: number, length: number, sampleRate: number) {
      return { duration: length / sampleRate, getChannelData: () => new Float32Array(length) }
    }
    createBufferSource() {
      const node = {
        buffer: null,
        onended: null as (() => void) | null,
        connect: () => {},
        disconnect: () => {},
        stop: () => {},
        start: () => { scheduled.push(node) },
      }
      return node
    }
    createAnalyser() {
      return { fftSize: 32, connect: () => {}, disconnect: () => {}, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(0) }
    }
    resume() { return Promise.resolve() }
    close() { this.state = 'closed'; return Promise.resolve() }
  }
}

it('prefers synthesizeSpeechStream when available so startup playback begins on the first audio chunk', async () => {
  const f = await multiFixture()
  const synthesizeSpeech = vi.fn(async () => ({ ok: true as const, value: 'AAA=' }))
  let releaseSecond!: () => void
  const secondChunkGate = new Promise<void>((resolve) => { releaseSecond = resolve })
  const synthesizeSpeechStream = vi.fn(async function* () {
    yield 'AAA='
    await secondChunkGate
    yield 'BBB='
  })
  const scheduled: { onended: (() => void) | null }[] = []
  vi.stubGlobal('AudioContext', fakeMountAudioContext(scheduled))
  f.alpha.profile.voiceBroadcast = true
  f.alpha.profile.startupGreeting = { enabled: true, mode: 'speak' }
  Object.assign(f.owner, {
    watchPets: undefined,
    catalog: (id: string, version: string) => f.owner.catalogPet('avenlo-pet', id, version),
    rendererReady: vi.fn(async () => ({ ok: true, value: { ...f.alpha, startupGreeting: {
      greetingId: 'stream-1', generation: 2, text: '早安，流式测试', expiresAt: Date.now() + 10_000,
    } } })),
    rendererDetached: vi.fn(async () => ({ ok: true, value: null })),
    synthesizeSpeech,
    synthesizeSpeechStream,
  })
  f.ctx.provide('remote:avenloCompanion', {
    async *watchExpression(signal: AbortSignal) { yield { silent: false }; await parked(signal) },
  } as never)
  try {
    await f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) }); await flush()
    f.emit({ type: 'ready', generation: 2 }); await flush()
    f.emit({ type: 'prepared', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', generation: 2, requestId: 'resume:1', appearanceRevision: 1 }); await flush()
    f.emit({ type: 'sleep-state', generation: 2, sleeping: false })
    f.emit({ type: 'visibility-state', generation: 2, visible: true }); await flush()
    const entry = f.ctx.slots.entriesOfSlot('settings.section').find(item => item.options.id === 'avenlo-pet')
    const injected: unknown = entry?.inject?.()
    if (!isPetPageInjected(injected)) throw new Error('missing pet settings injection')
    await vi.waitFor(() => { expect(injected.hooks.startupGreetingStatus.getSnapshot()['avenlo-pet']).toBe('playback') })
    expect(synthesizeSpeechStream).toHaveBeenCalledTimes(1)
    expect(synthesizeSpeech).not.toHaveBeenCalled()
    expect(scheduled).toHaveLength(1)
    releaseSecond()
    await vi.waitFor(() => { expect(scheduled).toHaveLength(2) })
    for (const node of scheduled) node.onended?.()
    await vi.waitFor(() => { expect(injected.hooks.startupGreetingStatus.getSnapshot()['avenlo-pet']).toBe('completed') })
  } finally {
    releaseSecond()
    await f.ctx.fiber.dispose()
    vi.unstubAllGlobals()
  }
})

it('allows chat-reply TTS playback while watchExpression is still pending instead of blocking as silent', async () => {
  const f = await multiFixture()
  const synthesizeSpeech = vi.fn(async () => ({ ok: true as const, value: 'AAA=' }))
  const scheduled: { onended: (() => void) | null }[] = []
  vi.stubGlobal('AudioContext', fakeMountAudioContext(scheduled))
  f.alpha.profile.voiceBroadcast = true
  f.alpha.profile.proactiveChat = { enabled: true, vibePreset: 'normal-buddy', voiceEnabled: true }
  let replyWake: (() => void) | undefined
  const replyQueue: Array<{ requestId: string; sessionId: string; turn: number; text: string; expiresAt: number }> = []
  Object.assign(f.owner, {
    watchPets: undefined,
    catalog: (id: string, version: string) => f.owner.catalogPet('avenlo-pet', id, version),
    rendererReady: vi.fn(async () => ({ ok: true, value: f.alpha })),
    rendererDetached: vi.fn(async () => ({ ok: true, value: null })),
    synthesizeSpeech,
    watchChatReplies: async function* (signal: AbortSignal) {
      const wake = () => replyWake?.()
      signal.addEventListener('abort', wake)
      try {
        while (!signal.aborted) {
          const next = replyQueue.shift()
          if (next !== undefined) yield next
          else await new Promise<void>((resolve) => { replyWake = resolve })
        }
      } finally {
        signal.removeEventListener('abort', wake)
      }
    },
  })
  // Never yields first frame yet -> startupExpression stays 'pending'
  f.ctx.provide('remote:avenloCompanion', {
    watchExpression(signal: AbortSignal) {
      return {
        [Symbol.asyncIterator]() {
          return {
            async next(): Promise<IteratorResult<{ silent: boolean }>> {
              await parked(signal)
              return { done: true, value: undefined }
            },
          }
        },
      }
    },
  } as never)
  try {
    await f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) }); await flush()
    f.emit({ type: 'ready', generation: 2 }); await flush()
    f.emit({ type: 'prepared', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', generation: 2, requestId: 'resume:1', appearanceRevision: 1 }); await flush()
    f.emit({ type: 'visibility-state', generation: 2, visible: true })
    f.emit({ type: 'sleep-state', generation: 2, sleeping: false }); await flush()

    f.emit({ type: 'input-request', generation: 2, requestId: 'pending-chat-1', attemptId: 'att-1', text: '测试一下' })
    await flush()
    expect(f.owner.sendInput).toHaveBeenCalledWith(SessionId('shared-session'), '测试一下', 'pending-chat-1', expect.any(AbortSignal))
    replyQueue.push({
      requestId: 'pending-chat-1',
      sessionId: 'shared-session',
      turn: 1,
      text: '还在陪着你呀~',
      expiresAt: Date.now() + 15_000,
    })
    replyWake?.()
    await vi.waitFor(() => { expect(synthesizeSpeech).toHaveBeenCalledOnce() })
    for (const node of scheduled) node.onended?.()
  } finally {
    await f.ctx.fiber.dispose()
    vi.unstubAllGlobals()
  }
})

it('reconciles selectedPet snapshot and voice state on setProactiveSettings and rejects ok:false without mutating local state', async () => {
  const f = await fixture()
  const alpha = petFixture()
  alpha.profile.proactiveChat = {
    enabled: false,
    vibePreset: 'quiet-companion',
    voiceEnabled: false,
    voiceHotkey: 'Alt+Space',
  }
  let ownerToken: string | null = null
  const setVoiceHotkey = vi.fn(async () => {})
  const desktop: PetDesktopApi = {
    open: vi.fn<PetDesktopApi['open']>(async ({ generation }) => ({ generation })),
    hide: vi.fn(async () => {}),
    present: vi.fn(async () => {}),
    activate: vi.fn(async () => {}),
    discard: vi.fn(async () => {}),
    command: vi.fn(async () => {}),
    notice: vi.fn(async () => {}),
    subscribe: vi.fn(() => () => {}),
    currentOwner: () => ownerToken,
    claimOwner: async () => {
      ownerToken = 'mount-proactive'
      return { ownerToken }
    },
    setVoiceHotkey,
  }
  let okResult = true
  const setProactiveSettings = vi.fn(async (req: {
    petId?: string
    enabled?: boolean
    vibePreset?: 'focus-silent' | 'quiet-companion' | 'normal-buddy' | 'chatty-clingy'
    ambientSightEnabled?: boolean
    voiceEnabled?: boolean
    voiceHotkey?: string
  }) => ({
    ok: true as const,
    value: {
      ok: okResult,
      enabled: req.enabled ?? true,
      vibePreset: req.vibePreset ?? 'normal-buddy',
      ambientSightEnabled: req.ambientSightEnabled ?? true,
      voiceEnabled: req.voiceEnabled ?? true,
      voiceHotkey: req.voiceHotkey ?? 'F9',
      dailyTurnsUsed: 1,
      dailyTokensUsed: 120,
      dailyMaxTurns: 12,
      dailyMaxTokens: 20000,
    },
  }))
  Object.assign(f.owner, {
    watchPets: async function* (signal: AbortSignal) {
      yield { revision: 1, pets: [{ petId: 'avenlo-pet', name: alpha.profile.name, placement: alpha.placement }] }
      await parked(signal)
    },
    watchPet: async function* (_petId: string, signal: AbortSignal) {
      yield alpha
      await parked(signal)
    },
    configurePet: f.configure,
    importPetAppearance: vi.fn(),
    playPet: vi.fn(),
    stopPet: vi.fn(),
    setProactiveSettings,
  })
  try {
    await f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], desktop) })
    await flushFrames()
    const entry = f.ctx.slots.entriesOfSlot('settings.section').find(item => item.options.id === 'avenlo-pet')
    expect(entry).toBeDefined()
    const injected: unknown = entry?.inject?.()
    if (!isPetPageInjected(injected)) throw new Error('missing pet settings injection')
    expect(injected.setProactiveSettings).toBeDefined()
    await vi.waitFor(() => {
      expect(injected.hooks.selectedPet.getSnapshot()?.petId).toBe('avenlo-pet')
    })

    await injected.setProactiveSettings!(
      { petId: 'avenlo-pet', enabled: true, vibePreset: 'chatty-clingy', ambientSightEnabled: true, voiceEnabled: true, voiceHotkey: 'F9' },
      new AbortController().signal,
    )

    const updated = injected.hooks.selectedPet.getSnapshot()?.view
    expect(updated?.profile.ambientSightEnabled).toBe(true)
    expect(updated?.profile.proactiveChat).toMatchObject({
      enabled: true,
      vibePreset: 'chatty-clingy',
      voiceEnabled: true,
      voiceHotkey: 'F9',
    })
    expect(setVoiceHotkey).toHaveBeenNthCalledWith(1, 'Alt+Space')
    expect(setVoiceHotkey).toHaveBeenNthCalledWith(2, 'F9')

    okResult = false
    await expect(injected.setProactiveSettings!(
      { petId: 'avenlo-pet', enabled: false, voiceHotkey: 'Ctrl+Shift+V' },
      new AbortController().signal,
    )).rejects.toThrow(/rejected/)
    expect(setVoiceHotkey).toHaveBeenCalledTimes(2)
    expect(injected.hooks.selectedPet.getSnapshot()?.view.profile.proactiveChat?.enabled).toBe(true)
  } finally {
    await f.ctx.fiber.dispose()
  }
})

it('forwards moodLabel, anger, and per-pet vibePreset in companion-state commands', async () => {
  const f = await multiFixture()
  f.alpha.profile.proactiveChat = {
    enabled: true,
    vibePreset: 'quiet-companion',
    voiceEnabled: true,
  }
  f.beta.profile.proactiveChat = {
    enabled: true,
    vibePreset: 'chatty-clingy',
    voiceEnabled: true,
  }
  const setProactiveSettings = vi.fn(async (req: { petId?: string; vibePreset?: 'focus-silent' | 'quiet-companion' | 'normal-buddy' | 'chatty-clingy' }) => ({
    ok: true as const,
    value: {
      ok: true,
      enabled: true,
      vibePreset: req.vibePreset ?? 'normal-buddy',
      ambientSightEnabled: true,
      voiceEnabled: true,
      voiceHotkey: 'Alt+Space',
      dailyTurnsUsed: 0,
      dailyTokensUsed: 0,
      dailyMaxTurns: 10,
      dailyMaxTokens: 20000,
    },
  }))
  Object.assign(f.owner, { setProactiveSettings })
  f.ctx.provide('remote:avenloCompanion', {
    async *watchExpression(signal: AbortSignal) {
      yield { silent: false, moodLabel: '气鼓鼓' }
      await parked(signal)
    },
    async *watchAmbient(signal: AbortSignal) {
      yield { resting: 'awake' as const }
      await parked(signal)
    },
    globalCurrent: vi.fn(async () => ({
      persona: { name: '大肥鱼' },
      current: {
        mood: { current: { energy: 0.7, warmth: 0.4, calm: 0.3 } },
        vitals: { current: { hunger: 0.1, thirst: 0.2, sleepiness: 0.1 } },
      },
    })),
    bodyOverview: vi.fn(async () => ({
      state: [{ key: 'anger', value: 72 }],
    })),
  } as never)

  try {
    await f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await flushFrames()
    await activateWhisperPets(f)

    await vi.waitFor(() => {
      const stateCommands = vi.mocked(f.desktop.command).mock.calls
        .map(([cmd]) => cmd)
        .filter((cmd): cmd is Extract<typeof cmd, { kind: 'companion-state' }> => cmd.kind === 'companion-state')
      expect(stateCommands.some(cmd =>
        cmd.petId === 'avenlo-pet'
        && cmd.moodLabel === '气鼓鼓'
        && cmd.mood?.energy === 0.7
        && cmd.vitals?.hunger === 0.1
        && cmd.anger === 0.72
        && cmd.vibePreset === 'quiet-companion')).toBe(true)
      expect(stateCommands.some(cmd => cmd.petId === 'pet-cat' && cmd.petName === '小猫' && cmd.moodLabel === '气鼓鼓' && cmd.anger === 0.72 && cmd.vibePreset === 'chatty-clingy')).toBe(true)
    })

    const entry = f.ctx.slots.entriesOfSlot('settings.section').find(item => item.options.id === 'avenlo-pet')
    const injected: unknown = entry?.inject?.()
    if (!isPetPageInjected(injected)) throw new Error('missing pet settings injection')
    await injected.setProactiveSettings!(
      { petId: 'avenlo-pet', vibePreset: 'normal-buddy' },
      new AbortController().signal,
    )

    await vi.waitFor(() => {
      const latestAlpha = vi.mocked(f.desktop.command).mock.calls
        .map(([cmd]) => cmd)
        .filter((cmd): cmd is Extract<typeof cmd, { kind: 'companion-state' }> => cmd.kind === 'companion-state' && cmd.petId === 'avenlo-pet')
        .at(-1)
      expect(latestAlpha?.vibePreset).toBe('normal-buddy')
      expect(latestAlpha?.moodLabel).toBe('气鼓鼓')
      expect(latestAlpha?.mood).toEqual({ energy: 0.7, warmth: 0.4, calm: 0.3 })
      expect(latestAlpha?.vitals).toEqual({ hunger: 0.1, thirst: 0.2, sleepiness: 0.1 })
      expect(latestAlpha?.anger).toBe(0.72)
    })
  } finally {
    await f.ctx.fiber.dispose()
  }
})

it('isolates proactiveVoiceEnabled per pet across multiple mounted pets', async () => {
  const f = await multiFixture()
  f.alpha.renderer.ready = true
  f.beta.renderer.ready = true
  f.alpha.profile.startupGreeting = { enabled: false, mode: 'off' }
  f.beta.profile.startupGreeting = { enabled: false, mode: 'off' }
  f.alpha.profile.proactiveChat = {
    enabled: true,
    vibePreset: 'normal-buddy',
    voiceEnabled: true,
  }
  f.beta.profile.proactiveChat = {
    enabled: true,
    vibePreset: 'focus-silent',
    voiceEnabled: false,
  }
  const synthesizeSpeech = vi.fn(async () => ({ ok: true as const, value: 'AAA=' }))
  const scheduled: { onended: (() => void) | null }[] = []
  vi.stubGlobal('AudioContext', fakeMountAudioContext(scheduled))
  Object.assign(f.owner, { synthesizeSpeech })
  f.ctx.provide('remote:avenloCompanion', {
    async *watchExpression(signal: AbortSignal) {
      yield { silent: false }
      await parked(signal)
    },
  } as never)

  try {
    await f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await flushFrames()
    await activateWhisperPets(f)

    const alphaStream = f.whisperStreams.find(stream => stream.petId === 'avenlo-pet')?.subscription
    const betaStream = f.whisperStreams.find(stream => stream.petId === 'pet-cat')?.subscription
    if (alphaStream === undefined || betaStream === undefined) throw new Error('whisper streams missing')

    const expiresAt = Date.now() + 10_000
    // Both pets must strictly honor the `silentNotice: true` quiet contract (bubble-only, zero TTS).
    betaStream.push({
      petId: 'pet-cat',
      sessionId: 'shared-session',
      requestId: 'silent-beta-1',
      generation: 2,
      text: '小猫安静冒泡',
      expiresAt,
      silentNotice: true,
    })
    alphaStream.push({
      petId: 'avenlo-pet',
      sessionId: 'shared-session',
      requestId: 'silent-alpha-1',
      generation: 2,
      text: '小鱼安静冒泡',
      expiresAt,
      silentNotice: true,
    })
    await flushFrames()
    expect(synthesizeSpeech).not.toHaveBeenCalled()

    // Non-silent whisper results isolate proactiveVoiceEnabled per pet (beta=false stays silent, alpha=true speaks).
    f.emit({ type: 'whisper-request', petId: 'pet-cat', generation: 2, requestId: 'whisper-beta-1' })
    f.emit({ type: 'whisper-request', petId: 'avenlo-pet', generation: 2, requestId: 'whisper-alpha-1' })
    await flushFrames()
    betaStream.push({
      petId: 'pet-cat',
      sessionId: 'shared-session',
      requestId: 'whisper-beta-1',
      messageId: 'm-beta',
      turn: 1,
      generation: 2,
      text: '小猫文字碎碎念',
      expiresAt,
    })
    await flushFrames()
    expect(synthesizeSpeech).not.toHaveBeenCalled()

    alphaStream.push({
      petId: 'avenlo-pet',
      sessionId: 'shared-session',
      requestId: 'whisper-alpha-1',
      messageId: 'm-alpha',
      turn: 1,
      generation: 2,
      text: '小鱼开口碎碎念',
      expiresAt,
    })
    await vi.waitFor(() => { expect(synthesizeSpeech).toHaveBeenCalledWith('小鱼开口碎碎念', expect.any(AbortSignal)) })
    for (const node of scheduled) node.onended?.()
  } finally {
    await f.ctx.fiber.dispose()
    vi.unstubAllGlobals()
  }
})

it('focuses the main window when opening a session from a desktop pet action', async () => {
  const f = await multiFixture()
  try {
    await f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await flushFrames()
    await activateWhisperPets(f)

    f.emit({
      type: 'bubble-action',
      petId: 'avenlo-pet',
      generation: 2,
      actionId: 'open-session',
      sessionId: 'shared-session',
    })
    await flushFrames()

    expect(f.openSession).toHaveBeenCalledWith(SessionId('shared-session'))
    expect(f.desktop.focusMainWindow).toHaveBeenCalledTimes(1)
  } finally {
    await f.ctx.fiber.dispose()
  }
})

it('propagates pet renames immediately, forwards sessionId on feeding, supports sessionless feed/drink, and holds manual sleep', async () => {
  const f = await multiFixture()
  const recordPetFeeding = vi.fn(async () => ({ ok: true as const, value: true }))
  const catalogActions = [
    { name: '吃饭团', role: 'action' as const, pool: 'baifan' as const },
    { name: '吃西瓜', role: 'action' as const, pool: 'category' as const, category: '吃什么' },
  ]
  f.alpha.appearance = {
    id: 'fish',
    version: '1',
    revision: 1,
    actions: catalogActions.map(action => ({ name: action.name, role: 'action' as const })),
  }
  Object.assign(f.owner, {
    recordPetFeeding,
    catalogPet: vi.fn(async (_petId: string, id: string, version: string) => ({
      ok: true as const,
      value: { id, version, revision: 1, actions: catalogActions, scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: {} } },
    })),
    assetPet: vi.fn(async () => ({
      ok: true as const,
      value: { mime: 'video/webm', dataBase64: btoa('clip'), digest: 'a'.repeat(64) },
    })),
    playPet: vi.fn(async () => ({
      ok: true as const,
      value: { playbackId: 'pb-1', rendererGeneration: 2 },
    })),
  })
  try {
    await f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await flushFrames()
    await activateWhisperPets(f)

    // 1. Pet rename on petCollection / selectedPet immediately pushes companion-state with new petName
    vi.mocked(f.desktop.command).mockClear()
    for (const sub of f.collectionStreams) {
      sub.push({
        revision: 2,
        pets: [
          { petId: 'avenlo-pet', name: '胖橘鱼', placement: f.alpha.placement },
          { petId: 'pet-cat', name: '小花猫', placement: f.beta.placement },
        ],
      })
    }
    await vi.waitFor(() => {
      expect(f.desktop.command).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'companion-state',
        petId: 'pet-cat',
        petName: '小花猫',
      }))
    })
    const renamedAlpha = structuredClone(f.alpha)
    renamedAlpha.profile.name = '胖橘鱼'
    for (const entry of f.petStreams) {
      if (entry.petId === 'avenlo-pet') entry.subscription.push(renamedAlpha)
    }
    await vi.waitFor(() => {
      expect(f.desktop.command).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'companion-state',
        petId: 'avenlo-pet',
        petName: '胖橘鱼',
      }))
    })

    // 2. Session-less feed & drink bubble actions record feeding without sessionId
    f.setSessionRecords({})
    await flushFrames()
    f.emit({ type: 'bubble-action', petId: 'avenlo-pet', generation: 2, actionId: 'drink' })
    await vi.waitFor(() => {
      expect(recordPetFeeding).toHaveBeenCalledWith(
        { petId: 'avenlo-pet', treat: 'drink' },
        undefined,
        undefined,
        undefined,
        expect.any(AbortSignal),
      )
    })

    // 3. With active root session attached, feeding forwards sessionId
    f.setSessionRecords({ 'sess-feed-root': { id: SessionId('sess-feed-root'), retainedBy: { mainView: 1 } } })
    await flushFrames()
    f.emit({ type: 'feeding', petId: 'avenlo-pet', generation: 2, treat: 'meal' })
    await vi.waitFor(() => {
      expect(recordPetFeeding).toHaveBeenCalledWith(
        { petId: 'avenlo-pet', treat: 'meal', sessionId: SessionId('sess-feed-root') },
        undefined,
        undefined,
        undefined,
        expect.any(AbortSignal),
      )
    })

    // 4. Manual bubble sleep is not immediately woken by subsequent syncSoftSleep triggers
    f.emit({ type: 'bubble-action', petId: 'avenlo-pet', generation: 2, actionId: 'sleep' })
    await vi.waitFor(() => {
      expect(f.desktop.command).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'soft-sleep',
        petId: 'avenlo-pet',
        generation: 2,
        sleeping: true,
      }))
    })
    vi.mocked(f.desktop.command).mockClear()
    for (const sub of f.collectionStreams) {
      sub.push({
        revision: 3,
        pets: [
          { petId: 'avenlo-pet', name: '胖橘鱼再改名', placement: f.alpha.placement },
          { petId: 'pet-cat', name: '小猫', placement: f.beta.placement },
        ],
      })
    }
    await vi.waitFor(() => {
      expect(f.desktop.command).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'companion-state',
        petId: 'avenlo-pet',
        petName: '胖橘鱼再改名',
      }))
    })
    expect(f.desktop.command).not.toHaveBeenCalledWith(expect.objectContaining({
      kind: 'soft-sleep',
      petId: 'avenlo-pet',
      sleeping: false,
    }))
  } finally {
    await f.ctx.fiber.dispose()
  }
})

it('propagates persona silent flag in companion-state independently from vibePreset', async () => {
  const f = await multiFixture()
  f.alpha.renderer.ready = true
  f.alpha.profile.startupGreeting = { enabled: false, mode: 'off' }
  f.alpha.profile.proactiveChat = { enabled: true, vibePreset: 'normal-buddy', voiceEnabled: true }
  let exprSub: Subscription<{ silent: boolean; moodLabel?: string }> | undefined
  f.ctx.provide('remote:avenloCompanion', {
    watchExpression: (signal: AbortSignal) => {
      const s = stream<{ silent: boolean; moodLabel?: string }>(signal, { silent: false, moodLabel: '初始' })
      exprSub = s.subscription
      return s.iterator
    },
  } as never)

  try {
    await f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await flushFrames()
    await activateWhisperPets(f)

    exprSub?.push({ silent: true, moodLabel: '专注中' })
    await vi.waitFor(() => {
      const latest = vi.mocked(f.desktop.command).mock.calls
        .map(([cmd]) => cmd)
        .filter((cmd): cmd is Extract<typeof cmd, { kind: 'companion-state' }> => cmd.kind === 'companion-state' && cmd.petId === 'avenlo-pet')
        .at(-1)
      expect(latest?.silent).toBe(true)
      expect(latest?.vibePreset).toBe('normal-buddy')
    })

    exprSub?.push({ silent: false, moodLabel: '轻松' })
    await vi.waitFor(() => {
      const latest = vi.mocked(f.desktop.command).mock.calls
        .map(([cmd]) => cmd)
        .filter((cmd): cmd is Extract<typeof cmd, { kind: 'companion-state' }> => cmd.kind === 'companion-state' && cmd.petId === 'avenlo-pet')
        .at(-1)
      expect(latest?.silent).toBe(false)
      expect(latest?.vibePreset).toBe('normal-buddy')
    })
  } finally {
    await f.ctx.fiber.dispose()
  }
})

it('wires owner.recordNoticeFeedback through mountPetUi scopedRemote on proactive-* bubble dismiss', async () => {
  const f = await multiFixture()
  f.alpha.renderer.ready = true
  f.alpha.profile.startupGreeting = { enabled: false, mode: 'off' }
  const recordNoticeFeedback = vi.fn(async () => ({
    ok: true as const,
    value: { ok: true, kind: 'ambient-checkin', cooldownMultiplier: 1.5, consecutiveNegative: 1 },
  }))
  Object.assign(f.owner, { recordNoticeFeedback })
  try {
    await f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await flushFrames()
    await activateWhisperPets(f)

    f.emit({
      type: 'bubble-action',
      petId: 'avenlo-pet',
      generation: 2,
      actionId: 'dismiss',
      noticeId: 'proactive-tierb-ambient-checkin-mount-1',
    })
    await vi.waitFor(() => {
      expect(recordNoticeFeedback).toHaveBeenCalledWith(
        {
          outcome: 'dismissed',
          noticeId: 'proactive-tierb-ambient-checkin-mount-1',
        },
        expect.any(AbortSignal),
      )
    })
  } finally {
    await f.ctx.fiber.dispose()
  }
})

it('prefills main composer via conversation.input.requestDraftInitialization instead of mutating Lexical DOM directly', async () => {
  const f = await multiFixture()
  f.alpha.renderer.ready = true
  f.alpha.profile.startupGreeting = { enabled: false, mode: 'off' }
  const binding = { ctx: { id: 'lexical-scope' } }
  const focus = vi.fn()
  const requestDraftInitialization = vi.fn(() => 'applied')
  const using = vi.fn(async (_id: string, _opts: { source: string }, fn: (ref: { binding: typeof binding }) => Promise<void>) => {
    await fn({ binding })
  })
  Object.assign(f.ctx.sessions, { using })
  f.ctx.provide('conversation', {
    input: {
      requestDraftInitialization,
      for: () => ({ focus }),
    },
  })
  try {
    await f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await flushFrames()
    await activateWhisperPets(f)

    f.emit({
      type: 'bubble-action',
      petId: 'avenlo-pet',
      generation: 2,
      actionId: 'open-session',
      sessionId: SessionId('s-lexical-1'),
      draft: '请帮我继续分析这个错误',
    })
    await vi.waitFor(() => {
      expect(using).toHaveBeenCalledWith('s-lexical-1', { source: 'avenloPet' }, expect.any(Function))
      expect(requestDraftInitialization).toHaveBeenCalledWith(binding, {
        prompt: '请帮我继续分析这个错误',
        whenDraftExists: 'keep',
      })
    })
    expect(focus).toHaveBeenCalledOnce()
  } finally {
    await f.ctx.fiber.dispose()
  }
})

it('queries document-relative voice settings for PTT, blocks missing key when not ready, and allows keyless ready openai-compatible voice', async () => {
  const f = await multiFixture()
  f.alpha.renderer.ready = true
  f.alpha.profile.startupGreeting = { enabled: false, mode: 'off' }
  const transcribeSpeech = vi.fn(async () => ({ ok: true as const, value: '你好' }))
  Object.assign(f.owner, { transcribeSpeech })
  const stopRec = vi.fn(async () => 'AQID')
  const cancelRec = vi.fn()
  const recordUtterance = vi.fn(async () => ({ stop: stopRec, cancel: cancelRec }))
  Object.assign(f.voice, { recordUtterance })

  let settingsPayload: Record<string, unknown> = { hasKey: false }
  const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => ({
    ok: true,
    json: async () => settingsPayload,
  }))
  vi.stubGlobal('window', {
    location: { origin: 'http://127.0.0.1:4173' },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })
  vi.stubGlobal('document', {
    baseURI: 'http://127.0.0.1:4173/subpath/',
  })
  vi.stubGlobal('fetch', fetchMock)

  try {
    await f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await flushFrames()
    await activateWhisperPets(f)

    // 1. { hasKey: false } with ready undefined -> blocks PTT with webPttNeedsBailianKey
    f.emit({ type: 'bubble-action', petId: 'avenlo-pet', generation: 2, actionId: 'voice-reply' })
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:4173/subpath/plugins/avenlo-voice/settings',
        expect.objectContaining({ credentials: 'same-origin' }),
      )
      expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
        petId: 'avenlo-pet',
        text: en.webPttNeedsBailianKey,
      }))
    })
    expect(recordUtterance).not.toHaveBeenCalled()

    // 2. Keyless local loopback openai-compatible server ({ provider, ready: true, hasKey: false }) -> allows recording
    settingsPayload = { provider: 'openai-compatible', ready: true, hasKey: false }
    f.emit({ type: 'bubble-action', petId: 'avenlo-pet', generation: 2, actionId: 'voice-reply' })
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(recordUtterance).toHaveBeenCalledOnce()
      expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
        petId: 'avenlo-pet',
        actionHint: 'listen',
      }))
    })
  } finally {
    vi.unstubAllGlobals()
    await f.ctx.fiber.dispose()
  }
})

it('P1-6: retryCollection clears pre-activation desktopError and restarts a bridge that failed desktop.open', async () => {
  const f = await multiFixture()
  f.failOpen.add('pet-cat')
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
    await fiber; await flush()
    expect(f.desktopError()).toBe(true)

    // Activate alpha; cat still failed pre-activation so desktopError remains true.
    f.emit({ type: 'ready', petId: 'avenlo-pet', generation: 2 }); await flush()
    f.emit({ type: 'prepared', petId: 'avenlo-pet', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', petId: 'avenlo-pet', generation: 2, requestId: 'resume:1', appearanceRevision: 1 }); await flush()
    expect(f.desktopError()).toBe(true)

    // Fix native open failure and click retryCollection -> clears desktopError and retries cat cleanly.
    f.failOpen.delete('pet-cat')
    const catOpensBefore = vi.mocked(f.desktop.open).mock.calls.filter(([req]) => req.petId === 'pet-cat').length
    f.retryCollection()
    await flush()
    expect(f.desktopError()).toBe(false)
    const catOpensAfter = vi.mocked(f.desktop.open).mock.calls.filter(([req]) => req.petId === 'pet-cat').length
    expect(catOpensAfter).toBeGreaterThan(catOpensBefore)
    await fiber.dispose()
  } finally {
    await f.ctx.fiber.dispose()
  }
})
