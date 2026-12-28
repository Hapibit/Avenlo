/**
 * Tactile gesture, feeding treat, feeding receipt, action-request, and spark-chat
 * handler extracted from `desktop-bridge.ts`.
 */
import type { PetDesktopApi, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { zh } from './locales.ts'
import { randomUUID } from './uuid.ts'
import {
  sanitizeNoticeText,
  type BridgeInteractionScope,
  type BridgeProjection,
  type PetBridgeRemote,
  type PetCopyTranslate,
} from './desktop-bridge-types.ts'

/** Allowed tactile gesture identifiers accepted over the desktop pet bridge. */
export const ALLOWED_BRIDGE_GESTURES: ReadonlySet<string> = new Set([
  'petting',
  'poke',
  'tickle',
  'soothe',
  'tail-slap',
  'sulking',
])

/** Host dependencies supplied to the desktop pet tactile interaction controller. */
export interface PetBridgeTactileHost {
  readonly desktop: PetDesktopApi
  readonly remote: PetBridgeRemote
  readonly t?: PetCopyTranslate | undefined
  readonly actionFailedText: string
  readonly lifetimeSignal: AbortSignal
  readonly cancelled: () => boolean
  readonly getView: () => PetView | undefined
  readonly getProjection: () => BridgeProjection | undefined
  readonly isVisible: () => boolean | undefined
  readonly isPanicHidden: () => boolean
  readonly isSilent?: (() => boolean) | undefined
  readonly hasActiveCall: () => boolean
  readonly hasActiveEphemeralVoice: () => boolean
  readonly selectedInteractionScope: () => BridgeInteractionScope
  readonly projectInteraction: (
    scope: BridgeInteractionScope,
    generation: number,
    submit: (session: SessionId, signal: AbortSignal) => Promise<boolean>,
  ) => Promise<void>
  readonly projectOptionalSessionInteraction: (
    scope: BridgeInteractionScope,
    generation: number,
    submit: (session: SessionId | null, signal: AbortSignal) => Promise<boolean>,
  ) => Promise<void>
  readonly sendEphemeralText: (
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
  ) => Promise<boolean>
  readonly speakLocalText?: (generation: number, text: string) => void
  readonly getPetName?: () => string
  readonly onError: (error: unknown) => void
}

/** Controller coordinating tactile gestures, feeding interactions, and spark-chat triggers. */
export interface PetBridgeTactileController {
  readonly playRequestedAction: (
    actionName: string,
    generation: number,
    options?: { readonly skipFeedingReceipt?: boolean },
  ) => Promise<void>
  readonly finishFeeding: (playbackId: string) => Promise<void>
  readonly onPlaybackEndedReceipt: (playbackId: string) => Promise<void>
  readonly handleGesture: (event: Extract<PetDesktopEvent, { type: 'gesture' }>) => Promise<void>
  readonly handleFeeding: (event: Extract<PetDesktopEvent, { type: 'feeding' }>) => Promise<void>
  readonly handleSparkChat: (generation: number) => Promise<void>
  readonly reset: () => void
}

/**
 * Create a tactile interaction controller for one desktop pet bridge lifetime.
 * @param host - Bridge callbacks, remote APIs, and interaction state readers.
 * @returns Gesture, feeding, spark-chat, and reset handlers.
 */
export function createPetBridgeTactileController(host: PetBridgeTactileHost): PetBridgeTactileController {
  const {
    desktop, remote, t, actionFailedText, lifetimeSignal, cancelled, getView, getProjection,
    isVisible, isPanicHidden, isSilent, hasActiveCall, hasActiveEphemeralVoice,
    selectedInteractionScope, projectInteraction, projectOptionalSessionInteraction, sendEphemeralText,
    speakLocalText, getPetName, onError,
  } = host
  const petName = (): string => getPetName?.().trim() || '大肥鱼'

  const TACTILE_TRAIL_TTL_MS = 180_000
  const TACTILE_TRAIL_MAX = 8
  const GESTURE_LABELS: Readonly<Record<string, string>> = {
    petting: t?.('gesturePetting') ?? zh.gesturePetting,
    poke: t?.('gesturePoke') ?? zh.gesturePoke,
    tickle: t?.('gestureTickle') ?? zh.gestureTickle,
    soothe: t?.('gestureSoothe') ?? zh.gestureSoothe,
    'tail-slap': t?.('gestureTailSlap') ?? zh.gestureTailSlap,
    sulking: t?.('gestureSulking') ?? zh.gestureSulking,
  }
  const TREAT_LABELS: Readonly<Record<string, string>> = {
    meal: t?.('treatMeal') ?? zh.treatMeal,
    drink: t?.('treatDrink') ?? zh.treatDrink,
    token: t?.('treatToken') ?? zh.treatToken,
  }
  const gestureLabel = (kind: string): string => GESTURE_LABELS[kind] ?? '轻触互动'
  const treatLabel = (treat: string): string => TREAT_LABELS[treat] ?? '小零食'

  const tactileTrail: { at: number; label: string }[] = []
  const pruneTactileTrail = (now: number): void => {
    while (tactileTrail.length > 0 && now - (tactileTrail[0]?.at ?? 0) > TACTILE_TRAIL_TTL_MS) {
      tactileTrail.shift()
    }
  }
  const recordTactileEvent = (label: string, now = Date.now()): void => {
    pruneTactileTrail(now)
    tactileTrail.push({ at: now, label })
    while (tactileTrail.length > TACTILE_TRAIL_MAX) tactileTrail.shift()
  }
  const formatTactileTrail = (now = Date.now()): string | undefined => {
    pruneTactileTrail(now)
    if (tactileTrail.length === 0) return undefined
    return tactileTrail.map(entry => entry.label).join(' → ')
  }

  let lastTactileAiAt = Number.NEGATIVE_INFINITY
  let tactileSequence = 0
  let activeTactileController: AbortController | undefined
  let feeding: { scope: BridgeInteractionScope; generation: number; playbackId: string } | undefined
  let pendingFeedingRequests = 0
  let endedBeforeFeedingRequest: string | undefined

  const reset = (): void => {
    activeTactileController?.abort()
    activeTactileController = undefined
    tactileSequence += 1
    feeding = undefined
    endedBeforeFeedingRequest = undefined
    tactileTrail.length = 0
  }

  const finishFeeding = (playbackId: string): Promise<void> => {
    const selected = feeding
    const submit = remote.recordFeeding
    if (selected?.playbackId !== playbackId || submit === undefined) return Promise.resolve()
    feeding = undefined
    return projectInteraction(selected.scope, selected.generation, async (session, signal) => {
      const accepted = await submit(session, selected.generation, playbackId, signal)
      if (accepted) {
        recordTactileEvent('投喂热乎饭')
        if (
          !cancelled()
          && !isPanicHidden()
          && isSilent?.() !== true
          && isVisible() === true
          && !hasActiveCall()
          && !hasActiveEphemeralVoice()
          && getView()?.renderer.generation === selected.generation
        ) {
          const fedText = sanitizeNoticeText(t?.('fedWarmBubble') ?? zh.fedWarmBubble)
          if (fedText) {
            void desktop.notice({ generation: selected.generation, text: fedText, actionHint: 'celebrate' }).catch(onError)
            speakLocalText?.(selected.generation, fedText)
          }
        }
      }
      return accepted
    })
  }

  const onPlaybackEndedReceipt = async (playbackId: string): Promise<void> => {
    if (feeding?.playbackId === playbackId) await finishFeeding(playbackId)
    else if (pendingFeedingRequests > 0) endedBeforeFeedingRequest = playbackId
  }

  const playRequestedAction = async (
    actionName: string,
    generation: number,
    options?: { readonly skipFeedingReceipt?: boolean },
  ): Promise<void> => {
    const frame = getView()
    const item = getProjection()
    if (frame !== undefined && frame.appearance !== null && frame.renderer.ready) {
      const scope = selectedInteractionScope()
      const isFeeding = options?.skipFeedingReceipt !== true
        && scope.session !== undefined
        && item?.feedingActions?.has(actionName) === true
        && remote.recordFeeding !== undefined
      if (isFeeding) pendingFeedingRequests++
      try {
        const playback = await remote.play(actionName, frame.appearance.revision, lifetimeSignal)
        if (isFeeding && !scope.controller.signal.aborted && playback.rendererGeneration === generation) {
          feeding = { scope, generation, playbackId: playback.playbackId }
          if (endedBeforeFeedingRequest === playback.playbackId) await finishFeeding(playback.playbackId)
        }
      } catch {
        if (!cancelled()) await desktop.notice({ generation, text: sanitizeNoticeText(actionFailedText) || '...' }).catch(onError)
      } finally {
        if (isFeeding && --pendingFeedingRequests === 0) endedBeforeFeedingRequest = undefined
      }
    }
  }

  const sparkTactileAi = (
    generation: number,
    prompt: string,
    displayUserText: string,
    onFallback?: () => void,
    bypassCooldown = false,
  ): boolean => {
    if (
      cancelled()
      || isPanicHidden()
      || isVisible() !== true
      || isSilent?.() === true
      || hasActiveCall()
      || hasActiveEphemeralVoice()
      || remote.sendEphemeralChat === undefined
    ) {
      return false
    }
    const now = Date.now()
    if (!bypassCooldown && now - lastTactileAiAt < 12_000) return false
    lastTactileAiAt = now
    const seq = ++tactileSequence
    activeTactileController?.abort()
    const controller = new AbortController()
    activeTactileController = controller
    const runFallback = (): void => {
      if (
        onFallback !== undefined
        && seq === tactileSequence
        && !cancelled()
        && !isPanicHidden()
        && isSilent?.() !== true
        && isVisible() === true
        && !hasActiveCall()
        && !hasActiveEphemeralVoice()
        && getView()?.renderer.generation === generation
      ) {
        onFallback()
      }
    }
    void sendEphemeralText(generation, prompt, randomUUID(), undefined, controller.signal, {
      synthetic: true,
      displayUserText,
      skipPendingNotice: true,
      silentOnError: true,
    }).then(
      (replied) => {
        if (activeTactileController === controller) activeTactileController = undefined
        if (!replied) runFallback()
      },
      () => {
        if (activeTactileController === controller) activeTactileController = undefined
        runFallback()
      },
    )
    return true
  }

  const handleGesture = async (event: Extract<PetDesktopEvent, { type: 'gesture' }>): Promise<void> => {
    const submitGesture = remote.recordGesture
    if (submitGesture === undefined || !ALLOWED_BRIDGE_GESTURES.has(event.kind)) return
    const scope = selectedInteractionScope()
    const gestureKind = event.kind
    if (gestureKind === 'tail-slap') {
      tactileSequence += 1
      activeTactileController?.abort()
      activeTactileController = undefined
    }
    const gestureSeqAtStart = tactileSequence
    await projectOptionalSessionInteraction(scope, event.generation, async (session, signal) => {
      const accepted = await submitGesture(session, event.generation, event.gestureId, gestureKind, signal)
      if (!accepted) return accepted
      if (gestureKind !== 'tail-slap' && gestureSeqAtStart !== tactileSequence) return accepted
      const now = Date.now()
      const priorTrail = formatTactileTrail(now)
      recordTactileEvent(gestureLabel(gestureKind), now)
      const trailNote = priorTrail === undefined ? '' : `（近三分钟互动轨迹：${priorTrail}）`
      if (gestureKind === 'petting' || gestureKind === 'tickle' || gestureKind === 'soothe' || gestureKind === 'tail-slap') {
        const promptByGesture = gestureKind === 'tickle'
          ? `[用户刚刚轻轻挠了你一下痒痒，请自然笑嘻嘻或撒娇接一句口语回应，1句不超过32字${trailNote}]`
          : gestureKind === 'soothe'
            ? `[用户刚刚温柔顺毛安抚你，请带着委屈消散后还有点小傲娇的口吻轻声接一句，1句不超过32字${trailNote}]`
            : gestureKind === 'tail-slap'
              ? `[用户把你戳得甩尾抗议了，请用气呼呼又带点喜剧傲娇的口吻接一句，1句不超过32字${trailNote}]`
              : `[用户刚刚温柔摸了摸你的头，请自然暖呼呼地回应一句，1句不超过32字${trailNote}]`
        sparkTactileAi(
          event.generation,
          promptByGesture,
          `（对${petName()}：${gestureLabel(gestureKind)}）`,
          undefined,
          gestureKind === 'tail-slap',
        )
      }
      return accepted
    })
  }

  const handleFeeding = async (event: Extract<PetDesktopEvent, { type: 'feeding' }>): Promise<void> => {
    const submitTreat = remote.recordFeedingTreat
    if (submitTreat === undefined) return
    const scope = selectedInteractionScope()
    await projectOptionalSessionInteraction(scope, event.generation, async (session, signal) => {
      const accepted = await submitTreat(session, event.treat, signal)
      if (!accepted) return accepted
      const now = Date.now()
      const priorTrail = formatTactileTrail(now)
      const label = treatLabel(event.treat)
      recordTactileEvent(`投喂${label}`, now)
      if (
        !cancelled()
        && !isPanicHidden()
        && isSilent?.() !== true
        && isVisible() === true
        && getView()?.renderer.generation === event.generation
      ) {
        const text = sanitizeNoticeText(
          event.treat === 'drink'
            ? (t?.('fedDrinkBubble') ?? zh.fedDrinkBubble)
            : event.treat === 'token'
              ? (t?.('fedTokenBubble') ?? zh.fedTokenBubble)
              : (t?.('fedWarmBubble') ?? zh.fedWarmBubble),
        )
        const actionHint = event.treat === 'drink' ? 'thirsty' : 'celebrate'
        const trailNote = priorTrail === undefined ? '' : `（近三分钟互动轨迹：${priorTrail}）`
        const feedPrompt = event.treat === 'drink'
          ? `[用户刚喂了你一块冰西瓜消火，请用满足又俏皮的口吻自然回应一句，不超过32字${trailNote}]`
          : event.treat === 'token'
            ? `[用户刚投喂了你一颗香脆的 Token 小零食，请眼睛亮晶晶地开心接一句，不超过32字${trailNote}]`
            : `[用户刚给你喂了一碗热乎饭，请满足暖心地回应一句，不超过32字${trailNote}]`
        const runLocalFallback = (): void => {
          if (!text) return
          void desktop.notice({ generation: event.generation, text, actionHint }).catch(onError)
          speakLocalText?.(event.generation, text)
        }
        const sparked = sparkTactileAi(
          event.generation,
          feedPrompt,
          `（投喂了${petName()}：${label}）`,
          runLocalFallback,
        )
        if (!sparked && !hasActiveCall() && !hasActiveEphemeralVoice()) runLocalFallback()
      }
      return accepted
    })
  }

  const handleSparkChat = async (generation: number): Promise<void> => {
    if (
      cancelled()
      || isPanicHidden()
      || isVisible() !== true
      || isSilent?.() === true
      || hasActiveCall()
      || hasActiveEphemeralVoice()
      || getView()?.renderer.generation !== generation
    ) {
      return
    }
    const priorTrail = formatTactileTrail()
    const trailNote = priorTrail === undefined ? '' : `（近三分钟互动轨迹：${priorTrail}）`
    if (remote.sendEphemeralChat !== undefined) {
      await sendEphemeralText(
        generation,
        `[用户轻轻戳了你一下，想听你主动随口聊一句贴近当下时段和心情的轻松话，1-2句自然口语${trailNote}]`,
        randomUUID(),
        undefined,
        undefined,
        { pendingText: '我想想跟你说什么好…', synthetic: true, displayUserText: `（轻轻戳了戳${petName()}，想聊一句）` },
      )
      return
    }
    const hour = new Date().getHours()
    const line = hour < 11
      ? '早安呀～今天想先从哪件小事开始？'
      : hour < 14
        ? '忙了一上午记得吃口热饭、喘口气呀～'
        : hour < 18
          ? '下午有点犯困的话，跟我聊两句提提神吧！'
          : hour < 22
            ? '晚上好呀，今天过得顺心吗？想聊啥我都听着呢～'
            : '夜深啦，收个尾别太晚睡哦～'
    await desktop.notice({
      generation,
      text: line,
      priority: 'interactive',
      actionHint: 'greet',
      actions: [
        { id: 'voice-reply', label: t?.('bubbleVoiceReply') ?? zh.bubbleVoiceReply, primary: true },
        { id: 'quick-chat', label: t?.('bubbleQuickChat') ?? zh.bubbleQuickChat },
      ],
    }).catch(onError)
  }

  return {
    playRequestedAction,
    finishFeeding,
    onPlaybackEndedReceipt,
    handleGesture,
    handleFeeding,
    handleSparkChat,
    reset,
  }
}
