/**
 * Pure ephemeral pet-chat helpers extracted from `remote.ts`:
 * temporal grounding, companion ambient/persona readers, failure sanitization,
 * fallback streaming generation, and optional memory cue projection.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AuxiliaryModel, type AuxiliarySlot } from '@deepseek-ai/dsh-auxiliary-model'
import {
  createAssistantMessage, type ConfigureCall, type LlmCallControls, type LlmResolvedModelInfo,
  type RequestMessage, type ReasoningEffortId, type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { wrapAttentionGateService, type AmbientAttentionGate } from './ambient-replan-dispatcher.ts'
import {
  extractReasoningModelCapabilities, isMandatoryReasoningModel, readAttentionArbiterPort,
  readDefaultModelSelectionService, readLlmModelInfoResolver,
} from './service-contracts.ts'
import { isRecord, pickDefined, reportPetUnexpectedFallback, stripAsciiControls } from './shared.ts'
import {
  asRecord,
  debugPetOptionalError,
  isIncognitoPetSession,
  readCompanionAmbient,
  readCompanionLearningSignal,
  readCompanionPersonaContext,
  readCompanionPersonaParts,
  readCompanionTeachingStyle,
  readMemoryDigestSummary,
  readOptionalService,
  readPetSessionMemoryLens,
  recordOptionalEphemeralMemoryCue,
  trimBounded,
  type PetSessionMemoryLens,
} from './ephemeral-chat-context.ts'
import {
  buildEphemeralChatSystemPrompt,
  buildEphemeralChatUserContext,
  formatTeachingStyleHint,
  formatTemporalGroundingLine,
  type EphemeralChatSystemPromptInput,
  type EphemeralChatUserContextInput,
} from './ephemeral-chat-prompts.ts'

export {
  asRecord,
  buildEphemeralChatSystemPrompt,
  buildEphemeralChatUserContext,
  debugPetOptionalError,
  formatTeachingStyleHint,
  formatTemporalGroundingLine,
  isIncognitoPetSession,
  readCompanionAmbient,
  readCompanionLearningSignal,
  readCompanionPersonaContext,
  readCompanionPersonaParts,
  readCompanionTeachingStyle,
  readMemoryDigestSummary,
  readOptionalService,
  readPetSessionMemoryLens,
  recordOptionalEphemeralMemoryCue,
  reportPetUnexpectedFallback,
  stripAsciiControls,
  trimBounded,
  type EphemeralChatSystemPromptInput,
  type EphemeralChatUserContextInput,
  type PetSessionMemoryLens,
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

/** Single prior turn stored in the ephemeral pet bubble short-term rolling buffer. */
export interface EphemeralChatHistoryTurn { readonly user: string; readonly assistant: string; readonly at: number }

/** 桌宠短句与主动气泡后台调用使用的 0.4 辅助模型任务槽位定义。 */
export const PET_AUXILIARY_TASK = {
  id: 'avenlo-pet',
  defaultModel: 'auxiliary' as const,
  defaultEffort: 'lowest' as const,
  label: {
    en: 'Pet bubbles & whispers',
    zh: '桌宠气泡与碎碎念',
    ja: 'ペットのつぶやきと吹き出し',
    de: 'Haustier-Blasen & Flüstern',
    es: 'Burbujas y susurros de la mascota',
    fr: 'Bulles et murmures du compagnon',
    pt: 'Balões e sussurros do pet',
    ru: 'Реплики и шёпот питомца',
  },
} as const

const petAuxiliarySlotsByCtx = new WeakMap<object, AuxiliarySlot>()

function bindPetAuxiliarySlot(ctx: Context): AuxiliarySlot | undefined {
  const cached = petAuxiliarySlotsByCtx.get(ctx)
  if (cached !== undefined) return cached
  const fiber: unknown = Reflect.get(ctx, 'fiber')
  if (fiber === undefined || typeof ctx.inject !== 'function') return undefined
  const slot = AuxiliaryModel.bindSlot(ctx, PET_AUXILIARY_TASK, 'builtin')
  petAuxiliarySlotsByCtx.set(ctx, slot)
  return slot
}

function isLlmErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && Reflect.get(error, 'code') === code
}

/** 桌宠临时/后台 LLM 调用的用途分桶（隔离主会话 Prompt Cache 路由桶，按用途复用静态系统前缀）。 */
export type PetBackgroundCacheBucket = 'ephemeral-chat' | 'pet-proactive' | 'pet-whisper'

/**
 * 为桌宠自由聊、主动开聊与碎碎念派生独立隔离的 `sessionId`，绝不复用主会话 `sessionId`。
 * @param bucket - 桌宠后台调用用途分桶。
 * @param originSessionIds - 可选需要确保不冲突的来源主会话 ID 列表。
 * @returns 隔离后的 `SessionId`。
 */
export function derivePetBackgroundSessionId(
  bucket: PetBackgroundCacheBucket = 'ephemeral-chat',
  ...originSessionIds: readonly (string | null | undefined)[]
): SessionId {
  const candidate = SessionId(`avenlo-bg:pet:${bucket}`)
  const collides = originSessionIds.some(
    origin => typeof origin === 'string' && origin.trim().length > 0 && origin === String(candidate),
  )
  return collides ? SessionId(`avenlo-bg:pet:${bucket}:isolated`) : candidate
}

/** Options for {@link runPetLlmFallbackStream}. */
export interface PetLlmFallbackStreamOptions {
  readonly ctx: Context
  readonly agent?: Agent | undefined
  readonly system: string
  readonly messages: RequestMessage[]
  readonly budgets: readonly number[]
  readonly signal: AbortSignal
  readonly cacheBucket?: PetBackgroundCacheBucket
  readonly shouldContinue?: () => boolean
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

/** Shared 0.4 auxiliary-slot + `prepareCall -> prepared.stream` collector for ephemeral chat, whispers, and Tier-B proactive bubbles. */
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
  const primaryRoute = resolveModelSelection(ctx, agent)
  const slot = bindPetAuxiliarySlot(ctx)
  let resolved = primaryRoute
  let slotConfigure: ConfigureCall | undefined
  if (slot !== undefined) {
    try {
      const selection = await slot.resolve(primaryRoute, signal)
      resolved = selection.route
      slotConfigure = selection.configure
    } catch (resolveError: unknown) {
      if (isAborted()) return { attempts: 0, lastErrorDetail: '', exhaustedMaxTokens: false }
      if (isLlmErrorCode(resolveError, 'AUXILIARY_MODEL_UNAVAILABLE')) {
        return { attempts: 0, lastErrorDetail: '', exhaustedMaxTokens: false, missingModel: true }
      }
      debugPetOptionalError(ctx, 'pet-auxiliary-slot-resolve', resolveError)
    }
  }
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
  const bgSessionId = derivePetBackgroundSessionId(
    options.cacheBucket ?? options.backgroundPermit?.kind ?? 'ephemeral-chat',
    agent?.session.id,
    options.backgroundPermit?.sessionId,
  )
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
        const fromSlot = slotConfigure !== undefined && typeof modelInfo === 'object'
          ? slotConfigure(controls, modelInfo)
          : controls
        return fromSlot.reasoningEffort === undefined ? pickLowReasoningEffort(fromSlot, modelInfo) : fromSlot
      }
      let stream: AsyncIterable<StreamChunk>
      if (typeof llm.prepareCall === 'function') {
        try {
          const prepared = await llm.prepareCall(
            { provider: resolved.provider, model: resolved.model, maxTokens: budget },
            signal,
            configureCall,
          )
          if (blockState.blocked) {
            return { attempts: 0, lastErrorDetail: '', exhaustedMaxTokens: false, blockedByPolicy: true }
          }
          if (isAborted() || (shouldContinue !== undefined && !shouldContinue())) break
          stream = prepared.stream({
            ...prepared.config,
            sessionId: bgSessionId,
            system: options.system,
            messages: options.messages,
            signal,
          })
        } catch (prepareError: unknown) {
          if (isAborted()) return { attempts, lastErrorDetail, exhaustedMaxTokens }
          if (isLlmErrorCode(prepareError, 'NO_ADAPTER')) {
            if (isAborted() || (shouldContinue !== undefined && !shouldContinue())) break
            stream = llm.stream({
              provider: resolved.provider,
              model: resolved.model,
              sessionId: bgSessionId,
              maxTokens: budget,
              system: options.system,
              messages: options.messages,
              signal,
            })
          } else {
            throw prepareError
          }
        }
      } else {
        if (isAborted() || (shouldContinue !== undefined && !shouldContinue())) break
        stream = llm.stream({
          provider: resolved.provider,
          model: resolved.model,
          sessionId: bgSessionId,
          maxTokens: budget,
          system: options.system,
          messages: options.messages,
          signal,
        })
      }
      attempts += 1
      let deltaText = ''
      let endedText = ''
      let finishedStop = false
      let hitMaxTokens = false
      let streamErrorDetail = ''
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
    const res = await runPetLlmFallbackStream({
      ctx,
      agent,
      system,
      messages,
      budgets: [1024, 2048],
      signal,
      cacheBucket: 'ephemeral-chat',
      allowUnfinishedText: true,
    })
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
