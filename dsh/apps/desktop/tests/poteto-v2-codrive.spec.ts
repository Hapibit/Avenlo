/**
 * Poteto v2 (RED-before-GREEN) regression test verifying stale/unmatched R2 decisions
 * clear any lingering desktop confirm bubble via `pet.presentR2Confirm(null)`.
 */
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createObservationCoDriveBridge,
  type CoDriveMuxSocket,
  type GhostSpotlightHandle,
} from '../src/ghost-spotlight.ts'
import type { PetR2ConfirmPayload } from '../src/pet-ipc.ts'
import { validateCompanionStateCommand } from '../src/pet-ipc-validators.ts'
import type { WmInputLeaseHandle } from '../src/wm-input-lease.ts'

class FakeMuxSocket extends EventEmitter implements CoDriveMuxSocket {
  readyState = 1
  send(): void {}
  close(): void { this.readyState = 3 }
}

function makeSpotlightStub(): GhostSpotlightHandle {
  return {
    show: vi.fn(() => true),
    pause: vi.fn(() => true),
    hide: vi.fn(() => true),
    prepare: vi.fn(),
    isVisible: () => false,
    getBounds: () => null,
    dispose: vi.fn(),
  }
}

function makeLeaseStub(): WmInputLeaseHandle {
  return {
    startLease: vi.fn(() => true),
    pauseLease: vi.fn(),
    stopLease: vi.fn(),
    isActive: () => false,
    activeSessionId: () => null,
    lastInterruptReason: () => null,
    releaseModifiers: vi.fn(() => true),
    configureFailSafe: vi.fn(),
    dispose: vi.fn(),
    handleRawInputBufferForTest: () => false,
    checkCursorPositionForTest: () => false,
  }
}

describe('Poteto v2 CoDrive stale R2 decision cleanup', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) fn()
  })

  it('calls pet.presentR2Confirm(null) when handleR2Decision receives a stale or unmatched decision', async () => {
    const presented: Array<PetR2ConfirmPayload | null> = []
    const fetchFn = vi.fn(async () => new Response('{}', { status: 200 }))
    const bridge = createObservationCoDriveBridge({
      spotlight: makeSpotlightStub(),
      wmInputLease: makeLeaseStub(),
      pet: {
        isVisible: () => true,
        publishCoDrive: () => true,
        presentR2Confirm: (payload) => { presented.push(payload); return true },
      },
      createSocket: () => new FakeMuxSocket(),
      fetchFn,
    })
    cleanups.push(() => { bridge.dispose() })

    await bridge.handleR2Decision({
      eventId: 'stale-evt-404',
      sessionId: 'sess-old',
      token: 'tok-expired',
      decision: 'allow-once',
    })

    expect(presented).toEqual([null])
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('validates companion-state voiceCallActive boolean in pet-ipc-validators', () => {
    const validated = validateCompanionStateCommand({ voiceCallActive: true }, 1)
    expect(validated.command.voiceCallActive).toBe(true)
    const cleared = validateCompanionStateCommand({ voiceCallActive: false }, 1)
    expect(cleared.command.voiceCallActive).toBe(false)
    expect(() => validateCompanionStateCommand({ voiceCallActive: 'yes' }, 1)).toThrow(/voiceCallActive/i)
  })

  it('keeps an active R2 card visible when handleR2Decision receives a stale or mismatched decision', async () => {
    const presented: Array<PetR2ConfirmPayload | null> = []
    const sock = new FakeMuxSocket()
    const fetchFn = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}', { status: 200 }))
    const bridge = createObservationCoDriveBridge({
      spotlight: makeSpotlightStub(),
      wmInputLease: makeLeaseStub(),
      pet: {
        isVisible: () => true,
        publishCoDrive: () => true,
        presentR2Confirm: (payload) => { presented.push(payload); return true },
      },
      createSocket: () => sock,
      fetchFn,
    })
    cleanups.push(() => { bridge.dispose() })

    bridge.connect('http://127.0.0.1:4310', 'sid=test')
    sock.emit('open')
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'events',
      value: { type: 'ready', clientId: 'client-1' },
    }))
    const validPngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'r2:sess-active',
      value: {
        token: 'tok-active',
        sessionId: 'sess-active',
        actionSummary: '发送',
        targetLabel: 'Mail',
        bounds: { x: 10, y: 10, w: 40, h: 20 },
        ocrOrUiaSnippet: '发送',
        pngBase64: validPngBase64,
        expiresAt: Date.now() + 60_000,
      },
    }))
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'events',
      value: {
        type: 'waterfall',
        event: 'user-questions/request',
        eventId: 'ev-active',
        agentId: 'sess-active',
        request: {
          questions: [{
            id: 'avenlo-control-r2-consent',
            question: '高风险确认（R2）：是否允许执行「发送」？',
            detail: '风险原因：发送按钮 [r2-preview:tok-active]',
            options: [{ label: '仅此一次允许' }, { label: '拒绝' }],
          }],
        },
      },
    }))
    await vi.waitFor(() => {
      expect(presented.some(p => p?.eventId === 'ev-active')).toBe(true)
    })
    presented.length = 0

    await bridge.handleR2Decision({
      eventId: 'ev-stale',
      sessionId: 'sess-old',
      token: 'tok-old',
      decision: 'allow-once',
    })
    expect(presented).toEqual([])
    expect(fetchFn.mock.calls.filter(c => c[0].includes('$events/result'))).toHaveLength(0)

    await bridge.handleR2Decision({
      eventId: 'ev-active',
      sessionId: 'sess-active',
      token: 'tok-active',
      decision: 'deny',
    })
    expect(presented).toEqual([null])
    expect(fetchFn.mock.calls.filter(c => c[0].includes('$events/result'))).toHaveLength(1)
  })

  it('clears watchedR2Sessions when an r2: stream ends or errors so future frames re-subscribe', () => {
    const sent: Array<Record<string, unknown>> = []
    class RecordingSocket extends EventEmitter implements CoDriveMuxSocket {
      readyState = 1
      send(data: string): void { sent.push(JSON.parse(data) as Record<string, unknown>) }
      close(): void { this.readyState = 3 }
    }
    const sock = new RecordingSocket()
    const bridge = createObservationCoDriveBridge({
      spotlight: makeSpotlightStub(),
      wmInputLease: makeLeaseStub(),
      pet: { isVisible: () => true, publishCoDrive: () => true, presentR2Confirm: () => true },
      createSocket: () => sock,
      fetchFn: vi.fn(async () => new Response('{}', { status: 200 })),
    })
    cleanups.push(() => { bridge.dispose() })

    bridge.connect('http://127.0.0.1:4310', 'sid=test')
    sock.emit('open')
    const codriveFrame = {
      type: 'item',
      streamId: 'codrive',
      value: { active: true, sessionId: 'sess-r2', phase: 'background', x: 10, y: 10 },
    }
    sock.emit('message', JSON.stringify(codriveFrame))
    const openCount = () => sent.filter(m => m.type === 'open' && m.streamId === 'r2:sess-r2').length
    expect(openCount()).toBe(1)

    // Ended stream removes session from watchedR2Sessions, allowing re-subscribe on next frame.
    sock.emit('message', JSON.stringify({ type: 'end', streamId: 'r2:sess-r2' }))
    sock.emit('message', JSON.stringify(codriveFrame))
    expect(openCount()).toBe(2)

    sock.emit('message', JSON.stringify({
      type: 'error',
      streamId: 'r2:sess-r2',
      error: { code: 'INTERNAL_ERROR', message: 'boom', details: {} },
    }))
    sock.emit('message', JSON.stringify(codriveFrame))
    expect(openCount()).toBe(3)
  })
})
