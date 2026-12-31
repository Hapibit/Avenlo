import { executeSingleTool, mountChatAgentLoopTestHarness } from './_test-barrel.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { createUserMessage, LlmAdapter, ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ExtendedObservationBackend } from '../src/backend.ts'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import { normalizeObservationTarget, ObservationConsentManager } from '../src/consent.ts'
import { InFlightControlRedirector } from '../src/in-flight-redirect.ts'
import * as observation from './_test-barrel.ts'
import { resolveSecurityWindowIdentity } from '../src/skydive-security.ts'
import {
  SkydiveCapabilityService,
  type ActiveTakeoverLeaseSnapshot,
  type PreparedControlCapability,
} from '../src/skydive-capability.ts'
import {
  FAST_PATH_HARD_DEADLINE_MS,
  FastInputDispatcher,
  type ActionEnvelope,
  type FastInputAckEvent,
} from '../src/skydive-fast-input.ts'
import {
  SkydiveInputVerificationService,
  type SkydiveVerificationOutcome,
} from '../src/skydive-input-verify.ts'
import { tryExecuteSkydiveFastToolAction } from '../src/skydive-three-plane.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { executeControlActionFlow } from '../src/tools-control.ts'
import { ObservationGuardStore } from '../src/tools-verify.ts'
import { CONTROL_ALLOW_ONCE_LABEL, DENY_LABEL } from '../src/types.ts'
import type {
  CoDriveEvent,
  ObservationAtomicAction,
  ObservationBackend,
  ObservationControlReceipt,
  ObservedWindow,
  RoiGrayscaleSample,
} from '../src/types.ts'

const TINY_PNG_A = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02, 0x08, 0x02, 0x00, 0x00, 0x00, 0xfd, 0xd4, 0x9a, 0x73, 0x01,
])
const TINY_PNG_B = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02, 0x08, 0x02, 0x00, 0x00, 0x00, 0xfd, 0xd4, 0x9a, 0x73, 0x02,
])

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx] ?? 0
}

function summarizeMs(samples: readonly number[]) {
  const sorted = [...samples].sort((a, b) => a - b)
  const round = (v: number) => Number(v.toFixed(3))
  return {
    count: sorted.length,
    min: round(sorted[0] ?? 0),
    p50: round(percentile(sorted, 50)),
    p95: round(percentile(sorted, 95)),
    p99: round(percentile(sorted, 99)),
    max: round(sorted[sorted.length - 1] ?? 0),
  }
}

interface ThreePlaneHarness {
  readonly ctx: Context
  readonly sessionId: SessionId
  readonly consent: ObservationConsentManager
  readonly states: ObservationStateRegistry
  readonly captureStore: ObservationCaptureStore
  readonly guardStore: ObservationGuardStore
  readonly redirector: InFlightControlRedirector
  readonly capabilities: SkydiveCapabilityService
  readonly verification: SkydiveInputVerificationService
  readonly fastInput: FastInputDispatcher
  readonly ackEvents: FastInputAckEvent[]
  readonly coDriveEvents: CoDriveEvent[]
  readonly executeSpy: ReturnType<typeof vi.fn>
  readonly backend: ObservationBackend & Partial<ExtendedObservationBackend>
  readonly setClock: (nowMs: number) => void
  readonly setLease: (next: ActiveTakeoverLeaseSnapshot) => void
  readonly setHeld: (held: boolean) => void
  readonly setUnavailable: (unavail: boolean) => void
  readonly setFocusedPassword: (pwd: boolean) => void
  readonly setForegroundWindow: (win: ObservedWindow) => void
  readonly setExecuteImpl: (
    fn: (action: ObservationAtomicAction, opts: unknown, signal?: AbortSignal) => Promise<ObservationControlReceipt>,
  ) => void
  readonly setRoiImpl: (fn: () => Promise<RoiGrayscaleSample | null>) => void
  readonly grantControl: (targetLabel?: string) => Promise<void>
  readonly armCapability: (targetLabel?: string) => Promise<PreparedControlCapability>
  readonly makeEnvelope: (
    cap: PreparedControlCapability,
    action: ObservationAtomicAction,
    overrides?: Partial<ActionEnvelope>,
  ) => ActionEnvelope
  readonly dispose: () => Promise<void>
}

function createThreePlaneHarness(options: {
  readonly targetLabel?: string
  readonly initialWindow?: ObservedWindow
  readonly ttlMs?: number
  readonly useRealClock?: boolean
} = {}): ThreePlaneHarness {
  const ctx = new Context()
  const sessionId = SessionId('avenlo-skydive-three-plane')
  const targetLabel = options.targetLabel ?? 'notepad'
  const initialWindow: ObservedWindow = options.initialWindow ?? {
    id: 4040,
    processName: 'notepad.exe',
    title: 'Notes',
    windowId: '7788',
    exePath: 'C:\\Windows\\notepad.exe',
    isForeground: true,
  }

  let virtualNow = 100_000
  const nowFn = options.useRealClock ? () => Date.now() : () => virtualNow
  const perfNowFn = options.useRealClock ? () => performance.now() : () => virtualNow

  let lease: ActiveTakeoverLeaseSnapshot = {
    leaseId: 'lease-armed-1',
    armed: true,
    required: true,
    listenersConnected: true,
  }
  let held = false
  let unavailable = false
  let focusedPassword = false
  let currentWindow = initialWindow
  let reqSeq = 0

  const fakeAgent: Agent = {
    id: sessionId,
    session: { id: sessionId, status: 'running', isSubagent: false },
    ctx,
  } as never
  ctx.provide('agents', {
    get: (id: SessionId) => (id === sessionId ? fakeAgent : undefined),
    roots: () => [fakeAgent],
  } as never)
  ctx.provide('avenloSkydiveTurns', new Set<SessionId>([sessionId]) as never)

  const consent = new ObservationConsentManager(ctx, { canControl: () => true })
  const states = new ObservationStateRegistry(ctx)
  const captureStore = new ObservationCaptureStore()
  const guardStore = new ObservationGuardStore(nowFn)
  const redirector = new InFlightControlRedirector()

  let executeImpl: (
    action: ObservationAtomicAction,
    opts: unknown,
    signal?: AbortSignal,
  ) => Promise<ObservationControlReceipt> = async action => ({
    performed: action.kind,
    coordinateSpace: 'screen',
    deliveryMode: 'foreground',
    ...(action.kind === 'press_key' || action.kind === 'hotkey' || action.kind === 'type_text'
      ? { fastKeyboard: true }
      : { fastMouse: true, observedCursorX: 'x' in action ? action.x : 120, observedCursorY: 'y' in action ? action.y : 140 }),
  })

  let roiImpl: () => Promise<RoiGrayscaleSample | null> = async () => ({
    roiBounds: { left: 100, top: 100, width: 8, height: 8 },
    luma: new Uint8Array(64).fill(200),
    captureMs: 1,
    fallbackUsed: false,
  })

  const executeSpy = vi.fn(
    async (action: ObservationAtomicAction, opts: unknown, signal?: AbortSignal) => executeImpl(action, opts, signal),
  )
  const performExtendedAction = Object.assign(executeSpy, { verifiedPointer: true as const })

  const nextScreenshotBytes = TINY_PNG_B
  let savedSeq = 0
  ctx.provide('attachments', {
    saveImage: async (input: { data: Uint8Array; mediaType: 'image/png' | 'image/jpeg'; name?: string }) => ({
      attachmentId: AttachmentId(`att-3p-${String(++savedSeq)}`),
      mediaType: input.mediaType,
      bytes: input.data.byteLength,
      width: 1280,
      height: 720,
      ...(input.name ? { name: input.name } : {}),
    }),
    encodePreviewJpeg: async (data: Uint8Array) => data,
  } as never)

  const backend: ObservationBackend & Partial<ExtendedObservationBackend> = {
    listWindows: async () => [currentWindow],
    inspectScreen: async req => ({
      target: req.target ?? targetLabel,
      windows: [currentWindow],
      activeWindow: currentWindow,
      screenshotPng: nextScreenshotBytes,
      screenshotWidth: 1280,
      screenshotHeight: 720,
      captureGeometry: {
        outputWidth: 1280,
        outputHeight: 720,
        captureLeft: 0,
        captureTop: 0,
        cropWidth: 1280,
        cropHeight: 720,
        pid: currentWindow.id,
        hwnd: Number(currentWindow.windowId ?? 7788),
        capturedAt: new Date(nowFn()).toISOString(),
      },
    }),
    performAction: async action => ({ performed: action.kind }),
    performExtendedAction: performExtendedAction as never,
    probeFocusedElement: async () => ({
      activeWindow: `[${currentWindow.processName}] ${currentWindow.title}`,
      focusedElement: focusedPassword ? 'PasswordEdit' : 'Document',
      ...(focusedPassword ? { isPassword: true } : {}),
    }),
    sampleRoiGrayscale: async () => roiImpl(),
  }

  const abortCtrl = new AbortController()
  const ackEvents: FastInputAckEvent[] = []
  const coDriveEvents: CoDriveEvent[] = []

  const capabilities = new SkydiveCapabilityService({
    consent,
    states,
    getCaptureStore: () => captureStore,
    getGuardStore: () => guardStore,
    resolveBackend: () => backend,
    getTakeoverLease: () => lease,
    isHeld: () => held,
    isUnavailable: () => unavailable,
    signal: abortCtrl.signal,
    ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
    now: nowFn,
  })

  const verification = new SkydiveInputVerificationService({
    ctx,
    resolveBackend: () => backend,
    getCaptureStore: () => captureStore,
    getGuardStore: () => guardStore,
    states,
    onSceneChanged: (sid) => {
      capabilities.invalidate(sid)
    },
    now: perfNowFn,
  })

  const fastInput = new FastInputDispatcher({
    capabilities,
    verification,
    consent,
    getCaptureStore: () => captureStore,
    getGuardStore: () => guardStore,
    resolveBackend: () => backend,
    redirector,
    isHeld: () => held,
    isUnavailable: () => unavailable,
    publishCoDrive: (ev) => { coDriveEvents.push(ev) },
    onInputAck: (ev) => { ackEvents.push(ev) },
    platform: 'win32',
    now: perfNowFn,
    wallClockNow: nowFn,
  })

  const grantControl = async (label = targetLabel): Promise<void> => {
    await consent.authorize(fakeAgent, 'observe', label, abortCtrl.signal)
    await consent.authorize(fakeAgent, 'control', label, abortCtrl.signal)
  }

  const armCapability = async (label = targetLabel): Promise<PreparedControlCapability> => {
    await grantControl(label)
    captureStore.mergeLastWindows(sessionId, [currentWindow], currentWindow)
    const targetKey = normalizeObservationTarget(label).key
    const winIdentity = resolveSecurityWindowIdentity({
      captureStore,
      sessionId,
      targetKey,
      targetLabel: label,
      observedWindow: currentWindow,
    })
    guardStore.markSecurityUiScanned(sessionId, targetKey, winIdentity)
    const prepared = capabilities.prepare(sessionId, { targetLabel: label })
    if (prepared === undefined) throw new Error('expected capability to arm')
    return prepared
  }

  const makeEnvelope = (
    cap: PreparedControlCapability,
    action: ObservationAtomicAction,
    overrides: Partial<ActionEnvelope> = {},
  ): ActionEnvelope => ({
    requestId: `req-${String(++reqSeq)}`,
    sessionId,
    leaseId: cap.leaseId,
    targetLabel: cap.targetLabel,
    targetIdentity: cap.target,
    perceptionGeneration: cap.perceptionGeneration,
    securityGeneration: cap.securityGeneration,
    action,
    riskTier: 'R1',
    deadlineAt: perfNowFn() + FAST_PATH_HARD_DEADLINE_MS,
    source: 'voice-reflex',
    requiresVerification: false,
    mouseSpeed: 'instant',
    ...overrides,
  })

  return {
    ctx,
    sessionId,
    consent,
    states,
    captureStore,
    guardStore,
    redirector,
    capabilities,
    verification,
    fastInput,
    ackEvents,
    coDriveEvents,
    executeSpy,
    backend,
    setClock: (ms) => { virtualNow = ms },
    setLease: (next) => { lease = next },
    setHeld: (next) => { held = next },
    setUnavailable: (next) => { unavailable = next },
    setFocusedPassword: (pwd) => { focusedPassword = pwd },
    setForegroundWindow: (win) => {
      currentWindow = win
      captureStore.mergeLastWindows(sessionId, [win], win)
    },
    setExecuteImpl: (fn) => { executeImpl = fn },
    setRoiImpl: (fn) => { roiImpl = fn },
    grantControl,
    armCapability,
    makeEnvelope,
    dispose: async () => {
      abortCtrl.abort()
      fastInput.dispose()
      verification.dispose()
      capabilities.dispose()
      consent.dispose()
      await states.dispose()
      await ctx.fiber.dispose()
    },
  }
}

describe('Skydive 3-plane < 100 ms fast input architecture', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('meets < 100 ms hot-path SLA across 1,050 samples (click, press_key, scroll) with zero OCR/UIA/IPC/LLM waits', async () => {
    const h = createThreePlaneHarness({ useRealClock: true, ttlMs: 60_000 })
    try {
      const toNativeAll: number[] = []
      const toAckAll: number[] = []
      const perKind: Record<'click' | 'press_key' | 'scroll', number[]> = { click: [], press_key: [], scroll: [] }

      let cap = await h.armCapability('notepad')
      const kinds: readonly ('click' | 'press_key' | 'scroll')[] = ['click', 'press_key', 'scroll']

      for (let i = 0; i < 1050; i += 1) {
        const kind = kinds[i % 3]!
        const action: ObservationAtomicAction = kind === 'click'
          ? { kind: 'click', target: 'notepad', x: 220 + (i % 40), y: 180 + (i % 30), button: 'left' }
          : kind === 'press_key'
            ? { kind: 'press_key', target: 'notepad', key: 'ArrowRight' }
            : { kind: 'scroll', target: 'notepad', deltaY: -3 }

        const env = h.makeEnvelope(cap, action, {
          source: kind === 'press_key' ? 'voice-reflex' : kind === 'click' ? 'omni' : 'model-tool',
          requiresVerification: false,
        })
        const res = await h.fastInput.dispatchFast(env, cap)
        expect(res.status).toBe('input_ack')
        if (res.status !== 'input_ack') continue
        expect(res.verified).toBe(false)
        expect(res.timings.native_dispatch_start_at).toBeDefined()
        expect(res.timings.native_input_ack_at).toBeDefined()

        const toNative = (res.timings.native_dispatch_start_at ?? 0) - res.timings.fast_dispatch_received_at
        const toAck = (res.timings.native_input_ack_at ?? 0) - res.timings.fast_dispatch_received_at
        expect(toNative).toBeGreaterThanOrEqual(0)
        expect(toAck).toBeGreaterThanOrEqual(toNative)
        toNativeAll.push(toNative)
        toAckAll.push(toAck)
        perKind[kind].push(toAck)

        // Mutating click invalidates capability by design; Control Plane re-arms off the hot path.
        if (kind === 'click') {
          cap = await h.armCapability('notepad')
        }
      }

      const nativeStats = summarizeMs(toNativeAll)
      const ackStats = summarizeMs(toAckAll)
      const byKindStats = {
        click: summarizeMs(perKind.click),
        press_key: summarizeMs(perKind.press_key),
        scroll: summarizeMs(perKind.scroll),
      }
      console.log(JSON.stringify({
        benchmark: 'skydive-three-plane-fast-input',
        samples: 1050,
        dispatchToNativeMs: nativeStats,
        dispatchToAckMs: ackStats,
        byKindDispatchToAckMs: byKindStats,
      }))

      expect(h.executeSpy).toHaveBeenCalledTimes(1050)
      expect(h.ackEvents).toHaveLength(1050)
      expect(nativeStats.p95).toBeLessThanOrEqual(10)
      expect(ackStats.p50).toBeLessThanOrEqual(20)
      expect(ackStats.p95).toBeLessThanOrEqual(50)
      expect(ackStats.max).toBeLessThanOrEqual(100)
    } finally {
      await h.dispose()
    }
  })

  it('enforces all 14 mandatory failure paths: stale/revoked/mismatched/R2/password/abort/no-retry/concurrency', async () => {
    const h = createThreePlaneHarness({ ttlMs: 4_000 })
    try {
      const click: ObservationAtomicAction = { kind: 'click', target: 'notepad', x: 200, y: 200, button: 'left' }

      // 1 & 10. Expired capability returns fast_path_unavailable immediately without waiting or remediating.
      const cap1 = await h.armCapability()
      h.setClock(105_000)
      const t0 = performance.now()
      const expired = await h.fastInput.dispatchFast(h.makeEnvelope(cap1, click), cap1)
      expect(performance.now() - t0).toBeLessThan(20)
      expect(expired.status).toBe('fast_path_unavailable')
      if (expired.status === 'fast_path_unavailable') expect(expired.reason).toBe('capability_expired')
      expect(h.executeSpy).toHaveBeenCalledTimes(0)

      // 2. Lease not armed.
      h.setClock(100_000)
      const cap2 = await h.armCapability()
      h.setLease({ leaseId: 'lease-armed-1', armed: false, required: true, listenersConnected: true })
      const notArmed = await h.fastInput.dispatchFast(h.makeEnvelope(cap2, click), cap2)
      expect(notArmed).toMatchObject({ status: 'fast_path_unavailable', reason: 'lease_not_armed' })

      // 3. Lease revoked.
      h.setLease({ armed: false, required: true, listenersConnected: true })
      const revoked = await h.fastInput.dispatchFast(h.makeEnvelope(cap2, click), cap2)
      expect(revoked).toMatchObject({ status: 'fast_path_unavailable', reason: 'lease_revoked' })
      h.setLease({ leaseId: 'lease-armed-1', armed: true, required: true, listenersConnected: true })

      // 4. controlGeneration changed.
      const cap4 = await h.armCapability()
      h.consent.revokeControlSession(h.sessionId)
      await h.grantControl('notepad')
      const ctrlGen = await h.fastInput.dispatchFast(h.makeEnvelope(cap4, click), cap4)
      expect(ctrlGen).toMatchObject({ status: 'fast_path_unavailable', reason: 'control_generation_changed' })

      // 5. sessionGeneration changed.
      const cap5 = await h.armCapability()
      h.states.clear(h.sessionId)
      const sessGen = await h.fastInput.dispatchFast(h.makeEnvelope(cap5, click), cap5)
      expect(sessGen).toMatchObject({ status: 'fast_path_unavailable', reason: 'session_generation_changed' })

      // 6. HWND / PID changed.
      const cap6 = await h.armCapability()
      h.setForegroundWindow({
        id: 9999,
        processName: 'notepad.exe',
        title: 'Other Window',
        windowId: '99999',
        exePath: 'C:\\Windows\\notepad.exe',
        isForeground: true,
      })
      const targetChanged = await h.fastInput.dispatchFast(h.makeEnvelope(cap6, click), cap6)
      expect(targetChanged).toMatchObject({ status: 'fast_path_unavailable', reason: 'stale_target' })

      // 7. exePath mismatch (same HWND/PID reused or spoofed binary).
      h.setForegroundWindow({
        id: 4040,
        processName: 'notepad.exe',
        title: 'Notes',
        windowId: '7788',
        exePath: 'C:\\Windows\\notepad.exe',
        isForeground: true,
      })
      const cap7 = await h.armCapability()
      h.setForegroundWindow({
        id: 4040,
        processName: 'notepad.exe',
        title: 'Notes',
        windowId: '7788',
        exePath: 'C:\\Temp\\impostor.exe',
        isForeground: true,
      })
      const exeMismatch = await h.fastInput.dispatchFast(h.makeEnvelope(cap7, click), cap7)
      expect(exeMismatch).toMatchObject({ status: 'fast_path_unavailable', reason: 'exe_mismatch' })

      // Restore valid window.
      h.setForegroundWindow({
        id: 4040,
        processName: 'notepad.exe',
        title: 'Notes',
        windowId: '7788',
        exePath: 'C:\\Windows\\notepad.exe',
        isForeground: true,
      })

      // 8. User takeover / hold before action.
      const cap8 = await h.armCapability()
      h.setHeld(true)
      const heldRes = await h.fastInput.dispatchFast(h.makeEnvelope(cap8, click), cap8)
      expect(heldRes).toMatchObject({ status: 'fast_path_unavailable', reason: 'control_stopped' })
      h.setHeld(false)

      // 11. Dual-layer R2 safety gate: R2 actions MUST fail closed on the fast path.
      const cap11 = await h.armCapability()
      const r2Blocked = await h.fastInput.dispatchFast(h.makeEnvelope(cap11, click, { riskTier: 'R2' }), cap11)
      expect(r2Blocked).toMatchObject({ status: 'fast_path_unavailable', reason: 'r2_requires_transactional' })
      expect(h.executeSpy).toHaveBeenCalledTimes(0)

      // Focused password field no longer blocks fast keyboard input.
      h.setFocusedPassword(true)
      const pwdRes = await h.fastInput.dispatchFast(
        h.makeEnvelope(cap11, { kind: 'press_key', target: 'notepad', key: 'Space' }),
        cap11,
      )
      expect(pwdRes).toMatchObject({ status: 'input_ack', performed: 'press_key' })
      h.setFocusedPassword(false)
      expect(h.executeSpy).toHaveBeenCalledTimes(1)
      h.executeSpy.mockClear()

      // 9 & 12. User Esc / abort during action fails cleanly and NEVER auto-retries.
      const cap9 = await h.armCapability()
      const inFlightGate = Promise.withResolvers<undefined>()
      h.setExecuteImpl(async (_action, _opts, sig) => {
        await inFlightGate.promise
        if (sig?.aborted) throw new Error('aborted by esc')
        return { performed: 'click', coordinateSpace: 'screen', deliveryMode: 'foreground', fastMouse: true }
      })
      const escPromise = h.fastInput.dispatchFast(h.makeEnvelope(cap9, click), cap9)
      await Promise.resolve()
      h.consent.revokeControlSession(h.sessionId)
      inFlightGate.resolve(undefined)
      const escResult = await escPromise
      expect(escResult.status).toBe('failed')
      expect(h.executeSpy).toHaveBeenCalledTimes(1)

      // 14. Concurrent multi-source dispatches never cross-wire requestId / leaseId (2nd gets control_busy).
      const cap14 = await h.armCapability()
      const gate14 = Promise.withResolvers<undefined>()
      h.setExecuteImpl(async (action) => {
        await gate14.promise
        return { performed: action.kind, coordinateSpace: 'screen', deliveryMode: 'foreground', fastKeyboard: true }
      })
      const envA = h.makeEnvelope(cap14, { kind: 'press_key', target: 'notepad', key: 'ArrowUp' }, {
        requestId: 'req-source-A',
        source: 'voice-reflex',
      })
      const envB = h.makeEnvelope(cap14, { kind: 'scroll', target: 'notepad', deltaY: -2 }, {
        requestId: 'req-source-B',
        source: 'omni',
      })
      const pA = h.fastInput.dispatchFast(envA, cap14)
      await Promise.resolve()
      const resB = await h.fastInput.dispatchFast(envB, cap14)
      expect(resB).toMatchObject({
        status: 'fast_path_unavailable',
        requestId: 'req-source-B',
        leaseId: cap14.leaseId,
        reason: 'control_busy',
      })
      gate14.resolve(undefined)
      const resA = await pA
      expect(resA).toMatchObject({
        status: 'input_ack',
        requestId: 'req-source-A',
        leaseId: cap14.leaseId,
        verified: false,
      })
      expect(h.executeSpy).toHaveBeenCalledTimes(2)

      // 13. Background verification failure (`unknown`) never auto-resends input.
      const cap13 = await h.armCapability()
      h.setExecuteImpl(async action => ({
        performed: action.kind,
        coordinateSpace: 'screen',
        deliveryMode: 'foreground',
        fastKeyboard: true,
      }))
      h.setRoiImpl(async () => { throw new Error('roi sensor crashed') })
      const beforeVerifyFail = h.executeSpy.mock.calls.length
      const res13 = await h.fastInput.dispatchFast(
        h.makeEnvelope(cap13, { kind: 'press_key', target: 'notepad', key: 'ArrowDown' }, { requiresVerification: true }),
        cap13,
        {
          baseline: {
            roiPoint: { x: 100, y: 100 },
            roi: {
              roiBounds: { left: 100, top: 100, width: 8, height: 8 },
              luma: new Uint8Array(64).fill(10),
              captureMs: 1,
              fallbackUsed: false,
            },
          },
        },
      )
      expect(res13.status).toBe('input_ack')
      if (res13.status === 'input_ack') {
        const outcome = await res13.verificationPromise
        expect(outcome?.status).toBe('unknown')
        expect(outcome?.requestId).toBe(res13.requestId)
      }
      expect(h.executeSpy).toHaveBeenCalledTimes(beforeVerifyFail + 1)
    } finally {
      await h.dispose()
    }
  })

  it('separates input_ack from async verification, shares requestId, invalidates capability on scene change, and supports stream wait vs non-wait', async () => {
    const h = createThreePlaneHarness({ useRealClock: true, ttlMs: 10_000 })
    try {
      const cap = await h.armCapability()
      const verifyGate = Promise.withResolvers<undefined>()
      let verifyStarted = false
      h.setRoiImpl(async () => {
        verifyStarted = true
        await verifyGate.promise
        return {
          roiBounds: { left: 100, top: 100, width: 8, height: 8 },
          luma: new Uint8Array(64).fill(220),
          captureMs: 1,
          fallbackUsed: false,
        }
      })

      // 1, 2, 3. input_ack arrives BEFORE verification starts/completes, has verified=false, and shares exact requestId.
      const env = h.makeEnvelope(cap, { kind: 'press_key', target: 'notepad', key: 'ArrowRight' }, {
        requestId: 'req-verify-corr-1',
        requiresVerification: true,
      })
      const fastRes = await h.fastInput.dispatchFast(env, cap, {
        baseline: {
          roiPoint: { x: 100, y: 100 },
          roi: {
            roiBounds: { left: 100, top: 100, width: 8, height: 8 },
            luma: new Uint8Array(64).fill(10),
            captureMs: 1,
            fallbackUsed: false,
          },
        },
      })
      expect(fastRes.status).toBe('input_ack')
      if (fastRes.status !== 'input_ack') return
      expect(fastRes.verified).toBe(false)
      expect(fastRes.requestId).toBe('req-verify-corr-1')
      expect(verifyStarted).toBe(false)

      // CoDrive pause frame emitted after active spotlight so Desktop wmInputLease returns to pauseLease.
      expect(h.coDriveEvents.some(e => e.active && e.phase === 'spotlight')).toBe(true)
      expect(h.coDriveEvents.at(-1)).toMatchObject({ active: false, phase: 'paused' })

      // 5. Scene change during async verification bumps perceptionGeneration and invalidates old capability.
      const priorPercGen = h.captureStore.perceptionGeneration(h.sessionId)
      verifyGate.resolve(undefined)
      const outcome: SkydiveVerificationOutcome | undefined = await fastRes.verificationPromise
      expect(outcome).toMatchObject({
        status: 'verified',
        requestId: 'req-verify-corr-1',
        changed: true,
        verificationSource: 'roi',
      })
      expect(fastRes.timings.verification_start_at).toBeGreaterThanOrEqual(fastRes.timings.native_input_ack_at ?? 0)
      expect(fastRes.timings.verification_done_at).toBeGreaterThanOrEqual(fastRes.timings.verification_start_at ?? 0)
      expect(h.captureStore.perceptionGeneration(h.sessionId)).toBeGreaterThan(priorPercGen)
      expect(h.capabilities.get(h.sessionId)).toBeUndefined()

      // Reusing old capability immediately rejects with stale_perception (never dispatches on changed scene).
      const staleAttempt = await h.fastInput.dispatchFast(
        h.makeEnvelope(cap, { kind: 'press_key', target: 'notepad', key: 'ArrowRight' }),
        cap,
      )
      expect(staleAttempt).toMatchObject({ status: 'fast_path_unavailable', reason: 'stale_perception' })

      // 6. Stream / tool caller waiting for verification gets verified=true + screenshotRef; non-waiting gets verified=false.
      await h.armCapability()
      h.captureStore.setLastScreenshot(h.sessionId, {
        png: TINY_PNG_A,
        targetKey: normalizeObservationTarget('notepad').key,
        attachmentId: 'att-before-click',
        expiresAt: Date.now() + 60_000,
      })
      const awaitedAttempt = await tryExecuteSkydiveFastToolAction({
        sessionId: h.sessionId,
        fastInput: h.fastInput,
        capabilities: h.capabilities,
        captureStore: h.captureStore,
        guardStore: h.guardStore,
        states: h.states,
        raw: { action: 'click', target: 'notepad', x: 200, y: 200 },
        preliminary: { kind: 'click', target: 'notepad', x: 200, y: 200, button: 'left' },
        preliminaryTarget: 'notepad',
        stepMeta: [],
        fastControl: { mouseSpeed: 'instant', cornerFailSafe: true, dryRun: false },
        actionSource: 'model-tool',
        fusedScreenshotMode: 'standard',
        awaitVerification: true,
      })
      expect(awaitedAttempt.kind).toBe('handled')
      if (awaitedAttempt.kind === 'handled') {
        expect(awaitedAttempt.receipt.verified).toBe(true)
        expect(awaitedAttempt.receipt.postActionDiff).toMatchObject({ changed: true, verificationSource: 'mad' })
        expect(awaitedAttempt.screenshotRef).toBeDefined()
      }

      const capNoWait = await h.armCapability()
      const noWaitAttempt = await tryExecuteSkydiveFastToolAction({
        sessionId: h.sessionId,
        fastInput: h.fastInput,
        capabilities: h.capabilities,
        captureStore: h.captureStore,
        guardStore: h.guardStore,
        states: h.states,
        raw: { action: 'press_key', target: 'notepad', key: 'ArrowUp' },
        preliminary: { kind: 'press_key', target: 'notepad', key: 'ArrowUp' },
        preliminaryTarget: 'notepad',
        stepMeta: [],
        fastControl: { mouseSpeed: 'instant', cornerFailSafe: true, dryRun: false },
        actionSource: 'model-tool',
        awaitVerification: false,
      })
      expect(capNoWait.armed).toBe(true)
      expect(noWaitAttempt.kind).toBe('handled')
      if (noWaitAttempt.kind === 'handled') {
        expect(noWaitAttempt.receipt.verified).toBe(false)
        expect(noWaitAttempt.receipt.requestId).toBeDefined()
      }
    } finally {
      await h.dispose()
    }
  })

  it('keeps ordinary non-Skydive chat strictly on the transactional path with explicit consent prompts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'avenlo-3p-normal-'))
    tempDirs.push(dir)
    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
      await ctx.plugin(PluginState)

      const asked: string[] = []
      ctx.provide('userQuestions', {
        ask: async (req: { questions: Array<{ id: string; options: Array<{ label: string }> }> }) => {
          const q = req.questions[0]!
          asked.push(q.id)
          const opt = q.options.find(item => item.label.includes('本会话')) ?? q.options[0]!
          return { answers: [{ id: q.id, selected: [opt.label] }] }
        },
      } as never)

      let fastPreparedTargetSeen = false
      const win: ObservedWindow = { id: 601, processName: 'notepad.exe', title: 'Doc', windowId: '6010', isForeground: true }
      const performExtendedAction = Object.assign(
        vi.fn(async (action: ObservationAtomicAction, opts?: { fastPreparedTarget?: boolean }) => {
          if (opts?.fastPreparedTarget === true) fastPreparedTargetSeen = true
          return { performed: action.kind, deliveryMode: 'foreground', fastMouse: true, observedCursorX: 100, observedCursorY: 100 }
        }),
        { verifiedPointer: true as const },
      )
      ctx.provide('avenloObservationBackend', {
        listWindows: async () => [win],
        inspectScreen: async (req: { target?: string }) => ({
          target: req.target ?? 'notepad',
          windows: [win],
          activeWindow: win,
          screenshotPng: TINY_PNG_A,
          screenshotWidth: 1280,
          screenshotHeight: 720,
        }),
        performAction: async (action: ObservationAtomicAction) => ({ performed: action.kind }),
        performExtendedAction,
      } as never)

      await ctx.plugin(observation, { enableControl: true })

      let runErr: unknown
      const turnHook: { run?: () => Promise<void> } = {}
      ctx.llm.registerAdapter(['mock'], new (class extends LlmAdapter {
        override async resolveModel(provider: string, model: string) {
          return { provider, id: model, name: model, context: { contextWindow: 8192 }, inputModalities: ['text'] as const }
        }
        override async *stream(): AsyncIterable<StreamChunk> {
          try { await turnHook.run?.() } catch (err: unknown) { runErr = err }
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'normal-chat-done' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      })())

      const loop = await mountChatAgentLoopTestHarness(ctx)
      const normalAgent = await loop.create(SessionId('normal-chat-transactional-only'), { provider: 'mock', model: 'mock' })
      const ackFired: unknown[] = []
      ctx.on('avenlo/skydive-input-ack', (ev: unknown) => { ackFired.push(ev) })

      turnHook.run = async () => {
        const res = await executeSingleTool(ctx, {
          name: 'avenlo_observe_act',
          callId: ToolCallId('normal-click-1'),
          arguments: { action: 'click', target: 'notepad', x: 100, y: 100, return_screenshot: 'none' },
          agent: normalAgent,
          signal: new AbortController().signal,
        })
        expect(res.isError).toBe(false)
      }

      normalAgent.followup(createUserMessage({
        source: { kind: 'user', rpcId: 'normal-tx-1', skydive: false },
        content: [{ type: 'text', text: '帮我点一下记事本' }],
      }))
      await normalAgent.whenIdle()
      if (runErr !== undefined) throw runErr

      expect(asked).toHaveLength(0)
      expect(fastPreparedTargetSeen).toBe(false)
      expect(ackFired).toHaveLength(0)
      expect(ctx.get('avenloDesktopPulse')?.isSkydiveTerseSpeechActive?.(normalAgent.session.id)).toBe(false)
    } finally {
      await ctx.fiber.dispose()
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
    }
  })

  it('allows 120ms focus-recovery + dwell keyboard actions under the extended 180ms fast-path budget', async () => {
    const h = createThreePlaneHarness({ useRealClock: true, ttlMs: 10_000 })
    try {
      const cap = await h.armCapability()
      h.setExecuteImpl(async (action, _opts, sig) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 120)
          sig?.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(new Error('aborted'))
          }, { once: true })
        })
        return { performed: action.kind, coordinateSpace: 'screen', deliveryMode: 'foreground', fastKeyboard: true }
      })
      const res = await h.fastInput.dispatchFast(
        h.makeEnvelope(
          cap,
          { kind: 'press_key', target: 'notepad', key: 'Enter' },
          { deadlineAt: performance.now() + FAST_PATH_HARD_DEADLINE_MS + 80 },
        ),
        cap,
      )
      expect(res.status).toBe('input_ack')
      expect(h.executeSpy).toHaveBeenCalledTimes(1)
    } finally {
      await h.dispose()
    }
  })

  it.skipIf(process.platform !== 'win32')(
    'auto-grants cold-start named reflex, keeps executing across overlapping turn/end, and stays revoked after panic-silent',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'avenlo-3p-reflex-'))
      tempDirs.push(dir)
      const prevHome = process.env.DSH_HOME
      process.env.DSH_HOME = dir
      const ctx = new Context()
      try {
        await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
        await ctx.plugin(PluginState)

        const win: ObservedWindow = { id: 601, processName: 'notepad.exe', title: 'Doc', windowId: '6010', isForeground: true }
        const listEntered = Promise.withResolvers<undefined>()
        const listGate = Promise.withResolvers<undefined>()
        let gateNextList = false
        ctx.provide('avenloObservationBackend', {
          listWindows: async () => {
            if (gateNextList) {
              listEntered.resolve(undefined)
              await listGate.promise
            }
            return [win]
          },
          inspectScreen: async (req: { target?: string }) => ({
            target: req.target ?? 'screen',
            windows: [win],
            activeWindow: win,
            screenshotPng: TINY_PNG_A,
            screenshotWidth: 1280,
            screenshotHeight: 720,
          }),
          performAction: async (action: ObservationAtomicAction) => ({ performed: action.kind }),
          performExtendedAction: Object.assign(
            vi.fn(async (action: ObservationAtomicAction) => ({ performed: action.kind, deliveryMode: 'foreground', fastKeyboard: true })),
            { verifiedPointer: true as const },
          ),
        } as never)

        await ctx.plugin(observation, { enableControl: true })

        const turnStarted = Promise.withResolvers<undefined>()
        const turnGate = Promise.withResolvers<undefined>()
        ctx.llm.registerAdapter(['mock'], new (class extends LlmAdapter {
          override async resolveModel(provider: string, model: string) {
            return { provider, id: model, name: model, context: { contextWindow: 8192 }, inputModalities: ['text'] as const }
          }
          override async *stream(): AsyncIterable<StreamChunk> {
            turnStarted.resolve(undefined)
            await turnGate.promise
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: 'skydive-done' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          }
        })())

        const loop = await mountChatAgentLoopTestHarness(ctx)
        const sid = SessionId('skydive-reflex-kernel-int')
        const agent = await loop.create(sid, { provider: 'mock', model: 'mock' })
        const pulse = ctx.get('avenloDesktopPulse')
        expect(typeof pulse?.dispatchSkydiveReflexKey).toBe('function')

        const ui = ctx.get('avenloObservationUi')
        if (ui === undefined) throw new Error('expected avenloObservationUi')
        const publishSpy = vi.spyOn(ui, 'publishCoDriveState')
        const latestKernelState = () => publishSpy.mock.calls
          .map(([ev]) => ev)
          .filter(ev => ev.sessionId === sid && ev.controlState !== undefined)
          .at(-1)?.controlState

        // Nav key without prior control consent keeps existing no_control_consent contract.
        const navRes = await pulse!.dispatchSkydiveReflexKey!(sid, { kind: 'key', key: 'ArrowDown' })
        expect(navRes).toEqual({ handled: false, reason: 'no_control_consent' })

        // Start a Skydive turn and overlap turn/end while a cold-start named open reflex is in-flight.
        let terseAtLateTurnEnd: boolean | undefined
        ctx.on('session/event', (session, event) => {
          if (session.id === sid && event.type === 'turn/end') {
            terseAtLateTurnEnd = pulse?.isSkydiveTerseSpeechActive?.(sid)
          }
        })
        const followMsg = createUserMessage({
          source: { kind: 'avenlo-voice', callToken: 'tp-tok-1', transcriptId: 'tp-tr-1', skydive: true },
          content: [{ type: 'text', text: '打开记事本' }],
        })
        ctx.provide('avenloVoicePresence', {
          hasActiveCall: () => true,
          activeCallCount: () => 1,
          currentSkydiveInstruction: (s: string, msgId: string) => (s === sid && msgId === followMsg.id ? '打开记事本' : undefined),
        } as never)
        agent.followup(followMsg)
        await turnStarted.promise

        gateNextList = true
        const openPromise = pulse!.dispatchSkydiveReflexKey!(sid, { kind: 'open', name: '记事本' })
        await Promise.race([
          listEntered.promise,
          openPromise.then((early) => { throw new Error(`open reflex returned early: ${JSON.stringify(early)}`) }),
        ])
        expect(latestKernelState()).toBe('executing')

        turnGate.resolve(undefined)
        await agent.whenIdle()
        expect(latestKernelState()).toBe('executing')
        // Real plugin ordering: voice's turn/end listener runs AFTER skydive-policy deletes avenloSkydiveTurns.
        expect(terseAtLateTurnEnd).toBe(true)

        gateNextList = false
        listGate.resolve(undefined)
        const openRes = await openPromise
        expect(openRes).toEqual({ handled: true })
        expect(latestKernelState()).toBe('idle')
        expect(pulse?.isSkydiveTerseSpeechActive?.(sid)).toBe(true)

        // Global panic-silent transitions tracked session to 'revoked' (not cleared back to 'idle').
        ctx.emit('avenlo/panic-silent', true)
        ctx.emit('avenlo/panic-silent', false)
        expect(pulse?.isSkydiveTerseSpeechActive?.(sid)).toBe(false)
        const afterPanic = await pulse!.dispatchSkydiveReflexKey!(sid, { kind: 'open', name: '记事本' })
        expect(afterPanic).toEqual({ handled: false, reason: 'control_stopped' })
      } finally {
        await ctx.fiber.dispose()
        if (prevHome === undefined) delete process.env.DSH_HOME
        else process.env.DSH_HOME = prevHome
      }
    },
  )

  it.skipIf(process.platform !== 'win32')(
    'refreshes stale perception capability on local_reflex key instead of delegating to LLM',
    async () => {
      const h = createThreePlaneHarness({ targetLabel: 'screen', ttlMs: 30_000, useRealClock: true })
      try {
        await h.armCapability('screen')
        // Simulate a post-action screenshot bumping perceptionGeneration while the old capability stays cached.
        h.captureStore.setLastScreenshot(h.sessionId, {
          png: TINY_PNG_A,
          targetKey: normalizeObservationTarget('screen').key,
          attachmentId: 'att-stale-1',
          expiresAt: Date.now() + 60_000,
        })
        h.captureStore.setLastScreenshot(h.sessionId, {
          png: TINY_PNG_B,
          targetKey: normalizeObservationTarget('screen').key,
          attachmentId: 'att-stale-2',
          expiresAt: Date.now() + 60_000,
        })
        const { executeSkydiveReflexDispatch } = await import('../src/skydive-reflex-dispatch.ts')
        const { SkydiveControlKernel } = await import('../src/skydive-control-kernel.ts')
        const kernel = new SkydiveControlKernel()
        kernel.send(h.sessionId, { type: 'CALL_START' })
        const res = await executeSkydiveReflexDispatch({
          findAgent: () => h.ctx.get('agents')?.get(h.sessionId),
          isLifetimeAborted: () => false,
          isSkydiveUnavailable: () => false,
          isDryRunDefault: () => false,
          hasActiveVoiceCall: () => true,
          resolveReflexTarget: () => 'screen',
          resolveBackend: () => ({} as ObservationBackend),
          getCaptureStore: () => h.captureStore,
          getUiRemote: () => undefined,
          consent: h.consent,
          kernel,
          redirector: h.redirector,
          threePlane: {
            capabilities: h.capabilities,
            fastInput: h.fastInput,
            verification: h.verification,
          } as never,
          trace: {
            getActiveTraceId: () => undefined,
            write: () => {},
          } as never,
          beginExec: () => {
            kernel.send(h.sessionId, { type: 'EXEC_BEGIN' })
            return () => { kernel.send(h.sessionId, { type: 'EXEC_END' }) }
          },
        }, h.sessionId, { kind: 'key', key: 'ArrowUp' })
        expect(res).toEqual({ handled: true, fastKeyboard: true })
        expect(h.executeSpy).toHaveBeenCalledTimes(1)
        expect(h.executeSpy.mock.calls[0]?.[0]).toMatchObject({ kind: 'press_key', key: 'ArrowUp', target: 'screen' })
      } finally {
        await h.dispose()
      }
    },
  )

  it('preserves revoked kernel sessions across setGlobalEnabled(false -> true) and reconciles live foreground in preparePointVerified', async () => {
    const { SkydiveControlKernel } = await import('../src/skydive-control-kernel.ts')
    const kernel = new SkydiveControlKernel()
    const sid = SessionId('kernel-revoked-toggle')
    kernel.send(sid, { type: 'CALL_START' })
    kernel.send(sid, { type: 'PANIC' })
    expect(kernel.stateOf(sid)).toBe('revoked')
    kernel.setGlobalEnabled(false)
    expect(kernel.stateOf(sid)).toBe('off')
    kernel.setGlobalEnabled(true)
    expect(kernel.stateOf(sid)).toBe('revoked')
    expect(kernel.canExecute(sid)).toBe(false)

    // preparePointVerified non-pointer probe must not mix stale fgWin windowId with live fgSample pid.
    const h = createThreePlaneHarness({ targetLabel: 'screen', ttlMs: 30_000, useRealClock: true })
    try {
      await h.grantControl('screen')
      h.captureStore.mergeLastWindows(h.sessionId, [{
        id: 100, processName: 'old.exe', title: 'Old', windowId: '0x111', exePath: 'C:\\old.exe', isForeground: true,
      }], {
        id: 100, processName: 'old.exe', title: 'Old', windowId: '0x111', exePath: 'C:\\old.exe', isForeground: true,
      })
      const capSvc = new SkydiveCapabilityService({
        consent: h.consent,
        states: h.states,
        getCaptureStore: () => h.captureStore,
        getGuardStore: () => h.guardStore,
        resolveBackend: () => ({
          listWindows: async () => [],
          inspectScreen: async () => { throw new Error('unexpected') },
          performAction: async a => ({ performed: a.kind }),
          senseForeground: async () => ({
            pid: 200, processName: 'new.exe', title: 'New', idleMs: 0, displayAffinity: 0, notificationState: 5,
          }),
          probeFocusedElement: async () => ({ activeWindow: '[new.exe] New', focusedElement: 'Canvas' }),
        }),
        getTakeoverLease: () => ({ leaseId: 'lease-pt-1', armed: true, required: true, listenersConnected: true }),
        isHeld: () => false,
        isUnavailable: () => false,
        signal: new AbortController().signal,
      })
      try {
        const pt = await capSvc.preparePointVerified(h.sessionId, { targetLabel: 'screen', actionKind: 'press_key' })
        expect(pt.ok).toBe(true)
        if (pt.ok) {
          expect(pt.capability.target).toEqual({ pid: 200, processName: 'new.exe' })
          const check = capSvc.validateSync({
            sessionId: h.sessionId,
            capability: pt.capability,
            leaseId: pt.capability.leaseId,
            actionKind: 'press_key',
            targetIdentity: pt.capability.target,
            perceptionGeneration: pt.capability.perceptionGeneration,
            securityGeneration: pt.capability.securityGeneration,
          })
          expect(check.ok).toBe(true)
        }
      } finally {
        capSvc.dispose()
      }
    } finally {
      await h.dispose()
    }
  })

  it('delegates open reflex cleanly when O1 matches a window with empty windowId instead of returning unconfirmed_input', async () => {
    const { runSkydiveNamedTarget } = await import('../src/skydive-open-target.ts')
    const h = createThreePlaneHarness({ targetLabel: 'screen', ttlMs: 30_000, useRealClock: true })
    try {
      const res = await runSkydiveNamedTarget({
        threePlane: { capabilities: h.capabilities, fastInput: h.fastInput, verification: h.verification } as never,
        consent: h.consent,
        resolveBackend: () => ({
          listWindows: async () => [{ id: 500, processName: 'mytool.exe', title: '我的小工具', windowId: '', isForeground: false }],
          inspectScreen: async () => ({
            target: 'screen',
            windows: [],
            uiTree: {
              windowTitle: '',
              processName: 'explorer.exe',
              pid: 0,
              coordinateSpace: 'screen',
              elements: [],
              visitedCount: 0,
              truncated: false,
              elapsedMs: 1,
            },
          }),
          performAction: async a => ({ performed: a.kind }),
        }),
        trace: { getActiveTraceId: () => undefined, write: () => {} } as never,
        getCaptureStore: () => h.captureStore,
        isPaused: () => false,
        beginPlan: () => ({ signal: new AbortController().signal, done: () => {} }),
        subscribeInterrupt: () => () => {},
        waitTakeoverReady: async () => true,
      }, h.sessionId, { kind: 'open', name: '我的小工具' })
      expect(res).toEqual({ handled: false, reason: 'target_not_found' })
    } finally {
      await h.dispose()
    }
  })

  it('rejects warmed-up R2 Skydive actions in tryExecuteSkydiveFastToolAction, dispatchFast, and reflex, forcing confirmR2Action', async () => {
    const wechatWin: ObservedWindow = {
      id: 4041,
      processName: 'WeChat.exe',
      title: '微信',
      windowId: '7789',
      exePath: 'C:\\Program Files\\WeChat\\WeChat.exe',
      isForeground: true,
    }
    const h = createThreePlaneHarness({ targetLabel: 'WeChat', initialWindow: wechatWin, ttlMs: 30_000, useRealClock: true })
    try {
      const cap = await h.armCapability('WeChat')
      const targetKey = normalizeObservationTarget('WeChat').key
      h.captureStore.setSessionUiTree(h.sessionId, targetKey, 'WeChat', {
        windowTitle: wechatWin.title,
        processName: wechatWin.processName,
        pid: wechatWin.id,
        ...(wechatWin.windowId === undefined ? {} : { windowId: wechatWin.windowId }),
        coordinateSpace: 'screen',
        truncated: false,
        visitedCount: 2,
        elapsedMs: 1,
        elements: [
          { id: 'pay-btn', role: 'button', name: '确认支付', bounds: { x: 100, y: 100, w: 80, h: 32 }, enabled: true },
          { id: 'del-btn', role: 'button', name: '删除', bounds: { x: 220, y: 100, w: 80, h: 32 }, enabled: true },
        ],
      }, wechatWin)
      const warmed = h.capabilities.prepare(h.sessionId, { targetLabel: 'WeChat' }) ?? cap

      // 1. Direct dispatchFast fails closed on R2 envelope.
      const payClick: ObservationAtomicAction = { kind: 'click', target: 'WeChat', x: 140, y: 116, button: 'left' }
      const fastDirect = await h.fastInput.dispatchFast(h.makeEnvelope(warmed, payClick, { riskTier: 'R2' }), warmed)
      expect(fastDirect).toMatchObject({ status: 'fast_path_unavailable', reason: 'r2_requires_transactional' })
      expect(h.executeSpy).not.toHaveBeenCalled()

      // 2. tryExecuteSkydiveFastToolAction rejects "确认支付", "删除", and chat Ctrl+Enter hotkey.
      for (const item of [
        {
          raw: { action: 'click', target: 'WeChat', x: 140, y: 116 },
          preliminary: payClick,
        },
        {
          raw: { action: 'click', target: 'WeChat', x: 260, y: 116 },
          preliminary: { kind: 'click' as const, target: 'WeChat', x: 260, y: 116, button: 'left' as const },
        },
        {
          raw: { action: 'hotkey', target: 'WeChat', keys: ['Ctrl', 'Enter'] },
          preliminary: { kind: 'hotkey' as const, target: 'WeChat', keys: ['Ctrl', 'Enter'] },
        },
      ]) {
        const attempt = await tryExecuteSkydiveFastToolAction({
          sessionId: h.sessionId,
          fastInput: h.fastInput,
          capabilities: h.capabilities,
          captureStore: h.captureStore,
          guardStore: h.guardStore,
          states: h.states,
          raw: item.raw,
          preliminary: item.preliminary,
          preliminaryTarget: 'WeChat',
          stepMeta: [{ raw: item.raw, fromZoom: false }],
          fastControl: { mouseSpeed: 'instant', cornerFailSafe: true, dryRun: false },
          actionSource: 'model-tool',
        })
        expect(attempt).toEqual({ kind: 'fallback', reason: 'r2_requires_transactional' })
      }
      expect(h.executeSpy).not.toHaveBeenCalled()

      // 3. executeControlActionFlow forces confirmR2Action(): deny blocks OS input, allow-once executes via transactional path.
      let choice: string = DENY_LABEL
      const askSpy = vi.fn(async (req: { questions: ReadonlyArray<{ id: string }> }) => ({
        answers: req.questions.map(q => ({ id: q.id, selected: [choice] })),
      }))
      h.ctx.provide('userQuestions', { ask: askSpy } as never)
      const agent = h.ctx.get('agents')?.get(h.sessionId)
      if (agent === undefined) throw new Error('expected fake root agent')

      const runtime = {
        ctx: h.ctx,
        consent: h.consent,
        states: h.states,
        resolveBackend: () => h.backend,
        captureStore: h.captureStore,
        guardStore: h.guardStore,
        publishCoDrive: () => {},
        redirector: h.redirector,
        fastInput: h.fastInput,
        capabilities: h.capabilities,
        isControlEnabled: () => true,
        resolveFastControl: () => ({ mouseSpeed: 'instant' as const, cornerFailSafe: true, dryRunDefault: false }),
      }

      await expect(executeControlActionFlow(
        runtime,
        agent,
        { action: 'click', target: 'WeChat', x: 140, y: 116 },
        new AbortController().signal,
      )).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
      expect(askSpy).toHaveBeenCalledTimes(1)
      expect(h.executeSpy).not.toHaveBeenCalled()

      choice = CONTROL_ALLOW_ONCE_LABEL
      const allowed = await executeControlActionFlow(
        runtime,
        agent,
        { action: 'click', target: 'WeChat', x: 140, y: 116 },
        new AbortController().signal,
      )
      expect(allowed.performed).toBe('click')
      expect(askSpy).toHaveBeenCalledTimes(2)
      expect(h.executeSpy).toHaveBeenCalledTimes(1)

      // 4. executeSkydiveReflexDispatch classifies target risk and rejects R2 multi-screen target (`screen:all`).
      const { executeSkydiveReflexDispatch } = await import('../src/skydive-reflex-dispatch.ts')
      const { SkydiveControlKernel } = await import('../src/skydive-control-kernel.ts')
      const kernel = new SkydiveControlKernel()
      kernel.send(h.sessionId, { type: 'CALL_START' })
      const reflexRes = await executeSkydiveReflexDispatch({
        findAgent: () => agent,
        isLifetimeAborted: () => false,
        isSkydiveUnavailable: () => false,
        isDryRunDefault: () => false,
        hasActiveVoiceCall: () => true,
        resolveReflexTarget: () => 'screen:all',
        resolveBackend: () => h.backend,
        getCaptureStore: () => h.captureStore,
        getUiRemote: () => undefined,
        consent: h.consent,
        kernel,
        redirector: h.redirector,
        threePlane: {
          capabilities: h.capabilities,
          fastInput: h.fastInput,
          verification: h.verification,
        } as never,
        trace: { getActiveTraceId: () => undefined, write: () => {} } as never,
        beginExec: () => () => {},
      }, h.sessionId, { kind: 'key', key: 'ArrowDown' })
      expect(reflexRes).toEqual({ handled: false, reason: 'r2_requires_transactional' })
      expect(h.executeSpy).toHaveBeenCalledTimes(1)
    } finally {
      await h.dispose()
    }
  })

  it.skipIf(process.platform !== 'win32')(
    'aborts executeSkydiveReflexDispatch key cold-start wait when callerSignal aborts without dispatching OS input',
    async () => {
      const h = createThreePlaneHarness({ targetLabel: 'screen', ttlMs: 30_000, useRealClock: true })
      try {
        await h.armCapability('screen')
        const { executeSkydiveReflexDispatch } = await import('../src/skydive-reflex-dispatch.ts')
        const { SkydiveControlKernel } = await import('../src/skydive-control-kernel.ts')
        const kernel = new SkydiveControlKernel()
        kernel.send(h.sessionId, { type: 'CALL_START' })
        const callerCtrl = new AbortController()
        const readyEntered = Promise.withResolvers<undefined>()
        const resPromise = executeSkydiveReflexDispatch({
          findAgent: () => h.ctx.get('agents')?.get(h.sessionId),
          isLifetimeAborted: () => false,
          isSkydiveUnavailable: () => false,
          isDryRunDefault: () => false,
          hasActiveVoiceCall: () => true,
          resolveReflexTarget: () => 'screen',
          resolveBackend: () => ({} as ObservationBackend),
          getCaptureStore: () => h.captureStore,
          getUiRemote: () => ({
            getActiveTakeoverLease: () => ({ leaseId: 'lease-wait', armed: false, required: true, listenersConnected: true }),
            beginCoDriveSession: () => {},
            endCoDriveSession: () => {},
            waitCoDriveReady: (_sid: SessionId, sig: AbortSignal) => {
              readyEntered.resolve(undefined)
              return new Promise<void>((_resolve, reject) => {
                sig.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
              })
            },
          }) as never,
          consent: h.consent,
          kernel,
          redirector: h.redirector,
          threePlane: { capabilities: h.capabilities, fastInput: h.fastInput, verification: h.verification } as never,
          trace: { getActiveTraceId: () => undefined, write: () => {} } as never,
          beginExec: () => {
            kernel.send(h.sessionId, { type: 'EXEC_BEGIN' })
            return () => { kernel.send(h.sessionId, { type: 'EXEC_END' }) }
          },
        }, h.sessionId, { kind: 'key', key: 'PageDown' }, callerCtrl.signal)
        await readyEntered.promise
        callerCtrl.abort()
        expect(await resPromise).toEqual({ handled: false, reason: 'control_stopped' })
        expect(h.executeSpy).not.toHaveBeenCalled()

        // Aborting callerSignal inside FastInputDispatcher.dispatchFast aborts the native execute signal too.
        const cap = await h.armCapability('screen')
        const execEntered = Promise.withResolvers<undefined>()
        let seenDispatchSignal: AbortSignal | undefined
        h.setExecuteImpl((_action, _opts, sig) => {
          seenDispatchSignal = sig
          execEntered.resolve(undefined)
          return new Promise((_resolve, reject) => {
            sig?.addEventListener('abort', () => { reject(new Error('native aborted')) }, { once: true })
          })
        })
        const fastCtrl = new AbortController()
        const fastPromise = h.fastInput.dispatchFast({
          requestId: 'req-caller-abort',
          sessionId: h.sessionId,
          leaseId: cap.leaseId,
          targetLabel: 'screen',
          targetIdentity: cap.target,
          perceptionGeneration: cap.perceptionGeneration,
          securityGeneration: cap.securityGeneration,
          action: { kind: 'press_key', key: 'PageDown', target: 'screen' },
          riskTier: 'R0',
          deadlineAt: performance.now() + 2_000,
          source: 'voice-reflex',
          requiresVerification: false,
        }, cap, { callerSignal: fastCtrl.signal })
        await execEntered.promise
        expect(seenDispatchSignal?.aborted).toBe(false)
        fastCtrl.abort()
        const fastRes = await fastPromise
        expect(seenDispatchSignal?.aborted).toBe(true)
        expect(fastRes).toMatchObject({ status: 'failed', reason: 'control_stopped' })
      } finally {
        await h.dispose()
      }
    },
  )
})
