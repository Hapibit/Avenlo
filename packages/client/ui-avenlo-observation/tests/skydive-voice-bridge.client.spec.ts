// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { createSkydiveVoiceBridge } from '../src/client/mount.ts'

function fixture() {
  const ctx = new Context()
  const viewListeners = new Set<() => void>()
  const activityListeners = new Set<() => void>()
  let current: string | undefined
  const sessionsStub: unknown = {
    list: {
      getSnapshot: () => ({
        byId: current === undefined ? {} : { [current]: { id: current, retainedBy: { mainView: 1 } } },
      }),
      subscribe: (listener: () => void) => {
        viewListeners.add(listener)
        return () => { viewListeners.delete(listener) }
      },
    },
  }
  ctx.provide('sessions', sessionsStub as Context['sessions'])
  const bridge = createSkydiveVoiceBridge(ctx, () => current)
  const snapshots = new Map<string, Record<string, unknown>>()
  const start = vi.fn()
  const toggleMute = vi.fn()
  const muteSkydiveInput = vi.fn()
  const dismissError = vi.fn()
  const closeSkydiveCall = vi.fn(async (_id: string) => {})
  const activeSessionId = vi.fn((): string | undefined => undefined)
  const call = (id: string) => ({
    snapshot: snapshots.get(id), callOwner: 'skydive' as 'chat' | 'skydive' | 'pet', start, toggleMute, muteSkydiveInput, dismissError,
  })
  const owner = {
    get: (id: string) => snapshots.has(id) ? call(id) : undefined,
    sessionOf: vi.fn((id: string) => {
      if (!snapshots.has(id)) snapshots.set(id, { phase: 'idle' })
      return call(id)
    }),
    activeSessionId, closeSkydiveCall, panicStopLocal: vi.fn(),
    subscribeActivity: (listener: () => void) => {
      activityListeners.add(listener)
      listener()
      return () => { activityListeners.delete(listener) }
    },
  }
  return {
    ctx, owner, bridge, start, toggleMute, muteSkydiveInput, dismissError, viewListeners, activityListeners,
    select(id?: string) {
      current = id
      for (const notify of viewListeners) notify()
    },
    update(id: string, snapshot: Record<string, unknown>) {
      snapshots.set(id, snapshot)
      for (const notify of activityListeners) notify()
    },
  }
}

it('connects only on deliberate open, without redialling an active or restored call', async () => {
  const f = fixture()
  const listener = vi.fn()
  const off = f.bridge.subscribe(listener)
  try {
    expect(f.bridge.connect()).toBe('no-session')
    f.select('a')
    expect(f.bridge.connect('a')).toBe('unavailable')
    const unload = f.ctx.provide('avenloVoice', f.owner)
    await vi.waitFor(() => { expect(f.activityListeners.size).toBe(1) })
    expect(f.bridge.getPhase()).toBe('idle')
    expect(f.owner.sessionOf).not.toHaveBeenCalled()
    expect(f.bridge.connect('a')).toBeUndefined()
    expect(f.owner.sessionOf).toHaveBeenCalledWith('a')
    expect(f.start).toHaveBeenCalledExactlyOnceWith({ skydive: true, shareScreen: true })
    expect(f.bridge.connect('b')).toBe('no-session')
    f.update('a', { phase: 'connecting' })
    expect(f.bridge.connect('a')).toBeUndefined()
    f.update('a', { phase: 'listening', inputLevel: 0.45 })
    expect(listener).toHaveBeenLastCalledWith('listening', 0.45)
    expect(f.bridge.connect('a')).toBeUndefined()
    unload()
    await vi.waitFor(() => { expect(f.activityListeners.size).toBe(0) })
    expect(listener).toHaveBeenLastCalledWith('idle', 0)
    expect(f.bridge.connect('a')).toBe('unavailable')
    f.ctx.provide('avenloVoice', f.owner)
    await vi.waitFor(() => { expect(listener).toHaveBeenLastCalledWith('listening', 0.45) })
    expect(f.start).toHaveBeenCalledOnce()
  } finally {
    off()
    await f.ctx.fiber.dispose()
  }
  expect(f.viewListeners.size).toBe(0)
  expect(f.activityListeners.size).toBe(0)
})

it('keeps microphone, task mute, explicit reconnect and confirmed hangup bound to the controller', async () => {
  const f = fixture()
  try {
    f.ctx.provide('avenloVoice', f.owner)
    f.select('a')
    f.owner.activeSessionId.mockReturnValue('pet-call')
    expect(f.bridge.connect('a')).toBe('busy')
    expect(f.owner.sessionOf).not.toHaveBeenCalled()
    f.owner.activeSessionId.mockReturnValue(undefined)
    f.update('a', { phase: 'idle', errorCode: 'WORKSPACE_ID_REQUIRED' })
    expect(f.start).not.toHaveBeenCalled()
    expect(f.bridge.connect('a')).toBeUndefined()
    expect(f.dismissError).toHaveBeenCalledBefore(f.start)
    expect(f.start).toHaveBeenCalledExactlyOnceWith({ skydive: true, shareScreen: true })
    f.update('a', { phase: 'listening' })
    f.bridge.toggleMute('b')
    f.bridge.mute('b')
    await f.bridge.stop('b')
    expect(f.toggleMute).not.toHaveBeenCalled()
    expect(f.muteSkydiveInput).not.toHaveBeenCalled()
    f.bridge.toggleMute('a')
    f.bridge.mute('a')
    expect(f.toggleMute).toHaveBeenCalledOnce()
    expect(f.muteSkydiveInput).toHaveBeenCalledOnce()
    expect(f.owner.closeSkydiveCall).not.toHaveBeenCalled()
    expect(f.start).toHaveBeenCalledOnce()
    f.owner.closeSkydiveCall.mockRejectedValueOnce(new Error('stop pending'))
    await expect(f.bridge.stop('a')).rejects.toThrow('stop pending')
    await f.bridge.stop('a')
    expect(f.owner.closeSkydiveCall.mock.calls).toEqual([['a'], ['a']])
    expect(f.owner.panicStopLocal).not.toHaveBeenCalled()
  } finally {
    await f.ctx.fiber.dispose()
  }
})

it('follows the control channel without creating idle sessions and normalizes audio, mute and failed dial state', async () => {
  const f = fixture()
  const listener = vi.fn()
  try {
    f.ctx.provide('avenloVoice', f.owner)
    await vi.waitFor(() => { expect(f.viewListeners.size).toBe(1) })
    f.update('a', { phase: 'listening', inputLevel: 2, outputLevel: 0.2 })
    f.update('b', { phase: 'speaking', outputLevel: 0.75, inputLevel: 0.1 })
    f.select('a')
    const off = f.bridge.subscribe(listener)
    expect(listener).toHaveBeenLastCalledWith('listening', 1)
    f.select('b')
    expect(listener).toHaveBeenLastCalledWith('speaking', 0.75)
    f.update('a', { phase: 'working', muted: true })
    expect(listener).toHaveBeenLastCalledWith('speaking', 0.75)
    f.select('a')
    expect(listener).toHaveBeenLastCalledWith('muted', 0)
    f.update('a', { phase: 'speaking', outputLevel: -1 })
    expect(listener).toHaveBeenLastCalledWith('speaking', 0)
    f.update('a', { phase: 'listening', inputLevel: Number.NaN })
    expect(listener).toHaveBeenLastCalledWith('listening', 0)
    f.update('a', { phase: 'connecting', inputLevel: 1 })
    expect(listener).toHaveBeenLastCalledWith('connecting', 0)
    f.update('a', { phase: 'idle', error: 'Connection failed' })
    expect(listener).toHaveBeenLastCalledWith('error', 0)
    f.update('a', { phase: 'idle', errorCode: 'WORKSPACE_ID_REQUIRED' })
    expect(f.bridge.errorCode?.()).toBe('WORKSPACE_ID_REQUIRED')
    f.update('a', { phase: 'idle', microphoneBlocked: true })
    expect(f.bridge.errorCode?.()).toBe('MICROPHONE_BLOCKED')
    expect(f.bridge.getPhase()).toBe('error')
    f.select()
    expect(listener).toHaveBeenLastCalledWith('idle', 0)
    expect(f.owner.sessionOf).not.toHaveBeenCalled()
    off()
    listener.mockClear()
    f.select('b')
    expect(listener).not.toHaveBeenCalled()
  } finally {
    await f.ctx.fiber.dispose()
  }
})

it('surfaces CALL_BUSY/CALL_STOP_UNCONFIRMED when errorOwner is skydive even if callOwner stayed chat', async () => {
  const f = fixture()
  try {
    f.ctx.provide('avenloVoice', f.owner)
    await vi.waitFor(() => { expect(f.viewListeners.size).toBe(1) })
    const chatOwned = {
      snapshot: { phase: 'idle', errorCode: 'CALL_BUSY', errorOwner: 'skydive' },
      callOwner: 'chat' as const,
      start: vi.fn(),
      toggleMute: vi.fn(),
      muteSkydiveInput: vi.fn(),
      dismissError: vi.fn(),
    }
    f.owner.get = (id: string) => (id === 'a' ? chatOwned : undefined)
    f.select('a')
    expect(f.bridge.errorCode?.()).toBe('CALL_BUSY')
    chatOwned.snapshot = { phase: 'idle', errorCode: 'CALL_STOP_UNCONFIRMED', errorOwner: 'chat' }
    expect(f.bridge.errorCode?.()).toBeUndefined()
  } finally {
    await f.ctx.fiber.dispose()
  }
})
