import { EventEmitter } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { AttachmentId, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import {
  BlockAssembler,
  createAssistantMessage,
  createDeveloperMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  LlmAdapter,
  ReasoningEffortId,
  ToolCallId,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { resolveAliyunConfig } from '../src/aliyun/config.js'
import {
  aliyunWorkspaceChatCompletionsUrl,
  canUseSkydiveOmniLlmConfig,
  createSkydiveOmniLlmAdapter,
  SKYDIVE_OMNI_LLM_DEFAULT_MODEL,
  SKYDIVE_OMNI_LLM_PROVIDER,
} from '../src/aliyun/skydive-omni-llm-adapter.js'
import { LiveCallRegistry } from '../src/controller.js'
import { resolveCallReasoningDowngrade } from '../src/controller-reasoning.js'
import { registerVoiceHangupTool } from '../src/hangup-tool.js'
import { LIVE_CALLS_PATH } from '../src/ids.js'
import * as voicePlugin from '../src/index.js'
import type { VoiceProvider, VoiceProviderEvents } from '../src/provider/types.js'
import { clearProviderConfigCache, writeProviderConfig } from '../src/settings.js'
import { createHttpExchange, createTestAgent, provideOwnerAdmission } from './test-doubles.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  clearProviderConfigCache()
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

function sseResponse(frames: readonly string[], headers: Record<string, string> = {}): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream', ...headers },
  })
}

async function collectChunks(iterable: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

function makeImageRef(id: string, mediaType: 'image/jpeg' | 'image/png' = 'image/jpeg'): ImageAttachmentRef {
  return {
    attachmentId: brandString<AttachmentId>(id),
    mediaType,
    bytes: 4,
    width: 1280,
    height: 720,
    name: `${id}.jpg`,
  }
}

function readFetchUrl(input: Parameters<typeof globalThis.fetch>[0]): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
}

function readFetchJsonBody(init: RequestInit | undefined): Record<string, unknown> {
  return JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
}

describe('SkydiveOmniLlmAdapter & Aliyun config fallback', () => {
  it('resolves API key env fallback in priority order DASHSCOPE_API_KEY > AI_DASHSCOPE_API_KEY > QWEN_API_KEY', () => {
    expect(resolveAliyunConfig({
      DASHSCOPE_API_KEY: '  primary-key  ',
      AI_DASHSCOPE_API_KEY: 'ai-key',
      QWEN_API_KEY: 'qwen-key',
    }).apiKey).toBe('primary-key')

    expect(resolveAliyunConfig({
      DASHSCOPE_API_KEY: '   ',
      AI_DASHSCOPE_API_KEY: '  ai-dashscope-key  ',
      QWEN_API_KEY: 'qwen-key',
    }).apiKey).toBe('ai-dashscope-key')

    expect(resolveAliyunConfig({
      QWEN_API_KEY: '  qwen-fallback-key  ',
    }).apiKey).toBe('qwen-fallback-key')

    expect(resolveAliyunConfig({}).apiKey).toBe('')
  })

  it('validates official Model Studio workspace chat completions URLs strictly and gates loopback to tests', () => {
    expect(aliyunWorkspaceChatCompletionsUrl('https://ws-abc123.cn-beijing.maas.aliyuncs.com'))
      .toBe('https://ws-abc123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions')
    expect(aliyunWorkspaceChatCompletionsUrl('https://ws-sg.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/'))
      .toBe('https://ws-sg.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions')

    for (const invalid of [
      '',
      'https://dashscope.aliyuncs.com',
      'https://dashscope-intl.aliyuncs.com',
      'https://evil.example.com',
      'http://ws-abc.cn-beijing.maas.aliyuncs.com',
      'https://user:pass@ws-abc.cn-beijing.maas.aliyuncs.com',
      'https://ws-abc.cn-beijing.maas.aliyuncs.com:8443',
      'https://ws-abc.cn-beijing.maas.aliyuncs.com/?foo=bar',
      'https://ws-abc.cn-beijing.maas.aliyuncs.com/other/path',
      'http://127.0.0.1:9999',
    ]) {
      expect(() => aliyunWorkspaceChatCompletionsUrl(invalid), invalid).toThrow()
    }

    expect(aliyunWorkspaceChatCompletionsUrl('http://127.0.0.1:8787', { allowLoopback: true }))
      .toBe('http://127.0.0.1:8787/compatible-mode/v1/chat/completions')

    expect(canUseSkydiveOmniLlmConfig({
      baseUrl: 'https://ws-abc.cn-beijing.maas.aliyuncs.com',
      apiKey: 'sk-ok',
      model: 'qwen3.8-omni-flash-realtime',
    })).toBe(true)
    expect(canUseSkydiveOmniLlmConfig({
      baseUrl: 'https://dashscope.aliyuncs.com',
      apiKey: 'sk-ok',
      model: 'qwen3.8-omni-flash-realtime',
    })).toBe(false)
    expect(canUseSkydiveOmniLlmConfig({
      baseUrl: 'https://ws-abc.cn-beijing.maas.aliyuncs.com',
      apiKey: '',
      model: 'qwen3.8-omni-flash-realtime',
    })).toBe(false)
  })

  it('declares image input capability in resolveModel/listModels and streams SSE text, tool_calls, multimodal images, and usage', async () => {
    const capturedRequests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = []
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = readFetchUrl(input)
      const headers = new Headers(init?.headers)
      const body = readFetchJsonBody(init)
      capturedRequests.push({ url, headers, body })
      return sseResponse([
        'data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","content":"准备"},"finish_reason":null}]}\n\n',
        'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"点击"},"finish_reason":null}]}\n\n',
        'data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_act_1","type":"function","function":{"name":"avenlo_observe_act","arguments":"{\\"action\\":"}}]},"finish_reason":null}]}\n\n',
        'data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"click\\",\\"x\\":320,\\"y\\":180}"}}]},"finish_reason":null}]}\n\n',
        'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
        'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":150,"completion_tokens":24,"total_tokens":174,"prompt_tokens_details":{"cached_tokens":30}}}\n\n',
        'data: [DONE]\n\n',
      ])
    }

    const userImg = makeImageRef('sha256:userframe1', 'image/jpeg')
    const toolImg = makeImageRef('sha256:toolframe2', 'image/png')
    const offloadedImg = makeImageRef('sha256:offloaded3', 'image/jpeg')
    const attachments = {
      readImageRequest: vi.fn(async (ref: ImageAttachmentRef) => ({
        data: ref.attachmentId === userImg.attachmentId ? new Uint8Array([0xff, 0xd8, 0xff]) : new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        mediaType: ref.mediaType,
      })),
    }

    const adapter = createSkydiveOmniLlmAdapter({
      resolveConfig: () => ({
        baseUrl: 'https://ws-live99.cn-beijing.maas.aliyuncs.com',
        apiKey: 'sk-workspace-secret',
        workspaceId: 'ws-live99',
        model: 'qwen3.8-omni-flash-realtime',
      }),
      resolveAttachments: () => attachments,
      fetch: mockFetch,
    })

    const resolvedModel = await adapter.resolveModel(SKYDIVE_OMNI_LLM_PROVIDER, SKYDIVE_OMNI_LLM_DEFAULT_MODEL)
    expect(resolvedModel.inputModalities).toEqual(['text', 'image'])
    expect(resolvedModel.context?.contextWindow).toBe(1_000_000)
    expect(resolvedModel.defaultMaxTokens).toBe(16_384)
    // Internal Skydive route stays hidden from global GUI/ACP/subagent model pickers.
    expect(await adapter.listModels(SKYDIVE_OMNI_LLM_PROVIDER)).toEqual([])

    const callIdPrior = ToolCallId('call_prior_0')
    const chunks = await collectChunks(adapter.stream({
      provider: SKYDIVE_OMNI_LLM_PROVIDER,
      model: SKYDIVE_OMNI_LLM_DEFAULT_MODEL,
      system: 'Be ultra concise.',
      messages: [
        createUserMessage({
          source: { kind: 'user' },
          content: [
            { type: 'text', text: '点击设置' },
            { type: 'image', attachment: userImg },
            { type: 'image', attachment: offloadedImg, offloaded: true },
          ],
        }),
        createAssistantMessage({
          source: { provider: SKYDIVE_OMNI_LLM_PROVIDER, model: SKYDIVE_OMNI_LLM_DEFAULT_MODEL },
          content: [{ type: 'tool-call', id: callIdPrior, name: 'avenlo_observe_screen', arguments: '{}' }],
        }),
        createToolResultMessage({
          callId: callIdPrior,
          isError: false,
          content: [
            { type: 'text', text: 'screen captured' },
            { type: 'image', attachment: toolImg },
          ],
        }),
      ],
      tools: [{
        name: 'avenlo_observe_act',
        description: 'Act on screen',
        parameters: { type: 'object', properties: { action: { type: 'string' } } },
      }],
    }))

    expect(capturedRequests).toHaveLength(1)
    const req = capturedRequests[0]!
    expect(req.url).toBe('https://ws-live99.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions')
    expect(req.headers.get('authorization')).toBe('Bearer sk-workspace-secret')
    expect(req.headers.get('x-dashscope-workspace')).toBe('ws-live99')
    expect(req.headers.get('user-agent')).toContain('deepseek-harness/')
    expect(req.body).toMatchObject({
      model: 'qwen3.8-omni-flash',
      modalities: ['text'],
      stream: true,
      stream_options: { include_usage: true },
      enable_thinking: false,
    })

    const wireMessages = req.body.messages as Array<Record<string, unknown>>
    expect(wireMessages[0]).toEqual({ role: 'system', content: 'Be ultra concise.' })
    expect(wireMessages[1]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: '点击设置' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/' } },
        { type: 'text', text: '[image omitted to fit request image limits; "sha256:offloaded3.jpg" (sha256:offloaded3).]' },
      ],
    })
    expect(wireMessages[3]).toEqual({ role: 'tool', tool_call_id: 'call_prior_0', content: 'screen captured' })
    expect(wireMessages[4]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Attached image(s) from tool result:' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw==' } },
      ],
    })

    const assembler = new BlockAssembler()
    for (const chunk of chunks) assembler.push(chunk)
    expect(assembler.blocks()).toEqual([
      { type: 'text', text: '准备点击' },
      { type: 'tool-call', id: ToolCallId('call_act_1'), name: 'avenlo_observe_act', arguments: '{"action":"click","x":320,"y":180}' },
    ])
    expect(assembler.usage).toEqual({
      inputTokens: 120,
      outputTokens: 24,
      totalTokens: 174,
      cacheReadTokens: 30,
    })
    expect(assembler.finish).toEqual({ kind: 'tool-calls' })
  })

  it('retries once without enable_thinking when endpoint returns HTTP 400 mentioning enable_thinking, and streams from local HTTP SSE server', async () => {
    const receivedBodies: Array<Record<string, unknown>> = []
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        receivedBodies.push(body)
        if ('enable_thinking' in body) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'Unknown parameter: enable_thinking' } }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(': keepalive\n\n')
        res.write('data: {"id":"local-1","choices":[{"index":0,"delta":{"content":"好了"},"finish_reason":"stop"}]}\n\n')
        res.write('data: {"id":"local-1","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\n')
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    cleanups.push(() => new Promise<void>((resolve) => { server.close(() => { resolve() }) }))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Expected TCP address')

    const adapter = createSkydiveOmniLlmAdapter({
      allowLoopback: true,
      resolveConfig: () => ({
        baseUrl: `http://127.0.0.1:${String(address.port)}`,
        apiKey: 'sk-local-test',
        model: 'qwen3.8-omni-flash-realtime',
      }),
    })

    const chunks = await collectChunks(adapter.stream({
      provider: SKYDIVE_OMNI_LLM_PROVIDER,
      model: SKYDIVE_OMNI_LLM_DEFAULT_MODEL,
      messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '测试' }] })],
    }))
    expect(receivedBodies).toHaveLength(2)
    expect(receivedBodies[0]?.enable_thinking).toBe(false)
    expect('enable_thinking' in (receivedBodies[1] ?? {})).toBe(false)
    const assembler = new BlockAssembler()
    for (const chunk of chunks) assembler.push(chunk)
    expect(assembler.blocks()).toEqual([{ type: 'text', text: '好了' }])
    expect(assembler.finish).toEqual({ kind: 'stop' })
  })

  it('routes Skydive agent/request to avenlo-aliyun-omni / qwen3.8-omni-flash when configured, restores after hangup, and falls back when unconfigured', async () => {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-skydive-route-'))
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('DASHSCOPE_API_KEY', '')
    vi.stubEnv('AI_DASHSCOPE_API_KEY', 'sk-skydive-omni-test')
    vi.stubEnv('QWEN_API_KEY', '')
    vi.stubEnv('DASHSCOPE_WORKSPACE_ID', 'ws-route-test')
    clearProviderConfigCache()

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })

    const deepseekRequests: GenerateOptions[] = []
    ctx.llm.registerAdapter(['deepseek'], new (class extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({
          provider,
          id: model,
          name: model,
          context: { contextWindow: 8192 },
          reasoning: {
            efforts: [
              { id: ReasoningEffortId('off'), name: 'Off' },
              { id: ReasoningEffortId('low'), name: 'Low' },
              { id: ReasoningEffortId('high'), name: 'High' },
            ],
            defaultEffort: ReasoningEffortId('high'),
          },
        })
      }
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        deepseekRequests.push(options)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'deepseek-reply' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    })())

    const omniRequests: Array<{ url: string; model: unknown }> = []
    const omniAdapter = createSkydiveOmniLlmAdapter({
      resolveConfig: () => resolveAliyunConfig(process.env),
      fetch: async (input, init) => {
        const body = readFetchJsonBody(init)
        omniRequests.push({ url: readFetchUrl(input), model: body.model })
        return sseResponse([
          'data: {"id":"o1","choices":[{"index":0,"delta":{"content":"好了"},"finish_reason":"stop"}]}\n\n',
          'data: {"id":"o1","choices":[],"usage":{"prompt_tokens":20,"completion_tokens":2,"total_tokens":22}}\n\n',
          'data: [DONE]\n\n',
        ])
      },
    })
    ctx.llm.registerAdapter([SKYDIVE_OMNI_LLM_PROVIDER], omniAdapter)

    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('skydive-route-sess'), { provider: 'deepseek', model: 'deepseek-reasoner' })
    agent.model.select({ provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: ReasoningEffortId('high') })
    const disposeSelection = installModelSelection(agent.ctx)
    cleanups.push(() => { disposeSelection() })

    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async () => ({
        kind: 'aliyun',
        callId: 'call-route',
        transport: 'aliyun-websocket',
        sessionOwned: false,
        connect: async () => {},
        send: async () => {},
        sendAudio: async () => {},
        cancelSpeech: async () => {},
        close: async () => {},
      }),
    }
    const registry = new LiveCallRegistry(() => agent, { aliyun: provider, ctx })

    // 1. Active Skydive call with Aliyun workspace + AI_DASHSCOPE_API_KEY routes strictly to avenlo-aliyun-omni / qwen3.8-omni-flash!
    const skydiveCall = await registry.start({ sessionId: 'skydive-route-sess', skydive: true })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: '打开记事本' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(omniRequests).toHaveLength(1)
    expect(omniRequests[0]).toEqual({
      url: 'https://ws-route-test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions',
      model: 'qwen3.8-omni-flash',
    })
    expect(deepseekRequests).toHaveLength(0)

    // 2. After Skydive hangup, subsequent turns cleanly return to inherited DeepSeek model + high reasoningEffort.
    await skydiveCall.close()
    agent.followup(createUserMessage({ content: [{ type: 'text', text: '普通文字对话' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(deepseekRequests).toHaveLength(1)
    expect(deepseekRequests[0]?.provider).toBe('deepseek')
    expect(deepseekRequests[0]?.reasoningEffort).toBe(ReasoningEffortId('high'))

    // 3. When Aliyun workspace/key is NOT configured during Skydive, fall back cleanly to inherited DeepSeek.
    vi.stubEnv('AI_DASHSCOPE_API_KEY', '')
    vi.stubEnv('DASHSCOPE_WORKSPACE_ID', '')
    const fallbackCall = await registry.start({ sessionId: 'skydive-route-sess', skydive: true })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: '回退测试' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    await fallbackCall.close()
    expect(omniRequests).toHaveLength(1)
    expect(deepseekRequests).toHaveLength(2)
    expect(deepseekRequests[1]?.provider).toBe('deepseek')
    expect(deepseekRequests[1]?.reasoningEffort).toBe(ReasoningEffortId('low'))
  })

  it('registers avenlo-aliyun-omni on ctx.llm when avenlo-voice plugin applies and cleans up on dispose', async () => {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-voice-llm-reg-'))
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
    vi.stubEnv('DSH_HOME', home)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    provideOwnerAdmission(ctx)
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    if (ctx.get('commands') === undefined) ctx.provide('commands', { register: () => () => {} } as never)
    if (ctx.get('sessions') === undefined) ctx.provide('sessions', {} as never)

    const fiber = await ctx.plugin(voicePlugin)
    expect(ctx.llm.listProviders().some(p => p.id === SKYDIVE_OMNI_LLM_PROVIDER)).toBe(true)
    const info = await ctx.llm.resolveModelInfo(SKYDIVE_OMNI_LLM_PROVIDER, SKYDIVE_OMNI_LLM_DEFAULT_MODEL)
    expect(info.inputModalities).toEqual(['text', 'image'])

    await fiber.dispose()
    expect(ctx.llm.listProviders().some(p => p.id === SKYDIVE_OMNI_LLM_PROVIDER)).toBe(false)
  })

  it('handles TCP-split SSE chunks, multi-tool-call deltas, AbortSignal cancellation, and error mapping without leaking secrets', async () => {
    const secret = 'sk-never-leak-this-secret-999'
    // 1. Split UTF-8 / JSON SSE frames across arbitrary tiny byte slices + two parallel tool calls.
    const rawSse = [
      'data: ' + JSON.stringify({
        id: 'm1',
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'tool_one', arguments: '{"k":' } }] },
          finish_reason: null,
        }],
      }) + '\r\n\r\n',
      'data: ' + JSON.stringify({
        id: 'm1',
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'tool_two', arguments: '{"n":' } }] },
          finish_reason: null,
        }],
      }) + '\r\n\r\n',
      'data: ' + JSON.stringify({
        id: 'm1',
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { arguments: '"你好"}' } }] },
          finish_reason: null,
        }],
      }) + '\r\n\r\n',
      'data: ' + JSON.stringify({
        id: 'm1',
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: 1, function: { arguments: '2}' } }] },
          finish_reason: null,
        }],
      }) + '\r\n\r\n',
      'data: {"id":"m1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\r\n\r\n',
      'data: [DONE]\r\n\r\n',
    ].join('')
    const encoded = new TextEncoder().encode(rawSse)
    const splitAdapter = createSkydiveOmniLlmAdapter({
      resolveConfig: () => ({
        baseUrl: 'https://ws-split.cn-beijing.maas.aliyuncs.com',
        apiKey: secret,
        model: 'qwen3.8-omni-flash-realtime',
      }),
      fetch: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          for (let offset = 0; offset < encoded.byteLength; offset += 7) {
            controller.enqueue(encoded.subarray(offset, Math.min(offset + 7, encoded.byteLength)))
          }
          controller.close()
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    })

    const splitChunks = await collectChunks(splitAdapter.stream({
      provider: SKYDIVE_OMNI_LLM_PROVIDER,
      model: SKYDIVE_OMNI_LLM_DEFAULT_MODEL,
      messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '并行调用' }] })],
    }))
    const asm = new BlockAssembler()
    for (const chunk of splitChunks) asm.push(chunk)
    expect(asm.blocks()).toEqual([
      { type: 'tool-call', id: ToolCallId('call_a'), name: 'tool_one', arguments: '{"k":"你好"}' },
      { type: 'tool-call', id: ToolCallId('call_b'), name: 'tool_two', arguments: '{"n":2}' },
    ])
    expect(asm.finish).toEqual({ kind: 'tool-calls' })

    // 2. AbortSignal cancels mid-stream cleanly via LlmRuntime normalization.
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    const abortCtrl = new AbortController()
    const abortAdapter = createSkydiveOmniLlmAdapter({
      resolveConfig: () => ({
        baseUrl: 'https://ws-abort.cn-beijing.maas.aliyuncs.com',
        apiKey: secret,
        model: 'qwen3.8-omni-flash-realtime',
      }),
      fetch: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(
            'data: {"id":"ab1","choices":[{"index":0,"delta":{"content":"开始"},"finish_reason":null}]}\n\n',
          ))
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    })
    ctx.llm.registerAdapter(['avenlo-test-abort'], abortAdapter)
    const abortChunks: StreamChunk[] = []
    for await (const chunk of ctx.llm.stream({
      provider: 'avenlo-test-abort',
      model: SKYDIVE_OMNI_LLM_DEFAULT_MODEL,
      messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '中断' }] })],
      signal: abortCtrl.signal,
    })) {
      abortChunks.push(chunk)
      if (chunk.type === 'text-delta') abortCtrl.abort()
    }
    expect(abortChunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })

    // 3. HTTP 429 + Retry-After maps to RATE_LIMIT with providerRetryAfterMs and never echoes API key.
    const errAdapter = createSkydiveOmniLlmAdapter({
      resolveConfig: () => ({
        baseUrl: 'https://ws-err.cn-beijing.maas.aliyuncs.com',
        apiKey: secret,
        model: 'qwen3.8-omni-flash-realtime',
      }),
      fetch: async () => new Response(
        JSON.stringify({ error: { message: 'Rate limit exceeded', code: 'Throttling' } }),
        { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '3', 'x-request-id': 'req-429' } },
      ),
    })
    ctx.llm.registerAdapter(['avenlo-test-err'], errAdapter)
    const errChunks = await collectChunks(ctx.llm.stream({
      provider: 'avenlo-test-err',
      model: SKYDIVE_OMNI_LLM_DEFAULT_MODEL,
      messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '限流' }] })],
    }))
    const terminal = errChunks.at(-1)
    expect(terminal).toMatchObject({
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          code: 'RATE_LIMIT',
          status: 429,
          providerRetryAfterMs: 3000,
          requestId: 'req-429',
        },
      },
    })
    expect(JSON.stringify(terminal)).not.toContain(secret)

    // 4. HTTP 401 and SSE in-band errors that echo secrets must redact exact key, Bearer token, and sk-* tokens.
    const authEchoAdapter = createSkydiveOmniLlmAdapter({
      resolveConfig: () => ({
        baseUrl: 'https://ws-auth.cn-beijing.maas.aliyuncs.com',
        apiKey: secret,
        model: 'qwen3.8-omni-flash-realtime',
      }),
      fetch: async () => new Response(
        JSON.stringify({
          error: {
            message: `Incorrect API key provided: ${secret} (Bearer sk-otherbearer999999)`,
            code: 'invalid_api_key',
          },
        }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      ),
    })
    ctx.llm.registerAdapter(['avenlo-test-auth-echo'], authEchoAdapter)
    const authChunks = await collectChunks(ctx.llm.stream({
      provider: 'avenlo-test-auth-echo',
      model: SKYDIVE_OMNI_LLM_DEFAULT_MODEL,
      messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '鉴权' }] })],
    }))
    const authTerminal = authChunks.at(-1)
    expect(authTerminal).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', status: 401 } } })
    const authSerialized = JSON.stringify(authTerminal)
    expect(authSerialized).not.toContain(secret)
    expect(authSerialized).not.toContain('sk-otherbearer999999')
    expect(authSerialized).toContain('[REDACTED]')

    const sseEchoAdapter = createSkydiveOmniLlmAdapter({
      resolveConfig: () => ({
        baseUrl: 'https://ws-sse-err.cn-beijing.maas.aliyuncs.com',
        apiKey: secret,
        model: 'qwen3.8-omni-flash-realtime',
      }),
      fetch: async () => sseResponse([
        'data: ' + JSON.stringify({
          error: { message: `Invalid token ${secret} with sk-leakedinline123456`, code: 'InvalidApiKey' },
        }) + '\n\n',
      ]),
    })
    ctx.llm.registerAdapter(['avenlo-test-sse-echo'], sseEchoAdapter)
    const sseErrChunks = await collectChunks(ctx.llm.stream({
      provider: 'avenlo-test-sse-echo',
      model: SKYDIVE_OMNI_LLM_DEFAULT_MODEL,
      messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '流错误' }] })],
    }))
    const sseSerialized = JSON.stringify(sseErrChunks.at(-1))
    expect(sseSerialized).not.toContain(secret)
    expect(sseSerialized).not.toContain('sk-leakedinline123456')
    expect(sseSerialized).toContain('[REDACTED]')
  })

  it('folds mid-history system messages to index 0, maps developer to user, and falls back to readImage', async () => {
    const capturedBodies: Array<Record<string, unknown>> = []
    const imgRef = makeImageRef('sha256:fallbackimg1', 'image/png')
    const projectionErr = Object.assign(new Error('projection unsupported'), { code: 'ATTACHMENT_PROJECTION_UNSUPPORTED' })
    const attachments = {
      readImageRequest: vi.fn(async () => { throw projectionErr }),
      readImage: vi.fn(async (ref: ImageAttachmentRef) => ({
        data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        ref,
      })),
    }

    const adapter = createSkydiveOmniLlmAdapter({
      resolveConfig: () => ({
        baseUrl: 'https://ws-fold.cn-beijing.maas.aliyuncs.com',
        apiKey: 'sk-fold-test-key',
        model: 'qwen3.8-omni-flash-realtime',
      }),
      resolveAttachments: () => attachments,
      fetch: async (_input, init) => {
        capturedBodies.push(readFetchJsonBody(init))
        return sseResponse([
          'data: {"id":"f1","choices":[{"index":0,"delta":{"content":"好了"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      },
    })

    const chunks = await collectChunks(adapter.stream({
      provider: SKYDIVE_OMNI_LLM_PROVIDER,
      model: SKYDIVE_OMNI_LLM_DEFAULT_MODEL,
      system: 'Base sys',
      messages: [
        createSystemMessage('Old history sys'),
        createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '第一轮' }] }),
        createAssistantMessage({
          source: { provider: 'deepseek', model: 'deepseek-reasoner' },
          content: [{ type: 'text', text: '收到' }],
        }),
        createSystemMessage('Updated mid-history sys'),
        createDeveloperMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Developer context note' }],
        }),
        createUserMessage({
          source: { kind: 'user' },
          content: [
            { type: 'text', text: '看截图' },
            { type: 'image', attachment: imgRef },
          ],
        }),
      ],
    }))

    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    expect(attachments.readImageRequest).toHaveBeenCalledTimes(1)
    expect(attachments.readImage).toHaveBeenCalledTimes(1)

    const wireMessages = (capturedBodies[0]?.messages ?? []) as Array<Record<string, unknown>>
    const systemIndices = wireMessages
      .map((msg, idx) => (msg.role === 'system' ? idx : -1))
      .filter(idx => idx >= 0)
    expect(systemIndices).toEqual([0])
    expect(wireMessages[0]).toEqual({ role: 'system', content: 'Updated mid-history sys' })
    expect(wireMessages[3]).toEqual({ role: 'user', content: 'Developer context note' })
    expect(wireMessages[4]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: '看截图' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw==' } },
      ],
    })
  })

  it('keeps only the latest non-empty historical role:system message instead of concatenating superseded snapshots', async () => {
    const capturedBodies: Array<Record<string, unknown>> = []
    const adapter = createSkydiveOmniLlmAdapter({
      resolveConfig: () => ({
        baseUrl: 'https://ws-sysorder.cn-beijing.maas.aliyuncs.com',
        apiKey: 'sk-sysorder-key',
        model: 'qwen3.8-omni-flash-realtime',
      }),
      fetch: async (_input, init) => {
        capturedBodies.push(readFetchJsonBody(init))
        return sseResponse([
          'data: {"id":"so1","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      },
    })

    // 1. With options.system + multiple historical system messages + trailing blank system message
    const chunks = await collectChunks(adapter.stream({
      provider: SKYDIVE_OMNI_LLM_PROVIDER,
      model: SKYDIVE_OMNI_LLM_DEFAULT_MODEL,
      system: 'BASE_SYSTEM_RULE',
      messages: [
        createSystemMessage('LEADING_RULE_A'),
        createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'turn 1' }] }),
        createSystemMessage('MID_RULE_B'),
        createAssistantMessage({
          source: { provider: SKYDIVE_OMNI_LLM_PROVIDER, model: SKYDIVE_OMNI_LLM_DEFAULT_MODEL },
          content: [{ type: 'text', text: 'ack' }],
        }),
        createSystemMessage('MID_RULE_C'),
        createSystemMessage('   '),
        createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'turn 2' }] }),
      ],
    }))

    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    const wireMessages = (capturedBodies[0]?.messages ?? []) as Array<Record<string, unknown>>
    expect(wireMessages.filter(m => m.role === 'system')).toHaveLength(1)
    expect(wireMessages[0]).toEqual({
      role: 'system',
      content: 'MID_RULE_C',
    })

    // 2. Without options.system (standard session projection path): keeps ONLY the latest non-empty system snapshot
    const chunks2 = await collectChunks(adapter.stream({
      provider: SKYDIVE_OMNI_LLM_PROVIDER,
      model: SKYDIVE_OMNI_LLM_DEFAULT_MODEL,
      messages: [
        createSystemMessage('SNAPSHOT_V1'),
        createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'turn 1' }] }),
        createSystemMessage('SNAPSHOT_V2'),
        createSystemMessage(''),
        createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'turn 2' }] }),
      ],
    }))
    expect(chunks2.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    const wireMessages2 = (capturedBodies[1]?.messages ?? []) as Array<Record<string, unknown>>
    expect(wireMessages2.filter(m => m.role === 'system')).toHaveLength(1)
    expect(wireMessages2[0]).toEqual({
      role: 'system',
      content: 'SNAPSHOT_V2',
    })
  })

  it('emits observable console.warn diagnostics (without leaking secrets) when Skydive Omni config is unavailable or throws', async () => {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-skydive-warn-'))
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('DASHSCOPE_API_KEY', '')
    vi.stubEnv('AI_DASHSCOPE_API_KEY', '')
    vi.stubEnv('QWEN_API_KEY', '')
    vi.stubEnv('DASHSCOPE_WORKSPACE_ID', '')
    vi.stubEnv('DASHSCOPE_BASE_URL', '')
    clearProviderConfigCache()

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    ctx.llm.registerAdapter(['deepseek'], new (class extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({
          provider, id: model, name: model, context: { contextWindow: 8192 },
          reasoning: {
            efforts: [{ id: ReasoningEffortId('off'), name: 'Off' }, { id: ReasoningEffortId('high'), name: 'High' }],
            defaultEffort: ReasoningEffortId('high'),
          },
        })
      }
      override async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    })())
    ctx.llm.registerAdapter([SKYDIVE_OMNI_LLM_PROVIDER], createSkydiveOmniLlmAdapter({
      resolveConfig: () => resolveAliyunConfig(process.env),
    }))
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('skydive-warn-sess'), { provider: 'deepseek', model: 'deepseek-reasoner' })
    const baseOpts = {
      hostCtx: ctx,
      agent,
      sessionId: 'skydive-warn-sess',
      skydive: true,
      isClosed: () => false,
      turn: 1,
      step: 1,
      modelSelection: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: ReasoningEffortId('high') },
      signal: new AbortController().signal,
      decision: { kind: 'enter' as const, messages: [] },
    }

    // 1. Missing API key -> warns clearly and falls back to DeepSeek with downgraded ephemeral effort.
    const resMissingKey = await resolveCallReasoningDowngrade(baseOpts)
    expect(resMissingKey).toMatchObject({
      kind: 'enter',
      ephemeralEffort: {
        effort: ReasoningEffortId('off'),
        reason: 'skydive-low-latency',
        preserveExplicitEffort: false,
      },
    })
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Skydive Omni LLM unavailable'),
      expect.stringContaining('missing Aliyun API key'),
      'deepseek',
      'deepseek-reasoner',
    )

    // 2. Non-workspace endpoint with key present -> warns with workspace requirement without leaking key.
    warnSpy.mockClear()
    const secretKey = 'sk-never-log-this-fallback-key'
    vi.stubEnv('DASHSCOPE_API_KEY', secretKey)
    vi.stubEnv('DASHSCOPE_BASE_URL', 'https://dashscope.aliyuncs.com')
    const resBadUrl = await resolveCallReasoningDowngrade(baseOpts)
    expect(resBadUrl).toMatchObject({
      kind: 'enter',
      ephemeralEffort: {
        effort: ReasoningEffortId('off'),
        reason: 'skydive-low-latency',
        preserveExplicitEffort: false,
      },
    })
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warnSpy.mock.calls)).toContain('official Model Studio workspace endpoint')
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(secretKey)

    // 3. resolveAliyunConfigFor throwing -> warns with redacted error message and falls back cleanly.
    warnSpy.mockClear()
    vi.stubEnv('DASHSCOPE_API_KEY', '')
    const throwingCtx = new Context()
    cleanups.push(() => throwingCtx.fiber.dispose())
    throwingCtx.provide('llm', ctx.llm)
    throwingCtx.provide('credentials', {
      get: async () => { throw new Error(`credential store offline for ${secretKey}`) },
      resolve: async () => { throw new Error(`credential store offline for ${secretKey}`) },
    } as never)
    const resThrow = await resolveCallReasoningDowngrade({ ...baseOpts, hostCtx: throwingCtx })
    expect(resThrow).toMatchObject({
      kind: 'enter',
      ephemeralEffort: {
        effort: ReasoningEffortId('off'),
        reason: 'skydive-low-latency',
        preserveExplicitEffort: false,
      },
    })
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warnSpy.mock.calls)).toContain('Skydive Omni LLM routing failed')
    expect(JSON.stringify(warnSpy.mock.calls)).toContain('credential store offline')
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(secretKey)
  })

  it('toggles enable_thinking based on reasoningEffort and runs single-model sessionOwned Skydive with Turn-1 frame, silent tool ack, and spoken Q&A', async () => {
    // 1. Selective enable_thinking on qwen3.8-omni-flash
    const thinkingFlags: unknown[] = []
    const thinkingAdapter = createSkydiveOmniLlmAdapter({
      resolveConfig: () => ({
        baseUrl: 'https://ws-think.cn-beijing.maas.aliyuncs.com',
        apiKey: 'sk-think-test',
        model: SKYDIVE_OMNI_LLM_DEFAULT_MODEL,
      }),
      fetch: async (_input, init) => {
        thinkingFlags.push(readFetchJsonBody(init).enable_thinking)
        return sseResponse([
          'data: {"id":"t1","choices":[{"index":0,"delta":{"content":"好了"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      },
    })
    for (const effort of [undefined, ReasoningEffortId('off'), ReasoningEffortId('high')] as const) {
      await collectChunks(thinkingAdapter.stream({
        provider: SKYDIVE_OMNI_LLM_PROVIDER,
        model: SKYDIVE_OMNI_LLM_DEFAULT_MODEL,
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
        messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '测试' }] })],
      }))
    }
    expect(thinkingFlags).toEqual([false, false, true])

    // 2. End-to-end single-model sessionOwned Skydive call:
    //    ASR -> prefetched Turn-1 screenshot + UIA -> qwen3.8-omni-flash -> silent routine tool reply / spoken Q&A
    const home = await mkdtemp(join(tmpdir(), 'avenlo-skydive-single-model-'))
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('DASHSCOPE_API_KEY', 'sk-single-model-test')
    vi.stubEnv('DASHSCOPE_WORKSPACE_ID', 'ws-single-model')
    clearProviderConfigCache()

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    ctx.llm.registerAdapter(['deepseek'], new (class extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 8192 } })
      }
      override async *stream(): AsyncIterable<StreamChunk> {
        throw new Error('DeepSeek must not be invoked during single-model Skydive')
      }
    })())

    let turnNumber = 0
    const receivedBodies: Array<Record<string, unknown>> = []
    const imgRef = makeImageRef('sha256:turn1screen', 'image/jpeg')
    ctx.llm.registerAdapter([SKYDIVE_OMNI_LLM_PROVIDER], createSkydiveOmniLlmAdapter({
      resolveConfig: () => resolveAliyunConfig(process.env),
      resolveAttachments: () => ({
        readImageRequest: async () => ({ data: new Uint8Array([0xff, 0xd8, 0xff]), mediaType: 'image/jpeg' }),
      }),
      fetch: async (_input, init) => {
        receivedBodies.push(readFetchJsonBody(init))
        turnNumber += 1
        if (turnNumber === 1) {
          return sseResponse([
            'data: {"id":"sm-1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_click_1","type":"function","function":{"name":"mock_skydive_act","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        }
        if (turnNumber === 2) {
          return sseResponse([
            'data: {"id":"sm-2","choices":[{"index":0,"delta":{"content":"好了"},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        }
        return sseResponse([
          'data: {"id":"sm-3","choices":[{"index":0,"delta":{"content":"左上角显示网络已断开，要不要重连？"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      },
    }))
    ctx.tools.register({
      name: 'mock_skydive_act',
      description: 'Mock desktop click',
      parameters: { type: 'object', properties: {} },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
        render: () => [{ type: 'text', text: 'clicked' }],
      },
      execute: async () => ({ ok: true }),
    })
    const captureInitialFrame = vi.fn(async () => ({
      attachment: imgRef,
      width: 1280,
      height: 720,
      capturedAtMs: Date.now(),
      activeWindow: { processName: 'Code.exe', title: 'Avenlo' },
      elementsText: 'e1 [Button] "设置"',
    }))
    const pulseKey: string = 'avenloDesktopPulse'
    ctx.provide(pulseKey, {
      beginSkydiveCall: vi.fn(),
      prewarmSkydivePerception: vi.fn(),
      captureSkydiveInitialFrame: captureInitialFrame,
      isSkydiveTerseSpeechActive: () => true,
      currentSkydiveControlEpoch: () => 1,
      releaseSkydiveLease: vi.fn(),
    })

    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('skydive-single-sess'), { provider: 'deepseek', model: 'deepseek-chat' })
    const spokenTexts: string[] = []
    let providerEvents!: Parameters<VoiceProvider['start']>[1]
    const provider: VoiceProvider = {
      kind: 'aliyun',
      sessionOwned: true,
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, events) => {
        providerEvents = events
        return {
          kind: 'aliyun',
          callId: 'call-single-model',
          transport: 'aliyun-websocket',
          sessionOwned: true,
          connect: async () => { events.onEvent({ type: 'session.started', session: { id: 'call-single-model' } }) },
          send: async () => {},
          sendAudio: async () => {},
          speak: async (text) => { spokenTexts.push(text) },
          speakSegment: async (text) => { if (text) spokenTexts.push(text) },
          finishSpeech: async () => {},
          cancelSpeech: async () => {},
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => agent, { aliyun: provider, ctx, turnSettleMs: 0 })
    const call = await registry.start({ sessionId: 'skydive-single-sess', skydive: true })
    try {
      // Turn 1: Action command -> prefetches Turn-1 screenshot + UIA -> qwen3.8-omni-flash tool call -> "好了" stays silent!
      providerEvents.onEvent({ type: 'user.speech.started', itemId: 'seg-1' })
      providerEvents.onFinalTranscript?.('seg-1', '点击设置')
      await new Promise<void>(resolve => setTimeout(resolve, 25))
      await agent.whenIdle()
      expect(captureInitialFrame).toHaveBeenCalledTimes(1)
      expect(receivedBodies).toHaveLength(2)
      expect(receivedBodies[0]?.model).toBe('qwen3.8-omni-flash')
      const turn1WireMessages = receivedBodies[0]?.messages as Array<{ role?: string; content?: unknown }>
      const userTurn1 = turn1WireMessages.find(m => m.role === 'user')
      expect(Array.isArray(userTurn1?.content)).toBe(true)
      expect(JSON.stringify(userTurn1?.content)).toContain('data:image/jpeg;base64,/9j/')
      expect(JSON.stringify(userTurn1?.content)).toContain('e1 [Button]')
      expect(spokenTexts).toEqual([])

      // Turn 2: Screen Q&A -> qwen3.8-omni-flash answers directly -> spoken concisely via TTS!
      providerEvents.onEvent({ type: 'user.speech.started', itemId: 'seg-2' })
      providerEvents.onFinalTranscript?.('seg-2', '左上角写的什么错误')
      await new Promise<void>(resolve => setTimeout(resolve, 25))
      await agent.whenIdle()
      expect(receivedBodies).toHaveLength(3)
      expect(spokenTexts).toEqual(['左上角显示网络已断开，要不要重连？'])
    } finally {
      await call.close()
    }
  })

  it('recovers promptly from noise finals, preserves buffered commands on silent noise bursts, and flushes deferredAgentDispatch without onSpeechStopped', async () => {
    vi.useFakeTimers()
    try {
      const makeSessionOwnedRig = async (opts: {
        readonly turnSettleMs: number
        readonly captureSkydiveInitialFrame?: () => Promise<undefined>
      }) => {
        const built = createTestAgent('skydive-no-stopped')
        const hostCtx = new Context()
        const pulseKey: string = 'avenloDesktopPulse'
        hostCtx.provide(pulseKey, {
          beginSkydiveCall: vi.fn(),
          prewarmSkydivePerception: vi.fn(),
          currentSkydiveControlEpoch: () => 1,
          releaseSkydiveLease: vi.fn(),
          ...(opts.captureSkydiveInitialFrame === undefined ? {} : { captureSkydiveInitialFrame: opts.captureSkydiveInitialFrame }),
        })
        let events!: VoiceProviderEvents
        const provider: VoiceProvider = {
          kind: 'aliyun',
          sessionOwned: true,
          status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
          start: async (_input, nextEvents) => {
            events = nextEvents
            return {
              kind: 'aliyun',
              callId: 'call-no-stopped',
              transport: 'aliyun-websocket',
              sessionOwned: true,
              connect: async () => { nextEvents.onEvent({ type: 'session.started', session: { id: 'call-no-stopped' } }) },
              send: async () => {},
              sendAudio: async () => {},
              cancelSpeech: async () => {},
              close: async () => {},
            }
          },
        }
        const registry = new LiveCallRegistry(() => built.agent, {
          aliyun: provider,
          ctx: hostCtx,
          turnSettleMs: opts.turnSettleMs,
          turnContinuationMs: 3_000,
        })
        const call = await registry.start({ sessionId: 'skydive-no-stopped', skydive: true })
        return {
          built,
          events,
          call,
          dispose: async () => {
            await call.close()
            await hostCtx.fiber.dispose()
            await built.ctx.fiber.dispose()
          },
        }
      }

      // 1A. Noise final clears open speech and re-arms Skydive settle (<=60ms) instead of stalling 3,000ms.
      const rigA = await makeSessionOwnedRig({ turnSettleMs: 300 })
      try {
        rigA.events.onEvent({ type: 'user.speech.started', itemId: 's1' })
        rigA.events.onFinalTranscript?.('s1', '点击设置')
        await vi.advanceTimersByTimeAsync(20)
        rigA.events.onEvent({ type: 'user.speech.started', itemId: 's2' })
        await vi.advanceTimersByTimeAsync(50)
        expect(rigA.built.followup).not.toHaveBeenCalled()
        rigA.events.onFinalTranscript?.('s2', '嗯')
        expect(rigA.built.followup).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(100)
        expect(rigA.built.followup).toHaveBeenCalledTimes(1)
        expect(JSON.stringify(rigA.built.followup.mock.calls[0])).toContain('点击设置')
      } finally {
        await rigA.dispose()
      }

      // 1B. Unfinalized noise segment without onSpeechStopped must NOT drop buffered S1 when continuation timer fires.
      const rigB = await makeSessionOwnedRig({ turnSettleMs: 300 })
      try {
        rigB.events.onEvent({ type: 'user.speech.started', itemId: 's1' })
        rigB.events.onFinalTranscript?.('s1', '点击设置')
        await vi.advanceTimersByTimeAsync(20)
        rigB.events.onEvent({ type: 'user.speech.started', itemId: 's2-silent-noise' })
        await vi.advanceTimersByTimeAsync(500)
        expect(rigB.built.followup).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(2_600)
        expect(rigB.built.followup).toHaveBeenCalledTimes(1)
        expect(JSON.stringify(rigB.built.followup.mock.calls[0])).toContain('点击设置')
      } finally {
        await rigB.dispose()
      }

      // 1C. Parked deferredAgentDispatch flushes after bounded 1,200ms silent-speech timer when onSpeechStopped never arrives.
      const gate = Promise.withResolvers<undefined>()
      const rigC = await makeSessionOwnedRig({
        turnSettleMs: 0,
        captureSkydiveInitialFrame: () => gate.promise,
      })
      try {
        rigC.events.onEvent({ type: 'user.speech.started', itemId: 's1' })
        rigC.events.onFinalTranscript?.('s1', '点击设置')
        rigC.events.onEvent({ type: 'user.speech.started', itemId: 's2-noise' })
        gate.resolve(undefined)
        await Promise.resolve()
        await Promise.resolve()
        expect(rigC.built.followup).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1_250)
        await Promise.resolve()
        await Promise.resolve()
        expect(rigC.built.followup).toHaveBeenCalledTimes(1)
        expect(JSON.stringify(rigC.built.followup.mock.calls[0])).toContain('点击设置')
      } finally {
        await rigC.dispose()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts running qwen3.8-omni-flash turn on stop/pause, speaks hangup farewells, preserves active tasks on greetings, and resists pre-tool noise & post-unmute single-packet drops', async () => {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-skydive-harden-'))
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('DASHSCOPE_API_KEY', 'sk-harden-test')
    vi.stubEnv('DASHSCOPE_WORKSPACE_ID', 'ws-harden')
    clearProviderConfigCache()

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })

    let scenario: 'stop' | 'greeting' | 'noise-qa' | 'hangup' | 'unmute' = 'stop'
    let hangupStep = 0
    let stopSignalAborted = false
    let streamStartedGate = Promise.withResolvers<undefined>()
    let releaseStreamGate = Promise.withResolvers<undefined>()
    const encoder = new TextEncoder()

    ctx.llm.registerAdapter([SKYDIVE_OMNI_LLM_PROVIDER], createSkydiveOmniLlmAdapter({
      resolveConfig: () => resolveAliyunConfig(process.env),
      fetch: async (_input, init) => {
        const signal = init?.signal
        if (scenario === 'stop') {
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('data: {"id":"st-1","choices":[{"index":0,"delta":{"content":"正在"},"finish_reason":null}]}\n\n'))
              streamStartedGate.resolve(undefined)
              const onAbort = (): void => {
                stopSignalAborted = true
                try {
                  controller.close()
                } catch (_alreadyClosed) {
                  // Stream controller may already be closed when abort fires; abort flag is already recorded.
                }
              }
              if (signal?.aborted) onAbort()
              else signal?.addEventListener('abort', onAbort, { once: true })
            },
          }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        if (scenario === 'greeting') {
          streamStartedGate.resolve(undefined)
          await releaseStreamGate.promise
          return sseResponse([
            'data: {"id":"gr-1","choices":[{"index":0,"delta":{"content":"设置窗口已经打开，还有两项待确认。"},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        }
        if (scenario === 'noise-qa') {
          streamStartedGate.resolve(undefined)
          await releaseStreamGate.promise
          return sseResponse([
            'data: {"id":"qa-1","choices":[{"index":0,"delta":{"content":"左上角显示网络已断开"},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        }
        if (scenario === 'hangup') {
          hangupStep += 1
          if (hangupStep === 1) {
            return sseResponse([
              'data: {"id":"hu-1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_hu_1","type":"function","function":{"name":"avenlo_voice_hangup","arguments":"{\\"reason\\":\\"user_requested\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
              'data: [DONE]\n\n',
            ])
          }
          return sseResponse([
            'data: {"id":"hu-2","choices":[{"index":0,"delta":{"content":"好的"},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        }
        return sseResponse([
          'data: {"id":"um-1","choices":[{"index":0,"delta":{"content":"单包指令已收到"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      },
    }))

    const interruptForRedirect = vi.fn(() => true)
    const handleSkydivePlayControl = vi.fn(() => ({ handled: true, spokenAck: '已暂停。' }))
    const captureSkydiveInitialFrame = vi.fn(async () => undefined)
    const pulseKey: string = 'avenloDesktopPulse'
    ctx.provide(pulseKey, {
      beginSkydiveCall: vi.fn(),
      prewarmSkydivePerception: vi.fn(),
      interruptForRedirect,
      handleSkydivePlayControl,
      captureSkydiveInitialFrame,
      isSkydiveTerseSpeechActive: () => true,
      currentSkydiveControlEpoch: () => 1,
      releaseSkydiveLease: vi.fn(),
    })

    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('skydive-harden-sess'), { provider: 'deepseek', model: 'deepseek-chat' })
    const spokenTexts: string[] = []
    const cancelSpeech = vi.fn(async () => {})
    let providerEvents!: VoiceProviderEvents
    const provider: VoiceProvider = {
      kind: 'aliyun',
      sessionOwned: true,
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, events) => {
        providerEvents = events
        return {
          kind: 'aliyun',
          callId: 'call-harden',
          transport: 'aliyun-websocket',
          sessionOwned: true,
          connect: async () => { events.onEvent({ type: 'session.started', session: { id: 'call-harden' } }) },
          send: async () => {},
          sendAudio: async () => {},
          speak: async (text) => { spokenTexts.push(text) },
          speakSegment: async (text) => { if (text) spokenTexts.push(text) },
          finishSpeech: async () => {},
          cancelSpeech,
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => agent, { aliyun: provider, ctx, turnSettleMs: 0 })
    const disposeHangupTool = registerVoiceHangupTool({
      agent,
      isCallActive: () => registry.hasActiveCall(agent.session.id),
      isSkydiveCall: () => registry.isSkydiveCall(agent.session.id),
      requestHangup: (params) => { registry.requestToolHangup(agent.session.id, params) },
    })
    cleanups.push(() => { disposeHangupTool() })
    const call = await registry.start({ sessionId: 'skydive-harden-sess', skydive: true })
    try {
      // Bug 3: "停" aborts running qwen3.8-omni-flash Agent turn and interrupts desktop control immediately.
      scenario = 'stop'
      streamStartedGate = Promise.withResolvers<undefined>()
      providerEvents.onEvent({ type: 'user.speech.started', itemId: 's-run-1' })
      providerEvents.onFinalTranscript?.('s-run-1', '点击设置')
      await streamStartedGate.promise
      expect(agent.status).toBe('running')

      providerEvents.onEvent({ type: 'user.speech.started', itemId: 's-stop-1' })
      providerEvents.onFinalTranscript?.('s-stop-1', '停')
      await agent.whenIdle()
      expect(stopSignalAborted).toBe(true)
      expect(interruptForRedirect).toHaveBeenCalledWith('skydive-harden-sess', 'voice_barge_in')
      await vi.waitFor(() => { expect(spokenTexts).toContain('已暂停。') })

      // Bug 5: Greeting ("在吗") during active single-model Skydive speaks "在的" without retiring command or interrupting Agent.
      spokenTexts.length = 0
      interruptForRedirect.mockClear()
      captureSkydiveInitialFrame.mockClear()
      scenario = 'greeting'
      streamStartedGate = Promise.withResolvers<undefined>()
      releaseStreamGate = Promise.withResolvers<undefined>()
      providerEvents.onEvent({ type: 'user.speech.started', itemId: 's-task-2' })
      providerEvents.onFinalTranscript?.('s-task-2', '打开系统设置')
      await streamStartedGate.promise
      expect(captureSkydiveInitialFrame).toHaveBeenCalledTimes(1)

      providerEvents.onEvent({ type: 'user.speech.started', itemId: 's-greet-2' })
      providerEvents.onFinalTranscript?.('s-greet-2', '在吗')
      await vi.waitFor(() => { expect(spokenTexts).toContain('在的') })
      expect(interruptForRedirect).not.toHaveBeenCalled()
      expect(captureSkydiveInitialFrame).toHaveBeenCalledTimes(1)
      expect(agent.status).toBe('running')

      releaseStreamGate.resolve(undefined)
      await agent.whenIdle()
      await vi.waitFor(() => { expect(spokenTexts).toContain('设置窗口已经打开，还有两项待确认。') })

      // Bug 7: Noise user.speech.started before any tool call must NOT bump speechGeneration or drop Q&A reply.
      spokenTexts.length = 0
      cancelSpeech.mockClear()
      scenario = 'noise-qa'
      streamStartedGate = Promise.withResolvers<undefined>()
      releaseStreamGate = Promise.withResolvers<undefined>()
      providerEvents.onEvent({ type: 'user.speech.started', itemId: 's-qa-3' })
      providerEvents.onFinalTranscript?.('s-qa-3', '左上角写的什么错误')
      await streamStartedGate.promise
      cancelSpeech.mockClear()

      providerEvents.onEvent({ type: 'user.speech.started', itemId: 's-cough-3' })
      providerEvents.onFinalTranscript?.('s-cough-3', '嗯')
      expect(cancelSpeech).not.toHaveBeenCalled()

      releaseStreamGate.resolve(undefined)
      await agent.whenIdle()
      await vi.waitFor(() => { expect(spokenTexts).toEqual(['左上角显示网络已断开']) })

      // Bug 6: Single-packet post-unmute ASR final (no user.speech.started) is accepted, while quarantined pre-mute item stays dropped.
      spokenTexts.length = 0
      scenario = 'unmute'
      const audioSocket = Object.assign(new EventEmitter(), { send: vi.fn(), close: vi.fn() })
      await call.attachAudio?.(audioSocket as never)
      providerEvents.onEvent({ type: 'user.speech.started', itemId: 's-premute' })
      audioSocket.emit('message', JSON.stringify({ type: 'skydive-input', muted: true }), false)
      audioSocket.emit('message', JSON.stringify({ type: 'skydive-input', muted: false }), false)
      providerEvents.onFinalTranscript?.('s-premute', '旧指令')
      providerEvents.onFinalTranscript?.('s-single-packet', '点击设置')
      await vi.waitFor(() => { expect(spokenTexts).toEqual(['单包指令已收到']) })

      // Bug 4: Brief farewell ("好的") after avenlo_voice_hangup is NOT silenced by suppressRoutineOwned.
      spokenTexts.length = 0
      scenario = 'hangup'
      hangupStep = 0
      providerEvents.onEvent({ type: 'user.speech.started', itemId: 's-hangup-4' })
      providerEvents.onFinalTranscript?.('s-hangup-4', '挂电话')
      await agent.whenIdle()
      await vi.waitFor(() => { expect(spokenTexts).toEqual(['好的']) })
    } finally {
      await call.close()
    }
  })

  it('rejects legacy non-qwen3.8 Aliyun models without a Model Studio workspace on Skydive dial (index.ts prepareDial)', async () => {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-skydive-dial-ws-'))
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('DASHSCOPE_API_KEY', 'sk-legacy-model-key')
    vi.stubEnv('AI_DASHSCOPE_API_KEY', '')
    vi.stubEnv('QWEN_API_KEY', '')
    vi.stubEnv('DASHSCOPE_WORKSPACE_ID', '')
    vi.stubEnv('ALIYUN_WORKSPACE_ID', '')
    vi.stubEnv('DASHSCOPE_BASE_URL', '')
    clearProviderConfigCache()
    await writeProviderConfig({
      provider: 'aliyun',
      transportMode: 'omni',
      model: 'qwen3-omni-flash-realtime',
      baseUrl: 'https://dashscope.aliyuncs.com',
    })

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    provideOwnerAdmission(ctx)
    const routes = new Map<string, (req: ReturnType<typeof createHttpExchange>['req'], res: ReturnType<typeof createHttpExchange>['res']) => void | Promise<void>>()
    const webServerKey: string = 'webServer'
    ctx.provide(webServerKey, {
      register: (route: { path: string; handler: (req: ReturnType<typeof createHttpExchange>['req'], res: ReturnType<typeof createHttpExchange>['res']) => void | Promise<void> }) => {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
      registerUpgrade: () => () => {},
    })
    const { agent } = createTestAgent('skydive-legacy-dial')
    const agentsKey: string = 'agents'
    ctx.provide(agentsKey, { list: () => [agent] })
    const commandsKey: string = 'commands'
    ctx.provide(commandsKey, { register: () => () => {} })
    const sessionsKey: string = 'sessions'
    ctx.provide(sessionsKey, {})

    await ctx.plugin(voicePlugin)
    await new Promise<void>(resolve => setImmediate(resolve))

    const exchange = createHttpExchange({
      method: 'POST',
      body: JSON.stringify({ sessionId: 'skydive-legacy-dial', skydive: true }),
    })
    await routes.get(LIVE_CALLS_PATH)?.(exchange.req, exchange.res)
    expect(exchange.writeHead.mock.calls[0]?.[0]).toBe(400)
    expect(JSON.parse(exchange.bodyText())).toMatchObject({ code: 'WORKSPACE_ID_REQUIRED' })
  })

  it('fails fast with TIMEOUT when HTTP headers or SSE stream chunks stall beyond configured limits', async () => {
    const stalledFetchAdapter = createSkydiveOmniLlmAdapter({
      resolveConfig: () => ({
        apiKey: 'sk-timeout-test',
        baseUrl: 'https://ws-timeout.cn-beijing.maas.aliyuncs.com',
        workspaceId: 'ws-timeout',
        model: 'qwen3.8-omni-flash',
      }),
      requestTimeoutMs: 40,
      fetch: (_input, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const reason: unknown = init.signal?.reason
          reject(reason instanceof Error ? reason : new Error('aborted'))
        }, { once: true })
      }),
    })
    await expect(async () => {
      for await (const _chunk of stalledFetchAdapter.stream({
        provider: SKYDIVE_OMNI_LLM_PROVIDER,
        model: SKYDIVE_OMNI_LLM_DEFAULT_MODEL,
        messages: [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })],
      })) {
        // should time out before yielding
      }
    }).rejects.toMatchObject({ code: 'TIMEOUT' })

    const stalledStreamAdapter = createSkydiveOmniLlmAdapter({
      resolveConfig: () => ({
        apiKey: 'sk-timeout-test',
        baseUrl: 'https://ws-timeout.cn-beijing.maas.aliyuncs.com',
        workspaceId: 'ws-timeout',
        model: 'qwen3.8-omni-flash',
      }),
      streamIdleTimeoutMs: 40,
      fetch: async () => new Response(new ReadableStream<Uint8Array>({
        start() {
          // Never enqueues or closes to simulate a wedged SSE connection.
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    })
    await expect(async () => {
      for await (const _chunk of stalledStreamAdapter.stream({
        provider: SKYDIVE_OMNI_LLM_PROVIDER,
        model: SKYDIVE_OMNI_LLM_DEFAULT_MODEL,
        messages: [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })],
      })) {
        // should time out waiting for SSE data
      }
    }).rejects.toMatchObject({ code: 'TIMEOUT' })
  })
})
