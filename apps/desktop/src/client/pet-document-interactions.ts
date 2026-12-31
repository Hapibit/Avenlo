/**
 * Per-generation user interaction bindings extracted from `pet-document.ts`:
 * hover/focus/overlay lifecycle, pointer drag/catch-score/gaze/tactile reactions,
 * voice call & PTT controls, feed tray & dock quick actions, external file drops,
 * and composer staged-file/text submission.
 */
import type { PetActionMeta } from '@deepseek-ai/dsh-avenlo-pet/types'
import type {
  PetDesktopEvent, PetFeedingTreat, PetGestureKind, PetRendererApi, PetTodoItem, PetTodoRequest,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'
import {
  chooseClick, selectFeedingActionsForTreat, selectPreferredFeedingActions,
} from '@deepseek-ai/dsh-client-ui-avenlo-pet/src/client/schedule.ts'
import type { createPetActionChoreographer } from './pet-action-choreography.ts'
import type { createPetAffect, PetAffectReaction } from './pet-affect.ts'
import { computeBubbleTtlMs, type createPetBubbleTimerController } from './pet-bubble-controller.ts'
import { mountPetBubbleHistoryOverlay } from './pet-bubble-history.ts'
import type { createPetBubbleViewController } from './pet-bubble-view.ts'
import type { createPetChatOverlayController } from './pet-chat-overlay.ts'
import type { createPetContextMenuController } from './pet-context-menu.ts'
import { extractPetFilesPayload, isGiftMediaFile, petFileDedupKey } from './pet-drop-files.ts'
import type { createPetEdgePeekController } from './pet-edge-peek.ts'
import type { createPetLivingRig } from './pet-living-rig.ts'
import type { createPetMotionRunner } from './pet-motion-runner.ts'
import { createPetDocumentDropController, resumePetAfterDocumentVisible } from './pet-motion/document-wiring.ts'
import { SCORE_MIN_SPEED, clickScore, mountScorePopup, spawnScoreBurst } from './pet-motion/index.ts'
import type { mountPetStageFx } from './pet-stage-fx.ts'
import type { createPetTactileReactionHelper } from './pet-tactile-reactions.ts'
import { createPetTodoPanel } from './pet-todo.ts'
import type { PetAudioController, PetHeartPulseManager } from './pet-document-dom.ts'
import type { PetLayoutController } from './pet-document-layout.ts'
import {
  applyPetGazeFocus, clamp, findPreferredClip, hasControlCharacter, hasMultiTreatCatalog,
  isCompanionSilent, isLateOrNapNow, pickDefined, pickWorkArea, requireItem, runPetClientBestEffort,
  stopProp, type PetDocumentDom, type PetDocumentState, type PetListenerRegistrar, type Shape,
} from './pet-document-types.ts'

/** 每代绑定向主文档暴露的可重绑生命周期钩子集合。 */
export interface PetDocumentInteractionHooks {
  resetDock: () => void
  requestInputSync: () => void
  openComposerFromBubble: (draft?: string) => void
  closeComposerFromOverlay: () => void
  menuToggleSleep: () => void
  menuShowTodo: () => void
  menuShowHistory: () => void
  menuResetHome: () => void
  menuToggleCall: () => void
  cancelTransientOverlay: (includePanel?: boolean) => void
  cancelDrag: () => void
  releaseInput: (preserveDockDelay?: boolean) => void
  syncBubbleHover: () => void
}

/** 交互绑定器所需的宿主上下文与跨模块回调。 */
export interface PetInteractionsHost {
  readonly document: Document
  readonly view: Window & typeof globalThis
  readonly container: HTMLElement
  readonly api: PetRendererApi
  readonly dom: PetDocumentDom
  readonly state: PetDocumentState
  readonly hooks: PetDocumentInteractionHooks
  readonly affect: ReturnType<typeof createPetAffect>
  readonly choreography: ReturnType<typeof createPetActionChoreographer>
  readonly tactileReactions: ReturnType<typeof createPetTactileReactionHelper>
  readonly livingRig: ReturnType<typeof createPetLivingRig>
  readonly stageFx: ReturnType<typeof mountPetStageFx>
  readonly bubbleTimer: ReturnType<typeof createPetBubbleTimerController>
  readonly bubbleView: ReturnType<typeof createPetBubbleViewController>
  readonly chatOverlay: ReturnType<typeof createPetChatOverlayController>
  readonly menuCtrl: ReturnType<typeof createPetContextMenuController>
  readonly motionRunner: ReturnType<typeof createPetMotionRunner<Shape>>
  readonly edgePeekCtrl: ReturnType<typeof createPetEdgePeekController>
  readonly layoutCtrl: PetLayoutController
  readonly audioCtrl: PetAudioController
  readonly heartPulse: PetHeartPulseManager
  readonly resolvePetName: () => string
  readonly native: (promise: Promise<void>, sentGeneration: number) => void
  readonly report: (event: PetDesktopEvent) => void
  readonly on: PetListenerRegistrar
  readonly addBindingCleanup: (cleanup: () => void) => void
  readonly clearBindings: () => void
  readonly clearNegativeChatAffect: () => void
  readonly clearLocalWhisper: () => void
  readonly failReminder: () => void
  readonly closeScorePopup: () => void
  readonly closeTodo: () => void
  readonly closeHistory: () => void
  readonly requestTodo: (request: PetTodoRequest) => Promise<readonly PetTodoItem[]>
  readonly renderStagedFiles: () => void
  readonly clearStagedFiles: () => void
  readonly renderFailedInputs: () => void
  readonly syncLivingRigState: () => void
  readonly syncStatusPill: () => void
  readonly syncEdgePeekSuppression: () => void
  readonly syncFacingWithPrimarySide: (shape: Shape | undefined) => void
  readonly applyAffectReaction: (
    shape: Shape, reaction: PetAffectReaction, originX?: number, originY?: number, options?: { readonly skipClip?: boolean },
  ) => boolean
  readonly stopAmbient: (shape: Shape) => void
  readonly playLocal: (shape: Shape, action: PetActionMeta, loop: boolean) => boolean
  readonly cancelHostCommands: (shape: Shape) => void
  readonly resumeWork: (shape: Shape) => void
  readonly setSleepPhase: (shape: Shape, phase: Shape['sleep']) => void
  readonly startSleep: (shape: Shape) => void
  readonly wake: (shape: Shape) => void
  readonly stopActions: (shape: Shape) => void
}

interface InteractionSession {
  interactive: boolean
  bodyHovered: boolean
  dockHovered: boolean
  feedTrayHovered: boolean
  feedTrayOpenedByHoverAt: number
  feedTrayTimer: ReturnType<typeof setTimeout> | undefined
  pttHoldTimer: ReturnType<typeof setTimeout> | undefined
  pttActive: boolean
  pttPointerId: number | undefined
  suppressNextCallClick: boolean
  headStrokeAccumPx: number
  headStrokeLastX: number | undefined
  headStrokeLastAt: number
  headStrokeMidCueFired: boolean
  lastHeadSootheUiAt: number
  keyboardFocus: boolean
  composing: boolean
  dockTimer: ReturnType<typeof setTimeout> | undefined
  dragPointer: number | undefined
  lastApproachPulseAt: number
}

interface SharedInteractionActions {
  readonly valid: () => boolean
  readonly syncInput: (focusComposer?: boolean) => void
  readonly clearIdleInteractive: () => boolean
  readonly setZoneHover: (zone: 'body' | 'dock', hovered: boolean) => void
  readonly ensureBodyHover: () => void
  readonly revealDock: () => void
  readonly closeFeedTray: () => void
  readonly cancelFeedTrayTimer: () => void
  readonly endPttHold: (emitReport: boolean, clearSuppressClick?: boolean) => void
  readonly closeComposer: () => void
  readonly closeOverlays: () => void
  readonly showTodo: () => void
  readonly showChat: (draft?: string) => void
  readonly toggleSleep: (shape: Shape) => void
  readonly isComposerEditing: () => boolean
  readonly finishDrag: (shape: Shape, cancelled: boolean) => void
  readonly cancelRelease: () => void
  readonly startVoiceCall: () => void
  readonly hangupVoiceCall: () => void
  readonly wakeAndEatFiles: (shape: Shape | undefined, playEat: boolean, withFeedingAffect: boolean) => void
  readonly sendDropFiles: (
    payload: Extract<PetDesktopEvent, { type: 'drop-files' }>, clearPendingOnError: boolean, errorText: string,
  ) => void
}

interface InteractionContext {
  readonly host: PetInteractionsHost
  readonly boundGeneration: number
  readonly session: InteractionSession
  readonly actions: SharedInteractionActions
}

function bindHoverAndOverlayHandlers({ host, boundGeneration, session, actions }: InteractionContext): void {
  const {
    document: doc, view, container, dom, state, hooks,
    livingRig, stageFx, bubbleView, menuCtrl, motionRunner, layoutCtrl, audioCtrl, on,
  } = host
  const {
    valid, syncInput, clearIdleInteractive, setZoneHover, closeComposer, closeOverlays,
    showTodo, showChat, toggleSleep, isComposerEditing, cancelRelease,
  } = actions
  const dragMotion = () => motionRunner.dragMotion()

  on(dom.body, 'pointerenter', () => { setZoneHover('body', true) })
  on(dom.body, 'pointerleave', () => { setZoneHover('body', false) })
  on(dom.dock, 'pointerenter', () => { setZoneHover('dock', true) })
  on(dom.dock, 'pointerleave', () => { setZoneHover('dock', false) })

  on(dom.status, 'pointerdown', stopProp)
  on(dom.status, 'click', stopProp)
  on(dom.status, 'pointerenter', () => {
    if (!valid()) return
    state.statusHovered = true; hooks.syncBubbleHover()
    if (dom.status.classList.contains('has-actions') || dom.status.classList.contains('is-scrollable')) {
      session.interactive = true; syncInput()
    }
  })
  on(dom.status, 'pointerleave', () => {
    if (!valid()) return
    state.statusHovered = false; hooks.syncBubbleHover()
    if (clearIdleInteractive()) syncInput()
  })

  on(doc, 'pointerdown', () => { if (valid() && session.keyboardFocus) { session.keyboardFocus = false; syncInput() } })
  on(doc, 'keydown', (event) => {
    if (valid() && event instanceof view.KeyboardEvent && event.key === 'Tab') {
      session.keyboardFocus = true
      if (dom.dock.contains(doc.activeElement)) dom.dock.classList.add('is-visible')
      syncInput()
    }
  })
  on(dom.dock, 'focusin', () => { if (valid()) { if (session.keyboardFocus) dom.dock.classList.add('is-visible'); syncInput() } })
  on(dom.dock, 'focusout', () => { if (valid()) queueMicrotask(() => { if (valid()) syncInput() }) })
  on(dom.dock, 'transitionend', () => { if (valid()) syncInput() })
  on(dom.status, 'transitionend', () => { if (valid()) hooks.requestInputSync() })
  on(dom.menu, 'pointerenter', () => { if (valid()) { session.interactive = true; syncInput() } })
  on(dom.menu, 'pointerleave', () => { if (valid() && clearIdleInteractive()) syncInput() })
  on(dom.menu, 'toggle', () => { if (valid()) { clearIdleInteractive(); syncInput() } })
  on(dom.menu, 'pointerdown', stopProp)
  on(dom.menu, 'click', stopProp)
  on(view, 'resize', () => { if (valid() && dragMotion() === undefined) { menuCtrl.layoutMenu(); syncInput() } })
  on(dom.stage, 'loadeddata', () => {
    view.requestAnimationFrame(() => { if (valid() && dragMotion() === undefined) { layoutCtrl.updateBodyHit(); syncInput() } })
  }, true)

  on(dom.body, 'contextmenu', (event) => {
    if (!valid()) return
    event.preventDefault()
    const shape = state.current
    if (shape?.motion?.kind === 'drag') return
    if (shape) motionRunner.stopMotion(shape)
    closeComposer(); session.interactive = true
    menuCtrl.openAt(event instanceof view.MouseEvent ? event.clientY : undefined)
    syncInput()
  })

  on(doc, 'pointerdown', (event) => {
    if (!valid() || (event instanceof view.MouseEvent && event.button !== 0)) return
    const node = event.target instanceof view.Node ? event.target : null
    if (dom.menu.open && !dom.menu.contains(node)) menuCtrl.closeMenu()
    if (session.composing) return
    if (state.todoPanel !== undefined && !state.todoPanel.el.contains(node)) { host.closeTodo(); syncInput() }
    if (state.historyPanel !== undefined && !state.historyPanel.el.contains(node)) { host.closeHistory(); syncInput() }
    const inChat = event.target instanceof view.Element && event.target.closest('[data-pet-chat]') !== null
    if (!dom.composer.hidden && !(dom.body.contains(node) && isComposerEditing()) && !dom.composerStack.contains(node) && !inChat) {
      closeComposer(); syncInput()
    }
  })

  on(doc, 'compositionstart', (event) => {
    const target = event.target
    if (target instanceof view.Node && (dom.composer.contains(target) || state.todoPanel?.el.contains(target))) session.composing = true
  })
  on(doc, 'compositionend', () => { session.composing = false })

  on(doc, 'keydown', (event) => {
    if (!valid() || !(event instanceof view.KeyboardEvent) || event.defaultPrevented || event.isComposing || session.composing) return
    if (event.key === 'Escape') {
      if (dom.menu.open || !dom.composer.hidden || state.todoPanel !== undefined || state.historyPanel !== undefined) {
        closeOverlays(); syncInput()
      }
      return
    }
    if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return
    const target = event.target instanceof view.Element ? event.target
      : event.target instanceof view.Node ? event.target.parentElement : null
    if (target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return
    const shape = state.current
    if (!shape || shape.disposed || shape.appearance.generation !== boundGeneration
      || container.hidden || container.dataset.panicHidden === 'true' || (!session.bodyHovered && !dom.menu.open) || shape.motion?.kind === 'drag') return
    const key = event.key.toLowerCase()
    if (key !== 'd' && key !== 'l' && key !== 'z') return
    if (key === 'z' && !shape.appearance.catalog.actions.some(action => action.pool === 'sleep')) return
    event.preventDefault()
    motionRunner.stopMotion(shape)
    if (key === 'd') showTodo()
    else if (key === 'l') showChat()
    else toggleSleep(shape)
  })

  on(view, 'mouseleave', (event) => {
    if (!valid()) return
    livingRig.setCursorTarget(0, 0); stageFx.setGazeHighlight(null)
    if (state.current && dragMotion() !== undefined && (!(event instanceof view.MouseEvent) || (event.buttons & 1) === 0)) {
      actions.finishDrag(state.current, false)
    }
  })
  on(view, 'blur', () => {
    bubbleView.finishActivePtt(true); actions.endPttHold(true, true); cancelRelease(); hooks.releaseInput(true)
  })
  let wasDocHidden = doc.hidden
  on(doc, 'visibilitychange', () => {
    const hidden = doc.hidden
    if (hidden) {
      audioCtrl.stopVoice(); audioCtrl.stopBubbleSpeechSfx()
      bubbleView.finishActivePtt(true); actions.endPttHold(true, true); stageFx.clearNow()
      host.failReminder()
      if (state.visibleReminder !== undefined) bubbleView.setStatus('')
      host.clearLocalWhisper(); cancelRelease(); hooks.releaseInput()
    } else if (wasDocHidden && !container.hidden) {
      resumePetAfterDocumentVisible(state.current, boundGeneration, host.resumeWork)
      syncInput()
    }
    wasDocHidden = hidden
    host.syncEdgePeekSuppression(); host.syncLivingRigState()
    host.report({ type: 'visibility-state', generation: boundGeneration, visible: !hidden && !container.hidden })
  })
}

function bindPointerDragAndTactileHandlers({ host, boundGeneration, session, actions }: InteractionContext): void {
  const {
    document: doc, view, container, dom, state, hooks,
    affect, choreography, tactileReactions, livingRig, stageFx,
    bubbleTimer, bubbleView, menuCtrl, motionRunner, edgePeekCtrl,
    layoutCtrl, audioCtrl, heartPulse, on,
  } = host
  const {
    valid, syncInput, ensureBodyHover, revealDock, closeComposer, isComposerEditing, finishDrag, cancelRelease,
  } = actions
  const { setStatus } = bubbleView
  const dragMotion = () => motionRunner.dragMotion()
  const { normalScreen, normalWindow } = layoutCtrl.geometry
  const playFallbackClick = (shape: Shape, allowResume = true): void => {
    const clip = chooseClick(shape.appearance.catalog.actions, Math.random, choreography.recentNames())
    if (clip !== undefined) host.playLocal(shape, clip, false)
    else if (allowResume) host.resumeWork(shape)
  }
  const applyReactionOrClick = (shape: Shape, reaction: PetAffectReaction, x: number, y: number, allowResume = true): void => {
    if (!host.applyAffectReaction(shape, reaction, x, y)) playFallbackClick(shape, allowResume)
  }

  on(dom.body, 'pointerdown', (event) => {
    if (!valid() || !(event instanceof view.MouseEvent) || event.button !== 0) return
    const shape = state.current
    if (shape === undefined) return
    if (dom.menu.open) { menuCtrl.closeMenu(); syncInput() }
    if (state.todoPanel !== undefined || state.historyPanel !== undefined) { host.closeTodo(); host.closeHistory(); syncInput() }
    if (!dom.composer.hidden && !isComposerEditing()) { closeComposer(); syncInput() }
    const flight = shape.motion?.kind === 'flight' ? shape.motion : undefined
    state.scorePressFired = flight !== undefined
    if (flight !== undefined && !event.ctrlKey && !event.metaKey) {
      const speed = Math.hypot(flight.vx, flight.vy)
      if (speed >= SCORE_MIN_SPEED) {
        const box = motionRunner.bodyBox(shape), score = clickScore(speed, box.width)
        host.closeScorePopup(); spawnScoreBurst(event.clientX, event.clientY)
        const area = requireItem(pickWorkArea(
          layoutCtrl.workAreas(), normalScreen.x + normalWindow.width / 2, normalScreen.y + normalWindow.height / 2,
        ))
        const vp = layoutCtrl.geometry.viewport
        const cx = Math.max(0, area.x - vp.x), cy = Math.max(0, area.y - vp.y)
        const w = Math.min(vp.width, area.x + area.width - vp.x) - cx, h = Math.min(vp.height, area.y + area.height - vp.y) - cy
        state.scorePopup = mountScorePopup({
          x: event.clientX, y: event.clientY, score, speed, size: box.width, clamp: { x: cx, y: cy, width: w, height: h },
          onClose: () => { state.scorePopup = undefined; hooks.requestInputSync() },
        })
        console.log(`[avenlo-pet] catch score=${score} speed=${Math.round(speed)} size=${Math.round(box.width)}`)
      }
    }
    motionRunner.beginDragPress(shape, event, (id) => { session.dragPointer = id })
    session.interactive = true; syncInput()
  })

  const syncPointerGaze = (event: Event): void => {
    if (!valid() || !(event instanceof view.MouseEvent) || event.buttons !== 0) return
    state.lastLocalMouseMoveAt = performance.now()
    const shape = state.current
    if (!shape || shape.disposed || shape.appearance.generation !== boundGeneration || shape.sleep !== 'awake'
      || shape.motion !== undefined || container.hidden || doc.hidden || container.dataset.panicHidden === 'true') return
    const metrics = layoutCtrl.getAnchorMetrics()
    applyPetGazeFocus(
      host,
      clamp((event.clientX - metrics.centerX) / Math.max(96, metrics.width * 0.9), -1, 1),
      clamp((event.clientY - metrics.centerY) / Math.max(96, metrics.height * 0.9), -1, 1),
    )
    if (state.cursorStillnessTimer !== undefined) clearTimeout(state.cursorStillnessTimer)
    state.cursorStillnessTimer = setTimeout(() => {
      state.cursorStillnessTimer = undefined
      if (valid()) { livingRig.setCursorTarget(0, 0); stageFx.setGazeHighlight(null) }
    }, 4000)
  }

  on(view, 'mousemove', syncPointerGaze)
  on(view, 'pointermove', (event) => {
    if (!valid() || !(event instanceof view.MouseEvent)) return
    const shape = state.current, motion = dragMotion()
    if (!shape || !motion) { if (event.buttons === 0) syncPointerGaze(event); return }
    if ((event.buttons & 1) === 0) { finishDrag(shape, false); return }
    motionRunner.stepDragPointerMove(shape, motion, event)
  })
  on(view, 'pointerup', () => { if (valid() && state.current) finishDrag(state.current, false) })
  on(view, 'mouseup', (event) => {
    if (valid() && state.current && dragMotion() !== undefined && (!(event instanceof view.MouseEvent) || (event.buttons & 1) === 0)) {
      finishDrag(state.current, false)
    }
  })
  on(view, 'pointercancel', cancelRelease)
  on(dom.body, 'lostpointercapture', cancelRelease)

  const maybeReportGesture = (kind: PetGestureKind, forceSootheBypass = false): void => {
    const now = Date.now()
    if (now - (state.lastGestureReportedAt.get(kind) ?? Number.NEGATIVE_INFINITY) < (forceSootheBypass ? 4500 : 30_000)) return
    state.lastGestureReportedAt.set(kind, now)
    host.report({ type: 'gesture', generation: boundGeneration, kind, gestureId: ++state.gestureSeq })
  }

  const resetHeadStroke = (): void => {
    session.headStrokeLastX = undefined; session.headStrokeAccumPx = 0; session.headStrokeMidCueFired = false
  }
  on(dom.body, 'pointermove', (event) => {
    if (!valid() || !(event instanceof view.MouseEvent) || event.buttons !== 0) { resetHeadStroke(); return }
    if (dragMotion() === undefined) ensureBodyHover()
    const shape = state.current
    if (!shape || shape.appearance.generation !== boundGeneration || shape.sleep !== 'awake'
      || shape.motion !== undefined || affect.snapshot().phase === 'tail-slap') { resetHeadStroke(); return }
    const rect = dom.body.getBoundingClientRect()
    if (rect.height <= 0 || rect.width <= 0) return
    const relY = (event.clientY - rect.top) / rect.height
    if (relY < 0 || relY > 0.36) { resetHeadStroke(); return }
    const now = performance.now()
    if (session.headStrokeLastX === undefined || now - session.headStrokeLastAt > 550) {
      session.headStrokeLastX = event.clientX; session.headStrokeLastAt = now
      session.headStrokeAccumPx = 0; session.headStrokeMidCueFired = false; return
    }
    const dtSec = Math.max(0.004, (now - session.headStrokeLastAt) / 1000)
    const dx = Math.abs(event.clientX - session.headStrokeLastX)
    const speed = dx / dtSec
    session.headStrokeLastX = event.clientX; session.headStrokeLastAt = now
    if (speed < 20 || speed > 820) {
      if (speed > 820) { session.headStrokeAccumPx = 0; session.headStrokeMidCueFired = false }
      return
    }
    session.headStrokeAccumPx += dx
    if (session.headStrokeAccumPx >= 35 && session.headStrokeAccumPx < 85 && !session.headStrokeMidCueFired) {
      session.headStrokeMidCueFired = true; livingRig.pulsePresence(0.45)
      if (!isCompanionSilent(state.companionState)) stageFx.pulseMoodEmote('sparkle', event.clientX, Math.max(18, event.clientY - 14))
    }
    const nowWall = Date.now()
    if (session.headStrokeAccumPx >= 85 && nowWall - session.lastHeadSootheUiAt >= 4500) {
      session.headStrokeAccumPx = 0; session.headStrokeMidCueFired = false; session.lastHeadSootheUiAt = nowWall
      state.awakeClickTimes.length = 0; host.clearNegativeChatAffect()
      const wasUpset = affect.isUpset(), gestureKind: PetGestureKind = wasUpset ? 'soothe' : 'petting'
      const reaction = affect.onGesture(gestureKind)
      audioCtrl.playTactileSound('purr'); audioCtrl.playVoice('pet')
      host.cancelHostCommands(shape); motionRunner.stopMoveOnly(shape)
      const rotated = wasUpset ? undefined : tactileReactions.chooseHeadStrokeClip(
        shape.appearance.catalog.actions, reaction.preferredActions, choreography.recentNames(), shape.failedLocals, shape.facing,
      )
      const patched = rotated ? { ...reaction, preferredActions: [rotated.name, ...reaction.preferredActions] } : reaction
      applyReactionOrClick(shape, patched, event.clientX, event.clientY, false)
      maybeReportGesture(gestureKind, wasUpset)
    }
  })

  on(dom.body, 'click', (event) => {
    if (!valid() || !(event instanceof view.MouseEvent)) return
    const shape = state.current
    if (!shape || shape.appearance.generation !== boundGeneration) return
    if (state.scorePressFired) { state.scorePressFired = false; return }
    if ((shape.justDraggedUntil > 0 && performance.now() <= shape.justDraggedUntil) || shape.motion?.kind === 'drag') return
    if (edgePeekCtrl.isActive() && edgePeekCtrl.onClick()) return
    revealDock()
    audioCtrl.unlockAudioOnGesture()
    audioCtrl.playClickSound()
    tactileReactions.maybeBargeInSpeaking(shape.callSpeaking, state.callRequested, boundGeneration, host.report)
    host.cancelHostCommands(shape); motionRunner.stopMotion(shape)
    if (shape.sleep !== 'awake') {
      motionRunner.startSquash(shape)
      if (shape.softSleeping) {
        shape.softSleeping = false; delete shape.sleepInteractionStartedAt
        host.setSleepPhase(shape, 'awake'); audioCtrl.playVoice('wake')
        applyReactionOrClick(shape, affect.onSoftSleepWakePoke(), event.clientX, event.clientY)
        return
      }
      if (shape.sleep === 'starting') {
        host.setSleepPhase(shape, 'awake'); audioCtrl.playVoice('wake'); playFallbackClick(shape)
      } else host.wake(shape)
      return
    }
    motionRunner.startSquash(shape)
    const nowClick = Date.now()
    const hasRichAffectClips = shape.appearance.catalog.actions.some(a =>
      a.name === '点击回应-傲娇生气' || a.name === '用鲸鱼尾巴拍打地面' || a.name === '点击回应-挠痒咯咯笑')
    const rect = dom.body.getBoundingClientRect()
    const relY = rect.height > 0 ? (event.clientY - rect.top) / rect.height : -1
    const currentPhase = affect.snapshot().phase
    if (hasRichAffectClips && (!affect.isUpset() || currentPhase === 'sulking') && relY >= 0.52 && relY <= 0.88) {
      const tickleReaction = affect.onGesture('tickle')
      if (currentPhase === 'sulking' && tickleReaction.state.phase === 'normal') {
        state.awakeClickTimes.length = 0; host.clearNegativeChatAffect()
      }
      audioCtrl.playTactileSound('tickle'); audioCtrl.playVoice('tap')
      applyReactionOrClick(shape, tickleReaction, event.clientX, event.clientY)
      maybeReportGesture('tickle'); return
    }
    while (state.awakeClickTimes.length > 0 && nowClick - (state.awakeClickTimes[0] ?? 0) > 4000) state.awakeClickTimes.shift()
    state.awakeClickTimes.push(nowClick)
    if ((state.awakeClickTimes.length >= 4 || affect.isUpset()) && hasRichAffectClips) {
      const lateOrNap = isLateOrNapNow(shape)
      let pokeReaction: PetAffectReaction | undefined
      if (!affect.isUpset()) {
        const missing = Math.max(0, state.awakeClickTimes.length - 1 - affect.snapshot().pokeCountInWindow)
        for (let i = 0; i < missing; i += 1) {
          const stepReaction = affect.onPoke({ lateOrNap })
          if (stepReaction.triggerTailSlapFx || affect.isUpset()) { pokeReaction = stepReaction; break }
        }
      }
      pokeReaction ??= affect.onPoke({ lateOrNap })
      if (!pokeReaction.triggerTailSlapFx) audioCtrl.playVoice('tap')
      applyReactionOrClick(shape, pokeReaction, event.clientX, event.clientY)
      if (!pokeReaction.triggerTailSlapFx && pokeReaction.state.phase !== 'sulking') maybeReportGesture('poke')
      return
    }
    const isGentleHeadPat = !affect.isUpset() && relY >= 0 && relY <= 0.34 && state.awakeClickTimes.length < 3
    if (isGentleHeadPat) audioCtrl.playTactileSound('pat')
    const headClip = isGentleHeadPat && hasRichAffectClips ? tactileReactions.chooseHeadStrokeClip(
      shape.appearance.catalog.actions, ['点击回应-害羞惊讶', '点击回应-开心跃动'],
      choreography.recentNames(), shape.failedLocals, shape.facing,
    ) : undefined
    if (headClip) host.playLocal(shape, headClip, false)
    else playFallbackClick(shape)
    const tactileContext = {
      hour: new Date().getHours(), energy: state.companionState?.mood?.energy, warmth: state.companionState?.mood?.warmth,
      hunger: state.companionState?.vitals?.hunger, sleepiness: state.companionState?.vitals?.sleepiness,
      anger: state.companionState?.anger, resting: state.companionState?.resting,
    }
    const lastPettingReported = state.lastGestureReportedAt.get('petting') ?? Number.NEGATIVE_INFINITY
    if (state.awakeClickTimes.length === 3 && nowClick - lastPettingReported >= 30_000) {
      state.lastGestureReportedAt.set('petting', nowClick); host.clearNegativeChatAffect()
      audioCtrl.playTactileSound('purr'); audioCtrl.playVoice('pet')
      const pettingLine = tactileReactions.nextPettingLine(tactileContext)
      heartPulse.spawn(event.clientX, event.clientY)
      if (!bubbleTimer.isInteractiveLock()) setStatus(pettingLine, 4000)
      host.report({ type: 'gesture', generation: boundGeneration, kind: 'petting', gestureId: ++state.gestureSeq })
    } else {
      audioCtrl.playVoice(isGentleHeadPat ? 'pet' : 'tap')
      const tapLine = shape.work.state !== 'idle'
        ? tactileReactions.nextBusyTapLine(nowClick, bubbleTimer.isInteractiveLock(), shape.work.task)
        : isGentleHeadPat ? tactileReactions.nextHeadPatLine(nowClick, bubbleTimer.isInteractiveLock(), tactileContext)
          : tactileReactions.nextTapLine(nowClick, bubbleTimer.isInteractiveLock(), tactileContext)
      if (tapLine !== undefined) { heartPulse.spawn(event.clientX, event.clientY); setStatus(tapLine, computeBubbleTtlMs(tapLine, false)) }
    }
  })
}

/** Casual `换动作` button excludes event/error/bankrupt/screen-smash clips. */
const NEGATIVE_DOCK_ACTION_RE = /破产|分文不剩|拍打屏幕|碎屏|错误|崩溃|生气|发火|死/u

function bindDockFeedAndVoiceHandlers({ host, boundGeneration, session, actions }: InteractionContext): void {
  const {
    view, dom, state, hooks, affect, choreography, tactileReactions,
    livingRig, stageFx, bubbleTimer, bubbleView, chatOverlay, menuCtrl,
    motionRunner, layoutCtrl, audioCtrl, heartPulse, on,
  } = host
  const {
    valid, syncInput, clearIdleInteractive, closeFeedTray, cancelFeedTrayTimer, endPttHold, toggleSleep, startVoiceCall, hangupVoiceCall,
  } = actions
  const { setStatus } = bubbleView

  on(dom.stop, 'click', () => {
    if (!valid()) return
    audioCtrl.unlockAudioOnGesture()
    if (state.current) host.stopActions(state.current)
    host.report({ type: 'stop-request', generation: boundGeneration }); menuCtrl.closeMenu()
  })
  on(dom.hide, 'click', () => {
    if (!valid()) return
    audioCtrl.unlockAudioOnGesture(); host.clearLocalWhisper(); hooks.releaseInput()
    host.report({ type: 'hide-request', generation: boundGeneration })
  })
  on(dom.chat, 'click', () => {
    if (!valid()) return
    audioCtrl.unlockAudioOnGesture(); session.interactive = true
    closeFeedTray()
    const opened = chatOverlay.toggleComposer()
    dom.callPanel.hidden = opened ? true : !state.callRequested
    host.renderStagedFiles(); menuCtrl.closeMenu(); host.syncLivingRigState()
    if (opened) { livingRig.pulsePresence(0.85); dom.input.focus() }
    syncInput(opened)
  })

  on(dom.call, 'pointerdown', (event) => {
    if (!valid() || !(event instanceof view.MouseEvent) || event.button !== 0) return
    audioCtrl.unlockAudioOnGesture()
    tactileReactions.maybeBargeInSpeaking(state.current?.callSpeaking === true, state.callRequested, boundGeneration, host.report)
    session.suppressNextCallClick = false
    const pointerId = 'pointerId' in event && typeof event.pointerId === 'number' ? event.pointerId : undefined
    if (pointerId !== undefined && typeof dom.call.setPointerCapture === 'function') {
      runPetClientBestEffort('call-set-pointer-capture', () => { dom.call.setPointerCapture(pointerId); session.pttPointerId = pointerId })
    }
    if (session.pttHoldTimer !== undefined) clearTimeout(session.pttHoldTimer)
    session.pttHoldTimer = setTimeout(() => {
      session.pttHoldTimer = undefined
      if (!valid()) return
      session.pttActive = true; state.dockPttActive = true; state.pttFailureNoticeActive = false; session.suppressNextCallClick = true
      dom.call.classList.add('is-ptt-active'); menuCtrl.closeMenu(); closeFeedTray()
      setStatus('正在按住对讲，松开即发送…', 30_000)
      host.report({ type: 'ptt-voice', generation: boundGeneration, active: true }); syncInput()
    }, 220)
    syncInput()
  })
  on(dom.call, 'pointerup', () => { endPttHold(true, false); syncInput() })
  on(dom.call, 'pointercancel', () => { endPttHold(true, true); syncInput() })
  on(dom.call, 'lostpointercapture', () => { endPttHold(true, session.pttActive); syncInput() })
  on(dom.call, 'click', () => {
    if (!valid()) return
    audioCtrl.unlockAudioOnGesture()
    if (session.pttHoldTimer !== undefined) { clearTimeout(session.pttHoldTimer); session.pttHoldTimer = undefined }
    if (session.suppressNextCallClick) { session.suppressNextCallClick = false; return }
    if (state.callRequested) hangupVoiceCall(); else startVoiceCall()
  })

  const scheduleCloseFeedTray = (): void => {
    cancelFeedTrayTimer()
    session.feedTrayTimer = setTimeout(() => {
      session.feedTrayTimer = undefined
      if (!session.feedTrayHovered && valid()) { dom.feedTray.hidden = true; host.syncEdgePeekSuppression(); syncInput() }
    }, 300)
  }
  on(dom.dockFeed, 'pointerenter', () => {
    if (!valid() || state.current?.sleep !== 'awake' || !hasMultiTreatCatalog(state.current.appearance.catalog.actions)) return
    cancelFeedTrayTimer()
    if (dom.feedTray.hidden) { dom.feedTray.hidden = false; session.feedTrayOpenedByHoverAt = performance.now() }
    host.syncEdgePeekSuppression(); syncInput()
  })
  on(dom.dockFeed, 'pointerleave', () => { if (valid() && !dom.feedTray.hidden) scheduleCloseFeedTray() })
  on(dom.feedTray, 'pointerenter', () => {
    if (!valid()) return
    cancelFeedTrayTimer(); session.feedTrayHovered = true; session.interactive = true; syncInput()
  })
  on(dom.feedTray, 'pointerleave', () => {
    if (!valid()) return
    session.feedTrayHovered = false; clearIdleInteractive(); scheduleCloseFeedTray(); syncInput()
  })

  const performTreatFeeding = (treat: PetFeedingTreat, event: Event): void => {
    const shape = state.current
    if (!valid() || shape?.appearance.generation !== boundGeneration || shape.sleep !== 'awake') return
    const mouseEv = event instanceof view.MouseEvent ? event : undefined
    const originX = mouseEv?.clientX ?? 0, originY = mouseEv?.clientY ?? 0
    menuCtrl.closeMenu(); closeFeedTray(); state.awakeClickTimes.length = 0; host.clearNegativeChatAffect()
    const feedReaction = affect.onFeeding(treat)
    audioCtrl.playTactileSound('crunch'); audioCtrl.playVoice('feed')
    if (feedReaction.heartPulse) heartPulse.spawn(originX, originY)
    const m = layoutCtrl.getAnchorMetrics()
    stageFx.triggerTreatFlyIn(treat, originX > 0 ? originX : m.centerX - m.width * 0.25,
      originY > 0 ? originY : m.centerY + m.height * 0.25, m.centerX, m.centerY - m.height * 0.06)
    stageFx.pulseMoodEmote('sparkle', m.centerX + m.width * 0.2, Math.max(18, m.centerY - m.height * 0.28))
    if (feedReaction.bubbleText !== undefined && !bubbleTimer.isInteractiveLock()) setStatus(feedReaction.bubbleText, 4500)
    host.syncFacingWithPrimarySide(shape); host.syncLivingRigState()
    state.pendingFollowUpAction = feedReaction.followUpAction
    const chosen = selectFeedingActionsForTreat(shape.appearance.catalog.actions, treat).find(a => !shape.failedLocals.has(a.name))
    motionRunner.stopMotion(shape); host.cancelHostCommands(shape)
    if (!chosen || !host.playLocal(shape, chosen, false)) {
      const fbNames = chosen ? feedReaction.preferredActions.filter(n => n !== chosen.name) : feedReaction.preferredActions
      const fallback = findPreferredClip(shape, fbNames)
      if (!fallback || !host.playLocal(shape, fallback, false)) state.pendingFollowUpAction = undefined
    }
    host.report({ type: 'feeding', generation: boundGeneration, treat }); syncInput()
  }

  on(dom.dockFeed, 'click', (event) => {
    const shape = state.current
    if (!valid() || shape?.appearance.generation !== boundGeneration || shape.sleep !== 'awake') return
    audioCtrl.unlockAudioOnGesture()
    if (hasMultiTreatCatalog(shape.appearance.catalog.actions)) {
      cancelFeedTrayTimer()
      const justHoverOpened = !dom.feedTray.hidden && performance.now() - session.feedTrayOpenedByHoverAt <= 500
      session.feedTrayOpenedByHoverAt = Number.NEGATIVE_INFINITY
      dom.feedTray.hidden = justHoverOpened ? false : !dom.feedTray.hidden
      menuCtrl.closeMenu(); host.syncEdgePeekSuppression(); syncInput(); return
    }
    if (!selectPreferredFeedingActions(shape.appearance.catalog.actions).some(a => !shape.failedLocals.has(a.name))) return
    performTreatFeeding('meal', event)
  })
  on(dom.feedTray, 'click', (event) => {
    if (!valid() || !(event.target instanceof view.HTMLElement)) return
    const treat = event.target.closest<HTMLButtonElement>('[data-pet-feed-treat]')?.dataset.petFeedTreat
    if (treat !== 'meal' && treat !== 'drink' && treat !== 'token') return
    audioCtrl.unlockAudioOnGesture()
    performTreatFeeding(treat, event)
  })
  on(dom.dockTalk, 'click', () => {
    if (!valid() || state.current?.appearance.generation !== boundGeneration || state.current.sleep !== 'awake') return
    audioCtrl.unlockAudioOnGesture(); menuCtrl.closeMenu(); closeFeedTray()
    if (!bubbleTimer.isInteractiveLock()) setStatus('我想想跟你说什么好…', 5000)
    host.report({ type: 'bubble-action', generation: boundGeneration, actionId: 'spark-chat' })
  })
  on(dom.dockSleep, 'click', () => {
    const shape = state.current
    if (!valid() || shape?.appearance.generation !== boundGeneration) return
    audioCtrl.unlockAudioOnGesture(); const goingToSleep = shape.sleep === 'awake'; toggleSleep(shape)
    if (!bubbleTimer.isInteractiveLock()) setStatus(goingToSleep ? '先眯一会儿，有事随时戳醒我～' : '伸个大懒腰～精神回来啦！', 3000)
    syncInput()
  })
  on(dom.dockAction, 'click', () => {
    const shape = state.current
    if (!valid() || shape?.appearance.generation !== boundGeneration || shape.sleep !== 'awake') return
    audioCtrl.unlockAudioOnGesture()
    const stationary = shape.appearance.catalog.actions.filter(a => (
      a.role === 'action' && a.pool !== 'sleep' && a.pool !== 'drag' && a.pool !== 'move'
      && a.pool !== 'turn' && a.pool !== 'event' && !NEGATIVE_DOCK_ACTION_RE.test(a.name) && !shape.failedLocals.has(a.name)
    ))
    const mirrorSafe = stationary.filter(a => shape.facing === 'left' || a.noMirror !== true)
    const candidates = mirrorSafe.length > 0 ? mirrorSafe : stationary
    if (candidates.length === 0) return
    const recent = new Set(choreography.recentNames()), filtered = candidates.filter(a => !recent.has(a.name))
    const pool = filtered.length > 0 ? filtered : candidates
    const picked = pool[Math.min(pool.length - 1, Math.floor(Math.random() * pool.length))]
    if (picked === undefined) return
    menuCtrl.closeMenu(); host.cancelHostCommands(shape); motionRunner.stopMotion(shape)
    if (!host.playLocal(shape, picked, false)) host.resumeWork(shape)
    else {
      const cue = tactileReactions.describeActionReaction(picked.name), m = layoutCtrl.getAnchorMetrics()
      stageFx.pulseMoodEmote(cue.emote, m.centerX + m.width * 0.22, Math.max(18, m.centerY - m.height * 0.3))
      if (!bubbleTimer.isInteractiveLock()) setStatus(cue.line, 3000)
    }
  })

  on(dom.hangup, 'click', () => { audioCtrl.unlockAudioOnGesture(); hangupVoiceCall() })
  on(dom.mute, 'click', () => {
    if (!valid()) return
    audioCtrl.unlockAudioOnGesture(); host.report({ type: 'call-control', generation: boundGeneration, action: 'mute' })
  })
  on(dom.interrupt, 'click', () => {
    if (!valid()) return
    audioCtrl.unlockAudioOnGesture(); dom.callState.textContent = '正在打断…'
    host.report({ type: 'call-control', generation: boundGeneration, action: 'interrupt' })
  })
}

function bindComposerAndFileHandlers({ host, boundGeneration, session, actions }: InteractionContext): void {
  const { document: doc, view, api, dom, state, hooks, choreography, stageFx, bubbleView, chatOverlay, layoutCtrl, audioCtrl, on } = host
  const { valid, syncInput, wakeAndEatFiles, sendDropFiles } = actions
  const { setStatus } = bubbleView

  on(dom.plus, 'click', (event) => { event.stopPropagation(); if (valid()) dom.filePicker.click() })
  on(dom.filePicker, 'change', () => {
    if (!valid()) return
    const picked = Array.from(dom.filePicker.files ?? []); dom.filePicker.value = ''
    if (picked.length === 0) return
    const existing = new Set(state.stagedFiles.map(file => petFileDedupKey(file, api.getPathForFile)))
    for (const file of picked) {
      if (state.stagedFiles.length >= 8) break
      const key = petFileDedupKey(file, api.getPathForFile)
      if (!existing.has(key)) { existing.add(key); state.stagedFiles.push(file) }
    }
    host.renderStagedFiles(); dom.input.focus(); syncInput()
  })

  on(dom.stagedFilesBar, 'pointerdown', stopProp)
  on(dom.stagedFilesBar, 'click', (event) => {
    event.stopPropagation()
    if (!valid() || !(event.target instanceof view.HTMLElement)) return
    const removeIdxRaw = event.target.closest<HTMLButtonElement>('[data-pet-remove-staged]')?.dataset.petRemoveStaged
    if (removeIdxRaw !== undefined) {
      const idx = Number(removeIdxRaw)
      if (Number.isInteger(idx) && idx >= 0 && idx < state.stagedFiles.length) {
        state.stagedFiles.splice(idx, 1); host.renderStagedFiles(); syncInput()
      }
      return
    }
    const nextMode = event.target.closest<HTMLButtonElement>('[data-pet-staged-mode]')?.dataset.petStagedMode
    if (nextMode === 'ask' || nextMode === 'kb' || nextMode === 'organize') {
      state.stagedFileMode = nextMode; host.renderStagedFiles(); syncInput()
    }
  })

  on(dom.input, 'input', () => {
    if (state.pendingInput !== undefined && dom.input.value !== state.pendingInput.text) state.pendingInput = undefined
  })

  on(dom.failedInputs, 'click', (event) => {
    if (!valid() || !(event.target instanceof view.HTMLElement)) return
    const removeId = event.target.closest<HTMLButtonElement>('[data-pet-remove-input]')?.dataset.petRemoveInput
    if (removeId !== undefined) {
      const removed = state.chatInputs.get(removeId)
      if (removed?.failed) {
        if (removed.timer !== undefined) clearTimeout(removed.timer)
        state.chatInputs.delete(removeId)
        if (state.pendingInput?.requestId === removeId) state.pendingInput = undefined
        host.renderFailedInputs()
      }
      return
    }
    const requestId = event.target.closest<HTMLButtonElement>('[data-pet-recover-input]')?.dataset.petRecoverInput
    const item = requestId === undefined ? undefined : state.chatInputs.get(requestId)
    if (requestId === undefined || !item?.failed) return
    if (dom.input.value !== '') { setStatus('请先发送或清空当前草稿，再恢复失败消息。', 6000); return }
    state.pendingInput = { text: item.text, requestId }
    dom.input.value = item.text; dom.input.focus()
  })

  on(dom.composer, 'submit', (event) => {
    event.preventDefault()
    if (!valid() || session.composing) return
    const text = dom.input.value.trim()
    if (text.length > 4096 || (text.length > 0 && hasControlCharacter(text))) { setStatus('消息须为 1–4096 个字符。', 6000); return }
    if (state.stagedFiles.length > 0) {
      audioCtrl.unlockAudioOnGesture()
      const filesToSend = state.stagedFiles.slice(0, 8), selectedMode = state.stagedFileMode
      const fileNames = filesToSend.map((f, idx) => f.name || `文件 ${String(idx + 1)}`)
      host.clearStagedFiles()
      if (selectedMode === 'organize') {
        chatOverlay.setPending(false); host.syncLivingRigState(); syncInput()
        setStatus('正在帮你收纳整理文件…', 6000)
        void (async () => {
          const extracted = await extractPetFilesPayload(filesToSend, doc, view, api.getPathForFile, 'organize')
          if (state.disposed || state.generation !== boundGeneration) return
          if (extracted.paths.length === 0) { setStatus('请附带本地文件后再让我帮你收纳整理哦~', 5000); return }
          sendDropFiles({ type: 'drop-files', generation: boundGeneration, paths: extracted.paths, mode: 'organize' },
            false, '附带文件整理发送失败，请检查文件是否可读后重试~')
        })()
        return
      }
      dom.input.value = ''; state.voiceTranscriptPending = false
      chatOverlay.pushChatTurn('user', text || (selectedMode === 'kb' ? '存入知识库' : '帮我看看这些文件'), fileNames)
      chatOverlay.setPending(true); host.syncLivingRigState(); syncInput()
      wakeAndEatFiles(state.current, true, false)
      setStatus(filesToSend.some(isGiftMediaFile) ? '嗷呜~ 正在抽帧品尝你附带的画面…' : '嗷呜~ 正在阅读你附带的文件…', 8000)
      void (async () => {
        const extracted = await extractPetFilesPayload(filesToSend, doc, view, api.getPathForFile, selectedMode)
        if (state.disposed || state.generation !== boundGeneration) return
        const combinedInlineText = text.length > 0
          ? (extracted.inlineText ? `${text}\n\n${extracted.inlineText}`.slice(0, 8000) : text) : extracted.inlineText
        if (extracted.paths.length === 0 && extracted.inlineImages.length === 0 && combinedInlineText === undefined) {
          chatOverlay.setPending(false); setStatus('没有读到可用的文件内容哦~', 5000); return
        }
        sendDropFiles(pickDefined({
          type: 'drop-files' as const, generation: boundGeneration, paths: extracted.paths,
          inlineImages: extracted.inlineImages.length > 0 ? extracted.inlineImages : undefined,
          inlineText: combinedInlineText, mode: selectedMode,
        }), true, '附带文件发送失败，请检查文件是否可读后重试~')
      })()
      return
    }
    if (!text) { setStatus('消息须为 1–4096 个字符。', 6000); return }
    audioCtrl.unlockAudioOnGesture()
    const requestId = state.pendingInput?.text === text ? state.pendingInput.requestId : view.crypto.randomUUID()
    if (!state.chatInputs.has(requestId) && state.chatInputs.size >= 20) {
      setStatus('待处理消息已满，请先处理发送失败的消息。', 6000); return
    }
    const previous = state.chatInputs.get(requestId)
    if (previous !== undefined && previous.attempts.size >= 128) {
      setStatus('此消息重试次数已达上限，请处理未确认消息。', 6000); return
    }
    if (previous?.timer !== undefined) clearTimeout(previous.timer)
    state.pendingInput = { text, requestId }
    const attemptId = view.crypto.randomUUID()
    const item = {
      text, failed: false, unconfirmed: false, attemptId, attempts: new Set([...(previous?.attempts ?? []), attemptId]),
      timer: undefined as ReturnType<typeof setTimeout> | undefined,
    }
    state.chatInputs.set(requestId, item)
    const markUnconfirmed = (): void => {
      if (!valid() || state.chatInputs.get(requestId) !== item || item.failed) return
      if (item.timer !== undefined) clearTimeout(item.timer)
      item.timer = undefined; item.failed = true; item.unconfirmed = true
      host.renderFailedInputs(); setStatus('发送未确认，可在聊天中恢复或移除。', 6000)
      if (state.pendingInput?.requestId === requestId && dom.input.value === '') {
        dom.composer.hidden = false; host.renderStagedFiles(); chatOverlay.renderChatLog(); host.syncLivingRigState()
        dom.input.value = item.text; dom.input.focus(); hooks.requestInputSync()
      }
    }
    item.timer = setTimeout(markUnconfirmed, 120_000)
    host.renderFailedInputs(); chatOverlay.pushChatTurn('user', text)
    state.voiceTranscriptPending = false; chatOverlay.setPending(true); setStatus('正在想…', 8000)
    const shape = state.current
    if (shape && shape.appearance.generation === boundGeneration && shape.sleep === 'awake'
      && shape.motion === undefined && !shape.callSpeaking && shape.commands.size === 0) {
      const thinkClip = choreography.chooseNoticeCueClip(
        shape.appearance.catalog.actions, shape.failedLocals, shape.facing, 'think', state.companionState, Date.now(),
      )
      if (thinkClip !== undefined) host.playLocal(shape, thinkClip, false)
      const m = layoutCtrl.getAnchorMetrics()
      stageFx.pulseMoodEmote('note', m.centerX + m.width * 0.18, Math.max(18, m.centerY - m.height * 0.32))
    }
    void api.report({ type: 'input-request', generation: boundGeneration, text, requestId, attemptId }).catch(() => { markUnconfirmed() })
    dom.input.value = ''; actions.closeComposer()
  })
}

/** 为指定渲染代际绑定所有 DOM 交互事件、拖放浮层、触觉反应、语音控制与输入区域同步。 */
export function bindPetDocumentInteractions(host: PetInteractionsHost, boundGeneration: number): void {
  const {
    document: doc, view, container, api, dom, state, hooks,
    affect, livingRig, stageFx, bubbleTimer, bubbleView, chatOverlay, menuCtrl,
    motionRunner, layoutCtrl, audioCtrl, on, addBindingCleanup,
  } = host
  const { setStatus } = bubbleView

  host.clearBindings()
  const session: InteractionSession = {
    interactive: false, bodyHovered: false, dockHovered: false, feedTrayHovered: false,
    feedTrayOpenedByHoverAt: Number.NEGATIVE_INFINITY,
    feedTrayTimer: undefined, pttHoldTimer: undefined, pttActive: false, pttPointerId: undefined,
    suppressNextCallClick: false, headStrokeAccumPx: 0, headStrokeLastX: undefined, headStrokeLastAt: 0,
    headStrokeMidCueFired: false, lastHeadSootheUiAt: Number.NEGATIVE_INFINITY, keyboardFocus: false,
    composing: false, dockTimer: undefined, dragPointer: undefined, lastApproachPulseAt: Number.NEGATIVE_INFINITY,
  }

  const cancelDockTimer = (): void => {
    if (session.dockTimer !== undefined) { clearTimeout(session.dockTimer); session.dockTimer = undefined }
  }
  const cancelFeedTrayTimer = (): void => {
    if (session.feedTrayTimer !== undefined) { clearTimeout(session.feedTrayTimer); session.feedTrayTimer = undefined }
  }
  const closeFeedTray = (): void => {
    cancelFeedTrayTimer(); session.feedTrayHovered = false
    session.feedTrayOpenedByHoverAt = Number.NEGATIVE_INFINITY; dom.feedTray.hidden = true
  }
  const valid = (): boolean => !state.disposed && state.generation === boundGeneration
  const dragMotion = () => motionRunner.dragMotion()
  const clearIdleInteractive = (): boolean => {
    if (dragMotion() !== undefined || session.bodyHovered || session.dockHovered
      || session.feedTrayHovered || state.statusHovered || dom.menu.open) return false
    session.interactive = false; return true
  }

  const endPttHold = (emitReport: boolean, clearSuppressClick = false): void => {
    if (session.pttHoldTimer !== undefined) { clearTimeout(session.pttHoldTimer); session.pttHoldTimer = undefined }
    if (clearSuppressClick) session.suppressNextCallClick = false
    const wasActive = session.pttActive; session.pttActive = false
    const pointerId = session.pttPointerId; session.pttPointerId = undefined
    if (pointerId !== undefined && typeof dom.call.hasPointerCapture === 'function' && dom.call.hasPointerCapture(pointerId)) {
      runPetClientBestEffort('call-release-pointer-capture', () => { dom.call.releasePointerCapture(pointerId) })
    }
    if (!wasActive) return
    state.dockPttActive = false; dom.call.classList.remove('is-ptt-active')
    if (emitReport && valid()) {
      host.report({ type: 'ptt-voice', generation: boundGeneration, active: false })
      if (!bubbleTimer.isInteractiveLock() && !state.pttFailureNoticeActive) setStatus('已松开对讲，正在处理…', 3000)
    }
  }

  let syncInput: (focusComposer?: boolean) => void = () => {}
  const wakeAndEatFiles = (shape: Shape | undefined, playEat: boolean, withFeedingAffect: boolean): void => {
    if (!shape || shape.appearance.generation !== boundGeneration) return
    if (shape.sleep !== 'awake') { shape.softSleeping = false; host.setSleepPhase(shape, 'awake'); host.stopAmbient(shape) }
    let playedEat = false
    if (playEat) {
      const eatClip = findPreferredClip(shape, ['吃饭·碗饭', '吃饭团', '吃白饭'])
        ?? selectPreferredFeedingActions(shape.appearance.catalog.actions)[0]
      if (eatClip !== undefined) {
        host.cancelHostCommands(shape); motionRunner.stopMotion(shape); playedEat = host.playLocal(shape, eatClip, false)
      }
      if (withFeedingAffect) { host.clearNegativeChatAffect(); affect.onFeeding('meal') }
    }
    if (!playedEat && shape.sleep === 'awake') { host.stopAmbient(shape); host.resumeWork(shape) }
    if (withFeedingAffect) { host.syncFacingWithPrimarySide(shape); host.syncLivingRigState() }
  }
  const sendDropFiles = (
    payload: Extract<PetDesktopEvent, { type: 'drop-files' }>, clearPendingOnError: boolean, errorText: string,
  ): void => {
    void api.report(payload).catch((error: unknown) => {
      console.warn('[avenlo-pet] drop-files report rejected:', error instanceof Error ? error.message : String(error))
      if (!state.disposed && state.generation === payload.generation) {
        if (clearPendingOnError) chatOverlay.setPending(false)
        setStatus(errorText, 6000); syncInput()
      }
    })
  }

  const dropCtrl = createPetDocumentDropController({
    document: doc, view, container, dom, state, boundGeneration, valid,
    getPathForFile: file => api.getPathForFile?.(file) ?? '', resolvePetName: host.resolvePetName,
    isInteractiveLock: () => bubbleTimer.isInteractiveLock(), setStatus,
    cancelHostCommands: host.cancelHostCommands, stopMoveOnly: motionRunner.stopMoveOnly,
    stopAmbient: host.stopAmbient, playLocal: host.playLocal, resumeWork: host.resumeWork, wakeAndEatFiles,
    pushUserChatTurn: (text, files) => { chatOverlay.pushChatTurn('user', text, files) },
    setChatPending: (pending) => { chatOverlay.setPending(pending) },
    sendDropFiles, syncInput: () => { syncInput() },
  })

  hooks.resetDock = () => {
    cancelDockTimer(); closeFeedTray(); session.dockHovered = false; session.bodyHovered = false; dom.dock.classList.remove('is-visible')
  }
  addBindingCleanup(() => {
    cancelDockTimer(); closeFeedTray(); dropCtrl.clearDropOverlay(); endPttHold(false); dom.dock.classList.remove('is-visible')
  })
  const isInputHidden = (): boolean => Boolean(container.hidden) || container.dataset.panicHidden === 'true'
  const sendEmptyInput = (emptyRects: boolean): void => {
    const empty = { interactive: false, dragging: false, menuOpen: false, ...(emptyRects ? { rects: [] } : {}) }
    host.native(api.input(boundGeneration, empty), boundGeneration)
  }
  syncInput = (focusComposer): void => {
    if (!valid()) return
    host.syncEdgePeekSuppression()
    if (isInputHidden()) { cancelDockTimer(); sendEmptyInput(true); return }
    const holdDock = session.bodyHovered || session.dockHovered || session.feedTrayHovered || dom.menu.open
      || !dom.composer.hidden || !dom.callPanel.hidden || session.pttActive
      || (session.keyboardFocus && (dom.dock.contains(doc.activeElement) || dom.feedTray.contains(doc.activeElement)))
    if (holdDock) cancelDockTimer()
    else if (dom.dock.classList.contains('is-visible') && session.dockTimer === undefined) {
      session.dockTimer = setTimeout(() => {
        session.dockTimer = undefined; if (!valid()) return
        closeFeedTray(); dom.dock.classList.remove('is-visible'); syncInput()
      }, 2000)
    }
    const dragging = dragMotion()?.dragging === true
    if (dragging && !dom.menu.open && dom.composer.hidden && state.todoPanel === undefined && state.historyPanel === undefined) {
      host.native(api.input(boundGeneration, { interactive: true, dragging: true, menuOpen: false }), boundGeneration); return
    }
    layoutCtrl.layoutStatus()
    const { rects, body: bodyRect } = layoutCtrl.collectInputHitRegions({
      holdDock, isExternalDragging: dropCtrl.isExternalDragging(), skipBodyMeasure: dragMotion() !== undefined,
    })
    const pttCapturing = session.pttActive || session.pttHoldTimer !== undefined || state.chipPttCapturing
    const inputPromise = api.input(boundGeneration, pickDefined({
      interactive: session.interactive || dropCtrl.isExternalDragging() || pttCapturing, dragging, menuOpen: dom.menu.open,
      panelOpen: !dom.composer.hidden || state.todoPanel !== undefined || state.historyPanel !== undefined ? true : undefined,
      rects: pttCapturing ? undefined : rects, body: pttCapturing ? undefined : bodyRect, overlayRects: menuCtrl.getKeepAliveRects(),
    }))
    const next = focusComposer ? inputPromise.then(() => { if (valid() && !dom.composer.hidden) dom.input.focus() }) : inputPromise
    host.native(next, boundGeneration)
  }
  const hideComposerState = (): void => {
    if (!dom.composer.hidden) session.composing = false
    dom.composer.hidden = true; dom.callPanel.hidden = !state.callRequested
    host.renderStagedFiles(); chatOverlay.renderChatLog(); host.syncLivingRigState()
  }
  const closeComposer = (): void => { hideComposerState(); syncInput() }
  hooks.closeComposerFromOverlay = closeComposer
  const closeOverlays = (): void => {
    session.composing = false; menuCtrl.closeMenu(); closeComposer(); host.closeTodo(); host.closeHistory()
  }

  const showHistory = (): void => {
    mountPetBubbleHistoryOverlay({
      document: doc, view, valid, anchor: dom.anchor, composerHidden: Boolean(dom.composer.hidden), state,
      bubbleView, closeHistory: host.closeHistory, closeTodo: host.closeTodo, hideComposerState,
      closeMenu: menuCtrl.closeMenu, renderMenuActions: menuCtrl.renderActions,
      layoutPanel: layoutCtrl.layoutTodoPanel, syncInput,
    })
  }

  const showTodo = (): void => {
    host.closeTodo(); host.closeHistory()
    state.todoPanel = createPetTodoPanel({
      list: () => host.requestTodo({ action: 'list' }), add: draft => host.requestTodo({ action: 'add', ...draft }),
      update: (id, patch, expectedUpdatedAt) => host.requestTodo({ action: 'update', id, patch, expectedUpdatedAt }),
      remove: (id, expectedUpdatedAt) => host.requestTodo({ action: 'remove', id, expectedUpdatedAt }),
    })
    dom.anchor.append(state.todoPanel.el)
    if (!dom.composer.hidden) hideComposerState()
    menuCtrl.closeMenu()
    const panel = state.todoPanel.el
    const layoutTodo = (): void => { if (valid() && state.todoPanel?.el === panel) { layoutCtrl.layoutTodoPanel(panel); syncInput() } }
    if (typeof view.ResizeObserver === 'function') { state.todoObserver = new view.ResizeObserver(layoutTodo); state.todoObserver.observe(panel) }
    layoutTodo()
    void state.todoPanel.refresh().catch((error: unknown) => {
      console.debug('[avenlo-pet] todo panel refresh failed:', error instanceof Error ? error.message : error)
    }).finally(() => { if (valid()) syncInput() })
    syncInput()
  }

  const showChat = (draft?: string): void => {
    closeFeedTray(); host.closeHistory(); dom.composer.hidden = false; dom.callPanel.hidden = true
    if (draft !== undefined && draft.trim().length > 0) {
      dom.input.value = draft
      runPetClientBestEffort('chat-selection-range', () => { dom.input.setSelectionRange(draft.length, draft.length) })
    }
    host.renderStagedFiles(); chatOverlay.renderChatLog(); menuCtrl.closeMenu()
    livingRig.pulsePresence(0.85); host.syncLivingRigState(); dom.input.focus(); syncInput(true)
  }
  hooks.openComposerFromBubble = showChat

  const toggleSleep = (shape: Shape): void => { host.startSleep(shape); menuCtrl.renderActions(); menuCtrl.closeMenu() }
  hooks.menuToggleSleep = () => { if (state.current !== undefined) toggleSleep(state.current) }
  hooks.menuShowTodo = () => { if (state.current !== undefined) showTodo() }
  hooks.menuShowHistory = showHistory
  hooks.menuResetHome = () => { if (state.current !== undefined) { motionRunner.returnHome(state.current); menuCtrl.closeMenu() } }
  hooks.requestInputSync = syncInput
  const frontObserver = new view.MutationObserver(() => {
    if (valid() && dragMotion() === undefined) { layoutCtrl.updateBodyHit(); syncInput() }
  })
  frontObserver.observe(dom.stage, { subtree: true, attributes: true, attributeFilter: ['class'] })
  addBindingCleanup(() => { frontObserver.disconnect() })
  hooks.cancelTransientOverlay = (includePanel) => {
    host.closeScorePopup()
    if (includePanel === true) closeOverlays(); else menuCtrl.closeMenu()
    clearIdleInteractive(); syncInput()
  }

  hooks.releaseInput = (preserveDockDelay) => {
    const pointerId = session.dragPointer; session.dragPointer = undefined
    endPttHold(true, true); dropCtrl.clearDropOverlay(); closeFeedTray()
    if (state.current?.motion?.kind === 'drag') motionRunner.stopMotion(state.current)
    session.interactive = false; state.statusHovered = false; session.bodyHovered = false; session.dockHovered = false
    hooks.syncBubbleHover(); state.hoverPillVisible = false; host.syncStatusPill(); session.keyboardFocus = false
    if (!preserveDockDelay) { cancelDockTimer(); dom.dock.classList.remove('is-visible') }
    host.closeScorePopup()
    if (preserveDockDelay) menuCtrl.closeMenu(); else closeOverlays()
    menuCtrl.clearStackOnly()
    if (pointerId !== undefined && typeof dom.body.hasPointerCapture === 'function' && dom.body.hasPointerCapture(pointerId)) {
      dom.body.releasePointerCapture(pointerId)
    }
    if (preserveDockDelay && !isInputHidden()) syncInput()
    else sendEmptyInput(isInputHidden())
  }
  hooks.syncBubbleHover = (): void => {
    const hoveredAny = state.statusHovered || session.bodyHovered || session.dockHovered
    if (hoveredAny) { bubbleTimer.setHovered(true, false); dom.status.dataset.bubblePaused = 'true'; return }
    bubbleTimer.setHovered(false, dom.status.classList.contains('is-on'))
    if (bubbleTimer.isSpeakingHold() || state.current?.callSpeaking === true) dom.status.dataset.bubblePaused = 'true'
    else delete dom.status.dataset.bubblePaused
  }
  const isComposerEditing = (): boolean => !dom.composer.hidden && (
    session.composing || dom.input.value.trim().length > 0 || state.stagedFiles.length > 0 || view.document.activeElement === dom.input
  )
  const finishDrag = (s: Shape, cancelled: boolean): void => {
    motionRunner.finishDrag(s, cancelled, () => { session.dragPointer = undefined })
  }
  const cancelRelease = (): void => { if (valid() && state.current) finishDrag(state.current, true) }
  hooks.cancelDrag = cancelRelease
  const startVoiceCall = (): void => {
    if (!valid()) return
    audioCtrl.stopVoice(); closeComposer(); menuCtrl.closeMenu(); state.callRequested = true
    dom.callPanel.hidden = false; dom.composer.hidden = true; chatOverlay.renderChatLog(); dom.callState.textContent = '正在接通…'
    host.report({ type: 'call-request', generation: boundGeneration, requestId: view.crypto.randomUUID() }); syncInput()
  }
  const hangupVoiceCall = (): void => {
    if (!valid()) return
    menuCtrl.closeMenu(); dom.callState.textContent = '正在挂断…'
    host.report({ type: 'call-control', generation: boundGeneration, action: 'hangup' }); syncInput()
  }
  hooks.menuToggleCall = () => { if (state.callRequested) hangupVoiceCall(); else startVoiceCall() }
  const setZoneHover = (zone: 'body' | 'dock', hovered: boolean): void => {
    if (!valid()) return
    const wasBody = session.bodyHovered
    if (zone === 'body') session.bodyHovered = hovered; else session.dockHovered = hovered
    state.hoverPillVisible = session.bodyHovered || session.dockHovered
    if (hovered) {
      dom.dock.classList.add('is-visible'); session.interactive = true
      if (zone === 'body' && !wasBody && state.current?.sleep === 'awake' && state.current.motion === undefined) {
        const nowApproach = Date.now()
        if (nowApproach - session.lastApproachPulseAt >= 6_000) {
          const longAway = session.lastApproachPulseAt > 0 && nowApproach - session.lastApproachPulseAt >= 30_000
          session.lastApproachPulseAt = nowApproach; livingRig.pulsePresence(0.95)
          if (longAway && !isCompanionSilent(state.companionState)) {
            const m = layoutCtrl.getAnchorMetrics()
            stageFx.pulseMoodEmote('sparkle', m.centerX + m.width * 0.18, Math.max(18, m.centerY - m.height * 0.34))
          }
        }
      }
    } else clearIdleInteractive()
    hooks.syncBubbleHover(); host.syncStatusPill(); syncInput()
  }
  const ensureBodyHover = (): void => { if (valid() && (!session.bodyHovered || !dom.dock.classList.contains('is-visible'))) setZoneHover('body', true) }
  const revealDock = (): void => {
    if (!valid()) return
    const hadTimer = session.dockTimer !== undefined, wasVisible = dom.dock.classList.contains('is-visible')
    cancelDockTimer(); dom.dock.classList.add('is-visible')
    if (!wasVisible || hadTimer || !session.bodyHovered) syncInput()
  }
  const sharedActions: SharedInteractionActions = {
    valid, syncInput, clearIdleInteractive, setZoneHover, ensureBodyHover, revealDock, closeFeedTray, cancelFeedTrayTimer,
    endPttHold, closeComposer, closeOverlays, showTodo, showChat, toggleSleep, isComposerEditing, finishDrag, cancelRelease,
    startVoiceCall, hangupVoiceCall, wakeAndEatFiles, sendDropFiles,
  }
  const ctx: InteractionContext = { host, boundGeneration, session, actions: sharedActions }
  bindHoverAndOverlayHandlers(ctx)
  bindPointerDragAndTactileHandlers(ctx); menuCtrl.bind(on, boundGeneration); dropCtrl.bind(on)
  bindDockFeedAndVoiceHandlers(ctx)
  bindComposerAndFileHandlers(ctx)
}
