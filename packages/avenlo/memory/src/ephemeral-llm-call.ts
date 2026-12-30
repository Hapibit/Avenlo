/** 后台记忆整理、索引扩写与按需精排共用的有界临时模型调用管道。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AuxiliaryModel, type AuxiliarySlot } from '@deepseek-ai/dsh-auxiliary-model'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {
  ConfigureCall,
  LlmCallControls,
  LlmResolvedModelInfo,
  ReasoningEffortId,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { isAbortError, isErrorCode } from './internal-helpers.ts'

/** 后台临时记忆模型调用的用途分桶（决定独立 KV-Cache 路由桶，绝不复用主会话 `sessionId`）。 */
export type MemoryBackgroundCallPurpose =
  | 'consolidate'
  | 'consolidate-pet'
  | 'review'
  | 'index'
  | 'rerank'
  | 'background'

/**
 * 为后台记忆 LLM 调用派生按用途隔离的 `sessionId`，避免污染主会话上游 Prompt Cache 路由桶，
 * 同时让同用途的稳定 `system` 前缀在独立桶内复用前缀缓存。
 */
export function deriveMemoryBackgroundSessionId(
  purpose: MemoryBackgroundCallPurpose = 'background',
  originSessionId?: SessionId,
): SessionId {
  const candidate = SessionId(`avenlo-bg:memory:${purpose}`)
  return originSessionId !== undefined && candidate === originSessionId
    ? SessionId(`avenlo-bg:memory:${purpose}:isolated`)
    : candidate
}

/** Avenlo 记忆后台巩固、索引扩写与精排使用的辅助模型任务槽位定义。 */
export const MEMORY_AUXILIARY_TASK = {
  id: 'avenlo-memory',
  defaultModel: 'auxiliary' as const,
  defaultEffort: 'lowest' as const,
  label: {
    en: 'Memory consolidation & recall',
    zh: '记忆巩固与召回',
    ja: 'メモリ統合と想起',
    de: 'Speicherkonsolidierung & Abruf',
    es: 'Consolidación y recuperación de memoria',
    fr: 'Consolidation et rappel de mémoire',
    pt: 'Consolidação e recuperação de memória',
    ru: 'Консолидация и вызов памяти',
  },
} as const

const auxiliarySlotsByCtx = new WeakMap<object, AuxiliarySlot>()

/** 为指定 Cordis 上下文声明或复用唯一的 `avenlo-memory` 辅助模型槽位。 */
export function bindMemoryAuxiliarySlot(ctx: Context): AuxiliarySlot | undefined {
  const cached = auxiliarySlotsByCtx.get(ctx)
  if (cached !== undefined) return cached
  const fiber: unknown = Reflect.get(ctx, 'fiber')
  if (fiber === undefined || typeof ctx.inject !== 'function') return undefined
  const slot = AuxiliaryModel.bindSlot(ctx, MEMORY_AUXILIARY_TASK, 'builtin')
  auxiliarySlotsByCtx.set(ctx, slot)
  return slot
}

/** 后台或按需有界临时调用的归一化状态。 */
export type BoundedEphemeralLlmStatus =
  | 'ok'
  | 'skipped-budget'
  | 'config-mismatch'
  | 'timeout'
  | 'aborted'
  | 'error'
  | 'unavailable'

/** 后台或按需有界临时调用的统一返回结果。 */
export type BoundedEphemeralLlmResult =
  | { readonly status: 'ok'; readonly text: string }
  | { readonly status: Exclude<BoundedEphemeralLlmStatus, 'ok'> }

/** 安全调用 `ctx.logger.debug` 的调试日志辅助。 */
export function logContextDebug(ctx: Context, message: string, detail: unknown): void {
  if (typeof ctx.logger.debug === 'function') {
    ctx.logger.debug(message, detail)
  }
}

/** 为轻量后台与精排调用优先选择低推理深度档位，避免消耗全部输出预算。 */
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
    if (match !== undefined) return { ...controls, reasoningEffort: match }
  }
  return ids[0] === undefined ? { ...controls } : { ...controls, reasoningEffort: ids[0] }
}

function createTimeoutState(): { expired: boolean } {
  return { expired: false }
}

/** 执行有界临时模型调用：优先 `AuxiliaryModel.bindSlot` 解析路线，再经 `ctx.llm.prepareCall -> prepared.stream` 单次消费（`NO_ADAPTER` 时降级 `llm.stream`）。 */
export async function runBoundedEphemeralLlmCall(options: {
  readonly ctx: Context
  readonly agent: Agent
  readonly system?: string
  readonly prompt: string
  readonly purpose?: MemoryBackgroundCallPurpose
  readonly maxOutputTokens: number
  readonly maxResponseChars: number
  readonly timeoutMs: number
  readonly signal: AbortSignal
  readonly allowDuringActiveTurn?: boolean
  readonly requireIdleInbox?: boolean
  readonly catchEphemeralError?: boolean
  readonly trimEphemeralText?: boolean
  readonly throwOnUnavailable?: boolean
  readonly throwOnStreamError?: boolean
  readonly checkBudgetBeforeAvailability?: boolean
  readonly overflowBehavior?: 'throw' | 'truncate'
  readonly overflowMessage?: string
  readonly timeoutMessage?: string
  readonly emptyResultMessage?: string
  readonly ephemeralFallbackLogLabel?: string
  /** 仅在调用方显式允许时才在辅助模型解析失败后回退主对话路由；静默后台任务默认 `false` 防止暗中劫持昂贵主模型。 */
  readonly allowPrimaryFallback?: boolean
  readonly onBeforeFallback?: () => boolean
  /** 透传至 `AuxiliaryModel` 预算门控钩子的 Token 估值。 */
  readonly budgetEstimatedTokens?: number
  /** 透传至 `AuxiliaryModel` 预算门控钩子的幂等键（避免与调用方预先扣减重复计费）。 */
  readonly budgetCreditId?: string
  /** 真正启动上游流式生成（`prepared.stream` 或 `llm.stream`）前触发一次，用于区分派发前拒绝与派发后失败。 */
  readonly onDispatched?: () => void
}): Promise<BoundedEphemeralLlmResult> {
  const {
    ctx,
    agent,
    system = '',
    prompt,
    purpose = 'background',
    maxOutputTokens,
    maxResponseChars,
    timeoutMs,
    signal,
    allowDuringActiveTurn = false,
    requireIdleInbox = false,
    trimEphemeralText = true,
    throwOnUnavailable = false,
    throwOnStreamError = false,
    overflowBehavior = 'truncate',
    overflowMessage = 'memory: 后台整理返回内容超出字符上限。',
    timeoutMessage = 'memory: 后台整理请求超时。',
    emptyResultMessage = 'memory: 后台整理没有返回文本。',
    allowPrimaryFallback = false,
    onBeforeFallback,
    onDispatched,
  } = options

  if (signal.aborted) {
    if (throwOnUnavailable || throwOnStreamError) signal.throwIfAborted()
    return { status: 'aborted' }
  }

  const streamAbort = new AbortController()
  const timeoutState = createTimeoutState()
  const isTimedOut = (): boolean => timeoutState.expired
  const timer = setTimeout(() => {
    timeoutState.expired = true
    streamAbort.abort(new Error(timeoutMessage))
  }, timeoutMs)
  timer.unref()
  const combinedSignal = AbortSignal.any([signal, streamAbort.signal])

  let streamExhausted = true
  let iterator: AsyncIterator<StreamChunk> | undefined
  let dispatched = false
  let budgetReleased = false
  let releaseBudget: (() => void | Promise<void>) | undefined
  const markDispatched = (): void => {
    if (dispatched) return
    dispatched = true
    onDispatched?.()
  }
  const releaseUndispatchedBudget = (): void => {
    if (dispatched || budgetReleased || releaseBudget === undefined) return
    budgetReleased = true
    try {
      void Promise.resolve(releaseBudget()).catch((error: unknown) => {
        if (typeof ctx.logger.warn === 'function') {
          ctx.logger.warn('avenlo-memory: auxiliary budget release failed: %s', error)
        }
      })
    } catch (error: unknown) {
      if (typeof ctx.logger.warn === 'function') {
        ctx.logger.warn('avenlo-memory: auxiliary budget release failed: %s', error)
      }
    }
  }

  try {
    signal.throwIfAborted()
    if (isTimedOut()) {
      if (throwOnStreamError) throw new Error(timeoutMessage)
      return { status: 'timeout' }
    }

    const agentStatus: unknown = Reflect.get(agent, 'status')
    if (!allowDuringActiveTurn && typeof agentStatus === 'string' && agentStatus !== 'idle') {
      if (throwOnUnavailable) throw new Error('memory: 当前会话正在运行，请稍后再整理。')
      return { status: 'unavailable' }
    }
    if (requireIdleInbox && agent.inbox.nextTurn.length + agent.inbox.nextStep.length > 0) {
      if (throwOnUnavailable) throw new Error('memory: 当前会话还有待处理输入，请稍后再整理。')
      return { status: 'unavailable' }
    }

    const llm = ctx.get('llm')
    if (llm === undefined) {
      if (throwOnUnavailable) throw new Error('memory: LLM 服务不可用，无法后台整理。')
      return { status: 'unavailable' }
    }

    const primaryRoute = agent.options.provider !== undefined && agent.options.model !== undefined
      ? { provider: agent.options.provider, model: agent.options.model }
      : undefined
    const slot = bindMemoryAuxiliarySlot(ctx)
    if (slot === undefined && !allowPrimaryFallback) {
      if (throwOnUnavailable) throw new Error('memory: 辅助模型不可用，已阻止静默回退主对话模型。')
      return { status: 'unavailable' }
    }
    let route: { readonly provider: string; readonly model: string } | undefined = slot === undefined
      ? primaryRoute
      : undefined
    let configureCall: ConfigureCall = (controls, modelInfo) => ({
      ...pickLowReasoningEffort(controls, modelInfo),
      maxTokens: maxOutputTokens,
    })
    if (slot !== undefined) {
      try {
        const resolveOptions = {
          allowPrimaryFallback,
          ...(options.budgetEstimatedTokens === undefined ? {} : { estimatedTokens: options.budgetEstimatedTokens }),
          ...(options.budgetCreditId === undefined ? {} : { creditId: options.budgetCreditId }),
        }
        const selection = await slot.resolve(primaryRoute, combinedSignal, resolveOptions)
        route = selection.route
        releaseBudget = selection.release
        configureCall = (controls, modelInfo) => {
          const configured = selection.configure(controls, modelInfo)
          return {
            ...(configured.reasoningEffort === undefined ? pickLowReasoningEffort(configured, modelInfo) : configured),
            maxTokens: maxOutputTokens,
          }
        }
      } catch (resolveError: unknown) {
        signal.throwIfAborted()
        if (isTimedOut()) {
          if (throwOnStreamError) throw new Error(timeoutMessage)
          return { status: 'timeout' }
        }
        if (isErrorCode(resolveError, 'AUXILIARY_MODEL_UNAVAILABLE')) {
          if (throwOnUnavailable) throw new Error('memory: 当前会话没有可用模型路由。')
          return { status: 'unavailable' }
        }
        if (allowPrimaryFallback && primaryRoute !== undefined) {
          logContextDebug(ctx, 'avenlo-memory: explicit primary fallback after auxiliary resolve failure: %s', resolveError)
          route = primaryRoute
        } else {
          logContextDebug(ctx, 'avenlo-memory: auxiliary model resolve failed (primary fallback disabled): %s', resolveError)
          if (throwOnStreamError) {
            throw resolveError instanceof Error ? resolveError : new Error('memory: 辅助模型路由解析失败。')
          }
          if (throwOnUnavailable) {
            throw new Error('memory: 辅助模型不可用，已阻止静默回退主对话模型。')
          }
          return { status: 'unavailable' }
        }
      }
    }
    if (route === undefined) {
      if (throwOnUnavailable) throw new Error('memory: 当前会话没有可用模型路由。')
      return { status: 'unavailable' }
    }

    const { provider, model } = route
    const bgSessionId = deriveMemoryBackgroundSessionId(purpose, agent.session.id)
    const messages = [
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] }),
    ]
    const fallbackStream = () => llm.stream({
      provider,
      model,
      sessionId: bgSessionId,
      system,
      maxTokens: maxOutputTokens,
      messages,
      signal: combinedSignal,
    })

    let text = ''
    let finishKind: string | undefined
    try {
      let stream: AsyncIterable<StreamChunk>
      if (typeof llm.prepareCall === 'function') {
        try {
          const prepared = await llm.prepareCall(
            { provider, model, maxTokens: maxOutputTokens },
            combinedSignal,
            configureCall,
          )
          markDispatched()
          stream = prepared.stream({
            ...prepared.config,
            sessionId: bgSessionId,
            system,
            messages,
            signal: combinedSignal,
          })
        } catch (prepareError: unknown) {
          signal.throwIfAborted()
          if (isErrorCode(prepareError, 'NO_ADAPTER')) {
            if (onBeforeFallback !== undefined && !onBeforeFallback()) {
              return { status: 'skipped-budget' }
            }
            markDispatched()
            stream = fallbackStream()
          } else {
            throw prepareError
          }
        }
      } else {
        markDispatched()
        stream = fallbackStream()
      }

      streamExhausted = false
      iterator = stream[Symbol.asyncIterator]()
      while (true) {
        signal.throwIfAborted()
        if (isTimedOut()) {
          if (throwOnStreamError) throw new Error(timeoutMessage)
          return { status: 'timeout' }
        }
        const step = await iterator.next()
        if (step.done) {
          streamExhausted = true
          break
        }
        const chunk = step.value
        if (chunk.type === 'text-delta') {
          text += chunk.text
          if (text.length > maxResponseChars) {
            if (overflowBehavior === 'throw') {
              streamAbort.abort(new Error(overflowMessage))
              throw new Error(overflowMessage)
            }
            break
          }
        } else if (chunk.type === 'finish') {
          finishKind = chunk.reason.kind
        }
      }
    } catch (error: unknown) {
      signal.throwIfAborted()
      if (isTimedOut()) {
        if (throwOnStreamError) throw new Error(timeoutMessage)
        return { status: 'timeout' }
      }
      if (overflowBehavior === 'throw' && error instanceof Error && error.message === overflowMessage) {
        throw error
      }
      if (isErrorCode(error, 'INVALID_PREPARED_CALL')) {
        logContextDebug(ctx, 'avenlo-memory: prepared call config mismatch: %s', {
          originSessionId: agent.session.id,
          bgSessionId,
          error,
        })
        if (throwOnStreamError) throw error
        return { status: 'config-mismatch' }
      }
      if (isAbortError(error)) {
        if (throwOnStreamError) throw error
        return { status: 'timeout' }
      }
      logContextDebug(ctx, 'avenlo-memory: bounded ephemeral stream failed: %s', {
        originSessionId: agent.session.id,
        bgSessionId,
        error,
      })
      if (throwOnStreamError) throw error
      return { status: 'error' }
    }

    if (finishKind === 'error' || finishKind === 'aborted') {
      return { status: 'error' }
    }
    const outputText = trimEphemeralText ? text.trim() : text
    if (outputText.trim().length === 0) {
      if (throwOnStreamError) throw new Error(emptyResultMessage)
      return { status: 'error' }
    }
    return { status: 'ok', text: outputText }
  } finally {
    releaseUndispatchedBudget()
    clearTimeout(timer)
    if (!streamAbort.signal.aborted) {
      streamAbort.abort(new Error('memory: background stream closed'))
    }
    if (!streamExhausted && iterator?.return !== undefined) {
      try {
        await iterator.return()
      } catch (closeError: unknown) {
        logContextDebug(ctx, 'avenlo-memory: ephemeral stream iterator close ignored: %s', closeError)
      }
    }
  }
}
