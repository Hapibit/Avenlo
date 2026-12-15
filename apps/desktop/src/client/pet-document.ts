// Desktop's Vite source pass runs before Client artifacts; the emitted pet.js inlines this declared source entry.
import { createPetPlayer, type PetPlayerReceipt } from '@deepseek-ai/dsh-client-ui-avenlo-pet/src/client/player.ts'
import type { PetActionMeta } from '@deepseek-ai/dsh-avenlo-pet/types'
import type {
  PetDesktopEvent,
  PetDesktopLayout,
  PetRendererApi,
  PetRendererIdentity,
  PetTodoItem,
  PetTodoRequest,
  PetWorkSessionItem,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'
import {
  chooseEvent,
  chooseNext,
  chooseSleep,
  modulateSchedulerConfig,
} from '@deepseek-ai/dsh-client-ui-avenlo-pet/src/client/schedule.ts'
import { createPetActionChoreographer } from './pet-action-choreography.ts'
import { createPetAffect, type PetAffectPhase, type PetAffectReaction } from './pet-affect.ts'
import { createPetBubbleTimerController } from './pet-bubble-controller.ts'
import { createPetBubbleViewController, type PetBubbleInteractiveMeta } from './pet-bubble-view.ts'
import { createPetChatOverlayController } from './pet-chat-overlay.ts'
import { createPetContextMenuController } from './pet-context-menu.ts'
import { createPetLivingRig } from './pet-living-rig.ts'
import { createPetMotionRunner } from './pet-motion-runner.ts'
import { mountPetStageFx } from './pet-stage-fx.ts'
import { createPetTactileReactionHelper } from './pet-tactile-reactions.ts'
import { createPetWorkRailController } from './pet-work-rail.ts'
import {
  createHeartPulseManager,
  createPetAudioController,
  createPetDomTree,
  renderFailedInputsList,
  renderStagedFilesBar,
  syncDockQuickButtonsView,
  syncSpeakingBadgeView,
  syncStatusPillView,
} from './pet-document-dom.ts'
import {
  bindPetDocumentInteractions,
  type PetDocumentInteractionHooks,
} from './pet-document-interactions.ts'
import { createPetLayoutController } from './pet-document-layout.ts'
import { createPetProtocolHandler } from './pet-document-protocol.ts'
import {
  CHAT_AFFECT_GRACE_MS,
  createInitialPetDocumentState,
  createLocalCommand,
  findActionMeta,
  findPreferredClip,
  IDLE_DWELL_MS,
  isCompanionSilent,
  PET_LABELS,
  reasonCode,
  selectWorkAction,
  type PetDocumentOptions,
  type Shape,
  type WorkState,
} from './pet-document-types.ts'

export type { PetDocumentOptions } from './pet-document-types.ts'

/**
 * 接通沙箱桌宠文档与有限 preload，不连接 Host RPC 或麦克风。
 * 机械调度只读当前形象目录；语义动作仍由 Host 命令进入。
 * @param container 独占的文档容器。
 * @param api 仅专用 preload 提供的能力。
 * @param options 加载超时及文档测试的播放器注入。
 * @returns 卸载句柄，释放订阅、媒体与指针占用。
 */
export function mountPetDocument(container: HTMLElement, api: PetRendererApi, options: PetDocumentOptions): { dispose(): void } {
  const document = container.ownerDocument
  const view = document.defaultView
  if (!view || !Number.isFinite(options.loadTimeoutMs) || options.loadTimeoutMs <= 0) {
    throw new Error('invalid pet document environment')
  }
  const factory = options.createPlayer ?? createPetPlayer
  const state = createInitialPetDocumentState()
  const resolvePetName = (): string => state.companionState?.petName?.trim() || '大肥鱼'

  const affect = createPetAffect({ getPetName: resolvePetName })
  const choreography = createPetActionChoreographer(Math.random)
  const tactileReactions = createPetTactileReactionHelper()
  const dom = createPetDomTree(document, view, resolvePetName)
  const livingRig = createPetLivingRig(dom.rigLayer)

  let bindings: (() => void)[] = []
  const hooks: PetDocumentInteractionHooks = {
    resetDock: () => {},
    requestInputSync: () => {},
    openComposerFromBubble: () => {},
    closeComposerFromOverlay: () => {},
    menuToggleSleep: () => {},
    menuShowTodo: () => {},
    menuResetHome: () => {},
    menuToggleCall: () => {},
    cancelTransientOverlay: () => {},
    releaseInput: () => {},
    syncBubbleHover: () => {
      bubbleTimer.setHovered(state.statusHovered, dom.status.classList.contains('is-on'))
    },
  }

  const clearChatAffectGrace = (): void => {
    state.chatAffectGraceUntil = 0
    if (state.chatAffectGraceTimer !== undefined) {
      clearTimeout(state.chatAffectGraceTimer)
      state.chatAffectGraceTimer = undefined
    }
  }
  const clearNegativeChatAffect = (): void => {
    if (state.lastChatAffectMood === 'angry' || state.lastChatAffectMood === 'tsundere') {
      state.lastChatAffectMood = undefined
      if (state.lastChatAffectTimer !== undefined) {
        clearTimeout(state.lastChatAffectTimer)
        state.lastChatAffectTimer = undefined
      }
    }
  }
  const clearAffectAndGazeTimers = (): void => {
    clearChatAffectGrace()
    if (state.lastChatAffectTimer !== undefined) { clearTimeout(state.lastChatAffectTimer); state.lastChatAffectTimer = undefined }
    if (state.lastExplainReactionTimer !== undefined) {
      clearTimeout(state.lastExplainReactionTimer)
      state.lastExplainReactionTimer = undefined
    }
    if (state.noticeThinkTimer !== undefined) { clearTimeout(state.noticeThinkTimer); state.noticeThinkTimer = undefined }
    if (state.cursorStillnessTimer !== undefined) { clearTimeout(state.cursorStillnessTimer); state.cursorStillnessTimer = undefined }
    state.lastChatAffectMood = undefined
    state.lastExplainReaction = undefined
    state.listeningRigActive = false
    state.noticeThinkActive = false
    livingRig.setCursorTarget(0, 0)
    stageFx.setGazeHighlight(null)
  }
  const clearTailRush = (shape?: Shape): void => {
    if (state.tailRushTimer !== undefined) {
      clearTimeout(state.tailRushTimer)
      state.tailRushTimer = undefined
    }
    if (shape !== undefined) delete shape.element.dataset.tailRush
    if (state.current !== undefined) delete state.current.element.dataset.tailRush
  }
  const clearChatInputs = (): void => {
    for (const item of state.chatInputs.values()) if (item.timer !== undefined) clearTimeout(item.timer)
    state.chatInputs.clear()
  }
  const closeScorePopup = (): void => { state.scorePopup?.close(); state.scorePopup = undefined }
  const setChipPttCapturing = (next: boolean): void => {
    if (state.chipPttCapturing === next) return
    state.chipPttCapturing = next
    hooks.requestInputSync()
  }

  let syncLivingRigState = (): void => {}
  let syncEdgePeekSuppression = (): void => {}
  const syncStatusPill = (): void => { syncStatusPillView(dom, container, state) }
  const syncSpeakingBadge = (shape: Shape | undefined = state.current): void => {
    syncSpeakingBadgeView(dom, shape, state.current)
  }
  const syncDockQuickButtons = (): void => { syncDockQuickButtonsView(dom, state.current) }

  const clearExpiredStatus = (): void => {
    if (state.disposed) return
    audioCtrl.stopBubbleSpeechSfx()
    bubbleView.cancelPendingHold()
    bubbleView.clearHistory()
    dom.status.replaceChildren()
    dom.status.classList.remove('is-on', 'has-img', 'is-work', 'has-actions', 'is-speaking')
    dom.status.style.removeProperty('--pet-bubble-ttl')
    delete dom.status.dataset.bubblePaused
    state.statusHovered = false
    state.listeningRigActive = false
    state.noticeThinkActive = false
    if (state.noticeThinkTimer !== undefined) {
      clearTimeout(state.noticeThinkTimer)
      state.noticeThinkTimer = undefined
    }
    bubbleTimer.onCleared()
    state.pttFailureNoticeActive = false
    state.whisperStatus = false
    state.visibleReminder = undefined
    syncLivingRigState()
    syncStatusPill()
    syncSpeakingBadge()
    hooks.requestInputSync()
  }
  const syncBubbleProgressTtl = (ttlMs: number): void => {
    if (state.disposed || !dom.status.classList.contains('is-on')) return
    dom.status.style.setProperty('--pet-bubble-ttl', `${String(Math.max(1000, Math.round(ttlMs)))}ms`)
    const existing = dom.status.querySelector('.pet-bubble-progress')
    if (existing !== null) {
      const fresh = document.createElement('span')
      fresh.className = 'pet-bubble-progress'
      fresh.setAttribute('aria-hidden', 'true')
      existing.replaceWith(fresh)
    }
  }
  const bubbleTimer = createPetBubbleTimerController(clearExpiredStatus, syncBubbleProgressTtl)

  const audioCtrl = createPetAudioController({
    view,
    document,
    container,
    state,
    isSpeakingHold: () => bubbleTimer.isSpeakingHold(),
    getAffectSnapshot: () => affect.snapshot(),
  })

  const native = (promise: Promise<void>, sentGeneration: number): void => {
    void promise.catch(() => { if (!state.disposed && state.generation === sentGeneration) setStatus(PET_LABELS.bridgeFailed, 6000) })
  }
  const report = (event: PetDesktopEvent): void => { native(api.report(event), event.generation) }
  const failReminder = (): void => {
    const pending = state.pendingReminder
    if (!pending) return
    state.pendingReminder = undefined
    report({ type: 'reminder-receipt', generation: pending.generation, requestId: pending.id, displayed: false })
  }

  const bubbleView = createPetBubbleViewController({
    document,
    view,
    status: dom.status,
    bubbleTimer,
    tactileReactions,
    isDisposed: () => state.disposed,
    getGeneration: () => state.generation,
    isControlsMounted: () => state.controlsMounted,
    isCallSpeaking: () => state.current?.callSpeaking === true,
    isCallRequested: () => state.callRequested,
    isPttFailureNoticeActive: () => state.pttFailureNoticeActive,
    setPttFailureNoticeActive: (next) => { state.pttFailureNoticeActive = next },
    setChipPttCapturing,
    onResetBubbleMeta: () => {
      state.statusCaption = undefined
      state.whisperStatus = false
      state.visibleReminder = undefined
      state.listeningRigActive = false
      state.noticeThinkActive = false
      if (state.noticeThinkTimer !== undefined) {
        clearTimeout(state.noticeThinkTimer)
        state.noticeThinkTimer = undefined
      }
    },
    layoutStatus: () => { layoutCtrl.layoutStatus() },
    requestInputSync: () => { hooks.requestInputSync() },
    onBubbleVisibilityChange: () => {
      if (!dom.status.classList.contains('is-on')) {
        state.statusHovered = false
        hooks.syncBubbleHover()
      }
      syncEdgePeekSuppression()
      syncLivingRigState()
      syncStatusPill()
      syncSpeakingBadge()
    },
    onBubbleHoverSync: (interactiveOrScrollable) => {
      if (!interactiveOrScrollable) state.statusHovered = false
      hooks.syncBubbleHover()
    },
    onBubblePresented: ({ text, isRecallSwap, hasImage, hasDetail }) => {
      if (isRecallSwap || hasImage || hasDetail) {
        audioCtrl.stopBubbleSpeechSfx()
        return
      }
      audioCtrl.playBubbleSpeechSfx(text)
    },
    onBubbleCleared: () => { audioCtrl.stopBubbleSpeechSfx() },
    onUserGesture: () => { audioCtrl.unlockAudioOnGesture() },
    openComposerFromBubble: (draft) => { hooks.openComposerFromBubble(draft) },
    report: (event) => { report(event) },
  })
  const { setStatus } = bubbleView

  const setWhisperStatus = (text: string, ttl: number, image?: string, interactiveMeta?: PetBubbleInteractiveMeta): void => {
    setStatus(text, ttl, image, undefined, interactiveMeta)
    state.whisperStatus = true
  }
  const clearLocalWhisper = (): void => {
    state.pendingWhisper = undefined
    if (state.whisperTimer !== undefined) clearTimeout(state.whisperTimer)
    state.whisperTimer = undefined
    if (state.whisperStatus) setStatus('')
  }

  container.dataset.petSleepPhase = 'awake'
  setStatus(PET_LABELS.waiting)

  const chatOverlay = createPetChatOverlayController(
    document,
    dom.chatLog,
    dom.composer,
    6,
    () => { hooks.requestInputSync() },
    resolvePetName,
    () => {
      if (state.disposed || state.generation <= 0) return
      hooks.closeComposerFromOverlay()
      report({ type: 'bubble-action', generation: state.generation, actionId: 'promote-session' })
    },
  )

  const renderStagedFiles = (): void => {
    renderStagedFilesBar(document, dom, state.stagedFiles, state.stagedFileMode)
  }
  const clearStagedFiles = (): void => {
    state.stagedFiles = []
    state.stagedFileMode = 'ask'
    dom.filePicker.value = ''
    renderStagedFiles()
  }
  const renderFailedInputs = (): void => {
    renderFailedInputsList(document, dom, state.chatInputs)
    hooks.requestInputSync()
  }

  const workRailCtrl = createPetWorkRailController({
    document,
    rail: dom.workRail,
    onOpenSession: (sessionId) => {
      if (state.disposed || state.generation <= 0) return
      audioCtrl.unlockAudioOnGesture()
      const metrics = layoutCtrl.getAnchorMetrics()
      stageFx.pulseMoodEmote('sparkle', metrics.centerX + metrics.width * 0.14, Math.max(18, metrics.centerY - metrics.height * 0.28))
      report({ type: 'bubble-action', generation: state.generation, actionId: 'open-session', sessionId })
    },
    onLayoutChange: () => { hooks.requestInputSync() },
  })

  const stageFx = mountPetStageFx(container, dom.anchor)
  container.replaceChildren(dom.anchor, dom.menu, stageFx.element)
  state.controlsMounted = true

  const layoutCtrl = createPetLayoutController({
    document,
    view,
    container,
    dom,
    state,
    bodyBox: shape => motionRunner.bodyBox(shape),
    motionSpace: body => motionRunner.motionSpace(body),
    displayPanels: () => motionRunner.displayPanels(),
    stopMotion: (shape) => { motionRunner.stopMotion(shape) },
    moveWindow: (shape, x, y, width, height, transient) => { motionRunner.moveWindow(shape, x, y, width, height, transient) },
    isAffectUpset: () => affect.isUpset(),
    syncStatusPill,
    layoutMenu: () => { menuCtrl.layoutMenu() },
    requestInputSync: () => { hooks.requestInputSync() },
  })
  const edgePeekCtrl = layoutCtrl.edgePeek
  syncEdgePeekSuppression = layoutCtrl.syncEdgePeekSuppression
  const evaluateEdgePeekAtRest = layoutCtrl.evaluateEdgePeekAtRest

  const heartPulse = createHeartPulseManager(
    document,
    container,
    dom.body,
    () => layoutCtrl.geometry.normalWindow,
    () => state.disposed,
  )

  syncLivingRigState = (): void => {
    const shape = state.current
    const phase = affect.snapshot().phase
    if (phase !== 'sulking') {
      state.sulkingReportedForEpisode = false
    }
    const isSleeping = shape === undefined || shape.disposed || shape.sleep !== 'awake'
    const isSulking = phase === 'sulking'
    const isDragging = shape?.motion !== undefined
    const isHidden = Boolean(container.hidden) || document.hidden
    const isPanicHidden = container.dataset.panicHidden === 'true'
    livingRig.setState({
      sleeping: isSleeping,
      sulking: isSulking,
      dragging: isDragging,
      hidden: isHidden,
      panicHidden: isPanicHidden,
    })
    const effectiveWorkState: WorkState = shape?.work.state !== undefined && shape.work.state !== 'idle'
      ? shape.work.state
      : (state.noticeThinkActive ? 'thinking' : 'idle')
    livingRig.setBehaviorContext?.({
      workState: effectiveWorkState,
      ...(state.coDrivePhase === undefined ? {} : { coDrivePhase: state.coDrivePhase }),
      listening: state.listeningRigActive || !dom.composer.hidden,
      speaking: shape?.callSpeaking === true || state.lastSpeechLevel > 0.02,
      resting: state.companionState?.resting,
      sleeping: isSleeping,
      sulking: isSulking,
      chatAffect: state.lastChatAffectMood,
      mood: state.companionState?.mood,
      anger: state.companionState?.anger,
      reaction: state.lastExplainReaction,
    })
    if (isSleeping || isHidden || isPanicHidden) {
      state.lastSpeechLevel = 0
      state.listeningRigActive = false
      livingRig.setSpeechLevel(0, false)
      livingRig.setListening(false)
      stageFx.setVoicePulse(0, false)
    } else {
      livingRig.setListening(state.listeningRigActive || !dom.composer.hidden)
    }
    const wantSleepEmotes = !state.disposed
      && shape !== undefined
      && !shape.disposed
      && (shape.sleep === 'sleeping' || shape.softSleeping)
      && !isHidden
      && !isPanicHidden
      && !isCompanionSilent(state.companionState)
    if (wantSleepEmotes && state.sleepEmoteTimer === undefined) {
      state.sleepEmoteTimer = setInterval(() => {
        if (state.disposed || state.current === undefined || (state.current.sleep !== 'sleeping' && !state.current.softSleeping)) return
        const metrics = layoutCtrl.getAnchorMetrics()
        stageFx.pulseMoodEmote('zzz', metrics.centerX + metrics.width * 0.16, Math.max(18, metrics.centerY - metrics.height * 0.34))
      }, 5500)
    } else if (!wantSleepEmotes && state.sleepEmoteTimer !== undefined) {
      clearInterval(state.sleepEmoteTimer)
      state.sleepEmoteTimer = undefined
    }
    syncStatusPill()
    syncEdgePeekSuppression()
  }

  const reportTodoCancellation = (error: unknown): void => {
    console.warn('pet: todo cancellation failed', error instanceof Error ? error.name : typeof error)
  }
  function closeTodo(): void {
    state.todoObserver?.disconnect()
    state.todoObserver = undefined
    state.todoPanel?.dispose()
    state.todoPanel = undefined
    for (const [requestId, pending] of state.todoPending) {
      clearTimeout(pending.timer)
      void api.report({ type: 'todo-cancel', generation: pending.generation, requestId }).catch(reportTodoCancellation)
      pending.reject(new Error('待办面板已关闭'))
    }
    state.todoPending.clear()
  }
  const requestTodo = (request: PetTodoRequest): Promise<readonly PetTodoItem[]> => {
    if (state.rendererIdentity === undefined || state.disposed || state.todoPanel === undefined) {
      return Promise.reject(new Error('待办不可用'))
    }
    const requestId = view.crypto.randomUUID()
    const sentGeneration = state.generation
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!state.todoPending.delete(requestId)) return
        void api.report({ type: 'todo-cancel', generation: sentGeneration, requestId }).catch(reportTodoCancellation)
        reject(new Error('待办请求超时'))
      }, 15000)
      state.todoPending.set(requestId, { generation: sentGeneration, resolve, reject, timer })
      void api.report({ type: 'todo-request', generation: sentGeneration, requestId, request }).catch(() => {
        if (!state.todoPending.delete(requestId)) return
        clearTimeout(timer)
        reject(new Error('待办连接失败'))
      })
    })
  }

  const menuCtrl = createPetContextMenuController({
    document,
    view,
    container,
    body: dom.body,
    menu: dom.menu,
    actions: dom.actions,
    stopButton: dom.stop,
    hideButton: dom.hide,
    valid: () => !state.disposed && state.generation > 0,
    isDisposed: () => state.disposed,
    getGeometry: () => layoutCtrl.geometry,
    workAreas: () => layoutCtrl.workAreas(),
    getShapeState: () => state.current === undefined ? undefined : {
      generation: state.current.appearance.generation,
      sleeping: state.current.sleep !== 'awake',
      actions: state.current.appearance.catalog.actions,
    },
    canWhisper: () => state.rendererIdentity !== undefined && state.pendingWhisper === undefined,
    isCallRequested: () => state.callRequested,
    syncDockQuickButtons,
    requestInputSync: () => { hooks.requestInputSync() },
    onMenuClosedResume: () => { if (state.current?.sleep === 'awake') armNext(state.current) },
    report: (event) => { report(event) },
    onToggleSleep: () => { hooks.menuToggleSleep() },
    onRequestWhisper: (boundGeneration, meme) => {
      const requestId = view.crypto.randomUUID()
      state.pendingWhisper = { requestId, generation: boundGeneration, ...(meme === undefined ? {} : { imageName: meme }) }
      state.whisperTimer = setTimeout(() => {
        if (state.pendingWhisper?.requestId !== requestId || state.pendingWhisper.generation !== boundGeneration) return
        clearLocalWhisper()
        setWhisperStatus('碎碎念暂不可用，请稍后重试。', 6000)
      }, 120_000)
      setWhisperStatus('正在想一想…', 6000)
      void api.report({
        type: 'whisper-request',
        generation: boundGeneration,
        requestId,
        ...(meme === undefined ? {} : { imageName: meme }),
      }).catch(() => {
        if (state.pendingWhisper?.requestId !== requestId || state.pendingWhisper.generation !== boundGeneration) return
        clearLocalWhisper()
        setWhisperStatus('碎碎念暂不可用，请稍后重试。', 6000)
      })
    },
    onPanicToggle: (boundGeneration) => {
      report({ type: 'panic-toggle', generation: boundGeneration })
    },
    onBalanceRequest: (boundGeneration) => {
      setStatus('正在查询余额…', 6000)
      report({ type: 'balance-request', generation: boundGeneration })
      if (state.current !== undefined) playLocalEvent(state.current, 'balance')
    },
    onShowTodo: () => { hooks.menuShowTodo() },
    onResetHome: () => { hooks.menuResetHome() },
    onShowChat: () => { hooks.openComposerFromBubble() },
    onToggleCall: () => { hooks.menuToggleCall() },
    onUserGesture: () => { audioCtrl.unlockAudioOnGesture() },
  })

  const clearSchedule = (shape: Shape): void => {
    if (shape.timer !== undefined) clearTimeout(shape.timer)
    shape.timer = undefined
  }
  const clearShapeTimers = (shape: Shape): void => {
    clearSchedule(shape)
    motionRunner.stopMotion(shape)
  }
  const destroy = (shape: Shape | undefined): void => {
    if (!shape || shape.disposed) return
    shape.disposed = true
    if (shape === state.current) closeScorePopup()
    clearShapeTimers(shape)
    shape.squashAnimation?.cancel()
    shape.squashAnimation = undefined
    shape.player.dispose()
    shape.commands.clear()
    shape.element.remove()
  }
  const clearIdlePreview = (): void => {
    const shape = state.idlePreview
    state.idlePreview = undefined
    destroy(shape)
  }
  const clearBindings = (): void => {
    bubbleView.cancelPendingHold()
    hooks.releaseInput()
    for (const disposeBinding of bindings) disposeBinding()
    bindings = []
    hooks.releaseInput = () => {}
    state.statusHovered = false
    hooks.syncBubbleHover = () => {
      bubbleTimer.setHovered(state.statusHovered, dom.status.classList.contains('is-on'))
    }
    hooks.openComposerFromBubble = () => {}
    hooks.menuToggleSleep = () => {}
    hooks.menuShowTodo = () => {}
    hooks.menuResetHome = () => {}
    hooks.menuToggleCall = () => {}
  }
  const on = (target: EventTarget, name: string, listener: EventListener, capture = false): void => {
    target.addEventListener(name, listener, capture)
    bindings.push(() => { target.removeEventListener(name, listener, capture) })
  }

  const stopAmbient = (shape: Shape): void => {
    const id = shape.ambient
    shape.ambient = undefined
    shape.ambientIdle = undefined
    if (id !== undefined) shape.player.cancel(id)
  }
  const playLocal = (shape: Shape, action: PetActionMeta, loop: boolean): boolean => {
    if (shape.disposed || shape !== state.current) return false
    clearSchedule(shape)
    // 先登记命令身份，再调用可能同步回执的播放器；旧取消不能重新接管新动作。
    if (shape.ambient !== undefined) stopAmbient(shape)
    const command = createLocalCommand(shape, action)
    shape.ambient = command.commandId
    shape.ambientIdle = loop && action.pool === 'idle' ? 'loading' : undefined
    container.dataset.petAction = action.name
    const result = shape.player.play(command, { local: true, loop })
    if (result.accepted) {
      choreography.recordPlayed(action.name)
    } else {
      if (shape.ambient === command.commandId) { shape.ambient = undefined; shape.ambientIdle = undefined }
      console.log(`[avenlo-pet] local rejected action=${action.name} reason=${result.reason}`)
    }
    return result.accepted && shape.ambient === command.commandId
  }

  const computeDwellMs = (shape: Shape): number => {
    const isRichAppearance = shape.companionState !== undefined
      || shape.appearance.appearanceId === 'dsh-pet-original'
      || shape.appearance.catalog.actions.length >= 16
    if (!isRichAppearance) return IDLE_DWELL_MS
    const energy = Math.max(0, Math.min(1, shape.companionState?.mood?.energy ?? 0.58))
    const sleepy = Math.max(0, Math.min(1, shape.companionState?.vitals?.sleepiness ?? affect.snapshot().sleepiness))
    // 精力充沛时靠近 2500ms 灵动切换，困倦时靠近 5200ms 平缓呼吸，叠加轻量自然抖动。
    const baseMs = 3950 - energy * 1150 + sleepy * 950
    const jitterMs = (Math.random() - 0.5) * 760
    return Math.round(Math.max(2500, Math.min(5200, baseMs + jitterMs)))
  }

  const scheduleNext = (shape: Shape): void => {
    if (
      shape.disposed
      || shape !== state.current
      || shape.sleep !== 'awake'
      || shape.callSpeaking
      || shape.work.state !== 'idle'
      || shape.commands.size > 0
      || (shape.ambient !== undefined && !shape.ambientIdle)
      || shape.motion !== undefined
      || dom.menu.open
      || !dom.composer.hidden
    ) {
      return
    }
    const frequency = shape.behavior.frequency
    const available = shape.appearance.catalog.actions.filter(action => !shape.failedLocals.has(action.name))
    const recentSet = new Set(choreography.recentNames())
    const hasFreshTurn = available.some(item => item.pool === 'turn' && !recentSet.has(item.name))
    const hasFreshMove = available.some(item => item.pool === 'move' && !recentSet.has(item.name))
    const freshCategories = new Set(
      available
        .filter(item => item.pool === 'category' && item.category !== undefined && !recentSet.has(item.name))
        .map(item => item.category),
    )
    const antiRepeatPool = available.filter((action) => {
      if (action.pool === 'idle') return true
      if (action.pool === 'turn') return !hasFreshTurn || !recentSet.has(action.name)
      if (action.pool === 'move') return !hasFreshMove || !recentSet.has(action.name)
      if (action.pool === 'category') return !freshCategories.has(action.category) || !recentSet.has(action.name)
      return true
    })
    const baseConfig = {
      ...shape.appearance.catalog.scheduler,
      top: { idle: frequency.idle, turn: frequency.turn, move: frequency.move },
      action: frequency.action,
    }
    const config = modulateSchedulerConfig(baseConfig, antiRepeatPool, shape.companionState)
    const decision = chooseNext(antiRepeatPool, config, {
      facing: shape.facing,
      fixed: shape.behavior.fixed,
      sleeping: false,
      ...(shape.lastAction === undefined ? {} : { lastAction: shape.lastAction }),
    }, Math.random)
    if (decision.kind === 'none') return
    if (decision.kind === 'idle') {
      if (!shape.ambientIdle) playLocal(shape, decision.action, decision.loop)
      armNext(shape)
      return
    }
    if (decision.kind === 'move') {
      if (playLocal(shape, decision.action, false)) motionRunner.startMove(shape, decision.movement)
      return
    }
    shape.flipFacingOnEnd = decision.kind === 'turn'
    playLocal(shape, decision.action, false)
  }

  const syncFacingWithPrimarySide = (shape: Shape | undefined): void => {
    if (shape === undefined || shape.disposed) return
    const isSulking = affect.snapshot().phase === 'sulking'
    const primarySide = shape.companionState?.primarySide
    let desired: 'left' | 'right' | undefined
    if (primarySide === 'left' || primarySide === 'right') {
      desired = isSulking ? (primarySide === 'left' ? 'right' : 'left') : primarySide
      state.preSulkingFacing = undefined
    } else if (isSulking) {
      if (state.preSulkingFacing === undefined) {
        state.preSulkingFacing = shape.facing
        desired = shape.facing === 'left' ? 'right' : 'left'
      }
    } else if (state.preSulkingFacing !== undefined) {
      desired = state.preSulkingFacing
      state.preSulkingFacing = undefined
    }
    if (desired !== undefined && shape.facing !== desired) {
      shape.facing = desired
      shape.element.style.transform = shape.facing === 'right' ? 'scaleX(-1)' : ''
    }
  }

  const pickSpeakingCompanionClip = (shape: Shape): { action: PetActionMeta; loop: boolean } | undefined => (
    choreography.pickSpeakingClip(shape.appearance.catalog.actions, shape.failedLocals, shape.facing)
  )

  const reportSulkingIfEntered = (shape: Shape | undefined): void => {
    const phase: PetAffectPhase = affect.snapshot().phase
    if (phase !== 'sulking') {
      state.sulkingReportedForEpisode = false
      return
    }
    if (
      state.sulkingReportedForEpisode
      || state.disposed
      || shape === undefined
      || shape !== state.current
      || shape.appearance.generation !== state.generation
      || state.generation <= 0
    ) {
      return
    }
    state.sulkingReportedForEpisode = true
    report({ type: 'gesture', generation: state.generation, kind: 'sulking', gestureId: ++state.gestureSeq })
  }

  const applyAffectReaction = (
    shape: Shape,
    reaction: PetAffectReaction,
    originX = 0,
    originY = 0,
    reactionOptions?: { readonly skipClip?: boolean },
  ): boolean => {
    if (reaction.heartPulse) heartPulse.spawn(originX, originY)
    const forceUpsetBubble = reaction.triggerTailSlapFx === true
      || reaction.state.phase === 'warn'
      || reaction.state.phase === 'protest'
      || reaction.state.phase === 'tail-slap'
      || reaction.state.phase === 'sulking'
    if (reaction.bubbleText !== undefined && (forceUpsetBubble || !bubbleTimer.isInteractiveLock())) {
      setStatus(reaction.bubbleText, 4500)
    }
    const { centerX, centerY, width: anchorWidth, height: anchorHeight } = layoutCtrl.getAnchorMetrics()
    const clip = reactionOptions?.skipClip === true ? undefined : findPreferredClip(shape, reaction.preferredActions)
    const isScreenSlapClip = clip?.name === '用鲸鱼尾巴拍打屏幕'
    if (reaction.triggerTailSlapFx) {
      audioCtrl.playVoice('protest')
      clearTailRush(shape)
      shape.element.dataset.tailRush = 'true'
      const impactDelayMs = isScreenSlapClip ? 2667 : 0
      if (impactDelayMs === 0) audioCtrl.playTactileSound('shatter')
      stageFx.triggerTailSlap({
        anchorCenterX: centerX,
        anchorCenterY: centerY,
        anchorWidth,
        anchorHeight,
        impactDelayMs,
        holdMs: 850,
        fadeOutMs: 350,
        ...(impactDelayMs > 0 ? {
          onImpact: () => {
            if (!state.disposed && shape === state.current && shape.appearance.generation === state.generation) {
              audioCtrl.playTactileSound('shatter')
            }
          },
        } : {}),
      })
      if (!state.disposed && shape === state.current && shape.appearance.generation === state.generation && state.generation > 0) {
        report({ type: 'gesture', generation: state.generation, kind: 'tail-slap', gestureId: ++state.gestureSeq })
      }
      const scheduledGeneration = state.generation
      state.tailRushTimer = setTimeout(() => {
        state.tailRushTimer = undefined
        if (state.disposed || shape.disposed || shape !== state.current || shape.appearance.generation !== scheduledGeneration) return
        delete shape.element.dataset.tailRush
        if (affect.snapshot().phase === 'tail-slap') {
          affect.enterSulkingAfterTailSlap()
          syncFacingWithPrimarySide(shape)
          reportSulkingIfEntered(shape)
          syncLivingRigState()
        }
      }, isScreenSlapClip ? 4850 : 1150)
    } else {
      if (reaction.state.phase === 'protest') {
        const normalWindow = layoutCtrl.geometry.normalWindow
        stageFx.pulseVeinBadge(centerX + normalWindow.width * 0.2, Math.max(16, centerY - normalWindow.height * 0.3))
      }
      if (reaction.state.phase === 'sulking') {
        reportSulkingIfEntered(shape)
      }
      if (reaction.state.phase === 'normal') {
        stageFx.sootheTailSlap()
      }
    }
    syncFacingWithPrimarySide(shape)
    syncLivingRigState()
    if (reactionOptions?.skipClip === true) {
      return false
    }
    state.pendingFollowUpAction = reaction.followUpAction
    if (clip !== undefined && playLocal(shape, clip, false)) {
      return true
    }
    state.pendingFollowUpAction = undefined
    return false
  }

  const armNext = (shape: Shape): void => {
    clearSchedule(shape)
    if (shape.ambientIdle === 'loading') return
    shape.timer = setTimeout(() => { shape.timer = undefined; scheduleNext(shape) }, computeDwellMs(shape))
  }
  const enterDwell = (shape: Shape): void => {
    if (shape.ambient === undefined && shape.commands.size === 0 && shape.motion === undefined) {
      const idle = shape.appearance.catalog.actions.find(action => action.pool === 'idle' && !shape.failedLocals.has(action.name))
      if (idle !== undefined) playLocal(shape, idle, true)
    }
    armNext(shape)
  }

  const applyWork = (
    shape: Shape,
    workState: WorkState,
    task: string | null,
    sessions?: readonly PetWorkSessionItem[],
  ): void => {
    const previousState = shape.work.state
    if (shape.work.state !== workState || shape.work.task !== task) shape.failedLocals.clear()
    shape.work.state = workState
    shape.work.task = task
    const retainedSessions = workState === 'idle'
      ? sessions?.filter(item => item.state === 'success' || item.state === 'error')
      : sessions
    shape.work.sessions = retainedSessions !== undefined && retainedSessions.length > 0 ? retainedSessions : undefined
    const multiSession = (sessions?.length ?? 0) > 1
    if (shape.disposed || shape !== state.current || shape.sleep !== 'awake' || !multiSession) {
      workRailCtrl.clear()
    } else {
      workRailCtrl.update(sessions ?? [])
    }
    syncLivingRigState()
    hooks.requestInputSync()
    if (shape.disposed || shape !== state.current || shape.sleep !== 'awake' || shape.commands.size > 0) return
    if (previousState !== workState && (workState === 'waiting' || workState === 'success' || workState === 'error')) {
      const workMetrics = layoutCtrl.getAnchorMetrics()
      const fxX = workMetrics.centerX + workMetrics.width * 0.2
      const fxY = Math.max(18, workMetrics.centerY - workMetrics.height * 0.3)
      stageFx.pulseMoodEmote(workState === 'success' ? 'sparkle' : workState === 'error' ? 'sweat' : 'note', fxX, fxY)
      if (workState === 'success') audioCtrl.maybePlayWorkDoneVoice()
      else if (workState === 'error') audioCtrl.playVoice('error')
    }
    stopAmbient(shape)
    motionRunner.stopMoveOnly(shape)
    shape.work.local = undefined
    if (workState === 'idle') { enterDwell(shape); return }
    const action = selectWorkAction(shape, workState)
    const terminal = workState === 'success' || workState === 'error'
    if (workState !== 'thinking' && !multiSession) {
      const stateLabel = ({
        working: '处理中',
        result: '整理结果中',
        waiting: '等待处理',
        success: '本轮完成',
        error: '执行失败',
        thinking: '思考中',
      }[workState])
      const label = task ? task : stateLabel
      if (!bubbleTimer.isInteractiveLock() && affect.snapshot().phase !== 'tail-slap') {
        setStatus(label, terminal ? 10000 : 6000, undefined, task ? stateLabel : undefined)
      }
      if (terminal && shape.behavior.switches.notifications) {
        try { new Notification('桌宠', { body: label }) } catch { /* 通知权限不可用时保持气泡反馈。 */ }
      }
    } else if (workState !== 'thinking' && terminal && shape.behavior.switches.notifications) {
      const stateLabel = workState === 'success' ? '本轮完成' : '执行失败'
      const label = task ? task : stateLabel
      try { new Notification('桌宠', { body: label }) } catch { /* 通知权限不可用时保持气泡反馈。 */ }
    }
    if (!action) { armNext(shape); return }
    playLocal(shape, action, !terminal)
    shape.work.local = shape.ambient
  }

  const resumeWork = (shape: Shape): void => {
    if (shape.commands.size > 0) return
    if (shape.motion !== undefined) return
    if (shape === state.current && shape.sleep === 'awake' && edgePeekCtrl.isEnabled()) {
      evaluateEdgePeekAtRest()
    }
    if (shape.callSpeaking && shape.sleep === 'awake') {
      if (shape.work.state !== 'idle' && shape.work.sessions !== undefined && shape.work.sessions.length > 1) {
        workRailCtrl.update(shape.work.sessions)
      }
      // 说话不打断正在播放的非待机动作或工作动画，待动作自然结束再切口型片段。
      if (
        (shape.ambient !== undefined && !shape.ambientIdle && shape.ambient !== shape.callAmbient)
        || (shape.work.state !== 'idle' && shape.work.local !== undefined)
      ) {
        return
      }
      const graceRemainingMs = state.chatAffectGraceUntil - Date.now()
      if (graceRemainingMs > 0 && shape.ambient !== undefined && !shape.ambientIdle) {
        if (state.chatAffectGraceTimer !== undefined) clearTimeout(state.chatAffectGraceTimer)
        state.chatAffectGraceTimer = setTimeout(() => {
          state.chatAffectGraceTimer = undefined
          state.chatAffectGraceUntil = 0
          if (!state.disposed && state.current === shape && shape.callSpeaking && shape.sleep === 'awake') {
            resumeWork(shape)
          }
        }, Math.min(CHAT_AFFECT_GRACE_MS, graceRemainingMs))
        return
      }
      const talkSpec = pickSpeakingCompanionClip(shape)
      if (talkSpec !== undefined) {
        if (playLocal(shape, talkSpec.action, talkSpec.loop)) shape.callAmbient = shape.ambient
        return
      }
    }
    if (shape.work.state !== 'idle') applyWork(shape, shape.work.state, shape.work.task, shape.work.sessions)
    else enterDwell(shape)
  }

  const localEnded = (shape: Shape, command: PetPlayerReceipt): void => {
    if (shape.ambient === command.commandId) { shape.ambient = undefined; shape.ambientIdle = undefined }
    shape.lastAction = command.name
    if (command.status === 'failed') {
      state.pendingFollowUpAction = undefined
      shape.failedLocals.add(command.name)
      shape.work.local = undefined
      if (shape.sleep !== 'awake') setSleepPhase(shape, 'awake')
      setStatus('动作播放失败，正在尝试恢复。', 6000)
      resumeWork(shape)
      return
    }
    if ((command.name === '用鲸鱼尾巴拍打屏幕' || command.name === '用鲸鱼尾巴拍打地面') && affect.snapshot().phase === 'tail-slap') {
      clearTailRush(shape)
      affect.enterSulkingAfterTailSlap()
      syncFacingWithPrimarySide(shape)
      reportSulkingIfEntered(shape)
      syncLivingRigState()
    } else if (command.name === '超大伸懒腰') {
      affect.completeGroggyStretch()
      syncLivingRigState()
    }
    if (state.pendingFollowUpAction !== undefined && shape.sleep === 'awake' && command.status === 'ended') {
      const nextName = state.pendingFollowUpAction
      state.pendingFollowUpAction = undefined
      const followClip = findPreferredClip(shape, [nextName])
      if (followClip !== undefined && playLocal(shape, followClip, false)) {
        return
      }
    }
    if (shape.work.local === command.commandId) {
      shape.work.local = undefined
      if (shape.work.state === 'success' || shape.work.state === 'error') {
        const remainingActive = shape.work.sessions?.filter(
          item => item.state !== 'success' && item.state !== 'error',
        )
        const nextActive = remainingActive?.[0]
        if (nextActive !== undefined) {
          applyWork(shape, nextActive.state, nextActive.task, shape.work.sessions)
          return
        }
        shape.work.state = 'idle'
        const remainingTerminal = shape.work.sessions?.filter(
          item => item.state === 'success' || item.state === 'error',
        )
        if (remainingTerminal !== undefined && remainingTerminal.length > 1) {
          shape.work.sessions = remainingTerminal
          workRailCtrl.update(remainingTerminal)
        } else {
          delete shape.work.sessions
          workRailCtrl.clear()
        }
        syncLivingRigState()
        hooks.requestInputSync()
        enterDwell(shape)
        return
      }
      applyWork(shape, shape.work.state, shape.work.task, shape.work.sessions)
      return
    }
    if (shape.flipFacingOnEnd) {
      shape.flipFacingOnEnd = false
      shape.facing = shape.facing === 'left' ? 'right' : 'left'
      shape.element.style.transform = shape.facing === 'right' ? 'scaleX(-1)' : ''
    }
    if (shape.sleep === 'starting' && findActionMeta(shape, command.name)?.sleepPhase === 'start') {
      if (command.status !== 'ended') { setSleepPhase(shape, 'awake'); resumeWork(shape); return }
      const loop = chooseSleep(shape.appearance.catalog.actions, 'loop', Math.random)
      setSleepPhase(shape, 'sleeping')
      if (loop === undefined || !playLocal(shape, loop, true)) { setSleepPhase(shape, 'awake'); resumeWork(shape) }
      else reportSleepInteraction(shape, true, shape.sleepInteractionStartedAt)
      delete shape.sleepInteractionStartedAt
      return
    }
    if (shape.sleep === 'sleeping' && findActionMeta(shape, command.name)?.sleepPhase === 'loop' && command.status !== 'ended') {
      setSleepPhase(shape, 'awake')
      setStatus('睡眠动作播放失败，已恢复清醒。', 6000)
      resumeWork(shape)
      return
    }
    if (shape.sleep === 'waking' && findActionMeta(shape, command.name)?.sleepPhase === 'end') {
      const startedAt = shape.sleepInteractionStartedAt
      setSleepPhase(shape, 'awake')
      if (command.status === 'ended') reportSleepInteraction(shape, false, startedAt)
      resumeWork(shape)
      return
    }
    if (shape === state.current) syncLivingRigState()
    if (shape.sleep === 'awake') resumeWork(shape)
  }

  /** 本地动作被替换/取消时修复睡眠中间态与本地状态；只有属于当前睡眠阶段的命令才恢复清醒。 */
  const localCancelled = (shape: Shape, command: PetPlayerReceipt): void => {
    if (shape.ambient === command.commandId) {
      shape.ambient = undefined
      shape.ambientIdle = undefined
    }
    if (shape.work.local === command.commandId) {
      shape.work.local = undefined
    }
    shape.flipFacingOnEnd = false
    state.pendingFollowUpAction = undefined
    clearTailRush(shape)
    if (shape.sleepTransition) return
    const phase = findActionMeta(shape, command.name)?.sleepPhase
    const matchesPhase = (phase === 'start' && shape.sleep === 'starting')
      || (phase === 'end' && shape.sleep === 'waking')
      || (phase === 'loop' && shape.sleep === 'sleeping')
    if (matchesPhase) {
      setSleepPhase(shape, 'awake')
      if (shape.work.state !== 'idle' || shape.callSpeaking) resumeWork(shape)
      else armNext(shape)
    }
  }

  const cancelHostCommands = (shape: Shape): void => {
    for (const commandId of shape.commands.keys()) shape.player.cancel(commandId)
    shape.commands.clear()
  }

  const wake = (shape: Shape): void => {
    // 起来动作播放中再次点击不能重播结束段，否则永远醒不完。
    if (shape.sleep === 'awake' || shape.sleep === 'waking') return
    shape.sleepTransition = true
    try {
      shape.flipFacingOnEnd = false
      cancelHostCommands(shape)
      stopAmbient(shape)
      motionRunner.stopMoveOnly(shape)
      if (shape.sleep === 'starting') {
        setSleepPhase(shape, 'awake')
        audioCtrl.playVoice('wake')
        resumeWork(shape)
        return
      }
      const end = chooseSleep(shape.appearance.catalog.actions, 'end', Math.random)
      const startedAt = Date.now()
      shape.sleepInteractionStartedAt = startedAt
      setSleepPhase(shape, 'waking')
      audioCtrl.playVoice('wake')
      if (end === undefined || !playLocal(shape, end, false)) {
        setSleepPhase(shape, 'awake')
        if (end === undefined) reportSleepInteraction(shape, false, startedAt)
        resumeWork(shape)
      }
    } finally { shape.sleepTransition = false }
  }

  const startSleep = (shape: Shape): void => {
    if (shape.sleep !== 'awake') { wake(shape); return }
    const start = chooseSleep(shape.appearance.catalog.actions, 'start', Math.random)
    if (!start) return
    cancelHostCommands(shape)
    stopAmbient(shape)
    motionRunner.stopMoveOnly(shape)
    shape.softSleeping = false
    shape.sleepInteractionStartedAt = Date.now()
    workRailCtrl.clear()
    hooks.requestInputSync()
    setSleepPhase(shape, 'starting')
    if (!playLocal(shape, start, false)) { setSleepPhase(shape, 'awake'); resumeWork(shape) }
    else { audioCtrl.playVoice('sleep') }
  }

  const startSoftSleep = (shape: Shape): void => {
    if (shape.sleep !== 'awake') return
    const start = chooseSleep(shape.appearance.catalog.actions, 'start', Math.random)
    const loop = chooseSleep(shape.appearance.catalog.actions, 'loop', Math.random)
    if (!start && !loop) return
    cancelHostCommands(shape)
    stopAmbient(shape)
    motionRunner.stopMoveOnly(shape)
    delete shape.sleepInteractionStartedAt
    shape.softSleeping = true
    workRailCtrl.clear()
    hooks.requestInputSync()
    if (start) {
      setSleepPhase(shape, 'starting')
      if (!playLocal(shape, start, false)) { shape.softSleeping = false; setSleepPhase(shape, 'awake'); resumeWork(shape) }
      return
    }
    if (loop) {
      setSleepPhase(shape, 'sleeping')
      if (!playLocal(shape, loop, true)) { shape.softSleeping = false; setSleepPhase(shape, 'awake'); resumeWork(shape) }
    }
  }

  const endSoftSleep = (shape: Shape): void => {
    if (!shape.softSleeping) return
    shape.softSleeping = false
    delete shape.sleepInteractionStartedAt
    if (shape.sleep !== 'awake') setSleepPhase(shape, 'awake')
    resumeWork(shape)
  }

  const motionRunner = createPetMotionRunner<Shape>({
    view,
    container,
    body: dom.body,
    getCurrent: () => state.current,
    getDisplays: () => state.displays,
    getNormalScreen: () => layoutCtrl.geometry.normalScreen,
    getCurrentScreen: () => ({ x: state.edgePeekWindowX ?? layoutCtrl.geometry.normalScreen.x, y: layoutCtrl.geometry.normalScreen.y }),
    getNormalWindow: () => layoutCtrl.geometry.normalWindow,
    getViewport: () => layoutCtrl.geometry.viewport,
    setNormalScreen: (x, y) => {
      layoutCtrl.geometry.normalScreen.x = x
      layoutCtrl.geometry.normalScreen.y = y
    },
    workAreas: () => layoutCtrl.workAreas(),
    syncLivingRigState: () => { syncLivingRigState() },
    stopAmbient: (shape) => { stopAmbient(shape) },
    cancelHostCommands: (shape) => { cancelHostCommands(shape) },
    playLocal: (shape, action, loop) => playLocal(shape, action, loop),
    resumeWork: (shape) => { resumeWork(shape) },
    isInteractiveBubbleLock: () => bubbleTimer.isInteractiveLock(),
    setStatus: (text, ttl) => { setStatus(text, ttl) },
    onWallImpact: speed => affect.onWallImpact(speed),
    applyAffectReaction: (shape, reaction, reactionOptions) => { applyAffectReaction(shape, reaction, 0, 0, reactionOptions) },
    playReactionClip: (shape, reaction) => {
      if (shape.sleep !== 'awake' || shape.motion !== undefined || shape.commands.size > 0 || shape.callSpeaking) {
        return false
      }
      const clip = findPreferredClip(shape, reaction.preferredActions)
      if (clip !== undefined && playLocal(shape, clip, false)) {
        state.pendingFollowUpAction = reaction.followUpAction
        return true
      }
      return false
    },
    onWallImpactEmote: () => {
      const metrics = layoutCtrl.getAnchorMetrics()
      stageFx.pulseMoodEmote('sweat', metrics.centerX + metrics.width * 0.22, Math.max(18, metrics.centerY - metrics.height * 0.28))
    },
    onBounceSound: () => { audioCtrl.playTactileSound('bounce') },
    setSlingshotLine: (inputLine) => { stageFx.setSlingshotLine(inputLine) },
    moveNative: (targetGen, boundsRect, transient) => {
      native(api.move(targetGen, boundsRect, ...(transient === true ? [{ transient: true }] : [])), targetGen)
    },
    syncInput: () => { hooks.requestInputSync() },
    onDragActivated: () => { edgePeekCtrl.onDragStarted() },
  })

  const statusObserver = typeof view.ResizeObserver === 'function'
    ? new view.ResizeObserver(() => { hooks.requestInputSync() })
    : undefined
  statusObserver?.observe(dom.status)

  const resumeAfterMotion = (shape: Shape): void => { if (shape.sleep === 'awake') resumeWork(shape) }
  const setSleepPhase = (shape: Shape, phase: Shape['sleep']): void => {
    const wasSleeping = shape.sleep !== 'awake'
    shape.sleep = phase
    if (phase === 'awake') delete shape.sleepInteractionStartedAt
    if (phase !== 'awake') {
      delete shape.element.dataset.speaking
      delete shape.element.dataset.speakingFallback
      shape.element.style.removeProperty('--pet-output-level')
      syncSpeakingBadge(shape)
    }
    container.dataset.petSleepPhase = phase
    syncDockQuickButtons()
    syncEdgePeekSuppression()
    syncLivingRigState()
    if (shape === state.current && shape.appearance.generation === state.generation) {
      const sleeping = phase !== 'awake'
      if (sleeping) clearLocalWhisper()
      if (sleeping !== wasSleeping) report({ type: 'sleep-state', generation: state.generation, sleeping })
    }
    console.log(`[avenlo-pet] sleep=${phase} ambient=${shape.ambient ?? 'none'}`)
  }

  const reportSleepInteraction = (shape: Shape, sleeping: boolean, startedAt: number | undefined): void => {
    if (shape !== state.current || shape.appearance.generation !== state.generation || state.rendererIdentity === undefined) return
    if (startedAt === undefined || shape.sleep !== (sleeping ? 'sleeping' : 'awake')) return
    report({
      type: 'sleep-state',
      generation: state.generation,
      sleeping,
      interactionId: ++state.sleepInteractionId,
      interactionStartedAt: startedAt,
    })
  }

  const playLocalEvent = (shape: Shape, category: 'balance' | 'whisper'): void => {
    if (shape.sleep !== 'awake' || shape.motion !== undefined || shape.callSpeaking
      || shape.commands.size > 0 || shape.work.state !== 'idle') return
    const actions = shape.appearance.catalog.actions.filter(action => !shape.failedLocals.has(action.name))
    // 账户查询开始时还未知余额，内置形象采用查询动作，避免提前表达余额档位。
    const preferred = category === 'balance'
      ? actions.find(action => action.name === '余额-数金皱眉' && action.category === category)
      : undefined
    const action = preferred ?? chooseEvent(actions, category, shape.lastAction, Math.random)
    if (action !== undefined && !playLocal(shape, action, false)) armNext(shape)
  }

  /** 只在语音模块真实报告 speaking 时循环/轮播说话动作；离开 speaking 立即归还常态。 */
  const setCallSpeaking = (shape: Shape | undefined, speaking: boolean, level?: number): void => {
    if (shape === undefined) {
      state.lastSpeechLevel = 0
      dom.status.classList.remove('is-speaking')
      livingRig.setSpeechLevel(0, false)
      stageFx.setVoicePulse(0, false)
      return
    }
    const activeSpeaking = speaking && shape.sleep === 'awake'
    dom.status.classList.toggle('is-speaking', activeSpeaking && dom.status.classList.contains('is-on'))
    if (activeSpeaking || bubbleTimer.isHovered() || bubbleTimer.isSpeakingHold()) {
      dom.status.dataset.bubblePaused = 'true'
    } else {
      delete dom.status.dataset.bubblePaused
    }
    if (!activeSpeaking) {
      state.lastSpeechLevel = 0
    } else if (level !== undefined && Number.isFinite(level)) {
      state.lastSpeechLevel = Math.max(0, Math.min(1, level))
    }
    const effectiveLevel = activeSpeaking
      ? (level !== undefined && Number.isFinite(level)
        ? Math.max(0, Math.min(1, level))
        : (state.lastSpeechLevel > 0 ? state.lastSpeechLevel : 0.24))
      : 0
    const metrics = layoutCtrl.getAnchorMetrics()
    livingRig.setSpeechLevel(effectiveLevel, activeSpeaking)
    stageFx.setVoicePulse(effectiveLevel, activeSpeaking, {
      anchorCenterX: metrics.centerX,
      anchorCenterY: metrics.centerY,
      anchorWidth: metrics.width,
      anchorHeight: metrics.height,
    })
    const hasSpeaking = shape.appearance.catalog.actions.some(action => action.role === 'speaking' && !shape.failedLocals.has(action.name))
    if (activeSpeaking) {
      audioCtrl.stopVoice()
      shape.element.dataset.speaking = 'true'
      if (level !== undefined && level > 0) shape.element.style.setProperty('--pet-output-level', String(level))
      else if (level === 0 || state.lastSpeechLevel === 0) shape.element.style.removeProperty('--pet-output-level')
      if (!hasSpeaking) shape.element.dataset.speakingFallback = 'true'
      else delete shape.element.dataset.speakingFallback
    } else {
      delete shape.element.dataset.speaking
      delete shape.element.dataset.speakingFallback
      shape.element.style.removeProperty('--pet-output-level')
    }
    syncSpeakingBadge(shape)
    if (shape === state.current) syncLivingRigState()
    if (shape.callSpeaking === speaking) return
    shape.callSpeaking = speaking
    if (shape === state.current) syncLivingRigState()
    if (speaking) { if (shape.sleep === 'awake') resumeWork(shape); return }
    clearChatAffectGrace()
    const shouldResumeAfterCall = shape.ambient === undefined || shape.ambient === shape.callAmbient
    if (shape.ambient !== undefined && shape.ambient === shape.callAmbient) stopAmbient(shape)
    shape.callAmbient = undefined
    if (shouldResumeAfterCall) resumeAfterMotion(shape)
  }

  const stopActions = (shape: Shape): void => {
    setSleepPhase(shape, 'awake')
    shape.callSpeaking = false
    shape.callAmbient = undefined
    state.lastSpeechLevel = 0
    livingRig.setSpeechLevel(0, false)
    stageFx.setVoicePulse(0, false)
    delete shape.element.dataset.speaking
    delete shape.element.dataset.speakingFallback
    shape.element.style.removeProperty('--pet-output-level')
    syncSpeakingBadge(shape)
    stopAmbient(shape)
    motionRunner.stopMoveOnly(shape)
    for (const commandId of shape.commands.keys()) shape.player.cancel(commandId)
  }

  const sharedHost = {
    document, view, container, dom, state, hooks, affect, choreography, tactileReactions,
    livingRig, stageFx, bubbleTimer, bubbleView, chatOverlay, menuCtrl, motionRunner,
    edgePeekCtrl, layoutCtrl, audioCtrl, heartPulse, resolvePetName, report,
    clearLocalWhisper, failReminder, closeScorePopup, renderStagedFiles, renderFailedInputs,
    syncLivingRigState, syncEdgePeekSuppression, syncFacingWithPrimarySide,
    applyAffectReaction, playLocal, cancelHostCommands, resumeWork,
  }

  const bind = (boundGeneration: number): void => {
    bindPetDocumentInteractions({
      ...sharedHost,
      api, native, on,
      addBindingCleanup: (cleanup) => { bindings.push(cleanup) },
      clearBindings, clearNegativeChatAffect, closeTodo, requestTodo, clearStagedFiles,
      syncStatusPill, setSleepPhase, startSleep, wake, stopActions,
    }, boundGeneration)
  }

  const initialize = (next: number, layout?: PetDesktopLayout, identity?: PetRendererIdentity): void => {
    if (next > state.generation) state.incoming = undefined
    if (state.disposed || !Number.isSafeInteger(next) || next < state.generation) return
    if (next === state.generation) {
      if (identity !== undefined && state.rendererIdentity !== undefined
        && (identity.petId !== state.rendererIdentity.petId || identity.ownerEpoch !== state.rendererIdentity.ownerEpoch)) return
      state.rendererIdentity ??= identity
      if (layout) layoutCtrl.applyLayout(layout)
      return
    }
    failReminder()
    if (state.visibleReminder !== undefined) setStatus('')
    closeTodo()
    clearLocalWhisper()
    state.seenAutomaticWhispers.clear()
    clearChatInputs()
    clearStagedFiles()
    state.pendingInput = undefined
    state.voiceTranscriptPending = false
    chatOverlay.setPending(false)
    renderFailedInputs()
    workRailCtrl.clear()
    state.lastGestureReportedAt.clear()
    state.awakeClickTimes.length = 0
    if (state.sleepEmoteTimer !== undefined) {
      clearInterval(state.sleepEmoteTimer)
      state.sleepEmoteTimer = undefined
    }
    motionRunner.clearTimers()
    choreography.reset()
    tactileReactions.reset()
    state.pendingFollowUpAction = undefined
    clearTailRush(state.current)
    stageFx.clearNow()
    closeScorePopup()
    heartPulse.clear()
    clearAffectAndGazeTimers()
    state.taskGuard = { activeTaskId: undefined, priority: undefined }
    state.windowSupervisorEnabled = false
    delete container.dataset.petWindowSupervisor
    edgePeekCtrl.setEnabled(false)
    dom.stage.style.transform = ''
    state.rendererIdentity = identity
    bubbleView.finishActivePtt(false)
    bubbleView.cancelPendingHold()
    setChipPttCapturing(false)
    state.dockPttActive = false
    state.pttFailureNoticeActive = false
    clearBindings()
    state.generation = next
    clearIdlePreview()
    state.callRequested = false
    dom.callPanel.hidden = true
    if (layout) layoutCtrl.applyLayout(layout)
    const previousCandidate = state.candidate
    state.candidate = undefined
    destroy(previousCandidate)
    if (state.current) {
      clearShapeTimers(state.current)
      for (const commandId of state.current.commands.keys()) state.current.player.cancel(commandId)
      state.current.commands.clear()
      state.current.ambient = undefined
      state.current.ambientIdle = undefined
    }
    bind(next)
    menuCtrl.renderActions()
  }

  const playerReceipt = (shape: Shape, receipt: PetPlayerReceipt): void => {
    if (state.disposed || state.generation !== shape.appearance.generation) return
    if (receipt.status === 'playing' && shape === state.current) { layoutCtrl.updateBodyHit(); hooks.requestInputSync() }
    if (receipt.commandId.startsWith('local-')) {
      if (receipt.commandId !== shape.ambient) return
      if (receipt.status === 'playing' && shape.ambientIdle === 'loading') {
        shape.ambientIdle = 'playing'
        armNext(shape)
      }
      if (receipt.status === 'ended' || receipt.status === 'failed') localEnded(shape, receipt)
      else if (receipt.status === 'cancelled') localCancelled(shape, receipt)
      return
    }
    const command = shape.commands.get(receipt.commandId)
    if (
      !command
      || receipt.appearanceId !== command.appearanceId
      || receipt.appearanceVersion !== command.appearanceVersion
      || receipt.appearanceRevision !== command.identity.appearanceRevision
      || receipt.rendererGeneration !== command.identity.rendererGeneration
      || receipt.name !== command.name
    ) {
      return
    }
    if (receipt.status !== 'playing') {
      shape.commands.delete(receipt.commandId)
      syncEdgePeekSuppression()
    }
    report({
      type: 'receipt',
      generation: state.generation,
      report: {
        ...command.identity,
        status: receipt.status,
        ...(receipt.reason ? { reason: reasonCode(receipt.reason) } : {}),
      },
    })
    if (receipt.status === 'ended' || receipt.status === 'failed' || receipt.status === 'cancelled') {
      shape.lastAction = receipt.name
      resumeWork(shape)
    }
  }

  const protocol = createPetProtocolHandler({
    ...sharedHost,
    workRailCtrl, initialize, factory, loadTimeoutMs: options.loadTimeoutMs, playerReceipt,
    syncSpeakingBadge, destroy, clearIdlePreview, clearSchedule, stopAmbient,
    clearChatAffectGrace, clearAffectAndGazeTimers, clearTailRush, setWhisperStatus,
    evaluateEdgePeekAtRest, reportSulkingIfEntered, armNext, scheduleNext, applyWork,
    playLocalEvent, startSoftSleep, endSoftSleep, setCallSpeaking,
  })

  const unsubscribe = api.subscribe(protocol.receive)
  void api.ready().then(
    ({ generation: readyGeneration, layout, identity }) => { initialize(readyGeneration, layout, identity) },
    () => { if (!state.disposed) setStatus(PET_LABELS.bridgeFailed, 6000) },
  )

  return {
    dispose() {
      if (state.disposed) return
      failReminder()
      state.disposed = true
      bubbleTimer.onCleared()
      choreography.reset()
      tactileReactions.reset()
      state.voiceTranscriptPending = false
      chatOverlay.reset()
      if (state.sleepEmoteTimer !== undefined) {
        clearInterval(state.sleepEmoteTimer)
        state.sleepEmoteTimer = undefined
      }
      motionRunner.clearTimers()
      state.pttFailureNoticeActive = false
      state.dockPttActive = false
      state.chipPttCapturing = false
      audioCtrl.dispose()
      clearAffectAndGazeTimers()
      state.lastGestureReportedAt.clear()
      bubbleView.cancelPendingHold()
      bubbleView.finishActivePtt(false)
      state.pendingFollowUpAction = undefined
      clearTailRush(state.current)
      livingRig.dispose()
      stageFx.dispose()
      edgePeekCtrl.dispose()
      state.taskGuard = { activeTaskId: undefined, priority: undefined }
      closeTodo()
      statusObserver?.disconnect()
      state.incoming = undefined
      clearChatInputs()
      clearLocalWhisper()
      closeScorePopup()
      heartPulse.clear()
      clearBindings()
      unsubscribe()
      clearIdlePreview()
      destroy(state.candidate)
      state.candidate = undefined
      destroy(state.current)
      state.current = undefined
      container.replaceChildren()
    },
  }
}
