import { expect, it, vi } from 'vitest'
import { queryAliyunTtsVoice } from '../src/aliyun/voices.js'
it('queries model bound review status and rejects missing or mismatched target', async () => {
  const config = { baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test', model: 'omni' }
  const fetchFake = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({ output: { voice_id: 'id', target_model: 'cosyvoice-v3-flash', status: 'DEPLOYING' } })))
  vi.stubGlobal('fetch', fetchFake)
  expect(await queryAliyunTtsVoice(config, 'id')).toBe('DEPLOYING')
  const body = fetchFake.mock.calls[0]?.[1]?.body
  if (typeof body !== 'string') throw new Error('missing status query body')
  expect(JSON.parse(body)).toMatchObject({ model: 'voice-enrollment', input: { action: 'query_voice', voice_id: 'id' } })
  for (const status of ['OK', 'UNDEPLOYED', 'unexpected']) {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ output: { voice_id: 'id', target_model: 'cosyvoice-v3-flash', status } }))))
    expect(await queryAliyunTtsVoice(config, 'id')).toBe(status === 'unexpected' ? 'UNKNOWN' : status)
  }
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ output: { voice_id: 'other', target_model: 'cosyvoice-v3-flash', status: 'OK' } }))))
  await expect(queryAliyunTtsVoice(config, 'id')).rejects.toThrow()
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ output: { voice_id: 'id', target_model: 'wrong', status: 'OK' } }))))
  await expect(queryAliyunTtsVoice(config, 'id')).rejects.toThrow()
  // Real DashScope query_voice responses may omit echoed voice_id or target_model when status is valid.
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ output: { target_model: 'cosyvoice-v3-flash', status: 'OK' } }))))
  expect(await queryAliyunTtsVoice(config, 'id')).toBe('OK')
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ output: { voice_id: 'id', status: 'OK' } }))))
  expect(await queryAliyunTtsVoice(config, 'id')).toBe('OK')
  vi.unstubAllGlobals()
})

it('bounds voice review lookups to six seconds and propagates caller cancellation', async () => {
  const deadline = new AbortController()
  const caller = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
  const fetchFake = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
  }))
  vi.stubGlobal('fetch', fetchFake)
  const config = { baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'fixture', model: 'omni' }
  try {
    const query = queryAliyunTtsVoice(config, 'voice', caller.signal)
    const failure = expect(query).rejects.toThrow('Aliyun voice enrollment request failed')
    expect(timeout).toHaveBeenCalledWith(6_000)
    expect(fetchFake.mock.lastCall?.[1].signal?.aborted).toBe(false)
    caller.abort()
    await failure
    expect(fetchFake.mock.lastCall?.[1].signal?.aborted).toBe(true)
  } finally {
    timeout.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('forwards workspace headers, parses voice_list responses, and prefers inferenceBaseUrl before baseUrl fallback', async () => {
  const calls: Array<{ url: string; workspace: string | null }> = []
  const fetchFake = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    calls.push({ url, workspace: new Headers(init?.headers).get('X-DashScope-WorkSpace') })
    if (calls.length === 1) {
      return new Response(JSON.stringify({ code: 'InvalidWorkspace' }), { status: 404 })
    }
    return new Response(JSON.stringify({
      output: {
        voice_list: [
          { voice_id: 'other-id', target_model: 'cosyvoice-v3-flash', status: 'DEPLOYING' },
          { voice_id: 'custom-voice', target_model: 'cosyvoice-v3-flash', status: 'OK' },
        ],
      },
    }))
  })
  vi.stubGlobal('fetch', fetchFake)
  try {
    const status = await queryAliyunTtsVoice({
      baseUrl: 'https://ws-1.cn-beijing.maas.aliyuncs.com',
      inferenceBaseUrl: 'https://dashscope.aliyuncs.com',
      workspaceId: 'ws-1',
      apiKey: 'fixture-key',
      model: 'omni',
    }, 'custom-voice')
    expect(status).toBe('OK')
    expect(calls).toEqual([
      { url: 'https://dashscope.aliyuncs.com/api/v1/services/audio/tts/customization', workspace: 'ws-1' },
      { url: 'https://ws-1.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/customization', workspace: 'ws-1' },
    ])
  } finally {
    vi.unstubAllGlobals()
  }
})
