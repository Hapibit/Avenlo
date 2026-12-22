import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import {
  SkydiveControlKernel,
  transitionSkydiveState,
  WS_RESTORE_WINDOW_MS,
  type SkydiveControlEvent,
  type SkydiveControlState,
} from '../src/skydive-control-kernel.ts'
import { sameCoDriveEventFrame } from '../src/remote-helpers.ts'
import type { CoDriveEvent } from '../src/types.ts'

const ALL_STATES: readonly SkydiveControlState[] = ['off', 'idle', 'executing', 'paused', 'revoked']
const ALL_EVENTS: readonly SkydiveControlEvent[] = [
  { type: 'CALL_START' },
  { type: 'HANGUP' },
  { type: 'CONTROL_OFF' },
  { type: 'PANIC' },
  { type: 'ESC_DOUBLE' },
  { type: 'HW_TAKEOVER' },
  { type: 'ESC_SINGLE' },
  { type: 'USER_PAUSE' },
  { type: 'USER_RESUME' },
  { type: 'EXEC_BEGIN' },
  { type: 'EXEC_END' },
  { type: 'WS_LOST' },
  { type: 'WS_RESTORED' },
]

describe('SkydiveControlKernel exhaustive transition matrix', () => {
  it('handles every (state x event) combination deterministically', () => {
    for (const state of ALL_STATES) {
      for (const event of ALL_EVENTS) {
        const next = transitionSkydiveState({ state }, event, 1_000)
        expect(ALL_STATES).toContain(next.state)
        if (event.type === 'CONTROL_OFF') expect(next.state).toBe('off')
        if (event.type === 'HANGUP' || event.type === 'PANIC' || event.type === 'ESC_DOUBLE') {
          expect(next.state).toBe(state === 'off' ? 'off' : 'revoked')
        }
        if (event.type === 'HW_TAKEOVER' || event.type === 'ESC_SINGLE' || event.type === 'USER_PAUSE') {
          expect(next.state).toBe(state === 'off' || state === 'revoked' ? state : 'paused')
        }
        if (event.type === 'CALL_START') expect(next.state).toBe(state === 'off' ? 'off' : 'idle')
        if (event.type === 'USER_RESUME') expect(next.state).toBe(state === 'paused' ? 'idle' : state)
        if (event.type === 'EXEC_BEGIN') expect(next.state).toBe(state === 'idle' ? 'executing' : state)
        if (event.type === 'EXEC_END') expect(next.state).toBe(state === 'executing' ? 'idle' : state)
        if (event.type === 'WS_LOST') expect(next.state).toBe(state === 'idle' || state === 'executing' ? 'paused' : state)
      }
    }
  })

  it('restores prior active state within 15000ms on WS_RESTORED and stays paused after timeout', () => {
    expect(WS_RESTORE_WINDOW_MS).toBe(15_000)
    const kernel = new SkydiveControlKernel()
    const sid = SessionId('kernel-ws')
    kernel.send(sid, { type: 'CALL_START' }, 100)
    kernel.send(sid, { type: 'EXEC_BEGIN' }, 110)
    expect(kernel.stateOf(sid)).toBe('executing')

    kernel.send(sid, { type: 'WS_LOST' }, 1_000)
    expect(kernel.stateOf(sid)).toBe('paused')
    kernel.send(sid, { type: 'WS_RESTORED' }, 1_000 + WS_RESTORE_WINDOW_MS)
    expect(kernel.stateOf(sid)).toBe('executing')

    kernel.send(sid, { type: 'WS_LOST' }, 5_000)
    kernel.send(sid, { type: 'WS_RESTORED' }, 5_000 + WS_RESTORE_WINDOW_MS + 1)
    expect(kernel.stateOf(sid)).toBe('paused')
  })

  it('never revokes on HW_TAKEOVER/ESC_SINGLE and notifies subscribers on speedGear and state changes', () => {
    const kernel = new SkydiveControlKernel()
    const sid = SessionId('kernel-sub')
    const seen: string[] = []
    const unsub = kernel.subscribe((_s, snap) => { seen.push(`${snap.state}:${snap.speedGear}`) })
    kernel.send(sid, { type: 'CALL_START' })
    kernel.send(sid, { type: 'HW_TAKEOVER' })
    expect(kernel.isPaused(sid)).toBe(true)
    expect(kernel.canExecute(sid)).toBe(false)
    kernel.setSpeedGear(sid, 'fast')
    kernel.send(sid, { type: 'USER_RESUME' })
    expect(kernel.canExecute(sid)).toBe(true)
    kernel.send(sid, { type: 'PANIC' })
    expect(kernel.stateOf(sid)).toBe('revoked')
    unsub()
    expect(seen).toEqual(['paused:normal', 'paused:fast', 'idle:fast', 'revoked:fast'])
  })

  it('sendAll pauses active sessions on WS_LOST and restores executing within 15000ms on WS_RESTORED', () => {
    const kernel = new SkydiveControlKernel()
    const s1 = SessionId('ws-s1')
    kernel.send(s1, { type: 'CALL_START' }, 100)
    kernel.send(s1, { type: 'EXEC_BEGIN' }, 110)
    kernel.sendAll({ type: 'WS_LOST' }, 1_000)
    expect(kernel.stateOf(s1)).toBe('paused')
    kernel.sendAll({ type: 'WS_RESTORED' }, 1_000 + WS_RESTORE_WINDOW_MS)
    expect(kernel.stateOf(s1)).toBe('executing')
    kernel.sendAll({ type: 'WS_LOST' }, 5_000)
    kernel.sendAll({ type: 'WS_RESTORED' }, 5_000 + WS_RESTORE_WINDOW_MS + 1)
    expect(kernel.stateOf(s1)).toBe('paused')
  })

  it('clears prevActiveState to idle when EXEC_END arrives during WS_LOST pause so WS_RESTORED lands in idle', () => {
    const kernel = new SkydiveControlKernel()
    const sid = SessionId('kernel-ws-exec-end')
    kernel.send(sid, { type: 'CALL_START' }, 100)
    kernel.send(sid, { type: 'EXEC_BEGIN' }, 110)
    kernel.send(sid, { type: 'WS_LOST' }, 1_000)
    expect(kernel.snapshot(sid)).toMatchObject({ state: 'paused', prevActiveState: 'executing' })

    kernel.send(sid, { type: 'EXEC_END' }, 1_100)
    expect(kernel.snapshot(sid)).toMatchObject({ state: 'paused', prevActiveState: 'idle' })

    kernel.send(sid, { type: 'WS_RESTORED' }, 1_000 + WS_RESTORE_WINDOW_MS)
    expect(kernel.stateOf(sid)).toBe('idle')

    kernel.send(sid, { type: 'EXEC_BEGIN' }, 3_000)
    kernel.send(sid, { type: 'WS_LOST' }, 4_000)
    kernel.send(sid, { type: 'EXEC_END' }, 4_100)
    kernel.send(sid, { type: 'WS_RESTORED' }, 4_000 + WS_RESTORE_WINDOW_MS + 1)
    expect(kernel.stateOf(sid)).toBe('paused')
  })

  it('keeps read-only queries pure without allocating entries in the kernel map', () => {
    const kernel = new SkydiveControlKernel()
    const sid = SessionId('kernel-pure-read')
    expect(kernel.stateOf(sid)).toBe('idle')
    expect(kernel.canExecute(sid)).toBe(true)
    expect(kernel.isPaused(sid)).toBe(false)
    expect(kernel.speedGearOf(sid)).toBe('normal')
    expect(kernel.snapshot(sid)).toEqual({ state: 'idle', speedGear: 'normal' })
    expect(kernel.sessionIds()).toEqual([])

    kernel.setGlobalEnabled(false)
    expect(kernel.stateOf(sid)).toBe('off')
    expect(kernel.canExecute(sid)).toBe(false)
    expect(kernel.snapshot(sid)).toEqual({ state: 'off', speedGear: 'normal' })
    expect(kernel.sessionIds()).toEqual([])
  })

  it('panicSessions transitions tracked and supplied sessions to revoked without deleting them', () => {
    const kernel = new SkydiveControlKernel()
    const active = SessionId('kernel-panic-active')
    const trackedOnly = SessionId('kernel-panic-tracked')
    kernel.send(active, { type: 'CALL_START' }, 100)
    kernel.send(active, { type: 'EXEC_BEGIN' }, 110)

    kernel.panicSessions([trackedOnly], 200)
    expect(kernel.sessionIds().sort()).toEqual([active, trackedOnly].sort())
    expect(kernel.stateOf(active)).toBe('revoked')
    expect(kernel.canExecute(active)).toBe(false)
    expect(kernel.stateOf(trackedOnly)).toBe('revoked')
    expect(kernel.canExecute(trackedOnly)).toBe(false)

    const offKernel = new SkydiveControlKernel()
    const offSid = SessionId('kernel-panic-off')
    offKernel.setGlobalEnabled(false)
    offKernel.panicSessions([offSid], 300)
    expect(offKernel.stateOf(offSid)).toBe('off')
    expect(offKernel.canExecute(offSid)).toBe(false)
  })
})

describe('sameCoDriveEventFrame controlState deduplication', () => {
  it('returns false when only controlState differs across idle, paused, revoked, and off', () => {
    const base: CoDriveEvent = { active: false, sessionId: 's1', phase: 'paused', controlState: 'idle' }
    expect(sameCoDriveEventFrame(base, { ...base })).toBe(true)
    for (const next of ['paused', 'revoked', 'off'] as const) {
      expect(sameCoDriveEventFrame(base, { ...base, controlState: next })).toBe(false)
    }
    expect(sameCoDriveEventFrame({ ...base, controlState: 'paused' }, { ...base, controlState: 'revoked' })).toBe(false)
    expect(sameCoDriveEventFrame({ ...base, controlState: 'revoked' }, { ...base, controlState: 'off' })).toBe(false)
  })
})
