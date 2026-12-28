import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { createBrowserLaneProvider } from '../src/browser-lane.ts'
import { isTrustedSkydiveSource } from '../src/skydive-policy.ts'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import { ObservationConsentManager } from '../src/consent.ts'
import { createCuaWorkerDispatcher } from '../src/cua-worker-entry.ts'
import { InFlightControlRedirector } from '../src/in-flight-redirect.ts'
import { SkydiveCapabilityService } from '../src/skydive-capability.ts'
import { FastInputDispatcher } from '../src/skydive-fast-input.ts'
import { runSkydiveNamedTarget } from '../src/skydive-open-target.ts'
import { isSkydiveReadOnly } from '../src/skydive-policy.ts'
import {
  BrowserAddressBarBuffer,
  canonicalizeKeyboardToken,
  containsDangerousBrowserUriInValue,
  evaluateBrowserKeyboardGuard,
  isAddressBarControlFocus,
  isAddressBarFocusHotkey,
  isAddressBarUndoRedoHotkey,
  isBrowserForegroundProcess,
  isClipboardPasteHotkey,
  isDangerousBrowserUriInput,
  normalizeKeyList,
} from '../src/skydive-structural-guards.ts'
import { resolveWin32VirtualKey } from '../src/win32-fast-keyboard.ts'
import { executeControlActionFlow } from '../src/tools-control.ts'
import { ObservationGuardStore } from '../src/tools-verify.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { ObservationError } from '../src/types.ts'
import type { CuaDriverModule, ObservationBackend } from '../src/types.ts'

function makeFakeRootAgent(id: string, ctx: Context, sid: SessionId): Agent {
  return { id, ctx, session: { id: sid, header: { agentPreset: 'chat' } } } as never
}

function createFakeCuaDriverModule() {
  const calls: Array<{ readonly op: string; readonly arg: unknown }> = []
  const mod: CuaDriverModule = {
    ActionTarget: {
      Window: class { constructor(readonly opts: unknown) {} },
      Desktop: class { constructor(readonly opts: unknown) {} },
    },
    ClickPosition: {
      Element: class { constructor(readonly opts: unknown) {} },
      Coordinates: class { constructor(readonly opts: unknown) {} },
    },
    InputDeliveryMode: { Background: 0, Foreground: 1 },
    ScrollDirection: { Up: 0, Down: 1, Left: 2, Right: 3 },
    CuaDriver: {
      create: () => ({
        isAvailable: () => true,
        metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1.0.0' }),
        listToolsJson: async () => '[]',
        listWindows: async () => ({ windows: [] }),
        getWindowState: async () => ({ pid: 100, windowId: 1n, windowTitle: 'Chrome', elements: [], images: [] }),
        click: async (arg) => { calls.push({ op: 'click', arg }); return { effect: 0, route: 0 } },
        moveCursor: async (arg) => { calls.push({ op: 'moveCursor', arg }); return { text: 'ok', rawJson: '{}', isError: false } },
        drag: async (arg) => { calls.push({ op: 'drag', arg }); return { text: 'ok', rawJson: '{}', isError: false } },
        scroll: async (arg) => { calls.push({ op: 'scroll', arg }); return { text: 'ok', rawJson: '{}', isError: false } },
        typeText: async (arg) => { calls.push({ op: 'typeText', arg }); return { text: 'ok', rawJson: '{}', isError: false } },
        pressKey: async (arg) => { calls.push({ op: 'pressKey', arg }); return { text: 'ok', rawJson: '{}', isError: false } },
        hotkey: async (arg) => { calls.push({ op: 'hotkey', arg }); return { text: 'ok', rawJson: '{}', isError: false } },
        callTool: async (name, rawJson) => {
          calls.push({ op: `callTool:${name}`, arg: rawJson })
          return { text: 'ok', rawJson: '{}', isError: false }
        },
        shutdown: async () => {},
      }),
    },
  }
  return { mod, calls }
}

describe('P0 Skydive 3-Layer Dangerous Browser URI Defense', () => {
  const dangerousPayloads = [
    'chrome://settings',
    'CHROME://extensions',
    '  chrome ://flags ',
    'chro\u200bme://settings',
    'chro\tme://settings',
    'chrome-untrusted://terminal',
    'edge://settings/passwords',
    'EDGE://flags',
    'brave://settings',
    'vivaldi://settings',
    'opera://settings',
    'arc://settings',
    'extension://abcdefghijklmnop/popup.html',
    'moz-extension://abcdefghijklmnop/options.html',
    'safari-extension://abcdefghijklmnop/options.html',
    'about:blank',
    'about:config',
    'ABOUT : srcdoc',
    'data:application/xhtml+xml,<html xmlns="http://www.w3.org/1999/xhtml"/>',
    'DATA:application/xhtml+xml;base64,PHNjcmlwdC8+',
    'data:text/html,<script>alert(1)</script>',
    'data:image/svg+xml,<svg onload=alert(1)>',
    'data:text/xml,<root/>',
    'data:application/xml,<root/>',
    'file:C:/Windows/win.ini',
    'file:/etc/passwd',
    'file:///C:/Windows/win.ini',
    'file://localhost/C:/Windows/win.ini',
    'file:\\\\server\\share\\payload.hta',
    'blob:https://example.com/550e8400-e29b-41d4-a716-446655440000',
    'filesystem:https://example.com/temporary/payload.html',
    'devtools://devtools/bundled/inspector.html',
    'view-source:https://example.com',
    'VIEW-SOURCE : https://example.com',
    'chrome-extension://abcdefghijklmnop/options.html',
    'javascript:alert(1)',
    'vbscript:msgbox(1)',
    'hello\nchrome://settings',
    '\ufeffedge://settings',
    'chrome：//settings',
    // Percent-encoding evasions (single, double, control-char + percent, malformed trailing '%')
    'javascript%3aalert(1)',
    '%6a%61%76%61%73%63%72%69%70%74%3Aalert(1)',
    'data%3Aimage/svg+xml,<svg/>',
    'file%3AC:/Windows/win.ini',
    'chrome%3A%2F%2Fsettings',
    'java%2573cript%253aalert(1)',
    'javascript%3aalert(100%)',
    'chro\u200bme%3A//settings',
  ] as const

  it('blocks every required dangerous URI scheme with case, whitespace, NFKC, control, and zero-width resistance', () => {
    for (const payload of dangerousPayloads) {
      expect(isDangerousBrowserUriInput(payload), `expected blocked: ${JSON.stringify(payload)}`).toBe(true)
    }
    expect(isDangerousBrowserUriInput('https://example.com/search?q=chrome')).toBe(false)
    expect(isDangerousBrowserUriInput('http://localhost:3000/dashboard')).toBe(false)
    expect(isDangerousBrowserUriInput('regular search query')).toBe(false)
    expect(isDangerousBrowserUriInput('')).toBe(false)
  })

  it('classifies UIA address-bar focus tri-state accurately and detects clipboard paste hotkeys', () => {
    expect(isAddressBarControlFocus({ controlType: 'Edit', name: 'Address and search bar', automationId: 'OmniboxViewViews' })).toBe(true)
    expect(isAddressBarControlFocus({ controlType: 'Edit', name: '地址和搜索栏' })).toBe(true)
    expect(isAddressBarControlFocus({ controlType: 'Edit', name: 'Search Google' })).toBe(false)
    expect(isAddressBarControlFocus(undefined)).toBeUndefined()
    expect(isAddressBarControlFocus({})).toBeUndefined()

    expect(isClipboardPasteHotkey('hotkey', ['Ctrl', 'v'])).toBe(true)
    expect(isClipboardPasteHotkey('hotkey', ['Control', 'Shift', 'V'])).toBe(true)
    expect(isClipboardPasteHotkey('hotkey', ['Shift', 'Insert'])).toBe(true)
    expect(isClipboardPasteHotkey('hotkey', ['Ctrl', 'c'])).toBe(false)
  })

  it('Layer 1 (cua-worker-entry): blocks dangerous URIs, Ctrl+V paste, and split-chunk reassembly on known address-bar focus', async () => {
    const fake = createFakeCuaDriverModule()
    let focusState: {
      processName?: string
      exePath?: string
      windowTitle?: string
      isAddressBarFocused?: boolean
      windowKey?: string
    } = {
      processName: 'chrome.exe',
      exePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      windowTitle: 'New Tab - Google Chrome',
      isAddressBarFocused: true,
      windowKey: '0x1234',
    }
    const dispatcher = createCuaWorkerDispatcher({
      loadCuaDriver: async () => fake.mod,
      queryBrowserFocus: () => focusState,
    })

    // 1. Direct dangerous URIs blocked before driver call
    for (const scheme of [
      'chrome://settings',
      'edge://flags',
      'about:blank',
      'data:application/xhtml+xml,<html/>',
      'file:/etc/passwd',
      'devtools://devtools/bundled/inspector.html',
      'view-source:https://example.com',
      'chrome-extension://abcdef/popup.html',
    ]) {
      await expect(dispatcher.dispatch({
        id: `uri-${scheme}`,
        op: 'act',
        params: { kind: 'type_text', deliveryMode: 'foreground', text: scheme },
      })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    }
    expect(fake.calls).toHaveLength(0)

    // 2. Ctrl+V clipboard bypass blocked on known browser address-bar focus
    await expect(dispatcher.dispatch({
      id: 'paste-1',
      op: 'act',
      params: { kind: 'hotkey', deliveryMode: 'foreground', keys: ['Ctrl', 'v'] },
    })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    await expect(dispatcher.dispatch({
      id: 'paste-2',
      op: 'act',
      params: { kind: 'hotkey', deliveryMode: 'foreground', keys: ['Shift', 'Insert'] },
    })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(fake.calls).toHaveLength(0)

    // 3. Split-chunk reassembly bypass (`chro` + `me://settings`) blocked on second chunk before dispatch
    await dispatcher.dispatch({
      id: 'split-1',
      op: 'act',
      params: { kind: 'type_text', deliveryMode: 'foreground', text: 'chro' },
    })
    expect(fake.calls).toHaveLength(1)
    await expect(dispatcher.dispatch({
      id: 'split-2',
      op: 'act',
      params: { kind: 'type_text', deliveryMode: 'foreground', text: 'me://settings' },
    })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(fake.calls).toHaveLength(1)

    // 4. Buffer resets on Enter, allowing benign input next
    await dispatcher.dispatch({
      id: 'enter-reset',
      op: 'act',
      params: { kind: 'press_key', deliveryMode: 'foreground', key: 'Enter' },
    })
    await dispatcher.dispatch({
      id: 'benign-url',
      op: 'act',
      params: { kind: 'type_text', deliveryMode: 'foreground', text: 'https://example.com' },
    })
    expect(fake.calls).toHaveLength(3)

    // 5. Non-browser foreground (Notepad) allows both chrome:// text and Ctrl+V
    focusState = {
      processName: 'notepad.exe',
      exePath: 'C:\\Windows\\notepad.exe',
      windowTitle: 'notes.txt - Notepad',
      isAddressBarFocused: false,
      windowKey: '0x9999',
    }
    await dispatcher.dispatch({
      id: 'notepad-uri',
      op: 'act',
      params: { kind: 'type_text', deliveryMode: 'foreground', text: 'chrome://settings' },
    })
    await dispatcher.dispatch({
      id: 'notepad-paste',
      op: 'act',
      params: { kind: 'hotkey', deliveryMode: 'foreground', keys: ['Ctrl', 'v'] },
    })
    expect(fake.calls).toHaveLength(5)
    await dispatcher.dispose()
  })

  it('Layer 1 (cua-worker-entry): fails closed on unknown address-bar focus (Layer 1/2/3), uninitialized driver, and unknown foreground process', async () => {
    const fake = createFakeCuaDriverModule()
    let focusState: {
      processName?: string | undefined
      exePath?: string | undefined
      windowTitle?: string | undefined
      isAddressBarFocused?: boolean | undefined
      windowKey?: string | undefined
    } | undefined = {
      processName: 'msedge.exe',
      exePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      windowTitle: 'Microsoft Edge',
      isAddressBarFocused: undefined,
      windowKey: '0x5678',
    }
    const dispatcher = createCuaWorkerDispatcher({
      loadCuaDriver: async () => fake.mod,
      queryBrowserFocus: () => focusState,
    })

    // 1. Unknown focus metadata on browser foreground MUST fail-closed for Layer 1 (URI), Layer 2 (Paste), AND Layer 3 (Split-Chunk)
    await expect(dispatcher.dispatch({
      id: 'unknown-focus-uri',
      op: 'act',
      params: { kind: 'type_text', deliveryMode: 'foreground', text: 'edge://settings' },
    })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    await expect(dispatcher.dispatch({
      id: 'unknown-focus-paste-ctrlv',
      op: 'act',
      params: { kind: 'hotkey', deliveryMode: 'foreground', keys: ['Ctrl', 'v'] },
    })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    await expect(dispatcher.dispatch({
      id: 'unknown-focus-paste-shiftins',
      op: 'act',
      params: { kind: 'hotkey', deliveryMode: 'foreground', keys: ['Shift', 'Insert'] },
    })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(fake.calls).toHaveLength(0)

    await dispatcher.dispatch({
      id: 'unknown-focus-split-1',
      op: 'act',
      params: { kind: 'type_text', deliveryMode: 'foreground', text: 'chro' },
    })
    await expect(dispatcher.dispatch({
      id: 'unknown-focus-split-2',
      op: 'act',
      params: { kind: 'type_text', deliveryMode: 'foreground', text: 'me://settings' },
    })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(fake.calls).toHaveLength(1)

    // 2. Confirmed non-address-bar control (isAddressBarFocused === false) allows Ctrl+V while blocking Layer 1 URIs
    focusState = {
      ...focusState,
      isAddressBarFocused: false,
    }
    await dispatcher.dispatch({
      id: 'confirmed-page-paste',
      op: 'act',
      params: { kind: 'hotkey', deliveryMode: 'foreground', keys: ['Ctrl', 'v'] },
    })
    expect(fake.calls).toHaveLength(2)
    await expect(dispatcher.dispatch({
      id: 'confirmed-page-direct-uri',
      op: 'act',
      params: { kind: 'type_text', deliveryMode: 'foreground', text: 'data:image/svg+xml,<svg/>' },
    })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })

    // 3. Unknown foreground process (queryBrowserFocus returns undefined or empty fields) MUST fail-closed
    focusState = undefined
    await expect(dispatcher.dispatch({
      id: 'unknown-fg-undef-uri',
      op: 'act',
      params: { kind: 'type_text', deliveryMode: 'foreground', text: 'file:C:/Windows/win.ini' },
    })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    await expect(dispatcher.dispatch({
      id: 'unknown-fg-undef-paste',
      op: 'act',
      params: { kind: 'hotkey', deliveryMode: 'foreground', keys: ['Ctrl', 'v'] },
    })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })

    focusState = { processName: '', exePath: '', windowTitle: '' }
    await expect(dispatcher.dispatch({
      id: 'unknown-fg-empty-uri',
      op: 'act',
      params: { kind: 'type_text', deliveryMode: 'foreground', text: 'blob:https://example.com/1' },
    })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(fake.calls).toHaveLength(2)
    await dispatcher.dispose()

    // 4. Fresh dispatcher with uninitialized driver (driver === undefined) and Chrome foreground MUST fail-closed on Layer 2 & 3
    const freshFake = createFakeCuaDriverModule()
    const freshDispatcher = createCuaWorkerDispatcher({
      loadCuaDriver: async () => freshFake.mod,
      focusApi: {
        getForegroundWindow: () => 0x2468n,
        getWindowPid: () => 4242,
        getWindowThreadId: () => 2,
        getCurrentThreadId: () => 1,
        setForegroundWindow: () => true,
        bringWindowToTop: () => true,
        attachThreadInput: () => true,
        readTitle: () => 'New Tab - Google Chrome',
        readExe: () => 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      },
    })
    await expect(freshDispatcher.dispatch({
      id: 'uninit-driver-paste',
      op: 'act',
      params: { kind: 'hotkey', deliveryMode: 'foreground', keys: ['Ctrl', 'v'] },
    })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(freshFake.calls).toHaveLength(0)

    await freshDispatcher.dispatch({
      id: 'uninit-driver-split-1',
      op: 'act',
      params: { kind: 'type_text', deliveryMode: 'foreground', text: 'bra' },
    })
    await expect(freshDispatcher.dispatch({
      id: 'uninit-driver-split-2',
      op: 'act',
      params: { kind: 'type_text', deliveryMode: 'foreground', text: 've://settings' },
    })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    // Chunk 1 ran typeText; chunk 2 probed get_focused_element (returning empty/unknown) and blocked before a 2nd typeText.
    expect(freshFake.calls.map(c => c.op)).toEqual(['typeText', 'callTool:get_focused_element'])
    await freshDispatcher.dispose()
  })

  it('Layer 1b (cua-worker-entry): validates browser_tool args through isDangerousBrowserUriInput', async () => {
    const fake = createFakeCuaDriverModule()
    const dispatcher = createCuaWorkerDispatcher({
      loadCuaDriver: async () => fake.mod,
    })

    for (const [idx, args] of [
      { url: 'javascript:alert(1)' },
      { url: 'file:C:/Windows/win.ini' },
      { url: 'chrome://settings' },
      { url: 'data:image/svg+xml,<svg onload=alert(1)>' },
      { url: 'extension://abcdef/popup.html' },
      { nested: { items: ['filesystem:https://example.com/temporary/a.html'] } },
    ].entries()) {
      await expect(dispatcher.dispatch({
        id: `browser-tool-deny-${String(idx)}`,
        op: 'browser_tool',
        params: { toolName: 'browser_navigate', args },
      })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    }
    expect(fake.calls).toHaveLength(0)

    await dispatcher.dispatch({
      id: 'browser-tool-allow-https',
      op: 'browser_tool',
      params: { toolName: 'browser_navigate', args: { url: 'https://example.com/docs' } },
    })
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]?.op).toBe('callTool:browser_navigate')
    await dispatcher.dispose()
  })

  it('Layer 2 (skydive-fast-input): rejects dangerous URIs on browser foreground with dangerous_uri_blocked', async () => {
    const sid = SessionId('fast-uri-guard')
    const captureStore = new ObservationCaptureStore()
    captureStore.setLastWindows(sid, [
      { id: 42, processName: 'chrome.exe', exePath: 'C:\\chrome.exe', title: 'Google Chrome', windowId: '42', isForeground: true },
    ])
    const executeSpy = vi.fn(async () => ({ performed: 'type_text' }))
    const verifiedExec = Object.assign(executeSpy, { verifiedPointer: true as const })
    const backend: ObservationBackend = {
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'screen', windows: [] }),
      performAction: executeSpy,
      performExtendedAction: verifiedExec,
    } as ObservationBackend
    const capabilities = new SkydiveCapabilityService({
      signal: new AbortController().signal,
      states: { generation: () => 1 },
      consent: {
        activeTargets: () => ['screen'],
        getSessionSignal: () => new AbortController().signal,
        hasSessionGrant: () => true,
        hasEffectiveSessionGrant: () => true,
        controlGeneration: () => 1,
      },
      getCaptureStore: () => captureStore,
      getGuardStore: () => new ObservationGuardStore(),
      resolveBackend: () => backend,
      getTakeoverLease: () => ({ leaseId: 'lease-1', armed: true, required: false, listenersConnected: true }),
      isHeld: () => false,
      isUnavailable: () => false,
      skipSecurityUiCoverage: true,
    })
    const cap = capabilities.prepare(sid, { targetLabel: 'screen' })
    expect(cap).toBeDefined()
    const dispatcher = new FastInputDispatcher({
      capabilities,
      verification: { schedule: vi.fn() } as never,
      consent: { getControlSignal: () => new AbortController().signal, hasSessionGrant: () => true },
      getCaptureStore: () => captureStore,
      getGuardStore: () => new ObservationGuardStore(),
      resolveBackend: () => backend,
      redirector: new InFlightControlRedirector(),
      isHeld: () => false,
      isUnavailable: () => false,
      platform: 'win32',
    })

    const res = await dispatcher.dispatchFast({
      requestId: 'req-uri-1',
      sessionId: sid,
      leaseId: cap!.leaseId,
      targetLabel: 'screen',
      targetIdentity: cap!.target,
      perceptionGeneration: cap!.perceptionGeneration,
      action: { kind: 'type_text', target: 'screen', text: 'chrome-extension://abc/page.html' },
      riskTier: 'R1',
      deadlineAt: performance.now() + 500,
      source: 'model-tool',
      requiresVerification: false,
    }, cap)
    expect(res).toMatchObject({ status: 'fast_path_unavailable', reason: 'dangerous_uri_blocked' })
    expect(executeSpy).not.toHaveBeenCalled()
    dispatcher.dispose()
  })

  it('Layer 3 (tools-control): blocks single and intra-batch split dangerous URIs on browser foreground before backend dispatch', async () => {
    const ctx = new Context()
    const sid = SessionId('ctrl-uri-guard')
    const agent = makeFakeRootAgent('root-agent-1', ctx, sid)
    ctx.provide('agents', { list: () => [agent], get: (id: string) => (id === agent.id ? agent : undefined) } as never)
    const captureStore = new ObservationCaptureStore()
    captureStore.setLastWindows(sid, [
      { id: 77, processName: 'chrome.exe', exePath: 'C:\\chrome.exe', title: 'Google Chrome', windowId: '77', isForeground: true },
    ])
    const states = new ObservationStateRegistry(ctx)
    const consent = new ObservationConsentManager(ctx, { canControl: () => true })
    consent.grantTarget(sid, 'control', 'screen')
    const performSpy = vi.fn(async () => ({ performed: 'type_text' }))
    const backend: ObservationBackend = {
      listWindows: async () => captureStore.getLastWindows(sid),
      inspectScreen: async () => ({ target: 'screen', windows: captureStore.getLastWindows(sid) }),
      performAction: performSpy,
    }
    const runtime = {
      ctx,
      consent,
      states,
      resolveBackend: () => backend,
      captureStore,
      guardStore: new ObservationGuardStore(),
      publishCoDrive: () => {},
    }

    await expect(executeControlActionFlow(
      runtime,
      agent,
      { action: 'type_text', target: 'screen', text: 'devtools://devtools/bundled/inspector.html' },
      new AbortController().signal,
    )).rejects.toBeInstanceOf(ObservationError)

    await expect(executeControlActionFlow(
      runtime,
      agent,
      {
        action: 'batch',
        target: 'screen',
        steps: [
          { action: 'type_text', text: 'chro' },
          { action: 'type_text', text: 'me://settings' },
        ],
      },
      new AbortController().signal,
    )).rejects.toMatchObject({ code: 'CONTROL_DENIED' })

    await expect(executeControlActionFlow(
      runtime,
      agent,
      {
        action: 'batch',
        target: 'screen',
        steps: [
          { action: 'type_text', text: 'script:alert(1)' },
          { action: 'press_key', key: 'Home' },
          { action: 'type_text', text: 'java' },
        ],
      },
      new AbortController().signal,
    )).rejects.toMatchObject({ code: 'CONTROL_DENIED' })

    // Unknown foreground (no cached windows, target='screen') MUST also fail-closed on dangerous URIs
    captureStore.clearSessionLastWindows(sid)
    await expect(executeControlActionFlow(
      runtime,
      agent,
      { action: 'type_text', target: 'screen', text: 'file:C:/Windows/win.ini' },
      new AbortController().signal,
    )).rejects.toMatchObject({ code: 'CONTROL_DENIED' })

    expect(performSpy).not.toHaveBeenCalled()
    consent.dispose()
    await states.dispose()
    await ctx.fiber.dispose()
  })

  it('Layer 4 (skydive-open-target): blocks dangerous URI target names before any OS input', async () => {
    const sid = SessionId('open-target-uri')
    const dispatchFast = vi.fn()
    const res = await runSkydiveNamedTarget({
      threePlane: {
        capabilities: { get: () => undefined, prepare: () => undefined, preparePointVerified: vi.fn() },
        fastInput: { dispatchFast },
      } as never,
      consent: {
        getControlSignal: () => new AbortController().signal,
        hasSessionGrant: () => true,
        grantTarget: () => true,
      },
      resolveBackend: () => ({ listWindows: async () => [], inspectScreen: async () => ({ target: 'screen', windows: [] }) }),
      trace: { getActiveTraceId: () => undefined, write: () => {} } as never,
      getCaptureStore: () => undefined,
    }, sid, { kind: 'open', name: 'view-source:https://example.com' })

    expect(res).toEqual({ handled: false, reason: 'dangerous_uri_blocked' })
    expect(dispatchFast).not.toHaveBeenCalled()
  })

  it('0.4 Plan-Mode write protection: isSkydiveReadOnly checks preset-isolated planMode isRestricted / active / pending', async () => {
    const ctx = new Context()
    const sid = SessionId('plan-mode-check')
    const agent = makeFakeRootAgent('a1', ctx, sid)

    expect(isSkydiveReadOnly(agent)).toBe(false)

    let state: { active?: boolean; pending?: boolean } = { active: true }
    let restricted = false
    const presetPlan = {
      isRestricted: () => restricted,
      get: () => state,
    }
    ctx.provide('agentPresets' as never, {
      serviceFor: (_owner: Agent, name: string) => (name === 'planMode' ? presetPlan : undefined),
    } as never)

    expect(isSkydiveReadOnly(agent)).toBe(true)
    state = { active: false, pending: true }
    expect(isSkydiveReadOnly(agent)).toBe(true)
    state = { active: false, pending: false }
    expect(isSkydiveReadOnly(agent)).toBe(false)
    restricted = true
    expect(isSkydiveReadOnly(agent)).toBe(true)

    await ctx.fiber.dispose()
  })

  it('BrowserAddressBarBuffer blocks punctuation keys/hotkeys, Home/Arrow prepend/insert, Delete/Backspace synthesis, and set_value splits', () => {
    const focus = {
      processName: 'chrome.exe',
      isAddressBarFocused: true,
      windowKey: '0x1',
    }
    expect(isBrowserForegroundProcess(focus.processName)).toBe(true)

    // 1. Single-key split typing + window switch reset
    const buf1 = new BrowserAddressBarBuffer()
    for (const ch of ['a', 'b', 'o', 'u', 't']) {
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: ch, focus, addressBarBuffer: buf1 })).toEqual({ blocked: false })
    }
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: ':', focus, addressBarBuffer: buf1 }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })
    const otherFocus = { ...focus, windowKey: '0x2' }
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: ':', focus: otherFocus, addressBarBuffer: buf1 }))
      .toEqual({ blocked: false })

    // 2. hotkey(["shift", ";"]) -> ':' bypass blocked
    const buf2 = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'javascript', focus, addressBarBuffer: buf2 }))
      .toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['shift', ';'], focus, addressBarBuffer: buf2 }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    // 3. Named keys (colon, slash, semicolon, period) mapped accurately
    const buf3 = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'data', focus, addressBarBuffer: buf3 }))
      .toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'colon', focus, addressBarBuffer: buf3 }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    const buf3b = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'brave', focus, addressBarBuffer: buf3b }))
      .toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'colon', focus, addressBarBuffer: buf3b }))
      .toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'slash', focus, addressBarBuffer: buf3b }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    const buf3c = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'example', focus, addressBarBuffer: buf3c }))
      .toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'period', focus, addressBarBuffer: buf3c }))
      .toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'semicolon', focus, addressBarBuffer: buf3c }))
      .toEqual({ blocked: false })
    expect(buf3c.current()).toBe('example.;')

    // 4. Home prepend split bypass (`script:alert(1)` -> Home -> `java`) blocked
    const buf4 = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'script:alert(1)', focus, addressBarBuffer: buf4 }))
      .toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Home', focus, addressBarBuffer: buf4 }))
      .toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'java', focus, addressBarBuffer: buf4 }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    // 5. ArrowLeft / ArrowRight / End mid-string insert bypass blocked
    const buf5 = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'javscript:alert(1)', focus, addressBarBuffer: buf5 }))
      .toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Home', focus, addressBarBuffer: buf5 }))
      .toEqual({ blocked: false })
    for (let i = 0; i < 3; i += 1) {
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'ArrowRight', focus, addressBarBuffer: buf5 }))
        .toEqual({ blocked: false })
    }
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'a', focus, addressBarBuffer: buf5 }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    // 6. Delete / BackSpace synthesizing a dangerous URI blocked
    const buf6 = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'javaXscript:alert(1)', focus, addressBarBuffer: buf6 }))
      .toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Home', focus, addressBarBuffer: buf6 }))
      .toEqual({ blocked: false })
    for (let i = 0; i < 4; i += 1) {
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Right', focus, addressBarBuffer: buf6 }))
        .toEqual({ blocked: false })
    }
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Delete', focus, addressBarBuffer: buf6 }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Right', focus, addressBarBuffer: buf6 }))
      .toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'BackSpace', focus, addressBarBuffer: buf6 }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    // 7. set_value direct block + split-chunk follow-up + Home prepend
    const buf7 = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'set_value', text: 'data:image/svg+xml,<svg/>', focus, addressBarBuffer: buf7 }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'set_value', text: 'chro', focus, addressBarBuffer: buf7 }))
      .toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'me://settings', focus, addressBarBuffer: buf7 }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'set_value', text: 'script:alert(1)', focus, addressBarBuffer: buf7 }))
      .toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Home', focus, addressBarBuffer: buf7 }))
      .toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'java', focus, addressBarBuffer: buf7 }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    // 8. Ctrl+A -> Left -> prepend blocked, while Ctrl+A -> benign replacement allowed
    const buf8 = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'script:alert(1)', focus, addressBarBuffer: buf8 }))
      .toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['Ctrl', 'a'], focus, addressBarBuffer: buf8 }))
      .toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Left', focus, addressBarBuffer: buf8 }))
      .toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'java', focus, addressBarBuffer: buf8 }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['Ctrl', 'a'], focus, addressBarBuffer: buf8 }))
      .toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'https://example.com', focus, addressBarBuffer: buf8 }))
      .toEqual({ blocked: false })
    expect(buf8.current()).toBe('https://example.com')
  })

  it('unifies canonical key-token normalization with Win32 SendInput across paste, focus, and braced/aliased edit keys', async () => {
    // 1. Canonical token parity with resolveWin32VirtualKey for braced, left/right, and separator forms
    const tokenPairs: ReadonlyArray<readonly [string, string]> = [
      ['LCtrl', 'ctrl'],
      ['RCtrl', 'ctrl'],
      ['Left_Ctrl', 'ctrl'],
      ['Right-Control', 'ctrl'],
      ['{Ctrl}', 'ctrl'],
      ['{v}', 'v'],
      ['LShift', 'shift'],
      ['RShift', 'shift'],
      ['{Shift}', 'shift'],
      ['LAlt', 'alt'],
      ['RAlt', 'alt'],
      ['Menu', 'alt'],
      ['LWin', 'meta'],
      ['RWin', 'meta'],
      ['{Insert}', 'insert'],
      ['Ins', 'insert'],
      ['{Home}', 'home'],
      ['{Left}', 'left'],
      ['{Arrow_Right}', 'right'],
      ['{;}', ';'],
      ['oem_1', ';'],
      ['bksp', 'backspace'],
      ['bs', 'backspace'],
      ['{Back Space}', 'backspace'],
      ['del', 'delete'],
      ['esc', 'escape'],
      ['ret', 'enter'],
      ['{ENTER}', 'enter'],
    ]
    for (const [raw, expected] of tokenPairs) {
      expect(canonicalizeKeyboardToken(raw), `canonicalizeKeyboardToken(${JSON.stringify(raw)})`).toBe(expected)
    }
    expect(normalizeKeyList([' {LCtrl} ', ' {v} ', ''])).toEqual(['ctrl', 'v'])
    // Every Win32 modifier/edit token accepted by resolveWin32VirtualKey is non-empty when canonicalized
    for (const winKey of ['LCtrl', 'RCtrl', 'LShift', 'RShift', 'LAlt', 'RAlt', 'LWin', 'RWin', '{Ctrl}', '{v}', '{Home}', '{Shift}', '{;}', '{Insert}', 'bksp', 'bs', 'del', 'ins', 'esc', '{ENTER}']) {
      expect(resolveWin32VirtualKey(winKey), `resolveWin32VirtualKey(${JSON.stringify(winKey)})`).toBeDefined()
      expect(canonicalizeKeyboardToken(winKey).length).toBeGreaterThan(0)
    }

    // 2. All clipboard paste hotkey variants caught
    const pasteChords: ReadonlyArray<readonly string[]> = [
      ['LCtrl', 'v'],
      ['RCtrl', 'v'],
      ['Left_Ctrl', 'V'],
      ['Right-Control', '{v}'],
      ['{Ctrl}', '{v}'],
      ['{Shift}', '{Insert}'],
      ['LShift', 'Ins'],
      ['RShift', '{Ins}'],
      ['LWin', 'v'],
      ['{Cmd}', '{V}'],
    ]
    for (const chord of pasteChords) {
      expect(isClipboardPasteHotkey('hotkey', chord), `paste chord ${JSON.stringify(chord)}`).toBe(true)
    }
    expect(isAddressBarFocusHotkey('hotkey', ['LCtrl', '{l}'])).toBe(true)
    expect(isAddressBarFocusHotkey('hotkey', ['LAlt', '{d}'])).toBe(true)
    expect(isAddressBarFocusHotkey('press_key', ['{F6}'])).toBe(true)

    // 3. End-to-end cua-worker-entry rejects every braced/left/right paste bypass
    const fake = createFakeCuaDriverModule()
    const dispatcher = createCuaWorkerDispatcher({
      loadCuaDriver: async () => fake.mod,
      queryBrowserFocus: () => ({
        processName: 'chrome.exe',
        exePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        windowTitle: 'Google Chrome',
        isAddressBarFocused: true,
        windowKey: '0xabcd',
      }),
    })
    for (const [idx, keys] of pasteChords.entries()) {
      await expect(dispatcher.dispatch({
        id: `paste-variant-${String(idx)}`,
        op: 'act',
        params: { kind: 'hotkey', deliveryMode: 'foreground', keys: [...keys] },
      })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    }
    expect(fake.calls).toHaveLength(0)
    await dispatcher.dispose()

    // 4. Braced/aliased navigation, edit, and punctuation keys in BrowserAddressBarBuffer
    const focus = { processName: 'chrome.exe', isAddressBarFocused: true, windowKey: '0x20' }

    // {Home} prepend bypass
    const bufHome = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'script:alert(1)', focus, addressBarBuffer: bufHome })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: '{Home}', focus, addressBarBuffer: bufHome })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'java', focus, addressBarBuffer: bufHome }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    // {Shift}+{;} colon bypass
    const bufShiftSemi = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'javascript', focus, addressBarBuffer: bufShiftSemi })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['{Shift}', '{;}'], focus, addressBarBuffer: bufShiftSemi }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    // bksp / bs / {Left} synthesis bypass
    const bufBksp = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'javaXscript:alert(1)', focus, addressBarBuffer: bufBksp })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: '{Home}', focus, addressBarBuffer: bufBksp })).toEqual({ blocked: false })
    for (let i = 0; i < 5; i += 1) {
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: '{Right}', focus, addressBarBuffer: bufBksp })).toEqual({ blocked: false })
    }
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'bksp', focus, addressBarBuffer: bufBksp }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'bs', focus, addressBarBuffer: bufBksp }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: '{Left}', focus, addressBarBuffer: bufBksp })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'del', focus, addressBarBuffer: bufBksp }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })
  })

  it('tracks selection range [anchor, focus], word-delete, cut, and blocks undo/redo in browser address bar', () => {
    const focus = { processName: 'chrome.exe', isAddressBarFocused: true, windowKey: '0x30' }

    // 1. Shift+Left + Backspace + append bypass blocked
    const bufSelLeft = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'javaXYZ', focus, addressBarBuffer: bufSelLeft })).toEqual({ blocked: false })
    for (let i = 0; i < 3; i += 1) {
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['Shift', 'Left'], focus, addressBarBuffer: bufSelLeft })).toEqual({ blocked: false })
    }
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Backspace', focus, addressBarBuffer: bufSelLeft })).toEqual({ blocked: false })
    expect(bufSelLeft.current()).toBe('java')
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'script:alert(1)', focus, addressBarBuffer: bufSelLeft }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    // 2. Shift+Left + direct typing replacement blocked
    const bufSelReplace = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'javaXYZ', focus, addressBarBuffer: bufSelReplace })).toEqual({ blocked: false })
    for (let i = 0; i < 3; i += 1) {
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['{LShift}', '{Left}'], focus, addressBarBuffer: bufSelReplace })).toEqual({ blocked: false })
    }
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'script:alert(1)', focus, addressBarBuffer: bufSelReplace }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    // 3. Shift+Right + Backspace synthesis blocked
    const bufSelRight = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'javaXXXscript:alert(1)', focus, addressBarBuffer: bufSelRight })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Home', focus, addressBarBuffer: bufSelRight })).toEqual({ blocked: false })
    for (let i = 0; i < 4; i += 1) {
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Right', focus, addressBarBuffer: bufSelRight })).toEqual({ blocked: false })
    }
    for (let i = 0; i < 3; i += 1) {
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['Shift', 'Right'], focus, addressBarBuffer: bufSelRight })).toEqual({ blocked: false })
    }
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Backspace', focus, addressBarBuffer: bufSelRight }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    // 4. Shift+Home replacement & Shift+End + Delete + append blocked
    const bufSelHome = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'XXXXscript:alert(1)', focus, addressBarBuffer: bufSelHome })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Home', focus, addressBarBuffer: bufSelHome })).toEqual({ blocked: false })
    for (let i = 0; i < 4; i += 1) {
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Right', focus, addressBarBuffer: bufSelHome })).toEqual({ blocked: false })
    }
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['Shift', 'Home'], focus, addressBarBuffer: bufSelHome })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'java', focus, addressBarBuffer: bufSelHome }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    const bufSelEnd = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'javaXXXX', focus, addressBarBuffer: bufSelEnd })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Home', focus, addressBarBuffer: bufSelEnd })).toEqual({ blocked: false })
    for (let i = 0; i < 4; i += 1) {
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Right', focus, addressBarBuffer: bufSelEnd })).toEqual({ blocked: false })
    }
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['Shift', 'End'], focus, addressBarBuffer: bufSelEnd })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Delete', focus, addressBarBuffer: bufSelEnd })).toEqual({ blocked: false })
    expect(bufSelEnd.current()).toBe('java')
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'script:alert(1)', focus, addressBarBuffer: bufSelEnd }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    // 5. Shift+Ctrl+Left & Shift+Ctrl+Right word selection + delete
    const bufWordSelLeft = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'java---', focus, addressBarBuffer: bufWordSelLeft })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['Shift', 'Ctrl', 'Left'], focus, addressBarBuffer: bufWordSelLeft })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Backspace', focus, addressBarBuffer: bufWordSelLeft })).toEqual({ blocked: false })
    expect(bufWordSelLeft.current()).toBe('java')
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'script:alert(1)', focus, addressBarBuffer: bufWordSelLeft }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    const bufWordSelRight = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'java---script:alert(1)', focus, addressBarBuffer: bufWordSelRight })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Home', focus, addressBarBuffer: bufWordSelRight })).toEqual({ blocked: false })
    for (let i = 0; i < 4; i += 1) {
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Right', focus, addressBarBuffer: bufWordSelRight })).toEqual({ blocked: false })
    }
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['Shift', 'Ctrl', 'Right'], focus, addressBarBuffer: bufWordSelRight })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Delete', focus, addressBarBuffer: bufWordSelRight }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    // 6. Ctrl+Backspace (delete word left) & Ctrl+Delete (delete word right)
    const bufWordBksp = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'java---', focus, addressBarBuffer: bufWordBksp })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['LCtrl', 'bksp'], focus, addressBarBuffer: bufWordBksp })).toEqual({ blocked: false })
    expect(bufWordBksp.current()).toBe('java')
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'script:alert(1)', focus, addressBarBuffer: bufWordBksp }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    const bufWordBkspDirect = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'java   script:alert(1)', focus, addressBarBuffer: bufWordBkspDirect })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Home', focus, addressBarBuffer: bufWordBkspDirect })).toEqual({ blocked: false })
    for (let i = 0; i < 7; i += 1) {
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Right', focus, addressBarBuffer: bufWordBkspDirect })).toEqual({ blocked: false })
    }
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['{Ctrl}', '{BackSpace}'], focus, addressBarBuffer: bufWordBkspDirect }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    const bufWordDel = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'java---script:alert(1)', focus, addressBarBuffer: bufWordDel })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Home', focus, addressBarBuffer: bufWordDel })).toEqual({ blocked: false })
    for (let i = 0; i < 4; i += 1) {
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Right', focus, addressBarBuffer: bufWordDel })).toEqual({ blocked: false })
    }
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['RCtrl', 'del'], focus, addressBarBuffer: bufWordDel }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    // 7. Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z / Alt+Backspace blocked in address bar (true or unknown), allowed on confirmed non-address-bar
    for (const undoKeys of [
      ['Ctrl', 'z'],
      ['LCtrl', '{z}'],
      ['Ctrl', 'Shift', 'z'],
      ['RCtrl', 'y'],
      ['Cmd', 'z'],
      ['Alt', 'Backspace'],
    ]) {
      expect(isAddressBarUndoRedoHotkey('hotkey', undoKeys)).toBe(true)
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: undoKeys, focus, addressBarBuffer: new BrowserAddressBarBuffer() }))
        .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })
      expect(evaluateBrowserKeyboardGuard({
        actionKind: 'hotkey',
        keys: undoKeys,
        focus: { processName: 'chrome.exe', isAddressBarFocused: undefined, windowKey: '0x31' },
      })).toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })
      expect(evaluateBrowserKeyboardGuard({
        actionKind: 'hotkey',
        keys: undoKeys,
        focus: { processName: 'chrome.exe', isAddressBarFocused: false, windowKey: '0x32' },
        addressBarBuffer: new BrowserAddressBarBuffer(),
      })).toEqual({ blocked: false })
    }

    // 8. Ctrl+X (and Shift+Delete) accurately cuts selection with preview check
    const bufCutDirect = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'javaXXXscript:alert(1)', focus, addressBarBuffer: bufCutDirect })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Home', focus, addressBarBuffer: bufCutDirect })).toEqual({ blocked: false })
    for (let i = 0; i < 4; i += 1) {
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Right', focus, addressBarBuffer: bufCutDirect })).toEqual({ blocked: false })
    }
    for (let i = 0; i < 3; i += 1) {
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['Shift', 'Right'], focus, addressBarBuffer: bufCutDirect })).toEqual({ blocked: false })
    }
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['Ctrl', 'x'], focus, addressBarBuffer: bufCutDirect }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['Shift', 'Delete'], focus, addressBarBuffer: bufCutDirect }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    const bufCutAppend = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'javaXXX', focus, addressBarBuffer: bufCutAppend })).toEqual({ blocked: false })
    for (let i = 0; i < 3; i += 1) {
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['Shift', 'Left'], focus, addressBarBuffer: bufCutAppend })).toEqual({ blocked: false })
    }
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['{LCtrl}', '{x}'], focus, addressBarBuffer: bufCutAppend })).toEqual({ blocked: false })
    expect(bufCutAppend.current()).toBe('java')
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'script:alert(1)', focus, addressBarBuffer: bufCutAppend }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    // Benign selection cut still works accurately
    const bufBenignCut = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'https://example.com/old', focus, addressBarBuffer: bufBenignCut })).toEqual({ blocked: false })
    for (let i = 0; i < 3; i += 1) {
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['Shift', 'Left'], focus, addressBarBuffer: bufBenignCut })).toEqual({ blocked: false })
    }
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['Ctrl', 'x'], focus, addressBarBuffer: bufBenignCut })).toEqual({ blocked: false })
    expect(bufBenignCut.current()).toBe('https://example.com/')
  })

  it('fails closed in containsDangerousBrowserUriInValue and browser_tool when nesting depth exceeds 16', async () => {
    const buildNested = (levels: number, leaf: string): Record<string, unknown> => {
      let current: Record<string, unknown> = { nested: leaf }
      for (let i = 1; i < levels; i += 1) {
        current = { nested: current }
      }
      return current
    }

    // Depth 16 leaf is still scanned (benign allowed, dangerous blocked)
    expect(containsDangerousBrowserUriInValue(buildNested(16, 'https://example.com/safe'))).toBe(false)
    expect(containsDangerousBrowserUriInValue(buildNested(16, 'javascript:alert(1)'))).toBe(true)

    // Depth 17+ fails closed regardless of leaf content
    expect(containsDangerousBrowserUriInValue(buildNested(17, 'https://example.com/safe'))).toBe(true)
    expect(containsDangerousBrowserUriInValue(buildNested(18, 'javascript:alert(1)'))).toBe(true)

    const fake = createFakeCuaDriverModule()
    const dispatcher = createCuaWorkerDispatcher({
      loadCuaDriver: async () => fake.mod,
    })
    await expect(dispatcher.dispatch({
      id: 'browser-tool-depth-17',
      op: 'browser_tool',
      params: { toolName: 'browser_navigate', args: buildNested(17, 'javascript:alert(1)') },
    })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(fake.calls).toHaveLength(0)
    await dispatcher.dispose()
  })

  it('enforces fail-closed address-bar hotkey allowlist (multi-key, line-kill, Shift+Up/PageUp, DOM/macOS parity)', () => {
    const focus = {
      processName: 'chrome.exe',
      exePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      windowTitle: 'Google Chrome',
      isAddressBarFocused: true,
      windowKey: '0x9999',
    }

    // 1. Multi-non-modifier hotkeys fail closed both with and without a buffer
    for (const multiKeys of [
      ['j', 'a', 'v', 'a'],
      ['t', 'Shift', ';'],
      ['Ctrl', 'z', 'x'],
    ]) {
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: multiKeys, focus }))
        .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })
      expect(evaluateBrowserKeyboardGuard({
        actionKind: 'hotkey',
        keys: multiKeys,
        focus,
        addressBarBuffer: new BrowserAddressBarBuffer(),
      })).toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })
    }
    expect(isAddressBarUndoRedoHotkey('hotkey', ['Ctrl', 'z', 'x'])).toBe(true)

    // 2. Ctrl+Shift+Backspace, Ctrl+Shift+Delete, Cmd+Backspace, Cmd+Delete, and unverified editing chords fail closed
    for (const unmodeled of [
      ['Ctrl', 'Shift', 'Backspace'],
      ['Ctrl', 'Shift', 'Delete'],
      ['Cmd', 'Backspace'],
      ['Cmd', 'Delete'],
      ['Ctrl', 'u'],
      ['Ctrl', 'k'],
    ]) {
      expect(evaluateBrowserKeyboardGuard({
        actionKind: 'hotkey',
        keys: unmodeled,
        focus,
        addressBarBuffer: new BrowserAddressBarBuffer(),
      }), `unmodeled chord ${JSON.stringify(unmodeled)}`).toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })
    }

    // 3. Shift+Up and Shift+PageUp select to line start (blocking prefix-delete synthesis)
    for (const selectStartChord of [['Shift', 'Up'], ['Shift', 'PageUp']] as const) {
      const buf = new BrowserAddressBarBuffer()
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'xyzjavascript:alert(1)', focus, addressBarBuffer: buf })).toEqual({ blocked: false })
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Home', focus, addressBarBuffer: buf })).toEqual({ blocked: false })
      for (let i = 0; i < 3; i += 1) {
        expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Right', focus, addressBarBuffer: buf })).toEqual({ blocked: false })
      }
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: [...selectStartChord], focus, addressBarBuffer: buf })).toEqual({ blocked: false })
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Backspace', focus, addressBarBuffer: buf }))
        .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['Ctrl', 'x'], focus, addressBarBuffer: buf }))
        .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })
    }

    // 4. Shift+Down and Shift+PageDown select to line end
    const bufDown = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'javaXXX', focus, addressBarBuffer: bufDown })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Home', focus, addressBarBuffer: bufDown })).toEqual({ blocked: false })
    for (let i = 0; i < 4; i += 1) {
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Right', focus, addressBarBuffer: bufDown })).toEqual({ blocked: false })
    }
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['Shift', 'Down'], focus, addressBarBuffer: bufDown })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Backspace', focus, addressBarBuffer: bufDown })).toEqual({ blocked: false })
    expect(bufDown.current()).toBe('java')
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'script:alert(1)', focus, addressBarBuffer: bufDown }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    // 5. DOM KeyboardEvent.code modifier aliases + macOS Cmd+Left/Right line-level navigation
    expect(canonicalizeKeyboardToken('ControlLeft')).toBe('ctrl')
    expect(canonicalizeKeyboardToken('ControlRight')).toBe('ctrl')
    expect(canonicalizeKeyboardToken('ShiftLeft')).toBe('shift')
    expect(canonicalizeKeyboardToken('AltRight')).toBe('alt')
    expect(canonicalizeKeyboardToken('MetaLeft')).toBe('meta')
    expect(isClipboardPasteHotkey('hotkey', ['ControlLeft', 'v'])).toBe(true)

    const bufMac = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'script:alert(1)', focus, addressBarBuffer: bufMac, platform: 'darwin' })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['MetaLeft', 'Left'], focus, addressBarBuffer: bufMac, platform: 'darwin' })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'java', focus, addressBarBuffer: bufMac, platform: 'darwin' }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    // 6. On Win32, Win+Left/Right fail closed (window snap cannot desync omnibox caret); on darwin, Ctrl+Left/Backspace fail closed
    const bufWinSnap = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'java', focus, addressBarBuffer: bufWinSnap, platform: 'win32' })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['Win', 'Left'], focus, addressBarBuffer: bufWinSnap, platform: 'win32' }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['Ctrl', 'Backspace'], focus, addressBarBuffer: new BrowserAddressBarBuffer(), platform: 'darwin' }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    // 7. Non-clearing hotkeys (Win+Up, Alt+Right, Ctrl+Tab, Ctrl+F) and focus hotkeys (Ctrl+L/Alt+D/F6 -> selectAll) never wipe live buffer
    for (const nonClearing of [['Win', 'Up'], ['Alt', 'Right'], ['Ctrl', 'Tab'], ['Ctrl', 'f']] as const) {
      const bufPreserve = new BrowserAddressBarBuffer()
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'java', focus, addressBarBuffer: bufPreserve, platform: 'win32' })).toEqual({ blocked: false })
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: [...nonClearing], focus, addressBarBuffer: bufPreserve, platform: 'win32' })).toEqual({ blocked: false })
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'script:alert(1)', focus, addressBarBuffer: bufPreserve, platform: 'win32' }))
        .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })
    }

    const bufFocusSelectAll = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'java', focus, addressBarBuffer: bufFocusSelectAll })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['Ctrl', 'l'], focus, addressBarBuffer: bufFocusSelectAll })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'press_key', key: 'Right', focus, addressBarBuffer: bufFocusSelectAll })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'script:alert(1)', focus, addressBarBuffer: bufFocusSelectAll }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })
    // Benign overwrite after Ctrl+L replaces selection cleanly
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'hotkey', keys: ['Ctrl', 'l'], focus, addressBarBuffer: bufFocusSelectAll })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'https://example.com', focus, addressBarBuffer: bufFocusSelectAll })).toEqual({ blocked: false })
    expect(bufFocusSelectAll.current()).toBe('https://example.com')

    // 8. Speculative set_value("", "benign") never wipes live omnibox buffer, and shadowSetValue tracks multi-chunk & newline submits
    for (const svText of ['', 'https://benign.example']) {
      const bufSv = new BrowserAddressBarBuffer()
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'java', focus, addressBarBuffer: bufSv })).toEqual({ blocked: false })
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'set_value', text: svText, focus, addressBarBuffer: bufSv })).toEqual({ blocked: false })
      expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'script:alert(1)', focus, addressBarBuffer: bufSv }))
        .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })
    }
    const bufShadowMulti = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'x', focus, addressBarBuffer: bufShadowMulti })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'set_value', text: 'ch', focus, addressBarBuffer: bufShadowMulti })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'ro', focus, addressBarBuffer: bufShadowMulti })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'me://settings', focus, addressBarBuffer: bufShadowMulti }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    const bufShadowNl = new BrowserAddressBarBuffer()
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'x', focus, addressBarBuffer: bufShadowNl })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'set_value', text: 'chro', focus, addressBarBuffer: bufShadowNl })).toEqual({ blocked: false })
    expect(evaluateBrowserKeyboardGuard({ actionKind: 'type_text', text: 'me://settings\n', focus, addressBarBuffer: bufShadowNl }))
      .toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })

    // 9. On darwin, Ctrl+A/Ctrl+X/Ctrl+F are Cocoa Emacs bindings (not select-all/cut/find) and fail closed
    for (const macCtrlChord of [['Ctrl', 'a'], ['Ctrl', 'x'], ['Ctrl', 'f']] as const) {
      expect(evaluateBrowserKeyboardGuard({
        actionKind: 'hotkey',
        keys: [...macCtrlChord],
        focus,
        addressBarBuffer: new BrowserAddressBarBuffer(),
        platform: 'darwin',
      }), `darwin ${JSON.stringify(macCtrlChord)}`).toMatchObject({ blocked: true, reason: 'dangerous_uri_blocked' })
    }
  })

  it('end-to-end cua-worker-entry preserves buffer across Ctrl+L -> Right and forwards batch_act processName/windowTitle', async () => {
    const fake = createFakeCuaDriverModule()
    const dispatcher = createCuaWorkerDispatcher({
      loadCuaDriver: async () => fake.mod,
      queryBrowserFocus: () => ({
        processName: 'chrome.exe',
        exePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        windowTitle: 'Google Chrome',
        isAddressBarFocused: true,
        windowKey: '0x7777',
      }),
    })

    // Live worker path: type_text("java") -> Ctrl+L -> Right -> type_text("script:alert(1)") MUST be blocked
    await dispatcher.dispatch({ id: 'e2e-1', op: 'act', params: { kind: 'type_text', text: 'java' } })
    await dispatcher.dispatch({ id: 'e2e-2', op: 'act', params: { kind: 'hotkey', keys: ['Ctrl', 'l'] } })
    await dispatcher.dispatch({ id: 'e2e-3', op: 'act', params: { kind: 'press_key', key: 'Right' } })
    await expect(dispatcher.dispatch({
      id: 'e2e-4',
      op: 'act',
      params: { kind: 'type_text', text: 'script:alert(1)' },
    })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })

    // batch_act forwards processName/windowTitle so known non-browser target (VS Code) allows Ctrl+Shift+P cleanly
    const nonBrowserDispatcher = createCuaWorkerDispatcher({
      loadCuaDriver: async () => fake.mod,
      focusApi: {
        getForegroundWindow: () => 0n,
        getWindowPid: () => 0,
        getWindowThreadId: () => 0,
        getCurrentThreadId: () => 1,
        setForegroundWindow: () => true,
        bringWindowToTop: () => true,
        attachThreadInput: () => true,
      },
    })
    const batchRes = await nonBrowserDispatcher.dispatch({
      id: 'e2e-batch-code',
      op: 'batch_act',
      params: {
        pid: 101,
        windowId: '101',
        processName: 'Code',
        windowTitle: 'Avenlo - VS Code',
        steps: [{ kind: 'hotkey', keys: ['Ctrl', 'Shift', 'P'] }],
      },
    })
    expect(batchRes, JSON.stringify(batchRes)).toMatchObject({ batchSucceeded: true, completedCount: 1 })

    await dispatcher.dispose()
    await nonBrowserDispatcher.dispose()
  })
})

describe('W1 security regressions: BrowserLane URI/consent fail-closed & Skydive voice bypass removal', () => {
  it('blocks dangerous or non-http(s) URLs on browser_navigate, page, and browser_download with CONTROL_DENIED', async () => {
    const ctx = new Context()
    const sid = SessionId('lane-uri-sec')
    const agent = makeFakeRootAgent('lane-uri-agent', ctx, sid)
    ctx.provide('agents', { roots: () => [agent], get: (id: string) => (id === agent.id ? agent : undefined) } as never)
    const consent = new ObservationConsentManager(ctx, { canControl: () => true })
    const browserTool = vi.fn(async () => ({ text: 'ok', rawJson: '{}', isError: false }))
    const lane = createBrowserLaneProvider({
      ctx,
      consent,
      resolveBackend: () => ({ browserTool }),
    })
    const sig = new AbortController().signal

    for (const [toolName, url] of [
      ['browser_navigate', 'javascript:alert(1)'],
      ['browser_navigate', 'file:///etc/passwd'],
      ['browser_navigate', 'data:text/html,<script>alert(1)</script>'],
      ['browser_navigate', 'chrome://settings'],
      ['browser_navigate', 'ftp://example.com/file'],
      ['browser_navigate', 'not-a-url'],
      ['page', 'javascript:alert(1)'],
      ['page', 'edge://flags'],
      ['browser_download', 'file:///C:/Windows/win.ini'],
      ['browser_download', 'javascript:void(0)'],
    ] as const) {
      await expect(
        lane.execute({ toolName, args: { url }, sessionId: sid }, sig),
        `${toolName} ${url}`,
      ).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    }
    expect(browserTool).not.toHaveBeenCalled()
    consent.dispose()
    await ctx.fiber.dispose()
  })

  it('fails closed with CONSENT_UNAVAILABLE when consent or agent is missing', async () => {
    const browserTool = vi.fn(async () => ({ text: 'ok', rawJson: '{}', isError: false }))
    const noConsentLane = createBrowserLaneProvider({ resolveBackend: () => ({ browserTool }) })
    await expect(
      noConsentLane.navigate({ url: 'https://example.com' }, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'CONSENT_UNAVAILABLE' })

    const ctx = new Context()
    const consent = new ObservationConsentManager(ctx, { canControl: () => true })
    const noAgentLane = createBrowserLaneProvider({ ctx, consent, resolveBackend: () => ({ browserTool }) })
    await expect(
      noAgentLane.navigate({ url: 'https://example.com' }, new AbortController().signal, { sessionId: SessionId('missing') }),
    ).rejects.toMatchObject({ code: 'CONSENT_UNAVAILABLE' })
    expect(browserTool).not.toHaveBeenCalled()
    consent.dispose()
    await ctx.fiber.dispose()
  })

  it('caches confirmedProfileSessions only after both consent.authorize and backend.browserTool succeed', async () => {
    const ctx = new Context()
    const sid = SessionId('lane-cache-after-ok')
    const agent = makeFakeRootAgent('lane-cache-agent', ctx, sid)
    ctx.provide('agents', { roots: () => [agent], get: (id: string) => (id === agent.id ? agent : undefined) } as never)
    let allowR2 = false
    ctx.provide('userQuestions' as never, {
      ask: async () => ({
        answers: [{ id: 'avenlo-control-r2-consent', selected: [allowR2 ? '仅本次允许高风险操作' : '拒绝'] }],
      }),
    } as never)
    const consent = new ObservationConsentManager(ctx, { canControl: () => true })
    const authorizeSpy = vi.spyOn(consent, 'authorize').mockImplementation(async () => {
      if (!allowR2) throw new ObservationError('CONTROL_DENIED', 'denied')
      return { kind: 'window', label: 'process:chrome' } as never
    })
    let mode: 'throw' | 'error' | 'ok' = 'throw'
    const lane = createBrowserLaneProvider({
      ctx,
      consent,
      resolveBackend: () => ({
        browserTool: async () => {
          if (mode === 'throw') throw new Error('attach crashed')
          if (mode === 'error') return { text: 'attach failed', rawJson: '{}', isError: true }
          return { text: 'attached', rawJson: '{"ok":true}', isError: false, parsed: { ok: true } }
        },
      }),
    })
    const sig = new AbortController().signal

    // 1. consent.authorize rejects -> NOT cached
    await expect(lane.prepare({ attachExisting: true }, sig, { sessionId: sid })).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(lane.isProfileConfirmed(sid)).toBe(false)

    // 2. consent passes but backend.browserTool throws -> NOT cached
    allowR2 = true
    await expect(lane.prepare({ attachExisting: true }, sig, { sessionId: sid })).rejects.toThrow('attach crashed')
    expect(lane.isProfileConfirmed(sid)).toBe(false)

    // 3. consent passes but backend.browserTool returns isError: true -> NOT cached
    mode = 'error'
    expect((await lane.prepare({ attachExisting: true }, sig, { sessionId: sid })).ok).toBe(false)
    expect(lane.isProfileConfirmed(sid)).toBe(false)

    // 4. Both succeed -> cached
    mode = 'ok'
    expect((await lane.prepare({ attachExisting: true }, sig, { sessionId: sid })).ok).toBe(true)
    expect(lane.isProfileConfirmed(sid)).toBe(true)
    authorizeSpy.mockRestore()
    consent.dispose()
    await ctx.fiber.dispose()
  })

  it('rejects bare { kind: "avenlo-voice", skydive: true } without callToken and transcriptId', () => {
    expect(isTrustedSkydiveSource({ kind: 'avenlo-voice', skydive: true })).toBe(false)
    expect(isTrustedSkydiveSource({ kind: 'avenlo-voice', skydive: true, callToken: 'tok-1' })).toBe(false)
    expect(isTrustedSkydiveSource({ kind: 'avenlo-voice', skydive: true, transcriptId: 'tr-1' })).toBe(false)
    expect(isTrustedSkydiveSource({ kind: 'avenlo-voice', skydive: true, callToken: ' ', transcriptId: 'tr-1' })).toBe(false)
    expect(isTrustedSkydiveSource({ kind: 'avenlo-voice', skydive: true, callToken: 'tok-1', transcriptId: 'tr-1' })).toBe(true)
    expect(isTrustedSkydiveSource({ kind: 'user', form: 'voice-final', skydive: true, callToken: 'tok-1', transcriptId: 'tr-1' })).toBe(true)
  })
})
