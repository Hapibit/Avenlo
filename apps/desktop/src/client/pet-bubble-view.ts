/**
 * Speech/status bubble DOM rendering, action chip bindings, and inline
 * `voice-reply` hold-to-talk chip capture extracted from `pet-document.ts`.
 */
import type { PetBubbleAction } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PetBubbleCapsule, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { PET_MEMES } from './memes.ts'
import type { PetBubbleTimerController } from './pet-bubble-controller.ts'
import type { PetTactileReactionHelper } from './pet-tactile-reactions.ts'

export interface PetBubbleInteractiveMeta {
  noticeId?: string
  sessionId?: string
  actions?: readonly PetBubbleAction[]
  priority?: 'normal' | 'interactive'
  imageName?: string
  capsule?: PetBubbleCapsule
}

const REFILE_CATEGORIES = [
  '工作项目', '文档', '财务票据', '照片图片',
  '截图录屏', '学习资料', '软件工具', '模板素材',
  '视频', '音频', '生活事务', '旅行出行',
  '往来沟通', '考勤记录', '临时文件', '待分类',
] as const

function resolveNoticeMemeUrl(imageName: string): string | undefined {
  const trimmed = imageName.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.includes('..') || /[\\/:%?#<>"|*]/u.test(trimmed)) {
    return undefined
  }
  const bundled = PET_MEMES.find(item => item.name === trimmed)?.url
  return bundled ?? `memes/${encodeURIComponent(trimmed)}.png`
}

interface PetBubbleSnapshot {
  readonly text: string
  readonly ttl: number
  readonly image?: string
  readonly detail?: string
  readonly interactiveMeta?: PetBubbleInteractiveMeta
  readonly savedAt: number
}

const RECALL_MAX_AGE_MS = 45_000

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
  readonly onUserGesture?: () => void
  readonly openComposerFromBubble: (draft?: string) => void
  readonly report: (event: PetDesktopEvent) => void
}

export interface PetBubbleViewController {
  readonly setStatus: (
    text: string,
    ttl?: number,
    image?: string,
    detail?: string,
    interactiveMeta?: PetBubbleInteractiveMeta,
  ) => void
  readonly clearHistory: () => void
  readonly cancelPendingHold: () => void
  readonly finishActivePtt: (emitRelease: boolean) => void
}

export function createPetBubbleViewController(host: PetBubbleViewHost): PetBubbleViewController {
  const {
    document, view, status, bubbleTimer, tactileReactions,
    isDisposed, getGeneration, isControlsMounted, isCallSpeaking, isCallRequested,
    isPttFailureNoticeActive, setPttFailureNoticeActive, setChipPttCapturing,
    onResetBubbleMeta, layoutStatus, requestInputSync, onBubbleVisibilityChange, onBubbleHoverSync,
    onBubblePresented, onBubbleCleared, onUserGesture, openComposerFromBubble, report,
  } = host

  let pendingChipHoldCancel: (() => void) | undefined
  let activeChipPttCleanup: ((emitRelease: boolean) => void) | undefined
  let currentBubble: PetBubbleSnapshot | undefined
  let recallBubble: PetBubbleSnapshot | undefined

  const isImportantSnapshot = (snap: PetBubbleSnapshot): boolean => (
    snap.text !== ''
    && snap.image === undefined
    && (snap.interactiveMeta?.priority === 'interactive' || (snap.interactiveMeta?.actions?.length ?? 0) > 0)
  )

  const cancelPendingHold = (): void => {
    pendingChipHoldCancel?.()
    pendingChipHoldCancel = undefined
  }

  const finishActivePtt = (emitRelease: boolean): void => {
    activeChipPttCleanup?.(emitRelease)
    activeChipPttCleanup = undefined
  }

  const clearHistory = (): void => {
    currentBubble = undefined
    recallBubble = undefined
  }

  const setStatusInternal = (
    text: string,
    ttl = 4500,
    image?: string,
    detail?: string,
    interactiveMeta?: PetBubbleInteractiveMeta,
    isRecallSwap = false,
  ): void => {
    if (text === '') {
      clearHistory()
    } else if (
      !isRecallSwap
      && currentBubble !== undefined
      && currentBubble.text !== text
      && isImportantSnapshot(currentBubble)
    ) {
      recallBubble = currentBubble
    }
    bubbleTimer.clearTimer()
    pendingChipHoldCancel?.()
    pendingChipHoldCancel = undefined
    onResetBubbleMeta()
    const validActions = interactiveMeta?.actions?.slice(0, 3) ?? []
    const nextInteractive = text !== '' && (validActions.length > 0 || interactiveMeta?.priority === 'interactive')
    status.classList.toggle('is-work', Boolean(detail) && image === undefined)
    if (text === '') {
      bubbleTimer.onCleared()
      setPttFailureNoticeActive(false)
      status.replaceChildren()
      status.classList.remove('is-on', 'has-img', 'is-work', 'has-actions', 'is-speaking')
      status.style.removeProperty('--pet-bubble-ttl')
      delete status.dataset.bubblePaused
      onBubbleCleared?.()
      onBubbleVisibilityChange?.()
      requestInputSync()
      return
    }
    const nowShown = Date.now()
    if (recallBubble !== undefined && nowShown - recallBubble.savedAt > RECALL_MAX_AGE_MS) {
      recallBubble = undefined
    }
    const activeSnap: PetBubbleSnapshot = {
      text,
      ttl,
      ...(image === undefined ? {} : { image }),
      ...(detail === undefined ? {} : { detail }),
      ...(interactiveMeta === undefined ? {} : { interactiveMeta }),
      savedAt: nowShown,
    }
    currentBubble = activeSnap
    const canRecallPrev = recallBubble !== undefined && recallBubble.text !== text
    const makeRecallBtn = (): HTMLButtonElement | undefined => {
      if (!canRecallPrev) return undefined
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'pet-bubble-recall'
      btn.dataset.petBubbleRecall = ''
      btn.textContent = '上条'
      btn.title = '回看上一条被替换的重要消息'
      btn.setAttribute('aria-label', '回看上一条重要消息')
      btn.addEventListener('pointerdown', (event) => { event.stopPropagation() })
      btn.addEventListener('click', (event) => {
        event.stopPropagation()
        onUserGesture?.()
        const target = recallBubble
        if (target === undefined) return
        recallBubble = isImportantSnapshot(activeSnap) ? activeSnap : undefined
        setStatusInternal(target.text, target.ttl, target.image, target.detail, target.interactiveMeta, true)
      })
      return btn
    }
    const progressBar = document.createElement('span')
    progressBar.className = 'pet-bubble-progress'
    progressBar.setAttribute('aria-hidden', 'true')
    if (image === undefined) {
      status.classList.remove('has-img')
      const capsuleEl = interactiveMeta?.capsule === undefined ? undefined : (() => {
        const badge = document.createElement('span')
        badge.className = `pet-bubble-capsule is-tone-${interactiveMeta.capsule.tone}`
        badge.dataset.petBubbleCapsule = interactiveMeta.capsule.tone
        badge.textContent = interactiveMeta.capsule.label
        return badge
      })()
      const thumbEl = interactiveMeta?.imageName === undefined ? undefined : (() => {
        const memeUrl = resolveNoticeMemeUrl(interactiveMeta.imageName)
        if (memeUrl === undefined) return undefined
        const thumb = document.createElement('img')
        thumb.className = 'pet-bubble-meme-thumb'
        thumb.dataset.petBubbleMemeThumb = interactiveMeta.imageName
        thumb.src = memeUrl
        thumb.alt = interactiveMeta.imageName
        thumb.draggable = false
        thumb.addEventListener('error', () => {
          thumb.hidden = true
          thumb.style.display = 'none'
          thumb.dataset.petBubbleMemeError = 'true'
          requestInputSync()
        }, { once: true })
        thumb.addEventListener('load', () => { requestInputSync() }, { once: true })
        return thumb
      })()
      if (detail) {
        const title = document.createElement('span')
        title.className = 'pet-bubble-title'
        title.textContent = text
        const subtitle = document.createElement('span')
        subtitle.className = 'pet-bubble-detail'
        subtitle.textContent = detail
        const recallBtn = makeRecallBtn()
        status.classList.toggle('has-actions', recallBtn !== undefined)
        const contentCol = document.createElement('div')
        contentCol.className = 'pet-bubble-content'
        contentCol.append(...(capsuleEl ? [capsuleEl] : []), title, subtitle)
        if (thumbEl !== undefined) {
          const row = document.createElement('div')
          row.className = 'pet-bubble-row'
          row.append(thumbEl, contentCol)
          status.replaceChildren(...(recallBtn ? [recallBtn] : []), row, progressBar)
        } else {
          status.replaceChildren(...(recallBtn ? [recallBtn] : []), ...(capsuleEl ? [capsuleEl] : []), title, subtitle, progressBar)
        }
      } else {
        const textSpan = document.createElement('span')
        textSpan.className = 'pet-bubble-text'
        textSpan.textContent = text
        const wave = document.createElement('span')
        wave.className = 'pet-bubble-wave'
        wave.setAttribute('aria-hidden', 'true')
        wave.append(document.createElement('i'), document.createElement('i'), document.createElement('i'))
        textSpan.prepend(wave)
        const recallBtn = makeRecallBtn()
        let refilePicker: HTMLDivElement | undefined
        const buildMainNode = (): HTMLElement => {
          if (thumbEl === undefined && capsuleEl === undefined) return textSpan
          const contentCol = document.createElement('div')
          contentCol.className = 'pet-bubble-content'
          contentCol.append(...(capsuleEl ? [capsuleEl] : []), textSpan)
          if (thumbEl === undefined) return contentCol
          const row = document.createElement('div')
          row.className = 'pet-bubble-row'
          row.append(thumbEl, contentCol)
          return row
        }
        if (validActions.length > 0) {
          const actionsRow = document.createElement('div')
          actionsRow.className = 'pet-bubble-actions'
          for (const action of validActions) {
            const chip = document.createElement('button')
            chip.type = 'button'
            chip.className = 'pet-bubble-chip'
            chip.classList.toggle('is-primary', action.primary === true)
            chip.dataset.petBubbleAction = action.id
            chip.textContent = action.label
            if (action.id === 'voice-reply') {
              chip.title = '点按开始语音回复，再点发送；长按说话，松开即发送（全局语音快捷键可在设置中配置）'
              let holdTimer: ReturnType<typeof setTimeout> | undefined
              let pttStarted = false
              let suppressNextClick = false
              let capturedPointerId: number | undefined
              let activePointerId: number | undefined
              let windowReleaseBound = false
              let startedGeneration = 0
              let finishChipPttRef = (_emitRelease: boolean): void => {}
              const matchesActivePointer = (releaseEvent: Event): boolean => {
                if (activePointerId === undefined) return true
                return 'pointerId' in releaseEvent
                  && typeof releaseEvent.pointerId === 'number'
                  && releaseEvent.pointerId === activePointerId
              }
              const releaseChipPointerCapture = (): void => {
                if (capturedPointerId !== undefined && chip.isConnected && typeof chip.hasPointerCapture === 'function'
                  && chip.hasPointerCapture(capturedPointerId)) {
                  try { chip.releasePointerCapture(capturedPointerId) } catch (_capErr) { /* Pointer already released. */ }
                }
                capturedPointerId = undefined
              }
              const onWindowPointerRelease = (releaseEvent: Event): void => {
                if (!matchesActivePointer(releaseEvent)) return
                finishChipPttRef(true)
              }
              const onWindowBlur = (): void => {
                finishChipPttRef(true)
              }
              const onDocumentVisibility = (): void => {
                if (document.hidden) finishChipPttRef(true)
              }
              const unbindWindowRelease = (): void => {
                if (!windowReleaseBound) return
                windowReleaseBound = false
                view.removeEventListener('pointerup', onWindowPointerRelease, true)
                view.removeEventListener('pointercancel', onWindowPointerRelease, true)
                view.removeEventListener('blur', onWindowBlur)
                document.removeEventListener('visibilitychange', onDocumentVisibility)
              }
              const bindWindowRelease = (): void => {
                if (windowReleaseBound) return
                windowReleaseBound = true
                view.addEventListener('pointerup', onWindowPointerRelease, true)
                view.addEventListener('pointercancel', onWindowPointerRelease, true)
                view.addEventListener('blur', onWindowBlur)
                document.addEventListener('visibilitychange', onDocumentVisibility)
              }
              const cancelLocalHold = (): void => {
                if (holdTimer !== undefined) {
                  clearTimeout(holdTimer)
                  holdTimer = undefined
                }
                if (pendingChipHoldCancel === cancelLocalHold) pendingChipHoldCancel = undefined
                if (!pttStarted) {
                  unbindWindowRelease()
                  releaseChipPointerCapture()
                  activePointerId = undefined
                  if (activeChipPttCleanup === finishChipPtt) activeChipPttCleanup = undefined
                  setChipPttCapturing(false)
                }
              }
              const finishChipPtt = (emitRelease: boolean): void => {
                if (holdTimer !== undefined) {
                  clearTimeout(holdTimer)
                  holdTimer = undefined
                }
                if (pendingChipHoldCancel === cancelLocalHold) pendingChipHoldCancel = undefined
                unbindWindowRelease()
                releaseChipPointerCapture()
                activePointerId = undefined
                if (activeChipPttCleanup === finishChipPtt) activeChipPttCleanup = undefined
                setChipPttCapturing(false)
                if (!pttStarted) return
                pttStarted = false
                suppressNextClick = true
                chip.classList.remove('is-ptt-active')
                chip.textContent = action.label
                const curGen = getGeneration()
                const releaseGeneration = curGen > 0 ? curGen : startedGeneration
                if (emitRelease && !isDisposed() && releaseGeneration > 0) {
                  report({ type: 'ptt-voice', generation: releaseGeneration, active: false })
                  if (!isPttFailureNoticeActive()) setStatus('正在识别发送…', 5000)
                }
              }
              finishChipPttRef = finishChipPtt
              chip.addEventListener('pointerdown', (event) => {
                event.stopPropagation()
                if (event.button !== 0) return
                onUserGesture?.()
                const activeGeneration = getGeneration()
                tactileReactions.maybeBargeInSpeaking(isCallSpeaking(), isCallRequested(), activeGeneration, report)
                suppressNextClick = false
                cancelLocalHold()
                activeChipPttCleanup?.(false)
                activeChipPttCleanup = finishChipPtt
                pendingChipHoldCancel = cancelLocalHold
                startedGeneration = activeGeneration
                const pointerId = 'pointerId' in event && typeof event.pointerId === 'number' ? event.pointerId : undefined
                activePointerId = pointerId
                bindWindowRelease()
                setChipPttCapturing(true)
                if (pointerId !== undefined && typeof chip.setPointerCapture === 'function') {
                  try {
                    chip.setPointerCapture(pointerId)
                    capturedPointerId = pointerId
                  } catch (_capErr) { /* Synthetic event without active pointer. */ }
                }
                holdTimer = setTimeout(() => {
                  holdTimer = undefined
                  if (pendingChipHoldCancel === cancelLocalHold) pendingChipHoldCancel = undefined
                  if (isDisposed() || getGeneration() !== activeGeneration || activeGeneration <= 0) {
                    finishChipPtt(false)
                    return
                  }
                  pttStarted = true
                  setPttFailureNoticeActive(false)
                  suppressNextClick = true
                  chip.classList.add('is-ptt-active')
                  chip.textContent = '松开发送…'
                  report({ type: 'ptt-voice', generation: activeGeneration, active: true })
                }, 180)
              })
              chip.addEventListener('pointerup', (event) => {
                if (!matchesActivePointer(event)) return
                finishChipPtt(true)
              })
              chip.addEventListener('pointercancel', (event) => {
                if (!matchesActivePointer(event)) return
                finishChipPtt(true)
              })
              chip.addEventListener('lostpointercapture', () => {
                // setStatus() 重建气泡 DOM 销毁旧 chip 时会触发 lostpointercapture；绝不因此中断 window 级释放追踪。
                if (!chip.isConnected) return
                finishChipPtt(true)
              })
              chip.addEventListener('click', (event) => {
                event.stopPropagation()
                onUserGesture?.()
                cancelLocalHold()
                if (suppressNextClick) {
                  suppressNextClick = false
                  return
                }
                const activeGeneration = getGeneration()
                const resolvedSessionId = action.sessionId ?? interactiveMeta?.sessionId
                const resolvedNoticeId = interactiveMeta?.noticeId
                setStatus('')
                if (activeGeneration > 0) {
                  report({
                    type: 'bubble-action',
                    generation: activeGeneration,
                    actionId: action.id,
                    ...(resolvedNoticeId === undefined ? {} : { noticeId: resolvedNoticeId }),
                    ...(resolvedSessionId === undefined ? {} : { sessionId: resolvedSessionId }),
                    ...(action.draft === undefined ? {} : { draft: action.draft }),
                  })
                }
              })
            } else {
              const refileEntryId = action.id === 'refile-organized'
                && action.draft !== undefined
                && !action.draft.includes('|')
                ? action.draft.trim()
                : ''
              chip.addEventListener('pointerdown', (event) => { event.stopPropagation() })
              chip.addEventListener('click', (event) => {
                event.stopPropagation()
                onUserGesture?.()
                const activeGeneration = getGeneration()
                const resolvedSessionId = action.sessionId ?? interactiveMeta?.sessionId
                const resolvedNoticeId = interactiveMeta?.noticeId
                if (refileEntryId.length > 0) {
                  if (refilePicker !== undefined) {
                    refilePicker.hidden = !refilePicker.hidden
                    if (isControlsMounted()) layoutStatus()
                    requestInputSync()
                    return
                  }
                  const picker = document.createElement('div')
                  picker.className = 'pet-bubble-refile-picker'
                  picker.dataset.petRefilePicker = ''
                  picker.setAttribute('role', 'group')
                  picker.setAttribute('aria-label', '选择归档分类')
                  for (const category of REFILE_CATEGORIES) {
                    const catBtn = document.createElement('button')
                    catBtn.type = 'button'
                    catBtn.className = 'pet-bubble-refile-cat'
                    catBtn.dataset.petRefileCategory = category
                    catBtn.textContent = category
                    catBtn.addEventListener('pointerdown', (catEvent) => { catEvent.stopPropagation() })
                    catBtn.addEventListener('click', (catEvent) => {
                      catEvent.stopPropagation()
                      onUserGesture?.()
                      const gen = getGeneration()
                      setStatus('')
                      if (gen > 0) {
                        report({
                          type: 'bubble-action',
                          generation: gen,
                          actionId: 'refile-organized',
                          ...(resolvedNoticeId === undefined ? {} : { noticeId: resolvedNoticeId }),
                          ...(resolvedSessionId === undefined ? {} : { sessionId: resolvedSessionId }),
                          draft: `${refileEntryId}|${category}`,
                        })
                      }
                    })
                    picker.append(catBtn)
                  }
                  refilePicker = picker
                  actionsRow.after(picker)
                  bubbleTimer.onShown(Math.max(ttl, 15_000), true)
                  if (isControlsMounted()) layoutStatus()
                  requestInputSync()
                  return
                }
                setStatus('')
                if (action.id === 'quick-chat' || action.id === 'observe-once' || action.id === 'ask-file') {
                  openComposerFromBubble(action.draft)
                }
                if (activeGeneration > 0) {
                  report({
                    type: 'bubble-action',
                    generation: activeGeneration,
                    actionId: action.id,
                    ...(resolvedNoticeId === undefined ? {} : { noticeId: resolvedNoticeId }),
                    ...(resolvedSessionId === undefined ? {} : { sessionId: resolvedSessionId }),
                    ...(action.draft === undefined ? {} : { draft: action.draft }),
                  })
                }
              })
            }
            actionsRow.append(chip)
          }
          status.replaceChildren(...(recallBtn ? [recallBtn] : []), buildMainNode(), actionsRow, progressBar)
          status.classList.add('has-actions')
        } else {
          status.replaceChildren(...(recallBtn ? [recallBtn] : []), buildMainNode(), progressBar)
          status.classList.toggle('has-actions', recallBtn !== undefined)
        }
      }
    } else {
      status.classList.remove('has-actions')
      const capsuleEl = interactiveMeta?.capsule === undefined ? undefined : (() => {
        const badge = document.createElement('span')
        badge.className = `pet-bubble-capsule is-tone-${interactiveMeta.capsule.tone}`
        badge.dataset.petBubbleCapsule = interactiveMeta.capsule.tone
        badge.textContent = interactiveMeta.capsule.label
        return badge
      })()
      const img = document.createElement('img')
      img.className = 'pet-bubble-img'
      img.src = image
      img.alt = text
      img.draggable = false
      img.addEventListener('load', () => { requestInputSync() }, { once: true })
      const caption = document.createElement('span')
      caption.className = 'pet-bubble-caption'
      caption.textContent = text
      status.replaceChildren(...(capsuleEl ? [capsuleEl] : []), img, caption, progressBar)
      status.classList.add('has-img')
    }
    status.style.setProperty('--pet-bubble-ttl', `${String(Math.max(1000, Math.round(ttl)))}ms`)
    status.classList.add('is-on')
    status.classList.toggle('is-speaking', isCallSpeaking() && image === undefined)
    if (bubbleTimer.isHovered() || bubbleTimer.isSpeakingHold() || isCallSpeaking()) {
      status.dataset.bubblePaused = 'true'
    } else {
      delete status.dataset.bubblePaused
    }
    onBubbleVisibilityChange?.()
    if (isControlsMounted()) layoutStatus()
    const interactiveOrScrollable = nextInteractive || status.classList.contains('has-actions') || status.classList.contains('is-scrollable')
    if (onBubbleHoverSync !== undefined) {
      onBubbleHoverSync(interactiveOrScrollable)
    } else if (!interactiveOrScrollable) {
      bubbleTimer.setHovered(false, false)
    }
    requestInputSync()
    bubbleTimer.onShown(ttl, nextInteractive)
    onBubblePresented?.({
      text,
      isRecallSwap,
      hasImage: image !== undefined,
      hasDetail: Boolean(detail),
    })
  }

  const setStatus = (
    text: string,
    ttl = 4500,
    image?: string,
    detail?: string,
    interactiveMeta?: PetBubbleInteractiveMeta,
  ): void => {
    setStatusInternal(text, ttl, image, detail, interactiveMeta, false)
  }

  return {
    setStatus,
    clearHistory,
    cancelPendingHold,
    finishActivePtt,
  }
}
