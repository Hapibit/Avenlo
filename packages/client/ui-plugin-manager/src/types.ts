/**
 * Public client-safe boundary types shared between the Host MCP server Remote
 * controller (`src/index.ts`) and the browser MCP management UI (`src/client/`).
 */

/** Transport kind for an MCP server. */
export type McpServerTransport = 'stdio' | 'streamable-http'

/** Lifecycle status of an MCP server. */
export type McpServerStatus = 'connected' | 'connecting' | 'error' | 'disabled'

/** Summary of one tool exposed by a connected MCP server. */
export interface McpToolInfo {
  /** Upstream MCP tool name. */
  readonly name: string
  /** Harness public tool name (`mcp__<serverName>__<rawName>`). */
  readonly publicName: string
  /** Tool description reported by the server. */
  readonly description: string
}

/** Secret-free view of one configured MCP server returned to clients. */
export interface McpServerInfo {
  /** Cordis entry id (e.g. `mcp-server-github`). */
  readonly id: string
  /** Unique local server namespace (`[A-Za-z0-9_-]{1,32}`). */
  readonly serverName: string
  /** Connection transport protocol. */
  readonly transport: McpServerTransport
  /** Whether this server is enabled in configuration. */
  readonly enabled: boolean
  /** Current connection status. */
  readonly status: McpServerStatus
  /** True when managed by the UI patch block (supports toggle/delete); false for hand-authored entries. */
  readonly managed: boolean
  /** Executable path/name for `stdio` servers. */
  readonly command?: string
  /** Command arguments for `stdio` servers. */
  readonly args?: string[]
  /** Optional working directory for `stdio` servers. */
  readonly cwd?: string
  /** Credential-redacted endpoint URL for `streamable-http` servers. */
  readonly url?: string
  /** Sorted environment variable NAMES configured on a `stdio` server (values are never exposed). */
  readonly envKeys: string[]
  /** Sorted HTTP header NAMES configured on a `streamable-http` server (values are never exposed). */
  readonly headerKeys: string[]
  /** Number of currently exposed tools. */
  readonly toolCount: number
  /** Exposed tools and descriptions when connected. */
  readonly tools: McpToolInfo[]
  /** Sanitized latest connection or diagnostic error, or null when healthy. */
  readonly lastError: string | null
  /** Timestamp (ms) when the active connection succeeded, or null. */
  readonly connectedAt: number | null
  /** Latest connect + tool-sync duration in milliseconds, or null. */
  readonly lastLatencyMs: number | null
}

/** Snapshot returned by `mcpListServers()`. */
export interface McpServerListResult {
  /** Whether the active Host supports writing managed MCP server configurations. */
  readonly writable: boolean
  /** Target patch file path when profile-backed, or null. */
  readonly configPath: string | null
  /** Merged live and persisted MCP server entries. */
  readonly servers: McpServerInfo[]
}

/** Input payload for adding a new MCP server configuration. */
export interface McpServerCreateInput {
  /** Unique server namespace (`[A-Za-z0-9_-]{1,32}`). */
  readonly serverName: string
  /** Transport protocol (`stdio` or `streamable-http`). */
  readonly transport: McpServerTransport
  /** Executable name or path (required for `stdio`). */
  readonly command?: string
  /** Optional argument vector for `stdio`. */
  readonly args?: string[]
  /** Optional working directory for `stdio`. */
  readonly cwd?: string
  /** Optional environment variables for `stdio` (stored locally, never echoed back). */
  readonly env?: Record<string, string>
  /** Remote MCP endpoint URL (required for `streamable-http`). */
  readonly url?: string
  /** Optional HTTP headers for `streamable-http` (stored locally, never echoed back). */
  readonly headers?: Record<string, string>
}

/** Result of an add / toggle / remove configuration mutation. */
export interface McpServerMutationResult {
  /** Whether the mutation succeeded. */
  readonly ok: boolean
  /** Updated redacted server snapshot when applicable. */
  readonly server?: McpServerInfo
  /** Actionable failure message when `ok` is false. */
  readonly error?: string
}

/** Result of one-click reconnect and tool-list diagnostics for one server. */
export interface McpServerDiagnosticResult {
  /** Whether the server connected and synchronized tools cleanly. */
  readonly ok: boolean
  /** Target server namespace. */
  readonly serverName: string
  /** Resulting server status after the diagnostic run. */
  readonly status: McpServerStatus
  /** Measured roundtrip latency in milliseconds. */
  readonly latencyMs: number
  /** Number of discovered tools. */
  readonly toolCount: number
  /** Discovered tool summaries. */
  readonly tools: McpToolInfo[]
  /** Sanitized diagnostic error, or null on success. */
  readonly error: string | null
}
