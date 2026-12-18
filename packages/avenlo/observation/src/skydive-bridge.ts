/**
 * Zero-dependency loopback HTTP / JSON-RPC adapter bridging locally running
 * Open-Skydive / Freefall / OpenSky daemons into `ObservationBackend` (`ctx.avenloObservationBackend`).
 * Strictly restricts connections to loopback addresses (`127.0.0.1`, `localhost`, `::1`)
 * to prevent SSRF, propagates `AbortSignal` + bounded timeouts, and stays idle/disabled by default.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-bridge
 */

import { clampInt, errorMessage, pickDefined } from './internal-utils.ts'
import type { ExtendedObservationBackend } from './backend.ts'
import { ObservationError, toAbortedObservationError } from './types.ts'
import type {
  ObservationAction,
  ObservationActionScalar,
  ObservedWindow,
  ScreenInspectionRequest,
  ScreenInspectionResult,
} from './types.ts'
import type { RoiBounds, RoiGrayscaleSample, SkydiveBridgeConfig } from './types-fast-control.ts'
import { assertSignalNotAborted, isPlainObject, sanitizeUiText } from './ui-tree-utils.ts'

const DEFAULT_BRIDGE_TIMEOUT_MS = 5000
const MIN_BRIDGE_TIMEOUT_MS = 100
const MAX_BRIDGE_TIMEOUT_MS = 60_000
const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])

/** Options configuring {@link createSkydiveHttpBackend}. */
export interface SkydiveBridgeOptions {
  /** Optional custom `fetch` implementation used for offline deterministic unit tests. */
  readonly fetchImpl?: typeof fetch
}

/**
 * Strictly validate that a Skydive / Freefall / OpenSky bridge URL uses `http:` or `https:`,
 * embeds no credentials, and targets only a local loopback address (`127.0.0.1`, `localhost`, `::1`).
 * @param rawUrl - Candidate local bridge endpoint URL.
 * @returns Validated {@link URL} instance.
 * @throws {ObservationError} with code `INVALID_TARGET` when malformed or non-loopback (SSRF guard).
 */
export function validateSkydiveEndpointUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim()
  if (trimmed.length === 0) {
    throw new ObservationError('INVALID_TARGET', 'observation: Skydive bridge endpointUrl 不能为空')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch (error: unknown) {
    throw new ObservationError(
      'INVALID_TARGET',
      `observation: 无效的 Skydive bridge URL: ${errorMessage(error)}`,
      { cause: error },
    )
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ObservationError(
      'INVALID_TARGET',
      `observation: Skydive bridge 仅支持 http/https 协议，拒绝 "${parsed.protocol}"`,
    )
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new ObservationError(
      'INVALID_TARGET',
      'observation: Skydive bridge URL 不允许嵌入凭据（username/password）',
    )
  }
  const normalizedHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '')
  if (!ALLOWED_LOOPBACK_HOSTS.has(normalizedHost)) {
    throw new ObservationError(
      'INVALID_TARGET',
      `observation: Skydive bridge 仅允许本机回环地址 (127.0.0.1 / localhost / ::1)，已拦截潜在 SSRF 主机 "${parsed.hostname}"`,
    )
  }
  return parsed
}

function parseObservedWindows(raw: unknown): ObservedWindow[] {
  if (!Array.isArray(raw)) return []
  const windows: ObservedWindow[] = []
  for (const item of raw) {
    if (!isPlainObject(item)) continue
    const id = typeof item.id === 'number' && Number.isFinite(item.id)
      ? Math.trunc(item.id)
      : (typeof item.pid === 'number' && Number.isFinite(item.pid) ? Math.trunc(item.pid) : 0)
    const rawProc = typeof item.processName === 'string'
      ? item.processName
      : (typeof item.appName === 'string' ? item.appName : 'unknown')
    const rawTitle = typeof item.title === 'string' ? item.title : ''
    const windowId = typeof item.windowId === 'string' ? item.windowId : undefined
    const exePath = typeof item.exePath === 'string' ? item.exePath : undefined
    const displayId = typeof item.displayId === 'string' ? item.displayId : undefined
    const isForeground = typeof item.isForeground === 'boolean' ? item.isForeground : undefined
    const zIndex = typeof item.zIndex === 'number' && Number.isFinite(item.zIndex) ? Math.trunc(item.zIndex) : undefined
    windows.push({
      id,
      processName: sanitizeUiText(rawProc, 80) || 'unknown',
      title: sanitizeUiText(rawTitle, 200),
      ...pickDefined({ windowId, exePath, displayId, isForeground, zIndex }),
    })
  }
  return windows
}

function parseInspectScreenResult(raw: unknown, fallbackTarget: string): ScreenInspectionResult {
  if (!isPlainObject(raw)) {
    return { target: fallbackTarget, windows: [] }
  }
  const target = typeof raw.target === 'string' && raw.target.trim().length > 0 ? raw.target.trim() : fallbackTarget
  const windows = raw.windows !== undefined ? parseObservedWindows(raw.windows) : undefined
  const activeWindow = isPlainObject(raw.activeWindow) ? parseObservedWindows([raw.activeWindow])[0] : undefined
  const elementsSummary = typeof raw.elementsSummary === 'string' ? raw.elementsSummary : undefined
  const screenshotBase64 = typeof raw.screenshotBase64 === 'string' ? raw.screenshotBase64.trim() : undefined
  const screenshotPng = screenshotBase64 !== undefined && screenshotBase64.length > 0
    ? new Uint8Array(Buffer.from(screenshotBase64, 'base64'))
    : undefined
  const screenshotWidth = typeof raw.screenshotWidth === 'number' && Number.isFinite(raw.screenshotWidth)
    ? Math.trunc(raw.screenshotWidth)
    : undefined
  const screenshotHeight = typeof raw.screenshotHeight === 'number' && Number.isFinite(raw.screenshotHeight)
    ? Math.trunc(raw.screenshotHeight)
    : undefined
  return {
    target,
    ...pickDefined({
      windows,
      activeWindow,
      elementsSummary,
      screenshotPng,
      screenshotWidth,
      screenshotHeight,
    }),
  }
}

function parseScalarReceipt(raw: unknown, fallbackPerformed: string): Record<string, ObservationActionScalar> {
  const out: Record<string, ObservationActionScalar> = { performed: fallbackPerformed }
  if (!isPlainObject(raw)) return out
  for (const [key, value] of Object.entries(raw)) {
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value
    }
  }
  return out
}

function parseRoiBounds(raw: unknown): RoiBounds | undefined {
  if (!isPlainObject(raw)) return undefined
  if (
    typeof raw.left !== 'number' || !Number.isFinite(raw.left)
    || typeof raw.top !== 'number' || !Number.isFinite(raw.top)
    || typeof raw.width !== 'number' || !Number.isFinite(raw.width)
    || typeof raw.height !== 'number' || !Number.isFinite(raw.height)
  ) {
    return undefined
  }
  return {
    left: Math.trunc(raw.left),
    top: Math.trunc(raw.top),
    width: Math.max(1, Math.trunc(raw.width)),
    height: Math.max(1, Math.trunc(raw.height)),
  }
}

function parseRoiSampleResult(raw: unknown): RoiGrayscaleSample | null {
  if (raw === null || raw === undefined || !isPlainObject(raw)) return null
  const roiBounds = parseRoiBounds(raw.roiBounds)
  const lumaBase64 = typeof raw.lumaBase64 === 'string' ? raw.lumaBase64.trim() : ''
  if (roiBounds === undefined || lumaBase64.length === 0) return null
  const luma = new Uint8Array(Buffer.from(lumaBase64, 'base64'))
  const captureMs = typeof raw.captureMs === 'number' && Number.isFinite(raw.captureMs) ? raw.captureMs : 0
  return {
    roiBounds,
    luma,
    captureMs,
    fallbackUsed: raw.fallbackUsed === true,
  }
}

/**
 * Create a local loopback HTTP/JSON-RPC {@link ExtendedObservationBackend} adapter connecting to an
 * external Open-Skydive / Freefall / OpenSky daemon (`127.0.0.1` / `localhost` / `::1` only).
 * @param config - Loopback endpoint URL, optional bearer key, timeout, and fast-mouse preference.
 * @param options - Optional injectable `fetch` implementation for tests.
 * @returns Configured {@link ExtendedObservationBackend} mountable on `ctx.avenloObservationBackend`.
 */
export function createSkydiveHttpBackend(
  config: SkydiveBridgeConfig,
  options: SkydiveBridgeOptions = {},
): ExtendedObservationBackend {
  const validatedUrl = validateSkydiveEndpointUrl(config.endpointUrl)
  const endpointHref = validatedUrl.toString()
  const timeoutMs = clampInt(config.timeoutMs ?? DEFAULT_BRIDGE_TIMEOUT_MS, MIN_BRIDGE_TIMEOUT_MS, MAX_BRIDGE_TIMEOUT_MS)
  const preferFastMouse = config.preferFastMouse !== false
  const apiKey = config.apiKey?.trim()
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  const lifetime = new AbortController()
  let rpcSeq = 0

  const callRpc = async (
    method: string,
    params: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<unknown> => {
    if (lifetime.signal.aborted) {
      throw new ObservationError('BACKEND_FAILED', 'observation: Skydive bridge backend 已释放')
    }
    assertSignalNotAborted(signal)
    const timeoutController = new AbortController()
    const timer = setTimeout(() => {
      timeoutController.abort(new Error(`Skydive bridge timeout after ${String(timeoutMs)}ms`))
    }, timeoutMs)
    timer.unref()
    const combinedSignal = AbortSignal.any([lifetime.signal, signal, timeoutController.signal])
    rpcSeq += 1
    const reqId = `skydive-${String(rpcSeq)}`

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(apiKey !== undefined && apiKey.length > 0 ? { authorization: `Bearer ${apiKey}` } : {}),
    }

    try {
      const response = await fetchFn(endpointHref, {
        method: 'POST',
        headers,
        redirect: 'error',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: reqId,
          method,
          params,
        }),
        signal: combinedSignal,
      })
      if (!response.ok) {
        throw new ObservationError(
          'BACKEND_FAILED',
          `observation: Skydive bridge HTTP ${String(response.status)} ${response.statusText}`,
        )
      }
      const rawBody = await response.text()
      let parsed: unknown
      try {
        parsed = JSON.parse(rawBody)
      } catch (parseErr: unknown) {
        throw new ObservationError(
          'BACKEND_FAILED',
          `observation: Skydive bridge 返回非 JSON 响应: ${errorMessage(parseErr)}`,
          { cause: parseErr },
        )
      }
      if (!isPlainObject(parsed) || parsed.jsonrpc !== '2.0' || parsed.id !== reqId) {
        throw new ObservationError('BACKEND_FAILED', 'observation: Skydive bridge JSON-RPC 响应格式或 id 无效')
      }
      if (isPlainObject(parsed.error)) {
        const errMsg = typeof parsed.error.message === 'string' && parsed.error.message.trim().length > 0
          ? parsed.error.message.trim()
          : 'Skydive bridge RPC error'
        throw new ObservationError('BACKEND_FAILED', `observation: ${errMsg}`)
      }
      return parsed.result
    } catch (error: unknown) {
      assertSignalNotAborted(signal)
      if (error instanceof ObservationError) {
        throw error
      }
      throw new ObservationError(
        'BACKEND_FAILED',
        `observation: Skydive bridge 调用 ${method} 失败: ${errorMessage(error)}`,
        { cause: error },
      )
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    listWindows: async (signal) => {
      const result = await callRpc('observation.listWindows', {}, signal)
      if (isPlainObject(result) && Array.isArray(result.windows)) {
        return parseObservedWindows(result.windows)
      }
      return parseObservedWindows(result)
    },
    inspectScreen: async (request: ScreenInspectionRequest, signal: AbortSignal) => {
      const result = await callRpc('observation.inspectScreen', { ...request }, signal)
      return parseInspectScreenResult(result, request.target ?? 'screen')
    },
    performAction: async (action: ObservationAction, signal: AbortSignal) => {
      const result = await callRpc('observation.performAction', { action, preferFastMouse }, signal)
      return parseScalarReceipt(result, action.kind)
    },
    performExtendedAction: async (action, dispatchOptions, signal) => {
      const result = await callRpc(
        'observation.performAction',
        { action, dispatchOptions, preferFastMouse },
        signal,
      )
      return parseScalarReceipt(result, action.kind)
    },
    sampleRoiGrayscale: async (x, y, radius, signal) => {
      const activeSignal = signal ?? new AbortController().signal
      try {
        const result = await callRpc('observation.sampleRoiGrayscale', { x, y, radius }, activeSignal)
        return parseRoiSampleResult(result)
      } catch (error: unknown) {
        if (activeSignal.aborted) throw toAbortedObservationError(activeSignal.reason)
        if (error instanceof ObservationError && /-32601|method not found/iu.test(error.message)) {
          return null
        }
        throw error
      }
    },
    dispose: () => {
      if (!lifetime.signal.aborted) {
        lifetime.abort(new ObservationError('BACKEND_FAILED', 'observation: Skydive bridge disposed'))
      }
    },
  }
}
