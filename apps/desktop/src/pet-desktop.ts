import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { ipcMain, Notification, screen, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import type {
  PetDesktopAppearance, PetDesktopAsset, PetDesktopBounds, PetDesktopCommand, PetDesktopEvent,
  PetDesktopMessage, PetFeedingTreat, PetGestureKind, PetWhisperNotice,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PlaybackIdentity, PetPlaybackReceipt } from '@deepseek-ai/dsh-avenlo-pet/types'
import { assertDesktopSender } from './ipc.ts'
import { convertPhysicalRectToDip, createPetWindow, petDisplayLayout, type PetWindowHandle } from './pet-window.ts'
import {
  PET_IPC,
  type DesktopPetHudMessage,
  type PetCoDriveHudEvent,
  type PetR2ConfirmPayload,
  type PetR2DecisionEvent,
} from './pet-ipc.ts'
export { PET_IPC } from './pet-ipc.ts'
import {
  ALLOWED_NOTICE_ACTION_HINTS,
  appearancePayload,
  bounds,
  canonical,
  hasControlCharacter,
  identity,
  identityKeys,
  inputRectangle,
  inputRectangles,
  noticeText,
  object,
  parsePetAssetBytes,
  positive,
  recordBoundedSeen,
  text,
  validateBehaviorCommand,
  validateBubbleActions,
  validateBubbleCapsule,
  validateChatAffectCommand,
  validateCompanionStateCommand,
  validateCursorGazeMessage,
  validateDropFilesEvent,
  validateEdgePeekCommand,
  validateNoticeImageName,
  validateSpeakingCommand,
  validateTodoNoticeItems,
  validateTodoRequestPayload,
  validateWalkToCommand,
  validateWindowSupervisorCommand,
  validatedTransferAppearance,
} from './pet-ipc-validators.ts'

function sanitizeWorkText(raw: unknown, maxUnits: number): string {
  if (typeof raw !== 'string') return ''
  let normalized = ''
  let pendingSpace = false
  for (let index = 0; index < raw.length; index++) {
    const code = raw.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) {
      if (normalized.length > 0) pendingSpace = true
      continue
    }
    if (pendingSpace) {
      normalized += ' '
      pendingSpace = false
    }
    normalized += raw.charAt(index)
  }
  const trimmed = normalized.trim()
  let out = ''
  for (const ch of trimmed) {
    if (out.length + ch.length > maxUnits) break
    out += ch
  }
  return out
}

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
  /** 最近被替换的命令身份，允许旧渲染回执按身份转发而不误判为连接故障。 */
  todoRequests: Map<string, 'list' | 'add' | 'update' | 'remove'>
  todoSeen: Set<string>
  reminderPending: Map<string, number>
  reminderSeen: Set<string>
  commands: Map<string, PlaybackIdentity>
  /** 用户配置的普通宠物锚点；transient move 不改它。 */
  normalBounds: PetDesktopBounds
  lastPrimarySide?: 'left' | 'right' | 'center' | undefined
  home?: import('@deepseek-ai/dsh-avenlo-pet/desktop').PetDesktopHome
  onClosed: () => void
  onVisibility: () => void
  onRendererFailure: () => void
  onOwnerClosed: () => void
}

/**
 * 安装独立桌宠窗口的受限 IPC 与瞬态协议素材读取面；卸载时释放自己的窗口、缓存、等待与 handler。
 * @param options 可信装配根提供的窗口和限额。
 * @returns 幂等释放句柄与 `dsh-app://pet/assets/...` 响应器。
 */
export function installDesktopPet(options: DesktopPetOptions): DesktopPetBroker {
  if (!isAbsolute(options.preloadPath) || options.preloadPath.includes('\0')) throw new TypeError('invalid pet preload path')
  for (const [name, value] of Object.entries({
    readyTimeoutMs: options.readyTimeoutMs,
    maxAssetBytes: options.maxAssetBytes,
    maxTotalAssetBytes: options.maxTotalAssetBytes,
  })) positive(value, name)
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
  const liveLeases = (): Lease[] => [...leases.values()].filter(
    lease => !lease.handle.window.isDestroyed() && !lease.owner.isDestroyed(),
  )
  const isVisible = (): boolean => !disposed && liveLeases().some(lease => lease.handle.window.isVisible())
  const syncVisibilityChange = (): void => {
    const next = isVisible()
    if (next === lastReportedVisible) return
    lastReportedVisible = next
    if (disposed) return
    try {
      options.onVisibilityChange?.()
    } catch (error: unknown) {
      console.warn('pet: visibility change callback failed', error instanceof Error ? error.name : typeof error)
    }
  }

  const pushDisplays = (): void => {
    const displays = petDisplayLayout()
    for (const lease of leases.values()) {
      try { send(lease, { type: 'displays', displays }) }
      catch (error) { console.warn('pet: display list delivery failed', error instanceof Error ? error.name : typeof error) }
    }
  }
  const onDisplayChange = (): void => {
    for (const lease of leases.values()) {
      try {
        if (!lease.handle.configureBounds(lease.normalBounds, undefined, lease.home)) continue
        const layout = lease.handle.getLayout()
        lease.normalBounds = { ...lease.normalBounds, x: layout.bounds.x, y: layout.bounds.y }
        send(lease, { type: 'layout', generation: lease.generation, layout })
        notify(lease, { type: 'placement', generation: lease.generation, bounds: layout.bounds })
      } catch (error) {
        console.warn('pet: display layout delivery failed', error instanceof Error ? error.name : typeof error)
      }
    }
    pushDisplays()
  }

  const notify = (lease: Lease, event: PetDesktopEvent): void => {
    if (options.primary() === lease.owner && !lease.owner.isDestroyed() && !lease.owner.webContents.isDestroyed()) {
      const tagged = lease.tagged ? { ...event, petId: lease.petId } : event
      lease.owner.webContents.send(PET_IPC.event, lease.ownerToken === undefined ? tagged : { ...tagged, ownerToken: lease.ownerToken })
    }
  }
  const send = (lease: Lease, message: PetDesktopMessage): void => {
    if (leases.get(lease.petId) !== lease || lease.handle.window.isDestroyed()) throw new Error('pet window closed')
    lease.handle.window.webContents.send(PET_IPC.message, message)
  }
  const sendHud = (lease: Lease, message: DesktopPetHudMessage): void => {
    if (leases.get(lease.petId) !== lease || lease.handle.window.isDestroyed()) throw new Error('pet window closed')
    lease.handle.window.webContents.send(PET_IPC.message, message)
  }
  const computeCoDriveGaze = (
    lease: Lease,
    targetRect?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
  ): { readonly nx: number; readonly ny: number } | undefined => {
    if (targetRect === undefined || !Number.isFinite(targetRect.w) || !Number.isFinite(targetRect.h)
      || targetRect.w <= 0 || targetRect.h <= 0) return undefined
    const dipTarget = convertPhysicalRectToDip(
      {
        left: targetRect.x,
        top: targetRect.y,
        right: targetRect.x + targetRect.w,
        bottom: targetRect.y + targetRect.h,
      },
      screen,
      lease.handle.window,
    )
    const petBounds = lease.handle.getLayout().bounds
    const petCx = petBounds.x + petBounds.width / 2
    const petCy = petBounds.y + petBounds.height / 2
    const targetCx = dipTarget.x + dipTarget.width / 2
    const targetCy = dipTarget.y + dipTarget.height / 2
    const dx = targetCx - petCx
    const dy = targetCy - petCy
    const dist = Math.hypot(dx, dy)
    if (dist <= 0.5) return { nx: 0, ny: 0 }
    const refSpan = Math.max(180, Math.max(petBounds.width, petBounds.height) * 1.4)
    const mag = Math.min(1, dist / refSpan)
    const round4 = (value: number): number => Math.round(value * 10_000) / 10_000
    return {
      nx: round4(Math.max(-1, Math.min(1, (dx / dist) * mag))),
      ny: round4(Math.max(-1, Math.min(1, (dy / dist) * mag))),
    }
  }
  const computePrimarySide = (owner: BrowserWindow, petBounds: PetDesktopBounds): 'left' | 'right' | 'center' | undefined => {
    if (owner.isDestroyed() || typeof owner.getBounds !== 'function') return undefined
    const ownerBounds = owner.getBounds()
    if (!Number.isFinite(ownerBounds.x) || !Number.isFinite(ownerBounds.width) || ownerBounds.width <= 0) return undefined
    const delta = (ownerBounds.x + ownerBounds.width / 2) - (petBounds.x + petBounds.width / 2)
    return Math.abs(delta) <= 80 ? 'center' : delta < 0 ? 'left' : 'right'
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
    try {
      send(lease, {
        type: 'command',
        command: { kind: 'companion-state', generation: lease.generation, primarySide: nextSide },
      })
    } catch (_sideErr) {
      // 窗口卸载期忽略主窗方位推送失败。
    }
  }
  const syncAllPrimarySides = (): void => {
    for (const lease of leases.values()) syncLeasePrimarySide(lease)
  }
  const settle = (lease: Lease, error?: Error): void => {
    for (const waiter of lease.waiters) {
      clearTimeout(waiter.timer)
      if (error) waiter.reject(error)
      else waiter.resolve()
    }
    lease.waiters.clear()
  }
  const clearTransientAssets = (lease: Lease): void => {
    lease.transfer?.cached.clear()
    lease.candidateAssets.clear()
    lease.candidateAssetsGeneration = 0
  }
  const close = (lease: Lease): void => {
    if (leases.get(lease.petId) !== lease) return
    leases.delete(lease.petId)
    renderers.delete(lease.petContents)
    if (!lease.handle.window.isDestroyed()) {
      try {
        lease.handle.window.removeListener('closed', lease.onClosed)
        lease.handle.window.removeListener('show', lease.onVisibility)
        lease.handle.window.removeListener('hide', lease.onVisibility)
      } catch { /* Window already destroyed. */ }
    }
    if (!lease.handle.window.isDestroyed() && !lease.petContents.isDestroyed()) {
      try {
        lease.petContents.removeListener('render-process-gone', lease.onRendererFailure)
        lease.petContents.removeListener('preload-error', lease.onRendererFailure)
      } catch { /* Pet WebContents already destroyed. */ }
    }
    if (!lease.owner.isDestroyed()) {
      try { lease.owner.removeListener('closed', lease.onOwnerClosed) } catch { /* Owner window already destroyed. */ }
    }
    if (!lease.owner.isDestroyed() && !lease.ownerContents.isDestroyed()) {
      try {
        lease.ownerContents.removeListener('destroyed', lease.onOwnerClosed)
        lease.ownerContents.removeListener('render-process-gone', lease.onOwnerClosed)
      } catch { /* Owner WebContents already destroyed. */ }
    }
    settle(lease, new Error('pet window closed'))
    if (lease.transfer) clearTimeout(lease.transfer.timer)
    clearTransientAssets(lease)
    lease.transfer = undefined
    if (lease.assetAck) {
      clearTimeout(lease.assetAck.timer)
      lease.assetAck.reject(new Error('pet window closed'))
      lease.assetAck = undefined
    }
    lease.candidate = undefined
    lease.active = undefined
    lease.command = undefined
    lease.commands.clear()
    lease.todoRequests.clear()
    lease.todoSeen.clear()
    lease.reminderPending.clear()
    lease.reminderSeen.clear()
    lease.handle.dispose()
    syncVisibilityChange()
    try { notify(lease, { type: 'closed', generation: lease.generation }) }
    catch (error) { console.warn('pet: owner close notification failed', error instanceof Error ? error.name : typeof error) }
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
    const navigation = (details: Electron.Event<Partial<Electron.WebContentsDidStartNavigationEventParams>>,
      url?: string, inPlace?: boolean, mainFrame?: boolean): void => {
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
    const loadFailed = (_event: Electron.Event, _code: number, _description: string, _url: string, isMainFrame: boolean): void => {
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
      if (!owner.isDestroyed() && !ownerContents.isDestroyed()) {
        try {
          ownerContents.removeListener('did-start-navigation', navigation)
          ownerContents.removeListener('did-finish-load', loaded)
          ownerContents.removeListener('did-fail-load', loadFailed)
          ownerContents.removeListener('did-stop-loading', loaded)
          ownerContents.removeListener('destroyed', gone)
          ownerContents.removeListener('render-process-gone', gone)
        } catch { /* Owner WebContents already destroyed. */ }
      }
      if (!owner.isDestroyed()) {
        try {
          owner.removeListener('moved', syncAllPrimarySides)
          owner.removeListener('resized', syncAllPrimarySides)
          owner.removeListener('closed', gone)
        } catch { /* Owner window already destroyed. */ }
      }
      if (observedOwner === owner) observedOwner = undefined
      releaseOwnerWatch = undefined
    }
  }
  const ready = (lease: Lease): void => {
    if (leases.get(lease.petId) !== lease || !lease.loaded || !lease.rendererReady) return
    settle(lease)
    if (!lease.readyAnnounced) { lease.readyAnnounced = true; notify(lease, { type: 'ready', generation: lease.generation }) }
    if (pendingR2Confirm !== null) {
      try {
        sendHud(lease, { type: 'r2-confirm', generation: lease.generation, payload: pendingR2Confirm })
      } catch (_hudErr) { /* Window closing during delivery. */ }
    }
  }
  const rendererIdentity = (lease: Lease) => lease.ownerEpoch === undefined ? {} : { identity: { petId: lease.petId,
    ownerEpoch: lease.ownerEpoch } }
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
  const generation = (lease: Lease, value: unknown): void => {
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
    generation(lease, requestedGeneration)
    if (value !== undefined) lease.tagged = true
    return lease
  }
  const waitReady = (lease: Lease): Promise<void> => {
    if (lease.loaded && lease.rendererReady) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const waiter: ReadyWaiter = { resolve, reject,
        timer: setTimeout(() => { lease.waiters.delete(waiter); reject(new Error('pet renderer readiness timeout')) },
          options.readyTimeoutMs) }
      lease.waiters.add(waiter)
    })
  }
  const register = (channel: string, operation: (event: IpcMainInvokeEvent, payload: unknown) => unknown): void => {
    ipcMain.handle(channel, operation)
    installed.push(channel)
  }

  try {
    screen.on('display-added', onDisplayChange)
    screen.on('display-removed', onDisplayChange)
    screen.on('display-metrics-changed', onDisplayChange)
    register(PET_IPC.claimOwner, (event, payload) => {
      requirePrimary(event)
      const input = object(payload, ['expectedOwner'])
      const expected = input.expectedOwner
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
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(requestId)) throw new TypeError('invalid pet reminder request id')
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
            try { notification.close() }
            catch (error) { console.warn('pet: native reminder close failed', error instanceof Error ? error.name : typeof error) }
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
        try { notification.show() }
        catch (error) {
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
      const visible = input.visible ?? true
      if (typeof visible !== 'boolean') throw new TypeError('pet visibility must be boolean')
      const current = leases.get(petId)
      const latestGeneration = latestGenerations.get(petId) ?? 0
      if (nextGeneration < latestGeneration || (!current && nextGeneration === latestGeneration)) throw new Error('pet stale generation')
      const rectangle = input.bounds === undefined ? undefined : bounds(input.bounds)
      const displayHint = input.displayHint === undefined ? undefined : bounds(input.displayHint)
      let sizePercent: number | undefined
      if (input.sizePercent !== undefined) {
        if (typeof input.sizePercent !== 'number' || !Number.isFinite(input.sizePercent)
          || input.sizePercent < 1 || input.sizePercent > 100) throw new TypeError('invalid pet size percent')
        sizePercent = input.sizePercent
      }
      let home: import('@deepseek-ai/dsh-avenlo-pet/desktop').PetDesktopHome | undefined
      if (input.home !== undefined) {
        const raw = object(input.home, ['anchor', 'offsetX', 'offsetY'])
        const anchor = raw.anchor
        if (anchor !== 'top-left' && anchor !== 'top-right' && anchor !== 'bottom-left'
          && anchor !== 'bottom-right') throw new TypeError('invalid pet home anchor')
        if (typeof raw.offsetX !== 'number' || typeof raw.offsetY !== 'number'
          || !Number.isSafeInteger(raw.offsetX) || !Number.isSafeInteger(raw.offsetY)
          || raw.offsetX < 0 || raw.offsetY < 0) throw new TypeError('invalid pet home offsets')
        home = { anchor, offsetX: raw.offsetX, offsetY: raw.offsetY }
      }
      if (current) {
        if (input.petId !== undefined) current.tagged = true
        const sameGeneration = nextGeneration === current.generation
        if (rectangle || sizePercent !== undefined || home !== undefined) {
          const requested = rectangle ?? current.normalBounds
          if (home !== undefined) current.home = home
          else if (rectangle && (rectangle.x !== current.normalBounds.x || rectangle.y !== current.normalBounds.y)) delete current.home
          current.handle.configureBounds(requested, sizePercent, current.home)
          current.normalBounds = { ...requested, x: current.handle.getLayout().bounds.x, y: current.handle.getLayout().bounds.y }
        } else if (!sameGeneration) {
          current.handle.setBounds(current.normalBounds)
        }
        if (!sameGeneration) {
          settle(current, new Error('pet generation replaced'))
          if (current.transfer) clearTimeout(current.transfer.timer)
          clearTransientAssets(current)
          current.transfer = undefined
          if (current.assetAck) {
            clearTimeout(current.assetAck.timer)
            current.assetAck.reject(new Error('pet generation replaced'))
            current.assetAck = undefined
          }
          current.todoRequests.clear()
          current.todoSeen.clear()
          current.reminderPending.clear()
          current.reminderSeen.clear()
          current.generation = nextGeneration
          current.active = undefined
          current.candidate = undefined
          current.candidatePrepared = false
          current.activationRequested = false
          current.command = undefined
          current.commands.clear()
          current.lastPrimarySide = undefined
          current.readyAnnounced = false
          current.handle.setInputState({ interactive: false, dragging: false, menuOpen: false })
          send(current, { type: 'init', generation: nextGeneration, layout: current.handle.getLayout(), ...rendererIdentity(current) })
          pushDisplays()
          ready(current)
        } else if (rectangle || sizePercent !== undefined || home !== undefined) {
          send(current, { type: 'layout', generation: nextGeneration, layout: current.handle.getLayout() })
        }
        if (visible) current.handle.show()
        else current.handle.hide()
        syncVisibilityChange()
        // A new projection may resume on the same live channel after discarding a candidate.
        if (sameGeneration && current.loaded && current.rendererReady) notify(current, { type: 'ready', generation: current.generation })
      } else {
        const area = screen.getPrimaryDisplay().workArea
        const requested = rectangle ?? { x: area.x + area.width - 320, y: area.y + area.height - 320, width: 320, height: 320 }
        const handle = createPetWindow({ documentUrl: 'dsh-app://pet/index.html', preloadPath: options.preloadPath,
          bounds: requested, ...(sizePercent === undefined ? {} : { sizePercent }), ...(home === undefined ? {} : { home }),
          ...(displayHint === undefined ? {} : { displayHint }),
          onCursorGaze: (gaze) => {
            const activeLease = leases.get(petId)
            if (
              activeLease === undefined
              || activeLease.active === undefined
              || !activeLease.loaded
              || !activeLease.rendererReady
              || activeLease.handle.window.isDestroyed()
            ) {
              return
            }
            try {
              send(
                activeLease,
                validateCursorGazeMessage({
                  type: 'cursor-gaze',
                  generation: activeLease.generation,
                  nx: gaze.nx,
                  ny: gaze.ny,
                }),
              )
            } catch (_gazeErr) {
              // 窗口关闭或卸载期忽略瞬时视线遥测发送失败。
            }
          } })
        if (!visible) handle.hide()
        const petContents = handle.window.webContents
        const ownerContents = owner.webContents
        const lease: Lease = {
          petId, ownerToken, ownerEpoch, tagged: input.petId !== undefined, handle, petContents, owner,
          ownerContents, generation: nextGeneration,
          loaded: false, rendererReady: false,
          readyAnnounced: false, waiters: new Set(),
          candidateAssets: new Map(), candidateAssetsGeneration: 0,
          candidateDelivered: false, candidatePrepared: false, activationRequested: false,
          commands: new Map(), todoRequests: new Map(), todoSeen: new Set(), reminderPending: new Map(), reminderSeen: new Set(),
          normalBounds: { ...requested, x: handle.getLayout().bounds.x, y: handle.getLayout().bounds.y },
          ...(home === undefined ? {} : { home }),
          onClosed: () => { close(lease) }, onVisibility: () => { syncVisibilityChange() },
          onRendererFailure: () => { close(lease) },
          onOwnerClosed: () => { close(lease) },
        }
        leases.set(petId, lease)
        renderers.set(petContents, lease)
        if (leases.size > 1) for (const active of leases.values()) active.tagged = true
        handle.window.once('closed', lease.onClosed)
        handle.window.on('show', lease.onVisibility)
        handle.window.on('hide', lease.onVisibility)
        petContents.on('render-process-gone', lease.onRendererFailure)
        petContents.on('preload-error', lease.onRendererFailure)
        owner.once('closed', lease.onOwnerClosed)
        ownerContents.once('destroyed', lease.onOwnerClosed)
        ownerContents.once('render-process-gone', lease.onOwnerClosed)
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
        if (positioned !== undefined) notify(positioned, {
          type: 'placement', generation: positioned.generation, bounds: positioned.handle.getLayout().bounds,
        })
      }
      return { generation: nextGeneration }
    })
    register(PET_IPC.hide, (event, payload) => {
      requirePrimary(event)
      if (payload !== null && typeof payload === 'object') {
        const input = object(payload, ['ownerToken', 'petId', 'generation'])
        requireOwnerToken(input.ownerToken)
        const petId = ownerPetId(input.petId)
        const requestedGeneration = positive(input.generation, 'generation')
        const lease = leases.get(petId)
        if (lease !== undefined) { generation(lease, requestedGeneration); close(lease) }
        return
      }
      requireOwnerToken(undefined)
      const petId = ownerPetId(payload)
      const lease = leases.get(petId)
      if (lease !== undefined) { if (payload !== undefined) lease.tagged = true; close(lease) }
    })
    register(PET_IPC.notice, (event, payload) => {
      requirePrimary(event)
      const input = object(payload, [
        'ownerToken', 'petId', 'generation', 'text', 'noticeId', 'actions', 'priority', 'reaction', 'actionHint',
        'imageName', 'capsule',
        'call', 'chat', 'requestId', 'attemptId', 'sessionId', 'muted', 'whisper', 'todo', 'reminder',
      ])
      const lease = ownerLease(input.petId, input.generation, input.ownerToken)
      const noticeId = input.noticeId === undefined ? undefined : text(input.noticeId, 'noticeId', 128)
      const priority = input.priority === undefined
        ? undefined
        : input.priority === 'normal' || input.priority === 'interactive'
          ? input.priority
          : (() => { throw new TypeError('invalid pet notice priority') })()
      const reaction = input.reaction === undefined
        ? undefined
        : input.reaction === 'aha' || input.reaction === 'confused' || input.reaction === 'explored'
          ? input.reaction
          : (() => { throw new TypeError('invalid pet notice reaction') })()
      const actionHint = input.actionHint === undefined
        ? undefined
        : typeof input.actionHint === 'string' && (ALLOWED_NOTICE_ACTION_HINTS as readonly string[]).includes(input.actionHint)
          ? input.actionHint as import('@deepseek-ai/dsh-avenlo-pet/types').PetNoticeActionHint
          : (() => { throw new TypeError('invalid pet notice actionHint') })()
      const actions = validateBubbleActions(input.actions)
      const imageName = input.imageName === undefined ? undefined : validateNoticeImageName(input.imageName)
      const capsule = validateBubbleCapsule(input.capsule)
      const call = input.call === undefined ? undefined
        : ['connecting', 'connected', 'speaking', 'ended',
          'failed', 'unconfirmed'].includes(typeof input.call === 'string' ? input.call : '') ? input.call as 'connecting' | 'connected' | 'speaking' | 'ended' | 'failed'
          : (() => { throw new TypeError('invalid pet call state') })()
      const chat = input.chat === undefined ? undefined
        : ['sending', 'sent',
          'failed', 'unconfirmed'].includes(typeof input.chat === 'string' ? input.chat : '') ? input.chat as 'sending' | 'sent' | 'failed' | 'unconfirmed'
          : (() => { throw new TypeError('invalid pet chat state') })()
      const sessionId = input.sessionId === undefined ? undefined : text(input.sessionId, 'sessionId', 128)
      if ((chat === undefined) !== (input.requestId === undefined) || (chat === undefined) !== (input.attemptId === undefined)) throw new TypeError('invalid pet chat request identity')
      const requestId = input.requestId === undefined ? undefined : text(input.requestId, 'requestId', 256)
      const attemptId = input.attemptId === undefined ? undefined : text(input.attemptId, 'attemptId', 256)
      if (input.muted !== undefined && typeof input.muted !== 'boolean') throw new TypeError('invalid pet mute boolean')
      let whisper: PetWhisperNotice | undefined
      if (input.whisper !== undefined) {
        if (lease.ownerEpoch === undefined || call !== undefined || chat !== undefined || sessionId !== undefined
          || input.muted !== undefined || actions !== undefined || noticeId !== undefined
          || priority !== undefined || reaction !== undefined) {
          throw new TypeError('invalid pet whisper notice')
        }
        const raw = object(input.whisper, ['state', 'requestId', 'expiresAt', 'automatic'])
        const requestId = text(raw.requestId, 'whisper requestId', 256)
        if (raw.state === 'result') {
          const expiresAt = raw.expiresAt
          if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)
            || expiresAt <= 0) throw new TypeError('invalid pet whisper expiry')
          if (raw.automatic !== undefined && raw.automatic !== true) throw new TypeError('invalid pet whisper origin')
          whisper = { state: 'result', requestId, expiresAt, ...(raw.automatic === true ? { automatic: true } : {}) }
        } else if (raw.state === 'failed' && raw.expiresAt === undefined && raw.automatic === undefined
          && imageName === undefined && capsule === undefined) whisper = { state: 'failed', requestId }
        else throw new TypeError('invalid pet whisper state')
      }
      let todo: import('@deepseek-ai/dsh-avenlo-pet/desktop').PetTodoResult | undefined
      if (input.todo !== undefined) {
        if (actions !== undefined || noticeId !== undefined || priority !== undefined || reaction !== undefined
          || imageName !== undefined || capsule !== undefined) {
          throw new TypeError('invalid pet todo notice')
        }
        const raw = object(input.todo, ['requestId', 'ok', 'items', 'error'])
        const requestId = text(raw.requestId, 'todo requestId', 256)
        const action = lease.todoRequests.get(requestId)
        if (action === undefined) throw new Error('pet todo request identity mismatch')
        if (raw.ok === false) todo = { requestId, ok: false, error: text(raw.error, 'todo error', 256) }
        else if (raw.ok === true && raw.error === undefined) {
          if ((action === 'list') !== (raw.items !== undefined)) throw new TypeError('invalid pet todo result for action')
          const items = validateTodoNoticeItems(raw.items)
          todo = { requestId, ok: true, ...(items === undefined ? {} : { items }) }
        } else throw new TypeError('invalid pet todo result')
        lease.todoRequests.delete(requestId)
      }
      const canClearBubble = input.text === ''
        && actions === undefined
        && noticeId === undefined
        && priority === undefined
        && reaction === undefined
        && actionHint === undefined
        && imageName === undefined
        && capsule === undefined
        && call === undefined
        && chat === undefined
        && whisper === undefined
        && todo === undefined
        && input.reminder === undefined
        && sessionId === undefined
        && input.muted === undefined
      const resolvedNoticeText = canClearBubble ? '' : noticeText(input.text, 256)
      let reminder: { action: 'show'; requestId: string; expiresAt: number } | { action: 'cancel'; requestId: string } | undefined
      if (input.reminder !== undefined) {
        if (lease.ownerEpoch === undefined || call !== undefined || chat !== undefined || sessionId !== undefined
          || input.muted !== undefined || whisper !== undefined || todo !== undefined
          || actions !== undefined || noticeId !== undefined || priority !== undefined || reaction !== undefined
          || imageName !== undefined || capsule !== undefined) {
          throw new TypeError('invalid reminder notice')
        }
        const raw = object(input.reminder, ['action', 'requestId', 'expiresAt'])
        const id = text(raw.requestId, 'reminder requestId', 256)
        if (raw.action === 'show') {
          if (lease.reminderSeen.has(id) || lease.reminderPending.has(id) || lease.reminderPending.size >= 32) throw new Error('duplicate reminder request')
          const expiresAt = raw.expiresAt
          if (!Number.isSafeInteger(expiresAt) || (expiresAt as number) <= Date.now() || (expiresAt as number) > Date.now() + 60_000) throw new TypeError('invalid reminder expiry')
          recordBoundedSeen(lease.reminderSeen, id); lease.reminderPending.set(id, expiresAt as number)
          reminder = { action: 'show', requestId: id, expiresAt: expiresAt as number }
        } else if (raw.action === 'cancel' && raw.expiresAt === undefined) {
          lease.reminderPending.delete(id)
          reminder = { action: 'cancel', requestId: id }
        } else throw new TypeError('invalid reminder action')
      }
      try { send(lease, { type: 'notice', generation: lease.generation, text: resolvedNoticeText,
        ...(noticeId === undefined ? {} : { noticeId }),
        ...(actions === undefined || actions.length === 0 ? {} : { actions }),
        ...(priority === undefined ? {} : { priority }),
        ...(reaction === undefined ? {} : { reaction }),
        ...(actionHint === undefined ? {} : { actionHint }),
        ...(imageName === undefined ? {} : { imageName }),
        ...(capsule === undefined ? {} : { capsule }),
        ...(call === undefined ? {} : { call }), ...(chat === undefined ? {} : { chat }),
        ...(requestId === undefined ? {} : { requestId }),
        ...(attemptId === undefined ? {} : { attemptId }),
        ...(sessionId === undefined ? {} : { sessionId }), ...(input.muted === undefined ? {} : { muted: input.muted }),
        ...(whisper === undefined ? {} : { whisper, ...rendererIdentity(lease) }),
        ...(todo === undefined ? {} : { todo, ...rendererIdentity(lease) }),
        ...(reminder === undefined ? {} : { reminder, ...rendererIdentity(lease) }) }) } catch (error) {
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
      if (typeof primary.isMinimized === 'function' && primary.isMinimized() && typeof primary.restore === 'function') {
        primary.restore()
      }
      if (typeof primary.show === 'function') primary.show()
      if (typeof primary.focus === 'function') primary.focus()
    })
    const transferIdentity = (payload: unknown) => {
      const input = object(payload, ['ownerToken', 'petId', 'generation', 'requestId', 'appearanceRevision', 'asset'])
      const lease = ownerLease(input.petId, input.generation, input.ownerToken)
      const transfer = lease.transfer
      if (!transfer || transfer.header.requestId !== input.requestId || transfer.header.appearanceRevision !== input.appearanceRevision)
        throw new Error('pet transfer identity mismatch')
      return { lease, input, transfer }
    }
    register(PET_IPC.presentBegin, (event, payload) => {
      requirePrimary(event)
      const input = object(
        payload,
        ['ownerToken', 'petId', 'generation', 'requestId', 'appearanceId', 'appearanceVersion', 'appearanceRevision', 'catalog'],
      )
      const lease = ownerLease(input.petId, input.generation, input.ownerToken)
      if (lease.candidate || lease.transfer) throw new Error('pet appearance preparation busy')
      text(input.requestId, 'requestId', 256); positive(input.appearanceRevision, 'appearanceRevision')
      canonical(input.appearanceId, 'appearanceId'); text(input.appearanceVersion, 'appearanceVersion')
      const catalog = object(input.catalog, ['actions', 'scheduler'])
      if (!Array.isArray(catalog.actions) || catalog.actions.length === 0 || catalog.actions.length > 1024)
        throw new TypeError('invalid pet transfer action count')
      lease.candidateAssets.clear()
      lease.candidateAssetsGeneration = 0
      const cached = new Map<string, CachedPetAsset>()
      const timer = setTimeout(() => {
        cached.clear()
        if (lease.transfer?.cached === cached) lease.transfer = undefined
      }, 300000)
      lease.transfer = { header: input, assets: [], cached, bytes: 0, timer }
    })
    register(PET_IPC.presentAsset, (event, payload) => {
      requirePrimary(event)
      const { transfer, input } = transferIdentity(payload)
      const value = object(input.asset, ['name', 'role', 'mime', 'bytes', 'dataBase64', 'digest'])
      const name = canonical(value.name, 'action name')
      if (transfer.assets.some(asset => asset.name === name)) throw new TypeError('duplicate pet action name')
      if (value.role !== 'idle' && value.role !== 'action' && value.role !== 'speaking') throw new TypeError('invalid pet asset role')
      if (value.mime !== 'video/webm' && value.mime !== 'video/quicktime') throw new TypeError('invalid pet asset MIME')
      const bytes = parsePetAssetBytes(value, options.maxAssetBytes, transfer.bytes, options.maxTotalAssetBytes)
      if (typeof value.digest !== 'string' || !/^[a-f0-9]{64}$/u.test(value.digest)) {
        throw new TypeError('pet asset digest mismatch')
      }
      const catalog = transfer.header.catalog as { actions: unknown[] }
      if (transfer.assets.length >= catalog.actions.length) throw new TypeError('too many pet assets')
      const existingCached = transfer.cached.get(value.digest)
      if (existingCached !== undefined) {
        if (existingCached.mime !== value.mime) {
          throw new TypeError('pet asset MIME conflict for identical digest')
        }
        if (!bytes.equals(existingCached.bytes)) {
          throw new TypeError('pet asset digest mismatch')
        }
      } else {
        if (createHash('sha256').update(bytes).digest('hex') !== value.digest) {
          throw new TypeError('pet asset digest mismatch')
        }
        transfer.cached.set(value.digest, { bytes, mime: value.mime })
      }
      transfer.assets.push({ name, role: value.role, mime: value.mime, dataBase64: '', digest: value.digest })
      transfer.bytes += bytes.length
    })
    register(PET_IPC.presentAbort, (event, payload) => {
      requirePrimary(event)
      const { lease, transfer } = transferIdentity(payload)
      clearTimeout(transfer.timer)
      transfer.cached.clear()
      lease.transfer = undefined
    })
    register(PET_IPC.presentFinish, async (event, payload) => {
      requirePrimary(event)
      const { lease, transfer } = transferIdentity(payload)
      const candidate = validatedTransferAppearance(transfer.header, transfer.assets)
      clearTimeout(transfer.timer)
      const stagedAssets = new Map(transfer.cached)
      transfer.cached.clear()
      lease.transfer = undefined
      if (lease.candidate) {
        stagedAssets.clear()
        throw new Error('pet appearance preparation busy')
      }
      lease.candidate = candidate
      lease.candidateAssets = stagedAssets
      lease.candidateAssetsGeneration = candidate.generation
      lease.candidateDelivered = false
      lease.candidatePrepared = false
      lease.activationRequested = false
      try {
        await waitReady(lease)
        if (leases.get(lease.petId) !== lease || lease.candidate !== candidate) throw new Error('pet appearance preparation replaced')
        const { assets, ...appearance } = candidate
        send(lease, { type: 'appearance-begin', appearance })
        const assetUrlPrefix = `dsh-app://pet/assets/${encodeURIComponent(lease.petId)}/${String(candidate.generation)}/`
        for (const asset of assets) {
          const assetUrl = `${assetUrlPrefix}${asset.digest}`
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
              lease.assetAck = undefined
              reject(new Error('pet asset acknowledgement timeout'))
            }, options.readyTimeoutMs)
            lease.assetAck = { name: asset.name, resolve, reject, timer }
            try {
              send(lease, {
                type: 'appearance-asset',
                generation: candidate.generation,
                requestId: candidate.requestId,
                appearanceRevision: candidate.appearanceRevision,
                asset: { ...asset, dataBase64: '', assetUrl },
              })
            } catch (error) {
              clearTimeout(timer)
              lease.assetAck = undefined
              reject(error instanceof Error ? error : new Error('Desktop pet asset delivery failed', { cause: error }))
            }
          })
          if (leases.get(lease.petId) !== lease || lease.candidate !== candidate) throw new Error('pet appearance preparation replaced')
        }
        lease.candidateDelivered = true
        send(lease, {
          type: 'appearance-finish',
          generation: candidate.generation,
          requestId: candidate.requestId,
          appearanceRevision: candidate.appearanceRevision,
        })
      } catch (error) {
        if (lease.candidate === candidate) {
          lease.candidate = undefined
          lease.candidateAssets.clear()
          lease.candidateAssetsGeneration = 0
          try {
            send(lease, {
              type: 'appearance-abort',
              generation: candidate.generation,
              requestId: candidate.requestId,
              appearanceRevision: candidate.appearanceRevision,
            })
          } catch (_sendErr) { /* Window closed while transferring. */ }
        }
        throw error
      }
    })
    register(PET_IPC.preview, async (event, payload) => {
      requirePrimary(event)
      const input = object(payload, ['ownerToken', 'petId', 'generation', 'requestId', 'appearanceId', 'appearanceVersion',
        'appearanceRevision', 'assets', 'catalog'])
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
      const input = object(payload, ['ownerToken', 'petId', 'generation', 'requestId', 'appearanceId', 'appearanceVersion',
        'appearanceRevision', 'assets', 'catalog'])
      const lease = ownerLease(input.petId, input.generation, input.ownerToken)
      const candidate = appearancePayload(input, options)
      if (lease.candidate || lease.transfer) throw new Error('pet appearance preparation busy')
      lease.candidate = candidate
      lease.candidateDelivered = false
      lease.candidatePrepared = false
      lease.activationRequested = false
      try {
        await waitReady(lease)
        if (leases.get(lease.petId) !== lease || lease.candidate !== candidate) throw new Error('pet appearance preparation replaced')
        lease.candidateDelivered = true
        send(lease, { type: 'appearance', appearance: candidate })
      } catch (error) { if (lease.candidate === candidate) lease.candidate = undefined; throw error }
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
      send(lease, { type: 'activate', generation: lease.generation, requestId: candidate.requestId,
        appearanceRevision: candidate.appearanceRevision })
    })
    register(PET_IPC.discard, (event, payload) => {
      requirePrimary(event)
      const input = object(payload, ['ownerToken', 'petId', 'generation', 'requestId', 'appearanceRevision'])
      const lease = ownerLease(input.petId, input.generation, input.ownerToken)
      const candidate = lease.candidate
      if (!candidate || input.requestId !== candidate.requestId || input.appearanceRevision !== candidate.appearanceRevision
        || lease.activationRequested) throw new Error('pet discard identity mismatch')
      lease.candidate = undefined
      lease.candidatePrepared = false
      lease.candidateAssets.clear()
      lease.candidateAssetsGeneration = 0
      if (lease.assetAck) {
        clearTimeout(lease.assetAck.timer)
        lease.assetAck.reject(new Error('pet appearance discarded'))
        lease.assetAck = undefined
      }
      send(lease, {
        type: 'appearance-abort',
        generation: lease.generation,
        requestId: candidate.requestId,
        appearanceRevision: candidate.appearanceRevision,
      })
      send(lease, {
        type: 'discard',
        generation: lease.generation,
        requestId: candidate.requestId,
        appearanceRevision: candidate.appearanceRevision,
      })
    })
    register(PET_IPC.command, (event, payload) => {
      requirePrimary(event)
      const input = object(payload, ['ownerToken', 'petId', 'kind', 'generation', 'petName', 'identity', 'appearanceId',
        'appearanceVersion', 'name', 'commandId', 'state', 'task', 'sessions', 'speaking', 'level', 'caption', 'sleeping',
        'hidden', 'mood', 'vitals', 'resting', 'activity', 'moodLabel', 'anger', 'primarySide', 'vibePreset',
        'fullscreenSuppressed', 'silent', 'intensity',
        'x', 'y', 'clip', 'returnAfterMs', 'taskId', 'priority', 'enabled', 'side',
        'frequency', 'physics', 'switches', 'fixed', 'home'])
      const lease = ownerLease(input.petId, input.generation, input.ownerToken)
      if (input.kind === 'walk-to') {
        send(lease, { type: 'command', command: validateWalkToCommand(input, lease.generation) })
        return
      }
      if (input.kind === 'edge-peek') {
        const command = validateEdgePeekCommand(input, lease.generation)
        send(lease, { type: 'command', command })
        return
      }
      if (input.kind === 'window-supervisor') {
        const command = validateWindowSupervisorCommand(input, lease.generation)
        lease.handle.setWindowSupervisor?.(command.enabled)
        send(lease, { type: 'command', command })
        return
      }
      if (input.kind === 'chat-affect') {
        send(lease, { type: 'command', command: validateChatAffectCommand(input, lease.generation) })
        return
      }
      if (input.kind === 'companion-state') {
        const validated = validateCompanionStateCommand(input, lease.generation)
        if (validated.primarySide !== undefined) lease.lastPrimarySide = validated.primarySide
        if (validated.command.fullscreenSuppressed !== undefined) {
          lease.handle.setFullscreenSuppressed(validated.command.fullscreenSuppressed)
        }
        send(lease, { type: 'command', command: validated.command })
        return
      }
      if (input.kind === 'soft-sleep') {
        if (typeof input.sleeping !== 'boolean') throw new TypeError('invalid pet soft-sleep state')
        send(lease, { type: 'command', command: { kind: 'soft-sleep', generation: lease.generation, sleeping: input.sleeping } })
        return
      }
      if (input.kind === 'panic-hide') {
        if (typeof input.hidden !== 'boolean') throw new TypeError('invalid pet panic-hide state')
        send(lease, { type: 'command', command: { kind: 'panic-hide', generation: lease.generation, hidden: input.hidden } })
        return
      }
      if (input.kind === 'speaking') {
        send(lease, { type: 'command', command: validateSpeakingCommand(input, lease.generation) })
        return
      }
      if (input.kind === 'behavior') {
        const command = validateBehaviorCommand(input, lease.generation)
        lease.handle.setLockScreen(command.switches.lockScreen)
        send(lease, { type: 'command', command })
        return
      }
      if (input.kind === 'work') {
        const state = input.state
        if (state !== 'idle' && state !== 'thinking' && state !== 'working' && state !== 'result'
          && state !== 'waiting' && state !== 'success' && state !== 'error') throw new TypeError('invalid pet work state')
        const task = input.task === undefined ? undefined : text(input.task, 'task', 40)
        type ValidWorkSessionItem = NonNullable<Extract<PetDesktopCommand, { kind: 'work' }>['sessions']>[number]
        const sessions: ValidWorkSessionItem[] | undefined = Array.isArray(input.sessions)
          ? input.sessions
            .slice(0, 8)
            .flatMap((rawItem: unknown): ValidWorkSessionItem[] => {
              const row = rawItem !== null && typeof rawItem === 'object' ? rawItem as Record<string, unknown> : undefined
              if (row === undefined) return []
              const sid = typeof row.sessionId === 'string' && !hasControlCharacter(row.sessionId)
                ? row.sessionId.trim().slice(0, 128)
                : ''
              const itemState = row.state
              const validItemState = itemState === 'thinking' || itemState === 'working' || itemState === 'result'
                || itemState === 'waiting' || itemState === 'success' || itemState === 'error'
                ? itemState
                : undefined
              if (!sid || validItemState === undefined) return []
              const title = sanitizeWorkText(row.title, 48)
              const normalizedTask = sanitizeWorkText(row.task, 40)
              const itemTask = normalizedTask.length > 0 ? normalizedTask : null
              const updatedAt = typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : Date.now()
              return [{ sessionId: sid, title, state: validItemState, task: itemTask, updatedAt }]
            })
          : undefined
        send(lease, {
          type: 'command',
          command: {
            kind: 'work',
            generation: lease.generation,
            state,
            ...(task === undefined ? {} : { task }),
            ...(sessions === undefined || sessions.length === 0 ? {} : { sessions }),
          },
        })
        return
      }
      if (input.kind === 'stop') {
        const commandId = text(input.commandId, 'commandId', 256)
        // 动作可能已自然结束；迟到的停止不得取消后继动作，也不升级为连接故障。
        if (!lease.command || lease.command.identity.commandId !== commandId) return
        send(lease, { type: 'command', command: { kind: 'stop', generation: lease.generation, commandId } })
        return
      }
      if (input.kind !== 'play') throw new TypeError('invalid pet command kind')
      const commandIdentity = identity(input.identity)
      if (commandIdentity.petId !== lease.petId) throw new Error('pet command identity does not match pet window')
      const active = lease.active
      if (!active || commandIdentity.rendererGeneration !== lease.generation
        || commandIdentity.appearanceRevision !== active.appearanceRevision || input.appearanceId !== active.appearanceId
        || input.appearanceVersion !== active.appearanceVersion) throw new Error('pet command requires matching prepared appearance')
      const name = canonical(input.name, 'action name')
      if (!active.assets.some(asset => asset.name === name)) throw new Error('pet unknown action')
      if (lease.command) {
        const running = lease.command
        if (identityKeys.every(key => commandIdentity[key] === running.identity[key]) && name === running.name) return
      }
      const command: Extract<PetDesktopCommand, { kind: 'play' }> = {
        kind: 'play', generation: lease.generation, identity: commandIdentity,
        appearanceId: active.appearanceId, appearanceVersion: active.appearanceVersion, name,
      }
      lease.command = command
      lease.commands.set(commandIdentity.commandId, commandIdentity)
      while (lease.commands.size > 32) {
        const oldest = lease.commands.keys().next().value
        if (oldest === undefined) break
        lease.commands.delete(oldest)
      }
      send(lease, { type: 'command', command })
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
      generation(lease, input.generation)
      const state = object(input.state, ['interactive', 'dragging', 'menuOpen', 'panelOpen', 'body', 'rects', 'overlayRects'])
      const { interactive, dragging, menuOpen, panelOpen } = state
      if (typeof interactive !== 'boolean' || typeof dragging !== 'boolean'
        || typeof menuOpen !== 'boolean' || (panelOpen !== undefined && typeof panelOpen !== 'boolean')) {
        throw new TypeError('pet input requires boolean interaction flags')
      }
      const body = state.body === undefined ? undefined : inputRectangle(state.body)
      const rects = inputRectangles(state.rects)
      const overlayRects = inputRectangles(state.overlayRects)
      lease.handle.setInputState({ interactive, dragging, menuOpen,
        ...(panelOpen === undefined ? {} : { panelOpen }),
        ...(body === undefined ? {} : { body }), ...(rects === undefined ? {} : { rects }),
        ...(overlayRects === undefined ? {} : { overlayRects }) })
    })
    register(PET_IPC.rendererMove, (event, payload) => {
      const lease = requireRenderer(event)
      const input = object(payload, ['generation', 'bounds', 'transient'])
      generation(lease, input.generation)
      if (input.transient !== undefined && typeof input.transient !== 'boolean') throw new TypeError('pet transient move must be boolean')
      const next = bounds(input.bounds)
      if (input.transient === true) {
        lease.handle.setBounds(next)
        return
      }
      // 真实移动之后以新位置为准。临时浮层移动不会解除角落锚点。
      delete lease.home
      // 普通运动只采纳位移；宽高恒定取用户配置尺寸，菜单展开尺寸不会经拖拽/飞行落盘。
      lease.handle.setBounds({ x: next.x, y: next.y, width: lease.normalBounds.width, height: lease.normalBounds.height })
      const layout = lease.handle.getLayout()
      lease.normalBounds = { ...lease.normalBounds, x: layout.bounds.x, y: layout.bounds.y }
      send(lease, { type: 'layout', generation: lease.generation, layout })
      notify(lease, { type: 'placement', generation: lease.generation, bounds: layout.bounds })
      syncLeasePrimarySide(lease)
    })
    register(PET_IPC.rendererReport, (event, payload) => {
      const lease = requireRenderer(event)
      const input = object(payload, ['type', 'generation', 'requestId', 'attemptId', 'appearanceRevision', 'ok', 'reason', 'report',
        'name', 'text', 'action', 'sleeping', 'interactionId', 'interactionStartedAt', 'visible', 'imageName', 'request', 'displayed',
        'gestureId', 'kind', 'actionId', 'noticeId', 'sessionId', 'draft', 'active', 'paths', 'inlineImages', 'inlineText', 'mode', 'treat'])
      generation(lease, input.generation)
      if (input.type === 'gesture') {
        const allowedGestures: readonly PetGestureKind[] = ['petting', 'poke', 'tickle', 'soothe', 'tail-slap', 'sulking']
        if (typeof input.kind !== 'string' || !allowedGestures.includes(input.kind as PetGestureKind)) {
          throw new TypeError('invalid pet gesture kind')
        }
        const gestureId = positive(input.gestureId, 'gestureId')
        notify(lease, { type: 'gesture', generation: lease.generation, kind: input.kind as PetGestureKind, gestureId })
        return
      }
      if (input.type === 'ptt-voice') {
        if (typeof input.active !== 'boolean') throw new TypeError('invalid pet ptt-voice active flag')
        notify(lease, { type: 'ptt-voice', generation: lease.generation, active: input.active })
        return
      }
      if (input.type === 'feeding') {
        const allowedTreats: readonly PetFeedingTreat[] = ['meal', 'drink', 'token']
        if (typeof input.treat !== 'string' || !allowedTreats.includes(input.treat as PetFeedingTreat)) {
          throw new TypeError('invalid pet feeding treat')
        }
        notify(lease, { type: 'feeding', generation: lease.generation, treat: input.treat as PetFeedingTreat })
        return
      }
      if (input.type === 'drop-files') {
        notify(lease, validateDropFilesEvent(input, lease.generation))
        return
      }
      if (input.type === 'bubble-action') {
        const actionId = text(input.actionId, 'actionId', 64)
        const noticeId = input.noticeId === undefined ? undefined : text(input.noticeId, 'noticeId', 128)
        const sessionId = input.sessionId === undefined ? undefined : text(input.sessionId, 'sessionId', 128)
        const draft = input.draft === undefined ? undefined : text(input.draft, 'draft', 512)
        if (
          noticeId !== undefined
          && noticeId.startsWith('r2-confirm:')
          && (actionId === 'r2-approve-once' || actionId === 'r2-approve-session' || actionId === 'r2-deny')
        ) {
          const token = noticeId.slice('r2-confirm:'.length)
          const decision: PetR2DecisionEvent['decision'] = actionId === 'r2-approve-once'
            ? 'allow-once'
            : actionId === 'r2-approve-session'
              ? 'allow-session'
              : 'deny'
          const matchedEventId = pendingR2Confirm?.token === token ? pendingR2Confirm.eventId : undefined
          const resolvedSession = sessionId ?? (pendingR2Confirm?.token === token ? pendingR2Confirm.sessionId : '')
          if (pendingR2Confirm?.token === token) pendingR2Confirm = null
          options.onR2Decision?.({
            token,
            ...(matchedEventId === undefined ? {} : { eventId: matchedEventId }),
            sessionId: resolvedSession,
            decision,
          })
          return
        }
        notify(lease, {
          type: 'bubble-action',
          generation: lease.generation,
          actionId,
          ...(noticeId === undefined ? {} : { noticeId }),
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(draft === undefined ? {} : { draft }),
        })
        return
      }
      if (input.type === 'asset-ack') {
        const candidate = lease.candidate, ack = lease.assetAck
        if (!candidate || !ack || input.requestId !== candidate.requestId || input.appearanceRevision !== candidate.appearanceRevision
          || input.name !== ack.name) throw new Error('pet asset acknowledgement identity mismatch')
        clearTimeout(ack.timer); lease.assetAck = undefined; ack.resolve(); return
      }
      if (input.type === 'prepared') {
        const candidate = lease.candidate
        if (!candidate || !lease.candidateDelivered || lease.candidatePrepared || input.requestId !== candidate.requestId
          || input.appearanceRevision !== candidate.appearanceRevision
          || typeof input.ok !== 'boolean') throw new Error('pet prepared identity mismatch')
        const reason = input.reason === undefined ? undefined : text(input.reason, 'reason', 1024)
        lease.candidateAssets.clear()
        lease.candidateAssetsGeneration = 0
        lease.candidatePrepared = input.ok
        if (!input.ok) lease.candidate = undefined
        notify(lease, { type: 'prepared', generation: lease.generation, requestId: candidate.requestId,
          appearanceRevision: candidate.appearanceRevision, ok: input.ok, ...(reason ? { reason } : {}) })
        return
      }
      if (input.type === 'activated') {
        const candidate = lease.candidate
        if (!candidate || !lease.candidatePrepared || !lease.activationRequested || input.requestId !== candidate.requestId
          || input.appearanceRevision !== candidate.appearanceRevision) throw new Error('pet activated identity mismatch')
        lease.active = candidate
        lease.candidate = undefined
        lease.candidatePrepared = false
        lease.activationRequested = false
        lease.lastPrimarySide = undefined
        notify(lease, { type: 'activated', generation: lease.generation, requestId: candidate.requestId,
          appearanceRevision: candidate.appearanceRevision })
        syncLeasePrimarySide(lease)
        return
      }
      if (input.type === 'receipt') {
        const raw = object(input.report, [...identityKeys, 'status', 'reason'])
        const commandId = text(raw.commandId, 'commandId', 256)
        const known = lease.commands.get(commandId)
        if (!known || !identityKeys.every(key => raw[key] === known[key])) throw new Error('pet receipt identity mismatch')
        const status = raw.status
        if (status !== 'playing' && status !== 'ended' && status !== 'failed'
          && status !== 'cancelled') throw new TypeError('invalid pet receipt status')
        const reason = raw.reason === undefined ? undefined : text(raw.reason, 'reason', 1024)
        const report: PetPlaybackReceipt = { ...known, status, ...(reason ? { reason } : {}) }
        if (status !== 'playing' && lease.command?.identity.commandId === commandId) lease.command = undefined
        if (status !== 'playing') lease.commands.delete(commandId)
        notify(lease, { type: 'receipt', generation: lease.generation, report })
        return
      }
      if (input.type === 'action-request') { notify(lease, { type: input.type, generation: lease.generation,
        name: canonical(input.name, 'action name') }); return }
      if (input.type === 'stop-request' || input.type === 'hide-request' || input.type === 'panic-toggle') {
        notify(lease, { type: input.type, generation: lease.generation }); return
      }
      if (input.type === 'reminder-receipt') {
        if (lease.ownerEpoch === undefined || typeof input.displayed !== 'boolean') throw new TypeError('invalid reminder receipt')
        const id = text(input.requestId, 'reminder requestId', 256)
        const expiry = lease.reminderPending.get(id)
        if (expiry === undefined || !lease.reminderPending.delete(id)) throw new Error('reminder receipt identity mismatch')
        notify(lease, { type: 'reminder-receipt', generation: lease.generation, requestId: id,
          displayed: input.displayed && Date.now() < expiry && lease.handle.window.isVisible() })
        return
      }
      if (input.type === 'whisper-request') {
        if (lease.ownerEpoch === undefined) throw new Error('pet whisper requires owner claim')
        const imageName = input.imageName === undefined ? undefined : text(input.imageName, 'imageName', 128)
        notify(lease, { type: input.type, generation: lease.generation, requestId: text(input.requestId, 'requestId', 256),
          ...(imageName === undefined ? {} : { imageName }) }); return
      }
      if (input.type === 'sleep-state') {
        if (typeof input.sleeping !== 'boolean') throw new TypeError('invalid pet sleep state')
        const hasInteraction = input.interactionId !== undefined || input.interactionStartedAt !== undefined
        if (hasInteraction && lease.ownerEpoch === undefined) throw new TypeError('invalid pet sleep interaction')
        const interaction = !hasInteraction ? {} : {
          interactionId: positive(input.interactionId, 'sleep interaction'),
          interactionStartedAt: positive(input.interactionStartedAt, 'sleep interaction start time'),
        }
        notify(lease, { type: input.type, generation: lease.generation, sleeping: input.sleeping, ...interaction })
        return
      }
      if (input.type === 'visibility-state') {
        if (typeof input.visible !== 'boolean') throw new TypeError('invalid pet visibility state')
        notify(lease, { type: input.type, generation: lease.generation, visible: input.visible }); return
      }
      if (input.type === 'call-request') { notify(lease, { type: input.type, generation: lease.generation,
        requestId: text(input.requestId, 'requestId', 256) }); return }
      if (input.type === 'call-control') {
        const action = input.action
        if (action !== 'hangup' && action !== 'mute' && action !== 'interrupt') throw new TypeError('invalid pet call-control action')
        notify(lease, { type: input.type, generation: lease.generation, action })
        return
      }
      if (input.type === 'todo-request' || input.type === 'todo-cancel') {
        if (lease.ownerEpoch === undefined) throw new Error('pet todo requires owner claim')
        const requestId = text(input.requestId, 'todo requestId', 256)
        if (input.type === 'todo-cancel') {
          if (lease.todoRequests.delete(requestId)) notify(lease, { type: 'todo-cancel', generation: lease.generation, requestId })
          return
        }
        if (lease.todoSeen.has(requestId) || lease.todoRequests.has(requestId) || lease.todoRequests.size >= 32) throw new Error('pet todo request already pending or limit reached')
        const request = validateTodoRequestPayload(input.request)
        lease.todoRequests.set(requestId, request.action)
        recordBoundedSeen(lease.todoSeen, requestId)
        try { notify(lease, { type: 'todo-request', generation: lease.generation, requestId, request }) }
        catch (error) { lease.todoRequests.delete(requestId); throw error }
        return
      }
      if (input.type === 'balance-request') { notify(lease, { type: input.type, generation: lease.generation }); return }
      if (input.type === 'input-request') {
        if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 4096
          || hasControlCharacter(input.text, true)) throw new TypeError('invalid pet input text')
        notify(lease, { type: input.type, generation: lease.generation, text: input.text, requestId: text(input.requestId,
          'requestId', 256), attemptId: text(input.attemptId, 'attemptId', 256) })
        return
      }
      throw new TypeError('invalid pet renderer event')
    })
  } catch (error) {
    screen.removeListener('display-added', onDisplayChange)
    screen.removeListener('display-removed', onDisplayChange)
    screen.removeListener('display-metrics-changed', onDisplayChange)
    for (const lease of [...leases.values()]) close(lease)
    releaseOwnerWatch?.()
    for (const channel of installed) ipcMain.removeHandler(channel)
    throw error
  }
  const noStoreHeaders = { 'Cache-Control': 'no-store' } as const
  const serveAsset = (request: Request): Response => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: noStoreHeaders })
    }
    if (disposed) {
      return new Response(null, { status: 404, headers: noStoreHeaders })
    }
    const origin = request.headers.get('origin')
    if (origin !== null && origin !== 'dsh-app://pet') {
      return new Response(null, { status: 403, headers: noStoreHeaders })
    }
    let url: URL
    try { url = new URL(request.url) } catch (_urlErr) { /* Malformed URL rejected as 400. */
      return new Response(null, { status: 400, headers: noStoreHeaders })
    }
    if (url.protocol !== 'dsh-app:' || url.hostname !== 'pet' || url.username !== '' || url.password !== '' || url.search !== '') {
      return new Response(null, { status: 400, headers: noStoreHeaders })
    }
    const parts = url.pathname.split('/')
    if (parts.length !== 5 || parts[0] !== '' || parts[1] !== 'assets') {
      return new Response(null, { status: 404, headers: noStoreHeaders })
    }
    const rawPetId = parts[2] ?? ''
    const rawGeneration = parts[3] ?? ''
    const rawDigest = parts[4] ?? ''
    let petId: string
    try { petId = decodeURIComponent(rawPetId) } catch (_decodeErr) { /* Reject invalid percent-encoding. */
      return new Response(null, { status: 400, headers: noStoreHeaders })
    }
    try { text(petId, 'petId') } catch (_idErr) { /* Reject invalid petId format. */
      return new Response(null, { status: 400, headers: noStoreHeaders })
    }
    if (!/^[1-9][0-9]{0,15}$/u.test(rawGeneration) || !/^[a-f0-9]{64}$/u.test(rawDigest)) {
      return new Response(null, { status: 400, headers: noStoreHeaders })
    }
    const requestedGeneration = Number(rawGeneration)
    if (!Number.isSafeInteger(requestedGeneration)) {
      return new Response(null, { status: 400, headers: noStoreHeaders })
    }
    const lease = leases.get(petId)
    if (
      lease === undefined
      || lease.handle.window.isDestroyed()
      || options.primary() !== lease.owner
      || lease.owner.isDestroyed()
      || lease.generation !== requestedGeneration
      || lease.candidateAssetsGeneration !== requestedGeneration
    ) {
      return new Response(null, { status: 404, headers: noStoreHeaders })
    }
    const cached = lease.candidateAssets.get(rawDigest)
    if (cached === undefined) {
      return new Response(null, { status: 404, headers: noStoreHeaders })
    }
    return new Response(request.method === 'HEAD' ? null : new Uint8Array(cached.bytes), {
      status: 200,
      headers: {
        'Content-Type': cached.mime,
        'Content-Length': String(cached.bytes.byteLength),
        'Cache-Control': 'no-store',
      },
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
      for (const lease of active) {
        if (hide ? lease.handle.hide() : lease.handle.show()) toggled = true
      }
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
      if (disposed) return false
      const active = liveLeases().filter(lease => lease.loaded && lease.rendererReady)
      if (active.length === 0) return false
      let delivered = false
      const label = event.label === undefined ? undefined : sanitizeWorkText(event.label, 80)
      const reason = event.reason === undefined ? undefined : sanitizeWorkText(event.reason, 48)
      const hudText = event.hudText === undefined ? undefined : sanitizeWorkText(event.hudText, 256)
      for (const lease of active) {
        const gaze = computeCoDriveGaze(lease, event.targetRect)
        try {
          sendHud(lease, {
            type: 'co-drive',
            generation: lease.generation,
            active: event.active,
            phase: event.phase,
            ...(gaze === undefined ? {} : { nx: gaze.nx, ny: gaze.ny }),
            ...(label ? { label } : {}),
            ...(reason ? { reason } : {}),
          })
          if (hudText) {
            send(lease, {
              type: 'notice',
              generation: lease.generation,
              text: hudText,
              capsule: { tone: 'dark', label: '接管控制' },
              reaction: 'confused',
            })
          }
          delivered = true
        } catch (_hudErr) { /* Window closing during delivery. */ }
      }
      return delivered
    },
    presentR2Confirm(payload: PetR2ConfirmPayload | null): boolean {
      if (disposed) return false
      const sanitized: PetR2ConfirmPayload | null = payload === null
        ? null
        : {
          token: text(payload.token, 'r2 token', 256),
          ...(payload.eventId === undefined ? {} : { eventId: text(payload.eventId, 'r2 eventId', 256) }),
          sessionId: text(payload.sessionId, 'r2 sessionId', 256),
          actionSummary: sanitizeWorkText(payload.actionSummary, 200) || '高风险 R2 操作确认',
          targetLabel: sanitizeWorkText(payload.targetLabel, 128),
          ...(payload.detail === undefined ? {} : { detail: sanitizeWorkText(payload.detail, 220) }),
          ...(typeof payload.previewDataUrl === 'string'
            && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/u.test(payload.previewDataUrl)
            ? { previewDataUrl: payload.previewDataUrl }
            : {}),
          ...(payload.approveOnceLabel === undefined ? {} : { approveOnceLabel: sanitizeWorkText(payload.approveOnceLabel, 48) }),
          ...(payload.approveSessionLabel === undefined ? {} : { approveSessionLabel: sanitizeWorkText(payload.approveSessionLabel, 48) }),
          ...(payload.denyLabel === undefined ? {} : { denyLabel: sanitizeWorkText(payload.denyLabel, 48) }),
        }
      pendingR2Confirm = sanitized
      const active = liveLeases().filter(lease => lease.loaded && lease.rendererReady)
      if (active.length === 0) return false
      let delivered = false
      for (const lease of active) {
        try {
          sendHud(lease, { type: 'r2-confirm', generation: lease.generation, payload: sanitized })
          delivered = true
        } catch (_r2Err) { /* Window closing during delivery. */ }
      }
      return delivered
    },
    dispose() {
      if (disposed) return
      disposed = true
      pendingR2Confirm = null
      nativeReminder?.cancel()
      nativeReminderSeen.clear()
      screen.removeListener('display-added', onDisplayChange)
      screen.removeListener('display-removed', onDisplayChange)
      screen.removeListener('display-metrics-changed', onDisplayChange)
      for (const lease of [...leases.values()]) close(lease)
      releaseOwnerWatch?.()
      ownerToken = undefined; ownerEpoch = undefined; latestGenerations.clear()
      for (const channel of installed) ipcMain.removeHandler(channel)
    },
  }
}
