/** Shared slot types, constants, storage/blob asset cache, and stateless video helpers for the Web pet carrier. */
import type {
  PetCompanionState,
  PetDesktopAsset,
  PetDesktopBounds,
  PetDesktopHome,
  PetFeedingTreat,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type {
  PetActionMeta,
  PetFrequency,
  PetPhysics,
  PetSchedulerConfig,
  PlaybackIdentity,
} from '@deepseek-ai/dsh-avenlo-pet/types'
import { en, zh } from './locales.ts'
import type {
  ActiveWorkState,
  PetCopy,
  PetWorkCommandState,
  WebPetBubbleController,
} from './web-pet-carrier-bubble.ts'
import { serializeHome } from './web-pet-carrier-layout.ts'
import type { WebPetPanelController } from './web-pet-carrier-panel.ts'
import type { WebPetReactionHelper } from './web-pet-reactions.ts'
import type { WebPetStageFxHandle } from './web-pet-stage-fx.ts'
import type { WebPetVoicePackPlayer } from './web-pet-voice-pack.ts'

/** Decoded and validated appearance pack staged for activation on a Web pet slot. */
export interface PreparedCandidate {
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

/** Reference-scoped object URL cache backing decoded pet video assets. */
export interface AssetBlobCache {
  getOrCreate(assetId: string, asset: PetDesktopAsset): string | undefined
  retainOnly(activeIds: ReadonlySet<string>): void
  revokeAll(): void
}

/** Progressive irritation state machine driven by rapid pokes on the Web pet stage. */
export type WebPetAffectPhase = 'normal' | 'warn' | 'protest' | 'tail-slap' | 'sulking'

/** Mutable runtime state and DOM handles owned by one mounted Web pet slot. */
export interface PetSlotState {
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
  tiltAnimation: Animation | undefined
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
  playGeneration: number
  clipWatchdogTimer: ReturnType<typeof setTimeout> | undefined
  clipWatchdogCleanup: (() => void) | undefined
  onClipRecover: (() => void) | undefined
  cancelActiveDrag: (() => void) | undefined
  videoPlayPending: boolean
  lastPlayErrorAt: number
  activeCommandId: string | undefined
  activeCommandIdentity: PlaybackIdentity | undefined
  activeCommandGeneration: number | undefined
  assetCache: AssetBlobCache
  previewAbort?: AbortController | undefined
  preparing?: { requestId: string; controller: AbortController }
  prepared: PreparedCandidate | undefined
  active: PreparedCandidate | undefined
  bounds: PetDesktopBounds
}

/** Fully wired Web pet slot combining mutable state with sub-controllers. */
export interface PetSlot extends PetSlotState {
  bubbleCtrl: WebPetBubbleController
  panelCtrl: WebPetPanelController
  voicePack: WebPetVoicePackPlayer
  reactions: WebPetReactionHelper
  stageFx: WebPetStageFxHandle
}

/** Default pet identifier used when host commands omit `petId`. */
export const DEFAULT_PET_KEY = 'avenlo-pet'

/** Built-in original appearance identifier with explicit work-clip name mapping. */
export const BUILTIN_APPEARANCE_ID = 'dsh-pet-original'

/** Rolling window (ms) used to count rapid pokes and belly tickles. */
export const POKE_WINDOW_MS = 6000

/** Minimum cooldown (ms) between consecutive fourth-wall tail-slap triggers. */
export const TAIL_SLAP_COOLDOWN_MS = 20_000

/** Auto-recovery timeout (ms) before sulking calms back to normal. */
export const SULKING_AUTO_COOLDOWN_MS = 60_000

/** Maximum accepted file size (bytes) for inline dropped images. */
export const MAX_DROP_IMAGE_BYTES = 2 * 1024 * 1024

/** Maximum accepted file size (bytes) for inline dropped text files. */
export const MAX_DROP_TEXT_BYTES = 32 * 1024

/** Filename extension matcher for plain-text and source files dropped onto the pet. */
export const DROP_TEXT_EXT_RE = new RegExp([
  String.raw`\.(?:txt|md|markdown|json|ya?ml|toml|xml|csv|ts|tsx|js|jsx|mjs|cjs|`,
  String.raw`py|go|rs|java|c|cpp|h|css|scss|html|sh|sql|log)$`,
].join(''), 'iu')

/** Action clip name for the screen-hitting whale tail slap. */
export const TAIL_SLAP_SCREEN_CLIP = '用鲸鱼尾巴拍打屏幕'

/** Frame-aligned impact delay (ms) for the screen-slap clip. */
export const TAIL_SLAP_IMPACT_FRAME_DELAY_MS = 2667

/** Fallback impact delay (ms) when a non-screen tail-slap clip is played. */
export const TAIL_SLAP_FALLBACK_IMPACT_DELAY_MS = 220

/** Root container damped-shake CSS animation duration (ms). */
export const SHAKE_DURATION_MS = 260

/** Preferred clip names when triggering a L3 tail-slap reaction. */
export const TAIL_SLAP_CLIP_NAMES = [
  TAIL_SLAP_SCREEN_CLIP,
  '用鲸鱼尾巴拍打地面',
  '玩游戏气急败坏',
  '原地敲击桌面互动',
] as const

/** Preferred clip names when triggering L2 protest or sulking pushback. */
export const PROTEST_CLIP_NAMES = ['原地敲击桌面互动', '点击回应-傲娇生气', '玩游戏气急败坏'] as const

/** Preferred clip names after a high-speed wall bounce makes the pet dizzy. */
export const DIZZY_BOUNCE_CLIP_NAMES = ['点击回应-害羞惊讶', '点击回应-傲娇生气', '玩游戏气急败坏'] as const

/** Short bubble lines spoken on a high-speed wall bounce. */
export const DIZZY_BOUNCE_LINES = [
  '哎哟！撞得本鱼眼冒金星啦~',
  '哇啊！甩得太快撞墙啦，头好晕！',
  '唔……再这么乱丢大肥鱼，本鱼要生气啦！',
] as const

/** Coaxing bubble lines when feeding calms down an upset pet. */
export const COAX_FEED_LINES: Readonly<Record<PetFeedingTreat, string>> = {
  drink: '哼……看在冰西瓜的份上，原谅你一次好啦！',
  token: '哇是亮晶晶的能量小零食！勉强被你哄好啦~',
  meal: '看在热乎乎干饭的份上，这次就不气啦~',
}

const POS_STORAGE_PREFIX = 'avenlo.web-pet.pos.'
const WORK_STATES: readonly ActiveWorkState[] = ['thinking', 'working', 'result', 'waiting', 'success', 'error']
const ORIGINAL_WORK_NAMES = [
  '工作状态-思考冒泡',
  '工作状态-忙碌点按',
  '工作状态-清点归档',
  '工作状态-原地踱步张望',
  '工作状态-雀跃庆祝',
  '工作状态-垂头叹气冒汗',
] as const

function posStorageKey(petId: string): string {
  return `${POS_STORAGE_PREFIX}${petId}`
}

/**
 * Read a previously persisted dragged viewport coordinate for a pet slot.
 * @param petId Target pet identifier.
 * @returns Saved `{ x, y }` position when present and finite, otherwise `undefined`.
 */
export function readSavedDraggedPosition(petId: string): { x: number; y: number } | undefined {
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

/**
 * Persist a user-dragged coordinate into `localStorage`.
 * @param petId Target pet identifier.
 * @param x Clamped left offset in CSS pixels.
 * @param y Clamped top offset in CSS pixels.
 */
export function saveDraggedPosition(petId: string, x: number, y: number): void {
  try {
    window.localStorage.setItem(posStorageKey(petId), JSON.stringify({ x: Math.round(x), y: Math.round(y) }))
  } catch (error) {
    if (!(error instanceof DOMException)) {
      console.debug('[ui-avenlo-pet] saveDraggedPosition storage fallback:', error)
    }
  }
}

/**
 * Remove any persisted dragged coordinate for a pet slot.
 * @param petId Target pet identifier.
 */
export function clearSavedDraggedPosition(petId: string): void {
  try {
    window.localStorage.removeItem(posStorageKey(petId))
  } catch (error) {
    if (!(error instanceof DOMException)) {
      console.debug('[ui-avenlo-pet] clearSavedDraggedPosition storage fallback:', error)
    }
  }
}

/**
 * Encode raw binary bytes to a standard Base64 string in chunked steps.
 * @param bytes Source binary payload.
 * @returns Base64-encoded string.
 */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
  }
  return btoa(binary)
}

/**
 * Select the localized UI copy dictionary based on browser language.
 * @returns English or Chinese Web pet copy table.
 */
export function pickCopy(): PetCopy {
  if (typeof navigator !== 'undefined' && /^en\b/i.test(navigator.language)) return en
  return zh
}

/**
 * Decode a Base64 `PetDesktopAsset` payload into a browser object URL.
 * @param asset Asset descriptor carrying MIME type and Base64 payload.
 * @returns Newly allocated Blob object URL.
 */
export function base64ToBlobUrl(asset: PetDesktopAsset): string {
  const binary = atob(asset.dataBase64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return URL.createObjectURL(new Blob([bytes], { type: asset.mime }))
}

/**
 * Probe whether a video blob URL decodes at least one frame with non-zero dimensions.
 * @param url Blob URL to probe.
 * @param signal Cancellation signal aborting the probe.
 * @returns Resolves `true` when first frame dimensions are valid, otherwise `false`.
 */
export function decodeFirstFrame(url: string, signal: AbortSignal): Promise<boolean> {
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

/**
 * Create a scoped object URL cache that revokes unretained blob URLs on pack swaps.
 * @returns Managed `AssetBlobCache` instance.
 */
export function createAssetBlobCache(): AssetBlobCache {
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

/**
 * Build a stable composite cache key for one asset inside an appearance revision.
 * @param pack Appearance revision metadata.
 * @param asset Individual asset entry.
 * @returns Null-delimited composite cache key.
 */
export function buildAssetId(
  pack: Pick<PreparedCandidate, 'appearanceId' | 'appearanceVersion' | 'appearanceRevision'>,
  asset: PetDesktopAsset,
): string {
  return `${pack.appearanceId}\0${pack.appearanceVersion}\0${String(pack.appearanceRevision)}\0${asset.name}`
}

/**
 * Resolve the work-status animation clip name matching an active work state.
 * @param pack Active prepared appearance pack.
 * @param state Non-idle work status.
 * @returns Clip name present in `pack.assets`, or `undefined`.
 */
export function resolveWorkClipName(pack: PreparedCandidate, state: ActiveWorkState): string | undefined {
  const actions = pack.catalog.actions.filter(action => action.pool === 'event' && action.category === 'workStatus')
  if (actions.length === 0) return undefined
  const index = WORK_STATES.indexOf(state)
  const selected = pack.appearanceId === BUILTIN_APPEARANCE_ID && pack.appearanceVersion === 'c253868-1'
    ? actions.find(action => action.name === ORIGINAL_WORK_NAMES[index])
    : actions[index]
  const candidate = selected ?? actions[0]
  return candidate && pack.assets.has(candidate.name) ? candidate.name : undefined
}

/**
 * Sanitize an unknown playback rejection into a bounded single-line ASCII reason.
 * @param error Caught error or rejection value.
 * @returns Safe receipt failure reason string.
 */
export function sanitizeFailureReason(error: unknown): string {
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
 * Check whether the user environment requests reduced motion.
 * @returns `true` when `(prefers-reduced-motion: reduce)` matches.
 */
export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * Cancel any armed autonomous idle scheduler timeout on a slot.
 * @param slot Target pet slot state.
 */
export function clearIdleLoop(slot: PetSlotState): void {
  if (slot.idleTimer !== undefined) {
    clearTimeout(slot.idleTimer)
    slot.idleTimer = undefined
  }
}

/**
 * Clear shatter impact, root shake, squash, and sulking cooldown timers on a slot.
 * @param slot Target pet slot state.
 */
export function clearImpactTimers(slot: PetSlotState): void {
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

/**
 * Clear active host play-command bookkeeping fields on a slot.
 * @param slot Target pet slot state.
 */
export function clearActiveCommand(slot: PetSlotState): void {
  slot.activeCommandId = undefined
  slot.activeCommandIdentity = undefined
  slot.activeCommandGeneration = undefined
}

/**
 * Remove pointer-gaze CSS custom properties from a slot stage.
 * @param slot Target pet slot state.
 */
export function resetStageGaze(slot: PetSlotState): void {
  slot.stage.style.removeProperty('--pet-gaze-x')
  slot.stage.style.removeProperty('--pet-gaze-rot')
}

/**
 * Synchronize horizontal video/canvas mirroring with facing direction and sulking state.
 * @param slot Target pet slot state.
 */
export function applyVideoFacing(slot: PetSlotState): void {
  const mirrored = slot.facing === 'right' ? !slot.sulkingReversed : slot.sulkingReversed
  const transform = mirrored ? 'scaleX(-1)' : ''
  slot.video.style.transform = transform
  if (slot.holdCanvas.dataset.holding === 'true') {
    slot.holdCanvas.style.transform = transform
  }
}

/**
 * Measure the viewport center and dimensions of a slot's stage element.
 * @param slot Target pet slot state.
 * @returns Stage center coordinates and box size.
 */
export function getStageCenter(slot: PetSlotState): { x: number; y: number; width: number; height: number } {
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

/**
 * Look up the first available clip in `preferredNames`, preferring mirror-safe actions when facing right.
 * @param slot Target pet slot state.
 * @param preferredNames Ordered candidate action names.
 * @returns Matching action metadata backed by an asset, or `undefined`.
 */
export function findPreferredClip(
  slot: PetSlotState,
  preferredNames: readonly string[],
): PetActionMeta | undefined {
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

/**
 * Clear the transitional hold-frame canvas overlay.
 * @param slot Target pet slot state.
 */
export function clearHoldFrame(slot: PetSlotState): void {
  const hadFrame = slot.holdCanvas.dataset.holding === 'true' || slot.holdCanvas.dataset.hasFrame === 'true'
  delete slot.holdCanvas.dataset.holding
  delete slot.holdCanvas.dataset.hasFrame
  if (!hadFrame || slot.holdCanvas.width <= 0 || slot.holdCanvas.height <= 0) return
  try {
    const ctx = slot.holdCanvas.getContext('2d')
    ctx?.clearRect(0, 0, slot.holdCanvas.width, slot.holdCanvas.height)
  } catch (error) {
    console.debug('[ui-avenlo-pet] clearHoldFrame canvas unavailable:', error)
  }
}

/**
 * Snapshot the current decoded video frame into `holdCanvas` to prevent flicker on clip switches.
 * @param slot Target pet slot state.
 */
export function captureHoldFrame(slot: PetSlotState): void {
  const { video, holdCanvas } = slot
  if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
    if (holdCanvas.dataset.hasFrame === 'true' && holdCanvas.width > 0 && holdCanvas.height > 0) {
      holdCanvas.style.transform = video.style.transform
      holdCanvas.dataset.holding = 'true'
    }
    return
  }
  try {
    if (holdCanvas.width !== video.videoWidth) holdCanvas.width = video.videoWidth
    if (holdCanvas.height !== video.videoHeight) holdCanvas.height = video.videoHeight
    const ctx = holdCanvas.getContext('2d')
    if (ctx === null) return
    ctx.clearRect(0, 0, holdCanvas.width, holdCanvas.height)
    ctx.drawImage(video, 0, 0, holdCanvas.width, holdCanvas.height)
    holdCanvas.style.transform = video.style.transform
    holdCanvas.dataset.hasFrame = 'true'
    holdCanvas.dataset.holding = 'true'
  } catch (error) {
    if (!(error instanceof DOMException)) {
      console.debug('[ui-avenlo-pet] captureHoldFrame canvas fallback:', error)
    }
  }
}

/**
 * Cancel any armed non-looping clip completion watchdog and its metadata listener.
 * @param slot Target pet slot state.
 */
export function clearClipWatchdog(slot: PetSlotState): void {
  if (slot.clipWatchdogTimer !== undefined) {
    clearTimeout(slot.clipWatchdogTimer)
    slot.clipWatchdogTimer = undefined
  }
  slot.clipWatchdogCleanup?.()
  slot.clipWatchdogCleanup = undefined
}

/**
 * Reset terminal work status (`success` / `error`) back to `idle` when interrupted.
 * @param slot Target pet slot state.
 */
export function clearTerminalWorkState(slot: PetSlotState): void {
  if (slot.workState !== 'success' && slot.workState !== 'error') return
  slot.workState = 'idle'
  slot.workTask = null
  slot.root.dataset.workState = 'idle'
}

/**
 * Stop playback and clear current video source and speaking indicators on a slot.
 * @param slot Target pet slot state.
 */
export function clearVideoSource(slot: PetSlotState): void {
  slot.playGeneration += 1
  clearClipWatchdog(slot)
  clearHoldFrame(slot)
  slot.speaking = false
  slot.speakingLevel = 0
  slot.callSpeaking = false
  slot.callSpeakingLevel = 0
  delete slot.video.dataset.speaking
  slot.video.style.removeProperty('--pet-output-level')
  slot.video.pause()
  slot.video.onended = null
  slot.video.onerror = null
  slot.video.removeAttribute('src')
  slot.currentObjectUrl = undefined
  slot.currentClipName = undefined
  slot.videoPlayPending = false
}

/**
 * Reflect TTS or voice-call speaking intensity onto video dataset and CSS level variable.
 * @param slot Target pet slot state.
 */
export function syncSpeakingVisual(slot: PetSlotState): void {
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

/**
 * Retain only blob URLs referenced by the slot's currently active appearance pack.
 * @param slot Target pet slot state.
 */
export function retainActiveAssets(slot: PetSlotState): void {
  const active = slot.active
  slot.assetCache.retainOnly(
    new Set(active === undefined ? [] : [...active.assets.values()].map(asset => buildAssetId(active, asset))),
  )
}

/**
 * Update a slot's home placement and reset saved dragged coordinates when the anchor changes.
 * @param slot Target pet slot state.
 * @param home New anchor configuration.
 */
export function updateSlotHome(slot: PetSlotState, home: PetDesktopHome): void {
  const nextHomeKey = serializeHome(home)
  if (slot.lastHomeKey !== undefined && slot.lastHomeKey !== nextHomeKey) {
    slot.userDragged = false
    clearSavedDraggedPosition(slot.petId)
  }
  slot.home = { ...home }
  slot.lastHomeKey = nextHomeKey
}

const DEFAULT_CLIP_WATCHDOG_MS = 25_000
const MIN_CLIP_WATCHDOG_MS = 4_000
const MAX_CLIP_WATCHDOG_MS = 60_000

/**
 * Load and play a named clip from the slot's active appearance pack on its `<video>` element.
 * @param slot Target pet slot state.
 * @param clipName Asset name to play.
 * @param loop Whether the video should loop continuously.
 * @param onEnded Optional callback fired when a non-looping clip finishes.
 * @param onStart Optional callback reporting whether playback started successfully.
 * @param onFailed Optional callback reporting a sanitized failure reason.
 */
export function playClip(
  slot: PetSlotState,
  clipName: string | undefined,
  loop: boolean,
  onEnded?: () => void,
  onStart?: (ok: boolean) => void,
  onFailed?: (reason: string) => void,
): void {
  clearClipWatchdog(slot)
  const playToken = ++slot.playGeneration
  const isCurrent = (): boolean => slot.playGeneration === playToken
  const pack = slot.active
  const isBaseIdle = pack !== undefined && clipName === pack.idleName && loop
  const recoverOrFail = (reason: string): void => {
    delete slot.holdCanvas.dataset.holding
    onStart?.(false)
    if (onFailed !== undefined) {
      onFailed(reason)
      return
    }
    if (onStart === undefined) console.warn('pet: browser clip failed', reason)
    if (!isBaseIdle) slot.onClipRecover?.()
  }
  if (!pack || !clipName) { recoverOrFail('Action clip unavailable'); return }
  const asset = pack.assets.get(clipName)
  if (!asset) { recoverOrFail('Action clip unavailable'); return }
  const objectUrl = slot.assetCache.getOrCreate(buildAssetId(pack, asset), asset)
  if (objectUrl === undefined) { recoverOrFail('Action clip blob failed'); return }

  let settled = false
  const finishEnded = (): void => {
    if (settled || !isCurrent()) return
    settled = true
    clearClipWatchdog(slot)
    slot.videoPlayPending = false
    slot.video.onended = null
    slot.video.onerror = null
    onEnded?.()
  }
  const failOnce = (reason: string): void => {
    if (settled || !isCurrent()) return
    settled = true
    clearClipWatchdog(slot)
    slot.videoPlayPending = false
    slot.video.onended = null
    slot.video.onerror = null
    if (slot.currentClipName === clipName && slot.currentObjectUrl === objectUrl) {
      slot.currentClipName = undefined
      slot.currentObjectUrl = undefined
    }
    recoverOrFail(reason)
  }
  const startedAt = Date.now()
  const armCompletionWatchdog = (): void => {
    if (loop || !isCurrent() || settled) return
    clearClipWatchdog(slot)
    const dur = slot.video.duration
    const totalMs = Number.isFinite(dur) && dur > 0
      ? Math.max(MIN_CLIP_WATCHDOG_MS, Math.min(MAX_CLIP_WATCHDOG_MS, Math.ceil(dur * 1000) + 4_000))
      : DEFAULT_CLIP_WATCHDOG_MS
    const remainingMs = Math.max(100, totalMs - Math.max(0, Date.now() - startedAt))
    slot.clipWatchdogTimer = setTimeout(() => {
      slot.clipWatchdogTimer = undefined
      if (!isCurrent() || settled) return
      const liveDur = slot.video.duration
      const liveCur = slot.video.currentTime
      const nearEnd = slot.video.ended
        || (Number.isFinite(liveDur) && liveDur > 0 && Number.isFinite(liveCur) && liveCur >= liveDur - 0.35)
      if (nearEnd) finishEnded()
      else failOnce('playback-stalled')
    }, remainingMs)
    if (!Number.isFinite(dur) || dur <= 0) {
      const onMetadata = (): void => {
        if (!isCurrent() || settled) return
        armCompletionWatchdog()
      }
      slot.video.addEventListener('loadedmetadata', onMetadata, { once: true })
      slot.clipWatchdogCleanup = () => { slot.video.removeEventListener('loadedmetadata', onMetadata) }
    }
  }
  const bindVideoHandlers = (): void => {
    slot.video.onended = loop ? null : () => { finishEnded() }
    slot.video.onerror = () => { failOnce('decode-error') }
  }
  const invokePlay = (): void => {
    slot.videoPlayPending = true
    void slot.video.play().then(
      () => {
        if (!isCurrent()) return
        slot.videoPlayPending = false
        if (!settled) onStart?.(true)
      },
      (error: unknown) => {
        if (!isCurrent()) return
        slot.videoPlayPending = false
        slot.lastPlayErrorAt = Date.now()
        failOnce(sanitizeFailureReason(error))
      },
    )
  }

  if (slot.currentClipName === clipName && slot.video.loop === loop && slot.currentObjectUrl === objectUrl) {
    bindVideoHandlers()
    if (!loop) {
      try { slot.video.currentTime = 0 } catch (error) {
        console.debug('[ui-avenlo-pet] playClip currentTime reset skipped:', error)
      }
      armCompletionWatchdog()
    }
    if (!slot.video.paused && !slot.video.ended) {
      slot.videoPlayPending = false
      onStart?.(true)
      return
    }
    invokePlay()
    return
  }

  captureHoldFrame(slot)
  slot.currentObjectUrl = objectUrl
  slot.currentClipName = clipName
  slot.video.loop = loop
  bindVideoHandlers()
  slot.video.src = objectUrl
  if (!loop) armCompletionWatchdog()
  invokePlay()
}

/**
 * Resume the appropriate background looping clip (sleep, speaking, active work, or idle).
 * @param slot Target pet slot state.
 */
export function playBaseLoop(slot: PetSlotState): void {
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
