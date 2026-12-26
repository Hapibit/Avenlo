/** Bubble presentation, action chips, pointer hold tracking, and notice dispatch for the Web pet carrier. */
import type {
  PetBubbleAction,
  PetBubbleCapsule,
  PetDesktopApi,
  PetDesktopCommand,
  PetDesktopEvent,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'

/** Notice payload accepted by `PetDesktopApi.notice`. */
export type PetDesktopNotice = Parameters<PetDesktopApi['notice']>[0]
import type { PetActionMeta } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PetKey } from './locales.ts'
import { chooseEvent, chooseExplainReactionAction } from './schedule.ts'
import { randomUUID } from './uuid.ts'

/** Localized copy dictionary keyed by `PetKey`. */
export type PetCopy = Record<PetKey, string>

/** Work state values accepted by carrier `work` commands. */
export type PetWorkCommandState = Extract<PetDesktopCommand, { kind: 'work' }>['state']

/** Non-idle work states that display work status bubbles. */
export type ActiveWorkState = Exclude<PetWorkCommandState, 'idle'>

/** Maximum whisper bubble TTL in milliseconds. */
export const MAX_WHISPER_TTL_MS = 6000

/** Default reminder and todo bubble TTL in milliseconds. */
export const REMINDER_TTL_MS = 10_000

/** Locale keys corresponding to active work bubble states. */
export const WORK_STATE_LOCALE_KEYS: Record<ActiveWorkState, PetKey> = {
  thinking: 'webWorkThinking',
  working: 'webWorkWorking',
  result: 'webWorkResult',
  waiting: 'webWorkWaiting',
  success: 'webWorkSuccess',
  error: 'webWorkError',
}

/**
 * Map raw voice/network notice errors to localized user-friendly copy.
 * @param raw Raw notice or error text.
 * @param copy Localized Web pet copy table.
 * @returns Trimmed user-facing copy, or empty string when input is blank.
 */
export function formatFriendlyNotice(raw: string, copy: PetCopy): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (/api[\s_-]*key|dashscope|aliyun.*key|key\s+is\s+not\s+configured|not\s+configured.*key|\bunauthorized\b|\b401\b/i.test(trimmed)) {
    return copy.webNoticeNeedApiKey
  }
  if (/workspace[\s_-]*id|workspace.*(?:missing|not\s+configured|required)/i.test(trimmed)) {
    return copy.webNoticeNeedWorkspaceId
  }
  if (/notallowederror|permission\s+denied|notfounderror|requested\s+device\s+not\s+found|getusermedia|microphone/i.test(trimmed)) {
    return copy.webNoticeNeedMicPermission
  }
  if (/^通话失败：\s*[\x20-\x7e]+$/u.test(trimmed) || /^(?:error:|typeerror:|networkerror|failed\s+to\s+fetch)/i.test(trimmed)) {
    return copy.webNoticeVoiceUnavailable
  }
  return trimmed
}

/** Interactive chip descriptor rendered inside a Web pet bubble. */
export interface WebBubbleChipSpec {
  readonly id: string
  readonly label: string
  readonly primary?: boolean
  readonly title?: string
  readonly datasetAttr?: 'petTodoConfirm' | 'petReminderConfirm'
  readonly datasetValue?: string
  readonly onHoldStart?: () => void
  readonly onHoldEnd?: () => void
  readonly onSelect: () => void
}

/** Carrier state hooks required by a Web pet bubble controller. */
export interface WebPetBubbleHost {
  readonly petId: string
  readonly copy: PetCopy
  readonly slotState: {
    readonly generation: number
    readonly visible: boolean
    readonly sleeping: boolean
    readonly speaking: boolean
    readonly callSpeaking: boolean
    readonly workState: PetWorkCommandState
    readonly currentClipName: string | undefined
    readonly activeCommandId: string | undefined
    readonly facing?: 'left' | 'right'
    readonly active?: { readonly catalog: { readonly actions: readonly PetActionMeta[] } } | undefined
  }
  isDisposed(): boolean
  hasSlot(): boolean
  isPanicHidden(): boolean
  emit(event: PetDesktopEvent): void
  emitWithOwner(event: PetDesktopEvent): void
  openChatBar(draft?: string): void
  openDock(): void
  scheduleCloseDock(delayMs?: number): void
  playClipAndReturnToBase(clipName: string): void
  onStopSpeech?: () => void
  onReplaySpeech?: () => void
}

/** Bubble DOM element and lifecycle controller for a single Web pet slot. */
export interface WebPetBubbleController {
  readonly element: HTMLDivElement
  show(text: string, durationMs?: number, kind?: string, capsule?: PetBubbleCapsule): void
  showIfUnlocked(text: string, durationMs?: number, kind?: string): void
  showSpeechCaption(text: string, captionId: string): void
  hideSpeechCaption(captionId: string): void
  setSpeechPhase(phase: 'preparing' | 'speaking' | 'idle', text?: string, canReplay?: boolean): void
  showWork(state: ActiveWorkState, task: string | null): void
  hide(): void
  hideIfKind(kind: string): void
  clearPendingTodoConfirms(): void
  handleNotice(request: PetDesktopNotice, tokenField: string | undefined): void
  dispose(): void
}

function bubblePriority(kind: string | undefined): number {
  if (kind === 'call') return 5
  if (kind === 'interactive' || kind === 'todo' || kind === 'reminder') return 4
  if (kind === 'speech') return 3
  if (kind === 'work') return 1
  return kind === undefined ? 0 : 2
}

const SVG_NS = 'http://www.w3.org/2000/svg'

/**
 * Create the bubble DOM element, hover/hold tracking, and notice controller for one pet slot.
 * @param host Carrier callbacks and read-only slot state accessors.
 * @returns The bubble element and presentation controller.
 */
export function createPetBubbleController(host: WebPetBubbleHost): WebPetBubbleController {
  const { copy } = host
  const bubble = document.createElement('div')
  bubble.className = 'avenlo-web-pet-bubble'
  bubble.dataset.visible = 'false'
  bubble.setAttribute('role', 'status')
  bubble.setAttribute('aria-live', 'polite')
  bubble.setAttribute('aria-atomic', 'true')

  let bubbleTimer: ReturnType<typeof setTimeout> | undefined
  let bubbleHovered = false
  let bubbleFocused = false
  let bubbleDeadlineAt = 0
  let bubbleInteractiveLock = false
  let activeSpeechPhase: 'preparing' | 'speaking' | 'idle' = 'idle'
  let speechBarEl: HTMLDivElement | undefined
  let pendingChipHoldCancel: (() => void) | undefined
  let activeChipHoldCleanup: ((emitEnd: boolean) => void) | undefined
  let visibleReminderId: string | undefined
  let activeNoticeId: string | undefined
  const pendingTodoConfirmIds = new Set<string>()

  const syncBubblePlacement = (): void => {
    const parent = bubble.parentElement
    if (parent === null) return
    const rect = parent.getBoundingClientRect()
    delete bubble.dataset.align
    if (rect.height <= 0 || rect.width <= 0) {
      delete bubble.dataset.placement
      return
    }
    const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280
    const bubbleW = bubble.offsetWidth > 0 ? bubble.offsetWidth : 280
    const bubbleH = bubble.offsetHeight > 0 ? bubble.offsetHeight : 108
    if (rect.top < 120) {
      bubble.dataset.placement = 'below'
    } else {
      let placeSide: 'side-left' | 'side-right' | undefined
      if (vw > 640 && typeof document !== 'undefined') {
        const composer = document.querySelector<HTMLElement>('[data-composer-card]')
        if (composer !== null) {
          const cRect = composer.getBoundingClientRect()
          if (cRect.width > 0 && cRect.height > 0) {
            const centerX = rect.left + rect.width / 2
            const aboveLeft = centerX - bubbleW / 2
            const aboveRight = centerX + bubbleW / 2
            const aboveBottom = rect.top - 10
            const aboveTop = aboveBottom - bubbleH
            const hitsComposerAbove = aboveLeft < cRect.right + 10
              && aboveRight > cRect.left - 10
              && aboveTop < cRect.bottom + 10
              && aboveBottom > cRect.top - 10
            if (hitsComposerAbove) {
              const sideTop = rect.top + 12
              const sideBottom = sideTop + bubbleH
              const roomLeft = rect.left - bubbleW - 14 >= 12
              const roomRight = vw - rect.right - bubbleW - 14 >= 12
              const leftHitsComposer = (rect.left - 10) > cRect.left - 8
                && (rect.left - 10 - bubbleW) < cRect.right + 8
                && sideTop < cRect.bottom + 8
                && sideBottom > cRect.top - 8
              const rightHitsComposer = (rect.right + 10 + bubbleW) > cRect.left - 8
                && (rect.right + 10) < cRect.right + 8
                && sideTop < cRect.bottom + 8
                && sideBottom > cRect.top - 8
              const preferLeft = centerX >= vw / 2
              if (preferLeft && roomLeft && !leftHitsComposer) {
                placeSide = 'side-left'
              } else if (!preferLeft && roomRight && !rightHitsComposer) {
                placeSide = 'side-right'
              } else if (roomLeft && !leftHitsComposer) {
                placeSide = 'side-left'
              } else if (roomRight && !rightHitsComposer) {
                placeSide = 'side-right'
              }
            }
          }
        }
      }
      if (placeSide !== undefined) {
        bubble.dataset.placement = placeSide
        return
      }
      delete bubble.dataset.placement
    }
    const centerX = rect.left + rect.width / 2
    if (centerX + bubbleW / 2 > vw - 12) {
      bubble.dataset.align = 'right'
    } else if (centerX - bubbleW / 2 < 12) {
      bubble.dataset.align = 'left'
    }
  }

  const createCloseButton = (): HTMLButtonElement => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'avenlo-web-pet-bubble-close'
    btn.dataset.petBubbleClose = ''
    btn.setAttribute('aria-label', copy.webBubbleClose)
    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('aria-hidden', 'true')
    svg.setAttribute('width', '10')
    svg.setAttribute('height', '10')
    svg.setAttribute('viewBox', '0 0 10 10')
    svg.setAttribute('fill', 'none')
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', 'M2.2 2.2L7.8 7.8M7.8 2.2L2.2 7.8')
    path.setAttribute('stroke', 'currentColor')
    path.setAttribute('stroke-width', '1.4')
    path.setAttribute('stroke-linecap', 'round')
    svg.appendChild(path)
    btn.appendChild(svg)
    btn.addEventListener('pointerdown', (event) => { event.stopPropagation() })
    btn.addEventListener('click', (event) => {
      event.stopPropagation()
      const dismissedNoticeId = activeNoticeId?.trim()
      if (bubble.dataset.kind === 'speech' || activeSpeechPhase !== 'idle') {
        host.onStopSpeech?.()
      }
      hide()
      if (dismissedNoticeId !== undefined && dismissedNoticeId.startsWith('proactive-')) {
        host.emitWithOwner({
          type: 'bubble-action',
          generation: host.slotState.generation,
          actionId: 'dismiss',
          noticeId: dismissedNoticeId,
        })
      }
    })
    return btn
  }

  const removeSpeechBar = (): void => {
    if (speechBarEl !== undefined) {
      speechBarEl.remove()
      speechBarEl = undefined
    }
  }

  const renderSpeechBar = (phase: 'preparing' | 'speaking' | 'idle', canReplay: boolean): void => {
    removeSpeechBar()
    if (bubble.dataset.visible !== 'true') return
    if (phase === 'idle' && (!canReplay || bubble.dataset.kind === 'call' || bubble.dataset.kind === 'work')) return
    const bar = document.createElement('div')
    bar.className = 'avenlo-web-pet-bubble-speechbar'
    bar.dataset.petSpeechBar = phase
    if (phase === 'preparing' || phase === 'speaking') {
      const status = document.createElement('span')
      status.className = 'avenlo-web-pet-bubble-speech-status'
      if (phase === 'speaking') {
        const wave = document.createElement('span')
        wave.className = 'avenlo-web-pet-speech-wave'
        wave.setAttribute('aria-hidden', 'true')
        for (let i = 0; i < 3; i += 1) {
          const barEl = document.createElement('span')
          barEl.className = 'avenlo-web-pet-speech-wave-bar'
          wave.appendChild(barEl)
        }
        const label = document.createElement('span')
        label.textContent = copy.webSpeechSpeaking
        status.append(wave, label)
      } else {
        const dot = document.createElement('span')
        dot.className = 'avenlo-web-pet-bubble-speech-dot'
        dot.setAttribute('aria-hidden', 'true')
        const label = document.createElement('span')
        label.textContent = copy.webSpeechPreparing
        status.append(dot, label)
      }
      const stopBtn = document.createElement('button')
      stopBtn.type = 'button'
      stopBtn.className = 'avenlo-web-pet-btn avenlo-web-pet-bubble-speech-btn'
      stopBtn.dataset.petSpeechStop = ''
      const stopIcon = document.createElementNS(SVG_NS, 'svg')
      stopIcon.setAttribute('aria-hidden', 'true')
      stopIcon.setAttribute('width', '8')
      stopIcon.setAttribute('height', '8')
      stopIcon.setAttribute('viewBox', '0 0 8 8')
      stopIcon.setAttribute('fill', 'currentColor')
      const stopRect = document.createElementNS(SVG_NS, 'rect')
      stopRect.setAttribute('x', '1')
      stopRect.setAttribute('y', '1')
      stopRect.setAttribute('width', '6')
      stopRect.setAttribute('height', '6')
      stopRect.setAttribute('rx', '1.4')
      stopIcon.appendChild(stopRect)
      const stopText = document.createElement('span')
      stopText.textContent = copy.webSpeechStop
      stopBtn.append(stopIcon, stopText)
      stopBtn.addEventListener('pointerdown', (event) => { event.stopPropagation() })
      stopBtn.addEventListener('click', (event) => {
        event.stopPropagation()
        host.onStopSpeech?.()
      })
      bar.append(status, stopBtn)
    } else if (canReplay) {
      const replayBtn = document.createElement('button')
      replayBtn.type = 'button'
      replayBtn.className = 'avenlo-web-pet-btn avenlo-web-pet-bubble-speech-btn'
      replayBtn.dataset.petSpeechReplay = ''
      replayBtn.textContent = copy.webSpeechReplay
      replayBtn.addEventListener('pointerdown', (event) => { event.stopPropagation() })
      replayBtn.addEventListener('click', (event) => {
        event.stopPropagation()
        host.onReplaySpeech?.()
      })
      bar.append(replayBtn)
    }
    speechBarEl = bar
    bubble.appendChild(bar)
    syncBubblePlacement()
  }

  const clearBubbleTimer = (): void => {
    if (bubbleTimer !== undefined) {
      clearTimeout(bubbleTimer)
      bubbleTimer = undefined
    }
  }

  const hide = (): void => {
    pendingChipHoldCancel?.()
    pendingChipHoldCancel = undefined
    clearBubbleTimer()
    removeSpeechBar()
    bubbleDeadlineAt = 0
    bubbleInteractiveLock = false
    visibleReminderId = undefined
    activeNoticeId = undefined
    bubble.dataset.visible = 'false'
    delete bubble.dataset.caption
    delete bubble.dataset.kind
    delete bubble.dataset.workState
    delete bubble.dataset.placement
    delete bubble.dataset.align
  }

  const armBubbleTimer = (durationMs: number): void => {
    clearBubbleTimer()
    bubbleDeadlineAt = Date.now() + durationMs
    if (bubbleHovered || bubbleFocused || activeSpeechPhase !== 'idle') return
    bubbleTimer = setTimeout(() => {
      bubbleTimer = undefined
      hide()
    }, durationMs)
  }

  const createCapsuleEl = (capsule: PetBubbleCapsule | undefined): HTMLSpanElement | undefined => {
    if (capsule === undefined) return undefined
    const badge = document.createElement('span')
    badge.className = `avenlo-web-pet-bubble-capsule is-tone-${capsule.tone}`
    badge.dataset.petBubbleCapsule = capsule.tone
    badge.textContent = capsule.label
    return badge
  }

  const show = (
    text: string,
    durationMs = 6500,
    kind = 'default',
    capsule?: PetBubbleCapsule,
    noticeId?: string,
  ): void => {
    const friendly = formatFriendlyNotice(text, copy)
    if (!friendly) return
    pendingChipHoldCancel?.()
    pendingChipHoldCancel = undefined
    clearBubbleTimer()
    bubbleInteractiveLock = false
    visibleReminderId = undefined
    activeNoticeId = noticeId
    const capsuleEl = createCapsuleEl(capsule)
    removeSpeechBar()
    const closeBtn = createCloseButton()
    if (capsuleEl !== undefined) {
      const content = document.createElement('span')
      content.className = 'avenlo-web-pet-bubble-text'
      content.textContent = friendly
      bubble.replaceChildren(closeBtn, capsuleEl, content)
    } else {
      const content = document.createElement('span')
      content.className = 'avenlo-web-pet-bubble-text'
      content.textContent = friendly
      bubble.replaceChildren(closeBtn, content)
    }
    bubble.dataset.kind = kind
    delete bubble.dataset.caption
    delete bubble.dataset.workState
    bubble.dataset.visible = 'true'
    syncBubblePlacement()
    if (activeSpeechPhase !== 'idle' && (kind === 'speech' || kind === 'whisper' || kind === 'default')) {
      renderSpeechBar(activeSpeechPhase, false)
    }
    armBubbleTimer(durationMs)
  }

  const showWork = (state: ActiveWorkState, task: string | null): void => {
    if (bubbleInteractiveLock) return
    if (bubble.dataset.visible === 'true' && bubblePriority(bubble.dataset.kind) > 1) return
    const statusText = copy[WORK_STATE_LOCALE_KEYS[state]]
    const terminal = state === 'success' || state === 'error'
    const durationMs = terminal ? 10_000 : 6000
    clearBubbleTimer()
    removeSpeechBar()
    visibleReminderId = undefined
    activeNoticeId = undefined
    const closeBtn = createCloseButton()
    if (task !== null) {
      const titleEl = document.createElement('span')
      titleEl.className = 'avenlo-web-pet-bubble-title'
      titleEl.textContent = `${copy.webWorkTaskPrefix}${task}`
      const detailEl = document.createElement('span')
      detailEl.className = 'avenlo-web-pet-bubble-detail'
      detailEl.textContent = statusText
      bubble.replaceChildren(closeBtn, titleEl, detailEl)
    } else {
      const content = document.createElement('span')
      content.className = 'avenlo-web-pet-bubble-text'
      content.textContent = statusText
      bubble.replaceChildren(closeBtn, content)
    }
    bubble.dataset.kind = 'work'
    bubble.dataset.workState = state
    bubble.dataset.visible = 'true'
    syncBubblePlacement()
    armBubbleTimer(durationMs)
  }

  const bindHoldChip = (btn: HTMLButtonElement, chip: WebBubbleChipSpec): void => {
    let holdTimer: ReturnType<typeof setTimeout> | undefined
    let pttStarted = false
    let suppressClick = false
    let keyboardHoldActive = false
    let capturedPointerId: number | undefined
    let activePointerId: number | undefined
    let windowReleaseBound = false
    let finishHoldRef = (_emitEnd: boolean): void => {}
    const matchesActivePointer = (releaseEvent: Event): boolean => {
      if (activePointerId === undefined) return true
      return 'pointerId' in releaseEvent
        && typeof releaseEvent.pointerId === 'number'
        && releaseEvent.pointerId === activePointerId
    }
    const releaseBtnPointerCapture = (): void => {
      if (capturedPointerId !== undefined && btn.isConnected && typeof btn.hasPointerCapture === 'function'
        && btn.hasPointerCapture(capturedPointerId)) {
        try {
          btn.releasePointerCapture(capturedPointerId)
        } catch (error) {
          if (!(error instanceof DOMException)) {
            console.debug('[ui-avenlo-pet] bubble releasePointerCapture fallback:', error)
          }
        }
      }
      capturedPointerId = undefined
    }
    const onWindowPointerRelease = (releaseEvent: Event): void => {
      if (!matchesActivePointer(releaseEvent)) return
      finishHoldRef(true)
    }
    const onWindowBlur = (): void => {
      finishHoldRef(true)
    }
    const onDocumentVisibility = (): void => {
      if (document.hidden) finishHoldRef(true)
    }
    const unbindWindowRelease = (): void => {
      if (!windowReleaseBound) return
      windowReleaseBound = false
      window.removeEventListener('pointerup', onWindowPointerRelease, true)
      window.removeEventListener('pointercancel', onWindowPointerRelease, true)
      window.removeEventListener('blur', onWindowBlur)
      document.removeEventListener('visibilitychange', onDocumentVisibility)
    }
    const bindWindowRelease = (): void => {
      if (windowReleaseBound) return
      windowReleaseBound = true
      window.addEventListener('pointerup', onWindowPointerRelease, true)
      window.addEventListener('pointercancel', onWindowPointerRelease, true)
      window.addEventListener('blur', onWindowBlur)
      document.addEventListener('visibilitychange', onDocumentVisibility)
    }
    const cancelPendingHold = (): void => {
      if (holdTimer !== undefined) {
        clearTimeout(holdTimer)
        holdTimer = undefined
      }
      if (pendingChipHoldCancel === cancelPendingHold) pendingChipHoldCancel = undefined
      if (!pttStarted) {
        keyboardHoldActive = false
        unbindWindowRelease()
        releaseBtnPointerCapture()
        activePointerId = undefined
        if (activeChipHoldCleanup === finishHold) activeChipHoldCleanup = undefined
      }
    }
    const finishHold = (emitEnd: boolean): void => {
      if (holdTimer !== undefined) {
        clearTimeout(holdTimer)
        holdTimer = undefined
      }
      if (pendingChipHoldCancel === cancelPendingHold) pendingChipHoldCancel = undefined
      keyboardHoldActive = false
      unbindWindowRelease()
      releaseBtnPointerCapture()
      activePointerId = undefined
      if (activeChipHoldCleanup === finishHold) activeChipHoldCleanup = undefined
      if (!pttStarted) return
      pttStarted = false
      suppressClick = true
      btn.textContent = chip.label
      if (emitEnd && !host.isDisposed()) chip.onHoldEnd?.()
    }
    finishHoldRef = finishHold
    const startHoldTimer = (): void => {
      holdTimer = setTimeout(() => {
        holdTimer = undefined
        if (pendingChipHoldCancel === cancelPendingHold) pendingChipHoldCancel = undefined
        if (host.isDisposed() || !host.hasSlot()) {
          finishHold(false)
          return
        }
        pttStarted = true
        suppressClick = true
        btn.textContent = copy.webReleaseToSend
        chip.onHoldStart?.()
      }, 180)
    }
    btn.addEventListener('pointerdown', (event) => {
      event.stopPropagation()
      if (event.button !== 0) return
      suppressClick = false
      cancelPendingHold()
      activeChipHoldCleanup?.(false)
      activeChipHoldCleanup = finishHold
      pendingChipHoldCancel = cancelPendingHold
      const pointerId = 'pointerId' in event && typeof event.pointerId === 'number' ? event.pointerId : undefined
      activePointerId = pointerId
      bindWindowRelease()
      if (pointerId !== undefined && typeof btn.setPointerCapture === 'function') {
        try {
          btn.setPointerCapture(pointerId)
          capturedPointerId = pointerId
        } catch (error) {
          if (!(error instanceof DOMException)) {
            console.debug('[ui-avenlo-pet] bubble setPointerCapture fallback:', error)
          }
        }
      }
      startHoldTimer()
    })
    btn.addEventListener('keydown', (event) => {
      if (event.key !== ' ' && event.key !== 'Enter') return
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat || keyboardHoldActive) return
      suppressClick = false
      cancelPendingHold()
      keyboardHoldActive = true
      activeChipHoldCleanup?.(false)
      activeChipHoldCleanup = finishHold
      pendingChipHoldCancel = cancelPendingHold
      bindWindowRelease()
      startHoldTimer()
    })
    btn.addEventListener('keyup', (event) => {
      if (event.key !== ' ' && event.key !== 'Enter') return
      event.preventDefault()
      event.stopPropagation()
      if (!keyboardHoldActive) return
      const wasStarted = pttStarted
      if (wasStarted) {
        finishHold(true)
      } else {
        cancelPendingHold()
        chip.onSelect()
      }
      suppressClick = false
    })
    btn.addEventListener('blur', () => {
      if (keyboardHoldActive || pttStarted) {
        finishHold(true)
      }
    })
    btn.addEventListener('pointerup', (event) => {
      if (!matchesActivePointer(event)) return
      finishHold(true)
    })
    btn.addEventListener('pointercancel', (event) => {
      if (!matchesActivePointer(event)) return
      finishHold(true)
    })
    btn.addEventListener('lostpointercapture', () => {
      if (!btn.isConnected) return
      finishHold(true)
    })
    btn.addEventListener('click', (event) => {
      event.stopPropagation()
      cancelPendingHold()
      if (suppressClick) {
        suppressClick = false
        return
      }
      chip.onSelect()
    })
  }

  const showInteractiveChipsBubble = (
    text: string,
    chips: readonly WebBubbleChipSpec[],
    durationMs: number,
    kind: 'todo' | 'reminder' | 'interactive',
    capsule?: PetBubbleCapsule,
    noticeId?: string,
  ): void => {
    pendingChipHoldCancel?.()
    pendingChipHoldCancel = undefined
    clearBubbleTimer()
    removeSpeechBar()
    activeNoticeId = noticeId
    bubbleInteractiveLock = true
    const hasLockedVoiceCapture = chips.some(chip => chip.id === 'voice-reply-send' || chip.id === 'voice-reply-cancel')
    const closeBtn = hasLockedVoiceCapture ? undefined : createCloseButton()
    const capsuleEl = createCapsuleEl(capsule)
    const content = document.createElement('span')
    content.className = 'avenlo-web-pet-bubble-text'
    content.textContent = formatFriendlyNotice(text, copy) || text
    const bounded = chips.slice(0, 3)
    if (bounded.length > 0) {
      const actions = document.createElement('div')
      actions.className = 'avenlo-web-pet-bubble-actions'
      for (const chip of bounded) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'avenlo-web-pet-btn avenlo-web-pet-bubble-confirm'
        btn.classList.toggle('avenlo-web-pet-btn-active', chip.primary === true)
        btn.dataset.petBubbleAction = chip.id
        if (chip.title !== undefined) btn.title = chip.title
        if (chip.datasetAttr !== undefined && chip.datasetValue !== undefined) {
          btn.dataset[chip.datasetAttr] = chip.datasetValue
        }
        btn.textContent = chip.label
        if (chip.onHoldStart !== undefined && chip.onHoldEnd !== undefined) {
          bindHoldChip(btn, chip)
        } else {
          btn.addEventListener('pointerdown', (event) => { event.stopPropagation() })
          btn.addEventListener('click', (event) => {
            event.stopPropagation()
            chip.onSelect()
          })
        }
        actions.appendChild(btn)
      }
      bubble.replaceChildren(...(closeBtn ? [closeBtn] : []), ...(capsuleEl ? [capsuleEl] : []), content, actions)
    } else {
      bubble.replaceChildren(...(closeBtn ? [closeBtn] : []), ...(capsuleEl ? [capsuleEl] : []), content)
    }
    bubble.dataset.kind = kind
    delete bubble.dataset.caption
    delete bubble.dataset.workState
    bubble.dataset.visible = 'true'
    syncBubblePlacement()
    if (activeSpeechPhase !== 'idle' && !hasLockedVoiceCapture) {
      renderSpeechBar(activeSpeechPhase, false)
    }
    armBubbleTimer(durationMs)
  }

  const showActionBubble = (
    text: string,
    actionText: string,
    durationMs: number,
    kind: 'todo' | 'reminder',
    confirmAttr: 'petTodoConfirm' | 'petReminderConfirm',
    confirmId: string,
    onConfirm: () => void,
  ): void => {
    showInteractiveChipsBubble(
      text,
      [{
        id: confirmId,
        label: actionText,
        datasetAttr: confirmAttr,
        datasetValue: confirmId,
        onSelect: onConfirm,
      }],
      durationMs,
      kind,
    )
  }

  const resumeBubbleTimerAfterIdle = (): void => {
    if (!bubbleHovered && !bubbleFocused && bubble.dataset.visible === 'true' && bubbleTimer === undefined && bubbleDeadlineAt > 0) {
      const remaining = bubbleDeadlineAt - Date.now()
      armBubbleTimer(bubbleInteractiveLock ? Math.max(remaining, 8_000) : 2500)
    }
  }

  bubble.addEventListener('pointerdown', (event) => { event.stopPropagation() })
  bubble.addEventListener('click', (event) => { event.stopPropagation() })
  bubble.addEventListener('pointerenter', () => {
    bubbleHovered = true
    clearBubbleTimer()
    host.openDock()
  })
  bubble.addEventListener('pointerleave', () => {
    bubbleHovered = false
    resumeBubbleTimerAfterIdle()
    host.scheduleCloseDock(450)
  })
  bubble.addEventListener('focusin', () => {
    bubbleFocused = true
    clearBubbleTimer()
    host.openDock()
  })
  bubble.addEventListener('focusout', (event) => {
    if (event.relatedTarget instanceof Node && bubble.contains(event.relatedTarget)) return
    bubbleFocused = false
    resumeBubbleTimerAfterIdle()
    host.scheduleCloseDock(250)
  })

  const handleNotice = (request: PetDesktopNotice, tokenField: string | undefined): void => {
    if (request.reminder !== undefined) {
      const reminder = request.reminder
      if (reminder.action === 'cancel') {
        if (visibleReminderId === reminder.requestId) {
          visibleReminderId = undefined
          hide()
        }
        return
      }
      const remaining = reminder.expiresAt - Date.now()
      const canShow = host.slotState.visible && Number.isSafeInteger(reminder.expiresAt) && remaining > 0
      if (canShow) {
        visibleReminderId = reminder.requestId
        showActionBubble(
          request.text,
          copy.webTodoConfirm,
          Math.min(REMINDER_TTL_MS, remaining),
          'reminder',
          'petReminderConfirm',
          reminder.requestId,
          () => { hide() },
        )
      }
      queueMicrotask(() => {
        if (host.isDisposed()) return
        host.emit({
          type: 'reminder-receipt',
          generation: request.generation,
          requestId: reminder.requestId,
          displayed: canShow,
          petId: host.petId,
          ...(tokenField === undefined ? {} : { ownerToken: tokenField }),
        })
      })
      return
    }

    if (request.todo !== undefined) {
      const todo = request.todo
      if (pendingTodoConfirmIds.delete(todo.requestId)) {
        const ackText = todo.ok ? copy.webTodoDoneFeedback : (todo.error || copy.webTodoActionFailed)
        show(ackText, 3500, 'todo')
        return
      }
      if (!todo.ok) {
        show(todo.error || request.text || copy.webTodoActionFailed, 6500, 'todo')
        return
      }
      const activeItem = todo.items?.find(item => !item.done)
      const trimmed = request.text.trim()
      const todoDisplay = trimmed && trimmed !== copy.webTodoTitle
        ? trimmed
        : activeItem?.text ?? (trimmed || copy.webTodoTitle)
      showActionBubble(
        todoDisplay,
        activeItem !== undefined ? copy.webTodoMarkDone : copy.webTodoConfirm,
        REMINDER_TTL_MS,
        'todo',
        'petTodoConfirm',
        todo.requestId,
        () => {
          if (activeItem !== undefined) {
            const confirmRequestId = randomUUID()
            pendingTodoConfirmIds.add(confirmRequestId)
            host.emitWithOwner({
              type: 'todo-request',
              generation: host.slotState.generation,
              requestId: confirmRequestId,
              request: {
                action: 'update',
                id: activeItem.id,
                expectedUpdatedAt: activeItem.updatedAt,
                patch: { done: true },
              },
            })
          }
          hide()
        },
      )
      return
    }

    if (request.whisper !== undefined) {
      if (!host.slotState.visible) return
      if (request.whisper.state === 'failed') {
        show(request.text, 6000, 'whisper')
        return
      }
      const remaining = request.whisper.expiresAt - Date.now()
      if (!Number.isSafeInteger(request.whisper.expiresAt) || remaining <= 0) return
      const ttl = Math.min(MAX_WHISPER_TTL_MS, remaining)
      show(request.text, ttl, 'whisper', request.capsule)
      const actions = host.slotState.active?.catalog.actions
      if (!host.slotState.sleeping && actions !== undefined && host.slotState.activeCommandId === undefined
        && !host.slotState.speaking && !host.slotState.callSpeaking && host.slotState.workState === 'idle') {
        const action = chooseEvent(actions, 'whisper', host.slotState.currentClipName, Math.random)
        if (action !== undefined) host.playClipAndReturnToBase(action.name)
      }
      return
    }

    if (
      request.text === ''
      && (request.actions === undefined || request.actions.length === 0)
      && request.priority !== 'interactive'
      && request.noticeId === undefined
      && request.reaction === undefined
    ) {
      hide()
      return
    }

    const triggerNoticeReaction = (): void => {
      const actions = host.slotState.active?.catalog.actions
      if (
        request.reaction !== undefined
        && !host.isPanicHidden()
        && !host.slotState.sleeping
        && actions !== undefined
        && host.slotState.activeCommandId === undefined
        && !host.slotState.speaking
        && !host.slotState.callSpeaking
        && host.slotState.workState === 'idle'
      ) {
        const reactionClip = chooseExplainReactionAction(
          actions,
          request.reaction,
          host.slotState.currentClipName,
          Math.random,
          host.slotState.facing,
        )
        if (reactionClip !== undefined) {
          host.playClipAndReturnToBase(reactionClip.name)
        }
      }
    }

    if ((request.actions !== undefined && request.actions.length > 0) || request.priority === 'interactive') {
      if (!host.slotState.visible) return
      triggerNoticeReaction()
      const rawActions: readonly PetBubbleAction[] = request.actions?.slice(0, 3) ?? []
      const hasVoiceCaptureAction = rawActions.some(
        action => action.id === 'voice-reply-send' || action.id === 'voice-reply-cancel',
      )
      showInteractiveChipsBubble(
        request.text,
        rawActions.map(action => ({
          id: action.id,
          label: action.label,
          ...(action.primary === true ? { primary: true } : {}),
          ...(action.id === 'voice-reply' ? {
            title: copy.bubbleVoiceReplyHint,
            onHoldStart: () => {
              host.emitWithOwner({ type: 'ptt-voice', generation: host.slotState.generation, active: true })
            },
            onHoldEnd: () => {
              host.emitWithOwner({ type: 'ptt-voice', generation: host.slotState.generation, active: false })
            },
          } : {}),
          onSelect: () => {
            if (action.id !== 'voice-reply') {
              hide()
            }
            if (action.id === 'quick-chat' || action.id === 'observe-once' || action.id === 'ask-file') {
              host.openChatBar(action.draft)
            }
            const resolvedSessionId = action.sessionId ?? request.sessionId
            host.emitWithOwner({
              type: 'bubble-action',
              generation: host.slotState.generation,
              actionId: action.id,
              ...(request.noticeId === undefined ? {} : { noticeId: request.noticeId }),
              ...(resolvedSessionId === undefined ? {} : { sessionId: resolvedSessionId }),
              ...(action.draft === undefined ? {} : { draft: action.draft }),
            })
          },
        })),
        hasVoiceCaptureAction ? 55_000 : 12_000,
        'interactive',
        request.capsule,
        request.noticeId,
      )
      return
    }

    if (host.slotState.visible) {
      triggerNoticeReaction()
    }

    if (request.text === '') {
      hide()
      return
    }
    if (request.text) {
      show(request.text, undefined, undefined, request.capsule, request.noticeId)
    }
  }

  return {
    element: bubble,
    show,
    showIfUnlocked(text, durationMs, kind) {
      if (bubbleInteractiveLock) return
      if (bubble.dataset.visible === 'true' && bubblePriority(bubble.dataset.kind) >= 3) return
      show(text, durationMs, kind)
    },
    showSpeechCaption(text, captionId) {
      show(text, 60_000, 'speech')
      bubble.dataset.caption = captionId
      if (activeSpeechPhase !== 'idle') renderSpeechBar(activeSpeechPhase, false)
    },
    hideSpeechCaption(captionId) {
      if (bubble.dataset.kind === 'speech' && bubble.dataset.caption === captionId) hide()
    },
    setSpeechPhase(phase, text, canReplay = false) {
      activeSpeechPhase = phase
      if (phase === 'preparing' || phase === 'speaking') {
        clearBubbleTimer()
        if (bubble.dataset.visible !== 'true' && text !== undefined && text.trim().length > 0) {
          show(text, 60_000, 'speech')
        }
        renderSpeechBar(phase, false)
        return
      }
      if (bubble.dataset.visible === 'true') {
        renderSpeechBar('idle', canReplay)
        if (!bubbleHovered && !bubbleFocused) {
          const remaining = bubbleDeadlineAt > 0 ? Math.max(4500, bubbleDeadlineAt - Date.now()) : 5500
          armBubbleTimer(Math.min(remaining, bubbleInteractiveLock ? 15_000 : 6500))
        }
      } else {
        removeSpeechBar()
      }
    },
    showWork,
    hide,
    hideIfKind(kind) {
      if (bubble.dataset.kind === kind) hide()
    },
    clearPendingTodoConfirms() {
      pendingTodoConfirmIds.clear()
    },
    handleNotice,
    dispose() {
      activeSpeechPhase = 'idle'
      pendingChipHoldCancel?.()
      pendingChipHoldCancel = undefined
      activeChipHoldCleanup?.(false)
      activeChipHoldCleanup = undefined
      hide()
    },
  }
}
