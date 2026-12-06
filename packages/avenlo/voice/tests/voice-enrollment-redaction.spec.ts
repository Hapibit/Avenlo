import { expect, it, vi } from 'vitest'
import { createAliyunTtsVoice } from '../src/aliyun/voices.js'
import { voiceEnrollmentFailure } from '../src/routes.js'

it('does not expose untrusted provider error content', () => {
  const result = JSON.stringify(voiceEnrollmentFailure(new Error('sk-secret data:audio/wav;base64,PRIVATE 声音描述')))
  expect(result).toBe('{"error":"voice enrollment failed","kind":"provider_error"}')
  expect(result).not.toMatch(/sk-secret|PRIVATE|声音描述/)
})

it('keeps an actionable allowlisted provider reason while redacting the response message', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    code: 'InvalidApiKey',
    message: 'sk-secret private upstream request details',
  }), { status: 401 })))
  try {
    const result = await createAliyunTtsVoice({
      baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'synthetic', model: 'fixture',
    }, { kind: 'design', prompt: 'A clear voice', previewText: 'A sufficiently long sentence.', prefix: 'voice' })
      .then(() => undefined, (error: unknown) => voiceEnrollmentFailure(error))
    expect(result).toMatchObject({ code: 'API_KEY_INVALID', upstreamCode: 'InvalidApiKey' })
    expect(JSON.stringify(result)).not.toContain('sk-secret')
  } finally {
    vi.unstubAllGlobals()
  }
})
