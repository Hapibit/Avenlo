import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { VoiceTokenUsageTracker } from '../src/voice-usage-emitter.ts'

describe('VoiceTokenUsageTracker', () => {
  it('records equal and varying per-response turns without dropping counts and subtracts cached tokens from input_tokens', async () => {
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
      'aliyun-webrtc',
      'Cherry',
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
      'aliyun-webrtc',
      'Cherry',
    )
    // rate_limits.updated must be ignored
    tracker.record(
      ctx,
      'rate_limits.updated',
      [{ name: 'input_tokens', value: 999 }],
      'aliyun-webrtc',
      'Cherry',
    )

    expect(recorded).toHaveLength(2)
    expect(recorded[0]).toMatchObject({
      source: 'voice',
      provider: 'aliyun-webrtc',
      model: 'Cherry',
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
})
