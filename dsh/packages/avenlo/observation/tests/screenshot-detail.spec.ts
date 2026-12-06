import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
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
import * as observation from '../src/index.ts'
import { DEFAULT_STANDARD_SCREENSHOT_DIMENSION, MAX_SCREENSHOT_DIMENSION } from '../src/backend.ts'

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
    return { ref, data: new Uint8Array([137, 80, 78, 71]) }
  }
}

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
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

    const observedScripts: string[] = []
    let nextDimensions: { width: number; height: number } = { width: 1568, height: 882 }
    const winBackend = observation.createLocalObservationBackend({
      platform: 'win32',
      execPowerShell: async (cmd) => {
        if (cmd.includes('AvenloWin32Capture')) {
          observedScripts.push(cmd)
          return JSON.stringify({
            ok: true,
            width: nextDimensions.width,
            height: nextDimensions.height,
            pngBase64: VALID_PNG.toString('base64'),
          })
        }
        return JSON.stringify([
          { Id: 512, ProcessName: 'Code', MainWindowTitle: 'Avenlo Workspace' },
        ])
      },
    })
    cleanups.push(async () => { winBackend.dispose?.() })

    // Direct backend default remains MAX_SCREENSHOT_DIMENSION (4096)
    nextDimensions = { width: 2560, height: 1440 }
    const direct = await winBackend.inspectScreen({ target: 'Code' }, new AbortController().signal)
    expect(direct.screenshotWidth).toBe(2560)
    expect(observedScripts[0]).toContain('$maxDim = 4096')

    ctx.provide('avenloObservationBackend', winBackend)
    await ctx.plugin(observation)
    const loop = await mountAgentLoopTestHarness(ctx)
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
    const omittedRes = await ctx.tools.execute({
      name: 'avenlo_observe_screen',
      callId: ToolCallId('obs-detail-omitted'),
      arguments: { target: 'Code', include_screenshot: true },
      agent,
      signal: new AbortController().signal,
    })
    expect(omittedRes.isError).toBe(false)
    expect(observedScripts[1]).toContain('$maxDim = 1568')
    expect(JSON.parse((omittedRes.value as { result: string }).result)).toMatchObject({
      screenshotAttachmentId: 'detail-shot-1',
      untrustedUiWarning: observation.UNTRUSTED_UI_WARNING,
    })

    // 2. Explicit detail='standard' rejects oversized (>1568) output and surfaces explicit oversize/degrade notice
    nextDimensions = { width: 2560, height: 1440 }
    const oversizedStandard = await ctx.tools.execute({
      name: 'avenlo_observe_screen',
      callId: ToolCallId('obs-detail-standard-oversized'),
      arguments: { target: 'Code', include_screenshot: true, detail: 'standard' },
      agent,
      signal: new AbortController().signal,
    })
    expect(oversizedStandard.isError).toBe(false)
    expect(observedScripts[2]).toContain('$maxDim = 1568')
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

    // 3. Explicit detail='high' allows 4096 (e.g. 3840x2160)
    nextDimensions = { width: 3840, height: 2160 }
    const highRes = await ctx.tools.execute({
      name: 'avenlo_observe_screen',
      callId: ToolCallId('obs-detail-high'),
      arguments: { target: 'Code', include_screenshot: true, detail: 'high' },
      agent,
      signal: new AbortController().signal,
    })
    expect(highRes.isError).toBe(false)
    expect(observedScripts[3]).toContain('$maxDim = 4096')
    expect(JSON.parse((highRes.value as { result: string }).result)).toMatchObject({
      screenshotAttachmentId: 'detail-shot-2',
      untrustedUiWarning: observation.UNTRUSTED_UI_WARNING,
    })
  })
})
