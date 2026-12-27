import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as edgeWhale from '../src/edge-whale-tts.ts'
import {
  EDGE_WHALE_OUTPUT_FORMAT,
  EDGE_WHALE_VOICE_ID,
  floatChannelsToPcm16Le,
  formatEdgeSpeechRate,
  isEdgeWhaleTtsEnabled,
  synthesizeEdgeWhaleSpeech,
  synthesizeEdgeWhaleSpeechStream,
  type StreamingMp3Decoder,
} from '../src/edge-whale-tts.ts'
import { cleanSpokenBroadcastText } from '../src/reminder-speech.ts'
import { hasMicSpeechEnergy } from '../src/controller-helpers.ts'
import { normalizeSpeechRate } from '../src/settings.ts'
import * as localSapi from '../src/local-sapi-tts.ts'
import * as liveVoicePlugin from '../src/index.ts'
import { ALIYUN_CREDENTIAL_KEY, writeProviderConfig } from '../src/settings.ts'
import { provideOwnerAdmission } from './test-doubles.ts'

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const dispose of cleanups.splice(0).reverse()) {
    await dispose()
  }
})

describe('edge-whale-tts PCM conversion and streaming safety contracts', () => {
  it('converts mono, stereo downmix, clamping, and resampled float PCM into even-length 24 kHz PCM16LE', () => {
    const mono = floatChannelsToPcm16Le([new Float32Array([-1.5, -1, 0, 0.5, 1, 1.5, Number.NaN])], 7, 24_000)
    expect(mono.length).toBe(14)
    expect(mono.readInt16LE(0)).toBe(-32_768)
    expect(mono.readInt16LE(2)).toBe(-32_768)
    expect(mono.readInt16LE(4)).toBe(0)
    expect(mono.readInt16LE(6)).toBe(16_384)
    expect(mono.readInt16LE(8)).toBe(32_767)
    expect(mono.readInt16LE(10)).toBe(32_767)
    expect(mono.readInt16LE(12)).toBe(0)

    const stereo = floatChannelsToPcm16Le([new Float32Array([-1, 0.5]), new Float32Array([1, 0.5])], 2, 24_000)
    expect(stereo.readInt16LE(0)).toBe(0)
    expect(stereo.readInt16LE(2)).toBe(16_384)

    const resampled = floatChannelsToPcm16Le([new Float32Array([0, 0.25, 0.5, 0.75])], 4, 48_000)
    expect(resampled.length).toBe(4)
    expect(resampled.length % 2).toBe(0)
    expect(resampled.readInt16LE(0)).toBe(0)
    expect(resampled.readInt16LE(2)).toBe(16_384)

    // Stereo fractional resampling (44.1kHz -> 24kHz), 3-channel downmix, and Infinity clamping.
    const chL = new Float32Array([0, 0.4, 0.8, 0.4])
    const chR = new Float32Array([0.2, 0.6, 0.4, 0.0])
    const stereo44k = floatChannelsToPcm16Le([chL, chR], 4, 44_100, 24_000)
    expect(stereo44k.length).toBe(Math.max(1, Math.round((4 * 24_000) / 44_100)) * 2)
    expect(stereo44k.readInt16LE(0)).toBe(Math.round(0.1 * 32_767))

    const tri = floatChannelsToPcm16Le(
      [new Float32Array([0.3, Number.POSITIVE_INFINITY]), new Float32Array([0.6, 0]), new Float32Array([0.9, 0])],
      2,
      24_000,
    )
    expect(tri.readInt16LE(0)).toBe(Math.round(0.6 * 32_767))
    expect(tri.readInt16LE(2)).toBe(0)

    // hasMicSpeechEnergy exact threshold parity across aligned and odd-byteOffset buffers.
    expect(hasMicSpeechEnergy(Buffer.alloc(0))).toBe(false)
    const exactBoundary = Buffer.alloc(16)
    for (let i = 0; i < 8; i += 1) exactBoundary.writeInt16LE(500, i * 2)
    expect(hasMicSpeechEnergy(exactBoundary)).toBe(false)
    const aboveBoundary = Buffer.alloc(16)
    for (let i = 0; i < 8; i += 1) aboveBoundary.writeInt16LE(500, i * 2)
    aboveBoundary.writeInt16LE(501, 14)
    expect(hasMicSpeechEnergy(aboveBoundary)).toBe(true)
    const oddAligned = Buffer.alloc(17)
    aboveBoundary.copy(oddAligned, 1)
    expect(hasMicSpeechEnergy(oddAligned.subarray(1))).toBe(true)
    const oddSilent = Buffer.alloc(17)
    exactBoundary.copy(oddSilent, 1)
    expect(hasMicSpeechEnergy(oddSilent.subarray(1))).toBe(false)
  })

  it('requires explicit opt-in under Vitest while staying enabled in production runtime', () => {
    expect(isEdgeWhaleTtsEnabled({ VITEST: 'true' })).toBe(false)
    expect(isEdgeWhaleTtsEnabled({ VITEST: 'true', AVENLO_VOICE_TEST_EDGE_TTS: '1' })).toBe(true)
    expect(isEdgeWhaleTtsEnabled({})).toBe(true)
  })

  it('scrubs secrets, streams decoded 24 kHz PCM16 chunks with zh-CN-XiaoyiNeural, and frees WASM decoder', async () => {
    let capturedVoice = ''
    let capturedFormat = ''
    let capturedText = ''
    let freed = false

    const fakeDecoder: StreamingMp3Decoder = {
      ready: Promise.resolve(),
      decode: bytes => ({
        channelData: [new Float32Array([bytes[0]! / 255, -bytes[0]! / 255])],
        samplesDecoded: 2,
        sampleRate: 24_000,
      }),
      free: () => { freed = true },
    }

    const chunks: Buffer[] = []
    for await (const chunk of synthesizeEdgeWhaleSpeechStream(
      '早安 sk-abcdefghijkl123456 大肥鱼来陪你啦',
      new AbortController().signal,
      {
        streamMp3: async function* (input) {
          capturedVoice = input.voice
          capturedFormat = input.outputFormat
          capturedText = input.text
          yield new Uint8Array([64])
          yield new Uint8Array([128])
        },
        createDecoder: async () => fakeDecoder,
      },
    )) {
      expect(chunk.length).toBe(4)
      chunks.push(chunk)
    }

    expect(capturedVoice).toBe(EDGE_WHALE_VOICE_ID)
    expect(capturedFormat).toBe(EDGE_WHALE_OUTPUT_FORMAT)
    expect(capturedText).toBe('早安 大肥鱼来陪你啦')
    expect(capturedText).not.toContain('sk-')
    expect(chunks).toHaveLength(2)
    expect(freed).toBe(true)
  })

  it('formats Edge speech rates and strips Markdown, URLs, code blocks, and emojis before TTS', async () => {
    expect(normalizeSpeechRate(0.75)).toBe(0.75)
    expect(normalizeSpeechRate(1.154)).toBe(1.15)
    expect(normalizeSpeechRate(2.5)).toBeUndefined()
    expect(formatEdgeSpeechRate(1)).toBe('+0%')
    expect(formatEdgeSpeechRate(1.25)).toBe('+25%')
    expect(formatEdgeSpeechRate(0.85)).toBe('-15%')

    const cleaned = cleanSpokenBroadcastText(
      '🎉 **测试完成**！详见 [文档说明](https://example.com/doc) 与 https://foo.bar/baz ，运行 `pnpm test` ```ts\nconst x = 1\n``` 🐳',
    )
    expect(cleaned).not.toContain('**')
    expect(cleaned).not.toContain('https://')
    expect(cleaned).not.toContain('```')
    expect(cleaned).not.toContain('🎉')
    expect(cleaned).not.toContain('🐳')
    expect(cleaned).toContain('测试完成')
    expect(cleaned).toContain('文档说明')
    expect(cleaned).toContain('pnpm test')

    let capturedRate = ''
    let capturedText = ''
    const fakeDecoder: StreamingMp3Decoder = {
      ready: Promise.resolve(),
      decode: () => ({ channelData: [new Float32Array([0.2, -0.2])], samplesDecoded: 2, sampleRate: 24_000 }),
      free: () => {},
    }
    await synthesizeEdgeWhaleSpeech('**你好** https://a.test 🐳', new AbortController().signal, {
      speechRate: 1.3,
      streamMp3: async function* (input) {
        capturedRate = input.rate ?? ''
        capturedText = input.text
        yield new Uint8Array([1])
      },
      createDecoder: async () => fakeDecoder,
    })
    expect(capturedRate).toBe('+30%')
    expect(capturedText).toBe('你好')
  })

  it('enforces abort, empty audio, and max-size protections while always releasing decoder', async () => {
    let freedCount = 0
    const makeDecoder = (samplesPerChunk: number): StreamingMp3Decoder => ({
      ready: Promise.resolve(),
      decode: () => ({
        channelData: [new Float32Array(samplesPerChunk).fill(0.1)],
        samplesDecoded: samplesPerChunk,
        sampleRate: 24_000,
      }),
      free: () => { freedCount += 1 },
    })

    const aborted = new AbortController()
    aborted.abort(new Error('cancelled-early'))
    await expect(synthesizeEdgeWhaleSpeech('取消测试', aborted.signal)).rejects.toThrow('cancelled-early')

    await expect(synthesizeEdgeWhaleSpeech('空音频测试', new AbortController().signal, {
      maxAttempts: 1,
      streamMp3: async function* () {
        yield new Uint8Array([1, 2, 3])
      },
      createDecoder: async () => makeDecoder(0),
    })).rejects.toThrow(/empty or invalid/i)

    await expect(synthesizeEdgeWhaleSpeech('超限音频测试', new AbortController().signal, {
      maxAttempts: 1,
      streamMp3: async function* () {
        yield new Uint8Array([1])
      },
      createDecoder: async () => makeDecoder(1_300_000),
    })).rejects.toThrow(/too large/i)

    // Retries once cleanly when first attempt drops with zero audio (e.g. upstream WS 1006 close).
    let attemptCount = 0
    const recovered = await synthesizeEdgeWhaleSpeech('瞬断重试恢复测试', new AbortController().signal, {
      streamMp3: async function* () {
        attemptCount += 1
        if (attemptCount === 1) return
        yield new Uint8Array([1])
      },
      createDecoder: async () => makeDecoder(4),
    })
    expect(attemptCount).toBe(2)
    expect(recovered.length).toBe(8)
    expect(freedCount).toBe(4)
  })
})

describe('avenloReminderSpeech free Edge Whale Girl integration', () => {
  async function setupPlugin(options?: {
    hasBailianKey?: boolean
    ttsVoiceId?: string
    silent?: () => boolean
  }) {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-voice-edge-whale-'))
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('DASHSCOPE_API_KEY', '')
    vi.stubEnv('AI_DASHSCOPE_API_KEY', '')
    vi.stubEnv('QWEN_API_KEY', '')
    vi.stubEnv('AVENLO_VOICE_TEST_EDGE_TTS', '1')

    if (options?.ttsVoiceId !== undefined) {
      await writeProviderConfig({
        provider: 'aliyun',
        region: 'beijing',
        ttsVoiceId: options.ttsVoiceId,
      })
    }

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    provideOwnerAdmission(ctx)
    if (options?.silent !== undefined) {
      const readSilent = options.silent
      ctx.provide('avenloCompanion', {
        snapshot: () => ({ silent: readSilent(), proactivity: 50 }),
        silent: readSilent,
        proactivity: () => 50,
      })
    }
    ctx.provide('agents', { list: () => [] })
    ctx.provide('commands', { register: () => () => {} })
    ctx.provide('sessions', {})
    ctx.provide('credentials', {
      resolve: async () => undefined,
      readRecord: async (key: string) => options?.hasBailianKey === true && key === String(ALIYUN_CREDENTIAL_KEY)
        ? { kind: 'api-key', key: 'sk-bailian-configured-key' }
        : undefined,
    })
    await ctx.plugin(liveVoicePlugin)
    return { ctx, home }
  }

  it('uses free Edge Whale Girl by default without Bailian API key, caches hits, and skips Windows SAPI', async () => {
    let silent = false
    const edgePcm = Buffer.from([0x11, 0x22, 0x33, 0x44, 0x55, 0x66])
    const edgeSynthSpy = vi.spyOn(edgeWhale, 'synthesizeEdgeWhaleSpeech').mockResolvedValue(edgePcm)
    const edgeStreamSpy = vi.spyOn(edgeWhale, 'synthesizeEdgeWhaleSpeechStream').mockImplementation(async function* () {
      yield edgePcm.subarray(0, 2)
      yield edgePcm.subarray(2)
    })
    const sapiSpy = vi.spyOn(localSapi, 'synthesizeWindowsLocalSpeech')

    const { ctx } = await setupPlugin({ hasBailianKey: false, silent: () => silent })
    const pcm = await ctx.avenloReminderSpeech.synthesize('晚上好呀，大肥鱼上线啦！', new AbortController().signal)
    expect(pcm).toEqual(edgePcm)
    expect(edgeSynthSpy).toHaveBeenCalledTimes(1)
    expect(sapiSpy).not.toHaveBeenCalled()

    // Second call (streaming) hits the isolated Edge broadcast cache without calling Edge or SAPI again.
    const streamed: Buffer[] = []
    for await (const chunk of ctx.avenloReminderSpeech.synthesizeStream!('晚上好呀，大肥鱼上线啦！', new AbortController().signal)) {
      streamed.push(chunk)
    }
    expect(Buffer.concat(streamed)).toEqual(edgePcm)
    expect(edgeStreamSpy).not.toHaveBeenCalled()
    expect(sapiSpy).not.toHaveBeenCalled()

    // Companion silence still blocks even warm cache hits.
    silent = true
    await expect(
      ctx.avenloReminderSpeech.synthesize('晚上好呀，大肥鱼上线啦！', new AbortController().signal),
    ).rejects.toThrow('silent')
  })

  it('still uses free Edge Whale Girl for default Whale voice even when Bailian API key IS configured', async () => {
    const edgeChunkA = Buffer.from([0x01, 0x02, 0x03, 0x04])
    const edgeChunkB = Buffer.from([0x05, 0x06])
    const edgeStreamSpy = vi.spyOn(edgeWhale, 'synthesizeEdgeWhaleSpeechStream').mockImplementation(async function* () {
      yield edgeChunkA
      yield edgeChunkB
    })
    const sapiSpy = vi.spyOn(localSapi, 'synthesizeWindowsLocalSpeech')

    const { ctx } = await setupPlugin({ hasBailianKey: true })
    const chunks: Buffer[] = []
    for await (const chunk of ctx.avenloReminderSpeech.synthesizeStream!('配了密钥也优先晓伊鲸鱼娘', new AbortController().signal)) {
      chunks.push(chunk)
    }
    expect(Buffer.concat(chunks)).toEqual(Buffer.concat([edgeChunkA, edgeChunkB]))
    expect(edgeStreamSpy).toHaveBeenCalledTimes(1)
    expect(sapiSpy).not.toHaveBeenCalled()
  })

  it('falls back to Windows SAPI when Edge fails before first chunk (no key), and refuses splicing after first chunk', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const sapiPcm = Buffer.from([0x7a, 0x01, 0x7b, 0x02])
    const sapiSpy = vi.spyOn(localSapi, 'synthesizeWindowsLocalSpeech').mockResolvedValue(sapiPcm)
    vi.spyOn(edgeWhale, 'synthesizeEdgeWhaleSpeech').mockRejectedValueOnce(new Error('edge offline'))

    const { ctx } = await setupPlugin({ hasBailianKey: false })
    const fallback = await ctx.avenloReminderSpeech.synthesize('离线兜底测试', new AbortController().signal)
    expect(fallback).toEqual(sapiPcm)
    expect(sapiSpy).toHaveBeenCalledTimes(1)

    // Mid-stream failure after emitting a chunk must rethrow without splicing SAPI.
    sapiSpy.mockClear()
    vi.spyOn(edgeWhale, 'synthesizeEdgeWhaleSpeechStream').mockImplementationOnce(async function* () {
      yield Buffer.from([0x10, 0x20])
      throw new Error('edge mid-stream disconnect')
    })
    const emitted: Buffer[] = []
    await expect((async () => {
      for await (const chunk of ctx.avenloReminderSpeech.synthesizeStream!('流式防拼接测试', new AbortController().signal)) {
        emitted.push(chunk)
      }
    })()).rejects.toThrow('edge mid-stream disconnect')
    expect(emitted).toEqual([Buffer.from([0x10, 0x20])])
    expect(sapiSpy).not.toHaveBeenCalled()
  })

  it('preserves INVALID_BASE_URL errors instead of masking invalid Bailian config', async () => {
    const edgeSpy = vi.spyOn(edgeWhale, 'synthesizeEdgeWhaleSpeech')
    const { ctx } = await setupPlugin({ hasBailianKey: true })
    vi.stubEnv('DASHSCOPE_BASE_URL', 'https://untrusted.example.com/v1')
    await expect(
      ctx.avenloReminderSpeech.synthesize('非法地址拦截测试', new AbortController().signal),
    ).rejects.toMatchObject({ code: 'INVALID_BASE_URL' })
    expect(edgeSpy).not.toHaveBeenCalled()
  })
})
