/** Local TTS streaming playback, startup greeting delivery, whisper requests, and proactive/chat-reply bubble projection. */
import type { PetDesktopApi, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetBubbleAction, PetView, PetWhisperView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { zh } from './locales.ts'
import { inferChatAffectFromText } from './schedule.ts'
import { buildClientStartupGreeting, randomUUID } from './uuid.ts'
import { watchPetWithRetry, watchPetWithSlowRecovery } from './watch-retry.ts'
import {
  reportOptionalBridgeFailure,
  sanitizeNoticeText,
  type BridgeProjection,
  type BridgeWhisperAttempt,
  type PetBridgeOptions,
  type PetBridgeRemote,
  type PetCopyTranslate,
  type PetExplainReactionInput,
  type PetSpeechSource,
} from './desktop-bridge-types.ts'
import type { StartupGreetingStatus } from './types.ts'

const STARTUP_EXPRESSION_WAIT_MS = 30_000
const MAX_SPEECH_SEGMENT_CHARS = 360
const MAX_SPEECH_SEGMENTS = 6

/**
 * Split long reply text into sentence-aligned chunks below the 500-char TTS guard.
 * @param raw Raw text to read aloud.
 * @param maxChars Maximum Unicode character count per segment.
 * @returns Ordered non-empty speech segments.
 */
export function splitSpeechSegments(raw: string, maxChars = MAX_SPEECH_SEGMENT_CHARS): string[] {
  const normalized = raw.replace(/\r\n?/gu, '\n').replace(/\n{2,}/gu, '\n').trim()
  if (!normalized) return []
  const totalChars = Array.from(normalized)
  if (totalChars.length <= maxChars) return [normalized]

  const sentences = normalized
    .split(/(?<=[。！？!?；;\n])/u)
    .map(part => part.trim())
    .filter(part => part.length > 0)
  const segments: string[] = []
  let current = ''
  let currentLen = 0

  const flush = (): void => {
    const trimmed = current.trim()
    if (trimmed.length > 0) segments.push(trimmed)
    current = ''
    currentLen = 0
  }

  for (const sentence of sentences) {
    if (segments.length >= MAX_SPEECH_SEGMENTS) break
    const sentenceChars = Array.from(sentence)
    if (sentenceChars.length > maxChars) {
      flush()
      const subParts = sentence.split(/(?<=[，,、])/u).map(part => part.trim()).filter(Boolean)
      for (const sub of subParts) {
        if (segments.length >= MAX_SPEECH_SEGMENTS) break
        const subChars = Array.from(sub)
        if (subChars.length > maxChars) {
          flush()
          for (let offset = 0; offset < subChars.length && segments.length < MAX_SPEECH_SEGMENTS; offset += maxChars) {
            const slice = subChars.slice(offset, offset + maxChars).join('').trim()
            if (slice.length > 0) segments.push(slice)
          }
          continue
        }
        if (currentLen > 0 && currentLen + subChars.length + 1 > maxChars) flush()
        if (segments.length >= MAX_SPEECH_SEGMENTS) break
        current = currentLen > 0 ? `${current} ${sub}` : sub
        currentLen = Array.from(current).length
      }
      continue
    }
    if (currentLen > 0 && currentLen + sentenceChars.length + 1 > maxChars) flush()
    if (segments.length >= MAX_SPEECH_SEGMENTS) break
    current = currentLen > 0 ? `${current} ${sentence}` : sentence
    currentLen = Array.from(current).length
  }
  if (segments.length < MAX_SPEECH_SEGMENTS) flush()
  return segments
}

/**
 * Detect browser autoplay-policy rejections so startup greetings can recover cleanly on next user gesture.
 * @param error Playback error thrown by `AudioContext` / `playReminderPcm*`.
 * @returns True when playback was blocked by browser autoplay policy before audio started.
 */
export function isAutoplayBlockedError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.name} ${error.message}` : String(error)
  return /audio context did not start|notallowederror|user didn't interact/iu.test(message)
}

function emitSpeechPhaseEvent(detail: {
  readonly petId: string | undefined
  readonly generation: number
  readonly phase: 'preparing' | 'speaking' | 'idle'
  readonly text?: string
  readonly canReplay?: boolean
}): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  window.dispatchEvent(new CustomEvent('avenlo:pet-speech-phase', { detail }))
}

/**
 * Prefill the active chat composer with a reaction prompt after an explain bubble action.
 * @param targetSession Target chat session identifier when available.
 * @param prefillText Draft text extracted from the interactive notice.
 */
export function prefillComposerFromExplainDraft(targetSession: SessionId | undefined, prefillText: string): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('avenlo-pet:prefill-composer', {
      detail: { sessionId: targetSession, text: prefillText },
    }))
  }
  if (typeof document === 'undefined') return
  const textarea = document.querySelector<HTMLTextAreaElement>('[data-composer-card] textarea')
  if (textarea !== null && textarea.value.trim() === '') {
    textarea.value = prefillText
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
    textarea.focus()
    return
  }
  const editable = document.querySelector<HTMLElement>('[data-composer-card] [contenteditable="true"]')
  if (
    editable !== null
    && !editable.hasAttribute('data-composer-input')
    && !editable.hasAttribute('data-lexical-editor')
    && editable.textContent.trim() === ''
  ) {
    editable.focus()
    editable.textContent = prefillText
    editable.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prefillText }))
  }
}

/** Bridge state hooks required by the speech, whisper, and proactive bubble controller. */
export interface PetBridgeSpeechHost {
  readonly petId?: string | undefined
  readonly ownerToken?: string | undefined
  readonly greetKey: string
  readonly greetedPets: Set<string>
  readonly desktop: PetDesktopApi
  readonly remote: Pick<PetBridgeRemote, 'watchWhisper' | 'requestWhisper' | 'requestAutomaticWhisper' | 'cancelWhisper' | 'watchChatReplies'>
  readonly t?: PetCopyTranslate | undefined
  readonly speech?: PetBridgeOptions['speech']
  readonly proactiveVoiceEnabled?: PetBridgeOptions['proactiveVoiceEnabled']
  readonly isSilent?: PetBridgeOptions['isSilent']
  readonly startupExpressionState?: PetBridgeOptions['startupExpressionState']
  readonly moodLabel?: PetBridgeOptions['moodLabel']
  readonly onStartupStatus?: PetBridgeOptions['onStartupStatus']
  readonly currentSession?: (() => SessionId | undefined) | undefined
  newSession(this: void): Promise<SessionId>
  onError(this: void, error: unknown): void
  readonly lifetimeSignal: AbortSignal
  cancelled(this: void): boolean
  getProjection(this: void): BridgeProjection | undefined
  getView(this: void): PetView | undefined
  isCurrentProjection(this: void, item: BridgeProjection): boolean
  matchesCommitted(this: void, item: BridgeProjection, frame: PetView): boolean
  isVisible(this: void): boolean | undefined
  isSleeping(this: void): boolean | undefined
  isPanicHidden(this: void): boolean
  isFullscreenSuppressed(this: void): boolean
  isVoiceCallIdle(this: void): boolean
  readonly hasActiveEphemeralVoice?: (() => boolean) | undefined
}

/** Local TTS, whisper, startup greeting, and chat-reply watch controller. */
export interface PetBridgeSpeechController {
  stopSpeech(reason: string, onlySource?: PetSpeechSource): void
  playLocalSpeech(generation: number, text: string, source: PetSpeechSource): void
  replayLastSpeech(generation: number): void
  cancelWhisper(): void
  whisperFailure(generation: number, requestId: string, text?: string): void
  requestWhisper(event: Extract<PetDesktopEvent, { type: 'whisper-request' }>, automatic?: boolean): void
  scheduleAutomatic(frame: PetView): void
  offerStartupGreeting(item: BridgeProjection, frame: PetView): void
  cancelStartupForInteraction(item: BridgeProjection): void
  handleReadyStartupGreeting(
    item: BridgeProjection,
    confirmed: PetView,
    greeting: PetView['startupGreeting'],
    startedAt: number,
  ): void
  presentChatReplyBubble(
    generation: number,
    requestId: string,
    text: string,
    sessionId?: string,
    actions?: readonly PetBubbleAction[],
  ): void
  markChatReplySeen(requestId: string, expiresAt: number): void
  notifyExplainReaction(reaction: PetExplainReactionInput): boolean
  consumeExplainDraft(noticeId: string | undefined, explicitDraft: string | undefined): string | undefined
  handleSessionChanged(): void
  handleActivityChanged(): void
  dispose(): void
}

/**
 * Create the speech, startup greeting, whisper, and proactive reply controller for one pet bridge.
 * @param host Bridge projection accessors, transport hooks, and lifecycle state.
 * @returns Controller methods driving local TTS, whispers, and proactive bubbles.
 */
export function createPetBridgeSpeechController(host: PetBridgeSpeechHost): PetBridgeSpeechController {
  const {
    petId, ownerToken, greetKey, greetedPets, desktop, remote, t, speech, proactiveVoiceEnabled,
    isSilent, startupExpressionState, moodLabel, onStartupStatus, currentSession, newSession, onError,
    lifetimeSignal, cancelled, getProjection, getView, isCurrentProjection, matchesCommitted,
    isVisible, isSleeping, isPanicHidden, isFullscreenSuppressed, isVoiceCallIdle, hasActiveEphemeralVoice,
  } = host

  let speechController: AbortController | undefined
  let speechSource: PetSpeechSource | undefined
  let speechCaption: { generation: number; id: string } | undefined
  let speechGeneration: number | undefined
  let lastSpoken: { generation: number; text: string; source: PetSpeechSource } | undefined
  let pendingBlockedSpeech: { generation: number; text: string; expiresAt: number } | undefined
  let detachBlockedGesture: (() => void) | undefined

  const clearBlockedSpeechRecovery = (): void => {
    pendingBlockedSpeech = undefined
    detachBlockedGesture?.()
    detachBlockedGesture = undefined
  }

  const closeSpeechCaption = (): void => {
    const caption = speechCaption
    speechCaption = undefined
    if (caption !== undefined && !cancelled()) {
      void desktop.command({
        kind: 'speaking',
        generation: caption.generation,
        speaking: false,
        caption: { id: caption.id },
      }).catch(onError)
    }
  }

  const stopSpeech = (reason: string, onlySource?: PetSpeechSource): void => {
    if (onlySource !== undefined && speechSource !== onlySource) return
    clearBlockedSpeechRecovery()
    const running = speechController
    const previousSource = speechSource
    const previousGeneration = speechGeneration ?? getView()?.renderer.generation
    speechController = undefined
    speechSource = undefined
    speechGeneration = undefined
    if (running !== undefined && previousSource === 'startup-greeting') onStartupStatus?.('cancelled')
    running?.abort(new Error(reason))
    closeSpeechCaption()
    if (previousGeneration !== undefined && !cancelled()) {
      emitSpeechPhaseEvent({ petId, generation: previousGeneration, phase: 'idle', canReplay: lastSpoken !== undefined })
    }
    const currentView = getView()
    if (
      (previousSource === 'proactive' || previousSource === 'chat-reply')
      && currentView?.renderer.generation !== undefined
      && !cancelled()
    ) {
      void desktop.command({ kind: 'speaking', generation: currentView.renderer.generation, speaking: false }).catch(onError)
    }
  }

  const canPlayLocalSpeech = (source: PetSpeechSource): boolean => (
    speech !== undefined
    && isSilent?.() !== true
    && !((source === 'proactive' || source === 'chat-reply') && proactiveVoiceEnabled?.() === false)
    && !((source === 'proactive' || source === 'chat-reply') && isFullscreenSuppressed())
    && !((source === 'proactive' || source === 'chat-reply') && hasActiveEphemeralVoice?.() === true)
    && isVoiceCallIdle()
  )

  const scheduleBlockedSpeechRecovery = (generation: number, text: string): void => {
    clearBlockedSpeechRecovery()
    if (cancelled() || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
    pendingBlockedSpeech = { generation, text, expiresAt: Date.now() + 120_000 }
    const onFirstGesture = (): void => {
      const pending = pendingBlockedSpeech
      clearBlockedSpeechRecovery()
      if (pending === undefined || Date.now() > pending.expiresAt || cancelled()) return
      if (isVisible() !== true || isSleeping() === true || isPanicHidden()) return
      if (!canPlayLocalSpeech('whisper')) return
      // Defer one tick so installReminderAudioUnlock's AudioContext.resume() runs first.
      setTimeout(() => {
        if (cancelled() || speechController !== undefined || isVisible() !== true || isSleeping() === true) return
        playLocalSpeech(pending.generation, pending.text, 'whisper')
      }, 0)
    }
    window.addEventListener('pointerdown', onFirstGesture, { capture: true, passive: true })
    window.addEventListener('keydown', onFirstGesture, { capture: true, passive: true })
    detachBlockedGesture = () => {
      window.removeEventListener('pointerdown', onFirstGesture, true)
      window.removeEventListener('keydown', onFirstGesture, true)
    }
  }

  const playLocalSpeech = (generation: number, text: string, source: PetSpeechSource): void => {
    if (speech === undefined || !canPlayLocalSpeech(source)) {
      if (source === 'startup-greeting') onStartupStatus?.('skipped')
      return
    }
    const segments = splitSpeechSegments(text)
    if (segments.length === 0) {
      if (source === 'startup-greeting') onStartupStatus?.('skipped')
      return
    }
    stopSpeech('replaced by a newer speech')
    const controller = new AbortController()
    speechController = controller
    speechSource = source
    speechGeneration = generation
    lastSpoken = { generation, text, source }
    const caption = { generation, id: randomUUID() }
    const useCaption = source === 'startup-greeting' || source === 'whisper'
    const cleanCaption = sanitizeNoticeText(sanitizeNoticeText(text).replace(/[\r\n\t]+/gu, ' '), 256)
    let playbackStarted = false
    let mouthOpened = false
    let autoplayBlocked = false
    const sendOpenMouthCommand = (): void => {
      if (cancelled() || speechController !== controller || controller.signal.aborted || mouthOpened) return
      mouthOpened = true
      if (useCaption) speechCaption = caption
      const captionPayload = useCaption ? { id: caption.id, ...(cleanCaption ? { text: cleanCaption } : {}) } : undefined
      void desktop.command({
        kind: 'speaking', generation, speaking: true, ...(captionPayload ? { caption: captionPayload } : {}),
      }).catch(onError)
    }
    const openMouth = (): void => {
      if (cancelled() || speechController !== controller || controller.signal.aborted) return
      playbackStarted = true
      emitSpeechPhaseEvent({ petId, generation, phase: 'speaking', text: cleanCaption })
      // Notify the desktop pet immediately when real TTS playback begins so bubble WebAudio sfx
      // fades out without overlapping the first 1.4s of speech; chat-affect clip grace is preserved
      // on the renderer side.
      sendOpenMouthCommand()
    }
    const playLevel = (level: number): void => {
      if (cancelled() || controller.signal.aborted || speechController !== controller) return
      if (!mouthOpened) return
      if (useCaption && speechCaption !== caption) return
      void desktop.command({ kind: 'speaking', generation, speaking: true, level }).catch(onError)
    }
    if (source === 'startup-greeting') onStartupStatus?.('synthesis')
    emitSpeechPhaseEvent({ petId, generation, phase: 'preparing', text: cleanCaption })
    const onStage = source === 'startup-greeting' ? (status: StartupGreetingStatus) => {
      if (speechController === controller) onStartupStatus?.(status)
    } : undefined
    const combinedSignal = AbortSignal.any([controller.signal, lifetimeSignal])
    void (async () => {
      for (let idx = 0; idx < segments.length; idx += 1) {
        if (combinedSignal.aborted || speechController !== controller || cancelled()) return
        const segment = segments[idx]
        if (segment === undefined) continue
        await speech(segment, combinedSignal, openMouth, playLevel, source, idx === 0 ? onStage : undefined)
      }
    })()
      .then(() => { if (source === 'startup-greeting' && !controller.signal.aborted) onStartupStatus?.(playbackStarted ? 'completed' : 'skipped') })
      .catch((error: unknown) => {
        if (controller.signal.aborted || cancelled()) return
        if (!playbackStarted && isAutoplayBlockedError(error)) {
          autoplayBlocked = true
          scheduleBlockedSpeechRecovery(generation, text)
          if (source === 'startup-greeting' || source === 'whisper') {
            return desktop.notice({
              generation,
              text: cleanCaption || text,
              priority: 'interactive',
              actions: [{
                id: 'replay-speech',
                label: t?.('webSpeechClickToPlay') ?? zh.webSpeechClickToPlay,
                primary: true,
              }],
            }).catch(onError)
          }
          return
        }
        if (source === 'whisper') {
          const fallbackText = t?.('whisperBroadcastFailed') ?? zh.whisperBroadcastFailed
          return desktop.notice({ generation, text: fallbackText }).catch(onError)
        }
        if (source === 'proactive' || source === 'chat-reply') {
          console.warn(`[avenlo-pet] ${source} speech playback failed:`, error)
        }
      })
      .finally(() => {
        if (useCaption) {
          if (speechCaption === caption) closeSpeechCaption()
        } else if (mouthOpened && speechController === controller && !cancelled()) {
          void desktop.command({ kind: 'speaking', generation, speaking: false }).catch(onError)
        }
        if (speechController === controller) {
          speechController = undefined
          speechSource = undefined
          speechGeneration = undefined
          if (!cancelled()) {
            emitSpeechPhaseEvent({ petId, generation, phase: 'idle', canReplay: playbackStarted && !autoplayBlocked })
          }
        }
      })
  }

  const replayLastSpeech = (generation: number): void => {
    const pending = pendingBlockedSpeech
    clearBlockedSpeechRecovery()
    const targetText = pending?.text ?? lastSpoken?.text
    if (targetText === undefined || targetText.trim().length === 0) return
    playLocalSpeech(generation, targetText, 'whisper')
  }

  let whisper: BridgeWhisperAttempt | undefined
  let lastWhisper: BridgeWhisperAttempt | undefined
  const unsettledWhispers = new Set<BridgeWhisperAttempt>()
  const whisperIds = new Map<string, number>()
  const supportsWhisper = petId !== undefined && ownerToken !== undefined
    && remote.watchWhisper !== undefined && remote.requestWhisper !== undefined && remote.cancelWhisper !== undefined
  let whisperAvailable = false
  let whisperWatching = false

  const cancelWhisperOnHost = async (attempt: BridgeWhisperAttempt): Promise<void> => {
    if (remote.cancelWhisper === undefined) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error('Pet whisper cancellation timed out')) }, 3000)
    })
    try { await Promise.race([remote.cancelWhisper(attempt.requestId, controller.signal), timeout]) }
    catch (error) { onError(error) }
    finally { if (timer !== undefined) clearTimeout(timer) }
  }

  const cancelWhisper = (): void => {
    stopSpeech('whisper cancelled', 'whisper')
    const attempt = whisper ?? lastWhisper
    if (attempt === undefined) return
    whisper = undefined; lastWhisper = undefined; attempt.cancelled = true; clearTimeout(attempt.timer); attempt.controller.abort()
    if (attempt.dispatched) void cancelWhisperOnHost(attempt)
  }

  const whisperFailure = (generation: number, requestId: string, text = '碎碎念暂不可用，请稍后重试。'): void => {
    const frame = getView()
    if (!cancelled() && isSleeping() === false && isVisible() && frame?.enabled && frame.renderer.generation === generation) {
      const cleaned = sanitizeNoticeText(text)
      void desktop.notice({ generation, text: cleaned || '...', whisper: { state: 'failed', requestId } }).catch(onError)
    }
  }

  const seenSilentNotices = new Map<string, number>()
  let activeSilentNoticeGeneration: number | undefined
  const isAutoWhisperBlocked = (): boolean => isSilent?.() === true || !isVoiceCallIdle() || hasActiveEphemeralVoice?.() === true

  const receiveWhisper = (result: PetWhisperView | null): void => {
    if (result === null) {
      if (activeSilentNoticeGeneration !== undefined) {
        const clearedGeneration = activeSilentNoticeGeneration
        activeSilentNoticeGeneration = undefined
        if (!cancelled() && getView()?.renderer.generation === clearedGeneration) {
          void desktop.notice({ generation: clearedGeneration, text: '' }).catch(onError)
        }
      }
      lastWhisper = undefined
      stopSpeech('whisper cleared', 'whisper')
      return
    }
    if (result.silentNotice === true) {
      const item = getProjection(), frame = getView()
      const now = Date.now()
      for (const [id, exp] of seenSilentNotices) if (exp <= now) seenSilentNotices.delete(id)
      if (
        item === undefined
        || frame === undefined
        || !isCurrentProjection(item)
        || !item.activated
        || !frame.enabled
        || !frame.renderer.ready
        || frame.pendingAppearance !== null
        || isSleeping() !== false
        || !isVisible()
        || isPanicHidden()
        || isSilent?.() === true
        || !isVoiceCallIdle()
        || hasActiveEphemeralVoice?.() === true
        || (petId !== undefined && result.petId !== petId)
        || result.generation !== item.generation
        || !Number.isSafeInteger(result.expiresAt)
        || result.expiresAt <= now
        || seenSilentNotices.has(result.requestId)
      ) return
      const text = sanitizeNoticeText(result.text)
      if (text === '') return
      seenSilentNotices.set(result.requestId, result.expiresAt)
      activeSilentNoticeGeneration = result.generation
      const priority = result.priority ?? 'interactive'
      void desktop.notice({
        generation: result.generation,
        text,
        ...(result.noticeId === undefined ? {} : { noticeId: result.noticeId }),
        ...(result.actions === undefined ? {} : { actions: result.actions }),
        priority,
        ...(result.actionHint === undefined ? {} : { actionHint: result.actionHint }),
        ...(result.imageName === undefined ? {} : { imageName: result.imageName }),
        ...(result.capsule === undefined ? {} : { capsule: result.capsule }),
        ...(result.sessionId ? { sessionId: String(result.sessionId) } : {}),
      }).catch(onError)
      if (result.walkTarget !== undefined
        && Number.isFinite(result.walkTarget.x)
        && Number.isFinite(result.walkTarget.y)) {
        void desktop.command({
          kind: 'walk-to',
          generation: result.generation,
          x: result.walkTarget.x,
          y: result.walkTarget.y,
          returnAfterMs: 6000,
        }).catch(onError)
      }
      // Strictly honor the `silentNotice` quiet contract: bubble-only, never unsolicited TTS.
      return
    }
    const attempt = whisper, item = getProjection(), frame = getView()
    if (attempt === undefined || attempt.sessionId === undefined || item === undefined || frame === undefined
      || isSleeping() !== false || !isVisible() || !isCurrentProjection(item) || !item.activated
      || !frame.enabled || !frame.renderer.ready || frame.pendingAppearance !== null
      || result.petId !== petId || result.sessionId !== attempt.sessionId || result.requestId !== attempt.requestId
      || result.generation !== attempt.generation || result.generation !== item.generation
      || (currentSession !== undefined && currentSession() !== attempt.sessionId)
      || (attempt.automatic && (isAutoWhisperBlocked() || frame.profile.automaticWhisper?.enabled !== true))
      || !Number.isSafeInteger(result.expiresAt) || result.expiresAt <= Date.now()) return
    const text = sanitizeNoticeText(result.text)
    if (text === '') return
    if (!attempt.acknowledged) { attempt.result ??= result; return }
    whisper = undefined; lastWhisper = attempt; clearTimeout(attempt.timer)
    void desktop.notice({
      generation: result.generation, text,
      ...(result.imageName === undefined ? {} : { imageName: result.imageName }),
      ...(result.capsule === undefined ? {} : { capsule: result.capsule }),
      whisper: {
        state: 'result', requestId: attempt.requestId, expiresAt: result.expiresAt,
        ...(attempt.automatic ? { automatic: true } : {}),
      },
    }).catch(onError)
    if (result.walkTarget !== undefined
      && Number.isFinite(result.walkTarget.x)
      && Number.isFinite(result.walkTarget.y)) {
      void desktop.command({
        kind: 'walk-to',
        generation: result.generation,
        x: result.walkTarget.x,
        y: result.walkTarget.y,
        returnAfterMs: 6000,
      }).catch(onError)
    }
    const speakWhisper = frame.profile.voiceBroadcast === true
      || (frame.profile.voiceBroadcast === undefined && proactiveVoiceEnabled?.() === true)
    if (speakWhisper) playLocalSpeech(result.generation, text, 'whisper')
  }

  const startWhisperWatch = (): void => {
    const open = remote.watchWhisper
    if (!supportsWhisper || open === undefined || whisperWatching || cancelled()) return
    whisperWatching = true
    void (async () => {
      try {
        const disconnected = () => {
          whisperAvailable = false
          const attempt = whisper
          cancelWhisper()
          if (attempt !== undefined && !attempt.automatic) whisperFailure(attempt.generation, attempt.requestId)
        }
        for await (const result of watchPetWithRetry(open, lifetimeSignal, 'Pet whisper watch ended', disconnected)) {
          if (cancelled()) return
          whisperAvailable = true
          receiveWhisper(result)
        }
      } catch (error) {
        reportOptionalBridgeFailure('whisper watch closed; resetting whisperAvailable', error, lifetimeSignal)
        whisperAvailable = false
      } finally {
        whisperWatching = false
      }
    })()
  }

  const requestWhisper = (event: Extract<PetDesktopEvent, { type: 'whisper-request' }>, automatic = false): void => {
    if (!automatic && !whisperWatching) startWhisperWatch()
    if (whisper?.requestId === event.requestId) return
    if (whisper !== undefined) { if (!automatic) whisperFailure(event.generation, event.requestId, '上一条碎碎念尚未结束，请稍后重试。'); return }
    const now = Date.now()
    for (const [requestId, expiresAt] of whisperIds) if (expiresAt <= now) whisperIds.delete(requestId)
    if (whisperIds.has(event.requestId)) return
    if (lastWhisper !== undefined) cancelWhisper()
    const item = getProjection(), frame = getView(), enqueueWhisper = remote.requestWhisper
    const automaticWhisper = remote.requestAutomaticWhisper
    if (!whisperAvailable || isSleeping() !== false || !isVisible() || unsettledWhispers.size > 0
      || whisperIds.size >= 128 || item === undefined
      || !isCurrentProjection(item) || !item.activated || frame === undefined || !frame.enabled || !frame.renderer.ready
      || frame.pendingAppearance !== null || item.generation !== event.generation || enqueueWhisper === undefined
      || (automatic && (isAutoWhisperBlocked() || automaticWhisper === undefined || currentSession === undefined
        || frame.profile.automaticWhisper?.enabled !== true))) {
      if (!automatic) whisperFailure(event.generation, event.requestId)
      return
    }
    whisperIds.set(event.requestId, now + 120_000)
    const targetSession = currentSession?.()
    if (currentSession !== undefined && targetSession === undefined) {
      if (!automatic) whisperFailure(event.generation, event.requestId, '请先选择一个对话。'); return
    }
    const controller = new AbortController()
    const attempt: BridgeWhisperAttempt = {
      requestId: event.requestId, generation: event.generation, controller, automatic,
      dispatched: false, acknowledged: false, cancelled: false,
      timer: setTimeout(() => {
        if (whisper !== attempt) return
        cancelWhisper(); if (!automatic) whisperFailure(attempt.generation, attempt.requestId, '暂时没有要说的话。')
      }, automatic ? 35_000 : 120_000),
    }
    whisper = attempt; unsettledWhispers.add(attempt)
    void (async () => {
      try {
        const sessionId = targetSession ?? await newSession()
        const activeSession = currentSession?.()
        if (
          cancelled()
          || whisper !== attempt
          || (activeSession !== undefined && activeSession !== sessionId)
          || (targetSession !== undefined && currentSession !== undefined && activeSession !== targetSession)
        ) return
        attempt.sessionId = sessionId
        attempt.dispatched = true
        const response = automatic && automaticWhisper !== undefined
          ? await automaticWhisper(sessionId, attempt.requestId, controller.signal)
          : await enqueueWhisper(sessionId, attempt.requestId, event.imageName, controller.signal)
        if (response.requestId !== attempt.requestId) throw new Error('Pet whisper acknowledgement mismatch')
        if (cancelled() || whisper !== attempt) return
        attempt.acknowledged = true
        if (attempt.result !== undefined) receiveWhisper(attempt.result)
      } catch {
        if (!cancelled() && !attempt.cancelled && whisper === attempt) {
          cancelWhisper(); if (!automatic) whisperFailure(attempt.generation, attempt.requestId)
        }
      } finally {
        unsettledWhispers.delete(attempt)
        if (attempt.cancelled && attempt.dispatched) await cancelWhisperOnHost(attempt)
      }
    })()
  }

  let automaticTimer: ReturnType<typeof setTimeout> | undefined
  let automaticSettingsKey = ''
  const scheduleAutomatic = (frame: PetView): void => {
    const settings = frame.profile.automaticWhisper, blocked = isAutoWhisperBlocked()
    const enabled = !blocked && settings?.enabled === true && remote.requestAutomaticWhisper !== undefined && ownerToken !== undefined
    const key = enabled ? `${settings.minMinutes}:${settings.maxMinutes}` : ''
    if (key === automaticSettingsKey && automaticTimer !== undefined) return
    if (automaticTimer !== undefined) clearTimeout(automaticTimer)
    automaticTimer = undefined
    automaticSettingsKey = key
    if (!enabled) {
      if (whisper?.automatic) cancelWhisper()
      return
    }
    const min = settings.minMinutes * 60_000, max = settings.maxMinutes * 60_000
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 120_000 || max <= min || max > 2_147_483_647) return
    automaticTimer = setTimeout(() => {
      automaticTimer = undefined
      const currentFrame = getView()
      if (!cancelled() && !isAutoWhisperBlocked() && currentFrame?.profile.automaticWhisper?.enabled && currentSession?.() !== undefined) {
        requestWhisper({ type: 'whisper-request', generation: currentFrame.renderer.generation, requestId: randomUUID() }, true)
      }
      const nextFrame = getView()
      if (!cancelled() && nextFrame !== undefined) scheduleAutomatic(nextFrame)
    }, Math.floor(min + Math.random() * (max - min + 1)))
  }

  const offerStartupGreeting = (item: BridgeProjection, frame: PetView): void => {
    if (!item.activated || item.startupGreeting === false) return
    const expressionState = startupExpressionState?.() ?? (isSilent?.() === true ? 'blocked' : 'ready')
    const greeting = item.startupGreeting
    const now = Date.now()
    // The native activation can arrive before the watch publishes this request's commit.
    const sameAppearance = matchesCommitted(item, frame) || frame.pendingAppearance?.requestId === item.requestId
    const startupDisabled = frame.profile.startupGreeting?.mode === 'off'
      || (frame.profile.startupGreeting?.mode === undefined && frame.profile.startupGreeting?.enabled === false)
    if (!isCurrentProjection(item) || !sameAppearance || !frame.enabled || startupDisabled
      || isVisible() === false || isSleeping() === true || !isVoiceCallIdle() || expressionState === 'blocked'
      || (greeting !== undefined && (greeting.waitUntil ?? greeting.expiresAt) <= now)) {
      item.startupGreeting = false
      clearTimeout(item.startupTimer)
      onStartupStatus?.('skipped')
      return
    }
    if (greeting === undefined || expressionState === 'pending' || isVisible() !== true || isSleeping() !== false) return
    item.startupGreeting = false
    clearTimeout(item.startupTimer)
    const offeredText = greeting.text
    let previous: string | undefined
    const historyKey = 'avenlo.startup-greetings'
    let history: [string, string][] = []
    try {
      const storage = Reflect.get(globalThis, 'localStorage') as Storage | undefined
      const raw = storage !== undefined && typeof storage.getItem === 'function' ? storage.getItem(historyKey) : null
      const parsed: unknown = raw !== null && raw.length <= 16_384 ? JSON.parse(raw) : {}
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        history = Object.entries(parsed).filter((entry): entry is [string, string] => entry[0].length <= 128 && typeof entry[1] === 'string' && entry[1].length <= 256).slice(-32)
        previous = history.find(([id]) => id === greetKey)?.[1]
      }
    } catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof DOMException)) {
        reportOptionalBridgeFailure('startup greeting history read degraded', error)
      }
    }
    const lines = frame.profile.startupGreeting?.lines
    const text = (lines?.length || offeredText === previous || offeredText === undefined
      ? buildClientStartupGreeting({
        name: frame.profile.name, moodLabel: moodLabel?.(),
        ...(lines === undefined ? {} : { lines }), ...(previous === undefined ? {} : { previous }),
      })
      : offeredText).trim()
    try {
      const storage = Reflect.get(globalThis, 'localStorage') as Storage | undefined
      if (storage !== undefined && typeof storage.setItem === 'function') {
        const otherPets = history.filter(([id]) => id !== greetKey).slice(-31)
        const nextHistory = Object.fromEntries([...otherPets, [greetKey, text.slice(0, 256)]])
        storage.setItem(historyKey, JSON.stringify(nextHistory))
      }
    } catch (error) {
      if (!(error instanceof DOMException)) {
        reportOptionalBridgeFailure('startup greeting history write degraded', error)
      }
    }
    const cleanText = sanitizeNoticeText(text)
    if (cleanText.length === 0) { onStartupStatus?.('skipped'); return }
    onStartupStatus?.('selected')
    const speak = frame.profile.startupGreeting?.mode === 'speak'
      || (frame.profile.startupGreeting?.mode === undefined
        && frame.profile.startupGreeting?.enabled !== false
        && frame.profile.voiceBroadcast !== false)
    void desktop.notice({ generation: item.generation, text: cleanText }).then(() => {
      if (!speak && isCurrentProjection(item)) onStartupStatus?.('displayed')
    }, (error: unknown) => {
      if (!speak && isCurrentProjection(item)) onStartupStatus?.('skipped')
      onError(error)
    })
    if (speak) playLocalSpeech(item.generation, cleanText, 'startup-greeting')
  }

  const cancelStartupForInteraction = (item: BridgeProjection): void => {
    const pending = item.startupGreeting !== false
    item.startupGreeting = false
    clearTimeout(item.startupTimer)
    if (speechSource === 'startup-greeting' && speechController !== undefined) stopSpeech('user interacted with startup greeting')
    else if (pending) onStartupStatus?.('skipped')
  }

  const handleReadyStartupGreeting = (
    item: BridgeProjection,
    confirmed: PetView,
    greeting: PetView['startupGreeting'],
    startedAt: number,
  ): void => {
    const latest = getView()
    const startupDisabled = confirmed.profile.startupGreeting?.mode === 'off'
      || (confirmed.profile.startupGreeting?.mode === undefined && confirmed.profile.startupGreeting?.enabled === false)
    if (startupDisabled) onStartupStatus?.('skipped')
    if (!isCurrentProjection(item) || latest === undefined || !confirmed.enabled || startupDisabled
      || greetedPets.has(greetKey) || greeting === null || (greeting !== undefined && greeting.generation !== item.generation)) return
    greetedPets.add(greetKey)
    if (item.startupGreeting === false) return
    // A first Companion snapshot can lag the Host offer. Only a greeting observed during that initialization may outlive it.
    item.startupGreeting = {
      text: greeting?.text, expiresAt: greeting?.expiresAt ?? startedAt + 10_000,
      waitUntil: startupExpressionState?.() === 'pending'
        ? (item.activatedAt ?? startedAt) + STARTUP_EXPRESSION_WAIT_MS
        : undefined,
    }
    const deadline = item.startupGreeting.waitUntil ?? item.startupGreeting.expiresAt
    item.startupTimer = setTimeout(() => {
      if (isCurrentProjection(item) && item.startupGreeting !== false) {
        item.startupGreeting = false
        onStartupStatus?.('expired')
      }
    }, Math.max(0, deadline - Date.now()))
    offerStartupGreeting(item, latest)
  }

  const seenChatReplies = new Map<string, number>()
  const presentChatReplyBubble = (
    generation: number,
    requestId: string,
    text: string,
    sessionId?: string,
    actionsOverride?: readonly PetBubbleAction[],
  ): void => {
    const trimmed = sanitizeNoticeText(text)
    if (!trimmed) return
    const inferred = inferChatAffectFromText(trimmed)
    if (inferred.mood !== 'neutral') {
      void desktop.command({
        kind: 'chat-affect',
        generation,
        mood: inferred.mood,
        intensity: inferred.intensity,
      }).catch(onError)
    }
    const actions: readonly PetBubbleAction[] = actionsOverride ?? [
      {
        id: 'voice-reply',
        label: t?.('bubbleVoiceReply') ?? zh.bubbleVoiceReply,
        primary: true,
        ...(sessionId ? { sessionId } : {}),
      },
      {
        id: 'quick-chat',
        label: t?.('bubbleQuickChat') ?? zh.bubbleQuickChat,
        ...(sessionId ? { sessionId } : {}),
      },
      {
        id: 'open-session',
        label: t?.('bubbleOpenChat') ?? zh.bubbleOpenChat,
        ...(sessionId ? { sessionId } : {}),
      },
    ]
    const willSpeakChatReply = canPlayLocalSpeech('chat-reply')
    void desktop.notice({
      generation,
      text: trimmed,
      noticeId: `chat-reply-${requestId}`,
      priority: 'interactive',
      ...(sessionId ? { sessionId } : {}),
      actions,
    }).catch(onError)
    if (willSpeakChatReply) playLocalSpeech(generation, trimmed, 'chat-reply')
  }

  const startChatReplyWatch = (): void => {
    const openReplies = remote.watchChatReplies
    if (openReplies === undefined || cancelled()) return
    void (async () => {
      try {
        for await (const reply of watchPetWithSlowRecovery(openReplies, lifetimeSignal, 'Pet chat reply watch ended')) {
          if (cancelled()) return
          const now = Date.now()
          for (const [id, exp] of seenChatReplies) if (exp <= now) seenChatReplies.delete(id)
          if (seenChatReplies.has(reply.requestId) || reply.expiresAt <= now) continue
          const item = getProjection(), frame = getView()
          const activeSession = currentSession?.()
          if (
            item === undefined
            || !isCurrentProjection(item)
            || !item.activated
            || frame?.enabled !== true
            || isSleeping() !== false
            || isVisible() !== true
            || isPanicHidden()
            || !isVoiceCallIdle()
            || hasActiveEphemeralVoice?.() === true
            || (activeSession !== undefined && reply.sessionId !== ''
              && reply.sessionId !== String(activeSession))
          ) continue
          const text = sanitizeNoticeText(reply.text)
          if (!text) continue
          seenChatReplies.set(reply.requestId, reply.expiresAt)
          presentChatReplyBubble(item.generation, reply.requestId, text, reply.sessionId)
        }
      } catch (error) {
        reportOptionalBridgeFailure('chat reply watch closed', error, lifetimeSignal)
      }
    })()
  }

  startWhisperWatch()
  startChatReplyWatch()

  const seenExplainReactions = new Map<string, number>()
  const explainDrafts = new Map<string, { draft: string; expiresAt: number }>()

  return {
    stopSpeech,
    playLocalSpeech,
    replayLastSpeech,
    cancelWhisper,
    whisperFailure,
    requestWhisper,
    scheduleAutomatic,
    offerStartupGreeting,
    cancelStartupForInteraction,
    handleReadyStartupGreeting,
    presentChatReplyBubble,
    markChatReplySeen(requestId, expiresAt) {
      seenChatReplies.set(requestId, expiresAt)
    },
    consumeExplainDraft(noticeId, explicitDraft) {
      const savedDraft = noticeId === undefined ? undefined : explainDrafts.get(noticeId)
      const prefillText = (explicitDraft !== undefined && explicitDraft.trim().length > 0)
        ? explicitDraft.trim()
        : (savedDraft !== undefined && savedDraft.expiresAt > Date.now() ? savedDraft.draft : undefined)
      if (prefillText !== undefined && noticeId !== undefined) explainDrafts.delete(noticeId)
      return prefillText
    },
    notifyExplainReaction(reaction) {
      const item = getProjection(), frame = getView()
      if (
        cancelled()
        || isPanicHidden()
        || isSilent?.() === true
        || isVisible() !== true
        || isSleeping() !== false
        || !isVoiceCallIdle()
        || hasActiveEphemeralVoice?.() === true
        || item === undefined
        || !isCurrentProjection(item)
        || !item.activated
        || frame?.enabled !== true
      ) return false
      const now = Date.now()
      for (const [key, exp] of seenExplainReactions) if (exp <= now) seenExplainReactions.delete(key)
      for (const [id, entry] of explainDrafts) if (entry.expiresAt <= now) explainDrafts.delete(id)
      const dedupKey = reaction.callId ? `${reaction.callId}:${reaction.kind}` : undefined
      if (dedupKey !== undefined && seenExplainReactions.has(dedupKey)) return false
      if (dedupKey !== undefined) seenExplainReactions.set(dedupKey, now + 5000)

      const topicLabel = reaction.title !== undefined && !reaction.topic.includes(reaction.title)
        ? Array.from(`${reaction.topic} · ${reaction.title}`).slice(0, 44).join('')
        : reaction.topic
      const detailLabel = reaction.detail
      const formatExplain = (
        key:
          | 'explainConfusedBubble'
          | 'explainConfusedDetailBubble'
          | 'explainAhaBubble'
          | 'explainExploredBubble'
          | 'explainAskDraft'
          | 'explainAskDetailDraft'
          | 'explainContinueDraft'
          | 'explainContinueDetailDraft',
      ): string => {
        const params = detailLabel === undefined ? { topic: topicLabel } : { topic: topicLabel, detail: detailLabel }
        const translated = t?.(key, params)
        let resolved = translated ?? zh[key]
        resolved = resolved.replace('{topic}', () => topicLabel)
        if (detailLabel !== undefined) resolved = resolved.replace('{detail}', () => detailLabel)
        return resolved
      }
      const continueLabel = t?.('bubbleContinue') ?? zh.bubbleContinue
      const noticeId = `explain-${randomUUID()}`
      let text: string
      let draftText: string
      let actions: readonly PetBubbleAction[]
      if (reaction.kind === 'confused') {
        text = formatExplain(detailLabel === undefined ? 'explainConfusedBubble' : 'explainConfusedDetailBubble')
        draftText = Array.from(formatExplain(detailLabel === undefined ? 'explainAskDraft' : 'explainAskDetailDraft'))
          .slice(0, 220)
          .join('')
        actions = [
          {
            id: 'quick-chat',
            label: t?.('bubbleChatBriefly') ?? zh.bubbleChatBriefly,
            primary: true,
            draft: draftText,
          },
          { id: 'dismiss', label: continueLabel },
        ]
      } else {
        text = formatExplain(reaction.kind === 'aha' ? 'explainAhaBubble' : 'explainExploredBubble')
        draftText = Array.from(formatExplain(detailLabel === undefined ? 'explainContinueDraft' : 'explainContinueDetailDraft'))
          .slice(0, 220)
          .join('')
        actions = [
          {
            id: 'open-session',
            label: t?.('bubbleOpenChat') ?? zh.bubbleOpenChat,
            primary: true,
            draft: draftText,
            ...(reaction.sessionId === undefined ? {} : { sessionId: reaction.sessionId }),
          },
          { id: 'dismiss', label: continueLabel },
        ]
      }
      const safeBubble = sanitizeNoticeText(text)
      if (!safeBubble) return false
      const actionHint = reaction.kind === 'aha'
        ? 'celebrate' as const
        : reaction.kind === 'confused'
          ? 'comfort' as const
          : 'greet' as const
      explainDrafts.set(noticeId, { draft: draftText, expiresAt: now + 60_000 })
      void desktop.notice({
        generation: item.generation,
        text: safeBubble,
        noticeId,
        priority: 'interactive',
        actionHint,
        reaction: reaction.kind,
        ...(reaction.sessionId === undefined ? {} : { sessionId: reaction.sessionId }),
        actions,
      }).catch(onError)
      return true
    },
    handleSessionChanged() {
      const attempt = whisper ?? lastWhisper
      if (attempt !== undefined && attempt.sessionId !== currentSession?.()) {
        cancelWhisper()
        if (!attempt.automatic) whisperFailure(attempt.generation, attempt.requestId, '已切换会话，碎碎念结果未确认。')
      }
    },
    handleActivityChanged() {
      const frame = getView()
      if (cancelled() || frame === undefined) return
      if (isSilent?.() === true || !isVoiceCallIdle()) stopSpeech('Companion expression is silent or voice call active')
      const item = getProjection()
      if (item !== undefined) offerStartupGreeting(item, frame)
      scheduleAutomatic(frame)
    },
    dispose() {
      clearBlockedSpeechRecovery()
      if (automaticTimer !== undefined) clearTimeout(automaticTimer)
      cancelWhisper()
    },
  }
}
