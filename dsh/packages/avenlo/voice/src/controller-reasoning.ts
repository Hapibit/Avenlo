/**
 * Call-scoped reasoning effort downgrade and post-call restoration helpers for `sessionOwned` voice sessions.
 * @module @deepseek-ai/dsh-avenlo-voice/src/controller-reasoning
 */

import type { Context } from '@deepseek-ai/cordis'
import type {
  Agent,
  ModelSelection,
  PreStepDecision,
  PreStepEffortDecision,
  StepEffortOverride,
} from '@deepseek-ai/dsh-agent'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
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
const SKYDIVE_FAST_REASONING_EFFORTS = ['minimal', 'low', 'off', 'none'] as const
const THINKING_OFF_EFFORTS: ReadonlySet<string> = new Set(['off', 'none'])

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

/** Pre-step decision union carrying optional non-deprecated `ephemeralEffort` overrides. */
export type VoicePreStepDecision =
  | Extract<PreStepDecision, { kind: 'reject' }>
  | PreStepEffortDecision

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

/**
 * Resolve whether a live Skydive call should switch the root agent's model selection to
 * `avenlo-aliyun-omni / qwen3.8-omni-flash` before step preparation (0.4 route lock requires
 * `agent.model.select()` rather than mutating provider/model inside `agent/request`).
 */
export async function resolveSkydiveOmniModelSelection(options: {
  readonly hostCtx: Context | undefined
  readonly agent: Agent
  readonly sessionId: string
  readonly isClosed: () => boolean
  readonly signal: AbortSignal
  readonly fallbackRoute?: { readonly provider: string; readonly model: string }
}): Promise<{ readonly provider: string; readonly model: string } | undefined> {
  if (options.isClosed() || options.agent.session.id !== options.sessionId) return undefined
  const llm = (typeof options.hostCtx?.get === 'function' ? options.hostCtx.get('llm') : undefined)
    ?? (typeof options.agent.ctx.get === 'function' ? options.agent.ctx.get('llm') : undefined)
  if (
    llm === undefined
    || typeof llm.listProviders !== 'function'
    || !llm.listProviders().some(item => item.id === SKYDIVE_OMNI_LLM_PROVIDER)
  ) {
    return undefined
  }
  const configCtx = options.hostCtx ?? options.agent.ctx
  const fallbackProvider = options.fallbackRoute?.provider ?? 'unknown'
  const fallbackModel = options.fallbackRoute?.model ?? 'unknown'
  try {
    const aliyunConfig = await resolveAliyunConfigFor(configCtx)
    if (options.isClosed()) return undefined
    options.signal.throwIfAborted()
    if (canUseSkydiveOmniLlmConfig(aliyunConfig)) {
      return { provider: SKYDIVE_OMNI_LLM_PROVIDER, model: SKYDIVE_OMNI_LLM_DEFAULT_MODEL }
    }
    console.warn(
      '[avenlo-voice] Skydive Omni LLM unavailable (%s); falling back to %s/%s',
      describeUnavailableOmniConfig(aliyunConfig),
      fallbackProvider,
      fallbackModel,
    )
    return undefined
  } catch (error: unknown) {
    options.signal.throwIfAborted()
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    console.warn(
      '[avenlo-voice] Skydive Omni LLM routing failed (%s); falling back to %s/%s',
      redactSecrets(detail),
      fallbackProvider,
      fallbackModel,
    )
    return undefined
  }
}

/**
 * Lower reasoning effort during an active `sessionOwned` or Skydive voice call via
 * non-deprecated `agent/pre-step` `ephemeralEffort` (including clamping elevated
 * upstream `ephemeralEffort` overrides and single-step downgrade to `'off'`).
 */
export async function resolveCallReasoningDowngrade(options: {
  readonly hostCtx: Context | undefined
  readonly agent: Agent
  readonly sessionId: string
  readonly skydive?: boolean
  readonly isClosed: () => boolean
  readonly turn: number
  readonly step: number
  readonly modelSelection: Readonly<ModelSelection>
  readonly signal: AbortSignal
  readonly decision: VoicePreStepDecision
}): Promise<VoicePreStepDecision> {
  const { decision, modelSelection, signal } = options
  if (
    decision.kind !== 'enter'
    || options.isClosed()
    || options.agent.session.id !== options.sessionId
    || !modelSelection.provider
    || !modelSelection.model
  ) {
    return decision
  }
  const llm = (typeof options.hostCtx?.get === 'function' ? options.hostCtx.get('llm') : undefined)
    ?? (typeof options.agent.ctx.get === 'function' ? options.agent.ctx.get('llm') : undefined)
  if (llm === undefined) return decision
  if (options.skydive === true && modelSelection.provider !== SKYDIVE_OMNI_LLM_PROVIDER) {
    await resolveSkydiveOmniModelSelection({
      hostCtx: options.hostCtx,
      agent: options.agent,
      sessionId: options.sessionId,
      isClosed: options.isClosed,
      signal,
      fallbackRoute: { provider: modelSelection.provider, model: modelSelection.model },
    })
  }
  if (typeof llm.resolveModelInfo !== 'function') return decision
  try {
    const modelInfo = await llm.resolveModelInfo(modelSelection.provider, modelSelection.model, signal)
    if (options.isClosed()) return decision
    signal.throwIfAborted()
    const efforts = modelInfo.reasoning?.efforts
    if (!efforts?.length) return decision

    let upstreamOverride: StepEffortOverride | undefined
    const hadResolver = typeof decision.ephemeralEffort === 'function'
    if (typeof decision.ephemeralEffort === 'function') {
      upstreamOverride = await decision.ephemeralEffort({
        agent: options.agent,
        turn: options.turn,
        step: options.step,
        modelSelection,
        signal,
      })
      if (options.isClosed()) return decision
      signal.throwIfAborted()
    } else {
      upstreamOverride = decision.ephemeralEffort
    }

    const withoutEphemeral = (): VoicePreStepDecision => {
      const { ephemeralEffort: _dropped, ...rest } = decision
      return rest
    }
    const passthroughDecision: VoicePreStepDecision = hadResolver
      ? (upstreamOverride === undefined ? withoutEphemeral() : { ...decision, ephemeralEffort: upstreamOverride })
      : decision

    const baselineEffort = modelSelection.reasoningEffort ?? modelInfo.reasoning?.defaultEffort
    if (baselineEffort !== undefined && THINKING_OFF_EFFORTS.has(String(baselineEffort))) {
      return upstreamOverride === undefined ? passthroughDecision : withoutEphemeral()
    }

    const effectiveEffort = upstreamOverride?.effort ?? baselineEffort
    if (effectiveEffort !== undefined && THINKING_OFF_EFFORTS.has(String(effectiveEffort))) {
      return passthroughDecision
    }

    const preferredOrder = options.skydive === true ? SKYDIVE_FAST_REASONING_EFFORTS : LOW_VOICE_REASONING_EFFORTS
    const currentIsThinkingOn = effectiveEffort !== undefined
    const ids = efforts.map(item => item.id).filter((id): id is ReasoningEffortId => typeof id === 'string' && id.length > 0)
    const candidateOrder = currentIsThinkingOn
      ? preferredOrder.filter(effort => !THINKING_OFF_EFFORTS.has(effort))
      : preferredOrder
    const match = (candidateOrder.map(preferred => ids.find(id => String(id) === preferred)).find(Boolean))
      ?? (preferredOrder.map(preferred => ids.find(id => String(id) === preferred)).find(Boolean))
    if (match === undefined) return passthroughDecision

    if (effectiveEffort !== undefined) {
      if (options.skydive === true) {
        const curRank = preferredOrder.findIndex(effort => effort === String(effectiveEffort))
        const matchRank = preferredOrder.findIndex(effort => effort === String(match))
        if (curRank !== -1 && curRank <= matchRank) return passthroughDecision
      } else if (LOW_VOICE_REASONING_EFFORTS.some(effort => effort === String(effectiveEffort))) {
        return passthroughDecision
      }
    }

    return {
      ...decision,
      ephemeralEffort: {
        effort: match,
        reason: options.skydive === true ? 'skydive-low-latency' : 'voice-call-low-latency',
        preserveExplicitEffort: false,
      },
    }
  } catch {
    signal.throwIfAborted()
    return decision
  }
}
