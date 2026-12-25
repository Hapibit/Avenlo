/**
 * Call-scoped reasoning effort downgrade and post-call restoration helpers for `sessionOwned` voice sessions.
 * @module @deepseek-ai/dsh-avenlo-voice/src/controller-reasoning
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { LlmCallConfig, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { AliyunConfig } from './aliyun/config.js'
import {
  aliyunWorkspaceChatCompletionsUrl,
  canUseSkydiveOmniLlmConfig,
  SKYDIVE_OMNI_LLM_DEFAULT_MODEL,
  SKYDIVE_OMNI_LLM_PROVIDER,
} from './aliyun/skydive-omni-llm-adapter.js'
import { redactSecrets } from './host-utils.js'
import { resolveAliyunConfigFor } from './settings.js'

const LOW_VOICE_REASONING_EFFORTS = ['low', 'minimal', 'off', 'none'] as const
const SKYDIVE_FAST_REASONING_EFFORTS = ['off', 'none', 'minimal', 'low'] as const

function describeUnavailableOmniConfig(config: AliyunConfig | undefined): string {
  if (config === undefined) return 'Aliyun config unavailable'
  if (config.apiKey.trim().length === 0) return 'missing Aliyun API key'
  try {
    aliyunWorkspaceChatCompletionsUrl(config.baseUrl)
    return 'Aliyun Omni config unusable'
  } catch (error: unknown) {
    return error instanceof Error ? error.message : 'invalid Aliyun workspace endpoint'
  }
}

/** Snapshot of pre-call model/reasoning settings recorded before overriding a call. */
export interface DowngradedReasoningBaseline {
  readonly provider: string
  readonly model: string
  readonly explicitEffort: ReasoningEffortId | undefined
  readonly effectiveEffort: ReasoningEffortId | undefined
  readonly loweredEffort: ReasoningEffortId | undefined
  readonly activeProvider?: string
  readonly activeModel?: string
  headerRewritten: boolean
}

interface PendingReasoningRestore {
  readonly baseline: DowngradedReasoningBaseline
  readonly dispose: () => void
}

/** Pending post-hangup reasoning effort restorations keyed by root Agent. */
export const pendingReasoningRestores = new WeakMap<Agent, PendingReasoningRestore>()

/** Check whether a request header matches a downgraded or Skydive-routed call baseline. */
export function matchesBaselineHeader(
  header: ReturnType<Session['requestHeader']>,
  baseline: DowngradedReasoningBaseline,
): boolean {
  const expectedProvider = baseline.activeProvider ?? baseline.provider
  const expectedModel = baseline.activeModel ?? baseline.model
  return header !== undefined
    && header.config.provider === expectedProvider
    && header.config.model === expectedModel
    && header.config.reasoningEffort === baseline.loweredEffort
}

/** Safely read the latest request header from an Agent session when supported. */
export function readRequestHeader(agent: Agent): ReturnType<Session['requestHeader']> {
  return typeof agent.session.requestHeader === 'function' ? agent.session.requestHeader() : undefined
}

function buildReasoningBaselineSnapshot(
  agent: Agent,
  config: { readonly provider: string; readonly model: string; readonly reasoningEffort?: ReasoningEffortId | undefined },
  override: {
    readonly loweredEffort: ReasoningEffortId | undefined
    readonly defaultEffort?: ReasoningEffortId | undefined
    readonly activeProvider?: string
    readonly activeModel?: string
  },
): DowngradedReasoningBaseline {
  const priorHeader = readRequestHeader(agent)
  const priorMatchesRoute = priorHeader !== undefined
    && priorHeader.config.provider === config.provider && priorHeader.config.model === config.model
  const explicitEffort = config.reasoningEffort !== undefined
    ? config.reasoningEffort
    : priorMatchesRoute && priorHeader.adapterDefaults?.reasoningEffort !== true
      ? priorHeader.config.reasoningEffort
      : undefined
  const priorEffort = priorMatchesRoute ? priorHeader.config.reasoningEffort : undefined
  return {
    provider: config.provider,
    model: config.model,
    explicitEffort,
    effectiveEffort: explicitEffort ?? priorEffort ?? override.defaultEffort,
    loweredEffort: override.loweredEffort,
    ...(override.activeProvider === undefined ? {} : { activeProvider: override.activeProvider }),
    ...(override.activeModel === undefined ? {} : { activeModel: override.activeModel }),
    headerRewritten: false,
  }
}

/** Update call-scoped reasoning downgrade baseline on `model/selection` or `request/header` session events. */
export function trackCallReasoningSessionEvent(
  event: SessionEvent,
  baseline: DowngradedReasoningBaseline | undefined,
  onUserSelectionChanged: () => void,
  onClearBaseline: () => void,
): boolean {
  if (event.type === 'model/selection') {
    onUserSelectionChanged()
    onClearBaseline()
    return true
  }
  if (event.type === 'request/header') {
    if (baseline !== undefined) {
      const { provider, model, reasoningEffort } = event.data.header.config
      const expectedProvider = baseline.activeProvider ?? baseline.provider
      const expectedModel = baseline.activeModel ?? baseline.model
      if (provider === expectedProvider && model === expectedModel && reasoningEffort === baseline.loweredEffort) {
        baseline.headerRewritten = true
      } else if (provider !== expectedProvider || model !== expectedModel) {
        onClearBaseline()
      }
    }
    return true
  }
  return false
}

/** Lower reasoning effort during an active `sessionOwned` or Skydive voice call when supported by the model. */
export async function resolveCallReasoningDowngrade(options: {
  readonly hostCtx: Context | undefined
  readonly agent: Agent
  readonly sessionId: string
  readonly skydive?: boolean
  readonly isClosed: () => boolean
  readonly userChanged: () => boolean
  readonly getBaseline: () => DowngradedReasoningBaseline | undefined
  readonly setBaseline: (next: DowngradedReasoningBaseline) => void
  readonly signal: AbortSignal
  readonly config: LlmCallConfig
}): Promise<LlmCallConfig> {
  const { config, signal } = options
  if (options.isClosed() || options.agent.session.id !== options.sessionId || !config.provider || !config.model) {
    return config
  }
  const llm = (typeof options.hostCtx?.get === 'function' ? options.hostCtx.get('llm') : undefined)
    ?? (typeof options.agent.ctx.get === 'function' ? options.agent.ctx.get('llm') : undefined)
  if (llm === undefined) return config
  if (
    options.skydive === true
    && typeof llm.listProviders === 'function'
    && llm.listProviders().some(item => item.id === SKYDIVE_OMNI_LLM_PROVIDER)
  ) {
    const configCtx = options.hostCtx ?? options.agent.ctx
    try {
      const aliyunConfig = await resolveAliyunConfigFor(configCtx)
      if (options.isClosed()) return config
      signal.throwIfAborted()
      if (canUseSkydiveOmniLlmConfig(aliyunConfig)) {
        const targetModel = SKYDIVE_OMNI_LLM_DEFAULT_MODEL
        if (
          !options.userChanged()
          && options.getBaseline() === undefined
          && (config.provider !== SKYDIVE_OMNI_LLM_PROVIDER
            || config.model !== targetModel
            || config.reasoningEffort !== undefined)
        ) {
          options.setBaseline(buildReasoningBaselineSnapshot(
            options.agent,
            { provider: config.provider, model: config.model, reasoningEffort: config.reasoningEffort },
            { loweredEffort: undefined, activeProvider: SKYDIVE_OMNI_LLM_PROVIDER, activeModel: targetModel },
          ))
        }
        const { reasoningEffort: _droppedEffort, ...withoutEffort } = config
        return { ...withoutEffort, provider: SKYDIVE_OMNI_LLM_PROVIDER, model: targetModel }
      }
      console.warn(
        '[avenlo-voice] Skydive Omni LLM unavailable (%s); falling back to %s/%s',
        describeUnavailableOmniConfig(aliyunConfig),
        config.provider,
        config.model,
      )
    } catch (error: unknown) {
      signal.throwIfAborted()
      const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      console.warn(
        '[avenlo-voice] Skydive Omni LLM routing failed (%s); falling back to %s/%s',
        redactSecrets(detail),
        config.provider,
        config.model,
      )
    }
  }
  if (typeof llm.resolveModelInfo !== 'function') return config
  try {
    const modelInfo = await llm.resolveModelInfo(config.provider, config.model, signal)
    if (options.isClosed()) return config
    signal.throwIfAborted()
    const efforts = modelInfo.reasoning?.efforts
    if (!efforts?.length) return config
    const preferredOrder = options.skydive === true ? SKYDIVE_FAST_REASONING_EFFORTS : LOW_VOICE_REASONING_EFFORTS
    const currentEffort = config.reasoningEffort ?? modelInfo.reasoning?.defaultEffort
    const ids = efforts.map(item => item.id).filter((id): id is ReasoningEffortId => typeof id === 'string' && id.length > 0)
    const match = preferredOrder.map(preferred => ids.find(id => String(id) === preferred)).find(Boolean)
    if (match === undefined) return config
    if (currentEffort !== undefined) {
      if (options.skydive === true) {
        const curRank = preferredOrder.findIndex(effort => effort === String(currentEffort))
        const matchRank = preferredOrder.findIndex(effort => effort === String(match))
        if (curRank !== -1 && curRank <= matchRank) return config
      } else if (LOW_VOICE_REASONING_EFFORTS.some(effort => effort === String(currentEffort))) {
        return config
      }
    }
    if (!options.userChanged() && options.getBaseline() === undefined) {
      options.setBaseline(buildReasoningBaselineSnapshot(
        options.agent,
        { provider: config.provider, model: config.model, reasoningEffort: config.reasoningEffort },
        { loweredEffort: match, defaultEffort: modelInfo.reasoning?.defaultEffort },
      ))
    }
    return { ...config, reasoningEffort: match }
  } catch {
    signal.throwIfAborted()
    return config
  }
}

/** Restore the pre-call reasoning effort after a `sessionOwned` voice call hangs up. */
export function installPendingReasoningRestore(agent: Agent, baseline: DowngradedReasoningBaseline): void {
  pendingReasoningRestores.get(agent)?.dispose()
  const payload = {
    provider: baseline.provider,
    model: baseline.model,
    ...(baseline.explicitEffort === undefined ? {} : { reasoningEffort: String(baseline.explicitEffort) }),
  }
  let deferredAppend = false
  if (typeof agent.session.append === 'function') {
    try {
      agent.session.append('model/selection', payload)
    } catch (error) {
      // May be reentrant inside an active session/event publication; retry on a microtask.
      deferredAppend = true
      agent.ctx.logger.debug('[avenlo-voice] sync restore reasoning effort deferred: %s', error)
    }
  }
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    if (pendingReasoningRestores.get(agent) === entry) pendingReasoningRestores.delete(agent)
    offRequest()
    offSessionEvent()
    offDisposed()
  }
  const offRequest = agent.ctx.on('agent/request', async ({ agent: reqAgent }, next): Promise<LlmCallConfig> => {
    const config = await next()
    if (disposed || reqAgent !== agent) return config
    const expectedProvider = baseline.activeProvider ?? baseline.provider
    const expectedModel = baseline.activeModel ?? baseline.model
    if (config.provider !== expectedProvider || config.model !== expectedModel) {
      dispose()
      return config
    }
    if (config.reasoningEffort !== baseline.loweredEffort) return config
    const restoredBase: LlmCallConfig = { ...config, provider: baseline.provider, model: baseline.model }
    if (baseline.explicitEffort !== undefined) return { ...restoredBase, reasoningEffort: baseline.explicitEffort }
    const { reasoningEffort: _lowered, ...withoutLoweredEffort } = restoredBase
    return withoutLoweredEffort
  }, { prepend: true })
  let restoringSelfAppend = false
  const offSessionEvent = agent.ctx.on('session/event', (session: Session, event: SessionEvent) => {
    if (disposed || session.id !== agent.session.id || restoringSelfAppend) return
    const mismatch = event.type === 'request/header' && !matchesBaselineHeader({ config: event.data.header.config }, baseline)
    if (event.type === 'model/selection' || mismatch) dispose()
  })
  const offDisposed = agent.ctx.on('agent/disposed', ({ agent: disposedAgent }) => {
    if (disposedAgent === agent) dispose()
  })
  const entry: PendingReasoningRestore = { baseline, dispose }
  pendingReasoningRestores.set(agent, entry)
  if (deferredAppend && typeof agent.session.append === 'function') {
    queueMicrotask(() => {
      if (disposed || pendingReasoningRestores.get(agent) !== entry) return
      restoringSelfAppend = true
      try {
        agent.session.append('model/selection', payload)
      } catch (error) {
        // Session may already be disposed during teardown.
        agent.ctx.logger.debug('[avenlo-voice] restore reasoning effort skipped: %s', error)
      } finally {
        restoringSelfAppend = false
      }
    })
  }
}
