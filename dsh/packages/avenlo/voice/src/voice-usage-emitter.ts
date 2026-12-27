/**
 * Emit per-response local voice token usage samples into Avenlo's Cordis event bus
 * (`avenlo/token-usage-recorded`), separating cached input tokens from uncached input tokens.
 */
import type { Context } from '@deepseek-ai/cordis'
import { resolveAliyunConfig } from './aliyun/config.js'
import { ALIYUN_DEFAULT_MODEL } from './aliyun/protocol.js'
import { ALIYUN_TTS_VOICE_MODEL } from './aliyun/voices.js'
import { DEFAULT_OPENAI_ASR_MODEL } from './kinds.js'
import type { LiveUsageMetric, LiveUsageSource } from './protocol.js'
import type { VoiceProviderSession } from './provider/types.js'
import { readStoredProviderConfig } from './settings.js'

const ALIYUN_PROVIDER_ID = 'aliyun-bailian'

/** Normalize raw voice provider or legacy transport identifiers to canonical billing provider names. */
export function normalizeVoiceUsageProvider(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? ''
  if (
    trimmed === 'aliyun'
    || trimmed === 'aliyun-bailian'
    || trimmed === 'aliyun-websocket'
    || trimmed === 'aliyun-webrtc'
    || trimmed === 'websocket'
    || trimmed === 'webrtc'
  ) {
    return ALIYUN_PROVIDER_ID
  }
  return trimmed || 'avenlo-voice'
}

/** Per-session tracker converting `session.usage.updated` (`response.done`) frames into usage samples. */
export class VoiceTokenUsageTracker {
  private boundProvider = ALIYUN_PROVIDER_ID
  private boundModel: string = ALIYUN_DEFAULT_MODEL

  /**
   * Bind the active voice provider session so usage samples record the real configured
   * provider (`aliyun-bailian` / `openai-compatible`) and real model ID rather than transport or voice names.
   * @param provider - Active voice provider session descriptor.
   */
  bindProvider(
    provider: Pick<VoiceProviderSession, 'kind' | 'sessionOwned'> & { readonly model?: string | undefined },
    hostCtx?: Context,
  ): void {
    const explicitModel = typeof provider.model === 'string' ? provider.model.trim() : ''
    const isSessionOwned = provider.sessionOwned === true
    if (provider.kind === 'openai-compatible') {
      this.boundProvider = 'openai-compatible'
      this.boundModel = explicitModel || DEFAULT_OPENAI_ASR_MODEL
    } else {
      this.boundProvider = ALIYUN_PROVIDER_ID
      this.boundModel = explicitModel || (isSessionOwned ? ALIYUN_TTS_VOICE_MODEL : resolveAliyunConfig().model)
    }
    if (explicitModel) return
    void readStoredProviderConfig().then((stored) => {
      if (provider.kind === 'openai-compatible') {
        const configured = stored.openaiAsrModel?.trim() || stored.openaiTtsModel?.trim()
        if (configured) this.boundModel = configured
        return
      }
      const configured = isSessionOwned ? stored.targetModel?.trim() : stored.model?.trim()
      if (configured) this.boundModel = configured
    }, (error: unknown) => {
      hostCtx?.logger.debug('avenlo-voice: voice usage model attribution lookup skipped: %s', error)
    })
  }

  /**
   * Process one per-response usage metric event and emit normalized disjoint token counts
   * to `avenlo/token-usage-recorded`.
   * @param hostCtx - Host Cordis context.
   * @param source - Live usage source (`'session.usage.updated'` vs `'rate_limits.updated'`).
   * @param metrics - Parsed metric entries from the realtime provider's `response.done` usage object.
   * @param providerName - Optional explicit voice provider identifier (defaults to bound provider).
   * @param modelId - Optional explicit voice model identifier (defaults to bound model).
   */
  record(
    hostCtx: Context | undefined,
    source: LiveUsageSource,
    metrics: readonly LiveUsageMetric[],
    providerName?: string,
    modelId?: string,
  ): void {
    if (source !== 'session.usage.updated' || hostCtx === undefined || metrics.length === 0) return
    let rawInput = 0
    let output = 0
    let cacheRead = 0
    let rawTotal = 0
    for (const m of metrics) {
      const val = typeof m.value === 'number' && Number.isFinite(m.value) && m.value > 0 ? Math.trunc(m.value) : 0
      if (val <= 0) continue
      const key = m.name.toLowerCase()
      if (key.includes('cached') || key.includes('cache_read')) {
        cacheRead = Math.max(cacheRead, val)
      } else if (key === 'input_tokens' || key === 'input' || key === 'prompt_tokens') {
        rawInput = Math.max(rawInput, val)
      } else if (key === 'output_tokens' || key === 'output' || key === 'completion_tokens') {
        output = Math.max(output, val)
      } else if (key === 'total_tokens' || key === 'total') {
        rawTotal = Math.max(rawTotal, val)
      }
    }
    // Realtime `input_tokens` includes `input_token_details.cached_tokens`; subtract to keep buckets disjoint.
    const uncachedInput = rawInput > 0 ? Math.max(0, rawInput - cacheRead) : 0
    const disjointSum = uncachedInput + cacheRead + output
    const totalTokens = Math.max(rawTotal, disjointSum)
    if (totalTokens <= 0) return
    const resolvedProvider = normalizeVoiceUsageProvider(providerName ?? this.boundProvider)
    const resolvedModel = modelId?.trim() || this.boundModel || ALIYUN_DEFAULT_MODEL
    try {
      ;(hostCtx as { emit(event: string, payload: unknown): void }).emit('avenlo/token-usage-recorded', {
        source: 'voice',
        provider: resolvedProvider,
        model: resolvedModel,
        inputTokens: uncachedInput,
        cacheReadTokens: cacheRead,
        outputTokens: output,
        totalTokens,
        callCount: 1,
        estimated: false,
        occurredAtMs: Date.now(),
      })
    } catch (error: unknown) {
      hostCtx.logger.debug('avenlo-voice: emit token-usage-recorded skipped: %s', error)
    }
  }
}
