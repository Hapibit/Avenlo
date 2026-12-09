/**
 * MCP client bridge plugin: connects to an external MCP server and registers
 * its tools on `ctx.tools` under server-qualified public names
 * (`mcp__<serverName>__<rawName>`). Each plugin instance connects to one MCP
 * server; load multiple instances in `cordis.yml` for multiple servers.
 *
 * Namespace plugin (named exports, no default export). Lifecycle is
 * effect-scoped: disposal disconnects from the server, unregisters all tools,
 * and releases the `serverName` namespace reservation. HMR hot-swaps by
 * disposing the old instance and creating a new one; identical `serverName`
 * reproduces identical public tool names.
 *
 * @module @deepseek-ai/dsh-mcp-client
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { DEFAULT_MAX_INSTRUCTION_BYTES, RECONNECT_DEFAULTS, resolveReconnectPolicy, startConnection } from './connection.ts'
import type { ReconnectConfig } from './connection.ts'
import { getMcpRegistry, redactServerConfig } from './registry.ts'
import { registerServerContext } from './server-context.ts'
import {
  DEFAULT_DEFER_LOADING_MODE,
  DEFAULT_DEFER_LOADING_THRESHOLD,
  DEFAULT_MAX_RESULT_CHARS,
  resolveDeferLoadingMode,
  resolveDeferLoadingThreshold,
  resolveMaxResultChars,
  type DeferLoadingMode,
} from './tool-search.ts'
import {
  DEFAULT_READ_CACHE_TTL_MS,
  resolveReadCacheTtlMs,
} from './read-cache.ts'
// Side-effect type import: declaration-merges `ctx.tools` onto Context.
import type {} from '@deepseek-ai/dsh-tools'

export { createMcpToolDefinition, disposeToolGeneration } from './tools.ts'
export type { McpResult, McpToolDefinitionOptions, McpToolSpilloverHandler, McpToolSummary, ToolBridgeOptions } from './tools.ts'
export {
  MCP_REGISTRY_SYMBOL,
  McpRuntimeRegistry,
  getMcpRegistry,
  redactServerConfig,
  redactUrlCredentials,
  sanitizeMcpError,
} from './registry.ts'
export type {
  McpConnectionStatus,
  McpLiveServerHandle,
  McpLiveState,
  McpReconnectDiagnostics,
  McpRedactedConfig,
  McpServerSnapshot,
} from './registry.ts'
export { compactToolInputSchema } from './schema-compact.ts'
export {
  DEFAULT_READ_RESULT_CONTEXT_LINES,
  DEFAULT_READ_RESULT_LIMIT,
  DEFAULT_READ_RESULT_LINE_LIMIT,
  DEFAULT_RESULT_STORE_MAX_ENTRIES,
  DEFAULT_RESULT_STORE_MAX_TOTAL_CHARS,
  DEFAULT_RESULT_STORE_TTL_MS,
  MAX_READ_RESULT_CONTEXT_LINES,
  MAX_READ_RESULT_LIMIT,
  MAX_READ_RESULT_LINE_LIMIT,
  MAX_READ_RESULT_MATCHES,
  McpResultStore,
  READ_RESULT_RAW_NAME,
  createMcpReadResultDefinition,
} from './result-store.ts'
export type {
  McpResultReadOptions,
  McpResultSaveMeta,
  McpResultSaved,
  McpResultSlice,
  McpResultStoreOptions,
} from './result-store.ts'
export {
  DEFAULT_READ_CACHE_MAX_ENTRIES,
  DEFAULT_READ_CACHE_MAX_TOTAL_CHARS,
  DEFAULT_READ_CACHE_TTL_MS,
  McpReadCache,
  canonicalReadCacheKey,
  resolveReadCacheTtlMs,
} from './read-cache.ts'
export type {
  McpReadCacheLoadOptions,
  McpReadCacheOptions,
} from './read-cache.ts'
export {
  DEFAULT_DEFER_LOADING_MODE,
  DEFAULT_DEFER_LOADING_THRESHOLD,
  DEFAULT_MAX_RESULT_CHARS,
  DEFAULT_SEARCH_TOP_K,
  MAX_SEARCH_TOP_K,
  McpToolSearchIndex,
  SEARCH_TOOLS_RAW_NAME,
  createMcpToolSearchDefinition,
  summarizeInputSchemaParameters,
  tokenizeToolText,
  truncateMcpContentBlocks,
  truncateMcpText,
} from './tool-search.ts'
export type {
  DeferLoadingMode,
  McpToolIndexEntry,
  McpToolSearchMatch,
  McpToolSearchOptions,
  McpTruncationSpilloverHint,
  TruncatedTextResult,
} from './tool-search.ts'
export type { ReconnectConfig, ResolvedReconnectPolicy } from './connection.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'mcp-client'

/** Services required by this plugin. */
export const inject = ['tools']

/** Default timeout for individual MCP tool calls and resource requests (ms). */
const DEFAULT_TOOL_CALL_TIMEOUT_MS = 60_000

/** Valid `serverName`, kept below the public tool-name budget. */
const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/

/**
 * Live `serverName` reservations per registration scope. Agent-scoped MCP
 * servers may reuse a namespace in another Agent, while global instances and
 * duplicates inside one Agent remain mutually exclusive.
 */
const activeServerNames = new WeakMap<object, Set<string>>()

// ---- Config ----

/** Config for connecting to an MCP server via a spawned child process over stdio. */
export interface StdioConfig {
  /** Selects child-process stdio transport. */
  transport: 'stdio'
  /**
   * Stable local namespace for this server's model-facing tool names
   * (`mcp__<serverName>__<rawName>`). Must match `[A-Za-z0-9_-]{1,32}` and be
   * unique across live mcp-client instances.
   */
  serverName: string
  /** Executable used to start the server. */
  command: string
  /** Arguments passed directly, without shell interpolation. */
  args: string[]
  /** Extra env vars merged on top of scrubbed ambient env. */
  env: Record<string, string>
  /** Working directory for the child process. */
  cwd: string
  /** Timeout per tool call or resource request in milliseconds. */
  toolCallTimeoutMs: number
  /** Fail plugin activation when the initial connection or tool synchronization fails. */
  failOnStartupError: boolean
  /** Maximum UTF-8 bytes of attributed server instructions (default 32768). */
  maxInstructionBytes?: number
  /** Automatic reconnect policy after a lost connection; omission uses the defaults. */
  reconnect?: ReconnectConfig
  /**
   * Deferred tool loading mode: `'auto'` defers tools when the server exposes
   * more than `deferLoadingThreshold` tools, `true` defers all server tools
   * except `eagerTools`, and `false` disables deferral (default `'auto'`).
   */
  deferLoading?: DeferLoadingMode
  /** Tool count threshold above which `deferLoading: 'auto'` activates deferral (integer >= 1, default 8). */
  deferLoadingThreshold?: number
  /** Raw upstream MCP tool names pinned eager even when deferred loading is active. */
  eagerTools?: readonly string[]
  /** Maximum model-facing text characters kept before deterministic head/tail truncation (integer >= 1, default 65536). */
  maxResultChars?: number
  /** Strip non-semantic JSON Schema metadata noise before registering tool definitions (default `true`). */
  compactSchemas?: boolean
  /** Short-TTL memoization window in ms for `readOnlyHint: true` tools (`0` disables caching, default 15000). */
  readCacheTtlMs?: number
}

/** Config for connecting to an MCP server over Streamable HTTP (SSE). */
export interface StreamableHttpConfig {
  /** Selects Streamable HTTP transport. */
  transport: 'streamable-http'
  /**
   * Stable local namespace for this server's model-facing tool names
   * (`mcp__<serverName>__<rawName>`). Must match `[A-Za-z0-9_-]{1,32}` and be
   * unique across live mcp-client instances.
   */
  serverName: string
  /** MCP endpoint URL. */
  url: string
  /** Additional headers attached to MCP requests. */
  headers: Record<string, string>
  /** Timeout per tool call or resource request in milliseconds. */
  toolCallTimeoutMs: number
  /** Fail plugin activation when the initial connection or tool synchronization fails. */
  failOnStartupError: boolean
  /** Maximum UTF-8 bytes of attributed server instructions (default 32768). */
  maxInstructionBytes?: number
  /** Automatic reconnect policy after a lost connection; omission uses the defaults. */
  reconnect?: ReconnectConfig
  /**
   * Deferred tool loading mode: `'auto'` defers tools when the server exposes
   * more than `deferLoadingThreshold` tools, `true` defers all server tools
   * except `eagerTools`, and `false` disables deferral (default `'auto'`).
   */
  deferLoading?: DeferLoadingMode
  /** Tool count threshold above which `deferLoading: 'auto'` activates deferral (integer >= 1, default 8). */
  deferLoadingThreshold?: number
  /** Raw upstream MCP tool names pinned eager even when deferred loading is active. */
  eagerTools?: readonly string[]
  /** Maximum model-facing text characters kept before deterministic head/tail truncation (integer >= 1, default 65536). */
  maxResultChars?: number
  /** Strip non-semantic JSON Schema metadata noise before registering tool definitions (default `true`). */
  compactSchemas?: boolean
  /** Short-TTL memoization window in ms for `readOnlyHint: true` tools (`0` disables caching, default 15000). */
  readCacheTtlMs?: number
}

/** Configuration for one stdio or Streamable HTTP MCP server. */
export type Config = StdioConfig | StreamableHttpConfig

type StdioConfigInput = Omit<StdioConfig, 'args' | 'env' | 'cwd' | 'toolCallTimeoutMs' | 'failOnStartupError'>
  & Partial<Pick<StdioConfig, 'args' | 'env' | 'cwd' | 'toolCallTimeoutMs' | 'failOnStartupError'>>
type StreamableHttpConfigInput = Omit<StreamableHttpConfig, 'headers' | 'toolCallTimeoutMs' | 'failOnStartupError'>
  & Partial<Pick<StreamableHttpConfig, 'headers' | 'toolCallTimeoutMs' | 'failOnStartupError'>>
type ConfigInput = StdioConfigInput | StreamableHttpConfigInput

const Reconnect: z<ReconnectConfig> = z.object({
  enabled: z.boolean().default(RECONNECT_DEFAULTS.enabled),
  initialDelayMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(RECONNECT_DEFAULTS.initialDelayMs),
  maxDelayMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(RECONNECT_DEFAULTS.maxDelayMs),
  maxAttempts: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(RECONNECT_DEFAULTS.maxAttempts),
})

export const Config = z.union([
  z.object({
    transport: z.const('stdio'),
    serverName: z.string().required().pattern(SERVER_NAME_PATTERN),
    command: z.string().required(),
    args: z.array(String).default([]),
    env: z.dict(String).default({}),
    cwd: z.string().default(''),
    toolCallTimeoutMs: z.number().default(DEFAULT_TOOL_CALL_TIMEOUT_MS),
    failOnStartupError: z.boolean().default(false),
    maxInstructionBytes: z.number().step(1).min(1).default(DEFAULT_MAX_INSTRUCTION_BYTES),
    reconnect: Reconnect,
    deferLoading: z.union([z.boolean(), z.const('auto')]).default(DEFAULT_DEFER_LOADING_MODE),
    deferLoadingThreshold: z.number().step(1).min(1).default(DEFAULT_DEFER_LOADING_THRESHOLD),
    eagerTools: z.array(String).default([]),
    maxResultChars: z.number().step(1).min(1).default(DEFAULT_MAX_RESULT_CHARS),
    compactSchemas: z.boolean().default(true),
    readCacheTtlMs: z.number().step(1).min(0).default(DEFAULT_READ_CACHE_TTL_MS),
  }),
  z.object({
    transport: z.const('streamable-http'),
    serverName: z.string().required().pattern(SERVER_NAME_PATTERN),
    url: z.string().required(),
    headers: z.dict(String).default({}),
    toolCallTimeoutMs: z.number().default(DEFAULT_TOOL_CALL_TIMEOUT_MS),
    failOnStartupError: z.boolean().default(false),
    maxInstructionBytes: z.number().step(1).min(1).default(DEFAULT_MAX_INSTRUCTION_BYTES),
    reconnect: Reconnect,
    deferLoading: z.union([z.boolean(), z.const('auto')]).default(DEFAULT_DEFER_LOADING_MODE),
    deferLoadingThreshold: z.number().step(1).min(1).default(DEFAULT_DEFER_LOADING_THRESHOLD),
    eagerTools: z.array(String).default([]),
    maxResultChars: z.number().step(1).min(1).default(DEFAULT_MAX_RESULT_CHARS),
    compactSchemas: z.boolean().default(true),
    readCacheTtlMs: z.number().step(1).min(0).default(DEFAULT_READ_CACHE_TTL_MS),
  }),
]) as z<ConfigInput, Config>

// ---- Plugin apply ----

/**
 * Connect one MCP server and publish its initial tool generation before activation.
 * This entry remains explicitly `async`: Cordis treats a prototype-bearing
 * ordinary function as a constructor, whose returned Promise is not startup work.
 * @param ctx - plugin context carrying the tool registry.
 * @param config - resolved transport and server namespace configuration.
 * @returns startup readiness after connection and initial tool discovery settle.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  // Fail loud at load: reconnect and bridge misconfiguration (including
  // programmatic construction that bypassed Schemastery) rejects THIS instance
  // before any effect registers.
  const reconnect = resolveReconnectPolicy(config.reconnect, `mcp-client(${config.serverName}): reconnect`)
  resolveDeferLoadingMode(config.deferLoading, `mcp-client(${config.serverName}): deferLoading`)
  resolveDeferLoadingThreshold(config.deferLoadingThreshold, `mcp-client(${config.serverName}): deferLoadingThreshold`)
  resolveMaxResultChars(config.maxResultChars, `mcp-client(${config.serverName}): maxResultChars`)
  resolveReadCacheTtlMs(config.readCacheTtlMs, `mcp-client(${config.serverName}): readCacheTtlMs`)

  // Reserve the namespace next: a duplicate `serverName` fails THIS instance
  // at load with an actionable error and leaves the earlier instance intact.
  ctx.effect(() => {
    const owner = scopeOf(ctx) ?? ctx.root
    let names = activeServerNames.get(owner)
    if (!names) {
      names = new Set()
      activeServerNames.set(owner, names)
    }
    if (names.has(config.serverName)) {
      throw new Error(
        `mcp-client: serverName "${config.serverName}" is already in use by another mcp-client instance — pick a unique serverName in cordis.yml`,
      )
    }
    names.add(config.serverName)
    return () => void names.delete(config.serverName)
  }, 'mcp-client.serverName')

  // The supervisor owns the client/transport generations, the reconnect
  // loop, and the live tool registrations; disposal stops reconnection,
  // quiesces in-flight work, and unregisters the current generation.
  const registry = getMcpRegistry(ctx)
  const connection = startConnection(ctx, config, reconnect, {
    onStateChange: () => { registry.notify() },
  })
  const rawEntry: unknown = Reflect.get(ctx.fiber, 'entry')
  const entryId = typeof rawEntry === 'object' && rawEntry !== null && typeof Reflect.get(rawEntry, 'id') === 'string'
    ? Reflect.get(rawEntry, 'id') as string
    : `mcp-server-${config.serverName}`
  const redactedConfig = redactServerConfig(config)
  ctx.effect(() => registry.register({
    id: entryId,
    config: redactedConfig,
    inspect: () => connection.inspect(),
    reconnectNow: () => connection.reconnectNow(),
  }), 'mcp-client.registry')
  registerServerContext(ctx, config.serverName, connection)
  let stopping: Promise<void> | undefined
  const dispose = (): Promise<void> => stopping ??= connection.dispose()
  // Cordis announces unload before awaiting an unfinished apply(). Closing
  // the transport here releases startup requests that are still awaiting a reply.
  // oxlint-disable-next-line typescript/no-misused-promises -- Cordis contains observer failures; the effect also awaits this promise.
  ctx.on('internal/plugin', (fiber) => {
    if (fiber !== ctx.fiber || fiber.uid !== null) return
    return dispose()
  }, { global: true })
  ctx.effect(() => dispose, 'mcp-client.connection')

  // Block plugin activation on the initial connection + tool discovery so
  // Cordis consumers observe the tools immediately after the fiber activates.
  // When failOnStartupError is true, a failed initial attempt rejects the
  // fiber (Cordis rolls it back); otherwise the error is logged and the
  // supervisor enters its reconnect loop.
  const outcome = await connection.ready
  if (outcome.error !== undefined && config.failOnStartupError) {
    throw new Error(`mcp-client(${config.serverName}): initial connection or tool synchronization failed`, { cause: outcome.error })
  }
}
