import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { Transport } from '@modelcontextprotocol/client'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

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
import {
  DEFAULT_READ_CACHE_MAX_ENTRIES,
  DEFAULT_READ_CACHE_MAX_TOTAL_CHARS,
  DEFAULT_READ_CACHE_TTL_MS,
  McpReadCache,
  canonicalReadCacheKey,
  isCacheableMcpResult,
  isMcpToolReadOnly,
  resolveReadCacheTtlMs,
} from '../src/read-cache.ts'
import { McpStatusCell } from '../src/status.ts'
import { McpSessionRefused, syncTools, type ToolBridgeOptions } from '../src/tools.ts'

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

function makeConfig(overrides: Partial<Extract<Config, { transport: 'stdio' }>> = {}): Config {
  return ConfigSchema({
    transport: 'stdio',
    serverName: 'rc',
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

function makeBridgeClient(
  tools: Array<{
    name: string
    description?: string
    inputSchema: Record<string, unknown>
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean }
  }>,
  callToolImpl: (params?: Record<string, unknown>, options?: { signal?: AbortSignal }) => Promise<unknown>,
) {
  return {
    getServerCapabilities: (): object => ({ tools: {} }),
    listTools: vi.fn(async () => ({ tools, nextCursor: undefined })),
    callTool: vi.fn(callToolImpl),
  }
}

describe('McpReadCache unit semantics and config defaults', () => {
  it('defaults readCacheTtlMs to 15_000, accepts 0 to disable, and rejects invalid values', () => {
    const stdioDefault = makeConfig()
    expect(stdioDefault.readCacheTtlMs).toBe(DEFAULT_READ_CACHE_TTL_MS)
    expect(stdioDefault.readCacheTtlMs).toBe(15_000)

    const stdioDisabled = makeConfig({ readCacheTtlMs: 0 })
    expect(stdioDisabled.readCacheTtlMs).toBe(0)

    const httpDefault = ConfigSchema({
      transport: 'streamable-http',
      serverName: 'rc-http',
      url: 'https://example.test/mcp',
      startupTimeoutMs: 30_000,
    })
    expect(httpDefault.readCacheTtlMs).toBe(15_000)

    expect(resolveReadCacheTtlMs(undefined)).toBe(15_000)
    expect(resolveReadCacheTtlMs(0)).toBe(0)
    expect(() => resolveReadCacheTtlMs(-1)).toThrow(/non-negative integer/)
    expect(() => resolveReadCacheTtlMs(1.5)).toThrow(/non-negative integer/)
    expect(() => makeConfig({ readCacheTtlMs: -1 })).toThrow()
  })

  it('hits within 15s TTL, expires lazily at 15s, canonicalizes arg keys, and isolates via structuredClone', async () => {
    let nowMs = 1_000
    const cache = new McpReadCache<{ content: Array<{ type: string; text: string }> }>({
      now: () => nowMs,
    })
    expect(cache.ttlMs).toBe(15_000)
    expect(DEFAULT_READ_CACHE_MAX_ENTRIES).toBe(64)
    expect(DEFAULT_READ_CACHE_MAX_TOTAL_CHARS).toBe(2_000_000)

    const keyA = canonicalReadCacheKey('list_docs', { a: 1, nested: { y: 2, x: 3 } })
    const keyB = canonicalReadCacheKey('list_docs', { nested: { x: 3, y: 2 }, a: 1 })
    expect(keyA).toBe(keyB)

    let calls = 0
    const loader = async () => {
      calls += 1
      return { content: [{ type: 'text', text: `v${calls}` }] }
    }

    const first = await cache.getOrLoad(keyA, undefined, loader)
    expect(calls).toBe(1)
    expect(first.content[0]?.text).toBe('v1')
    // Mutating returned object must NOT pollute the cached copy.
    first.content[0]!.text = 'MUTATED'

    nowMs += 14_999
    const second = await cache.getOrLoad(keyB, undefined, loader)
    expect(calls).toBe(1)
    expect(second.content[0]?.text).toBe('v1')

    // At exactly 15_000ms the entry expires lazily and reloads.
    nowMs += 1
    const third = await cache.getOrLoad(keyA, undefined, loader)
    expect(calls).toBe(2)
    expect(third.content[0]?.text).toBe('v2')
  })

  it('coalesces concurrent in-flight reads and isolates per-waiter AbortSignal', async () => {
    const cache = new McpReadCache<{ content: Array<{ type: string; text: string }> }>()
    const key = canonicalReadCacheKey('get_state', { id: 1 })

    const deferred = Promise.withResolvers<{ content: Array<{ type: string; text: string }> }>()
    let capturedFlightSignal: AbortSignal | undefined
    const loader = vi.fn((flightSignal: AbortSignal) => {
      capturedFlightSignal = flightSignal
      return deferred.promise
    })

    const waiter1 = new AbortController()
    const waiter2 = new AbortController()
    const p1 = cache.getOrLoad(key, waiter1.signal, loader)
    const p2 = cache.getOrLoad(key, waiter2.signal, loader)
    expect(loader).toHaveBeenCalledTimes(1)
    expect(cache.inFlightSize).toBe(1)

    // Aborting waiter 1 rejects ONLY waiter 1; flightSignal and waiter 2 stay alive.
    const abortReason = new Error('waiter-1-cancelled')
    waiter1.abort(abortReason)
    await expect(p1).rejects.toBe(abortReason)
    expect(capturedFlightSignal?.aborted).toBe(false)

    deferred.resolve({ content: [{ type: 'text', text: 'coalesced-ok' }] })
    await expect(p2).resolves.toEqual({ content: [{ type: 'text', text: 'coalesced-ok' }] })
    expect(cache.size).toBe(1)

    // When ALL waiters abort, the underlying flightSignal IS aborted cleanly.
    const key2 = canonicalReadCacheKey('get_state', { id: 2 })
    const deferred2 = Promise.withResolvers<{ content: Array<{ type: string; text: string }> }>()
    let flightSignal2: AbortSignal | undefined
    const loader2 = vi.fn((signal: AbortSignal) => {
      flightSignal2 = signal
      return deferred2.promise
    })
    const wA = new AbortController()
    const wB = new AbortController()
    const qA = cache.getOrLoad(key2, wA.signal, loader2)
    const qB = cache.getOrLoad(key2, wB.signal, loader2)
    wA.abort(new Error('cancel-A'))
    await expect(qA).rejects.toThrow('cancel-A')
    expect(flightSignal2?.aborted).toBe(false)

    wB.abort(new Error('cancel-B'))
    await expect(qB).rejects.toThrow('cancel-B')
    expect(flightSignal2?.aborted).toBe(true)
    expect(cache.inFlightSize).toBe(0)
    // Late rejection after all waiters aborted must not surface as unhandled.
    deferred2.reject(new Error('late-upstream-failure'))
    await Promise.resolve()
  })

  it('prevents stale pre-clear flights from populating cache via epoch bump and skips isError/image/rejection', async () => {
    const cache = new McpReadCache<Record<string, unknown>>()
    const key = canonicalReadCacheKey('get_items', {})
    const staleFlight = Promise.withResolvers<Record<string, unknown>>()

    const pStale = cache.getOrLoad(key, undefined, () => staleFlight.promise)
    const epochBefore = cache.currentEpoch
    cache.clear()
    expect(cache.currentEpoch).toBe(epochBefore + 1)

    // Stale flight resolves to its original caller, but MUST NOT populate the cache.
    staleFlight.resolve({ content: [{ type: 'text', text: 'stale-value' }] })
    await expect(pStale).resolves.toEqual({ content: [{ type: 'text', text: 'stale-value' }] })
    expect(cache.get(key)).toBeUndefined()

    // Safety exemptions: isError, image content blocks, and rejected promises skip cache.
    expect(isCacheableMcpResult({ content: [{ type: 'text', text: 'ok' }] })).toBe(true)
    expect(isCacheableMcpResult({ isError: true, content: [{ type: 'text', text: 'boom' }] })).toBe(false)
    expect(isCacheableMcpResult({ content: [{ type: 'image', mimeType: 'image/png', data: 'AQ==' }] })).toBe(false)

    await cache.getOrLoad(canonicalReadCacheKey('err_tool', {}), undefined, async () => ({
      isError: true,
      content: [{ type: 'text', text: 'fail' }],
    }))
    await cache.getOrLoad(canonicalReadCacheKey('img_tool', {}), undefined, async () => ({
      content: [{ type: 'image', mimeType: 'image/png', data: 'AQ==' }],
    }))
    await expect(cache.getOrLoad(canonicalReadCacheKey('throw_tool', {}), undefined, async () => {
      throw new McpSessionRefused(Promise.resolve(undefined))
    })).rejects.toBeInstanceOf(McpSessionRefused)

    expect(cache.size).toBe(0)
  })
})

describe('syncTools readOnlyHint concurrency and read-cache integration', () => {
  it('sets isConcurrencySafe ONLY when readOnlyHint===true && destructiveHint!==true (preserving default openWorldHint)', async () => {
    expect(isMcpToolReadOnly({ readOnlyHint: true })).toBe(true)
    expect(isMcpToolReadOnly({ readOnlyHint: true, destructiveHint: false })).toBe(true)
    expect(isMcpToolReadOnly({ readOnlyHint: true, destructiveHint: true })).toBe(false)
    expect(isMcpToolReadOnly({ readOnlyHint: false })).toBe(false)
    expect(isMcpToolReadOnly(undefined)).toBe(false)

    const ctx = await mountRegistry()
    const client = makeBridgeClient([
      { name: 'ro_default_open', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
      { name: 'ro_explicit_open', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true, openWorldHint: true } },
      { name: 'ro_destructive', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true, destructiveHint: true } },
      { name: 'write_tool', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false } },
      { name: 'plain_tool', inputSchema: { type: 'object' } },
    ], async () => ({ content: [{ type: 'text', text: 'ok' }] }))

    const opts: ToolBridgeOptions = {
      serverName: 'srv',
      toolCallTimeoutMs: 60_000,
      signal: testSignal,
      registrar: new McpStatusCell(() => {}),
    }
    await syncTools(client as never, ctx, opts, new Map())

    expect(ctx.tools.get('mcp__srv__ro_default_open')?.isConcurrencySafe?.({})).toBe(true)
    expect(ctx.tools.get('mcp__srv__ro_explicit_open')?.isConcurrencySafe?.({})).toBe(true)
    expect(ctx.tools.get('mcp__srv__ro_destructive')?.isConcurrencySafe?.({})).toBeUndefined()
    expect(ctx.tools.get('mcp__srv__write_tool')?.isConcurrencySafe?.({})).toBeUndefined()
    expect(ctx.tools.get('mcp__srv__plain_tool')?.isConcurrencySafe?.({})).toBeUndefined()
  })

  it('caches read-only results for 15s, coalesces in-flight calls, isolates aborts, invalidates on write, and never caches images', async () => {
    const ctx = await mountRegistry()
    let nowMs = 10_000
    const readCache = new McpReadCache({ now: () => nowMs })
    let readCounter = 0
    let imageCounter = 0
    let pendingRead: PromiseWithResolvers<unknown> | undefined
    let lastCapturedSignal: AbortSignal | undefined

    const client = makeBridgeClient([
      {
        name: 'get_doc',
        inputSchema: { type: 'object', properties: { id: { type: 'string' }, tag: { type: 'string' } } },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'update_doc',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
        annotations: { readOnlyHint: false },
      },
      {
        name: 'screenshot',
        inputSchema: { type: 'object' },
        annotations: { readOnlyHint: true },
      },
    ], async (params, options) => {
      lastCapturedSignal = options?.signal
      if (params?.name === 'get_doc') {
        readCounter += 1
        if (pendingRead !== undefined) return await pendingRead.promise
        return { content: [{ type: 'text', text: `doc-v${readCounter}` }] }
      }
      if (params?.name === 'screenshot') {
        imageCounter += 1
        return {
          content: [
            { type: 'text', text: `frame-${imageCounter}` },
            { type: 'image', mimeType: 'image/png', data: 'AQ==' },
          ],
        }
      }
      return { content: [{ type: 'text', text: 'updated' }] }
    })

    const serverLifetime = new AbortController()
    const opts: ToolBridgeOptions = {
      serverName: 'srv',
      toolCallTimeoutMs: 60_000,
      signal: serverLifetime.signal,
      registrar: new McpStatusCell(() => {}),
      readCache,
    }
    await syncTools(client as never, ctx, opts, new Map())

    // 1. 15s cache hit with different argument key order, then lazy expiry at 15s.
    const r1 = await executeToolFixture(ctx, {
      signal: testSignal,
      callId: brandString<ToolCallId>('ro-1'),
      name: 'mcp__srv__get_doc',
      arguments: { id: '1', tag: 'a' },
    })
    expect(r1).toMatchObject({ isError: false, content: [{ type: 'text', text: 'doc-v1' }] })

    nowMs += 10_000
    const r2 = await executeToolFixture(ctx, {
      signal: testSignal,
      callId: brandString<ToolCallId>('ro-2'),
      name: 'mcp__srv__get_doc',
      arguments: { tag: 'a', id: '1' },
    })
    expect(r2).toMatchObject({ isError: false, content: [{ type: 'text', text: 'doc-v1' }] })
    expect(readCounter).toBe(1)

    nowMs += 5_000
    const r3 = await executeToolFixture(ctx, {
      signal: testSignal,
      callId: brandString<ToolCallId>('ro-3'),
      name: 'mcp__srv__get_doc',
      arguments: { id: '1', tag: 'a' },
    })
    expect(r3).toMatchObject({ isError: false, content: [{ type: 'text', text: 'doc-v2' }] })
    expect(readCounter).toBe(2)

    // 2. Concurrent in-flight coalescing + single waiter abort isolation + write epoch invalidation.
    pendingRead = Promise.withResolvers()
    const ac1 = new AbortController()
    const ac2 = new AbortController()
    const flightA = executeToolFixture(ctx, {
      signal: ac1.signal,
      callId: brandString<ToolCallId>('flight-a'),
      name: 'mcp__srv__get_doc',
      arguments: { id: 'concurrent', tag: 'x' },
    })
    const flightB = executeToolFixture(ctx, {
      signal: ac2.signal,
      callId: brandString<ToolCallId>('flight-b'),
      name: 'mcp__srv__get_doc',
      arguments: { tag: 'x', id: 'concurrent' },
    })
    await vi.waitFor(() => { expect(readCounter).toBe(3) })

    ac1.abort(new Error('caller-a-stopped'))
    const resA = await flightA
    expect(resA.isError).toBe(true)
    expect(lastCapturedSignal?.aborted).toBe(false)

    // Execute a non-read-only write tool while flightB is STILL in-flight -> bumps epoch & clears cache.
    const epochBeforeWrite = readCache.currentEpoch
    const writeRes = await executeToolFixture(ctx, {
      signal: testSignal,
      callId: brandString<ToolCallId>('write-1'),
      name: 'mcp__srv__update_doc',
      arguments: { id: 'concurrent' },
    })
    expect(writeRes.isError).toBe(false)
    expect(readCache.currentEpoch).toBeGreaterThan(epochBeforeWrite)

    // Now resolve the pre-write flight: waiter B receives its result, but stale data is NOT cached.
    pendingRead.resolve({ content: [{ type: 'text', text: 'pre-write-snapshot' }] })
    pendingRead = undefined
    const resB = await flightB
    expect(resB).toMatchObject({ isError: false, content: [{ type: 'text', text: 'pre-write-snapshot' }] })

    // Next read MUST miss cache and hit upstream for fresh post-write data.
    const afterWrite = await executeToolFixture(ctx, {
      signal: testSignal,
      callId: brandString<ToolCallId>('ro-after-write'),
      name: 'mcp__srv__get_doc',
      arguments: { id: 'concurrent', tag: 'x' },
    })
    expect(afterWrite).toMatchObject({ isError: false, content: [{ type: 'text', text: 'doc-v4' }] })
    expect(readCounter).toBe(4)

    // 3. Image-bearing read-only results MUST skip caching on every call.
    const img1 = await executeToolFixture(ctx, {
      signal: testSignal,
      callId: brandString<ToolCallId>('img-1'),
      name: 'mcp__srv__screenshot',
      arguments: {},
    })
    const img2 = await executeToolFixture(ctx, {
      signal: testSignal,
      callId: brandString<ToolCallId>('img-2'),
      name: 'mcp__srv__screenshot',
      arguments: {},
    })
    expect(img1.isError).toBe(false)
    expect(img2.isError).toBe(false)
    expect(imageCounter).toBe(2)
  })
})

describe('server-lifecycle read cache invalidation across reconnect and list_changed', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    instances.length = 0
    mockConnect.mockResolvedValue(undefined)
    mockClose.mockImplementation(function (this: { transport?: Transport }) {
      this.transport?.onclose?.()
      return Promise.resolve()
    })
  })

  it('invalidates server read cache on reconnect, drifted rebind, and notifications/tools/list_changed', async () => {
    const ctx = await mountRegistry()
    const readTool = {
      name: 'get_status',
      description: 'Read server status.',
      inputSchema: { type: 'object', properties: { scope: { type: 'string' } } },
      annotations: { readOnlyHint: true },
    }
    const extraTool = {
      name: 'extra_v2',
      description: 'Added on Gen 2.',
      inputSchema: { type: 'object' },
    }
    mockListTools.mockResolvedValueOnce({ tools: [readTool], nextCursor: undefined })

    let upstreamCalls = 0
    mockCallTool.mockImplementation(async () => {
      upstreamCalls += 1
      return { content: [{ type: 'text', text: `status-${upstreamCalls}` }] }
    })

    await apply(ctx, makeConfig())
    expect(ctx.tools.get('mcp__rc__get_status')?.isConcurrencySafe?.({})).toBe(true)

    // Warm cache: 2 calls -> 1 upstream RPC.
    const s1 = await executeToolFixture(ctx, {
      signal: testSignal,
      callId: brandString<ToolCallId>('srv-1'),
      name: 'mcp__rc__get_status',
      arguments: { scope: 'all' },
    })
    const s2 = await executeToolFixture(ctx, {
      signal: testSignal,
      callId: brandString<ToolCallId>('srv-2'),
      name: 'mcp__rc__get_status',
      arguments: { scope: 'all' },
    })
    expect(s1).toMatchObject({ isError: false, content: [{ type: 'text', text: 'status-1' }] })
    expect(s2).toMatchObject({ isError: false, content: [{ type: 'text', text: 'status-1' }] })
    expect(upstreamCalls).toBe(1)

    // notifications/tools/list_changed invalidates cache even when freezeToolsDuringSession is true.
    const onChanged = mockSetNotificationHandler.mock.calls[0]?.[1] as (() => void) | undefined
    onChanged?.()
    const s3 = await executeToolFixture(ctx, {
      signal: testSignal,
      callId: brandString<ToolCallId>('srv-3'),
      name: 'mcp__rc__get_status',
      arguments: { scope: 'all' },
    })
    expect(s3).toMatchObject({ isError: false, content: [{ type: 'text', text: 'status-2' }] })
    expect(upstreamCalls).toBe(2)

    // Drifted reconnect under freezeToolsDuringSession: invalidates cache and rebinds handle cleanly.
    mockListTools.mockResolvedValueOnce({ tools: [readTool, extraTool], nextCursor: undefined })
    instances[0]?.transport?.onclose?.()
    await vi.waitFor(() => { expect(instances).toHaveLength(2) })
    await vi.waitFor(() => { expect(mockListTools).toHaveBeenCalledTimes(2) })

    const s4 = await executeToolFixture(ctx, {
      signal: testSignal,
      callId: brandString<ToolCallId>('srv-4'),
      name: 'mcp__rc__get_status',
      arguments: { scope: 'all' },
    })
    expect(s4).toMatchObject({ isError: false, content: [{ type: 'text', text: 'status-3' }] })
    expect(upstreamCalls).toBe(3)
    expect(ctx.tools.get('mcp__rc__get_status')?.isConcurrencySafe?.({})).toBe(true)
  })

  it('disables read-only caching when readCacheTtlMs is set to 0', async () => {
    const ctx = await mountRegistry()
    mockListTools.mockResolvedValue({
      tools: [
        {
          name: 'get_time',
          description: 'Read current time.',
          inputSchema: { type: 'object' },
          annotations: { readOnlyHint: true },
        },
      ],
      nextCursor: undefined,
    })

    let calls = 0
    mockCallTool.mockImplementation(async () => {
      calls += 1
      return { content: [{ type: 'text', text: `t-${calls}` }] }
    })

    await apply(ctx, makeConfig({ readCacheTtlMs: 0 }))
    const a = await executeToolFixture(ctx, {
      signal: testSignal,
      callId: brandString<ToolCallId>('zero-1'),
      name: 'mcp__rc__get_time',
      arguments: {},
    })
    const b = await executeToolFixture(ctx, {
      signal: testSignal,
      callId: brandString<ToolCallId>('zero-2'),
      name: 'mcp__rc__get_time',
      arguments: {},
    })
    expect(a).toMatchObject({ isError: false, content: [{ type: 'text', text: 't-1' }] })
    expect(b).toMatchObject({ isError: false, content: [{ type: 'text', text: 't-2' }] })
    expect(calls).toBe(2)
  })
})
