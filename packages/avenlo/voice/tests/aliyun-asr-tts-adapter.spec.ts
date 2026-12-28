import { expect, it, vi } from 'vitest'
import { ASR_RECONNECT_STABLE_MS } from '../src/asr-reconnect-policy.js'
import { LiveVoiceError } from '../src/failure.js'
import { AliyunSessionVoiceProvider } from '../src/provider/aliyun-asr-tts.js'
import type { VoiceProviderEvents } from '../src/provider/types.js'
import type { AsrOptions } from '../src/aliyun/asr.js'
import type { TtsOptions } from '../src/aliyun/tts.js'
type MockAsrInstance = {
  options: AsrOptions
  appendPcm: ReturnType<typeof vi.fn<(pcm: Buffer) => void>>
  close: ReturnType<typeof vi.fn>
}

const factories = vi.hoisted(() => ({
  asr: vi.fn<(options: AsrOptions) => unknown>(),
  tts: vi.fn<(options: TtsOptions) => unknown>(),
}))
vi.mock('../src/aliyun/asr.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/aliyun/asr.js')>()
  return { ...actual, createAliyunAsr: factories.asr }
})
vi.mock('../src/aliyun/tts.js', () => ({ createAliyunTts: factories.tts }))

it('settles a failed ASR handshake once and ignores late readiness', async () => {
  factories.asr.mockImplementation((options: AsrOptions) => {
    queueMicrotask(() => {
      options.onError(new Error('handshake failed'))
      options.onReady?.()
    })
    return { close: vi.fn().mockResolvedValue(undefined) }
  })
  const provider = new AliyunSessionVoiceProvider({
    resolveConfig: () => ({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test' }),
    resolveVoice: () => 'voice',
  })
  const onEvent = vi.fn()
  const onClose = vi.fn()
  const session = await provider.start({
    sessionId: 's', realtimeSessionId: 'r', voice: '', instructions: '', signal: new AbortController().signal,
  }, { onEvent, onClose })
  try {
    await expect(session.connect()).rejects.toThrow('handshake failed')
    expect(onEvent).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  } finally {
    await session.close()
  }
})
it('forwards recognized text and only speaks explicit Session replies; cancellation suppresses old audio', async () => {
  const asr = { appendPcm: vi.fn(), close: vi.fn().mockResolvedValue(undefined) }
  const tts = { speak: vi.fn<(text: string) => void>(), finish: vi.fn(), close: vi.fn().mockResolvedValue(undefined) }
  factories.asr.mockImplementation((options) => { queueMicrotask(() => { options.onReady?.() }); return asr })
  factories.tts.mockImplementation((options) => { queueMicrotask(() => { options.onReady?.() }); return tts })
  const onEvent = vi.fn()
  const onFinalTranscript = vi.fn(); const onAudio = vi.fn()
  const provider = new AliyunSessionVoiceProvider({ resolveConfig: () => ({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test' }), resolveVoice: () => 'voice' })
  const session = await provider.start({ sessionId: 's', realtimeSessionId: 'r', voice: '', instructions: '', signal: new AbortController().signal }, { onEvent, onClose: vi.fn(), onFinalTranscript, onAudio })
  await session.connect()
  factories.asr.mock.lastCall?.[0].onPartial?.('你', 'segment-1')
  expect(onEvent).toHaveBeenCalledWith({ type: 'input_transcript.added', item: { text: '你', snapshot: true, itemId: 'segment-1' } })
  factories.asr.mock.lastCall?.[0].onFinal('你好', 'segment-1'); expect(onFinalTranscript).toHaveBeenCalledOnce(); expect(factories.tts).not.toHaveBeenCalled()
  await session.speak!('真实回复', 'reply-id'); expect(tts.speak).toHaveBeenCalledWith('真实回复'); factories.tts.mock.lastCall?.[0].onAudio(Buffer.from([1, 2])); expect(onAudio).toHaveBeenCalledWith(Buffer.from([1, 2]), 'reply-id')
  await session.cancelSpeech(); factories.tts.mock.lastCall?.[0].onAudio(Buffer.from([3])); expect(onAudio).toHaveBeenCalledTimes(1)
  await session.close()
})
it('settles a pending speech request when cancelled before ready', async () => {
  factories.asr.mockImplementation((options) => {
    queueMicrotask(() => { options.onReady?.() })
    return { close: vi.fn().mockResolvedValue(undefined) }
  })
  factories.tts.mockImplementation(() => ({ close: vi.fn().mockResolvedValue(undefined) }))
  const provider = new AliyunSessionVoiceProvider({ resolveConfig: () => ({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test' }), resolveVoice: () => 'voice' })
  const session = await provider.start({ sessionId: 's', realtimeSessionId: 'r', voice: '', instructions: '', signal: new AbortController().signal }, { onEvent: vi.fn(), onClose: vi.fn() })
  await session.connect()
  const pending = session.speak!('reply', 'id'); const rejected = expect(pending).rejects.toThrow('cancelled'); await Promise.resolve(); await session.cancelSpeech()
  await rejected
  await session.close()
}, 1000)
it('waits for the same physical shutdown when abort and close overlap', async () => {
  let release!: () => void
  const shutdown = new Promise<void>((resolve) => { release = resolve })
  factories.asr.mockImplementation((options) => { queueMicrotask(() => { options.onReady?.() }); return { close: vi.fn(() => shutdown) } })
  const controller = new AbortController()
  const provider = new AliyunSessionVoiceProvider({ resolveConfig: () => ({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test' }), resolveVoice: () => 'voice' })
  const session = await provider.start({ sessionId: 's', realtimeSessionId: 'r', voice: '', instructions: '', signal: controller.signal }, { onEvent: vi.fn(), onClose: vi.fn() })
  await session.connect(); controller.abort(); let done = false
  const closing = session.close().then(() => { done = true }); await Promise.resolve(); expect(done).toBe(false)
  release(); await closing; expect(done).toBe(true)
})
it('retains completed TTS until its socket confirms close', async () => {
  let release!: () => void
  const shutdown = new Promise<void>((resolve) => { release = resolve })
  factories.asr.mockImplementation((options) => {
    queueMicrotask(() => { options.onReady?.() })
    return { close: vi.fn().mockResolvedValue(undefined) }
  })
  factories.tts.mockImplementation((options) => {
    queueMicrotask(() => { options.onReady?.() })
    return { speak: vi.fn(), finish: vi.fn(), close: vi.fn(() => shutdown) }
  })
  const provider = new AliyunSessionVoiceProvider({ resolveConfig: () => ({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test' }), resolveVoice: () => 'voice' })
  const session = await provider.start({ sessionId: 's', realtimeSessionId: 'r', voice: '', instructions: '', signal: new AbortController().signal }, { onEvent: vi.fn(), onClose: vi.fn() })
  await session.connect(); await session.speak!('reply', 'id'); factories.tts.mock.lastCall?.[0].onFinished?.()
  let done = false; const closing = session.close().then(() => { done = true }); await Promise.resolve(); expect(done).toBe(false)
  release(); await closing; expect(done).toBe(true)
})
it('reuses a single TTS stream across speakSegment calls and emits onSpeechFinished only after finish', async () => {
  const tts = { speak: vi.fn<(text: string) => void>(), finish: vi.fn(), close: vi.fn().mockResolvedValue(undefined) }
  factories.asr.mockImplementation((options) => {
    queueMicrotask(() => { options.onReady?.() })
    return { close: vi.fn().mockResolvedValue(undefined) }
  })
  factories.tts.mockImplementation((options) => { queueMicrotask(() => { options.onReady?.() }); return tts })
  const onSpeechFinished = vi.fn()
  const provider = new AliyunSessionVoiceProvider({ resolveConfig: () => ({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test' }), resolveVoice: () => 'voice' })
  const session = await provider.start(
    { sessionId: 's', realtimeSessionId: 'r', voice: '', instructions: '', signal: new AbortController().signal },
    { onEvent: vi.fn(), onClose: vi.fn(), onSpeechFinished },
  )
  await session.connect()
  factories.tts.mockClear()
  await session.speakSegment!('第一句。', 'resp-1', { finish: false })
  await session.speakSegment!('第二句！', 'resp-1', { finish: false })
  await session.finishSpeech!('resp-1')
  expect(factories.tts).toHaveBeenCalledTimes(1)
  expect(tts.speak.mock.calls.map(([s]) => s)).toEqual(['第一句。', '第二句！'])
  expect(tts.finish).toHaveBeenCalledTimes(1)
  expect(onSpeechFinished).not.toHaveBeenCalled()
  factories.tts.mock.lastCall?.[0].onFinished?.()
  expect(onSpeechFinished).toHaveBeenCalledWith('resp-1')
  await session.close()
})

it('does not fabricate onSpeechStopped from final ASR callback completion', async () => {
  const asr = { appendPcm: vi.fn(), close: vi.fn().mockResolvedValue(undefined) }
  factories.asr.mockImplementation((options) => { queueMicrotask(() => { options.onReady?.() }); return asr })
  const onSpeechStopped = vi.fn()
  const onFinalTranscript = vi.fn()
  const provider = new AliyunSessionVoiceProvider({
    resolveConfig: () => ({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test' }),
    resolveVoice: () => 'voice',
  })
  const session = await provider.start(
    { sessionId: 's', realtimeSessionId: 'r', voice: '', instructions: '', signal: new AbortController().signal },
    { onEvent: vi.fn(), onClose: vi.fn(), onSpeechStopped, onFinalTranscript },
  )
  await session.connect()
  factories.asr.mock.lastCall?.[0].onFinal('查一下谷歌最新的模型', 'segment-1')
  expect(onFinalTranscript).toHaveBeenCalledOnce()
  expect(onSpeechStopped).not.toHaveBeenCalled()
  await session.close()
})

it('reconnects mid-call ASR drops with 250/1000/3000ms backoff, logs stage=asr_reconnected, and fails after 3 attempts', async () => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0)
  const logs: string[] = []
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(item => String(item)).join(' '))
  })
  try {
    const asrInstances: MockAsrInstance[] = []
    factories.asr.mockImplementation((options: AsrOptions) => {
      const handle = { options, appendPcm: vi.fn(), close: vi.fn().mockResolvedValue(undefined) }
      asrInstances.push(handle)
      return handle
    })
    const onEvent = vi.fn()
    const onClose = vi.fn()
    const onFinalTranscript = vi.fn()
    const provider = new AliyunSessionVoiceProvider({
      resolveConfig: () => ({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test' }),
      resolveVoice: () => 'voice',
    })
    const session = await provider.start(
      { sessionId: 's', realtimeSessionId: 'call-rec-1', voice: '', instructions: '', signal: new AbortController().signal },
      { onEvent, onClose, onFinalTranscript },
    )
    const connecting = session.connect()
    asrInstances[0]?.options.onReady?.()
    await connecting
    expect(onEvent).toHaveBeenCalledWith({ type: 'session.started', session: { id: 'call-rec-1' } })

    // Unexpected mid-call failure -> schedules 250ms retry; sendAudio during backoff does not throw.
    asrInstances[0]?.options.onError(new Error('network blip'))
    expect(onClose).not.toHaveBeenCalled()
    await expect(session.sendAudio(Buffer.from([1, 2]))).resolves.toBeUndefined()

    await vi.advanceTimersByTimeAsync(250)
    expect(asrInstances).toHaveLength(2)
    asrInstances[1]?.options.onReady?.()
    expect(logs.some(line => line.includes('stage=asr_reconnected') && line.includes('attempt=1'))).toBe(true)

    await session.sendAudio(Buffer.from([3, 4]))
    expect(asrInstances[1]?.appendPcm).toHaveBeenCalledWith(Buffer.from([3, 4]))
    asrInstances[1]?.options.onFinal('恢复正常', 'seg-rec')
    expect(onFinalTranscript).toHaveBeenCalledWith('seg-rec', '恢复正常')

    // Connection stays healthy for >= 10s stability window -> resets retry budget.
    await vi.advanceTimersByTimeAsync(ASR_RECONNECT_STABLE_MS)

    // Now fail 3 consecutive reconnects (250ms, 1000ms, 3000ms) -> closes session cleanly.
    asrInstances[1]?.options.onError(new Error('drop 1'))
    await vi.advanceTimersByTimeAsync(250)
    asrInstances[2]?.options.onError(new Error('drop 2'))
    await vi.advanceTimersByTimeAsync(1_000)
    asrInstances[3]?.options.onError(new Error('drop 3'))
    await vi.advanceTimersByTimeAsync(3_000)
    expect(onClose).not.toHaveBeenCalled()
    asrInstances[4]?.options.onError(new Error('drop exhausted'))
    expect(onClose).toHaveBeenCalledWith('ASR failed')

    await session.close()
  } finally {
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})

it('fails fast on fatal ASR auth errors and stops flapping reconnect storms within the 10s stability window', async () => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    // 1. Fatal auth error (401 / API_KEY_INVALID) fails immediately without scheduling retries.
    const authInstances: MockAsrInstance[] = []
    factories.asr.mockImplementation((options: AsrOptions) => {
      const handle = { options, appendPcm: vi.fn(), close: vi.fn().mockResolvedValue(undefined) }
      authInstances.push(handle)
      return handle
    })
    const authClose = vi.fn()
    const authProvider = new AliyunSessionVoiceProvider({
      resolveConfig: () => ({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test' }),
      resolveVoice: () => 'voice',
    })
    const authSession = await authProvider.start(
      { sessionId: 's', realtimeSessionId: 'call-auth-fail', voice: '', instructions: '', signal: new AbortController().signal },
      { onEvent: vi.fn(), onClose: authClose },
    )
    const authConn = authSession.connect()
    authInstances[0]?.options.onReady?.()
    await authConn
    authInstances[0]?.options.onError(new LiveVoiceError('auth', 401, 'Invalid key', 401, 'API_KEY_INVALID'))
    expect(authClose).toHaveBeenCalledWith('ASR failed')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(authInstances).toHaveLength(1)
    await authSession.close()

    // 2. Flapping connection (ready -> drop in 200ms < 10s) exhausts budget in 3 retries instead of infinite loop.
    const flapInstances: MockAsrInstance[] = []
    factories.asr.mockImplementation((options: AsrOptions) => {
      const handle = { options, appendPcm: vi.fn(), close: vi.fn().mockResolvedValue(undefined) }
      flapInstances.push(handle)
      return handle
    })
    const flapClose = vi.fn()
    const flapSession = await authProvider.start(
      { sessionId: 's', realtimeSessionId: 'call-flap', voice: '', instructions: '', signal: new AbortController().signal },
      { onEvent: vi.fn(), onClose: flapClose },
    )
    const flapConn = flapSession.connect()
    flapInstances[0]?.options.onReady?.()
    await flapConn
    flapInstances[0]?.options.onError(new Error('flap-1'))
    await vi.advanceTimersByTimeAsync(250)
    flapInstances[1]?.options.onReady?.()
    await vi.advanceTimersByTimeAsync(200)
    flapInstances[1]?.options.onError(new Error('flap-2'))
    await vi.advanceTimersByTimeAsync(1_000)
    flapInstances[2]?.options.onReady?.()
    await vi.advanceTimersByTimeAsync(200)
    flapInstances[2]?.options.onError(new Error('flap-3'))
    await vi.advanceTimersByTimeAsync(3_000)
    flapInstances[3]?.options.onReady?.()
    await vi.advanceTimersByTimeAsync(200)
    flapInstances[3]?.options.onError(new Error('flap-4'))
    expect(flapClose).toHaveBeenCalledWith('ASR failed')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(flapInstances).toHaveLength(4)
    await flapSession.close()
  } finally {
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})

it('pre-warms CosyVoice stream once via prepareSpeech, reuses it in speakSegment, and closes on cancelSpeech', async () => {
  const asr = { appendPcm: vi.fn(), close: vi.fn().mockResolvedValue(undefined) }
  const tts1 = { speak: vi.fn<(text: string) => void>(), finish: vi.fn(), close: vi.fn().mockResolvedValue(undefined) }
  const tts2 = { speak: vi.fn<(text: string) => void>(), finish: vi.fn(), close: vi.fn().mockResolvedValue(undefined) }
  factories.asr.mockImplementation((options) => {
    queueMicrotask(() => { options.onReady?.() })
    return asr
  })
  let ttsCalls = 0
  factories.tts.mockImplementation((options) => {
    ttsCalls += 1
    const inst = ttsCalls === 1 ? tts1 : tts2
    queueMicrotask(() => { options.onReady?.() })
    return inst
  })

  const provider = new AliyunSessionVoiceProvider({
    resolveConfig: () => ({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test' }),
    resolveVoice: () => 'voice',
  })
  const session = await provider.start(
    { sessionId: 's', realtimeSessionId: 'r-warm', voice: '', instructions: '', signal: new AbortController().signal },
    { onEvent: vi.fn(), onClose: vi.fn() },
  )
  await session.connect()
  factories.tts.mockClear()
  ttsCalls = 0

  // 1. prepareSpeech opens TTS stream immediately and speakSegment reuses that exact stream!
  void session.prepareSpeech?.('resp-warm-1')
  await Promise.resolve()
  expect(factories.tts).toHaveBeenCalledTimes(1)
  await session.speakSegment?.('首句预热直发。', 'resp-warm-1', { finish: true })
  expect(factories.tts).toHaveBeenCalledTimes(1)
  expect(tts1.speak).toHaveBeenCalledExactlyOnceWith('首句预热直发。')
  expect(tts1.finish).toHaveBeenCalledTimes(1)

  // 2. prepareSpeech followed by cancelSpeech (empty <spoken> or tool-call abort) immediately calls tts.close()!
  void session.prepareSpeech?.('resp-warm-abort')
  await Promise.resolve()
  await Promise.resolve()
  expect(factories.tts).toHaveBeenCalledTimes(2)
  await session.cancelSpeech()
  expect(tts2.close).toHaveBeenCalledTimes(1)

  await session.close()
})

it('ignores late onFinished/onError from retired ASR sockets during reconnect backoff and never re-opens a finished responseId', async () => {
  vi.useFakeTimers()
  try {
    const asrInstances: MockAsrInstance[] = []
    factories.asr.mockImplementation((options: AsrOptions) => {
      const handle = { options, appendPcm: vi.fn(), close: vi.fn().mockResolvedValue(undefined) }
      asrInstances.push(handle)
      return handle
    })
    const ttsInstances: Array<{ speak: ReturnType<typeof vi.fn>; finish: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> = []
    factories.tts.mockImplementation((options: TtsOptions) => {
      const handle = { speak: vi.fn(), finish: vi.fn(), close: vi.fn().mockResolvedValue(undefined) }
      ttsInstances.push(handle)
      queueMicrotask(() => { options.onReady?.() })
      return handle
    })

    const onClose = vi.fn()
    const onSpeechFinished = vi.fn()
    const provider = new AliyunSessionVoiceProvider({
      resolveConfig: () => ({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test' }),
      resolveVoice: () => 'voice',
    })
    const session = await provider.start(
      { sessionId: 's', realtimeSessionId: 'call-retired-1', voice: '', instructions: '', signal: new AbortController().signal },
      { onEvent: vi.fn(), onClose, onSpeechFinished },
    )
    const connecting = session.connect()
    asrInstances[0]?.options.onReady?.()
    await connecting

    // Retire ASR #0 -> enters 250ms reconnect backoff with asr === undefined.
    asrInstances[0]?.options.onError(new Error('drop-0'))
    // Retired ASR #0 fires late onFinished & onError repeatedly during backoff -> must be ignored!
    asrInstances[0]?.options.onFinished?.()
    asrInstances[0]?.options.onError(new Error('late-error-from-0'))
    asrInstances[0]?.options.onError(new Error('late-error-from-0-again'))
    expect(onClose).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(320)
    expect(asrInstances).toHaveLength(2)
    asrInstances[1]?.options.onReady?.()
    expect(onClose).not.toHaveBeenCalled()

    // Finished responseId must never open a second TTS stream.
    factories.tts.mockClear()
    await session.speakSegment!('第一句。', 'resp-once-1', { finish: true })
    expect(factories.tts).toHaveBeenCalledTimes(1)
    factories.tts.mock.lastCall?.[0].onFinished?.()
    expect(onSpeechFinished).toHaveBeenCalledWith('resp-once-1')

    await session.prepareSpeech!('resp-once-1')
    await expect(session.speakSegment!('迟到片段', 'resp-once-1', { finish: false })).rejects.toThrow(/finished/i)
    expect(factories.tts).toHaveBeenCalledTimes(1)

    await session.close()
  } finally {
    vi.useRealTimers()
  }
})

it('does not throw when old TTS close times out during active cancelSpeech and buffers bounded FIFO audio while ASR reconnects', async () => {
  vi.useFakeTimers()
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const asrInstances: MockAsrInstance[] = []
    factories.asr.mockImplementation((options: AsrOptions) => {
      const handle = { options, appendPcm: vi.fn(), close: vi.fn().mockResolvedValue(undefined) }
      asrInstances.push(handle)
      return handle
    })
    const ttsCloseMocks = [
      vi.fn().mockRejectedValue(new Error('Aliyun socket close timed out')),
      vi.fn().mockResolvedValue(undefined),
    ]
    const ttsInstances: Array<{ speak: ReturnType<typeof vi.fn>; finish: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> = []
    factories.tts.mockImplementation((options: TtsOptions) => {
      const close = ttsCloseMocks[ttsInstances.length] ?? vi.fn().mockResolvedValue(undefined)
      const handle = { speak: vi.fn(), finish: vi.fn(), close }
      ttsInstances.push(handle)
      queueMicrotask(() => { options.onReady?.() })
      return handle
    })

    const onClose = vi.fn()
    const provider = new AliyunSessionVoiceProvider({
      resolveConfig: () => ({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test' }),
      resolveVoice: () => 'voice',
    })
    const session = await provider.start(
      { sessionId: 's', realtimeSessionId: 'call-timeout-ring-1', voice: '', instructions: '', signal: new AbortController().signal },
      { onEvent: vi.fn(), onClose },
    )
    const connecting = session.connect()
    asrInstances[0]?.options.onReady?.()
    await connecting

    // 1. Old TTS close timeout during active-call cancelSpeech logs warning and resolves cleanly.
    await session.speakSegment!('被打断的一句', 'resp-stale-close', { finish: false })
    await expect(session.cancelSpeech()).resolves.toBeUndefined()
    expect(ttsInstances[0]?.close).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()

    await session.speakSegment!('继续正常播报', 'resp-next-ok', { finish: true })
    expect(ttsInstances[1]?.speak).toHaveBeenCalledWith('继续正常播报')

    // 2. Audio pushed during ASR reconnect is queued FIFO and flushed on onReady.
    asrInstances[0]?.options.onError(new Error('transient blip'))
    const chunkA = Buffer.from([1, 2, 3, 4])
    const chunkB = Buffer.from([5, 6])
    await session.sendAudio(chunkA)
    await session.sendAudio(chunkB)
    await vi.advanceTimersByTimeAsync(320)
    asrInstances[1]?.options.onReady?.()
    expect(asrInstances[1]?.appendPcm.mock.calls.map(call => call[0])).toEqual([chunkA, chunkB])

    // 3. Exceeding 80 KB reconnect pre-buffer trims oldest head while preserving recent FIFO tail.
    asrInstances[1]?.options.onError(new Error('overflow blip'))
    const oldHead = Buffer.alloc(40_000, 1)
    const keptMid = Buffer.alloc(40_000, 2)
    const keptTail = Buffer.alloc(10_000, 3)
    await session.sendAudio(oldHead)
    await session.sendAudio(keptMid)
    await session.sendAudio(keptTail)
    await vi.advanceTimersByTimeAsync(1_260)
    asrInstances[2]?.options.onReady?.()
    const flushed = asrInstances[2]?.appendPcm.mock.calls.map(call => call[0]) ?? []
    expect(flushed).toHaveLength(2)
    expect(flushed[0]).toEqual(keptMid)
    expect(flushed[1]).toEqual(keptTail)

    await session.close()
  } finally {
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})

it('emits onSpeechStopped for an open ASR segment on unexpected reconnect without discarding buffered audio, and skips when finalized', async () => {
  vi.useFakeTimers()
  try {
    const asrInstances: MockAsrInstance[] = []
    factories.asr.mockImplementation((options: AsrOptions) => {
      const handle = { options, appendPcm: vi.fn(), close: vi.fn().mockResolvedValue(undefined) }
      asrInstances.push(handle)
      return handle
    })
    const onEvent = vi.fn()
    const onSpeechStopped = vi.fn()
    const onFinalTranscript = vi.fn()
    const onClose = vi.fn()
    const provider = new AliyunSessionVoiceProvider({
      resolveConfig: () => ({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test' }),
      resolveVoice: () => 'voice',
    })
    const session = await provider.start(
      { sessionId: 's', realtimeSessionId: 'call-orphan-seg', voice: '', instructions: '', signal: new AbortController().signal },
      { onEvent, onClose, onSpeechStopped, onFinalTranscript },
    )
    const connecting = session.connect()
    asrInstances[0]?.options.onReady?.()
    await connecting

    // 1. Speech starts, then ASR unexpectedly disconnects before onFinal -> retires and closes orphaned segment.
    asrInstances[0]?.options.onSpeechStart?.('seg-orphan-1')
    expect(onEvent).toHaveBeenCalledWith({ type: 'user.speech.started', itemId: 'seg-orphan-1' })
    asrInstances[0]?.options.onError(new Error('unexpected drop'))
    expect(onSpeechStopped).toHaveBeenCalledExactlyOnceWith('seg-orphan-1')
    expect(onClose).not.toHaveBeenCalled()

    // Buffered audio during reconnect is preserved and flushed to the new ASR socket.
    const bufferedChunk = Buffer.from([10, 20, 30, 40])
    await session.sendAudio(bufferedChunk)
    await vi.advanceTimersByTimeAsync(320)
    expect(asrInstances).toHaveLength(2)
    asrInstances[1]?.options.onReady?.()
    expect(asrInstances[1]?.appendPcm).toHaveBeenCalledWith(bufferedChunk)

    // 2. Finalized segment followed by unexpected disconnect must NOT fabricate onSpeechStopped.
    onSpeechStopped.mockClear()
    asrInstances[1]?.options.onSpeechStart?.('seg-done-2')
    asrInstances[1]?.options.onFinal('已经说完了', 'seg-done-2')
    expect(onFinalTranscript).toHaveBeenCalledWith('seg-done-2', '已经说完了')
    asrInstances[1]?.options.onError(new Error('drop after final'))
    expect(onSpeechStopped).not.toHaveBeenCalled()

    await session.close()
  } finally {
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})

it('closes recognition handle and rejects with abort error when AbortSignal fires during recognition.start()', async () => {
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    // 1. Abort fires while recognition.start() is pending -> resolves with a live recognition session that MUST be closed.
    let resolveRecognition!: (session: {
      kind: 'aliyun'
      callId: string
      transport: 'aliyun-websocket'
      connect: () => Promise<void>
      send: () => Promise<void>
      sendAudio: () => Promise<void>
      cancelSpeech: () => Promise<void>
      close: () => Promise<void>
    }) => void
    const recognitionClose = vi.fn().mockResolvedValue(undefined)
    const onEvent = vi.fn()
    const onClose = vi.fn()
    let capturedEvents: VoiceProviderEvents | undefined

    const provider = new AliyunSessionVoiceProvider({
      resolveConfig: () => ({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test' }),
      resolveVoice: () => 'voice',
      recognition: {
        kind: 'aliyun',
        status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [], model: 'test' }),
        start: (_input, ev) => {
          capturedEvents = ev
          return new Promise((resolve) => { resolveRecognition = resolve })
        },
      },
    })

    const controller = new AbortController()
    const starting = provider.start(
      { sessionId: 's', realtimeSessionId: 'r-abort-rec', voice: '', instructions: '', signal: controller.signal },
      { onEvent, onClose },
    )
    await Promise.resolve()
    await Promise.resolve()

    // Abort in flight before recognition.start resolves.
    controller.abort(new Error('caller hung up during recognition start'))
    resolveRecognition({
      kind: 'aliyun',
      callId: 'r-abort-rec',
      transport: 'aliyun-websocket',
      connect: vi.fn().mockResolvedValue(undefined),
      send: vi.fn().mockResolvedValue(undefined),
      sendAudio: vi.fn().mockResolvedValue(undefined),
      cancelSpeech: vi.fn().mockResolvedValue(undefined),
      close: async () => {
        // Late events emitted during close must be suppressed.
        capturedEvents?.onEvent({ type: 'error', message: 'late teardown error' })
        capturedEvents?.onClose('late close')
        await recognitionClose()
      },
    })

    await expect(starting).rejects.toThrow('caller hung up during recognition start')
    expect(recognitionClose).toHaveBeenCalledTimes(1)
    expect(onEvent).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()

    // 2. Even if recognition.close() rejects during startup abort cleanup, abort error still surfaces cleanly.
    const failingClose = vi.fn().mockRejectedValue(new Error('close failed'))
    const provider2 = new AliyunSessionVoiceProvider({
      resolveConfig: () => ({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test' }),
      resolveVoice: () => 'voice',
      recognition: {
        kind: 'aliyun',
        status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [], model: 'test' }),
        start: async () => ({
          kind: 'aliyun',
          callId: 'r-abort-rec-2',
          transport: 'aliyun-websocket',
          connect: vi.fn().mockResolvedValue(undefined),
          send: vi.fn().mockResolvedValue(undefined),
          sendAudio: vi.fn().mockResolvedValue(undefined),
          cancelSpeech: vi.fn().mockResolvedValue(undefined),
          close: failingClose,
        }),
      },
    })
    const controller2 = new AbortController()
    const starting2 = provider2.startWithResolved(
      { config: { baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test' }, voice: 'voice' },
      { sessionId: 's', realtimeSessionId: 'r-abort-rec-2', voice: '', instructions: '', signal: controller2.signal },
      { onEvent: vi.fn(), onClose: vi.fn() },
    )
    controller2.abort()
    await expect(starting2).rejects.toMatchObject({ name: 'AbortError' })
    expect(failingClose).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalled()
  } finally {
    vi.restoreAllMocks()
  }
})
