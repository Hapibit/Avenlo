/**
 * Client-side state and Host Remote orchestration for MCP tool server
 * management and one-click connection diagnostics.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  McpServerCreateInput,
  McpServerDiagnosticResult,
  McpServerInfo,
  McpServerListResult,
  McpServerMutationResult,
} from '@deepseek-ai/dsh-client-ui-plugin-manager/types'

/** Latest diagnostic run outcome for a single MCP server. */
export interface McpDiagnosticFeedback {
  readonly ok: boolean
  readonly latencyMs: number
  readonly toolCount: number
  readonly error: string | null
  readonly timestamp: number
}

/** Transient toast notice emitted by MCP management mutations. */
export type McpNotice =
  | { readonly kind: 'added'; readonly serverName: string; readonly seq: number }
  | { readonly kind: 'removed'; readonly serverName: string; readonly seq: number }
  | { readonly kind: 'error'; readonly reason: string; readonly seq: number }

/** Snapshot exposed to the MCP management panel. */
export interface McpServersState {
  readonly status: 'idle' | 'loading' | 'ready' | 'error' | 'unavailable'
  readonly refreshing: boolean
  readonly writable: boolean
  readonly configPath: string | null
  readonly servers: readonly McpServerInfo[]
  readonly busyServers: readonly string[]
  readonly diagnosingServers: readonly string[]
  readonly diagnostics: Readonly<Record<string, McpDiagnosticFeedback>>
  readonly addOpen: boolean
  readonly adding: boolean
  readonly addError: string | null
  readonly deleteTarget: McpServerInfo | null
  readonly deleting: boolean
  readonly notice: McpNotice | null
}

/** Slot-injected face consumed by {@link McpServersPanel}. */
export interface McpServersFace {
  readonly hooks: {
    readonly mcpServers: HostObservable<McpServersState>
  }
  readonly ensure: () => void
  readonly refresh: () => void
  readonly openAdd: () => void
  readonly closeAdd: () => void
  readonly addServer: (input: McpServerCreateInput) => Promise<boolean>
  readonly setEnabled: (serverName: string, enabled: boolean) => Promise<void>
  readonly reconnect: (serverName: string) => Promise<void>
  readonly requestDelete: (server: McpServerInfo) => void
  readonly cancelDelete: () => void
  readonly confirmDelete: () => Promise<void>
  readonly dismissNotice: () => void
}

/** Structural subset of `ctx.remote.pluginRegistryProbe` tolerant of partial test mocks. */
interface MaybeMcpProbe {
  readonly mcpListServers?: () => Promise<RemoteResult<McpServerListResult>>
  readonly mcpAddServer?: (input: McpServerCreateInput) => Promise<RemoteResult<McpServerMutationResult>>
  readonly mcpSetServerEnabled?: (serverName: string, enabled: boolean) => Promise<RemoteResult<McpServerMutationResult>>
  readonly mcpRemoveServer?: (serverName: string) => Promise<RemoteResult<McpServerMutationResult>>
  readonly mcpReconnectServer?: (serverName: string) => Promise<RemoteResult<McpServerDiagnosticResult>>
}

const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/

/**
 * Validate an MCP server namespace matching Host constraints.
 * @param name - user-entered server name.
 * @returns true when valid.
 */
export function isValidMcpServerName(name: string): boolean {
  return SERVER_NAME_PATTERN.test(name.trim())
}

/**
 * Parse a user-entered argument field supporting either newline-separated or
 * shell-quoted whitespace-separated tokens.
 * @param raw - raw input string from the Add MCP Server form.
 * @returns normalized argument vector.
 */
export function parseCliArgs(raw: string): string[] {
  const args: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let tokenStarted = false

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charAt(i)
    if (quote !== null) {
      if (ch === quote) {
        quote = null
      } else if (ch === '\\' && quote === '"' && i + 1 < raw.length) {
        i += 1
        current += raw.charAt(i)
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      tokenStarted = true
      continue
    }
    if (/\s/.test(ch)) {
      if (tokenStarted || current.length > 0) {
        args.push(current)
        current = ''
        tokenStarted = false
      }
      continue
    }
    current += ch
    tokenStarted = true
  }
  if (tokenStarted || current.length > 0) args.push(current)
  return args
}

/** Initial state before the MCP panel is rendered. */
function initialMcpServersState(): McpServersState {
  return {
    status: 'idle',
    refreshing: false,
    writable: false,
    configPath: null,
    servers: [],
    busyServers: [],
    diagnosingServers: [],
    diagnostics: {},
    addOpen: false,
    adding: false,
    addError: null,
    deleteTarget: null,
    deleting: false,
    notice: null,
  }
}

function remoteFailureReason(result: { readonly ok: false; readonly error?: { readonly message?: string } }): string {
  const message = result.error?.message?.trim()
  return message !== undefined && message.length > 0 ? message : ''
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message.trim()
  return String(error)
}

/**
 * Controller managing MCP tool server reads, mutations, and diagnostic runs
 * against the Host's `pluginRegistryProbe` Remote namespace.
 */
export class McpServersController {
  private readonly store: SnapshotStore<McpServersState> = createSnapshotStore(initialMcpServersState())
  private disposed = false
  private loadSeq = 0
  private noticeSeq = 0
  private readonly ctx: ClientContext

  constructor(ctx: ClientContext) {
    this.ctx = ctx
  }

  /**
   * Read the current state snapshot.
   * @returns Current MCP servers UI state snapshot.
   */
  getSnapshot(): McpServersState {
    return this.store.getSnapshot()
  }

  /** Release controller activity on plugin unload. */
  dispose(): void {
    this.disposed = true
  }

  /**
   * Build the stable slot face passed to {@link McpServersPanel}.
   * @returns Slot face exposing reactive hook and mutation handlers.
   */
  face(): McpServersFace {
    return {
      hooks: { mcpServers: this.store },
      ensure: () => { this.ensure() },
      refresh: () => { void this.load(true) },
      openAdd: () => { this.openAdd() },
      closeAdd: () => { this.closeAdd() },
      addServer: input => this.addServer(input),
      setEnabled: (serverName, enabled) => this.setEnabled(serverName, enabled),
      reconnect: serverName => this.reconnect(serverName),
      requestDelete: (server) => { this.requestDelete(server) },
      cancelDelete: () => { this.cancelDelete() },
      confirmDelete: () => this.confirmDelete(),
      dismissNotice: () => { this.dismissNotice() },
    }
  }

  /** Load once when first rendered. */
  ensure(): void {
    if (this.store.getSnapshot().status === 'idle') {
      void this.load(false)
    }
  }

  /**
   * Refresh server list from Host.
   * @param isRefresh - Whether this load is a background refresh over an existing snapshot.
   */
  async load(isRefresh = false): Promise<void> {
    if (this.isDisposed()) return
    const probe = this.probe()
    if (typeof probe?.mcpListServers !== 'function') {
      this.patch({ status: 'unavailable', refreshing: false })
      return
    }
    const seq = ++this.loadSeq
    const current = this.store.getSnapshot()
    this.patch({
      status: current.status === 'ready' ? 'ready' : 'loading',
      refreshing: isRefresh || current.status === 'ready',
    })
    try {
      const result = await probe.mcpListServers()
      if (this.isDisposed() || seq !== this.loadSeq) return
      if (!result.ok) {
        this.patch({
          status: current.status === 'ready' ? 'ready' : 'error',
          refreshing: false,
          notice: current.status === 'ready' ? this.nextErrorNotice(remoteFailureReason(result)) : current.notice,
        })
        return
      }
      this.patch({
        status: 'ready',
        refreshing: false,
        writable: result.value.writable,
        configPath: result.value.configPath,
        servers: result.value.servers,
      })
    } catch (error) {
      if (this.isDisposed() || seq !== this.loadSeq) return
      this.patch({
        status: current.status === 'ready' ? 'ready' : 'error',
        refreshing: false,
        notice: current.status === 'ready' ? this.nextErrorNotice(errorMessage(error)) : current.notice,
      })
    }
  }

  /** Open the Add MCP Server modal. */
  openAdd(): void {
    this.patch({ addOpen: true, addError: null })
  }

  /** Close the Add MCP Server modal unless a create request is currently in flight. */
  closeAdd(): void {
    if (this.store.getSnapshot().adding) return
    this.patch({ addOpen: false, addError: null })
  }

  /**
   * Persist and mount a new managed MCP server via the Host probe.
   * @param input - New server configuration payload.
   * @returns True when the server was added and refreshed cleanly.
   */
  async addServer(input: McpServerCreateInput): Promise<boolean> {
    const probe = this.probe()
    if (typeof probe?.mcpAddServer !== 'function') {
      this.patch({ addError: '' })
      return false
    }
    this.patch({ adding: true, addError: null })
    try {
      const result = await probe.mcpAddServer(input)
      if (this.disposed) return false
      if (!result.ok) {
        this.patch({ adding: false, addError: remoteFailureReason(result) })
        return false
      }
      if (!result.value.ok) {
        this.patch({ adding: false, addError: result.value.error ?? '' })
        return false
      }
      const addedName = result.value.server?.serverName ?? input.serverName.trim()
      this.patch({
        adding: false,
        addOpen: false,
        addError: null,
        notice: { kind: 'added', serverName: addedName, seq: ++this.noticeSeq },
      })
      await this.load(true)
      return true
    } catch (error) {
      if (this.disposed) return false
      this.patch({ adding: false, addError: errorMessage(error) })
      return false
    }
  }

  /**
   * Enable or disable a managed MCP server entry.
   * @param serverName - Unique server namespace.
   * @param enabled - Desired active state.
   */
  async setEnabled(serverName: string, enabled: boolean): Promise<void> {
    const probe = this.probe()
    if (typeof probe?.mcpSetServerEnabled !== 'function') return
    if (this.store.getSnapshot().busyServers.includes(serverName)) return
    this.setBusy(serverName, true)
    try {
      const result = await probe.mcpSetServerEnabled(serverName, enabled)
      if (this.disposed) return
      if (!result.ok) {
        this.patch({ notice: this.nextErrorNotice(remoteFailureReason(result)) })
        return
      }
      if (!result.value.ok) {
        this.patch({ notice: this.nextErrorNotice(result.value.error ?? '') })
        return
      }
      await this.load(true)
    } catch (error) {
      if (this.disposed) return
      this.patch({ notice: this.nextErrorNotice(errorMessage(error)) })
    } finally {
      if (!this.disposed) this.setBusy(serverName, false)
    }
  }

  /**
   * Run a one-click reconnect and tool-discovery diagnostic for one server.
   * @param serverName - Unique server namespace.
   */
  async reconnect(serverName: string): Promise<void> {
    const probe = this.probe()
    if (typeof probe?.mcpReconnectServer !== 'function') return
    if (this.store.getSnapshot().diagnosingServers.includes(serverName)) return
    this.setDiagnosing(serverName, true)
    try {
      const result = await probe.mcpReconnectServer(serverName)
      if (this.disposed) return
      if (!result.ok) {
        const reason = remoteFailureReason(result)
        this.recordDiagnostic(serverName, {
          ok: false,
          latencyMs: 0,
          toolCount: 0,
          error: reason,
          timestamp: Date.now(),
        })
        return
      }
      const diag = result.value
      this.recordDiagnostic(serverName, {
        ok: diag.ok,
        latencyMs: diag.latencyMs,
        toolCount: diag.toolCount,
        error: diag.error,
        timestamp: Date.now(),
      })
      const updated = this.store.getSnapshot().servers.map(server => (
        server.serverName === serverName
          ? {
            ...server,
            status: diag.status,
            toolCount: diag.toolCount,
            tools: diag.tools,
            lastLatencyMs: diag.latencyMs,
            lastError: diag.error,
          }
          : server
      ))
      this.patch({ servers: updated })
      await this.load(true)
    } catch (error) {
      if (this.disposed) return
      this.recordDiagnostic(serverName, {
        ok: false,
        latencyMs: 0,
        toolCount: 0,
        error: errorMessage(error),
        timestamp: Date.now(),
      })
    } finally {
      if (!this.disposed) this.setDiagnosing(serverName, false)
    }
  }

  /**
   * Open the delete confirmation modal for a managed server.
   * @param server - Target server selected for removal.
   */
  requestDelete(server: McpServerInfo): void {
    this.patch({ deleteTarget: server })
  }

  /** Dismiss the delete confirmation modal unless removal is currently in flight. */
  cancelDelete(): void {
    if (this.store.getSnapshot().deleting) return
    this.patch({ deleteTarget: null })
  }

  /** Remove the currently targeted managed MCP server from Host configuration. */
  async confirmDelete(): Promise<void> {
    const target = this.store.getSnapshot().deleteTarget
    const probe = this.probe()
    if (target === null || typeof probe?.mcpRemoveServer !== 'function') return
    this.patch({ deleting: true })
    try {
      const result = await probe.mcpRemoveServer(target.serverName)
      if (this.disposed) return
      if (!result.ok) {
        this.patch({ deleting: false, deleteTarget: null, notice: this.nextErrorNotice(remoteFailureReason(result)) })
        return
      }
      if (!result.value.ok) {
        this.patch({ deleting: false, deleteTarget: null, notice: this.nextErrorNotice(result.value.error ?? '') })
        return
      }
      const nextDiagnostics = Object.fromEntries(
        Object.entries(this.store.getSnapshot().diagnostics).filter(([name]) => name !== target.serverName),
      )
      this.patch({
        deleting: false,
        deleteTarget: null,
        diagnostics: nextDiagnostics,
        notice: { kind: 'removed', serverName: target.serverName, seq: ++this.noticeSeq },
      })
      await this.load(true)
    } catch (error) {
      if (this.disposed) return
      this.patch({ deleting: false, deleteTarget: null, notice: this.nextErrorNotice(errorMessage(error)) })
    }
  }

  /** Clear the currently displayed toast notice. */
  dismissNotice(): void {
    this.patch({ notice: null })
  }

  private isDisposed(): boolean {
    return this.disposed
  }

  private probe(): MaybeMcpProbe | undefined {
    return this.ctx.get('remote')?.pluginRegistryProbe
  }

  private nextErrorNotice(reason: string): McpNotice {
    return { kind: 'error', reason, seq: ++this.noticeSeq }
  }

  private setBusy(serverName: string, busy: boolean): void {
    const current = this.store.getSnapshot().busyServers
    const next = busy
      ? (current.includes(serverName) ? current : [...current, serverName])
      : current.filter(item => item !== serverName)
    this.patch({ busyServers: next })
  }

  private setDiagnosing(serverName: string, active: boolean): void {
    const current = this.store.getSnapshot().diagnosingServers
    const next = active
      ? (current.includes(serverName) ? current : [...current, serverName])
      : current.filter(item => item !== serverName)
    this.patch({ diagnosingServers: next })
  }

  private recordDiagnostic(serverName: string, feedback: McpDiagnosticFeedback): void {
    this.patch({
      diagnostics: {
        ...this.store.getSnapshot().diagnostics,
        [serverName]: feedback,
      },
    })
  }

  private patch(update: Partial<McpServersState>): void {
    this.store.set({ ...this.store.getSnapshot(), ...update })
  }
}
