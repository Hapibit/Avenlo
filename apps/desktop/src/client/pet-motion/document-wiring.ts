/**
 * 桌宠文档视口同步移动桥、防复读调度池、驻留时长、生闷气朝向与运动宿主接线辅助。
 */
import type { PetActionMeta } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PetDesktopBounds, PetDesktopEvent, PetRendererApi } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetAffectReaction } from '../pet-affect.ts'
import type { PetBubbleTimerController } from '../pet-bubble-controller.ts'
import { createPetDropFilesController, isGiftMediaFile, type PetDropFilesController } from '../pet-drop-files.ts'
import type { PetLayoutController } from '../pet-document-layout.ts'
import type { PetLivingRigHandle } from '../pet-living-rig.ts'
import type { PetMotionHost } from '../pet-motion-runner.ts'
import type { PetStageFxHandle } from '../pet-stage-fx.ts'
import {
  clamp,
  createCoalescedPetMoveDispatcher,
  findPreferredClip,
  IDLE_DWELL_MS,
  isCompanionSilent,
  PET_LABELS,
  pickDefined,
  type PetDocumentDom,
  type PetDocumentState,
  type Shape,
  type WorkState,
} from '../pet-document-types.ts'

export function readReturnedViewport(value: unknown): PetDesktopBounds | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const vp: unknown = Reflect.get(value, 'viewport')
  if (typeof vp !== 'object' || vp === null) return undefined
  const x: unknown = Reflect.get(vp, 'x')
  const y: unknown = Reflect.get(vp, 'y')
  const width: unknown = Reflect.get(vp, 'width')
  const height: unknown = Reflect.get(vp, 'height')
  return typeof x === 'number' && Number.isFinite(x)
    && typeof y === 'number' && Number.isFinite(y)
    && typeof width === 'number' && Number.isFinite(width) && width > 0
    && typeof height === 'number' && Number.isFinite(height) && height > 0
    ? { x, y, width, height }
    : undefined
}

export interface ViewportMoveBridge {
  move(generation: number, bounds: PetDesktopBounds, transient?: boolean, viewportToken?: number): void
  reset(): void
}

export function createViewportMoveBridge(deps: {
  readonly api: PetRendererApi
  readonly state: PetDocumentState
  readonly getLayoutCtrl: () => Pick<PetLayoutController, 'syncViewport' | 'confirmViewportSync'>
  readonly setStatus: (text: string, ttl?: number) => void
}): ViewportMoveBridge {
  let latestViewportMoveToken = 0
  const canSend = (gen: number): boolean => !deps.state.disposed && deps.state.generation === gen
  const dispatcher = createCoalescedPetMoveDispatcher({
    canSend,
    sendMove: async (gen, rect, transient) => {
      const tokenAtSend = latestViewportMoveToken
      let synced = false
      try {
        const moveArgs = transient === true ? [gen, rect, { transient: true }] : [gen, rect]
        const result: unknown = await Promise.resolve<unknown>(Reflect.apply(deps.api.move, deps.api, moveArgs))
        if (!canSend(gen)) return
        const returnedViewport = readReturnedViewport(result)
        if (returnedViewport !== undefined) {
          synced = true
          deps.getLayoutCtrl().syncViewport(returnedViewport)
        }
      } finally {
        if (!synced && tokenAtSend > 0) deps.getLayoutCtrl().confirmViewportSync(tokenAtSend)
      }
    },
    onError: (gen) => {
      deps.getLayoutCtrl().confirmViewportSync()
      if (canSend(gen)) deps.setStatus(PET_LABELS.bridgeFailed, 6000)
    },
  })
  return {
    move(generation, bounds, transient, viewportToken) {
      if (viewportToken !== undefined) latestViewportMoveToken = viewportToken
      if (!canSend(generation)) {
        if (viewportToken !== undefined) deps.getLayoutCtrl().confirmViewportSync(viewportToken)
        return
      }
      dispatcher.move(generation, bounds, transient)
    },
    reset() {
      latestViewportMoveToken = 0
      dispatcher.reset()
    },
  }
}

/** 本地动作失败黑名单冷却时间（ms），避免瞬态解码抖动永久封禁动作池。 */
export const FAILED_LOCAL_COOLDOWN_MS = 60_000

/** 远程/本地协议素材拉取超时（ms），避免单条挂起拉取阻塞形象准备队列。 */
export const ASSET_FETCH_TIMEOUT_MS = 15_000

export function pruneFailedLocals(shape: Shape, now = Date.now()): void {
  if (shape.failedLocals.size === 0) return
  const timestamps = shape.failedLocalsAt
  if (timestamps !== undefined) {
    for (const [name, failedAt] of timestamps) {
      if (now - failedAt >= FAILED_LOCAL_COOLDOWN_MS) {
        timestamps.delete(name)
        shape.failedLocals.delete(name)
      }
    }
  }
  if (shape.failedLocals.size === 0) return
  const actions = shape.appearance.catalog.actions
  const schedulable = actions.filter(a => a.pool === 'turn' || a.pool === 'move' || a.pool === 'category')
  const candidates = schedulable.length > 0 ? schedulable : actions.filter(a => a.role !== 'idle')
  if (candidates.length > 0 && candidates.every(a => shape.failedLocals.has(a.name))) {
    shape.failedLocals.clear()
    timestamps?.clear()
  }
}

export function fetchArrayBufferWithTimeout(
  fetchFn: typeof window.fetch,
  url: string,
  timeoutMs = ASSET_FETCH_TIMEOUT_MS,
): Promise<ArrayBuffer> {
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const controller = typeof AbortController === 'function' ? new AbortController() : undefined
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      controller?.abort()
      reject(new Error('pet asset fetch timeout'))
    }, timeoutMs)
    const done = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    const init: RequestInit = controller === undefined ? { cache: 'no-store' } : { cache: 'no-store', signal: controller.signal }
    fetchFn(url, init).then((response) => {
      if (!response.ok) { done(() => { reject(new Error(`pet asset status ${String(response.status)}`)) }); return }
      return response.arrayBuffer().then((buffer) => {
        if (buffer.byteLength === 0) { done(() => { reject(new Error('empty pet asset')) }); return }
        done(() => { resolve(buffer) })
      })
    }).catch((error: unknown) => {
      done(() => { reject(error instanceof Error ? error : new Error(String(error))) })
    })
  })
}

export function wakePausedFrontVideo(shapeElement: HTMLElement): void {
  const video = shapeElement.querySelector<HTMLVideoElement>('video.is-front')
    ?? shapeElement.querySelector<HTMLVideoElement>('video')
  if (video === null || !video.paused || typeof video.play !== 'function') return
  if (video.currentSrc === '' && !video.getAttribute('src')) return
  try {
    void Promise.resolve(video.play()).catch((error: unknown) => {
      console.debug('[avenlo-pet] visibilitychange video resume skipped:', error instanceof Error ? error.message : String(error))
    })
  } catch (error: unknown) {
    console.debug('[avenlo-pet] visibilitychange video resume threw:', error instanceof Error ? error.message : String(error))
  }
}

/** TTS/通话 speaking 结束事件丢失时的自动解除保护时长（ms）。 */
export const SPEAKING_WATCHDOG_MS = 45_000

export function createSpeakingWatchdog(deps: {
  readonly state: PetDocumentState
  readonly statusEl: HTMLElement
  readonly bubbleTimer: PetBubbleTimerController
  readonly setCallSpeaking: (shape: Shape | undefined, speaking: boolean) => void
  readonly resumeWork: (shape: Shape) => void
}): { arm(): void; clear(): void } {
  const clear = (): void => {
    if (deps.state.speakingWatchdogTimer !== undefined) {
      clearTimeout(deps.state.speakingWatchdogTimer)
      deps.state.speakingWatchdogTimer = undefined
    }
  }
  const arm = (): void => {
    clear()
    deps.state.speakingWatchdogTimer = setTimeout(() => {
      deps.state.speakingWatchdogTimer = undefined
      if (deps.state.disposed) return
      const active = deps.state.current
      deps.bubbleTimer.releaseSpeakingHold(deps.statusEl.classList.contains('is-on'))
      if (active !== undefined && !active.disposed) {
        const wasCallSpeaking = active.callSpeaking
        active.commandSpeaking = false
        active.noticeCallSpeaking = false
        deps.setCallSpeaking(active, false)
        if (!wasCallSpeaking && active.sleep === 'awake' && active.ambient === undefined && active.timer === undefined) {
          deps.resumeWork(active)
        }
      } else {
        delete deps.statusEl.dataset.bubblePaused
      }
    }, SPEAKING_WATCHDOG_MS)
  }
  return { arm, clear }
}

export function createPetDocumentDropController(deps: {
  readonly document: Document
  readonly view: Window & typeof globalThis
  readonly container: HTMLElement
  readonly dom: Pick<PetDocumentDom, 'dropOverlay' | 'dropBadge' | 'dropAskPill' | 'dropKbPill' | 'dropOrganizePill'>
  readonly state: PetDocumentState
  readonly boundGeneration: number
  readonly valid: () => boolean
  readonly getPathForFile: PetRendererApi['getPathForFile']
  readonly resolvePetName: () => string
  readonly isInteractiveLock: () => boolean
  readonly setStatus: (text: string, ttl?: number) => void
  readonly cancelHostCommands: (shape: Shape) => void
  readonly stopMoveOnly: (shape: Shape) => void
  readonly stopAmbient: (shape: Shape) => void
  readonly playLocal: (shape: Shape, action: PetActionMeta, loop: boolean) => boolean
  readonly resumeWork: (shape: Shape) => void
  readonly wakeAndEatFiles: (shape: Shape | undefined, playEat: boolean, withFeedingAffect: boolean) => void
  readonly pushUserChatTurn: (text: string, files: string[]) => void
  readonly setChatPending: (pending: boolean) => void
  readonly sendDropFiles: (
    payload: Extract<PetDesktopEvent, { type: 'drop-files' }>, clearPendingOnError: boolean, errorText: string,
  ) => void
  readonly syncInput: () => void
}): PetDropFilesController {
  const { state, setStatus } = deps
  return createPetDropFilesController({
    document: deps.document, view: deps.view, container: deps.container,
    dropOverlay: deps.dom.dropOverlay, dropBadge: deps.dom.dropBadge,
    dropAskPill: deps.dom.dropAskPill, dropKbPill: deps.dom.dropKbPill, dropOrganizePill: deps.dom.dropOrganizePill,
    valid: deps.valid, isDisposed: () => state.disposed,
    getGeneration: () => state.generation, getBoundGeneration: () => deps.boundGeneration,
    getPathForFile: deps.getPathForFile, getPetName: deps.resolvePetName,
    onDragEnterPreview: (isMedia) => {
      if (state.current?.sleep === 'awake') {
        const previewClip = findPreferredClip(state.current, [isMedia ? '拆礼物' : '期待开饭'])
        if (previewClip !== undefined) {
          deps.cancelHostCommands(state.current); deps.stopMoveOnly(state.current); deps.playLocal(state.current, previewClip, true)
        }
      }
      if (!deps.isInteractiveLock()) {
        setStatus(isMedia ? '哇！是图片或视频小礼物吗？松手喂给我看~' : '嗅嗅~ 是文件！松手即问、存知识库或整理到仓库~', 6000)
      }
    },
    onDragAbandoned: () => {
      if (state.current?.sleep === 'awake') { deps.stopAmbient(state.current); deps.resumeWork(state.current) }
    },
    onDropStarted: (files, mode) => {
      deps.wakeAndEatFiles(state.current, mode !== 'organize', true)
      state.voiceTranscriptPending = false
      if (mode === 'organize') { setStatus('正在帮你收纳整理文件…', 8000); return }
      const hasGift = files.some(isGiftMediaFile)
      deps.pushUserChatTurn(hasGift ? '拖入图片/视频' : '拖入文件', files.map((f, i) => f.name || `文件 ${String(i + 1)}`))
      deps.setChatPending(true)
      setStatus(hasGift ? '嗷呜~ 正在抽帧品尝你投喂的画面…' : '嗷呜~ 大口嚼嚼正在读取文件…', 8000)
    },
    onDropPayload: (payload) => {
      deps.sendDropFiles(pickDefined({
        type: 'drop-files' as const, generation: payload.generation, paths: payload.paths,
        inlineImages: payload.inlineImages, inlineText: payload.inlineText, mode: payload.mode,
      }), true, '拖入文件发送失败，请检查文件是否可读后重试~')
    },
    onEmptyDrop: () => { deps.setChatPending(false); setStatus('没有读到可用的文件内容哦~', 5000) },
    syncInput: deps.syncInput,
  })
}

export function resumePetAfterDocumentVisible(
  shape: Shape | undefined,
  boundGeneration: number,
  resumeWork: (shape: Shape) => void,
): void {
  if (shape === undefined || shape.disposed || shape.appearance.generation !== boundGeneration) return
  wakePausedFrontVideo(shape.element)
  if (shape.sleep === 'awake' && shape.motion === undefined && shape.commands.size === 0) resumeWork(shape)
}

export function computeAdaptiveDwellMs(shape: Shape, fallbackSleepiness: number, random: () => number): number {
  if (shape.companionState === undefined && shape.appearance.appearanceId !== 'dsh-pet-original'
    && shape.appearance.catalog.actions.length < 16) return IDLE_DWELL_MS
  const energy = clamp(shape.companionState?.mood?.energy ?? 0.58, 0, 1)
  const sleepy = clamp(shape.companionState?.vitals?.sleepiness ?? fallbackSleepiness, 0, 1)
  return Math.round(clamp(3950 - energy * 1150 + sleepy * 950 + (random() - 0.5) * 760, 2500, 5200))
}

export function buildAntiRepeatSchedulerPool(
  actions: readonly PetActionMeta[],
  failedLocals: ReadonlySet<string>,
  recentNames: readonly string[],
): PetActionMeta[] {
  const available = actions.filter(action => !failedLocals.has(action.name))
  const recentSet = new Set(recentNames)
  const hasFresh = (pool: string): boolean => available.some(item => item.pool === pool && !recentSet.has(item.name))
  const hasFreshTurn = hasFresh('turn')
  const hasFreshMove = hasFresh('move')
  const freshCategories = new Set(
    available.filter(i => i.pool === 'category' && i.category !== undefined && !recentSet.has(i.name)).map(i => i.category),
  )
  return available.filter(a => a.pool === 'idle'
    || (a.pool === 'turn' ? !hasFreshTurn || !recentSet.has(a.name)
      : a.pool === 'move' ? !hasFreshMove || !recentSet.has(a.name)
        : a.pool === 'category' ? !freshCategories.has(a.category) || !recentSet.has(a.name) : true))
}

export function resolveSulkingFacing(
  currentFacing: 'left' | 'right',
  primarySide: 'left' | 'right' | undefined,
  isSulking: boolean,
  preSulkingFacing: 'left' | 'right' | undefined,
): { desired: 'left' | 'right' | undefined; nextPreSulkingFacing: 'left' | 'right' | undefined } {
  if (primarySide === 'left' || primarySide === 'right') {
    return {
      desired: isSulking ? (primarySide === 'left' ? 'right' : 'left') : primarySide,
      nextPreSulkingFacing: undefined,
    }
  }
  if (isSulking) {
    if (preSulkingFacing === undefined) {
      return { desired: currentFacing === 'left' ? 'right' : 'left', nextPreSulkingFacing: currentFacing }
    }
    return { desired: undefined, nextPreSulkingFacing: preSulkingFacing }
  }
  if (preSulkingFacing !== undefined) {
    return { desired: preSulkingFacing, nextPreSulkingFacing: undefined }
  }
  return { desired: undefined, nextPreSulkingFacing: undefined }
}

export function syncPetLivingRigState(deps: {
  readonly document: Document
  readonly container: HTMLElement
  readonly dom: Pick<PetDocumentDom, 'composer'>
  readonly state: PetDocumentState
  readonly phase: string
  readonly livingRig: PetLivingRigHandle
  readonly stageFx: PetStageFxHandle
  readonly getAnchorMetrics: () => { centerX: number; centerY: number; width: number; height: number }
  readonly syncStatusPill: () => void
  readonly syncEdgePeekSuppression: () => void
}): void {
  const { document: doc, container, dom, state, phase, livingRig, stageFx } = deps
  const shape = state.current
  if (phase !== 'sulking') state.sulkingReportedForEpisode = false
  const isSleeping = shape === undefined || shape.disposed || shape.sleep !== 'awake'
  const isSulking = phase === 'sulking'
  const isDragging = shape?.motion !== undefined
  const isHidden = Boolean(container.hidden) || doc.hidden
  const isPanicHidden = container.dataset.panicHidden === 'true'
  livingRig.setState({ sleeping: isSleeping, sulking: isSulking, dragging: isDragging, hidden: isHidden, panicHidden: isPanicHidden })
  const effectiveWorkState: WorkState = shape?.work.state !== undefined && shape.work.state !== 'idle'
    ? shape.work.state : (state.noticeThinkActive ? 'thinking' : 'idle')
  livingRig.setBehaviorContext?.(pickDefined({
    workState: effectiveWorkState,
    coDrivePhase: state.coDrivePhase,
    listening: state.listeningRigActive || !dom.composer.hidden,
    speaking: shape?.callSpeaking === true || state.lastSpeechLevel > 0.02,
    resting: state.companionState?.resting,
    sleeping: isSleeping, sulking: isSulking, chatAffect: state.lastChatAffectMood,
    mood: state.companionState?.mood, anger: state.companionState?.anger, reaction: state.lastExplainReaction,
  }))
  if (isSleeping || isHidden || isPanicHidden) {
    state.lastSpeechLevel = 0
    state.listeningRigActive = false
    livingRig.setSpeechLevel(0, false)
    livingRig.setListening(false)
    stageFx.setVoicePulse(0, false)
  } else {
    livingRig.setListening(state.listeningRigActive || !dom.composer.hidden)
  }
  const wantSleepEmotes = !state.disposed && shape !== undefined && !shape.disposed
    && (shape.sleep === 'sleeping' || shape.softSleeping) && !isHidden && !isPanicHidden && !isCompanionSilent(state.companionState)
  if (wantSleepEmotes && state.sleepEmoteTimer === undefined) {
    state.sleepEmoteTimer = setInterval(() => {
      if (state.disposed || state.current === undefined || (state.current.sleep !== 'sleeping' && !state.current.softSleeping)) return
      const metrics = deps.getAnchorMetrics()
      stageFx.pulseMoodEmote('zzz', metrics.centerX + metrics.width * 0.16, Math.max(18, metrics.centerY - metrics.height * 0.34))
    }, 5500)
  } else if (!wantSleepEmotes && state.sleepEmoteTimer !== undefined) {
    clearInterval(state.sleepEmoteTimer)
    state.sleepEmoteTimer = undefined
  }
  deps.syncStatusPill()
  deps.syncEdgePeekSuppression()
}

export function createPetDocumentMotionHost(deps: {
  readonly view: Window
  readonly container: HTMLElement
  readonly body: HTMLElement
  readonly state: PetDocumentState
  readonly layoutCtrl: PetLayoutController
  readonly moveBridge: ViewportMoveBridge
  readonly syncLivingRigState: () => void
  readonly stopAmbient: (shape: Shape) => void
  readonly cancelHostCommands: (shape: Shape) => void
  readonly playLocal: (shape: Shape, action: PetActionMeta, loop: boolean) => boolean
  readonly resumeWork: (shape: Shape) => void
  readonly isInteractiveBubbleLock: () => boolean
  readonly setStatus: (text: string, ttl?: number) => void
  readonly onWallImpact: (speed: number) => PetAffectReaction
  readonly applyAffectReaction: (shape: Shape, reaction: PetAffectReaction, options?: { readonly skipClip?: boolean }) => void
  readonly onWallImpactEmote: () => void
  readonly onBounceSound: () => void
  readonly setSlingshotLine: NonNullable<PetMotionHost<Shape>['setSlingshotLine']>
  readonly requestInputSync: () => void
}): PetMotionHost<Shape> {
  const { state, layoutCtrl, moveBridge } = deps
  return {
    view: deps.view,
    container: deps.container,
    body: deps.body,
    getCurrent: () => state.current,
    getDisplays: () => state.displays,
    getNormalScreen: () => layoutCtrl.geometry.normalScreen,
    getCurrentScreen: () => ({ x: state.edgePeekWindowX ?? layoutCtrl.getAnchorScreen().x, y: layoutCtrl.getAnchorScreen().y }),
    getNormalWindow: () => layoutCtrl.geometry.normalWindow,
    getViewport: () => layoutCtrl.geometry.viewport,
    setNormalScreen: (x, y) => { layoutCtrl.geometry.normalScreen.x = x; layoutCtrl.geometry.normalScreen.y = y },
    workAreas: () => layoutCtrl.workAreas(),
    syncLivingRigState: deps.syncLivingRigState,
    stopAmbient: deps.stopAmbient,
    cancelHostCommands: deps.cancelHostCommands,
    playLocal: deps.playLocal,
    resumeWork: deps.resumeWork,
    isInteractiveBubbleLock: deps.isInteractiveBubbleLock,
    setStatus: deps.setStatus,
    onWallImpact: deps.onWallImpact,
    applyAffectReaction: deps.applyAffectReaction,
    playReactionClip: (shape, reaction) => {
      if (shape.sleep !== 'awake' || shape.motion !== undefined || shape.commands.size > 0 || shape.callSpeaking) return false
      const clip = findPreferredClip(shape, reaction.preferredActions)
      if (clip !== undefined && deps.playLocal(shape, clip, false)) {
        state.pendingFollowUpAction = reaction.followUpAction
        return true
      }
      return false
    },
    onWallImpactEmote: deps.onWallImpactEmote,
    onBounceSound: deps.onBounceSound,
    setSlingshotLine: deps.setSlingshotLine,
    positionAnchor: (x, y) => { layoutCtrl.positionAnchor(x, y) },
    prepareViewportMove: (x, y, size) => layoutCtrl.prepareViewportMove(x, y, size),
    onMotionSettled: () => { layoutCtrl.flushPendingLayout() },
    moveNative: (targetGen, boundsRect, transient, viewportToken) => {
      moveBridge.move(targetGen, boundsRect, transient, viewportToken)
    },
    syncInput: deps.requestInputSync,
    onDragActivated: () => { layoutCtrl.edgePeek.onDragStarted() },
  }
}
