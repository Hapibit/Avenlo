import { describe, expect, it, vi } from 'vitest'
import { aliyunCustomizationUrl, createAliyunVoice } from '../src/aliyun/voices.js'

describe('Aliyun Omni voice enrollment', () => {
  it('builds the customization URL for origins, API bases and realtime URLs', () => {
    expect(aliyunCustomizationUrl('https://dashscope.aliyuncs.com'))
      .toBe('https://dashscope.aliyuncs.com/api/v1/services/audio/tts/customization')
    expect(aliyunCustomizationUrl('https://ws-1.cn-beijing.maas.aliyuncs.com/api/v1'))
      .toBe('https://ws-1.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/customization')
    expect(aliyunCustomizationUrl('wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime'))
      .toBe('https://dashscope-intl.aliyuncs.com/api/v1/services/audio/tts/customization')
  })

  it('creates a Qwen3.8 Omni voice in one call and returns it immediately', async () => {
    const calls: Array<{ url: string; body: unknown; auth: string | null }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const parsedBody: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({
        url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        body: parsedBody,
        auth: new Headers(init?.headers).get('authorization'),
      })
      return new Response(JSON.stringify({
        output: { voice: 'qwen-omni-vc-test-123', target_model: 'qwen3.8-omni-flash-realtime' },
        usage: { count: 1 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }))

    const created = await createAliyunVoice({
      baseUrl: 'https://dashscope.aliyuncs.com',
      apiKey: 'sk-test',
      model: 'qwen3.8-omni-flash-realtime',
    }, {
      audioDataUri: 'data:audio/wav;base64,AA==',
      targetModel: 'qwen3.8-omni-flash-realtime',
      prefix: 'my voice',
    })

    expect(created).toEqual({
      voiceId: 'qwen-omni-vc-test-123',
      targetModel: 'qwen3.8-omni-flash-realtime',
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('https://dashscope.aliyuncs.com/api/v1/services/audio/tts/customization')
    expect(calls[0]?.auth).toBe('Bearer sk-test')
    expect(calls[0]?.body).toMatchObject({
      model: 'qwen-voice-enrollment',
      input: {
        action: 'create',
        target_model: 'qwen3.8-omni-flash-realtime',
        preferred_name: 'myvoice',
        audio: { data: 'data:audio/wav;base64,AA==' },
      },
      parameters: { voice_clone_mode: 'normal' },
    })
    vi.unstubAllGlobals()
  })

  it('reports a rejected enrollment without inventing a voice id', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ code: 'InvalidParameter', message: 'audio too short' }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    )))
    await expect(createAliyunVoice({
      baseUrl: 'https://dashscope.aliyuncs.com',
      apiKey: 'sk-test',
      model: 'qwen3.8-omni-flash-realtime',
    }, {
      audioDataUri: 'data:audio/wav;base64,AA==',
      targetModel: 'qwen3.8-omni-flash-realtime',
      prefix: 'avenlo',
    })).rejects.toThrow(/failed \(400\)/)
    vi.unstubAllGlobals()
  })
})
