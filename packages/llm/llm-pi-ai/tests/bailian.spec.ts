import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { credentialKey, credentialRef } from '@deepseek-ai/dsh-credentials'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import LlmRuntime, { createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '../src/index.ts'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer, textEvents } from './mock-server.ts'

const route = 'aliyun-bailian'
const model = 'qwen-plus'
const sharedBase = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
const singaporeSharedBase = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'
const workspaceBase = 'https://llm-test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const singaporeWorkspaceBase = 'https://llm-test.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'
const credential = credentialRef('DASHSCOPE_API_KEY')
const voiceRecord = credentialKey('avenlo-voice', 'aliyun')
const legacyRecord = credentialKey('dsh-livevoice', 'aliyun')
const fetchOverHttp = globalThis.fetch

const tool = {
  name: 'avenlo_kb_search',
  description: 'Search the workspace knowledge base.',
  parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
}

/** Replays the Chat Completions SSE shape, including a trailing usage-only event. */
const toolEvents = [
  '{"choices":[{"index":0,"delta":{"role":"assistant","content":null},"finish_reason":null}],"usage":null}',
  '{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_search","type":"function","function":{"name":"avenlo_kb_search","arguments":""}}]},"finish_reason":null}],"usage":null}',
  '{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"query\\":\\""}}]},"finish_reason":null}],"usage":null}',
  '{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"设备编号\\"}"}}]},"finish_reason":null}],"usage":null}',
  '{"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":null}',
  '{"choices":[],"usage":{"prompt_tokens":36,"completion_tokens":9,"total_tokens":45}}',
  '[DONE]',
]

let ctx: Context
let root: string

beforeEach(async () => {
  vi.stubEnv('DASHSCOPE_API_KEY', undefined)
  root = await mkdtemp(join(tmpdir(), 'dsh-bailian-'))
  ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LocalCredentialProvider, { path: join(root, '.credentials.yaml'), watch: false })
})

afterEach(async () => {
  await ctx.fiber.dispose()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await closeMockServers()
  await rm(root, { recursive: true, force: true })
})

async function mount(baseURL: string, provider = route): Promise<void> {
  await ctx.plugin(LlmPiAi, { providers: {
    [provider]: {
      api: 'openai-completions',
      apiKeyEnv: 'DASHSCOPE_API_KEY',
      baseURL,
      compat: { supportsStore: false, supportsLongCacheRetention: false },
      models: [{ id: model, name: 'Qwen Plus', contextWindow: 1_000_000 }],
    },
  } })
}

/**
 * Re-route only the known official request into the loopback HTTP fixture.
 * The SDK's method, body, bearer and redirect mode pass through untouched.
 */
function replayOfficialRequest(baseURL: string, serverUrl: string): void {
  vi.stubGlobal('fetch', ((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    expect(url.href).toBe(`${baseURL}/chat/completions`)
    return fetchOverHttp(`${serverUrl}${url.pathname}`, init)
  }) satisfies typeof fetch)
}

describe('Bailian model route', () => {
  it('lists the model with the saved voice key and exchanges a fragmented tool call over Chat Completions', async () => {
    const server = await mockServer([{ events: toolEvents }, { events: textEvents }])
    replayOfficialRequest(sharedBase, server.url)
    await ctx.credentials.modifyRecord(voiceRecord, async () => ({ kind: 'api-key', key: 'test-voice-key' }))
    await mount(sharedBase)

    await expect(ctx.llm.listModels(route)).resolves.toEqual([
      { provider: route, id: model, name: 'Qwen Plus', inputModalities: ['text'] },
    ])
    const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '查资料查到的设备编号是多少？' }] })
    const first = await assemble(ctx, { provider: route, model, messages: [user], tools: [tool] })
    expect(first.finish).toEqual({ kind: 'tool-calls' })
    expect(first.usage).toMatchObject({ inputTokens: 36, outputTokens: 9, totalTokens: 45 })
    expect(first.message.content).toHaveLength(1)
    const call = first.message.content.find(block => block.type === 'tool-call')
    if (call === undefined) throw new Error('Bailian did not return the expected tool call')
    expect(call).toEqual({ type: 'tool-call', id: 'call_search', name: tool.name, arguments: '{"query":"设备编号"}' })
    const toolResult = createToolResultMessage({
      callId: call.id, content: [{ type: 'text', text: '编号 XQ-3917' }], isError: false,
    })
    const next = await assemble(ctx, {
      provider: route, model, messages: [user, first.message, toolResult], tools: [tool], maxTokens: 4096,
    })
    expect(next.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(next.finish).toEqual({ kind: 'stop' })
    expect(server.paths).toEqual(['/compatible-mode/v1/chat/completions', '/compatible-mode/v1/chat/completions'])
    expect(server.headers.map(headers => headers.authorization)).toEqual(['Bearer test-voice-key', 'Bearer test-voice-key'])
    expect(server.requests[0]).toMatchObject({
      model,
      stream: true,
      stream_options: { include_usage: true },
      tools: [{ type: 'function', function: tool }],
    })
    expect(server.requests[0]).not.toHaveProperty('tool_choice')
    expect(server.requests[1]).toMatchObject({
      model,
      max_completion_tokens: 4096,
      tools: [{ type: 'function', function: tool }],
      messages: [
        { role: 'user', content: '查资料查到的设备编号是多少？' },
        { role: 'assistant', tool_calls: [{ id: 'call_search', type: 'function', function: { name: tool.name, arguments: '{"query":"设备编号"}' } }] },
        { role: 'tool', tool_call_id: 'call_search', content: '编号 XQ-3917' },
      ],
    })
  })

  it('keeps named key precedence and uses the existing legacy voice key read-only on a Beijing workspace', async () => {
    const server = await mockServer([{ events: textEvents }, { events: textEvents }, { events: textEvents }])
    replayOfficialRequest(workspaceBase, server.url)
    await ctx.credentials.modifyRecord(legacyRecord, async () => ({ kind: 'api-key', key: 'test-legacy-key' }))
    await mount(workspaceBase)
    const request = { provider: route, model, messages: [] }

    await assemble(ctx, request)
    expect(await ctx.credentials.readRecord(voiceRecord)).toBeUndefined()
    expect(await ctx.credentials.readRecord(legacyRecord)).toEqual({ kind: 'api-key', key: 'test-legacy-key' })
    vi.stubEnv('DASHSCOPE_API_KEY', 'test-environment-key')
    await assemble(ctx, request)
    await ctx.credentials.set(credential, 'test-models-key')
    await assemble(ctx, request)
    expect(server.headers.map(headers => headers.authorization)).toEqual([
      'Bearer test-legacy-key', 'Bearer test-environment-key', 'Bearer test-models-key',
    ])
  })

  it.each([
    singaporeSharedBase,
    `${singaporeWorkspaceBase}/`,
  ])('reuses the saved voice credential on official Singapore endpoint %s', async (baseURL) => {
    const normalized = baseURL.replace(/\/$/u, '')
    const server = await mockServer([{ events: textEvents }])
    replayOfficialRequest(normalized, server.url)
    await ctx.credentials.modifyRecord(voiceRecord, async () => ({ kind: 'api-key', key: 'test-sg-voice-key' }))
    await mount(baseURL)

    await expect(ctx.llm.listModels(route)).resolves.toEqual([
      { provider: route, id: model, name: 'Qwen Plus', inputModalities: ['text'] },
    ])
    const response = await assemble(ctx, { provider: route, model, messages: [] })
    expect(response.finish).toEqual({ kind: 'stop' })
    expect(server.headers.map(headers => headers.authorization)).toEqual(['Bearer test-sg-voice-key'])
  })

  it.each([
    [route, 'https://dashscope.aliyuncs.com.example/compatible-mode/v1'],
    [route, 'https://dashscope-intl.aliyuncs.com.example/compatible-mode/v1'],
    [route, 'https://llm-test.us-east-1.maas.aliyuncs.com/compatible-mode/v1'],
    [route, 'https://-invalid.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'],
    [route, 'http://dashscope.aliyuncs.com/compatible-mode/v1'],
    [route, 'http://dashscope-intl.aliyuncs.com/compatible-mode/v1'],
    [route, 'https://dashscope.aliyuncs.com/another-path'],
    ['user-gateway', sharedBase],
  ])('does not reuse the voice credential for %s at %s', async (provider, baseURL) => {
    const fetch = vi.fn(async () => new Response(null, { status: 500 }))
    vi.stubGlobal('fetch', fetch)
    await ctx.credentials.modifyRecord(voiceRecord, async () => ({ kind: 'api-key', key: 'test-voice-key' }))
    await mount(baseURL, provider)
    await expect(ctx.llm.listModels(provider)).resolves.toEqual([])
    await expect(assemble(ctx, { provider, model, messages: [] })).resolves.toMatchObject({
      finish: { kind: 'error', failure: { code: 'MISSING_CREDENTIAL' } },
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('blocks redirects before the voice credential or question can reach a second host', async () => {
    const redirected = await mockServer([{ events: textEvents }])
    const server = await mockServer([{ status: 307, headers: { location: redirected.url } }])
    replayOfficialRequest(sharedBase, server.url)
    await ctx.credentials.modifyRecord(voiceRecord, async () => ({ kind: 'api-key', key: 'test-voice-key' }))
    await mount(sharedBase)

    const attempt = assemble(ctx, { provider: route, model, messages: [] })
    await expect(attempt).resolves.toMatchObject({ finish: { kind: 'error' } })
    expect(server.paths).toEqual(['/compatible-mode/v1/chat/completions'])
    expect(redirected.paths).toEqual([])
  })

  it('does not use the saved voice key to probe a draft model discovery endpoint', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 500 }))
    vi.stubGlobal('fetch', fetch)
    await ctx.credentials.modifyRecord(voiceRecord, async () => ({ kind: 'api-key', key: 'test-voice-key' }))
    await mount(sharedBase)

    await expect(ctx.llm.discoverModels('llm-pi-ai', {
      provider: route,
      baseURL: 'https://custom.example/v1',
      api: 'openai-completions',
    })).rejects.toMatchObject({ code: 'MISSING_CREDENTIAL' })
    expect(fetch).not.toHaveBeenCalled()
  })
})
