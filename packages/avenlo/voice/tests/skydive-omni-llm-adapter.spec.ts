import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { installModelSelection, type ModelSelectionRef } from '@deepseek-ai/dsh-agent'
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
import * as voicePlugin from '../src/index.js'
import type { VoiceProvider } from '../src/provider/types.js'
import { clearProviderConfigCache } from '../src/settings.js'
import { provideOwnerAdmission } from './test-doubles.js'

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
    expect(resolvedModel.context?.contextWindow).toBeGreaterThan(0)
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
    const selection: ModelSelectionRef = {
      current: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: ReasoningEffortId('high') },
      assembled: undefined,
    }
    const disposeSelection = installModelSelection(agent.ctx, selection)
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
    expect(deepseekRequests[1]?.reasoningEffort).toBe(ReasoningEffortId('off'))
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
    expect(wireMessages[0]).toEqual({ role: 'system', content: 'Base sys\n\nOld history sys\n\nUpdated mid-history sys' })
    expect(wireMessages[3]).toEqual({ role: 'user', content: 'Developer context note' })
    expect(wireMessages[4]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: '看截图' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw==' } },
      ],
    })
  })

  it('preserves options.system and every leading/mid-history system message in order without dropping earlier rules', async () => {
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
        createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'turn 2' }] }),
      ],
    }))

    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    const wireMessages = (capturedBodies[0]?.messages ?? []) as Array<Record<string, unknown>>
    expect(wireMessages.filter(m => m.role === 'system')).toHaveLength(1)
    expect(wireMessages[0]).toEqual({
      role: 'system',
      content: 'BASE_SYSTEM_RULE\n\nLEADING_RULE_A\n\nMID_RULE_B\n\nMID_RULE_C',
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
      userChanged: () => false,
      getBaseline: () => undefined,
      setBaseline: () => {},
      signal: new AbortController().signal,
      config: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: ReasoningEffortId('high') },
    }

    // 1. Missing API key -> warns clearly and falls back to DeepSeek with downgraded effort.
    const resMissingKey = await resolveCallReasoningDowngrade(baseOpts)
    expect(resMissingKey).toMatchObject({ provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: ReasoningEffortId('off') })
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
    expect(resBadUrl).toMatchObject({ provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: ReasoningEffortId('off') })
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
    expect(resThrow).toMatchObject({ provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: ReasoningEffortId('off') })
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warnSpy.mock.calls)).toContain('Skydive Omni LLM routing failed')
    expect(JSON.stringify(warnSpy.mock.calls)).toContain('credential store offline')
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(secretKey)
  })
})
