import { createPetTodoPanel, type PetTodoPanel } from './pet-todo.ts'
// Desktop's Vite source pass runs before Client artifacts; the emitted pet.js inlines this declared source entry.
import { createPetPlayer, type PetPlayer, type PetPlayerReceipt } from '@deepseek-ai/dsh-client-ui-avenlo-pet/src/client/player.ts'
import type {
  PetActionMeta, PetCompanionState,
} from '@deepseek-ai/dsh-avenlo-pet/types'
import type {
  PetChatAffectMood,
  PetDesktopAppearance,
  PetDesktopCommand,
  PetDesktopDisplay,
  PetDesktopEvent,
  PetDesktopLayout,
  PetDesktopMessage,
  PetFeedingTreat,
  PetGestureKind,
  PetRendererApi,
  PetRendererIdentity,
  PetTodoItem,
  PetTodoRequest,
  PetWorkSessionItem,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { createPetWorkRailController } from './pet-work-rail.ts'
import {
  chooseChatAffectAction,
  chooseClick,
  chooseEvent,
  chooseExplainReactionAction,
  chooseNext,
  chooseSleep,
  modulateSchedulerConfig,
  selectFeedingActionsForTreat,
  selectPreferredFeedingActions,
} from '@deepseek-ai/dsh-client-ui-avenlo-pet/src/client/schedule.ts'
import { createPetAffect, type PetAffectPhase, type PetAffectReaction } from './pet-affect.ts'
import { createPetActionChoreographer } from './pet-action-choreography.ts'
import { computeBubbleTtlMs, createPetBubbleTimerController } from './pet-bubble-controller.ts'
import { createPetChatOverlayController } from './pet-chat-overlay.ts'
import { createPetLivingRig } from './pet-living-rig.ts'
import { createPetSpeechSfxPlayer } from './pet-speech-sfx.ts'
import { mountPetStageFx } from './pet-stage-fx.ts'
import { createPetTactileReactionHelper } from './pet-tactile-reactions.ts'
import { createPetVoicePackPlayer, type PetVoiceClipKind } from './pet-voice-pack.ts'
import {
  SCORE_MIN_SPEED,
  clickScore,
  indexAtPoint,
  mountScorePopup,
  nearestIndex,
  screenOfBox,
  spawnScoreBurst,
  throwBoundsIn,
  type Rect,
  type ScorePopupMount,
} from './pet-motion/index.ts'
import { PET_MEMES } from './memes.ts'
import { createPetBubbleViewController, type PetBubbleInteractiveMeta } from './pet-bubble-view.ts'
import { createPetContextMenuController } from './pet-context-menu.ts'
import {
  createPetDropFilesController,
  extractPetFilesPayload,
  isGiftMediaFile,
  type PetDropMode,
} from './pet-drop-files.ts'
import { createPetEdgePeekController, rotatedRegionBounds } from './pet-edge-peek.ts'
import {
  createPetMotionRunner,
  type Behavior,
  type Motion,
} from './pet-motion-runner.ts'

function requireItem<T>(item: T | undefined): T {
  if (item === undefined) throw new Error('pet: missing internal layout item')
  return item
}

/** 文档内的媒体超时与可替换播放器；不改变 Host 或原生桥接口。 */
export interface PetDocumentOptions { loadTimeoutMs: number; createPlayer?: typeof createPetPlayer }

type WorkState = 'idle' | 'thinking' | 'working' | 'result' | 'waiting' | 'success' | 'error'
const IDLE_DWELL_MS = 8500

interface Shape {
  appearance: PetDesktopAppearance
  element: HTMLDivElement
  squashLayer: HTMLDivElement
  player: PetPlayer
  commands: Map<string, Extract<PetDesktopCommand, { kind: 'play' }>>
  prepared: boolean
  disposed: boolean
  facing: 'left' | 'right'
  sleep: 'awake' | 'starting' | 'sleeping' | 'waking'
  lastAction: string | undefined
  ambient: string | undefined
  ambientIdle: 'loading' | 'playing' | undefined
  flipFacingOnEnd: boolean
  timer: ReturnType<typeof setTimeout> | undefined
  motion: Motion | undefined
  motionFrame: number | undefined
  lastPressAt: number
  justDraggedUntil: number
  squashAnimation: Animation | undefined
  callSpeaking: boolean
  callAmbient: string | undefined
  failedLocals: Set<string>
  sleepTransition: boolean
  sleepInteractionStartedAt?: number
  softSleeping?: boolean
  companionState?: PetCompanionState
  behavior: Behavior
  work: { state: WorkState; task: string | null; local: string | undefined; sessions?: readonly PetWorkSessionItem[] | undefined }
}

const labels = {
  waiting: '等待所属会话连接桌宠。', preparing: '正在准备形象。',
  prepareFailed: '形象素材准备失败，已保留原形象。', bridgeFailed: '桌宠连接暂不可用。',
  unknownMessage: '无法识别桌宠消息。', noCurrent: '当前形象尚未就绪。',
  sleeping: '已入睡。',
} as const

function reasonCode(value: string | undefined): string {
  return value && /^[a-z][a-z0-9-]{0,63}$/u.test(value) ? value : 'playback-failed'
}

const REASON_MESSAGES: Readonly<Record<string, string>> = {
  'playback-failed': '动画播放失败',
  busy: '正在执行其他动作',
  sleeping: '正在休息中',
  'stale-appearance': '形象刚刚切换',
  'invalid-action': '暂不支持这个动作',
  'not-ready': '桌宠还在准备中',
}

function describePlayRejectReason(code: string): string {
  return REASON_MESSAGES[code] ?? '动作暂时无法播放'
}

function icon(path: string): SVGSVGElement {
  const namespace = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(namespace, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const element = document.createElementNS(namespace, 'path')
  element.setAttribute('d', path)
  element.setAttribute('fill', 'none')
  element.setAttribute('stroke', 'currentColor')
  element.setAttribute('stroke-width', '1.9')
  element.setAttribute('stroke-linecap', 'round')
  element.setAttribute('stroke-linejoin', 'round')
  svg.append(element)
  return svg
}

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
  if (!view || !Number.isFinite(options.loadTimeoutMs) || options.loadTimeoutMs <= 0) throw new Error('invalid pet document environment')
  const factory = options.createPlayer ?? createPetPlayer
  let disposed = false
  const isDisposed = (): boolean => disposed
  const hasControlCharacter = (value: string): boolean => {
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index)
      if (code === 0x09 || code === 0x0a || code === 0x0d) continue
      if (code <= 0x1f || code === 0x7f) return true
    }
    return false
  }
  let generation = 0
  let rendererIdentity: PetRendererIdentity | undefined
  let current: Shape | undefined
  let candidate: Shape | undefined
  let idlePreview: Shape | undefined
  let incoming: {
    appearance: Omit<PetDesktopAppearance, 'assets'>
    assets: PetDesktopAppearance['assets'][number][]
    blobs: Blob[]
    pendingLoads: Promise<void>[]
    finishing?: boolean
  } | undefined
  /** 主进程下发的逐屏工作区/完整面板；飞行碰撞与走位可达性都以它为准。 */
  let displays: readonly PetDesktopDisplay[] = []
  /** 行为设置先于形象到达时也要保留，激活后直接成为新 Shape 的初始值。 */
  let behavior: Behavior = {
    frequency: { idle: 30, turn: 10, move: 14, action: 46 },
    physics: { gravity: 1400, elasticity: 0.78, friction: 2.5, force: 1, topBounce: true, petCollision: true,
      collisionShake: true, tiltGravity: true, shakeThrow: true },
    switches: { clickSound: true, notifications: true, lockScreen: false, tray: true },
    fixed: false,
  }
  let companionState: PetCompanionState | undefined
  const affect = createPetAffect({ getPetName: () => companionState?.petName?.trim() || '大肥鱼' })
  let pendingFollowUpAction: string | undefined
  let tailRushTimer: ReturnType<typeof setTimeout> | undefined
  let preSulkingFacing: 'left' | 'right' | undefined
  let lastSpeechLevel = 0
  const CHAT_AFFECT_GRACE_MS = 1400
  let lastChatAffectMood: PetChatAffectMood | undefined
  let lastChatAffectTimer: ReturnType<typeof setTimeout> | undefined
  let chatAffectGraceUntil = 0
  let chatAffectGraceTimer: ReturnType<typeof setTimeout> | undefined
  let lastExplainReaction: 'aha' | 'confused' | 'explored' | undefined
  let lastExplainReactionTimer: ReturnType<typeof setTimeout> | undefined
  let noticeThinkActive = false
  let noticeThinkTimer: ReturnType<typeof setTimeout> | undefined
  let voiceTranscriptPending = false
  let cursorStillnessTimer: ReturnType<typeof setTimeout> | undefined
  let lastLocalMouseMoveAt = Number.NEGATIVE_INFINITY
  let sulkingReportedForEpisode = false
  const clearChatAffectGrace = (): void => {
    chatAffectGraceUntil = 0
    if (chatAffectGraceTimer !== undefined) {
      clearTimeout(chatAffectGraceTimer)
      chatAffectGraceTimer = undefined
    }
  }
  const clearNegativeChatAffect = (): void => {
    if (lastChatAffectMood === 'angry' || lastChatAffectMood === 'tsundere') {
      lastChatAffectMood = undefined
      if (lastChatAffectTimer !== undefined) {
        clearTimeout(lastChatAffectTimer)
        lastChatAffectTimer = undefined
      }
    }
  }
  const clearAffectAndGazeTimers = (): void => {
    clearChatAffectGrace()
    if (lastChatAffectTimer !== undefined) { clearTimeout(lastChatAffectTimer); lastChatAffectTimer = undefined }
    if (lastExplainReactionTimer !== undefined) { clearTimeout(lastExplainReactionTimer); lastExplainReactionTimer = undefined }
    if (noticeThinkTimer !== undefined) { clearTimeout(noticeThinkTimer); noticeThinkTimer = undefined }
    if (cursorStillnessTimer !== undefined) { clearTimeout(cursorStillnessTimer); cursorStillnessTimer = undefined }
    lastChatAffectMood = undefined
    lastExplainReaction = undefined
    listeningRigActive = false
    noticeThinkActive = false
    livingRig.setCursorTarget(0, 0)
    stageFx.setGazeHighlight(null)
  }
  const clearTailRush = (shape?: Shape): void => {
    if (tailRushTimer !== undefined) {
      clearTimeout(tailRushTimer)
      tailRushTimer = undefined
    }
    if (shape !== undefined) delete shape.element.dataset.tailRush
    if (current !== undefined) delete current.element.dataset.tailRush
  }
  let bindings: (() => void)[] = []
  let releaseInput = (_preserveDockDelay?: boolean): void => {}
  let openComposerFromBubble = (_draft?: string): void => {}
  let closeComposerFromOverlay = (): void => {}
  const documentActive = (): boolean => !disposed
  const rigLayer = document.createElement('div')
  rigLayer.className = 'pet-rig'
  rigLayer.dataset.petRig = ''
  const livingRig = createPetLivingRig(rigLayer)
  const stage = document.createElement('div')
  stage.className = 'pet-stage'
  rigLayer.append(stage)
  const body = document.createElement('div')
  body.className = 'pet-body'
  body.dataset.petBody = ''
  body.setAttribute('aria-label', '拖动桌宠')
  const status = document.createElement('div')
  status.className = 'pet-bubble'
  status.setAttribute('role', 'status')
  let controlsMounted = false
  let layoutStatus = (): void => {}
  let requestInputSync = (): void => {}
  let statusCaption: string | undefined
  let sleepEmoteTimer: ReturnType<typeof setInterval> | undefined
  let listeningRigActive = false
  let chipPttCapturing = false
  let dockPttActive = false
  let pttFailureNoticeActive = false
  const setChipPttCapturing = (next: boolean): void => {
    if (chipPttCapturing === next) return
    chipPttCapturing = next
    requestInputSync()
  }
  const choreography = createPetActionChoreographer(Math.random)
  const tactileReactions = createPetTactileReactionHelper()
  let gestureSeq = 0
  const lastGestureReportedAt = new Map<PetGestureKind, number>()
  const awakeClickTimes: number[] = []
  let whisperTimer: ReturnType<typeof setTimeout> | undefined
  let pendingWhisper: { requestId: string; generation: number; imageName?: string } | undefined
  let sleepInteractionId = 0
  const seenAutomaticWhispers = new Map<string, number>()
  let whisperStatus = false
  let pendingReminder: { id: string; generation: number } | undefined
  let visibleReminder: string | undefined
  /** 最近一次文字发送；失败后重试沿用同一 requestId，Host 端按身份去重。 */
  let pendingInput: { text: string; requestId: string } | undefined
  const chatInputs = new Map<string, {
    text: string
    failed: boolean
    unconfirmed: boolean
    attemptId: string
    attempts: Set<string>
    timer: ReturnType<typeof setTimeout> | undefined
  }>()
  const clearChatInputs = (): void => {
    for (const item of chatInputs.values()) if (item.timer !== undefined) clearTimeout(item.timer)
    chatInputs.clear()
  }
  /** 只有用户从桌宠发起后才接受通话阶段，迟到的旧通话事件不会把面板重新点亮。 */
  let callRequested = false
  /** 本次按下已经按“接住飞行中的宠物”计分；随后的 click 不再播音效或点击动作。 */
  let scorePressFired = false
  let scorePopup: ScorePopupMount | undefined
  const closeScorePopup = (): void => { scorePopup?.close(); scorePopup = undefined }
  const heartPulseTimers = new Set<ReturnType<typeof setTimeout>>()
  const clearHeartPulses = (): void => {
    for (const timer of heartPulseTimers) clearTimeout(timer)
    heartPulseTimers.clear()
    for (const pulse of container.querySelectorAll('[data-pet-heart-pulse]')) pulse.remove()
  }
  const createPulseSvg = (pathData: string): SVGSVGElement => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('aria-hidden', 'true')
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    path.setAttribute('fill', 'currentColor')
    path.setAttribute('d', pathData)
    svg.append(path)
    return svg
  }
  const spawnPettingPulse = (clientX: number, clientY: number): void => {
    if (disposed) return
    const bodyRect = body.getBoundingClientRect()
    const originX = clientX > 0 ? clientX : (bodyRect.width > 0 ? bodyRect.left + bodyRect.width / 2 : normalWindow.width / 2)
    const originY = clientY > 0 ? clientY : (bodyRect.height > 0 ? bodyRect.top + bodyRect.height * 0.28 : normalWindow.height * 0.3)
    const burst = document.createElement('div')
    burst.className = 'pet-heart-burst'
    burst.dataset.petHeartPulse = ''
    burst.setAttribute('aria-hidden', 'true')
    burst.style.left = `${String(Math.round(originX))}px`
    burst.style.top = `${String(Math.round(originY))}px`
    const heartPath = 'M12 20.6l-1.4-1.27C5.6 14.8 2.4 11.9 2.4 8.35 2.4 5.45 4.68 3.2 7.55 3.2c1.63 0 3.2.76 4.45 1.98 1.25-1.22 2.82-1.98 4.45-1.98 2.87 0 5.15 2.25 5.15 5.15 0 3.55-3.2 6.45-8.2 10.98z'
    const sparklePath = 'M12 2.5l2.1 5.4 5.4 2.1-5.4 2.1-2.1 5.4-2.1-5.4-5.4-2.1 5.4-2.1z'
    for (const d of [heartPath, heartPath, sparklePath]) {
      const node = document.createElement('span')
      node.className = 'pet-heart-item'
      node.append(createPulseSvg(d))
      burst.append(node)
    }
    container.append(burst)
    const timer = setTimeout(() => {
      heartPulseTimers.delete(timer)
      burst.remove()
    }, 950)
    heartPulseTimers.add(timer)
  }
  let syncLivingRigState = (): void => {}
  let syncStatusPill = (): void => {}
  let syncSpeakingBadge = (_shape?: Shape): void => {}
  let syncEdgePeekSuppression = (): void => {}
  let statusHovered = false
  let syncBubbleHover = (): void => {
    bubbleTimer.setHovered(statusHovered, status.classList.contains('is-on'))
  }
  let playBubbleSpeechSfx = (_text: string): void => {}
  let stopBubbleSpeechSfx = (_fadeMs?: number): void => {}
  const clearExpiredStatus = (): void => {
    if (disposed) return
    stopBubbleSpeechSfx()
    bubbleView.cancelPendingHold()
    bubbleView.clearHistory()
    status.replaceChildren()
    status.classList.remove('is-on', 'has-img', 'is-work', 'has-actions', 'is-speaking')
    status.style.removeProperty('--pet-bubble-ttl')
    delete status.dataset.bubblePaused
    statusHovered = false
    listeningRigActive = false
    noticeThinkActive = false
    if (noticeThinkTimer !== undefined) {
      clearTimeout(noticeThinkTimer)
      noticeThinkTimer = undefined
    }
    bubbleTimer.onCleared()
    pttFailureNoticeActive = false
    whisperStatus = false
    visibleReminder = undefined
    syncLivingRigState()
    syncStatusPill()
    syncSpeakingBadge()
    requestInputSync()
  }
  const syncBubbleProgressTtl = (ttlMs: number): void => {
    if (disposed || !status.classList.contains('is-on')) return
    status.style.setProperty('--pet-bubble-ttl', `${String(Math.max(1000, Math.round(ttlMs)))}ms`)
    const existing = status.querySelector('.pet-bubble-progress')
    if (existing !== null) {
      const fresh = document.createElement('span')
      fresh.className = 'pet-bubble-progress'
      fresh.setAttribute('aria-hidden', 'true')
      existing.replaceWith(fresh)
    }
  }
  const bubbleTimer = createPetBubbleTimerController(clearExpiredStatus, syncBubbleProgressTtl)
  const bubbleView = createPetBubbleViewController({
    document,
    view,
    status,
    bubbleTimer,
    tactileReactions,
    isDisposed: () => disposed,
    getGeneration: () => generation,
    isControlsMounted: () => controlsMounted,
    isCallSpeaking: () => current?.callSpeaking === true,
    isCallRequested: () => callRequested,
    isPttFailureNoticeActive: () => pttFailureNoticeActive,
    setPttFailureNoticeActive: (next) => { pttFailureNoticeActive = next },
    setChipPttCapturing,
    onResetBubbleMeta: () => {
      statusCaption = undefined
      whisperStatus = false
      visibleReminder = undefined
      listeningRigActive = false
      noticeThinkActive = false
      if (noticeThinkTimer !== undefined) {
        clearTimeout(noticeThinkTimer)
        noticeThinkTimer = undefined
      }
    },
    layoutStatus: () => { layoutStatus() },
    requestInputSync: () => { requestInputSync() },
    onBubbleVisibilityChange: () => {
      if (!status.classList.contains('is-on')) {
        statusHovered = false
        syncBubbleHover()
      }
      syncEdgePeekSuppression()
      syncLivingRigState()
      syncStatusPill()
      syncSpeakingBadge()
    },
    onBubbleHoverSync: (interactiveOrScrollable) => {
      if (!interactiveOrScrollable) statusHovered = false
      syncBubbleHover()
    },
    onBubblePresented: ({ text, isRecallSwap, hasImage, hasDetail }) => {
      if (isRecallSwap || hasImage || hasDetail) {
        stopBubbleSpeechSfx()
        return
      }
      playBubbleSpeechSfx(text)
    },
    onBubbleCleared: () => {
      stopBubbleSpeechSfx()
    },
    onUserGesture: () => {
      unlockAudioOnGesture()
    },
    openComposerFromBubble: (draft) => { openComposerFromBubble(draft) },
    report: (event) => { report(event) },
  })
  const { setStatus } = bubbleView
  const setWhisperStatus = (text: string, ttl: number, image?: string, interactiveMeta?: PetBubbleInteractiveMeta): void => {
    setStatus(text, ttl, image, undefined, interactiveMeta)
    whisperStatus = true
  }
  const clearLocalWhisper = (): void => {
    pendingWhisper = undefined
    if (whisperTimer !== undefined) clearTimeout(whisperTimer)
    whisperTimer = undefined
    if (whisperStatus) setStatus('')
  }
  container.dataset.petSleepPhase = 'awake'
  setStatus(labels.waiting)
  const dock = document.createElement('div')
  dock.className = 'pet-dock'
  dock.dataset.petDock = ''
  const chat = document.createElement('button')
  chat.type = 'button'
  chat.className = 'pet-icon'
  chat.dataset.petChat = ''
  chat.setAttribute('aria-label', '聊天')
  chat.append(icon('M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v13a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 18.5z M8 16l1-4 6.5-6.5a1.4 1.4 0 0 1 2 2L11 14z'))
  const call = document.createElement('button')
  call.type = 'button'
  call.className = 'pet-icon'
  call.dataset.petCall = ''
  call.setAttribute('aria-label', '语音通话')
  call.title = '点击开始/结束语音通话，长按按住说话（全局语音快捷键可在设置中配置）'
  call.append(icon('M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4'))
  const dockTalk = document.createElement('button')
  dockTalk.type = 'button'
  dockTalk.className = 'pet-dock-chip'
  dockTalk.dataset.petDockTalk = ''
  dockTalk.hidden = true
  dockTalk.setAttribute('aria-label', '聊一句')
  dockTalk.textContent = '聊一句'
  const dockFeed = document.createElement('button')
  dockFeed.type = 'button'
  dockFeed.className = 'pet-dock-chip'
  dockFeed.dataset.petDockFeed = ''
  dockFeed.hidden = true
  dockFeed.setAttribute('aria-label', '喂食')
  dockFeed.textContent = '喂食'
  const dockSleep = document.createElement('button')
  dockSleep.type = 'button'
  dockSleep.className = 'pet-dock-chip'
  dockSleep.dataset.petDockSleep = ''
  dockSleep.hidden = true
  dockSleep.setAttribute('aria-label', '睡觉')
  dockSleep.textContent = '睡觉'
  const dockAction = document.createElement('button')
  dockAction.type = 'button'
  dockAction.className = 'pet-dock-chip'
  dockAction.dataset.petDockAction = ''
  dockAction.hidden = true
  dockAction.setAttribute('aria-label', '换动作')
  dockAction.textContent = '换动作'
  dock.append(chat, call, dockTalk, dockFeed, dockSleep, dockAction)
  const feedTray = document.createElement('div')
  feedTray.className = 'pet-feed-tray'
  feedTray.dataset.petFeedTray = ''
  feedTray.hidden = true
  feedTray.setAttribute('role', 'group')
  feedTray.setAttribute('aria-label', '投喂小食盘')
  const makeTreatBtn = (treat: PetFeedingTreat, label: string): HTMLButtonElement => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'pet-feed-item'
    btn.dataset.petFeedTreat = treat
    btn.textContent = label
    btn.setAttribute('aria-label', `投喂${label}`)
    return btn
  }
  const feedMealBtn = makeTreatBtn('meal', '碗饭')
  const feedDrinkBtn = makeTreatBtn('drink', '冰西瓜')
  const feedTokenBtn = makeTreatBtn('token', 'Token')
  feedTray.append(feedMealBtn, feedDrinkBtn, feedTokenBtn)
  const hasMultiTreatCatalog = (catalog: readonly PetActionMeta[]): boolean =>
    catalog.some(action => /吃西瓜|吃冰淇淋融化|吃Token/iu.test(action.name))
  const syncDockQuickButtons = (): void => {
    const shape = current
    if (shape === undefined || shape.disposed) {
      dockTalk.hidden = true
      dockFeed.hidden = true
      dockSleep.hidden = true
      dockAction.hidden = true
      feedTray.hidden = true
      return
    }
    const catalog = shape.appearance.catalog.actions
    const awake = shape.sleep === 'awake'
    dockTalk.hidden = !awake
    const hasAnyFood = catalog.some(action => action.pool === 'baifan' || /吃西瓜|吃冰淇淋融化|吃Token/iu.test(action.name))
    dockFeed.hidden = !awake || !hasAnyFood
    if (!awake || !hasAnyFood) feedTray.hidden = true
    feedMealBtn.hidden = selectFeedingActionsForTreat(catalog, 'meal').length === 0
    feedDrinkBtn.hidden = selectFeedingActionsForTreat(catalog, 'drink').length === 0
    feedTokenBtn.hidden = selectFeedingActionsForTreat(catalog, 'token').length === 0
    const hasSleep = catalog.some(action => action.pool === 'sleep')
    dockSleep.hidden = !hasSleep
    const sleepLabel = awake ? '睡觉' : '起来'
    dockSleep.textContent = sleepLabel
    dockSleep.setAttribute('aria-label', sleepLabel)
    dockAction.hidden = !awake || !catalog.some(
      action => action.role === 'action' && action.pool !== 'sleep' && action.pool !== 'drag'
        && action.pool !== 'move' && action.pool !== 'turn',
    )
  }
  const composer = document.createElement('form')
  composer.className = 'pet-composer'
  composer.dataset.petComposer = ''
  composer.hidden = true
  const plus = document.createElement('button')
  plus.type = 'button'
  plus.className = 'pet-plus'
  plus.dataset.petAttach = ''
  plus.setAttribute('aria-label', '附加文件或图片')
  plus.title = '附加文件或图片一起问桌宠'
  plus.textContent = '+'
  const filePicker = document.createElement('input')
  filePicker.type = 'file'
  filePicker.multiple = true
  filePicker.hidden = true
  filePicker.dataset.petFileInput = ''
  const input = document.createElement('input')
  input.dataset.petInput = ''
  input.maxLength = 4096
  input.placeholder = '说点什么，或点 + 附带文件一起聊…'
  input.setAttribute('aria-label', '开始新聊天')
  const send = document.createElement('button')
  send.type = 'submit'
  send.className = 'pet-send'
  send.setAttribute('aria-label', '发送')
  send.textContent = '↑'
  composer.append(plus, filePicker, input, send)
  const composerStack = document.createElement('div')
  composerStack.className = 'pet-composer-stack'
  const chatLog = document.createElement('div')
  chatLog.className = 'pet-chat-log'
  chatLog.dataset.petChatLog = ''
  chatLog.hidden = true
  chatLog.setAttribute('aria-label', '最近桌边对话')
  const resolvePetName = (): string => companionState?.petName?.trim() || '大肥鱼'
  const chatOverlay = createPetChatOverlayController(
    document,
    chatLog,
    composer,
    6,
    () => { requestInputSync() },
    resolvePetName,
    () => {
      if (disposed || generation <= 0) return
      closeComposerFromOverlay()
      report({ type: 'bubble-action', generation, actionId: 'promote-session' })
    },
  )
  const renderChatLog = chatOverlay.renderChatLog
  const pushChatTurn = chatOverlay.pushChatTurn
  const stagedFilesBar = document.createElement('div')
  stagedFilesBar.className = 'pet-staged-files'
  stagedFilesBar.dataset.petStagedFiles = ''
  stagedFilesBar.hidden = true
  stagedFilesBar.setAttribute('aria-label', '已附加的文件')
  let stagedFiles: File[] = []
  let stagedFileMode: PetDropMode = 'ask'
  const renderStagedFiles = (): void => {
    if (composer.hidden || stagedFiles.length === 0) {
      stagedFilesBar.replaceChildren()
      stagedFilesBar.hidden = true
      plus.classList.remove('has-files')
      return
    }
    plus.classList.add('has-files')
    const chipsRow = document.createElement('div')
    chipsRow.className = 'pet-staged-list'
    for (const [index, file] of stagedFiles.entries()) {
      const chip = document.createElement('span')
      chip.className = 'pet-staged-chip'
      const badge = document.createElement('span')
      badge.className = 'pet-staged-kind'
      badge.textContent = isGiftMediaFile(file) ? '媒' : '文'
      const name = document.createElement('span')
      name.className = 'pet-staged-name'
      name.textContent = file.name || `文件 ${String(index + 1)}`
      const removeBtn = document.createElement('button')
      removeBtn.type = 'button'
      removeBtn.className = 'pet-staged-remove'
      removeBtn.dataset.petRemoveStaged = String(index)
      removeBtn.setAttribute('aria-label', `移除 ${file.name}`)
      removeBtn.textContent = '×'
      chip.append(badge, name, removeBtn)
      chipsRow.append(chip)
    }
    const modeRow = document.createElement('div')
    modeRow.className = 'pet-staged-modes'
    const makeModeBtn = (mode: PetDropMode, label: string): HTMLButtonElement => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'pet-staged-mode-btn'
      btn.classList.toggle('is-active', stagedFileMode === mode)
      btn.dataset.petStagedMode = mode
      btn.setAttribute('aria-pressed', String(stagedFileMode === mode))
      btn.textContent = label
      return btn
    }
    modeRow.append(makeModeBtn('ask', '即问聊聊'), makeModeBtn('kb', '存入知识库'), makeModeBtn('organize', '帮我整理到仓库'))
    stagedFilesBar.replaceChildren(chipsRow, modeRow)
    stagedFilesBar.hidden = false
  }
  const clearStagedFiles = (): void => {
    stagedFiles = []
    stagedFileMode = 'ask'
    filePicker.value = ''
    renderStagedFiles()
  }
  const statusPill = document.createElement('div')
  statusPill.className = 'pet-status-pill'
  statusPill.dataset.petStatusPill = ''
  statusPill.hidden = true
  statusPill.setAttribute('aria-hidden', 'true')
  const failedInputs = document.createElement('div')
  failedInputs.className = 'pet-failed-inputs'
  failedInputs.dataset.petFailedInputs = ''
  failedInputs.hidden = true
  failedInputs.setAttribute('aria-label', '待处理的消息')
  composerStack.append(chatLog, stagedFilesBar, composer, failedInputs)
  const renderFailedInputs = (): void => {
    failedInputs.replaceChildren(...Array.from(chatInputs, ([requestId, item]) => {
      if (!item.failed) return []
      const button = document.createElement('button')
      button.type = 'button'
      button.dataset.petRecoverInput = requestId
      button.textContent = `${item.unconfirmed ? '发送未确认' : '发送失败'}，恢复：${item.text.slice(0, 40)}`
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.dataset.petRemoveInput = requestId
      remove.textContent = '移除'
      remove.setAttribute('aria-label', `移除${item.unconfirmed ? '发送未确认' : '发送失败'}的消息：${item.text.slice(0, 40)}`)
      const row = document.createElement('div')
      row.append(button, remove)
      return [row]
    }).flat())
    failedInputs.hidden = failedInputs.childElementCount === 0
    chat.setAttribute('aria-label', failedInputs.hidden ? '聊天' : '聊天，有待处理的消息')
    requestInputSync()
  }
  const callPanel = document.createElement('div')
  callPanel.className = 'pet-call-panel'
  callPanel.dataset.petCallPanel = ''
  callPanel.hidden = true
  const mute = document.createElement('button')
  mute.type = 'button'
  mute.className = 'pet-icon'
  mute.dataset.petMute = ''
  const presentMute = (muted: boolean): void => {
    const label = muted ? '取消麦克风静音' : '将麦克风静音'
    mute.classList.toggle('is-active', muted)
    mute.setAttribute('aria-pressed', String(muted))
    mute.setAttribute('aria-label', label)
    mute.title = label
    mute.replaceChildren(icon(muted
      ? 'M5 5l14 14m-5-9V5a2 2 0 0 0-4 0m6 8a4 4 0 0 1-1 2m-7-5v2a4 4 0 0 0 6 3m-2 2v3m-3 0h6'
      : 'M10 5a2 2 0 0 1 4 0v7a2 2 0 0 1-4 0zM7 11v1a5 5 0 0 0 10 0v-1m-5 6v3m-3 0h6'))
  }
  presentMute(false)
  const interrupt = document.createElement('button')
  interrupt.type = 'button'
  interrupt.className = 'pet-icon'
  interrupt.dataset.petInterrupt = ''
  interrupt.setAttribute('aria-label', '打断当前语音')
  interrupt.title = '打断当前语音'
  interrupt.append(icon('M7 7h10v10H7z'))
  const callState = document.createElement('span')
  callState.className = 'pet-call-state'
  callState.dataset.petCallState = ''
  const hangup = document.createElement('button')
  hangup.type = 'button'
  hangup.className = 'pet-icon pet-hangup'
  hangup.dataset.petHangup = ''
  hangup.setAttribute('aria-label', '挂断通话')
  hangup.title = '挂断通话'
  hangup.append(icon('M3 15v-2a2 2 0 0 1 1-2c5-3 11-3 16 0a2 2 0 0 1 1 2v2h-5v-3a12 12 0 0 0-8 0v3z'))
  callPanel.append(mute, interrupt, callState, hangup)
  const menu = document.createElement('details')
  menu.className = 'pet-menu'
  const summary = document.createElement('summary')
  summary.textContent = '动作'
  const actions = document.createElement('div')
  actions.className = 'pet-actions'
  menu.append(summary, actions)
  const stop = document.createElement('button')
  stop.type = 'button'
  stop.textContent = '停止动作'
  stop.dataset.petStop = ''
  const hide = document.createElement('button')
  hide.type = 'button'
  hide.textContent = '隐藏'
  hide.dataset.petHide = ''
  const anchor = document.createElement('div')
  anchor.className = 'pet-anchor'
  anchor.dataset.petAnchor = ''
  const speakingBadge = document.createElement('div')
  speakingBadge.className = 'pet-speaking-badge'
  speakingBadge.dataset.petSpeakingBadge = ''
  speakingBadge.setAttribute('aria-hidden', 'true')
  speakingBadge.hidden = true
  for (let index = 0; index < 3; index++) speakingBadge.append(document.createElement('span'))
  const dropOverlay = document.createElement('div')
  dropOverlay.className = 'pet-drop-overlay'
  dropOverlay.dataset.petDropOverlay = ''
  dropOverlay.hidden = true
  const dropBadge = document.createElement('span')
  dropBadge.className = 'pet-drop-badge'
  dropBadge.textContent = `松手投喂给${resolvePetName()}`
  const dropModes = document.createElement('div')
  dropModes.className = 'pet-drop-modes'
  const dropAskPill = document.createElement('span')
  dropAskPill.className = 'pet-drop-mode-pill is-selected'
  dropAskPill.dataset.petDropMode = 'ask'
  dropAskPill.textContent = '即问聊聊'
  const dropKbPill = document.createElement('span')
  dropKbPill.className = 'pet-drop-mode-pill'
  dropKbPill.dataset.petDropMode = 'kb'
  dropKbPill.textContent = '存入知识库'
  const dropOrganizePill = document.createElement('span')
  dropOrganizePill.className = 'pet-drop-mode-pill'
  dropOrganizePill.dataset.petDropMode = 'organize'
  dropOrganizePill.textContent = '帮我整理到仓库'
  dropModes.append(dropAskPill, dropKbPill, dropOrganizePill)
  dropOverlay.append(dropBadge, dropModes)
  /** 逻辑宠物锚点与透明窗口分开；只有主进程布局投影可改变其尺寸。 */
  const normalWindow = { width: view.innerWidth, height: view.innerHeight }
  const normalScreen = { x: view.screenX, y: view.screenY }
  let viewport = { x: view.screenX, y: view.screenY, width: view.innerWidth, height: view.innerHeight }
  anchor.style.width = `${normalWindow.width}px`
  anchor.style.height = `${normalWindow.height}px`
  const workRail = document.createElement('div')
  workRail.className = 'pet-work-rail'
  workRail.dataset.petWorkRail = ''
  workRail.hidden = true
  workRail.setAttribute('aria-label', '进行中的对话任务')
  const workRailCtrl = createPetWorkRailController({
    document,
    rail: workRail,
    onOpenSession: (sessionId) => {
      if (disposed || generation <= 0) return
      unlockAudioOnGesture()
      const metrics = getAnchorMetrics()
      stageFx.pulseMoodEmote('sparkle', metrics.centerX + metrics.width * 0.14, Math.max(18, metrics.centerY - metrics.height * 0.28))
      report({ type: 'bubble-action', generation, actionId: 'open-session', sessionId })
    },
    onLayoutChange: () => { requestInputSync() },
  })
  anchor.append(rigLayer, speakingBadge, statusPill, body, status, workRail, dock, feedTray, composerStack, callPanel, dropOverlay)
  const stageFx = mountPetStageFx(container, anchor)
  container.replaceChildren(anchor, menu, stageFx.element)
  controlsMounted = true
  let hoverPillVisible = false
  syncStatusPill = (): void => {
    const shape = current
    const activity = companionState?.activity?.trim()
    const moodLabel = companionState?.moodLabel?.trim()
    const parts = [activity, moodLabel].filter((entry): entry is string => entry !== undefined && entry.length > 0)
    const canShow = !disposed
      && hoverPillVisible
      && !status.classList.contains('is-on')
      && shape !== undefined
      && !shape.disposed
      && shape.sleep === 'awake'
      && !container.hidden
      && container.dataset.panicHidden !== 'true'
      && parts.length > 0
    if (!canShow) {
      statusPill.hidden = true
      statusPill.textContent = ''
      return
    }
    statusPill.textContent = parts.join(' · ')
    statusPill.hidden = false
  }

  const getAnchorMetrics = (): { centerX: number; centerY: number; width: number; height: number } => {
    const anchorRect = anchor.getBoundingClientRect()
    const width = Math.max(160, anchorRect.width > 0 ? anchorRect.width : normalWindow.width)
    const height = Math.max(160, anchorRect.height > 0 ? anchorRect.height : normalWindow.height)
    const centerX = anchorRect.width > 0
      ? anchorRect.left + anchorRect.width / 2
      : normalScreen.x - viewport.x + normalWindow.width / 2
    const centerY = anchorRect.height > 0
      ? anchorRect.top + anchorRect.height / 2
      : normalScreen.y - viewport.y + normalWindow.height / 2
    return { centerX, centerY, width, height }
  }

  const isCompanionSilent = (state: PetCompanionState | undefined = companionState): boolean => (
    state?.silent === true || state?.vibePreset === 'focus-silent'
  )

  syncLivingRigState = (): void => {
    const shape = current
    const phase = affect.snapshot().phase
    if (phase !== 'sulking') {
      sulkingReportedForEpisode = false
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
      : (noticeThinkActive ? 'thinking' : 'idle')
    livingRig.setBehaviorContext?.({
      workState: effectiveWorkState,
      listening: listeningRigActive || !composer.hidden,
      speaking: shape?.callSpeaking === true || lastSpeechLevel > 0.02,
      resting: companionState?.resting,
      sleeping: isSleeping,
      sulking: isSulking,
      chatAffect: lastChatAffectMood,
      mood: companionState?.mood,
      anger: companionState?.anger,
      reaction: lastExplainReaction,
    })
    if (isSleeping || isHidden || isPanicHidden) {
      lastSpeechLevel = 0
      listeningRigActive = false
      livingRig.setSpeechLevel(0, false)
      livingRig.setListening(false)
      stageFx.setVoicePulse(0, false)
    } else {
      livingRig.setListening(listeningRigActive || !composer.hidden)
    }
    const wantSleepEmotes = !disposed
      && shape !== undefined
      && !shape.disposed
      && (shape.sleep === 'sleeping' || shape.softSleeping)
      && !isHidden
      && !isPanicHidden
      && !isCompanionSilent()
    if (wantSleepEmotes && sleepEmoteTimer === undefined) {
      sleepEmoteTimer = setInterval(() => {
        if (disposed || current === undefined || (current.sleep !== 'sleeping' && !current.softSleeping)) return
        const metrics = getAnchorMetrics()
        stageFx.pulseMoodEmote('zzz', metrics.centerX + metrics.width * 0.16, Math.max(18, metrics.centerY - metrics.height * 0.34))
      }, 5500)
    } else if (!wantSleepEmotes && sleepEmoteTimer !== undefined) {
      clearInterval(sleepEmoteTimer)
      sleepEmoteTimer = undefined
    }
    syncStatusPill()
    syncEdgePeekSuppression()
  }

  let todoPanel: PetTodoPanel | undefined
  let todoObserver: ResizeObserver | undefined
  const todoPending = new Map<string, {
    generation: number
    resolve(items: readonly PetTodoItem[]): void
    reject(error: Error): void
    timer: ReturnType<typeof setTimeout>
  }>()
  const reportTodoCancellation = (error: unknown): void => {
    console.warn('pet: todo cancellation failed', error instanceof Error ? error.name : typeof error)
  }
  function closeTodo(): void {
    todoObserver?.disconnect(); todoObserver = undefined
    todoPanel?.dispose()
    todoPanel = undefined
    for (const [requestId, pending] of todoPending) {
      clearTimeout(pending.timer)
      void api.report({ type: 'todo-cancel', generation: pending.generation, requestId }).catch(reportTodoCancellation)
      pending.reject(new Error('待办面板已关闭'))
    }
    todoPending.clear()
  }
  const requestTodo = (request: PetTodoRequest): Promise<readonly PetTodoItem[]> => {
    if (rendererIdentity === undefined || disposed || todoPanel === undefined) return Promise.reject(new Error('待办不可用'))
    const requestId = view.crypto.randomUUID(), sentGeneration = generation
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!todoPending.delete(requestId)) return
        void api.report({ type: 'todo-cancel', generation: sentGeneration, requestId }).catch(reportTodoCancellation)
        reject(new Error('待办请求超时'))
      }, 15000)
      todoPending.set(requestId, { generation: sentGeneration, resolve, reject, timer })
      void api.report({ type: 'todo-request', generation: sentGeneration, requestId, request }).catch(() => {
        if (!todoPending.delete(requestId)) return
        clearTimeout(timer); reject(new Error('待办连接失败'))
      })
    })
  }

  let cancelTransientOverlay = (): void => {}
  let menuToggleSleep = (): void => {}
  let menuShowTodo = (): void => {}
  let menuResetHome = (): void => {}
  let menuToggleCall = (): void => {}
  const menuCtrl = createPetContextMenuController({
    document,
    view,
    container,
    body,
    menu,
    actions,
    stopButton: stop,
    hideButton: hide,
    valid: () => !disposed && generation > 0,
    isDisposed: () => disposed,
    getGeometry: () => ({ normalScreen, normalWindow, viewport }),
    workAreas: () => workAreas(),
    getShapeState: () => current === undefined ? undefined : {
      generation: current.appearance.generation,
      sleeping: current.sleep !== 'awake',
      actions: current.appearance.catalog.actions,
    },
    canWhisper: () => rendererIdentity !== undefined && pendingWhisper === undefined,
    isCallRequested: () => callRequested,
    syncDockQuickButtons: () => { syncDockQuickButtons() },
    requestInputSync: () => { requestInputSync() },
    onMenuClosedResume: () => { if (current?.sleep === 'awake') armNext(current) },
    report: (event) => { report(event) },
    onToggleSleep: () => { menuToggleSleep() },
    onRequestWhisper: (boundGeneration, meme) => {
      const requestId = view.crypto.randomUUID()
      pendingWhisper = { requestId, generation: boundGeneration, ...(meme === undefined ? {} : { imageName: meme }) }
      whisperTimer = setTimeout(() => {
        if (pendingWhisper?.requestId !== requestId || pendingWhisper.generation !== boundGeneration) return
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
        if (pendingWhisper?.requestId !== requestId || pendingWhisper.generation !== boundGeneration) return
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
      if (current !== undefined) playLocalEvent(current, 'balance')
    },
    onShowTodo: () => { menuShowTodo() },
    onResetHome: () => { menuResetHome() },
    onShowChat: () => { openComposerFromBubble() },
    onToggleCall: () => { menuToggleCall() },
    onUserGesture: () => { unlockAudioOnGesture() },
  })
  const { layoutMenu, closeMenu, renderActions } = menuCtrl

  const applyLayout = (layout: PetDesktopLayout): void => {
    const previousWidth = normalWindow.width
    const previousHeight = normalWindow.height
    normalScreen.x = layout.bounds.x
    normalScreen.y = layout.bounds.y
    normalWindow.width = layout.bounds.width
    normalWindow.height = layout.bounds.height
    viewport = { ...layout.viewport }
    anchor.style.left = `${normalScreen.x - viewport.x}px`
    anchor.style.top = `${normalScreen.y - viewport.y}px`
    anchor.style.right = 'auto'
    anchor.style.bottom = 'auto'
    anchor.style.width = `${normalWindow.width}px`
    anchor.style.height = `${normalWindow.height}px`
    const sizeChanged = layout.bounds.width !== previousWidth || layout.bounds.height !== previousHeight
    if (sizeChanged && current?.motion !== undefined && (current.motion.kind === 'flight' || current.motion.kind === 'move' || current.motion.kind === 'walk-to')) {
      stopMotion(current)
    }
    if (sizeChanged && edgePeekCtrl.isActive()) {
      edgePeekCtrl.exit(false)
    }
    updateBodyHit()
    layoutMenu()
    requestInputSync()
  }

  let audioCtx: AudioContext | undefined
  const canPlayTactileSound = (): boolean => (
    !disposed
    && current?.behavior.switches.clickSound !== false
    && !isCompanionSilent()
    && companionState?.fullscreenSuppressed !== true
    && !container.hidden
    && !document.hidden
    && container.dataset.panicHidden !== 'true'
  )
  const canPlayVoicePack = (): boolean => (
    canPlayTactileSound()
    && current !== undefined
    && !current.callSpeaking
    && !callRequested
    && !dockPttActive
    && !chipPttCapturing
    && !bubbleTimer.isSpeakingHold()
  )
  let chatReplyDoneVoiceSuppressUntil = 0
  let lastVoicePackPlay: { kind: PetVoiceClipKind; at: number } | undefined
  const rawVoicePack = createPetVoicePackPlayer({
    canPlay: canPlayVoicePack,
  })
  const voicePack = {
    play(kind: PetVoiceClipKind): boolean {
      const played = rawVoicePack.play(kind)
      if (played) lastVoicePackPlay = { kind, at: Date.now() }
      return played
    },
    stop(): void {
      lastVoicePackPlay = undefined
      rawVoicePack.stop()
    },
    dispose(): void {
      lastVoicePackPlay = undefined
      chatReplyDoneVoiceSuppressUntil = 0
      rawVoicePack.dispose()
    },
  }
  const scheduleTactileSound = (
    ctx: AudioContext,
    kind: 'pat' | 'purr' | 'tickle' | 'crunch' | 'bounce' | 'splash' | 'shatter',
  ): void => {
    // 禁用摸头/喂食/挠痒的合成水波扫频音，仅保留真实离线语音包与轻微重击拍屏声。
    if (kind !== 'shatter') return
    const t0 = ctx.currentTime
    const gain = ctx.createGain()
    gain.connect(ctx.destination)
    const thudOsc = ctx.createOscillator()
    thudOsc.type = 'triangle'
    thudOsc.frequency.setValueAtTime(140, t0)
    thudOsc.frequency.exponentialRampToValueAtTime(48, t0 + 0.14)
    gain.gain.setValueAtTime(0.001, t0)
    gain.gain.linearRampToValueAtTime(0.08, t0 + 0.008)
    gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.18)
    thudOsc.connect(gain)
    thudOsc.start(t0)
    thudOsc.stop(t0 + 0.19)
  }
  const canPlaySpeechSfx = (): boolean => (
    canPlayTactileSound()
    && current !== undefined
    && current.sleep === 'awake'
    && !current.callSpeaking
    && !bubbleTimer.isSpeakingHold()
    && !callRequested
    && !dockPttActive
    && !chipPttCapturing
    && statusCaption === undefined
  )
  const speechSfx = createPetSpeechSfxPlayer({
    getAudioContext: () => resolveAudioContext(),
    canPlay: canPlaySpeechSfx,
    voiceProfile: 'off',
  })
  playBubbleSpeechSfx = (text: string): void => {
    const mood = companionState?.mood
    const snap = affect.snapshot()
    speechSfx.play(text, {
      valence: mood !== undefined ? (mood.warmth + mood.calm) / 2 : snap.affection,
      energy: mood?.energy,
      warmth: mood?.warmth,
      anger: companionState?.anger,
      sleepiness: companionState?.vitals?.sleepiness ?? snap.sleepiness,
      resting: companionState?.resting,
      chatAffect: lastChatAffectMood,
      affectPhase: snap.phase,
    })
  }
  stopBubbleSpeechSfx = (fadeMs?: number): void => {
    speechSfx.stop(fadeMs)
  }
  const resolveAudioContext = (): AudioContext | undefined => {
    try {
      const AudioCtor: (new () => AudioContext) | undefined =
        typeof view.AudioContext === 'function'
          ? view.AudioContext
          : (Reflect.get(view, 'webkitAudioContext') as (new () => AudioContext) | undefined)
      if (typeof AudioCtor !== 'function') return undefined
      audioCtx ??= new AudioCtor()
      return audioCtx
    } catch {
      return undefined
    }
  }
  const unlockAudioOnGesture = (): void => {
    if (!canPlayTactileSound()) return
    const ctx = resolveAudioContext()
    if (ctx === undefined || ctx.state === 'running') return
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      try {
        void ctx.resume().catch(() => {})
      } catch { /* Web Audio 不可用或受限时静默降级。 */ }
    }
  }
  const playTactileSound = (kind: 'pat' | 'purr' | 'tickle' | 'crunch' | 'bounce' | 'splash' | 'shatter'): void => {
    if (!canPlayTactileSound()) return
    try {
      const ctx = resolveAudioContext()
      if (ctx === undefined) return
      if (ctx.state === 'running') {
        scheduleTactileSound(ctx, kind)
        return
      }
      if (kind === 'purr') return
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        const triggeredAt = Date.now()
        void ctx.resume().then(() => {
          if (disposed || !canPlayTactileSound() || ctx.state !== 'running' || Date.now() - triggeredAt >= 120) return
          try {
            scheduleTactileSound(ctx, kind)
          } catch { /* Web Audio 不可用或受限时静默降级。 */ }
        }, () => {})
      }
    } catch { /* Web Audio 不可用或受限时静默降级。 */ }
  }
  const native = (promise: Promise<void>, sentGeneration: number): void => {
    void promise.catch(() => { if (!disposed && generation === sentGeneration) setStatus(labels.bridgeFailed, 6000) })
  }
  const report = (event: PetDesktopEvent): void => { native(api.report(event), event.generation) }
  const failReminder = (): void => {
    const pending = pendingReminder
    if (!pending) return
    pendingReminder = undefined
    report({ type: 'reminder-receipt', generation: pending.generation, requestId: pending.id, displayed: false })
  }

  const clearSchedule = (shape: Shape): void => {
    if (shape.timer !== undefined) clearTimeout(shape.timer)
    shape.timer = undefined
  }
  const clearShapeTimers = (shape: Shape): void => {
    clearSchedule(shape)
    stopMotion(shape)
  }
  const destroy = (shape: Shape | undefined): void => {
    if (!shape || shape.disposed) return
    shape.disposed = true
    if (shape === current) closeScorePopup()
    clearShapeTimers(shape)
    shape.squashAnimation?.cancel()
    shape.squashAnimation = undefined
    shape.player.dispose()
    shape.commands.clear()
    shape.element.remove()
  }
  const clearIdlePreview = (): void => {
    const shape = idlePreview
    idlePreview = undefined
    destroy(shape)
  }
  const clearBindings = (): void => {
    bubbleView.cancelPendingHold()
    releaseInput()
    for (const disposeBinding of bindings) disposeBinding()
    bindings = []
    releaseInput = () => {}
    statusHovered = false
    syncBubbleHover = () => {
      bubbleTimer.setHovered(statusHovered, status.classList.contains('is-on'))
    }
    openComposerFromBubble = () => {}
    menuToggleSleep = () => {}
    menuShowTodo = () => {}
    menuResetHome = () => {}
    menuToggleCall = () => {}
  }
  const on = (target: EventTarget, name: string, listener: EventListener, capture = false): void => {
    target.addEventListener(name, listener, capture)
    bindings.push(() => { target.removeEventListener(name, listener, capture) })
  }
  const actionMeta = (shape: Shape,
    name: string): PetActionMeta | undefined => shape.appearance.catalog.actions.find(action => action.name === name)
  const localCommand = (shape: Shape,
    action: PetActionMeta): {
    commandId: string
    appearanceId: string
    appearanceVersion: string
    appearanceRevision: number
    rendererGeneration: number
    name: string
    local: true
  } => ({
    commandId: `local-${shape.appearance.generation}-${action.name}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    appearanceId: shape.appearance.appearanceId,
    appearanceVersion: shape.appearance.appearanceVersion,
    appearanceRevision: shape.appearance.appearanceRevision,
    rendererGeneration: shape.appearance.generation,
    name: action.name,
    local: true,
  })
  const stopAmbient = (shape: Shape): void => {
    const id = shape.ambient
    shape.ambient = undefined
    shape.ambientIdle = undefined
    if (id !== undefined) shape.player.cancel(id)
  }
  const playLocal = (shape: Shape, action: PetActionMeta, loop: boolean): boolean => {
    if (shape.disposed || shape !== current) return false
    clearSchedule(shape)
    // 先登记命令身份，再调用可能同步回执的播放器；旧取消不能重新接管新动作。
    if (shape.ambient !== undefined) stopAmbient(shape)
    const command = localCommand(shape, action)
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
  const scheduleNext = (shape: Shape): void => {
    if (shape.disposed || shape !== current || shape.sleep !== 'awake' || shape.callSpeaking || shape.work.state !== 'idle'
      || shape.commands.size > 0 || (shape.ambient !== undefined && !shape.ambientIdle)
      || shape.motion !== undefined || menu.open || !composer.hidden) return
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
      facing: shape.facing, fixed: shape.behavior.fixed, sleeping: false,
      ...(shape.lastAction === undefined ? {} : { lastAction: shape.lastAction }),
    }, Math.random)
    if (decision.kind === 'none') return
    if (decision.kind === 'idle') {
      if (!shape.ambientIdle) playLocal(shape, decision.action, decision.loop)
      armNext(shape)
      return
    }
    if (decision.kind === 'move') {
      if (playLocal(shape, decision.action, false)) startMove(shape, decision.movement)
      return
    }
    shape.flipFacingOnEnd = decision.kind === 'turn'
    playLocal(shape, decision.action, false)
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
  const syncFacingWithPrimarySide = (shape: Shape | undefined): void => {
    if (shape === undefined || shape.disposed) return
    const isSulking = affect.snapshot().phase === 'sulking'
    const primarySide = shape.companionState?.primarySide
    let desired: 'left' | 'right' | undefined
    if (primarySide === 'left' || primarySide === 'right') {
      desired = isSulking ? (primarySide === 'left' ? 'right' : 'left') : primarySide
      preSulkingFacing = undefined
    } else if (isSulking) {
      if (preSulkingFacing === undefined) {
        preSulkingFacing = shape.facing
        desired = shape.facing === 'left' ? 'right' : 'left'
      }
    } else if (preSulkingFacing !== undefined) {
      desired = preSulkingFacing
      preSulkingFacing = undefined
    }
    if (desired !== undefined && shape.facing !== desired) {
      shape.facing = desired
      shape.element.style.transform = shape.facing === 'right' ? 'scaleX(-1)' : ''
    }
  }
  const pickSpeakingCompanionClip = (shape: Shape): { action: PetActionMeta; loop: boolean } | undefined => (
    choreography.pickSpeakingClip(shape.appearance.catalog.actions, shape.failedLocals, shape.facing)
  )
  const findPreferredClip = (shape: Shape, names: readonly string[]): PetActionMeta | undefined => {
    for (const name of names) {
      const hit = shape.appearance.catalog.actions.find(
        action => action.name === name && !shape.failedLocals.has(action.name) && (shape.facing === 'left' || action.noMirror !== true),
      )
      if (hit !== undefined) return hit
    }
    return undefined
  }
  const reportSulkingIfEntered = (shape: Shape | undefined): void => {
    const phase: PetAffectPhase = affect.snapshot().phase
    if (phase !== 'sulking') {
      sulkingReportedForEpisode = false
      return
    }
    if (
      sulkingReportedForEpisode
      || disposed
      || shape === undefined
      || shape !== current
      || shape.appearance.generation !== generation
      || generation <= 0
    ) {
      return
    }
    sulkingReportedForEpisode = true
    report({ type: 'gesture', generation, kind: 'sulking', gestureId: ++gestureSeq })
  }
  const applyAffectReaction = (
    shape: Shape,
    reaction: PetAffectReaction,
    originX = 0,
    originY = 0,
    options?: { readonly skipClip?: boolean },
  ): boolean => {
    if (reaction.heartPulse) spawnPettingPulse(originX, originY)
    const forceUpsetBubble = reaction.triggerTailSlapFx === true
      || reaction.state.phase === 'warn'
      || reaction.state.phase === 'protest'
      || reaction.state.phase === 'tail-slap'
      || reaction.state.phase === 'sulking'
    if (reaction.bubbleText !== undefined && (forceUpsetBubble || !bubbleTimer.isInteractiveLock())) {
      setStatus(reaction.bubbleText, 4500)
    }
    const { centerX, centerY, width: anchorWidth, height: anchorHeight } = getAnchorMetrics()
    const clip = options?.skipClip === true ? undefined : findPreferredClip(shape, reaction.preferredActions)
    const isScreenSlapClip = clip?.name === '用鲸鱼尾巴拍打屏幕'
    if (reaction.triggerTailSlapFx) {
      voicePack.play('protest')
      clearTailRush(shape)
      shape.element.dataset.tailRush = 'true'
      const impactDelayMs = isScreenSlapClip ? 2667 : 0
      if (impactDelayMs === 0) playTactileSound('shatter')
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
            if (!disposed && shape === current && shape.appearance.generation === generation) {
              playTactileSound('shatter')
            }
          },
        } : {}),
      })
      if (!disposed && shape === current && shape.appearance.generation === generation && generation > 0) {
        report({ type: 'gesture', generation, kind: 'tail-slap', gestureId: ++gestureSeq })
      }
      const scheduledGeneration = generation
      tailRushTimer = setTimeout(() => {
        tailRushTimer = undefined
        if (disposed || shape.disposed || shape !== current || shape.appearance.generation !== scheduledGeneration) return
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
    if (options?.skipClip === true) {
      return false
    }
    pendingFollowUpAction = reaction.followUpAction
    if (clip !== undefined && playLocal(shape, clip, false)) {
      return true
    }
    pendingFollowUpAction = undefined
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
  const workOrder: readonly WorkState[] = ['thinking', 'working', 'result', 'waiting', 'success', 'error']
  const originalWorkNames = ['工作状态-思考冒泡', '工作状态-忙碌点按', '工作状态-清点归档',
    '工作状态-原地踱步张望', '工作状态-雀跃庆祝', '工作状态-垂头叹气冒汗'] as const
  const workAction = (shape: Shape, state: WorkState): PetActionMeta | undefined => {
    if (state === 'idle') return undefined
    const actions = shape.appearance.catalog.actions.filter(action => action.pool === 'event'
      && action.category === 'workStatus')
    const index = workOrder.indexOf(state)
    const selected = shape.appearance.appearanceId === 'dsh-pet-original' && shape.appearance.appearanceVersion === 'c253868-1'
      ? actions.find(action => action.name === originalWorkNames[index]) : actions[index]
    return selected && !shape.failedLocals.has(selected.name) ? selected : actions.find(action => !shape.failedLocals.has(action.name))
  }
  const applyWork = (
    shape: Shape,
    state: WorkState,
    task: string | null,
    sessions?: readonly PetWorkSessionItem[],
  ): void => {
    const previousState = shape.work.state
    if (shape.work.state !== state || shape.work.task !== task) shape.failedLocals.clear()
    shape.work.state = state
    shape.work.task = task
    const retainedSessions = state === 'idle'
      ? sessions?.filter(item => item.state === 'success' || item.state === 'error')
      : sessions
    shape.work.sessions = retainedSessions !== undefined && retainedSessions.length > 0 ? retainedSessions : undefined
    const multiSession = (sessions?.length ?? 0) > 1
    if (shape.disposed || shape !== current || shape.sleep !== 'awake' || !multiSession) {
      workRailCtrl.clear()
    } else {
      workRailCtrl.update(sessions ?? [])
    }
    syncLivingRigState()
    requestInputSync()
    if (shape.disposed || shape !== current || shape.sleep !== 'awake' || shape.commands.size > 0) return
    if (previousState !== state && (state === 'waiting' || state === 'success' || state === 'error')) {
      const workMetrics = getAnchorMetrics()
      const fxX = workMetrics.centerX + workMetrics.width * 0.2
      const fxY = Math.max(18, workMetrics.centerY - workMetrics.height * 0.3)
      stageFx.pulseMoodEmote(state === 'success' ? 'sparkle' : state === 'error' ? 'sweat' : 'note', fxX, fxY)
      if (state === 'success') {
        if (Date.now() >= chatReplyDoneVoiceSuppressUntil && !voiceTranscriptPending && chatInputs.size === 0) {
          voicePack.play('done')
        }
      } else if (state === 'error') voicePack.play('error')
    }
    stopAmbient(shape)
    stopMoveOnly(shape)
    shape.work.local = undefined
    if (state === 'idle') { enterDwell(shape); return }
    const action = workAction(shape, state)
    const terminal = state === 'success' || state === 'error'
    if (state !== 'thinking' && !multiSession) {
      const stateLabel = ({ working: '处理中', result: '整理结果中', waiting: '等待处理', success: '本轮完成', error: '执行失败', thinking: '思考中' }[state])
      const label = task ? task : stateLabel
      if (!bubbleTimer.isInteractiveLock() && affect.snapshot().phase !== 'tail-slap') {
        setStatus(label, terminal ? 10000 : 6000, undefined, task ? stateLabel : undefined)
      }
      if (terminal && shape.behavior.switches.notifications) {
        try { new Notification('桌宠', { body: label }) } catch { /* 通知权限不可用时保持气泡反馈。 */ }
      }
    } else if (state !== 'thinking' && terminal && shape.behavior.switches.notifications) {
      const stateLabel = state === 'success' ? '本轮完成' : '执行失败'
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
    if (shape === current && shape.sleep === 'awake' && edgePeekCtrl.isEnabled()) {
      evaluateEdgePeekAtRest()
    }
    if (shape.callSpeaking && shape.sleep === 'awake') {
      if (shape.work.state !== 'idle' && shape.work.sessions !== undefined && shape.work.sessions.length > 1) {
        workRailCtrl.update(shape.work.sessions)
      }
      // 说话不打断正在播放的非待机动作或工作动画，待动作自然结束再切口型片段。
      if ((shape.ambient !== undefined && !shape.ambientIdle && shape.ambient !== shape.callAmbient)
        || (shape.work.state !== 'idle' && shape.work.local !== undefined)) {
        return
      }
      const graceRemainingMs = chatAffectGraceUntil - Date.now()
      if (graceRemainingMs > 0 && shape.ambient !== undefined && !shape.ambientIdle) {
        if (chatAffectGraceTimer !== undefined) clearTimeout(chatAffectGraceTimer)
        chatAffectGraceTimer = setTimeout(() => {
          chatAffectGraceTimer = undefined
          chatAffectGraceUntil = 0
          if (!disposed && current === shape && shape.callSpeaking && shape.sleep === 'awake') {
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
      pendingFollowUpAction = undefined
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
    if (pendingFollowUpAction !== undefined && shape.sleep === 'awake' && command.status === 'ended') {
      const nextName = pendingFollowUpAction
      pendingFollowUpAction = undefined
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
        requestInputSync()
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
    if (shape.sleep === 'starting' && actionMeta(shape, command.name)?.sleepPhase === 'start') {
      if (command.status !== 'ended') { setSleepPhase(shape, 'awake'); resumeWork(shape); return }
      const loop = chooseSleep(shape.appearance.catalog.actions, 'loop', Math.random)
      setSleepPhase(shape, 'sleeping')
      if (loop === undefined || !playLocal(shape, loop, true)) { setSleepPhase(shape, 'awake'); resumeWork(shape) }
      else reportSleepInteraction(shape, true, shape.sleepInteractionStartedAt)
      delete shape.sleepInteractionStartedAt
      return
    }
    if (shape.sleep === 'sleeping' && actionMeta(shape, command.name)?.sleepPhase === 'loop' && command.status !== 'ended') {
      setSleepPhase(shape, 'awake')
      setStatus('睡眠动作播放失败，已恢复清醒。', 6000)
      resumeWork(shape)
      return
    }
    if (shape.sleep === 'waking' && actionMeta(shape, command.name)?.sleepPhase === 'end') {
      const startedAt = shape.sleepInteractionStartedAt
      setSleepPhase(shape, 'awake')
      if (command.status === 'ended') reportSleepInteraction(shape, false, startedAt)
      resumeWork(shape)
      return
    }
    if (shape === current) syncLivingRigState()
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
    pendingFollowUpAction = undefined
    clearTailRush(shape)
    if (shape.sleepTransition) return
    const phase = actionMeta(shape, command.name)?.sleepPhase
    if (phase === 'start' && shape.sleep === 'starting') {
      setSleepPhase(shape, 'awake')
      if (shape.work.state !== 'idle' || shape.callSpeaking) resumeWork(shape)
      else armNext(shape)
      return
    }
    if (phase === 'end' && shape.sleep === 'waking') {
      setSleepPhase(shape, 'awake')
      if (shape.work.state !== 'idle' || shape.callSpeaking) resumeWork(shape)
      else armNext(shape)
      return
    }
    if (phase === 'loop' && shape.sleep === 'sleeping') {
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
      stopMoveOnly(shape)
      if (shape.sleep === 'starting') {
        setSleepPhase(shape, 'awake')
        voicePack.play('wake')
        resumeWork(shape)
        return
      }
      const end = chooseSleep(shape.appearance.catalog.actions, 'end', Math.random)
      const startedAt = Date.now()
      shape.sleepInteractionStartedAt = startedAt
      setSleepPhase(shape, 'waking')
      voicePack.play('wake')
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
    stopMoveOnly(shape)
    shape.softSleeping = false
    shape.sleepInteractionStartedAt = Date.now()
    workRailCtrl.clear()
    requestInputSync()
    setSleepPhase(shape, 'starting')
    if (!playLocal(shape, start, false)) { setSleepPhase(shape, 'awake'); resumeWork(shape) }
    else { voicePack.play('sleep') }
  }
  const startSoftSleep = (shape: Shape): void => {
    if (shape.sleep !== 'awake') return
    const start = chooseSleep(shape.appearance.catalog.actions, 'start', Math.random)
    const loop = chooseSleep(shape.appearance.catalog.actions, 'loop', Math.random)
    if (!start && !loop) return
    cancelHostCommands(shape)
    stopAmbient(shape)
    stopMoveOnly(shape)
    delete shape.sleepInteractionStartedAt
    shape.softSleeping = true
    workRailCtrl.clear()
    requestInputSync()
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
  let edgePeekWindowX: number | undefined
  const motionRunner = createPetMotionRunner<Shape>({
    view,
    container,
    body,
    getCurrent: () => current,
    getDisplays: () => displays,
    getNormalScreen: () => normalScreen,
    getCurrentScreen: () => ({ x: edgePeekWindowX ?? normalScreen.x, y: normalScreen.y }),
    getNormalWindow: () => normalWindow,
    getViewport: () => viewport,
    setNormalScreen: (x, y) => {
      normalScreen.x = x
      normalScreen.y = y
    },
    workAreas: () => workAreas(),
    syncLivingRigState: () => { syncLivingRigState() },
    stopAmbient: (shape) => { stopAmbient(shape) },
    cancelHostCommands: (shape) => { cancelHostCommands(shape) },
    playLocal: (shape, action, loop) => playLocal(shape, action, loop),
    resumeWork: (shape) => { resumeWork(shape) },
    isInteractiveBubbleLock: () => bubbleTimer.isInteractiveLock(),
    setStatus: (text, ttl) => { setStatus(text, ttl) },
    onWallImpact: speed => affect.onWallImpact(speed),
    applyAffectReaction: (shape, reaction, options) => { applyAffectReaction(shape, reaction, 0, 0, options) },
    playReactionClip: (shape, reaction) => {
      if (shape.sleep !== 'awake' || shape.motion !== undefined || shape.commands.size > 0 || shape.callSpeaking) {
        return false
      }
      const clip = findPreferredClip(shape, reaction.preferredActions)
      if (clip !== undefined && playLocal(shape, clip, false)) {
        pendingFollowUpAction = reaction.followUpAction
        return true
      }
      return false
    },
    onWallImpactEmote: () => {
      const metrics = getAnchorMetrics()
      stageFx.pulseMoodEmote('sweat', metrics.centerX + metrics.width * 0.22, Math.max(18, metrics.centerY - metrics.height * 0.28))
    },
    onBounceSound: () => { playTactileSound('bounce') },
    setSlingshotLine: (inputLine) => { stageFx.setSlingshotLine(inputLine) },
    moveNative: (targetGen, boundsRect, transient) => {
      native(api.move(targetGen, boundsRect, ...(transient === true ? [{ transient: true }] : [])), targetGen)
    },
    syncInput: () => { requestInputSync() },
    onDragActivated: () => { edgePeekCtrl.onDragStarted() },
  })
  const {
    stopMotion, stopMoveOnly, moveWindow, bodyBox,
    motionSpace, startSquash, startMove, returnHome,
  } = motionRunner

  let taskGuard: { activeTaskId: string | undefined; priority: 'foreground' | 'background' | undefined } = {
    activeTaskId: undefined,
    priority: undefined,
  }
  let windowSupervisorEnabled = false

  const edgePeekCtrl = createPetEdgePeekController({
    requestFrame: cb => view.requestAnimationFrame(() => { cb() }),
    cancelFrame: (id) => { view.cancelAnimationFrame(id) },
    onPose: (pose) => {
      const shape = current
      if (disposed || shape === undefined || shape.disposed) return
      const nextTransform = Math.abs(pose.angleDeg) > 0.01 && pose.side !== null
        ? `rotateZ(${pose.angleDeg.toFixed(2)}deg)`
        : ''
      const transformChanged = stage.style.transform !== nextTransform
      if (nextTransform !== '') {
        stage.style.transformOrigin = '50% 50%'
        stage.style.transform = nextTransform
      } else {
        stage.style.transformOrigin = ''
        stage.style.transform = ''
      }
      if (pose.state !== 'NORMAL' && pose.windowX !== undefined && shape.motion === undefined) {
        edgePeekWindowX = Math.round(pose.windowX)
        moveWindow(shape, pose.windowX, normalScreen.y, normalWindow.width, normalWindow.height, true)
      } else if (pose.state === 'NORMAL') {
        edgePeekWindowX = undefined
      }
      if (transformChanged) requestInputSync()
    },
    onRestore: (restoreX) => {
      const shape = current
      const transformChanged = stage.style.transform !== ''
      stage.style.transformOrigin = ''
      stage.style.transform = ''
      edgePeekWindowX = undefined
      if (transformChanged) requestInputSync()
      if (disposed || shape === undefined || shape.disposed || shape.motion !== undefined) return
      moveWindow(shape, restoreX, normalScreen.y, normalWindow.width, normalWindow.height, false)
    },
  })

  syncEdgePeekSuppression = (): void => {
    const shape = current
    const shouldSuppress = disposed
      || shape === undefined
      || shape.disposed
      || shape.sleep !== 'awake'
      || shape.work.state !== 'idle'
      || (shape.motion !== undefined && !(shape.motion.kind === 'drag' && !shape.motion.dragging))
      || Boolean(container.hidden)
      || document.hidden
      || container.dataset.panicHidden === 'true'
      || companionState?.fullscreenSuppressed === true
      || menu.open
      || dock.classList.contains('is-visible')
      || status.classList.contains('is-on')
      || !composer.hidden
      || !callPanel.hidden
      || !workRail.hidden
      || !feedTray.hidden
      || !statusPill.hidden
      || shape.commands.size > 0
      || shape.callSpeaking
      || affect.isUpset()
      || todoPanel !== undefined
    edgePeekCtrl.setSuppressed(shouldSuppress)
  }

  const evaluateEdgePeekAtRest = (): void => {
    const shape = current
    if (disposed || shape === undefined || shape.disposed || !edgePeekCtrl.isEnabled()) return
    syncEdgePeekSuppression()
    const box = bodyBox(shape)
    const areas = workAreas()
    const cx = normalScreen.x + box.offsetX + box.width / 2
    const cy = normalScreen.y + box.offsetY + box.height / 2
    const idx = indexAtPoint(areas, cx, cy)
    const area = areas[idx >= 0 ? idx : nearestIndex(areas, cx, cy)]
    if (area === undefined) return
    edgePeekCtrl.evaluateEdge({
      windowX: normalScreen.x,
      windowY: normalScreen.y,
      windowWidth: normalWindow.width,
      windowHeight: normalWindow.height,
      bodyLocal: {
        x: box.offsetX + box.width * 0.3125,
        y: box.offsetY + box.height * (50 / 360),
        width: box.width * 0.375,
        height: box.height * (285 / 360),
      },
      workArea: area,
      adjacentAreas: motionRunner.displayPanels(),
    })
  }

  const resolveWalkClip = (shape: Shape, requestedClip?: string): PetActionMeta | undefined => {
    const available = shape.appearance.catalog.actions.filter(action => !shape.failedLocals.has(action.name))
    if (available.length === 0) return undefined
    if (requestedClip !== undefined) {
      const exact = available.find(
        action => action.name === requestedClip && (shape.facing === 'left' || action.noMirror !== true),
      ) ?? available.find(action => action.name === requestedClip)
      if (exact !== undefined) return exact
    }
    return available.find(action => action.pool === 'move' && (shape.facing === 'left' || action.noMirror !== true))
      ?? available.find(action => action.pool === 'move')
      ?? available.find(action => action.role === 'action' && (shape.facing === 'left' || action.noMirror !== true))
      ?? available.find(action => action.role === 'action')
      ?? available.find(action => action.pool === 'idle')
      ?? available[0]
  }
  const updateBodyHit = (): void => {
    const box = current ? bodyBox(current) : { width: normalWindow.width, height: Math.min(normalWindow.height,
      normalWindow.width * 9 / 16), offsetX: 0, offsetY: Math.max(0, (normalWindow.height - normalWindow.width * 9 / 16) / 2) }
    body.style.left = `${box.offsetX + box.width * 0.3125}px`
    body.style.top = `${box.offsetY + box.height * (50 / 360)}px`
    body.style.width = `${box.width * 0.375}px`
    body.style.height = `${box.height * (285 / 360)}px`
    body.style.right = 'auto'
    body.style.bottom = 'auto'
    const controlsTop = box.offsetY + box.height * (335 / 360) + 8
    for (const element of [dock, composerStack, callPanel]) {
      element.style.top = `${controlsTop}px`
      element.style.bottom = 'auto'
    }
    feedTray.style.top = `${Math.max(4, controlsTop - 36)}px`
    feedTray.style.bottom = 'auto'
    layoutStatus()
  }
  const defaultArea = (): Rect => {
    const screen = view.screen as Screen & { availLeft?: number; availTop?: number }
    return { x: screen.availLeft ?? 0, y: screen.availTop ?? 0,
      width: screen.availWidth || view.innerWidth, height: screen.availHeight || view.innerHeight }
  }
  const workAreas = (): Rect[] => displays.length > 0 ? displays.map(display => display.workArea) : [defaultArea()]
  // bodyHit 是视频画布内的近似人物区域，并非透明像素轮廓。
  const STATUS_GAP = 8
  layoutStatus = (): void => {
    syncStatusPill()
    const areas = workAreas()
    const centerX = normalScreen.x + normalWindow.width / 2, centerY = normalScreen.y + normalWindow.height / 2
    const index = indexAtPoint(areas, centerX, centerY)
    const area = requireItem(areas[index >= 0 ? index : nearestIndex(areas, centerX, centerY)])
    const originX = normalScreen.x - viewport.x, originY = normalScreen.y - viewport.y
    const pillRect = !statusPill.hidden ? statusPill.getBoundingClientRect() : undefined
    const minX = Math.max(0, area.x - viewport.x) + 4
    const minY = Math.max(0, area.y - viewport.y) + 4
    const maxX = Math.max(minX, Math.min(viewport.width, area.x + area.width - viewport.x) - 4)
    const workBottom = Math.min(viewport.height, area.y + area.height - viewport.y) - 4
    const left = originX + (parseFloat(body.style.left) || 0), top = originY + (parseFloat(body.style.top) || 0)
    const right = left + (parseFloat(body.style.width) || 0), bottom = top + (parseFloat(body.style.height) || 0)
    if (!composer.hidden) {
      const stackLeftInset = Math.max(8, Math.round(minX - originX))
      const stackRightInset = Math.max(8, Math.round(originX + normalWindow.width - maxX))
      composerStack.style.left = `${String(stackLeftInset)}px`
      composerStack.style.right = `${String(stackRightInset)}px`
      const stagedRect = !stagedFilesBar.hidden ? stagedFilesBar.getBoundingClientRect() : undefined
      const stagedHeight = stagedRect !== undefined && stagedRect.height > 0 ? stagedRect.height : stagedFilesBar.offsetHeight
      if (!failedInputs.hidden) {
        const failedOffset = !stagedFilesBar.hidden && stagedHeight > 0 ? stagedHeight + 12 : 6
        failedInputs.style.setProperty('--pet-failed-above-offset', `${String(failedOffset)}px`)
      } else {
        failedInputs.style.removeProperty('--pet-failed-above-offset')
      }
      if (!chatLog.hidden) {
        const stackRect = composerStack.getBoundingClientRect()
        const roomBelow = workBottom - stackRect.bottom
        const isAbove = roomBelow < 110
        chatLog.classList.toggle('is-above', isAbove)
        if (isAbove) {
          const failedRect = !failedInputs.hidden ? failedInputs.getBoundingClientRect() : undefined
          const failedHeight = failedRect !== undefined && failedRect.height > 0 ? failedRect.height : failedInputs.offsetHeight
          const blockingAboveHeight = (!failedInputs.hidden && failedHeight > 0 ? failedHeight + 6 : 0)
            + (!stagedFilesBar.hidden && stagedHeight > 0 ? stagedHeight + 6 : 0)
          const aboveOffset = blockingAboveHeight > 0 ? blockingAboveHeight + 6 : 6
          chatLog.style.setProperty('--pet-chat-log-above-offset', `${aboveOffset}px`)
          if (stackRect.height > 0) {
            const faceClearance = Math.floor((bottom - top) * 0.55 + 8 - aboveOffset)
            const screenClearance = Math.floor(stackRect.top - aboveOffset - minY)
            const cap = Math.max(0, Math.min(220, Math.max(96, faceClearance), screenClearance))
            chatLog.style.maxHeight = `${cap}px`
          } else {
            chatLog.style.maxHeight = ''
          }
        } else {
          chatLog.style.removeProperty('--pet-chat-log-above-offset')
          chatLog.style.maxHeight = ''
        }
      }
    }
    const blockingControls = !composer.hidden
      ? [
        composer,
        ...(!stagedFilesBar.hidden ? [stagedFilesBar] : []),
        ...(!failedInputs.hidden ? [failedInputs] : []),
        ...(!chatLog.hidden && chatLog.classList.contains('is-above') ? [chatLog] : []),
      ]
      : !callPanel.hidden ? [callPanel]
        : []
    const bottomControls = blockingControls.length > 0 ? blockingControls : []
    const bottomFloor = Math.max(minY, bottomControls.reduce((edge, control) => {
      const rect = control.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0 && rect.bottom > minY ? Math.min(edge, rect.top - STATUS_GAP) : edge
    }, workBottom))
    const floorEdge = blockingControls.length > 0 ? bottomFloor : workBottom
    status.style.left = ''
    status.style.maxWidth = `${Math.max(0, Math.min(status.classList.contains('has-img') ? 210 : 410, maxX - minX))}px`
    status.style.maxHeight = `${Math.max(0, floorEdge - minY)}px`
    const width = status.offsetWidth, height = status.offsetHeight
    const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(value, Math.max(low, high)))
    const headAnchorTop = top
    let x = clamp((left + right - width) / 2, minX, maxX - width)
    let y = headAnchorTop - STATUS_GAP - height
    status.classList.toggle('is-off-head', y < minY)
    if (y < minY) {
      if (right + STATUS_GAP + width <= maxX) {
        x = right + STATUS_GAP
        y = clamp(top, minY, floorEdge - height)
      } else if (left - STATUS_GAP - width >= minX) {
        x = left - STATUS_GAP - width
        y = clamp(top, minY, floorEdge - height)
      } else if (bottom + STATUS_GAP + height <= bottomFloor) {
        y = bottom + STATUS_GAP
      } else {
        y = clamp(y, minY, floorEdge - height)
      }
    }
    status.style.left = `${x - originX}px`
    status.style.top = `${y - originY}px`
    status.classList.toggle('is-obscured', width > maxX - minX || height > workBottom - minY || workBottom - minY < 30)
    status.classList.toggle('is-scrollable', status.scrollHeight > status.clientHeight)
    const bubbleVisible = status.classList.contains('is-on') && !status.classList.contains('is-obscured')
    if (
      bubbleVisible
      && pillRect !== undefined
      && pillRect.width > 0
      && pillRect.height > 0
      && x < pillRect.right
      && x + width > pillRect.left
      && y < pillRect.bottom
      && y + height > pillRect.top
    ) {
      statusPill.hidden = true
    }
    const centerAnchorX = (left + right) / 2
    for (const control of [dock, feedTray, callPanel]) {
      if (control !== dock && control.hidden) {
        control.style.left = ''
        continue
      }
      const controlW = control.offsetWidth || control.getBoundingClientRect().width
      const clampedCenter = controlW > 0
        ? (controlW >= maxX - minX ? (minX + maxX) / 2 : clamp(centerAnchorX, minX + controlW / 2, maxX - controlW / 2))
        : clamp(centerAnchorX, minX, maxX)
      control.style.left = `${clampedCenter - originX}px`
    }
    if (!workRail.hidden) {
      const railMaxHeight = Math.max(48, Math.floor(bottomFloor - minY))
      workRail.style.maxHeight = `${String(railMaxHeight)}px`
      const railW = workRail.offsetWidth || 176
      const railH = Math.min(railMaxHeight, workRail.offsetHeight || 48)
      const railEdgePad = maxX - minX >= railW + 8 ? 4 : 0
      const railMinX = minX + railEdgePad
      const railMaxX = Math.max(railMinX, maxX - railW - railEdgePad)
      const bubbleActive = status.classList.contains('is-on') && !status.classList.contains('is-obscured')
      let railX = clamp((left + right - railW) / 2, railMinX, railMaxX)
      let railY = clamp(top - STATUS_GAP - railH, minY, bottomFloor - railH)
      if (bubbleActive) {
        const belowBubble = Math.max(top + 4, y + height + 8)
        if (right + 6 <= railMaxX) {
          railX = right + 6
          railY = clamp(belowBubble, minY, bottomFloor - railH)
        } else if (left - 6 - railW >= railMinX) {
          railX = left - 6 - railW
          railY = clamp(belowBubble, minY, bottomFloor - railH)
        } else if (y - 6 - railH >= minY) {
          railY = y - 6 - railH
        } else {
          railX = railMaxX
          railY = clamp(Math.max(top + 16, y + height + 8), minY, bottomFloor - railH)
        }
      }
      workRail.style.left = `${railX - originX}px`
      workRail.style.top = `${railY - originY}px`
      workRail.style.transform = 'none'
    }
  }
  const statusObserver = typeof view.ResizeObserver === 'function' ? new view.ResizeObserver(() =>{  requestInputSync() }) : undefined
  statusObserver?.observe(status)
  syncSpeakingBadge = (shape: Shape | undefined = current): void => {
    const active = shape !== undefined
      && shape === current
      && shape.element.dataset.speakingFallback === 'true'
      && !status.classList.contains('is-on')
    speakingBadge.hidden = !active
    speakingBadge.classList.toggle('is-active', active)
  }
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
    if (shape === current && shape.appearance.generation === generation) {
      const sleeping = phase !== 'awake'
      if (sleeping) clearLocalWhisper()
      if (sleeping !== wasSleeping) report({ type: 'sleep-state', generation, sleeping })
    }
    console.log(`[avenlo-pet] sleep=${phase} ambient=${shape.ambient ?? 'none'}`)
  }
  const reportSleepInteraction = (shape: Shape, sleeping: boolean, startedAt: number | undefined): void => {
    if (shape !== current || shape.appearance.generation !== generation || rendererIdentity === undefined) return
    if (startedAt === undefined || shape.sleep !== (sleeping ? 'sleeping' : 'awake')) return
    report({ type: 'sleep-state', generation, sleeping, interactionId: ++sleepInteractionId, interactionStartedAt: startedAt })
  }
  const playLocalEvent = (shape: Shape, category: 'balance' | 'whisper'): void => {
    if (shape.sleep !== 'awake' || shape.motion !== undefined || shape.callSpeaking
      || shape.commands.size > 0 || shape.work.state !== 'idle') return
    const actions = shape.appearance.catalog.actions.filter(action => !shape.failedLocals.has(action.name))
    // 账户查询开始时还未知余额，内置形象采用查询动作，避免提前表达余额档位。
    const preferred = category === 'balance' ? actions.find(action => action.name === '余额-数金皱眉' && action.category === category)
      : undefined
    const action = preferred ?? chooseEvent(actions, category, shape.lastAction, Math.random)
    if (action !== undefined && !playLocal(shape, action, false)) armNext(shape)
  }

  /** 只在语音模块真实报告 speaking 时循环/轮播说话动作；离开 speaking 立即归还常态。 */
  const setCallSpeaking = (shape: Shape | undefined, speaking: boolean, level?: number): void => {
    if (shape === undefined) {
      lastSpeechLevel = 0
      status.classList.remove('is-speaking')
      livingRig.setSpeechLevel(0, false)
      stageFx.setVoicePulse(0, false)
      return
    }
    const activeSpeaking = speaking && shape.sleep === 'awake'
    status.classList.toggle('is-speaking', activeSpeaking && status.classList.contains('is-on'))
    if (activeSpeaking || bubbleTimer.isHovered() || bubbleTimer.isSpeakingHold()) {
      status.dataset.bubblePaused = 'true'
    } else {
      delete status.dataset.bubblePaused
    }
    if (!activeSpeaking) {
      lastSpeechLevel = 0
    } else if (level !== undefined && Number.isFinite(level)) {
      lastSpeechLevel = Math.max(0, Math.min(1, level))
    }
    const effectiveLevel = activeSpeaking
      ? (level !== undefined && Number.isFinite(level)
        ? Math.max(0, Math.min(1, level))
        : (lastSpeechLevel > 0 ? lastSpeechLevel : 0.24))
      : 0
    const metrics = getAnchorMetrics()
    livingRig.setSpeechLevel(effectiveLevel, activeSpeaking)
    stageFx.setVoicePulse(effectiveLevel, activeSpeaking, {
      anchorCenterX: metrics.centerX,
      anchorCenterY: metrics.centerY,
      anchorWidth: metrics.width,
      anchorHeight: metrics.height,
    })
    const hasSpeaking = shape.appearance.catalog.actions.some(action => action.role === 'speaking' && !shape.failedLocals.has(action.name))
    if (activeSpeaking) {
      voicePack.stop()
      shape.element.dataset.speaking = 'true'
      if (level !== undefined && level > 0) shape.element.style.setProperty('--pet-output-level', String(level))
      else if (level === 0) shape.element.style.removeProperty('--pet-output-level')
      else if (lastSpeechLevel === 0) shape.element.style.removeProperty('--pet-output-level')
      if (!hasSpeaking) {
        shape.element.dataset.speakingFallback = 'true'
      } else {
        delete shape.element.dataset.speakingFallback
      }
    } else {
      delete shape.element.dataset.speaking
      delete shape.element.dataset.speakingFallback
      shape.element.style.removeProperty('--pet-output-level')
    }
    syncSpeakingBadge(shape)
    if (shape === current) syncLivingRigState()
    if (shape.callSpeaking === speaking) return
    shape.callSpeaking = speaking
    if (shape === current) syncLivingRigState()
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
    lastSpeechLevel = 0
    livingRig.setSpeechLevel(0, false)
    stageFx.setVoicePulse(0, false)
    delete shape.element.dataset.speaking
    delete shape.element.dataset.speakingFallback
    shape.element.style.removeProperty('--pet-output-level')
    syncSpeakingBadge(shape)
    stopAmbient(shape)
    stopMoveOnly(shape)
    for (const commandId of shape.commands.keys()) shape.player.cancel(commandId)
  }

  let resetDock = (): void => {}
  const bind = (boundGeneration: number): void => {
    clearBindings()
    let interactive = false
    let bodyHovered = false
    let dockHovered = false
    let feedTrayHovered = false
    let feedTrayTimer: ReturnType<typeof setTimeout> | undefined
    let pttHoldTimer: ReturnType<typeof setTimeout> | undefined
    let pttActive = false
    let pttPointerId: number | undefined
    let suppressNextCallClick = false
    let headStrokeAccumPx = 0
    let headStrokeLastX: number | undefined
    let headStrokeLastAt = 0
    let headStrokeMidCueFired = false
    let lastHeadSootheUiAt = Number.NEGATIVE_INFINITY
    let keyboardFocus = true
    let composing = false
    let dockTimer: ReturnType<typeof setTimeout> | undefined
    const cancelDockTimer = (): void => { if (dockTimer !== undefined) clearTimeout(dockTimer); dockTimer = undefined }
    const cancelFeedTrayTimer = (): void => { if (feedTrayTimer !== undefined) clearTimeout(feedTrayTimer); feedTrayTimer = undefined }
    const closeFeedTray = (): void => {
      cancelFeedTrayTimer()
      feedTrayHovered = false
      feedTray.hidden = true
    }
    const endPttHold = (emitReport: boolean): void => {
      if (pttHoldTimer !== undefined) {
        clearTimeout(pttHoldTimer)
        pttHoldTimer = undefined
      }
      if (pttPointerId !== undefined && typeof call.hasPointerCapture === 'function' && call.hasPointerCapture(pttPointerId)) {
        try { call.releasePointerCapture(pttPointerId) } catch (_capErr) { /* Pointer already released. */ }
      }
      pttPointerId = undefined
      if (!pttActive) return
      pttActive = false
      dockPttActive = false
      call.classList.remove('is-ptt-active')
      if (emitReport && valid()) {
        report({ type: 'ptt-voice', generation: boundGeneration, active: false })
        if (!bubbleTimer.isInteractiveLock() && !pttFailureNoticeActive) setStatus('已松开对讲，正在处理…', 3000)
      }
    }
    let dragPointer: number | undefined
    const dragMotion = () => motionRunner.dragMotion()
    const valid = (): boolean => !disposed && generation === boundGeneration
    let syncInput = (): void => {}
    const dropCtrl = createPetDropFilesController({
      document,
      view,
      container,
      dropOverlay,
      dropBadge,
      dropAskPill,
      dropKbPill,
      dropOrganizePill,
      valid,
      isDisposed: () => disposed,
      getGeneration: () => generation,
      getBoundGeneration: () => boundGeneration,
      getPathForFile: api.getPathForFile,
      getPetName: resolvePetName,
      onDragEnterPreview: (isMedia) => {
        if (current !== undefined && current.sleep === 'awake') {
          const previewName = isMedia ? '拆礼物' : '期待开饭'
          const previewClip = findPreferredClip(current, [previewName])
          if (previewClip !== undefined) {
            cancelHostCommands(current)
            stopMoveOnly(current)
            playLocal(current, previewClip, true)
          }
        }
        if (!bubbleTimer.isInteractiveLock()) {
          setStatus(isMedia ? '哇！是图片或视频小礼物吗？松手喂给我看~' : '嗅嗅~ 是文件！松手即问、存知识库或整理到仓库~', 6000)
        }
      },
      onDragAbandoned: () => {
        if (current?.sleep === 'awake') resumeWork(current)
      },
      onDropStarted: (files, mode) => {
        const shape = current
        if (shape !== undefined && shape.appearance.generation === boundGeneration) {
          if (shape.sleep !== 'awake') {
            shape.softSleeping = false
            setSleepPhase(shape, 'awake')
          }
          if (mode !== 'organize') {
            const eatClip = findPreferredClip(shape, ['吃饭·碗饭', '吃饭团', '吃白饭'])
              ?? selectPreferredFeedingActions(shape.appearance.catalog.actions)[0]
            if (eatClip !== undefined) {
              cancelHostCommands(shape)
              stopMotion(shape)
              playLocal(shape, eatClip, false)
            }
            clearNegativeChatAffect()
            affect.onFeeding('meal')
          }
          syncFacingWithPrimarySide(shape)
          syncLivingRigState()
        }
        if (mode === 'organize') {
          voiceTranscriptPending = false
          setStatus('正在帮你收纳整理文件…', 8000)
          return
        }
        const hasGift = files.some(isGiftMediaFile)
        const droppedNames = files.map((file, idx) => file.name || `文件 ${String(idx + 1)}`)
        pushChatTurn('user', hasGift ? '拖入图片/视频' : '拖入文件', droppedNames)
        voiceTranscriptPending = false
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
          if (!disposed && generation === payload.generation) {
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
    resetDock = () => {
      cancelDockTimer()
      closeFeedTray()
      dockHovered = false
      bodyHovered = false
      dock.classList.remove('is-visible')
    }
    bindings.push(() => {
      cancelDockTimer()
      closeFeedTray()
      dropCtrl.clearDropOverlay()
      endPttHold(false)
      dock.classList.remove('is-visible')
    })
    syncInput = (): void => {
      if (!valid()) return
      syncEdgePeekSuppression()
      const holdDock = bodyHovered || dockHovered || feedTrayHovered || menu.open || !composer.hidden || !callPanel.hidden
        || pttActive || (keyboardFocus && (dock.contains(document.activeElement) || feedTray.contains(document.activeElement)))
      if (holdDock) cancelDockTimer()
      else if (dock.classList.contains('is-visible') && dockTimer === undefined) {
        dockTimer = setTimeout(() => {
          dockTimer = undefined
          if (!valid()) return
          closeFeedTray()
          dock.classList.remove('is-visible')
          syncInput()
        }, 2000)
      }
      layoutStatus()
      const statusCapturesPointer = status.classList.contains('is-on')
        && (status.classList.contains('has-actions') || status.classList.contains('is-scrollable'))
        && !status.classList.contains('is-obscured')
      // 注意：.pet-fx-stage 绝不放入 rects，保证破屏特效 100% 鼠标穿透零抢焦点。
      const rects = [dock, feedTray, composer, ...(composer.hidden || chatLog.hidden ? [] : [chatLog]),
        ...(composer.hidden || stagedFilesBar.hidden ? [] : [stagedFilesBar]),
        ...(composer.hidden ? [] : [failedInputs]), callPanel,
        ...(workRail.hidden ? [] : [workRail]),
        ...(dropCtrl.isExternalDragging() ? [dropOverlay] : []),
        ...(todoPanel ? [todoPanel.el] : []),
        ...(statusCapturesPointer ? [status] : []),
        ...actions.querySelectorAll<HTMLElement>('.pet-menu-column'),
        ...(scorePopup ? [...document.querySelectorAll<HTMLElement>('.pet-score')] : [])]
        .filter(element => !element.hidden && (element !== dock || (composer.hidden && callPanel.hidden && (dock.classList.contains('is-visible') || holdDock)))
          && (!element.classList.contains('pet-menu-column') || menu.open))
        .map(element => element.getBoundingClientRect())
        .filter(rect => rect.width > 0 && rect.height > 0)
        .map(rect => ({ x: rect.x, y: rect.y, width: rect.width, height: rect.height }))
      const measured = body.getBoundingClientRect()
      const rawBodyRect = measured.width > 0 ? { x: measured.x, y: measured.y, width: measured.width, height: measured.height }
        : { x: normalScreen.x - viewport.x + (parseFloat(body.style.left) || normalWindow.width * 0.3125),
          y: normalScreen.y - viewport.y + (parseFloat(body.style.top) || normalWindow.height * 0.25),
          width: parseFloat(body.style.width) || normalWindow.width * 0.375, height: parseFloat(body.style.height)
            || normalWindow.height * 0.5 }
      const peekAngle = edgePeekCtrl.getAngleDeg()
      const stageRect = stage.getBoundingClientRect()
      const pivotRect = stageRect.width > 0 && stageRect.height > 0
        ? { x: stageRect.x, y: stageRect.y, width: stageRect.width, height: stageRect.height }
        : { x: normalScreen.x - viewport.x, y: normalScreen.y - viewport.y, width: normalWindow.width, height: normalWindow.height }
      const bodyRect = Math.abs(peekAngle) > 0.01
        ? rotatedRegionBounds(rawBodyRect, pivotRect, peekAngle)
        : rawBodyRect
      const panelOpen = !composer.hidden || todoPanel !== undefined
      const pttHoldCapturing = pttActive || pttHoldTimer !== undefined || chipPttCapturing
      native(api.input(boundGeneration, {
        interactive: interactive || dropCtrl.isExternalDragging() || pttHoldCapturing,
        dragging: dragMotion() !== undefined,
        menuOpen: menu.open,
        ...(panelOpen ? { panelOpen } : {}),
        ...(pttHoldCapturing ? {} : { rects, body: bodyRect }),
        overlayRects: menuCtrl.getKeepAliveRects(),
      }), boundGeneration)
    }
    const closeComposer = (): void => {
      if (!composer.hidden) composing = false
      composer.hidden = true
      renderStagedFiles()
      renderChatLog()
      syncLivingRigState()
      syncInput()
    }
    closeComposerFromOverlay = closeComposer
    const closeOverlays = (): void => { composing = false; closeMenu(); closeComposer(); closeTodo() }
    const showTodo = (_shape: Shape): void => {
      closeTodo()
      closeMenu()
      closeComposer()
      todoPanel = createPetTodoPanel({
        list: () => requestTodo({ action: 'list' }),
        add: draft => requestTodo({ action: 'add', ...draft }),
        update: (id, patch, expectedUpdatedAt) => requestTodo({ action: 'update', id, patch, expectedUpdatedAt }),
        remove: (id, expectedUpdatedAt) => requestTodo({ action: 'remove', id, expectedUpdatedAt }),
      })
      anchor.append(todoPanel.el)
      const panel = todoPanel.el
      const layoutTodo = (): void => {
        if (!valid() || todoPanel?.el !== panel) return
        const anchorRect = anchor.getBoundingClientRect(), bodyRect = body.getBoundingClientRect()
        const width = panel.offsetWidth, height = panel.offsetHeight
        if (width > 0 && height > 0) {
          const x = Math.max(8, Math.min(view.innerWidth - width - 8, bodyRect.right - width))
          const above = bodyRect.top - height - 8
          const y = Math.max(8, Math.min(view.innerHeight - height - 8, above >= 8 ? above : bodyRect.bottom + 8))
          panel.style.left = `${x - anchorRect.left}px`; panel.style.top = `${y - anchorRect.top}px`
          panel.style.right = 'auto'; panel.style.bottom = 'auto'
        }
        syncInput()
      }
      if (typeof view.ResizeObserver === 'function') { todoObserver = new view.ResizeObserver(layoutTodo); todoObserver.observe(panel) }
      layoutTodo()
      void todoPanel.refresh()
        .catch(() => { /* Todo panel renders its own inline error state on refresh failure. */ })
        .finally(() => { if (valid()) syncInput() })
      syncInput()
    }
    const showChat = (draft?: string): void => {
      closeFeedTray()
      composer.hidden = false
      callPanel.hidden = true
      if (draft !== undefined && draft.trim().length > 0) {
        input.value = draft
        try { input.setSelectionRange(draft.length, draft.length) } catch (_selErr) { /* Ignore selection range error. */ }
      }
      renderStagedFiles()
      renderChatLog()
      closeMenu()
      livingRig.pulsePresence(0.85)
      syncLivingRigState()
      input.focus()
      syncInput()
    }
    openComposerFromBubble = showChat
    const toggleSleep = (shape: Shape): void => { startSleep(shape); renderActions(); closeMenu() }
    menuToggleSleep = () => { if (current !== undefined) toggleSleep(current) }
    menuShowTodo = () => { if (current !== undefined) showTodo(current) }
    menuResetHome = () => { if (current !== undefined) { returnHome(current); closeMenu() } }
    requestInputSync = syncInput
    // 前台提交包含没有命令回执的内部idle；以真实is-front切换更新命中，而非猜测加载/帧回调顺序。
    const frontObserver = new view.MutationObserver(() => { if (valid()) { updateBodyHit(); syncInput() } })
    frontObserver.observe(stage, { subtree: true, attributes: true, attributeFilter: ['class'] })
    bindings.push(() => { frontObserver.disconnect() })
    cancelTransientOverlay = () => { closeScorePopup(); closeMenu(); syncInput() }
    releaseInput = (preserveDockDelay) => {
      const pointerId = dragPointer
      dragPointer = undefined
      endPttHold(true)
      dropCtrl.clearDropOverlay()
      closeFeedTray()
      if (current?.motion?.kind === 'drag') stopMotion(current)
      interactive = false
      statusHovered = false
      bodyHovered = false
      dockHovered = false
      syncBubbleHover()
      hoverPillVisible = false
      syncStatusPill()
      keyboardFocus = false
      if (!preserveDockDelay) { cancelDockTimer(); dock.classList.remove('is-visible') }
      closeScorePopup()
      if (preserveDockDelay) closeMenu()
      else closeOverlays()
      menuCtrl.clearStackOnly()
      if (pointerId !== undefined && typeof body.hasPointerCapture === 'function'
        && body.hasPointerCapture(pointerId)) body.releasePointerCapture(pointerId)
      if (preserveDockDelay) syncInput()
      else native(api.input(boundGeneration, { interactive: false, dragging: false, menuOpen: false }), boundGeneration)
    }
    let lastApproachPulseAt = Number.NEGATIVE_INFINITY
    syncBubbleHover = (): void => {
      const hoveredAny = statusHovered || bodyHovered || dockHovered
      if (hoveredAny) {
        bubbleTimer.setHovered(true, false)
        status.dataset.bubblePaused = 'true'
      } else {
        bubbleTimer.setHovered(false, status.classList.contains('is-on'))
        if (bubbleTimer.isSpeakingHold() || current?.callSpeaking === true) {
          status.dataset.bubblePaused = 'true'
        } else {
          delete status.dataset.bubblePaused
        }
      }
    }
    on(body, 'pointerenter', () => {
      if (valid()) {
        const wasHovered = bodyHovered
        bodyHovered = true
        hoverPillVisible = true
        dock.classList.add('is-visible')
        interactive = true
        if (!wasHovered && current?.sleep === 'awake' && current.motion === undefined) {
          const nowApproach = Date.now()
          if (nowApproach - lastApproachPulseAt >= 6_000) {
            const longAway = lastApproachPulseAt > 0 && nowApproach - lastApproachPulseAt >= 30_000
            lastApproachPulseAt = nowApproach
            livingRig.pulsePresence(0.95)
            if (longAway && !isCompanionSilent()) {
              const metrics = getAnchorMetrics()
              stageFx.pulseMoodEmote('sparkle', metrics.centerX + metrics.width * 0.18, Math.max(18, metrics.centerY - metrics.height * 0.34))
            }
          }
        }
        syncBubbleHover()
        syncStatusPill()
        syncInput()
      }
    })
    on(body, 'pointerleave', () => {
      if (valid()) {
        bodyHovered = false
        hoverPillVisible = dockHovered
        syncBubbleHover()
        syncStatusPill()
        if (dragMotion() === undefined) { interactive = false; syncInput() }
      }
    })
    on(dock, 'pointerenter', () => {
      if (valid()) {
        dockHovered = true
        hoverPillVisible = true
        dock.classList.add('is-visible')
        interactive = true
        syncBubbleHover()
        syncStatusPill()
        syncInput()
      }
    })
    on(dock, 'pointerleave', () => {
      if (valid()) {
        dockHovered = false
        hoverPillVisible = bodyHovered
        syncBubbleHover()
        syncStatusPill()
        if (dragMotion() === undefined) interactive = false
        syncInput()
      }
    })
    on(status, 'pointerdown', (event) => { event.stopPropagation() })
    on(status, 'click', (event) => { event.stopPropagation() })
    on(status, 'pointerenter', () => {
      if (!valid()) return
      statusHovered = true
      syncBubbleHover()
      if (status.classList.contains('has-actions') || status.classList.contains('is-scrollable')) {
        interactive = true
        syncInput()
      }
    })
    on(status, 'pointerleave', () => {
      if (!valid()) return
      statusHovered = false
      syncBubbleHover()
      if (dragMotion() === undefined && !bodyHovered && !dockHovered && !menu.open) {
        interactive = false
        syncInput()
      }
    })
    on(document, 'pointerdown', () => { if (valid()) { keyboardFocus = false; syncInput() } })
    on(document, 'keydown', (event) => {
      if (valid() && event instanceof view.KeyboardEvent && event.key === 'Tab') {
        keyboardFocus = true
        if (dock.contains(document.activeElement)) dock.classList.add('is-visible')
        syncInput()
      }
    })
    on(dock, 'focusin', () => { if (valid()) { if (keyboardFocus) dock.classList.add('is-visible'); syncInput() } })
    on(dock, 'focusout', () => { if (valid()) queueMicrotask(() => { if (valid()) syncInput() }) })
    on(dock, 'transitionend', () => { if (valid()) syncInput() })
    on(status, 'transitionend', () => { if (valid()) requestInputSync() })
    on(menu, 'pointerenter', () => { if (valid()) { interactive = true; syncInput() } })
    on(menu, 'pointerleave', () => { if (valid() && dragMotion() === undefined) { interactive = false; syncInput() } })
    on(menu, 'toggle', () => { if (valid()) syncInput() })
    on(menu, 'pointerdown', (event) => { event.stopPropagation() })
    on(menu, 'click', (event) => { event.stopPropagation() })
    on(view, 'resize', () => { if (valid()) { layoutMenu(); syncInput() } })
    on(stage, 'loadeddata', () => { view.requestAnimationFrame(() => { if (valid()) { updateBodyHit(); syncInput() } }) }, true)
    on(body, 'contextmenu', (event) => {
      if (!valid()) return
      event.preventDefault()
      const shape = current
      if (shape?.motion?.kind === 'drag') return
      if (shape) stopMotion(shape)
      closeComposer()
      interactive = true
      menuCtrl.openAt(event instanceof view.MouseEvent ? event.clientY : undefined)
      syncInput()
    })
    const isComposerEditing = (): boolean => !composer.hidden && (
      composing
      || input.value.trim().length > 0
      || stagedFiles.length > 0
      || view.document.activeElement === input
    )
    on(document, 'pointerdown', (event) => {
      if (!valid()) return
      // 右键用于重开菜单，不应先关闭再以已展开的窗口尺寸重算，否则宠物会被放大。
      if (event instanceof view.MouseEvent && event.button !== 0) return
      const target = event.target
      if (menu.open) {
        if (!(target instanceof view.Node) || !menu.contains(target)) closeMenu()
      }
      if (composing) return
      if (todoPanel !== undefined && (!(target instanceof view.Node) || !todoPanel.el.contains(target))) {
        closeTodo()
        syncInput()
      }
      const pressedPetBody = target instanceof view.Node && body.contains(target)
      if (!composer.hidden && !(pressedPetBody && isComposerEditing()) && (!(target instanceof view.Node)
        || (!composerStack.contains(target) && !(target instanceof view.Element && target.closest('[data-pet-chat]') !== null)))) {
        closeComposer()
        syncInput()
      }
    })
    on(document, 'compositionstart', (event) => {
      const target = event.target
      if (target instanceof view.Node && (composer.contains(target) || todoPanel?.el.contains(target))) composing = true
    })
    on(document, 'compositionend', () => { composing = false })
    on(document, 'keydown', (event) => {
      if (!valid() || !(event instanceof view.KeyboardEvent) || event.defaultPrevented || event.isComposing || composing) return
      if (event.key === 'Escape') {
        if (!menu.open && composer.hidden && todoPanel === undefined) return
        closeOverlays()
        syncInput()
        return
      }
      if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target instanceof view.Element ? event.target
        : event.target instanceof view.Node ? event.target.parentElement : null
      if (target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return
      const shape = current
      if (shape === undefined || shape.disposed || shape.appearance.generation !== boundGeneration
        || container.hidden || (!bodyHovered && !menu.open) || shape.motion?.kind === 'drag') return
      const key = event.key.toLowerCase()
      if (key !== 'd' && key !== 'l' && key !== 'z') return
      if (key === 'z' && !shape.appearance.catalog.actions.some(action => action.pool === 'sleep')) return
      event.preventDefault()
      stopMotion(shape)
      if (key === 'd') showTodo(shape)
      else if (key === 'l') showChat()
      else toggleSleep(shape)
    })
    on(view, 'mouseleave', () => {
      if (!valid()) return
      livingRig.setCursorTarget(0, 0)
      stageFx.setGazeHighlight(null)
      if (menu.open) { closeMenu(); syncInput() }
    })
    const finishDrag = (shape: Shape, cancelled: boolean): void => {
      motionRunner.finishDrag(shape, cancelled, () => { dragPointer = undefined })
    }
    on(body, 'pointerdown', (event) => {
      if (!valid() || !(event instanceof view.MouseEvent) || event.button !== 0) return
      const shape = current
      if (shape === undefined) return
      // 点身体时先收起菜单与待办；仅在非输入态时关闭聊天框，避免拖动/微碰身体销毁正在输入的草稿。
      if (menu.open) { closeMenu(); syncInput() }
      if (todoPanel !== undefined) { closeTodo(); syncInput() }
      if (!composer.hidden && !isComposerEditing()) { closeComposer(); syncInput() }
      // 接住飞行中的宠物：按下瞬间按速度/体型计分，先弹 +N 与粒子；本次 click 不再播音效或点击动作。
      const flight = shape.motion?.kind === 'flight' ? shape.motion : undefined
      scorePressFired = flight !== undefined
      if (flight !== undefined && !event.ctrlKey && !event.metaKey) {
        const speed = Math.hypot(flight.vx, flight.vy)
        if (speed >= SCORE_MIN_SPEED) {
          scorePressFired = true
          const box = bodyBox(shape)
          const score = clickScore(speed, box.width)
          closeScorePopup()
          spawnScoreBurst(event.clientX, event.clientY)
          const areas = workAreas()
          const centerX = normalScreen.x + normalWindow.width / 2
          const centerY = normalScreen.y + normalWindow.height / 2
          const areaIndex = indexAtPoint(areas, centerX, centerY)
          const area = requireItem(areas[areaIndex >= 0 ? areaIndex : nearestIndex(areas, centerX, centerY)])
          scorePopup = mountScorePopup({
            x: event.clientX, y: event.clientY, score, speed, size: box.width,
            clamp: { x: Math.max(0, area.x - viewport.x), y: Math.max(0, area.y - viewport.y),
              width: Math.min(viewport.width, area.x + area.width - viewport.x) - Math.max(0, area.x - viewport.x),
              height: Math.min(viewport.height, area.y + area.height - viewport.y) - Math.max(0, area.y - viewport.y) },
            onClose: () => { scorePopup = undefined; requestInputSync() },
          })
          console.log(`[avenlo-pet] catch score=${score} speed=${Math.round(speed)} size=${Math.round(box.width)}`)
        }
      }
      // 飞行中抓取：先定格在当前落点，再从窗口实时位置开始拖拽。
      motionRunner.beginDragPress(shape, event, (id) => { dragPointer = id })
      interactive = true
      syncInput()
    })
    const resetCursorStillnessTimer = (): void => {
      if (cursorStillnessTimer !== undefined) clearTimeout(cursorStillnessTimer)
      cursorStillnessTimer = setTimeout(() => {
        cursorStillnessTimer = undefined
        if (!valid()) return
        livingRig.setCursorTarget(0, 0)
        stageFx.setGazeHighlight(null)
      }, 4000)
    }
    const syncPointerGaze = (event: Event): void => {
      if (!valid() || !(event instanceof view.MouseEvent) || event.buttons !== 0) return
      lastLocalMouseMoveAt = performance.now()
      const shape = current
      if (
        shape === undefined
        || shape.disposed
        || shape.appearance.generation !== boundGeneration
        || shape.sleep !== 'awake'
        || shape.motion !== undefined
        || container.hidden
        || document.hidden
        || container.dataset.panicHidden === 'true'
      ) {
        return
      }
      const metrics = getAnchorMetrics()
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
      const shape = current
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
      const shape = current
      if (shape === undefined) return
      finishDrag(shape, false)
    }
    const cancelRelease = (): void => {
      if (!valid()) return
      const shape = current
      if (shape === undefined) return
      finishDrag(shape, true)
    }
    on(view, 'pointerup', release)
    on(view, 'pointercancel', cancelRelease)
    on(body, 'lostpointercapture', cancelRelease)
    on(view, 'blur', () => {
      bubbleView.finishActivePtt(true)
      endPttHold(true)
      cancelRelease()
      releaseInput(true)
    })
    on(document, 'visibilitychange', () => {
      if (document.hidden) {
        voicePack.stop()
        stopBubbleSpeechSfx()
        bubbleView.finishActivePtt(true)
        endPttHold(true)
        stageFx.clearNow()
        failReminder()
        if (visibleReminder !== undefined) setStatus('')
        clearLocalWhisper()
        cancelRelease()
        releaseInput()
      }
      syncEdgePeekSuppression()
      syncLivingRigState()
      report({ type: 'visibility-state', generation: boundGeneration, visible: !document.hidden && !container.hidden })
    })
    const isLateOrNapNow = (shape: Shape): boolean => {
      if (shape.companionState?.resting === 'nap' || shape.companionState?.resting === 'sleep') return true
      if ((shape.companionState?.vitals?.sleepiness ?? 0) >= 0.68) return true
      const hour = new Date().getHours()
      return hour >= 23 || hour < 6
    }
    const maybeReportGesture = (kind: PetGestureKind, forceSootheBypass = false): void => {
      const now = Date.now()
      const minGap = forceSootheBypass ? 4500 : 30_000
      const lastAt = lastGestureReportedAt.get(kind) ?? Number.NEGATIVE_INFINITY
      if (now - lastAt < minGap) return
      lastGestureReportedAt.set(kind, now)
      report({ type: 'gesture', generation: boundGeneration, kind, gestureId: ++gestureSeq })
    }
    // 头顶慢滑顺毛（无需按下拖拽，轻柔悬停抚摸即触发 petting / soothe 哄好闭环）
    on(body, 'pointermove', (event) => {
      if (!valid() || !(event instanceof view.MouseEvent) || event.buttons !== 0) {
        headStrokeLastX = undefined
        headStrokeAccumPx = 0
        headStrokeMidCueFired = false
        return
      }
      const shape = current
      if (
        shape === undefined
        || shape.appearance.generation !== boundGeneration
        || shape.sleep !== 'awake'
        || shape.motion !== undefined
        || affect.snapshot().phase === 'tail-slap'
      ) {
        headStrokeLastX = undefined
        headStrokeAccumPx = 0
        headStrokeMidCueFired = false
        return
      }
      const rect = body.getBoundingClientRect()
      if (rect.height <= 0 || rect.width <= 0) return
      const relY = (event.clientY - rect.top) / rect.height
      if (relY < 0 || relY > 0.36) {
        headStrokeLastX = undefined
        headStrokeAccumPx = 0
        headStrokeMidCueFired = false
        return
      }
      const now = performance.now()
      if (headStrokeLastX === undefined || now - headStrokeLastAt > 550) {
        headStrokeLastX = event.clientX
        headStrokeLastAt = now
        headStrokeAccumPx = 0
        headStrokeMidCueFired = false
        return
      }
      const dtSec = Math.max(0.004, (now - headStrokeLastAt) / 1000)
      const dx = Math.abs(event.clientX - headStrokeLastX)
      const speed = dx / dtSec
      headStrokeLastX = event.clientX
      headStrokeLastAt = now
      if (speed < 20 || speed > 820) {
        if (speed > 820) {
          headStrokeAccumPx = 0
          headStrokeMidCueFired = false
        }
        return
      }
      headStrokeAccumPx += dx
      if (headStrokeAccumPx >= 35 && headStrokeAccumPx < 85 && !headStrokeMidCueFired) {
        headStrokeMidCueFired = true
        livingRig.pulsePresence(0.45)
        if (!isCompanionSilent()) {
          stageFx.pulseMoodEmote('sparkle', event.clientX, Math.max(18, event.clientY - 14))
        }
      }
      const nowWall = Date.now()
      if (headStrokeAccumPx >= 85 && nowWall - lastHeadSootheUiAt >= 4500) {
        headStrokeAccumPx = 0
        headStrokeMidCueFired = false
        lastHeadSootheUiAt = nowWall
        awakeClickTimes.length = 0
        clearNegativeChatAffect()
        const wasUpset = affect.isUpset()
        const gestureKind: PetGestureKind = wasUpset ? 'soothe' : 'petting'
        const reaction = affect.onGesture(gestureKind)
        playTactileSound('purr')
        voicePack.play('pet')
        cancelHostCommands(shape)
        stopMoveOnly(shape)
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
          if (!applyAffectReaction(shape, patchedReaction, event.clientX, event.clientY)) {
            const fallback = chooseClick(shape.appearance.catalog.actions, Math.random, choreography.recentNames())
            if (fallback !== undefined) playLocal(shape, fallback, false)
          }
        } else if (!applyAffectReaction(shape, reaction, event.clientX, event.clientY)) {
          const fallback = chooseClick(shape.appearance.catalog.actions, Math.random, choreography.recentNames())
          if (fallback !== undefined) playLocal(shape, fallback, false)
        }
        maybeReportGesture(gestureKind, wasUpset)
      }
    })
    on(body, 'click', (event) => {
      if (!valid() || !(event instanceof view.MouseEvent)) return
      const shape = current
      if (shape === undefined || shape.appearance.generation !== boundGeneration) return
      if (scorePressFired) {
        scorePressFired = false
        return
      }
      if ((shape.justDraggedUntil > 0 && performance.now() <= shape.justDraggedUntil) || shape.motion?.kind === 'drag') return
      if (edgePeekCtrl.isActive() && edgePeekCtrl.onClick()) {
        return
      }
      unlockAudioOnGesture()
      tactileReactions.maybeBargeInSpeaking(shape.callSpeaking, callRequested, boundGeneration, report)
      cancelHostCommands(shape)
      stopMotion(shape)
      if (shape.sleep !== 'awake') {
        startSquash(shape)
        if (shape.softSleeping) {
          shape.softSleeping = false
          delete shape.sleepInteractionStartedAt
          setSleepPhase(shape, 'awake')
          voicePack.play('wake')
          const groggyReaction = affect.onSoftSleepWakePoke()
          if (!applyAffectReaction(shape, groggyReaction, event.clientX, event.clientY)) {
            const reaction = chooseClick(shape.appearance.catalog.actions, Math.random, choreography.recentNames())
            if (reaction) playLocal(shape, reaction, false)
            else resumeWork(shape)
          }
          return
        }
        if (shape.sleep === 'starting') {
          setSleepPhase(shape, 'awake')
          voicePack.play('wake')
          const reaction = chooseClick(shape.appearance.catalog.actions, Math.random, choreography.recentNames())
          if (reaction) playLocal(shape, reaction, false)
          else resumeWork(shape)
        } else wake(shape)
        return
      }
      startSquash(shape)
      const nowClick = Date.now()
      const hasRichAffectClips = shape.appearance.catalog.actions.some(
        action => action.name === '点击回应-傲娇生气' || action.name === '用鲸鱼尾巴拍打地面' || action.name === '点击回应-挠痒咯咯笑',
      )
      // 肚皮区域轻点 -> tickle 挠痒咯咯笑（常态与背身赌气哄好期间均可用，不计入连戳惹毛计数）
      const rect = body.getBoundingClientRect()
      const relY = rect.height > 0 ? (event.clientY - rect.top) / rect.height : -1
      const currentAffectPhase = affect.snapshot().phase
      if (hasRichAffectClips && (!affect.isUpset() || currentAffectPhase === 'sulking') && relY >= 0.52 && relY <= 0.88) {
        const tickleReaction = affect.onGesture('tickle')
        if (currentAffectPhase === 'sulking' && tickleReaction.state.phase === 'normal') {
          awakeClickTimes.length = 0
          clearNegativeChatAffect()
        }
        playTactileSound('tickle')
        voicePack.play('tap')
        if (!applyAffectReaction(shape, tickleReaction, event.clientX, event.clientY)) {
          const fallback = chooseClick(shape.appearance.catalog.actions, Math.random, choreography.recentNames())
          if (fallback) playLocal(shape, fallback, false)
          else resumeWork(shape)
        }
        maybeReportGesture('tickle')
        return
      }

      while (awakeClickTimes.length > 0 && nowClick - (awakeClickTimes[0] ?? 0) > 4000) {
        awakeClickTimes.shift()
      }
      awakeClickTimes.push(nowClick)

      // 4s 内连戳 >= 4 次或已处于惹毛/赌气态：走四阶惹毛升级状态机（消除双四连击死区，第 4 下直达 L1 warn）
      if ((awakeClickTimes.length >= 4 || affect.isUpset()) && hasRichAffectClips) {
        const lateOrNap = isLateOrNapNow(shape)
        let pokeReaction: PetAffectReaction | undefined
        if (!affect.isUpset()) {
          const missing = Math.max(0, awakeClickTimes.length - 1 - affect.snapshot().pokeCountInWindow)
          for (let i = 0; i < missing; i += 1) {
            const stepReaction = affect.onPoke({ lateOrNap })
            if (stepReaction.triggerTailSlapFx || affect.isUpset()) {
              pokeReaction = stepReaction
              break
            }
          }
        }
        pokeReaction ??= affect.onPoke({ lateOrNap })
        if (!pokeReaction.triggerTailSlapFx) voicePack.play('tap')
        if (!applyAffectReaction(shape, pokeReaction, event.clientX, event.clientY)) {
          const fallback = chooseClick(shape.appearance.catalog.actions, Math.random, choreography.recentNames())
          if (fallback) playLocal(shape, fallback, false)
          else resumeWork(shape)
        }
        if (!pokeReaction.triggerTailSlapFx && pokeReaction.state.phase !== 'sulking') {
          maybeReportGesture('poke')
        }
        return
      }

      // 头顶区域轻点（未达连戳惹毛阈值）：专属轻拍摸头回应，区别于普通身体点戳
      const isGentleHeadPat = !affect.isUpset() && relY >= 0 && relY <= 0.34 && awakeClickTimes.length < 3
      if (isGentleHeadPat) playTactileSound('pat')
      const reaction = isGentleHeadPat && hasRichAffectClips
        ? (tactileReactions.chooseHeadStrokeClip(
          shape.appearance.catalog.actions,
          ['点击回应-害羞惊讶', '点击回应-开心跃动'],
          choreography.recentNames(),
          shape.failedLocals,
          shape.facing,
        ) ?? chooseClick(shape.appearance.catalog.actions, Math.random, choreography.recentNames()))
        : chooseClick(shape.appearance.catalog.actions, Math.random, choreography.recentNames())
      if (reaction) playLocal(shape, reaction, false)
      else resumeWork(shape)
      const tactileContext = {
        hour: new Date().getHours(),
        energy: companionState?.mood?.energy,
        warmth: companionState?.mood?.warmth,
        hunger: companionState?.vitals?.hunger,
        sleepiness: companionState?.vitals?.sleepiness,
        anger: companionState?.anger,
        resting: companionState?.resting,
      }
      const lastPettingReported = lastGestureReportedAt.get('petting') ?? Number.NEGATIVE_INFINITY
      if (awakeClickTimes.length === 3 && nowClick - lastPettingReported >= 30_000) {
        lastGestureReportedAt.set('petting', nowClick)
        clearNegativeChatAffect()
        playTactileSound('purr')
        voicePack.play('pet')
        const pettingLine = tactileReactions.nextPettingLine(tactileContext)
        spawnPettingPulse(event.clientX, event.clientY)
        if (!bubbleTimer.isInteractiveLock()) {
          setStatus(pettingLine, 4000)
        }
        report({ type: 'gesture', generation: boundGeneration, kind: 'petting', gestureId: ++gestureSeq })
      } else {
        voicePack.play(isGentleHeadPat ? 'pet' : 'tap')
        const tapLine = shape.work.state !== 'idle'
          ? tactileReactions.nextBusyTapLine(nowClick, bubbleTimer.isInteractiveLock(), shape.work.task)
          : isGentleHeadPat
            ? tactileReactions.nextHeadPatLine(nowClick, bubbleTimer.isInteractiveLock(), tactileContext)
            : tactileReactions.nextTapLine(nowClick, bubbleTimer.isInteractiveLock(), tactileContext)
        if (tapLine !== undefined) {
          spawnPettingPulse(event.clientX, event.clientY)
          setStatus(tapLine, computeBubbleTtlMs(tapLine, false))
        }
      }
    })
    menuCtrl.bind(on, boundGeneration)
    const startVoiceCall = (): void => {
      if (!valid()) return
      voicePack.stop()
      closeComposer()
      closeMenu()
      callRequested = true
      callPanel.hidden = false
      composer.hidden = true
      renderChatLog()
      callState.textContent = '正在接通…'
      setStatus('正在接通语音…', 8000)
      report({ type: 'call-request', generation: boundGeneration, requestId: view.crypto.randomUUID() })
      syncInput()
    }
    const hangupVoiceCall = (): void => {
      if (!valid()) return
      closeMenu()
      callState.textContent = '正在挂断…'
      report({ type: 'call-control', generation: boundGeneration, action: 'hangup' })
      syncInput()
    }
    menuToggleCall = () => {
      if (callRequested) hangupVoiceCall()
      else startVoiceCall()
    }
    on(stop, 'click', () => {
      if (!valid()) return
      unlockAudioOnGesture()
      if (current) stopActions(current)
      report({ type: 'stop-request', generation: boundGeneration })
      closeMenu()
    })
    on(hide, 'click', () => { if (valid()) { unlockAudioOnGesture(); clearLocalWhisper(); releaseInput(); report({ type: 'hide-request',
      generation: boundGeneration }) } })
    on(chat, 'click', () => {
      if (!valid()) return
      unlockAudioOnGesture()
      interactive = true
      closeMenu()
      closeFeedTray()
      const opened = chatOverlay.toggleComposer()
      callPanel.hidden = true
      renderStagedFiles()
      syncLivingRigState()
      if (opened) {
        livingRig.pulsePresence(0.85)
        input.focus()
      }
      syncInput()
    })
    // 语音按钮：短按开关通话，长按 (>=220ms) 按住对讲 PTT（松手/丢捕获立即释放闭麦）
    on(call, 'pointerdown', (event) => {
      if (!valid() || !(event instanceof view.MouseEvent) || event.button !== 0) return
      unlockAudioOnGesture()
      tactileReactions.maybeBargeInSpeaking(current?.callSpeaking === true, callRequested, boundGeneration, report)
      suppressNextCallClick = false
      const pointerId = 'pointerId' in event && typeof event.pointerId === 'number' ? event.pointerId : undefined
      if (pointerId !== undefined && typeof call.setPointerCapture === 'function') {
        try {
          call.setPointerCapture(pointerId)
          pttPointerId = pointerId
        } catch (_capErr) { /* Synthetic event without active pointer. */ }
      }
      if (pttHoldTimer !== undefined) clearTimeout(pttHoldTimer)
      pttHoldTimer = setTimeout(() => {
        pttHoldTimer = undefined
        if (!valid()) return
        pttActive = true
        dockPttActive = true
        pttFailureNoticeActive = false
        suppressNextCallClick = true
        call.classList.add('is-ptt-active')
        closeMenu()
        closeFeedTray()
        setStatus('正在按住对讲，松开即发送…', 30_000)
        report({ type: 'ptt-voice', generation: boundGeneration, active: true })
        syncInput()
      }, 220)
      syncInput()
    })
    on(call, 'pointerup', () => { endPttHold(true); syncInput() })
    on(call, 'pointercancel', () => { endPttHold(true); syncInput() })
    on(call, 'lostpointercapture', () => { endPttHold(true); syncInput() })
    on(call, 'click', () => {
      if (!valid()) return
      unlockAudioOnGesture()
      if (pttHoldTimer !== undefined) {
        clearTimeout(pttHoldTimer)
        pttHoldTimer = undefined
      }
      if (suppressNextCallClick) {
        suppressNextCallClick = false
        return
      }
      if (callRequested) hangupVoiceCall()
      else startVoiceCall()
    })

    // Hover Dock「喂食」：支持悬停/点击展开三格小食盘（碗饭 / 冰西瓜 / Token）；单食谱精简目录直接触发投喂
    const scheduleCloseFeedTray = (): void => {
      cancelFeedTrayTimer()
      feedTrayTimer = setTimeout(() => {
        feedTrayTimer = undefined
        if (!feedTrayHovered && valid()) {
          feedTray.hidden = true
          syncEdgePeekSuppression()
          syncInput()
        }
      }, 300)
    }
    on(dockFeed, 'pointerenter', () => {
      if (!valid() || current === undefined || current.sleep !== 'awake') return
      if (!hasMultiTreatCatalog(current.appearance.catalog.actions)) return
      cancelFeedTrayTimer()
      feedTray.hidden = false
      syncEdgePeekSuppression()
      syncInput()
    })
    on(dockFeed, 'pointerleave', () => {
      if (!valid() || feedTray.hidden) return
      scheduleCloseFeedTray()
    })
    on(feedTray, 'pointerenter', () => {
      if (!valid()) return
      cancelFeedTrayTimer()
      feedTrayHovered = true
      interactive = true
      syncInput()
    })
    on(feedTray, 'pointerleave', () => {
      if (!valid()) return
      feedTrayHovered = false
      if (dragMotion() === undefined && !bodyHovered && !dockHovered) interactive = false
      scheduleCloseFeedTray()
      syncInput()
    })
    const performTreatFeeding = (treat: PetFeedingTreat, originX = 0, originY = 0): void => {
      if (!valid() || current === undefined || current.appearance.generation !== boundGeneration || current.sleep !== 'awake') return
      closeMenu()
      closeFeedTray()
      awakeClickTimes.length = 0
      clearNegativeChatAffect()
      const feedReaction = affect.onFeeding(treat)
      playTactileSound('crunch')
      voicePack.play('feed')
      if (feedReaction.heartPulse) spawnPettingPulse(originX, originY)
      const feedMetrics = getAnchorMetrics()
      const fromX = originX > 0 ? originX : feedMetrics.centerX - feedMetrics.width * 0.25
      const fromY = originY > 0 ? originY : feedMetrics.centerY + feedMetrics.height * 0.25
      stageFx.triggerTreatFlyIn(treat, fromX, fromY, feedMetrics.centerX, feedMetrics.centerY - feedMetrics.height * 0.06)
      stageFx.pulseMoodEmote('sparkle', feedMetrics.centerX + feedMetrics.width * 0.2, Math.max(18, feedMetrics.centerY - feedMetrics.height * 0.28))
      if (feedReaction.bubbleText !== undefined && !bubbleTimer.isInteractiveLock()) {
        setStatus(feedReaction.bubbleText, 4500)
      }
      syncFacingWithPrimarySide(current)
      syncLivingRigState()
      pendingFollowUpAction = feedReaction.followUpAction
      const candidates = selectFeedingActionsForTreat(current.appearance.catalog.actions, treat)
        .filter(action => !current?.failedLocals.has(action.name))
      const chosen = candidates[0]
      stopMotion(current)
      cancelHostCommands(current)
      const playedChosen = chosen !== undefined && playLocal(current, chosen, false)
      if (!playedChosen) {
        const fallbackNames = chosen === undefined
          ? feedReaction.preferredActions
          : feedReaction.preferredActions.filter(name => name !== chosen.name)
        const fallback = findPreferredClip(current, fallbackNames)
        if (fallback === undefined || !playLocal(current, fallback, false)) {
          pendingFollowUpAction = undefined
        }
      }
      report({ type: 'feeding', generation: boundGeneration, treat })
      syncInput()
    }
    on(dockFeed, 'click', (event) => {
      if (!valid() || current === undefined || current.appearance.generation !== boundGeneration || current.sleep !== 'awake') return
      unlockAudioOnGesture()
      if (hasMultiTreatCatalog(current.appearance.catalog.actions)) {
        cancelFeedTrayTimer()
        feedTray.hidden = !feedTray.hidden
        closeMenu()
        syncEdgePeekSuppression()
        syncInput()
        return
      }
      const preferred = selectPreferredFeedingActions(current.appearance.catalog.actions)
        .find(action => !current?.failedLocals.has(action.name))
      if (preferred === undefined) return
      const mouseEv = event instanceof view.MouseEvent ? event : undefined
      performTreatFeeding('meal', mouseEv?.clientX ?? 0, mouseEv?.clientY ?? 0)
    })
    on(feedTray, 'click', (event) => {
      if (!valid() || !(event.target instanceof view.HTMLElement)) return
      const btn = event.target.closest<HTMLButtonElement>('[data-pet-feed-treat]')
      const treat = btn?.dataset.petFeedTreat
      if (treat !== 'meal' && treat !== 'drink' && treat !== 'token') return
      unlockAudioOnGesture()
      const mouseEv = event instanceof view.MouseEvent ? event : undefined
      performTreatFeeding(treat, mouseEv?.clientX ?? 0, mouseEv?.clientY ?? 0)
    })

    dropCtrl.bind(on)
    on(dockTalk, 'click', () => {
      if (!valid() || current === undefined || current.appearance.generation !== boundGeneration || current.sleep !== 'awake') return
      unlockAudioOnGesture()
      closeMenu()
      closeFeedTray()
      if (!bubbleTimer.isInteractiveLock()) setStatus('我想想跟你说什么好…', 5000)
      report({ type: 'bubble-action', generation: boundGeneration, actionId: 'spark-chat' })
    })
    on(dockSleep, 'click', () => {
      if (!valid() || current === undefined || current.appearance.generation !== boundGeneration) return
      unlockAudioOnGesture()
      const goingToSleep = current.sleep === 'awake'
      toggleSleep(current)
      if (!bubbleTimer.isInteractiveLock()) {
        setStatus(goingToSleep ? '先眯一会儿，有事随时戳醒我～' : '伸个大懒腰～精神回来啦！', 3000)
      }
      syncInput()
    })
    on(dockAction, 'click', () => {
      if (!valid() || current === undefined || current.appearance.generation !== boundGeneration || current.sleep !== 'awake') return
      unlockAudioOnGesture()
      const stationary = current.appearance.catalog.actions.filter(
        action => action.role === 'action'
          && action.pool !== 'sleep'
          && action.pool !== 'drag'
          && action.pool !== 'move'
          && action.pool !== 'turn'
          && !current?.failedLocals.has(action.name),
      )
      const mirrorSafe = stationary.filter(action => current?.facing === 'left' || action.noMirror !== true)
      const candidates = mirrorSafe.length > 0 ? mirrorSafe : stationary
      if (candidates.length === 0) return
      const recent = new Set(choreography.recentNames())
      const filtered = candidates.filter(action => !recent.has(action.name))
      const pool = filtered.length > 0 ? filtered : candidates
      const picked = pool[Math.min(pool.length - 1, Math.floor(Math.random() * pool.length))]
      if (picked === undefined) return
      closeMenu()
      cancelHostCommands(current)
      stopMotion(current)
      if (!playLocal(current, picked, false)) resumeWork(current)
      else {
        const cue = tactileReactions.describeActionReaction(picked.name)
        const metrics = getAnchorMetrics()
        stageFx.pulseMoodEmote(cue.emote, metrics.centerX + metrics.width * 0.22, Math.max(18, metrics.centerY - metrics.height * 0.3))
        if (!bubbleTimer.isInteractiveLock()) {
          setStatus(cue.line, 3000)
        }
      }
    })
    on(hangup, 'click', () => {
      unlockAudioOnGesture()
      hangupVoiceCall()
    })
    on(mute, 'click', () => {
      if (!valid()) return
      unlockAudioOnGesture()
      report({ type: 'call-control', generation: boundGeneration, action: 'mute' })
    })
    on(interrupt, 'click', () => {
      if (!valid()) return
      unlockAudioOnGesture()
      callState.textContent = '正在打断…'
      report({ type: 'call-control', generation: boundGeneration, action: 'interrupt' })
    })
    on(plus, 'click', (event) => {
      event.stopPropagation()
      if (!valid()) return
      filePicker.click()
    })
    on(filePicker, 'change', () => {
      if (!valid()) return
      const picked = Array.from(filePicker.files ?? [])
      filePicker.value = ''
      if (picked.length === 0) return
      const existingNames = new Set(stagedFiles.map(file => `${file.name}:${String(file.size)}`))
      for (const file of picked) {
        if (stagedFiles.length >= 8) break
        const key = `${file.name}:${String(file.size)}`
        if (existingNames.has(key)) continue
        existingNames.add(key)
        stagedFiles.push(file)
      }
      renderStagedFiles()
      input.focus()
      syncInput()
    })
    on(stagedFilesBar, 'pointerdown', (event) => { event.stopPropagation() })
    on(stagedFilesBar, 'click', (event) => {
      event.stopPropagation()
      if (!valid() || !(event.target instanceof view.HTMLElement)) return
      const removeIdxRaw = event.target.closest<HTMLButtonElement>('[data-pet-remove-staged]')?.dataset.petRemoveStaged
      if (removeIdxRaw !== undefined) {
        const idx = Number(removeIdxRaw)
        if (Number.isInteger(idx) && idx >= 0 && idx < stagedFiles.length) {
          stagedFiles.splice(idx, 1)
          renderStagedFiles()
          syncInput()
        }
        return
      }
      const nextMode = event.target.closest<HTMLButtonElement>('[data-pet-staged-mode]')?.dataset.petStagedMode
      if (nextMode === 'ask' || nextMode === 'kb' || nextMode === 'organize') {
        stagedFileMode = nextMode
        renderStagedFiles()
        syncInput()
      }
    })
    on(input, 'input', () => {
      if (pendingInput !== undefined && input.value !== pendingInput.text) pendingInput = undefined
    })
    on(failedInputs, 'click', (event) => {
      if (!valid() || !(event.target instanceof view.HTMLElement)) return
      const removeId = event.target.closest<HTMLButtonElement>('[data-pet-remove-input]')?.dataset.petRemoveInput
      if (removeId !== undefined) {
        if (chatInputs.get(removeId)?.failed) {
          const removed = chatInputs.get(removeId)
          if (removed?.timer !== undefined) clearTimeout(removed.timer)
          chatInputs.delete(removeId)
          if (pendingInput?.requestId === removeId) pendingInput = undefined
          renderFailedInputs()
        }
        return
      }
      const requestId = event.target.closest<HTMLButtonElement>('[data-pet-recover-input]')?.dataset.petRecoverInput
      const item = requestId === undefined ? undefined : chatInputs.get(requestId)
      if (requestId === undefined || item === undefined || !item.failed) return
      if (input.value !== '') { setStatus('请先发送或清空当前草稿，再恢复失败消息。', 6000); return }
      pendingInput = { text: item.text, requestId }
      input.value = item.text
      input.focus()
    })
    on(composer, 'submit', (event) => {
      event.preventDefault()
      if (!valid() || composing) return
      const text = input.value.trim()
      if (text.length > 4096 || (text.length > 0 && hasControlCharacter(text))) {
        setStatus('消息须为 1–4096 个字符。', 6000)
        return
      }
      if (stagedFiles.length > 0) {
        unlockAudioOnGesture()
        const filesToSend = stagedFiles.slice(0, 8)
        const selectedMode = stagedFileMode
        const fileNames = filesToSend.map((file, idx) => file.name || `文件 ${String(idx + 1)}`)
        clearStagedFiles()
        input.value = ''
        if (selectedMode === 'organize') {
          voiceTranscriptPending = false
          chatOverlay.setPending(false)
          syncLivingRigState()
          syncInput()
          setStatus('正在帮你收纳整理文件…', 6000)
          void (async () => {
            const extracted = await extractPetFilesPayload(filesToSend, document, view, api.getPathForFile, 'organize')
            if (isDisposed() || generation !== boundGeneration) return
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
              if (!disposed && generation === boundGeneration) {
                setStatus('附带文件整理发送失败，请检查文件是否可读后重试~', 6000)
                syncInput()
              }
            })
          })()
          return
        }
        pushChatTurn(
          'user',
          text || (selectedMode === 'kb' ? '存入知识库' : '帮我看看这些文件'),
          fileNames,
        )
        voiceTranscriptPending = false
        chatOverlay.setPending(true)
        syncLivingRigState()
        syncInput()
        const shape = current
        if (shape !== undefined && shape.appearance.generation === boundGeneration) {
          if (shape.sleep !== 'awake') {
            shape.softSleeping = false
            setSleepPhase(shape, 'awake')
          }
          const eatClip = findPreferredClip(shape, ['吃饭·碗饭', '吃饭团', '吃白饭'])
            ?? selectPreferredFeedingActions(shape.appearance.catalog.actions)[0]
          if (eatClip !== undefined) {
            cancelHostCommands(shape)
            stopMotion(shape)
            playLocal(shape, eatClip, false)
          }
        }
        const hasGift = filesToSend.some(isGiftMediaFile)
        setStatus(hasGift ? '嗷呜~ 正在抽帧品尝你附带的画面…' : '嗷呜~ 正在阅读你附带的文件…', 8000)
        void (async () => {
          const extracted = await extractPetFilesPayload(filesToSend, document, view, api.getPathForFile, selectedMode)
          if (isDisposed() || generation !== boundGeneration) return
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
            if (!disposed && generation === boundGeneration) {
              chatOverlay.setPending(false)
              setStatus('附带文件发送失败，请检查文件是否可读后重试~', 6000)
              syncInput()
            }
          })
        })()
        return
      }
      if (!text) { setStatus('消息须为 1–4096 个字符。', 6000); return }
      unlockAudioOnGesture()
      // 同一文本的重试沿用 requestId；Host 已记录过该身份时不会重复 followup。
      const requestId = pendingInput?.text === text ? pendingInput.requestId : view.crypto.randomUUID()
      if (!chatInputs.has(requestId) && chatInputs.size >= 20) {
        setStatus('待处理消息已满，请先处理发送失败的消息。', 6000); return
      }
      const previous = chatInputs.get(requestId)
      if (previous !== undefined && previous.attempts.size >= 128) {
        setStatus('此消息重试次数已达上限，请处理未确认消息。', 6000); return
      }
      if (previous?.timer !== undefined) clearTimeout(previous.timer)
      pendingInput = { text, requestId }
      const attemptId = view.crypto.randomUUID()
      const item = { text, failed: false, unconfirmed: false, attemptId,
        attempts: new Set([...(previous?.attempts ?? []), attemptId]), timer: undefined as ReturnType<typeof setTimeout> | undefined }
      chatInputs.set(requestId, item)
      const markUnconfirmed = (): void => {
        if (!valid() || chatInputs.get(requestId) !== item || item.failed) return
        if (item.timer !== undefined) clearTimeout(item.timer)
        item.timer = undefined
        item.failed = true
        item.unconfirmed = true
        renderFailedInputs()
        setStatus('发送未确认，可在聊天中恢复或移除。', 6000)
        if (pendingInput?.requestId === requestId && input.value === '') {
          composer.hidden = false
          renderStagedFiles()
          renderChatLog()
          syncLivingRigState()
          input.value = item.text
          input.focus()
          requestInputSync()
        }
      }
      item.timer = setTimeout(markUnconfirmed, 120_000)
      renderFailedInputs()
      pushChatTurn('user', text)
      voiceTranscriptPending = false
      chatOverlay.setPending(true)
      setStatus('正在想…', 8000)
      if (
        current !== undefined
        && current.appearance.generation === boundGeneration
        && current.sleep === 'awake'
        && current.motion === undefined
        && !current.callSpeaking
        && current.commands.size === 0
      ) {
        const thinkClip = choreography.chooseNoticeCueClip(
          current.appearance.catalog.actions,
          current.failedLocals,
          current.facing,
          'think',
          companionState,
          Date.now(),
        )
        if (thinkClip !== undefined) playLocal(current, thinkClip, false)
        const submitMetrics = getAnchorMetrics()
        stageFx.pulseMoodEmote('note', submitMetrics.centerX + submitMetrics.width * 0.18, Math.max(18, submitMetrics.centerY - submitMetrics.height * 0.32))
      }
      void api.report({ type: 'input-request', generation: boundGeneration, text, requestId, attemptId }).catch(() => {
        markUnconfirmed()
      })
      input.value = ''
      composer.hidden = true
      renderStagedFiles()
      renderChatLog()
      syncLivingRigState()
      syncInput()
    })
  }

  const initialize = (next: number, layout?: PetDesktopLayout, identity?: PetRendererIdentity): void => {
    if (next > generation) incoming = undefined
    if (disposed || !Number.isSafeInteger(next) || next < generation) return
    if (next === generation) {
      if (identity !== undefined && rendererIdentity !== undefined
        && (identity.petId !== rendererIdentity.petId || identity.ownerEpoch !== rendererIdentity.ownerEpoch)) return
      rendererIdentity ??= identity
      if (layout) applyLayout(layout)
      return
    }
    failReminder()
    if (visibleReminder !== undefined) setStatus('')
    closeTodo()
    clearLocalWhisper()
    seenAutomaticWhispers.clear()
    clearChatInputs()
    clearStagedFiles()
    pendingInput = undefined
    voiceTranscriptPending = false
    chatOverlay.setPending(false)
    renderFailedInputs()
    workRailCtrl.clear()
    lastGestureReportedAt.clear()
    awakeClickTimes.length = 0
    if (sleepEmoteTimer !== undefined) {
      clearInterval(sleepEmoteTimer)
      sleepEmoteTimer = undefined
    }
    motionRunner.clearTimers()
    choreography.reset()
    tactileReactions.reset()
    pendingFollowUpAction = undefined
    clearTailRush(current)
    stageFx.clearNow()
    closeScorePopup()
    clearHeartPulses()
    clearAffectAndGazeTimers()
    taskGuard = { activeTaskId: undefined, priority: undefined }
    windowSupervisorEnabled = false
    delete container.dataset.petWindowSupervisor
    edgePeekCtrl.setEnabled(false)
    stage.style.transform = ''
    rendererIdentity = identity
    bubbleView.finishActivePtt(false)
    bubbleView.cancelPendingHold()
    setChipPttCapturing(false)
    dockPttActive = false
    pttFailureNoticeActive = false
    clearBindings()
    generation = next
    clearIdlePreview()
    callRequested = false
    callPanel.hidden = true
    if (layout) applyLayout(layout)
    const previousCandidate = candidate
    candidate = undefined
    destroy(previousCandidate)
    if (current) {
      clearShapeTimers(current)
      for (const commandId of current.commands.keys()) current.player.cancel(commandId)
      current.commands.clear()
      current.ambient = undefined
      current.ambientIdle = undefined
    }
    bind(next)
    renderActions()
  }

  const playerReceipt = (shape: Shape, receipt: PetPlayerReceipt): void => {
    if (disposed || generation !== shape.appearance.generation) return
    if (receipt.status === 'playing' && shape === current) { updateBodyHit(); requestInputSync() }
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
    if (!command
      || receipt.appearanceId !== command.appearanceId
      || receipt.appearanceVersion !== command.appearanceVersion
      || receipt.appearanceRevision !== command.identity.appearanceRevision
      || receipt.rendererGeneration !== command.identity.rendererGeneration
      || receipt.name !== command.name) return
    if (receipt.status !== 'playing') {
      shape.commands.delete(receipt.commandId)
      syncEdgePeekSuppression()
    }
    report({
      type: 'receipt',
      generation,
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

  const prepare = async (appearance: PetDesktopAppearance, blobs?: readonly Blob[], previewOnly = false): Promise<void> => {
    if (disposed || appearance.generation !== generation) return
    if (previewOnly) {
      if (container.hidden || current !== undefined || candidate !== undefined || incoming !== undefined
        || idlePreview !== undefined) return
    } else {
      destroy(candidate)
      candidate = undefined
      const preview = idlePreview?.appearance
      if (preview !== undefined && (preview.requestId !== appearance.requestId || preview.appearanceId !== appearance.appearanceId
        || preview.appearanceVersion !== appearance.appearanceVersion || preview.appearanceRevision !== appearance.appearanceRevision)) {
        clearIdlePreview()
      }
    }
    const pendingShape = () => previewOnly ? idlePreview : candidate
    let shape: Shape | undefined
    try {
      const element = document.createElement('div')
      element.className = 'pet-shape'
      element.dataset.petShape = 'candidate'
      const front = document.createElement('video')
      const back = document.createElement('video')
      front.className = back.className = 'pet-video'
      const squashLayer = document.createElement('div')
      squashLayer.className = 'pet-squash'
      squashLayer.append(front, back)
      element.append(squashLayer)
      const player = factory({
        front,
        back,
        rendererGeneration: appearance.generation,
        loadTimeoutMs: options.loadTimeoutMs,
        onReceipt: (receipt) => { if (shape) playerReceipt(shape, receipt) },
        onDiagnostic: (diagnostic) => {
          console.error(`[avenlo-pet] stage=${diagnostic.stage} reason=${diagnostic.reason}`)
          if (shape === current) setStatus('桌宠画面恢复失败，请重新选择形象。', 6000)
        },
      })
      shape = {
        appearance, player, element, squashLayer, commands: new Map(), prepared: false, disposed: false,
        facing: 'left', sleep: 'awake', flipFacingOnEnd: false,
        lastAction: undefined, ambient: undefined, ambientIdle: undefined, timer: undefined, motion: undefined, motionFrame: undefined,
        lastPressAt: 0, justDraggedUntil: 0, squashAnimation: undefined, callSpeaking: false, callAmbient: undefined,
        failedLocals: new Set(), sleepTransition: false,
        ...(companionState === undefined ? {} : { companionState }),
        behavior: { ...behavior, switches: { ...behavior.switches } },
        work: { state: 'idle', task: null, local: undefined },
      }
      if (previewOnly) idlePreview = shape
      else candidate = shape
      stage.append(element)
      if (idlePreview === undefined) setStatus(labels.preparing)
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
      if (!documentActive() || generation !== appearance.generation || pendingShape() !== shape) { destroy(shape); return }
      shape.prepared = true
      if (previewOnly) {
        element.dataset.petShape = 'preview'
        setStatus('')
        return
      }
      setStatus('形象已准备，等待保存确认。')
      report({ type: 'prepared', generation, requestId: appearance.requestId, appearanceRevision: appearance.appearanceRevision, ok: true })
    } catch (_error) {
      const stillPending = pendingShape() === shape
      destroy(shape)
      if (!stillPending || !documentActive() || generation !== appearance.generation) return
      if (previewOnly) {
        idlePreview = undefined
        console.warn('pet: installed idle preview did not decode')
        return
      }
      candidate = undefined
      setStatus(labels.prepareFailed, 7000)
      report({
        type: 'prepared',
        generation,
        requestId: appearance.requestId,
        appearanceRevision: appearance.appearanceRevision,
        ok: false,
        reason: 'media-prepare-failed',
      })
    }
  }

  const decide = (message: Extract<PetDesktopMessage, { type: 'activate' | 'discard' }>): void => {
    const selected = candidate
    if (!selected
      || selected.disposed
      || message.generation !== generation
      || selected.appearance.generation !== message.generation
      || selected.appearance.requestId !== message.requestId
      || selected.appearance.appearanceRevision !== message.appearanceRevision) return
    if (message.type === 'discard') {
      candidate = undefined
      destroy(selected)
      setStatus(current ? '已保留原形象。' : labels.waiting)
      return
    }
    if (!selected.prepared) return
    const outgoing = current
    resetDock()
    clearLocalWhisper()
    workRailCtrl.clear()
    candidate = undefined
    selected.element.dataset.petShape = 'current'
    current = selected
    clearIdlePreview()
    updateBodyHit()
    requestInputSync()
    container.dataset.petSleepPhase = selected.sleep
    destroy(outgoing)
    syncSpeakingBadge(selected)
    syncLivingRigState()
    setStatus('')
    renderActions()
    armNext(selected)
    report({ type: 'activated', generation, requestId: message.requestId, appearanceRevision: message.appearanceRevision })
    report({ type: 'sleep-state', generation, sleeping: selected.sleep !== 'awake' })
    report({ type: 'visibility-state', generation, visible: !document.hidden && !container.hidden })
  }

  const execute = (command: PetDesktopCommand): void => {
    if (disposed || command.generation !== generation) return
    if (command.kind === 'speaking') {
      if (command.speaking) {
        voicePack.stop()
        stopBubbleSpeechSfx()
      }
      setCallSpeaking(current, command.speaking, command.level)
      const caption = command.caption
      const hasCaption = caption !== undefined
      if (command.speaking && caption?.text !== undefined) {
        setStatus(caption.text, 60_000)
        statusCaption = caption.id
        bubbleTimer.onSpeakingChanged(true, true, status.classList.contains('is-on'))
      } else if (hasCaption && !command.speaking && statusCaption === caption.id) {
        bubbleTimer.onSpeakingChanged(false, true, status.classList.contains('is-on'))
      } else if (!hasCaption || (!command.speaking && bubbleTimer.isSpeakingHold())) {
        bubbleTimer.onSpeakingChanged(command.speaking, false, status.classList.contains('is-on'))
      }
      if (bubbleTimer.isHovered() || bubbleTimer.isSpeakingHold() || current?.callSpeaking === true) {
        status.dataset.bubblePaused = 'true'
      } else {
        delete status.dataset.bubblePaused
      }
      return
    }
    if (command.kind === 'soft-sleep') {
      if (command.sleeping) stopBubbleSpeechSfx()
      if (current) {
        if (command.sleeping) startSoftSleep(current)
        else endSoftSleep(current)
      }
      return
    }
    if (command.kind === 'panic-hide') {
      if (command.hidden) {
        voicePack.stop()
        stopBubbleSpeechSfx()
      }
      stageFx.setSuppressed({ panicHidden: command.hidden })
      if (command.hidden) {
        clearTailRush(current)
        container.dataset.panicHidden = 'true'
      } else {
        delete container.dataset.panicHidden
      }
      syncEdgePeekSuppression()
      syncLivingRigState()
      return
    }
    if (command.kind === 'walk-to') {
      const shape = current
      if (shape === undefined || shape.disposed || shape.appearance.generation !== generation) return
      if (shape.sleep !== 'awake' || container.hidden || container.dataset.panicHidden === 'true') return
      const incomingPriority = command.priority ?? 'background'
      if (shape.motion?.kind === 'drag' || shape.motion?.kind === 'flight') return
      if (taskGuard.priority === 'foreground' && incomingPriority === 'background') return
      if (incomingPriority === 'background' && (menu.open || !composer.hidden || !callPanel.hidden)) return
      if (incomingPriority === 'foreground' && taskGuard.priority === 'background') {
        stopMoveOnly(shape)
      }
      edgePeekCtrl.exit(false)
      cancelHostCommands(shape)
      const taskId = command.taskId ?? `walk-${String(Date.now())}`
      taskGuard = { activeTaskId: taskId, priority: incomingPriority }
      syncEdgePeekSuppression()
      const started = motionRunner.startWalkTo(shape, {
        x: command.x,
        y: command.y,
        ...(command.clip === undefined ? {} : { clip: command.clip }),
        ...(command.returnAfterMs === undefined ? {} : { returnAfterMs: command.returnAfterMs }),
        taskId,
        priority: incomingPriority,
        onStartClip: () => {
          const clip = resolveWalkClip(shape, command.clip)
          if (clip !== undefined && playLocal(shape, clip, true)) {
            return shape.ambient
          }
          return undefined
        },
        onArrive: () => {
          if (command.returnAfterMs === undefined || command.returnAfterMs <= 0) {
            if (taskGuard.activeTaskId === taskId) {
              taskGuard = { activeTaskId: undefined, priority: undefined }
            }
            syncEdgePeekSuppression()
            evaluateEdgePeekAtRest()
          }
        },
        onReturn: () => {
          if (taskGuard.activeTaskId === taskId) {
            taskGuard = { activeTaskId: undefined, priority: undefined }
          }
          syncEdgePeekSuppression()
          evaluateEdgePeekAtRest()
        },
        onCancel: () => {
          if (taskGuard.activeTaskId === taskId) {
            taskGuard = { activeTaskId: undefined, priority: undefined }
          }
          syncEdgePeekSuppression()
        },
      })
      if (!started && taskGuard.activeTaskId === taskId) {
        taskGuard = { activeTaskId: undefined, priority: undefined }
        syncEdgePeekSuppression()
      }
      return
    }
    if (command.kind === 'edge-peek') {
      edgePeekCtrl.setEnabled(command.enabled, command.side)
      if (command.enabled) evaluateEdgePeekAtRest()
      else stage.style.transform = ''
      return
    }
    if (command.kind === 'window-supervisor') {
      windowSupervisorEnabled = command.enabled
      container.dataset.petWindowSupervisor = String(command.enabled)
      void windowSupervisorEnabled
      return
    }
    if (command.kind === 'companion-state') {
      const previous = companionState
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
      companionState = nextState
      if (nextPetName !== previous?.petName) {
        if (dropOverlay.hidden) dropBadge.textContent = `松手投喂给${resolvePetName()}`
        renderChatLog()
      }
      affect.syncCompanion(nextState)
      stageFx.setSuppressed({
        fullscreenSuppressed: nextState.fullscreenSuppressed === true,
        silent: isCompanionSilent(nextState),
      })
      if (nextState.fullscreenSuppressed === true || isCompanionSilent(nextState)) {
        voicePack.stop()
        stopBubbleSpeechSfx()
      }
      syncEdgePeekSuppression()
      if (current) {
        current.companionState = nextState
        syncFacingWithPrimarySide(current)
        if (
          choreography.shouldRefreshIdleOnCompanionChange(previous, nextState)
          && current.sleep === 'awake'
          && current.ambientIdle !== undefined
          && !current.callSpeaking
          && current.motion === undefined
          && current.work.state === 'idle'
          && current.commands.size === 0
        ) {
          const shape = current
          clearSchedule(shape)
          shape.timer = setTimeout(() => { shape.timer = undefined; scheduleNext(shape) }, 450)
        }
      }
      syncLivingRigState()
      return
    }
    if (command.kind === 'chat-affect') {
      lastChatAffectMood = command.mood
      if (command.mood === 'neutral') {
        clearChatAffectGrace()
      } else {
        clearChatAffectGrace()
        chatAffectGraceUntil = Date.now() + CHAT_AFFECT_GRACE_MS
      }
      if (lastChatAffectTimer !== undefined) clearTimeout(lastChatAffectTimer)
      lastChatAffectTimer = command.mood === 'neutral'
        ? undefined
        : setTimeout(() => {
          lastChatAffectTimer = undefined
          if (disposed) return
          lastChatAffectMood = undefined
          syncLivingRigState()
        }, 25_000)
      const reaction = affect.onChatAffect(command.mood, command.intensity)
      if (
        current !== undefined
        && current.appearance.generation === generation
        && current.sleep === 'awake'
        && current.motion === undefined
        && !current.callSpeaking
        && !(current.ambient !== undefined && !current.ambientIdle)
        && current.commands.size === 0
        && container.dataset.panicHidden !== 'true'
        && !container.hidden
        && !document.hidden
      ) {
        const metrics = getAnchorMetrics()
        const fxX = metrics.centerX + metrics.width * 0.2
        const fxY = Math.max(18, metrics.centerY - metrics.height * 0.3)
        if (command.mood === 'angry' || command.mood === 'tsundere') stageFx.pulseMoodEmote('sweat', fxX, fxY)
        else if (command.mood === 'happy' || command.mood === 'curious' || command.mood === 'shy') {
          stageFx.pulseMoodEmote('sparkle', fxX, fxY)
        }
        if (!applyAffectReaction(current, reaction)) {
          const available = current.appearance.catalog.actions.filter(action => !current?.failedLocals.has(action.name))
          const mapped = chooseChatAffectAction(available, command.mood, command.intensity, current.lastAction, Math.random, current.facing)
          if (mapped !== undefined && !playLocal(current, mapped, false)) {
            armNext(current)
          }
        }
      } else {
        reportSulkingIfEntered(current)
        syncLivingRigState()
      }
      return
    }
    if (command.kind === 'work') {
      if (current) applyWork(current, command.state, command.task ?? null, command.sessions)
      return
    }
    if (command.kind === 'behavior') {
      behavior = { frequency: command.frequency, physics: command.physics, switches: { ...command.switches }, fixed: command.fixed,
        ...(command.home === undefined ? {} : { home: { ...command.home } }) }
      if (current) {
        current.behavior = { ...behavior, switches: { ...behavior.switches } }
        if (command.fixed && current.motion?.kind === 'move') stopMoveOnly(current)
      }
      if (!command.switches.clickSound) {
        voicePack.stop()
        stopBubbleSpeechSfx()
      }
      return
    }
    if (command.kind === 'stop') {
      if (current?.appearance.generation === generation && current.commands.has(command.commandId)) current.player.cancel(command.commandId)
      return
    }
    const fail = (reason: string): void => {
      report({ type: 'receipt', generation, report: { ...command.identity, status: 'failed', reason } })
    }
    if (command.identity.rendererGeneration !== generation
      || !current
      || current.appearance.generation !== generation
      || current.appearance.appearanceId !== command.appearanceId
      || current.appearance.appearanceVersion !== command.appearanceVersion
      || current.appearance.appearanceRevision !== command.identity.appearanceRevision) { fail('stale-appearance'); return }
    if (current.commands.has(command.identity.commandId)) return
    if (current.sleep !== 'awake') { fail('sleeping'); return }
    // 用户再次选择动作时立即替换当前动作；旧命令仍按身份收到 cancelled 回执。
    for (const running of current.commands.keys()) current.player.cancel(running)
    current.commands.clear()
    clearSchedule(current); stopAmbient(current); stopMotion(current)
    current.commands.set(command.identity.commandId, command)
    syncEdgePeekSuppression()
    const result = current.player.play({
      commandId: command.identity.commandId,
      appearanceId: command.appearanceId,
      appearanceVersion: command.appearanceVersion,
      appearanceRevision: command.identity.appearanceRevision,
      rendererGeneration: command.identity.rendererGeneration,
      name: command.name,
    })
    if (!result.accepted) {
      const code = reasonCode(result.reason)
      current.commands.delete(command.identity.commandId)
      fail(code)
      setStatus(`动作未执行：${describePlayRejectReason(code)}`, 6000)
      resumeWork(current)
    } else { stopAmbient(current); stopMotion(current); container.dataset.petAction = command.name }
  }

  const receive = (message: PetDesktopMessage): void => {
    if (disposed) return
    switch (message.type) {
      case 'init': initialize(message.generation, message.layout, message.identity); break
      case 'layout': if (message.generation === generation) applyLayout(message.layout); break
      case 'displays': {
        displays = message.displays
        if (edgePeekCtrl.isActive()) {
          edgePeekCtrl.exit(false)
        }
        if (current?.motion !== undefined) {
          if (current.motion.kind === 'move' || current.motion.kind === 'walk-to') {
            stopMotion(current)
            const box = bodyBox(current)
            const areas = workAreas()
            if (areas.length > 0) {
              const centerX = normalScreen.x + box.offsetX + box.width / 2
              const centerY = normalScreen.y + box.offsetY + box.height / 2
              if (indexAtPoint(areas, centerX, centerY) < 0) {
                const target = requireItem(areas[nearestIndex(areas, centerX, centerY)])
                const bounds = throwBoundsIn(target, box.width, 0, box.height)
                const clampedX = Math.max(bounds.minX, Math.min(normalScreen.x + box.offsetX, bounds.maxX)) - box.offsetX
                const clampedY = Math.max(bounds.minY, Math.min(normalScreen.y + box.offsetY, bounds.maxY)) - box.offsetY
                moveWindow(current, clampedX, clampedY, normalWindow.width, normalWindow.height)
              }
            }
          } else if (current.motion.kind === 'flight') {
            const motion = current.motion
            const space = motionSpace(motion.body)
            if (space.bounds.length === 0) {
              stopMotion(current)
            } else {
              if (motion.lockScreen >= 0 && motion.lockScreen >= space.bounds.length) {
                motion.lockScreen = current.behavior.switches.lockScreen
                  ? Math.max(0, Math.min(screenOfBox(space, motion.x, motion.y), space.bounds.length - 1))
                  : -1
              }
              const targetIdx = motion.lockScreen >= 0
                ? motion.lockScreen
                : screenOfBox(space, motion.x, motion.y)
              const panelIdx = indexAtPoint(space.panels, motion.x + motion.body.width / 2, motion.y + motion.body.height / 2)
              const needsClamp = motion.lockScreen >= 0
                ? panelIdx !== motion.lockScreen
                : panelIdx < 0
              if (needsClamp) {
                const targetBounds = requireItem(space.bounds[targetIdx])
                const clampedX = Math.max(targetBounds.minX, Math.min(motion.x, targetBounds.maxX))
                const clampedY = Math.max(targetBounds.minY, Math.min(motion.y, targetBounds.maxY))
                if (clampedX !== motion.x) motion.vx = 0
                if (clampedY !== motion.y) motion.vy = 0
                motion.x = clampedX
                motion.y = clampedY
                moveWindow(current, motion.x - motion.body.offsetX, motion.y - motion.body.offsetY, motion.width, motion.height)
              }
            }
          }
        }
        layoutMenu()
        evaluateEdgePeekAtRest()
        requestInputSync()
        break
      }
      case 'overlay-cancel': cancelTransientOverlay(); break
      case 'cursor-gaze': {
        if (
          message.generation !== generation
          || current === undefined
          || current.disposed
          || current.sleep !== 'awake'
          || current.motion !== undefined
          || container.hidden
          || document.hidden
          || container.dataset.panicHidden === 'true'
          || !Number.isFinite(message.nx)
          || !Number.isFinite(message.ny)
        ) {
          break
        }
        if (performance.now() - lastLocalMouseMoveAt < 150) break
        const rawNx = Math.max(-1, Math.min(1, message.nx))
        const rawNy = Math.max(-1, Math.min(1, message.ny))
        const mag = Math.hypot(rawNx, rawNy)
        const falloff = mag > 0.65 ? (0.65 + (mag - 0.65) * 0.55) / mag : 1
        const nx = Math.max(-1, Math.min(1, rawNx * falloff))
        const ny = Math.max(-1, Math.min(1, rawNy * falloff))
        livingRig.setCursorTarget(nx, ny)
        const metrics = getAnchorMetrics()
        stageFx.setGazeHighlight({
          anchorCenterX: metrics.centerX,
          anchorCenterY: metrics.centerY,
          anchorWidth: metrics.width,
          anchorHeight: metrics.height,
          nx,
          ny,
        })
        if (cursorStillnessTimer !== undefined) clearTimeout(cursorStillnessTimer)
        cursorStillnessTimer = setTimeout(() => {
          cursorStillnessTimer = undefined
          if (disposed || generation !== message.generation) return
          livingRig.setCursorTarget(0, 0)
          stageFx.setGazeHighlight(null)
        }, 4000)
        break
      }
      case 'appearance-preview': void prepare(message.appearance, undefined, true); break
      case 'appearance': void prepare(message.appearance); break
      case 'appearance-begin':
        if (message.appearance.generation === generation) {
          incoming = { appearance: message.appearance, assets: [], blobs: [], pendingLoads: [] }
        }
        break
      case 'appearance-asset':
        if (incoming && incoming.appearance.generation === message.generation && incoming.appearance.requestId === message.requestId
          && incoming.appearance.appearanceRevision === message.appearanceRevision) {
          const asset = message.asset
          if (typeof asset.assetUrl === 'string' && asset.assetUrl.length > 0) {
            const targetIncoming = incoming
            const assetUrl = asset.assetUrl
            const loadTask = (async () => {
              try {
                const response = await view.fetch(assetUrl, { cache: 'no-store' })
                if (!response.ok) throw new Error(`pet asset status ${String(response.status)}`)
                const buffer = await response.arrayBuffer()
                if (buffer.byteLength === 0) throw new Error('empty pet asset')
                if (
                  isDisposed()
                  || incoming !== targetIncoming
                  || incoming.appearance.generation !== message.generation
                  || incoming.appearance.requestId !== message.requestId
                  || incoming.appearance.appearanceRevision !== message.appearanceRevision
                ) {
                  return
                }
                incoming.blobs.push(new Blob([buffer], { type: asset.mime }))
                incoming.assets.push({ ...asset, dataBase64: '' })
                report({
                  type: 'asset-ack',
                  generation: message.generation,
                  requestId: message.requestId,
                  appearanceRevision: message.appearanceRevision,
                  name: asset.name,
                })
              } catch {
                if (isDisposed() || incoming !== targetIncoming) return
                incoming = undefined
                setStatus(labels.prepareFailed, 7000)
              }
            })()
            incoming.pendingLoads.push(loadTask)
          } else {
            const bytes = asset.bytes instanceof Uint8Array
              ? new Uint8Array(asset.bytes)
              : Uint8Array.from(atob(asset.dataBase64), character => character.charCodeAt(0))
            incoming.blobs.push(new Blob([bytes], { type: asset.mime }))
            incoming.assets.push({ ...asset, dataBase64: '' })
            report({
              type: 'asset-ack',
              generation: message.generation,
              requestId: message.requestId,
              appearanceRevision: message.appearanceRevision,
              name: asset.name,
            })
          }
        }
        break
      case 'appearance-finish':
        if (incoming && !incoming.finishing && incoming.appearance.generation === message.generation
          && incoming.appearance.requestId === message.requestId
          && incoming.appearance.appearanceRevision === message.appearanceRevision) {
          const completed = incoming
          if (completed.pendingLoads.length === 0) {
            incoming = undefined
            void prepare({ ...completed.appearance, assets: completed.assets }, completed.blobs)
          } else {
            completed.finishing = true
            void Promise.all(completed.pendingLoads).then(() => {
              const stillValid = !disposed
                && incoming === completed
                && generation === message.generation
                && completed.appearance.requestId === message.requestId
                && completed.appearance.appearanceRevision === message.appearanceRevision
              if (incoming === completed) incoming = undefined
              if (stillValid && completed.blobs.length === completed.assets.length && completed.blobs.length > 0) {
                void prepare({ ...completed.appearance, assets: completed.assets }, completed.blobs)
              }
            }).catch(() => {
              if (incoming === completed) incoming = undefined
              if (!disposed) setStatus(labels.prepareFailed, 7000)
            })
          }
        }
        break
      case 'appearance-abort':
        if (incoming && incoming.appearance.generation === message.generation && incoming.appearance.requestId === message.requestId
          && incoming.appearance.appearanceRevision === message.appearanceRevision) incoming = undefined
        break
      case 'activate':
      case 'discard': decide(message); break
      case 'command': execute(message.command); break
      case 'notice': {
        if (message.reminder !== undefined) {
          const identity = message.identity, request = message.reminder
          if (message.generation !== generation || identity === undefined || rendererIdentity === undefined
            || identity.petId !== rendererIdentity.petId || identity.ownerEpoch !== rendererIdentity.ownerEpoch) break
          if (request.action === 'cancel') {
            if (pendingReminder?.id === request.requestId || visibleReminder === request.requestId) { pendingReminder = undefined; setStatus('') }
            break
          }
          const shape = current
          if (Date.now() >= request.expiresAt || pendingReminder || !shape || shape.appearance.generation !== generation || shape.sleep !== 'awake'
            || container.hidden || document.hidden || menu.open || !composer.hidden || !callPanel.hidden || todoPanel !== undefined
            || status.classList.contains('is-on')) {
            report({ type: 'reminder-receipt', generation, requestId: request.requestId, displayed: false })
            break
          }
          const pending = { id: request.requestId, generation }; pendingReminder = pending
          setStatus(message.text, 10_000)
          visibleReminder = request.requestId
          view.requestAnimationFrame(() => view.requestAnimationFrame(() => {
            if (pendingReminder !== pending || disposed) return
            const visible = generation === pending.generation && current === shape && shape.sleep === 'awake'
              && Date.now() < request.expiresAt && !container.hidden && !document.hidden && !menu.open
              && composer.hidden && callPanel.hidden && todoPanel === undefined
              && status.classList.contains('is-on') && !status.classList.contains('is-obscured') && status.textContent === message.text
            pendingReminder = undefined
            report({ type: 'reminder-receipt', generation: pending.generation, requestId: pending.id, displayed: visible })
          }))
          break
        }
        if (message.todo !== undefined) {
          const identity = message.identity, result = message.todo, pending = todoPending.get(result.requestId)
          if (message.generation !== generation || identity === undefined || rendererIdentity === undefined
            || identity.petId !== rendererIdentity.petId || identity.ownerEpoch !== rendererIdentity.ownerEpoch
            || pending === undefined || pending.generation !== generation) break
          todoPending.delete(result.requestId); clearTimeout(pending.timer)
          if (result.ok) pending.resolve(result.items ?? [])
          else pending.reject(new Error(result.error))
          requestInputSync()
          break
        }
        if (message.generation !== generation) break
        if (message.whisper !== undefined) {
          const { identity, whisper } = message
          const request = pendingWhisper, shape = current
          if (rendererIdentity === undefined || identity === undefined || identity.petId !== rendererIdentity.petId
            || identity.ownerEpoch !== rendererIdentity.ownerEpoch) break
          const automatic = whisper.state === 'result' && whisper.automatic === true
          let ttl = 6000
          if (whisper.state === 'result') {
            const now = Date.now(), remaining = whisper.expiresAt - now
            if (!Number.isSafeInteger(whisper.expiresAt) || remaining <= 0) break
            if (automatic) {
              for (const [id, expiry] of seenAutomaticWhispers) if (expiry <= now) seenAutomaticWhispers.delete(id)
              if (seenAutomaticWhispers.has(whisper.requestId)) break
              seenAutomaticWhispers.set(whisper.requestId, whisper.expiresAt)
            }
            ttl = Math.min(ttl, remaining)
          }
          if (shape === undefined || shape.appearance.generation !== generation || shape.sleep !== 'awake'
            || container.hidden || document.hidden) break
          if (automatic ? request !== undefined : request?.requestId !== whisper.requestId || request.generation !== generation) break
          const whisperImageName = whisper.state === 'result' ? (message.imageName ?? request?.imageName) : undefined
          const image = whisperImageName !== undefined
            ? PET_MEMES.find(item => item.name === whisperImageName)?.url : undefined
          if (!automatic) clearLocalWhisper()
          setWhisperStatus(
            message.text.slice(0, 256),
            ttl,
            image,
            message.capsule === undefined ? undefined : { capsule: message.capsule },
          )
          if (whisper.state === 'result') playLocalEvent(shape, 'whisper')
          break
        }
        if (message.call !== undefined) {
          if (voiceTranscriptPending) {
            voiceTranscriptPending = false
            chatOverlay.setPending(false)
          }
          const shape = current
          const activeCallNotice = message.call !== 'ended' && message.call !== 'failed'
          const wasRequested = callRequested
          if (activeCallNotice) {
            voicePack.stop()
            callRequested = true
            if (!wasRequested) {
              composer.hidden = true
              renderStagedFiles()
              renderChatLog()
              syncLivingRigState()
            }
          }
          callPanel.hidden = !activeCallNotice || (wasRequested && !composer.hidden)
          callState.textContent = message.text
          setCallSpeaking(shape, message.call === 'speaking')
          if (message.muted !== undefined) presentMute(message.muted)
          if (!activeCallNotice) {
            callRequested = false
            presentMute(false)
          }
          if (menu.open && wasRequested !== callRequested) renderActions()
          if (message.call === 'failed' && (dockPttActive || chipPttCapturing)) {
            pttFailureNoticeActive = true
          }
          setStatus(message.text, message.call === 'failed' ? 9000 : 5000)
          requestInputSync()
          break
        }
        if (message.chat !== undefined) {
          const requestId = message.requestId
          const item = requestId === undefined ? undefined : chatInputs.get(requestId)
          if (requestId === undefined || item === undefined || message.attemptId === undefined
            || !item.attempts.has(message.attemptId)
            || (message.chat !== 'sent' && message.attemptId !== item.attemptId)) break
          const isCurrent = pendingInput?.requestId === requestId
          if (message.chat === 'sent') {
            if (item.timer !== undefined) clearTimeout(item.timer)
            chatInputs.delete(requestId)
            if (isCurrent) pendingInput = undefined
          } else if (message.chat === 'failed' || message.chat === 'unconfirmed') {
            if (item.timer !== undefined) clearTimeout(item.timer)
            item.timer = undefined
            item.failed = true
            item.unconfirmed = message.chat === 'unconfirmed'
            chatOverlay.setPending(false)
          }
          renderFailedInputs()
          if (isCurrent || message.chat === 'failed' || message.chat === 'unconfirmed') setStatus(message.text, message.chat === 'sending' ? 8000 : 6000)
          if ((message.chat === 'failed' || message.chat === 'unconfirmed') && isCurrent && input.value === '') {
            composer.hidden = false
            renderStagedFiles()
            renderChatLog()
            syncLivingRigState()
            input.value = item.text
            input.focus()
            requestInputSync()
          }
          break
        }
        if (
          message.noticeId?.startsWith('voice-transcript-') === true
          && message.text.trim().length === 0
        ) {
          break
        }
        if (message.reaction !== undefined) {
          lastExplainReaction = message.reaction
          if (lastExplainReactionTimer !== undefined) clearTimeout(lastExplainReactionTimer)
          lastExplainReactionTimer = setTimeout(() => {
            lastExplainReactionTimer = undefined
            if (disposed) return
            lastExplainReaction = undefined
            syncLivingRigState()
          }, 25_000)
        }
        if (
          current !== undefined
          && current.appearance.generation === generation
          && current.sleep === 'awake'
          && current.motion === undefined
          && !current.callSpeaking
          && current.commands.size === 0
          && !(current.ambient !== undefined && !current.ambientIdle)
          && current.work.state === 'idle'
          && container.dataset.panicHidden !== 'true'
          && !container.hidden
          && !document.hidden
        ) {
          if (message.reaction !== undefined) {
            const available = current.appearance.catalog.actions.filter(action => !current?.failedLocals.has(action.name))
            const reactionClip = chooseExplainReactionAction(available, message.reaction, current.lastAction, Math.random, current.facing)
            if (reactionClip !== undefined && !playLocal(current, reactionClip, false)) {
              armNext(current)
            }
          } else if (message.actionHint !== undefined) {
            const cueClip = choreography.chooseNoticeCueClip(
              current.appearance.catalog.actions,
              current.failedLocals,
              current.facing,
              message.actionHint,
              companionState,
              Date.now(),
            )
            if (cueClip !== undefined && !playLocal(current, cueClip, false)) {
              armNext(current)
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
        if (
          message.text.trim().length > 0
          && message.noticeId?.startsWith('voice-transcript-') === true
        ) {
          pushChatTurn('user', message.text)
          chatOverlay.setPending(true)
          voiceTranscriptPending = true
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
            chatReplyDoneVoiceSuppressUntil = Date.now() + 4_000
            if (lastVoicePackPlay?.kind === 'done' && Date.now() - lastVoicePackPlay.at < 2_500) {
              voicePack.stop()
            }
          }
          pushChatTurn('pet', message.text)
          voiceTranscriptPending = false
        } else if (
          (message.text.trim().length > 0 && message.actionHint !== 'think')
          || (message.text === '' && (noticeThinkActive || voiceTranscriptPending))
        ) {
          chatOverlay.setPending(false)
          voiceTranscriptPending = false
        }
        if (message.text === '') {
          pttFailureNoticeActive = false
        } else if (!hasVoiceCaptureAction && (dockPttActive || chipPttCapturing)) {
          pttFailureNoticeActive = true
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
          noticeThinkActive = true
          if (noticeThinkTimer !== undefined) clearTimeout(noticeThinkTimer)
          noticeThinkTimer = setTimeout(() => {
            noticeThinkTimer = undefined
            if (disposed) return
            noticeThinkActive = false
            syncLivingRigState()
          }, 12_000)
        }
        listeningRigActive = message.text !== '' && (
          hasVoiceCaptureAction
          || message.text.startsWith('正在听你说')
          || message.text.startsWith('正在听写')
          || message.actionHint === 'listen'
        )
        syncLivingRigState()
        break
      }
      case 'visibility':
        if (!message.visible) { voicePack.stop(); stopBubbleSpeechSfx(); failReminder(); if (visibleReminder !== undefined) setStatus('') }
        container.hidden = !message.visible
        if (generation > 0) report({ type: 'visibility-state', generation, visible: message.visible && !document.hidden })
        if (!message.visible) {
          edgePeekCtrl.setSuppressed(true)
          taskGuard = { activeTaskId: undefined, priority: undefined }
          if (sleepEmoteTimer !== undefined) {
            clearInterval(sleepEmoteTimer)
            sleepEmoteTimer = undefined
          }
          motionRunner.clearTimers()
          choreography.reset()
          tactileReactions.reset()
          clearAffectAndGazeTimers()
          workRailCtrl.clear()
          stageFx.clearNow()
          clearTailRush(current)
          pendingFollowUpAction = undefined
          clearLocalWhisper()
          closeScorePopup()
          clearHeartPulses()
          releaseInput()
          clearIdlePreview()
          destroy(candidate)
          candidate = undefined
          destroy(current)
          current = undefined
          renderActions()
        } else {
          syncEdgePeekSuppression()
          evaluateEdgePeekAtRest()
        }
        syncLivingRigState()
        break
      default: setStatus(labels.unknownMessage, 6000)
    }
  }
  const unsubscribe = api.subscribe(receive)
  void api.ready().then(({ generation: readyGeneration, layout, identity }) => { initialize(readyGeneration, layout, identity) },
    () => { if (!disposed) setStatus(labels.bridgeFailed, 6000) })
  return { dispose() {
    if (disposed) return
    failReminder()
    disposed = true
    bubbleTimer.onCleared()
    choreography.reset()
    tactileReactions.reset()
    voiceTranscriptPending = false
    chatOverlay.reset()
    if (sleepEmoteTimer !== undefined) {
      clearInterval(sleepEmoteTimer)
      sleepEmoteTimer = undefined
    }
    motionRunner.clearTimers()
    pttFailureNoticeActive = false
    dockPttActive = false
    chipPttCapturing = false
    voicePack.dispose()
    speechSfx.dispose()
    if (audioCtx !== undefined) {
      try {
        void audioCtx.close().catch(() => {})
      } catch (_ctxErr) { /* Ignore AudioContext teardown error. */ }
      audioCtx = undefined
    }
    clearAffectAndGazeTimers()
    lastGestureReportedAt.clear()
    bubbleView.cancelPendingHold()
    bubbleView.finishActivePtt(false)
    pendingFollowUpAction = undefined
    clearTailRush(current)
    livingRig.dispose()
    stageFx.dispose()
    edgePeekCtrl.dispose()
    taskGuard = { activeTaskId: undefined, priority: undefined }
    closeTodo()
    statusObserver?.disconnect()
    incoming = undefined
    clearChatInputs()
    clearLocalWhisper()
    closeScorePopup()
    clearHeartPulses()
    clearBindings()
    unsubscribe()
    clearIdlePreview()
    destroy(candidate)
    candidate = undefined
    destroy(current)
    current = undefined
    container.replaceChildren()
  } }
}
