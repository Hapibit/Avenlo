import { describe, expect, it } from 'vitest'
import { aliyunRealtimeUrl, aliyunWorkspaceBaseUrl } from '../src/aliyun/protocol.js'

describe('Aliyun workspace endpoint', () => {
  it('builds the workspace-bound realtime URL for Qwen3.8', () => {
    const base = aliyunWorkspaceBaseUrl('ws-abc', 'beijing')
    expect(base).toBe('https://ws-abc.cn-beijing.maas.aliyuncs.com')
    expect(aliyunRealtimeUrl(base, 'qwen3.8-omni-flash-realtime'))
      .toBe('wss://ws-abc.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime')
  })

  it('uses the Singapore host when selected', () => {
    expect(aliyunWorkspaceBaseUrl('ws-abc', 'singapore'))
      .toBe('https://ws-abc.ap-southeast-1.maas.aliyuncs.com')
  })

  it('rejects workspace ids that are not a host label', () => {
    expect(() => aliyunWorkspaceBaseUrl('bad/id')).toThrow()
    expect(() => aliyunWorkspaceBaseUrl('')).toThrow()
  })

  it('enforces the official DashScope/MaaS host and scheme whitelist in aliyunRealtimeUrl', () => {
    expect(aliyunRealtimeUrl('https://dashscope.aliyuncs.com', 'qwen3.8-omni-flash-realtime'))
      .toBe('wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime')
    expect(aliyunRealtimeUrl('https://dashscope-intl.aliyuncs.com', 'qwen3.8-omni-flash-realtime'))
      .toBe('wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime')
    expect(aliyunRealtimeUrl('wss://ws-abc.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/realtime?model=old', 'qwen3.8-omni-flash-realtime'))
      .toBe('wss://ws-abc.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime')

    const rejected = [
      'https://evil.example.com',
      'https://dashscope.aliyuncs.com.evil.example',
      'http://dashscope.aliyuncs.com',
      'ws://dashscope.aliyuncs.com',
      'ws://127.0.0.1:8080',
      'https://user:pass@dashscope.aliyuncs.com',
      'https://dashscope.aliyuncs.com:8443',
      'https://dashscope.aliyuncs.com/other/api-ws/v1/realtime',
      'https://dashscope.aliyuncs.com?token=leak',
      'https://dashscope.aliyuncs.com/#frag',
    ]
    for (const url of rejected) {
      expect(() => aliyunRealtimeUrl(url, 'qwen3.8-omni-flash-realtime'), url).toThrow()
    }
  })
})
