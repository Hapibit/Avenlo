import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { PlaybackStore } from '../src/playback.ts'
import type { PetId, PetCommandId, PlaybackId } from '../src/types.ts'

const action = {
  petId: brandString<PetId>('pet-1'), sessionId: SessionId('session-1'), commandId: brandString<PetCommandId>('command-1'),
  appearanceRevision: 3, rendererGeneration: 7, name: 'wave',
}

function setup() {
  let now = 100
  const store = new PlaybackStore({ now: () => now, keepMs: 60_000, maxRecords: 100 })
  return { store, advance: (ms: number) => { now += ms } }
}

afterEach(() => vi.useRealTimers())

describe('PlaybackStore', () => {
  it('keeps a playing command active so replacement supersedes it', () => {
    const { store } = setup()
    const first = store.create(action)
    expect(store.report({ ...first, status: 'playing' })).toBe('ok')
    const second = store.create({ ...action, commandId: brandString<PetCommandId>('command-2'), name: 'jump' })
    expect(store.get(first)).toMatchObject({ status: 'cancelled', reason: 'superseded', rendererTerminalReported: false })
    expect(store.get(second)).toMatchObject({ status: 'accepted', name: 'jump' })
  })

  it('keeps commands for different pets independent', () => {
    const { store } = setup()
    const first = store.create(action)
    store.create({ ...action, petId: brandString<PetId>('pet-2'), commandId: brandString<PetCommandId>('command-2') })
    expect(store.get(first)?.status).toBe('accepted')
  })

  it.each([
    { sessionId: SessionId('other') }, { petId: brandString<PetId>('other') }, { commandId: brandString<PetCommandId>('other') },
    { appearanceRevision: 2 }, { rendererGeneration: 6 },
  ])('rejects a receipt with incorrect ownership %j', (wrong) => {
    const { store } = setup()
    const record = store.create(action)
    expect(store.report({ ...record, ...wrong, status: 'ended' })).toBe('identity-mismatch')
    expect(store.get(record)?.status).toBe('accepted')
  })

  it('does not expose a record to a different session', async () => {
    const { store } = setup()
    const record = store.create(action)
    const foreign = { ...record, sessionId: SessionId('other') }
    expect(store.get(foreign)).toBeUndefined()
    expect(store.requestCancel(foreign)).toBe('unknown')
    expect(await store.waitFor(foreign, ['ended'], 0)).toBeUndefined()
  })

  it.each(['ended', 'failed', 'cancelled'] as const)('never regresses terminal %s', (status) => {
    const { store } = setup()
    const record = store.create(action)
    expect(store.report({ ...record, status, reason: 'renderer' })).toBe('ok')
    expect(store.report({ ...record, status: 'playing' })).toBe('ignored')
    expect(store.report({ ...record, status: 'ended' })).toBe('ignored')
    expect(store.get(record)?.status).toBe(status)
  })

  it('records cancellation intent without claiming rendering has stopped', () => {
    const { store, advance } = setup()
    const record = store.create(action)
    store.report({ ...record, status: 'playing' })
    advance(5)
    expect(store.requestCancel(record, 'user-stop')).toBe('ok')
    expect(store.get(record)).toMatchObject({ status: 'playing', cancelRequestedAt: 105, cancelReason: 'user-stop' })
    expect(store.requestCancel(record)).toBe('ignored')
    expect(store.report({ ...record, status: 'cancelled', reason: 'renderer-stopped' })).toBe('ok')
    expect(store.get(record)).toMatchObject({ status: 'cancelled', rendererTerminalReported: true })
  })

  it('returns snapshots so callers cannot mutate the owner state', () => {
    const { store } = setup()
    const record = store.create(action)
    record.status = 'ended'
    const copy = store.get(record)!
    copy.status = 'failed'
    expect(store.get(record)?.status).toBe('accepted')
  })

  it('rejects unsupported reports without changing the record', () => {
    const { store } = setup()
    const record = store.create(action)
    for (const status of ['accepted', 'stopped', null, {}]) {
      expect(store.report({ ...record, status })).toBe('invalid')
    }
    expect(store.report({ ...record, playbackId: brandString<PlaybackId>('missing'), status: 'ended' })).toBe('unknown')
    expect(store.get(record)?.status).toBe('accepted')
  })

  it('waits for an actual report and resolves unmatched on a different terminal state', async () => {
    const { store } = setup()
    const record = store.create(action)
    const playing = store.waitFor(record, ['playing'], 1000)
    store.report({ ...record, status: 'playing' })
    expect(await playing).toMatchObject({ matched: true, record: { status: 'playing' } })
    const ended = store.waitFor(record, ['ended'], 1000)
    store.requestCancel(record)
    store.report({ ...record, status: 'failed', reason: 'decode' })
    expect(await ended).toMatchObject({ matched: false, record: { status: 'failed', reason: 'decode' } })
  })

  it('returns current matches immediately and reports timeout without changing playback', async () => {
    vi.useFakeTimers()
    const { store } = setup()
    const record = store.create(action)
    expect(await store.waitFor(record, ['accepted'], 1000)).toMatchObject({ matched: true })
    const waiting = store.waitFor(record, ['ended'], 10)
    await vi.advanceTimersByTimeAsync(10)
    expect(await waiting).toMatchObject({ matched: false, record: { status: 'accepted' } })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('expires terminal records only and releases pending waiters on disposal', async () => {
    vi.useFakeTimers()
    const { store, advance } = setup()
    const ended = store.create(action)
    store.report({ ...ended, status: 'ended' })
    const active = store.create({ ...action, petId: brandString<PetId>('pet-2'), commandId: brandString<PetCommandId>('command-2') })
    advance(60_000)
    store.sweep()
    expect(store.get(ended)).toBeUndefined()
    expect(store.get(active)?.status).toBe('accepted')
    const waiting = store.waitFor(active, ['ended'], 1000)
    store.dispose()
    expect(await waiting).toMatchObject({ matched: false, record: { status: 'accepted' } })
    expect(vi.getTimerCount()).toBe(0)
    expect(() => store.create(action)).toThrow(/disposed/)
  })

  it('deduplicates a command and rejects changed identity without superseding it', () => {
    const { store } = setup()
    const record = store.create(action)
    store.report({ ...record, status: 'playing' })
    expect(store.create(action)).toMatchObject({ playbackId: record.playbackId, status: 'playing' })
    expect(() => store.create({ ...action, rendererGeneration: 8 })).toThrow(/command identity/)
    expect(store.get(record)?.status).toBe('playing')
  })

  it('rejects capacity overflow without cancelling the accepted command', () => {
    const store = new PlaybackStore({ now: () => 100, keepMs: 60_000, maxRecords: 1 })
    const record = store.create(action)
    expect(() => store.create({ ...action, commandId: brandString<PetCommandId>('command-2') })).toThrow(/capacity/)
    expect(store.get(record)?.status).toBe('accepted')
    expect(store.create(action).playbackId).toBe(record.playbackId)
  })
})
