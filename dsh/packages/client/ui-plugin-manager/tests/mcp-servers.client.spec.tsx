// @vitest-environment jsdom
import { useSyncExternalStore } from 'react'
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ILayout, PanelInfo } from '@deepseek-ai/dsh-client-ui-layout/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
import { TestRemote, usePinnedBrowserLanguages } from '@deepseek-ai/dsh-client-test-runtime'
import * as settings from '@deepseek-ai/dsh-client-ui-settings/client'
import type {
  McpServerCreateInput,
  McpServerDiagnosticResult,
  McpServerInfo,
  McpServerListResult,
  McpServerMutationResult,
} from '../src/types.ts'
import { apply, inject, NS, PANEL_ID } from '../src/client/index.ts'
import { zh, type PluginManagerLocaleKey } from '../src/client/locales.ts'
import { McpServersPanel } from '../src/client/McpServersPanel.tsx'
import {
  McpServersController,
  parseCliArgs,
  type McpServersFace,
  type McpServersState,
} from '../src/client/mcp-store.ts'

usePinnedBrowserLanguages('zh-CN')
beforeEach(() => { localStorage.clear() })
afterEach(cleanup)

function translateZh(key: PluginManagerLocaleKey, params?: Record<string, string>): string {
  let out: string = zh[key]
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      out = out.replaceAll(`{${k}}`, v)
    }
  }
  return out
}

function makeServer(
  overrides: { [K in keyof McpServerInfo]?: McpServerInfo[K] | undefined } & { serverName: string },
): McpServerInfo {
  const { serverName, ...rest } = overrides
  const base: McpServerInfo = {
    id: `mcp-server-${serverName}`,
    serverName,
    transport: 'stdio',
    enabled: true,
    status: 'connected',
    managed: true,
    command: 'npx',
    args: ['-y', '@example/mcp-server'],
    envKeys: ['API_TOKEN'],
    headerKeys: [],
    toolCount: 2,
    tools: [
      { name: 'search_docs', publicName: `mcp__${serverName}__search_docs`, description: '检索本地文档库' },
      { name: 'read_page', publicName: `mcp__${serverName}__read_page`, description: '读取指定文档内容' },
    ],
    lastError: null,
    connectedAt: 1_700_000_000_000,
    lastLatencyMs: 38,
  }
  const merged = { ...base, ...rest }
  if (rest.command === undefined && 'command' in rest) delete merged.command
  if (rest.args === undefined && 'args' in rest) delete merged.args
  return merged as McpServerInfo
}

function renderPanel(face: McpServersFace) {
  function useMcpServers<R = McpServersState>(selector?: (state: McpServersState) => R): R {
    const snap = useSyncExternalStore(
      (listener) => face.hooks.mcpServers.subscribe(listener),
      () => face.hooks.mcpServers.getSnapshot(),
    )
    return (selector !== undefined ? selector(snap) : snap) as R
  }

  return render(
    <McpServersPanel
      useMcpServers={useMcpServers}
      ensure={face.ensure}
      refresh={face.refresh}
      openAdd={face.openAdd}
      closeAdd={face.closeAdd}
      addServer={face.addServer}
      setEnabled={face.setEnabled}
      reconnect={face.reconnect}
      requestDelete={face.requestDelete}
      cancelDelete={face.cancelDelete}
      confirmDelete={face.confirmDelete}
      dismissNotice={face.dismissNotice}
      t={translateZh as never}
    />,
  )
}

async function createBench(initialServers: McpServerInfo[] = [], options: { writable?: boolean } = {}) {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(SlotRegistry).await()
  const locale = new LocaleRuntime(ctx)
  ctx.provide('locale', locale)
  class LocaleHolder extends Service {
    constructor(serviceCtx: Context) {
      super(serviceCtx, 'localeHolder')
    }
  }
  new LocaleHolder(ctx)

  let servers = [...initialServers]
  const writable = options.writable ?? true

  const mcpListServers = vi.fn(async () => ({
    ok: true as const,
    value: {
      writable,
      configPath: writable ? '/tmp/cordis.patch.yml' : null,
      servers: [...servers],
    } satisfies McpServerListResult,
  }))

  const mcpAddServer = vi.fn(async (input: McpServerCreateInput) => {
    const created: McpServerInfo = {
      id: `mcp-server-${input.serverName}`,
      serverName: input.serverName,
      transport: input.transport,
      enabled: true,
      status: 'connecting',
      managed: true,
      ...(input.command !== undefined ? { command: input.command } : {}),
      ...(input.args !== undefined ? { args: [...input.args] } : {}),
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.url !== undefined ? { url: input.url } : {}),
      envKeys: Object.keys(input.env ?? {}).sort(),
      headerKeys: Object.keys(input.headers ?? {}).sort(),
      toolCount: 0,
      tools: [],
      lastError: null,
      connectedAt: null,
      lastLatencyMs: null,
    }
    servers = [...servers, created]
    return { ok: true as const, value: { ok: true, server: created } satisfies McpServerMutationResult }
  })

  const mcpSetServerEnabled = vi.fn(async (serverName: string, enabled: boolean) => {
    servers = servers.map((item) => (
      item.serverName === serverName
        ? { ...item, enabled, status: enabled ? 'connected' : 'disabled' }
        : item
    ))
    const updated = servers.find((item) => item.serverName === serverName)
    return {
      ok: true as const,
      value: { ok: true, ...(updated !== undefined ? { server: updated } : {}) } satisfies McpServerMutationResult,
    }
  })

  const mcpRemoveServer = vi.fn(async (serverName: string) => {
    servers = servers.filter((item) => item.serverName !== serverName)
    return { ok: true as const, value: { ok: true } satisfies McpServerMutationResult }
  })

  const mcpReconnectServer = vi.fn(async (serverName: string) => {
    const diag: McpServerDiagnosticResult = {
      ok: true,
      serverName,
      status: 'connected',
      latencyMs: 42,
      toolCount: 3,
      tools: [
        { name: 'ping', publicName: `mcp__${serverName}__ping`, description: '探测连通性' },
        { name: 'search_docs', publicName: `mcp__${serverName}__search_docs`, description: '检索本地文档库' },
        { name: 'read_page', publicName: `mcp__${serverName}__read_page`, description: '读取指定文档内容' },
      ],
      error: null,
    }
    servers = servers.map((item) => (
      item.serverName === serverName
        ? { ...item, status: 'connected', toolCount: diag.toolCount, tools: diag.tools, lastLatencyMs: diag.latencyMs, lastError: null }
        : item
    ))
    return { ok: true as const, value: diag }
  })

  new TestRemote(ctx, {
    settings: { describe: vi.fn(async () => ({ ok: true as const, value: { writable: true, hasDocument: true, namespaces: [] } })) },
    pluginInventory: { list: vi.fn(async () => ({ ok: true as const, value: { entries: [], managementAvailable: true } })) },
    pluginRegistryProbe: {
      fastest: vi.fn(async () => ({ ok: true as const, value: null })),
      mcpListServers,
      mcpAddServer,
      mcpSetServerEnabled,
      mcpRemoveServer,
      mcpReconnectServer,
    },
    pluginManager: {
      listBundles: vi.fn(async () => ({ ok: true as const, value: [] })),
      listPlugins: vi.fn(async () => ({ ok: true as const, value: [] })),
      registries: vi.fn(async () => ({ ok: true as const, value: { registry: null, fallbackRegistries: [], resolved: null } })),
    },
  })

  const panelInfo = createSnapshotStore<PanelInfo>({ activePanelId: null })
  const selectPanel = vi.fn<ILayout['selectPanel']>((activePanelId) => { panelInfo.set({ activePanelId }) })
  ctx.provide('layout', {
    panelInfo,
    selectPanel,
    beginNavigation: () => new AbortController().signal,
    toggleSidebar: vi.fn(),
    openRightbar: vi.fn(),
    closeRightbar: vi.fn(),
  })
  await ctx.plugin(settings).await()

  return {
    ctx,
    slots: ctx.get('slots') as SlotRegistry,
    panelInfo,
    selectPanel,
    mocks: { mcpListServers, mcpAddServer, mcpSetServerEnabled, mcpRemoveServer, mcpReconnectServer },
  }
}

describe('parseCliArgs', () => {
  it('parses whitespace, newline, and quoted arguments cleanly', () => {
    expect(parseCliArgs('-y "@scope/mcp server"\n--dir "/tmp/my docs"')).toEqual([
      '-y',
      '@scope/mcp server',
      '--dir',
      '/tmp/my docs',
    ])
  })
})

describe('McpServersPanel UI & interactions', () => {
  it('renders friendly empty state guidance when no MCP servers are configured', async () => {
    const b = await createBench([])
    const controller = new McpServersController(b.ctx)
    renderPanel(controller.face())

    await waitFor(() => {
      expect(screen.getByText(zh.mcpEmptyTitle)).toBeTruthy()
    })
    expect(screen.getByText(zh.mcpEmptyDescription)).toBeTruthy()
    expect(screen.getByText(zh.mcpEmptyExampleLocal)).toBeTruthy()
    expect(screen.getByText(zh.mcpEmptyExampleRemote)).toBeTruthy()
  })

  it('displays server statuses with pure status dots, collapsible tool inventory, and error details', async () => {
    const b = await createBench([
      makeServer({ serverName: 'docs', status: 'connected' }),
      makeServer({
        serverName: 'remote_api',
        transport: 'streamable-http',
        command: undefined,
        args: undefined,
        url: 'https://mcp.example.com/rpc',
        envKeys: [],
        headerKeys: ['Authorization'],
        status: 'error',
        toolCount: 0,
        tools: [],
        lastError: 'HTTP 502 Bad Gateway',
        lastLatencyMs: null,
      }),
      makeServer({
        serverName: 'paused_tool',
        enabled: false,
        status: 'disabled',
        toolCount: 0,
        tools: [],
      }),
    ])
    const controller = new McpServersController(b.ctx)
    renderPanel(controller.face())

    await waitFor(() => {
      expect(screen.getByText('docs')).toBeTruthy()
    })
    expect(screen.getByText('remote_api')).toBeTruthy()
    expect(screen.getByText('paused_tool')).toBeTruthy()

    // Pure status dot semantics (done / error / idle)
    const docsCard = document.querySelector('[data-mcp-server="docs"]') as HTMLElement
    expect(docsCard.querySelector('[data-state="done"]')).toBeTruthy()
    const errorCard = document.querySelector('[data-mcp-server="remote_api"]') as HTMLElement
    expect(errorCard.querySelector('[data-state="error"]')).toBeTruthy()
    expect(within(errorCard).getByText('HTTP 502 Bad Gateway')).toBeTruthy()
    expect(within(errorCard).getByText('Authorization')).toBeTruthy()

    // Collapsible native <details> tool list reveals tool names and descriptions
    const toggle = within(docsCard).getByText('查看工具清单（2）')
    fireEvent.click(toggle)
    expect(within(docsCard).getByText('search_docs')).toBeTruthy()
    expect(within(docsCard).getByText('检索本地文档库')).toBeTruthy()
    expect(within(docsCard).getByText('read_page')).toBeTruthy()
  })

  it('adds both stdio and streamable-http MCP servers via modal with validation', async () => {
    const b = await createBench([])
    const controller = new McpServersController(b.ctx)
    renderPanel(controller.face())

    await waitFor(() => { expect(screen.getByText(zh.mcpEmptyTitle)).toBeTruthy() })

    // Open Add modal
    fireEvent.click(screen.getAllByRole('button', { name: zh.mcpAddServer })[0]!)
    const dialog = await screen.findByRole('dialog', { name: zh.mcpAddTitle })

    // Submit empty -> validation error
    fireEvent.click(within(dialog).getByRole('button', { name: zh.mcpAddSubmit }))
    expect(within(dialog).getByRole('alert').textContent).toBe(zh.mcpValidationName)

    // Fill stdio server + env var row
    fireEvent.change(within(dialog).getByLabelText(zh.mcpFieldName), { target: { value: 'local_fs' } })
    fireEvent.change(within(dialog).getByLabelText(zh.mcpFieldCommand), { target: { value: 'npx' } })
    fireEvent.change(within(dialog).getByLabelText(zh.mcpFieldArgs), { target: { value: '-y @mcp/fs "/work dir"' } })
    fireEvent.click(within(dialog).getByRole('button', { name: zh.mcpKvAdd }))
    const keyInput = within(dialog).getByPlaceholderText(zh.mcpKvKeyPlaceholder)
    const valInput = within(dialog).getByPlaceholderText(zh.mcpKvValuePlaceholder)
    fireEvent.change(keyInput, { target: { value: 'FS_TOKEN' } })
    fireEvent.change(valInput, { target: { value: 'super-secret-value' } })

    fireEvent.click(within(dialog).getByRole('button', { name: zh.mcpAddSubmit }))

    await waitFor(() => {
      expect(b.mocks.mcpAddServer).toHaveBeenCalledWith({
        serverName: 'local_fs',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@mcp/fs', '/work dir'],
        env: { FS_TOKEN: 'super-secret-value' },
      })
    })
    await waitFor(() => { expect(screen.getByText('local_fs')).toBeTruthy() })
    // Secret value is never echoed back in rendered DOM
    expect(document.body.textContent).not.toContain('super-secret-value')
    expect(document.body.textContent).toContain('FS_TOKEN')

    // Now add an HTTP/SSE server
    fireEvent.click(screen.getByRole('button', { name: zh.mcpAddServer }))
    const httpDialog = await screen.findByRole('dialog', { name: zh.mcpAddTitle })
    fireEvent.click(within(httpDialog).getByRole('tab', { name: zh.mcpTransportHttpOption }))
    fireEvent.change(within(httpDialog).getByLabelText(zh.mcpFieldName), { target: { value: 'cloud_mcp' } })
    fireEvent.change(within(httpDialog).getByLabelText(zh.mcpFieldUrl), { target: { value: 'https://mcp.cloud.test/v1' } })
    fireEvent.click(within(httpDialog).getByRole('button', { name: zh.mcpAddSubmit }))

    await waitFor(() => {
      expect(b.mocks.mcpAddServer).toHaveBeenLastCalledWith({
        serverName: 'cloud_mcp',
        transport: 'streamable-http',
        url: 'https://mcp.cloud.test/v1',
      })
    })
    await waitFor(() => { expect(screen.getByText('cloud_mcp')).toBeTruthy() })
  })

  it('supports enable/disable toggle, one-click reconnect diagnostics with latency & tool count, and two-step delete', async () => {
    const b = await createBench([makeServer({ serverName: 'github', toolCount: 2 })])
    const controller = new McpServersController(b.ctx)
    renderPanel(controller.face())

    await waitFor(() => { expect(screen.getByText('github')).toBeTruthy() })

    // One-click reconnect diagnostics
    fireEvent.click(screen.getByRole('button', { name: zh.mcpReconnect }))
    await waitFor(() => {
      expect(b.mocks.mcpReconnectServer).toHaveBeenCalledWith('github')
    })
    await waitFor(() => {
      expect(screen.getByText('诊断通过 · 耗时 42 毫秒 · 已发现 3 个工具')).toBeTruthy()
    })

    // Disable toggle
    const toggle = screen.getByRole('switch', { name: '启用或停用 github' })
    fireEvent.click(toggle)
    await waitFor(() => {
      expect(b.mocks.mcpSetServerEnabled).toHaveBeenCalledWith('github', false)
    })

    // Delete requires two-step confirmation
    fireEvent.click(screen.getByRole('button', { name: '删除服务 github' }))
    const confirmDialog = await screen.findByRole('dialog', { name: '删除「github」？' })
    expect(b.mocks.mcpRemoveServer).not.toHaveBeenCalled()

    fireEvent.click(within(confirmDialog).getByRole('button', { name: zh.mcpDeleteConfirmAction }))
    await waitFor(() => {
      expect(b.mocks.mcpRemoveServer).toHaveBeenCalledWith('github')
    })
    await waitFor(() => {
      expect(screen.getByText(zh.mcpEmptyTitle)).toBeTruthy()
    })
  })

  it('registers plugins.tab, settings.section, and pluginNavigation.openMcp() through apply(ctx)', async () => {
    const b = await createBench([])
    b.slots.register({
      name: 'root',
      children: {
        'main': { kind: 'keyed', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
        'sidebar.panellist': { kind: 'list', scope: 'root' },
        'settings.section': { kind: 'list', scope: 'root' },
      },
    } as never, () => null)

    await b.ctx.plugin({ inject: [...inject], apply }).await()

    const pluginTabs = b.slots.entries('plugins.tab')
    const mcpTab = pluginTabs.find((entry) => entry.options.id === 'mcp-servers')
    expect(mcpTab).toBeTruthy()
    expect(mcpTab?.locale).toBe(NS)
    expect(resolveSlotLabel(mcpTab?.options.label)).toBe(zh.mcpTabLabel)

    const settingsSections = b.slots.entries('settings.section')
    const mcpSection = settingsSections.find((entry) => entry.options.id === 'mcp-servers')
    expect(mcpSection).toBeTruthy()
    expect(resolveSlotLabel(mcpSection?.options.label)).toBe(zh.mcpSettingsNav)

    // Lazy loading: registering slots does not trigger unsolicited RPC before panel mount
    expect(b.mocks.mcpListServers).not.toHaveBeenCalled()

    // Cross-plugin navigation opens the Plugins panel directly on the mcp-servers tab
    b.ctx.pluginNavigation.openMcp()
    expect(b.panelInfo.getSnapshot().activePanelId).toBe(PANEL_ID)
    const mainEntry = b.slots.entries('main')[0]!
    expect(mainEntry.store && 'create' in mainEntry.store).toBe(true)
    if (mainEntry.store && 'create' in mainEntry.store) {
      expect(mainEntry.store.create().getSnapshot()).toEqual({ tab: 'mcp-servers', view: { kind: 'list' } })
    }
  })
})
