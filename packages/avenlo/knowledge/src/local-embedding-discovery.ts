/**
 * Loopback-only auto-discovery for local Ollama, LM Studio, and OpenAI-compatible embedding servers.
 * Probing sends no credentials, follows no redirects, and normalizes every candidate via {@link resolveLocalEmbeddingConfig}.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/local-embedding-discovery
 */

import { resolveLocalEmbeddingConfig } from './local-embedding.ts'

/** Supported loopback local embedding runtime protocols. */
export type LocalEmbeddingRuntimeKind = 'ollama' | 'lmstudio' | 'openai-compatible'

/** Ready embedding endpoint and model candidate validated for local vector retrieval. */
export interface LocalEmbeddingCandidate {
  /** Local server protocol that exposed this model. */
  readonly runtime: LocalEmbeddingRuntimeKind
  /** Normalized loopback `/v1/embeddings` URL validated via `resolveLocalEmbeddingConfig`. */
  readonly endpoint: string
  /** Exact trimmed model identifier advertised by the local server. */
  readonly model: string
  /** Human-readable label combining the model identifier and runtime name. */
  readonly displayName: string
}

/** Probe result for a reachable runtime that advertises at least one embedding model. */
export interface LocalEmbeddingProbeReady {
  readonly status: 'ready'
  readonly runtime: LocalEmbeddingRuntimeKind
  readonly baseUrl: string
  readonly endpoint: string
  readonly models: readonly LocalEmbeddingCandidate[]
}

/** Probe result for a reachable runtime whose advertised models include no recognized embedding model. */
export interface LocalEmbeddingProbeNoEmbeddingModel {
  readonly status: 'reachable-no-embedding-model'
  readonly runtime: LocalEmbeddingRuntimeKind
  readonly baseUrl: string
  readonly endpoint: string
  readonly discoveredModels: readonly string[]
}

/** Probe result for an unreachable, timed-out, HTTP-error, or protocol-incompatible target. */
export interface LocalEmbeddingProbeUnreachable {
  readonly status: 'unreachable'
  readonly runtime: LocalEmbeddingRuntimeKind
  readonly baseUrl: string
  readonly reason: string
}

/** Discriminated outcome of probing one loopback local embedding runtime target. */
export type LocalEmbeddingProbeOutcome =
  | LocalEmbeddingProbeReady
  | LocalEmbeddingProbeNoEmbeddingModel
  | LocalEmbeddingProbeUnreachable

/** Loopback server target probed during local embedding auto-discovery. */
export interface LocalEmbeddingProbeTarget {
  /** Server protocol determining the discovery path and OpenAI-compatible embeddings endpoint. */
  readonly runtime: LocalEmbeddingRuntimeKind
  /** Loopback HTTP(S) base URL without credentials, query parameters, or fragments. */
  readonly baseUrl: string
}

/** Minimal fetch signature accepted for deterministic offline local embedding discovery tests. */
export type LocalEmbeddingDiscoveryFetch = (
  input: string,
  init?: RequestInit,
) => Promise<Pick<Response, 'ok' | 'status' | 'json'> & { readonly body?: Response['body'] }>

/** Options controlling {@link discoverLocalEmbeddingEndpoints}. */
export interface DiscoverLocalEmbeddingOptions {
  /** Optional custom loopback targets replacing the default Ollama and LM Studio ports. */
  readonly targets?: readonly LocalEmbeddingProbeTarget[]
  /** Bounded per-probe timeout in milliseconds (defaults to `1500`). */
  readonly timeoutMs?: number
  /** Optional caller cancellation signal composed with each per-probe timeout. */
  readonly signal?: AbortSignal
  /** Injectable fetch implementation for deterministic offline testing. */
  readonly fetch?: LocalEmbeddingDiscoveryFetch
}

/** Aggregated result across all probed loopback local embedding runtimes. */
export interface LocalEmbeddingDiscoveryResult {
  /** Per-target probe outcomes in the order targets were supplied. */
  readonly outcomes: readonly LocalEmbeddingProbeOutcome[]
  /** Deduplicated ready embedding candidates across all reachable runtimes, ranked by priority. */
  readonly candidates: readonly LocalEmbeddingCandidate[]
}

/** Default per-probe timeout budget in milliseconds for loopback local embedding discovery. */
export const DEFAULT_LOCAL_EMBEDDING_DISCOVERY_TIMEOUT_MS = 1_500

/** Default loopback probe targets for Ollama (`11434`) and LM Studio (`1234`). */
export const DEFAULT_LOCAL_EMBEDDING_TARGETS: readonly LocalEmbeddingProbeTarget[] = [
  { runtime: 'ollama', baseUrl: 'http://127.0.0.1:11434' },
  { runtime: 'lmstudio', baseUrl: 'http://127.0.0.1:1234' },
]

const MAX_DISCOVERY_TIMEOUT_MS = 30_000
const MAX_REASON_LENGTH = 200
const LOOPBACK_HOSTS: readonly string[] = ['127.0.0.1', '[::1]', 'localhost']
const VALID_RUNTIMES: readonly LocalEmbeddingRuntimeKind[] = ['ollama', 'lmstudio', 'openai-compatible']
const INVALID_TARGET_ERROR = 'knowledge: 本地词向量探测地址必须是无凭据、查询参数和片段的本机环回 HTTP(S) 地址。'

const RUNTIME_DISPLAY_NAMES: Readonly<Record<LocalEmbeddingRuntimeKind, string>> = {
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  'openai-compatible': 'OpenAI-compatible',
}

/**
 * Patterns that disqualify non-embedding models even when a shared family prefix appears
 * (for example `BAAI/bge-reranker-v2-m3`, `qwen3-rerank`, or `gte-rerank-v2`).
 */
const EXCLUDED_MODEL_PATTERNS: readonly RegExp[] = [
  /rerank/u,
  /(?:^|[/._:-])(?:chat|completion|completions|whisper|tts|stt|asr|diffusion|sdxl)(?:$|[/._:-])/u,
]

/** Ordered priority tiers for recognized embedding model families (lower index = higher priority). */
const EMBEDDING_MODEL_PRIORITY_PATTERNS: readonly RegExp[] = [
  /(?:^|[/._:-])bge[-_]?m3(?:$|[/._:-])/u,
  /(?:^|[/._:-])qwen3(?:[._]\d+)?[-_]?(?:text[-_]?)?embedding(?:$|[/._:-])/u,
  /(?:^|[/._:-])nomic[-_]embed[-_]text(?:$|[/._:-])/u,
  /(?:^|[/._:-])mxbai[-_]embed[-_]large(?:$|[/._:-])/u,
  /(?:^|[/._:-])snowflake[-_]arctic[-_]embed\d*(?:$|[/._:-])/u,
  /(?:^|[/._:-])bge[-_]large(?:$|[/._:-])/u,
  /(?:^|[/._:-])bge[-_]small(?:$|[/._:-])/u,
  /(?:^|[/._:-])gte[-_]/u,
  /(?:^|[/._:-])e5[-_]/u,
  /(?:^|[/._:-])all[-_]minilm(?:$|[/._:-])/u,
  /embed/u,
]

interface ResolvedProbeTarget {
  readonly runtime: LocalEmbeddingRuntimeKind
  readonly baseUrl: string
  readonly probeUrl: string
  readonly endpoint: string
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

function embeddingModelPriorityTier(model: string): number {
  const normalized = model.trim().toLowerCase()
  if (normalized.length === 0) return -1
  for (const excluded of EXCLUDED_MODEL_PATTERNS) {
    if (excluded.test(normalized)) return -1
  }
  for (let tier = 0; tier < EMBEDDING_MODEL_PRIORITY_PATTERNS.length; tier++) {
    const pattern = EMBEDDING_MODEL_PRIORITY_PATTERNS[tier]
    if (pattern !== undefined && pattern.test(normalized)) return tier
  }
  return -1
}

function formatCandidateDisplayName(runtime: LocalEmbeddingRuntimeKind, model: string): string {
  return `${model} (${RUNTIME_DISPLAY_NAMES[runtime]})`
}

function formatProbeErrorReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const singleLine = raw.replace(/\s+/gu, ' ').trim()
  if (singleLine.length === 0) return 'Connection failed'
  return singleLine.length <= MAX_REASON_LENGTH ? singleLine : `${singleLine.slice(0, MAX_REASON_LENGTH - 1)}…`
}

function resolveTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) return DEFAULT_LOCAL_EMBEDDING_DISCOVERY_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('knowledge: 本地词向量探测超时时间必须是大于 0 的有限毫秒数。')
  }
  return Math.min(MAX_DISCOVERY_TIMEOUT_MS, Math.ceil(timeoutMs))
}

function resolveLoopbackTarget(target: LocalEmbeddingProbeTarget): ResolvedProbeTarget {
  if (!VALID_RUNTIMES.includes(target.runtime)) {
    throw new Error('knowledge: 不支持的本地词向量服务协议类型。')
  }
  const input = target.baseUrl.trim()
  const authority = /^https?:\/\/([^/\\\s?#]+)(?:\/|$)/iu.exec(input)?.[1]
  if (authority === undefined || authority.includes('@') || /[?#\\\s]/u.test(input)) {
    throw new Error(INVALID_TARGET_ERROR)
  }
  const parsed = URL.parse(input)
  if (
    parsed === null
    || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.search !== ''
    || parsed.hash !== ''
    || !LOOPBACK_HOSTS.includes(parsed.hostname)
  ) {
    throw new Error(INVALID_TARGET_ERROR)
  }

  const trimmedPath = parsed.pathname.replace(/\/+$/u, '')
  let baseUrl: string
  let rawProbeUrl: string
  let rawEndpoint: string

  if (target.runtime === 'ollama') {
    let rootPath = trimmedPath
    if (rootPath.endsWith('/v1/embeddings')) rootPath = rootPath.slice(0, -'/v1/embeddings'.length)
    else if (rootPath.endsWith('/api/tags')) rootPath = rootPath.slice(0, -'/api/tags'.length)
    else if (rootPath.endsWith('/v1')) rootPath = rootPath.slice(0, -'/v1'.length)
    else if (rootPath.endsWith('/api')) rootPath = rootPath.slice(0, -'/api'.length)
    baseUrl = `${parsed.origin}${rootPath}`
    rawProbeUrl = `${baseUrl}/api/tags`
    rawEndpoint = `${baseUrl}/v1/embeddings`
  } else {
    let v1BasePath: string
    let normalizedBasePath: string
    if (trimmedPath.endsWith('/v1/embeddings')) {
      v1BasePath = trimmedPath.slice(0, -'/embeddings'.length)
      normalizedBasePath = trimmedPath.slice(0, -'/v1/embeddings'.length)
    } else if (trimmedPath.endsWith('/v1/models')) {
      v1BasePath = trimmedPath.slice(0, -'/models'.length)
      normalizedBasePath = trimmedPath.slice(0, -'/v1/models'.length)
    } else if (trimmedPath.endsWith('/v1')) {
      v1BasePath = trimmedPath
      normalizedBasePath = trimmedPath
    } else {
      v1BasePath = `${trimmedPath}/v1`
      normalizedBasePath = trimmedPath
    }
    baseUrl = `${parsed.origin}${normalizedBasePath}`
    rawProbeUrl = `${parsed.origin}${v1BasePath}/models`
    rawEndpoint = `${parsed.origin}${v1BasePath}/embeddings`
  }

  const probeUrl = resolveLocalEmbeddingConfig({ endpoint: rawProbeUrl, model: 'probe' }).endpoint
  const endpoint = resolveLocalEmbeddingConfig({ endpoint: rawEndpoint, model: 'probe' }).endpoint
  return { runtime: target.runtime, baseUrl, probeUrl, endpoint }
}

function extractOllamaModels(payload: unknown): readonly string[] | null {
  if (!isPlainObject(payload) || !Array.isArray(payload.models)) return null
  const rows: readonly unknown[] = payload.models
  const seen = new Set<string>()
  const models: string[] = []
  for (const row of rows) {
    if (!isPlainObject(row)) continue
    const rawName = typeof row.name === 'string' && row.name.trim().length > 0
      ? row.name
      : typeof row.model === 'string'
        ? row.model
        : undefined
    if (rawName === undefined) continue
    const trimmed = rawName.trim()
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed)
      models.push(trimmed)
    }
  }
  return models
}

function extractOpenAiModels(payload: unknown): readonly string[] | null {
  if (!isPlainObject(payload) || !Array.isArray(payload.data)) return null
  const rows: readonly unknown[] = payload.data
  const seen = new Set<string>()
  const models: string[] = []
  for (const row of rows) {
    if (!isPlainObject(row) || typeof row.id !== 'string') continue
    const trimmed = row.id.trim()
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed)
      models.push(trimmed)
    }
  }
  return models
}

function extractDiscoveredModels(runtime: LocalEmbeddingRuntimeKind, payload: unknown): readonly string[] | null {
  return runtime === 'ollama' ? extractOllamaModels(payload) : extractOpenAiModels(payload)
}

async function probeTarget(
  target: ResolvedProbeTarget,
  fetchImpl: LocalEmbeddingDiscoveryFetch,
  timeoutMs: number,
  callerSignal?: AbortSignal,
): Promise<LocalEmbeddingProbeOutcome> {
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

  const probePromise = (async (): Promise<LocalEmbeddingProbeOutcome> => {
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
        runtime: target.runtime,
        baseUrl: target.baseUrl,
        reason: `HTTP ${response.status}`,
      }
    }
    const payload: unknown = await response.json()
    const discoveredModels = extractDiscoveredModels(target.runtime, payload)
    if (discoveredModels === null) {
      return {
        status: 'unreachable',
        runtime: target.runtime,
        baseUrl: target.baseUrl,
        reason: target.runtime === 'ollama'
          ? 'Invalid Ollama /api/tags response payload'
          : 'Invalid /v1/models response payload',
      }
    }
    const rankedModels = rankEmbeddingModels(discoveredModels)
    if (rankedModels.length === 0) {
      return {
        status: 'reachable-no-embedding-model',
        runtime: target.runtime,
        baseUrl: target.baseUrl,
        endpoint: target.endpoint,
        discoveredModels,
      }
    }
    const models: LocalEmbeddingCandidate[] = rankedModels.map((model) => {
      const resolved = resolveLocalEmbeddingConfig({ endpoint: target.endpoint, model })
      return {
        runtime: target.runtime,
        endpoint: resolved.endpoint,
        model: resolved.model,
        displayName: formatCandidateDisplayName(target.runtime, resolved.model),
      }
    })
    return {
      status: 'ready',
      runtime: target.runtime,
      baseUrl: target.baseUrl,
      endpoint: target.endpoint,
      models,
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
        runtime: target.runtime,
        baseUrl: target.baseUrl,
        reason: `Timed out after ${timeoutMs}ms`,
      }
    }
    return {
      status: 'unreachable',
      runtime: target.runtime,
      baseUrl: target.baseUrl,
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
 * Determine whether a local server model identifier represents an embedding model rather than a chat or rerank model.
 * @param model - Raw model identifier advertised by Ollama, LM Studio, or an OpenAI-compatible server.
 * @returns `true` when the identifier matches a recognized embedding model pattern and is not excluded.
 */
export function isLikelyEmbeddingModel(model: string): boolean {
  return embeddingModelPriorityTier(model) >= 0
}

/**
 * Filter and deterministically rank embedding model identifiers by retrieval quality priority.
 * Prioritizes `bge-m3`, `qwen3-embedding`, `nomic-embed-text`, `mxbai-embed-large`, `snowflake-arctic-embed`,
 * `bge-large`, `bge-small`, `gte-`, `e5-`, `all-minilm`, and generic `*embed*` models while excluding chat and rerank models.
 * @param models - Raw model identifiers discovered from one or more local servers.
 * @returns Deduplicated, trimmed embedding model identifiers ordered from highest to lowest priority.
 */
export function rankEmbeddingModels(models: readonly string[]): readonly string[] {
  const seen = new Set<string>()
  const scored: Array<{ readonly model: string; readonly tier: number }> = []
  for (const raw of models) {
    const model = raw.trim()
    if (model.length === 0 || seen.has(model)) continue
    seen.add(model)
    const tier = embeddingModelPriorityTier(model)
    if (tier < 0) continue
    scored.push({ model, tier })
  }
  scored.sort((left, right) => {
    if (left.tier !== right.tier) return left.tier - right.tier
    return compareStringsDeterministically(left.model, right.model)
  })
  return scored.map(item => item.model)
}

/**
 * Probe loopback Ollama, LM Studio, or custom OpenAI-compatible servers for ready local embedding models.
 * Rejects any non-loopback host, embedded credentials, query string, or fragment before sending any request,
 * and validates every returned candidate endpoint and model via `resolveLocalEmbeddingConfig`.
 * @param options - Optional custom loopback targets, per-probe timeout, abort signal, and fetch override.
 * @returns Per-target probe outcomes alongside globally ranked ready embedding candidates.
 */
export async function discoverLocalEmbeddingEndpoints(
  options: DiscoverLocalEmbeddingOptions = {},
): Promise<LocalEmbeddingDiscoveryResult> {
  options.signal?.throwIfAborted()
  const timeoutMs = resolveTimeoutMs(options.timeoutMs)
  const rawTargets = options.targets ?? DEFAULT_LOCAL_EMBEDDING_TARGETS
  const resolvedTargets = rawTargets.map(resolveLoopbackTarget)
  const fetchImpl: LocalEmbeddingDiscoveryFetch = options.fetch ?? globalThis.fetch

  const outcomes = await Promise.all(
    resolvedTargets.map(target => probeTarget(target, fetchImpl, timeoutMs, options.signal)),
  )

  const seenCandidates = new Set<string>()
  const scoredCandidates: Array<{
    readonly candidate: LocalEmbeddingCandidate
    readonly tier: number
    readonly targetIndex: number
  }> = []

  for (let targetIndex = 0; targetIndex < outcomes.length; targetIndex++) {
    const outcome = outcomes[targetIndex]
    if (outcome?.status !== 'ready') continue
    for (const candidate of outcome.models) {
      const key = JSON.stringify([candidate.endpoint, candidate.model])
      if (seenCandidates.has(key)) continue
      seenCandidates.add(key)
      scoredCandidates.push({
        candidate,
        tier: embeddingModelPriorityTier(candidate.model),
        targetIndex,
      })
    }
  }

  scoredCandidates.sort((left, right) => {
    if (left.tier !== right.tier) return left.tier - right.tier
    if (left.targetIndex !== right.targetIndex) return left.targetIndex - right.targetIndex
    return compareStringsDeterministically(left.candidate.model, right.candidate.model)
  })

  return {
    outcomes,
    candidates: scoredCandidates.map(item => item.candidate),
  }
}
