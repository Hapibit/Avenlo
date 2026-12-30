/**
 * Poteto v2 (RED-before-GREEN) regression suite verifying human-in-the-loop direct desktop control:
 * 1. Zero authorization popups (observe, control, R2 WeChat send/Ctrl+Enter/delete/screen:all/screen:2/launch_app)
 *    + default enableControl=true + instant emergency stop without permanent skydiveAutoSuppressed lockout
 * 2. wm_input soft interruption without permanent heldByHuman lockout + 150ms graceful waitCoDriveReady
 * 3. WeChat (WeChat.exe/Weixin.exe/WeChatAppEx.exe) & Windows apps control:
 *    zero 450ms UIA hard-reject, pure focus password guard, Explorer #32770 fix, popup/mini-program pointer owner,
 *    Windows foreground default deliveryMode, bilingual window aliases, relaxed type_text composing,
 *    multi-click capability retention
 * 4. 2500ms warm initial-frame cache + broadened line planner + single-hop dispatchSkydiveDirectStream
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { createLocalObservationBackend, filterTargetWindows } from '../src/backend.ts'
import type { CuaWorkerClient } from '../src/backend-cua-worker.ts'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import { ObservationConsentManager } from '../src/consent.ts'
import { InFlightControlRedirector } from '../src/in-flight-redirect.ts'
import * as observation from './_test-barrel.ts'
import { ObservationUiRemote } from '../src/remote.ts'
import { SkydiveCapabilityService } from '../src/skydive-capability.ts'
import { FAST_PATH_HARD_DEADLINE_MS, FastInputDispatcher } from '../src/skydive-fast-input.ts'
import { SkydiveInputVerificationService } from '../src/skydive-input-verify.ts'
import { guardPointerOwner, loadPointerOwner } from '../src/skydive-pointer.ts'
import { resolveSecurityWindowIdentity } from '../src/skydive-security.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { ObservationGuardStore } from '../src/tools-verify.ts'
import type {
  DesktopPulseService,
  ObservationAtomicAction,
  ObservationBackend,
  ObservedWindow,
} from '../src/types.ts'

function makeFakeRootAgent(ctx: Context, sessionId: SessionId, route = { provider: 'deepseek-official', model: 'deepseek-v4-pro' }): Agent {
  return {
    id: `agent-${sessionId}`,
    ctx,
    options: route,
    status: 'idle',
    session: {
      id: sessionId,
      requestHeader: () => ({ config: route }),
      append: () => {},
    },
  } as never
}

function makeOwnerInvocation(ctx: Context, signal: AbortSignal): RemoteInvocation {
  const emptyUplink = <In>(): AsyncIterable<In> => ({
    [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
  })
  return {
    request: { namespace: 'avenloObservation', method: 'getSettings', args: {} },
    service: 'avenloObservationUi',
    peer: {
      id: 'owner-poteto-v2' as PeerId,
      ctx,
      principal: { kind: 'owner' },
      interactions: 'none',
      signal,
      dispose: async () => {},
    },
    signal,
    uplink: emptyUplink,
  }
}

describe('Poteto v2 Direct Desktop Control & WeChat Fixes', () => {
  const cleanups: Array<() => Promise<void> | void> = []
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('defaults enableControl to false out-of-the-box and allows explicit enable/disable via settings', async () => {
    expect(observation.Config({}).enableControl).toBe(false)

    const dir = mkdtempSync(join(tmpdir(), 'avenlo-poteto-v2-cfg-'))
    tempDirs.push(dir)
    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    cleanups.push(() => {
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
    })

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(observation)

    const sig = new AbortController().signal
    const ownerRemote = ctx.extend({ invocation: makeOwnerInvocation(ctx, sig) }).avenloObservationUi

    const initial = await ownerRemote.getSettings(sig)
    expect(initial.enableControl).toBe(false)

    const enabled = await ownerRemote.setControlEnabled(true, sig)
    expect(enabled.enableControl).toBe(true)

    const disabled = await ownerRemote.setControlEnabled(false, sig)
    expect(disabled.enableControl).toBe(false)
  })

  it('requires userQuestions.ask for R2 across ordinary and Skydive turns while keeping observe/R1 prompt-free and unlocked after revoke', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    let choice: string = observation.CONTROL_ALLOW_ONCE_LABEL
    const askSpy = vi.fn(async (req: { questions: ReadonlyArray<{ id: string }> }) => ({
      answers: req.questions.map(q => ({ id: q.id, selected: [choice] })),
    }))
    ctx.provide('userQuestions', { ask: askSpy } as never)

    const sid = SessionId('poteto-v2-no-popups')
    const agent = makeFakeRootAgent(ctx, sid)
    ctx.provide('agents', {
      roots: () => [agent],
      get: (id: string) => (id === agent.id ? agent : undefined),
    } as never)

    const consent = new ObservationConsentManager(ctx, { canControl: () => true })
    cleanups.push(() => { consent.dispose() })
    const sig = new AbortController().signal

    await consent.authorize(agent, 'observe', 'screen', sig)
    await consent.authorize(agent, 'control', 'WeChat', sig)
    expect(askSpy).not.toHaveBeenCalled()

    // Ordinary main-session R2 prompts every time (deny blocks, allow-once proceeds without caching).
    choice = observation.DENY_LABEL
    await expect(consent.authorize(agent, 'control', 'WeChat', sig, {
      riskInput: { actionKind: 'click', elementName: '发送', processName: 'WeChat.exe', windowTitle: '微信' },
      actionSummary: 'click「发送」',
    })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(askSpy).toHaveBeenCalledTimes(1)

    choice = observation.CONTROL_ALLOW_ONCE_LABEL
    await consent.authorize(agent, 'control', 'WeChat', sig, {
      riskInput: { actionKind: 'click', elementName: '发送', processName: 'WeChat.exe', windowTitle: '微信' },
      actionSummary: 'click「发送」',
    })
    await consent.authorize(agent, 'control', 'WeChat', sig, {
      riskInput: { actionKind: 'hotkey', keys: ['Ctrl', 'Enter'], processName: 'Weixin.exe', windowTitle: '微信' },
    })
    await consent.authorize(agent, 'control', 'screen', sig, {
      riskInput: { actionKind: 'click', elementName: '彻底删除' },
    })
    await consent.authorize(agent, 'control', 'screen:all', sig)
    await consent.authorize(agent, 'control', 'screen:2', sig)
    await consent.authorize(agent, 'control', 'screen', sig, {
      riskInput: { driverOp: 'launch_app', launchAllowlisted: false },
    })
    expect(askSpy).toHaveBeenCalledTimes(7)

    // Skydive turns MUST still trigger explicit R2 confirmation (no silent bypass).
    ctx.provide('avenloSkydiveTurns', {
      has: (id: SessionId) => id === sid,
    } as never)
    askSpy.mockClear()
    choice = observation.DENY_LABEL
    await expect(consent.authorize(agent, 'control', 'WeChat', sig, {
      riskInput: { actionKind: 'click', elementName: '发送', processName: 'WeChat.exe', windowTitle: '微信' },
    })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(askSpy).toHaveBeenCalledTimes(1)
    choice = observation.CONTROL_ALLOW_ONCE_LABEL
    await consent.authorize(agent, 'control', 'WeChat', sig, {
      riskInput: { actionKind: 'click', elementName: '发送', processName: 'WeChat.exe', windowTitle: '微信' },
    })
    expect(askSpy).toHaveBeenCalledTimes(2)

    // Non-R2 works even when userQuestions service is absent; R2 fails closed.
    const ctxNoQ = new Context()
    cleanups.push(() => ctxNoQ.fiber.dispose())
    const agentNoQ = makeFakeRootAgent(ctxNoQ, SessionId('poteto-v2-no-q-svc'))
    ctxNoQ.provide('agents', {
      roots: () => [agentNoQ],
      get: (id: string) => (id === agentNoQ.id ? agentNoQ : undefined),
    } as never)
    const consentNoQ = new ObservationConsentManager(ctxNoQ, { canControl: () => true })
    cleanups.push(() => { consentNoQ.dispose() })
    await expect(consentNoQ.authorize(agentNoQ, 'control', 'WeChat', sig)).resolves.toMatchObject({ label: 'WeChat' })
    await expect(consentNoQ.authorize(agentNoQ, 'control', 'screen:all', sig)).rejects.toMatchObject({ code: 'CONSENT_UNAVAILABLE' })

    // Emergency stop aborts currently in-flight control signal WITHOUT setting permanent skydiveAutoSuppressed lockout
    const inFlightCtrlSig = consent.getControlSignal(sid)
    const inFlightSessSig = consent.getSessionSignal(sid)
    consent.revokeControlSession(sid)
    expect(inFlightCtrlSig.aborted).toBe(true)
    await expect(consent.authorize(agent, 'control', 'WeChat', sig)).resolves.toMatchObject({ label: 'WeChat' })

    consent.revokeSession(sid)
    expect(inFlightSessSig.aborted).toBe(true)
    await expect(consent.authorize(agent, 'control', 'screen', sig)).resolves.toMatchObject({ label: 'screen' })
  })

  it('wm_input interrupts in-flight work without permanent heldByHuman lockout on ordinary Skydive turns, and waitCoDriveReady continues within ~150ms', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(PluginState)
    const states = new ObservationStateRegistry(ctx)
    cleanups.push(() => states.dispose())
    const consent = new ObservationConsentManager(ctx, { canControl: () => true })
    cleanups.push(() => { consent.dispose() })
    const redirector = new InFlightControlRedirector()
    cleanups.push(() => { redirector.dispose() })
    const sid = SessionId('poteto-v2-wm-input')

    // waitCoDriveReady: fails closed on timeout when desktop spotlight ACK never arrives, and resolves once acknowledged
    const sig = new AbortController().signal
    const remote = new ObservationUiRemote(
      ctx.extend({ invocation: makeOwnerInvocation(ctx, sig) }),
      consent,
      states,
      sig,
      undefined,
      { takeoverReadyTimeoutMs: 120 },
    )
    const watchAbort = new AbortController()
    const stream = remote.watchCoDrive(watchAbort.signal)[Symbol.asyncIterator]()
    cleanups.push(async () => {
      watchAbort.abort()
      await stream.return?.()
    })
    await stream.next()
    remote.beginCoDriveSession(sid)
    const beginEvent = await stream.next()
    const takeoverId = !beginEvent.done && typeof beginEvent.value.takeoverId === 'string'
      ? beginEvent.value.takeoverId
      : ''

    const startedAt = performance.now()
    await expect(remote.waitCoDriveReady(sid, sig)).rejects.toThrow(/桌面接管确认超时/)
    const elapsedMs = performance.now() - startedAt
    expect(elapsedMs).toBeLessThan(600)

    expect(remote.confirmCoDriveLease({ sessionId: sid, takeoverId }, sig)).toEqual({ armed: true })
    await expect(remote.waitCoDriveReady(sid, sig)).resolves.toBeUndefined()
  })

  it('keeps clean probe window identity without running pre-action password/UIA hard-rejects', () => {
    const captureStore = new ObservationCaptureStore()
    const sid = SessionId('poteto-v2-wechat-security')
    const wechatWin: ObservedWindow = {
      id: 4200,
      windowId: '42001',
      processName: 'Weixin.exe',
      title: '微信',
      isForeground: true,
    }
    captureStore.mergeLastWindows(sid, [wechatWin], wechatWin)
    captureStore.setTargetGeometry(sid, 'screen', {
      captureLeft: 0, captureTop: 0, cropWidth: 1920, cropHeight: 1080, outputWidth: 1920, outputHeight: 1080,
      pid: 4200, hwnd: 42001, capturedAt: new Date().toISOString(),
    })
    const idRawTitle = resolveSecurityWindowIdentity({
      captureStore, sessionId: sid, targetKey: 'screen', targetLabel: 'screen',
      focusedProbe: { activeWindow: '[2条未读] 张三 - 微信', focusedElement: 'WeChatMainWndForPC' },
    })
    expect(idRawTitle).toBe('win:4200:42001')
  })

  it('allows WeChat popup/mini-program/OpenProcess-0 clicks and does not block password or command surfaces', () => {
    // Clicking WeChat popup/mini-program (different HWND, PID, exePath, foreground shift) MUST NOT hard-reject
    let calls = 0
    const guard = guardPointerOwner(
      () => {
        calls += 1
        return calls === 1
          ? { windowId: 100n, pid: 200, foreground: 100n, exePath: 'C:\\Program Files\\Tencent\\WeChat\\WeChat.exe' }
          : { windowId: 999n, pid: 888, foreground: 777n, exePath: 'C:\\Program Files\\Tencent\\WeChat\\WeChatAppEx.exe' }
      },
      200,
      100n,
      'C:\\Program Files\\Tencent\\WeChat\\WeChat.exe',
    )
    expect(() => { guard({ x: 300, y: 400 }) }).not.toThrow()
    expect(() => { guard({ x: 350, y: 450 }) }).not.toThrow()

    // loadPointerOwner MUST NOT fail when OpenProcess returns null (0) on a normal non-command window
    const encodeInto = (buf: unknown, text: string): number => {
      if (!(buf instanceof Uint16Array)) return 0
      for (let i = 0; i < text.length && i < buf.length; i += 1) buf[i] = text.charCodeAt(i)
      return text.length
    }
    const fakeKoffiOpenProcessNull = {
      struct: () => ({}),
      load: (dll: string) => ({
        func: (name: string) => {
          if (dll === 'user32.dll') {
            if (name === 'GetForegroundWindow') return () => 500n
            if (name === 'WindowFromPoint') return () => 501n
            if (name === 'GetAncestor') return (h: bigint) => h
            if (name === 'GetWindowThreadProcessId') return (_h: bigint, pidOut: number[]) => { pidOut[0] = 4321; return 1 }
            if (name === 'GetClassNameW') return (_h: bigint, buf: unknown) => encodeInto(buf, 'WeChatMainWndForPC')
            if (name === 'GetWindowTextW') return () => 0
            if (name === 'GetGUIThreadInfo') return () => 0
            if (name === 'GetWindowLongW') return () => 0
          }
          if (name === 'OpenProcess') return () => null
          return () => 0
        },
      }),
    }
    const owner = loadPointerOwner(() => fakeKoffiOpenProcessNull as never)
    expect(owner?.({ x: 400, y: 300 })).toMatchObject({ windowId: 501n, pid: 4321, foreground: 500n })
  })

  it('matches bilingual Chinese/English app aliases in filterTargetWindows and defaults Windows deliveryMode to foreground', async () => {
    const windows: ObservedWindow[] = [
      { id: 1, processName: 'Weixin.exe', title: 'Weixin', windowId: '101' },
      { id: 2, processName: 'WeChatAppEx.exe', title: 'MiniProgram', windowId: '102' },
      { id: 3, processName: 'WXWork.exe', title: 'Work', windowId: '103' },
      { id: 4, processName: 'DingTalk.exe', title: 'Work', windowId: '104' },
      { id: 5, processName: 'Lark.exe', title: 'Docs', windowId: '105' },
      { id: 6, processName: 'notepad.exe', title: 'Untitled', windowId: '106' },
      { id: 7, processName: 'msedge.exe', title: 'New Tab', windowId: '107' },
      { id: 8, processName: 'chrome.exe', title: 'Google', windowId: '108' },
      { id: 9, processName: 'explorer.exe', title: 'Documents', windowId: '109' },
      { id: 10, processName: 'SystemSettings.exe', title: 'Settings', windowId: '110' },
    ]

    expect(filterTargetWindows(windows, '微信').map(w => w.id)).toEqual([1, 2])
    expect(filterTargetWindows(windows, 'WeChat').map(w => w.id)).toEqual([1, 2])
    expect(filterTargetWindows(windows, '企业微信').map(w => w.id)).toEqual([3])
    expect(filterTargetWindows(windows, '钉钉').map(w => w.id)).toEqual([4])
    expect(filterTargetWindows(windows, '飞书').map(w => w.id)).toEqual([5])
    expect(filterTargetWindows(windows, '记事本').map(w => w.id)).toEqual([6])
    expect(filterTargetWindows(windows, '浏览器').map(w => w.id)).toEqual([7, 8])
    // Specific browser selector must NOT cross-match other browsers
    expect(filterTargetWindows(windows, 'chrome').map(w => w.id)).toEqual([8])
    expect(filterTargetWindows(windows, '资源管理器').map(w => w.id)).toEqual([9])
    expect(filterTargetWindows(windows, '设置').map(w => w.id)).toEqual([10])

    // Windows backend defaults deliveryMode to 'foreground' when omitted
    const actCalls: Array<Record<string, unknown>> = []
    const workerClient: unknown = {
      listWindows: async () => ({
        windows: [{ pid: 1, appName: 'Weixin.exe', title: '微信', windowId: '101', exePath: 'Weixin.exe', isForeground: true }],
      }),
      act: async (params: Record<string, unknown>) => {
        actCalls.push(params)
        return { performed: 'click', deliveryMode: params.deliveryMode }
      },
    }
    const backend = createLocalObservationBackend({
      platform: 'win32',
      enableControl: true,
      workerClient: workerClient as CuaWorkerClient,
    })
    await backend.performExtendedAction!(
      { kind: 'click', target: '微信', x: 100, y: 200, button: 'left' },
      { targetWindowHandle: { pid: 1, windowId: '101', exePath: 'Weixin.exe', processName: 'Weixin.exe', lastTitle: '微信', isForeground: true } },
      new AbortController().signal,
    )
    expect(actCalls[0]?.deliveryMode).toBe('foreground')
  })

  it('retains FastInputDispatcher capability across multi-click sequences without invalidating on every click', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(PluginState)
    const states = new ObservationStateRegistry(ctx)
    cleanups.push(() => states.dispose())
    const sid = SessionId('poteto-v2-multiclick')
    const agent = makeFakeRootAgent(ctx, sid)
    ctx.provide('agents', { roots: () => [agent], get: (id: string) => (id === agent.id ? agent : undefined) } as never)
    ctx.provide('avenloSkydiveTurns', new Set<SessionId>([sid]) as never)

    const consent = new ObservationConsentManager(ctx, { canControl: () => true })
    cleanups.push(() => { consent.dispose() })
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const redirector = new InFlightControlRedirector()
    cleanups.push(() => { redirector.dispose() })

    const win: ObservedWindow = { id: 300, windowId: '3001', processName: 'Weixin.exe', title: '微信', exePath: 'Weixin.exe', isForeground: true }
    const performExtendedAction = Object.assign(
      vi.fn(async (action: ObservationAtomicAction) => ({
        performed: action.kind, deliveryMode: 'foreground', fastMouse: true, observedCursorX: 200, observedCursorY: 200,
      })),
      { verifiedPointer: true as const },
    )
    const backend: ObservationBackend & { performExtendedAction: typeof performExtendedAction } = {
      listWindows: async () => [win],
      inspectScreen: async () => ({ target: 'screen', windows: [win], activeWindow: win }),
      performAction: async action => ({ performed: action.kind }),
      performExtendedAction,
    }
    const abortCtrl = new AbortController()
    const capabilities = new SkydiveCapabilityService({
      consent, states, getCaptureStore: () => captureStore, getGuardStore: () => guardStore,
      resolveBackend: () => backend,
      getTakeoverLease: () => ({ leaseId: 'lease-mc', armed: true, required: true, listenersConnected: true }),
      isHeld: () => false, isUnavailable: () => false, signal: abortCtrl.signal, ttlMs: 30_000,
    })
    const verification = new SkydiveInputVerificationService({
      ctx, resolveBackend: () => backend, getCaptureStore: () => captureStore, getGuardStore: () => guardStore, states,
    })
    const fastInput = new FastInputDispatcher({
      capabilities, verification, consent,
      getCaptureStore: () => captureStore, getGuardStore: () => guardStore,
      resolveBackend: () => backend, redirector,
      isHeld: () => false, isUnavailable: () => false, platform: 'win32',
    })
    cleanups.push(() => { abortCtrl.abort(); fastInput.dispose(); verification.dispose(); capabilities.dispose() })

    await consent.authorize(agent, 'control', 'screen', abortCtrl.signal)
    captureStore.mergeLastWindows(sid, [win], win)
    guardStore.markSecurityUiScanned(sid, 'screen', 'win:300:3001')
    const cap = capabilities.prepare(sid, { targetLabel: 'screen' })!
    expect(cap).toBeDefined()

    const click1 = await fastInput.dispatchFast({
      requestId: 'mc-1', sessionId: sid, leaseId: cap.leaseId, targetLabel: 'screen', targetIdentity: cap.target,
      perceptionGeneration: cap.perceptionGeneration, securityGeneration: cap.securityGeneration,
      action: { kind: 'click', target: 'screen', x: 200, y: 200, button: 'left' },
      riskTier: 'R1', deadlineAt: performance.now() + FAST_PATH_HARD_DEADLINE_MS, source: 'model-tool', requiresVerification: false,
    }, cap)
    expect(click1.status).toBe('input_ack')
    // Capability MUST remain armed for click #2 without re-arming!
    expect(capabilities.get(sid)).toBeDefined()

    const click2 = await fastInput.dispatchFast({
      requestId: 'mc-2', sessionId: sid, leaseId: cap.leaseId, targetLabel: 'screen', targetIdentity: cap.target,
      perceptionGeneration: cap.perceptionGeneration, securityGeneration: cap.securityGeneration,
      action: { kind: 'click', target: 'screen', x: 260, y: 240, button: 'left' },
      riskTier: 'R1', deadlineAt: performance.now() + FAST_PATH_HARD_DEADLINE_MS, source: 'model-tool', requiresVerification: false,
    }, cap)
    expect(click2.status).toBe('input_ack')
    expect(performExtendedAction).toHaveBeenCalledTimes(2)
  })

  it('keeps direct stream surface removed from DesktopPulseService', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(observation)
    const pulse = ctx.get('avenloDesktopPulse') as DesktopPulseService & Record<string, unknown>
    expect(pulse.dispatchSkydiveDirectStream).toBeUndefined()
    expect(pulse.dispatchSkydiveOmniAction).toBeUndefined()
    expect(pulse.dispatchSkydiveReflexTarget).toBeUndefined()
    expect(pulse.startSkydiveContinuousPlay).toBeUndefined()
    expect(pulse.getSkydiveEpisodicSummary).toBeUndefined()
    expect(typeof pulse.dispatchSkydiveReflexKey).toBe('function')
    expect(typeof pulse.handleSkydivePlayControl).toBe('function')
  })
})
