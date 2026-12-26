/**
 * Regression test verifying CoDrive mux bridge opens only `codrive` + `settings`
 * (no dead R2 `$events` / `watchR2Prompt` subscriptions) and validates `voiceCallActive`.
 */
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createObservationCoDriveBridge,
  type CoDriveMuxSocket,
  type GhostSpotlightHandle,
} from '../src/ghost-spotlight.ts'
import { validateCompanionStateCommand } from '../src/pet-ipc-validators.ts'
import type { WmInputLeaseHandle } from '../src/wm-input-lease.ts'

class RecordingMuxSocket extends EventEmitter implements CoDriveMuxSocket {
  readyState = 1
  sent: Array<Record<string, unknown>> = []
  send(data: string): void { this.sent.push(JSON.parse(data) as Record<string, unknown>) }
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

describe('Poteto v2 CoDrive mux hygiene and companion-state validator', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) fn()
  })

  it('validates companion-state voiceCallActive boolean in pet-ipc-validators', () => {
    const validated = validateCompanionStateCommand({ voiceCallActive: true }, 1)
    expect(validated.command.voiceCallActive).toBe(true)
    const cleared = validateCompanionStateCommand({ voiceCallActive: false }, 1)
    expect(cleared.command.voiceCallActive).toBe(false)
    expect(() => validateCompanionStateCommand({ voiceCallActive: 'yes' }, 1)).toThrow(/voiceCallActive/i)
  })

  it('opens only codrive and settings streams without subscribing to dead R2 or $events streams', () => {
    const sock = new RecordingMuxSocket()
    const bridge = createObservationCoDriveBridge({
      spotlight: makeSpotlightStub(),
      wmInputLease: makeLeaseStub(),
      pet: { isVisible: () => true, publishCoDrive: () => true },
      createSocket: () => sock,
      fetchFn: vi.fn(async () => new Response('{}', { status: 200 })),
    })
    cleanups.push(() => { bridge.dispose() })

    bridge.connect('http://127.0.0.1:4310', 'sid=test')
    sock.emit('open')
    expect(sock.sent.map(m => m.streamId)).toEqual(['codrive', 'settings'])

    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'codrive',
      value: { active: true, sessionId: 'sess-no-r2', phase: 'background', x: 10, y: 10 },
    }))
    expect(sock.sent.some(m => String(m.streamId).startsWith('r2:') || m.endpoint === 'avenloObservation/watchR2Prompt')).toBe(false)
  })
})
