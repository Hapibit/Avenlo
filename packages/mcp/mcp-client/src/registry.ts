/**
 * Live MCP server runtime registry, secret-safe config redaction, and
 * diagnostic error sanitization. Attached to `ctx.root` via a shared
 * `Symbol.for` slot so Host management surfaces can inspect live connections
 * and trigger one-click reconnect diagnostics without duplicating runtime state.
 *
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Config } from './index.ts'
import type { McpToolSummary } from './tools.ts'

/** Shared cross-package symbol holding the root-scoped {@link McpRuntimeRegistry}. */
export const MCP_REGISTRY_SYMBOL = Symbol.for('dsh.mcp.registry')

/** Effective lifecycle status of a configured MCP server. */
export type McpConnectionStatus = 'connected' | 'connecting' | 'error' | 'disabled'

/** Live telemetry snapshot owned by one supervised connection. */
export interface McpLiveState {
  readonly status: Exclude<McpConnectionStatus, 'disabled'>
  readonly tools: readonly McpToolSummary[]
  readonly toolCount: number
  readonly lastError: string | null
  readonly connectedAt: number | null
  readonly lastLatencyMs: number | null
  readonly failedAttempts: number
}

/** Result of an explicit diagnostic reconnect and tool-list refresh. */
export interface McpReconnectDiagnostics {
  readonly ok: boolean
  readonly status: Exclude<McpConnectionStatus, 'disabled'>
  readonly latencyMs: number
  readonly toolCount: number
  readonly tools: readonly McpToolSummary[]
  readonly error?: string
}

/** Secret-free projection of one MCP server configuration (keys only, never values). */
export interface McpRedactedConfig {
  readonly serverName: string
  readonly transport: 'stdio' | 'streamable-http'
  readonly command?: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly url?: string
  readonly envKeys: readonly string[]
  readonly headerKeys: readonly string[]
}

/** Full client-safe snapshot of one MCP server instance. */
export interface McpServerSnapshot extends McpRedactedConfig {
  readonly id: string
  readonly enabled: boolean
  readonly status: McpConnectionStatus
  readonly toolCount: number
  readonly tools: readonly McpToolSummary[]
  readonly lastError: string | null
  readonly connectedAt: number | null
  readonly lastLatencyMs: number | null
}

/** Live handle registered by one active `mcp-client` plugin fiber. */
export interface McpLiveServerHandle {
  readonly id: string
  readonly config: McpRedactedConfig
  inspect(): McpLiveState
  reconnectNow(): Promise<McpReconnectDiagnostics>
}

const SENSITIVE_QUERY_KEYS = /(?:token|key|secret|password|passwd|auth|credential|signature|sig)/iu

/**
 * Strip embedded userinfo and sensitive query parameters from a URL before
 * exposing it to diagnostics or UI clients.
 * @param rawUrl - configured MCP HTTP endpoint URL.
 * @returns sanitized URL string.
 */
export function redactUrlCredentials(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.username !== '' || parsed.password !== '') {
      parsed.username = ''
      parsed.password = ''
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.test(key)) parsed.searchParams.set(key, '***')
    }
    return parsed.toString()
  } catch {
    return rawUrl
  }
}

/**
 * Sanitize an MCP transport or handshake error into a compact single-line
 * diagnostic while redacting bearer tokens, basic auth, and key-value secrets.
 * @param error - raw error thrown by transport or MCP SDK.
 * @returns redacted single-line message safe to display in UI.
 */
export function sanitizeMcpError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  const compact = raw.replace(/\s+/gu, ' ').trim()
  const redacted = compact
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/giu, '$1 [REDACTED]')
    .replace(/(authorization\s*[:=]\s*)([^\s,;]+)/giu, '$1[REDACTED]')
    .replace(/([?&](?:api[_-]?key|access[_-]?token|token|secret|password|auth)=)([^&\s]+)/giu, '$1[REDACTED]')
    .replace(/(\b(?:API_KEY|ACCESS_TOKEN|SECRET|PASSWORD|TOKEN)\s*=\s*)([^\s,;]+)/giu, '$1[REDACTED]')
  return redacted.length <= 300 ? redacted : `${redacted.slice(0, 297)}...`
}

/**
 * Project a full `mcp-client` {@link Config} into a secret-free summary.
 * Environment variable values and HTTP header values are NEVER copied — only
 * sorted key names are kept.
 * @param config - resolved plugin config.
 * @returns redacted config metadata safe for remote APIs.
 */
export function redactServerConfig(config: Config): McpRedactedConfig {
  if (config.transport === 'stdio') {
    return {
      serverName: config.serverName,
      transport: 'stdio',
      command: config.command,
      args: [...config.args],
      ...(config.cwd !== '' ? { cwd: config.cwd } : {}),
      envKeys: Object.keys(config.env).sort(),
      headerKeys: [],
    }
  }
  return {
    serverName: config.serverName,
    transport: 'streamable-http',
    url: redactUrlCredentials(config.url),
    envKeys: [],
    headerKeys: Object.keys(config.headers).sort(),
  }
}

/** Root-scoped registry tracking all live `mcp-client` plugin instances in this Host. */
export class McpRuntimeRegistry {
  private readonly handles = new Map<string, McpLiveServerHandle>()
  private readonly listeners = new Set<() => void>()

  /**
   * Register one active MCP server handle.
   * @param handle - live handle exposed by one `mcp-client` instance.
   * @returns disposer removing this exact handle on plugin unload.
   */
  register(handle: McpLiveServerHandle): () => void {
    this.handles.set(handle.config.serverName, handle)
    this.notify()
    return () => {
      if (this.handles.get(handle.config.serverName) === handle) {
        this.handles.delete(handle.config.serverName)
        this.notify()
      }
    }
  }

  /** Notify subscribers after a live handle's state or tool list changes. */
  notify(): void {
    for (const listener of [...this.listeners]) listener()
  }

  /**
   * Subscribe to server registration or connection-state updates.
   * @param listener - invoked on registry or live-state change.
   * @returns disposer removing the listener.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * Snapshot every currently mounted MCP server, sorted alphabetically by `serverName`.
   * @returns Sorted read-only snapshots of all mounted MCP servers.
   */
  list(): readonly McpServerSnapshot[] {
    return [...this.handles.values()]
      .sort((a, b) => a.config.serverName.localeCompare(b.config.serverName))
      .map(handle => this.snapshotOf(handle))
  }

  /**
   * Snapshot one live MCP server by `serverName`.
   * @param serverName - unique server namespace.
   * @returns live snapshot, or undefined when no instance with this name is mounted.
   */
  get(serverName: string): McpServerSnapshot | undefined {
    const handle = this.handles.get(serverName)
    return handle === undefined ? undefined : this.snapshotOf(handle)
  }

  /**
   * Trigger an immediate reconnect and tool-list sync on one live server.
   * @param serverName - target server namespace.
   * @returns diagnostic outcome, or undefined when no live instance is mounted.
   */
  async reconnect(serverName: string): Promise<McpReconnectDiagnostics | undefined> {
    const handle = this.handles.get(serverName)
    if (handle === undefined) return undefined
    const outcome = await handle.reconnectNow()
    this.notify()
    return outcome
  }

  private snapshotOf(handle: McpLiveServerHandle): McpServerSnapshot {
    const live = handle.inspect()
    return {
      id: handle.id,
      ...handle.config,
      enabled: true,
      status: live.status,
      toolCount: live.toolCount,
      tools: live.tools,
      lastError: live.lastError,
      connectedAt: live.connectedAt,
      lastLatencyMs: live.lastLatencyMs,
    }
  }
}

/**
 * Retrieve (or lazily attach) the root-scoped {@link McpRuntimeRegistry} for a Cordis context.
 * @param ctx - any Cordis context belonging to the Host root.
 * @returns shared live MCP registry for `ctx.root`.
 */
export function getMcpRegistry(ctx: Context): McpRuntimeRegistry {
  const root = ctx.root
  const existing: unknown = Reflect.get(root, MCP_REGISTRY_SYMBOL)
  if (existing instanceof McpRuntimeRegistry) return existing
  const registry = new McpRuntimeRegistry()
  Reflect.set(root, MCP_REGISTRY_SYMBOL, registry)
  return registry
}
