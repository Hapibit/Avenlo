import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { norm1000ToPixel, pixelToNorm1000 } from '../src/capture-geometry-utils.ts'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import { ObservationConsentManager } from '../src/consent.ts'
import { InFlightControlRedirector } from '../src/in-flight-redirect.ts'
import { SkydiveCapabilityService } from '../src/skydive-capability.ts'
import { FastInputDispatcher } from '../src/skydive-fast-input.ts'
import { SkydiveInputVerificationService } from '../src/skydive-input-verify.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { ObservationGuardStore } from '../src/tools-verify.ts'
import { executeFastMouseBatch, type Win32MouseFfi } from '../src/win32-fast-mouse.ts'

function createMockScreenBackend<T>(performExtendedAction: T) {
  return () => ({
    listWindows: async () => [],
    inspectScreen: async () => ({ target: 'screen', windows: [] }),
    performExtendedAction,
    probePointElement: async () => ({
      safe: true,
      pid: 1001,
      processName: 'explorer.exe',
      windowTitle: 'Desktop',
      windowClass: 'Progman',
      isPassword: false,
      isCommandSurface: false,
      isR2Control: false,
    }),
  })
}

describe('Skydive observation pipeline hardening (A5/A6/coords/driver)', () => {
  it('A5: plan entries in InFlightControlRedirector do not self-block child FastInputDispatcher calls while remaining interruptible', async () => {
    const sid = SessionId('sess-a5')
    const ctx = new Context()
    const redirector = new InFlightControlRedirector()
    const consent = new ObservationConsentManager(ctx)
    consent.grantTarget(sid, 'control', 'screen')
    const lifetime = new AbortController()
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const states = new ObservationStateRegistry(ctx)
    const execFn = Object.assign(
      vi.fn(async () => ({
        performed: 'click',
        coordinateSpace: 'screen' as const,
        deliveryMode: 'foreground' as const,
        riskTier: 'R1' as const,
        fastMouse: true,
      })),
      { verifiedPointer: true as const },
    )
    const resolveBackend = createMockScreenBackend(execFn)
    const capabilities = new SkydiveCapabilityService({
      consent,
      states,
      resolveBackend,
      signal: lifetime.signal,
      getCaptureStore: () => captureStore,
      getGuardStore: () => guardStore,
      getTakeoverLease: () => ({ armed: true, leaseId: 'lease-a5', required: false, listenersConnected: true }),
      isHeld: () => false,
      isUnavailable: () => false,
    })
    const prepared = await capabilities.preparePointVerified(sid, {
      targetLabel: 'screen',
      point: { x: 100, y: 200 },
      actionKind: 'click',
    })
    expect(prepared.ok).toBe(true)
    const cap = prepared.ok ? prepared.capability : undefined
    expect(cap?.verificationMode).toBe('point_verified')

    const fastInput = new FastInputDispatcher({
      capabilities,
      consent,
      redirector,
      verification: new SkydiveInputVerificationService({
        ctx,
        resolveBackend,
        getCaptureStore: () => captureStore,
        getGuardStore: () => guardStore,
      }),
      resolveBackend,
      getCaptureStore: () => captureStore,
      getGuardStore: () => guardStore,
      isHeld: () => false,
      isUnavailable: () => false,
      platform: 'win32',
    })

    const planHandle = redirector.begin(sid, 'plan')
    try {
      expect(redirector.hasUnsettled(sid)).toBe(true)
      expect(redirector.hasUnsettledInput(sid)).toBe(false)

      const result = await fastInput.dispatchFast(
        {
          requestId: 'req-child-1',
          sessionId: sid,
          leaseId: cap!.leaseId,
          targetLabel: 'screen',
          targetIdentity: cap!.target,
          perceptionGeneration: cap!.perceptionGeneration,
          securityGeneration: cap!.securityGeneration,
          action: { kind: 'click', target: 'screen', x: 100, y: 200, button: 'left', coordinateSpace: 'screen' },
          riskTier: 'R1',
          deadlineAt: performance.now() + 200,
          source: 'model-tool',
          requiresVerification: false,
        },
        cap,
      )
      expect(result.status).toBe('input_ack')
      expect(execFn).toHaveBeenCalledTimes(1)

      // An explicit 'input' entry still mutually excludes another fast input dispatch.
      const inputHandle = redirector.begin(sid, 'input')
      try {
        expect(redirector.hasUnsettledInput(sid)).toBe(true)
        const busy = await fastInput.dispatchFast(
          {
            requestId: 'req-busy',
            sessionId: sid,
            leaseId: cap!.leaseId,
            targetLabel: 'screen',
            targetIdentity: cap!.target,
            perceptionGeneration: cap!.perceptionGeneration,
            securityGeneration: cap!.securityGeneration,
            action: { kind: 'click', target: 'screen', x: 100, y: 200, button: 'left', coordinateSpace: 'screen' },
            riskTier: 'R1',
            deadlineAt: performance.now() + 200,
            source: 'model-tool',
            requiresVerification: false,
          },
          cap,
        )
        expect(busy).toMatchObject({ status: 'fast_path_unavailable', reason: 'control_busy' })
      } finally {
        inputHandle.done()
      }

      // Redirecting still aborts the enclosing 'plan' handle.
      expect(redirector.redirect(sid, 'voice_barge_in')).toBe(true)
      expect(planHandle.signal.aborted).toBe(true)
    } finally {
      planHandle.done()
      redirector.dispose()
      consent.dispose()
      await states.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('keeps norm1000ToPixel and pixelToNorm1000 bounded within <=1 grid unit across standard resolutions', () => {
    for (const [w, h] of [[1920, 1080], [1280, 720], [2560, 1440]] as const) {
      for (const n of [0, 1, 125, 333, 500, 750, 999]) {
        expect(Math.abs(pixelToNorm1000(norm1000ToPixel(n, w), w) - n)).toBeLessThanOrEqual(1)
        expect(Math.abs(pixelToNorm1000(norm1000ToPixel(n, h), h) - n)).toBeLessThanOrEqual(1)
      }
    }
    expect(norm1000ToPixel(1000, 1920)).toBe(norm1000ToPixel(999, 1920))
  })

  it('re-verifies assertHit after instant 6ms dwell and emits intermediate move waypoints for instant drag >8px', async () => {
    let cursor = { x: 100, y: 100 }
    const ffi: Win32MouseFfi = {
      pointerSize: 8,
      getVirtualScreenBounds: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
      getCursorPos: () => ({ ...cursor }),
      setCursorPos: (x, y) => { cursor = { x, y }; return true },
      getAsyncKeyState: () => 0,
      sendInput: count => count,
    }
    const hitPoints: Array<{ x: number; y: number } | undefined> = []
    const sleepMs = vi.fn(async () => {})

    await executeFastMouseBatch(
      [{ kind: 'click', x: 300, y: 400, button: 'left' }],
      ffi,
      {
        speedProfile: 'instant',
        sleepMs,
        assertHit: (pt) => { hitPoints.push(pt) },
      },
    )
    expect(hitPoints.length).toBeGreaterThanOrEqual(2)
    expect(sleepMs).toHaveBeenCalledWith(6, undefined)

    hitPoints.length = 0
    sleepMs.mockClear()
    const dragMoves: Array<{ x: number; y: number }> = []
    await executeFastMouseBatch(
      [{ kind: 'drag', x: 100, y: 100, toX: 400, toY: 100, button: 'left' }],
      ffi,
      {
        speedProfile: 'instant',
        sleepMs,
        assertHit: (pt) => { if (pt) dragMoves.push(pt) },
      },
    )
    expect(dragMoves.some(p => p.x > 150 && p.x < 350)).toBe(true)
    expect(sleepMs).toHaveBeenCalledWith(4, undefined)
  })
})
