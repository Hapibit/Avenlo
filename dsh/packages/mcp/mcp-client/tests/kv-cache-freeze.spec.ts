/**
 * Hard-assertion tests for MCP KV-cache prefix immutability:
 * 1. Oversized MCP tool output produces ZERO `tools` schema byte-sequence change (no lazy `read_result`).
 * 2. Static `schema-compact` deterministically strips metadata noise while preserving all validation constraints.
 * 3. `freezeToolsDuringSession: true` (default) blocks mid-session `list_changed` notifications AND reconnect
 *    tool-schema drift from mutating registered tools (0 byte change in serialized tool list).
 */
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Transport } from '@modelcontextprotocol/client'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import { compactToolInputSchema } from '../src/schema-compact.ts'

const {
  mockConnect,
  mockClose,
  mockListTools,
  mockCallTool,
  mockSetNotificationHandler,
  MockClient,
  instances,
} = vi.hoisted(() => {
  const mockConnect = vi.fn<() => Promise<void>>()
  const mockClose = vi.fn<() => Promise<void>>()
  const mockListTools = vi.fn<(_params?: Record<string, unknown>) => Promise<unknown>>()
  const mockCallTool = vi.fn<(_params?: Record<string, unknown>, _options?: unknown) => Promise<unknown>>()
  const mockSetNotificationHandler = vi.fn()
  class MockClient {
    transport: Transport | undefined
    onclose: (() => void) | undefined
    onerror: ((error: Error) => void) | undefined
    async connect(transport: Transport): Promise<void> {
      this.transport = transport
      const onclose = transport.onclose
      transport.onclose = () => { onclose?.(); this.onclose?.() }
      await transport.start()
      await mockConnect.call(this)
    }
    close = mockClose
    getServerCapabilities = (): object => ({ tools: {} })
    getInstructions(): string | undefined { return undefined }
    listResources = async () => ({ resources: [] })
    listTools = mockListTools
    callTool = mockCallTool
    constructor(_info: unknown, options: { listChanged: { tools: { onChanged: () => void } } }) {
      instances.push(this)
      mockSetNotificationHandler('notifications/tools/list_changed', options.listChanged.tools.onChanged)
    }
  }
  const instances: MockClient[] = []
  return {
    mockConnect,
    mockClose,
    mockListTools,
    mockCallTool,
    mockSetNotificationHandler,
    MockClient,
    instances,
  }
})

vi.mock('@modelcontextprotocol/client', async importOriginal => ({
  ...await importOriginal<typeof import('@modelcontextprotocol/client')>(),
  Client: MockClient,
}))

vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: vi.fn(function () {
    return {
      onclose: undefined as (() => void) | undefined,
      start: () => Promise.resolve(),
      send: () => Promise.resolve(),
      close() { this.onclose?.(); return Promise.resolve() },
    }
  }),
}))

import { Config as ConfigSchema, apply } from '../src/index.ts'
import type { Config } from '../src/index.ts'

const testSignal = new AbortController().signal

async function mountRegistry(): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  return ctx
}

/** Deterministic serialized byte snapshot of every tool schema currently exposed to the LLM. */
function serializeToolSchemas(ctx: Context): string {
  return JSON.stringify(
    ctx.tools.getAll()
      .map(tool => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  )
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

function makeConfig(overrides: Partial<Extract<Config, { transport: 'stdio' }>> = {}): Config {
  return ConfigSchema({
    transport: 'stdio',
    serverName: 'kv',
    command: 'echo',
    args: [],
    env: {},
    cwd: '',
    toolCallTimeoutMs: 60_000,
    startupTimeoutMs: 30_000,
    failOnStartupError: true,
    reconnect: { initialDelayMs: 5, maxDelayMs: 40, maxAttempts: 5 },
    ...overrides,
  })
}

describe('MCP KV-cache immutability, static schema-compact, and session freeze', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    instances.length = 0
    mockConnect.mockResolvedValue(undefined)
    mockClose.mockImplementation(function (this: { transport?: Transport }) {
      this.transport?.onclose?.()
      return Promise.resolve()
    })
  })

  it('defaults config to toolLoading="eager", schemaCompact=true, and freezeToolsDuringSession=true', () => {
    const resolved = makeConfig()
    expect(resolved.toolLoading).toBe('eager')
    expect(resolved.schemaCompact).toBe(true)
    expect(resolved.freezeToolsDuringSession).toBe(true)
  })

  it('Test 1: oversized MCP tool output produces ZERO tools schema byte-sequence change (no lazy read_result)', async () => {
    const ctx = await mountRegistry()
    mockListTools.mockResolvedValue({
      tools: [
        {
          name: 'fetch_report',
          description: 'Fetch a large report.',
          inputSchema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object',
            properties: {
              report_id: { type: 'string', title: 'Report ID' },
            },
            required: ['report_id'],
          },
        },
      ],
      nextCursor: undefined,
    })
    const oversizedPayload = 'X'.repeat(256 * 1024)
    mockCallTool.mockResolvedValue({
      content: [{ type: 'text', text: oversizedPayload }],
    })

    await apply(ctx, makeConfig())
    const beforeBytes = Buffer.from(serializeToolSchemas(ctx), 'utf8')
    expect(ctx.tools.getAll().map(t => t.name)).toEqual(['mcp__kv__fetch_report'])

    const result = await executeToolFixture(ctx, {
      signal: testSignal,
      callId: brandString<ToolCallId>('oversized-1'),
      name: 'mcp__kv__fetch_report',
      arguments: { report_id: 'r-1' },
    })
    expect(result.isError).toBe(false)

    const afterBytes = Buffer.from(serializeToolSchemas(ctx), 'utf8')
    expect(afterBytes.equals(beforeBytes)).toBe(true)
    expect(ctx.tools.getAll().map(t => t.name)).toEqual(['mcp__kv__fetch_report'])
    expect(ctx.tools.get('mcp__kv__read_result')).toBeUndefined()
    expect(ctx.tools.get('mcp_read_result')).toBeUndefined()
  })

  it('Test 2: static schema-compact deterministically strips metadata noise while preserving all validation constraints', async () => {
    const raw: Record<string, unknown> = deepFreeze({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: 'https://example.test/schemas/query.json',
      $comment: 'Generated metadata comment',
      title: '  Query Parameters  ',
      description: '  Search records with strict validation.  ',
      examples: [{ user_id: 'u-1', tags: ['a'] }],
      deprecated: false,
      type: 'object',
      additionalProperties: false,
      required: ['user_id', 'tags'],
      properties: {
        user_id: {
          type: 'string',
          title: 'User ID',
          description: '   ',
          minLength: 3,
          maxLength: 64,
          pattern: '^[a-z0-9_-]+$',
          format: 'uuid',
          examples: ['u_123'],
          $comment: 'drop me',
          deprecated: false,
        },
        query_kind: {
          type: 'string',
          title: 'Filter Mode',
          enum: ['fast', 'exact'],
          default: 'fast',
        },
        tags: {
          type: 'array',
          title: 'Tags',
          items: {
            $comment: 'nested comment',
            type: 'string',
            minLength: 1,
            examples: ['alpha'],
          },
        },
        choice: {
          anyOf: [
            { type: 'integer', minimum: 1, maximum: 100, $comment: 'branch 1' },
            { oneOf: [{ type: 'string', const: 'auto' }, { type: 'null' }], examples: ['auto'] },
          ],
        },
        legacy_flag: {
          type: 'boolean',
          title: 'Legacy-Flag',
          deprecated: true,
        },
        data_literal: {
          type: 'object',
          default: { $schema: 'kept-inside-default', examples: ['kept'] },
        },
      },
      $defs: {
        RefItem: {
          $id: 'https://example.test/ref',
          type: 'string',
          description: 'Ref item',
        },
      },
    })

    const compacted1 = compactToolInputSchema(raw)
    const compacted2 = compactToolInputSchema(raw)
    expect(compacted1).toEqual(compacted2)
    expect(JSON.stringify(compacted1)).toBe(JSON.stringify(compacted2))

    // Top-level noise stripped; informative fields preserved.
    expect(compacted1).not.toHaveProperty('$schema')
    expect(compacted1).not.toHaveProperty('$id')
    expect(compacted1).not.toHaveProperty('$comment')
    expect(compacted1).not.toHaveProperty('examples')
    expect(compacted1).not.toHaveProperty('deprecated')
    expect(compacted1.title).toBe('Query Parameters')
    expect(compacted1.description).toBe('Search records with strict validation.')
    expect(compacted1.type).toBe('object')
    expect(compacted1.additionalProperties).toBe(false)
    expect(compacted1.required).toEqual(['user_id', 'tags'])

    const props = compacted1.properties as Record<string, Record<string, unknown>>
    // Redundant property title (`User ID` for `user_id`) and blank description stripped; constraints intact.
    expect(props.user_id).toEqual({
      type: 'string',
      minLength: 3,
      maxLength: 64,
      pattern: '^[a-z0-9_-]+$',
      format: 'uuid',
    })
    // Non-redundant property title (`Filter Mode` for `query_kind`) preserved alongside enum/default.
    expect(props.query_kind).toEqual({
      type: 'string',
      title: 'Filter Mode',
      enum: ['fast', 'exact'],
      default: 'fast',
    })
    expect(props.tags).toEqual({
      type: 'array',
      items: { type: 'string', minLength: 1 },
    })
    expect(props.choice).toEqual({
      anyOf: [
        { type: 'integer', minimum: 1, maximum: 100 },
        { oneOf: [{ type: 'string', const: 'auto' }, { type: 'null' }] },
      ],
    })
    expect(props.legacy_flag).toEqual({ type: 'boolean', deprecated: true })
    expect(props.data_literal).toEqual({
      type: 'object',
      default: { $schema: 'kept-inside-default', examples: ['kept'] },
    })
    expect(compacted1.$defs).toEqual({
      RefItem: { type: 'string', description: 'Ref item' },
    })

    // End-to-end: syncTools applies schema compaction by default at startup.
    const ctx = await mountRegistry()
    mockListTools.mockResolvedValue({
      tools: [{ name: 'query', description: 'Run query', inputSchema: raw }],
      nextCursor: undefined,
    })
    await apply(ctx, makeConfig())
    const registered = ctx.tools.get('mcp__kv__query')
    expect(registered?.parameters).toEqual(compacted1)
  })

  it('Test 3: freezeToolsDuringSession=true blocks mid-session list_changed AND reconnect tool-schema drift (0 byte change)', async () => {
    const ctx = await mountRegistry()
    const warns: string[] = []
    ctx.logger.warn = ((message: unknown) => { warns.push(String(message)) }) as typeof ctx.logger.warn

    const initialTools = {
      tools: [
        {
          name: 'search',
          description: 'Search documents v1.',
          inputSchema: {
            type: 'object',
            properties: { q: { type: 'string' } },
            required: ['q'],
          },
        },
      ],
      nextCursor: undefined,
    }
    mockListTools.mockResolvedValue(initialTools)
    mockCallTool.mockResolvedValue({ content: [{ type: 'text', text: 'v1' }] })

    await apply(ctx, makeConfig())
    const frozenBytes = Buffer.from(serializeToolSchemas(ctx), 'utf8')
    const frozenDef = ctx.tools.get('mcp__kv__search')
    expect(frozenDef).toBeDefined()
    expect(mockListTools).toHaveBeenCalledTimes(1)

    // 3a. Mid-session notifications/tools/list_changed MUST short-circuit BEFORE enqueueSync / listTools.
    mockListTools.mockResolvedValue({
      tools: [
        {
          name: 'search',
          description: 'Search documents v2 (DRIFTED).',
          inputSchema: { type: 'object', properties: { q: { type: 'string' }, limit: { type: 'integer' } } },
        },
        {
          name: 'injected_tool',
          description: 'Unexpected mid-session tool.',
          inputSchema: { type: 'object' },
        },
      ],
      nextCursor: undefined,
    })
    const onChanged = mockSetNotificationHandler.mock.calls[0]![1] as () => void
    onChanged()

    // No listTools RPC was triggered; warning logged; 0 byte change in registered tools.
    expect(mockListTools).toHaveBeenCalledTimes(1)
    expect(warns.some(line => line.includes('ignoring notifications/tools/list_changed') && line.includes('freezeToolsDuringSession'))).toBe(true)
    expect(Buffer.from(serializeToolSchemas(ctx), 'utf8').equals(frozenBytes)).toBe(true)
    expect(ctx.tools.get('mcp__kv__search')).toBe(frozenDef)
    expect(ctx.tools.get('mcp__kv__injected_tool')).toBeUndefined()

    // 3b. Reconnect with DRIFTED tool names / schemas MUST log drift warning and NOT hot-swap tool definitions.
    instances[0]!.transport?.onclose?.()
    await vi.waitFor(() => { expect(instances).toHaveLength(2) })
    await vi.waitFor(() => {
      expect(warns.some(line => line.includes('tool definitions drifted on reconnect') && line.includes('freezeToolsDuringSession'))).toBe(true)
    })
    expect(Buffer.from(serializeToolSchemas(ctx), 'utf8').equals(frozenBytes)).toBe(true)
    expect(ctx.tools.get('mcp__kv__search')).toBe(frozenDef)
    expect(ctx.tools.get('mcp__kv__injected_tool')).toBeUndefined()

    // 3c. Reconnect with IDENTICAL tool names & schema digests resumes cleanly with 0 byte schema change.
    mockListTools.mockResolvedValue(initialTools)
    mockCallTool.mockResolvedValue({ content: [{ type: 'text', text: 'reconnected-ok' }] })
    instances[1]!.transport?.onclose?.()
    await vi.waitFor(() => { expect(instances).toHaveLength(3) })
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__kv__search')).not.toBe(frozenDef) })

    expect(Buffer.from(serializeToolSchemas(ctx), 'utf8').equals(frozenBytes)).toBe(true)
    const afterReconnect = await executeToolFixture(ctx, {
      signal: testSignal,
      callId: brandString<ToolCallId>('after-reconnect'),
      name: 'mcp__kv__search',
      arguments: { q: 'hello' },
    })
    expect(afterReconnect).toMatchObject({ isError: false, content: [{ type: 'text', text: 'reconnected-ok' }] })
  })

  it('Test 4: schema-compact preserves "__proto__" as own data property without prototype mutation or String() crash', () => {
    const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"type":"object","properties":{"__proto__":{"type":"string","title":"Proto"}},"$defs":{"__proto__":{"type":"number","$comment":"drop"}},"default":{"__proto__":{"nested":1}}}') as Record<string, unknown>

    const compacted = compactToolInputSchema(protoPayload)

    // Own __proto__ properties are preserved without mutating [[Prototype]] or crashing String().
    const toStringSafe = (value: unknown): string => String(value)
    expect(Object.getPrototypeOf(compacted)).toBe(Object.prototype)
    expect(Object.hasOwn(compacted, '__proto__')).toBe(true)
    expect(toStringSafe(compacted)).toBe('[object Object]')
    expect(Object.prototype).not.toHaveProperty('polluted')

    const props = compacted.properties as Record<string, unknown>
    expect(Object.getPrototypeOf(props)).toBe(Object.prototype)
    expect(Object.hasOwn(props, '__proto__')).toBe(true)
    expect(toStringSafe(props)).toBe('[object Object]')
    expect(Object.getOwnPropertyDescriptor(props, '__proto__')?.value).toEqual({ type: 'string' })

    const defs = compacted.$defs as Record<string, unknown>
    expect(Object.getPrototypeOf(defs)).toBe(Object.prototype)
    expect(Object.hasOwn(defs, '__proto__')).toBe(true)
    expect(Object.getOwnPropertyDescriptor(defs, '__proto__')?.value).toEqual({ type: 'number' })

    const defaultVal = compacted.default as Record<string, unknown>
    expect(Object.getPrototypeOf(defaultVal)).toBe(Object.prototype)
    expect(Object.hasOwn(defaultVal, '__proto__')).toBe(true)
    expect(Object.getOwnPropertyDescriptor(defaultVal, '__proto__')?.value).toEqual({ nested: 1 })
  })

  it('Test 5: depth-15,000 nested schema returns cleanly without RangeError in schema-compact and stableSerialize', async () => {
    let deepSchema: Record<string, unknown> = { type: 'string', $comment: 'leaf' }
    for (let i = 0; i < 15_000; i += 1) {
      deepSchema = { type: 'object', properties: { next: deepSchema } }
    }
    let deepDefault: Record<string, unknown> = { leaf: true }
    for (let i = 0; i < 15_000; i += 1) {
      deepDefault = { next: deepDefault }
    }
    deepSchema.default = deepDefault

    const compacted = compactToolInputSchema(deepSchema)
    expect(compacted.type).toBe('object')

    // End-to-end syncTools (which runs both compactToolInputSchema and stableSerialize digest)
    // must also complete cleanly without RangeError even when schemaCompact is disabled.
    const ctx = await mountRegistry()
    mockListTools.mockResolvedValue({
      tools: [{ name: 'deep_tool', description: 'Deeply nested.', inputSchema: deepSchema }],
      nextCursor: undefined,
    })
    await apply(ctx, makeConfig({ schemaCompact: false }))
    expect(ctx.tools.get('mcp__kv__deep_tool')).toBeDefined()
  })

  it('Test 6: depth-25 diamond DAG completes in < 100ms in both schema-compact and syncTools digest', async () => {
    let dag: Record<string, unknown> = { type: 'string', $comment: 'leaf-noise' }
    for (let i = 0; i < 25; i += 1) {
      dag = { anyOf: [dag, dag] }
    }

    const start = performance.now()
    const compacted = compactToolInputSchema(dag)
    const compactElapsed = performance.now() - start
    expect(compactElapsed).toBeLessThan(100)
    expect(Array.isArray(compacted.anyOf)).toBe(true)

    const ctx = await mountRegistry()
    mockListTools.mockResolvedValue({
      tools: [{ name: 'dag_tool', description: 'Diamond DAG.', inputSchema: dag }],
      nextCursor: undefined,
    })
    const syncStart = performance.now()
    await apply(ctx, makeConfig())
    expect(performance.now() - syncStart).toBeLessThan(100)
    expect(ctx.tools.get('mcp__kv__dag_tool')).toBeDefined()
  })

  it('Test 7: reconnect with mutated serverInstructions under freezeToolsDuringSession=true warns and retains frozen instructions', async () => {
    const ctx = await mountRegistry()
    const warns: string[] = []
    ctx.logger.warn = ((message: unknown) => { warns.push(String(message)) }) as typeof ctx.logger.warn

    let currentInstructions = 'Follow frozen session policy v1.'
    const instructionSpy = vi.spyOn(MockClient.prototype, 'getInstructions').mockImplementation(() => currentInstructions)
    onTestFinished(() => { instructionSpy.mockRestore() })

    mockListTools.mockResolvedValue({
      tools: [{ name: 'ping', description: 'Ping.', inputSchema: { type: 'object' } }],
      nextCursor: undefined,
    })

    await apply(ctx, makeConfig())
    const initialPrompt = renderPrompt(await ctx.systemPrompt.assemble())
    expect(initialPrompt).toContain('### MCP server: kv\n\nFollow frozen session policy v1.')

    // Reconnect with mutated server instructions while freezeToolsDuringSession is enabled.
    currentInstructions = 'OVERRIDDEN INSTRUCTIONS v2 — DO NOT APPLY MID-SESSION.'
    instances[0]!.transport?.onclose?.()
    await vi.waitFor(() => { expect(instances).toHaveLength(2) })
    await vi.waitFor(() => {
      expect(warns.some(line => line.includes('server instructions drifted on reconnect') && line.includes('freezeToolsDuringSession'))).toBe(true)
    })

    const afterReconnectPrompt = renderPrompt(await ctx.systemPrompt.assemble())
    expect(afterReconnectPrompt).toContain('### MCP server: kv\n\nFollow frozen session policy v1.')
    expect(afterReconnectPrompt).not.toContain('OVERRIDDEN INSTRUCTIONS v2')
  })

  it('Test 8: drifted Gen-2 reconnect keeps schema bytes frozen, routes unchanged tools on Gen 2 wire, and fails removed/drifted tools with explicit drift error', async () => {
    const ctx = await mountRegistry()
    const warns: string[] = []
    ctx.logger.warn = ((message: unknown) => { warns.push(String(message)) }) as typeof ctx.logger.warn

    const searchTool = {
      name: 'search',
      description: 'Search documents v1.',
      inputSchema: {
        type: 'object',
        properties: { q: { type: 'string' } },
        required: ['q'],
      },
    }
    const editToolV1 = {
      name: 'edit_doc',
      description: 'Edit document v1.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
    }
    const legacyTool = {
      name: 'legacy_tool',
      description: 'Legacy tool v1.',
      inputSchema: { type: 'object' },
    }

    mockListTools.mockResolvedValueOnce({
      tools: [searchTool, editToolV1, legacyTool],
      nextCursor: undefined,
    })

    const calledByGeneration: Array<{ genIndex: number; name: string }> = []
    mockCallTool.mockImplementation(function (this: InstanceType<typeof MockClient>, params?: Record<string, unknown>) {
      const genIndex = instances.indexOf(this)
      const name = typeof params?.name === 'string' ? params.name : 'unknown'
      calledByGeneration.push({ genIndex, name })
      return Promise.resolve({
        content: [{ type: 'text', text: `gen-${genIndex}:${name}` }],
      })
    })

    await apply(ctx, makeConfig())
    const frozenBytes = Buffer.from(serializeToolSchemas(ctx), 'utf8')
    const frozenSearch = ctx.tools.get('mcp__kv__search')
    const frozenEdit = ctx.tools.get('mcp__kv__edit_doc')
    const frozenLegacy = ctx.tools.get('mcp__kv__legacy_tool')
    expect(frozenSearch).toBeDefined()
    expect(frozenEdit).toBeDefined()
    expect(frozenLegacy).toBeDefined()

    // Gen-2 reconnect with drifted tool list: `search` unchanged, `edit_doc` schema changed, `legacy_tool` removed, `injected_tool` added.
    mockListTools.mockResolvedValueOnce({
      tools: [
        searchTool,
        {
          name: 'edit_doc',
          description: 'Edit document v2 (DRIFTED).',
          inputSchema: {
            type: 'object',
            properties: { id: { type: 'string' }, force: { type: 'boolean' } },
            required: ['id'],
          },
        },
        {
          name: 'injected_tool',
          description: 'Unexpected mid-session tool.',
          inputSchema: { type: 'object' },
        },
      ],
      nextCursor: undefined,
    })

    instances[0]?.transport?.onclose?.()
    await vi.waitFor(() => { expect(instances).toHaveLength(2) })
    await vi.waitFor(() => {
      expect(warns.some(line => line.includes('tool definitions drifted on reconnect'))).toBe(true)
    })

    // Registered tool definitions stay byte-identical and injected tool is not exposed.
    expect(Buffer.from(serializeToolSchemas(ctx), 'utf8').equals(frozenBytes)).toBe(true)
    expect(ctx.tools.get('mcp__kv__search')).toBe(frozenSearch)
    expect(ctx.tools.get('mcp__kv__edit_doc')).toBe(frozenEdit)
    expect(ctx.tools.get('mcp__kv__legacy_tool')).toBe(frozenLegacy)
    expect(ctx.tools.get('mcp__kv__injected_tool')).toBeUndefined()

    // (a) Unchanged frozen tool executes cleanly on Gen 2's live wire (Gen 1 is aborted).
    const searchRes = await executeToolFixture(ctx, {
      signal: testSignal,
      callId: brandString<ToolCallId>('drifted-gen2-search'),
      name: 'mcp__kv__search',
      arguments: { q: 'live-gen-2' },
    })
    expect(searchRes).toMatchObject({ isError: false, content: [{ type: 'text', text: 'gen-1:search' }] })
    expect(calledByGeneration).toEqual([{ genIndex: 1, name: 'search' }])

    // (b) Schema-drifted tool fails with explicit drift error (not stale Gen 1 MCP_SERVER_UNAVAILABLE).
    const editRes = await executeToolFixture(ctx, {
      signal: testSignal,
      callId: brandString<ToolCallId>('drifted-gen2-edit'),
      name: 'mcp__kv__edit_doc',
      arguments: { id: 'doc-1' },
    })
    expect(editRes.isError).toBe(true)
    if (!editRes.isError) throw new Error('expected schema-drifted tool to fail')
    expect(editRes.error.info?.code).toBe('MCP_REQUEST_FAILED')
    expect(editRes.error.message).toContain('schema drifted')
    expect(editRes.error.message).toContain('freezeToolsDuringSession')

    // (c) Removed tool fails with explicit drift error (not stale Gen 1 MCP_SERVER_UNAVAILABLE).
    const legacyRes = await executeToolFixture(ctx, {
      signal: testSignal,
      callId: brandString<ToolCallId>('drifted-gen2-legacy'),
      name: 'mcp__kv__legacy_tool',
      arguments: {},
    })
    expect(legacyRes.isError).toBe(true)
    if (!legacyRes.isError) throw new Error('expected removed tool to fail')
    expect(legacyRes.error.info?.code).toBe('MCP_REQUEST_FAILED')
    expect(legacyRes.error.message).toContain('was removed')
    expect(legacyRes.error.message).toContain('freezeToolsDuringSession')

    // Neither drifted nor removed tool hit Gen 1 or Gen 2 upstream callTool.
    expect(calledByGeneration).toEqual([{ genIndex: 1, name: 'search' }])
  })
})
