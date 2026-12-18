import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { createUserMessage, LlmAdapter, ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ExtendedObservationBackend } from '../src/backend.ts'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import { normalizeObservationTarget, ObservationConsentManager } from '../src/consent.ts'
import { InFlightControlRedirector } from '../src/in-flight-redirect.ts'
import * as observation from '../src/index.ts'
import { SkydiveCapabilityService } from '../src/skydive-capability.ts'
import { peekFreshSkydiveSnapshot } from '../src/skydive-direct-reflex.ts'
import { FAST_PATH_HARD_DEADLINE_MS, FastInputDispatcher } from '../src/skydive-fast-input.ts'
import { SkydiveInputVerificationService } from '../src/skydive-input-verify.ts'
import { isSkydiveLineRoute } from '../src/skydive-line-planner.ts'
import { resolveSecurityWindowIdentity, scheduleBackgroundSecurityUiScan } from '../src/skydive-security.ts'
import { tryExecuteSkydiveFastToolAction } from '../src/skydive-three-plane.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { ObservationGuardStore } from '../src/tools-verify.ts'
import type { ObservationAtomicAction, ObservationBackend, ObservedWindow, UiElementNode } from '../src/types.ts'
import { resolveWin32VirtualKey } from '../src/win32-fast-keyboard.ts'
import { bindVoiceHandoff } from './skydive-voice-fixture.ts'

const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02, 0x08, 0x02, 0x00, 0x00, 0x00, 0xfd, 0xd4, 0x9a, 0x73, 0x01,
])

describe('Skydive P0/P1 blind-audit TDD regressions', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('P0-4: dense window (150 elements, <=300, securityUiComplete=true) records full security coverage while genuinely truncated (>300) stays fail-closed', async () => {
    const ctx = new Context()
    const states = new ObservationStateRegistry(ctx)
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const sid = SessionId('dense-window-coverage')
    const win: ObservedWindow = {
      id: 700, processName: 'msedge.exe', title: 'Dense App', windowId: '7000', exePath: 'C:\\Edge\\msedge.exe', isForeground: true,
    }
    captureStore.mergeLastWindows(sid, [win], win)

    const makeEl = (i: number): UiElementNode => ({
      id: `e${String(i)}`, role: 'button', name: `Item ${String(i)}`,
      bounds: { x: 10 + (i % 10) * 20, y: 10 + Math.floor(i / 10) * 20, w: 18, h: 18 }, enabled: true,
    })
    const first90 = Array.from({ length: 90 }, (_, i) => makeEl(i))
    const overflow60 = Array.from({ length: 60 }, (_, i) => makeEl(90 + i))

    let securityComplete = true
    const backend: ObservationBackend = {
      listWindows: async () => [win],
      inspectScreen: async req => ({
        target: req.target ?? 'screen',
        windows: [win],
        activeWindow: win,
        uiTree: {
          windowTitle: win.title, processName: win.processName, pid: win.id, windowId: win.windowId,
          coordinateSpace: 'screen', truncated: true, visitedCount: 150, elapsedMs: 12, elements: first90,
        },
        securityUiOverflow: overflow60,
        securityUiComplete: securityComplete,
      } as never),
      performAction: async action => ({ performed: action.kind }),
    }

    try {
      const scanned = Promise.withResolvers<undefined>()
      scheduleBackgroundSecurityUiScan({
        backend, captureStore, guardStore, states, sessionId: sid, targetLabel: 'screen',
        signal: new AbortController().signal,
        onScanned: () => { scanned.resolve(undefined) },
      })
      await scanned.promise
      const winId = resolveSecurityWindowIdentity({ captureStore, states, sessionId: sid, targetKey: 'screen', targetLabel: 'screen', observedWindow: win })
      expect(guardStore.hasSecurityUiCoverage(captureStore, sid, 'screen', winId)).toBe(true)

      // Genuinely truncated scan (>300 elements, securityUiComplete=false) MUST NOT grant full coverage.
      guardStore.invalidateAllSecurityUiScans(sid)
      securityComplete = false
      const scanned2 = Promise.withResolvers<undefined>()
      scheduleBackgroundSecurityUiScan({
        backend, captureStore, guardStore, states, sessionId: sid, targetLabel: 'screen',
        signal: new AbortController().signal,
        onScanned: () => { scanned2.resolve(undefined) },
      })
      await scanned2.promise
      expect(guardStore.hasSecurityUiCoverage(captureStore, sid, 'screen', winId)).toBe(false)
    } finally {
      await states.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('P0-5 & P0-6: preserves pointerConfirmed CoDrive frame, stops probeFocusedElement TOCTOU on mid-probe hold, and blocks drag destination into password/R2 boxes', async () => {
    const ctx = new Context()
    const sessionId = SessionId('avenlo-skydive-p0-5-6')
    const win: ObservedWindow = {
      id: 800, processName: 'notepad.exe', title: 'Doc', windowId: '8000', exePath: 'C:\\Windows\\notepad.exe', isForeground: true,
    }
    const fakeAgent = { id: sessionId, session: { id: sessionId, status: 'running', isSubagent: false }, ctx } as unknown as Agent
    ctx.provide('agents', { get: (id: SessionId) => (id === sessionId ? fakeAgent : undefined), roots: () => [fakeAgent] } as never)
    ctx.provide('avenloSkydiveTurns', new Set<SessionId>([sessionId]) as never)

    const consent = new ObservationConsentManager(ctx, { canSkydiveAutoAuthorize: () => true })
    const states = new ObservationStateRegistry(ctx)
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const redirector = new InFlightControlRedirector()
    const abortCtrl = new AbortController()
    const coDriveEvents: Array<Record<string, unknown>> = []
    let held = false
    let probeGate: ReturnType<typeof Promise.withResolvers<undefined>> | undefined

    const executeSpy = vi.fn(async (action: ObservationAtomicAction) => ({
      performed: action.kind,
      coordinateSpace: 'screen' as const,
      deliveryMode: 'foreground' as const,
      fastMouse: true,
      observedCursorX: 120,
      observedCursorY: 140,
    }))
    const performExtendedAction = Object.assign(executeSpy, { verifiedPointer: true as const })
    const backend: ObservationBackend & Partial<ExtendedObservationBackend> = {
      listWindows: async () => [win],
      inspectScreen: async req => ({ target: req.target ?? 'notepad', windows: [win], activeWindow: win }),
      performAction: async action => ({ performed: action.kind }),
      performExtendedAction: performExtendedAction as never,
      probeFocusedElement: async () => {
        if (probeGate) await probeGate.promise
        return { activeWindow: '[notepad.exe] Doc', focusedElement: 'Edit' }
      },
    }

    const capabilities = new SkydiveCapabilityService({
      consent, states, getCaptureStore: () => captureStore, getGuardStore: () => guardStore,
      resolveBackend: () => backend,
      getTakeoverLease: () => ({ leaseId: 'lease-1', armed: true, required: true, listenersConnected: true }),
      isHeld: () => held, isUnavailable: () => false, signal: abortCtrl.signal,
    })
    const verification = new SkydiveInputVerificationService({
      ctx, resolveBackend: () => backend, getCaptureStore: () => captureStore, getGuardStore: () => guardStore, states,
    })
    const fastInput = new FastInputDispatcher({
      capabilities, verification, consent, getCaptureStore: () => captureStore, getGuardStore: () => guardStore,
      resolveBackend: () => backend, redirector, isHeld: () => held, isUnavailable: () => false,
      publishCoDrive: (ev) => { coDriveEvents.push(ev as unknown as Record<string, unknown>) },
      platform: 'win32',
    })

    try {
      await consent.authorize(fakeAgent, 'observe', 'notepad', abortCtrl.signal)
      await consent.authorize(fakeAgent, 'control', 'notepad', abortCtrl.signal)
      captureStore.mergeLastWindows(sessionId, [win], win)
      const targetKey = normalizeObservationTarget('notepad').key
      const winId = resolveSecurityWindowIdentity({ captureStore, sessionId, targetKey, targetLabel: 'notepad', observedWindow: win })
      guardStore.markSecurityUiScanned(sessionId, targetKey, winId)

      // P0-6: record a password box at (200, 500, 100x30) and R2 button at (400, 300, 100x30).
      captureStore.setSessionUiTree(sessionId, targetKey, 'notepad', {
        windowTitle: win.title, processName: win.processName, pid: win.id,
        ...(win.windowId !== undefined ? { windowId: win.windowId } : {}),
        coordinateSpace: 'screen', truncated: false, visitedCount: 2, elapsedMs: 1,
        elements: [
          { id: 'p1', role: 'edit', name: 'Password', isPassword: true, bounds: { x: 200, y: 500, w: 100, h: 30 }, enabled: true },
          { id: 'r1', role: 'button', name: '确认支付', bounds: { x: 400, y: 300, w: 100, h: 30 }, enabled: true },
        ],
      }, win)
      guardStore.recordSessionR2SemanticGuards({
        sessionId, targetKey, targetLabel: 'notepad', fallbackWindow: win,
        elements: [{ id: 'r1', role: 'button', name: '确认支付', bounds: { x: 400, y: 300, w: 100, h: 30 }, enabled: true }],
      })

      const cap = capabilities.prepare(sessionId, { targetLabel: 'notepad' })
      expect(cap).toBeDefined()

      // Drag from safe point (50, 50) INTO password box (240, 515) MUST block with password_blocked!
      const dragPwd = await fastInput.dispatchFast({
        requestId: 'req-drag-pwd', sessionId, leaseId: cap!.leaseId, targetLabel: cap!.targetLabel, targetIdentity: cap!.target,
        perceptionGeneration: cap!.perceptionGeneration, securityGeneration: cap!.securityGeneration,
        action: { kind: 'drag', target: 'notepad', x: 50, y: 50, toX: 240, toY: 515, button: 'left' },
        riskTier: 'R1', deadlineAt: performance.now() + FAST_PATH_HARD_DEADLINE_MS, source: 'model-tool', requiresVerification: false,
      }, cap)
      expect(dragPwd).toMatchObject({ status: 'fast_path_unavailable', reason: 'password_blocked' })

      // Drag from safe point (50, 50) INTO R2 button (450, 315) MUST block with r2_requires_transactional!
      const dragR2 = await fastInput.dispatchFast({
        requestId: 'req-drag-r2', sessionId, leaseId: cap!.leaseId, targetLabel: cap!.targetLabel, targetIdentity: cap!.target,
        perceptionGeneration: cap!.perceptionGeneration, securityGeneration: cap!.securityGeneration,
        action: { kind: 'drag', target: 'notepad', x: 50, y: 50, toX: 450, toY: 315, button: 'left' },
        riskTier: 'R1', deadlineAt: performance.now() + FAST_PATH_HARD_DEADLINE_MS, source: 'model-tool', requiresVerification: false,
      }, cap)
      expect(dragR2).toMatchObject({ status: 'fast_path_unavailable', reason: 'r2_requires_transactional' })

      // P0-5 TOCTOU: holding session while probeFocusedElement is in flight MUST abort before executeSpy runs!
      probeGate = Promise.withResolvers<undefined>()
      const keyPromise = fastInput.dispatchFast({
        requestId: 'req-toctou', sessionId, leaseId: cap!.leaseId, targetLabel: cap!.targetLabel, targetIdentity: cap!.target,
        perceptionGeneration: cap!.perceptionGeneration, securityGeneration: cap!.securityGeneration,
        action: { kind: 'press_key', target: 'notepad', key: 'Space' },
        riskTier: 'R1', deadlineAt: performance.now() + FAST_PATH_HARD_DEADLINE_MS, source: 'model-tool', requiresVerification: false,
      }, cap)
      await Promise.resolve()
      held = true
      probeGate.resolve(undefined)
      probeGate = undefined
      const keyRes = await keyPromise
      expect(keyRes).toMatchObject({ status: 'fast_path_unavailable', reason: 'control_stopped' })
      expect(executeSpy).toHaveBeenCalledTimes(0)
      held = false

      // P0-5: pointerConfirmed CoDrive frame MUST NOT be synchronously overwritten by `{ active: false, phase: 'paused' }`!
      coDriveEvents.length = 0
      const clickRes = await fastInput.dispatchFast({
        requestId: 'req-click-ripple', sessionId, leaseId: cap!.leaseId, targetLabel: cap!.targetLabel, targetIdentity: cap!.target,
        perceptionGeneration: cap!.perceptionGeneration, securityGeneration: cap!.securityGeneration,
        action: { kind: 'click', target: 'notepad', x: 60, y: 60, button: 'left' },
        riskTier: 'R1', deadlineAt: performance.now() + FAST_PATH_HARD_DEADLINE_MS, source: 'model-tool', requiresVerification: false,
      }, cap)
      expect(clickRes.status).toBe('input_ack')
      expect(coDriveEvents.at(-1)).toMatchObject({ active: true, phase: 'spotlight', pointerConfirmed: true, ripple: true })

      // P1-7: explicit mouseSpeed='natural' MUST fall back cleanly to transactional path instead of aborting mid-click.
      guardStore.markSecurityUiScanned(sessionId, targetKey, winId)
      const capNatural = capabilities.prepare(sessionId, { targetLabel: 'notepad' })
      expect(capNatural).toBeDefined()
      const naturalAttempt = await tryExecuteSkydiveFastToolAction({
        sessionId, fastInput, capabilities, captureStore, guardStore, states,
        raw: { action: 'click', target: 'notepad', x: 60, y: 60, mouseSpeed: 'natural' },
        preliminary: { kind: 'click', target: 'notepad', x: 60, y: 60, button: 'left' },
        preliminaryTarget: 'notepad', stepMeta: [],
        fastControl: { mouseSpeed: 'natural', cornerFailSafe: true, dryRun: false },
      })
      expect(naturalAttempt).toEqual({ kind: 'fallback', reason: 'unsupported_fast_action' })
    } finally {
      abortCtrl.abort()
      fastInput.dispose()
      verification.dispose()
      capabilities.dispose()
      consent.dispose()
      await states.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('P1-9 & Streaming: resolves literal Space/aliases on Win32 fast keyboard, enables streaming planner on vision models, and reuses screen initial frame', async () => {
    // P1-9: literal Space and aliases MUST resolve on fast Win32 keyboard engine.
    expect(resolveWin32VirtualKey(' ')).toEqual({ vk: 0x20, extended: false })
    expect(resolveWin32VirtualKey('pgdn')).toEqual({ vk: 0x22, extended: true })
    expect(resolveWin32VirtualKey('pgup')).toEqual({ vk: 0x21, extended: true })
    expect(resolveWin32VirtualKey('bksp')).toEqual({ vk: 0x08, extended: false })
    expect(resolveWin32VirtualKey('{ENTER}')).toEqual({ vk: 0x0d, extended: false })

    // Streaming: peekFreshSkydiveSnapshot reuses screen-scoped initial frame even without pid/hwnd.
    const captureStore = new ObservationCaptureStore()
    const sid = SessionId('screen-reuse-stream')
    const nowIso = new Date().toISOString()
    captureStore.setTargetGeometry(sid, 'screen', {
      outputWidth: 1280, outputHeight: 720, captureLeft: 0, captureTop: 0, cropWidth: 1920, cropHeight: 1080, capturedAt: nowIso,
    })
    captureStore.setLastScreenshot(sid, {
      png: TINY_PNG,
      targetKey: 'screen',
      fused: {
        owner: {},
        mode: 'standard',
        ref: { attachmentId: AttachmentId('att-screen-1'), mediaType: 'image/jpeg', bytes: 100, width: 1280, height: 720 },
      },
      expiresAt: Date.now() + 60_000,
    })
    const reused = peekFreshSkydiveSnapshot(captureStore, sid, 'screen')
    expect(reused?.image.attachmentId).toBe(AttachmentId('att-screen-1'))

    // Streaming: isSkydiveLineRoute enables streaming action="stream" on deepseek-v4-flash and qwen-flash too!
    const ctx = new Context()
    try {
      const makeRouteAgent = (provider: string, model: string) => ({
        ctx,
        options: { provider, model },
        session: { requestHeader: () => ({ config: { provider, model } }) },
      }) as unknown as Agent
      expect(isSkydiveLineRoute(makeRouteAgent('deepseek-official', 'deepseek-flash'))).toBe(true)
      expect(isSkydiveLineRoute(makeRouteAgent('deepseek-official', 'deepseek-v4-flash'))).toBe(true)
      expect(isSkydiveLineRoute(makeRouteAgent('aliyun-bailian', 'qwen-flash'))).toBe(true)
      expect(isSkydiveLineRoute(makeRouteAgent('aliyun-bailian', 'qwen-plus'))).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('P0-2 & P0-3: Turn-1 first click hits fast path after initial frame AND re-arms automatically for immediate follow-up type_text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'avenlo-p0-t1-'))
    tempDirs.push(dir)
    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
      await ctx.plugin(PluginState)
      ctx.provide('attachments', {
        imageLimits: { maxImageBytes: 5_000_000, maxMessageImageBytes: 10_000_000, maxImagesPerMessage: 4, mediaTypes: ['image/png', 'image/jpeg'] },
        saveImage: async (input: { data: Uint8Array; mediaType: 'image/png' | 'image/jpeg'; name?: string }) => ({
          attachmentId: AttachmentId('att-t1-init'),
          mediaType: input.mediaType,
          bytes: input.data.byteLength,
          width: 1280,
          height: 720,
          ...(input.name ? { name: input.name } : {}),
        }),
        encodePreviewJpeg: async (data: Uint8Array) => data,
      } as never)

      const win: ObservedWindow = {
        id: 901, processName: 'msedge.exe', title: 'Browser', windowId: '9010', exePath: 'C:\\Edge\\msedge.exe', isForeground: true,
      }
      const fastFlags: boolean[] = []
      const performExtendedAction = Object.assign(
        vi.fn(async (action: ObservationAtomicAction, opts?: { fastPreparedTarget?: boolean }) => {
          fastFlags.push(opts?.fastPreparedTarget === true)
          return {
            performed: action.kind,
            coordinateSpace: 'screen' as const,
            deliveryMode: 'foreground' as const,
            ...(action.kind === 'type_text' ? { fastKeyboard: true } : { fastMouse: true, observedCursorX: 300, observedCursorY: 200 }),
          }
        }),
        { verifiedPointer: true as const },
      )
      ctx.provide('avenloObservationBackend', {
        listWindows: async () => [win],
        inspectScreen: async (req: { target?: string; includeUiTree?: boolean }) => ({
          target: req.target ?? 'screen',
          windows: [win],
          activeWindow: win,
          screenshotPng: TINY_PNG,
          screenshotWidth: 1280,
          screenshotHeight: 720,
          captureGeometry: {
            outputWidth: 1280, outputHeight: 720, captureLeft: 0, captureTop: 0,
            cropWidth: 1920, cropHeight: 1080, pid: win.id, hwnd: 9010, capturedAt: new Date().toISOString(),
          },
          ...(req.includeUiTree
            ? {
              uiTree: {
                windowTitle: win.title, processName: win.processName, pid: win.id, windowId: win.windowId,
                coordinateSpace: 'screen', truncated: false, visitedCount: 1, elapsedMs: 2,
                elements: [{ id: 'e1', role: 'edit', name: 'Search', bounds: { x: 250, y: 180, w: 200, h: 32 }, enabled: true }],
              },
            }
            : {}),
        }),
        performAction: async (action: ObservationAtomicAction) => ({ performed: action.kind }),
        performExtendedAction,
      } as never)

      bindVoiceHandoff(ctx)
      await ctx.plugin(observation, { enableControl: true })

      let runErr: unknown
      const turnHook: { run?: () => Promise<void> } = {}
      ctx.llm.registerAdapter(['mock'], new (class extends LlmAdapter {
        override async resolveModel(provider: string, model: string) {
          return { provider, id: model, name: model, context: { contextWindow: 8192 }, inputModalities: ['text', 'image'] as const }
        }
        override async *stream(): AsyncIterable<StreamChunk> {
          try { await turnHook.run?.() } catch (err: unknown) { runErr = err }
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'turn1-fast-done' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      })())

      const loop = await mountAgentLoopTestHarness(ctx)
      const agent = await loop.create(SessionId('avenlo-skydive-t1-fast'), { provider: 'mock', model: 'mock' })
      const pulse = ctx.get('avenloDesktopPulse')!

      // Simulate call connect prewarm + speech-end initial frame before Turn 1 starts!
      pulse.prewarmSkydivePerception?.(agent.session.id)
      const initial = await pulse.captureSkydiveInitialFrame?.(agent.session.id)
      expect(initial).toBeDefined()
      // Let background UIA security scan finish before Turn-1 action fires.
      await new Promise(resolve => setTimeout(resolve, 40))

      turnHook.run = async () => {
        const clickRes = await ctx.tools.execute({
          name: 'avenlo_observe_act',
          callId: ToolCallId('t1-fast-click'),
          arguments: { action: 'click', target: 'screen', x: 300, y: 200, return_screenshot: 'none' },
          agent,
          signal: new AbortController().signal,
        })
        expect(clickRes.isError, JSON.stringify(clickRes)).toBe(false)

        // Allow post-click background re-arm scan to settle, then immediately type_text!
        await new Promise(resolve => setTimeout(resolve, 40))
        const typeRes = await ctx.tools.execute({
          name: 'avenlo_observe_act',
          callId: ToolCallId('t1-fast-type'),
          arguments: { action: 'type_text', target: 'screen', text: 'hello', return_screenshot: 'none' },
          agent,
          signal: new AbortController().signal,
        })
        expect(typeRes.isError, JSON.stringify(typeRes)).toBe(false)
      }

      agent.followup(createUserMessage({
        source: { kind: 'avenlo-voice', skydive: true },
        content: [{ type: 'text', text: '点击搜索框输入 hello' }],
      }))
      await agent.whenIdle()
      if (runErr !== undefined) throw runErr

      // BOTH Turn-1 click AND follow-up type_text MUST hit the < 100 ms fast path!
      expect(fastFlags).toEqual([true, true])
    } finally {
      await ctx.fiber.dispose()
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
    }
  })
})
