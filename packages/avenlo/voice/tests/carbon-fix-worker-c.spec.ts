import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { buildAliyunSessionUpdate } from '../src/aliyun/protocol.js'
import { SkydiveOmniLlmAdapter } from '../src/aliyun/skydive-omni-llm-adapter.js'
import { AliyunToolCallTracker } from '../src/aliyun/skydive-tool-calls.js'
import {
  createRecentConversationSnapshotCache,
  isSessionIncognito,
  renderCompanionContext,
  renderMemoryContext,
  renderRecentConversationContext,
  renderSkydiveCompanionPersona,
} from '../src/companion-context.js'
import { WORKER_HANDOFF_PREFACE } from '../src/handoff.js'
import {
  extractVoicePrecipitationPayload,
  precipitateVoiceCallOnHangup,
} from '../src/hangup-precipitation.js'
import { registerVoiceHangupTool } from '../src/hangup-tool.js'
import { SkydiveOmniBrain } from '../src/skydive-omni-brain.js'
import { toSkydiveQuickActionReflex } from '../src/skydive-reflex.js'
import { UtteranceLifecycleMachine } from '../src/utterance-lifecycle.js'

describe('voice Carbon-Fix Worker C regressions', () => {
  it('Tool P0-3: loosens structured quick-action target filters, case-folds keys, adds additionalProperties:false, and escalates non-destructive fallbacks', async () => {
    expect(toSkydiveQuickActionReflex('{"action":"click","name":"点歌"}')).toEqual({ kind: 'click', name: '点歌', label: '点歌' })
    expect(toSkydiveQuickActionReflex('{"action":"click","name":"Settings - Network & Internet Settings"}')?.kind).toBe('click')
    expect(toSkydiveQuickActionReflex('{"action":"click","name":"这个"}')).toBeUndefined()
    expect(toSkydiveQuickActionReflex('{"action":"open","name":"浏览器"}')).toBeUndefined()
    expect(toSkydiveQuickActionReflex('{"action":"key","key":"arrowup"}')).toEqual({ kind: 'key', key: 'ArrowUp', label: '上' })

    const update = buildAliyunSessionUpdate({ skydive: true, instructions: 'sys' }) as {
      session: {
        tools: Array<{
          function: {
            name: string
            parameters: {
              additionalProperties?: boolean
              properties?: Record<string, { description?: string }>
            }
          }
        }>
      }
    }
    const quick = update.session.tools.find(t => t.function.name === 'desktop_quick_action')
    expect(quick?.function.parameters.additionalProperties).toBe(false)
    for (const key of ['action', 'key', 'direction', 'name']) {
      expect(quick?.function.parameters.properties?.[key]?.description?.trim().length ?? 0).toBeGreaterThan(0)
    }

    const hostCtx = new Context()
    const lifecycle = new UtteranceLifecycleMachine()
    lifecycle.recordSpeechOrder('u-esc')
    lifecycle.markVerifiedSpeech('u-esc')
    const dispatchOmniTask = vi.fn()
    const brain = new SkydiveOmniBrain({
      sessionId: 's-esc', hostCtx, lifecycle,
      isTerminated: () => false, isInputInactive: () => false, isHangupPending: () => false,
      bumpSeq: () => 1, dispatchOmniTask,
    })
    brain.onVerifiedFinal('u-esc', '打开浏览器', {
      liveId: 'l1', trace: { traceId: 't1', createdAt: 1, input: '打开浏览器' } as never,
    } as never)
    const fallbackRes = await brain.handleToolCall({
      callId: 'c-browser', name: 'desktop_quick_action', args: '{"action":"open","name":"浏览器"}', speechItemId: 'u-esc',
    })
    expect(JSON.parse(fallbackRes.output)).toEqual({ status: 'escalated' })
    expect(dispatchOmniTask).toHaveBeenCalledTimes(1)
    await hostCtx.fiber.dispose()
  })

  it('Tool P2-3 & Prompt P1-2: parses voice_end_call reason cleanly and avoids duplicating system prompts in SkydiveOmniLlmAdapter', async () => {
    const tracker = new AliyunToolCallTracker()
    const onEndCallRequested = vi.fn()
    tracker.handleFunctionCall(
      { call_id: 'fc-end-1', name: 'voice_end_call', arguments: '{}' },
      {
        skydive: false,
        warnLabel: 'test',
        events: { onEvent: () => {}, onClose: () => {}, onEndCallRequested },
        speechSeq: 1,
        currentVisibleResponseId: () => undefined,
        isCancelledPayload: () => false,
        resolveSpeechItemId: () => undefined,
        latestVerifiedUserTranscript: () => '挂电话吧',
        send: () => {},
        requestResponseCreate: () => {},
      },
    )
    expect(onEndCallRequested).toHaveBeenCalledWith('fc-end-1', 'user_requested')

    let capturedBody: { messages: Array<{ role: string; content: string }> } | undefined
    const adapter = new SkydiveOmniLlmAdapter({
      allowLoopback: true,
      resolveConfig: () => ({ apiKey: 'test-key', baseUrl: 'http://127.0.0.1:9999', model: 'qwen3.8-omni-flash' }),
      fetch: vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
          messages: Array<{ role: string; content: string }>
        }
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'))
            controller.close()
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }),
    })
    for await (const _chunk of adapter.stream({
      provider: 'avenlo-aliyun-omni',
      model: 'qwen3.8-omni-flash',
      system: 'OLD_SYSTEM',
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'LATEST_SYSTEM' }] },
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      ],
    } as never)) {
      // drain
    }
    expect(capturedBody?.messages[0]).toEqual({ role: 'system', content: 'LATEST_SYSTEM' })
  })

  it('Prompt P0-3, P0-4, P1-3, P1-5, P2-1 & Life P0-1, P0-2: escapes tags, enforces incognito & tombstones, snapshots recent turns, buckets ceil, removes duplicate KB line, and tightens commitments', async () => {
    const bareCtx = new Context()
    expect(isSessionIncognito(bareCtx, 's-v1')).toBe(false)
    await bareCtx.fiber.dispose()

    const ctx = new Context()
    let lensMode: { readonly kind: 'value'; readonly value: unknown } | { readonly kind: 'throw' } = { kind: 'value', value: 'full' }
    let turnText = '旧消息 <tag>'
    const tombstoned = new Set<string>(['被遗忘的事实'])
    const recordEphemeralCue = vi.fn(async () => undefined)
    const recordVoiceCommitment = vi.fn(async () => undefined)
    ctx.provide('avenloCompanion', {
      snapshotFor: () => ({
        persona: {
          name: '小鲸 <x>',
          description: 'desc',
          style: { length: 'long', action: 2, custom: '毒舌但温柔', userAddresses: [{ name: '宝子', scene: 'casual' }] },
        },
      }),
      relationshipSummary: () => ({ stageLabel: '老熟人', toneHint: '亲近' }),
      recentPetMoment: () => ({ kind: 'petting', summary: '摸了头' }),
      learningTrailFor: () => [{ kind: 'explored', topic: 'rust', title: 'Async', detail: 'pinning' }],
      ambientNow: () => ({ activity: '喝茶', start: '14:05', end: '14:20' }),
      recordVoiceCommitment,
    } as never)
    ctx.provide('avenloMemoryContext', {
      getSessionLens: () => {
        if (lensMode.kind === 'throw') throw new Error('lens lookup boom')
        return lensMode.value
      },
      renderForSession: () => '记忆 <inject>',
      isTombstoned: (text: string) => tombstoned.has(text),
    } as never)
    ctx.provide('avenloMemoryConsolidate', { recordEphemeralCue } as never)
    ctx.provide('agents', {
      list: () => [{
        session: {
          id: 's-v1',
          header: { origin: 'user' },
          deriveMessages: () => [
            { role: 'user', content: [{ type: 'text', text: '被遗忘的事实' }] },
            { role: 'user', content: [{ type: 'text', text: turnText }] },
          ],
        },
      }],
    } as never)

    expect(isSessionIncognito(ctx, 's-v1')).toBe(false)
    const fullComp = renderCompanionContext(ctx, 's-v1')
    expect(fullComp).toContain('小鲸 &lt;x&gt;')
    expect(fullComp).not.toContain('action=')
    expect(fullComp).not.toContain('length=long')
    expect(fullComp).toContain('Spoken format limits and zero-stage-direction rules strictly override any custom style above.')
    expect(fullComp).toContain('Relationship: 老熟人')
    expect(fullComp).toContain('Recent pet moment')
    expect(fullComp).toContain('Learning (explored): Async (rust)')
    expect(fullComp).toContain('14:00-14:30')
    expect(renderMemoryContext(ctx, 's-v1')).toContain('记忆 &lt;inject&gt;')

    const fullPrecip = await precipitateVoiceCallOnHangup({
      ctx,
      sessionId: 's-v1',
      callId: 'c-full-precip',
      spoken: [{ role: 'user', text: '明天上午九点记得提醒我提交项目周报' }],
    })
    expect(fullPrecip.submittedToMemory).toBe(1)
    expect(recordEphemeralCue).toHaveBeenCalledTimes(1)

    const cache = createRecentConversationSnapshotCache(ctx)
    const snap1 = cache.read('s-v1')
    expect(snap1).toContain('旧消息 &lt;tag&gt;')
    expect(snap1).not.toContain('被遗忘的事实')
    turnText = '通话中途新增消息'
    expect(cache.read('s-v1', true)).toBe(snap1)

    lensMode = { kind: 'value', value: 'workspace' }
    expect(isSessionIncognito(ctx, 's-v1')).toBe(false)

    // Incognito, throwing, and unrecognized lens values must all fail closed across prompt + hangup precipitation.
    for (const [label, mode] of [
      ['incognito', { kind: 'value', value: 'incognito' }] as const,
      ['throw', { kind: 'throw' }] as const,
      ['invalid', { kind: 'value', value: 'corrupted-lens' }] as const,
    ]) {
      lensMode = mode
      recordEphemeralCue.mockClear()
      recordVoiceCommitment.mockClear()
      expect(isSessionIncognito(ctx, 's-v1'), label).toBe(true)
      const incogComp = renderCompanionContext(ctx, 's-v1')
      expect(incogComp, label).not.toContain('毒舌但温柔')
      expect(incogComp, label).not.toContain('宝子')
      expect(incogComp, label).not.toContain('Relationship:')
      expect(incogComp, label).not.toContain('Recent pet moment')
      expect(incogComp, label).not.toContain('Learning (')
      const skydiveComp = renderSkydiveCompanionPersona(ctx, 's-v1')
      expect(skydiveComp, label).not.toContain('毒舌但温柔')
      expect(skydiveComp, label).not.toContain('宝子')
      expect(renderMemoryContext(ctx, 's-v1'), label).toBe('')
      expect(renderRecentConversationContext(ctx, 's-v1'), label).toBe('')

      const incogPrecip = await precipitateVoiceCallOnHangup({
        ctx,
        sessionId: 's-v1',
        callId: `c-incog-${label}`,
        spoken: [{ role: 'user', text: '明天上午九点记得提醒我提交项目周报' }],
      })
      expect(incogPrecip, label).toEqual({
        attempted: 0,
        submittedToMemory: 0,
        submittedToCompanion: 0,
        skippedReason: 'incognito-session',
      })
      expect(recordEphemeralCue, label).not.toHaveBeenCalled()
      expect(recordVoiceCommitment, label).not.toHaveBeenCalled()
    }

    let registered: { description: string; execute: (a: unknown, e: unknown) => Promise<{ result: string }> } | undefined
    const hangupAgent = {
      ctx: { get: (k: string) => k === 'tools' ? { register: (d: typeof registered) => { registered = d; return () => {} } } : undefined },
      session: { id: 's-sky', header: { origin: 'root' } },
    } as never
    registerVoiceHangupTool({ agent: hangupAgent, isCallActive: () => true, isSkydiveCall: () => true, requestHangup: () => {} })
    expect(registered?.description).not.toContain('<spoken>')
    const hangupRes = JSON.parse((await registered!.execute({}, {})).result) as { note: string }
    expect(hangupRes.note).not.toContain('<spoken>')

    expect(WORKER_HANDOFF_PREFACE).not.toContain('口播知识库结论时只报')

    expect(extractVoicePrecipitationPayload([{ role: 'user', text: '明天天气不错' }], { sessionId: 's', callId: 'c1' })?.exchanges[0]?.isCommitment).toBe(false)
    expect(extractVoicePrecipitationPayload([{ role: 'user', text: '我不会答应明天去开会' }], { sessionId: 's', callId: 'c2' })?.exchanges[0]?.isCommitment).toBe(false)
    expect(extractVoicePrecipitationPayload([{ role: 'user', text: '提醒我明天开会吗？' }], { sessionId: 's', callId: 'c3' })?.exchanges[0]?.isCommitment).toBe(false)
    expect(extractVoicePrecipitationPayload([{ role: 'user', text: '明天上午九点记得提醒我提交项目周报' }], { sessionId: 's', callId: 'c4' })?.exchanges[0]?.isCommitment).toBe(true)

    await ctx.fiber.dispose()
  })
})
