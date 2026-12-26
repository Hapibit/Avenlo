/** Ephemeral PTT/ASR voice reply turns and LiveVoice PTT integration for the desktop pet bridge. */
import type { PetDesktopApi, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { zh } from './locales.ts'
import { randomUUID } from './uuid.ts'
import {
  reportOptionalBridgeFailure,
  sanitizeNoticeText,
  type PetBridgeOptions,
  type PetBridgeRemote,
  type PetCallPresentation,
  type PetCopyTranslate,
  type PetVoiceControl,
  type PetVoiceSession,
} from './desktop-bridge-types.ts'
import {
  anyCallActive,
  belongsToPet,
  busyMessage,
  canShareWithPet,
  otherCallActive,
  resolveCallPhaseStatus,
  voiceOutputLevel,
} from './desktop-bridge-voice-coordinator.ts'
import { AsrStreamUnavailableError } from './pet-asr-stream.ts'

export { createPetVoiceCoordinator } from './desktop-bridge-voice-coordinator.ts'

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
  readonly recordSpeechStream?: PetBridgeOptions['recordSpeechStream']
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
  syncExternalCall(): void
  disposeCall(): Promise<void>
}

/**
 * Create the per-bridge voice controller managing legacy calls, LiveVoice PTT, and ephemeral ASR turns.
 * @param host Bridge state accessors, speech/bubble hooks, and lifetime signals.
 * @returns Voice interaction methods and cleanup hooks.
 */
export function createPetBridgeVoiceController(host: PetBridgeVoiceHost): PetBridgeVoiceController {
  const {
    petId, desktop, remote, t, sessionFailedText, lifetimeSignal, voice, recordSpeech, recordSpeechStream,
    currentSession, newSession, cancelled, getCurrentGeneration, stopSpeech,
    markChatReplySeen, presentChatReplyBubble, onError,
  } = host

  let pttToggleActive = false
  const petIntent = { pet: true as const, ...(petId === undefined ? {} : { petId }) }
  const lostCall = (session: PetVoiceSession): boolean =>
    session.snapshot.phase !== 'idle' && !belongsToPet(session, petId)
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
  type ActiveEphemeralRecorder =
    | {
      readonly kind: 'batch'
      readonly generation: number
      readonly recorder: { stop(): Promise<string>; cancel(): void }
      finishing: boolean
    }
    | {
      readonly kind: 'stream'
      readonly generation: number
      readonly recorder: { finish(): Promise<string>; cancel(): void }
      finishing: boolean
    }
  let ephemeralRecorder: ActiveEphemeralRecorder | undefined
  let ephemeralRecorderStarting = false
  let micErrorHoldingBubble = false
  let streamingUnsupportedUntil = 0
  const isStreamingUnsupportedError = (error: AsrStreamUnavailableError): boolean =>
    ('code' in error && error.code === 'STREAMING_UNSUPPORTED_FOR_PROVIDER')
    || error.message.includes('STREAMING_UNSUPPORTED_FOR_PROVIDER')
    || /only available for aliyun bailian/iu.test(error.message)

  /** 桌宠通话的稳定归属：明确 Session + 语音模块唯一客户端会话（external=true 表示镜像普通聊天通话）。 */
  type ActiveCallEntry = {
    readonly external: boolean
    readonly generation: number
    readonly sessionId: SessionId
    readonly session: PetVoiceSession
    unsubscribe: () => void
    presentation: PetCallPresentation
    text: string
    muted: boolean | undefined
  }
  let activeCall: ActiveCallEntry | undefined
  const matchesEntry = (entry: ActiveCallEntry, session: PetVoiceSession): boolean =>
    entry.external ? canShareWithPet(session, petId) : belongsToPet(session, petId)
  const callGeneration = (entry: ActiveCallEntry | undefined): number => getCurrentGeneration() ?? entry?.generation ?? 0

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
    (recordSpeechStream !== undefined || (recordSpeech !== undefined && remote.transcribeSpeech !== undefined))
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
      try {
        activeRec.recorder.cancel()
      } catch (error) {
        reportOptionalBridgeFailure('ephemeral recorder cancel on teardown', error)
      }
    }
    if (!handledSessionAttempt && options?.clearBubble === true && options.generation !== undefined && !cancelled()) {
      micErrorHoldingBubble = false
      void desktop.notice({ generation: options.generation, text: '' }).catch(onError)
    }
  }

  const callNotice = (call: PetCallPresentation, text: string, muted?: boolean): Promise<void> => {
    const currentCall = activeCall
    return desktop.notice({
      generation: callGeneration(currentCall),
      text: sanitizeNoticeText(text) || '...',
      call,
      ...(currentCall === undefined ? {} : { sessionId: String(currentCall.sessionId) }),
      ...(muted === undefined ? {} : { muted }),
    }).catch(onError)
  }

  const stopCall = async (state: 'ended' | 'failed', text: string, stopSession = true, awaitPendingFence = false): Promise<void> => {
    const currentCall = activeCall
    if (currentCall === undefined) return
    activeCall = undefined
    currentCall.unsubscribe()
    let stopError: unknown
    if (stopSession && matchesEntry(currentCall, currentCall.session)) {
      try {
        await currentCall.session.stop()
      } catch (error) {
        stopError = error
        onError(error)
      }
    } else if (awaitPendingFence) {
      const ownerFence = voice?.()?.stopFence
      if (ownerFence?.state === 'pending') {
        let timer: ReturnType<typeof setTimeout> | undefined
        const timedOut = new Promise<boolean>((resolve) => { timer = setTimeout(() => { resolve(true) }, 3000) })
        try {
          const didTimeout = await Promise.race([ownerFence.retry().then(() => false), timedOut])
          if (didTimeout) stopError = new Error('pet: voice stop unconfirmed')
        } catch (error) {
          stopError = error
          onError(error)
        } finally {
          clearTimeout(timer)
        }
      }
    }
    const fenceState = voice?.()?.stopFence?.state
    const unconfirmed = stopError !== undefined || (fenceState !== undefined && fenceState !== 'clear')
    if (!cancelled()) {
      const gen = getCurrentGeneration() ?? currentCall.generation
      void desktop.command({ kind: 'speaking', generation: gen, speaking: false, level: 0 }).catch(onError)
      const externalId = voice?.()?.activeSessionId?.()
      if (!unconfirmed && state === 'ended' && externalId !== undefined && externalId !== '' && externalId !== String(currentCall.sessionId)) {
        if (syncExternalCall()) return
      }
      const nextState: PetCallPresentation = unconfirmed ? 'failed' : state
      const rawNext = unconfirmed ? (t ? t('callStopUnconfirmed') : zh.callStopUnconfirmed) : text
      await desktop.notice({
        generation: gen,
        text: sanitizeNoticeText(rawNext) || '...',
        call: nextState,
        sessionId: String(currentCall.sessionId),
      }).catch(onError)
    }
  }

  const attachCall = (entry: ActiveCallEntry): void => {
    activeCall = entry
    let sawConnecting = entry.external && entry.session.snapshot.phase === 'connecting'
    let wasActive = entry.external && entry.session.snapshot.phase !== 'idle' && entry.session.snapshot.phase !== 'connecting'
    let lastNoticeKey = ''
    let previousLevel = 0
    let previousSpeaking = false
    const emitSpeakingLevel = (speaking: boolean, level: number): void => {
      if (previousSpeaking === speaking && previousLevel === level) return
      previousSpeaking = speaking
      previousLevel = level
      void desktop.command({ kind: 'speaking', generation: callGeneration(entry), speaking, level }).catch(onError)
    }
    entry.unsubscribe = entry.session.subscribe((state) => {
      if (cancelled() || activeCall !== entry) return
      if (state.phase !== 'idle' && !matchesEntry(entry, entry.session)) {
        void stopCall('ended', '通话已结束。', false)
        return
      }
      if (state.phase === 'idle') {
        if (wasActive || sawConnecting) {
          const detail = state.error
          void stopCall(detail ? 'failed' : 'ended', detail ? `通话失败：${detail}` : '通话已结束。', false, detail === undefined)
        }
        return
      }
      if (state.phase === 'error') {
        void stopCall('failed', `通话失败：${state.error ?? '语音服务错误'}`, !entry.external)
        return
      }
      if (state.phase === 'connecting') {
        sawConnecting = true
        emitSpeakingLevel(false, 0)
        const key = `connecting:${String(state.muted)}`
        if (lastNoticeKey === key) return
        lastNoticeKey = key
        entry.presentation = 'connecting'
        entry.text = '正在接通语音…'
        entry.muted = state.muted
        void callNotice('connecting', entry.text, state.muted)
        return
      }
      wasActive = true
      const speakingPhase = state.phase === 'speaking'
      const level = voiceOutputLevel(state)
      emitSpeakingLevel(speakingPhase, level)
      const key = `${state.phase}:${speakingPhase ? '1' : '0'}:${String(state.muted)}`
      if (key === lastNoticeKey) return
      lastNoticeKey = key
      const label = resolveCallPhaseStatus(speakingPhase, state.phase, t, state.muted)
      entry.presentation = speakingPhase ? 'speaking' : 'connected'
      entry.text = label
      entry.muted = state.muted
      void callNotice(entry.presentation, label, state.muted)
    })
  }

  const syncExternalCall = (): boolean => {
    if (petId !== undefined || activeCall !== undefined || cancelled()) return false
    const control = voice?.()
    const externalId = control?.activeSessionId?.()
    if (control === undefined || externalId === undefined || externalId === '') return false
    const session = control.sessionOf(externalId)
    if (session.snapshot.phase === 'idle' || session.snapshot.phase === 'error' || session.callOwner !== 'chat') return false
    const generation = getCurrentGeneration() ?? 0
    attachCall({
      external: true, generation, sessionId: externalId as SessionId, session, unsubscribe: () => {},
      presentation: 'connecting', text: '正在接通语音…', muted: session.snapshot.muted,
    })
    return true
  }

  const startCall = async (event: Extract<PetDesktopEvent, { type: 'call-request' }>): Promise<void> => {
    cancelEphemeralVoiceTurn()
    const control = voice?.()
    if (control === undefined) {
      await desktop.notice({ generation: event.generation, text: '语音模块尚未接通。', call: 'failed' }).catch(onError)
      return
    }
    syncExternalCall()
    if (activeCall?.external) return
    if (otherCallActive(control, petId)) {
      await desktop.notice({ generation: event.generation, text: busyMessage(t), call: 'failed' }).catch(onError)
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
    if (cancelled() || getCurrentGeneration() !== event.generation) return
    if (
      otherCallActive(control, petId)
      || (session.snapshot.phase !== 'idle' && !canShareWithPet(session, petId))
    ) {
      await desktop.notice({ generation: event.generation, text: busyMessage(t), call: 'failed' }).catch(onError)
      return
    }
    if (session.snapshot.phase !== 'idle' && session.callOwner === 'chat') {
      syncExternalCall()
      return
    }
    const entry: ActiveCallEntry = {
      external: false, generation: event.generation, sessionId, session, unsubscribe: () => {},
      presentation: 'connecting', text: '正在接通语音…', muted: undefined,
    }
    attachCall(entry)
    try {
      await session.start(petIntent)
      if (activeCall === entry && session.snapshot.phase === 'idle') {
        const errText = session.snapshot.error
        await stopCall(errText ? 'failed' : 'ended', errText ? `通话失败：${errText}` : '通话已结束。', false)
      }
    } catch (error) {
      if (activeCall === entry) await stopCall('failed', `通话失败：${error instanceof Error ? error.message : String(error)}`, true)
    }
  }

  const callControl = async (event: Extract<PetDesktopEvent, { type: 'call-control' }>): Promise<void> => {
    const currentCall = activeCall
    if (currentCall === undefined || (currentCall.session.snapshot.phase !== 'idle' && !matchesEntry(currentCall, currentCall.session))) {
      await desktop.notice({ generation: event.generation, text: '当前没有进行中的通话。', call: 'ended' }).catch(onError)
      return
    }
    if (event.action === 'hangup') { await stopCall('ended', '通话已结束。', true); return }
    if (event.action === 'mute') { currentCall.session.toggleMute(); return }
    const prevPresentation = currentCall.presentation
    const prevText = currentCall.text
    currentCall.session.interrupt()
    if (activeCall === currentCall && currentCall.presentation === prevPresentation && currentCall.text === prevText) {
      await callNotice(currentCall.presentation, currentCall.text, currentCall.muted)
    }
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
      try {
        activeRec.recorder.cancel()
      } catch (error) {
        reportOptionalBridgeFailure('ephemeral recorder cancel on turn abort', error)
      }
    }
    const turnAborted = (): boolean => cancelled() || turnAbort.signal.aborted
    const turnValid = (): boolean => !turnAborted() && currentSession?.() === expectedSession
    lifetimeSignal.addEventListener('abort', onLifetimeAbort, { once: true })
    turnAbort.signal.addEventListener('abort', onStopAbort, { once: true })
    let voiceTranscriptSent = false
    try {
      let transcript: string
      if (activeRec.kind === 'stream') {
        transcript = (await activeRec.recorder.finish()).trim()
        turnAbort.signal.removeEventListener('abort', onStopAbort)
        if (!turnValid()) return false
      } else {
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
        transcript = (await remote.transcribeSpeech?.(pcm16Base64, turnAbort.signal))?.trim() ?? ''
      }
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
    const control = voice?.()
    const rejectBusy = async (): Promise<false> => {
      clearPttSessionWatch()
      pttToggleActive = false
      pttSessionId = undefined
      if (active && !cancelled()) {
        micErrorHoldingBubble = true
        await desktop.notice({ generation, text: busyMessage(t), call: 'failed' }).catch(onError)
      }
      return false
    }
    const isLiveCallBusy = (): boolean =>
      (activeCall !== undefined && activeCall.session.snapshot.phase !== 'idle')
      || (control !== undefined && anyCallActive(control))
    if (active && isLiveCallBusy()) return rejectBusy()
    if (active) stopSpeech('push-to-talk started')
    const clearReleasedBubble = (): void => {
      if (!active && !micErrorHoldingBubble && !cancelled()) {
        void desktop.notice({ generation, text: '' }).catch(onError)
      }
    }
    if (canUseEphemeralVoiceReply() && (recordSpeechStream !== undefined || recordSpeech !== undefined)) {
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
        const listeningActions = mode === 'hold'
          ? [{ id: 'voice-reply-cancel', label: '取消' }]
          : [
            { id: 'voice-reply-send', label: '说完了，发送', primary: true },
            { id: 'voice-reply-cancel', label: '取消' },
          ]
        const recordOptions = {
          maxDurationMs: 45_000,
          signal: startAbort.signal,
          onAutoStop: () => { void finishEphemeralVoiceReply(generation) },
        }
        const startTask = (async (): Promise<ActiveEphemeralRecorder> => {
          const canTryStream = recordSpeechStream !== undefined
            && (recordSpeech === undefined || remote.transcribeSpeech === undefined || Date.now() >= streamingUnsupportedUntil)
          if (canTryStream) {
            try {
              const streamRec = await recordSpeechStream({
                ...recordOptions,
                onPartial: (partialText) => {
                  const cleanPartial = sanitizeNoticeText(partialText)
                  if (!cleanPartial || startSeq !== ephemeralStartSeq || cancelled() || ephemeralRecorder?.kind !== 'stream' || ephemeralRecorder.finishing) return
                  micErrorHoldingBubble = false
                  void desktop.notice({ generation, text: cleanPartial, priority: 'interactive', actionHint: 'listen', actions: listeningActions }).catch(onError)
                },
              })
              streamingUnsupportedUntil = 0
              return { kind: 'stream', generation, recorder: streamRec, finishing: false }
            } catch (error) {
              if (!(error instanceof AsrStreamUnavailableError) || startAbort.signal.aborted
                || recordSpeech === undefined || remote.transcribeSpeech === undefined) {
                throw error
              }
              if (isStreamingUnsupportedError(error)) streamingUnsupportedUntil = Date.now() + 60_000
            }
          }
          if (recordSpeech === undefined) {
            throw new Error('语音录音模块尚未就绪，请先启用语音模块~')
          }
          const batchRec = await recordSpeech(recordOptions)
          return { kind: 'batch', generation, recorder: batchRec, finishing: false }
        })()
        const trackedStart = startTask.then(() => undefined, () => undefined)
        ephemeralStartPromise = trackedStart
        try {
          const startedRec = await startTask
          if (startSeq === ephemeralStartSeq) ephemeralRecorderStarting = false
          if (isLiveCallBusy()) {
            startedRec.recorder.cancel()
            return await rejectBusy()
          }
          if (startSeq !== ephemeralStartSeq || startAbort.signal.aborted || cancelled() || !isPttToggleActive()) {
            startedRec.recorder.cancel()
            return false
          }
          ephemeralRecorder = startedRec
          micErrorHoldingBubble = false
          void desktop.notice({
            generation,
            text: mode === 'hold' ? '正在听你说，松开即发送…' : (sanitizeNoticeText(toggleText ?? '') || '正在听你说…'),
            priority: 'interactive',
            actionHint: 'listen',
            actions: listeningActions,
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
      : pttSessionId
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
    if (!targetSessionId || (active && (!isPttToggleActive() || cancelled()))) {
      clearReleasedBubble()
      return false
    }
    const liveSession = control.sessionOf(targetSessionId)
    if (lostCall(liveSession) || (active && (otherCallActive(control, petId)
      || (liveSession.snapshot.phase !== 'idle' && !belongsToPet(liveSession, petId))))) return rejectBusy()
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
      let started: boolean | void = true
      if (control.setPushToTalk) {
        started = await control.setPushToTalk(active, targetSessionId, petIntent)
      } else if (liveSession.setPushToTalk) {
        await liveSession.setPushToTalk(active, petIntent)
      } else {
        if (active && liveSession.snapshot.phase === 'idle') await liveSession.start(petIntent)
        if (lostCall(liveSession)) return await rejectBusy()
        if (liveSession.snapshot.phase !== 'idle' && (liveSession.snapshot.muted === true) === isPttToggleActive()) {
          liveSession.toggleMute()
        }
      }
      if (lostCall(liveSession)) return await rejectBusy()
      if (!active) {
        clearReleasedBubble()
        return started !== false
      }
      if (started === false || liveSession.snapshot.phase === 'idle') {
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
    syncExternalCall: () => { syncExternalCall() },
    async disposeCall() {
      clearPttSessionWatch()
      pttToggleActive = false
      pttSessionId = undefined
      const call = activeCall
      activeCall = undefined
      call?.unsubscribe()
      if (call === undefined) return
      if (!cancelled()) {
        void desktop.command({ kind: 'speaking', generation: callGeneration(call), speaking: false, level: 0 }).catch(onError)
      }
      if (!call.external && matchesEntry(call, call.session)) {
        try {
          await call.session.stop()
        } catch (error) {
          onError(error)
        }
      }
    },
  }
}
