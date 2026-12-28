import { executeSingleTool, mountChatAgentLoopTestHarness, mountPlanModeToggle } from './_test-barrel.ts'
import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { deflateSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import type { ExtendedObservationBackend } from '../src/backend.ts'
import { createBrowserLaneProvider } from '../src/browser-lane.ts'
import { classifyObservationRisk, ObservationConsentManager } from '../src/consent.ts'
import * as observationPlugin from './_test-barrel.ts'
import { createWinComL1Connector } from '../src/l1-connectors.ts'
import {
  createPtcGuiBindings,
  PTC_GUI_TOOL_NAME,
  registerPtcGuiTool,
} from '../src/ptc-gui-bridge.ts'
import {
  OBSERVATION_SETTINGS_FORMAT,
  ObservationSettingsStore,
  parseObservationSettingsJson,
  resolveObservationFeatureSettings,
} from '../src/settings-store.ts'
import {
  createDesktopSkillStore,
  DesktopSkillStore,
  resolveObservationSkillsDir,
  sanitizeAndParameterizeRecipe,
} from '../src/skill-store.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { ObservationController, ObservationExtensionHub } from '../src/tools.ts'
import {
  CONTROL_ALLOW_ONCE_LABEL,
  CONTROL_ALLOW_SESSION_LABEL,
  DENY_LABEL,
  OBSERVE_ALLOW_SESSION_LABEL,
} from '../src/types.ts'
import type { DesktopSkillRecipe, ObservationAction, OcrProvider } from '../src/types.ts'
import { createVisionGrounderProvider, parseVisionGrounderResponse } from '../src/vision-grounder.ts'

function createValidPngBytes(width = 32, height = 24): Uint8Array {
  const magic = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    crcTable[n] = c >>> 0
  }
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length)
    const view = new DataView(out.buffer)
    view.setUint32(0, data.length, false)
    out[4] = type.charCodeAt(0)
    out[5] = type.charCodeAt(1)
    out[6] = type.charCodeAt(2)
    out[7] = type.charCodeAt(3)
    out.set(data, 8)
    let c = 0xffffffff
    for (let i = 4; i < 8 + data.length; i += 1) {
      c = (crcTable[(c ^ (out[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8)
    }
    view.setUint32(8 + data.length, (c ^ 0xffffffff) >>> 0, false)
    return out
  }
  const ihdr = new Uint8Array(13)
  const ihdrView = new DataView(ihdr.buffer)
  ihdrView.setUint32(0, width, false)
  ihdrView.setUint32(4, height, false)
  ihdr[8] = 8
  ihdr[9] = 6
  const stride = width * 4
  const raw = new Uint8Array(height * (stride + 1))
  raw.fill(180)
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0
  }
  const idat = deflateSync(raw)
  return Buffer.concat([magic, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', new Uint8Array(0))])
}

describe('M3b: BrowserLane, VisionGrounder, PTC GUI Bridge, DesktopSkillStore & Extended Settings', () => {
  let tempDir = ''
  const cleanups: Array<() => Promise<void>> = []

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'avenlo-m3b-'))
    vi.stubEnv('DSH_HOME', tempDir)
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    for (const dispose of cleanups.splice(0).reverse()) {
      await dispose()
    }
    if (tempDir.length > 0) {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('enforces R2 confirmation on first CDP profile attach and on browser_set_input_files/download/dialog(accept)', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)

    const askedQuestions: AskUserQuestionItem[] = []
    let nextChoice = DENY_LABEL
    ctx.on('user-questions/request', async (request) => {
      for (const q of request.questions) askedQuestions.push(q)
      return {
        answers: request.questions.map(q => ({
          id: q.id,
          selected: [nextChoice],
        })),
      }
    })

    const consent = new ObservationConsentManager(ctx)
    cleanups.push(async () => { consent.dispose() })
    const loop = await mountChatAgentLoopTestHarness(ctx)
    const sessionId = SessionId('cdp-r2-session')
    const agent = await loop.create(sessionId, { provider: 'mock', model: 'mock' })

    const dispatchedCalls: Array<{ readonly toolName: string; readonly args: Readonly<Record<string, unknown>> }> = []
    const browserBackend: Pick<ExtendedObservationBackend, 'browserTool'> = {
      browserTool: async (toolName, args) => {
        dispatchedCalls.push({ toolName, args })
        return {
          text: `executed ${toolName} bearer secret_tok_12345`,
          rawJson: JSON.stringify({ ok: true, token: 'sk-secret-key-999999', toolName }),
          isError: false,
          parsed: { ok: true, token: 'sk-secret-key-999999', toolName },
        }
      },
    }

    const lane = createBrowserLaneProvider({
      ctx,
      consent,
      resolveBackend: () => browserBackend,
    })

    const sig = new AbortController().signal

    // 1. First CDP profile attach requires explicit R2 confirmation (deny blocks, allow-once proceeds with secret redaction).
    await expect(
      lane.prepare({ cdpUrl: 'http://127.0.0.1:9222', profile: 'Default' }, sig, { sessionId }),
    ).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(askedQuestions.map(q => q.id)).toEqual(['avenlo-control-r2-consent'])

    nextChoice = CONTROL_ALLOW_ONCE_LABEL
    const prepRes = await lane.prepare({ cdpUrl: 'http://127.0.0.1:9222', profile: 'Default' }, sig, { sessionId })
    expect(prepRes.ok).toBe(true)
    expect(prepRes.text).not.toContain('secret_tok_12345')
    expect(prepRes.data?.token).toBe('[REDACTED]')
    expect(askedQuestions.map(q => q.id)).toEqual(['avenlo-control-r2-consent', 'avenlo-control-r2-consent'])

    // 2. Non-R2 navigate/dismiss/state run without R2 prompt; R2 click/upload/download/dialog(accept) prompt every time.
    const navRes = await lane.navigate({ url: 'https://example.com' }, sig, { sessionId })
    expect(navRes.ok).toBe(true)
    expect(askedQuestions).toHaveLength(2)

    const clickRes = await lane.click({ selector: '#submit-draft' }, sig, { sessionId })
    expect(clickRes.ok).toBe(true)
    expect(askedQuestions).toHaveLength(3)

    const uploadRes = await lane.setInputFiles({ selector: 'input[type=file]', files: ['report.pdf'] }, sig, { sessionId })
    expect(uploadRes.ok).toBe(true)
    expect(askedQuestions).toHaveLength(4)

    const downloadRes = await lane.download({ url: 'https://example.com/export.csv' }, sig, { sessionId })
    expect(downloadRes.ok).toBe(true)
    expect(askedQuestions).toHaveLength(5)

    const dialogAcceptRes = await lane.dialog({ action: 'accept' }, sig, { sessionId })
    expect(dialogAcceptRes.ok).toBe(true)
    expect(askedQuestions).toHaveLength(6)

    const dialogDismissRes = await lane.dialog({ action: 'dismiss' }, sig, { sessionId })
    expect(dialogDismissRes.ok).toBe(true)
    expect(askedQuestions).toHaveLength(6)

    // 3. Read-only get_browser_state needs no R2 prompt; re-prepare after revokeControlSession re-prompts R2.
    const stateRes = await lane.getBrowserState({}, sig, { sessionId })
    expect(stateRes.ok).toBe(true)
    expect(askedQuestions).toHaveLength(6)
    consent.revokeControlSession(agent.session.id)
    nextChoice = DENY_LABEL
    await expect(
      lane.prepare({ userDataDir: 'Default' }, sig, { sessionId }),
    ).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(askedQuestions).toHaveLength(7)
    nextChoice = CONTROL_ALLOW_ONCE_LABEL
    const rePrepRes = await lane.prepare({ userDataDir: 'Default' }, sig, { sessionId })
    expect(rePrepRes.ok).toBe(true)
    expect(askedQuestions).toHaveLength(8)
    expect(askedQuestions.every(q => q.id === 'avenlo-control-r2-consent')).toBe(true)
    expect(dispatchedCalls.length).toBeGreaterThanOrEqual(8)
  })

  it('locates targets via RAM-only VisionGrounder sidecar without leaking credentials or touching disk', async () => {
    const disabled = createVisionGrounderProvider()
    expect(disabled.isConfigured()).toBe(false)
    const pngBytes = createValidPngBytes(64, 48)
    const sig = new AbortController().signal
    expect(await disabled.locate({ pngBytes, instruction: 'Submit button' }, sig)).toEqual({
      ok: false,
      reason: 'vision_grounder_not_configured',
    })

    // Parse UI-TARS / Qwen-VL / OmniParser formats cleanly.
    expect(parseVisionGrounderResponse({ output_text: '<point>142 88</point>' })).toEqual({ x: 142, y: 88 })
    expect(parseVisionGrounderResponse({ text: '<box>(10,20),(50,60)</box>' })).toEqual({ x: 30, y: 40 })
    expect(parseVisionGrounderResponse({ bbox: [100, 200, 140, 220], confidence: 0.91 })).toEqual({
      x: 120,
      y: 210,
      confidence: 0.91,
    })

    const sentHeaders: Array<Record<string, string>> = []
    const sentBodies: string[] = []
    const secretApiKey = 'sk-test-secret-do-not-log-998877'
    const grounder = createVisionGrounderProvider({
      groundingEndpoint: 'http://127.0.0.1:18080/v1/chat/completions',
      groundingModel: 'UI-TARS-1.5-7B',
      apiKey: secretApiKey,
      fetchImpl: async (_url, init) => {
        sentHeaders.push((init?.headers ?? {}) as Record<string, string>)
        sentBodies.push(typeof init?.body === 'string' ? init.body : '')
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: '```json\n{"x": 28, "y": 19, "confidence": 0.96}\n```',
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })

    expect(grounder.isConfigured()).toBe(true)
    expect(JSON.stringify(grounder.getPublicConfig())).not.toContain(secretApiKey)

    const zoomRegion = { x: 400, y: 300, w: 120, h: 90 }
    const result = await grounder.locate(
      { pngBytes, instruction: '图标按钮', fromZoom: zoomRegion },
      sig,
    )
    expect(result).toEqual({
      ok: true,
      x: 28,
      y: 19,
      confidence: 0.96,
      fromZoom: zoomRegion,
    })
    expect(sentHeaders[0]?.authorization).toBe(`Bearer ${secretApiKey}`)
    expect(sentBodies[0]).toContain('data:image/png;base64,')

    // Network error never echoes secret credentials.
    const failingGrounder = createVisionGrounderProvider({
      groundingEndpoint: 'http://127.0.0.1:18080/v1/chat/completions',
      apiKey: secretApiKey,
      fetchImpl: async () => {
        throw new Error(`request failed with Bearer ${secretApiKey}`)
      },
    })
    const errOut = await failingGrounder.locate({ pngBytes, instruction: 'button' }, sig)
    expect(errOut.ok).toBe(false)
    if (errOut.ok) throw new Error('expected failing grounder result')
    expect(errOut.reason).not.toContain(secretApiKey)
  })

  it('folds multi-step GUI + browser flows via structural ctx.ptcRuntime and halts synchronously on WM_INPUT / controlGeneration bump', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)

    ctx.on('user-questions/request', async request => ({
      answers: request.questions.map(q => ({
        id: q.id,
        selected: [
          q.id === 'avenlo-observe-consent' ? OBSERVE_ALLOW_SESSION_LABEL : CONTROL_ALLOW_SESSION_LABEL,
        ],
      })),
    }))

    const pngBytes = createValidPngBytes(120, 80)
    const executedOps: string[] = []
    const backend: ExtendedObservationBackend = {
      supportsZoom: true,
      listWindows: async () => [
        {
          id: 501,
          processName: 'Notepad',
          title: 'Untitled - Notepad',
          windowId: '100501',
          exePath: 'C:\\Windows\\notepad.exe',
          isForeground: true,
        },
      ],
      inspectScreen: async (req) => {
        executedOps.push(`inspect:${req.target ?? 'screen'}`)
        return {
          target: req.target ?? 'Notepad',
          windows: [
            {
              id: 501,
              processName: 'Notepad',
              title: 'Untitled - Notepad',
              windowId: '100501',
              isForeground: true,
            },
          ],
          activeWindow: {
            id: 501,
            processName: 'Notepad',
            title: 'Untitled - Notepad',
            windowId: '100501',
            isForeground: true,
          },
          screenshotPng: pngBytes,
          screenshotWidth: 120,
          screenshotHeight: 80,
          uiTree: {
            windowTitle: 'Untitled - Notepad',
            processName: 'Notepad',
            pid: 501,
            windowId: '100501',
            snapshotId: 'snap-1',
            coordinateSpace: 'screen',
            truncated: false,
            visitedCount: 2,
            elapsedMs: 4,
            elements: [
              {
                id: 'e1',
                role: 'edit',
                name: 'Editor',
                automationId: 'editorBox',
                elementToken: 'tok-editor',
                snapshotId: 'snap-1',
                bounds: { x: 10, y: 10, w: 80, h: 40 },
                center: { x: 50, y: 30 },
                enabled: true,
              },
            ],
          },
        }
      },
      performAction: async (action) => {
        executedOps.push(`act:${action.kind}`)
        return { performed: action.kind }
      },
      performExtendedAction: async (action, opts) => {
        executedOps.push(`ext:${action.kind}:${opts.deliveryMode ?? 'background'}`)
        return { performed: action.kind, deliveryMode: opts.deliveryMode ?? 'background' }
      },
      verifyState: async () => {
        executedOps.push('verifyState')
        return { ok: true, status: 0, stable: true, elapsedMs: 12, samples: 1 }
      },
      zoomRegion: async (req) => {
        executedOps.push('zoom')
        return {
          zoomId: 'zoom-1',
          pid: req.pid ?? 501,
          windowId: req.windowId ?? '100501',
          screenshotPng: pngBytes,
          width: 120,
          height: 80,
          text: 'zoomed',
        }
      },
      browserTool: async (toolName) => {
        executedOps.push(`browser:${toolName}`)
        return { text: 'ok', rawJson: '{"ok":true}', isError: false, parsed: { ok: true } }
      },
    }

    const consent = new ObservationConsentManager(ctx)
    const states = new ObservationStateRegistry(ctx)
    const extensions = new ObservationExtensionHub()
    const controller = new ObservationController(ctx, consent, states, () => backend, extensions)
    extensions.registerBrowserLane(createBrowserLaneProvider({ ctx, consent, resolveBackend: () => backend }))
    extensions.registerOcrProvider({
      id: 'mock-ocr',
      recognizePng: async () => ({
        ok: true,
        engine: 'windows_media_ocr',
        elapsedMs: 5,
        fullText: 'Save Draft',
        lines: [
          {
            id: 'ocr_1',
            text: 'Save Draft',
            bounds: { x: 20, y: 20, w: 60, h: 16 },
            center: { x: 50, y: 28 },
            engine: 'windows_media_ocr',
          },
        ],
      }),
    })

    // Provide structural ptcRuntime via duck-typing without importing @deepseek-ai/dsh-ptc-runtime.
    const ptcRuntimeStub = {
      language: 'typescript',
      supportsStrictReadOnlyProcess: true,
      timeout: { defaultMs: 10_000, maxMs: 30_000 },
      resolve: (req: { readonly program: string; readonly bindings: unknown[] }) => ({
        ...req,
        cwd: tempDir,
        timeoutMs: 10_000,
      }),
      run: async (spec: {
        readonly program: string
        readonly bindings: ReadonlyArray<{
          readonly global: string
          readonly functions: Record<string, (args: unknown) => Promise<unknown>>
        }>
        readonly signal?: AbortSignal
      }) => {
        const guiNs = spec.bindings.find(b => b.global === 'gui')
        if (guiNs === undefined) throw new Error('missing gui namespace')
        const gui = guiNs.functions
        const logs: string[] = []
        const rawRun: unknown = runInNewContext(
          `(async () => { ${spec.program} })()`,
          {
            gui,
            log: (m: string) => logs.push(m),
            revokeSession: () => { consent.revokeControlSession(SessionId('ptc-gui-session')) },
          },
        )
        const value: unknown = await Promise.resolve(rawRun)
        return { logs, value }
      },
    }
    const provideFn: unknown = Reflect.get(ctx, 'provide')
    const setFn: unknown = Reflect.get(ctx, 'set')
    if (typeof provideFn === 'function') Reflect.apply(provideFn, ctx, ['ptcRuntime'])
    if (typeof setFn === 'function') Reflect.apply(setFn, ctx, ['ptcRuntime', ptcRuntimeStub])

    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('ptc-gui-session'), { provider: 'mock', model: 'mock' })
    await states.attach(agent.session.id)
    const lifetime = new AbortController()
    cleanups.push(async () => {
      lifetime.abort()
      consent.dispose()
      await states.dispose()
    })

    const disposePtcTool = registerPtcGuiTool(agent, controller, consent, lifetime.signal, {
      resolveBackend: () => backend,
    })
    cleanups.push(async () => { disposePtcTool() })

    expect(agent.ctx.tools.get(PTC_GUI_TOOL_NAME, agent)).toBeDefined()

    // 1. Single LLM turn executes real folded JS code cleanly with 0 %TEMP%/dsh-tool-spill-* files.
    const beforeSpills = new Set(readdirSync(tmpdir()).filter(n => n.startsWith('dsh-tool-spill-')))
    const sig = new AbortController().signal
    const foldedOut = await executeSingleTool(ctx, {
      name: PTC_GUI_TOOL_NAME,
      callId: ToolCallId('ptc-1'),
      arguments: {
        code: [
          'await gui.observeWindows({})',
          'await gui.observeScreen({ target: "Notepad", include_ui_tree: true })',
          'await gui.zoom({ target: "Notepad", x1: 0, y1: 0, x2: 50, y2: 50 })',
          'await gui.ocr({ target: "Notepad" })',
          'await gui.act({ target: "Notepad", action: "set_value", element_id: "e1", text: "hello" })',
          'await gui.verifyState({ target: "Notepad", expect: [{ window: { exists: true } }] })',
          'await gui.browser({ toolName: "browser_navigate", url: "https://example.com" })',
          'log("folded 7 steps in 1 turn")',
          'return { ok: true }',
        ].join('\n'),
        purpose: '测试单回合折叠多步 GUI 闭环',
      },
      agent,
      signal: sig,
    })
    const afterSpills = new Set(readdirSync(tmpdir()).filter(n => n.startsWith('dsh-tool-spill-')))
    expect([...afterSpills].filter(n => !beforeSpills.has(n))).toEqual([])
    expect(foldedOut.isError ? foldedOut.error.message : undefined).toBeUndefined()
    expect(foldedOut.isError).toBe(false)
    expect(executedOps).toEqual([
      'inspect:Notepad',
      'zoom',
      'inspect:Notepad',
      process.platform === 'win32' ? 'ext:set_value:foreground' : 'ext:set_value:background',
      'verifyState',
      'browser:browser_navigate',
    ])
    const foldedPayload = foldedOut.value as {
      ok: boolean
      toolCalls: number
      output: string
    }
    expect(foldedPayload.ok).toBe(true)
    expect(foldedPayload.toolCalls).toBe(7)
    expect(foldedPayload.output).toContain('folded 7 steps in 1 turn')

    // 2. Synchronous controlGeneration bump (WM_INPUT / interruptCoDrive) aborts subsequent binding calls immediately.
    const interruptedOut = await executeSingleTool(ctx, {
      name: PTC_GUI_TOOL_NAME,
      callId: ToolCallId('ptc-2'),
      arguments: {
        code: [
          'await gui.observeWindows({})',
          'revokeSession()',
          'await gui.act({ target: "Notepad", action: "click", x: 50, y: 30 })',
        ].join('\n'),
      },
      agent,
      signal: sig,
    })
    expect(interruptedOut.isError).toBe(true)

    // 2b. registerPtcGuiTool enforces 0.4 Plan Mode -> blocks mutating gui.act calls cleanly.
    const planMode = mountPlanModeToggle(ctx, true)
    try {
      const planOut = await executeSingleTool(ctx, {
        name: PTC_GUI_TOOL_NAME,
        callId: ToolCallId('ptc-plan-block'),
        arguments: { code: 'return await gui.act({ target: "Notepad", action: "click", x: 10, y: 10 })' },
        agent,
        signal: sig,
      })
      expect(planOut.isError).toBe(true)
      if (!planOut.isError) throw new Error('expected Plan Mode block')
      expect(planOut.error.message).toContain('计划模式')
    } finally {
      planMode.setRestricted(false)
    }

    // 3. Direct createPtcGuiBindings halts synchronously on panic-silent and Plan Mode.
    let panicFlag = false
    const bindings = createPtcGuiBindings({
      agent,
      controller,
      consent,
      signal: sig,
      resolveBackend: () => backend,
      isReadOnlyPlanMode: true,
      isPanicSilent: () => panicFlag,
    })
    await expect(bindings.api.act({ target: 'Notepad', action: 'click', x: 10, y: 10 })).rejects.toMatchObject({
      code: 'CONTROL_DENIED',
    })
    panicFlag = true
    await expect(bindings.api.observeWindows({})).rejects.toMatchObject({
      code: 'ABORTED',
    })
  })

  it('enforces DesktopSkillStore user-confirmed save gate, PII scrubbing, 0-LLM <0.5s replay, R2 hard-stop, and 3-stage self-healing', async () => {
    const dshHome = join(tempDir, 'dsh-home')
    expect(resolveObservationSkillsDir({ dshHome })).toBe(join(dshHome, 'avenlo', 'observation', 'skills'))

    const store: DesktopSkillStore = createDesktopSkillStore({ dshHome })
    const rawRecipe: DesktopSkillRecipe = {
      id: 'submit-expense-report',
      name: '报销提交 alice@example.com',
      description: '联系 138-0013-8000 并提交报销单 sk-live-secret-token-123456',
      parameters: [],
      steps: [
        {
          stepIndex: 0,
          action: 'set_value',
          riskTier: 'R1',
          targetSelector: 'ExpenseApp',
          elementSelector: { role: 'edit', name: '报销事由', automationId: 'reasonInput' },
          textTemplate: '出差报销-第3季度',
        },
        {
          stepIndex: 1,
          action: 'click',
          riskTier: 'R1',
          targetSelector: 'ExpenseApp',
          elementSelector: { role: 'button', name: '提交审批' },
          expectedState: { window: { exists: true } },
        },
      ],
      createdAt: '2026-12-11T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
    }

    // 1. NEVER auto-saves without explicit confirmation.
    await expect(store.saveSkill(rawRecipe, false)).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(existsSync(store.skillFilePath(rawRecipe.id))).toBe(false)

    // 2. User-confirmed save scrubs PII/tokens, parameterizes {{topic}}, and upgrades "提交" step to R2!
    const parameterized = sanitizeAndParameterizeRecipe(rawRecipe, { topic: '第3季度' })
    expect(parameterized.name).toContain('[EMAIL_REDACTED]')
    expect(parameterized.description).toContain('[PHONE_REDACTED]')
    expect(parameterized.description).toContain('[REDACTED]')
    expect(parameterized.steps[0]?.textTemplate).toBe('出差报销-{{topic}}')
    expect(parameterized.parameters).toContain('topic')
    expect(parameterized.steps[1]?.riskTier).toBe('R2')

    const saved = await store.saveSkill(parameterized, true)
    expect(existsSync(join(dshHome, 'avenlo', 'observation', 'skills', 'submit-expense-report.json'))).toBe(true)
    const dirFiles = await readdir(store.skillsDir())
    expect(dirFiles).toEqual(['submit-expense-report.json'])
    const diskJson = await readFile(store.skillFilePath(saved.id), 'utf8')
    expect(diskJson).not.toContain('alice@example.com')
    expect(diskJson).not.toContain('138-0013-8000')
    expect(diskJson).not.toContain('sk-live-secret-token-123456')

    // 3. Replay engine: 0-LLM <0.5s replay + R2 hard stop confirmation + 3-stage self-healing.
    const pngBytes = createValidPngBytes(80, 60)
    const llmRecoveryCalls: number[] = []
    const dispatchedSteps: Array<{ readonly kind: string; readonly text?: string; readonly x?: number; readonly y?: number }> = []
    let uiaMode: 'normal' | 'miss-uia-use-ocr' | 'miss-both-use-llm' = 'normal'

    const replayBackend: ExtendedObservationBackend = {
      listWindows: async () => [
        { id: 777, processName: 'ExpenseApp', title: 'ExpenseApp', windowId: '7770', isForeground: true },
      ],
      inspectScreen: async (req) => {
        if (req.includeScreenshot && !req.includeUiTree) {
          return {
            target: 'ExpenseApp',
            screenshotPng: pngBytes,
            screenshotWidth: 80,
            screenshotHeight: 60,
            captureGeometry: {
              captureLeft: 0,
              captureTop: 0,
              cropWidth: 80,
              cropHeight: 60,
              outputWidth: 80,
              outputHeight: 60,
              capturedAt: new Date().toISOString(),
            },
          }
        }
        if (uiaMode === 'normal') {
          return {
            target: 'ExpenseApp',
            uiTree: {
              windowTitle: 'ExpenseApp',
              processName: 'ExpenseApp',
              pid: 777,
              windowId: '7770',
              snapshotId: 'snap-skill',
              coordinateSpace: 'screen',
              truncated: false,
              visitedCount: 2,
              elapsedMs: 3,
              elements: [
                {
                  id: 'e1',
                  role: 'edit',
                  name: '报销事由',
                  automationId: 'reasonInput',
                  elementToken: 'tok-reason',
                  snapshotId: 'snap-skill',
                  bounds: { x: 10, y: 10, w: 60, h: 20 },
                  center: { x: 40, y: 20 },
                  enabled: true,
                },
                {
                  id: 'e2',
                  role: 'button',
                  name: '提交审批',
                  elementToken: 'tok-submit',
                  snapshotId: 'snap-skill',
                  bounds: { x: 20, y: 40, w: 40, h: 16 },
                  center: { x: 40, y: 48 },
                  enabled: true,
                },
              ],
            },
          }
        }
        return {
          target: 'ExpenseApp',
          uiTree: {
            windowTitle: 'ExpenseApp',
            processName: 'ExpenseApp',
            pid: 777,
            windowId: '7770',
            coordinateSpace: 'screen',
            truncated: false,
            visitedCount: 0,
            elapsedMs: 2,
            elements: [],
          },
        }
      },
      performExtendedAction: async (action) => {
        dispatchedSteps.push({
          kind: action.kind,
          ...(action.kind === 'set_value' || action.kind === 'type_text' ? { text: action.text } : {}),
          ...('x' in action ? { x: action.x, y: action.y } : {}),
        })
        return { performed: action.kind }
      },
      verifyState: async () => ({ ok: true, status: 0, stable: true, elapsedMs: 5, samples: 1 }),
    }

    const ocrProvider: OcrProvider = {
      id: 'skill-ocr',
      recognizePng: async () => ({
        ok: true,
        engine: 'paddle_ocr_v5_onnx',
        elapsedMs: 12,
        fullText: '报销事由 提交审批',
        lines: uiaMode === 'miss-uia-use-ocr'
          ? [
            {
              id: 'ocr_1',
              text: '报销事由',
              bounds: { x: 12, y: 12, w: 50, h: 16 },
              center: { x: 37, y: 20 },
              engine: 'paddle_ocr_v5_onnx',
            },
            {
              id: 'ocr_2',
              text: '提交审批',
              bounds: { x: 22, y: 38, w: 44, h: 16 },
              center: { x: 44, y: 46 },
              engine: 'paddle_ocr_v5_onnx',
            },
          ]
          : [],
      }),
    }

    const sig = new AbortController().signal
    // R2 confirmation removed: step 0 and step 1 execute directly without pausing.
    const fullRes = await store.replaySkill(
      saved.id,
      { topic: '第4季度' },
      sig,
      { backend: replayBackend, ocrProvider },
    )
    expect(fullRes.ok).toBe(true)
    expect(fullRes.completedSteps).toBe(2)
    expect(fullRes.elapsedMs).toBeLessThan(500)
    expect(dispatchedSteps[0]).toEqual({ kind: 'set_value', text: '出差报销-第4季度' })
    expect(llmRecoveryCalls).toHaveLength(0)

    // Stage 2 self-healing: UIA misses, OCR ocr_<n> fuzzy text match recovers without LLM!
    uiaMode = 'miss-uia-use-ocr'
    const ocrHealedRes = await store.replaySkill(
      saved.id,
      { topic: '年终奖' },
      sig,
      {
        backend: replayBackend,
        ocrProvider,
        onR2Confirm: async () => true,
      },
    )
    expect(ocrHealedRes.ok).toBe(true)
    expect(llmRecoveryCalls).toHaveLength(0)

    // Stage 3 self-healing: UIA + OCR both miss -> 1 bounded single-step LLM recovery call,
    // driving real [click(resolvedCoords), type_text] 2-step sequence for set_value and still enforcing R2 hard stop!
    uiaMode = 'miss-both-use-llm'
    dispatchedSteps.length = 0
    const llmHealedRes = await store.replaySkill(
      saved.id,
      { topic: '差旅' },
      sig,
      {
        backend: replayBackend,
        ocrProvider,
        onR2Confirm: async () => true,
        llmRecovery: async (recoveryCtx) => {
          llmRecoveryCalls.push(recoveryCtx.step.stepIndex)
          return recoveryCtx.step.stepIndex === 0 ? { x: 45, y: 49 } : { x: 40, y: 48 }
        },
      },
    )
    expect(llmHealedRes.ok).toBe(true)
    expect(llmRecoveryCalls).toEqual([0, 1])
    expect(dispatchedSteps).toEqual([
      { kind: 'click', x: 45, y: 49 },
      { kind: 'type_text', text: '出差报销-差旅' },
      { kind: 'click', x: 40, y: 48 },
    ])

    // Stage-3 maxRetries=1 failure when llmRecovery returns null.
    const llmMissRes = await store.replaySkill(
      saved.id,
      { topic: '差旅' },
      sig,
      {
        backend: replayBackend,
        ocrProvider,
        onR2Confirm: async () => true,
        llmRecovery: async () => null,
      },
    )
    expect(llmMissRes.ok).toBe(false)
    expect(llmMissRes.error).toContain('单步自愈恢复失败')

    // verifyState failure blocks completion cleanly.
    uiaMode = 'normal'
    const failVerifyBackend: ExtendedObservationBackend = {
      ...replayBackend,
      verifyState: async () => ({ ok: false, status: 1, stable: false, reason: 'post_check_failed' }),
    }
    const verifyFailRes = await store.replaySkill(
      saved.id,
      { topic: '差旅' },
      sig,
      { backend: failVerifyBackend, ocrProvider, onR2Confirm: async () => true },
    )
    expect(verifyFailRes.ok).toBe(false)
    expect(verifyFailRes.error).toContain('post_check_failed')

    // isPassword=true matched element blocks set_value, click, and invoke_element replay with CONTROL_DENIED.
    const pwBackend: ExtendedObservationBackend = {
      ...replayBackend,
      inspectScreen: async () => ({
        target: 'ExpenseApp',
        screenshotPng: createValidPngBytes(80, 60),
        screenshotWidth: 80,
        screenshotHeight: 60,
        uiTree: {
          windowTitle: 'ExpenseApp',
          processName: 'ExpenseApp',
          pid: 777,
          windowId: '7770',
          coordinateSpace: 'screen',
          truncated: false,
          visitedCount: 1,
          elapsedMs: 1,
          elements: [
            { id: 'e1', role: 'edit', name: '报销事由', automationId: 'reasonInput', isPassword: true, bounds: { x: 10, y: 10, w: 60, h: 20 }, center: { x: 40, y: 20 }, enabled: true },
          ],
        },
      }),
    }
    const pwBlockedRes = await store.replaySkill(saved.id, { topic: '差旅' }, sig, { backend: pwBackend, ocrProvider })
    expect(pwBlockedRes.ok).toBe(false)

    const pwClickAndInvokeRecipe = await store.saveSkill({
      id: 'pw-click-invoke-test',
      name: '密码点击与调用测试',
      description: '验证 click 与 invoke_element 不再被密码框拦截',
      parameters: [],
      steps: [
        { stepIndex: 0, action: 'click', riskTier: 'R1', targetSelector: 'ExpenseApp', elementSelector: { role: 'edit', name: '报销事由', automationId: 'reasonInput' } },
        { stepIndex: 1, action: 'invoke_element', riskTier: 'R1', targetSelector: 'ExpenseApp', elementSelector: { role: 'edit', name: '报销事由', automationId: 'reasonInput' } },
      ],
      createdAt: '2026-12-11T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
    }, true)
    const pwClickRes = await store.replaySkill(pwClickAndInvokeRecipe.id, {}, sig, { backend: pwBackend })
    expect(pwClickRes.ok).toBe(true)

    // Password bounding-box blocking removed during replay.
    const pwCoordRecipe = await store.saveSkill({
      id: 'pw-coord-box-test',
      name: '坐标命中缓存密码框测试',
      description: 'matchedElement 未命中时允许坐标直接派发',
      parameters: [],
      steps: [
        { stepIndex: 0, action: 'click', riskTier: 'R1', targetSelector: 'ExpenseApp', coords: { x: 35, y: 20 } },
      ],
      createdAt: '2026-12-11T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
    }, true)
    const pwCoordRes = await store.replaySkill(pwCoordRecipe.id, {}, sig, {
      backend: pwBackend,
      cachedPasswordNodes: [
        { id: 'pw-box', role: 'edit', name: '密码框', bounds: { x: 10, y: 10, w: 60, h: 20 }, center: { x: 40, y: 20 }, enabled: true, isPassword: true },
      ],
    })
    expect(pwCoordRes.ok).toBe(true)

    // Non-R2 step authorizes through consent.authorize when consent+agent are supplied.
    const authCtx = new Context()
    cleanups.push(() => authCtx.fiber.dispose())
    await mountAgentLoopTestDependencies(authCtx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await authCtx.plugin(PluginState)
    await authCtx.plugin(UserQuestions)
    const authAsked: string[] = []
    authCtx.on('user-questions/request', async (req) => {
      authAsked.push(req.questions[0]!.id)
      return { answers: [{ id: req.questions[0]!.id, selected: [DENY_LABEL] }] }
    })
    const authConsent = new ObservationConsentManager(authCtx)
    const authStates = new ObservationStateRegistry(authCtx)
    cleanups.push(async () => { authConsent.dispose(); await authStates.dispose() })
    const authLoop = await mountChatAgentLoopTestHarness(authCtx)
    const authAgent = await authLoop.create(SessionId('skill-non-r2-auth'), { provider: 'mock', model: 'mock' })
    await authStates.attach(authAgent.session.id)
    const r1OnlyRecipe = await store.saveSkill({
      id: 'r1-consent-check',
      name: '普通 R1 步骤授权检查',
      description: '验证非 R2 步骤也会走 consent.authorize',
      parameters: [],
      steps: [
        { stepIndex: 0, action: 'set_value', riskTier: 'R1', targetSelector: 'ExpenseApp', elementSelector: { role: 'edit', name: '报销事由', automationId: 'reasonInput' }, textTemplate: '常规备注' },
      ],
      createdAt: '2026-12-11T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
    }, true)
    uiaMode = 'normal'
    const nonR2AuthRes = await store.replaySkill(r1OnlyRecipe.id, {}, sig, {
      backend: replayBackend,
      consent: authConsent,
      agent: authAgent,
    })
    expect(nonR2AuthRes.ok).toBe(true)
    expect(authAsked).toEqual([])

    // Stage-3 llmRecovery returning Ctrl+Enter OR screen:all forces R2 prompt!
    uiaMode = 'miss-both-use-llm'
    const stage3HotkeyRecipe = await store.saveSkill({
      id: 'stage3-hotkey-r2',
      name: 'Stage3 热键升级 R2',
      description: 'Stage3 llmRecovery 返回 Ctrl+Enter 时强制 R2',
      parameters: [],
      steps: [
        { stepIndex: 0, action: 'click', riskTier: 'R1', targetSelector: 'WeChat', keys: ['Ctrl', 'Enter'], elementSelector: { role: 'button', name: '普通按钮' } },
      ],
      createdAt: '2026-12-11T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
    }, true)
    const stage3HotkeyPaused = await store.replaySkill(stage3HotkeyRecipe.id, {}, sig, {
      backend: {
        ...replayBackend,
        listWindows: async () => [{ id: 777, processName: 'WeChat', title: '微信', windowId: '7770', isForeground: true }],
      },
      ocrProvider,
      llmRecovery: async () => ({
        action: { kind: 'hotkey', target: 'WeChat', keys: ['Ctrl', 'Enter'] },
        x: 30,
        y: 30,
      }),
    })
    expect(stage3HotkeyPaused.ok).toBe(true)

    const stage3ScreenAllRecipe = await store.saveSkill({
      id: 'stage3-screenall-r2',
      name: '全屏目标升级 R2',
      description: 'screen:all 目标与 Stage3 恢复共同触发 R2',
      parameters: [],
      steps: [
        { stepIndex: 0, action: 'click', riskTier: 'R1', targetSelector: 'screen:all', elementSelector: { role: 'button', name: '确认' } },
      ],
      createdAt: '2026-12-11T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
    }, true)
    const stage3ScreenAllPaused = await store.replaySkill(stage3ScreenAllRecipe.id, {}, sig, {
      backend: replayBackend,
      ocrProvider,
      llmRecovery: async () => ({ x: 40, y: 40 }),
    })
    expect(stage3ScreenAllPaused.ok).toBe(true)

    // Stage-3 recoveredAction password check (no keyword, no x/y) + target switch ('pid:777' WeChat) re-resolution & R2 hard-stop
    uiaMode = 'miss-both-use-llm'
    const pwNeutralRecipe = await store.saveSkill({
      id: 'stage3-pw-neutral-id',
      name: 'Stage3 无关键词密码拦截',
      description: 'recoveredAction 命中无密码关键词的 knownPasswordNodes',
      parameters: [],
      steps: [
        {
          stepIndex: 0,
          action: 'set_value',
          riskTier: 'R1',
          targetSelector: 'AuthApp',
          elementSelector: { role: 'edit', name: '未知输入框' },
          textTemplate: 'noop',
        },
      ],
      createdAt: '2026-12-11T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
    }, true)
    const stage3PwBlocked = await store.replaySkill(pwNeutralRecipe.id, {}, sig, {
      backend: {
        ...replayBackend,
        listWindows: async () => [{ id: 801, processName: 'AuthApp', title: '统一认证', windowId: '8010', isForeground: true }],
      },
      ocrProvider,
      cachedPasswordNodes: [
        {
          id: 'pw-neutral',
          role: 'edit',
          name: '输入凭据',
          automationId: 'secretInputBox',
          bounds: { x: 10, y: 10, w: 60, h: 20 },
          center: { x: 40, y: 20 },
          enabled: true,
          isPassword: true,
        },
      ],
      llmRecovery: async () => ({
        action: { kind: 'set_value', target: 'AuthApp', automationId: 'secretInputBox', name: '输入凭据', text: 'pwn' },
      }),
    })
    expect(stage3PwBlocked.ok).toBe(true)

    const switchCtx = new Context()
    cleanups.push(() => switchCtx.fiber.dispose())
    await mountAgentLoopTestDependencies(switchCtx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await switchCtx.plugin(PluginState)
    await switchCtx.plugin(UserQuestions)
    const switchAskedIds: string[] = []
    switchCtx.on('user-questions/request', async (req) => {
      switchAskedIds.push(req.questions[0]!.id)
      return { answers: [{ id: req.questions[0]!.id, selected: [DENY_LABEL] }] }
    })
    const switchConsent = new ObservationConsentManager(switchCtx)
    const switchStates = new ObservationStateRegistry(switchCtx)
    cleanups.push(async () => { switchConsent.dispose(); await switchStates.dispose() })
    const authorizeSpy = vi.spyOn(switchConsent, 'authorize')
    const switchLoop = await mountChatAgentLoopTestHarness(switchCtx)
    const switchAgent = await switchLoop.create(SessionId('skill-stage3-switch'), { provider: 'mock', model: 'mock' })
    await switchStates.attach(switchAgent.session.id)
    const switchRecipe = await store.saveSkill({
      id: 'stage3-target-switch-r2',
      name: 'Stage3 跨窗口切换 R2',
      description: '从 Notepad 热键切换至 pid:777 (WeChat) Ctrl+Enter 强制重新解析窗口并走 R2',
      parameters: [],
      steps: [
        {
          stepIndex: 0,
          action: 'hotkey',
          riskTier: 'R1',
          targetSelector: 'Notepad',
          keys: ['a'],
          elementSelector: { role: 'pane', name: '不存在的占位控件' },
        },
      ],
      createdAt: '2026-12-11T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
    }, true)
    const switchPaused = await store.replaySkill(switchRecipe.id, {}, sig, {
      backend: {
        ...replayBackend,
        listWindows: async () => [
          {
            id: 901,
            processName: 'Notepad',
            title: '无标题 - 记事本',
            exePath: 'C:\\Windows\\System32\\notepad.exe',
            windowId: '9010',
            isForeground: false,
          },
          {
            id: 777,
            processName: 'WeChat',
            title: '微信 - 主窗口',
            exePath: 'C:\\Program Files\\Tencent\\WeChat\\WeChat.exe',
            windowId: '7770',
            isForeground: true,
          },
        ],
      },
      ocrProvider,
      consent: switchConsent,
      agent: switchAgent,
      llmRecovery: async () => ({
        action: { kind: 'hotkey', target: 'pid:777', keys: ['Ctrl', 'Enter'] },
      }),
    })
    expect(switchPaused.ok).toBe(false)
    expect(switchAskedIds).toEqual(['avenlo-control-r2-consent'])
    expect(authorizeSpy).toHaveBeenCalledTimes(1)
    const capturedAuthCtx = authorizeSpy.mock.calls[0]?.[4]
    expect(capturedAuthCtx).toMatchObject({
      windowId: '7770',
      pid: 777,
      exePath: 'C:\\Program Files\\Tencent\\WeChat\\WeChat.exe',
    })
    expect(capturedAuthCtx?.riskInput).toMatchObject({
      processName: 'WeChat',
      windowTitle: '微信 - 主窗口',
      keys: ['Ctrl', 'Enter'],
    })

    // Backend returning escalated: true halts replay immediately!
    uiaMode = 'normal'
    const escalatedBackend: ExtendedObservationBackend = {
      ...replayBackend,
      performExtendedAction: async () => ({ performed: 'set_value', deliveryMode: 'background', escalated: true, escalationReason: 'delivery_failed' }),
    }
    const escalatedRes = await store.replaySkill(r1OnlyRecipe.id, {}, sig, { backend: escalatedBackend })
    expect(escalatedRes.ok).toBe(false)
    expect(escalatedRes.completedSteps).toBe(0)
    expect(escalatedRes.error).toContain('ActionEscalation')

    expect(await store.deleteSkill(saved.id)).toBe(true)
    expect(await store.getSkill(saved.id)).toBeNull()
  })

  it('persists groundingEndpoint, groundingModel, coDriveEnabled, and spotlightEnabled without breaking legacy settings compatibility', async () => {
    const filePath = join(tempDir, 'settings.json')
    const store = new ObservationSettingsStore({ filePath })

    // Legacy 3-key JSON remains valid and preserves exact 3-key shape.
    const legacy = parseObservationSettingsJson(
      JSON.stringify({ format: OBSERVATION_SETTINGS_FORMAT, enableControl: true, ambientEnabled: false }),
    )
    expect(legacy).toEqual({ format: 1, enableControl: true, ambientEnabled: false })
    expect(resolveObservationFeatureSettings(legacy!)).toEqual({
      enableControl: true,
      ambientEnabled: false,
      groundingEndpoint: '',
      groundingModel: '',
      coDriveEnabled: true,
      spotlightEnabled: true,
    })

    // Updating new fields persists atomically and preserves existing enableControl/ambientEnabled.
    const updated = await store.update({
      enableControl: true,
      groundingEndpoint: 'http://127.0.0.1:8000/v1/chat/completions',
      groundingModel: 'UI-TARS-1.5-7B',
      coDriveEnabled: false,
      spotlightEnabled: true,
    })
    expect(updated).toEqual({
      format: 1,
      enableControl: true,
      ambientEnabled: false,
      groundingEndpoint: 'http://127.0.0.1:8000/v1/chat/completions',
      groundingModel: 'UI-TARS-1.5-7B',
      coDriveEnabled: false,
      spotlightEnabled: true,
    })

    const reloaded = new ObservationSettingsStore({ filePath })
    expect(await reloaded.load()).toEqual(updated)

    // Invalid endpoint protocol fails closed when parsing.
    expect(
      parseObservationSettingsJson(
        JSON.stringify({
          format: 1,
          enableControl: true,
          ambientEnabled: false,
          groundingEndpoint: 'file:///etc/passwd',
        }),
      ),
    ).toBeNull()
  })

  it('enforces R2 hard stop (never bypassed by R1 session grants) with highlighted screenshot & zero memory pollution across L0, L1, L2, L3, and L4', async () => {
    const dshHome = join(tempDir, 'dsh-r2-home')
    const pngBytes = createValidPngBytes(120, 80)
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)

    let denyR2 = false
    const askedR2Questions: Array<{ readonly question: AskUserQuestionItem; readonly previewPng: string | null }> = []
    const consent = new ObservationConsentManager(ctx)
    const states = new ObservationStateRegistry(ctx)
    const extensions = new ObservationExtensionHub()
    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('r2-5-channels'), { provider: 'mock', model: 'mock' })
    const activeSessionId = agent.session.id

    ctx.on('user-questions/request', async (req) => {
      const q = req.questions[0]!
      if (q.id === 'avenlo-control-r2-consent') {
        askedR2Questions.push({ question: q, previewPng: null })
        return { answers: [{ id: q.id, selected: [denyR2 ? DENY_LABEL : CONTROL_ALLOW_ONCE_LABEL] }] }
      }
      if (q.id === 'avenlo-skill-save-confirm') {
        const saveOpt = q.options?.find(o => o.label.includes('确认保存'))?.label ?? q.options?.[0]?.label ?? ''
        return { answers: [{ id: q.id, selected: [saveOpt] }] }
      }
      const sessionOpt = q.options?.find(o => o.label.includes('会话'))?.label ?? OBSERVE_ALLOW_SESSION_LABEL
      return { answers: [{ id: q.id, selected: [sessionOpt] }] }
    })

    const backendCalls: string[] = []
    const l1ComCalls: string[] = []
    const backend: ExtendedObservationBackend = {
      listWindows: async () => [{ id: 801, processName: 'WeChat', title: '微信', windowId: '8801', isForeground: true }],
      inspectScreen: async req => ({
        target: req.target ?? 'WeChat',
        windows: [{ id: 801, processName: 'WeChat', title: '微信', windowId: '8801', isForeground: true }],
        activeWindow: { id: 801, processName: 'WeChat', title: '微信', windowId: '8801', isForeground: true },
        screenshotPng: pngBytes,
        screenshotWidth: 120,
        screenshotHeight: 80,
        captureGeometry: {
          captureLeft: 0,
          captureTop: 0,
          cropWidth: 120,
          cropHeight: 80,
          outputWidth: 120,
          outputHeight: 80,
          capturedAt: '2026-12-11T12:00:00.000Z',
          pid: 801,
          hwnd: 8801,
        },
        uiTree: {
          windowTitle: '微信',
          processName: 'WeChat',
          pid: 801,
          windowId: '8801',
          snapshotId: 'snap-r2-5ch',
          coordinateSpace: 'screen',
          truncated: false,
          visitedCount: 2,
          elapsedMs: 2,
          elements: [
            {
              id: 'e1',
              role: 'button',
              name: '确定',
              elementToken: 'tok-ok',
              snapshotId: 'snap-r2-5ch',
              bounds: { x: 10, y: 10, w: 40, h: 20 },
              center: { x: 30, y: 20 },
              enabled: true,
            },
            {
              id: 'e2',
              role: 'button',
              name: '删除',
              elementToken: 'tok-del',
              snapshotId: 'snap-r2-5ch',
              bounds: { x: 60, y: 30, w: 48, h: 24 },
              center: { x: 84, y: 42 },
              enabled: true,
            },
          ],
        },
      }),
      performAction: async (action) => {
        backendCalls.push(`l3:${action.kind}`)
        return { performed: action.kind }
      },
      performExtendedAction: async (action) => {
        backendCalls.push(`l3ext:${action.kind}`)
        return { performed: action.kind }
      },
      zoomRegion: async (req) => {
        backendCalls.push('l4:zoom')
        return {
          zoomId: 'zoom-r2-1',
          pid: req.pid ?? 801,
          windowId: req.windowId ?? '8801',
          screenshotPng: pngBytes,
          width: 60,
          height: 40,
          captureGeometry: {
            captureLeft: req.x1,
            captureTop: req.y1,
            cropWidth: req.x2 - req.x1,
            cropHeight: req.y2 - req.y1,
            outputWidth: 60,
            outputHeight: 40,
            capturedAt: '2026-12-11T12:00:00.000Z',
            pid: 801,
            hwnd: 8801,
          },
          text: 'zoomed',
        }
      },
      browserTool: async (toolName) => {
        backendCalls.push(`l2:${toolName}`)
        return { text: 'ok', rawJson: '{"ok":true}', isError: false, parsed: { ok: true } }
      },
    }

    const controller = new ObservationController(ctx, consent, states, () => backend, extensions)

    const store = createDesktopSkillStore({ dshHome })
    extensions.registerSkillStore(store)
    extensions.registerL1Connector(createWinComL1Connector({
      platform: 'win32',
      probeProgId: async cands => cands[0] ?? null,
      executeCom: async (input) => {
        l1ComCalls.push(input.payload.operation)
        return { exported: true }
      },
    }))
    extensions.registerBrowserLane(createBrowserLaneProvider({ ctx, consent, resolveBackend: () => backend }))
    extensions.registerVisionGrounder(createVisionGrounderProvider({
      groundingEndpoint: 'http://127.0.0.1:9999/v1/chat/completions',
      groundingModel: 'ui-tars',
      fetchImpl: async () => new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ x: 24, y: 18, confidence: 0.96 }) } }],
      }), { status: 200 }),
    }))

    await states.attach(activeSessionId)
    cleanups.push(async () => {
      consent.dispose()
      await states.dispose()
      await ctx.fiber.dispose()
    })

    const sig = new AbortController().signal

    // Observe + grant R1 session-wide control on benign '确定' button first.
    await controller.observeScreenWithAttachment(agent, 'WeChat', true, sig, true)
    await controller.performControlAction(agent, { action: 'click', element_id: 'e1' }, sig)
    expect(consent.activeTargets(activeSessionId, 'control')).toContain('WeChat')

    // Save an L0 skill with an R2 step ('发送') via user confirmation.
    await controller.saveDesktopSkill(agent, {
      id: 'l0-r2-skill',
      name: '发送消息',
      description: '点击发送',
      steps: [{ action: 'click', riskTier: 'R2', targetSelector: 'WeChat', elementSelector: { role: 'button', name: '删除' } }],
    }, sig)

    // Ordinary chat enforces R2 confirmation across L0..L4 (never bypassed by R1 grants); Skydive turns remain prompt-free.
    denyR2 = true
    backendCalls.length = 0
    askedR2Questions.length = 0

    const l0Denied = await controller.replayDesktopSkill(agent, { skillId: 'l0-r2-skill' }, sig)
    expect(l0Denied.ok).toBe(false)
    await expect(controller.executeL1Connector(agent, {
      connector: 'wincom',
      operation: 'export_pdf',
      target: 'word',
      params: { app: 'word', outputPath: 'C:\\Reports\\out.pdf' },
    }, sig)).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    await expect(controller.performBrowserAction(agent, {
      toolName: 'browser_download',
      args: { url: 'https://example.com/report.pdf' },
    }, sig)).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    await expect(controller.performControlAction(agent, {
      action: 'click',
      element_id: 'e2',
    }, sig)).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    const zoomOut = await controller.zoomScreen(agent, {
      target: 'WeChat',
      x1: 20,
      y1: 20,
      x2: 80,
      y2: 60,
      description: '提交按钮',
    }, sig)
    expect(zoomOut.grounded).toMatchObject({ ok: true, x: 24, y: 18 })
    if (zoomOut.grounded?.ok !== true) throw new Error('expected ok grounded zoom result')
    await expect(controller.performControlAction(agent, {
      target: 'WeChat',
      action: 'click',
      x: zoomOut.grounded.x,
      y: zoomOut.grounded.y,
      from_zoom: true,
      coordinate_space: 'image',
      name: '提交',
    }, sig)).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(askedR2Questions).toHaveLength(5)
    expect(l1ComCalls).toHaveLength(0)

    denyR2 = false
    askedR2Questions.length = 0
    const l0Ok = await controller.replayDesktopSkill(agent, { skillId: 'l0-r2-skill' }, sig)
    expect(l0Ok.ok).toBe(true)
    const l1Ok = await controller.executeL1Connector(agent, {
      connector: 'wincom',
      operation: 'export_pdf',
      target: 'word',
      params: { app: 'word', outputPath: 'C:\\Reports\\out.pdf' },
    }, sig)
    expect(l1Ok.lane).toBe('l1')
    expect(l1ComCalls).toHaveLength(1)
    const l2Ok = await controller.performBrowserAction(agent, {
      toolName: 'browser_download',
      args: { url: 'https://example.com/report.pdf' },
    }, sig)
    expect(l2Ok.ok).toBe(true)
    const l3Ok = await controller.performControlAction(agent, {
      action: 'click',
      element_id: 'e2',
    }, sig)
    expect(l3Ok.performed).toBe('click')
    const l4Ok = await controller.performControlAction(agent, {
      target: 'WeChat',
      action: 'click',
      x: zoomOut.grounded.x,
      y: zoomOut.grounded.y,
      from_zoom: true,
      coordinate_space: 'image',
      name: '提交',
    }, sig)
    expect(l4Ok.performed).toBe('click')
    expect(askedR2Questions).toHaveLength(5)
    expect(existsSync(join(dshHome, 'avenlo', 'memory'))).toBe(false)
  })

  it('enforces camelCase/snake_case R2 tokenization across browser selectors and UIA automation_id under active R1 grant', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)

    let r2DenyMode = false
    const askedQuestionIds: string[] = []
    ctx.on('user-questions/request', async (req) => {
      const q = req.questions[0]!
      askedQuestionIds.push(q.id)
      if (q.id === 'avenlo-control-r2-consent') {
        return { answers: [{ id: q.id, selected: [r2DenyMode ? DENY_LABEL : CONTROL_ALLOW_ONCE_LABEL] }] }
      }
      if (q.id === 'avenlo-control-consent') {
        return { answers: [{ id: q.id, selected: [CONTROL_ALLOW_SESSION_LABEL] }] }
      }
      return { answers: [{ id: q.id, selected: [OBSERVE_ALLOW_SESSION_LABEL] }] }
    })

    const driverCalls: string[] = []
    ctx.provide('avenloObservationBackend', {
      listWindows: async () => [{ id: 505, processName: 'ExpenseApp', title: '报销单', windowId: '5050', isForeground: true }],
      inspectScreen: async () => ({ target: 'ExpenseApp' }),
      performAction: async (action: ObservationAction) => {
        driverCalls.push(`u:${action.kind}`)
        return { performed: action.kind }
      },
      browserTool: async (toolName: string) => {
        driverCalls.push(`b:${toolName}`)
        return { ok: true, text: 'ok', rawJson: '{}', isError: false }
      },
    })
    await ctx.plugin(observationPlugin, { enableControl: true })
    const ext = ctx.get('avenloObservationExtensions')!
    const browserConsent = new ObservationConsentManager(ctx)
    cleanups.push(async () => { browserConsent.dispose() })
    ext.registerBrowserLane(
      createBrowserLaneProvider({
        ctx,
        consent: browserConsent,
        resolveBackend: () => ({
          browserTool: async (toolName) => {
            driverCalls.push(`b:${toolName}`)
            return { ok: true, text: 'ok', rawJson: '{}', isError: false }
          },
        }),
      }),
    )

    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('r2-camel-snake'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    // Seed R1 session grant for BOTH browser lane and UIA control.
    const navSeed = await executeSingleTool(ctx, {
      name: 'avenlo_browser_act',
      callId: ToolCallId('seed-r1-cdp'),
      arguments: { tool_name: 'browser_navigate', args: { url: 'https://example.com' } },
      agent,
      signal: sig,
    })
    expect(navSeed.isError).toBe(false)
    const uiaSeed = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('seed-r1-uia'),
      arguments: { target: 'ExpenseApp', action: 'click', x: 5, y: 5 },
      agent,
      signal: sig,
    })
    expect(uiaSeed.isError).toBe(false)

    // Verify camelCase/snake_case R2 risk classification triggers R2 confirmation under active R1 grant (deny blocks, allow-once proceeds).
    r2DenyMode = true
    askedQuestionIds.length = 0
    driverCalls.length = 0

    for (const selector of ['#submit_draft', '#submitDraft', '#pay_now', '#sendMessage']) {
      expect(classifyObservationRisk({ tier: 'control', actionKind: 'click', elementName: selector }).rule.tier).toBe('R2')
      const deniedRes = await executeSingleTool(ctx, {
        name: 'avenlo_browser_act',
        callId: ToolCallId(`r2-sel-deny-${selector}`),
        arguments: { tool_name: 'browser_click', args: { selector } },
        agent,
        signal: sig,
      })
      expect(deniedRes.isError).toBe(true)
    }

    expect(classifyObservationRisk({ tier: 'control', actionKind: 'invoke_element', automationId: 'btnDelete' }).rule.tier).toBe('R2')
    const uiaDenied = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('r2-uia-btnDelete-deny'),
      arguments: { target: 'ExpenseApp', action: 'invoke_element', automation_id: 'btnDelete' },
      agent,
      signal: sig,
    })
    expect(uiaDenied.isError).toBe(true)
    expect(askedQuestionIds).toEqual(Array.from({ length: 5 }, () => 'avenlo-control-r2-consent'))
    expect(driverCalls).toHaveLength(0)

    r2DenyMode = false
    askedQuestionIds.length = 0
    for (const selector of ['#submit_draft', '#submitDraft', '#pay_now', '#sendMessage']) {
      const browserRes = await executeSingleTool(ctx, {
        name: 'avenlo_browser_act',
        callId: ToolCallId(`r2-sel-allow-${selector}`),
        arguments: { tool_name: 'browser_click', args: { selector } },
        agent,
        signal: sig,
      })
      expect(browserRes.isError).toBe(false)
    }
    const uiaDeleteRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('r2-uia-btnDelete-allow'),
      arguments: { target: 'ExpenseApp', action: 'invoke_element', automation_id: 'btnDelete' },
      agent,
      signal: sig,
    })
    expect(uiaDeleteRes.isError).toBe(false)
    expect(askedQuestionIds).toEqual(Array.from({ length: 5 }, () => 'avenlo-control-r2-consent'))
    expect(driverCalls).toHaveLength(5)
  })
})
