/** Shared voice call coordinator and pure phase/ownership helpers for the desktop pet bridge. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { zh, type PetKey } from './locales.ts'
import {
  sanitizeNoticeText,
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

export function resolveCallPhaseStatus(
  speaking: boolean,
  phase: string,
  translate?: PetCopyTranslate,
  muted?: boolean,
): string {
  const key: PetKey = speaking
    ? 'callSpeaking'
    : phase === 'working'
      ? 'callWorking'
      : phase === 'muted' || muted === true
        ? 'callMuted'
        : 'callActive'
  return translate ? translate(key) : zh[key]
}

export function voiceOutputLevel(state: PetVoiceState): number {
  const level = state.outputLevel ?? 0
  return state.phase === 'speaking' && Number.isFinite(level) && level > 0.01 ? Math.min(1, level) : 0
}

export function belongsToPet(session: PetVoiceSession, petId?: string): boolean {
  return session.callOwner === 'pet' && session.petCallId === petId
}

export function canShareWithPet(session: PetVoiceSession, petId?: string): boolean {
  return session.callOwner === 'chat' || belongsToPet(session, petId)
}

/** Unknown active sessions are never adopted. Chat calls share state and controls bidirectionally with pets. */
export function otherCallActive(control: PetVoiceControl, petId?: string): boolean {
  if (control.hasActiveSkydiveCall?.()) return true
  const id = control.activeSessionId?.()
  if (!id) return false
  const session = control.sessionOf(id)
  return session.snapshot.phase !== 'idle' && !canShareWithPet(session, petId)
}

/** Return whether any live voice call session (including this pet's own call) is currently active. */
export function anyCallActive(control: PetVoiceControl): boolean {
  const id = control.activeSessionId?.()
  if (id !== undefined && id !== '') {
    return control.sessionOf(id).snapshot.phase !== 'idle'
  }
  return control.activity?.idle === false
}

export function busyMessage(t?: PetCopyTranslate): string {
  return t?.('callInUse') ?? zh.callInUse
}

/**
 * Coordinate playback requests sharing the same local voice output.
 * @param options 同一 Client 内的现有会话、语音和桌面入口。
 * @returns 可跨桌宠桥共享且可释放的协调器。
 */
export function createPetVoiceCoordinator(options: PetVoiceCoordinatorOptions): PetVoiceCoordinator {
  const { desktop, ownerToken, t, newSession, currentSession, voice, watchActivity, sessionFailedText, onError, onRecovered } = options
  type PendingNotice = {
    state: PetCallPresentation
    text: string
    sessionId: SessionId | string | undefined
    muted: boolean | undefined
  }
  type Member = {
    petId: string
    generation: number
    suspended?: boolean
    pending?: PendingNotice
    outputLevel?: number
    speaking?: boolean
  }
  type Call = {
    readonly external: boolean
    readonly ownerPetId: string | undefined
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
    speakingPhase: boolean
    muted: boolean | undefined
    ownerFence: PetVoiceStopFence | undefined
  }
  type StopOutcome = 'stopped' | 'failed' | 'timeout'
  type ActiveStopFence = {
    readonly retry: () => Promise<void>
    state: 'stopping' | 'timed-out' | 'failed'
    bounded: Promise<StopOutcome>
  }
  type StopFence = { readonly state: 'idle' } | ActiveStopFence
  let disposed = false
  const isDisposed = (): boolean => disposed
  const matchesCallOwner = (call: Call, session: PetVoiceSession): boolean =>
    call.ownerPetId === undefined ? session.callOwner === 'chat' : belongsToPet(session, call.ownerPetId)
  let active: Call | undefined
  let fence: StopFence = { state: 'idle' }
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
  const outputLevel = (member: Member, level: number, speaking = level > 0): void => {
    if (member.suspended || ((member.speaking ?? false) === speaking && (member.outputLevel ?? 0) === level)) return
    member.speaking = speaking
    member.outputLevel = level
    void desktop.command({
      kind: 'speaking', generation: member.generation, petId: member.petId, speaking, level,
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
  const stopSession = (
    action: () => Promise<void>,
    retry: () => Promise<void>,
    retryingUnconfirmed = false,
  ): ActiveStopFence => {
    const entry: ActiveStopFence = { retry, state: 'stopping', bounded: Promise.resolve('timeout') }
    fence = entry
    const completed: Promise<StopOutcome> = Promise.resolve().then(action).then(() => {
      if (fence === entry) {
        const wasUnconfirmed = retryingUnconfirmed || entry.state === 'timed-out' || entry.state === 'failed'
        fence = { state: 'idle' }
        if (wasUnconfirmed) onRecovered?.()
      }
      return 'stopped'
    }, (error: unknown) => {
      if (fence === entry) entry.state = 'failed'
      onError(error)
      return 'failed'
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<StopOutcome>((resolve) => { timer = setTimeout(() => { resolve('timeout') }, 3000) })
    entry.bounded = Promise.race([completed, timeout]).then((outcome) => {
      clearTimeout(timer)
      if (outcome === 'timeout' && fence === entry) {
        entry.state = 'timed-out'
        onError(new Error('pet: voice stop unconfirmed'))
      }
      return outcome
    })
    return entry
  }
  const restoreReplacementCall = (retiredSessionId: SessionId | string | undefined): boolean => {
    const externalId = voice?.()?.activeSessionId?.()
    if (externalId === undefined || externalId === '' || (retiredSessionId !== undefined && externalId === String(retiredSessionId))) {
      return false
    }
    restorePetCall()
    return active !== undefined
  }
  const retire = async (call: Call, state: PetCallPresentation, text: string, notifyMembers: boolean, stop: boolean): Promise<void> => {
    if (active !== call) { if (fence.state !== 'idle') await fence.bounded; return }
    active = undefined
    const members = [...call.members.values()]
    call.members.clear()
    for (const member of members) outputLevel(member, 0, false)
    const unsubscribe = call.unsubscribe
    call.unsubscribe = undefined
    if (unsubscribe !== undefined) {
      try { unsubscribe() } catch (error) { onError(error) }
    }
    const session = call.session
    if (!stop || !call.started || session === undefined) {
      if (state === 'ended' && restoreReplacementCall(call.sessionId)) return
      if (notifyMembers) for (const member of members) notice(member, state, text, call.sessionId)
      return
    }
    if (notifyMembers) for (const member of members) notice(member, 'connecting', '正在结束通话…', call.sessionId, call.muted)
    const ownerFence = call.ownerFence
    const stopOwned = (retry: boolean) => {
      if (session.snapshot.phase !== 'idle' && !matchesCallOwner(call, session)) {
        return Promise.resolve()
      }
      if (ownerFence === undefined) return session.stop()
      return retry ? ownerFence.retry() : ownerFence.stop(session)
    }
    const outcome = await stopSession(() => stopOwned(false), () => stopOwned(true)).bounded
    if (outcome === 'stopped' && state === 'ended' && restoreReplacementCall(call.sessionId)) return
    if (notifyMembers) for (const member of members) {
      notice(member, outcome === 'stopped' ? state : 'failed', outcome === 'stopped' ? text : '通话停止未确认，请稍后重试。', call.sessionId)
    }
  }
  const retirePendingStop = async (call: Call, errorText?: string): Promise<void> => {
    if (active !== call) { if (fence.state !== 'idle') await fence.bounded; return }
    const ownerFence = call.ownerFence
    if (ownerFence === undefined) {
      await retire(call, errorText ? 'failed' : 'ended', errorText ? `通话失败：${errorText}` : '通话已结束。', true, false)
      return
    }
    active = undefined
    const members = [...call.members.values()]
    call.members.clear()
    for (const member of members) outputLevel(member, 0, false)
    const unsubscribe = call.unsubscribe
    call.unsubscribe = undefined
    if (unsubscribe !== undefined) {
      try { unsubscribe() } catch (error) { onError(error) }
    }
    for (const member of members) notice(member, 'connecting', '正在结束通话…', call.sessionId, call.muted)
    const outcome = await stopSession(() => ownerFence.retry(), () => ownerFence.retry()).bounded
    if (outcome === 'stopped' && !errorText && restoreReplacementCall(call.sessionId)) return
    const state: PetCallPresentation = outcome === 'stopped' ? (errorText ? 'failed' : 'ended') : 'failed'
    for (const member of members) {
      if (outcome !== 'stopped') notice(member, state, '通话停止未确认，请稍后重试。', call.sessionId)
      else notice(member, state, errorText ? `通话失败：${errorText}` : '通话已结束。', call.sessionId)
    }
  }
  const consume = (call: Call, state: PetVoiceState): void => {
    if (active !== call) return
    if (state.phase !== 'idle' && call.session !== undefined && !matchesCallOwner(call, call.session)) {
      void retire(call, 'ended', '通话已结束。', true, false)
      return
    }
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
      call.speakingPhase = false
      for (const member of call.members.values()) outputLevel(member, 0, false)
      publish(call, 'connecting', '正在接通语音…', state.muted)
      return
    }
    call.wasActive = true
    const speakingPhase = state.phase === 'speaking'
    call.speakingPhase = speakingPhase
    call.outputLevel = voiceOutputLevel(state)
    for (const member of call.members.values()) outputLevel(member, call.outputLevel, speakingPhase)
    const label = resolveCallPhaseStatus(speakingPhase, state.phase, t, state.muted)
    publish(call, speakingPhase ? 'speaking' : 'connected', label, state.muted)
  }
  const restorePetCall = (): void => {
    if (isDisposed() || active !== undefined || fence.state !== 'idle' || observers.size === 0) return
    const control = voice?.()
    const externalId = control?.activeSessionId?.()
    if (control === undefined || externalId === undefined) return
    const session = control.sessionOf(externalId)
    if (session.snapshot.phase === 'idle') return
    const isChatCall = session.callOwner === 'chat'
    const ownerPetId = isChatCall ? undefined : session.petCallId
    if (!isChatCall && (!ownerPetId || !belongsToPet(session, ownerPetId))) return
    const members = isChatCall ? new Map(observers) : new Map([...observers].filter(([, member]) => member.petId === ownerPetId))
    if (!members.size) return
    const call: Call = {
      external: true,
      ownerPetId, members,
      sessionId: externalId,
      session,
      unsubscribe: undefined,
      started: true,
      wasActive: true,
      presentation: 'connecting',
      text: '正在接通语音…',
      publishedSessionId: undefined,
      outputLevel: 0,
      speakingPhase: false,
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
    restorePetCall()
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
      if (otherCallActive(control, call.ownerPetId)
        || (session.snapshot.phase !== 'idle' && !matchesCallOwner(call, session))) {
        await retire(call, 'failed', busyMessage(t), true, false)
        return
      }
      call.sessionId = sessionId
      call.session = session
      const unsubscribe = session.subscribe((state) => { consume(call, state) })
      if (active !== call || isDisposed()) { unsubscribe(); return }
      call.unsubscribe = unsubscribe
      call.started = true
      await session.start(call.ownerPetId === undefined ? undefined : { pet: true, petId: call.ownerPetId })
      if (active === call && session.snapshot.phase === 'idle') {
        const errText = session.snapshot.error
        await retire(call, errText ? 'failed' : 'ended', errText ? `通话失败：${errText}` : '通话已结束。', true, false)
      }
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
            if (previousGeneration !== generation) {
              delete liveObserver.outputLevel
              delete liveObserver.speaking
            }
            liveObserver.generation = generation
            liveObserver.suspended = false
          }
          observers.set(token, liveObserver)
          const call = active
          if (call === undefined) {
            restorePetCall()
            return
          }
          if (!call.external || (call.ownerPetId !== undefined && call.ownerPetId !== petId)) return
          const isNewMember = call.members.get(token) !== liveObserver
          call.members.set(token, liveObserver)
          if (isNewMember || wasSuspended || previousGeneration !== generation || liveObserver.pending !== undefined) {
            outputLevel(liveObserver, call.outputLevel, call.speakingPhase)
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
          if (previous.state !== 'idle') {
            if (previous.state === 'timed-out' || previous.state === 'failed') {
              const outcome = await stopSession(previous.retry, previous.retry, true).bounded
              if (isDisposed() || ticket !== sequence) return
              notice({ petId, generation }, 'failed', outcome === 'stopped' ? '上次通话已停止，请重新发起。' : '上次通话停止未确认，请稍后重试。')
            } else notice({ petId, generation }, 'failed', '上次通话停止未确认，请稍后重试。')
            return
          }
          if (active === undefined) restorePetCall()
          let call = active
          if (call !== undefined && call.ownerPetId !== undefined && call.ownerPetId !== petId) {
            requestedGeneration = undefined
            member = undefined
            notice({ petId, generation }, 'failed', busyMessage(t))
            return
          }
          if (call === undefined) {
            const control = voice?.()
            if (control === undefined) { notice({ petId, generation }, 'failed', '语音模块尚未接通。'); return }
            if (otherCallActive(control, petId)) { notice({ petId, generation }, 'failed', busyMessage(t)); return }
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
              external: false, ownerPetId: petId, members: new Map(), sessionId: undefined, session: undefined, unsubscribe: undefined,
              started: false, wasActive: false, presentation: 'connecting', text: '正在接通语音…', publishedSessionId: undefined,
              muted: undefined, outputLevel: 0, speakingPhase: false, ownerFence,
            }
            active = call
            member = { petId, generation }
            call.members.set(token, member)
            notice(member, call.presentation, call.text)
            void begin(call, control).catch(onError)
            return
          }
          member = { petId, generation }
          if (liveObserver !== undefined) {
            if (liveObserver.generation !== generation) {
              delete liveObserver.outputLevel
              delete liveObserver.speaking
            }
            liveObserver.generation = generation
            liveObserver.suspended = false
          }
          call.members.set(token, member)
          outputLevel(member, call.outputLevel, call.speakingPhase)
          notice(member, call.presentation, call.text, call.sessionId, call.muted)
        },
        async control(generation, action) {
          const call = active, current = call?.members.get(token)
          if (call !== undefined && call.ownerPetId !== undefined && call.ownerPetId !== petId) return
          if (call === undefined || current?.generation !== generation || current.suspended) {
            if (action === 'hangup' && requestedGeneration === generation) { sequence++; requestedGeneration = undefined }
            notice({ petId, generation }, 'ended', '当前没有进行中的通话。')
            return
          }
          if (call.session !== undefined && !matchesCallOwner(call, call.session)) {
            await retire(call, 'ended', '通话已结束。', true, false)
            return
          }
          if (action === 'hangup') { await retire(call, 'ended', '通话已结束。', true, true); return }
          if (call.session === undefined) return
          if (action === 'mute') { call.session.toggleMute(); return }
          const prevPresentation = call.presentation
          const prevText = call.text
          call.session.interrupt()
          if (active === call && call.presentation === prevPresentation && call.text === prevText) {
            notice(current, call.presentation, call.text, call.sessionId, call.muted)
          }
        },
        suspend(generation) {
          if (requestedGeneration === generation && member?.generation === generation) member.suspended = true
          if (liveObserver?.generation === generation) liveObserver.suspended = true
        },
        resume(generation) {
          if (liveObserver !== undefined) {
            if (liveObserver.generation !== generation) {
              delete liveObserver.outputLevel
              delete liveObserver.speaking
            }
            liveObserver.generation = generation
            liveObserver.suspended = false
          }
          if (requestedGeneration === undefined || member === undefined) return
          requestedGeneration = generation
          if (member.generation !== generation) {
            delete member.outputLevel
            delete member.speaking
          }
          member.generation = generation
          member.suspended = false
          if (active?.members.get(token) === member) outputLevel(member, active.outputLevel, active.speakingPhase)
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
          if (call === undefined || (call.ownerPetId !== undefined && call.ownerPetId !== petId)) return
          if (call.external) {
            const currentMember = call.members.get(token)
            if (currentMember === undefined || (generation !== undefined && currentMember.generation !== generation)) return
            call.members.delete(token)
            observers.delete(token)
            liveObserver = undefined
            if (call.members.size === 0) await retire(call, 'ended', '通话已结束。', false, false)
            return
          }
          if (!matchesRequested || !call.members.delete(token) || call.members.size > 0) return
          await retire(call, 'ended', '通话已结束。', false, true)
        },
      }
    },
    async dispose() {
      if (disposed) { if (fence.state !== 'idle') await fence.bounded; return }
      disposed = true
      stopWatchActivity()
      observers.clear()
      const call = active
      if (call !== undefined) await retire(call, 'ended', '通话已结束。', true, !call.external)
      else if (fence.state !== 'idle') await fence.bounded
    },
  }
}
