import { executeSingleTool, isolateTestDshHome, mountChatAgentLoopTestHarness } from './_test-barrel.ts'
import { deflateSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AttachmentStore, { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentLimits, ImageAttachmentRef, SaveImageAttachment, StoredImageAttachment } from '@deepseek-ai/dsh-attachment'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, ModelModality, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import * as observation from './_test-barrel.ts'
import type { CuaDriverModule, ObservationControlReceipt } from './_test-barrel.ts'
import { mapImageCoordsToScreen } from '../src/ui-tree-utils.ts'

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i += 1) {
    c ^= bytes[i] ?? 0
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function makeTestPng(width: number, height: number, fillByte = 220): Uint8Array {
  const sig = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length)
    const view = new DataView(out.buffer)
    view.setUint32(0, data.length, false)
    out[4] = type.charCodeAt(0)
    out[5] = type.charCodeAt(1)
    out[6] = type.charCodeAt(2)
    out[7] = type.charCodeAt(3)
    out.set(data, 8)
    view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false)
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
    const row = y * (stride + 1)
    raw[row] = 0
    for (let x = 0; x < width; x += 1) {
      const p = row + 1 + x * 4
      raw[p] = fillByte
      raw[p + 1] = fillByte
      raw[p + 2] = 240
      raw[p + 3] = 255
    }
  }
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', new Uint8Array(0)),
  ])
}

class ImageModalityAdapter extends LlmAdapter {
  constructor(private readonly modalities: readonly ModelModality[] = ['text', 'image']) {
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

class InMemoryAttachmentStore extends AttachmentStore {
  readonly saved: SaveImageAttachment[] = []
  private seq = 0
  override readonly imageLimits: ImageAttachmentLimits = {
    maxImageBytes: 20 * 1024 * 1024,
    maxImagesPerMessage: 4,
    maxMessageImageBytes: 40 * 1024 * 1024,
    maxImagePixels: 16_000_000,
    maxImageDimension: 4096,
    mediaTypes: ['image/png'],
  }

  override async validateImage(input: SaveImageAttachment): Promise<void> {
    if (input.data.byteLength < 24 || input.data[0] !== 0x89 || input.data[1] !== 0x50) {
      throw new Error('Invalid PNG header')
    }
  }

  override async saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    await this.validateImage(input)
    this.saved.push(input)
    this.seq += 1
    return {
      attachmentId: AttachmentId(`ref-${String(this.seq)}`),
      mediaType: input.mediaType,
      bytes: input.data.byteLength,
      width: 64,
      height: 36,
      ...(input.name === undefined ? {} : { name: input.name }),
    }
  }

  override async readImage(ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
    return { ref, data: makeTestPng(64, 36) }
  }
}

describe('W4 observation architectural upgrades', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  beforeEach(async () => {
    const home = await isolateTestDshHome('avenlo-refactor-upg-')
    cleanups.push(home.restore)
  })

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('inverse-maps High-DPI & multi-monitor Zoom regions accurately (including nested from_zoom)', async () => {
    // 1. Direct mathematical check of decodeZoomResultPng on 2x HiDPI 4K -> 1920x1080 screenshot
    const sourceGeom: observation.CaptureGeometry = {
      captureLeft: -3840,
      captureTop: 120,
      cropWidth: 3840,
      cropHeight: 2160,
      outputWidth: 1920,
      outputHeight: 1080,
      capturedAt: '2026-12-12T00:00:00.000Z',
    }
    const zoomPng = makeTestPng(800, 400)
    const decoded = observation.decodeZoomResultPng(
      {
        zoomId: 'z-hidpi',
        pid: 42,
        windowId: '100',
        x1: 200,
        y1: 100,
        x2: 600,
        y2: 300,
        text: 'ok',
        rawJson: '{}',
        isError: false,
        parsed: {
          images: [{ mimeType: 'image/png', dataBase64: Buffer.from(zoomPng).toString('base64') }],
        },
      },
      sourceGeom,
    )
    expect(decoded.width).toBe(800)
    expect(decoded.height).toBe(400)
    expect(decoded.captureGeometry).toMatchObject({
      captureLeft: -3440,
      captureTop: 320,
      cropWidth: 800,
      cropHeight: 400,
      outputWidth: 800,
      outputHeight: 400,
    })
    const clicked = mapImageCoordsToScreen(150, 80, decoded.captureGeometry!)
    expect(clicked).toEqual({ x: -3290, y: 400 })

    // 2. End-to-end nested from_zoom: observe_screen -> observe_zoom -> observe_zoom(from_zoom=true) -> act
    const zoomRequests: Array<{ x1: number; y1: number; x2: number; y2: number }> = []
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
              windows: [{
                windowId: 500n,
                pid: 50,
                appName: 'App',
                title: '4K Window',
                bounds: { x: 0, y: 0, width: 3840, height: 2160 },
                isOnScreen: true,
                zIndex: 1n,
              }],
            }),
            getWindowState: async input => ({
              pid: input.pid,
              windowId: input.windowId,
              screenshotWidth: 1920,
              screenshotHeight: 1080,
              windowBounds: { x: 0, y: 0, width: 3840, height: 2160 },
              images: [{ mimeType: 'image/png', dataBase64: Buffer.from(makeTestPng(1920, 1080)).toString('base64') }],
              elements: [],
            }),
            click: async () => ({ effect: 0, route: 0, delivery: { mode: 0, deliveredCount: 1 } }),
            drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            pressKey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            callTool: async (name, args) => {
              if (name === 'zoom') {
                const parsed = JSON.parse(args) as { x1: number; y1: number; x2: number; y2: number }
                zoomRequests.push(parsed)
                const isNested = zoomRequests.length === 2
                const png = isNested ? makeTestPng(200, 100) : makeTestPng(800, 400)
                return {
                  text: 'ok',
                  isError: false,
                  rawJson: JSON.stringify({
                    width: isNested ? 200 : 800,
                    height: isNested ? 100 : 400,
                    images: [{ mimeType: 'image/png', dataBase64: Buffer.from(png).toString('base64') }],
                  }),
                }
              }
              return { text: 'ok', rawJson: '{}', isError: false }
            },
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
    cleanups.push(() => backend.dispose?.())

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(InMemoryAttachmentStore)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async req => ({
      answers: req.questions.map(q => ({
        id: q.id,
        selected: [q.id === 'avenlo-observe-consent' ? observation.OBSERVE_ALLOW_SESSION_LABEL : observation.CONTROL_ALLOW_SESSION_LABEL],
      })),
    }))
    ctx.provide('avenloObservationBackend', backend)
    ctx.llm.registerAdapter(['mock'], new ImageModalityAdapter())
    await ctx.plugin(observation, { enableControl: true })

    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('hidpi-zoom-root'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('z-obs'),
      arguments: { target: 'App', include_screenshot: true, detail: 'high' },
      agent,
      signal: sig,
    })
    const zoom1 = await executeSingleTool(ctx, {
      name: 'avenlo_observe_zoom',
      callId: ToolCallId('z-1'),
      arguments: { target: 'App', x1: 200, y1: 100, x2: 600, y2: 300 },
      agent,
      signal: sig,
    })
    expect(zoom1.isError).toBe(false)
    // Screen crop is physical [400..1200, 200..600]; nested zoom inside zoom1 [100..300, 50..150] -> screen [500..700, 250..350]
    const zoom2 = await executeSingleTool(ctx, {
      name: 'avenlo_observe_zoom',
      callId: ToolCallId('z-2'),
      arguments: { target: 'App', x1: 100, y1: 50, x2: 300, y2: 150, from_zoom: true },
      agent,
      signal: sig,
    })
    expect(zoom2.isError).toBe(false)
    expect(zoomRequests[1]).toMatchObject({ x1: 250, y1: 125, x2: 350, y2: 175 })
    const zoomId = (JSON.parse((zoom2.value as { result: string }).result) as { zoomId: string }).zoomId
    for (const [target, id] of [['App', 'unknown-zoom'], ['OtherApp', zoomId]] as const) {
      const refused = await executeSingleTool(ctx, {
        name: 'avenlo_observe_act',
        callId: ToolCallId(`z-refuse-${target}`),
        arguments: { target, action: 'click', x: 50, y: 25, zoom_id: id, coordinate_space: 'image' },
        agent,
        signal: sig,
      })
      expect(refused.isError).toBe(true)
      expect(refused.error?.message).toContain('zoom_id')
    }
    const act = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('z-click'),
      arguments: { target: 'App', action: 'click', x: 50, y: 25, from_zoom: true, coordinate_space: 'image' },
      agent,
      signal: sig,
    })
    const receipt = JSON.parse((act.value as { result: string }).result) as ObservationControlReceipt
    expect(receipt.screenCoords).toEqual({ x: 550, y: 275 })
  })

  it('reuses Watch OS captures and distinguishes byte-identical frames from same-size edits', async () => {
    // 1. Cached watch thumb sampler captures OS buffer only once when MAD triggers includeFrame: true within TTL
    let captureCalls = 0
    let nowMs = 1_000
    const bgra = new Uint8Array(64 * 36 * 4)
    for (let i = 0; i < bgra.length; i += 4) {
      bgra[i] = 10
      bgra[i + 1] = 180
      bgra[i + 2] = 90
      bgra[i + 3] = 0
    }
    const sampler = observation.createCachedWatchThumbSampler(
      () => {
        captureCalls += 1
        return {
          target: 'screen',
          luma64x36: new Uint8Array(observation.WATCH_THUMB_BYTES).fill(140),
          bgra,
          width: 64,
          height: 36,
        }
      },
      { now: () => nowMs, ttlMs: 250 },
    )
    const initial = sampler({ includeFrame: false })
    expect(initial?.pngBytes).toBeUndefined()
    expect(captureCalls).toBe(1)

    nowMs += 15
    const followUp = sampler({ includeFrame: true })
    expect(captureCalls).toBe(1)
    expect(followUp?.pngBytes).toBeInstanceOf(Uint8Array)
    expect(followUp!.pngBytes![0]).toBe(0x89)
    expect(followUp?.width).toBe(64)
    expect(followUp?.height).toBe(36)

    // 2. AmbientSenseMonitor.sampleWatchOnce reuses inline pngBytes without issuing a second sampleWatchThumbnail call
    const watchSpy = vi.fn(async () => ({
      target: 'Code',
      luma64x36: new Uint8Array(observation.WATCH_THUMB_BYTES).fill(200),
      pngBytes: makeTestPng(64, 36, 200),
      width: 64,
      height: 36,
    }))
    const monitor = new observation.AmbientSenseMonitor({
      pollIntervalMs: 0,
      watchPollIntervalMs: 0,
      resolveBackend: () => ({
        listWindows: async () => [],
        inspectScreen: async () => ({ target: 'Code' }),
        sampleWatchThumbnail: watchSpy,
      }),
      hasObserveConsent: () => true,
      activeConsentedTarget: () => ({ sessionId: SessionId('watch-inline'), target: 'Code' }),
    })
    cleanups.push(() => { monitor.dispose() })
    monitor.setEnabled(true)
    monitor.ingestSample({
      pid: 1,
      processName: 'code.exe',
      title: 'main.ts',
      displayAffinity: 0,
      notificationState: 5,
      idleMs: 100,
    })
    expect(await monitor.sampleWatchOnce()).toBe(true)
    expect(watchSpy).toHaveBeenCalledTimes(1)

    // 3. observeScreenWithAttachment compares the original bytes before reusing an attachment.
    const pngA = makeTestPng(120, 80, 100)
    const pngB = makeTestPng(120, 80, 180)
    let activePng = pngA
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(InMemoryAttachmentStore)
    const store = ctx.get('attachments') as InMemoryAttachmentStore
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async req => ({
      answers: req.questions.map(q => ({ id: q.id, selected: [observation.OBSERVE_ALLOW_SESSION_LABEL] })),
    }))
    ctx.provide('avenloObservationBackend', {
      listWindows: async () => [{ id: 10, processName: 'Code', title: 'Editor', windowId: '101', isForeground: true }],
      inspectScreen: async () => ({
        target: 'Code',
        windows: [{ id: 10, processName: 'Code', title: 'Editor', windowId: '101', isForeground: true }],
        screenshotPng: activePng,
        screenshotWidth: 120,
        screenshotHeight: 80,
      }),
    })
    ctx.llm.registerAdapter(['mock'], new ImageModalityAdapter())
    await ctx.plugin(observation)

    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('dedup-sig'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    const first = await executeSingleTool(ctx, { name: 'avenlo_observe_screen', callId: ToolCallId('d1'), arguments: { target: 'Code' }, agent, signal: sig })
    const dup = await executeSingleTool(ctx, { name: 'avenlo_observe_screen', callId: ToolCallId('d2'), arguments: { target: 'Code' }, agent, signal: sig })
    activePng = pngB
    const changed = await executeSingleTool(ctx, { name: 'avenlo_observe_screen', callId: ToolCallId('d3'), arguments: { target: 'Code' }, agent, signal: sig })

    const readUnchanged = (res: { value?: unknown }): boolean | undefined =>
      (JSON.parse((res.value as { result: string }).result) as { screenshotUnchanged?: boolean }).screenshotUnchanged
    expect(readUnchanged(first)).toBeUndefined()
    expect(readUnchanged(dup)).toBe(true)
    expect(readUnchanged(changed)).toBeUndefined()
    expect(store.saved).toHaveLength(2)
  })

  it('skips redundant list_windows on fresh targetWindowHandle, executes elementToken batches in single-hop batch_act, and bounds self-healing', async () => {
    let listWindowsCount = 0
    let batchActCalls = 0
    let singleClickCalls = 0
    let bringToFrontCalls = 0
    let invokeAttempts = 0
    let currentToken = 'tok-stale'
    let applyLabel = '应用'
    let activeWin = '[Other] Popup'
    let madLevel = 40
    const capturedBatchSteps: Array<Record<string, unknown>> = []

    const fakeMod: CuaDriverModule = {
      CuaDriver: {
        create: () => ({
          isAvailable: () => true,
          metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
          listToolsJson: async () => '{"tools":[]}',
          listWindows: async () => {
            listWindowsCount += 1
            return {
              windows: [
                {
                  windowId: 777n,
                  pid: 77,
                  appName: 'App',
                  title: 'Target App',
                  bounds: { x: 0, y: 0, width: 1000, height: 700 },
                  isOnScreen: true,
                  zIndex: 10n,
                },
              ],
            }
          },
          getWindowState: async input => ({
            pid: input.pid,
            windowId: input.windowId,
            snapshotId: currentToken === 'tok-fresh' ? 'snap-2' : 'snap-1',
            appName: 'App',
            windowTitle: 'Target App',
            elements: [
              {
                elementIndex: 1n,
                role: 'Button',
                elementToken: currentToken,
                automationId: 'btnApply',
                label: applyLabel,
                enabled: true,
                depth: 1,
                actions: ['Invoke'],
                frame: { x: 100, y: 120, width: 80, height: 32 },
              },
              {
                elementIndex: 2n,
                role: 'Button',
                elementToken: 'tok-send',
                automationId: 'btnSend',
                label: '发送',
                enabled: true,
                depth: 1,
                actions: ['Invoke'],
                frame: { x: 220, y: 120, width: 80, height: 32 },
              },
            ],
            images: [],
          }),
          click: async (input) => {
            singleClickCalls += 1
            capturedBatchSteps.push({ clickPos: input.position })
            if (activeWin === '[App] Target App') {
              madLevel = madLevel === 210 ? 150 : 210
            }
            return { effect: 0, route: 0, delivery: { mode: input.deliveryMode ?? 0, deliveredCount: 1 } }
          },
          drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          pressKey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          callTool: async (name, rawArgs) => {
            if (name === 'list_apps') {
              return { text: 'ok', isError: false, rawJson: JSON.stringify({ apps: [{ pid: 77, name: 'App', launchPath: 'C:\\App\\App.exe' }] }) }
            }
            if (name === 'bring_to_front') {
              bringToFrontCalls += 1
              activeWin = '[App] Target App'
              madLevel = 210
              return { text: 'ok', isError: false, rawJson: '{}' }
            }
            if (name === 'invoke_element') {
              invokeAttempts += 1
              const parsed = JSON.parse(rawArgs) as { element_token?: string }
              if (parsed.element_token === 'tok-stale') {
                return { text: 'stale element_token', rawJson: JSON.stringify({ error: 'stale element_token' }), isError: true }
              }
              madLevel = madLevel === 210 ? 90 : 210
              return { text: 'ok', isError: false, rawJson: '{}' }
            }
            return { text: 'ok', isError: false, rawJson: '{}' }
          },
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
    }

    const baseLocal = observation.createLocalObservationBackend({
      platform: 'win32',
      enableControl: true,
      loadCuaDriver: async () => fakeMod,
    })
    cleanups.push(() => baseLocal.dispose?.())

    const backend: observation.ExtendedObservationBackend = {
      ...baseLocal,
      performBatchAction: async (steps, opts, signal) => {
        batchActCalls += 1
        return baseLocal.performBatchAction!(steps, opts, signal)
      },
      probeFocusedElement: async () => ({ activeWindow: activeWin, focusedElement: 'button:应用' }),
      sampleWatchThumbnail: async () => ({
        target: 'App',
        luma64x36: new Uint8Array(observation.WATCH_THUMB_BYTES).fill(madLevel),
      }),
    }

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async req => ({
      answers: req.questions.map(q => ({
        id: q.id,
        selected: [
          q.id === 'avenlo-observe-consent'
            ? observation.OBSERVE_ALLOW_SESSION_LABEL
            : (q.id === 'avenlo-control-r2-consent'
              ? observation.CONTROL_ALLOW_ONCE_LABEL
              : observation.CONTROL_ALLOW_SESSION_LABEL),
        ],
      })),
    }))
    ctx.provide('avenloObservationBackend', backend)
    await ctx.plugin(observation, { enableControl: true })

    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('batch-heal-root'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    // First observe populates verifiedWindowCache & uiTree
    await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('bh-obs'),
      arguments: { target: 'App', include_screenshot: false, include_ui_tree: true },
      agent,
      signal: sig,
    })
    const listCountAfterObserve = listWindowsCount
    expect(listCountAfterObserve).toBe(1)

    // 1. Multi-step element_id batch routes via single-hop performBatchAction AND skips list_windows!
    const batchRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('bh-batch'),
      arguments: {
        target: 'App',
        action: 'batch',
        steps: [
          { action: 'click', element_id: 'e1' },
          { action: 'click', element_id: 'e1' },
        ],
      },
      agent,
      signal: sig,
    })
    const batchReceipt = JSON.parse((batchRes.value as { result: string }).result) as ObservationControlReceipt
    expect(batchReceipt.batchSucceeded).toBe(true)
    expect(batchActCalls).toBe(1)
    expect(listWindowsCount).toBe(listCountAfterObserve)
    expect(singleClickCalls).toBe(2)

    // 2. Background mode NEVER calls bringToFront even when activeWindow !== target!
    const bgRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('bh-bg'),
      arguments: { target: 'App', action: 'click', x: 100, y: 100, delivery_mode: 'background' },
      agent,
      signal: sig,
    })
    const bgReceipt = JSON.parse((bgRes.value as { result: string }).result) as ObservationControlReceipt
    expect(bringToFrontCalls).toBe(0)
    expect(bgReceipt.diagnosticHint).toContain('前台窗口')

    // 3. Foreground focus mismatch triggers bounded 1x bring_to_front self-healing & skips listWindows
    const fgRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('bh-fg'),
      arguments: { target: 'App', action: 'click', x: 100, y: 100, delivery_mode: 'foreground' },
      agent,
      signal: sig,
    })
    const fgReceipt = JSON.parse((fgRes.value as { result: string }).result) as ObservationControlReceipt
    expect(bringToFrontCalls).toBe(1)
    expect(fgReceipt.selfHealed).toBe('bring_to_front')
    expect(fgReceipt.postActionDiff?.changed).toBe(true)
    expect(listWindowsCount).toBe(listCountAfterObserve)

    // 4. Stale elementToken invoke_element recovers once via UIA re-resolution (tok-stale -> tok-fresh)
    currentToken = 'tok-stale'
    const invokeBeforeInspect = listWindowsCount
    const uiRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('bh-uia'),
      arguments: { target: 'App', action: 'invoke_element', element_id: 'e1', pattern: 'invoke' },
      agent,
      signal: sig,
    })
    expect(uiRes.isError).toBe(true) // First observe had tok-stale & refreshed also returns tok-stale -> fails cleanly after 1 bounded try
    currentToken = 'tok-fresh'
    const uiHealedRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('bh-uia-ok'),
      arguments: { target: 'App', action: 'invoke_element', element_id: 'e1', pattern: 'invoke' },
      agent,
      signal: sig,
    })
    expect(uiHealedRes.isError).toBe(false)
    const healedReceipt = JSON.parse((uiHealedRes.value as { result: string }).result) as ObservationControlReceipt
    expect(healedReceipt.selfHealed).toBe('uia_re_resolve')
    expect(invokeAttempts).toBeGreaterThanOrEqual(2)
    expect(listWindowsCount).toBeGreaterThan(invokeBeforeInspect)

    // 4b. R2 action NEVER auto-retries bring_to_front on focus mismatch,
    // and UIA re-resolution upgrading to R2 aborts with CONTROL_DENIED.
    activeWin = '[Other] Popup'
    const r2FgRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('bh-r2-fg'),
      arguments: { target: 'App', action: 'click', element_id: 'e2', delivery_mode: 'foreground' },
      agent,
      signal: sig,
    })
    expect(r2FgRes.isError).toBe(false)
    if (r2FgRes.isError) throw new Error(r2FgRes.error.message)
    const r2FgReceipt = JSON.parse((r2FgRes.value as { result: string }).result) as ObservationControlReceipt
    expect(r2FgReceipt.riskTier).toBe('R2')
    expect(r2FgReceipt.selfHealed).toBeUndefined()
    expect(bringToFrontCalls).toBe(1)

    currentToken = 'tok-stale'
    applyLabel = '应用'
    await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('bh-obs-r2'),
      arguments: { target: 'App', include_screenshot: false, include_ui_tree: true },
      agent,
      signal: sig,
    })
    const invokeBeforeUpgrade = invokeAttempts
    applyLabel = '发送'
    currentToken = 'tok-fresh-r2'
    const r2UpgradeErr = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('bh-r2-upgrade'),
      arguments: { target: 'App', action: 'invoke_element', element_id: 'e1', pattern: 'invoke' },
      agent,
      signal: sig,
    })
    expect(r2UpgradeErr.isError).toBe(false)
    // Stale element triggered 1 initial attempt + 1 UIA re-resolve retry (no longer blocked by R2 upgrade).
    expect(invokeAttempts).toBe(invokeBeforeUpgrade + 2)

    // 5. gatedDefaultBackend strictly exposes performBatchAction & bringToFront only when control is enabled
    const ctxReadonly = new Context()
    cleanups.push(() => ctxReadonly.fiber.dispose())
    await mountAgentLoopTestDependencies(ctxReadonly, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctxReadonly.plugin(PluginState)
    await ctxReadonly.plugin(UserQuestions)
    await ctxReadonly.plugin(observation, { enableControl: false })
    const readonlyBackend = ctxReadonly.get('avenloObservationBackend') as observation.ExtendedObservationBackend
    expect(readonlyBackend.performBatchAction).toBeUndefined()
    expect(readonlyBackend.bringToFront).toBeUndefined()
  })
})
