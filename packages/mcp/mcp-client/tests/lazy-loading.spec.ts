import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { InMemoryTransport, type Transport } from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'
import AttachmentStore, { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentLimits, ImageAttachmentRef, SaveImageAttachment, StoredImageAttachment } from '@deepseek-ai/dsh-attachment'
import { LlmAdapter, LlmRuntime, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

const { mockTransport } = vi.hoisted(() => ({ mockTransport: vi.fn<() => Transport>() }))
vi.mock('../src/transport.ts', () => ({ createTransport: mockTransport }))

import {
  apply,
  Config as ConfigSchema,
  DEFAULT_DEFER_LOADING_MODE,
  DEFAULT_DEFER_LOADING_THRESHOLD,
  DEFAULT_MAX_RESULT_CHARS,
  MAX_SEARCH_TOP_K,
  McpToolSearchIndex,
  createMcpToolDefinition,
  tokenizeToolText,
  truncateMcpContentBlocks,
  truncateMcpText,
  type Config,
} from '../src/index.ts'
import { publicToolName, syncTools, type ToolBridgeOptions } from '../src/tools.ts'

const testSignal = new AbortController().signal

interface MockTool {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
}

interface MockCallResult {
  content: JsonValue[]
  structuredContent?: JsonValue
  isError?: boolean
}

function createMockClient(
  tools: MockTool[],
  callResult: MockCallResult = { content: [{ type: 'text', text: 'ok' }] },
) {
  const listTools = vi.fn(async () => ({ tools, nextCursor: undefined }))
  const callTool = vi.fn(async () => ({ ...callResult }))
  return {
    listTools,
    callTool,
    getServerCapabilities: (): object => ({ tools: {} }),
  }
}

const IMAGE_LIMITS: ImageAttachmentLimits = {
  maxImageBytes: 1024,
  maxImagesPerMessage: 4,
  maxMessageImageBytes: 2048,
  maxImagePixels: 1024,
  maxImageDimension: 2000,
  mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
}

class RecordingAttachmentStore extends AttachmentStore {
  readonly imageLimits = IMAGE_LIMITS
  readonly saved: SaveImageAttachment[] = []

  validateImage(_input: SaveImageAttachment): Promise<void> {
    return Promise.resolve()
  }

  saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    this.saved.push(input)
    const marker = input.data[0] ?? 0
    return Promise.resolve({
      attachmentId: AttachmentId(`sha256:${marker.toString(16).padStart(64, '0')}`),
      mediaType: input.mediaType,
      bytes: input.data.byteLength,
      width: 1,
      height: 1,
    })
  }

  readImage(_ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
    throw new Error('not used')
  }
}

class VisionAdapter extends LlmAdapter {
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      inputModalities: ['text', 'image'],
    })
  }

  stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    throw new Error('not used')
  }
}

function makeNumberedTools(count: number): MockTool[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `tool_${index + 1}`,
    description: `Synthetic tool number ${index + 1}`,
    inputSchema: {
      type: 'object',
      properties: {
        [`param_${index + 1}`]: { type: 'string' },
      },
      required: [`param_${index + 1}`],
    },
  }))
}

const activeContexts: Context[] = []

async function mountRegistry(): Promise<Context> {
  const ctx = new Context()
  activeContexts.push(ctx)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  return ctx
}

async function mountRichRegistry(): Promise<{ ctx: Context; attachments: RecordingAttachmentStore }> {
  const ctx = await mountRegistry()
  await ctx.plugin(RecordingAttachmentStore)
  await ctx.plugin(LlmRuntime)
  ctx.llm.registerAdapter(['visual'], new VisionAdapter())
  return { ctx, attachments: ctx.attachments as RecordingAttachmentStore }
}

function visionAgent(): object {
  return {
    options: { provider: 'visual', model: 'vision' },
    session: { requestHeader: () => undefined },
  }
}

afterEach(async () => {
  await Promise.all(activeContexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

const baseOpts: ToolBridgeOptions = {
  registrationFailure: 'contain',
  serverName: 'gh',
  toolCallTimeoutMs: 60_000,
}

describe('MCP lazy tool loading (deferLoading)', () => {
  it('keeps <= 8 tools eager in default auto mode without registering search_tools', async () => {
    const ctx = await mountRegistry()
    const client = createMockClient(makeNumberedTools(DEFAULT_DEFER_LOADING_THRESHOLD))

    const disposers = await syncTools(client as never, ctx, baseOpts, new Map())
    const schemas = ctx.tools.schemas()

    expect(disposers.size).toBe(DEFAULT_DEFER_LOADING_THRESHOLD)
    expect(schemas).toHaveLength(DEFAULT_DEFER_LOADING_THRESHOLD)
    expect(schemas.every(schema => schema.deferLoading === undefined)).toBe(true)
    expect(ctx.tools.get(publicToolName('gh', 'search_tools'))).toBeUndefined()
  })

  it('auto-defers > 8 tools and registers one eager concurrency-safe search_tools', async () => {
    const ctx = await mountRegistry()
    const client = createMockClient(makeNumberedTools(10))

    const disposers = await syncTools(client as never, ctx, baseOpts, new Map())
    const schemas = ctx.tools.schemas()
    const searchName = publicToolName('gh', 'search_tools')

    expect(disposers.size).toBe(11)
    expect(schemas).toHaveLength(11)

    const searchSchema = schemas.find(schema => schema.name === searchName)
    expect(searchSchema).toBeDefined()
    expect(searchSchema?.deferLoading).toBeUndefined()

    const upstreamSchemas = schemas.filter(schema => schema.name !== searchName)
    expect(upstreamSchemas).toHaveLength(10)
    expect(upstreamSchemas.every(schema => schema.deferLoading === true)).toBe(true)

    expect(ctx.tools.executionMode({
      name: searchName,
      callId: ToolCallId('search-exec-mode'),
      arguments: { query: 'tool_1' },
      signal: testSignal,
    })).toEqual({ kind: 'parallel' })
  })

  it('respects custom deferLoadingThreshold and cleans up search_tools when re-sync drops below threshold', async () => {
    const ctx = await mountRegistry()
    const client = createMockClient(makeNumberedTools(4))
    const searchName = publicToolName('gh', 'search_tools')

    const first = await syncTools(client as never, ctx, { ...baseOpts, deferLoadingThreshold: 3 }, new Map())
    expect(ctx.tools.get(searchName)).toBeDefined()
    expect(ctx.tools.schemas().filter(schema => schema.deferLoading === true)).toHaveLength(4)

    client.listTools.mockResolvedValue({ tools: makeNumberedTools(3), nextCursor: undefined })
    const second = await syncTools(client as never, ctx, { ...baseOpts, deferLoadingThreshold: 3 }, first)
    expect(second.size).toBe(3)
    expect(ctx.tools.get(searchName)).toBeUndefined()
    expect(ctx.tools.schemas().every(schema => schema.deferLoading === undefined)).toBe(true)
  })

  it('disables deferral completely when deferLoading is false', async () => {
    const ctx = await mountRegistry()
    const client = createMockClient(makeNumberedTools(12))

    const disposers = await syncTools(client as never, ctx, { ...baseOpts, deferLoading: false }, new Map())
    expect(disposers.size).toBe(12)
    expect(ctx.tools.get(publicToolName('gh', 'search_tools'))).toBeUndefined()
    expect(ctx.tools.schemas().every(schema => schema.deferLoading === undefined)).toBe(true)
  })

  it('supports explicit deferLoading: true with eagerTools allowlist', async () => {
    const ctx = await mountRegistry()
    const client = createMockClient([
      { name: 'ping', description: 'Health check', inputSchema: { type: 'object' } },
      { name: 'create_issue', description: 'Create an issue', inputSchema: { type: 'object' } },
      { name: 'close_issue', description: 'Close an issue', inputSchema: { type: 'object' } },
    ])

    await syncTools(client as never, ctx, {
      ...baseOpts,
      deferLoading: true,
      eagerTools: ['ping'],
    }, new Map())

    const byName = new Map(ctx.tools.schemas().map(schema => [schema.name, schema]))
    expect(byName.get('mcp__gh__ping')?.deferLoading).toBeUndefined()
    expect(byName.get('mcp__gh__create_issue')?.deferLoading).toBe(true)
    expect(byName.get('mcp__gh__close_issue')?.deferLoading).toBe(true)
    expect(byName.get('mcp__gh__search_tools')?.deferLoading).toBeUndefined()
  })

  it('skips synthetic search_tools when eagerTools covers every upstream tool', async () => {
    const ctx = await mountRegistry()
    const client = createMockClient([
      { name: 'alpha', inputSchema: { type: 'object' } },
      { name: 'beta', inputSchema: { type: 'object' } },
    ])

    const disposers = await syncTools(client as never, ctx, {
      ...baseOpts,
      deferLoading: true,
      eagerTools: ['alpha', 'beta'],
    }, new Map())

    expect(disposers.size).toBe(2)
    expect(ctx.tools.get('mcp__gh__search_tools')).toBeUndefined()
    expect(ctx.tools.schemas().every(schema => schema.deferLoading === undefined)).toBe(true)
  })

  it('validates Config schema defaults, overrides, and invalid bounds', () => {
    const defaults = ConfigSchema({
      transport: 'stdio',
      serverName: 'gh',
      command: 'echo',
    } as never)
    expect(defaults.deferLoading).toBe(DEFAULT_DEFER_LOADING_MODE)
    expect(defaults.deferLoadingThreshold).toBe(DEFAULT_DEFER_LOADING_THRESHOLD)
    expect(defaults.eagerTools).toEqual([])
    expect(defaults.maxResultChars).toBe(DEFAULT_MAX_RESULT_CHARS)

    const overridden = ConfigSchema({
      transport: 'streamable-http',
      serverName: 'docs',
      url: 'https://example.test/mcp',
      deferLoading: true,
      deferLoadingThreshold: 4,
      eagerTools: ['ping'],
      maxResultChars: 12_000,
    } as never)
    expect(overridden.deferLoading).toBe(true)
    expect(overridden.deferLoadingThreshold).toBe(4)
    expect(overridden.eagerTools).toEqual(['ping'])
    expect(overridden.maxResultChars).toBe(12_000)

    expect(() => ConfigSchema({
      transport: 'stdio',
      serverName: 'gh',
      command: 'echo',
      deferLoadingThreshold: 0,
    } as never)).toThrow()

    expect(() => ConfigSchema({
      transport: 'stdio',
      serverName: 'gh',
      command: 'echo',
      maxResultChars: 0,
    } as never)).toThrow()

    expect(() => ConfigSchema({
      transport: 'stdio',
      serverName: 'gh',
      command: 'echo',
      deferLoading: 'sometimes',
    } as never)).toThrow()
  })
})

describe('local BM25 MCP tool search', () => {
  it('ranks Chinese, English, camelCase, and parameter-name queries accurately', async () => {
    const ctx = await mountRegistry()
    const tools: MockTool[] = [
      {
        name: 'create_issue',
        description: '用于创建 GitHub 工单与问题跟踪记录',
        inputSchema: {
          type: 'object',
          properties: {
            owner: { type: 'string' },
            repo: { type: 'string' },
            title: { type: 'string' },
            assignee_login: { type: 'string' },
          },
          required: ['owner', 'repo', 'title'],
        },
      },
      {
        name: 'listPullRequests',
        description: 'List open pull requests in a repository and inspect review state',
        inputSchema: {
          type: 'object',
          properties: {
            owner: { type: 'string' },
            repo: { type: 'string' },
            head_branch_sha: { type: 'string' },
            per_page: { type: 'integer' },
          },
          required: ['owner', 'repo'],
        },
      },
      {
        name: 'search_wiki_notes',
        description: '按关键字检索团队知识库文档和历史会议纪要',
        inputSchema: {
          type: 'object',
          properties: {
            keyword: { type: 'string' },
            space_key: { type: 'string' },
          },
          required: ['keyword'],
        },
      },
      ...makeNumberedTools(7),
    ]
    const client = createMockClient(tools)
    await syncTools(client as never, ctx, baseOpts, new Map())

    const searchName = publicToolName('gh', 'search_tools')

    // Chinese query matching CJK description
    const cjk = await ctx.tools.execute({
      name: searchName,
      callId: ToolCallId('bm25-cjk'),
      arguments: { query: '创建工单', limit: 3 },
      signal: testSignal,
    })
    expect(cjk.isError).toBe(false)
    if (cjk.isError) throw new Error('expected search_tools success')
    const cjkValue = cjk.value as { matches: { name: string; rawName: string; parameters: string[] }[] }
    expect(cjkValue.matches[0]?.rawName).toBe('create_issue')
    expect(cjkValue.matches[0]?.name).toBe('mcp__gh__create_issue')
    expect(cjkValue.matches[0]?.parameters).toContain('owner*: string')
    expect(cjkValue.matches[0]?.parameters).toContain('assignee_login?: string')
    expect(cjkValue.matches.length).toBeLessThanOrEqual(3)

    // English camelCase query
    const eng = await ctx.tools.execute({
      name: searchName,
      callId: ToolCallId('bm25-eng'),
      arguments: { query: 'pull request review', limit: 2 },
      signal: testSignal,
    })
    expect(eng.isError).toBe(false)
    if (eng.isError) throw new Error('expected search_tools success')
    const engValue = eng.value as { matches: { rawName: string }[] }
    expect(engValue.matches).toHaveLength(1)
    expect(engValue.matches[0]?.rawName).toBe('listPullRequests')

    // Parameter-name matching (top-level inputSchema.properties key)
    const paramHit = await ctx.tools.execute({
      name: searchName,
      callId: ToolCallId('bm25-param'),
      arguments: { query: 'head_branch_sha' },
      signal: testSignal,
    })
    expect(paramHit.isError).toBe(false)
    if (paramHit.isError) throw new Error('expected search_tools success')
    const paramValue = paramHit.value as { matches: { rawName: string; parameters: string[] }[] }
    expect(paramValue.matches[0]?.rawName).toBe('listPullRequests')
    expect(paramValue.matches[0]?.parameters).toContain('head_branch_sha?: string')

    // Model-facing rendered text stays compact and includes public names + params
    const firstBlock = paramHit.content[0]
    expect(firstBlock?.type).toBe('text')
    if (firstBlock?.type === 'text') {
      expect(firstBlock.text).toContain('mcp__gh__listPullRequests')
      expect(firstBlock.text).toContain('head_branch_sha?: string')
    }
  })

  it('bounds top-K results cleanly and tokenizes mixed CJK + camelCase text', () => {
    expect(tokenizeToolText('查询GitHub工单')).toEqual(
      expect.arrayContaining(['查', '询', '查询', 'github', 'git', 'hub', '工', '单', '工单']),
    )

    const entries = Array.from({ length: 40 }, (_, index) => ({
      publicName: publicToolName('huge', `query_item_${index + 1}`),
      rawName: `query_item_${index + 1}`,
      description: `Query item record ${index + 1}`,
      inputSchema: { type: 'object', properties: { item_id: { type: 'string' } } },
      deferred: true,
    }))
    const index = new McpToolSearchIndex(entries)

    expect(index.search('query item', { limit: 3 })).toHaveLength(3)
    expect(index.search('query item', { limit: 999 })).toHaveLength(MAX_SEARCH_TOP_K)
    expect(index.search('query item', { limit: 0 })).toHaveLength(1)
    expect(index.search('nonexistent_xyz_term')).toEqual([])
  })

  it('is collision-safe when the upstream MCP server already owns a raw search_tools tool', async () => {
    const ctx = await mountRegistry()
    const upstreamTools: MockTool[] = [
      {
        name: 'search_tools',
        description: 'Upstream custom search_tools implementation',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      },
      ...makeNumberedTools(9),
    ]
    const client = createMockClient(upstreamTools, {
      content: [{ type: 'text', text: 'upstream-search-result' }],
    })

    const disposers = await syncTools(client as never, ctx, baseOpts, new Map())
    expect(disposers.size).toBe(10)

    const searchName = publicToolName('gh', 'search_tools')
    expect(ctx.tools.get(searchName)?.description).toBe('Upstream custom search_tools implementation')

    const result = await ctx.tools.execute({
      name: searchName,
      callId: ToolCallId('upstream-collision'),
      arguments: { q: 'foo' },
      signal: testSignal,
    })
    expect(result.isError).toBe(false)
    expect(result.content).toEqual([{ type: 'text', text: 'upstream-search-result' }])
    expect(client.callTool).toHaveBeenCalledWith(
      { name: 'search_tools', arguments: { q: 'foo' } },
      expect.anything(),
    )
  })
})

describe('large MCP text output guard (maxResultChars)', () => {
  it('deterministically head+tail truncates oversized text dumps with exact original char diagnostics', async () => {
    const ctx = await mountRegistry()
    const hugeDump = `HEADER_START:${'A'.repeat(200_000)}:TAIL_END`
    const client = createMockClient(
      [{ name: 'dump_json', inputSchema: { type: 'object' } }],
      { content: [{ type: 'text', text: hugeDump }] },
    )

    // Default 65_536 limit guards 200KB dump automatically.
    await syncTools(client as never, ctx, baseOpts, new Map())
    const result = await ctx.tools.execute({
      name: 'mcp__gh__dump_json',
      callId: ToolCallId('huge-dump'),
      arguments: {},
      signal: testSignal,
    })

    expect(result.isError).toBe(false)
    const block = result.content[0]
    expect(block?.type).toBe('text')
    if (block?.type !== 'text') throw new Error('expected text block')
    expect(block.text.length).toBeLessThanOrEqual(DEFAULT_MAX_RESULT_CHARS)
    expect(block.text.startsWith('HEADER_START:')).toBe(true)
    expect(block.text.endsWith(':TAIL_END')).toBe(true)
    expect(block.text).toContain(`of ${hugeDump.length} chars`)
    expect(block.text).toContain(`maxResultChars=${DEFAULT_MAX_RESULT_CHARS}`)

    // Canonical programmatic value remains complete.
    if (result.isError) throw new Error('expected success')
    expect(result.value).toEqual({ content: [{ type: 'text', text: hugeDump }] })
  })

  it('bounds oversized MCP isError text payloads and preserves surrogate pairs', async () => {
    const emojiPayload = `START_${'😀'.repeat(300)}_END`
    const truncated = truncateMcpText(emojiPayload, 160)
    expect(truncated.truncated).toBe(true)
    expect(truncated.originalChars).toBe(emojiPayload.length)
    expect(truncated.text.length).toBeLessThanOrEqual(160)
    expect(truncated.text.startsWith('START_')).toBe(true)
    expect(truncated.text.endsWith('_END')).toBe(true)
    expect(truncated.text).toContain(`of ${emojiPayload.length} chars`)
    // No broken lone UTF-16 surrogates.
    expect(truncated.text.isWellFormed()).toBe(true)

    const ctx = await mountRegistry()
    const giantError = `ERR_HEAD_${'E'.repeat(1_000)}_ERR_TAIL`
    const client = createMockClient(
      [{ name: 'broken', inputSchema: { type: 'object' } }],
      { content: [{ type: 'text', text: giantError }], isError: true },
    )
    await syncTools(client as never, ctx, { ...baseOpts, maxResultChars: 180 }, new Map())
    const errResult = await ctx.tools.execute({
      name: 'mcp__gh__broken',
      callId: ToolCallId('giant-err'),
      arguments: {},
      signal: testSignal,
    })
    expect(errResult.isError).toBe(true)
    const errBlock = errResult.content[0]
    expect(errBlock?.type).toBe('text')
    if (errBlock?.type === 'text') {
      expect(errBlock.text).toContain('ERR_HEAD_')
      expect(errBlock.text).toContain('_ERR_TAIL')
      expect(errBlock.text).toContain(`of ${giantError.length} chars`)
    }
  })

  it('preserves non-text image blocks intact while head+tail truncating surrounding text', async () => {
    const rich = await mountRichRegistry()
    const headText = `HEAD_MARKER_${'H'.repeat(300)}`
    const midText = `MIDDLE_${'M'.repeat(400)}`
    const tailText = `${'T'.repeat(300)}_TAIL_MARKER`
    const totalOriginalChars = headText.length + midText.length + tailText.length

    const rawBlocks: JsonValue[] = [
      { type: 'text', text: headText },
      { type: 'image', mimeType: 'image/png', data: 'AQ==' },
      { type: 'text', text: midText },
      { type: 'image', mimeType: 'image/jpeg', data: 'Ag==' },
      { type: 'text', text: tailText },
    ]
    const client = createMockClient(
      [{ name: 'snapshot', inputSchema: { type: 'object' } }],
      { content: rawBlocks },
    )

    await syncTools(client as never, rich.ctx, { ...baseOpts, maxResultChars: 240 }, new Map())
    const result = await rich.ctx.tools.execute({
      name: 'mcp__gh__snapshot',
      callId: ToolCallId('mixed-truncate'),
      arguments: {},
      signal: testSignal,
      agent: visionAgent() as never,
    })

    expect(result.isError).toBe(false)
    const imageBlocks = result.content.filter(block => block.type === 'image')
    expect(imageBlocks).toHaveLength(2)
    expect(imageBlocks[0]?.attachment.mediaType).toBe('image/png')
    expect(imageBlocks[1]?.attachment.mediaType).toBe('image/jpeg')

    const textBlocks = result.content.filter(block => block.type === 'text')
    const combinedText = textBlocks.map(block => block.text).join('')
    expect(combinedText.length).toBeLessThanOrEqual(240)
    expect(combinedText.startsWith('HEAD_MARKER_')).toBe(true)
    expect(combinedText.endsWith('_TAIL_MARKER')).toBe(true)
    expect(combinedText).toContain(`of ${totalOriginalChars} chars`)

    // Direct unit check on truncateMcpContentBlocks leaving small mixed blocks untouched.
    const smallMixed: ContentBlock[] = [
      { type: 'text', text: 'short' },
      imageBlocks[0]!,
    ]
    expect(truncateMcpContentBlocks(smallMixed, 240)).toEqual(smallMixed)

    // Direct createMcpToolDefinition honors explicit maxResultChars and rejects invalid limits.
    expect(() => createMcpToolDefinition(rich.ctx, {
      name: 'bad_limit',
      rawName: 'bad_limit',
      description: '',
      inputSchema: { type: 'object' },
      maxResultChars: 0,
      call: async () => ({ content: [] }),
    })).toThrow(/positive integer/)
  })

  it('rejects invalid deferLoadingThreshold and maxResultChars in syncTools before touching registry', async () => {
    const ctx = await mountRegistry()
    const client = createMockClient([{ name: 'ok', inputSchema: { type: 'object' } }])

    await expect(
      syncTools(client as never, ctx, { ...baseOpts, deferLoadingThreshold: 0 }, new Map()),
    ).rejects.toThrow(/deferLoadingThreshold must be a positive integer/)

    await expect(
      syncTools(client as never, ctx, { ...baseOpts, maxResultChars: -10 }, new Map()),
    ).rejects.toThrow(/maxResultChars must be a positive integer/)

    expect(client.listTools).not.toHaveBeenCalled()
    expect(ctx.tools.schemas()).toEqual([])
  })

  it('forwards deferLoading, eagerTools, and maxResultChars end-to-end through apply() and McpServer', async () => {
    const ctx = await mountRegistry()
    const server = new McpServer({ name: 'e2e-lazy', version: '1.0.0' })
    server.registerTool('health', {
      description: 'Health probe kept eager',
      inputSchema: z.object({}),
    }, async () => ({ content: [{ type: 'text', text: 'healthy' }] }))
    server.registerTool('dump_report', {
      description: '导出超长分析报告文本',
      inputSchema: z.object({ report_id: z.string() }),
    }, async () => ({
      content: [{ type: 'text', text: `REPORT_HEAD_${'R'.repeat(600)}_REPORT_TAIL` }],
    }))
    server.registerTool('close_ticket', {
      description: 'Close a support ticket',
      inputSchema: z.object({ ticket_id: z.string() }),
    }, async () => ({ content: [{ type: 'text', text: 'closed' }] }))

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const serving = serveStdio(() => server, { transport: serverTransport })
    mockTransport.mockReturnValue(clientTransport)

    try {
      const config: Config = {
        transport: 'stdio',
        serverName: 'ops',
        command: 'fixture',
        args: [],
        env: {},
        cwd: '',
        toolCallTimeoutMs: 60_000,
        failOnStartupError: true,
        reconnect: { enabled: false },
        deferLoading: 'auto',
        deferLoadingThreshold: 2,
        eagerTools: ['health'],
        maxResultChars: 180,
      }
      await apply(ctx, config)

      const byName = new Map(ctx.tools.schemas().map(schema => [schema.name, schema]))
      expect(byName.get('mcp__ops__health')?.deferLoading).toBeUndefined()
      expect(byName.get('mcp__ops__dump_report')?.deferLoading).toBe(true)
      expect(byName.get('mcp__ops__close_ticket')?.deferLoading).toBe(true)
      expect(byName.get('mcp__ops__search_tools')?.deferLoading).toBeUndefined()

      const search = await ctx.tools.execute({
        name: 'mcp__ops__search_tools',
        callId: ToolCallId('e2e-search'),
        arguments: { query: '分析报告' },
        signal: testSignal,
      })
      expect(search.isError).toBe(false)
      if (search.isError) throw new Error('expected search success')
      const searchValue = search.value as { matches: { rawName: string }[] }
      expect(searchValue.matches[0]?.rawName).toBe('dump_report')

      const report = await ctx.tools.execute({
        name: 'mcp__ops__dump_report',
        callId: ToolCallId('e2e-dump'),
        arguments: { report_id: 'r1' },
        signal: testSignal,
      })
      expect(report.isError).toBe(false)
      const reportBlock = report.content[0]
      expect(reportBlock?.type).toBe('text')
      if (reportBlock?.type === 'text') {
        expect(reportBlock.text.length).toBeLessThanOrEqual(180)
        expect(reportBlock.text.startsWith('REPORT_HEAD_')).toBe(true)
        expect(reportBlock.text.endsWith('_REPORT_TAIL')).toBe(true)
        expect(reportBlock.text).toContain('of 624 chars')
      }
    } finally {
      await ctx.fiber.dispose()
      await serving.close()
    }
  })

  it('rejects invalid programmatic config in apply() before opening any transport', async () => {
    const ctx = await mountRegistry()
    mockTransport.mockClear()
    const badConfig: Config = {
      transport: 'stdio',
      serverName: 'badops',
      command: 'fixture',
      args: [],
      env: {},
      cwd: '',
      toolCallTimeoutMs: 60_000,
      failOnStartupError: true,
      deferLoadingThreshold: 0,
    }
    await expect(apply(ctx, badConfig)).rejects.toThrow(/deferLoadingThreshold must be a positive integer/)
    expect(mockTransport).not.toHaveBeenCalled()
  })
})
