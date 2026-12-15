/**
 * Host-side MCP server inspection, managed `cordis.patch.yml` persistence,
 * secret redaction, and one-click connection diagnostics.
 *
 * Bridges live `@deepseek-ai/dsh-mcp-client` instances registered on `ctx.root`
 * via `Symbol.for('dsh.mcp.registry')` with profile patch persistence
 * (`profileContext.patchPath`). Secret values (`env`, `headers`, URL credentials)
 * are stored only on disk with `0o600` permissions and NEVER returned to clients.
 */

import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {
  McpServerCreateInput,
  McpServerDiagnosticResult,
  McpServerInfo,
  McpServerListResult,
  McpServerMutationResult,
  McpServerStatus,
  McpServerTransport,
  McpToolInfo,
} from './types.ts'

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

/** Shared cross-package symbol matching `@deepseek-ai/dsh-mcp-client`'s root registry. */
const MCP_REGISTRY_SYMBOL = Symbol.for('dsh.mcp.registry')

/** Cordis package name for MCP client entries. */
const MCP_CLIENT_PACKAGE = '@deepseek-ai/dsh-mcp-client'

/** Valid serverName pattern matching `@deepseek-ai/dsh-mcp-client`. */
const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/

/** Managed YAML section markers inside `cordis.patch.yml`. */
const BLOCK_START = '# >>> dsh-mcp-servers:start'
const BLOCK_END = '# <<< dsh-mcp-servers:end'

/** Maximum timeout for fallback HTTP endpoint diagnostic probes (ms). */
const FALLBACK_PROBE_TIMEOUT_MS = 5_000

const SENSITIVE_QUERY_KEYS = /(?:token|key|secret|password|passwd|auth|credential|signature|sig)/iu

/** Internal persisted representation stored in `cordis.patch.yml`'s managed block. */
interface PersistedMcpServer {
  readonly id: string
  readonly serverName: string
  readonly transport: McpServerTransport
  readonly enabled: boolean
  readonly command?: string
  readonly args?: string[]
  readonly cwd?: string
  readonly env?: Record<string, string>
  readonly url?: string
  readonly headers?: Record<string, string>
}

interface LiveRegistrySnapshot {
  readonly id: string
  readonly serverName: string
  readonly transport: McpServerTransport
  readonly enabled: boolean
  readonly status: McpServerStatus
  readonly command?: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly url?: string
  readonly envKeys: readonly string[]
  readonly headerKeys: readonly string[]
  readonly toolCount: number
  readonly tools: readonly McpToolInfo[]
  readonly lastError: string | null
  readonly connectedAt: number | null
  readonly lastLatencyMs: number | null
}

interface LiveRegistryReconnectResult {
  readonly ok: boolean
  readonly status: Exclude<McpServerStatus, 'disabled'>
  readonly latencyMs: number
  readonly toolCount: number
  readonly tools: readonly McpToolInfo[]
  readonly error?: string
}

interface LiveRegistryLike {
  list(): readonly LiveRegistrySnapshot[]
  get(serverName: string): LiveRegistrySnapshot | undefined
  reconnect(serverName: string): Promise<LiveRegistryReconnectResult | undefined>
}

interface LoaderEntryLike {
  readonly options: {
    readonly id?: string
    readonly name?: string
    readonly disabled?: boolean
    readonly config?: Record<string, unknown>
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isLiveRegistry(value: unknown): value is LiveRegistryLike {
  return isObject(value)
    && typeof value.list === 'function'
    && typeof value.get === 'function'
    && typeof value.reconnect === 'function'
}

/**
 * Redact embedded credentials and sensitive query parameters from a URL.
 * @param rawUrl - Raw MCP server URL string.
 * @returns Redacted URL safe for client inspection.
 */
export function redactMcpUrl(rawUrl: string): string {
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
 * Sanitize diagnostic errors to prevent secret leakage into client payloads.
 * @param error - Caught error value or diagnostic text.
 * @returns Bounded single-line diagnostic string with secrets redacted.
 */
export function sanitizeDiagnosticError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  const compact = raw.replace(/\s+/gu, ' ').trim()
  const redacted = compact
    .replace(/\b(Bearer|Basic)\s+[a-z0-9._~+/=-]{4,}/giu, '$1 [REDACTED]')
    .replace(/(authorization\s*[:=]\s*)([^\s,;]+)/giu, '$1[REDACTED]')
    .replace(/([?&](?:api[_-]?key|access[_-]?token|token|secret|password|auth)=)([^&\s]+)/giu, '$1[REDACTED]')
    .replace(/(\b(?:API_KEY|ACCESS_TOKEN|SECRET|PASSWORD|TOKEN)\s*=\s*)([^\s,;]+)/giu, '$1[REDACTED]')
  return redacted.length <= 300 ? redacted : `${redacted.slice(0, 297)}...`
}

function getLiveRegistry(ctx: Context): LiveRegistryLike | undefined {
  const candidate: unknown = Reflect.get(ctx.root, MCP_REGISTRY_SYMBOL)
  return isLiveRegistry(candidate) ? candidate : undefined
}

function readPatchPath(ctx: Context, overridePath?: string): string | null {
  if (overridePath !== undefined && overridePath.trim() !== '') return overridePath
  const profile: unknown = ctx.get('profileContext')
  if (isObject(profile) && typeof profile.patchPath === 'string' && profile.patchPath.trim() !== '') {
    return profile.patchPath
  }
  return null
}

function readHomePatchPath(ctx: Context, patchPath: string | null): string | null {
  const profile: unknown = ctx.get('profileContext')
  if (!isObject(profile) || typeof profile.home !== 'string' || profile.home.trim() === '') return null
  const candidate = join(profile.home, 'cordis.patch.yml')
  if (patchPath !== null && resolve(candidate) === resolve(patchPath)) return null
  return candidate
}

interface HmrReconcilerLike {
  reconcileProfile(requiredIds?: readonly string[]): Promise<unknown>
  runExclusive?<T>(task: () => Promise<T>): Promise<T>
}

function isHmrReconcilerLike(value: unknown): value is HmrReconcilerLike {
  return isObject(value) && typeof value.reconcileProfile === 'function'
}

function getHmrReconciler(ctx: Context): HmrReconcilerLike | undefined {
  const hmr: unknown = ctx.get('hmr')
  return isHmrReconcilerLike(hmr) ? hmr : undefined
}

function readLoaderMcpEntries(ctx: Context): readonly LoaderEntryLike[] {
  const loader: unknown = ctx.get('loader')
  if (!isObject(loader) || typeof loader.entries !== 'function') return []
  const raw: unknown = (loader.entries as () => unknown)()
  if (raw === null || raw === undefined || typeof raw !== 'object' || !(Symbol.iterator in raw)) return []
  const result: LoaderEntryLike[] = []
  for (const item of raw as Iterable<unknown>) {
    if (!isObject(item) || !isObject(item.options)) continue
    if (item.options.name === MCP_CLIENT_PACKAGE) {
      result.push({ options: item.options })
    }
  }
  return result
}

function sortedKeys(record: Record<string, unknown> | undefined): string[] {
  if (record === undefined) return []
  return Object.keys(record).sort()
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function toStringRecord(value: unknown): Record<string, string> {
  if (!isObject(value)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value)) {
    const key = k.trim()
    if (key === '') continue
    out[key] = typeof v === 'string' ? v : String(v)
  }
  return out
}

function entryIdFor(serverName: string): string {
  return `mcp-server-${serverName}`
}

/**
 * Serialize managed MCP server entries as a valid YAML 1.2 block sequence snippet
 * wrapped in comment markers. Every string value is JSON-quoted so special YAML
 * characters can never break `cordis.patch.yml` parsing.
 * @param servers - Managed server records to serialize.
 * @returns Managed YAML block string, or an empty string when `servers` is empty.
 */
export function renderManagedMcpYaml(servers: readonly PersistedMcpServer[]): string {
  if (servers.length === 0) return ''
  const lines: string[] = [BLOCK_START, '- insert:']
  for (const server of servers) {
    lines.push(`    - id: ${JSON.stringify(server.id)}`)
    lines.push(`      name: ${JSON.stringify(MCP_CLIENT_PACKAGE)}`)
    if (!server.enabled) lines.push('      disabled: true')
    lines.push('      config:')
    lines.push(`        serverName: ${JSON.stringify(server.serverName)}`)
    lines.push(`        transport: ${JSON.stringify(server.transport)}`)
    if (server.transport === 'stdio') {
      lines.push(`        command: ${JSON.stringify(server.command ?? '')}`)
      if (server.args !== undefined && server.args.length > 0) {
        lines.push(`        args: ${JSON.stringify(server.args)}`)
      }
      if (server.cwd !== undefined && server.cwd !== '') {
        lines.push(`        cwd: ${JSON.stringify(server.cwd)}`)
      }
      if (server.env !== undefined && Object.keys(server.env).length > 0) {
        lines.push('        env:')
        for (const key of Object.keys(server.env).sort()) {
          lines.push(`          ${JSON.stringify(key)}: ${JSON.stringify(server.env[key] ?? '')}`)
        }
      }
    } else {
      lines.push(`        url: ${JSON.stringify(server.url ?? '')}`)
      if (server.headers !== undefined && Object.keys(server.headers).length > 0) {
        lines.push('        headers:')
        for (const key of Object.keys(server.headers).sort()) {
          lines.push(`          ${JSON.stringify(key)}: ${JSON.stringify(server.headers[key] ?? '')}`)
        }
      }
    }
  }
  lines.push(BLOCK_END)
  return lines.join('\n')
}

function parseJsonScalar(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  try {
    return JSON.parse(trimmed)
  } catch {
    return trimmed.replace(/^['"]|['"]$/gu, '')
  }
}

/**
 * Parse the managed MCP server block from `cordis.patch.yml` text.
 * Leaves all user-authored YAML outside the block untouched.
 * @param content - Full `cordis.patch.yml` file text.
 * @returns Parsed managed server entries.
 */
export function parseManagedMcpYaml(content: string): PersistedMcpServer[] {
  const start = content.indexOf(BLOCK_START)
  if (start === -1) return []
  const end = content.indexOf(BLOCK_END, start)
  if (end === -1) return []
  const body = content.slice(start + BLOCK_START.length, end)
  const lines = body.split(/\r?\n/u)
  const servers: PersistedMcpServer[] = []

  interface MutableServer {
    id: string
    serverName: string
    transport: McpServerTransport
    enabled: boolean
    command?: string
    args?: string[]
    cwd?: string
    env: Record<string, string>
    url?: string
    headers: Record<string, string>
  }

  let current: MutableServer | undefined
  let activeDict: 'env' | 'headers' | undefined

  const flush = (): void => {
    if (current === undefined || current.serverName === '') return
    servers.push({
      id: current.id || entryIdFor(current.serverName),
      serverName: current.serverName,
      transport: current.transport,
      enabled: current.enabled,
      ...(current.command !== undefined ? { command: current.command } : {}),
      ...(current.args !== undefined && current.args.length > 0 ? { args: current.args } : {}),
      ...(current.cwd !== undefined && current.cwd !== '' ? { cwd: current.cwd } : {}),
      ...(Object.keys(current.env).length > 0 ? { env: current.env } : {}),
      ...(current.url !== undefined ? { url: current.url } : {}),
      ...(Object.keys(current.headers).length > 0 ? { headers: current.headers } : {}),
    })
  }

  for (const line of lines) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    const idMatch = /^\s{4}-\s+id:\s*(.+)$/u.exec(line)
    const rawId = idMatch?.[1]
    if (rawId !== undefined) {
      flush()
      activeDict = undefined
      current = {
        id: String(parseJsonScalar(rawId)),
        serverName: '',
        transport: 'stdio',
        enabled: true,
        env: {},
        headers: {},
      }
      continue
    }
    if (current === undefined) continue
    if (/^\s{6}disabled:\s*(.+)$/u.test(line)) {
      activeDict = undefined
      const val = parseJsonScalar(line.slice(line.indexOf(':') + 1))
      current.enabled = val !== true
      continue
    }
    if (/^\s{8}env:\s*$/u.test(line)) {
      activeDict = 'env'
      continue
    }
    if (/^\s{8}headers:\s*$/u.test(line)) {
      activeDict = 'headers'
      continue
    }
    if (activeDict !== undefined && /^\s{10}/.test(line)) {
      const sep = line.indexOf(':')
      if (sep !== -1) {
        const key = String(parseJsonScalar(line.slice(0, sep)))
        const val = String(parseJsonScalar(line.slice(sep + 1)))
        if (key !== '') current[activeDict][key] = val
      }
      continue
    }
    activeDict = undefined
    const configField = /^\s{8}([A-Za-z]+):\s*(.*)$/u.exec(line)
    if (configField === null) continue
    const [, field, rawVal] = configField
    const parsed = parseJsonScalar(rawVal ?? '')
    switch (field) {
      case 'serverName':
        if (typeof parsed === 'string') current.serverName = parsed
        break
      case 'transport':
        if (parsed === 'stdio' || parsed === 'streamable-http') current.transport = parsed
        break
      case 'command':
        if (typeof parsed === 'string') current.command = parsed
        break
      case 'args':
        current.args = toStringArray(parsed)
        break
      case 'cwd':
        if (typeof parsed === 'string') current.cwd = parsed
        break
      case 'url':
        if (typeof parsed === 'string') current.url = parsed
        break
      default:
    }
  }
  flush()
  return servers
}

/**
 * Splice the managed MCP YAML block into an existing `cordis.patch.yml` string
 * without corrupting user comments, `!!js` expressions, or empty `[]` files.
 * @param existing - Existing `cordis.patch.yml` text.
 * @param servers - Managed server entries to persist.
 * @returns Updated `cordis.patch.yml` text ending with a newline.
 */
export function spliceManagedMcpYaml(existing: string, servers: readonly PersistedMcpServer[]): string {
  const block = renderManagedMcpYaml(servers)
  const start = existing.indexOf(BLOCK_START)
  const end = start === -1 ? -1 : existing.indexOf(BLOCK_END, start)
  const withoutBlock = start !== -1 && end !== -1
    ? `${existing.slice(0, start).trimEnd()}\n${existing.slice(end + BLOCK_END.length).trimStart()}`.trim()
    : existing.trim()

  // Strip comments to check whether the remaining YAML content is empty or bare `[]`.
  const nonComment = withoutBlock
    .split(/\r?\n/u)
    .filter(line => !line.trim().startsWith('#'))
    .join('\n')
    .trim()

  if (block === '') {
    if (nonComment === '' || nonComment === '[]') {
      const commentsOnly = withoutBlock
        .split(/\r?\n/u)
        .filter(line => line.trim().startsWith('#'))
        .join('\n')
      return commentsOnly === '' ? '[]\n' : `${commentsOnly}\n[]\n`
    }
    return `${withoutBlock}\n`
  }

  if (nonComment === '' || nonComment === '[]') {
    const commentsOnly = withoutBlock
      .split(/\r?\n/u)
      .filter(line => line.trim().startsWith('#'))
      .join('\n')
    return commentsOnly === '' ? `${block}\n` : `${commentsOnly}\n${block}\n`
  }

  return `${withoutBlock}\n\n${block}\n`
}

async function readPatchFile(patchPath: string): Promise<string> {
  try {
    return await readFile(patchPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '[]\n'
    throw error
  }
}

async function writeFileAtomicSecure(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const tmpPath = join(dirname(filePath), `.${randomBytes(6).toString('hex')}.mcp.tmp`)
  try {
    await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
    await rename(tmpPath, filePath)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw error
  }
}

function stripYamlComment(raw: string): string {
  let quote: '"' | '\'' | null = null
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charAt(i)
    if (quote !== null) {
      if (ch === '\\' && quote === '"') {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === '\'') {
      quote = ch
      continue
    }
    if (ch === '#' && (i === 0 || /\s/u.test(raw.charAt(i - 1)))) {
      return raw.slice(0, i).trimEnd()
    }
  }
  return raw.trimEnd()
}

function parseYamlScalar(raw: string): unknown {
  const cleaned = stripYamlComment(raw).trim()
  if (cleaned === '' || cleaned === 'null' || cleaned === '~') return undefined
  if (cleaned === 'true') return true
  if (cleaned === 'false') return false
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    try {
      return JSON.parse(cleaned)
    } catch {
      const inner = cleaned.slice(1, -1).trim()
      if (inner === '') return []
      const items: string[] = []
      let current = ''
      let quote: '"' | '\'' | null = null
      for (let i = 0; i < inner.length; i += 1) {
        const ch = inner.charAt(i)
        if (quote !== null) {
          if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
            current += inner.charAt(i + 1)
            i += 1
            continue
          }
          if (ch === quote) {
            quote = null
            continue
          }
          current += ch
          continue
        }
        if (ch === '"' || ch === '\'') {
          quote = ch
          continue
        }
        if (ch === ',') {
          const item = current.trim()
          if (item !== '') items.push(item)
          current = ''
          continue
        }
        current += ch
      }
      const last = current.trim()
      if (last !== '') items.push(last)
      return items
    }
  }
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    try {
      return JSON.parse(cleaned)
    } catch {
      return cleaned.slice(1, -1)
    }
  }
  if (cleaned.startsWith('\'') && cleaned.endsWith('\'') && cleaned.length >= 2) {
    return cleaned.slice(1, -1).replaceAll('\'\'', '\'')
  }
  return cleaned
}

function yamlScalarToString(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value)
  }
  if (value === undefined || value === null) return ''
  return JSON.stringify(value)
}

function splitKeyValue(text: string): [string, string] | undefined {
  let quote: '"' | '\'' | null = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i)
    if (quote !== null) {
      if (ch === '\\' && quote === '"') {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === '\'') {
      quote = ch
      continue
    }
    if (ch === ':' && (i + 1 === text.length || /\s/u.test(text.charAt(i + 1)))) {
      const key = yamlScalarToString(parseYamlScalar(text.slice(0, i))).trim()
      if (key === '') return undefined
      return [key, text.slice(i + 1).trim()]
    }
  }
  return undefined
}

/** Patch override authored outside the managed block (e.g. by AI or manual editing). */
export interface ExternalMcpPatchOverride {
  readonly id?: string
  readonly serverName?: string
  readonly disabled?: boolean
  readonly transport?: McpServerTransport
  readonly command?: string
  readonly args?: string[]
  readonly cwd?: string
  readonly url?: string
  readonly env?: Record<string, string>
  readonly headers?: Record<string, string>
}

/**
 * Parse unmanaged `@deepseek-ai/dsh-mcp-client` entries and patch overrides
 * authored anywhere outside the managed marker block in `cordis.patch.yml`
 * (for example, written by AI tools or via "Open config file").
 * @param content - Full `cordis.patch.yml` file text.
 * @returns Parsed unmanaged server entries and external patch overrides.
 */
export function parseExternalMcpYaml(content: string): {
  readonly entries: PersistedMcpServer[]
  readonly overrides: ExternalMcpPatchOverride[]
} {
  const start = content.indexOf(BLOCK_START)
  const end = start === -1 ? -1 : content.indexOf(BLOCK_END, start)
  const outside = start !== -1 && end !== -1
    ? `${content.slice(0, start)}\n${content.slice(end + BLOCK_END.length)}`
    : content

  interface RawRow {
    inInsert: boolean
    indent: number
    id?: string
    name?: string
    disabled?: boolean
    hasConfig: boolean
    serverName?: string
    transport?: McpServerTransport
    command?: string
    args?: string[]
    cwd?: string
    url?: string
    env: Record<string, string>
    headers: Record<string, string>
  }

  const rows: RawRow[] = []
  let insertIndent: number | null = null
  let current: RawRow | undefined
  let configIndent: number | null = null
  let nestedSection: { kind: 'args' | 'env' | 'headers'; indent: number } | undefined

  const finishRow = (): void => {
    if (current !== undefined) {
      rows.push(current)
      current = undefined
    }
    configIndent = null
    nestedSection = undefined
  }

  const lines = outside.split(/\r?\n/u)
  for (const rawLine of lines) {
    const cleaned = stripYamlComment(rawLine)
    const trimmed = cleaned.trim()
    if (trimmed === '' || trimmed === '[]') continue
    const indent = cleaned.length - cleaned.trimStart().length

    if (insertIndent !== null && indent <= insertIndent && trimmed.startsWith('-')) {
      finishRow()
      insertIndent = null
    }

    if (/^-\s+insert:\s*$/u.test(trimmed)) {
      finishRow()
      insertIndent = indent
      continue
    }

    // Sequence item inside `args:` block list
    if (nestedSection !== undefined && nestedSection.kind === 'args' && indent > nestedSection.indent && trimmed.startsWith('-')) {
      const val = parseYamlScalar(trimmed.slice(1))
      if (current !== undefined && val !== undefined) {
        current.args = [...(current.args ?? []), yamlScalarToString(val)]
      }
      continue
    }

    // Entry inside `env:` or `headers:` mapping
    if (nestedSection !== undefined && (nestedSection.kind === 'env' || nestedSection.kind === 'headers') && indent > nestedSection.indent) {
      const kv = splitKeyValue(trimmed)
      if (kv !== undefined && current !== undefined) {
        const val = parseYamlScalar(kv[1])
        current[nestedSection.kind][kv[0]] = yamlScalarToString(val)
      }
      continue
    }

    if (nestedSection !== undefined && indent <= nestedSection.indent) {
      nestedSection = undefined
    }

    // New list row: either directly under `- insert:` or at top level
    const isInsertChild = insertIndent !== null && indent > insertIndent && trimmed.startsWith('-') && (current === undefined || indent <= current.indent)
    const isTopLevelItem = insertIndent === null && indent === 0 && trimmed.startsWith('-')
    if (isInsertChild || isTopLevelItem) {
      finishRow()
      current = {
        inInsert: isInsertChild,
        indent,
        hasConfig: false,
        env: {},
        headers: {},
      }
      const rest = trimmed.slice(1).trim()
      if (rest !== '') {
        const kv = splitKeyValue(rest)
        if (kv !== undefined) {
          const [key, rawVal] = kv
          const val = parseYamlScalar(rawVal)
          if (key === 'id' && typeof val === 'string') current.id = val
          else if (key === 'name' && typeof val === 'string') current.name = val
          else if (key === 'disabled' && typeof val === 'boolean') current.disabled = val
          else if (key === 'config' && rawVal === '') {
            current.hasConfig = true
            configIndent = indent + 2
          }
        }
      }
      continue
    }

    if (current === undefined) continue

    if (configIndent !== null && indent <= configIndent) {
      configIndent = null
    }

    const kv = splitKeyValue(trimmed)
    if (kv === undefined) continue
    const [key, rawVal] = kv

    if (configIndent === null) {
      if (key === 'config' && rawVal === '') {
        current.hasConfig = true
        configIndent = indent
        continue
      }
      const val = parseYamlScalar(rawVal)
      if (key === 'id' && typeof val === 'string') current.id = val
      else if (key === 'name' && typeof val === 'string') current.name = val
      else if (key === 'disabled' && typeof val === 'boolean') current.disabled = val
      continue
    }

    // Inside `config:` block
    if (key === 'args' && rawVal === '') {
      current.args = []
      nestedSection = { kind: 'args', indent }
      continue
    }
    if ((key === 'env' || key === 'headers') && rawVal === '') {
      nestedSection = { kind: key, indent }
      continue
    }
    const val = parseYamlScalar(rawVal)
    switch (key) {
      case 'serverName':
        if (typeof val === 'string') current.serverName = val
        break
      case 'transport':
        if (val === 'stdio' || val === 'streamable-http') current.transport = val
        break
      case 'command':
        if (typeof val === 'string') current.command = val
        break
      case 'args':
        current.args = toStringArray(val)
        break
      case 'cwd':
        if (typeof val === 'string') current.cwd = val
        break
      case 'url':
        if (typeof val === 'string') current.url = val
        break
      default:
    }
  }
  finishRow()

  const entries: PersistedMcpServer[] = []
  const overrides: ExternalMcpPatchOverride[] = []
  for (const row of rows) {
    const isMcpPlugin = row.name === MCP_CLIENT_PACKAGE
    if (isMcpPlugin && row.serverName !== undefined && row.serverName !== '') {
      const transport: McpServerTransport = row.transport ?? (row.url !== undefined ? 'streamable-http' : 'stdio')
      entries.push({
        id: row.id ?? entryIdFor(row.serverName),
        serverName: row.serverName,
        transport,
        enabled: row.disabled !== true,
        ...(row.command !== undefined ? { command: row.command } : {}),
        ...(row.args !== undefined && row.args.length > 0 ? { args: row.args } : {}),
        ...(row.cwd !== undefined && row.cwd !== '' ? { cwd: row.cwd } : {}),
        ...(Object.keys(row.env).length > 0 ? { env: row.env } : {}),
        ...(row.url !== undefined ? { url: row.url } : {}),
        ...(Object.keys(row.headers).length > 0 ? { headers: row.headers } : {}),
      })
      continue
    }
    if (!row.inInsert && (row.id !== undefined || row.serverName !== undefined)) {
      if (row.disabled !== undefined || row.hasConfig) {
        overrides.push({
          ...(row.id !== undefined ? { id: row.id } : {}),
          ...(row.serverName !== undefined ? { serverName: row.serverName } : {}),
          ...(row.disabled !== undefined ? { disabled: row.disabled } : {}),
          ...(row.transport !== undefined ? { transport: row.transport } : {}),
          ...(row.command !== undefined ? { command: row.command } : {}),
          ...(row.args !== undefined ? { args: row.args } : {}),
          ...(row.cwd !== undefined ? { cwd: row.cwd } : {}),
          ...(row.url !== undefined ? { url: row.url } : {}),
          ...(Object.keys(row.env).length > 0 ? { env: row.env } : {}),
          ...(Object.keys(row.headers).length > 0 ? { headers: row.headers } : {}),
        })
      }
    }
  }
  return { entries, overrides }
}

function applyExternalOverrides(byName: Map<string, McpServerInfo>, overrides: readonly ExternalMcpPatchOverride[]): void {
  for (const override of overrides) {
    let matchKey: string | undefined
    if (override.serverName !== undefined && byName.has(override.serverName)) {
      matchKey = override.serverName
    } else if (override.id !== undefined) {
      for (const [name, info] of byName) {
        if (info.id === override.id) {
          matchKey = name
          break
        }
      }
    }
    if (matchKey === undefined) continue
    const prev = byName.get(matchKey)
    if (prev === undefined) continue
    const enabled = override.disabled !== undefined ? !override.disabled : prev.enabled
    const transport = override.transport ?? prev.transport
    byName.set(matchKey, {
      ...prev,
      transport,
      enabled,
      status: enabled ? (prev.status === 'disabled' ? 'connecting' : prev.status) : 'disabled',
      ...(override.command !== undefined ? { command: override.command } : {}),
      ...(override.args !== undefined ? { args: [...override.args] } : {}),
      ...(override.cwd !== undefined ? { cwd: override.cwd } : {}),
      ...(override.url !== undefined ? { url: redactMcpUrl(override.url) } : {}),
      envKeys: override.env !== undefined ? [...new Set([...prev.envKeys, ...sortedKeys(override.env)])].sort() : prev.envKeys,
      headerKeys: override.headers !== undefined
        ? [...new Set([...prev.headerKeys, ...sortedKeys(override.headers)])].sort()
        : prev.headerKeys,
    })
  }
}

function persistedToRedactedInfo(server: PersistedMcpServer, managed = true): McpServerInfo {
  return {
    id: server.id,
    serverName: server.serverName,
    transport: server.transport,
    enabled: server.enabled,
    status: server.enabled ? 'connecting' : 'disabled',
    managed,
    ...(server.transport === 'stdio' ? {
      command: server.command ?? '',
      args: [...(server.args ?? [])],
      ...(server.cwd !== undefined && server.cwd !== '' ? { cwd: server.cwd } : {}),
    } : {
      url: redactMcpUrl(server.url ?? ''),
    }),
    envKeys: sortedKeys(server.env),
    headerKeys: sortedKeys(server.headers),
    toolCount: 0,
    tools: [],
    lastError: null,
    connectedAt: null,
    lastLatencyMs: null,
  }
}

function loaderEntryToRedactedInfo(entry: LoaderEntryLike): McpServerInfo | undefined {
  const cfg = entry.options.config
  if (!isObject(cfg)) return undefined
  const serverName = typeof cfg.serverName === 'string' ? cfg.serverName : ''
  const transport = cfg.transport === 'stdio' || cfg.transport === 'streamable-http' ? cfg.transport : undefined
  if (serverName === '' || transport === undefined) return undefined
  const enabled = entry.options.disabled !== true
  const env = isObject(cfg.env) ? cfg.env : undefined
  const headers = isObject(cfg.headers) ? cfg.headers : undefined
  return {
    id: typeof entry.options.id === 'string' ? entry.options.id : entryIdFor(serverName),
    serverName,
    transport,
    enabled,
    status: enabled ? 'connecting' : 'disabled',
    managed: false,
    ...(transport === 'stdio' ? {
      command: typeof cfg.command === 'string' ? cfg.command : '',
      args: toStringArray(cfg.args),
      ...(typeof cfg.cwd === 'string' && cfg.cwd !== '' ? { cwd: cfg.cwd } : {}),
    } : {
      url: redactMcpUrl(typeof cfg.url === 'string' ? cfg.url : ''),
    }),
    envKeys: sortedKeys(env),
    headerKeys: sortedKeys(headers),
    toolCount: 0,
    tools: [],
    lastError: null,
    connectedAt: null,
    lastLatencyMs: null,
  }
}

function validateCreateInput(input: McpServerCreateInput): { ok: true; record: PersistedMcpServer } | { ok: false; error: string } {
  const serverName = input.serverName.trim()
  if (!SERVER_NAME_PATTERN.test(serverName)) {
    return { ok: false, error: 'Invalid serverName: use 1-32 letters, numbers, underscores, or hyphens' }
  }
  if (input.transport === 'stdio') {
    const command = (input.command ?? '').trim()
    if (command === '') return { ok: false, error: 'Command is required for stdio MCP servers' }
    const args = (input.args ?? []).map(arg => arg.trim()).filter(Boolean)
    const cwd = (input.cwd ?? '').trim()
    const env = toStringRecord(input.env)
    return {
      ok: true,
      record: {
        id: entryIdFor(serverName),
        serverName,
        transport: 'stdio',
        enabled: true,
        command,
        ...(args.length > 0 ? { args } : {}),
        ...(cwd !== '' ? { cwd } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
      },
    }
  }
  const rawUrl = (input.url ?? '').trim()
  if (rawUrl === '') return { ok: false, error: 'Endpoint URL is required for HTTP/SSE MCP servers' }
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: 'Endpoint URL must start with http:// or https://' }
    }
  } catch {
    return { ok: false, error: 'Endpoint URL is not a valid http(s) URL' }
  }
  const headers = toStringRecord(input.headers)
  return {
    ok: true,
    record: {
      id: entryIdFor(serverName),
      serverName,
      transport: 'streamable-http',
      enabled: true,
      url: rawUrl,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    },
  }
}

/**
 * Host controller coordinating MCP server configuration reads/writes with live
 * `@deepseek-ai/dsh-mcp-client` runtime instances.
 */
export class McpServerHostController {
  private writeQueue: Promise<void> = Promise.resolve()
  private lastDiskSignature: string | null = null

  constructor(
    private readonly ctx: Context,
    private readonly patchPathOverride?: string,
  ) {}

  private patchPath(): string | null {
    return readPatchPath(this.ctx, this.patchPathOverride)
  }

  private homePatchPath(patchPath: string | null): string | null {
    return readHomePatchPath(this.ctx, patchPath)
  }

  private async diskSignature(patchPath: string | null, homePatchPath: string | null): Promise<string> {
    const parts: string[] = []
    for (const filePath of [patchPath, homePatchPath]) {
      if (filePath === null) continue
      try {
        const info = await stat(filePath)
        parts.push(`${filePath}:${info.mtimeMs}:${info.size}`)
      } catch {
        parts.push(`${filePath}:absent`)
      }
    }
    return parts.join('|')
  }

  private async reconcileProfile(requiredIds: readonly string[] = []): Promise<void> {
    const hmr = getHmrReconciler(this.ctx)
    if (hmr === undefined) return
    const run = () => hmr.reconcileProfile(requiredIds)
    try {
      await (typeof hmr.runExclusive === 'function' ? hmr.runExclusive(run) : run())
    } catch {
      // Non-fatal: keep listing/mutation responsive even if one unrelated plugin reports a reload warning.
    }
  }

  private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(task)
    this.writeQueue = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * List all configured and live MCP servers with secret-free metadata.
   * @returns Writability state, target patch path, and redacted server snapshots.
   */
  async listServers(): Promise<McpServerListResult> {
    const patchPath = this.patchPath()
    const homePatchPath = this.homePatchPath(patchPath)
    const sig = await this.diskSignature(patchPath, homePatchPath)
    if (this.lastDiskSignature !== null && sig !== this.lastDiskSignature) {
      // Config file changed externally (e.g. by AI or manual edit); reconcile live profile first.
      await this.reconcileProfile()
    }
    this.lastDiskSignature = sig

    const patchText = patchPath === null ? '' : await readPatchFile(patchPath)
    const homePatchText = homePatchPath === null ? '' : await readPatchFile(homePatchPath)
    const persisted = patchText === '' ? [] : parseManagedMcpYaml(patchText)
    const externalProfile = patchText === '' ? { entries: [], overrides: [] } : parseExternalMcpYaml(patchText)
    const externalHome = homePatchText === '' ? { entries: [], overrides: [] } : parseExternalMcpYaml(homePatchText)
    const liveRegistry = getLiveRegistry(this.ctx)
    const liveByName = new Map((liveRegistry?.list() ?? []).map(item => [item.serverName, item]))
    const byName = new Map<string, McpServerInfo>()

    // 1. Unmanaged entries discovered in Cordis Loader.
    for (const entry of readLoaderMcpEntries(this.ctx)) {
      const info = loaderEntryToRedactedInfo(entry)
      if (info !== undefined) byName.set(info.serverName, info)
    }

    // 2. Unmanaged entries authored outside our marker block (AI edits / manual `cordis.patch.yml`).
    for (const item of [...externalProfile.entries, ...externalHome.entries]) {
      byName.set(item.serverName, persistedToRedactedInfo(item, false))
    }

    // 3. Managed entries persisted in `cordis.patch.yml`.
    for (const item of persisted) {
      byName.set(item.serverName, persistedToRedactedInfo(item, true))
    }

    // 4. Apply any external patch overrides (e.g. AI toggling `disabled: true` or overriding URL/args).
    applyExternalOverrides(byName, [...externalProfile.overrides, ...externalHome.overrides])

    // 5. Merge live runtime connection state and discovered tools.
    for (const [serverName, live] of liveByName) {
      const base = byName.get(serverName)
      const enabled = base?.enabled ?? true
      byName.set(serverName, {
        id: base?.id ?? live.id,
        serverName,
        transport: live.transport,
        enabled,
        status: enabled ? live.status : 'disabled',
        managed: base?.managed ?? false,
        ...(live.command !== undefined ? { command: live.command } : base?.command !== undefined ? { command: base.command } : {}),
        ...(live.args !== undefined ? { args: [...live.args] } : base?.args !== undefined ? { args: [...base.args] } : {}),
        ...(live.cwd !== undefined ? { cwd: live.cwd } : base?.cwd !== undefined ? { cwd: base.cwd } : {}),
        ...(live.url !== undefined ? { url: redactMcpUrl(live.url) } : base?.url !== undefined ? { url: base.url } : {}),
        envKeys: [...new Set([...(base?.envKeys ?? []), ...live.envKeys])].sort(),
        headerKeys: [...new Set([...(base?.headerKeys ?? []), ...live.headerKeys])].sort(),
        toolCount: enabled ? live.toolCount : 0,
        tools: enabled ? live.tools.map(tool => ({ ...tool })) : [],
        lastError: enabled && live.lastError !== null ? sanitizeDiagnosticError(live.lastError) : null,
        connectedAt: enabled ? live.connectedAt : null,
        lastLatencyMs: enabled ? live.lastLatencyMs : null,
      })
    }

    return {
      writable: patchPath !== null,
      configPath: patchPath,
      servers: [...byName.values()].sort((a, b) => a.serverName.localeCompare(b.serverName)),
    }
  }

  /**
   * Validate and persist a new managed MCP server into `cordis.patch.yml`.
   * @param input - New server configuration payload.
   * @returns Mutation outcome with redacted server view on success.
   */
  async addServer(input: McpServerCreateInput): Promise<McpServerMutationResult> {
    const validated = validateCreateInput(input)
    if (!validated.ok) return validated
    const patchPath = this.patchPath()
    if (patchPath === null) {
      return { ok: false, error: 'Current Host profile does not expose a writable configuration path' }
    }
    return this.enqueueWrite(async () => {
      const current = await this.listServers()
      if (current.servers.some(item => item.serverName === validated.record.serverName)) {
        return { ok: false, error: `MCP server "${validated.record.serverName}" already exists` }
      }
      const existing = await readPatchFile(patchPath)
      const persisted = parseManagedMcpYaml(existing)
      const next = [...persisted, validated.record]
      await writeFileAtomicSecure(patchPath, spliceManagedMcpYaml(existing, next))
      this.lastDiskSignature = await this.diskSignature(patchPath, this.homePatchPath(patchPath))
      await this.reconcileProfile([validated.record.id])
      return {
        ok: true,
        server: persistedToRedactedInfo(validated.record),
      }
    })
  }

  /**
   * Enable or disable a managed MCP server in `cordis.patch.yml`.
   * @param serverName - Unique server namespace.
   * @param enabled - Desired active state.
   * @returns Mutation outcome with updated redacted server snapshot on success.
   */
  async setServerEnabled(serverName: string, enabled: boolean): Promise<McpServerMutationResult> {
    const patchPath = this.patchPath()
    if (patchPath === null) {
      return { ok: false, error: 'Current Host profile does not expose a writable configuration path' }
    }
    return this.enqueueWrite(async () => {
      const existing = await readPatchFile(patchPath)
      const persisted = parseManagedMcpYaml(existing)
      const index = persisted.findIndex(item => item.serverName === serverName)
      const existingServer = index === -1 ? undefined : persisted[index]
      if (existingServer === undefined) {
        return { ok: false, error: `Managed MCP server "${serverName}" was not found` }
      }
      const updated: PersistedMcpServer = { ...existingServer, enabled }
      const next = persisted.with(index, updated)
      await writeFileAtomicSecure(patchPath, spliceManagedMcpYaml(existing, next))
      this.lastDiskSignature = await this.diskSignature(patchPath, this.homePatchPath(patchPath))
      await this.reconcileProfile(enabled ? [updated.id] : [])
      const live = getLiveRegistry(this.ctx)?.get(serverName)
      const base = persistedToRedactedInfo(updated)
      return {
        ok: true,
        server: enabled && live !== undefined
          ? {
            ...base,
            status: live.status,
            toolCount: live.toolCount,
            tools: live.tools.map(tool => ({ ...tool })),
            lastError: live.lastError === null ? null : sanitizeDiagnosticError(live.lastError),
            connectedAt: live.connectedAt,
            lastLatencyMs: live.lastLatencyMs,
          }
          : base,
      }
    })
  }

  /**
   * Delete a managed MCP server from `cordis.patch.yml`.
   * @param serverName - Unique server namespace.
   * @returns Mutation outcome indicating whether removal succeeded.
   */
  async removeServer(serverName: string): Promise<McpServerMutationResult> {
    const patchPath = this.patchPath()
    if (patchPath === null) {
      return { ok: false, error: 'Current Host profile does not expose a writable configuration path' }
    }
    return this.enqueueWrite(async () => {
      const existing = await readPatchFile(patchPath)
      const persisted = parseManagedMcpYaml(existing)
      const next = persisted.filter(item => item.serverName !== serverName)
      if (next.length === persisted.length) {
        return { ok: false, error: `Managed MCP server "${serverName}" was not found` }
      }
      await writeFileAtomicSecure(patchPath, spliceManagedMcpYaml(existing, next))
      this.lastDiskSignature = await this.diskSignature(patchPath, this.homePatchPath(patchPath))
      await this.reconcileProfile()
      return { ok: true }
    })
  }

  /**
   * Run a one-click reconnect and tool-list refresh for one MCP server.
   * Delegates to the live `mcp-client` handle when mounted; reconciles HMR first
   * if the server was freshly added by AI or manual config editing.
   * @param serverName - Unique server namespace.
   * @returns Measured latency, resulting status, discovered tools, and sanitized error.
   */
  async reconnectServer(serverName: string): Promise<McpServerDiagnosticResult> {
    const list = await this.listServers()
    const target = list.servers.find(item => item.serverName === serverName)
    if (target === undefined) {
      return {
        ok: false,
        serverName,
        status: 'error',
        latencyMs: 0,
        toolCount: 0,
        tools: [],
        error: `MCP server "${serverName}" is not configured`,
      }
    }
    if (!target.enabled) {
      return {
        ok: false,
        serverName,
        status: 'disabled',
        latencyMs: 0,
        toolCount: 0,
        tools: [],
        error: 'MCP server is currently disabled',
      }
    }
    let liveRegistry = getLiveRegistry(this.ctx)
    let outcome = liveRegistry !== undefined ? await liveRegistry.reconnect(serverName) : undefined
    if (outcome === undefined) {
      await this.reconcileProfile([target.id])
      liveRegistry = getLiveRegistry(this.ctx)
      outcome = liveRegistry !== undefined ? await liveRegistry.reconnect(serverName) : undefined
    }
    if (outcome !== undefined) {
      return {
        ok: outcome.ok,
        serverName,
        status: outcome.status,
        latencyMs: outcome.latencyMs,
        toolCount: outcome.toolCount,
        tools: outcome.tools.map(tool => ({ ...tool })),
        error: outcome.error === undefined ? null : sanitizeDiagnosticError(outcome.error),
      }
    }

    // Server is persisted in config but not mounted into the live MCP registry yet.
    const startedAt = Date.now()
    const patchPath = this.patchPath()
    const homePatchPath = this.homePatchPath(patchPath)
    const patchText = patchPath === null ? '' : await readPatchFile(patchPath)
    const homePatchText = homePatchPath === null ? '' : await readPatchFile(homePatchPath)
    const allPersisted = [
      ...(patchText === '' ? [] : parseManagedMcpYaml(patchText)),
      ...(patchText === '' ? [] : parseExternalMcpYaml(patchText).entries),
      ...(homePatchText === '' ? [] : parseExternalMcpYaml(homePatchText).entries),
    ]
    const persistedRecord = allPersisted.find(item => item.serverName === serverName)
    if (persistedRecord?.transport === 'streamable-http' && persistedRecord.url !== undefined) {
      try {
        const response = await fetch(persistedRecord.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'accept': 'application/json, text/event-stream',
            ...(persistedRecord.headers ?? {}),
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'dsh-mcp-diagnostics', version: '1.0.0' },
            },
          }),
          signal: AbortSignal.timeout(FALLBACK_PROBE_TIMEOUT_MS),
        })
        await response.body?.cancel()
        const latencyMs = Math.max(0, Date.now() - startedAt)
        if (!response.ok) {
          return {
            ok: false,
            serverName,
            status: 'error',
            latencyMs,
            toolCount: 0,
            tools: [],
            error: `Endpoint returned HTTP ${response.status}`,
          }
        }
        return {
          ok: true,
          serverName,
          status: 'connected',
          latencyMs,
          toolCount: 0,
          tools: [],
          error: null,
        }
      } catch (error) {
        return {
          ok: false,
          serverName,
          status: 'error',
          latencyMs: Math.max(0, Date.now() - startedAt),
          toolCount: 0,
          tools: [],
          error: sanitizeDiagnosticError(error),
        }
      }
    }

    return {
      ok: false,
      serverName,
      status: 'connecting',
      latencyMs: Math.max(0, Date.now() - startedAt),
      toolCount: 0,
      tools: [],
      error: 'Waiting for Host reload to activate this MCP server instance',
    }
  }
}
