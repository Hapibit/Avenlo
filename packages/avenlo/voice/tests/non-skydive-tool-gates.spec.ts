/**
 * Wave 4.5 TDD regressions for non-Skydive Aliyun realtime voice tool gates:
 * 1. Non-Skydive `voice_end_call` requires verified final ASR + explicit hangup intent
 *    (blocks hallucinations/negated phrases with `no_hangup_intent` + `continue: true`,
 *    admits explicit "挂断/再见" both before and after delayed ASR).
 * 2. Non-Skydive unknown/hallucinated tool names reject with `unknown_tool` without emitting
 *    `delegation.created`, and valid `voice_delegate_task` with `responseId === undefined`
 *    still emits exactly 1 `{"status":"accepted"}` `function_call_output`.
 */
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket as WsSocket } from 'ws'
import { AliyunVoiceProvider } from '../src/aliyun/client.js'
import { ALIYUN_TOOL_NAME, ALIYUN_VOICE_END_CALL_TOOL } from '../src/aliyun/protocol.js'
import { AliyunToolCallTracker, type AliyunToolCallHost } from '../src/aliyun/skydive-tool-calls.js'
import { LiveCallRegistry } from '../src/controller.js'
import type { LiveServerEvent } from '../src/protocol.js'
import { SkydiveOmniBrain } from '../src/skydive-omni-brain.js'
import { UtteranceLifecycleMachine } from '../src/utterance-lifecycle.js'
import { createTestAgent } from './test-doubles.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

async function createMockAliyunServer() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>((resolve, reject) => {
    wss.once('listening', () => { resolve() })
    wss.once('error', reject)
  })
  const frames: Array<Record<string, unknown>> = []
  let activeSocket: WsSocket | undefined

  let continuationSeq = 0
  wss.on('connection', (socket) => {
    activeSocket = socket
    socket.send(JSON.stringify({ type: 'session.created', session: { id: 'rt-non-skydive' } }))
    socket.on('message', (raw) => {
      const text = typeof raw === 'string'
        ? raw
        : Buffer.isBuffer(raw)
          ? raw.toString('utf8')
          : Array.isArray(raw)
            ? Buffer.concat(raw).toString('utf8')
            : Buffer.from(raw).toString('utf8')
      const parsed = JSON.parse(text) as Record<string, unknown>
      frames.push(parsed)
      if (parsed.type === 'session.update') {
        socket.send(JSON.stringify({ type: 'session.updated', session: { id: 'rt-non-skydive' } }))
      } else if (parsed.type === 'response.create') {
        const respId = `resp-cont-${String(++continuationSeq)}`
        socket.send(JSON.stringify({ type: 'response.created', response: { id: respId } }))
        socket.send(JSON.stringify({ type: 'response.done', response: { id: respId, status: 'completed' } }))
      }
    })
  })

  const { port } = wss.address() as AddressInfo
  cleanups.push(async () => {
    for (const client of wss.clients) client.terminate()
    await new Promise<void>((resolve) => { wss.close(() => { resolve() }) })
  })

  return {
    url: `ws://127.0.0.1:${String(port)}/api-ws/v1/realtime`,
    frames,
    send(payload: Record<string, unknown>) {
      activeSocket?.send(JSON.stringify(payload))
    },
    findOutputs(callId: string): Array<Record<string, unknown>> {
      return frames.filter(
        frame => frame.type === 'conversation.item.create'
          && (frame.item as Record<string, unknown> | undefined)?.type === 'function_call_output'
          && (frame.item as Record<string, unknown> | undefined)?.call_id === callId,
      )
    },
  }
}

describe('non-Skydive voice tool call gates (Wave 4.5)', () => {
  it('blocks hallucinated or non-hangup voice_end_call with no_hangup_intent + continue:true and allows explicit hangup', async () => {
    const server = await createMockAliyunServer()
    const built = createTestAgent('non-skydive-hangup-gate')
    const provider = new AliyunVoiceProvider({
      DASHSCOPE_API_KEY: 'test-key',
      DASHSCOPE_BASE_URL: server.url,
      ALIYUN_REALTIME_MODEL: 'qwen3.8-omni-flash-realtime',
      ALIYUN_VOICE_ID: 'Cherry',
    }, { allowLoopback: true })
    const registry = new LiveCallRegistry(() => built.agent, {
      aliyun: provider,
      turnSettleMs: 0,
      turnContinuationMs: 0,
    })
    cleanups.push(() => registry.closeAll())

    const call = await registry.start({ sessionId: built.agent.session.id, voice: 'Cherry' })
    let closed = false
    const unsub = call.subscribe((ev) => {
      if (ev.type === 'closed') closed = true
    })
    cleanups.push(unsub)

    await vi.waitFor(() => { expect(server.frames.some(f => f.type === 'session.update')).toBe(true) })
    server.send({ type: 'session.started', session: { id: 'rt-non-skydive' } })

    // 1. Hallucinated voice_end_call with ZERO user speech (missing speechItemId) -> fail-closed no_user_speech + response.create.
    const createsBeforeHallucination = server.frames.filter(f => f.type === 'response.create').length
    server.send({ type: 'response.created', response: { id: 'resp-hallucinate' } })
    server.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-hallucinate',
      call_id: 'fc-end-no-asr',
      name: ALIYUN_VOICE_END_CALL_TOOL,
      arguments: '{"reason":"silence"}',
    })
    await vi.waitFor(() => { expect(server.findOutputs('fc-end-no-asr')).toHaveLength(1) })
    const noAsrOutput = (server.findOutputs('fc-end-no-asr')[0]?.item as { output?: string } | undefined)?.output ?? '{}'
    expect(JSON.parse(noAsrOutput)).toMatchObject({ status: 'rejected', reason: 'no_user_speech' })
    server.send({ type: 'response.done', response: { id: 'resp-hallucinate', status: 'completed' } })
    await vi.waitFor(() => {
      expect(server.frames.filter(f => f.type === 'response.create').length).toBeGreaterThan(createsBeforeHallucination)
    })
    expect(closed).toBe(false)

    // 2. Non-hangup verified speech ("今天天气怎么样" / negated "别挂电话") -> rejected, call remains active.
    server.send({ type: 'input_audio_buffer.speech_started', item_id: 'u-non-hang-1' })
    server.send({ type: 'input_audio_buffer.speech_stopped', item_id: 'u-non-hang-1' })
    server.send({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u-non-hang-1',
      transcript: '别挂电话，今天天气怎么样',
    })
    const createsBeforeNegated = server.frames.filter(f => f.type === 'response.create').length
    server.send({ type: 'response.created', response: { id: 'resp-negated' } })
    server.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-negated',
      call_id: 'fc-end-negated',
      name: ALIYUN_VOICE_END_CALL_TOOL,
      arguments: '{"reason":"misheard"}',
    })
    await vi.waitFor(() => { expect(server.findOutputs('fc-end-negated')).toHaveLength(1) })
    const negatedOutput = (server.findOutputs('fc-end-negated')[0]?.item as { output?: string } | undefined)?.output ?? '{}'
    expect(JSON.parse(negatedOutput)).toMatchObject({ status: 'rejected', reason: 'no_hangup_intent' })
    server.send({ type: 'response.done', response: { id: 'resp-negated', status: 'completed' } })
    await vi.waitFor(() => {
      expect(server.frames.filter(f => f.type === 'response.create').length).toBeGreaterThan(createsBeforeNegated)
    })
    expect(closed).toBe(false)

    // 3. Explicit hangup intent ("好了，挂断吧，再见") arriving slightly AFTER voice_end_call -> hangs up!
    server.send({ type: 'input_audio_buffer.speech_started', item_id: 'u-bye-race' })
    server.send({ type: 'input_audio_buffer.speech_stopped', item_id: 'u-bye-race' })
    server.send({ type: 'response.created', response: { id: 'resp-bye-race' } })
    server.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-bye-race',
      call_id: 'fc-end-ok',
      name: ALIYUN_VOICE_END_CALL_TOOL,
      arguments: '{"reason":"farewell"}',
    })
    await new Promise(resolve => setTimeout(resolve, 35))
    expect(server.findOutputs('fc-end-ok')).toHaveLength(0)

    server.send({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u-bye-race',
      transcript: '好了，挂断吧，再见',
    })
    await vi.waitFor(() => { expect(server.findOutputs('fc-end-ok')).toHaveLength(1) })
    const okOutput = (server.findOutputs('fc-end-ok')[0]?.item as { output?: string } | undefined)?.output
    expect(okOutput).toBe('{"status":"hanging_up"}')
    server.send({ type: 'response.audio_transcript.done', response_id: 'resp-bye-race', transcript: '好的，再见！' })
    server.send({ type: 'response.done', response: { id: 'resp-bye-race', status: 'completed' } })
    await vi.waitFor(() => { expect(closed).toBe(true) }, { timeout: 2_000 })
  })

  it('rejects unknown non-Skydive tool names without delegating and always acks responseId=undefined voice_delegate_task once', () => {
    const tracker = new AliyunToolCallTracker()
    const sent: Array<Record<string, unknown>> = []
    const events: LiveServerEvent[] = []
    const host: AliyunToolCallHost = {
      skydive: false,
      warnLabel: 'test',
      events: {
        onEvent: (ev) => { events.push(ev) },
        onClose: () => {},
      },
      speechSeq: 1,
      currentVisibleResponseId: () => undefined,
      isCancelledPayload: () => false,
      resolveSpeechItemId: () => undefined,
      send: (payload) => { sent.push(payload) },
      requestResponseCreate: vi.fn(),
    }

    // 1. Unknown / hallucinated / missing tool names MUST reject with unknown_tool and NEVER emit delegation.created.
    for (const [callId, name] of [
      ['fc-hallucinated', 'hallucinated_browser_tool'],
      ['fc-desktop-wrong-mode', 'desktop_quick_action'],
      ['fc-missing-name', undefined],
    ] as const) {
      tracker.handleFunctionCall({
        call_id: callId,
        ...(name === undefined ? {} : { name }),
        arguments: '{"text":"do something"}',
      }, host)
      // Duplicate / output_item.done replay for the same call_id MUST NOT send a second function_call_output.
      tracker.handleFunctionCall({
        call_id: callId,
        ...(name === undefined ? {} : { name }),
        arguments: '{"text":"do something"}',
      }, host)
      tracker.handleOutputItemDone({
        item: {
          type: 'function_call',
          call_id: callId,
          ...(name === undefined ? {} : { name }),
          arguments: '{"text":"do something"}',
        },
      }, host)

      const outputs = sent.filter(
        f => f.type === 'conversation.item.create'
          && (f.item as Record<string, unknown> | undefined)?.call_id === callId,
      )
      expect(outputs).toHaveLength(1)
      expect((outputs[0]?.item as Record<string, unknown>).output).toBe('{"status":"rejected","reason":"unknown_tool"}')
    }
    expect(events.filter(e => e.type === 'delegation.created')).toHaveLength(0)

    // 2. Valid voice_delegate_task with responseId === undefined MUST emit delegation.created AND send 1 accepted ack.
    tracker.handleFunctionCall({
      call_id: 'fc-no-resp-id',
      name: ALIYUN_TOOL_NAME,
      arguments: JSON.stringify({ text: '帮我查一下今天的日程' }),
    }, host)
    // Duplicate delivery MUST NOT duplicate delegation or function_call_output.
    tracker.handleFunctionCall({
      call_id: 'fc-no-resp-id',
      name: ALIYUN_TOOL_NAME,
      arguments: JSON.stringify({ text: '帮我查一下今天的日程' }),
    }, host)
    tracker.handleOutputItemDone({
      item: {
        type: 'function_call',
        call_id: 'fc-no-resp-id',
        name: ALIYUN_TOOL_NAME,
        arguments: JSON.stringify({ text: '帮我查一下今天的日程' }),
      },
    }, host)

    const delegations = events.filter(e => e.type === 'delegation.created')
    expect(delegations).toHaveLength(1)
    expect(delegations[0]).toMatchObject({
      type: 'delegation.created',
      item: { id: 'fc-no-resp-id', content: [{ type: 'input_text', text: '帮我查一下今天的日程' }] },
    })
    const acceptedOutputs = sent.filter(
      f => f.type === 'conversation.item.create'
        && (f.item as Record<string, unknown> | undefined)?.call_id === 'fc-no-resp-id',
    )
    expect(acceptedOutputs).toHaveLength(1)
    expect((acceptedOutputs[0]?.item as Record<string, unknown>).output).toBe('{"status":"accepted"}')
  })

  it('Scenario A: prevents delayed u-old hangup ASR from waking or authorizing voice_end_call for u-new', async () => {
    // 1. Real WS + LiveCallRegistry cross-utterance race: u-old arrives late while u-new awaits verification.
    const server = await createMockAliyunServer()
    const built = createTestAgent('non-skydive-cross-utterance-race')
    const provider = new AliyunVoiceProvider({
      DASHSCOPE_API_KEY: 'test-key',
      DASHSCOPE_BASE_URL: server.url,
      ALIYUN_REALTIME_MODEL: 'qwen3.8-omni-flash-realtime',
      ALIYUN_VOICE_ID: 'Cherry',
    }, { allowLoopback: true })
    const registry = new LiveCallRegistry(() => built.agent, {
      aliyun: provider,
      turnSettleMs: 0,
      turnContinuationMs: 0,
    })
    cleanups.push(() => registry.closeAll())

    const call = await registry.start({ sessionId: built.agent.session.id, voice: 'Cherry' })
    let closed = false
    cleanups.push(call.subscribe((ev) => { if (ev.type === 'closed') closed = true }))
    await vi.waitFor(() => { expect(server.frames.some(f => f.type === 'session.update')).toBe(true) })
    server.send({ type: 'session.started', session: { id: 'rt-non-skydive' } })

    // Turn 1 starts u-old (ASR delayed), then Turn 2 starts u-new and Omni erroneously emits voice_end_call for u-new.
    server.send({ type: 'input_audio_buffer.speech_started', item_id: 'u-old' })
    server.send({ type: 'input_audio_buffer.speech_stopped', item_id: 'u-old' })
    server.send({ type: 'input_audio_buffer.speech_started', item_id: 'u-new' })
    server.send({ type: 'input_audio_buffer.speech_stopped', item_id: 'u-new' })
    const createsBeforeRace = server.frames.filter(f => f.type === 'response.create').length
    server.send({ type: 'response.created', response: { id: 'resp-u-new' } })
    server.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-u-new',
      call_id: 'fc-end-u-new',
      name: ALIYUN_VOICE_END_CALL_TOOL,
      arguments: '{"reason":"misheard"}',
    })

    // Delayed ASR for u-old ("好了，挂断吧，再见") arrives while u-new is waiting -> MUST NOT wake or hang up u-new!
    await new Promise(resolve => setTimeout(resolve, 25))
    server.send({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u-old',
      transcript: '好了，挂断吧，再见',
    })
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(server.findOutputs('fc-end-u-new')).toHaveLength(0)
    expect(closed).toBe(false)

    // Now u-new's real non-hangup ASR arrives -> fc-end-u-new rejects with no_hangup_intent + continues without hangup.
    server.send({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u-new',
      transcript: '帮我看看今天的日程安排',
    })
    await vi.waitFor(() => { expect(server.findOutputs('fc-end-u-new')).toHaveLength(1) })
    const raceOut = (server.findOutputs('fc-end-u-new')[0]?.item as { output?: string } | undefined)?.output ?? '{}'
    expect(JSON.parse(raceOut)).toMatchObject({ status: 'rejected', reason: 'no_hangup_intent' })
    server.send({ type: 'response.done', response: { id: 'resp-u-new', status: 'completed' } })
    await vi.waitFor(() => {
      expect(server.frames.filter(f => f.type === 'response.create').length).toBeGreaterThan(createsBeforeRace)
    })
    expect(closed).toBe(false)

    // 2. Timeout path: even when u-new never receives ASR, delayed u-old hangup text never wakes u-new or sets hangup intent.
    const requestEndCall = vi.fn()
    const brain = new SkydiveOmniBrain({
      sessionId: 'sess-race-timeout',
      skydive: false,
      hostCtx: undefined,
      lifecycle: new UtteranceLifecycleMachine(),
      isTerminated: () => false,
      isInputInactive: () => false,
      isHangupPending: () => false,
      bumpSeq: () => 1,
      dispatchOmniTask: vi.fn(),
      requestEndCall,
      waitFinalTimeoutMs: 60,
    })
    brain.reset('u-new-timeout')
    const pending = brain.handleToolCall({
      callId: 'fc-u-new-timeout',
      name: ALIYUN_VOICE_END_CALL_TOOL,
      args: '{}',
      speechItemId: 'u-new-timeout',
    })
    brain.recordVerifiedUserSpeech('u-old-late', '好了，挂断吧，再见')
    const timeoutRes = await pending
    expect(timeoutRes.continue).toBe(true)
    expect(JSON.parse(timeoutRes.output)).toMatchObject({ status: 'rejected', reason: 'no_hangup_intent' })
    expect(requestEndCall).not.toHaveBeenCalled()
    expect(brain.hasVerifiedHangupIntent()).toBe(false)
  })

  it('Scenario B: rejects voice_end_call with missing speechItemId (no_user_speech + continue:true) instead of reusing prior hangup ASR', async () => {
    // 1. Direct brain check: prior verified hangup transcript MUST NOT authorize an unattributed voice_end_call.
    const requestEndCall = vi.fn()
    const brain = new SkydiveOmniBrain({
      sessionId: 'sess-missing-item',
      skydive: false,
      hostCtx: undefined,
      lifecycle: new UtteranceLifecycleMachine(),
      isTerminated: () => false,
      isInputInactive: () => false,
      isHangupPending: () => false,
      bumpSeq: () => 1,
      dispatchOmniTask: vi.fn(),
      requestEndCall,
      waitFinalTimeoutMs: 60,
    })
    brain.recordVerifiedUserSpeech('u-prev-bye', '好了，挂断吧，再见')
    const res = await brain.handleToolCall({
      callId: 'fc-missing-speech-id',
      name: ALIYUN_VOICE_END_CALL_TOOL,
      args: '{"reason":"stale"}',
    })
    expect(res.continue).toBe(true)
    expect(JSON.parse(res.output)).toMatchObject({ status: 'rejected', reason: 'no_user_speech' })
    expect(requestEndCall).not.toHaveBeenCalled()

    // 2. Real WS + LiveCallRegistry check: after Turn 1 finishes & retires u-prev-bye, a spontaneous response with no
    //    new user speech receives speechItemId=undefined and MUST reject with no_user_speech + response.create.
    const server = await createMockAliyunServer()
    const built = createTestAgent('non-skydive-missing-speech-id')
    const provider = new AliyunVoiceProvider({
      DASHSCOPE_API_KEY: 'test-key',
      DASHSCOPE_BASE_URL: server.url,
      ALIYUN_REALTIME_MODEL: 'qwen3.8-omni-flash-realtime',
      ALIYUN_VOICE_ID: 'Cherry',
    }, { allowLoopback: true })
    const registry = new LiveCallRegistry(() => built.agent, {
      aliyun: provider,
      turnSettleMs: 0,
      turnContinuationMs: 0,
    })
    cleanups.push(() => registry.closeAll())

    const call = await registry.start({ sessionId: built.agent.session.id, voice: 'Cherry' })
    let closed = false
    cleanups.push(call.subscribe((ev) => { if (ev.type === 'closed') closed = true }))
    await vi.waitFor(() => { expect(server.frames.some(f => f.type === 'session.update')).toBe(true) })
    server.send({ type: 'session.started', session: { id: 'rt-non-skydive' } })

    // Turn 1 completes cleanly (with hangup wording, but model didn't hang up during Turn 1) -> u-prev-bye retires.
    server.send({ type: 'input_audio_buffer.speech_started', item_id: 'u-prev-bye' })
    server.send({ type: 'input_audio_buffer.speech_stopped', item_id: 'u-prev-bye' })
    server.send({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u-prev-bye',
      transcript: '好了，挂断吧，再见',
    })
    server.send({ type: 'response.created', response: { id: 'resp-prev' } })
    server.send({ type: 'response.done', response: { id: 'resp-prev', status: 'completed' } })

    // Turn 2: spontaneous server response without any new user speech invokes voice_end_call -> must fail closed!
    const createsBeforeSpontaneous = server.frames.filter(f => f.type === 'response.create').length
    server.send({ type: 'response.created', response: { id: 'resp-spontaneous' } })
    server.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-spontaneous',
      call_id: 'fc-end-spontaneous',
      name: ALIYUN_VOICE_END_CALL_TOOL,
      arguments: '{"reason":"stale"}',
    })
    await vi.waitFor(() => { expect(server.findOutputs('fc-end-spontaneous')).toHaveLength(1) })
    const spontOut = (server.findOutputs('fc-end-spontaneous')[0]?.item as { output?: string } | undefined)?.output ?? '{}'
    expect(JSON.parse(spontOut)).toMatchObject({ status: 'rejected', reason: 'no_user_speech' })
    server.send({ type: 'response.done', response: { id: 'resp-spontaneous', status: 'completed' } })
    await vi.waitFor(() => {
      expect(server.frames.filter(f => f.type === 'response.create').length).toBeGreaterThan(createsBeforeSpontaneous)
    })
    expect(closed).toBe(false)
  })
})
