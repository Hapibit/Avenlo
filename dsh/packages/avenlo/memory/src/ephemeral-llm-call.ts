/** 后台记忆整理、索引扩写与按需精排共用的有界临时模型调用管道。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {
  ConfigureCall,
  LlmCallControls,
  LlmResolvedModelInfo,
  ReasoningEffortId,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { isAbortError, isErrorCode, isPlainRecord } from './internal-helpers.ts'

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

/** 仅用于 `ctx.logger.debug` 的无强制类型转换安全调试日志辅助。 */
export function logContextDebug(ctx: Context, message: string, detail: unknown): void {
  const logger: unknown = Reflect.get(ctx, 'logger')
  if (isPlainRecord(logger) && typeof logger['debug'] === 'function') {
    Reflect.apply(logger['debug'], logger, [message, detail])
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

/** 执行有界临时模型调用：优先 `agent.tryGenerateEphemeral`，不可用时降级为 `prepareCall(pickLowReasoningEffort) -> NO_ADAPTER -> llm.stream`。 */
export async function runBoundedEphemeralLlmCall(options: {
  readonly ctx: Context
  readonly agent: Agent
  readonly prompt: string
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
  readonly onBeforeFallback?: () => boolean
}): Promise<BoundedEphemeralLlmResult> {
  const {
    ctx,
    agent,
    prompt,
    maxOutputTokens,
    maxResponseChars,
    timeoutMs,
    signal,
    allowDuringActiveTurn = false,
    requireIdleInbox = false,
    catchEphemeralError = true,
    trimEphemeralText = true,
    throwOnUnavailable = false,
    throwOnStreamError = false,
    checkBudgetBeforeAvailability = false,
    overflowBehavior = 'truncate',
    overflowMessage = 'memory: 后台整理返回内容超出字符上限。',
    timeoutMessage = 'memory: 后台整理请求超时。',
    emptyResultMessage = 'memory: 后台整理没有返回文本。',
    ephemeralFallbackLogLabel = 'avenlo-memory: ephemeral rerank/index call fallback: %s',
    onBeforeFallback,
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
  let attemptedEphemeral = false

  try {
    if (typeof agent.tryGenerateEphemeral === 'function') {
      attemptedEphemeral = true
      try {
        const res = await agent.tryGenerateEphemeral({
          prompt,
          includeSystemContext: false,
          maxOutputTokens,
          preferLowReasoning: true,
          signal: combinedSignal,
        })
        if (res.kind === 'text') {
          if (overflowBehavior === 'throw' && res.text.length > maxResponseChars) {
            throw new Error(overflowMessage)
          }
          if (!trimEphemeralText) {
            return { status: 'ok', text: res.text }
          }
          const trimmedEphemeral = res.text.trim()
          if (trimmedEphemeral.length > 0) {
            return { status: 'ok', text: trimmedEphemeral }
          }
        }
      } catch (error: unknown) {
        signal.throwIfAborted()
        if (isTimedOut()) {
          if (throwOnStreamError) throw new Error(timeoutMessage)
          return { status: 'timeout' }
        }
        if (!catchEphemeralError) throw error
        if (isAbortError(error)) return { status: 'timeout' }
        logContextDebug(ctx, ephemeralFallbackLogLabel, error)
      }
    }

    signal.throwIfAborted()
    if (isTimedOut()) {
      if (throwOnStreamError) throw new Error(timeoutMessage)
      return { status: 'timeout' }
    }

    if (checkBudgetBeforeAvailability && attemptedEphemeral && onBeforeFallback !== undefined && !onBeforeFallback()) {
      return { status: 'skipped-budget' }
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
    const { provider, model } = agent.options
    if (provider === undefined || model === undefined) {
      if (throwOnUnavailable) throw new Error('memory: 当前会话没有可用模型路由。')
      return { status: 'unavailable' }
    }

    if (!checkBudgetBeforeAvailability && attemptedEphemeral && onBeforeFallback !== undefined && !onBeforeFallback()) {
      return { status: 'skipped-budget' }
    }

    const messages = [
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] }),
    ]
    const fallbackStream = () => llm.stream({
      provider,
      model,
      sessionId: agent.session.id,
      system: '',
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
            (controls, modelInfo) => ({
              ...pickLowReasoningEffort(controls, modelInfo),
              maxTokens: maxOutputTokens,
            }),
          )
          stream = prepared.stream({
            ...prepared.config,
            sessionId: agent.session.id,
            system: '',
            messages,
            signal: combinedSignal,
          })
        } catch (prepareError: unknown) {
          signal.throwIfAborted()
          if (isErrorCode(prepareError, 'NO_ADAPTER')) stream = fallbackStream()
          else throw prepareError
        }
      } else {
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
        logContextDebug(ctx, 'avenlo-memory: prepared call config mismatch: %s', error)
        if (throwOnStreamError) throw error
        return { status: 'config-mismatch' }
      }
      if (isAbortError(error)) {
        if (throwOnStreamError) throw error
        return { status: 'timeout' }
      }
      logContextDebug(ctx, 'avenlo-memory: bounded ephemeral stream failed: %s', error)
      if (throwOnStreamError) throw error
      return { status: 'error' }
    }

    if (finishKind === 'error' || finishKind === 'aborted') {
      return { status: 'error' }
    }
    const trimmed = text.trim()
    if (trimmed.length === 0) {
      if (throwOnStreamError) throw new Error(emptyResultMessage)
      return { status: 'error' }
    }
    return { status: 'ok', text: trimmed }
  } finally {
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
