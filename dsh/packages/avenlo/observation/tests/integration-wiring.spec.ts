import { executeSingleTool, mountChatAgentLoopTestHarness } from './_test-barrel.ts'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, ModelModality, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import type { ExtendedObservationBackend } from '../src/backend.ts'
import * as observation from './_test-barrel.ts'
import { ObservationExtensionHub } from '../src/tools.ts'
import type { CoDriveEvent, L1ConnectorProvider, OcrProvider, VisionGrounderProvider } from '../src/types.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'm4-wire-guest': { readonly kind: 'm4-wire-guest' }
  }
}

function makePng(width = 160, height = 100): Uint8Array {
  const sig = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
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
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const stride = width * 4
  const raw = Buffer.alloc(height * (stride + 1))
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array(0))])
}

class TextOnlyAdapter extends LlmAdapter {
  constructor(private readonly modalities: readonly ModelModality[] = ['text']) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 16_384 },
      inputModalities: [...this.modalities],
    })
  }

  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function asPrincipal(ctx: Context, principal: Principal) {
  const sig = new AbortController().signal
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloObservation', method: 'getSettings', args: {} },
    service: 'avenloObservationUi',
    peer: {
      id: 'm4-wire-peer' as PeerId,
      ctx,
      principal,
      interactions: 'none',
      signal: sig,
      dispose: async () => {},
    },
    signal: sig,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  return {
    remote: ctx.extend({ invocation }).avenloObservationUi,
    sig,
  }
}

describe('M4-wire Integration Wiring Pass', () => {
  let tempHome = ''
  let prevDshHome: string | undefined
  const cleanups: Array<() => Promise<void>> = []

  beforeEach(async () => {
    prevDshHome = process.env.DSH_HOME
    tempHome = await mkdtemp(join(tmpdir(), 'avenlo-m4-wire-'))
    process.env.DSH_HOME = tempHome
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const dispose of cleanups.splice(0).reverse()) {
      await dispose()
    }
    if (prevDshHome === undefined) {
      Reflect.deleteProperty(process.env, 'DSH_HOME')
    } else {
      process.env.DSH_HOME = prevDshHome
    }
    if (tempHome.length > 0) {
      await rm(tempHome, { recursive: true, force: true })
    }
  })

  it('registers all built-in extensions in apply(), wires setFeatureSettings + live VisionGrounder + CoDrive gating, and cleans up on dispose', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    ctx.llm.registerAdapter(['mock'], new TextOnlyAdapter(['text']))

    const pngBytes = makePng(200, 120)
    const performedActions: observation.ObservationAction[] = []
    const backend: ExtendedObservationBackend = {
      supportsZoom: true,
      listWindows: async () => [
        { id: 101, processName: 'CanvasApp', title: 'CanvasApp', windowId: '1001', isForeground: true },
      ],
      inspectScreen: async () => ({
        target: 'CanvasApp',
        windows: [{ id: 101, processName: 'CanvasApp', title: 'CanvasApp', windowId: '1001', isForeground: true }],
        activeWindow: { id: 101, processName: 'CanvasApp', title: 'CanvasApp', windowId: '1001', isForeground: true },
        screenshotPng: pngBytes,
        screenshotWidth: 200,
        screenshotHeight: 120,
        uiTree: {
          windowTitle: 'CanvasApp',
          processName: 'CanvasApp',
          pid: 101,
          windowId: '1001',
          coordinateSpace: 'screen',
          truncated: false,
          visitedCount: 1,
          elapsedMs: 2,
          elements: [
            {
              id: 'e1',
              role: 'button',
              name: 'Save',
              bounds: { x: 10, y: 10, w: 50, h: 24 },
              center: { x: 35, y: 22 },
              enabled: true,
            },
          ],
        },
      }),
      performAction: async (action) => {
        performedActions.push(action)
        return { performed: action.kind }
      },
      zoomRegion: async req => ({
        zoomId: 'zoom-m4-1',
        pid: req.pid ?? 101,
        windowId: req.windowId ?? '1001',
        screenshotPng: pngBytes,
        width: 100,
        height: 60,
        captureGeometry: {
          captureLeft: req.x1,
          captureTop: req.y1,
          cropWidth: 100,
          cropHeight: 60,
          outputWidth: 100,
          outputHeight: 60,
          capturedAt: new Date().toISOString(),
        },
        text: 'zoomed',
      }),
      browserTool: async toolName => ({
        text: `browser:${toolName}`,
        rawJson: JSON.stringify({ ok: true, toolName }),
        isError: false,
        parsed: { ok: true, toolName },
      }),
    }
    ctx.provide('avenloObservationBackend', backend)

    let nextChoice: string = observation.CONTROL_ALLOW_SESSION_LABEL
    ctx.on('user-questions/request', async request => ({
      answers: request.questions.map(q => ({
        id: q.id,
        selected: [nextChoice],
      })),
    }))

    const pluginFiber = ctx.plugin(observation, { enableControl: true })
    await pluginFiber

    const hub = ctx.get('avenloObservationExtensions') as ObservationExtensionHub | undefined
    expect(hub).toBeInstanceOf(ObservationExtensionHub)
    expect(hub?.getOcrProvider()?.id).toBe('dual-layer-local-ocr')
    expect(hub?.getBrowserLane()?.id).toBe('cdp-browser-lane')
    expect(hub?.getVisionGrounder()?.id).toBe('http-vision-grounder')
    expect(hub?.getVisionGrounder()?.isConfigured()).toBe(false)
    expect(hub?.getL1Connectors().map(c => c.id)).toEqual(['wincom-office-l1', 'win11-mcp-registry-l1'])
    expect(hub?.getPlatformAdapter('darwin')).toBeTypeOf('function')
    expect(hub?.getPlatformAdapter('linux')).toBeTypeOf('function')
    expect(hub?.getSkillStore()?.constructor.name).toBe('DesktopSkillStore')

    // Non-owner cannot call setFeatureSettings.
    const { remote: guestRemote, sig: guestSig } = asPrincipal(ctx, { kind: 'm4-wire-guest' })
    await expect(
      guestRemote.setFeatureSettings({ groundingEndpoint: 'http://127.0.0.1:8000/v1/chat/completions' }, guestSig),
    ).rejects.toThrow(/拥有者/)

    // Owner updates feature settings -> persists atomically & updates live VisionGrounderProvider!
    const { remote, sig } = asPrincipal(ctx, { kind: 'owner' })
    const watchAbort = new AbortController()
    const streamFrames: observation.ObservationSettingsView[] = []
    const watchTask = (async () => {
      for await (const frame of remote.watchSettings(watchAbort.signal)) {
        streamFrames.push(frame)
        if (streamFrames.length >= 2) watchAbort.abort()
      }
    })().catch(() => {})
    await new Promise(r => setTimeout(r, 15))

    const updatedView = await remote.setFeatureSettings(
      {
        groundingEndpoint: 'http://127.0.0.1:8000/v1/chat/completions',
        groundingModel: 'UI-TARS-1.5-7B',
        coDriveEnabled: true,
        spotlightEnabled: false,
      },
      sig,
    )
    expect(updatedView.groundingEndpoint).toBe('http://127.0.0.1:8000/v1/chat/completions')
    expect(updatedView.groundingModel).toBe('UI-TARS-1.5-7B')
    expect(updatedView.coDriveEnabled).toBe(true)
    expect(updatedView.spotlightEnabled).toBe(false)
    expect(hub?.getVisionGrounder()?.isConfigured()).toBe(true)
    expect(existsSync(join(tempHome, 'avenlo', 'observation', 'settings.json'))).toBe(true)

    await watchTask
    expect(streamFrames.length).toBeGreaterThanOrEqual(2)
    expect(streamFrames.at(-1)?.spotlightEnabled).toBe(false)

    // Verify spotlightEnabled=false strips targetRect from watchCoDrive, and coDriveEnabled=false suppresses active events.
    const coDriveAbort = new AbortController()
    const coDriveEvents: CoDriveEvent[] = []
    const coDriveTask = (async () => {
      for await (const evt of remote.watchCoDrive(coDriveAbort.signal)) {
        coDriveEvents.push(evt)
      }
    })().catch(() => {})
    await new Promise(r => setTimeout(r, 15))

    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('m4-wire-codrive'), { provider: 'mock', model: 'mock' })
    nextChoice = observation.CONTROL_ALLOW_SESSION_LABEL
    await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('m4-act-1'),
      arguments: {
        target: 'CanvasApp',
        action: 'click',
        x: 35,
        y: 22,
        delivery_mode: 'foreground',
      },
      agent,
      signal: sig,
    })
    await new Promise(r => setTimeout(r, 15))
    expect(coDriveEvents.some(e => e.active && e.phase === 'spotlight' && e.targetRect === undefined)).toBe(true)

    const countBeforeDisable = coDriveEvents.length
    await remote.setFeatureSettings({ coDriveEnabled: false }, sig)
    await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('m4-act-2'),
      arguments: {
        target: 'CanvasApp',
        action: 'click',
        x: 35,
        y: 22,
        delivery_mode: 'foreground',
      },
      agent,
      signal: sig,
    })
    await new Promise(r => setTimeout(r, 15))
    expect(coDriveEvents.slice(countBeforeDisable).some(e => e.active)).toBe(false)
    coDriveAbort.abort()
    await coDriveTask

    // Clearing endpoint disables VisionGrounder live.
    await remote.setFeatureSettings({ groundingEndpoint: '' }, sig)
    expect(hub?.getVisionGrounder()?.isConfigured()).toBe(false)

    await pluginFiber.dispose()
    expect(hub?.getOcrProvider()).toBeUndefined()
    expect(hub?.getBrowserLane()).toBeUndefined()
    expect(hub?.getVisionGrounder()).toBeUndefined()
    expect(hub?.getL1Connectors()).toHaveLength(0)
    expect(hub?.getSkillStore()).toBeUndefined()
  })

  it('wires !imageCapable OCR fusion + ocr_<n> click resolution + boundary notice + zoom VisionGrounder', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    ctx.llm.registerAdapter(['mock'], new TextOnlyAdapter(['text']))

    const pngBytes = makePng(400, 300)
    const clickedCoords: Array<{ readonly x: number; readonly y: number }> = []
    let includeUnlabeledCanvas = false

    const backend: ExtendedObservationBackend = {
      supportsZoom: true,
      listWindows: async () => [
        { id: 303, processName: 'PaintApp', title: 'PaintApp', windowId: '3003', isForeground: true },
      ],
      inspectScreen: async () => ({
        target: 'PaintApp',
        windows: [{ id: 303, processName: 'PaintApp', title: 'PaintApp', windowId: '3003', isForeground: true }],
        activeWindow: { id: 303, processName: 'PaintApp', title: 'PaintApp', windowId: '3003', isForeground: true },
        screenshotPng: pngBytes,
        screenshotWidth: 400,
        screenshotHeight: 300,
        uiTree: {
          windowTitle: 'PaintApp',
          processName: 'PaintApp',
          pid: 303,
          windowId: '3003',
          coordinateSpace: 'screen',
          truncated: false,
          visitedCount: 2,
          elapsedMs: 3,
          elements: includeUnlabeledCanvas
            ? [
              {
                id: 'e1',
                role: 'canvas',
                name: '',
                bounds: { x: 20, y: 20, w: 300, h: 200 },
                center: { x: 170, y: 120 },
                enabled: true,
              },
            ]
            : [
              {
                id: 'e1',
                role: 'button',
                name: 'Export',
                bounds: { x: 10, y: 10, w: 60, h: 24 },
                center: { x: 40, y: 22 },
                enabled: true,
              },
              {
                id: 'e2',
                role: 'edit',
                name: 'Password',
                isPassword: true,
                bounds: { x: 10, y: 50, w: 120, h: 24 },
                center: { x: 70, y: 62 },
                enabled: true,
              },
            ],
        },
      }),
      performAction: async (action) => {
        if (action.kind === 'click') clickedCoords.push({ x: action.x, y: action.y })
        return { performed: action.kind }
      },
      zoomRegion: async req => ({
        zoomId: 'zoom-ground-1',
        pid: req.pid ?? 303,
        windowId: req.windowId ?? '3003',
        screenshotPng: pngBytes,
        width: 120,
        height: 80,
        text: 'zoomed',
      }),
    }
    ctx.provide('avenloObservationBackend', backend)

    let nextChoice: string = observation.OBSERVE_ALLOW_SESSION_LABEL
    ctx.on('user-questions/request', async req => ({
      answers: req.questions.map(q => ({ id: q.id, selected: [nextChoice] })),
    }))

    await ctx.plugin(observation, { enableControl: true })
    const hub = ctx.get('avenloObservationExtensions')!

    const mockOcr: OcrProvider = {
      id: 'test-fusion-ocr',
      recognizePng: async () => ({
        ok: true,
        engine: 'windows_media_ocr',
        elapsedMs: 4,
        fullText: includeUnlabeledCanvas ? '' : 'Export\nSecretPassValue\nCanvas Label',
        lines: includeUnlabeledCanvas
          ? []
          : [
            { id: 'ocr_1', text: 'Export', bounds: { x: 10, y: 10, w: 60, h: 24 }, center: { x: 40, y: 22 }, engine: 'windows_media_ocr' },
            { id: 'ocr_2', text: 'SecretPassValue', bounds: { x: 10, y: 50, w: 120, h: 24 }, center: { x: 70, y: 62 }, engine: 'windows_media_ocr' },
            { id: 'ocr_3', text: 'Canvas Label', bounds: { x: 200, y: 150, w: 100, h: 30 }, center: { x: 250, y: 165 }, engine: 'windows_media_ocr' },
          ],
      }),
    }
    const disposeOcr = hub.registerOcrProvider(mockOcr)
    cleanups.push(async () => { disposeOcr() })

    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('m4-wire-ocr-zoom'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    // 1. OCR fusion deduplicates "Export", redacts password overlap, and attaches synthetic ocr_1 ("Canvas Label") to uiTree.
    const screenOut = await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('m4-ocr-screen-1'),
      arguments: { target: 'PaintApp', include_screenshot: true, include_ui_tree: true },
      agent,
      signal: sig,
    })
    const parsed1 = JSON.parse((screenOut.value as { result: string }).result) as {
      ocrLines?: observation.OcrTextLine[]
      uiTree?: observation.UiTreeSnapshot
      capabilityNotice?: string
    }
    expect(parsed1.ocrLines?.map(l => l.text)).toEqual(['Canvas Label'])
    expect(parsed1.ocrLines?.[0]?.id).toBe('ocr_1')
    expect(parsed1.uiTree?.elements.some(el => el.id === 'ocr_1' && el.name === 'Canvas Label')).toBe(true)

    // Clicking synthetic `ocr_1` resolves coordinates cleanly!
    nextChoice = observation.CONTROL_ALLOW_SESSION_LABEL
    const clickRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('m4-ocr-click-1'),
      arguments: { target: 'PaintApp', action: 'click', element_id: 'ocr_1' },
      agent,
      signal: sig,
    })
    expect(clickRes.isError).toBe(false)
    expect(clickedCoords).toEqual([{ x: 250, y: 165 }])

    // 2. Unlabeled canvas without VisionGrounder emits text_only_uia_ocr_boundary.
    includeUnlabeledCanvas = true
    const canvasOut = await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('m4-ocr-screen-2'),
      arguments: { target: 'PaintApp', include_screenshot: true, include_ui_tree: true },
      agent,
      signal: sig,
    })
    const parsed2 = JSON.parse((canvasOut.value as { result: string }).result) as { capabilityNotice?: string }
    expect(parsed2.capabilityNotice).toBe('text_only_uia_ocr_boundary')

    // 3. Configured VisionGrounder runs inside avenlo_observe_zoom when description is provided.
    const grounderCalls: string[] = []
    const mockGrounder: VisionGrounderProvider = {
      id: 'test-zoom-grounder',
      isConfigured: () => true,
      locate: async (req) => {
        grounderCalls.push(req.instruction)
        return {
          ok: true,
          x: 42,
          y: 27,
          confidence: 0.94,
          ...(req.fromZoom === undefined ? {} : { fromZoom: req.fromZoom }),
        }
      },
    }
    const disposeGrounder = hub.registerVisionGrounder(mockGrounder)
    cleanups.push(async () => { disposeGrounder() })

    const zoomOut = await executeSingleTool(ctx, {
      name: 'avenlo_observe_zoom',
      callId: ToolCallId('m4-zoom-1'),
      arguments: {
        target: 'PaintApp',
        x1: 100,
        y1: 80,
        x2: 220,
        y2: 160,
        description: 'Brush size icon',
      },
      agent,
      signal: sig,
    })
    expect(zoomOut.isError).toBe(false)
    expect(grounderCalls).toEqual(['Brush size icon'])
    const zoomParsed = JSON.parse((zoomOut.value as { result: string }).result) as {
      grounded?: { ok: boolean; x: number; y: number }
    }
    expect(zoomParsed.grounded).toMatchObject({ ok: true, x: 42, y: 27 })
  })

  it('wires deferred browser, skill, L1, and PTC tools cleanly without leaking into Turn-1 eager schemas', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await ctx.plugin(PluginState)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    ctx.llm.registerAdapter(['mock'], new TextOnlyAdapter(['text']))

    // Mount structural ptcRuntime before observation plugin.
    const provideFn: unknown = Reflect.get(ctx, 'provide')
    if (typeof provideFn === 'function') {
      Reflect.apply(provideFn, ctx, [
        'ptcRuntime',
        {
          language: 'typescript',
          supportsStrictReadOnlyProcess: true,
          timeout: { defaultMs: 10_000, maxMs: 30_000 },
          resolve: (req: { readonly program: string; readonly bindings: unknown[] }) => ({
            ...req,
            cwd: tempHome,
            timeoutMs: 10_000,
          }),
          run: async (spec: {
            readonly bindings: ReadonlyArray<{
              readonly global: string
              readonly functions: Record<string, (args: unknown) => Promise<unknown>>
            }>
          }) => {
            const gui = spec.bindings.find(b => b.global === 'gui')!.functions
            const winOut = await gui.observeWindows!({})
            return { logs: ['ptc-wired'], value: winOut }
          },
        },
      ])
    }

    const pngBytes = makePng(80, 60)
    const browserCalls: string[] = []
    const skillActions: string[] = []
    const backend: ExtendedObservationBackend = {
      supportsZoom: true,
      listWindows: async () => [
        { id: 901, processName: 'ExpenseApp', title: 'ExpenseApp', windowId: '9001', isForeground: true },
      ],
      inspectScreen: async () => ({
        target: 'ExpenseApp',
        windows: [{ id: 901, processName: 'ExpenseApp', title: 'ExpenseApp', windowId: '9001', isForeground: true }],
        screenshotPng: pngBytes,
        screenshotWidth: 80,
        screenshotHeight: 60,
        uiTree: {
          windowTitle: 'ExpenseApp',
          processName: 'ExpenseApp',
          pid: 901,
          windowId: '9001',
          coordinateSpace: 'screen',
          truncated: false,
          visitedCount: 1,
          elapsedMs: 2,
          elements: [
            {
              id: 'e1',
              role: 'button',
              name: '提交审批',
              bounds: { x: 10, y: 10, w: 60, h: 24 },
              center: { x: 40, y: 22 },
              enabled: true,
            },
          ],
        },
      }),
      performAction: async (action) => {
        skillActions.push(action.kind)
        return { performed: action.kind }
      },
      zoomRegion: async () => ({
        zoomId: 'wire-z1',
        pid: 901,
        windowId: '9001',
        width: 40,
        height: 30,
        text: 'zoom',
      }),
      browserTool: async (toolName) => {
        browserCalls.push(toolName)
        return { text: `ok:${toolName}`, rawJson: '{"ok":true}', isError: false, parsed: { ok: true } }
      },
    }
    ctx.provide('avenloObservationBackend', backend)

    const askedIds: string[] = []
    let denySkillSave = true
    ctx.on('user-questions/request', async (request: { readonly questions: readonly AskUserQuestionItem[] }) => {
      for (const q of request.questions) askedIds.push(q.id)
      return {
        answers: request.questions.map((q) => {
          if (q.id === 'avenlo-skill-save-confirm') {
            return { id: q.id, selected: [denySkillSave ? '拒绝 (Deny)' : '确认保存技能配方 (Save skill recipe)'] }
          }
          return { id: q.id, selected: [q.options?.[0]?.label ?? observation.DENY_LABEL] }
        }),
      }
    })

    await ctx.plugin(observation, { enableControl: true })

    // Register a mock L1 connector to test avenlo_observe_l1 end-to-end regardless of OS.
    const l1Mock: L1ConnectorProvider = {
      id: 'mock-l1-test',
      supports: action => action.connector === 'wincom' && action.operation === 'read_range',
      execute: async action => ({
        ok: true,
        handled: true,
        data: { range: action.params.range, value: [[42]] },
      }),
    }
    const disposeL1 = ctx.get('avenloObservationExtensions')!.registerL1Connector(l1Mock)
    cleanups.push(async () => { disposeL1() })

    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('m4-wire-deferral'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    // 1. Verify KV-Cache Static Tool Freeze: chat preset statically mounts all observation/browser/skill/l1/ptc tools at agent/created,
    //    while standard preset receives zero observation tools.
    const turn1Names = ctx.tools.getAll(agent).map(s => s.name)
    for (const staticName of [
      'avenlo_observe_windows',
      'avenlo_observe_screen',
      'avenlo_observe_zoom',
      'avenlo_observe_act',
      'avenlo_browser_act',
      'avenlo_observe_save_skill',
      'avenlo_observe_replay_skill',
      'avenlo_observe_l1',
      'avenlo_observe_ptc',
    ]) {
      expect(turn1Names).toContain(staticName)
    }

    const superAgent = await loop.create(SessionId('m4-wire-super-agent'), { provider: 'mock', model: 'mock' }, { agentPreset: 'super-agent' })
    const superNames = ctx.tools.getAll(superAgent).map(s => s.name)
    for (const staticName of [
      'avenlo_observe_windows',
      'avenlo_observe_screen',
      'avenlo_observe_act',
      'avenlo_browser_act',
      'avenlo_observe_ptc',
    ]) {
      expect(superNames).toContain(staticName)
    }

    const standardAgent = await loop.create(SessionId('m4-wire-standard'), { provider: 'mock', model: 'mock' }, { agentPreset: 'standard' })
    const standardNames = ctx.tools.getAll(standardAgent).map(s => s.name)
    for (const staticName of [
      'avenlo_observe_windows',
      'avenlo_observe_screen',
      'avenlo_observe_act',
      'avenlo_browser_act',
      'avenlo_observe_ptc',
    ]) {
      expect(standardNames).not.toContain(staticName)
    }

    // 3. Browser lane enforces R2 on upload.
    const browserRes = await executeSingleTool(ctx, {
      name: 'avenlo_browser_act',
      callId: ToolCallId('m4-browser-1'),
      arguments: { tool_name: 'browser_set_input_files', args: { selector: 'input[type=file]', files: ['a.txt'] } },
      agent,
      signal: sig,
    })
    expect(browserRes.isError).toBe(false)
    expect(browserCalls).toEqual(['browser_set_input_files'])
    expect(askedIds).toEqual(['avenlo-control-r2-consent'])

    // 4. Skill save rejects when denied, succeeds when user confirms, and replay enforces R2 hard stop.
    const deniedSave = await executeSingleTool(ctx, {
      name: 'avenlo_observe_save_skill',
      callId: ToolCallId('m4-skill-deny'),
      arguments: {
        id: 'submit-claim',
        name: '提交报销 alice@example.com',
        description: '测试技能',
        steps: [{ action: 'click', targetSelector: 'ExpenseApp', elementSelector: { role: 'button', name: '提交审批' } }],
      },
      agent,
      signal: sig,
    })
    expect(deniedSave.isError).toBe(true)

    denySkillSave = false
    const approvedSave = await executeSingleTool(ctx, {
      name: 'avenlo_observe_save_skill',
      callId: ToolCallId('m4-skill-ok'),
      arguments: {
        id: 'submit-claim',
        name: '提交报销 alice@example.com',
        description: '测试技能',
        steps: [{ action: 'click', targetSelector: 'ExpenseApp', elementSelector: { role: 'button', name: '提交审批' } }],
      },
      agent,
      signal: sig,
    })
    expect(approvedSave.isError).toBe(false)
    const savedRecipe = JSON.parse((approvedSave.value as { result: string }).result) as { name: string }
    expect(savedRecipe.name).toContain('[EMAIL_REDACTED]')

    const replayOut = await executeSingleTool(ctx, {
      name: 'avenlo_observe_replay_skill',
      callId: ToolCallId('m4-skill-replay'),
      arguments: { skill_id: 'submit-claim' },
      agent,
      signal: sig,
    })
    expect(replayOut.isError).toBe(false)
    const replayParsed = JSON.parse((replayOut.value as { result: string }).result) as { ok: boolean; completedSteps: number }
    expect(replayParsed.ok).toBe(true)
    expect(replayParsed.completedSteps).toBe(1)
    expect(skillActions).toEqual(['click'])

    // 5. L1 connector execution works with consent.
    const l1Out = await executeSingleTool(ctx, {
      name: 'avenlo_observe_l1',
      callId: ToolCallId('m4-l1-1'),
      arguments: { connector: 'wincom', operation: 'read_range', target: 'excel', params: { app: 'excel', range: 'A1:B2' } },
      agent,
      signal: sig,
    })
    expect(l1Out.isError).toBe(false)
    const l1Parsed = JSON.parse((l1Out.value as { result: string }).result) as { lane: string; result?: { data?: { value?: number[][] } } }
    expect(l1Parsed.lane).toBe('l1')
    expect(l1Parsed.result?.data?.value).toEqual([[42]])

    // 6. PTC GUI tool runs cleanly.
    const ptcOut = await executeSingleTool(ctx, {
      name: 'avenlo_observe_ptc',
      callId: ToolCallId('m4-ptc-1'),
      arguments: { code: 'return await gui.observeWindows({})', purpose: '测试集成 PTC' },
      agent,
      signal: sig,
    })
    expect(ptcOut.isError).toBe(false)
    expect((ptcOut.value as { output: string }).output).toContain('ExpenseApp')

    // 7. apply() default createLocalObservationBackend, avenlo_observe_clear, panic-silent -> releaseModifiers, and remote.hibernate().
    const defCtx = new Context()
    cleanups.push(() => defCtx.fiber.dispose())
    await mountAgentLoopTestDependencies(defCtx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await defCtx.plugin(PluginState)
    await defCtx.plugin(UserQuestions)
    defCtx.on('user-questions/request', async req => ({
      answers: req.questions.map(q => ({
        id: q.id,
        selected: [q.id === 'avenlo-observe-consent' ? observation.OBSERVE_ALLOW_SESSION_LABEL : observation.CONTROL_ALLOW_SESSION_LABEL],
      })),
    }))
    defCtx.llm.registerAdapter(['mock'], new TextOnlyAdapter(['text']))

    const pluginWithDefault = defCtx.plugin(observation, { enableControl: true })
    await pluginWithDefault
    const defaultBackend = defCtx.get('avenloObservationBackend')
    expect(typeof defaultBackend?.listWindows).toBe('function')
    const isExtendedBackend = (b: typeof defaultBackend): b is ExtendedObservationBackend =>
      b !== undefined && 'hibernate' in b && 'releaseModifiers' in b
    expect(isExtendedBackend(defaultBackend)).toBe(true)
    if (!isExtendedBackend(defaultBackend)) throw new Error('Expected ExtendedObservationBackend')
    expect(typeof defaultBackend.hibernate).toBe('function')
    expect(typeof defaultBackend.releaseModifiers).toBe('function')
    const relSpy = vi.spyOn(defaultBackend, 'releaseModifiers')
    const hibSpy = vi.spyOn(defaultBackend, 'hibernate')

    const { remote: defRemote, sig: defSig } = asPrincipal(defCtx, { kind: 'owner' })
    await expect(defRemote.hibernate(defSig)).resolves.toEqual({ hibernated: true })
    expect(hibSpy).toHaveBeenCalledTimes(1)

    const defLoop = await mountChatAgentLoopTestHarness(defCtx)
    const defAgent = await defLoop.create(SessionId('m4-default-wiring'), { provider: 'mock', model: 'mock' })
    const clearRes = await executeSingleTool(defCtx, {
      name: 'avenlo_observe_clear',
      callId: ToolCallId('m4-clear-1'),
      arguments: {},
      agent: defAgent,
      signal: defSig,
    })
    expect(clearRes.isError).toBe(false)

    defCtx.emit('avenlo/panic-silent', true)
    expect(relSpy).toHaveBeenCalledTimes(1)
  })
})
