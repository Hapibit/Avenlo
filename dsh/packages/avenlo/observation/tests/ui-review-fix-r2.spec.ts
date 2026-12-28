import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import { ObservationConsentManager } from '../src/consent.ts'
import { createDesktopSkillStore } from '../src/skill-store.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { executeControlActionFlow } from '../src/tools-control.ts'
import type { DesktopSkillRecipe, ObservationAction } from '../src/types.ts'

const ALL_TARGETS = [
  'screen',
  'screen:all',
  'screen:2',
  'monitor:1',
  'Notepad',
  'pid:1234',
  'process:chrome',
  'title:Secret',
] as const

const NON_SCREEN_TARGETS = [
  'monitor:1',
  'Notepad',
  'pid:1234',
  'process:chrome',
  'title:Secret',
] as const

function createDirectHarness(sessionKey: string, skydive: boolean) {
  const ctx = new Context()
  const sid = SessionId(sessionKey)
  const agent = {
    id: sid,
    ctx,
    session: { id: sid, header: { origin: 'root' } },
  } as never
  ctx.provide('agents', { get: () => agent, roots: () => [agent] } as never)
  if (skydive) {
    ctx.provide('avenloSkydiveTurns', { has: (id: SessionId) => id === sid } as never)
  }
  const consent = new ObservationConsentManager(ctx, { canControl: () => true })
  const listWindows = vi.fn(async () => [{ id: 1234, windowId: '0x1001', processName: 'notepad.exe', title: 'Notepad', isForeground: true }])
  const inspectScreen = vi.fn(async (req: { target?: string }) => ({ target: req.target ?? 'screen' }))
  const performAction = vi.fn(async (action: ObservationAction) => ({ performed: action.kind }))
  const performExtendedAction = Object.assign(
    vi.fn(async (action: ObservationAction) => ({ performed: action.kind })),
    { verifiedPointer: true as const },
  )
  const prepareSpy = vi.fn()
  const dispatchFastSpy = vi.fn(async () => ({ status: 'fast_path_unavailable', reason: 'capability_missing' }))
  const captureStore = new ObservationCaptureStore()
  return {
    ctx,
    sid,
    agent,
    consent,
    listWindows,
    inspectScreen,
    performAction,
    performExtendedAction,
    prepareSpy,
    dispatchFastSpy,
    captureStore,
    runtimeBase: {
      ctx,
      consent,
      states: new ObservationStateRegistry(ctx),
      resolveBackend: () => ({ listWindows, inspectScreen, performAction, performExtendedAction }),
      captureStore,
      guardStore: { buildControlRiskContext: () => ({ riskInput: { actionKind: 'click' } }) },
      publishCoDrive: () => {},
    },
  }
}

describe('R2-J5 audio-only Skydive lockdown across all visual targets', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('denies grantTarget and authorize for screen, monitor, window, pid, process, and title targets when screen share is disallowed', async () => {
    const h = createDirectHarness('r2-j5-deny-all-targets', true)
    cleanups.push(() => { h.consent.dispose() })
    cleanups.push(() => h.ctx.fiber.dispose())

    h.consent.setScreenShareAllowed(h.sid, false)
    const sig = new AbortController().signal

    for (const target of ALL_TARGETS) {
      expect(h.consent.grantTarget(h.sid, 'observe', target), `grant observe ${target}`).toBe(false)
      expect(h.consent.grantTarget(h.sid, 'control', target), `grant control ${target}`).toBe(false)
      expect(h.consent.hasSessionGrant(h.sid, 'observe', target), `has observe ${target}`).toBe(false)
      expect(h.consent.hasSessionGrant(h.sid, 'control', target), `has control ${target}`).toBe(false)
      expect(h.consent.hasEffectiveSessionGrant(h.sid, 'observe', target), `eff observe ${target}`).toBe(false)
      expect(h.consent.hasEffectiveSessionGrant(h.sid, 'control', target), `eff control ${target}`).toBe(false)

      await expect(h.consent.authorize(h.agent, 'observe', target, sig), `auth observe ${target}`)
        .rejects.toMatchObject({ code: 'OBSERVE_DENIED' })
      await expect(h.consent.authorize(h.agent, 'control', target, sig), `auth control ${target}`)
        .rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    }

    expect(h.consent.activeTargets(h.sid, 'observe')).toEqual([])
    expect(h.consent.activeTargets(h.sid, 'control')).toEqual([])
  })

  it('immediately revokes all existing window/monitor/screen observe and control grants and hides leases on true -> false', async () => {
    const h = createDirectHarness('r2-j5-revoke-all-on-flip', true)
    cleanups.push(() => { h.consent.dispose() })
    cleanups.push(() => h.ctx.fiber.dispose())

    h.consent.setScreenShareAllowed(h.sid, true)
    for (const target of ALL_TARGETS) {
      expect(h.consent.grantTarget(h.sid, 'observe', target)).toBe(true)
      expect(h.consent.grantTarget(h.sid, 'control', target)).toBe(true)
    }
    const releaseObsLease = h.consent.beginActiveLease(h.sid, 'observe', 'Notepad')
    const releaseCtrlLease = h.consent.beginActiveLease(h.sid, 'control', 'monitor:1')
    const genBefore = h.consent.controlGeneration(h.sid)
    const obsSigBefore = h.consent.getSessionSignal(h.sid)
    const ctrlSigBefore = h.consent.getControlSignal(h.sid)

    h.consent.setScreenShareAllowed(h.sid, false)

    expect(h.consent.controlGeneration(h.sid)).toBeGreaterThan(genBefore)
    expect(obsSigBefore.aborted).toBe(true)
    expect(ctrlSigBefore.aborted).toBe(true)
    expect(h.consent.activeTargets(h.sid, 'observe')).toEqual([])
    expect(h.consent.activeTargets(h.sid, 'control')).toEqual([])

    for (const target of ALL_TARGETS) {
      expect(h.consent.hasSessionGrant(h.sid, 'observe', target), `revoked observe ${target}`).toBe(false)
      expect(h.consent.hasSessionGrant(h.sid, 'control', target), `revoked control ${target}`).toBe(false)
      expect(h.consent.hasEffectiveSessionGrant(h.sid, 'observe', target), `revoked eff observe ${target}`).toBe(false)
      expect(h.consent.hasEffectiveSessionGrant(h.sid, 'control', target), `revoked eff control ${target}`).toBe(false)
    }

    // Re-enabling screen share later must not resurrect previously revoked grants.
    h.consent.setScreenShareAllowed(h.sid, true)
    for (const target of ALL_TARGETS) {
      expect(h.consent.hasSessionGrant(h.sid, 'observe', target), `no resurrect observe ${target}`).toBe(false)
      expect(h.consent.hasSessionGrant(h.sid, 'control', target), `no resurrect control ${target}`).toBe(false)
    }

    releaseObsLease()
    releaseCtrlLease()
  })

  it('blocks executeControlActionFlow on Skydive fast-path, transactional path, and non-Skydive path for non-screen and ROI targets', async () => {
    const cases: Array<{ readonly label: string; readonly target: string; readonly extra?: Record<string, unknown> }> = [
      { label: 'monitor:1', target: 'monitor:1' },
      { label: 'Notepad', target: 'Notepad' },
      { label: 'pid:1234', target: 'pid:1234' },
      { label: 'process:chrome', target: 'process:chrome' },
      { label: 'title:Secret', target: 'title:Secret' },
      { label: 'Notepad-with-roi', target: 'Notepad', extra: { roi: { x: 0, y: 0, width: 120, height: 80 } } },
    ]

    for (const mode of ['skydive-fast-empty-cap', 'skydive-fast-cached-cap', 'skydive-transactional', 'non-skydive'] as const) {
      const skydive = mode !== 'non-skydive'
      const h = createDirectHarness(`r2-j5-flow-${mode}`, skydive)
      cleanups.push(() => { h.consent.dispose() })
      cleanups.push(() => h.ctx.fiber.dispose())
      h.consent.setScreenShareAllowed(h.sid, false)
      const grantSpy = vi.spyOn(h.consent, 'grantTarget')

      const cachedCap = {
        leaseId: 'lease-stale',
        targetLabel: 'Notepad',
        targetKey: 'window:notepad',
        target: { kind: 'window', label: 'Notepad' },
        perceptionGeneration: 1,
        securityGeneration: 1,
        expiresAt: Date.now() + 60_000,
        allowedFastActions: ['click'],
      }
      const runtime = mode === 'skydive-transactional'
        ? h.runtimeBase
        : {
          ...h.runtimeBase,
          fastInput: { dispatchFast: h.dispatchFastSpy },
          capabilities: {
            get: () => (mode === 'skydive-fast-cached-cap' ? cachedCap : undefined),
            prepare: h.prepareSpy,
            invalidate: () => {},
          },
        }

      for (const tc of cases) {
        const raw = { action: 'click', target: tc.target, x: 10, y: 10, ...tc.extra }
        await expect(
          executeControlActionFlow(runtime as never, h.agent, raw as never, new AbortController().signal),
          `${mode}:${tc.label}`,
        ).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
      }

      expect(grantSpy, `${mode} grantTarget`).not.toHaveBeenCalled()
      expect(h.prepareSpy, `${mode} capabilities.prepare`).not.toHaveBeenCalled()
      expect(h.dispatchFastSpy, `${mode} fastInput.dispatchFast`).not.toHaveBeenCalled()
      expect(h.performAction, `${mode} performAction`).not.toHaveBeenCalled()
      expect(h.performExtendedAction, `${mode} performExtendedAction`).not.toHaveBeenCalled()
    }
  })

  it('preserves normal grant, authorize, and control behavior when screenShareAllowed is undefined or true', async () => {
    for (const shareState of [undefined, true] as const) {
      const h = createDirectHarness(`r2-j5-allow-${String(shareState)}`, shareState === true)
      cleanups.push(() => { h.consent.dispose() })
      cleanups.push(() => h.ctx.fiber.dispose())

      if (shareState === true) {
        h.consent.setScreenShareAllowed(h.sid, true)
        h.captureStore.setLastWindows(h.sid, [{ id: 1234, windowId: '0x1001', processName: 'notepad.exe', title: 'Notepad', isForeground: true }])
      }
      expect(h.consent.isScreenShareAllowed(h.sid)).toBe(shareState)

      const sig = new AbortController().signal
      for (const target of NON_SCREEN_TARGETS) {
        expect(h.consent.grantTarget(h.sid, 'observe', target)).toBe(true)
        expect(h.consent.grantTarget(h.sid, 'control', target)).toBe(true)
        expect(h.consent.hasSessionGrant(h.sid, 'observe', target)).toBe(true)
        expect(h.consent.hasSessionGrant(h.sid, 'control', target)).toBe(true)
        expect(h.consent.hasEffectiveSessionGrant(h.sid, 'control', target)).toBe(true)
      }
      expect(h.consent.activeTargets(h.sid, 'control')).toEqual(expect.arrayContaining([...NON_SCREEN_TARGETS]))

      await expect(h.consent.authorize(h.agent, 'observe', 'Notepad', sig)).resolves.toMatchObject({ label: 'Notepad' })
      await expect(h.consent.authorize(h.agent, 'control', 'monitor:1', sig)).resolves.toMatchObject({ label: 'monitor:1' })

      const receipt = await executeControlActionFlow(
        h.runtimeBase as never,
        h.agent,
        { action: 'click', target: 'Notepad', x: 10, y: 10 },
        sig,
      )
      expect(receipt.performed).toBe('click')
      expect(h.performExtendedAction).toHaveBeenCalledTimes(1)
    }
  })

  it('blocks DesktopSkillStore.replaySkill before listWindows, element inspectScreen, and R2 previewShot when screen share is disallowed', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'avenlo-r2-j5-skill-'))
    cleanups.push(() => rm(tempRoot, { recursive: true, force: true }))
    const store = createDesktopSkillStore({ skillsDir: join(tempRoot, 'skills') })
    const recipe: DesktopSkillRecipe = {
      id: 'audio-only-blocked',
      name: 'Blocked R2 Skill',
      description: 'Should not probe windows or screen during audio-only call',
      parameters: [],
      steps: [
        {
          stepIndex: 0,
          action: 'click',
          riskTier: 'R2',
          targetSelector: 'Notepad',
          elementSelector: { role: 'button', name: '确认' },
          coords: { x: 12, y: 34 },
        },
      ],
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z',
    }
    await store.saveSkill(recipe, true)

    // Case 1: screenShareAllowed is already false before replaySkill enters the step loop.
    const h1 = createDirectHarness('r2-j5-skill-disallowed', true)
    cleanups.push(() => { h1.consent.dispose() })
    cleanups.push(() => h1.ctx.fiber.dispose())
    h1.consent.setScreenShareAllowed(h1.sid, false)
    const authSpy1 = vi.spyOn(h1.consent, 'authorize')

    const res1 = await store.replaySkill(recipe.id, {}, new AbortController().signal, {
      backend: { listWindows: h1.listWindows, inspectScreen: h1.inspectScreen, performAction: h1.performAction },
      consent: h1.consent,
      agent: h1.agent,
    })
    expect(res1.ok).toBe(false)
    expect(res1.error).toContain('屏幕共享')
    expect(h1.listWindows).not.toHaveBeenCalled()
    expect(h1.inspectScreen).not.toHaveBeenCalled()
    expect(h1.performAction).not.toHaveBeenCalled()
    expect(authSpy1).not.toHaveBeenCalled()

    // Case 2: screenShareAllowed flips true -> false mid-step before R2 previewShot.
    const h2 = createDirectHarness('r2-j5-skill-mid-step-flip', true)
    cleanups.push(() => { h2.consent.dispose() })
    cleanups.push(() => h2.ctx.fiber.dispose())
    h2.consent.setScreenShareAllowed(h2.sid, true)
    const inspectWithFlip = vi.fn(async (req: { target?: string; includeScreenshot?: boolean }) => {
      h2.consent.setScreenShareAllowed(h2.sid, false)
      return {
        target: req.target ?? 'Notepad',
        uiTree: {
          windowTitle: 'Notepad',
          processName: 'notepad.exe',
          pid: 1234,
          coordinateSpace: 'screen' as const,
          elements: [
            { id: 'e1', role: 'button', name: '确认', bounds: { x: 10, y: 10, w: 40, h: 20 } },
          ],
          truncated: false,
          visitedCount: 1,
          elapsedMs: 1,
        },
      }
    })
    const authSpy2 = vi.spyOn(h2.consent, 'authorize')

    const res2 = await store.replaySkill(recipe.id, {}, new AbortController().signal, {
      backend: { listWindows: h2.listWindows, inspectScreen: inspectWithFlip, performAction: h2.performAction },
      consent: h2.consent,
      agent: h2.agent,
    })
    expect(res2.ok).toBe(false)
    expect(res2.error).toContain('屏幕共享')
    // Only the initial element-lookup inspectScreen ran before the flip; R2 previewShot must NOT run.
    expect(inspectWithFlip).toHaveBeenCalledTimes(1)
    expect(h2.performAction).not.toHaveBeenCalled()
    expect(authSpy2).not.toHaveBeenCalled()

    // Case 3: mid-step flip on UIA miss must stop before broadInspect, OCR screenshot, and llmRecovery.
    const h3 = createDirectHarness('r2-j5-skill-mid-step-miss-flip', true)
    cleanups.push(() => { h3.consent.dispose() })
    cleanups.push(() => h3.ctx.fiber.dispose())
    h3.consent.setScreenShareAllowed(h3.sid, true)
    const missInspect = vi.fn(async (req: { target?: string }) => {
      h3.consent.setScreenShareAllowed(h3.sid, false)
      return { target: req.target ?? 'Notepad' }
    })
    const ocrSpy = vi.fn(async () => ({ ok: true as const, engine: 'windows_media_ocr' as const, fullText: '', lines: [], elapsedMs: 1 }))
    const llmRecoverySpy = vi.fn(async () => null)

    const res3 = await store.replaySkill(recipe.id, {}, new AbortController().signal, {
      backend: { listWindows: h3.listWindows, inspectScreen: missInspect, performAction: h3.performAction },
      consent: h3.consent,
      agent: h3.agent,
      ocrProvider: { id: 'mock-ocr', recognizePng: ocrSpy },
      llmRecovery: llmRecoverySpy,
    })
    expect(res3.ok).toBe(false)
    expect(res3.error).toContain('屏幕共享')
    expect(missInspect).toHaveBeenCalledTimes(1)
    expect(ocrSpy).not.toHaveBeenCalled()
    expect(llmRecoverySpy).not.toHaveBeenCalled()
  })

  it('bumps controlGeneration when setScreenShareAllowed(false) aborts an active control signal without prior grants', () => {
    const h = createDirectHarness('r2-j5-ctrl-abort-gen', true)
    cleanups.push(() => { h.consent.dispose() })
    cleanups.push(() => h.ctx.fiber.dispose())

    const genBefore = h.consent.controlGeneration(h.sid)
    const ctrlSig = h.consent.getControlSignal(h.sid)
    let genDuringAbort = -1
    ctrlSig.addEventListener('abort', () => {
      genDuringAbort = h.consent.controlGeneration(h.sid)
    }, { once: true })

    h.consent.setScreenShareAllowed(h.sid, false)
    expect(ctrlSig.aborted).toBe(true)
    expect(h.consent.controlGeneration(h.sid)).toBeGreaterThan(genBefore)
    expect(genDuringAbort).toBe(h.consent.controlGeneration(h.sid))
  })
})
