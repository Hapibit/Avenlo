import { expect, it } from 'vitest'
import { parseBaseUrl } from '../src/settings.js'
it('accepts only secure official endpoints supported by all voice paths', () => {
  for (const value of ['https://dashscope.aliyuncs.com', 'wss://my-work.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen', 'https://dashscope-intl.aliyuncs.com', 'https://my-work.ap-southeast-1.maas.aliyuncs.com']) expect(parseBaseUrl(value)).toBe(value)
  for (const value of ['http://dashscope.aliyuncs.com', 'https://evil.test', 'https://u:secret@dashscope.aliyuncs.com', 'https://dashscope.aliyuncs.com:444', 'https://dashscope.aliyuncs.com/other', 'https://dashscope.aliyuncs.com?key=secret']) expect(parseBaseUrl(value)).toBeUndefined()
})

it('resolves candidate workspace and region without writing config or reading user credentials', async () => {
  const { resolveAliyunConfigFor } = await import('../src/settings.js')
  const config = await resolveAliyunConfigFor({ get: () => undefined } as never, {}, { workspaceId: 'candidate', region: 'singapore', voiceId: 'old' })
  expect(config.baseUrl).toBe('https://candidate.ap-southeast-1.maas.aliyuncs.com')
  expect(config).toHaveProperty('inferenceBaseUrl', 'https://dashscope-intl.aliyuncs.com')
  expect(config.voiceId).toBe('old')
  expect(config.apiKey).toBe('')
})
