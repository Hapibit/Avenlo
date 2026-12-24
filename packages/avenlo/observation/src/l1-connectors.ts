/**
 * Structured L1 connectors executed before GUI fallback:
 * 1. WinCOM L1 Adapter (`excel`, `wps_et`, `word`, `wps_writer`) with strict parameter validation,
 *    R0/R1/R2 risk gating, zero eval/shell injection, and graceful fallback when COM ProgID is absent.
 * 2. Windows 11 MCP Registry Discovery & Routing (`win11_mcp`) inspecting OS-registered local MCP
 *    app capability manifests read-only and routing structured app actions prior to GUI fallback.
 */
import { execFile } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { clampInt, errorMessage, pickDefined } from './internal-utils.ts'
import { defaultExecuteCom, defaultProbeAndExecuteCom, defaultProbeProgId } from './l1-wincom-ps.ts'
import {
  enforceRiskConsent,
  enforceWinComRiskGate,
  validateWinComAction,
  type ValidatedWinComPayload,
  type WinComAppKind,
  type WinComL1ConnectorOptions,
} from './l1-wincom-validate.ts'
import { ObservationError, toAbortedObservationError } from './types.ts'
import type {
  L1ConnectorAction,
  L1ConnectorProvider,
  L1ConnectorResult,
  ObservationRiskTier,
} from './types.ts'
import { assertSignalNotAborted, isPlainObject, reportObservationUnexpectedFallback, sanitizeUiText, scrubUiSecretValue } from './ui-tree-utils.ts'

export type {
  ValidatedWinComPayload,
  WinComAppKind,
  WinComExecutionInput,
  WinComL1ConnectorOptions,
  WinComOperation,
} from './l1-wincom-validate.ts'

const MCP_IDENTIFIER_RE = /^[A-Za-z0-9_.:-]{1,128}$/u

/**
 * Create the WinCOM L1 connector (`excel`, `wps_et`, `word`, `wps_writer`) with strict parameter
 * validation, R0/R1/R2 risk gating, and graceful fallback when COM ProgIDs are absent or non-Windows.
 * Combines ProgID probe + COM execution into a single PowerShell invocation when using the default runner,
 * and caches resolved ProgIDs per app.
 * @param options - Platform override, risk gate toggle, and injectable COM seams.
 * @returns Configured {@link L1ConnectorProvider}.
 */
export function createWinComL1Connector(options: WinComL1ConnectorOptions = {}): L1ConnectorProvider {
  const platform = options.platform ?? process.platform
  const enforceRiskGate = options.enforceRiskGate !== false
  const timeoutMs = clampInt(options.timeoutMs ?? 8000, 500, 30_000)
  const cachedProgIdByApp = new Map<WinComAppKind, string>()

  const progIdAbsentResult = (validated: ValidatedWinComPayload): L1ConnectorResult => ({
    ok: false,
    handled: false,
    data: { fallback: 'gui', reason: 'com_progid_absent', app: validated.app },
    error: `wincom: 未检测到可用 COM ProgID (${validated.progIdCandidates.join(', ')})，已回退至 GUI 通道`,
  })

  const winComSuccess = (
    validated: ValidatedWinComPayload,
    progId: string,
    extra?: Readonly<Record<string, unknown>>,
  ): L1ConnectorResult => ({
    ok: true,
    handled: true,
    data: { connector: 'wincom', app: validated.app, progId, operation: validated.operation, riskTier: validated.riskTier, ...extra },
  })

  return {
    id: 'wincom-office-l1',
    supports(action: L1ConnectorAction): boolean {
      return action.connector === 'wincom'
    },
    async execute(action: L1ConnectorAction, signal: AbortSignal): Promise<L1ConnectorResult> {
      if (signal.aborted) throw toAbortedObservationError(signal.reason)
      if (action.connector !== 'wincom') return { ok: false, handled: false, error: 'wincom: unsupported connector' }
      const validated = validateWinComAction(action)
      if (enforceRiskGate) enforceWinComRiskGate(validated, action.params)
      if (platform !== 'win32') {
        return {
          ok: false,
          handled: false,
          data: { fallback: 'gui', reason: 'non_windows_platform', app: validated.app },
          error: 'wincom: 非 Windows 平台不支持 COM 自动化，已回退至 GUI 通道',
        }
      }

      const cachedProgId = cachedProgIdByApp.get(validated.app)
      let activeProgId: string | undefined
      try {
        if (options.probeProgId === undefined && options.executeCom === undefined) {
          const combined = await defaultProbeAndExecuteCom(cachedProgId, validated, timeoutMs, signal)
          assertSignalNotAborted(signal)
          if (combined.progId === null || !validated.progIdCandidates.includes(combined.progId)) {
            cachedProgIdByApp.delete(validated.app)
            return progIdAbsentResult(validated)
          }
          cachedProgIdByApp.set(validated.app, combined.progId)
          return winComSuccess(validated, combined.progId, combined.data)
        }

        const resolvedProgId = cachedProgId !== undefined && validated.progIdCandidates.includes(cachedProgId)
          ? cachedProgId
          : (options.probeProgId !== undefined
            ? await options.probeProgId(validated.progIdCandidates, signal)
            : await defaultProbeProgId(validated.progIdCandidates, timeoutMs, signal))
        assertSignalNotAborted(signal)
        if (resolvedProgId === null || !validated.progIdCandidates.includes(resolvedProgId)) {
          cachedProgIdByApp.delete(validated.app)
          return progIdAbsentResult(validated)
        }
        activeProgId = resolvedProgId
        cachedProgIdByApp.set(validated.app, resolvedProgId)
        const resultData = options.executeCom !== undefined
          ? await options.executeCom({ progId: resolvedProgId, payload: validated }, signal)
          : await defaultExecuteCom({ progId: resolvedProgId, payload: validated }, timeoutMs, signal)
        return winComSuccess(validated, resolvedProgId, resultData)
      } catch (err: unknown) {
        cachedProgIdByApp.delete(validated.app)
        if (err instanceof ObservationError && err.code === 'ABORTED') throw err
        return {
          ok: false,
          handled: false,
          data: { fallback: 'gui', reason: 'com_execution_failed', app: validated.app, ...(activeProgId === undefined ? {} : { progId: activeProgId }) },
          error: errorMessage(err),
        }
      }
    },
  }
}

/** Single tool capability descriptor exposed by a Windows 11 local MCP app server. */
export interface Win11McpToolDescriptor {
  readonly name: string
  readonly description: string
  readonly riskTier: ObservationRiskTier
  readonly inputKeys?: readonly string[]
}

/** Discovered Windows 11 OS-registered local MCP app capability descriptor. */
export interface Win11McpAppDescriptor {
  readonly appId: string
  readonly displayName: string
  readonly packageFamilyName?: string
  readonly serverId: string
  readonly transport: 'stdio' | 'pipe' | 'local_rpc'
  readonly endpoint?: string
  readonly tools: readonly Win11McpToolDescriptor[]
  readonly source: 'registry' | 'manifest' | 'injected'
}

/** Raw Windows registry key/value entry returned by {@link Win11McpDiscoveryOptions.readRegistryEntries}. */
export interface Win11McpRegistryEntry {
  readonly keyName: string
  readonly appId?: string
  readonly displayName?: string
  readonly packageFamilyName?: string
  readonly serverId?: string
  readonly transport?: string
  readonly endpoint?: string
  readonly manifestPath?: string
  readonly tools?: readonly Win11McpToolDescriptor[]
}

/** Options configuring read-only Windows 11 MCP registry/manifest discovery. */
export interface Win11McpDiscoveryOptions {
  /** Platform override (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform
  /** Optional registry query seam returning structured local MCP entries. */
  readonly readRegistryEntries?: (signal: AbortSignal) => Promise<readonly Win11McpRegistryEntry[]>
  /** Optional local manifest JSON reader seam returning raw parsed manifest objects or JSON strings. */
  readonly readManifestFiles?: (signal: AbortSignal) => Promise<readonly unknown[]>
  /** Optional override directory scanned for local Windows 11 MCP manifests when no seam is provided. */
  readonly manifestDir?: string
}

function normalizeTransport(raw: unknown): 'stdio' | 'pipe' | 'local_rpc' {
  if (raw === 'pipe' || raw === 'local_rpc' || raw === 'stdio') return raw
  return 'local_rpc'
}

function normalizeRiskTier(raw: unknown): ObservationRiskTier {
  if (raw === 'R0' || raw === 'R1' || raw === 'R2') return raw
  return 'R1'
}

function sanitizeMcpTool(raw: unknown): Win11McpToolDescriptor | undefined {
  if (!isPlainObject(raw) || typeof raw.name !== 'string') return undefined
  const name = raw.name.trim()
  if (!MCP_IDENTIFIER_RE.test(name)) return undefined
  const desc = typeof raw.description === 'string'
    ? sanitizeUiText(scrubUiSecretValue(raw.description), 200)
    : ''
  const inputKeys = Array.isArray(raw.inputKeys)
    ? raw.inputKeys.filter((k): k is string => typeof k === 'string' && MCP_IDENTIFIER_RE.test(k.trim())).map(k => k.trim())
    : undefined
  return {
    name,
    description: desc,
    riskTier: normalizeRiskTier(raw.riskTier),
    ...(inputKeys === undefined || inputKeys.length === 0 ? {} : { inputKeys }),
  }
}

function parseManifestDescriptor(
  raw: unknown,
  source: 'registry' | 'manifest' | 'injected',
): Win11McpAppDescriptor | undefined {
  let obj: unknown = raw
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw) } catch { return undefined }
  }
  if (!isPlainObject(obj)) return undefined
  const rawAppId = typeof obj.appId === 'string' ? obj.appId : (typeof obj.keyName === 'string' ? obj.keyName : undefined)
  if (rawAppId === undefined || !MCP_IDENTIFIER_RE.test(rawAppId.trim())) return undefined
  const appId = rawAppId.trim()
  const rawServerId = typeof obj.serverId === 'string' && obj.serverId.trim().length > 0 ? obj.serverId.trim() : appId
  const displayName = typeof obj.displayName === 'string' && obj.displayName.trim().length > 0
    ? sanitizeUiText(scrubUiSecretValue(obj.displayName), 120)
    : appId
  const tools = (Array.isArray(obj.tools) ? obj.tools : []).map(sanitizeMcpTool).filter((t): t is Win11McpToolDescriptor => t !== undefined)
  return {
    appId,
    displayName,
    serverId: sanitizeUiText(rawServerId, 128),
    transport: normalizeTransport(obj.transport),
    tools,
    source,
    ...pickDefined({
      packageFamilyName: typeof obj.packageFamilyName === 'string' && obj.packageFamilyName.trim().length > 0
        ? sanitizeUiText(obj.packageFamilyName, 128)
        : undefined,
      endpoint: typeof obj.endpoint === 'string' && obj.endpoint.trim().length > 0
        ? sanitizeUiText(obj.endpoint, 200)
        : undefined,
    }),
  }
}

function parseRegQueryOutput(stdout: string): Win11McpRegistryEntry[] {
  const entries: Win11McpRegistryEntry[] = []
  let current: { keyName: string; values: Record<string, string> } | undefined
  const flushCurrent = (): void => {
    if (current === undefined) return
    const leaf = current.keyName.split('\\').at(-1) ?? ''
    if (leaf.length === 0 || !MCP_IDENTIFIER_RE.test(leaf)) return
    const v = current.values
    entries.push({
      keyName: leaf,
      ...pickDefined({
        appId: v.AppId,
        displayName: v.DisplayName,
        packageFamilyName: v.PackageFamilyName,
        serverId: v.ServerId,
        transport: v.Transport,
        endpoint: v.Endpoint,
        manifestPath: v.ManifestPath,
      }),
    })
  }
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trimEnd()
    if (line.length === 0) continue
    if (!line.startsWith(' ') && !line.startsWith('\t')) {
      flushCurrent()
      current = { keyName: line.trim(), values: {} }
      continue
    }
    const match = /^\s+([^\s]+)\s+REG_[A-Z_]+\s+(.*)$/u.exec(line)
    if (match !== null && current !== undefined && match[1] !== undefined && match[2] !== undefined) {
      current.values[match[1]] = match[2].trim()
    }
  }
  flushCurrent()
  return entries
}

function readOsMcpRegistryEntries(signal: AbortSignal): Promise<readonly Win11McpRegistryEntry[]> {
  if (signal.aborted) return Promise.reject(toAbortedObservationError(signal.reason))
  return new Promise((resolvePromise) => {
    const child = execFile(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\MCP\\Servers', '/s'],
      { timeout: 3000, windowsHide: true, maxBuffer: 512 * 1024 },
      (err, stdout) => {
        if (err !== null || stdout.trim().length === 0) {
          resolvePromise([])
          return
        }
        resolvePromise(parseRegQueryOutput(stdout))
      },
    )
    const onAbort = (): void => {
      try {
        child.kill('SIGKILL')
      } catch (error) {
        reportObservationUnexpectedFallback('win11 mcp reg query kill on abort', error, 'process')
      }
      resolvePromise([])
    }
    signal.addEventListener('abort', onAbort, { once: true })
    child.once('exit', () => {
      signal.removeEventListener('abort', onAbort)
    })
  })
}

const WIN11_MCP_CACHE_TTL_MS = 30_000
let win11McpDiscoveryCache: { readonly expiresAt: number; readonly apps: readonly Win11McpAppDescriptor[] } | undefined

async function readLocalManifestDirectory(dirPath: string): Promise<unknown[]> {
  try {
    const entries = await readdir(dirPath)
    const files = entries
      .filter(name => name.endsWith('.json'))
      .sort()
      .slice(0, 64)
    const loaded = await Promise.all(
      files.map(file => readFile(join(dirPath, file), 'utf8').catch((error: unknown) => {
        reportObservationUnexpectedFallback('win11 mcp manifest file read', error, 'fs')
        return undefined
      })),
    )
    return loaded.filter((item): item is string => item !== undefined)
  } catch {
    return []
  }
}

/**
 * Discover OS-registered Windows 11 local MCP app capability descriptors via read-only
 * registry/manifest inspection (or deterministic test injection seams), caching live OS results for 30s.
 * @param options - Platform override and read-only registry/manifest seams.
 * @param signal - Cancellation signal.
 * @returns Sanitized Windows 11 MCP app descriptors.
 */
export async function discoverWin11McpCapabilities(
  options: Win11McpDiscoveryOptions = {},
  signal: AbortSignal = new AbortController().signal,
): Promise<readonly Win11McpAppDescriptor[]> {
  if (signal.aborted) throw toAbortedObservationError(signal.reason)
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return []

  const canUseCache =
    options.readRegistryEntries === undefined
    && options.readManifestFiles === undefined
    && options.manifestDir === undefined
    && options.platform === undefined
  if (canUseCache && win11McpDiscoveryCache !== undefined && Date.now() < win11McpDiscoveryCache.expiresAt) {
    return win11McpDiscoveryCache.apps
  }

  const byAppId = new Map<string, Win11McpAppDescriptor>()

  const regEntries = options.readRegistryEntries !== undefined
    ? await options.readRegistryEntries(signal)
    : await readOsMcpRegistryEntries(signal)

  for (const entry of regEntries) {
    if (entry.manifestPath !== undefined && options.readManifestFiles === undefined) {
      try {
        const rawFile = await readFile(entry.manifestPath, 'utf8')
        const parsed = parseManifestDescriptor(rawFile, 'manifest')
        if (parsed !== undefined) {
          byAppId.set(parsed.appId.toLowerCase(), parsed)
          continue
        }
      } catch (error) {
        // Fall through to registry metadata entry.
        reportObservationUnexpectedFallback('win11 mcp manifest lookup fallback', error, 'fs')
      }
    }
    const parsed = parseManifestDescriptor(entry, 'registry')
    if (parsed !== undefined) {
      byAppId.set(parsed.appId.toLowerCase(), parsed)
    }
  }

  let manifests: readonly unknown[] = []
  if (options.readManifestFiles !== undefined) {
    manifests = await options.readManifestFiles(signal)
  } else if (options.manifestDir !== undefined) {
    manifests = await readLocalManifestDirectory(options.manifestDir)
  } else if (typeof process.env.LOCALAPPDATA === 'string' && process.env.LOCALAPPDATA.length > 0) {
    manifests = await readLocalManifestDirectory(join(process.env.LOCALAPPDATA, 'Microsoft', 'Windows', 'MCP', 'Manifests'))
  }

  for (const rawManifest of manifests) {
    const parsed = parseManifestDescriptor(rawManifest, options.readManifestFiles !== undefined ? 'injected' : 'manifest')
    if (parsed !== undefined) {
      byAppId.set(parsed.appId.toLowerCase(), parsed)
    }
  }

  const result = [...byAppId.values()]
  if (canUseCache) {
    win11McpDiscoveryCache = { expiresAt: Date.now() + WIN11_MCP_CACHE_TTL_MS, apps: result }
  }
  return result
}

/** Options configuring {@link createWin11McpL1Connector}. */
export interface Win11McpL1ConnectorOptions extends Win11McpDiscoveryOptions {
  /** Enforce R1/R2 risk gating before invoking a discovered MCP tool (default `true`). */
  readonly enforceRiskGate?: boolean
  /** Optional MCP invocation transport seam. */
  readonly invokeMcpTool?: (
    input: {
      readonly app: Win11McpAppDescriptor
      readonly tool: Win11McpToolDescriptor
      readonly params: Readonly<Record<string, unknown>>
    },
    signal: AbortSignal,
  ) => Promise<Readonly<Record<string, unknown>>>
}

function matchWin11McpTarget(
  capabilities: readonly Win11McpAppDescriptor[],
  target: string | undefined,
  operation: string,
): { readonly app: Win11McpAppDescriptor; readonly tool: Win11McpToolDescriptor } | undefined {
  const normalizedTarget = target?.trim().toLowerCase()
  for (const app of capabilities) {
    const appMatches = normalizedTarget === undefined
      || normalizedTarget.length === 0
      || app.appId.toLowerCase() === normalizedTarget
      || app.serverId.toLowerCase() === normalizedTarget
      || app.displayName.toLowerCase() === normalizedTarget
      || (app.packageFamilyName?.toLowerCase() === normalizedTarget)
    if (!appMatches) continue
    const tool = app.tools.find(t => t.name === operation)
    if (tool !== undefined) {
      return { app, tool }
    }
  }
  return undefined
}

/**
 * Create the Windows 11 MCP L1 connector discovering OS-registered local MCP app capabilities
 * and routing structured app actions before GUI fallback.
 * @param options - Discovery, risk gating, and invocation transport seams.
 * @returns Configured {@link L1ConnectorProvider}.
 */
export function createWin11McpL1Connector(options: Win11McpL1ConnectorOptions = {}): L1ConnectorProvider {
  const platform = options.platform ?? process.platform
  const enforceRiskGate = options.enforceRiskGate !== false

  return {
    id: 'win11-mcp-registry-l1',
    supports(action: L1ConnectorAction): boolean {
      return action.connector === 'win11_mcp' && MCP_IDENTIFIER_RE.test(action.operation.trim())
    },
    async execute(action: L1ConnectorAction, signal: AbortSignal): Promise<L1ConnectorResult> {
      if (signal.aborted) throw toAbortedObservationError(signal.reason)
      if (action.connector !== 'win11_mcp') {
        return { ok: false, handled: false, error: 'win11_mcp: unsupported connector' }
      }
      const operation = action.operation.trim()
      if (!MCP_IDENTIFIER_RE.test(operation)) {
        throw new ObservationError('INVALID_ACTION', `win11_mcp: 非法操作名 "${action.operation}"`)
      }
      if (!isPlainObject(action.params)) {
        throw new ObservationError('INVALID_ACTION', 'win11_mcp: params 必须是普通对象')
      }
      const fallback = (reason: string, error: string, extra?: Readonly<Record<string, unknown>>): L1ConnectorResult => ({
        ok: false, handled: false, data: { fallback: 'gui', reason, ...extra }, error,
      })

      if (platform !== 'win32') return fallback('non_windows_platform', 'win11_mcp: 非 Windows 平台不支持 Win11 MCP 注册表发现，已回退至 GUI 通道')

      const capabilities = await discoverWin11McpCapabilities(options, signal)
      assertSignalNotAborted(signal)

      const matched = matchWin11McpTarget(capabilities, action.target, operation)
      if (matched === undefined) {
        return fallback('mcp_capability_not_found', `win11_mcp: 未发现匹配操作 "${operation}" 的本地 MCP 应用能力，已回退至 GUI 通道`, { discoveredCount: capabilities.length })
      }

      if (enforceRiskGate) {
        enforceRiskConsent(
          matched.tool.riskTier,
          {
            tier: matched.tool.riskTier === 'R0' ? 'observe' : 'control',
            actionKind: matched.tool.name,
            processName: matched.app.appId,
            elementName: `${matched.tool.name} ${matched.tool.description}`,
          },
          action.params,
          'win11_mcp',
          `工具 ${matched.tool.name}`,
        )
      }

      if (options.invokeMcpTool === undefined) {
        return fallback(
          'mcp_transport_unavailable',
          `win11_mcp: 已发现 ${matched.app.appId}/${matched.tool.name} 但未挂载传输层，已回退至 GUI 通道`,
          { appId: matched.app.appId, serverId: matched.app.serverId },
        )
      }

      try {
        const result = await options.invokeMcpTool({ app: matched.app, tool: matched.tool, params: action.params }, signal)
        return {
          ok: true,
          handled: true,
          data: {
            connector: 'win11_mcp',
            appId: matched.app.appId,
            serverId: matched.app.serverId,
            operation: matched.tool.name,
            riskTier: matched.tool.riskTier,
            ...result,
          },
        }
      } catch (err: unknown) {
        if (err instanceof ObservationError && err.code === 'ABORTED') throw err
        return fallback('mcp_invocation_failed', errorMessage(err), { appId: matched.app.appId })
      }
    },
  }
}

/** Outcome of {@link routeL1OrFallback} indicating whether L1 handled the request or GUI fallback ran. */
export type L1OrGuiRouteOutcome<TGui> =
  | { readonly lane: 'l1'; readonly connectorId: string; readonly result: L1ConnectorResult }
  | { readonly lane: 'gui_fallback'; readonly reason: string; readonly guiResult: TGui }

/**
 * Route a structured {@link L1ConnectorAction} through registered {@link L1ConnectorProvider}s first,
 * falling back cleanly to the GUI lane whenever no L1 connector supports or handles the operation.
 * @param connectors - Registered L1 connectors in priority order.
 * @param action - Structured L1 operation descriptor.
 * @param guiFallback - GUI fallback callback executed only when L1 declines (`handled === false`).
 * @param signal - Cancellation signal.
 * @returns Structured outcome identifying whether L1 or GUI fallback satisfied the request.
 */
export async function routeL1OrFallback<TGui>(
  connectors: readonly L1ConnectorProvider[],
  action: L1ConnectorAction,
  guiFallback: (reason: string, signal: AbortSignal) => Promise<TGui>,
  signal: AbortSignal,
): Promise<L1OrGuiRouteOutcome<TGui>> {
  if (signal.aborted) throw toAbortedObservationError(signal.reason)
  let fallbackReason = 'no_matching_l1_connector'

  for (const connector of connectors) {
    if (!connector.supports(action)) continue
    const res = await connector.execute(action, signal)
    assertSignalNotAborted(signal)
    if (res.handled && res.ok) {
      return { lane: 'l1', connectorId: connector.id, result: res }
    }
    fallbackReason = res.error ?? 'l1_connector_declined'
  }

  const guiResult = await guiFallback(fallbackReason, signal)
  return { lane: 'gui_fallback', reason: fallbackReason, guiResult }
}
