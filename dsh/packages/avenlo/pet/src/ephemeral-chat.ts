/**
 * Pure ephemeral pet-chat helpers extracted from `remote.ts`:
 * temporal grounding, companion ambient/persona readers, failure sanitization,
 * fallback streaming generation, and optional memory cue projection.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  createAssistantMessage, type ConfigureCall, type LlmCallControls, type LlmResolvedModelInfo,
  type RequestMessage, type ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import { wrapAttentionGateService, type AmbientAttentionGate } from './ambient-replan-dispatcher.ts'
import {
  extractReasoningModelCapabilities, isMandatoryReasoningModel, readAttentionArbiterPort, readCompanionService,
  readDebugLogger, readDefaultModelSelectionService, readLlmModelInfoResolver, readMemoryContextService,
  readMemoryCueRecorder, readMemoryDigestService,
} from './service-contracts.ts'
import { errnoCode, isRecord, pickDefined, stripAsciiControls } from './shared.ts'
import {
  buildEphemeralChatSystemPrompt,
  buildEphemeralChatUserContext,
  formatTeachingStyleHint,
  formatTemporalGroundingLine,
  type EphemeralChatSystemPromptInput,
  type EphemeralChatUserContextInput,
} from './ephemeral-chat-prompts.ts'

export {
  buildEphemeralChatSystemPrompt,
  buildEphemeralChatUserContext,
  formatTeachingStyleHint,
  formatTemporalGroundingLine,
  stripAsciiControls,
  type EphemeralChatSystemPromptInput,
  type EphemeralChatUserContextInput,
}

/**
 * Safely read an optional named service from a Cordis context without throwing when absent.
 * @param ctx - Host Cordis context.
 * @param name - Registered service name to look up.
 * @returns Service instance if mounted, else `undefined`.
 */
export function readOptionalService(ctx: Context, name: string): unknown {
  return ctx.get(name)
}

/** Session memory privacy lens exposed by `avenloMemoryContext.getSessionLens(sessionId)`. */
export type PetSessionMemoryLens = 'full' | 'workspace' | 'incognito'

/**
 * Read the active session privacy lens from optional `avenloMemoryContext.getSessionLens(sessionId)`.
 * Defaults to `'full'` when the service/method is absent or `sessionId` is blank, and fails closed
 * to `'incognito'` whenever a mounted `getSessionLens` returns an unexpected value or throws.
 */
export function readPetSessionMemoryLens(
  ctx: Context | undefined,
  sessionId: string | null | undefined,
): PetSessionMemoryLens {
  if (ctx === undefined || typeof sessionId !== 'string') return 'full'
  const cleanSession = sessionId.trim()
  if (cleanSession.length === 0) return 'full'
  let service: ReturnType<typeof readMemoryContextService>
  try {
    service = readMemoryContextService(ctx)
  } catch (error: unknown) {
    debugPetOptionalError(ctx, 'memory-context-lookup', error)
    return 'full'
  }
  if (service === undefined) return 'full'
  try {
    if (typeof service.getSessionLens !== 'function') return 'full'
    const outcome = service.getSessionLens(cleanSession)
    return outcome === 'incognito' || outcome === 'workspace' || outcome === 'full' ? outcome : 'incognito'
  } catch (error: unknown) {
    debugPetOptionalError(ctx, 'memory-session-lens', error)
    return 'incognito'
  }
}

/** Return `true` when `sessionId` resolves to an `'incognito'` privacy lens (including fail-closed throws). */
export function isIncognitoPetSession(
  ctx: Context | undefined,
  sessionId: string | null | undefined,
): boolean {
  return readPetSessionMemoryLens(ctx, sessionId) === 'incognito'
}

function errorKindLabel(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

/**
 * Emit optional diagnostic telemetry through Cordis `ctx.logger.debug` when present,
 * falling back to stderr `console.warn` only for unexpected non-abort faults when `ctx` is absent.
 */
export function debugPetOptionalError(ctx: Context | undefined, scope: string, error: unknown): void {
  if (error instanceof DOMException && error.name === 'AbortError') return
  const logger = readDebugLogger(ctx)
  if (logger !== undefined) {
    logger.debug('pet: optional %s fallback (%s)', scope, errorKindLabel(error))
    return
  }
  console.warn(`pet: optional ${scope} fallback (${errorKindLabel(error)})`)
}

/**
 * Report truly unexpected fallback errors in `ctx`-less storage/worker helpers while keeping
 * expected errno/abort cleanup paths silent.
 */
export function reportPetUnexpectedFallback(
  scope: string,
  error: unknown,
  allowedCodes?: ReadonlySet<string>,
): void {
  if (error instanceof DOMException && error.name === 'AbortError') return
  const code = errnoCode(error)
  if (code !== undefined && allowedCodes?.has(code) === true) return
  console.warn(`pet: unexpected ${scope} fallback (${errorKindLabel(error)})`)
}

/**
 * Narrow an unknown value to a non-null plain object record.
 * @param value - Unknown value to inspect.
 * @returns Value cast as `Record<string, unknown>`, or `undefined` if primitive or null.
 */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

const DSML_OR_TOOL_BLOCK_RE = new RegExp([
  '<｜DSML｜function_calls>[\\s\\S]*?<\\/｜DSML｜function_calls>',
  '<\\|DSML\\|function_calls>[\\s\\S]*?<\\/\\|DSML\\|function_calls>',
  '<｜DSML｜[\\s\\S]*$',
  '<\\|DSML\\|[\\s\\S]*$',
  '<function_calls>[\\s\\S]*?(?:<\\/function_calls>|$)',
  '<tool_call>[\\s\\S]*?(?:<\\/tool_call>|$)',
  '<invoke\\b[\\s\\S]*?(?:<\\/invoke>|$)',
  '<parameter\\b[\\s\\S]*?(?:<\\/parameter>|$)',
].join('|'), 'giu')
const STRAY_TOOL_TAG_RE = /<\/?(?:｜DSML｜[^>\s]*|\|DSML\|[^>\s]*|function_calls|tool_call|invoke|parameter)(?:\s+[^>]*)?>/giu

/**
 * Strip leaked DeepSeek DSML / XML tool-call markup before displaying or speaking pet replies.
 * @param raw - Raw model output text.
 * @returns Cleaned display text with tool-call blocks and stray tags removed.
 */
export function stripToolCallMarkup(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return ''
  return raw
    .replace(DSML_OR_TOOL_BLOCK_RE, ' ')
    .replace(STRAY_TOOL_TAG_RE, ' ')
    .replace(/[ \t]{2,}/gu, ' ')
    .trim()
}

/**
 * Strip ASCII controls, trim whitespace, and truncate a string by Unicode code points.
 * @param value - Unknown candidate string.
 * @param maxChars - Maximum number of Unicode code points to keep before appending `…`.
 * @returns Bounded non-empty string, or `undefined` when blank or non-string.
 */
export function trimBounded(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const clean = stripAsciiControls(value).trim()
  if (!clean) return undefined
  const points = Array.from(clean)
  return points.length > maxChars ? `${points.slice(0, maxChars).join('')}…` : clean
}

function resolveModelCandidate(
  ctx: Context | undefined,
  agent?: Agent,
): { readonly provider?: string; readonly model: string } | undefined {
  const maybeSession: unknown = agent?.session
  const headerConfig: unknown = isRecord(maybeSession) && typeof maybeSession['requestHeader'] === 'function'
    ? agent?.session.requestHeader()?.config
    : undefined
  const headerProvider = isRecord(headerConfig) && typeof headerConfig['provider'] === 'string' ? headerConfig['provider'].trim() : ''
  const headerModel = isRecord(headerConfig) && typeof headerConfig['model'] === 'string' ? headerConfig['model'].trim() : ''
  const selection = readDefaultModelSelectionService(ctx)?.currentSelection()
  const maybeOptions: unknown = agent?.options
  const optProvider = isRecord(maybeOptions) && typeof maybeOptions['provider'] === 'string' ? maybeOptions['provider'].trim() : ''
  const optModel = isRecord(maybeOptions) && typeof maybeOptions['model'] === 'string' ? maybeOptions['model'].trim() : ''
  const provider = headerProvider || optProvider || selection?.provider?.trim() || undefined
  const model = headerModel || optModel || selection?.model?.trim() || undefined
  if (!model) return undefined
  return provider !== undefined ? { provider, model } : { model }
}

/**
 * Resolve the effective `{ provider, model }` pair from the root Agent or Host default model selector.
 * @param ctx - Host Cordis context.
 * @param agent - Optional live root Agent.
 * @returns Resolved provider and model identifiers, or `undefined` when unconfigured.
 */
export function resolveModelSelection(
  ctx: Context | undefined,
  agent?: Agent,
): { provider: string; model: string } | undefined {
  const candidate = resolveModelCandidate(ctx, agent)
  if (candidate === undefined || candidate.provider === undefined) return undefined
  return { provider: candidate.provider, model: candidate.model }
}

/** 后台静默 LLM 许可核验结果（放行时携带可选 `reservationId` 供外层 `try/finally` 核销或释放）。 */
export interface PetBackgroundLlmPermitResult {
  readonly allowed: boolean
  readonly reservationId?: string
  readonly reason?: string
}

/**
 * 核验后台静默 LLM 调用（主动开聊 Tier B / 自动碎碎念）是否通过 `AttentionArbiter` 门控与
 * `allowReasoningModels: false` 硬锁；未挂载仲裁器时使用同口径本地强制推理模型检查兜底。
 */
export async function checkPetBackgroundLlmPermit(params: {
  readonly ctx?: Context | undefined
  readonly agent?: Agent | undefined
  readonly arbiter?: AmbientAttentionGate | undefined
  readonly kind: 'pet-proactive' | 'pet-whisper'
  readonly sessionId?: string | null | undefined
  readonly estimatedTokens?: number
  readonly signal?: AbortSignal | undefined
  readonly nowMs?: number
}): Promise<PetBackgroundLlmPermitResult> {
  const candidate = resolveModelCandidate(params.ctx, params.agent)
  let caps: { readonly hasReasoningCapability: boolean; readonly reasoningEfforts: readonly string[] } = {
    hasReasoningCapability: false,
    reasoningEfforts: [],
  }
  const llmResolver = readLlmModelInfoResolver(params.ctx)
  if (candidate?.provider !== undefined && typeof llmResolver?.resolveModelInfo === 'function') {
    try {
      const info = await Promise.resolve(llmResolver.resolveModelInfo(candidate.provider, candidate.model, params.signal))
      caps = extractReasoningModelCapabilities(info)
    } catch (error: unknown) {
      debugPetOptionalError(params.ctx, 'background-llm-model-info', error)
    }
  }
  const lens = params.ctx !== undefined && typeof params.sessionId === 'string' && params.sessionId.trim().length > 0
    ? readPetSessionMemoryLens(params.ctx, params.sessionId)
    : 'full'
  const effectiveArbiter = params.arbiter
    ?? (params.ctx !== undefined ? wrapAttentionGateService(readAttentionArbiterPort(params.ctx)) : undefined)
  if (effectiveArbiter?.acquireBackgroundLlmPermit !== undefined) {
    const decision = effectiveArbiter.acquireBackgroundLlmPermit({
      kind: params.kind,
      allowReasoningModels: false,
      ...(candidate !== undefined ? { modelId: candidate.model } : {}),
      hasReasoningCapability: caps.hasReasoningCapability,
      reasoningEfforts: caps.reasoningEfforts,
      lens,
      ...(params.estimatedTokens !== undefined ? { estimatedTokens: params.estimatedTokens } : {}),
      ...(params.nowMs !== undefined ? { nowMs: params.nowMs } : {}),
    })
    if (decision !== undefined) {
      if (!decision.allowed) {
        return { allowed: false, ...pickDefined({ reason: decision.reason }) }
      }
      if (isMandatoryReasoningModel({
        modelId: candidate?.model,
        hasReasoningCapability: caps.hasReasoningCapability,
        reasoningEfforts: caps.reasoningEfforts,
      })) {
        if (decision.reservationId !== undefined) {
          effectiveArbiter.releaseBackgroundLlmPermit?.(decision.reservationId, params.nowMs)
        }
        return { allowed: false, reason: 'reasoning_model_blocked' }
      }
      return { allowed: true, ...pickDefined({ reservationId: decision.reservationId }) }
    }
  }
  if (lens === 'incognito') return { allowed: false, reason: 'incognito_lens' }
  if (isMandatoryReasoningModel({
    modelId: candidate?.model,
    hasReasoningCapability: caps.hasReasoningCapability,
    reasoningEfforts: caps.reasoningEfforts,
  })) {
    return { allowed: false, reason: 'reasoning_model_blocked' }
  }
  return { allowed: true }
}

/** 将后台静默 LLM 实际消耗记入 `AttentionArbiter` 日预算账本并核销对应 `reservationId`。 */
export function recordPetBackgroundLlmUsage(
  params: {
    readonly ctx?: Context | undefined
    readonly arbiter?: AmbientAttentionGate | undefined
    readonly tokens: number
    readonly nowMs?: number
    readonly reservationId?: string | undefined
  },
): void {
  const effectiveArbiter = params.arbiter
    ?? (params.ctx !== undefined ? wrapAttentionGateService(readAttentionArbiterPort(params.ctx)) : undefined)
  effectiveArbiter?.recordBackgroundLlmUsage?.(params.tokens, params.nowMs, params.reservationId)
}

/** 在后台静默 LLM 调用未真正发起、提前中止或失败时释放已预占的 `AttentionArbiter` 额度。 */
export function releasePetBackgroundLlmPermit(
  params: {
    readonly ctx?: Context | undefined
    readonly arbiter?: AmbientAttentionGate | undefined
    readonly reservationId?: string | undefined
    readonly nowMs?: number
  },
): boolean {
  if (params.reservationId === undefined) return false
  const effectiveArbiter = params.arbiter
    ?? (params.ctx !== undefined ? wrapAttentionGateService(readAttentionArbiterPort(params.ctx)) : undefined)
  return effectiveArbiter?.releaseBackgroundLlmPermit?.(params.reservationId, params.nowMs) === true
}

/**
 * `ConfigureCall` hook preferring minimal/disabled reasoning effort (`off` -> `none` -> `minimal` -> `low`)
 * so ephemeral pet chatter and whispers stay fast and low-latency.
 * @param controls - Baseline LLM call controls.
 * @param modelInfo - Resolved model capabilities including supported reasoning efforts.
 * @returns Updated LLM call controls with the lowest supported reasoning effort selected.
 */
export const pickLowReasoningEffort: ConfigureCall = (
  controls: Readonly<LlmCallControls>,
  modelInfo: Readonly<LlmResolvedModelInfo>,
): LlmCallControls => {
  const efforts = modelInfo.reasoning?.efforts
  if (efforts === undefined || efforts.length === 0) return { ...controls }
  const ids = efforts
    .map(item => item.id)
    .filter((id): id is ReasoningEffortId => typeof id === 'string' && id.length > 0)
  for (const preferred of ['off', 'none', 'minimal', 'low']) {
    const match = ids.find(id => String(id) === preferred)
    if (match !== undefined) {
      return { ...controls, reasoningEffort: match }
    }
  }
  const first = ids[0]
  return first === undefined ? { ...controls } : { ...controls, reasoningEffort: first }
}

/**
 * Convert a raw LLM error message into a user-friendly Chinese bubble notice while redacting secrets.
 * @param rawDetail - Raw error or stream failure message.
 * @returns Sanitized user-facing failure notice.
 */
export function sanitizeModelFailureReason(rawDetail: string): string {
  const clean = stripAsciiControls(rawDetail).trim()
  if (!clean) return '模型服务调用失败，请检查模型设置后重试～'
  if (/(?:api[_-]?key|secret|token|bearer|authorization|sk-[a-z0-9]+)/iu.test(clean)) {
    return '模型凭据或鉴权异常，请检查当前模型设置～'
  }
  if (/401|403|unauthoriz|invalid.*key|credential/iu.test(clean)) {
    return '模型鉴权未通过，请检查账号或 API Key 设置～'
  }
  if (/429|rate.?limit|quota|insufficient|balance/iu.test(clean)) {
    return '模型额度不足或触发限流，请稍后再试或切换模型～'
  }
  if (/timeout|timed out|econn|enotfound|fetch failed|network/iu.test(clean)) {
    return '连接模型服务超时或网络异常，请稍后再试～'
  }
  const points = Array.from(clean)
  const short = points.length > 52 ? `${points.slice(0, 52).join('')}…` : clean
  return `模型暂时无法回复（${short}）`
}

/**
 * Determine whether a caught error represents an expected abort/cancellation.
 * @param error - Caught error value.
 * @param signal - Associated `AbortSignal`.
 * @returns `true` if `signal` is aborted or `error` is an `AbortError`.
 */
export function isAbortFailure(error: unknown, signal: { readonly aborted: boolean }): boolean {
  return signal.aborted || (error instanceof Error && error.name === 'AbortError')
}

/**
 * 安全只读获取当前搭子教学风格短提示（兼容旧 mock/测试环境未提供 `teachingStyle()` 的情况）。
 * @param ctx - Host 上下文。
 * @returns 格式化后的教学风格提示，不可用或为默认均衡风格时返回 `undefined`。
 */
export function readCompanionTeachingStyle(ctx: Context): string | undefined {
  const service = readCompanionService(ctx)
  if (typeof service?.teachingStyle !== 'function') return undefined
  try {
    return formatTeachingStyleHint(service.teachingStyle())
  } catch {
    return undefined
  }
}

/**
 * 读取搭子人设的静态身份部分（可 KV-Cache）与易变运行时状态部分（放入 user 上下文）。
 */
export function readCompanionPersonaParts(
  ctx: Context,
  sessionId?: string,
  nowMs = Date.now(),
): { readonly staticContext?: string; readonly volatileContext?: string; readonly hasCustomStyle?: boolean } | undefined {
  const service = readCompanionService(ctx)
  if (service === undefined) return undefined
  try {
    let raw: unknown
    const cleanSession = sessionId?.trim()
    if (cleanSession !== undefined && cleanSession.length > 0 && typeof service.snapshotFor === 'function') {
      raw = service.snapshotFor(cleanSession)
    } else if (typeof service.snapshot === 'function') {
      raw = service.snapshot()
    } else if (typeof service.getSnapshot === 'function') {
      raw = service.getSnapshot()
    }
    const state = asRecord(raw)
    if (state === undefined) return undefined
    const persona = asRecord(state.persona)
    const staticParts: string[] = []
    const volatileParts: string[] = []
    let hasCustomStyle = false
    const personaName = trimBounded(persona?.name ?? persona?.displayName, 24)
    if (personaName) staticParts.push(`搭子名:${personaName}`)
    const description = trimBounded(persona?.description ?? persona?.summary ?? persona?.bio, 120)
    if (description) staticParts.push(`设定:${description}`)
    const styleObj = asRecord(persona?.style)
    if (styleObj !== undefined) {
      const styleHints: string[] = []
      const legacyTone = trimBounded(styleObj.tone, 48)
      if (legacyTone) styleHints.push(legacyTone)
      const customStyle = trimBounded(styleObj.custom, 48)
      if (customStyle) {
        styleHints.push(customStyle)
        hasCustomStyle = true
      }
      if (typeof styleObj.playfulness === 'number' && Number.isFinite(styleObj.playfulness)) {
        if (styleObj.playfulness >= 70) styleHints.push('很俏皮爱打趣')
        else if (styleObj.playfulness <= 25) styleHints.push('温和沉稳')
      }
      if (typeof styleObj.cute === 'number' && Number.isFinite(styleObj.cute)) {
        if (styleObj.cute >= 2) styleHints.push('带点可爱撒娇感')
        else if (styleObj.cute >= 1) styleHints.push('带点自然可爱感')
      }
      if (styleObj.selfMock === true) styleHints.push('偶尔会自嘲')
      if (typeof styleObj.swearLevel === 'string' && styleObj.swearLevel !== 'off') {
        styleHints.push(`口语毒舌度:${styleObj.swearLevel}`)
      }
      if (styleHints.length > 0) staticParts.push(`风格:${styleHints.join('、')}`)
    }
    if (typeof service.teachingStyle === 'function') {
      try {
        const teachingHint = formatTeachingStyleHint(service.teachingStyle())
        if (teachingHint) staticParts.push(`教学偏好:${teachingHint}`)
      } catch (error: unknown) {
        debugPetOptionalError(ctx, 'companion-teaching-style', error)
      }
    }
    if (state.growthEnabled !== false && Array.isArray(state.growth)) {
      const growthLines = state.growth
        .map((entry) => {
          const item = asRecord(entry)
          if (item === undefined || item.enabled === false) return undefined
          return trimBounded(item.text, 64)
        })
        .filter((item): item is string => item !== undefined)
        .slice(0, 4)
      if (growthLines.length > 0) {
        volatileParts.push(`成长习惯:${growthLines.join('；')}`)
      }
    }
    if (typeof service.relationshipSummary === 'function') {
      const rel = asRecord(service.relationshipSummary(nowMs))
      const stageLabel = trimBounded(rel?.stageLabel, 24)
      const toneHint = trimBounded(rel?.toneHint, 100)
      if (stageLabel && toneHint) {
        volatileParts.push(`关系阶段:${stageLabel}（${toneHint}）`)
      } else if (stageLabel) {
        volatileParts.push(`关系阶段:${stageLabel}`)
      }
    }
    const postureLabel = trimBounded(asRecord(state.posture)?.label, 24)
    if (postureLabel && postureLabel !== '自然') volatileParts.push(`当前姿态:${postureLabel}`)
    const mood = trimBounded(asRecord(state.mood)?.label, 24)
    if (mood) volatileParts.push(`此刻心情:${mood}`)
    const vitalsLabel = trimBounded(asRecord(state.vitals)?.label, 32)
    if (vitalsLabel) volatileParts.push(`身体状态:${vitalsLabel}`)
    if (typeof service.recentPetMoment === 'function') {
      const moment = asRecord(service.recentPetMoment(nowMs))
      const momentSummary = trimBounded(moment?.summary, 120)
      if (momentSummary) volatileParts.push(`近期桌宠余韵:${momentSummary}`)
    }
    if (staticParts.length === 0 && volatileParts.length === 0) return undefined
    return {
      ...pickDefined({
        staticContext: staticParts.length > 0 ? staticParts.join('；') : undefined,
        volatileContext: volatileParts.length > 0 ? volatileParts.join('；') : undefined,
      }),
      ...(hasCustomStyle ? { hasCustomStyle: true } : {}),
    }
  } catch {
    return undefined
  }
}

/**
 * 读取搭子人设、风格（含可爱度）、启用的成长习惯（最多 4 条）、关系阶段、姿态、心情、生理与近期桌宠互动余韵。
 * @param ctx - Host 上下文。
 * @param sessionId - 可选根会话标识。
 * @param nowMs - 可选判定时间戳（Unix 毫秒）。
 * @returns 格式化后的人设与伴随状态上下文摘要。
 */
export function readCompanionPersonaContext(
  ctx: Context,
  sessionId?: string,
  nowMs = Date.now(),
): string | undefined {
  const parts = readCompanionPersonaParts(ctx, sessionId, nowMs)
  if (parts === undefined) return undefined
  const joined = [parts.staticContext, parts.volatileContext].filter((item): item is string => Boolean(item)).join('；')
  return joined.length > 0 ? joined : undefined
}

/**
 * Read a bounded recent interactive-explanation learning signal (`confused`/`aha`/`explored`) for `sessionId`.
 * @param ctx - Host Cordis context.
 * @param sessionId - Root session identifier.
 * @param nowMs - Evaluation timestamp in Unix milliseconds.
 * @returns Formatted Chinese learning-context hint, or `undefined` when absent.
 */
export function readCompanionLearningSignal(
  ctx: Context,
  sessionId: string | undefined,
  nowMs = Date.now(),
): string | undefined {
  if (sessionId === undefined || sessionId.trim().length === 0) return undefined
  const service = readCompanionService(ctx)
  if (typeof service?.learningSignalFor !== 'function') return undefined
  try {
    const raw = asRecord(service.learningSignalFor(sessionId, nowMs))
    if (raw === undefined) return undefined
    const kind = raw.kind
    const topic = trimBounded(raw.topic, 32)
    if (!topic || (kind !== 'explored' && kind !== 'aha' && kind !== 'confused')) return undefined
    const title = trimBounded(raw.title, 40)
    const detail = trimBounded(raw.detail, 90)
    const label = title && !topic.includes(title) ? `${title}（${topic}）` : topic
    const detailSuffix = detail ? `，当前现场:${detail}` : ''
    if (kind === 'confused') {
      return `用户刚在交互实验台「${label}」点了没看懂${detailSuffix}（顺着这点轻柔拆解，勿重讲全套或出题）`
    }
    if (kind === 'aha') {
      return `用户刚在交互实验台「${label}」点了豁然开朗${detailSuffix}（一起开心并顺手提炼一句核心直觉即可）`
    }
    return `用户刚在交互实验台「${label}」拨弄探索${detailSuffix}`
  } catch {
    return undefined
  }
}

/**
 * Read the companion's current simulated ambient activity, resting state, and upcoming due promises.
 * @param ctx - Host Cordis context.
 * @param sessionId - Optional root session identifier.
 * @returns Bounded ambient state summary, or `undefined` when unavailable.
 */
export function readCompanionAmbient(ctx: Context, sessionId?: string): {
  phase?: string
  activity?: string
  resting?: string
  summary?: string
  duePromises?: string[]
} | undefined {
  const service = readCompanionService(ctx)
  if (typeof service?.ambientNow !== 'function') return undefined
  try {
    const cleanSession = sessionId?.trim()
    const raw = asRecord(cleanSession ? service.ambientNow(cleanSession) : service.ambientNow())
    if (raw === undefined) return undefined
    const activity = trimBounded(raw.activity ?? raw.phase, 32)
    const resting = trimBounded(raw.resting, 16)
    const summary = trimBounded(raw.summary, 180)
    const promises = Array.isArray(raw.duePromises)
      ? raw.duePromises
        .map(item => trimBounded(typeof item === 'string' ? item : (asRecord(item)?.text ?? asRecord(item)?.title), 48))
        .filter((item): item is string => item !== undefined)
        .slice(0, 2)
      : []
    if (activity === undefined && resting === undefined && summary === undefined && promises.length === 0) return undefined
    return pickDefined({
      activity,
      resting,
      summary,
      duePromises: promises.length === 0 ? undefined : promises,
    })
  } catch (error) {
    ctx.logger.warn('桌宠：读取搭子此刻状态失败', error instanceof Error ? error.name : typeof error)
    return undefined
  }
}

/**
 * Read a concise bounded summary from `avenloMemoryDigest.getPetDigest`.
 * @param ctx - Host Cordis context.
 * @param nowMs - Evaluation timestamp in Unix milliseconds.
 * @returns Single-line memory digest summary, or `undefined` when unavailable or empty.
 */
export function readMemoryDigestSummary(ctx: Context, nowMs: number = Date.now()): string | undefined {
  const service = readMemoryDigestService(ctx)
  if (service === undefined) return undefined
  try {
    const raw: unknown = service.getPetDigest(nowMs)
    if (!Array.isArray(raw)) return undefined
    const lines = raw
      .map(item => trimBounded(asRecord(item)?.summary ?? asRecord(item)?.text, 80))
      .filter((item): item is string => item !== undefined)
      .slice(0, 3)
    return lines.length > 0 ? lines.join(' / ') : undefined
  } catch {
    return undefined
  }
}

/**
 * Best-effort forward an ephemeral pet chat exchange to an optional memory cue recorder service.
 * @param ctx - Host Cordis context.
 * @param payload - Ephemeral exchange metadata (`petId`, `userText`, optional `replyText`/`sessionId`/`at`).
 */
export function recordOptionalEphemeralMemoryCue(
  ctx: Context,
  payload: { petId: string; userText: string; replyText?: string; sessionId?: string; at?: number },
): void {
  for (const serviceName of ['avenloMemory', 'avenloMemoryConsolidate'] as const) {
    const service = readMemoryCueRecorder(ctx, serviceName)
    if (service === undefined) continue
    let invoked = false
    try {
      let pending: unknown
      if (typeof service.recordEphemeralCue === 'function') { pending = service.recordEphemeralCue(payload); invoked = true }
      else if (typeof service.recordCue === 'function') { pending = service.recordCue(payload); invoked = true }
      else if (typeof service.addCue === 'function') { pending = service.addCue(payload); invoked = true }
      else if (typeof service.noteCue === 'function') { pending = service.noteCue(payload); invoked = true }
      if (!invoked) continue
      void Promise.resolve(pending).catch((error: unknown) => { debugPetOptionalError(ctx, 'memory-cue', error) })
    } catch (error: unknown) {
      debugPetOptionalError(ctx, 'memory-cue', error)
    }
    return
  }
}

/** Single prior turn stored in the ephemeral pet bubble short-term rolling buffer. */
export interface EphemeralChatHistoryTurn { readonly user: string; readonly assistant: string; readonly at: number }

/** Options for {@link runPetLlmFallbackStream}. */
export interface PetLlmFallbackStreamOptions {
  readonly ctx: Context
  readonly agent?: Agent | undefined
  readonly system: string
  readonly messages: RequestMessage[]
  readonly budgets: readonly number[]
  readonly signal: AbortSignal
  readonly shouldContinue?: () => boolean
  readonly requireNoEphemeralHook?: boolean
  readonly acceptMaxTokensFinish?: boolean
  readonly allowUnfinishedText?: boolean
  /** 后台静默调用（主动开聊 / 自动碎碎念）必填：硬锁 `allowReasoningModels: false` 与日预算。 */
  readonly backgroundPermit?: {
    readonly kind: 'pet-proactive' | 'pet-whisper'
    readonly sessionId?: string | null | undefined
    readonly arbiter?: AmbientAttentionGate | undefined
    readonly estimatedTokens?: number
    readonly nowMs?: number
    /** 外层入口已持有单次许可时置 `true`，避免回退流重复预占额度（仍保留推理模型硬锁）。 */
    readonly alreadyAcquired?: boolean
  }
}

/** Shared budget-retry LLM streaming collector used by ephemeral chat, fallback whispers, and Tier-B proactive bubbles. */
export async function runPetLlmFallbackStream(
  options: PetLlmFallbackStreamOptions,
): Promise<{
  readonly text?: string
  readonly attempts: number
  readonly lastErrorDetail: string
  readonly exhaustedMaxTokens: boolean
  readonly missingLlm?: boolean
  readonly missingModel?: boolean
  readonly blockedByPolicy?: boolean
}> {
  const { ctx, agent, signal, budgets, shouldContinue } = options
  const isAborted = (): boolean => signal.aborted
  const llm = ctx.get('llm')
  if (llm === undefined) return { attempts: 0, lastErrorDetail: '', exhaustedMaxTokens: false, missingLlm: true }
  const resolved = resolveModelSelection(ctx, agent)
  if (resolved === undefined) return { attempts: 0, lastErrorDetail: '', exhaustedMaxTokens: false, missingModel: true }
  let ownedReservationId: string | undefined
  if (options.backgroundPermit !== undefined && options.backgroundPermit.alreadyAcquired !== true) {
    const permit = await checkPetBackgroundLlmPermit({
      ctx,
      agent,
      arbiter: options.backgroundPermit.arbiter,
      kind: options.backgroundPermit.kind,
      sessionId: options.backgroundPermit.sessionId,
      ...(options.backgroundPermit.estimatedTokens !== undefined ? { estimatedTokens: options.backgroundPermit.estimatedTokens } : {}),
      ...(options.backgroundPermit.nowMs !== undefined ? { nowMs: options.backgroundPermit.nowMs } : {}),
      signal,
    })
    if (!permit.allowed) {
      return { attempts: 0, lastErrorDetail: '', exhaustedMaxTokens: false, blockedByPolicy: true }
    }
    ownedReservationId = permit.reservationId
  }
  let attempts = 0
  let lastErrorDetail = ''
  let exhaustedMaxTokens = false
  let producedText: string | undefined
  try {
    for (const [attempt, budget] of budgets.entries()) {
      const blockState = { blocked: false }
      const configureCall: ConfigureCall = (controls, modelInfo) => {
        if (options.backgroundPermit !== undefined) {
          const caps = extractReasoningModelCapabilities(modelInfo)
          if (isMandatoryReasoningModel({
            modelId: resolved.model,
            hasReasoningCapability: caps.hasReasoningCapability,
            reasoningEfforts: caps.reasoningEfforts,
          })) {
            blockState.blocked = true
          }
        }
        return pickLowReasoningEffort(controls, modelInfo)
      }
      const prepared = await llm.prepareCall(
        { provider: resolved.provider, model: resolved.model, maxTokens: budget },
        signal,
        configureCall,
      )
      if (blockState.blocked) {
        return { attempts: 0, lastErrorDetail: '', exhaustedMaxTokens: false, blockedByPolicy: true }
      }
      if (options.requireNoEphemeralHook && prepared.streamEphemeral !== undefined) break
      if (isAborted() || (shouldContinue !== undefined && !shouldContinue())) break
      attempts += 1
      let deltaText = ''
      let endedText = ''
      let finishedStop = false
      let hitMaxTokens = false
      let streamErrorDetail = ''
      const request = { ...prepared.config, system: options.system, messages: options.messages, signal }
      const stream = prepared.streamEphemeral !== undefined ? prepared.streamEphemeral(request) : prepared.stream(request)
      for await (const chunk of stream) {
        if (isAborted() || (shouldContinue !== undefined && !shouldContinue())) {
          return { attempts, lastErrorDetail, exhaustedMaxTokens }
        }
        if (chunk.type === 'text-delta') deltaText += chunk.text
        else if (chunk.type === 'block-end' && chunk.block.type === 'text') endedText += chunk.block.text
        else if (chunk.type === 'finish') {
          finishedStop = chunk.reason.kind === 'stop'
            || (options.acceptMaxTokensFinish === true && chunk.reason.kind === 'max-tokens')
          hitMaxTokens = chunk.reason.kind === 'max-tokens'
          if (chunk.reason.kind === 'error') {
            const msg = typeof chunk.reason.failure.message === 'string' ? chunk.reason.failure.message.trim() : ''
            const code = typeof chunk.reason.failure.code === 'string' ? chunk.reason.failure.code.trim() : ''
            streamErrorDetail = msg || code || 'stream error'
          }
        }
      }
      if (streamErrorDetail) lastErrorDetail = streamErrorDetail
      if (hitMaxTokens) exhaustedMaxTokens = true
      const text = (deltaText.trim().length > 0 ? deltaText : endedText).trim()
      if (text.length > 0 && finishedStop) {
        producedText = text
        return { text, attempts, lastErrorDetail, exhaustedMaxTokens }
      }
      if (hitMaxTokens && attempt + 1 < budgets.length && text.length === 0) continue
      if (options.allowUnfinishedText && text.length > 0) {
        producedText = text
        return { text, attempts, lastErrorDetail, exhaustedMaxTokens }
      }
      if (streamErrorDetail) break
      producedText = finishedStop && text.length > 0 ? text : undefined
      return {
        ...pickDefined({ text: producedText }),
        attempts,
        lastErrorDetail,
        exhaustedMaxTokens,
      }
    }
    return { attempts, lastErrorDetail, exhaustedMaxTokens }
  } finally {
    if (ownedReservationId !== undefined) {
      if (producedText !== undefined) {
        const spent = Math.max(16, Math.ceil((Array.from(options.system).length + Array.from(producedText).length) * 0.75))
        recordPetBackgroundLlmUsage({
          ctx,
          arbiter: options.backgroundPermit?.arbiter,
          tokens: spent,
          ...(options.backgroundPermit?.nowMs !== undefined ? { nowMs: options.backgroundPermit.nowMs } : {}),
          reservationId: ownedReservationId,
        })
      } else {
        releasePetBackgroundLlmPermit({
          ctx,
          arbiter: options.backgroundPermit?.arbiter,
          reservationId: ownedReservationId,
          ...(options.backgroundPermit?.nowMs !== undefined ? { nowMs: options.backgroundPermit.nowMs } : {}),
        })
      }
    }
  }
}

/**
 * Generate an ephemeral pet reply directly through `ctx.llm` when no root Agent ephemeral seam is available.
 * @param ctx - Host Cordis context.
 * @param agent - Optional root Agent supplying session model preferences.
 * @param system - Grounded system prompt produced by {@link buildEphemeralChatSystemPrompt}.
 * @param userText - Sanitized user bubble prompt.
 * @param signal - Cancellation signal aborting the in-flight stream.
 * @param petName - Display name used in friendly fallback notices.
 * @returns Generated reply text or an unavailable marker with optional user-facing reason.
 */
export async function generateFallbackEphemeralChat(
  ctx: Context,
  agent: Agent | undefined,
  system: string,
  userText: string,
  signal: AbortSignal,
  petName = '大肥鱼',
  history: readonly Pick<EphemeralChatHistoryTurn, 'user' | 'assistant'>[] = [],
): Promise<{ kind: 'text'; text: string } | { kind: 'unavailable'; reason?: string }> {
  if (signal.aborted) return { kind: 'unavailable' }
  const messages: RequestMessage[] = []
  for (const turn of history) {
    messages.push(
      { role: 'user', content: [{ type: 'text', text: turn.user }] },
      createAssistantMessage({ content: [{ type: 'text', text: turn.assistant }], source: { provider: 'avenlo-pet', model: 'ephemeral' } }),
    )
  }
  messages.push({ role: 'user', content: [{ type: 'text', text: userText }] })
  try {
    const res = await runPetLlmFallbackStream({ ctx, agent, system, messages, budgets: [1024, 2048], signal, allowUnfinishedText: true })
    if (res.missingLlm) return { kind: 'unavailable', reason: '模型服务暂未就绪，请稍后再试～' }
    if (res.missingModel) return { kind: 'unavailable', reason: '尚未配置默认模型，请先在设置中选好模型哦～' }
    if (res.text !== undefined) return { kind: 'text', text: res.text }
    if (res.lastErrorDetail) return { kind: 'unavailable', reason: sanitizeModelFailureReason(res.lastErrorDetail) }
    if (res.exhaustedMaxTokens) {
      const label = petName.trim() || '大肥鱼'
      return { kind: 'unavailable', reason: `${label}想太多超出了输出上限，再说一次试试～` }
    }
    return { kind: 'unavailable' }
  } catch (error) {
    if (isAbortFailure(error, signal)) return { kind: 'unavailable' }
    return {
      kind: 'unavailable',
      reason: sanitizeModelFailureReason(error instanceof Error ? error.message : String(error)),
    }
  }
}
