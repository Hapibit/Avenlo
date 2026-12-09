/** Host registry-response probing for the plugin installation dialog. */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { McpServerHostController } from './mcp-servers.ts'
import type {
  McpServerCreateInput,
  McpServerDiagnosticResult,
  McpServerListResult,
  McpServerMutationResult,
} from './types.ts'

export {
  McpServerHostController,
  parseExternalMcpYaml,
  parseManagedMcpYaml,
  redactMcpUrl,
  renderManagedMcpYaml,
  sanitizeDiagnosticError,
  spliceManagedMcpYaml,
} from './mcp-servers.ts'
export type {
  McpServerCreateInput,
  McpServerDiagnosticResult,
  McpServerInfo,
  McpServerListResult,
  McpServerMutationResult,
  McpServerStatus,
  McpServerTransport,
  McpToolInfo,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    pluginRegistryProbe: PluginRegistryProbe
  }
}

/** Registry-probe deadline and process-local cache policy. */
export interface Config {
  /** Whether the dialog can compare the public npm registries. */
  registryProbeEnabled: boolean
  /** Deadline for the parallel HTTPS probes, including response cleanup. */
  registryProbeTimeoutMs: number
  /** Lifetime of a winning registry or unavailable result. */
  registryProbeCacheTtlMs: number
}

/** Compares public registry responses on the Host; the Client owns the initial selection. */
export default class PluginRegistryProbe extends TypertRemoteService {
  static Config: z<Partial<Config>, Config> = z.object({
    registryProbeEnabled: z.boolean().default(true),
    registryProbeTimeoutMs: z.natural().min(1).max(MAX_TIMER_DELAY_MS).default(1500),
    registryProbeCacheTtlMs: z.natural().default(300000),
  })

  private readonly lifetime = new AbortController()
  private readonly mcpServers: McpServerHostController
  private pending: Promise<string | null> | undefined
  private cached: { registry: string | null; expiresAt: number } | undefined

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'pluginRegistryProbe')
    this.mcpServers = new McpServerHostController(ctx)
    ctx.effect(() => async () => {
      this.lifetime.abort()
      await this.pending
    })
  }

  /**
   * List configured and live MCP tool servers without exposing secret values.
   * @returns writability flag, target patch path, and redacted server snapshots.
   */
  @Remote
  async mcpListServers(): Promise<McpServerListResult> {
    this.lifetime.signal.throwIfAborted()
    return this.mcpServers.listServers()
  }

  /**
   * Add a new managed MCP server (`stdio` or `streamable-http`) into the profile patch.
   * @param input - server configuration payload.
   * @returns mutation outcome with redacted server view on success.
   */
  @Remote
  async mcpAddServer(input: McpServerCreateInput): Promise<McpServerMutationResult> {
    this.lifetime.signal.throwIfAborted()
    return this.mcpServers.addServer(input)
  }

  /**
   * Enable or disable one managed MCP server entry.
   * @param serverName - unique server namespace.
   * @param enabled - desired active state.
   * @returns mutation outcome with updated redacted server snapshot.
   */
  @Remote
  async mcpSetServerEnabled(serverName: string, enabled: boolean): Promise<McpServerMutationResult> {
    this.lifetime.signal.throwIfAborted()
    return this.mcpServers.setServerEnabled(serverName, enabled)
  }

  /**
   * Remove one managed MCP server entry from configuration.
   * @param serverName - unique server namespace.
   * @returns mutation outcome.
   */
  @Remote
  async mcpRemoveServer(serverName: string): Promise<McpServerMutationResult> {
    this.lifetime.signal.throwIfAborted()
    return this.mcpServers.removeServer(serverName)
  }

  /**
   * Run a one-click reconnect and tool-discovery diagnostic for one MCP server.
   * @param serverName - unique server namespace.
   * @returns measured latency, resulting status, discovered tools, and sanitized error.
   */
  @Remote
  async mcpReconnectServer(serverName: string): Promise<McpServerDiagnosticResult> {
    this.lifetime.signal.throwIfAborted()
    return this.mcpServers.reconnectServer(serverName)
  }

  /**
   * Race npm and npmmirror HTTPS ping responses through the Host's fetch proxy.
   * Concurrent readers share a probe; a winner cancels and awaits the other request.
   * @returns the first registry with a successful response, or null when disabled or neither responds successfully; results are cached.
   * @throws rejects when the service has been unloaded.
   */
  @Remote
  async fastest(): Promise<string | null> {
    this.lifetime.signal.throwIfAborted()
    if (!this.config.registryProbeEnabled) return null
    if (this.cached !== undefined && this.cached.expiresAt > Date.now()) return this.cached.registry
    this.pending ??= this.probe().finally(() => { this.pending = undefined })
    return this.pending
  }

  private async probe(): Promise<string | null> {
    const finished = new AbortController()
    const signal = AbortSignal.any([this.lifetime.signal, finished.signal, AbortSignal.timeout(this.config.registryProbeTimeoutMs)])
    const requests = ['https://registry.npmjs.org/-/ping', 'https://registry.npmmirror.com/-/ping'].map(async endpoint => ({
      registry: new URL('/', endpoint).href,
      response: await fetch(endpoint, { signal, redirect: 'error' }),
    }))
    const successful = requests.map(async (request) => {
      const { registry, response } = await request
      if (!response.ok) throw new Error(`Registry ping returned HTTP ${response.status}`)
      return registry
    })
    let registry: string | null
    try {
      registry = await Promise.any(successful)
    } catch (_unavailableRegistries) {
      registry = null
    } finally {
      finished.abort()
      const responses = await Promise.allSettled(requests)
      await Promise.allSettled(responses.map(async (result) => {
        if (result.status === 'fulfilled') await result.value.response.body?.cancel()
      }))
    }
    if (!this.lifetime.signal.aborted) this.cached = { registry, expiresAt: Date.now() + this.config.registryProbeCacheTtlMs }
    return registry
  }
}
