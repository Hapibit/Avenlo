// Adapted from dsh-aurabot-qq/src/core/llm.js (MIT) with provider-aware vision routing and fallback.
import {
  sliceUtf16Safe,
  type DshAttachmentsServiceLike,
  type DshLlmServiceLike,
  type DshLlmStreamChunk,
  type LoggerLike,
} from './types.ts'

export { sliceUtf16Safe } from './types.ts'

/** Preferred model tuple passed into multimodal vision routing. */
export interface VisionRoutePreference {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string | undefined
}

/** Resolved vision route indicating whether fallback to `deepseek-flash` occurred. */
export interface VisionRoute extends VisionRoutePreference {
  readonly fellBackFromTextOnly: boolean
  readonly supportsImage: boolean
  readonly cached: boolean
  readonly reason: string
}

/** Result returned by `askVisionModel` after admission and optional token widening. */
export interface VisionModelAnswer {
  readonly route: VisionRoute
  readonly text: string
  readonly attempts: number
  readonly retriedWithoutReasoning: boolean
  readonly widenedMaxTokens: boolean
  readonly finalMaxTokens: number
}

/** Default same-key vision fallback (`DeepSeek-V4.1-Flash` with reasoning disabled). */
export const DEFAULT_VISION_FALLBACK: Readonly<VisionRoutePreference> = {
  provider: 'deepseek-official',
  model: 'deepseek-flash',
  reasoningEffort: 'off',
}

/** Capability lookup cache TTL (10 minutes). */
export const VISION_CAPABILITY_TTL_MS = 10 * 60 * 1000
/** Short negative capability cache TTL (5 minutes) for models that reject images at runtime. */
export const VISION_NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000
/** Model identifier excluded from vision routing (`'provider/model'`, `'provider::model'`, or `{ provider, model }`). */
export type VisionModelExclusion = string | { readonly provider: string; readonly model: string }
const VISION_STREAM_TIMEOUT_MS = 30_000
const DEFAULT_MAX_LLM_STREAM_CHARS = 16_384
const MAX_WIDENED_TOKENS = 4_000
const MAX_PROBES_PER_PROVIDER = 6
const MAX_TOTAL_VISION_PROBES = 18
const UNSUPPORTED_REASONING_CODE_RE = /\bUNSUPPORTED_REASONING_EFFORT\b/u
const REASONING_EFFORT_TERM_RE = /\breasoning[\s_-]*effort\b/iu
const UNSUPPORTED_PARAM_TERM_RE = /\b(?:unsupported|invalid|unknown|not[\s_-]?supported|unrecognized|does\s+not\s+support)\b/iu
const NON_PARAM_TRANSIENT_ERR_RE = /\b(?:rate[\s_-]*limit|too\s+many\s+requests|quota|timeout|timed[\s_-]*out|429|503|504)\b/iu
const VISION_PROVIDER_LEVEL_ERR_RE = /\b(?:401|402|403|unauthorized|forbidden|authentication|api[\s_-]*key|credential|quota)\b/iu
const VISION_RETRYABLE_ERR_RE = new RegExp(
  [
    '\\b(?:401|402|403|404|408|429|500|502|503|504)\\b',
    '|\\b(?:econnrefused|econnreset|etimedout|enotfound|ehostunreach|epipe|eai_again|fetch\\s+failed|network\\s+error|socket\\s+hang\\s+up|timed?\\s*out|timeout|unauthorized|forbidden|authentication|api[\\s_-]*key|credential|quota|rate[\\s_-]*limit|overloaded|service[\\s_-]*unavailable|bad[\\s_-]*gateway)\\b',
  ].join(''),
  'iu',
)
const VISION_MODEL_HINT_RE = /(?:^|[-_/.])(?:vl|vision|omni|flash|4o|gemini|claude|sonnet|haiku)(?:$|[-_/.])/iu
const REASONING_MODEL_HINT_RE = /(?:^|[-_/.])(?:r1|reasoner|thinking|o1|o3|o4|qwq)(?:$|[-_/.])/iu
/** Regex detecting runtime image-modality rejections (including `UNSUPPORTED_CONTENT`). */
export const IMAGE_MODALITY_ERROR_RE = /(?:image|vision|multimodal|unsupported[\s_-]+content|media[\s_-]*type)/iu

/** Return `true` when an LLM stream/API error signals image-modality rejection. */
export function isImageModalityRejectionError(message: string): boolean {
  return IMAGE_MODALITY_ERROR_RE.test(message)
}

/**
 * Determine whether an LLM error explicitly signals an unsupported or invalid `reasoningEffort`
 * parameter rather than a transient rate-limit, quota, or timeout failure.
 * @param message - Raw error message or failure summary.
 * @returns `true` only when safe to retry once without `reasoningEffort`.
 */
export function isUnsupportedReasoningEffortError(message: string): boolean {
  if (UNSUPPORTED_REASONING_CODE_RE.test(message)) return true
  if (NON_PARAM_TRANSIENT_ERR_RE.test(message)) return false
  return REASONING_EFFORT_TERM_RE.test(message) && UNSUPPORTED_PARAM_TERM_RE.test(message)
}

interface CapabilityCacheEntry {
  readonly supportsImage: boolean
  readonly efforts?: readonly string[] | undefined
  readonly expiresAtMs: number
  readonly reason: string
}

const capabilityCache = new Map<string, CapabilityCacheEntry>()
const visionRejectCache = new Map<string, { readonly expiresAtMs: number; readonly reason: string }>()

/** Clear cached vision capability and runtime rejection entries across tests or provider switches. */
export function clearVisionRouteCache(): void {
  capabilityCache.clear()
  visionRejectCache.clear()
}

function modelCacheKey(provider: string, model: string): string {
  return `${provider.trim()}::${model.trim()}`
}

function normalizeExcludedModels(excludeModels?: readonly VisionModelExclusion[]): Set<string> {
  const out = new Set<string>()
  if (!excludeModels) return out
  for (const item of excludeModels) {
    if (typeof item === 'string') {
      const trimmed = item.trim()
      if (!trimmed) continue
      const sepIdx = trimmed.indexOf('::')
      if (sepIdx > 0) {
        out.add(modelCacheKey(trimmed.slice(0, sepIdx), trimmed.slice(sepIdx + 2)))
      } else {
        const slashIdx = trimmed.indexOf('/')
        if (slashIdx > 0) out.add(modelCacheKey(trimmed.slice(0, slashIdx), trimmed.slice(slashIdx + 1)))
      }
    } else if (item.provider.trim() && item.model.trim()) {
      out.add(modelCacheKey(item.provider, item.model))
    }
  }
  return out
}

/** Record a model as rejecting image inputs at runtime using a short negative TTL (default 5 min). */
export function markVisionModelRejected(
  provider: string,
  model: string,
  opts?: { readonly nowMs?: number | undefined; readonly ttlMs?: number | undefined; readonly reason?: string | undefined },
): void {
  const key = modelCacheKey(provider, model)
  if (key === '::') return
  const now = opts?.nowMs ?? Date.now()
  const ttl = Math.max(1_000, Math.trunc(opts?.ttlMs ?? VISION_NEGATIVE_CACHE_TTL_MS))
  capabilityCache.delete(key)
  visionRejectCache.set(key, {
    expiresAtMs: now + ttl,
    reason: opts?.reason ?? 'runtime-image-rejected',
  })
}

/** Check whether `(provider, model)` is currently in the runtime image-rejection negative cache. */
export function isVisionModelRejected(provider: string, model: string, nowMs = Date.now()): boolean {
  const key = modelCacheKey(provider, model)
  const entry = visionRejectCache.get(key)
  if (!entry) return false
  if (entry.expiresAtMs > nowMs) return true
  visionRejectCache.delete(key)
  return false
}

function readConfiguredProviderIds(llm: DshLlmServiceLike | undefined, log?: LoggerLike): string[] {
  if (typeof llm?.listProviders !== 'function') return []
  try {
    const raw = llm.listProviders()
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of raw) {
      const id = item.id.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      out.push(id)
    }
    return out
  } catch (err) {
    log?.warn?.(`[avenlo-qq] listProviders lookup skipped: ${err instanceof Error ? err.message : String(err)}`)
    return []
  }
}

/**
 * Select the synchronous initial model preference from `agentDefaultModel`, never pairing a
 * non-default provider with `defaultModel` or an unowned model with `defaultProvider`.
 * @param selection - Optional selection from `agentDefaultModel.currentSelection()`.
 * @param llm - Optional host LLM service exposing `listProviders`.
 * @param defaultProvider - Built-in fallback provider id.
 * @param defaultModel - Built-in fallback model id.
 * @param log - Optional scoped logger.
 * @returns Initial `{ provider, model }` tuple (empty component signals async discovery).
 */
export function selectConfiguredModelPreference(
  selection: { readonly provider?: string | undefined; readonly model?: string | undefined } | undefined,
  llm: DshLlmServiceLike | undefined,
  defaultProvider: string,
  defaultModel: string,
  log?: LoggerLike,
): { readonly provider: string; readonly model: string } {
  const selProvider = selection?.provider?.trim() ?? ''
  const selModel = selection?.model?.trim() ?? ''
  if (selProvider && selModel) return { provider: selProvider, model: selModel }
  if (selProvider && !selModel) {
    const hasListProviders = typeof llm?.listProviders === 'function'
    const configuredProviders = readConfiguredProviderIds(llm, log)
    if (selProvider === defaultProvider && (!hasListProviders || configuredProviders.includes(defaultProvider))) {
      return { provider: defaultProvider, model: defaultModel }
    }
    return { provider: selProvider, model: '' }
  }
  if (!selProvider && selModel) {
    return { provider: '', model: selModel }
  }
  const configuredProviders = readConfiguredProviderIds(llm, log)
  if (configuredProviders.length > 0 && !configuredProviders.includes(defaultProvider)) {
    return { provider: configuredProviders[0] ?? '', model: '' }
  }
  return { provider: defaultProvider, model: defaultModel }
}

async function listProviderModelIds(
  llm: DshLlmServiceLike | undefined,
  provider: string,
  log?: LoggerLike,
): Promise<string[]> {
  if (typeof llm?.listModels !== 'function') return []
  try {
    const models = await llm.listModels(provider)
    return models.map(m => m.id.trim()).filter(id => id.length > 0)
  } catch (err) {
    log?.warn?.(`[avenlo-qq] listModels(${provider}) lookup skipped: ${err instanceof Error ? err.message : String(err)}`)
    return []
  }
}

/**
 * Resolve partial or empty `{ provider, model }` preferences against configured host providers
 * without ever fabricating invalid cross-provider `(provider, model)` tuples.
 * Returns an empty `model` (or `provider`) when no configured provider yields a valid model so
 * callers can skip cleanly instead of calling `ctx.llm` with a mismatched tuple.
 * @param rawSelection - Initial `{ provider, model }` tuple.
 * @param llm - Optional host LLM service.
 * @param defaultProvider - Built-in fallback provider id.
 * @param defaultModel - Built-in fallback model id.
 * @param log - Optional scoped logger.
 * @returns Concrete `{ provider, model }` selection or an empty-model sentinel when unavailable.
 */
export async function resolveModelSelectionAsync(
  rawSelection: { readonly provider: string; readonly model: string },
  llm: DshLlmServiceLike | undefined,
  defaultProvider: string,
  defaultModel: string,
  log?: LoggerLike,
): Promise<{ readonly provider: string; readonly model: string }> {
  const provider = rawSelection.provider.trim()
  const model = rawSelection.model.trim()
  if (provider && model) return { provider, model }

  const hasListProviders = typeof llm?.listProviders === 'function'
  const configuredProviders = readConfiguredProviderIds(llm, log)
  const canUseDefaultProvider = !hasListProviders || configuredProviders.includes(defaultProvider)

  if (provider && !model) {
    const ownIds = await listProviderModelIds(llm, provider, log)
    if (ownIds[0]) return { provider, model: ownIds[0] }
    for (const altProvider of configuredProviders) {
      if (altProvider === provider) continue
      const altIds = await listProviderModelIds(llm, altProvider, log)
      if (altIds[0]) return { provider: altProvider, model: altIds[0] }
    }
    if (provider === defaultProvider && canUseDefaultProvider) {
      return { provider: defaultProvider, model: defaultModel }
    }
    return { provider, model: '' }
  }

  if (!provider && model) {
    for (const candidateProvider of configuredProviders) {
      const ids = await listProviderModelIds(llm, candidateProvider, log)
      if (ids.includes(model)) return { provider: candidateProvider, model }
    }
    if (!hasListProviders) return { provider: defaultProvider, model }
    return { provider: '', model: '' }
  }

  if (configuredProviders.length > 0) {
    for (const candidateProvider of configuredProviders) {
      const ids = await listProviderModelIds(llm, candidateProvider, log)
      if (ids[0]) return { provider: candidateProvider, model: ids[0] }
    }
    if (configuredProviders.includes(defaultProvider)) {
      return { provider: defaultProvider, model: defaultModel }
    }
    return { provider: configuredProviders[0] ?? '', model: '' }
  }
  return { provider: defaultProvider, model: defaultModel }
}

/**
 * Extract normalized supported reasoning effort ids from either flat `supportedReasoningEfforts`
 * or nested `reasoning.efforts` model metadata.
 * @param info - Model info record returned by `resolveModelInfo`, `listModels`, or `prepareCall`.
 * @returns Non-empty list of supported effort ids or `undefined`.
 */
export function extractSupportedReasoningEfforts(info: {
  readonly supportedReasoningEfforts?: readonly string[] | undefined
  readonly reasoning?: { readonly efforts?: ReadonlyArray<string | { readonly id: string }> | undefined } | undefined
} | null | undefined): readonly string[] | undefined {
  const direct = info?.supportedReasoningEfforts?.filter((id): id is string => typeof id === 'string' && id.length > 0)
  if (direct && direct.length > 0) return direct
  const nested = info?.reasoning?.efforts
    ?.map(e => (typeof e === 'string' ? e : e.id))
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
  return nested && nested.length > 0 ? nested : undefined
}

async function probeModelCapability(
  ctx: { readonly llm: DshLlmServiceLike; readonly nowMs?: (() => number) | undefined; readonly log?: LoggerLike | undefined },
  provider: string,
  model: string,
  ttlMs: number,
  inlineInfo?: {
    readonly inputModalities?: readonly string[] | undefined
    readonly supportedReasoningEfforts?: readonly string[] | undefined
    readonly reasoning?: { readonly efforts?: ReadonlyArray<string | { readonly id: string }> | undefined } | undefined
  },
): Promise<{ readonly entry: CapabilityCacheEntry; readonly cached: boolean }> {
  const now = ctx.nowMs?.() ?? Date.now()
  const key = modelCacheKey(provider, model)
  const rejected = visionRejectCache.get(key)
  if (rejected) {
    if (rejected.expiresAtMs > now) {
      return {
        entry: { supportsImage: false, expiresAtMs: rejected.expiresAtMs, reason: rejected.reason },
        cached: true,
      }
    }
    visionRejectCache.delete(key)
  }
  const existing = capabilityCache.get(key)
  if (existing && existing.expiresAtMs > now) {
    return { entry: existing, cached: true }
  }

  let entry: CapabilityCacheEntry
  try {
    const resolved = await ctx.llm.resolveModelInfo?.(provider, model)
    const inputModalities = resolved?.inputModalities ?? inlineInfo?.inputModalities
    const supportedReasoningEfforts = resolved?.supportedReasoningEfforts ?? inlineInfo?.supportedReasoningEfforts
    const reasoning = resolved?.reasoning ?? inlineInfo?.reasoning
    const supportsImage = Boolean(inputModalities?.includes('image'))
    const efforts = extractSupportedReasoningEfforts({ supportedReasoningEfforts, reasoning })
    entry = {
      supportsImage,
      ...(efforts !== undefined ? { efforts } : {}),
      expiresAtMs: now + ttlMs,
      reason: supportsImage ? 'preferred-supports-image' : 'preferred-text-only',
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    entry = {
      supportsImage: false,
      expiresAtMs: now + Math.min(ttlMs, 60_000),
      reason: `resolve-error-fallback:${sliceUtf16Safe(msg, 64)}`,
    }
  }
  capabilityCache.set(key, entry)
  return { entry, cached: false }
}

function scoreVisionModelId(modelId: string): number {
  let score = 0
  if (VISION_MODEL_HINT_RE.test(modelId)) score += 4
  if (REASONING_MODEL_HINT_RE.test(modelId)) score -= 3
  return score
}

/**
 * Inspect `ctx.llm.resolveModelInfo` (with 10-minute caching) and dynamically discover a configured
 * image-capable fallback model (same provider first, then other configured providers) before ever
 * falling back to `deepseek-flash`. Degrades cleanly (`supportsImage: false`) when no configured
 * model supports images.
 * @param ctx - Host LLM service, optional clock override, and optional logger.
 * @param preferred - Caller's active chat provider/model preference.
 * @param ttlMs - Capability cache lifetime in milliseconds.
 * @returns Vision route telemetry including `supportsImage`.
 */
export async function resolveVisionRoute(
  ctx: { readonly llm: DshLlmServiceLike; readonly nowMs?: (() => number) | undefined; readonly log?: LoggerLike | undefined },
  preferred: VisionRoutePreference,
  ttlMs = VISION_CAPABILITY_TTL_MS,
  opts?: {
    readonly excludeModels?: readonly VisionModelExclusion[] | undefined
    readonly excludeProviders?: readonly string[] | undefined
  },
): Promise<VisionRoute> {
  const now = ctx.nowMs?.() ?? Date.now()
  const excluded = normalizeExcludedModels(opts?.excludeModels)
  const excludedProviders = new Set((opts?.excludeProviders ?? []).map(p => p.trim()).filter(Boolean))
  const isBlocked = (provider: string, model: string): boolean => (
    excludedProviders.has(provider.trim())
    || excluded.has(modelCacheKey(provider, model))
    || isVisionModelRejected(provider, model, now)
  )

  const pref = isBlocked(preferred.provider, preferred.model)
    ? {
      entry: { supportsImage: false, expiresAtMs: now, reason: excluded.has(modelCacheKey(preferred.provider, preferred.model)) ? 'preferred-excluded' : 'runtime-image-rejected' },
      cached: !excluded.has(modelCacheKey(preferred.provider, preferred.model)),
    }
    : await probeModelCapability(ctx, preferred.provider, preferred.model, ttlMs)
  if (pref.entry.supportsImage) {
    return { ...preferred, fellBackFromTextOnly: false, supportsImage: true, cached: pref.cached, reason: pref.entry.reason }
  }

  if (typeof ctx.llm.listProviders !== 'function') {
    if (!isBlocked(DEFAULT_VISION_FALLBACK.provider, DEFAULT_VISION_FALLBACK.model)) {
      return { ...DEFAULT_VISION_FALLBACK, fellBackFromTextOnly: true, supportsImage: true, cached: pref.cached, reason: pref.entry.reason }
    }
    return { ...preferred, fellBackFromTextOnly: true, supportsImage: false, cached: pref.cached, reason: 'no-vision-model-available' }
  }

  const configuredProviders = readConfiguredProviderIds(ctx.llm, ctx.log)
  let totalProbes = 0

  const probeProviderModels = async (providerId: string, reasonTag: string): Promise<VisionRoute | null> => {
    if (typeof ctx.llm.listModels !== 'function' || totalProbes >= MAX_TOTAL_VISION_PROBES) return null
    let rawModels: ReadonlyArray<{
      readonly id: string
      readonly inputModalities?: readonly string[] | undefined
      readonly supportedReasoningEfforts?: readonly string[] | undefined
      readonly reasoning?: { readonly efforts?: ReadonlyArray<string | { readonly id: string }> | undefined } | undefined
    }> = []
    try {
      rawModels = await ctx.llm.listModels(providerId)
    } catch (err) {
      ctx.log?.warn?.(
        `[avenlo-qq] vision listModels(${providerId}) skipped: ${err instanceof Error ? err.message : String(err)}`,
      )
      return null
    }
    const seen = new Set<string>()
    const ranked: Array<{
      readonly model: (typeof rawModels)[number]
      readonly id: string
      readonly score: number
      readonly idx: number
    }> = []
    for (let idx = 0; idx < rawModels.length; idx += 1) {
      const m = rawModels[idx]
      const id = typeof m?.id === 'string' ? m.id.trim() : ''
      if (!m || !id || seen.has(id)) continue
      if (providerId === preferred.provider && id === preferred.model) continue
      if (isBlocked(providerId, id)) continue
      seen.add(id)
      ranked.push({ model: m, id, score: scoreVisionModelId(id), idx })
    }
    ranked.sort((a, b) => b.score - a.score || a.idx - b.idx)

    let providerProbes = 0
    for (const candidate of ranked) {
      if (providerProbes >= MAX_PROBES_PER_PROVIDER || totalProbes >= MAX_TOTAL_VISION_PROBES) break
      providerProbes += 1
      totalProbes += 1
      const probed = await probeModelCapability(ctx, providerId, candidate.id, ttlMs, candidate.model)
      if (probed.entry.supportsImage) {
        const effort = probed.entry.efforts?.includes('off') ? 'off' : undefined
        return {
          provider: providerId,
          model: candidate.id,
          ...(effort !== undefined ? { reasoningEffort: effort } : {}),
          fellBackFromTextOnly: true,
          supportsImage: true,
          cached: pref.cached,
          reason: reasonTag,
        }
      }
    }
    return null
  }

  if (preferred.provider && configuredProviders.includes(preferred.provider) && !excludedProviders.has(preferred.provider)) {
    const sameProviderHit = await probeProviderModels(preferred.provider, 'same-provider-vision-fallback')
    if (sameProviderHit) return sameProviderHit
  }

  for (const providerId of configuredProviders) {
    if (providerId === preferred.provider || excludedProviders.has(providerId)) continue
    const crossProviderHit = await probeProviderModels(providerId, 'cross-provider-vision-fallback')
    if (crossProviderHit) return crossProviderHit
  }

  if (configuredProviders.includes(DEFAULT_VISION_FALLBACK.provider)) {
    const alreadyCheckedPreferred = preferred.provider === DEFAULT_VISION_FALLBACK.provider
      && preferred.model === DEFAULT_VISION_FALLBACK.model
    if (!alreadyCheckedPreferred && !isBlocked(DEFAULT_VISION_FALLBACK.provider, DEFAULT_VISION_FALLBACK.model)) {
      if (typeof ctx.llm.resolveModelInfo === 'function') {
        const defaultProbe = await probeModelCapability(
          ctx,
          DEFAULT_VISION_FALLBACK.provider,
          DEFAULT_VISION_FALLBACK.model,
          ttlMs,
        )
        if (defaultProbe.entry.supportsImage) {
          return {
            ...DEFAULT_VISION_FALLBACK,
            fellBackFromTextOnly: true,
            supportsImage: true,
            cached: pref.cached,
            reason: pref.entry.reason,
          }
        }
      } else {
        return {
          ...DEFAULT_VISION_FALLBACK,
          fellBackFromTextOnly: true,
          supportsImage: true,
          cached: pref.cached,
          reason: pref.entry.reason,
        }
      }
    }
  }

  return {
    ...preferred,
    fellBackFromTextOnly: true,
    supportsImage: false,
    cached: pref.cached,
    reason: 'no-vision-model-available',
  }
}

/**
 * Select a supported reasoning effort level, preferring `'off'` or `'low'` when `preferred` is unsupported.
 * @param supported - Model's advertised reasoning efforts, if known.
 * @param preferred - Requested reasoning effort.
 * @returns Compatible reasoning effort or `undefined`.
 */
export function pickReasoningEffort(supported?: readonly string[], preferred?: string): string | undefined {
  if (!preferred || !supported?.length || supported.includes(preferred)) return preferred
  return supported.includes('off') ? 'off' : supported.includes('low') ? 'low' : supported[0]
}

/**
 * Build a `prepareCall` `configure` callback applying `requestedEffort` only when advertised by `modelInfo`.
 * When `fallbackOff` is true and `requestedEffort === 'off'`, falls back to `'none' | 'minimal' | 'low'` if supported.
 */
export function buildReasoningEffortConfigure(
  requestedEffort: string | undefined,
  options?: { readonly fallbackOff?: boolean | undefined },
): (
  controls: Record<string, unknown>,
  modelInfo?: {
    readonly supportedReasoningEfforts?: readonly string[] | undefined
    readonly reasoning?: { readonly efforts?: ReadonlyArray<string | { readonly id: string }> | undefined } | undefined
  },
) => Record<string, unknown> {
  return (controls, modelInfo) => {
    if (requestedEffort === undefined) return controls
    const efforts = extractSupportedReasoningEfforts(modelInfo)
    if (!efforts || efforts.length === 0) return controls
    if (efforts.includes(requestedEffort)) {
      return { ...controls, reasoningEffort: requestedEffort }
    }
    if (options?.fallbackOff && requestedEffort === 'off') {
      for (const fallback of ['none', 'minimal', 'low']) {
        if (efforts.includes(fallback)) return { ...controls, reasoningEffort: fallback }
      }
    }
    return controls
  }
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise
  return new Promise<T>((resolve, reject) => {
    const abortError = (): Error => (signal.reason instanceof Error ? signal.reason : new Error('aborted'))
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(abortError())
    }
    if (signal.aborted) {
      settled = true
      reject(abortError())
    } else {
      signal.addEventListener('abort', onAbort, { once: true })
    }
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        if (!settled) {
          settled = true
          resolve(value)
        }
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        if (!settled) {
          settled = true
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      },
    )
  })
}

function appendBoundedText(
  current: string,
  addition: string,
  maxChars: number,
): { readonly next: string; readonly hitCap: boolean } {
  if (maxChars <= 0) return { next: '', hitCap: true }
  const remaining = maxChars - current.length
  if (remaining <= 0) return { next: current, hitCap: true }
  if (addition.length <= remaining) {
    return { next: current + addition, hitCap: current.length + addition.length >= maxChars }
  }
  const piece = addition.slice(0, remaining + 1)
  return { next: sliceUtf16Safe(current + piece, maxChars), hitCap: true }
}

/** Consume an LLM stream iterable into aggregated text, optional finish reason, and reasoning token usage. */
export async function consumeLlmTextStream(
  stream: AsyncIterable<DshLlmStreamChunk>,
  opts?: {
    readonly signal?: AbortSignal | undefined
    readonly trim?: boolean | undefined
    readonly maxChars?: number | undefined
  },
): Promise<{
  readonly text: string
  readonly finishReason?: string | undefined
  readonly reasoningTokens: number
  readonly usage?: DshLlmStreamChunk['usage'] | undefined
}> {
  const rawMaxChars = opts?.maxChars ?? DEFAULT_MAX_LLM_STREAM_CHARS
  const maxChars = Number.isFinite(rawMaxChars) ? Math.max(0, Math.trunc(rawMaxChars)) : DEFAULT_MAX_LLM_STREAM_CHARS
  let deltaText = ''
  let blockEndText = ''
  let finishReason: string | undefined
  let reasoningTokens = 0
  let lastUsage: DshLlmStreamChunk['usage'] | undefined
  opts?.signal?.throwIfAborted()
  const iterator = stream[Symbol.asyncIterator]()
  let completed = false
  try {
    while (true) {
      opts?.signal?.throwIfAborted()
      const step = await raceAbort(iterator.next(), opts?.signal)
      if (step.done) {
        completed = true
        break
      }
      opts?.signal?.throwIfAborted()
      const chunk = step.value
      if ((chunk.type === 'text-delta' || chunk.type === 'text') && chunk.text) {
        const bounded = appendBoundedText(deltaText, chunk.text, maxChars)
        deltaText = bounded.next
        if (bounded.hitCap) break
      } else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && chunk.block.text) {
        const bounded = appendBoundedText(blockEndText, chunk.block.text, maxChars)
        blockEndText = bounded.next
        if (deltaText.length === 0 && bounded.hitCap) break
      } else if (chunk.type === 'usage' && chunk.usage !== undefined) {
        lastUsage = chunk.usage
        if (typeof chunk.usage.reasoningTokens === 'number') reasoningTokens = chunk.usage.reasoningTokens
      } else if (chunk.type === 'finish' && chunk.reason) {
        finishReason = chunk.reason.kind
        if (chunk.reason.failure) {
          const failMsg = `${chunk.reason.failure.code ?? ''} ${chunk.reason.failure.message ?? 'stream failed'}`.trim()
          throw new Error(failMsg)
        }
      }
    }
  } finally {
    if (!completed && typeof iterator.return === 'function') {
      void Promise.resolve().then(() => iterator.return?.()).catch((closeErr: unknown) => {
        if (!opts?.signal?.aborted) {
          console.warn(
            '[avenlo-qq] vision stream iterator close failed:',
            closeErr instanceof Error ? closeErr.message : String(closeErr),
          )
        }
      })
    }
  }
  const text = opts?.trim
    ? (deltaText.trim().length > 0 ? deltaText : blockEndText).trim()
    : (deltaText || blockEndText)
  return {
    text,
    ...(finishReason !== undefined ? { finishReason } : {}),
    reasoningTokens,
    ...(lastUsage !== undefined ? { usage: lastUsage } : {}),
  }
}

type VisionLlmResult = {
  readonly text: string
  readonly finishReason?: string | undefined
  readonly reasoningTokens?: number | undefined
  readonly usage?: DshLlmStreamChunk['usage'] | undefined
}

/** Safely emit `avenlo/token-usage-recorded` (`source: 'qq'`) when an LLM call produced real usage or non-empty output. */
export function emitQqTokenUsage(params: {
  readonly llm: DshLlmServiceLike
  readonly provider: string
  readonly model: string
  readonly usage?: DshLlmStreamChunk['usage'] | undefined
  readonly responseText?: string | undefined
  readonly promptChars?: number | undefined
  readonly onTokenUsage?: ((provider: string, model: string, usage: NonNullable<DshLlmStreamChunk['usage']>) => void) | undefined
  readonly nowMs?: (() => number) | undefined
  readonly log?: LoggerLike | undefined
}): void {
  const provider = params.provider.trim()
  const model = params.model.trim()
  if (!provider || !model) return
  const u = params.usage
  const posInt = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0)
  const realParts = u
    ? posInt(u.inputTokens) + posInt(u.cacheReadTokens) + posInt(u.cacheWriteTokens)
      + posInt(u.outputTokens) + posInt(u.reasoningTokens)
    : 0
  const realSum = u ? Math.max(posInt(u.totalTokens), realParts) : 0
  const hasReal = u !== undefined && realSum > 0
  const cleanText = params.responseText?.trim() ?? ''
  if (!hasReal && cleanText.length === 0) return
  const occurredAtMs = params.nowMs?.() ?? Date.now()
  const payload = hasReal
    ? { source: 'qq' as const, provider, model, ...u, callCount: 1, estimated: false, occurredAtMs }
    : (() => {
      const inputTokens = Math.max(1, Math.ceil((params.promptChars ?? 0) * 0.75))
      const outputTokens = Math.max(1, Math.ceil(Array.from(cleanText).length * 0.75))
      return { source: 'qq' as const, provider, model, inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, callCount: 1, estimated: true, occurredAtMs }
    })()
  try {
    if (hasReal && params.onTokenUsage) { params.onTokenUsage(provider, model, u); return }
    const llmWithCtx = params.llm as DshLlmServiceLike & {
      readonly ctx?: { emit?(event: string, payload: unknown): unknown }
    }
    if (typeof llmWithCtx.ctx?.emit === 'function') {
      llmWithCtx.ctx.emit('avenlo/token-usage-recorded', payload)
    }
  } catch (err: unknown) {
    params.log?.warn?.(`[avenlo-qq] token usage emit skipped: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function executeLlmVision(
  llm: DshLlmServiceLike,
  req: {
    provider: string
    model: string
    content: readonly unknown[]
    maxTokens: number
    reasoningEffort?: string | undefined
    systemPrompt?: string | undefined
    signal?: AbortSignal | undefined
  },
): Promise<VisionLlmResult> {
  const signal = req.signal ?? AbortSignal.timeout(VISION_STREAM_TIMEOUT_MS)
  signal.throwIfAborted()
  if (llm.generate) {
    let pending: Promise<VisionLlmResult>
    try { pending = Promise.resolve(llm.generate({ ...req, signal })) }
    catch (error) { return Promise.reject(error instanceof Error ? error : new Error(String(error))) }
    return raceAbort(pending, signal)
  }
  const baseStreamReq = {
    provider: req.provider,
    model: req.model,
    system: req.systemPrompt ?? '',
    messages: [{ role: 'user' as const, content: req.content }],
    maxTokens: req.maxTokens,
    signal,
  }
  let chunks: AsyncIterable<DshLlmStreamChunk>
  if (llm.prepareCall) {
    const prepared = await llm.prepareCall(
      { provider: req.provider, model: req.model, maxTokens: req.maxTokens },
      signal,
      buildReasoningEffortConfigure(req.reasoningEffort),
    )
    chunks = prepared.stream({ ...baseStreamReq, ...prepared.config })
  } else if (llm.stream) {
    chunks = llm.stream({ ...baseStreamReq, ...(req.reasoningEffort !== undefined ? { reasoningEffort: req.reasoningEffort } : {}) })
  } else {
    throw new Error('ctx.llm missing generate/stream')
  }
  return consumeLlmTextStream(chunks, { signal, maxChars: DEFAULT_MAX_LLM_STREAM_CHARS })
}

/**
 * Admit multimodal content and query a vision-capable model with reasoning-effort retry and empty-output token widening.
 * @param ctx - Host LLM and attachment admission services.
 * @param opts - Preferred route, multimodal content blocks, and output limits.
 * @returns Vision answer text and routing telemetry.
 */
export async function askVisionModel(
  ctx: {
    readonly llm: DshLlmServiceLike
    readonly attachments: DshAttachmentsServiceLike
    readonly nowMs?: (() => number) | undefined
    readonly onTokenUsage?: ((provider: string, model: string, usage: NonNullable<DshLlmStreamChunk['usage']>) => void) | undefined
    readonly log?: LoggerLike | undefined
  },
  opts: {
    preferred: VisionRoutePreference
    content: readonly unknown[]
    maxTokens?: number | undefined
    systemPrompt?: string | undefined
    maxOutputChars?: number | undefined
    excludeModels?: readonly VisionModelExclusion[] | undefined
    signal?: AbortSignal | undefined
  },
): Promise<VisionModelAnswer> {
  const route = await resolveVisionRoute(ctx, opts.preferred, VISION_CAPABILITY_TTL_MS, { excludeModels: opts.excludeModels })
  if (!route.supportsImage) {
    return { route, text: '', attempts: 0, retriedWithoutReasoning: false, widenedMaxTokens: false, finalMaxTokens: 0 }
  }
  const content = await ctx.attachments.admitPromptContent(opts.content)
  const cachedEfforts = capabilityCache.get(`${route.provider}::${route.model}`)?.efforts
  let effort = pickReasoningEffort(cachedEfforts, route.reasoningEffort)
  let maxTokens = Math.max(128, Math.floor(opts.maxTokens ?? 512))
  let attempts = 0
  let retriedWithoutReasoning = false
  let widenedMaxTokens = false
  const promptChars = (opts.systemPrompt?.length ?? 0) + 256
  const recordUsage = (activeRoute: VisionRoute, result: VisionLlmResult): void => {
    emitQqTokenUsage({
      llm: ctx.llm, provider: activeRoute.provider, model: activeRoute.model, usage: result.usage,
      responseText: result.text, promptChars, onTokenUsage: ctx.onTokenUsage, nowMs: ctx.nowMs, log: ctx.log,
    })
  }
  const toAnswer = (targetRoute: VisionRoute, rawText: string): VisionModelAnswer => ({
    route: targetRoute,
    text: opts.maxOutputChars ? sliceUtf16Safe(rawText, opts.maxOutputChars) : rawText,
    attempts, retriedWithoutReasoning, widenedMaxTokens, finalMaxTokens: maxTokens,
  })
  const call = (target: VisionRoute, reasoningEffort: string | undefined, tokens: number) => {
    attempts += 1
    return executeLlmVision(ctx.llm, {
      provider: target.provider,
      model: target.model,
      content,
      maxTokens: tokens,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(opts.systemPrompt !== undefined ? { systemPrompt: opts.systemPrompt } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    })
  }

  let activeRoute = route
  let res: VisionLlmResult
  try {
    res = await call(route, effort, maxTokens)
  } catch (err) {
    const errText = err instanceof Error ? err.message : String(err)
    const causeText = err instanceof Error && err.cause instanceof Error ? ` ${err.cause.message}` : ''
    const combinedErr = `${errText}${causeText}`
    if (effort !== undefined && isUnsupportedReasoningEffortError(errText)) {
      effort = undefined
      retriedWithoutReasoning = true
      res = await call(route, undefined, maxTokens)
    } else if (!opts.signal?.aborted && VISION_RETRYABLE_ERR_RE.test(combinedErr)) {
      const nextExcluded: VisionModelExclusion[] = [...(opts.excludeModels ?? []), { provider: route.provider, model: route.model }]
      const fallbackRoute = await resolveVisionRoute(ctx, opts.preferred, VISION_CAPABILITY_TTL_MS, {
        excludeModels: nextExcluded,
        ...(VISION_PROVIDER_LEVEL_ERR_RE.test(combinedErr) ? { excludeProviders: [route.provider] } : {}),
      })
      if (!fallbackRoute.supportsImage || (fallbackRoute.provider === route.provider && fallbackRoute.model === route.model)) throw err
      ctx.log?.warn?.(
        `[avenlo-qq] vision model ${route.provider}/${route.model} failed (${sliceUtf16Safe(combinedErr, 120)}); retrying once on ${fallbackRoute.provider}/${fallbackRoute.model}`,
      )
      const fbEffort = pickReasoningEffort(capabilityCache.get(`${fallbackRoute.provider}::${fallbackRoute.model}`)?.efforts, fallbackRoute.reasoningEffort)
      activeRoute = fallbackRoute
      res = await call(fallbackRoute, fbEffort, maxTokens)
      recordUsage(activeRoute, res)
      return toAnswer(activeRoute, res.text)
    } else {
      throw err
    }
  }

  const shouldWiden = !res.text.trim()
    && maxTokens < MAX_WIDENED_TOKENS
    && ((res.reasoningTokens ?? 0) > 0 || res.finishReason === 'max-tokens' || res.finishReason === 'length' || effort !== 'off')
  if (shouldWiden) {
    if (res.usage !== undefined) recordUsage(activeRoute, res)
    maxTokens = Math.min(MAX_WIDENED_TOKENS, maxTokens * 3)
    widenedMaxTokens = true
    res = await call(activeRoute, effort, maxTokens)
  }
  recordUsage(activeRoute, res)
  return toAnswer(activeRoute, res.text)
}
