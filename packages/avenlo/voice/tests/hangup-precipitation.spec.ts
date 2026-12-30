import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LiveCallRegistry } from '../src/controller.ts'
import {
  extractVoicePrecipitationPayload,
  precipitateVoiceCallOnHangup,
} from '../src/hangup-precipitation.ts'
import { createFakeAliyunProvider, createTestAgent } from './test-doubles.ts'

async function flushMicrotasks(): Promise<void> {
  await new Promise<void>(resolve => setTimeout(resolve, 15))
}

describe('avenlo-voice post-hangup memory and oral commitment precipitation', () => {
  it('extracts meaningful exchanges and oral commitments while filtering fillers and secrets', () => {
    const payload = extractVoicePrecipitationPayload([
      { role: 'user', text: '嗯嗯' },
      { role: 'user', text: '我的 API key: sk-1234567890abcdefghijk 不要告诉别人' },
      { role: 'user', text: '明天上午九点记得提醒我提交项目周报' },
      { role: 'assistant', text: '好的，明天上午九点我准时提醒你提交周报。' },
      { role: 'user', text: '我最近在把 Rust 异步运行时从 async-std 迁到 tokio' },
      { role: 'assistant', text: '迁到 tokio 后生态和 tracing 集成会顺手很多。' },
      { role: 'user', text: '明天上午九点记得提醒我提交项目周报！' },
    ], { sessionId: 'sess-voice-1', callId: 'call-1', at: 1_765_000_000_000 })

    expect(payload).toBeDefined()
    expect(payload?.exchanges).toHaveLength(2)
    expect(payload?.exchanges[0]).toEqual({
      userText: '明天上午九点记得提醒我提交项目周报',
      replyText: '好的，明天上午九点我准时提醒你提交周报。',
      isCommitment: true,
    })
    expect(payload?.exchanges[1]).toEqual({
      userText: '我最近在把 Rust 异步运行时从 async-std 迁到 tokio',
      replyText: '迁到 tokio 后生态和 tracing 集成会顺手很多。',
      isCommitment: false,
    })
    expect(payload?.commitments).toEqual(['明天上午九点记得提醒我提交项目周报'])
  })

  it('filters multi-word fillers like "thank you" and avoids catastrophic backtracking on long repeated fillers', () => {
    const fillerOnly = extractVoicePrecipitationPayload([
      { role: 'user', text: 'thank you!' },
      { role: 'user', text: 'Thank You, okay bye' },
    ], { sessionId: 'sess-filler-en', callId: 'call-filler-en', at: 1_765_000_000_000 })
    expect(fillerOnly).toBeUndefined()

    const adversarial = `${'嗯'.repeat(160)}计划`
    const startedAt = performance.now()
    const payload = extractVoicePrecipitationPayload([
      { role: 'user', text: adversarial },
    ], { sessionId: 'sess-redos', callId: 'call-redos', at: 1_765_000_000_000 })
    const elapsedMs = performance.now() - startedAt
    expect(elapsedMs).toBeLessThan(100)
    expect(payload?.exchanges).toHaveLength(1)
    expect(payload?.exchanges[0]?.userText).toBe(adversarial)
  })

  it('safely degrades when no memory or companion service is mounted', async () => {
    const res = await precipitateVoiceCallOnHangup({
      sessionId: 'sess-empty',
      callId: 'call-empty',
      spoken: [{ role: 'user', text: '今晚记得提醒我看一下部署日志' }],
    })
    expect(res).toEqual({
      attempted: 1,
      submittedToMemory: 0,
      submittedToCompanion: 0,
      skippedReason: 'no-target-service',
    })

    const fillerOnly = await precipitateVoiceCallOnHangup({
      ctx: new Context(),
      sessionId: 'sess-filler',
      callId: 'call-filler',
      spoken: [{ role: 'user', text: '好的' }],
    })
    expect(fillerOnly.skippedReason).toBe('no-meaningful-transcript')
  })

  it('submits spoken turns asynchronously on Omni call hangup, deduplicates close(), and never blocks or throws', async () => {
    const ctx = new Context()
    const recordedCues: unknown[] = []
    let releaseSlowMemory!: () => void
    const slowGate = new Promise<void>((resolve) => { releaseSlowMemory = resolve })

    const recordEphemeralCue = vi.fn(async (payload: unknown) => {
      recordedCues.push(payload)
      if (recordedCues.length === 1) {
        await slowGate
        throw new Error('simulated transient memory error')
      }
      return undefined
    })
    const recordVoiceCommitment = vi.fn(async () => {
      throw new Error('simulated companion failure')
    })
    ctx.provide('avenloMemoryConsolidate' as never, { recordEphemeralCue } as never)
    ctx.provide('avenloCompanion' as never, { recordVoiceCommitment } as never)

    const settled = vi.fn()
    const { agent } = createTestAgent('sess-omni-hangup')
    const { provider, getEvents } = createFakeAliyunProvider()
    const registry = new LiveCallRegistry(() => agent, {
      ctx,
      aliyun: provider,
      onCallTranscriptSettled: settled,
    })

    const handle = await registry.start({ sessionId: 'sess-omni-hangup' })
    const events = getEvents()!
    events.onEvent({ type: 'session.started', session: { id: 'fixture-call' } })
    events.onEvent({
      type: 'turn.done',
      turn: { role: 'user', transcript: '明天下午记得提醒我给测试环境续期证书' },
    })
    events.onEvent({
      type: 'turn.done',
      turn: { role: 'user', transcript: '以后技术文档默认用中文写，代码标识符保留英文' },
    })

    // Hangup must resolve immediately even while memory cue persistence is still pending!
    await handle.close()
    // Second close must be idempotent and never trigger duplicate precipitation.
    await handle.close()
    await flushMicrotasks()
    expect(recordEphemeralCue).toHaveBeenCalledTimes(1)

    releaseSlowMemory()
    await vi.waitFor(() => {
      expect(recordEphemeralCue).toHaveBeenCalledTimes(2)
      expect(recordVoiceCommitment).toHaveBeenCalledTimes(1)
      expect(settled).toHaveBeenCalledTimes(1)
    })

    expect(recordedCues[0]).toMatchObject({
      petId: 'voice',
      sessionId: 'sess-omni-hangup',
      userText: '明天下午记得提醒我给测试环境续期证书',
    })
    expect(recordedCues[1]).toMatchObject({
      petId: 'voice',
      sessionId: 'sess-omni-hangup',
      userText: '以后技术文档默认用中文写，代码标识符保留英文',
    })
    await ctx.fiber.dispose()
  })

  it('skips duplicate recordEphemeralCue for sessionOwned (voice-final) turns emitted to live session while preserving settled payload & empty-call safety', async () => {
    const ctx = new Context()
    const recordEphemeralCue = vi.fn(async () => undefined)
    ctx.provide('avenloMemoryConsolidate' as never, { recordEphemeralCue } as never)
    const settled = vi.fn()

    const { agent } = createTestAgent('sess-owned-hangup')
    const { provider, getEvents } = createFakeAliyunProvider({ sessionOwned: true })
    const registry = new LiveCallRegistry(() => agent, {
      ctx,
      aliyun: provider,
      turnSettleMs: 0,
      turnContinuationMs: 0,
      onCallTranscriptSettled: settled,
    })

    const handle = await registry.start({ sessionId: 'sess-owned-hangup' })
    const events = getEvents()!
    events.onEvent({ type: 'session.started', session: { id: 'fixture-call' } })
    events.onFinalTranscript?.('owned-u-1', '周末我们约好一起重构记忆检索模块')
    await flushMicrotasks()
    await handle.close()

    await vi.waitFor(() => {
      expect(settled).toHaveBeenCalledTimes(1)
    })
    expect(settled.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 'sess-owned-hangup',
      commitments: ['周末我们约好一起重构记忆检索模块'],
      exchanges: [expect.objectContaining({
        userText: '周末我们约好一起重构记忆检索模块',
        emittedToSession: true,
      })],
    })
    expect(recordEphemeralCue).not.toHaveBeenCalled()

    // A call with zero spoken transcripts safely skips without calling memory.
    recordEphemeralCue.mockClear()
    const emptyHandle = await registry.start({ sessionId: 'sess-owned-hangup' })
    await emptyHandle.close()
    await flushMicrotasks()
    expect(recordEphemeralCue).not.toHaveBeenCalled()

    await ctx.fiber.dispose()
  })

  it('Audit #09: deduplicates emittedToSession turns, skips Omni verified-ASR delegations, forwards Omni small talk once, and stays idempotent on replay', async () => {
    const ctx = new Context()
    const recordEphemeralCue = vi.fn(async () => undefined)
    const recordVoiceCommitment = vi.fn(async () => undefined)
    ctx.provide('avenloMemoryConsolidate' as never, { recordEphemeralCue } as never)
    ctx.provide('avenloCompanion' as never, { recordVoiceCommitment } as never)
    const settled = vi.fn()

    const firstRes = await precipitateVoiceCallOnHangup({
      ctx,
      sessionId: 'sess-audit09',
      callId: 'call-audit09-replay',
      at: 1_765_000_000_123,
      spoken: [
        { role: 'user', text: '明天记得提醒我更新安全证书', emittedToSession: true, utteranceId: 'utt-1' },
        { role: 'assistant', text: '好的，我记下了。' },
        { role: 'user', text: '顺便说一下我平时更喜欢浅烘耶加雪菲咖啡', utteranceId: 'utt-2' },
        { role: 'assistant', text: '浅烘的果酸和花香会很明显。' },
      ],
      onSettled: settled,
    })

    expect(firstRes).toEqual({ attempted: 2, submittedToMemory: 1, submittedToCompanion: 1 })
    expect(recordEphemeralCue).toHaveBeenCalledTimes(1)
    expect(recordEphemeralCue).toHaveBeenCalledWith(expect.objectContaining({
      petId: 'voice',
      userText: '顺便说一下我平时更喜欢浅烘耶加雪菲咖啡',
    }))
    expect(recordVoiceCommitment).toHaveBeenCalledTimes(1)
    expect(settled).toHaveBeenCalledTimes(1)

    // Replaying the exact same callId must be idempotent and never resubmit to recordEphemeralCue
    recordEphemeralCue.mockClear()
    const replayRes = await precipitateVoiceCallOnHangup({
      ctx,
      sessionId: 'sess-audit09',
      callId: 'call-audit09-replay',
      at: 1_765_000_000_123,
      spoken: [
        { role: 'user', text: '顺便说一下我平时更喜欢浅烘耶加雪菲咖啡', utteranceId: 'utt-2' },
      ],
    })
    expect(replayRes.submittedToMemory).toBe(0)
    expect(recordEphemeralCue).not.toHaveBeenCalled()

    // Omni mode: verified ASR turn dispatched to session must NOT duplicate into recordEphemeralCue,
    // while Omni-only greeting/small-talk turn still precipitates once.
    recordEphemeralCue.mockClear()
    const { agent } = createTestAgent('sess-omni-dedup')
    const { provider, getEvents } = createFakeAliyunProvider({ sessionOwned: false })
    const registry = new LiveCallRegistry(() => agent, {
      ctx,
      aliyun: provider,
      turnSettleMs: 0,
      turnContinuationMs: 0,
    })
    const handle = await registry.start({ sessionId: 'sess-omni-dedup' })
    const events = getEvents()!
    events.onEvent({ type: 'session.started', session: { id: 'fixture-call' } })
    events.onFinalTranscript?.('omni-delegated-1', '请帮我排查下刚刚那个构建失败的日志原因')
    events.onEvent({
      type: 'turn.done',
      turn: { role: 'user', transcript: '顺便聊聊我周末打算去郊区爬山看日出' },
    })
    await flushMicrotasks()
    await handle.close()

    await vi.waitFor(() => {
      expect(recordEphemeralCue).toHaveBeenCalledTimes(1)
    })
    expect(recordEphemeralCue).toHaveBeenCalledWith(expect.objectContaining({
      petId: 'voice',
      userText: '顺便聊聊我周末打算去郊区爬山看日出',
    }))

    await ctx.fiber.dispose()
  })

  it('invokes only public avenloMemoryConsolidate.recordEphemeralCue and avenloCompanion.recordVoiceCommitment without legacy duck-typed fallbacks', async () => {
    const ctx = new Context()
    const recordVoicePromise = vi.fn(async () => true)
    const legacyRecordCue = vi.fn(async () => undefined)
    ctx.provide('avenloCompanion' as never, { recordVoicePromise } as never)
    ctx.provide('avenloMemory' as never, { recordEphemeralCue: legacyRecordCue, recordCue: legacyRecordCue } as never)

    const res = await precipitateVoiceCallOnHangup({
      ctx,
      sessionId: 'sess-no-internal-fallback',
      callId: 'call-no-internal-fallback',
      spoken: [{ role: 'user', text: '明天记得提醒我更新服务器证书' }],
    })
    expect(recordVoicePromise).not.toHaveBeenCalled()
    expect(legacyRecordCue).not.toHaveBeenCalled()
    expect(res).toEqual({
      attempted: 1,
      submittedToMemory: 0,
      submittedToCompanion: 0,
      skippedReason: 'no-target-service',
    })
    await ctx.fiber.dispose()
  })

  it('extracts natural spoken promises and scopes negation per clause', () => {
    const cases: ReadonlyArray<readonly [string, boolean]> = [
      ['我明天把报告写完', true],
      ['这周一定早睡', true],
      ['这周一定把报告写完', true],
      ['明天我一定去跑步', true],
      ['今天一定去健身房', true],
      ['我答应你明天写完，不一定能早起', true],
      ['我答应你明天写完，不保证能早起', true],
      ['今天一定不去', false],
      ['我今天不一定早起', false],
      ['今天天气一定不错', false],
      ['明天天气不错', false],
    ]
    for (const [text, expected] of cases) {
      const payload = extractVoicePrecipitationPayload(
        [{ role: 'user', text }],
        { sessionId: 'sess-promise', callId: `call-${text}`, at: 1_765_000_000_000 },
      )
      expect(payload?.exchanges[0]?.isCommitment, text).toBe(expected)
      expect(payload?.commitments, text).toEqual(expected ? [text] : [])
    }
  })

  it('does not poison dedupe keys when recordEphemeralCue rejects transiently', async () => {
    const ctx = new Context()
    let calls = 0
    const recordEphemeralCue = vi.fn(async () => {
      calls += 1
      if (calls === 1) throw new Error('transient sqlite busy')
      return undefined
    })
    ctx.provide('avenloMemoryConsolidate' as never, { recordEphemeralCue } as never)

    const first = await precipitateVoiceCallOnHangup({
      ctx,
      sessionId: 'sess-retry-precip',
      callId: 'call-retry-precip',
      spoken: [{ role: 'user', text: '我平时喜欢喝冰美式不加糖', utteranceId: 'utt-r1' }],
    })
    expect(first.submittedToMemory).toBe(0)
    expect(recordEphemeralCue).toHaveBeenCalledTimes(1)

    const second = await precipitateVoiceCallOnHangup({
      ctx,
      sessionId: 'sess-retry-precip',
      callId: 'call-retry-precip',
      spoken: [{ role: 'user', text: '我平时喜欢喝冰美式不加糖', utteranceId: 'utt-r1' }],
    })
    expect(second.submittedToMemory).toBe(1)
    expect(recordEphemeralCue).toHaveBeenCalledTimes(2)

    const third = await precipitateVoiceCallOnHangup({
      ctx,
      sessionId: 'sess-retry-precip',
      callId: 'call-retry-precip',
      spoken: [{ role: 'user', text: '我平时喜欢喝冰美式不加糖', utteranceId: 'utt-r1' }],
    })
    expect(third.submittedToMemory).toBe(0)
    expect(recordEphemeralCue).toHaveBeenCalledTimes(2)
    await ctx.fiber.dispose()
  })
})
