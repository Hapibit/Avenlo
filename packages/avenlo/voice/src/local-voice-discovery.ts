/**
 * Loopback-only auto-discovery for local OpenAI-compatible speech servers
 * (Speaches / faster-whisper-server, Kokoro-FastAPI, OpenedAI Speech, LocalAI, whisper.cpp).
 * Enforces canonical literal loopback authority (`localhost`, `127.0.0.1`, `[::1]`),
 * sends no credentials, rejects redirects, and bounds both probe latency and JSON response size.
 * @module @deepseek-ai/dsh-avenlo-voice/src/local-voice-discovery
 */

import { LOOPBACK_HOSTS } from './aliyun/protocol.js'
import {
  asPlainRecord,
  handleStreamCleanupError,
  pickDefined,
  readBoundedStreamBytes,
} from './host-utils.js'
import { isOpenAiCompatibleLoopbackUrl, parseOpenAiCompatibleBaseUrl } from './settings.js'

/** Friendly speech capability tags surfaced for discovered local ONNX / OpenAI-compatible servers. */
export type LocalVoiceCapabilityTag = 'natural-local-tts' | 'fast-local-asr'

/** Loopback speech server target probed during local voice auto-discovery. */
export interface LocalVoiceProbeTarget {
  /** Human-readable server label displayed in Settings UI candidate pills. */
  readonly label?: string
  /** Canonical literal loopback HTTP(S) base URL without credentials, query parameters, or fragments. */
  readonly baseUrl: string
  /** Optional static capability tags declaring expected ONNX/local engine roles. */
  readonly capabilityTags?: readonly LocalVoiceCapabilityTag[]
}

/** Curated local ONNX / loopback speech preset with friendly engine label and capability tags. */
export interface LocalVoicePresetTarget extends Required<LocalVoiceProbeTarget> {
  /** Recognized local runtime family hint (e.g. `'kokoro-fastapi' | 'sherpa-onnx' | 'sensevoice'`). */
  readonly engineFamily: 'speaches' | 'kokoro-fastapi' | 'sherpa-onnx' | 'openedai-speech'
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
  /** Friendly capability tags derived from classified local ASR/TTS models when requested or preset-backed. */
  readonly capabilityTags?: readonly LocalVoiceCapabilityTag[]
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
  /** Include friendly `capabilityTags` (`natural-local-tts`, `fast-local-asr`) on ready candidates. */
  readonly includeCapabilityTags?: boolean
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
export const DEFAULT_LOCAL_VOICE_TARGETS: readonly Required<Pick<LocalVoiceProbeTarget, 'baseUrl' | 'label'>>[] = [
  { baseUrl: 'http://127.0.0.1:8000/v1', label: 'Speaches / Faster-Whisper' },
  { baseUrl: 'http://127.0.0.1:8880/v1', label: 'Kokoro-FastAPI' },
  { baseUrl: 'http://127.0.0.1:8080/v1', label: 'LocalAI / whisper.cpp' },
  { baseUrl: 'http://127.0.0.1:5050/v1', label: 'OpenedAI Speech' },
]

/**
 * Curated local ONNX & SenseVoice loopback endpoint presets with friendly capability tags
 * (`natural-local-tts`, `fast-local-asr`) for zero-network preset lookup and ONNX discovery.
 */
export const LOCAL_VOICE_ONNX_PRESETS: readonly LocalVoicePresetTarget[] = [
  {
    baseUrl: 'http://127.0.0.1:8880/v1',
    label: 'Kokoro-FastAPI',
    engineFamily: 'kokoro-fastapi',
    capabilityTags: ['natural-local-tts'],
  },
  {
    baseUrl: 'http://127.0.0.1:8000/v1',
    label: 'Speaches / Sherpa-ONNX / SenseVoice',
    engineFamily: 'speaches',
    capabilityTags: ['fast-local-asr', 'natural-local-tts'],
  },
  {
    baseUrl: 'http://127.0.0.1:8080/v1',
    label: 'Sherpa-ONNX / LocalAI / whisper.cpp',
    engineFamily: 'sherpa-onnx',
    capabilityTags: ['fast-local-asr', 'natural-local-tts'],
  },
  {
    baseUrl: 'http://127.0.0.1:5050/v1',
    label: 'OpenedAI Speech',
    engineFamily: 'openedai-speech',
    capabilityTags: ['natural-local-tts'],
  },
]

const MAX_DISCOVERY_TIMEOUT_MS = 15_000
const MAX_DISCOVERY_RESPONSE_BYTES = 4 * 1024 * 1024
const MAX_REASON_LENGTH = 200
const MAX_MODEL_ID_LENGTH = 128
const MAX_MODELS_PER_SERVER = 256
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u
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
  /sherpa[-_.]?onnx(?!.*(?:tts|vits|kokoro|matcha))/iu,
  /zipformer|fire[-_.]?red[-_.]?asr/iu,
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
  /sherpa[-_.]?onnx[-_.]?(?:vits|matcha|tts)/iu,
  /matcha[-_.]?tts|(?:^|[/._:-])vits(?:$|[/._:-])/iu,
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
  readonly includeCapabilityTags: boolean
}

function compareStringsDeterministically(left: string, right: string): number {
  const leftLower = left.toLowerCase(); const rightLower = right.toLowerCase()
  if (leftLower !== rightLower) return leftLower < rightLower ? -1 : 1
  return left < right ? -1 : left > right ? 1 : 0
}

function formatProbeErrorReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const singleLine = raw.replace(/\s+/gu, ' ').trim()
  if (singleLine.length === 0) return 'Connection failed'
  return singleLine.length <= MAX_REASON_LENGTH ? singleLine : `${singleLine.slice(0, MAX_REASON_LENGTH - 1)}…`
}

function resolveBoundedPositiveInt(value: number | undefined, fallback: number, max: number, errorMessage: string): number {
  if (value === undefined) return fallback
  if (!Number.isFinite(value) || value <= 0) throw new Error(errorMessage)
  return Math.min(max, Math.ceil(value))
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
  const authority = /^https?:\/\/([^/\\\s?#]+)(?:\/|$)/iu.exec(trimmed)?.[1]?.toLowerCase()
  if (authority === undefined || authority.includes('@') || !CANONICAL_LOOPBACK_AUTHORITY_RE.test(authority)) return undefined
  let parsed: URL
  try { parsed = new URL(trimmed) } catch { return undefined }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== ''
    || !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return undefined
  }
  const trimmedPath = parsed.pathname.replace(/\/+$/u, '').replace(/\/models$/u, '')
  const verified = parseOpenAiCompatibleBaseUrl(`${parsed.origin}${trimmedPath.length === 0 ? '/v1' : trimmedPath}`)
  return verified !== undefined && isOpenAiCompatibleLoopbackUrl(verified) ? verified : undefined
}

function resolveLoopbackTarget(target: LocalVoiceProbeTarget, includeCapabilityTags: boolean): ResolvedVoiceProbeTarget {
  const baseUrl = parseLoopbackVoiceBaseUrl(target.baseUrl)
  if (baseUrl === undefined) throw new Error(INVALID_TARGET_ERROR)
  const label = target.label?.trim() || new URL(baseUrl).host
  return {
    label,
    baseUrl,
    probeUrl: `${baseUrl}/models`,
    includeCapabilityTags: includeCapabilityTags || target.capabilityTags !== undefined,
  }
}

function matchPriorityTier(model: string, patterns: readonly RegExp[]): number {
  const normalized = model.trim()
  if (normalized.length === 0 || EXCLUDED_MODEL_PATTERNS.some(pattern => pattern.test(normalized))) return -1
  return patterns.findIndex(pattern => pattern.test(normalized))
}

function ttsPriorityTier(model: string, isAsr: boolean): number {
  const tier = matchPriorityTier(model, STRONG_TTS_PATTERNS)
  if (tier >= 0) return tier
  const normalized = model.trim()
  return !isAsr && normalized.length > 0
    && !EXCLUDED_MODEL_PATTERNS.some(pattern => pattern.test(normalized))
    && GENERIC_SPEECH_TTS_PATTERN.test(normalized)
    ? STRONG_TTS_PATTERNS.length
    : -1
}

/**
 * Derive friendly capability tags (`fast-local-asr`, `natural-local-tts`) from classified ASR/TTS models
 * or raw model identifier arrays without performing any network calls.
 * @param input - Classified voice model lists or raw model identifier list.
 * @returns Deduplicated capability tag array in canonical order.
 */
export function classifyLocalVoiceCapabilities(
  input: Pick<ClassifiedLocalVoiceModels, 'asrModels' | 'ttsModels'> | readonly string[],
): readonly LocalVoiceCapabilityTag[] {
  const classified = 'asrModels' in input ? input : classifyLocalVoiceModels(input)
  const tags: LocalVoiceCapabilityTag[] = []
  if (classified.asrModels.length > 0) tags.push('fast-local-asr')
  if (classified.ttsModels.length > 0) tags.push('natural-local-tts')
  return tags
}

/**
 * Classify raw `/v1/models` identifiers into priority-ranked ASR and TTS model lists.
 * Recognizes common local speech model families (`whisper`, `faster-whisper`, `sensevoice`, `sherpa-onnx`,
 * `zipformer`, `paraformer`, `stt`, `asr`, `transcribe` for ASR; `kokoro`, `cosyvoice`, `fish`, `f5`,
 * `sherpa-onnx-vits`, `matcha-tts`, `xtts`, `piper`, `tts`, `bark`, `speech` for TTS) while excluding plain chat,
 * embedding, and rerank models.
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
    const asrTier = matchPriorityTier(model, ASR_PRIORITY_PATTERNS)
    if (asrTier >= 0) asrScored.push({ model, tier: asrTier })
    const ttsTier = ttsPriorityTier(model, asrTier >= 0)
    if (ttsTier >= 0) ttsScored.push({ model, tier: ttsTier })
  }
  const byTier = (l: { readonly model: string; readonly tier: number }, r: { readonly model: string; readonly tier: number }) =>
    l.tier !== r.tier ? l.tier - r.tier : compareStringsDeterministically(l.model, r.model)
  const asrModels = asrScored.sort(byTier).map(item => item.model)
  const ttsModels = ttsScored.sort(byTier).map(item => item.model)
  return { asrModels, ttsModels, ...pickDefined({ recommendedAsrModel: asrModels.at(0), recommendedTtsModel: ttsModels.at(0) }) }
}

function extractOpenAiModels(payload: unknown): readonly string[] | null {
  const record = asPlainRecord(payload)
  if (record === undefined || !Array.isArray(record.data)) return null
  const seen = new Set<string>()
  const models: string[] = []
  for (const row of record.data as readonly unknown[]) {
    const id = asPlainRecord(row)?.id
    if (typeof id !== 'string' || CONTROL_CHAR_RE.test(id)) continue
    const trimmed = id.trim()
    if (trimmed.length === 0 || trimmed.length > MAX_MODEL_ID_LENGTH || seen.has(trimmed)) continue
    seen.add(trimmed); models.push(trimmed)
    if (models.length >= MAX_MODELS_PER_SERVER) break
  }
  return models
}

async function readBoundedJson(response: LocalVoiceDiscoveryResponse, maxBytes: number, signal: AbortSignal): Promise<unknown> {
  const tooLarge = () => new Error(`Discovery response exceeded ${maxBytes} bytes`)
  const bytes = await readBoundedStreamBytes(response, maxBytes, signal, 'discovery', tooLarge)
  if (bytes !== undefined) {
    const parsed: unknown = JSON.parse(bytes.toString('utf8'))
    return parsed
  }
  if (typeof response.text === 'function') {
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw tooLarge()
    const parsed: unknown = JSON.parse(text)
    return parsed
  }
  if (typeof response.json === 'function') {
    const parsed: unknown = await response.json()
    if (parsed !== undefined && Buffer.byteLength(JSON.stringify(parsed), 'utf8') > maxBytes) throw tooLarge()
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
  let timer: ReturnType<typeof setTimeout> | undefined
  let onCallerAbort: (() => void) | undefined
  const unreachable = (reason: string): LocalVoiceProbeOutcome => ({
    status: 'unreachable', baseUrl: target.baseUrl, label: target.label, reason,
  })
  const abortRace = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const timeoutError = new Error(`Timed out after ${timeoutMs}ms`)
      timeoutController.abort(timeoutError); reject(timeoutError)
    }, timeoutMs)
    if (callerSignal !== undefined) {
      onCallerAbort = () => { reject(callerSignal.reason instanceof Error ? callerSignal.reason : new Error('Discovery aborted')) }
      callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    }
  })
  const signal = callerSignal === undefined ? timeoutController.signal : AbortSignal.any([callerSignal, timeoutController.signal])
  const probePromise = (async (): Promise<LocalVoiceProbeOutcome> => {
    const response = await fetchImpl(target.probeUrl, {
      method: 'GET', redirect: 'error', credentials: 'omit', headers: { Accept: 'application/json' }, signal,
    })
    if (!response.ok) {
      void response.body?.cancel().catch((error: unknown) => {
        handleStreamCleanupError('discovery non-ok response body cancel', error, signal)
      })
      return unreachable(`HTTP ${response.status}`)
    }
    const discoveredModels = extractOpenAiModels(await readBoundedJson(response, maxResponseBytes, signal))
    if (discoveredModels === null) return unreachable('Invalid /models response payload')
    const classified = classifyLocalVoiceModels(discoveredModels)
    if (classified.asrModels.length === 0 && classified.ttsModels.length === 0) {
      return { status: 'reachable-no-speech-model', baseUrl: target.baseUrl, label: target.label, discoveredModels }
    }
    const capabilityTags = target.includeCapabilityTags ? classifyLocalVoiceCapabilities(classified) : undefined
    return {
      status: 'ready', baseUrl: target.baseUrl, label: target.label,
      candidate: {
        baseUrl: target.baseUrl, label: target.label, asrModels: classified.asrModels, ttsModels: classified.ttsModels,
        ...pickDefined({
          recommendedAsrModel: classified.recommendedAsrModel,
          recommendedTtsModel: classified.recommendedTtsModel,
          capabilityTags,
        }),
      },
    }
  })()
  void probePromise.catch((error: unknown) => {
    if (callerSignal?.aborted || timeoutController.signal.aborted || (error instanceof Error && error.name === 'AbortError')) return
    console.warn('[avenlo-voice] local voice discovery probe failed (%s): %s', target.baseUrl, formatProbeErrorReason(error))
  })
  try {
    return await Promise.race([probePromise, abortRace])
  } catch (error) {
    if (callerSignal?.aborted) callerSignal.throwIfAborted()
    return timeoutController.signal.aborted ? unreachable(`Timed out after ${timeoutMs}ms`) : unreachable(formatProbeErrorReason(error))
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (callerSignal !== undefined && onCallerAbort !== undefined) callerSignal.removeEventListener('abort', onCallerAbort)
  }
}

/**
 * Probe loopback OpenAI-compatible speech servers (`Speaches`, `Kokoro-FastAPI`, `Sherpa-ONNX`, `SenseVoice`, `LocalAI`, `OpenedAI Speech`)
 * for available ASR and TTS models.
 * Rejects any non-loopback host, non-canonical IP alias, embedded credentials, query string, or fragment before
 * sending any network request, enforces `credentials: 'omit'`, `redirect: 'error'`, bounded timeout, and bounded JSON reading.
 * @param options - Optional custom loopback targets, timeout, response byte limit, abort signal, and fetch override.
 * @returns Per-target probe outcomes alongside deduplicated speech server candidates.
 */
export async function discoverLocalVoiceEndpoints(options: DiscoverLocalVoiceOptions = {}): Promise<LocalVoiceDiscoveryResult> {
  options.signal?.throwIfAborted()
  const timeoutMs = resolveBoundedPositiveInt(options.timeoutMs, DEFAULT_LOCAL_VOICE_DISCOVERY_TIMEOUT_MS, MAX_DISCOVERY_TIMEOUT_MS,
    'voice: 本地语音探测超时时间必须是大于 0 的有限毫秒数。')
  const maxResponseBytes = resolveBoundedPositiveInt(options.maxResponseBytes, DEFAULT_LOCAL_VOICE_MAX_RESPONSE_BYTES,
    MAX_DISCOVERY_RESPONSE_BYTES, 'voice: 本地语音探测响应字节上限必须是大于 0 的有限整数。')
  const includeCapabilityTags = options.includeCapabilityTags === true
  const resolvedTargets = (options.targets ?? DEFAULT_LOCAL_VOICE_TARGETS).map(target =>
    resolveLoopbackTarget(target, includeCapabilityTags),
  )
  const fetchImpl: LocalVoiceDiscoveryFetch = options.fetch ?? globalThis.fetch
  const outcomes = await Promise.all(
    resolvedTargets.map(target => probeTarget(target, fetchImpl, timeoutMs, maxResponseBytes, options.signal)),
  )
  const seenBaseUrls = new Set<string>()
  const candidates: LocalVoiceCandidate[] = []
  for (const outcome of outcomes) {
    if (outcome.status !== 'ready' || seenBaseUrls.has(outcome.candidate.baseUrl)) continue
    seenBaseUrls.add(outcome.candidate.baseUrl)
    candidates.push(outcome.candidate)
  }
  return { outcomes, candidates }
}

/** Minimum per-probe timeout budget in milliseconds accepted from discovery route query parameters. */
export const MIN_LOCAL_VOICE_DISCOVERY_TIMEOUT_MS = 100

/** Maximum per-probe timeout budget in milliseconds accepted from discovery route query parameters. */
export const MAX_LOCAL_VOICE_DISCOVERY_TIMEOUT_MS: number = MAX_DISCOVERY_TIMEOUT_MS

/** Validated query parameters parsed from `GET /plugins/avenlo-voice/local-discovery`. */
export type LocalDiscoveryQueryResult =
  | { readonly ok: true; readonly timeoutMs?: number; readonly includeOnnx: boolean }
  | { readonly ok: false; readonly error: string }

/**
 * Parse and validate bounded query parameters (`timeoutMs`, `includeOnnx`) for local voice discovery.
 * @param rawUrl - Raw request URL string (may omit query string).
 * @returns Parsed query options or a structured `400`-safe error description.
 */
export function parseLocalDiscoveryQuery(rawUrl: string | undefined): LocalDiscoveryQueryResult {
  if (rawUrl === undefined) return { ok: true, includeOnnx: false }
  const queryIndex = rawUrl.indexOf('?')
  if (queryIndex < 0) return { ok: true, includeOnnx: false }
  const params = new URLSearchParams(rawUrl.slice(queryIndex + 1))

  let timeoutMs: number | undefined
  const rawTimeout = params.get('timeoutMs')?.trim() ?? ''
  if (rawTimeout !== '') {
    if (!/^\d+$/u.test(rawTimeout)) return { ok: false, error: 'timeoutMs must be a positive integer' }
    const parsed = Number(rawTimeout)
    if (!Number.isSafeInteger(parsed) || parsed <= 0) return { ok: false, error: 'timeoutMs must be a positive integer' }
    timeoutMs = Math.min(MAX_LOCAL_VOICE_DISCOVERY_TIMEOUT_MS, Math.max(MIN_LOCAL_VOICE_DISCOVERY_TIMEOUT_MS, parsed))
  }

  let includeOnnx = false
  const rawIncludeOnnx = params.get('includeOnnx')?.trim().toLowerCase() ?? ''
  if (rawIncludeOnnx !== '') {
    if (rawIncludeOnnx === '1' || rawIncludeOnnx === 'true') includeOnnx = true
    else if (rawIncludeOnnx !== '0' && rawIncludeOnnx !== 'false') {
      return { ok: false, error: 'includeOnnx must be 1, 0, true, or false' }
    }
  }

  return { ok: true, ...(timeoutMs === undefined ? {} : { timeoutMs }), includeOnnx }
}

function ensureCandidateCapabilityTags(candidates: readonly LocalVoiceCandidate[]): readonly LocalVoiceCandidate[] {
  return candidates.map(candidate => candidate.capabilityTags !== undefined
    ? candidate
    : { ...candidate, capabilityTags: classifyLocalVoiceCapabilities(candidate) })
}

/**
 * Execute local voice discovery for validated route query parameters, always surfacing `capabilityTags`.
 * @param query - Validated discovery query parameters.
 * @param signal - Request abort signal.
 * @param discover - Optional injectable discovery implementation for testing.
 * @returns Discovery payload ready for HTTP JSON serialization.
 */
export async function runLocalVoiceDiscovery(
  query: Extract<LocalDiscoveryQueryResult, { ok: true }>,
  signal: AbortSignal,
  discover: (options?: DiscoverLocalVoiceOptions) => Promise<LocalVoiceDiscoveryResult> = discoverLocalVoiceEndpoints,
): Promise<LocalVoiceDiscoveryResult> {
  const result = await discover({
    signal,
    includeCapabilityTags: true,
    ...(query.timeoutMs === undefined ? {} : { timeoutMs: query.timeoutMs }),
    ...(query.includeOnnx ? { targets: LOCAL_VOICE_ONNX_PRESETS } : {}),
  })
  return {
    outcomes: result.outcomes,
    candidates: ensureCandidateCapabilityTags(result.candidates),
  }
}
