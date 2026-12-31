/**
 * Speech/status bubble DOM rendering, action chip bindings, and inline
 * `voice-reply` hold-to-talk chip capture extracted from `pet-document.ts`.
 */
import type { PetBubbleAction } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PetBubbleCapsule, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { PET_MEMES } from './memes.ts'
import type { PetBubbleTimerController } from './pet-bubble-controller.ts'
import {
  createPetBubbleHistoryStore,
  type PetBubbleHistoryEntry,
  type PetBubbleHistorySource,
} from './pet-bubble-history.ts'
import { el, pickDefined, runPetClientBestEffort, stopProp } from './pet-document-types.ts'
import type { PetTactileReactionHelper } from './pet-tactile-reactions.ts'

export interface PetBubbleInteractiveMeta {
  noticeId?: string
  sessionId?: string
  actions?: readonly PetBubbleAction[]
  priority?: 'normal' | 'interactive'
  imageName?: string
  capsule?: PetBubbleCapsule
  ephemeral?: boolean
}

export interface PetBubbleShowOptions {
  readonly source?: PetBubbleHistorySource
  readonly ephemeral?: boolean
}

const REFILE_CATEGORIES = [
  '工作项目', '文档', '财务票据', '照片图片',
  '截图录屏', '学习资料', '软件工具', '模板素材',
  '视频', '音频', '生活事务', '旅行出行',
  '往来沟通', '考勤记录', '临时文件', '待分类',
] as const

const RECALL_MAX_AGE_MS = 45_000

function resolveNoticeMemeUrl(imageName: string): string | undefined {
  const trimmed = imageName.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.includes('..') || /[\\/:%?#<>"|*]/u.test(trimmed)) {
    return undefined
  }
  return PET_MEMES.find(item => item.name === trimmed)?.url ?? `memes/${encodeURIComponent(trimmed)}.png`
}

interface PetBubbleSnapshot {
  readonly text: string
  readonly ttl: number
  readonly image?: string
  readonly detail?: string
  readonly interactiveMeta?: PetBubbleInteractiveMeta
  readonly savedAt: number
}

export interface PetBubbleViewHost {
  readonly document: Document
  readonly view: Window
  readonly status: HTMLElement
  readonly bubbleTimer: PetBubbleTimerController
  readonly tactileReactions: PetTactileReactionHelper
  readonly isDisposed: () => boolean
  readonly getGeneration: () => number
  readonly isControlsMounted: () => boolean
  readonly isCallSpeaking: () => boolean
  readonly isCallRequested: () => boolean
  readonly isPttFailureNoticeActive: () => boolean
  readonly setPttFailureNoticeActive: (next: boolean) => void
  readonly setChipPttCapturing: (next: boolean) => void
  readonly onResetBubbleMeta: () => void
  readonly layoutStatus: () => void
  readonly requestInputSync: () => void
  readonly onBubbleVisibilityChange?: () => void
  readonly onBubbleHoverSync?: (interactiveOrScrollable: boolean) => void
  readonly onBubblePresented?: (info: {
    readonly text: string
    readonly isRecallSwap: boolean
    readonly hasImage: boolean
    readonly hasDetail: boolean
  }) => void
  readonly onBubbleCleared?: () => void
  readonly onHistoryChanged?: () => void
  readonly onUserGesture?: () => void
  readonly openComposerFromBubble: (draft?: string) => void
  readonly report: (event: PetDesktopEvent) => void
}

export interface PetBubbleViewController {
  readonly setStatus: (
    text: string, ttl?: number, image?: string, detail?: string,
    interactiveMeta?: PetBubbleInteractiveMeta,
    sourceOrOptions?: PetBubbleHistorySource | PetBubbleShowOptions,
  ) => void
  readonly clearHistory: () => void
  readonly getRecentHistory: () => readonly PetBubbleHistoryEntry[]
  readonly getRecentHistoryCount: () => number
  readonly clearRecentHistory: () => void
  readonly recallHistoryEntry: (entry: PetBubbleHistoryEntry) => void
  readonly cancelPendingHold: () => void
  readonly finishActivePtt: (emitRelease: boolean) => void
}

export function createPetBubbleViewController(host: PetBubbleViewHost): PetBubbleViewController {
  const {
    document, view, status, bubbleTimer, tactileReactions,
    isDisposed, getGeneration, isControlsMounted, isCallSpeaking, isCallRequested,
    isPttFailureNoticeActive, setPttFailureNoticeActive, setChipPttCapturing,
    onResetBubbleMeta, layoutStatus, requestInputSync, onBubbleVisibilityChange, onBubbleHoverSync,
    onBubblePresented, onBubbleCleared, onHistoryChanged, onUserGesture, openComposerFromBubble, report,
  } = host

  let pendingChipHoldCancel: (() => void) | undefined
  let activeChipPttCleanup: ((emitRelease: boolean) => void) | undefined
  let currentBubble: PetBubbleSnapshot | undefined
  let recallBubble: PetBubbleSnapshot | undefined
  const recentHistory = createPetBubbleHistoryStore(20)

  const isImportantSnapshot = (snap: PetBubbleSnapshot): boolean => (
    snap.text !== '' && (snap.interactiveMeta?.priority === 'interactive' || (snap.interactiveMeta?.actions?.length ?? 0) > 0)
  )
  const cancelPendingHold = (): void => { pendingChipHoldCancel?.(); pendingChipHoldCancel = undefined }
  const finishActivePtt = (emitRelease: boolean): void => { activeChipPttCleanup?.(emitRelease); activeChipPttCleanup = undefined }
  const clearHistory = (): void => { currentBubble = undefined; recallBubble = undefined }

  const bindVoiceReplyChip = (
    chip: HTMLButtonElement,
    action: PetBubbleAction,
    emitBubbleAction: (actionId: string, sessionId?: string, draft?: string) => void,
    setStatusClear: () => void,
  ): void => {
    chip.title = '点按开始语音回复，再点发送；长按说话，松开即发送（全局语音快捷键可在设置中配置）'
    let holdTimer: ReturnType<typeof setTimeout> | undefined
    let pttStarted = false, suppressNextClick = false, windowReleaseBound = false, startedGeneration = 0
    let capturedPointerId: number | undefined, activePointerId: number | undefined
    let finishRef = (_emitRelease: boolean): void => {}

    const matchesActivePointer = (ev: Event): boolean => (
      activePointerId === undefined || ('pointerId' in ev && typeof ev.pointerId === 'number' && ev.pointerId === activePointerId)
    )
    const releasePointer = (): void => {
      if (capturedPointerId !== undefined && chip.isConnected
        && typeof chip.hasPointerCapture === 'function' && chip.hasPointerCapture(capturedPointerId)) {
        const id = capturedPointerId
        runPetClientBestEffort('bubble-release-pointer-capture', () => { chip.releasePointerCapture(id) })
      }
      capturedPointerId = undefined
    }
    const onWinRelease = (ev: Event): void => { if (matchesActivePointer(ev)) finishRef(true) }
    const onWinBlur = (): void => { finishRef(true) }
    const onDocVis = (): void => { if (document.hidden) finishRef(true) }
    const setWinListeners = (bind: boolean): void => {
      if (windowReleaseBound === bind) return
      windowReleaseBound = bind
      const op = bind ? 'addEventListener' : 'removeEventListener'
      view[op]('pointerup', onWinRelease, true)
      view[op]('pointercancel', onWinRelease, true)
      view[op]('blur', onWinBlur)
      document[op]('visibilitychange', onDocVis)
    }
    const clearHold = (): void => {
      if (holdTimer !== undefined) { clearTimeout(holdTimer); holdTimer = undefined }
      if (pendingChipHoldCancel === cancelLocalHold) pendingChipHoldCancel = undefined
    }
    const cleanupCapture = (): void => {
      setWinListeners(false); releasePointer(); activePointerId = undefined
      if (activeChipPttCleanup === finishChipPtt) activeChipPttCleanup = undefined
      setChipPttCapturing(false)
    }
    const cancelLocalHold = (): void => { clearHold(); if (!pttStarted) cleanupCapture() }
    const finishChipPtt = (emitRelease: boolean): void => {
      clearHold(); cleanupCapture()
      if (!pttStarted) return
      pttStarted = false; suppressNextClick = true
      chip.classList.remove('is-ptt-active'); chip.textContent = action.label
      const curGen = getGeneration()
      const releaseGeneration = curGen > 0 ? curGen : startedGeneration
      if (emitRelease && !isDisposed() && releaseGeneration > 0) {
        report({ type: 'ptt-voice', generation: releaseGeneration, active: false })
        if (!isPttFailureNoticeActive()) setStatusInternal('正在识别发送…', 5000, undefined, undefined, undefined, false, undefined, true)
      }
    }
    finishRef = finishChipPtt

    chip.addEventListener('pointerdown', (event) => {
      event.stopPropagation()
      if (event.button !== 0) return
      onUserGesture?.()
      const activeGeneration = getGeneration()
      tactileReactions.maybeBargeInSpeaking(isCallSpeaking(), isCallRequested(), activeGeneration, report)
      suppressNextClick = false; cancelLocalHold(); activeChipPttCleanup?.(false)
      activeChipPttCleanup = finishChipPtt; pendingChipHoldCancel = cancelLocalHold
      startedGeneration = activeGeneration
      const pointerId = 'pointerId' in event && typeof event.pointerId === 'number' ? event.pointerId : undefined
      activePointerId = pointerId; setWinListeners(true); setChipPttCapturing(true)
      if (pointerId !== undefined && typeof chip.setPointerCapture === 'function') {
        runPetClientBestEffort('bubble-set-pointer-capture', () => { chip.setPointerCapture(pointerId); capturedPointerId = pointerId })
      }
      holdTimer = setTimeout(() => {
        holdTimer = undefined
        if (pendingChipHoldCancel === cancelLocalHold) pendingChipHoldCancel = undefined
        if (isDisposed() || getGeneration() !== activeGeneration || activeGeneration <= 0) { finishChipPtt(false); return }
        pttStarted = true; setPttFailureNoticeActive(false); suppressNextClick = true
        chip.classList.add('is-ptt-active'); chip.textContent = '松开发送…'
        report({ type: 'ptt-voice', generation: activeGeneration, active: true })
      }, 180)
    })
    chip.addEventListener('pointerup', onWinRelease)
    chip.addEventListener('pointercancel', onWinRelease)
    chip.addEventListener('lostpointercapture', () => { if (chip.isConnected) finishChipPtt(true) })
    chip.addEventListener('click', (event) => {
      event.stopPropagation(); onUserGesture?.(); cancelLocalHold()
      if (suppressNextClick) { suppressNextClick = false; return }
      setStatusClear()
      emitBubbleAction(action.id, action.sessionId, action.draft)
    })
  }

  const setStatusInternal = (
    text: string,
    ttl = 4500,
    image?: string,
    detail?: string,
    interactiveMeta?: PetBubbleInteractiveMeta,
    isRecallSwap = false,
    source?: PetBubbleHistorySource,
    ephemeral?: boolean,
  ): void => {
    if (text === '') clearHistory()
    else if (!isRecallSwap && currentBubble !== undefined && currentBubble.text !== text && isImportantSnapshot(currentBubble)) {
      recallBubble = currentBubble
    }
    bubbleTimer.clearTimer()
    cancelPendingHold()
    onResetBubbleMeta()
    const validActions = interactiveMeta?.actions?.slice(0, 3) ?? []
    const nextInteractive = text !== '' && (validActions.length > 0 || interactiveMeta?.priority === 'interactive')
    status.classList.toggle('is-work', Boolean(detail) && image === undefined)
    if (text === '') {
      bubbleTimer.onCleared(); setPttFailureNoticeActive(false)
      status.replaceChildren()
      status.classList.remove('is-on', 'has-img', 'is-work', 'has-actions', 'is-speaking')
      status.style.removeProperty('--pet-bubble-ttl')
      delete status.dataset.bubblePaused
      delete status.dataset.danger
      onBubbleCleared?.(); onBubbleVisibilityChange?.(); requestInputSync()
      return
    }
    const nowShown = Date.now()
    if (recallBubble !== undefined && nowShown - recallBubble.savedAt > RECALL_MAX_AGE_MS) recallBubble = undefined
    const activeSnap: PetBubbleSnapshot = pickDefined({ text, ttl, image, detail, interactiveMeta, savedAt: nowShown })
    currentBubble = activeSnap
    if (!isRecallSwap) {
      const recorded = recentHistory.record(pickDefined({
        text, timestamp: nowShown, source, ttl, detail, image, interactiveMeta, ephemeral,
      }))
      if (recorded !== undefined) onHistoryChanged?.()
    }
    const emitAction = (actionId: string, sessionId?: string, draft?: string): void => {
      const activeGen = getGeneration()
      if (activeGen <= 0) return
      report(pickDefined({
        type: 'bubble-action' as const, generation: activeGen, actionId,
        noticeId: interactiveMeta?.noticeId, sessionId: sessionId ?? interactiveMeta?.sessionId, draft,
      }))
    }
    const clearStatus = (): void => { setStatusInternal('', 4500, undefined, undefined, undefined, false) }

    const recallBtn = recallBubble !== undefined && recallBubble.text !== text ? (() => {
      const btn = el(document, 'button', {
        className: 'pet-bubble-recall', text: '上条', title: '回看上一条被替换的重要消息',
        dataset: { petBubbleRecall: '' }, attrs: { type: 'button', 'aria-label': '回看上一条重要消息' },
      })
      btn.addEventListener('pointerdown', stopProp)
      btn.addEventListener('click', (event) => {
        event.stopPropagation(); onUserGesture?.()
        const target = recallBubble
        if (target === undefined) return
        recallBubble = isImportantSnapshot(activeSnap) ? activeSnap : undefined
        setStatusInternal(target.text, target.ttl, target.image, target.detail, target.interactiveMeta, true)
      })
      return btn
    })() : undefined

    const progressBar = el(document, 'span', { className: 'pet-bubble-progress', attrs: { 'aria-hidden': 'true' } })
    const capsuleEl = interactiveMeta?.capsule === undefined ? undefined : el(document, 'span', {
      className: `pet-bubble-capsule is-tone-${interactiveMeta.capsule.tone}`,
      text: interactiveMeta.capsule.label,
      dataset: { petBubbleCapsule: interactiveMeta.capsule.tone },
    })

    let actionsRow: HTMLDivElement | undefined
    if (validActions.length > 0) {
      actionsRow = el(document, 'div', { className: 'pet-bubble-actions' })
      let refilePicker: HTMLDivElement | undefined
      for (const action of validActions) {
        const chip = el(document, 'button', {
          className: `pet-bubble-chip${action.primary === true ? ' is-primary' : ''}`,
          text: action.label, dataset: { petBubbleAction: action.id }, attrs: { type: 'button' },
        })
        if (action.id === 'voice-reply') {
          bindVoiceReplyChip(chip, action, emitAction, clearStatus)
        } else {
          const refileId = action.id === 'refile-organized' && action.draft !== undefined && !action.draft.includes('|')
            ? action.draft.trim() : ''
          chip.addEventListener('pointerdown', stopProp)
          chip.addEventListener('click', (event) => {
            event.stopPropagation(); onUserGesture?.()
            if (refileId.length > 0) {
              if (refilePicker !== undefined) {
                refilePicker.hidden = !refilePicker.hidden
                if (isControlsMounted()) layoutStatus()
                requestInputSync()
                return
              }
              refilePicker = el(document, 'div', {
                className: 'pet-bubble-refile-picker', dataset: { petRefilePicker: '' },
                attrs: { role: 'group', 'aria-label': '选择归档分类' },
                children: REFILE_CATEGORIES.map((category) => {
                  const catBtn = el(document, 'button', {
                    className: 'pet-bubble-refile-cat', text: category,
                    dataset: { petRefileCategory: category }, attrs: { type: 'button' },
                  })
                  catBtn.addEventListener('pointerdown', stopProp)
                  catBtn.addEventListener('click', (catEvent) => {
                    catEvent.stopPropagation(); onUserGesture?.(); clearStatus()
                    emitAction('refile-organized', action.sessionId, `${refileId}|${category}`)
                  })
                  return catBtn
                }),
              })
              actionsRow?.after(refilePicker)
              bubbleTimer.onShown(Math.max(ttl, 15_000), true)
              if (isControlsMounted()) layoutStatus()
              requestInputSync()
              return
            }
            clearStatus()
            if (action.id === 'quick-chat' || action.id === 'observe-once' || action.id === 'ask-file') {
              openComposerFromBubble(action.draft)
            }
            emitAction(action.id, action.sessionId, action.draft)
          })
        }
        actionsRow.append(chip)
      }
    }

    if (image === undefined) {
      status.classList.remove('has-img')
      const memeUrl = interactiveMeta?.imageName ? resolveNoticeMemeUrl(interactiveMeta.imageName) : undefined
      let thumbEl: HTMLImageElement | undefined
      if (memeUrl !== undefined && interactiveMeta?.imageName !== undefined) {
        const thumb = el(document, 'img', {
          className: 'pet-bubble-meme-thumb', dataset: { petBubbleMemeThumb: interactiveMeta.imageName },
        })
        thumb.src = memeUrl; thumb.alt = interactiveMeta.imageName; thumb.draggable = false
        thumb.addEventListener('error', () => {
          thumb.hidden = true; thumb.style.display = 'none'; thumb.dataset.petBubbleMemeError = 'true'; requestInputSync()
        }, { once: true })
        thumb.addEventListener('load', () => { requestInputSync() }, { once: true })
        thumbEl = thumb
      }
      const innerNodes: HTMLElement[] = [...(capsuleEl ? [capsuleEl] : [])]
      if (detail) {
        innerNodes.push(
          el(document, 'span', { className: 'pet-bubble-title', text }),
          el(document, 'span', { className: 'pet-bubble-detail', text: detail }),
        )
      } else {
        const wave = el(document, 'span', {
          className: 'pet-bubble-wave', attrs: { 'aria-hidden': 'true' },
          children: [el(document, 'i'), el(document, 'i'), el(document, 'i')],
        })
        innerNodes.push(el(document, 'span', { className: 'pet-bubble-text', children: [wave, text] }))
      }
      let bodyNodes: HTMLElement[] = innerNodes
      if (thumbEl !== undefined) {
        bodyNodes = [el(document, 'div', {
          className: 'pet-bubble-row',
          children: [thumbEl, el(document, 'div', { className: 'pet-bubble-content', children: innerNodes })],
        })]
      } else if (!detail && capsuleEl !== undefined) {
        bodyNodes = [el(document, 'div', { className: 'pet-bubble-content', children: innerNodes })]
      }
      status.replaceChildren(
        ...(recallBtn ? [recallBtn] : []), ...bodyNodes, ...(actionsRow ? [actionsRow] : []), progressBar,
      )
      status.classList.toggle('has-actions', recallBtn !== undefined || validActions.length > 0)
    } else {
      const img = el(document, 'img', { className: 'pet-bubble-img' })
      img.src = image; img.alt = text; img.draggable = false
      img.addEventListener('load', () => { requestInputSync() }, { once: true })
      const hasRichImg = actionsRow !== undefined || Boolean(detail)
      status.classList.add('has-img')
      status.classList.toggle('has-actions', recallBtn !== undefined || (hasRichImg && actionsRow !== undefined))
      status.replaceChildren(
        ...(recallBtn ? [recallBtn] : []),
        ...(capsuleEl ? [capsuleEl] : []),
        img,
        el(document, 'span', { className: hasRichImg ? 'pet-bubble-title' : 'pet-bubble-caption', text }),
        ...(hasRichImg && detail ? [el(document, 'span', { className: 'pet-bubble-detail', text: detail })] : []),
        ...(hasRichImg && actionsRow ? [actionsRow] : []),
        progressBar,
      )
    }
    const isDangerBubble = interactiveMeta?.noticeId?.startsWith('r2-confirm:') === true
      || validActions.some(action => action.id === 'r2-deny')
    if (isDangerBubble) status.dataset.danger = 'true'
    else delete status.dataset.danger
    status.style.setProperty('--pet-bubble-ttl', `${String(Math.max(1000, Math.round(ttl)))}ms`)
    status.classList.add('is-on')
    status.classList.toggle('is-speaking', isCallSpeaking() && image === undefined)
    if (bubbleTimer.isHovered() || bubbleTimer.isSpeakingHold() || isCallSpeaking()) status.dataset.bubblePaused = 'true'
    else delete status.dataset.bubblePaused
    onBubbleVisibilityChange?.()
    if (isControlsMounted()) layoutStatus()
    const interactiveOrScrollable = nextInteractive || status.classList.contains('has-actions') || status.classList.contains('is-scrollable')
    if (onBubbleHoverSync !== undefined) onBubbleHoverSync(interactiveOrScrollable)
    else if (!interactiveOrScrollable) bubbleTimer.setHovered(false, false)
    requestInputSync()
    bubbleTimer.onShown(ttl, nextInteractive)
    onBubblePresented?.({ text, isRecallSwap, hasImage: image !== undefined, hasDetail: Boolean(detail) })
  }

  return {
    setStatus: (text, ttl = 4500, image, detail, interactiveMeta, sourceOrOptions) => {
      const source = typeof sourceOrOptions === 'string' ? sourceOrOptions : sourceOrOptions?.source
      const ephemeral = (typeof sourceOrOptions === 'object' ? sourceOrOptions.ephemeral : undefined)
        ?? interactiveMeta?.ephemeral
      setStatusInternal(text, ttl, image, detail, interactiveMeta, false, source, ephemeral)
    },
    clearHistory,
    getRecentHistory: () => recentHistory.list(),
    getRecentHistoryCount: () => recentHistory.count(),
    clearRecentHistory: () => {
      if (recentHistory.count() === 0) return
      recentHistory.clear()
      onHistoryChanged?.()
    },
    recallHistoryEntry: (entry) => {
      setStatusInternal(
        entry.text,
        Math.max(entry.ttl, 12_000),
        entry.image,
        entry.detail,
        entry.interactiveMeta,
        true,
        entry.source,
      )
    },
    cancelPendingHold,
    finishActivePtt,
  }
}
