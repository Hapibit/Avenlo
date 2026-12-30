/** Serialized TTS synthesis, PCM playback queueing, and startup greeting preview for `mount.ts`. */
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PetDesktopApi } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { LEGACY_PET_ID, type PetBridgeOptions, type PetBridgeRemote } from './desktop-bridge.ts'
import { isAutoplayBlockedError } from './desktop-bridge-speech.ts'
import type { NS } from './locales.ts'
import {
  isBrowserColdStartAutoplayBlocked,
  playReminderPcm,
  playReminderPcmStream,
} from './todo-reminder-client.ts'

const PLAYBACK_START_TIMEOUT_MS = 10_000
const MAX_PLAYBACK_DURATION_MS = 120_000
const STREAM_CHUNK_STALL_MS = 15_000

async function waitForSpeech<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let detach = () => {}
  const interrupted = new Promise<never>((_resolve, reject) => {
    const abort = () => {
      const reason: unknown = signal.reason
      reject(reason instanceof Error ? reason : new Error('Pet speech cancelled', { cause: reason }))
    }
    if (signal.aborted) abort()
    else {
      signal.addEventListener('abort', abort, { once: true })
      detach = () => { signal.removeEventListener('abort', abort) }
    }
  })
  try { return await Promise.race([work, interrupted]) }
  finally { detach() }
}

export interface PetSpeechControllerOptions {
  readonly remote: PetBridgeRemote
  readonly desktop: PetDesktopApi | undefined
  readonly t: TranslateNS<typeof NS>
  readonly canPlayPetSpeech: () => boolean
  readonly watchActivity: (listener: () => void) => () => void
  readonly supportsCollection: boolean
  readonly ignoreOptional: (scope: string) => (error: unknown) => void
}

export interface PetSpeechController {
  readonly playReminderWithPreempt: (
    pcm: string,
    signal: AbortSignal,
    started?: () => void,
    level?: (value: number) => void,
  ) => Promise<void>
  readonly petSpeech: NonNullable<PetBridgeOptions['speech']>
  readonly previewStartupGreeting: (text: string, signal: AbortSignal, petId: string) => Promise<void>
}

export function createPetSpeechController({
  remote,
  desktop,
  t,
  canPlayPetSpeech,
  watchActivity,
  supportsCollection,
  ignoreOptional,
}: PetSpeechControllerOptions): PetSpeechController {
  let startupSynthesisAttempted = false
  let startupAttemptInFlight = false
  let activeNormalSpeechController: AbortController | undefined
  let playbackQueue = Promise.resolve()

  const withPlaybackSlot = async (
    signal: AbortSignal,
    play: (playbackSignal: AbortSignal, markStarted: () => void) => Promise<void>,
    started?: () => void,
  ): Promise<void> => {
    const previous = playbackQueue
    let release: () => void = () => {}
    const slot = new Promise<void>((resolve) => { release = resolve })
    playbackQueue = previous.then(() => slot)
    const deadline = new AbortController()
    const startTimer = setTimeout(() => { deadline.abort(new Error('Pet audio playback did not start in time')) }, PLAYBACK_START_TIMEOUT_MS)
    let playbackTimer: ReturnType<typeof setTimeout> | undefined
    const combined = AbortSignal.any([signal, deadline.signal])
    try {
      await waitForSpeech(previous, combined)
      combined.throwIfAborted()
      await play(combined, () => {
        clearTimeout(startTimer)
        if (playbackTimer === undefined) {
          playbackTimer = setTimeout(() => {
            deadline.abort(new Error('Pet audio playback timed out'))
          }, MAX_PLAYBACK_DURATION_MS)
        }
        started?.()
      })
    } finally {
      clearTimeout(startTimer)
      if (playbackTimer !== undefined) clearTimeout(playbackTimer)
      release()
    }
  }

  const playPcm = (pcm: string, signal: AbortSignal, started?: () => void, level?: (value: number) => void): Promise<void> =>
    withPlaybackSlot(signal, (playbackSignal, markStarted) =>
      playReminderPcm(pcm, playbackSignal, markStarted, level), started)

  const playReminderWithPreempt = (
    pcm: string,
    signal: AbortSignal,
    started?: () => void,
    level?: (value: number) => void,
  ): Promise<void> => {
    if (activeNormalSpeechController !== undefined) {
      activeNormalSpeechController.abort(new Error('Preempted by todo reminder'))
      activeNormalSpeechController = undefined
    }
    return playPcm(pcm, signal, started, level)
  }

  const playPcmStream = (
    chunks: AsyncIterable<string>,
    signal: AbortSignal,
    started?: () => void,
    level?: (value: number) => void,
  ): Promise<void> =>
    withPlaybackSlot(signal, (playbackSignal, markStarted) =>
      playReminderPcmStream(chunks, playbackSignal, markStarted, level), started)

  const petSpeech: NonNullable<PetBridgeOptions['speech']> = async (text, signal, onPlaybackStart, onPlaybackLevel, source, onStage) => {
    if (!canPlayPetSpeech()) { onStage?.('skipped'); return }
    const controller = new AbortController()
    const combined = AbortSignal.any([signal, controller.signal])
    const check = () => { if (!canPlayPetSpeech()) controller.abort() }
    const unwatch = watchActivity(check)
    let stage: 'synthesis' | 'playback' = 'synthesis'
    const isStartup = source === 'startup-greeting'
    if (isStartup && (startupSynthesisAttempted || startupAttemptInFlight)) {
      unwatch()
      onStage?.('skipped')
      return
    }
    if (isStartup) startupAttemptInFlight = true
    if (source !== 'preview') activeNormalSpeechController = controller
    const markStartupConsumed = (): void => {
      if (isStartup) startupSynthesisAttempted = true
    }
    try {
      combined.throwIfAborted()
      if (isStartup && isBrowserColdStartAutoplayBlocked()) {
        throw new Error('Audio context did not start')
      }
      const streamSynth = remote.synthesizeSpeechStream
      const unarySynth = remote.synthesizeSpeech
      if (streamSynth === undefined && unarySynth === undefined) throw new Error(t('whisperBroadcastFailed'))
      if (streamSynth !== undefined) {
        try {
          const firstChunkDeadline = new AbortController()
          const timer = setTimeout(() => { firstChunkDeadline.abort(new Error('Pet speech synthesis timed out')) }, 25_000)
          const firstChunkSignal = AbortSignal.any([combined, firstChunkDeadline.signal])
          const iterator = streamSynth(text, combined)[Symbol.asyncIterator]()
          let firstStep: IteratorResult<string>
          try { firstStep = await waitForSpeech(iterator.next(), firstChunkSignal) }
          catch (error) {
            void iterator.return?.().catch(ignoreOptional('speech iterator return skipped'))
            throw error
          } finally { clearTimeout(timer) }
          combined.throwIfAborted()
          if (firstStep.done) {
            void iterator.return?.().catch(ignoreOptional('speech iterator return skipped'))
            throw new Error('Pet speech stream yielded zero audio chunks')
          }
          stage = 'playback'
          onStage?.('audioReady')
          const remainingChunks: AsyncIterable<string> = {
            async *[Symbol.asyncIterator]() {
              try {
                let step: IteratorResult<string> = firstStep
                while (!step.done) {
                  yield step.value
                  const chunkDeadline = new AbortController()
                  const chunkTimer = setTimeout(() => {
                    chunkDeadline.abort(new Error('Pet speech stream stalled'))
                  }, STREAM_CHUNK_STALL_MS)
                  const chunkSignal = AbortSignal.any([combined, chunkDeadline.signal])
                  try {
                    step = await waitForSpeech(iterator.next(), chunkSignal)
                  } finally {
                    clearTimeout(chunkTimer)
                  }
                }
              } finally {
                void iterator.return?.().catch(ignoreOptional('speech iterator return skipped'))
              }
            },
          }
          await playPcmStream(remainingChunks, combined, () => {
            markStartupConsumed()
            onStage?.('playback')
            onPlaybackStart?.()
          }, onPlaybackLevel)
          markStartupConsumed()
          return
        } catch (streamError) {
          if (combined.aborted || stage === 'playback' || unarySynth === undefined) throw streamError
          console.warn('[avenlo-pet] streaming TTS failed before playback; falling back to unary synthesis:', streamError)
        }
      }
      if (unarySynth === undefined) throw new Error(t('whisperBroadcastFailed'))
      const deadline = new AbortController()
      const timer = setTimeout(() => { deadline.abort(new Error('Pet speech synthesis timed out')) }, 25_000)
      const synthesisSignal = AbortSignal.any([combined, deadline.signal])
      let pcm: string
      try { pcm = await waitForSpeech(unarySynth(text, synthesisSignal), synthesisSignal) }
      finally { clearTimeout(timer) }
      combined.throwIfAborted()
      stage = 'playback'
      onStage?.('audioReady')
      await playPcm(pcm, combined, () => {
        markStartupConsumed()
        onStage?.('playback')
        onPlaybackStart?.()
      }, onPlaybackLevel)
      markStartupConsumed()
    } catch (error) {
      if (combined.aborted) {
        if (signal.aborted || !controller.signal.aborted) markStartupConsumed()
        onStage?.('cancelled')
        throw error
      }
      if (isStartup) {
        markStartupConsumed()
        if (isAutoplayBlockedError(error)) {
          onStage?.('skipped')
        } else {
          onStage?.(stage === 'synthesis' ? 'synthesisFailed' : 'playbackFailed')
          console.error(`[avenlo-pet] startup speech ${stage} failed`)
          console.warn(`[avenlo-pet] startup failure kind: ${error instanceof Error ? error.name : typeof error}`)
        }
      }
      throw error
    } finally {
      if (activeNormalSpeechController === controller) activeNormalSpeechController = undefined
      if (isStartup) startupAttemptInFlight = false
      unwatch()
    }
  }

  const previewStartupGreeting = async (text: string, signal: AbortSignal, petId: string): Promise<void> => {
    if (!canPlayPetSpeech()) throw new Error(t('startupPreviewBlocked'))
    const controller = new AbortController()
    const off = desktop?.subscribe((event) => {
      const eventPetId = event.petId ?? (supportsCollection ? undefined : LEGACY_PET_ID)
      if (eventPetId !== petId) return
      if (event.type === 'stop-request' || event.type === 'hide-request' || event.type === 'closed'
        || event.type === 'action-request' || event.type === 'prepared'
        || (event.type === 'sleep-state' && event.sleeping)
        || (event.type === 'visibility-state' && !event.visible)) controller.abort()
    })
    const previewSignal = AbortSignal.any([signal, controller.signal])
    const playback = { started: false }
    try {
      await petSpeech(text, previewSignal, () => { playback.started = true }, undefined, 'preview')
      previewSignal.throwIfAborted()
    } catch {
      signal.throwIfAborted()
      if (!canPlayPetSpeech()) throw new Error(t('startupPreviewBlocked'))
      if (controller.signal.aborted) throw new Error(t('startupPreviewCancelled'))
      throw new Error(t('startupPreviewFailed'))
    } finally { off?.() }
    if (!playback.started) throw new Error(t('startupPreviewBlocked'))
  }

  return { playReminderWithPreempt, petSpeech, previewStartupGreeting }
}
