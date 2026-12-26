import { expect, it, vi } from 'vitest'
import type { PetView, ReminderVersion } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PetDesktopApi, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { createReminderTargets, startTodoReminderClient } from '../src/client/todo-reminder-client.ts'
import { reminderText, spanText } from '../src/client/todo-policy.ts'
import { en } from '../src/client/locales.ts'

function stubDesktop(notice: PetDesktopApi['notice'], subscribe: PetDesktopApi['subscribe']): PetDesktopApi {
  return {
    open: async ({ generation }) => ({ generation }),
    hide: async () => {},
    present: async () => {},
    activate: async () => {},
    discard: async () => {},
    command: async () => {},
    notice,
    subscribe,
  }
}

it('requires the matching visible receipt before marking and awaits audio playback', async () => {
  let listener!: (event: PetDesktopEvent) => void
  const notice = vi.fn<PetDesktopApi['notice']>(async () => {})
  const desktop = stubDesktop(notice, (callback) => { listener = callback; return () => {} })
  const confirm = vi.fn(async () => true), synthesize = vi.fn(async () => 'AAA='), play = vi.fn(async () => {})
  const client = startTodoReminderClient({ desktop, target: () => ({ petId: 'a', ownerToken: 'owner', generation: 1 }),
    list: async () => [{ id: 't', text: '测试', dueAt: Date.now() - 1000, done: false, createdAt: Date.now() - 5000, updatedAt: 1, completedAt: null, lastRemindedAt: null }],
    acquire: async version => ({ ...version, token: 'synthetic', expiresAt: Date.now() + 60_000 }), validate: async () => true, release: async () => true,
    confirm, synthesize, canPlayVoice: () => true, subscribeVoice: () => () => {}, play, onError: (error) => { throw error } })
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(notice).toHaveBeenCalledTimes(1)
  const request = notice.mock.calls[0]![0].reminder!
  expect(confirm).not.toHaveBeenCalled()
  listener({ type: 'reminder-receipt', petId: 'a', ownerToken: 'wrong', generation: 1, requestId: request.requestId, displayed: true })
  await Promise.resolve()
  expect(confirm).not.toHaveBeenCalled()
  listener({ type: 'reminder-receipt', petId: 'a', ownerToken: 'owner', generation: 1, requestId: request.requestId, displayed: true })
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(confirm).toHaveBeenCalledTimes(1)
  expect(synthesize).toHaveBeenCalledTimes(1)
  expect(play).toHaveBeenCalledTimes(1)
  client.dispose()
})

it('uses one native notification for a hidden pet and only confirms after a real display receipt', async () => {
  const notice = vi.fn<PetDesktopApi['notice']>(async () => {})
  const shown = Promise.withResolvers<boolean>()
  const reminderAttention = vi.fn(() => shown.promise)
  const desktop = { ...stubDesktop(notice, () => () => {}), reminderAttention }
  const confirm = vi.fn(async () => true), acquire = vi.fn(async (version: ReminderVersion) => ({
    ...version, token: 'synthetic', expiresAt: Date.now() + 60_000,
  }))
  const synthesize = vi.fn(async () => 'AAA=')
  const client = startTodoReminderClient({ desktop, target: () => undefined, systemTarget: () => 'owner',
    list: async () => [{ id: 't', text: '合成待办', dueAt: Date.now() - 1000, done: false,
      createdAt: Date.now() - 5000, updatedAt: 1, completedAt: null, lastRemindedAt: null }],
    acquire, validate: async () => true, release: async () => true, confirm, synthesize,
    canPlayVoice: () => true, subscribeVoice: () => () => {}, onError: () => {},
  })
  try {
    await vi.waitFor(() => { expect(reminderAttention).toHaveBeenCalledOnce() })
    expect(reminderAttention).toHaveBeenCalledWith(expect.objectContaining({ action: 'show', ownerToken: 'owner' }))
    expect(acquire).toHaveBeenCalledOnce()
    expect(notice).not.toHaveBeenCalled()
    expect(confirm).not.toHaveBeenCalled()
    shown.resolve(true)
    await vi.waitFor(() => { expect(confirm).toHaveBeenCalledOnce() })
    expect(synthesize).not.toHaveBeenCalled()
  } finally { client.dispose() }
})

it('releases the todo lease when the native notification is unconfirmed', async () => {
  const notice = vi.fn<PetDesktopApi['notice']>(async () => {})
  const release = vi.fn(async () => true), confirm = vi.fn(async () => true)
  const desktop = { ...stubDesktop(notice, () => () => {}), reminderAttention: vi.fn(async () => false) }
  const client = startTodoReminderClient({ desktop, target: () => undefined, systemTarget: () => 'owner',
    list: async () => [{ id: 't', text: '合成待办', dueAt: Date.now() - 1000, done: false,
      createdAt: Date.now() - 5000, updatedAt: 1, completedAt: null, lastRemindedAt: null }],
    acquire: async version => ({ ...version, token: 'synthetic', expiresAt: Date.now() + 60_000 }),
    validate: async () => true, release, confirm, onError: () => {},
  })
  try {
    await vi.waitFor(() => { expect(release).toHaveBeenCalledOnce() })
    expect(confirm).not.toHaveBeenCalled()
    expect(notice).not.toHaveBeenCalled()
  } finally { client.dispose() }
})

it('skips native display if the claimed todo version has become stale', async () => {
  const reminderAttention = vi.fn(async () => true)
  const desktop = { ...stubDesktop(vi.fn(), () => () => {}), reminderAttention }
  const release = vi.fn(async () => true), confirm = vi.fn(async () => true)
  const client = startTodoReminderClient({ desktop, target: () => undefined, systemTarget: () => 'owner',
    list: async () => [{ id: 't', text: '合成待办', dueAt: Date.now() - 1000, done: false,
      createdAt: Date.now() - 5000, updatedAt: 1, completedAt: null, lastRemindedAt: null }],
    acquire: async version => ({ ...version, token: 'synthetic', expiresAt: Date.now() + 60_000 }),
    validate: async () => false, release, confirm, onError: () => {},
  })
  try {
    await vi.waitFor(() => { expect(release).toHaveBeenCalledOnce() })
    expect(reminderAttention).not.toHaveBeenCalled()
    expect(confirm).not.toHaveBeenCalled()
  } finally { client.dispose() }
})

it('cancels a pending display when the matching renderer closes', async () => {
  let listener!: (event: PetDesktopEvent) => void
  const notice = vi.fn<PetDesktopApi['notice']>(async () => {})
  const desktop = stubDesktop(notice, (callback) => { listener = callback; return () => {} })
  const confirm = vi.fn(async () => true), synthesize = vi.fn(async () => 'AAA=')
  const client = startTodoReminderClient({ desktop, target: () => ({ petId: 'a', ownerToken: 'owner', generation: 1 }),
    list: async () => [{ id: 't', text: '测试', dueAt: Date.now() - 1000, done: false, createdAt: Date.now() - 5000, updatedAt: 1, completedAt: null, lastRemindedAt: null }],
    acquire: async version => ({ ...version, token: 'synthetic', expiresAt: Date.now() + 60_000 }), validate: async () => true, release: async () => true,
    confirm, synthesize, canPlayVoice: () => false, onError: () => {} })
  await new Promise(resolve => setTimeout(resolve, 20))
  const request = notice.mock.calls[0]![0].reminder!
  listener({ type: 'closed', petId: 'a', ownerToken: 'owner', generation: 1 })
  listener({ type: 'reminder-receipt', petId: 'a', ownerToken: 'owner', generation: 1, requestId: request.requestId, displayed: true })
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(confirm).not.toHaveBeenCalled()
  expect(synthesize).not.toHaveBeenCalled()
  expect(notice).toHaveBeenCalledWith(expect.objectContaining({ reminder: { action: 'cancel', requestId: request.requestId } }))
  client.dispose()
})

it('stops only reminder audio when a call begins after display confirmation', async () => {
  let listener!: (event: PetDesktopEvent) => void, activityListener!: () => void
  let idle = true, aborted = false
  const notice = vi.fn<PetDesktopApi['notice']>(async () => {})
  const desktop = stubDesktop(notice, (callback) => { listener = callback; return () => {} })
  const confirm = vi.fn(async () => true), outcomes: string[] = []
  const client = startTodoReminderClient({ desktop, target: () => ({ petId: 'a', ownerToken: 'owner', generation: 1 }),
    list: async () => [{ id: 't', text: '测试', dueAt: Date.now() - 1000, done: false, createdAt: Date.now() - 5000, updatedAt: 1, completedAt: null, lastRemindedAt: null }],
    acquire: async version => ({ ...version, token: 'synthetic', expiresAt: Date.now() + 60_000 }), validate: async () => true, release: async () => true,
    confirm, synthesize: async () => 'AAA=', canPlayVoice: () => idle,
    subscribeVoice: (callback) => { activityListener = callback; return () => {} },
    play: async (_pcm, signal) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => { aborted = true; reject(new Error('test: reminder aborted', { cause: signal.reason })) }, { once: true }) }),
    onVoiceOutcome: value => outcomes.push(value), onError: () => {} })
  await new Promise(resolve => setTimeout(resolve, 20))
  const request = notice.mock.calls[0]![0].reminder!
  listener({ type: 'reminder-receipt', petId: 'a', ownerToken: 'owner', generation: 1, requestId: request.requestId, displayed: true })
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(confirm).toHaveBeenCalledTimes(1)
  idle = false; activityListener()
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(aborted).toBe(true)
  expect(outcomes).toEqual(['failed'])
  expect(confirm).toHaveBeenCalledTimes(1)
  client.dispose()
})

it('aborts pending AudioContext resume and closes the context without waiting for resume', async () => {
  const close = vi.fn(async () => {}), start = vi.fn()
  class FakeAudioContext {
    destination = {}
    createBuffer() { return { getChannelData: () => new Float32Array(1) } }
    createBufferSource() { return { connect: () => {}, start, stop: () => {}, buffer: null } }
    resume() { return new Promise<void>(() => {}) }
    close() { return close() }
  }
  vi.stubGlobal('AudioContext', FakeAudioContext)
  try {
    const { playReminderPcm } = await import('../src/client/todo-reminder-client.ts')
    const controller = new AbortController(), pending = playReminderPcm('AAA=', controller.signal)
    controller.abort(new Error('call started'))
    await expect(pending).rejects.toThrow('call started')
    expect(close).toHaveBeenCalledTimes(1)
    expect(start).not.toHaveBeenCalled()
  } finally { vi.unstubAllGlobals() }
})

it('only signals mouth animation after audio actually starts', async () => {
  let resumeAudio!: () => void
  const resumed = new Promise<void>((resolve) => { resumeAudio = resolve })
  const source = { buffer: null, onended: () => {}, connect: () => {}, start: vi.fn(), stop: vi.fn() }
  class FakeAudioContext {
    state = 'running'
    destination = {}
    createBuffer() { return { getChannelData: () => new Float32Array(1) } }
    createBufferSource() { return source }
    resume() { return resumed }
    close() { return Promise.resolve() }
  }
  const onPlaybackStart = vi.fn(() => { expect(source.start).toHaveBeenCalledOnce() })
  vi.stubGlobal('AudioContext', FakeAudioContext)
  try {
    const { playReminderPcm } = await import('../src/client/todo-reminder-client.ts')
    const pending = playReminderPcm('AAA=', new AbortController().signal, onPlaybackStart)
    expect(onPlaybackStart).not.toHaveBeenCalled()
    resumeAudio()
    await vi.waitFor(() =>{  expect(source.start).toHaveBeenCalledOnce() })
    source.onended()
    await pending
    expect(onPlaybackStart).toHaveBeenCalledOnce()
  } finally { vi.unstubAllGlobals() }
})

it.each(['pending', 'suspended'])('bounds a %s audio resume and closes the context without starting', async (resume) => {
  vi.useFakeTimers()
  const close = vi.fn(async () => {}), start = vi.fn()
  class FakeAudioContext {
    state = 'suspended'
    destination = {}
    createBuffer() { return { getChannelData: () => new Float32Array(1) } }
    createBufferSource() { return { connect: () => {}, start, stop: () => {}, buffer: null } }
    resume() { return resume === 'pending' ? new Promise<void>(() => {}) : Promise.resolve() }
    close() { return close() }
  }
  vi.stubGlobal('AudioContext', FakeAudioContext)
  const controller = new AbortController()
  try {
    const { playReminderPcm } = await import('../src/client/todo-reminder-client.ts')
    const settled = playReminderPcm('AAA=', controller.signal).then(() => 'started', (error: unknown) => error)
    await vi.advanceTimersByTimeAsync(3000)
    const outcome = await Promise.race([settled, Promise.resolve('still pending')])
    expect(outcome).toBeInstanceOf(Error)
    expect(outcome).toHaveProperty('message', expect.stringMatching(/audio context (resume timed out|did not start)/i))
    expect(close).toHaveBeenCalledOnce()
    expect(start).not.toHaveBeenCalled()
  } finally { controller.abort(); vi.useRealTimers(); vi.unstubAllGlobals() }
})

it('reports measured audio intensity only during PCM playback', async () => {
  vi.useFakeTimers()
  const source = { buffer: null, onended: () => {}, connect: () => {}, start: vi.fn(), stop: vi.fn() }
  let amplitude = 0.25
  class FakeAudioContext {
    state = 'running'
    destination = {}
    createBuffer() { return { getChannelData: () => new Float32Array(1) } }
    createBufferSource() { return source }
    createAnalyser() {
      return { fftSize: 32, connect: () => {}, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(amplitude) }
    }
    resume() { return Promise.resolve() }
    close() { return Promise.resolve() }
  }
  vi.stubGlobal('AudioContext', FakeAudioContext)
  const samples: number[] = []
  try {
    const { playReminderPcm } = await import('../src/client/todo-reminder-client.ts')
    const pending = playReminderPcm('AAA=', new AbortController().signal, undefined, (level) => { samples.push(level) })
    await vi.advanceTimersByTimeAsync(36)
    amplitude = 0.004
    await vi.advanceTimersByTimeAsync(36)
    amplitude = 0.75
    await vi.advanceTimersByTimeAsync(36)
    expect(samples).toHaveLength(3)
    expect(samples[0]).toBeGreaterThan(0.75)
    expect(samples[0]).toBeLessThan(1)
    expect(samples[1]).toBe(0)
    expect(samples[2]).toBe(1)
    source.onended()
    await pending
    await vi.advanceTimersByTimeAsync(300)
    expect(samples).toHaveLength(3)
  } finally { vi.useRealTimers(); vi.unstubAllGlobals() }
})

it('reports 36ms noise-gated compressed RMS intensity during streaming PCM playback', async () => {
  vi.useFakeTimers()
  interface FakeStreamSource {
    buffer: null
    onended: (() => void) | null
    connect: () => void
    disconnect: () => void
    start: ReturnType<typeof vi.fn>
    stop: ReturnType<typeof vi.fn>
  }
  const sources: FakeStreamSource[] = []
  let amplitude = 0.25
  class FakeAudioContext {
    state = 'running'
    currentTime = 0
    destination = {}
    createBuffer(_channels: number, length: number) {
      return { duration: length / 24_000, getChannelData: () => new Float32Array(length) }
    }
    createBufferSource() {
      const src = { buffer: null, onended: null, connect: () => {}, disconnect: () => {}, start: vi.fn(), stop: vi.fn() }
      sources.push(src)
      return src
    }
    createAnalyser() {
      return {
        fftSize: 32,
        connect: () => {},
        disconnect: () => {},
        getFloatTimeDomainData: (samples: Float32Array) => samples.fill(amplitude),
      }
    }
    resume() { return Promise.resolve() }
    close() { return Promise.resolve() }
  }
  vi.stubGlobal('AudioContext', FakeAudioContext)
  const samples: number[] = []
  const started = vi.fn()
  async function* chunks(): AsyncIterable<string> {
    yield 'AAA='
  }
  try {
    const { playReminderPcmStream } = await import('../src/client/todo-reminder-client.ts')
    const pending = playReminderPcmStream(chunks(), new AbortController().signal, started, (level) => { samples.push(level) })
    await vi.advanceTimersByTimeAsync(36)
    amplitude = 0.004
    await vi.advanceTimersByTimeAsync(36)
    amplitude = 0.75
    await vi.advanceTimersByTimeAsync(36)
    expect(started).toHaveBeenCalledOnce()
    expect(samples).toHaveLength(3)
    expect(samples[0]).toBeGreaterThan(0.75)
    expect(samples[0]).toBeLessThan(1)
    expect(samples[1]).toBe(0)
    expect(samples[2]).toBe(1)
    sources[0]?.onended?.()
    await pending
    await vi.advanceTimersByTimeAsync(200)
    expect(samples).toHaveLength(3)
  } finally { vi.useRealTimers(); vi.unstubAllGlobals() }
})

it('releases the lease and ignores expired renderer acknowledgements', async () => {
  let listener!: (event: PetDesktopEvent) => void
  const notice = vi.fn<PetDesktopApi['notice']>(async () => {})
  const desktop = stubDesktop(notice, (callback) => { listener = callback; return () => {} })
  const confirm = vi.fn(async () => true), release = vi.fn(async () => true)
  const client = startTodoReminderClient({ desktop, target: () => ({ petId: 'a', ownerToken: 'owner', generation: 1 }),
    list: async () => [{ id: 't', text: '测试', dueAt: Date.now() - 1000, done: false, createdAt: Date.now() - 5000, updatedAt: 1, completedAt: null, lastRemindedAt: null }],
    acquire: async version => ({ ...version, token: 'synthetic', expiresAt: Date.now() - 1 }), validate: async () => true,
    release, confirm, onError: () => {} })
  await new Promise(resolve => setTimeout(resolve, 20))
  const request = notice.mock.calls[0]![0].reminder!
  listener({ type: 'reminder-receipt', petId: 'a', ownerToken: 'owner', generation: 1, requestId: request.requestId, displayed: true })
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(confirm).not.toHaveBeenCalled()
  expect(release).toHaveBeenCalledTimes(1)
  client.dispose()
})

it('prepares only the selected due item and concurrent clients share one lease', async () => {
  const listeners: ((event: PetDesktopEvent) => void)[] = []
  const notice = vi.fn<PetDesktopApi['notice']>(async () => {})
  const desktop = stubDesktop(notice, (callback) => { listeners.push(callback); return () => {} })
  const release = vi.fn(async () => { held = false; return true })
  let held = false
  const acquire = vi.fn(async (version: { id: string; updatedAt: number; lastRemindedAt: number | null }) => {
    if (held) return null
    held = true
    return { ...version, token: 'synthetic', expiresAt: Date.now() + 60_000 }
  })
  const options = { desktop, target: () => ({ petId: 'a', ownerToken: 'owner', generation: 1 }),
    list: async () => [{ id: 't', text: '测试', dueAt: Date.now() - 1000, done: false, createdAt: Date.now() - 5000, updatedAt: 1, completedAt: null, lastRemindedAt: null }],
    acquire, validate: async () => true, release, confirm: async () => true, onError: () => {} }
  const a = startTodoReminderClient(options), b = startTodoReminderClient(options)
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(acquire).toHaveBeenCalledTimes(2)
  expect(notice).toHaveBeenCalledTimes(1)
  a.dispose(); b.dispose()
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(release).toHaveBeenCalledTimes(1)
})

it('prefers the selected pet, falls back to another visible awake pet and fences stale generations', () => {
  const targets = createReminderTargets()
  const frame = (generation: number, enabled = true): PetView => ({
    enabled, profile: { notifications: true }, renderer: { generation, ready: true },
  }) as PetView
  const event = (petId: string, generation: number, visible: boolean, sleeping: boolean) => {
    targets.event({ type: 'visibility-state', petId, ownerToken: 'owner', generation, visible })
    targets.event({ type: 'sleep-state', petId, ownerToken: 'owner', generation, sleeping })
  }
  targets.frame('a', 'owner', frame(1)); targets.frame('b', 'owner', frame(2))
  event('a', 1, true, false); event('b', 2, true, false)
  expect(targets.select('a', 'owner')?.petId).toBe('a')
  event('a', 1, false, false)
  expect(targets.select('a', 'owner')?.petId).toBe('b')
  event('a', 1, true, true)
  expect(targets.select('a', 'owner')?.petId).toBe('b')
  targets.frame('b', 'owner', frame(3))
  expect(targets.select('a', 'owner')).toBeUndefined()
  event('b', 2, true, false)
  expect(targets.select('a', 'owner')).toBeUndefined()
  event('b', 3, true, false)
  expect(targets.select('a', 'owner')?.generation).toBe(3)
  targets.frame('b', 'owner', frame(3, false))
  expect(targets.select('a', 'owner')).toBeUndefined()
})

it('retains notification permission after the window hides without treating stale renderer events as visual delivery', () => {
  const targets = createReminderTargets()
  const view = { enabled: true, profile: { notifications: true }, renderer: { generation: 1, ready: true } } as PetView
  targets.frame('a', 'owner', view)
  targets.event({ type: 'visibility-state', petId: 'a', ownerToken: 'owner', generation: 1, visible: true })
  targets.event({ type: 'sleep-state', petId: 'a', ownerToken: 'owner', generation: 1, sleeping: true })
  expect(targets.systemOwner('owner')).toBeUndefined()
  targets.event({ type: 'closed', petId: 'a', ownerToken: 'owner', generation: 1 })
  targets.event({ type: 'visibility-state', petId: 'a', ownerToken: 'owner', generation: 1, visible: true })
  targets.event({ type: 'sleep-state', petId: 'a', ownerToken: 'owner', generation: 1, sleeping: false })
  expect(targets.select('a', 'owner')).toBeUndefined()
  expect(targets.systemOwner('owner')).toBe('owner')
  expect(targets.systemOwner('old-owner')).toBeUndefined()
  targets.frame('a', 'owner', { ...view, enabled: false, profile: { ...view.profile, notifications: false } })
  expect(targets.systemOwner('owner')).toBeUndefined()
})

it('delivers a due reminder to another pet when the selected one is hidden', async () => {
  const targets = createReminderTargets(), listeners: ((event: PetDesktopEvent) => void)[] = []
  const frame = { enabled: true, profile: { notifications: true }, renderer: { generation: 1, ready: true } } as PetView
  for (const petId of ['a', 'b']) {
    targets.frame(petId, 'owner', frame)
    targets.event({ type: 'visibility-state', petId, ownerToken: 'owner', generation: 1, visible: petId === 'b' })
    targets.event({ type: 'sleep-state', petId, ownerToken: 'owner', generation: 1, sleeping: false })
  }
  const notice = vi.fn<PetDesktopApi['notice']>(async () => {})
  const desktop = stubDesktop(notice, (callback) => { listeners.push(callback); return () => {} })
  const confirm = vi.fn(async () => true)
  const client = startTodoReminderClient({ desktop, target: () => targets.select('a', 'owner'), available: target => targets.valid(target),
    list: async () => [{ id: 't', text: '测试', dueAt: Date.now() - 1000, done: false, createdAt: Date.now() - 5000, updatedAt: 1, completedAt: null, lastRemindedAt: null }],
    acquire: async version => ({ ...version, token: 'test', expiresAt: Date.now() + 60000 }), validate: async () => true, release: async () => true, confirm, onError: () => {} })
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(notice.mock.calls[0]?.[0].petId).toBe('b')
  const request = notice.mock.calls[0]![0].reminder!
  targets.event({ type: 'visibility-state', petId: 'a', ownerToken: 'owner', generation: 1, visible: true })
  expect(targets.select('a', 'owner')?.petId).toBe('a')
  for (const listener of listeners) listener({ type: 'reminder-receipt', petId: 'b', ownerToken: 'owner', generation: 1, requestId: request.requestId, displayed: true })
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(confirm).toHaveBeenCalledTimes(1)
  client.dispose()
})

it('formats todo reminder spans and messages via locale templates with zh fallback and custom translator', async () => {
  const enTranslate = (key: keyof typeof en, params: Record<string, string | number>) =>
    en[key].replace(/\{(\w+)\}/gu, (_match, name: string) => String(params[name] ?? ''))
  expect(spanText(25 * 60_000)).toBe('25分钟')
  expect(spanText(3 * 3600_000)).toBe('3小时')
  expect(spanText(2 * 86400_000)).toBe('2天')
  expect(spanText(25 * 60_000, enTranslate)).toBe('25 min')
  expect(spanText(3 * 3600_000, enTranslate)).toBe('3 hr')
  expect(spanText(2 * 86400_000, enTranslate)).toBe('2 d')

  const baseTodo = {
    id: 't1',
    text: '喝水休息',
    dueAt: 100_000,
    done: false,
    createdAt: 0,
    updatedAt: 1,
    completedAt: null,
    lastRemindedAt: null,
  }
  expect(reminderText(baseTodo, 100_500)).toBe('「喝水休息」到点啦，记得处理')
  expect(reminderText(baseTodo, 100_500, enTranslate)).toBe('“喝水休息” is due now')
  expect(reminderText(baseTodo, 100_000 + 10 * 60_000, enTranslate)).toBe('“喝水休息” is overdue by 10 min')
  expect(reminderText({ ...baseTodo, dueAt: 100_000 + 15 * 60_000 }, 100_000, enTranslate)).toBe('“喝水休息” is due in 15 min')

  const notice = vi.fn<PetDesktopApi['notice']>(async () => {})
  const desktop = stubDesktop(notice, () => () => {})
  const client = startTodoReminderClient({
    desktop,
    target: () => ({ petId: 'a', ownerToken: 'owner', generation: 1 }),
    list: async () => [{ ...baseTodo, dueAt: Date.now() - 500 }],
    acquire: async version => ({ ...version, token: 'synthetic', expiresAt: Date.now() + 60_000 }),
    validate: async () => true,
    release: async () => true,
    confirm: async () => true,
    formatReminder: (todo, snapshot) => reminderText(todo, snapshot, enTranslate),
    onError: (error) => { throw error },
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(notice).toHaveBeenCalledWith(expect.objectContaining({ text: '“喝水休息” is due now' }))
  client.dispose()
})

it('reuses a single shared AudioContext across playbacks, disconnects nodes, and rebuilds when closed', async () => {
  let ctorCalls = 0
  const closeCalls = vi.fn(async () => {})
  const sourceDisconnect = vi.fn()
  const analyzerDisconnect = vi.fn()
  const sources: { onended: (() => void) | null }[] = []
  const instances: { state: string }[] = []

  class ReusableFakeAudioContext {
    state = 'running'
    destination = {}
    constructor(_options?: AudioContextOptions) {
      ctorCalls += 1
      instances.push(this)
    }
    createBuffer() {
      return { getChannelData: () => new Float32Array(1) }
    }
    createBufferSource() {
      const node = {
        buffer: null,
        onended: null as (() => void) | null,
        connect: () => {},
        disconnect: sourceDisconnect,
        start: () => { queueMicrotask(() => { node.onended?.() }) },
        stop: () => {},
      }
      sources.push(node)
      return node
    }
    createAnalyser() {
      return {
        fftSize: 32,
        connect: () => {},
        disconnect: analyzerDisconnect,
        getFloatTimeDomainData: (samples: Float32Array) => samples.fill(0),
      }
    }
    resume() { return Promise.resolve() }
    close() {
      this.state = 'closed'
      return closeCalls()
    }
  }

  vi.stubGlobal('AudioContext', ReusableFakeAudioContext)
  const { playReminderPcm, resetReminderAudioContext } = await import('../src/client/todo-reminder-client.ts')
  try {
    await resetReminderAudioContext()
    const signal = new AbortController().signal
    await playReminderPcm('AAA=', signal, undefined, () => {})
    await playReminderPcm('AAA=', signal, undefined, () => {})
    expect(ctorCalls).toBe(1)
    expect(closeCalls).not.toHaveBeenCalled()
    expect(sourceDisconnect).toHaveBeenCalledTimes(2)
    expect(analyzerDisconnect).toHaveBeenCalledTimes(2)
    expect(sources.every(item => item.onended === null)).toBe(true)

    const firstInstance = instances[0]
    if (firstInstance === undefined) throw new Error('expected shared AudioContext instance')
    firstInstance.state = 'closed'
    await playReminderPcm('AAA=', signal)
    expect(ctorCalls).toBe(2)
    expect(closeCalls).not.toHaveBeenCalled()

    await resetReminderAudioContext()
    expect(closeCalls).toHaveBeenCalledTimes(1)
  } finally {
    await resetReminderAudioContext()
    vi.unstubAllGlobals()
  }
})

it('starts streaming playback immediately on first PCM chunk before stream ends and stops queued sources on abort', async () => {
  const scheduled: {
    startAt: number
    ended: (() => void) | null
    stop: ReturnType<typeof vi.fn>
    disconnect: ReturnType<typeof vi.fn>
  }[] = []
  let releaseSecond!: () => void
  const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve })

  class StreamingFakeAudioContext {
    state = 'running'
    currentTime = 1.5
    destination = {}
    createBuffer(_channels: number, length: number, sampleRate: number) {
      return {
        duration: length / sampleRate,
        getChannelData: () => new Float32Array(length),
      }
    }
    createBufferSource() {
      const node = {
        buffer: null,
        onended: null as (() => void) | null,
        connect: () => {},
        disconnect: vi.fn(),
        stop: vi.fn(),
        start: (when = 0) => {
          scheduled.push({ startAt: when, ended: () => { node.onended?.() }, stop: node.stop, disconnect: node.disconnect })
        },
      }
      return node
    }
    resume() { return Promise.resolve() }
    close() { this.state = 'closed'; return Promise.resolve() }
  }

  vi.stubGlobal('AudioContext', StreamingFakeAudioContext)
  const { playReminderPcmStream, resetReminderAudioContext } = await import('../src/client/todo-reminder-client.ts')
  try {
    await resetReminderAudioContext()
    const onPlaybackStart = vi.fn()
    async function* twoChunks() {
      yield 'AAA='
      await secondGate
      yield 'BBB='
    }
    const playPromise = playReminderPcmStream(twoChunks(), new AbortController().signal, onPlaybackStart)
    await vi.waitFor(() => { expect(onPlaybackStart).toHaveBeenCalledOnce() })
    expect(scheduled).toHaveLength(1)
    expect(scheduled[0]?.startAt).toBe(1.5)

    releaseSecond()
    await vi.waitFor(() => { expect(scheduled).toHaveLength(2) })
    expect(scheduled[1]?.startAt).toBeCloseTo(1.5 + 1 / 24_000, 6)

    for (const item of scheduled) item.ended?.()
    await playPromise

    // Aborting mid-stream stops scheduled active sources and rejects cleanly.
    const abortController = new AbortController()
    let releaseNever!: () => void
    const neverGate = new Promise<void>((resolve) => { releaseNever = resolve })
    async function* hangingStream() {
      yield 'AAA='
      await neverGate
    }
    const abortedRun = playReminderPcmStream(hangingStream(), abortController.signal)
    await vi.waitFor(() => { expect(scheduled).toHaveLength(3) })
    abortController.abort(new Error('stopped mid-stream'))
    await expect(abortedRun).rejects.toThrow('stopped mid-stream')
    expect(scheduled[2]?.stop).toHaveBeenCalledOnce()
    releaseNever()
  } finally {
    await resetReminderAudioContext()
    vi.unstubAllGlobals()
  }
})

it('installReminderAudioUnlock pre-warms suspended AudioContext once on browser gesture and skips Electron shells', async () => {
  const listeners = new Map<string, Set<EventListener>>()
  const fakeWindow = {
    addEventListener: vi.fn((type: string, fn: EventListener) => {
      const set = listeners.get(type) ?? new Set()
      set.add(fn)
      listeners.set(type, set)
    }),
    removeEventListener: vi.fn((type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn)
    }),
  }
  const resume = vi.fn(async () => {})
  const close = vi.fn(async () => {})
  let ctorCalls = 0
  class SuspendedAudioContext {
    state = 'suspended'
    resume = resume
    close = close
    constructor() { ctorCalls += 1 }
  }

  vi.stubGlobal('window', fakeWindow)
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36' })
  vi.stubGlobal('AudioContext', SuspendedAudioContext)
  const { installReminderAudioUnlock, resetReminderAudioContext } = await import('../src/client/todo-reminder-client.ts')
  try {
    await resetReminderAudioContext()
    const dispose = installReminderAudioUnlock()
    expect(ctorCalls).toBe(0)
    expect(listeners.get('pointerdown')?.size).toBe(1)
    expect(listeners.get('keydown')?.size).toBe(1)

    for (const handler of [...(listeners.get('pointerdown') ?? [])]) handler(new Event('pointerdown'))
    expect(ctorCalls).toBe(1)
    expect(resume).toHaveBeenCalledOnce()
    expect(listeners.get('pointerdown')?.size ?? 0).toBe(0)
    expect(listeners.get('keydown')?.size ?? 0).toBe(0)
    dispose()

    // Disposed before gesture: never constructs AudioContext
    await resetReminderAudioContext()
    const disposeEarly = installReminderAudioUnlock()
    disposeEarly()
    expect(listeners.get('pointerdown')?.size ?? 0).toBe(0)
    expect(ctorCalls).toBe(1)

    // Electron environment (dshDesktop present): skips browser unlock binding
    vi.stubGlobal('dshDesktop', {})
    const noopDispose = installReminderAudioUnlock()
    expect(listeners.get('pointerdown')?.size ?? 0).toBe(0)
    noopDispose()
  } finally {
    await resetReminderAudioContext()
    vi.unstubAllGlobals()
  }
})

it('emits speaking start, level, and stop desktop commands during reminder voice playback', async () => {
  const notice = vi.fn<PetDesktopApi['notice']>(async () => {})
  const command = vi.fn<PetDesktopApi['command']>(async () => {})
  let listener!: (event: PetDesktopEvent) => void
  const desktop: PetDesktopApi = {
    ...stubDesktop(notice, (callback) => { listener = callback; return () => {} }),
    command,
  }
  const client = startTodoReminderClient({
    desktop,
    target: () => ({ petId: 'a', ownerToken: 'owner', generation: 1 }),
    list: async () => [{ id: 't-voice', text: '喝口水', dueAt: Date.now() - 1000, done: false, createdAt: 1, updatedAt: 1, completedAt: null, lastRemindedAt: null }],
    acquire: async version => ({ ...version, token: 'tok', expiresAt: Date.now() + 60_000 }),
    validate: async () => true,
    confirm: async () => true,
    release: async () => true,
    canPlayVoice: () => true,
    subscribeVoice: () => () => {},
    synthesize: async () => 'AAA=',
    play: async (_pcm, _signal, onStart, onLevel) => {
      onStart?.()
      onLevel?.(0.42)
    },
    onError: () => {},
  })
  try {
    await new Promise(resolve => setTimeout(resolve, 20))
    const request = notice.mock.calls[0]?.[0]?.reminder
    if (!request) throw new Error('missing reminder notice')
    listener({ type: 'reminder-receipt', petId: 'a', ownerToken: 'owner', generation: 1, requestId: request.requestId, displayed: true })
    await vi.waitFor(() => {
      expect(command).toHaveBeenCalledWith(expect.objectContaining({ petId: 'a', generation: 1, kind: 'speaking', speaking: true }))
      expect(command).toHaveBeenCalledWith(expect.objectContaining({ petId: 'a', generation: 1, kind: 'speaking', speaking: true, level: 0.42 }))
      expect(command).toHaveBeenCalledWith(expect.objectContaining({ petId: 'a', generation: 1, kind: 'speaking', speaking: false }))
    })
  } finally {
    client.dispose()
  }
})

it('skips speaking:false command and suppresses noisy errors when disposed mid-playback', async () => {
  const notice = vi.fn<PetDesktopApi['notice']>(async () => {})
  const command = vi.fn<PetDesktopApi['command']>(async () => {})
  const onError = vi.fn()
  let listener!: (event: PetDesktopEvent) => void
  let releasePlayback!: () => void
  const desktop: PetDesktopApi = {
    ...stubDesktop(notice, (callback) => { listener = callback; return () => {} }),
    command,
  }
  const client = startTodoReminderClient({
    desktop,
    target: () => ({ petId: 'a', ownerToken: 'owner', generation: 1 }),
    list: async () => [{ id: 't-dispose', text: '喝口水', dueAt: Date.now() - 1000, done: false, createdAt: 1, updatedAt: 1, completedAt: null, lastRemindedAt: null }],
    acquire: async version => ({ ...version, token: 'tok-dispose', expiresAt: Date.now() + 60_000 }),
    validate: async () => true,
    confirm: async () => true,
    release: async () => true,
    canPlayVoice: () => true,
    subscribeVoice: () => () => {},
    synthesize: async () => 'AAA=',
    play: async (_pcm, signal, onStart) => {
      onStart?.()
      await new Promise<void>((resolve, reject) => {
        releasePlayback = resolve
        signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
      })
    },
    onError,
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  const request = notice.mock.calls[0]?.[0]?.reminder
  if (!request) throw new Error('missing reminder notice')
  listener({ type: 'reminder-receipt', petId: 'a', ownerToken: 'owner', generation: 1, requestId: request.requestId, displayed: true })
  await vi.waitFor(() => {
    expect(command).toHaveBeenCalledWith(expect.objectContaining({ kind: 'speaking', speaking: true }))
  })
  command.mockClear()
  command.mockRejectedValueOnce(new Error('pet stale owner claim'))
  client.dispose()
  releasePlayback?.()
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(command).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'speaking', speaking: false }))
  expect(onError).not.toHaveBeenCalled()
})

it('ignores late speaking:true and level command rejections after dispose', async () => {
  const notice = vi.fn<PetDesktopApi['notice']>(async () => {})
  let rejectStart!: (error: Error) => void
  let rejectLevel!: (error: Error) => void
  const command = vi.fn<PetDesktopApi['command']>((cmd) => {
    if (cmd.kind === 'speaking' && cmd.speaking && cmd.level === undefined) {
      return new Promise<void>((_resolve, reject) => { rejectStart = reject })
    }
    if (cmd.kind === 'speaking' && cmd.speaking && cmd.level !== undefined) {
      return new Promise<void>((_resolve, reject) => { rejectLevel = reject })
    }
    return Promise.resolve()
  })
  const onError = vi.fn()
  let listener!: (event: PetDesktopEvent) => void
  const desktop: PetDesktopApi = {
    ...stubDesktop(notice, (callback) => { listener = callback; return () => {} }),
    command,
  }
  const client = startTodoReminderClient({
    desktop,
    target: () => ({ petId: 'a', ownerToken: 'owner', generation: 1 }),
    list: async () => [{ id: 't-late-err', text: '伸懒腰', dueAt: Date.now() - 1000, done: false, createdAt: 1, updatedAt: 1, completedAt: null, lastRemindedAt: null }],
    acquire: async version => ({ ...version, token: 'tok-late', expiresAt: Date.now() + 60_000 }),
    validate: async () => true,
    confirm: async () => true,
    release: async () => true,
    canPlayVoice: () => true,
    subscribeVoice: () => () => {},
    synthesize: async () => 'AAA=',
    play: async (_pcm, signal, onStart, onLevel) => {
      onStart?.()
      onLevel?.(0.5)
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
      })
    },
    onError,
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  const request = notice.mock.calls[0]?.[0]?.reminder
  if (!request) throw new Error('missing reminder notice')
  listener({ type: 'reminder-receipt', petId: 'a', ownerToken: 'owner', generation: 1, requestId: request.requestId, displayed: true })
  await vi.waitFor(() => {
    expect(command).toHaveBeenCalledWith(expect.objectContaining({ kind: 'speaking', speaking: true, level: 0.5 }))
  })
  client.dispose()
  rejectStart(new Error('pet stale owner claim'))
  rejectLevel(new Error('pet stale owner claim'))
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(onError).not.toHaveBeenCalled()
})
