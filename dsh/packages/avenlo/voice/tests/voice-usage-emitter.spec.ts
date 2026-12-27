import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ALIYUN_DEFAULT_MODEL } from '../src/aliyun/protocol.ts'
import { ALIYUN_TTS_VOICE_MODEL } from '../src/aliyun/voices.ts'
import { DEFAULT_OPENAI_ASR_MODEL } from '../src/kinds.ts'
import { normalizeVoiceUsageProvider, VoiceTokenUsageTracker } from '../src/voice-usage-emitter.ts'

describe('VoiceTokenUsageTracker', () => {
  it('records equal and varying per-response turns without dropping counts, subtracts cached tokens, and records real provider/model', async () => {
    const ctx = new Context()
    const recorded: unknown[] = []
    ;(ctx as { on(event: string, cb: (payload: unknown) => void): () => void }).on(
      'avenlo/token-usage-recorded',
      (payload) => { recorded.push(payload) },
    )

    const tracker = new VoiceTokenUsageTracker()
    // Turn 1: equal response usage
    tracker.record(
      ctx,
      'session.usage.updated',
      [
        { name: 'input_tokens', value: 1_000 },
        { name: 'input_token_details.cached_tokens', value: 600 },
        { name: 'output_tokens', value: 200 },
        { name: 'total_tokens', value: 1_200 },
      ],
      'aliyun-bailian',
      ALIYUN_DEFAULT_MODEL,
    )
    // Turn 2: identical response usage must NOT be diffed away to zero!
    tracker.record(
      ctx,
      'session.usage.updated',
      [
        { name: 'input_tokens', value: 1_000 },
        { name: 'input_token_details.cached_tokens', value: 600 },
        { name: 'output_tokens', value: 200 },
        { name: 'total_tokens', value: 1_200 },
      ],
      'aliyun-bailian',
      ALIYUN_DEFAULT_MODEL,
    )
    // rate_limits.updated must be ignored
    tracker.record(
      ctx,
      'rate_limits.updated',
      [{ name: 'input_tokens', value: 999 }],
      'aliyun-bailian',
      ALIYUN_DEFAULT_MODEL,
    )

    expect(recorded).toHaveLength(2)
    expect(recorded[0]).toMatchObject({
      source: 'voice',
      provider: 'aliyun-bailian',
      model: ALIYUN_DEFAULT_MODEL,
      inputTokens: 400,
      cacheReadTokens: 600,
      outputTokens: 200,
      totalTokens: 1_200,
      callCount: 1,
      estimated: false,
    })
    expect(recorded[1]).toMatchObject({
      inputTokens: 400,
      cacheReadTokens: 600,
      outputTokens: 200,
      totalTokens: 1_200,
    })
    await ctx.fiber.dispose()
  })

  it('binds real provider and model IDs (never leaking transport names or voice names like Cherry)', async () => {
    const ctx = new Context()
    const recorded: Array<Record<string, unknown>> = []
    ;(ctx as { on(event: string, cb: (payload: Record<string, unknown>) => void): () => void }).on(
      'avenlo/token-usage-recorded',
      (payload) => { recorded.push(payload) },
    )

    expect(normalizeVoiceUsageProvider('aliyun-webrtc')).toBe('aliyun-bailian')
    expect(normalizeVoiceUsageProvider('aliyun-websocket')).toBe('aliyun-bailian')
    expect(normalizeVoiceUsageProvider('websocket')).toBe('aliyun-bailian')
    expect(normalizeVoiceUsageProvider('openai-compatible')).toBe('openai-compatible')

    const omniTracker = new VoiceTokenUsageTracker()
    omniTracker.bindProvider({ kind: 'aliyun', sessionOwned: false, model: 'qwen3-omni-flash-realtime' }, ctx)
    omniTracker.record(ctx, 'session.usage.updated', [{ name: 'input_tokens', value: 100 }, { name: 'output_tokens', value: 50 }])

    const asrTtsTracker = new VoiceTokenUsageTracker()
    asrTtsTracker.bindProvider({ kind: 'aliyun', sessionOwned: true, model: ALIYUN_TTS_VOICE_MODEL }, ctx)
    asrTtsTracker.record(ctx, 'session.usage.updated', [{ name: 'input_tokens', value: 80 }, { name: 'output_tokens', value: 20 }])

    const openAiTracker = new VoiceTokenUsageTracker()
    openAiTracker.bindProvider({ kind: 'openai-compatible', sessionOwned: true, model: DEFAULT_OPENAI_ASR_MODEL }, ctx)
    openAiTracker.record(ctx, 'session.usage.updated', [{ name: 'input_tokens', value: 60 }, { name: 'output_tokens', value: 40 }])

    expect(recorded).toHaveLength(3)
    expect(recorded[0]).toMatchObject({ source: 'voice', provider: 'aliyun-bailian', model: 'qwen3-omni-flash-realtime' })
    expect(recorded[1]).toMatchObject({ source: 'voice', provider: 'aliyun-bailian', model: ALIYUN_TTS_VOICE_MODEL })
    expect(recorded[2]).toMatchObject({ source: 'voice', provider: 'openai-compatible', model: DEFAULT_OPENAI_ASR_MODEL })
    for (const sample of recorded) {
      expect(sample.provider).not.toContain('websocket')
      expect(sample.provider).not.toContain('webrtc')
      expect(sample.model).not.toBe('Cherry')
    }
    await ctx.fiber.dispose()
  })
})
