/**
 * Host command execution (`execute`) and desktop message dispatch (`receive`)
 * extracted from `pet-document.ts`, including chunked appearance asset loading,
 * companion/affect/work commands, and notice/reminder/todo/whisper/call routing.
 */
import type { createPetPlayer, PetPlayerReceipt } from '@deepseek-ai/dsh-client-ui-avenlo-pet/src/client/player.ts'
import type { PetActionMeta, PetCompanionState } from '@deepseek-ai/dsh-avenlo-pet/types'
import type {
  PetDesktopAppearance,
  PetDesktopCommand,
  PetDesktopEvent,
  PetDesktopLayout,
  PetDesktopMessage,
  PetRendererIdentity,
  PetWorkSessionItem,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'
import {
  chooseChatAffectAction,
  chooseExplainReactionAction,
} from '@deepseek-ai/dsh-client-ui-avenlo-pet/src/client/schedule.ts'
import { PET_MEMES } from './memes.ts'
import type { createPetActionChoreographer } from './pet-action-choreography.ts'
import type { createPetAffect, PetAffectReaction } from './pet-affect.ts'
import { computeBubbleTtlMs, type createPetBubbleTimerController } from './pet-bubble-controller.ts'
import type { createPetBubbleViewController, PetBubbleInteractiveMeta } from './pet-bubble-view.ts'
import type { createPetChatOverlayController } from './pet-chat-overlay.ts'
import type { createPetContextMenuController } from './pet-context-menu.ts'
import type { createPetEdgePeekController } from './pet-edge-peek.ts'
import type { createPetLivingRig } from './pet-living-rig.ts'
import type { createPetMotionRunner } from './pet-motion-runner.ts'
import type { mountPetStageFx } from './pet-stage-fx.ts'
import type { createPetTactileReactionHelper } from './pet-tactile-reactions.ts'
import type { createPetWorkRailController } from './pet-work-rail.ts'
import {
  presentMuteButton,
  type PetAudioController,
  type PetHeartPulseManager,
} from './pet-document-dom.ts'
import type { PetDocumentInteractionHooks } from './pet-document-interactions.ts'
import type { PetLayoutController } from './pet-document-layout.ts'
import {
  CHAT_AFFECT_GRACE_MS,
  describePlayRejectReason,
  isCompanionSilent,
  PET_LABELS,
  reasonCode,
  resolveWalkClip,
  type DesktopPetHudMessage,
  type PetDocumentDom,
  type PetDocumentState,
  type Shape,
  type WorkState,
} from './pet-document-types.ts'

/** 协议分发器所需宿主上下文与生命周期回调。 */
export interface PetProtocolHost {
  readonly document: Document
  readonly view: Window & typeof globalThis
  readonly container: HTMLElement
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
  readonly workRailCtrl: ReturnType<typeof createPetWorkRailController>
  readonly menuCtrl: ReturnType<typeof createPetContextMenuController>
  readonly motionRunner: ReturnType<typeof createPetMotionRunner<Shape>>
  readonly edgePeekCtrl: ReturnType<typeof createPetEdgePeekController>
  readonly layoutCtrl: PetLayoutController
  readonly audioCtrl: PetAudioController
  readonly heartPulse: PetHeartPulseManager
  readonly resolvePetName: () => string
  readonly report: (event: PetDesktopEvent) => void
  readonly initialize: (next: number, layout?: PetDesktopLayout, identity?: PetRendererIdentity) => void
  readonly factory: typeof createPetPlayer
  readonly loadTimeoutMs: number
  readonly playerReceipt: (shape: Shape, receipt: PetPlayerReceipt) => void
  readonly syncSpeakingBadge: (shape?: Shape) => void
  readonly destroy: (shape: Shape | undefined) => void
  readonly clearIdlePreview: () => void
  readonly clearSchedule: (shape: Shape) => void
  readonly stopAmbient: (shape: Shape) => void
  readonly clearChatAffectGrace: () => void
  readonly clearAffectAndGazeTimers: () => void
  readonly clearTailRush: (shape?: Shape) => void
  readonly clearLocalWhisper: () => void
  readonly failReminder: () => void
  readonly closeScorePopup: () => void
  readonly setWhisperStatus: (text: string, ttl: number, image?: string, interactiveMeta?: PetBubbleInteractiveMeta) => void
  readonly renderStagedFiles: () => void
  readonly renderFailedInputs: () => void
  readonly syncLivingRigState: () => void
  readonly syncEdgePeekSuppression: () => void
  readonly evaluateEdgePeekAtRest: () => void
  readonly syncFacingWithPrimarySide: (shape: Shape | undefined) => void
  readonly reportSulkingIfEntered: (shape: Shape | undefined) => void
  readonly applyAffectReaction: (
    shape: Shape,
    reaction: PetAffectReaction,
    originX?: number,
    originY?: number,
    options?: { readonly skipClip?: boolean },
  ) => boolean
  readonly playLocal: (shape: Shape, action: PetActionMeta, loop: boolean) => boolean
  readonly armNext: (shape: Shape) => void
  readonly scheduleNext: (shape: Shape) => void
  readonly applyWork: (shape: Shape, workState: WorkState, task: string | null, sessions?: readonly PetWorkSessionItem[]) => void
  readonly cancelHostCommands: (shape: Shape) => void
  readonly resumeWork: (shape: Shape) => void
  readonly playLocalEvent: (shape: Shape, category: 'balance' | 'whisper') => void
  readonly startSoftSleep: (shape: Shape) => void
  readonly endSoftSleep: (shape: Shape) => void
  readonly setCallSpeaking: (shape: Shape | undefined, speaking: boolean, level?: number) => void
}

/** 桌宠协议命令执行与消息接收句柄。 */
export interface PetProtocolHandler {
  readonly execute: (command: PetDesktopCommand) => void
  readonly receive: (message: PetDesktopMessage | DesktopPetHudMessage) => void
}

function handleExecuteCommand(host: PetProtocolHost, command: PetDesktopCommand): void {
  const {
    document: doc, container, dom, state,
    affect, choreography, stageFx, bubbleTimer, bubbleView, chatOverlay,
    motionRunner, edgePeekCtrl, layoutCtrl, audioCtrl,
  } = host
  const { setStatus } = bubbleView

  if (state.disposed || command.generation !== state.generation) return

  if (command.kind === 'speaking') {
    if (command.speaking) {
      audioCtrl.stopVoice()
      audioCtrl.stopBubbleSpeechSfx()
    }
    host.setCallSpeaking(state.current, command.speaking, command.level)
    const caption = command.caption
    const hasCaption = caption !== undefined
    if (command.speaking && caption?.text !== undefined) {
      setStatus(caption.text, 60_000)
      state.statusCaption = caption.id
      bubbleTimer.onSpeakingChanged(true, true, dom.status.classList.contains('is-on'))
    } else if (hasCaption && !command.speaking && state.statusCaption === caption.id) {
      bubbleTimer.onSpeakingChanged(false, true, dom.status.classList.contains('is-on'))
    } else if (!hasCaption || (!command.speaking && bubbleTimer.isSpeakingHold())) {
      bubbleTimer.onSpeakingChanged(command.speaking, false, dom.status.classList.contains('is-on'))
    }
    if (bubbleTimer.isHovered() || bubbleTimer.isSpeakingHold() || state.current?.callSpeaking === true) {
      dom.status.dataset.bubblePaused = 'true'
    } else {
      delete dom.status.dataset.bubblePaused
    }
    return
  }

  if (command.kind === 'soft-sleep') {
    if (command.sleeping) audioCtrl.stopBubbleSpeechSfx()
    if (state.current) {
      if (command.sleeping) host.startSoftSleep(state.current)
      else host.endSoftSleep(state.current)
    }
    return
  }

  if (command.kind === 'panic-hide') {
    if (command.hidden) {
      audioCtrl.stopVoice()
      audioCtrl.stopBubbleSpeechSfx()
    }
    stageFx.setSuppressed({ panicHidden: command.hidden })
    if (command.hidden) {
      host.clearTailRush(state.current)
      container.dataset.panicHidden = 'true'
    } else {
      delete container.dataset.panicHidden
    }
    host.syncEdgePeekSuppression()
    host.syncLivingRigState()
    return
  }

  if (command.kind === 'walk-to') {
    const shape = state.current
    if (shape === undefined || shape.disposed || shape.appearance.generation !== state.generation) return
    if (shape.sleep !== 'awake' || container.hidden || container.dataset.panicHidden === 'true') return
    const incomingPriority = command.priority ?? 'background'
    if (shape.motion?.kind === 'drag' || shape.motion?.kind === 'flight') return
    if (state.taskGuard.priority === 'foreground' && incomingPriority === 'background') return
    if (incomingPriority === 'background' && (dom.menu.open || !dom.composer.hidden || !dom.callPanel.hidden)) return
    if (incomingPriority === 'foreground' && state.taskGuard.priority === 'background') {
      motionRunner.stopMoveOnly(shape)
    }
    edgePeekCtrl.exit(false)
    host.cancelHostCommands(shape)
    const taskId = command.taskId ?? `walk-${String(Date.now())}`
    state.taskGuard = { activeTaskId: taskId, priority: incomingPriority }
    host.syncEdgePeekSuppression()
    const releaseTaskGuard = (evaluatePeek: boolean): void => {
      if (state.taskGuard.activeTaskId === taskId) {
        state.taskGuard = { activeTaskId: undefined, priority: undefined }
      }
      host.syncEdgePeekSuppression()
      if (evaluatePeek) host.evaluateEdgePeekAtRest()
    }
    const started = motionRunner.startWalkTo(shape, {
      x: command.x,
      y: command.y,
      ...(command.clip === undefined ? {} : { clip: command.clip }),
      ...(command.returnAfterMs === undefined ? {} : { returnAfterMs: command.returnAfterMs }),
      taskId,
      priority: incomingPriority,
      onStartClip: () => {
        const clip = resolveWalkClip(shape, command.clip)
        if (clip !== undefined && host.playLocal(shape, clip, true)) {
          return shape.ambient
        }
        return undefined
      },
      onArrive: () => {
        if (command.returnAfterMs === undefined || command.returnAfterMs <= 0) {
          releaseTaskGuard(true)
        }
      },
      onReturn: () => { releaseTaskGuard(true) },
      onCancel: () => { releaseTaskGuard(false) },
    })
    if (!started) releaseTaskGuard(false)
    return
  }

  if (command.kind === 'edge-peek') {
    edgePeekCtrl.setEnabled(command.enabled, command.side)
    if (command.enabled) host.evaluateEdgePeekAtRest()
    else dom.stage.style.transform = ''
    return
  }

  if (command.kind === 'window-supervisor') {
    state.windowSupervisorEnabled = command.enabled
    container.dataset.petWindowSupervisor = String(command.enabled)
    return
  }

  if (command.kind === 'companion-state') {
    const previous = state.companionState
    const nextPetName = command.petName ?? previous?.petName
    const nextMood = command.mood === undefined ? previous?.mood : { ...command.mood }
    const nextVitals = command.vitals === undefined ? previous?.vitals : { ...command.vitals }
    const nextResting = command.resting ?? previous?.resting
    const nextActivity = command.activity ?? previous?.activity
    const nextMoodLabel = command.moodLabel ?? previous?.moodLabel
    const nextAnger = command.anger ?? previous?.anger
    const nextPrimarySide = command.primarySide ?? previous?.primarySide
    const nextVibePreset = command.vibePreset ?? previous?.vibePreset
    const nextSuppressed = command.fullscreenSuppressed ?? previous?.fullscreenSuppressed
    const nextSilent = command.silent ?? previous?.silent
    const nextState: PetCompanionState = {
      ...(nextPetName === undefined ? {} : { petName: nextPetName }),
      ...(nextMood === undefined ? {} : { mood: nextMood }),
      ...(nextVitals === undefined ? {} : { vitals: nextVitals }),
      ...(nextResting === undefined ? {} : { resting: nextResting }),
      ...(nextActivity === undefined ? {} : { activity: nextActivity }),
      ...(nextMoodLabel === undefined ? {} : { moodLabel: nextMoodLabel }),
      ...(nextAnger === undefined ? {} : { anger: nextAnger }),
      ...(nextPrimarySide === undefined ? {} : { primarySide: nextPrimarySide }),
      ...(nextVibePreset === undefined ? {} : { vibePreset: nextVibePreset }),
      ...(nextSuppressed === undefined ? {} : { fullscreenSuppressed: nextSuppressed }),
      ...(nextSilent === undefined ? {} : { silent: nextSilent }),
    }
    state.companionState = nextState
    if (nextPetName !== previous?.petName) {
      if (dom.dropOverlay.hidden) dom.dropBadge.textContent = `松手投喂给${host.resolvePetName()}`
      chatOverlay.renderChatLog()
    }
    affect.syncCompanion(nextState)
    stageFx.setSuppressed({
      fullscreenSuppressed: nextState.fullscreenSuppressed === true,
      silent: isCompanionSilent(nextState),
    })
    if (nextState.fullscreenSuppressed === true || isCompanionSilent(nextState)) {
      audioCtrl.stopVoice()
      audioCtrl.stopBubbleSpeechSfx()
    }
    host.syncEdgePeekSuppression()
    const shape = state.current
    if (shape !== undefined) {
      shape.companionState = nextState
      host.syncFacingWithPrimarySide(shape)
      if (
        choreography.shouldRefreshIdleOnCompanionChange(previous, nextState)
        && shape.sleep === 'awake'
        && shape.ambientIdle !== undefined
        && !shape.callSpeaking
        && shape.motion === undefined
        && shape.work.state === 'idle'
        && shape.commands.size === 0
      ) {
        host.clearSchedule(shape)
        shape.timer = setTimeout(() => { shape.timer = undefined; host.scheduleNext(shape) }, 450)
      }
    }
    host.syncLivingRigState()
    return
  }

  if (command.kind === 'chat-affect') {
    state.lastChatAffectMood = command.mood
    if (command.mood === 'neutral') {
      host.clearChatAffectGrace()
    } else {
      host.clearChatAffectGrace()
      state.chatAffectGraceUntil = Date.now() + CHAT_AFFECT_GRACE_MS
    }
    if (state.lastChatAffectTimer !== undefined) clearTimeout(state.lastChatAffectTimer)
    state.lastChatAffectTimer = command.mood === 'neutral'
      ? undefined
      : setTimeout(() => {
        state.lastChatAffectTimer = undefined
        if (state.disposed) return
        state.lastChatAffectMood = undefined
        host.syncLivingRigState()
      }, 25_000)
    const reaction = affect.onChatAffect(command.mood, command.intensity)
    const shape = state.current
    if (
      shape !== undefined
      && shape.appearance.generation === state.generation
      && shape.sleep === 'awake'
      && shape.motion === undefined
      && !shape.callSpeaking
      && !(shape.ambient !== undefined && !shape.ambientIdle)
      && shape.commands.size === 0
      && container.dataset.panicHidden !== 'true'
      && !container.hidden
      && !doc.hidden
    ) {
      const metrics = layoutCtrl.getAnchorMetrics()
      const fxX = metrics.centerX + metrics.width * 0.2
      const fxY = Math.max(18, metrics.centerY - metrics.height * 0.3)
      if (command.mood === 'angry' || command.mood === 'tsundere') stageFx.pulseMoodEmote('sweat', fxX, fxY)
      else if (command.mood === 'happy' || command.mood === 'curious' || command.mood === 'shy') {
        stageFx.pulseMoodEmote('sparkle', fxX, fxY)
      }
      if (!host.applyAffectReaction(shape, reaction)) {
        const available = shape.appearance.catalog.actions.filter(action => !shape.failedLocals.has(action.name))
        const mapped = chooseChatAffectAction(available, command.mood, command.intensity, shape.lastAction, Math.random, shape.facing)
        if (mapped !== undefined && !host.playLocal(shape, mapped, false)) {
          host.armNext(shape)
        }
      }
    } else {
      host.reportSulkingIfEntered(shape)
      host.syncLivingRigState()
    }
    return
  }

  if (command.kind === 'work') {
    if (state.current) host.applyWork(state.current, command.state, command.task ?? null, command.sessions)
    return
  }

  if (command.kind === 'behavior') {
    state.behavior = {
      frequency: command.frequency,
      physics: command.physics,
      switches: { ...command.switches },
      fixed: command.fixed,
      ...(command.home === undefined ? {} : { home: { ...command.home } }),
    }
    if (state.current) {
      state.current.behavior = { ...state.behavior, switches: { ...state.behavior.switches } }
      if (command.fixed && state.current.motion?.kind === 'move') motionRunner.stopMoveOnly(state.current)
    }
    if (!command.switches.clickSound) {
      audioCtrl.stopVoice()
      audioCtrl.stopBubbleSpeechSfx()
    }
    return
  }

  if (command.kind === 'stop') {
    if (state.current?.appearance.generation === state.generation && state.current.commands.has(command.commandId)) {
      state.current.player.cancel(command.commandId)
    }
    return
  }

  const fail = (reason: string): void => {
    host.report({ type: 'receipt', generation: state.generation, report: { ...command.identity, status: 'failed', reason } })
  }
  const shape = state.current
  if (
    command.identity.rendererGeneration !== state.generation
    || shape === undefined
    || shape.appearance.generation !== state.generation
    || shape.appearance.appearanceId !== command.appearanceId
    || shape.appearance.appearanceVersion !== command.appearanceVersion
    || shape.appearance.appearanceRevision !== command.identity.appearanceRevision
  ) {
    fail('stale-appearance')
    return
  }
  if (shape.commands.has(command.identity.commandId)) return
  if (shape.sleep !== 'awake') { fail('sleeping'); return }
  // 用户再次选择动作时立即替换当前动作；旧命令仍按身份收到 cancelled 回执。
  for (const running of shape.commands.keys()) shape.player.cancel(running)
  shape.commands.clear()
  host.clearSchedule(shape)
  host.stopAmbient(shape)
  motionRunner.stopMotion(shape)
  shape.commands.set(command.identity.commandId, command)
  host.syncEdgePeekSuppression()
  const result = shape.player.play({
    commandId: command.identity.commandId,
    appearanceId: command.appearanceId,
    appearanceVersion: command.appearanceVersion,
    appearanceRevision: command.identity.appearanceRevision,
    rendererGeneration: command.identity.rendererGeneration,
    name: command.name,
  })
  if (!result.accepted) {
    const code = reasonCode(result.reason)
    shape.commands.delete(command.identity.commandId)
    fail(code)
    setStatus(`动作未执行：${describePlayRejectReason(code)}`, 6000)
    host.resumeWork(shape)
  } else {
    host.stopAmbient(shape)
    motionRunner.stopMotion(shape)
    container.dataset.petAction = command.name
  }
}

function handleAppearanceAssetMessage(
  host: PetProtocolHost,
  message: Extract<PetDesktopMessage, { type: 'appearance-asset' }>,
): void {
  const { view, state, bubbleView } = host
  if (
    state.incoming === undefined
    || state.incoming.appearance.generation !== message.generation
    || state.incoming.appearance.requestId !== message.requestId
    || state.incoming.appearance.appearanceRevision !== message.appearanceRevision
  ) {
    return
  }
  const asset = message.asset
  if (typeof asset.assetUrl === 'string' && asset.assetUrl.length > 0) {
    const targetIncoming = state.incoming
    const assetUrl = asset.assetUrl
    const loadTask = (async () => {
      try {
        const response = await view.fetch(assetUrl, { cache: 'no-store' })
        if (!response.ok) throw new Error(`pet asset status ${String(response.status)}`)
        const buffer = await response.arrayBuffer()
        if (buffer.byteLength === 0) throw new Error('empty pet asset')
        if (
          state.disposed
          || state.incoming !== targetIncoming
          || state.incoming.appearance.generation !== message.generation
          || state.incoming.appearance.requestId !== message.requestId
          || state.incoming.appearance.appearanceRevision !== message.appearanceRevision
        ) {
          return
        }
        state.incoming.blobs.push(new Blob([buffer], { type: asset.mime }))
        state.incoming.assets.push({ ...asset, dataBase64: '' })
        host.report({
          type: 'asset-ack',
          generation: message.generation,
          requestId: message.requestId,
          appearanceRevision: message.appearanceRevision,
          name: asset.name,
        })
      } catch {
        if (state.disposed || state.incoming !== targetIncoming) return
        state.incoming = undefined
        bubbleView.setStatus(PET_LABELS.prepareFailed, 7000)
      }
    })()
    state.incoming.pendingLoads.push(loadTask)
  } else {
    const bytes = asset.bytes instanceof Uint8Array
      ? new Uint8Array(asset.bytes)
      : Uint8Array.from(atob(asset.dataBase64), character => character.charCodeAt(0))
    state.incoming.blobs.push(new Blob([bytes], { type: asset.mime }))
    state.incoming.assets.push({ ...asset, dataBase64: '' })
    host.report({
      type: 'asset-ack',
      generation: message.generation,
      requestId: message.requestId,
      appearanceRevision: message.appearanceRevision,
      name: asset.name,
    })
  }
}

function handleAppearanceFinishMessage(
  host: PetProtocolHost,
  message: Extract<PetDesktopMessage, { type: 'appearance-finish' }>,
  prepare: (appearance: PetDesktopAppearance, blobs?: readonly Blob[], previewOnly?: boolean) => Promise<void>,
): void {
  const { state, bubbleView } = host
  if (
    state.incoming === undefined
    || state.incoming.finishing
    || state.incoming.appearance.generation !== message.generation
    || state.incoming.appearance.requestId !== message.requestId
    || state.incoming.appearance.appearanceRevision !== message.appearanceRevision
  ) {
    return
  }
  const completed = state.incoming
  if (completed.pendingLoads.length === 0) {
    state.incoming = undefined
    void prepare({ ...completed.appearance, assets: completed.assets }, completed.blobs)
  } else {
    completed.finishing = true
    void Promise.all(completed.pendingLoads).then(() => {
      const stillValid = !state.disposed
        && state.incoming === completed
        && state.generation === message.generation
        && completed.appearance.requestId === message.requestId
        && completed.appearance.appearanceRevision === message.appearanceRevision
      if (state.incoming === completed) state.incoming = undefined
      if (stillValid && completed.blobs.length === completed.assets.length && completed.blobs.length > 0) {
        void prepare({ ...completed.appearance, assets: completed.assets }, completed.blobs)
      }
    }).catch(() => {
      if (state.incoming === completed) state.incoming = undefined
      if (!state.disposed) bubbleView.setStatus(PET_LABELS.prepareFailed, 7000)
    })
  }
}

async function prepareAppearance(
  host: PetProtocolHost,
  appearance: PetDesktopAppearance,
  blobs?: readonly Blob[],
  previewOnly = false,
): Promise<void> {
  const { document: doc, container, dom, state, bubbleView } = host
  const { setStatus } = bubbleView
  const isDocumentActive = (): boolean => !state.disposed
  if (state.disposed || appearance.generation !== state.generation) return
  if (previewOnly) {
    if (container.hidden || state.current !== undefined || state.candidate !== undefined
      || state.incoming !== undefined || state.idlePreview !== undefined) return
  } else {
    host.destroy(state.candidate)
    state.candidate = undefined
    const preview = state.idlePreview?.appearance
    if (
      preview !== undefined
      && (preview.requestId !== appearance.requestId
        || preview.appearanceId !== appearance.appearanceId
        || preview.appearanceVersion !== appearance.appearanceVersion
        || preview.appearanceRevision !== appearance.appearanceRevision)
    ) {
      host.clearIdlePreview()
    }
  }
  const pendingShape = () => previewOnly ? state.idlePreview : state.candidate
  let shape: Shape | undefined
  try {
    const element = doc.createElement('div')
    element.className = 'pet-shape'
    element.dataset.petShape = 'candidate'
    const front = doc.createElement('video')
    const back = doc.createElement('video')
    front.className = back.className = 'pet-video'
    const squashLayer = doc.createElement('div')
    squashLayer.className = 'pet-squash'
    squashLayer.append(front, back)
    element.append(squashLayer)
    const player = host.factory({
      front,
      back,
      rendererGeneration: appearance.generation,
      loadTimeoutMs: host.loadTimeoutMs,
      onReceipt: (receipt) => { if (shape) host.playerReceipt(shape, receipt) },
      onDiagnostic: (diagnostic) => {
        console.error(`[avenlo-pet] stage=${diagnostic.stage} reason=${diagnostic.reason}`)
        if (shape === state.current) setStatus('桌宠画面恢复失败，请重新选择形象。', 6000)
      },
    })
    shape = {
      appearance,
      player,
      element,
      squashLayer,
      commands: new Map(),
      prepared: false,
      disposed: false,
      facing: 'left',
      sleep: 'awake',
      flipFacingOnEnd: false,
      lastAction: undefined,
      ambient: undefined,
      ambientIdle: undefined,
      timer: undefined,
      motion: undefined,
      motionFrame: undefined,
      lastPressAt: 0,
      justDraggedUntil: 0,
      squashAnimation: undefined,
      callSpeaking: false,
      callAmbient: undefined,
      failedLocals: new Set(),
      sleepTransition: false,
      ...(state.companionState === undefined ? {} : { companionState: state.companionState }),
      behavior: { ...state.behavior, switches: { ...state.behavior.switches } },
      work: { state: 'idle', task: null, local: undefined },
    }
    if (previewOnly) state.idlePreview = shape
    else state.candidate = shape
    dom.stage.append(element)
    if (state.idlePreview === undefined) setStatus(PET_LABELS.preparing)
    await player.setAppearance({
      id: appearance.appearanceId,
      version: appearance.appearanceVersion,
      appearanceRevision: appearance.appearanceRevision,
      actions: appearance.assets.map((asset, index) => ({
        name: asset.name,
        role: asset.role,
        blob: blobs?.[index] ?? (asset.bytes instanceof Uint8Array
          ? new Blob([new Uint8Array(asset.bytes)], { type: asset.mime })
          : new Blob([
            Uint8Array.from(atob(asset.dataBase64), character => character.charCodeAt(0)),
          ], { type: asset.mime })),
      })),
    })
    if (!isDocumentActive() || state.generation !== appearance.generation || pendingShape() !== shape) { host.destroy(shape); return }
    shape.prepared = true
    if (previewOnly) {
      element.dataset.petShape = 'preview'
      setStatus('')
      return
    }
    setStatus('形象已准备，等待保存确认。')
    host.report({
      type: 'prepared',
      generation: state.generation,
      requestId: appearance.requestId,
      appearanceRevision: appearance.appearanceRevision,
      ok: true,
    })
  } catch (_error) {
    const stillPending = pendingShape() === shape
    host.destroy(shape)
    if (!stillPending || !isDocumentActive() || state.generation !== appearance.generation) return
    if (previewOnly) {
      state.idlePreview = undefined
      console.warn('pet: installed idle preview did not decode')
      return
    }
    state.candidate = undefined
    setStatus(PET_LABELS.prepareFailed, 7000)
    host.report({
      type: 'prepared',
      generation: state.generation,
      requestId: appearance.requestId,
      appearanceRevision: appearance.appearanceRevision,
      ok: false,
      reason: 'media-prepare-failed',
    })
  }
}

function decideAppearance(
  host: PetProtocolHost,
  message: Extract<PetDesktopMessage, { type: 'activate' | 'discard' }>,
): void {
  const { document: doc, container, state, hooks, bubbleView, workRailCtrl, menuCtrl, layoutCtrl } = host
  const { setStatus } = bubbleView
  const selected = state.candidate
  if (
    !selected
    || selected.disposed
    || message.generation !== state.generation
    || selected.appearance.generation !== message.generation
    || selected.appearance.requestId !== message.requestId
    || selected.appearance.appearanceRevision !== message.appearanceRevision
  ) {
    return
  }
  if (message.type === 'discard') {
    state.candidate = undefined
    host.destroy(selected)
    setStatus(state.current ? '已保留原形象。' : PET_LABELS.waiting)
    return
  }
  if (!selected.prepared) return
  const outgoing = state.current
  hooks.resetDock()
  host.clearLocalWhisper()
  workRailCtrl.clear()
  state.candidate = undefined
  selected.element.dataset.petShape = 'current'
  state.current = selected
  host.clearIdlePreview()
  layoutCtrl.updateBodyHit()
  hooks.requestInputSync()
  container.dataset.petSleepPhase = selected.sleep
  host.destroy(outgoing)
  host.syncSpeakingBadge(selected)
  host.syncLivingRigState()
  setStatus('')
  menuCtrl.renderActions()
  host.armNext(selected)
  host.report({
    type: 'activated',
    generation: state.generation,
    requestId: message.requestId,
    appearanceRevision: message.appearanceRevision,
  })
  host.report({ type: 'sleep-state', generation: state.generation, sleeping: selected.sleep !== 'awake' })
  host.report({ type: 'visibility-state', generation: state.generation, visible: !doc.hidden && !container.hidden })
}

function handleNoticeMessage(
  host: PetProtocolHost,
  message: Extract<PetDesktopMessage, { type: 'notice' }>,
): void {
  const {
    document: doc, view, container, dom, state, hooks,
    affect, choreography, bubbleView, chatOverlay, menuCtrl, audioCtrl,
  } = host
  const { setStatus } = bubbleView

  if (message.reminder !== undefined) {
    const identity = message.identity
    const request = message.reminder
    if (
      message.generation !== state.generation
      || identity === undefined
      || state.rendererIdentity === undefined
      || identity.petId !== state.rendererIdentity.petId
      || identity.ownerEpoch !== state.rendererIdentity.ownerEpoch
    ) {
      return
    }
    if (request.action === 'cancel') {
      if (state.pendingReminder?.id === request.requestId || state.visibleReminder === request.requestId) {
        state.pendingReminder = undefined
        setStatus('')
      }
      return
    }
    const shape = state.current
    if (
      Date.now() >= request.expiresAt
      || state.pendingReminder
      || !shape
      || shape.appearance.generation !== state.generation
      || shape.sleep !== 'awake'
      || container.hidden
      || doc.hidden
      || dom.menu.open
      || !dom.composer.hidden
      || !dom.callPanel.hidden
      || state.todoPanel !== undefined
      || dom.status.classList.contains('is-on')
    ) {
      host.report({ type: 'reminder-receipt', generation: state.generation, requestId: request.requestId, displayed: false })
      return
    }
    const pending = { id: request.requestId, generation: state.generation }
    state.pendingReminder = pending
    setStatus(message.text, 10_000)
    state.visibleReminder = request.requestId
    view.requestAnimationFrame(() => view.requestAnimationFrame(() => {
      if (state.pendingReminder !== pending || state.disposed) return
      const visible = state.generation === pending.generation
        && state.current === shape
        && shape.sleep === 'awake'
        && Date.now() < request.expiresAt
        && !container.hidden
        && !doc.hidden
        && !dom.menu.open
        && dom.composer.hidden
        && dom.callPanel.hidden
        && state.todoPanel === undefined
        && dom.status.classList.contains('is-on')
        && !dom.status.classList.contains('is-obscured')
        && dom.status.textContent === message.text
      state.pendingReminder = undefined
      host.report({ type: 'reminder-receipt', generation: pending.generation, requestId: pending.id, displayed: visible })
    }))
    return
  }

  if (message.todo !== undefined) {
    const identity = message.identity
    const result = message.todo
    const pending = state.todoPending.get(result.requestId)
    if (
      message.generation !== state.generation
      || identity === undefined
      || state.rendererIdentity === undefined
      || identity.petId !== state.rendererIdentity.petId
      || identity.ownerEpoch !== state.rendererIdentity.ownerEpoch
      || pending === undefined
      || pending.generation !== state.generation
    ) {
      return
    }
    state.todoPending.delete(result.requestId)
    clearTimeout(pending.timer)
    if (result.ok) pending.resolve(result.items ?? [])
    else pending.reject(new Error(result.error))
    hooks.requestInputSync()
    return
  }

  if (message.generation !== state.generation) return

  if (message.whisper !== undefined) {
    const { identity, whisper } = message
    const request = state.pendingWhisper
    const shape = state.current
    if (
      state.rendererIdentity === undefined
      || identity === undefined
      || identity.petId !== state.rendererIdentity.petId
      || identity.ownerEpoch !== state.rendererIdentity.ownerEpoch
    ) {
      return
    }
    const automatic = whisper.state === 'result' && whisper.automatic === true
    let ttl = 6000
    if (whisper.state === 'result') {
      const now = Date.now()
      const remaining = whisper.expiresAt - now
      if (!Number.isSafeInteger(whisper.expiresAt) || remaining <= 0) return
      if (automatic) {
        for (const [id, expiry] of state.seenAutomaticWhispers) if (expiry <= now) state.seenAutomaticWhispers.delete(id)
        if (state.seenAutomaticWhispers.has(whisper.requestId)) return
        state.seenAutomaticWhispers.set(whisper.requestId, whisper.expiresAt)
      }
      ttl = Math.min(ttl, remaining)
    }
    if (
      shape === undefined
      || shape.appearance.generation !== state.generation
      || shape.sleep !== 'awake'
      || container.hidden
      || doc.hidden
    ) {
      return
    }
    if (automatic ? request !== undefined : request?.requestId !== whisper.requestId || request.generation !== state.generation) return
    const whisperImageName = whisper.state === 'result' ? (message.imageName ?? request?.imageName) : undefined
    const image = whisperImageName !== undefined
      ? PET_MEMES.find(item => item.name === whisperImageName)?.url
      : undefined
    if (!automatic) host.clearLocalWhisper()
    host.setWhisperStatus(
      message.text.slice(0, 256),
      ttl,
      image,
      message.capsule === undefined ? undefined : { capsule: message.capsule },
    )
    if (whisper.state === 'result') host.playLocalEvent(shape, 'whisper')
    return
  }

  if (message.call !== undefined) {
    if (state.voiceTranscriptPending) {
      state.voiceTranscriptPending = false
      chatOverlay.setPending(false)
    }
    const shape = state.current
    const activeCallNotice = message.call !== 'ended' && message.call !== 'failed'
    const wasRequested = state.callRequested
    if (activeCallNotice) {
      audioCtrl.stopVoice()
      state.callRequested = true
      if (!wasRequested) {
        dom.composer.hidden = true
        host.renderStagedFiles()
        chatOverlay.renderChatLog()
        host.syncLivingRigState()
      }
    }
    dom.callPanel.hidden = !activeCallNotice || (wasRequested && !dom.composer.hidden)
    dom.callState.textContent = message.text
    host.setCallSpeaking(shape, message.call === 'speaking')
    if (message.muted !== undefined) presentMuteButton(doc, dom.mute, message.muted)
    if (!activeCallNotice) {
      state.callRequested = false
      presentMuteButton(doc, dom.mute, false)
    }
    if (dom.menu.open && wasRequested !== state.callRequested) menuCtrl.renderActions()
    if (message.call === 'failed' && (state.dockPttActive || state.chipPttCapturing)) {
      state.pttFailureNoticeActive = true
    }
    setStatus(message.text, message.call === 'failed' ? 9000 : 5000)
    hooks.requestInputSync()
    return
  }

  if (message.chat !== undefined) {
    const requestId = message.requestId
    const item = requestId === undefined ? undefined : state.chatInputs.get(requestId)
    if (
      requestId === undefined
      || item === undefined
      || message.attemptId === undefined
      || !item.attempts.has(message.attemptId)
      || (message.chat !== 'sent' && message.attemptId !== item.attemptId)
    ) {
      return
    }
    const isCurrent = state.pendingInput?.requestId === requestId
    if (message.chat === 'sent') {
      if (item.timer !== undefined) clearTimeout(item.timer)
      state.chatInputs.delete(requestId)
      if (isCurrent) state.pendingInput = undefined
    } else if (message.chat === 'failed' || message.chat === 'unconfirmed') {
      if (item.timer !== undefined) clearTimeout(item.timer)
      item.timer = undefined
      item.failed = true
      item.unconfirmed = message.chat === 'unconfirmed'
      chatOverlay.setPending(false)
    }
    host.renderFailedInputs()
    if (isCurrent || message.chat === 'failed' || message.chat === 'unconfirmed') {
      setStatus(message.text, message.chat === 'sending' ? 8000 : 6000)
    }
    if ((message.chat === 'failed' || message.chat === 'unconfirmed') && isCurrent && dom.input.value === '') {
      dom.composer.hidden = false
      host.renderStagedFiles()
      chatOverlay.renderChatLog()
      host.syncLivingRigState()
      dom.input.value = item.text
      dom.input.focus()
      hooks.requestInputSync()
    }
    return
  }

  if (message.noticeId?.startsWith('voice-transcript-') === true && message.text.trim().length === 0) {
    return
  }

  if (message.reaction !== undefined) {
    state.lastExplainReaction = message.reaction
    if (state.lastExplainReactionTimer !== undefined) clearTimeout(state.lastExplainReactionTimer)
    state.lastExplainReactionTimer = setTimeout(() => {
      state.lastExplainReactionTimer = undefined
      if (state.disposed) return
      state.lastExplainReaction = undefined
      host.syncLivingRigState()
    }, 25_000)
  }

  const shape = state.current
  if (
    shape !== undefined
    && shape.appearance.generation === state.generation
    && shape.sleep === 'awake'
    && shape.motion === undefined
    && !shape.callSpeaking
    && shape.commands.size === 0
    && !(shape.ambient !== undefined && !shape.ambientIdle)
    && shape.work.state === 'idle'
    && container.dataset.panicHidden !== 'true'
    && !container.hidden
    && !doc.hidden
  ) {
    if (message.reaction !== undefined) {
      const available = shape.appearance.catalog.actions.filter(action => !shape.failedLocals.has(action.name))
      const reactionClip = chooseExplainReactionAction(available, message.reaction, shape.lastAction, Math.random, shape.facing)
      if (reactionClip !== undefined && !host.playLocal(shape, reactionClip, false)) {
        host.armNext(shape)
      }
    } else if (message.actionHint !== undefined) {
      const cueClip = choreography.chooseNoticeCueClip(
        shape.appearance.catalog.actions,
        shape.failedLocals,
        shape.facing,
        message.actionHint,
        state.companionState,
        Date.now(),
      )
      if (cueClip !== undefined && !host.playLocal(shape, cueClip, false)) {
        host.armNext(shape)
      }
    }
  }

  const hasInteractiveMeta = (message.actions !== undefined && message.actions.length > 0)
    || message.priority === 'interactive'
    || message.noticeId !== undefined
  const hasBubbleExtras = hasInteractiveMeta
    || message.imageName !== undefined
    || message.capsule !== undefined
  const hasVoiceCaptureAction = message.actions?.some(
    action => action.id === 'voice-reply-send' || action.id === 'voice-reply-cancel',
  ) === true

  if (message.text.trim().length > 0 && message.noticeId?.startsWith('voice-transcript-') === true) {
    chatOverlay.pushChatTurn('user', message.text)
    chatOverlay.setPending(true)
    state.voiceTranscriptPending = true
  } else if (
    message.text.trim().length > 0
    && (
      message.noticeId?.startsWith('chat-reply-') === true
      || message.noticeId?.startsWith('proactive-') === true
      || message.noticeId?.startsWith('drop-reply-') === true
      || message.noticeId?.startsWith('inner-') === true
      || message.noticeId?.startsWith('flow-break-') === true
    )
  ) {
    if (message.noticeId.startsWith('chat-reply-')) {
      audioCtrl.suppressDoneVoiceOnChatReply()
    }
    chatOverlay.pushChatTurn('pet', message.text)
    state.voiceTranscriptPending = false
  } else if (
    (message.text.trim().length > 0 && message.actionHint !== 'think')
    || (message.text === '' && (state.noticeThinkActive || state.voiceTranscriptPending))
  ) {
    chatOverlay.setPending(false)
    state.voiceTranscriptPending = false
  }

  if (message.text === '') {
    state.pttFailureNoticeActive = false
  } else if (!hasVoiceCaptureAction && (state.dockPttActive || state.chipPttCapturing)) {
    state.pttFailureNoticeActive = true
  }

  const isInteractiveBubble = (message.actions !== undefined && message.actions.length > 0) || message.priority === 'interactive'
  const suppressNoticeForTailSlap = !isInteractiveBubble
    && message.text !== ''
    && affect.snapshot().phase === 'tail-slap'
  if (!suppressNoticeForTailSlap) {
    if (hasBubbleExtras) {
      const interactiveTtl = computeBubbleTtlMs(
        message.text,
        isInteractiveBubble,
        hasVoiceCaptureAction ? 55_000 : undefined,
      )
      setStatus(message.text.slice(0, 4096), interactiveTtl, undefined, undefined, {
        ...(message.noticeId === undefined ? {} : { noticeId: message.noticeId }),
        ...(message.sessionId === undefined ? {} : { sessionId: message.sessionId }),
        ...(message.actions === undefined ? {} : { actions: message.actions }),
        ...(message.priority === undefined ? {} : { priority: message.priority }),
        ...(message.imageName === undefined ? {} : { imageName: message.imageName }),
        ...(message.capsule === undefined ? {} : { capsule: message.capsule }),
      })
    } else {
      setStatus(message.text.slice(0, 4096), computeBubbleTtlMs(message.text, false))
    }
  }

  if (message.actionHint === 'think' && message.text !== '') {
    state.noticeThinkActive = true
    if (state.noticeThinkTimer !== undefined) clearTimeout(state.noticeThinkTimer)
    state.noticeThinkTimer = setTimeout(() => {
      state.noticeThinkTimer = undefined
      if (state.disposed) return
      state.noticeThinkActive = false
      host.syncLivingRigState()
    }, 12_000)
  }
  state.listeningRigActive = message.text !== '' && (
    hasVoiceCaptureAction
    || message.text.startsWith('正在听你说')
    || message.text.startsWith('正在听写')
    || message.actionHint === 'listen'
  )
  host.syncLivingRigState()
}

function handleVisibilityMessage(host: PetProtocolHost, visible: boolean): void {
  const {
    document: doc, container, state, hooks,
    choreography, tactileReactions, stageFx, bubbleView,
    workRailCtrl, menuCtrl, motionRunner, edgePeekCtrl, audioCtrl, heartPulse,
  } = host

  if (!visible) {
    audioCtrl.stopVoice()
    audioCtrl.stopBubbleSpeechSfx()
    host.failReminder()
    if (state.visibleReminder !== undefined) bubbleView.setStatus('')
  }
  container.hidden = !visible
  if (state.generation > 0) host.report({ type: 'visibility-state', generation: state.generation, visible: visible && !doc.hidden })
  if (!visible) {
    edgePeekCtrl.setSuppressed(true)
    state.taskGuard = { activeTaskId: undefined, priority: undefined }
    if (state.sleepEmoteTimer !== undefined) {
      clearInterval(state.sleepEmoteTimer)
      state.sleepEmoteTimer = undefined
    }
    motionRunner.clearTimers()
    choreography.reset()
    tactileReactions.reset()
    host.clearAffectAndGazeTimers()
    workRailCtrl.clear()
    stageFx.clearNow()
    host.clearTailRush(state.current)
    state.pendingFollowUpAction = undefined
    host.clearLocalWhisper()
    host.closeScorePopup()
    heartPulse.clear()
    hooks.releaseInput()
    host.clearIdlePreview()
    host.destroy(state.candidate)
    state.candidate = undefined
    host.destroy(state.current)
    state.current = undefined
    menuCtrl.renderActions()
  } else {
    host.syncEdgePeekSuppression()
    host.evaluateEdgePeekAtRest()
  }
  host.syncLivingRigState()
}

/**
 * 创建桌宠文档协议处理器，统一分发来自 Host 的命令与控制消息。
 * @param host - 协议宿主上下文。
 * @returns 包含 `execute` 与 `receive` 的协议处理器句柄。
 */
export function createPetProtocolHandler(host: PetProtocolHost): PetProtocolHandler {
  const {
    document: doc, container, state, hooks,
    livingRig, stageFx, bubbleView, menuCtrl, edgePeekCtrl, layoutCtrl,
  } = host

  const prepare = (appearance: PetDesktopAppearance, blobs?: readonly Blob[], previewOnly = false): Promise<void> => (
    prepareAppearance(host, appearance, blobs, previewOnly)
  )

  const execute = (command: PetDesktopCommand): void => {
    handleExecuteCommand(host, command)
  }

  const receive = (message: PetDesktopMessage | DesktopPetHudMessage): void => {
    if (state.disposed) return
    switch (message.type) {
      case 'init': host.initialize(message.generation, message.layout, message.identity); break
      case 'layout': if (message.generation === state.generation) layoutCtrl.applyLayout(message.layout); break
      case 'displays': {
        state.displays = message.displays
        if (edgePeekCtrl.isActive()) {
          edgePeekCtrl.exit(false)
        }
        if (state.current?.motion !== undefined) {
          layoutCtrl.reclampMotionForDisplays(state.current)
        }
        menuCtrl.layoutMenu()
        host.evaluateEdgePeekAtRest()
        hooks.requestInputSync()
        break
      }
      case 'overlay-cancel': hooks.cancelTransientOverlay(); break
      case 'cursor-gaze': {
        if (
          message.generation !== state.generation
          || state.current === undefined
          || state.current.disposed
          || state.current.sleep !== 'awake'
          || state.current.motion !== undefined
          || container.hidden
          || doc.hidden
          || container.dataset.panicHidden === 'true'
          || !Number.isFinite(message.nx)
          || !Number.isFinite(message.ny)
        ) {
          break
        }
        if (performance.now() - state.lastLocalMouseMoveAt < 150) break
        const rawNx = Math.max(-1, Math.min(1, message.nx))
        const rawNy = Math.max(-1, Math.min(1, message.ny))
        const mag = Math.hypot(rawNx, rawNy)
        const falloff = mag > 0.65 ? (0.65 + (mag - 0.65) * 0.55) / mag : 1
        const nx = Math.max(-1, Math.min(1, rawNx * falloff))
        const ny = Math.max(-1, Math.min(1, rawNy * falloff))
        livingRig.setCursorTarget(nx, ny)
        const metrics = layoutCtrl.getAnchorMetrics()
        stageFx.setGazeHighlight({
          anchorCenterX: metrics.centerX,
          anchorCenterY: metrics.centerY,
          anchorWidth: metrics.width,
          anchorHeight: metrics.height,
          nx,
          ny,
        })
        if (state.cursorStillnessTimer !== undefined) clearTimeout(state.cursorStillnessTimer)
        state.cursorStillnessTimer = setTimeout(() => {
          state.cursorStillnessTimer = undefined
          if (state.disposed || state.generation !== message.generation) return
          livingRig.setCursorTarget(0, 0)
          stageFx.setGazeHighlight(null)
        }, 4000)
        break
      }
      case 'appearance-preview': void prepare(message.appearance, undefined, true); break
      case 'appearance': void prepare(message.appearance); break
      case 'appearance-begin':
        if (message.appearance.generation === state.generation) {
          state.incoming = { appearance: message.appearance, assets: [], blobs: [], pendingLoads: [] }
        }
        break
      case 'appearance-asset': handleAppearanceAssetMessage(host, message); break
      case 'appearance-finish': handleAppearanceFinishMessage(host, message, prepare); break
      case 'appearance-abort':
        if (
          state.incoming
          && state.incoming.appearance.generation === message.generation
          && state.incoming.appearance.requestId === message.requestId
          && state.incoming.appearance.appearanceRevision === message.appearanceRevision
        ) {
          state.incoming = undefined
        }
        break
      case 'activate':
      case 'discard': decideAppearance(host, message); break
      case 'command': execute(message.command); break
      case 'notice': handleNoticeMessage(host, message); break
      case 'visibility': handleVisibilityMessage(host, message.visible); break
      case 'co-drive': {
        if (message.generation !== state.generation) break
        const interrupted = message.phase === 'paused' && (message.reason === 'wm_input' || message.reason === 'esc')
        state.coDrivePhase = message.active ? message.phase : (interrupted ? 'paused' : undefined)
        if (state.coDrivePhase !== undefined) container.dataset.coDrivePhase = state.coDrivePhase
        else delete container.dataset.coDrivePhase
        if (
          message.nx !== undefined
          && message.ny !== undefined
          && Number.isFinite(message.nx)
          && Number.isFinite(message.ny)
          && !container.hidden
          && !doc.hidden
          && container.dataset.panicHidden !== 'true'
        ) {
          const nx = Math.max(-1, Math.min(1, message.nx))
          const ny = Math.max(-1, Math.min(1, message.ny))
          livingRig.setCursorTarget(nx, ny)
          const metrics = layoutCtrl.getAnchorMetrics()
          stageFx.setGazeHighlight({
            anchorCenterX: metrics.centerX,
            anchorCenterY: metrics.centerY,
            anchorWidth: metrics.width,
            anchorHeight: metrics.height,
            nx,
            ny,
          })
        } else if (!message.active) {
          livingRig.setCursorTarget(0, 0)
          stageFx.setGazeHighlight(null)
        }
        host.syncLivingRigState()
        break
      }
      case 'r2-confirm': {
        if (message.generation !== state.generation) break
        const payload = message.payload
        if (payload === null) {
          if (state.activeR2Token !== undefined) {
            state.activeR2Token = undefined
            if (state.coDrivePhase === 'escalate_prompt') {
              state.coDrivePhase = undefined
              delete container.dataset.coDrivePhase
            }
            bubbleView.setStatus('')
            host.syncLivingRigState()
          }
          break
        }
        state.activeR2Token = payload.token
        state.coDrivePhase = 'escalate_prompt'
        container.dataset.coDrivePhase = 'escalate_prompt'
        host.syncLivingRigState()
        const safeImage = typeof payload.previewDataUrl === 'string'
          && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/u.test(payload.previewDataUrl)
          ? payload.previewDataUrl
          : undefined
        const detailLine = [payload.targetLabel, payload.detail]
          .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
          .join(' · ')
          .slice(0, 220)
        bubbleView.setStatus(
          payload.actionSummary.slice(0, 256),
          120_000,
          safeImage,
          detailLine || undefined,
          {
            noticeId: `r2-confirm:${payload.token}`,
            sessionId: payload.sessionId,
            priority: 'interactive',
            capsule: { tone: 'dark', label: 'R2 高风险确认' },
            actions: [
              {
                id: 'r2-approve-once',
                label: payload.approveOnceLabel ?? '仅此一次允许',
                primary: true,
                sessionId: payload.sessionId,
                draft: payload.token,
              },
              {
                id: 'r2-approve-session',
                label: payload.approveSessionLabel ?? '本会话内允许',
                sessionId: payload.sessionId,
                draft: payload.token,
              },
              {
                id: 'r2-deny',
                label: payload.denyLabel ?? '拒绝',
                sessionId: payload.sessionId,
                draft: payload.token,
              },
            ],
          },
        )
        break
      }
      default: bubbleView.setStatus(PET_LABELS.unknownMessage, 6000)
    }
  }

  return { execute, receive }
}
