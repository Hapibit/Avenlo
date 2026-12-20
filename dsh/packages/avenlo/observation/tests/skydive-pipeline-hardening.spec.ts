import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { norm1000ToPixel, pixelToNorm1000 } from '../src/capture-geometry-utils.ts'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import { ObservationConsentManager } from '../src/consent.ts'
import { InFlightControlRedirector } from '../src/in-flight-redirect.ts'
import { SkydiveCapabilityService } from '../src/skydive-capability.ts'
import { SkydiveContinuousDriver } from '../src/skydive-continuous-driver.ts'
import { FastInputDispatcher } from '../src/skydive-fast-input.ts'
import { SkydiveInputVerificationService } from '../src/skydive-input-verify.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { dispatchOmniFastAction } from '../src/skydive-direct-reflex.ts'
import { ObservationGuardStore } from '../src/tools-verify.ts'
import { executeFastMouseBatch, type Win32MouseFfi } from '../src/win32-fast-mouse.ts'

function createMockScreenBackend<T>(performExtendedAction: T) {
  return () => ({
    listWindows: async () => [],
    inspectScreen: async () => ({ target: 'screen', windows: [] }),
    performExtendedAction,
  })
}

describe('Skydive observation pipeline hardening (A5/A6/coords/driver)', () => {
  it('A5: plan entries in InFlightControlRedirector do not self-block child FastInputDispatcher calls while remaining interruptible', async () => {
    const sid = SessionId('sess-a5')
    const ctx = new Context()
    const redirector = new InFlightControlRedirector()
    const consent = new ObservationConsentManager(ctx)
    consent.grantSkydiveControlScreen(sid)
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
    const cap = capabilities.prepare(sid, { targetLabel: 'screen', requireSecurityCoverage: false })
    expect(cap).toBeDefined()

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
        { requireSecurityCoverage: false },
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
          { requireSecurityCoverage: false },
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

  it('A6b & A6c: makes beginTurn idempotent for spliced+claimed continuationId and stops claimed goals cleanly on stop/hangup', () => {
    const sid = SessionId('sess-a6bc')
    const ctx = new Context()
    const followup = vi.fn()
    const steer = vi.fn()
    const agent = {
      session: { id: sid },
      status: 'running',
      inbox: { nextTurn: [], nextStep: [] },
      followup,
      steer,
    }
    const agentsSvc: string = 'agents'
    ctx.provide(agentsSvc, { roots: () => [agent] })
    const consent = new ObservationConsentManager(ctx)
    consent.grantSkydiveControlScreen(sid)
    const redirector = new InFlightControlRedirector()
    const driver = new SkydiveContinuousDriver({
      ctx,
      consent,
      redirector,
      resolveBackend: () => ({ listWindows: async () => [], inspectScreen: async () => ({ target: 'screen', windows: [] }) }),
      isPanicSilent: () => false,
      redirectControl: () => false,
      snapLiveVision: () => {},
    })

    driver.startGoal(sid, '完成目标', { gear: 'fast' })
    driver.pauseForHuman(sid)
    const resumed = driver.handlePlayControl(sid, 'resume')
    expect(resumed.handled).toBe(true)
    expect(steer).toHaveBeenCalledTimes(1)
    const firstSteerArg = steer.mock.calls[0]?.[0] as { id: string } | undefined
    const continuationId = firstSteerArg?.id
    expect(continuationId).toBeTruthy()

    // First call (spliced) consumes continuation token; second call (claimed) for the SAME id must be idempotent.
    driver.beginTurn(sid, continuationId)
    expect(driver.isHeld(sid)).toBe(false)
    driver.beginTurn(sid, continuationId)
    expect(driver.isHeld(sid)).toBe(false)

    // Stopping (as releaseSkydiveLease does on hangup) prevents onTurnCompleted from enqueueing another round.
    driver.stop(sid)
    expect(driver.onTurnCompleted(sid, '还在继续')).toBe(false)
    expect(followup).not.toHaveBeenCalled()

    // Replaying an old continuationId after stop/pause holds by human.
    driver.startGoal(sid, '新目标', { gear: 'fast' })
    driver.beginTurn(sid, 'stale-continuation')
    expect(driver.isHeld(sid)).toBe(true)

    consent.dispose()
    redirector.dispose()
    void ctx.fiber.dispose()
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

  it('dispatches cold-start screen Omni clicks without stale_cache, awaits bounded observation, and keeps window stale_cache', async () => {
    const sid = SessionId('sess-cold-omni')
    const ctx = new Context()
    const lifetime = new AbortController()
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const states = new ObservationStateRegistry(ctx)
    const consent = new ObservationConsentManager(ctx)
    consent.grantSkydiveControlScreen(sid)
    const redirector = new InFlightControlRedirector()

    const execFn = Object.assign(
      vi.fn(async () => ({
        performed: 'click',
        coordinateSpace: 'screen' as const,
        deliveryMode: 'foreground' as const,
        riskTier: 'R1' as const,
        fastMouse: true,
        observedCursorX: 960,
        observedCursorY: 540,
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
      getTakeoverLease: () => ({ armed: true, leaseId: 'lease-cold', required: false, listenersConnected: true }),
      isHeld: () => false,
      isUnavailable: () => false,
    })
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

    try {
      // Cold-start screen target with ZERO cached perception and NO pre-prepared capability succeeds directly.
      const res = await dispatchOmniFastAction(
        {
          consent,
          captureStore,
          resolveBackend,
          redirector,
          capabilities,
          fastInput,
          isHeld: () => false,
          isUnavailable: () => false,
          snapLiveVision: () => {},
          platform: 'win32',
        },
        sid,
        { action: 'click', x: 500, y: 500 },
        { awaitObservation: true, observationTimeoutMs: 120 },
      )
      expect(res.handled).toBe(true)
      expect(res.inputDelivered).toBe(true)
      expect(res.observedCursor).toEqual({ x: 960, y: 540 })
      expect(execFn).toHaveBeenCalledTimes(1)

      // Window-scoped target without cached perception STILL returns stale_cache.
      const winControlAbort = new AbortController()
      const winConsent = {
        activeTargets: () => ['title:Editor'],
        getControlSignal: () => winControlAbort.signal,
        hasSessionGrant: () => true,
        isSkydiveAutoSuppressed: () => false,
      }
      const winRes = await dispatchOmniFastAction(
        {
          consent: winConsent,
          captureStore,
          resolveBackend,
          redirector,
          capabilities,
          fastInput,
          isHeld: () => false,
          isUnavailable: () => false,
          snapLiveVision: () => {},
          platform: 'win32',
        },
        sid,
        { action: 'click', x: 500, y: 500 },
      )
      expect(winRes).toMatchObject({ handled: false, delegate: true, reason: 'stale_cache' })
    } finally {
      redirector.dispose()
      consent.dispose()
      await states.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('supports drag, observe-only wait, and real ROI + senseForeground pre/post observation on cold-start clicks', async () => {
    const sid = SessionId('sess-roi-drag-wait')
    const ctx = new Context()
    const lifetime = new AbortController()
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const states = new ObservationStateRegistry(ctx)
    const consent = new ObservationConsentManager(ctx)
    consent.grantSkydiveControlScreen(sid)
    const redirector = new InFlightControlRedirector()
    let fgCalls = 0
    const roiBefore = new Uint8Array(128 * 128).fill(10)
    const roiAfter = new Uint8Array(128 * 128).fill(200)
    let roiCalls = 0
    const execFn = Object.assign(
      vi.fn(async (action: { kind: string }) => ({
        performed: action.kind,
        coordinateSpace: 'screen' as const,
        deliveryMode: 'foreground' as const,
        riskTier: 'R1' as const,
        fastMouse: true,
        observedCursorX: 960,
        observedCursorY: 540,
      })),
      { verifiedPointer: true as const },
    )
    const resolveBackend = () => ({
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'screen', windows: [] }),
      performExtendedAction: execFn,
      sampleRoiGrayscale: async () => {
        roiCalls += 1
        return {
          luma: roiCalls === 1 ? roiBefore : roiAfter,
          roiBounds: { left: 0, top: 0, width: 128, height: 128 },
          captureMs: 1,
          fallbackUsed: false,
        }
      },
      senseForeground: async () => {
        fgCalls += 1
        return {
          pid: fgCalls <= 1 ? 1001 : 2002,
          processName: fgCalls <= 1 ? 'explorer.exe' : 'chrome.exe',
          title: fgCalls <= 1 ? 'Desktop' : 'New Tab',
          displayAffinity: 0,
          notificationState: 0,
          idleMs: 0,
        }
      },
    })
    const capabilities = new SkydiveCapabilityService({
      consent,
      states,
      resolveBackend,
      signal: lifetime.signal,
      getCaptureStore: () => captureStore,
      getGuardStore: () => guardStore,
      getTakeoverLease: () => ({ armed: true, leaseId: 'lease-obs', required: false, listenersConnected: true }),
      isHeld: () => false,
      isUnavailable: () => false,
    })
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
    const deps = {
      consent, captureStore, resolveBackend, redirector, capabilities, fastInput,
      isHeld: () => false, isUnavailable: () => false, snapLiveVision: () => {}, platform: 'win32' as const,
    }
    try {
      const clickRes = await dispatchOmniFastAction(
        deps,
        sid,
        { action: 'click', x: 500, y: 500 },
        { awaitObservation: true, observationTimeoutMs: 400 },
      )
      expect(clickRes).toMatchObject({
        handled: true,
        inputDelivered: true,
        uiChanged: true,
        focusChanged: true,
        activeWindow: '[chrome.exe] New Tab',
      })
      expect(roiCalls).toBeGreaterThanOrEqual(2)

      const waitRes = await dispatchOmniFastAction(deps, sid, { action: 'wait', waitMs: 100 })
      expect(waitRes).toMatchObject({
        handled: true,
        observeOnly: true,
        inputDelivered: false,
        performed: 'wait',
        activeWindow: '[chrome.exe] New Tab',
      })
      expect(execFn).toHaveBeenCalledTimes(1)

      const dragRes = await dispatchOmniFastAction(deps, sid, { action: 'drag', x: 100, y: 200, toX: 500, toY: 300 })
      expect(dragRes).toMatchObject({ handled: true, inputDelivered: true, performed: 'drag' })
      expect(execFn).toHaveBeenCalledTimes(2)
      expect(execFn.mock.calls[1]?.[0]).toMatchObject({ kind: 'drag', x: 192, y: 216, toX: 960, toY: 324 })
    } finally {
      redirector.dispose()
      consent.dispose()
      await states.dispose()
      await ctx.fiber.dispose()
    }
  })
})
