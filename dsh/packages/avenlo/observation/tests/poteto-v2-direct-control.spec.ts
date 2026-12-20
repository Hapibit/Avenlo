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
import { deflateSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { AttachmentId, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { createLocalObservationBackend, filterTargetWindows } from '../src/backend.ts'
import type { CuaWorkerClient } from '../src/backend-cua-worker.ts'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import { ObservationConsentManager } from '../src/consent.ts'
import { InFlightControlRedirector } from '../src/in-flight-redirect.ts'
import * as observation from '../src/index.ts'
import { assemblePngBytes } from '../src/internal-utils.ts'
import { ObservationUiRemote } from '../src/remote.ts'
import { SkydiveCapabilityService } from '../src/skydive-capability.ts'
import { SkydiveContinuousDriver } from '../src/skydive-continuous-driver.ts'
import { FAST_PATH_HARD_DEADLINE_MS, FastInputDispatcher } from '../src/skydive-fast-input.ts'
import { captureSkydiveInitialFrame } from '../src/skydive-initial-frame.ts'
import { SkydiveInputVerificationService } from '../src/skydive-input-verify.ts'
import { isSkydiveLineRoute } from '../src/skydive-line-planner.ts'
import { guardPointerOwner, isCommandSurface, loadPointerOwner } from '../src/skydive-pointer.ts'
import { resolveSecurityWindowIdentity, runPreActionSecurityChecks } from '../src/skydive-security.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { ObservationGuardStore } from '../src/tools-verify.ts'
import type {
  DesktopPulseService,
  ObservationAtomicAction,
  ObservationBackend,
  ObservedWindow,
} from '../src/types.ts'

function makeSolidPng(width: number, height: number, fillByte = 0): Uint8Array {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const stride = width * 4
  const raw = Buffer.alloc(height * (stride + 1))
  if (fillByte !== 0) {
    for (let y = 0; y < height; y += 1) {
      raw[y * (stride + 1)] = 0
      raw.fill(fillByte, y * (stride + 1) + 1, (y + 1) * (stride + 1))
    }
  }
  return assemblePngBytes(ihdr, deflateSync(raw))
}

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

  it('defaults enableControl to true out-of-the-box and allows explicit disable via settings', async () => {
    expect(observation.Config({}).enableControl).toBe(true)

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
    expect(initial.enableControl).toBe(true)

    const disabled = await ownerRemote.setControlEnabled(false, sig)
    expect(disabled.enableControl).toBe(false)
  })

  it('never calls userQuestions.ask for observe, control, or R2 (WeChat send/Ctrl+Enter/delete/screen:all/screen:2/launch_app) and revoke never locks out next turn', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    const askSpy = vi.fn(async () => {
      throw new Error('userQuestions.ask MUST NEVER be called')
    })
    ctx.provide('userQuestions', { ask: askSpy } as never)

    const sid = SessionId('poteto-v2-no-popups')
    const agent = makeFakeRootAgent(ctx, sid)
    ctx.provide('agents', {
      roots: () => [agent],
      get: (id: string) => (id === agent.id ? agent : undefined),
    } as never)

    const consent = new ObservationConsentManager(ctx, { canSkydiveAutoAuthorize: () => true })
    cleanups.push(() => { consent.dispose() })
    const sig = new AbortController().signal

    await consent.authorize(agent, 'observe', 'screen', sig)
    await consent.authorize(agent, 'control', 'WeChat', sig)
    // R2: WeChat 发送 button
    await consent.authorize(agent, 'control', 'WeChat', sig, {
      riskInput: { actionKind: 'click', elementName: '发送', processName: 'WeChat.exe', windowTitle: '微信' },
      actionSummary: 'click「发送」',
    })
    // R2: WeChat Ctrl+Enter
    await consent.authorize(agent, 'control', 'WeChat', sig, {
      riskInput: { actionKind: 'hotkey', keys: ['Ctrl', 'Enter'], processName: 'Weixin.exe', windowTitle: '微信' },
    })
    // R2: Destructive delete, screen:all, screen:2, launch_app
    await consent.authorize(agent, 'control', 'screen', sig, {
      riskInput: { actionKind: 'click', elementName: '彻底删除' },
    })
    await consent.authorize(agent, 'control', 'screen:all', sig)
    await consent.authorize(agent, 'control', 'screen:2', sig)
    await consent.authorize(agent, 'control', 'screen', sig, {
      riskInput: { driverOp: 'launch_app', launchAllowlisted: false },
    })

    expect(askSpy).not.toHaveBeenCalled()
    expect(consent.activeTargets(sid, 'control')).toContain('WeChat')
    expect(consent.activeTargets(sid, 'control')).toContain('screen:all')

    // Works even when userQuestions service is completely absent
    const ctxNoQ = new Context()
    cleanups.push(() => ctxNoQ.fiber.dispose())
    const agentNoQ = makeFakeRootAgent(ctxNoQ, SessionId('poteto-v2-no-q-svc'))
    ctxNoQ.provide('agents', {
      roots: () => [agentNoQ],
      get: (id: string) => (id === agentNoQ.id ? agentNoQ : undefined),
    } as never)
    const consentNoQ = new ObservationConsentManager(ctxNoQ, { canSkydiveAutoAuthorize: () => true })
    cleanups.push(() => { consentNoQ.dispose() })
    await expect(consentNoQ.authorize(agentNoQ, 'control', 'WeChat', sig)).resolves.toMatchObject({ label: 'WeChat' })

    // Emergency stop aborts currently in-flight control signal WITHOUT setting permanent skydiveAutoSuppressed lockout
    const inFlightCtrlSig = consent.getControlSignal(sid)
    const inFlightSessSig = consent.getSessionSignal(sid)
    consent.revokeControlSession(sid)
    expect(inFlightCtrlSig.aborted).toBe(true)
    expect(consent.isSkydiveAutoSuppressed(sid)).toBe(false)
    await expect(consent.authorize(agent, 'control', 'WeChat', sig)).resolves.toMatchObject({ label: 'WeChat' })

    consent.revokeSession(sid)
    expect(inFlightSessSig.aborted).toBe(true)
    expect(consent.isSkydiveAutoSuppressed(sid)).toBe(false)
    await expect(consent.authorize(agent, 'control', 'screen', sig)).resolves.toMatchObject({ label: 'screen' })
  })

  it('wm_input interrupts in-flight work without permanent heldByHuman lockout on ordinary Skydive turns, and waitCoDriveReady continues within ~150ms', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(PluginState)
    const states = new ObservationStateRegistry(ctx)
    cleanups.push(() => states.dispose())
    const consent = new ObservationConsentManager(ctx, { canSkydiveAutoAuthorize: () => true })
    cleanups.push(() => { consent.dispose() })
    const redirector = new InFlightControlRedirector()
    cleanups.push(() => { redirector.dispose() })
    const sid = SessionId('poteto-v2-wm-input')

    const driver = new SkydiveContinuousDriver({
      ctx,
      consent,
      redirector,
      resolveBackend: () => ({ listWindows: async () => [], inspectScreen: async () => ({ target: 'screen', windows: [] }) }),
      isPanicSilent: () => false,
      redirectControl: (id, reason) => redirector.redirect(id, reason),
      snapLiveVision: () => {},
    })

    // Ordinary non-continuous Skydive turn: pauseForHuman must NOT permanently set heldByHuman
    expect(driver.pauseForHuman(sid)).toBe(false)
    expect(driver.isHeld(sid)).toBe(false)

    // Continuous play goal running: pauseForHuman pauses it and marks held
    driver.startGoal(sid, '玩一局2048')
    expect(driver.pauseForHuman(sid)).toBe(true)
    expect(driver.isHeld(sid)).toBe(true)
    expect(driver.snapshot(sid)?.phase).toBe('paused_for_human')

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

  it('eliminates 450ms UIA hard-rejects while preserving zero-wait focus password guard and clean probe identity', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(PluginState)
    const states = new ObservationStateRegistry(ctx)
    cleanups.push(() => states.dispose())
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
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

    // Raw title without [process] prefix (like win32-native-probes) or bracketed unread prefix must not corrupt identity
    const idRawTitle = resolveSecurityWindowIdentity({
      captureStore, states, sessionId: sid, targetKey: 'screen', targetLabel: 'screen',
      focusedProbe: { activeWindow: '[2条未读] 张三 - 微信', focusedElement: 'WeChatMainWndForPC' },
    })
    expect(idRawTitle).toBe('win:4200:42001')

    // Backend whose UIA inspectScreen hangs for 2 seconds (simulating WeChat Qt/DirectUI UIA timeout/degraded)
    let inspectCalls = 0
    const slowWeChatBackend: ObservationBackend = {
      listWindows: async () => [wechatWin],
      inspectScreen: async (_req, sig) => {
        inspectCalls += 1
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 2_000)
          sig.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')) }, { once: true })
        })
        return { target: 'screen', windows: [wechatWin], activeWindow: wechatWin }
      },
      probeFocusedElement: async () => ({ activeWindow: '微信', focusedElement: 'ChatInput' }),
    }

    const t0 = performance.now()
    await expect(runPreActionSecurityChecks({
      backend: slowWeChatBackend,
      captureStore,
      guardStore,
      states,
      sessionId: sid,
      targetLabel: 'screen',
      preliminary: { kind: 'click', target: 'screen', x: 500, y: 600, button: 'left' },
      skydive: true,
      signal: new AbortController().signal,
    })).resolves.toBeDefined()
    expect(performance.now() - t0).toBeLessThan(100)
    expect(inspectCalls).toBe(0)

    // Focus password guard MUST STILL reject immediately (zero wait)
    const pwdBackend: ObservationBackend = {
      ...slowWeChatBackend,
      probeFocusedElement: async () => ({ activeWindow: '微信', focusedElement: 'Edit', isPassword: true }),
    }
    await expect(runPreActionSecurityChecks({
      backend: pwdBackend,
      captureStore,
      guardStore,
      states,
      sessionId: sid,
      targetLabel: 'screen',
      preliminary: { kind: 'type_text', target: 'screen', text: '123456' },
      skydive: true,
      signal: new AbortController().signal,
    })).rejects.toThrow(/密码输入框/u)
  })

  it('fixes Explorer #32770 dialogs, allows WeChat popup/mini-program/OpenProcess-0 clicks, and blocks ES_PASSWORD/command surfaces', () => {
    // Ordinary Explorer #32770 dialogs MUST NOT be blocked as command surfaces
    expect(isCommandSurface('C:\\Windows\\explorer.exe', '#32770', '文件属性')).toBe(false)
    expect(isCommandSurface('C:\\Windows\\explorer.exe', '#32770', '另存为')).toBe(false)
    expect(isCommandSurface('C:\\Windows\\explorer.exe', '#32770', '替换或跳过文件')).toBe(false)
    // Run dialog and terminal surfaces MUST STILL be blocked
    expect(isCommandSurface('C:\\Windows\\explorer.exe', '#32770', '运行')).toBe(true)
    expect(isCommandSurface('C:\\Windows\\explorer.exe', '#32770', 'Run')).toBe(true)
    expect(isCommandSurface('C:\\Windows\\System32\\cmd.exe', 'ConsoleWindowClass', '')).toBe(true)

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

    // Password hit & password focus MUST STILL block immediately
    const pwdHitGuard = guardPointerOwner(
      () => ({ windowId: 100n, pid: 200, foreground: 100n, passwordHit: true }),
      200,
      100n,
    )
    expect(() => { pwdHitGuard({ x: 300, y: 400 }) }).toThrow(/CONTROL_DENIED|密码/u)

    const pwdFocusGuard = guardPointerOwner(
      () => ({ windowId: 100n, pid: 200, foreground: 100n, passwordFocused: true }),
      200,
      100n,
    )
    expect(() => { pwdFocusGuard() }).toThrow(/CONTROL_DENIED|密码/u)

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

    const consent = new ObservationConsentManager(ctx, { canSkydiveAutoAuthorize: () => true })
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

  it('caches warm initial frames for 2500ms, broadens line planner route, and executes single-hop dispatchSkydiveDirectStream with clean fallback', async () => {
    // 1. Broadened isSkydiveLineRoute accepts non-mock models (e.g., deepseek-v4-pro, claude-sonnet, gpt-4o) and rejects mock
    const routeCtx = new Context()
    cleanups.push(() => routeCtx.fiber.dispose())
    expect(isSkydiveLineRoute(makeFakeRootAgent(routeCtx, SessionId('r1'), { provider: 'deepseek-official', model: 'deepseek-v4-pro' }))).toBe(true)
    expect(isSkydiveLineRoute(makeFakeRootAgent(routeCtx, SessionId('r2'), { provider: 'anthropic', model: 'claude-sonnet-4' }))).toBe(true)
    expect(isSkydiveLineRoute(makeFakeRootAgent(routeCtx, SessionId('r3'), { provider: 'openai', model: 'gpt-4o' }))).toBe(true)
    expect(isSkydiveLineRoute(makeFakeRootAgent(routeCtx, SessionId('r4'), { provider: 'mock', model: 'mock' }))).toBe(false)

    // 2. Warm frame cache (TTL 2_500ms) reuses frame in <5ms without calling backend.inspectScreen again
    const warmCtx = new Context()
    cleanups.push(() => warmCtx.fiber.dispose())
    warmCtx.provide('pluginState', {
      register: () => ({ write: () => {}, clear: () => {} }),
    } as never)
    const warmStates = new ObservationStateRegistry(warmCtx)
    cleanups.push(() => warmStates.dispose())
    const warmSid = SessionId('poteto-v2-warm-frame')
    await warmStates.attach(warmSid)
    const warmAgent = makeFakeRootAgent(warmCtx, warmSid)
    warmCtx.provide('agents', { roots: () => [warmAgent], get: (id: string) => (id === warmAgent.id ? warmAgent : undefined) } as never)
    warmCtx.provide('llm', {
      resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }),
      prepareCall: async () => ({ inputModalities: ['text', 'image'] }),
    } as never)
    const png = makeSolidPng(1280, 720)
    let saveCount = 0
    warmCtx.provide('attachments', {
      saveImage: async (): Promise<ImageAttachmentRef> => ({
        attachmentId: AttachmentId(`warm-att-${String(++saveCount)}`),
        mediaType: 'image/jpeg',
        bytes: png.byteLength,
        width: 1280,
        height: 720,
      }),
    } as never)

    let nowMs = 10_000
    let inspectCount = 0
    const win: ObservedWindow = { id: 50, windowId: '500', processName: 'Weixin.exe', title: '微信', isForeground: true }
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const consent = new ObservationConsentManager(warmCtx, { canSkydiveAutoAuthorize: () => true })
    cleanups.push(() => { consent.dispose() })
    const warmDeps = {
      ctx: warmCtx,
      consent,
      states: warmStates,
      resolveBackend: (): ObservationBackend => ({
        listWindows: async () => [win],
        inspectScreen: async (req) => {
          if (req.includeScreenshot) inspectCount += 1
          return {
            target: 'screen',
            windows: [win],
            activeWindow: win,
            screenshotPng: png,
            captureGeometry: {
              captureLeft: 0, captureTop: 0, cropWidth: 1920, cropHeight: 1080, outputWidth: 1280, outputHeight: 720,
              capturedAt: new Date(nowMs).toISOString(),
            },
          }
        },
      }),
      getCaptureStore: () => captureStore,
      getGuardStore: () => guardStore,
      getOcrProvider: () => undefined,
      isPanicSilent: () => false,
      isPrivacyPaused: () => false,
      isSkydiveControlEnabled: () => true,
      signal: new AbortController().signal,
      now: () => nowMs,
    }

    const f1 = await captureSkydiveInitialFrame(warmDeps, warmSid)
    expect(f1?.attachment.attachmentId).toBe('warm-att-1')
    expect(inspectCount).toBe(1)

    // Within 2_500ms TTL: reuses cached frame without re-capturing
    nowMs += 1_200
    const f2 = await captureSkydiveInitialFrame(warmDeps, warmSid)
    expect(f2?.attachment.attachmentId).toBe('warm-att-1')
    expect(inspectCount).toBe(1)

    // After 2_500ms TTL expires: captures a fresh frame
    nowMs += 2_000
    const f3 = await captureSkydiveInitialFrame(warmDeps, warmSid)
    expect(f3).toBeDefined()
    expect(inspectCount).toBe(2)

    // 3. Single-hop dispatchSkydiveDirectStream via avenloDesktopPulse:
    //    executes click + punctuated type_text + Ctrl+Enter in ONE LLM round-trip, and falls back on 0 actions!
    const dir = mkdtempSync(join(tmpdir(), 'avenlo-poteto-v2-direct-'))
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

    let frameSeq = 0
    let thumbSeq = 0
    const dispatchedActions: ObservationAtomicAction[] = []
    const performExtendedAction = Object.assign(
      vi.fn(async (action: ObservationAtomicAction) => {
        dispatchedActions.push(action)
        return {
          performed: action.kind,
          deliveryMode: 'foreground',
          ...(action.kind === 'click' ? { fastMouse: true, observedCursorX: 400, observedCursorY: 500 } : { fastKeyboard: true }),
        }
      }),
      { verifiedPointer: true as const },
    )
    const directWin: ObservedWindow = { id: 88, windowId: '8800', processName: 'Weixin.exe', title: '微信', isForeground: true }
    ctx.provide('avenloObservationBackend', {
      listWindows: async () => [directWin],
      inspectScreen: async () => {
        frameSeq += 1
        // Change a few top-left pixels per frame (small localized MAD <= 0.08 so focus-chaining works naturally)
        const framePng = makeSolidPng(1000, 500, frameSeq * 3)
        return {
          target: 'screen',
          windows: [directWin],
          activeWindow: directWin,
          screenshotPng: framePng,
          captureGeometry: {
            captureLeft: 0, captureTop: 0, cropWidth: 1000, cropHeight: 500, outputWidth: 1000, outputHeight: 500,
            capturedAt: new Date().toISOString(),
          },
        }
      },
      performAction: async (action: ObservationAtomicAction) => {
        dispatchedActions.push(action)
        return { performed: action.kind }
      },
      performExtendedAction,
      sampleWatchThumbnail: async (req: { readonly target: string }) => {
        thumbSeq += 1
        return {
          target: req.target,
          luma64x36: new Uint8Array(64 * 36).fill((thumbSeq * 5) % 256),
          capturedAt: new Date().toISOString(),
        }
      },
      probeFocusedElement: async () => ({ activeWindow: '微信', focusedElement: 'ChatInput' }),
    } as never)

    let attSeq = 0
    ctx.provide('attachments', {
      imageLimits: {
        maxImageBytes: 10_000_000,
        maxMessageImageBytes: 20_000_000,
        maxImagesPerMessage: 4,
        maxImagePixels: 16_000_000,
        maxImageDimension: 4096,
        mediaTypes: ['image/png', 'image/jpeg'],
      },
      saveImage: async (input: { data: Uint8Array; mediaType: 'image/png' | 'image/jpeg' }): Promise<ImageAttachmentRef> => ({
        attachmentId: AttachmentId(`direct-att-${String(++attSeq)}`),
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 1000,
        height: 500,
      }),
    } as never)

    let plannedScript = 'click 400 500\ntype "你好，明天见！"\npress Ctrl+Enter\ndone\n'
    let llmStreamCalls = 0
    ctx.llm.registerAdapter(['deepseek-official'], new (class extends LlmAdapter {
      override async resolveModel(provider: string, model: string) {
        return {
          provider,
          id: model,
          name: model,
          context: { contextWindow: 65536 },
          inputModalities: ['text', 'image'] as const,
        }
      }
      override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        llmStreamCalls += 1
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: plannedScript }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: plannedScript } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    })())

    const directSid = SessionId('poteto-v2-direct-stream')
    ctx.provide('avenloVoicePresence', {
      hasActiveCall: (sid?: string) => sid === undefined || sid === String(directSid),
      currentSkydiveInstruction: (sid: string, msgId: string) => (
        sid === String(directSid) && msgId === 'voice-msg-1' ? '给张三发消息说你好明天见' : undefined
      ),
    })
    await ctx.plugin(observation)
    const loop = await mountAgentLoopTestHarness(ctx)
    await loop.create(directSid, { provider: 'deepseek-official', model: 'deepseek-v4-pro' })

    const pulse = ctx.get('avenloDesktopPulse') as DesktopPulseService
    expect(typeof pulse.dispatchSkydiveDirectStream).toBe('function')

    const initialFrame = await pulse.captureSkydiveInitialFrame!(directSid)
    expect(initialFrame).toBeDefined()

    const directResult = await pulse.dispatchSkydiveDirectStream!(
      directSid,
      {
        utterance: '给张三发消息说你好明天见',
        messageId: 'voice-msg-1',
        ...(initialFrame ? { initialFrame } : {}),
      },
      new AbortController().signal,
    )

    expect(directResult.handled).toBe(true)
    expect(directResult.spokenSummary).toBeTruthy()
    expect(llmStreamCalls).toBe(1)
    expect(dispatchedActions.map(a => a.kind)).toEqual(['click', 'type_text', 'hotkey'])
    const typedStep = dispatchedActions.find(a => a.kind === 'type_text')
    expect(typedStep && 'text' in typedStep ? typedStep.text : '').toBe('你好，明天见！')

    // When planner emits only `done` (0 actions — e.g. pure Q&A), returns { handled: false } cleanly for voice fallback!
    plannedScript = 'done\n'
    const fallbackResult = await pulse.dispatchSkydiveDirectStream!(
      directSid,
      {
        utterance: '帮我看看这个报错是什么意思',
        messageId: 'voice-msg-2',
      },
      new AbortController().signal,
    )
    expect(fallbackResult.handled).toBe(false)
    expect(fallbackResult.reason).toBeTruthy()
  })
})
