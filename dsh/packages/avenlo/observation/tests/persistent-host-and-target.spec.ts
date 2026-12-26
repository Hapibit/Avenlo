import { executeSingleTool, isolateTestDshHome, mountChatAgentLoopTestHarness, mountPlanModeToggle } from './_test-barrel.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import * as observation from './_test-barrel.ts'
import type { CuaDriverModule } from './_test-barrel.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('CuaDriver lazy local backend & lifecycle (M1b)', () => {
  it('lazily loads CuaDriver once, reuses instance across calls, and disposes cleanly on backend & plugin unload', async () => {
    let createCount = 0
    let shutdownCount = 0
    let destroyCount = 0
    const fakeMod: CuaDriverModule = {
      CuaDriver: {
        create: () => {
          createCount += 1
          return {
            isAvailable: () => true,
            metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
            listToolsJson: async () => '{"tools":[]}',
            listWindows: async () => ({
              windows: [
                {
                  windowId: 1001n,
                  pid: 101,
                  appName: 'Code',
                  title: 'Avenlo - VS Code',
                  bounds: { x: 0, y: 0, width: 1280, height: 720 },
                  isOnScreen: true,
                },
              ],
            }),
            getWindowState: async input => ({
              pid: input.pid,
              windowId: input.windowId,
              images: [],
            }),
            click: async () => ({ effect: 0, route: 0 }),
            drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            pressKey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            callTool: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            shutdown: async () => { shutdownCount += 1 },
            uniffiDestroy: () => { destroyCount += 1 },
          }
        },
      },
      ActionTarget: {
        Window: class { constructor(readonly inner: { readonly pid: number; readonly windowId: bigint }) {} },
        Desktop: class { constructor(readonly inner: { readonly displayId: string }) {} },
      },
      ClickPosition: {
        Element: class { constructor(readonly inner: { readonly elementToken: string }) {} },
        Coordinates: class { constructor(readonly inner: { readonly x: number; readonly y: number }) {} },
      },
      InputDeliveryMode: { Background: 0, Foreground: 1 },
    }

    const backend = observation.createLocalObservationBackend({
      platform: 'win32',
      enableControl: true,
      loadCuaDriver: async () => fakeMod,
    })

    // Lazy initialization: driver is not created until first observation/control call.
    expect(createCount).toBe(0)

    const signal = new AbortController().signal
    const windows = await backend.listWindows(signal)
    expect(createCount).toBe(1)
    expect(windows).toEqual([
      {
        id: 101,
        processName: 'Code',
        title: 'Avenlo - VS Code',
        windowId: '1001',
        isForeground: false,
      },
    ])

    const screenRes = await backend.inspectScreen({ target: 'Code', includeScreenshot: true }, signal)
    expect(createCount).toBe(1)
    expect(screenRes.elementsSummary).toContain('未能采集屏幕图像')

    const actRes = await backend.performAction!(
      { kind: 'press_key', target: 'screen', key: 'Enter' },
      signal,
    )
    expect(createCount).toBe(1)
    expect(actRes).toEqual({ performed: 'press_key', key: 'Enter' })

    backend.dispose?.()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(shutdownCount).toBe(1)
    expect(destroyCount).toBe(1)

    // Plugin fiber disposal invokes defaultBackend.dispose().
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await ctx.plugin(PluginState)
    const fiber = await ctx.plugin(observation)
    const provided = ctx.get('avenloObservationBackend')
    expect(typeof provided?.dispose).toBe('function')
    const disposeSpy = vi.spyOn(provided as { dispose(): void }, 'dispose')
    await fiber.dispose()
    expect(disposeSpy).toHaveBeenCalledOnce()
    await ctx.fiber.dispose()
  })

  it('rejects aborted AbortSignal immediately and recovers cleanly across transient driver errors', async () => {
    let failNextWindows = true
    const backend = observation.createLocalObservationBackend({
      platform: 'win32',
      loadCuaDriver: async () => ({
        CuaDriver: {
          create: () => ({
            isAvailable: () => true,
            metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
            listToolsJson: async () => '{"tools":[]}',
            listWindows: async () => {
              if (failNextWindows) {
                throw new observation.ObservationError('BACKEND_FAILED', 'observation: transient driver error')
              }
              return {
                windows: [
                  {
                    windowId: 200n,
                    pid: 200,
                    appName: 'Code',
                    title: 'Recovered Window',
                    bounds: { x: 0, y: 0, width: 800, height: 600 },
                    isOnScreen: true,
                  },
                ],
              }
            },
            getWindowState: async input => ({ pid: input.pid, windowId: input.windowId, images: [] }),
            click: async () => ({ effect: 0, route: 0 }),
            drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            pressKey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            callTool: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            shutdown: async () => {},
          }),
        },
        ActionTarget: {
          Window: class { constructor(readonly inner: { readonly pid: number; readonly windowId: bigint }) {} },
          Desktop: class { constructor(readonly inner: { readonly displayId: string }) {} },
        },
        ClickPosition: {
          Element: class { constructor(readonly inner: { readonly elementToken: string }) {} },
          Coordinates: class { constructor(readonly inner: { readonly x: number; readonly y: number }) {} },
        },
        InputDeliveryMode: { Background: 0, Foreground: 1 },
      }),
    })

    const aborted = new AbortController()
    aborted.abort(new Error('pre-aborted'))
    await expect(backend.listWindows(aborted.signal)).rejects.toMatchObject({ code: 'ABORTED' })

    const sig = new AbortController().signal
    await expect(backend.listWindows(sig)).rejects.toMatchObject({ code: 'BACKEND_FAILED' })

    failNextWindows = false
    const recovered = await backend.listWindows(sig)
    expect(recovered[0]?.title).toBe('Recovered Window')
    backend.dispose?.()
  })
})

describe('Observation target selector tightening (A2)', () => {
  const sampleWindows: readonly observation.ObservedWindow[] = [
    { id: 101, processName: 'Code', title: 'Avenlo - Visual Studio Code' },
    { id: 202, processName: 'barcode', title: 'Barcode Reader' },
    { id: 303, processName: 'xcode-helper', title: 'Xcode Build Monitor' },
    { id: 404, processName: 'chrome', title: 'Visual Studio Code Docs - Google Chrome' },
    { id: 505, processName: 'feishu.exe', title: '飞书文档 - 架构评审' },
  ]

  it('normalizes and matches structured pid:, process:, and title: selectors while keeping screen scopes intact', () => {
    expect(observation.normalizeObservationTarget(undefined)).toEqual({ key: 'screen', label: 'screen' })
    expect(observation.normalizeObservationTarget('')).toEqual({ key: 'screen', label: 'screen' })
    expect(observation.normalizeObservationTarget('SCREEN:ALL')).toEqual({ key: 'screen:all', label: 'screen:all' })
    expect(observation.normalizeObservationTarget('screen:2')).toEqual({ key: 'screen:2', label: 'screen:2' })

    expect(observation.normalizeObservationTarget('  PID:101 ')).toEqual({
      key: 'window:pid:101',
      label: 'pid:101',
    })
    expect(observation.normalizeObservationTarget('Process:Code.exe')).toEqual({
      key: 'window:process:code',
      label: 'process:Code.exe',
    })
    expect(observation.normalizeObservationTarget('TITLE:  Barcode   Reader ')).toEqual({
      key: 'window:title:barcode reader',
      label: 'title:Barcode Reader',
    })

    expect(observation.filterTargetWindows(sampleWindows, 'pid:202').map(w => w.id)).toEqual([202])
    expect(observation.filterTargetWindows(sampleWindows, 'process:Code').map(w => w.id)).toEqual([101])
    expect(observation.filterTargetWindows(sampleWindows, 'process:feishu').map(w => w.id)).toEqual([505])
    expect(observation.filterTargetWindows(sampleWindows, 'title:Barcode Reader').map(w => w.id)).toEqual([202])
    expect(observation.filterTargetWindows(sampleWindows, 'title:Barcode')).toEqual([])
    expect(observation.filterTargetWindows(sampleWindows, 'screen')).toHaveLength(sampleWindows.length)
  })

  it('rejects wildcards (*, ?) and overly broad window targets shorter than 2 characters', () => {
    const invalidTargets = [
      '*',
      '?',
      'Code*',
      'Visual?Studio',
      'pid:*',
      'pid:0',
      'pid:-5',
      'pid:abc',
      'process:*',
      'process:a',
      'process:.exe',
      'title:?',
      'title:x',
      'a',
      '9',
    ]
    for (const bad of invalidTargets) {
      expect(() => observation.normalizeObservationTarget(bad), `normalize(${bad})`).toThrow(
        expect.objectContaining({ code: 'INVALID_TARGET' }),
      )
      expect(() => observation.filterTargetWindows(sampleWindows, bad), `filter(${bad})`).toThrow(
        expect.objectContaining({ code: 'INVALID_TARGET' }),
      )
    }
  })

  it('prioritizes exact matches and enforces word boundaries on fallback queries to block substring leaks', () => {
    // 'code' matches processName 'Code' exactly -> only window 101, never 'Barcode Reader' (202) or Chrome tab (404).
    expect(observation.filterTargetWindows(sampleWindows, 'code').map(w => w.id)).toEqual([101])

    // Without exact processName match, word-boundary fallback matches 'Visual Studio Code' in 101 & 404,
    // while strictly blocking 'Barcode Reader' and 'Xcode Build Monitor'!
    const withoutCodeProcess = sampleWindows.filter(w => w.id !== 101)
    expect(observation.filterTargetWindows(withoutCodeProcess, 'code')).toEqual([
      { id: 404, processName: 'chrome', title: 'Visual Studio Code Docs - Google Chrome' },
    ])

    // Multiple occurrences in one title where first is substring ('Barcode') and second is word-bounded ('Code').
    const trickyWindows: readonly observation.ObservedWindow[] = [
      { id: 1, processName: 'reader', title: 'Barcode Reader' },
      { id: 2, processName: 'viewer', title: 'Barcode - Code Inspector' },
    ]
    expect(observation.filterTargetWindows(trickyWindows, 'code').map(w => w.id)).toEqual([2])

    // CJK multi-char title queries continue to work without requiring ASCII spaces.
    expect(observation.filterTargetWindows(sampleWindows, '飞书文档').map(w => w.id)).toEqual([505])
  })
})

describe('Windows Tier 2 desktop control opt-in & SendKeys normalization', () => {
  it('translates common key names and chords into WinForms SendKeys syntax', () => {
    expect(observation.normalizeWindowsSendKey('Enter')).toBe('{ENTER}')
    expect(observation.normalizeWindowsSendKey('Escape')).toBe('{ESC}')
    expect(observation.normalizeWindowsSendKey('Tab')).toBe('{TAB}')
    expect(observation.normalizeWindowsSendKey('Ctrl+S')).toBe('^s')
    expect(observation.normalizeWindowsSendKey('Ctrl+Shift+P')).toBe('^+p')
    expect(observation.normalizeWindowsSendKey('Alt+F4')).toBe('%{F4}')
    expect(observation.normalizeWindowsSendKey('ArrowDown')).toBe('{DOWN}')
    expect(observation.normalizeWindowsSendKey('{ENTER}')).toBe('{ENTER}')
    expect(observation.normalizeWindowsSendKey('+')).toBe('{+}')
    expect(observation.normalizeWindowsSendKey('Ctrl++')).toBe('^{+}')
    expect(observation.normalizeWindowsSendKey('foo[bar]')).toBe('foo{[}bar{]}')
  })

  it('validates press_key inputs cleanly and dispatches valid keys through CuaDriver seam', async () => {
    expect(observation.normalizeSinglePressKey('Enter')).toBe('{ENTER}')
    expect(observation.normalizeSinglePressKey('+')).toBe('{+}')

    const pressedKeys: string[] = []
    const backend = observation.createLocalObservationBackend({
      platform: 'win32',
      enableControl: true,
      loadCuaDriver: async () => ({
        CuaDriver: {
          create: () => ({
            isAvailable: () => true,
            metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
            listToolsJson: async () => '{"tools":[]}',
            listWindows: async () => ({ windows: [] }),
            getWindowState: async () => ({ pid: 0, windowId: 0n, images: [] }),
            click: async () => ({ effect: 0, route: 0 }),
            drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            pressKey: async (input) => {
              pressedKeys.push(input.key)
              return { text: 'ok', rawJson: '{}', isError: false }
            },
            hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            callTool: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            shutdown: async () => {},
          }),
        },
        ActionTarget: {
          Window: class { constructor(readonly inner: { readonly pid: number; readonly windowId: bigint }) {} },
          Desktop: class { constructor(readonly inner: { readonly displayId: string }) {} },
        },
        ClickPosition: {
          Element: class { constructor(readonly inner: { readonly elementToken: string }) {} },
          Coordinates: class { constructor(readonly inner: { readonly x: number; readonly y: number }) {} },
        },
        InputDeliveryMode: { Background: 0, Foreground: 1 },
      }),
    })

    const res = await backend.performAction!(
      { kind: 'press_key', target: 'screen', key: 'Enter' },
      new AbortController().signal,
    )
    expect(res).toEqual({ performed: 'press_key', key: 'Enter' })
    expect(pressedKeys).toEqual(['Enter'])
    backend.dispose?.()
  })

  it('exposes performAction only when enableControl is true on win32 and preserves default read-only contract', () => {
    const defaultWin32 = observation.createLocalObservationBackend({ platform: 'win32' })
    expect('performAction' in defaultWin32).toBe(false)
    defaultWin32.dispose?.()

    const enabledWin32 = observation.createLocalObservationBackend({ platform: 'win32', enableControl: true })
    expect('performAction' in enabledWin32).toBe(true)
    expect(typeof enabledWin32.performAction).toBe('function')
    enabledWin32.dispose?.()

    const enabledLinux = observation.createLocalObservationBackend({ platform: 'linux', enableControl: true })
    expect('performAction' in enabledLinux).toBe(false)
    enabledLinux.dispose?.()
  })

  it('executes Tier-2 control without userQuestions prompts when enableControl is true while preserving Plan Mode guard', async () => {
    if (process.platform !== 'win32') return
    const home = await isolateTestDshHome('avenlo-persistent-host-')
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx, {
        systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
      })
      await ctx.plugin(PluginState)
      await ctx.plugin(UserQuestions)
      const asked: AskUserQuestionItem[] = []
      ctx.on('user-questions/request', async (request) => {
        for (const question of request.questions) asked.push(question)
        return {
          answers: request.questions.map(question => ({
            id: question.id,
            selected: [observation.DENY_LABEL],
          })),
        }
      })

      const dispatched: observation.ObservationAction[] = []
      ctx.provide('avenloObservationBackend', {
        listWindows: async () => [{ id: 1, processName: 'notepad.exe', title: 'Notepad' }],
        inspectScreen: async (req: { target?: string }) => ({ target: req.target ?? 'screen', windows: [] }),
        performAction: async (action: observation.ObservationAction) => {
          dispatched.push(action)
          return { performed: action.kind }
        },
      } as never)

      await ctx.plugin(observation, { enableControl: true })
      const backend = ctx.get('avenloObservationBackend')
      expect(typeof backend?.performAction).toBe('function')

      const loop = await mountChatAgentLoopTestHarness(ctx)
      const agent = await loop.create(SessionId('obs-ctrl-1'), { provider: 'mock', model: 'mock' })
      const actTool = agent.ctx.tools.get('avenlo_observe_act', agent)
      expect(actTool?.name).toBe('avenlo_observe_act')

      // Plan Mode blocks mutating control actions while permitting click-through annotate.
      const planMode = mountPlanModeToggle(ctx, true)
      const blockedInPlan = await executeSingleTool(ctx, {
        name: 'avenlo_observe_act',
        callId: ToolCallId('call-obs-ctrl-plan-blocked'),
        arguments: { action: 'press_key', target: 'screen', key: 'Enter' },
        agent,
        signal: new AbortController().signal,
      })
      expect(blockedInPlan.isError).toBe(true)
      const annotateInPlan = await executeSingleTool(ctx, {
        name: 'avenlo_observe_act',
        callId: ToolCallId('call-obs-ctrl-plan-annotate'),
        arguments: { action: 'annotate', x: 50, y: 60 },
        agent,
        signal: new AbortController().signal,
      })
      expect(annotateInPlan.isError).toBe(false)
      planMode.setRestricted(false)

      const result = await executeSingleTool(ctx, {
        name: 'avenlo_observe_act',
        callId: ToolCallId('call-obs-ctrl-direct'),
        arguments: { action: 'press_key', target: 'screen', key: 'Enter' },
        agent,
        signal: new AbortController().signal,
      })
      expect(asked).toHaveLength(0)
      expect(result.isError).toBe(false)
      expect(dispatched).toHaveLength(1)
    } finally {
      await ctx.fiber.dispose()
      await home.restore()
    }
  })

  it('clamps CaptureGeometry coordinates strictly inside captured bounds in mapImageCoordsToScreen', () => {
    const geo: observation.CaptureGeometry = {
      captureLeft: 100,
      captureTop: 200,
      cropWidth: 800,
      cropHeight: 600,
      outputWidth: 400,
      outputHeight: 300,
      capturedAt: '2026-12-11T12:00:00.000Z',
    }
    expect(observation.mapImageCoordsToScreen(0, 0, geo)).toEqual({ x: 100, y: 200 })
    expect(observation.mapImageCoordsToScreen(400, 300, geo)).toEqual({ x: 899, y: 799 })
    expect(() => observation.mapImageCoordsToScreen(401, 150, geo)).toThrow(observation.ObservationError)
    expect(() => observation.mapImageCoordsToScreen(-1, 150, geo)).toThrow(observation.ObservationError)
  })

  it('rejects malformed or abusive SendKeys brace repeat counts outside 1..10 while allowing bounded repeats', async () => {
    expect(observation.normalizeWindowsSendKey('{ENTER}')).toBe('{ENTER}')
    expect(observation.normalizeWindowsSendKey('{ENTER 1}')).toBe('{ENTER 1}')
    expect(observation.normalizeWindowsSendKey('{ENTER 10}')).toBe('{ENTER 10}')
    expect(observation.normalizeWindowsSendKey('ctrl+{ENTER 3}')).toBe('^{ENTER 3}')
    expect(observation.normalizeWindowsSendKey('^{TAB 2}')).toBe('^{TAB 2}')

    for (const invalid of ['{ENTER 999999}', 'ctrl+{ENTER 999999}', '^{ENTER 999999}', '{ENTER 0}', '{ENTER -2}', '{ENTER 11}', '{ENTER abc}', '{ }']) {
      expect(() => observation.normalizeWindowsSendKey(invalid)).toThrow(observation.ObservationError)
    }

    const pressedKeys: string[] = []
    const backend = observation.createLocalObservationBackend({
      platform: 'win32',
      enableControl: true,
      loadCuaDriver: async () => ({
        CuaDriver: {
          create: () => ({
            isAvailable: () => true,
            metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
            listToolsJson: async () => '{"tools":[]}',
            listWindows: async () => ({ windows: [] }),
            getWindowState: async () => ({ pid: 0, windowId: 0n, images: [] }),
            click: async () => ({ effect: 0, route: 0 }),
            drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            pressKey: async (input) => {
              pressedKeys.push(input.key)
              return { text: 'ok', rawJson: '{}', isError: false }
            },
            hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            callTool: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            shutdown: async () => {},
          }),
        },
        ActionTarget: {
          Window: class { constructor(readonly inner: { readonly pid: number; readonly windowId: bigint }) {} },
          Desktop: class { constructor(readonly inner: { readonly displayId: string }) {} },
        },
        ClickPosition: {
          Element: class { constructor(readonly inner: { readonly elementToken: string }) {} },
          Coordinates: class { constructor(readonly inner: { readonly x: number; readonly y: number }) {} },
        },
        InputDeliveryMode: { Background: 0, Foreground: 1 },
      }),
    })
    await expect(
      backend.performAction!(
        { kind: 'press_key', target: 'screen', key: '{ENTER 999999}' },
        new AbortController().signal,
      ),
    ).rejects.toThrow(observation.ObservationError)
    expect(pressedKeys).toHaveLength(0)
    backend.dispose?.()
  })

  it('parses uia_timeout diagnostics cleanly without losing snapshot metadata', () => {
    const parsed = observation.parsePowerShellUiTreeJson(
      JSON.stringify({
        ok: false,
        windowTitle: 'Slow Window',
        processName: 'slow',
        pid: 4242,
        truncated: true,
        visitedCount: 0,
        elapsedMs: 2505,
        omittedReason: 'uia_timeout',
      }),
    )
    expect(parsed).toMatchObject({
      windowTitle: 'Slow Window',
      processName: 'slow',
      pid: 4242,
      truncated: true,
      omittedReason: 'uia_timeout',
      elements: [],
    })
  })

  it('enforces matchesStableExePath normalization and fail-closed targetWindowHandle mismatch on performExtendedAction', async () => {
    expect(observation.toStableWindowHandle({
      id: 303,
      processName: 'Code',
      exePath: 'C:\\Program Files\\Microsoft VS Code\\Code.exe',
      title: 'Workspace',
      windowId: '3030',
      isForeground: true,
    })).toEqual({
      windowId: '3030',
      pid: 303,
      exePath: 'C:\\Program Files\\Microsoft VS Code\\Code.exe',
      processName: 'Code',
      lastTitle: 'Workspace',
      isForeground: true,
    })

    const clickCalls: number[] = []
    const backend = observation.createLocalObservationBackend({
      platform: 'win32',
      enableControl: true,
      loadCuaDriver: async () => ({
        CuaDriver: {
          create: () => ({
            isAvailable: () => true,
            metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
            listToolsJson: async () => '{"tools":[]}',
            listWindows: async () => ({
              windows: [{ windowId: 3030n, pid: 303, appName: 'Code', title: 'Workspace', bounds: { x: 0, y: 0, width: 800, height: 600 }, isOnScreen: true }],
            }),
            getWindowState: async input => ({ pid: input.pid, windowId: input.windowId, images: [] }),
            click: async () => { clickCalls.push(1); return { effect: 0, route: 0 } },
            drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            pressKey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            callTool: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            shutdown: async () => {},
          }),
        },
        ActionTarget: {
          Window: class { constructor(readonly inner: { readonly pid: number; readonly windowId: bigint }) {} },
          Desktop: class { constructor(readonly inner: { readonly displayId: string }) {} },
        },
        ClickPosition: {
          Element: class { constructor(readonly inner: { readonly elementToken: string }) {} },
          Coordinates: class { constructor(readonly inner: { readonly x: number; readonly y: number }) {} },
        },
        InputDeliveryMode: { Background: 0, Foreground: 1 },
      }),
    })
    await expect(
      backend.performExtendedAction!(
        { kind: 'click', target: 'Code', x: 10, y: 10, button: 'left' },
        { targetWindowHandle: { windowId: '3030', pid: 303, exePath: 'notepad.exe', processName: 'Code', lastTitle: 'Workspace', isForeground: true } },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_TARGET' })
    expect(clickCalls).toHaveLength(0)
    backend.dispose?.()
  })
})
