import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import {
  isPrivateOrLoopbackIp,
  safeFetchArbitraryHttpsAudio,
  safeFetchMediaBuffer,
} from '../src/media-guard.ts'
import {
  detectStickerFormat,
  NEVER_RANDOM,
  pickForReply,
  QqStickerVault,
} from '../src/stickers-store.ts'
import type { SqlDatabaseLike } from '../src/types.ts'
import { askVisionModel, clearVisionRouteCache, consumeLlmTextStream } from '../src/vision-router.ts'
import { encodePcm16LeToWavBase64, splitSpeakableReply } from '../src/voice-dsp.ts'
import { synthesizeBailianPcm24k, synthesizeBreezeMp3, synthesizeDoubaoSeed2Pcm24k } from '../src/voice-providers.ts'
import { createQqVoiceQueue, transcribeInboundQqPtt } from '../src/voice-queue.ts'

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  return input.url
}

function createMemDb(): SqlDatabaseLike {
  const raw = new DatabaseSync(':memory:')
  return {
    exec: (sql: string) => { raw.exec(sql) },
    prepare: (sql: string) => {
      const stmt = raw.prepare(sql)
      return {
        run: (...p: unknown[]) => stmt.run(...(p as Array<string | number | null>)),
        get: (...p: unknown[]) => stmt.get(...(p as Array<string | number | null>)),
        all: (...p: unknown[]) => stmt.all(...(p as Array<string | number | null>)),
      }
    },
  }
}

function makePngBytes(width = 64, height = 64): Buffer {
  const buf = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000040000000400806000000aa6971de0000000049454e44ae426082',
    'hex',
  )
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

describe('media-guard SSRF and FFmpeg isolation', () => {
  it('blocks all reserved/embedded IPv6 SSRF ranges while allowing public IPv6', () => {
    for (const blocked of [
      '::',
      '::1',
      '::127.0.0.1',
      '::8.8.8.8',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:0:127.0.0.1',
      '64:ff9b::10.0.0.1',
      '64:ff9b:1::1',
      'fec0::1',
      'fe80::1',
      'fc00::1',
      'fd12::1',
      'ff02::1',
      '100::1',
      '2001::1',
      '2001:10::1',
      '2001:20::1',
      '2001:db8::1',
      '2002:7f00:0001::',
    ]) {
      expect(isPrivateOrLoopbackIp(blocked), blocked).toBe(true)
    }
    expect(isPrivateOrLoopbackIp('2001:4860:4860::8888')).toBe(false)
    expect(isPrivateOrLoopbackIp('::ffff:8.8.8.8')).toBe(false)
    expect(isPrivateOrLoopbackIp('::ffff:0:8.8.8.8')).toBe(false)
    expect(isPrivateOrLoopbackIp('2002:0808:0808::')).toBe(false)
  })

  it('rejects non-443 ports, strips sensitive headers on cross-origin redirect, and enforces total timeout', async () => {
    await expect(
      safeFetchMediaBuffer('https://gchat.qpic.cn:8443/x', {
        maxBytes: 1024,
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async () => new Response('ok'),
      }),
    ).rejects.toThrow(/non-443/)

    for (const removedUrl of [
      'https://b23.tv/start',
      'https://www.bilibili.com/video/BV1xx',
      'https://upos-sz-mirrorcos.bilivideo.com/v.mp4',
      'https://www.douyin.com/video/123',
      'https://v5.douyinvod.com/v.mp4',
    ]) {
      await expect(
        safeFetchMediaBuffer(removedUrl, {
          maxBytes: 1024,
          resolveHostIps: async () => ['1.1.1.1'],
          fetchImpl: async () => new Response('blocked'),
        }),
        removedUrl,
      ).rejects.toThrow(/Blocked untrusted media host/)
    }

    const seenHeaders: Array<Record<string, string>> = []
    const fetched = await safeFetchMediaBuffer('https://gchat.qpic.cn/start', {
      maxBytes: 1024,
      headers: {
        Authorization: 'Bearer secret-token',
        Cookie: 'sid=abc',
        'Proxy-Authorization': 'Basic xyz',
        'X-Keep': 'yes',
      },
      resolveHostIps: async () => ['1.1.1.1'],
      fetchImpl: async (url, init) => {
        const hdrs = (init?.headers ?? {}) as Record<string, string>
        seenHeaders.push(hdrs)
        if (urlOf(url).includes('gchat.qpic.cn')) {
          return new Response(null, { status: 302, headers: { location: 'https://multimedia.nt.qq.com.cn/ok' } })
        }
        return new Response('done', { status: 200, headers: { 'content-type': 'text/plain' } })
      },
    })
    expect(fetched.buffer.toString('utf8')).toBe('done')
    expect(seenHeaders[0]?.Authorization).toBe('Bearer secret-token')
    expect(seenHeaders[1]?.Authorization).toBeUndefined()
    expect(seenHeaders[1]?.Cookie).toBeUndefined()
    expect(seenHeaders[1]?.['Proxy-Authorization']).toBeUndefined()
    expect(seenHeaders[1]?.['X-Keep']).toBe('yes')

    await expect(
      safeFetchMediaBuffer('https://c2cpicdw.qpic.cn/slow', {
        maxBytes: 1024,
        timeoutMs: 40,
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: () => new Promise<Response>(() => {}),
      }),
    ).rejects.toThrow(/timed out/)

    const audio = await safeFetchArbitraryHttpsAudio('https://cdn.example-audio.test/clip.wav', {
      maxBytes: 1024,
      resolveHostIps: async () => ['8.8.8.8'],
      fetchImpl: async () => new Response('RIFF', { status: 200 }),
    })
    expect(audio.buffer.toString('utf8')).toBe('RIFF')
    await expect(
      safeFetchArbitraryHttpsAudio('https://cdn.example-audio.test:9000/clip.wav', {
        maxBytes: 1024,
        resolveHostIps: async () => ['8.8.8.8'],
        fetchImpl: async () => new Response('RIFF'),
      }),
    ).rejects.toThrow(/non-443/)
  })

})

describe('voice DSP, providers, and queue without silk-wasm', () => {
  it('recognizes <voice> and <sticker:> tags while preserving [tone:] and [sticker:]', () => {
    const res = splitSpeakableReply('<voice>早上好 [tone:开心]吃了吗</voice><sticker:委屈> [sticker:卖萌]')
    expect(res.voiceSegments).toEqual([
      { text: '早上好' },
      { text: '吃了吗', tone: '开心' },
    ])
    expect(res.stickerQueries).toEqual(['委屈', '卖萌'])
  })

  it('enforces HTTPS port 443 and 16 MiB cap in Bailian audio download', async () => {
    await expect(
      synthesizeBailianPcm24k({
        apiKey: 'k',
        text: 'hi',
        voice: 'v',
        fetchImpl: async url => (
          urlOf(url).includes('dashscope')
            ? new Response(JSON.stringify({ output: { audio: { url: 'https://audio.test:8443/a.wav' } } }), {
              headers: { 'content-type': 'application/json' },
            })
            : new Response('ok')
        ),
      }),
    ).rejects.toThrow(/Blocked unsafe Bailian audio URL/)

    await expect(
      synthesizeBailianPcm24k({
        apiKey: 'k',
        text: 'hi',
        voice: 'v',
        fetchImpl: async url => (
          urlOf(url).includes('dashscope')
            ? new Response(JSON.stringify({ output: { audio: { url: 'https://audio.test/big.wav' } } }), {
              headers: { 'content-type': 'application/json' },
            })
            : new Response('ok', { headers: { 'content-length': String(16 * 1024 * 1024 + 1) } })
        ),
      }),
    ).rejects.toThrow(/content-length exceeded/)
  })

  it('rejects oversized streamed non-JSON responses in Breeze and Bailian without retrying Breeze', async () => {
    const makeOversizedStreamResponse = (contentType: string) => {
      const chunk = new Uint8Array(1024 * 1024)
      let sent = 0
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 17) {
            controller.close()
            return
          }
          sent += 1
          controller.enqueue(chunk)
        },
      })
      return new Response(body, { status: 200, headers: { 'content-type': contentType } })
    }

    let breezeCalls = 0
    await expect(
      synthesizeBreezeMp3({
        apiKey: 'breeze-key',
        voice: 'voice-id',
        text: 'hi',
        fetchImpl: async () => {
          breezeCalls += 1
          return makeOversizedStreamResponse('audio/mpeg')
        },
      }),
    ).rejects.toThrow(/Breeze audio stream exceeded/)
    expect(breezeCalls).toBe(1)

    await expect(
      synthesizeBailianPcm24k({
        apiKey: 'dash-key',
        voice: 'voice-id',
        text: 'hi',
        fetchImpl: async () => makeOversizedStreamResponse('audio/wav'),
      }),
    ).rejects.toThrow(/Bailian audio stream exceeded/)
  })

  it('encodes SILK by default, falls back to WAV when silk-wasm is unavailable, and handles ASR bounds', async () => {
    const qSilk = createQqVoiceQueue({
      synthesizeSegmentToPcm24k: async () => Buffer.alloc(4800, 1),
    })
    const silkOut = await qSilk.synthesizeReply('你好呀')
    expect(silkOut.ok).toBe(true)
    if (silkOut.ok) {
      expect(silkOut.audioFormat).toBe('silk')
      expect(silkOut.silkBase64Uri.startsWith('base64://')).toBe(true)
      const silkPayload = silkOut.silkBase64Uri.slice('base64://'.length)
      expect(silkPayload.length).toBeGreaterThan(0)
      const silkBuf = Buffer.from(silkPayload, 'base64')
      const silkHeader = silkBuf.toString('ascii', 0, Math.min(10, silkBuf.length))
      expect(silkHeader.startsWith('#!SILK_V3') || silkHeader.startsWith('\x02#!SILK_V3')).toBe(true)
      // 4800 B PCM16LE @ 24 kHz = 2400 samples = 100 ms (5 × 20 ms SILK frames).
      expect(silkOut.durationMs).toBeGreaterThanOrEqual(80)
    }

    vi.resetModules()
    vi.doMock('../src/voice-dsp.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../src/voice-dsp.ts')>()
      return {
        ...actual,
        importDynamicModule: async (spec: string) => (
          spec === 'silk-wasm'
            ? Promise.reject(new Error('silk-wasm unavailable'))
            : actual.importDynamicModule(spec)
        ),
      }
    })
    try {
      const { createQqVoiceQueue: createNoSilkVoiceQueue } = await import('../src/voice-queue.ts')
      const q = createNoSilkVoiceQueue({
        synthesizeSegmentToPcm24k: async () => Buffer.alloc(4800, 1),
      })
      const out = await q.synthesizeReply('你好呀')
      expect(out.ok).toBe(true)
      if (out.ok) {
        expect(out.audioFormat).toBe('wav')
        expect(out.silkBase64Uri.startsWith('base64://')).toBe(true)
        const wavBuf = Buffer.from(out.silkBase64Uri.slice('base64://'.length), 'base64')
        expect(wavBuf.toString('ascii', 0, 4)).toBe('RIFF')
        expect(out.durationMs).toBeGreaterThanOrEqual(120)
      }
    } finally {
      vi.doUnmock('../src/voice-dsp.ts')
      vi.resetModules()
    }

    const wavBytes = Buffer.from(encodePcm16LeToWavBase64(Buffer.alloc(3200, 2), 16_000), 'base64')
    const wavPtt = await transcribeInboundQqPtt({
      messageId: 'w1',
      durationSec: 1.0,
      loadDecodedWavBytes: async () => wavBytes,
      voiceAsr: { transcribe: async pcm => `len:${pcm.byteLength}` },
    })
    expect(wavPtt).toEqual({ ok: true, text: 'len:3200', engine: 'avenlo_asr' })

    const overPcm = await transcribeInboundQqPtt({
      messageId: 'w2',
      durationSec: 1.0,
      loadDecodedWavBytes: async () => Buffer.from(encodePcm16LeToWavBase64(Buffer.alloc(1_920_002), 16_000), 'base64'),
      voiceAsr: { transcribe: async () => 'nope' },
    })
    expect(overPcm).toEqual({ ok: false, reason: 'voice_pcm_out_of_bounds' })

    const wrappedErr = await transcribeInboundQqPtt({
      messageId: 'w3',
      durationSec: 1.0,
      loadDecodedWavBytes: async () => { throw new Error('boom') },
      voiceAsr: { transcribe: async () => 'nope' },
    })
    expect(wrappedErr.ok).toBe(false)
    if (!wrappedErr.ok) expect(wrappedErr.reason).toContain('boom')
  })
})

describe('vision-router stream wire contract', () => {
  it('uses maxTokens, falls back to block-end, reads usage.reasoningTokens, and widens on max-tokens', async () => {
    clearVisionRouteCache()
    const seenMaxTokens: number[] = []
    let callIdx = 0
    const answer = await askVisionModel(
      {
        llm: {
          resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }),
          async *stream(params) {
            seenMaxTokens.push(params.maxTokens)
            callIdx += 1
            if (callIdx === 1) {
              yield { type: 'usage', usage: { reasoningTokens: 320 } }
              yield { type: 'finish', reason: { kind: 'max-tokens' } }
              return
            }
            yield { type: 'block-end', block: { type: 'text', text: '看见一只橘猫' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        },
        attachments: { admitPromptContent: async c => c },
      },
      {
        preferred: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off' },
        content: [],
        maxTokens: 200,
      },
    )
    expect(seenMaxTokens).toEqual([200, 600])
    expect(answer.widenedMaxTokens).toBe(true)
    expect(answer.text).toBe('看见一只橘猫')
  })

  it('dispatches prepareCall via prepared.stream with callConfigEquals-strict config and configure guard', async () => {
    const strictConfigEquals = (a: Record<string, unknown>, b: Record<string, unknown>) =>
      a.provider === b.provider
      && a.model === b.model
      && a.reasoningEffort === b.reasoningEffort
      && a.temperature === b.temperature
      && a.maxTokens === b.maxTokens

    const runCase = async (
      cachedEfforts: readonly string[] | undefined,
      supportedEfforts: readonly string[],
      defaultEffort: string | undefined,
    ) => {
      clearVisionRouteCache()
      let streamCalled = 0
      let configuredControls: Record<string, unknown> = {}
      let resolvedConfig: Record<string, unknown> = {}
      let dispatchedReq: Record<string, unknown> = {}
      const answer = await askVisionModel(
        {
          llm: {
            resolveModelInfo: async () => ({
              inputModalities: ['text', 'image'],
              ...(cachedEfforts ? { reasoning: { efforts: cachedEfforts.map(id => ({ id })) } } : {}),
            }),
            async prepareCall(options, _signal, configure) {
              const { provider, model, ...controls } = options
              const fn = configure as (
                c: Record<string, unknown>,
                m: { reasoning?: { efforts?: Array<{ id: string }> } },
              ) => Record<string, unknown>
              configuredControls = fn(
                Object.freeze({ ...controls }),
                Object.freeze({ reasoning: { efforts: supportedEfforts.map(id => ({ id })) } }),
              )
              resolvedConfig = Object.freeze({
                provider,
                model,
                maxTokens: configuredControls.maxTokens,
                ...(configuredControls.reasoningEffort !== undefined
                  ? { reasoningEffort: configuredControls.reasoningEffort }
                  : defaultEffort !== undefined
                    ? { reasoningEffort: defaultEffort }
                    : {}),
              })
              return {
                config: resolvedConfig,
                async *stream(input) {
                  streamCalled += 1
                  if (!strictConfigEquals(input, resolvedConfig)) {
                    throw new Error('INVALID_PREPARED_CALL: prepared LLM call config changed before adapter dispatch')
                  }
                  dispatchedReq = input
                  yield { type: 'text-delta', text: 'ok' }
                  yield { type: 'finish', reason: { kind: 'stop' } }
                },
              }
            },
          },
          attachments: { admitPromptContent: async c => c },
        },
        {
          preferred: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off' },
          content: [{ type: 'image', url: 'data:image/png;base64,AA==' }],
          maxTokens: 256,
        },
      )
      return { answer, streamCalled, configuredControls, resolvedConfig, dispatchedReq }
    }

    const supported = await runCase(['off', 'low', 'medium'], ['off', 'low', 'medium'], 'medium')
    expect(supported.answer.text).toBe('ok')
    expect(supported.streamCalled).toBe(1)
    expect(supported.configuredControls.reasoningEffort).toBe('off')
    expect(supported.resolvedConfig.reasoningEffort).toBe('off')
    expect(supported.dispatchedReq.reasoningEffort).toBe('off')
    expect(supported.dispatchedReq.maxTokens).toBe(256)

    const unsupported = await runCase(undefined, ['medium', 'high'], 'medium')
    expect(unsupported.answer.text).toBe('ok')
    expect(unsupported.streamCalled).toBe(1)
    expect(unsupported.configuredControls.reasoningEffort).toBeUndefined()
    expect(unsupported.resolvedConfig.reasoningEffort).toBe('medium')
    expect(unsupported.dispatchedReq.reasoningEffort).toBe('medium')
    expect(unsupported.dispatchedReq.maxTokens).toBe(256)
  })
})

describe('stickers-store fixes and metadata parsing', () => {
  it('strips 不随机 when noRandom=false, increments usage, and preserves manual captions on harvested collision', () => {
    const vault = new QqStickerVault(createMemDb())
    const png = makePngBytes(64, 64)
    const admitted = vault.admitSticker({
      bytes: png,
      sourceKind: 'manual',
      caption: '主人珍藏',
      tags: ['开心', NEVER_RANDOM],
      nowMs: 100,
    })
    expect(pickForReply(vault.listAll(), { seed: 1 })).toBeNull()

    const collided = vault.admitSticker({
      bytes: png,
      sourceKind: 'harvested',
      caption: '路人覆盖',
      tags: ['无语'],
      nowMs: 200,
    })
    expect(collided.caption).toBe('主人珍藏')
    expect(JSON.parse(collided.tags_json)).toEqual(['开心', NEVER_RANDOM])

    const unlocked = vault.updateById(admitted.id, { noRandom: false }, 300)
    expect(unlocked?.no_random).toBe(0)
    expect(JSON.parse(unlocked?.tags_json ?? '[]')).toEqual(['开心'])
    expect(pickForReply(vault.listAll(), { seed: 1 })?.id).toBe(admitted.id)

    vault.recordUsage(admitted.id, 400)
    const afterUse = vault.listAll()[0]
    expect(afterUse?.use_count).toBe(1)
    expect(afterUse?.last_used_at_ms).toBe(400)
  })

  it('parses WebP VP8 / VP8L dimensions without VP8X', () => {
    const vp8l = Buffer.alloc(21)
    vp8l.write('RIFF', 0)
    vp8l.writeUInt32LE(13, 4)
    vp8l.write('WEBP', 8)
    vp8l.write('VP8L', 12)
    vp8l.writeUInt32LE(5, 16)
    vp8l.writeUInt8(0x2f, 20)
    const extended = Buffer.concat([vp8l, Buffer.alloc(4)])
    const packed = ((128 - 1) & 0x3fff) | (((64 - 1) & 0x3fff) << 14)
    extended.writeUInt32LE(packed, 21)
    expect(detectStickerFormat(extended)).toEqual({
      mimeType: 'image/webp',
      isAnimated: false,
      frameCount: 1,
      width: 128,
      height: 64,
    })
  })
})

describe('Doubao Seed-TTS response guards', () => {
  it('rejects oversized Doubao Seed-TTS responses before buffering unbounded text', async () => {
    await expect(
      synthesizeDoubaoSeed2Pcm24k({
        appId: 'app-id',
        accessToken: 'tok',
        speaker: 'zh_female',
        text: 'hello',
        fetchImpl: async () => new Response('x', {
          status: 200,
          headers: { 'content-length': String(32 * 1024 * 1024 + 1) },
        }),
      }),
    ).rejects.toThrow(/Doubao TTS response content-length exceeded/iu)

    await expect(
      synthesizeBailianPcm24k({
        apiKey: 'dash-key',
        voice: 'voice-id',
        text: 'hello',
        fetchImpl: async () => new Response('{}', {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-length': String(32 * 1024 * 1024 + 1),
          },
        }),
      }),
    ).rejects.toThrow(/Bailian TTS JSON content-length exceeded/iu)
  })

  it('aborts consumeLlmTextStream and llm.generate mid-flight and enforces surrogate-safe maxChars cap', async () => {
    // 1. Mid-flight abort terminates a hung stream immediately and invokes iterator.return().
    const streamAbort = new AbortController()
    let returned = false
    const hungStream: AsyncIterable<{ type: 'text-delta'; text: string }> = {
      [Symbol.asyncIterator]() {
        let index = 0
        return {
          next() {
            index += 1
            if (index === 1) return Promise.resolve({ done: false, value: { type: 'text-delta', text: 'first ' } })
            return new Promise(() => {})
          },
          return() {
            returned = true
            return Promise.resolve({ done: true, value: undefined })
          },
        }
      },
    }
    const streamPromise = consumeLlmTextStream(hungStream, { signal: streamAbort.signal })
    setTimeout(() => { streamAbort.abort(new Error('stream aborted mid-flight')) }, 15)
    await expect(streamPromise).rejects.toThrow('stream aborted mid-flight')
    expect(returned).toBe(true)

    // 2. Oversized stream stops early at surrogate-safe maxChars without splitting surrogate pairs.
    let pulledChunks = 0
    const runawayStream = async function* () {
      pulledChunks += 1
      yield { type: 'text-delta' as const, text: 'aaaa😀bbbb' }
      pulledChunks += 1
      yield { type: 'text-delta' as const, text: 'cccc' }
    }
    const capped = await consumeLlmTextStream(runawayStream(), { maxChars: 5 })
    expect(capped.text).toBe('aaaa')
    expect(capped.text.length).toBeLessThanOrEqual(5)
    expect(pulledChunks).toBe(1)

    // 3. Default cap bounds runaway multi-chunk streams at 16_384 UTF-16 units.
    let defaultPulled = 0
    const hugeStream = async function* () {
      for (let i = 0; i < 40; i += 1) {
        defaultPulled += 1
        yield { type: 'text-delta' as const, text: 'x'.repeat(1_000) }
      }
    }
    const defaultCapped = await consumeLlmTextStream(hugeStream())
    expect(defaultCapped.text.length).toBe(16_384)
    expect(defaultPulled).toBe(17)

    // 4. llm.generate receives signal and aborts even if provider ignores cancellation.
    clearVisionRouteCache()
    const genAbort = new AbortController()
    let seenSignal: AbortSignal | undefined
    let markGenStarted!: () => void
    const genStarted = new Promise<void>((resolve) => { markGenStarted = resolve })
    const genPromise = askVisionModel(
      {
        llm: {
          resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }),
          generate(req) {
            seenSignal = (req as { signal?: AbortSignal }).signal
            markGenStarted()
            return new Promise(() => {})
          },
        },
        attachments: { admitPromptContent: async c => c },
      },
      {
        preferred: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off' },
        content: [],
        signal: genAbort.signal,
      },
    )
    await genStarted
    expect(seenSignal).toBe(genAbort.signal)
    genAbort.abort(new Error('generate aborted mid-flight'))
    await expect(genPromise).rejects.toThrow('generate aborted mid-flight')
  })

  it('skips sibling models on the same provider and fails over cross-provider on 401/403/quota errors', async () => {
    clearVisionRouteCache()
    const calledRoutes: string[] = []
    const answer = await askVisionModel(
      {
        llm: {
          listProviders: () => [
            { id: 'aliyun-bailian', configured: true },
            { id: 'openai', configured: true },
          ],
          listModels: async providerId => (
            providerId === 'aliyun-bailian'
              ? [
                { id: 'qwen3.8-omni-flash', inputModalities: ['text', 'image'] },
                { id: 'qwen-vl-max', inputModalities: ['text', 'image'] },
              ]
              : [{ id: 'gpt-4o', inputModalities: ['text', 'image'] }]
          ),
          resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }),
          async generate(req) {
            calledRoutes.push(`${req.provider}/${req.model}`)
            if (req.provider === 'aliyun-bailian') {
              throw new Error('401 Unauthorized: invalid api_key')
            }
            return { text: 'cross-provider-ok' }
          },
        },
        attachments: { admitPromptContent: async c => c },
      },
      {
        preferred: { provider: 'aliyun-bailian', model: 'qwen3.8-omni-flash' },
        content: [{ type: 'text', text: 'describe' }],
      },
    )
    expect(calledRoutes).toEqual(['aliyun-bailian/qwen3.8-omni-flash', 'openai/gpt-4o'])
    expect(answer.route.provider).toBe('openai')
    expect(answer.route.model).toBe('gpt-4o')
    expect(answer.text).toBe('cross-provider-ok')
  })
})
