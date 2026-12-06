import { expect, it, vi } from 'vitest'
import { aliyunCustomizationUrl, createAliyunTtsVoice, createAliyunVoice } from '../src/aliyun/voices.js'

it('rejects unsafe destinations before any credential or content is sent', async () => {
  const fetchFake = vi.fn()
  vi.stubGlobal('fetch', fetchFake)
  const invalid = ['http://dashscope.aliyuncs.com', 'ws://dashscope.aliyuncs.com', 'https://evil.test', 'https://dashscope.aliyuncs.com.evil.test', 'https://u:p@dashscope.aliyuncs.com', 'https://dashscope.aliyuncs.com?token=bad', 'https://dashscope.aliyuncs.com/#a', 'https://dashscope.aliyuncs.com/other/api-ws/v1/realtime', 'https://x.cn-beijing.maas.aliyuncs.com:444', 'https://dashscope.aliyuncs.com/api-ws/v1/realtime?model=', 'https://dashscope.aliyuncs.com/api-ws/v1/realtime?model=a&model=b', 'https://dashscope.aliyuncs.com/api-ws/v1/realtime?model=a&key=secret', 'https://dashscope.aliyuncs.com/api/v1?model=a']
  for (const baseUrl of invalid) {
    expect(() => aliyunCustomizationUrl(baseUrl)).toThrow()
    const config = { baseUrl, apiKey: 'SECRET', model: 'omni' }
    await expect(createAliyunVoice(config, { audioDataUri: 'PRIVATE', prefix: 'a', targetModel: 'omni' })).rejects.toThrow()
    await expect(createAliyunTtsVoice(config, { kind: 'design', prompt: 'PRIVATE', previewText: '123456789012345', prefix: 'a' })).rejects.toThrow()
  }
  expect(fetchFake).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
})

it('uses official regional URLs and forbids redirects for clone and design', async () => {
  expect(aliyunCustomizationUrl('wss://work-1.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/realtime')).toBe('https://work-1.ap-southeast-1.maas.aliyuncs.com/api/v1/services/audio/tts/customization')
  expect(aliyunCustomizationUrl('wss://work-1.cn-beijing.maas.aliyuncs.com:443/api-ws/v1/realtime?model=qwen3.8')).toBe('https://work-1.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/customization')
  expect(aliyunCustomizationUrl('https://dashscope.aliyuncs.com/api-ws/v1/inference')).toBe('https://dashscope.aliyuncs.com/api/v1/services/audio/tts/customization')
  expect(aliyunCustomizationUrl('https://dashscope-intl.aliyuncs.com/api/v1')).toBe('https://dashscope-intl.aliyuncs.com/api/v1/services/audio/tts/customization')
  const fetchFake = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({ output: { voice: 'omni', voice_id: 'tts' } })))
  vi.stubGlobal('fetch', fetchFake)
  const config = { baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'SECRET', model: 'omni' }
  await createAliyunVoice(config, { audioDataUri: 'PRIVATE', prefix: 'a', targetModel: 'omni' })
  await createAliyunTtsVoice(config, { kind: 'design', prompt: 'PRIVATE', previewText: '123456789012345', prefix: 'a' })
  expect(fetchFake.mock.calls).toHaveLength(2)
  for (const call of fetchFake.mock.calls) expect(call[1]?.redirect).toBe('error')
  vi.unstubAllGlobals()
})

it('redacts untrusted network and provider failures for both enrollment types', async () => {
  const config = { baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'SECRET', model: 'omni' }
  const clone = () => createAliyunVoice(config, { audioDataUri: 'PRIVATE', prefix: 'a', targetModel: 'omni' })
  const design = () => createAliyunTtsVoice(config, { kind: 'design', prompt: 'PRIVATE', previewText: '123456789012345', prefix: 'a' })
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('SECRET PRIVATE redirect') }))
  for (const operation of [clone, design]) {
    await expect(operation()).rejects.toThrow('Aliyun voice enrollment request failed')
  }
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ message: 'SECRET PRIVATE' }), { status: 400 })))
  for (const operation of [clone, design]) {
    await expect(operation()).rejects.toThrow('Aliyun voice enrollment failed (400)')
  }
  vi.unstubAllGlobals()
})
