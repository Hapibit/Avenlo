/**
 * Per-generation user interaction bindings extracted from `pet-document.ts`:
 * hover/focus/overlay lifecycle, pointer drag/catch-score/gaze/tactile reactions,
 * voice call & PTT controls, feed tray & dock quick actions, external file drops,
 * and composer staged-file/text submission.
 */
import type { PetActionMeta } from '@deepseek-ai/dsh-avenlo-pet/types'
import type {
  PetDesktopEvent,
  PetFeedingTreat,
  PetGestureKind,
  PetRendererApi,
  PetTodoItem,
  PetTodoRequest,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'
import {
  chooseClick,
  selectFeedingActionsForTreat,
  selectPreferredFeedingActions,
} from '@deepseek-ai/dsh-client-ui-avenlo-pet/src/client/schedule.ts'
import type { createPetActionChoreographer } from './pet-action-choreography.ts'
import type { createPetAffect, PetAffectReaction } from './pet-affect.ts'
import { computeBubbleTtlMs, type createPetBubbleTimerController } from './pet-bubble-controller.ts'
import type { createPetBubbleViewController } from './pet-bubble-view.ts'
import type { createPetChatOverlayController } from './pet-chat-overlay.ts'
import type { createPetContextMenuController } from './pet-context-menu.ts'
import {
  createPetDropFilesController,
  extractPetFilesPayload,
  isGiftMediaFile,
} from './pet-drop-files.ts'
import type { createPetEdgePeekController } from './pet-edge-peek.ts'
import type { createPetLivingRig } from './pet-living-rig.ts'
import type { createPetMotionRunner } from './pet-motion-runner.ts'
import {
  SCORE_MIN_SPEED,
  clickScore,
  indexAtPoint,
  mountScorePopup,
  nearestIndex,
  spawnScoreBurst,
} from './pet-motion/index.ts'
import type { mountPetStageFx } from './pet-stage-fx.ts'
import type { createPetTactileReactionHelper } from './pet-tactile-reactions.ts'
import { createPetTodoPanel } from './pet-todo.ts'
import type { PetAudioController, PetHeartPulseManager } from './pet-document-dom.ts'
import type { PetLayoutController } from './pet-document-layout.ts'
import {
  findPreferredClip,
  hasControlCharacter,
  hasMultiTreatCatalog,
  isCompanionSilent,
  isLateOrNapNow,
  requireItem,
  type PetDocumentDom,
  type PetDocumentState,
  type PetListenerRegistrar,
  type Shape,
} from './pet-document-types.ts'

/** 每代绑定向主文档暴露的可重绑生命周期钩子集合。 */
export interface PetDocumentInteractionHooks {
  resetDock: () => void
  requestInputSync: () => void
  openComposerFromBubble: (draft?: string) => void
  closeComposerFromOverlay: () => void
  menuToggleSleep: () => void
  menuShowTodo: () => void
  menuResetHome: () => void
  menuToggleCall: () => void
  cancelTransientOverlay: () => void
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
  readonly requestTodo: (request: PetTodoRequest) => Promise<readonly PetTodoItem[]>
  readonly renderStagedFiles: () => void
  readonly clearStagedFiles: () => void
  readonly renderFailedInputs: () => void
  readonly syncLivingRigState: () => void
  readonly syncStatusPill: () => void
  readonly syncEdgePeekSuppression: () => void
  readonly syncFacingWithPrimarySide: (shape: Shape | undefined) => void
  readonly applyAffectReaction: (
    shape: Shape,
    reaction: PetAffectReaction,
    originX?: number,
    originY?: number,
    options?: { readonly skipClip?: boolean },
  ) => boolean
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
  readonly syncInput: () => void
  readonly closeFeedTray: () => void
  readonly cancelFeedTrayTimer: () => void
  readonly endPttHold: (emitReport: boolean) => void
  readonly closeComposer: () => void
  readonly closeOverlays: () => void
  readonly showTodo: (shape: Shape) => void
  readonly showChat: (draft?: string) => void
  readonly toggleSleep: (shape: Shape) => void
  readonly isComposerEditing: () => boolean
  readonly finishDrag: (shape: Shape, cancelled: boolean) => void
  readonly cancelRelease: () => void
  readonly startVoiceCall: () => void
  readonly hangupVoiceCall: () => void
}

function bindHoverAndOverlayHandlers(
  host: PetInteractionsHost,
  boundGeneration: number,
  session: InteractionSession,
  actions: SharedInteractionActions,
): void {
  const {
    document: doc, view, container, dom, state, hooks,
    livingRig, stageFx, bubbleView, menuCtrl, motionRunner, layoutCtrl, audioCtrl, on,
  } = host
  const { valid, syncInput, closeComposer, closeOverlays, showTodo, showChat, toggleSleep, isComposerEditing, cancelRelease } = actions
  const dragMotion = () => motionRunner.dragMotion()

  on(dom.body, 'pointerenter', () => {
    if (!valid()) return
    const wasHovered = session.bodyHovered
    session.bodyHovered = true
    state.hoverPillVisible = true
    dom.dock.classList.add('is-visible')
    session.interactive = true
    if (!wasHovered && state.current?.sleep === 'awake' && state.current.motion === undefined) {
      const nowApproach = Date.now()
      if (nowApproach - session.lastApproachPulseAt >= 6_000) {
        const longAway = session.lastApproachPulseAt > 0 && nowApproach - session.lastApproachPulseAt >= 30_000
        session.lastApproachPulseAt = nowApproach
        livingRig.pulsePresence(0.95)
        if (longAway && !isCompanionSilent(state.companionState)) {
          const metrics = layoutCtrl.getAnchorMetrics()
          stageFx.pulseMoodEmote('sparkle', metrics.centerX + metrics.width * 0.18, Math.max(18, metrics.centerY - metrics.height * 0.34))
        }
      }
    }
    hooks.syncBubbleHover()
    host.syncStatusPill()
    syncInput()
  })

  on(dom.body, 'pointerleave', () => {
    if (!valid()) return
    session.bodyHovered = false
    state.hoverPillVisible = session.dockHovered
    hooks.syncBubbleHover()
    host.syncStatusPill()
    if (dragMotion() === undefined) {
      session.interactive = false
      syncInput()
    }
  })

  on(dom.dock, 'pointerenter', () => {
    if (!valid()) return
    session.dockHovered = true
    state.hoverPillVisible = true
    dom.dock.classList.add('is-visible')
    session.interactive = true
    hooks.syncBubbleHover()
    host.syncStatusPill()
    syncInput()
  })

  on(dom.dock, 'pointerleave', () => {
    if (!valid()) return
    session.dockHovered = false
    state.hoverPillVisible = session.bodyHovered
    hooks.syncBubbleHover()
    host.syncStatusPill()
    if (dragMotion() === undefined) session.interactive = false
    syncInput()
  })

  on(dom.status, 'pointerdown', (event) => { event.stopPropagation() })
  on(dom.status, 'click', (event) => { event.stopPropagation() })
  on(dom.status, 'pointerenter', () => {
    if (!valid()) return
    state.statusHovered = true
    hooks.syncBubbleHover()
    if (dom.status.classList.contains('has-actions') || dom.status.classList.contains('is-scrollable')) {
      session.interactive = true
      syncInput()
    }
  })
  on(dom.status, 'pointerleave', () => {
    if (!valid()) return
    state.statusHovered = false
    hooks.syncBubbleHover()
    if (dragMotion() === undefined && !session.bodyHovered && !session.dockHovered && !dom.menu.open) {
      session.interactive = false
      syncInput()
    }
  })

  on(doc, 'pointerdown', () => {
    if (valid()) {
      session.keyboardFocus = false
      syncInput()
    }
  })
  on(doc, 'keydown', (event) => {
    if (valid() && event instanceof view.KeyboardEvent && event.key === 'Tab') {
      session.keyboardFocus = true
      if (dom.dock.contains(doc.activeElement)) dom.dock.classList.add('is-visible')
      syncInput()
    }
  })
  on(dom.dock, 'focusin', () => {
    if (valid()) {
      if (session.keyboardFocus) dom.dock.classList.add('is-visible')
      syncInput()
    }
  })
  on(dom.dock, 'focusout', () => { if (valid()) queueMicrotask(() => { if (valid()) syncInput() }) })
  on(dom.dock, 'transitionend', () => { if (valid()) syncInput() })
  on(dom.status, 'transitionend', () => { if (valid()) hooks.requestInputSync() })
  on(dom.menu, 'pointerenter', () => { if (valid()) { session.interactive = true; syncInput() } })
  on(dom.menu, 'pointerleave', () => { if (valid() && dragMotion() === undefined) { session.interactive = false; syncInput() } })
  on(dom.menu, 'toggle', () => { if (valid()) syncInput() })
  on(dom.menu, 'pointerdown', (event) => { event.stopPropagation() })
  on(dom.menu, 'click', (event) => { event.stopPropagation() })
  on(view, 'resize', () => { if (valid()) { menuCtrl.layoutMenu(); syncInput() } })
  on(dom.stage, 'loadeddata', () => {
    view.requestAnimationFrame(() => { if (valid()) { layoutCtrl.updateBodyHit(); syncInput() } })
  }, true)

  on(dom.body, 'contextmenu', (event) => {
    if (!valid()) return
    event.preventDefault()
    const shape = state.current
    if (shape?.motion?.kind === 'drag') return
    if (shape) motionRunner.stopMotion(shape)
    closeComposer()
    session.interactive = true
    menuCtrl.openAt(event instanceof view.MouseEvent ? event.clientY : undefined)
    syncInput()
  })

  on(doc, 'pointerdown', (event) => {
    if (!valid()) return
    // 右键用于重开菜单，不应先关闭再以已展开的窗口尺寸重算，否则宠物会被放大。
    if (event instanceof view.MouseEvent && event.button !== 0) return
    const target = event.target
    if (dom.menu.open) {
      if (!(target instanceof view.Node) || !dom.menu.contains(target)) menuCtrl.closeMenu()
    }
    if (session.composing) return
    if (state.todoPanel !== undefined && (!(target instanceof view.Node) || !state.todoPanel.el.contains(target))) {
      host.closeTodo()
      syncInput()
    }
    const pressedPetBody = target instanceof view.Node && dom.body.contains(target)
    if (!dom.composer.hidden && !(pressedPetBody && isComposerEditing()) && (!(target instanceof view.Node)
      || (!dom.composerStack.contains(target) && !(target instanceof view.Element && target.closest('[data-pet-chat]') !== null)))) {
      closeComposer()
      syncInput()
    }
  })

  on(doc, 'compositionstart', (event) => {
    const target = event.target
    if (target instanceof view.Node && (dom.composer.contains(target) || state.todoPanel?.el.contains(target))) {
      session.composing = true
    }
  })
  on(doc, 'compositionend', () => { session.composing = false })

  on(doc, 'keydown', (event) => {
    if (!valid() || !(event instanceof view.KeyboardEvent) || event.defaultPrevented || event.isComposing || session.composing) return
    if (event.key === 'Escape') {
      if (!dom.menu.open && dom.composer.hidden && state.todoPanel === undefined) return
      closeOverlays()
      syncInput()
      return
    }
    if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return
    const target = event.target instanceof view.Element ? event.target
      : event.target instanceof view.Node ? event.target.parentElement : null
    if (target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return
    const shape = state.current
    if (shape === undefined || shape.disposed || shape.appearance.generation !== boundGeneration
      || container.hidden || (!session.bodyHovered && !dom.menu.open) || shape.motion?.kind === 'drag') return
    const key = event.key.toLowerCase()
    if (key !== 'd' && key !== 'l' && key !== 'z') return
    if (key === 'z' && !shape.appearance.catalog.actions.some(action => action.pool === 'sleep')) return
    event.preventDefault()
    motionRunner.stopMotion(shape)
    if (key === 'd') showTodo(shape)
    else if (key === 'l') showChat()
    else toggleSleep(shape)
  })

  on(view, 'mouseleave', () => {
    if (!valid()) return
    livingRig.setCursorTarget(0, 0)
    stageFx.setGazeHighlight(null)
    if (dom.menu.open) { menuCtrl.closeMenu(); syncInput() }
  })

  on(view, 'blur', () => {
    bubbleView.finishActivePtt(true)
    actions.endPttHold(true)
    cancelRelease()
    hooks.releaseInput(true)
  })

  on(doc, 'visibilitychange', () => {
    if (doc.hidden) {
      audioCtrl.stopVoice()
      audioCtrl.stopBubbleSpeechSfx()
      bubbleView.finishActivePtt(true)
      actions.endPttHold(true)
      stageFx.clearNow()
      host.failReminder()
      if (state.visibleReminder !== undefined) bubbleView.setStatus('')
      host.clearLocalWhisper()
      cancelRelease()
      hooks.releaseInput()
    }
    host.syncEdgePeekSuppression()
    host.syncLivingRigState()
    host.report({ type: 'visibility-state', generation: boundGeneration, visible: !doc.hidden && !container.hidden })
  })
}

function bindPointerDragAndTactileHandlers(
  host: PetInteractionsHost,
  boundGeneration: number,
  session: InteractionSession,
  actions: SharedInteractionActions,
): void {
  const {
    document: doc, view, container, dom, state, hooks,
    affect, choreography, tactileReactions, livingRig, stageFx,
    bubbleTimer, bubbleView, menuCtrl, motionRunner, edgePeekCtrl,
    layoutCtrl, audioCtrl, heartPulse, on,
  } = host
  const { valid, syncInput, closeComposer, isComposerEditing, finishDrag, cancelRelease } = actions
  const { setStatus } = bubbleView
  const dragMotion = () => motionRunner.dragMotion()
  const { normalScreen, normalWindow } = layoutCtrl.geometry

  on(dom.body, 'pointerdown', (event) => {
    if (!valid() || !(event instanceof view.MouseEvent) || event.button !== 0) return
    const shape = state.current
    if (shape === undefined) return
    // 点身体时先收起菜单与待办；仅在非输入态时关闭聊天框，避免拖动/微碰身体销毁正在输入的草稿。
    if (dom.menu.open) { menuCtrl.closeMenu(); syncInput() }
    if (state.todoPanel !== undefined) { host.closeTodo(); syncInput() }
    if (!dom.composer.hidden && !isComposerEditing()) { closeComposer(); syncInput() }
    // 接住飞行中的宠物：按下瞬间按速度/体型计分，先弹 +N 与粒子；本次 click 不再播音效或点击动作。
    const flight = shape.motion?.kind === 'flight' ? shape.motion : undefined
    state.scorePressFired = flight !== undefined
    if (flight !== undefined && !event.ctrlKey && !event.metaKey) {
      const speed = Math.hypot(flight.vx, flight.vy)
      if (speed >= SCORE_MIN_SPEED) {
        state.scorePressFired = true
        const box = motionRunner.bodyBox(shape)
        const score = clickScore(speed, box.width)
        host.closeScorePopup()
        spawnScoreBurst(event.clientX, event.clientY)
        const areas = layoutCtrl.workAreas()
        const centerX = normalScreen.x + normalWindow.width / 2
        const centerY = normalScreen.y + normalWindow.height / 2
        const areaIndex = indexAtPoint(areas, centerX, centerY)
        const area = requireItem(areas[areaIndex >= 0 ? areaIndex : nearestIndex(areas, centerX, centerY)])
        const vp = layoutCtrl.geometry.viewport
        state.scorePopup = mountScorePopup({
          x: event.clientX,
          y: event.clientY,
          score,
          speed,
          size: box.width,
          clamp: {
            x: Math.max(0, area.x - vp.x),
            y: Math.max(0, area.y - vp.y),
            width: Math.min(vp.width, area.x + area.width - vp.x) - Math.max(0, area.x - vp.x),
            height: Math.min(vp.height, area.y + area.height - vp.y) - Math.max(0, area.y - vp.y),
          },
          onClose: () => { state.scorePopup = undefined; hooks.requestInputSync() },
        })
        console.log(`[avenlo-pet] catch score=${score} speed=${Math.round(speed)} size=${Math.round(box.width)}`)
      }
    }
    // 飞行中抓取：先定格在当前落点，再从窗口实时位置开始拖拽。
    motionRunner.beginDragPress(shape, event, (id) => { session.dragPointer = id })
    session.interactive = true
    syncInput()
  })

  const resetCursorStillnessTimer = (): void => {
    if (state.cursorStillnessTimer !== undefined) clearTimeout(state.cursorStillnessTimer)
    state.cursorStillnessTimer = setTimeout(() => {
      state.cursorStillnessTimer = undefined
      if (!valid()) return
      livingRig.setCursorTarget(0, 0)
      stageFx.setGazeHighlight(null)
    }, 4000)
  }

  const syncPointerGaze = (event: Event): void => {
    if (!valid() || !(event instanceof view.MouseEvent) || event.buttons !== 0) return
    state.lastLocalMouseMoveAt = performance.now()
    const shape = state.current
    if (
      shape === undefined
      || shape.disposed
      || shape.appearance.generation !== boundGeneration
      || shape.sleep !== 'awake'
      || shape.motion !== undefined
      || container.hidden
      || doc.hidden
      || container.dataset.panicHidden === 'true'
    ) {
      return
    }
    const metrics = layoutCtrl.getAnchorMetrics()
    const spanX = Math.max(96, metrics.width * 0.9)
    const spanY = Math.max(96, metrics.height * 0.9)
    const nx = Math.max(-1, Math.min(1, (event.clientX - metrics.centerX) / spanX))
    const ny = Math.max(-1, Math.min(1, (event.clientY - metrics.centerY) / spanY))
    livingRig.setCursorTarget(nx, ny)
    stageFx.setGazeHighlight({
      anchorCenterX: metrics.centerX,
      anchorCenterY: metrics.centerY,
      anchorWidth: metrics.width,
      anchorHeight: metrics.height,
      nx,
      ny,
    })
    resetCursorStillnessTimer()
  }

  on(view, 'mousemove', syncPointerGaze)
  on(view, 'pointermove', (event) => {
    if (!valid() || !(event instanceof view.MouseEvent)) return
    const shape = state.current
    const motion = dragMotion()
    if (shape === undefined || motion === undefined) {
      if (event.buttons === 0) syncPointerGaze(event)
      return
    }
    if (event.buttons === 0) { finishDrag(shape, false); return }
    motionRunner.stepDragPointerMove(shape, motion, event)
  })

  const release = (): void => {
    if (!valid()) return
    const shape = state.current
    if (shape === undefined) return
    finishDrag(shape, false)
  }
  on(view, 'pointerup', release)
  on(view, 'pointercancel', cancelRelease)
  on(dom.body, 'lostpointercapture', cancelRelease)

  const maybeReportGesture = (kind: PetGestureKind, forceSootheBypass = false): void => {
    const now = Date.now()
    const minGap = forceSootheBypass ? 4500 : 30_000
    const lastAt = state.lastGestureReportedAt.get(kind) ?? Number.NEGATIVE_INFINITY
    if (now - lastAt < minGap) return
    state.lastGestureReportedAt.set(kind, now)
    host.report({ type: 'gesture', generation: boundGeneration, kind, gestureId: ++state.gestureSeq })
  }

  // 头顶慢滑顺毛（无需按下拖拽，轻柔悬停抚摸即触发 petting / soothe 哄好闭环）
  const resetHeadStroke = (): void => {
    session.headStrokeLastX = undefined
    session.headStrokeAccumPx = 0
    session.headStrokeMidCueFired = false
  }
  on(dom.body, 'pointermove', (event) => {
    if (!valid() || !(event instanceof view.MouseEvent) || event.buttons !== 0) {
      resetHeadStroke()
      return
    }
    const shape = state.current
    if (
      shape === undefined
      || shape.appearance.generation !== boundGeneration
      || shape.sleep !== 'awake'
      || shape.motion !== undefined
      || affect.snapshot().phase === 'tail-slap'
    ) {
      resetHeadStroke()
      return
    }
    const rect = dom.body.getBoundingClientRect()
    if (rect.height <= 0 || rect.width <= 0) return
    const relY = (event.clientY - rect.top) / rect.height
    if (relY < 0 || relY > 0.36) {
      resetHeadStroke()
      return
    }
    const now = performance.now()
    if (session.headStrokeLastX === undefined || now - session.headStrokeLastAt > 550) {
      session.headStrokeLastX = event.clientX
      session.headStrokeLastAt = now
      session.headStrokeAccumPx = 0
      session.headStrokeMidCueFired = false
      return
    }
    const dtSec = Math.max(0.004, (now - session.headStrokeLastAt) / 1000)
    const dx = Math.abs(event.clientX - session.headStrokeLastX)
    const speed = dx / dtSec
    session.headStrokeLastX = event.clientX
    session.headStrokeLastAt = now
    if (speed < 20 || speed > 820) {
      if (speed > 820) {
        session.headStrokeAccumPx = 0
        session.headStrokeMidCueFired = false
      }
      return
    }
    session.headStrokeAccumPx += dx
    if (session.headStrokeAccumPx >= 35 && session.headStrokeAccumPx < 85 && !session.headStrokeMidCueFired) {
      session.headStrokeMidCueFired = true
      livingRig.pulsePresence(0.45)
      if (!isCompanionSilent(state.companionState)) {
        stageFx.pulseMoodEmote('sparkle', event.clientX, Math.max(18, event.clientY - 14))
      }
    }
    const nowWall = Date.now()
    if (session.headStrokeAccumPx >= 85 && nowWall - session.lastHeadSootheUiAt >= 4500) {
      session.headStrokeAccumPx = 0
      session.headStrokeMidCueFired = false
      session.lastHeadSootheUiAt = nowWall
      state.awakeClickTimes.length = 0
      host.clearNegativeChatAffect()
      const wasUpset = affect.isUpset()
      const gestureKind: PetGestureKind = wasUpset ? 'soothe' : 'petting'
      const reaction = affect.onGesture(gestureKind)
      audioCtrl.playTactileSound('purr')
      audioCtrl.playVoice('pet')
      host.cancelHostCommands(shape)
      motionRunner.stopMoveOnly(shape)
      if (!wasUpset) {
        const rotated = tactileReactions.chooseHeadStrokeClip(
          shape.appearance.catalog.actions,
          reaction.preferredActions,
          choreography.recentNames(),
          shape.failedLocals,
          shape.facing,
        )
        const patchedReaction = rotated === undefined
          ? reaction
          : { ...reaction, preferredActions: [rotated.name, ...reaction.preferredActions] }
        if (!host.applyAffectReaction(shape, patchedReaction, event.clientX, event.clientY)) {
          const fallback = chooseClick(shape.appearance.catalog.actions, Math.random, choreography.recentNames())
          if (fallback !== undefined) host.playLocal(shape, fallback, false)
        }
      } else if (!host.applyAffectReaction(shape, reaction, event.clientX, event.clientY)) {
        const fallback = chooseClick(shape.appearance.catalog.actions, Math.random, choreography.recentNames())
        if (fallback !== undefined) host.playLocal(shape, fallback, false)
      }
      maybeReportGesture(gestureKind, wasUpset)
    }
  })

  on(dom.body, 'click', (event) => {
    if (!valid() || !(event instanceof view.MouseEvent)) return
    const shape = state.current
    if (shape === undefined || shape.appearance.generation !== boundGeneration) return
    if (state.scorePressFired) {
      state.scorePressFired = false
      return
    }
    if ((shape.justDraggedUntil > 0 && performance.now() <= shape.justDraggedUntil) || shape.motion?.kind === 'drag') return
    if (edgePeekCtrl.isActive() && edgePeekCtrl.onClick()) {
      return
    }
    audioCtrl.unlockAudioOnGesture()
    tactileReactions.maybeBargeInSpeaking(shape.callSpeaking, state.callRequested, boundGeneration, host.report)
    host.cancelHostCommands(shape)
    motionRunner.stopMotion(shape)
    if (shape.sleep !== 'awake') {
      motionRunner.startSquash(shape)
      if (shape.softSleeping) {
        shape.softSleeping = false
        delete shape.sleepInteractionStartedAt
        host.setSleepPhase(shape, 'awake')
        audioCtrl.playVoice('wake')
        const groggyReaction = affect.onSoftSleepWakePoke()
        if (!host.applyAffectReaction(shape, groggyReaction, event.clientX, event.clientY)) {
          const reaction = chooseClick(shape.appearance.catalog.actions, Math.random, choreography.recentNames())
          if (reaction) host.playLocal(shape, reaction, false)
          else host.resumeWork(shape)
        }
        return
      }
      if (shape.sleep === 'starting') {
        host.setSleepPhase(shape, 'awake')
        audioCtrl.playVoice('wake')
        const reaction = chooseClick(shape.appearance.catalog.actions, Math.random, choreography.recentNames())
        if (reaction) host.playLocal(shape, reaction, false)
        else host.resumeWork(shape)
      } else host.wake(shape)
      return
    }
    motionRunner.startSquash(shape)
    const nowClick = Date.now()
    const hasRichAffectClips = shape.appearance.catalog.actions.some(
      action => action.name === '点击回应-傲娇生气'
        || action.name === '用鲸鱼尾巴拍打地面'
        || action.name === '点击回应-挠痒咯咯笑',
    )
    // 肚皮区域轻点 -> tickle 挠痒咯咯笑（常态与背身赌气哄好期间均可用，不计入连戳惹毛计数）
    const rect = dom.body.getBoundingClientRect()
    const relY = rect.height > 0 ? (event.clientY - rect.top) / rect.height : -1
    const currentAffectPhase = affect.snapshot().phase
    if (hasRichAffectClips && (!affect.isUpset() || currentAffectPhase === 'sulking') && relY >= 0.52 && relY <= 0.88) {
      const tickleReaction = affect.onGesture('tickle')
      if (currentAffectPhase === 'sulking' && tickleReaction.state.phase === 'normal') {
        state.awakeClickTimes.length = 0
        host.clearNegativeChatAffect()
      }
      audioCtrl.playTactileSound('tickle')
      audioCtrl.playVoice('tap')
      if (!host.applyAffectReaction(shape, tickleReaction, event.clientX, event.clientY)) {
        const fallback = chooseClick(shape.appearance.catalog.actions, Math.random, choreography.recentNames())
        if (fallback) host.playLocal(shape, fallback, false)
        else host.resumeWork(shape)
      }
      maybeReportGesture('tickle')
      return
    }

    while (state.awakeClickTimes.length > 0 && nowClick - (state.awakeClickTimes[0] ?? 0) > 4000) {
      state.awakeClickTimes.shift()
    }
    state.awakeClickTimes.push(nowClick)

    // 4s 内连戳 >= 4 次或已处于惹毛/赌气态：走四阶惹毛升级状态机（消除双四连击死区，第 4 下直达 L1 warn）
    if ((state.awakeClickTimes.length >= 4 || affect.isUpset()) && hasRichAffectClips) {
      const lateOrNap = isLateOrNapNow(shape)
      let pokeReaction: PetAffectReaction | undefined
      if (!affect.isUpset()) {
        const missing = Math.max(0, state.awakeClickTimes.length - 1 - affect.snapshot().pokeCountInWindow)
        for (let i = 0; i < missing; i += 1) {
          const stepReaction = affect.onPoke({ lateOrNap })
          if (stepReaction.triggerTailSlapFx || affect.isUpset()) {
            pokeReaction = stepReaction
            break
          }
        }
      }
      pokeReaction ??= affect.onPoke({ lateOrNap })
      if (!pokeReaction.triggerTailSlapFx) audioCtrl.playVoice('tap')
      if (!host.applyAffectReaction(shape, pokeReaction, event.clientX, event.clientY)) {
        const fallback = chooseClick(shape.appearance.catalog.actions, Math.random, choreography.recentNames())
        if (fallback) host.playLocal(shape, fallback, false)
        else host.resumeWork(shape)
      }
      if (!pokeReaction.triggerTailSlapFx && pokeReaction.state.phase !== 'sulking') {
        maybeReportGesture('poke')
      }
      return
    }

    // 头顶区域轻点（未达连戳惹毛阈值）：专属轻拍摸头回应，区别于普通身体点戳
    const isGentleHeadPat = !affect.isUpset() && relY >= 0 && relY <= 0.34 && state.awakeClickTimes.length < 3
    if (isGentleHeadPat) audioCtrl.playTactileSound('pat')
    const reaction = isGentleHeadPat && hasRichAffectClips
      ? (tactileReactions.chooseHeadStrokeClip(
        shape.appearance.catalog.actions,
        ['点击回应-害羞惊讶', '点击回应-开心跃动'],
        choreography.recentNames(),
        shape.failedLocals,
        shape.facing,
      ) ?? chooseClick(shape.appearance.catalog.actions, Math.random, choreography.recentNames()))
      : chooseClick(shape.appearance.catalog.actions, Math.random, choreography.recentNames())
    if (reaction) host.playLocal(shape, reaction, false)
    else host.resumeWork(shape)
    const tactileContext = {
      hour: new Date().getHours(),
      energy: state.companionState?.mood?.energy,
      warmth: state.companionState?.mood?.warmth,
      hunger: state.companionState?.vitals?.hunger,
      sleepiness: state.companionState?.vitals?.sleepiness,
      anger: state.companionState?.anger,
      resting: state.companionState?.resting,
    }
    const lastPettingReported = state.lastGestureReportedAt.get('petting') ?? Number.NEGATIVE_INFINITY
    if (state.awakeClickTimes.length === 3 && nowClick - lastPettingReported >= 30_000) {
      state.lastGestureReportedAt.set('petting', nowClick)
      host.clearNegativeChatAffect()
      audioCtrl.playTactileSound('purr')
      audioCtrl.playVoice('pet')
      const pettingLine = tactileReactions.nextPettingLine(tactileContext)
      heartPulse.spawn(event.clientX, event.clientY)
      if (!bubbleTimer.isInteractiveLock()) {
        setStatus(pettingLine, 4000)
      }
      host.report({ type: 'gesture', generation: boundGeneration, kind: 'petting', gestureId: ++state.gestureSeq })
    } else {
      audioCtrl.playVoice(isGentleHeadPat ? 'pet' : 'tap')
      const tapLine = shape.work.state !== 'idle'
        ? tactileReactions.nextBusyTapLine(nowClick, bubbleTimer.isInteractiveLock(), shape.work.task)
        : isGentleHeadPat
          ? tactileReactions.nextHeadPatLine(nowClick, bubbleTimer.isInteractiveLock(), tactileContext)
          : tactileReactions.nextTapLine(nowClick, bubbleTimer.isInteractiveLock(), tactileContext)
      if (tapLine !== undefined) {
        heartPulse.spawn(event.clientX, event.clientY)
        setStatus(tapLine, computeBubbleTtlMs(tapLine, false))
      }
    }
  })
}

function bindDockFeedAndVoiceHandlers(
  host: PetInteractionsHost,
  boundGeneration: number,
  session: InteractionSession,
  actions: SharedInteractionActions,
): void {
  const {
    view, dom, state, hooks, affect, choreography, tactileReactions,
    livingRig, stageFx, bubbleTimer, bubbleView, chatOverlay, menuCtrl,
    motionRunner, layoutCtrl, audioCtrl, heartPulse, on,
  } = host
  const {
    valid, syncInput, closeFeedTray, cancelFeedTrayTimer,
    endPttHold, toggleSleep, startVoiceCall, hangupVoiceCall,
  } = actions
  const { setStatus } = bubbleView
  const dragMotion = () => motionRunner.dragMotion()

  on(dom.stop, 'click', () => {
    if (!valid()) return
    audioCtrl.unlockAudioOnGesture()
    if (state.current) host.stopActions(state.current)
    host.report({ type: 'stop-request', generation: boundGeneration })
    menuCtrl.closeMenu()
  })

  on(dom.hide, 'click', () => {
    if (!valid()) return
    audioCtrl.unlockAudioOnGesture()
    host.clearLocalWhisper()
    hooks.releaseInput()
    host.report({ type: 'hide-request', generation: boundGeneration })
  })

  on(dom.chat, 'click', () => {
    if (!valid()) return
    audioCtrl.unlockAudioOnGesture()
    session.interactive = true
    menuCtrl.closeMenu()
    closeFeedTray()
    const opened = chatOverlay.toggleComposer()
    dom.callPanel.hidden = true
    host.renderStagedFiles()
    host.syncLivingRigState()
    if (opened) {
      livingRig.pulsePresence(0.85)
      dom.input.focus()
    }
    syncInput()
  })

  // 语音按钮：短按开关通话，长按 (>=220ms) 按住对讲 PTT（松手/丢捕获立即释放闭麦）
  on(dom.call, 'pointerdown', (event) => {
    if (!valid() || !(event instanceof view.MouseEvent) || event.button !== 0) return
    audioCtrl.unlockAudioOnGesture()
    tactileReactions.maybeBargeInSpeaking(state.current?.callSpeaking === true, state.callRequested, boundGeneration, host.report)
    session.suppressNextCallClick = false
    const pointerId = 'pointerId' in event && typeof event.pointerId === 'number' ? event.pointerId : undefined
    if (pointerId !== undefined && typeof dom.call.setPointerCapture === 'function') {
      try {
        dom.call.setPointerCapture(pointerId)
        session.pttPointerId = pointerId
      } catch (_capErr) { /* Synthetic event without active pointer. */ }
    }
    if (session.pttHoldTimer !== undefined) clearTimeout(session.pttHoldTimer)
    session.pttHoldTimer = setTimeout(() => {
      session.pttHoldTimer = undefined
      if (!valid()) return
      session.pttActive = true
      state.dockPttActive = true
      state.pttFailureNoticeActive = false
      session.suppressNextCallClick = true
      dom.call.classList.add('is-ptt-active')
      menuCtrl.closeMenu()
      closeFeedTray()
      setStatus('正在按住对讲，松开即发送…', 30_000)
      host.report({ type: 'ptt-voice', generation: boundGeneration, active: true })
      syncInput()
    }, 220)
    syncInput()
  })
  on(dom.call, 'pointerup', () => { endPttHold(true); syncInput() })
  on(dom.call, 'pointercancel', () => { endPttHold(true); syncInput() })
  on(dom.call, 'lostpointercapture', () => { endPttHold(true); syncInput() })
  on(dom.call, 'click', () => {
    if (!valid()) return
    audioCtrl.unlockAudioOnGesture()
    if (session.pttHoldTimer !== undefined) {
      clearTimeout(session.pttHoldTimer)
      session.pttHoldTimer = undefined
    }
    if (session.suppressNextCallClick) {
      session.suppressNextCallClick = false
      return
    }
    if (state.callRequested) hangupVoiceCall()
    else startVoiceCall()
  })

  // Hover Dock「喂食」：支持悬停/点击展开三格小食盘（碗饭 / 冰西瓜 / Token）；单食谱精简目录直接触发投喂
  const scheduleCloseFeedTray = (): void => {
    cancelFeedTrayTimer()
    session.feedTrayTimer = setTimeout(() => {
      session.feedTrayTimer = undefined
      if (!session.feedTrayHovered && valid()) {
        dom.feedTray.hidden = true
        host.syncEdgePeekSuppression()
        syncInput()
      }
    }, 300)
  }
  on(dom.dockFeed, 'pointerenter', () => {
    if (!valid() || state.current === undefined || state.current.sleep !== 'awake') return
    if (!hasMultiTreatCatalog(state.current.appearance.catalog.actions)) return
    cancelFeedTrayTimer()
    dom.feedTray.hidden = false
    host.syncEdgePeekSuppression()
    syncInput()
  })
  on(dom.dockFeed, 'pointerleave', () => {
    if (!valid() || dom.feedTray.hidden) return
    scheduleCloseFeedTray()
  })
  on(dom.feedTray, 'pointerenter', () => {
    if (!valid()) return
    cancelFeedTrayTimer()
    session.feedTrayHovered = true
    session.interactive = true
    syncInput()
  })
  on(dom.feedTray, 'pointerleave', () => {
    if (!valid()) return
    session.feedTrayHovered = false
    if (dragMotion() === undefined && !session.bodyHovered && !session.dockHovered) session.interactive = false
    scheduleCloseFeedTray()
    syncInput()
  })

  const performTreatFeeding = (treat: PetFeedingTreat, originX = 0, originY = 0): void => {
    const shape = state.current
    if (!valid() || shape === undefined || shape.appearance.generation !== boundGeneration || shape.sleep !== 'awake') return
    menuCtrl.closeMenu()
    closeFeedTray()
    state.awakeClickTimes.length = 0
    host.clearNegativeChatAffect()
    const feedReaction = affect.onFeeding(treat)
    audioCtrl.playTactileSound('crunch')
    audioCtrl.playVoice('feed')
    if (feedReaction.heartPulse) heartPulse.spawn(originX, originY)
    const feedMetrics = layoutCtrl.getAnchorMetrics()
    const fromX = originX > 0 ? originX : feedMetrics.centerX - feedMetrics.width * 0.25
    const fromY = originY > 0 ? originY : feedMetrics.centerY + feedMetrics.height * 0.25
    stageFx.triggerTreatFlyIn(treat, fromX, fromY, feedMetrics.centerX, feedMetrics.centerY - feedMetrics.height * 0.06)
    stageFx.pulseMoodEmote('sparkle', feedMetrics.centerX + feedMetrics.width * 0.2, Math.max(18, feedMetrics.centerY - feedMetrics.height * 0.28))
    if (feedReaction.bubbleText !== undefined && !bubbleTimer.isInteractiveLock()) {
      setStatus(feedReaction.bubbleText, 4500)
    }
    host.syncFacingWithPrimarySide(shape)
    host.syncLivingRigState()
    state.pendingFollowUpAction = feedReaction.followUpAction
    const candidates = selectFeedingActionsForTreat(shape.appearance.catalog.actions, treat)
      .filter(action => !shape.failedLocals.has(action.name))
    const chosen = candidates[0]
    motionRunner.stopMotion(shape)
    host.cancelHostCommands(shape)
    const playedChosen = chosen !== undefined && host.playLocal(shape, chosen, false)
    if (!playedChosen) {
      const fallbackNames = chosen === undefined
        ? feedReaction.preferredActions
        : feedReaction.preferredActions.filter(name => name !== chosen.name)
      const fallback = findPreferredClip(shape, fallbackNames)
      if (fallback === undefined || !host.playLocal(shape, fallback, false)) {
        state.pendingFollowUpAction = undefined
      }
    }
    host.report({ type: 'feeding', generation: boundGeneration, treat })
    syncInput()
  }

  on(dom.dockFeed, 'click', (event) => {
    const shape = state.current
    if (!valid() || shape === undefined || shape.appearance.generation !== boundGeneration || shape.sleep !== 'awake') return
    audioCtrl.unlockAudioOnGesture()
    if (hasMultiTreatCatalog(shape.appearance.catalog.actions)) {
      cancelFeedTrayTimer()
      dom.feedTray.hidden = !dom.feedTray.hidden
      menuCtrl.closeMenu()
      host.syncEdgePeekSuppression()
      syncInput()
      return
    }
    const preferred = selectPreferredFeedingActions(shape.appearance.catalog.actions)
      .find(action => !shape.failedLocals.has(action.name))
    if (preferred === undefined) return
    const mouseEv = event instanceof view.MouseEvent ? event : undefined
    performTreatFeeding('meal', mouseEv?.clientX ?? 0, mouseEv?.clientY ?? 0)
  })

  on(dom.feedTray, 'click', (event) => {
    if (!valid() || !(event.target instanceof view.HTMLElement)) return
    const btn = event.target.closest<HTMLButtonElement>('[data-pet-feed-treat]')
    const treat = btn?.dataset.petFeedTreat
    if (treat !== 'meal' && treat !== 'drink' && treat !== 'token') return
    audioCtrl.unlockAudioOnGesture()
    const mouseEv = event instanceof view.MouseEvent ? event : undefined
    performTreatFeeding(treat, mouseEv?.clientX ?? 0, mouseEv?.clientY ?? 0)
  })

  on(dom.dockTalk, 'click', () => {
    if (!valid() || state.current === undefined || state.current.appearance.generation !== boundGeneration || state.current.sleep !== 'awake') return
    audioCtrl.unlockAudioOnGesture()
    menuCtrl.closeMenu()
    closeFeedTray()
    if (!bubbleTimer.isInteractiveLock()) setStatus('我想想跟你说什么好…', 5000)
    host.report({ type: 'bubble-action', generation: boundGeneration, actionId: 'spark-chat' })
  })

  on(dom.dockSleep, 'click', () => {
    const shape = state.current
    if (!valid() || shape === undefined || shape.appearance.generation !== boundGeneration) return
    audioCtrl.unlockAudioOnGesture()
    const goingToSleep = shape.sleep === 'awake'
    toggleSleep(shape)
    if (!bubbleTimer.isInteractiveLock()) {
      setStatus(goingToSleep ? '先眯一会儿，有事随时戳醒我～' : '伸个大懒腰～精神回来啦！', 3000)
    }
    syncInput()
  })

  on(dom.dockAction, 'click', () => {
    const shape = state.current
    if (!valid() || shape === undefined || shape.appearance.generation !== boundGeneration || shape.sleep !== 'awake') return
    audioCtrl.unlockAudioOnGesture()
    const stationary = shape.appearance.catalog.actions.filter(
      action => action.role === 'action'
        && action.pool !== 'sleep'
        && action.pool !== 'drag'
        && action.pool !== 'move'
        && action.pool !== 'turn'
        && !shape.failedLocals.has(action.name),
    )
    const mirrorSafe = stationary.filter(action => shape.facing === 'left' || action.noMirror !== true)
    const candidates = mirrorSafe.length > 0 ? mirrorSafe : stationary
    if (candidates.length === 0) return
    const recent = new Set(choreography.recentNames())
    const filtered = candidates.filter(action => !recent.has(action.name))
    const pool = filtered.length > 0 ? filtered : candidates
    const picked = pool[Math.min(pool.length - 1, Math.floor(Math.random() * pool.length))]
    if (picked === undefined) return
    menuCtrl.closeMenu()
    host.cancelHostCommands(shape)
    motionRunner.stopMotion(shape)
    if (!host.playLocal(shape, picked, false)) host.resumeWork(shape)
    else {
      const cue = tactileReactions.describeActionReaction(picked.name)
      const metrics = layoutCtrl.getAnchorMetrics()
      stageFx.pulseMoodEmote(cue.emote, metrics.centerX + metrics.width * 0.22, Math.max(18, metrics.centerY - metrics.height * 0.3))
      if (!bubbleTimer.isInteractiveLock()) {
        setStatus(cue.line, 3000)
      }
    }
  })

  on(dom.hangup, 'click', () => {
    audioCtrl.unlockAudioOnGesture()
    hangupVoiceCall()
  })
  on(dom.mute, 'click', () => {
    if (!valid()) return
    audioCtrl.unlockAudioOnGesture()
    host.report({ type: 'call-control', generation: boundGeneration, action: 'mute' })
  })
  on(dom.interrupt, 'click', () => {
    if (!valid()) return
    audioCtrl.unlockAudioOnGesture()
    dom.callState.textContent = '正在打断…'
    host.report({ type: 'call-control', generation: boundGeneration, action: 'interrupt' })
  })
}

function bindComposerAndFileHandlers(
  host: PetInteractionsHost,
  boundGeneration: number,
  session: InteractionSession,
  actions: SharedInteractionActions,
): void {
  const {
    document: doc, view, api, dom, state, hooks,
    choreography, stageFx, bubbleView, chatOverlay, motionRunner, layoutCtrl, audioCtrl, on,
  } = host
  const { valid, syncInput } = actions
  const { setStatus } = bubbleView

  on(dom.plus, 'click', (event) => {
    event.stopPropagation()
    if (!valid()) return
    dom.filePicker.click()
  })

  on(dom.filePicker, 'change', () => {
    if (!valid()) return
    const picked = Array.from(dom.filePicker.files ?? [])
    dom.filePicker.value = ''
    if (picked.length === 0) return
    const existingNames = new Set(state.stagedFiles.map(file => `${file.name}:${String(file.size)}`))
    for (const file of picked) {
      if (state.stagedFiles.length >= 8) break
      const key = `${file.name}:${String(file.size)}`
      if (existingNames.has(key)) continue
      existingNames.add(key)
      state.stagedFiles.push(file)
    }
    host.renderStagedFiles()
    dom.input.focus()
    syncInput()
  })

  on(dom.stagedFilesBar, 'pointerdown', (event) => { event.stopPropagation() })
  on(dom.stagedFilesBar, 'click', (event) => {
    event.stopPropagation()
    if (!valid() || !(event.target instanceof view.HTMLElement)) return
    const removeIdxRaw = event.target.closest<HTMLButtonElement>('[data-pet-remove-staged]')?.dataset.petRemoveStaged
    if (removeIdxRaw !== undefined) {
      const idx = Number(removeIdxRaw)
      if (Number.isInteger(idx) && idx >= 0 && idx < state.stagedFiles.length) {
        state.stagedFiles.splice(idx, 1)
        host.renderStagedFiles()
        syncInput()
      }
      return
    }
    const nextMode = event.target.closest<HTMLButtonElement>('[data-pet-staged-mode]')?.dataset.petStagedMode
    if (nextMode === 'ask' || nextMode === 'kb' || nextMode === 'organize') {
      state.stagedFileMode = nextMode
      host.renderStagedFiles()
      syncInput()
    }
  })

  on(dom.input, 'input', () => {
    if (state.pendingInput !== undefined && dom.input.value !== state.pendingInput.text) state.pendingInput = undefined
  })

  on(dom.failedInputs, 'click', (event) => {
    if (!valid() || !(event.target instanceof view.HTMLElement)) return
    const removeId = event.target.closest<HTMLButtonElement>('[data-pet-remove-input]')?.dataset.petRemoveInput
    if (removeId !== undefined) {
      if (state.chatInputs.get(removeId)?.failed) {
        const removed = state.chatInputs.get(removeId)
        if (removed?.timer !== undefined) clearTimeout(removed.timer)
        state.chatInputs.delete(removeId)
        if (state.pendingInput?.requestId === removeId) state.pendingInput = undefined
        host.renderFailedInputs()
      }
      return
    }
    const requestId = event.target.closest<HTMLButtonElement>('[data-pet-recover-input]')?.dataset.petRecoverInput
    const item = requestId === undefined ? undefined : state.chatInputs.get(requestId)
    if (requestId === undefined || item === undefined || !item.failed) return
    if (dom.input.value !== '') { setStatus('请先发送或清空当前草稿，再恢复失败消息。', 6000); return }
    state.pendingInput = { text: item.text, requestId }
    dom.input.value = item.text
    dom.input.focus()
  })

  on(dom.composer, 'submit', (event) => {
    event.preventDefault()
    if (!valid() || session.composing) return
    const text = dom.input.value.trim()
    if (text.length > 4096 || (text.length > 0 && hasControlCharacter(text))) {
      setStatus('消息须为 1–4096 个字符。', 6000)
      return
    }
    if (state.stagedFiles.length > 0) {
      audioCtrl.unlockAudioOnGesture()
      const filesToSend = state.stagedFiles.slice(0, 8)
      const selectedMode = state.stagedFileMode
      const fileNames = filesToSend.map((file, idx) => file.name || `文件 ${String(idx + 1)}`)
      host.clearStagedFiles()
      dom.input.value = ''
      if (selectedMode === 'organize') {
        state.voiceTranscriptPending = false
        chatOverlay.setPending(false)
        host.syncLivingRigState()
        syncInput()
        setStatus('正在帮你收纳整理文件…', 6000)
        void (async () => {
          const extracted = await extractPetFilesPayload(filesToSend, doc, view, api.getPathForFile, 'organize')
          if (state.disposed || state.generation !== boundGeneration) return
          if (extracted.paths.length === 0) {
            setStatus('请附带本地文件后再让我帮你收纳整理哦~', 5000)
            return
          }
          void api.report({
            type: 'drop-files',
            generation: boundGeneration,
            paths: extracted.paths,
            mode: 'organize',
          }).catch(() => {
            if (!state.disposed && state.generation === boundGeneration) {
              setStatus('附带文件整理发送失败，请检查文件是否可读后重试~', 6000)
              syncInput()
            }
          })
        })()
        return
      }
      chatOverlay.pushChatTurn(
        'user',
        text || (selectedMode === 'kb' ? '存入知识库' : '帮我看看这些文件'),
        fileNames,
      )
      state.voiceTranscriptPending = false
      chatOverlay.setPending(true)
      host.syncLivingRigState()
      syncInput()
      const shape = state.current
      if (shape !== undefined && shape.appearance.generation === boundGeneration) {
        if (shape.sleep !== 'awake') {
          shape.softSleeping = false
          host.setSleepPhase(shape, 'awake')
        }
        const eatClip = findPreferredClip(shape, ['吃饭·碗饭', '吃饭团', '吃白饭'])
          ?? selectPreferredFeedingActions(shape.appearance.catalog.actions)[0]
        if (eatClip !== undefined) {
          host.cancelHostCommands(shape)
          motionRunner.stopMotion(shape)
          host.playLocal(shape, eatClip, false)
        }
      }
      const hasGift = filesToSend.some(isGiftMediaFile)
      setStatus(hasGift ? '嗷呜~ 正在抽帧品尝你附带的画面…' : '嗷呜~ 正在阅读你附带的文件…', 8000)
      void (async () => {
        const extracted = await extractPetFilesPayload(filesToSend, doc, view, api.getPathForFile, selectedMode)
        if (state.disposed || state.generation !== boundGeneration) return
        const combinedInlineText = text.length > 0
          ? (extracted.inlineText ? `${text}\n\n${extracted.inlineText}`.slice(0, 8000) : text)
          : extracted.inlineText
        if (extracted.paths.length === 0 && extracted.inlineImages.length === 0 && combinedInlineText === undefined) {
          chatOverlay.setPending(false)
          setStatus('没有读到可用的文件内容哦~', 5000)
          return
        }
        void api.report({
          type: 'drop-files',
          generation: boundGeneration,
          paths: extracted.paths,
          ...(extracted.inlineImages.length > 0 ? { inlineImages: extracted.inlineImages } : {}),
          ...(combinedInlineText !== undefined ? { inlineText: combinedInlineText } : {}),
          mode: selectedMode,
        }).catch(() => {
          if (!state.disposed && state.generation === boundGeneration) {
            chatOverlay.setPending(false)
            setStatus('附带文件发送失败，请检查文件是否可读后重试~', 6000)
            syncInput()
          }
        })
      })()
      return
    }
    if (!text) { setStatus('消息须为 1–4096 个字符。', 6000); return }
    audioCtrl.unlockAudioOnGesture()
    // 同一文本的重试沿用 requestId；Host 已记录过该身份时不会重复 followup。
    const requestId = state.pendingInput?.text === text ? state.pendingInput.requestId : view.crypto.randomUUID()
    if (!state.chatInputs.has(requestId) && state.chatInputs.size >= 20) {
      setStatus('待处理消息已满，请先处理发送失败的消息。', 6000)
      return
    }
    const previous = state.chatInputs.get(requestId)
    if (previous !== undefined && previous.attempts.size >= 128) {
      setStatus('此消息重试次数已达上限，请处理未确认消息。', 6000)
      return
    }
    if (previous?.timer !== undefined) clearTimeout(previous.timer)
    state.pendingInput = { text, requestId }
    const attemptId = view.crypto.randomUUID()
    const item = {
      text,
      failed: false,
      unconfirmed: false,
      attemptId,
      attempts: new Set([...(previous?.attempts ?? []), attemptId]),
      timer: undefined as ReturnType<typeof setTimeout> | undefined,
    }
    state.chatInputs.set(requestId, item)
    const markUnconfirmed = (): void => {
      if (!valid() || state.chatInputs.get(requestId) !== item || item.failed) return
      if (item.timer !== undefined) clearTimeout(item.timer)
      item.timer = undefined
      item.failed = true
      item.unconfirmed = true
      host.renderFailedInputs()
      setStatus('发送未确认，可在聊天中恢复或移除。', 6000)
      if (state.pendingInput?.requestId === requestId && dom.input.value === '') {
        dom.composer.hidden = false
        host.renderStagedFiles()
        chatOverlay.renderChatLog()
        host.syncLivingRigState()
        dom.input.value = item.text
        dom.input.focus()
        hooks.requestInputSync()
      }
    }
    item.timer = setTimeout(markUnconfirmed, 120_000)
    host.renderFailedInputs()
    chatOverlay.pushChatTurn('user', text)
    state.voiceTranscriptPending = false
    chatOverlay.setPending(true)
    setStatus('正在想…', 8000)
    const shape = state.current
    if (
      shape !== undefined
      && shape.appearance.generation === boundGeneration
      && shape.sleep === 'awake'
      && shape.motion === undefined
      && !shape.callSpeaking
      && shape.commands.size === 0
    ) {
      const thinkClip = choreography.chooseNoticeCueClip(
        shape.appearance.catalog.actions,
        shape.failedLocals,
        shape.facing,
        'think',
        state.companionState,
        Date.now(),
      )
      if (thinkClip !== undefined) host.playLocal(shape, thinkClip, false)
      const submitMetrics = layoutCtrl.getAnchorMetrics()
      stageFx.pulseMoodEmote('note', submitMetrics.centerX + submitMetrics.width * 0.18, Math.max(18, submitMetrics.centerY - submitMetrics.height * 0.32))
    }
    void api.report({ type: 'input-request', generation: boundGeneration, text, requestId, attemptId }).catch(() => {
      markUnconfirmed()
    })
    dom.input.value = ''
    dom.composer.hidden = true
    host.renderStagedFiles()
    chatOverlay.renderChatLog()
    host.syncLivingRigState()
    syncInput()
  })
}

/**
 * 为指定渲染代际绑定所有 DOM 交互事件、拖放浮层、触觉反应、语音控制与输入区域同步。
 * @param host - 交互宿主依赖。
 * @param boundGeneration - 当前绑定的渲染代际号。
 */
export function bindPetDocumentInteractions(host: PetInteractionsHost, boundGeneration: number): void {
  const {
    document: doc, view, container, api, dom, state, hooks,
    affect, livingRig, bubbleTimer, bubbleView, chatOverlay, menuCtrl,
    motionRunner, layoutCtrl, audioCtrl, on, addBindingCleanup,
  } = host
  const { setStatus } = bubbleView

  host.clearBindings()
  const session: InteractionSession = {
    interactive: false,
    bodyHovered: false,
    dockHovered: false,
    feedTrayHovered: false,
    feedTrayTimer: undefined,
    pttHoldTimer: undefined,
    pttActive: false,
    pttPointerId: undefined,
    suppressNextCallClick: false,
    headStrokeAccumPx: 0,
    headStrokeLastX: undefined,
    headStrokeLastAt: 0,
    headStrokeMidCueFired: false,
    lastHeadSootheUiAt: Number.NEGATIVE_INFINITY,
    keyboardFocus: true,
    composing: false,
    dockTimer: undefined,
    dragPointer: undefined,
    lastApproachPulseAt: Number.NEGATIVE_INFINITY,
  }

  const cancelDockTimer = (): void => {
    if (session.dockTimer !== undefined) clearTimeout(session.dockTimer)
    session.dockTimer = undefined
  }
  const cancelFeedTrayTimer = (): void => {
    if (session.feedTrayTimer !== undefined) clearTimeout(session.feedTrayTimer)
    session.feedTrayTimer = undefined
  }
  const closeFeedTray = (): void => {
    cancelFeedTrayTimer()
    session.feedTrayHovered = false
    dom.feedTray.hidden = true
  }
  const valid = (): boolean => !state.disposed && state.generation === boundGeneration
  const dragMotion = () => motionRunner.dragMotion()

  const endPttHold = (emitReport: boolean): void => {
    if (session.pttHoldTimer !== undefined) {
      clearTimeout(session.pttHoldTimer)
      session.pttHoldTimer = undefined
    }
    if (session.pttPointerId !== undefined && typeof dom.call.hasPointerCapture === 'function' && dom.call.hasPointerCapture(session.pttPointerId)) {
      try { dom.call.releasePointerCapture(session.pttPointerId) } catch (_capErr) { /* Pointer already released. */ }
    }
    session.pttPointerId = undefined
    if (!session.pttActive) return
    session.pttActive = false
    state.dockPttActive = false
    dom.call.classList.remove('is-ptt-active')
    if (emitReport && valid()) {
      host.report({ type: 'ptt-voice', generation: boundGeneration, active: false })
      if (!bubbleTimer.isInteractiveLock() && !state.pttFailureNoticeActive) setStatus('已松开对讲，正在处理…', 3000)
    }
  }

  let syncInput = (): void => {}
  const dropCtrl = createPetDropFilesController({
    document: doc,
    view,
    container,
    dropOverlay: dom.dropOverlay,
    dropBadge: dom.dropBadge,
    dropAskPill: dom.dropAskPill,
    dropKbPill: dom.dropKbPill,
    dropOrganizePill: dom.dropOrganizePill,
    valid,
    isDisposed: () => state.disposed,
    getGeneration: () => state.generation,
    getBoundGeneration: () => boundGeneration,
    getPathForFile: api.getPathForFile,
    getPetName: host.resolvePetName,
    onDragEnterPreview: (isMedia) => {
      if (state.current !== undefined && state.current.sleep === 'awake') {
        const previewName = isMedia ? '拆礼物' : '期待开饭'
        const previewClip = findPreferredClip(state.current, [previewName])
        if (previewClip !== undefined) {
          host.cancelHostCommands(state.current)
          motionRunner.stopMoveOnly(state.current)
          host.playLocal(state.current, previewClip, true)
        }
      }
      if (!bubbleTimer.isInteractiveLock()) {
        setStatus(isMedia ? '哇！是图片或视频小礼物吗？松手喂给我看~' : '嗅嗅~ 是文件！松手即问、存知识库或整理到仓库~', 6000)
      }
    },
    onDragAbandoned: () => {
      if (state.current?.sleep === 'awake') host.resumeWork(state.current)
    },
    onDropStarted: (files, mode) => {
      const shape = state.current
      if (shape !== undefined && shape.appearance.generation === boundGeneration) {
        if (shape.sleep !== 'awake') {
          shape.softSleeping = false
          host.setSleepPhase(shape, 'awake')
        }
        if (mode !== 'organize') {
          const eatClip = findPreferredClip(shape, ['吃饭·碗饭', '吃饭团', '吃白饭'])
            ?? selectPreferredFeedingActions(shape.appearance.catalog.actions)[0]
          if (eatClip !== undefined) {
            host.cancelHostCommands(shape)
            motionRunner.stopMotion(shape)
            host.playLocal(shape, eatClip, false)
          }
          host.clearNegativeChatAffect()
          affect.onFeeding('meal')
        }
        host.syncFacingWithPrimarySide(shape)
        host.syncLivingRigState()
      }
      if (mode === 'organize') {
        state.voiceTranscriptPending = false
        setStatus('正在帮你收纳整理文件…', 8000)
        return
      }
      const hasGift = files.some(isGiftMediaFile)
      const droppedNames = files.map((file, idx) => file.name || `文件 ${String(idx + 1)}`)
      chatOverlay.pushChatTurn('user', hasGift ? '拖入图片/视频' : '拖入文件', droppedNames)
      state.voiceTranscriptPending = false
      chatOverlay.setPending(true)
      setStatus(hasGift ? '嗷呜~ 正在抽帧品尝你投喂的画面…' : '嗷呜~ 大口嚼嚼正在读取文件…', 8000)
    },
    onDropPayload: (payload) => {
      void api.report({
        type: 'drop-files',
        generation: payload.generation,
        paths: payload.paths,
        ...(payload.inlineImages !== undefined ? { inlineImages: payload.inlineImages } : {}),
        ...(payload.inlineText !== undefined ? { inlineText: payload.inlineText } : {}),
        mode: payload.mode,
      }).catch(() => {
        if (!state.disposed && state.generation === payload.generation) {
          chatOverlay.setPending(false)
          setStatus('拖入文件发送失败，请检查文件是否可读后重试~', 6000)
          syncInput()
        }
      })
    },
    onEmptyDrop: () => {
      chatOverlay.setPending(false)
      setStatus('没有读到可用的文件内容哦~', 5000)
    },
    syncInput: () => { syncInput() },
  })

  hooks.resetDock = () => {
    cancelDockTimer()
    closeFeedTray()
    session.dockHovered = false
    session.bodyHovered = false
    dom.dock.classList.remove('is-visible')
  }
  addBindingCleanup(() => {
    cancelDockTimer()
    closeFeedTray()
    dropCtrl.clearDropOverlay()
    endPttHold(false)
    dom.dock.classList.remove('is-visible')
  })

  syncInput = (): void => {
    if (!valid()) return
    host.syncEdgePeekSuppression()
    const holdDock = session.bodyHovered || session.dockHovered || session.feedTrayHovered || dom.menu.open
      || !dom.composer.hidden || !dom.callPanel.hidden || session.pttActive
      || (session.keyboardFocus && (dom.dock.contains(doc.activeElement) || dom.feedTray.contains(doc.activeElement)))
    if (holdDock) cancelDockTimer()
    else if (dom.dock.classList.contains('is-visible') && session.dockTimer === undefined) {
      session.dockTimer = setTimeout(() => {
        session.dockTimer = undefined
        if (!valid()) return
        closeFeedTray()
        dom.dock.classList.remove('is-visible')
        syncInput()
      }, 2000)
    }
    layoutCtrl.layoutStatus()
    const { rects, body: bodyRect } = layoutCtrl.collectInputHitRegions({
      holdDock,
      isExternalDragging: dropCtrl.isExternalDragging(),
    })
    const panelOpen = !dom.composer.hidden || state.todoPanel !== undefined
    const pttHoldCapturing = session.pttActive || session.pttHoldTimer !== undefined || state.chipPttCapturing
    host.native(api.input(boundGeneration, {
      interactive: session.interactive || dropCtrl.isExternalDragging() || pttHoldCapturing,
      dragging: dragMotion() !== undefined,
      menuOpen: dom.menu.open,
      ...(panelOpen ? { panelOpen } : {}),
      ...(pttHoldCapturing ? {} : { rects, body: bodyRect }),
      overlayRects: menuCtrl.getKeepAliveRects(),
    }), boundGeneration)
  }

  const closeComposer = (): void => {
    if (!dom.composer.hidden) session.composing = false
    dom.composer.hidden = true
    host.renderStagedFiles()
    chatOverlay.renderChatLog()
    host.syncLivingRigState()
    syncInput()
  }
  hooks.closeComposerFromOverlay = closeComposer

  const closeOverlays = (): void => {
    session.composing = false
    menuCtrl.closeMenu()
    closeComposer()
    host.closeTodo()
  }

  const showTodo = (_shape: Shape): void => {
    host.closeTodo()
    menuCtrl.closeMenu()
    closeComposer()
    state.todoPanel = createPetTodoPanel({
      list: () => host.requestTodo({ action: 'list' }),
      add: draft => host.requestTodo({ action: 'add', ...draft }),
      update: (id, patch, expectedUpdatedAt) => host.requestTodo({ action: 'update', id, patch, expectedUpdatedAt }),
      remove: (id, expectedUpdatedAt) => host.requestTodo({ action: 'remove', id, expectedUpdatedAt }),
    })
    dom.anchor.append(state.todoPanel.el)
    const panel = state.todoPanel.el
    const layoutTodo = (): void => {
      if (!valid() || state.todoPanel?.el !== panel) return
      layoutCtrl.layoutTodoPanel(panel)
      syncInput()
    }
    if (typeof view.ResizeObserver === 'function') {
      state.todoObserver = new view.ResizeObserver(layoutTodo)
      state.todoObserver.observe(panel)
    }
    layoutTodo()
    void state.todoPanel.refresh()
      .catch(() => { /* Todo panel renders its own inline error state on refresh failure. */ })
      .finally(() => { if (valid()) syncInput() })
    syncInput()
  }

  const showChat = (draft?: string): void => {
    closeFeedTray()
    dom.composer.hidden = false
    dom.callPanel.hidden = true
    if (draft !== undefined && draft.trim().length > 0) {
      dom.input.value = draft
      try { dom.input.setSelectionRange(draft.length, draft.length) } catch (_selErr) { /* Ignore selection range error. */ }
    }
    host.renderStagedFiles()
    chatOverlay.renderChatLog()
    menuCtrl.closeMenu()
    livingRig.pulsePresence(0.85)
    host.syncLivingRigState()
    dom.input.focus()
    syncInput()
  }
  hooks.openComposerFromBubble = showChat

  const toggleSleep = (shape: Shape): void => {
    host.startSleep(shape)
    menuCtrl.renderActions()
    menuCtrl.closeMenu()
  }
  hooks.menuToggleSleep = () => { if (state.current !== undefined) toggleSleep(state.current) }
  hooks.menuShowTodo = () => { if (state.current !== undefined) showTodo(state.current) }
  hooks.menuResetHome = () => { if (state.current !== undefined) { motionRunner.returnHome(state.current); menuCtrl.closeMenu() } }
  hooks.requestInputSync = syncInput

  // 前台提交包含没有命令回执的内部idle；以真实is-front切换更新命中，而非猜测加载/帧回调顺序。
  const frontObserver = new view.MutationObserver(() => {
    if (valid()) { layoutCtrl.updateBodyHit(); syncInput() }
  })
  frontObserver.observe(dom.stage, { subtree: true, attributes: true, attributeFilter: ['class'] })
  addBindingCleanup(() => { frontObserver.disconnect() })

  hooks.cancelTransientOverlay = () => {
    host.closeScorePopup()
    menuCtrl.closeMenu()
    syncInput()
  }

  hooks.releaseInput = (preserveDockDelay) => {
    const pointerId = session.dragPointer
    session.dragPointer = undefined
    endPttHold(true)
    dropCtrl.clearDropOverlay()
    closeFeedTray()
    if (state.current?.motion?.kind === 'drag') motionRunner.stopMotion(state.current)
    session.interactive = false
    state.statusHovered = false
    session.bodyHovered = false
    session.dockHovered = false
    hooks.syncBubbleHover()
    state.hoverPillVisible = false
    host.syncStatusPill()
    session.keyboardFocus = false
    if (!preserveDockDelay) {
      cancelDockTimer()
      dom.dock.classList.remove('is-visible')
    }
    host.closeScorePopup()
    if (preserveDockDelay) menuCtrl.closeMenu()
    else closeOverlays()
    menuCtrl.clearStackOnly()
    if (pointerId !== undefined && typeof dom.body.hasPointerCapture === 'function'
      && dom.body.hasPointerCapture(pointerId)) dom.body.releasePointerCapture(pointerId)
    if (preserveDockDelay) syncInput()
    else host.native(api.input(boundGeneration, { interactive: false, dragging: false, menuOpen: false }), boundGeneration)
  }

  hooks.syncBubbleHover = (): void => {
    const hoveredAny = state.statusHovered || session.bodyHovered || session.dockHovered
    if (hoveredAny) {
      bubbleTimer.setHovered(true, false)
      dom.status.dataset.bubblePaused = 'true'
    } else {
      bubbleTimer.setHovered(false, dom.status.classList.contains('is-on'))
      if (bubbleTimer.isSpeakingHold() || state.current?.callSpeaking === true) {
        dom.status.dataset.bubblePaused = 'true'
      } else {
        delete dom.status.dataset.bubblePaused
      }
    }
  }

  const isComposerEditing = (): boolean => !dom.composer.hidden && (
    session.composing
    || dom.input.value.trim().length > 0
    || state.stagedFiles.length > 0
    || view.document.activeElement === dom.input
  )

  const finishDrag = (shape: Shape, cancelled: boolean): void => {
    motionRunner.finishDrag(shape, cancelled, () => { session.dragPointer = undefined })
  }
  const cancelRelease = (): void => {
    if (!valid()) return
    const shape = state.current
    if (shape === undefined) return
    finishDrag(shape, true)
  }

  const startVoiceCall = (): void => {
    if (!valid()) return
    audioCtrl.stopVoice()
    closeComposer()
    menuCtrl.closeMenu()
    state.callRequested = true
    dom.callPanel.hidden = false
    dom.composer.hidden = true
    chatOverlay.renderChatLog()
    dom.callState.textContent = '正在接通…'
    setStatus('正在接通语音…', 8000)
    host.report({ type: 'call-request', generation: boundGeneration, requestId: view.crypto.randomUUID() })
    syncInput()
  }

  const hangupVoiceCall = (): void => {
    if (!valid()) return
    menuCtrl.closeMenu()
    dom.callState.textContent = '正在挂断…'
    host.report({ type: 'call-control', generation: boundGeneration, action: 'hangup' })
    syncInput()
  }
  hooks.menuToggleCall = () => {
    if (state.callRequested) hangupVoiceCall()
    else startVoiceCall()
  }

  const sharedActions: SharedInteractionActions = {
    valid,
    syncInput,
    closeFeedTray,
    cancelFeedTrayTimer,
    endPttHold,
    closeComposer,
    closeOverlays,
    showTodo,
    showChat,
    toggleSleep,
    isComposerEditing,
    finishDrag,
    cancelRelease,
    startVoiceCall,
    hangupVoiceCall,
  }

  bindHoverAndOverlayHandlers(host, boundGeneration, session, sharedActions)
  bindPointerDragAndTactileHandlers(host, boundGeneration, session, sharedActions)
  menuCtrl.bind(on, boundGeneration)
  bindDockFeedAndVoiceHandlers(host, boundGeneration, session, sharedActions)
  dropCtrl.bind(on)
  bindComposerAndFileHandlers(host, boundGeneration, session, sharedActions)
}
