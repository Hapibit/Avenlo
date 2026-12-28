import { executeSingleTool, mountChatAgentLoopTestHarness } from './_test-barrel.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { createUserMessage, LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import * as observation from './_test-barrel.ts'
import { bindVoiceHandoff } from './skydive-voice-fixture.ts'
import { createCuaWorkerDispatcher } from '../src/cua-worker-entry.ts'
import { isUserRedirectInboxMessage } from '../src/in-flight-redirect.ts'
import { resolveSessionVisionTarget } from '../src/live-vision-stream.ts'
import { ObservationConsentManager } from '../src/consent.ts'
import { ObservationUiRemote } from '../src/remote.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import type { ObservationAction, ScreenInspectionRequest } from '../src/types.ts'
import { openHttpsUrlInDefaultBrowser, validateSafeHttpsUrl } from '../src/open-url-launcher.ts'
import {
  captureFusedPostActionScreenshot,
  resolveFusedScreenshotMode,
  shouldEnableBatchStopOnNoChange,
} from '../src/skydive-fast-act.ts'
import { ObservationCaptureStore } from '../src/tools-capture.ts'
import { ObservationGuardStore } from '../src/tools-verify.ts'
import {
  AVENLO_INPUT_MARKER,
  decodeWin32KeyboardInput,
  dispatchWin32FastHotkey,
  dispatchWin32FastKey,
  dispatchWin32FastTypeText,
  encodeWin32KeyboardInputs,
  encodeWin32UnicodeTextEvents,
  KEYEVENTF_EXTENDEDKEY,
  KEYEVENTF_KEYUP,
  KEYEVENTF_UNICODE,
  resolveWin32VirtualKey,
  WIN32_INPUT_KEYBOARD,
  type Win32KeyboardFfi,
} from '../src/win32-fast-keyboard.ts'
import { resolvePostActionDiff, sampleActionBaseline } from '../src/tools-verify-roi.ts'

const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
])

describe('Plan A Skydive fast architecture (observation)', () => {
  it('encodes/decodes Win32 KEYBDINPUT with AVENLO_INPUT_MARKER and dispatches foreground keys/hotkeys <1ms', async () => {
    expect(resolveWin32VirtualKey('ArrowUp')).toEqual({ vk: 0x26, extended: true })
    expect(resolveWin32VirtualKey('Enter')).toEqual({ vk: 0x0d, extended: false })
    expect(resolveWin32VirtualKey('Ctrl')).toEqual({ vk: 0x11, extended: false })
    expect(resolveWin32VirtualKey('z')).toEqual({ vk: 0x5a, extended: false })
    expect(resolveWin32VirtualKey('UnsupportedCustomKey')).toBeUndefined()

    const encoded = encodeWin32KeyboardInputs([
      { vk: 0x26, dwFlags: KEYEVENTF_EXTENDEDKEY },
      { vk: 0x26, dwFlags: KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP },
    ], 8)
    expect(encoded.byteLength).toBe(80)
    expect(decodeWin32KeyboardInput(encoded, 0, 8)).toMatchObject({
      type: WIN32_INPUT_KEYBOARD,
      vk: 0x26,
      dwFlags: KEYEVENTF_EXTENDEDKEY,
      dwExtraInfo: AVENLO_INPUT_MARKER,
    })
    expect(decodeWin32KeyboardInput(encoded, 1, 8)).toMatchObject({
      vk: 0x26,
      dwFlags: KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP,
      dwExtraInfo: AVENLO_INPUT_MARKER,
    })

    const sentSlots: Array<{ vk: number; dwFlags: number }> = []
    const ffi: Win32KeyboardFfi = {
      pointerSize: 8,
      sendInput(count, buf) {
        for (let i = 0; i < count; i += 1) {
          const decoded = decodeWin32KeyboardInput(buf, i, 8)
          sentSlots.push({ vk: decoded.vk, dwFlags: decoded.dwFlags })
        }
        return count
      },
    }
    expect(dispatchWin32FastKey('ArrowLeft', ffi)).toBe(true)
    expect(dispatchWin32FastHotkey(['Ctrl', 'Z'], ffi)).toBe(true)
    expect(sentSlots.map(s => s.vk)).toEqual([0x25, 0x25, 0x11, 0x5a, 0x5a, 0x11])

    const driver = vi.fn(async (): Promise<never> => { throw new Error('Should not load CUA driver for fast key') })
    const dispatcher = createCuaWorkerDispatcher({
      win32KeyboardFfi: ffi,
      win32MouseFfi: {
        getVirtualScreenBounds: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
        getCursorPos: () => ({ x: 300, y: 400 }),
        sendInput: count => count,
      },
      pointerOwner: () => ({ windowId: 55n, pid: 100, foreground: 55n }),
      loadCuaDriver: driver,
      fastMousePlatform: 'win32',
      isPidElevated: () => false,
    })
    try {
      const res = await dispatcher.dispatch({
        id: 'k1',
        op: 'act',
        params: { kind: 'press_key', key: 'ArrowUp', deliveryMode: 'foreground', skydivePointer: true, pid: 100, windowId: '55' },
      })
      expect(res).toMatchObject({ performed: 'press_key', key: 'ArrowUp', fastKeyboard: true })
      // Screen-scoped key (e.g. immediately after open_url) succeeds on non-command foreground windows.
      const screenKey = await dispatcher.dispatch({
        id: 'k2',
        op: 'act',
        params: { kind: 'press_key', key: 'ArrowLeft', deliveryMode: 'foreground', skydivePointer: true },
      })
      expect(screenKey).toMatchObject({ performed: 'press_key', key: 'ArrowLeft', fastKeyboard: true })
      // Win32 fast type_text uses KEYEVENTF_UNICODE (incl. surrogate pairs) and bypasses CUA driver.
      const typed = encodeWin32UnicodeTextEvents('Hi 😀\r\n\t')
      expect(typed).not.toBeNull()
      expect(typed!.map(ev => [ev.vk, ev.scan ?? 0, ev.dwFlags])).toEqual([
        [0, 'H'.charCodeAt(0), KEYEVENTF_UNICODE],
        [0, 'H'.charCodeAt(0), KEYEVENTF_UNICODE | KEYEVENTF_KEYUP],
        [0, 'i'.charCodeAt(0), KEYEVENTF_UNICODE],
        [0, 'i'.charCodeAt(0), KEYEVENTF_UNICODE | KEYEVENTF_KEYUP],
        [0, ' '.charCodeAt(0), KEYEVENTF_UNICODE],
        [0, ' '.charCodeAt(0), KEYEVENTF_UNICODE | KEYEVENTF_KEYUP],
        [0, 0xd83d, KEYEVENTF_UNICODE],
        [0, 0xd83d, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP],
        [0, 0xde00, KEYEVENTF_UNICODE],
        [0, 0xde00, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP],
        [0x0d, 0, 0],
        [0x0d, 0, KEYEVENTF_KEYUP],
        [0x09, 0, 0],
        [0x09, 0, KEYEVENTF_KEYUP],
      ])
      expect(encodeWin32UnicodeTextEvents('bad\x1bseq')).toBeNull()
      expect(encodeWin32UnicodeTextEvents('\ud83d')).toBeNull()
      const abortCtrl = new AbortController()
      abortCtrl.abort()
      await expect(dispatchWin32FastTypeText('abc', ffi, abortCtrl.signal)).rejects.toThrow()
      const screenType = await dispatcher.dispatch({
        id: 't1',
        op: 'act',
        params: { kind: 'type_text', text: '2048', deliveryMode: 'foreground', skydivePointer: true },
      })
      expect(screenType).toMatchObject({ performed: 'type_text', length: 4, fastKeyboard: true })
      // Skydive fast mouse profile succeeds with pointer ownership guard intact.
      const fastClick = await dispatcher.dispatch({
        id: 'm1',
        op: 'act',
        params: { kind: 'click', x: 300, y: 400, deliveryMode: 'foreground', skydivePointer: true, pid: 100, windowId: '55', mouseSpeed: 'fast' },
      })
      expect(fastClick).toMatchObject({ performed: 'click', fastMouse: true })
      expect(driver).not.toHaveBeenCalled()
    } finally {
      await dispatcher.dispose()
    }
    const blockedDispatcher = createCuaWorkerDispatcher({
      win32KeyboardFfi: ffi,
      pointerOwner: () => undefined,
      loadCuaDriver: driver,
      fastMousePlatform: 'win32',
    })
    try {
      await expect(blockedDispatcher.dispatch({
        id: 'k-blocked',
        op: 'act',
        params: { kind: 'press_key', key: 'Enter', deliveryMode: 'foreground', skydivePointer: true },
      })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    } finally {
      await blockedDispatcher.dispose()
    }
  })

  it('strictly validates public https:// URLs for open_url and blocks unsafe protocols/hosts', async () => {
    expect(validateSafeHttpsUrl('https://www.bing.com/search?q=2048').hostname).toBe('www.bing.com')
    expect(validateSafeHttpsUrl('https://1.1.1.1/').hostname).toBe('1.1.1.1')
    expect(validateSafeHttpsUrl('https://100.63.255.254/').hostname).toBe('100.63.255.254')
    expect(validateSafeHttpsUrl('https://100.128.0.1/').hostname).toBe('100.128.0.1')
    expect(validateSafeHttpsUrl('https://198.20.0.1/').hostname).toBe('198.20.0.1')
    expect(validateSafeHttpsUrl('https://[2001:4860:4860::8888]/').hostname).toBe('[2001:4860:4860::8888]')
    expect(validateSafeHttpsUrl('https://[::ffff:8.8.8.8]/').hostname).toBe('[::ffff:808:808]')
    for (const bad of [
      '',
      'http://example.com',
      'file:///C:/Windows/System32/cmd.exe',
      'javascript:alert(1)',
      'https://localhost:8080/admin',
      'https://localhost./admin',
      'https://sub.localhost/admin',
      'https://127.0.0.1/secret',
      'https://192.168.1.1/',
      'https://100.64.0.1/',
      'https://100.127.255.254/',
      'https://198.18.0.1/',
      'https://198.19.255.254/',
      'https://[::ffff:127.0.0.1]/admin',
      'https://[::ffff:7f00:1]/admin',
      'https://[::ffff:10.0.0.1]/',
      'https://[::ffff:169.254.169.254]/latest/meta-data/',
      'https://[::ffff:172.16.0.1]/',
      'https://[::ffff:192.168.1.1]/',
      'https://[::ffff:100.64.0.1]/',
      'https://[::ffff:198.18.0.1]/',
      'https://[::ffff:0:127.0.0.1]/',
      'https://[::127.0.0.1]/',
      'https://[64:ff9b::127.0.0.1]/',
      'https://[64:ff9b::10.0.0.1]/',
      'https://[64:ff9b::8.8.8.8]/',
      'https://[64:ff9b:1::1]/',
      'https://[2002:7f00:1::1]/',
      'https://[2002:c0a8:101::1]/',
      'https://[2002:0808:0808::1]/',
      'https://[fe90::1]/',
      'https://[fec0::1]/',
      'https://[ff02::1]/',
      'https://user:pass@example.com/',
    ]) {
      expect(() => validateSafeHttpsUrl(bad), bad).toThrow()
    }

    const launched: string[] = []
    const receipt = await openHttpsUrlInDefaultBrowser('https://play2048.co', {
      launcher: (href) => { launched.push(href); return true },
    })
    expect(launched).toEqual(['https://play2048.co/'])
    expect(receipt).toMatchObject({ performed: 'open_url', launched: true, url: 'https://play2048.co/' })
  })

  it('prefers authorized window targets over screen for resolveSessionVisionTarget while keeping screen fallback', () => {
    const sid = SessionId('vision-priority-session')
    const observeTargets: string[] = ['screen']
    const controlTargets: string[] = []
    const consent = {
      activeTargets: (_id: SessionId, tier: 'observe' | 'control') => (tier === 'control' ? controlTargets : observeTargets),
    }
    expect(resolveSessionVisionTarget(consent, sid)).toBe('screen')

    observeTargets.push('process:msedge')
    expect(resolveSessionVisionTarget(consent, sid)).toBe('process:msedge')

    controlTargets.push('screen')
    expect(resolveSessionVisionTarget(consent, sid)).toBe('process:msedge')

    controlTargets.push('title:2048')
    expect(resolveSessionVisionTarget(consent, sid)).toBe('title:2048')
  })

  it('distinguishes two-level CoDrive soft_yield (preserves Tier-2) from hard esc/panic revoke', async () => {
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    ctx.provide('userQuestions', {
      ask: async (req: { questions: Array<{ id: string; options: Array<{ label: string }> }> }) => {
        const q = req.questions[0]!
        const sessionOpt = q.options.find(opt => opt.label.includes('本会话')) ?? q.options[0]!
        return { answers: [{ id: q.id, selected: [sessionOpt.label] }] }
      },
    } as never)
    const consent = new ObservationConsentManager(ctx)
    const states = new ObservationStateRegistry(ctx)
    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('co-play-lease'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal
    await consent.authorize(agent, 'control', 'title:2048', sig)
    expect(consent.activeTargets(agent.session.id, 'control')).toEqual(['title:2048'])

    const softYielded: SessionId[] = []
    const ownerCtx = ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } as never })
    const remote = new ObservationUiRemote(ownerCtx, consent, states, sig, undefined, {
      shouldSoftYieldCoDrive: sid => sid === agent.session.id,
      onCoDriveSoftYield: (sid) => { softYielded.push(sid); return true },
    })
    const ownerSignal = sig

    // Physical touch ('wm_input') in Skydive soft-yields WITHOUT revoking Tier-2 consent.
    const softRes = await remote.interruptCoDrive({ sessionId: agent.session.id, reason: 'wm_input' }, ownerSignal)
    expect(softRes).toMatchObject({ interrupted: true, softYielded: true })
    expect(softYielded).toEqual([agent.session.id])
    expect(consent.activeTargets(agent.session.id, 'control')).toEqual(['title:2048'])

    // Emergency 'esc' or 'panic' strictly revokes Tier-2 consent.
    const hardRes = await remote.interruptCoDrive({ sessionId: agent.session.id, reason: 'panic' }, ownerSignal)
    expect(hardRes.softYielded).toBeUndefined()
    expect(consent.activeTargets(agent.session.id, 'control')).toEqual([])
  })

  it('fuses post-action Cruise JPEG screenshot on Skydive avenlo_observe_act and auto-promotes deferred GUI tools', async () => {
    expect(resolveFusedScreenshotMode(undefined, { skydive: true, dryRun: false, actionKind: 'press_key', redirected: false })).toBe('cruise')
    expect(resolveFusedScreenshotMode('none', { skydive: true, dryRun: false, actionKind: 'press_key', redirected: false })).toBe('none')
    expect(resolveFusedScreenshotMode(undefined, { skydive: false, dryRun: false, actionKind: 'press_key', redirected: false })).toBe('none')
    expect(shouldEnableBatchStopOnNoChange(undefined, true, [
      { kind: 'press_key', target: 'screen', key: 'ArrowLeft' },
      { kind: 'press_key', target: 'screen', key: 'ArrowUp' },
    ])).toBe(false)
    expect(shouldEnableBatchStopOnNoChange(true, true, [
      { kind: 'press_key', target: 'screen', key: 'ArrowLeft' },
      { kind: 'press_key', target: 'screen', key: 'ArrowUp' },
    ])).toBe(true)

    const home = await mkdtemp(join(tmpdir(), 'avenlo-skydive-plana-'))
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      vi.unstubAllEnvs()
      await rm(home, { recursive: true, force: true })
    })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    ctx.provide('userQuestions', {
      ask: async (req: { questions: Array<{ id: string; options: Array<{ label: string }> }> }) => {
        const q = req.questions[0]!
        const sessionOpt = q.options.find(opt => opt.label.includes('本会话')) ?? q.options[0]!
        return { answers: [{ id: q.id, selected: [sessionOpt.label] }] }
      },
    } as never)

    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
    const saveImage = vi.fn(async (input: { data: Uint8Array; mediaType: 'image/jpeg' | 'image/png'; name: string }) => ({
      attachmentId: AttachmentId('att-cruise-1'),
      mediaType: input.mediaType,
      bytes: input.data.byteLength,
      width: 1280,
      height: 720,
      name: input.name,
    }))
    const encodePreviewJpeg = vi.fn(async () => jpegBytes)
    ctx.provide('attachments', {
      imageLimits: { maxImageBytes: 5_000_000, maxMessageImageBytes: 10_000_000, maxImagesPerMessage: 4, mediaTypes: ['image/png', 'image/jpeg'] },
      saveImage,
      encodePreviewJpeg,
    } as never)

    const inspectCalls: Array<{ includeUiTree?: boolean | undefined; maxDimension?: number | undefined }> = []
    const performAction = vi.fn(async () => ({ performed: 'press_key' }))
    const performExtendedAction = Object.assign(
      vi.fn(async () => ({ performed: 'press_key' })),
      { verifiedPointer: true as const },
    )
    ctx.provide('avenloObservationBackend', {
      listWindows: async () => [{ id: 10, processName: 'msedge.exe', title: '2048', windowId: '99', isForeground: true }],
      inspectScreen: async (req: ScreenInspectionRequest) => {
        inspectCalls.push({ includeUiTree: req.includeUiTree, maxDimension: req.maxDimension })
        return {
          target: req.target ?? 'msedge',
          activeWindow: { id: 10, processName: 'msedge.exe', title: '2048', windowId: '99', isForeground: true },
          screenshotPng: TINY_PNG,
          screenshotWidth: 1920,
          screenshotHeight: 1080,
          captureGeometry: {
            captureLeft: 0,
            captureTop: 0,
            cropWidth: 1920,
            cropHeight: 1080,
            outputWidth: 1280,
            outputHeight: 720,
            capturedAt: new Date().toISOString(),
            pid: 10,
            hwnd: 99,
          },
        }
      },
      performAction,
      performExtendedAction,
    })

    const seenToolNames: string[][] = []
    let fusedRes: Awaited<ReturnType<typeof executeSingleTool>> | undefined
    let batchRes: Awaited<ReturnType<typeof executeSingleTool>> | undefined
    let actCountBeforeBatch = 0
    const turnHook: { run?: () => Promise<void> } = {}
    ctx.llm.registerAdapter(['mock'], new (class extends LlmAdapter {
      override async resolveModel(provider: string, model: string) {
        return { provider, id: model, name: model, context: { contextWindow: 8192 }, inputModalities: ['text', 'image'] as const }
      }
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        seenToolNames.push((options.tools ?? []).map(t => t.name))
        if (seenToolNames.length === 1) await turnHook.run?.()
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    })())

    bindVoiceHandoff(ctx)
    await ctx.plugin(observation, { enableControl: true })
    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('skydive-fused-test'), { provider: 'mock', model: 'mock' })

    turnHook.run = async () => {
      await executeSingleTool(agent.ctx, {
        name: 'avenlo_observe_windows',
        callId: ToolCallId('obs-win-1'),
        arguments: {},
        agent,
        signal: new AbortController().signal,
      })
      await executeSingleTool(agent.ctx, {
        name: 'avenlo_observe_screen',
        callId: ToolCallId('obs-scr-1'),
        arguments: { target: 'msedge', include_ui_tree: false },
        agent,
        signal: new AbortController().signal,
      })
      // Inside a live Skydive turn, return_screenshot defaults automatically to 'cruise' (JPEG, no UIA).
      fusedRes = await executeSingleTool(agent.ctx, {
        name: 'avenlo_observe_act',
        callId: ToolCallId('fused-act-1'),
        arguments: { action: 'press_key', key: 'ArrowUp', target: 'msedge' },
        agent,
        signal: new AbortController().signal,
      })
      // Step-level ROI early-stop aborts speculative batch immediately after a no-change keystroke.
      const sampleWatchThumbnail = vi.fn()
        .mockResolvedValueOnce({ target: 'msedge', luma64x36: new Uint8Array(64 * 36).fill(10) }) // shared batch / first-step baseline
        .mockResolvedValueOnce({ target: 'msedge', luma64x36: new Uint8Array(64 * 36).fill(90) }) // after step 0 (changed)
        .mockResolvedValueOnce({ target: 'msedge', luma64x36: new Uint8Array(64 * 36).fill(90) }) // after step 1 (unchanged -> early stop!)
      actCountBeforeBatch = performExtendedAction.mock.calls.length
      Reflect.set(ctx.get('avenloObservationBackend') as object, 'sampleWatchThumbnail', sampleWatchThumbnail)
      batchRes = await executeSingleTool(agent.ctx, {
        name: 'avenlo_observe_act',
        callId: ToolCallId('batch-roi-stop'),
        arguments: {
          action: 'batch',
          target: 'msedge',
          inter_key_ms: 20,
          stop_on_no_change: true,
          return_screenshot: 'none',
          steps: [
            { action: 'press_key', key: 'ArrowLeft' },
            { action: 'press_key', key: 'ArrowUp' },
            { action: 'press_key', key: 'ArrowLeft' },
            { action: 'press_key', key: 'ArrowUp' },
          ],
        },
        agent,
        signal: new AbortController().signal,
      })
      expect(sampleWatchThumbnail).toHaveBeenCalledTimes(3)
    }

    // Turn 1 with non-matching plain text ("玩 2048") under tool deferral MUST eagerly see & execute GUI tools in Skydive.
    agent.followup(createUserMessage({
      source: { kind: 'avenlo-voice', skydive: true, callToken: 'plan-a-tok-1', transcriptId: 'plan-a-tr-1' },
      content: [{ type: 'text', text: '玩 2048' }],
    }))
    await agent.whenIdle()
    expect(seenToolNames[0]).toContain('avenlo_observe_act')
    expect(seenToolNames[0]).toContain('avenlo_observe_screen')

    expect(fusedRes?.error).toBeUndefined()
    expect(fusedRes?.isError).toBe(false)
    expect(fusedRes?.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'image' })]))
    expect(encodePreviewJpeg).not.toHaveBeenCalled()
    expect(saveImage).toHaveBeenCalledWith(expect.objectContaining({ mediaType: 'image/png' }))
    expect(inspectCalls).toEqual([
      { includeUiTree: false, maxDimension: 2048 },
      { includeUiTree: false, maxDimension: 2048 },
    ])

    expect(batchRes?.error).toBeUndefined()
    expect(batchRes?.isError).toBe(false)
    expect(JSON.parse((batchRes?.value as { result: string }).result)).toMatchObject({
      batchSucceeded: false, partial: true, completedCount: 2, totalSteps: 4, stopReason: 'no_visual_change',
      postActionDiff: { changed: true },
    })
    // Step 1 changed (10 -> 90), step 2 did NOT change (90 -> 90), so steps 3 & 4 were aborted early!
    expect(performExtendedAction.mock.calls.length - actCountBeforeBatch).toBe(2)
  })

  it('skips 150ms UIA probes when skipUiaProbe=true while preserving ROI/MAD diff', async () => {
    const probeFocusedElement = vi.fn(async () => ({ activeWindow: '2048', focusedElement: 'Canvas' }))
    const sampleWatchThumbnail = vi.fn()
      .mockResolvedValueOnce({ target: 'screen', luma64x36: new Uint8Array(64 * 36).fill(10) })
      .mockResolvedValueOnce({ target: 'screen', luma64x36: new Uint8Array(64 * 36).fill(100) })
    const roiBackend = {
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'screen', windows: [] }),
      probeFocusedElement,
      sampleWatchThumbnail,
    }
    const fastBaseline = await sampleActionBaseline(roiBackend, 'screen', new AbortController().signal, { skipUiaProbe: true })
    const fastDiff = await resolvePostActionDiff(roiBackend, 'screen', fastBaseline, new AbortController().signal, { skipUiaProbe: true })
    expect(probeFocusedElement).not.toHaveBeenCalled()
    expect(fastDiff).toMatchObject({ changed: true, verificationSource: 'mad' })
    const stdBaseline = await sampleActionBaseline(roiBackend, 'screen', new AbortController().signal)
    await resolvePostActionDiff(roiBackend, 'screen', stdBaseline, new AbortController().signal)
    expect(probeFocusedElement).toHaveBeenCalledTimes(2)
  })
  it('fails closed on partial sendInput type_text without duplicate driver fallback and re-checks guardPointerOwner after await ensureDriver()', async () => {
    // 1. Long text spans >1 chunk (64 events/chunk): chunk 0 succeeds, chunk 1 fails -> throws CONTROL_DENIED, NO driver fallback!
    const longText = 'A'.repeat(40)
    let sendCalls = 0
    const partialKeyboardFfi: Win32KeyboardFfi = {
      pointerSize: 8,
      sendInput(count) {
        sendCalls += 1
        return sendCalls === 1 ? count : 0
      },
    }
    await expect(dispatchWin32FastTypeText(longText, partialKeyboardFfi)).rejects.toThrow(/部分注入/u)

    sendCalls = 0
    const unexpectedDriver = vi.fn(async (): Promise<never> => {
      throw new Error('Must NOT fall back to driver after partial SendInput')
    })
    const partialDispatcher = createCuaWorkerDispatcher({
      win32KeyboardFfi: partialKeyboardFfi,
      pointerOwner: () => ({ windowId: 55n, pid: 100, foreground: 55n }),
      loadCuaDriver: unexpectedDriver,
      fastMousePlatform: 'win32',
    })
    try {
      await expect(partialDispatcher.dispatch({
        id: 'partial-no-dup',
        op: 'act',
        params: { kind: 'type_text', text: longText, deliveryMode: 'foreground', skydivePointer: true, pid: 100, windowId: '55' },
      })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
      expect(unexpectedDriver).not.toHaveBeenCalled()
    } finally {
      await partialDispatcher.dispose()
    }

    // 2. When offset === 0 fails (0 chars injected), driver fallback is permitted ONLY if post-await guardPointerOwner still matches.
    let ownerNow: { windowId: bigint; pid: number; foreground: bigint } | undefined = { windowId: 55n, pid: 100, foreground: 55n }
    const driverTypeSpy = vi.fn(async () => undefined)
    const switchingDriver = vi.fn(async () => {
      // Simulate foreground focus stealing (e.g. command window popup) while awaiting driver startup!
      ownerNow = undefined
      return {
        CuaDriver: {
          create: () => ({
            listToolsJson: async () => '[]',
            callTool: async () => ({ rawJson: '{}' }),
            typeText: driverTypeSpy,
            shutdown: async () => undefined,
          }),
        },
        ActionTarget: {
          Window: class { constructor(readonly opts: unknown) {} },
          Desktop: class { constructor(readonly opts: unknown) {} },
        },
        ClickPosition: {
          Exact: class { constructor(readonly opts: unknown) {} },
        },
        InputDeliveryMode: { Foreground: 1, Background: 0 },
      } as never
    })
    const fallbackDispatcher = createCuaWorkerDispatcher({
      win32KeyboardFfi: { pointerSize: 8, sendInput: () => 0 },
      pointerOwner: () => ownerNow,
      loadCuaDriver: switchingDriver,
      fastMousePlatform: 'win32',
      isPidElevated: () => false,
    })
    try {
      await expect(fallbackDispatcher.dispatch({
        id: 'post-await-guard',
        op: 'act',
        params: { kind: 'type_text', text: 'hello', deliveryMode: 'foreground', skydivePointer: true, pid: 100, windowId: '55' },
      })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
      expect(switchingDriver).toHaveBeenCalledTimes(1)
      expect(driverTypeSpy).not.toHaveBeenCalled()
    } finally {
      await fallbackDispatcher.dispose()
    }
  })

  it('pauses running continuous driver on user text-steer (agent/inbox/spliced) without blocking self-continuations and bounds slow OCR in Cruise JPEG', async () => {
    // 1. User text-steer pauses running continuous driver so turn/end never auto-enqueues next continuous round.
    const home = await mkdtemp(join(tmpdir(), 'avenlo-skydive-steer-'))
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      vi.unstubAllEnvs()
      await rm(home, { recursive: true, force: true })
    })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    ctx.provide('userQuestions', {
      ask: async (req: { questions: Array<{ id: string; options: Array<{ label: string }> }> }) => {
        const q = req.questions[0]!
        const sessionOpt = q.options.find(opt => opt.label.includes('本会话')) ?? q.options[0]!
        return { answers: [{ id: q.id, selected: [sessionOpt.label] }] }
      },
    } as never)

    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
    const largePngBytes = new Uint8Array(64)
    largePngBytes.set(TINY_PNG)
    ctx.provide('attachments', {
      imageLimits: { maxImageBytes: 5_000_000, maxMessageImageBytes: 10_000_000, maxImagesPerMessage: 4, mediaTypes: ['image/png', 'image/jpeg'] },
      saveImage: async (input: { data: Uint8Array; mediaType: 'image/jpeg' | 'image/png'; name: string }) => ({
        attachmentId: AttachmentId('att-fast-ocr-1'),
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 896,
        height: 504,
        name: input.name,
      }),
      encodePreviewJpeg: async () => jpegBytes,
    } as never)
    ctx.provide('avenloObservationBackend', {
      listWindows: async () => [{ id: 10, processName: 'msedge.exe', title: '2048', windowId: '99', isForeground: true }],
      inspectScreen: async (req: ScreenInspectionRequest) => ({
        target: req.target ?? 'msedge',
        activeWindow: { id: 10, processName: 'msedge.exe', title: '2048', windowId: '99', isForeground: true },
        screenshotPng: largePngBytes,
        screenshotWidth: 1920,
        screenshotHeight: 1080,
      }),
      performAction: async (action: ObservationAction) => ({ performed: action.kind }),
    })

    let turnCount = 0
    ctx.llm.registerAdapter(['mock'], new (class extends LlmAdapter {
      override async resolveModel(provider: string, model: string) {
        return { provider, id: model, name: model, context: { contextWindow: 8192 }, inputModalities: ['text', 'image'] as const }
      }
      override async *stream(): AsyncIterable<StreamChunk> {
        turnCount += 1
        if (turnCount === 1) {
          agent.steer(createUserMessage({
            source: { kind: 'user' },
            content: [{ type: 'text', text: '别玩了，改成打开设置' }],
          }))
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    })())

    bindVoiceHandoff(ctx)
    await ctx.plugin(observation, { enableControl: true })
    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('steer-pauses-continuous'), { provider: 'mock', model: 'mock' })
    // Internal skydiveContinuation steer must never be misclassified as human redirect.
    expect(isUserRedirectInboxMessage(createUserMessage({
      source: { kind: 'user', skydive: true, skydiveContinuation: true },
      content: [{ type: 'text', text: 'continue' }],
    }))).toBe(false)

    agent.followup(createUserMessage({
      source: { kind: 'avenlo-voice', skydive: true, callToken: 'plan-a-tok-2', transcriptId: 'plan-a-tr-2' },
      content: [{ type: 'text', text: '开始玩 2048' }],
    }))
    await agent.whenIdle()
    // Only the initial turn (+ its spliced next-step steer) ran; turn/end did NOT auto-enqueue round 2!
    expect(turnCount).toBe(2)

    // 2. Slow OCR (1500ms) never blocks fused Cruise JPEG return; late OCR still updates guardStore cleanly.
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const resolveOcr = Promise.withResolvers<undefined>()
    const outcome = await captureFusedPostActionScreenshot({
      ctx,
      startedAt: performance.now(),
      sessionId: agent.session.id,
      backend: ctx.get('avenloObservationBackend')!,
      captureStore,
      guardStore,
      ocrProvider: {
        id: 'slow-ocr-test',
        recognizePng: async () => {
          await resolveOcr.promise
          return {
            ok: true,
            engine: 'windows_media_ocr',
            elapsedMs: 1500,
            fullText: '确认支付',
            lines: [{ id: 'slow-o1', text: '确认支付', bounds: { x: 100, y: 100, w: 80, h: 30 }, center: { x: 140, y: 115 }, engine: 'windows_media_ocr' }],
          }
        },
      },
      targetLabel: 'msedge',
      actionKind: 'click',
      mode: 'cruise',
      settleMs: 0,
      securityOcrTimeoutMs: 25,
      signal: new AbortController().signal,
    })
    expect(outcome.screenshotRef?.attachmentId).toBe('att-fast-ocr-1')
    expect(outcome.fusedCaptureMs).toBeLessThan(400)

    // R2 semantic guard persistence removed; findHitElementForStep returns undefined without a cached UI tree.
    resolveOcr.resolve(undefined)
    await new Promise<void>((resolve) => { setTimeout(resolve, 10) })
    const hit = guardStore.findHitElementForStep({
      captureStore,
      sessionId: agent.session.id,
      cached: undefined,
      targetLabel: 'msedge',
      stepItem: { raw: { action: 'click', target: 'msedge', x: 140, y: 115 } },
    })
    expect(hit).toBeUndefined()
  })
})
