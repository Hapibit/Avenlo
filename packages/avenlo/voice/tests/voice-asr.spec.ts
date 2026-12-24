import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as asrModule from '../src/aliyun/asr.ts'
import { LiveVoiceError, voiceConnectionError } from '../src/failure.ts'
import * as liveVoicePlugin from '../src/index.ts'
import { provideOwnerAdmission } from './test-doubles.ts'

const cleanups: (() => Promise<void> | void)[] = []

async function setupVoicePlugin(apiKey?: string): Promise<Context> {
  const home = await mkdtemp(join(tmpdir(), 'avenlo-voice-asr-'))
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DASHSCOPE_API_KEY', apiKey ?? '')
  vi.stubEnv('AI_DASHSCOPE_API_KEY', '')
  vi.stubEnv('QWEN_API_KEY', '')

  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  provideOwnerAdmission(ctx)
  ctx.provide('agents', { roots: () => [] })
  ctx.provide('commands', { register: () => () => {} })
  ctx.provide('sessions', {})
  ctx.provide('credentials', {
    resolve: async () => undefined,
    readRecord: async () => undefined,
  })
  await ctx.plugin(liveVoicePlugin)
  return ctx
}

describe('avenloVoiceAsr single-utterance transcription', () => {
  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    for (const dispose of cleanups.splice(0).reverse()) {
      await dispose()
    }
  })

  it('rejects invalid audio buffers cleanly and explains missing Bailian key before connecting', async () => {
    const ctx = await setupVoicePlugin('')

    await expect(ctx.avenloVoiceAsr.transcribe(Buffer.alloc(0), new AbortController().signal))
      .rejects.toThrow('invalid single-utterance PCM16 audio')
    await expect(ctx.avenloVoiceAsr.transcribe(Buffer.alloc(3), new AbortController().signal))
      .rejects.toThrow('invalid single-utterance PCM16 audio')
    await expect(ctx.avenloVoiceAsr.transcribe(Buffer.alloc(640), new AbortController().signal))
      .rejects.toThrow(/API Key/u)
  })

  it('chunks 16 kHz PCM16 audio, joins final ASR segments, and leaves live calls untouched', async () => {
    const sentChunks: Buffer[] = []
    let finishCalled = false
    let closed = false
    vi.spyOn(asrModule, 'createAliyunAsr').mockImplementation((options) => {
      queueMicrotask(() => {
        options.onReady?.()
      })
      return {
        appendPcm(data: Buffer) {
          sentChunks.push(Buffer.from(data))
        },
        finish() {
          finishCalled = true
          options.onFinal('今天工作辛苦啦', 'seg-1')
          options.onFinal('早点休息呀', 'seg-2')
          options.onFinished?.()
        },
        async close() {
          closed = true
        },
      }
    })

    const ctx = await setupVoicePlugin('sk-valid-shape-for-asr-test')
    const pcm16 = Buffer.alloc(14_000, 1)
    const text = await ctx.avenloVoiceAsr.transcribe(pcm16, new AbortController().signal)

    expect(text).toBe('今天工作辛苦啦 早点休息呀')
    expect(sentChunks.length).toBe(3)
    expect(sentChunks.reduce((sum, item) => sum + item.length, 0)).toBe(14_000)
    expect(finishCalled).toBe(true)
    expect(closed).toBe(true)
    expect(ctx.avenloVoicePresence.hasActiveCall()).toBe(false)
  })

  it.each([
    ['API_KEY_INVALID', voiceConnectionError('API_KEY_INVALID'), /API Key 无效或无权限/u],
    ['INVALID_BASE_URL', voiceConnectionError('INVALID_BASE_URL'), /服务地址配置无效/u],
    ['REGION_MISMATCH', voiceConnectionError('REGION_MISMATCH'), /工作空间与当前地域不匹配/u],
    ['quota 429', new LiveVoiceError('quota', 429, 'rate limit', 429), /配额或请求频率已达上限/u],
    ['network failure', new LiveVoiceError('network', 502, 'socket closed'), /网络连接异常/u],
  ] as const)('maps %s LiveVoiceError to friendly Chinese ASR guidance', async (_label, failure, expectedPattern) => {
    vi.spyOn(asrModule, 'createAliyunAsr').mockImplementation((options) => {
      queueMicrotask(() => {
        options.onError(failure)
      })
      return {
        appendPcm() {},
        finish() {},
        async close() {},
      }
    })

    const ctx = await setupVoicePlugin('sk-valid-shape-for-asr-test')
    await expect(ctx.avenloVoiceAsr.transcribe(Buffer.alloc(640), new AbortController().signal))
      .rejects.toThrow(expectedPattern)
  })
})
