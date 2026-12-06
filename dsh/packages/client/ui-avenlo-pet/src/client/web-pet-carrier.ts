/** In-page floating 2D companion carrier when running in a browser without native Electron IPC. */
import type {
  PetAppearanceDecision,
  PetCompanionState,
  PetDesktopApi,
  PetDesktopAppearance,
  PetDesktopAsset,
  PetDesktopBounds,
  PetDesktopCommand,
  PetDesktopEvent,
  PetDesktopHome,
  PetDroppedInlineImage,
  PetFeedingTreat,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetActionMeta, PetFrequency, PetMovement, PetPhysics, PetSchedulerConfig, PlaybackIdentity } from '@deepseek-ai/dsh-avenlo-pet/types'
import { en, zh } from './locales.ts'
import {
  chooseChatAffectAction,
  chooseClick,
  chooseDrag,
  chooseNext,
  chooseSleep,
  modulateSchedulerConfig,
  selectFeedingActionsForTreat,
  selectPreferredFeedingActions,
} from './schedule.ts'
import { randomUUID } from './uuid.ts'
import {
  createPetBubbleController,
  type ActiveWorkState,
  type PetCopy,
  type PetWorkCommandState,
  type WebPetBubbleController,
} from './web-pet-carrier-bubble.ts'
import {
  clampWebSize,
  computeAnchorBounds,
  createWebPetLayoutController,
  DEFAULT_HOME,
  isCompactMobileViewport,
  serializeHome,
} from './web-pet-carrier-layout.ts'
import { createPetPanelController, type WebPetPanelController } from './web-pet-carrier-panel.ts'
import { ensureStyles } from './web-pet-carrier-styles.ts'
import {
  clickScore,
  computeWebThrowBounds,
  DEAD_ZONE_SPEED,
  DEFAULT_WEB_PHYSICS,
  DRAG_THRESHOLD,
  estimateReleaseVelocity,
  landingSquash,
  MAX_STEP_DT,
  planWebWalkTarget,
  pullAngle,
  SCORE_MIN_SPEED,
  SLINGSHOT_DOUBLE_MS,
  slingshotPower,
  slingshotVelocity,
  springStep,
  SQ_DURATION_MS,
  SQ_SQUASH,
  squashScale,
  throwStep,
  throwSubsteps,
  toWebPhysicsParams,
  trimDragTrail,
  type WebContactEdge,
  type WebDragSample,
  type WebThrowHit,
} from './web-pet-physics.ts'
import {
  createWebPetReactionHelper,
  hasMultiTreatCatalog,
  hasRichAffectCatalog,
  WEB_FEED_TREAT_LINES,
  WEB_SLEEP_START_LINE,
  WEB_TICKLE_LINE,
  WEB_WAKE_LINE,
  type WebPetReactionHelper,
} from './web-pet-reactions.ts'
import { createWebPetStageFx, type WebPetStageFxHandle } from './web-pet-stage-fx.ts'
import { createWebPetVoicePackPlayer, type WebPetVoicePackPlayer } from './web-pet-voice-pack.ts'

/** The supported controls and lifecycle of a Web pet renderer. */
export interface BrowserPetCarrier extends PetDesktopApi {
  dispose(): void
}

interface PreparedCandidate {
  requestId: string
  appearanceId: string
  appearanceVersion: string
  appearanceRevision: number
  assets: Map<string, PetDesktopAsset>
  catalog: { actions: readonly PetActionMeta[]; scheduler: PetSchedulerConfig }
  idleName: string | undefined
  speakingName: string | undefined
  actionNames: string[]
}

interface AssetBlobCache {
  getOrCreate(assetId: string, asset: PetDesktopAsset): string | undefined
  retainOnly(activeIds: ReadonlySet<string>): void
  revokeAll(): void
}

type WebPetAffectPhase = 'normal' | 'warn' | 'protest' | 'tail-slap' | 'sulking'

interface PetSlotState {
  petId: string
  generation: number
  visible: boolean
  speaking: boolean
  speakingLevel: number
  callSpeaking: boolean
  callSpeakingLevel: number
  sleeping: boolean
  softSleeping: boolean
  sleepPhase: 'awake' | 'starting' | 'sleeping' | 'waking'
  clickSound: boolean
  interactionId: number
  sleepStarting: symbol | undefined
  fixed: boolean
  userDragged: boolean
  dragging: boolean
  motionKind: 'idle' | 'drag' | 'flight' | 'move'
  motionRafId: number | undefined
  flightVelocity: { vx: number; vy: number } | null
  squashAnimation: Animation | undefined
  squashTimer: ReturnType<typeof setTimeout> | undefined
  lastPressAt: number
  lastDizzyBounceAt: number
  physics: PetPhysics
  requestedWidth: number | undefined
  home: PetDesktopHome
  lastHomeKey: string | undefined
  workState: PetWorkCommandState
  workTask: string | null
  root: HTMLDivElement
  stage: HTMLDivElement
  video: HTMLVideoElement
  holdCanvas: HTMLCanvasElement
  idleTimer: ReturnType<typeof setTimeout> | undefined
  impactTimer: ReturnType<typeof setTimeout> | undefined
  shakeTimer: ReturnType<typeof setTimeout> | undefined
  sulkingCooldownTimer: ReturnType<typeof setTimeout> | undefined
  affectPhase: WebPetAffectPhase
  lastTailSlapAt: number
  sulkingReversed: boolean
  facing: 'left' | 'right'
  frequency: PetFrequency
  companionState: PetCompanionState | undefined
  gestureId: number
  lastPettingAt: number
  pettingCursor: number
  awakeClickTimes: number[]
  tickleClickTimes: number[]
  recentClickNames: string[]
  recentActionNames: string[]
  currentObjectUrl: string | undefined
  currentClipName: string | undefined
  videoPlayPending: boolean
  lastPlayErrorAt: number
  activeCommandId: string | undefined
  activeCommandIdentity: PlaybackIdentity | undefined
  activeCommandGeneration: number | undefined
  assetCache: AssetBlobCache
  preparing?: { requestId: string; controller: AbortController }
  prepared: PreparedCandidate | undefined
  active: PreparedCandidate | undefined
  bounds: PetDesktopBounds
}

interface PetSlot extends PetSlotState {
  bubbleCtrl: WebPetBubbleController
  panelCtrl: WebPetPanelController
  voicePack: WebPetVoicePackPlayer
  reactions: WebPetReactionHelper
  stageFx: WebPetStageFxHandle
}

const DEFAULT_PET_KEY = 'avenlo-pet'
const BUILTIN_APPEARANCE_ID = 'dsh-pet-original'
const POKE_WINDOW_MS = 6000
const TAIL_SLAP_COOLDOWN_MS = 20_000
const SULKING_AUTO_COOLDOWN_MS = 60_000
const POS_STORAGE_PREFIX = 'avenlo.web-pet.pos.'
const MAX_DROP_IMAGE_BYTES = 2 * 1024 * 1024
const MAX_DROP_TEXT_BYTES = 32 * 1024
const DROP_TEXT_EXT_RE = new RegExp([
  String.raw`\.(?:txt|md|markdown|json|ya?ml|toml|xml|csv|ts|tsx|js|jsx|mjs|cjs|`,
  String.raw`py|go|rs|java|c|cpp|h|css|scss|html|sh|sql|log)$`,
].join(''), 'iu')

function posStorageKey(petId: string): string {
  return `${POS_STORAGE_PREFIX}${petId}`
}

function readSavedDraggedPosition(petId: string): { x: number; y: number } | undefined {
  try {
    const raw = window.localStorage.getItem(posStorageKey(petId))
    if (raw === null) return undefined
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const x = (parsed as { x?: unknown }).x
    const y = (parsed as { y?: unknown }).y
    if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) return undefined
    return { x, y }
  } catch {
    return undefined
  }
}

function saveDraggedPosition(petId: string, x: number, y: number): void {
  try {
    window.localStorage.setItem(posStorageKey(petId), JSON.stringify({ x: Math.round(x), y: Math.round(y) }))
  } catch { /* Ignore quota or storage restriction failures. */ }
}

function clearSavedDraggedPosition(petId: string): void {
  try {
    window.localStorage.removeItem(posStorageKey(petId))
  } catch { /* Ignore storage restriction failures. */ }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
  }
  return btoa(binary)
}
const TAIL_SLAP_SCREEN_CLIP = '用鲸鱼尾巴拍打屏幕'
const TAIL_SLAP_IMPACT_FRAME_DELAY_MS = 2667
const TAIL_SLAP_FALLBACK_IMPACT_DELAY_MS = 220
const SHAKE_DURATION_MS = 260
const TAIL_SLAP_CLIP_NAMES = [
  TAIL_SLAP_SCREEN_CLIP,
  '用鲸鱼尾巴拍打地面',
  '玩游戏气急败坏',
  '原地敲击桌面互动',
] as const
const PROTEST_CLIP_NAMES = ['原地敲击桌面互动', '点击回应-傲娇生气', '玩游戏气急败坏'] as const
const DIZZY_BOUNCE_CLIP_NAMES = ['点击回应-害羞惊讶', '点击回应-傲娇生气', '玩游戏气急败坏'] as const
const DIZZY_BOUNCE_LINES = [
  '哎哟！撞得本鱼眼冒金星啦~',
  '哇啊！甩得太快撞墙啦，头好晕！',
  '唔……再这么乱丢大肥鱼，本鱼要生气啦！',
] as const
const COAX_FEED_LINES: Readonly<Record<PetFeedingTreat, string>> = {
  drink: '哼……看在冰西瓜的份上，原谅你一次好啦！',
  token: '哇是亮晶晶的 Token！勉强被你哄好啦~',
  meal: '看在热乎乎干饭的份上，这次就不气啦~',
}
const WORK_STATES: readonly ActiveWorkState[] = ['thinking', 'working', 'result', 'waiting', 'success', 'error']
const ORIGINAL_WORK_NAMES = [
  '工作状态-思考冒泡',
  '工作状态-忙碌点按',
  '工作状态-清点归档',
  '工作状态-原地踱步张望',
  '工作状态-雀跃庆祝',
  '工作状态-垂头叹气冒汗',
] as const

function pickCopy(): PetCopy {
  if (typeof navigator !== 'undefined' && /^en\b/i.test(navigator.language)) return en
  return zh
}

function base64ToBlobUrl(asset: PetDesktopAsset): string {
  const binary = atob(asset.dataBase64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return URL.createObjectURL(new Blob([bytes], { type: asset.mime }))
}

function decodeFirstFrame(url: string, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  const probe = document.createElement('video')
  probe.preload = 'auto'
  probe.muted = true
  return new Promise((resolve) => {
    const finish = (ok: boolean) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', aborted)
      probe.removeEventListener('loadeddata', loaded)
      probe.removeEventListener('error', aborted)
      probe.removeAttribute('src')
      probe.load()
      resolve(ok)
    }
    const aborted = () => { finish(false) }
    const loaded = () => { finish(probe.videoWidth > 0 && probe.videoHeight > 0) }
    const timer = setTimeout(aborted, 7000)
    signal.addEventListener('abort', aborted, { once: true })
    probe.addEventListener('loadeddata', loaded, { once: true })
    probe.addEventListener('error', aborted, { once: true })
    probe.src = url
    probe.load()
  })
}

function createAssetBlobCache(): AssetBlobCache {
  const cache = new Map<string, string>()
  return {
    getOrCreate(assetId, asset) {
      const existing = cache.get(assetId)
      if (existing !== undefined) return existing
      try {
        const created = base64ToBlobUrl(asset)
        cache.set(assetId, created)
        return created
      } catch {
        return undefined
      }
    },
    retainOnly(activeIds) {
      for (const [assetId, url] of cache) {
        if (activeIds.has(assetId)) continue
        cache.delete(assetId)
        URL.revokeObjectURL(url)
      }
    },
    revokeAll() {
      for (const url of cache.values()) {
        URL.revokeObjectURL(url)
      }
      cache.clear()
    },
  }
}

function buildAssetId(
  pack: Pick<PreparedCandidate, 'appearanceId' | 'appearanceVersion' | 'appearanceRevision'>,
  asset: PetDesktopAsset,
): string {
  return `${pack.appearanceId}\0${pack.appearanceVersion}\0${String(pack.appearanceRevision)}\0${asset.name}`
}

function resolveWorkClipName(pack: PreparedCandidate, state: ActiveWorkState): string | undefined {
  const actions = pack.catalog.actions.filter(action => action.pool === 'event' && action.category === 'workStatus')
  if (actions.length === 0) return undefined
  const index = WORK_STATES.indexOf(state)
  const selected = pack.appearanceId === BUILTIN_APPEARANCE_ID && pack.appearanceVersion === 'c253868-1'
    ? actions.find(action => action.name === ORIGINAL_WORK_NAMES[index])
    : actions[index]
  const candidate = selected ?? actions[0]
  return candidate && pack.assets.has(candidate.name) ? candidate.name : undefined
}

function sanitizeFailureReason(error: unknown): string {
  const raw = error instanceof Error && error.message ? error.message : 'play-rejected'
  let cleaned = ''
  for (let i = 0; i < raw.length && cleaned.length < 120; i++) {
    const code = raw.charCodeAt(i)
    cleaned += (code < 0x20 || code === 0x7f) ? ' ' : raw.charAt(i)
  }
  const normalized = cleaned.trim().slice(0, 120)
  return normalized || 'play-rejected'
}

/**
 * Create an in-page Web `PetDesktopApi` when running in a real browser without Electron preload.
 * Returns `undefined` in Node or jsdom unit test environments so headless tests stay untouched.
 * @returns The mounted Web renderer, or `undefined` when no carrier can be created.
 */
export function createBrowserPetCarrier(): BrowserPetCarrier | undefined {
  if (typeof window === 'undefined' || typeof document === 'undefined') return undefined
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return undefined

  let disposed = false
  let ownerClaimMode = false
  let ownerToken: string | null = null
  const listeners = new Set<(event: PetDesktopEvent) => void>()
  const slots = new Map<string, PetSlot>()
  const copy = pickCopy()

  const isAuthorized = (providedToken: unknown): boolean => {
    if (ownerClaimMode) {
      return ownerToken !== null && typeof providedToken === 'string' && providedToken === ownerToken
    }
    return providedToken === undefined
  }

  const unauthorized = (): Promise<never> => Promise.reject(new Error('pet stale owner claim'))
  const staleGeneration = (): Promise<never> => Promise.reject(new Error('pet stale generation'))

  const emit = (event: PetDesktopEvent): void => {
    for (const listener of [...listeners]) {
      try { listener(event) } catch { /* isolated listener */ }
    }
  }

  const emitWithOwner = (slot: PetSlotState, event: PetDesktopEvent): void => {
    emit({
      ...event,
      petId: slot.petId,
      ...(ownerToken === null ? {} : { ownerToken }),
    })
  }

  const emitReceipt = (
    petId: string,
    generation: number,
    identity: PlaybackIdentity,
    status: 'playing' | 'ended' | 'failed' | 'cancelled',
    tokenField: string | undefined,
    reason?: string,
  ): void => {
    emit({
      type: 'receipt',
      generation,
      report: {
        ...identity,
        status,
        ...(reason === undefined ? {} : { reason }),
      },
      petId,
      ...(tokenField === undefined ? {} : { ownerToken: tokenField }),
    })
  }

  const clearIdleLoop = (slot: PetSlotState): void => {
    if (slot.idleTimer !== undefined) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = undefined
    }
  }

  const clearImpactTimers = (slot: PetSlotState): void => {
    if (slot.impactTimer !== undefined) {
      clearTimeout(slot.impactTimer)
      slot.impactTimer = undefined
    }
    if (slot.shakeTimer !== undefined) {
      clearTimeout(slot.shakeTimer)
      slot.shakeTimer = undefined
    }
    if (slot.squashTimer !== undefined) {
      clearTimeout(slot.squashTimer)
      slot.squashTimer = undefined
    }
    if (slot.sulkingCooldownTimer !== undefined) {
      clearTimeout(slot.sulkingCooldownTimer)
      slot.sulkingCooldownTimer = undefined
    }
    slot.root.classList.remove('avenlo-web-pet-shaking')
  }

  const setMotionKind = (slot: PetSlotState, kind: PetSlotState['motionKind']): void => {
    slot.motionKind = kind
    slot.root.dataset.petMotion = kind
  }

  const cancelMotionRaf = (slot: PetSlotState): void => {
    if (slot.motionRafId !== undefined && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(slot.motionRafId)
    }
    slot.motionRafId = undefined
  }

  const clearStageTilt = (slot: PetSlotState, animateSettle = false): void => {
    const prevTransform = slot.stage.style.transform
    slot.stage.style.transform = ''
    slot.stage.style.transformOrigin = ''
    if (
      animateSettle
      && prevTransform !== ''
      && typeof slot.stage.animate === 'function'
      && !prefersReducedMotion()
    ) {
      slot.squashAnimation?.cancel()
      try {
        slot.squashAnimation = slot.stage.animate(
          [{ transform: prevTransform }, { transform: 'rotateZ(0deg)' }],
          { duration: 140, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        )
      } catch { /* 旧版或合成 DOM 不支持 WAAPI 时直接归零。 */ }
    }
  }

  const startStageSquash = (
    slot: PetSlotState,
    depth: number = SQ_SQUASH,
    edge: WebContactEdge = 'floor',
  ): void => {
    if (prefersReducedMotion()) return
    slot.squashAnimation?.cancel()
    slot.stage.style.transform = ''
    const originMap: Readonly<Record<WebContactEdge, string>> = {
      floor: '50% 100%',
      ceiling: '50% 0%',
      left: '0% 50%',
      right: '100% 50%',
    }
    slot.stage.style.transformOrigin = originMap[edge]
    const depthTag = depth.toFixed(3)
    slot.root.dataset.petSquash = depthTag
    if (typeof slot.stage.animate === 'function') {
      const horizontal = edge === 'left' || edge === 'right'
      const frames = Array.from({ length: 21 }, (_, index) => {
        const primary = squashScale(index / 20, depth)
        const secondary = 1 / Math.sqrt(Math.max(0.25, primary))
        const sx = Math.round((horizontal ? primary : secondary) * 10_000) / 10_000
        const sy = Math.round((horizontal ? secondary : primary) * 10_000) / 10_000
        return { transform: `scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`, offset: index / 20 }
      })
      try {
        slot.squashAnimation = slot.stage.animate(frames, { duration: SQ_DURATION_MS, easing: 'linear' })
      } catch { /* 合成 DOM 不支持 WAAPI 时静默降级。 */ }
    }
    if (slot.squashTimer !== undefined) clearTimeout(slot.squashTimer)
    slot.squashTimer = setTimeout(() => {
      slot.squashTimer = undefined
      slot.stage.style.transformOrigin = ''
      if (slot.root.dataset.petSquash === depthTag) delete slot.root.dataset.petSquash
    }, SQ_DURATION_MS)
  }

  const stopActiveMotion = (slot: PetSlot, animateTiltSettle = false): void => {
    const prevKind = slot.motionKind
    cancelMotionRaf(slot)
    slot.dragging = false
    slot.flightVelocity = null
    if (prevKind === 'drag' || prevKind === 'flight') {
      clearStageTilt(slot, animateTiltSettle)
      slot.stageFx.setSlingshotLine(null)
    }
    if (prevKind !== 'idle') {
      setMotionKind(slot, 'idle')
    }
  }

  const resetStageGaze = (slot: PetSlotState): void => {
    slot.stage.style.removeProperty('--pet-gaze-x')
    slot.stage.style.removeProperty('--pet-gaze-rot')
  }

  const applyVideoFacing = (slot: PetSlotState): void => {
    const mirrored = slot.facing === 'right' ? !slot.sulkingReversed : slot.sulkingReversed
    const transform = mirrored ? 'scaleX(-1)' : ''
    slot.video.style.transform = transform
    if (slot.holdCanvas.dataset.holding === 'true') {
      slot.holdCanvas.style.transform = transform
    }
  }

  const setAffectPhase = (slot: PetSlotState, phase: WebPetAffectPhase): void => {
    slot.affectPhase = phase
    if (slot.sulkingCooldownTimer !== undefined) {
      clearTimeout(slot.sulkingCooldownTimer)
      slot.sulkingCooldownTimer = undefined
    }
    if (phase === 'normal') {
      delete slot.root.dataset.affectPhase
    } else {
      slot.root.dataset.affectPhase = phase
    }
    slot.sulkingReversed = phase === 'sulking'
    applyVideoFacing(slot)
    if (phase === 'sulking' || phase === 'tail-slap') {
      resetStageGaze(slot)
    }
    if (phase === 'sulking') {
      slot.sulkingCooldownTimer = setTimeout(() => {
        slot.sulkingCooldownTimer = undefined
        if (disposed || slot.affectPhase !== 'sulking' || slot.sleeping) return
        setAffectPhase(slot, 'normal')
        const fullSlot = slots.get(slot.petId)
        if (fullSlot !== undefined) {
          fullSlot.stageFx.soothe()
          fullSlot.bubbleCtrl.showIfUnlocked('算啦算啦，本鱼大人有大量，不跟你计较啦~', 4000, 'petting')
          playBaseLoop(fullSlot)
          armIdleLoop(fullSlot)
        }
      }, SULKING_AUTO_COOLDOWN_MS)
    }
  }

  const getStageCenter = (slot: PetSlotState): { x: number; y: number; width: number; height: number } => {
    const rect = slot.stage.getBoundingClientRect()
    if (rect.width > 0 || rect.height > 0) {
      return {
        x: rect.left + rect.width * 0.5,
        y: rect.top + rect.height * 0.5,
        width: rect.width,
        height: rect.height,
      }
    }
    return {
      x: slot.bounds.x + slot.bounds.width * 0.5,
      y: slot.bounds.y + slot.bounds.height * 0.5,
      width: slot.bounds.width,
      height: slot.bounds.height,
    }
  }

  const findPreferredClip = (
    slot: PetSlotState,
    preferredNames: readonly string[],
  ): PetActionMeta | undefined => {
    const pack = slot.active
    if (pack === undefined) return undefined
    for (const name of preferredNames) {
      const match = pack.catalog.actions.find(
        action => action.name === name && (slot.facing === 'left' || action.noMirror !== true),
      )
      if (match !== undefined && pack.assets.has(match.name)) return match
    }
    for (const name of preferredNames) {
      const match = pack.catalog.actions.find(action => action.name === name)
      if (match !== undefined && pack.assets.has(match.name)) return match
    }
    return undefined
  }

  const clearHoldFrame = (slot: PetSlotState): void => {
    const wasHolding = slot.holdCanvas.dataset.holding === 'true'
    delete slot.holdCanvas.dataset.holding
    if (!wasHolding || slot.holdCanvas.width <= 0 || slot.holdCanvas.height <= 0) return
    try {
      const ctx = slot.holdCanvas.getContext('2d')
      ctx?.clearRect(0, 0, slot.holdCanvas.width, slot.holdCanvas.height)
    } catch { /* jsdom or canvas unavailable */ }
  }

  const captureHoldFrame = (slot: PetSlotState): void => {
    const { video, holdCanvas } = slot
    if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) return
    try {
      if (holdCanvas.width !== video.videoWidth) holdCanvas.width = video.videoWidth
      if (holdCanvas.height !== video.videoHeight) holdCanvas.height = video.videoHeight
      const ctx = holdCanvas.getContext('2d')
      if (ctx === null) return
      ctx.clearRect(0, 0, holdCanvas.width, holdCanvas.height)
      ctx.drawImage(video, 0, 0, holdCanvas.width, holdCanvas.height)
      holdCanvas.style.transform = video.style.transform
      holdCanvas.dataset.holding = 'true'
    } catch { /* ignore cross-origin or synthetic DOM canvas failures */ }
  }

  const clearVideoSource = (slot: PetSlotState): void => {
    clearHoldFrame(slot)
    slot.speaking = false
    slot.speakingLevel = 0
    slot.callSpeaking = false
    slot.callSpeakingLevel = 0
    delete slot.video.dataset.speaking
    slot.video.style.removeProperty('--pet-output-level')
    slot.video.pause()
    slot.video.onended = null
    slot.video.removeAttribute('src')
    slot.currentObjectUrl = undefined
    slot.currentClipName = undefined
    slot.videoPlayPending = false
  }

  const syncSpeakingVisual = (slot: PetSlotState): void => {
    const active = slot.speaking || slot.callSpeaking
    const level = Math.max(slot.speaking ? slot.speakingLevel : 0, slot.callSpeaking ? slot.callSpeakingLevel : 0)
    if (active) {
      if (Number.isFinite(level) && level > 0) {
        slot.video.style.setProperty('--pet-output-level', String(Math.min(1, level)))
      } else {
        slot.video.style.removeProperty('--pet-output-level')
      }
      if (slot.active?.speakingName === undefined) {
        slot.video.dataset.speaking = 'true'
      } else {
        delete slot.video.dataset.speaking
      }
      return
    }
    delete slot.video.dataset.speaking
    slot.video.style.removeProperty('--pet-output-level')
  }

  const retainActiveAssets = (slot: PetSlotState): void => {
    const active = slot.active
    slot.assetCache.retainOnly(
      new Set(active === undefined ? [] : [...active.assets.values()].map(asset => buildAssetId(active, asset))),
    )
  }

  const updateSlotHome = (slot: PetSlotState, home: PetDesktopHome): void => {
    const nextHomeKey = serializeHome(home)
    if (slot.lastHomeKey !== undefined && slot.lastHomeKey !== nextHomeKey) {
      slot.userDragged = false
      clearSavedDraggedPosition(slot.petId)
    }
    slot.home = { ...home }
    slot.lastHomeKey = nextHomeKey
  }

  const playClip = (
    slot: PetSlotState,
    clipName: string | undefined,
    loop: boolean,
    onEnded?: () => void,
    onStart?: (ok: boolean) => void,
    onFailed?: (reason: string) => void,
  ): void => {
    const pack = slot.active
    if (!pack || !clipName) { onStart?.(false); onFailed?.('Action clip unavailable'); return }
    const asset = pack.assets.get(clipName)
    if (!asset) { onStart?.(false); onFailed?.('Action clip unavailable'); return }
    const objectUrl = slot.assetCache.getOrCreate(buildAssetId(pack, asset), asset)
    if (objectUrl === undefined) { onStart?.(false); onFailed?.('Action clip blob failed'); return }
    const reportStartError = (error: unknown, onFailOnce?: (reason: string) => void): void => {
      if (onFailOnce !== undefined) { onFailOnce(sanitizeFailureReason(error)); return }
      if (onFailed !== undefined) {
        slot.currentClipName = undefined
        slot.currentObjectUrl = undefined
        onStart?.(false)
        onFailed(sanitizeFailureReason(error))
        return
      }
      if (onStart !== undefined) onStart(false)
      else console.warn('pet: browser clip failed', error instanceof Error ? error.name : typeof error)
    }
    if (slot.currentClipName === clipName && slot.video.loop === loop && slot.currentObjectUrl === objectUrl) {
      if (!slot.video.paused) { onStart?.(true); return }
      if (slot.videoPlayPending || Date.now() - slot.lastPlayErrorAt < 400) {
        onStart?.(true)
        return
      }
      slot.videoPlayPending = true
      void slot.video.play().then(
        () => {
          slot.videoPlayPending = false
          onStart?.(true)
        },
        (error: unknown) => {
          slot.videoPlayPending = false
          slot.lastPlayErrorAt = Date.now()
          reportStartError(error)
        },
      )
      return
    }
    captureHoldFrame(slot)
    slot.currentObjectUrl = objectUrl
    slot.currentClipName = clipName
    slot.video.loop = loop
    slot.videoPlayPending = true
    let settledFailure = false
    const failOnce = (reason: string): void => {
      if (settledFailure) return
      settledFailure = true
      slot.videoPlayPending = false
      clearHoldFrame(slot)
      slot.video.onended = null
      slot.video.onerror = null
      if (slot.currentClipName === clipName && slot.currentObjectUrl === objectUrl) {
        slot.currentClipName = undefined
        slot.currentObjectUrl = undefined
      }
      onStart?.(false)
      onFailed?.(reason)
    }
    slot.video.onended = loop ? null : () => {
      slot.video.onended = null
      slot.video.onerror = null
      onEnded?.()
    }
    slot.video.onerror = onFailed === undefined ? null : () => { failOnce('decode-error') }
    slot.video.src = objectUrl
    void slot.video.play().then(() => {
      slot.videoPlayPending = false
      if (!settledFailure) onStart?.(true)
    }, (error: unknown) => {
      slot.videoPlayPending = false
      slot.lastPlayErrorAt = Date.now()
      reportStartError(error, onFailed === undefined ? undefined : failOnce)
    })
  }

  const playBaseLoop = (slot: PetSlotState): void => {
    const pack = slot.active
    if (!pack) return
    if (slot.sleeping) {
      const loop = pack.catalog.actions.find(action => action.pool === 'sleep' && action.sleepPhase === 'loop')
      if (loop !== undefined) { playClip(slot, loop.name, true); return }
    }
    if ((slot.speaking || slot.callSpeaking) && pack.speakingName !== undefined) {
      playClip(slot, pack.speakingName, true)
      return
    }
    if (slot.workState !== 'idle' && slot.workState !== 'success' && slot.workState !== 'error') {
      const workClip = resolveWorkClipName(pack, slot.workState)
      if (workClip !== undefined) {
        playClip(slot, workClip, true)
        return
      }
    }
    playClip(slot, pack.idleName, true)
  }

  const layout = createWebPetLayoutController(
    () => disposed,
    () => {
      if (disposed) return
      for (const slot of slots.values()) {
        if (!slot.dragging && slot.motionKind === 'idle') layout.syncSlotLayout(slot)
      }
    },
  )

  let panicHidden = false
  const prefersReducedMotion = (): boolean =>
    typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches

  const canRunIdleLoop = (slot: PetSlotState): boolean =>
    !disposed
    && !panicHidden
    && slot.root.dataset.panicHidden !== 'true'
    && slot.visible
    && slot.active !== undefined
    && !slot.sleeping
    && !slot.softSleeping
    && !slot.speaking
    && !slot.callSpeaking
    && slot.affectPhase !== 'tail-slap'
    && slot.affectPhase !== 'sulking'
    && slot.workState === 'idle'
    && slot.motionKind === 'idle'
    && slot.activeCommandId === undefined
    && !prefersReducedMotion()

  const startWalkMove = (slot: PetSlot, clipName: string, movement: PetMovement): void => {
    const stageSize = slot.bounds.width
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
    const plan = planWebWalkTarget({
      currentX: slot.bounds.x,
      facing: slot.facing,
      stageWidth: stageSize,
      viewportWidth: vw,
      movement,
    })
    if (plan === null) {
      playClip(slot, clipName, false, () => {
        playBaseLoop(slot)
        armIdleLoop(slot)
      })
      return
    }
    if (slot.facing !== plan.direction) {
      slot.facing = plan.direction
      applyVideoFacing(slot)
    }
    const fromX = slot.bounds.x
    const fromY = slot.bounds.y
    const toX = plan.targetX
    slot.userDragged = true
    setMotionKind(slot, 'move')
    const leadMs = Math.max(0, movement.leadSec * 1000)
    const tailMs = Math.max(0, movement.tailSec * 1000)
    const nominalMs = Math.max(900, leadMs + 1500 + tailMs)
    const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()

    const finishWalk = (): void => {
      if (slot.motionKind !== 'move') return
      cancelMotionRaf(slot)
      setMotionKind(slot, 'idle')
      layout.applyDraggedPosition(slot, toX, fromY)
      playBaseLoop(slot)
      armIdleLoop(slot)
    }

    playClip(slot, clipName, false, finishWalk)

    const stepWalk = (frameTime: number): void => {
      if (disposed || slot.motionKind !== 'move') return
      slot.motionRafId = undefined
      const videoDurMs = Number.isFinite(slot.video.duration) && slot.video.duration > 0
        ? slot.video.duration * 1000
        : nominalMs
      const elapsed = Math.max(0, frameTime - startedAt)
      const travelMs = Math.max(1, videoDurMs - leadMs - tailMs)
      const progress = elapsed < leadMs
        ? 0
        : elapsed < leadMs + travelMs
          ? (elapsed - leadMs) / travelMs
          : 1
      const nextX = fromX + (toX - fromX) * progress
      layout.applyFreePosition(slot, nextX, fromY)
      if (progress >= 1 || elapsed > videoDurMs + 400) {
        finishWalk()
        return
      }
      if (typeof window.requestAnimationFrame === 'function') {
        slot.motionRafId = window.requestAnimationFrame(stepWalk)
      }
    }
    if (typeof window.requestAnimationFrame === 'function') {
      slot.motionRafId = window.requestAnimationFrame(stepWalk)
    }
  }

  const startFlight = (slot: PetSlot, vxInit: number, vyInit: number): boolean => {
    if (disposed || !slot.visible || prefersReducedMotion()) return false
    cancelMotionRaf(slot)
    clearIdleLoop(slot)
    cancelActiveHostCommand(slot)
    slot.dragging = false
    slot.userDragged = true
    slot.stageFx.setSlingshotLine(null)
    slot.flightVelocity = { vx: vxInit, vy: vyInit }
    setMotionKind(slot, 'flight')
    resetStageGaze(slot)

    const actions = slot.active?.catalog.actions ?? []
    if (!slot.sleeping) {
      const dragAction = chooseDrag(actions)
      if (dragAction !== undefined && slot.active?.assets.has(dragAction.name) === true && slot.currentClipName !== dragAction.name) {
        playClip(slot, dragAction.name, true)
      }
    }

    const startRect = slot.root.getBoundingClientRect()
    const stageRect = slot.stage.getBoundingClientRect()
    const fallbackStageW = stageRect.width > 0 ? stageRect.width : slot.bounds.width
    const fallbackStageH = stageRect.height > 0 ? stageRect.height : slot.bounds.height
    const hasRootBox = startRect.width > 0 || startRect.height > 0
    const originX = hasRootBox ? startRect.left : slot.bounds.x
    const originY = hasRootBox ? startRect.top : slot.bounds.y
    const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
    let x = originX
    let y = originY
    let vx = vxInit
    let vy = vyInit
    let lastAt = startedAt
    let previousGrounded = false
    let shakeUntil = 0
    let deferredDizzy = false

    const stepFlight = (frameTime: number): void => {
      if (disposed || slot.motionKind !== 'flight') return
      slot.motionRafId = undefined
      const rawDt = (frameTime - lastAt) / 1000
      const dt = Math.min(Math.max(rawDt, 0.001), MAX_STEP_DT)
      lastAt = frameTime

      const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
      const vh = typeof window !== 'undefined' ? window.innerHeight : 800
      // 每帧读取无 transform 影响的布局几何，确保撞墙弹出多行气泡时宠物躯体仍紧贴视口四边绝不出界。
      const liveStageW = slot.stage.offsetWidth > 0 ? slot.stage.offsetWidth : fallbackStageW
      const liveStageH = slot.stage.offsetHeight > 0 ? slot.stage.offsetHeight : fallbackStageH
      const liveOffsetLeft = slot.stage.offsetLeft > 0 ? slot.stage.offsetLeft : 0
      const liveOffsetTop = slot.stage.offsetTop > 0 ? slot.stage.offsetTop : 0
      const bounds = computeWebThrowBounds(liveStageW, liveStageH, vw, vh, isCompactMobileViewport(), liveOffsetLeft, liveOffsetTop)
      if (x < bounds.minX) x = bounds.minX
      else if (x > bounds.maxX) x = bounds.maxX
      if (y < bounds.minY) y = bounds.minY
      else if (y > bounds.maxY) y = bounds.maxY
      const physics = toWebPhysicsParams(slot.physics)
      const fallingVy = vy
      const substeps = throwSubsteps(vx, vy, dt)
      const stepDt = dt / substeps
      let anyBounced = false
      let strongestHit: WebThrowHit | null = null
      let floorImpactSpeed = 0
      let prevVy = vy
      let result = throwStep({ x, y, vx, vy }, stepDt, bounds, physics)
      for (let i = 0; i < substeps; i += 1) {
        if (i > 0) {
          if (result.atRest) break
          prevVy = result.vy
          result = throwStep(result, stepDt, bounds, physics)
        }
        if (!result.bounced) continue
        anyBounced = true
        if (result.hit !== null && (strongestHit === null || result.hit.speed > strongestHit.speed)) {
          strongestHit = result.hit
        }
        if (result.contacts.includes('floor')) {
          const hitFloorSpeed = result.hit?.edge === 'floor' ? result.hit.speed : 0
          floorImpactSpeed = Math.max(floorImpactSpeed, Math.abs(prevVy), hitFloorSpeed)
        }
      }

      x = result.x
      y = result.y
      vx = result.vx
      vy = result.vy
      slot.flightVelocity = { vx, vy }

      if (anyBounced && slot.physics.collisionShake && strongestHit !== null && strongestHit.speed >= 480) {
        shakeUntil = frameTime + 90
      }
      const jitter = frameTime < shakeUntil ? 3.5 : 0
      layout.applyFreePosition(
        slot,
        x + (jitter > 0 ? (Math.random() - 0.5) * jitter : 0),
        y + (jitter > 0 ? (Math.random() - 0.5) * jitter : 0),
      )

      const grounded = y >= bounds.maxY - 1
      const hitFloorThisFrame = floorImpactSpeed > 0 || (anyBounced && grounded)
      if (!anyBounced && !grounded) {
        const leanDeg = Math.max(-18, Math.min(18, vx / 115))
        slot.stage.style.transformOrigin = '50% 45%'
        slot.stage.style.transform = Math.abs(leanDeg) > 0.2 ? `rotateZ(${leanDeg.toFixed(2)}deg)` : ''
      }

      const stageX = x + liveOffsetLeft
      const stageY = y + liveOffsetTop
      if (hitFloorThisFrame && !previousGrounded) {
        const impact = floorImpactSpeed > 0 ? floorImpactSpeed : Math.abs(fallingVy)
        startStageSquash(slot, landingSquash(impact), 'floor')
        if (impact >= 360) slot.stageFx.burstSparkles(stageX + liveStageW * 0.5, stageY + liveStageH * 0.92, 3)
      } else if (anyBounced && strongestHit !== null && strongestHit.edge !== 'floor') {
        startStageSquash(slot, landingSquash(strongestHit.speed), strongestHit.edge)
        const fxX = strongestHit.edge === 'left'
          ? stageX + 8
          : strongestHit.edge === 'right'
            ? stageX + liveStageW - 8
            : stageX + liveStageW * 0.5
        const fxY = strongestHit.edge === 'ceiling' ? stageY + 10 : stageY + liveStageH * 0.5
        slot.stageFx.burstSparkles(fxX, fxY, 3)
      }
      previousGrounded = grounded

      if (anyBounced && strongestHit !== null && strongestHit.speed >= 650) {
        const nowBounce = Date.now()
        if (nowBounce - slot.lastDizzyBounceAt >= 3500) {
          slot.lastDizzyBounceAt = nowBounce
          deferredDizzy = true
          slot.stageFx.spawnEmote(stageX + liveStageW * 0.72, Math.max(16, stageY + liveStageH * 0.14), 'anger')
          const line = DIZZY_BOUNCE_LINES[Math.floor(Math.random() * DIZZY_BOUNCE_LINES.length)]
          if (line !== undefined) slot.bubbleCtrl.showIfUnlocked(line, 3600, 'protest')
          if (slot.physics.collisionShake) triggerRootShake(slot)
        }
      }

      if (result.atRest || frameTime - startedAt > 12_000) {
        stopActiveMotion(slot, true)
        layout.applyFreePosition(slot, x, y)
        saveDraggedPosition(slot.petId, slot.bounds.x, slot.bounds.y)
        if (deferredDizzy && !slot.sleeping) {
          const dizzyClip = findPreferredClip(slot, DIZZY_BOUNCE_CLIP_NAMES)
          if (dizzyClip !== undefined) {
            playClip(slot, dizzyClip.name, false, () => {
              playBaseLoop(slot)
              armIdleLoop(slot)
            })
            return
          }
        }
        playBaseLoop(slot)
        armIdleLoop(slot)
        return
      }

      if (typeof window.requestAnimationFrame === 'function') {
        slot.motionRafId = window.requestAnimationFrame(stepFlight)
      }
    }

    if (typeof window.requestAnimationFrame === 'function') {
      slot.motionRafId = window.requestAnimationFrame(stepFlight)
    }
    return true
  }

  let armIdleLoop = (_slot: PetSlotState): void => {}
  const runIdleStep = (slot: PetSlot): void => {
    if (!canRunIdleLoop(slot) || slot.active === undefined) return
    const pack = slot.active
    const baseConfig: PetSchedulerConfig = {
      ...pack.catalog.scheduler,
      top: {
        idle: slot.frequency.idle,
        turn: slot.frequency.turn,
        move: slot.frequency.move,
      },
      action: slot.frequency.action,
    }
    const modulated = modulateSchedulerConfig(baseConfig, pack.catalog.actions, slot.companionState)
    const decision = chooseNext(pack.catalog.actions, modulated, {
      facing: slot.facing,
      fixed: slot.fixed,
      sleeping: false,
      ...(slot.currentClipName === undefined ? {} : { lastAction: slot.currentClipName }),
    }, Math.random)
    if (decision.kind === 'none' || decision.kind === 'idle' || !pack.assets.has(decision.action.name)) {
      armIdleLoop(slot)
      return
    }
    if (decision.kind === 'move' && !slot.fixed) {
      startWalkMove(slot, decision.action.name, decision.movement)
      return
    }
    const shouldFlip = decision.kind === 'turn'
    playClip(slot, decision.action.name, false, () => {
      if (shouldFlip) {
        slot.facing = slot.facing === 'left' ? 'right' : 'left'
        applyVideoFacing(slot)
      }
      playBaseLoop(slot)
      armIdleLoop(slot)
    })
  }
  armIdleLoop = (slot: PetSlotState): void => {
    clearIdleLoop(slot)
    if (!canRunIdleLoop(slot)) return
    const delayMs = 18_000 + Math.floor(Math.random() * 14_001)
    slot.idleTimer = setTimeout(() => {
      slot.idleTimer = undefined
      const fullSlot = slots.get(slot.petId)
      if (fullSlot !== undefined) runIdleStep(fullSlot)
    }, delayMs)
  }

  const triggerRootShake = (slot: PetSlotState): void => {
    if (prefersReducedMotion()) return
    slot.root.classList.remove('avenlo-web-pet-shaking')
    void slot.root.offsetWidth
    slot.root.classList.add('avenlo-web-pet-shaking')
    if (slot.shakeTimer !== undefined) clearTimeout(slot.shakeTimer)
    slot.shakeTimer = setTimeout(() => {
      slot.shakeTimer = undefined
      slot.root.classList.remove('avenlo-web-pet-shaking')
    }, SHAKE_DURATION_MS)
  }

  let gazeRafId: number | undefined
  let latestPointerX = 0
  let latestPointerY = 0
  const flushPointerGaze = (): void => {
    gazeRafId = undefined
    if (disposed) return
    const reduced = prefersReducedMotion()
    for (const slot of slots.values()) {
      if (
        reduced
        || panicHidden
        || !slot.visible
        || slot.root.dataset.panicHidden === 'true'
        || slot.dragging
        || slot.motionKind !== 'idle'
        || slot.sleeping
        || slot.affectPhase === 'sulking'
        || slot.affectPhase === 'tail-slap'
      ) {
        resetStageGaze(slot)
        continue
      }
      const rect = slot.stage.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) continue
      const cx = rect.left + rect.width * 0.5
      const cy = rect.top + rect.height * 0.5
      const normX = Math.max(-1, Math.min(1, (latestPointerX - cx) / 420))
      const normY = Math.max(-1, Math.min(1, (latestPointerY - cy) / 420))
      const gazeX = normX * 3
      const gazeRot = Math.max(-2.2, Math.min(2.2, normX * 2.0 - normY * 0.2))
      slot.stage.style.setProperty('--pet-gaze-x', `${gazeX.toFixed(2)}px`)
      slot.stage.style.setProperty('--pet-gaze-rot', `${gazeRot.toFixed(2)}deg`)
    }
  }
  const onWindowPointerMove = (event: PointerEvent): void => {
    if (disposed || slots.size === 0 || prefersReducedMotion()) return
    latestPointerX = event.clientX
    latestPointerY = event.clientY
    if (gazeRafId === undefined && typeof window.requestAnimationFrame === 'function') {
      gazeRafId = window.requestAnimationFrame(flushPointerGaze)
    }
  }
  window.addEventListener('pointermove', onWindowPointerMove, { passive: true })

  const setSlotPanicHidden = (slot: PetSlot, hidden: boolean): void => {
    if (hidden) {
      slot.root.dataset.panicHidden = 'true'
      stopActiveMotion(slot)
      clearIdleLoop(slot)
      clearImpactTimers(slot)
      resetStageGaze(slot)
      slot.stageFx.clearNow()
      slot.bubbleCtrl.hide()
    } else {
      delete slot.root.dataset.panicHidden
      armIdleLoop(slot)
    }
  }
  const onPanicHidePet = (event: Event): void => {
    const detail = (event as CustomEvent<{ hidden?: unknown } | null | undefined>).detail
    if (detail !== null && detail !== undefined && typeof detail === 'object' && typeof detail.hidden === 'boolean') {
      panicHidden = detail.hidden
      for (const slot of slots.values()) setSlotPanicHidden(slot, panicHidden)
    }
  }
  window.addEventListener('avenlo:panic-hide-pet', onPanicHidePet)

  const onSpeechPhase = (event: Event): void => {
    if (disposed) return
    const raw: unknown = (event as CustomEvent<unknown>).detail
    if (typeof raw !== 'object' || raw === null) return
    const detail = raw as {
      petId?: unknown
      generation?: unknown
      phase?: unknown
      text?: unknown
      canReplay?: unknown
    }
    const phase = detail.phase
    if (phase !== 'preparing' && phase !== 'speaking' && phase !== 'idle') return
    const targetPetId = typeof detail.petId === 'string' && detail.petId.length > 0 ? detail.petId : DEFAULT_PET_KEY
    const slot = slots.get(targetPetId)
    if (slot === undefined) return
    if (typeof detail.generation === 'number' && detail.generation !== slot.generation) return
    slot.bubbleCtrl.setSpeechPhase(
      phase,
      typeof detail.text === 'string' ? detail.text : undefined,
      detail.canReplay === true,
    )
  }
  window.addEventListener('avenlo:pet-speech-phase', onSpeechPhase)

  const onWindowResize = (): void => {
    layout.syncRightbarObservers()
    if (!disposed) for (const slot of slots.values()) layout.syncSlotLayout(slot)
  }
  window.addEventListener('resize', onWindowResize)

  const retireAllSlots = (): void => {
    for (const slot of slots.values()) {
      stopActiveMotion(slot)
      clearIdleLoop(slot); clearImpactTimers(slot); resetStageGaze(slot)
      slot.stageFx.dispose(); slot.voicePack.dispose(); slot.panelCtrl.hide(); slot.panelCtrl.clearChatInputs(); slot.bubbleCtrl.dispose()
      slot.preparing?.controller.abort(); delete slot.preparing
      clearVideoSource(slot); slot.assetCache.revokeAll(); slot.root.remove()
    }
    slots.clear()
  }

  const cancelActiveHostCommand = (slot: PetSlotState): void => {
    if (slot.activeCommandIdentity !== undefined) {
      const identity = slot.activeCommandIdentity
      const generation = slot.activeCommandGeneration ?? slot.generation
      clearActiveCommand(slot)
      slot.video.onended = null
      slot.video.onerror = null
      emitReceipt(slot.petId, generation, identity, 'cancelled', ownerToken ?? undefined)
    } else if (slot.activeCommandId !== undefined) {
      clearActiveCommand(slot)
    }
  }

  const toggleSleep = (slot: PetSlot): void => {
    if (!slot.visible || slot.active === undefined) return
    const goingToSleep = !slot.sleeping
    if (goingToSleep && (slot.speaking || slot.callSpeaking || slot.panelCtrl.isCallOpen())) return
    const actions = slot.active.catalog.actions
    const startClip = chooseSleep(actions, 'start', Math.random)?.name
    const loopClip = chooseSleep(actions, 'loop', Math.random)?.name
    const endClip = chooseSleep(actions, 'end', Math.random)?.name
    const targetSleepClip = startClip ?? loopClip
    if (goingToSleep && targetSleepClip === undefined) return
    const wasFullSleeping = slot.sleepPhase === 'sleeping'
    const targetWakeClip = wasFullSleeping && endClip !== undefined ? endClip : slot.active.idleName
    if (!goingToSleep && targetWakeClip === undefined) return

    cancelActiveHostCommand(slot)
    stopActiveMotion(slot)
    clearIdleLoop(slot)

    const interactionStartedAt = Date.now()
    const mark = Symbol('web pet sleep')
    slot.sleepStarting = mark

    if (goingToSleep) {
      const useStartPhase = startClip !== undefined && loopClip !== undefined
      const commitSleeping = (): void => {
        slot.sleeping = true
        slot.softSleeping = false
        slot.sleepPhase = useStartPhase ? 'starting' : 'sleeping'
        clearIdleLoop(slot)
        clearImpactTimers(slot)
        resetStageGaze(slot)
        if (slot.affectPhase !== 'normal') setAffectPhase(slot, 'normal')
        slot.stageFx.soothe()
        const center = getStageCenter(slot)
        slot.stageFx.spawnEmote(center.x + center.width * 0.2, center.y - center.height * 0.26, 'zzz')
        slot.bubbleCtrl.showIfUnlocked(WEB_SLEEP_START_LINE, 3000, 'sleep')
        slot.panelCtrl.updateSleepButton()
        emitWithOwner(slot, {
          type: 'sleep-state', generation: slot.generation, sleeping: true,
          interactionId: ++slot.interactionId, interactionStartedAt,
        })
      }
      playClip(
        slot,
        targetSleepClip,
        !useStartPhase,
        useStartPhase
          ? () => {
            if (disposed || !slot.sleeping || slot.sleepPhase !== 'starting') return
            slot.sleepPhase = 'sleeping'
            playClip(slot, loopClip, true)
          }
          : undefined,
        (ok) => {
          if (slot.sleepStarting !== mark || disposed) return
          slot.sleepStarting = undefined
          if (!ok) {
            if (useStartPhase) {
              playClip(slot, loopClip, true, undefined, (loopOk) => {
                if (disposed) return
                if (!loopOk) { slot.bubbleCtrl.show(copy.webSleepFailed); playBaseLoop(slot); return }
                slot.sleeping = true
                slot.softSleeping = false
                slot.sleepPhase = 'sleeping'
                clearIdleLoop(slot)
                clearImpactTimers(slot)
                resetStageGaze(slot)
                if (slot.affectPhase !== 'normal') setAffectPhase(slot, 'normal')
                slot.stageFx.soothe()
                const center = getStageCenter(slot)
                slot.stageFx.spawnEmote(center.x + center.width * 0.2, center.y - center.height * 0.26, 'zzz')
                slot.bubbleCtrl.showIfUnlocked(WEB_SLEEP_START_LINE, 3000, 'sleep')
                slot.panelCtrl.updateSleepButton()
                emitWithOwner(slot, {
                  type: 'sleep-state', generation: slot.generation, sleeping: true,
                  interactionId: ++slot.interactionId, interactionStartedAt,
                })
              })
              return
            }
            slot.bubbleCtrl.show(copy.webSleepFailed)
            playBaseLoop(slot)
            return
          }
          commitSleeping()
        },
      )
      return
    }

    const useWakePhase = wasFullSleeping && endClip !== undefined
    playClip(
      slot,
      targetWakeClip,
      !useWakePhase,
      useWakePhase
        ? () => {
          if (disposed || slot.sleeping || slot.sleepPhase !== 'waking') return
          slot.sleepPhase = 'awake'
          playBaseLoop(slot)
          armIdleLoop(slot)
        }
        : undefined,
      (ok) => {
        if (slot.sleepStarting !== mark || disposed) return
        slot.sleepStarting = undefined
        if (!ok) {
          slot.sleeping = false
          slot.softSleeping = false
          slot.sleepPhase = 'awake'
          slot.panelCtrl.updateSleepButton()
          playBaseLoop(slot)
          armIdleLoop(slot)
          return
        }
        slot.sleeping = false
        slot.softSleeping = false
        slot.sleepPhase = useWakePhase ? 'waking' : 'awake'
        slot.bubbleCtrl.showIfUnlocked(WEB_WAKE_LINE, 3000, 'wake')
        slot.panelCtrl.updateSleepButton()
        emitWithOwner(slot, {
          type: 'sleep-state', generation: slot.generation, sleeping: false,
          interactionId: ++slot.interactionId, interactionStartedAt,
        })
        if (!useWakePhase) armIdleLoop(slot)
      },
    )
  }

  const feedTreat = (slot: PetSlot, treat: PetFeedingTreat): void => {
    if (!slot.visible || slot.sleeping || slot.active === undefined) return
    const actions = slot.active.catalog.actions
    const wasUpset = slot.affectPhase !== 'normal'
    const center = getStageCenter(slot)
    const dockRect = slot.panelCtrl.dock.getBoundingClientRect()
    const fromX = dockRect.width > 0 ? dockRect.left + dockRect.width * 0.5 : center.x
    const fromY = dockRect.height > 0 ? dockRect.top + dockRect.height * 0.5 : center.y + center.height * 0.52
    const applyCoaxOrSparkle = (): void => {
      slot.stageFx.spawnTreatArc(fromX, fromY, center.x, center.y - center.height * 0.08, treat)
      if (wasUpset) {
        clearImpactTimers(slot)
        setAffectPhase(slot, 'normal')
        slot.awakeClickTimes.length = 0
        slot.stageFx.soothe()
        slot.stageFx.burstHearts(center.x, center.y - center.height * 0.2, 5)
      } else {
        slot.stageFx.burstSparkles(center.x, center.y - center.height * 0.16, 3)
      }
    }
    if (!hasMultiTreatCatalog(actions)) {
      if (slot.activeCommandId !== undefined) return
      const feeding = selectPreferredFeedingActions(actions)[0]
      if (feeding === undefined) return
      applyCoaxOrSparkle()
      if (wasUpset) slot.bubbleCtrl.showIfUnlocked(COAX_FEED_LINES[treat], 4500, 'feeding')
      emitWithOwner(slot, { type: 'action-request', generation: slot.generation, name: feeding.name })
      return
    }
    const chosen = selectFeedingActionsForTreat(actions, treat)
      .find(action => slot.active?.assets.has(action.name) === true)
    if (chosen === undefined) return
    cancelActiveHostCommand(slot)
    clearIdleLoop(slot)
    slot.awakeClickTimes.length = 0
    applyCoaxOrSparkle()
    slot.bubbleCtrl.showIfUnlocked(wasUpset ? COAX_FEED_LINES[treat] : WEB_FEED_TREAT_LINES[treat], 4500, 'feeding')
    const followUp = slot.reactions.pickFeedFollowUpClip(actions, treat, slot.facing)
    playClip(slot, chosen.name, false, () => {
      if (disposed || slot.sleeping) return
      if (followUp !== undefined && slot.active?.assets.has(followUp.name) === true) {
        playClip(slot, followUp.name, false, () => {
          if (disposed || slot.sleeping) return
          playBaseLoop(slot)
          armIdleLoop(slot)
        })
        return
      }
      playBaseLoop(slot)
      armIdleLoop(slot)
    })
    emitWithOwner(slot, { type: 'feeding', generation: slot.generation, treat })
  }

  const playRandomAction = (slot: PetSlot): void => {
    if (!slot.visible || slot.sleeping || slot.active === undefined) return
    const actions = slot.active.catalog.actions
    const stationary = actions.filter(
      action => action.role === 'action'
        && action.pool !== 'sleep'
        && action.pool !== 'drag'
        && action.pool !== 'move'
        && action.pool !== 'turn'
        && slot.active?.assets.has(action.name) === true,
    )
    const mirrorSafe = stationary.filter(action => slot.facing === 'left' || action.noMirror !== true)
    const candidates = mirrorSafe.length > 0 ? mirrorSafe : stationary
    if (candidates.length === 0) {
      const names = slot.active.actionNames
      if (names.length === 0) return
      const fallbackName = names[Math.floor(Math.random() * names.length)]
      if (fallbackName !== undefined) {
        cancelActiveHostCommand(slot)
        clearIdleLoop(slot)
        slot.bubbleCtrl.showIfUnlocked(slot.reactions.describeActionLine(fallbackName), 3000, 'action')
        playClip(slot, fallbackName, false, () => { playBaseLoop(slot); armIdleLoop(slot) })
      }
      return
    }
    const recent = new Set(slot.recentActionNames)
    const filtered = candidates.filter(action => !recent.has(action.name))
    const pool = filtered.length > 0 ? filtered : candidates
    const picked = pool[Math.floor(Math.random() * pool.length)]
    if (picked === undefined) return
    slot.recentActionNames.push(picked.name)
    if (slot.recentActionNames.length > 6) slot.recentActionNames.shift()
    cancelActiveHostCommand(slot)
    clearIdleLoop(slot)
    slot.bubbleCtrl.showIfUnlocked(slot.reactions.describeActionLine(picked.name), 3000, 'action')
    playClip(slot, picked.name, false, () => { playBaseLoop(slot); armIdleLoop(slot) })
  }

  const clearActiveCommand = (slot: PetSlotState): void => {
    slot.activeCommandId = undefined
    slot.activeCommandIdentity = undefined
    slot.activeCommandGeneration = undefined
  }

  const resolveExistingSlot = (
    petIdInput: string | undefined,
    generation: number,
  ): { petId: string; slot: PetSlot } | Promise<never> | null => {
    const petId = petIdInput ?? DEFAULT_PET_KEY
    const slot = slots.get(petId)
    if (!slot) return null
    if (generation !== slot.generation) return staleGeneration()
    return { petId, slot }
  }

  const resetSlotLifecycleState = (slot: PetSlot): void => {
    slot.preparing?.controller.abort(); delete slot.preparing
    stopActiveMotion(slot)
    clearImpactTimers(slot)
    resetStageGaze(slot)
    slot.stageFx.clearNow()
    setAffectPhase(slot, 'normal')
    slot.voicePack.stop()
    slot.reactions.reset()
    clearVideoSource(slot); slot.bubbleCtrl.hide(); clearActiveCommand(slot)
    slot.prepared = undefined; slot.workState = 'idle'; slot.workTask = null
    slot.sleeping = false; slot.softSleeping = false; slot.sleepPhase = 'awake'
    slot.dragging = false
    slot.awakeClickTimes.length = 0
    slot.tickleClickTimes.length = 0
    slot.recentClickNames.length = 0
    slot.recentActionNames.length = 0
    syncSpeakingVisual(slot); slot.sleepStarting = undefined
    slot.panelCtrl.resetCallBar(); slot.panelCtrl.updateSleepButton()
  }

  const ensureSlot = (petId: string, generation: number): PetSlot => {
    const existing = slots.get(petId)
    if (existing !== undefined) {
      existing.generation = generation
      return existing
    }
    ensureStyles()
    const root = document.createElement('div')
    root.className = 'avenlo-web-pet-root'
    root.dataset.avenloWebPet = petId
    root.dataset.dockOpen = 'false'
    root.setAttribute('role', 'region')
    root.setAttribute('aria-label', copy.webStageLabel)

    const stage = document.createElement('div')
    stage.className = 'avenlo-web-pet-stage'
    const holdCanvas = document.createElement('canvas')
    holdCanvas.className = 'avenlo-web-pet-hold'
    holdCanvas.setAttribute('aria-hidden', 'true')
    const video = document.createElement('video')
    video.className = 'avenlo-web-pet-video'
    video.muted = true
    video.playsInline = true
    video.autoplay = true
    video.loop = true
    video.addEventListener('loadedmetadata', () => {
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        const aspect = video.videoHeight / video.videoWidth
        if (aspect > 0.25 && aspect < 0.85) {
          root.style.setProperty('--avenlo-pet-aspect', aspect.toFixed(4))
          root.dataset.landscapeStage = 'true'
        } else {
          root.style.removeProperty('--avenlo-pet-aspect')
          delete root.dataset.landscapeStage
        }
      }
    })
    const releaseHold = (): void => {
      if (holdCanvas.dataset.holding === 'true') {
        delete holdCanvas.dataset.holding
      }
    }
    video.addEventListener('loadeddata', releaseHold)
    video.addEventListener('playing', releaseHold)
    const hitbox = document.createElement('div')
    hitbox.className = 'avenlo-web-pet-hitbox'
    hitbox.tabIndex = 0
    hitbox.setAttribute('role', 'button')
    hitbox.setAttribute('aria-label', copy.webStageLabel)
    stage.append(holdCanvas, video, hitbox)

    const size = clampWebSize(220)
    const initialHome = { ...DEFAULT_HOME }
    const initialBounds = computeAnchorBounds(size, initialHome, layout.getRightbarAvoidanceWidth())

    const state: PetSlotState = {
      petId,
      generation,
      visible: true,
      speaking: false,
      speakingLevel: 0,
      callSpeaking: false,
      callSpeakingLevel: 0,
      sleeping: false,
      softSleeping: false,
      sleepPhase: 'awake',
      clickSound: true,
      interactionId: 0,
      sleepStarting: undefined,
      fixed: false,
      userDragged: false,
      dragging: false,
      motionKind: 'idle',
      motionRafId: undefined,
      flightVelocity: null,
      squashAnimation: undefined,
      squashTimer: undefined,
      lastPressAt: 0,
      lastDizzyBounceAt: Number.NEGATIVE_INFINITY,
      physics: { ...DEFAULT_WEB_PHYSICS },
      requestedWidth: 220,
      home: initialHome,
      lastHomeKey: undefined,
      workState: 'idle',
      workTask: null,
      root,
      stage,
      video,
      holdCanvas,
      idleTimer: undefined,
      impactTimer: undefined,
      shakeTimer: undefined,
      sulkingCooldownTimer: undefined,
      affectPhase: 'normal',
      lastTailSlapAt: Number.NEGATIVE_INFINITY,
      sulkingReversed: false,
      facing: 'left',
      frequency: { idle: 68, turn: 5, move: 5, action: 22 },
      companionState: undefined,
      gestureId: 0,
      lastPettingAt: Number.NEGATIVE_INFINITY,
      pettingCursor: 0,
      awakeClickTimes: [],
      tickleClickTimes: [],
      recentClickNames: [],
      recentActionNames: [],
      currentObjectUrl: undefined,
      currentClipName: undefined,
      videoPlayPending: false,
      lastPlayErrorAt: 0,
      activeCommandId: undefined,
      activeCommandIdentity: undefined,
      activeCommandGeneration: undefined,
      assetCache: createAssetBlobCache(),
      prepared: undefined,
      active: undefined,
      bounds: initialBounds,
    }

    const canPlayLocalSfx = (): boolean => (
      !disposed
      && state.visible
      && state.clickSound
      && !state.speaking
      && !state.callSpeaking
      && !panelCtrl.isCallOpen()
      && state.companionState?.silent !== true
      && state.companionState?.fullscreenSuppressed !== true
      && !panicHidden
      && state.root.dataset.panicHidden !== 'true'
    )
    const reactions = createWebPetReactionHelper()
    const voicePack = createWebPetVoicePackPlayer({
      canPlay: canPlayLocalSfx,
    })

    const bubbleCtrl = createPetBubbleController({
      petId,
      copy,
      slotState: state,
      isDisposed: () => disposed,
      hasSlot: () => slots.has(petId),
      isPanicHidden: () => panicHidden,
      emit,
      emitWithOwner: (event) => { emitWithOwner(state, event) },
      openChatBar: (draft) => { panelCtrl.openChatBar(draft) },
      openDock: () => { panelCtrl.openDock() },
      scheduleCloseDock: (delayMs) => { panelCtrl.scheduleCloseDock(delayMs) },
      playClipAndReturnToBase: (clipName) => { playClip(state, clipName, false, () => { playBaseLoop(state) }) },
      onStopSpeech: () => {
        emitWithOwner(state, { type: 'bubble-action', generation: state.generation, actionId: 'stop-speech' })
      },
      onReplaySpeech: () => {
        emitWithOwner(state, { type: 'bubble-action', generation: state.generation, actionId: 'replay-speech' })
      },
    })

    const panelCtrl = createPetPanelController({
      copy,
      root,
      slotState: state,
      emitWithOwner: (event) => { emitWithOwner(state, event) },
      toggleSleep: () => { toggleSleep(slot) },
      feedTreat: (treat) => { feedTreat(slot, treat) },
      playRandomAction: () => { playRandomAction(slot) },
      resetPosition: () => {
        stopActiveMotion(slot, true)
        state.userDragged = false
        clearSavedDraggedPosition(state.petId)
        layout.applyAnchorPosition(state)
      },
      toggleClickSound: () => {
        state.clickSound = !state.clickSound
        if (!state.clickSound) voicePack.stop()
        bubbleCtrl.showIfUnlocked(state.clickSound ? copy.webMenuClickSoundOn : copy.webMenuClickSoundOff, 2400, 'default')
      },
      onStartCall: () => { voicePack.stop() },
      showBubble: (text, durationMs, kind) => { bubbleCtrl.show(text, durationMs, kind) },
    })

    const stageFx = createWebPetStageFx()
    const slot: PetSlot = Object.assign(state, { bubbleCtrl, panelCtrl, voicePack, reactions, stageFx })
    panelCtrl.dock.addEventListener('pointerdown', () => {
      if (state.clickSound) {
        voicePack.unlock()
        stageFx.unlockAudio()
      }
    })

    let dragStart: {
      pointerId: number
      startX: number
      startY: number
      origX: number
      origY: number
      lastX: number
      lastY: number
      lastAt: number
      springX: number
      springY: number
      targetX: number
      targetY: number
      springVx: number
      springVy: number
      followRafId: number | undefined
      followLastAt: number
      followTicked: boolean
      capturedEl: HTMLElement | null
      tiltDeg: number
      moved: boolean
      sling: boolean
      catchScoreFired: boolean
      anchorX: number
      anchorY: number
      trail: WebDragSample[]
    } | null = null
    let lastHandledPointerEvent: PointerEvent | null = null
    const stopDragFollow = (active: typeof dragStart): void => {
      if (active === null || active.followRafId === undefined) return
      if (typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(active.followRafId)
      }
      active.followRafId = undefined
    }
    const releaseDragCapture = (active: typeof dragStart): void => {
      if (active?.capturedEl === null || active === null) return
      try {
        if (active.capturedEl.hasPointerCapture?.(active.pointerId)) {
          active.capturedEl.releasePointerCapture(active.pointerId)
        }
      } catch { /* 指针已释放或节点卸载时忽略。 */ }
      active.capturedEl = null
    }
    const updateDragVisualTilt = (active: NonNullable<typeof dragStart>, velX: number, dtSec: number): void => {
      if (prefersReducedMotion()) return
      const targetTiltDeg = Math.max(-16, Math.min(16, velX / 130))
      const alpha = 1 - Math.exp(-dtSec / 0.055)
      active.tiltDeg += (targetTiltDeg - active.tiltDeg) * alpha
      state.stage.style.transformOrigin = '50% 20%'
      state.stage.style.transform = Math.abs(active.tiltDeg) > 0.08
        ? `rotateZ(${active.tiltDeg.toFixed(2)}deg)`
        : ''
    }
    const updateSlingshotVisual = (active: NonNullable<typeof dragStart>): void => {
      if (!active.sling) return
      const curCenter = getStageCenter(state)
      const pullDist = Math.hypot(curCenter.x - active.anchorX, curCenter.y - active.anchorY)
      stageFx.setSlingshotLine({
        anchorX: active.anchorX,
        anchorY: active.anchorY,
        currentX: curCenter.x,
        currentY: curCenter.y,
        power: slingshotPower(pullDist, curCenter.width || state.bounds.width),
      })
    }
    const ensureDragFollow = (active: NonNullable<typeof dragStart>): void => {
      if (active.followRafId !== undefined || typeof window.requestAnimationFrame !== 'function') return
      active.followLastAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
      const stepFollow = (frameTime: number): void => {
        if (disposed || dragStart !== active || !active.moved) {
          active.followRafId = undefined
          return
        }
        active.followTicked = true
        const dt = Math.min(Math.max((frameTime - active.followLastAt) / 1000, 0.004), 1 / 30)
        active.followLastAt = frameTime
        const power = toWebPhysicsParams(state.physics).throwPower
        active.springVx = springStep(active.springVx, active.springX, active.targetX, dt, power)
        active.springVy = springStep(active.springVy, active.springY, active.targetY, dt, power)
        active.springX += active.springVx * dt
        active.springY += active.springVy * dt
        layout.applyFreePosition(state, active.springX, active.springY)
        updateDragVisualTilt(active, active.springVx, dt)
        updateSlingshotVisual(active)
        active.followRafId = window.requestAnimationFrame(stepFollow)
      }
      active.followRafId = window.requestAnimationFrame(stepFollow)
    }
    const detachWindowDragListeners = (): void => {
      window.removeEventListener('pointermove', onWindowDragPointerMove, true)
      window.removeEventListener('pointerup', onWindowDragPointerUp, true)
      window.removeEventListener('pointercancel', onWindowDragPointerCancel, true)
    }
    const finishPointerGesture = (clientX: number, clientY: number, cancelled: boolean): void => {
      if (dragStart === null) return
      const activeDrag = dragStart
      dragStart = null
      stopDragFollow(activeDrag)
      releaseDragCapture(activeDrag)
      detachWindowDragListeners()
      state.dragging = false
      stageFx.setSlingshotLine(null)
      if (cancelled) {
        clearStageTilt(state, true)
        if (activeDrag.moved) {
          setMotionKind(state, 'idle')
          playBaseLoop(state)
          armIdleLoop(state)
        }
        return
      }
      if (!activeDrag.moved) {
        if (activeDrag.catchScoreFired) {
          playBaseLoop(state)
          armIdleLoop(state)
          return
        }
        activateHitbox(clientX, clientY)
        return
      }
      const nowUp = typeof performance !== 'undefined' ? performance.now() : Date.now()
      const lastSample = activeDrag.trail[activeDrag.trail.length - 1]
      if (lastSample === undefined || lastSample.x !== clientX || lastSample.y !== clientY) {
        activeDrag.trail.push({ t: nowUp, x: clientX, y: clientY })
        activeDrag.trail = trimDragTrail(activeDrag.trail, nowUp)
      }
      const physicsParams = toWebPhysicsParams(state.physics)
      let launchVelocity: { vx: number; vy: number } | null = null
      if (activeDrag.sling) {
        const curCenter = getStageCenter(state)
        const pullX = curCenter.x - activeDrag.anchorX
        const pullY = curCenter.y - activeDrag.anchorY
        const dist = Math.hypot(pullX, pullY)
        const power = slingshotPower(dist, curCenter.width || state.bounds.width)
        if (power >= 0.16) {
          launchVelocity = slingshotVelocity(pullAngle(pullX, pullY), power, physicsParams.throwPower)
        }
      } else if (state.physics.shakeThrow !== false) {
        launchVelocity = estimateReleaseVelocity(activeDrag.trail, nowUp, physicsParams)
        if (launchVelocity === null && nowUp - activeDrag.lastAt < 120) {
          const springSpeed = Math.hypot(activeDrag.springVx, activeDrag.springVy)
          if (springSpeed >= DEAD_ZONE_SPEED) {
            launchVelocity = { vx: activeDrag.springVx, vy: activeDrag.springVy }
          }
        }
      }

      if (launchVelocity !== null && Math.hypot(launchVelocity.vx, launchVelocity.vy) >= 1 && !prefersReducedMotion()) {
        clearStageTilt(state, false)
        saveDraggedPosition(state.petId, state.bounds.x, state.bounds.y)
        const center = getStageCenter(state)
        stageFx.burstSparkles(center.x, center.y, 3)
        startFlight(slot, launchVelocity.vx, launchVelocity.vy)
        return
      }

      clearStageTilt(state, true)
      setMotionKind(state, 'idle')
      layout.applyDraggedPosition(state, activeDrag.springX, activeDrag.springY)
      saveDraggedPosition(state.petId, state.bounds.x, state.bounds.y)
      startStageSquash(state, 0.82, 'floor')
      playBaseLoop(state)
      armIdleLoop(state)
    }
    const handlePointerMoveEvent = (event: PointerEvent): void => {
      if (event === lastHandledPointerEvent) return
      lastHandledPointerEvent = event
      if (!dragStart || dragStart.pointerId !== event.pointerId || state.fixed) return
      const nowMove = typeof performance !== 'undefined' ? performance.now() : Date.now()
      const dx = event.clientX - dragStart.startX
      const dy = event.clientY - dragStart.startY
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
      const vh = typeof window !== 'undefined' ? window.innerHeight : 800
      const stageW = state.stage.offsetWidth > 0 ? state.stage.offsetWidth : state.bounds.width
      const stageH = state.stage.offsetHeight > 0 ? state.stage.offsetHeight : state.bounds.height
      const offsetLeft = state.stage.offsetLeft > 0 ? state.stage.offsetLeft : 0
      const offsetTop = state.stage.offsetTop > 0 ? state.stage.offsetTop : 0
      const dragBounds = computeWebThrowBounds(stageW, stageH, vw, vh, isCompactMobileViewport(), offsetLeft, offsetTop)
      const nextX = Math.max(dragBounds.minX, Math.min(dragBounds.maxX, dragStart.origX + dx))
      const nextY = Math.max(dragBounds.minY, Math.min(dragBounds.maxY, dragStart.origY + dy))
      if (!dragStart.moved) {
        if (Math.hypot(dx, dy) <= DRAG_THRESHOLD) return
        dragStart.moved = true
        state.dragging = true
        state.userDragged = true
        setMotionKind(state, 'drag')
        cancelActiveHostCommand(state)
        clearIdleLoop(state)
        resetStageGaze(state)
        if (!state.sleeping) {
          const dragAction = chooseDrag(state.active?.catalog.actions ?? [])
          if (dragAction !== undefined && state.active?.assets.has(dragAction.name) === true) {
            playClip(state, dragAction.name, true)
          }
        }
      }
      dragStart.trail.push({ t: nowMove, x: event.clientX, y: event.clientY })
      dragStart.trail = trimDragTrail(dragStart.trail, nowMove)
      const dtSec = Math.max(0.008, (nowMove - dragStart.lastAt) / 1000)
      const instVx = (nextX - dragStart.lastX) / dtSec
      const instVy = (nextY - dragStart.lastY) / dtSec
      dragStart.lastX = nextX
      dragStart.lastY = nextY
      dragStart.lastAt = nowMove
      dragStart.targetX = nextX
      dragStart.targetY = nextY

      // 若弹簧跟随循环尚未走帧（首帧或合成单测），直接同步响应位置与摆角，随后由过阻尼弹簧丝滑追赶。
      if (!dragStart.followTicked) {
        dragStart.springX = nextX
        dragStart.springY = nextY
        dragStart.springVx = instVx
        dragStart.springVy = instVy
        layout.applyFreePosition(state, nextX, nextY)
        updateDragVisualTilt(dragStart, instVx, dtSec)
      }
      updateSlingshotVisual(dragStart)
      ensureDragFollow(dragStart)
    }
    function onWindowDragPointerMove(event: PointerEvent): void {
      handlePointerMoveEvent(event)
    }
    function onWindowDragPointerUp(event: PointerEvent): void {
      if (event === lastHandledPointerEvent) return
      lastHandledPointerEvent = event
      if (!dragStart || dragStart.pointerId !== event.pointerId) return
      finishPointerGesture(event.clientX, event.clientY, false)
    }
    function onWindowDragPointerCancel(event: PointerEvent): void {
      if (event === lastHandledPointerEvent) return
      lastHandledPointerEvent = event
      if (dragStart?.pointerId === event.pointerId) {
        finishPointerGesture(event.clientX, event.clientY, true)
      }
    }
    const onWindowMouseUpFallback = (event: MouseEvent): void => {
      if (dragStart === null || event.button !== 0 || event.buttons !== 0) return
      finishPointerGesture(event.clientX, event.clientY, false)
    }
    window.addEventListener('mouseup', onWindowMouseUpFallback, true)
    stage.addEventListener('pointerdown', (event) => {
      if (state.clickSound) {
        voicePack.unlock()
        stageFx.unlockAudio()
      }
      if (event.button !== 0) return
      let catchScoreFired = false
      if (slot.motionKind === 'flight' && slot.flightVelocity !== null) {
        const speed = Math.hypot(slot.flightVelocity.vx, slot.flightVelocity.vy)
        if (speed >= SCORE_MIN_SPEED) {
          const score = clickScore(speed, slot.bounds.width)
          stageFx.spawnCatchScore(event.clientX, event.clientY, score, speed, slot.bounds.width)
          voicePack.play('tap')
          startStageSquash(state, SQ_SQUASH, 'floor')
          catchScoreFired = true
        }
      }
      if (slot.motionKind !== 'idle') {
        stopActiveMotion(slot)
      }
      const nowDown = typeof performance !== 'undefined' ? performance.now() : Date.now()
      const sling = !state.fixed && !catchScoreFired && nowDown - state.lastPressAt < SLINGSHOT_DOUBLE_MS
      state.lastPressAt = sling ? 0 : nowDown
      const rect = root.getBoundingClientRect()
      const hasLayoutBox = rect.width > 0 || rect.height > 0
      const fallback = state.userDragged
        ? state.bounds
        : computeAnchorBounds(state.bounds.width, state.home, layout.getRightbarAvoidanceWidth())
      const origX = hasLayoutBox ? rect.left : fallback.x
      const origY = hasLayoutBox ? rect.top : fallback.y
      const center = getStageCenter(state)
      const captureTarget: HTMLElement = event.target === hitbox ? hitbox : stage
      let capturedEl: HTMLElement | null = null
      try {
        captureTarget.setPointerCapture?.(event.pointerId)
        capturedEl = captureTarget
      } catch {
        try {
          stage.setPointerCapture?.(event.pointerId)
          capturedEl = stage
        } catch { /* 合成事件或无指针捕获时退回 window 监听兜底。 */ }
      }
      dragStart = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        origX,
        origY,
        lastX: origX,
        lastY: origY,
        lastAt: nowDown,
        springX: origX,
        springY: origY,
        targetX: origX,
        targetY: origY,
        springVx: 0,
        springVy: 0,
        followRafId: undefined,
        followLastAt: nowDown,
        followTicked: false,
        capturedEl,
        tiltDeg: 0,
        moved: false,
        sling,
        catchScoreFired,
        anchorX: center.x,
        anchorY: center.y,
        trail: [{ t: nowDown, x: event.clientX, y: event.clientY }],
      }
      window.addEventListener('pointermove', onWindowDragPointerMove, true)
      window.addEventListener('pointerup', onWindowDragPointerUp, true)
      window.addEventListener('pointercancel', onWindowDragPointerCancel, true)
    })
    stage.addEventListener('pointermove', handlePointerMoveEvent)
    const activateHitbox = (clientX?: number, clientY?: number): void => {
      panelCtrl.openDock()
      panelCtrl.scheduleCloseDock(3200)
      if (state.sleeping && state.softSleeping) {
        state.softSleeping = false
        state.sleeping = false
        state.sleepPhase = 'awake'
        voicePack.play('tap')
        bubbleCtrl.showIfUnlocked(WEB_WAKE_LINE, 3000, 'wake')
        panelCtrl.updateSleepButton()
        playBaseLoop(state)
        armIdleLoop(state)
        emitWithOwner(state, { type: 'sleep-state', generation: state.generation, sleeping: false })
        return
      }
      if (state.sleeping) {
        voicePack.play('tap')
        toggleSleep(slot)
        return
      }
      cancelActiveHostCommand(state)
      clearIdleLoop(state)
      const actions = state.active?.catalog.actions ?? []
      const richAffect = hasRichAffectCatalog(actions)
      const rect = hitbox.getBoundingClientRect()
      const relY = clientY !== undefined && rect.height > 0 ? (clientY - rect.top) / rect.height : -1
      const center = getStageCenter(state)
      const fxX = clientX !== undefined && Number.isFinite(clientX) && clientX > 0 ? clientX : center.x
      const fxY = clientY !== undefined && Number.isFinite(clientY) && clientY > 0 ? clientY : center.y - center.height * 0.18
      const nowClick = Date.now()
      const playResolvedClip = (clip: PetActionMeta | undefined, onDone?: () => void): boolean => {
        const finish = onDone ?? (() => { playBaseLoop(state); armIdleLoop(state) })
        if (clip !== undefined && state.active?.assets.has(clip.name) === true) {
          state.recentClickNames.push(clip.name)
          if (state.recentClickNames.length > 6) state.recentClickNames.shift()
          playClip(state, clip.name, false, finish)
          return true
        }
        const names = state.active?.actionNames ?? []
        if (names.length > 0) {
          const picked = names[Math.floor(Math.random() * names.length)]
          if (picked !== undefined) {
            playClip(state, picked, false, finish)
            return true
          }
        }
        return false
      }

      // 温柔摸头可随时将赌气 / 警告 / 抗议状态哄回常态，并平滑消散碎屏裂纹。
      const isHeadZone = relY >= 0 && relY <= 0.34
      if (isHeadZone && (state.affectPhase === 'sulking' || state.affectPhase === 'warn' || state.affectPhase === 'protest')) {
        clearImpactTimers(state)
        state.awakeClickTimes.length = 0
        state.tickleClickTimes.length = 0
        setAffectPhase(state, 'normal')
        stageFx.soothe()
        stageFx.burstHearts(fxX, fxY, 5)
        voicePack.play('tap')
        const coaxClip = reactions.pickHeadPatClip(actions, state.recentClickNames, state.facing)
          ?? (state.active ? chooseClick(actions, Math.random, state.recentClickNames) : undefined)
        playResolvedClip(coaxClip)
        bubbleCtrl.showIfUnlocked('好吧好吧，摸这么温柔就消气啦~', 4200, 'petting')
        emitWithOwner(state, {
          type: 'gesture',
          generation: state.generation,
          kind: 'soothe',
          gestureId: ++state.gestureId,
        })
        return
      }

      // 常态下温柔摸头不触发连戳生气升级，保持暖心抚摸与周期性 petting 手势上报。
      if (richAffect && isHeadZone && state.affectPhase === 'normal') {
        state.awakeClickTimes.length = 0
        state.tickleClickTimes.length = 0
        startStageSquash(state, SQ_SQUASH, 'floor')
        const headClip = reactions.pickHeadPatClip(actions, state.recentClickNames, state.facing)
          ?? chooseClick(actions, Math.random, state.recentClickNames)
        playResolvedClip(headClip)
        stageFx.burstHearts(fxX, fxY, 3)
        voicePack.play('tap')
        const headLine = reactions.nextHeadPatLine(nowClick)
        if (headLine !== undefined) bubbleCtrl.showIfUnlocked(headLine, 3600, 'petting')
        if (nowClick - state.lastPettingAt >= 30_000) {
          state.lastPettingAt = nowClick
          emitWithOwner(state, {
            type: 'gesture',
            generation: state.generation,
            kind: 'petting',
            gestureId: ++state.gestureId,
          })
        }
        return
      }

      // 背身赌气中继续戳身子：维持背身抗议，提示摸头或投喂冰西瓜哄好。
      if (state.affectPhase === 'sulking') {
        voicePack.play('tap')
        stageFx.spawnEmote(center.x + center.width * 0.18, center.y - center.height * 0.28, 'anger')
        const sulkClip = findPreferredClip(state, PROTEST_CLIP_NAMES)
          ?? (state.active ? chooseClick(actions, Math.random, state.recentClickNames) : undefined)
        playResolvedClip(sulkClip)
        bubbleCtrl.showIfUnlocked('哼，背过去生闷气了……摸摸头或者喂块冰西瓜才哄得好！', 4600, 'protest')
        return
      }

      if (richAffect && relY >= 0.52 && relY <= 0.88 && state.affectPhase !== 'tail-slap') {
        while (state.tickleClickTimes.length > 0 && nowClick - (state.tickleClickTimes[0] ?? 0) > POKE_WINDOW_MS) {
          state.tickleClickTimes.shift()
        }
        state.tickleClickTimes.push(nowClick)
        // 前两次轻挠痒痒笑嘻嘻回应；高频连戳腹部则顺滑接入正常怒气升级，不再永久吞掉戳击。
        if (state.tickleClickTimes.length <= 2) {
          voicePack.play('tap')
          stageFx.burstSparkles(fxX, fxY, 3)
          const tickleClip = reactions.pickClipByNames(actions, ['点击回应-挠痒咯咯笑', '点击回应-开心跃动'], state.recentClickNames, state.facing)
            ?? chooseClick(actions, Math.random, state.recentClickNames)
          playResolvedClip(tickleClip)
          bubbleCtrl.showIfUnlocked(WEB_TICKLE_LINE, 3800, 'tickle')
          emitWithOwner(state, {
            type: 'gesture',
            generation: state.generation,
            kind: 'tickle',
            gestureId: ++state.gestureId,
          })
          return
        }
      }

      while (state.awakeClickTimes.length > 0 && nowClick - (state.awakeClickTimes[0] ?? 0) > POKE_WINDOW_MS) {
        state.awakeClickTimes.shift()
      }
      state.awakeClickTimes.push(nowClick)
      const pokeCount = state.awakeClickTimes.length

      // L3：6 秒内连戳第 6 下 → 巨尾拍屏第四面墙碎裂 + 碎屏音效 + 根容器阻尼轻震，收尾转 L4 背身赌气。
      if (pokeCount >= 6) {
        state.awakeClickTimes.length = 0
        state.tickleClickTimes.length = 0
        const canTailSlap = nowClick - state.lastTailSlapAt >= TAIL_SLAP_COOLDOWN_MS
        if (canTailSlap) {
          state.lastTailSlapAt = nowClick
          clearImpactTimers(state)
          setAffectPhase(state, 'tail-slap')
          const tailSlapClip = findPreferredClip(state, TAIL_SLAP_CLIP_NAMES)
            ?? findPreferredClip(state, ['点击回应-傲娇生气'])
            ?? (state.active ? chooseClick(actions, Math.random, state.recentClickNames) : undefined)
          voicePack.play('tap')
          bubbleCtrl.showIfUnlocked('忍无可忍啦！吃大肥鱼一记巨尾拍屏——啪！！', 5200, 'protest')
          emitWithOwner(state, {
            type: 'gesture',
            generation: state.generation,
            kind: 'tail-slap',
            gestureId: ++state.gestureId,
          })
          const impactDelayMs = tailSlapClip?.name === TAIL_SLAP_SCREEN_CLIP
            ? TAIL_SLAP_IMPACT_FRAME_DELAY_MS
            : TAIL_SLAP_FALLBACK_IMPACT_DELAY_MS
          const startedClip = playResolvedClip(tailSlapClip, () => {
            if (disposed || state.sleeping) return
            if (state.affectPhase === 'tail-slap') {
              setAffectPhase(state, 'sulking')
            }
            playBaseLoop(state)
            armIdleLoop(state)
          })
          state.impactTimer = setTimeout(() => {
            state.impactTimer = undefined
            if (disposed || !state.visible || state.sleeping) return
            if (state.affectPhase !== 'tail-slap' && state.affectPhase !== 'sulking') return
            const impact = getStageCenter(state)
            const offsetX = state.facing === 'right' ? impact.width * 0.44 : -impact.width * 0.44
            stageFx.triggerTailSlapShatter(impact.x + offsetX, impact.y - impact.height * 0.06)
            if (canPlayLocalSfx()) stageFx.playShatterSound()
            triggerRootShake(state)
            if (!startedClip && state.affectPhase === 'tail-slap') {
              setAffectPhase(state, 'sulking')
            }
          }, impactDelayMs)
          return
        }
        setAffectPhase(state, 'sulking')
        voicePack.play('tap')
        stageFx.spawnEmote(center.x + center.width * 0.18, center.y - center.height * 0.28, 'anger')
        const protestClip = findPreferredClip(state, PROTEST_CLIP_NAMES)
          ?? (state.active ? chooseClick(actions, Math.random, state.recentClickNames) : undefined)
        playResolvedClip(protestClip)
        bubbleCtrl.showIfUnlocked('哼，背过去生闷气了……摸摸头或者喂块冰西瓜才哄得好！', 4600, 'protest')
        return
      }

      // L2：连戳第 5 下 → 抗议动作 + 青筋微粒。
      if (pokeCount === 5) {
        setAffectPhase(state, 'protest')
        voicePack.play('tap')
        stageFx.spawnEmote(center.x + center.width * 0.18, center.y - center.height * 0.26, 'anger')
        const protestClip = findPreferredClip(state, PROTEST_CLIP_NAMES)
          ?? (state.active ? chooseClick(actions, Math.random, state.recentClickNames) : undefined)
        playResolvedClip(protestClip)
        bubbleCtrl.showIfUnlocked('喂！真的别戳了哦，本鱼要生气甩尾巴了！', 4400, 'protest')
        return
      }

      // L1：连戳第 4 下 → 傲娇警告 + 音符微粒。
      if (pokeCount === 4) {
        setAffectPhase(state, 'warn')
        voicePack.play('tap')
        stageFx.spawnEmote(fxX, fxY - 10, 'note')
        const warnClip = findPreferredClip(state, ['点击回应-傲娇生气'])
          ?? (state.active ? chooseClick(actions, Math.random, state.recentClickNames) : undefined)
        playResolvedClip(warnClip)
        bubbleCtrl.showIfUnlocked('别再戳啦，再戳大肥鱼要晕了啦！', 4200, 'protest')
        return
      }

      const isHeadPat = richAffect && isHeadZone && pokeCount < 3
      const clickAction = isHeadPat
        ? (reactions.pickHeadPatClip(actions, state.recentClickNames, state.facing)
          ?? chooseClick(actions, Math.random, state.recentClickNames))
        : (state.active ? chooseClick(actions, Math.random, state.recentClickNames) : undefined)
      startStageSquash(state, SQ_SQUASH, 'floor')
      playResolvedClip(clickAction)

      if (pokeCount >= 3 && nowClick - state.lastPettingAt >= 30_000) {
        state.lastPettingAt = nowClick
        voicePack.play('tap')
        stageFx.burstHearts(fxX, fxY, 4)
        const line = richAffect
          ? reactions.nextPettingLine()
          : (state.pettingCursor++ % 2 === 0 ? copy.pettingTicklish : copy.pettingWarm)
        bubbleCtrl.showIfUnlocked(line, 4000, 'petting')
        emitWithOwner(state, {
          type: 'gesture',
          generation: state.generation,
          kind: 'petting',
          gestureId: ++state.gestureId,
        })
        return
      }

      if (isHeadPat) {
        stageFx.burstHearts(fxX, fxY, 3)
        voicePack.play('tap')
      } else {
        stageFx.burstSparkles(fxX, fxY, 2)
        voicePack.play('tap')
      }
      const reactionLine = isHeadPat
        ? reactions.nextHeadPatLine(nowClick)
        : reactions.nextTapLine(nowClick, {
          hour: new Date(nowClick).getHours(),
          energy: state.companionState?.mood?.energy,
          warmth: state.companionState?.mood?.warmth,
          hunger: state.companionState?.vitals?.hunger,
          sleepiness: state.companionState?.vitals?.sleepiness,
          resting: state.companionState?.resting,
        })
      if (reactionLine !== undefined) {
        bubbleCtrl.showIfUnlocked(reactionLine, 3500, 'tap')
      }
    }

    hitbox.addEventListener('keydown', (event) => {
      if (event.isComposing || event.key === 'Process' || Reflect.get(event, 'keyCode') === 229) return
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      event.stopPropagation()
      if (state.clickSound) stageFx.unlockAudio()
      activateHitbox()
    })

    stage.addEventListener('pointerup', (event) => {
      if (event === lastHandledPointerEvent) return
      lastHandledPointerEvent = event
      if (!dragStart || dragStart.pointerId !== event.pointerId) return
      finishPointerGesture(event.clientX, event.clientY, false)
    })
    stage.addEventListener('pointercancel', (event) => {
      if (event === lastHandledPointerEvent) return
      lastHandledPointerEvent = event
      if (dragStart?.pointerId === event.pointerId) {
        finishPointerGesture(event.clientX, event.clientY, true)
      }
    })
    const prevDispose = slot.stageFx.dispose
    slot.stageFx = {
      ...slot.stageFx,
      dispose() {
        stopDragFollow(dragStart)
        releaseDragCapture(dragStart)
        detachWindowDragListeners()
        dragStart = null
        window.removeEventListener('mouseup', onWindowMouseUpFallback, true)
        prevDispose()
      },
    }

    stage.addEventListener('dragover', (event) => {
      const types = event.dataTransfer?.types
      if (types === undefined || !Array.from(types).includes('Files')) return
      event.preventDefault()
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'copy'
      stage.dataset.dropActive = 'true'
    })
    stage.addEventListener('dragleave', (event) => {
      if (event.relatedTarget instanceof Node && stage.contains(event.relatedTarget)) return
      delete stage.dataset.dropActive
    })
    stage.addEventListener('drop', (event) => {
      delete stage.dataset.dropActive
      const fileList = event.dataTransfer?.files
      if (fileList === undefined || fileList.length === 0) return
      event.preventDefault()
      event.stopPropagation()
      if (!state.visible || state.sleeping) return
      const files = Array.from(fileList).slice(0, 3)
      void (async () => {
        const inlineImages: PetDroppedInlineImage[] = []
        const textChunks: string[] = []
        for (const file of files) {
          if (
            (file.type === 'image/png' || file.type === 'image/jpeg' || file.type === 'image/webp')
            && file.size > 0
            && file.size <= MAX_DROP_IMAGE_BYTES
          ) {
            try {
              const buffer = await file.arrayBuffer()
              inlineImages.push({
                name: file.name || 'image',
                mime: file.type,
                dataBase64: bytesToBase64(new Uint8Array(buffer)),
              })
            } catch { /* skip unreadable file */ }
            continue
          }
          if (
            (file.type.startsWith('text/') || DROP_TEXT_EXT_RE.test(file.name))
            && file.size > 0
            && file.size <= MAX_DROP_TEXT_BYTES
          ) {
            try {
              const content = (await file.text()).trim()
              if (content.length > 0) {
                textChunks.push(`【${file.name || 'file'}】\n${content.slice(0, 6000)}`)
              }
            } catch { /* skip unreadable file */ }
          }
        }
        if (disposed || !state.visible) return
        if (inlineImages.length === 0 && textChunks.length === 0) {
          bubbleCtrl.show(copy.webDropEmpty, 5500, 'default')
          return
        }
        bubbleCtrl.show(copy.webDropReading, 3500, 'default')
        const inlineText = textChunks.length > 0 ? textChunks.join('\n\n') : undefined
        emitWithOwner(state, {
          type: 'drop-files',
          generation: state.generation,
          paths: [],
          ...(inlineImages.length > 0 ? { inlineImages } : {}),
          ...(inlineText === undefined ? {} : { inlineText }),
          mode: 'ask',
        })
      })()
    })

    panelCtrl.bindSurfaceEvents([stage, hitbox], stage)

    root.append(bubbleCtrl.element, stage, panelCtrl.dock, panelCtrl.callBar, panelCtrl.chatBar, panelCtrl.menu)
    if (panicHidden) root.dataset.panicHidden = 'true'
    const savedPos = readSavedDraggedPosition(petId)
    if (savedPos !== undefined) {
      state.userDragged = true
      layout.applyDraggedPosition(state, savedPos.x, savedPos.y, size)
    } else {
      layout.applyAnchorPosition(state, size)
    }
    document.body.appendChild(root)
    slots.set(petId, slot)
    return slot
  }

  const applyCommand = (slot: PetSlot, petId: string, cmd: PetDesktopCommand, tokenField: string | undefined): void => {
    switch (cmd.kind) {
      case 'soft-sleep': {
        slot.sleeping = cmd.sleeping
        slot.softSleeping = cmd.sleeping
        slot.sleepPhase = cmd.sleeping ? 'sleeping' : 'awake'
        if (cmd.sleeping) {
          clearIdleLoop(slot)
          clearImpactTimers(slot)
          resetStageGaze(slot)
          slot.stageFx.soothe()
          slot.bubbleCtrl.hide()
        } else {
          armIdleLoop(slot)
        }
        slot.panelCtrl.updateSleepButton()
        if (!slot.activeCommandId) playBaseLoop(slot)
        return
      }
      case 'panic-hide':
        setSlotPanicHidden(slot, cmd.hidden)
        return
      case 'companion-state': {
        const previous = slot.companionState
        const nextPetName = cmd.petName ?? previous?.petName
        const nextMood = cmd.mood === undefined ? previous?.mood : { ...cmd.mood }
        const nextVitals = cmd.vitals === undefined ? previous?.vitals : { ...cmd.vitals }
        const nextMoodLabel = cmd.moodLabel ?? previous?.moodLabel
        const nextAnger = cmd.anger ?? previous?.anger
        const nextActivity = cmd.activity ?? previous?.activity
        const nextPrimarySide = cmd.primarySide ?? previous?.primarySide
        const nextVibePreset = cmd.vibePreset ?? previous?.vibePreset
        const nextSuppressed = cmd.fullscreenSuppressed ?? previous?.fullscreenSuppressed
        const nextSilent = cmd.silent ?? previous?.silent
        const nextResting = cmd.resting ?? previous?.resting
        slot.companionState = {
          ...(nextPetName === undefined ? {} : { petName: nextPetName }),
          ...(nextMood === undefined ? {} : { mood: nextMood }),
          ...(nextVitals === undefined ? {} : { vitals: nextVitals }),
          ...(nextMoodLabel === undefined ? {} : { moodLabel: nextMoodLabel }),
          ...(nextAnger === undefined ? {} : { anger: nextAnger }),
          ...(nextActivity === undefined ? {} : { activity: nextActivity }),
          ...(nextPrimarySide === undefined ? {} : { primarySide: nextPrimarySide }),
          ...(nextVibePreset === undefined ? {} : { vibePreset: nextVibePreset }),
          ...(nextSuppressed === undefined ? {} : { fullscreenSuppressed: nextSuppressed }),
          ...(nextSilent === undefined ? {} : { silent: nextSilent }),
          ...(nextResting === undefined ? {} : { resting: nextResting }),
        }
        armIdleLoop(slot)
        return
      }
      case 'speaking': {
        slot.speaking = cmd.speaking
        if (cmd.speaking) clearIdleLoop(slot)
        const level = cmd.level ?? 0
        slot.speakingLevel = cmd.speaking && Number.isFinite(level) && level > 0 ? Math.min(1, level) : 0
        syncSpeakingVisual(slot)
        const caption = cmd.caption
        if (cmd.speaking && caption?.text !== undefined) slot.bubbleCtrl.showSpeechCaption(caption.text, caption.id)
        else if (caption !== undefined) slot.bubbleCtrl.hideSpeechCaption(caption.id)
        if (!slot.activeCommandId) {
          const playingAction = slot.currentClipName !== undefined
            && slot.currentClipName !== slot.active?.idleName
            && slot.currentClipName !== slot.active?.speakingName
          if (!playingAction) playBaseLoop(slot)
        }
        if (!cmd.speaking) armIdleLoop(slot)
        return
      }
      case 'behavior':
        slot.fixed = cmd.fixed
        slot.frequency = { ...cmd.frequency }
        slot.physics = { ...cmd.physics }
        slot.clickSound = cmd.switches.clickSound
        if (!slot.clickSound) slot.voicePack.stop()
        if (slot.fixed && slot.motionKind !== 'idle') stopActiveMotion(slot, true)
        if (cmd.home) {
          updateSlotHome(slot, cmd.home)
          layout.syncSlotLayout(slot)
        }
        armIdleLoop(slot)
        return
      case 'work': {
        slot.workState = cmd.state
        const taskText = cmd.task?.trim() ? cmd.task.trim() : null
        slot.workTask = cmd.state === 'idle' ? null : taskText
        slot.root.dataset.workState = cmd.state
        if (cmd.state === 'idle') {
          slot.bubbleCtrl.hideIfKind('work')
          if (!slot.activeCommandId) playBaseLoop(slot)
          armIdleLoop(slot)
          return
        }
        clearIdleLoop(slot)
        slot.bubbleCtrl.showWork(cmd.state, taskText)
        const terminal = cmd.state === 'success' || cmd.state === 'error'
        const resetTerminalWorkToIdle = (): void => {
          slot.workState = 'idle'
          slot.workTask = null
          slot.root.dataset.workState = 'idle'
          if (!slot.activeCommandId) playBaseLoop(slot)
          armIdleLoop(slot)
        }
        if (slot.active !== undefined && !slot.activeCommandId && !slot.speaking && !slot.callSpeaking) {
          const workClip = resolveWorkClipName(slot.active, cmd.state)
          if (workClip !== undefined) {
            const activeWorkState = cmd.state
            const finishWorkClip = (): void => {
              if (slot.workState === activeWorkState && !slot.activeCommandId) {
                resetTerminalWorkToIdle()
              }
            }
            playClip(
              slot,
              workClip,
              !terminal,
              terminal ? finishWorkClip : undefined,
              undefined,
              terminal ? () => { finishWorkClip() } : undefined,
            )
            return
          }
        }
        if (terminal) {
          resetTerminalWorkToIdle()
        }
        return
      }
      case 'stop': {
        if (slot.activeCommandIdentity !== undefined && (!cmd.commandId || slot.activeCommandId === cmd.commandId)) {
          const identity = slot.activeCommandIdentity
          const generation = slot.activeCommandGeneration ?? cmd.generation
          clearActiveCommand(slot)
          slot.video.onended = null
          slot.video.onerror = null
          emitReceipt(petId, generation, identity, 'cancelled', tokenField)
        } else if (!cmd.commandId || slot.activeCommandId === cmd.commandId) {
          clearActiveCommand(slot)
        }
        playBaseLoop(slot)
        armIdleLoop(slot)
        return
      }
      case 'chat-affect': {
        if (
          !slot.visible
          || panicHidden
          || slot.root.dataset.panicHidden === 'true'
          || slot.sleeping
          || slot.active === undefined
          || slot.activeCommandId !== undefined
          || slot.speaking
          || slot.callSpeaking
          || slot.workState !== 'idle'
        ) {
          return
        }
        const affectClip = chooseChatAffectAction(
          slot.active.catalog.actions,
          cmd.mood,
          cmd.intensity,
          slot.currentClipName,
          Math.random,
          slot.facing,
        )
        if (affectClip !== undefined && slot.active.assets.has(affectClip.name)) {
          clearIdleLoop(slot)
          playClip(slot, affectClip.name, false, () => { playBaseLoop(slot); armIdleLoop(slot) })
        }
        return
      }
      case 'walk-to':
      case 'edge-peek':
      case 'window-supervisor':
        return
      case 'play': {
        if (slot.activeCommandIdentity !== undefined && slot.activeCommandId !== cmd.identity.commandId) {
          emitReceipt(petId, slot.activeCommandGeneration ?? cmd.generation, slot.activeCommandIdentity, 'cancelled', tokenField)
        }
        clearIdleLoop(slot)
        slot.activeCommandId = cmd.identity.commandId
        slot.activeCommandIdentity = { ...cmd.identity }
        slot.activeCommandGeneration = cmd.generation
        if (!slot.active?.assets.has(cmd.name)) {
          clearActiveCommand(slot)
          emitReceipt(petId, cmd.generation, cmd.identity, 'failed', tokenField, 'Action clip unavailable')
          armIdleLoop(slot)
          return
        }
        const finishCommand = (status: 'ended' | 'failed', reason?: string): void => {
          if (slot.activeCommandId !== cmd.identity.commandId) return
          clearActiveCommand(slot)
          emitReceipt(petId, cmd.generation, cmd.identity, status, tokenField, reason)
          playBaseLoop(slot)
          armIdleLoop(slot)
        }
        playClip(
          slot, cmd.name, false,
          () => { finishCommand('ended') },
          (ok) => {
            if (ok && slot.activeCommandId === cmd.identity.commandId) emitReceipt(petId, cmd.generation, cmd.identity, 'playing', tokenField)
          },
          (reason) => { finishCommand('failed', reason) },
        )
      }
    }
  }

  return {
    currentOwner: () => ownerToken,
    claimOwner({ expectedOwner }) {
      if (expectedOwner !== null && (typeof expectedOwner !== 'string' || expectedOwner.length === 0)) {
        return Promise.reject(new TypeError('invalid pet owner claim'))
      }
      if (ownerToken !== expectedOwner) return Promise.reject(new Error('pet owner claim conflict'))
      retireAllSlots()
      ownerClaimMode = true
      ownerToken = `web-owner-${randomUUID()}`
      return Promise.resolve({ ownerToken })
    },
    open(request) {
      if (!isAuthorized(request.ownerToken)) return unauthorized()
      const petId = request.petId ?? DEFAULT_PET_KEY
      const existing = slots.get(petId)
      if (existing !== undefined && request.generation < existing.generation) return staleGeneration()
      const generationChanged = existing !== undefined && request.generation > existing.generation
      const slot = ensureSlot(petId, request.generation)
      if (generationChanged) {
        slot.panelCtrl.clearChatInputs()
        resetSlotLifecycleState(slot)
        slot.bubbleCtrl.clearPendingTodoConfirms()
        slot.root.dataset.workState = 'idle'
      }
      slot.visible = request.visible !== false
      slot.root.dataset.hidden = slot.visible ? 'false' : 'true'
      if (request.bounds?.width !== undefined) slot.requestedWidth = request.bounds.width
      const size = clampWebSize(slot.requestedWidth)
      if (request.home !== undefined) updateSlotHome(slot, request.home)
      layout.syncSlotLayout(slot, size)
      if (slot.visible && slot.active !== undefined && slot.currentObjectUrl === undefined) {
        playBaseLoop(slot)
        armIdleLoop(slot)
      }
      const tokenField = request.ownerToken ?? ownerToken ?? undefined
      const ownerPayload = tokenField === undefined ? {} : { ownerToken: tokenField }
      queueMicrotask(() => {
        if (disposed) return
        emit({ type: 'ready', generation: request.generation, petId, ...ownerPayload })
        emit({ type: 'visibility-state', generation: request.generation, visible: slot.visible, petId, ...ownerPayload })
        emit({ type: 'sleep-state', generation: request.generation, sleeping: slot.sleeping, petId, ...ownerPayload })
      })
      return Promise.resolve({ generation: request.generation })
    },
    hide(petId, generation, providedToken) {
      if (!isAuthorized(providedToken)) return unauthorized()
      if (petId !== undefined && generation !== undefined) {
        const existing = slots.get(petId)
        if (existing !== undefined && existing.generation !== generation) return staleGeneration()
      }
      const targets = petId !== undefined ? [slots.get(petId)] : [...slots.values()]
      for (const slot of targets) {
        if (!slot || (generation !== undefined && slot.generation !== generation)) continue
        clearIdleLoop(slot)
        slot.panelCtrl.hide()
        resetSlotLifecycleState(slot)
        clearVideoSource(slot)
        slot.visible = false
        slot.root.dataset.hidden = 'true'
        slot.assetCache.revokeAll()
        emit({
          type: 'visibility-state', generation: slot.generation, visible: false, petId: slot.petId,
          ...(providedToken === undefined ? {} : { ownerToken: providedToken }),
        })
      }
      return Promise.resolve()
    },
    async present(appearance: PetDesktopAppearance) {
      if (!isAuthorized(appearance.ownerToken)) return unauthorized()
      const petId = appearance.petId ?? DEFAULT_PET_KEY
      const existing = slots.get(petId)
      if (existing !== undefined && appearance.generation < existing.generation) return staleGeneration()
      const slot = ensureSlot(petId, appearance.generation)
      const assetMap = new Map<string, PetDesktopAsset>()
      let idleName: string | undefined
      let speakingName: string | undefined
      const actionNames: string[] = []
      for (const asset of appearance.assets) {
        assetMap.set(asset.name, asset)
        if (asset.role === 'idle' && idleName === undefined) idleName = asset.name
        else if (asset.role === 'speaking' && speakingName === undefined) speakingName = asset.name
        else if (asset.role === 'action') actionNames.push(asset.name)
      }
      slot.preparing?.controller.abort()
      slot.prepared = undefined
      const controller = new AbortController()
      slot.preparing = { requestId: appearance.requestId, controller }
      const candidate: PreparedCandidate = {
        requestId: appearance.requestId,
        appearanceId: appearance.appearanceId,
        appearanceVersion: appearance.appearanceVersion,
        appearanceRevision: appearance.appearanceRevision,
        assets: assetMap, catalog: appearance.catalog, idleName, speakingName, actionNames,
      }
      const idle = idleName === undefined ? undefined : assetMap.get(idleName)
      const assetUrl = idle === undefined ? undefined : slot.assetCache.getOrCreate(buildAssetId(candidate, idle), idle)
      const stillPreparing = () => slot.preparing?.controller === controller
      const ok = assetUrl !== undefined && await decodeFirstFrame(assetUrl, controller.signal)
      if (disposed || controller.signal.aborted || !stillPreparing() || slot.generation !== appearance.generation) return
      delete slot.preparing
      if (ok) slot.prepared = candidate
      else retainActiveAssets(slot)
      const tokenField = appearance.ownerToken ?? ownerToken ?? undefined
      emit({
        type: 'prepared', generation: appearance.generation, requestId: appearance.requestId,
        appearanceRevision: appearance.appearanceRevision, ok,
        ...(ok ? {} : { reason: idle === undefined ? 'missing-idle' : 'decode-error' }),
        petId, ...(tokenField === undefined ? {} : { ownerToken: tokenField }),
      })
    },
    activate(decision: PetAppearanceDecision) {
      if (!isAuthorized(decision.ownerToken)) return unauthorized()
      const resolved = resolveExistingSlot(decision.petId, decision.generation)
      if (resolved === null) return Promise.resolve()
      if (resolved instanceof Promise) return resolved
      const { petId, slot } = resolved
      if (!slot.prepared || slot.prepared.requestId !== decision.requestId) return Promise.resolve()
      const nextPack = slot.prepared
      const activeIds = new Set([...nextPack.assets.values()].map(asset => buildAssetId(nextPack, asset)))
      slot.active = nextPack
      slot.prepared = undefined
      slot.sleepStarting = undefined
      if (!nextPack.catalog.actions.some(action => action.pool === 'sleep' && action.sleepPhase === 'loop')) slot.sleeping = false
      slot.panelCtrl.updateSleepButton()
      if (slot.active.assets.size > 0) {
        const currentClip = slot.currentClipName
        const currentAsset = currentClip === undefined ? undefined : nextPack.assets.get(currentClip)
        if (currentAsset === undefined || !activeIds.has(buildAssetId(nextPack, currentAsset))) clearVideoSource(slot)
      }
      slot.assetCache.retainOnly(activeIds)
      slot.root.dataset.hidden = slot.visible ? 'false' : 'true'
      if (slot.visible) { playBaseLoop(slot); armIdleLoop(slot) }
      const tokenField = decision.ownerToken ?? ownerToken ?? undefined
      queueMicrotask(() => {
        if (disposed) return
        emit({
          type: 'activated', generation: decision.generation, requestId: decision.requestId,
          appearanceRevision: decision.appearanceRevision, petId,
          ...(tokenField === undefined ? {} : { ownerToken: tokenField }),
        })
      })
      return Promise.resolve()
    },
    discard(decision: PetAppearanceDecision) {
      if (!isAuthorized(decision.ownerToken)) return unauthorized()
      const resolved = resolveExistingSlot(decision.petId, decision.generation)
      if (resolved === null) return Promise.resolve()
      if (resolved instanceof Promise) return resolved
      const { slot } = resolved
      if (slot.preparing?.requestId !== decision.requestId && slot.prepared?.requestId !== decision.requestId) return Promise.resolve()
      if (slot.preparing?.requestId === decision.requestId) {
        slot.preparing.controller.abort()
        delete slot.preparing
      }
      if (slot.prepared?.requestId === decision.requestId) slot.prepared = undefined
      retainActiveAssets(slot)
      return Promise.resolve()
    },
    command(cmd: PetDesktopCommand) {
      if (!isAuthorized(cmd.ownerToken)) return unauthorized()
      const resolved = resolveExistingSlot(cmd.petId, cmd.generation)
      if (resolved === null) return Promise.resolve()
      if (resolved instanceof Promise) return resolved
      applyCommand(resolved.slot, resolved.petId, cmd, cmd.ownerToken ?? ownerToken ?? undefined)
      return Promise.resolve()
    },
    notice(request) {
      if (!isAuthorized(request.ownerToken)) return unauthorized()
      const resolved = resolveExistingSlot(request.petId, request.generation)
      if (resolved === null) return Promise.resolve()
      if (resolved instanceof Promise) return resolved
      const { slot } = resolved
      if (request.call !== undefined) {
        const activeCall = request.call === 'connecting' || request.call === 'connected' || request.call === 'speaking'
        slot.callSpeaking = request.call === 'speaking'
        slot.callSpeakingLevel = slot.callSpeaking ? Math.max(0.45, slot.callSpeakingLevel) : 0
        syncSpeakingVisual(slot)
        slot.panelCtrl.applyCallNotice(activeCall, request.text, request.muted)
        if (activeCall) clearIdleLoop(slot)
        if (!slot.activeCommandId) {
          const playingAction = slot.currentClipName !== undefined
            && slot.currentClipName !== slot.active?.idleName
            && slot.currentClipName !== slot.active?.speakingName
          if (!playingAction) playBaseLoop(slot)
        }
        if (!activeCall) armIdleLoop(slot)
        if (request.text) slot.bubbleCtrl.show(request.text, request.call === 'failed' ? 9000 : 5000, 'call')
      } else if (request.chat !== undefined) {
        slot.panelCtrl.handleChatNotice(request)
      } else {
        slot.bubbleCtrl.handleNotice(request, request.ownerToken ?? ownerToken ?? undefined)
      }
      return Promise.resolve()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose() {
      if (disposed) return
      disposed = true
      window.removeEventListener('pointermove', onWindowPointerMove)
      if (gazeRafId !== undefined && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(gazeRafId)
        gazeRafId = undefined
      }
      window.removeEventListener('avenlo:panic-hide-pet', onPanicHidePet)
      window.removeEventListener('avenlo:pet-speech-phase', onSpeechPhase)
      window.removeEventListener('resize', onWindowResize)
      layout.dispose()
      retireAllSlots()
      listeners.clear()
      ownerToken = null
      ownerClaimMode = false
    },
  }
}
