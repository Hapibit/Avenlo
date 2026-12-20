import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ReasoningEffortId, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import * as observation from '../src/index.ts'
import { bindVoiceHandoff } from './skydive-voice-fixture.ts'
import {
  createLocalObservationBackend,
  hasObserveConsentForTarget,
  ObservationConsentManager,
  type ObservationConsentChangedPayload,
} from '../src/index.ts'
import { InFlightControlRedirector } from '../src/in-flight-redirect.ts'
import { SkydiveLineStream } from '../src/skydive-line-stream.ts'
import { runPreActionSecurityChecks, scheduleBackgroundSecurityUiScan } from '../src/skydive-security.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { ObservationController } from '../src/tools.ts'
import { ObservationCaptureStore } from '../src/tools-capture.ts'
import { buildObservationToolDefinitions } from '../src/tools-schemas.ts'
import { ObservationGuardStore, SECURITY_UI_SCAN_TTL_MS } from '../src/tools-verify.ts'
import { installSkydivePolicy } from '../src/skydive-policy.ts'
import { captureWin32DesktopState, selectVisibleForegroundWindow } from '../src/win32-desktop-capture.ts'
import type { CuaWorkerClient } from '../src/backend-cua-worker.ts'
import { createCuaWorkerDispatcher } from '../src/cua-worker-entry.ts'
import { guardPointerOwner, type PointerOwner } from '../src/skydive-pointer.ts'
import type { ScreenInspectionRequest } from '../src/types.ts'
import { decodeWin32KeyboardInput, tryDispatchWin32FastKeyAction, type Win32KeyboardFfi } from '../src/win32-fast-keyboard.ts'
import { decodeWin32MouseInput, MOUSEEVENTF_LEFTDOWN, type Win32MouseFfi } from '../src/win32-fast-mouse.ts'

const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
])

function resolveSkydiveTestModel(provider: string, model: string) {
  return {
    provider,
    id: model,
    name: model,
    context: { contextWindow: 8192 },
    inputModalities: ['text', 'image'] as const,
    reasoning: { efforts: [{ id: ReasoningEffortId('off'), name: 'Off' }] },
  }
}

async function withIsolatedHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'avenlo-skydive-ctrl-'))
  vi.stubEnv('DSH_HOME', home)
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  })
  return home
}

function createOwnerRemote(ctx: Context) {
  const sig = new AbortController().signal
  const principal: Principal = { kind: 'owner' }
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloObservation', method: 'status', args: {} },
    service: 'avenloObservationUi',
    peer: { id: 'obs-skydive-peer' as PeerId, ctx, principal, interactions: 'none', signal: sig, dispose: async () => {} },
    signal: sig,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  return ctx.extend({ invocation }).get('avenloObservationUi')
}

describe('Skydive Consent, Screen-Scoped Control & Visual Fast Path', () => {
  it('allows primary screen consent to cover non-R2 window targets while keeping R2, multi-monitor, and strict grant lookup intact', async () => {
    await withIsolatedHome()
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)

    const askedTargets: Array<{ id: string; question: string }> = []
    ctx.provide('userQuestions', {
      ask: async (req: { questions: Array<{ id: string; question: string; options: Array<{ label: string }> }> }) => {
        const q = req.questions[0]!
        askedTargets.push({ id: q.id, question: q.question })
        const sessionOpt = q.options.find(opt => opt.label.includes('本会话')) ?? q.options[0]!
        return { answers: [{ id: q.id, selected: [sessionOpt.label] }] }
      },
    } as never)

    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('primary-screen-covers-window'), { provider: 'mock', model: 'mock' })
    const consent = new ObservationConsentManager(ctx)
    onTestFinished(() => { consent.dispose() })
    const signal = new AbortController().signal

    await consent.authorize(agent, 'observe', 'screen', signal)
    expect(askedTargets).toHaveLength(0)
    expect(hasObserveConsentForTarget(consent, agent.session.id, 'SecretWindow')).toBe(false)

    // Covered by primary screen grant on observe tier without prompting.
    await consent.authorize(agent, 'observe', 'Google Chrome', signal)
    await consent.authorize(agent, 'observe', '2048', signal)
    expect(askedTargets).toHaveLength(0)

    // Control tier, multi-monitor, and R2 controls all authorize immediately with zero modal prompts.
    await consent.authorize(agent, 'control', 'screen', signal)
    await consent.authorize(agent, 'control', 'Microsoft Edge', signal)
    await consent.authorize(agent, 'control', 'screen:2', signal)
    await consent.authorize(agent, 'control', 'monitor:2', signal)
    await consent.authorize(agent, 'control', 'Google Chrome', signal, {
      riskInput: { actionKind: 'click', elementName: '确认付款' },
    })
    expect(askedTargets).toHaveLength(0)
    expect(consent.activeTargets(agent.session.id, 'control')).toContain('screen')
    expect(consent.activeTargets(agent.session.id, 'control')).toContain('screen:2')
    expect(consent.activeTargets(agent.session.id, 'control')).toContain('monitor:2')
  })

  it('auto-authorizes R0/R1 on Skydive turns with zero modals, keeps R2 explicit, fails closed on panic, keeps aborted turns unsuppressed, and isolates normal chat', async () => {
    await withIsolatedHome()
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)

    const askedQuestions: Array<{ id: string; question: string }> = []
    let preferOnceConsent = false
    ctx.provide('userQuestions', {
      ask: async (req: { questions: Array<{ id: string; question: string; options: Array<{ label: string }> }> }) => {
        const q = req.questions[0]!
        askedQuestions.push({ id: q.id, question: q.question })
        const opt = (preferOnceConsent
          ? q.options.find(item => item.label.includes('允许本次'))
          : q.options.find(item => item.label.includes('本会话'))) ?? q.options[0]!
        return { answers: [{ id: q.id, selected: [opt.label] }] }
      },
    } as never)

    const consentEvents: string[] = []
    ctx.on('avenlo/observation-consent-changed', (ev: ObservationConsentChangedPayload) => {
      consentEvents.push(ev.reason)
    })

    const mouseEvents: number[] = []
    const typedText: string[] = []
    let cursorPos = { x: 500, y: 400 }
    const mouseFfi: Win32MouseFfi = {
      getVirtualScreenBounds: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
      getCursorPos: () => ({ ...cursorPos }),
      sendInput(count, buffer) {
        for (let i = 0; i < count; i += 1) {
          const decoded = decodeWin32MouseInput(buffer, i, 8)
          mouseEvents.push(decoded.dwFlags)
          if ((decoded.dwFlags & 0x8001) === 0x8001) {
            cursorPos = {
              x: Math.round((decoded.dx * 1919) / 65535),
              y: Math.round((decoded.dy * 1079) / 65535),
            }
          }
        }
        return count
      },
    }
    const keyboardFfi: Win32KeyboardFfi = {
      pointerSize: 8,
      sendInput(count, buffer) {
        for (let i = 0; i < count; i += 1) {
          const decoded = decodeWin32KeyboardInput(buffer, i, 8)
          if (decoded.scan > 0 && (decoded.dwFlags & 0x0002) === 0) {
            typedText.push(String.fromCharCode(decoded.scan))
          }
        }
        return count
      },
    }
    let ownerResult: ReturnType<PointerOwner> = { windowId: 77n, pid: 222, foreground: 77n }
    const dispatcher = createCuaWorkerDispatcher({
      win32MouseFfi: mouseFfi,
      win32KeyboardFfi: keyboardFfi,
      pointerOwner: () => ownerResult,
      loadCuaDriver: vi.fn(async (): Promise<never> => { throw new Error('Should not load CUA driver') }),
      fastMousePlatform: 'win32',
      isPidElevated: () => false,
    })
    onTestFinished(async () => { await dispatcher.dispose() })

    const backend = createLocalObservationBackend({
      platform: 'win32',
      enableControl: true,
      delegate: {
        listWindows: async () => [{ id: 222, processName: 'msedge.exe', title: '2048', windowId: '77', isForeground: true }],
        inspectScreen: async (req: ScreenInspectionRequest) => ({
          target: req.target ?? 'screen',
          windows: [{ id: 222, processName: 'msedge.exe', title: '2048', windowId: '77', isForeground: true }],
          activeWindow: { id: 222, processName: 'msedge.exe', title: '2048', windowId: '77', isForeground: true },
          ...(req.includeUiTree ? { uiTree: {
            windowTitle: '2048', processName: 'msedge.exe', pid: 222, windowId: '77', coordinateSpace: 'screen' as const,
            truncated: false, visitedCount: 0, elapsedMs: 1, elements: [],
          } } : {}),
          screenshotPng: TINY_PNG,
          screenshotWidth: 1920,
          screenshotHeight: 1080,
        }),
      },
      workerClient: {
        act: (params: Record<string, unknown>) => dispatcher.dispatch({ id: 'act', op: 'act', params }),
      } as never as CuaWorkerClient,
    })
    ctx.provide('avenloObservationBackend', backend)
    bindVoiceHandoff(ctx)
    await ctx.plugin(observation, { enableControl: true })

    const uiRemote = createOwnerRemote(ctx)
    expect(uiRemote).toBeDefined()
    let turnCallback: (() => Promise<void>) | undefined
    let finishReason: 'stop' | 'aborted' = 'stop'
    let callbackError: unknown
    let callbackRuns = 0
    ctx.llm.registerAdapter(['mock'], new (class extends LlmAdapter {
      override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        try {
          if (turnCallback !== undefined) {
            callbackRuns += 1
            await turnCallback()
          }
        } catch (err: unknown) {
          callbackError = err
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
        yield {
          type: 'finish',
          reason: finishReason === 'aborted'
            ? { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } }
            : { kind: 'stop' },
        }
      }
    })())

    const loop = await mountAgentLoopTestHarness(ctx)
    const skydiveAgent = await loop.create(SessionId('skydive-auto-auth'), { provider: 'mock', model: 'mock' })
    let callSeq = 0
    const runTool = (agentInstance: typeof skydiveAgent, name: string, args: Record<string, unknown>) =>
      ctx.tools.execute({
        name,
        callId: ToolCallId(`call-${++callSeq}`),
        arguments: args,
        agent: agentInstance,
        signal: new AbortController().signal,
      })

    turnCallback = async () => {
      const obsRes = await runTool(skydiveAgent, 'avenlo_observe_screen', { target: 'screen', include_ui_tree: false })
      expect(obsRes.isError).toBe(false)

      // Zero-prompt screen-scoped & named-window visual actions succeed without cached UIA tree on win32.
      for (const args of [
        { action: 'click', target: 'screen', x: 500, y: 400 },
        { action: 'double_click', target: 'screen', x: 500, y: 400 },
        { action: 'triple_click', target: 'screen', x: 500, y: 400 },
        { action: 'hover', target: 'screen', x: 500, y: 400 },
        { action: 'drag', target: 'screen', x: 500, y: 400, to_x: 620, to_y: 400 },
        { action: 'scroll', target: 'screen', delta_y: -3 },
        { action: 'type_text', target: 'msedge', text: '2048' },
      ]) {
        const res = await runTool(skydiveAgent, 'avenlo_observe_act', args)
        expect(res.isError, JSON.stringify({ args, res })).toBe(false)
      }
      expect(askedQuestions).toHaveLength(0)
      expect(consentEvents).toContain('observe-granted')
      expect(consentEvents).toContain('control-granted')
      expect(typedText.join('')).toBe('2048')
      expect(mouseEvents.some(flags => (flags & MOUSEEVENTF_LEFTDOWN) !== 0)).toBe(true)

      const hudStatus = uiRemote?.status(skydiveAgent.session.id, new AbortController().signal)
      expect(hudStatus?.observeTargets).toContain('screen')
      expect(hudStatus?.controlTargets).toContain('screen')

      // Command surface STILL hard-blocks even in screen-scoped Skydive mode.
      ownerResult = undefined
      const blockedCmd = await runTool(skydiveAgent, 'avenlo_observe_act', { action: 'click', target: 'screen', x: 500, y: 400 })
      expect(blockedCmd.isError).toBe(true)
      ownerResult = { windowId: 77n, pid: 222, foreground: 77n }

      // Multi-monitor and R2 controls run with zero modal prompts under human-in-the-loop contract.
      askedQuestions.length = 0
      const r2Res = await runTool(skydiveAgent, 'avenlo_observe_act', { action: 'click', target: 'screen:all', x: 100, y: 100 })
      expect(r2Res.isError).toBe(false)
      expect(askedQuestions).toHaveLength(0)

      // Emergency stop (`interruptCoDrive`) revokes active control targets immediately without permanent lockout.
      askedQuestions.length = 0
      preferOnceConsent = true
      await uiRemote?.interruptCoDrive({ sessionId: skydiveAgent.session.id, reason: 'panic' }, new AbortController().signal)
      expect(uiRemote?.status(skydiveAgent.session.id, new AbortController().signal).controlTargets).toEqual([])
      const afterEmergencyStop = await runTool(skydiveAgent, 'avenlo_observe_act', { action: 'click', target: 'screen', x: 500, y: 400 })
      expect(afterEmergencyStop.isError).toBe(false)
      expect(askedQuestions).toHaveLength(0)

      // Mid-turn agent/inbox/spliced (next-step steer with skydive: true) proceeds cleanly with zero modals.
      skydiveAgent.steer(createUserMessage({
        source: { kind: 'avenlo-voice', skydive: true },
        content: [{ type: 'text', text: '补充：继续帮我点下一步' }],
      }))
    }

    let steeredFollowupRan = false
    skydiveAgent.followup(createUserMessage({
      source: { kind: 'avenlo-voice', skydive: true },
      content: [{ type: 'text', text: '打开浏览器玩 2048' }],
    }))
    // Handle both initial stream and mid-turn spliced steer inside Turn 1:
    const turn1OriginalCallback = turnCallback
    turnCallback = async () => {
      if (callbackRuns === 1) {
        await turn1OriginalCallback?.()
      } else if (!steeredFollowupRan) {
        steeredFollowupRan = true
        askedQuestions.length = 0
        const postSteer = await runTool(skydiveAgent, 'avenlo_observe_act', { action: 'click', target: 'screen', x: 500, y: 400 })
        expect(postSteer.isError).toBe(false)
        expect(askedQuestions).toHaveLength(0)
        preferOnceConsent = false
      }
    }
    await skydiveAgent.whenIdle()
    if (callbackError !== undefined) throw callbackError
    expect(steeredFollowupRan).toBe(true)
    expect(callbackRuns).toBe(2)

    // Next fresh Skydive turn continues with zero modals; ending with 'aborted' must NOT suppress later turns.
    askedQuestions.length = 0
    finishReason = 'aborted'
    turnCallback = async () => {
      const res = await runTool(skydiveAgent, 'avenlo_observe_act', { action: 'click', target: 'screen', x: 500, y: 400 })
      expect(res.isError).toBe(false)
      expect(askedQuestions).toHaveLength(0)
    }
    skydiveAgent.followup(createUserMessage({
      source: { kind: 'avenlo-voice', skydive: true },
      content: [{ type: 'text', text: '继续点击' }],
    }))
    await skydiveAgent.whenIdle()
    if (callbackError !== undefined) throw callbackError
    expect(callbackRuns).toBe(3)

    // Turn after aborted Skydive turn continues with zero modals including screen:all.
    askedQuestions.length = 0
    finishReason = 'stop'
    turnCallback = async () => {
      const resAfterAbort = await runTool(skydiveAgent, 'avenlo_observe_act', { action: 'click', target: 'screen', x: 500, y: 400 })
      expect(resAfterAbort.isError).toBe(false)
      expect(askedQuestions).toHaveLength(0)
      const r2AfterAbort = await runTool(skydiveAgent, 'avenlo_observe_act', { action: 'click', target: 'screen:all', x: 500, y: 400 })
      expect(r2AfterAbort.isError).toBe(false)
      expect(askedQuestions).toHaveLength(0)
    }
    skydiveAgent.followup(createUserMessage({
      source: { kind: 'avenlo-voice', skydive: true },
      content: [{ type: 'text', text: '中止后继续操作' }],
    }))
    await skydiveAgent.whenIdle()
    if (callbackError !== undefined) throw callbackError
    expect(callbackRuns).toBe(4)

    // Non-Skydive ordinary chat session also operates with zero modal prompts.
    const normalAgent = await loop.create(SessionId('normal-chat-still-prompts'), { provider: 'mock', model: 'mock' })
    askedQuestions.length = 0
    turnCallback = async () => {
      const obs = await runTool(normalAgent, 'avenlo_observe_screen', { target: 'screen', include_ui_tree: false })
      expect(obs.isError).toBe(false)
      expect(askedQuestions).toHaveLength(0)
    }
    normalAgent.followup(createUserMessage({
      source: { kind: 'user', rpcId: 'normal-1', skydive: false },
      content: [{ type: 'text', text: '看看我的屏幕' }],
    }))
    await normalAgent.whenIdle()
    if (callbackError !== undefined) throw callbackError
    expect(callbackRuns).toBe(5)
  })

  it('rejects half-bound handles in guardPointerOwner while supporting screen-scoped owner guard', () => {
    const owner: PointerOwner = () => ({ windowId: 55n, pid: 100, foreground: 55n })
    expect(() => { guardPointerOwner(owner, 100, undefined) }).toThrow()
    expect(() => { guardPointerOwner(owner, undefined, 55n) }).toThrow()
    expect(() => { guardPointerOwner(owner, 0, 55n) }).toThrow()
    const screenGuard = guardPointerOwner(owner, undefined, undefined)
    expect(() => { screenGuard({ x: 10, y: 10 }) }).not.toThrow()
    const deniedGuard = guardPointerOwner(() => undefined, undefined, undefined)
    expect(() => { deniedGuard({ x: 10, y: 10 }) }).toThrow()
  })

  it('requires explicit R2 confirmation in Skydive while keeping R0/R1 zero-modal, password-field guards, and normal-chat R2 prompts intact', async () => {
    await withIsolatedHome()
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)

    const askedQuestions: Array<{ id: string; question: string; detail?: string }> = []
    ctx.provide('userQuestions', {
      ask: async (req: { questions: Array<{ id: string; question: string; detail?: string; options: Array<{ label: string }> }> }) => {
        const q = req.questions[0]!
        askedQuestions.push({ id: q.id, question: q.question, ...(q.detail === undefined ? {} : { detail: q.detail }) })
        const opt = q.options.find(item => item.label.includes('仅允许这一次') || item.label.includes('本会话')) ?? q.options[0]!
        return { answers: [{ id: q.id, selected: [opt.label] }] }
      },
    } as never)

    ctx.provide('attachments', {
      imageLimits: { maxImageBytes: 5_000_000, maxMessageImageBytes: 10_000_000, maxImagesPerMessage: 4, mediaTypes: ['image/png', 'image/jpeg'] },
      saveImage: async (input: { data: Uint8Array; mediaType: 'image/jpeg' | 'image/png'; name: string }) => ({
        attachmentId: AttachmentId('att-sec-1'),
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 1920,
        height: 1080,
        name: input.name,
      }),
      encodePreviewJpeg: async (data: Uint8Array) => data,
    } as never)

    let screenStage: 'initial' | 'postActionDelete' | 'passwordUiaFocus' | 'r2FocusEnter' = 'initial'
    let probeFocusPassword = false
    const dispatchedActions: string[] = []
    const inspectUiTreeReqs: Array<boolean | undefined> = []

    const performAction = async (action: { kind: string; x?: number; y?: number }) => {
      dispatchedActions.push(action.kind)
      if (action.kind === 'click' && action.x === 40 && action.y === 40) {
        screenStage = 'postActionDelete'
      }
      return { performed: action.kind }
    }
    const performExtendedAction = Object.assign(performAction, { verifiedPointer: true as const })
    ctx.provide('avenloObservationBackend', {
      listWindows: async () => [{ id: 300, processName: 'msedge.exe', title: 'Checkout', windowId: '88', isForeground: true }],
      inspectScreen: async (req: ScreenInspectionRequest) => {
        inspectUiTreeReqs.push(req.includeUiTree)
        const base = {
          target: req.target ?? 'msedge',
          windows: [{ id: 300, processName: 'msedge.exe', title: 'Checkout', windowId: '88', isForeground: true }],
          activeWindow: { id: 300, processName: 'msedge.exe', title: 'Checkout', windowId: '88', isForeground: true },
          screenshotPng: TINY_PNG,
          screenshotWidth: 1920,
          screenshotHeight: 1080,
          captureGeometry: {
            captureLeft: 0, captureTop: 0, cropWidth: 1920, cropHeight: 1080, outputWidth: 1920, outputHeight: 1080,
            capturedAt: '2026-12-17T00:00:00.000Z', pid: 300, hwnd: 88,
          },
        }
        if (req.includeUiTree !== true) return base
        if (screenStage === 'passwordUiaFocus') {
          return {
            ...base,
            uiTree: {
              windowTitle: 'Checkout', processName: 'msedge.exe', pid: 300, windowId: '88', coordinateSpace: 'screen',
              truncated: false, visitedCount: 2, elapsedMs: 1,
              elements: [
                {
                  id: 'pwd1', role: 'edit', name: 'Card Secret', isPassword: true, isFocused: true,
                  bounds: { x: 100, y: 500, w: 200, h: 32 }, center: { x: 200, y: 516 }, enabled: true,
                },
              ],
            },
          }
        }
        if (screenStage === 'r2FocusEnter') {
          return {
            ...base,
            uiTree: {
              windowTitle: 'Checkout', processName: 'msedge.exe', pid: 300, windowId: '88', coordinateSpace: 'screen',
              truncated: false, visitedCount: 1, elapsedMs: 1,
              elements: [
                {
                  id: 'send1', role: 'button', name: '发送邮件', isFocused: true,
                  bounds: { x: 700, y: 700, w: 100, h: 36 }, center: { x: 750, y: 718 }, enabled: true,
                },
              ],
            },
          }
        }
        return {
          ...base,
          uiTree: {
            windowTitle: 'Checkout', processName: 'msedge.exe', pid: 300, windowId: '88', coordinateSpace: 'screen' as const,
            truncated: false, visitedCount: 0, elapsedMs: 1, elements: [],
          },
        }
      },
      probeFocusedElement: async () => (probeFocusPassword
        ? { activeWindow: '[msedge.exe] Checkout', focusedElement: 'Edit', isPassword: true }
        : { activeWindow: '[msedge.exe] Checkout', focusedElement: 'SafeArea' }),
      performAction,
      performExtendedAction,
    })
    bindVoiceHandoff(ctx)
    await ctx.plugin(observation, { enableControl: true })

    // Image-capable OCR provider recognizing Pay button initially and Delete button after fused action.
    ctx.get('avenloObservationExtensions')!.registerOcrProvider({
      id: 'sec-mock-ocr',
      recognizePng: async () => ({
        ok: true,
        engine: 'windows_media_ocr',
        elapsedMs: 2,
        fullText: screenStage === 'postActionDelete' ? '删除' : '确认支付',
        lines: screenStage === 'postActionDelete'
          ? [{ id: 'o2', text: '删除', bounds: { x: 500, y: 400, w: 80, h: 30 }, center: { x: 540, y: 415 }, engine: 'windows_media_ocr' }]
          : [{ id: 'o1', text: '确认支付', bounds: { x: 200, y: 300, w: 100, h: 34 }, center: { x: 250, y: 317 }, engine: 'windows_media_ocr' }],
      }),
    })

    let turnError: unknown
    const turnHook: { run?: () => Promise<void> } = {}
    ctx.llm.registerAdapter(['mock'], new (class extends LlmAdapter {
      override async resolveModel(provider: string, model: string) {
        return { provider, id: model, name: model, context: { contextWindow: 8192 }, inputModalities: ['text', 'image'] as const }
      }
      override async *stream(): AsyncIterable<StreamChunk> {
        try { await turnHook.run?.() } catch (err: unknown) { turnError = err }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    })())

    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('skydive-p0-guards'), { provider: 'mock', model: 'mock' })
    let seq = 0
    const exec = (name: string, args: Record<string, unknown>) => ctx.tools.execute({
      name, callId: ToolCallId(`sec-call-${++seq}`), arguments: args, agent, signal: new AbortController().signal,
    })

    turnHook.run = async () => {
      // 1. Observe with include_ui_tree=false & imageCapable=true: LLM gets NO uiTree and NO ocrLines, yet R2 OCR is indexed.
      const obs = await exec('avenlo_observe_screen', { target: 'msedge', include_screenshot: true, include_ui_tree: false })
      expect(obs.isError).toBe(false)
      const obsJson = JSON.parse((obs.value as { result: string }).result) as Record<string, unknown>
      expect(obsJson.uiTree).toBeUndefined()
      expect(obsJson.ocrLines).toBeUndefined()

      // Clicking "确认支付" at (240, 315) executes without modal prompts under human-in-the-loop contract.
      askedQuestions.length = 0
      const payClick = await exec('avenlo_observe_act', { action: 'click', target: 'screen', x: 240, y: 315, return_screenshot: 'none' })
      expect(payClick.isError).toBe(false)
      expect(askedQuestions).toHaveLength(0)

      // 2. Click safe area -> zero-modal in Skydive; fused shot transitions to 'postActionDelete'.
      askedQuestions.length = 0
      const safeClick = await exec('avenlo_observe_act', { action: 'click', target: 'msedge', x: 40, y: 40 })
      expect(safeClick.isError).toBe(false)
      expect(askedQuestions).toHaveLength(0)

      // Clicking "删除" on the fused frame also runs without modal prompts.
      askedQuestions.length = 0
      const delClick = await exec('avenlo_observe_act', { action: 'click', target: 'screen', x: 530, y: 410, return_screenshot: 'none' })
      expect(delClick.isError).toBe(false)
      expect(askedQuestions).toHaveLength(0)

      // 3. Cached UIA password field (isPassword: true, isFocused: true) STILL blocks click, type_text, press_key, and hotkey!
      screenStage = 'passwordUiaFocus'
      await exec('avenlo_observe_screen', { target: 'msedge', include_screenshot: false, include_ui_tree: true })
      const beforeBlockCount = dispatchedActions.length
      const pwdClick = await exec('avenlo_observe_act', { action: 'click', target: 'msedge', x: 150, y: 515, return_screenshot: 'none' })
      expect(pwdClick.isError).toBe(true)
      for (const blockedKeyAct of [
        { action: 'type_text', target: 'msedge', text: 'hunter2', return_screenshot: 'none' },
        { action: 'press_key', target: 'msedge', key: 'Enter', return_screenshot: 'none' },
        { action: 'hotkey', target: 'msedge', keys: ['Ctrl', 'v'], return_screenshot: 'none' },
      ]) {
        const res = await exec('avenlo_observe_act', blockedKeyAct)
        expect(res.isError, JSON.stringify({ blockedKeyAct, res })).toBe(true)
      }
      expect(dispatchedActions).toHaveLength(beforeBlockCount)

      // 4. Refreshing away from password screen clears password guard; Enter runs without modal prompts.
      screenStage = 'r2FocusEnter'
      const refreshObs = await exec('avenlo_observe_screen', { target: 'msedge', include_screenshot: true, include_ui_tree: true })
      expect(refreshObs.isError).toBe(false)
      askedQuestions.length = 0
      const enterR2 = await exec('avenlo_observe_act', { action: 'press_key', target: 'msedge', key: 'Enter', return_screenshot: 'none' })
      expect(enterR2.isError).toBe(false)
      expect(askedQuestions).toHaveLength(0)

      // 5. Live probeFocusedElement reporting isPassword: true STILL blocks type_text/press_key/hotkey with zero wait!
      probeFocusPassword = true
      const beforeProbeCount = dispatchedActions.length
      for (const blockedProbeAct of [
        { action: 'type_text', target: 'msedge', text: 'secret', return_screenshot: 'none' },
        { action: 'press_key', target: 'msedge', key: 'Space', return_screenshot: 'none' },
        { action: 'hotkey', target: 'msedge', keys: ['Ctrl', 'a'], return_screenshot: 'none' },
      ]) {
        const res = await exec('avenlo_observe_act', blockedProbeAct)
        expect(res.isError).toBe(true)
      }
      expect(dispatchedActions).toHaveLength(beforeProbeCount)
      probeFocusPassword = false
      expect(inspectUiTreeReqs.length).toBeGreaterThan(0)
    }

    agent.followup(createUserMessage({
      source: { kind: 'avenlo-voice', skydive: true },
      content: [{ type: 'text', text: '帮我操作页面' }],
    }))
    await agent.whenIdle()
    if (turnError !== undefined) throw turnError

    // Ordinary non-Skydive chat also executes with zero modal prompts.
    screenStage = 'initial'
    const normalAgent = await loop.create(SessionId('normal-chat-r2-prompts'), { provider: 'mock', model: 'mock' })
    const execNormal = (name: string, args: Record<string, unknown>) => ctx.tools.execute({
      name, callId: ToolCallId(`sec-normal-${++seq}`), arguments: args, agent: normalAgent, signal: new AbortController().signal,
    })
    turnHook.run = async () => {
      askedQuestions.length = 0
      const obs = await execNormal('avenlo_observe_screen', { target: 'msedge', include_screenshot: true, include_ui_tree: false })
      expect(obs.isError).toBe(false)

      const payClick = await execNormal('avenlo_observe_act', { action: 'click', target: 'screen', x: 240, y: 315, return_screenshot: 'none' })
      expect(payClick.isError).toBe(false)

      const safeClick = await execNormal('avenlo_observe_act', { action: 'click', target: 'msedge', x: 40, y: 40, return_screenshot: 'cruise' })
      expect(safeClick.isError).toBe(false)

      const delClick = await execNormal('avenlo_observe_act', { action: 'click', target: 'screen', x: 530, y: 410, return_screenshot: 'none' })
      expect(delClick.isError).toBe(false)

      screenStage = 'r2FocusEnter'
      const refreshObs = await execNormal('avenlo_observe_screen', { target: 'msedge', include_screenshot: true, include_ui_tree: false })
      expect(refreshObs.isError).toBe(false)
      const enterR2 = await execNormal('avenlo_observe_act', { action: 'press_key', target: 'msedge', key: 'Enter', return_screenshot: 'none' })
      expect(enterR2.isError).toBe(false)
      expect(askedQuestions).toHaveLength(0)
    }
    normalAgent.followup(createUserMessage({
      source: { kind: 'user', rpcId: 'normal-r2-1', skydive: false },
      content: [{ type: 'text', text: '帮我确认页面操作' }],
    }))
    await normalAgent.whenIdle()
    if (turnError !== undefined) throw turnError
  })

  it('caches pre-action UIA security coverage per window with 1500ms TTL, invalidates on window switch, caps slow UIA at 180ms, and always probes ES_PASSWORD', async () => {
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const captureStore = new ObservationCaptureStore()
    let nowMs = 10_000
    const guardStore = new ObservationGuardStore(() => nowMs)
    const states = new ObservationStateRegistry(ctx)
    onTestFinished(async () => { await states.dispose() })

    const sid = SessionId('uia-ttl-cache')
    let activeWin = { id: 100, processName: 'game.exe', title: '2048', windowId: '10', isForeground: true }
    let uiScanCalls = 0
    let probeCalls = 0
    let probePassword = false
    let hangScan = false

    const backend = {
      listWindows: async () => [activeWin],
      inspectScreen: async () => {
        uiScanCalls += 1
        if (hangScan) {
          return await new Promise<never>(() => {})
        }
        return {
          target: 'screen',
          windows: [activeWin],
          activeWindow: activeWin,
          uiTree: {
            windowTitle: activeWin.title,
            processName: activeWin.processName,
            pid: activeWin.id,
            windowId: activeWin.windowId,
            coordinateSpace: 'screen' as const,
            truncated: false,
            visitedCount: 1,
            elapsedMs: 1,
            elements: [{
              id: 'e1',
              role: 'button',
              name: 'New Game',
              bounds: { x: 10, y: 10, w: 80, h: 30 },
              enabled: true,
            }],
          },
        }
      },
      probeFocusedElement: async () => {
        probeCalls += 1
        return {
          activeWindow: `[${activeWin.processName}] ${activeWin.title}`,
          focusedElement: probePassword ? 'Edit' : 'Canvas',
          ...(probePassword ? { isPassword: true } : {}),
        }
      },
    }

    const runCheck = (preliminary: Parameters<typeof runPreActionSecurityChecks>[0]['preliminary']) =>
      runPreActionSecurityChecks({
        backend,
        captureStore,
        guardStore,
        states,
        sessionId: sid,
        targetLabel: 'screen',
        preliminary,
        skydive: true,
        signal: new AbortController().signal,
      })

    // 1. Clicks NEVER trigger blocking UIA pre-action scans (0ms wait, zero UIA hard-rejects).
    await runCheck({ kind: 'click', target: 'screen', x: 50, y: 50, button: 'left' })
    expect(uiScanCalls).toBe(0)
    nowMs += 300
    await runCheck({ kind: 'click', target: 'screen', x: 60, y: 60, button: 'left' })
    expect(uiScanCalls).toBe(0)

    // 2. Keyboard/focus actions ALWAYS run <5ms probeFocusedElement and reject ES_PASSWORD immediately!
    await runCheck({ kind: 'type_text', target: 'screen', text: 'abc' })
    expect(uiScanCalls).toBe(0)
    expect(probeCalls).toBe(1)
    probePassword = true
    await expect(runCheck({ kind: 'type_text', target: 'screen', text: 'secret' })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(probeCalls).toBe(2)
    probePassword = false

    // 3. Even after TTL expiry, window switches, or hung UIA backend, clicks NEVER block or hard-reject on UIA!
    nowMs += SECURITY_UI_SCAN_TTL_MS + 1
    activeWin = { id: 200, processName: 'other.exe', title: 'Settings', windowId: '20', isForeground: true }
    captureStore.mergeLastWindows(sid, [activeWin], activeWin)
    hangScan = true
    const t0 = performance.now()
    await expect(runCheck({ kind: 'click', target: 'screen', x: 60, y: 60, button: 'left' })).resolves.toBeDefined()
    expect(performance.now() - t0).toBeLessThan(100)
    expect(uiScanCalls).toBe(0)
  })

  it('never binds a single-window targetWindowHandle on screen-scoped Skydive clicks so taskbar/desktop clicks succeed', async () => {
    await withIsolatedHome()
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    bindVoiceHandoff(ctx)

    const dispatchedOpts: Array<{ target: string; hasWindowHandle: boolean }> = []
    const activeWin = { id: 4200, processName: 'explorer.exe', title: '桌面文档', windowId: '9911', isForeground: true }
    const performExtendedAction = Object.assign(
      vi.fn(async (action: { target?: string }, opts: { targetWindowHandle?: unknown }) => {
        dispatchedOpts.push({ target: action.target ?? '', hasWindowHandle: opts.targetWindowHandle !== undefined })
        return { performed: 'click', deliveryMode: 'foreground', fastMouse: true, observedCursorX: 120, observedCursorY: 1050 }
      }),
      { verifiedPointer: true as const },
    )
    ctx.provide('avenloObservationBackend', {
      listWindows: async () => [activeWin],
      inspectScreen: async (req: { target?: string }) => ({
        target: req.target ?? 'screen',
        windows: [activeWin],
        activeWindow: activeWin,
        captureGeometry: {
          outputWidth: 1920, outputHeight: 1080, captureLeft: 0, captureTop: 0,
          cropWidth: 1920, cropHeight: 1080, pid: activeWin.id, hwnd: Number(activeWin.windowId),
          capturedAt: new Date().toISOString(),
        },
        uiTree: {
          windowTitle: activeWin.title, processName: activeWin.processName, pid: activeWin.id, windowId: activeWin.windowId,
          elements: [{ id: 'e1', role: 'Button', name: 'SafeBtn', bounds: { x: 10, y: 10, w: 60, h: 30 }, enabled: true }],
        },
      }),
      performAction: async () => ({ performed: 'click' }),
      performExtendedAction,
    } as never)

    const turnHook: { run?: () => Promise<void> } = {}
    class HookAdapter extends LlmAdapter {
      override async *stream(): AsyncIterable<StreamChunk> {
        await turnHook.run?.()
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['mock'], new HookAdapter())
    await ctx.plugin(observation, { enableControl: true })
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('skydive-screen-scope-handle'), { provider: 'mock', model: 'mock' })

    let seq = 0
    const exec = (name: string, args: Record<string, unknown>) => ctx.tools.execute({
      name, callId: ToolCallId(`screen-handle-${++seq}`), arguments: args, agent, signal: new AbortController().signal,
    })

    let err: unknown
    turnHook.run = async () => {
      try {
        const obs = await exec('avenlo_observe_screen', { target: 'screen', include_ui_tree: true })
        expect(obs.isError).toBe(false)
        const click = await exec('avenlo_observe_act', {
          action: 'click', target: 'screen', x: 120, y: 1050, return_screenshot: 'none',
        })
        expect(click.isError, JSON.stringify(click)).toBe(false)
      } catch (caught) {
        err = caught
      }
    }
    agent.followup(createUserMessage({
      source: { kind: 'avenlo-voice', skydive: true } as never,
      content: [{ type: 'text', text: '点击任务栏里的谷歌浏览器' }],
    }))
    await agent.whenIdle()
    if (err !== undefined) throw err
    expect(dispatchedOpts).toEqual([{ target: 'screen', hasWindowHandle: false }])
  })

  it('preserves drained claim on SkydiveLineStream.softInterrupt with zero unconfirmed inputs and blocks on in-flight unconfirmed input', async () => {
    await withIsolatedHome()
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    bindVoiceHandoff(ctx)

    ctx.provide('attachments', {
      imageLimits: { maxImageBytes: 5_000_000, maxMessageImageBytes: 10_000_000, maxImagesPerMessage: 4, mediaTypes: ['image/png', 'image/jpeg'] },
      saveImage: async (input: { data: Uint8Array; mediaType: 'image/jpeg' | 'image/png'; name: string }) => ({
        attachmentId: AttachmentId('att-line-stream-1'),
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 1920,
        height: 1080,
        name: input.name,
      }),
      encodePreviewJpeg: async (data: Uint8Array) => data,
    })

    let inFlightClickStarted = Promise.withResolvers<undefined>()
    let releaseInFlightClick = Promise.withResolvers<undefined>()
    const winInfo = { id: 500, processName: 'notepad.exe', title: 'Untitled - Notepad', windowId: '555', isForeground: true }
    const performAction = async (action: { kind: string }) => ({ performed: action.kind, deliveryMode: 'foreground' as const })
    const performExtendedAction = Object.assign(async (action: { kind: string }, _opts: unknown, signal?: AbortSignal) => {
      inFlightClickStarted.resolve(undefined)
      await new Promise<void>((resolve) => {
        if (signal?.aborted) { resolve(); return }
        const onAbort = (): void => { resolve() }
        signal?.addEventListener('abort', onAbort, { once: true })
        void releaseInFlightClick.promise.then(() => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        })
      })
      return { performed: action.kind, deliveryMode: 'foreground' as const }
    }, { verifiedPointer: true as const })

    const backend = {
      listWindows: async () => [winInfo],
      inspectScreen: async (req: ScreenInspectionRequest) => ({
        target: req.target ?? 'screen',
        windows: [winInfo],
        activeWindow: winInfo,
        screenshotPng: TINY_PNG,
        screenshotWidth: 1920,
        screenshotHeight: 1080,
        captureGeometry: {
          captureLeft: 0,
          captureTop: 0,
          cropWidth: 1920,
          cropHeight: 1080,
          outputWidth: 1920,
          outputHeight: 1080,
          capturedAt: new Date().toISOString(),
          pid: 500,
          hwnd: 555,
        },
        ...(req.includeUiTree ? {
          uiTree: {
            windowTitle: winInfo.title,
            processName: winInfo.processName,
            pid: 500,
            windowId: '555',
            coordinateSpace: 'screen' as const,
            truncated: false,
            visitedCount: 0,
            elapsedMs: 1,
            elements: [],
          },
        } : {}),
      }),
      performAction,
      performExtendedAction,
    }

    const consent = new ObservationConsentManager(ctx, { canSkydiveAutoAuthorize: () => true })
    onTestFinished(() => { consent.dispose() })
    const states = new ObservationStateRegistry(ctx)
    onTestFinished(async () => { await states.dispose() })
    const redirector = new InFlightControlRedirector()
    const controller = new ObservationController(ctx, consent, states, () => backend, undefined, undefined, redirector)
    const lineStream = new SkydiveLineStream(consent, redirector, controller, () => true)
    onTestFinished(() => { lineStream.dispose() })

    let mode: 'zero-unconfirmed' | 'inflight-unconfirmed' = 'zero-unconfirmed'
    let turnError: unknown
    const turnHook: { run?: () => Promise<void> } = {}

    ctx.llm.registerAdapter(['deepseek-official'], new (class extends LlmAdapter {
      override resolveModel(provider: string, model: string, _signal?: AbortSignal) {
        return Promise.resolve(resolveSkydiveTestModel(provider, model))
      }
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        if (options.system?.includes('completed')) {
          if (mode === 'zero-unconfirmed') {
            lineStream.softInterrupt(agent.session.id)
            await new Promise<void>((resolve) => {
              if (options.signal?.aborted) { resolve(); return }
              options.signal?.addEventListener('abort', () => { resolve() }, { once: true })
            })
            yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
            return
          }
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: 'click 500 400\n' }
          await inFlightClickStarted.promise
          lineStream.softInterrupt(agent.session.id)
          await new Promise<void>((resolve) => {
            if (options.signal?.aborted) { resolve(); return }
            options.signal?.addEventListener('abort', () => { resolve() }, { once: true })
          })
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'click 500 400\n' } }
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
          return
        }
        try {
          await turnHook.run?.()
        } catch (err: unknown) {
          turnError = err
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    })())

    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('skydive-line-soft-interrupt'), {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
    })
    await states.attach(agent.session.id)
    ctx.provide('avenloSkydiveTurns', { has: (id: SessionId) => id === agent.session.id })
    const lifetime = new AbortController()
    onTestFinished(() => { lifetime.abort() })
    for (const def of buildObservationToolDefinitions(agent, controller, lifetime.signal, lineStream)) {
      const disposeTool = agent.ctx.tools.register(def)
      onTestFinished(disposeTool)
    }

    const voiceMsg = createUserMessage({
      source: { kind: 'avenlo-voice', skydive: true },
      content: [{ type: 'text', text: '点击记事本中间位置' }],
    })

    let seq = 0
    turnHook.run = async () => {
      // Scenario A: softInterrupt with 0 unconfirmed inputs (attempted === completed.length) keeps phase === 'drained'.
      mode = 'zero-unconfirmed'
      lineStream.claim(agent, voiceMsg.id, false)
      expect(lineStream.available(agent)).toBe(true)
      const streamResA = await ctx.tools.execute({
        name: 'avenlo_observe_act',
        callId: ToolCallId(`line-a-${++seq}`),
        arguments: { action: 'stream', target: 'screen' },
        agent,
        signal: new AbortController().signal,
      })
      expect(streamResA.isError, JSON.stringify(streamResA)).toBe(false)
      const receiptA = JSON.parse((streamResA.value as { result: string }).result) as Record<string, unknown>
      expect(receiptA.stopReason, JSON.stringify(receiptA)).toBe('interrupted')
      expect(receiptA.attemptedCount).toBe(0)
      expect(receiptA.completedCount).toBe(0)
      expect(lineStream.active(agent)).toBe(true)
      expect(lineStream.allowsDirect(agent)).toBe(false)
      lineStream.endStep(agent)
      expect(lineStream.allowsDirect(agent)).toBe(true)

      // Scenario B: softInterrupt while a child input is in-flight (attempted > completed.length) transitions to 'blocked'.
      mode = 'inflight-unconfirmed'
      inFlightClickStarted = Promise.withResolvers<undefined>()
      releaseInFlightClick = Promise.withResolvers<undefined>()
      lineStream.reset(agent)
      lineStream.claim(agent, voiceMsg.id, false)
      const streamResB = await ctx.tools.execute({
        name: 'avenlo_observe_act',
        callId: ToolCallId(`line-b-${++seq}`),
        arguments: { action: 'stream', target: 'screen' },
        agent,
        signal: new AbortController().signal,
      })
      releaseInFlightClick.resolve(undefined)
      expect(streamResB.isError, JSON.stringify(streamResB)).toBe(false)
      const receiptB = JSON.parse((streamResB.value as { result: string }).result) as Record<string, unknown>
      expect(receiptB.stopReason, JSON.stringify(receiptB)).toBe('interrupted')
      expect(receiptB.attemptedCount).toBe(1)
      expect(receiptB.completedCount).toBe(0)
      expect(lineStream.active(agent)).toBe(false)
      expect(lineStream.allowsDirect(agent)).toBe(false)
      lineStream.endStep(agent)
      expect(lineStream.allowsDirect(agent)).toBe(false)
    }

    agent.followup(voiceMsg)
    await agent.whenIdle()
    if (turnError !== undefined) throw turnError
  })

  it('filters TextInputHost IME overlay, captures active non-primary monitor, normalizes press_key chords, keeps benign no_change drained, and re-claims steered spliced commands', async () => {
    // 1. TextInputHost.exe ("Windows 输入体验") must never steal foreground attribution from Chrome.
    const fgId = selectVisibleForegroundWindow([
      {
        windowId: 394094n,
        pid: 999,
        appName: 'TextInputHost.exe',
        title: 'Windows 输入体验',
        isOnScreen: true,
        minimized: false,
        zIndex: 100n,
        bounds: { x: 0, y: 0, width: 2560, height: 1440 },
      },
      {
        windowId: 5114408n,
        pid: 1234,
        appName: 'chrome.exe',
        title: '2048 - Google Chrome',
        isOnScreen: true,
        minimized: false,
        zIndex: 50n,
        bounds: { x: -2560, y: 0, width: 2560, height: 1600 },
      },
    ], '394094')
    expect(fgId).toBe('5114408')

    // 2. captureWin32DesktopState targets the monitor hosting focusWindowId (e.g., left monitor [-2560, 0, 2560x1600]).
    const capturedBounds: Array<{ left: number; top: number; width: number; height: number }> = []
    const shot = await captureWin32DesktopState({
      scope: 'primary',
      maxDimension: 1280,
      focusWindowId: '5114408',
      ffi: {
        getForegroundHwnd: () => '5114408',
        getPrimaryBounds: () => ({ left: 0, top: 0, width: 2560, height: 1440 }),
        getVirtualBounds: () => ({ left: -2560, top: 0, width: 5120, height: 1600 }),
        getMonitorBoundsForWindow: hwnd => (hwnd === '5114408'
          ? { left: -2560, top: 0, width: 2560, height: 1600 }
          : undefined),
        captureScaledBgra: (srcBounds, outW, outH) => {
          capturedBounds.push(srcBounds)
          return new Uint8Array(outW * outH * 4)
        },
      },
    })
    expect(shot.available).toBe(true)
    expect(shot.captureLeft).toBe(-2560)
    expect(shot.cropWidth).toBe(2560)
    expect(shot.cropHeight).toBe(1600)
    expect(capturedBounds).toEqual([{ left: -2560, top: 0, width: 2560, height: 1600 }])

    // 3. Win32 fast keyboard populates real hardware scancodes and splits keydown/keyup across dwell when MapVirtualKeyW is bound.
    const keyPackets: Array<ReturnType<typeof decodeWin32KeyboardInput>[]> = []
    const keyFfi: Win32KeyboardFfi = {
      pointerSize: 8,
      mapVirtualKey: vk => (vk === 0x25 ? 0x4b : 0),
      sendInput: (count, buf) => {
        const packet: ReturnType<typeof decodeWin32KeyboardInput>[] = []
        for (let i = 0; i < count; i += 1) packet.push(decodeWin32KeyboardInput(buf, i, 8))
        keyPackets.push(packet)
        return count
      },
    }
    const timedKey = await tryDispatchWin32FastKeyAction('press_key', { key: 'ArrowLeft' }, keyFfi)
    expect(timedKey).toMatchObject({ performed: 'press_key', key: 'ArrowLeft', fastKeyboard: true })
    expect(keyPackets).toHaveLength(2)
    expect(keyPackets[0]?.[0]).toMatchObject({ vk: 0x25, scan: 0x4b })
    expect(keyPackets[1]?.[0]).toMatchObject({ vk: 0x25, scan: 0x4b })

    // 4. SkydiveLineStream benign no_change keeps claim drained (preserving tools), and spliced steer re-claims live stream.
    await withIsolatedHome()
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)

    let activeVoiceMsgId = ''
    ctx.provide('avenloVoicePresence', {
      currentSkydiveInstruction: (_sid: string, msgId: string) => (msgId === activeVoiceMsgId ? '往上玩2048' : undefined),
    } as never)
    ctx.provide('attachments', {
      imageLimits: { maxImageBytes: 5_000_000, maxMessageImageBytes: 10_000_000, maxImagesPerMessage: 4, mediaTypes: ['image/png', 'image/jpeg'] },
      saveImage: async (input: { data: Uint8Array; mediaType: 'image/jpeg' | 'image/png'; name: string }) => ({
        attachmentId: AttachmentId('att-noop-same'),
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 1280,
        height: 720,
        name: input.name,
      }),
      encodePreviewJpeg: async (data: Uint8Array) => data,
    })

    const winInfo = { id: 500, processName: 'chrome.exe', title: '2048 - Google Chrome', windowId: '5114408', isForeground: true }
    const backend = {
      listWindows: async () => [winInfo],
      inspectScreen: async (req: ScreenInspectionRequest) => ({
        target: req.target ?? 'screen',
        windows: [winInfo],
        activeWindow: winInfo,
        screenshotPng: TINY_PNG,
        screenshotWidth: 1280,
        screenshotHeight: 720,
        captureGeometry: {
          captureLeft: -2560,
          captureTop: 0,
          cropWidth: 2560,
          cropHeight: 1600,
          outputWidth: 1280,
          outputHeight: 720,
          capturedAt: new Date().toISOString(),
          pid: 500,
          hwnd: 5114408,
        },
        ...(req.includeUiTree ? {
          uiTree: {
            windowTitle: winInfo.title,
            processName: winInfo.processName,
            pid: 500,
            windowId: '5114408',
            coordinateSpace: 'screen' as const,
            truncated: false,
            visitedCount: 0,
            elapsedMs: 1,
            elements: [],
          },
        } : {}),
      }),
      performAction: async (action: { kind: string }) => ({ performed: action.kind, deliveryMode: 'foreground' as const }),
      performExtendedAction: Object.assign(
        async (action: { kind: string }) => ({ performed: action.kind, deliveryMode: 'foreground' as const }),
        { verifiedPointer: true as const },
      ),
    }

    const consent = new ObservationConsentManager(ctx, { canSkydiveAutoAuthorize: () => true })
    onTestFinished(() => { consent.dispose() })
    const states = new ObservationStateRegistry(ctx)
    onTestFinished(async () => { await states.dispose() })
    const redirector = new InFlightControlRedirector()
    const controller = new ObservationController(ctx, consent, states, () => backend, undefined, undefined, redirector)
    const lineStream = new SkydiveLineStream(consent, redirector, controller, () => true)
    onTestFinished(() => { lineStream.dispose() })
    const refreshSpy = vi.fn()
    installSkydivePolicy(ctx, () => true, refreshSpy, undefined, undefined, lineStream)

    let turnError: unknown
    let outerStep = 0
    const hook: { run?: (step: number) => Promise<boolean> } = {}
    ctx.llm.registerAdapter(['deepseek-official'], new (class extends LlmAdapter {
      override resolveModel(provider: string, model: string) {
        return Promise.resolve(resolveSkydiveTestModel(provider, model))
      }
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        if (options.system?.includes('completed')) {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: 'press ArrowLeft\n' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'press ArrowLeft\n' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        outerStep += 1
        let triggerNextStep = false
        try { triggerNextStep = (await hook.run?.(outerStep)) === true } catch (err: unknown) { turnError = err }
        if (triggerNextStep) {
          const call = { id: ToolCallId('step-1-win'), name: 'avenlo_observe_windows', arguments: '{}' }
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', ...call } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    })())

    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('skydive-noop-and-splice'), {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
    })
    await states.attach(agent.session.id)
    const lifetime = new AbortController()
    onTestFinished(() => { lifetime.abort() })
    for (const def of buildObservationToolDefinitions(agent, controller, lifetime.signal, lineStream)) {
      const disposeTool = agent.ctx.tools.register(def)
      onTestFinished(disposeTool)
    }

    const firstMsg = createUserMessage({
      source: { kind: 'avenlo-voice', skydive: true },
      content: [{ type: 'text', text: '玩2048' }],
    })
    const steeredMsg = createUserMessage({
      source: { kind: 'avenlo-voice', skydive: true },
      content: [{ type: 'text', text: '往上玩2048' }],
    })
    activeVoiceMsgId = firstMsg.id

    let seq = 0
    let step2Verified = false
    hook.run = async (step) => {
      if (step === 1) {
        // Pressing ArrowLeft with identical screenshot returns stopReason: 'no_change' and stays drained (NOT blocked!).
        const res = await ctx.tools.execute({
          name: 'avenlo_observe_act',
          callId: ToolCallId(`noop-${++seq}`),
          arguments: { action: 'stream', target: 'screen' },
          agent,
          signal: new AbortController().signal,
        })
        expect(res.isError, JSON.stringify(res)).toBe(false)
        const receipt = JSON.parse((res.value as { result: string }).result) as Record<string, unknown>
        expect(receipt.stopReason, JSON.stringify(receipt)).toBe('no_change')
        expect(lineStream.active(agent)).toBe(true)
        lineStream.endStep(agent)
        expect(lineStream.allowsDirect(agent)).toBe(true)

        // Speaking mid-turn retires firstMsg and steers steeredMsg -> real agent/inbox/spliced re-claims lineStream!
        activeVoiceMsgId = steeredMsg.id
        expect(lineStream.active(agent)).toBe(false)
        agent.steer(steeredMsg)
        return true
      }
      // Step 2: real agent/inbox/spliced has fired -> SkydiveLineStream is re-claimed and tools stay live!
      expect(lineStream.active(agent)).toBe(true)
      expect(lineStream.available(agent)).toBe(true)
      expect(refreshSpy).toHaveBeenCalledWith(agent)
      step2Verified = true
      return false
    }

    agent.followup(firstMsg)
    await agent.whenIdle()
    if (turnError !== undefined) throw turnError
    expect(step2Verified).toBe(true)
  })

  it('caps imageCapable observe OCR at 40ms, pre-scans UIA security in background, and attaches initial Skydive screenshot for Round-1 clicks', async () => {
    await withIsolatedHome()
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    const savedImages: Array<{ name?: string; mediaType: string }> = []
    let savedSeq = 0
    ctx.provide('attachments', {
      imageLimits: { maxImageBytes: 5_000_000, maxMessageImageBytes: 10_000_000, maxImagesPerMessage: 4, mediaTypes: ['image/png', 'image/jpeg'] },
      saveImage: async (input: { data: Uint8Array; mediaType: 'image/jpeg' | 'image/png'; name?: string }) => {
        savedImages.push({ ...(input.name ? { name: input.name } : {}), mediaType: input.mediaType })
        return {
          attachmentId: AttachmentId(`att-skydive-init-${++savedSeq}`),
          mediaType: input.mediaType,
          bytes: input.data.byteLength,
          width: 1280,
          height: 720,
          ...(input.name ? { name: input.name } : {}),
        }
      },
      encodePreviewJpeg: async (png: Uint8Array) => png,
    } as never)

    const win = { id: 505, processName: 'msedge.exe', title: 'Settings', windowId: '5050', isForeground: true }
    let uiScanCount = 0
    let bgUiScanGate: ReturnType<typeof Promise.withResolvers<undefined>> | undefined
    const dispatchedClicks: Array<{ x?: number | undefined; y?: number | undefined; coordinateSpace?: string | undefined }> = []
    const performExtendedAction = Object.assign(
      vi.fn(async (action: { kind: string; x?: number; y?: number; coordinateSpace?: string }) => {
        dispatchedClicks.push({ x: action.x, y: action.y, coordinateSpace: action.coordinateSpace })
        return { performed: action.kind, deliveryMode: 'foreground', fastMouse: true, observedCursorX: action.x ?? 0, observedCursorY: action.y ?? 0 }
      }),
      { verifiedPointer: true as const },
    )
    const TINY_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    ctx.provide('avenloObservationBackend', {
      listWindows: async () => [win],
      inspectScreen: async (req: ScreenInspectionRequest) => {
        if (req.includeUiTree === true) {
          uiScanCount += 1
          if (bgUiScanGate) await bgUiScanGate.promise
          return {
            target: req.target ?? 'screen',
            windows: [win],
            activeWindow: win,
            captureGeometry: {
              outputWidth: 1280, outputHeight: 720, captureLeft: 0, captureTop: 0,
              cropWidth: 1920, cropHeight: 1080, pid: win.id, hwnd: 5050, capturedAt: new Date().toISOString(),
            },
            uiTree: {
              windowTitle: win.title, processName: win.processName, pid: win.id, windowId: win.windowId,
              coordinateSpace: 'screen' as const, truncated: false, visitedCount: 1, elapsedMs: 3,
              elements: [{ id: 'e1', role: 'Button', name: 'Open', bounds: { x: 100, y: 100, w: 80, h: 32 }, enabled: true }],
            },
          }
        }
        return {
          target: req.target ?? 'screen',
          windows: [win],
          activeWindow: win,
          screenshotPng: TINY_PNG,
          screenshotWidth: 1280,
          screenshotHeight: 720,
          captureGeometry: {
            outputWidth: 1280, outputHeight: 720, captureLeft: 0, captureTop: 0,
            cropWidth: 1920, cropHeight: 1080, pid: win.id, hwnd: 5050, capturedAt: new Date().toISOString(),
          },
        }
      },
      performAction: async (action: { kind: string }) => ({ performed: action.kind }),
      performExtendedAction,
    } as never)

    bindVoiceHandoff(ctx)
    await ctx.plugin(observation, { enableControl: true })

    // Register a slow 2000ms OCR provider to verify 40ms cap never blocks imageCapable observe or initial frame!
    let resolveSlowOcr = Promise.withResolvers<undefined>()
    ctx.get('avenloObservationExtensions')!.registerOcrProvider({
      id: 'slow-ocr-40ms-check',
      recognizePng: async () => {
        await resolveSlowOcr.promise
        return {
          ok: true,
          engine: 'windows_media_ocr',
          elapsedMs: 1200,
          fullText: 'Open',
          lines: [{ id: 'l1', text: 'Open', bounds: { x: 100, y: 100, w: 60, h: 24 }, center: { x: 130, y: 112 }, engine: 'windows_media_ocr' }],
        }
      },
    })

    let turnError: unknown
    const turnHook: { run?: () => Promise<void> } = {}
    ctx.llm.registerAdapter(['mock'], new (class extends LlmAdapter {
      override async resolveModel(provider: string, model: string) {
        return { provider, id: model, name: model, context: { contextWindow: 8192 }, inputModalities: ['text', 'image'] as const }
      }
      override async *stream(): AsyncIterable<StreamChunk> {
        try { await turnHook.run?.() } catch (err: unknown) { turnError = err }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'initial-frame-done' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    })())

    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('skydive-round1-initial-frame'), { provider: 'mock', model: 'mock' })
    const pulse = ctx.get('avenloDesktopPulse')!

    // 1. captureSkydiveInitialFrame returns quickly despite hung OCR, seeds geometry, and pre-scans UIA in background!
    const t0 = performance.now()
    const initial = await pulse.captureSkydiveInitialFrame?.(agent.session.id)
    expect(performance.now() - t0).toBeLessThan(350)
    expect(initial).toMatchObject({
      target: 'screen',
      width: 1280,
      height: 720,
      activeWindow: { processName: 'msedge.exe', title: 'Settings' },
    })
    expect(savedImages.some(img => img.name === 'avenlo-skydive-initial.png')).toBe(true)
    await vi.waitFor(() => { expect(uiScanCount).toBe(1) })

    // 2. On Round 1, model acts directly with coordinate_space="image" WITHOUT calling avenlo_observe_screen,
    //    AND hits warm background UIA coverage (uiScanCount stays 1 -> 0 extra pre-action scans)!
    let seq = 0
    turnHook.run = async () => {
      const clickRes = await ctx.tools.execute({
        name: 'avenlo_observe_act',
        callId: ToolCallId(`r1-click-${++seq}`),
        arguments: { action: 'click', target: 'screen', x: 640, y: 360, coordinate_space: 'image', return_screenshot: 'none' },
        agent,
        signal: new AbortController().signal,
      })
      expect(clickRes.isError, JSON.stringify(clickRes)).toBe(false)
      expect(uiScanCount).toBe(1)
      expect(dispatchedClicks[0]).toMatchObject({ x: 960, y: 540 })

      // 3. Explicit avenlo_observe_screen(include_ui_tree=false) ALSO caps slow OCR at 40ms!
      resolveSlowOcr = Promise.withResolvers<undefined>()
      const obsStart = performance.now()
      const obsRes = await ctx.tools.execute({
        name: 'avenlo_observe_screen',
        callId: ToolCallId(`r1-obs-${++seq}`),
        arguments: { target: 'screen', include_screenshot: true, include_ui_tree: false },
        agent,
        signal: new AbortController().signal,
      })
      expect(obsRes.isError).toBe(false)
      expect(performance.now() - obsStart).toBeLessThan(350)
      resolveSlowOcr.resolve(undefined)
    }
    agent.followup(createUserMessage({
      source: { kind: 'avenlo-voice', skydive: true },
      content: [
        { type: 'text', text: '点击设置' },
        { type: 'image', attachment: initial!.attachment as never },
      ],
    }))
    await agent.whenIdle()
    if (turnError !== undefined) throw turnError

    // 4. Deduplication test: in-flight background UIA scan is awaited directly by runPreActionSecurityChecks (never duplicated!).
    const dedupCapture = new ObservationCaptureStore()
    const dedupGuard = new ObservationGuardStore()
    const dedupStates = new ObservationStateRegistry(ctx)
    onTestFinished(async () => { await dedupStates.dispose() })
    const dedupSid = SessionId('uia-bg-dedup')
    dedupCapture.mergeLastWindows(dedupSid, [win], win)
    bgUiScanGate = Promise.withResolvers<undefined>()
    const beforeDedupCount = uiScanCount
    const backend = ctx.get('avenloObservationBackend')!
    scheduleBackgroundSecurityUiScan({
      backend, captureStore: dedupCapture, guardStore: dedupGuard, states: dedupStates,
      sessionId: dedupSid, targetLabel: 'screen', signal: new AbortController().signal,
    })
    await vi.waitFor(() => { expect(uiScanCount).toBe(beforeDedupCount + 1) })
    const checkPromise = runPreActionSecurityChecks({
      backend, captureStore: dedupCapture, guardStore: dedupGuard, states: dedupStates,
      sessionId: dedupSid, targetLabel: 'screen',
      preliminary: { kind: 'click', target: 'screen', x: 50, y: 50, button: 'left' },
      skydive: true, signal: new AbortController().signal,
    })
    bgUiScanGate.resolve(undefined)
    bgUiScanGate = undefined
    await checkPromise
    expect(uiScanCount).toBe(beforeDedupCount + 1)
  })
})
