/**
 * Host command execution (`execute`) and desktop message dispatch (`receive`)
 * extracted from `pet-document.ts`, including chunked appearance asset loading,
 * companion/affect/work commands, and notice/reminder/todo/whisper/call routing.
 */
import type { createPetPlayer, PetPlayerReceipt } from '@deepseek-ai/dsh-client-ui-avenlo-pet/src/client/player.ts'
import type { PetActionMeta, PetCompanionState } from '@deepseek-ai/dsh-avenlo-pet/types'
import type {
  PetDesktopAppearance,
  PetDesktopAsset,
  PetDesktopCommand,
  PetDesktopEvent,
  PetDesktopLayout,
  PetDesktopMessage,
  PetRendererIdentity,
  PetWorkSessionItem,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { chooseChatAffectAction, chooseExplainReactionAction } from '@deepseek-ai/dsh-client-ui-avenlo-pet/src/client/schedule.ts'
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
import { presentMuteButton, type PetAudioController, type PetHeartPulseManager } from './pet-document-dom.ts'
import type { PetDocumentInteractionHooks } from './pet-document-interactions.ts'
import type { PetLayoutController } from './pet-document-layout.ts'
import { fetchArrayBufferWithTimeout } from './pet-motion/document-wiring.ts'
import {
  applyPetGazeFocus,
  CHAT_AFFECT_GRACE_MS,
  clamp,
  describePlayRejectReason,
  el,
  isCompanionSilent,
  PET_LABELS,
  pickDefined,
  reasonCode,
  resolveWalkClip,
  type DesktopPetHudMessage,
  type IncomingAppearance,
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
  readonly setWhisperStatus: (text: string, ttl: number, image?: string, meta?: PetBubbleInteractiveMeta, ephemeral?: boolean) => void
  readonly renderStagedFiles: () => void
  readonly renderFailedInputs: () => void
  readonly syncLivingRigState: () => void
  readonly syncEdgePeekSuppression: () => void
  readonly evaluateEdgePeekAtRest: () => void
  readonly syncFacingWithPrimarySide: (shape: Shape | undefined) => void
  readonly reportSulkingIfEntered: (shape: Shape | undefined) => void
  readonly applyAffectReaction: (
    shape: Shape, reaction: PetAffectReaction, originX?: number, originY?: number, options?: { readonly skipClip?: boolean },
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
  readonly setCallSpeaking: (shape: Shape | undefined, speaking: boolean, level?: number, source?: 'command' | 'call') => void
}

/** 主进程经 `PET_IPC.message` 推送给桌宠窗口的界面语言同步消息。 */
export type DesktopPetLocaleMessage = { readonly type: 'locale'; readonly locale: 'zh' | 'en' }

/** 桌宠协议命令执行与消息接收句柄。 */
export interface PetProtocolHandler {
  readonly execute: (command: PetDesktopCommand) => void
  readonly receive: (message: PetDesktopMessage | DesktopPetHudMessage | DesktopPetLocaleMessage) => void
}

const CHAT_NOTICE_PREFIXES = ['chat-reply-', 'proactive-', 'drop-reply-', 'inner-', 'flow-break-'] as const

const matchesRendererIdentity = (
  identity: PetRendererIdentity | undefined,
  expected: PetRendererIdentity | undefined,
): boolean => (
  identity !== undefined && expected !== undefined && identity.petId === expected.petId && identity.ownerEpoch === expected.ownerEpoch
)

const matchesIncomingBatch = (
  incoming: IncomingAppearance | undefined,
  msg: { readonly generation: number; readonly requestId: string; readonly appearanceRevision: number },
): incoming is IncomingAppearance => (
  incoming !== undefined
  && incoming.appearance.generation === msg.generation
  && incoming.appearance.requestId === msg.requestId
  && incoming.appearance.appearanceRevision === msg.appearanceRevision
)

const assetToBlob = (asset: PetDesktopAsset): Blob => {
  const bytes = asset.bytes instanceof Uint8Array
    ? new Uint8Array(asset.bytes)
    : Uint8Array.from(atob(asset.dataBase64), ch => ch.charCodeAt(0))
  return new Blob([bytes], { type: asset.mime })
}

type CommandHandler<K extends PetDesktopCommand['kind'] = PetDesktopCommand['kind']> = (
  host: PetProtocolHost,
  command: Extract<PetDesktopCommand, { kind: K }>,
) => void

const COMMAND_HANDLERS: { [K in PetDesktopCommand['kind']]: CommandHandler<K> } = {
  speaking: (host, cmd) => {
    const { dom, state, audioCtrl, bubbleTimer, bubbleView } = host
    if (cmd.speaking) { audioCtrl.stopVoice(); audioCtrl.stopBubbleSpeechSfx() }
    host.setCallSpeaking(state.current, cmd.speaking, cmd.level, 'command')
    const caption = cmd.caption
    if (cmd.speaking && caption?.text !== undefined) {
      bubbleView.setStatus(caption.text, 60_000)
      state.statusCaption = caption.id
      bubbleTimer.onSpeakingChanged(true, true, dom.status.classList.contains('is-on'))
    } else if (caption !== undefined && !cmd.speaking && state.statusCaption === caption.id) {
      bubbleTimer.onSpeakingChanged(false, true, dom.status.classList.contains('is-on'))
    } else if (caption === undefined || (!cmd.speaking && bubbleTimer.isSpeakingHold())) {
      bubbleTimer.onSpeakingChanged(cmd.speaking, false, dom.status.classList.contains('is-on'))
    }
    if (bubbleTimer.isHovered() || bubbleTimer.isSpeakingHold() || state.current?.callSpeaking === true) {
      dom.status.dataset.bubblePaused = 'true'
    } else {
      delete dom.status.dataset.bubblePaused
    }
  },

  'soft-sleep': (host, cmd) => {
    if (cmd.sleeping) host.audioCtrl.stopBubbleSpeechSfx()
    if (!host.state.current) return
    if (cmd.sleeping) host.startSoftSleep(host.state.current)
    else host.endSoftSleep(host.state.current)
  },

  'panic-hide': (host, cmd) => {
    const { container, state, hooks, audioCtrl, stageFx, bubbleView } = host
    if (cmd.hidden) {
      audioCtrl.stopVoice(); audioCtrl.stopBubbleSpeechSfx(); bubbleView.finishActivePtt(true)
      host.clearTailRush(state.current); container.dataset.panicHidden = 'true'
      hooks.releaseInput()
    } else {
      delete container.dataset.panicHidden
    }
    stageFx.setSuppressed({ panicHidden: cmd.hidden })
    host.syncEdgePeekSuppression(); host.syncLivingRigState()
    if (!cmd.hidden) { host.layoutCtrl.updateBodyHit(); hooks.requestInputSync() }
  },

  'walk-to': (host, cmd) => {
    const { container, dom, state, motionRunner, edgePeekCtrl } = host
    const shape = state.current
    if (!shape || shape.disposed || shape.appearance.generation !== state.generation
      || shape.sleep !== 'awake' || container.hidden || container.dataset.panicHidden === 'true') return
    const incomingPriority = cmd.priority ?? 'background'
    if (shape.motion?.kind === 'drag' || shape.motion?.kind === 'flight') return
    if (state.taskGuard.priority === 'foreground' && incomingPriority === 'background') return
    if (incomingPriority === 'background' && (dom.menu.open || !dom.composer.hidden || !dom.callPanel.hidden)) return
    if (incomingPriority === 'foreground' && state.taskGuard.priority === 'background') motionRunner.stopMoveOnly(shape)
    edgePeekCtrl.exit(false); host.cancelHostCommands(shape)
    const taskId = cmd.taskId ?? `walk-${String(Date.now())}`
    state.taskGuard = { activeTaskId: taskId, priority: incomingPriority }
    host.syncEdgePeekSuppression()
    const releaseTaskGuard = (evaluatePeek: boolean): void => {
      if (state.taskGuard.activeTaskId === taskId) state.taskGuard = { activeTaskId: undefined, priority: undefined }
      host.syncEdgePeekSuppression()
      if (evaluatePeek) host.evaluateEdgePeekAtRest()
    }
    const started = motionRunner.startWalkTo(shape, pickDefined({
      x: cmd.x, y: cmd.y, clip: cmd.clip, returnAfterMs: cmd.returnAfterMs, taskId, priority: incomingPriority,
      onStartClip: () => {
        const clip = resolveWalkClip(shape, cmd.clip)
        return clip !== undefined && host.playLocal(shape, clip, true) ? shape.ambient : undefined
      },
      onArrive: () => { if (cmd.returnAfterMs === undefined || cmd.returnAfterMs <= 0) releaseTaskGuard(true) },
      onReturn: () => { releaseTaskGuard(true) },
      onCancel: () => { releaseTaskGuard(false) },
    }))
    if (!started) releaseTaskGuard(false)
  },

  'edge-peek': (host, cmd) => {
    host.edgePeekCtrl.setEnabled(cmd.enabled, cmd.side)
    if (cmd.enabled) host.evaluateEdgePeekAtRest()
    else { host.dom.stage.style.transform = ''; host.dom.stage.style.transformOrigin = '' }
  },

  'window-supervisor': (host, cmd) => {
    host.state.windowSupervisorEnabled = cmd.enabled
    host.container.dataset.petWindowSupervisor = String(cmd.enabled)
  },

  'companion-state': (host, cmd) => {
    const { dom, state, affect, choreography, stageFx, chatOverlay, audioCtrl } = host
    const previous = state.companionState
    const nextPetName = cmd.petName ?? previous?.petName
    const nextState: PetCompanionState = pickDefined({
      petName: nextPetName,
      mood: cmd.mood === undefined ? previous?.mood : { ...cmd.mood },
      vitals: cmd.vitals === undefined ? previous?.vitals : { ...cmd.vitals },
      resting: cmd.resting ?? previous?.resting,
      activity: cmd.activity ?? previous?.activity,
      moodLabel: cmd.moodLabel ?? previous?.moodLabel,
      anger: cmd.anger ?? previous?.anger,
      primarySide: cmd.primarySide ?? previous?.primarySide,
      vibePreset: cmd.vibePreset ?? previous?.vibePreset,
      fullscreenSuppressed: cmd.fullscreenSuppressed ?? previous?.fullscreenSuppressed,
      silent: cmd.silent ?? previous?.silent,
      voiceCallActive: cmd.voiceCallActive ?? previous?.voiceCallActive,
    })
    state.companionState = nextState
    if (nextPetName !== previous?.petName) {
      const petName = host.resolvePetName()
      if (dom.dropOverlay.hidden) dom.dropBadge.textContent = `松手喂给${petName}阅读`
      dom.dockTalk.title = `让${petName}随便聊聊`
      dom.dockFeed.title = `给${petName}投喂`
      chatOverlay.renderChatLog()
    }
    affect.syncCompanion(nextState)
    stageFx.setSuppressed({ fullscreenSuppressed: nextState.fullscreenSuppressed === true, silent: isCompanionSilent(nextState) })
    if (nextState.fullscreenSuppressed === true || isCompanionSilent(nextState) || nextState.voiceCallActive === true) {
      audioCtrl.stopVoice(); audioCtrl.stopBubbleSpeechSfx()
    }
    host.syncEdgePeekSuppression()
    const shape = state.current
    if (shape !== undefined) {
      shape.companionState = nextState
      host.syncFacingWithPrimarySide(shape)
      if (choreography.shouldRefreshIdleOnCompanionChange(previous, nextState) && shape.sleep === 'awake'
        && shape.ambientIdle !== undefined && !shape.callSpeaking && shape.motion === undefined
        && shape.work.state === 'idle' && shape.commands.size === 0) {
        host.clearSchedule(shape)
        shape.timer = setTimeout(() => { shape.timer = undefined; host.scheduleNext(shape) }, 450)
      }
    }
    host.syncLivingRigState()
  },

  'chat-affect': (host, cmd) => {
    const { document: doc, container, state, affect, stageFx, layoutCtrl } = host
    state.lastChatAffectMood = cmd.mood
    host.clearChatAffectGrace()
    if (cmd.mood !== 'neutral') state.chatAffectGraceUntil = Date.now() + CHAT_AFFECT_GRACE_MS
    if (state.lastChatAffectTimer !== undefined) clearTimeout(state.lastChatAffectTimer)
    state.lastChatAffectTimer = cmd.mood === 'neutral' ? undefined : setTimeout(() => {
      state.lastChatAffectTimer = undefined
      if (state.disposed) return
      state.lastChatAffectMood = undefined
      host.syncLivingRigState()
    }, 25_000)
    const reaction = affect.onChatAffect(cmd.mood, cmd.intensity)
    const shape = state.current
    if (shape && shape.appearance.generation === state.generation && shape.sleep === 'awake'
      && shape.motion === undefined && !shape.callSpeaking && !(shape.ambient !== undefined && !shape.ambientIdle)
      && shape.commands.size === 0 && container.dataset.panicHidden !== 'true' && !container.hidden && !doc.hidden) {
      const m = layoutCtrl.getAnchorMetrics()
      const fxX = m.centerX + m.width * 0.2, fxY = Math.max(18, m.centerY - m.height * 0.3)
      if (cmd.mood === 'angry' || cmd.mood === 'tsundere') stageFx.pulseMoodEmote('sweat', fxX, fxY)
      else if (cmd.mood === 'happy' || cmd.mood === 'curious' || cmd.mood === 'shy') stageFx.pulseMoodEmote('sparkle', fxX, fxY)
      if (!host.applyAffectReaction(shape, reaction)) {
        const available = shape.appearance.catalog.actions.filter(a => !shape.failedLocals.has(a.name))
        const mapped = chooseChatAffectAction(available, cmd.mood, cmd.intensity, shape.lastAction, Math.random, shape.facing)
        if (mapped !== undefined && !host.playLocal(shape, mapped, false)) host.armNext(shape)
      }
    } else {
      host.reportSulkingIfEntered(shape)
      host.syncLivingRigState()
    }
  },

  work: (host, cmd) => {
    if (host.state.current) host.applyWork(host.state.current, cmd.state, cmd.task ?? null, cmd.sessions)
  },

  behavior: (host, cmd) => {
    const { state, motionRunner, audioCtrl } = host
    state.behavior = pickDefined({
      frequency: cmd.frequency, physics: cmd.physics, switches: { ...cmd.switches }, fixed: cmd.fixed,
      home: cmd.home === undefined ? undefined : { ...cmd.home },
    })
    if (state.current) {
      state.current.behavior = { ...state.behavior, switches: { ...state.behavior.switches } }
      if (cmd.fixed && state.current.motion?.kind === 'move') motionRunner.stopMoveOnly(state.current)
    }
    if (!cmd.switches.clickSound) { audioCtrl.stopVoice(); audioCtrl.stopBubbleSpeechSfx() }
  },

  stop: (host, cmd) => {
    const cur = host.state.current
    if (cur?.appearance.generation === host.state.generation && cur.commands.has(cmd.commandId)) {
      cur.player.cancel(cmd.commandId)
    }
  },

  play: (host, cmd) => {
    const { container, state, bubbleView, motionRunner } = host
    const fail = (reason: string): void => {
      host.report({ type: 'receipt', generation: state.generation, report: { ...cmd.identity, status: 'failed', reason } })
    }
    const shape = state.current
    if (cmd.identity.rendererGeneration !== state.generation || !shape || shape.appearance.generation !== state.generation
      || shape.appearance.appearanceId !== cmd.appearanceId || shape.appearance.appearanceVersion !== cmd.appearanceVersion
      || shape.appearance.appearanceRevision !== cmd.identity.appearanceRevision) {
      fail('stale-appearance'); return
    }
    if (shape.commands.has(cmd.identity.commandId)) return
    if (shape.sleep !== 'awake') { fail('sleeping'); return }
    for (const running of shape.commands.keys()) shape.player.cancel(running)
    shape.commands.clear(); host.clearSchedule(shape); host.stopAmbient(shape); motionRunner.stopMotion(shape)
    shape.commands.set(cmd.identity.commandId, cmd)
    host.syncEdgePeekSuppression()
    const result = shape.player.play({
      commandId: cmd.identity.commandId, appearanceId: cmd.appearanceId, appearanceVersion: cmd.appearanceVersion,
      appearanceRevision: cmd.identity.appearanceRevision, rendererGeneration: cmd.identity.rendererGeneration, name: cmd.name,
    })
    if (!result.accepted) {
      const code = reasonCode(result.reason)
      shape.commands.delete(cmd.identity.commandId)
      fail(code)
      bubbleView.setStatus(`动作未执行：${describePlayRejectReason(code)}`, 6000)
      host.resumeWork(shape)
    } else {
      host.stopAmbient(shape); motionRunner.stopMotion(shape)
      container.dataset.petAction = cmd.name
    }
  },
}

function recordIncomingAsset(
  host: PetProtocolHost,
  incoming: IncomingAppearance,
  message: Extract<PetDesktopMessage, { type: 'appearance-asset' }>,
  blob: Blob,
): void {
  incoming.blobs.push(blob)
  incoming.assets.push({ ...message.asset, dataBase64: '' })
  host.report({
    type: 'asset-ack', generation: message.generation, requestId: message.requestId,
    appearanceRevision: message.appearanceRevision, name: message.asset.name,
  })
}

function handleAppearanceAssetMessage(
  host: PetProtocolHost,
  message: Extract<PetDesktopMessage, { type: 'appearance-asset' }>,
): void {
  const { view, state, bubbleView } = host
  if (!matchesIncomingBatch(state.incoming, message)) return
  const targetIncoming = state.incoming
  const { asset } = message
  if (typeof asset.assetUrl === 'string' && asset.assetUrl.length > 0) {
    const assetUrl = asset.assetUrl
    targetIncoming.pendingLoads.push((async () => {
      try {
        const buffer = await fetchArrayBufferWithTimeout(view.fetch.bind(view), assetUrl)
        if (state.disposed || state.incoming !== targetIncoming || !matchesIncomingBatch(state.incoming, message)) return
        recordIncomingAsset(host, targetIncoming, message, new Blob([buffer], { type: asset.mime }))
      } catch (error: unknown) {
        if (state.disposed || state.incoming !== targetIncoming) return
        state.incoming = undefined
        console.warn('pet: asset fetch failed', message.asset.name, error instanceof Error ? `${error.name}: ${error.message}` : String(error))
        bubbleView.setStatus(PET_LABELS.prepareFailed, 7000)
        host.report({
          type: 'prepared',
          generation: state.generation,
          requestId: message.requestId,
          appearanceRevision: message.appearanceRevision,
          ok: false,
          reason: 'asset-fetch-failed',
        })
      }
    })())
  } else {
    recordIncomingAsset(host, targetIncoming, message, assetToBlob(asset))
  }
}

function handleAppearanceFinishMessage(
  host: PetProtocolHost,
  message: Extract<PetDesktopMessage, { type: 'appearance-finish' }>,
  prepare: (appearance: PetDesktopAppearance, blobs?: readonly Blob[], previewOnly?: boolean) => Promise<void>,
): void {
  const { state, bubbleView } = host
  if (!matchesIncomingBatch(state.incoming, message) || state.incoming.finishing) return
  const completed = state.incoming
  if (completed.pendingLoads.length === 0) {
    state.incoming = undefined
    void prepare({ ...completed.appearance, assets: completed.assets }, completed.blobs)
    return
  }
  completed.finishing = true
  void Promise.all(completed.pendingLoads).then(() => {
    const stillValid = !state.disposed && state.incoming === completed && state.generation === message.generation
      && completed.appearance.requestId === message.requestId && completed.appearance.appearanceRevision === message.appearanceRevision
    if (state.incoming === completed) state.incoming = undefined
    if (stillValid && completed.blobs.length === completed.assets.length && completed.blobs.length > 0) {
      void prepare({ ...completed.appearance, assets: completed.assets }, completed.blobs)
    }
  }).catch(() => {
    if (state.incoming === completed) state.incoming = undefined
    if (!state.disposed) bubbleView.setStatus(PET_LABELS.prepareFailed, 7000)
  })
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
  if (!isDocumentActive() || appearance.generation !== state.generation) return
  if (previewOnly) {
    if (container.hidden || state.current !== undefined || state.candidate !== undefined
      || state.incoming !== undefined || state.idlePreview !== undefined) return
  } else {
    host.destroy(state.candidate); state.candidate = undefined
    const preview = state.idlePreview?.appearance
    if (preview !== undefined && (preview.requestId !== appearance.requestId || preview.appearanceId !== appearance.appearanceId
      || preview.appearanceVersion !== appearance.appearanceVersion || preview.appearanceRevision !== appearance.appearanceRevision)) {
      host.clearIdlePreview()
    }
  }
  const pendingShape = (): Shape | undefined => (previewOnly ? state.idlePreview : state.candidate)
  let shape: Shape | undefined
  try {
    const front = el(doc, 'video', { className: 'pet-video' }), back = el(doc, 'video', { className: 'pet-video' })
    const squashLayer = el(doc, 'div', { className: 'pet-squash', children: [front, back] })
    const element = el(doc, 'div', { className: 'pet-shape', dataset: { petShape: 'candidate' }, children: [squashLayer] })
    const player = host.factory({
      front, back, rendererGeneration: appearance.generation, loadTimeoutMs: host.loadTimeoutMs,
      onReceipt: (receipt) => { if (shape) host.playerReceipt(shape, receipt) },
      onDiagnostic: (diagnostic) => {
        console.error(`[avenlo-pet] stage=${diagnostic.stage} reason=${diagnostic.reason}`)
        if (shape === state.current) setStatus('桌宠画面恢复失败，请重新选择形象。', 6000)
      },
    })
    shape = {
      appearance, player, element, squashLayer, commands: new Map(), prepared: false, disposed: false,
      facing: 'left', sleep: 'awake', flipFacingOnEnd: false, lastAction: undefined,
      ambient: undefined, ambientIdle: undefined, timer: undefined, motion: undefined, motionFrame: undefined,
      lastPressAt: 0, justDraggedUntil: 0, squashAnimation: undefined, callSpeaking: false, callAmbient: undefined,
      failedLocals: new Set<string>(), failedLocalsAt: new Map<string, number>(), sleepTransition: false,
      ...(state.companionState === undefined ? {} : { companionState: state.companionState }),
      behavior: { ...state.behavior, switches: { ...state.behavior.switches } },
      work: { state: 'idle', task: null, local: undefined },
    }
    if (previewOnly) state.idlePreview = shape
    else state.candidate = shape
    dom.stage.append(element)
    if (state.idlePreview === undefined) setStatus(PET_LABELS.preparing, undefined, undefined, undefined, undefined, { ephemeral: true })
    await player.setAppearance({
      id: appearance.appearanceId, version: appearance.appearanceVersion, appearanceRevision: appearance.appearanceRevision,
      actions: appearance.assets.map((asset, index) => ({
        name: asset.name, role: asset.role, blob: blobs?.[index] ?? assetToBlob(asset),
      })),
    })
    if (!isDocumentActive() || state.generation !== appearance.generation || pendingShape() !== shape) { host.destroy(shape); return }
    shape.prepared = true
    if (previewOnly) { element.dataset.petShape = 'preview'; setStatus(''); return }
    setStatus('形象已准备，等待保存确认。', undefined, undefined, undefined, undefined, { ephemeral: true })
    host.report({
      type: 'prepared', generation: state.generation, requestId: appearance.requestId,
      appearanceRevision: appearance.appearanceRevision, ok: true,
    })
  } catch {
    const stillPending = pendingShape() === shape
    host.destroy(shape)
    if (!stillPending || !isDocumentActive() || state.generation !== appearance.generation) return
    if (previewOnly) { state.idlePreview = undefined; console.warn('pet: installed idle preview did not decode'); return }
    state.candidate = undefined
    setStatus(PET_LABELS.prepareFailed, 7000)
    host.report({
      type: 'prepared', generation: state.generation, requestId: appearance.requestId,
      appearanceRevision: appearance.appearanceRevision, ok: false, reason: 'media-prepare-failed',
    })
  }
}

function decideAppearance(host: PetProtocolHost, message: Extract<PetDesktopMessage, { type: 'activate' | 'discard' }>): void {
  const { document: doc, container, state, hooks, bubbleView, workRailCtrl, menuCtrl, layoutCtrl } = host
  const selected = state.candidate
  if (!selected || selected.disposed || message.generation !== state.generation
    || selected.appearance.generation !== message.generation
    || selected.appearance.requestId !== message.requestId
    || selected.appearance.appearanceRevision !== message.appearanceRevision) return
  if (message.type === 'discard') {
    state.candidate = undefined; host.destroy(selected)
    bubbleView.setStatus(state.current ? '已保留原形象。' : PET_LABELS.waiting, undefined, undefined, undefined, undefined, state.current ? undefined : { ephemeral: true })
    return
  }
  if (!selected.prepared) return
  const outgoing = state.current
  hooks.resetDock(); host.clearLocalWhisper(); workRailCtrl.clear()
  state.candidate = undefined; selected.element.dataset.petShape = 'current'; state.current = selected
  host.clearIdlePreview(); layoutCtrl.updateBodyHit(); hooks.requestInputSync()
  container.dataset.petSleepPhase = selected.sleep
  host.destroy(outgoing); host.syncSpeakingBadge(selected); host.syncLivingRigState()
  bubbleView.setStatus(''); menuCtrl.renderActions(); host.armNext(selected)
  host.report({ type: 'activated', generation: state.generation, requestId: message.requestId, appearanceRevision: message.appearanceRevision })
  host.report({ type: 'sleep-state', generation: state.generation, sleeping: selected.sleep !== 'awake' })
  host.report({ type: 'visibility-state', generation: state.generation, visible: !doc.hidden && !container.hidden })
}

function handleNoticeMessage(host: PetProtocolHost, message: Extract<PetDesktopMessage, { type: 'notice' }>): void {
  const { document: doc, view, container, dom, state, hooks, affect, choreography, bubbleView, chatOverlay, menuCtrl, audioCtrl } = host
  const { setStatus } = bubbleView

  if (message.reminder !== undefined) {
    const request = message.reminder
    if (message.generation !== state.generation || !matchesRendererIdentity(message.identity, state.rendererIdentity)) return
    if (request.action === 'cancel') {
      if (state.pendingReminder?.id === request.requestId || state.visibleReminder === request.requestId) {
        state.pendingReminder = undefined; setStatus('')
      }
      return
    }
    const shape = state.current
    if (Date.now() >= request.expiresAt || state.pendingReminder || !shape || shape.appearance.generation !== state.generation
      || shape.sleep !== 'awake' || container.hidden || doc.hidden || dom.menu.open || !dom.composer.hidden
      || !dom.callPanel.hidden || state.todoPanel !== undefined || dom.status.classList.contains('is-on')) {
      host.report({ type: 'reminder-receipt', generation: state.generation, requestId: request.requestId, displayed: false })
      return
    }
    const pending = { id: request.requestId, generation: state.generation }
    state.pendingReminder = pending; setStatus(message.text, 10_000, undefined, undefined, undefined, 'reminder'); state.visibleReminder = request.requestId
    view.requestAnimationFrame(() => view.requestAnimationFrame(() => {
      if (state.pendingReminder !== pending || state.disposed) return
      const visible = state.generation === pending.generation && state.current === shape && shape.sleep === 'awake'
        && Date.now() < request.expiresAt && !container.hidden && !doc.hidden && !dom.menu.open && dom.composer.hidden
        && dom.callPanel.hidden && state.todoPanel === undefined && dom.status.classList.contains('is-on')
        && !dom.status.classList.contains('is-obscured') && dom.status.textContent === message.text
      state.pendingReminder = undefined
      host.report({ type: 'reminder-receipt', generation: pending.generation, requestId: pending.id, displayed: visible })
    }))
    return
  }

  if (message.todo !== undefined) {
    const result = message.todo, pending = state.todoPending.get(result.requestId)
    if (message.generation !== state.generation || !matchesRendererIdentity(message.identity, state.rendererIdentity)
      || pending === undefined || pending.generation !== state.generation) return
    state.todoPending.delete(result.requestId)
    clearTimeout(pending.timer)
    if (result.ok) pending.resolve(result.items ?? [])
    else pending.reject(new Error(result.error))
    hooks.requestInputSync()
    return
  }

  if (message.generation !== state.generation) return

  if (message.whisper !== undefined) {
    const { whisper } = message, request = state.pendingWhisper, shape = state.current
    if (!matchesRendererIdentity(message.identity, state.rendererIdentity)) return
    const automatic = whisper.state === 'result' && whisper.automatic === true
    let ttl = 6000
    if (whisper.state === 'result') {
      const now = Date.now(), remaining = whisper.expiresAt - now
      if (!Number.isSafeInteger(whisper.expiresAt) || remaining <= 0) return
      if (automatic) {
        for (const [id, expiry] of state.seenAutomaticWhispers) if (expiry <= now) state.seenAutomaticWhispers.delete(id)
        if (state.seenAutomaticWhispers.has(whisper.requestId)) return
        state.seenAutomaticWhispers.set(whisper.requestId, whisper.expiresAt)
      }
      ttl = Math.min(ttl, remaining)
    }
    if (!shape || shape.appearance.generation !== state.generation || shape.sleep !== 'awake' || container.hidden || doc.hidden) return
    if (automatic ? request !== undefined : request?.requestId !== whisper.requestId || request.generation !== state.generation) return
    const whisperImageName = whisper.state === 'result' ? (message.imageName ?? request?.imageName) : undefined
    const image = whisperImageName !== undefined ? PET_MEMES.find(item => item.name === whisperImageName)?.url : undefined
    if (!automatic) host.clearLocalWhisper()
    host.setWhisperStatus(message.text.slice(0, 256), ttl, image, message.capsule === undefined ? undefined : { capsule: message.capsule })
    if (whisper.state === 'result') host.playLocalEvent(shape, 'whisper')
    return
  }

  if (message.call !== undefined) {
    if (state.voiceTranscriptPending) { state.voiceTranscriptPending = false; chatOverlay.setPending(false) }
    const activeCall = message.call !== 'ended' && message.call !== 'failed', wasRequested = state.callRequested
    if (activeCall) {
      audioCtrl.stopVoice(); state.callRequested = true
      if (!wasRequested) { dom.composer.hidden = true; host.renderStagedFiles(); chatOverlay.renderChatLog(); host.syncLivingRigState() }
    }
    dom.callPanel.hidden = !activeCall || (wasRequested && !dom.composer.hidden)
    dom.callState.textContent = message.text
    if (!activeCall && state.current !== undefined) state.current.commandSpeaking = false
    host.setCallSpeaking(state.current, message.call === 'speaking', undefined, 'call')
    if (message.muted !== undefined) presentMuteButton(doc, dom.mute, message.muted)
    if (!activeCall) { state.callRequested = false; presentMuteButton(doc, dom.mute, false) }
    if (dom.menu.open && wasRequested !== state.callRequested) menuCtrl.renderActions()
    if (message.call === 'failed' && (state.dockPttActive || state.chipPttCapturing)) state.pttFailureNoticeActive = true
    if (!activeCall) setStatus(message.text, message.call === 'failed' ? 9000 : 5000)
    hooks.requestInputSync()
    return
  }

  if (message.chat !== undefined) {
    const requestId = message.requestId, item = requestId === undefined ? undefined : state.chatInputs.get(requestId)
    if (requestId === undefined || item === undefined || message.attemptId === undefined || !item.attempts.has(message.attemptId)
      || (message.chat !== 'sent' && message.attemptId !== item.attemptId)) return
    const isCurrent = state.pendingInput?.requestId === requestId
    if (message.chat === 'sent') {
      if (item.timer !== undefined) clearTimeout(item.timer)
      state.chatInputs.delete(requestId)
      if (isCurrent) state.pendingInput = undefined
    } else if (message.chat === 'failed' || message.chat === 'unconfirmed') {
      if (item.timer !== undefined) clearTimeout(item.timer)
      item.timer = undefined; item.failed = true; item.unconfirmed = message.chat === 'unconfirmed'
      chatOverlay.setPending(false)
    }
    host.renderFailedInputs()
    if (isCurrent || message.chat === 'failed' || message.chat === 'unconfirmed') {
      setStatus(message.text, message.chat === 'sending' ? 8000 : 6000, undefined, undefined, undefined, message.chat === 'sending' ? { ephemeral: true } : undefined)
    }
    if ((message.chat === 'failed' || message.chat === 'unconfirmed') && isCurrent && dom.input.value === '') {
      dom.composer.hidden = false; host.renderStagedFiles(); chatOverlay.renderChatLog(); host.syncLivingRigState()
      dom.input.value = item.text; dom.input.focus(); hooks.requestInputSync()
    }
    return
  }

  if (message.noticeId?.startsWith('voice-transcript-') === true && message.text.trim().length === 0) return

  if (message.reaction !== undefined) {
    state.lastExplainReaction = message.reaction
    if (state.lastExplainReactionTimer !== undefined) clearTimeout(state.lastExplainReactionTimer)
    state.lastExplainReactionTimer = setTimeout(() => {
      state.lastExplainReactionTimer = undefined
      if (!state.disposed) { state.lastExplainReaction = undefined; host.syncLivingRigState() }
    }, 25_000)
  }

  const shape = state.current
  if (shape && shape.appearance.generation === state.generation && shape.sleep === 'awake' && shape.motion === undefined
    && !shape.callSpeaking && shape.commands.size === 0 && !(shape.ambient !== undefined && !shape.ambientIdle)
    && shape.work.state === 'idle' && container.dataset.panicHidden !== 'true' && !container.hidden && !doc.hidden) {
    if (message.reaction !== undefined) {
      const available = shape.appearance.catalog.actions.filter(action => !shape.failedLocals.has(action.name))
      const clip = chooseExplainReactionAction(available, message.reaction, shape.lastAction, Math.random, shape.facing)
      if (clip !== undefined && !host.playLocal(shape, clip, false)) host.armNext(shape)
    } else if (message.actionHint !== undefined) {
      const clip = choreography.chooseNoticeCueClip(
        shape.appearance.catalog.actions, shape.failedLocals, shape.facing, message.actionHint, state.companionState, Date.now(),
      )
      if (clip !== undefined && !host.playLocal(shape, clip, false)) host.armNext(shape)
    }
  }

  const hasInteractiveMeta = (message.actions !== undefined && message.actions.length > 0)
    || message.priority === 'interactive' || message.noticeId !== undefined
  const hasBubbleExtras = hasInteractiveMeta || message.imageName !== undefined || message.capsule !== undefined
  const hasVoiceCaptureAction = message.actions?.some(a => a.id === 'voice-reply-send' || a.id === 'voice-reply-cancel') === true

  if (message.text.trim().length > 0 && message.noticeId?.startsWith('voice-transcript-') === true) {
    chatOverlay.pushChatTurn('user', message.text); chatOverlay.setPending(true); state.voiceTranscriptPending = true
  } else if (message.text.trim().length > 0 && CHAT_NOTICE_PREFIXES.some(p => message.noticeId?.startsWith(p))) {
    if (message.noticeId?.startsWith('chat-reply-')) audioCtrl.suppressDoneVoiceOnChatReply()
    chatOverlay.pushChatTurn('pet', message.text); state.voiceTranscriptPending = false
  } else if ((message.text.trim().length > 0 && message.actionHint !== 'think')
    || (message.text === '' && (state.noticeThinkActive || state.voiceTranscriptPending))) {
    chatOverlay.setPending(false); state.voiceTranscriptPending = false
  }

  if (message.text === '') state.pttFailureNoticeActive = false
  else if (!hasVoiceCaptureAction && (state.dockPttActive || state.chipPttCapturing)) state.pttFailureNoticeActive = true

  const isInteractiveBubble = (message.actions !== undefined && message.actions.length > 0) || message.priority === 'interactive'
  const isEphemeralNotice = hasVoiceCaptureAction || message.actionHint === 'think' || message.actionHint === 'listen'
  if (isInteractiveBubble || message.text === '' || affect.snapshot().phase !== 'tail-slap') {
    const bubbleOptions = isEphemeralNotice ? { ephemeral: true } : undefined
    if (hasBubbleExtras) {
      const ttl = computeBubbleTtlMs(message.text, isInteractiveBubble, hasVoiceCaptureAction ? 55_000 : undefined)
      setStatus(message.text.slice(0, 4096), ttl, undefined, undefined, pickDefined({
        noticeId: message.noticeId, sessionId: message.sessionId, actions: message.actions,
        priority: message.priority, imageName: message.imageName, capsule: message.capsule,
      }), bubbleOptions)
    } else {
      setStatus(message.text.slice(0, 4096), computeBubbleTtlMs(message.text, false), undefined, undefined, undefined, bubbleOptions)
    }
  }

  if (message.actionHint === 'think' && message.text !== '') {
    state.noticeThinkActive = true
    if (state.noticeThinkTimer !== undefined) clearTimeout(state.noticeThinkTimer)
    state.noticeThinkTimer = setTimeout(() => {
      state.noticeThinkTimer = undefined
      if (!state.disposed) { state.noticeThinkActive = false; host.syncLivingRigState() }
    }, 12_000)
  }
  state.listeningRigActive = message.text !== '' && (
    hasVoiceCaptureAction || message.text.startsWith('正在听你说') || message.text.startsWith('正在听写') || message.actionHint === 'listen'
  )
  host.syncLivingRigState()
}

function handleVisibilityMessage(host: PetProtocolHost, visible: boolean): void {
  const {
    document: doc, container, state, hooks, choreography, tactileReactions, stageFx, bubbleView,
    workRailCtrl, menuCtrl, motionRunner, edgePeekCtrl, audioCtrl, heartPulse,
  } = host
  if (!visible) {
    audioCtrl.stopVoice(); audioCtrl.stopBubbleSpeechSfx(); host.failReminder()
    if (state.visibleReminder !== undefined) bubbleView.setStatus('')
  }
  container.hidden = !visible
  if (state.generation > 0) host.report({ type: 'visibility-state', generation: state.generation, visible: visible && !doc.hidden })
  if (!visible) {
    edgePeekCtrl.setSuppressed(true)
    state.taskGuard = { activeTaskId: undefined, priority: undefined }
    if (state.sleepEmoteTimer !== undefined) { clearInterval(state.sleepEmoteTimer); state.sleepEmoteTimer = undefined }
    motionRunner.clearTimers(); choreography.reset(); tactileReactions.reset(); host.clearAffectAndGazeTimers()
    workRailCtrl.clear(); stageFx.clearNow(); host.clearTailRush(state.current)
    state.pendingFollowUpAction = undefined; host.clearLocalWhisper(); host.closeScorePopup()
    heartPulse.clear(); hooks.releaseInput(); host.clearIdlePreview()
    state.incoming = undefined; host.destroy(state.candidate); state.candidate = undefined
    host.destroy(state.current); state.current = undefined
    menuCtrl.renderActions()
  } else {
    host.syncEdgePeekSuppression(); host.evaluateEdgePeekAtRest(); hooks.requestInputSync()
  }
  host.syncLivingRigState()
}

/** 创建桌宠文档协议处理器，统一分发来自 Host 的命令与控制消息。 */
export function createPetProtocolHandler(host: PetProtocolHost): PetProtocolHandler {
  const { document: doc, container, state, hooks, livingRig, stageFx, bubbleView, menuCtrl, edgePeekCtrl, layoutCtrl } = host
  const prepare = (appearance: PetDesktopAppearance, blobs?: readonly Blob[], previewOnly = false): Promise<void> => (
    prepareAppearance(host, appearance, blobs, previewOnly)
  )
  const execute = (command: PetDesktopCommand): void => {
    if (state.disposed || command.generation !== state.generation) return
    const handler = COMMAND_HANDLERS[command.kind] as CommandHandler
    handler(host, command)
  }

  type Msg = PetDesktopMessage | DesktopPetHudMessage | DesktopPetLocaleMessage
  type MessageHandler<T extends Msg['type'] = Msg['type']> = (message: Extract<Msg, { type: T }>) => void

  const MESSAGE_HANDLERS: { [K in Msg['type']]: MessageHandler<K> } = {
    init: (m) => { host.initialize(m.generation, m.layout, m.identity) },
    layout: (m) => { if (m.generation === state.generation) layoutCtrl.applyLayout(m.layout) },
    viewport: (m) => { if (m.generation === state.generation) layoutCtrl.syncViewport(m.viewport) },
    'skydive-passive': (m) => {
      if (m.generation !== state.generation) return
      state.skydivePassive = m.passive
      if (state.skydivePassive) hooks.cancelTransientOverlay(true)
      host.syncLivingRigState()
      if (state.controlsMounted) layoutCtrl.layoutStatus()
    },
    displays: (m) => {
      state.displays = m.displays
      if (edgePeekCtrl.isActive()) edgePeekCtrl.exit(false)
      if (state.current?.motion !== undefined) layoutCtrl.reclampMotionForDisplays(state.current)
      menuCtrl.layoutMenu(); host.evaluateEdgePeekAtRest(); hooks.requestInputSync()
    },
    'overlay-cancel': (m) => { hooks.cancelTransientOverlay(m.includePanel === true) },
    'drag-cancel': (m) => { if (m.generation === state.generation) hooks.cancelDrag() },
    'cursor-gaze': (m) => {
      if (m.generation !== state.generation || !state.current || state.current.disposed || state.current.sleep !== 'awake'
        || state.current.motion !== undefined || container.hidden || doc.hidden || container.dataset.panicHidden === 'true'
        || !Number.isFinite(m.nx) || !Number.isFinite(m.ny) || performance.now() - state.lastLocalMouseMoveAt < 150) return
      const rawNx = clamp(m.nx, -1, 1), rawNy = clamp(m.ny, -1, 1), mag = Math.hypot(rawNx, rawNy)
      const falloff = mag > 0.65 ? (0.65 + (mag - 0.65) * 0.55) / mag : 1
      applyPetGazeFocus(host, clamp(rawNx * falloff, -1, 1), clamp(rawNy * falloff, -1, 1))
      if (state.cursorStillnessTimer !== undefined) clearTimeout(state.cursorStillnessTimer)
      state.cursorStillnessTimer = setTimeout(() => {
        state.cursorStillnessTimer = undefined
        if (!state.disposed && state.generation === m.generation) { livingRig.setCursorTarget(0, 0); stageFx.setGazeHighlight(null) }
      }, 4000)
    },
    'appearance-preview': (m) => { void prepare(m.appearance, undefined, true) },
    appearance: (m) => { void prepare(m.appearance) },
    'appearance-begin': (m) => {
      if (m.appearance.generation === state.generation) {
        state.incoming = { appearance: m.appearance, assets: [], blobs: [], pendingLoads: [] }
      }
    },
    'appearance-asset': (m) => { handleAppearanceAssetMessage(host, m) },
    'appearance-finish': (m) => { handleAppearanceFinishMessage(host, m, prepare) },
    'appearance-abort': (m) => { if (matchesIncomingBatch(state.incoming, m)) state.incoming = undefined },
    activate: (m) => { decideAppearance(host, m) },
    discard: (m) => { decideAppearance(host, m) },
    command: (m) => { execute(m.command) },
    notice: (m) => { handleNoticeMessage(host, m) },
    visibility: (m) => { handleVisibilityMessage(host, m.visible) },
    'co-drive': (m) => {
      if (m.generation !== state.generation) return
      const interrupted = m.phase === 'paused' && (m.reason === 'wm_input' || m.reason === 'esc')
      state.coDrivePhase = m.active ? m.phase : (interrupted ? 'paused' : undefined)
      if (state.coDrivePhase !== undefined) container.dataset.coDrivePhase = state.coDrivePhase
      else delete container.dataset.coDrivePhase
      if (m.nx !== undefined && m.ny !== undefined && Number.isFinite(m.nx) && Number.isFinite(m.ny)
        && !container.hidden && !doc.hidden && container.dataset.panicHidden !== 'true') {
        applyPetGazeFocus(host, clamp(m.nx, -1, 1), clamp(m.ny, -1, 1))
      } else if (!m.active) {
        livingRig.setCursorTarget(0, 0); stageFx.setGazeHighlight(null)
      }
      host.syncLivingRigState()
    },
    'r2-confirm': (m) => {
      if (m.generation !== state.generation) return
      const payload = m.payload
      if (payload === null) {
        if (state.activeR2Token !== undefined) {
          state.activeR2Token = undefined
          if (state.coDrivePhase === 'escalate_prompt') { state.coDrivePhase = undefined; delete container.dataset.coDrivePhase }
          bubbleView.setStatus(''); host.syncLivingRigState()
        }
        return
      }
      state.activeR2Token = payload.token; state.coDrivePhase = 'escalate_prompt'
      container.dataset.coDrivePhase = 'escalate_prompt'; host.syncLivingRigState()
      const safeImage = typeof payload.previewDataUrl === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/u.test(payload.previewDataUrl)
        ? payload.previewDataUrl : undefined
      const detailLine = [payload.targetLabel, payload.detail].filter((p): p is string => typeof p === 'string' && p.trim().length > 0).join(' · ').slice(0, 220)
      bubbleView.setStatus(payload.actionSummary.slice(0, 256), 120_000, safeImage, detailLine || undefined, {
        noticeId: `r2-confirm:${payload.token}`, sessionId: payload.sessionId, priority: 'interactive',
        capsule: { tone: 'dark', label: '危险操作确认' },
        actions: [
          { id: 'r2-approve-once', label: payload.approveOnceLabel ?? '仅此一次允许', primary: true, sessionId: payload.sessionId, draft: payload.token },
          { id: 'r2-approve-session', label: payload.approveSessionLabel ?? '本会话内允许', sessionId: payload.sessionId, draft: payload.token },
          { id: 'r2-deny', label: payload.denyLabel ?? '拒绝', sessionId: payload.sessionId, draft: payload.token },
        ],
      })
    },
    locale: (m) => {
      const nextLang = m.locale === 'zh' ? 'zh-CN' : 'en'
      if (doc.documentElement.lang === nextLang) return
      doc.documentElement.lang = nextLang
      if (state.todoPanel !== undefined) { state.todoPanel.syncLocale(); layoutCtrl.layoutTodoPanel(state.todoPanel.el) }
      state.historyPanel?.refresh(); hooks.requestInputSync()
    },
  }

  return {
    execute,
    receive: (message) => {
      if (state.disposed) return
      const handler = Object.hasOwn(MESSAGE_HANDLERS, message.type)
        ? MESSAGE_HANDLERS[message.type] as MessageHandler
        : undefined
      if (handler === undefined) bubbleView.setStatus(PET_LABELS.unknownMessage, 6000)
      else handler(message)
    },
  }
}
