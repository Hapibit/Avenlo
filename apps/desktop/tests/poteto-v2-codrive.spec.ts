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
})
