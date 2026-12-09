/**
 * Host MCP server Remote management & `cordis.patch.yml` persistence tests:
 * - Safe YAML splicing preserving existing comments & `!!js` entries
 * - Zero plaintext secret exposure in list / mutation / diagnostic responses
 * - Merging live `Symbol.for('dsh.mcp.registry')` telemetry & delegating reconnect diagnostics
 * - Input validation (serverName pattern, transport fields, duplicates)
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import PluginRegistryProbe, {
  parseExternalMcpYaml,
  parseManagedMcpYaml,
  redactMcpUrl,
  sanitizeDiagnosticError,
  spliceManagedMcpYaml,
} from '../src/index.ts'

const MCP_REGISTRY_SYMBOL = Symbol.for('dsh.mcp.registry')

afterEach(() => {
  vi.unstubAllGlobals()
})

async function setupHost(initialYaml = '[]\n') {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mcp-host-'))
  const patchPath = join(dir, 'cordis.patch.yml')
  await writeFile(patchPath, initialYaml, 'utf8')
  const ctx = new Context()
  ctx.provide('profileContext' as never, { dir, patchPath } as never)
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  })
  await ctx.plugin(PluginRegistryProbe, PluginRegistryProbe.Config({}))
  return { ctx, probe: ctx.pluginRegistryProbe, patchPath }
}

describe('Host MCP server Remote controller', () => {
  it('adds, lists, toggles, and removes stdio & HTTP servers while preserving existing YAML and never leaking secrets', async () => {
    const existing = '# User patch header\n- id: custom-plugin\n  config:\n    cwd: !!js process.cwd()\n'
    const { probe, patchPath } = await setupHost(existing)

    const empty = await probe.mcpListServers()
    expect(empty.writable).toBe(true)
    expect(empty.servers).toEqual([])

    const addedStdio = await probe.mcpAddServer({
      serverName: 'filesystem',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
      env: { API_SECRET: 'top-secret-env-val', LOG_LEVEL: 'info' },
    })
    expect(addedStdio.ok).toBe(true)
    expect(addedStdio.server).toMatchObject({
      serverName: 'filesystem',
      transport: 'stdio',
      enabled: true,
      managed: true,
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
      envKeys: ['API_SECRET', 'LOG_LEVEL'],
      headerKeys: [],
    })
    expect(JSON.stringify(addedStdio)).not.toContain('top-secret-env-val')

    const addedHttp = await probe.mcpAddServer({
      serverName: 'remote_docs',
      transport: 'streamable-http',
      url: 'https://user:pass123@mcp.example.com/sse?api_key=sk-secret-999&mode=read',
      headers: { Authorization: 'Bearer sk-header-secret', 'X-App': 'avenlo' },
    })
    expect(addedHttp.ok).toBe(true)
    expect(addedHttp.server?.url).toBe('https://mcp.example.com/sse?api_key=***&mode=read')
    expect(addedHttp.server?.headerKeys).toEqual(['Authorization', 'X-App'])
    expect(JSON.stringify(addedHttp)).not.toContain('pass123')
    expect(JSON.stringify(addedHttp)).not.toContain('sk-secret-999')
    expect(JSON.stringify(addedHttp)).not.toContain('sk-header-secret')

    // Preserved user header & !!js expression in cordis.patch.yml.
    const onDisk = await readFile(patchPath, 'utf8')
    expect(onDisk).toContain('# User patch header')
    expect(onDisk).toContain('cwd: !!js process.cwd()')
    expect(parseManagedMcpYaml(onDisk)).toHaveLength(2)

    // List never leaks secrets.
    const listed = await probe.mcpListServers()
    expect(listed.servers.map(s => s.serverName)).toEqual(['filesystem', 'remote_docs'])
    expect(JSON.stringify(listed)).not.toContain('top-secret-env-val')
    expect(JSON.stringify(listed)).not.toContain('sk-header-secret')

    // Disable server.
    const disabled = await probe.mcpSetServerEnabled('filesystem', false)
    expect(disabled.ok).toBe(true)
    expect(disabled.server?.enabled).toBe(false)
    expect(disabled.server?.status).toBe('disabled')

    // Disabled server refuses reconnect diagnostic with disabled status.
    const diagDisabled = await probe.mcpReconnectServer('filesystem')
    expect(diagDisabled.ok).toBe(false)
    expect(diagDisabled.status).toBe('disabled')

    // Re-enable and remove both.
    const reenabled = await probe.mcpSetServerEnabled('filesystem', true)
    expect(reenabled.ok).toBe(true)
    expect(reenabled.server?.enabled).toBe(true)

    expect((await probe.mcpRemoveServer('filesystem')).ok).toBe(true)
    expect((await probe.mcpRemoveServer('remote_docs')).ok).toBe(true)
    expect((await probe.mcpListServers()).servers).toEqual([])

    const afterRemove = await readFile(patchPath, 'utf8')
    expect(afterRemove).toContain('cwd: !!js process.cwd()')
    expect(afterRemove).not.toContain('dsh-mcp-servers:start')
  })

  it('restores valid empty YAML sequence when removing the last managed server from an empty patch', () => {
    const withServer = spliceManagedMcpYaml('[]\n', [{
      id: 'mcp-server-git',
      serverName: 'git',
      transport: 'stdio',
      enabled: true,
      command: 'mcp-git',
    }])
    expect(withServer).toContain('serverName: "git"')
    expect(withServer).not.toContain('[]')
    const cleaned = spliceManagedMcpYaml(withServer, [])
    expect(cleaned).toBe('[]\n')
  })

  it('rejects invalid server names, missing command/URL, and duplicates', async () => {
    const { probe } = await setupHost()
    expect((await probe.mcpAddServer({ serverName: 'bad name!', transport: 'stdio', command: 'node' })).ok).toBe(false)
    expect((await probe.mcpAddServer({ serverName: 'empty_cmd', transport: 'stdio', command: '   ' })).ok).toBe(false)
    expect((await probe.mcpAddServer({ serverName: 'bad_url', transport: 'streamable-http', url: 'ftp://example.com' })).ok).toBe(false)

    expect((await probe.mcpAddServer({ serverName: 'demo', transport: 'stdio', command: 'node' })).ok).toBe(true)
    const dup = await probe.mcpAddServer({ serverName: 'demo', transport: 'stdio', command: 'node' })
    expect(dup.ok).toBe(false)
    expect(dup.error).toContain('already exists')
  })

  it('merges live mcp-client registry telemetry and delegates one-click reconnect diagnostics', async () => {
    const { ctx, probe } = await setupHost()
    await probe.mcpAddServer({
      serverName: 'github',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_TOKEN: 'ghp_secret_1234' },
    })

    const reconnectMock = vi.fn(async () => ({
      ok: true,
      status: 'connected' as const,
      latencyMs: 38,
      toolCount: 2,
      tools: [
        { name: 'list_issues', publicName: 'mcp__github__list_issues', description: 'List repository issues' },
        { name: 'create_pr', publicName: 'mcp__github__create_pr', description: 'Create a pull request' },
      ],
    }))
    const liveSnapshot = {
      id: 'mcp-server-github',
      serverName: 'github',
      transport: 'stdio' as const,
      enabled: true,
      status: 'connected' as const,
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      envKeys: ['GITHUB_TOKEN'],
      headerKeys: [],
      toolCount: 1,
      tools: [{ name: 'list_issues', publicName: 'mcp__github__list_issues', description: 'List repository issues' }],
      lastError: null,
      connectedAt: 1_700_000_000_000,
      lastLatencyMs: 24,
    }
    Reflect.set(ctx.root, MCP_REGISTRY_SYMBOL, {
      list: () => [liveSnapshot],
      get: (name: string) => (name === 'github' ? liveSnapshot : undefined),
      reconnect: reconnectMock,
    })

    const listed = await probe.mcpListServers()
    expect(listed.servers).toHaveLength(1)
    expect(listed.servers[0]).toMatchObject({
      serverName: 'github',
      status: 'connected',
      managed: true,
      toolCount: 1,
      lastLatencyMs: 24,
      envKeys: ['GITHUB_TOKEN'],
    })

    const diag = await probe.mcpReconnectServer('github')
    expect(reconnectMock).toHaveBeenCalledWith('github')
    expect(diag).toMatchObject({
      ok: true,
      serverName: 'github',
      status: 'connected',
      latencyMs: 38,
      toolCount: 2,
      error: null,
    })
    expect(diag.tools.map(tool => tool.name)).toEqual(['list_issues', 'create_pr'])
  })

  it('discovers unmanaged AI-authored MCP entries and patch overrides in cordis.patch.yml and triggers live HMR reconcile on external edits', async () => {
    const aiWrittenYaml = [
      '- insert:',
      '    - id: mcp-context7',
      '      name: \'@deepseek-ai/dsh-mcp-client\'',
      '      config:',
      '        serverName: context7',
      '        transport: stdio',
      '        command: npx',
      '        args:',
      '          - \'-y\'',
      '          - \'@upstash/context7-mcp\'',
      '        env:',
      '          CONTEXT7_API_KEY: super-secret-key',
      '    - id: mcp-remote-wiki',
      '      name: "@deepseek-ai/dsh-mcp-client"',
      '      config:',
      '        serverName: wiki',
      '        transport: streamable-http',
      '        url: "https://user:pass@wiki.example.com/mcp?token=abc"',
      '        headers:',
      '          Authorization: "Bearer sk-top-secret"',
    ].join('\n')
    const parsed = parseExternalMcpYaml(aiWrittenYaml)
    expect(parsed.entries).toHaveLength(2)
    expect(parsed.entries[0]).toMatchObject({
      id: 'mcp-context7',
      serverName: 'context7',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@upstash/context7-mcp'],
      enabled: true,
    })

    const { ctx, probe, patchPath } = await setupHost('[]\n')
    const reconcileProfile = vi.fn(async () => ({ warnings: [], pending: [] }))
    ctx.provide('hmr' as never, {
      reconcileProfile,
      runExclusive: async <T>(fn: () => Promise<T>) => fn(),
    } as never)

    const before = await probe.mcpListServers()
    expect(before.servers).toEqual([])
    expect(reconcileProfile).not.toHaveBeenCalled()

    // Simulate AI editing cordis.patch.yml directly with unmanaged YAML + an override disabling wiki.
    const { writeFile } = await import('node:fs/promises')
    await writeFile(
      patchPath,
      `${aiWrittenYaml}\n- id: mcp-remote-wiki\n  disabled: true\n`,
      'utf8',
    )

    const after = await probe.mcpListServers()
    expect(reconcileProfile).toHaveBeenCalledTimes(1)
    expect(after.servers.map(s => s.serverName)).toEqual(['context7', 'wiki'])
    expect(after.servers[0]).toMatchObject({
      serverName: 'context7',
      managed: false,
      enabled: true,
      command: 'npx',
      args: ['-y', '@upstash/context7-mcp'],
      envKeys: ['CONTEXT7_API_KEY'],
    })
    expect(after.servers[1]).toMatchObject({
      serverName: 'wiki',
      managed: false,
      enabled: false,
      status: 'disabled',
      headerKeys: ['Authorization'],
    })
    expect(JSON.stringify(after)).not.toContain('super-secret-key')
    expect(JSON.stringify(after)).not.toContain('sk-top-secret')
    expect(JSON.stringify(after)).not.toContain('user:pass')
    expect(JSON.stringify(after)).not.toContain('token=abc')
  })

  it('redacts URLs and sanitizes errors containing tokens', () => {
    expect(redactMcpUrl('https://alice:pw@host.test/mcp?token=abc')).toBe('https://host.test/mcp?token=***')
    const msg = sanitizeDiagnosticError(new Error('401 Authorization: Bearer sk-live-xyz123'))
    expect(msg).not.toContain('sk-live-xyz123')
    expect(msg).toContain('[REDACTED]')
  })
})
