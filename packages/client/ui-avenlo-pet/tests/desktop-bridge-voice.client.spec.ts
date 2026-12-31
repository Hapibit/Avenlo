import type { PetDesktopApi, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetAsset } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { describe, expect, it, vi } from 'vitest'
import { startPetDesktopBridge, type PetBridgeRemote, type PetVoiceControl } from '../src/client/desktop-bridge.ts'
import type { PetVoiceState } from '../src/client/desktop-bridge-types.ts'
import { createPetBridgeRequestController } from '../src/client/desktop-bridge-requests.ts'
import { createPetBridgeVoiceController } from '../src/client/desktop-bridge-voice.ts'
import { AsrStreamUnavailableError } from '../src/client/pet-asr-stream.ts'
import { petFixture } from './fixture.client.ts'

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((r, f) => { resolve = r; reject = f })
  return { promise, resolve, reject }
}

function bridgeFixture(initialSession: SessionId | undefined = 'session-a' as SessionId) {
  const first = petFixture()
  first.enabled = true
  first.pendingAppearance = { requestId: 'candidate', id: 'fish', version: '1', revision: 1, actions: [{ name: 'idle', role: 'idle' }] }
  let listener: ((event: PetDesktopEvent) => void) | undefined
  let activeSession: SessionId | undefined = initialSession
  const sessionListeners = new Set<() => void>()
  const asset = deferred<PetAsset>()
  const desktop: PetDesktopApi = {
    open: vi.fn<PetDesktopApi['open']>(async ({ generation }) => {
      listener?.({ type: 'ready', generation })
      listener?.({ type: 'sleep-state', generation, sleeping: false })
      listener?.({ type: 'visibility-state', generation, visible: true })
      return { generation }
    }),
    hide: vi.fn(async () => {}),
    present: vi.fn(async () => {}),
    command: vi.fn(async () => {}),
    activate: vi.fn(async () => {}),
    discard: vi.fn(async () => {}),
    notice: vi.fn(async () => {}),
    subscribe: vi.fn<PetDesktopApi['subscribe']>((handler) => {
      listener = handler
      return () => { listener = undefined }
    }),
  }
  const remote: PetBridgeRemote = {
    watch: async function* (signal: AbortSignal) {
      yield first
      await new Promise<void>((resolve) => {
        if (signal.aborted) { resolve(); return }
        signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
    },
    asset: vi.fn(async () => await asset.promise),
    catalog: vi.fn<PetBridgeRemote['catalog']>(async () => ({
      id: 'fish',
      version: '1',
      revision: 1,
      actions: [{ name: 'idle', role: 'idle', pool: 'idle' }],
      scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: {} },
    })),
    configure: vi.fn(async () => first),
    importAppearance: vi.fn(async () => first),
    play: vi.fn(),
    stop: vi.fn(async () => null),
    confirmAppearance: vi.fn(async () => ({ ...first, pendingAppearance: null, appearance: first.pendingAppearance })),
    rendererReady: vi.fn(async () => first),
    rendererDetached: vi.fn(async () => first),
    report: vi.fn(async () => 'ok' as const),
    sendInput: vi.fn<PetBridgeRemote['sendInput']>(async (_s, _t, requestId) => ({ queued: true as const, requestId })),
  }
  return {
    first,
    asset,
    desktop,
    remote,
    onError: vi.fn(),
    emit: (event: PetDesktopEvent) => listener?.(event),
    getSession: () => activeSession,
    setSession(next: SessionId | undefined) {
      activeSession = next
      for (const notify of sessionListeners) notify()
    },
    watchSession: (notify: () => void) => {
      sessionListeners.add(notify)
      return () => { sessionListeners.delete(notify) }
    },
  }
}

describe('desktop bridge ephemeral voice and single-pet call safety', () => {
  it('clears notice when PTT is released while recordSpeech is starting, cancels on closed and session change, and drops reply after session switch', async () => {
    const f = bridgeFixture('sess-1' as SessionId)
    const start1 = deferred<{ stop(): Promise<string>; cancel(): void }>()
    const start2 = deferred<{ stop(): Promise<string>; cancel(): void }>()
    const starts = [start1.promise, start2.promise]
    const capturedSignals: AbortSignal[] = []
    const recordSpeech = vi.fn((opts?: { maxDurationMs?: number; signal?: AbortSignal; onAutoStop?: () => void }) => {
      if (opts?.signal !== undefined) capturedSignals.push(opts.signal)
      return starts.shift()!
    })
    const asrGate = deferred<string>()
    const llmGate = deferred<{ ok: boolean; reply?: string }>()
    f.remote.transcribeSpeech = vi.fn((_pcm: string, signal: AbortSignal) => {
      capturedSignals.push(signal)
      return asrGate.promise
    })
    f.remote.sendEphemeralChat = vi.fn((_req, signal: AbortSignal) => {
      capturedSignals.push(signal)
      return llmGate.promise
    })

    const bridge = startPetDesktopBridge({
      remote: f.remote,
      desktop: f.desktop,
      failureText: '桌宠操作失败',
      actionFailedText: '动作未执行',
      sessionFailedText: '无法打开新会话',
      queryBalance: vi.fn(async () => null),
      startChat: vi.fn(async () => 'sess-1' as SessionId),
      newSession: vi.fn(async () => 'sess-1' as SessionId),
      currentSession: f.getSession,
      watchSession: f.watchSession,
      recordSpeech,
      onError: f.onError,
    })

    try {
      await flush()
      f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' })
      f.emit({ type: 'ready', generation: 2 }); await flush()
      f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
      f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()

      // 1. Releasing PTT while recordSpeech is starting aborts signal & publishes cleared idle notice.
      f.emit({ type: 'ptt-voice', generation: 2, active: true })
      await Promise.resolve()
      expect(capturedSignals[0]?.aborted).toBe(false)
      f.emit({ type: 'ptt-voice', generation: 2, active: false })
      await flush()
      expect(capturedSignals[0]?.aborted).toBe(true)
      expect(f.desktop.notice).toHaveBeenLastCalledWith({ generation: 2, text: '' })

      // 2. Starting new PTT is blocked while #1 is still unwinding.
      f.emit({ type: 'ptt-voice', generation: 2, active: true })
      await flush()
      expect(recordSpeech).toHaveBeenCalledTimes(1)

      // Finish unwinding #1, then start #2 and switch session while recording is active -> cancels & clears bubble!
      const rec1Cancel = vi.fn()
      start1.resolve({ stop: vi.fn(async () => ''), cancel: rec1Cancel })
      await flush()
      expect(rec1Cancel).toHaveBeenCalledOnce()

      const rec2Cancel = vi.fn()
      f.emit({ type: 'ptt-voice', generation: 2, active: true })
      start2.resolve({ stop: vi.fn(async () => 'AQID'), cancel: rec2Cancel })
      await flush()
      f.setSession('sess-2' as SessionId)
      await flush()
      expect(rec2Cancel).toHaveBeenCalledOnce()
      expect(f.desktop.notice).toHaveBeenLastCalledWith({ generation: 2, text: '' })

      // 3. Pet 'closed' cancels active ephemeral turn via cancelProjection().
      const rec3Cancel = vi.fn()
      recordSpeech.mockResolvedValueOnce({ stop: vi.fn(async () => 'AQID'), cancel: rec3Cancel })
      f.emit({ type: 'global-voice-toggle', generation: 2 })
      await flush()
      f.emit({ type: 'closed', generation: 2 })
      await flush()
      expect(rec3Cancel).toHaveBeenCalledOnce()
    } finally {
      await bridge.dispose()
      await bridge.done
    }

    // 4. Direct controller session-mismatch guard after await transcribeSpeech and await sendEphemeralChat.
    let controllerSession: SessionId | undefined = 'sess-init' as SessionId
    const presentChatReplyBubble = vi.fn()
    const lifetime = new AbortController()
    const llmResponse = deferred<{ ok: boolean; reply?: string }>()
    const asrResponse = deferred<string>()
    const directNotices: unknown[] = []
    const ctrl = createPetBridgeVoiceController({
      desktop: {
        ...f.desktop,
        notice: vi.fn(async (req) => { directNotices.push(req) }),
      },
      remote: {
        transcribeSpeech: vi.fn(() => asrResponse.promise),
        sendEphemeralChat: vi.fn(() => llmResponse.promise),
      },
      sessionFailedText: '无法打开新会话',
      lifetimeSignal: lifetime.signal,
      currentSession: () => controllerSession,
      newSession: vi.fn(async () => 'sess-init' as SessionId),
      cancelled: () => false,
      getCurrentGeneration: () => 2,
      stopSpeech: vi.fn(),
      markChatReplySeen: vi.fn(),
      presentChatReplyBubble,
      onError: f.onError,
      recordSpeech: vi.fn(async () => ({ stop: vi.fn(async () => 'AQID'), cancel: vi.fn() })),
    })

    // Session switches during sendEphemeralChat -> suppresses presentChatReplyBubble and emits terminal failed notice!
    const textTurn = ctrl.sendEphemeralText(2, '你好', 'req-1', 'att-1')
    await flush()
    controllerSession = 'sess-changed' as SessionId
    llmResponse.resolve({ ok: true, reply: '不该显示到新会话气泡' })
    await textTurn
    expect(presentChatReplyBubble).not.toHaveBeenCalled()
    expect(directNotices.at(-1)).toEqual({
      generation: 2,
      text: '已切换对话，未发出。',
      chat: 'failed',
      requestId: 'req-1',
      attemptId: 'att-1',
    })

    // Session switches during transcribeSpeech -> suppresses sendEphemeralChat & presentChatReplyBubble!
    const sendEphemeralSpy = vi.fn(async () => ({ ok: true, reply: 'ok' }))
    const ctrl2 = createPetBridgeVoiceController({
      desktop: { ...f.desktop, notice: vi.fn(async () => {}) },
      remote: {
        transcribeSpeech: vi.fn(() => asrResponse.promise),
        sendEphemeralChat: sendEphemeralSpy,
      },
      sessionFailedText: '无法打开新会话',
      lifetimeSignal: lifetime.signal,
      currentSession: () => controllerSession,
      newSession: vi.fn(async () => 'sess-changed' as SessionId),
      cancelled: () => false,
      getCurrentGeneration: () => 2,
      stopSpeech: vi.fn(),
      markChatReplySeen: vi.fn(),
      presentChatReplyBubble,
      onError: f.onError,
      recordSpeech: vi.fn(async () => ({ stop: vi.fn(async () => 'AQID'), cancel: vi.fn() })),
    })
    await ctrl2.togglePushToTalk(2, true, 'hold')
    const finishing = ctrl2.togglePushToTalk(2, false, 'hold')
    await flush()
    controllerSession = 'sess-third' as SessionId
    asrResponse.resolve('听写完成')
    await expect(finishing).resolves.toBe(false)
    expect(sendEphemeralSpy).not.toHaveBeenCalled()
    expect(presentChatReplyBubble).not.toHaveBeenCalled()
  })

  it('clears activeCall when session.start() settles in idle and checks stopCall errors & stopFence state', async () => {
    const f = bridgeFixture('sess-call' as SessionId)
    const listeners = new Set<(state: { phase: string; error?: string; muted?: boolean; outputLevel?: number }) => void>()
    let snapshot: { phase: string; error?: string; muted?: boolean; outputLevel?: number } = { phase: 'idle' }
    const setSnapshot = (next: typeof snapshot): void => {
      snapshot = next
      for (const listener of listeners) listener(snapshot)
    }

    let mode: 'blocked-idle' | 'connect-fail' | 'active' = 'blocked-idle'
    let stopThrows = false
    let fenceState: 'clear' | 'pending' | 'unknown' = 'clear'
    const stopSpy = vi.fn(async () => {
      if (stopThrows) throw new Error('stop rpc failed')
      voiceSession.callOwner = 'chat'
      voiceSession.petCallId = undefined
      setSnapshot({ phase: 'idle' })
    })
    const voiceSession = {
      callOwner: 'chat' as 'chat' | 'skydive' | 'pet',
      petCallId: undefined as string | undefined,
      get snapshot() { return snapshot },
      subscribe: (listener: (state: typeof snapshot) => void) => {
        listeners.add(listener)
        listener(snapshot)
        return () => { listeners.delete(listener) }
      },
      start: vi.fn(async (intent?: { pet?: true; petId?: string }) => {
        if (mode === 'blocked-idle') {
          fenceState = 'unknown'
          setSnapshot({ phase: 'idle', error: '上次语音启动或停止结果未确认，暂不能重拨。' })
          return
        }
        if (mode === 'connect-fail') {
          voiceSession.callOwner = intent?.pet ? 'pet' : 'chat'
          voiceSession.petCallId = intent?.pet ? intent.petId : undefined
          setSnapshot({ phase: 'connecting' })
          setSnapshot({ phase: 'idle', error: 'API Key 无效' })
          return
        }
        voiceSession.callOwner = intent?.pet ? 'pet' : 'chat'
        voiceSession.petCallId = intent?.pet ? intent.petId : undefined
        setSnapshot({ phase: 'connecting' })
        setSnapshot({ phase: 'listening' })
      }),
      stop: stopSpy,
      interrupt: vi.fn(),
      toggleMute: vi.fn(),
    }
    const voiceControl: PetVoiceControl = {
      sessionOf: () => voiceSession,
      stopFence: {
        get state() { return fenceState },
        stop: async s => s.stop(),
        retry: async () => {},
      },
    }

    const notices: unknown[] = []
    const onError = vi.fn()
    const ctrl = createPetBridgeVoiceController({
      desktop: {
        ...f.desktop,
        notice: vi.fn(async (req) => { notices.push(req) }),
      },
      remote: f.remote,
      sessionFailedText: '无法打开新会话',
      lifetimeSignal: new AbortController().signal,
      voice: () => voiceControl,
      currentSession: f.getSession,
      newSession: vi.fn(async () => 'sess-call' as SessionId),
      cancelled: () => false,
      getCurrentGeneration: () => 2,
      stopSpeech: vi.fn(),
      markChatReplySeen: vi.fn(),
      presentChatReplyBubble: vi.fn(),
      onError,
    })

    // 1. Blocked by stopFence -> settles in idle -> clears activeCall and emits failed notice.
    await ctrl.startCall({ type: 'call-request', generation: 2, requestId: 'c1' })
    expect(ctrl.hasActiveCall()).toBe(false)
    expect(notices.at(-1)).toMatchObject({ call: 'failed', text: '通话停止未确认，请稍后重试。' })

    // 2. Fails during connecting -> settles in idle -> clears activeCall and emits failed notice with reason.
    fenceState = 'clear'
    mode = 'connect-fail'
    await ctrl.startCall({ type: 'call-request', generation: 2, requestId: 'c2' })
    await flush()
    expect(ctrl.hasActiveCall()).toBe(false)
    expect(notices.at(-1)).toMatchObject({ call: 'failed', text: '通话失败：API Key 无效' })

    // 3. Active call hangup where stopFence stays unknown -> reports unconfirmed stop failure instead of ended.
    mode = 'active'
    await ctrl.startCall({ type: 'call-request', generation: 2, requestId: 'c3' })
    expect(ctrl.hasActiveCall()).toBe(true)
    fenceState = 'unknown'
    await ctrl.callControl({ type: 'call-control', generation: 2, action: 'hangup' })
    expect(ctrl.hasActiveCall()).toBe(false)
    expect(notices.at(-1)).toMatchObject({ call: 'failed', text: '通话停止未确认，请稍后重试。' })

    // 4. Hangup where session.stop() throws -> invokes onError and reports failed notice instead of swallowing.
    fenceState = 'clear'
    await ctrl.startCall({ type: 'call-request', generation: 2, requestId: 'c4' })
    stopThrows = true
    await ctrl.callControl({ type: 'call-control', generation: 2, action: 'hangup' })
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'stop rpc failed' }))
    expect(notices.at(-1)).toMatchObject({ call: 'failed', text: '通话停止未确认，请稍后重试。' })

    // 5. External initiateStop() moves phase to 'idle' while stopFence is 'pending' -> awaits retry() and emits 'ended'.
    stopThrows = false
    fenceState = 'clear'
    let currentListener: ((s: PetVoiceState) => void) | undefined
    const origSubscribe = voiceSession.subscribe
    voiceSession.subscribe = (cb) => { currentListener = cb; return origSubscribe(cb) }
    await ctrl.startCall({ type: 'call-request', generation: 2, requestId: 'c5' })
    currentListener?.({ phase: 'speaking', muted: false, outputLevel: 0.4 })
    currentListener?.({ phase: 'speaking', muted: false, outputLevel: 0.003 })
    fenceState = 'pending'
    voiceControl.stopFence!.retry = async () => { fenceState = 'clear' }
    currentListener?.({ phase: 'idle', muted: false })
    await flush()
    expect(notices.at(-1)).toMatchObject({ call: 'ended', text: '通话已结束。' })

    // 6. Active call jumping directly to idle with state.error reports 'failed' instead of 'ended'.
    fenceState = 'clear'
    await ctrl.startCall({ type: 'call-request', generation: 2, requestId: 'c6' })
    currentListener?.({ phase: 'idle', muted: false, error: 'mic disconnected' })
    await flush()
    expect(notices.at(-1)).toMatchObject({ call: 'failed', text: '通话失败：mic disconnected' })
  })

  it('clears stale PTT release notice when missing recorder without mic error, recovers hung recordSpeech unwind after 2s, and reports callStopUnconfirmed on idle LiveVoice PTT', async () => {
    vi.useFakeTimers()
    try {
      const f = bridgeFixture()
      const noticeCalls: unknown[] = []
      const desktop = {
        ...f.desktop,
        notice: vi.fn(async (req) => { noticeCalls.push(req) }),
      }

      // 1. LiveVoice PTT surfaces callStopUnconfirmed when stopFence !== clear, and clears stale release notice on normal active=false
      let fenceState: 'clear' | 'unknown' = 'unknown'
      let sessionPhase: 'idle' | 'listening' = 'idle'
      const liveSession = {
        callOwner: 'pet' as const,
        get snapshot() { return { phase: sessionPhase } },
        subscribe: () => () => {},
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
        interrupt: vi.fn(),
        toggleMute: vi.fn(),
      }
      const ctrlLive = createPetBridgeVoiceController({
        desktop,
        remote: f.remote,
        sessionFailedText: '无法打开新会话',
        lifetimeSignal: new AbortController().signal,
        voice: () => ({
          sessionOf: () => liveSession,
          stopFence: { get state() { return fenceState }, stop: async () => {}, retry: async () => {} },
        }),
        currentSession: () => 's1' as SessionId,
        newSession: vi.fn(async () => 's1' as SessionId),
        cancelled: () => false,
        getCurrentGeneration: () => 2,
        stopSpeech: vi.fn(),
        markChatReplySeen: vi.fn(),
        presentChatReplyBubble: vi.fn(),
        onError: f.onError,
      })
      await ctrlLive.togglePushToTalk(2, true, 'hold')
      expect(noticeCalls.at(-1)).toMatchObject({ call: 'failed', text: '通话停止未确认，请稍后重试。' })
      // While error holds bubble, releasing does NOT erase the error notice.
      await ctrlLive.togglePushToTalk(2, false, 'hold')
      expect(noticeCalls.at(-1)).toMatchObject({ call: 'failed', text: '通话停止未确认，请稍后重试。' })
      // Normal LiveVoice PTT session clears stale release notice on active=false.
      fenceState = 'clear'
      sessionPhase = 'listening'
      await ctrlLive.togglePushToTalk(2, true, 'hold')
      await ctrlLive.togglePushToTalk(2, false, 'hold')
      expect(noticeCalls.at(-1)).toEqual({ generation: 2, text: '' })

      // 2. Ephemeral missing recorder clears bubble unless micErrorHoldingBubble is active, and wedged recordSpeech unwind unlocks after 2s
      let mode: 'reject' | 'hang' | 'ok' = 'reject'
      const recordSpeech = vi.fn(() => {
        if (mode === 'reject') return Promise.reject(new Error('无法开启麦克风'))
        if (mode === 'hang') return new Promise<{ stop(): Promise<string>; cancel(): void }>(() => {})
        return Promise.resolve({ stop: vi.fn(async () => 'AQID'), cancel: vi.fn() })
      })
      const noticesEph: unknown[] = []
      const ctrlEph = createPetBridgeVoiceController({
        desktop: { ...f.desktop, notice: vi.fn(async (req) => { noticesEph.push(req) }) },
        remote: {
          ...f.remote,
          transcribeSpeech: vi.fn(async () => '你好'),
          sendEphemeralChat: vi.fn(async () => ({ ok: true, reply: '嗯\n我在' })),
        },
        sessionFailedText: '无法打开新会话',
        lifetimeSignal: new AbortController().signal,
        currentSession: () => 's1' as SessionId,
        newSession: vi.fn(async () => 's1' as SessionId),
        cancelled: () => false,
        getCurrentGeneration: () => 2,
        stopSpeech: vi.fn(),
        markChatReplySeen: vi.fn(),
        presentChatReplyBubble: vi.fn(),
        onError: f.onError,
        recordSpeech,
      })

      // Mic failure holds bubble across immediate release
      await ctrlEph.togglePushToTalk(2, true, 'hold')
      expect(noticesEph.at(-1)).toEqual({ generation: 2, text: '无法开启麦克风' })
      await ctrlEph.togglePushToTalk(2, false, 'hold')
      expect(noticesEph.at(-1)).toEqual({ generation: 2, text: '无法开启麦克风' })

      // Wedged recordSpeech start aborted on release -> blocked immediately, unlocked after 2000ms unwind deadline
      mode = 'hang'
      void ctrlEph.togglePushToTalk(2, true, 'hold')
      await Promise.resolve()
      await ctrlEph.togglePushToTalk(2, false, 'hold')
      expect(noticesEph.at(-1)).toEqual({ generation: 2, text: '' })
      await ctrlEph.togglePushToTalk(2, true, 'hold')
      expect(recordSpeech).toHaveBeenCalledTimes(2)
      vi.advanceTimersByTime(2000)
      mode = 'ok'
      await ctrlEph.togglePushToTalk(2, true, 'hold')
      expect(recordSpeech).toHaveBeenCalledTimes(3)

      // 3. Recognized transcript shows inline echo before primary Session submit, and failure offers voice/chat retry actions
      const sendInputFailSpy = vi.fn(async () => {
        throw new Error('尚未配置默认模型，请先在设置中选好模型哦～')
      })
      noticesEph.length = 0
      const ctrlEcho = createPetBridgeVoiceController({
        desktop: { ...f.desktop, notice: vi.fn(async (req) => { noticesEph.push(req) }) },
        remote: {
          ...f.remote,
          transcribeSpeech: vi.fn(async () => '今天晚饭吃什么好呢'),
          sendInput: sendInputFailSpy,
        },
        sessionFailedText: '无法打开新会话',
        lifetimeSignal: new AbortController().signal,
        currentSession: () => 's1' as SessionId,
        newSession: vi.fn(async () => 's1' as SessionId),
        cancelled: () => false,
        getCurrentGeneration: () => 2,
        stopSpeech: vi.fn(),
        markChatReplySeen: vi.fn(),
        presentChatReplyBubble: vi.fn(),
        onError: f.onError,
        recordSpeech,
      })
      await ctrlEcho.togglePushToTalk(2, true, 'hold')
      await ctrlEcho.togglePushToTalk(2, false, 'hold')
      expect(noticesEph.some(item => typeof item === 'object' && item !== null
        && Reflect.get(item, 'text') === '听到了「今天晚饭吃什么好呢」，正在想…')).toBe(true)
      expect(noticesEph.at(-1)).toMatchObject({
        generation: 2,
        text: '尚未配置默认模型，请先在设置中选好模型哦～',
        priority: 'interactive',
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps active TTS playing on passive petting gestures and dispatches delegated work tasks into the real Session', async () => {
    const f = bridgeFixture('sess-work' as SessionId)
    f.first.profile.startupGreeting = { enabled: false, mode: 'off' }
    let speechAborted = false
    const speechGate = deferred<undefined>()
    f.remote.sendEphemeralChat = vi.fn(async () => ({
      ok: true,
      reply: '好嘞，这个需要切到对话里认真帮你办，我这就交过去，完成后第一时间告诉你～',
      delegatedToSession: true,
      delegatedPrompt: '帮我重构登录校验逻辑',
    }))

    const bridge = startPetDesktopBridge({
      remote: f.remote,
      desktop: f.desktop,
      failureText: '桌宠操作失败',
      actionFailedText: '动作未执行',
      sessionFailedText: '无法打开新会话',
      queryBalance: vi.fn(async () => null),
      startChat: vi.fn(async () => 'sess-work' as SessionId),
      newSession: vi.fn(async () => 'sess-work' as SessionId),
      currentSession: f.getSession,
      speech: vi.fn(async (_text: string, signal: AbortSignal) => {
        signal.addEventListener('abort', () => { speechAborted = true }, { once: true })
        await speechGate.promise
      }),
      onError: f.onError,
    })

    try {
      await flush()
      f.asset.resolve({
        mime: 'video/webm',
        dataBase64: btoa('idle'),
        digest: '0'.repeat(64),
      })
      await flush()
      f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true })
      await flush()
      f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 })
      await flush()

      f.emit({
        type: 'input-request',
        generation: 2,
        text: '帮我重构登录校验逻辑',
        requestId: 'req-delegate-1',
        attemptId: 'att-delegate-1',
      })
      await flush()
      expect(f.remote.sendInput).toHaveBeenCalledWith(
        'sess-work',
        '帮我重构登录校验逻辑',
        expect.any(String),
        expect.any(AbortSignal),
      )

      // Passive head petting while TTS plays must NOT abort ongoing speech.
      f.emit({ type: 'gesture', generation: 2, gestureId: 1, kind: 'petting' })
      await flush()
      expect(speechAborted).toBe(false)
    } finally {
      speechGate.resolve(undefined)
      await bridge.dispose()
    }
  })

  it('delivers unified Session replies once via watchChatReplies without aborting TTS, reports sendInput errors, and emits terminal failed notice on session switch', async () => {
    // 1. Unified input-request routes to sendInput(req-race-1) and surfaces watchChatReplies once without double-present or aborting TTS
    const f = bridgeFixture('sess-work' as SessionId)
    f.first.profile.startupGreeting = { enabled: false, mode: 'off' }
    let replyWake: (() => void) | undefined
    const replyQueue: Array<{ requestId: string; text: string; expiresAt: number; turn: number; sessionId: string }> = []
    const sendInputGate = deferred<{ queued: true; requestId: string }>()
    f.remote.sendEphemeralChat = vi.fn(async () => ({ ok: true, reply: 'unused-reaction' }))
    f.remote.sendInput = vi.fn(() => sendInputGate.promise)
    f.remote.watchChatReplies = async function* (signal: AbortSignal) {
      const wake = () => replyWake?.()
      signal.addEventListener('abort', wake)
      try {
        while (!signal.aborted) {
          const next = replyQueue.shift()
          if (next) yield next
          else await new Promise<void>((resolve) => { replyWake = resolve })
        }
      } finally {
        signal.removeEventListener('abort', wake)
      }
    }
    let speechAborted = false
    const speech = vi.fn(async (_text: string, signal: AbortSignal) => {
      signal.addEventListener('abort', () => { speechAborted = true }, { once: true })
    })

    const bridge = startPetDesktopBridge({
      remote: f.remote,
      desktop: f.desktop,
      failureText: '桌宠操作失败',
      actionFailedText: '动作未执行',
      sessionFailedText: '无法打开新会话',
      queryBalance: vi.fn(async () => null),
      startChat: vi.fn(async () => 'sess-work' as SessionId),
      newSession: vi.fn(async () => 'sess-work' as SessionId),
      currentSession: f.getSession,
      watchSession: f.watchSession,
      proactiveVoiceEnabled: () => true,
      speech,
      onError: f.onError,
    })

    try {
      await flush()
      f.asset.resolve({ mime: 'video/webm', dataBase64: btoa('idle'), digest: '0'.repeat(64) })
      await flush()
      f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true })
      await flush()
      f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 })
      await flush()

      f.emit({
        type: 'input-request',
        generation: 2,
        text: '帮我写个脚本',
        requestId: 'req-race-1',
        attemptId: 'att-race-1',
      })
      await flush()
      expect(f.remote.sendEphemeralChat).not.toHaveBeenCalled()
      expect(f.remote.sendInput).toHaveBeenCalledWith(
        'sess-work',
        '帮我写个脚本',
        'req-race-1',
        expect.any(AbortSignal),
      )

      sendInputGate.resolve({ queued: true, requestId: 'req-race-1' })
      replyQueue.push({
        requestId: 'req-race-1',
        text: '脚本已经帮你写好啦',
        expiresAt: Date.now() + 15_000,
        turn: 1,
        sessionId: 'sess-work',
      })
      // Duplicate watchChatReplies delivery for the same requestId is deduplicated
      replyQueue.push({
        requestId: 'req-race-1',
        text: '脚本已经帮你写好啦',
        expiresAt: Date.now() + 15_000,
        turn: 1,
        sessionId: 'sess-work',
      })
      replyWake?.()
      await flush()
      const replyNotices = vi.mocked(f.desktop.notice).mock.calls
        .map(([n]) => n)
        .filter(n => n.noticeId === 'chat-reply-req-race-1')
      expect(replyNotices).toHaveLength(1)
      expect(replyNotices[0]?.text).toBe('脚本已经帮你写好啦')
      expect(speech).toHaveBeenCalledTimes(1)
      expect(speechAborted).toBe(false)

      // 2. Direct sendInput rejection calls onError and emits chat: 'failed'
      vi.mocked(f.desktop.notice).mockClear()
      f.remote.sendInput = vi.fn(async () => { throw new Error('sendInput rejected') })
      f.emit({
        type: 'input-request',
        generation: 2,
        text: '任务内容',
        requestId: 'req-del-fail',
        attemptId: 'att-del-fail',
      })
      await flush()
      expect(f.onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'sendInput rejected' }))
      expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
        generation: 2,
        chat: 'failed',
        requestId: 'req-del-fail',
        attemptId: 'att-del-fail',
        text: 'sendInput rejected',
      }))

      // 3. Session switch mid-sendInput with attemptId emits terminal chat: 'failed' immediately without blank clear overwrite
      vi.mocked(f.desktop.notice).mockClear()
      const switchGate = deferred<{ queued: true; requestId: string }>()
      f.remote.sendInput = vi.fn(() => switchGate.promise)
      f.emit({
        type: 'input-request',
        generation: 2,
        text: '切对话前发出的问题',
        requestId: 'req-switch-1',
        attemptId: 'att-switch-1',
      })
      await flush()
      f.setSession('sess-other' as SessionId)
      await flush()
      expect(f.desktop.notice).toHaveBeenCalledWith({
        generation: 2,
        text: '已切换对话，未发出。',
        chat: 'failed',
        requestId: 'req-switch-1',
        attemptId: 'att-switch-1',
      })
      expect(vi.mocked(f.desktop.notice).mock.calls.some(([n]) => n.text === '')).toBe(false)
      switchGate.resolve({ queued: true, requestId: 'req-switch-1' })
      await flush()
      const terminalMatches = vi.mocked(f.desktop.notice).mock.calls
        .map(([n]) => n)
        .filter(n => n.requestId === 'req-switch-1' && n.chat === 'failed')
      expect(terminalMatches).toHaveLength(1)
      expect(vi.mocked(f.desktop.notice).mock.calls.some(([n]) => n.chat === 'sent' && n.requestId === 'req-switch-1')).toBe(false)
    } finally {
      sendInputGate.resolve({ queued: true, requestId: 'cleanup' })
      await bridge.dispose()
      await bridge.done
    }
  })

  it('speaks local feeding fallback when tactile AI fails and respects proactiveVoiceEnabled for chat-reply and proactive TTS', async () => {
    const f = bridgeFixture('sess-feed' as SessionId)
    f.first.profile.startupGreeting = { enabled: false, mode: 'off' }
    let proactiveVoice = false
    const speech = vi.fn(async () => {})
    let replyWake: (() => void) | undefined
    const replyQueue: Array<{ requestId: string; text: string; expiresAt: number; turn: number; sessionId: string }> = []
    f.remote.recordFeedingTreat = vi.fn(async () => true)
    f.remote.sendEphemeralChat = vi.fn(async () => ({ ok: false, error: 'backend unavailable' }))
    f.remote.watchChatReplies = async function* (signal: AbortSignal) {
      const wake = () => replyWake?.()
      signal.addEventListener('abort', wake)
      try {
        while (!signal.aborted) {
          const next = replyQueue.shift()
          if (next) yield next
          else await new Promise<void>((resolve) => { replyWake = resolve })
        }
      } finally {
        signal.removeEventListener('abort', wake)
      }
    }

    const bridge = startPetDesktopBridge({
      remote: f.remote,
      desktop: f.desktop,
      failureText: '桌宠操作失败',
      actionFailedText: '动作未执行',
      sessionFailedText: '无法打开新会话',
      queryBalance: vi.fn(async () => null),
      startChat: vi.fn(async () => 'sess-feed' as SessionId),
      newSession: vi.fn(async () => 'sess-feed' as SessionId),
      currentSession: f.getSession,
      proactiveVoiceEnabled: () => proactiveVoice,
      speech,
      onError: f.onError,
    })

    try {
      await flush()
      f.asset.resolve({ mime: 'video/webm', dataBase64: btoa('idle'), digest: '0'.repeat(64) })
      await flush()
      f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true })
      await flush()
      f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 })
      await flush()

      // 1. chat-reply stays quiet when proactiveVoiceEnabled() === false, and speaks once enabled
      f.emit({ type: 'input-request', generation: 2, text: '你在吗', requestId: 'req-user-1', attemptId: 'att-user-1' })
      await flush()
      replyQueue.push({
        requestId: 'req-user-1',
        sessionId: 'sess-feed',
        turn: 1,
        text: '我在听你说呀～',
        expiresAt: Date.now() + 15_000,
      })
      replyWake?.()
      await flush()
      expect(speech).not.toHaveBeenCalled()

      proactiveVoice = true
      f.emit({ type: 'input-request', generation: 2, text: '现在呢', requestId: 'req-user-2', attemptId: 'att-user-2' })
      await flush()
      replyQueue.push({
        requestId: 'req-user-2',
        sessionId: 'sess-feed',
        turn: 2,
        text: '现在开麦陪你聊啦～',
        expiresAt: Date.now() + 15_000,
      })
      replyWake?.()
      await flush()
      expect(speech).toHaveBeenCalledWith(
        '现在开麦陪你聊啦～',
        expect.any(AbortSignal),
        expect.any(Function),
        expect.any(Function),
        'chat-reply',
        undefined,
      )

      // 2. Feeding tactile AI rejection falls back to local feeding TTS when proactiveVoiceEnabled is true
      speech.mockClear()
      proactiveVoice = true
      vi.mocked(f.remote.sendEphemeralChat).mockRejectedValueOnce(new Error('network error'))
      f.emit({ type: 'feeding', generation: 2, treat: 'meal' })
      await flush()
      expect(speech).toHaveBeenCalledWith(
        '吃饱啦，元气恢复中~',
        expect.any(AbortSignal),
        expect.any(Function),
        expect.any(Function),
        'proactive',
        undefined,
      )
    } finally {
      await bridge.dispose()
      await bridge.done
    }
  })

  it('preserves user inlineText in legacy drop-files fallback and always emits drop-reply-* notices on errors or unsupported media', async () => {
    const f = bridgeFixture()
    const notices: Array<{ generation: number; text: string; noticeId?: string }> = []
    const desktop: PetDesktopApi = {
      ...f.desktop,
      notice: vi.fn<PetDesktopApi['notice']>(async (req) => { notices.push(req) }),
    }
    const startChat = vi.fn(async () => 'session-a' as SessionId)
    const legacyCtrl = createPetBridgeRequestController({
      desktop,
      remote: f.remote,
      lifetimeSignal: new AbortController().signal,
      cancelled: () => false,
      getView: () => f.first,
      getProjection: () => undefined,
      isCurrentProjection: () => false,
      currentSession: () => 'session-a' as SessionId,
      newSession: vi.fn(async () => 'session-a' as SessionId),
      startChat,
      queryBalance: vi.fn(async () => null),
      onError: f.onError,
    })

    // 1. Legacy fallback preserves typed question alongside @paths and emits drop-reply-*
    await legacyCtrl.handleDropFiles({
      type: 'drop-files',
      generation: 2,
      paths: ['/tmp/spec.md'],
      inlineText: '帮我提炼重点',
      mode: 'ask',
    })
    expect(startChat).toHaveBeenCalledWith('帮我提炼重点\n\n@/tmp/spec.md', expect.any(String), expect.any(AbortSignal))
    expect(notices.at(-1)?.noticeId).toMatch(/^drop-reply-/u)

    // 2. Pathless inlineImages without sendRichInput emits drop-reply-* notice instead of silently hanging
    await legacyCtrl.handleDropFiles({
      type: 'drop-files',
      generation: 2,
      paths: [],
      inlineImages: [{ name: 'shot.png', mime: 'image/png', dataBase64: 'AAAA' }],
      mode: 'ask',
    })
    expect(notices.at(-1)?.noticeId).toMatch(/^drop-reply-/u)

    // 3. sendRichInput throwing still emits drop-reply-* notice to clear pending thinking state
    const richCtrl = createPetBridgeRequestController({
      desktop,
      remote: {
        ...f.remote,
        sendRichInput: vi.fn(async () => { throw new Error('rpc down') }),
      },
      lifetimeSignal: new AbortController().signal,
      cancelled: () => false,
      getView: () => f.first,
      getProjection: () => undefined,
      isCurrentProjection: () => false,
      currentSession: () => 'session-a' as SessionId,
      newSession: vi.fn(async () => 'session-a' as SessionId),
      startChat,
      queryBalance: vi.fn(async () => null),
      onError: f.onError,
    })
    await richCtrl.handleDropFiles({
      type: 'drop-files',
      generation: 2,
      paths: ['/tmp/spec.md'],
      mode: 'kb',
    })
    expect(notices.at(-1)?.noticeId).toMatch(/^drop-reply-/u)

    // 4. sendRichInput returning ok with warning surfaces the warning instead of unconditional dropKbSuccess
    const sendRichInput = vi.fn<NonNullable<PetBridgeRemote['sendRichInput']>>()
      .mockResolvedValueOnce({ ok: true, mode: 'kb', warning: 'pet: 已保存文件，但尚不可直接检索：scan.pdf（扫描件需启用 OCR 后才可检索）' })
      .mockResolvedValueOnce({ ok: true, mode: 'kb' })
    const kbCtrl = createPetBridgeRequestController({
      desktop,
      remote: { ...f.remote, sendRichInput },
      lifetimeSignal: new AbortController().signal,
      cancelled: () => false,
      getView: () => f.first,
      getProjection: () => undefined,
      isCurrentProjection: () => false,
      currentSession: () => 'session-a' as SessionId,
      newSession: vi.fn(async () => 'session-a' as SessionId),
      startChat,
      queryBalance: vi.fn(async () => null),
      onError: f.onError,
    })
    await kbCtrl.handleDropFiles({ type: 'drop-files', generation: 2, paths: ['/tmp/scan.pdf'], mode: 'kb' })
    expect(notices.at(-1)?.text).toBe('已保存文件，但尚不可直接检索：scan.pdf（扫描件需启用 OCR 后才可检索）')
    await kbCtrl.handleDropFiles({ type: 'drop-files', generation: 2, paths: ['/tmp/ok.md'], mode: 'kb' })
    expect(notices.at(-1)?.text).toBe('嚼嚼嚼~ 资料已经顺利收进知识库啦！')
  })

  it('prevents feeding triple-bubble flicker, feeds tactile continuity trail, avoids newSession self-cancel, echoes voice transcript, and shields PTT + chat-affect grace', async () => {
    vi.useFakeTimers()
    try {
      const f = bridgeFixture()
      let activeSession: SessionId | undefined
      const sessionListeners = new Set<() => void>()
      f.first.profile.startupGreeting = { enabled: false, mode: 'off' }
      f.remote.recordGesture = vi.fn(async () => true)
      f.remote.recordFeedingTreat = vi.fn(async () => true)
      f.remote.sendInput = vi.fn(async () => ({ queued: true as const, requestId: 'del-req' }))
      f.remote.transcribeSpeech = vi.fn(async () => '帮我把这段改成异步')
      f.remote.sendEphemeralChat = vi.fn(async () => ({ ok: true, reply: '好耶，太棒啦！我这就开心帮你弄~' }))
      let resolveSpeech: (() => void) | undefined
      const speech = vi.fn(async (_text, signal: AbortSignal, openMouth: () => void) => {
        openMouth()
        await new Promise<void>((resolve) => {
          resolveSpeech = resolve
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      })
      const stop = vi.fn(async () => btoa('pcm16'))
      const cancel = vi.fn()
      const recordSpeech = vi.fn(async () => ({ stop, cancel }))

      const bridge = startPetDesktopBridge({
        remote: f.remote,
        desktop: f.desktop,
        failureText: '桌宠操作失败',
        actionFailedText: '动作未执行',
        sessionFailedText: '请先选择一个对话。',
        queryBalance: vi.fn(async () => null),
        startChat: vi.fn(async () => 's' as SessionId),
        newSession: vi.fn(async () => {
          activeSession = 'delegated-sess-1' as SessionId
          for (const listener of sessionListeners) listener()
          return activeSession
        }),
        currentSession: () => activeSession,
        watchSession: (listener) => {
          sessionListeners.add(listener)
          return () => { sessionListeners.delete(listener) }
        },
        proactiveVoiceEnabled: () => true,
        speech,
        recordSpeech,
        onError: f.onError,
      })

      try {
        await Promise.resolve(); await Promise.resolve()
        f.asset.resolve({ mime: 'video/webm', dataBase64: btoa('idle'), digest: '0'.repeat(64) })
        await Promise.resolve(); await Promise.resolve()
        f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true })
        await Promise.resolve(); await Promise.resolve()
        f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 })
        await Promise.resolve(); await Promise.resolve()

        // 1. Feeding success does NOT emit static fedWarmBubble before AI reply, and real TTS openMouth()
        //    emits speaking:true immediately so desktop bubble WebAudio sfx stops without 1.4s overlap
        f.emit({ type: 'feeding', generation: 2, treat: 'drink' })
        await vi.advanceTimersByTimeAsync(1)
        const noticeTextsAfterDrink = vi.mocked(f.desktop.notice).mock.calls.map(([n]) => n.text)
        expect(noticeTextsAfterDrink).not.toContain('一口冰西瓜，清凉回血~')
        expect(f.remote.sendEphemeralChat).toHaveBeenCalledWith(
          expect.objectContaining({ displayUserText: '（投喂了小鱼：冰西瓜）' }),
          expect.any(AbortSignal),
        )
        expect(f.desktop.command).toHaveBeenCalledWith(expect.objectContaining({ kind: 'chat-affect', generation: 2, mood: 'happy' }))
        expect(f.desktop.command).toHaveBeenCalledWith(expect.objectContaining({ kind: 'speaking', generation: 2, speaking: true }))
        resolveSpeech?.()
        await vi.advanceTimersByTimeAsync(1)

        // 2. Subsequent gesture after cooldown carries prior tactile trail in prompt & natural Chinese displayUserText
        await vi.advanceTimersByTimeAsync(13_000)
        vi.mocked(f.remote.sendEphemeralChat).mockClear()
        f.emit({ type: 'gesture', generation: 2, gestureId: 9, kind: 'soothe' })
        await vi.advanceTimersByTimeAsync(1)
        const gestureCall = vi.mocked(f.remote.sendEphemeralChat).mock.calls[0]?.[0]
        expect(gestureCall?.displayUserText).toBe('（对小鱼：顺毛安抚）')
        expect(gestureCall?.text).toContain('投喂冰西瓜')

        // 3. Active PTT blocks explain reaction; voice transcript echoes and direct newSession() sends cleanly without self-abort
        await vi.advanceTimersByTimeAsync(13_000)
        vi.mocked(f.remote.sendEphemeralChat).mockClear()
        f.emit({ type: 'bubble-action', generation: 2, actionId: 'voice-reply' })
        await vi.advanceTimersByTimeAsync(1)
        expect(bridge.notifyExplainReaction?.({ kind: 'aha', topic: '异步改造' })).toBe(false)

        f.emit({ type: 'bubble-action', generation: 2, actionId: 'voice-reply-send' })
        await vi.advanceTimersByTimeAsync(1)
        const transcriptNotice = vi.mocked(f.desktop.notice).mock.calls
          .map(([notice]) => notice)
          .find(notice => notice.noticeId?.startsWith('voice-transcript-') === true)
        expect(transcriptNotice).toMatchObject({ generation: 2, text: '帮我把这段改成异步' })
        expect(f.remote.sendEphemeralChat).not.toHaveBeenCalled()
        expect(f.remote.sendInput).toHaveBeenCalledWith(
          'delegated-sess-1',
          '帮我把这段改成异步',
          expect.any(String),
          expect.any(AbortSignal),
        )
        expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ text: '已切换对话，未发出。' }))
      } finally {
        await bridge.dispose()
        await bridge.done
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('guards PTT against feeding fallback & background chat replies, handles async watchSession on direct newSession, and forwards global hotkey hint', async () => {
    const f = bridgeFixture()
    let activeSession: SessionId | undefined
    const sessionListeners = new Set<() => void>()
    let pushReply: ((reply: { requestId: string; sessionId: string; turn: number; text: string; expiresAt: number }) => void) | undefined
    f.first.profile.startupGreeting = { enabled: false, mode: 'off' }
    f.remote.recordFeedingTreat = vi.fn(async () => true)
    let capturedVoiceRequestId = ''
    f.remote.sendInput = vi.fn(async (_sid: SessionId, _text: string, requestId: string) => {
      capturedVoiceRequestId = requestId
      return { queued: true as const, requestId }
    })
    f.remote.transcribeSpeech = vi.fn(async () => '异步切会话')
    f.remote.sendEphemeralChat = vi.fn(async () => ({ ok: true, reply: 'tactile-only' }))
    f.remote.watchChatReplies = async function* (signal) {
      while (!signal.aborted) {
        const next = await new Promise<{
          requestId: string
          sessionId: string
          turn: number
          text: string
          expiresAt: number
        } | undefined>((resolve) => {
          pushReply = resolve
          signal.addEventListener('abort', () => { resolve(undefined) }, { once: true })
        })
        if (next !== undefined) yield next
      }
    }
    const stop = vi.fn(async () => btoa('pcm16'))
    const cancel = vi.fn()
    const recordSpeech = vi.fn(async () => ({ stop, cancel }))

    const bridge = startPetDesktopBridge({
      remote: f.remote,
      desktop: f.desktop,
      failureText: '桌宠操作失败',
      actionFailedText: '动作未执行',
      sessionFailedText: '请先选择一个对话。',
      queryBalance: vi.fn(async () => null),
      startChat: vi.fn(async () => 's' as SessionId),
      newSession: vi.fn(async () => {
        activeSession = 'delegated-async-sess' as SessionId
        queueMicrotask(() => {
          for (const listener of sessionListeners) listener()
        })
        return activeSession
      }),
      currentSession: () => activeSession,
      watchSession: (listener) => {
        sessionListeners.add(listener)
        return () => { sessionListeners.delete(listener) }
      },
      recordSpeech,
      onError: f.onError,
    })

    try {
      await flush()
      f.asset.resolve({ mime: 'video/webm', dataBase64: btoa('idle'), digest: '0'.repeat(64) })
      await flush()
      f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true })
      await flush()
      f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 })
      await flush()
      f.emit({ type: 'visibility-state', generation: 2, visible: true })
      f.emit({ type: 'sleep-state', generation: 2, sleeping: false })
      await flush()

      // 1. Global hotkey starts toggle PTT with custom hotkey hint
      f.emit({ type: 'global-voice-toggle', generation: 2 })
      await flush()
      expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
        generation: 2,
        text: '正在听你说，再按一次快捷键发送…',
        actionHint: 'listen',
      }))

      // 2. Feeding fallback and background watchChatReplies bubbles are both shielded during active PTT
      vi.mocked(f.desktop.notice).mockClear()
      f.emit({ type: 'feeding', generation: 2, treat: 'meal' })
      pushReply?.({
        requestId: 'bg-reply-1',
        sessionId: '',
        turn: 1,
        text: '后台插嘴气泡',
        expiresAt: Date.now() + 60_000,
      })
      await flush()
      expect(f.desktop.notice).not.toHaveBeenCalled()

      // 3. Releasing via global-voice-toggle dispatches cleanly to sendInput even when watchSession fires async after newSession()
      f.emit({ type: 'global-voice-toggle', generation: 2 })
      await flush()
      expect(f.remote.sendInput).toHaveBeenCalledWith(
        'delegated-async-sess',
        '异步切会话',
        expect.any(String),
        expect.any(AbortSignal),
      )
      pushReply?.({
        requestId: capturedVoiceRequestId,
        sessionId: 'delegated-async-sess',
        turn: 1,
        text: '已同步在主会话中为你处理~',
        expiresAt: Date.now() + 60_000,
      })
      await flush()
      expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
        generation: 2,
        text: '已同步在主会话中为你处理~',
      }))
    } finally {
      await bridge.dispose()
      await bridge.done
    }
  })

  it('delivers watchChatReplies under isSilent without TTS and clears voice-transcript pending on session switch', async () => {
    const f = bridgeFixture('sess-a' as SessionId)
    f.first.profile.startupGreeting = { enabled: false, mode: 'off' }
    let silent = true
    let pushReply: ((reply: {
      requestId: string
      sessionId: string
      turn: number
      text: string
      expiresAt: number
    }) => void) | undefined
    const sendInputGate = deferred<{ queued: true; requestId: string }>()
    f.remote.sendInput = vi.fn(() => sendInputGate.promise)
    f.remote.transcribeSpeech = vi.fn(async () => '帮我看下日志')
    f.remote.watchChatReplies = async function* (signal) {
      while (!signal.aborted) {
        const next = await new Promise<{
          requestId: string
          sessionId: string
          turn: number
          text: string
          expiresAt: number
        } | undefined>((resolve) => {
          pushReply = resolve
          signal.addEventListener('abort', () => { resolve(undefined) }, { once: true })
        })
        if (next !== undefined) yield next
      }
    }
    const speech = vi.fn(async () => {})
    const recordSpeech = vi.fn(async () => ({ stop: vi.fn(async () => btoa('pcm16')), cancel: vi.fn() }))
    const bridge = startPetDesktopBridge({
      remote: f.remote,
      desktop: f.desktop,
      failureText: '桌宠操作失败',
      actionFailedText: '动作未执行',
      sessionFailedText: '请先选择一个对话。',
      queryBalance: vi.fn(async () => null),
      startChat: vi.fn(async () => 'sess-a' as SessionId),
      newSession: vi.fn(async () => 'sess-a' as SessionId),
      currentSession: f.getSession,
      watchSession: f.watchSession,
      isSilent: () => silent,
      proactiveVoiceEnabled: () => true,
      speech,
      recordSpeech,
      onError: f.onError,
    })

    try {
      await flush()
      f.asset.resolve({ mime: 'video/webm', dataBase64: btoa('idle'), digest: '0'.repeat(64) })
      await flush()
      f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true })
      await flush()
      f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 })
      await flush()

      pushReply?.({
        requestId: 'silent-reply-1',
        sessionId: 'sess-a',
        turn: 1,
        text: '静默模式下也看得到回复',
        expiresAt: Date.now() + 60_000,
      })
      await flush()
      expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
        noticeId: 'chat-reply-silent-reply-1',
        text: '静默模式下也看得到回复',
      }))
      expect(speech).not.toHaveBeenCalled()

      silent = false
      vi.mocked(f.desktop.notice).mockClear()
      f.emit({ type: 'bubble-action', generation: 2, actionId: 'voice-reply' })
      await flush()
      f.emit({ type: 'bubble-action', generation: 2, actionId: 'voice-reply-send' })
      await flush()
      const transcriptNotices = vi.mocked(f.desktop.notice).mock.calls
        .map(([notice]) => notice)
        .filter(notice => notice.noticeId?.startsWith('voice-transcript-') === true)
      expect(transcriptNotices).toContainEqual(expect.objectContaining({
        text: '帮我看下日志',
      }))
      f.setSession('sess-b' as SessionId)
      await flush()
      expect(f.desktop.notice).toHaveBeenCalledWith({
        generation: 2,
        text: '已切换对话，未发出。',
      })
    } finally {
      sendInputGate.resolve({ queued: true, requestId: 'cleanup' })
      await bridge.dispose()
      await bridge.done
    }
  })

  it('bypasses tactile cooldown on tail-slap and drops stale in-flight petting AI replies', async () => {
    const f = bridgeFixture()
    f.first.profile.startupGreeting = { enabled: false, mode: 'off' }
    const pettingReply = deferred<{ ok: true; reply: string }>()
    const tailSlapReply = deferred<{ ok: true; reply: string }>()
    f.remote.recordGesture = vi.fn(async () => true)
    f.remote.sendEphemeralChat = vi.fn()
      .mockImplementationOnce(() => pettingReply.promise)
      .mockImplementationOnce(() => tailSlapReply.promise)

    const bridge = startPetDesktopBridge({
      remote: f.remote,
      desktop: f.desktop,
      failureText: '桌宠操作失败',
      actionFailedText: '动作未执行',
      sessionFailedText: '请先选择一个对话。',
      queryBalance: vi.fn(async () => null),
      startChat: vi.fn(async () => 's' as SessionId),
      newSession: vi.fn(async () => 's' as SessionId),
      currentSession: f.getSession,
      watchSession: f.watchSession,
      onError: () => {},
    })
    try {
      f.asset.resolve({ mime: 'video/webm', digest: 'a'.repeat(64), dataBase64: btoa('idle') })
      await flush()
      f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true })
      await flush()
      f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 })
      await flush()

      f.emit({ type: 'gesture', generation: 2, gestureId: 1, kind: 'petting' })
      await flush()
      expect(f.remote.sendEphemeralChat).toHaveBeenCalledTimes(1)

      // Immediate tail-slap bypasses 12s cooldown and aborts/supersedes stale petting request
      f.emit({ type: 'gesture', generation: 2, gestureId: 2, kind: 'tail-slap' })
      await flush()
      expect(f.remote.sendEphemeralChat).toHaveBeenCalledTimes(2)

      vi.mocked(f.desktop.notice).mockClear()
      pettingReply.resolve({ ok: true, reply: '过期摸头夸夸' })
      await flush()
      expect(vi.mocked(f.desktop.notice).mock.calls.map(([n]) => n.text)).not.toContain('过期摸头夸夸')

      tailSlapReply.resolve({ ok: true, reply: '哼！甩尾警告！' })
      await flush()
      expect(vi.mocked(f.desktop.notice).mock.calls.map(([n]) => n.text)).toContain('哼！甩尾警告！')
    } finally {
      await bridge.dispose()
      await bridge.done
    }
  })

  it('strictly honors silentNotice quiet contract without triggering unsolicited TTS even when proactive voice is enabled', async () => {
    const f = bridgeFixture()
    f.first.renderer.ready = true
    f.first.pendingAppearance = null
    f.first.appearance = { id: 'fish', version: '1', revision: 1, actions: [{ name: 'idle', role: 'idle' }] }
    f.first.profile.startupGreeting = { enabled: false, mode: 'off' }
    f.first.profile.voiceBroadcast = true
    f.first.profile.proactiveChat = {
      enabled: true,
      vibePreset: 'normal-buddy',
      voiceEnabled: true,
    }
    const speechSpy = vi.fn(async () => {})
    const whisperQueue: import('@deepseek-ai/dsh-avenlo-pet/types').PetWhisperView[] = []
    let wakeWhisper: (() => void) | undefined
    const pushWhisper = (item: import('@deepseek-ai/dsh-avenlo-pet/types').PetWhisperView): void => {
      whisperQueue.push(item)
      wakeWhisper?.()
      wakeWhisper = undefined
    }
    f.remote.watchWhisper = async function* (signal: AbortSignal) {
      while (!signal.aborted) {
        if (whisperQueue.length > 0) {
          yield whisperQueue.shift()!
          continue
        }
        await new Promise<void>((resolve) => {
          wakeWhisper = resolve
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      }
    }

    f.remote.requestWhisper = vi.fn<NonNullable<PetBridgeRemote['requestWhisper']>>(
      async (_sid, reqId) => ({ queued: true as const, requestId: reqId }),
    )
    f.remote.cancelWhisper = vi.fn<NonNullable<PetBridgeRemote['cancelWhisper']>>(async () => true)
    const origOpen = f.desktop.open
    f.desktop.open = vi.fn<PetDesktopApi['open']>(async (req) => {
      const res = await origOpen(req)
      f.emit({ type: 'ready', petId: 'avenlo-pet', ownerToken: 'owner-quiet-test', generation: req.generation })
      f.emit({ type: 'sleep-state', petId: 'avenlo-pet', ownerToken: 'owner-quiet-test', generation: req.generation, sleeping: false })
      f.emit({ type: 'visibility-state', petId: 'avenlo-pet', ownerToken: 'owner-quiet-test', generation: req.generation, visible: true })
      return res
    })

    const bridge = startPetDesktopBridge({
      petId: 'avenlo-pet',
      ownerToken: 'owner-quiet-test',
      remote: f.remote,
      desktop: f.desktop,
      failureText: '桌宠操作失败',
      actionFailedText: '动作未执行',
      sessionFailedText: '请先选择一个对话。',
      queryBalance: vi.fn(async () => null),
      startChat: vi.fn(async () => 's' as SessionId),
      newSession: vi.fn(async () => 's' as SessionId),
      currentSession: f.getSession,
      watchSession: f.watchSession,
      speech: speechSpy,
      proactiveVoiceEnabled: () => true,
      onError: () => {},
    })
    try {
      f.asset.resolve({ mime: 'video/webm', digest: 'a'.repeat(64), dataBase64: btoa('idle') })
      await flush()
      const openedGen = vi.mocked(f.desktop.open).mock.calls[0]?.[0]?.generation ?? 1
      const presentedReqId = vi.mocked(f.desktop.present).mock.calls[0]?.[0]?.requestId ?? 'active'
      f.emit({ type: 'prepared', petId: 'avenlo-pet', ownerToken: 'owner-quiet-test', generation: openedGen, requestId: presentedReqId, appearanceRevision: 1, ok: true })
      await flush()
      f.emit({ type: 'activated', petId: 'avenlo-pet', ownerToken: 'owner-quiet-test', generation: openedGen, requestId: presentedReqId, appearanceRevision: 1 })
      await flush()

      pushWhisper({
        petId: 'avenlo-pet' as never,
        sessionId: 'sess-1' as SessionId,
        requestId: 'silent-notice-quiet-1',
        generation: openedGen,
        text: '写累了记得喝口水～',
        expiresAt: Date.now() + 15_000,
        silentNotice: true,
      })
      await flush()
      expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
        generation: openedGen,
        text: '写累了记得喝口水～',
      }))
      expect(speechSpy).not.toHaveBeenCalled()
    } finally {
      await bridge.dispose()
      await bridge.done
    }
  })

  it('short-circuits streaming ASR to batch transcription for 60s on STREAMING_UNSUPPORTED_FOR_PROVIDER and retries after TTL', async () => {
    vi.useFakeTimers()
    try {
      const f = bridgeFixture('sess-short' as SessionId)
      const recordSpeechStream = vi.fn(async () => {
        const err = Object.assign(
          new AsrStreamUnavailableError('Streaming ASR is only available for Aliyun Bailian; use batch transcription for openai-compatible.'),
          { code: 'STREAMING_UNSUPPORTED_FOR_PROVIDER' },
        )
        throw err
      })
      const recordSpeech = vi.fn(async () => ({
        stop: vi.fn(async () => 'AQID'),
        cancel: vi.fn(),
      }))
      const transcribeSpeech = vi.fn(async () => '批量识别结果')
      const sendInput = vi.fn(async (_sid: SessionId, _text: string, requestId: string) => ({ queued: true as const, requestId }))

      const ctrl = createPetBridgeVoiceController({
        desktop: { ...f.desktop, notice: vi.fn(async () => {}) },
        remote: { transcribeSpeech, sendInput },
        sessionFailedText: '无法打开新会话',
        lifetimeSignal: new AbortController().signal,
        currentSession: () => 'sess-short' as SessionId,
        newSession: vi.fn(async () => 'sess-short' as SessionId),
        cancelled: () => false,
        getCurrentGeneration: () => 2,
        stopSpeech: vi.fn(),
        markChatReplySeen: vi.fn(),
        presentChatReplyBubble: vi.fn(),
        onError: f.onError,
        recordSpeech,
        recordSpeechStream,
      })

      // First PTT attempts streaming, falls back immediately to batch.
      await ctrl.togglePushToTalk(2, true, 'hold')
      await ctrl.togglePushToTalk(2, false, 'hold')
      expect(recordSpeechStream).toHaveBeenCalledTimes(1)
      expect(recordSpeech).toHaveBeenCalledTimes(1)
      expect(transcribeSpeech).toHaveBeenCalledTimes(1)

      // Second PTT within 60s skips the failing WS handshake and goes straight to batch.
      vi.advanceTimersByTime(30_000)
      await ctrl.togglePushToTalk(2, true, 'hold')
      await ctrl.togglePushToTalk(2, false, 'hold')
      expect(recordSpeechStream).toHaveBeenCalledTimes(1)
      expect(recordSpeech).toHaveBeenCalledTimes(2)
      expect(transcribeSpeech).toHaveBeenCalledTimes(2)

      // After 60s TTL expires (and even via message-only fallback without .code), streaming is re-attempted once.
      recordSpeechStream.mockImplementationOnce(async () => {
        throw new AsrStreamUnavailableError('Streaming ASR is only available for Aliyun Bailian; use batch transcription for openai-compatible.')
      })
      vi.advanceTimersByTime(30_001)
      await ctrl.togglePushToTalk(2, true, 'hold')
      await ctrl.togglePushToTalk(2, false, 'hold')
      expect(recordSpeechStream).toHaveBeenCalledTimes(2)
      expect(recordSpeech).toHaveBeenCalledTimes(3)

      // Immediately re-short-circuited after the message-only detection too.
      await ctrl.togglePushToTalk(2, true, 'hold')
      await ctrl.togglePushToTalk(2, false, 'hold')
      expect(recordSpeechStream).toHaveBeenCalledTimes(2)
      expect(recordSpeech).toHaveBeenCalledTimes(4)
    } finally {
      vi.useRealTimers()
    }
  })
})
