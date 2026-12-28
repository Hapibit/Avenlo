import { executeSingleTool, mountChatAgentLoopTestHarness } from './_test-barrel.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AttachmentStore, { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type {
  ImageAttachmentLimits,
  ImageAttachmentRef,
  SaveImageAttachment,
  StoredImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import * as observation from './_test-barrel.ts'
import { DEFAULT_STANDARD_SCREENSHOT_DIMENSION, MAX_SCREENSHOT_DIMENSION } from '../src/backend.ts'
import { decodeSerializedDesktopScreenshot } from '../src/backend-window-codec.ts'

class ImageCapableAdapter extends LlmAdapter {
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 8192 },
      inputModalities: ['text', 'image'],
    })
  }

  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class MemoryPngAttachmentStore extends AttachmentStore {
  override readonly imageLimits: ImageAttachmentLimits = {
    maxImageBytes: 10 * 1024 * 1024,
    maxImagesPerMessage: 4,
    maxMessageImageBytes: 20 * 1024 * 1024,
    maxImagePixels: 16_000_000,
    maxImageDimension: 4096,
    mediaTypes: ['image/png'],
  }
  private counter = 0

  override async validateImage(_input: SaveImageAttachment): Promise<void> {}

  override async saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    this.counter += 1
    return {
      attachmentId: AttachmentId(`detail-shot-${String(this.counter)}`),
      mediaType: input.mediaType,
      bytes: input.data.byteLength,
      width: 1568,
      height: 882,
      ...(input.name === undefined ? {} : { name: input.name }),
    }
  }

  override async readImage(ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
    return { ref, data: VALID_PNG }
  }
}

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
])

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
})

describe('avenlo_observe_screen detail resolution budget', () => {
  it('defaults to standard (1568px) when detail is omitted or "standard", allows 4096px for "high", and preserves backend default', async () => {
    expect(DEFAULT_STANDARD_SCREENSHOT_DIMENSION).toBe(1568)
    expect(MAX_SCREENSHOT_DIMENSION).toBe(4096)

    const homeDir = await mkdtemp(join(tmpdir(), 'avenlo-obs-detail-'))
    vi.stubEnv('DSH_HOME', homeDir)
    const ctx = new Context()
    cleanups.push(async () => {
      await ctx.fiber.dispose()
      await rm(homeDir, { recursive: true, force: true })
    })

    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await ctx.plugin(PluginState)
    await ctx.plugin(MemoryPngAttachmentStore)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async request => ({
      answers: request.questions.map((question: AskUserQuestionItem) => ({
        id: question.id,
        selected: [observation.OBSERVE_ALLOW_SESSION_LABEL],
      })),
    }))
    ctx.llm.registerAdapter(['mock'], new ImageCapableAdapter())

    const observedMaxDims: Array<number | undefined> = []
    let nextDimensions: { width: number; height: number } = { width: 1568, height: 882 }
    const winBackend = observation.createLocalObservationBackend({
      platform: 'win32',
      loadCuaDriver: async () => ({
        CuaDriver: {
          create: () => ({
            isAvailable: () => true,
            metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
            listToolsJson: async () => '{"tools":[]}',
            listWindows: async () => ({
              windows: [
                {
                  windowId: 5120n,
                  pid: 512,
                  appName: 'Code',
                  title: 'Avenlo Workspace',
                  bounds: { x: 0, y: 0, width: nextDimensions.width, height: nextDimensions.height },
                  isOnScreen: true,
                },
              ],
            }),
            getWindowState: async (input) => {
              observedMaxDims.push(input.maxDimension)
              return {
                pid: input.pid,
                windowId: input.windowId,
                screenshotWidth: nextDimensions.width,
                screenshotHeight: nextDimensions.height,
                images: [{ mimeType: 'image/png', dataBase64: VALID_PNG.toString('base64') }],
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
      }),
    })
    cleanups.push(async () => { winBackend.dispose?.() })

    // Direct backend default remains MAX_SCREENSHOT_DIMENSION (4096)
    nextDimensions = { width: 2560, height: 1440 }
    const direct = await winBackend.inspectScreen({ target: 'Code' }, new AbortController().signal)
    expect(direct.screenshotWidth).toBe(2560)
    expect(observedMaxDims[0]).toBe(4096)

    ctx.provide('avenloObservationBackend', winBackend)
    await ctx.plugin(observation)
    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('obs-detail-1'), { provider: 'mock', model: 'mock' })

    // Schema exposes optional detail: 'standard' | 'high'
    const def = agent.ctx.tools.get('avenlo_observe_screen', agent)
    expect(def?.parameters.properties).toMatchObject({
      detail: {
        type: 'string',
        enum: ['standard', 'high'],
      },
    })

    // 1. Omitted detail caps screenshot at 1568
    nextDimensions = { width: 1568, height: 882 }
    const omittedRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('obs-detail-omitted'),
      arguments: { target: 'Code', include_screenshot: true },
      agent,
      signal: new AbortController().signal,
    })
    expect(omittedRes.isError).toBe(false)
    expect(observedMaxDims[1]).toBe(1568)
    expect(JSON.parse((omittedRes.value as { result: string }).result)).toMatchObject({
      screenshotAttachmentId: 'detail-shot-1',
      untrustedUiWarning: observation.UNTRUSTED_UI_WARNING,
    })

    // 2. Explicit detail='standard' rejects oversized (>1568) output and surfaces explicit oversize/degrade notice
    nextDimensions = { width: 2560, height: 1440 }
    const oversizedStandard = await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('obs-detail-standard-oversized'),
      arguments: { target: 'Code', include_screenshot: true, detail: 'standard' },
      agent,
      signal: new AbortController().signal,
    })
    expect(oversizedStandard.isError).toBe(false)
    expect(observedMaxDims[2]).toBe(1568)
    const oversizedValue = oversizedStandard.value as { result: string; image?: unknown }
    expect(oversizedValue.image).toBeUndefined()
    const oversizedPayload = JSON.parse(oversizedValue.result) as {
      screenshotAttachmentId?: string
      elementsSummary?: string
      untrustedUiWarning?: string
    }
    expect(oversizedPayload.screenshotAttachmentId).toBeUndefined()
    expect(oversizedPayload.elementsSummary).toContain('截图尺寸超出保护范围 (2560x1440)')
    expect(oversizedPayload.elementsSummary).toContain('已回退为纯窗口元数据')
    expect(oversizedPayload.untrustedUiWarning).toBe(observation.UNTRUSTED_UI_WARNING)

    // 3. Explicit detail='high' allows 4096 (e.g. 3840x2160) with a distinct PNG payload to bypass SHA-256 frame dedup.
    nextDimensions = { width: 3840, height: 2160 }
    const highRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('obs-detail-high'),
      arguments: { target: 'Code', include_screenshot: true, detail: 'high' },
      agent,
      signal: new AbortController().signal,
    })
    expect(highRes.isError).toBe(false)
    expect(observedMaxDims[3]).toBe(4096)
    expect(JSON.parse((highRes.value as { result: string }).result)).toMatchObject({
      screenshotAttachmentId: 'detail-shot-1',
      untrustedUiWarning: observation.UNTRUSTED_UI_WARNING,
    })

    // 4. Adaptive 1024px budget when include_ui_tree=true & detail is omitted!
    nextDimensions = { width: 1024, height: 576 }
    const uiTreeRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('obs-detail-ui-tree-1024'),
      arguments: { target: 'Code', include_screenshot: true, include_ui_tree: true },
      agent,
      signal: new AbortController().signal,
    })
    expect(uiTreeRes.isError).toBe(false)
    expect(observedMaxDims[4]).toBe(1024)
  })

  it('enforces effectiveMaxDimension ceiling in decodeSerializedDesktopScreenshot against oversized untrusted worker payloads', () => {
    const pngWithDims = (width: number, height: number): string => {
      const buf = Buffer.from(VALID_PNG)
      buf.writeUInt32BE(width, 16)
      buf.writeUInt32BE(height, 20)
      return buf.toString('base64')
    }

    // 1. Reported dimensions exceeding effectiveMaxDimension must be rejected (no silent ceiling raise).
    const oversizedReported = decodeSerializedDesktopScreenshot(
      {
        available: true,
        screenshotWidth: 2560,
        screenshotHeight: 1440,
        captureLeft: 0,
        captureTop: 0,
        cropWidth: 2560,
        cropHeight: 1440,
        images: [{ mimeType: 'image/png', dataBase64: VALID_PNG.toString('base64') }],
      },
      1568,
      'empty',
    )
    expect(oversizedReported.ok).toBe(false)
    if (!oversizedReported.ok) {
      expect(oversizedReported.reason).toContain('截图尺寸超出保护范围 (2560x1440)')
    }

    // 2. Omitted metadata falling back to oversized PNG IHDR dimensions must also be rejected.
    const oversizedIhdrOnly = decodeSerializedDesktopScreenshot(
      {
        available: true,
        images: [{ mimeType: 'image/png', dataBase64: pngWithDims(2560, 1440) }],
      },
      1568,
      'empty',
    )
    expect(oversizedIhdrOnly.ok).toBe(false)
    if (!oversizedIhdrOnly.ok) {
      expect(oversizedIhdrOnly.reason).toContain('截图尺寸超出保护范围 (2560x1440)')
    }

    // 3. Spoofed small metadata wrapping an oversized PNG IHDR header must also be rejected.
    const spoofedMetadata = decodeSerializedDesktopScreenshot(
      {
        available: true,
        screenshotWidth: 800,
        screenshotHeight: 600,
        images: [{ mimeType: 'image/png', dataBase64: pngWithDims(3840, 2160) }],
      },
      1568,
      'empty',
    )
    expect(spoofedMetadata.ok).toBe(false)
    if (!spoofedMetadata.ok) {
      expect(spoofedMetadata.reason).toContain('截图尺寸超出保护范围 (3840x2160)')
    }

    // 4. Legitimate captures within effectiveMaxDimension succeed (both standard 1568 and high-detail 4096).
    const withinStandard = decodeSerializedDesktopScreenshot(
      {
        available: true,
        screenshotWidth: 1568,
        screenshotHeight: 882,
        images: [{ mimeType: 'image/png', dataBase64: pngWithDims(1568, 882) }],
      },
      1568,
      'empty',
    )
    expect(withinStandard.ok).toBe(true)

    const withinHigh = decodeSerializedDesktopScreenshot(
      {
        available: true,
        screenshotWidth: 3840,
        screenshotHeight: 2160,
        images: [{ mimeType: 'image/png', dataBase64: pngWithDims(3840, 2160) }],
      },
      4096,
      'empty',
    )
    expect(withinHigh.ok).toBe(true)
  })
})
