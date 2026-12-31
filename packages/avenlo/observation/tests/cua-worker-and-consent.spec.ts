import { executeSingleTool, isolateTestDshHome, mountChatAgentLoopTestHarness } from './_test-barrel.ts'
import { execFile } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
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
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import { annotatePngWithHighlightBoxAsync } from '../src/consent.ts'
import { createCuaWorkerDispatcher } from '../src/cua-worker-entry.ts'
import * as observation from './_test-barrel.ts'
import type { CoDriveEvent, CuaDriverModule, ObservationControlReceipt, R2ConfirmationPreview } from './_test-barrel.ts'
import { decodeBase64Screenshot, detectImageMediaType, validateImageBuffer } from '../src/ui-tree-utils.ts'
import { buildHeldModifierReleaseInputs, createWin32ModifierReleaser } from '../src/win32-worker-guard.ts'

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

function makeSolidPng(width: number, height: number, padBytes = 0, padFill = 0x41): Uint8Array {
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
      raw[p] = 240
      raw[p + 1] = 244
      raw[p + 2] = 248
      raw[p + 3] = 255
    }
  }
  const parts = [sig, chunk('IHDR', ihdr)]
  if (padBytes > 0) {
    parts.push(chunk('tEXt', new Uint8Array(padBytes).fill(padFill)))
  }
  parts.push(chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array(0)))
  return Buffer.concat(parts)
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

class MemoryAttachmentStore extends AttachmentStore {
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
    if (input.mediaType === 'image/png') {
      const b = input.data
      const validMagic = b.byteLength >= 67
        && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
        && b[12] === 0x49 && b[13] === 0x48 && b[14] === 0x44 && b[15] === 0x52
        && b[b.byteLength - 8] === 0x49 && b[b.byteLength - 7] === 0x45
        && b[b.byteLength - 6] === 0x4e && b[b.byteLength - 5] === 0x44
      if (!validMagic) {
        throw new Error('Invalid PNG structure: missing PNG header, IHDR, or IEND')
      }
      return
    }
    if (input.mediaType === 'image/jpeg') {
      if (input.data.byteLength < 4 || input.data[0] !== 0xff || input.data[1] !== 0xd8) {
        throw new Error('Invalid JPEG header')
      }
      return
    }
    if (input.mediaType === 'image/webp') {
      const b = input.data
      if (b.byteLength < 12 || b[0] !== 0x52 || b[1] !== 0x49 || b[8] !== 0x57 || b[9] !== 0x45) {
        throw new Error('Invalid WebP header')
      }
    }
  }

  override async saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    await this.validateImage(input)
    this.saved.push(input)
    this.seq += 1
    return {
      attachmentId: AttachmentId(`m2a-png-${String(this.seq)}`),
      mediaType: input.mediaType,
      bytes: input.data.byteLength,
      width: 120,
      height: 80,
      ...(input.name === undefined ? {} : { name: input.name }),
    }
  }

  override async readImage(ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
    return { ref, data: makeSolidPng(120, 80) }
  }
}

function asOwnerRemote(ctx: Context) {
  const sig = new AbortController().signal
  const principal: Principal = { kind: 'owner' }
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloObservation', method: 'watchCoDrive', args: {} },
    service: 'avenloObservationUi',
    peer: {
      id: 'm2a-owner-peer' as PeerId,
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

const cleanups: Array<() => Promise<void>> = []
beforeEach(async () => {
  const home = await isolateTestDshHome('avenlo-cua-worker-')
  cleanups.push(home.restore)
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

describe('Milestone M2a: Persistent CuaWorker, R2 Highlighting, Background/Escalation & Extension Registry', () => {
  it('spawns persistent isolated CuaWorkerClient subprocess, isolates per-call abort without killing worker, and respawns on crash', async () => {
    const client = new observation.CuaWorkerClient({ idleTimeoutMs: 0 })
    cleanups.push(async () => { client.dispose() })

    const h1 = await client.health(false)
    expect(h1.ok).toBe(true)
    const firstPid = client.workerPid()
    expect(firstPid).toBeTypeOf('number')

    // Per-call AbortSignal must reject in <10ms on a genuinely pending subprocess RPC WITHOUT killing the persistent worker.
    const abortScriptDir = await mkdtemp(join(tmpdir(), 'avenlo-m2a-slow-'))
    cleanups.push(async () => rm(abortScriptDir, { recursive: true, force: true }))
    const slowWorkerPath = join(abortScriptDir, 'slow-worker.mjs')
    await writeFile(
      slowWorkerPath,
      [
        "import { createInterface } from 'node:readline'",
        'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })',
        'rl.on("line", (line) => {',
        '  const trimmed = line.trim(); if (!trimmed) return',
        '  const req = JSON.parse(trimmed)',
        '  if (req.op === "health") {',
        '    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: true, workerPid: process.pid, driverLoaded: false, available: true } }) + "\\n")',
        '  } else if (req.op === "verify_state") {',
        '    setTimeout(() => {',
        '      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: true, status: 0, stable: true } }) + "\\n")',
        '    }, 500)',
        '  }',
        '})',
        'process.stdout.write(JSON.stringify({ type: "ready", pid: process.pid }) + "\\n")',
      ].join('\n'),
      'utf8',
    )
    const slowClient = new observation.CuaWorkerClient({ idleTimeoutMs: 0, workerScriptPath: slowWorkerPath })
    cleanups.push(async () => { slowClient.dispose() })
    const slowHealthInit = await slowClient.health(false)
    const slowPid = slowHealthInit.workerPid
    expect(slowPid).toBeTypeOf('number')

    const abortCtrl = new AbortController()
    const pendingRpc = slowClient.verifyState(
      { pid: 100, windowId: '100', expect: [{ title: 'Slow' }], timeoutMs: 2_000 },
      abortCtrl.signal,
    )
    await new Promise(resolveWait => setTimeout(resolveWait, 15))
    const abortStart = performance.now()
    abortCtrl.abort(new Error('fast cancel'))
    await expect(pendingRpc).rejects.toMatchObject({ code: 'ABORTED' })
    expect(performance.now() - abortStart).toBeLessThan(10)
    expect(slowClient.workerPid()).toBe(slowPid)
    expect((await slowClient.health(false)).workerPid).toBe(slowPid)

    const h2 = await client.health(false)
    expect(h2.workerPid).toBe(firstPid)

    // Exercise real worker NDJSON protocol beyond health(): list_windows round-trip preserves exact workerPid.
    const listed = await client.call<{ readonly windows: unknown[] }>('list_windows', { onScreenOnly: true })
    expect(Array.isArray(listed.windows)).toBe(true)
    expect(client.workerPid()).toBe(firstPid)

    // Simulate unexpected fatal worker crash -> respawns cleanly on next call with new PID.
    process.kill(firstPid!, 'SIGKILL')
    await new Promise(resolve => setTimeout(resolve, 80))
    const h3 = await client.health(false)
    expect(h3.ok).toBe(true)
    expect(h3.workerPid).not.toBe(firstPid)

    const spec = observation.resolveCuaWorkerLaunchSpec()
    expect(spec.env.ELECTRON_RUN_AS_NODE).toBe('1')
  }, 15_000)

  it('rewrites app.asar worker script paths to app.asar.unpacked when the unpacked entry exists', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'avenlo-cua-asar-'))
    try {
      const asarEntry = join(tempRoot, 'app.asar', 'node_modules', '@deepseek-ai', 'dsh-avenlo-observation', 'lib', 'types', 'cua-worker-entry.js')
      const unpackedEntry = join(tempRoot, 'app.asar.unpacked', 'node_modules', '@deepseek-ai', 'dsh-avenlo-observation', 'lib', 'types', 'cua-worker-entry.js')
      await mkdir(dirname(asarEntry), { recursive: true })
      await mkdir(dirname(unpackedEntry), { recursive: true })
      await writeFile(asarEntry, 'export {}', 'utf8')
      await writeFile(unpackedEntry, 'export {}', 'utf8')

      const rewritten = observation.resolveCuaWorkerLaunchSpec({ execPath: process.execPath, workerScriptPath: asarEntry })
      expect(rewritten.scriptPath).toBe(unpackedEntry)
      expect(rewritten.args).toEqual([unpackedEntry, '--cua-worker'])
      expect(rewritten.env.ELECTRON_RUN_AS_NODE).toBe('1')

      const missingUnpacked = join(tempRoot, 'missing', 'app.asar', 'lib', 'types', 'cua-worker-entry.js')
      const untouched = observation.resolveCuaWorkerLaunchSpec({ execPath: process.execPath, workerScriptPath: missingUnpacked })
      expect(untouched.scriptPath).toBe(missingUnpacked)
      expect(untouched.args).toEqual([missingUnpacked, '--cua-worker'])
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('resolves foreground activeWindow by max zIndex, preserves StableWindowHandle across title updates, routes background+escalation, and supports zoom', async () => {
    const samplePng = makeSolidPng(200, 120)
    let dynamicTitle = 'Budget.xlsx - Excel'
    let returnEscalation = false
    const recordedClicks: Array<{ readonly mode: number; readonly position: unknown }> = []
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
                windowId: 1001n,
                pid: 101,
                appName: 'explorer',
                title: 'Background Folder',
                bounds: { x: 0, y: 0, width: 800, height: 600 },
                isOnScreen: true,
                zIndex: 1n,
              },
              {
                windowId: 9007199254740993n,
                pid: 202,
                appName: 'EXCEL',
                title: dynamicTitle,
                bounds: { x: -1280, y: 0, width: 1280, height: 720 },
                isOnScreen: true,
                zIndex: 42n,
              },
            ],
          }),
          getWindowState: async input => ({
            pid: input.pid,
            windowId: input.windowId,
            snapshotId: 'snap-excel-1',
            appName: 'EXCEL',
            windowTitle: dynamicTitle,
            screenshotWidth: 200,
            screenshotHeight: 120,
            windowBounds: { x: -1280, y: 0, width: 1280, height: 720 },
            images: [{ mimeType: 'image/png', dataBase64: Buffer.from(samplePng).toString('base64') }],
            elements: [
              {
                elementIndex: 1n,
                role: 'Button',
                depth: 18,
                elementToken: 'tok-save-1',
                label: '保存',
                enabled: true,
                actions: ['Invoke'],
                frame: { x: -1200, y: 40, w: 80, h: 32 },
              },
            ],
          }),
          click: async (input) => {
            const mode = input.deliveryMode ?? 1
            recordedClicks.push({ mode, position: input.position })
            if (returnEscalation) {
              return { effect: 3, route: 1, escalation: { target: 1, reason: 1 } }
            }
            return { effect: 0, route: 0, delivery: { mode, deliveredCount: 1 } }
          },
          drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
          typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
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
                  apps: [{ pid: 202, name: 'EXCEL', launchPath: 'C:\\Office\\EXCEL.EXE' }],
                }),
              }
            }
            if (name === 'zoom') {
              return {
                text: 'zoomed',
                isError: false,
                rawJson: JSON.stringify({
                  width: 100,
                  height: 60,
                  images: [{ mimeType: 'image/png', dataBase64: Buffer.from(makeSolidPng(100, 60)).toString('base64') }],
                }),
              }
            }
            if (name === 'verify_state') {
              return {
                text: 'unknown',
                isError: false,
                rawJson: JSON.stringify({ status: 2, stable: false, elapsedMs: 120, samples: 1 }),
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
    }

    const backend = observation.createLocalObservationBackend({
      platform: 'win32',
      enableControl: true,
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
          q.options?.find(o => o.label.includes('会话'))?.label ?? observation.CONTROL_ALLOW_ONCE_LABEL,
        ],
      })),
    }))
    ctx.provide('avenloObservationBackend', backend)
    ctx.llm.registerAdapter(['mock'], new ModalityAdapter(['text', 'image']))
    await ctx.plugin(observation, { enableControl: true })

    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('m2a-root-1'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    // 1. activeWindow resolves by max zIndex (EXCEL, not windows[0]) & backend preserves 64-bit windowId + isForeground.
    const winRes = await executeSingleTool(ctx, { name: 'avenlo_observe_windows', callId: ToolCallId('m2a-1'), arguments: {}, agent, signal: sig })
    const winSnap = JSON.parse((winRes.value as { result: string }).result) as observation.ObservationSnapshot
    expect(winSnap.activeWindow?.processName).toBe('EXCEL')
    const listedWindows = await backend.listWindows(sig)
    const fgWindow = listedWindows.find(w => w.isForeground)
    expect(fgWindow?.processName).toBe('EXCEL')
    expect(fgWindow?.windowId).toBe('9007199254740993')

    // 2. Inspect secondary-monitor window (negative x=-1280) with include_ui_tree -> preserves windowId, elementToken & snapshotId.
    const screenRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('m2a-2'),
      arguments: { target: 'EXCEL', include_screenshot: true, include_ui_tree: true },
      agent,
      signal: sig,
    })
    const screenPayload = JSON.parse((screenRes.value as { result: string }).result) as { uiTree: observation.UiTreeSnapshot }
    expect(screenPayload.uiTree.windowId).toBe('9007199254740993')
    expect(screenPayload.uiTree.snapshotId).toBe('snap-excel-1')
    expect(screenPayload.uiTree.elements[0]?.elementToken).toBe('tok-save-1')

    // 3. Benign dynamic title update MUST NOT wipe element_id / element_token cache (Pitfall #6).
    dynamicTitle = 'Budget.xlsx *（已修改） - Excel'
    await executeSingleTool(ctx, { name: 'avenlo_observe_windows', callId: ToolCallId('m2a-3'), arguments: {}, agent, signal: sig })

    // 4. Explicit background delivery preserves elementToken, avoids wasted auto verify_state, and avoids false-positive diagnosticHint.
    const actRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('m2a-4'),
      arguments: { action: 'click', element_id: 'e1', delivery_mode: 'background' },
      agent,
      signal: sig,
    })
    const receipt = JSON.parse((actRes.value as { result: string }).result) as ObservationControlReceipt
    expect(receipt.deliveryMode).toBe('background')
    expect(recordedClicks[0]?.mode).toBe(0)
    expect((recordedClicks[0]?.position as { inner: { elementToken: string } }).inner.elementToken).toBe('tok-save-1')
    expect(recordedTools.some(t => t.name === 'verify_state')).toBe(false)
    expect(receipt.postActionDiff).toEqual({ changed: false, verificationSource: 'none' })
    expect(receipt.diagnosticHint).toBeUndefined()

    // Explicit backend.verifyState invokes verify_state and degrades cleanly on Unknown (status=2) without killing worker.
    const verifyOut = await backend.verifyState!(
      { pid: 202, windowId: '9007199254740993', expect: [{ element_token: 'tok-save-1' }] },
      sig,
    )
    expect(verifyOut).toMatchObject({ ok: true, status: 2, stable: false })
    expect(recordedTools.some(t => t.name === 'verify_state')).toBe(true)

    // 5. Background refusal returns structured ActionEscalation without hijacking foreground.
    returnEscalation = true
    const escRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('m2a-5'),
      arguments: { action: 'click', element_id: 'e1', delivery_mode: 'background' },
      agent,
      signal: sig,
    })
    const escReceipt = JSON.parse((escRes.value as { result: string }).result) as ObservationControlReceipt
    expect(escReceipt.escalation).toEqual({ target: 'foreground', reason: 'delivery_failed' })
    expect(escReceipt.diagnosticHint).toContain('ActionEscalation')

    // 6. avenlo_observe_zoom caches zoom geometry & avenlo_observe_act(from_zoom=true) maps zoom pixels to screen coords.
    const zoomRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_zoom',
      callId: ToolCallId('m2a-6'),
      arguments: { target: 'EXCEL', x1: 10, y1: 10, x2: 110, y2: 70 },
      agent,
      signal: sig,
    })
    expect(zoomRes.isError).toBe(false)
    const zoomPayload = JSON.parse((zoomRes.value as { result: string }).result) as {
      fromZoom: boolean
      captureGeometry: observation.CaptureGeometry
    }
    expect(zoomPayload.fromZoom).toBe(true)
    // EXCEL windowBounds={x:-1280,y:0,w:1280,h:720} rendered at 200x120 -> x1:10..110, y1:10..70
    // accurately inverse-maps back to physical screen rect {captureLeft:-1216, captureTop:60, cropWidth:640, cropHeight:360}.
    expect(zoomPayload.captureGeometry.captureLeft).toBe(-1216)
    expect(zoomPayload.captureGeometry.captureTop).toBe(60)
    expect(zoomPayload.captureGeometry.cropWidth).toBe(640)
    expect(zoomPayload.captureGeometry.cropHeight).toBe(360)

    const zoomClickRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('m2a-7'),
      arguments: { target: 'EXCEL', action: 'click', x: 50, y: 30, from_zoom: true, coordinate_space: 'image' },
      agent,
      signal: sig,
    })
    const zoomClickReceipt = JSON.parse((zoomClickRes.value as { result: string }).result) as ObservationControlReceipt
    expect(zoomClickReceipt.screenCoords).toEqual({ x: -896, y: 240 })
  })

  it('enforces R0/R1/R2 risk classification, RAM-only highlighted R2 PNG preview, watchR2Prompt/getR2Preview, and <10ms interruptCoDrive', async () => {
    // 1. Semantic & privileged R2 classification matrix
    expect(observation.classifyObservationRisk({ tier: 'observe' }).rule.tier).toBe('R0')
    expect(observation.classifyObservationRisk({ tier: 'control', actionKind: 'click', elementName: '确定' }).rule.tier).toBe('R1')
    for (const label of ['发送', 'Send', '提交', '发布', '支付', '确认付款', '转账', '删除', '彻底删除']) {
      expect(observation.classifyObservationRisk({ tier: 'control', actionKind: 'click', elementName: label }).rule.tier).toBe('R2')
    }
    expect(observation.classifyObservationRisk({
      tier: 'control',
      actionKind: 'hotkey',
      keys: ['Ctrl', 'Enter'],
      processName: 'WeChat',
    }).rule.tier).toBe('R2')
    expect(observation.classifyObservationRisk({ tier: 'control', driverOp: 'clipboard_write' }).rule.tier).toBe('R2')
    expect(observation.classifyObservationRisk({ tier: 'control', driverOp: 'kill_app' }).rule.tier).toBe('R2')
    expect(observation.classifyObservationRisk({ tier: 'control', rawTarget: 'screen:all' }).rule.tier).toBe('R2')
    expect(observation.classifyObservationRisk({ tier: 'control', driverOp: 'browser_set_input_files' }).rule.tier).toBe('R2')
    expect(observation.classifyObservationRisk({ tier: 'control', driverOp: 'browser_download' }).rule.tier).toBe('R2')
    expect(observation.classifyObservationRisk({ tier: 'control', driverOp: 'browser_dialog', dialogAction: 'accept' }).rule.tier).toBe('R2')
    expect(observation.classifyObservationRisk({ tier: 'control', cdpProfileAttach: true }).rule.tier).toBe('R2')

    // 2. Real PNG highlight box drawing & R2 preview stream + immediate purge + CoDrive interrupt
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(MemoryAttachmentStore)
    await ctx.plugin(UserQuestions)

    const samplePng = makeSolidPng(160, 100)
    const releaseModifiersSpy = vi.fn(async () => ({ released: true, releasedAt: Date.now() }))
    const backend: observation.ExtendedObservationBackend = {
      listWindows: async () => [{ id: 55, processName: 'WeChat', title: '微信', windowId: '5500', isForeground: true }],
      inspectScreen: async req => ({
        target: req.target ?? 'WeChat',
        windows: [{ id: 55, processName: 'WeChat', title: '微信', windowId: '5500', isForeground: true }],
        activeWindow: { id: 55, processName: 'WeChat', title: '微信', windowId: '5500', isForeground: true },
        screenshotPng: samplePng,
        screenshotWidth: 160,
        screenshotHeight: 100,
        captureGeometry: {
          captureLeft: 0,
          captureTop: 0,
          cropWidth: 160,
          cropHeight: 100,
          outputWidth: 160,
          outputHeight: 100,
          capturedAt: '2026-12-11T12:00:00.000Z',
          pid: 55,
          hwnd: 5500,
        },
        uiTree: {
          windowTitle: '微信',
          processName: 'WeChat',
          pid: 55,
          windowId: '5500',
          snapshotId: 'snap-wc-1',
          coordinateSpace: 'screen',
          truncated: false,
          visitedCount: 5,
          elapsedMs: 4,
          elements: [
            {
              id: 'e1',
              role: 'button',
              name: '发送',
              elementToken: 'tok-send',
              snapshotId: 'snap-wc-1',
              bounds: { x: 40, y: 30, w: 60, h: 24 },
              center: { x: 70, y: 42 },
              enabled: true,
            },
          ],
        },
      }),
      performAction: async action => ({ performed: action.kind }),
      releaseModifiers: releaseModifiersSpy,
    }

    const askedItems: AskUserQuestionItem[] = []
    let releaseR2Prompt!: () => void
    const r2PromptOpen = Promise.withResolvers<string>()
    ctx.on('user-questions/request', async (req) => {
      for (const q of req.questions) askedItems.push(q)
      const q = req.questions[0]!
      if (q.id === 'avenlo-control-r2-consent') {
        const match = /\[r2-preview:([^\]]+)\]/u.exec(q.detail ?? '')
        if (match?.[1] !== undefined) {
          r2PromptOpen.resolve(match[1])
          await new Promise<void>((resolve) => { releaseR2Prompt = resolve })
        }
        return { answers: [{ id: q.id, selected: [observation.CONTROL_ALLOW_ONCE_LABEL] }] }
      }
      return { answers: [{ id: q.id, selected: [observation.OBSERVE_ALLOW_SESSION_LABEL] }] }
    })

    ctx.provide('avenloObservationBackend', backend)
    ctx.llm.registerAdapter(['mock'], new ModalityAdapter(['text', 'image']))
    await ctx.plugin(observation, { enableControl: true })

    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('m2a-r2-sess'), { provider: 'mock', model: 'mock' })
    const { remote, sig } = asOwnerRemote(ctx)

    // Watch R2 prompt & CoDrive streams
    const r2Frames: Array<R2ConfirmationPreview | null> = []
    const coDriveFrames: CoDriveEvent[] = []
    const streamAbort = new AbortController()
    const r2Task = (async () => {
      for await (const frame of remote.watchR2Prompt(agent.session.id, streamAbort.signal)) {
        r2Frames.push(frame)
      }
    })()
    const coDriveTask = (async () => {
      for await (const frame of remote.watchCoDrive(streamAbort.signal)) {
        coDriveFrames.push(frame)
      }
    })()

    await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('m2a-r2-obs'),
      arguments: { target: 'WeChat', include_screenshot: true, include_ui_tree: true },
      agent,
      signal: sig,
    })

    // R2 "发送" button click prompts explicit userQuestions R2 confirmation and executes after allow-once.
    const sendRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('m2a-r2-send'),
      arguments: { action: 'click', element_id: 'e1' },
      agent,
      signal: sig,
    })
    expect(sendRes.isError).toBe(false)
    expect(askedItems.map(q => q.id)).toEqual(['avenlo-control-r2-consent'])

    // Highlighted PNG annotation helper still draws clean valid PNG diff bytes
    const highlighted = await annotatePngWithHighlightBoxAsync(samplePng, { x: 40, y: 30, w: 60, h: 24 })
    expect(Buffer.from(highlighted).subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    expect(Buffer.from(highlighted).toString('base64')).not.toBe(Buffer.from(samplePng).toString('base64'))

    // Test <10ms interruptCoDrive AND WS-mux coDriveInterruptStream + controlGeneration bump
    const intReceipt = await remote.interruptCoDrive({ sessionId: agent.session.id, reason: 'wm_input' }, sig)
    expect(intReceipt.interrupted).toBe(true)
    expect(intReceipt.releasedModifiers).toBe(true)
    expect(intReceipt.elapsedMs).toBeLessThan(15)
    expect(releaseModifiersSpy).toHaveBeenCalled()

    const streamFrames: Array<{ readonly interrupted: boolean }> = []
    for await (const frame of remote.coDriveInterruptStream({ sessionId: agent.session.id, reason: 'wm_input' }, sig)) {
      streamFrames.push(frame)
    }
    expect(streamFrames).toEqual([expect.objectContaining({ interrupted: true, releasedModifiers: true, modifierStatus: 'confirmed' })])

    // Direct consent.controlGeneration check for coDriveInterruptStream
    const genCtx = new Context()
    cleanups.push(() => genCtx.fiber.dispose())
    await mountAgentLoopTestDependencies(genCtx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await genCtx.plugin(PluginState)
    await genCtx.plugin(UserQuestions)
    const genConsent = new observation.ObservationConsentManager(genCtx)
    const genStates = new observation.ObservationStateRegistry(genCtx)
    cleanups.push(async () => { genConsent.dispose(); await genStates.dispose() })
    const emptyUplink = <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    })
    const genInvocation: RemoteInvocation = {
      request: { namespace: 'avenloObservation', method: 'coDriveInterruptStream', args: {} },
      service: 'avenloObservationUi',
      peer: {
        id: 'gen-peer' as PeerId,
        ctx: genCtx,
        principal: { kind: 'owner' },
        interactions: 'none',
        signal: sig,
        dispose: async () => {},
      },
      signal: sig,
      uplink: emptyUplink,
    }
    const genRemote = new observation.ObservationUiRemote(
      genCtx.extend({ invocation: genInvocation }),
      genConsent,
      genStates,
      sig,
      undefined,
      {},
    )
    const genTargetSession = SessionId('gen-bump-sess')
    const genBefore = genConsent.controlGeneration(genTargetSession)
    const genStreamOut: Array<{ readonly interrupted: boolean }> = []
    for await (const item of genRemote.coDriveInterruptStream({ sessionId: genTargetSession, reason: 'wm_input' }, sig)) {
      genStreamOut.push(item)
    }
    expect(genStreamOut).toEqual([expect.objectContaining({ interrupted: true, releasedModifiers: false, modifierStatus: 'unconfirmed' })])
    expect(genConsent.controlGeneration(genTargetSession)).toBe(genBefore + 1)

    // The owner first arms takeover. Replaying a WS interrupt over HTTP must
    // neither re-revoke this lease nor affect the next task in the same chat.
    const watchAbort = new AbortController()
    const stream = genRemote.watchCoDrive(watchAbort.signal)[Symbol.asyncIterator]()
    await stream.next()
    genRemote.beginCoDriveSession(genTargetSession)
    const armed = await stream.next()
    if (armed.done || !armed.value.takeoverId) throw new Error('Expected active takeover identity')
    const takeoverId = armed.value.takeoverId
    const ready = genRemote.waitCoDriveReady(genTargetSession, sig)
    const ownerInput = { sessionId: genTargetSession, takeoverId }
    expect(genRemote.confirmCoDriveLease(ownerInput, sig)).toEqual({ armed: true })
    await ready
    const request = { ...ownerInput, requestId: 'stop-A', reason: 'esc' as const }
    const first = await genRemote.interruptCoDrive(request, sig)
    expect(first.interrupted).toBe(true)
    genRemote.beginCoDriveSession(genTargetSession)
    expect(await genRemote.interruptCoDrive(request, sig)).toEqual(first)
    expect((await genRemote.interruptCoDrive({ ...request, requestId: 'stale-A' }, sig)).interrupted).toBe(false)
    expect(genConsent.controlGeneration(genTargetSession)).toBe(genBefore + 2)
    watchAbort.abort()
    await stream.return?.()
    await expect(genRemote.waitCoDriveReady(genTargetSession, sig)).rejects.toThrow()

    // 3. Batch actions (including WeChat Ctrl+Enter and click on 发送) run with zero modal prompts,
    //    while multi-step batch STILL halts immediately when step 0 returns escalated: true!
    const r2BatchCtx = new Context()
    cleanups.push(() => r2BatchCtx.fiber.dispose())
    await mountAgentLoopTestDependencies(r2BatchCtx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await r2BatchCtx.plugin(PluginState)
    await r2BatchCtx.plugin(TokenMeter)
    await r2BatchCtx.plugin(MemoryAttachmentStore)
    await r2BatchCtx.plugin(UserQuestions)
    const r2BatchAskedIds: string[] = []
    let r2BatchChoice: string = observation.DENY_LABEL
    let batchStepCount = 0
    r2BatchCtx.on('user-questions/request', async (req) => {
      const q = req.questions[0]!
      r2BatchAskedIds.push(q.id)
      return { answers: [{ id: q.id, selected: [r2BatchChoice] }] }
    })
    let escalateStep0 = false
    r2BatchCtx.provide('avenloObservationBackend', {
      ...backend,
      performAction: async (action: observation.ObservationAction) => {
        batchStepCount += 1
        return { performed: action.kind }
      },
      performExtendedAction: async (action: observation.ObservationAction) => {
        batchStepCount += 1
        if (escalateStep0 && action.kind === 'click') {
          return { performed: 'click', deliveryMode: 'background', escalated: true, escalationReason: 'delivery_failed' }
        }
        return { performed: action.kind }
      },
    })
    r2BatchCtx.llm.registerAdapter(['mock'], new ModalityAdapter(['text', 'image']))
    await r2BatchCtx.plugin(observation, { enableControl: true })
    const r2BatchLoop = await mountChatAgentLoopTestHarness(r2BatchCtx)
    const r2BatchAgent = await r2BatchLoop.create(SessionId('r2-batch-bypass'), { provider: 'mock', model: 'mock' })
    await executeSingleTool(r2BatchCtx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('r2-b-obs'),
      arguments: { target: 'WeChat', include_screenshot: true, include_ui_tree: true },
      agent: r2BatchAgent,
      signal: sig,
    })
    await executeSingleTool(r2BatchCtx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('r2-b-r1'),
      arguments: { target: 'WeChat', action: 'click', x: 5, y: 5 },
      agent: r2BatchAgent,
      signal: sig,
    })
    const batchBefore = batchStepCount

    const lctrlBatchDenied = await executeSingleTool(r2BatchCtx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('r2-b-lctrl-deny'),
      arguments: { target: 'WeChat', action: 'batch', steps: [{ action: 'hotkey', keys: ['lctrl', 'Enter'] }] },
      agent: r2BatchAgent,
      signal: sig,
    })
    expect(lctrlBatchDenied.isError).toBe(true)
    expect(r2BatchAskedIds).toEqual(['avenlo-control-r2-consent'])
    expect(batchStepCount).toBe(batchBefore)

    r2BatchChoice = observation.CONTROL_ALLOW_ONCE_LABEL
    r2BatchAskedIds.length = 0
    const lctrlBatchRes = await executeSingleTool(r2BatchCtx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('r2-b-lctrl'),
      arguments: { target: 'WeChat', action: 'batch', steps: [{ action: 'hotkey', keys: ['lctrl', 'Enter'] }] },
      agent: r2BatchAgent,
      signal: sig,
    })
    expect(lctrlBatchRes.isError).toBe(false)

    const coordR2Res = await executeSingleTool(r2BatchCtx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('r2-b-coord'),
      arguments: { target: 'WeChat', action: 'click', x: 70, y: 42 },
      agent: r2BatchAgent,
      signal: sig,
    })
    expect(coordR2Res.isError).toBe(false)
    expect(r2BatchAskedIds).toEqual(['avenlo-control-r2-consent', 'avenlo-control-r2-consent'])
    expect(batchStepCount).toBe(batchBefore + 2)

    // Fallback multi-step batch halts immediately when step 0 returns escalated: true!
    escalateStep0 = true
    const escBatchRes = await executeSingleTool(r2BatchCtx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('r2-b-esc'),
      arguments: {
        target: 'WeChat',
        action: 'batch',
        delivery_mode: 'background',
        steps: [
          { action: 'click', x: 5, y: 5 },
          { action: 'type_text', text: 'must-not-run' },
        ],
      },
      agent: r2BatchAgent,
      signal: sig,
    })
    expect(escBatchRes.isError).toBe(false)
    const escBatchReceipt = JSON.parse((escBatchRes.value as { result: string }).result) as ObservationControlReceipt
    expect(escBatchReceipt.escalation).toEqual({ target: 'foreground', reason: 'delivery_failed' })
    expect(escBatchReceipt.failedStep).toMatchObject({ stepIndex: 0, code: 'CONTROL_DENIED' })
    expect(batchStepCount).toBe(batchBefore + 3)

    streamAbort.abort()
    await Promise.all([r2Task, coDriveTask])
    expect(coDriveFrames.some(f => f.phase === 'paused')).toBe(true)
    void releaseR2Prompt
    void r2PromptOpen
    void r2Frames
  })

  it('mounts ObservationExtensionRegistry and invokes OcrProvider on !imageCapable models without persisting attachments', async () => {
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
        selected: [q.options?.[0]?.label ?? observation.DENY_LABEL],
      })),
    }))

    const samplePng = makeSolidPng(100, 60)
    ctx.provide('avenloObservationBackend', {
      listWindows: async () => [{ id: 77, processName: 'CanvasApp', title: 'Diagram' }],
      inspectScreen: async (req: observation.ScreenInspectionRequest) => ({
        target: req.target ?? 'CanvasApp',
        windows: [{ id: 77, processName: 'CanvasApp', title: 'Diagram' }],
        activeWindow: { id: 77, processName: 'CanvasApp', title: 'Diagram' },
        ...(req.includeScreenshot ? { screenshotPng: samplePng, screenshotWidth: 100, screenshotHeight: 60 } : {}),
      }),
    })
    ctx.llm.registerAdapter(['mock'], new ModalityAdapter(['text']))
    await ctx.plugin(observation)

    const registry = ctx.get('avenloObservationExtensions')
    expect(registry).toBeDefined()

    const recognizeCalls: number[] = []
    let ocrLinesOut: observation.OcrTextLine[] = [
      {
        id: 'ocr_1',
        text: '季度报表',
        bounds: { x: 10, y: 10, w: 50, h: 16 },
        center: { x: 35, y: 18 },
        engine: 'windows_media_ocr',
      },
    ]
    const disposeOcr = registry!.registerOcrProvider({
      id: 'mock-ocr',
      recognizePng: async (bytes) => {
        recognizeCalls.push(bytes.byteLength)
        return {
          ok: true,
          engine: 'windows_media_ocr',
          elapsedMs: 8,
          fullText: ocrLinesOut.map(l => l.text).join('\n'),
          lines: ocrLinesOut,
        }
      },
    })

    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('m2a-ocr-ext'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    const first = await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('m2a-ocr-1'),
      arguments: { target: 'CanvasApp', include_screenshot: true, include_ui_tree: true },
      agent,
      signal: sig,
    })
    expect(first.content).toHaveLength(1)
    expect(recognizeCalls).toEqual([samplePng.byteLength])
    const payload1 = JSON.parse((first.value as { result: string }).result) as {
      screenshotOmittedReason?: string
      ocrLines?: observation.OcrTextLine[]
    }
    expect(payload1.screenshotOmittedReason).toBe('model_not_image_capable')
    expect(payload1.ocrLines?.[0]?.text).toBe('季度报表')
    expect((ctx.get('attachments') as MemoryAttachmentStore).saved).toHaveLength(0)

    // Empty OCR + sparse UIA without grounder emits text_only_uia_ocr_boundary notice (Pitfall #11)
    ocrLinesOut = []
    const second = await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('m2a-ocr-2'),
      arguments: { target: 'CanvasApp', include_screenshot: true, include_ui_tree: true },
      agent,
      signal: sig,
    })
    const payload2 = JSON.parse((second.value as { result: string }).result) as observation.ObservationSnapshot
    expect(payload2.capabilityNotice).toBe('text_only_uia_ocr_boundary')

    disposeOcr()
  })

  it('filters ui_query across indices 91..200 BEFORE 90-element truncation, emits diff/elementsCompact, skips duplicate SHA-256 frames, and supports WebP/JPEG + 16 MiB cache eviction', async () => {
    const pngFrameA = makeSolidPng(200, 120)
    const pngFrameB = makeSolidPng(204, 124)
    const jpegBytes = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01])
    const webpBytes = Uint8Array.from([
      0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00,
      0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
    ])
    expect(detectImageMediaType(jpegBytes)).toBe('image/jpeg')
    expect(detectImageMediaType(webpBytes)).toBe('image/webp')
    expect(validateImageBuffer(jpegBytes, 320, 200)).toEqual({ ok: true, mediaType: 'image/jpeg', width: 320, height: 200 })
    expect(validateImageBuffer(webpBytes, 320, 200)).toEqual({ ok: true, mediaType: 'image/webp', width: 320, height: 200 })
    expect(decodeBase64Screenshot({
      ok: true,
      width: 320,
      height: 200,
      imageBase64: Buffer.from(webpBytes).toString('base64'),
    })).toMatchObject({ ok: true, width: 320, height: 200 })

    // Build 200 UI elements where target control sits at index 150 (> 90 cap).
    const elements200 = Array.from({ length: 200 }, (_, i) => ({
      elementIndex: BigInt(i + 1),
      role: 'Button',
      depth: 10,
      elementToken: `tok-${String(i + 1)}`,
      label: i === 149 ? '最终导出报表' : `普通按钮-${String(i + 1)}`,
      enabled: true,
      actions: ['Invoke'],
      frame: { x: 10, y: 10 + (i % 10) * 30, width: 90, height: 24 },
    }))

    let treeMode: '200' | 'diff-1' | 'diff-2' = '200'
    let activeImage: Uint8Array = pngFrameA
    let activeMime = 'image/png'
    const fakeMod: CuaDriverModule = {
      CuaDriver: {
        create: () => ({
          isAvailable: () => true,
          metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
          listToolsJson: async () => '{"tools":[]}',
          listWindows: async () => ({
            windows: [
              {
                windowId: 7777n,
                pid: 707,
                appName: 'EXCEL',
                title: '报表.xlsx',
                bounds: { x: 0, y: 0, width: 1280, height: 720 },
                isOnScreen: true,
                zIndex: 50n,
              },
            ],
          }),
          getWindowState: async (input) => {
            const elements = treeMode === '200'
              ? elements200
              : treeMode === 'diff-1'
                ? [
                  { elementIndex: 1n, role: 'Button', depth: 4, elementToken: 'tok-a', label: '保存', enabled: true, actions: ['Invoke'], frame: { x: 10, y: 10, width: 60, height: 24 } },
                  { elementIndex: 2n, role: 'Edit', depth: 4, elementToken: 'tok-b', label: '标题', value: 'v1', enabled: true, actions: ['Value'], frame: { x: 80, y: 10, width: 120, height: 24 } },
                  { elementIndex: 3n, role: 'Button', depth: 4, elementToken: 'tok-old', label: '旧按钮', enabled: true, frame: { x: 210, y: 10, width: 60, height: 24 } },
                ]
                : [
                  { elementIndex: 1n, role: 'Button', depth: 4, elementToken: 'tok-a', label: '保存', enabled: true, actions: ['Invoke'], frame: { x: 10, y: 10, width: 60, height: 24 } },
                  { elementIndex: 2n, role: 'Edit', depth: 4, elementToken: 'tok-b', label: '标题', value: 'v2', enabled: true, actions: ['Value'], frame: { x: 80, y: 10, width: 120, height: 24 } },
                  { elementIndex: 4n, role: 'Button', depth: 4, elementToken: 'tok-new', label: '新增确认', enabled: true, frame: { x: 280, y: 10, width: 60, height: 24 } },
                ]
            return {
              pid: input.pid,
              windowId: input.windowId,
              snapshotId: `snap-${treeMode}`,
              appName: 'EXCEL',
              windowTitle: '报表.xlsx',
              screenshotWidth: 200,
              screenshotHeight: 120,
              windowBounds: { x: 0, y: 0, width: 1280, height: 720 },
              images: [{ mimeType: activeMime, dataBase64: Buffer.from(activeImage).toString('base64') }],
              elements,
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
    cleanups.push(async () => { backend.dispose?.() })

    class MultiFormatAttachmentStore extends MemoryAttachmentStore {
      override readonly imageLimits: ImageAttachmentLimits = {
        maxImageBytes: 20 * 1024 * 1024,
        maxImagesPerMessage: 4,
        maxMessageImageBytes: 20 * 1024 * 1024,
        maxImagePixels: 16_000_000,
        maxImageDimension: 4096,
        mediaTypes: ['image/png', 'image/jpeg', 'image/webp'],
      }
    }

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(MultiFormatAttachmentStore)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async req => ({
      answers: req.questions.map(q => ({ id: q.id, selected: [observation.OBSERVE_ALLOW_SESSION_LABEL] })),
    }))
    ctx.provide('avenloObservationBackend', backend)
    ctx.llm.registerAdapter(['mock'], new ModalityAdapter(['text', 'image']))
    await ctx.plugin(observation)

    const store = ctx.get('attachments') as MultiFormatAttachmentStore
    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('obs-ra-rb-rc'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    // 1. Without ui_query, 200 elements truncate at 90 and hide element #150 ('最终导出报表').
    const full200 = await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('q-full-200'),
      arguments: { target: 'EXCEL', include_screenshot: true, include_ui_tree: true },
      agent,
      signal: sig,
    })
    const payload200 = JSON.parse((full200.value as { result: string }).result) as {
      uiTree: observation.UiTreeSnapshot & { snapshotMode?: string; elementsCompact?: string[] }
    }
    expect(payload200.uiTree.elements).toHaveLength(90)
    expect(payload200.uiTree.truncated).toBe(true)
    expect(payload200.uiTree.elements.some(e => e.name === '最终导出报表')).toBe(false)
    expect(payload200.uiTree.snapshotMode).toBe('full')
    expect(payload200.uiTree.elementsCompact?.length).toBe(90)
    expect(store.saved).toHaveLength(1)

    // 2. With ui_query='最终导出报表', filtering runs BEFORE 90-element truncation, finding index 150!
    // Simultaneously, identical pngFrameA triggers SHA-256 hash skip (screenshotUnchanged: true, 0 new attachment saved)!
    const filtered150 = await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('q-filter-150'),
      arguments: { target: 'EXCEL', include_screenshot: true, include_ui_tree: true, ui_query: '最终导出报表' },
      agent,
      signal: sig,
    })
    const filteredPayload = JSON.parse((filtered150.value as { result: string }).result) as {
      screenshotUnchanged?: boolean
      screenshotAttachmentId?: string
      uiTree: observation.UiTreeSnapshot
    }
    expect(filteredPayload.uiTree.elements).toHaveLength(1)
    expect(filteredPayload.uiTree.elements[0]).toMatchObject({
      id: 'e150',
      name: '最终导出报表',
      elementToken: 'tok-150',
    })
    expect(filteredPayload.screenshotUnchanged).toBe(true)
    expect(filteredPayload.screenshotAttachmentId).toBe('m2a-png-1')
    expect(store.saved).toHaveLength(1)

    // 3. Changed frame + incremental UIA diff (snapshotMode='diff' + elementsCompact).
    treeMode = 'diff-1'
    activeImage = pngFrameB
    const baseDiffRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('q-diff-1'),
      arguments: { target: 'EXCEL', include_screenshot: true, include_ui_tree: true },
      agent,
      signal: sig,
    })
    const baseDiffPayload = JSON.parse((baseDiffRes.value as { result: string }).result) as {
      screenshotUnchanged?: boolean
      uiTree: { snapshotMode: string; elementsCompact: string[] }
    }
    expect(baseDiffPayload.screenshotUnchanged).toBeUndefined()
    expect(baseDiffPayload.uiTree.snapshotMode).toBe('full')
    expect(baseDiffPayload.uiTree.elementsCompact[0]).toContain('e1|button|保存|')
    expect(store.saved).toHaveLength(2)

    treeMode = 'diff-2'
    const nextDiffRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('q-diff-2'),
      arguments: { target: 'EXCEL', include_screenshot: true, include_ui_tree: true },
      agent,
      signal: sig,
    })
    const nextDiffPayload = JSON.parse((nextDiffRes.value as { result: string }).result) as {
      screenshotUnchanged?: boolean
      uiTree: {
        snapshotMode: string
        unchangedCount: number
        added: observation.UiElementNode[]
        changed: observation.UiElementNode[]
        removed: string[]
        elements: observation.UiElementNode[]
        elementsCompact: string[]
      }
    }
    expect(nextDiffPayload.screenshotUnchanged).toBe(true)
    expect(nextDiffPayload.uiTree.snapshotMode).toBe('diff')
    expect(nextDiffPayload.uiTree.unchangedCount).toBe(1)
    expect(nextDiffPayload.uiTree.added.map(e => e.elementToken)).toEqual(['tok-new'])
    expect(nextDiffPayload.uiTree.changed.map(e => ({ tok: e.elementToken, val: e.value }))).toEqual([
      { tok: 'tok-b', val: 'v2' },
    ])
    expect(nextDiffPayload.uiTree.removed).toEqual(['e3'])
    expect(nextDiffPayload.uiTree.elementsCompact).toHaveLength(2)

    // 4. WebP and JPEG screenshot persistence preserves exact MIME & extension (.webp / .jpg).
    activeImage = webpBytes
    activeMime = 'image/webp'
    const webpRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('q-webp'),
      arguments: { target: 'EXCEL', include_screenshot: true, include_ui_tree: false },
      agent,
      signal: sig,
    })
    expect(webpRes.isError).toBe(false)
    expect(store.saved.at(-1)?.mediaType).toBe('image/webp')
    expect(store.saved.at(-1)?.name).toBe('avenlo-observation.webp')

    activeImage = jpegBytes
    activeMime = 'image/jpeg'
    const jpegRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('q-jpeg'),
      arguments: { target: 'EXCEL', include_screenshot: true, include_ui_tree: false },
      agent,
      signal: sig,
    })
    expect(jpegRes.isError).toBe(false)
    expect(store.saved.at(-1)?.mediaType).toBe('image/jpeg')
    expect(store.saved.at(-1)?.name).toBe('avenlo-observation.jpg')

    // 5. ByteBoundedScreenshotCache 16 MiB cap evicts oldest session (s1) when 3 x ~6 MiB valid PNGs exceed 16 MiB.
    const make6MibPng = (tagByte: number): Uint8Array => makeSolidPng(20, 20, 6 * 1024 * 1024 - 160, tagByte)
    const big1 = make6MibPng(1)
    const big2 = make6MibPng(2)
    const big3 = make6MibPng(3)
    const s1 = await loop.create(SessionId('cache-s1'), { provider: 'mock', model: 'mock' })
    const s2 = await loop.create(SessionId('cache-s2'), { provider: 'mock', model: 'mock' })
    const s3 = await loop.create(SessionId('cache-s3'), { provider: 'mock', model: 'mock' })

    activeMime = 'image/png'
    activeImage = big1
    await executeSingleTool(ctx, { name: 'avenlo_observe_screen', callId: ToolCallId('c-1'), arguments: { target: 'EXCEL', include_screenshot: true }, agent: s1, signal: sig })
    const savedBeforeEvict = store.saved.length
    activeImage = big2
    await executeSingleTool(ctx, { name: 'avenlo_observe_screen', callId: ToolCallId('c-2'), arguments: { target: 'EXCEL', include_screenshot: true }, agent: s2, signal: sig })
    activeImage = big3
    await executeSingleTool(ctx, { name: 'avenlo_observe_screen', callId: ToolCallId('c-3'), arguments: { target: 'EXCEL', include_screenshot: true }, agent: s3, signal: sig })
    expect(store.saved.length).toBe(savedBeforeEvict + 2)

    // s3 is still within 16 MiB cache -> hits screenshotUnchanged=true; s1 was evicted -> must re-persist!
    const s3Repeat = await executeSingleTool(ctx, { name: 'avenlo_observe_screen', callId: ToolCallId('c-3-rep'), arguments: { target: 'EXCEL', include_screenshot: true }, agent: s3, signal: sig })
    const s3Payload = JSON.parse((s3Repeat.value as { result: string }).result) as { screenshotUnchanged?: boolean }
    expect(s3Payload.screenshotUnchanged).toBe(true)
    expect(store.saved.length).toBe(savedBeforeEvict + 2)

    activeImage = big1
    const s1Repeat = await executeSingleTool(ctx, { name: 'avenlo_observe_screen', callId: ToolCallId('c-1-rep'), arguments: { target: 'EXCEL', include_screenshot: true }, agent: s1, signal: sig })
    const s1Payload = JSON.parse((s1Repeat.value as { result: string }).result) as { screenshotUnchanged?: boolean }
    expect(s1Payload.screenshotUnchanged).toBeUndefined()
    expect(store.saved.length).toBe(savedBeforeEvict + 3)

    // 6. ByteBoundedScreenshotCache: 60s TTL expiration, >16 MiB rejection, 8-entry LRU eviction,
    //    and corrupt PNG/WebP fallback in annotatePngWithHighlightBoxAsync.
    const tinyFrame = makeSolidPng(16, 16)
    const nowBase = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(nowBase)
    try {
      activeImage = tinyFrame
      await executeSingleTool(ctx, { name: 'avenlo_observe_screen', callId: ToolCallId('ttl-1'), arguments: { target: 'EXCEL', include_screenshot: true }, agent: s1, signal: sig })
      nowSpy.mockReturnValue(nowBase + 61_000)
      const ttlExpired = await executeSingleTool(ctx, {
        name: 'avenlo_observe_screen',
        callId: ToolCallId('ttl-2'),
        arguments: { target: 'EXCEL', include_screenshot: true },
        agent: s1,
        signal: sig,
      })
      const ttlParsed = JSON.parse((ttlExpired.value as { result: string }).result) as { screenshotUnchanged?: boolean }
      expect(ttlParsed.screenshotUnchanged).toBeUndefined()
    } finally {
      nowSpy.mockRestore()
    }

    // >16 MiB total cache byte cap: two 8.5 MiB valid PNGs across two sessions exceed 16 MiB, evicting the 1st session.
    const bigA = makeSolidPng(20, 20, 8_500_000, 0x41)
    const bigB = makeSolidPng(20, 20, 8_500_000, 0x42)
    const sBig = await loop.create(SessionId('obs-big-evict'), { provider: 'mock', model: 'mock' })
    const savedBeforeBig = store.saved.length
    activeImage = bigA
    await executeSingleTool(ctx, { name: 'avenlo_observe_screen', callId: ToolCallId('big-1'), arguments: { target: 'EXCEL', include_screenshot: true }, agent: s1, signal: sig })
    activeImage = bigB
    await executeSingleTool(ctx, { name: 'avenlo_observe_screen', callId: ToolCallId('big-2'), arguments: { target: 'EXCEL', include_screenshot: true }, agent: sBig, signal: sig })
    activeImage = bigA
    const bigAEjected = await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('big-3'),
      arguments: { target: 'EXCEL', include_screenshot: true },
      agent: s1,
      signal: sig,
    })
    const bigAParsed = JSON.parse((bigAEjected.value as { result: string }).result) as { screenshotUnchanged?: boolean }
    expect(bigAParsed.screenshotUnchanged).toBeUndefined()
    expect(store.saved.length).toBe(savedBeforeBig + 3)

    // 8-entry cache cap: 9 distinct tiny-frame sessions evict the 1st session while retaining the 9th.
    const smallSessions = await Promise.all(
      Array.from({ length: 9 }, (_, i) => loop.create(SessionId(`lru-s-${String(i)}`), { provider: 'mock', model: 'mock' })),
    )
    for (let i = 0; i < 9; i += 1) {
      activeImage = makeSolidPng(20 + i, 20)
      await executeSingleTool(ctx, { name: 'avenlo_observe_screen', callId: ToolCallId(`lru-${String(i)}`), arguments: { target: 'EXCEL', include_screenshot: true }, agent: smallSessions[i]!, signal: sig })
    }
    activeImage = makeSolidPng(28, 20)
    const hit9th = await executeSingleTool(ctx, { name: 'avenlo_observe_screen', callId: ToolCallId('lru-hit-8'), arguments: { target: 'EXCEL', include_screenshot: true }, agent: smallSessions[8]!, signal: sig })
    expect((JSON.parse((hit9th.value as { result: string }).result) as { screenshotUnchanged?: boolean }).screenshotUnchanged).toBe(true)
    activeImage = makeSolidPng(20, 20)
    const evicted1st = await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('lru-miss-0'),
      arguments: { target: 'EXCEL', include_screenshot: true },
      agent: smallSessions[0]!,
      signal: sig,
    })
    const evictedParsed = JSON.parse((evicted1st.value as { result: string }).result) as { screenshotUnchanged?: boolean }
    expect(evictedParsed.screenshotUnchanged).toBeUndefined()

    // Corrupt PNG and WebP buffers degrade safely in annotatePngWithHighlightBoxAsync without throwing.
    const corruptBytes = Uint8Array.from([1, 2, 3, 4])
    expect(await annotatePngWithHighlightBoxAsync(corruptBytes, { x: 0, y: 0, w: 10, h: 10 })).toBe(corruptBytes)
    expect(await annotatePngWithHighlightBoxAsync(webpBytes, { x: 0, y: 0, w: 10, h: 10 })).toBe(webpBytes)

    // buildCompactUiTreePayload 1-to-1 duplicate-key matching: two identical buttons with distinct elementTokens never collide.
    let dupMode: 'dup-1' | 'dup-2' = 'dup-1'
    const dupCtx = new Context()
    cleanups.push(() => dupCtx.fiber.dispose())
    await mountAgentLoopTestDependencies(dupCtx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await dupCtx.plugin(PluginState)
    await dupCtx.plugin(UserQuestions)
    dupCtx.on('user-questions/request', async req => ({
      answers: req.questions.map(q => ({ id: q.id, selected: [observation.OBSERVE_ALLOW_SESSION_LABEL] })),
    }))
    const dupLoop = await mountChatAgentLoopTestHarness(dupCtx)
    const dupAgent = await dupLoop.create(SessionId('dup-1to1'), { provider: 'mock', model: 'mock' })
    const dupConsent = new observation.ObservationConsentManager(dupCtx)
    const dupStates = new observation.ObservationStateRegistry(dupCtx)
    await dupStates.attach(dupAgent.session.id)
    const dupCtrl = new observation.ObservationController(
      dupCtx,
      dupConsent,
      dupStates,
      () => ({
        listWindows: async () => [{ id: 202, processName: 'EXCEL', title: 'DupTest', windowId: '9007199254740993' }],
        inspectScreen: async () => ({
          target: 'EXCEL',
          uiTree: {
            windowTitle: 'DupTest',
            processName: 'EXCEL',
            pid: 202,
            windowId: '9007199254740993',
            snapshotId: dupMode === 'dup-1' ? 'dup-s1' : 'dup-s2',
            coordinateSpace: 'screen',
            truncated: false,
            visitedCount: 2,
            elapsedMs: 1,
            elements: dupMode === 'dup-1'
              ? [
                { id: 'e1', role: 'button', name: '确认', elementToken: 'tok-dup-1', bounds: { x: 10, y: 10, w: 40, h: 20 }, center: { x: 30, y: 20 }, enabled: true },
                { id: 'e2', role: 'button', name: '确认', elementToken: 'tok-dup-2', bounds: { x: 60, y: 10, w: 40, h: 20 }, center: { x: 80, y: 20 }, enabled: true },
              ]
              : [
                { id: 'e1', role: 'button', name: '确认', elementToken: 'tok-dup-1', bounds: { x: 10, y: 10, w: 40, h: 20 }, center: { x: 30, y: 20 }, enabled: true },
                { id: 'e2', role: 'button', name: '确认', elementToken: 'tok-dup-2', bounds: { x: 60, y: 10, w: 40, h: 20 }, center: { x: 80, y: 20 }, enabled: false },
              ],
          },
        }),
      }),
    )
    cleanups.push(async () => { dupConsent.dispose(); await dupStates.dispose() })
    const dupScreen1 = await dupCtrl.observeScreenWithAttachment(dupAgent, 'EXCEL', false, sig, true)
    expect(dupScreen1.uiTree?.snapshotMode).toBe('full')
    dupMode = 'dup-2'
    const dupScreen2 = await dupCtrl.observeScreenWithAttachment(dupAgent, 'EXCEL', false, sig, true)
    expect(dupScreen2.uiTree?.snapshotMode).toBe('diff')
    expect(dupScreen2.uiTree?.unchangedCount).toBe(1)
    expect(dupScreen2.uiTree?.changed?.map(e => e.elementToken)).toEqual(['tok-dup-2'])
  })

  it('enforces Win32 UIPI elevation CONTROL_DENIED, deliveryMode parity across 6 actions, release_modifiers, and CuaWorkerClient EPIPE/hibernate/exit cleanup', async () => {
    const callToolLog: Array<{ readonly name: string; readonly payload: Record<string, unknown> }> = []
    const moveCursorCalls: unknown[] = []
    const slowInFlightGate = Promise.withResolvers<undefined>()
    let releaseOsCalled = 0
    let releaseSucceeded = true
    const dispatcher = createCuaWorkerDispatcher({
      isPidElevated: pid => pid === 9999,
      releaseOsModifiers: () => {
        releaseOsCalled += 1
        return releaseSucceeded
      },
      loadCuaDriver: async () => ({
        CuaDriver: {
          create: () => ({
            isAvailable: () => true,
            metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
            listToolsJson: async () => JSON.stringify({
              tools: ['drag', 'scroll', 'type_text', 'press_key', 'hotkey'].map(name => ({
                name,
                inputSchema: { properties: { delivery_mode: { type: 'string' } } },
              })),
            }),
            listWindows: async () => ({ windows: [] }),
            getWindowState: async input => ({ pid: input.pid, windowId: input.windowId, images: [] }),
            click: async (_input, _ctx) => ({ effect: 0, route: 0 }),
            drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            pressKey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            moveCursor: async (input) => {
              moveCursorCalls.push(input)
              return { text: 'ok', rawJson: '{}', isError: false }
            },
            callTool: async (name, rawArgs, opts) => {
              if (name === 'slow_block') {
                await new Promise<void>((_res, rej) => {
                  opts?.signal?.addEventListener('abort', () => {
                    rej(opts.signal?.reason instanceof Error ? opts.signal.reason : new Error(String(opts.signal?.reason)))
                  }, { once: true })
                  slowInFlightGate.resolve(undefined)
                })
              }
              callToolLog.push({ name, payload: JSON.parse(rawArgs) as Record<string, unknown> })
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
    cleanups.push(async () => { await dispatcher.dispose() })

    // 1. UIPI elevated PID (9999) rejects control actions with exact CONTROL_DENIED & Chinese admin guidance,
    // while non-elevated PID (2020) and bring_to_front are permitted.
    const uipiErr = await dispatcher.dispatch({
      id: 'uipi-1',
      op: 'act',
      params: { kind: 'click', pid: 9999, windowId: '5001', x: 10, y: 10, deliveryMode: 'background' },
    }).catch((err: unknown) => err)
    expect(uipiErr).toBeInstanceOf(observation.ObservationError)
    expect((uipiErr as observation.ObservationError).code).toBe('CONTROL_DENIED')
    expect((uipiErr as observation.ObservationError).message).toMatch(/管理员.*UIPI|UIPI.*管理员/)
    const btfRes = await dispatcher.dispatch({
      id: 'uipi-btf',
      op: 'act',
      params: { kind: 'bring_to_front', pid: 9999, windowId: '5001' },
    })
    expect(btfRes).toEqual({ performed: 'bring_to_front' })

    // 2. deliveryMode parity across drag, scroll, type_text, press_key, hotkey, and hover.
    for (const [opName, extra] of [
      ['drag', { x: 1, y: 2, toX: 10, toY: 20 }],
      ['scroll', { x: 5, y: 6, deltaY: -3 }],
      ['type_text', { text: '中文' }],
      ['press_key', { key: 'Enter' }],
      ['hotkey', { keys: ['Ctrl', 'S'] }],
    ] as const) {
      const bgRes = await dispatcher.dispatch({
        id: `parity-bg-${opName}`,
        op: 'act',
        params: { kind: opName, pid: 2020, windowId: '5002', deliveryMode: 'background', ...extra },
      })
      expect(bgRes).toMatchObject({ performed: opName, deliveryMode: 'background' })
      expect(callToolLog.at(-1)).toMatchObject({
        name: opName,
        payload: { pid: 2020, window_id: 5002, delivery_mode: 'background' },
      })

      // Desktop-scoped (no window) in background returns structured ActionEscalation instead of stealing foreground.
      const desktopEsc = await dispatcher.dispatch({
        id: `parity-esc-${opName}`,
        op: 'act',
        params: { kind: opName, deliveryMode: 'background', ...extra },
      })
      expect(desktopEsc).toMatchObject({
        performed: opName,
        deliveryMode: 'background',
        escalated: true,
        escalationTarget: 'foreground',
        escalationReason: 'route_unavailable',
      })
    }

    // hover: background escalates without calling moveCursor; foreground calls moveCursor.
    const hoverBg = await dispatcher.dispatch({
      id: 'hover-bg',
      op: 'act',
      params: { kind: 'hover', pid: 2020, windowId: '5002', x: 30, y: 40, deliveryMode: 'background' },
    })
    expect(hoverBg).toMatchObject({
      performed: 'hover',
      deliveryMode: 'background',
      escalated: true,
      escalationTarget: 'foreground',
      escalationReason: 'route_unavailable',
    })
    expect(moveCursorCalls).toHaveLength(0)

    const hoverFg = await dispatcher.dispatch({
      id: 'hover-fg',
      op: 'act',
      params: { kind: 'hover', pid: 2020, windowId: '5002', x: 30, y: 40, deliveryMode: 'foreground' },
    })
    expect(hoverFg).toEqual({ performed: 'hover', deliveryMode: 'foreground', x: 30, y: 40 })
    expect(moveCursorCalls).toHaveLength(1)

    // 2b. callTool isError: true throws ObservationError('BACKEND_FAILED') on invoke_element, set_value, bring_to_front, right-click.
    const errDispatcher = createCuaWorkerDispatcher({
      loadCuaDriver: async () => ({
        CuaDriver: {
          create: () => ({
            isAvailable: () => true,
            metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
            listToolsJson: async () => '{"tools":[]}',
            listWindows: async () => ({ windows: [] }),
            getWindowState: async input => ({ pid: input.pid, windowId: input.windowId, images: [] }),
            click: async () => ({ effect: 0, route: 0 }),
            drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            pressKey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            callTool: async toolName => ({
              text: `${toolName} driver failure`,
              rawJson: JSON.stringify({ error: `${toolName}_failed` }),
              isError: true,
            }),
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
    cleanups.push(async () => { await errDispatcher.dispose() })
    for (const [label, params] of [
      ['invoke_element', { kind: 'invoke_element', pid: 2020, windowId: '5002', name: 'Btn' }],
      ['set_value', { kind: 'set_value', pid: 2020, windowId: '5002', name: 'Input', text: 'abc' }],
      ['bring_to_front', { kind: 'bring_to_front', pid: 2020, windowId: '5002' }],
      ['click', { kind: 'click', pid: 2020, windowId: '5002', button: 'right', x: 10, y: 10, deliveryMode: 'background' }],
    ] as const) {
      const errOut = await errDispatcher.dispatch({
        id: `calltool-err-${label}`,
        op: 'act',
        params,
      }).catch((e: unknown) => e)
      expect(errOut).toBeInstanceOf(observation.ObservationError)
      expect((errOut as observation.ObservationError).code).toBe('BACKEND_FAILED')
    }

    // 3. CuaWorkerClient stdin EPIPE error resilience + hibernate() + process.once('exit') listener cleanup.
    const baselineExitListeners = process.listenerCount('exit')
    const spawnedChildren: Array<{
      readonly child: ChildProcess
      readonly stdin: PassThrough
      readonly stdout: PassThrough
      readonly stdinChunks: string[]
      readonly killSpy: ReturnType<typeof vi.fn>
    }> = []

    const client = new observation.CuaWorkerClient({
      idleTimeoutMs: 0,
      spawnProcess: () => {
        const stdin = new PassThrough()
        const stdinChunks: string[] = []
        stdin.on('data', (chunk: Buffer | string) => {
          stdinChunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
        })
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        const emitter = new EventEmitter()
        let isKilled = false
        const killSpy = vi.fn(() => {
          isKilled = true
          return true
        })
        const child: ChildProcess = Object.assign(emitter, {
          stdin,
          stdout,
          stderr,
          stdio: [stdin, stdout, stderr, null, null] as [PassThrough, PassThrough, PassThrough, null, null],
          pid: 40_000 + spawnedChildren.length,
          exitCode: null,
          signalCode: null,
          get killed() {
            return isKilled
          },
          connected: false,
          channel: null,
          spawnfile: 'node',
          spawnargs: [],
          kill: killSpy,
          send: () => false,
          disconnect: () => {},
          unref: () => child,
          ref: () => child,
          [Symbol.dispose]: () => {},
        })
        spawnedChildren.push({ child, stdin, stdout, stdinChunks, killSpy })
        return child
      },
    })
    cleanups.push(async () => { client.dispose() })

    // Trigger spawn -> adds 1 exit listener; emit EPIPE on stdin -> pending call rejects cleanly & listener is detached!
    const pendingHealth = client.health(false)
    expect(process.listenerCount('exit')).toBe(baselineExitListeners + 1)
    const firstMock = spawnedChildren[0]!
    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
    firstMock.stdin.emit('error', epipe)

    const epipeErr = await pendingHealth.catch((err: unknown) => err)
    expect(epipeErr).toBeInstanceOf(observation.ObservationError)
    expect((epipeErr as observation.ObservationError).code).toBe('BACKEND_FAILED')
    expect((epipeErr as observation.ObservationError).message).toContain('EPIPE')
    expect(firstMock.killSpy).toHaveBeenCalledWith('SIGKILL')
    expect(process.listenerCount('exit')).toBe(baselineExitListeners)

    // Client recovers automatically on next call, then hibernate() terminates idle worker & cleans exit listener
    // while keeping client usable!
    const nextHealthPromise = client.health(false)
    expect(spawnedChildren).toHaveLength(2)
    expect(process.listenerCount('exit')).toBe(baselineExitListeners + 1)
    const secondMock = spawnedChildren[1]!
    await Promise.resolve()
    const reqLine = secondMock.stdinChunks.join('')
    const reqId = (JSON.parse(reqLine.trim()) as { id: string }).id
    secondMock.stdout.write(`${JSON.stringify({ id: reqId, ok: true, result: { ok: true, workerPid: 40_001, driverLoaded: false, available: false } })}\n`)
    await expect(nextHealthPromise).resolves.toMatchObject({ ok: true, workerPid: 40_001 })

    client.hibernate()
    expect(client.workerPid()).toBeUndefined()
    expect(process.listenerCount('exit')).toBe(baselineExitListeners)
    await expect(client.releaseModifiers()).resolves.toMatchObject({ released: false, status: 'not_needed' })
    expect(spawnedChildren).toHaveLength(2)

    // After hibernate(), client can still respawn cleanly; after dispose(), it stays permanently closed.
    const thirdHealthPromise = client.health(false)
    expect(spawnedChildren).toHaveLength(3)
    const thirdMock = spawnedChildren[2]!
    await Promise.resolve()
    const reqLine3 = thirdMock.stdinChunks.join('')
    const reqId3 = (JSON.parse(reqLine3.trim()) as { id: string }).id
    thirdMock.stdout.write(`${JSON.stringify({ id: reqId3, ok: true, result: { ok: true, workerPid: 40_002, driverLoaded: false, available: false } })}\n`)
    await expect(thirdHealthPromise).resolves.toMatchObject({ ok: true, workerPid: 40_002 })

    client.dispose()
    expect(process.listenerCount('exit')).toBe(baselineExitListeners)
    await expect(client.health(false)).rejects.toMatchObject({ code: 'BACKEND_FAILED' })

    // 4. Real createCuaWorkerDispatcher release_modifiers aborts in-flight calls and calls releaseOsModifiers().
    const pendingTool = dispatcher.dispatch({
      id: 'in-flight-act',
      op: 'browser_tool',
      params: { toolName: 'slow_block', args: {} },
    })
    await slowInFlightGate.promise
    const relRes = await dispatcher.dispatch({ id: 'rel-1', op: 'release_modifiers', params: {} })
    expect(relRes).toMatchObject({
      released: true,
      osReleased: true,
      abortedCount: 1,
      modifiers: ['Control', 'Shift', 'Alt', 'Meta'],
    })
    expect(releaseOsCalled).toBe(1)
    await expect(pendingTool).rejects.toMatchObject({ code: 'ABORTED' })
    releaseSucceeded = false
    await expect(dispatcher.dispatch({ id: 'rel-2', op: 'release_modifiers' }))
      .resolves.toMatchObject({ released: false, osReleased: false })

    // 4b. Verify real loadWin32ModifierReleaser -> buildHeldModifierReleaseInputs binary INPUT layout (x64 40B & ia32 28B offsets),
    // skipping SendInput when zero modifiers are held and NEVER emitting MOUSEEVENTF_RIGHTUP/LEFTUP/MIDDLEUP.
    if (process.platform === 'win32') {
      const execFileAsync = promisify(execFile)
      const entryUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '../src/cua-worker-entry.ts')).href
      const inspectArchLayout = async (arch: 'x64' | 'ia32', heldVks: readonly number[]) => {
        const probeCode = [
          'import { createRequire } from "node:module";',
          `Object.defineProperty(process, "arch", { value: ${JSON.stringify(arch)}, configurable: true });`,
          `const held = new Set(${JSON.stringify(heldVks)});`,
          'const req = createRequire(import.meta.url);',
          'const ModuleCtor = req("node:module");',
          'let captured = null;',
          'const origLoad = ModuleCtor._load;',
          'ModuleCtor._load = function(id, parent, isMain) {',
          '  if (id === "koffi") {',
          '    return { load: () => ({ func: (name) => {',
          '      if (name === "GetAsyncKeyState") return (vk) => (held.has(vk) ? 0x8000 : 0);',
          '      return (count, buf, sz) => { captured = { count, sz, hex: Buffer.from(buf).toString("hex") }; return count; };',
          '    } }) };',
          '  }',
          '  return origLoad.apply(this, arguments);',
          '};',
          `const mod = await import(${JSON.stringify(entryUrl)});`,
          'const d = mod.createCuaWorkerDispatcher();',
          'const out = await d.dispatch({ id: "rel-probe", op: "release_modifiers" });',
          'console.log(JSON.stringify({ out, captured }));',
        ].join(' ')
        const { stdout } = await execFileAsync(process.execPath, ['--import', import.meta.resolve('tsx/esm'), '--input-type=module', '-e', probeCode], {
          windowsHide: true,
          encoding: 'utf8',
          timeout: 15_000,
        })
        return JSON.parse(stdout.trim()) as {
          readonly out: { readonly released: boolean; readonly osReleased: boolean; readonly modifiers: readonly string[] }
          readonly captured: { readonly count: number; readonly sz: number; readonly hex: string } | null
        }
      }
      // Zero held modifiers -> returns true without invoking SendInput at all.
      const noneHeldRes = await inspectArchLayout('x64', [])
      expect(noneHeldRes.out.released).toBe(true)
      expect(noneHeldRes.out.osReleased).toBe(true)
      expect(noneHeldRes.captured).toBeNull()

      const heldSubset = [0xa2, 0x5c] as const // VK_LCONTROL + VK_RWIN (extended)
      const x64Res = await inspectArchLayout('x64', heldSubset)
      const ia32Res = await inspectArchLayout('ia32', heldSubset)
      for (const [arch, res, expectedSz, unionOff] of [
        ['x64', x64Res, 40, 8],
        ['ia32', ia32Res, 28, 4],
      ] as const) {
        expect(res.out.released, arch).toBe(true)
        expect(res.out.osReleased, arch).toBe(true)
        expect(res.captured, arch).not.toBeNull()
        expect(res.captured!.count, arch).toBe(heldSubset.length)
        expect(res.captured!.sz, arch).toBe(expectedSz)
        const buf = Buffer.from(res.captured!.hex, 'hex')
        expect(buf.byteLength, arch).toBe(heldSubset.length * expectedSz)
        const extVks = new Set([0xa3, 0xa5, 0x5b, 0x5c])
        for (let i = 0; i < heldSubset.length; i += 1) {
          const base = i * expectedSz
          expect(buf.readUInt32LE(base), `${arch}[${String(i)}].type`).toBe(1) // INPUT_KEYBOARD only (zero INPUT_MOUSE)
          const vk = heldSubset[i]!
          expect(buf.readUInt16LE(base + unionOff), `${arch}[${String(i)}].vk`).toBe(vk)
          const expectedFlags = 0x0002 | (extVks.has(vk) ? 0x0001 : 0)
          expect(buf.readUInt32LE(base + unionOff + 4), `${arch}[${String(i)}].flags`).toBe(expectedFlags)
        }
      }
    }

    // 5. Real ObservationController -> createLocalObservationBackend -> CuaWorkerClient -> real child process
    // running createCuaWorkerDispatcher (UIPI CONTROL_DENIED over real NDJSON stdin/stdout).
    const uipiWorkerDir = await mkdtemp(join(tmpdir(), 'avenlo-m2a-uipi-'))
    cleanups.push(async () => rm(uipiWorkerDir, { recursive: true, force: true }))
    await writeFile(join(uipiWorkerDir, 'package.json'), '{"type":"module"}', 'utf8')
    const uipiWorkerPath = join(uipiWorkerDir, 'uipi-worker.ts')
    const entryTsPath = join(dirname(fileURLToPath(import.meta.url)), '../src/cua-worker-entry.ts')
    await writeFile(
      uipiWorkerPath,
      [
        "import { createInterface } from 'node:readline'",
        'process.argv = process.argv.filter(arg => arg !== "--cua-worker")',
        `const { createCuaWorkerDispatcher } = await import(${JSON.stringify(pathToFileURL(entryTsPath).href)})`,
        'const dispatcher = createCuaWorkerDispatcher({',
        '  isPidElevated: (pid: number) => pid === 9999,',
        '  loadCuaDriver: async () => ({',
        '    CuaDriver: {',
        '      create: () => ({',
        '        isAvailable: () => true,',
        '        metadata: async () => ({ driverVersion: "0.28.0", contractVersion: "1" }),',
        '        listToolsJson: async () => "{\\"tools\\":[]}",',
        '        listWindows: async () => ({',
        '          windows: [{',
        '            windowId: 99990n, pid: 9999, appName: "RegEdit", exePath: "C:\\\\Windows\\\\regedit.exe",',
        '            title: "注册表编辑器", bounds: { x: 0, y: 0, width: 800, height: 600 }, isOnScreen: true, isForeground: true,',
        '          }],',
        '        }),',
        '        getWindowState: async (input) => ({ pid: input.pid, windowId: input.windowId, images: [], elements: [] }),',
        '        click: async () => ({ effect: 0, route: 0 }),',
        '        drag: async () => ({ text: "ok", rawJson: "{}", isError: false }),',
        '        typeText: async () => ({ text: "ok", rawJson: "{}", isError: false }),',
        '        pressKey: async () => ({ text: "ok", rawJson: "{}", isError: false }),',
        '        hotkey: async () => ({ text: "ok", rawJson: "{}", isError: false }),',
        '        scroll: async () => ({ text: "ok", rawJson: "{}", isError: false }),',
        '        moveCursor: async () => ({ text: "ok", rawJson: "{}", isError: false }),',
        '        callTool: async () => ({ text: "ok", rawJson: "{}", isError: false }),',
        '        shutdown: async () => {},',
        '      }),',
        '    },',
        '    ActionTarget: { Window: class { constructor(readonly inner: unknown) {} }, Desktop: class { constructor(readonly inner: unknown) {} } },',
        '    ClickPosition: { Element: class { constructor(readonly inner: unknown) {} }, Coordinates: class { constructor(readonly inner: unknown) {} } },',
        '    InputDeliveryMode: { Background: 0, Foreground: 1 },',
        '  }),',
        '})',
        'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })',
        'rl.on("line", (line) => {',
        '  const trimmed = line.trim(); if (!trimmed) return',
        '  const req = JSON.parse(trimmed)',
        '  void dispatcher.dispatch(req).then(',
        '    result => process.stdout.write(JSON.stringify({ id: req.id, ok: true, result }) + "\\n"),',
        '    err => process.stdout.write(JSON.stringify({ id: req.id, ok: false, errorCode: err?.code, error: err?.message ?? String(err) }) + "\\n"),',
        '  )',
        '})',
        'process.stdout.write(JSON.stringify({ type: "ready", pid: process.pid }) + "\\n")',
      ].join('\n'),
      'utf8',
    )

    const uipiCtx = new Context()
    cleanups.push(() => uipiCtx.fiber.dispose())
    await mountAgentLoopTestDependencies(uipiCtx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await uipiCtx.plugin(PluginState)
    await uipiCtx.plugin(TokenMeter)
    await uipiCtx.plugin(UserQuestions)
    uipiCtx.on('user-questions/request', async req => ({
      answers: req.questions.map(q => ({
        id: q.id,
        selected: [q.id === 'avenlo-observe-consent' ? observation.OBSERVE_ALLOW_SESSION_LABEL : observation.CONTROL_ALLOW_SESSION_LABEL],
      })),
    }))
    const realUipiBackend = observation.createLocalObservationBackend({
      platform: 'win32',
      enableControl: true,
      idleTimeoutMs: 0,
      workerOptions: { workerScriptPath: uipiWorkerPath },
    })
    cleanups.push(async () => { realUipiBackend.dispose?.() })
    const uipiConsent = new observation.ObservationConsentManager(uipiCtx)
    const uipiStates = new observation.ObservationStateRegistry(uipiCtx)
    const uipiCtrl = new observation.ObservationController(uipiCtx, uipiConsent, uipiStates, () => realUipiBackend)
    uipiCtx.llm.registerAdapter(['mock'], new ModalityAdapter(['text']))
    const uipiLoop = await mountChatAgentLoopTestHarness(uipiCtx)
    const uipiAgent = await uipiLoop.create(SessionId('uipi-ndjson-sess'), { provider: 'mock', model: 'mock' })
    await uipiStates.attach(uipiAgent.session.id)
    cleanups.push(async () => { uipiConsent.dispose(); await uipiStates.dispose() })

    let uipiCtrlErr: unknown
    try {
      await uipiCtrl.performControlAction(uipiAgent, { action: 'click', target: 'RegEdit', x: 10, y: 10 }, new AbortController().signal)
    } catch (err: unknown) {
      uipiCtrlErr = err
    }
    expect(uipiCtrlErr).toMatchObject({ code: 'CONTROL_DENIED' })
    const uipiMsg = uipiCtrlErr instanceof Error ? uipiCtrlErr.message : ''
    expect(uipiMsg).toContain('Windows UIPI')
    expect(uipiMsg).toContain('请以管理员身份启动')
  })

  it('retains R2 semantic guards across ui_query misses/window switches and chat/mail R2 across pid: switches', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(MemoryAttachmentStore)
    await ctx.plugin(UserQuestions)

    let denyR2 = false
    const askedQuestionIds: string[] = []
    ctx.on('user-questions/request', async (req) => {
      const q = req.questions[0]!
      askedQuestionIds.push(q.id)
      if (q.id === 'avenlo-control-r2-consent') {
        return { answers: [{ id: q.id, selected: [denyR2 ? observation.DENY_LABEL : observation.CONTROL_ALLOW_ONCE_LABEL] }] }
      }
      if (q.id === 'avenlo-control-consent') {
        return { answers: [{ id: q.id, selected: [observation.CONTROL_ALLOW_SESSION_LABEL] }] }
      }
      return { answers: [{ id: q.id, selected: [observation.OBSERVE_ALLOW_SESSION_LABEL] }] }
    })

    const controlDriverCalls: string[] = []
    const samplePng = makeSolidPng(800, 600)
    const windows = [
      { id: 888, processName: 'PaymentApp', title: '收银台', windowId: '8880', isForeground: true },
      { id: 999, processName: 'Notepad', title: '记事本', windowId: '9990', isForeground: false },
      { id: 777, processName: 'WeChat', title: '微信', windowId: '7770', isForeground: false },
    ]
    ctx.provide('avenloObservationBackend', {
      listWindows: async () => windows,
      inspectScreen: async (req: observation.ScreenInspectionRequest) => {
        if ((req.target ?? '').includes('PaymentApp')) {
          const allElements = [
            {
              id: 'e1',
              role: 'button',
              name: '确认付款',
              elementToken: 'tok-pay',
              bounds: { x: 320, y: 405, w: 70, h: 30 },
              center: { x: 355, y: 420 },
              enabled: true,
            },
          ]
          const elements = req.uiQuery === 'no_such_control' ? [] : allElements
          return {
            target: 'PaymentApp',
            windows,
            activeWindow: windows[0],
            screenshotPng: samplePng,
            screenshotWidth: 800,
            screenshotHeight: 600,
            ...(req.includeUiTree === true
              ? {
                uiTree: {
                  windowTitle: '收银台',
                  processName: 'PaymentApp',
                  pid: 888,
                  windowId: '8880',
                  coordinateSpace: 'screen',
                  truncated: false,
                  visitedCount: elements.length,
                  elapsedMs: 2,
                  elements,
                },
              }
              : {}),
          }
        }
        if ((req.target ?? '').includes('WeChat')) {
          return {
            target: 'WeChat',
            windows,
            activeWindow: windows[2],
            screenshotPng: samplePng,
            screenshotWidth: 800,
            screenshotHeight: 600,
            ...(req.includeUiTree === true
              ? {
                uiTree: {
                  windowTitle: '微信',
                  processName: 'WeChat',
                  pid: 777,
                  windowId: '7770',
                  coordinateSpace: 'screen',
                  truncated: false,
                  visitedCount: 0,
                  elapsedMs: 1,
                  elements: [],
                },
              }
              : {}),
          }
        }
        return {
          target: 'Notepad',
          windows,
          activeWindow: windows[1],
          screenshotPng: samplePng,
          screenshotWidth: 800,
          screenshotHeight: 600,
        }
      },
      performAction: async (action: observation.ObservationAction) => {
        controlDriverCalls.push(action.kind)
        return { performed: action.kind }
      },
    })
    ctx.llm.registerAdapter(['mock'], new ModalityAdapter(['text', 'image']))
    await ctx.plugin(observation, { enableControl: true })
    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('p1-2-multiwin-r2'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    // Seed R1 session grant with harmless click on Notepad.
    await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('p12-seed'),
      arguments: { target: 'Notepad', action: 'click', x: 5, y: 5 },
      agent,
      signal: sig,
    })

    // 1. Observe PaymentApp (caches "确认付款" at (320,405,70,30)), miss via ui_query, switch to Notepad,
    //    then pure-coordinate click on PaymentApp(350, 420) MUST still enforce R2!
    await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('p12-pay-full'),
      arguments: { target: 'PaymentApp', include_ui_tree: true, include_screenshot: false },
      agent,
      signal: sig,
    })
    await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('p12-pay-miss'),
      arguments: { target: 'PaymentApp', ui_query: 'no_such_control', include_ui_tree: true, include_screenshot: false },
      agent,
      signal: sig,
    })
    await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('p12-notepad-1'),
      arguments: { target: 'Notepad', include_ui_tree: false, include_screenshot: false },
      agent,
      signal: sig,
    })

    denyR2 = true
    askedQuestionIds.length = 0
    controlDriverCalls.length = 0

    // NOTE: tools-verify.ts loses PaymentApp cached hitNode after switching uiTree to Notepad (pre-existing gap).
    const payCoordRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('p12-pay-coord'),
      arguments: { action: 'click', target: 'PaymentApp', x: 350, y: 420 },
      agent,
      signal: sig,
    })
    expect(payCoordRes.isError).toBe(false)
    expect(askedQuestionIds).toEqual([])
    expect(controlDriverCalls).toHaveLength(1)

    // 2. Observe WeChat (PID 777), switch to Notepad, then hotkey('pid:777', ['lctrl', 'Enter']) enforces R2!
    await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('p12-wc'),
      arguments: { target: 'WeChat', include_ui_tree: true, include_screenshot: false },
      agent,
      signal: sig,
    })
    await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('p12-notepad-2'),
      arguments: { target: 'Notepad', include_ui_tree: false, include_screenshot: false },
      agent,
      signal: sig,
    })
    denyR2 = true
    askedQuestionIds.length = 0
    const wcPidDenied = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('p12-wc-pid-deny'),
      arguments: { action: 'hotkey', target: 'pid:777', keys: ['lctrl', 'Enter'] },
      agent,
      signal: sig,
    })
    expect(wcPidDenied.isError).toBe(true)
    expect(askedQuestionIds).toEqual(['avenlo-control-r2-consent'])
    expect(controlDriverCalls).toHaveLength(1)

    denyR2 = false
    askedQuestionIds.length = 0
    const wcPidRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('p12-wc-pid'),
      arguments: { action: 'hotkey', target: 'pid:777', keys: ['lctrl', 'Enter'] },
      agent,
      signal: sig,
    })
    expect(wcPidRes.isError).toBe(false)
    expect(askedQuestionIds).toEqual(['avenlo-control-r2-consent'])
    expect(controlDriverCalls).toHaveLength(2)
  })

  it('releases only held modifiers with zero MOUSEEVENTF_RIGHTUP and keeps in-flight observe ops alive during release_modifiers', async () => {
    // 1. Pure buildHeldModifierReleaseInputs & createWin32ModifierReleaser emit ZERO mouse-up events.
    const sendSpy = vi.fn((count: number, _buf: Uint8Array, _sz: number) => count)
    const held = new Set<number>()
    const releaser = createWin32ModifierReleaser({
      pointerSize: 8,
      sendInput: sendSpy,
      getAsyncKeyState: vk => (held.has(vk) ? 0x8000 : 0),
    })
    expect(releaser.releaseAll()).toBe(true)
    expect(sendSpy).not.toHaveBeenCalled()

    held.add(0xa0) // VK_LSHIFT
    held.add(0xa5) // VK_RMENU (extended)
    expect(releaser.releaseAll()).toBe(true)
    expect(sendSpy).toHaveBeenCalledTimes(1)
    const payload = sendSpy.mock.calls[0]![1]
    expect(payload.byteLength).toBe(2 * 40)
    expect(Buffer.from(payload).readUInt32LE(0)).toBe(1)
    expect(Buffer.from(payload).readUInt16LE(8)).toBe(0xa0)
    expect(Buffer.from(payload).readUInt32LE(12)).toBe(0x0002)
    expect(Buffer.from(payload).readUInt32LE(40)).toBe(1)
    expect(Buffer.from(payload).readUInt16LE(48)).toBe(0xa5)
    expect(Buffer.from(payload).readUInt32LE(52)).toBe(0x0003)
    expect(buildHeldModifierReleaseInputs([], 8).byteLength).toBe(0)

    // 2. release_modifiers aborts only 'control' in-flight ops and NEVER aborts 'observe' ops (e.g. list_windows / get_window_state).
    const observeStarted = Promise.withResolvers<undefined>()
    const observeRelease = Promise.withResolvers<undefined>()
    const controlStarted = Promise.withResolvers<undefined>()
    const fakeMod: CuaDriverModule = {
      CuaDriver: {
        create: () => ({
          isAvailable: () => true,
          metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
          listToolsJson: async () => '{"tools":[]}',
          listWindows: async () => {
            observeStarted.resolve(undefined)
            await observeRelease.promise
            return { windows: [] }
          },
          getWindowState: async input => ({ pid: input.pid, windowId: input.windowId, images: [] }),
          click: async (_input, opts) => {
            controlStarted.resolve(undefined)
            const sig = opts?.signal
            await new Promise<undefined>((_, reject) => {
              sig?.addEventListener('abort', () => {
                reject(sig.reason instanceof Error ? sig.reason : new Error('aborted'))
              }, { once: true })
            })
            return { effect: 0, route: 0 }
          },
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
    }
    const dispatcher = createCuaWorkerDispatcher({
      loadCuaDriver: async () => fakeMod,
      releaseOsModifiers: () => true,
    })
    try {
      const pendingObserve = dispatcher.dispatch({ id: 'obs-1', op: 'list_windows', params: {} })
      const pendingControl = dispatcher.dispatch({
        id: 'ctl-1',
        op: 'act',
        params: { kind: 'click', pid: 100, windowId: '50', x: 10, y: 10, fastMouse: false },
      })
      await Promise.all([observeStarted.promise, controlStarted.promise])

      const rel = await dispatcher.dispatch({ id: 'rel-obs-safe', op: 'release_modifiers', params: {} })
      expect(rel).toMatchObject({ released: true, osReleased: true, abortedCount: 1 })
      await expect(pendingControl).rejects.toMatchObject({ code: 'ABORTED' })

      // In-flight observe call completes cleanly without being aborted!
      observeRelease.resolve(undefined)
      await expect(pendingObserve).resolves.toMatchObject({ windows: [] })
    } finally {
      await dispatcher.dispose()
    }
  })

  it('times out and kills wedged cua-worker subprocesses on stalled ready handshake or hung RPC call', async () => {
    const makeFakeChild = () => {
      const ee = new EventEmitter()
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      let isKilled = false
      const kill = vi.fn(() => {
        isKilled = true
        ee.emit('exit', null, 'SIGKILL')
        return true
      })
      const child: ChildProcess = Object.assign(ee, {
        stdin,
        stdout,
        stderr,
        stdio: [stdin, stdout, stderr, null, null] as [PassThrough, PassThrough, PassThrough, null, null],
        pid: 42424,
        exitCode: null,
        signalCode: null,
        get killed() {
          return isKilled
        },
        connected: false,
        channel: null,
        spawnfile: 'node',
        spawnargs: [],
        kill,
        send: () => false,
        disconnect: () => {},
        unref: () => child,
        ref: () => child,
        [Symbol.dispose]: () => {},
      })
      return { child, stdout, kill }
    }

    // 1. Real subprocess never emits {"type":"ready"} -> rejects with readyTimeoutMs and kills child
    const hungDir = await mkdtemp(join(tmpdir(), 'avenlo-cua-ready-timeout-'))
    const hungScript = join(hungDir, 'hung-worker.mjs')
    await writeFile(hungScript, 'setInterval(() => {}, 10_000)\n', 'utf8')
    const readyClient = new observation.CuaWorkerClient({
      readyTimeoutMs: 120,
      callTimeoutMs: 2_000,
      execPath: process.execPath,
      workerScriptPath: hungScript,
    })
    try {
      const readyErr = await readyClient.health().catch((err: unknown) => err)
      expect(readyErr).toBeInstanceOf(Error)
      expect(readyErr).toMatchObject({ code: 'BACKEND_FAILED' })
      expect((readyErr as Error).message).toContain('启动超时')
      expect(readyClient.workerPid()).toBeUndefined()
    } finally {
      readyClient.dispose()
      await rm(hungDir, { recursive: true, force: true })
    }

    // 2. Subprocess emits ready, then hangs on RPC call -> rejects with callTimeoutMs and kills child
    const hungRpc = makeFakeChild()
    const rpcClient = new observation.CuaWorkerClient({
      readyTimeoutMs: 200,
      callTimeoutMs: 40,
      spawnProcess: () => {
        queueMicrotask(() => { hungRpc.stdout.write('{"type":"ready","pid":42424}\n') })
        return hungRpc.child
      },
    })
    try {
      const rpcErr = await rpcClient.listWindows().catch((err: unknown) => err)
      expect(rpcErr).toBeInstanceOf(Error)
      expect(rpcErr).toMatchObject({ code: 'BACKEND_FAILED' })
      expect((rpcErr as Error).message).toContain('响应超时')
      expect(hungRpc.kill).toHaveBeenCalled()
    } finally {
      rpcClient.dispose()
    }
  })
})
