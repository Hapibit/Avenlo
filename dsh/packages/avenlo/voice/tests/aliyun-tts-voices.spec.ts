import { expect, it, vi } from 'vitest'
import { ALIYUN_TTS_DEFAULT_VOICE, ALIYUN_TTS_SYSTEM_VOICES, ALIYUN_TTS_VOICE_MODEL, createAliyunTtsVoice } from '../src/aliyun/voices.js'

it('exports fixed cosyvoice-v3-flash model and official system voices', () => {
  expect(ALIYUN_TTS_VOICE_MODEL).toBe('cosyvoice-v3-flash')
  expect(ALIYUN_TTS_SYSTEM_VOICES).toEqual(['longanhuan_v3', 'longanyang', 'longhuhu_v3', 'longanhuan'])
  expect(ALIYUN_TTS_DEFAULT_VOICE).toBe('longanhuan_v3')
})

it('sends voice design and clone to the TTS enrollment API with fixed target', async () => {
  const bodies: unknown[] = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(typeof init?.body === 'string' ? JSON.parse(init.body) : {})
    return new Response(JSON.stringify({ output: { voice_id: 'tts-id', target_model: 'cosyvoice-v3-flash' } }))
  }))
  const config = { baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test', model: 'omni' }
  await createAliyunTtsVoice(config, { kind: 'design', prompt: '温柔的女声', previewText: '大家好，欢迎来到这里，今天我们一起学习新知识。', prefix: 'test' })
  await createAliyunTtsVoice(config, { kind: 'clone', audioDataUri: 'data:audio/wav;base64,AA==', prefix: 'test' })
  expect(bodies[0]).toMatchObject({ model: 'voice-enrollment', input: { action: 'create_voice', target_model: 'cosyvoice-v3-flash', voice_prompt: '温柔的女声' } })
  expect((bodies[1] as { input: { audio: string } }).input.audio).toBe('data:audio/wav;base64,AA==')
  vi.unstubAllGlobals()
})

it('rejects a provider response bound to another model', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ output: { voice_id: 'id', target_model: 'omni' } }))))
  await expect(createAliyunTtsVoice({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test', model: 'omni' }, {
    kind: 'clone', audioDataUri: 'data:audio/wav;base64,AA==', prefix: 'test',
  })).rejects.toThrow(/different target model/)
  vi.unstubAllGlobals()
})

it('does not return oversized preview audio', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ output: { voice_id: 'created', target_model: 'cosyvoice-v3-flash', preview_audio: { response_format: 'wav', data: 'A'.repeat(4 * 1024 * 1024 + 1) } } }))))
  const result = await createAliyunTtsVoice({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test', model: 'omni' }, { kind: 'design', prompt: '温柔', previewText: '123456789012345', prefix: 'a' })
  expect(result.voiceId).toBe('created')
  expect(result.previewAudio).toBeUndefined()
  vi.unstubAllGlobals()
})
