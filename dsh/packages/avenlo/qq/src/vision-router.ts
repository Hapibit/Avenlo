// Adapted from dsh-aurabot-qq/src/core/llm.js (MIT) with automatic DeepSeek-V4.1-Flash vision fallback.
import { sliceUtf16Safe, type DshAttachmentsServiceLike, type DshLlmServiceLike } from './types.ts'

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
const VISION_STREAM_TIMEOUT_MS = 30_000
const MAX_WIDENED_TOKENS = 4_000
const UNSUPPORTED_REASONING_RE = /UNSUPPORTED_REASONING_EFFORT|reasoning[_\s-]*effort/iu

const capabilityCache = new Map<string, {
  supportsImage: boolean
  efforts?: readonly string[] | undefined
  expiresAtMs: number
  reason: string
}>()

/** Clear cached vision capability entries across tests or provider switches. */
export function clearVisionRouteCache(): void {
  capabilityCache.clear()
}

/**
 * Inspect `ctx.llm.resolveModelInfo` (with 10-minute caching) and fall back to `deepseek-flash` when text-only.
 * @param ctx - Host LLM service and optional clock override.
 * @param preferred - Caller's active chat provider/model preference.
 * @param ttlMs - Capability cache lifetime in milliseconds.
 * @returns Vision-capable model route.
 */
export async function resolveVisionRoute(
  ctx: { readonly llm: DshLlmServiceLike; readonly nowMs?: (() => number) | undefined },
  preferred: VisionRoutePreference,
  ttlMs = VISION_CAPABILITY_TTL_MS,
): Promise<VisionRoute> {
  const now = ctx.nowMs?.() ?? Date.now()
  const key = `${preferred.provider}::${preferred.model}`
  let entry = capabilityCache.get(key)
  const cached = Boolean(entry && entry.expiresAtMs > now)

  if (!entry || !cached) {
    try {
      const info = await ctx.llm.resolveModelInfo?.(preferred.provider, preferred.model)
      const supportsImage = Boolean(info?.inputModalities?.includes('image'))
      const efforts = info?.supportedReasoningEfforts
        ?? info?.reasoning?.efforts?.map(e => (typeof e === 'string' ? e : e.id)).filter(Boolean)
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
  }

  return entry.supportsImage
    ? { ...preferred, fellBackFromTextOnly: false, supportsImage: true, cached, reason: entry.reason }
    : { ...DEFAULT_VISION_FALLBACK, fellBackFromTextOnly: true, supportsImage: true, cached, reason: entry.reason }
}

/**
 * Sample evenly spaced frame indices for 2x2 animated GIF/WebP grid composition (NeoHotaru/dsh-read-animation#7).
 * @param totalFrames - Total frame count decoded from the animated image.
 * @param count - Target grid frame count (defaults to 4).
 * @returns Deduplicated sorted frame indices.
 */
export function selectAnimationGridFrames(totalFrames: number, count = 4): number[] {
  const total = Math.floor(totalFrames)
  const target = Math.floor(count)
  if (total <= 0 || target <= 0) return []
  if (total === 1 || target === 1) return [0]
  const seen = new Set<number>()
  for (let i = 0; i < target; i += 1) seen.add(Math.floor((i * (total - 1)) / (target - 1)))
  return [...seen]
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
): Promise<{
  readonly text: string
  readonly finishReason?: string | undefined
  readonly reasoningTokens?: number | undefined
}> {
  if (llm.generate) return llm.generate(req)
  if (!llm.stream) throw new Error('ctx.llm missing generate/stream')
  let text = ''
  let finishReason: string | undefined
  for await (const chunk of llm.stream({
    provider: req.provider,
    model: req.model,
    system: req.systemPrompt ?? '',
    messages: [{ role: 'user', content: req.content }],
    maxOutputTokens: req.maxTokens,
    signal: req.signal ?? AbortSignal.timeout(VISION_STREAM_TIMEOUT_MS),
    ...(req.reasoningEffort !== undefined ? { reasoningEffort: req.reasoningEffort } : {}),
  })) {
    if ((chunk.type === 'text-delta' || chunk.type === 'text') && chunk.text) {
      text += chunk.text
    } else if (chunk.type === 'finish' && chunk.reason) {
      finishReason = chunk.reason.kind
      if (chunk.reason.failure) {
        const failMsg = `${chunk.reason.failure.code ?? ''} ${chunk.reason.failure.message ?? 'stream failed'}`.trim()
        throw new Error(failMsg)
      }
    }
  }
  return { text, ...(finishReason !== undefined ? { finishReason } : {}), reasoningTokens: 0 }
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
  },
  opts: {
    preferred: VisionRoutePreference
    content: readonly unknown[]
    maxTokens?: number | undefined
    systemPrompt?: string | undefined
    maxOutputChars?: number | undefined
    signal?: AbortSignal | undefined
  },
): Promise<VisionModelAnswer> {
  const route = await resolveVisionRoute(ctx, opts.preferred)
  const content = await ctx.attachments.admitPromptContent(opts.content)
  const cachedEfforts = capabilityCache.get(`${route.provider}::${route.model}`)?.efforts
  let effort = pickReasoningEffort(cachedEfforts, route.reasoningEffort)
  let maxTokens = Math.max(128, Math.floor(opts.maxTokens ?? 512))
  let attempts = 0
  let retriedWithoutReasoning = false
  let widenedMaxTokens = false

  const call = (reasoningEffort: string | undefined, tokens: number) => {
    attempts += 1
    return executeLlmVision(ctx.llm, {
      provider: route.provider,
      model: route.model,
      content,
      maxTokens: tokens,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(opts.systemPrompt !== undefined ? { systemPrompt: opts.systemPrompt } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    })
  }

  let res: {
    readonly text: string
    readonly finishReason?: string | undefined
    readonly reasoningTokens?: number | undefined
  }
  try {
    res = await call(effort, maxTokens)
  } catch (err) {
    const errText = err instanceof Error ? err.message : String(err)
    if (effort !== undefined && UNSUPPORTED_REASONING_RE.test(errText)) {
      effort = undefined
      retriedWithoutReasoning = true
      res = await call(undefined, maxTokens)
    } else {
      throw err
    }
  }

  const shouldWiden =
    !res.text.trim()
    && maxTokens < MAX_WIDENED_TOKENS
    && ((res.reasoningTokens ?? 0) > 0 || res.finishReason === 'length' || effort !== 'off')
  if (shouldWiden) {
    maxTokens = Math.min(MAX_WIDENED_TOKENS, maxTokens * 3)
    widenedMaxTokens = true
    res = await call(effort, maxTokens)
  }

  return {
    route,
    text: opts.maxOutputChars ? sliceUtf16Safe(res.text, opts.maxOutputChars) : res.text,
    attempts,
    retriedWithoutReasoning,
    widenedMaxTokens,
    finalMaxTokens: maxTokens,
  }
}
