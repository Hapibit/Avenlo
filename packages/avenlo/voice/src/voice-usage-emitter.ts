/**
 * Emit per-response local voice token usage samples into Avenlo's Cordis event bus
 * (`avenlo/token-usage-recorded`), separating cached input tokens from uncached input tokens.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { LiveUsageMetric, LiveUsageSource } from './protocol.js'

/** Per-session tracker converting `session.usage.updated` (`response.done`) frames into usage samples. */
export class VoiceTokenUsageTracker {
  /**
   * Process one per-response usage metric event and emit normalized disjoint token counts
   * to `avenlo/token-usage-recorded`.
   * @param hostCtx - Host Cordis context.
   * @param source - Live usage source (`'session.usage.updated'` vs `'rate_limits.updated'`).
   * @param metrics - Parsed metric entries from the realtime provider's `response.done` usage object.
   * @param providerName - Active voice transport/provider identifier.
   * @param voiceId - Active voice identifier.
   */
  record(
    hostCtx: Context | undefined,
    source: LiveUsageSource,
    metrics: readonly LiveUsageMetric[],
    providerName: string,
    voiceId: string,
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
    try {
      ;(hostCtx as { emit(event: string, payload: unknown): void }).emit('avenlo/token-usage-recorded', {
        source: 'voice',
        provider: providerName || 'avenlo-voice',
        model: voiceId || 'realtime-voice',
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
