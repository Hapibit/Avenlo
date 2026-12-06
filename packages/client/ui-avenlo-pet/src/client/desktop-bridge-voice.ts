/** Voice call coordination, ephemeral PTT/ASR voice reply turns, and LiveVoice PTT integration for the desktop pet bridge. */
import type { PetDesktopApi, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { zh, type PetKey } from './locales.ts'
import { randomUUID } from './uuid.ts'
import {
  sanitizeNoticeText,
  type PetBridgeOptions,
  type PetBridgeRemote,
  type PetCallPresentation,
  type PetCopyTranslate,
  type PetVoiceControl,
  type PetVoiceCoordinator,
  type PetVoiceCoordinatorOptions,
  type PetVoiceParticipant,
  type PetVoiceSession,
  type PetVoiceState,
  type PetVoiceStopFence,
} from './desktop-bridge-types.ts'

function resolveCallPhaseStatus(
  speaking: boolean,
  phase: string,
  translate?: PetCopyTranslate,
): string {
  const key: PetKey = speaking
    ? 'callSpeaking'
    : phase === 'working'
      ? 'callWorking'
      : phase === 'muted'
        ? 'callMuted'
        : 'callActive'
  return translate ? translate(key) : zh[key]
}

function voiceOutputLevel(state: PetVoiceState): number {
  const level = state.outputLevel ?? 0
  return state.phase === 'speaking' && Number.isFinite(level) && level > 0.01 ? Math.min(1, level) : 0
}

/**
 * Coordinate playback requests sharing the same local voice output.
 * @param options 同一 Client 内的现有会话、语音和桌面入口。
 * @returns 可跨桌宠桥共享且可释放的协调器。
 */
export function createPetVoiceCoordinator(options: PetVoiceCoordinatorOptions): PetVoiceCoordinator {
  const { desktop, ownerToken, t, newSession, currentSession, voice, watchActivity, sessionFailedText, onError, onRecovered } = options
  type PendingNotice = { state: PetCallPresentation; text: string; sessionId: SessionId | string | undefined; muted: boolean | undefined }
  type Member = { petId: string; generation: number; suspended?: boolean; pending?: PendingNotice; outputLevel?: number }
  type Call = {
    readonly external: boolean
    members: Map<symbol, Member>
    sessionId: SessionId | string | undefined
    session: PetVoiceSession | undefined
    unsubscribe: (() => void) | undefined
    started: boolean
    wasActive: boolean
    presentation: PetCallPresentation
    text: string
    publishedSessionId: SessionId | string | undefined
    outputLevel: number
    muted: boolean | undefined
    ownerFence: PetVoiceStopFence | undefined
  }
  type StopOutcome = 'stopped' | 'failed' | 'timeout'
  type StopFence = { retry: () => Promise<void>; state: 'pending' | 'failed'; bounded: Promise<StopOutcome> }
  let disposed = false
  const isDisposed = (): boolean => disposed
  let active: Call | undefined
  let fence: StopFence | undefined
  let stopUnconfirmed = false
  const observers = new Map<symbol, Member>()

  const notice = (member: Member, state: PetCallPresentation, text: string, sessionId?: SessionId | string, muted?: boolean): void => {
    if (member.suspended) { member.pending = { state, text, sessionId, muted }; return }
    void desktop.notice({
      petId: member.petId, generation: member.generation, call: state, text: sanitizeNoticeText(text) || '...',
      ...(ownerToken === undefined ? {} : { ownerToken }),
      ...(sessionId === undefined ? {} : { sessionId: String(sessionId) }),
      ...(muted === undefined ? {} : { muted }),
    }).catch(onError)
  }
  const outputLevel = (member: Member, level: number): void => {
    if (member.suspended || (member.outputLevel ?? 0) === level) return
    member.outputLevel = level
    void desktop.command({
      kind: 'speaking', generation: member.generation, petId: member.petId, speaking: level > 0, level,
      ...(ownerToken === undefined ? {} : { ownerToken }),
    }).catch(onError)
  }
  const publish = (call: Call, state: PetCallPresentation, text: string, muted?: boolean): void => {
    const nextMuted = muted ?? call.muted
    if (call.presentation === state && call.text === text && call.publishedSessionId === call.sessionId && call.muted === nextMuted) return
    call.presentation = state
    call.text = text
    call.publishedSessionId = call.sessionId
    call.muted = nextMuted
    for (const member of call.members.values()) notice(member, state, text, call.sessionId, call.muted)
  }
  const stopSession = (action: () => Promise<void>, retry: () => Promise<void>): StopFence => {
    const entry: StopFence = { retry, state: 'pending', bounded: Promise.resolve('timeout') }
    fence = entry
    const completed: Promise<StopOutcome> = Promise.resolve().then(action).then(() => {
      if (fence === entry) {
        fence = undefined
        if (stopUnconfirmed) { stopUnconfirmed = false; onRecovered?.() }
      }
      return 'stopped'
    }, (error: unknown) => {
      if (fence === entry) { entry.state = 'failed'; stopUnconfirmed = true }
      onError(error)
      return 'failed'
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<StopOutcome>((resolve) => { timer = setTimeout(() => { resolve('timeout') }, 3000) })
    entry.bounded = Promise.race([completed, timeout]).then((outcome) => {
      clearTimeout(timer)
      if (outcome === 'timeout' && fence === entry) {
        stopUnconfirmed = true
        onError(new Error('pet: voice stop unconfirmed'))
      }
      return outcome
    })
    return entry
  }
  const retire = async (call: Call, state: PetCallPresentation, text: string, notifyMembers: boolean, stop: boolean): Promise<void> => {
    if (active !== call) { if (fence !== undefined) await fence.bounded; return }
    active = undefined
    const members = [...call.members.values()]
    call.members.clear()
    for (const member of members) outputLevel(member, 0)
    const unsubscribe = call.unsubscribe
    call.unsubscribe = undefined
    if (unsubscribe !== undefined) {
      try { unsubscribe() } catch (error) { onError(error) }
    }
    const session = call.session
    if (!stop || !call.started || session === undefined) {
      if (notifyMembers) for (const member of members) notice(member, state, text, call.sessionId)
      return
    }
    if (notifyMembers) for (const member of members) notice(member, 'connecting', '正在结束通话…', call.sessionId, call.muted)
    const ownerFence = call.ownerFence
    const outcome = await stopSession(
      () => ownerFence !== undefined ? ownerFence.stop(session) : session.stop(),
      () => ownerFence !== undefined ? ownerFence.retry() : session.stop(),
    ).bounded
    if (notifyMembers) for (const member of members) {
      notice(member, outcome === 'stopped' ? state : 'failed', outcome === 'stopped' ? text : '通话停止未确认，请稍后重试。', call.sessionId)
    }
  }
  const retirePendingStop = async (call: Call, errorText?: string): Promise<void> => {
    if (active !== call) { if (fence !== undefined) await fence.bounded; return }
    const ownerFence = call.ownerFence
    if (ownerFence === undefined) {
      await retire(call, errorText ? 'failed' : 'ended', errorText ? `通话失败：${errorText}` : '通话已结束。', true, false)
      return
    }
    active = undefined
    const members = [...call.members.values()]
    call.members.clear()
    for (const member of members) outputLevel(member, 0)
    const unsubscribe = call.unsubscribe
    call.unsubscribe = undefined
    if (unsubscribe !== undefined) {
      try { unsubscribe() } catch (error) { onError(error) }
    }
    for (const member of members) notice(member, 'connecting', '正在结束通话…', call.sessionId, call.muted)
    const outcome = await stopSession(() => ownerFence.retry(), () => ownerFence.retry()).bounded
    const state: PetCallPresentation = outcome === 'stopped' ? (errorText ? 'failed' : 'ended') : 'failed'
    for (const member of members) {
      if (outcome !== 'stopped') notice(member, state, '通话停止未确认，请稍后重试。', call.sessionId)
      else notice(member, state, errorText ? `通话失败：${errorText}` : '通话已结束。', call.sessionId)
    }
  }
  const consume = (call: Call, state: PetVoiceState): void => {
    if (active !== call) return
    if (state.phase === 'idle') {
      if (call.started && call.ownerFence !== undefined && call.ownerFence.state !== 'clear') {
        if (call.ownerFence.state === 'pending') { void retirePendingStop(call, state.error); return }
        void retire(call, 'failed', '通话停止未确认，请稍后重试。', true, false)
        return
      }
      if (call.started && state.error) void retire(call, 'failed', `通话失败：${state.error}`, true, false)
      else if (call.wasActive) void retire(call, 'ended', '通话已结束。', true, false)
      return
    }
    if (state.phase === 'error') { void retire(call, 'failed', `通话失败：${state.error ?? '语音服务错误'}`, true, true); return }
    if (state.phase === 'connecting') {
      call.wasActive = true
      call.outputLevel = 0
      for (const member of call.members.values()) outputLevel(member, 0)
      publish(call, 'connecting', '正在接通语音…', state.muted)
      return
    }
    call.wasActive = true
    call.outputLevel = voiceOutputLevel(state)
    for (const member of call.members.values()) outputLevel(member, call.outputLevel)
    const speaking = call.outputLevel > 0
    const label = resolveCallPhaseStatus(speaking, state.phase, t)
    publish(call, speaking ? 'speaking' : 'connected', label, state.muted)
  }
  const syncExternalCall = (): void => {
    if (isDisposed() || active !== undefined || fence !== undefined || observers.size === 0) return
    const control = voice?.()
    const externalId = control?.activeSessionId?.()
    if (control === undefined || externalId === undefined) return
    const session = control.sessionOf(externalId)
    if (session.snapshot.phase === 'idle') return
    const call: Call = {
      external: true,
      members: new Map(observers),
      sessionId: externalId,
      session,
      unsubscribe: undefined,
      started: true,
      wasActive: true,
      presentation: 'connecting',
      text: '正在接通语音…',
      publishedSessionId: undefined,
      outputLevel: 0,
      muted: undefined,
      ownerFence: control.stopFence,
    }
    active = call
    const unsubscribe = session.subscribe((state) => { consume(call, state) })
    if (active !== call || isDisposed()) { unsubscribe(); return }
    call.unsubscribe = unsubscribe
    consume(call, session.snapshot)
  }
  const stopWatchActivity = (watchActivity ?? (listener => voice?.()?.subscribeActivity?.(listener) ?? (() => {})))(() => {
    syncExternalCall()
  })
  const begin = async (call: Call, control: PetVoiceControl): Promise<void> => {
    let sessionId: SessionId
    const existingSession = currentSession?.()
    if (existingSession !== undefined) {
      sessionId = existingSession
    } else {
      try { sessionId = await newSession() }
      catch {
        if (active === call) await retire(call, 'failed', sessionFailedText, true, false)
        return
      }
    }
    if (active !== call || isDisposed()) return
    try {
      const session = control.sessionOf(String(sessionId))
      call.sessionId = sessionId
      call.session = session
      const unsubscribe = session.subscribe((state) => { consume(call, state) })
      if (active !== call || isDisposed()) { unsubscribe(); return }
      call.unsubscribe = unsubscribe
      call.started = true
      await session.start()
    } catch (error) {
      if (active === call) await retire(call, 'failed', `通话失败：${error instanceof Error ? error.message : String(error)}`, true, true)
    }
  }

  return {
    participant(petId): PetVoiceParticipant {
      const token = Symbol('pet-voice-participant')
      let sequence = 0
      let requestedGeneration: number | undefined
      let member: Member | undefined
      let liveObserver: Member | undefined
      return {
        present(generation) {
          if (isDisposed()) return
          const previousGeneration = liveObserver?.generation
          const wasSuspended = liveObserver?.suspended === true
          if (liveObserver === undefined) {
            liveObserver = { petId, generation }
          } else {
            if (previousGeneration !== generation) delete liveObserver.outputLevel
            liveObserver.generation = generation
            liveObserver.suspended = false
          }
          observers.set(token, liveObserver)
          const call = active
          if (call === undefined) {
            syncExternalCall()
            return
          }
          if (!call.external) return
          const isNewMember = call.members.get(token) !== liveObserver
          call.members.set(token, liveObserver)
          if (isNewMember || wasSuspended || previousGeneration !== generation || liveObserver.pending !== undefined) {
            outputLevel(liveObserver, call.outputLevel)
            const pending = liveObserver.pending
            delete liveObserver.pending
            if (pending !== undefined) notice(liveObserver, pending.state, pending.text, pending.sessionId, pending.muted)
            else notice(liveObserver, call.presentation, call.text, call.sessionId, call.muted)
          }
        },
        async join(generation) {
          const ticket = ++sequence
          requestedGeneration = generation
          if (isDisposed() || ticket !== sequence) return
          const previous = fence
          if (previous !== undefined) {
            if (previous.state === 'failed') {
              const outcome = await stopSession(previous.retry, previous.retry).bounded
              if (isDisposed() || ticket !== sequence) return
              notice({ petId, generation }, 'failed', outcome === 'stopped' ? '上次通话已停止，请重新发起。' : '上次通话停止未确认，请稍后重试。')
            } else notice({ petId, generation }, 'failed', '上次通话停止未确认，请稍后重试。')
            return
          }
          if (active === undefined) syncExternalCall()
          let call = active
          if (call === undefined) {
            const control = voice?.()
            if (control === undefined) { notice({ petId, generation }, 'failed', '语音模块尚未接通。'); return }
            const ownerFence = control.stopFence
            if (ownerFence === undefined) { notice({ petId, generation }, 'failed', '语音停止确认不可用。'); return }
            if (ownerFence.state === 'pending') { notice({ petId, generation }, 'failed', '上次通话停止未确认，请稍后重试。'); return }
            if (ownerFence.state === 'unknown') {
              const outcome = await stopSession(() => ownerFence.retry(), () => ownerFence.retry()).bounded
              if (isDisposed() || ticket !== sequence) return
              notice({ petId, generation }, 'failed', outcome === 'stopped' ? '上次通话已停止，请重新发起。' : '上次通话停止未确认，请稍后重试。')
              return
            }
            call = {
              external: false, members: new Map(), sessionId: undefined, session: undefined, unsubscribe: undefined,
              started: false, wasActive: false, presentation: 'connecting', text: '正在接通语音…', publishedSessionId: undefined,
              muted: undefined, outputLevel: 0, ownerFence,
            }
            active = call
            member = { petId, generation }
            call.members.set(token, member)
            notice(member, call.presentation, call.text)
            void begin(call, control).catch(onError)
            return
          }
          member = { petId, generation }
          call.members.set(token, member)
          outputLevel(member, call.outputLevel)
          notice(member, call.presentation, call.text, call.sessionId, call.muted)
        },
        async control(generation, action) {
          const call = active, current = call?.members.get(token)
          if (call === undefined || current?.generation !== generation || current.suspended) {
            if (action === 'hangup' && requestedGeneration === generation) { sequence++; requestedGeneration = undefined }
            notice({ petId, generation }, 'ended', '当前没有进行中的通话。')
            return
          }
          if (action === 'hangup') { await retire(call, 'ended', '通话已结束。', true, true); return }
          if (call.session === undefined) return
          if (action === 'mute') { call.session.toggleMute(); return }
          call.session.interrupt()
        },
        suspend(generation) {
          if (requestedGeneration === generation && member?.generation === generation) member.suspended = true
          if (liveObserver?.generation === generation) liveObserver.suspended = true
        },
        resume(generation) {
          if (liveObserver !== undefined) {
            if (liveObserver.generation !== generation) delete liveObserver.outputLevel
            liveObserver.generation = generation
            liveObserver.suspended = false
          }
          if (requestedGeneration === undefined || member === undefined) return
          requestedGeneration = generation
          if (member.generation !== generation) delete member.outputLevel
          member.generation = generation
          member.suspended = false
          if (active?.members.get(token) === member) outputLevel(member, active.outputLevel)
          const pending = member.pending
          delete member.pending
          if (pending !== undefined) notice(member, pending.state, pending.text, pending.sessionId, pending.muted)
          else if (active?.members.get(token) === member) notice(member, active.presentation, active.text, active.sessionId, active.muted)
        },
        async leave(generation) {
          if (generation === undefined || liveObserver?.generation === generation) {
            observers.delete(token)
            liveObserver = undefined
          }
          const matchesRequested = generation === undefined || requestedGeneration === generation
          if (matchesRequested) {
            sequence++
            requestedGeneration = undefined
            member = undefined
          }
          const call = active
          if (call === undefined) return
          if (call.external) {
            const currentMember = call.members.get(token)
            if (currentMember === undefined || (generation !== undefined && currentMember.generation !== generation)) return
            call.members.delete(token)
            if (call.members.size === 0) await retire(call, 'ended', '通话已结束。', false, false)
            return
          }
          if (!matchesRequested || !call.members.delete(token) || call.members.size > 0) return
          await retire(call, 'ended', '通话已结束。', false, true)
        },
      }
    },
    async dispose() {
      if (disposed) { if (fence !== undefined) await fence.bounded; return }
      disposed = true
      stopWatchActivity()
      observers.clear()
      const call = active
      if (call !== undefined) await retire(call, 'ended', '通话已结束。', true, !call.external)
      else if (fence !== undefined) await fence.bounded
    },
  }
}

/** Bridge callbacks required by the single-pet voice call & ephemeral PTT controller. */
export interface PetBridgeVoiceHost {
  readonly petId?: string | undefined
  readonly desktop: PetDesktopApi
  readonly remote: Pick<PetBridgeRemote, 'transcribeSpeech' | 'sendEphemeralChat'> & Partial<Pick<PetBridgeRemote, 'sendInput'>>
  readonly t?: PetCopyTranslate | undefined
  readonly sessionFailedText: string
  readonly lifetimeSignal: AbortSignal
  readonly voice?: (() => PetVoiceControl | undefined) | undefined
  readonly recordSpeech?: PetBridgeOptions['recordSpeech']
  readonly currentSession?: (() => SessionId | undefined) | undefined
  newSession(this: void): Promise<SessionId>
  cancelled(this: void): boolean
  getCurrentGeneration(this: void): number | undefined
  stopSpeech(this: void, reason: string): void
  markChatReplySeen(this: void, requestId: string, expiresAt: number): void
  registerTodoOptions?(
    this: void,
    options: readonly { readonly id: string; readonly text: string; readonly updatedAt: number }[],
  ): readonly import('@deepseek-ai/dsh-avenlo-pet/types').PetBubbleAction[]
  presentChatReplyBubble(
    this: void,
    generation: number,
    requestId: string,
    text: string,
    sessionId?: string,
    actions?: readonly import('@deepseek-ai/dsh-avenlo-pet/types').PetBubbleAction[],
  ): void
  onError(this: void, error: unknown): void
}

/** Ephemeral voice reply, LiveVoice PTT, and legacy single-pet call controller. */
export interface PetBridgeVoiceController {
  hasActiveCall(): boolean
  isPttToggleActive(): boolean
  canUseEphemeralVoiceReply(): boolean
  hasActiveEphemeralVoice(): boolean
  cancelEphemeralVoiceTurn(options?: { clearBubble?: boolean; generation?: number; reason?: 'session-change' }): void
  sendEphemeralText(
    generation: number,
    text: string,
    requestId: string,
    attemptId?: string,
    externalSignal?: AbortSignal,
    options?: {
      pendingText?: string
      synthetic?: boolean
      displayUserText?: string
      silentOnError?: boolean
      skipPendingNotice?: boolean
    },
  ): Promise<boolean>
  togglePushToTalk(generation: number, active: boolean, mode?: 'hold' | 'toggle', toggleText?: string): Promise<boolean>
  toggleVoiceReplyFromPrompt(generation: number, stopReason: string, promptText: string): Promise<void>
  startCall(event: Extract<PetDesktopEvent, { type: 'call-request' }>): Promise<void>
  callControl(event: Extract<PetDesktopEvent, { type: 'call-control' }>): Promise<void>
  disposeCall(): Promise<void>
}

/**
 * Create the per-bridge voice controller managing legacy calls, LiveVoice PTT, and ephemeral ASR turns.
 * @param host Bridge state accessors, speech/bubble hooks, and lifetime signals.
 * @returns Voice interaction methods and cleanup hooks.
 */
export function createPetBridgeVoiceController(host: PetBridgeVoiceHost): PetBridgeVoiceController {
  const {
    petId, desktop, remote, t, sessionFailedText, lifetimeSignal, voice, recordSpeech,
    currentSession, newSession, cancelled, getCurrentGeneration, stopSpeech,
    markChatReplySeen, presentChatReplyBubble, onError,
  } = host

  let pttToggleActive = false
  let pttSessionId: string | undefined
  let pttSessionUnsubscribe: (() => void) | undefined
  let ephemeralStartSeq = 0
  let ephemeralStartAbort: AbortController | undefined
  let ephemeralStartPromise: Promise<void> | undefined
  let ephemeralStartUnwindTimer: ReturnType<typeof setTimeout> | undefined
  let ephemeralTurnAbort: AbortController | undefined
  let voiceTurnAbort: AbortController | undefined
  let delegatingNewSessionDepth = 0
  let delegatedSessionTarget: SessionId | undefined
  let activeEphemeralAttempt: {
    controller: AbortController
    notifySessionSwitched(): Promise<void>
    markSessionCancelled(): void
  } | undefined
  let ephemeralRecorder: {
    generation: number
    recorder: { stop(): Promise<string>; cancel(): void }
    finishing: boolean
  } | undefined
  let ephemeralRecorderStarting = false
  let micErrorHoldingBubble = false

  /** 桌宠通话的稳定归属：明确 Session + 语音模块唯一客户端会话。 */
  let activeCall: {
    generation: number
    sessionId: SessionId
    session: PetVoiceSession
    unsubscribe: () => void
  } | undefined

  const clearEphemeralStartUnwindTimer = (): void => {
    if (ephemeralStartUnwindTimer !== undefined) {
      clearTimeout(ephemeralStartUnwindTimer)
      ephemeralStartUnwindTimer = undefined
    }
  }
  const armEphemeralStartUnwind = (): void => {
    const pendingStart = ephemeralStartPromise
    if (pendingStart === undefined || ephemeralStartUnwindTimer !== undefined) return
    ephemeralStartUnwindTimer = setTimeout(() => {
      ephemeralStartUnwindTimer = undefined
      if (ephemeralStartPromise === pendingStart) {
        ephemeralStartPromise = undefined
      }
    }, 2000)
  }
  lifetimeSignal.addEventListener('abort', clearEphemeralStartUnwindTimer, { once: true })

  const canUseEphemeralVoiceReply = (): boolean =>
    recordSpeech !== undefined
    && remote.transcribeSpeech !== undefined
    && (remote.sendInput !== undefined || remote.sendEphemeralChat !== undefined)
  const isPttToggleActive = (): boolean => pttToggleActive
  const clearPttSessionWatch = (): void => {
    pttSessionUnsubscribe?.()
    pttSessionUnsubscribe = undefined
  }
  const hasActiveEphemeralVoice = (): boolean =>
    ephemeralRecorder !== undefined
    || ephemeralRecorderStarting
    || voiceTurnAbort !== undefined
    || ephemeralTurnAbort !== undefined

  const resolveLivePttIdleError = (): string => {
    const fenceState = voice?.()?.stopFence?.state
    return fenceState !== undefined && fenceState !== 'clear'
      ? (t ? t('callStopUnconfirmed') : zh.callStopUnconfirmed)
      : (sanitizeNoticeText(sessionFailedText) || '...')
  }

  const cancelEphemeralVoiceTurn = (options?: {
    clearBubble?: boolean
    generation?: number
    reason?: 'session-change'
  }): void => {
    if (
      options?.reason === 'session-change'
      && (
        delegatingNewSessionDepth > 0
        || (delegatedSessionTarget !== undefined && currentSession?.() === delegatedSessionTarget)
      )
    ) {
      return
    }
    delegatedSessionTarget = undefined
    ephemeralStartSeq += 1
    ephemeralRecorderStarting = false
    ephemeralStartAbort?.abort()
    ephemeralStartAbort = undefined
    armEphemeralStartUnwind()
    pttToggleActive = false
    clearPttSessionWatch()
    pttSessionId = undefined
    const activeTurn = ephemeralTurnAbort
    ephemeralTurnAbort = undefined
    const activeVoiceTurn = voiceTurnAbort
    voiceTurnAbort = undefined
    const activeAttempt = activeEphemeralAttempt
    let handledSessionAttempt = false
    if (activeAttempt !== undefined) {
      if (options?.reason === 'session-change') {
        handledSessionAttempt = true
        activeEphemeralAttempt = undefined
        activeAttempt.markSessionCancelled()
        void activeAttempt.notifySessionSwitched()
      }
      activeAttempt.controller.abort()
    }
    activeTurn?.abort()
    activeVoiceTurn?.abort()
    const activeRec = ephemeralRecorder
    ephemeralRecorder = undefined
    if (activeRec !== undefined) {
      try { activeRec.recorder.cancel() } catch { /* Ignore hardware release errors on teardown. */ }
    }
    if (!handledSessionAttempt && options?.clearBubble === true && options.generation !== undefined && !cancelled()) {
      micErrorHoldingBubble = false
      void desktop.notice({ generation: options.generation, text: '' }).catch(onError)
    }
  }

  const callNotice = (call: PetCallPresentation, text: string, muted?: boolean): Promise<void> => {
    const currentCall = activeCall
    return desktop.notice({
      generation: currentCall?.generation ?? getCurrentGeneration() ?? 0,
      text: sanitizeNoticeText(text) || '...',
      call,
      ...(currentCall === undefined ? {} : { sessionId: String(currentCall.sessionId) }),
      ...(muted === undefined ? {} : { muted }),
    }).catch(onError)
  }

  const stopCall = async (state: 'ended' | 'failed', text: string): Promise<void> => {
    const currentCall = activeCall
    if (currentCall === undefined) return
    activeCall = undefined
    currentCall.unsubscribe()
    let stopError: unknown
    try {
      await currentCall.session.stop()
    } catch (error) {
      stopError = error
      onError(error)
    }
    const fenceState = voice?.()?.stopFence?.state
    const unconfirmed = stopError !== undefined || (fenceState !== undefined && fenceState !== 'clear')
    if (!cancelled()) {
      const nextState: PetCallPresentation = unconfirmed ? 'failed' : state
      const rawNext = unconfirmed ? (t ? t('callStopUnconfirmed') : zh.callStopUnconfirmed) : text
      await desktop.notice({
        generation: currentCall.generation,
        text: sanitizeNoticeText(rawNext) || '...',
        call: nextState,
        sessionId: String(currentCall.sessionId),
      }).catch(onError)
    }
  }

  const startCall = async (event: Extract<PetDesktopEvent, { type: 'call-request' }>): Promise<void> => {
    cancelEphemeralVoiceTurn()
    const control = voice?.()
    if (control === undefined) {
      await desktop.notice({ generation: event.generation, text: '语音模块尚未接通。', call: 'failed' }).catch(onError)
      return
    }
    if (activeCall !== undefined) await stopCall('ended', '已结束上一通通话。')
    let sessionId: SessionId
    const existingSession = currentSession?.()
    if (existingSession !== undefined) {
      sessionId = existingSession
    } else {
      try { sessionId = await newSession() }
      catch {
        await desktop.notice({ generation: event.generation, text: sanitizeNoticeText(sessionFailedText) || '...', call: 'failed' }).catch(onError)
        return
      }
    }
    const session = control.sessionOf(String(sessionId))
    const entry = { generation: event.generation, sessionId, session, unsubscribe: () => {} }
    activeCall = entry
    let sawConnecting = false
    let wasActive = false
    let lastNoticeKey = ''
    let previousLevel = 0
    entry.unsubscribe = session.subscribe((state) => {
      if (cancelled() || activeCall !== entry) return
      if (state.phase === 'idle') {
        if (wasActive) {
          void stopCall('ended', '通话已结束。')
        } else if (sawConnecting) {
          const detail = state.error
          void stopCall(detail ? 'failed' : 'ended', detail ? `通话失败：${detail}` : '通话已结束。')
        }
        return
      }
      if (state.phase === 'error') {
        void stopCall('failed', `通话失败：${state.error ?? '语音服务错误'}`)
        return
      }
      if (state.phase === 'connecting') {
        sawConnecting = true
        const key = `connecting:${String(state.muted)}`
        if (lastNoticeKey === key) return
        lastNoticeKey = key
        void callNotice('connecting', '正在接通语音…', state.muted)
        return
      }
      wasActive = true
      const level = voiceOutputLevel(state)
      const speaking = level > 0
      if (previousLevel !== level) {
        previousLevel = level
        void desktop.command({ kind: 'speaking', generation: event.generation, speaking, level }).catch(onError)
      }
      const key = `${state.phase}:${speaking ? '1' : '0'}:${String(state.muted)}`
      if (key === lastNoticeKey) return
      lastNoticeKey = key
      const label = resolveCallPhaseStatus(speaking, state.phase, t)
      void callNotice(speaking ? 'speaking' : 'connected', label, state.muted)
    })
    try {
      await session.start()
      if (activeCall === entry && session.snapshot.phase === 'idle') {
        const errText = session.snapshot.error
        await stopCall(errText ? 'failed' : 'ended', errText ? `通话失败：${errText}` : '通话已结束。')
      }
    } catch (error) {
      if (activeCall === entry) await stopCall('failed', `通话失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const callControl = async (event: Extract<PetDesktopEvent, { type: 'call-control' }>): Promise<void> => {
    const currentCall = activeCall
    if (currentCall === undefined) {
      await desktop.notice({ generation: event.generation, text: '当前没有进行中的通话。', call: 'ended' }).catch(onError)
      return
    }
    if (event.action === 'hangup') { await stopCall('ended', '通话已结束。'); return }
    if (event.action === 'mute') { currentCall.session.toggleMute(); return }
    currentCall.session.interrupt()
    await callNotice('connected', '已打断当前语音。')
  }

  const sendEphemeralText = async (
    generation: number,
    text: string,
    requestId: string,
    attemptId?: string,
    externalSignal?: AbortSignal,
    options?: {
      pendingText?: string
      synthetic?: boolean
      displayUserText?: string
      silentOnError?: boolean
      skipPendingNotice?: boolean
    },
  ): Promise<boolean> => {
    const isUnifiedSessionInput = options?.synthetic !== true && remote.sendInput !== undefined
    const isSynthetic = options?.synthetic === true
    if (!isUnifiedSessionInput && remote.sendEphemeralChat === undefined) return false
    if (cancelled() || externalSignal?.aborted === true) return false
    let expectedSession = currentSession?.()
    const chatController = new AbortController()
    const ownsTurnAbort = externalSignal === undefined
    let sessionCancelled = false
    let terminalAttemptSent = false
    let delegatedInputSent = false
    const notifySessionSwitched = async (): Promise<void> => {
      if (isSynthetic || terminalAttemptSent || cancelled()) return
      terminalAttemptSent = true
      micErrorHoldingBubble = false
      await desktop.notice({
        generation,
        text: '已切换对话，未发出。',
        ...(attemptId === undefined ? {} : { chat: 'failed' as const, requestId, attemptId }),
      }).catch(onError)
    }
    if (ownsTurnAbort) {
      ephemeralTurnAbort?.abort()
      if (isSynthetic) {
        ephemeralTurnAbort = chatController
      } else {
        if (ephemeralTurnAbort !== undefined) ephemeralTurnAbort = undefined
        activeEphemeralAttempt?.controller.abort()
      }
    }
    const tracksAttempt = !isSynthetic
    if (tracksAttempt) {
      activeEphemeralAttempt = {
        controller: chatController,
        notifySessionSwitched,
        markSessionCancelled: () => { sessionCancelled = true },
      }
    }
    const abortChat = () => { chatController.abort() }
    lifetimeSignal.addEventListener('abort', abortChat, { once: true })
    externalSignal?.addEventListener('abort', abortChat, { once: true })
    let localDelegatedTarget: SessionId | undefined
    const matchesExpectedSession = (): boolean => {
      const activeSession = currentSession?.()
      return activeSession === expectedSession
        || (localDelegatedTarget !== undefined && activeSession === localDelegatedTarget)
    }
    const delivering = () =>
      !cancelled()
      && !chatController.signal.aborted
      && externalSignal?.aborted !== true
      && matchesExpectedSession()
    const handleUndelivered = async (): Promise<boolean> => {
      if (!cancelled() && (!matchesExpectedSession() || sessionCancelled)) {
        if (!delegatedInputSent) {
          await notifySessionSwitched()
        } else if (attemptId !== undefined && !terminalAttemptSent && !isSynthetic) {
          terminalAttemptSent = true
          micErrorHoldingBubble = false
          await desktop.notice({
            generation,
            text: '已发送到原对话。',
            chat: 'sent',
            requestId,
            attemptId,
            ...(expectedSession === undefined ? {} : { sessionId: String(expectedSession) }),
          }).catch(onError)
          await desktop.notice({ generation, text: '已切换到新对话。' }).catch(onError)
        } else if (!terminalAttemptSent && !isSynthetic) {
          terminalAttemptSent = true
          micErrorHoldingBubble = false
          await desktop.notice({ generation, text: '' }).catch(onError)
        }
      }
      return false
    }
    micErrorHoldingBubble = false
    if (options?.skipPendingNotice !== true) {
      await desktop.notice({
        generation,
        text: sanitizeNoticeText(options?.pendingText ?? '正在想…') || '正在想…',
        actionHint: 'think',
        ...(attemptId === undefined ? {} : { chat: 'sending' as const, requestId, attemptId }),
      }).catch(onError)
    }
    if (!delivering()) {
      lifetimeSignal.removeEventListener('abort', abortChat)
      externalSignal?.removeEventListener('abort', abortChat)
      if (ownsTurnAbort && isSynthetic && ephemeralTurnAbort === chatController) ephemeralTurnAbort = undefined
      if (tracksAttempt && activeEphemeralAttempt?.controller === chatController) activeEphemeralAttempt = undefined
      return await handleUndelivered()
    }
    try {
      if (isUnifiedSessionInput) {
        const submitInput = remote.sendInput
        if (submitInput === undefined) return false
        let targetSession = expectedSession
        if (targetSession === undefined) {
          delegatingNewSessionDepth += 1
          try {
            targetSession = await newSession()
          } finally {
            delegatingNewSessionDepth -= 1
          }
          localDelegatedTarget = targetSession
          delegatedSessionTarget = targetSession
          if (currentSession?.() === targetSession) {
            expectedSession = targetSession
          }
        }
        if (!delivering()) return await handleUndelivered()
        await submitInput(targetSession, text, requestId, chatController.signal)
        delegatedInputSent = true
        if (!delivering()) return await handleUndelivered()
        if (attemptId !== undefined) {
          micErrorHoldingBubble = false
          await desktop.notice({
            generation,
            text: '思考中…',
            chat: 'sent',
            requestId,
            attemptId,
            sessionId: String(targetSession),
          }).catch(onError)
        }
        return true
      }

      const sendReaction = remote.sendEphemeralChat
      if (sendReaction === undefined) return false
      markChatReplySeen(requestId, Date.now() + 30_000)
      const outcome = await sendReaction({
        ...(petId === undefined ? {} : { petId }),
        text,
        requestId,
        ...(expectedSession === undefined ? {} : { sessionId: String(expectedSession) }),
        ...(options?.synthetic === undefined ? {} : { synthetic: options.synthetic }),
        ...(options?.displayUserText === undefined ? {} : { displayUserText: options.displayUserText }),
      }, chatController.signal)
      if (!delivering()) return await handleUndelivered()
      if (!outcome.ok || !outcome.reply?.trim()) {
        throw new Error(outcome.error ?? '发送失败')
      }
      const replyText = outcome.reply.trim()
      const replySessionId = expectedSession === undefined ? undefined : String(expectedSession)
      if (!delivering()) return await handleUndelivered()
      if (attemptId !== undefined) {
        micErrorHoldingBubble = false
        await desktop.notice({
          generation,
          text: '已回应',
          chat: 'sent',
          requestId,
          attemptId,
          ...(replySessionId === undefined ? {} : { sessionId: replySessionId }),
        }).catch(onError)
      }
      if (!delivering()) return await handleUndelivered()
      presentChatReplyBubble(
        generation,
        requestId,
        replyText,
        replySessionId,
      )
      return sanitizeNoticeText(replyText).length > 0
    } catch (error) {
      if (!delivering()) return await handleUndelivered()
      if (isUnifiedSessionInput) onError(error)
      if (options?.silentOnError !== true) {
        const rawMessage = error instanceof Error ? error.message.replace(/^pet:\s*/u, '') : ''
        const msg = sanitizeNoticeText(rawMessage) || '发送失败，可重试。'
        await desktop.notice({
          generation,
          text: msg,
          ...(attemptId === undefined
            ? {
              priority: 'interactive' as const,
              actions: [
                { id: 'voice-reply', label: t?.('bubbleVoiceReply') ?? zh.bubbleVoiceReply, primary: true },
                { id: 'quick-chat', label: t?.('bubbleQuickChat') ?? zh.bubbleQuickChat },
              ],
            }
            : { chat: 'failed' as const, requestId, attemptId }),
        }).catch(onError)
      }
      return false
    } finally {
      if (localDelegatedTarget !== undefined && delegatedSessionTarget === localDelegatedTarget) {
        delegatedSessionTarget = undefined
      }
      lifetimeSignal.removeEventListener('abort', abortChat)
      externalSignal?.removeEventListener('abort', abortChat)
      if (ownsTurnAbort && isSynthetic && ephemeralTurnAbort === chatController) ephemeralTurnAbort = undefined
      if (tracksAttempt && activeEphemeralAttempt?.controller === chatController) activeEphemeralAttempt = undefined
    }
  }

  const finishEphemeralVoiceReply = async (generation: number): Promise<boolean> => {
    const activeRec = ephemeralRecorder
    if (activeRec === undefined || activeRec.finishing) {
      pttToggleActive = false
      if (activeRec === undefined && !micErrorHoldingBubble && !cancelled()) {
        void desktop.notice({ generation, text: '' }).catch(onError)
      }
      return false
    }
    activeRec.finishing = true
    ephemeralRecorder = undefined
    pttToggleActive = false
    ephemeralTurnAbort?.abort()
    ephemeralTurnAbort = undefined
    voiceTurnAbort?.abort()
    const expectedSession = currentSession?.()
    const turnAbort = new AbortController()
    voiceTurnAbort = turnAbort
    const onLifetimeAbort = () => { turnAbort.abort() }
    const onStopAbort = () => {
      try { activeRec.recorder.cancel() } catch { /* Ignore hardware release errors on turn abort. */ }
    }
    const turnAborted = (): boolean => cancelled() || turnAbort.signal.aborted
    const turnValid = (): boolean => !turnAborted() && currentSession?.() === expectedSession
    lifetimeSignal.addEventListener('abort', onLifetimeAbort, { once: true })
    turnAbort.signal.addEventListener('abort', onStopAbort, { once: true })
    let voiceTranscriptSent = false
    try {
      const pcm16Base64 = await activeRec.recorder.stop()
      turnAbort.signal.removeEventListener('abort', onStopAbort)
      if (!turnValid()) return false
      if (!pcm16Base64) {
        micErrorHoldingBubble = false
        void desktop.notice({ generation, text: '没听清，再试试？' }).catch(onError)
        return false
      }
      micErrorHoldingBubble = false
      await desktop.notice({ generation, text: '正在听写…', actionHint: 'think' }).catch(onError)
      if (!turnValid()) return false
      const transcript = (await remote.transcribeSpeech?.(pcm16Base64, turnAbort.signal))?.trim() ?? ''
      if (!turnValid()) return false
      if (!transcript) {
        micErrorHoldingBubble = false
        void desktop.notice({ generation, text: '没听清，再试试？' }).catch(onError)
        return false
      }
      const voiceRequestId = randomUUID()
      const cleanTranscript = sanitizeNoticeText(transcript)
      if (cleanTranscript) {
        voiceTranscriptSent = true
        await desktop.notice({
          generation,
          text: cleanTranscript,
          noticeId: `voice-transcript-${voiceRequestId}`,
          actionHint: 'think',
        }).catch(onError)
      }
      if (!turnValid()) {
        if (voiceTranscriptSent && !cancelled()) {
          const text = currentSession?.() !== expectedSession
            ? (t?.('voiceSessionSwitchedUnsent') ?? zh.voiceSessionSwitchedUnsent)
            : ''
          await desktop.notice({ generation, text }).catch(onError)
        }
        return false
      }
      const chars = Array.from(transcript)
      const preview = chars.length > 18 ? `${chars.slice(0, 18).join('')}…` : transcript
      if (voiceTurnAbort === turnAbort) voiceTurnAbort = undefined
      const sent = await sendEphemeralText(generation, transcript, voiceRequestId, undefined, turnAbort.signal, {
        pendingText: `听到了「${preview}」，正在想…`,
      })
      return sent && !turnAborted()
    } catch (error) {
      if (turnValid()) {
        const msg = sanitizeNoticeText(error instanceof Error ? error.message.replace(/^pet:\s*/u, '') : '')
          || '语音识别失败，请稍后重试~'
        void desktop.notice({ generation, text: msg }).catch(onError)
      } else if (voiceTranscriptSent && !cancelled()) {
        const text = currentSession?.() !== expectedSession
          ? (t?.('voiceSessionSwitchedUnsent') ?? zh.voiceSessionSwitchedUnsent)
          : ''
        void desktop.notice({ generation, text }).catch(onError)
      }
      return false
    } finally {
      turnAbort.signal.removeEventListener('abort', onStopAbort)
      lifetimeSignal.removeEventListener('abort', onLifetimeAbort)
      if (voiceTurnAbort === turnAbort) voiceTurnAbort = undefined
    }
  }

  const togglePushToTalk = async (
    generation: number,
    active: boolean,
    mode: 'hold' | 'toggle' = 'toggle',
    toggleText?: string,
  ): Promise<boolean> => {
    if (active) stopSpeech('push-to-talk started')
    const clearReleasedBubble = (): void => {
      if (!active && !micErrorHoldingBubble && !cancelled()) {
        void desktop.notice({ generation, text: '' }).catch(onError)
      }
    }
    if (canUseEphemeralVoiceReply() && recordSpeech !== undefined) {
      if (active) {
        if (ephemeralRecorder !== undefined || ephemeralRecorderStarting) return true
        if (ephemeralStartPromise !== undefined) return false
        micErrorHoldingBubble = false
        ephemeralTurnAbort?.abort()
        ephemeralTurnAbort = undefined
        const startSeq = ++ephemeralStartSeq
        const startAbort = new AbortController()
        ephemeralStartAbort = startAbort
        ephemeralRecorderStarting = true
        pttToggleActive = true
        const recordOptions = {
          maxDurationMs: 45_000,
          signal: startAbort.signal,
          onAutoStop: () => { void finishEphemeralVoiceReply(generation) },
        }
        const startTask = recordSpeech(recordOptions)
        const trackedStart = startTask.then(() => undefined, () => undefined)
        ephemeralStartPromise = trackedStart
        try {
          const recorder = await startTask
          if (startSeq === ephemeralStartSeq) ephemeralRecorderStarting = false
          if (startSeq !== ephemeralStartSeq || startAbort.signal.aborted || cancelled() || !isPttToggleActive()) {
            recorder.cancel()
            return false
          }
          ephemeralRecorder = { generation, recorder, finishing: false }
          micErrorHoldingBubble = false
          void desktop.notice({
            generation,
            text: mode === 'hold' ? '正在听你说，松开即发送…' : (sanitizeNoticeText(toggleText ?? '') || '正在听你说…'),
            priority: 'interactive',
            actionHint: 'listen',
            actions: mode === 'hold'
              ? [{ id: 'voice-reply-cancel', label: '取消' }]
              : [
                { id: 'voice-reply-send', label: '说完了，发送', primary: true },
                { id: 'voice-reply-cancel', label: '取消' },
              ],
          }).catch(onError)
          return true
        } catch (error) {
          if (startSeq === ephemeralStartSeq && !startAbort.signal.aborted) {
            ephemeralRecorderStarting = false
            pttToggleActive = false
            if (!cancelled()) {
              micErrorHoldingBubble = true
              const msg = sanitizeNoticeText(error instanceof Error ? error.message : '') || '无法开启麦克风，请检查系统权限'
              void desktop.notice({ generation, text: msg }).catch(onError)
            }
          }
          return false
        } finally {
          if (ephemeralStartAbort === startAbort) ephemeralStartAbort = undefined
          if (ephemeralStartPromise === trackedStart) {
            clearEphemeralStartUnwindTimer()
            ephemeralStartPromise = undefined
          }
        }
      }
      if (ephemeralRecorderStarting) {
        ephemeralStartSeq += 1
        ephemeralRecorderStarting = false
        pttToggleActive = false
        ephemeralStartAbort?.abort()
        ephemeralStartAbort = undefined
        armEphemeralStartUnwind()
        micErrorHoldingBubble = false
        if (!cancelled()) {
          void desktop.notice({ generation, text: '' }).catch(onError)
        }
        return false
      }
      if (ephemeralRecorder === undefined && ephemeralStartPromise !== undefined) {
        pttToggleActive = false
        clearReleasedBubble()
        return false
      }
      return finishEphemeralVoiceReply(generation)
    }
    const control = voice?.()
    if (control === undefined) {
      clearPttSessionWatch()
      pttToggleActive = false
      pttSessionId = undefined
      if (active) {
        micErrorHoldingBubble = true
        await desktop.notice({ generation, text: '语音模块尚未接通。', call: 'failed' }).catch(onError)
      } else {
        clearReleasedBubble()
      }
      return false
    }
    if (active) micErrorHoldingBubble = false
    pttToggleActive = active
    let targetSessionId: string | undefined = active
      ? (currentSession?.() ?? control.activeSessionId?.() ?? pttSessionId)
      : (pttSessionId ?? currentSession?.() ?? control.activeSessionId?.())
    const hasDirectPtt = typeof control.setPushToTalk === 'function'
    if (targetSessionId === undefined && active) {
      try {
        targetSessionId = String(await newSession())
      } catch {
        clearPttSessionWatch()
        pttToggleActive = false
        pttSessionId = undefined
        micErrorHoldingBubble = true
        await desktop.notice({ generation, text: sanitizeNoticeText(sessionFailedText) || '...', call: 'failed' }).catch(onError)
        return false
      }
    }
    if (active) pttSessionId = targetSessionId
    else {
      clearPttSessionWatch()
      pttSessionId = undefined
    }
    const watchLivePttSession = (session: ReturnType<PetVoiceControl['sessionOf']> | undefined): void => {
      clearPttSessionWatch()
      if (session === undefined || typeof session.subscribe !== 'function') return
      let activeWatch = true
      const off = session.subscribe((state) => {
        if (!activeWatch || state.phase !== 'idle') return
        activeWatch = false
        pttToggleActive = false
        pttSessionId = undefined
        queueMicrotask(() => {
          if (pttSessionUnsubscribe === detach) pttSessionUnsubscribe = undefined
          off()
        })
      })
      const detach = (): void => {
        if (!activeWatch) return
        activeWatch = false
        off()
      }
      pttSessionUnsubscribe = detach
    }
    try {
      if (hasDirectPtt) {
        const started = await control.setPushToTalk?.(active, targetSessionId)
        if (active) {
          const liveSession = targetSessionId === undefined ? undefined : control.sessionOf(targetSessionId)
          if (started === false || (liveSession !== undefined && liveSession.snapshot.phase === 'idle')) {
            clearPttSessionWatch()
            pttToggleActive = false
            pttSessionId = undefined
            if (!cancelled()) {
              micErrorHoldingBubble = true
              await desktop.notice({ generation, text: resolveLivePttIdleError(), call: 'failed' }).catch(onError)
            }
            return false
          }
          if (isPttToggleActive()) watchLivePttSession(liveSession)
        } else {
          clearReleasedBubble()
        }
        return true
      }
      if (targetSessionId === undefined) {
        clearReleasedBubble()
        return false
      }
      const liveSession = control.sessionOf(targetSessionId)
      if (typeof liveSession.setPushToTalk === 'function') {
        await liveSession.setPushToTalk(active)
        if (active && liveSession.snapshot.phase === 'idle') {
          clearPttSessionWatch()
          pttToggleActive = false
          pttSessionId = undefined
          if (!cancelled()) {
            micErrorHoldingBubble = true
            await desktop.notice({ generation, text: resolveLivePttIdleError(), call: 'failed' }).catch(onError)
          }
          return false
        }
        if (active && isPttToggleActive()) watchLivePttSession(liveSession)
        else clearReleasedBubble()
        return true
      }
      if (active) {
        if (liveSession.snapshot.phase === 'idle') await liveSession.start()
        if (liveSession.snapshot.phase === 'idle') {
          clearPttSessionWatch()
          pttToggleActive = false
          pttSessionId = undefined
          if (!cancelled()) {
            micErrorHoldingBubble = true
            await desktop.notice({ generation, text: resolveLivePttIdleError(), call: 'failed' }).catch(onError)
          }
          return false
        }
        if (liveSession.snapshot.muted === true) liveSession.toggleMute()
        if (isPttToggleActive()) watchLivePttSession(liveSession)
      } else {
        if (liveSession.snapshot.phase !== 'idle' && liveSession.snapshot.muted !== true) {
          liveSession.toggleMute()
        }
        clearReleasedBubble()
      }
      return true
    } catch (error) {
      clearPttSessionWatch()
      pttToggleActive = false
      pttSessionId = undefined
      if (active && !cancelled()) {
        micErrorHoldingBubble = true
        const msg = sanitizeNoticeText(`按住说话失败：${error instanceof Error ? error.message : String(error)}`) || '按住说话失败'
        await desktop.notice({
          generation,
          text: msg,
          call: 'failed',
        }).catch(onError)
      }
      return false
    }
  }

  return {
    hasActiveCall: () => activeCall !== undefined,
    isPttToggleActive,
    canUseEphemeralVoiceReply,
    hasActiveEphemeralVoice,
    cancelEphemeralVoiceTurn,
    sendEphemeralText,
    togglePushToTalk,
    async toggleVoiceReplyFromPrompt(generation, stopReason, promptText) {
      stopSpeech(stopReason)
      const nextActive = !pttToggleActive
      const ok = await togglePushToTalk(generation, nextActive, 'toggle', promptText)
      if (ok && nextActive && !cancelled() && !canUseEphemeralVoiceReply()) {
        const safePrompt = sanitizeNoticeText(promptText)
        if (safePrompt) {
          micErrorHoldingBubble = false
          void desktop.notice({ generation, text: safePrompt }).catch(onError)
        }
      }
    },
    startCall,
    callControl,
    async disposeCall() {
      const call = activeCall
      activeCall = undefined
      call?.unsubscribe()
      if (call !== undefined) {
        try {
          await call.session.stop()
        } catch (error) {
          onError(error)
        }
      }
    },
  }
}
