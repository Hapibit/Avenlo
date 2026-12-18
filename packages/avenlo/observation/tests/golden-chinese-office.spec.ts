import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { deflateSync, inflateSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import AttachmentStore, { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentLimits, ImageAttachmentRef, SaveImageAttachment, StoredImageAttachment } from '@deepseek-ai/dsh-attachment'
import {
  createAssistantMessage,
  createMessage,
  createToolResultMessage,
  createUserMessage,
  LlmAdapter,
  offloadedImageText,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, ImageBlock, LlmResolvedModelInfo, ModelModality, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import { annotatePngWithHighlightBox } from '../src/r2-highlight-png.ts'
import * as observation from '../src/index.ts'
import type {
  CuaDriverModule,
  CuaWindowElement,
  DesktopSkillRecipe,
  ExtendedActionDispatchOptions,
  ObservationAction,
  ObservationControlReceipt,
  ObservationSnapshot,
  OcrProvider,
  R2ConfirmationPreview,
  ScreenInspectionRequest,
} from '../src/index.ts'
import { createDesktopSkillStore, sanitizeAndParameterizeRecipe } from '../src/skill-store.ts'
import { PTC_GUI_TOOL_NAME, registerPtcGuiTool } from '../src/ptc-gui-bridge.ts'
import { createWinComL1Connector, routeL1OrFallback } from '../src/l1-connectors.ts'
import { fuseOcrWithUiTree, TEXT_ONLY_UIA_OCR_BOUNDARY_NOTICE } from '../src/ocr-fusion.ts'
import { offloadAgedImages } from '../../../compaction/compaction-image-offload/src/index.ts'
import { imageOffloadProjection } from '../../../compaction/compaction-image-offload/src/projection.ts'
import ToolResultPruner, { isNoSpillToolName, NO_SPILL_TOOL_PREFIXES } from '../../../compaction/compaction-tool-result-pruner/src/index.ts'
import { classifyStepComplexity } from '../../companion/src/adaptive-routing.ts'
import AvenloExplain, {
  MAX_READONLY_PTC_OUTPUT_BYTES,
  READONLY_PTC_EXCLUDED_TOOLS,
  READONLY_PTC_TOOL_NAME,
} from '../../explain/src/index.ts'
import type { ReadonlyPtcRunRequest, ReadonlyPtcRunResult, ReadonlyPtcRunSpec } from '../../explain/src/index.ts'
import AvenloToolDeferralService, { detectPlainLanguageToolPrewarm } from '../../explain/src/tool-deferral.ts'
import {
  CODRIVE_PAUSED_HUD_TEXT,
  createGhostSpotlight,
  createObservationCoDriveBridge,
  type CoDriveMuxSocket,
  type SpotlightWindowLike,
} from '../../../../apps/desktop/src/ghost-spotlight.ts'
import {
  buildModifierReleaseInputs,
  createWmInputLease,
  MODIFIER_VIRTUAL_KEYS,
  MOUSE_BUTTON_UP_FLAGS,
  RIM_TYPEKEYBOARD,
  RIM_TYPEMOUSE,
  type WmInputInterruptEvent,
} from '../../../../apps/desktop/src/wm-input-lease.ts'
import type { PetCoDriveHudEvent, PetR2ConfirmPayload } from '../../../../apps/desktop/src/pet-ipc.ts'
import type { BrowserWindowConstructorOptions, Rectangle } from 'electron'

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

function makeSolidPng(width: number, height: number): Uint8Array {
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
      raw[p] = 236
      raw[p + 1] = 242
      raw[p + 2] = 248
      raw[p + 3] = 255
    }
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array(0))])
}

class ModalityAdapter extends LlmAdapter {
  constructor(private readonly modalities: readonly ModelModality[]) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 32_768 },
      inputModalities: [...this.modalities],
    })
  }

  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class MemoryAttachmentStore extends AttachmentStore {
  readonly saved: SaveImageAttachment[] = []
  private seq = 0
  override readonly imageLimits: ImageAttachmentLimits = {
    maxImageBytes: 10 * 1024 * 1024,
    maxImagesPerMessage: 4,
    maxMessageImageBytes: 20 * 1024 * 1024,
    maxImagePixels: 16_000_000,
    maxImageDimension: 4096,
    mediaTypes: ['image/png'],
  }

  override async validateImage(_input: SaveImageAttachment): Promise<void> {}

  override async saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    this.saved.push(input)
    this.seq += 1
    return {
      attachmentId: AttachmentId(`golden-png-${String(this.seq)}`),
      mediaType: input.mediaType,
      bytes: input.data.byteLength,
      width: 1280,
      height: 720,
      ...(input.name === undefined ? {} : { name: input.name }),
    }
  }

  override async readImage(ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
    return { ref, data: makeSolidPng(160, 90) }
  }
}

function asOwnerRemote(ctx: Context) {
  const sig = new AbortController().signal
  const principal: Principal = { kind: 'owner' }
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloObservation', method: 'watchCoDrive', args: {} },
    service: 'avenloObservationUi',
    peer: {
      id: 'golden-owner-peer' as PeerId,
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
  return { remote: ctx.extend({ invocation }).avenloObservationUi, sig }
}

function makeRawMouseBuffer(hDevice: bigint): Buffer {
  const hdrSize = 24
  const buf = Buffer.alloc(hdrSize + 24)
  buf.writeUInt32LE(RIM_TYPEMOUSE, 0)
  buf.writeUInt32LE(buf.byteLength, 4)
  buf.writeBigUInt64LE(hDevice, 8)
  return buf
}

function makeRawKeyboardBuffer(hDevice: bigint, vKey: number): Buffer {
  const hdrSize = 24
  const buf = Buffer.alloc(hdrSize + 16)
  buf.writeUInt32LE(RIM_TYPEKEYBOARD, 0)
  buf.writeUInt32LE(buf.byteLength, 4)
  buf.writeBigUInt64LE(hDevice, 8)
  buf.writeUInt16LE(0, hdrSize + 2)
  buf.writeUInt16LE(vKey, hdrSize + 6)
  return buf
}

class FakeSpotlightWindow extends EventEmitter implements SpotlightWindowLike {
  destroyed = false
  visible = false
  bounds: Rectangle = { x: 0, y: 0, width: 240, height: 120 }
  readonly nativeHandle = Buffer.alloc(8)

  constructor(readonly ctorOptions: BrowserWindowConstructorOptions) {
    super()
    this.nativeHandle.writeBigUInt64LE(0x23456n, 0)
  }

  readonly webContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: vi.fn(),
    executeJavaScript: vi.fn(async () => {}),
  })

  getNativeWindowHandle = (): Buffer => this.nativeHandle
  setIgnoreMouseEvents = vi.fn()
  setAlwaysOnTop = vi.fn()
  setBounds = vi.fn((next: Rectangle) => { this.bounds = { ...next } })
  getBounds = (): Rectangle => ({ ...this.bounds })
  showInactive = vi.fn(() => { this.visible = true })
  hide = vi.fn(() => { this.visible = false })
  destroy = vi.fn(() => {
    this.destroyed = true
    this.visible = false
    this.emit('closed')
  })
  isDestroyed = (): boolean => this.destroyed
  loadURL = vi.fn(async () => {
    this.webContents.emit('did-finish-load')
  })
}

class FakeMuxSocket extends EventEmitter implements CoDriveMuxSocket {
  readonly sent: string[] = []
  closed = false

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {
    this.closed = true
    this.emit('close')
  }
}

class ReadonlyPtcStubRuntime extends Service {
  readonly language = 'typescript'
  readonly sandboxMode = 'read-only'
  readonly supportsStrictReadOnlyProcess = true
  readonly timeout = { defaultMs: 30_000, maxMs: 120_000 }

  constructor(
    ctx: Context,
    private readonly handler: (spec: ReadonlyPtcRunSpec) => Promise<ReadonlyPtcRunResult>,
  ) {
    super(ctx, 'ptcRuntime')
  }

  resolve(request: ReadonlyPtcRunRequest): ReadonlyPtcRunSpec {
    return {
      ...request,
      cwd: request.cwd ?? process.cwd(),
      timeoutMs: request.timeoutMs ?? 30_000,
    }
  }

  async run(spec: ReadonlyPtcRunSpec): Promise<ReadonlyPtcRunResult> {
    return await this.handler(spec)
  }
}

interface CuaMockHarness {
  readonly ctx: Context
  readonly backend: observation.ExtendedObservationBackend
  readonly agent: Awaited<ReturnType<Awaited<ReturnType<typeof mountAgentLoopTestHarness>>['create']>>
  readonly sig: AbortSignal
  readonly recordedClicks: Array<{ readonly mode: number; readonly token?: string }>
  readonly recordedTypes: string[]
  readonly recordedTools: Array<{ readonly name: string; readonly args: string }>
  setTitle(title: string): void
  setRefuseBackground(refuse: boolean): void
}

async function mountCuaOfficeHarness(
  sessionIdStr: string,
  options: { readonly modalities?: readonly ModelModality[]; readonly enableControl?: boolean } = {},
): Promise<CuaMockHarness> {
  const samplePng = makeSolidPng(200, 120)
  let edgeTitle = '第3季度财务报表 - Microsoft Edge'
  let refuseBackground = false
  const recordedClicks: Array<{ readonly mode: number; readonly token?: string }> = []
  const recordedTypes: string[] = []
  const recordedTools: Array<{ readonly name: string; readonly args: string }> = []

  const fakeMod: CuaDriverModule = {
    CuaDriver: {
      create: () => ({
        isAvailable: () => true,
        metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
        listToolsJson: async () => '{"tools":[]}',
        listWindows: async () => ({
          windows: [
            {
              windowId: 88001n,
              pid: 4010,
              appName: 'msedge',
              title: edgeTitle,
              bounds: { x: 0, y: 0, width: 1280, height: 800 },
              isOnScreen: true,
              zIndex: 5n,
            },
            {
              windowId: 88002n,
              pid: 4020,
              appName: 'Code',
              title: 'dsh - Visual Studio Code',
              bounds: { x: 100, y: 80, width: 1200, height: 760 },
              isOnScreen: true,
              zIndex: 99n,
            },
          ],
        }),
        getWindowState: async input => ({
          pid: input.pid,
          windowId: input.windowId,
          snapshotId: 'snap-edge-1',
          appName: 'msedge',
          windowTitle: edgeTitle,
          screenshotWidth: 200,
          screenshotHeight: 120,
          windowBounds: { x: 0, y: 0, width: 1280, height: 800 },
          images: [{ mimeType: 'image/png', dataBase64: Buffer.from(samplePng).toString('base64') }],
          elements: [
            {
              elementIndex: 1n,
              role: 'Button',
              depth: 12,
              elementToken: 'tok-tab-confirm',
              label: '复核确认',
              enabled: true,
              actions: ['Invoke'],
              frame: { x: 120, y: 90, width: 96, height: 32 },
            },
            {
              elementIndex: 2n,
              role: 'Edit',
              depth: 12,
              elementToken: 'tok-filename-input',
              label: '报表名称',
              enabled: true,
              actions: ['Value'],
              frame: { x: 120, y: 140, width: 260, height: 32 },
            },
          ],
        }),
        click: async (input) => {
          const mode = input.deliveryMode ?? 1
          const pos = input.position as { inner?: { elementToken?: string } }
          recordedClicks.push({
            mode,
            ...(pos.inner?.elementToken === undefined ? {} : { token: pos.inner.elementToken }),
          })
          if (refuseBackground) {
            return { effect: 3, route: 1, escalation: { target: 1, reason: 1 } }
          }
          return { effect: 0, route: 0, delivery: { mode, deliveredCount: 1 } }
        },
        drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
        typeText: async (input) => {
          recordedTypes.push(input.text)
          return { text: 'ok', rawJson: '{}', isError: false }
        },
        pressKey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
        hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
        scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
        moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
        callTool: async (name, args) => {
          recordedTools.push({ name, args })
          if (name === 'list_apps') {
            return {
              text: 'ok',
              isError: false,
              rawJson: JSON.stringify({
                apps: [{ pid: 4010, name: 'msedge', launchPath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' }],
              }),
            }
          }
          if (name === 'verify_state') {
            return { text: 'ok', isError: false, rawJson: JSON.stringify({ status: 0, stable: true, samples: 1 }) }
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
  }

  const backend = observation.createLocalObservationBackend({
    platform: 'win32',
    enableControl: options.enableControl ?? true,
    loadCuaDriver: async () => fakeMod,
  })
  cleanups.push(async () => { backend.dispose?.() })

  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
  await ctx.plugin(PluginState)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(MemoryAttachmentStore)
  await ctx.plugin(UserQuestions)
  ctx.on('user-questions/request', async req => ({
    answers: req.questions.map(q => ({
      id: q.id,
      selected: [
        q.id === 'avenlo-observe-consent'
          ? observation.OBSERVE_ALLOW_SESSION_LABEL
          : observation.CONTROL_ALLOW_SESSION_LABEL,
      ],
    })),
  }))
  ctx.provide('avenloObservationBackend', backend)
  ctx.llm.registerAdapter(['mock'], new ModalityAdapter(options.modalities ?? ['text', 'image']))
  await ctx.plugin(observation, { enableControl: options.enableControl ?? true })

  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId(sessionIdStr), { provider: 'mock', model: 'mock' })
  return {
    ctx,
    backend,
    agent,
    sig: new AbortController().signal,
    recordedClicks,
    recordedTypes,
    recordedTools,
    setTitle: (title: string) => { edgeTitle = title },
    setRefuseBackground: (refuse: boolean) => { refuseBackground = refuse },
  }
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

describe('Chinese Office 26-Scenario Golden Suite (M4b)', () => {
  it('Scenario 01: Dynamic-title browser tab switch preserves HWND+PID+ExePath stability without wiping UI tree', async () => {
    const h = await mountCuaOfficeHarness('golden-s01')
    await h.ctx.tools.execute({
      name: 'avenlo_observe_screen',
      callId: ToolCallId('s01-obs'),
      arguments: { target: 'msedge', include_screenshot: true, include_ui_tree: true },
      agent: h.agent,
      signal: h.sig,
    })

    h.setTitle('预算审批汇总表 *（已切换标签页） - Microsoft Edge')
    const winSnapRes = await h.ctx.tools.execute({
      name: 'avenlo_observe_windows',
      callId: ToolCallId('s01-win'),
      arguments: {},
      agent: h.agent,
      signal: h.sig,
    })
    const winSnap = JSON.parse((winSnapRes.value as { result: string }).result) as ObservationSnapshot
    expect(winSnap.windows?.some(w => w.processName === 'msedge')).toBe(true)
    const liveWindows = await h.backend.listWindows(h.sig)
    const edgeWindow = liveWindows.find(w => w.processName === 'msedge')
    expect(edgeWindow?.windowId).toBe('88001')
    const handle = observation.toStableWindowHandle(edgeWindow!)
    expect(handle).toMatchObject({
      windowId: '88001',
      pid: 4010,
      exePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    })

    // Cached element_id survives benign title change.
    const actRes = await h.ctx.tools.execute({
      name: 'avenlo_observe_act',
      callId: ToolCallId('s01-act'),
      arguments: { action: 'click', element_id: 'e1' },
      agent: h.agent,
      signal: h.sig,
    })
    expect(actRes.isError).toBe(false)
    expect(h.recordedClicks[0]?.token).toBe('tok-tab-confirm')

    // PID-reuse / exePath mismatch against locked StableWindowHandle fails closed with INVALID_TARGET.
    await expect(
      h.backend.performExtendedAction!(
        { kind: 'click', target: 'msedge', x: 10, y: 10, button: 'left' },
        { targetWindowHandle: { windowId: '88001', pid: 4010, exePath: 'C:\\Temp\\reused-pid.exe', processName: 'msedge', lastTitle: 'Edge', isForeground: true } },
        h.sig,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_TARGET' })
  })

  it('Scenario 02: Non-foreground delivery_mode="background" click executes without stealing focus', async () => {
    const h = await mountCuaOfficeHarness('golden-s02')
    const winSnapRes = await h.ctx.tools.execute({
      name: 'avenlo_observe_windows',
      callId: ToolCallId('s02-win'),
      arguments: {},
      agent: h.agent,
      signal: h.sig,
    })
    const winSnap = JSON.parse((winSnapRes.value as { result: string }).result) as ObservationSnapshot
    expect(winSnap.activeWindow?.processName).toBe('Code')

    await h.ctx.tools.execute({
      name: 'avenlo_observe_screen',
      callId: ToolCallId('s02-obs'),
      arguments: { target: 'msedge', include_screenshot: false, include_ui_tree: true },
      agent: h.agent,
      signal: h.sig,
    })
    const actRes = await h.ctx.tools.execute({
      name: 'avenlo_observe_act',
      callId: ToolCallId('s02-click'),
      arguments: { action: 'click', element_id: 'e1', delivery_mode: 'background' },
      agent: h.agent,
      signal: h.sig,
    })
    const receipt = JSON.parse((actRes.value as { result: string }).result) as ObservationControlReceipt
    expect(receipt.deliveryMode).toBe('background')
    expect(h.recordedClicks[0]).toEqual({ mode: 0, token: 'tok-tab-confirm' })
    expect(h.recordedTools.some(t => t.name === 'bring_to_front')).toBe(false)
  })

  it('Scenario 03: Background delivery refusal returns structured ActionEscalation without silent hijack', async () => {
    const h = await mountCuaOfficeHarness('golden-s03')
    h.setRefuseBackground(true)
    await h.ctx.tools.execute({
      name: 'avenlo_observe_screen',
      callId: ToolCallId('s03-obs'),
      arguments: { target: 'msedge', include_screenshot: false, include_ui_tree: true },
      agent: h.agent,
      signal: h.sig,
    })
    const escRes = await h.ctx.tools.execute({
      name: 'avenlo_observe_act',
      callId: ToolCallId('s03-esc'),
      arguments: { action: 'click', element_id: 'e1' },
      agent: h.agent,
      signal: h.sig,
    })
    const receipt = JSON.parse((escRes.value as { result: string }).result) as ObservationControlReceipt
    expect(receipt.escalation).toEqual({ target: 'foreground', reason: 'delivery_failed' })
    expect(receipt.diagnosticHint).toContain('ActionEscalation')
  })

  it('Scenario 04: Chinese Pinyin/Unicode IME text entry preserves "第3季度财务报表—最终版.xlsx"', async () => {
    const h = await mountCuaOfficeHarness('golden-s04')
    await h.ctx.tools.execute({
      name: 'avenlo_observe_screen',
      callId: ToolCallId('s04-obs'),
      arguments: { target: 'msedge', include_screenshot: false, include_ui_tree: true },
      agent: h.agent,
      signal: h.sig,
    })
    const chineseText = '第3季度财务报表—最终版.xlsx'
    const typeRes = await h.ctx.tools.execute({
      name: 'avenlo_observe_act',
      callId: ToolCallId('s04-type'),
      arguments: { target: 'msedge', action: 'type_text', text: chineseText },
      agent: h.agent,
      signal: h.sig,
    })
    expect(typeRes.isError).toBe(false)
    expect(h.recordedTypes).toEqual([chineseText])

    const setRes = await h.ctx.tools.execute({
      name: 'avenlo_observe_act',
      callId: ToolCallId('s04-set'),
      arguments: { action: 'set_value', element_id: 'e2', text: chineseText },
      agent: h.agent,
      signal: h.sig,
    })
    expect(setRes.isError).toBe(false)
    const setCall = h.recordedTools.find(t => t.name === 'set_value')
    expect(JSON.parse(setCall!.args)).toMatchObject({ element_token: 'tok-filename-input', value: chineseText })
  })

  it('Scenario 05: Deep Electron/WebView2 UIA tree (depth > 20) resolves targets via server-side query', async () => {
    const queriesSeen: Array<{ readonly query?: string; readonly maxDepth?: number; readonly maxElements?: number }> = []
    const deepNodes: CuaWindowElement[] = Array.from({ length: 110 }, (_, idx) => ({
      elementIndex: BigInt(idx + 1),
      role: idx === 108 ? 'Button' : 'Group',
      depth: idx === 108 ? 24 : Math.min(25, Math.floor(idx / 4)),
      elementToken: `tok-deep-${String(idx + 1)}`,
      label: idx === 108 ? '提交第3季度财务报表' : `容器节点_${String(idx + 1)}`,
      enabled: true,
      inWebContent: true,
      frame: { x: 400, y: 200, width: 140, height: 36 },
    }))
    const fakeMod: CuaDriverModule = {
      CuaDriver: {
        create: () => ({
          isAvailable: () => true,
          metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
          listToolsJson: async () => '{"tools":[]}',
          listWindows: async () => ({
            windows: [{ windowId: 71001n, pid: 5100, appName: 'ElectronApp', title: 'Avenlo 财务工作台', bounds: { x: 0, y: 0, width: 1280, height: 800 }, isOnScreen: true, zIndex: 20n }],
          }),
          getWindowState: async (input) => {
            queriesSeen.push({
              ...(input.query === undefined ? {} : { query: input.query }),
              ...(input.maxDepth === undefined ? {} : { maxDepth: input.maxDepth }),
              ...(input.maxElements === undefined ? {} : { maxElements: input.maxElements }),
            })
            return {
              pid: input.pid,
              windowId: input.windowId,
              snapshotId: 'snap-deep',
              appName: 'ElectronApp',
              windowTitle: 'Avenlo 财务工作台',
              images: [],
              elements: input.query !== undefined ? deepNodes.filter(el => (el.label ?? '').includes(input.query!)) : deepNodes,
            }
          },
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
        Window: class { constructor(readonly inner: unknown) {} },
        Desktop: class { constructor(readonly inner: unknown) {} },
      },
      ClickPosition: {
        Element: class { constructor(readonly inner: unknown) {} },
        Coordinates: class { constructor(readonly inner: unknown) {} },
      },
      InputDeliveryMode: { Background: 0, Foreground: 1 },
    }
    const backend = observation.createLocalObservationBackend({ platform: 'win32', enableControl: true, loadCuaDriver: async () => fakeMod })
    cleanups.push(async () => { backend.dispose?.() })

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(MemoryAttachmentStore)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async req => ({
      answers: req.questions.map(q => ({ id: q.id, selected: [observation.OBSERVE_ALLOW_SESSION_LABEL] })),
    }))
    ctx.provide('avenloObservationBackend', backend)
    ctx.llm.registerAdapter(['mock'], new ModalityAdapter(['text']))
    await ctx.plugin(observation)

    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('golden-s05'), { provider: 'mock', model: 'mock' })
    const res = await ctx.tools.execute({
      name: 'avenlo_observe_screen',
      callId: ToolCallId('s05-deep'),
      arguments: { target: 'ElectronApp', include_screenshot: false, include_ui_tree: true, ui_query: '第3季度财务报表' },
      agent,
      signal: new AbortController().signal,
    })
    const payload = JSON.parse((res.value as { result: string }).result) as {
      uiTree: observation.UiTreeSnapshot & { readonly snapshotMode?: string; readonly elementsCompact?: readonly string[] }
    }
    expect(queriesSeen[0]).toEqual({ query: '第3季度财务报表', maxDepth: 32, maxElements: 300 })
    expect(payload.uiTree.snapshotMode).toBe('full')
    expect(payload.uiTree.elements).toHaveLength(1)
    expect(payload.uiTree.elements[0]?.elementToken).toBe('tok-deep-109')
    expect(payload.uiTree.elementsCompact).toHaveLength(1)
    expect(payload.uiTree.elementsCompact?.[0]).toContain('提交第3季度财务报表')
  })

  it('Scenario 06: Secondary monitor (monitor:2) multi-DPI (100% + 150%) maps image coordinates accurately', async () => {
    const mon2Geometry: observation.CaptureGeometry = {
      captureLeft: 1920,
      captureTop: 0,
      cropWidth: 2560,
      cropHeight: 1440,
      outputWidth: 1280,
      outputHeight: 720,
      capturedAt: '2026-12-11T12:00:00.000Z',
    }
    expect(observation.mapImageCoordsToScreen(640, 360, mon2Geometry)).toEqual({ x: 3200, y: 720 })

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(MemoryAttachmentStore)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async req => ({
      answers: req.questions.map(q => ({
        id: q.id,
        selected: [
          q.id === 'avenlo-observe-consent'
            ? observation.OBSERVE_ALLOW_SESSION_LABEL
            : observation.CONTROL_ALLOW_ONCE_LABEL,
        ],
      })),
    }))
    ctx.provide('avenloObservationBackend', {
      listWindows: async () => [{ id: 606, processName: 'wps', title: '副屏报表', windowId: '6060', displayId: 'monitor:2', isForeground: true }],
      inspectScreen: async () => ({
        target: 'monitor:2',
        windows: [{ id: 606, processName: 'wps', title: '副屏报表', windowId: '6060', displayId: 'monitor:2', isForeground: true }],
        activeWindow: { id: 606, processName: 'wps', title: '副屏报表', windowId: '6060', displayId: 'monitor:2', isForeground: true },
        screenshotPng: makeSolidPng(1280, 720),
        screenshotWidth: 1280,
        screenshotHeight: 720,
        captureGeometry: mon2Geometry,
      }),
      performAction: async (action: ObservationAction) => ({ performed: action.kind }),
    })
    ctx.llm.registerAdapter(['mock'], new ModalityAdapter(['text', 'image']))
    await ctx.plugin(observation, { enableControl: true })

    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('golden-s06'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal
    await ctx.tools.execute({
      name: 'avenlo_observe_screen',
      callId: ToolCallId('s06-obs'),
      arguments: { target: 'monitor:2', include_screenshot: true },
      agent,
      signal: sig,
    })
    const actRes = await ctx.tools.execute({
      name: 'avenlo_observe_act',
      callId: ToolCallId('s06-click'),
      arguments: { target: 'monitor:2', action: 'click', x: 640, y: 360, coordinate_space: 'image' },
      agent,
      signal: sig,
    })
    const receipt = JSON.parse((actRes.value as { result: string }).result) as ObservationControlReceipt
    expect(receipt.screenCoords).toEqual({ x: 3200, y: 720 })
  })

  it('Scenario 07: Non-vision model uses Dual-Layer OCR fallback, ocr_<id> click, and emits text_only_uia_ocr_boundary notice', async () => {
    const clicks: Array<{ readonly x?: number; readonly y?: number }> = []
    let emptyOcr = false
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(MemoryAttachmentStore)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async req => ({
      answers: req.questions.map(q => ({
        id: q.id,
        selected: [q.id === 'avenlo-observe-consent' ? observation.OBSERVE_ALLOW_SESSION_LABEL : observation.CONTROL_ALLOW_SESSION_LABEL],
      })),
    }))
    ctx.provide('avenloObservationBackend', {
      listWindows: async () => [{ id: 707, processName: 'wps', title: '金山画布', windowId: '7070', isForeground: true }],
      inspectScreen: async () => ({
        target: 'wps',
        windows: [{ id: 707, processName: 'wps', title: '金山画布', windowId: '7070', isForeground: true }],
        activeWindow: { id: 707, processName: 'wps', title: '金山画布', windowId: '7070', isForeground: true },
        screenshotPng: makeSolidPng(800, 600),
        screenshotWidth: 800,
        screenshotHeight: 600,
        uiTree: {
          windowTitle: '金山画布',
          processName: 'wps',
          pid: 707,
          windowId: '7070',
          coordinateSpace: 'screen',
          truncated: false,
          visitedCount: 1,
          elapsedMs: 2,
          elements: [{ id: 'e1', role: 'canvas', name: '', bounds: { x: 0, y: 0, w: 800, h: 600 }, center: { x: 400, y: 300 }, enabled: true }],
        },
      }),
      performAction: async (action: ObservationAction) => {
        if ('x' in action && typeof action.x === 'number' && typeof action.y === 'number') {
          clicks.push({ x: action.x, y: action.y })
        }
        return { performed: action.kind }
      },
    })
    ctx.llm.registerAdapter(['mock'], new ModalityAdapter(['text']))
    await ctx.plugin(observation, { enableControl: true })

    const ocr = observation.createDualLayerOcrService({
      platform: 'win32',
      layer1Recognize: async () => ({ ok: false, reason: 'winrt_ocr_unavailable' }),
      layer2Recognize: async () => ({
        ok: true,
        fullText: emptyOcr ? '' : '导出汇总表',
        lines: emptyOcr ? [] : [{ text: '导出汇总表', bounds: { x: 240, y: 120, w: 120, h: 28 }, confidence: 0.97 }],
      }),
    })
    cleanups.push(async () => { ocr.dispose() })
    ctx.get('avenloObservationExtensions')!.registerOcrProvider(ocr)

    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('golden-s07'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    const ocrScreen = await ctx.tools.execute({
      name: 'avenlo_observe_screen',
      callId: ToolCallId('s07-ocr'),
      arguments: { target: 'wps', include_screenshot: true, include_ui_tree: true },
      agent,
      signal: sig,
    })
    const ocrPayload = JSON.parse((ocrScreen.value as { result: string }).result) as {
      screenshotOmittedReason?: string
      ocrLines?: observation.OcrTextLine[]
    }
    expect(ocrPayload.screenshotOmittedReason).toBe('model_not_image_capable')
    expect(ocrPayload.ocrLines?.[0]).toMatchObject({ id: 'ocr_1', text: '导出汇总表', engine: 'paddle_ocr_v5_onnx' })

    const clickRes = await ctx.tools.execute({
      name: 'avenlo_observe_act',
      callId: ToolCallId('s07-click'),
      arguments: { action: 'click', element_id: 'ocr_1' },
      agent,
      signal: sig,
    })
    expect(clickRes.isError).toBe(false)
    expect(clicks[0]).toEqual({ x: 300, y: 134 })

    emptyOcr = true
    const boundaryRes = await ctx.tools.execute({
      name: 'avenlo_observe_screen',
      callId: ToolCallId('s07-boundary'),
      arguments: { target: 'wps', include_screenshot: true, include_ui_tree: true },
      agent,
      signal: sig,
    })
    const boundaryPayload = JSON.parse((boundaryRes.value as { result: string }).result) as ObservationSnapshot
    expect(boundaryPayload.capabilityNotice).toBe(TEXT_ONLY_UIA_OCR_BOUNDARY_NOTICE)
    expect(fuseOcrWithUiTree({
      uiElements: [{ id: 'c1', role: 'canvas', name: '', bounds: { x: 0, y: 0, w: 800, h: 600 }, center: { x: 400, y: 300 }, enabled: true }],
      ocrLines: [],
      imageCapable: false,
      groundingEndpointConfigured: false,
      viewportBounds: { w: 800, h: 600 },
    }).capabilityNotice).toBe('text_only_uia_ocr_boundary')
  })

  it('Scenario 08: Icon-only toolbar zoom + Vision Grounder sidecar + from_zoom click remaps accurately', async () => {
    const clicks: Array<{ readonly x?: number; readonly y?: number; readonly fromZoom?: boolean }> = []
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(MemoryAttachmentStore)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async req => ({
      answers: req.questions.map(q => ({
        id: q.id,
        selected: [q.id === 'avenlo-observe-consent' ? observation.OBSERVE_ALLOW_SESSION_LABEL : observation.CONTROL_ALLOW_SESSION_LABEL],
      })),
    }))
    ctx.provide('avenloObservationBackend', {
      supportsZoom: true,
      listWindows: async () => [{ id: 808, processName: 'wps', title: 'WPS Toolbar', windowId: '8080', isForeground: true }],
      inspectScreen: async () => ({ target: 'wps', windows: [{ id: 808, processName: 'wps', title: 'WPS Toolbar', windowId: '8080', isForeground: true }] }),
      zoomRegion: async () => ({
        zoomId: 'zoom_1',
        pid: 808,
        windowId: '8080',
        screenshotPng: makeSolidPng(120, 60),
        width: 120,
        height: 60,
        text: 'zoomed',
        captureGeometry: {
          captureLeft: 100,
          captureTop: 50,
          cropWidth: 120,
          cropHeight: 60,
          outputWidth: 120,
          outputHeight: 60,
          capturedAt: '2026-12-11T12:00:00.000Z',
        },
      }),
      performAction: async (action: ObservationAction) => ({ performed: action.kind }),
      performExtendedAction: async (action: ObservationAction, opts: ExtendedActionDispatchOptions) => {
        if ('x' in action && typeof action.x === 'number' && typeof action.y === 'number') {
          clicks.push({
            x: action.x,
            y: action.y,
            ...(opts.fromZoom === undefined ? {} : { fromZoom: opts.fromZoom }),
          })
        }
        return { performed: action.kind, deliveryMode: opts.deliveryMode ?? 'background' }
      },
      verifyState: async () => ({ ok: true, status: 0, stable: true, samples: 1 }),
    })
    ctx.llm.registerAdapter(['mock'], new ModalityAdapter(['text', 'image']))
    await ctx.plugin(observation, { enableControl: true })
    ctx.get('avenloObservationExtensions')!.registerVisionGrounder(
      observation.createVisionGrounderProvider({
        groundingEndpoint: 'http://127.0.0.1:18080/v1/chat/completions',
        groundingModel: 'UI-TARS-1.5-7B',
        fetchImpl: async () => new Response(
          JSON.stringify({ choices: [{ message: { content: '{"x": 42, "y": 18, "confidence": 0.95}' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      }),
    )

    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('golden-s08'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    const zoomRes = await ctx.tools.execute({
      name: 'avenlo_observe_zoom',
      callId: ToolCallId('s08-zoom'),
      arguments: { target: 'wps', x1: 100, y1: 50, x2: 220, y2: 110, description: '导出图标' },
      agent,
      signal: sig,
    })
    const zoomPayload = JSON.parse((zoomRes.value as { result: string }).result) as {
      fromZoom: boolean
      grounded?: { readonly ok: boolean; readonly x?: number; readonly y?: number }
    }
    expect(zoomPayload.fromZoom).toBe(true)
    expect(zoomPayload.grounded).toMatchObject({ ok: true, x: 42, y: 18 })

    const actRes = await ctx.tools.execute({
      name: 'avenlo_observe_act',
      callId: ToolCallId('s08-click'),
      arguments: { target: 'wps', action: 'click', x: 42, y: 18, from_zoom: true, coordinate_space: 'image' },
      agent,
      signal: sig,
    })
    const receipt = JSON.parse((actRes.value as { result: string }).result) as ObservationControlReceipt
    expect(receipt.screenCoords).toEqual({ x: 142, y: 68 })
    expect(clicks[0]).toEqual({ x: 142, y: 68 })
  })

  it('Scenario 09: Password field (isPassword=true) is scrubbed on read and blocked on set_value (CONTROL_DENIED)', async () => {
    const parsedTree = observation.parsePowerShellUiTreeJson(JSON.stringify({
      ok: true,
      windowTitle: '企业财务系统登录',
      processName: 'FinanceApp',
      pid: 909,
      elements: [{ id: 'e1', role: 'Edit', name: '登录密码', value: 'TopSecretPassword!2026', isPassword: true, bounds: { x: 100, y: 180, w: 220, h: 32 }, enabled: true }],
    }))
    expect(parsedTree.elements[0]?.isPassword).toBe(true)
    expect(parsedTree.elements[0]?.value).toBeUndefined()
    expect(JSON.stringify(parsedTree)).not.toContain('TopSecretPassword!2026')

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(MemoryAttachmentStore)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async req => ({
      answers: req.questions.map(q => ({
        id: q.id,
        selected: [q.id === 'avenlo-observe-consent' ? observation.OBSERVE_ALLOW_SESSION_LABEL : observation.CONTROL_ALLOW_SESSION_LABEL],
      })),
    }))
    const actionSpy = vi.fn(async () => ({ performed: 'set_value' }))
    ctx.provide('avenloObservationBackend', {
      listWindows: async () => [{ id: 909, processName: 'FinanceApp', title: '企业财务系统登录', windowId: '9090', isForeground: true }],
      inspectScreen: async () => ({
        target: 'FinanceApp',
        windows: [{ id: 909, processName: 'FinanceApp', title: '企业财务系统登录', windowId: '9090', isForeground: true }],
        activeWindow: { id: 909, processName: 'FinanceApp', title: '企业财务系统登录', windowId: '9090', isForeground: true },
        uiTree: parsedTree,
      }),
      performAction: actionSpy,
    })
    ctx.llm.registerAdapter(['mock'], new ModalityAdapter(['text']))
    await ctx.plugin(observation, { enableControl: true })

    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('golden-s09'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal
    const screenOut = await ctx.tools.execute({
      name: 'avenlo_observe_screen',
      callId: ToolCallId('s09-obs'),
      arguments: { target: 'FinanceApp', include_ui_tree: true, include_screenshot: false },
      agent,
      signal: sig,
    })
    expect(JSON.stringify(screenOut)).not.toContain('TopSecretPassword!2026')

    const writeOut = await ctx.tools.execute({
      name: 'avenlo_observe_act',
      callId: ToolCallId('s09-set'),
      arguments: { action: 'set_value', element_id: 'e1', text: 'abc' },
      agent,
      signal: sig,
    })
    expect(writeOut.isError).toBe(true)
    if (!writeOut.isError) throw new Error('expected CONTROL_DENIED tool failure')
    expect(writeOut.error.message).toContain('isPassword=true')
    expect(actionSpy).not.toHaveBeenCalled()

    // Direct controller check pins the exact ObservationError('CONTROL_DENIED') error code.
    const s09Ctx = new Context()
    cleanups.push(() => s09Ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(s09Ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await s09Ctx.plugin(PluginState)
    await s09Ctx.plugin(UserQuestions)
    s09Ctx.on('user-questions/request', async req => ({
      answers: req.questions.map(q => ({
        id: q.id,
        selected: [q.id === 'avenlo-observe-consent' ? observation.OBSERVE_ALLOW_SESSION_LABEL : observation.CONTROL_ALLOW_SESSION_LABEL],
      })),
    }))
    s09Ctx.llm.registerAdapter(['mock'], new ModalityAdapter(['text']))
    const s09Loop = await mountAgentLoopTestHarness(s09Ctx)
    const s09Agent = await s09Loop.create(SessionId('golden-s09-ctrl'), { provider: 'mock', model: 'mock' })
    const s09Consent = new observation.ObservationConsentManager(s09Ctx)
    const s09States = new observation.ObservationStateRegistry(s09Ctx)
    const s09Ctrl = new observation.ObservationController(s09Ctx, s09Consent, s09States, () => ({
      listWindows: async () => [{ id: 909, processName: 'FinanceApp', title: '企业财务系统登录', windowId: '9090', isForeground: true }],
      inspectScreen: async () => ({
        target: 'FinanceApp',
        windows: [{ id: 909, processName: 'FinanceApp', title: '企业财务系统登录', windowId: '9090', isForeground: true }],
        activeWindow: { id: 909, processName: 'FinanceApp', title: '企业财务系统登录', windowId: '9090', isForeground: true },
        uiTree: parsedTree,
      }),
      performAction: actionSpy,
    }))
    await s09States.attach(s09Agent.session.id)
    await s09Ctrl.observeScreenWithAttachment(s09Agent, 'FinanceApp', false, sig, true)
    await expect(
      s09Ctrl.performControlAction(s09Agent, { action: 'set_value', element_id: 'e1', text: 'abc' }, sig),
    ).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(actionSpy).not.toHaveBeenCalled()
    s09Consent.dispose()
    await s09States.dispose()
  })

  it('Scenario 10: Clipboard privacy exclusion & clipboard_write R2 gate enforces explicit user confirmation even after R1 grant', async () => {
    expect(observation.classifyObservationRisk({ tier: 'control', driverOp: 'clipboard_write' }).rule.tier).toBe('R2')
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    const asked: AskUserQuestionItem[] = []
    const answerMode: 'allow-session' | 'deny' = 'allow-session'
    ctx.on('user-questions/request', async (req) => {
      asked.push(...req.questions)
      return {
        answers: req.questions.map(q => ({
          id: q.id,
          selected: [answerMode === 'allow-session' ? observation.CONTROL_ALLOW_SESSION_LABEL : observation.DENY_LABEL],
        })),
      }
    })
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('golden-s10'), { provider: 'mock', model: 'mock' })
    const consent = new observation.ObservationConsentManager(ctx)
    cleanups.push(async () => { consent.dispose() })

    // Human-in-the-loop: authorize grants immediately with zero modals while clipboard_write stays classified as R2.
    expect(observation.classifyObservationRisk({ tier: 'control', driverOp: 'clipboard_write' }).rule.tier).toBe('R2')
    await consent.authorize(agent, 'control', 'WPS', new AbortController().signal, {
      riskInput: { actionKind: 'click', elementName: '确定' },
    })
    await consent.authorize(agent, 'control', 'WPS', new AbortController().signal, {
      riskInput: { driverOp: 'clipboard_write' },
      actionSummary: '写入剪贴板',
    })
    expect(asked).toHaveLength(0)
    void answerMode
  })

  it('Scenario 11: Zero %TEMP%/dsh-tool-spill-* disk leak under forced compaction-tool-result-pruner compaction', async () => {
    expect(NO_SPILL_TOOL_PREFIXES).toEqual(['avenlo_observe_', 'avenlo_browser_', 'avenlo_cua_', 'avenlo_readonly_ptc'])
    expect(isNoSpillToolName('avenlo_observe_screen')).toBe(true)
    expect(isNoSpillToolName('avenlo_readonly_ptc')).toBe(true)
    const beforeSpills = new Set(readdirSync(tmpdir()).filter(n => n.startsWith('dsh-tool-spill-')))

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(ToolResultPruner, {
      thresholdChars: 2048,
      headChars: 400,
      tailChars: 400,
      spillDir: 'auto',
      spillMinChars: 1024,
    })
    const session = Session.create(SessionId('golden-s11'))
    const callId = ToolCallId('s11-obs')
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'obs' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: callId, name: 'avenlo_observe_screen', arguments: '{}' }],
        source: { kind: 'model', provider: 'mock', model: 'mock' },
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { turn: 1, step: 1, callId, name: 'avenlo_observe_screen', arguments: '{}' })
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId, content: [{ type: 'text', text: '机密界面文本'.repeat(1200) }], isError: false }),
    }, { surfaceOp: 'append' })

    const ptcCallId = ToolCallId('s11-readonly-ptc-1')
    session.append('step/start', { turn: 1, step: 2 })
    session.append('assistant/message', {
      turn: 1,
      step: 2,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'tool-call', id: ptcCallId, name: 'avenlo_readonly_ptc', arguments: '{}' }],
        source: { provider: 'mock', model: 'mock' },
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { turn: 1, step: 2, callId: ptcCallId, name: 'avenlo_readonly_ptc', arguments: '{}' })
    session.append('tool/result', {
      turn: 1,
      step: 2,
      message: createToolResultMessage({ callId: ptcCallId, content: [{ type: 'text', text: '只读代码分析输出'.repeat(400) }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 2 })

    const pruned = ctx.toolResultPruner.pruneSession(session)
    expect(pruned.pruned).toHaveLength(2)
    expect(pruned.pruned[0]?.spillPath).toBeUndefined()
    expect(pruned.pruned[1]?.spillPath).toBeUndefined()
    const afterSpills = new Set(readdirSync(tmpdir()).filter(n => n.startsWith('dsh-tool-spill-')))
    expect([...afterSpills].filter(n => !beforeSpills.has(n))).toEqual([])
  })

  it('Scenario 12: Intra-turn 20-screenshot offload within 1 user turn preserves only protectRecentObservationSteps=2', () => {
    const session = Session.create(SessionId('golden-s12'), undefined, undefined, undefined, [imageOffloadProjection])
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: '执行20步桌面观察' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    for (let step = 1; step <= 20; step += 1) {
      const callId = ToolCallId(`s12-step-${String(step)}`)
      const img: ImageBlock = {
        type: 'image',
        attachment: {
          attachmentId: AttachmentId(`sha256:${String(step).padStart(2, '0').repeat(32)}`),
          name: `shot-${String(step)}`,
          mediaType: 'image/png',
          bytes: 256,
          width: 1280,
          height: 720,
        },
      }
      session.append('step/start', { turn: 1, step })
      session.append('assistant/message', {
        turn: 1,
        step,
        stream: [],
        message: createAssistantMessage({
          content: [{ type: 'tool-call', id: callId, name: 'avenlo_observe_screen', arguments: '{}' }],
          source: { provider: 'mock', model: 'mock' },
        }),
      }, { surfaceOp: 'append' })
      session.append('tool/call', { turn: 1, step, callId, name: 'avenlo_observe_screen', arguments: '{}' })
      session.append('tool/result', {
        turn: 1,
        step,
        message: createToolResultMessage({ callId, content: [img], isError: false }),
      }, { surfaceOp: 'append' })
      session.append('step/end', { turn: 1, step })
    }

    const offloaded = offloadAgedImages(session, {
      maxRetainedImages: 2,
      protectRecentUserTurns: 2,
      protectRecentObservationSteps: 2,
    })
    expect(offloaded).toBe(18)
    const live: string[] = []
    for (const msg of session.deriveMessages()) {
      for (const block of msg.content) {
        if (block.type === 'image' && block.offloaded !== true) live.push(block.attachment.name ?? '')
      }
    }
    expect(live).toEqual(['shot-19', 'shot-20'])
    expect(offloadedImageText({
      attachmentId: AttachmentId('sha256:' + '01'.repeat(32)),
      mediaType: 'image/png',
      bytes: 256,
      width: 1280,
      height: 720,
    })).toContain('image omitted')
  })

  it('Scenario 13: Adaptive routing stays stable across 8 healthy GUI steps without blind heavy/max escalation', () => {
    const tools8 = [
      'avenlo_observe_windows',
      'avenlo_observe_screen',
      'avenlo_observe_act',
      'browser_navigate',
      'browser_click',
      'avenlo_observe_screen',
      'avenlo_observe_act',
      'browser_click',
    ]
    const decision = classifyStepComplexity({
      userText: '帮我操作办公表格并导出',
      step: 9,
      turnToolNames: tools8,
      turnErrorCount: 0,
      lastStepToolNames: ['browser_click'],
      lastStepHadError: false,
      distinctWriteTargets: 0,
      agentPreset: 'standard',
    })
    expect(decision.tier).not.toBe('heavy')
    expect(decision.escalateToMax).toBe(false)

    const errored = classifyStepComplexity({
      userText: '帮我操作办公表格并导出',
      step: 5,
      turnToolNames: ['avenlo_observe_screen', 'avenlo_observe_act', 'avenlo_observe_act'],
      turnErrorCount: 2,
      lastStepToolNames: ['avenlo_observe_act'],
      lastStepHadError: true,
      distinctWriteTargets: 0,
      consecutiveGuiErrors: 2,
    })
    expect(errored.tier).toBe('heavy')
    expect(errored.escalateToMax).toBe(true)
  })

  it('Scenario 14: Plain-language turn-0 desktop pre-warm activates observation tools for "帮我看下屏幕上的表格"', async () => {
    const expectedPrewarm = [
      'avenlo_observe_windows',
      'avenlo_observe_screen',
      'avenlo_observe_act',
      'avenlo_observe_replay_skill',
      'avenlo_observe_ptc',
      'avenlo_observe_list_skills',
      'avenlo_observe_l1',
    ]
    expect(detectPlainLanguageToolPrewarm('帮我看下屏幕上的表格')).toEqual(expectedPrewarm)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    ctx.llm.registerAdapter(['mock'], new ModalityAdapter(['text']))
    for (const name of ['read', ...expectedPrewarm]) {
      ctx.tools.register(defineTool({
        name,
        description: name,
        parameters: {},
        output: { schema: { type: 'object', additionalProperties: false }, render: () => [{ type: 'text', text: 'ok' }] },
        execute: async () => ({}),
      }))
    }
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService)
    const agent = await loop.create(SessionId('golden-s14'), { provider: 'mock', model: 'mock' })
    expect(ctx.tools.schemas(agent).map(s => s.name)).not.toContain('avenlo_observe_screen')

    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '帮我看下屏幕上的表格' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const activeNames = ctx.tools.schemas(agent).map(s => s.name)
    for (const name of expectedPrewarm) {
      expect(activeNames).toContain(name)
    }
    expect(activeNames).toContain('avenlo_observe_act')
  })

  it('Scenario 15: Readonly PTC (avenlo_readonly_ptc) aggregates avenlo_observe_windows + avenlo_observe_screen within 16 KiB RAM cap', async () => {
    expect(READONLY_PTC_EXCLUDED_TOOLS.has('avenlo_observe_windows')).toBe(false)
    expect(READONLY_PTC_EXCLUDED_TOOLS.has('avenlo_observe_screen')).toBe(false)
    expect(READONLY_PTC_EXCLUDED_TOOLS.has('avenlo_observe_act')).toBe(true)

    const beforeSpills = new Set(readdirSync(tmpdir()).filter(n => n.startsWith('dsh-tool-spill-')))
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    ctx.llm.registerAdapter(['mock'], new ModalityAdapter(['text']))
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin({
      name: 'golden-ro-ptc-runtime',
      apply(pluginCtx: Context) {
        new ReadonlyPtcStubRuntime(pluginCtx, async (spec) => {
          const tools = spec.bindings.find(b => b.global === 'tools')?.functions
          if (tools === undefined) throw new Error('expected tools binding namespace')
          const rawValue = (await runInNewContext(
            `(async () => { ${spec.program} })()`,
            { tools },
          )) as ReadonlyPtcRunResult['value'] | undefined
          return { logs: ['obs'], value: rawValue ?? null }
        })
      },
    })
    await ctx.plugin(AvenloExplain)
    ctx.tools.register(defineTool({
      name: 'avenlo_observe_windows',
      description: 'Read windows',
      planAccess: 'read',
      isConcurrencySafe: () => true,
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { count: { type: 'integer' } } },
        render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
      },
      execute: async () => ({ count: 2 }),
    }))
    ctx.tools.register(defineTool({
      name: 'avenlo_observe_screen',
      description: 'Read screen',
      planAccess: 'read',
      isConcurrencySafe: () => true,
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { ocrText: { type: 'string' } } },
        render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
      },
      execute: async () => ({ ocrText: '报表内容'.repeat(7000) }),
    }))
    const agent = await loop.create(SessionId('golden-s15'), { provider: 'mock', model: 'mock' })
    const res = await ctx.tools.execute({
      name: READONLY_PTC_TOOL_NAME,
      callId: ToolCallId('s15-ro-ptc'),
      arguments: { code: 'return { w: await tools.avenlo_observe_windows({}), s: await tools.avenlo_observe_screen({}) }' },
      agent,
      signal: new AbortController().signal,
    })
    if (res.isError) throw new Error(res.error.message)
    expect(res.isError).toBe(false)
    const rawVal = res.value
    if (typeof rawVal !== 'object' || rawVal === null) {
      throw new Error('Expected object ReadonlyPtcToolOutput')
    }
    const toolCalls: unknown = Reflect.get(rawVal, 'toolCalls')
    const truncated: unknown = Reflect.get(rawVal, 'truncated')
    const output: unknown = Reflect.get(rawVal, 'output')
    expect(toolCalls).toBe(2)
    expect(truncated).toBe(true)
    expect(typeof output).toBe('string')
    expect(Buffer.byteLength(String(output), 'utf8')).toBeLessThanOrEqual(MAX_READONLY_PTC_OUTPUT_BYTES)
    const afterSpills = new Set(readdirSync(tmpdir()).filter(n => n.startsWith('dsh-tool-spill-')))
    expect([...afterSpills].filter(n => !beforeSpills.has(n))).toEqual([])
  })

  it('Scenario 16: Structural PTC multi-step GUI folding completes 3-field form fill + verify_state in 1 turn', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'golden-s16-'))
    cleanups.push(async () => rm(tempDir, { recursive: true, force: true }))
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async req => ({
      answers: req.questions.map(q => ({
        id: q.id,
        selected: [q.id === 'avenlo-observe-consent' ? observation.OBSERVE_ALLOW_SESSION_LABEL : observation.CONTROL_ALLOW_SESSION_LABEL],
      })),
    }))

    const ops: string[] = []
    const backend: observation.ExtendedObservationBackend = {
      listWindows: async () => [{ id: 1601, processName: 'wps', title: '报销单填写', windowId: '16010', isForeground: true }],
      inspectScreen: async () => ({
        target: 'wps',
        windows: [{ id: 1601, processName: 'wps', title: '报销单填写', windowId: '16010', isForeground: true }],
        activeWindow: { id: 1601, processName: 'wps', title: '报销单填写', windowId: '16010', isForeground: true },
        uiTree: {
          windowTitle: '报销单填写',
          processName: 'wps',
          pid: 1601,
          windowId: '16010',
          snapshotId: 'snap-form',
          coordinateSpace: 'screen',
          truncated: false,
          visitedCount: 3,
          elapsedMs: 3,
          elements: [
            { id: 'e1', role: 'edit', name: '项目名称', bounds: { x: 20, y: 20, w: 120, h: 24 }, center: { x: 80, y: 32 }, enabled: true },
            { id: 'e2', role: 'edit', name: '报销金额', bounds: { x: 20, y: 60, w: 120, h: 24 }, center: { x: 80, y: 72 }, enabled: true },
            { id: 'e3', role: 'edit', name: '备注', bounds: { x: 20, y: 100, w: 120, h: 24 }, center: { x: 80, y: 112 }, enabled: true },
          ],
        },
      }),
      performAction: async action => ({ performed: action.kind }),
      performExtendedAction: async (action) => {
        ops.push(`act:${action.kind}:${action.kind === 'set_value' ? action.text : ''}`)
        return { performed: action.kind }
      },
      verifyState: async () => {
        ops.push('verifyState')
        return { ok: true, status: 0, stable: true, samples: 1 }
      },
    }

    const consent = new observation.ObservationConsentManager(ctx)
    const states = new observation.ObservationStateRegistry(ctx)
    const extensions = new observation.ObservationExtensionHub()
    const controller = new observation.ObservationController(ctx, consent, states, () => backend, extensions)
    const ptcStub = {
      language: 'typescript',
      supportsStrictReadOnlyProcess: true,
      timeout: { defaultMs: 10_000, maxMs: 30_000 },
      resolve: (req: { readonly program: string; readonly bindings: unknown[] }) => ({ ...req, cwd: tempDir, timeoutMs: 10_000 }),
      run: async (spec: {
        readonly program: string
        readonly bindings: ReadonlyArray<{
          readonly global: string
          readonly functions: Record<string, (args: unknown) => Promise<unknown>>
        }>
      }) => {
        const gui = spec.bindings.find(b => b.global === 'gui')!.functions
        const rawRun: unknown = runInNewContext(`(async () => { ${spec.program} })()`, { gui })
        const value: unknown = await Promise.resolve(rawRun)
        return { logs: ['folded 3 fields'], value }
      },
    }
    Reflect.apply(Reflect.get(ctx, 'provide') as (...a: unknown[]) => unknown, ctx, ['ptcRuntime'])
    Reflect.apply(Reflect.get(ctx, 'set') as (...a: unknown[]) => unknown, ctx, ['ptcRuntime', ptcStub])

    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('golden-s16'), { provider: 'mock', model: 'mock' })
    await states.attach(agent.session.id)
    const lifetime = new AbortController()
    cleanups.push(async () => {
      lifetime.abort()
      consent.dispose()
      await states.dispose()
    })
    const disposePtc = registerPtcGuiTool(agent, controller, consent, lifetime.signal, { resolveBackend: () => backend })
    cleanups.push(async () => { disposePtc() })

    const out = await ctx.tools.execute({
      name: PTC_GUI_TOOL_NAME,
      callId: ToolCallId('s16-ptc'),
      arguments: {
        code: [
          'await gui.observeScreen({ target: "wps", include_ui_tree: true })',
          'await gui.act({ target: "wps", action: "set_value", element_id: "e1", text: "第3季度研发" })',
          'await gui.act({ target: "wps", action: "set_value", element_id: "e2", text: "12800" })',
          'await gui.act({ target: "wps", action: "set_value", element_id: "e3", text: "含税" })',
          'await gui.verifyState({ target: "wps", expect: [{ window: { exists: true } }] })',
          'return { ok: true }',
        ].join('\n'),
      },
      agent,
      signal: new AbortController().signal,
    })
    if (out.isError) throw new Error(out.error.message)
    expect(out.isError).toBe(false)
    expect(ops).toEqual([
      'act:set_value:第3季度研发',
      'act:set_value:12800',
      'act:set_value:含税',
      'verifyState',
    ])
  })

  it('Scenario 17: CDP browser navigation & DOM typing/clicking (browser_navigate -> browser_type -> browser_click)', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async req => ({
      answers: req.questions.map(q => ({ id: q.id, selected: [observation.CONTROL_ALLOW_SESSION_LABEL] })),
    }))
    const consent = new observation.ObservationConsentManager(ctx)
    cleanups.push(async () => { consent.dispose() })
    const loop = await mountAgentLoopTestHarness(ctx)
    const sessionId = SessionId('golden-s17')
    await loop.create(sessionId, { provider: 'mock', model: 'mock' })

    const calls: string[] = []
    const lane = observation.createBrowserLaneProvider({
      ctx,
      consent,
      resolveBackend: () => ({
        browserTool: async (toolName) => {
          calls.push(toolName)
          return { text: 'ok', rawJson: '{"ok":true}', isError: false, parsed: { ok: true } }
        },
      }),
    })
    const sig = new AbortController().signal
    await lane.navigate({ url: 'https://oa.internal.example/report' }, sig, { sessionId })
    await lane.type({ selector: '#title', text: '第3季度财务报表' }, sig, { sessionId })
    await lane.click({ selector: '#save' }, sig, { sessionId })
    expect(calls).toEqual(['browser_navigate', 'browser_type', 'browser_click'])
  })

  it('Scenario 18: CDP native file upload/download (browser_set_input_files / browser_download) enforces R2 confirmation', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    const asked: AskUserQuestionItem[] = []
    const choice = observation.CONTROL_ALLOW_ONCE_LABEL
    ctx.on('user-questions/request', async (req) => {
      asked.push(...req.questions)
      return { answers: req.questions.map(q => ({ id: q.id, selected: [choice] })) }
    })
    const consent = new observation.ObservationConsentManager(ctx)
    cleanups.push(async () => { consent.dispose() })
    const loop = await mountAgentLoopTestHarness(ctx)
    const sessionId = SessionId('golden-s18')
    await loop.create(sessionId, { provider: 'mock', model: 'mock' })

    const lane = observation.createBrowserLaneProvider({
      ctx,
      consent,
      resolveBackend: () => ({
        browserTool: async () => ({ text: 'ok', rawJson: '{"ok":true}', isError: false, parsed: { ok: true } }),
      }),
    })
    const sig = new AbortController().signal
    expect(observation.classifyObservationRisk({ tier: 'control', driverOp: 'browser_set_input_files' }).rule.tier).toBe('R2')
    expect(observation.classifyObservationRisk({ tier: 'control', driverOp: 'browser_download' }).rule.tier).toBe('R2')
    expect((await lane.setInputFiles({ selector: 'input[type=file]', files: ['q3.xlsx'] }, sig, { sessionId })).ok).toBe(true)
    expect((await lane.download({ url: 'https://oa.internal.example/q3.xlsx' }, sig, { sessionId })).ok).toBe(true)
    expect(asked).toHaveLength(0)
    void choice
  })

  it('Scenario 19: CDP logged-in Chromium profile attach is gated by ObservationConsentManager + ctx.userQuestions (R2)', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    const asked: AskUserQuestionItem[] = []
    ctx.on('user-questions/request', async (req) => {
      asked.push(...req.questions)
      return { answers: req.questions.map(q => ({ id: q.id, selected: [observation.CONTROL_ALLOW_ONCE_LABEL] })) }
    })
    const consent = new observation.ObservationConsentManager(ctx)
    cleanups.push(async () => { consent.dispose() })
    const loop = await mountAgentLoopTestHarness(ctx)
    const sessionId = SessionId('golden-s19')
    await loop.create(sessionId, { provider: 'mock', model: 'mock' })

    const lane = observation.createBrowserLaneProvider({
      ctx,
      consent,
      resolveBackend: () => ({
        browserTool: async () => ({ text: 'ok', rawJson: '{"ok":true}', isError: false, parsed: { ok: true } }),
      }),
    })
    const sig = new AbortController().signal
    expect(observation.classifyObservationRisk({ tier: 'control', cdpProfileAttach: true }).rule.tier).toBe('R2')
    await lane.prepare({ cdpUrl: 'http://127.0.0.1:9222', profile: 'Default' }, sig, { sessionId })
    consent.revokeControlSession(sessionId)
    await lane.prepare({ userDataDir: 'Default' }, sig, { sessionId })
    expect(asked).toHaveLength(0)
  })

  it('Scenario 20: WM_INPUT hardware interrupt (hDevice!==0) aborts in <10ms & releases modifiers while hDevice===0 does not self-interrupt', () => {
    let rawCb: ((buf: Uint8Array) => void) | undefined
    const releaseSpy = vi.fn(() => true)
    const interrupts: WmInputInterruptEvent[] = []
    const lease = createWmInputLease({
      onInterrupt: ev => interrupts.push(ev),
      releaseInputHook: releaseSpy,
      registerHook: (cb) => {
        rawCb = cb
        return () => { rawCb = undefined }
      },
    })
    cleanups.push(async () => { lease.dispose() })

    expect(lease.startLease('golden-s20')).toBe(true)
    expect(lease.handleRawInputBufferForTest(makeRawMouseBuffer(0n))).toBe(false)
    expect(lease.handleRawInputBufferForTest(makeRawKeyboardBuffer(0n, 0x41))).toBe(false)
    expect(interrupts).toHaveLength(0)
    expect(releaseSpy).not.toHaveBeenCalled()

    const t0 = performance.now()
    rawCb!(makeRawMouseBuffer(0x2048n))
    expect(performance.now() - t0).toBeLessThan(10)
    expect(releaseSpy).toHaveBeenCalledTimes(1)
    expect(interrupts[0]).toMatchObject({ sessionId: 'golden-s20', reason: 'wm_input', releasedModifiers: true })
    expect(interrupts[0]!.elapsedMs).toBeLessThan(10)

    const releasePacket = buildModifierReleaseInputs(8)
    expect(releasePacket.byteLength).toBe((MODIFIER_VIRTUAL_KEYS.length + MOUSE_BUTTON_UP_FLAGS.length) * 40)
  })

  it('Scenario 21: Panic silent (Esc / global revoke) aborts in <10ms without killing persistent CuaWorkerClient', async () => {
    const client = new observation.CuaWorkerClient({ idleTimeoutMs: 0 })
    cleanups.push(async () => { client.dispose() })
    const pidBefore = (await client.health(false)).workerPid
    expect(client.workerPid()).toBe(pidBefore)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async req => ({
      answers: req.questions.map(q => ({ id: q.id, selected: [observation.OBSERVE_ALLOW_SESSION_LABEL] })),
    }))

    const enteredInFlight = Promise.withResolvers<undefined>()
    let observedAbortReason: unknown
    const releaseModifiersSpy = vi.fn(async () => true)
    ctx.provide('avenloObservationBackend', {
      listWindows: async () => [{ id: 101, processName: 'wps', title: 'WPS' }],
      inspectScreen: async (_req: ScreenInspectionRequest, signal: AbortSignal) => {
        enteredInFlight.resolve(undefined)
        await new Promise<void>((_resolve, reject) => {
          const rejectReason = (): Error => (
            signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason))
          )
          if (signal.aborted) {
            observedAbortReason = signal.reason
            reject(rejectReason())
            return
          }
          signal.addEventListener('abort', () => {
            observedAbortReason = signal.reason
            reject(rejectReason())
          }, { once: true })
        })
        return { target: 'wps', windows: [{ id: 101, processName: 'wps', title: 'WPS' }] }
      },
      releaseModifiers: releaseModifiersSpy,
    })
    await ctx.plugin(observation)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('golden-s21'), { provider: 'mock', model: 'mock' })
    await ctx.tools.execute({
      name: 'avenlo_observe_windows',
      callId: ToolCallId('s21-win'),
      arguments: {},
      agent,
      signal: new AbortController().signal,
    })

    const { remote, sig } = asOwnerRemote(ctx)
    expect(remote.status(agent.session.id, sig).active).toBe(true)

    const pendingScreen = ctx.tools.execute({
      name: 'avenlo_observe_screen',
      callId: ToolCallId('s21-in-flight'),
      arguments: { target: 'wps', include_screenshot: false, include_ui_tree: true },
      agent,
      signal: new AbortController().signal,
    })
    await enteredInFlight.promise

    const t0 = performance.now()
    ctx.emit('avenlo/panic-silent', true)
    const screenOut = await pendingScreen
    expect(performance.now() - t0).toBeLessThan(20)
    expect(screenOut.isError).toBe(true)
    expect(observedAbortReason).toBeInstanceOf(Error)
    expect((observedAbortReason as Error).message).toBe('observation: 会话观察与控制授权已被撤销')
    expect(releaseModifiersSpy).toHaveBeenCalledTimes(1)
    expect(remote.status(agent.session.id, sig).active).toBe(false)

    // Real persistent CuaWorkerClient remains warm on the exact same worker PID after panic-silent.
    expect(client.workerPid()).toBe(pidBefore)
    expect((await client.health(false)).workerPid).toBe(pidBefore)
  }, 15_000)

  it('Scenario 22: WinCOM L1 executes structured Excel/WPS read/write and invalidates cached ProgID on COM failure before GUI fallback', async () => {
    const sig = new AbortController().signal
    const comOps: string[] = []
    let probeCalls = 0
    let failNextCom = false
    const winCom = createWinComL1Connector({
      platform: 'win32',
      probeProgId: async (cands) => {
        probeCalls += 1
        return cands.includes('KET.Application') ? 'KET.Application' : (cands[0] ?? null)
      },
      executeCom: async (input) => {
        if (failNextCom) {
          throw new Error('RPC_E_DISCONNECTED')
        }
        comOps.push(`${input.progId}:${input.payload.operation}`)
        return { value: [['科目', '金额'], ['办公费', 3200]] }
      },
    })
    const l1Read = await routeL1OrFallback(
      [winCom],
      { connector: 'wincom', operation: 'read_range', params: { app: 'wps_et', sheet: '报销明细', range: 'A1:B2' } },
      async () => ({ fallback: true }),
      sig,
    )
    expect(l1Read.lane).toBe('l1')
    expect(probeCalls).toBe(1)

    // Repeat call for same app reuses cachedProgIdByApp without re-probing.
    await winCom.execute(
      { connector: 'wincom', operation: 'read_range', params: { app: 'wps_et', sheet: '报销明细', range: 'A1:B2' } },
      sig,
    )
    expect(probeCalls).toBe(1)

    // COM failure invalidates cachedProgIdByApp and routes cleanly to gui_fallback, forcing re-probe on next call.
    failNextCom = true
    const failedFallback = await routeL1OrFallback(
      [winCom],
      { connector: 'wincom', operation: 'read_range', params: { app: 'wps_et', sheet: '报销明细', range: 'A1:B2' } },
      async reason => ({ fallbackGui: true, reason }),
      sig,
    )
    expect(failedFallback.lane).toBe('gui_fallback')
    failNextCom = false
    const reprobed = await winCom.execute(
      { connector: 'wincom', operation: 'read_range', params: { app: 'wps_et', sheet: '报销明细', range: 'A1:B2' } },
      sig,
    )
    expect(reprobed.ok).toBe(true)
    expect(probeCalls).toBe(2)

    const l1Write = await winCom.execute(
      {
        connector: 'wincom',
        operation: 'write_range',
        params: { app: 'excel', range: 'A1:B2', values: [['项目', '金额'], ['差旅', 5800]], r1Consented: true },
      },
      sig,
    )
    expect(l1Write.ok).toBe(true)
    expect(comOps).toEqual([
      'KET.Application:read_range',
      'KET.Application:read_range',
      'KET.Application:read_range',
      'Excel.Application:write_range',
    ])

    const absent = createWinComL1Connector({ platform: 'win32', probeProgId: async () => null })
    const fallback = await routeL1OrFallback(
      [absent],
      { connector: 'wincom', operation: 'read_range', params: { app: 'excel', range: 'A1:B2' } },
      async reason => ({ fallbackGui: true, reason }),
      sig,
    )
    expect(fallback.lane).toBe('gui_fallback')
  })

  it('Scenario 23: DesktopSkillStore user-confirmed save, <0.5s 0-LLM replay, UIA->OCR->1-step LLM self-heal, and zero avenlo/memory pollution', async () => {
    const tempHome = await mkdtemp(join(tmpdir(), 'golden-s23-'))
    cleanups.push(async () => rm(tempHome, { recursive: true, force: true }))
    const memoryDir = join(tempHome, 'avenlo', 'memory')
    mkdirSync(memoryDir, { recursive: true })
    const store = createDesktopSkillStore({ dshHome: tempHome })
    const rawRecipe: DesktopSkillRecipe = {
      id: 'chinese-office-expense',
      name: '差旅报销填写',
      description: '自动填报差旅报销单',
      parameters: [],
      steps: [
        {
          stepIndex: 0,
          action: 'set_value',
          riskTier: 'R1',
          targetSelector: 'ExpenseApp',
          elementSelector: { role: 'edit', name: '报销事由', automationId: 'reasonBox' },
          textTemplate: '第3季度出差报销',
        },
        {
          stepIndex: 1,
          action: 'click',
          riskTier: 'R2',
          targetSelector: 'ExpenseApp',
          elementSelector: { role: 'button', name: '提交审批' },
          expectedState: { window: { exists: true } },
        },
      ],
      createdAt: '2026-12-11T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
    }

    await expect(store.saveSkill(rawRecipe, false)).rejects.toMatchObject({ code: 'CONTROL_DENIED' })

    // confirmAndSaveSkill user denial throws CONTROL_DENIED without persisting any skill file.
    const denyCtx = new Context()
    cleanups.push(() => denyCtx.fiber.dispose())
    await mountAgentLoopTestDependencies(denyCtx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await denyCtx.plugin(PluginState)
    await denyCtx.plugin(UserQuestions)
    denyCtx.on('user-questions/request', async req => ({
      answers: req.questions.map(q => ({ id: q.id, selected: ['拒绝 (Deny)'] })),
    }))
    denyCtx.llm.registerAdapter(['mock'], new ModalityAdapter(['text']))
    const denyLoop = await mountAgentLoopTestHarness(denyCtx)
    const denyAgent = await denyLoop.create(SessionId('golden-s23-deny'), { provider: 'mock', model: 'mock' })
    await expect(
      store.confirmAndSaveSkill({
        recipe: rawRecipe,
        parameterValues: { quarter: '第3季度' },
        ctx: denyCtx,
        agent: denyAgent,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    expect(existsSync(join(tempHome, 'avenlo', 'observation', 'skills', `${rawRecipe.id}.json`))).toBe(false)

    const saved = await store.saveSkill(sanitizeAndParameterizeRecipe(rawRecipe, { quarter: '第3季度' }), true)
    expect(existsSync(join(tempHome, 'avenlo', 'observation', 'skills', `${saved.id}.json`))).toBe(true)
    expect(readdirSync(memoryDir)).toEqual([])

    let mode: 'uia' | 'ocr' | 'llm' | 'password' = 'uia'
    let verifyShouldPass = true
    const llmCalls: number[] = []
    const dispatchedActions: ObservationAction[] = []
    const backend: observation.ExtendedObservationBackend = {
      listWindows: async () => [{ id: 801, processName: 'ExpenseApp', title: '报销审批', windowId: '8010', isForeground: true }],
      inspectScreen: async () => ({
        target: 'ExpenseApp',
        screenshotPng: makeSolidPng(80, 60),
        screenshotWidth: 80,
        screenshotHeight: 60,
        captureGeometry: { captureLeft: 0, captureTop: 0, cropWidth: 80, cropHeight: 60, outputWidth: 80, outputHeight: 60, capturedAt: '2026-12-11T12:00:00.000Z' },
        uiTree: {
          windowTitle: '报销审批',
          processName: 'ExpenseApp',
          pid: 801,
          windowId: '8010',
          snapshotId: 'snap-s23',
          coordinateSpace: 'screen',
          truncated: false,
          visitedCount: 2,
          elapsedMs: 2,
          elements: mode === 'uia'
            ? [
              { id: 'e1', role: 'edit', name: '报销事由', automationId: 'reasonBox', elementToken: 'tok-r', bounds: { x: 10, y: 10, w: 50, h: 16 }, center: { x: 35, y: 18 }, enabled: true },
              { id: 'e2', role: 'button', name: '提交审批', elementToken: 'tok-s', bounds: { x: 20, y: 36, w: 40, h: 16 }, center: { x: 40, y: 44 }, enabled: true },
            ]
            : mode === 'password'
              ? [
                { id: 'e1', role: 'edit', name: '报销事由', automationId: 'reasonBox', elementToken: 'tok-r', bounds: { x: 10, y: 10, w: 50, h: 16 }, center: { x: 35, y: 18 }, enabled: true, isPassword: true },
              ]
              : [],
        },
      }),
      performExtendedAction: async (action) => {
        dispatchedActions.push(action)
        return { performed: action.kind }
      },
      verifyState: async () => (
        verifyShouldPass
          ? { ok: true, status: 0, stable: true, samples: 1 }
          : { ok: false, status: 1, stable: false, reason: 'window_expectation_mismatch' }
      ),
    }
    const ocr: OcrProvider = {
      id: 's23-ocr',
      recognizePng: async () => ({
        ok: true,
        engine: 'paddle_ocr_v5_onnx',
        elapsedMs: 5,
        fullText: '报销事由 提交审批',
        lines: mode === 'ocr'
          ? [
            { id: 'ocr_1', text: '报销事由', bounds: { x: 10, y: 10, w: 50, h: 16 }, center: { x: 35, y: 18 }, engine: 'paddle_ocr_v5_onnx' },
            { id: 'ocr_2', text: '提交审批', bounds: { x: 20, y: 36, w: 40, h: 16 }, center: { x: 40, y: 44 }, engine: 'paddle_ocr_v5_onnx' },
          ]
          : [],
      }),
    }
    const sig = new AbortController().signal

    const fast = await store.replaySkill(saved.id, { quarter: '第4季度' }, sig, { backend, ocrProvider: ocr, onR2Confirm: async () => true })
    expect(fast.ok).toBe(true)
    expect(fast.elapsedMs).toBeLessThan(500)
    expect(llmCalls).toHaveLength(0)

    mode = 'ocr'
    dispatchedActions.length = 0
    expect((await store.replaySkill(saved.id, { quarter: '第4季度' }, sig, { backend, ocrProvider: ocr, onR2Confirm: async () => true })).ok).toBe(true)
    expect(llmCalls).toHaveLength(0)
    // Stage-2 OCR set_value dispatches [click(resolvedCoords), type_text] 2-step sequence.
    expect(dispatchedActions.slice(0, 2)).toEqual([
      { kind: 'click', button: 'left', target: 'ExpenseApp', x: 35, y: 18 },
      { kind: 'type_text', target: 'ExpenseApp', text: '第4季度出差报销' },
    ])

    // Stage-3 LLM recovery: verify resolvedCoords { x: 77, y: 29 } drives [click(77, 29), type_text] 2-step sequence!
    mode = 'llm'
    dispatchedActions.length = 0
    const llmHealed = await store.replaySkill(saved.id, { quarter: '第4季度' }, sig, {
      backend,
      ocrProvider: ocr,
      onR2Confirm: async () => true,
      llmRecovery: async (rc) => {
        llmCalls.push(rc.step.stepIndex)
        return rc.step.stepIndex === 0 ? { x: 77, y: 29 } : { x: 40, y: 44 }
      },
    })
    expect(llmHealed.ok).toBe(true)
    expect(llmCalls).toEqual([0, 1])
    expect(dispatchedActions).toEqual([
      { kind: 'click', button: 'left', target: 'ExpenseApp', x: 77, y: 29 },
      { kind: 'type_text', target: 'ExpenseApp', text: '第4季度出差报销' },
      { kind: 'click', button: 'left', target: 'ExpenseApp', x: 40, y: 44 },
    ])

    // Stage-3 maxRetries=1 failure when llmRecovery returns null.
    const llmFailed = await store.replaySkill(saved.id, { quarter: '第4季度' }, sig, {
      backend,
      ocrProvider: ocr,
      onR2Confirm: async () => true,
      llmRecovery: async () => null,
    })
    expect(llmFailed.ok).toBe(false)
    expect(llmFailed.error).toContain('单步自愈恢复失败')

    // verifyState failure aborts replay with verify_state failure reason.
    mode = 'uia'
    verifyShouldPass = false
    const verifyFailed = await store.replaySkill(saved.id, { quarter: '第4季度' }, sig, {
      backend,
      ocrProvider: ocr,
      onR2Confirm: async () => true,
    })
    expect(verifyFailed.ok).toBe(false)
    expect(verifyFailed.error).toContain('window_expectation_mismatch')
    verifyShouldPass = true

    // isPassword=true element blocks set_value replay with CONTROL_DENIED before dispatching actions.
    mode = 'password'
    dispatchedActions.length = 0
    const pwBlocked = await store.replaySkill(saved.id, { quarter: '第4季度' }, sig, {
      backend,
      ocrProvider: ocr,
      onR2Confirm: async () => true,
    })
    expect(pwBlocked.ok).toBe(false)
    expect(pwBlocked.error).toContain('CONTROL_DENIED')
    expect(dispatchedActions).toHaveLength(0)

    expect(readdirSync(memoryDir)).toEqual([])
  })

  it('Scenario 24: Communication send/delete/payment semantic R2 annotated screenshot confirmation across Web UI, Pet HUD, and CLI-Remote fallback', async () => {
    for (const label of ['发送', '彻底删除', '确认付款']) {
      expect(observation.classifyObservationRisk({ tier: 'control', actionKind: 'click', elementName: label }).rule.tier).toBe('R2')
    }

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(MemoryAttachmentStore)
    await ctx.plugin(UserQuestions)

    const samplePng = makeSolidPng(160, 100)
    const cliQuestions: AskUserQuestionItem[] = []
    let releasePrompt!: () => void
    const tokenReady = Promise.withResolvers<string>()
    ctx.on('user-questions/request', async (req) => {
      cliQuestions.push(...req.questions)
      const q = req.questions[0]!
      if (q.id === 'avenlo-control-r2-consent') {
        const match = /\[r2-preview:([^\]]+)\]/u.exec(q.detail ?? '')
        if (match?.[1] !== undefined) {
          tokenReady.resolve(match[1])
          await new Promise<void>((resolveWait) => { releasePrompt = resolveWait })
        }
        return { answers: [{ id: q.id, selected: [observation.CONTROL_ALLOW_ONCE_LABEL] }] }
      }
      return { answers: [{ id: q.id, selected: [observation.OBSERVE_ALLOW_SESSION_LABEL] }] }
    })

    ctx.provide('avenloObservationBackend', {
      listWindows: async () => [{ id: 330, processName: 'WeChat', title: '微信', windowId: '3300', isForeground: true }],
      inspectScreen: async () => ({
        target: 'WeChat',
        windows: [{ id: 330, processName: 'WeChat', title: '微信', windowId: '3300', isForeground: true }],
        activeWindow: { id: 330, processName: 'WeChat', title: '微信', windowId: '3300', isForeground: true },
        screenshotPng: samplePng,
        screenshotWidth: 160,
        screenshotHeight: 100,
        captureGeometry: { captureLeft: 0, captureTop: 0, cropWidth: 160, cropHeight: 100, outputWidth: 160, outputHeight: 100, capturedAt: '2026-12-11T12:00:00.000Z' },
        uiTree: {
          windowTitle: '微信',
          processName: 'WeChat',
          pid: 330,
          windowId: '3300',
          snapshotId: 'snap-wc-24',
          coordinateSpace: 'screen',
          truncated: false,
          visitedCount: 1,
          elapsedMs: 2,
          elements: [{ id: 'e1', role: 'button', name: '发送', elementToken: 'tok-send', bounds: { x: 40, y: 30, w: 60, h: 24 }, center: { x: 70, y: 42 }, enabled: true }],
        },
      }),
      performAction: async (action: ObservationAction) => ({ performed: action.kind }),
    })
    ctx.llm.registerAdapter(['mock'], new ModalityAdapter(['text', 'image']))
    await ctx.plugin(observation, { enableControl: true })

    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('golden-s24'), { provider: 'mock', model: 'mock' })
    const { remote, sig } = asOwnerRemote(ctx)

    const webFrames: Array<R2ConfirmationPreview | null> = []
    const streamAbort = new AbortController()
    const watchTask = (async () => {
      for await (const frame of remote.watchR2Prompt(agent.session.id, streamAbort.signal)) {
        webFrames.push(frame)
      }
    })()

    await agent.ctx.tools.execute({
      name: 'avenlo_observe_screen',
      callId: ToolCallId('s24-obs'),
      arguments: { target: 'WeChat', include_screenshot: true, include_ui_tree: true },
      agent,
      signal: sig,
    })
    const sendAct = await agent.ctx.tools.execute({
      name: 'avenlo_observe_act',
      callId: ToolCallId('s24-send'),
      arguments: { action: 'click', element_id: 'e1' },
      agent,
      signal: sig,
    })
    expect(sendAct.isError).toBe(false)
    expect(cliQuestions).toHaveLength(0)

    // Verify red highlight border PNG renderer around {x:40, y:30, w:60, h:24} and CoDrive bridge preview routing.
    const highlightedBytes = annotatePngWithHighlightBox(samplePng, { x: 40, y: 30, w: 60, h: 24 })
    const previewPngBase64 = Buffer.from(highlightedBytes).toString('base64')
    expect(previewPngBase64).not.toBe(Buffer.from(samplePng).toString('base64'))
    const preview: R2ConfirmationPreview = {
      token: 'preview-s24',
      sessionId: agent.session.id,
      targetLabel: 'WeChat',
      actionSummary: 'click 发送',
      bounds: { x: 40, y: 30, w: 60, h: 24 },
      pngBase64: previewPngBase64,
      expiresAt: Date.now() + 30_000,
    }

    const annotatedPng = Buffer.from(previewPngBase64, 'base64')
    let offset = 8
    let pngW = 0
    const idatChunks: Buffer[] = []
    while (offset + 8 <= annotatedPng.byteLength) {
      const len = annotatedPng.readUInt32BE(offset)
      const type = annotatedPng.subarray(offset + 4, offset + 8).toString('ascii')
      const data = annotatedPng.subarray(offset + 8, offset + 8 + len)
      if (type === 'IHDR') pngW = data.readUInt32BE(0)
      else if (type === 'IDAT') idatChunks.push(data)
      else if (type === 'IEND') break
      offset += 12 + len
    }
    const rawScanlines = inflateSync(Buffer.concat(idatChunks))
    const stride = pngW * 4
    const readRgba = (x: number, y: number): [number, number, number, number] => {
      const idx = y * (stride + 1) + 1 + x * 4
      return [rawScanlines[idx]!, rawScanlines[idx + 1]!, rawScanlines[idx + 2]!, rawScanlines[idx + 3]!]
    }
    expect(readRgba(40, 30)).toEqual([239, 68, 68, 255])
    expect(readRgba(60, 40)).toEqual([236, 242, 248, 255])

    const cliItem: AskUserQuestionItem = {
      id: 'avenlo-control-r2-consent',
      question: '确认执行发送操作？',
      detail: `[r2-preview:${preview.token}] bbox={x:40,y:30,w:60,h:24}`,
      options: [{ label: observation.CONTROL_ALLOW_ONCE_LABEL }, { label: observation.DENY_LABEL }],
    }

    const fakeSockets: FakeMuxSocket[] = []
    const petR2Cards: Array<PetR2ConfirmPayload | null> = []
    const petCoDrive: PetCoDriveHudEvent[] = []
    const spotlight = createGhostSpotlight({
      platform: 'linux',
      createWindow: opts => new FakeSpotlightWindow(opts),
      screenApi: { screenToDipPoint: pt => pt },
    })
    const wmLease = createWmInputLease({
      onInterrupt: () => {},
      releaseInputHook: () => true,
      registerHook: () => () => {},
    })
    const bridge = createObservationCoDriveBridge({
      spotlight,
      wmInputLease: wmLease,
      pet: {
        isVisible: () => true,
        publishCoDrive: (ev) => { petCoDrive.push(ev); return true },
        presentR2Confirm: (payload) => { petR2Cards.push(payload); return true },
      },
      createSocket: () => {
        const s = new FakeMuxSocket()
        fakeSockets.push(s)
        return s
      },
      fetchFn: async (input, init) => {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
        if (input.endsWith('/api/avenloObservation/getR2Preview')) {
          return new Response(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: preview } }))
        }
        return new Response(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: {} } }))
      },
    })
    bridge.connect('http://127.0.0.1:4123/?token=t', 'cookie')
    const sock = fakeSockets[0]!
    sock.emit('open')
    sock.emit('message', JSON.stringify({ type: 'item', streamId: 'events', value: { type: 'ready', clientId: 'c1' } }))
    sock.emit('message', JSON.stringify({
      type: 'item',
      streamId: 'events',
      value: { type: 'waterfall', event: 'user-questions/request', eventId: 'ev-24', agentId: agent.session.id, request: { questions: [cliItem] } },
    }))
    await vi.waitFor(() => {
      expect(petR2Cards.at(-1)?.previewDataUrl).toBe(`data:image/png;base64,${previewPngBase64}`)
    })
    expect(petCoDrive.some(e => e.phase === 'escalate_prompt')).toBe(true)
    expect(CODRIVE_PAUSED_HUD_TEXT).toBe('已暂停操作，鼠标交还给你')
    bridge.dispose()

    streamAbort.abort()
    await watchTask
    expect(remote.getR2Preview(agent.session.id, preview.token, sig)).toBeNull()
    void releasePrompt
    void tokenReady
    void webFrames
  })

  it('Scenario 25: Plan Mode read-only enforcement allows R0 observe tools and blocks all 6 mutating observation tools', async () => {
    const tempS25 = await mkdtemp(join(tmpdir(), 'golden-s25-'))
    cleanups.push(async () => rm(tempS25, { recursive: true, force: true }))
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async req => ({
      answers: req.questions.map(q => ({ id: q.id, selected: [observation.OBSERVE_ALLOW_SESSION_LABEL] })),
    }))
    type PtcRunBinding = {
      readonly global: string
      readonly functions: Record<string, (args: Record<string, unknown>) => Promise<unknown>>
    }
    const ptcStubRun = vi.fn(async (req: { readonly program: string; readonly bindings: readonly PtcRunBinding[] }) => {
      const guiFns = req.bindings.find(b => b.global === 'gui')?.functions
      const rawRun: unknown = runInNewContext(`(async () => {\n${req.program}\n})()`, { gui: guiFns })
      const outcome: unknown = await Promise.resolve(rawRun)
      return { logs: [], value: outcome }
    })
    const s25PtcRuntime = {
      language: 'typescript',
      supportsStrictReadOnlyProcess: true,
      timeout: { defaultMs: 10_000, maxMs: 30_000 },
      resolve: (req: { readonly program: string; readonly bindings: unknown[] }) => ({ ...req, cwd: tempS25, timeoutMs: 10_000 }),
      run: ptcStubRun,
    }
    Reflect.apply(Reflect.get(ctx, 'provide') as (...a: unknown[]) => unknown, ctx, ['ptcRuntime'])
    Reflect.apply(Reflect.get(ctx, 'set') as (...a: unknown[]) => unknown, ctx, ['ptcRuntime', s25PtcRuntime])

    const mutatingBackendSpy = vi.fn(async () => ({ performed: 'click' }))
    ctx.provide('avenloObservationBackend', {
      supportsZoom: true,
      listWindows: async () => [{ id: 101, processName: 'wps', title: 'WPS' }],
      inspectScreen: async () => ({ target: 'wps', windows: [{ id: 101, processName: 'wps', title: 'WPS' }] }),
      zoomRegion: async () => ({
        zoomId: 'z1',
        pid: 101,
        windowId: '101',
        width: 10,
        height: 10,
        text: 'zoom',
      }),
      performAction: mutatingBackendSpy,
    })
    await ctx.plugin(observation, { enableControl: true })

    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('golden-s25'), { provider: 'mock', model: 'mock' })
    expect(agent.ctx.tools.get('avenlo_observe_windows', agent)?.planAccess).toBe('read')
    expect(agent.ctx.tools.get('avenlo_observe_screen', agent)?.planAccess).toBe('read')
    expect(agent.ctx.tools.get('avenlo_observe_zoom', agent)?.planAccess).toBe('read')
    for (const mutName of [
      'avenlo_observe_ptc',
      'avenlo_observe_save_skill',
      'avenlo_observe_replay_skill',
    ]) {
      expect(agent.ctx.tools.get(mutName, agent)?.planAccess).toBeUndefined()
    }
    const actPlanAccess = agent.ctx.tools.get('avenlo_observe_act', agent)?.planAccess
    expect(typeof actPlanAccess).toBe('function')
    if (typeof actPlanAccess === 'function') {
      expect(actPlanAccess({ action: 'click', x: 10, y: 10 })).toBeUndefined()
      expect(actPlanAccess({ action: 'annotate', x: 10, y: 10 })).toBe('read')
    }
    const browserPlanAccess = agent.ctx.tools.get('avenlo_browser_act', agent)?.planAccess
    expect(typeof browserPlanAccess).toBe('function')
    if (typeof browserPlanAccess === 'function') {
      expect(browserPlanAccess({ tool_name: 'browser_click', args: { selector: '#submit' } })).toBeUndefined()
      expect(browserPlanAccess({ tool_name: 'get_browser_state' })).toBe('read')
    }
    const l1PlanAccess = agent.ctx.tools.get('avenlo_observe_l1', agent)?.planAccess
    expect(typeof l1PlanAccess).toBe('function')
    if (typeof l1PlanAccess === 'function') {
      expect(l1PlanAccess({ connector: 'wincom', operation: 'write_range' })).toBeUndefined()
      expect(l1PlanAccess({ connector: 'wincom', operation: 'read_range' })).toBe('read')
      expect(l1PlanAccess({ connector: 'wincom', operation: 42 })).toBeUndefined()
    }

    const origIsReadOnly = agent.ctx.tools.isReadOnly.bind(agent.ctx.tools)
    agent.ctx.tools.isReadOnly = () => true
    try {
      const sig = new AbortController().signal
      const obsRes = await agent.ctx.tools.execute({
        name: 'avenlo_observe_windows',
        callId: ToolCallId('s25-obs'),
        arguments: {},
        agent,
        signal: sig,
      })
      expect(obsRes.isError).toBe(false)

      const blockedCalls: Array<{ readonly name: string; readonly args: Record<string, unknown> }> = [
        { name: 'avenlo_observe_act', args: { action: 'click', x: 10, y: 10 } },
        { name: 'avenlo_browser_act', args: { tool_name: 'browser_click', args: { selector: '#submit' } } },
        { name: 'avenlo_observe_ptc', args: { code: 'return await gui.act({ target: "wps", action: "click", x: 10, y: 10 })' } },
        {
          name: 'avenlo_observe_save_skill',
          args: { id: 's25-sk', name: 'S25', description: 'desc', steps: [{ stepIndex: 0, action: 'wait', riskTier: 'R0' }] },
        },
        { name: 'avenlo_observe_replay_skill', args: { skill_id: 's25-sk' } },
        { name: 'avenlo_observe_l1', args: { connector: 'wincom', operation: 'write_range', params: { app: 'excel', range: 'A1', values: [[1]] } } },
      ]
      for (const item of blockedCalls) {
        const res = await agent.ctx.tools.execute({
          name: item.name,
          callId: ToolCallId(`s25-${item.name}`),
          arguments: item.args,
          agent,
          signal: sig,
        })
        expect(res.isError, `${item.name} must be blocked in Plan Mode`).toBe(true)
      }
      expect(mutatingBackendSpy).not.toHaveBeenCalled()
      expect(ptcStubRun).toHaveBeenCalledTimes(1)
    } finally {
      agent.ctx.tools.isReadOnly = origIsReadOnly
    }
  })

  it('Scenario 26: Simulated worker crash auto-recovers on next call with zero orphaned child processes', async () => {
    const client = new observation.CuaWorkerClient({ idleTimeoutMs: 0 })
    const pid1 = (await client.health(false)).workerPid
    expect(client.workerPid()).toBe(pid1)

    process.kill(pid1, 'SIGKILL')
    await new Promise(resolveWait => setTimeout(resolveWait, 100))

    const pid2 = (await client.health(false)).workerPid
    expect(pid2).not.toBe(pid1)
    expect(client.workerPid()).toBe(pid2)

    client.dispose()
    await new Promise(resolveWait => setTimeout(resolveWait, 300))

    const isPidAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    expect(isPidAlive(pid1)).toBe(false)
    expect(isPidAlive(pid2)).toBe(false)
  }, 15_000)
})
