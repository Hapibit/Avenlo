/**
 * Loopback-only auto-discovery for local OpenAI-compatible speech servers
 * (Speaches / faster-whisper-server, Kokoro-FastAPI, OpenedAI Speech, LocalAI, whisper.cpp).
 * Enforces canonical literal loopback authority (`localhost`, `127.0.0.1`, `[::1]`),
 * sends no credentials, rejects redirects, and bounds both probe latency and JSON response size.
 * @module @deepseek-ai/dsh-avenlo-voice/src/local-voice-discovery
 */

import { isOpenAiCompatibleLoopbackUrl, parseOpenAiCompatibleBaseUrl } from './settings.js'

/** Loopback speech server target probed during local voice auto-discovery. */
export interface LocalVoiceProbeTarget {
  /** Human-readable server label displayed in Settings UI candidate pills. */
  readonly label?: string
  /** Canonical literal loopback HTTP(S) base URL without credentials, query parameters, or fragments. */
  readonly baseUrl: string
}

/** Discovered local OpenAI-compatible speech server candidate with classified ASR and TTS models. */
export interface LocalVoiceCandidate {
  /** Normalized canonical loopback base URL (e.g. `http://127.0.0.1:8000/v1`). */
  readonly baseUrl: string
  /** Human-readable server label. */
  readonly label: string
  /** Deduplicated, priority-ranked ASR model identifiers discovered from `GET <baseUrl>/models`. */
  readonly asrModels: readonly string[]
  /** Deduplicated, priority-ranked TTS model identifiers discovered from `GET <baseUrl>/models`. */
  readonly ttsModels: readonly string[]
  /** Highest-priority recommended ASR model identifier when at least one ASR model is available. */
  readonly recommendedAsrModel?: string
  /** Highest-priority recommended TTS model identifier when at least one TTS model is available. */
  readonly recommendedTtsModel?: string
}

/** Reachable local speech server outcome with at least one classified ASR or TTS model. */
export interface LocalVoiceProbeReady {
  /** Probe outcome status discriminator. */
  readonly status: 'ready'
  /** Normalized canonical loopback base URL. */
  readonly baseUrl: string
  /** Human-readable server label. */
  readonly label: string
  /** Classified speech candidate ready to populate Voice Settings. */
  readonly candidate: LocalVoiceCandidate
}

/** Reachable loopback server outcome that returned valid `/models` JSON with no recognized speech models. */
export interface LocalVoiceProbeNoSpeechModel {
  /** Probe outcome status discriminator. */
  readonly status: 'reachable-no-speech-model'
  /** Normalized canonical loopback base URL. */
  readonly baseUrl: string
  /** Human-readable server label. */
  readonly label: string
  /** Raw model identifiers advertised by `/models`. */
  readonly discoveredModels: readonly string[]
}

/** Unreachable, timed-out, oversized, or non-2xx loopback server probe outcome. */
export interface LocalVoiceProbeUnreachable {
  /** Probe outcome status discriminator. */
  readonly status: 'unreachable'
  /** Normalized canonical loopback base URL. */
  readonly baseUrl: string
  /** Human-readable server label. */
  readonly label: string
  /** Bounded diagnostic failure reason. */
  readonly reason: string
}

/** Per-target probe result returned by {@link discoverLocalVoiceEndpoints}. */
export type LocalVoiceProbeOutcome =
  | LocalVoiceProbeReady
  | LocalVoiceProbeNoSpeechModel
  | LocalVoiceProbeUnreachable

/** Minimal fetch response shape accepted by {@link LocalVoiceDiscoveryFetch}. */
export interface LocalVoiceDiscoveryResponse {
  /** Whether the HTTP response status is in the 2xx range. */
  readonly ok: boolean
  /** Numeric HTTP response status code. */
  readonly status: number
  /** Optional HTTP response headers used to enforce Content-Length caps before reading. */
  readonly headers?: Pick<Headers, 'get'>
  /** Optional streaming response body used for byte-bounded reading. */
  readonly body?: Response['body']
  /** Optional text reader fallback when streaming body is unavailable. */
  readonly text?: () => Promise<string>
  /** Optional arrayBuffer reader fallback when streaming body and text are unavailable. */
  readonly arrayBuffer?: () => Promise<ArrayBuffer>
  /** Optional JSON parser fallback for lightweight test doubles. */
  readonly json?: () => Promise<unknown>
}

/** Minimal fetch signature accepted for deterministic offline local voice discovery tests. */
export type LocalVoiceDiscoveryFetch = (
  input: string,
  init?: RequestInit,
) => Promise<LocalVoiceDiscoveryResponse>

/** Options controlling {@link discoverLocalVoiceEndpoints}. */
export interface DiscoverLocalVoiceOptions {
  /** Optional custom loopback targets replacing {@link DEFAULT_LOCAL_VOICE_TARGETS}. */
  readonly targets?: readonly LocalVoiceProbeTarget[]
  /** Bounded per-probe timeout in milliseconds (defaults to `1500`). */
  readonly timeoutMs?: number
  /** Maximum JSON response body size in bytes per probe (defaults to `524288`). */
  readonly maxResponseBytes?: number
  /** Optional caller cancellation signal composed with each per-probe timeout. */
  readonly signal?: AbortSignal
  /** Injectable fetch implementation for deterministic offline testing. */
  readonly fetch?: LocalVoiceDiscoveryFetch
}

/** Aggregated result across all probed loopback local speech server targets. */
export interface LocalVoiceDiscoveryResult {
  /** Per-target probe outcomes in the order targets were supplied. */
  readonly outcomes: readonly LocalVoiceProbeOutcome[]
  /** Deduplicated speech server candidates across all reachable targets. */
  readonly candidates: readonly LocalVoiceCandidate[]
}

/** Classified ASR and TTS model lists derived from a server's `/models` payload. */
export interface ClassifiedLocalVoiceModels {
  /** Deduplicated, priority-ranked ASR model identifiers. */
  readonly asrModels: readonly string[]
  /** Deduplicated, priority-ranked TTS model identifiers. */
  readonly ttsModels: readonly string[]
  /** Highest-priority recommended ASR model identifier, if any. */
  readonly recommendedAsrModel?: string
  /** Highest-priority recommended TTS model identifier, if any. */
  readonly recommendedTtsModel?: string
}

/** Default per-probe timeout budget in milliseconds for loopback local speech discovery. */
export const DEFAULT_LOCAL_VOICE_DISCOVERY_TIMEOUT_MS = 1_500

/** Default maximum JSON response body size in bytes accepted per `/models` probe (512 KiB). */
export const DEFAULT_LOCAL_VOICE_MAX_RESPONSE_BYTES = 512 * 1024

/** Default loopback OpenAI-compatible local speech server targets. */
export const DEFAULT_LOCAL_VOICE_TARGETS: readonly Required<LocalVoiceProbeTarget>[] = [
  { baseUrl: 'http://127.0.0.1:8000/v1', label: 'Speaches / Faster-Whisper' },
  { baseUrl: 'http://127.0.0.1:8880/v1', label: 'Kokoro-FastAPI' },
  { baseUrl: 'http://127.0.0.1:8080/v1', label: 'LocalAI / whisper.cpp' },
  { baseUrl: 'http://127.0.0.1:5050/v1', label: 'OpenedAI Speech' },
]

const MAX_DISCOVERY_TIMEOUT_MS = 15_000
const MAX_DISCOVERY_RESPONSE_BYTES = 4 * 1024 * 1024
const MAX_REASON_LENGTH = 200
const MAX_MODEL_ID_LENGTH = 128
const MAX_MODELS_PER_SERVER = 256
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]'])
const CANONICAL_LOOPBACK_AUTHORITY_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/u
const INVALID_TARGET_ERROR = 'voice: 本地语音探测地址必须是无凭据、查询参数和片段的本机环回 HTTP(S) 地址（localhost / 127.0.0.1 / [::1]）。'

/** Non-speech model families excluded from both ASR and TTS classification. */
const EXCLUDED_MODEL_PATTERNS: readonly RegExp[] = [
  /rerank/iu,
  /embed/iu,
  /(?:^|[/._:-])(?:diffusion|sdxl)(?:$|[/._:-])/iu,
]

/** Explicit ASR model family patterns ordered from highest to lowest recommendation priority. */
const ASR_PRIORITY_PATTERNS: readonly RegExp[] = [
  /faster[-_.]?whisper/iu,
  /sense[-_.]?voice/iu,
  /paraformer/iu,
  /whisper/iu,
  /transcribe/iu,
  /speech[-_.]?(?:to|2)[-_.]?text/iu,
  /(?:^|[/._:-])(?:stt|asr)(?:$|[/._:-])/iu,
]

/** Explicit TTS engine patterns (stronger signal than generic `speech`). */
const STRONG_TTS_PATTERNS: readonly RegExp[] = [
  /kokoro/iu,
  /cosy[-_.]?voice/iu,
  /(?:^|[/._:-])fish(?:[-_.]?(?:speech|audio))?(?:$|[/._:-])|fishspeech|fishaudio/iu,
  /(?:^|[/._:-])f5(?:[-_.]?tts)?(?:$|[/._:-])/iu,
  /xtts/iu,
  /(?:^|[/._:-])piper(?:$|[/._:-])/iu,
  /text[-_.]?(?:to|2)[-_.]?speech/iu,
  /tts/iu,
  /(?:^|[/._:-])bark(?:$|[/._:-])/iu,
]

/** Fallback generic TTS pattern applied only when the model is not explicitly ASR. */
const GENERIC_SPEECH_TTS_PATTERN = /(?:^|[/._:-])speech(?:$|[/._:-])|speech[-_.]|[-_.]speech/iu

interface ResolvedVoiceProbeTarget {
  readonly label: string
  readonly baseUrl: string
  readonly probeUrl: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function compareStringsDeterministically(left: string, right: string): number {
  const leftLower = left.toLowerCase()
  const rightLower = right.toLowerCase()
  if (leftLower < rightLower) return -1
  if (leftLower > rightLower) return 1
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function formatProbeErrorReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const singleLine = raw.replace(/\s+/gu, ' ').trim()
  if (singleLine.length === 0) return 'Connection failed'
  return singleLine.length <= MAX_REASON_LENGTH ? singleLine : `${singleLine.slice(0, MAX_REASON_LENGTH - 1)}…`
}

function resolveTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) return DEFAULT_LOCAL_VOICE_DISCOVERY_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('voice: 本地语音探测超时时间必须是大于 0 的有限毫秒数。')
  }
  return Math.min(MAX_DISCOVERY_TIMEOUT_MS, Math.ceil(timeoutMs))
}

function resolveMaxResponseBytes(maxResponseBytes: number | undefined): number {
  if (maxResponseBytes === undefined) return DEFAULT_LOCAL_VOICE_MAX_RESPONSE_BYTES
  if (!Number.isFinite(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new Error('voice: 本地语音探测响应字节上限必须是大于 0 的有限整数。')
  }
  return Math.min(MAX_DISCOVERY_RESPONSE_BYTES, Math.ceil(maxResponseBytes))
}

/**
 * Validate and normalize a loopback-only local speech server target URL.
 * Rejects any non-loopback host, non-canonical IP alias (e.g. `127.1`, `0.0.0.0`, `[::ffff:127.0.0.1]`),
 * embedded credentials, query string, fragment, backslash, or control character.
 * @param raw - Candidate base URL to validate.
 * @returns Normalized loopback base URL without trailing slash, or `undefined` when invalid.
 */
export function parseLoopbackVoiceBaseUrl(raw: string): string | undefined {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0 || /[\s\\?#]/u.test(trimmed)) return undefined
  const authorityMatch = /^https?:\/\/([^/\\\s?#]+)(?:\/|$)/iu.exec(trimmed)
  const authority = authorityMatch?.[1]?.toLowerCase()
  if (authority === undefined || authority.includes('@') || !CANONICAL_LOOPBACK_AUTHORITY_RE.test(authority)) {
    return undefined
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return undefined
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.search !== ''
    || parsed.hash !== ''
    || !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    return undefined
  }
  let trimmedPath = parsed.pathname.replace(/\/+$/u, '')
  if (trimmedPath.endsWith('/models')) {
    trimmedPath = trimmedPath.slice(0, -'/models'.length)
  }
  const normalizedPath = trimmedPath.length === 0 ? '/v1' : trimmedPath
  const normalized = `${parsed.origin}${normalizedPath}`
  const verified = parseOpenAiCompatibleBaseUrl(normalized)
  if (verified === undefined || !isOpenAiCompatibleLoopbackUrl(verified)) return undefined
  return verified
}

function resolveLoopbackTarget(target: LocalVoiceProbeTarget): ResolvedVoiceProbeTarget {
  const baseUrl = parseLoopbackVoiceBaseUrl(target.baseUrl)
  if (baseUrl === undefined) {
    throw new Error(INVALID_TARGET_ERROR)
  }
  const parsed = new URL(baseUrl)
  const trimmedLabel = target.label?.trim()
  const label = trimmedLabel !== undefined && trimmedLabel.length > 0 ? trimmedLabel : parsed.host
  return {
    label,
    baseUrl,
    probeUrl: `${baseUrl}/models`,
  }
}

function asrPriorityTier(model: string): number {
  const normalized = model.trim()
  if (normalized.length === 0) return -1
  for (const excluded of EXCLUDED_MODEL_PATTERNS) {
    if (excluded.test(normalized)) return -1
  }
  for (let tier = 0; tier < ASR_PRIORITY_PATTERNS.length; tier += 1) {
    const pattern = ASR_PRIORITY_PATTERNS[tier]
    if (pattern !== undefined && pattern.test(normalized)) return tier
  }
  return -1
}

function ttsPriorityTier(model: string, isAsr: boolean): number {
  const normalized = model.trim()
  if (normalized.length === 0) return -1
  for (const excluded of EXCLUDED_MODEL_PATTERNS) {
    if (excluded.test(normalized)) return -1
  }
  for (let tier = 0; tier < STRONG_TTS_PATTERNS.length; tier += 1) {
    const pattern = STRONG_TTS_PATTERNS[tier]
    if (pattern !== undefined && pattern.test(normalized)) return tier
  }
  if (!isAsr && GENERIC_SPEECH_TTS_PATTERN.test(normalized)) {
    return STRONG_TTS_PATTERNS.length
  }
  return -1
}

/**
 * Classify raw `/v1/models` identifiers into priority-ranked ASR and TTS model lists.
 * Recognizes common local speech model families (`whisper`, `faster-whisper`, `sensevoice`, `paraformer`,
 * `stt`, `asr`, `transcribe` for ASR; `kokoro`, `cosyvoice`, `fish`, `f5`, `xtts`, `piper`, `tts`, `bark`,
 * `speech` for TTS) while excluding plain chat, embedding, and rerank models.
 * @param models - Raw model identifiers returned by a local speech server.
 * @returns Deduplicated ASR/TTS model arrays alongside recommended defaults.
 */
export function classifyLocalVoiceModels(models: readonly string[]): ClassifiedLocalVoiceModels {
  const seen = new Set<string>()
  const asrScored: Array<{ readonly model: string; readonly tier: number }> = []
  const ttsScored: Array<{ readonly model: string; readonly tier: number }> = []

  for (const raw of models) {
    if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) continue
    const model = raw.trim()
    if (model.length === 0 || model.length > MAX_MODEL_ID_LENGTH || seen.has(model)) continue
    seen.add(model)

    const asrTier = asrPriorityTier(model)
    const isAsr = asrTier >= 0
    if (isAsr) {
      asrScored.push({ model, tier: asrTier })
    }
    const ttsTier = ttsPriorityTier(model, isAsr)
    if (ttsTier >= 0) {
      ttsScored.push({ model, tier: ttsTier })
    }
  }

  const compareScored = (
    left: { readonly model: string; readonly tier: number },
    right: { readonly model: string; readonly tier: number },
  ): number => {
    if (left.tier !== right.tier) return left.tier - right.tier
    return compareStringsDeterministically(left.model, right.model)
  }

  asrScored.sort(compareScored)
  ttsScored.sort(compareScored)

  const asrModels = asrScored.map(item => item.model)
  const ttsModels = ttsScored.map(item => item.model)
  const recommendedAsrModel = asrModels[0]
  const recommendedTtsModel = ttsModels[0]

  return {
    asrModels,
    ttsModels,
    ...(recommendedAsrModel === undefined ? {} : { recommendedAsrModel }),
    ...(recommendedTtsModel === undefined ? {} : { recommendedTtsModel }),
  }
}

function extractOpenAiModels(payload: unknown): readonly string[] | null {
  if (!isPlainObject(payload) || !Array.isArray(payload.data)) return null
  const rows: readonly unknown[] = payload.data
  const seen = new Set<string>()
  const models: string[] = []
  for (const row of rows) {
    if (!isPlainObject(row) || typeof row.id !== 'string' || CONTROL_CHAR_RE.test(row.id)) continue
    const trimmed = row.id.trim()
    if (trimmed.length === 0 || trimmed.length > MAX_MODEL_ID_LENGTH || seen.has(trimmed)) continue
    seen.add(trimmed)
    models.push(trimmed)
    if (models.length >= MAX_MODELS_PER_SERVER) break
  }
  return models
}

async function readBoundedJson(
  response: LocalVoiceDiscoveryResponse,
  maxBytes: number,
  signal: AbortSignal,
): Promise<unknown> {
  const contentLengthHeader = response.headers?.get('content-length')
  if (contentLengthHeader !== undefined && contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader)
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`Discovery response exceeded ${maxBytes} bytes`)
    }
  }

  if (response.body !== undefined && response.body !== null && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks: Buffer[] = []
    let total = 0
    try {
      for (;;) {
        signal.throwIfAborted()
        const step = await reader.read()
        if (step.done) break
        const value = step.value
        if (value === undefined || value.byteLength === 0) continue
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new Error(`Discovery response exceeded ${maxBytes} bytes`)
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
      }
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // Lock may already be released after cancellation.
      }
    }
    const text = Buffer.concat(chunks, total).toString('utf8')
    const parsed: unknown = JSON.parse(text)
    return parsed
  }

  if (typeof response.text === 'function') {
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`Discovery response exceeded ${maxBytes} bytes`)
    }
    const parsed: unknown = JSON.parse(text)
    return parsed
  }

  if (typeof response.arrayBuffer === 'function') {
    const raw = Buffer.from(await response.arrayBuffer())
    if (raw.length > maxBytes) {
      throw new Error(`Discovery response exceeded ${maxBytes} bytes`)
    }
    const parsed: unknown = JSON.parse(raw.toString('utf8'))
    return parsed
  }

  if (typeof response.json === 'function') {
    const parsed: unknown = await response.json()
    const serialized = JSON.stringify(parsed)
    if (serialized !== undefined && Buffer.byteLength(serialized, 'utf8') > maxBytes) {
      throw new Error(`Discovery response exceeded ${maxBytes} bytes`)
    }
    return parsed
  }

  throw new Error('Discovery response body is unreadable')
}

async function probeTarget(
  target: ResolvedVoiceProbeTarget,
  fetchImpl: LocalVoiceDiscoveryFetch,
  timeoutMs: number,
  maxResponseBytes: number,
  callerSignal?: AbortSignal,
): Promise<LocalVoiceProbeOutcome> {
  callerSignal?.throwIfAborted()
  const timeoutController = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let onCallerAbort: (() => void) | undefined

  const abortRace = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      const timeoutError = new Error(`Timed out after ${timeoutMs}ms`)
      timeoutController.abort(timeoutError)
      reject(timeoutError)
    }, timeoutMs)

    if (callerSignal !== undefined) {
      onCallerAbort = () => {
        reject(callerSignal.reason instanceof Error ? callerSignal.reason : new Error('Discovery aborted'))
      }
      callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    }
  })

  const signal = callerSignal === undefined
    ? timeoutController.signal
    : AbortSignal.any([callerSignal, timeoutController.signal])

  const probePromise = (async (): Promise<LocalVoiceProbeOutcome> => {
    const response = await fetchImpl(target.probeUrl, {
      method: 'GET',
      redirect: 'error',
      credentials: 'omit',
      headers: { Accept: 'application/json' },
      signal,
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined)
      return {
        status: 'unreachable',
        baseUrl: target.baseUrl,
        label: target.label,
        reason: `HTTP ${response.status}`,
      }
    }
    const payload = await readBoundedJson(response, maxResponseBytes, signal)
    const discoveredModels = extractOpenAiModels(payload)
    if (discoveredModels === null) {
      return {
        status: 'unreachable',
        baseUrl: target.baseUrl,
        label: target.label,
        reason: 'Invalid /models response payload',
      }
    }
    const classified = classifyLocalVoiceModels(discoveredModels)
    if (classified.asrModels.length === 0 && classified.ttsModels.length === 0) {
      return {
        status: 'reachable-no-speech-model',
        baseUrl: target.baseUrl,
        label: target.label,
        discoveredModels,
      }
    }
    const candidate: LocalVoiceCandidate = {
      baseUrl: target.baseUrl,
      label: target.label,
      asrModels: classified.asrModels,
      ttsModels: classified.ttsModels,
      ...(classified.recommendedAsrModel === undefined ? {} : { recommendedAsrModel: classified.recommendedAsrModel }),
      ...(classified.recommendedTtsModel === undefined ? {} : { recommendedTtsModel: classified.recommendedTtsModel }),
    }
    return {
      status: 'ready',
      baseUrl: target.baseUrl,
      label: target.label,
      candidate,
    }
  })()

  void probePromise.catch(() => undefined)

  try {
    return await Promise.race([probePromise, abortRace])
  } catch (error) {
    if (callerSignal?.aborted) {
      callerSignal.throwIfAborted()
    }
    if (timedOut) {
      return {
        status: 'unreachable',
        baseUrl: target.baseUrl,
        label: target.label,
        reason: `Timed out after ${timeoutMs}ms`,
      }
    }
    return {
      status: 'unreachable',
      baseUrl: target.baseUrl,
      label: target.label,
      reason: formatProbeErrorReason(error),
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (callerSignal !== undefined && onCallerAbort !== undefined) {
      callerSignal.removeEventListener('abort', onCallerAbort)
    }
  }
}

/**
 * Probe loopback OpenAI-compatible speech servers (`Speaches`, `Kokoro-FastAPI`, `LocalAI`, `OpenedAI Speech`)
 * for available ASR and TTS models.
 * Rejects any non-loopback host, non-canonical IP alias, embedded credentials, query string, or fragment before
 * sending any network request, enforces `credentials: 'omit'`, `redirect: 'error'`, bounded timeout, and bounded JSON reading.
 * @param options - Optional custom loopback targets, timeout, response byte limit, abort signal, and fetch override.
 * @returns Per-target probe outcomes alongside deduplicated speech server candidates.
 */
export async function discoverLocalVoiceEndpoints(
  options: DiscoverLocalVoiceOptions = {},
): Promise<LocalVoiceDiscoveryResult> {
  options.signal?.throwIfAborted()
  const timeoutMs = resolveTimeoutMs(options.timeoutMs)
  const maxResponseBytes = resolveMaxResponseBytes(options.maxResponseBytes)
  const rawTargets = options.targets ?? DEFAULT_LOCAL_VOICE_TARGETS
  const resolvedTargets = rawTargets.map(resolveLoopbackTarget)
  const fetchImpl: LocalVoiceDiscoveryFetch = options.fetch ?? globalThis.fetch

  const outcomes = await Promise.all(
    resolvedTargets.map(target => probeTarget(target, fetchImpl, timeoutMs, maxResponseBytes, options.signal)),
  )

  const seenBaseUrls = new Set<string>()
  const candidates: LocalVoiceCandidate[] = []
  for (const outcome of outcomes) {
    if (outcome.status !== 'ready') continue
    if (seenBaseUrls.has(outcome.candidate.baseUrl)) continue
    seenBaseUrls.add(outcome.candidate.baseUrl)
    candidates.push(outcome.candidate)
  }

  return { outcomes, candidates }
}
