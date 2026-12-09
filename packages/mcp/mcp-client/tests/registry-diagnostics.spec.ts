/**
 * Live MCP server registry, secret redaction, error sanitization, and one-click
 * reconnect diagnostics tests.
 */
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'

const { mockConnect, mockClose, mockListTools, MockClient } = vi.hoisted(() => {
  const mockConnect = vi.fn<() => Promise<void>>()
  const mockClose = vi.fn<() => Promise<void>>()
  const mockListTools = vi.fn<(_params?: Record<string, unknown>) => Promise<unknown>>()
  class MockClient {
    transport: object | undefined = {}
    onclose?: () => void
    connect = mockConnect
    close = vi.fn(async () => {
      await mockClose()
      this.onclose?.()
    })
    listTools = mockListTools
    callTool = vi.fn()
    getServerCapabilities = () => ({ tools: {} })
    getInstructions(): string | undefined { return undefined }
  }
  return { mockConnect, mockClose, mockListTools, MockClient }
})

vi.mock('@modelcontextprotocol/client', () => ({
  Client: MockClient,
  StreamableHTTPClientTransport: vi.fn(),
}))

vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: vi.fn(),
}))

import {
  apply,
  Config as ConfigSchema,
  getMcpRegistry,
  inject,
  MCP_REGISTRY_SYMBOL,
  name,
  redactServerConfig,
  redactUrlCredentials,
  sanitizeMcpError,
} from '../src/index.ts'

beforeEach(() => {
  mockConnect.mockReset().mockResolvedValue(undefined)
  mockClose.mockReset().mockResolvedValue(undefined)
  mockListTools.mockReset().mockResolvedValue({
    tools: [
      { name: 'read_file', description: 'Read a file from disk', inputSchema: { type: 'object', properties: {} } },
      { name: 'list_dir', description: 'List directory contents', inputSchema: { type: 'object', properties: {} } },
    ],
  })
})

describe('mcp-client secret redaction and error sanitization', () => {
  it('exposes only env/header key names and strips URL credentials', () => {
    const stdio = redactServerConfig(ConfigSchema({
      transport: 'stdio',
      serverName: 'fs',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem'],
      env: { API_TOKEN: 'super-secret-value', MODE: 'strict' },
    }))
    expect(stdio).toEqual({
      serverName: 'fs',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem'],
      envKeys: ['API_TOKEN', 'MODE'],
      headerKeys: [],
    })
    expect(JSON.stringify(stdio)).not.toContain('super-secret-value')

    const http = redactServerConfig(ConfigSchema({
      transport: 'streamable-http',
      serverName: 'remote_api',
      url: 'https://user:topsecret@mcp.example.com/sse?api_key=sk-12345&version=2',
      headers: { Authorization: 'Bearer sk-live-secret', 'X-Org': 'avenlo' },
    }))
    expect(http.headerKeys).toEqual(['Authorization', 'X-Org'])
    expect(http.url).toBe('https://mcp.example.com/sse?api_key=***&version=2')
    expect(JSON.stringify(http)).not.toContain('topsecret')
    expect(JSON.stringify(http)).not.toContain('sk-12345')
    expect(JSON.stringify(http)).not.toContain('sk-live-secret')
  })

  it('sanitizes bearer tokens, authorization headers, and secret query strings in errors', () => {
    const raw = new Error('HTTP 401: Authorization: Bearer sk-very-secret-999 at https://a.test/mcp?token=abc123&ok=1')
    const sanitized = sanitizeMcpError(raw)
    expect(sanitized).not.toContain('sk-very-secret-999')
    expect(sanitized).not.toContain('abc123')
    expect(sanitized).toContain('[REDACTED]')
    expect(redactUrlCredentials('not-a-valid-url')).toBe('not-a-valid-url')
  })
})

describe('mcp-client live runtime registry and diagnostics', () => {
  it('publishes live status, tool inventory, latency, and supports manual reconnectNow() and clean disposal', async () => {
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(SystemPrompt).await()
    await ctx.plugin(ToolRuntime).await()

    const fiber = ctx.plugin({ name, inject, apply }, ConfigSchema({
      transport: 'stdio',
      serverName: 'docs',
      command: 'node',
      args: ['server.js'],
      env: { SECRET_KEY: 'never-expose-me' },
    }))
    await fiber.await()

    const registry = getMcpRegistry(ctx)
    expect(Reflect.get(ctx.root, MCP_REGISTRY_SYMBOL)).toBe(registry)

    const initial = registry.list()
    expect(initial).toHaveLength(1)
    expect(initial[0]).toMatchObject({
      serverName: 'docs',
      transport: 'stdio',
      enabled: true,
      status: 'connected',
      command: 'node',
      args: ['server.js'],
      envKeys: ['SECRET_KEY'],
      toolCount: 2,
      lastError: null,
    })
    expect(initial[0]!.tools.map(tool => tool.name)).toEqual(['read_file', 'list_dir'])
    expect(initial[0]!.lastLatencyMs).toBeGreaterThanOrEqual(0)
    expect(JSON.stringify(initial[0])).not.toContain('never-expose-me')

    // Simulate upstream server adding a third tool, then run one-click reconnect diagnostic.
    mockListTools.mockResolvedValueOnce({
      tools: [
        { name: 'read_file', description: 'Read a file from disk', inputSchema: { type: 'object', properties: {} } },
        { name: 'list_dir', description: 'List directory contents', inputSchema: { type: 'object', properties: {} } },
        { name: 'search_docs', description: 'Full-text doc search', inputSchema: { type: 'object', properties: {} } },
      ],
    })
    const diag = await registry.reconnect('docs')
    expect(diag).toBeDefined()
    expect(diag!.ok).toBe(true)
    expect(diag!.status).toBe('connected')
    expect(diag!.toolCount).toBe(3)
    expect(diag!.tools.map(tool => tool.name)).toEqual(['read_file', 'list_dir', 'search_docs'])
    expect(diag!.latencyMs).toBeGreaterThanOrEqual(0)

    expect(registry.get('docs')?.toolCount).toBe(3)

    await fiber.dispose()
    expect(registry.list()).toEqual([])
  })

  it('records sanitized error status when startup connection fails and recovers on reconnectNow()', async () => {
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(SystemPrompt).await()
    await ctx.plugin(ToolRuntime).await()

    mockConnect.mockRejectedValueOnce(new Error('ECONNREFUSED Bearer secret-token-42'))
    const fiber = ctx.plugin({ name, inject, apply }, ConfigSchema({
      transport: 'streamable-http',
      serverName: 'remote_err',
      url: 'https://mcp.example.com/rpc',
      headers: { Authorization: 'Bearer secret-token-42' },
      failOnStartupError: false,
      reconnect: { enabled: false },
    }))
    await fiber.await()

    const registry = getMcpRegistry(ctx)
    const failed = registry.get('remote_err')
    expect(failed?.status).toBe('error')
    expect(failed?.toolCount).toBe(0)
    expect(failed?.lastError).toContain('[REDACTED]')
    expect(failed?.lastError).not.toContain('secret-token-42')

    // Server comes back online -> reconnectNow() recovers to connected.
    mockConnect.mockResolvedValueOnce(undefined)
    const recovered = await registry.reconnect('remote_err')
    expect(recovered?.ok).toBe(true)
    expect(recovered?.status).toBe('connected')
    expect(recovered?.toolCount).toBe(2)
    expect(registry.get('remote_err')?.lastError).toBeNull()
  })
})
