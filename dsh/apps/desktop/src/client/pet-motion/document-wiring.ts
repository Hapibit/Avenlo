/**
 * 桌宠文档视口同步移动桥、防复读调度池、驻留时长、生闷气朝向与运动宿主接线辅助。
 */
import type { PetActionMeta } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PetDesktopBounds, PetRendererApi } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetAffectReaction } from '../pet-affect.ts'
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
  readonly getLayoutCtrl: () => PetLayoutController
  readonly setStatus: (text: string, ttl?: number) => void
}): ViewportMoveBridge {
  let latestViewportMoveToken = 0
  const dispatcher = createCoalescedPetMoveDispatcher({
    canSend: gen => !deps.state.disposed && deps.state.generation === gen,
    sendMove: async (gen, rect, transient) => {
      const tokenAtSend = latestViewportMoveToken
      const moveArgs = transient === true ? [gen, rect, { transient: true }] : [gen, rect]
      const result: unknown = await Promise.resolve<unknown>(Reflect.apply(deps.api.move, deps.api, moveArgs))
      if (deps.state.disposed || deps.state.generation !== gen) return
      const returnedViewport = readReturnedViewport(result)
      if (returnedViewport !== undefined) deps.getLayoutCtrl().syncViewport(returnedViewport)
      else if (tokenAtSend > 0) deps.getLayoutCtrl().confirmViewportSync(tokenAtSend)
    },
    onError: (gen) => {
      deps.getLayoutCtrl().confirmViewportSync()
      if (!deps.state.disposed && deps.state.generation === gen) deps.setStatus(PET_LABELS.bridgeFailed, 6000)
    },
  })
  return {
    move(generation, bounds, transient, viewportToken) {
      if (viewportToken !== undefined) latestViewportMoveToken = viewportToken
      dispatcher.move(generation, bounds, transient)
    },
    reset() {
      latestViewportMoveToken = 0
      dispatcher.reset()
    },
  }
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
