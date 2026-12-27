/** Bubble-action event dispatch controller extracted from `desktop-bridge.ts`. */
import type { PetDesktopApi, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { randomUUID } from './uuid.ts'
import type { PetBridgeRequestController } from './desktop-bridge-requests.ts'
import { prefillComposerFromExplainDraft, type PetBridgeSpeechController } from './desktop-bridge-speech.ts'
import type { PetBridgeTactileController } from './desktop-bridge-tactile.ts'
import type { PetBridgeTodoActionsController } from './desktop-bridge-todo-actions.ts'
import type { PetBridgeVoiceController } from './desktop-bridge-voice.ts'
import {
  formatPetLocaleCopy,
  reportOptionalBridgeFailure,
  sanitizeNoticeText,
  type BridgeInteractionScope,
  type BridgeProjection,
  type PetBridgeOptions,
  type PetBridgeRemote,
  type PetCopyTranslate,
} from './desktop-bridge-types.ts'

/** Host dependencies supplied to the desktop pet bubble-action dispatch controller. */
export interface PetBridgeBubbleActionsHost {
  readonly petId?: string | undefined
  readonly fallbackPetId: string
  readonly desktop: Pick<PetDesktopApi, 'notice'>
  readonly remote: Pick<
    PetBridgeRemote,
    | 'recordNoticeFeedback'
    | 'recordFeeding'
    | 'recordFeedingTreat'
    | 'openOrganizedEntry'
    | 'listOrganizeCategories'
    | 'refileOrganizedEntry'
    | 'undoOrganizedEntry'
  >
  readonly t?: PetCopyTranslate | undefined
  readonly lifetimeSignal: AbortSignal
  readonly focusSessionOnQuickChat: boolean
  readonly cancelled: () => boolean
  readonly currentSession?: (() => SessionId | undefined) | undefined
  readonly openSession?: ((sessionId: SessionId) => void) | undefined
  readonly prefillComposer?: PetBridgeOptions['prefillComposer']
  readonly selectedInteractionScope: () => BridgeInteractionScope
  readonly todoActionsCtrl: Pick<PetBridgeTodoActionsController, 'handleCompleteTodoAction'>
  readonly speechCtrl: Pick<PetBridgeSpeechController, 'stopSpeech' | 'replayLastSpeech' | 'consumeExplainDraft'>
  readonly tactileCtrl: Pick<PetBridgeTactileController, 'handleSparkChat' | 'playRequestedAction' | 'handleFeeding'>
  readonly voiceCtrl: Pick<
    PetBridgeVoiceController,
    'toggleVoiceReplyFromPrompt' | 'togglePushToTalk' | 'cancelEphemeralVoiceTurn'
  >
  readonly requestCtrl: Pick<PetBridgeRequestController, 'handleOrganizeFiles' | 'buildOrganizedSummaryNotice'>
  readonly handleCallEvent: (event: Extract<PetDesktopEvent, { type: 'call-request' }>) => Promise<void>
  readonly enterManualBubbleSleep: (item: BridgeProjection | undefined) => Promise<void>
  readonly onError: (error: unknown) => void
}

/** Controller dispatching interactive `bubble-action` events from the pet renderer. */
export interface PetBridgeBubbleActionsController {
  readonly handleBubbleAction: (
    event: Extract<PetDesktopEvent, { type: 'bubble-action' }>,
    item: BridgeProjection | undefined,
  ) => Promise<void>
}

type BubbleActionEvent = Extract<PetDesktopEvent, { type: 'bubble-action' }>

/**
 * Create a bubble-action dispatch controller bound to one desktop pet bridge lifetime.
 * @param host Bridge collaborators, transport hooks, and lifecycle guards.
 * @returns Controller handling `bubble-action` events from the native pet window.
 */
export function createPetBridgeBubbleActionsController(
  host: PetBridgeBubbleActionsHost,
): PetBridgeBubbleActionsController {
  const {
    petId, fallbackPetId, desktop, remote, t, lifetimeSignal, focusSessionOnQuickChat,
    cancelled, currentSession, openSession, prefillComposer, selectedInteractionScope,
    todoActionsCtrl, speechCtrl, tactileCtrl, voiceCtrl, requestCtrl,
    handleCallEvent, enterManualBubbleSleep, onError,
  } = host

  const sendOrganizeNotice = (
    generation: number,
    payload: Omit<Parameters<PetDesktopApi['notice']>[0], 'generation' | 'noticeId'>,
  ): Promise<void> => desktop.notice({
    generation,
    noticeId: `organize-reply-${randomUUID()}`,
    ...payload,
  }).catch(onError)

  const handleSessionNavigationAction = (event: BubbleActionEvent): void => {
    const targetSession = (event.sessionId !== undefined && event.sessionId.trim().length > 0
      ? (event.sessionId.trim() as SessionId)
      : undefined) ?? currentSession?.()
    const shouldFocusMain = event.actionId === 'open-session'
      || event.actionId === 'promote-session'
      || (focusSessionOnQuickChat && (event.actionId === 'quick-chat' || event.actionId === 'ask-file'))
    if (targetSession !== undefined && shouldFocusMain) {
      try {
        openSession?.(targetSession)
      } catch (error) {
        reportOptionalBridgeFailure('openSession navigation degraded on notice action', error)
      }
    }
    if (event.actionId === 'promote-session') return
    const prefillText = speechCtrl.consumeExplainDraft(event.noticeId, event.draft)
    if (prefillText === undefined || !shouldFocusMain) return
    if (prefillComposer !== undefined) {
      void Promise.resolve(prefillComposer(targetSession, prefillText))
        .then((handled) => {
          if (handled === true) {
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('avenlo-pet:prefill-composer', {
                detail: { sessionId: targetSession, text: prefillText },
              }))
            }
            return
          }
          prefillComposerFromExplainDraft(targetSession, prefillText)
        })
        .catch((error: unknown) => {
          reportOptionalBridgeFailure('prefillComposer degraded to explain draft', error, lifetimeSignal)
          prefillComposerFromExplainDraft(targetSession, prefillText)
        })
    } else {
      prefillComposerFromExplainDraft(targetSession, prefillText)
    }
  }

  const handleFeedOrDrinkAction = async (
    event: BubbleActionEvent,
    item: BridgeProjection | undefined,
  ): Promise<void> => {
    const treat = event.actionId === 'drink' ? 'drink' : 'meal'
    const candidateActions = event.actionId === 'drink' ? item?.drinkActions : item?.feedingActions
    const feedName = candidateActions !== undefined ? [...candidateActions][0] : undefined
    const handledByClipReceipt = treat === 'meal'
      && feedName !== undefined
      && item?.feedingActions?.has(feedName) === true
      && selectedInteractionScope().session !== undefined
      && remote.recordFeeding !== undefined
    if (feedName !== undefined) {
      await tactileCtrl.playRequestedAction(feedName, event.generation, { skipFeedingReceipt: !handledByClipReceipt })
    }
    if (!handledByClipReceipt && remote.recordFeedingTreat !== undefined) {
      await tactileCtrl.handleFeeding({ type: 'feeding', generation: event.generation, treat })
    }
  }

  const handleOpenOrganizedAction = async (event: BubbleActionEvent): Promise<void> => {
    const entryId = event.draft?.trim() ?? ''
    if (entryId.length === 0 || remote.openOrganizedEntry === undefined) {
      await sendOrganizeNotice(event.generation, { text: '无法定位该归档文件，请稍后再试~' })
      return
    }
    try {
      const outcome = await remote.openOrganizedEntry({ entryId }, lifetimeSignal)
      if (!outcome.ok && !cancelled()) {
        const cleanErr = sanitizeNoticeText((outcome.error ?? '').replace(/^pet:\s*/u, ''))
        await sendOrganizeNotice(event.generation, { text: cleanErr || '找不到该文件的位置，可能已被移动~' })
      }
    } catch (err) {
      if (!cancelled()) {
        await sendOrganizeNotice(event.generation, { text: '打开文件位置失败，请稍后重试~' })
        onError(err)
      }
    }
  }

  const handleRefileOrganizedAction = async (event: BubbleActionEvent): Promise<void> => {
    const rawDraft = event.draft?.trim() ?? ''
    const pipeIndex = rawDraft.indexOf('|')
    if (pipeIndex === -1) {
      if (rawDraft.length === 0) {
        await sendOrganizeNotice(event.generation, { text: '缺少归档记录标识，请重新整理后再改放~' })
        return
      }
      let categories: readonly string[] = ['工作项目', '文档', '临时文件']
      if (remote.listOrganizeCategories !== undefined) {
        try {
          const listed = await remote.listOrganizeCategories(lifetimeSignal)
          if (listed.length > 0) categories = listed
        } catch (error) {
          reportOptionalBridgeFailure('listOrganizeCategories degraded to defaults', error, lifetimeSignal)
        }
      }
      if (cancelled()) return
      const quickChoices = categories.slice(0, 3)
      await sendOrganizeNotice(event.generation, {
        text: '想把这份文件改放到哪个分类呀？',
        priority: 'interactive',
        capsule: { tone: 'dark', label: '改放位置' },
        actions: quickChoices.map((category, index) => ({
          id: 'refile-organized',
          label: category,
          ...(index === 0 ? { primary: true } : {}),
          draft: `${rawDraft}|${category}`,
        })),
      })
      return
    }
    const entryId = rawDraft.slice(0, pipeIndex).trim()
    const category = rawDraft.slice(pipeIndex + 1).trim()
    if (entryId.length === 0 || category.length === 0 || remote.refileOrganizedEntry === undefined) {
      await sendOrganizeNotice(event.generation, { text: '改放位置失败，请检查目标分类后重试~' })
      return
    }
    try {
      const outcome = await remote.refileOrganizedEntry({
        ...(petId === undefined ? {} : { petId }),
        entryId,
        category,
      }, lifetimeSignal)
      if (cancelled()) return
      if (!outcome.ok) {
        const cleanErr = sanitizeNoticeText((outcome.error ?? '').replace(/^pet:\s*/u, ''))
        await sendOrganizeNotice(event.generation, { text: cleanErr || '改放位置失败，请稍后重试~' })
        return
      }
      const updatedEntry = outcome.entry
      const nextCategory = (updatedEntry?.category ?? category).trim() || category
      const summary = updatedEntry !== undefined
        ? formatPetLocaleCopy(t, 'organizeRefiledWithFile', { category: nextCategory, fileName: updatedEntry.fileName })
        : formatPetLocaleCopy(t, 'organizeRefiledPlain', { category: nextCategory })
      const payload = requestCtrl.buildOrganizedSummaryNotice(
        updatedEntry ?? {
          entryId,
          petId: petId ?? fallbackPetId,
          sourcePath: '',
          targetPath: '',
          fileName: '',
          category: nextCategory,
          reason: '',
          status: 'refiled',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        nextCategory,
        summary,
      )
      await sendOrganizeNotice(event.generation, payload)
    } catch (err) {
      if (!cancelled()) {
        await sendOrganizeNotice(event.generation, { text: '改放位置失败，请稍后重试~' })
        onError(err)
      }
    }
  }

  const handleUndoOrganizedAction = async (event: BubbleActionEvent): Promise<void> => {
    const entryId = event.draft?.trim() ?? ''
    if (entryId.length === 0 || remote.undoOrganizedEntry === undefined) {
      await sendOrganizeNotice(event.generation, { text: '撤销通道暂不可用，请稍后重试~' })
      return
    }
    try {
      const outcome = await remote.undoOrganizedEntry({ entryId }, lifetimeSignal)
      if (cancelled()) return
      if (!outcome.ok) {
        const cleanErr = sanitizeNoticeText((outcome.error ?? '').replace(/^pet:\s*/u, ''))
        await sendOrganizeNotice(event.generation, { text: cleanErr || '撤销归档失败，请稍后重试~' })
        return
      }
      const restoredText = outcome.entry?.fileName
        ? formatPetLocaleCopy(t, 'organizeRestoredWithFile', { fileName: outcome.entry.fileName })
        : formatPetLocaleCopy(t, 'organizeRestoredPlain')
      await sendOrganizeNotice(event.generation, {
        text: sanitizeNoticeText(restoredText) || formatPetLocaleCopy(t, 'organizeRestoredPlain'),
        capsule: { tone: 'dark', label: '已撤销' },
      })
    } catch (err) {
      if (!cancelled()) {
        await sendOrganizeNotice(event.generation, { text: '撤销归档失败，请稍后重试~' })
        onError(err)
      }
    }
  }

  const handleBubbleAction = async (
    event: BubbleActionEvent,
    item: BridgeProjection | undefined,
  ): Promise<void> => {
    if (event.actionId.startsWith('complete-todo:')) {
      await todoActionsCtrl.handleCompleteTodoAction(event.actionId, event.generation)
      return
    }
    if (event.actionId === 'dismiss') {
      const noticeId = event.noticeId?.trim()
      if (noticeId !== undefined && noticeId.startsWith('proactive-') && remote.recordNoticeFeedback !== undefined) {
        try {
          await remote.recordNoticeFeedback({ outcome: 'dismissed', noticeId }, lifetimeSignal)
        } catch (error) {
          reportOptionalBridgeFailure('notice dismissed calibration feedback skipped', error, lifetimeSignal)
        }
      }
      return
    }
    if (event.actionId === 'stop-speech') {
      speechCtrl.stopSpeech('user stopped speech')
      return
    }
    if (event.actionId === 'replay-speech') {
      speechCtrl.replayLastSpeech(event.generation)
      return
    }
    if (event.actionId === 'spark-chat') {
      await tactileCtrl.handleSparkChat(event.generation)
      return
    }
    if (event.actionId === 'voice-reply') {
      await voiceCtrl.toggleVoiceReplyFromPrompt(
        event.generation,
        'voice-reply clicked',
        '正在听你说，再点一次发送…',
      )
      return
    }
    if (event.actionId === 'voice-reply-send') {
      await voiceCtrl.togglePushToTalk(event.generation, false, 'toggle')
      return
    }
    if (event.actionId === 'voice-reply-cancel') {
      voiceCtrl.cancelEphemeralVoiceTurn({ clearBubble: true, generation: event.generation })
      return
    }
    if (event.actionId === 'start-call') {
      await handleCallEvent({ type: 'call-request', generation: event.generation, requestId: randomUUID() })
      return
    }
    if (
      event.actionId === 'open-session'
      || event.actionId === 'observe-once'
      || event.actionId === 'quick-chat'
      || event.actionId === 'ask-file'
      || event.actionId === 'promote-session'
    ) {
      handleSessionNavigationAction(event)
      return
    }
    if (event.actionId === 'feed' || event.actionId === 'drink') {
      await handleFeedOrDrinkAction(event, item)
      return
    }
    if (event.actionId === 'organize-file') {
      const filePath = event.draft?.trim() ?? ''
      await requestCtrl.handleOrganizeFiles(event.generation, filePath.length > 0 ? [filePath] : [])
      return
    }
    if (event.actionId === 'open-organized') {
      await handleOpenOrganizedAction(event)
      return
    }
    if (event.actionId === 'refile-organized') {
      await handleRefileOrganizedAction(event)
      return
    }
    if (event.actionId === 'undo-organized') {
      await handleUndoOrganizedAction(event)
      return
    }
    if (event.actionId === 'sleep') {
      await enterManualBubbleSleep(item)
    }
  }

  return { handleBubbleAction }
}
