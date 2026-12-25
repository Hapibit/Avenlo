/**
 * Cross-provider chat model fallback, honest failure formatting, and owner error-reply rate limiting
 * for QQ turns and proactive reachouts.
 *
 * @module packages/avenlo/qq/src/qq-llm-fallback.ts
 */

import { generateTurnReply, type QqLlmMessage } from './qq-history.ts'
import { sliceUtf16Safe, type DshLlmServiceLike, type LoggerLike } from './types.ts'
import { extractSupportedReasoningEfforts } from './vision-router.ts'

const FALLBACK_ELIGIBLE_ERROR_RE = new RegExp(
  [
    '\\b(?:401|402|403|404|408|429|500|502|503|504)\\b',
    '|\\b(?:econnrefused|econnreset|etimedout|enotfound|ehostunreach|epipe|eai_again|und_err_\\w+)\\b',
    '|\\b(?:fetch\\s+failed|network\\s+error|socket\\s+hang\\s+up|timed?\\s*out|timeout|aborted\\s+due\\s+to\\s+timeout)\\b',
    '|\\b(?:unauthorized|forbidden|authentication|invalid[\\s_-]*api[\\s_-]*key|api[\\s_-]*key|credential|missing[\\s_-]*key|access[\\s_-]*denied|insufficient[\\s_-]*quota|quota|rate[\\s_-]*limit|too\\s+many\\s+requests|overloaded|service[\\s_-]*unavailable|bad[\\s_-]*gateway|model[\\s_-]*not[\\s_-]*found)\\b',
    '|鉴权|认证失败|密钥无效|额度不足|配额|限流|网络|超时|连接失败',
  ].join(''),
  'iu',
)

const REASONING_ONLY_ID_RE = /(?:^|[-_/.])(?:r1|reasoner|thinking|o1|o3|o4|qwq)(?:$|[-_/.])/iu
const PREFERRED_CHAT_ID_RE = /(?:^|[-_/.])(?:flash|plus|omni|turbo|chat|mini|lite)(?:$|[-_/.])/iu
const MAX_FALLBACK_CANDIDATES = 8
const MAX_PROVIDER_MODELS = 12
const OWNER_FAILURE_NOTICE_COOLDOWN_MS = 60_000

/** Sanitized failure category derived from an LLM or transport error. */
export type LlmErrorKind =
  | 'auth'
  | 'quota'
  | 'rate_limit'
  | 'timeout'
  | 'invalid_url'
  | 'network'
  | 'model_unavailable'
  | 'server'
  | 'unknown'

const LLM_ERROR_CLASSIFIERS: ReadonlyArray<readonly [LlmErrorKind, RegExp]> = [
  ['auth', /\b(?:401|403|unauthorized|forbidden|authentication|invalid[\s_-]*api[\s_-]*key|api[\s_-]*key|credential|missing[\s_-]*key|access[\s_-]*denied)\b|鉴权|认证失败|密钥无效/iu],
  ['quota', /\b(?:402|insufficient[\s_-]*quota|quota|billing|balance|payment\s+required)\b|额度不足|余额不足|配额/iu],
  ['rate_limit', /\b(?:429|rate[\s_-]*limit|too\s+many\s+requests)\b|限流/iu],
  ['invalid_url', /\b(?:invalid\s+url|err_invalid_url|malformed\s+url|unsupported\s+protocol)\b/iu],
  ['timeout', /\b(?:408|504|etimedout|timed?\s*out|timeout|aborted\s+due\s+to\s+timeout)\b|超时/iu],
  ['model_unavailable', /\b(?:404|model[\s_-]*not[\s_-]*found|unknown\s+model|no\s+such\s+model|model\s+unavailable)\b/iu],
  ['network', /\b(?:econnrefused|econnreset|enotfound|ehostunreach|epipe|eai_again|und_err_\w+|fetch\s+failed|network\s+error|socket\s+hang\s+up|tls|ssl|cert(?:ificate)?)\b|网络|连接失败/iu],
  ['server', /\b(?:500|502|503|overloaded|service[\s_-]*unavailable|bad[\s_-]*gateway|internal\s+server\s+error)\b/iu],
]

const SANITIZED_LLM_ERROR_HINTS: Readonly<Record<LlmErrorKind, string>> = {
  auth: 'API Key 鉴权失败，请检查模型配置',
  quota: '模型账户额度不足，请检查余额或切换其他模型',
  rate_limit: '模型请求过于频繁（已限流），请稍后重试',
  timeout: '模型响应超时，请稍后重试',
  invalid_url: '模型接口地址配置有误，请检查 Base URL 设置',
  network: '网络或模型服务暂时不可用，请稍后重试',
  model_unavailable: '当前配置的模型不可用或不存在，请检查模型名称',
  server: '模型服务暂时异常，请稍后重试',
  unknown: '模型服务暂时出错，请稍后重试或检查模型配置',
}

/**
 * Format an LLM error (including nested `err.cause.message`) into a concise, surrogate-safe string.
 * Intended for server logs and internal diagnostic reasons — never echo raw output to QQ DMs.
 * @param err - Caught error value.
 * @param maxChars - Maximum UTF-16 code units returned (default `160`).
 * @returns Human-readable diagnostic summary.
 */
export function formatHonestLlmErrorDetail(err: unknown, maxChars = 160): string {
  const msg = err instanceof Error ? err.message.trim() || err.name : String(err).trim()
  const causeMsg = err instanceof Error && err.cause instanceof Error ? err.cause.message.trim() : ''
  const combined = causeMsg && !msg.includes(causeMsg) ? `${msg} (cause: ${causeMsg})` : msg
  return sliceUtf16Safe(combined || 'unknown error', maxChars)
}

/**
 * Classify an LLM or transport error into a sanitized {@link LlmErrorKind} safe for owner QQ notices.
 * @param err - Caught error value or raw error message.
 * @returns Normalized error category.
 */
export function classifyLlmErrorKind(err: unknown): LlmErrorKind {
  const detail = formatHonestLlmErrorDetail(err, 400)
  for (const [kind, pattern] of LLM_ERROR_CLASSIFIERS) {
    if (pattern.test(detail)) return kind
  }
  return 'unknown'
}

/**
 * Return a sanitized, actionable Chinese recovery hint for a classified {@link LlmErrorKind}.
 * @param kind - Classified error category.
 * @returns User-safe Chinese hint without URLs, stack traces, or raw transport text.
 */
export function getSanitizedLlmErrorHint(kind: LlmErrorKind): string {
  return SANITIZED_LLM_ERROR_HINTS[kind]
}

/**
 * Return `true` when an LLM error represents a transport, auth, credential, quota, or server failure
 * where retrying on another configured provider/model is safe.
 * @param err - Caught error from `generateTurnReply`.
 * @returns `true` if eligible for one cross-provider fallback retry.
 */
export function isFallbackEligibleLlmError(err: unknown): boolean {
  if (err instanceof Error && (err.name === 'ReferenceError' || err.name === 'SyntaxError')) {
    return false
  }
  const detail = formatHonestLlmErrorDetail(err, 400)
  return FALLBACK_ELIGIBLE_ERROR_RE.test(detail)
}

/**
 * Return `true` when a model advertises reasoning efforts without `'off'`/`'none'`,
 * or matches a known reasoning-only identifier with no `'off'`/`'none'` metadata.
 * @param info - Model descriptor returned by `listModels` or `resolveModelInfo`.
 * @returns `true` if the model should be skipped for fast QQ chat fallback.
 */
export function isReasoningOnlyModel(info: {
  readonly id: string
  readonly supportedReasoningEfforts?: readonly string[] | undefined
  readonly reasoning?: { readonly efforts?: ReadonlyArray<string | { readonly id: string }> | undefined } | undefined
}): boolean {
  const efforts = extractSupportedReasoningEfforts(info)
  if (efforts && efforts.length > 0) {
    return !efforts.includes('off') && !efforts.includes('none')
  }
  return REASONING_ONLY_ID_RE.test(info.id)
}

function scoreFallbackChatModel(modelId: string): number {
  const id = modelId.toLowerCase()
  let score = 0
  if (PREFERRED_CHAT_ID_RE.test(id)) score += 6
  if (id.includes('qwen-plus')) score += 4
  if (id.includes('qwen-flash') || id.includes('omni-flash')) score += 3
  if (id.includes('deepseek-flash') || id.includes('deepseek-chat')) score += 2
  if (/(?:^|[-_/.])(?:embed|embedding|rerank|tts|asr|whisper|wanx|flux|sd|cogview)(?:$|[-_/.])/iu.test(id)) {
    score -= 20
  }
  return score
}

/**
 * Discover alternative configured chat models from `llm.listProviders()` + `llm.listModels()`,
 * preferring other providers first and skipping reasoning-only models.
 * @param llm - Host LLM service.
 * @param primary - Failed primary `{ provider, model }`.
 * @param log - Optional scoped logger.
 * @returns Ordered fallback candidates (`<= 8`).
 */
export async function listFallbackChatModels(
  llm: DshLlmServiceLike,
  primary: { readonly provider: string; readonly model: string },
  log?: LoggerLike,
): Promise<Array<{ readonly provider: string; readonly model: string }>> {
  if (typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') return []
  const providerIds: string[] = []
  try {
    const seenProviders = new Set<string>()
    for (const entry of llm.listProviders()) {
      const id = entry.id.trim()
      if (!id || seenProviders.has(id)) continue
      seenProviders.add(id)
      providerIds.push(id)
    }
  } catch (err) {
    log?.warn?.(`[avenlo-qq] fallback listProviders skipped: ${formatHonestLlmErrorDetail(err, 120)}`)
    return []
  }

  // Prefer cross-provider alternatives first, then same-provider backup models.
  const orderedProviders = [
    ...providerIds.filter(id => id !== primary.provider),
    ...providerIds.filter(id => id === primary.provider),
  ]

  const candidates: Array<{ readonly provider: string; readonly model: string }> = []
  const seenKey = new Set<string>([`${primary.provider}::${primary.model}`])

  for (const providerId of orderedProviders) {
    if (candidates.length >= MAX_FALLBACK_CANDIDATES) break
    let rawModels: ReadonlyArray<{
      readonly id: string
      readonly supportedReasoningEfforts?: readonly string[] | undefined
      readonly reasoning?: { readonly efforts?: ReadonlyArray<string | { readonly id: string }> | undefined } | undefined
    }> = []
    try {
      rawModels = await llm.listModels(providerId)
    } catch (err) {
      log?.warn?.(`[avenlo-qq] fallback listModels(${providerId}) skipped: ${formatHonestLlmErrorDetail(err, 120)}`)
      continue
    }

    const scored: Array<{ readonly id: string; readonly score: number; readonly idx: number }> = []
    for (let idx = 0; idx < rawModels.length && idx < MAX_PROVIDER_MODELS; idx += 1) {
      const item = rawModels[idx]
      const modelId = typeof item?.id === 'string' ? item.id.trim() : ''
      if (!item || !modelId) continue
      const key = `${providerId}::${modelId}`
      if (seenKey.has(key)) continue
      if (isReasoningOnlyModel({ ...item, id: modelId })) continue
      const score = scoreFallbackChatModel(modelId)
      if (score < -10) continue
      seenKey.add(key)
      scored.push({ id: modelId, score, idx })
    }
    scored.sort((a, b) => b.score - a.score || a.idx - b.idx)

    for (const pick of scored) {
      candidates.push({ provider: providerId, model: pick.id })
      if (candidates.length >= MAX_FALLBACK_CANDIDATES) break
    }
  }

  return candidates
}

/** Result returned by `generateReplyWithFallback`. */
export interface FallbackReplyResult {
  readonly text: string
  readonly provider: string
  readonly model: string
  readonly usedFallback: boolean
}

/**
 * Execute `generateTurnReply` on `primary`; on transport/auth/credential errors, probe alternative
 * configured chat models and retry ONCE on the first working fallback provider/model.
 * @param opts - LLM service, primary selection, prompt payload, signal, and optional cancellation check.
 * @returns Generated reply text alongside the model that produced it.
 */
export async function generateReplyWithFallback(opts: {
  readonly llm: DshLlmServiceLike
  readonly primary: { readonly provider: string; readonly model: string }
  readonly system: string
  readonly buildMessages: (
    selection: { readonly provider: string; readonly model: string },
    context?: { readonly hasImages: boolean },
  ) => readonly QqLlmMessage[]
  readonly maxTokens: number
  readonly hasImages?: boolean | undefined
  readonly reasoningEffort?: string | undefined
  readonly signal: AbortSignal
  readonly isCancelled?: (() => boolean) | undefined
  readonly onUsage?: ((provider: string, model: string, usage: NonNullable<import('./types.ts').DshLlmStreamChunk['usage']>) => void) | undefined
  readonly log?: LoggerLike | undefined
}): Promise<FallbackReplyResult> {
  const { llm, primary, system, maxTokens, signal } = opts
  try {
    const text = await generateTurnReply(llm, {
      provider: primary.provider,
      model: primary.model,
      system,
      messages: opts.buildMessages(primary, { hasImages: Boolean(opts.hasImages) }),
      maxTokens,
      hasImages: opts.hasImages,
      reasoningEffort: opts.reasoningEffort,
      signal,
      onUsage: u => opts.onUsage?.(primary.provider, primary.model, u),
    })
    return { text, provider: primary.provider, model: primary.model, usedFallback: false }
  } catch (primaryErr) {
    if (opts.isCancelled?.() || signal.aborted || !isFallbackEligibleLlmError(primaryErr)) {
      throw primaryErr
    }
    const candidates = await listFallbackChatModels(llm, primary, opts.log)
    if (candidates.length === 0) throw primaryErr

    const candidate = candidates[0]
    if (!candidate) throw primaryErr
    opts.log?.warn?.(
      `[avenlo-qq] primary LLM ${primary.provider}/${primary.model} failed (${formatHonestLlmErrorDetail(primaryErr, 120)}); retrying once on ${candidate.provider}/${candidate.model}`,
    )
    try {
      const text = await generateTurnReply(llm, {
        provider: candidate.provider,
        model: candidate.model,
        system,
        messages: opts.buildMessages(candidate, { hasImages: false }),
        maxTokens,
        hasImages: false,
        reasoningEffort: opts.reasoningEffort,
        signal,
        onUsage: u => opts.onUsage?.(candidate.provider, candidate.model, u),
      })
      return { text, provider: candidate.provider, model: candidate.model, usedFallback: true }
    } catch (fallbackErr) {
      opts.log?.warn?.(
        `[avenlo-qq] fallback LLM ${candidate.provider}/${candidate.model} also failed: ${formatHonestLlmErrorDetail(fallbackErr, 160)}`,
      )
      throw primaryErr
    }
  }
}

/** Rate limiter capping honest `owner_main` LLM-failure replies (default once per 60s). */
export interface OwnerFailureReplyLimiter {
  shouldNotify(nowMs: number): boolean
  markNotified(nowMs: number): void
  reset(): void
}

/** Create a cooldown limiter preventing repeated LLM-failure spam in `owner_main`. */
export function createOwnerFailureReplyLimiter(
  cooldownMs = OWNER_FAILURE_NOTICE_COOLDOWN_MS,
): OwnerFailureReplyLimiter {
  let lastSentAtMs = -Infinity
  return {
    shouldNotify(nowMs: number): boolean {
      return nowMs - lastSentAtMs >= cooldownMs
    },
    markNotified(nowMs: number): void {
      lastSentAtMs = nowMs
    },
    reset(): void {
      lastSentAtMs = -Infinity
    },
  }
}

/**
 * Format a concise honest QQ error message exclusively for `owner_main` private messages
 * when all configured models fail during a reply turn.
 */
export function formatOwnerHonestFailureReply(err: unknown): string {
  const hint = getSanitizedLlmErrorHint(classifyLlmErrorKind(err))
  return `抱歉，刚刚回复时出了点问题：${hint}。`
}

/**
 * Send one rate-limited honest LLM-failure reply strictly for `owner_main` private DMs
 * (never groups or untrusted DMs) and record it in chat history.
 */
export async function dispatchOwnerFailureNotice(params: {
  readonly err: unknown
  readonly scopeKey: string
  readonly surface: 'qq_dm' | 'qq_group'
  readonly limiter: OwnerFailureReplyLimiter
  readonly canSend: boolean
  readonly sendText: (text: string) => Promise<boolean>
  readonly recordChat?: ((text: string, atMs: number) => void) | undefined
  readonly nowMs: () => number
  readonly log?: LoggerLike | undefined
}): Promise<{ readonly action: 'skipped'; readonly reason: string }> {
  const detail = formatHonestLlmErrorDetail(params.err, 80)
  if (
    params.scopeKey !== 'owner_main'
    || params.surface !== 'qq_dm'
    || !params.canSend
    || !params.limiter.shouldNotify(params.nowMs())
  ) {
    return { action: 'skipped', reason: `llm_failed:${detail}` }
  }
  const noticeText = formatOwnerHonestFailureReply(params.err)
  try {
    if (await params.sendText(noticeText)) {
      const atMs = params.nowMs()
      params.limiter.markNotified(atMs)
      params.recordChat?.(noticeText, atMs)
      return { action: 'skipped', reason: `llm_failed_notified:${detail}` }
    }
  } catch (sendErr) {
    params.log?.warn?.(`[avenlo-qq] owner honest error reply send failed: ${formatHonestLlmErrorDetail(sendErr, 120)}`)
  }
  return { action: 'skipped', reason: `llm_failed:${detail}` }
}

/**
 * Execute one QQ turn's LLM call with cross-provider fallback, one-time runtime image-modality
 * degradation, and rate-limited honest error replies exclusively on `owner_main` private DMs.
 */
export async function executeTurnLlmWithFallbacks(params: {
  readonly llm: DshLlmServiceLike
  readonly selection: { readonly provider: string; readonly model: string }
  readonly system: string
  readonly userPrompt: string
  readonly basePrompt: string
  readonly quoteNotes: readonly string[]
  readonly mediaNotes: readonly string[]
  readonly directImageParts: readonly unknown[]
  readonly hasVisionFallback: boolean
  readonly maxTokens: number
  readonly timeoutMs: number
  readonly scopeKey: string
  readonly surface: 'qq_dm' | 'qq_group'
  readonly limiter: OwnerFailureReplyLimiter
  readonly canSendOwnerError: boolean
  readonly sendOwnerError: (text: string) => Promise<boolean>
  readonly recordOwnerErrorChat?: ((text: string, atMs: number) => void) | undefined
  readonly buildMessages: (
    sel: { readonly provider: string; readonly model: string },
    prompt: string,
    imgParts: readonly unknown[],
  ) => readonly QqLlmMessage[]
  readonly summarizeFallbackNotes: () => Promise<readonly string[]>
  readonly formatNotesEnvelope: (notes: readonly string[]) => string
  readonly markVisionRejected: () => void
  readonly isImageRejection: (msg: string) => boolean
  readonly withTimeout: <T>(timeoutMs: number, fn: (signal: AbortSignal) => Promise<T>) => Promise<T>
  readonly isCancelled: () => boolean
  readonly cancelReason: () => string
  readonly nowMs: () => number
  readonly onUsage?: ((provider: string, model: string, usage: NonNullable<import('./types.ts').DshLlmStreamChunk['usage']>) => void) | undefined
  readonly log?: LoggerLike | undefined
}): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string }> {
  const notifyFail = (err: unknown) => dispatchOwnerFailureNotice({
    err,
    scopeKey: params.scopeKey,
    surface: params.surface,
    limiter: params.limiter,
    canSend: params.canSendOwnerError && !params.isCancelled(),
    sendText: params.sendOwnerError,
    recordChat: params.recordOwnerErrorChat,
    nowMs: params.nowMs,
    log: params.log,
  })
  const runOnce = (prompt: string, imgs: readonly unknown[]) => params.withTimeout(
    params.timeoutMs,
    signal => generateReplyWithFallback({
      llm: params.llm,
      primary: params.selection,
      system: params.system,
      buildMessages: (sel, ctx) => {
        const stripImages = ctx?.hasImages === false && imgs.length > 0
        if (!stripImages) return params.buildMessages(sel, prompt, imgs)
        const env = params.formatNotesEnvelope([
          ...params.quoteNotes,
          ...params.mediaNotes,
          '[图片暂不可用：备用模型不支持直接读图]',
        ])
        const degradedPrompt = env ? `${params.basePrompt}\n${env}`.trim() : params.basePrompt
        return params.buildMessages(sel, degradedPrompt, [])
      },
      maxTokens: params.maxTokens,
      hasImages: imgs.length > 0,
      signal,
      isCancelled: params.isCancelled,
      onUsage: params.onUsage,
      log: params.log,
    }),
  )
  try {
    return { ok: true, text: (await runOnce(params.userPrompt, params.directImageParts)).text }
  } catch (err) {
    if (params.isCancelled()) return { ok: false, reason: params.cancelReason() }
    const errMsg = err instanceof Error ? err.message : String(err)
    if (params.directImageParts.length > 0 && params.hasVisionFallback && params.isImageRejection(errMsg)) {
      params.markVisionRejected()
      const fallbackNotes = await params.summarizeFallbackNotes()
      if (params.isCancelled()) return { ok: false, reason: params.cancelReason() }
      const env = params.formatNotesEnvelope([...params.quoteNotes, ...params.mediaNotes, ...fallbackNotes])
      const fallbackPrompt = env ? `${params.basePrompt}\n${env}`.trim() : params.basePrompt
      try {
        return { ok: true, text: (await runOnce(fallbackPrompt, [])).text }
      } catch (fallbackErr) {
        if (params.isCancelled()) return { ok: false, reason: params.cancelReason() }
        params.log?.warn?.(`[avenlo-qq] turn LLM failed after vision fallback: ${formatHonestLlmErrorDetail(fallbackErr, 160)}`)
        if (params.scopeKey === 'owner_main' && params.surface === 'qq_dm') {
          return { ok: false, reason: (await notifyFail(fallbackErr)).reason }
        }
        throw fallbackErr
      }
    }
    params.log?.warn?.(`[avenlo-qq] turn LLM failed: ${formatHonestLlmErrorDetail(err, 160)}`)
    if (params.scopeKey === 'owner_main' && params.surface === 'qq_dm') {
      return { ok: false, reason: (await notifyFail(err)).reason }
    }
    throw err
  }
}
