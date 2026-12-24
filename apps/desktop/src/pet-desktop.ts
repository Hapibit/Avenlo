import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { ipcMain, Notification, screen, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import type {
  PetCallState, PetChatState, PetDesktopAppearance, PetDesktopAsset, PetDesktopBounds, PetDesktopCommand,
  PetDesktopEvent, PetDesktopHome, PetDesktopMessage, PetFeedingTreat, PetGestureKind, PetTodoResult, PetWhisperNotice,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetPlaybackReceipt, PlaybackIdentity } from '@deepseek-ai/dsh-avenlo-pet/types'
import { assertDesktopSender } from './ipc.ts'
import { convertPhysicalRectToDip, createPetWindow, petDisplayLayout, type PetWindowHandle } from './pet-window.ts'
import { readNativeWindowHandle } from './pet-window-win32.ts'
import {
  PET_IPC, runDesktopTeardown,
  type DesktopPetHudMessage, type PetCoDriveHudEvent, type PetR2ConfirmPayload, type PetR2DecisionEvent,
} from './pet-ipc.ts'
export { PET_IPC } from './pet-ipc.ts'
import {
  ALLOWED_NOTICE_ACTION_HINTS, ASSET_MIMES, ASSET_ROLES, appearancePayload, bool, bounds, canonical, enumChoice,
  hasControlCharacter, identity, identityKeys, inputRectangle, inputRectangles, noticeText, numInRange, object, opt,
  parsePetAssetBytes, parseR2ConfirmPayload, pickDefined, positive, recordBoundedSeen, sanitizeWorkText, text,
  validateAssetDigest, validateBehaviorCommand, validateBubbleActions, validateBubbleCapsule, validateChatAffectCommand,
  validateCompanionStateCommand, validateCursorGazeMessage, validateDropFilesEvent, validateEdgePeekCommand,
  validateHome, validateNoticeImageName, validateSpeakingCommand, validateTodoNoticeItems, validateTodoRequestPayload,
  validateWalkToCommand, validateWindowSupervisorCommand, validatedTransferAppearance,
} from './pet-ipc-validators.ts'

/** 装配根拥有主窗口、固定 preload 与资源限额。 */
export interface DesktopPetOptions {
  primary(): BrowserWindow | undefined
  preloadPath: string
  readyTimeoutMs: number
  maxAssetBytes: number
  maxTotalAssetBytes: number
  onSetVoiceHotkey?(hotkey: string): void
  /** Optional callback fired whenever aggregate desktop pet window visibility changes. */
  onVisibilityChange?(): void
  /** Optional callback invoked when the user clicks Approve/Deny on an R2 confirmation card on Pet HUD. */
  onR2Decision?(decision: PetR2DecisionEvent): void
}

interface CachedPetAsset {
  readonly bytes: Buffer
  readonly mime: PetDesktopAsset['mime']
}

/** 桌宠主进程受限 IPC 与瞬态协议素材处理器句柄。 */
export interface DesktopPetBroker {
  dispose(): void
  serveAsset(request: Request): Response
  triggerGlobalVoiceToggle(): boolean
  /** Return whether at least one live desktop pet window is currently visible. */
  isVisible(): boolean
  /** Toggle visibility across live desktop pet windows; returns `true` when at least one window was toggled. */
  toggleVisibility(): boolean
  /** Push CoDrive gaze/phase & interrupt HUD state to live desktop pet windows. */
  publishCoDrive(event: PetCoDriveHudEvent): boolean
  /** Render or dismiss an R2 high-risk confirmation card on live desktop pet windows. */
  presentR2Confirm(payload: PetR2ConfirmPayload | null): boolean
  /** Lock live desktop pet windows into passive click-through/non-focusing mode while Skydive is active. */
  setSkydivePassive(passive: boolean): void
  /** Exclude or restore live desktop pet windows from OS screen capture while Skydive is active. */
  setCaptureExcluded(excluded: boolean): void
}

interface ReadyWaiter { resolve(): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
interface Lease {
  petId: string
  ownerToken: string | undefined
  ownerEpoch: string | undefined
  tagged: boolean
  handle: PetWindowHandle
  petContents: BrowserWindow['webContents']
  owner: BrowserWindow
  ownerContents: BrowserWindow['webContents']
  generation: number
  loaded: boolean
  rendererReady: boolean
  readyAnnounced: boolean
  waiters: Set<ReadyWaiter>
  active?: PetDesktopAppearance | undefined
  candidate?: PetDesktopAppearance | undefined
  candidateAssets: Map<string, CachedPetAsset>
  candidateAssetsGeneration: number
  transfer?: {
    header: Record<string, unknown>
    assets: PetDesktopAsset[]
    cached: Map<string, CachedPetAsset>
    bytes: number
    timer: ReturnType<typeof setTimeout>
  } | undefined
  assetAck?: { name: string; resolve(): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> } | undefined
  candidateDelivered: boolean
  candidatePrepared: boolean
  activationRequested: boolean
  command?: Extract<PetDesktopCommand, { kind: 'play' }> | undefined
  todoRequests: Map<string, 'list' | 'add' | 'update' | 'remove'>
  todoSeen: Set<string>
  reminderPending: Map<string, number>
  reminderSeen: Set<string>
  commands: Map<string, PlaybackIdentity>
  /** 用户原始配置的普通宠物逻辑尺寸与位置（未被小屏/sizePercent 截断）。 */
  configuredBounds: PetDesktopBounds
  /** 当前生效的普通宠物锚点（已按目标显示器工作区适配）；transient move 不改它。 */
  normalBounds: PetDesktopBounds
  lastPrimarySide?: 'left' | 'right' | 'center' | undefined
  home?: PetDesktopHome
  sizePercent?: number
  menuOpen?: boolean
  unbind: () => void
}

const APPEARANCE_KEYS = [
  'ownerToken', 'petId', 'generation', 'requestId', 'appearanceId', 'appearanceVersion',
  'appearanceRevision', 'assets', 'catalog',
] as const
const NOTICE_PRIORITIES = ['normal', 'interactive'] as const
const NOTICE_REACTIONS = ['aha', 'confused', 'explored'] as const
const CHAT_STATES: readonly PetChatState[] = ['sending', 'sent', 'failed', 'unconfirmed']
const CALL_STATES = ['connecting', 'connected', 'speaking', 'ended', 'failed', 'unconfirmed'] as const
const WORK_STATES = ['idle', 'thinking', 'working', 'result', 'waiting', 'success', 'error'] as const
const WORK_SESSION_STATES = ['thinking', 'working', 'result', 'waiting', 'success', 'error'] as const
const GESTURE_KINDS: readonly PetGestureKind[] = ['petting', 'poke', 'tickle', 'soothe', 'tail-slap', 'sulking']
const FEEDING_TREATS: readonly PetFeedingTreat[] = ['meal', 'drink', 'token']
const RECEIPT_STATUSES = ['playing', 'ended', 'failed', 'cancelled'] as const
const CALL_ACTIONS = ['hangup', 'mute', 'interrupt'] as const
const R2_DECISIONS: Record<string, PetR2DecisionEvent['decision']> = {
  'r2-approve-once': 'allow-once',
  'r2-approve-session': 'allow-session',
  'r2-deny': 'deny',
}
const SIMPLE_REPORT_EVENTS = ['stop-request', 'hide-request', 'panic-toggle', 'balance-request'] as const
const SHA256_HEX = /^[a-f0-9]{64}$/u
const UUID_V4 = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u

function computeCoDriveGaze(
  lease: Lease,
  targetRect?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
): { readonly nx: number; readonly ny: number } | undefined {
  if (targetRect === undefined || !Number.isFinite(targetRect.w) || !Number.isFinite(targetRect.h)
    || targetRect.w <= 0 || targetRect.h <= 0) return undefined
  const dipTarget = convertPhysicalRectToDip(
    { left: targetRect.x, top: targetRect.y, right: targetRect.x + targetRect.w, bottom: targetRect.y + targetRect.h },
    screen,
    lease.handle.window,
  )
  const petBounds = lease.handle.getLayout().bounds
  const dx = (dipTarget.x + dipTarget.width / 2) - (petBounds.x + petBounds.width / 2)
  const dy = (dipTarget.y + dipTarget.height / 2) - (petBounds.y + petBounds.height / 2)
  const dist = Math.hypot(dx, dy)
  if (dist <= 0.5) return { nx: 0, ny: 0 }
  const mag = Math.min(1, dist / Math.max(180, Math.max(petBounds.width, petBounds.height) * 1.4))
  const round4 = (v: number): number => Math.round(v * 10_000) / 10_000
  return {
    nx: round4(Math.max(-1, Math.min(1, (dx / dist) * mag))),
    ny: round4(Math.max(-1, Math.min(1, (dy / dist) * mag))),
  }
}

function computePrimarySide(owner: BrowserWindow, petBounds: PetDesktopBounds): 'left' | 'right' | 'center' | undefined {
  if (owner.isDestroyed() || typeof owner.getBounds !== 'function') return undefined
  const ownerBounds = owner.getBounds()
  if (!Number.isFinite(ownerBounds.x) || !Number.isFinite(ownerBounds.width) || ownerBounds.width <= 0) return undefined
  const delta = (ownerBounds.x + ownerBounds.width / 2) - (petBounds.x + petBounds.width / 2)
  return Math.abs(delta) <= 80 ? 'center' : delta < 0 ? 'left' : 'right'
}

function parseWorkCommand(input: Record<string, unknown>, generation: number): Extract<PetDesktopCommand, { kind: 'work' }> {
  const state = enumChoice(input.state, WORK_STATES, 'invalid pet work state')
  const task = opt(input.task, v => text(v, 'task', 40))
  type ValidWorkSession = NonNullable<Extract<PetDesktopCommand, { kind: 'work' }>['sessions']>[number]
  let sessions: ValidWorkSession[] | undefined
  if (Array.isArray(input.sessions)) {
    sessions = input.sessions.slice(0, 8).flatMap((rawItem: unknown): ValidWorkSession[] => {
      if (rawItem === null || typeof rawItem !== 'object') return []
      const row = rawItem as Record<string, unknown>
      const sessionId = typeof row.sessionId === 'string' && !hasControlCharacter(row.sessionId)
        ? row.sessionId.trim().slice(0, 128)
        : ''
      const itemState = WORK_SESSION_STATES.find(s => s === row.state)
      if (!sessionId || itemState === undefined) return []
      const normalizedTask = sanitizeWorkText(row.task, 40)
      return [{
        sessionId,
        title: sanitizeWorkText(row.title, 48),
        state: itemState,
        task: normalizedTask.length > 0 ? normalizedTask : null,
        updatedAt: typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : Date.now(),
      }]
    })
  }
  return pickDefined({
    kind: 'work' as const,
    generation,
    state,
    task,
    sessions: sessions !== undefined && sessions.length > 0 ? sessions : undefined,
  })
}

/**
 * 安装独立桌宠窗口的受限 IPC 与瞬态协议素材读取面；卸载时释放自己的窗口、缓存、等待与 handler。
 * @param options 可信装配根提供的窗口和限额。
 * @returns 幂等释放句柄与 `dsh-app://pet/assets/...` 响应器。
 */
export function installDesktopPet(options: DesktopPetOptions): DesktopPetBroker {
  if (!isAbsolute(options.preloadPath) || options.preloadPath.includes('\0')) throw new TypeError('invalid pet preload path')
  positive(options.readyTimeoutMs, 'readyTimeoutMs')
  positive(options.maxAssetBytes, 'maxAssetBytes')
  positive(options.maxTotalAssetBytes, 'maxTotalAssetBytes')

  const leases = new Map<string, Lease>()
  const renderers = new Map<IpcMainInvokeEvent['sender'], Lease>()
  const latestGenerations = new Map<string, number>()
  let ownerClaimMode = false
  let ownerToken: string | undefined
  let ownerEpoch: string | undefined
  let ownerNavigating = false
  let observedOwner: BrowserWindow | undefined
  let releaseOwnerWatch: (() => void) | undefined
  let disposed = false
  const installed: string[] = []
  let nativeReminder: { requestId: string; cancel(): void } | undefined
  const nativeReminderSeen = new Map<string, number>()
  let lastReportedVisible = false
  let pendingR2Confirm: PetR2ConfirmPayload | null = null
  let skydivePassive = false
  let captureExcluded = false

  const liveLeases = (): Lease[] => [...leases.values()].filter(
    lease => !lease.handle.window.isDestroyed() && !lease.owner.isDestroyed(),
  )
  const isVisible = (): boolean => !disposed && liveLeases().some(lease => lease.handle.window.isVisible())
  const syncVisibilityChange = (): void => {
    const next = isVisible()
    if (next === lastReportedVisible) return
    lastReportedVisible = next
    if (disposed) return
    try { options.onVisibilityChange?.() } catch (error: unknown) { console.warn('pet: visibility change callback failed', error instanceof Error ? error.name : typeof error) }
  }
  const notify = (lease: Lease, event: PetDesktopEvent): void => {
    if (options.primary() !== lease.owner || lease.owner.isDestroyed() || lease.owner.webContents.isDestroyed()) return
    const tagged = lease.tagged ? { ...event, petId: lease.petId } : event
    lease.owner.webContents.send(PET_IPC.event, lease.ownerToken === undefined ? tagged : { ...tagged, ownerToken: lease.ownerToken })
  }
  const send = (lease: Lease, message: PetDesktopMessage | DesktopPetHudMessage): void => {
    if (leases.get(lease.petId) !== lease || lease.handle.window.isDestroyed()) throw new Error('pet window closed')
    lease.handle.window.webContents.send(PET_IPC.message, message)
  }
  const pushDisplays = (): void => {
    const displays = petDisplayLayout()
    for (const lease of leases.values()) {
      try { send(lease, { type: 'displays', displays }) } catch (error) {
        console.warn('pet: display list delivery failed', error instanceof Error ? error.name : typeof error)
      }
    }
  }
  const commitLayoutAndNotify = (lease: Lease): void => {
    const layout = lease.handle.getLayout()
    lease.configuredBounds = { ...lease.configuredBounds, x: layout.bounds.x, y: layout.bounds.y }
    lease.normalBounds = { ...layout.bounds }
    send(lease, { type: 'layout', generation: lease.generation, layout })
    notify(lease, { type: 'placement', generation: lease.generation, bounds: layout.bounds })
  }
  const safeUnbind = (tag: string, ok: boolean, fn: () => void): void => {
    if (ok) runDesktopTeardown(tag, fn)
  }
  const onDisplayChange = (): void => {
    for (const lease of leases.values()) {
      try {
        if (!lease.handle.configureBounds(lease.configuredBounds, lease.sizePercent, lease.home)) continue
        commitLayoutAndNotify(lease)
      } catch (error) {
        console.warn('pet: display layout delivery failed', error instanceof Error ? error.name : typeof error)
      }
    }
    pushDisplays()
  }
  const syncLeasePrimarySide = (lease: Lease): void => {
    if (
      leases.get(lease.petId) !== lease
      || lease.active === undefined
      || lease.handle.window.isDestroyed()
      || lease.owner.isDestroyed()
      || typeof lease.owner.isVisible !== 'function'
      || !lease.owner.isVisible()
    ) return
    const nextSide = computePrimarySide(lease.owner, lease.normalBounds)
    if (nextSide === undefined || nextSide === lease.lastPrimarySide) return
    lease.lastPrimarySide = nextSide
    runDesktopTeardown('pet-primary-side-sync', () => {
      send(lease, { type: 'command', command: { kind: 'companion-state', generation: lease.generation, primarySide: nextSide } })
    })
  }
  const syncAllPrimarySides = (): void => { for (const lease of leases.values()) syncLeasePrimarySide(lease) }

  const settle = (lease: Lease, error?: Error): void => {
    for (const waiter of lease.waiters) {
      clearTimeout(waiter.timer)
      if (error) waiter.reject(error)
      else waiter.resolve()
    }
    lease.waiters.clear()
  }
  const clearCandidateState = (lease: Lease, ackReason?: string): void => {
    lease.candidateAssets.clear()
    lease.candidateAssetsGeneration = 0
    lease.candidate = undefined
    lease.candidatePrepared = false
    if (lease.assetAck) {
      clearTimeout(lease.assetAck.timer)
      lease.assetAck.reject(new Error(ackReason ?? 'pet appearance aborted'))
      lease.assetAck = undefined
    }
  }
  const resetLeaseChannel = (lease: Lease, reason: string): void => {
    settle(lease, new Error(reason))
    if (lease.transfer) clearTimeout(lease.transfer.timer)
    lease.transfer?.cached.clear()
    lease.transfer = undefined
    clearCandidateState(lease, reason)
    lease.activationRequested = false
    lease.active = undefined
    lease.command = undefined
    lease.lastPrimarySide = undefined
    lease.readyAnnounced = false
    lease.commands.clear()
    lease.todoRequests.clear()
    lease.todoSeen.clear()
    lease.reminderPending.clear()
    lease.reminderSeen.clear()
  }
  const close = (lease: Lease): void => {
    if (leases.get(lease.petId) !== lease) return
    leases.delete(lease.petId)
    renderers.delete(lease.petContents)
    lease.unbind()
    resetLeaseChannel(lease, 'pet window closed')
    lease.handle.dispose()
    syncVisibilityChange()
    try { notify(lease, { type: 'closed', generation: lease.generation }) } catch (error) { console.warn('pet: owner close notification failed', error instanceof Error ? error.name : typeof error) }
  }
  const revokeOwner = (): void => {
    nativeReminder?.cancel()
    nativeReminderSeen.clear()
    ownerToken = undefined
    ownerEpoch = undefined
    for (const lease of [...leases.values()]) close(lease)
    latestGenerations.clear()
  }
  const watchOwner = (owner: BrowserWindow): void => {
    if (observedOwner === owner) return
    releaseOwnerWatch?.()
    revokeOwner()
    observedOwner = owner; ownerNavigating = false
    const ownerContents = owner.webContents
    const navigation = (
      details: Electron.Event<Partial<Electron.WebContentsDidStartNavigationEventParams>>,
      url?: string, inPlace?: boolean, mainFrame?: boolean,
    ): void => {
      if (!(details.isMainFrame ?? mainFrame)) return
      if (details.isSameDocument ?? inPlace) {
        const destination = URL.parse(details.url ?? url ?? '')
        const current = URL.parse(ownerContents.mainFrame.url)
        if (current && destination && !destination.username && !destination.password
          && current.protocol === destination.protocol && current.host === destination.host) return
      }
      ownerNavigating = true; revokeOwner()
    }
    const loaded = (): void => { ownerNavigating = false }
    const loadFailed = (_e: Electron.Event, _c: number, _d: string, _u: string, isMainFrame: boolean): void => {
      if (isMainFrame) loaded()
    }
    const gone = (): void => { revokeOwner(); releaseOwnerWatch?.() }
    ownerContents.on('did-start-navigation', navigation)
    ownerContents.on('did-finish-load', loaded)
    ownerContents.on('did-fail-load', loadFailed)
    ownerContents.on('did-stop-loading', loaded)
    ownerContents.on('destroyed', gone)
    ownerContents.on('render-process-gone', gone)
    owner.on('moved', syncAllPrimarySides)
    owner.on('resized', syncAllPrimarySides)
    owner.on('closed', gone)
    releaseOwnerWatch = () => {
      safeUnbind('pet-watch-owner-contents-unbind', !owner.isDestroyed() && !ownerContents.isDestroyed(), () => {
        ownerContents.removeListener('did-start-navigation', navigation)
        ownerContents.removeListener('did-finish-load', loaded)
        ownerContents.removeListener('did-fail-load', loadFailed)
        ownerContents.removeListener('did-stop-loading', loaded)
        ownerContents.removeListener('destroyed', gone)
        ownerContents.removeListener('render-process-gone', gone)
      })
      safeUnbind('pet-watch-owner-unbind', !owner.isDestroyed(), () => {
        owner.removeListener('moved', syncAllPrimarySides)
        owner.removeListener('resized', syncAllPrimarySides)
        owner.removeListener('closed', gone)
      })
      if (observedOwner === owner) observedOwner = undefined
      releaseOwnerWatch = undefined
    }
  }
  const ready = (lease: Lease): void => {
    if (leases.get(lease.petId) !== lease || !lease.loaded || !lease.rendererReady) return
    settle(lease)
    if (!lease.readyAnnounced) { lease.readyAnnounced = true; notify(lease, { type: 'ready', generation: lease.generation }) }
    if (pendingR2Confirm !== null) {
      const r2Confirm = pendingR2Confirm
      runDesktopTeardown('pet-ready-r2-confirm', () => {
        send(lease, { type: 'r2-confirm', generation: lease.generation, payload: r2Confirm })
      })
    }
    if (skydivePassive) {
      runDesktopTeardown('pet-ready-skydive-passive', () => {
        send(lease, { type: 'skydive-passive', generation: lease.generation, passive: true })
      })
    }
  }
  const rendererIdentity = (lease: Lease) => (
    lease.ownerEpoch === undefined ? {} : { identity: { petId: lease.petId, ownerEpoch: lease.ownerEpoch } }
  )
  const requirePrimary = (event: IpcMainInvokeEvent): BrowserWindow => {
    const primary = options.primary()
    if (disposed || !primary || primary.isDestroyed() || event.sender !== primary.webContents
      || event.senderFrame !== primary.webContents.mainFrame) throw new Error('pet rejected primary sender or frame')
    assertDesktopSender(event, ['app'])
    const url = new URL(event.senderFrame.url)
    if (url.host !== 'app' || url.username || url.password) throw new Error('pet rejected primary sender origin')
    for (const lease of [...leases.values()]) if (lease.owner !== primary) close(lease)
    watchOwner(primary)
    if (ownerNavigating) throw new Error('pet owner navigation in progress')
    return primary
  }
  const requireRenderer = (event: IpcMainInvokeEvent): Lease => {
    const lease = renderers.get(event.sender)
    if (disposed || !lease || leases.get(lease.petId) !== lease || options.primary() !== lease.owner || lease.owner.isDestroyed()
      || lease.handle.window.isDestroyed() || event.sender !== lease.handle.window.webContents
      || event.senderFrame !== lease.handle.window.webContents.mainFrame) throw new Error('pet rejected renderer sender or frame')
    assertDesktopSender(event, ['pet'])
    if (event.senderFrame.url !== 'dsh-app://pet/index.html') throw new Error('pet rejected renderer document')
    return lease
  }
  const checkGeneration = (lease: Lease, value: unknown): void => {
    if (positive(value, 'generation') !== lease.generation) throw new Error('pet stale generation')
  }
  const ownerPetId = (value: unknown): string => {
    if (value !== undefined) return text(value, 'petId')
    if (ownerClaimMode) throw new Error('petId required for owner claim')
    if (leases.size > 1) throw new Error('petId required for multiple pet windows')
    return 'avenlo-pet'
  }
  const requireOwnerToken = (value: unknown): void => {
    if (!ownerClaimMode && value === undefined) return
    if (ownerToken === undefined || value !== ownerToken) throw new Error('pet stale owner claim')
  }
  const ownerLease = (value: unknown, requestedGeneration: unknown, requestedOwner?: unknown): Lease => {
    requireOwnerToken(requestedOwner)
    const lease = leases.get(ownerPetId(value))
    if (lease === undefined) throw new Error('pet window closed')
    checkGeneration(lease, requestedGeneration)
    if (value !== undefined) lease.tagged = true
    return lease
  }
  const waitReady = (lease: Lease): Promise<void> => {
    if (lease.loaded && lease.rendererReady) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const waiter: ReadyWaiter = {
        resolve, reject,
        timer: setTimeout(() => { lease.waiters.delete(waiter); reject(new Error('pet renderer readiness timeout')) }, options.readyTimeoutMs),
      }
      lease.waiters.add(waiter)
    })
  }
  const transferIdentity = (payload: unknown) => {
    const input = object(payload, ['ownerToken', 'petId', 'generation', 'requestId', 'appearanceRevision', 'asset'])
    const lease = ownerLease(input.petId, input.generation, input.ownerToken)
    const transfer = lease.transfer
    if (!transfer || transfer.header.requestId !== input.requestId || transfer.header.appearanceRevision !== input.appearanceRevision) {
      throw new Error('pet transfer identity mismatch')
    }
    return { lease, input, transfer }
  }
  const broadcastHud = (tag: string, deliver: (lease: Lease) => void): boolean => {
    if (disposed) return false
    const active = liveLeases().filter(lease => lease.loaded && lease.rendererReady)
    if (active.length === 0) return false
    let delivered = false
    for (const lease of active) runDesktopTeardown(tag, () => { deliver(lease); delivered = true })
    return delivered
  }
  const abortCandidate = (lease: Lease, candidate: PetDesktopAppearance): void => {
    if (lease.candidate !== candidate) return
    clearCandidateState(lease, 'pet appearance aborted')
    runDesktopTeardown('pet-appearance-abort-send', () => {
      send(lease, {
        type: 'appearance-abort',
        generation: candidate.generation,
        requestId: candidate.requestId,
        appearanceRevision: candidate.appearanceRevision,
      })
    })
  }

  const commandHandlers: Record<string, (lease: Lease, input: Record<string, unknown>) => PetDesktopCommand | undefined> = {
    'walk-to': (l, i) => validateWalkToCommand(i, l.generation),
    'edge-peek': (l, i) => validateEdgePeekCommand(i, l.generation),
    'window-supervisor': (l, i) => {
      const cmd = validateWindowSupervisorCommand(i, l.generation)
      l.handle.setWindowSupervisor?.(cmd.enabled)
      return cmd
    },
    'chat-affect': (l, i) => validateChatAffectCommand(i, l.generation),
    'companion-state': (l, i) => {
      const validated = validateCompanionStateCommand(i, l.generation)
      if (validated.primarySide !== undefined) l.lastPrimarySide = validated.primarySide
      if (validated.command.fullscreenSuppressed !== undefined) l.handle.setFullscreenSuppressed(validated.command.fullscreenSuppressed)
      return validated.command
    },
    'soft-sleep': (l, i) => ({ kind: 'soft-sleep', generation: l.generation, sleeping: bool(i.sleeping, 'invalid pet soft-sleep state') }),
    'panic-hide': (l, i) => { const hidden = bool(i.hidden, 'invalid pet panic-hide state'); l.handle.setPanicHidden?.(hidden); return { kind: 'panic-hide', generation: l.generation, hidden } },
    speaking: (l, i) => validateSpeakingCommand(i, l.generation),
    behavior: (l, i) => {
      const cmd = validateBehaviorCommand(i, l.generation)
      l.handle.setLockScreen(cmd.switches.lockScreen)
      return cmd
    },
    work: (l, i) => parseWorkCommand(i, l.generation),
    stop: (l, i) => {
      const commandId = text(i.commandId, 'commandId', 256)
      // 动作可能已自然结束；迟到的停止不得取消后继动作，也不升级为连接故障。
      return l.command?.identity.commandId === commandId ? { kind: 'stop', generation: l.generation, commandId } : undefined
    },
    play: (l, i) => {
      const commandIdentity = identity(i.identity)
      if (commandIdentity.petId !== l.petId) throw new Error('pet command identity does not match pet window')
      const active = l.active
      if (!active || commandIdentity.rendererGeneration !== l.generation
        || commandIdentity.appearanceRevision !== active.appearanceRevision || i.appearanceId !== active.appearanceId
        || i.appearanceVersion !== active.appearanceVersion) throw new Error('pet command requires matching prepared appearance')
      const name = canonical(i.name, 'action name')
      if (!active.assets.some(asset => asset.name === name)) throw new Error('pet unknown action')
      const running = l.command
      if (running && identityKeys.every(k => commandIdentity[k] === running.identity[k]) && name === running.name) {
        return undefined
      }
      const cmd: Extract<PetDesktopCommand, { kind: 'play' }> = {
        kind: 'play', generation: l.generation, identity: commandIdentity,
        appearanceId: active.appearanceId, appearanceVersion: active.appearanceVersion, name,
      }
      l.command = cmd
      l.commands.set(commandIdentity.commandId, commandIdentity)
      while (l.commands.size > 32) {
        const oldest = l.commands.keys().next().value
        if (oldest === undefined) break
        l.commands.delete(oldest)
      }
      return cmd
    },
  }

  const reportHandlers: Record<string, (lease: Lease, input: Record<string, unknown>) => void> = {
    gesture: (l, i) => {
      notify(l, {
        type: 'gesture', generation: l.generation,
        kind: enumChoice(i.kind, GESTURE_KINDS, 'invalid pet gesture kind'),
        gestureId: positive(i.gestureId, 'gestureId'),
      })
    },
    'ptt-voice': (l, i) => {
      notify(l, { type: 'ptt-voice', generation: l.generation, active: bool(i.active, 'invalid pet ptt-voice active flag') })
    },
    feeding: (l, i) => {
      notify(l, { type: 'feeding', generation: l.generation, treat: enumChoice(i.treat, FEEDING_TREATS, 'invalid pet feeding treat') })
    },
    'drop-files': (l, i) => { notify(l, validateDropFilesEvent(i, l.generation)) },
    'bubble-action': (l, i) => {
      const actionId = text(i.actionId, 'actionId', 64)
      const noticeId = opt(i.noticeId, v => text(v, 'noticeId', 128))
      const sessionId = opt(i.sessionId, v => text(v, 'sessionId', 128))
      const draft = opt(i.draft, v => text(v, 'draft', 512))
      const r2Decision = noticeId?.startsWith('r2-confirm:') && Object.hasOwn(R2_DECISIONS, actionId) ? R2_DECISIONS[actionId] : undefined
      if (noticeId !== undefined && r2Decision !== undefined) {
        const token = noticeId.slice('r2-confirm:'.length)
        if (token.length === 0 || pendingR2Confirm?.token !== token) return
        const matched = pendingR2Confirm; pendingR2Confirm = null
        options.onR2Decision?.(pickDefined({
          token: matched.token, eventId: matched.eventId, sessionId: matched.sessionId, decision: r2Decision,
        }))
        return
      }
      notify(l, pickDefined({ type: 'bubble-action' as const, generation: l.generation, actionId, noticeId, sessionId, draft }))
    },
    'asset-ack': (l, i) => {
      const candidate = l.candidate, ack = l.assetAck
      if (!candidate || !ack || i.requestId !== candidate.requestId || i.appearanceRevision !== candidate.appearanceRevision
        || i.name !== ack.name) throw new Error('pet asset acknowledgement identity mismatch')
      clearTimeout(ack.timer); l.assetAck = undefined; ack.resolve()
    },
    prepared: (l, i) => {
      const candidate = l.candidate
      const failingAssetAck = i.ok === false && l.assetAck !== undefined
      if (!candidate || (!l.candidateDelivered && !failingAssetAck) || l.candidatePrepared || i.requestId !== candidate.requestId
        || i.appearanceRevision !== candidate.appearanceRevision || typeof i.ok !== 'boolean') {
        throw new Error('pet prepared identity mismatch')
      }
      const reason = opt(i.reason, v => text(v, 'reason', 1024))
      l.candidateAssets.clear(); l.candidateAssetsGeneration = 0
      l.candidatePrepared = i.ok
      if (!i.ok) {
        l.candidate = undefined
        if (l.assetAck !== undefined) {
          const ack = l.assetAck
          clearTimeout(ack.timer); l.assetAck = undefined
          ack.reject(new Error(reason ?? 'pet asset fetch failed'))
        }
      }
      notify(l, pickDefined({
        type: 'prepared' as const, generation: l.generation, requestId: candidate.requestId,
        appearanceRevision: candidate.appearanceRevision, ok: i.ok, reason,
      }))
    },
    activated: (l, i) => {
      const candidate = l.candidate
      if (!candidate || !l.candidatePrepared || !l.activationRequested || i.requestId !== candidate.requestId
        || i.appearanceRevision !== candidate.appearanceRevision) throw new Error('pet activated identity mismatch')
      l.active = candidate; l.candidate = undefined; l.candidatePrepared = false
      l.activationRequested = false; l.lastPrimarySide = undefined
      notify(l, { type: 'activated', generation: l.generation, requestId: candidate.requestId, appearanceRevision: candidate.appearanceRevision })
      syncLeasePrimarySide(l)
    },
    receipt: (l, i) => {
      const raw = object(i.report, [...identityKeys, 'status', 'reason'])
      const commandId = text(raw.commandId, 'commandId', 256)
      const known = l.commands.get(commandId)
      if (!known || !identityKeys.every(key => raw[key] === known[key])) throw new Error('pet receipt identity mismatch')
      const status = enumChoice(raw.status, RECEIPT_STATUSES, 'invalid pet receipt status')
      const report: PetPlaybackReceipt = pickDefined({ ...known, status, reason: opt(raw.reason, v => text(v, 'reason', 1024)) })
      if (status !== 'playing' && l.command?.identity.commandId === commandId) l.command = undefined
      if (status !== 'playing') l.commands.delete(commandId)
      notify(l, { type: 'receipt', generation: l.generation, report })
    },
    'action-request': (l, i) => { notify(l, { type: 'action-request', generation: l.generation, name: canonical(i.name, 'action name') }) },
    'reminder-receipt': (l, i) => {
      if (l.ownerEpoch === undefined || typeof i.displayed !== 'boolean') throw new TypeError('invalid reminder receipt')
      const requestId = text(i.requestId, 'reminder requestId', 256)
      const expiry = l.reminderPending.get(requestId)
      if (expiry === undefined || !l.reminderPending.delete(requestId)) throw new Error('reminder receipt identity mismatch')
      notify(l, {
        type: 'reminder-receipt', generation: l.generation, requestId,
        displayed: i.displayed && Date.now() < expiry && l.handle.window.isVisible(),
      })
    },
    'whisper-request': (l, i) => {
      if (l.ownerEpoch === undefined) throw new Error('pet whisper requires owner claim')
      notify(l, pickDefined({
        type: 'whisper-request' as const, generation: l.generation,
        requestId: text(i.requestId, 'requestId', 256), imageName: opt(i.imageName, v => text(v, 'imageName', 128)),
      }))
    },
    'sleep-state': (l, i) => {
      const sleeping = bool(i.sleeping, 'invalid pet sleep state')
      const hasInteraction = i.interactionId !== undefined || i.interactionStartedAt !== undefined
      if (hasInteraction && l.ownerEpoch === undefined) throw new TypeError('invalid pet sleep interaction')
      notify(l, {
        type: 'sleep-state', generation: l.generation, sleeping,
        ...(hasInteraction ? {
          interactionId: positive(i.interactionId, 'sleep interaction'),
          interactionStartedAt: positive(i.interactionStartedAt, 'sleep interaction start time'),
        } : {}),
      })
    },
    'visibility-state': (l, i) => {
      notify(l, { type: 'visibility-state', generation: l.generation, visible: bool(i.visible, 'invalid pet visibility state') })
    },
    'call-request': (l, i) => { notify(l, { type: 'call-request', generation: l.generation, requestId: text(i.requestId, 'requestId', 256) }) },
    'call-control': (l, i) => {
      notify(l, { type: 'call-control', generation: l.generation, action: enumChoice(i.action, CALL_ACTIONS, 'invalid pet call-control action') })
    },
    'todo-cancel': (l, i) => {
      if (l.ownerEpoch === undefined) throw new Error('pet todo requires owner claim')
      const requestId = text(i.requestId, 'todo requestId', 256)
      if (l.todoRequests.delete(requestId)) notify(l, { type: 'todo-cancel', generation: l.generation, requestId })
    },
    'todo-request': (l, i) => {
      if (l.ownerEpoch === undefined) throw new Error('pet todo requires owner claim')
      const requestId = text(i.requestId, 'todo requestId', 256)
      if (l.todoSeen.has(requestId) || l.todoRequests.has(requestId) || l.todoRequests.size >= 32) {
        throw new Error('pet todo request already pending or limit reached')
      }
      const request = validateTodoRequestPayload(i.request)
      l.todoRequests.set(requestId, request.action)
      recordBoundedSeen(l.todoSeen, requestId)
      try { notify(l, { type: 'todo-request', generation: l.generation, requestId, request }) }
      catch (error) { l.todoRequests.delete(requestId); throw error }
    },
    'input-request': (l, i) => {
      if (typeof i.text !== 'string' || !i.text.trim() || i.text.length > 4096 || hasControlCharacter(i.text, true)) {
        throw new TypeError('invalid pet input text')
      }
      notify(l, {
        type: 'input-request', generation: l.generation, text: i.text,
        requestId: text(i.requestId, 'requestId', 256), attemptId: text(i.attemptId, 'attemptId', 256),
      })
    },
  }
  for (const simpleType of SIMPLE_REPORT_EVENTS) {
    reportHandlers[simpleType] = (l) => { notify(l, { type: simpleType, generation: l.generation }) }
  }

  const register = (channel: string, operation: (event: IpcMainInvokeEvent, payload: unknown) => unknown): void => {
    ipcMain.handle(channel, operation)
    installed.push(channel)
  }
  const setDisplayWatch = (enabled: boolean): void => {
    const op = enabled ? 'on' : 'removeListener'
    screen[op]('display-added', onDisplayChange)
    screen[op]('display-removed', onDisplayChange)
    screen[op]('display-metrics-changed', onDisplayChange)
  }
  const cleanupCore = (): void => {
    setDisplayWatch(false)
    for (const lease of [...leases.values()]) close(lease)
    releaseOwnerWatch?.()
    for (const channel of installed) ipcMain.removeHandler(channel)
  }

  try {
    setDisplayWatch(true)

    register(PET_IPC.claimOwner, (event, payload) => {
      requirePrimary(event)
      const expected = object(payload, ['expectedOwner']).expectedOwner
      if (expected !== null && (typeof expected !== 'string' || expected.length === 0)) throw new TypeError('invalid pet owner claim')
      if ((ownerToken ?? null) !== expected) throw new Error('pet owner claim conflict')
      const next = randomUUID()
      revokeOwner(); ownerClaimMode = true; ownerToken = next; ownerEpoch = randomUUID()
      return { ownerToken: next }
    })

    register(PET_IPC.reminderAttention, (event, payload) => {
      const primary = requirePrimary(event)
      const header = object(payload, ['ownerToken', 'requestId', 'action', 'expiresAt', 'text'])
      if (!ownerClaimMode || ownerToken === undefined) throw new Error('pet reminder requires a current owner claim')
      requireOwnerToken(header.ownerToken)
      const requestId = text(header.requestId, 'reminder request', 36)
      if (!UUID_V4.test(requestId)) throw new TypeError('invalid pet reminder request id')
      if (header.action === 'cancel') {
        object(payload, ['ownerToken', 'requestId', 'action'])
        if (nativeReminder?.requestId === requestId) nativeReminder.cancel()
        return false
      }
      if (header.action !== 'show') throw new TypeError('invalid pet reminder action')
      const body = text(header.text, 'reminder text', 600)
      const expiresAt = positive(header.expiresAt, 'reminder expiry')
      const now = Date.now()
      if (expiresAt <= now || expiresAt - now > 5000 || !Notification.isSupported()) return false
      for (const [id, expiry] of nativeReminderSeen) if (expiry <= now) nativeReminderSeen.delete(id)
      if (nativeReminder !== undefined || nativeReminderSeen.has(requestId) || nativeReminderSeen.size >= 32) return false
      nativeReminderSeen.set(requestId, now + 60_000)
      const claim = ownerToken
      const notification = new Notification({ title: 'Avenlo', body, silent: true })
      return new Promise<boolean>((resolve) => {
        const finish = (displayed: boolean): void => {
          if (nativeReminder?.requestId !== requestId) return
          nativeReminder = undefined
          clearTimeout(timer)
          notification.removeListener('show', shown)
          notification.removeListener('close', cancelled)
          notification.removeListener('failed', cancelled)
          if (!displayed) {
            try { notification.close() } catch (error) {
              console.warn('pet: native reminder close failed', error instanceof Error ? error.name : typeof error)
            }
          }
          resolve(displayed)
        }
        const cancelled = (): void => { finish(false) }
        const shown = (): void => {
          finish(Date.now() < expiresAt && !disposed && !primary.isDestroyed() && options.primary() === primary && ownerToken === claim)
        }
        const timer = setTimeout(cancelled, expiresAt - now)
        nativeReminder = { requestId, cancel: cancelled }
        notification.once('show', shown)
        notification.once('close', cancelled)
        notification.once('failed', cancelled)
        try { notification.show() } catch (error) {
          console.warn('pet: native reminder display failed', error instanceof Error ? error.name : typeof error)
          cancelled()
        }
      })
    })

    register(PET_IPC.open, (event, payload) => {
      const owner = requirePrimary(event)
      const input = object(payload, ['ownerToken', 'petId', 'generation', 'bounds', 'visible', 'sizePercent', 'home', 'displayHint'])
      requireOwnerToken(input.ownerToken)
      const petId = ownerPetId(input.petId)
      const nextGeneration = positive(input.generation, 'generation')
      const visible = bool(input.visible ?? true, 'pet visibility must be boolean')
      const current = leases.get(petId)
      const latestGeneration = latestGenerations.get(petId) ?? 0
      if (nextGeneration < latestGeneration || (!current && nextGeneration === latestGeneration)) throw new Error('pet stale generation')
      const rectangle = opt(input.bounds, bounds)
      const displayHint = opt(input.displayHint, bounds)
      const sizePercent = opt(input.sizePercent, v => numInRange(v, 'invalid pet size percent', { min: 1, max: 100 }))
      const home = opt(input.home, validateHome)

      if (current) {
        if (input.petId !== undefined) current.tagged = true
        const sameGeneration = nextGeneration === current.generation
        if (rectangle || sizePercent !== undefined || home !== undefined) {
          const echoedClampedSize = rectangle !== undefined
            && sizePercent !== undefined
            && sizePercent !== current.sizePercent
            && rectangle.width === current.normalBounds.width
            && rectangle.height === current.normalBounds.height
            && (current.normalBounds.width !== current.configuredBounds.width
              || current.normalBounds.height !== current.configuredBounds.height)
          const requested = rectangle === undefined
            ? current.configuredBounds
            : echoedClampedSize
              ? { ...rectangle, width: current.configuredBounds.width, height: current.configuredBounds.height }
              : rectangle
          if (home !== undefined) current.home = home
          else if (rectangle && (rectangle.x !== current.normalBounds.x || rectangle.y !== current.normalBounds.y)) delete current.home
          if (sizePercent !== undefined) current.sizePercent = sizePercent
          current.handle.configureBounds(requested, sizePercent, current.home)
          const b = current.handle.getLayout().bounds
          current.configuredBounds = { ...requested, x: b.x, y: b.y }
          current.normalBounds = { ...b }
        } else if (!sameGeneration) {
          current.handle.setBounds(current.configuredBounds)
          current.normalBounds = { ...current.handle.getLayout().bounds }
        }
        if (!sameGeneration) {
          resetLeaseChannel(current, 'pet generation replaced')
          current.generation = nextGeneration
          current.handle.setWindowSupervisor?.(false); current.handle.setPanicHidden?.(false)
          current.handle.setInputState({ interactive: false, dragging: false, menuOpen: false })
          send(current, { type: 'init', generation: nextGeneration, layout: current.handle.getLayout(), ...rendererIdentity(current) })
          pushDisplays()
          ready(current)
        } else if (rectangle || sizePercent !== undefined || home !== undefined) {
          send(current, { type: 'layout', generation: nextGeneration, layout: current.handle.getLayout() })
        }
        if (visible) current.handle.show(); else current.handle.hide()
        syncVisibilityChange()
        if (sameGeneration && current.loaded && current.rendererReady) notify(current, { type: 'ready', generation: current.generation })
      } else {
        const area = screen.getPrimaryDisplay().workArea
        const requested = rectangle ?? { x: area.x + area.width - 320, y: area.y + area.height - 320, width: 320, height: 320 }
        const handle = createPetWindow(pickDefined({
          documentUrl: 'dsh-app://pet/index.html',
          preloadPath: options.preloadPath,
          bounds: requested,
          sizePercent,
          home,
          displayHint,
          isExcludedForegroundHandle: (hwnd: bigint) => {
            const primaryWin = options.primary()
            if (primaryWin === undefined || primaryWin.isDestroyed()) return false
            const primaryHwnd = readNativeWindowHandle(primaryWin)
            return primaryHwnd !== undefined && primaryHwnd !== 0n && hwnd === primaryHwnd
          },
          onViewportChange: (viewport: PetDesktopBounds) => {
            const activeLease = leases.get(petId)
            if (!activeLease || !activeLease.loaded || activeLease.handle.window.isDestroyed()) return
            runDesktopTeardown('pet-viewport-sync', () => {
              send(activeLease, { type: 'viewport', generation: activeLease.generation, viewport })
            })
          },
          onCursorGaze: (gaze: { nx: number; ny: number }) => {
            const activeLease = leases.get(petId)
            if (!activeLease?.active || !activeLease.loaded || !activeLease.rendererReady || activeLease.handle.window.isDestroyed()) return
            runDesktopTeardown('pet-cursor-gaze', () => {
              send(activeLease, validateCursorGazeMessage({ type: 'cursor-gaze', generation: activeLease.generation, nx: gaze.nx, ny: gaze.ny }))
            })
          },
        }))
        if (!visible) handle.hide()
        if (skydivePassive) handle.setSkydivePassive(true)
        if (captureExcluded) handle.setCaptureExcluded?.(true)
        const petContents = handle.window.webContents
        const ownerContents = owner.webContents
        const onClosed = (): void => { close(lease) }
        const onVisibility = (): void => { syncVisibilityChange() }
        const appliedBounds = handle.getLayout().bounds
        const lease: Lease = {
          petId, ownerToken, ownerEpoch, tagged: input.petId !== undefined, handle, petContents, owner,
          ownerContents, generation: nextGeneration, loaded: false, rendererReady: false, readyAnnounced: false,
          waiters: new Set(), candidateAssets: new Map(), candidateAssetsGeneration: 0,
          candidateDelivered: false, candidatePrepared: false, activationRequested: false,
          commands: new Map(), todoRequests: new Map(), todoSeen: new Set(), reminderPending: new Map(), reminderSeen: new Set(),
          configuredBounds: { ...requested, x: appliedBounds.x, y: appliedBounds.y },
          normalBounds: { ...appliedBounds },
          ...pickDefined({ home, sizePercent }),
          unbind: () => {
            safeUnbind('pet-window-unbind', !handle.window.isDestroyed(), () => {
              handle.window.removeListener('closed', onClosed)
              handle.window.removeListener('show', onVisibility)
              handle.window.removeListener('hide', onVisibility)
            })
            safeUnbind('pet-contents-unbind', !handle.window.isDestroyed() && !petContents.isDestroyed(), () => {
              petContents.removeListener('render-process-gone', onClosed)
              petContents.removeListener('preload-error', onClosed)
            })
            safeUnbind('pet-owner-closed-unbind', !owner.isDestroyed(), () => { owner.removeListener('closed', onClosed) })
            safeUnbind('pet-owner-contents-unbind', !owner.isDestroyed() && !ownerContents.isDestroyed(), () => {
              ownerContents.removeListener('destroyed', onClosed)
              ownerContents.removeListener('render-process-gone', onClosed)
            })
          },
        }
        leases.set(petId, lease)
        renderers.set(petContents, lease)
        if (leases.size > 1) for (const active of leases.values()) active.tagged = true
        handle.window.once('closed', onClosed)
        handle.window.on('show', onVisibility)
        handle.window.on('hide', onVisibility)
        petContents.on('render-process-gone', onClosed)
        petContents.on('preload-error', onClosed)
        owner.once('closed', onClosed)
        ownerContents.once('destroyed', onClosed)
        ownerContents.once('render-process-gone', onClosed)
        syncVisibilityChange()
        void handle.ready.then(() => {
          if (leases.get(petId) !== lease) return
          lease.loaded = true
          send(lease, { type: 'init', generation: lease.generation, layout: lease.handle.getLayout(), ...rendererIdentity(lease) })
          pushDisplays()
          ready(lease)
          syncVisibilityChange()
        }).catch(() => { close(lease) })
      }
      latestGenerations.set(petId, nextGeneration)
      if (home !== undefined) {
        const positioned = leases.get(petId)
        if (positioned !== undefined) {
          notify(positioned, { type: 'placement', generation: positioned.generation, bounds: positioned.handle.getLayout().bounds })
        }
      }
      return { generation: nextGeneration }
    })

    register(PET_IPC.hide, (event, payload) => {
      requirePrimary(event)
      if (payload !== null && typeof payload === 'object') {
        const input = object(payload, ['ownerToken', 'petId', 'generation'])
        requireOwnerToken(input.ownerToken)
        const lease = leases.get(ownerPetId(input.petId))
        const requestedGeneration = positive(input.generation, 'generation')
        if (lease !== undefined) { checkGeneration(lease, requestedGeneration); close(lease) }
        return
      }
      requireOwnerToken(undefined)
      const lease = leases.get(ownerPetId(payload))
      if (lease !== undefined) { if (payload !== undefined) lease.tagged = true; close(lease) }
    })

    register(PET_IPC.notice, (event, payload) => {
      requirePrimary(event)
      const input = object(payload, [
        'ownerToken', 'petId', 'generation', 'text', 'noticeId', 'actions', 'priority', 'reaction', 'actionHint',
        'imageName', 'capsule', 'call', 'chat', 'requestId', 'attemptId', 'sessionId', 'muted', 'whisper', 'todo', 'reminder',
      ])
      const lease = ownerLease(input.petId, input.generation, input.ownerToken)
      const noticeId = opt(input.noticeId, v => text(v, 'noticeId', 128))
      const priority = opt(input.priority, v => enumChoice(v, NOTICE_PRIORITIES, 'invalid pet notice priority'))
      const reaction = opt(input.reaction, v => enumChoice(v, NOTICE_REACTIONS, 'invalid pet notice reaction'))
      const actionHint = opt(input.actionHint, v => enumChoice(v, ALLOWED_NOTICE_ACTION_HINTS, 'invalid pet notice actionHint'))
      const actions = validateBubbleActions(input.actions)
      const imageName = opt(input.imageName, validateNoticeImageName)
      const capsule = validateBubbleCapsule(input.capsule)
      const call = opt(input.call, (v) => {
        const matched = enumChoice(v, CALL_STATES, 'invalid pet call state')
        return matched as PetCallState
      })
      const chat = opt(input.chat, v => enumChoice(v, CHAT_STATES, 'invalid pet chat state'))
      const sessionId = opt(input.sessionId, v => text(v, 'sessionId', 128))
      if ((chat === undefined) !== (input.requestId === undefined) || (chat === undefined) !== (input.attemptId === undefined)) {
        throw new TypeError('invalid pet chat request identity')
      }
      const requestId = opt(input.requestId, v => text(v, 'requestId', 256))
      const attemptId = opt(input.attemptId, v => text(v, 'attemptId', 256))
      const muted = opt(input.muted, v => bool(v, 'invalid pet mute boolean'))
      const hasDisplayExtras = actions !== undefined || noticeId !== undefined || priority !== undefined || reaction !== undefined
      const hasMediaExtras = imageName !== undefined || capsule !== undefined
      const hasComms = call !== undefined || chat !== undefined || sessionId !== undefined || muted !== undefined

      let whisper: PetWhisperNotice | undefined
      if (input.whisper !== undefined) {
        if (lease.ownerEpoch === undefined || hasComms || hasDisplayExtras) throw new TypeError('invalid pet whisper notice')
        const raw = object(input.whisper, ['state', 'requestId', 'expiresAt', 'automatic'])
        const reqId = text(raw.requestId, 'whisper requestId', 256)
        if (raw.state === 'result') {
          const expiresAt = positive(raw.expiresAt, 'whisper expiry')
          if (raw.automatic !== undefined && raw.automatic !== true) throw new TypeError('invalid pet whisper origin')
          whisper = pickDefined({
            state: 'result' as const,
            requestId: reqId,
            expiresAt,
            automatic: raw.automatic === true ? true as const : undefined,
          })
        } else if (raw.state === 'failed' && raw.expiresAt === undefined && raw.automatic === undefined && !hasMediaExtras) {
          whisper = { state: 'failed', requestId: reqId }
        } else {
          throw new TypeError('invalid pet whisper state')
        }
      }

      let todo: PetTodoResult | undefined
      if (input.todo !== undefined) {
        if (hasDisplayExtras || hasMediaExtras) throw new TypeError('invalid pet todo notice')
        const raw = object(input.todo, ['requestId', 'ok', 'items', 'error'])
        const reqId = text(raw.requestId, 'todo requestId', 256)
        const action = lease.todoRequests.get(reqId)
        if (action === undefined) throw new Error('pet todo request identity mismatch')
        if (raw.ok === false) {
          todo = { requestId: reqId, ok: false, error: text(raw.error, 'todo error', 256) }
        } else if (raw.ok === true && raw.error === undefined) {
          if ((action === 'list') !== (raw.items !== undefined)) throw new TypeError('invalid pet todo result for action')
          todo = pickDefined({ requestId: reqId, ok: true as const, items: validateTodoNoticeItems(raw.items) })
        } else {
          throw new TypeError('invalid pet todo result')
        }
        lease.todoRequests.delete(reqId)
      }

      let reminder: { action: 'show'; requestId: string; expiresAt: number } | { action: 'cancel'; requestId: string } | undefined
      if (input.reminder !== undefined) {
        const blockedReminder = lease.ownerEpoch === undefined || hasComms || whisper !== undefined
          || todo !== undefined || hasDisplayExtras || hasMediaExtras
        if (blockedReminder) throw new TypeError('invalid reminder notice')
        const raw = object(input.reminder, ['action', 'requestId', 'expiresAt'])
        const id = text(raw.requestId, 'reminder requestId', 256)
        if (raw.action === 'show') {
          if (lease.reminderSeen.has(id) || lease.reminderPending.has(id) || lease.reminderPending.size >= 32) {
            throw new Error('duplicate reminder request')
          }
          const expiresAt = raw.expiresAt
          if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + 60_000) {
            throw new TypeError('invalid reminder expiry')
          }
          recordBoundedSeen(lease.reminderSeen, id)
          lease.reminderPending.set(id, expiresAt)
          reminder = { action: 'show', requestId: id, expiresAt }
        } else if (raw.action === 'cancel' && raw.expiresAt === undefined) {
          lease.reminderPending.delete(id)
          reminder = { action: 'cancel', requestId: id }
        } else {
          throw new TypeError('invalid reminder action')
        }
      }

      const canClearBubble = input.text === '' && !hasDisplayExtras && !hasMediaExtras && !hasComms
        && actionHint === undefined && whisper === undefined && todo === undefined && reminder === undefined
      const resolvedText = canClearBubble ? '' : noticeText(input.text, 256)
      const attachIdentity = whisper !== undefined || todo !== undefined || reminder !== undefined

      try {
        send(lease, {
          ...pickDefined({
            type: 'notice' as const,
            generation: lease.generation,
            text: resolvedText,
            noticeId,
            actions: actions !== undefined && actions.length > 0 ? actions : undefined,
            priority,
            reaction,
            actionHint,
            imageName,
            capsule,
            call,
            chat,
            requestId,
            attemptId,
            sessionId,
            muted,
            whisper,
            todo,
            reminder,
          }),
          ...(attachIdentity ? rendererIdentity(lease) : {}),
        })
      } catch (error) {
        if (reminder?.action === 'show') lease.reminderPending.delete(reminder.requestId)
        throw error
      }
    })

    register(PET_IPC.setVoiceHotkey, (event, payload) => {
      requirePrimary(event)
      if (typeof payload !== 'string') throw new TypeError('invalid pet voice hotkey')
      const trimmed = payload.trim()
      if (trimmed.length > 64 || hasControlCharacter(trimmed)) throw new TypeError('invalid pet voice hotkey')
      options.onSetVoiceHotkey?.(trimmed)
    })

    register(PET_IPC.focusMainWindow, (event) => {
      const primary = requirePrimary(event)
      if (skydivePassive) return
      if (typeof primary.isMinimized === 'function' && primary.isMinimized() && typeof primary.restore === 'function') primary.restore()
      if (typeof primary.show === 'function') primary.show()
      if (typeof primary.focus === 'function') primary.focus()
    })

    register(PET_IPC.presentBegin, (event, payload) => {
      requirePrimary(event)
      const input = object(payload, [
        'ownerToken', 'petId', 'generation', 'requestId', 'appearanceId', 'appearanceVersion', 'appearanceRevision', 'catalog',
      ])
      const lease = ownerLease(input.petId, input.generation, input.ownerToken)
      if (lease.candidate || lease.transfer) throw new Error('pet appearance preparation busy')
      text(input.requestId, 'requestId', 256); positive(input.appearanceRevision, 'appearanceRevision')
      canonical(input.appearanceId, 'appearanceId'); text(input.appearanceVersion, 'appearanceVersion')
      const catalog = object(input.catalog, ['actions', 'scheduler'])
      if (!Array.isArray(catalog.actions) || catalog.actions.length === 0 || catalog.actions.length > 1024) {
        throw new TypeError('invalid pet transfer action count')
      }
      lease.candidateAssets.clear(); lease.candidateAssetsGeneration = 0
      const cached = new Map<string, CachedPetAsset>()
      const timer = setTimeout(() => { cached.clear(); if (lease.transfer?.cached === cached) lease.transfer = undefined }, 300_000)
      lease.transfer = { header: input, assets: [], cached, bytes: 0, timer }
    })

    register(PET_IPC.presentAsset, (event, payload) => {
      requirePrimary(event)
      const { transfer, input } = transferIdentity(payload)
      const value = object(input.asset, ['name', 'role', 'mime', 'bytes', 'dataBase64', 'digest'])
      const name = canonical(value.name, 'action name')
      if (transfer.assets.some(asset => asset.name === name)) throw new TypeError('duplicate pet action name')
      const role = enumChoice(value.role, ASSET_ROLES, 'invalid pet asset role')
      const mime = enumChoice(value.mime, ASSET_MIMES, 'invalid pet asset MIME')
      const bytes = parsePetAssetBytes(value, options.maxAssetBytes, transfer.bytes, options.maxTotalAssetBytes)
      if (typeof value.digest !== 'string' || !SHA256_HEX.test(value.digest)) throw new TypeError('pet asset digest mismatch')
      const catalog = transfer.header.catalog as { actions: unknown[] }
      if (transfer.assets.length >= catalog.actions.length) throw new TypeError('too many pet assets')
      const cached = transfer.cached.get(value.digest)
      if (cached !== undefined) {
        if (cached.mime !== mime) throw new TypeError('pet asset MIME conflict for identical digest')
        if (!bytes.equals(cached.bytes)) throw new TypeError('pet asset digest mismatch')
      } else {
        transfer.cached.set(validateAssetDigest(value.digest, bytes), { bytes, mime })
      }
      transfer.assets.push({ name, role, mime, dataBase64: '', digest: value.digest })
      transfer.bytes += bytes.length
    })

    register(PET_IPC.presentAbort, (event, payload) => {
      requirePrimary(event)
      const { lease, transfer } = transferIdentity(payload)
      clearTimeout(transfer.timer); transfer.cached.clear(); lease.transfer = undefined
    })

    register(PET_IPC.presentFinish, async (event, payload) => {
      requirePrimary(event)
      const { lease, transfer } = transferIdentity(payload)
      const candidate = validatedTransferAppearance(transfer.header, transfer.assets)
      clearTimeout(transfer.timer)
      const stagedAssets = new Map(transfer.cached)
      transfer.cached.clear(); lease.transfer = undefined
      if (lease.candidate) { stagedAssets.clear(); throw new Error('pet appearance preparation busy') }
      lease.candidate = candidate; lease.candidateAssets = stagedAssets; lease.candidateAssetsGeneration = candidate.generation
      lease.candidateDelivered = false; lease.candidatePrepared = false; lease.activationRequested = false
      try {
        await waitReady(lease)
        if (leases.get(lease.petId) !== lease || lease.candidate !== candidate) throw new Error('pet appearance preparation replaced')
        const { assets, ...appearance } = candidate
        send(lease, { type: 'appearance-begin', appearance })
        const assetUrlPrefix = `dsh-app://pet/assets/${encodeURIComponent(lease.petId)}/${String(candidate.generation)}/`
        for (const asset of assets) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => { lease.assetAck = undefined; reject(new Error('pet asset acknowledgement timeout')) }, options.readyTimeoutMs)
            lease.assetAck = { name: asset.name, resolve, reject, timer }
            try {
              send(lease, {
                type: 'appearance-asset', generation: candidate.generation, requestId: candidate.requestId,
                appearanceRevision: candidate.appearanceRevision, asset: { ...asset, dataBase64: '', assetUrl: `${assetUrlPrefix}${asset.digest}` },
              })
            } catch (error) {
              clearTimeout(timer); lease.assetAck = undefined
              reject(error instanceof Error ? error : new Error('Desktop pet asset delivery failed', { cause: error }))
            }
          })
          if (leases.get(lease.petId) !== lease || lease.candidate !== candidate) throw new Error('pet appearance preparation replaced')
        }
        lease.candidateDelivered = true
        send(lease, {
          type: 'appearance-finish', generation: candidate.generation, requestId: candidate.requestId,
          appearanceRevision: candidate.appearanceRevision,
        })
      } catch (error) {
        abortCandidate(lease, candidate)
        throw error
      }
    })

    register(PET_IPC.preview, async (event, payload) => {
      requirePrimary(event)
      const input = object(payload, APPEARANCE_KEYS)
      const lease = ownerLease(input.petId, input.generation, input.ownerToken)
      if (!Array.isArray(input.assets) || input.assets.length !== 1) throw new TypeError('pet preview requires only the installed idle asset')
      const preview = appearancePayload(input, options)
      if (preview.requestId !== `resume:${String(preview.appearanceRevision)}`) throw new Error('pet preview requires a committed resume')
      await waitReady(lease)
      requirePrimary(event)
      if (ownerLease(input.petId, input.generation, input.ownerToken) !== lease
        || lease.active !== undefined || lease.candidate !== undefined || lease.transfer !== undefined) {
        throw new Error('pet preview superseded')
      }
      send(lease, { type: 'appearance-preview', appearance: preview })
    })

    register(PET_IPC.present, async (event, payload) => {
      requirePrimary(event)
      const input = object(payload, APPEARANCE_KEYS)
      const lease = ownerLease(input.petId, input.generation, input.ownerToken)
      const candidate = appearancePayload(input, options)
      if (lease.candidate || lease.transfer) throw new Error('pet appearance preparation busy')
      lease.candidate = candidate; lease.candidateDelivered = false; lease.candidatePrepared = false; lease.activationRequested = false
      try {
        await waitReady(lease)
        if (leases.get(lease.petId) !== lease || lease.candidate !== candidate) throw new Error('pet appearance preparation replaced')
        lease.candidateDelivered = true
        send(lease, { type: 'appearance', appearance: candidate })
      } catch (error) {
        if (lease.candidate === candidate) lease.candidate = undefined
        throw error
      }
    })

    register(PET_IPC.activate, (event, payload) => {
      requirePrimary(event)
      const input = object(payload, ['ownerToken', 'petId', 'generation', 'requestId', 'appearanceRevision'])
      const lease = ownerLease(input.petId, input.generation, input.ownerToken)
      const candidate = lease.candidate
      if (!candidate || !lease.candidatePrepared || input.requestId !== candidate.requestId
        || input.appearanceRevision !== candidate.appearanceRevision) throw new Error('pet activation identity mismatch')
      if (lease.activationRequested) return
      lease.activationRequested = true
      send(lease, { type: 'activate', generation: lease.generation, requestId: candidate.requestId, appearanceRevision: candidate.appearanceRevision })
    })

    register(PET_IPC.discard, (event, payload) => {
      requirePrimary(event)
      const input = object(payload, ['ownerToken', 'petId', 'generation', 'requestId', 'appearanceRevision'])
      const lease = ownerLease(input.petId, input.generation, input.ownerToken)
      const candidate = lease.candidate
      if (!candidate || input.requestId !== candidate.requestId || input.appearanceRevision !== candidate.appearanceRevision
        || lease.activationRequested) throw new Error('pet discard identity mismatch')
      clearCandidateState(lease, 'pet appearance discarded')
      send(lease, { type: 'appearance-abort', generation: lease.generation, requestId: candidate.requestId, appearanceRevision: candidate.appearanceRevision })
      send(lease, { type: 'discard', generation: lease.generation, requestId: candidate.requestId, appearanceRevision: candidate.appearanceRevision })
    })

    register(PET_IPC.command, (event, payload) => {
      requirePrimary(event)
      const input = object(payload, [
        'ownerToken', 'petId', 'kind', 'generation', 'petName', 'identity', 'appearanceId', 'appearanceVersion', 'name',
        'commandId', 'state', 'task', 'sessions', 'speaking', 'level', 'caption', 'sleeping', 'hidden', 'mood', 'vitals',
        'resting', 'activity', 'moodLabel', 'anger', 'primarySide', 'vibePreset', 'fullscreenSuppressed', 'silent', 'voiceCallActive',
        'intensity', 'x', 'y', 'clip', 'returnAfterMs', 'taskId', 'priority', 'enabled', 'side', 'frequency', 'physics',
        'switches', 'fixed', 'home',
      ])
      const lease = ownerLease(input.petId, input.generation, input.ownerToken)
      const handler = typeof input.kind === 'string' ? commandHandlers[input.kind] : undefined
      if (handler === undefined) throw new TypeError('invalid pet command kind')
      const cmd = handler(lease, input)
      if (cmd !== undefined) send(lease, { type: 'command', command: cmd })
    })

    register(PET_IPC.rendererReady, (event) => {
      const lease = requireRenderer(event)
      lease.rendererReady = true
      ready(lease)
      return { generation: lease.generation, layout: lease.handle.getLayout(), ...rendererIdentity(lease) }
    })

    register(PET_IPC.rendererInput, (event, payload) => {
      const lease = requireRenderer(event)
      const input = object(payload, ['generation', 'state'])
      checkGeneration(lease, input.generation)
      const state = object(input.state, ['interactive', 'dragging', 'menuOpen', 'panelOpen', 'body', 'rects', 'overlayRects'])
      const { interactive, dragging, menuOpen, panelOpen } = state
      if (typeof interactive !== 'boolean' || typeof dragging !== 'boolean'
        || typeof menuOpen !== 'boolean' || (panelOpen !== undefined && typeof panelOpen !== 'boolean')) {
        throw new TypeError('pet input requires boolean interaction flags')
      }
      lease.menuOpen = menuOpen
      lease.handle.setInputState(pickDefined({
        interactive, dragging, menuOpen, panelOpen,
        body: opt(state.body, inputRectangle),
        rects: inputRectangles(state.rects),
        overlayRects: inputRectangles(state.overlayRects),
      }))
    })

    register(PET_IPC.rendererMove, (event, payload) => {
      const lease = requireRenderer(event)
      const input = object(payload, ['generation', 'bounds', 'transient'])
      checkGeneration(lease, input.generation)
      if (input.transient !== undefined && typeof input.transient !== 'boolean') throw new TypeError('pet transient move must be boolean')
      const next = bounds(input.bounds)
      if (input.transient === true) {
        const prev = lease.handle.getLayout()
        const target = lease.sizePercent !== undefined && lease.menuOpen !== true
          ? { x: next.x, y: next.y, width: lease.configuredBounds.width, height: lease.configuredBounds.height }
          : next
        lease.handle.setBounds(target)
        const curr = lease.handle.getLayout()
        if (curr.bounds.width !== next.width || curr.bounds.height !== next.height) {
          send(lease, { type: 'layout', generation: lease.generation, layout: curr })
          return undefined
        }
        const changed = curr.viewport.x !== prev.viewport.x || curr.viewport.y !== prev.viewport.y
          || curr.viewport.width !== prev.viewport.width || curr.viewport.height !== prev.viewport.height
        return changed ? { viewport: curr.viewport } : undefined
      }
      // 真实移动之后以新位置为准。临时浮层移动不会解除角落锚点。
      delete lease.home
      // 普通运动只采纳位移；宽高恒定取用户配置尺寸，菜单展开尺寸不会经拖拽/飞行落盘。
      lease.handle.setBounds({ x: next.x, y: next.y, width: lease.configuredBounds.width, height: lease.configuredBounds.height })
      commitLayoutAndNotify(lease)
      syncLeasePrimarySide(lease)
    })

    register(PET_IPC.rendererReport, (event, payload) => {
      const lease = requireRenderer(event)
      const input = object(payload, [
        'type', 'generation', 'requestId', 'attemptId', 'appearanceRevision', 'ok', 'reason', 'report',
        'name', 'text', 'action', 'sleeping', 'interactionId', 'interactionStartedAt', 'visible', 'imageName', 'request',
        'displayed', 'gestureId', 'kind', 'actionId', 'noticeId', 'sessionId', 'draft', 'active', 'paths',
        'inlineImages', 'inlineText', 'mode', 'treat',
      ])
      checkGeneration(lease, input.generation)
      const handler = typeof input.type === 'string' ? reportHandlers[input.type] : undefined
      if (handler === undefined) throw new TypeError('invalid pet renderer event')
      handler(lease, input)
    })
  } catch (error) {
    cleanupCore()
    throw error
  }

  const noStoreHeaders = { 'Cache-Control': 'no-store' } as const
  const empty = (status: number): Response => new Response(null, { status, headers: noStoreHeaders })
  const serveAsset = (request: Request): Response => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return empty(405)
    if (disposed) return empty(404)
    const origin = request.headers.get('origin')
    if (origin !== null && origin !== 'dsh-app://pet') return empty(403)
    let url: URL
    try { url = new URL(request.url) } catch { return empty(400) /* Malformed URL rejected as 400. */ }
    if (url.protocol !== 'dsh-app:' || url.hostname !== 'pet' || url.username !== '' || url.password !== '' || url.search !== '') return empty(400)
    const parts = url.pathname.split('/')
    if (parts.length !== 5 || parts[0] !== '' || parts[1] !== 'assets') return empty(404)
    const [rawPetId = '', rawGeneration = '', rawDigest = ''] = [parts[2], parts[3], parts[4]]
    let petId: string
    try { petId = decodeURIComponent(rawPetId); text(petId, 'petId') } catch { return empty(400) /* Reject invalid percent-encoding or petId format. */ }
    if (!/^[1-9][0-9]{0,15}$/u.test(rawGeneration) || !SHA256_HEX.test(rawDigest)) return empty(400)
    const requestedGeneration = Number(rawGeneration)
    if (!Number.isSafeInteger(requestedGeneration)) return empty(400)
    const lease = leases.get(petId)
    const cached = lease && !lease.handle.window.isDestroyed() && options.primary() === lease.owner && !lease.owner.isDestroyed()
      && lease.generation === requestedGeneration && lease.candidateAssetsGeneration === requestedGeneration
      ? lease.candidateAssets.get(rawDigest)
      : undefined
    if (cached === undefined) return empty(404)
    return new Response(request.method === 'HEAD' ? null : new Uint8Array(cached.bytes), {
      status: 200,
      headers: { 'Content-Type': cached.mime, 'Content-Length': String(cached.bytes.byteLength), 'Cache-Control': 'no-store' },
    })
  }

  return {
    serveAsset,
    isVisible,
    toggleVisibility(): boolean {
      if (disposed) return false
      const active = liveLeases()
      if (active.length === 0) return false
      const hide = active.some(lease => lease.handle.window.isVisible())
      let toggled = false
      for (const lease of active) if (hide ? lease.handle.hide() : lease.handle.show()) toggled = true
      syncVisibilityChange()
      return toggled
    },
    triggerGlobalVoiceToggle(): boolean {
      if (disposed) return false
      const active = liveLeases()
      const target = active.find(lease => lease.handle.window.isVisible()) ?? active[0]
      if (target === undefined) return false
      notify(target, { type: 'global-voice-toggle', generation: target.generation })
      return true
    },
    publishCoDrive(event: PetCoDriveHudEvent): boolean {
      const label = opt(event.label, v => sanitizeWorkText(v, 80)) || undefined
      const reason = opt(event.reason, v => sanitizeWorkText(v, 48)) || undefined
      const hudText = opt(event.hudText, v => sanitizeWorkText(v, 256))
      return broadcastHud('pet-codrive-hud-send', (lease) => {
        const gaze = computeCoDriveGaze(lease, event.targetRect)
        send(lease, pickDefined({
          type: 'co-drive' as const, generation: lease.generation, active: event.active, phase: event.phase,
          nx: gaze?.nx, ny: gaze?.ny, label, reason,
        }))
        if (hudText) {
          send(lease, {
            type: 'notice', generation: lease.generation, text: hudText,
            capsule: { tone: 'dark', label: '接管控制' }, reaction: 'confused',
          })
        }
      })
    },
    presentR2Confirm(payload: PetR2ConfirmPayload | null): boolean {
      if (disposed) return false
      const sanitized = parseR2ConfirmPayload(payload)
      pendingR2Confirm = sanitized
      return broadcastHud('pet-r2-confirm-send', (lease) => { send(lease, { type: 'r2-confirm', generation: lease.generation, payload: sanitized }) })
    },
    setSkydivePassive(passive: boolean): void {
      if (disposed || skydivePassive === passive) return
      skydivePassive = passive
      for (const lease of liveLeases()) lease.handle.setSkydivePassive(passive)
      broadcastHud('pet-skydive-passive-send', (lease) => {
        send(lease, { type: 'skydive-passive', generation: lease.generation, passive })
      })
    },
    setCaptureExcluded(excluded: boolean): void {
      if (disposed) return
      captureExcluded = excluded
      for (const lease of liveLeases()) lease.handle.setCaptureExcluded?.(excluded)
    },
    dispose() {
      if (disposed) return
      disposed = true; pendingR2Confirm = null; skydivePassive = false; captureExcluded = false
      nativeReminder?.cancel(); nativeReminderSeen.clear(); cleanupCore()
      ownerToken = undefined; ownerEpoch = undefined; latestGenerations.clear()
    },
  }
}
